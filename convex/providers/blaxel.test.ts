import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../_generated/server";
import { estimateRunCostUsd } from "./adapter";
import type { SandboxCreateSpec, SessionCreateSpec } from "./adapter";
import {
  BLAXEL_DESCRIPTOR,
  classifyBlaxelError,
  computeBlaxelMemoryGb,
  createBlaxelAdapter,
  type BlaxelFetch,
} from "./blaxel";
import { isProviderConfigured } from "./registry";

const mutableEnv = env as Record<string, string | undefined>;
const ORIGINAL_BL_KEY = mutableEnv.BL_API_KEY;
const ORIGINAL_BL_WORKSPACE = mutableEnv.BL_WORKSPACE;
const ORIGINAL_BL_REGION = mutableEnv.BL_REGION;

const CALLER = {
  blaxelApiKey: "caller-deployment-key-0123456789",
  blaxelWorkspace: "ws-caller",
};
const runSpec: SandboxCreateSpec = {
  runId: "run_12345678",
  attemptNumber: 1,
  timeoutSeconds: 30,
};
const sessionSpec: SessionCreateSpec = {
  sessionId: "session-blaxel",
  attemptNumber: 1,
  ttlSeconds: 3600,
  maxTtlSeconds: 14400,
};
const encoder = new TextEncoder();

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  redirect: string;
}

/**
 * A Blaxel API that boots a sandbox for each create and answers the command
 * `uname -a` with a streamed result. Each request is recorded.
 */
function stubBlaxel() {
  const calls: Call[] = [];
  const fetchMock = vi.fn<BlaxelFetch>(async (input, init) => {
    const call: Call = {
      url: input,
      method: init.method,
      headers: init.headers,
      body: init.body,
      redirect: init.redirect,
    };
    calls.push(call);
    const url = new URL(input);
    if (init.method === "POST" && url.pathname === "/v0/sandboxes") {
      const body = JSON.parse(init.body as string) as {
        metadata: { name: string };
        spec: unknown;
      };
      const workspace = init.headers["X-Blaxel-Workspace"];
      return Response.json({
        metadata: {
          ...body.metadata,
          url: `https://run.blaxel.ai/${workspace}/sandboxes/${body.metadata.name}`,
        },
        spec: body.spec,
        status: "DEPLOYED",
      });
    }
    if (init.method === "POST" && url.pathname.endsWith("/process")) {
      const body = JSON.parse(init.body as string) as { command: string };
      const result = {
        pid: "4242",
        name: body.command,
        status: "completed",
        exitCode: 0,
        stdout: "Linux kubik\n",
        stderr: "",
      };
      const events = [
        { type: "stdout", data: "Linux kubik\n" },
        { type: "result", data: JSON.stringify(result) },
      ]
        .map((event) => `${JSON.stringify(event)}\n`)
        .join("");
      return new Response(encoder.encode(events), {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      });
    }
    return Response.json({ code: 404, error: "not_found" }, { status: 404 });
  });
  return { calls, fetchMock };
}

function header(call: Call, name: string): string | undefined {
  const key = Object.keys(call.headers).find(
    (candidate) => candidate.toLowerCase() === name.toLowerCase(),
  );
  return key ? call.headers[key] : undefined;
}

afterEach(() => {
  for (const [key, value] of [
    ["BL_API_KEY", ORIGINAL_BL_KEY],
    ["BL_WORKSPACE", ORIGINAL_BL_WORKSPACE],
    ["BL_REGION", ORIGINAL_BL_REGION],
  ] as const) {
    if (value === undefined) {
      delete mutableEnv[key];
    } else {
      mutableEnv[key] = value;
    }
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("hosted Blaxel credentials", () => {
  it("configures the deployment keys for shared requests and isolates strict BYOK", () => {
    delete mutableEnv.BL_API_KEY;
    delete mutableEnv.BL_WORKSPACE;
    const adapter = createBlaxelAdapter();
    expect(adapter.configured()).toBe(false);
    expect(adapter.configured({ blaxelApiKey: "bl_only_key" })).toBe(false);
    expect(adapter.configured({ blaxelWorkspace: "ws-only" })).toBe(false);
    expect(adapter.configured(CALLER)).toBe(true);

    mutableEnv.BL_API_KEY = "env-deployment-key";
    expect(adapter.configured()).toBe(false);
    mutableEnv.BL_WORKSPACE = "ws_env";
    expect(adapter.configured()).toBe(true);
    expect(isProviderConfigured("blaxel")).toBe(true);
    expect(adapter.configured({ byokOnly: true })).toBe(false);
    expect(isProviderConfigured("blaxel", { byokOnly: true })).toBe(false);
    expect(adapter.configured(CALLER)).toBe(true);
    expect(isProviderConfigured("blaxel", CALLER)).toBe(true);
    // A caller's half set is never completed from the deployment keys.
    expect(adapter.configured({ blaxelApiKey: "bl_only_key" })).toBe(false);
    expect(adapter.configured({ blaxelWorkspace: "ws-only" })).toBe(false);
  });

  it("byokOnly never falls back to the deployment keys, and no request is made", async () => {
    mutableEnv.BL_API_KEY = "env-deployment-key";
    mutableEnv.BL_WORKSPACE = "ws_env";
    const { fetchMock } = stubBlaxel();
    vi.stubGlobal("fetch", fetchMock);
    const adapter = createBlaxelAdapter();
    await expect(
      adapter.create(runSpec, { byokOnly: true }),
    ).rejects.toMatchObject({
      providerId: "blaxel",
      failureClass: "setup",
      status: 401,
    });
    await expect(
      adapter.createSessionSandbox!(sessionSpec, { byokOnly: true }),
    ).rejects.toMatchObject({ failureClass: "setup", status: 401 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("sends the deployment keys for shared requests and the caller's own for BYOK", async () => {
    mutableEnv.BL_API_KEY = "env-deployment-key";
    mutableEnv.BL_WORKSPACE = "ws_env";
    mutableEnv.BL_REGION = "eu-lon-1";
    const { calls, fetchMock } = stubBlaxel();
    const adapter = createBlaxelAdapter(fetchMock);
    const shared = await adapter.create(runSpec);
    await shared.exec("uname -a", { timeoutSeconds: 30 });
    await adapter.killByRef(shared.nativeId);
    const byok = await adapter.create(runSpec, CALLER);
    await byok.exec("uname -a", { timeoutSeconds: 30 });

    const creates = calls.filter((call) => call.url.endsWith("/v0/sandboxes"));
    expect(creates).toHaveLength(2);
    expect(creates.map((call) => header(call, "authorization"))).toEqual([
      "Bearer env-deployment-key",
      "Bearer caller-deployment-key-0123456789",
    ]);
    expect(creates.map((call) => header(call, "x-blaxel-workspace"))).toEqual([
      "ws_env",
      "ws-caller",
    ]);
    // The shared create carries the deployment region; the caller's own
    // create never reads BL_REGION and carries Blaxel's default instead.
    expect(
      creates.map(
        (call) =>
          (JSON.parse(call.body as string) as { spec: { region: string } }).spec
            .region,
      ),
    ).toEqual(["eu-lon-1", "us-pdx-1"]);
    const execs = calls.filter((call) => call.url.endsWith("/process"));
    expect(execs.map((call) => header(call, "authorization"))).toEqual([
      "Bearer env-deployment-key",
      "Bearer caller-deployment-key-0123456789",
    ]);
    expect(execs.map((call) => header(call, "x-blaxel-workspace"))).toEqual([
      "ws_env",
      "ws-caller",
    ]);
    const deletes = calls.filter((call) => call.method === "DELETE");
    expect(deletes.map((call) => call.url)).toEqual([
      `https://api.blaxel.ai/v0/sandboxes/${shared.nativeId}`,
    ]);
    expect(new Set(calls.map((call) => call.redirect))).toEqual(
      new Set(["error"]),
    );
  });

  it("runs a streamed command through the wrapper", async () => {
    const { fetchMock } = stubBlaxel();
    const adapter = createBlaxelAdapter(fetchMock);
    const handle = await adapter.create(runSpec, CALLER);
    const out: string[] = [];
    const result = await handle.exec("uname -a", {
      timeoutSeconds: 30,
      onStdout: (chunk) => out.push(chunk),
    });
    expect(result).toMatchObject({
      exitCode: 0,
      stdout: "Linux kubik\n",
      stderr: "",
    });
    expect(out).toEqual(["Linux kubik\n"]);
    expect(handle.nativeId).toMatch(/^kubik-/);
  });
});

describe("Blaxel sizing and pricing", () => {
  it("sizes memory from the larger of memory and twice the vCPU", async () => {
    const { calls, fetchMock } = stubBlaxel();
    const adapter = createBlaxelAdapter(fetchMock);
    expect(computeBlaxelMemoryGb(1, 2)).toBe(2);
    expect(computeBlaxelMemoryGb(2, 2)).toBe(4);
    const sizes = adapter.descriptor.sizeTable.sizes;
    expect(Object.keys(sizes)).toEqual(["small", "medium"]);
    for (const name of ["small", "medium"] as const) {
      const size = sizes[name]!;
      await adapter.create({ ...runSpec, size }, CALLER);
      await adapter.createSessionSandbox!({ ...sessionSpec, size }, CALLER);
      expect(
        (
          JSON.parse(calls.at(-1)!.body as string) as {
            spec: { runtime: { memory: number } };
          }
        ).spec.runtime.memory,
      ).toBe(size.memoryGb * 1024);
    }
    await adapter.create(runSpec, CALLER);
    expect(
      (
        JSON.parse(calls.at(-1)!.body as string) as {
          spec: { runtime: { memory: number } };
        }
      ).spec.runtime.memory,
    ).toBe(2048);
  });

  it("bills memory only, at $0.083 per hour for the default size", () => {
    expect(BLAXEL_DESCRIPTOR.id).toBe("blaxel");
    expect(BLAXEL_DESCRIPTOR.pricing.hourlyUsd).toBe(0.083);
    expect(BLAXEL_DESCRIPTOR.pricing.billingModel).toBe("allocated");
    expect(estimateRunCostUsd(BLAXEL_DESCRIPTOR, 3_600_000)).toBe(0.083);
    expect(BLAXEL_DESCRIPTOR.preview).toEqual({
      auto: "signed",
      signed: true,
      public: true,
    });
  });
});

describe("Blaxel error classification", () => {
  it("classifies 422 timeout as infra, other 4xx as setup, and 429 and 5xx as infra", () => {
    expect(
      classifyBlaxelError({
        status: 422,
        error: "process timed out after 30 seconds",
      }),
    ).toMatchObject({
      providerId: "blaxel",
      failureClass: "infra",
      status: 422,
    });
    expect(
      classifyBlaxelError({
        status: 422,
        error: "ttl 1m is too short: minimum is 5m",
      }),
    ).toMatchObject({
      providerId: "blaxel",
      failureClass: "setup",
      status: 422,
    });
    for (const status of [400, 401, 403, 404]) {
      expect(
        classifyBlaxelError(Object.assign(new Error("auth err"), { status }))
          .failureClass,
      ).toBe("setup");
    }
    for (const status of [402, 429, 500, 503]) {
      expect(
        classifyBlaxelError(Object.assign(new Error("infra err"), { status }))
          .failureClass,
      ).toBe("infra");
    }
    expect(classifyBlaxelError(new Error("gateway timed out"))).toMatchObject({
      failureClass: "infra",
      status: 408,
    });
  });
});
