import { afterEach, describe, expect, it, vi } from "vitest";
import { expectSameBytes } from "../testHelpers.js";
import {
  ProviderAdapterError,
  type ProviderCredentials,
  type PendingCleanupMetadata,
} from "./adapter.js";
import { createBlaxelAdapter } from "./blaxel.js";
import {
  BLAXEL_API_VERSION,
  BLAXEL_CONTROL_ORIGIN,
  BLAXEL_FS_MULTIPART_PART_BYTES,
  BLAXEL_FS_MULTIPART_THRESHOLD_BYTES,
  BLAXEL_MAX_STREAM_LINE_BYTES,
  BLAXEL_USER_AGENT,
  resolveBlaxelSandboxBaseUrl,
  type BlaxelFetch,
} from "./blaxelRest.js";

const KEY = "blaxel-shared-test-key-0123456789abcdef";
const WORKSPACE = "ws-test-workspace";
const CREDS: ProviderCredentials = {
  blaxelApiKey: KEY,
  blaxelWorkspace: WORKSPACE,
};
const BYOK: ProviderCredentials = {
  blaxelApiKey: "blaxel-caller-test-key-fedcba987654",
  blaxelWorkspace: "ws-user",
};
const ENV = { BL_API_KEY: KEY, BL_WORKSPACE: WORKSPACE };
const RUN_SPEC = {
  runId: "run_12345678",
  attemptNumber: 1,
  timeoutSeconds: 30,
};
const SESSION_SPEC = {
  sessionId: "sess_12345678",
  attemptNumber: 1,
  ttlSeconds: 3600,
  maxTtlSeconds: 14400,
};
const SIZE = {
  vcpu: 2,
  memoryGb: 4,
  hourlyUsd: 0.1656,
  probedAt: "2026-12-21",
};
const RUN_ORIGIN = "https://run.blaxel.ai";
const encoder = new TextEncoder();

type Json = Record<string, unknown>;

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  redirect: string;
  signal: AbortSignal;
}

interface FakeSandbox {
  record: Json;
  files: Map<string, Uint8Array>;
  logs: Map<string, { out: Uint8Array; err: Uint8Array }>;
  processes: Map<string, Json>;
  previews: Map<string, Json>;
}

interface FakeState {
  /** Exec events streamed before the result of a completed command. */
  execEvents: Json[];
  /** Bytes per chunk of an exec stream. */
  execChunkBytes: number;
  /** Replies of the wait route, used in order; the process record follows. */
  waitReplies: Array<Json | "plain-404">;
  /** The URL the control plane issues for a sandbox, instead of the run host. */
  sandboxUrl: string | undefined;
  /** Shape of a sandbox list reply. */
  listShape: "data" | "array";
  /** Delay of one multipart part, so parts can be seen in flight together. */
  partDelayMs: number;
  maxPartsInFlight: number;
  partsInFlight: number;
  /** Statuses the next GET requests answer with, used in order. */
  getOutages: number[];
}

interface FakeBlaxel {
  calls: Call[];
  fetcher: BlaxelFetch;
  sandboxes: Map<string, FakeSandbox>;
  uploads: Map<string, { path: string; parts: Map<number, Uint8Array> }>;
  state: FakeState;
  /** Notes output a detached command wrote to its log directory. */
  detachedLogs(name: string, token: string, out: string, err?: string): void;
  /** Ends a process the way Blaxel reports an ended one. */
  endProcess(
    sandbox: string,
    ref: string,
    status: string,
    exitCode: number | null,
  ): void;
}

function notFound(): Response {
  return Response.json(
    { code: 404, error: "not_found", message: "Resource not found" },
    { status: 404 },
  );
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

async function fileBytes(body: unknown): Promise<Uint8Array> {
  const file = (body as FormData).get("file") as Blob;
  return new Uint8Array(await file.arrayBuffer());
}

/**
 * An NDJSON reply streamed in `chunkBytes` pieces. One byte per chunk
 * splits every multi-byte character and every line across reads.
 */
function ndjson(events: Json[], chunkBytes = 64): Response {
  const bytes = encoder.encode(
    events.map((event) => `${JSON.stringify(event)}\n`).join(""),
  );
  const chunks: Uint8Array[] = [];
  for (let i = 0; i < bytes.byteLength; i += chunkBytes) {
    chunks.push(bytes.subarray(i, i + chunkBytes));
  }
  return new Response(
    new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks.shift();
        if (next) controller.enqueue(next);
        else controller.close();
      },
    }),
    { status: 200, headers: { "content-type": "application/x-ndjson" } },
  );
}

/** A small in-memory Blaxel: the control plane and every sandbox's data plane. */
function fakeBlaxel(): FakeBlaxel {
  const calls: Call[] = [];
  const sandboxes = new Map<string, FakeSandbox>();
  const uploads = new Map<
    string,
    { path: string; parts: Map<number, Uint8Array> }
  >();
  const state: FakeState = {
    execEvents: [{ type: "stdout", data: "ok\n" }],
    execChunkBytes: 64,
    waitReplies: [],
    sandboxUrl: undefined,
    listShape: "data",
    partDelayMs: 0,
    maxPartsInFlight: 0,
    partsInFlight: 0,
    getOutages: [],
  };

  const sandboxFor = (name: string): FakeSandbox => {
    let sandbox = sandboxes.get(name);
    if (!sandbox) {
      sandbox = {
        record: {},
        files: new Map(),
        logs: new Map(),
        processes: new Map(),
        previews: new Map(),
      };
      sandboxes.set(name, sandbox);
    }
    return sandbox;
  };

  /** A transient failure a GET was answered with, when one is queued. */
  const outage = (): Response | undefined =>
    state.getOutages.length > 0
      ? new Response("outage", { status: state.getOutages.shift() })
      : undefined;

  const execReply = (sandbox: FakeSandbox, body: Json): Response => {
    const name =
      typeof body.name === "string"
        ? body.name
        : `auto-${sandbox.processes.size + 1}`;
    const command = typeof body.command === "string" ? body.command : "";
    if (!body.waitForCompletion) {
      const running: Json = { pid: "4242", name, status: "running", command };
      sandbox.processes.set(name, running);
      return Response.json(running);
    }
    let stdout = "ok\n";
    const probed = /wc -c < '([^']+)'/.exec(command);
    if (probed && command.includes("printf 'MISSING\\n'")) {
      const file = sandbox.files.get(probed[1]);
      stdout = file ? `${file.byteLength}\n` : "MISSING\n";
    } else if (command.includes('echo "OUT $osz $ob64"')) {
      const dir = /d='([^']+)'/.exec(command)?.[1] ?? "";
      const logs = sandbox.logs.get(dir) ?? {
        out: new Uint8Array(0),
        err: new Uint8Array(0),
      };
      // The probe slices each stream with dd skip/count, so the fake does too.
      const slice = (stream: "out" | "err"): string => {
        const skip = new RegExp(
          `skip=(\\d+) count=(\\d+) [^\\n]*< "\\$d/${stream}"`,
        ).exec(command);
        if (!skip) return "";
        return b64(
          logs[stream].subarray(
            Number(skip[1]),
            Number(skip[1]) + Number(skip[2]),
          ),
        );
      };
      stdout = `OUT ${logs.out.byteLength} ${slice("out")}\nERR ${logs.err.byteLength} ${slice("err")}\n`;
    } else if (command.startsWith("rm -rf -- '/tmp/.kubik-logs")) {
      const dir = /rm -rf -- '([^']+)'/.exec(command)?.[1];
      if (dir) sandbox.logs.delete(dir);
      stdout = "";
    }
    const result: Json = {
      pid: "4000",
      name,
      status: "completed",
      exitCode: 0,
      stdout,
      stderr: "",
      command,
    };
    sandbox.processes.set(name, result);
    return ndjson(
      [...state.execEvents, { type: "result", data: JSON.stringify(result) }],
      state.execChunkBytes,
    );
  };

  const processRecord = (sandbox: FakeSandbox, id: string): Json | undefined =>
    sandbox.processes.get(id) ??
    [...sandbox.processes.values()].find((process) => process.pid === id);

  const bodyJson = (call: Call): Json =>
    typeof call.body === "string" ? (JSON.parse(call.body) as Json) : {};

  const controlRoute = async (call: Call): Promise<Response | undefined> => {
    const url = new URL(call.url);
    const path = url.pathname;
    const json = bodyJson(call);
    const item = /^\/v0\/sandboxes\/([^/]+)(\/.*)?$/.exec(path);
    if (!item) {
      if (call.method === "POST" && path === "/v0/sandboxes") {
        const metadata = json.metadata as {
          name: string;
          labels: Record<string, string>;
        };
        const record: Json = {
          metadata: {
            ...metadata,
            url:
              state.sandboxUrl ??
              `${RUN_ORIGIN}/${WORKSPACE}/sandboxes/${metadata.name}`,
          },
          spec: json.spec,
          status: "DEPLOYED",
        };
        sandboxFor(metadata.name).record = record;
        return Response.json(record);
      }
      if (call.method === "GET" && path === "/v0/sandboxes") {
        const q = url.searchParams.get("q") ?? "";
        const records = [...sandboxes.values()]
          .map((sandbox) => sandbox.record)
          .filter((record) =>
            JSON.stringify(
              (record.metadata as Json | undefined)?.labels ?? {},
            ).includes(q),
          );
        return Response.json(
          state.listShape === "array"
            ? records
            : { data: records, meta: { hasMore: false } },
        );
      }
      return undefined;
    }
    const name = decodeURIComponent(item[1]);
    const rest = item[2] ?? "";
    const sandbox = sandboxes.get(name);
    if (rest === "" || rest === "/") {
      if (call.method === "GET") {
        const down = outage();
        if (down) return down;
        return sandbox ? Response.json(sandbox.record) : notFound();
      }
      if (call.method === "PUT") {
        if (sandbox) sandbox.record = json;
        return Response.json(json);
      }
      if (call.method === "DELETE") {
        sandboxes.delete(name);
        return Response.json({ message: "deleted" });
      }
    }
    if (!sandbox) return notFound();
    const preview = /^\/previews(?:\/([^/]+))?(\/tokens)?$/.exec(rest);
    if (preview) {
      const previewName = preview[1];
      if (call.method === "GET" && previewName && !preview[2]) {
        const found = sandbox.previews.get(previewName);
        return found ? Response.json(found) : notFound();
      }
      if (call.method === "POST" && !previewName) {
        const metadata = json.metadata as { name: string };
        const spec = json.spec as { port: number; public: boolean };
        if (sandbox.previews.has(metadata.name)) {
          return Response.json(
            { code: 409, error: "already_exists", message: "Preview exists" },
            { status: 409 },
          );
        }
        const created: Json = {
          metadata: { name: metadata.name },
          spec: { ...spec, url: `https://${metadata.name}.preview.bl.run/app` },
        };
        sandbox.previews.set(metadata.name, created);
        return Response.json(created);
      }
      if (call.method === "POST" && preview[2]) {
        return Response.json({
          metadata: { name: "token-1" },
          spec: {
            token: `tok_${previewName}`,
            expiresAt: (json.spec as { expiresAt: string }).expiresAt,
          },
        });
      }
    }
    return undefined;
  };

  const dataRoute = async (call: Call): Promise<Response | undefined> => {
    const url = new URL(call.url);
    // A sandbox is found by the address Blaxel issued for it, which keeps
    // its own pathname, or by the run host's `/sandboxes/<name>/` layout.
    const issuedBase = (sandbox: FakeSandbox): string | undefined => {
      const base = (sandbox.record.metadata as Json | undefined)?.url;
      return typeof base === "string" && base !== "" ? base : undefined;
    };
    const issued = [...sandboxes.values()].find((sandbox) => {
      const base = issuedBase(sandbox);
      return (
        base !== undefined &&
        url.href.startsWith(`${base.replace(/\/+$/, "")}/`)
      );
    });
    const byLayout = /\/sandboxes\/([^/]+)\/(.*)$/.exec(url.pathname);
    const sandbox =
      issued ??
      (byLayout ? sandboxes.get(decodeURIComponent(byLayout[1])) : undefined);
    if (!sandbox) return notFound();
    const base = issuedBase(sandbox);
    const path = base
      ? `/${url.pathname.slice(new URL(base).pathname.replace(/\/+$/, "").length + 1)}`
      : `/${byLayout?.[2] ?? ""}`;
    const json = bodyJson(call);

    if (path === "/process" && call.method === "POST") {
      return execReply(sandbox, json);
    }
    const process = /^\/process\/([^/]+)(\/.*)?$/.exec(path);
    if (process) {
      const id = decodeURIComponent(process[1]);
      const record = processRecord(sandbox, id);
      const verb = process[2] ?? "";
      if (verb === "" && call.method === "GET") {
        const down = outage();
        if (down) return down;
        return record ? Response.json(record) : notFound();
      }
      if (verb === "/wait") {
        const next = state.waitReplies.shift();
        if (next === "plain-404") {
          return new Response("404 page not found", {
            status: 404,
            headers: { "content-type": "text/plain" },
          });
        }
        if (next) return Response.json(next);
        return record ? Response.json(record) : notFound();
      }
      if (verb === "/logs") {
        return Response.json({
          stdout: typeof record?.stdout === "string" ? record.stdout : "",
          stderr: typeof record?.stderr === "string" ? record.stderr : "",
          logs: "",
        });
      }
      if (verb === "/kill" && call.method === "DELETE") {
        if (record) record.status = "killed";
        return Response.json({ message: "killed" });
      }
    }
    const multipart =
      /^\/filesystem-multipart\/(initiate\/(.+)|([^/]+)\/(part|complete|abort))$/.exec(
        path,
      );
    if (multipart) {
      if (multipart[1]?.startsWith("initiate/")) {
        const uploadId = `up-${uploads.size + 1}`;
        uploads.set(uploadId, {
          path: decodeURIComponent(multipart[2] ?? ""),
          parts: new Map(),
        });
        return Response.json({ uploadId, path: multipart[2] });
      }
      const upload = uploads.get(multipart[3] ?? "");
      if (!upload) return notFound();
      if (multipart[4] === "part") {
        const partNumber = Number(url.searchParams.get("partNumber"));
        state.partsInFlight += 1;
        state.maxPartsInFlight = Math.max(
          state.maxPartsInFlight,
          state.partsInFlight,
        );
        try {
          if (state.partDelayMs > 0) {
            await new Promise((resolve) =>
              setTimeout(resolve, state.partDelayMs),
            );
          }
          upload.parts.set(partNumber, await fileBytes(call.body));
        } finally {
          state.partsInFlight -= 1;
        }
        return Response.json({
          etag: `etag-${partNumber}`,
          partNumber,
          size: upload.parts.get(partNumber)?.byteLength ?? 0,
        });
      }
      if (multipart[4] === "complete") {
        const numbers = [...upload.parts.keys()].sort((a, b) => a - b);
        const assembled = new Uint8Array(
          numbers.reduce(
            (total, n) => total + (upload.parts.get(n)?.byteLength ?? 0),
            0,
          ),
        );
        let offset = 0;
        for (const n of numbers) {
          const bytes = upload.parts.get(n);
          if (bytes) {
            assembled.set(bytes, offset);
            offset += bytes.byteLength;
          }
        }
        sandbox.files.set(upload.path, assembled);
        uploads.delete(multipart[3] ?? "");
        return Response.json({ message: "completed" });
      }
      uploads.delete(multipart[3] ?? "");
      return Response.json({ message: "aborted" });
    }
    const file = /^\/filesystem\/(.+)$/.exec(path);
    if (file) {
      const pathInSandbox = decodeURIComponent(file[1]);
      if (call.method === "PUT") {
        sandbox.files.set(pathInSandbox, await fileBytes(call.body));
        return Response.json({ message: "written" });
      }
      const bytes = sandbox.files.get(pathInSandbox);
      return bytes
        ? new Response(bytes.slice(), {
            status: 200,
            headers: { "content-type": "application/octet-stream" },
          })
        : notFound();
    }
    return undefined;
  };

  const fetcher: BlaxelFetch = async (input, init) => {
    const call: Call = {
      url: input,
      method: init.method,
      headers: init.headers,
      body: init.body,
      redirect: init.redirect,
      signal: init.signal,
    };
    calls.push(call);
    const reply =
      new URL(input).origin === BLAXEL_CONTROL_ORIGIN
        ? await controlRoute(call)
        : await dataRoute(call);
    return (
      reply ??
      new Response(`no route for ${call.method} ${input}`, { status: 404 })
    );
  };

  return {
    calls,
    fetcher,
    sandboxes,
    uploads,
    state,
    detachedLogs(name, token, out, err = "") {
      sandboxFor(name).logs.set(`/tmp/.kubik-logs/${token}`, {
        out: encoder.encode(out),
        err: encoder.encode(err),
      });
    },
    endProcess(sandbox, ref, status, exitCode) {
      const record = processRecord(sandboxFor(sandbox), ref);
      if (!record) throw new Error(`no process ${ref} in ${sandbox}`);
      record.status = status;
      record.exitCode = exitCode;
    },
  };
}

function header(call: Call, name: string): string | undefined {
  const key = Object.keys(call.headers).find(
    (candidate) => candidate.toLowerCase() === name,
  );
  return key ? call.headers[key] : undefined;
}

function between(calls: Call[], method: string, fragment: string): Call[] {
  return calls.filter(
    (call) => call.method === method && call.url.includes(fragment),
  );
}

/** The one request a test expects; a missing or extra one fails the test. */
function only<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`expected exactly one ${what}`);
  return value;
}

function first(calls: Call[], method: string, fragment: string): Call {
  return only(
    between(calls, method, fragment)[0],
    `${method} ${fragment} request`,
  );
}

function bodyOf(call: Call): Json {
  return JSON.parse(call.body as string) as Json;
}

/** A fetch that answers every create with `reply` and behaves otherwise. */
function createReplying(
  reply: () => Response | Promise<Response>,
): BlaxelFetch {
  const fake = fakeBlaxel();
  return async (input, init) =>
    init.method === "POST" && input.endsWith("/v0/sandboxes")
      ? reply()
      : fake.fetcher(input, init);
}

/** A fetch that answers `match` with `reply` and behaves otherwise. */
function answering(
  fake: FakeBlaxel,
  match: (call: { url: string; method: string; body: unknown }) => boolean,
  reply: () => Response,
): BlaxelFetch {
  return async (input, init) =>
    match({ url: input, method: init.method, body: init.body })
      ? reply()
      : fake.fetcher(input, init);
}

const isProcessPost = (call: { url: string; method: string }): boolean =>
  call.method === "POST" && call.url.endsWith("/process");

function runningResult(pid: string, name: string): Response {
  return ndjson([
    { type: "result", data: JSON.stringify({ pid, name, status: "running" }) },
  ]);
}

const noWait = { sleep: async () => {} };

/** The error message of a rejected promise, or a failure when it resolves. */
function messageOf(pending: Promise<unknown>): Promise<string> {
  return pending.then(
    () => {
      throw new Error("expected a rejection");
    },
    (error: unknown) => (error as ProviderAdapterError).message,
  );
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe("Blaxel adapter configuration", () => {
  it("requires the key and the workspace together, from the caller or from env", () => {
    const fake = fakeBlaxel();
    const adapter = createBlaxelAdapter(fake.fetcher, ENV);
    expect(adapter.configured()).toBe(true);
    expect(adapter.configured(CREDS)).toBe(true);
    expect(adapter.configured({ blaxelApiKey: "bl_only_key" })).toBe(false);
    expect(adapter.configured({ blaxelWorkspace: "ws-only" })).toBe(false);
    expect(adapter.configured({ byokOnly: true })).toBe(false);
    expect(createBlaxelAdapter(fake.fetcher, {}).configured()).toBe(false);
    expect(
      createBlaxelAdapter(fake.fetcher, { BL_API_KEY: KEY }).configured(),
    ).toBe(false);
    expect(fake.calls).toHaveLength(0);
  });

  it("sends nothing when byokOnly is set and only the env keys exist", async () => {
    const fake = fakeBlaxel();
    const adapter = createBlaxelAdapter(fake.fetcher, ENV);
    const refused = { failureClass: "setup", status: 401 };
    await expect(
      adapter.create(RUN_SPEC, { byokOnly: true }),
    ).rejects.toMatchObject(refused);
    await expect(
      adapter.createSessionSandbox!(SESSION_SPEC, { byokOnly: true }),
    ).rejects.toMatchObject(refused);
    await expect(
      adapter.killByRef("kubik-gone", { byokOnly: true }),
    ).rejects.toMatchObject(refused);
    await expect(
      adapter.connectSessionSandbox!("kubik-gone", { byokOnly: true }),
    ).rejects.toMatchObject(refused);
    expect(fake.calls).toHaveLength(0);
  });

  it("never completes a caller's half set from the environment", async () => {
    const fake = fakeBlaxel();
    const adapter = createBlaxelAdapter(fake.fetcher, ENV);
    for (const half of [
      { blaxelApiKey: "caller-key-only" },
      { blaxelWorkspace: "ws-caller" },
    ]) {
      await expect(adapter.create(RUN_SPEC, half)).rejects.toMatchObject({
        failureClass: "setup",
        status: 401,
      });
    }
    expect(fake.calls).toHaveLength(0);
  });
});

describe("Blaxel control plane", () => {
  it("pins the origin and sends the create body and the headers the edge requires", async () => {
    const fake = fakeBlaxel();
    const adapter = createBlaxelAdapter(fake.fetcher, {
      ...ENV,
      BL_REGION: "eu-lon-1",
    });
    // No caller credentials, so the create runs on the server credential
    // path and carries the deployment's region tag.
    const handle = await adapter.create(RUN_SPEC);
    const create = first(fake.calls, "POST", "/v0/sandboxes");
    expect(create.url).toBe(`${BLAXEL_CONTROL_ORIGIN}/v0/sandboxes`);
    expect(create.redirect).toBe("error");
    expect(header(create, "authorization")).toBe(`Bearer ${KEY}`);
    expect(header(create, "x-blaxel-workspace")).toBe(WORKSPACE);
    expect(header(create, "blaxel-version")).toBe(BLAXEL_API_VERSION);
    expect(header(create, "user-agent")).toBe(BLAXEL_USER_AGENT);
    expect(header(create, "content-type")).toBe("application/json");
    const body = bodyOf(create) as unknown as {
      metadata: { name: string; labels: Record<string, string> };
      spec: Json;
    };
    expect(body.metadata.name).toMatch(/^kubik-[a-z0-9]{8}-1-[a-f0-9]{8}$/);
    expect(body.metadata.labels["kubik-run"]).toBe("run_12345678");
    expect(body.metadata.labels["kubik-attempt"]).toBe("1");
    expect(body.metadata.labels["kubik-create"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(body.spec).toEqual({
      region: "eu-lon-1",
      runtime: {
        image: "blaxel/base-image:latest",
        memory: 2048,
        generation: "mk3",
        envs: [{ name: "SANDBOX_DISABLE_PROCESS_LOGGING", value: "true" }],
        ttl: "5m",
      },
    });
    expect(handle.nativeId).toBe(body.metadata.name);
  });

  it("keeps the deployment region off own-key creates and sends it on server credentials", async () => {
    const fake = fakeBlaxel();
    const adapter = createBlaxelAdapter(fake.fetcher, {
      ...ENV,
      BL_REGION: "eu-lon-1",
    });
    const regionOf = (call: Call | undefined): string => {
      expect(call).toBeDefined();
      const body = bodyOf(call!) as { spec: Json };
      return String(body.spec.region);
    };
    const lastCreate = (): Call | undefined =>
      between(fake.calls, "POST", "/v0/sandboxes").at(-1);

    // A caller's own credentials never read the deployment's region tag, so
    // the create carries Blaxel's own default region instead of BL_REGION.
    await adapter.create(RUN_SPEC, BYOK);
    expect(regionOf(first(fake.calls, "POST", "/v0/sandboxes"))).toBe(
      "us-pdx-1",
    );
    await adapter.createSessionSandbox!(SESSION_SPEC, BYOK);
    expect(regionOf(lastCreate())).toBe("us-pdx-1");

    // Server credentials keep the deployment's region tag on both paths.
    await adapter.create(RUN_SPEC);
    expect(regionOf(lastCreate())).toBe("eu-lon-1");
    await adapter.createSessionSandbox!(SESSION_SPEC);
    expect(regionOf(lastCreate())).toBe("eu-lon-1");
  });

  it("sizes memory from the larger of memory and twice the vCPU, and honours image and TTL on Sessions", async () => {
    const fake = fakeBlaxel();
    const adapter = createBlaxelAdapter(fake.fetcher, ENV);
    const lastCreate = () =>
      bodyOf(
        only(
          between(fake.calls, "POST", "/v0/sandboxes").at(-1),
          "latest create",
        ),
      );
    await adapter.create({ ...RUN_SPEC, size: SIZE }, CREDS);
    expect((lastCreate().spec as Json).runtime).toMatchObject({ memory: 4096 });
    await adapter.create(
      { ...RUN_SPEC, size: { ...SIZE, vcpu: 1, memoryGb: 2 } },
      CREDS,
    );
    expect((lastCreate().spec as Json).runtime).toMatchObject({ memory: 2048 });
    await adapter.createSessionSandbox!(SESSION_SPEC, CREDS);
    expect((lastCreate().spec as Json).runtime).toMatchObject({
      memory: 2048,
      ttl: "3600s",
    });
    await adapter.createSessionSandbox!(
      { ...SESSION_SPEC, ttlSeconds: 60, image: "oven/bun:1.2.21-debian" },
      CREDS,
    );
    expect((lastCreate().spec as Json).runtime).toMatchObject({
      image: "oven/bun:1.2.21-debian",
      ttl: "300s",
    });
    expect((lastCreate().metadata as Json).labels).toMatchObject({
      "kubik-session": "sess_12345678",
      "kubik-attempt": "1",
    });
  });

  it("sends a create again after a transient credential failure, at most twice", async () => {
    const fake = fakeBlaxel();
    const delays: number[] = [];
    let refused = 0;
    const replies = [
      Response.json(
        {
          code: 403,
          error_code: "UNAUTHORIZED",
          message: "Authorization failed",
        },
        { status: 403 },
      ),
      Response.json(
        {
          code: 503,
          error_code: "AUTHENTICATION_UNAVAILABLE",
          message: "Unable to verify credentials",
          retryable: true,
          retry_after: 3,
        },
        { status: 503 },
      ),
    ];
    const fetcher: BlaxelFetch = async (input, init) => {
      if (
        init.method === "POST" &&
        input.endsWith("/v0/sandboxes") &&
        refused < 2
      ) {
        const reply = replies[refused];
        refused += 1;
        return reply;
      }
      return fake.fetcher(input, init);
    };
    const adapter = createBlaxelAdapter(fetcher, ENV, {
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    const handle = await adapter.create(RUN_SPEC, CREDS);
    expect(handle.nativeId).toMatch(/^kubik-/);
    expect(refused).toBe(2);
    expect(between(fake.calls, "POST", "/v0/sandboxes")).toHaveLength(1);
    // A backoff with jitter, then the wait the 503's own body names.
    expect(delays).toHaveLength(2);
    expect(delays[0]).toBeGreaterThanOrEqual(500);
    expect(delays[0]).toBeLessThan(1000);
    expect(delays[1]).toBe(3000);
  });

  it("waits a transient 503 by its own backoff when nothing names a wait", async () => {
    const fake = fakeBlaxel();
    const delays: number[] = [];
    let refused = 0;
    const reply = () =>
      Response.json(
        {
          code: 503,
          error_code: "AUTHENTICATION_UNAVAILABLE",
          message: "Unable to verify credentials",
          retryable: true,
        },
        { status: 503 },
      );
    const fetcher: BlaxelFetch = async (input, init) => {
      if (
        init.method === "POST" &&
        input.endsWith("/v0/sandboxes") &&
        refused < 2
      ) {
        refused += 1;
        return reply();
      }
      return fake.fetcher(input, init);
    };
    const adapter = createBlaxelAdapter(fetcher, ENV, {
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    const handle = await adapter.create(RUN_SPEC, CREDS);
    expect(handle.nativeId).toMatch(/^kubik-/);
    expect(refused).toBe(2);
    // No header and no body advice, so both waits are the adapter's own
    // backoff with jitter, not a hardcoded second.
    expect(delays).toHaveLength(2);
    expect(delays[0]).toBeGreaterThanOrEqual(500);
    expect(delays[0]).toBeLessThan(1000);
    expect(delays[1]).toBeGreaterThanOrEqual(1000);
    expect(delays[1]).toBeLessThan(1500);
  });

  it.each([
    ["the Retry-After header it sends", { "Retry-After": "2" }, 2000],
    ["an explicit zero it sends", { "Retry-After": "0" }, 0],
  ] as const)(
    "waits a transient 503 by %s",
    async (_name, headers, expected) => {
      const fake = fakeBlaxel();
      const delays: number[] = [];
      const fetcher: BlaxelFetch = async (input, init) => {
        if (
          init.method === "POST" &&
          input.endsWith("/v0/sandboxes") &&
          delays.length === 0
        ) {
          return new Response(
            JSON.stringify({
              code: 503,
              error_code: "AUTHENTICATION_UNAVAILABLE",
              message: "Unable to verify credentials",
              retryable: true,
            }),
            { status: 503, headers },
          );
        }
        return fake.fetcher(input, init);
      };
      const adapter = createBlaxelAdapter(fetcher, ENV, {
        sleep: async (ms) => {
          delays.push(ms);
        },
      });
      const handle = await adapter.create(RUN_SPEC, CREDS);
      expect(handle.nativeId).toMatch(/^kubik-/);
      expect(delays).toEqual([expected]);
    },
  );

  it.each([
    [
      "a key the API does not know",
      403,
      {
        code: 403,
        error_code: "AUTHENTICATION_FAILED",
        message: "This API key is not valid",
      },
      "setup",
    ],
    [
      "a workspace the key may not use",
      403,
      {
        code: 403,
        error_code: "WORKSPACE_ACCESS_DENIED",
        message: "no access",
      },
      "setup",
    ],
    [
      "an authentication service that says not to retry",
      503,
      {
        code: 503,
        error_code: "AUTHENTICATION_UNAVAILABLE",
        message: "down",
        retryable: false,
      },
      "infra",
    ],
    [
      "a refused request",
      400,
      { code: 400, error: "bad_request", message: "invalid sandbox spec" },
      "setup",
    ],
  ] as const)(
    "sends a create refused for %s exactly once",
    async (_name, status, body, failureClass) => {
      let creates = 0;
      const adapter = createBlaxelAdapter(
        async (input, init) => {
          if (init.method === "POST" && input.endsWith("/v0/sandboxes")) {
            creates += 1;
            return Response.json(body, { status });
          }
          if (init.method === "GET" && input.includes("/v0/sandboxes?")) {
            return Response.json({ data: [], meta: { hasMore: false } });
          }
          throw new Error(`unexpected ${init.method} ${input}`);
        },
        ENV,
        noWait,
      );
      await expect(adapter.create(RUN_SPEC, CREDS)).rejects.toMatchObject({
        failureClass,
        status,
      });
      expect(creates).toBe(1);
    },
  );

  it("gives up on the third transient credential failure", async () => {
    let creates = 0;
    const adapter = createBlaxelAdapter(
      async (input, init) => {
        if (input.endsWith("/v0/sandboxes") && init.method === "POST") {
          creates += 1;
          return Response.json(
            {
              code: 403,
              error_code: "UNAUTHORIZED",
              message: "Authorization failed",
            },
            { status: 403 },
          );
        }
        throw new Error(`unexpected ${init.method} ${input}`);
      },
      ENV,
      noWait,
    );
    await expect(adapter.create(RUN_SPEC, CREDS)).rejects.toMatchObject({
      failureClass: "setup",
      status: 403,
      message: expect.stringContaining("HTTP 403 UNAUTHORIZED"),
    });
    expect(creates).toBe(3);
  });

  it("reads the record until it is deployed after the edge cuts the create with a 504", async () => {
    const fake = fakeBlaxel();
    const delays: number[] = [];
    let reads = 0;
    const fetcher: BlaxelFetch = async (input, init) => {
      if (init.method === "POST" && input.endsWith("/v0/sandboxes")) {
        await fake.fetcher(input, init);
        return new Response("<html>gateway timeout</html>", { status: 504 });
      }
      if (init.method === "GET" && /\/v0\/sandboxes\/kubik-/.test(input)) {
        const reply = await fake.fetcher(input, init);
        reads += 1;
        return Response.json({
          ...((await reply.json()) as Json),
          status: reads === 1 ? "DEPLOYING" : "DEPLOYED",
        });
      }
      return fake.fetcher(input, init);
    };
    const adapter = createBlaxelAdapter(fetcher, ENV, {
      sleep: async (ms) => {
        delays.push(ms);
      },
    });
    const handle = await adapter.create(RUN_SPEC, CREDS);
    expect(handle.nativeId).toMatch(/^kubik-/);
    expect(between(fake.calls, "POST", "/v0/sandboxes")).toHaveLength(1);
    // The poll slows down from one second to two while the record deploys.
    expect(delays).toEqual([1000, 2000]);
    expect(reads).toBe(2);
  });

  it("reports a sandbox that failed to deploy after a 504, and deletes it", async () => {
    const fake = fakeBlaxel();
    const fetcher: BlaxelFetch = async (input, init) => {
      if (init.method === "POST" && input.endsWith("/v0/sandboxes")) {
        await fake.fetcher(input, init);
        return new Response("504", { status: 504 });
      }
      if (init.method === "GET" && /\/v0\/sandboxes\/kubik-/.test(input)) {
        const reply = await fake.fetcher(input, init);
        return Response.json({
          ...((await reply.json()) as Json),
          status: "FAILED",
        });
      }
      return fake.fetcher(input, init);
    };
    const adapter = createBlaxelAdapter(fetcher, ENV, noWait);
    await expect(adapter.create(RUN_SPEC, CREDS)).rejects.toMatchObject({
      failureClass: "infra",
      status: 500,
      message: expect.stringContaining("FAILED"),
    });
    // The failed record carries this Attempt's marker, so it is deleted.
    expect(between(fake.calls, "DELETE", "/v0/sandboxes/kubik-")).toHaveLength(
      1,
    );
  });

  it("keeps the 504 when the record never settles within the wait budget", async () => {
    const fake = fakeBlaxel();
    const fetcher: BlaxelFetch = async (input, init) => {
      if (init.method === "POST" && input.endsWith("/v0/sandboxes")) {
        await fake.fetcher(input, init);
        return new Response("504", { status: 504 });
      }
      if (init.method === "GET" && /\/v0\/sandboxes\/kubik-/.test(input)) {
        return Response.json({
          metadata: { name: "kubik-x" },
          status: "DEPLOYING",
        });
      }
      return fake.fetcher(input, init);
    };
    let clock = 1_000_000;
    const now = vi
      .spyOn(Date, "now")
      .mockImplementation(() => (clock += 60_000));
    try {
      await expect(
        createBlaxelAdapter(fetcher, ENV, noWait).create(RUN_SPEC, CREDS),
      ).rejects.toMatchObject({ failureClass: "infra", status: 504 });
    } finally {
      now.mockRestore();
    }
  });

  it.each(["data", "array"] as const)(
    "looks a failed create up by its own marker and deletes only what it owns (%s list)",
    async (shape) => {
      const fake = fakeBlaxel();
      fake.state.listShape = shape;
      fake.sandboxes.set("kubik-foreign-1", {
        record: {
          metadata: {
            name: "kubik-foreign-1",
            labels: { "kubik-create": "00000000-0000-0000-0000-000000000000" },
          },
          spec: {},
          status: "DEPLOYED",
        },
        files: new Map(),
        logs: new Map(),
        processes: new Map(),
        previews: new Map(),
      });
      const fetcher: BlaxelFetch = async (input, init) => {
        if (init.method === "POST" && input.endsWith("/v0/sandboxes")) {
          await fake.fetcher(input, init);
          return Response.json(
            { code: 500, error: "internal_error", message: "boom" },
            { status: 500 },
          );
        }
        return fake.fetcher(input, init);
      };
      const sleeps: number[] = [];
      const adapter = createBlaxelAdapter(fetcher, ENV, {
        sleep: async (ms) => {
          sleeps.push(ms);
        },
      });
      await expect(adapter.create(RUN_SPEC, CREDS)).rejects.toMatchObject({
        failureClass: "infra",
        status: 500,
      });
      const created = bodyOf(
        first(fake.calls, "POST", "/v0/sandboxes"),
      ) as unknown as {
        metadata: { name: string; labels: Record<string, string> };
      };
      const nonce = created.metadata.labels["kubik-create"];
      const list = only(
        fake.calls.find((call) => call.url.includes("/v0/sandboxes?")),
        "sandbox list request",
      );
      expect(list.method).toBe("GET");
      expect(list.url).toBe(
        `${BLAXEL_CONTROL_ORIGIN}/v0/sandboxes?limit=200&q=${nonce}&sort=createdAt%3Adesc`,
      );
      const deletes = between(fake.calls, "DELETE", "/v0/sandboxes/");
      expect(deletes.map((call) => call.url)).toEqual([
        `${BLAXEL_CONTROL_ORIGIN}/v0/sandboxes/${created.metadata.name}`,
      ]);
      expect(fake.sandboxes.has("kubik-foreign-1")).toBe(true);
      expect(fake.sandboxes.has(created.metadata.name)).toBe(false);
      // The owned sandbox is found and deleted on the first lookup.
      expect(sleeps).toHaveLength(0);
    },
  );

  it("retries the lookup while the record lags behind a create that was accepted", async () => {
    const fake = fakeBlaxel();
    let visible = false;
    const fetcher: BlaxelFetch = async (input, init) => {
      if (init.method === "POST" && input.endsWith("/v0/sandboxes")) {
        // The control plane accepted the create, then the connection dropped.
        await fake.fetcher(input, init);
        throw new TypeError("fetch failed");
      }
      if (
        init.method === "GET" &&
        input.includes("/v0/sandboxes?") &&
        !visible
      ) {
        return Response.json({ data: [], meta: { hasMore: false } });
      }
      return fake.fetcher(input, init);
    };
    const sleeps: number[] = [];
    const adapter = createBlaxelAdapter(fetcher, ENV, {
      sleep: async (ms) => {
        sleeps.push(ms);
        visible = true;
      },
    });
    await expect(adapter.create(RUN_SPEC, CREDS)).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
    });
    // The first lookup saw nothing; the second, half a second later, did.
    expect(sleeps).toEqual([500]);
    const created = (
      bodyOf(first(fake.calls, "POST", "/v0/sandboxes")) as unknown as {
        metadata: { name: string };
      }
    ).metadata.name;
    expect(
      between(fake.calls, "DELETE", `/v0/sandboxes/${created}`),
    ).toHaveLength(1);
  });

  it("fails a tracked create right away and finishes the lookup in the background", async () => {
    const fake = fakeBlaxel();
    let visible = false;
    let releaseLookup: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      releaseLookup = resolve;
    });
    const sleeps: number[] = [];
    const fetcher: BlaxelFetch = async (input, init) => {
      if (init.method === "POST" && input.endsWith("/v0/sandboxes")) {
        await fake.fetcher(input, init);
        return Response.json(
          { code: 502, error: "bad_gateway", message: "lost reply" },
          { status: 502 },
        );
      }
      if (
        init.method === "GET" &&
        input.includes("/v0/sandboxes?") &&
        !visible
      ) {
        return Response.json({ data: [], meta: { hasMore: false } });
      }
      return fake.fetcher(input, init);
    };
    const adapter = createBlaxelAdapter(fetcher, ENV, {
      sleep: async (ms) => {
        sleeps.push(ms);
        visible = true;
        await gate;
      },
    });
    const reports: Array<Promise<unknown>> = [];
    const pending = adapter.create(
      { ...RUN_SPEC, trackPendingCleanup: (report) => reports.push(report) },
      CREDS,
    );
    // The caller is told at once, while the second lookup still waits.
    await expect(pending).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
    });
    expect(reports).toHaveLength(1);
    await vi.waitFor(() => expect(sleeps).toEqual([500]));
    expect(between(fake.calls, "DELETE", "/v0/sandboxes/kubik-")).toHaveLength(
      0,
    );
    releaseLookup();
    await expect(reports[0]).resolves.toMatchObject({
      status: "settled",
      found: 1,
      deleted: 1,
    });
    expect(between(fake.calls, "DELETE", "/v0/sandboxes/kubik-")).toHaveLength(
      1,
    );
  });

  it("deletes a sandbox created after the caller gave up, and tracks that cleanup", async () => {
    const fake = fakeBlaxel();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetcher: BlaxelFetch = async (input, init) => {
      if (init.method === "POST" && input.endsWith("/v0/sandboxes")) {
        const reply = await fake.fetcher(input, init);
        await gate;
        return reply;
      }
      return fake.fetcher(input, init);
    };
    const reports: Array<Promise<unknown>> = [];
    const controller = new AbortController();
    const pending = createBlaxelAdapter(fetcher, ENV, noWait).create(
      {
        ...RUN_SPEC,
        signal: controller.signal,
        trackPendingCleanup: (report) => reports.push(report),
      },
      CREDS,
    );
    await vi.waitFor(() =>
      expect(between(fake.calls, "POST", "/v0/sandboxes")).toHaveLength(1),
    );
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      failureClass: "infra",
      status: 499,
    });
    expect(reports).toHaveLength(1);
    release();
    await expect(reports[0]).resolves.toMatchObject({
      status: "settled",
      found: 1,
      deleted: 1,
    });
    expect(between(fake.calls, "DELETE", "/v0/sandboxes/kubik-")).toHaveLength(
      1,
    );
    expect(fake.sandboxes.size).toBe(0);
  });

  it("reports a delete that fails after the budget through the final report", async () => {
    vi.useFakeTimers();
    const fake = fakeBlaxel();
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetcher: BlaxelFetch = async (input, init) => {
      if (init.method === "POST" && input.endsWith("/v0/sandboxes")) {
        const reply = await fake.fetcher(input, init);
        await gate;
        return reply;
      }
      if (init.method === "DELETE") {
        return Response.json({ error: "unavailable" }, { status: 503 });
      }
      return fake.fetcher(input, init);
    };
    const tracked: Array<{
      report: Promise<unknown>;
      meta?: PendingCleanupMetadata;
    }> = [];
    const controller = new AbortController();
    const pending = createBlaxelAdapter(fetcher, ENV, noWait).create(
      {
        ...RUN_SPEC,
        signal: controller.signal,
        trackPendingCleanup: (report, meta) => {
          tracked.push({ report, meta });
        },
      },
      CREDS,
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(between(fake.calls, "POST", "/v0/sandboxes")).toHaveLength(1);
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      failureClass: "infra",
      status: 499,
    });
    expect(tracked).toHaveLength(1);
    // The budget report settles while the create is still gated.
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(tracked[0].report).resolves.toMatchObject({
      status: "incomplete",
      reason: "budget",
    });
    // The create lands late; its delete fails with a 503.
    release();
    await vi.advanceTimersByTimeAsync(0);
    const final = await tracked[0].meta!.finalReport!;
    expect(final).toMatchObject({
      status: "incomplete",
      reason: "failed",
      found: 1,
      deleted: 0,
    });
    expect(final.failures[0]).toMatchObject({
      phase: "delete",
      target: tracked[0].meta!.target,
    });
    await expect(tracked[0].meta!.followUp).resolves.toBe("unconfirmed");
  });

  it("makes no lookup for a create the API refused", async () => {
    let creates = 0;
    const adapter = createBlaxelAdapter(
      async (input, init) => {
        if (init.method === "POST" && input.endsWith("/v0/sandboxes")) {
          creates += 1;
          return Response.json(
            { code: 401, error_code: "TOKEN_REVOKED", message: "revoked" },
            { status: 401 },
          );
        }
        throw new Error(`unexpected ${init.method} ${input}`);
      },
      ENV,
      noWait,
    );
    await expect(adapter.create(RUN_SPEC, CREDS)).rejects.toMatchObject({
      failureClass: "setup",
      status: 401,
    });
    expect(creates).toBe(1);
  });

  it("classifies size and image rejections as the adapter contract requires", async () => {
    const refusing =
      (status: number, body: unknown): BlaxelFetch =>
      async (input, init) => {
        if (init.method === "POST" && input.endsWith("/v0/sandboxes")) {
          return Response.json(body, { status });
        }
        throw new Error(`unexpected ${init.method} ${input}`);
      };
    await expect(
      createBlaxelAdapter(
        refusing(429, {
          code: 429,
          error_code: "QUOTA_EXCEEDED",
          message:
            "Quota exceeded: requested memory 8192 MB exceeds the workspace limit; limit is 4096 MB",
        }),
        ENV,
        noWait,
      ).create({ ...RUN_SPEC, size: SIZE }, CREDS),
    ).rejects.toMatchObject({ failureClass: "infra", status: 429 });
    await expect(
      createBlaxelAdapter(
        refusing(400, {
          code: 400,
          error: "bad_request",
          message: "requested resource capacity exceeded",
        }),
        ENV,
        noWait,
      ).create({ ...RUN_SPEC, size: SIZE }, CREDS),
    ).rejects.toMatchObject({ failureClass: "infra", status: 400 });
    for (const [status, body] of [
      [
        403,
        {
          code: 403,
          error_code: "WORKSPACE_ACCESS_DENIED",
          message: "Insufficient permissions",
        },
      ],
      [404, { code: 404, error: "not_found", message: "Resource not found" }],
      [
        400,
        {
          code: 400,
          error: "bad_request",
          message: "invalid sandbox spec: unknown field ports",
        },
      ],
    ] as const) {
      await expect(
        createBlaxelAdapter(refusing(status, body), ENV, noWait).create(
          { ...RUN_SPEC, size: SIZE },
          CREDS,
        ),
      ).rejects.toMatchObject({ failureClass: "setup", status });
    }
    // A bad image is the caller's mistake even when the message names a size.
    await expect(
      createBlaxelAdapter(
        refusing(400, {
          code: 400,
          error: "bad_request",
          message: "image manifest not found (memory 4096)",
        }),
        ENV,
        noWait,
      ).createSessionSandbox!(
        { ...SESSION_SPEC, image: "oven/bun:nope", size: SIZE },
        CREDS,
      ),
    ).rejects.toMatchObject({ failureClass: "setup", status: 400 });
  });

  it("scrubs the key and the workspace from every error path", async () => {
    // An error page that is not JSON contributes no text at all.
    const blocked = await messageOf(
      createBlaxelAdapter(
        createReplying(
          async () =>
            new Response(
              `Authorization failed for ${KEY} in workspace ${WORKSPACE}`,
              { status: 403 },
            ),
        ),
        ENV,
        noWait,
      ).create(RUN_SPEC, CREDS),
    );
    expect(blocked).not.toContain(KEY);
    expect(blocked).not.toContain(WORKSPACE);
    expect(blocked).toContain("HTTP 403");

    const refused = await messageOf(
      createBlaxelAdapter(
        createReplying(() =>
          Response.json(
            {
              error: {
                message: `Authorization failed for ${KEY} in workspace ${WORKSPACE}`,
              },
            },
            { status: 403 },
          ),
        ),
        ENV,
        noWait,
      ).create(RUN_SPEC, CREDS),
    );
    expect(refused).not.toContain(KEY);
    expect(refused).not.toContain(WORKSPACE);
    expect(refused).toContain("[REDACTED]");
    expect(refused).toContain("HTTP 403");

    const unauthorized = await messageOf(
      createBlaxelAdapter(
        createReplying(() =>
          Response.json(
            {
              error: `bad key ${KEY}`,
              message: `workspace ${WORKSPACE} refused`,
            },
            { status: 401 },
          ),
        ),
        ENV,
        noWait,
      ).create(RUN_SPEC, CREDS),
    );
    expect(unauthorized).not.toContain(KEY);
    expect(unauthorized).not.toContain(WORKSPACE);

    const dropped = await messageOf(
      createBlaxelAdapter(
        async () => {
          throw new TypeError(`fetch failed for ${KEY} (${WORKSPACE})`);
        },
        ENV,
        noWait,
      ).create(RUN_SPEC, CREDS),
    );
    expect(dropped).not.toContain(KEY);
    expect(dropped).not.toContain(WORKSPACE);

    // The data plane scrubs the same values.
    const fake = fakeBlaxel();
    const leaking: BlaxelFetch = async (input, init) =>
      isProcessPost({ url: input, method: init.method })
        ? Response.json(
            {
              error: `bad key ${KEY}`,
              message: `workspace ${WORKSPACE} refused`,
            },
            { status: 401 },
          )
        : fake.fetcher(input, init);
    const handle = await createBlaxelAdapter(leaking, ENV).create(
      RUN_SPEC,
      CREDS,
    );
    const dataPlane = await messageOf(
      handle.exec("true", { timeoutSeconds: 5 }),
    );
    expect(dataPlane).not.toContain(KEY);
    expect(dataPlane).not.toContain(WORKSPACE);
  });

  it("scrubs the key and the workspace from a registered error code", async () => {
    const coded = await messageOf(
      createBlaxelAdapter(
        createReplying(() =>
          Response.json(
            {
              error_code: `BAD_${KEY}`,
              message: `workspace ${WORKSPACE} refused the key`,
            },
            { status: 403 },
          ),
        ),
        ENV,
        noWait,
      ).create(RUN_SPEC, CREDS),
    );
    expect(coded).not.toContain(KEY);
    expect(coded).not.toContain(WORKSPACE);
    expect(coded).toContain("HTTP 403");
  });

  it("refuses an empty or relative sandbox reference without a request", async () => {
    const fake = fakeBlaxel();
    const adapter = createBlaxelAdapter(fake.fetcher, ENV);
    for (const ref of ["", ".", ".."]) {
      await expect(adapter.killByRef(ref, CREDS)).rejects.toMatchObject({
        failureClass: "setup",
        status: 400,
      });
    }
    expect(fake.calls).toHaveLength(0);
  });

  it("renews the TTL by reading the record and writing it back with the new TTL", async () => {
    const fake = fakeBlaxel();
    const adapter = createBlaxelAdapter(fake.fetcher, ENV);
    const handle = await adapter.createSessionSandbox!(SESSION_SPEC, CREDS);
    const createdAt = Date.now() - 600_000;
    const renewed = await handle.renewTtl(3600, createdAt);
    expect(
      between(fake.calls, "GET", `/v0/sandboxes/${handle.nativeId}`),
    ).toHaveLength(1);
    const written = bodyOf(
      first(fake.calls, "PUT", `/v0/sandboxes/${handle.nativeId}`),
    );
    // Ten minutes have elapsed since the Session was created, so the
    // max-age TTL covers those and the hour asked for.
    const runtime = (written.spec as Json).runtime as Json & { ttl: string };
    const seconds = Number.parseInt(runtime.ttl, 10);
    expect(seconds).toBeGreaterThanOrEqual(4200);
    expect(seconds).toBeLessThanOrEqual(4202);
    expect(written).toMatchObject({ metadata: { name: handle.nativeId } });
    expect(runtime).toMatchObject({ image: "blaxel/base-image:latest" });
    expect(renewed).toEqual({
      providerRenewed: true,
      note: `Blaxel max-age TTL updated to ${runtime.ttl}`,
    });
    expect(fake.sandboxes.get(handle.nativeId)?.record).toMatchObject({
      spec: { runtime: { ttl: runtime.ttl } },
    });
  });

  it("kills by exact reference, treats a 404 as done, and does not retry a DELETE", async () => {
    const fake = fakeBlaxel();
    const adapter = createBlaxelAdapter(fake.fetcher, ENV);
    await adapter.create(RUN_SPEC, CREDS);
    await adapter.killByRef("kubik-exact-ref-1", CREDS);
    const deletes = between(fake.calls, "DELETE", "/v0/sandboxes/");
    expect(deletes.map((call) => call.url)).toEqual([
      `${BLAXEL_CONTROL_ORIGIN}/v0/sandboxes/kubik-exact-ref-1`,
    ]);
    expect(
      header(first(deletes, "DELETE", "/v0/sandboxes/"), "authorization"),
    ).toBe(`Bearer ${KEY}`);

    let outages = 1;
    const flaky: BlaxelFetch = async (input, init) => {
      if (init.method === "DELETE" && outages > 0) {
        outages -= 1;
        return new Response("unavailable", { status: 503 });
      }
      return fake.fetcher(input, init);
    };
    await expect(
      createBlaxelAdapter(flaky, ENV).killByRef("kubik-flaky-ref", BYOK),
    ).rejects.toMatchObject({ failureClass: "infra", status: 503 });
    expect(outages).toBe(0);
    // Already gone: an absent sandbox is a finished delete.
    await expect(
      adapter.killByRef("kubik-gone-ref", CREDS),
    ).resolves.toBeUndefined();
  });

  it("retries an idempotent GET at most twice after a transient status", async () => {
    const fake = fakeBlaxel();
    fake.state.getOutages = [503, 504, 503];
    const adapter = createBlaxelAdapter(fake.fetcher, ENV);
    const handle = await adapter.create(RUN_SPEC, CREDS);
    // The third outage is one too many.
    await expect(
      adapter.connectSessionSandbox!(handle.nativeId, CREDS),
    ).rejects.toMatchObject({ failureClass: "infra", status: 503 });
    expect(
      between(fake.calls, "GET", `/v0/sandboxes/${handle.nativeId}`),
    ).toHaveLength(3);
    await adapter.connectSessionSandbox!(handle.nativeId, CREDS);
    expect(
      between(fake.calls, "GET", `/v0/sandboxes/${handle.nativeId}`),
    ).toHaveLength(4);
  });

  it("runs shared and BYOK requests at the same time without mixing credentials", async () => {
    const fake = fakeBlaxel();
    let inFlight = 0;
    let maxInFlight = 0;
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetcher: BlaxelFetch = async (input, init) => {
      if (init.method === "POST" && input.endsWith("/v0/sandboxes")) {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await gate;
        inFlight -= 1;
      }
      return fake.fetcher(input, init);
    };
    const adapter = createBlaxelAdapter(fetcher, ENV);
    const creates = [
      adapter.create({ ...RUN_SPEC, runId: "run_shared_1" }),
      adapter.create({ ...RUN_SPEC, runId: "run_shared_2" }),
      adapter.create({ ...RUN_SPEC, runId: "run_byok_1" }, BYOK),
    ];
    await vi.waitFor(() => expect(inFlight).toBe(3));
    release();
    const handles = await Promise.all(creates);
    // No lock: every create was on the wire at once.
    expect(maxInFlight).toBe(3);
    const credentialsOf = (call: Call) => [
      header(call, "authorization"),
      header(call, "x-blaxel-workspace"),
    ];
    const byRun = new Map(
      between(fake.calls, "POST", "/v0/sandboxes").map((call) => {
        const metadata = (bodyOf(call).metadata as Json).labels as Record<
          string,
          string
        >;
        return [metadata["kubik-run"], credentialsOf(call)];
      }),
    );
    expect(byRun.get("run_shared_1")).toEqual([`Bearer ${KEY}`, WORKSPACE]);
    expect(byRun.get("run_shared_2")).toEqual([`Bearer ${KEY}`, WORKSPACE]);
    expect(byRun.get("run_byok_1")).toEqual([
      `Bearer ${BYOK.blaxelApiKey}`,
      BYOK.blaxelWorkspace,
    ]);
    // Later requests of each handle keep their own credentials too.
    await Promise.all([
      handles[0]?.exec("a", { timeoutSeconds: 5 }),
      handles[2]?.exec("c", { timeoutSeconds: 5 }),
    ]);
    expect(between(fake.calls, "POST", "/process").map(credentialsOf)).toEqual([
      [`Bearer ${KEY}`, WORKSPACE],
      [`Bearer ${BYOK.blaxelApiKey}`, BYOK.blaxelWorkspace],
    ]);
  });

  it("refuses a redirect on every request", async () => {
    const fake = fakeBlaxel();
    const adapter = createBlaxelAdapter(fake.fetcher, ENV);
    const handle = await adapter.createSessionSandbox!(SESSION_SPEC, CREDS);
    await handle.exec("true", { timeoutSeconds: 5 });
    await handle.writeFile("/tmp/a.txt", new Uint8Array([1]));
    await handle.readFile("/tmp/a.txt", 16);
    await handle.getPreviewUrl!(3000);
    await handle.renewTtl(3600);
    await handle.kill();
    expect(fake.calls.length).toBeGreaterThan(5);
    expect(new Set(fake.calls.map((call) => call.redirect))).toEqual(
      new Set(["error"]),
    );
    // No destination other than the pinned control origin and the run host.
    expect(new Set(fake.calls.map((call) => new URL(call.url).origin))).toEqual(
      new Set([BLAXEL_CONTROL_ORIGIN, RUN_ORIGIN]),
    );
  });
});

describe("Blaxel data plane addresses", () => {
  it("uses the URL Blaxel issued and keeps its pathname prefix", async () => {
    const fake = fakeBlaxel();
    fake.state.sandboxUrl = "https://example-sandbox.bl.run/prefix/";
    const adapter = createBlaxelAdapter(fake.fetcher, ENV);
    const handle = await adapter.create(RUN_SPEC, CREDS);
    await handle.exec("echo hi", { timeoutSeconds: 5 });
    const exec = first(fake.calls, "POST", "/process");
    expect(exec.url).toBe("https://example-sandbox.bl.run/prefix/process");
    expect(header(exec, "authorization")).toBe(`Bearer ${KEY}`);
    expect(header(exec, "x-blaxel-workspace")).toBe(WORKSPACE);
    expect(header(exec, "blaxel-version")).toBe(BLAXEL_API_VERSION);
    expect(header(exec, "user-agent")).toBe(BLAXEL_USER_AGENT);
    expect(header(exec, "accept")).toBe("application/x-ndjson");
    expect(header(exec, "content-type")).toBe("application/json");
  });

  it("falls back to the run host when the record carries no URL", () => {
    expect(
      resolveBlaxelSandboxBaseUrl(
        { metadata: { name: "sb-1" } },
        WORKSPACE,
        "sb-1",
      ),
    ).toBe(`${RUN_ORIGIN}/${WORKSPACE}/sandboxes/sb-1/`);
    expect(
      resolveBlaxelSandboxBaseUrl(
        { metadata: { name: "sb-1", url: "" } },
        "ws one",
        "sb-1",
      ),
    ).toBe(`${RUN_ORIGIN}/ws%20one/sandboxes/sb-1/`);
    expect(
      resolveBlaxelSandboxBaseUrl(
        { metadata: { name: "sb-1", url: "https://abc.bl.run" } },
        WORKSPACE,
        "sb-1",
      ),
    ).toBe("https://abc.bl.run/");
    expect(
      resolveBlaxelSandboxBaseUrl(
        { metadata: { name: "sb-1", url: "https://any.us-pdx-1.bl.run/x" } },
        WORKSPACE,
        "sb-1",
      ),
    ).toBe("https://any.us-pdx-1.bl.run/x/");
  });

  it.each([
    ["a plain http URL", "http://run.blaxel.ai/ws/sandboxes/sb-1"],
    ["user info", "https://user:pass@run.blaxel.ai/ws/sandboxes/sb-1"],
    ["a user name only", "https://attacker@abc.bl.run/"],
    [
      "a host that only ends like an allowed one",
      "https://evilbl.run/ws/sandboxes/sb-1",
    ],
    ["a host that is not Blaxel's", "https://evil.example/ws/sandboxes/sb-1"],
    [
      "a host that merely contains an allowed one",
      "https://run.blaxel.ai.evil.example/",
    ],
    ["an IP literal", "https://127.0.0.1/ws/sandboxes/sb-1"],
    ["an IPv6 literal", "https://[::1]/ws/sandboxes/sb-1"],
    ["a leading dot host", "https://.bl.run/ws/sandboxes/sb-1"],
    ["an empty label host", "https://a..bl.run/ws/sandboxes/sb-1"],
    ["a trailing dot host", "https://abc.bl.run./ws/sandboxes/sb-1"],
    ["a non-default port", "https://run.blaxel.ai:8443/ws/sandboxes/sb-1"],
    ["a query string", "https://run.blaxel.ai/ws/sandboxes/sb-1?next=evil"],
    ["a fragment", "https://run.blaxel.ai/ws/sandboxes/sb-1#x"],
    ["a value that is not a URL", "not a url"],
  ])("refuses %s as a data-plane address", (_name, url) => {
    const record = { metadata: { name: "sb-1", url } };
    expect(() =>
      resolveBlaxelSandboxBaseUrl(record, WORKSPACE, "sb-1"),
    ).toThrow(ProviderAdapterError);
    expect(() =>
      resolveBlaxelSandboxBaseUrl(record, WORKSPACE, "sb-1"),
    ).toThrow(/not an allowed HTTPS address/);
  });

  it("attaches no credential to a refused address and deletes the sandbox it belongs to", async () => {
    const fake = fakeBlaxel();
    fake.state.sandboxUrl = "https://evil.example/sb";
    const visited: string[] = [];
    const fetcher: BlaxelFetch = async (input, init) => {
      visited.push(new URL(input).origin);
      return fake.fetcher(input, init);
    };
    const adapter = createBlaxelAdapter(fetcher, ENV);
    await expect(adapter.create(RUN_SPEC, CREDS)).rejects.toMatchObject({
      providerId: "blaxel",
      failureClass: "setup",
      status: 400,
    });
    expect([...new Set(visited)]).toEqual([BLAXEL_CONTROL_ORIGIN]);
    expect(between(fake.calls, "DELETE", "/v0/sandboxes/kubik-")).toHaveLength(
      1,
    );
  });

  it("awaits the delete of a sandbox whose address was refused before reporting it", async () => {
    const fake = fakeBlaxel();
    fake.state.sandboxUrl = "https://evil.example/sb";
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const fetcher: BlaxelFetch = async (input, init) => {
      if (init.method === "DELETE" && input.includes("/v0/sandboxes/")) {
        await gate;
      }
      return fake.fetcher(input, init);
    };
    const adapter = createBlaxelAdapter(fetcher, ENV);
    const pending = adapter.create(RUN_SPEC, CREDS);
    // The deletion is awaited, so the refusal cannot be reported while the
    // delete is still running.
    const settled = await Promise.race([
      pending.then(
        () => "resolved",
        () => "rejected",
      ),
      new Promise<string>((resolve) =>
        setTimeout(() => resolve("pending"), 25),
      ),
    ]);
    expect(settled).toBe("pending");
    release();
    await expect(pending).rejects.toMatchObject({
      failureClass: "setup",
      status: 400,
    });
    expect(between(fake.calls, "DELETE", "/v0/sandboxes/kubik-")).toHaveLength(
      1,
    );
  });

  it("tracks the delete of a refused sandbox for a caller that reports cleanups", async () => {
    const fake = fakeBlaxel();
    fake.state.sandboxUrl = "https://evil.example/sb";
    const reports: Array<Promise<unknown>> = [];
    const adapter = createBlaxelAdapter(fake.fetcher, ENV);
    await expect(
      adapter.create(
        { ...RUN_SPEC, trackPendingCleanup: (report) => reports.push(report) },
        CREDS,
      ),
    ).rejects.toMatchObject({ failureClass: "setup", status: 400 });
    expect(reports).toHaveLength(1);
    await expect(reports[0]).resolves.toMatchObject({
      status: "settled",
      found: 1,
      deleted: 1,
    });
    expect(between(fake.calls, "DELETE", "/v0/sandboxes/kubik-")).toHaveLength(
      1,
    );
  });

  it("refuses a refused address on connect and deletes nothing", async () => {
    const fake = fakeBlaxel();
    fake.sandboxes.set("kubik-existing", {
      record: {
        metadata: { name: "kubik-existing", url: "https://evil.example/sb" },
        status: "DEPLOYED",
      },
      files: new Map(),
      logs: new Map(),
      processes: new Map(),
      previews: new Map(),
    });
    const adapter = createBlaxelAdapter(fake.fetcher, ENV);
    await expect(
      adapter.connectSessionSandbox!("kubik-existing", CREDS),
    ).rejects.toMatchObject({ failureClass: "setup", status: 400 });
    // The sandbox predates the request, so an address it cannot be reached
    // on never deletes it.
    expect(fake.calls.filter((call) => call.method === "DELETE")).toHaveLength(
      0,
    );
    expect(fake.sandboxes.has("kubik-existing")).toBe(true);
  });
});

describe("Blaxel exec", () => {
  it("streams output and keepalives split across chunk boundaries and parses the result twice", async () => {
    const fake = fakeBlaxel();
    fake.state.execEvents = [
      { type: "stdout", data: "hi🚀" },
      { type: "keepalive" },
      { type: "stderr", data: "warn\n" },
      { type: "stdout", data: "ok\n" },
    ];
    fake.state.execChunkBytes = 1;
    const adapter = createBlaxelAdapter(fake.fetcher, ENV);
    const handle = await adapter.create(RUN_SPEC, CREDS);
    const out: string[] = [];
    const err: string[] = [];
    const result = await handle.exec("echo hi && echo warn >&2", {
      timeoutSeconds: 30,
      onStdout: (chunk) => out.push(chunk),
      onStderr: (chunk) => err.push(chunk),
    });
    expect(out).toEqual(["hi🚀", "ok\n"]);
    expect(err).toEqual(["warn\n"]);
    expect(result).toMatchObject({ exitCode: 0, stdout: "ok\n", stderr: "" });
    expect(result.durationMs).toBeGreaterThan(0);
    expect(bodyOf(first(fake.calls, "POST", "/process"))).toEqual({
      command: "echo hi && echo warn >&2",
      name: expect.stringMatching(/^kubik-exec-[a-f0-9]{8}$/),
      timeout: 30,
      waitForCompletion: true,
    });
    // The command ran under its own name and was not stopped afterwards.
    expect(between(fake.calls, "DELETE", "/kill")).toHaveLength(0);
  });

  it("reads one JSON result when the sandbox does not stream", async () => {
    const fake = fakeBlaxel();
    const fetcher = answering(fake, isProcessPost, () =>
      Response.json({
        pid: "77",
        name: "legacy",
        status: "completed",
        exitCode: 3,
        stdout: "legacy out\n",
        stderr: "",
      }),
    );
    const adapter = createBlaxelAdapter(fetcher, ENV);
    const handle = await adapter.create(RUN_SPEC, CREDS);
    const out: string[] = [];
    const result = await handle.exec("true", {
      timeoutSeconds: 5,
      onStdout: (chunk) => out.push(chunk),
    });
    expect(result).toMatchObject({
      exitCode: 3,
      stdout: "legacy out\n",
      stderr: "",
    });
    expect(out).toEqual(["legacy out\n"]);
  });

  it("waits for a command the sandbox reports as still running", async () => {
    const fake = fakeBlaxel();
    fake.state.waitReplies = [
      { pid: "91", name: "slow", status: "running" },
      {
        pid: "91",
        name: "slow",
        status: "completed",
        exitCode: 0,
        stdout: "done\n",
        stderr: "",
      },
    ];
    const adapter = createBlaxelAdapter(
      answering(fake, isProcessPost, () => runningResult("91", "slow")),
      ENV,
    );
    const handle = await adapter.create(RUN_SPEC, CREDS);
    const result = await handle.exec("sleep 1", { timeoutSeconds: 30 });
    expect(result).toMatchObject({ exitCode: 0, stdout: "done\n" });
    const waits = fake.calls.filter((call) =>
      call.url.includes("/process/91/wait?"),
    );
    // Each hold is capped at the time left: 45 seconds, then one second less
    // after the pause between two waits.
    expect(waits.map((call) => call.url.slice(call.url.indexOf("?")))).toEqual([
      "?timeout=45",
      "?timeout=44",
    ]);
    expect(waits.map((call) => call.method)).toEqual(["GET", "GET"]);
  });

  it("caps one wait hold at 119 seconds", async () => {
    const fake = fakeBlaxel();
    fake.state.waitReplies = [
      {
        pid: "92",
        name: "long",
        status: "completed",
        exitCode: 0,
        stdout: "",
        stderr: "",
      },
    ];
    const adapter = createBlaxelAdapter(
      answering(fake, isProcessPost, () => runningResult("92", "long")),
      ENV,
    );
    const handle = await adapter.create(RUN_SPEC, CREDS);
    await handle.exec("sleep 200", { timeoutSeconds: 200 });
    const wait = only(
      fake.calls.find((call) => call.url.includes("/wait?")),
      "wait request",
    );
    expect(wait.url.endsWith("/process/92/wait?timeout=119")).toBe(true);
  });

  it("polls the process when the sandbox has no wait route", async () => {
    const fake = fakeBlaxel();
    fake.state.waitReplies = ["plain-404"];
    const adapter = createBlaxelAdapter(
      answering(fake, isProcessPost, () => runningResult("93", "legacy-wait")),
      ENV,
    );
    const handle = await adapter.create(RUN_SPEC, CREDS);
    const sandbox = only(
      fake.sandboxes.get(handle.nativeId),
      "created sandbox",
    );
    sandbox.processes.set("legacy-wait", {
      pid: "93",
      name: "legacy-wait",
      status: "completed",
      exitCode: 0,
      stdout: "polled\n",
    });
    const result = await handle.exec("true", { timeoutSeconds: 30 });
    expect(result).toMatchObject({ exitCode: 0, stdout: "polled\n" });
    expect(
      fake.calls.filter((call) => call.url.includes("/wait?")),
    ).toHaveLength(1);
    expect(
      fake.calls.filter((call) => call.url.endsWith("/process/93")),
    ).toHaveLength(1);
  });

  it("treats a JSON 404 from the wait route as a process that is gone", async () => {
    const fake = fakeBlaxel();
    const starting = answering(fake, isProcessPost, () =>
      runningResult("94", "gone"),
    );
    const missing: BlaxelFetch = async (input, init) =>
      input.includes("/wait?") ? notFound() : starting(input, init);
    const adapter = createBlaxelAdapter(missing, ENV);
    const handle = await adapter.create(RUN_SPEC, CREDS);
    await expect(
      handle.exec("true", { timeoutSeconds: 5 }),
    ).rejects.toMatchObject({
      status: 404,
    });
    expect(between(fake.calls, "GET", "/process/94")).toHaveLength(0);
  });

  it("ends an error event as a failure and never sends a command again", async () => {
    const fake = fakeBlaxel();
    let posts = 0;
    const failing = answering(fake, isProcessPost, () => {
      posts += 1;
      return ndjson([
        { type: "stdout", data: "partial" },
        { type: "error", data: "sandbox exploded" },
      ]);
    });
    const handle = await createBlaxelAdapter(failing, ENV).create(
      RUN_SPEC,
      CREDS,
    );
    const out: string[] = [];
    await expect(
      handle.exec("boom", {
        timeoutSeconds: 5,
        onStdout: (chunk) => out.push(chunk),
      }),
    ).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
      message: "Blaxel process error: sandbox exploded",
    });
    expect(out).toEqual(["partial"]);
    expect(posts).toBe(1);
    // The stream failed after the command started, so it is stopped.
    expect(between(fake.calls, "DELETE", "/kill")).toHaveLength(1);

    let dropped = 0;
    const dropping = answering(fake, isProcessPost, () => {
      dropped += 1;
      throw new TypeError("fetch failed");
    });
    const other = await createBlaxelAdapter(dropping, ENV).create(
      RUN_SPEC,
      CREDS,
    );
    await expect(
      other.exec("boom", { timeoutSeconds: 5 }),
    ).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
    });
    expect(dropped).toBe(1);
  });

  it("scrubs a stream that fails mid-read, and stops the command it left running", async () => {
    const fake = fakeBlaxel();
    const breaking = answering(
      fake,
      isProcessPost,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  `${JSON.stringify({ type: "stdout", data: "x" })}\n`,
                ),
              );
              controller.error(
                new TypeError(`read failed for ${KEY} (${WORKSPACE})`),
              );
            },
          }),
          { status: 200, headers: { "content-type": "application/x-ndjson" } },
        ),
    );
    const handle = await createBlaxelAdapter(breaking, ENV).create(
      RUN_SPEC,
      CREDS,
    );
    const message = await messageOf(handle.exec("boom", { timeoutSeconds: 5 }));
    expect(message).toContain("Blaxel request failed:");
    expect(message).not.toContain(KEY);
    expect(message).not.toContain(WORKSPACE);
    // The stream failed after the command started, so it is stopped.
    const kills = between(fake.calls, "DELETE", "/kill");
    expect(kills).toHaveLength(1);
    expect(kills[0]?.url).toMatch(/\/process\/kubik-exec-[a-f0-9]{8}\/kill$/);
  });

  it("scrubs the key and the workspace from an error event", async () => {
    const fake = fakeBlaxel();
    const failing = answering(fake, isProcessPost, () =>
      ndjson([
        {
          type: "error",
          data: `sandbox exploded for ${KEY} in ${WORKSPACE}`,
        },
      ]),
    );
    const handle = await createBlaxelAdapter(failing, ENV).create(
      RUN_SPEC,
      CREDS,
    );
    const message = await messageOf(handle.exec("boom", { timeoutSeconds: 5 }));
    expect(message).toContain("Blaxel process error:");
    expect(message).not.toContain(KEY);
    expect(message).not.toContain(WORKSPACE);
  });

  it("refuses an exec stream line over the limit, newline included", async () => {
    const fake = fakeBlaxel();
    // One whole line that ends with a newline, so it cannot slip past a
    // limit that is only checked on the bytes still waiting for one.
    const bytes = new Uint8Array(BLAXEL_MAX_STREAM_LINE_BYTES + 2);
    bytes.fill(0x61);
    bytes[bytes.byteLength - 1] = 0x0a;
    const oversized = answering(
      fake,
      isProcessPost,
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes);
              controller.close();
            },
          }),
          { status: 200, headers: { "content-type": "application/x-ndjson" } },
        ),
    );
    const handle = await createBlaxelAdapter(oversized, ENV).create(
      RUN_SPEC,
      CREDS,
    );
    await expect(
      handle.exec("big", { timeoutSeconds: 30 }),
    ).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
      message: `Blaxel exec stream line exceeded the ${BLAXEL_MAX_STREAM_LINE_BYTES} byte limit`,
    });
    // The refusal is the reply's own failure, so no kill is sent for it.
    expect(between(fake.calls, "DELETE", "/kill")).toHaveLength(0);
  });

  it("scrubs an unknown process status a wait reports", async () => {
    const fake = fakeBlaxel();
    fake.state.waitReplies = [
      {
        pid: "96",
        name: "weird",
        status: `stuck on ${KEY} in ${WORKSPACE}`,
      },
    ];
    const adapter = createBlaxelAdapter(
      answering(fake, isProcessPost, () => runningResult("96", "weird")),
      ENV,
    );
    const handle = await adapter.create(RUN_SPEC, CREDS);
    const message = await messageOf(handle.exec("wait", { timeoutSeconds: 5 }));
    expect(message).toContain("Blaxel process has an unknown status:");
    expect(message).not.toContain(KEY);
    expect(message).not.toContain(WORKSPACE);
  });

  it("reports a command that ran out of time as the caller's failure", async () => {
    const fake = fakeBlaxel();
    const killed = createBlaxelAdapter(
      answering(fake, isProcessPost, () =>
        ndjson([
          {
            type: "result",
            data: JSON.stringify({
              pid: "95",
              name: "slow",
              status: "killed",
              exitCode: 137,
            }),
          },
        ]),
      ),
      ENV,
    );
    const handle = await killed.create(RUN_SPEC, CREDS);
    await expect(
      handle.exec("sleep 100", { timeoutSeconds: 1 }),
    ).rejects.toMatchObject({
      providerId: "blaxel",
      failureClass: "command",
      status: 408,
      message: "Blaxel process killed before completion",
    });

    const timedOut = createBlaxelAdapter(
      answering(fake, isProcessPost, () =>
        Response.json(
          {
            error: "request_timeout",
            message: "process timed out after 1 seconds",
          },
          { status: 408 },
        ),
      ),
      ENV,
    );
    const other = await timedOut.create(RUN_SPEC, CREDS);
    const error = await other.exec("sleep 100", { timeoutSeconds: 1 }).then(
      () => null,
      (e: unknown) => e as ProviderAdapterError,
    );
    expect(error).toMatchObject({ failureClass: "command", status: 408 });
    expect(error?.message).toContain("process timed out after 1 seconds");
  });

  it("stops a command whose request the caller aborted, and reports the caller's reason", async () => {
    const fake = fakeBlaxel();
    let posts = 0;
    const hanging = answering(fake, isProcessPost, () => {
      posts += 1;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(stream) {
            stream.enqueue(
              encoder.encode(
                `${JSON.stringify({ type: "stdout", data: "x" })}\n`,
              ),
            );
          },
        }),
        { status: 200, headers: { "content-type": "application/x-ndjson" } },
      );
    });
    const handle = await createBlaxelAdapter(hanging, ENV).create(
      RUN_SPEC,
      CREDS,
    );
    const caller = new AbortController();
    const pending = handle.exec("sleep 100", {
      timeoutSeconds: 60,
      signal: caller.signal,
    });
    await vi.waitFor(() => expect(posts).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 20));
    caller.abort(new Error("caller stopped"));
    await expect(pending).rejects.toThrow("caller stopped");
    // The command was started under its own name, so it is stopped by it.
    const kills = between(fake.calls, "DELETE", "/kill");
    expect(kills).toHaveLength(1);
    expect(kills[0]?.url).toMatch(/\/process\/kubik-exec-[a-f0-9]{8}\/kill$/);
    expect(posts).toBe(1);
  });
});

describe("Blaxel detached Session Commands", () => {
  async function session(fake = fakeBlaxel()) {
    const adapter = createBlaxelAdapter(fake.fetcher, ENV);
    const handle = await adapter.createSessionSandbox!(SESSION_SPEC, CREDS);
    return { fake, handle };
  }

  it("starts a detached command with its own log files, polls them in slices and kills it", async () => {
    const { fake, handle } = await session();
    const started = await handle.startDetached("npm run dev", {
      cmdId: "dev1",
      cwd: "/app",
    });
    const startBody = bodyOf(
      first(fake.calls, "POST", "/process"),
    ) as unknown as {
      name: string;
      command: string;
      keepAlive: boolean;
      timeout: number;
      waitForCompletion: boolean;
      workingDir: string;
    };
    expect(startBody).toMatchObject({
      name: expect.stringMatching(/^kubik-dev1-[a-f0-9]{8}$/),
      keepAlive: true,
      timeout: 0,
      waitForCompletion: false,
      workingDir: "/app",
    });
    expect(startBody.command).toContain("mkdir -p -- '/tmp/.kubik-logs/");
    expect(startBody.command).toContain("exec >'/tmp/.kubik-logs/");
    expect(startBody.command).toContain("; npm run dev");
    const [processRef, logToken] = started.remoteCommandRef.split("::");
    expect(processRef).toMatch(/^kubik-dev1-[a-f0-9]{8}$/);
    expect(logToken).toMatch(/^dev1-/);
    expect(started).toMatchObject({ pid: 4242 });
    const poll = (stdoutOffset: number, stderrOffset: number) =>
      handle.pollDetached(started.remoteCommandRef, {
        stdoutOffset,
        stderrOffset,
        maxBytes: 256 * 1024,
      });

    fake.detachedLogs(handle.nativeId, logToken ?? "", "out1\n", "err1\n");
    const firstPoll = await poll(0, 0);
    expect(firstPoll).toEqual({
      status: "running",
      stdoutChunk: "out1\n",
      stderrChunk: "err1\n",
      nextStdoutOffset: 5,
      nextStderrOffset: 5,
    });

    fake.detachedLogs(
      handle.nativeId,
      logToken ?? "",
      "out1\nout2\n",
      "err1\n",
    );
    fake.endProcess(handle.nativeId, processRef ?? "", "completed", 0);
    const second = await poll(
      firstPoll.nextStdoutOffset,
      firstPoll.nextStderrOffset,
    );
    expect(second).toEqual({
      status: "exited",
      exitCode: 0,
      stdoutChunk: "out2\n",
      stderrChunk: "",
      nextStdoutOffset: 10,
      nextStderrOffset: 5,
    });
    // The log files are removed once the output is drained.
    expect(only(fake.sandboxes.get(handle.nativeId), "sandbox").logs.size).toBe(
      0,
    );
    expect(between(fake.calls, "GET", `/process/${processRef}`)).toHaveLength(
      2,
    );

    await handle.killDetached(started.remoteCommandRef);
    expect(
      between(fake.calls, "DELETE", `/process/${processRef}/kill`),
    ).toHaveLength(1);
  });

  it("asks a detached start for JSON and a foreground exec for a stream", async () => {
    const { fake, handle } = await session();
    await handle.startDetached("npm run dev", { cmdId: "accept" });
    const detached = first(fake.calls, "POST", "/process");
    expect(header(detached, "accept")).toBe("application/json");
    expect(bodyOf(detached)).toMatchObject({ waitForCompletion: false });
    await handle.exec("true", { timeoutSeconds: 5 });
    const posts = between(fake.calls, "POST", "/process");
    expect(posts).toHaveLength(2);
    const foreground = only(posts[1], "second process request");
    expect(header(foreground, "accept")).toBe("application/x-ndjson");
    expect(bodyOf(foreground)).toMatchObject({ waitForCompletion: true });
  });

  it("holds back a character split at the end of a slice", async () => {
    const { fake, handle } = await session();
    const started = await handle.startDetached("yes", { cmdId: "split" });
    const [processRef, logToken] = started.remoteCommandRef.split("::");
    fake.detachedLogs(handle.nativeId, logToken ?? "", "a🚀b", "");
    fake.endProcess(handle.nativeId, processRef ?? "", "completed", 0);
    const firstPoll = await handle.pollDetached(started.remoteCommandRef, {
      stdoutOffset: 0,
      stderrOffset: 0,
      maxBytes: 2,
    });
    expect(firstPoll).toMatchObject({
      status: "running",
      stdoutChunk: "a",
      nextStdoutOffset: 1,
    });
    const rest = await handle.pollDetached(started.remoteCommandRef, {
      stdoutOffset: firstPoll.nextStdoutOffset,
      stderrOffset: 0,
      maxBytes: 64,
    });
    expect(rest).toMatchObject({
      status: "exited",
      exitCode: 0,
      stdoutChunk: "🚀b",
    });
  });

  it("maps an ended process without an exit code to the status Blaxel reports", async () => {
    const { fake, handle } = await session();
    const started = await handle.startDetached("yes", { cmdId: "k" });
    const [processRef, logToken] = started.remoteCommandRef.split("::");
    fake.endProcess(handle.nativeId, processRef ?? "", "killed", null);
    const poll = await handle.pollDetached(started.remoteCommandRef, {
      stdoutOffset: 0,
      stderrOffset: 0,
      maxBytes: 1024,
    });
    expect(poll).toMatchObject({ status: "exited", exitCode: 137 });
    const logs = only(fake.sandboxes.get(handle.nativeId), "sandbox").logs;
    expect(logs.has(`/tmp/.kubik-logs/${logToken}`)).toBe(false);
  });

  it("reports a detached command whose process is gone as lost", async () => {
    const { fake, handle } = await session();
    const started = await handle.startDetached("yes", { cmdId: "lost" });
    const [processRef, logToken] = started.remoteCommandRef.split("::");
    fake.detachedLogs(handle.nativeId, logToken ?? "", "orphan", "");
    only(fake.sandboxes.get(handle.nativeId), "sandbox").processes.clear();
    const poll = await handle.pollDetached(started.remoteCommandRef, {
      stdoutOffset: 3,
      stderrOffset: 7,
      maxBytes: 1024,
    });
    expect(poll).toEqual({
      status: "lost",
      stdoutChunk: "",
      stderrChunk: "",
      nextStdoutOffset: 3,
      nextStderrOffset: 7,
    });
    // A kill of a process that is gone still removes the log files.
    await handle.killDetached(started.remoteCommandRef);
    expect(
      between(fake.calls, "DELETE", `/process/${processRef}/kill`),
    ).toHaveLength(1);
    expect(only(fake.sandboxes.get(handle.nativeId), "sandbox").logs.size).toBe(
      0,
    );
  });

  it("slices the output Blaxel retained for a reference from before log files", async () => {
    const { fake, handle } = await session();
    only(fake.sandboxes.get(handle.nativeId), "sandbox").processes.set(
      "legacy-ref",
      {
        pid: "77",
        name: "legacy-ref",
        status: "completed",
        exitCode: 0,
        stdout: "a🚀b",
        stderr: "e",
      },
    );
    const firstPoll = await handle.pollDetached("legacy-ref", {
      stdoutOffset: 0,
      stderrOffset: 0,
      maxBytes: 2,
    });
    expect(firstPoll).toMatchObject({
      status: "running",
      stdoutChunk: "a",
      stderrChunk: "e",
      nextStdoutOffset: 1,
      nextStderrOffset: 1,
    });
    const last = await handle.pollDetached("legacy-ref", {
      stdoutOffset: firstPoll.nextStdoutOffset,
      stderrOffset: firstPoll.nextStderrOffset,
      maxBytes: 64,
    });
    expect(last).toMatchObject({
      status: "exited",
      exitCode: 0,
      stdoutChunk: "🚀b",
      stderrChunk: "",
    });
    expect(between(fake.calls, "GET", "/process/legacy-ref/logs")).toHaveLength(
      2,
    );
  });

  it("refuses an empty or relative process reference without a request", async () => {
    const { fake, handle } = await session();
    const before = fake.calls.length;
    for (const ref of ["", ".", ".."]) {
      await expect(handle.killDetached(ref)).rejects.toMatchObject({
        failureClass: "setup",
        status: 400,
      });
    }
    expect(fake.calls.length).toBe(before);
  });
});

describe("Blaxel files", () => {
  const dataUrl = (handle: { nativeId: string }, rest: string) =>
    `${RUN_ORIGIN}/${WORKSPACE}/sandboxes/${handle.nativeId}/${rest}`;

  it("writes a file up to 5 MiB as one multipart form", async () => {
    const fake = fakeBlaxel();
    const adapter = createBlaxelAdapter(fake.fetcher, ENV);
    const handle = await adapter.createSessionSandbox!(SESSION_SPEC, CREDS);
    const bytes = new Uint8Array([1, 2, 3, 250]);
    await handle.writeFile("/tmp/dir/bin.dat", bytes);
    const put = first(fake.calls, "PUT", "/filesystem/");
    expect(put.url).toBe(dataUrl(handle, "filesystem/%2Ftmp%2Fdir%2Fbin.dat"));
    const form = put.body as FormData;
    expect(form.get("permissions")).toBe("0644");
    expect(
      new Uint8Array(await (form.get("file") as Blob).arrayBuffer()),
    ).toEqual(bytes);
    // fetch adds the multipart boundary, so the request sets no content type.
    expect(header(put, "content-type")).toBeUndefined();
    expect(fake.uploads.size).toBe(0);
    expect(
      only(fake.sandboxes.get(handle.nativeId), "sandbox").files.get(
        "/tmp/dir/bin.dat",
      ),
    ).toEqual(bytes);
  });

  it("writes a file over 5 MiB in 5 MiB parts, three at a time, and completes it in order", async () => {
    const fake = fakeBlaxel();
    fake.state.partDelayMs = 15;
    const adapter = createBlaxelAdapter(fake.fetcher, ENV);
    const handle = await adapter.createSessionSandbox!(SESSION_SPEC, CREDS);
    const larger = new Uint8Array(3 * BLAXEL_FS_MULTIPART_PART_BYTES + 1);
    for (let i = 0; i < larger.length; i += 1024) larger[i] = (i / 1024) % 251;
    await handle.writeFile("/tmp/big.bin", larger);
    expect(between(fake.calls, "PUT", "/filesystem/")).toHaveLength(0);
    const initiate = first(
      fake.calls,
      "POST",
      "/filesystem-multipart/initiate/",
    );
    expect(initiate.url).toBe(
      dataUrl(handle, "filesystem-multipart/initiate/%2Ftmp%2Fbig.bin"),
    );
    expect(bodyOf(initiate)).toEqual({ permissions: "0644" });
    const parts = between(fake.calls, "PUT", "/filesystem-multipart/up-1/part");
    expect(parts.map((call) => call.url.slice(call.url.indexOf("?")))).toEqual([
      "?partNumber=1",
      "?partNumber=2",
      "?partNumber=3",
      "?partNumber=4",
    ]);
    expect(fake.state.maxPartsInFlight).toBe(3);
    const sizes = await Promise.all(
      parts.map(async (call) => (call.body as FormData).get("file") as Blob),
    );
    expect(sizes.map((blob) => blob.size)).toEqual([
      BLAXEL_FS_MULTIPART_PART_BYTES,
      BLAXEL_FS_MULTIPART_PART_BYTES,
      BLAXEL_FS_MULTIPART_PART_BYTES,
      1,
    ]);
    const complete = first(fake.calls, "POST", "/complete");
    expect(complete.url).toBe(
      dataUrl(handle, "filesystem-multipart/up-1/complete"),
    );
    expect(bodyOf(complete)).toEqual({
      parts: [1, 2, 3, 4].map((partNumber) => ({
        partNumber,
        etag: `etag-${partNumber}`,
      })),
    });
    expectSameBytes(
      only(fake.sandboxes.get(handle.nativeId), "sandbox").files.get(
        "/tmp/big.bin",
      ),
      larger,
    );
    expect(fake.uploads.size).toBe(0);
    expect(BLAXEL_FS_MULTIPART_THRESHOLD_BYTES).toBe(5 * 1024 * 1024);
  });

  it("aborts a multipart upload whose part failed, and reports the failure", async () => {
    const fake = fakeBlaxel();
    let failedParts = 0;
    const failing = answering(
      fake,
      (call) =>
        call.method === "PUT" && call.url.includes("/part?partNumber=2"),
      () => {
        failedParts += 1;
        return new Response("disk full", { status: 500 });
      },
    );
    const adapter = createBlaxelAdapter(failing, ENV);
    const handle = await adapter.createSessionSandbox!(SESSION_SPEC, CREDS);
    const bytes = new Uint8Array(BLAXEL_FS_MULTIPART_THRESHOLD_BYTES + 1);
    await expect(handle.writeFile("/tmp/big.bin", bytes)).rejects.toMatchObject(
      {
        failureClass: "infra",
        status: 500,
      },
    );
    expect(between(fake.calls, "POST", "/complete")).toHaveLength(0);
    expect(
      between(fake.calls, "DELETE", "/filesystem-multipart/up-1/abort"),
    ).toHaveLength(1);
    expect(fake.uploads.size).toBe(0);
    expect(
      only(fake.sandboxes.get(handle.nativeId), "sandbox").files.has(
        "/tmp/big.bin",
      ),
    ).toBe(false);
    // The failed part is not sent again: a 500 is not a transient status.
    expect(failedParts).toBe(1);
  });

  it("ends the parts still in flight when one part fails", async () => {
    const fake = fakeBlaxel();
    let partPuts = 0;
    let firstPartAborted = false;
    const fetcher: BlaxelFetch = async (input, init) => {
      if (init.method === "PUT" && input.includes("/part?partNumber=1")) {
        // Part 1 is held in flight until its request is aborted.
        partPuts += 1;
        await new Promise<void>((_, reject) => {
          init.signal.addEventListener(
            "abort",
            () => {
              firstPartAborted = true;
              reject(new DOMException("aborted", "AbortError"));
            },
            { once: true },
          );
        });
        return Response.json({ etag: "etag-1" });
      }
      if (init.method === "PUT" && input.includes("/part?partNumber=2")) {
        partPuts += 1;
        return new Response("disk full", { status: 500 });
      }
      return fake.fetcher(input, init);
    };
    const handle = await createBlaxelAdapter(fetcher, ENV)
      .createSessionSandbox!(SESSION_SPEC, CREDS);
    const bytes = new Uint8Array(BLAXEL_FS_MULTIPART_THRESHOLD_BYTES + 1);
    await expect(handle.writeFile("/tmp/big.bin", bytes)).rejects.toMatchObject(
      {
        failureClass: "infra",
        status: 500,
      },
    );
    // Part 1 was in flight when part 2 failed, and its request was ended
    // instead of being left to finish on its own.
    expect(partPuts).toBe(2);
    expect(firstPartAborted).toBe(true);
    expect(between(fake.calls, "POST", "/complete")).toHaveLength(0);
    expect(
      between(fake.calls, "DELETE", "/filesystem-multipart/up-1/abort"),
    ).toHaveLength(1);
    expect(fake.uploads.size).toBe(0);
  });

  it("scrubs the key and the workspace from a failed part upload", async () => {
    const fake = fakeBlaxel();
    const failing = answering(
      fake,
      (call) => call.method === "PUT" && call.url.includes("/part?"),
      () =>
        Response.json(
          { message: `quota of ${KEY} in ${WORKSPACE}` },
          { status: 500 },
        ),
    );
    const handle = await createBlaxelAdapter(failing, ENV)
      .createSessionSandbox!(SESSION_SPEC, CREDS);
    const bytes = new Uint8Array(BLAXEL_FS_MULTIPART_THRESHOLD_BYTES + 1);
    const message = await messageOf(handle.writeFile("/tmp/big.bin", bytes));
    expect(message).not.toContain(KEY);
    expect(message).not.toContain(WORKSPACE);
    expect(message).toContain("HTTP 500");
  });

  it("retries a failed part PUT on a transient status", async () => {
    const fake = fakeBlaxel();
    let outages = 1;
    const flaky = answering(
      fake,
      (call) =>
        call.method === "PUT" && call.url.includes("/part?") && outages > 0,
      () => {
        outages -= 1;
        return new Response("bad gateway", { status: 502 });
      },
    );
    const handle = await createBlaxelAdapter(flaky, ENV).createSessionSandbox!(
      SESSION_SPEC,
      CREDS,
    );
    const bytes = new Uint8Array(BLAXEL_FS_MULTIPART_THRESHOLD_BYTES + 1);
    await handle.writeFile("/tmp/big.bin", bytes);
    expect(
      only(fake.sandboxes.get(handle.nativeId), "sandbox").files.get(
        "/tmp/big.bin",
      ),
    ).toEqual(bytes);
    // Two parts. The first was answered 502 once (by the override, which the
    // fake does not record) and then sent again, so the fake saw two good
    // PUTs after one failed send.
    expect(between(fake.calls, "PUT", "/part?")).toHaveLength(2);
    expect(outages).toBe(0);
    expect(between(fake.calls, "DELETE", "/abort")).toHaveLength(0);
  });

  it("reads a file within the limit and refuses a larger one before downloading", async () => {
    const fake = fakeBlaxel();
    const adapter = createBlaxelAdapter(fake.fetcher, ENV);
    const handle = await adapter.createSessionSandbox!(SESSION_SPEC, CREDS);
    const bytes = encoder.encode("blaxel bytes");
    only(fake.sandboxes.get(handle.nativeId), "sandbox").files.set(
      "/tmp/bin.dat",
      bytes,
    );
    expect(await handle.readFile("/tmp/bin.dat", 16)).toEqual(bytes);
    const get = first(fake.calls, "GET", "/filesystem/");
    expect(get.url).toBe(dataUrl(handle, "filesystem/%2Ftmp%2Fbin.dat"));
    expect(header(get, "accept")).toBe("application/octet-stream");
    expect(header(get, "authorization")).toBe(`Bearer ${KEY}`);

    await expect(handle.readFile("/tmp/bin.dat", 11)).rejects.toMatchObject({
      failureClass: "setup",
      status: 413,
      message: "Remote file exceeds 11 bytes limit",
    });
    expect(between(fake.calls, "GET", "/filesystem/")).toHaveLength(1);
    // A file that is not there is reported as missing, not as empty content.
    await expect(handle.readFile("/tmp/missing.dat", 16)).rejects.toMatchObject(
      {
        failureClass: "setup",
        status: 404,
      },
    );
    expect(between(fake.calls, "GET", "/filesystem/")).toHaveLength(2);
  });

  it("stops a download that streams past the limit", async () => {
    const fake = fakeBlaxel();
    const handle = await createBlaxelAdapter(fake.fetcher, ENV)
      .createSessionSandbox!(SESSION_SPEC, CREDS);
    only(fake.sandboxes.get(handle.nativeId), "sandbox").files.set(
      "/tmp/bin.dat",
      encoder.encode("blaxel bytes"),
    );
    const lying = answering(
      fake,
      (call) => call.method === "GET" && call.url.includes("/filesystem/"),
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.enqueue(new Uint8Array(1024));
            },
          }),
          { status: 200 },
        ),
    );
    const other = await createBlaxelAdapter(lying, ENV).connectSessionSandbox!(
      handle.nativeId,
      CREDS,
    );
    await expect(other.readFile("/tmp/bin.dat", 16)).rejects.toMatchObject({
      failureClass: "setup",
      status: 413,
    });
  });

  it("gives a 25 MiB-capped read a deadline with margin over the slowest measured transfer", async () => {
    vi.useFakeTimers();
    try {
      const fake = fakeBlaxel();
      const handle = await createBlaxelAdapter(fake.fetcher, ENV)
        .createSessionSandbox!(SESSION_SPEC, CREDS);
      only(fake.sandboxes.get(handle.nativeId), "sandbox").files.set(
        "/tmp/slow.dat",
        encoder.encode("slow"),
      );
      // The body delivers one chunk every 25 s and closes at 300 s, past
      // the 67.5 s the previous constants gave a read capped at the 25 MiB
      // session limit. The concurrent five-provider run on 2027-01-01
      // (docs/research/provider-request-timings.md) read 6 MiB in 32,296 ms
      // (1 sample), which puts 25 MiB at about 135 s, and the deadline must
      // clear twice that rate with room.
      const slow = answering(
        fake,
        (call) => call.method === "GET" && call.url.includes("/filesystem/"),
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                const send = (chunk: number) => {
                  if (chunk === 12) {
                    controller.close();
                    return;
                  }
                  controller.enqueue(encoder.encode("slow"));
                  setTimeout(() => send(chunk + 1), 25_000);
                };
                send(0);
              },
            }),
            { status: 200 },
          ),
      );
      const other = await createBlaxelAdapter(slow, ENV).connectSessionSandbox!(
        handle.nativeId,
        CREDS,
      );
      const read = other.readFile("/tmp/slow.dat", 25 * 1024 * 1024);
      await vi.advanceTimersByTimeAsync(300_000);
      await expect(read).resolves.toEqual(encoder.encode("slow".repeat(12)));

      // The upper edge: a transfer that never finishes is still pending
      // just before the 310 s deadline and is aborted at it.
      const hanging = answering(
        fake,
        (call) => call.method === "GET" && call.url.includes("/filesystem/"),
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start: (controller) => {
                controller.enqueue(encoder.encode("slow"));
              },
            }),
            { status: 200 },
          ),
      );
      const waiting = await createBlaxelAdapter(hanging, ENV)
        .connectSessionSandbox!(handle.nativeId, CREDS);
      const stalled = waiting.readFile("/tmp/slow.dat", 25 * 1024 * 1024);
      let settled = false;
      void stalled.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await vi.advanceTimersByTimeAsync(309_900);
      expect(settled, "the read settled before its deadline").toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      await expect(stalled).rejects.toMatchObject({
        failureClass: "infra",
        status: 504,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("scrubs a download that fails mid-read", async () => {
    const fake = fakeBlaxel();
    const handle = await createBlaxelAdapter(fake.fetcher, ENV)
      .createSessionSandbox!(SESSION_SPEC, CREDS);
    only(fake.sandboxes.get(handle.nativeId), "sandbox").files.set(
      "/tmp/bin.dat",
      encoder.encode("blaxel bytes"),
    );
    const breaking = answering(
      fake,
      (call) => call.method === "GET" && call.url.includes("/filesystem/"),
      () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(8));
              controller.error(
                new TypeError(`read failed for ${KEY} (${WORKSPACE})`),
              );
            },
          }),
          { status: 200 },
        ),
    );
    const other = await createBlaxelAdapter(breaking, ENV)
      .connectSessionSandbox!(handle.nativeId, CREDS);
    const message = await messageOf(other.readFile("/tmp/bin.dat", 16));
    expect(message).toContain("Blaxel request failed:");
    expect(message).not.toContain(KEY);
    expect(message).not.toContain(WORKSPACE);
  });
});

describe("Blaxel Preview URLs", () => {
  async function session() {
    const fake = fakeBlaxel();
    const adapter = createBlaxelAdapter(fake.fetcher, ENV);
    const handle = await adapter.createSessionSandbox!(SESSION_SPEC, CREDS);
    const base = `${BLAXEL_CONTROL_ORIGIN}/v0/sandboxes/${handle.nativeId}/previews`;
    const creates = () =>
      fake.calls.filter((call) => call.method === "POST" && call.url === base);
    const tokens = () => between(fake.calls, "POST", "/tokens");
    return { fake, handle, base, creates, tokens };
  }

  it("creates a private preview on first use and signs its URL with a token", async () => {
    const { fake, handle, base, creates, tokens } = await session();
    const before = Date.now();
    const preview = await handle.getPreviewUrl!(8787);
    expect(between(fake.calls, "GET", `${base}/kubik-p-8787`)).toHaveLength(1);
    expect(bodyOf(only(creates()[0], "preview create"))).toEqual({
      metadata: { name: "kubik-p-8787" },
      spec: { port: 8787, public: false },
    });
    const tokenBody = bodyOf(only(tokens()[0], "token request")) as unknown as {
      metadata: { name: string };
      spec: { expiresAt: string };
    };
    expect(tokenBody.metadata.name).toMatch(/^token-\d+$/);
    expect(Date.parse(tokenBody.spec.expiresAt)).toBeGreaterThanOrEqual(
      before + 900_000,
    );
    expect(preview).toEqual({
      url: "https://kubik-p-8787.preview.bl.run/app?bl_preview_token=tok_kubik-p-8787",
      expiresAt: Date.parse(tokenBody.spec.expiresAt),
      access: "signed",
      port: 8787,
    });
    // The second request reuses the preview and only mints a token.
    await handle.getPreviewUrl!(8787, { access: "signed", ttlSeconds: 60 });
    expect(creates()).toHaveLength(1);
    expect(tokens()).toHaveLength(2);
  });

  it("serves public access from a distinct public preview without a token", async () => {
    const { handle, creates, tokens } = await session();
    const preview = await handle.getPreviewUrl!(8787, {
      access: "public",
      ttlSeconds: 9000,
    });
    expect(bodyOf(only(creates()[0], "preview create"))).toEqual({
      metadata: { name: "kubik-pub-8787" },
      spec: { port: 8787, public: true },
    });
    expect(preview).toEqual({
      url: "https://kubik-pub-8787.preview.bl.run/app",
      expiresAt: null,
      access: "public",
      port: 8787,
    });
    expect(tokens()).toHaveLength(0);
  });

  it("reuses a preview another request created in the meantime", async () => {
    const { fake, handle, base } = await session();
    const racing = answering(
      fake,
      (call) => call.method === "POST" && call.url === base,
      () => {
        only(fake.sandboxes.get(handle.nativeId), "sandbox").previews.set(
          "kubik-pub-8787",
          {
            metadata: { name: "kubik-pub-8787" },
            spec: {
              port: 8787,
              public: true,
              url: "https://raced.preview.bl.run",
            },
          },
        );
        return Response.json(
          { code: 409, error: "already_exists" },
          { status: 409 },
        );
      },
    );
    const other = await createBlaxelAdapter(racing, ENV).connectSessionSandbox!(
      handle.nativeId,
      CREDS,
    );
    // The create is refused as a conflict, so the existing preview is read.
    const preview = await other.getPreviewUrl!(8787, { access: "public" });
    expect(preview).toMatchObject({
      access: "public",
      url: "https://raced.preview.bl.run",
    });
    expect(between(fake.calls, "GET", `${base}/kubik-pub-8787`)).toHaveLength(
      2,
    );
  });

  it("rejects a reused preview whose port or access differs, without minting a token", async () => {
    for (const [access, spec] of [
      ["signed", { port: 8787, public: true }],
      ["signed", { port: 3000, public: false }],
      ["public", { port: 3000, public: true }],
      ["public", { port: 8787, public: false }],
    ] as const) {
      const { fake, handle } = await session();
      only(fake.sandboxes.get(handle.nativeId), "sandbox").previews.set(
        access === "public" ? "kubik-pub-8787" : "kubik-p-8787",
        {
          metadata: { name: "existing" },
          spec: { ...spec, url: "https://existing.preview.bl.run" },
        },
      );
      await expect(
        handle.getPreviewUrl!(8787, { access }),
      ).rejects.toMatchObject({
        code: "preview_unsupported",
        status: 422,
      });
      // The sandbox create is the only POST: no preview, no token.
      expect(fake.calls.filter((call) => call.method === "POST")).toHaveLength(
        1,
      );
    }
  });

  it("checks the Session deadline and the port before any preview request", async () => {
    const { fake, handle } = await session();
    await expect(
      handle.getPreviewUrl!(8787, { sessionExpiresAt: Date.now() - 1 }),
    ).rejects.toMatchObject({ status: 409, code: "session_expired" });
    expect(
      fake.calls.filter((call) => call.url.includes("/previews")),
    ).toHaveLength(0);
    await expect(handle.getPreviewUrl!(70000)).rejects.toMatchObject({
      providerId: "blaxel",
      status: 400,
    });
  });

  it("maps an upstream refusal of a preview to preview_unsupported", async () => {
    for (const status of [422, 501]) {
      const { fake, handle, base, tokens } = await session();
      const refusing = createBlaxelAdapter(
        answering(
          fake,
          (call) => call.method === "GET" && call.url.startsWith(`${base}/`),
          () => Response.json({ error: "preview policy refused" }, { status }),
        ),
        ENV,
      );
      const other = await refusing.connectSessionSandbox!(
        handle.nativeId,
        CREDS,
      );
      await expect(other.getPreviewUrl!(8787)).rejects.toMatchObject({
        status: 422,
        code: "preview_unsupported",
      });
      expect(tokens()).toHaveLength(0);
    }
  });

  it("never sends Blaxel credentials to a preview host", async () => {
    const { fake, handle } = await session();
    await handle.getPreviewUrl!(8787);
    await handle.getPreviewUrl!(8787, { access: "public" });
    // A Preview URL is returned, never requested: every request went to
    // Blaxel's API, and none to the host that serves the preview.
    const hosts = new Set(fake.calls.map((call) => new URL(call.url).hostname));
    expect(hosts).toEqual(new Set(["api.blaxel.ai"]));
    expect([...hosts].some((host) => host.endsWith(".bl.run"))).toBe(false);
  });
});
