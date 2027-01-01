// @vitest-environment node
import { spawn } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { ProviderAdapterError } from "./adapter.js";
import {
  classifyInstaboxError,
  computeInstaboxUsageUsd,
  createInstaboxAdapter,
  INSTABOX_JOB_WRAPPER,
  parseInstaboxPollOutput,
} from "./instabox.js";
import { createTarGz } from "./archive.js";

const API_KEY = "ibk_test";
const API_URL = "https://api.instabox.sh";
const creds = { instaboxApiKey: API_KEY };
const runSpec = { runId: "run_rest_1", attemptNumber: 1, timeoutSeconds: 45 };
const sessionSpec = {
  sessionId: "sess_rest_1",
  ttlSeconds: 3600,
  maxTtlSeconds: 14400,
  attemptNumber: 1,
};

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

function requestBody(init?: RequestInit): string {
  if (typeof init?.body !== "string") {
    throw new Error("Expected a JSON request body");
  }
  return init.body;
}

function parseBody<T>(init?: RequestInit): T {
  return JSON.parse(requestBody(init)) as T;
}

function apiError(status: number, code: string, message: string): Response {
  return new Response(JSON.stringify({ error: { code, message } }), {
    status,
    headers: { "Content-Type": "application/json" },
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

/** The routes a create needs, with an exec route the Run path can use. */
function createRoutes(
  execReply?: (url: URL, init: RequestInit) => Response,
): Route[] {
  return [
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
    ...(execReply
      ? [
          {
            method: "POST",
            path: "/v1/machines/m_1/exec",
            reply: execReply,
          },
        ]
      : []),
  ];
}

/**
 * Routes the tracked recovery needs once a machine id is known. With
 * `conflict`, the delete is first refused the way the live API refuses a
 * machine with an operation still running, and the mock settles that
 * operation at the same time, so the delete's wait sees it finish.
 */
function deleteRoutes(
  machineId = "m_1",
  conflict?: {
    refuseWhile: () => boolean;
    onRefused?: () => void;
  },
): Route[] {
  return [
    {
      method: "DELETE",
      path: `/v1/machines/${machineId}`,
      reply: () => {
        if (conflict?.refuseWhile()) {
          conflict.onRefused?.();
          return apiError(
            409,
            "conflict",
            "machine has an active create operation",
          );
        }
        return Response.json({
          ...OP_SUCCEEDED,
          id: "op_delete",
          machineId,
          state: "succeeded",
        });
      },
    },
    {
      method: "GET",
      path: "/v1/operations/op_delete",
      reply: () =>
        Response.json({
          ...OP_SUCCEEDED,
          id: "op_delete",
          machineId,
          state: "succeeded",
        }),
    },
  ];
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

async function sha256Hex(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  return Array.from(digest, (x) => x.toString(16).padStart(2, "0")).join("");
}

/**
 * Exit code of `bash -n` parsing a script from stdin, or null when no bash is
 * on the PATH. The script rides on stdin, because a bash shim can re-evaluate
 * a `-c` argument through an outer shell, and the output pipes are ignored so
 * the child can never stall on unread output. Windows is excluded by the
 * caller: its System32 bash.exe is the WSL shim, whose cold start can outrun
 * a test worker's whole timeout.
 */
async function bashSyntaxExit(script: string): Promise<number | null> {
  return await new Promise((resolve) => {
    const child = spawn("bash", ["-n"], {
      stdio: ["pipe", "ignore", "ignore"],
    });
    child.on("error", (error: Error) => {
      resolve((error as NodeJS.ErrnoException).code === "ENOENT" ? null : 1);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(script);
    child.on("exit", (code) => resolve(code ?? 1));
  });
}

type FetchMock = ReturnType<typeof routedFetch>;

function callsOf(
  fetchMock: FetchMock,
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

describe("InstaBox Run adapter", () => {
  it("creates a machine over REST, polls the operation, and pins the transport", async () => {
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () => Response.json({ ...OP_SUCCEEDED, state: "running" }),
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
    const adapter = createInstaboxAdapter(fetchMock, {});

    const handle = await adapter.create(runSpec, creds);
    expect(handle.nativeId).toBe("m_1");

    const [createUrl, createInit] = fetchMock.mock.calls[0];
    expect(requestUrl(createUrl)).toBe(`${API_URL}/v1/machines`);
    expect(createInit?.redirect).toBe("error");
    expect(requestHeaders(createInit).get("X-API-Key")).toBe(API_KEY);
    expect(requestHeaders(createInit).get("Accept")).toBe("application/json");
    expect(requestHeaders(createInit).get("Content-Type")).toBe(
      "application/json",
    );
    expect(requestHeaders(createInit).get("Idempotency-Key")).toMatch(
      /^[0-9a-f-]{36}$/,
    );
    expect(parseBody(createInit)).toMatchObject({
      name: expect.stringMatching(/^kubik-/),
      templateId: "agent-browser",
      vault: false,
      secrets: [],
      envSecrets: [],
      deleteAfterSeconds: 105,
      archiveSeconds: 105,
      metadata: { "kubik-run": "run_rest_1", "kubik-attempt": "1" },
    });

    // The operation poll and the machine read are plain GETs without an idempotency key.
    const [opUrl, opInit] = callsOf(fetchMock, "GET", "/v1/operations/op_1")[0];
    expect(opUrl.origin).toBe(API_URL);
    expect(requestHeaders(opInit).get("Idempotency-Key")).toBeNull();
    expect(
      fetchMock.mock.calls.filter(([, init]) => init?.method === "GET"),
    ).toHaveLength(2);
  });

  it("polls a queued operation until it succeeds before connecting", async () => {
    let polls = 0;
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () => Response.json({ ...OP_SUCCEEDED, state: "queued" }),
      },
      {
        method: "GET",
        path: "/v1/operations/op_1",
        reply: () => {
          polls += 1;
          return Response.json({
            ...OP_SUCCEEDED,
            state: polls < 2 ? "running" : "succeeded",
          });
        },
      },
      {
        method: "GET",
        path: "/v1/machines/m_1",
        reply: () => Response.json(MACHINE),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});

    const handle = await adapter.create(runSpec, creds);
    expect(handle.nativeId).toBe("m_1");
    expect(polls).toBe(2);
  });

  it("fails the create with the operation's own error when it fails", async () => {
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () => Response.json({ ...OP_SUCCEEDED, state: "running" }),
      },
      {
        method: "GET",
        path: "/v1/operations/op_1",
        reply: () =>
          Response.json({
            ...OP_SUCCEEDED,
            state: "failed",
            error: { code: "spec_not_allowed", message: "plan refused" },
          }),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});

    await expect(adapter.create(runSpec, creds)).rejects.toMatchObject({
      failureClass: "setup",
      message: "plan refused",
    });
  });

  it("deletes the machine when the connect step fails, then reports the error", async () => {
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () => Response.json(OP_SUCCEEDED),
      },
      {
        method: "GET",
        path: "/v1/machines/m_1",
        reply: () => apiError(503, "service_unavailable", "gateway down"),
      },
      {
        method: "DELETE",
        path: "/v1/machines/m_1",
        reply: () => Response.json(OP_SUCCEEDED),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});

    await expect(adapter.create(runSpec, creds)).rejects.toMatchObject({
      failureClass: "infra",
      status: 503,
    });
    const deletes = callsOf(fetchMock, "DELETE", "/v1/machines/m_1");
    expect(deletes).toHaveLength(1);
    const [, deleteInit] = deletes[0];
    expect(requestHeaders(deleteInit).get("X-Confirm-Delete")).toBe("m_1");
    expect(requestHeaders(deleteInit).get("Idempotency-Key")).toMatch(
      /^[0-9a-f-]{36}$/,
    );
  });

  it("fails the create and cleans up when the machine record names a different machine", async () => {
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () => Response.json(OP_SUCCEEDED),
      },
      {
        // The record read under the create's own id names another machine,
        // which the create never made and must never hand back.
        method: "GET",
        path: "/v1/machines/m_1",
        reply: () => Response.json({ ...MACHINE, id: "m_2" }),
      },
      {
        method: "DELETE",
        path: "/v1/machines/m_1",
        reply: () => Response.json(OP_SUCCEEDED),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});

    await expect(adapter.create(runSpec, creds)).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
    });
    // The machine the create itself named is deleted; the record's id is
    // never sent anything.
    expect(callsOf(fetchMock, "DELETE", "/v1/machines/m_1")).toHaveLength(1);
    expect(callsOf(fetchMock, "DELETE", "/v1/machines/m_2")).toHaveLength(0);
  });

  it("falls back to the reduced create when the server refuses an unknown field", async () => {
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
          return Response.json(OP_SUCCEEDED);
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
        path: "/v1/machines/m_1",
        reply: () => Response.json(MACHINE),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});

    const handle = await adapter.create(runSpec, creds);
    expect(handle.nativeId).toBe("m_1");

    const templates = callsOf(fetchMock, "GET", "/v1/templates");
    expect(templates).toHaveLength(1);

    const creates = callsOf(fetchMock, "POST", "/v1/machines");
    expect(creates).toHaveLength(2);
    const fallbackBody = parseBody<Record<string, unknown>>(creates[1][1]);
    expect(fallbackBody).toMatchObject({
      name: expect.stringMatching(/^kubik-/),
      templateId: "agent-browser",
      vault: false,
      archiveSeconds: 105,
      metadata: { "kubik-run": "run_rest_1", "kubik-attempt": "1" },
    });
    expect(fallbackBody).not.toHaveProperty("deleteAfterSeconds");
    expect(fallbackBody).not.toHaveProperty("secrets");
    expect(fallbackBody).not.toHaveProperty("envSecrets");
  });

  it("refuses the fallback create when the template is not listed", async () => {
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () =>
          apiError(400, "unknown_field", "unknown_field deleteAfterSeconds"),
      },
      {
        method: "GET",
        path: "/v1/templates",
        reply: () => Response.json({ templates: [{ id: "universal" }] }),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});

    await expect(adapter.create(runSpec, creds)).rejects.toMatchObject({
      failureClass: "setup",
      status: 404,
      message: "template or snapshot not found: agent-browser",
    });
  });

  it("runs a command, streams the whole output to the callbacks, and maps exit codes", async () => {
    const fetchMock = routedFetch(
      createRoutes(() =>
        execResult({ stdout: "hello\n", stderr: "warn\n", exitCode: 0 }),
      ),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.create(runSpec, creds);

    const out: string[] = [];
    const err: string[] = [];
    const res = await handle.exec("echo hello && echo warn >&2", {
      timeoutSeconds: 30,
      onStdout: (chunk) => out.push(chunk),
      onStderr: (chunk) => err.push(chunk),
    });

    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("hello\n");
    expect(res.stderr).toBe("warn\n");
    expect(out).toEqual(["hello\n"]);
    expect(err).toEqual(["warn\n"]);

    const [execUrl, execInit] = callsOf(
      fetchMock,
      "POST",
      "/v1/machines/m_1/exec",
    )[0];
    expect(execUrl.origin).toBe(API_URL);
    expect(execInit?.redirect).toBe("error");
    expect(requestHeaders(execInit).get("Idempotency-Key")).toBeNull();
    expect(parseBody(execInit)).toEqual({
      cmd: "echo hello && echo warn >&2",
      timeoutSeconds: 30,
    });
  });

  it("returns a non-zero exit as a normal ExecResult and a timeout as a command error", async () => {
    let exitCode = 3;
    let timedOut = false;
    const fetchMock = routedFetch(
      createRoutes(() => execResult({ exitCode, timedOut, stdout: "partial" })),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.create(runSpec, creds);

    const failed = await handle.exec("exit 3", { timeoutSeconds: 30 });
    expect(failed.exitCode).toBe(3);
    expect(failed.stdout).toBe("partial");

    exitCode = 124;
    timedOut = true;
    await expect(
      handle.exec("sleep 99", { timeoutSeconds: 30 }),
    ).rejects.toMatchObject({
      providerId: "instabox",
      failureClass: "command",
      status: 408,
    });
  });

  it("deletes the Run machine through the confirm-header route on kill", async () => {
    const fetchMock = routedFetch([
      ...createRoutes(),
      {
        method: "DELETE",
        path: "/v1/machines/m_1",
        reply: () => Response.json(OP_SUCCEEDED),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.create(runSpec, creds);
    await handle.kill();

    const [, deleteInit] = callsOf(fetchMock, "DELETE", "/v1/machines/m_1")[0];
    expect(requestHeaders(deleteInit).get("X-Confirm-Delete")).toBe("m_1");
  });
});

describe("InstaBox create cancellation", () => {
  it("rejects a caller abort during the create POST at once and deletes the machine the late reply reports", async () => {
    let releaseCreate!: (op: unknown) => void;
    let createStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      createStarted = resolve;
    });
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () =>
          new Promise<Response>((resolve) => {
            releaseCreate = (op) => resolve(Response.json(op));
            createStarted();
          }),
      },
      ...deleteRoutes(),
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const controller = new AbortController();
    const reports: Array<Promise<unknown>> = [];
    const outcome = adapter
      .create(
        {
          ...runSpec,
          signal: controller.signal,
          trackPendingCleanup: (report) => reports.push(report),
        },
        creds,
      )
      .catch((error: unknown) => error);
    await started;
    controller.abort();
    const error = (await outcome) as ProviderAdapterError;
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error.status).toBe(499);
    // The create POST was never given the caller's signal, so it still runs.
    const [, createInit] = callsOf(fetchMock, "POST", "/v1/machines")[0];
    expect((createInit.signal as AbortSignal).aborted).toBe(false);
    // The late reply reports a machine, and the tracked recovery deletes it.
    releaseCreate({ ...OP_SUCCEEDED, state: "succeeded" });
    await expect(reports[0]).resolves.toMatchObject({
      status: "settled",
      found: 1,
      deleted: 1,
    });
    const [, deleteInit] = callsOf(fetchMock, "DELETE", "/v1/machines/m_1")[0];
    expect(requestHeaders(deleteInit).get("X-Confirm-Delete")).toBe("m_1");
    // The delete never rides the already-aborted caller signal.
    expect((deleteInit.signal as AbortSignal).aborted).toBe(false);
  });

  it("aborts an in-flight operation poll on caller abort and deletes the machine", async () => {
    let pollStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      pollStarted = resolve;
    });
    let opPolls = 0;
    let opSettled = false;
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () => Response.json({ ...OP_SUCCEEDED, state: "running" }),
      },
      {
        method: "GET",
        path: "/v1/operations/op_1",
        reply: (_url, init) => {
          opPolls += 1;
          if (opPolls === 1) {
            // The create's own poll stays in flight until the abort.
            return new Promise<Response>((_resolve, reject) => {
              pollStarted();
              init.signal?.addEventListener(
                "abort",
                () => reject((init.signal as AbortSignal).reason as Error),
                { once: true },
              );
            });
          }
          // The delete's wait polls the operation the API called active.
          if (opPolls >= 3) opSettled = true;
          return Response.json({
            ...OP_SUCCEEDED,
            state: opSettled ? "succeeded" : "running",
          });
        },
      },
      ...deleteRoutes("m_1", { refuseWhile: () => !opSettled }),
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const controller = new AbortController();
    const reports: Array<Promise<unknown>> = [];
    const outcome = adapter
      .create(
        {
          ...runSpec,
          signal: controller.signal,
          trackPendingCleanup: (report) => reports.push(report),
        },
        creds,
      )
      .catch((error: unknown) => error);
    await started;
    controller.abort();
    const error = (await outcome) as ProviderAdapterError;
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error.status).toBe(499);
    // The in-flight poll request was ended by the caller's abort.
    const [, pollInit] = callsOf(fetchMock, "GET", "/v1/operations/op_1")[0];
    expect((pollInit.signal as AbortSignal).aborted).toBe(true);
    await expect(reports[0]).resolves.toMatchObject({
      status: "settled",
      found: 1,
      deleted: 1,
    });
    // The delete was refused while the operation ran, waited it out, and
    // deleted again.
    expect(callsOf(fetchMock, "DELETE", "/v1/machines/m_1")).toHaveLength(2);
  });

  it("aborts the wait between operation polls on caller abort and deletes the machine", async () => {
    let createReplied = false;
    let opPolls = 0;
    let opSettled = false;
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () => {
          createReplied = true;
          return Response.json({ ...OP_SUCCEEDED, state: "running" });
        },
      },
      {
        method: "GET",
        path: "/v1/operations/op_1",
        reply: () => {
          opPolls += 1;
          if (opPolls >= 2) opSettled = true;
          return Response.json({
            ...OP_SUCCEEDED,
            state: opSettled ? "succeeded" : "running",
          });
        },
      },
      ...deleteRoutes("m_1", { refuseWhile: () => !opSettled }),
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const controller = new AbortController();
    const reports: Array<Promise<unknown>> = [];
    const outcome = adapter
      .create(
        {
          ...runSpec,
          signal: controller.signal,
          trackPendingCleanup: (report) => reports.push(report),
        },
        creds,
      )
      .catch((error: unknown) => error);
    // The first wait sleeps before the first poll, so the abort lands in it.
    while (!createReplied) {
      await Promise.resolve();
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
    controller.abort();
    const error = (await outcome) as ProviderAdapterError;
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error.status).toBe(499);
    // The abort beat the 250 ms wait, so the create itself polled nothing;
    // only the delete's wait out of the refused first attempt may poll.
    expect(opPolls).toBe(0);
    await expect(reports[0]).resolves.toMatchObject({
      status: "settled",
      found: 1,
      deleted: 1,
    });
    expect(callsOf(fetchMock, "DELETE", "/v1/machines/m_1")).toHaveLength(2);
  });

  it("cancels a Session create on caller abort and deletes the machine the late reply reports", async () => {
    let releaseCreate!: (op: unknown) => void;
    let createStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      createStarted = resolve;
    });
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () =>
          new Promise<Response>((resolve) => {
            releaseCreate = (op) => resolve(Response.json(op));
            createStarted();
          }),
      },
      ...deleteRoutes(),
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const controller = new AbortController();
    const reports: Array<Promise<unknown>> = [];
    const outcome = adapter.createSessionSandbox!(
      {
        ...sessionSpec,
        signal: controller.signal,
        trackPendingCleanup: (report) => reports.push(report),
      },
      creds,
    ).catch((error: unknown) => error);
    await started;
    controller.abort();
    const error = (await outcome) as ProviderAdapterError;
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error.status).toBe(499);
    releaseCreate({ ...OP_SUCCEEDED, state: "succeeded" });
    await expect(reports[0]).resolves.toMatchObject({
      status: "settled",
      found: 1,
      deleted: 1,
    });
    expect(callsOf(fetchMock, "DELETE", "/v1/machines/m_1")).toHaveLength(1);
  });

  it("bounds the whole create by createTimeoutMs and deletes the machine", async () => {
    vi.useFakeTimers();
    try {
      let opPolls = 0;
      let opSettled = false;
      const fetchMock = routedFetch([
        {
          method: "POST",
          path: "/v1/machines",
          reply: () => Response.json({ ...OP_SUCCEEDED, state: "running" }),
        },
        {
          method: "GET",
          path: "/v1/operations/op_1",
          reply: () => {
            opPolls += 1;
            if (opPolls >= 2) opSettled = true;
            return Response.json({
              ...OP_SUCCEEDED,
              state: opSettled ? "succeeded" : "running",
            });
          },
        },
        ...deleteRoutes("m_1", { refuseWhile: () => !opSettled }),
      ]);
      const adapter = createInstaboxAdapter(fetchMock, {});
      const reports: Array<Promise<unknown>> = [];
      const outcome = adapter
        .create(
          {
            ...runSpec,
            createTimeoutMs: 25,
            trackPendingCleanup: (report) => reports.push(report),
          },
          creds,
        )
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(25);
      const error = (await outcome) as ProviderAdapterError;
      expect(error).toBeInstanceOf(ProviderAdapterError);
      expect(error.status).toBe(504);
      expect(error.message).toContain("exceeded 25ms");
      // The machine's boot never finished, so the API refuses the delete
      // until the recovery's wait has seen the operation settle.
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(reports[0]).resolves.toMatchObject({
        status: "settled",
        found: 1,
        deleted: 1,
      });
      expect(callsOf(fetchMock, "DELETE", "/v1/machines/m_1")).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the create deadline across the fallback create: expiry during the fallback still deletes its machine", async () => {
    vi.useFakeTimers();
    try {
      let releaseFallback!: (op: unknown) => void;
      let fallbackStarted!: () => void;
      const fallbackStartedPromise = new Promise<void>((resolve) => {
        fallbackStarted = resolve;
      });
      const fetchMock = routedFetch([
        {
          method: "POST",
          path: "/v1/machines",
          reply: (_url, init) => {
            const body = parseBody<Record<string, unknown>>(init);
            if (body.secrets !== undefined) {
              // The hardened create the older server refuses.
              return apiError(400, "unknown_field", "unknown field: secrets");
            }
            return new Promise<Response>((resolve) => {
              releaseFallback = (op) => resolve(Response.json(op));
              fallbackStarted();
            });
          },
        },
        {
          method: "GET",
          path: "/v1/templates",
          reply: () => Response.json({ templates: [{ id: "agent-browser" }] }),
        },
        ...deleteRoutes("m_fallback"),
      ]);
      // The fallback create reports its own machine id.
      const fallbackOp = {
        ...OP_SUCCEEDED,
        id: "op_fb",
        machineId: "m_fallback",
      };
      const adapter = createInstaboxAdapter(fetchMock, {});
      const reports: Array<Promise<unknown>> = [];
      const outcome = adapter
        .create(
          {
            ...runSpec,
            createTimeoutMs: 25,
            trackPendingCleanup: (report) => reports.push(report),
          },
          creds,
        )
        .catch((error: unknown) => error);
      await fallbackStartedPromise;
      await vi.advanceTimersByTimeAsync(25);
      const error = (await outcome) as ProviderAdapterError;
      expect(error).toBeInstanceOf(ProviderAdapterError);
      expect(error.status).toBe(504);
      // The deadline fired once for the whole create: the fallback create
      // never restarted the clock, and it was not aborted either.
      const [, fallbackInit] = callsOf(fetchMock, "POST", "/v1/machines").at(
        -1,
      )!;
      expect((fallbackInit.signal as AbortSignal).aborted).toBe(false);
      releaseFallback({ ...fallbackOp, state: "succeeded" });
      await expect(reports[0]).resolves.toMatchObject({
        status: "settled",
        found: 1,
        deleted: 1,
      });
      expect(
        callsOf(fetchMock, "DELETE", "/v1/machines/m_fallback"),
      ).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not hand the caller a machine when the abort lands as the create settles", async () => {
    // The abort is queued from the last reply the create reads, tuned to run
    // in the microtask window between the create race resolving and its
    // awaiter resuming: the interrupt has fired (so the tracked recovery is
    // deleting the machine) while the race already resolved with a handle.
    // Twelve hops is that window; a drift that resolves this test means the
    // window moved and the tuning needs a second look.
    const ABORT_HOPS = 12;
    const controller = new AbortController();
    const reports: Array<Promise<unknown>> = [];
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () => Response.json(OP_SUCCEEDED),
      },
      {
        method: "GET",
        path: "/v1/machines/m_1",
        reply: () => {
          void (async () => {
            for (let i = 0; i < ABORT_HOPS; i += 1) {
              await Promise.resolve();
            }
            controller.abort();
          })();
          return Response.json(MACHINE);
        },
      },
      ...deleteRoutes(),
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const outcome = adapter
      .create(
        {
          ...runSpec,
          signal: controller.signal,
          trackPendingCleanup: (report) => reports.push(report),
        },
        creds,
      )
      .catch((error: unknown) => error);
    const error = (await outcome) as ProviderAdapterError;
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error.status).toBe(499);
    // The interrupted create still deletes the machine it had made.
    await expect(reports[0]).resolves.toMatchObject({
      status: "settled",
      found: 1,
      deleted: 1,
    });
    expect(callsOf(fetchMock, "DELETE", "/v1/machines/m_1")).toHaveLength(1);
  });

  it("deletes the machine the create named, never the id a mismatched record carries, when the abort lands as the create settles", async () => {
    // The abort is queued from the last reply the create reads, the same
    // microtask window as the test above. The record read under the
    // create's own id names another machine, so the create fails instead
    // of resolving, and the recovery must still delete the machine the
    // create itself reported, never the record's id.
    const ABORT_HOPS = 12;
    const controller = new AbortController();
    const reports: Array<Promise<unknown>> = [];
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () => Response.json(OP_SUCCEEDED),
      },
      {
        method: "GET",
        path: "/v1/machines/m_1",
        reply: () => {
          void (async () => {
            for (let i = 0; i < ABORT_HOPS; i += 1) {
              await Promise.resolve();
            }
            controller.abort();
          })();
          return Response.json({ ...MACHINE, id: "m_2" });
        },
      },
      ...deleteRoutes(),
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const outcome = adapter
      .create(
        {
          ...runSpec,
          signal: controller.signal,
          trackPendingCleanup: (report) => reports.push(report),
        },
        creds,
      )
      .catch((error: unknown) => error);
    const error = (await outcome) as ProviderAdapterError;
    expect(error).toBeInstanceOf(ProviderAdapterError);
    // The record mismatch fails the create before the queued abort fires,
    // so the caller sees the 502 rather than the 499.
    expect(error.status).toBe(502);
    // The machine the create itself named is deleted, whatever the record
    // said, and the record's id is never sent anything.
    await expect(reports[0]).resolves.toMatchObject({
      status: "settled",
      found: 1,
      deleted: 1,
    });
    expect(callsOf(fetchMock, "DELETE", "/v1/machines/m_1")).toHaveLength(1);
    expect(callsOf(fetchMock, "DELETE", "/v1/machines/m_2")).toHaveLength(0);
  });

  it("deletes a machine the accepted create only names on a later poll, after a mid-poll abort", async () => {
    let pollStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      pollStarted = resolve;
    });
    const controller = new AbortController();
    const reports: Array<Promise<unknown>> = [];
    let createPolls = 0;
    const fetchMock = routedFetch([
      {
        // The accepted create names no machine yet; only its operation can.
        method: "POST",
        path: "/v1/machines",
        reply: () =>
          Response.json({
            id: "op_noid",
            machineId: undefined,
            state: "running",
          }),
      },
      {
        method: "GET",
        path: "/v1/operations/op_noid",
        reply: (_url, init) => {
          createPolls += 1;
          if (createPolls === 1) {
            // The create's own poll stays in flight until the caller's
            // abort ends it.
            return new Promise<Response>((_resolve, reject) => {
              pollStarted();
              init.signal?.addEventListener(
                "abort",
                () => reject((init.signal as AbortSignal).reason as Error),
                { once: true },
              );
            });
          }
          // Every poll the recovery makes without that signal learns the
          // machine id.
          return Response.json({
            id: "op_noid",
            machineId: "m_late",
            state: "succeeded",
          });
        },
      },
      ...deleteRoutes("m_late"),
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const outcome = adapter
      .create(
        {
          ...runSpec,
          signal: controller.signal,
          trackPendingCleanup: (report) => reports.push(report),
        },
        creds,
      )
      .catch((error: unknown) => error);
    await started;
    controller.abort();
    const error = (await outcome) as ProviderAdapterError;
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error.status).toBe(499);
    // The recovery polled the accepted operation on its own, learned the id
    // and deleted that machine, so an accepted create leaves nothing behind.
    await expect(reports[0]).resolves.toMatchObject({
      status: "settled",
      found: 1,
      deleted: 1,
    });
    const [, deleteInit] = callsOf(
      fetchMock,
      "DELETE",
      "/v1/machines/m_late",
    )[0];
    expect(requestHeaders(deleteInit).get("X-Confirm-Delete")).toBe("m_late");
    expect((deleteInit.signal as AbortSignal).aborted).toBe(false);
  });

  it("reports the recovery as not settled when the accepted create never names its machine", async () => {
    vi.useFakeTimers();
    try {
      let pollStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        pollStarted = resolve;
      });
      const controller = new AbortController();
      const reports: Array<Promise<unknown>> = [];
      let createPolls = 0;
      const fetchMock = routedFetch([
        {
          method: "POST",
          path: "/v1/machines",
          reply: () =>
            Response.json({
              id: "op_noid",
              machineId: undefined,
              state: "running",
            }),
        },
        {
          method: "GET",
          path: "/v1/operations/op_noid",
          reply: (_url, init) => {
            createPolls += 1;
            if (createPolls === 1) {
              // The create's own poll stays in flight until the caller's
              // abort ends it.
              return new Promise<Response>((_resolve, reject) => {
                pollStarted();
                init.signal?.addEventListener(
                  "abort",
                  () => reject((init.signal as AbortSignal).reason as Error),
                  { once: true },
                );
              });
            }
            // The operation never settles and never names a machine.
            return Response.json({
              id: "op_noid",
              machineId: undefined,
              state: "running",
            });
          },
        },
      ]);
      const adapter = createInstaboxAdapter(fetchMock, {});
      const outcome = adapter
        .create(
          {
            ...runSpec,
            signal: controller.signal,
            trackPendingCleanup: (report) => reports.push(report),
          },
          creds,
        )
        .catch((error: unknown) => error);
      // Fake time must move for the create to reach its first poll, which
      // then stays in flight until the caller's abort ends it.
      await vi.advanceTimersByTimeAsync(1_000);
      await started;
      controller.abort();
      const error = (await outcome) as ProviderAdapterError;
      expect(error.status).toBe(499);
      // The recovery keeps polling the accepted operation within its
      // budget, learns nothing, and reports an unconfirmed create instead
      // of claiming it settled.
      await vi.advanceTimersByTimeAsync(61_000);
      await expect(reports[0]).resolves.toMatchObject({
        status: "incomplete",
      });
      expect(callsOf(fetchMock, "DELETE", "/v1/machines/m_late")).toHaveLength(
        0,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats an abort between the refused hardened create and the fallback create as making nothing", async () => {
    let templatesStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      templatesStarted = resolve;
    });
    const controller = new AbortController();
    const reports: Array<Promise<unknown>> = [];
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: (_url, init) => {
          const body = parseBody<Record<string, unknown>>(init);
          if (body.secrets !== undefined) {
            // The hardened create the older server refuses.
            return apiError(400, "unknown_field", "unknown field: secrets");
          }
          return Response.json(OP_SUCCEEDED);
        },
      },
      {
        method: "GET",
        path: "/v1/templates",
        reply: (_url, init) =>
          new Promise<Response>((_resolve, reject) => {
            templatesStarted();
            init.signal?.addEventListener(
              "abort",
              () => reject((init.signal as AbortSignal).reason as Error),
              { once: true },
            );
          }),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const outcome = adapter
      .create(
        {
          ...runSpec,
          signal: controller.signal,
          trackPendingCleanup: (report) => reports.push(report),
        },
        creds,
      )
      .catch((error: unknown) => error);
    await started;
    controller.abort();
    const error = (await outcome) as ProviderAdapterError;
    expect(error.status).toBe(499);
    // The hardened create was refused, so no machine can exist and the
    // recovery settles without a delete; the fallback create never ran.
    await expect(reports[0]).resolves.toMatchObject({
      status: "settled",
      found: 0,
      deleted: 0,
    });
    expect(callsOf(fetchMock, "POST", "/v1/machines")).toHaveLength(1);
    expect(
      fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE"),
    ).toHaveLength(0);
  });

  it("sends no create at all when the signal is already aborted", async () => {
    const fetchMock = routedFetch([...deleteRoutes()]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const controller = new AbortController();
    controller.abort();
    await expect(
      adapter.create({ ...runSpec, signal: controller.signal }, creds),
    ).rejects.toMatchObject({
      failureClass: "infra",
      status: 499,
    });
    await expect(
      adapter.createSessionSandbox!(
        { ...sessionSpec, signal: controller.signal },
        creds,
      ),
    ).rejects.toMatchObject({
      failureClass: "infra",
      status: 499,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe("InstaBox create outcome reconciliation", () => {
  /** A hanging reply the test ends on demand, after the caller aborted. */
  function hangingReply(onStart: () => void) {
    let answer!: (reply: Response) => void;
    let fail!: (error: Error) => void;
    const reply = (_url: URL, _init: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        onStart();
        answer = resolve;
        fail = reject;
      });
    return {
      reply,
      settle: (response: Response) => answer(response),
      reject: (error: Error) => fail(error),
    };
  }

  interface HangingCreatePostCase {
    /** The it.each title. */
    title: string;
    /** True when the caller aborts while the POST is still in flight. */
    abort: boolean;
    /** The status the caller's create rejects with. */
    status: number;
    /** Ends the create POST once the caller has been rejected. */
    endPost: (post: ReturnType<typeof hangingReply>) => void;
    /** The report the tracked cleanup must file. */
    report: Record<string, unknown>;
    /** The verdict the tracked follow-up must report. */
    followUp: "settled" | "unconfirmed";
  }

  const hangingCreatePostCases: HangingCreatePostCase[] = [
    {
      // The POST never answered, so a machine may exist: the recovery must
      // report an unconfirmed create, not a settled one.
      title:
        "does not settle an interrupted create whose POST then fails on the network",
      abort: true,
      status: 499,
      endPost: (post) => post.reject(new TypeError("fetch failed")),
      report: { status: "incomplete" },
      followUp: "unconfirmed",
    },
    {
      title:
        "does not settle an interrupted create whose POST then answers a 503",
      abort: true,
      status: 499,
      endPost: (post) =>
        post.settle(apiError(503, "service_unavailable", "upstream down")),
      report: { status: "incomplete" },
      followUp: "unconfirmed",
    },
    {
      // A 2xx the API cannot have meant as an accepted create leaves the
      // machine's fate unknown, because there is no operation to poll.
      title:
        "does not settle an interrupted create whose POST then answers a 2xx naming no operation",
      abort: true,
      status: 499,
      endPost: (post) => post.settle(Response.json({ ok: true })),
      report: { status: "incomplete" },
      followUp: "unconfirmed",
    },
    {
      // The API itself answered the POST with a definite refusal, so the
      // create provably made nothing.
      title: "settles an interrupted create whose POST was definitely refused",
      abort: true,
      status: 499,
      endPost: (post) => post.settle(apiError(401, "unauthorized", "bad key")),
      report: { status: "settled", found: 0, deleted: 0 },
      followUp: "settled",
    },
    {
      title:
        "reports an unconfirmed create when the POST fails without an abort",
      abort: false,
      status: 503,
      endPost: (post) =>
        post.settle(apiError(503, "service_unavailable", "upstream down")),
      report: { status: "incomplete" },
      followUp: "unconfirmed",
    },
  ];

  it.each(hangingCreatePostCases)(
    "$title",
    async ({ abort, status, endPost, report, followUp }) => {
      let postStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        postStarted = resolve;
      });
      const post = hangingReply(() => postStarted());
      const controller = new AbortController();
      const reports: Array<Promise<unknown>> = [];
      const followUps: Array<Promise<"settled" | "unconfirmed"> | undefined> =
        [];
      const fetchMock = routedFetch([
        { method: "POST", path: "/v1/machines", reply: post.reply },
      ]);
      const adapter = createInstaboxAdapter(fetchMock, {});
      const outcome = adapter
        .create(
          {
            ...runSpec,
            ...(abort ? { signal: controller.signal } : {}),
            trackPendingCleanup: (trackedReport, meta) => {
              reports.push(trackedReport);
              followUps.push(meta?.followUp);
            },
          },
          creds,
        )
        .catch((error: unknown) => error);
      await started;
      if (abort) {
        controller.abort();
        const error = (await outcome) as ProviderAdapterError;
        expect(error.status).toBe(status);
        // The POST ends only after the caller was told, the way an abort
        // during an in-flight create leaves it.
        endPost(post);
      } else {
        endPost(post);
        const error = (await outcome) as ProviderAdapterError;
        expect(error.status).toBe(status);
      }
      await expect(reports[0]).resolves.toMatchObject(report);
      await expect(followUps[0]).resolves.toBe(followUp);
      expect(
        fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE"),
      ).toHaveLength(0);
    },
  );

  it("does not settle a create whose fallback POST ends unknown after the hardened one was refused", async () => {
    let fallbackStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      fallbackStarted = resolve;
    });
    const fallback = hangingReply(() => fallbackStarted());
    const controller = new AbortController();
    const reports: Array<Promise<unknown>> = [];
    const followUps: Array<Promise<"settled" | "unconfirmed"> | undefined> = [];
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: (_url, init) => {
          const body = parseBody<Record<string, unknown>>(init);
          if (body.secrets !== undefined) {
            // The hardened create the older server refuses.
            return apiError(400, "unknown_field", "unknown field: secrets");
          }
          return fallback.reply(_url, init);
        },
      },
      {
        method: "GET",
        path: "/v1/templates",
        reply: () => Response.json({ templates: [{ id: "agent-browser" }] }),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const outcome = adapter
      .create(
        {
          ...runSpec,
          signal: controller.signal,
          trackPendingCleanup: (report, meta) => {
            reports.push(report);
            followUps.push(meta?.followUp);
          },
        },
        creds,
      )
      .catch((error: unknown) => error);
    await started;
    controller.abort();
    const error = (await outcome) as ProviderAdapterError;
    expect(error.status).toBe(499);
    // The fallback POST never answered, so the latest create POST's
    // outcome is unknown, whatever the hardened one was refused with.
    fallback.reject(new TypeError("fetch failed"));
    await expect(reports[0]).resolves.toMatchObject({
      status: "incomplete",
    });
    await expect(followUps[0]).resolves.toBe("unconfirmed");
    expect(
      fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE"),
    ).toHaveLength(0);
  });

  it("does not settle when the operation poll fails during the recovery", async () => {
    let createPolls = 0;
    let pollStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      pollStarted = resolve;
    });
    const controller = new AbortController();
    const reports: Array<Promise<unknown>> = [];
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () =>
          Response.json({
            id: "op_noid",
            machineId: undefined,
            state: "running",
          }),
      },
      {
        method: "GET",
        path: "/v1/operations/op_noid",
        reply: (_url, init) => {
          createPolls += 1;
          if (createPolls === 1) {
            return new Promise<Response>((_resolve, reject) => {
              pollStarted();
              init.signal?.addEventListener(
                "abort",
                () => reject((init.signal as AbortSignal).reason as Error),
                { once: true },
              );
            });
          }
          // The recovery's own poll fails with a coded API error: the
          // operation record said nothing, so nothing is proven.
          return apiError(503, "service_unavailable", "upstream down");
        },
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const outcome = adapter
      .create(
        {
          ...runSpec,
          signal: controller.signal,
          trackPendingCleanup: (report) => reports.push(report),
        },
        creds,
      )
      .catch((error: unknown) => error);
    await started;
    controller.abort();
    const error = (await outcome) as ProviderAdapterError;
    expect(error.status).toBe(499);
    await expect(reports[0]).resolves.toMatchObject({
      status: "incomplete",
    });
    expect(
      fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE"),
    ).toHaveLength(0);
  });

  it("settles with no delete when the operation record itself failed", async () => {
    let createPolls = 0;
    let pollStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      pollStarted = resolve;
    });
    const controller = new AbortController();
    const reports: Array<Promise<unknown>> = [];
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () =>
          Response.json({
            id: "op_noid",
            machineId: undefined,
            state: "running",
          }),
      },
      {
        method: "GET",
        path: "/v1/operations/op_noid",
        reply: (_url, init) => {
          createPolls += 1;
          if (createPolls === 1) {
            return new Promise<Response>((_resolve, reject) => {
              pollStarted();
              init.signal?.addEventListener(
                "abort",
                () => reject((init.signal as AbortSignal).reason as Error),
                { once: true },
              );
            });
          }
          // The operation's own record reports failure: the create it
          // belonged to provably made nothing.
          return Response.json({
            id: "op_noid",
            machineId: undefined,
            state: "failed",
            error: { code: "operation_failed", message: "worker died" },
          });
        },
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const outcome = adapter
      .create(
        {
          ...runSpec,
          signal: controller.signal,
          trackPendingCleanup: (report) => reports.push(report),
        },
        creds,
      )
      .catch((error: unknown) => error);
    await started;
    controller.abort();
    const error = (await outcome) as ProviderAdapterError;
    expect(error.status).toBe(499);
    await expect(reports[0]).resolves.toMatchObject({
      status: "settled",
      found: 0,
      deleted: 0,
    });
    expect(
      fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE"),
    ).toHaveLength(0);
  });

  it("deletes the machine a null id hid until a later poll named it", async () => {
    let createPolls = 0;
    let pollStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      pollStarted = resolve;
    });
    const controller = new AbortController();
    const reports: Array<Promise<unknown>> = [];
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () =>
          Response.json({
            id: "op_noid",
            machineId: null,
            state: "running",
          }),
      },
      {
        method: "GET",
        path: "/v1/operations/op_noid",
        reply: (_url, init) => {
          createPolls += 1;
          if (createPolls === 1) {
            return new Promise<Response>((_resolve, reject) => {
              pollStarted();
              init.signal?.addEventListener(
                "abort",
                () => reject((init.signal as AbortSignal).reason as Error),
                { once: true },
              );
            });
          }
          return Response.json({
            id: "op_noid",
            machineId: "m_real",
            state: "succeeded",
          });
        },
      },
      ...deleteRoutes("m_real"),
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const outcome = adapter
      .create(
        {
          ...runSpec,
          signal: controller.signal,
          trackPendingCleanup: (report) => reports.push(report),
        },
        creds,
      )
      .catch((error: unknown) => error);
    await started;
    controller.abort();
    const error = (await outcome) as ProviderAdapterError;
    expect(error.status).toBe(499);
    // A null id is not a machine id: only the id a later poll names is
    // deleted, and no request ever names the null one.
    await expect(reports[0]).resolves.toMatchObject({
      status: "settled",
      found: 1,
      deleted: 1,
    });
    expect(callsOf(fetchMock, "DELETE", "/v1/machines/m_real")).toHaveLength(1);
    expect(callsOf(fetchMock, "DELETE", "/v1/machines/null")).toHaveLength(0);
  });

  it("does not settle when the operation succeeds but names no machine", async () => {
    let createPolls = 0;
    let pollStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      pollStarted = resolve;
    });
    const controller = new AbortController();
    const reports: Array<Promise<unknown>> = [];
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () =>
          Response.json({
            id: "op_noid",
            machineId: null,
            state: "running",
          }),
      },
      {
        method: "GET",
        path: "/v1/operations/op_noid",
        reply: (_url, init) => {
          createPolls += 1;
          if (createPolls === 1) {
            return new Promise<Response>((_resolve, reject) => {
              pollStarted();
              init.signal?.addEventListener(
                "abort",
                () => reject((init.signal as AbortSignal).reason as Error),
                { once: true },
              );
            });
          }
          return Response.json({
            id: "op_noid",
            machineId: null,
            state: "succeeded",
          });
        },
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const outcome = adapter
      .create(
        {
          ...runSpec,
          signal: controller.signal,
          trackPendingCleanup: (report) => reports.push(report),
        },
        creds,
      )
      .catch((error: unknown) => error);
    await started;
    controller.abort();
    const error = (await outcome) as ProviderAdapterError;
    expect(error.status).toBe(499);
    // The operation succeeded without naming a machine, so what it made
    // is unknown, not nothing: no machine was ever counted as found.
    await expect(reports[0]).resolves.toMatchObject({
      status: "incomplete",
      found: 0,
      deleted: 0,
    });
    expect(
      fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE"),
    ).toHaveLength(0);
  });

  it("recovers an accepted unnamed create in the background when its poll fails without an abort", async () => {
    let polls = 0;
    const reports: Array<Promise<unknown>> = [];
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () =>
          Response.json({
            id: "op_noid",
            machineId: undefined,
            state: "running",
          }),
      },
      {
        method: "GET",
        path: "/v1/operations/op_noid",
        reply: () => {
          polls += 1;
          if (polls === 1) {
            return apiError(503, "service_unavailable", "upstream down");
          }
          return Response.json({
            id: "op_noid",
            machineId: "m_late",
            state: "succeeded",
          });
        },
      },
      ...deleteRoutes("m_late"),
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const outcome = adapter
      .create(
        {
          ...runSpec,
          trackPendingCleanup: (report) => reports.push(report),
        },
        creds,
      )
      .catch((error: unknown) => error);
    // The caller still gets the original poll error, and the background
    // recovery learns the machine that error hid and deletes it.
    const error = (await outcome) as ProviderAdapterError;
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error.status).toBe(503);
    await expect(reports[0]).resolves.toMatchObject({
      status: "settled",
      found: 1,
      deleted: 1,
    });
    expect(callsOf(fetchMock, "DELETE", "/v1/machines/m_late")).toHaveLength(1);
  });

  it("retries through the follow-up when the delete of a machine only a recovery poll named fails", async () => {
    let polls = 0;
    let deleteCalls = 0;
    const reports: Array<Promise<unknown>> = [];
    const followUps: Array<Promise<"settled" | "unconfirmed"> | undefined> = [];
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () =>
          Response.json({
            id: "op_noid",
            machineId: undefined,
            state: "running",
          }),
      },
      {
        method: "GET",
        path: "/v1/operations/op_noid",
        reply: () => {
          polls += 1;
          if (polls === 1) {
            return apiError(503, "service_unavailable", "upstream down");
          }
          return Response.json({
            id: "op_noid",
            machineId: "m_late",
            state: "succeeded",
          });
        },
      },
      {
        method: "DELETE",
        path: "/v1/machines/m_late",
        reply: () => {
          deleteCalls += 1;
          if (deleteCalls === 1) {
            // The recovery's own delete fails; only the follow-up's fresh
            // attempt can settle it.
            return apiError(500, "internal_error", "delete failed");
          }
          return Response.json({
            id: "op_delete",
            machineId: "m_late",
            state: "succeeded",
          });
        },
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const outcome = adapter
      .create(
        {
          ...runSpec,
          trackPendingCleanup: (report, meta) => {
            reports.push(report);
            followUps.push(meta?.followUp);
          },
        },
        creds,
      )
      .catch((error: unknown) => error);
    const error = (await outcome) as ProviderAdapterError;
    expect(error.status).toBe(503);
    // The recovery learned the machine and its delete failed, so the
    // report is incomplete.
    await expect(reports[0]).resolves.toMatchObject({
      status: "incomplete",
      found: 1,
      deleted: 0,
    });
    // The follow-up knows the machine and makes the promised fresh
    // attempt, which succeeds.
    await expect(followUps[0]).resolves.toBe("settled");
    expect(callsOf(fetchMock, "DELETE", "/v1/machines/m_late")).toHaveLength(2);
  });

  it("returns the create error without waiting for an unnamed machine's recovery", async () => {
    let polls = 0;
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () =>
          Response.json({
            id: "op_noid",
            machineId: undefined,
            state: "running",
          }),
      },
      {
        method: "GET",
        path: "/v1/operations/op_noid",
        reply: () => {
          polls += 1;
          if (polls === 1) {
            return apiError(503, "service_unavailable", "upstream down");
          }
          // The recovery's poll never answers, so an awaited recovery
          // would hold the caller for its whole budget.
          return new Promise<Response>(() => {});
        },
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const error = (await adapter
      .create(runSpec, creds)
      .catch((caught: unknown) => caught)) as ProviderAdapterError;
    expect(error.status).toBe(503);
    expect(
      fetchMock.mock.calls.filter(([, init]) => init?.method === "DELETE"),
    ).toHaveLength(0);
  });
});

describe("InstaBox delete conflicts with an active operation", () => {
  it("waits out the create operation an abort during the POST leaves booting", async () => {
    vi.useFakeTimers();
    try {
      let releaseCreate!: (op: unknown) => void;
      let createStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        createStarted = resolve;
      });
      let opPolls = 0;
      let opSettled = false;
      const fetchMock = routedFetch([
        {
          method: "POST",
          path: "/v1/machines",
          reply: () =>
            new Promise<Response>((resolve) => {
              releaseCreate = (op) => resolve(Response.json(op));
              createStarted();
            }),
        },
        {
          method: "GET",
          path: "/v1/operations/op_boot",
          reply: () => {
            opPolls += 1;
            if (opPolls >= 2) opSettled = true;
            return Response.json({
              ...OP_SUCCEEDED,
              id: "op_boot",
              machineId: "m_boot",
              state: opSettled ? "succeeded" : "running",
            });
          },
        },
        ...deleteRoutes("m_boot", {
          refuseWhile: () => !opSettled,
        }),
      ]);
      const adapter = createInstaboxAdapter(fetchMock, {});
      const controller = new AbortController();
      const reports: Array<Promise<unknown>> = [];
      const outcome = adapter
        .create(
          {
            ...runSpec,
            signal: controller.signal,
            trackPendingCleanup: (report) => reports.push(report),
          },
          creds,
        )
        .catch((error: unknown) => error);
      await started;
      controller.abort();
      const error = (await outcome) as ProviderAdapterError;
      expect(error.status).toBe(499);
      // The caller was told at once, before the operation settled at all.
      expect(opPolls).toBe(0);
      expect(callsOf(fetchMock, "DELETE", "/v1/machines/m_boot")).toHaveLength(
        0,
      );
      // The POST answers late with an operation still running, the exact
      // state the live API refuses a delete for.
      releaseCreate({
        ...OP_SUCCEEDED,
        id: "op_boot",
        machineId: "m_boot",
        state: "running",
      });
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(reports[0]).resolves.toMatchObject({
        status: "settled",
        found: 1,
        deleted: 1,
      });
      // The delete was refused, waited the operation out, and deleted again.
      expect(callsOf(fetchMock, "DELETE", "/v1/machines/m_boot")).toHaveLength(
        2,
      );
      expect(
        callsOf(fetchMock, "GET", "/v1/operations/op_boot").length,
      ).toBeGreaterThanOrEqual(2);
      const [, deleteInit] = callsOf(
        fetchMock,
        "DELETE",
        "/v1/machines/m_boot",
      )[0];
      expect((deleteInit.signal as AbortSignal).aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("waits out the create operation an abort during an operation poll leaves booting", async () => {
    vi.useFakeTimers();
    try {
      let pollStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        pollStarted = resolve;
      });
      let opPolls = 0;
      let opSettled = false;
      const fetchMock = routedFetch([
        {
          method: "POST",
          path: "/v1/machines",
          reply: () =>
            Response.json({
              ...OP_SUCCEEDED,
              id: "op_boot",
              machineId: "m_boot",
              state: "running",
            }),
        },
        {
          method: "GET",
          path: "/v1/operations/op_boot",
          reply: (_url, init) => {
            opPolls += 1;
            if (opPolls === 1) {
              // The create's own poll stays in flight until the abort.
              return new Promise<Response>((_resolve, reject) => {
                pollStarted();
                init.signal?.addEventListener(
                  "abort",
                  () => reject((init.signal as AbortSignal).reason as Error),
                  { once: true },
                );
              });
            }
            if (opPolls >= 3) opSettled = true;
            return Response.json({
              ...OP_SUCCEEDED,
              id: "op_boot",
              machineId: "m_boot",
              state: opSettled ? "succeeded" : "running",
            });
          },
        },
        ...deleteRoutes("m_boot", {
          refuseWhile: () => !opSettled,
        }),
      ]);
      const adapter = createInstaboxAdapter(fetchMock, {});
      const controller = new AbortController();
      const reports: Array<Promise<unknown>> = [];
      const outcome = adapter
        .create(
          {
            ...runSpec,
            signal: controller.signal,
            trackPendingCleanup: (report) => reports.push(report),
          },
          creds,
        )
        .catch((error: unknown) => error);
      // The create's first operation poll goes in flight only after
      // the wait's own sleep, so the clock must reach it.
      await vi.advanceTimersByTimeAsync(300);
      await started;
      controller.abort();
      const error = (await outcome) as ProviderAdapterError;
      expect(error.status).toBe(499);
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(reports[0]).resolves.toMatchObject({
        status: "settled",
        found: 1,
        deleted: 1,
      });
      expect(callsOf(fetchMock, "DELETE", "/v1/machines/m_boot")).toHaveLength(
        2,
      );
      // Every delete attempt carries a fresh Idempotency-Key: the API stores
      // its answer for a repeated key, so a retry that reused the first key
      // would replay the stored 409 instead of deleting.
      const deletes = callsOf(fetchMock, "DELETE", "/v1/machines/m_boot");
      const firstKey = requestHeaders(deletes[0][1]).get("Idempotency-Key");
      const secondKey = requestHeaders(deletes[1][1]).get("Idempotency-Key");
      expect(firstKey).toMatch(/^[0-9a-f-]{36}$/);
      expect(secondKey).toMatch(/^[0-9a-f-]{36}$/);
      expect(secondKey).not.toBe(firstKey);
    } finally {
      vi.useRealTimers();
    }
  });

  it("deletes the machine whose boot outlived createTimeoutMs, once its operation settles", async () => {
    vi.useFakeTimers();
    try {
      let opPolls = 0;
      let opSettled = false;
      const fetchMock = routedFetch([
        {
          method: "POST",
          path: "/v1/machines",
          reply: () =>
            Response.json({
              ...OP_SUCCEEDED,
              id: "op_boot",
              machineId: "m_boot",
              state: "running",
            }),
        },
        {
          method: "GET",
          path: "/v1/operations/op_boot",
          reply: () => {
            opPolls += 1;
            if (opPolls >= 2) opSettled = true;
            return Response.json({
              ...OP_SUCCEEDED,
              id: "op_boot",
              machineId: "m_boot",
              state: opSettled ? "succeeded" : "running",
            });
          },
        },
        ...deleteRoutes("m_boot", {
          refuseWhile: () => !opSettled,
        }),
      ]);
      const adapter = createInstaboxAdapter(fetchMock, {});
      const reports: Array<Promise<unknown>> = [];
      const outcome = adapter
        .create(
          {
            ...runSpec,
            createTimeoutMs: 100,
            trackPendingCleanup: (report) => reports.push(report),
          },
          creds,
        )
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(100);
      const error = (await outcome) as ProviderAdapterError;
      expect(error.status).toBe(504);
      expect(error.message).toContain("exceeded 100ms");
      // The recovery deletes a machine whose boot never finished: the API
      // refuses while the operation runs, so the delete waits it out.
      await vi.advanceTimersByTimeAsync(2_000);
      await expect(reports[0]).resolves.toMatchObject({
        status: "settled",
        found: 1,
        deleted: 1,
      });
      expect(callsOf(fetchMock, "DELETE", "/v1/machines/m_boot")).toHaveLength(
        2,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("resolves killByRef after waiting out the machine's active operation", async () => {
    vi.useFakeTimers();
    try {
      let opPolls = 0;
      let opSettled = false;
      const fetchMock = routedFetch([
        {
          method: "GET",
          path: "/v1/machines/m_boot",
          reply: () =>
            Response.json({ id: "m_boot", operationId: "op_active" }),
        },
        {
          method: "GET",
          path: "/v1/operations/op_active",
          reply: () => {
            opPolls += 1;
            if (opPolls >= 2) opSettled = true;
            return Response.json({
              ...OP_SUCCEEDED,
              id: "op_active",
              machineId: "m_boot",
              state: opSettled ? "succeeded" : "running",
            });
          },
        },
        ...deleteRoutes("m_boot", {
          refuseWhile: () => !opSettled,
        }),
      ]);
      const adapter = createInstaboxAdapter(fetchMock, {});
      const deleted = adapter.killByRef("m_boot", creds);
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(deleted).resolves.toBeUndefined();
      expect(callsOf(fetchMock, "DELETE", "/v1/machines/m_boot")).toHaveLength(
        2,
      );
      expect(callsOf(fetchMock, "GET", "/v1/machines/m_boot")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends a hung operation poll at the bound instead of its own request deadline", async () => {
    vi.useFakeTimers();
    try {
      let pollStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        pollStarted = resolve;
      });
      const controller = new AbortController();
      const reports: Array<Promise<unknown>> = [];
      // The conflict wait's poll backoff reaches the twenty-first poll
      // around 26 s into the 30 s bound, so a poll that hangs from there
      // would run about 26 s past the bound on its own 30 s request
      // deadline.
      const HANG_FROM_POLL = 21;
      let opPolls = 0;
      const fetchMock = routedFetch([
        {
          method: "POST",
          path: "/v1/machines",
          reply: () =>
            Response.json({
              ...OP_SUCCEEDED,
              id: "op_boot",
              machineId: "m_boot",
              state: "running",
            }),
        },
        {
          method: "GET",
          path: "/v1/operations/op_boot",
          reply: (_url, init) => {
            opPolls += 1;
            if (opPolls === 1) {
              // The create's own poll stays in flight until the abort.
              return new Promise<Response>((_resolve, reject) => {
                pollStarted();
                init.signal?.addEventListener(
                  "abort",
                  () => reject((init.signal as AbortSignal).reason as Error),
                  { once: true },
                );
              });
            }
            if (opPolls >= HANG_FROM_POLL) {
              // A poll that never answers: its request deadline is the only
              // thing that can end it, so the bound must be what that
              // deadline is.
              return new Promise<Response>((_resolve, reject) => {
                init.signal?.addEventListener(
                  "abort",
                  () => reject((init.signal as AbortSignal).reason as Error),
                  { once: true },
                );
              });
            }
            return Response.json({
              ...OP_SUCCEEDED,
              id: "op_boot",
              machineId: "m_boot",
              state: "running",
            });
          },
        },
        {
          method: "GET",
          path: "/v1/machines/m_boot",
          reply: () => Response.json({ id: "m_boot", operationId: "op_boot" }),
        },
        {
          method: "DELETE",
          path: "/v1/machines/m_boot",
          reply: () =>
            apiError(409, "conflict", "machine has an active create operation"),
        },
      ]);
      const adapter = createInstaboxAdapter(fetchMock, {});
      const outcome = adapter
        .create(
          {
            ...runSpec,
            signal: controller.signal,
            trackPendingCleanup: (report) => reports.push(report),
          },
          creds,
        )
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(300);
      await started;
      controller.abort();
      const error = (await outcome) as ProviderAdapterError;
      expect(error.status).toBe(499);
      // The bound passes with the hung poll clamped to it: the report
      // settles by then, instead of waiting the poll's own 30 s request
      // deadline, which ends about 27 s past the bound.
      await vi.advanceTimersByTimeAsync(31_000);
      let settledFlag = false;
      void reports[0].then(() => {
        settledFlag = true;
      });
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      const settledByTheBound = settledFlag;
      expect(settledByTheBound).toBe(true);
      const report = (await reports[0]) as {
        status: string;
        found: number;
        deleted: number;
        failures: Array<{ phase: string; error: string }>;
      };
      expect(report).toMatchObject({
        status: "incomplete",
        found: 1,
        deleted: 0,
      });
      // The bound ends in the API's own refusal, never a timeout error.
      expect(report.failures[0].phase).toBe("delete");
      expect(report.failures[0].error).toContain(
        "machine has an active create operation",
      );
      expect(opPolls).toBeGreaterThanOrEqual(HANG_FROM_POLL);
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends the conflict bound at its deadline when the machine read spends most of it", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = routedFetch([
        {
          method: "DELETE",
          path: "/v1/machines/m_boot",
          reply: () =>
            apiError(409, "conflict", "machine has an active create operation"),
        },
        {
          method: "GET",
          path: "/v1/machines/m_boot",
          reply: () =>
            new Promise<Response>((resolve) => {
              setTimeout(
                () =>
                  resolve(
                    Response.json({ id: "m_boot", operationId: "op_boot" }),
                  ),
                20_000,
              );
            }),
        },
        {
          method: "GET",
          path: "/v1/operations/op_boot",
          reply: (_url, init) =>
            new Promise<Response>((_resolve, reject) => {
              init.signal?.addEventListener(
                "abort",
                () => reject((init.signal as AbortSignal).reason as Error),
                { once: true },
              );
            }),
        },
      ]);
      const adapter = createInstaboxAdapter(fetchMock, {});
      const outcome = adapter
        .killByRef("m_boot", creds)
        .catch((error: unknown) => error);
      // The refusal lands at once and the machine read spends 20 s of the
      // 30 s bound, so the operation read is cut at the deadline, not
      // given the bound's whole span again.
      await vi.advanceTimersByTimeAsync(30_500);
      let settled = false;
      void outcome.then(() => {
        settled = true;
      });
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      expect(settled).toBe(true);
      const failure = (await outcome) as ProviderAdapterError;
      expect(failure).toMatchObject({ status: 409 });
      expect(failure.message).toContain(
        "machine has an active create operation",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("ends the conflict bound at its deadline when the reads before the operation wait are slow", async () => {
    vi.useFakeTimers();
    try {
      // A reply that takes `ms` and ends at once when the request is
      // aborted, the way a real fetch does.
      const delayed = (
        response: Response,
        ms: number,
        init?: RequestInit,
      ): Promise<Response> =>
        new Promise<Response>((resolve, reject) => {
          const timer = setTimeout(() => resolve(response), ms);
          init?.signal?.addEventListener(
            "abort",
            () => {
              clearTimeout(timer);
              reject((init.signal as AbortSignal).reason as Error);
            },
            { once: true },
          );
        });
      const fetchMock = routedFetch([
        {
          method: "DELETE",
          path: "/v1/machines/m_boot",
          reply: () =>
            apiError(409, "conflict", "machine has an active create operation"),
        },
        {
          method: "GET",
          path: "/v1/machines/m_boot",
          reply: (_url, init) =>
            delayed(
              Response.json({ id: "m_boot", operationId: "op_boot" }),
              12_000,
              init,
            ),
        },
        {
          method: "GET",
          path: "/v1/operations/op_boot",
          reply: (_url, init) =>
            delayed(
              Response.json({
                ...OP_SUCCEEDED,
                id: "op_boot",
                machineId: "m_boot",
                state: "running",
              }),
              12_000,
              init,
            ),
        },
      ]);
      const adapter = createInstaboxAdapter(fetchMock, {});
      const outcome = adapter
        .killByRef("m_boot", creds)
        .catch((error: unknown) => error);
      // The machine read and the operation read each spend 12 s of the
      // 30 s bound, and the wait after them must live on what is left, so
      // the whole wait ends at the deadline, not 30 s after the reads.
      await vi.advanceTimersByTimeAsync(30_500);
      let settled = false;
      void outcome.then(() => {
        settled = true;
      });
      for (let i = 0; i < 10; i += 1) await Promise.resolve();
      expect(settled).toBe(true);
      const failure = (await outcome) as ProviderAdapterError;
      expect(failure).toMatchObject({ status: 409 });
      expect(failure.message).toContain(
        "machine has an active create operation",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("stays bounded and unconfirmed when the refusal never clears", async () => {
    vi.useFakeTimers();
    try {
      let pollStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        pollStarted = resolve;
      });
      const controller = new AbortController();
      const reports: Array<Promise<unknown>> = [];
      const followUps: Array<Promise<"settled" | "unconfirmed"> | undefined> =
        [];
      const finalReports: Array<Promise<unknown> | undefined> = [];
      let opPolls = 0;
      const fetchMock = routedFetch([
        {
          method: "POST",
          path: "/v1/machines",
          reply: () =>
            Response.json({
              ...OP_SUCCEEDED,
              id: "op_stuck",
              machineId: "m_stuck",
              state: "running",
            }),
        },
        {
          method: "GET",
          path: "/v1/machines/m_stuck",
          reply: () =>
            Response.json({ id: "m_stuck", operationId: "op_stuck" }),
        },
        {
          method: "GET",
          path: "/v1/operations/op_stuck",
          reply: (_url, init) => {
            opPolls += 1;
            if (opPolls === 1) {
              // The create's own poll stays in flight until the abort.
              return new Promise<Response>((_resolve, reject) => {
                pollStarted();
                init.signal?.addEventListener(
                  "abort",
                  () => reject((init.signal as AbortSignal).reason as Error),
                  { once: true },
                );
              });
            }
            // The operation never settles, so the delete's bound is the
            // only thing that ends the wait.
            return Response.json({
              ...OP_SUCCEEDED,
              id: "op_stuck",
              machineId: "m_stuck",
              state: "running",
            });
          },
        },
        {
          method: "DELETE",
          path: "/v1/machines/m_stuck",
          reply: () =>
            apiError(409, "conflict", "machine has an active create operation"),
        },
      ]);
      const adapter = createInstaboxAdapter(fetchMock, {});
      const outcome = adapter
        .create(
          {
            ...runSpec,
            signal: controller.signal,
            trackPendingCleanup: (report, meta) => {
              reports.push(report);
              followUps.push(meta?.followUp);
              finalReports.push(meta?.finalReport);
            },
          },
          creds,
        )
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(300);
      await started;
      controller.abort();
      const error = (await outcome) as ProviderAdapterError;
      expect(error.status).toBe(499);
      await vi.advanceTimersByTimeAsync(70_000);
      const report = (await reports[0]) as {
        status: string;
        found: number;
        deleted: number;
        failures: Array<{ phase: string; error: string }>;
      };
      expect(report).toMatchObject({
        status: "incomplete",
        found: 1,
        deleted: 0,
      });
      // The bound ends in the API's own refusal, never a timeout error.
      expect(report.failures[0].phase).toBe("delete");
      expect(report.failures[0].error).toContain(
        "machine has an active create operation",
      );
      await expect(followUps[0]).resolves.toBe("unconfirmed");
      // The final report keeps the reference the follow-up could not
      // delete, so a durable retry can still target it.
      const final = (await finalReports[0]) as {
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
        target: "m_stuck",
      });
      // The recovery and its follow-up each made their own attempts.
      expect(
        callsOf(fetchMock, "DELETE", "/v1/machines/m_stuck").length,
      ).toBeGreaterThanOrEqual(2);
      expect(
        callsOf(fetchMock, "GET", "/v1/operations/op_stuck").length,
      ).toBeGreaterThan(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles once the machine is gone after a refused delete", async () => {
    vi.useFakeTimers();
    try {
      let pollStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        pollStarted = resolve;
      });
      let deleteCalls = 0;
      let opPolls = 0;
      const fetchMock = routedFetch([
        {
          method: "POST",
          path: "/v1/machines",
          reply: () =>
            Response.json({
              ...OP_SUCCEEDED,
              id: "op_boot",
              machineId: "m_boot",
              state: "running",
            }),
        },
        {
          method: "GET",
          path: "/v1/operations/op_boot",
          reply: (_url, init) => {
            opPolls += 1;
            if (opPolls === 1) {
              // The create's own poll stays in flight until the abort.
              return new Promise<Response>((_resolve, reject) => {
                pollStarted();
                init.signal?.addEventListener(
                  "abort",
                  () => reject((init.signal as AbortSignal).reason as Error),
                  { once: true },
                );
              });
            }
            return Response.json({
              ...OP_SUCCEEDED,
              id: "op_boot",
              machineId: "m_boot",
              state: "succeeded",
            });
          },
        },
        {
          method: "DELETE",
          path: "/v1/machines/m_boot",
          reply: () => {
            deleteCalls += 1;
            if (deleteCalls === 1) {
              return apiError(
                409,
                "conflict",
                "machine has an active create operation",
              );
            }
            // The machine vanished while the delete waited it out.
            return apiError(404, "not_found", "machine not found");
          },
        },
      ]);
      const adapter = createInstaboxAdapter(fetchMock, {});
      const controller = new AbortController();
      const reports: Array<Promise<unknown>> = [];
      const outcome = adapter
        .create(
          {
            ...runSpec,
            signal: controller.signal,
            trackPendingCleanup: (report) => reports.push(report),
          },
          creds,
        )
        .catch((error: unknown) => error);
      // The create's first operation poll goes in flight only after
      // the wait's own sleep, so the clock must reach it.
      await vi.advanceTimersByTimeAsync(300);
      await started;
      controller.abort();
      const error = (await outcome) as ProviderAdapterError;
      expect(error.status).toBe(499);
      await vi.advanceTimersByTimeAsync(3_000);
      await expect(reports[0]).resolves.toMatchObject({
        status: "settled",
        found: 1,
        deleted: 1,
      });
      expect(callsOf(fetchMock, "DELETE", "/v1/machines/m_boot")).toHaveLength(
        2,
      );
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("InstaBox killByRef and usage", () => {
  it("waits for the delete operation and resolves once it succeeds", async () => {
    let polls = 0;
    const fetchMock = routedFetch([
      {
        method: "DELETE",
        path: "/v1/machines/m_gone",
        reply: () =>
          Response.json({
            ...OP_SUCCEEDED,
            machineId: "m_gone",
            state: "queued",
          }),
      },
      {
        method: "GET",
        path: "/v1/operations/op_1",
        reply: () => {
          polls += 1;
          return Response.json({
            ...OP_SUCCEEDED,
            machineId: "m_gone",
            state: polls < 2 ? "queued" : "succeeded",
          });
        },
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});

    await expect(adapter.killByRef("m_gone", creds)).resolves.toBeUndefined();
    expect(polls).toBe(2);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("treats a 404 as an idempotent success", async () => {
    const fetchMock = routedFetch([
      {
        method: "DELETE",
        path: "/v1/machines/m_absent",
        reply: () => apiError(404, "not_found", "no machine m_absent"),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});

    await expect(adapter.killByRef("m_absent", creds)).resolves.toBeUndefined();
  });

  it("reports other delete failures as infra", async () => {
    const fetchMock = routedFetch([
      {
        method: "DELETE",
        path: "/v1/machines/m_flaky",
        reply: () => apiError(503, "service_unavailable", "upstream error"),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});

    await expect(adapter.killByRef("m_flaky", creds)).rejects.toMatchObject({
      failureClass: "infra",
      status: 503,
    });
  });

  it("settles the per-machine usage with exact pricing", async () => {
    const fetchMock = routedFetch([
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
            diskGiBSeconds: 0,
          }),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});

    const usage = await adapter.getUsageByRef!("m_1", creds);
    expect(usage).toMatchObject({
      costUsd: 0.017,
      exact: true,
      vcpuSeconds: 7200,
      memGiBSeconds: 14400,
      runningSeconds: 1800,
      currency: "usd",
    });
  });

  it("resolves usage with null for a machine the account can no longer see", async () => {
    const fetchMock = routedFetch([
      {
        method: "GET",
        path: "/v1/machines/m_1/usage",
        reply: () => apiError(404, "not_found", "machine gone"),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    await expect(adapter.getUsageByRef!("m_1", creds)).resolves.toBeNull();
  });

  it("prices the verified 4 vCPU / 8 GiB rate", () => {
    expect(
      computeInstaboxUsageUsd({
        runningSeconds: 3600,
        vcpuSeconds: 14400,
        memGiBSeconds: 28800,
      }),
    ).toBe(0.034);
  });
});

describe("InstaBox Session adapter", () => {
  function sessionRoutes(
    execReply: () => Response = () => execResult(),
    extra: Route[] = [],
  ): Route[] {
    return [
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
        reply: execReply,
      },
      ...extra,
    ];
  }

  it("creates a session machine and renews its activity lease", async () => {
    const fetchMock = routedFetch(sessionRoutes());
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    expect(handle.nativeId).toBe("m_1");
    const [leaseUrl, leaseInit] = callsOf(
      fetchMock,
      "PUT",
      "/v1/machines/m_1/activity-leases/kubik-session",
    )[0];
    expect(leaseUrl.origin).toBe(API_URL);
    expect(parseBody(leaseInit)).toEqual({ ttlSeconds: 3600 });

    const createBody = parseBody<Record<string, unknown>>(
      callsOf(fetchMock, "POST", "/v1/machines")[0][1],
    );
    expect(createBody).toMatchObject({
      metadata: { "kubik-session": "sess_rest_1", "kubik-attempt": "1" },
      deleteAfterSeconds: 14520,
    });

    const renewed = await handle.renewTtl(1800);
    expect(renewed.providerRenewed).toBe(true);
    expect(renewed.note).toBe("InstaBox activity lease renewed");
    const leaseBodies = callsOf(
      fetchMock,
      "PUT",
      "/v1/machines/m_1/activity-leases/kubik-session",
    ).map(([, init]) => parseBody<{ ttlSeconds: number }>(init));
    expect(leaseBodies.at(-1)).toEqual({ ttlSeconds: 1800 });
  });

  it("reports a lease renewal the server does not support as not renewed", async () => {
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
        reply: () => new Response(null, { status: 405 }),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    const renewed = await handle.renewTtl(1800);
    expect(renewed.providerRenewed).toBe(false);
    expect(renewed.note).toBe(
      "InstaBox activity-lease endpoint unsupported; Convex TTL enforced",
    );
  });

  it("runs a foreground Session command with a working directory", async () => {
    const fetchMock = routedFetch(sessionRoutes());
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    const res = await handle.exec("ls", { timeoutSeconds: 20, cwd: "/tmp" });
    expect(res.exitCode).toBe(0);

    const [, execInit] = callsOf(fetchMock, "POST", "/v1/machines/m_1/exec").at(
      -1,
    )!;
    expect(parseBody(execInit)).toEqual({
      cmd: "ls",
      cwd: "/tmp",
      timeoutSeconds: 20,
    });
  });

  it("starts, polls and kills a detached command through the guest job protocol", async () => {
    const fetchMock = routedFetch(
      sessionRoutes(() => execResult({ stdout: "4242" })),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    const detached = await handle.startDetached("echo detached", {
      cwd: "/tmp",
    });
    expect(detached.pid).toBe(4242);
    expect(detached.remoteCommandRef).toMatch(/^[a-z0-9]{8}:4242$/);

    const [, startInit] = callsOf(
      fetchMock,
      "POST",
      "/v1/machines/m_1/exec",
    )[0];
    const startBody = parseBody<{
      cmd: string;
      cwd?: string;
      stdin: string;
      historyCommand: string;
      timeoutSeconds?: number;
    }>(startInit);
    expect(startBody.cwd).toBe("/tmp");
    expect(startBody.stdin).toBe("echo detached");
    expect(startBody.historyCommand).toBe("background: echo detached");
    expect(startBody.timeoutSeconds).toBeUndefined();
    expect(startBody.cmd).toContain("$HOME/.instabox/jobs");
    expect(startBody.cmd).toContain("d=$J/");
    expect(startBody.cmd).toContain('setsid -f bash -c "$W" instabox-job');
    expect(startBody.cmd).toContain('cat > "$d/cmd"');
    expect(startBody.cmd).toContain('cat -- "$d/pid"');

    const jobId = detached.remoteCommandRef.split(":")[0];
    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(requestUrl(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "POST" && url.pathname === "/v1/machines/m_1/exec") {
        return execResult({ stdout: `STATUS exited 0\nOUT 0 ` });
      }
      return apiError(
        404,
        "not_found",
        `route not found: ${method} ${url.pathname}`,
      );
    });
    const poll = await handle.pollDetached(detached.remoteCommandRef, {
      stdoutOffset: 0,
      stderrOffset: 0,
      maxBytes: 4096,
    });
    expect(poll).toMatchObject({
      status: "exited",
      exitCode: 0,
      nextStdoutOffset: 0,
    });
    const [, pollInit] = callsOf(fetchMock, "POST", "/v1/machines/m_1/exec")[1];
    const pollBody = parseBody<{ cmd: string; timeoutSeconds: number }>(
      pollInit,
    );
    expect(pollBody.timeoutSeconds).toBe(15);
    expect(pollBody.cmd).toContain(`jobs/${jobId}`);
    expect(pollBody.cmd).toContain("STATUS $st");
    expect(pollBody.cmd).toContain("OUT $sz $b64");

    await handle.killDetached(detached.remoteCommandRef);
    const [, killInit] = callsOf(fetchMock, "POST", "/v1/machines/m_1/exec")[2];
    expect(parseBody<{ cmd: string }>(killInit).cmd).toBe(
      "kill -s TERM -- -4242 2>/dev/null || true",
    );
  });

  it("surfaces background_unsupported when the job preflight refuses the sandbox", async () => {
    const fetchMock = routedFetch(
      sessionRoutes(() =>
        execResult({
          exitCode: 97,
          stderr: "instabox-job-unsupported: bash\n",
        }),
      ),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    const error = await handle.startDetached("long job").then(
      () => {
        throw new Error("Expected the start to fail");
      },
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({
      failureClass: "setup",
      status: 400,
    });
    expect(`${(error as Error).message}`).toBe(
      "background commands need tools this sandbox lacks: bash. Run the command without a background job, or use an image with bash, util-linux and GNU coreutils",
    );
  });

  it("reports a lost job when the poll command cannot find it", async () => {
    const fetchMock = routedFetch(
      sessionRoutes(() =>
        execResult({ stdout: "STATUS missing\nOUT 0 ", exitCode: 0 }),
      ),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    const poll = await handle.pollDetached("jobid99:4242", {
      stdoutOffset: 12,
      stderrOffset: 0,
      maxBytes: 4096,
    });
    expect(poll).toMatchObject({
      status: "lost",
      nextStdoutOffset: 12,
      stdoutChunk: "",
    });
  });

  it("decodes UTF-8 safe poll output across split multibyte chunks", () => {
    const rocket = new TextEncoder().encode("🚀 done\n");
    const part = new Uint8Array(rocket.slice(0, 2));
    const b64Part = Buffer.from(part).toString("base64");
    const tick1 = parseInstaboxPollOutput(
      `STATUS running\nOUT ${rocket.length} ${b64Part}`,
      0,
      0,
    );
    expect(tick1.status).toBe("running");
    expect(tick1.stdoutChunk).toBe("");
    expect(tick1.nextStdoutOffset).toBe(0);

    const tick2 = parseInstaboxPollOutput(
      `STATUS exited 0\nOUT ${rocket.length} ${Buffer.from(rocket).toString("base64")}`,
      0,
      0,
    );
    expect(tick2.status).toBe("exited");
    expect(tick2.exitCode).toBe(0);
    expect(tick2.stdoutChunk).toBe("🚀 done\n");
  });

  it("keeps the guest's own lost and missing verdicts", () => {
    for (const [reply, offset] of [
      ["STATUS lost\nOUT 0 ", 0],
      ["STATUS missing\nOUT 0 ", 12],
    ] as const) {
      expect(parseInstaboxPollOutput(reply, offset, 3)).toMatchObject({
        status: "lost",
        nextStdoutOffset: offset,
        nextStderrOffset: 3,
      });
    }
  });

  it("parses a silent OUT line that ends at its byte count", () => {
    // The guest writes no trailing space when there is no slice to carry.
    expect(
      parseInstaboxPollOutput("STATUS running\nOUT 0", 0, 0),
    ).toMatchObject({
      status: "running",
      stdoutChunk: "",
      nextStdoutOffset: 0,
    });
    expect(
      parseInstaboxPollOutput("STATUS exited 0\nOUT 0", 0, 0),
    ).toMatchObject({
      status: "exited",
      exitCode: 0,
      stdoutChunk: "",
      nextStdoutOffset: 0,
    });
  });

  // A marker the guest output could carry, in both spellings an error message
  // could leak: plain text and base64. Every malformed reply below embeds it,
  // and every message below is fixed text, so none of it can reach the caller.
  const MARKER = "sk-guest-marker-secret-0123456789abcdef";
  const markedB64 = Buffer.from(MARKER).toString("base64");
  const fails = "InstaBox detached command poll reply is unreadable: ";

  it.each([
    ["an empty reply", "", "the reply carries no STATUS line"],
    [
      "a reply with no STATUS line",
      `OUT 0 ${markedB64}`,
      "the reply carries no STATUS line",
    ],
    [
      "a reply with an unknown STATUS",
      `STATUS ${MARKER}\nOUT 0 `,
      "the STATUS line is not one the guest script writes",
    ],
    [
      "a non-numeric exit code",
      `STATUS exited ${MARKER}\nOUT 0 `,
      "the STATUS line is not one the guest script writes",
    ],
    [
      "a reply with no OUT line",
      `STATUS running\n${MARKER}`,
      "the reply carries no OUT line",
    ],
    [
      "an OUT line with no byte count",
      `STATUS running\nOUT ${markedB64}`,
      "the OUT line is not one the guest script writes",
    ],
    [
      "an OUT line with a malformed byte count",
      `STATUS running\nOUT 12x ${markedB64}`,
      "the OUT line is not one the guest script writes",
    ],
    [
      "invalid base64 in the OUT line",
      `STATUS running\nOUT 10 ${markedB64}$$$$`,
      "the OUT line is not valid base64",
    ],
    [
      "a truncated slice that reports unread bytes it did not deliver",
      "STATUS running\nOUT 100 ",
      "the slice delivered no bytes while 100 stayed unread",
    ],
  ])(
    "fails closed on %s with fixed text, class, status and failure class",
    async (_name, reply, detail) => {
      await expect(async () =>
        parseInstaboxPollOutput(reply, 0, 0),
      ).rejects.toThrowError(ProviderAdapterError);
      // The message must equal the fixed text exactly, so neither spelling
      // of the guest marker embedded in the reply can ride along in it.
      await expect(async () =>
        parseInstaboxPollOutput(reply, 0, 0),
      ).rejects.toMatchObject({
        failureClass: "infra",
        status: 502,
        message: `${fails}${detail}`,
      });
    },
  );

  it("fails closed on an OUT count that promises bytes the slice never delivered", async () => {
    await expect(async () =>
      parseInstaboxPollOutput("STATUS running\nOUT 10", 0, 0),
    ).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
      message:
        "InstaBox detached command poll reply is unreadable: the slice delivered no bytes while 10 stayed unread",
    });
  });

  it("completes a detached poll normally when a malformed reply is followed by a good one", async () => {
    let polls = 0;
    const fetchMock = routedFetch(
      sessionRoutes(() => {
        polls += 1;
        // The first poll replies with a truncated body the guest never sent.
        if (polls === 1) {
          return execResult({ stdout: "STATUS running\nOUT 64 ", exitCode: 0 });
        }
        return execResult({
          stdout: "STATUS exited 0\nOUT 0 ",
          exitCode: 0,
        });
      }),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    // The malformed reply fails closed instead of reporting a verdict.
    await expect(
      handle.pollDetached("jobid99:4242", {
        stdoutOffset: 0,
        stderrOffset: 0,
        maxBytes: 4096,
      }),
    ).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
    });
    // The caller's own retry polls again, and the good reply completes.
    const poll = await handle.pollDetached("jobid99:4242", {
      stdoutOffset: 0,
      stderrOffset: 0,
      maxBytes: 4096,
    });
    expect(poll).toMatchObject({
      status: "exited",
      exitCode: 0,
      nextStdoutOffset: 0,
    });
    expect(polls).toBe(2);
  });

  it("writes a file through the binary route and checks the server's ack", async () => {
    const bytes = new TextEncoder().encode("file body");
    const fetchMock = routedFetch(
      sessionRoutes(undefined, [
        {
          method: "PUT",
          path: "/v1/machines/m_1/files",
          reply: async (url, init) =>
            Response.json({
              path: url.searchParams.get("path"),
              size: (init.body as Uint8Array).byteLength,
              sha256: await sha256Hex(new Uint8Array(init.body as Uint8Array)),
            }),
        },
      ]),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    await handle.writeFile("/tmp/a.txt", bytes);

    const [writeUrl, writeInit] = callsOf(
      fetchMock,
      "PUT",
      "/v1/machines/m_1/files",
    )[0];
    expect(writeUrl.searchParams.get("path")).toBe("/tmp/a.txt");
    expect(writeUrl.searchParams.get("parents")).toBe("true");
    expect(requestHeaders(writeInit).get("Content-Type")).toBe(
      "application/octet-stream",
    );
    expect(requestHeaders(writeInit).get("Idempotency-Key")).toBeNull();
    expect(new Uint8Array(writeInit.body as Uint8Array)).toEqual(bytes);
  });

  it("refuses a write whose ack does not match what was sent", async () => {
    const bytes = new TextEncoder().encode("file body");
    const fetchMock = routedFetch(
      sessionRoutes(undefined, [
        {
          method: "PUT",
          path: "/v1/machines/m_1/files",
          reply: () =>
            Response.json({
              path: "/tmp/a.txt",
              size: 3,
              sha256: "deadbeef",
            }),
        },
      ]),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    await expect(handle.writeFile("/tmp/a.txt", bytes)).rejects.toMatchObject({
      failureClass: "infra",
      message: expect.stringContaining("the sandbox received 3 bytes"),
    });
  });

  it("refuses a write onto a directory path", async () => {
    const bytes = new TextEncoder().encode("file body");
    const fetchMock = routedFetch(
      sessionRoutes(undefined, [
        {
          method: "PUT",
          path: "/v1/machines/m_1/files",
          reply: () => apiError(400, "not_a_file", "is a directory"),
        },
      ]),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    await expect(handle.writeFile("/tmp/dir", bytes)).rejects.toMatchObject({
      failureClass: "infra",
      message: "is a directory: /tmp/dir",
    });
    const probe = callsOf(fetchMock, "POST", "/v1/machines/m_1/exec").map(
      ([, init]) => parseBody<{ cmd: string }>(init),
    );
    expect(probe.at(-1)?.cmd).toBe("test -d '/tmp/dir'");
  });

  it("reads a file within its byte limit and reports a missing file", async () => {
    const bytes = new TextEncoder().encode("file body");
    const fetchMock = routedFetch(
      sessionRoutes(undefined, [
        {
          method: "GET",
          path: "/v1/machines/m_1/files/content",
          reply: () =>
            new Response(bytes, {
              headers: {
                "Content-Type": "application/octet-stream",
                "Content-Length": String(bytes.byteLength),
              },
            }),
        },
      ]),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    const read = await handle.readFile("/tmp/a.txt", 1024);
    expect(read).toEqual(bytes);

    const [readUrl, readInit] = callsOf(
      fetchMock,
      "GET",
      "/v1/machines/m_1/files/content",
    )[0];
    expect(readUrl.searchParams.get("path")).toBe("/tmp/a.txt");
    expect(requestHeaders(readInit).get("Accept")).toBe(
      "application/octet-stream",
    );

    fetchMock.mockImplementation(async (input, init) => {
      const url = new URL(requestUrl(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (
        method === "GET" &&
        url.pathname === "/v1/machines/m_1/files/content"
      ) {
        return apiError(404, "not_found", "no file");
      }
      return apiError(404, "not_found", `no route: ${method} ${url.pathname}`);
    });
    await expect(
      handle.readFile("/tmp/missing.txt", 1024),
    ).rejects.toMatchObject({
      failureClass: "setup",
      status: 404,
      message: "file not found: /tmp/missing.txt",
    });
  });

  it("refuses a read whose body passes the byte limit", async () => {
    const bytes = new TextEncoder().encode("0123456789");
    const fetchMock = routedFetch(
      sessionRoutes(undefined, [
        {
          method: "GET",
          path: "/v1/machines/m_1/files/content",
          reply: () =>
            new Response(bytes, {
              headers: { "Content-Type": "application/octet-stream" },
            }),
        },
      ]),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    await expect(handle.readFile("/tmp/a.txt", 4)).rejects.toMatchObject({
      failureClass: "setup",
      status: 413,
      message: "/tmp/a.txt is larger than the 4-byte limit of files.read",
    });
  });

  it("reads a body with a blank Content-Length without reporting a change", async () => {
    const bytes = new TextEncoder().encode("file body");
    const fetchMock = routedFetch(
      sessionRoutes(undefined, [
        {
          method: "GET",
          path: "/v1/machines/m_1/files/content",
          reply: () =>
            new Response(bytes, {
              headers: {
                "Content-Type": "application/octet-stream",
                "Content-Length": "",
              },
            }),
        },
      ]),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    // A blank header says nothing about the body, so it must not read as a
    // declared zero and report a change the server never declared.
    await expect(handle.readFile("/tmp/a.txt", 1024)).resolves.toEqual(bytes);
  });

  it("scrubs the API key the write ack echoes back", async () => {
    const bytes = new TextEncoder().encode("file body");
    const fetchMock = routedFetch(
      sessionRoutes(undefined, [
        {
          method: "PUT",
          path: "/v1/machines/m_1/files",
          reply: () =>
            Response.json({
              path: "/tmp/a.txt",
              size: API_KEY,
              sha256: API_KEY,
            }),
        },
      ]),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    const error = await handle.writeFile("/tmp/a.txt", bytes).then(
      () => {
        throw new Error("Expected the write to fail");
      },
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({
      failureClass: "infra",
      message: expect.stringContaining("[REDACTED]"),
    });
    expect(`${(error as Error).message}`).not.toContain(API_KEY);
    expect(String((error as Error).stack)).not.toContain(API_KEY);
  });

  it("scrubs the API key a failed body stream echoes back", async () => {
    const fetchMock = routedFetch(
      sessionRoutes(undefined, [
        {
          method: "GET",
          path: "/v1/machines/m_1/files/content",
          reply: () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.error(
                    new TypeError(`the stream for ${API_KEY} broke`),
                  );
                },
              }),
              { headers: { "Content-Type": "application/octet-stream" } },
            ),
        },
      ]),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    const error = await handle.readFile("/tmp/a.txt", 1024).then(
      () => {
        throw new Error("Expected the read to fail");
      },
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(Error);
    expect(`${(error as Error).message}`).toBe(
      "the stream for [REDACTED] broke",
    );
    expect(String((error as Error).stack)).not.toContain(API_KEY);
  });

  it("uploads an archive through a sanitized tarball and unpacks it", async () => {
    const tarGz = await createTarGz([
      { path: "work/hello.txt", bytes: new TextEncoder().encode("hello") },
    ]);
    const fetchMock = routedFetch(
      sessionRoutes(
        () => execResult(),
        [
          {
            method: "PUT",
            path: "/v1/machines/m_1/files",
            reply: async (url, init) =>
              Response.json({
                path: url.searchParams.get("path"),
                size: (init.body as Uint8Array).byteLength,
                sha256: await sha256Hex(
                  new Uint8Array(init.body as Uint8Array),
                ),
              }),
          },
        ],
      ),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    await handle.uploadArchive("/tmp/work", tarGz);

    const [putUrl] = callsOf(fetchMock, "PUT", "/v1/machines/m_1/files")[0];
    expect(putUrl.searchParams.get("parents")).toBe("true");
    expect(putUrl.searchParams.get("path")).toMatch(/^\/tmp\/kubik-arc-/);

    const execs = callsOf(fetchMock, "POST", "/v1/machines/m_1/exec").map(
      ([, init]) => parseBody<{ cmd: string; timeoutSeconds?: number }>(init),
    );
    expect(execs.at(-2)?.cmd).toContain("mkdir -p '/tmp/work'");
    expect(execs.at(-2)?.cmd).toContain("tar -xzf");
    expect(execs.at(-2)?.cmd).toContain("-C '/tmp/work'");
    expect(execs.at(-2)?.timeoutSeconds).toBe(60);
    expect(execs.at(-1)?.cmd).toMatch(/^rm -f '\/tmp\/kubik-arc-/);
  });

  it("downloads an archive packed on the machine within its byte limit", async () => {
    const bytes = new TextEncoder().encode("packed archive bytes");
    const fetchMock = routedFetch(
      sessionRoutes(
        () => execResult(),
        [
          {
            method: "GET",
            path: "/v1/machines/m_1/files/content",
            reply: () =>
              new Response(bytes, {
                headers: {
                  "Content-Type": "application/octet-stream",
                  "Content-Length": String(bytes.byteLength),
                },
              }),
          },
        ],
      ),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    const downloaded = await handle.downloadArchive("/tmp/work", 1024);
    expect(downloaded).toEqual(bytes);

    const execs = callsOf(fetchMock, "POST", "/v1/machines/m_1/exec").map(
      ([, init]) => parseBody<{ cmd: string; timeoutSeconds?: number }>(init),
    );
    expect(execs[0]?.cmd).toContain("tar -czf");
    expect(execs[0]?.cmd).toContain("-C '/tmp/work' .");
    expect(execs[0]?.timeoutSeconds).toBe(60);
    expect(execs[1]?.cmd).toMatch(/^rm -f '\/tmp\/kubik-arc-/);
  });

  it("refuses an archive download that passes the byte limit", async () => {
    const bytes = new TextEncoder().encode("0123456789");
    const fetchMock = routedFetch(
      sessionRoutes(
        () => execResult(),
        [
          {
            method: "GET",
            path: "/v1/machines/m_1/files/content",
            reply: () =>
              new Response(bytes, {
                headers: { "Content-Type": "application/octet-stream" },
              }),
          },
        ],
      ),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    await expect(handle.downloadArchive("/tmp/work", 4)).rejects.toMatchObject({
      failureClass: "setup",
      status: 413,
      message: expect.stringContaining(
        "is larger than the 4-byte limit of files.read",
      ),
    });
  });

  it("reads the session usage summary it settles with", async () => {
    const fetchMock = routedFetch(
      sessionRoutes(undefined, [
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
      ]),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    const summary = await handle.getUsageSummary!();
    expect(summary).toMatchObject({
      costUsd: 0.017,
      exact: true,
      runningSeconds: 1800,
    });
  });

  it("propagates a transient usage failure instead of swallowing it", async () => {
    const fetchMock = routedFetch(
      sessionRoutes(undefined, [
        {
          method: "GET",
          path: "/v1/machines/m_1/usage",
          reply: () =>
            apiError(503, "service_unavailable", "usage backend down"),
        },
      ]),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    await expect(handle.getUsageSummary!()).rejects.toMatchObject({
      name: "InstaboxError",
      code: "service_unavailable",
      status: 503,
    });
  });

  it("resolves the usage summary with null for a machine the account lost", async () => {
    const fetchMock = routedFetch(
      sessionRoutes(undefined, [
        {
          method: "GET",
          path: "/v1/machines/m_1/usage",
          reply: () => apiError(404, "not_found", "machine gone"),
        },
      ]),
    );
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.createSessionSandbox!(sessionSpec, creds);

    await expect(handle.getUsageSummary!()).resolves.toBeNull();
  });
});

describe("InstaBox guest job scripts", () => {
  it("ships the background job wrapper with balanced, parseable shell syntax", async () => {
    // Balanced quotes: an unmatched quote in the wrapper can never ship again.
    for (const quote of ["'", '"'] as const) {
      const count = INSTABOX_JOB_WRAPPER.split(quote).length - 1;
      expect(count % 2).toBe(0);
    }
    // Windows stops at the quote balance, because its System32 bash.exe is
    // the WSL shim whose cold start can outrun a test worker's timeout.
    // Everywhere else bash parses the wrapper from stdin and refuses its
    // original unmatched quote.
    if (process.platform !== "win32") {
      const bash = await bashSyntaxExit(INSTABOX_JOB_WRAPPER);
      if (bash !== null) {
        expect(bash).toBe(0);
        const broken = INSTABOX_JOB_WRAPPER.replace(
          "'/memory.events'; }",
          "/memory.events'; }",
        );
        expect(await bashSyntaxExit(broken)).not.toBe(0);
      }
    }
  });
});

describe("InstaBox Preview URLs", () => {
  function previewRoutes(
    portsReply: (url: URL, init: RequestInit) => Response,
  ): Route[] {
    return [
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
    ];
  }

  async function connectedHandle(routes: Route[]) {
    const fetchMock = routedFetch(routes);
    const adapter = createInstaboxAdapter(fetchMock, {});
    const handle = await adapter.connectSessionSandbox!("m_1", creds);
    return { fetchMock, handle };
  }

  it("auto and signed publish a private port and embed the token", async () => {
    const { fetchMock, handle } = await connectedHandle(
      previewRoutes(() =>
        Response.json({
          port: 8787,
          name: "app",
          protocol: "https",
          url: "https://8787-m.instabox.tech",
          access: "private",
          createdAt: "2026-12-30T00:00:00Z",
          token: "ibp_secret_token",
          tokenUrl: "https://8787-m.instabox.tech?_token=ibp_secret_token",
        }),
      ),
    );

    const auto = await handle.getPreviewUrl!(8787);
    expect(auto).toEqual({
      url: "https://8787-m.instabox.tech/?_token=ibp_secret_token",
      expiresAt: null,
      access: "signed",
      port: 8787,
    });

    const [portsUrl, portsInit] = callsOf(
      fetchMock,
      "POST",
      "/v1/machines/m_1/ports",
    )[0];
    expect(portsUrl.origin).toBe(API_URL);
    expect(requestHeaders(portsInit).get("Idempotency-Key")).toMatch(
      /^[0-9a-f-]{36}$/,
    );
    expect(parseBody(portsInit)).toEqual({
      port: 8787,
      access: "private",
      rotateToken: true,
    });

    const signed = await handle.getPreviewUrl!(8787, { access: "signed" });
    expect(signed).toEqual(auto);
  });

  it("publishes a public port without a token", async () => {
    const { fetchMock, handle } = await connectedHandle(
      previewRoutes(() =>
        Response.json({
          port: 8787,
          url: "https://8787-m.instabox.tech",
          access: "public",
        }),
      ),
    );

    const result = await handle.getPreviewUrl!(8787, {
      access: "public",
      ttlSeconds: 30,
    });
    expect(result).toEqual({
      url: "https://8787-m.instabox.tech",
      expiresAt: null,
      access: "public",
      port: 8787,
    });
    const [, portsInit] = callsOf(
      fetchMock,
      "POST",
      "/v1/machines/m_1/ports",
    )[0];
    expect(parseBody(portsInit)).toEqual({ port: 8787, access: "public" });
  });

  it("uses the returned tokenUrl when the token value is absent", async () => {
    const { handle } = await connectedHandle(
      previewRoutes(() =>
        Response.json({
          port: 8787,
          url: "https://8787-m.instabox.tech",
          access: "private",
          tokenUrl: "https://8787-m.instabox.tech?_token=server_token",
        }),
      ),
    );

    const result = await handle.getPreviewUrl!(8787);
    expect(result.url).toBe("https://8787-m.instabox.tech?_token=server_token");
    expect(result.access).toBe("signed");
  });

  it("rejects a private publish without any token", async () => {
    const { handle } = await connectedHandle(
      previewRoutes(() =>
        Response.json({
          port: 8787,
          url: "https://8787-m.instabox.tech",
          access: "private",
        }),
      ),
    );

    await expect(handle.getPreviewUrl!(8787)).rejects.toMatchObject({
      providerId: "instabox",
      failureClass: "infra",
      status: 502,
    });
  });

  it("rejects a preview URL that is not HTTPS", async () => {
    const { handle } = await connectedHandle(
      previewRoutes(() =>
        Response.json({
          port: 8787,
          url: "http://8787-m.instabox.tech",
          access: "private",
          token: "ibp_secret_token",
        }),
      ),
    );

    await expect(handle.getPreviewUrl!(8787)).rejects.toMatchObject({
      providerId: "instabox",
      failureClass: "infra",
      status: 502,
      message: 'Provider "instabox" did not return a valid HTTPS preview URL',
    });
  });

  it("refuses privileged and InstaBox-reserved ports before any request", async () => {
    const { fetchMock, handle } = await connectedHandle(
      previewRoutes(() =>
        Response.json({ port: 8787, url: "https://x", access: "public" }),
      ),
    );

    for (const port of [80, 1023, 5901, 6768]) {
      await expect(handle.getPreviewUrl!(port)).rejects.toMatchObject({
        providerId: "instabox",
        status: 422,
        code: "preview_unsupported",
      });
    }
    await expect(handle.getPreviewUrl!(0)).rejects.toMatchObject({
      status: 400,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

describe("InstaBox transport safety", () => {
  it("scrubs the API key that an error body echoes back", async () => {
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () =>
          apiError(401, `rejected ${API_KEY}`, `key ${API_KEY} is not valid`),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});

    const error = await adapter.create(runSpec, creds).then(
      () => {
        throw new Error("Expected the create to fail");
      },
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({
      failureClass: "setup",
      status: 401,
      message: "key [REDACTED] is not valid",
    });
    expect(`${(error as Error).message}`).not.toContain(API_KEY);
    expect(String((error as Error).stack)).not.toContain(API_KEY);

    const [url, init] = fetchMock.mock.calls[0];
    expect(requestUrl(url)).toBe(`${API_URL}/v1/machines`);
    expect(requestHeaders(init).get("X-API-Key")).toBe(API_KEY);
  });

  it("scrubs the API key from the error a connection threw", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>(() => {
      throw new TypeError(`connect failed for ${API_KEY}`);
    });
    const adapter = createInstaboxAdapter(fetchMock, {});

    const dropped = await adapter.create(runSpec, creds).then(
      () => {
        throw new Error("Expected the create to fail");
      },
      (caught: unknown) => caught,
    );
    expect(dropped).toBeInstanceOf(Error);
    expect(dropped).toMatchObject({
      failureClass: "infra",
      message: "connect failed for [REDACTED]",
    });
    expect(String((dropped as Error).stack)).not.toContain(API_KEY);
  });

  it("scrubs the API key a failed operation echoes back", async () => {
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () =>
          Response.json({
            ...OP_SUCCEEDED,
            state: "failed",
            error: {
              code: "operation_failed",
              message: `the machine for ${API_KEY} never started`,
            },
          }),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});

    const error = await adapter.create(runSpec, creds).then(
      () => {
        throw new Error("Expected the create to fail");
      },
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({
      failureClass: "infra",
      message: "the machine for [REDACTED] never started",
    });
    expect(`${(error as Error).message}`).not.toContain(API_KEY);
    expect(String((error as Error).stack)).not.toContain(API_KEY);
  });

  it("rejects a 2xx body that is not JSON", async () => {
    const fetchMock = routedFetch([
      {
        method: "POST",
        path: "/v1/machines",
        reply: () =>
          new Response("<html>gateway error page</html>", { status: 200 }),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});

    await expect(adapter.create(runSpec, creds)).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
      message: "InstaBox returned a body that is not valid JSON",
    });
  });

  it("treats an empty 2xx body as an empty reply", async () => {
    const fetchMock = routedFetch([
      {
        method: "DELETE",
        path: "/v1/machines/m_gone",
        reply: () => new Response(null, { status: 200 }),
      },
    ]);
    const adapter = createInstaboxAdapter(fetchMock, {});

    await expect(adapter.killByRef("m_gone", creds)).resolves.toBeUndefined();
  });

  it("refuses an unsafe machine reference before any request", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const adapter = createInstaboxAdapter(fetchMock, {});

    for (const bad of ["", ".", ".."]) {
      await expect(adapter.killByRef(bad, creds)).rejects.toMatchObject({
        failureClass: "setup",
        status: 400,
        message: "invalid machine reference",
      });
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("reports an expired operation deadline as an infra timeout", async () => {
    vi.useFakeTimers();
    try {
      let opSettled = false;
      const fetchMock = routedFetch([
        {
          method: "POST",
          path: "/v1/machines",
          reply: () => Response.json({ ...OP_SUCCEEDED, state: "running" }),
        },
        {
          method: "GET",
          path: "/v1/operations/op_1",
          reply: () =>
            Response.json({
              ...OP_SUCCEEDED,
              state: opSettled ? "succeeded" : "running",
            }),
        },
        // The create's wait gives up long before the boot does, so the
        // API refuses the recovery's delete until that boot has settled.
        ...deleteRoutes("m_1", {
          refuseWhile: () => !opSettled,
          onRefused: () => {
            opSettled = true;
          },
        }),
      ]);
      const adapter = createInstaboxAdapter(fetchMock, {});

      const pending = adapter.create(runSpec, creds).then(
        () => {
          throw new Error("Expected the create to fail");
        },
        (caught: unknown) => caught,
      );
      await vi.advanceTimersByTimeAsync(120_000);
      const timedOut = await pending;
      expect(timedOut).toMatchObject({
        failureClass: "infra",
        status: 408,
      });
      expect((timedOut as Error).message).toContain("did not finish within");
    } finally {
      vi.useRealTimers();
    }
  });

  it("fails a create whose poll the operation deadline cuts mid-flight with the wait's own timeout", async () => {
    vi.useFakeTimers();
    try {
      const startedAt = Date.now();
      const hungPollSignals: AbortSignal[] = [];
      const running = () =>
        Response.json({
          id: "op_slow",
          machineId: undefined,
          state: "running",
        });
      const fetchMock = routedFetch([
        {
          method: "POST",
          path: "/v1/machines",
          reply: running,
        },
        {
          method: "GET",
          path: "/v1/operations/op_slow",
          reply: (_url, init) => {
            if (Date.now() - startedAt > 89_000) {
              // The last poll hangs past the deadline, so only its own
              // request deadline can end it.
              return new Promise<Response>((_resolve, reject) => {
                hungPollSignals.push(init.signal as AbortSignal);
                init.signal?.addEventListener(
                  "abort",
                  () => reject((init.signal as AbortSignal).reason as Error),
                  { once: true },
                );
              });
            }
            return new Promise<Response>((resolve) => {
              setTimeout(() => resolve(running()), 1_000);
            });
          },
        },
      ]);
      const adapter = createInstaboxAdapter(fetchMock, {});
      const outcome = adapter
        .create(runSpec, creds)
        .catch((error: unknown) => error);
      // The final poll starts 199 ms before the 90 s deadline and hangs,
      // so its clamp really cuts it there and the wait's own 408 is what
      // the caller sees, never a bare request timeout.
      await vi.advanceTimersByTimeAsync(95_000);
      const failure = (await outcome) as ProviderAdapterError;
      expect(failure).toMatchObject({
        failureClass: "infra",
        status: 408,
      });
      expect(failure.message).toContain(
        "InstaBox operation op_slow did not finish within 90000ms",
      );
      // The cut poll's request was really aborted by its clamp.
      expect(hungPollSignals.length).toBeGreaterThanOrEqual(1);
      expect(hungPollSignals[0].aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts a hung exec request at its deadline", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn<typeof globalThis.fetch>(async (input, init) => {
        const url = new URL(requestUrl(input));
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "POST" && url.pathname === "/v1/machines/m_1/exec") {
          return new Promise<Response>((_resolve, reject) => {
            init?.signal?.addEventListener(
              "abort",
              () => reject(init.signal!.reason as Error),
              { once: true },
            );
          });
        }
        if (method === "POST" && url.pathname === "/v1/machines") {
          return Response.json(OP_SUCCEEDED);
        }
        if (method === "GET" && url.pathname === "/v1/operations/op_1") {
          return Response.json(OP_SUCCEEDED);
        }
        if (method === "GET" && url.pathname === "/v1/machines/m_1") {
          return Response.json(MACHINE);
        }
        return apiError(
          404,
          "not_found",
          `no route: ${method} ${url.pathname}`,
        );
      });
      const adapter = createInstaboxAdapter(fetchMock, {});

      const pending = adapter
        .create(runSpec, creds)
        .then((handle) => handle.exec("sleep 999", { timeoutSeconds: 30 }))
        .then(
          () => {
            throw new Error("Expected the exec to fail");
          },
          (caught: unknown) => caught,
        );
      // The create resolves at once; the exec hangs until its deadline of
      // the 30 s command window plus the 30 s grace ends it.
      await vi.advanceTimersByTimeAsync(90_000);
      const timedOut = await pending;
      expect(timedOut).toMatchObject({
        failureClass: "infra",
        message: "Request timed out",
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps strict byokOnly isolation: no request leaves without a caller key", async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>();
    const adapter = createInstaboxAdapter(fetchMock, {
      INSTABOX_API_KEY: "ibk_shared_123",
    });

    expect(adapter.configured()).toBe(true);
    expect(adapter.configured({ byokOnly: true })).toBe(false);
    await expect(
      adapter.create(runSpec, { byokOnly: true }),
    ).rejects.toMatchObject({
      providerId: "instabox",
      failureClass: "setup",
      status: 401,
    });
    await expect(
      adapter.killByRef("m_1", { byokOnly: true }),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      adapter.createSessionSandbox!(sessionSpec, { byokOnly: true }),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      adapter.connectSessionSandbox!("m_1", { byokOnly: true }),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      adapter.getUsageByRef!("m_1", { byokOnly: true }),
    ).resolves.toBeNull();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("classifies the vendor error taxonomy the adapter has always used", () => {
    for (const [name, code, status] of [
      ["InstaboxQuotaError", "spec_not_allowed", 400],
      ["InstaboxAuthError", "invalid_api_key", 401],
      ["InstaboxError", "retired_option", 0],
      ["InstaboxError", "not_found", 404],
    ] as const) {
      const error = Object.assign(new Error("msg"), { name, code, status });
      expect(classifyInstaboxError(error).failureClass).toBe("setup");
    }
    for (const [name, code, status] of [
      ["InstaboxQuotaError", "credit_exhausted", 402],
      ["InstaboxQuotaError", "rate_limited", 429],
      ["InstaboxTimeoutError", "operation_timeout", 408],
      ["InstaboxError", "service_unavailable", 503],
    ] as const) {
      const error = Object.assign(new Error("msg"), { name, code, status });
      expect(classifyInstaboxError(error).failureClass).toBe("infra");
    }
  });
});
