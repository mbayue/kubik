// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTarGz } from "./archive.js";
import {
  ProviderAdapterError,
  type PendingCleanupMetadata,
} from "./adapter.js";
import {
  createDaytonaAdapter,
  DAYTONA_STDERR_UNREADABLE_NOTICE,
  type DaytonaSandboxLike,
} from "./daytona.js";
import {
  assertDaytonaToolboxTarget,
  createDaytonaRestClient,
  daytonaPathSegment,
  demuxSessionLogs,
  parseDaytonaMultipart,
  type DaytonaFetch,
} from "./daytonaRest.js";

afterEach(() => vi.useRealTimers());

it.each(["abort", "deadline", "rejection"] as const)(
  "reports Daytona failed-create cleanup after %s",
  async (cause) => {
    vi.useFakeTimers();
    const reports: Promise<unknown>[] = [];
    const controller = new AbortController();
    const remove = vi.fn(async () => {});
    const list = vi.fn((): AsyncIterable<DaytonaSandboxLike> => ({
      [Symbol.asyncIterator]: () => ({
        next: async () => ({ done: true, value: undefined }),
      }),
    }));
    let resolveCreate!: (sandbox: DaytonaSandboxLike) => void;
    const adapter = createDaytonaAdapter(
      undefined,
      {},
      {
        clientFactory: async () => ({
          create: () =>
            cause === "rejection"
              ? Promise.reject(
                  Object.assign(new Error("unauthorized"), { statusCode: 401 }),
                )
              : new Promise<DaytonaSandboxLike>((resolve) => {
                  resolveCreate = resolve;
                }),
          list,
          get: vi.fn(),
        }),
      },
    );
    const creation = adapter.create(
      {
        runId: "run-daytona",
        attemptNumber: 1,
        timeoutSeconds: 30,
        createTimeoutMs: cause === "deadline" ? 10 : undefined,
        signal: controller.signal,
        trackPendingCleanup: (report) => reports.push(report),
      },
      { daytonaApiKey: "daytona-test-key" },
    );
    const outcome = creation.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(0);
    if (cause === "abort") controller.abort();
    if (cause === "deadline") await vi.advanceTimersByTimeAsync(10);
    expect(reports).toHaveLength(1);
    await expect(outcome).resolves.toMatchObject({
      status: { abort: 499, deadline: 504, rejection: 401 }[cause],
    });
    if (cause !== "rejection") {
      resolveCreate({
        id: "returned-sandbox",
        process: { executeCommand: async () => ({ exitCode: 0, result: "" }) },
        fs: { downloadFile: async () => "" },
        delete: remove,
      });
      await expect(reports[0]).resolves.toMatchObject({
        status: "settled",
        deleted: 1,
      });
      expect(remove).toHaveBeenCalledOnce();
      expect(list).not.toHaveBeenCalled();
    } else {
      await expect(reports[0]).resolves.toMatchObject({
        status: "settled",
        lookupAttempts: 1,
      });
    }
  },
);

it("reports a delete that fails after the budget through the final report", async () => {
  vi.useFakeTimers();
  const tracked: Array<{
    report: Promise<unknown>;
    meta?: PendingCleanupMetadata;
  }> = [];
  const controller = new AbortController();
  const remove = vi.fn(async () => {
    throw new Error("vendor delete failed");
  });
  const list = vi.fn((): AsyncIterable<DaytonaSandboxLike> => ({
    [Symbol.asyncIterator]: () => ({
      next: async () => ({ done: true, value: undefined }),
    }),
  }));
  let resolveCreate!: (sandbox: DaytonaSandboxLike) => void;
  const adapter = createDaytonaAdapter(
    undefined,
    {},
    {
      clientFactory: async () => ({
        create: () =>
          new Promise<DaytonaSandboxLike>((resolve) => {
            resolveCreate = resolve;
          }),
        list,
        get: vi.fn(),
      }),
    },
  );
  const pending = adapter
    .create(
      {
        runId: "run-daytona-late",
        attemptNumber: 1,
        timeoutSeconds: 30,
        signal: controller.signal,
        trackPendingCleanup: (report, meta) => {
          tracked.push({ report, meta });
        },
      },
      { daytonaApiKey: "daytona-test-key" },
    )
    .catch((error: unknown) => error);
  await vi.advanceTimersByTimeAsync(0);
  controller.abort();
  const error = (await pending) as ProviderAdapterError;
  expect(error.status).toBe(499);
  expect(tracked).toHaveLength(1);
  // The budget report settles while the create is still pending.
  await vi.advanceTimersByTimeAsync(60_000);
  await expect(tracked[0].report).resolves.toMatchObject({
    status: "incomplete",
    reason: "budget",
  });
  // The create lands late; its delete fails.
  resolveCreate({
    id: "returned-sandbox",
    process: { executeCommand: async () => ({ exitCode: 0, result: "" }) },
    fs: { downloadFile: async () => "" },
    delete: remove,
  });
  await vi.advanceTimersByTimeAsync(0);
  const final = (await tracked[0].meta!.finalReport!) as {
    status: string;
    reason?: string;
    found: number;
    deleted: number;
    failures: Array<{ phase: string; target?: string }>;
  };
  expect(final).toMatchObject({
    status: "incomplete",
    reason: "failed",
    found: 1,
    deleted: 0,
  });
  expect(final.failures[0]).toMatchObject({
    phase: "delete",
    target: "returned-sandbox",
  });
  expect(remove).toHaveBeenCalledOnce();
  await expect(tracked[0].meta!.followUp).resolves.toBe("unconfirmed");
});

/**
 * Fetch-mocked coverage of the pure REST transport: every request below is
 * recorded and served by a fake `fetch`, so the exact Daytona wire protocol
 * (control plane on `app.daytona.io/api`, toolbox under the proxy URL plus
 * sandbox id) is asserted end to end.
 */
describe("Daytona pure REST transport (Ticket 05)", () => {
  const API_KEY = "daytona-secret-test-key";
  const PROXY = "https://toolbox-proxy.app.daytona.io";
  const CONTROL = "https://app.daytona.io/api";
  const TOOLBOX = `${PROXY}/sbx-123`;
  const utf8 = new TextEncoder();

  interface Recorded {
    url: string;
    method: string;
    headers: Record<string, string>;
    body?: string | Uint8Array | FormData;
    redirect: string;
    signal: AbortSignal;
  }

  function world(handler: (rec: Recorded) => Response | Promise<Response>): {
    fetch: DaytonaFetch;
    requests: Recorded[];
  } {
    const requests: Recorded[] = [];
    const fetch: DaytonaFetch = async (input, init) => {
      const rec: Recorded = {
        url: input,
        method: init.method,
        headers: { ...init.headers },
        ...(init.body === undefined ? {} : { body: init.body }),
        redirect: init.redirect,
        signal: init.signal,
      };
      requests.push(rec);
      return await handler(rec);
    };
    return { fetch, requests };
  }

  function jsonReply(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }

  function bytesReply(bytes: Uint8Array, contentType: string): Response {
    return new Response(new Uint8Array(bytes.slice()), {
      status: 200,
      headers: { "content-type": contentType },
    });
  }

  function multipartFileBody(path: string, bytes: Uint8Array): Uint8Array {
    const head = utf8.encode(
      `--DTBOUNDARY\r\n` +
        `Content-Disposition: form-data; name="file"; filename="${path}"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`,
    );
    const tail = utf8.encode(`\r\n--DTBOUNDARY--\r\n`);
    const out = new Uint8Array(head.length + bytes.length + tail.length);
    out.set(head);
    out.set(bytes, head.length);
    out.set(tail, head.length + bytes.length);
    return out;
  }

  /**
   * A multipart download reply whose body streams one chunk every `gapMs`:
   * chunk k of `chunkCount` lands at `(k - 1) * gapMs` and the stream
   * closes at `chunkCount * gapMs`, so only fake time moves it along.
   */
  function spacedDownloadReply(
    path: string,
    bytes: Uint8Array,
    chunkCount: number,
    gapMs: number,
    onChunk?: (atMs: number) => void,
  ): Response {
    const body = multipartFileBody(path, bytes);
    const size = Math.ceil(body.byteLength / chunkCount);
    const chunks: Uint8Array[] = [];
    for (let at = 0; at < body.byteLength; at += size) {
      chunks.push(body.subarray(at, Math.min(at + size, body.byteLength)));
    }
    let next = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        if (next === chunks.length) {
          controller.close();
          return;
        }
        const chunk = chunks[next];
        next += 1;
        onChunk?.(Date.now());
        controller.enqueue(chunk);
        return new Promise<void>((resolve) => setTimeout(resolve, gapMs));
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "multipart/form-data; boundary=DTBOUNDARY" },
    });
  }

  /**
   * A download reply whose body delivers one chunk and then never
   * finishes, so only a request deadline can end the read.
   */
  function stalledDownloadReply(bytes: Uint8Array): Response {
    const stream = new ReadableStream<Uint8Array>({
      pull: (controller) => {
        controller.enqueue(bytes);
        return new Promise<void>(() => {});
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "multipart/form-data; boundary=DTBOUNDARY" },
    });
  }

  const sandboxDto = (overrides: Record<string, unknown> = {}) => ({
    id: "sbx-123",
    name: "kubik-sandbox",
    state: "started",
    labels: { "kubik-create": "nonce-1" },
    cpu: 2,
    memory: 4,
    toolboxProxyUrl: PROXY,
    ...overrides,
  });

  /** Standard control-plane dispatch for one ready sandbox. */
  function controlRoutes(
    rec: Recorded,
    opts: { sandbox?: Record<string, unknown> } = {},
  ): Response {
    const sandbox = opts.sandbox ?? sandboxDto();
    if (rec.url === `${CONTROL}/sandbox` && rec.method === "POST") {
      return jsonReply({ id: sandbox.id, ...sandbox, name: sandbox.name });
    }
    if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
      return jsonReply({ ...sandbox, id: "sbx-123" });
    }
    if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "DELETE") {
      return new Response(null, { status: 200 });
    }
    if (rec.url.startsWith(`${CONTROL}/sandbox?`)) {
      return jsonReply({ items: [], nextCursor: null });
    }
    return jsonReply({}, 404);
  }

  const bodyOf = (rec: Recorded): Record<string, unknown> =>
    typeof rec.body === "string" ? JSON.parse(rec.body) : {};

  it("creates a snapshot sandbox over the pinned control plane with safety-net intervals", async () => {
    const { fetch, requests } = world(controlRoutes);
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.create(
      {
        runId: "run-rest",
        attemptNumber: 2,
        timeoutSeconds: 120,
        size: {
          vcpu: 1,
          memoryGb: 2,
          hourlyUsd: 0.0829,
          probedAt: "2026-12-21",
        },
      },
      { daytonaApiKey: API_KEY },
    );
    expect(handle.nativeId).toBe("sbx-123");

    const create = requests.find(
      (rec) => rec.url === `${CONTROL}/sandbox` && rec.method === "POST",
    );
    expect(create).toBeDefined();
    expect(create!.headers.Authorization).toBe(`Bearer ${API_KEY}`);
    expect(create!.redirect).toBe("error");
    const body = bodyOf(create!);
    // Kubik's small (1 vCPU / 2 GiB) needs the medium snapshot, whose
    // 1 GiB small cannot cover.
    expect(body.snapshot).toBe("daytona-medium");
    // The vendor SDK maps an ephemeral create to autoDeleteInterval 0.
    expect(body.autoDeleteInterval).toBe(0);
    expect(body.autoStopInterval).toBe(1);
    expect(body.ttlMinutes).toBe(2);
    expect(body.ephemeral).toBeUndefined();
    expect(body.labels).toMatchObject({
      "code-toolbox-language": "python",
      "kubik-run": "run-rest",
      "kubik-attempt": "2",
    });
    expect(
      String((body.labels as Record<string, string>)["kubik-create"]),
    ).toMatch(/^[0-9a-f-]{10,}$/);
  });

  it("creates a custom OCI image Session and waits until it is started", async () => {
    vi.useFakeTimers();
    let getSandboxCalls = 0;
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox` && rec.method === "POST") {
        // The image create is accepted but not ready yet.
        return jsonReply({ ...sandboxDto(), state: "pending_build" });
      }
      if (rec.url === `${CONTROL}/sandbox/sbx-123/toolbox-proxy-url`) {
        return jsonReply({ url: PROXY });
      }
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        getSandboxCalls += 1;
        return jsonReply({
          ...sandboxDto(),
          state: getSandboxCalls < 2 ? "building_snapshot" : "started",
        });
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const size = {
      vcpu: 2,
      memoryGb: 4,
      hourlyUsd: 0.1656,
      probedAt: "2026-12-21",
    };
    const session = adapter.createSessionSandbox!(
      {
        sessionId: "sess-rest",
        ttlSeconds: 3600,
        maxTtlSeconds: 14400,
        attemptNumber: 1,
        size,
        image: "ghcr.io/kubik/example:1.2.3",
        createTimeoutMs: 300_000,
      },
      { daytonaApiKey: API_KEY },
    );
    const settled = await vi.advanceTimersByTimeAsync(2500).then(() => session);
    expect(settled.nativeId).toBe("sbx-123");

    const create = requests.find(
      (rec) => rec.url === `${CONTROL}/sandbox` && rec.method === "POST",
    )!;
    const body = bodyOf(create);
    expect(body.buildInfo).toEqual({
      dockerfileContent: "FROM ghcr.io/kubik/example:1.2.3\n",
    });
    expect(body.cpu).toBe(2);
    expect(body.memory).toBe(4);
    expect(body.snapshot).toBeUndefined();
    expect(body.autoStopInterval).toBe(0);
    expect(getSandboxCalls).toBeGreaterThanOrEqual(2);
  });

  it("reconciles a failed create by listing the exact nonce label and deleting the orphan", async () => {
    const deleted: string[] = [];
    let createTag = "";
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox` && rec.method === "POST") {
        createTag = String(
          (JSON.parse(rec.body as string) as { labels: Record<string, string> })
            .labels["kubik-create"],
        );
        return jsonReply({ message: "capacity exhausted" }, 503);
      }
      if (rec.url.startsWith(`${CONTROL}/sandbox?`) && rec.method === "GET") {
        return jsonReply({
          items: [
            {
              id: "sbx-orphan",
              state: "started",
              labels: { "kubik-create": createTag },
              cpu: 1,
              memory: 1,
              toolboxProxyUrl: PROXY,
            },
          ],
          nextCursor: null,
        });
      }
      if (
        rec.url === `${CONTROL}/sandbox/sbx-orphan` &&
        rec.method === "DELETE"
      ) {
        deleted.push("sbx-orphan");
        return new Response(null, { status: 200 });
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    await expect(
      adapter.create(
        { runId: "run-fail", attemptNumber: 1, timeoutSeconds: 30 },
        { daytonaApiKey: API_KEY },
      ),
    ).rejects.toMatchObject({ failureClass: "infra", status: 503 });

    const create = requests.find(
      (rec) => rec.url === `${CONTROL}/sandbox` && rec.method === "POST",
    );
    expect(create).toBeDefined();
    const tag = String(
      (bodyOf(create!).labels as Record<string, string> | undefined)?.[
        "kubik-create"
      ],
    );
    const listUrl = new URL(
      requests.find((rec) => rec.url.startsWith(`${CONTROL}/sandbox?`))!.url,
    );
    expect(JSON.parse(listUrl.searchParams.get("labels")!)).toEqual({
      "kubik-create": tag,
    });
    expect(deleted).toEqual(["sbx-orphan"]);
  });

  it("runs a Run exec through a session and kills the remote process group on timeout", async () => {
    vi.useFakeTimers();
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox` && rec.method === "POST") {
        return jsonReply(sandboxDto());
      }
      if (rec.url === `${TOOLBOX}/process/session` && rec.method === "POST") {
        return jsonReply({});
      }
      if (rec.url.endsWith("/exec") && rec.method === "POST") {
        return jsonReply({ cmdId: "cmd-9" });
      }
      if (rec.url.endsWith("/command/cmd-9") && rec.method === "GET") {
        return jsonReply({ id: "cmd-9", command: "x", exitCode: undefined });
      }
      if (rec.url.endsWith("/command/cmd-9/logs") && rec.method === "GET") {
        return jsonReply({ output: "", stdout: "waiting", stderr: "" });
      }
      if (rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST") {
        return jsonReply({ exitCode: 0, result: "" });
      }
      if (rec.method === "DELETE" && rec.url.includes("/process/session/")) {
        return new Response(null, { status: 200 });
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.create(
      { runId: "run-exec", attemptNumber: 1, timeoutSeconds: 60 },
      { daytonaApiKey: API_KEY },
    );
    const onStdout = vi.fn();
    const exec = handle.exec("sleep 1000", {
      timeoutSeconds: 1,
      onStdout,
    });
    const outcome = exec.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(1500);
    const error = (await outcome) as ProviderAdapterError;
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error.failureClass).toBe("command");
    expect(error.status).toBe(408);

    // The exec ran inside a process group wrapper, so the timeout kill
    // addresses the whole remote tree before the session is deleted.
    const execPost = requests.find(
      (rec) => rec.url.endsWith("/exec") && rec.method === "POST",
    )!;
    expect(String(bodyOf(execPost).command)).toContain("__kubik_pgid_file");
    expect(bodyOf(execPost).runAsync).toBe(true);

    const kill = requests.filter(
      (rec) =>
        rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST",
    );
    expect(kill.length).toBeGreaterThanOrEqual(1);
    // The kill targets the dash-safe form, so /bin/sh (dash) accepts it.
    expect(String(bodyOf(kill[0]).command)).toContain(
      'kill -TERM -"$pid" "$pid"',
    );
    expect(
      requests.some(
        (rec) =>
          rec.method === "DELETE" && rec.url.includes("/process/session/"),
      ),
    ).toBe(true);
  });

  it("streams separated stdout and stderr deltas for a Session foreground exec", async () => {
    vi.useFakeTimers();
    let poll = 0;
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url === `${TOOLBOX}/process/session` && rec.method === "POST") {
        return jsonReply({});
      }
      if (rec.url.endsWith("/exec") && rec.method === "POST") {
        return jsonReply({ cmdId: "cmd-stream" });
      }
      if (rec.url.endsWith("/command/cmd-stream") && rec.method === "GET") {
        poll += 1;
        return jsonReply({
          id: "cmd-stream",
          command: "x",
          exitCode: poll >= 3 ? 0 : undefined,
        });
      }
      if (
        rec.url.endsWith("/command/cmd-stream/logs") &&
        rec.method === "GET"
      ) {
        return jsonReply(
          poll >= 3
            ? { output: "", stdout: "partial", stderr: "warn-1warn-2" }
            : { output: "", stdout: "par", stderr: "warn-1" },
        );
      }
      if (rec.method === "DELETE" && rec.url.includes("/process/session/")) {
        return new Response(null, { status: 200 });
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exec = handle.exec("long-running", {
      timeoutSeconds: 10,
      cwd: "/tmp",
      onStdout: (chunk) => stdout.push(chunk),
      onStderr: (chunk) => stderr.push(chunk),
    });
    const result = await vi.advanceTimersByTimeAsync(2500).then(() => exec);
    expect(result.exitCode).toBe(0);
    expect(stdout).toEqual(["par", "tial"]);
    expect(stderr).toEqual(["warn-1", "warn-2"]);
    expect(result.stdout).toBe("partial");
    expect(result.stderr).toBe("warn-1warn-2");
    expect(
      requests.some((rec) => rec.url === `${TOOLBOX}/process/session`),
    ).toBe(true);
    expect(
      requests.some(
        (rec) =>
          rec.method === "DELETE" && rec.url.includes("/process/session/"),
      ),
    ).toBe(true);
  });

  it("starts, polls and kills a detached Session Command over the toolbox", async () => {
    const b64 = (text: string) =>
      globalThis.btoa(text).replace(/\n$/, "").replace(/=+$/, "");
    const detachedOutput = `OUT 11 ${b64("hello world")}\nERR 0 ${b64("")}`;
    const sliceCalls: string[] = [];
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url === `${TOOLBOX}/process/session` && rec.method === "POST") {
        return jsonReply({});
      }
      if (rec.url.endsWith("/exec") && rec.method === "POST") {
        return jsonReply({ cmdId: "cmd-detached" });
      }
      if (rec.url.endsWith("/command/cmd-detached") && rec.method === "GET") {
        return jsonReply({
          id: "cmd-detached",
          command: "x",
          exitCode: 0,
        });
      }
      if (rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST") {
        sliceCalls.push(String(bodyOf(rec).command));
        return jsonReply({ exitCode: 0, result: detachedOutput });
      }
      if (rec.method === "DELETE" && rec.url.includes("/process/session/")) {
        return new Response(null, { status: 200 });
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    const started = await handle.startDetached("while true; do sleep 1; done", {
      cwd: "/tmp",
      cmdId: "job-7",
    });
    expect(started.remoteCommandRef).toContain("cmd-detached");
    expect(started.remoteCommandRef).toContain("::log=");
    const detachedExec = requests.find(
      (rec) => rec.url.endsWith("/exec") && rec.method === "POST",
    )!;
    expect(String(bodyOf(detachedExec).command)).toContain("__kubik_pgid_file");
    expect(bodyOf(detachedExec).runAsync).toBe(true);

    const poll = await handle.pollDetached(started.remoteCommandRef, {
      stdoutOffset: 0,
      stderrOffset: 0,
      maxBytes: 1024,
    });
    expect(poll.status).toBe("exited");
    expect(poll.exitCode).toBe(0);
    expect(poll.stdoutChunk).toBe("hello world");
    // Fully drained polls delete the session and clean the log dir.
    expect(sliceCalls.some((cmd) => cmd.startsWith("rm -rf"))).toBe(true);

    const second = await handle.startDetached("sleep 5");
    await handle.killDetached(second.remoteCommandRef);
    const killExec = requests.filter(
      (rec) =>
        rec.url === `${TOOLBOX}/process/execute` &&
        String(bodyOf(rec).command).includes('kill -KILL -"$pid" "$pid"'),
    );
    expect(killExec.length).toBeGreaterThanOrEqual(1);
  });

  it("writes and reads guest files over the toolbox multipart endpoints", async () => {
    const uploaded: Array<{ path: string; bytes: Uint8Array }> = [];
    const fileBytes = utf8.encode("file payload");
    const { fetch, requests } = world(async (rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (
        rec.url.startsWith(`${TOOLBOX}/files/folder?`) &&
        rec.method === "POST"
      ) {
        return jsonReply({});
      }
      if (rec.url === `${TOOLBOX}/files/bulk-upload` && rec.method === "POST") {
        const form = rec.body as FormData;
        uploaded.push({
          path: form.get("files[0].path") as string,
          bytes: new Uint8Array(
            await (form.get("files[0].file") as File).arrayBuffer(),
          ),
        });
        return jsonReply({});
      }
      if (
        rec.url === `${TOOLBOX}/files/bulk-download` &&
        rec.method === "POST"
      ) {
        return bytesReply(
          multipartFileBody("/tmp/site/app.txt", fileBytes),
          "multipart/form-data; boundary=DTBOUNDARY",
        );
      }
      if (rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST") {
        const command = String(bodyOf(rec).command);
        if (command.includes("wc -c")) {
          return jsonReply({ exitCode: 0, result: `${fileBytes.length}\n` });
        }
        return jsonReply({ exitCode: 0, result: "" });
      }
      if (rec.method === "DELETE" && rec.url.includes("/process/session/")) {
        return new Response(null, { status: 200 });
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });

    await handle.writeFile("/tmp/site/app.txt", fileBytes);
    const upload = requests.find(
      (rec) => rec.url === `${TOOLBOX}/files/bulk-upload`,
    )!;
    const form = upload.body as FormData;
    expect(form.get("files[0].path")).toBe("/tmp/site/app.txt");
    const part = form.get("files[0].file") as File;
    expect(part.name).toBe("/tmp/site/app.txt");
    expect(new Uint8Array(await part.arrayBuffer())).toEqual(fileBytes);
    // The parent folder is created with 0755 before the upload.
    const folder = requests.find((rec) =>
      rec.url.startsWith(`${TOOLBOX}/files/folder`),
    )!;
    expect(new URL(folder.url).searchParams.get("path")).toBe("/tmp/site");
    expect(new URL(folder.url).searchParams.get("mode")).toBe("0755");

    const read = await handle.readFile("/tmp/site/app.txt", 4096);
    expect(read).toEqual(fileBytes);
    const download = requests.find(
      (rec) => rec.url === `${TOOLBOX}/files/bulk-download`,
    )!;
    expect(bodyOf(download)).toEqual({ paths: ["/tmp/site/app.txt"] });
  });

  it("refuses a guest file over the size cap with 413 before downloading", async () => {
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST") {
        return jsonReply({ exitCode: 0, result: "999999999\n" });
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    await expect(handle.readFile("/tmp/big.bin", 1024)).rejects.toMatchObject({
      failureClass: "setup",
      status: 413,
    });
    expect(
      requests.some((rec) => rec.url === `${TOOLBOX}/files/bulk-download`),
    ).toBe(false);
  });

  it("reads a file whose body is still arriving after the toolbox deadline", async () => {
    vi.useFakeTimers();
    try {
      const fileBytes = utf8.encode("slow file payload");
      const arrivedAt: number[] = [];
      const { fetch } = world((rec) => {
        if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
          return jsonReply(sandboxDto());
        }
        if (rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST") {
          const command = String(bodyOf(rec).command);
          if (command.includes("wc -c")) {
            return jsonReply({ exitCode: 0, result: `${fileBytes.length}\n` });
          }
          return jsonReply({ exitCode: 0, result: "" });
        }
        if (
          rec.url === `${TOOLBOX}/files/bulk-download` &&
          rec.method === "POST"
        ) {
          return spacedDownloadReply(
            "/tmp/slow.txt",
            fileBytes,
            4,
            30_000,
            (at) => arrivedAt.push(at),
          );
        }
        return jsonReply({}, 404);
      });
      const adapter = createDaytonaAdapter(fetch, {});
      const handle = await adapter.connectSessionSandbox!("sbx-123", {
        daytonaApiKey: API_KEY,
      });
      const startedAt = Date.now();
      const read = handle.readFile("/tmp/slow.txt", 4096);
      // The last chunk lands at 90 s and the stream closes at 120 s, both
      // past the 60 s toolbox request deadline and well inside the whole
      // file download's own budget.
      await vi.advanceTimersByTimeAsync(150_000);
      await expect(read).resolves.toEqual(fileBytes);
      // The body really was still arriving after the old limit passed.
      expect(arrivedAt).toEqual([
        startedAt,
        startedAt + 30_000,
        startedAt + 60_000,
        startedAt + 90_000,
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a download whose body never ends at the file download deadline", async () => {
    vi.useFakeTimers();
    try {
      const fileBytes = utf8.encode("never ends");
      const { fetch } = world((rec) => {
        if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
          return jsonReply(sandboxDto());
        }
        if (rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST") {
          const command = String(bodyOf(rec).command);
          if (command.includes("wc -c")) {
            return jsonReply({ exitCode: 0, result: `${fileBytes.length}\n` });
          }
          return jsonReply({ exitCode: 0, result: "" });
        }
        if (
          rec.url === `${TOOLBOX}/files/bulk-download` &&
          rec.method === "POST"
        ) {
          return stalledDownloadReply(
            multipartFileBody("/tmp/stuck.txt", fileBytes),
          );
        }
        return jsonReply({}, 404);
      });
      const adapter = createDaytonaAdapter(fetch, {});
      const handle = await adapter.connectSessionSandbox!("sbx-123", {
        daytonaApiKey: API_KEY,
      });
      const outcome = handle
        .readFile("/tmp/stuck.txt", 4096)
        .catch((error: unknown) => error);
      // Past the old 60 s toolbox deadline the read is still waiting.
      await vi.advanceTimersByTimeAsync(65_000);
      let settled = false;
      void outcome.then(() => {
        settled = true;
      });
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      expect(settled).toBe(false);
      // The file download's own budget ends the read with the same
      // client-side 408 the live run saw.
      await vi.advanceTimersByTimeAsync(540_000);
      const failure = (await outcome) as ProviderAdapterError;
      expect(failure).toMatchObject({ status: 408 });
      expect(failure.message).toContain("client-side deadline");
    } finally {
      vi.useRealTimers();
    }
  });

  it("carries a caller signal into the file download request", async () => {
    const controller = new AbortController();
    const fileBytes = utf8.encode("stalled body");
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox` && rec.method === "POST") {
        return jsonReply(sandboxDto());
      }
      if (
        rec.url === `${TOOLBOX}/files/bulk-download` &&
        rec.method === "POST"
      ) {
        return stalledDownloadReply(
          multipartFileBody("/tmp/stalled.txt", fileBytes),
        );
      }
      return jsonReply({}, 404);
    });
    const client = createDaytonaRestClient(API_KEY, { fetcher: fetch });
    const sandbox = await client.create();
    const download = sandbox.fs
      .downloadFile("/tmp/stalled.txt", controller.signal)
      .catch((error: unknown) => error);
    await new Promise<void>((resolve) => {
      const wait = setInterval(() => {
        if (
          requests.some((rec) => rec.url === `${TOOLBOX}/files/bulk-download`)
        ) {
          clearInterval(wait);
          resolve();
        }
      }, 5);
    });
    controller.abort();
    const failure = (await download) as Error & { statusCode?: number };
    expect(failure.statusCode).toBe(499);
    expect(failure.message).toBe("Daytona request aborted");
    const request = requests.find(
      (rec) => rec.url === `${TOOLBOX}/files/bulk-download`,
    )!;
    expect(request.signal.aborted).toBe(true);
  });

  it("ends the stderr read after an exec at the file download deadline", async () => {
    vi.useFakeTimers();
    try {
      const { fetch, requests } = world((rec) => {
        if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
          return jsonReply(sandboxDto());
        }
        if (rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST") {
          return jsonReply({ exitCode: 0, result: "done" });
        }
        if (
          rec.url === `${TOOLBOX}/files/bulk-download` &&
          rec.method === "POST"
        ) {
          // The stderr temp file read never completes.
          return stalledDownloadReply(utf8.encode("stderr bytes"));
        }
        return jsonReply({}, 404);
      });
      const adapter = createDaytonaAdapter(fetch, {});
      const handle = await adapter.connectSessionSandbox!("sbx-123", {
        daytonaApiKey: API_KEY,
      });
      const outcome = handle
        .exec("true", { timeoutSeconds: 5 })
        .catch((error: unknown) => error);
      // Past the old 60 s toolbox deadline the stderr read is still
      // waiting, on the file download's own budget like every download.
      await vi.advanceTimersByTimeAsync(60_500);
      let settled = false;
      void outcome.then(() => {
        settled = true;
      });
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      expect(settled).toBe(false);
      // The file download deadline ends the read, and a read that fails
      // for any reason other than a not-found reply reports the fixed
      // stderr notice instead of pretending the stderr was empty.
      await vi.advanceTimersByTimeAsync(540_000);
      const result = (await outcome) as {
        exitCode: number;
        stderr: string;
      };
      expect(result).toMatchObject({
        exitCode: 0,
        stderr: DAYTONA_STDERR_UNREADABLE_NOTICE,
      });
      const download = requests.find(
        (rec) => rec.url === `${TOOLBOX}/files/bulk-download`,
      );
      expect(download).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a non-streaming exec with 499 when the caller aborts during the stderr read", async () => {
    const controller = new AbortController();
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST") {
        return jsonReply({ exitCode: 0, result: "done" });
      }
      if (
        rec.url === `${TOOLBOX}/files/bulk-download` &&
        rec.method === "POST"
      ) {
        // The stderr temp file read never completes.
        return stalledDownloadReply(utf8.encode("stderr bytes"));
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    const outcome = handle
      .exec("true", { timeoutSeconds: 5, signal: controller.signal })
      .catch((error: unknown) => error);
    await new Promise<void>((resolve) => {
      const wait = setInterval(() => {
        if (
          requests.some((rec) => rec.url === `${TOOLBOX}/files/bulk-download`)
        ) {
          clearInterval(wait);
          resolve();
        }
      }, 5);
    });
    controller.abort();
    const failure = (await outcome) as ProviderAdapterError;
    // The abort ends the read and the exec with the command abort, never
    // a silent success with the stderr swallowed.
    expect(failure).toMatchObject({ status: 499 });
    expect(failure.message).toBe("Daytona command aborted");
    // The caller's signal really rode with the stderr read.
    const download = requests.find(
      (rec) => rec.url === `${TOOLBOX}/files/bulk-download`,
    )!;
    expect(download.signal.aborted).toBe(true);
    // The command completed, so its process group is not killed; the temp
    // file is still removed, on a request without the aborted signal.
    const commands = requests
      .filter((rec) => rec.url === `${TOOLBOX}/process/execute`)
      .map((rec) => String(bodyOf(rec).command));
    expect(commands.some((command) => command.includes("kill"))).toBe(false);
    const rm = commands.find((command) =>
      command.startsWith("rm -f '/tmp/kubik-stderr"),
    );
    expect(rm).toBeDefined();
    const rmRequest = requests.find(
      (rec) =>
        rec.url === `${TOOLBOX}/process/execute` &&
        String(bodyOf(rec).command).startsWith("rm -f '/tmp/kubik-stderr"),
    )!;
    expect(rmRequest.signal?.aborted).toBeFalsy();
  });

  /**
   * A sandbox without session methods keeps every exec on the fallback
   * path, even one with output callbacks, which the REST client's session
   * methods would otherwise divert to the streaming path.
   */
  function fallbackSandboxWorld(
    download: (
      path: string,
      signal?: AbortSignal,
    ) => Promise<Uint8Array | ArrayBuffer | string>,
  ): ReturnType<typeof createDaytonaAdapter> {
    const sandbox: DaytonaSandboxLike = {
      id: "sbx-fallback",
      process: {
        executeCommand: async (command) =>
          command.startsWith("rm -f ")
            ? { exitCode: 0, result: "" }
            : { exitCode: 0, result: "done" },
      },
      fs: { downloadFile: download },
      delete: async () => {},
    };
    return createDaytonaAdapter(
      undefined,
      {},
      {
        clientFactory: async () => ({
          create: async () => sandbox,
          get: async () => sandbox,
          list: async function* () {},
        }),
      },
    );
  }

  it.each([
    {
      cause: "server error",
      failure: () =>
        Object.assign(
          new Error("toolbox exploded with key sk-live-daytona-leak"),
          { statusCode: 500 },
        ),
    },
    {
      cause: "connection failure",
      failure: () => new Error("socket hang up"),
    },
    {
      cause: "read deadline",
      failure: () =>
        Object.assign(new Error("HTTP request timed out"), { statusCode: 408 }),
    },
  ])(
    "keeps the command result and reports a fixed stderr notice after the stderr read fails with a %s",
    async ({ failure }) => {
      const stderrChunks: string[] = [];
      const adapter = fallbackSandboxWorld(async () => {
        throw failure();
      });
      const handle = await adapter.connectSessionSandbox!("sbx-fallback", {
        daytonaApiKey: API_KEY,
      });
      const result = await handle.exec("true", {
        timeoutSeconds: 5,
        onStderr: (chunk) => stderrChunks.push(chunk),
      });
      // The command already ran, so its result survives; no infra error
      // is thrown, which could fail the Run over and execute it twice.
      expect(result).toMatchObject({ exitCode: 0, stdout: "done" });
      // One fixed notice line replaces the unreadable stderr, without the
      // read's own error text, which can hold secrets.
      expect(result.stderr).toBe(DAYTONA_STDERR_UNREADABLE_NOTICE);
      expect(result.stderr).not.toContain("sk-live-daytona-leak");
      expect(result.stderr).not.toContain("socket hang up");
      expect(stderrChunks).toEqual([DAYTONA_STDERR_UNREADABLE_NOTICE]);
    },
  );

  it("still treats a not-found stderr file as empty stderr", async () => {
    const stderrChunks: string[] = [];
    const adapter = fallbackSandboxWorld(async () => {
      throw Object.assign(new Error("Daytona resource not found"), {
        statusCode: 404,
      });
    });
    const handle = await adapter.connectSessionSandbox!("sbx-fallback", {
      daytonaApiKey: API_KEY,
    });
    const result = await handle.exec("true", {
      timeoutSeconds: 5,
      onStderr: (chunk) => stderrChunks.push(chunk),
    });
    expect(result).toMatchObject({ exitCode: 0, stdout: "done", stderr: "" });
    expect(stderrChunks).toEqual([]);
  });

  it("relays a guest archive through exec and the multipart endpoints", async () => {
    vi.useFakeTimers();
    const archiveBytes = await createTarGz([
      { path: "nested/a.txt", bytes: utf8.encode("archive body") },
    ]);
    const servedFiles = new Map<string, Uint8Array>();
    const { fetch, requests } = world(async (rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (
        rec.url.startsWith(`${TOOLBOX}/files/folder?`) &&
        rec.method === "POST"
      ) {
        return jsonReply({});
      }
      if (rec.url === `${TOOLBOX}/files/bulk-upload` && rec.method === "POST") {
        const form = rec.body as FormData;
        const part = form.get("files[0].file") as File;
        void part.arrayBuffer().then((buffer) => {
          servedFiles.set(
            form.get("files[0].path") as string,
            new Uint8Array(buffer),
          );
        });
        return jsonReply({});
      }
      if (
        rec.url === `${TOOLBOX}/files/bulk-download` &&
        rec.method === "POST"
      ) {
        const path = String((bodyOf(rec).paths as string[] | undefined)?.[0]);
        return bytesReply(
          multipartFileBody(path, servedFiles.get(path) ?? archiveBytes),
          "multipart/form-data; boundary=DTBOUNDARY",
        );
      }
      if (rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST") {
        const command = String(bodyOf(rec).command);
        if (command.includes("tar -czf")) {
          return jsonReply({
            exitCode: 0,
            result: `${archiveBytes.length}\n`,
          });
        }
        return jsonReply({ exitCode: 0, result: "" });
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });

    await handle.uploadArchive("/tmp/site", archiveBytes);
    const execCommands = requests
      .filter(
        (rec) =>
          rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST",
      )
      .map((rec) => String(bodyOf(rec).command));
    // The fallback exec carries its command inside the process-group
    // wrapper, which shell quotes it, so the pieces are asserted apart.
    expect(
      execCommands.some(
        (cmd) => cmd.includes("mkdir -p") && cmd.includes("/tmp/site"),
      ),
    ).toBe(true);
    expect(execCommands.some((cmd) => cmd.startsWith("rm -f "))).toBe(true);

    const downloaded = await handle.downloadArchive("/tmp/site", 1024 * 1024);
    expect(downloaded.byteLength).toBeGreaterThan(0);
    const pack = requests.filter((rec) =>
      String(bodyOf(rec).command).includes("tar -czf"),
    );
    expect(pack.length).toBe(1);
  });

  it("serves signed and public Preview URLs and refuses a non-https link", async () => {
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url.includes("/ports/3000/signed-preview-url")) {
        return jsonReply({
          sandboxId: "sbx-123",
          port: 3000,
          token: "signed-token",
          url: "https://preview-3000.sbx.daytona.io",
        });
      }
      if (rec.url.endsWith("/ports/3000/preview-url")) {
        return jsonReply({
          sandboxId: "sbx-123",
          url: "https://preview-3000.sbx.daytona.io",
          token: "public-token",
        });
      }
      if (rec.url.endsWith("/public/true") && rec.method === "POST") {
        return jsonReply({});
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });

    const signed = await handle.getPreviewUrl!(3000, {
      access: "signed",
      ttlSeconds: 600,
    });
    expect(signed.url).toBe("https://preview-3000.sbx.daytona.io");
    expect(signed.access).toBe("signed");
    const signedRequest = requests.find((rec) =>
      rec.url.includes("/ports/3000/signed-preview-url"),
    )!;
    expect(
      new URL(signedRequest.url).searchParams.get("expiresInSeconds"),
    ).toBe("600");

    const publicLink = await handle.getPreviewUrl!(3000, {
      access: "public",
    });
    expect(publicLink.url).toBe("https://preview-3000.sbx.daytona.io");
    expect(publicLink.access).toBe("public");
    expect(
      requests.some(
        (rec) => rec.url.endsWith("/public/true") && rec.method === "POST",
      ),
    ).toBe(true);
  });

  it("refuses an http preview URL from the provider", async () => {
    const { fetch } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url.endsWith("/ports/8080/signed-preview-url")) {
        return jsonReply({
          sandboxId: "sbx-123",
          port: 8080,
          token: "t",
          url: "http://insecure.example",
        });
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    await expect(
      handle.getPreviewUrl!(8080, { access: "signed" }),
    ).rejects.toMatchObject({
      providerId: "daytona",
    });
  });

  it("renews the TTL through last-activity and the ttl endpoint", async () => {
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url === `${CONTROL}/sandbox/sbx-123/last-activity`) {
        return jsonReply({});
      }
      if (rec.url === `${CONTROL}/sandbox/sbx-123/ttl/62`) {
        return jsonReply({});
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    const renewed = await handle.renewTtl(3700);
    expect(renewed).toMatchObject({
      providerRenewed: true,
      note: "Daytona TTL renewed to 62m",
    });
    expect(
      requests.some(
        (rec) => rec.url.endsWith("/last-activity") && rec.method === "POST",
      ),
    ).toBe(true);
    expect(
      requests.some(
        (rec) => rec.url.endsWith("/ttl/62") && rec.method === "POST",
      ),
    ).toBe(true);
  });

  it("kills by reference idempotently on a 404", async () => {
    const deleted: string[] = [];
    const { fetch } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url === `${CONTROL}/sandbox/sbx-gone` && rec.method === "GET") {
        return jsonReply({ message: "not found" }, 404);
      }
      if (rec.method === "DELETE") {
        deleted.push(rec.url);
        return new Response(null, { status: 200 });
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    await adapter.killByRef("sbx-123", { daytonaApiKey: API_KEY });
    expect(deleted).toEqual([`${CONTROL}/sandbox/sbx-123`]);
    // A sandbox that is already gone is a success, not an error.
    await adapter.killByRef("sbx-gone", { daytonaApiKey: API_KEY });
    expect(deleted).toEqual([`${CONTROL}/sandbox/sbx-123`]);
  });

  it("never sends the API key to a toolbox host outside Daytona's domain", async () => {
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(
          sandboxDto({ toolboxProxyUrl: "https://evil.example" }),
        );
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    await expect(
      handle.exec("true", { timeoutSeconds: 5 }),
    ).rejects.toMatchObject({
      failureClass: "setup",
      status: 400,
    });
    expect(requests.every((rec) => rec.url.startsWith(CONTROL))).toBe(true);
  });

  it("scrubs the exact API key from non-2xx, network and mid-stream failures", async () => {
    // Non-2xx body echoing the key.
    const http = world(() =>
      jsonReply({ message: `auth failed for ${API_KEY}` }, 500),
    );
    const httpAdapter = createDaytonaAdapter(http.fetch, {});
    const httpError = (await httpAdapter
      .killByRef("sbx-1", { daytonaApiKey: API_KEY })
      .catch((error: unknown) => error)) as ProviderAdapterError;
    expect(httpError).toBeInstanceOf(ProviderAdapterError);
    expect(httpError.message).not.toContain(API_KEY);
    expect(httpError.status).toBe(500);

    // Connection failure whose error message carries the key.
    const net = world(() => {
      throw new Error(`socket closed while sending ${API_KEY}`);
    });
    const netAdapter = createDaytonaAdapter(net.fetch, {});
    const netError = (await netAdapter
      .killByRef("sbx-1", { daytonaApiKey: API_KEY })
      .catch((error: unknown) => error)) as ProviderAdapterError;
    expect(netError.message).not.toContain(API_KEY);

    // Body stream that fails mid-read after the sandbox is connected.
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(utf8.encode("--DTBOUNDARY\r\n"));
        controller.error(new Error(`stream broke with ${API_KEY}`));
      },
    });
    const mid = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST") {
        return jsonReply({ exitCode: 0, result: "128\n" });
      }
      if (rec.url === `${TOOLBOX}/files/bulk-download`) {
        return new Response(stream, {
          status: 200,
          headers: {
            "content-type": "multipart/form-data; boundary=DTBOUNDARY",
          },
        });
      }
      return jsonReply({}, 404);
    });
    const midAdapter = createDaytonaAdapter(mid.fetch, {});
    const midHandle = await midAdapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    const midError = (await midHandle
      .readFile("/tmp/x.bin", 4096)
      .catch((error: unknown) => error)) as Error;
    expect(midError).toBeInstanceOf(Error);
    expect(midError.message).not.toContain(API_KEY);
  });

  it("keeps byokOnly isolation: zero fetch calls when only the shared env key exists", async () => {
    const { fetch, requests } = world(() => jsonReply({}));
    const adapter = createDaytonaAdapter(fetch, {
      DAYTONA_API_KEY: "daytona-shared-env-key",
    });
    const creds = { byokOnly: true };

    expect(adapter.configured(creds)).toBe(false);
    const spec = {
      runId: "run-byok",
      attemptNumber: 1,
      timeoutSeconds: 30,
    };
    await expect(adapter.create(spec, creds)).rejects.toMatchObject({
      failureClass: "setup",
      status: 401,
    });
    await expect(adapter.killByRef("sbx-1", creds)).rejects.toMatchObject({
      status: 401,
    });
    await expect(
      adapter.createSessionSandbox!(
        {
          sessionId: "sess-byok",
          ttlSeconds: 3600,
          maxTtlSeconds: 14400,
          attemptNumber: 1,
        },
        creds,
      ),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      adapter.connectSessionSandbox!("sbx-1", creds),
    ).rejects.toMatchObject({ status: 401 });
    expect(requests).toHaveLength(0);

    // A caller-supplied key still works in byokOnly mode.
    expect(adapter.configured({ byokOnly: true, daytonaApiKey: API_KEY })).toBe(
      true,
    );
  });

  it("sends every request with redirect: error and only to Daytona origins", async () => {
    const { fetch, requests } = world(controlRoutes);
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.create(
      { runId: "run-wire", attemptNumber: 1, timeoutSeconds: 30 },
      { daytonaApiKey: API_KEY },
    );
    await handle.kill();
    for (const rec of requests) {
      expect(rec.redirect).toBe("error");
      expect(new URL(rec.url).protocol).toBe("https:");
      const host = new URL(rec.url).hostname;
      expect(host === "app.daytona.io" || host.endsWith(".daytona.io")).toBe(
        true,
      );
    }
  });

  it("rejects toolbox proxy URLs that could redirect credentials", () => {
    expect(assertDaytonaToolboxTarget("https://proxy.app.daytona.io")).toEqual({
      origin: "https://proxy.app.daytona.io",
      basePath: "",
    });
    expect(
      assertDaytonaToolboxTarget(
        "https://sbx-1.sandbox.eu.daytona.io/toolbox/",
      ),
    ).toEqual({
      origin: "https://sbx-1.sandbox.eu.daytona.io",
      basePath: "/toolbox",
    });
    const refused = [
      "https://proxy.app.daytona.io.", // trailing dot
      "https://proxy..daytona.io", // doubled dot
      ".https://proxy.app.daytona.io", // unparseable
      "http://proxy.app.daytona.io", // scheme
      "https://user:pw@proxy.app.daytona.io", // userinfo
      "https://proxy.app.daytona.io:8443", // non-default port
      "https://proxy.app.daytona.io/?x=1", // query
      "https://proxy.app.daytona.io/#frag", // fragment
      "https://proxy.app.daytona.io.evil.example", // cross-host suffix
      "https://proxy.app.daytona.io.evil.com",
      "https://1.2.3.4/", // IPv4 literal
      "https://[2001:db8::1]/", // IPv6 literal
      "https://1.2.3.4.daytona.io/", // all-digit labels
      "not a url",
    ];
    for (const url of refused) {
      expect(() => assertDaytonaToolboxTarget(url)).toThrow(
        /toolbox|DNS|IP|https|credentials|port|domain/i,
      );
    }
  });

  it("builds sandbox and session ids as exactly one path segment", async () => {
    expect(daytonaPathSegment("sbx-123", "sandboxId")).toBe("sbx-123");
    expect(daytonaPathSegment("a b/c", "sessionId")).toBe("a%20b%2Fc");
    expect(() => daytonaPathSegment(".", "sessionId")).toThrow(/must not be/i);
    expect(() => daytonaPathSegment("..", "sessionId")).toThrow(/must not be/i);
    expect(() => daytonaPathSegment("", "sessionId")).toThrow(/non-empty/i);
    expect(() => daytonaPathSegment(" \t", "sessionId")).toThrow(/non-empty/i);

    const { fetch, requests } = world(controlRoutes);
    const client = createDaytonaRestClient(API_KEY, { fetcher: fetch });
    await client.get("../escape").catch(() => {});
    expect(requests[0].url).toBe(`${CONTROL}/sandbox/..%2Fescape`);
  });

  it("parses multipart replies with file and error parts", () => {
    const fileBytes = utf8.encode("payload bytes");
    const body = utf8.encode(
      `--DTB\r\n` +
        `Content-Disposition: form-data; name="file"; filename="/tmp/a.bin"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`,
    );
    const closing = utf8.encode(`\r\n--DTB--\r\n`);
    const whole = new Uint8Array(
      body.length + fileBytes.length + closing.length,
    );
    whole.set(body);
    whole.set(fileBytes, body.length);
    whole.set(closing, body.length + fileBytes.length);

    const parts = parseDaytonaMultipart(
      whole,
      'multipart/form-data; boundary="DTB"',
    );
    expect(parts).toHaveLength(1);
    expect(parts[0].name).toBe("file");
    expect(parts[0].filename).toBe("/tmp/a.bin");
    expect(parts[0].data).toEqual(fileBytes);
    expect(parseDaytonaMultipart(whole, null)).toEqual([]);

    const errorBody = utf8.encode(
      `--DTB\r\n` +
        `Content-Disposition: form-data; name="error"; filename="/tmp/gone.bin"\r\n\r\n` +
        `{"message":"file not found","statusCode":404}\r\n--DTB--\r\n`,
    );
    const errorParts = parseDaytonaMultipart(
      errorBody,
      "multipart/form-data; boundary=DTB",
    );
    expect(errorParts).toHaveLength(1);
    expect(errorParts[0].name).toBe("error");
  });

  it("demuxes the 3-byte marker stream and falls back to plain stdout", () => {
    const marked = (byte: number, payload: string): Uint8Array => {
      const text = utf8.encode(payload);
      const out = new Uint8Array(3 + text.length);
      out.set([byte, byte, byte]);
      out.set(text, 3);
      return out;
    };
    // A body with no marker at all is plain output, so it is stdout in full.
    expect(demuxSessionLogs(utf8.encode("plain output"))).toEqual({
      stdout: "plain output",
      stderr: "",
    });
    // Each marker routes the chunk that follows it.
    const mixed = new Uint8Array([
      ...marked(0x01, "out-1"),
      ...marked(0x02, "err-1"),
      ...marked(0x01, "out-2"),
    ]);
    expect(demuxSessionLogs(mixed)).toEqual({
      stdout: "out-1out-2",
      stderr: "err-1",
    });
    // Bytes before the first marker are stdout, and a UTF-8 sequence split
    // across chunks still decodes once.
    const split = new Uint8Array([
      ...utf8.encode("pre"),
      ...marked(0x01, "caf"),
      ...marked(0x01, "\u00e9"),
    ]);
    expect(demuxSessionLogs(split)).toEqual({
      stdout: "precaf\u00e9",
      stderr: "",
    });
  });

  it("demuxes plain-text session logs and labels every toolbox request", async () => {
    vi.useFakeTimers();
    let poll = 0;
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url === `${TOOLBOX}/process/session` && rec.method === "POST") {
        return jsonReply({});
      }
      if (rec.url.endsWith("/exec") && rec.method === "POST") {
        return jsonReply({ cmdId: "cmd-plain" });
      }
      if (rec.url.endsWith("/command/cmd-plain") && rec.method === "GET") {
        poll += 1;
        return jsonReply({
          id: "cmd-plain",
          command: "x",
          exitCode: poll >= 2 ? 0 : undefined,
        });
      }
      if (rec.url.endsWith("/command/cmd-plain/logs") && rec.method === "GET") {
        const stdout = poll >= 2 ? "out-aout-b" : "out-a";
        const stderr = poll >= 2 ? "err-1err-2" : "err-1";
        const bytes = new Uint8Array(6 + stdout.length + stderr.length);
        bytes.set([0x01, 0x01, 0x01], 0);
        bytes.set(utf8.encode(stdout), 3);
        bytes.set([0x02, 0x02, 0x02], 3 + stdout.length);
        bytes.set(utf8.encode(stderr), 6 + stdout.length);
        return bytesReply(bytes, "text/plain");
      }
      if (rec.method === "DELETE" && rec.url.includes("/process/session/")) {
        return new Response(null, { status: 200 });
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const exec = handle.exec("plain-stream", {
      timeoutSeconds: 10,
      onStdout: (chunk) => stdout.push(chunk),
      onStderr: (chunk) => stderr.push(chunk),
    });
    const result = await vi.advanceTimersByTimeAsync(2500).then(() => exec);
    expect(result.exitCode).toBe(0);
    expect(stdout).toEqual(["out-a", "out-b"]);
    expect(stderr).toEqual(["err-1", "err-2"]);
    expect(result.stdout).toBe("out-aout-b");
    expect(result.stderr).toBe("err-1err-2");
    // The logs request accepts either wire format, and every toolbox request
    // carries the SDK version header the daemon keys on.
    const logsRequest = requests.find((rec) =>
      rec.url.endsWith("/command/cmd-plain/logs"),
    )!;
    expect(logsRequest.headers.Accept).toBe("application/json,text/plain");
    for (const rec of requests) {
      if (rec.url.startsWith(TOOLBOX)) {
        expect(rec.headers["X-Daytona-SDK-Version"]).toBe("0.241.0");
      }
    }
  });

  it("aborts a session exec: kills the process group and stops the follow loop", async () => {
    vi.useFakeTimers();
    let logsReads = 0;
    const controller = new AbortController();
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url === `${TOOLBOX}/process/session` && rec.method === "POST") {
        return jsonReply({});
      }
      if (rec.url.endsWith("/exec") && rec.method === "POST") {
        return jsonReply({ cmdId: "cmd-abort" });
      }
      if (rec.url.endsWith("/command/cmd-abort") && rec.method === "GET") {
        return jsonReply({ id: "cmd-abort", command: "x" });
      }
      if (rec.url.endsWith("/command/cmd-abort/logs") && rec.method === "GET") {
        logsReads += 1;
        return jsonReply({ output: "", stdout: "", stderr: "" });
      }
      if (rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST") {
        return jsonReply({ exitCode: 0, result: "" });
      }
      if (rec.method === "DELETE" && rec.url.includes("/process/session/")) {
        return new Response(null, { status: 200 });
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    const exec = handle.exec("long-running", {
      timeoutSeconds: 30,
      signal: controller.signal,
      onStdout: () => {},
    });
    const outcome = exec.catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(10);
    const readsAtAbort = logsReads;
    controller.abort();
    const error = (await outcome) as ProviderAdapterError;
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error.status).toBe(499);
    // The remote process group was killed before the session was deleted.
    const kill = requests.filter(
      (rec) =>
        rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST",
    );
    expect(kill.length).toBeGreaterThanOrEqual(1);
    expect(String(bodyOf(kill[0]).command)).toContain(
      'kill -TERM -"$pid" "$pid"',
    );
    expectKillBeforeSessionDelete(requests);
    // The follow loop stopped at the abort: no logs poll runs after it.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(logsReads).toBe(readsAtAbort);
  });

  it("sanitizes a streaming abort that lands while the command status GET is pending", async () => {
    const SECRET = "kubik-caller-secret-token";
    const requests: Recorded[] = [];
    const controller = new AbortController();
    let logsReads = 0;
    let statusPending!: () => void;
    const statusInFlight = new Promise<void>((resolve) => {
      statusPending = resolve;
    });
    const fetch: DaytonaFetch = async (input, init) => {
      const rec: Recorded = {
        url: input,
        method: init.method,
        headers: { ...init.headers },
        ...(init.body === undefined ? {} : { body: init.body }),
        redirect: init.redirect,
        signal: init.signal,
      };
      requests.push(rec);
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url === `${TOOLBOX}/process/session` && rec.method === "POST") {
        return jsonReply({});
      }
      if (rec.url.endsWith("/exec") && rec.method === "POST") {
        return jsonReply({ cmdId: "cmd-pend" });
      }
      if (rec.url.endsWith("/command/cmd-pend") && rec.method === "GET") {
        // The status poll stays pending until the caller's abort ends it.
        const pending = new Promise<Response>((_, reject) => {
          init.signal.addEventListener(
            "abort",
            () => reject(new Error("the request signal ended it")),
            { once: true },
          );
        });
        statusPending();
        return pending;
      }
      if (rec.url.endsWith("/command/cmd-pend/logs") && rec.method === "GET") {
        logsReads += 1;
        return jsonReply({ output: "", stdout: "", stderr: "" });
      }
      if (rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST") {
        return jsonReply({ exitCode: 0, result: "" });
      }
      if (rec.method === "DELETE" && rec.url.includes("/process/session/")) {
        return new Response(null, { status: 200 });
      }
      return jsonReply({}, 404);
    };
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    const outcome = handle
      .exec("long-running", {
        timeoutSeconds: 30,
        signal: controller.signal,
        onStdout: () => {},
      })
      .catch((error: unknown) => error);
    // The abort provably lands while the command status GET is pending, so
    // the follow loop ends inside that poll.
    await statusInFlight;
    controller.abort(new Error(`caller gave up: ${SECRET}`));
    const error = (await outcome) as ProviderAdapterError & {
      cause?: unknown;
    };
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error.status).toBe(499);
    expect(error.message).toBe("Daytona command aborted");
    expect(error.message).not.toContain(SECRET);
    expect(error.cause).toBeUndefined();
    // The follow loop stopped inside the status poll: no logs read ran.
    expect(logsReads).toBe(0);
    // The remote process group was killed before the session was deleted.
    expectKillBeforeSessionDelete(requests);
  });

  it("sanitizes a caller abort of a direct executeCommand into a clean 499", async () => {
    const SECRET = "kubik-caller-secret-token";
    const controller = new AbortController();
    let execPending!: () => void;
    const execInFlight = new Promise<void>((resolve) => {
      execPending = resolve;
    });
    const fetch: DaytonaFetch = async (input, init) => {
      const rec: Recorded = {
        url: input,
        method: init.method,
        headers: { ...init.headers },
        ...(init.body === undefined ? {} : { body: init.body }),
        redirect: init.redirect,
        signal: init.signal,
      };
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST") {
        // The exec stays pending until the caller's abort ends it.
        const pending = new Promise<Response>((_, reject) => {
          init.signal.addEventListener(
            "abort",
            () => reject(new Error("the request signal ended it")),
            { once: true },
          );
        });
        execPending();
        return pending;
      }
      return jsonReply({}, 404);
    };
    const client = createDaytonaRestClient(API_KEY, { fetcher: fetch });
    const sandbox = await client.get("sbx-123");
    const outcome = sandbox.process
      .executeCommand("sleep 1000", undefined, undefined, undefined, {
        signal: controller.signal,
      })
      .catch((error: unknown) => error);
    await execInFlight;
    controller.abort(new Error(`caller gave up: ${SECRET}`));
    const error = (await outcome) as Error & {
      statusCode?: number;
      cause?: unknown;
    };
    // The raw caller reason never leaves the transport: the abort is a
    // fresh normalized 499 with no cause chain.
    expect(error.statusCode).toBe(499);
    expect(error.message).toBe("Daytona request aborted");
    expect(error.message).not.toContain(SECRET);
    expect(error.cause).toBeUndefined();
  });

  it("looks up the toolbox proxy URL when a reply omits it", async () => {
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto({ toolboxProxyUrl: undefined }));
      }
      if (rec.url === `${CONTROL}/sandbox/sbx-123/toolbox-proxy-url`) {
        return jsonReply({ url: PROXY });
      }
      if (rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST") {
        return jsonReply({ exitCode: 0, result: "" });
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    const result = await handle.exec("true", { timeoutSeconds: 5 });
    expect(result.exitCode).toBe(0);
    // The omitted proxy URL triggered the fallback lookup before the
    // sandbox served its first toolbox request.
    const lookup = requests.findIndex(
      (rec) => rec.url === `${CONTROL}/sandbox/sbx-123/toolbox-proxy-url`,
    );
    const firstToolbox = requests.findIndex((rec) =>
      rec.url.startsWith(TOOLBOX),
    );
    expect(lookup).toBeGreaterThanOrEqual(0);
    expect(firstToolbox).toBeGreaterThan(lookup);
  });

  it("drops the raw cause of a mid-stream failure and scrubs the key", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(utf8.encode("--DTBOUNDARY\r\n"));
        controller.error(
          Object.assign(new Error("stream broke"), {
            cause: new Error(`socket died with ${API_KEY}`),
          }),
        );
      },
    });
    const { fetch } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url === `${TOOLBOX}/files/bulk-download`) {
        return new Response(stream, {
          status: 200,
          headers: {
            "content-type": "multipart/form-data; boundary=DTBOUNDARY",
          },
        });
      }
      return jsonReply({}, 404);
    });
    const client = createDaytonaRestClient(API_KEY, { fetcher: fetch });
    const sandbox = await client.get("sbx-123");
    const error = (await sandbox.fs
      .downloadFile("/tmp/x.bin")
      .catch((failure: unknown) => failure)) as Error;
    // The mid-stream failure leaves as a fresh connection error, so neither
    // its message nor a `cause` chain can carry the key out.
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe("DaytonaConnectionError");
    expect(error.message).not.toContain(API_KEY);
    expect((error as { cause?: unknown }).cause).toBeUndefined();
  });

  it("maps the daemon's legacy exit-code field of /process/execute", async () => {
    const { fetch } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST") {
        // No `exitCode`, only the legacy `code` field.
        return jsonReply({ code: 7, result: "boom" });
      }
      return jsonReply({}, 404);
    });
    const client = createDaytonaRestClient(API_KEY, { fetcher: fetch });
    const sandbox = await client.get("sbx-123");
    const res = await sandbox.process.executeCommand("false");
    expect(res.exitCode).toBe(7);
    expect(res.result).toBe("boom");
  });

  it("fails a truncated multipart reply closed and keeps mid-line boundary bytes intact", () => {
    const head = utf8.encode(
      `--DTB\r\n` +
        `Content-Disposition: form-data; name="file"; filename="/tmp/a.bin"\r\n` +
        `Content-Type: application/octet-stream\r\n\r\n`,
    );
    // A payload that holds the boundary mid-line, and once at a line start
    // without a delimiter's line ending, must stay intact.
    const payload = utf8.encode("x--DTB--y\r\n--DTBzz\r\nz");
    const closing = utf8.encode(`\r\n--DTB--\r\n`);

    // A reply that lost its closing delimiter fails closed with 502 instead
    // of handing back corrupted bytes.
    const truncated = new Uint8Array(head.length + payload.length);
    truncated.set(head);
    truncated.set(payload, head.length);
    expect(() =>
      parseDaytonaMultipart(truncated, "multipart/form-data; boundary=DTB"),
    ).toThrow(
      expect.objectContaining({
        statusCode: 502,
        name: "DaytonaBadGatewayError",
      }),
    );

    const whole = new Uint8Array(head.length + payload.length + closing.length);
    whole.set(head);
    whole.set(payload, head.length);
    whole.set(closing, head.length + payload.length);
    const parts = parseDaytonaMultipart(
      whole,
      "multipart/form-data; boundary=DTB",
    );
    expect(parts).toHaveLength(1);
    expect(parts[0].data).toEqual(payload);
  });

  it("reads the disposition name even when the filename parameter precedes it", () => {
    const body = utf8.encode(
      `--DTB\r\n` +
        `Content-Disposition: form-data; filename="/tmp/a"; name="file"\r\n\r\n` +
        `payload\r\n--DTB--\r\n`,
    );
    const parts = parseDaytonaMultipart(
      body,
      'multipart/form-data; boundary="DTB"',
    );
    expect(parts).toHaveLength(1);
    expect(parts[0].name).toBe("file");
    expect(parts[0].filename).toBe("/tmp/a");
    expect(parts[0].data).toEqual(utf8.encode("payload"));
  });

  it("parses quoted disposition values with escaped quotes and semicolons", () => {
    const body = utf8.encode(
      `--DTB\r\n` +
        `Content-Disposition: form-data; name="file"; filename="/tmp/a \\"b\\"; rest.bin"\r\n\r\n` +
        `payload\r\n--DTB--\r\n`,
    );
    const parts = parseDaytonaMultipart(
      body,
      'multipart/form-data; boundary="DTB"',
    );
    expect(parts).toHaveLength(1);
    expect(parts[0].name).toBe("file");
    expect(parts[0].filename).toBe('/tmp/a "b"; rest.bin');
    expect(parts[0].data).toEqual(utf8.encode("payload"));
  });

  it("never matches a parameter name inside an earlier quoted value", () => {
    const body = utf8.encode(
      `--DTB\r\n` +
        `Content-Disposition: form-data; filename="/tmp/foo name=bar.txt"; name="file"\r\n\r\n` +
        `payload\r\n--DTB--\r\n`,
    );
    const parts = parseDaytonaMultipart(
      body,
      'multipart/form-data; boundary="DTB"',
    );
    expect(parts).toHaveLength(1);
    expect(parts[0].name).toBe("file");
    expect(parts[0].filename).toBe("/tmp/foo name=bar.txt");
  });

  it("fails a closing boundary that carries trailing data closed", () => {
    const head = utf8.encode(
      `--DTB\r\n` +
        `Content-Disposition: form-data; name="file"; filename="/tmp/a.bin"\r\n\r\n`,
    );
    const payload = utf8.encode("payload");

    // Anything after the closing `--` except whitespace and the line ending
    // means the framing is corrupt: fail closed with 502.
    const badTail = utf8.encode(`\r\n--DTB--trailing\r\n`);
    const bad = new Uint8Array(head.length + payload.length + badTail.length);
    bad.set(head);
    bad.set(payload, head.length);
    bad.set(badTail, head.length + payload.length);
    expect(() =>
      parseDaytonaMultipart(bad, "multipart/form-data; boundary=DTB"),
    ).toThrow(
      expect.objectContaining({
        message: "Daytona multipart reply closed with a malformed boundary",
        statusCode: 502,
      }),
    );

    // RFC 2046 padding: linear whitespace and the final CRLF are legal.
    const paddedTail = utf8.encode(`\r\n--DTB--  \r\n`);
    const padded = new Uint8Array(
      head.length + payload.length + paddedTail.length,
    );
    padded.set(head);
    padded.set(payload, head.length);
    padded.set(paddedTail, head.length + payload.length);
    const parts = parseDaytonaMultipart(
      padded,
      "multipart/form-data; boundary=DTB",
    );
    expect(parts).toHaveLength(1);
    expect(parts[0].data).toEqual(payload);
  });

  /** Custom fetch whose exec POST hangs until its signal aborts. */
  function hangingExecFetch(requests: Recorded[]): DaytonaFetch {
    return async (input, init) => {
      const rec: Recorded = {
        url: input,
        method: init.method,
        headers: { ...init.headers },
        ...(init.body === undefined ? {} : { body: init.body }),
        redirect: init.redirect,
        signal: init.signal,
      };
      requests.push(rec);
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST") {
        const command = String(bodyOf(rec).command);
        if (command.includes("__kubik_pgid_file")) {
          // The daemon never answers; only the composed signal ends it.
          return await new Promise<Response>((_, reject) => {
            init.signal.addEventListener(
              "abort",
              () => reject(new Error("the request signal ended it")),
              { once: true },
            );
          });
        }
        return jsonReply({ exitCode: 0, result: "" });
      }
      return jsonReply({}, 404);
    };
  }

  /** Asserts the kill ran after the exec and before the stderr rm. */
  function expectKillBeforeRm(requests: Recorded[]): void {
    const executePosts = requests.filter(
      (rec) =>
        rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST",
    );
    const commands = executePosts.map((rec) => String(bodyOf(rec).command));
    const execAt = commands.findIndex((command) =>
      command.includes("__kubik_pgid_file"),
    );
    const killAt = commands.findIndex((command) =>
      command.includes('kill -TERM -"$pid" "$pid"'),
    );
    const rmAt = commands.findIndex((command) =>
      command.startsWith("rm -f '/tmp/kubik-stderr"),
    );
    expect(execAt).toBeGreaterThanOrEqual(0);
    expect(killAt).toBeGreaterThan(execAt);
    expect(rmAt).toBeGreaterThan(killAt);
  }

  /**
   * Pins the order the session path claims: the remote process group is
   * killed before the session is deleted, so no command outlives its budget
   * inside a session that is already gone.
   */
  function expectKillBeforeSessionDelete(requests: Recorded[]): void {
    const killAt = requests.findIndex(
      (rec) =>
        rec.url === `${TOOLBOX}/process/execute` &&
        rec.method === "POST" &&
        String(bodyOf(rec).command).includes('kill -TERM -"$pid" "$pid"'),
    );
    const deleteAt = requests.findIndex(
      (rec) => rec.method === "DELETE" && rec.url.includes("/process/session/"),
    );
    expect(killAt).toBeGreaterThanOrEqual(0);
    expect(deleteAt).toBeGreaterThan(killAt);
  }

  it("rejects an exec whose caller already aborted before it starts", async () => {
    const { fetch, requests } = world(controlRoutes);
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    const controller = new AbortController();
    controller.abort();
    // The non-streaming fallback path sends nothing at all.
    await expect(
      handle.exec("true", { timeoutSeconds: 5, signal: controller.signal }),
    ).rejects.toMatchObject({ status: 499 });
    expect(
      requests.some((rec) => rec.url === `${TOOLBOX}/process/execute`),
    ).toBe(false);
    // The session path refuses the same way before creating the session.
    await expect(
      handle.exec("true", {
        timeoutSeconds: 5,
        signal: controller.signal,
        onStdout: () => {},
      }),
    ).rejects.toMatchObject({ status: 499 });
    expect(
      requests.some((rec) => rec.url === `${TOOLBOX}/process/session`),
    ).toBe(false);
  });

  it("aborts a non-streaming exec midflight and kills the process group before removing the stderr file", async () => {
    const SECRET = "kubik-caller-secret-token";
    const requests: Recorded[] = [];
    const controller = new AbortController();
    const adapter = createDaytonaAdapter(hangingExecFetch(requests), {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    const outcome = handle
      .exec("sleep 1000", {
        timeoutSeconds: 30,
        signal: controller.signal,
      })
      .catch((error: unknown) => error);
    // The abort reason is caller-controlled and sensitive: it must never
    // surface in the error.
    controller.abort(new Error(`caller gave up: ${SECRET}`));
    const error = (await outcome) as ProviderAdapterError & {
      cause?: unknown;
    };
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error.status).toBe(499);
    expect(error.message).toBe("Daytona command aborted");
    expect(error.message).not.toContain(SECRET);
    expect(error.cause).toBeUndefined();
    expectKillBeforeRm(requests);
  });

  it("times out a non-streaming exec and kills the process group before removing the stderr file", async () => {
    vi.useFakeTimers();
    const requests: Recorded[] = [];
    const adapter = createDaytonaAdapter(hangingExecFetch(requests), {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    const outcome = handle
      .exec("sleep 1000", { timeoutSeconds: 1 })
      .catch((error: unknown) => error);
    const error = (await vi
      .advanceTimersByTimeAsync(6500)
      .then(() => outcome)) as ProviderAdapterError;
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error.failureClass).toBe("command");
    expect(error.status).toBe(408);
    expectKillBeforeRm(requests);
  });

  it("spends no poll past the create deadline and preserves the sandbox id", async () => {
    vi.useFakeTimers();
    let polls = 0;
    const { fetch } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox` && rec.method === "POST") {
        return jsonReply(sandboxDto({ state: "pending_build" }));
      }
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        polls += 1;
        return jsonReply(sandboxDto({ state: "pending_build" }));
      }
      return jsonReply({}, 404);
    });
    const client = createDaytonaRestClient(API_KEY, { fetcher: fetch });
    const outcome = client
      .create({}, { timeout: 1 })
      .catch((error: unknown) => error);
    const failure = (await vi
      .advanceTimersByTimeAsync(1500)
      .then(() => outcome)) as Error & {
      statusCode?: number;
      sandboxId?: string;
    };
    expect(failure.statusCode).toBe(408);
    expect(failure.sandboxId).toBe("sbx-123");
    // The wait that spent the deadline during its sleep never polls again.
    expect(polls).toBe(0);
  });

  it("bounds the toolbox proxy lookup by the create deadline and preserves the sandbox id", async () => {
    vi.useFakeTimers();
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const requests: Recorded[] = [];
    const fetch: DaytonaFetch = async (input, init) => {
      const rec: Recorded = {
        url: input,
        method: init.method,
        headers: { ...init.headers },
        ...(init.body === undefined ? {} : { body: init.body }),
        redirect: init.redirect,
        signal: init.signal,
      };
      requests.push(rec);
      if (rec.url === `${CONTROL}/sandbox` && rec.method === "POST") {
        await createGate;
        return jsonReply(sandboxDto({ toolboxProxyUrl: undefined }));
      }
      if (rec.url === `${CONTROL}/sandbox/sbx-123/toolbox-proxy-url`) {
        // The lookup hangs until its own deadline ends it.
        return await new Promise<Response>((_, reject) => {
          init.signal.addEventListener(
            "abort",
            () => reject(new Error("the request signal ended it")),
            { once: true },
          );
        });
      }
      return jsonReply({}, 404);
    };
    const client = createDaytonaRestClient(API_KEY, { fetcher: fetch });
    const outcome = client
      .create({}, { timeout: 1 })
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(900);
    releaseCreate();
    const failure = (await vi
      .advanceTimersByTimeAsync(300)
      .then(() => outcome)) as Error & {
      statusCode?: number;
      sandboxId?: string;
    };
    expect(failure.statusCode).toBe(408);
    expect(failure.sandboxId).toBe("sbx-123");
    expect(
      requests.some(
        (rec) => rec.url === `${CONTROL}/sandbox/sbx-123/toolbox-proxy-url`,
      ),
    ).toBe(true);
  });

  it("spends no poll past the follow deadline", async () => {
    vi.useFakeTimers();
    let polls = 0;
    const { fetch } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (
        rec.url === `${TOOLBOX}/process/session/s-1/command/c-1` &&
        rec.method === "GET"
      ) {
        polls += 1;
        return jsonReply({ id: "c-1", command: "x" });
      }
      if (rec.url.endsWith("/command/c-1/logs") && rec.method === "GET") {
        return jsonReply({ output: "", stdout: "", stderr: "" });
      }
      return jsonReply({}, 404);
    });
    const client = createDaytonaRestClient(API_KEY, { fetcher: fetch });
    const sandbox = await client.get("sbx-123");
    const outcome = sandbox.process.getSessionCommandLogs!(
      "s-1",
      "c-1",
      () => {},
      () => {},
      {
        followTimeoutMs: 100,
      },
    ).catch((error: unknown) => error);
    const failure = (await vi
      .advanceTimersByTimeAsync(1000)
      .then(() => outcome)) as Error & { statusCode?: number };
    expect(failure.statusCode).toBe(408);
    // The wait that spent the deadline during its sleep never polls again.
    expect(polls).toBe(1);
  });

  it("spends no logs read past the follow deadline once a status poll answers at it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    let statusPolls = 0;
    let logsReads = 0;
    const { fetch } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (
        rec.url === `${TOOLBOX}/process/session/s-1/command/c-1` &&
        rec.method === "GET"
      ) {
        statusPolls += 1;
        // The status poll answers only once the loop's deadline has already
        // passed, without firing the poll's own deadline timer.
        vi.setSystemTime(101);
        return jsonReply({ id: "c-1", command: "x", exitCode: undefined });
      }
      if (rec.url.endsWith("/command/c-1/logs") && rec.method === "GET") {
        logsReads += 1;
        return jsonReply({ output: "", stdout: "", stderr: "" });
      }
      return jsonReply({}, 404);
    });
    const client = createDaytonaRestClient(API_KEY, { fetcher: fetch });
    const sandbox = await client.get("sbx-123");
    const outcome = sandbox.process.getSessionCommandLogs!(
      "s-1",
      "c-1",
      () => {},
      () => {},
      {
        followTimeoutMs: 100,
      },
    ).catch((error: unknown) => error);
    const failure = (await outcome) as Error & { statusCode?: number };
    expect(failure.statusCode).toBe(408);
    expect(failure.message).toBe(
      "Daytona session command logs follow timed out",
    );
    expect(statusPolls).toBe(1);
    // The status poll landed past the deadline, so the loop never sent the
    // 1 ms logs read it no longer had budget for.
    expect(logsReads).toBe(0);
  });

  it("ends an in-flight setPublic request on caller abort", async () => {
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url.endsWith("/public/true") && rec.method === "POST") {
        return new Promise<Response>((_resolve, reject) => {
          rec.signal.addEventListener(
            "abort",
            () => reject(rec.signal.reason as Error),
            { once: true },
          );
        });
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    const controller = new AbortController();
    const outcome = handle.getPreviewUrl!(3000, {
      access: "public",
      signal: controller.signal,
    }).catch((error: unknown) => error);
    const setPublic = requests.find((rec) => rec.url.endsWith("/public/true"))!;
    await new Promise<void>((resolve) => {
      const wait = setInterval(() => {
        if (requests.some((rec) => rec.url.endsWith("/public/true"))) {
          clearInterval(wait);
          resolve();
        }
      }, 5);
    });
    controller.abort();
    const error = (await outcome) as ProviderAdapterError;
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error.status).toBe(499);
    expect(setPublic.signal.aborted).toBe(true);
  });

  it("ends an in-flight public preview link request on caller abort", async () => {
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url.endsWith("/public/true") && rec.method === "POST") {
        return jsonReply({});
      }
      if (rec.url.endsWith("/ports/3000/preview-url")) {
        return new Promise<Response>((_resolve, reject) => {
          rec.signal.addEventListener(
            "abort",
            () => reject(rec.signal.reason as Error),
            { once: true },
          );
        });
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    const controller = new AbortController();
    const outcome = handle.getPreviewUrl!(3000, {
      access: "public",
      signal: controller.signal,
    }).catch((error: unknown) => error);
    await new Promise<void>((resolve) => {
      const wait = setInterval(() => {
        if (requests.some((rec) => rec.url.endsWith("/preview-url"))) {
          clearInterval(wait);
          resolve();
        }
      }, 5);
    });
    controller.abort();
    const error = (await outcome) as ProviderAdapterError;
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error.status).toBe(499);
    const link = requests.find((rec) =>
      rec.url.endsWith("/ports/3000/preview-url"),
    )!;
    expect(link.signal.aborted).toBe(true);
  });

  it("ends an in-flight signed preview request on caller abort", async () => {
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url.includes("/ports/3000/signed-preview-url")) {
        return new Promise<Response>((_resolve, reject) => {
          rec.signal.addEventListener(
            "abort",
            () => reject(rec.signal.reason as Error),
            { once: true },
          );
        });
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    const controller = new AbortController();
    const outcome = handle.getPreviewUrl!(3000, {
      access: "signed",
      signal: controller.signal,
    }).catch((error: unknown) => error);
    await new Promise<void>((resolve) => {
      const wait = setInterval(() => {
        if (requests.some((rec) => rec.url.includes("/signed-preview-url"))) {
          clearInterval(wait);
          resolve();
        }
      }, 5);
    });
    controller.abort();
    const error = (await outcome) as ProviderAdapterError;
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error.status).toBe(499);
    const signed = requests.find((rec) =>
      rec.url.includes("/ports/3000/signed-preview-url"),
    )!;
    expect(signed.signal.aborted).toBe(true);
  });

  it("ends an in-flight session create on caller abort and still deletes the session", async () => {
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url === `${TOOLBOX}/process/session` && rec.method === "POST") {
        return new Promise<Response>((_resolve, reject) => {
          rec.signal.addEventListener(
            "abort",
            () => reject(rec.signal.reason as Error),
            { once: true },
          );
        });
      }
      if (rec.method === "DELETE" && rec.url.includes("/process/session/")) {
        return new Response(null, { status: 200 });
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    const controller = new AbortController();
    const outcome = handle
      .exec("long-running", {
        timeoutSeconds: 30,
        signal: controller.signal,
        onStdout: () => {},
      })
      .catch((error: unknown) => error);
    await new Promise<void>((resolve) => {
      const wait = setInterval(() => {
        if (requests.some((rec) => rec.url === `${TOOLBOX}/process/session`)) {
          clearInterval(wait);
          resolve();
        }
      }, 5);
    });
    controller.abort();
    const error = (await outcome) as ProviderAdapterError;
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error.status).toBe(499);
    expect(error.message).toBe("Daytona command aborted");
    const create = requests.find(
      (rec) => rec.url === `${TOOLBOX}/process/session`,
    )!;
    expect(create.signal.aborted).toBe(true);
    // The session cleanup still runs, on a signal that was not aborted.
    const sessionDelete = requests.find(
      (rec) => rec.method === "DELETE" && rec.url.includes("/process/session/"),
    )!;
    expect(sessionDelete.signal.aborted).toBe(false);
  });

  it("ends an in-flight session exec on caller abort, kills the process group and deletes the session", async () => {
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url === `${TOOLBOX}/process/session` && rec.method === "POST") {
        return jsonReply({});
      }
      if (rec.url.endsWith("/exec") && rec.method === "POST") {
        return new Promise<Response>((_resolve, reject) => {
          rec.signal.addEventListener(
            "abort",
            () => reject(rec.signal.reason as Error),
            { once: true },
          );
        });
      }
      if (rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST") {
        return jsonReply({ exitCode: 0, result: "" });
      }
      if (rec.method === "DELETE" && rec.url.includes("/process/session/")) {
        return new Response(null, { status: 200 });
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    const controller = new AbortController();
    const outcome = handle
      .exec("long-running", {
        timeoutSeconds: 30,
        signal: controller.signal,
        onStdout: () => {},
      })
      .catch((error: unknown) => error);
    await new Promise<void>((resolve) => {
      const wait = setInterval(() => {
        if (requests.some((rec) => rec.url.endsWith("/exec"))) {
          clearInterval(wait);
          resolve();
        }
      }, 5);
    });
    controller.abort();
    const error = (await outcome) as ProviderAdapterError;
    expect(error.status).toBe(499);
    const exec = requests.find((rec) => rec.url.endsWith("/exec"))!;
    expect(exec.signal.aborted).toBe(true);
    // A guest command the aborted request may have started is killed through
    // the process group, and the session is deleted, both without the
    // aborted signal.
    const kill = requests.find(
      (rec) =>
        rec.url === `${TOOLBOX}/process/execute` &&
        String(bodyOf(rec).command).includes('kill -TERM -"$pid" "$pid"'),
    );
    expect(kill).toBeDefined();
    expect(kill!.signal.aborted).toBe(false);
    const sessionDelete = requests.find(
      (rec) => rec.method === "DELETE" && rec.url.includes("/process/session/"),
    )!;
    expect(sessionDelete.signal.aborted).toBe(false);
  });

  it("ends an in-flight final command status request on caller abort and still deletes the session", async () => {
    let statusPolls = 0;
    const { fetch, requests } = world((rec) => {
      if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
        return jsonReply(sandboxDto());
      }
      if (rec.url === `${TOOLBOX}/process/session` && rec.method === "POST") {
        return jsonReply({});
      }
      if (rec.url.endsWith("/exec") && rec.method === "POST") {
        return jsonReply({ cmdId: "cmd-status" });
      }
      if (rec.url.endsWith("/command/cmd-status") && rec.method === "GET") {
        statusPolls += 1;
        if (statusPolls === 1) {
          return jsonReply({ id: "cmd-status", command: "x", exitCode: 0 });
        }
        return new Promise<Response>((_resolve, reject) => {
          rec.signal.addEventListener(
            "abort",
            () => reject(rec.signal.reason as Error),
            { once: true },
          );
        });
      }
      if (rec.url.endsWith("/command/cmd-status/logs")) {
        return jsonReply({ output: "done", stdout: "done", stderr: "" });
      }
      if (rec.method === "DELETE" && rec.url.includes("/process/session/")) {
        return new Response(null, { status: 200 });
      }
      return jsonReply({}, 404);
    });
    const adapter = createDaytonaAdapter(fetch, {});
    const handle = await adapter.connectSessionSandbox!("sbx-123", {
      daytonaApiKey: API_KEY,
    });
    const controller = new AbortController();
    const outcome = handle
      .exec("quick", {
        timeoutSeconds: 30,
        signal: controller.signal,
        onStdout: () => {},
      })
      .catch((error: unknown) => error);
    await new Promise<void>((resolve) => {
      const wait = setInterval(() => {
        if (statusPolls >= 2) {
          clearInterval(wait);
          resolve();
        }
      }, 5);
    });
    controller.abort();
    const error = (await outcome) as ProviderAdapterError;
    expect(error.status).toBe(499);
    const finalStatus = requests.filter((rec) =>
      rec.url.endsWith("/command/cmd-status"),
    )[1];
    expect(finalStatus.signal.aborted).toBe(true);
    // The command had already exited, so no process-group kill runs, and
    // the session cleanup still does.
    expect(
      requests.some(
        (rec) =>
          rec.url === `${TOOLBOX}/process/execute` && rec.method === "POST",
      ),
    ).toBe(false);
    const sessionDelete = requests.find(
      (rec) => rec.method === "DELETE" && rec.url.includes("/process/session/"),
    )!;
    expect(sessionDelete.signal.aborted).toBe(false);
  });

  it("rejects a startup-wait cancel at once and deletes the sandbox", async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const reports: Promise<unknown>[] = [];
      let createTag = "";
      const booting = (): Record<string, unknown> => ({
        ...sandboxDto(),
        state: "creating",
        labels: { "kubik-create": createTag },
      });
      const { fetch, requests } = world((rec) => {
        if (rec.url === `${CONTROL}/sandbox` && rec.method === "POST") {
          createTag = String(
            (
              JSON.parse(rec.body as string) as {
                labels: Record<string, string>;
              }
            ).labels["kubik-create"],
          );
          return jsonReply(booting());
        }
        if (rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "GET") {
          return jsonReply(booting());
        }
        if (rec.url.startsWith(`${CONTROL}/sandbox?`)) {
          return jsonReply({ items: [booting()], nextCursor: null });
        }
        if (
          rec.url === `${CONTROL}/sandbox/sbx-123` &&
          rec.method === "DELETE"
        ) {
          return new Response(null, { status: 200 });
        }
        return jsonReply({}, 404);
      });
      const adapter = createDaytonaAdapter(fetch, {});
      const outcome = adapter
        .create(
          {
            runId: "run-daytona",
            attemptNumber: 1,
            timeoutSeconds: 30,
            signal: controller.signal,
            trackPendingCleanup: (report) => reports.push(report),
          },
          { daytonaApiKey: API_KEY },
        )
        .catch((error: unknown) => error);
      // The create POST lands and the startup wait polls a still-booting
      // sandbox; the cancel then lands in the middle of that wait.
      await vi.advanceTimersByTimeAsync(2_500);
      controller.abort();
      // At once: no timer advances between the abort and the rejection.
      const failure = (await outcome) as Error & { status?: number };
      expect(failure).toMatchObject({ status: 499 });
      // The create the caller stopped is still polling on its own deadline,
      // because no signal rides with it: the cleanup first waits out that
      // poll, then lists the nonce label and deletes the sandbox.
      await vi.advanceTimersByTimeAsync(60_000);
      await vi.advanceTimersByTimeAsync(2_500);
      expect(
        requests.some((rec) => rec.url.startsWith(`${CONTROL}/sandbox?`)),
      ).toBe(true);
      expect(
        requests.some(
          (rec) =>
            rec.url === `${CONTROL}/sandbox/sbx-123` && rec.method === "DELETE",
        ),
      ).toBe(true);
      expect(reports).toHaveLength(1);
      await expect(reports[0]).resolves.toMatchObject({
        status: "settled",
        deleted: 1,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});
