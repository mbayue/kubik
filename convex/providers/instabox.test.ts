import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../_generated/server";
import { estimateRunCostUsd, ProviderAdapterError } from "./adapter";
import {
  classifyInstaboxError,
  computeInstaboxUsageUsd,
  createInstaboxAdapter,
  INSTABOX_DESCRIPTOR,
  parseInstaboxPollOutput,
} from "./instabox";

const API_URL = "https://api.instabox.sh";
const mutableEnv = env as Record<string, string | undefined>;
const ORIGINAL_INSTABOX_KEY = mutableEnv.INSTABOX_API_KEY;

const OP_SUCCEEDED = {
  id: "op_1",
  machineId: "m_1",
  state: "succeeded" as const,
};
const MACHINE = { id: "m_1", state: "running", operationId: null };

/** One route a stubbed `fetch` answers. */
interface Route {
  method: string;
  path: string;
  reply: (url: URL, init: RequestInit) => Response | Promise<Response>;
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

function requestHeaders(init?: RequestInit): Headers {
  return new Headers(init?.headers);
}

function parseBody<T>(init?: RequestInit): T {
  if (typeof init?.body !== "string") {
    throw new Error("Expected a JSON request body");
  }
  return JSON.parse(init.body) as T;
}

function apiError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function execResult(
  over: Partial<{
    stdout: string;
    stderr: string;
    exitCode: number;
    timedOut: boolean;
  }> = {},
): Response {
  return Response.json({
    stdout: over.stdout ?? "",
    stderr: over.stderr ?? "",
    exitCode: over.exitCode ?? 0,
    timedOut: over.timedOut ?? false,
    truncated: false,
  });
}

/** A stubbed `fetch` that answers the routes it knows and fails the rest. */
function routedFetch(routes: Route[]) {
  return vi.fn<typeof globalThis.fetch>(async (input, init) => {
    const url = new URL(requestUrl(input));
    const method = (init?.method ?? "GET").toUpperCase();
    const route = routes.find(
      (entry) => entry.method === method && entry.path === url.pathname,
    );
    if (!route) {
      return apiError(
        404,
        "not_found",
        `route not found: ${method} ${url.pathname}`,
      );
    }
    return route.reply(url, init ?? {});
  });
}

function callsOf(
  fetchMock: ReturnType<typeof routedFetch>,
  method: string,
  path: string,
): Array<[URL, RequestInit]> {
  return fetchMock.mock.calls
    .map(([input, init]): [URL, RequestInit] => [
      new URL(requestUrl(input)),
      init as RequestInit,
    ])
    .filter(
      ([url, init]) =>
        url.pathname === path &&
        (init?.method ?? "GET").toUpperCase() === method,
    );
}

afterEach(() => {
  if (ORIGINAL_INSTABOX_KEY === undefined) {
    delete mutableEnv.INSTABOX_API_KEY;
  } else {
    mutableEnv.INSTABOX_API_KEY = ORIGINAL_INSTABOX_KEY;
  }
});

describe("InstaBox Convex wrapper", () => {
  it("detects configured status from env or BYOK credentials and isolates byokOnly", () => {
    delete mutableEnv.INSTABOX_API_KEY;
    const adapter = createInstaboxAdapter();

    expect(adapter.configured()).toBe(false);
    expect(adapter.configured({ instaboxApiKey: "ibk_user_123" })).toBe(true);

    mutableEnv.INSTABOX_API_KEY = "ibk_shared_123";
    expect(adapter.configured()).toBe(true);
    expect(adapter.configured({ byokOnly: true })).toBe(false);
    expect(
      adapter.configured({ byokOnly: true, instaboxApiKey: "ibk_user_123" }),
    ).toBe(true);
  });

  it("passes the fetcher through: creates a hardened machine over REST, executes, and kills", async () => {
    delete mutableEnv.INSTABOX_API_KEY;
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () => Response.json(OP_SUCCEEDED),
      },
      {
        method: "GET",
        path: "/v1/operations/op_1",
        reply: () => Response.json(OP_SUCCEEDED),
      },
      {
        method: "GET",
        path: "/v1/machines/m_1",
        reply: () => Response.json(MACHINE),
      },
      {
        method: "POST",
        path: "/v1/machines/m_1/exec",
        reply: () =>
          execResult({ stdout: "hello instabox\n", stderr: "stderr notice\n" }),
      },
      {
        method: "DELETE",
        path: "/v1/machines/m_1",
        reply: () => Response.json(OP_SUCCEEDED),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock);
    const handle = await adapter.create(
      { runId: "run_instabox_1", attemptNumber: 1, timeoutSeconds: 45 },
      { instaboxApiKey: "ibk_byok" },
    );

    expect(handle.nativeId).toBe("m_1");
    const [createUrl, createInit] = fetchMock.mock.calls[0];
    expect(requestUrl(createUrl)).toBe(`${API_URL}/v1/machines`);
    expect(createInit?.redirect).toBe("error");
    const payload = parseBody<Record<string, unknown>>(createInit);
    expect(payload).toMatchObject({
      templateId: "agent-browser",
      vault: false,
      secrets: [],
      envSecrets: [],
      deleteAfterSeconds: 105,
      archiveSeconds: 105,
      metadata: { "kubik-run": "run_instabox_1", "kubik-attempt": "1" },
    });
    expect(payload).not.toHaveProperty("size");
    expect(payload).not.toHaveProperty("vcpus");
    expect(payload).not.toHaveProperty("memMiB");
    expect(payload).not.toHaveProperty("timeoutMs");
    expect(requestHeaders(createInit).get("X-API-Key")).toBe("ibk_byok");

    const out: string[] = [];
    const err: string[] = [];
    const res = await handle.exec("echo hello && echo stderr >&2", {
      timeoutSeconds: 30,
      onStdout: (chunk) => out.push(chunk),
      onStderr: (chunk) => err.push(chunk),
    });
    expect(res.exitCode).toBe(0);
    expect(out).toEqual(["hello instabox\n"]);
    expect(err).toEqual(["stderr notice\n"]);

    await handle.kill();
    const [, deleteInit] = callsOf(fetchMock, "DELETE", "/v1/machines/m_1")[0];
    expect(requestHeaders(deleteInit).get("X-Confirm-Delete")).toBe("m_1");
  });

  it("keeps create errors and fixed resources unchanged with a size entry", async () => {
    delete mutableEnv.INSTABOX_API_KEY;
    const size = {
      vcpu: 4,
      memoryGb: 8,
      hourlyUsd: 0.034,
      probedAt: "2026-12-21",
    };
    let createStatus: "ok" | "spec" = "ok";
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () =>
          createStatus === "ok"
            ? Response.json(OP_SUCCEEDED)
            : apiError(400, "spec_not_allowed", "size is not allowed"),
      },
      {
        method: "GET",
        path: "/v1/operations/op_1",
        reply: () => Response.json(OP_SUCCEEDED),
      },
      {
        method: "GET",
        path: "/v1/machines/m_1",
        reply: () => Response.json(MACHINE),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock);
    const creds = { instaboxApiKey: "ibk_test" };

    await adapter.create(
      { runId: "run_sized", attemptNumber: 1, timeoutSeconds: 30, size },
      creds,
    );
    const [, createInit] = callsOf(fetchMock, "POST", "/v1/machines")[0];
    expect(parseBody(createInit)).not.toHaveProperty("size");

    createStatus = "spec";
    await expect(
      adapter.create(
        { runId: "run_rejected", attemptNumber: 1, timeoutSeconds: 30, size },
        creds,
      ),
    ).rejects.toMatchObject({ failureClass: "setup", status: 400 });
  });

  it("falls back to the reduced create on 400 unknown_field and cleans up a partial VM", async () => {
    delete mutableEnv.INSTABOX_API_KEY;
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: (_url, init) => {
          const body = parseBody<Record<string, unknown>>(init);
          if ("deleteAfterSeconds" in body) {
            return apiError(
              400,
              "unknown_field",
              "unknown_field deleteAfterSeconds",
            );
          }
          return Response.json({ ...OP_SUCCEEDED, machineId: "m_fb_1" });
        },
      },
      {
        method: "GET",
        path: "/v1/templates",
        reply: () => Response.json({ templates: [{ id: "agent-browser" }] }),
      },
      {
        method: "GET",
        path: "/v1/operations/op_1",
        reply: () => Response.json(OP_SUCCEEDED),
      },
      {
        method: "GET",
        path: "/v1/machines/m_fb_1",
        reply: () => Response.json({ ...MACHINE, id: "m_fb_1" }),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock);
    const creds = { instaboxApiKey: "ibk_test" };

    const handle = await adapter.create(
      { runId: "run_fb", attemptNumber: 2, timeoutSeconds: 30 },
      creds,
    );
    expect(handle.nativeId).toBe("m_fb_1");
    const [, fallbackInit] = callsOf(fetchMock, "POST", "/v1/machines")[1];
    const fallbackBody = parseBody<Record<string, unknown>>(fallbackInit);
    expect(fallbackBody).toMatchObject({
      templateId: "agent-browser",
      vault: false,
      archiveSeconds: 90,
    });
    expect(fallbackBody).not.toHaveProperty("deleteAfterSeconds");
    expect(fallbackBody).not.toHaveProperty("secrets");
    expect(fallbackBody).not.toHaveProperty("envSecrets");

    const failingAdapter = createInstaboxAdapter(
      routedFetch([
        {
          method: "POST",
          path: "/v1/machines",
          reply: () => Response.json(OP_SUCCEEDED),
        },
        {
          method: "GET",
          path: "/v1/machines/m_1",
          reply: () =>
            apiError(503, "service_unavailable", "Gateway unavailable"),
        },
        {
          method: "DELETE",
          path: "/v1/machines/m_1",
          reply: () => Response.json(OP_SUCCEEDED),
        },
      ]),
    );
    await expect(
      failingAdapter.create(
        { runId: "run_partial", attemptNumber: 1, timeoutSeconds: 30 },
        creds,
      ),
    ).rejects.toMatchObject({
      providerId: "instabox",
      failureClass: "infra",
      status: 503,
    });
  });

  it("maps a timed-out command to a command error and a non-zero exit to a result", async () => {
    delete mutableEnv.INSTABOX_API_KEY;
    let timedOut = false;
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () => Response.json(OP_SUCCEEDED),
      },
      {
        method: "GET",
        path: "/v1/machines/m_1",
        reply: () => Response.json(MACHINE),
      },
      {
        method: "POST",
        path: "/v1/machines/m_1/exec",
        reply: () =>
          execResult({
            exitCode: timedOut ? 124 : 3,
            timedOut,
            stdout: "partial out\n",
            stderr: "script failure\n",
          }),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock);
    const handle = await adapter.create(
      { runId: "run_cmd", attemptNumber: 1, timeoutSeconds: 30 },
      { instaboxApiKey: "ibk_test" },
    );

    const normalFail = await handle.exec("exit 3", { timeoutSeconds: 30 });
    expect(normalFail.exitCode).toBe(3);
    expect(normalFail.stdout).toBe("partial out\n");
    expect(normalFail.stderr).toBe("script failure\n");

    timedOut = true;
    await expect(
      handle.exec("sleep 99", { timeoutSeconds: 30 }),
    ).rejects.toMatchObject({
      providerId: "instabox",
      failureClass: "command",
      status: 408,
    });
  });

  it("treats a killByRef 404 as idempotent and classifies the error taxonomy", async () => {
    delete mutableEnv.INSTABOX_API_KEY;
    for (const [name, code, status] of [
      ["InstaboxQuotaError", "spec_not_allowed", 400],
      ["InstaboxAuthError", "invalid_api_key", 401],
    ] as const) {
      const error = Object.assign(new Error("msg"), { name, code, status });
      expect(classifyInstaboxError(error)).toBeInstanceOf(ProviderAdapterError);
      expect(classifyInstaboxError(error).failureClass).toBe("setup");
    }
    for (const [name, code, status] of [
      ["InstaboxQuotaError", "credit_exhausted", 402],
      ["InstaboxTimeoutError", "operation_timeout", 408],
    ] as const) {
      const error = Object.assign(new Error("msg"), { name, code, status });
      expect(classifyInstaboxError(error).failureClass).toBe("infra");
    }

    const fetchMock = routedFetch([
      {
        method: "DELETE",
        path: "/v1/machines/m_gone",
        reply: () => apiError(404, "not_found", "no machine"),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock);
    await expect(
      adapter.killByRef("m_gone", { instaboxApiKey: "ibk_test" }),
    ).resolves.toBeUndefined();
  });

  it("calculates verified InstaBox 4 vCPU / 8 GiB hourly pricing ($0.034/hr)", () => {
    expect(INSTABOX_DESCRIPTOR.pricing.hourlyUsd).toBe(0.034);
    expect(estimateRunCostUsd(INSTABOX_DESCRIPTOR, 3_600_000)).toBe(0.034);
  });

  it("renews activity leases, settles exact usage and runs detached commands from Convex env", async () => {
    mutableEnv.INSTABOX_API_KEY = "ibk_shared_123";
    let execCalls = 0;
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () => Response.json(OP_SUCCEEDED),
      },
      {
        method: "GET",
        path: "/v1/operations/op_1",
        reply: () => Response.json(OP_SUCCEEDED),
      },
      {
        method: "GET",
        path: "/v1/machines/m_1",
        reply: () => Response.json(MACHINE),
      },
      {
        method: "PUT",
        path: "/v1/machines/m_1/activity-leases/kubik-session",
        reply: () => Response.json({ ttlSeconds: 3600 }),
      },
      {
        method: "POST",
        path: "/v1/machines/m_1/exec",
        reply: () => {
          execCalls += 1;
          return execCalls === 1
            ? execResult({ stdout: "889" })
            : execResult({ stdout: "STATUS exited 0\nOUT 0 " });
        },
      },
      {
        method: "GET",
        path: "/v1/machines/m_1/usage",
        reply: () =>
          Response.json({
            from: "2026-12-01T00:00:00Z",
            to: "2026-12-31T00:00:00Z",
            runningSeconds: 1800,
            vcpuSeconds: 7200,
            memGiBSeconds: 14400,
          }),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock);

    // No caller credentials: the wrapper must read the Convex env key.
    const handle = await adapter.createSessionSandbox!({
      sessionId: "sess_ib_1",
      ttlSeconds: 3600,
      maxTtlSeconds: 14400,
      attemptNumber: 1,
    });
    const [leaseInit] = callsOf(
      fetchMock,
      "PUT",
      "/v1/machines/m_1/activity-leases/kubik-session",
    ).map(([, init]) => init);
    expect(parseBody(leaseInit)).toEqual({ ttlSeconds: 3600 });
    const [, createInit] = callsOf(fetchMock, "POST", "/v1/machines")[0];
    expect(requestHeaders(createInit).get("X-API-Key")).toBe("ibk_shared_123");

    const detached = await handle.startDetached("echo hi");
    expect(detached.remoteCommandRef).toMatch(/^[a-z0-9]{8}:889$/);
    const [, startInit] = callsOf(
      fetchMock,
      "POST",
      "/v1/machines/m_1/exec",
    )[0];
    expect(
      parseBody<{ stdin: string; historyCommand: string }>(startInit),
    ).toMatchObject({
      stdin: "echo hi",
      historyCommand: "background: echo hi",
    });

    const poll = await handle.pollDetached(detached.remoteCommandRef, {
      stdoutOffset: 0,
      stderrOffset: 0,
      maxBytes: 4096,
    });
    expect(poll.status).toBe("exited");
    expect(poll.exitCode).toBe(0);

    const renewed = await handle.renewTtl(1800);
    expect(renewed.providerRenewed).toBe(true);

    const usage = await adapter.getUsageByRef!("m_1");
    expect(usage).toMatchObject({
      costUsd: 0.017,
      exact: true,
      runningSeconds: 1800,
    });
    expect(
      computeInstaboxUsageUsd({
        runningSeconds: 3600,
        vcpuSeconds: 14400,
        memGiBSeconds: 28800,
      }),
    ).toBe(0.034);

    const rocket = new TextEncoder().encode("🚀 done\n");
    const tick1 = parseInstaboxPollOutput(
      `STATUS running\nOUT ${rocket.length} ${Buffer.from(rocket.slice(0, 2)).toString("base64")}`,
      0,
      0,
    );
    expect(tick1.status).toBe("running");
    expect(tick1.nextStdoutOffset).toBe(0);
  });
});

describe("InstaBox preview URLs through the Convex wrapper", () => {
  function previewFetch(portsReply: (url: URL, init: RequestInit) => Response) {
    return routedFetch([
      {
        method: "GET",
        path: "/v1/machines/m_1",
        reply: () => Response.json(MACHINE),
      },
      {
        method: "POST",
        path: "/v1/machines/m_1/ports",
        reply: portsReply,
      },
    ]);
  }

  async function connectedHandle(
    portsReply: (url: URL, init: RequestInit) => Response,
  ) {
    const fetchMock = previewFetch(portsReply);
    const adapter = createInstaboxAdapter(fetchMock);
    const handle = await adapter.connectSessionSandbox!("m_1", {
      instaboxApiKey: "ibk_test",
    });
    return { fetchMock, handle };
  }

  it("auto and signed publish a private port and embed the token", async () => {
    const { fetchMock, handle } = await connectedHandle(() =>
      Response.json({
        port: 8787,
        url: "https://8787-m.instabox.tech",
        access: "private",
        token: "ibp_secret_token",
        tokenUrl: "https://8787-m.instabox.tech?_token=ibp_secret_token",
      }),
    );
    const auto = await handle.getPreviewUrl!(8787);
    expect(auto).toEqual({
      url: "https://8787-m.instabox.tech/?_token=ibp_secret_token",
      expiresAt: null,
      access: "signed",
      port: 8787,
    });
    const [, portsInit] = callsOf(
      fetchMock,
      "POST",
      "/v1/machines/m_1/ports",
    )[0];
    expect(parseBody(portsInit)).toEqual({
      port: 8787,
      access: "private",
      rotateToken: true,
    });

    const signed = await handle.getPreviewUrl!(8787, { access: "signed" });
    expect(signed).toEqual(auto);
  });

  it("publishes a public port with no token and no expiry", async () => {
    const { handle } = await connectedHandle(() =>
      Response.json({
        port: 8787,
        url: "https://8787-m.instabox.tech",
        access: "public",
      }),
    );
    const result = await handle.getPreviewUrl!(8787, {
      access: "public",
      ttlSeconds: 10,
    });
    expect(result).toEqual({
      url: "https://8787-m.instabox.tech",
      expiresAt: null,
      access: "public",
      port: 8787,
    });
  });

  it("uses the returned tokenUrl when the token value is absent", async () => {
    const { handle } = await connectedHandle(() =>
      Response.json({
        port: 8787,
        url: "https://8787-m.instabox.tech",
        access: "private",
        tokenUrl: "https://8787-m.instabox.tech?_token=server_token",
      }),
    );
    const result = await handle.getPreviewUrl!(8787);
    expect(result.url).toBe("https://8787-m.instabox.tech?_token=server_token");
    expect(result.access).toBe("signed");
  });

  it.each([
    { url: "relative/path", token: "preview-fixture" },
    { url: "http://preview.example.test", token: "preview-fixture" },
    { url: "https://preview.example.test", tokenUrl: "javascript:void(0)" },
  ])("rejects invalid signed preview response %#", async (response) => {
    const { handle } = await connectedHandle(() =>
      Response.json({
        port: 8787,
        access: "private",
        ...response,
      }),
    );
    await expect(handle.getPreviewUrl!(8787)).rejects.toMatchObject({
      name: "ProviderAdapterError",
      providerId: "instabox",
      status: 502,
      failureClass: "infra",
      message: 'Provider "instabox" did not return a valid HTTPS preview URL',
    });
  });

  it("rejects privileged and reserved ports with preview_unsupported", async () => {
    const { fetchMock, handle } = await connectedHandle(() =>
      Response.json({
        port: 8787,
        url: "https://x.example.test",
        access: "public",
      }),
    );
    for (const port of [80, 1023, 5901, 6768]) {
      await expect(handle.getPreviewUrl!(port)).rejects.toMatchObject({
        providerId: "instabox",
        status: 422,
        code: "preview_unsupported",
      });
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    await expect(handle.getPreviewUrl!(0)).rejects.toMatchObject({
      status: 400,
    });
  });
});
