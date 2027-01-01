// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { redactPreviewErrorText, SANDBOX_SIZES } from "./adapter.js";
import { isProviderConfiguredWithEnv } from "./catalog.js";
import {
  classifyModalError,
  createModalAdapter,
  MODAL_APP_NAME,
  MODAL_DESCRIPTOR,
  type ModalClientLike,
  type ModalExecParamsLike,
  type ModalProcessLike,
  type ModalSandboxCreateParamsLike,
  type ModalSandboxLike,
  type ResolvedModalCredentials,
} from "./modal.js";

const TOKEN_ID = "ak-test";
const TOKEN_SECRET = "as-test";
const BYOK = { modalTokenId: TOKEN_ID, modalTokenSecret: TOKEN_SECRET };

/** Shaped like a nice-grpc `ClientError`. */
function grpcError(code: number, message: string): Error {
  return Object.assign(new Error(message), { name: "ClientError", code });
}

function namedError(name: string, message: string): Error {
  return Object.assign(new Error(message), { name });
}

const SHUT_DOWN = () =>
  grpcError(
    5,
    "NOT_FOUND: Modal Sandbox with container ID ta-1 not found. This means this Sandbox has already shut down.",
  );

async function* chunks(...values: string[]) {
  yield* values;
}

function proc(
  stdout: string[] = [],
  stderr: string[] = [],
  exitCode = 0,
): ModalProcessLike {
  return {
    stdout: chunks(...stdout),
    stderr: chunks(...stderr),
    wait: async () => exitCode,
  };
}

type ExecHandler = (
  script: string,
  params?: ModalExecParamsLike,
) => ModalProcessLike | Promise<ModalProcessLike>;

function fakeSandbox(onExec: ExecHandler = () => proc()) {
  const execs: Array<{ argv: string[]; params?: ModalExecParamsLike }> = [];
  const writes: Array<[Uint8Array, string]> = [];
  const sandbox = {
    sandboxId: "sb-test",
    exec: vi.fn(async (argv: string[], params?: ModalExecParamsLike) => {
      execs.push({ argv, params });
      return await onExec(argv[argv.length - 1], params);
    }),
    filesystem: {
      writeBytes: vi.fn(async (data: Uint8Array, path: string) => {
        writes.push([data, path]);
      }),
      readBytes: vi.fn(async () => new Uint8Array([1, 2, 3])),
    },
    createConnectToken: vi.fn(async () => ({
      url: "https://abc.w.modal.host/",
      token: "header.payload.signature",
    })),
    terminate: vi.fn(async () => {}),
    detach: vi.fn(),
  } satisfies ModalSandboxLike;
  return { sandbox, execs, writes };
}

function fakeClient(
  sandbox: ModalSandboxLike,
  overrides: {
    create?: () => Promise<ModalSandboxLike>;
  } = {},
) {
  const creates: Array<{
    image: unknown;
    params: ModalSandboxCreateParamsLike;
  }> = [];
  const client = {
    apps: { fromName: vi.fn(async () => "app") },
    images: { fromRegistry: (tag: string) => tag },
    sandboxes: {
      create: vi.fn(
        async (
          _app: unknown,
          image: unknown,
          params: ModalSandboxCreateParamsLike,
        ) => {
          creates.push({ image, params });
          return overrides.create ? await overrides.create() : sandbox;
        },
      ),
      fromId: vi.fn(async () => sandbox),
    },
    close: vi.fn(),
  } satisfies ModalClientLike;
  return { client, creates };
}

function setup(onExec?: ExecHandler) {
  const fake = fakeSandbox(onExec);
  const { client, creates } = fakeClient(fake.sandbox);
  const factory = vi.fn((_creds: ResolvedModalCredentials) => client);
  const adapter = createModalAdapter(factory, {});
  return { ...fake, client, creates, factory, adapter };
}

async function sessionHandle(onExec?: ExecHandler) {
  const fake = setup(onExec);
  const handle = await fake.adapter.connectSessionSandbox!("sb-test", BYOK);
  return { ...fake, handle };
}

describe("Modal credentials", () => {
  const env = { MODAL_TOKEN_ID: "ak-env", MODAL_TOKEN_SECRET: "as-env" };

  it("needs both halves and never completes a BYOK pair from env", async () => {
    const factory = vi.fn();
    const adapter = createModalAdapter(factory, env);
    expect(adapter.configured()).toBe(true);
    expect(adapter.configured({ byokOnly: true })).toBe(false);
    for (const partial of [
      { modalTokenId: TOKEN_ID },
      { modalTokenSecret: TOKEN_SECRET },
    ]) {
      expect(adapter.configured(partial)).toBe(false);
      expect(isProviderConfiguredWithEnv("modal", partial, env)).toBe(false);
      await expect(
        adapter.create(
          { runId: "r", attemptNumber: 1, timeoutSeconds: 10 },
          partial,
        ),
      ).rejects.toMatchObject({ status: 401, failureClass: "setup" });
      await expect(adapter.killByRef("sb-test", partial)).rejects.toMatchObject(
        { status: 401 },
      );
    }
    expect(factory).not.toHaveBeenCalled();
    expect(createModalAdapter(factory, { MODAL_TOKEN_ID: "ak" })).toSatisfy(
      (a: typeof adapter) => !a.configured(),
    );
    expect(isProviderConfiguredWithEnv("modal", undefined, env)).toBe(true);
    expect(isProviderConfiguredWithEnv("modal", BYOK, {})).toBe(true);
  });

  it("applies the operator environment only to operator keys", async () => {
    const { sandbox } = fakeSandbox();
    const { client } = fakeClient(sandbox);
    const factory = vi.fn((_creds: ResolvedModalCredentials) => client);
    const adapter = createModalAdapter(factory, {
      ...env,
      MODAL_ENVIRONMENT: "operator",
    });

    await adapter.killByRef("sb-test");
    await adapter.killByRef("sb-test", BYOK);
    await adapter.killByRef("sb-test", { ...BYOK, modalEnvironment: "mine" });

    expect(factory.mock.calls.map(([creds]) => creds)).toEqual([
      {
        tokenId: "ak-env",
        tokenSecret: "as-env",
        environment: "operator",
        isByok: false,
      },
      {
        tokenId: TOKEN_ID,
        tokenSecret: TOKEN_SECRET,
        environment: undefined,
        isByok: true,
      },
      {
        tokenId: TOKEN_ID,
        tokenSecret: TOKEN_SECRET,
        environment: "mine",
        isByok: true,
      },
    ]);
  });

  describe("default client factory", () => {
    afterEach(() => {
      vi.doUnmock("modal");
    });

    it("drops the SDK's inherited environment for BYOK keys", async () => {
      const profiles: Array<{ environment?: string }> = [];
      const { sandbox } = fakeSandbox();
      vi.doMock("modal", () => ({
        ModalClient: class {
          profile: { environment?: string };
          sandboxes = { fromId: async () => sandbox };
          constructor(params: { environment?: string }) {
            this.profile = {
              environment: params.environment ?? "from-operator-env",
            };
            profiles.push(this.profile);
          }
        },
      }));
      const adapter = createModalAdapter(undefined, env);

      await adapter.killByRef("sb-test", BYOK);
      await adapter.killByRef("sb-test", { ...BYOK, modalEnvironment: "mine" });
      await adapter.killByRef("sb-test");

      expect(profiles.map((profile) => profile.environment)).toEqual([
        undefined,
        "mine",
        "from-operator-env",
      ]);
    });
  });
});

describe("Modal create arguments", () => {
  it("limits CPU and memory to the size table entry for every size", async () => {
    const { adapter, creates, client } = setup();
    const entries = [
      undefined,
      ...SANDBOX_SIZES.map((size) => MODAL_DESCRIPTOR.sizeTable.sizes[size]!),
    ];
    for (const size of entries) {
      await adapter.create(
        {
          runId: "run-1",
          attemptNumber: 2,
          timeoutSeconds: 30,
          ...(size ? { size } : {}),
        },
        BYOK,
      );
    }

    expect(creates.map((c) => c.params)).toEqual(
      [
        [1, 1024],
        [1, 2048],
        [2, 4096],
        [4, 8192],
        [8, 16384],
      ].map(([cpu, memoryMiB]) => ({
        cpu,
        cpuLimit: cpu,
        memoryMiB,
        memoryLimitMiB: memoryMiB,
        timeoutMs: 90_000,
        tags: { "kubik-run": "run-1", "kubik-attempt": "2" },
      })),
    );
    expect(client.apps.fromName).toHaveBeenCalledWith(MODAL_APP_NAME, {
      createIfMissing: true,
    });
  });

  it("picks default images by runtime and a Session's Custom Image", async () => {
    const { adapter, creates } = setup();
    for (const runtime of [undefined, "python", "node"] as const) {
      await adapter.create(
        { runId: "r", attemptNumber: 1, timeoutSeconds: 10, runtime },
        BYOK,
      );
    }
    const session = { sessionId: "s", ttlSeconds: 60, attemptNumber: 1 };
    await adapter.createSessionSandbox!(
      { ...session, maxTtlSeconds: 60 },
      BYOK,
    );
    await adapter.createSessionSandbox!(
      { ...session, maxTtlSeconds: 60, image: "alpine:3.22" },
      BYOK,
    );

    expect(creates.map((c) => c.image)).toEqual([
      "debian:bookworm-slim",
      "python:3.12-slim",
      "node:22-slim",
      "debian:bookworm-slim",
      "alpine:3.22",
    ]);
  });

  it("clamps the fixed lifetime to 60 s..24 h in whole seconds", async () => {
    const { adapter, creates } = setup();
    await adapter.create(
      { runId: "r", attemptNumber: 1, timeoutSeconds: 1000.4 },
      BYOK,
    );
    await adapter.create(
      { runId: "r", attemptNumber: 1, timeoutSeconds: 100_000 },
      BYOK,
    );
    for (const maxTtlSeconds of [5, 3600.2, 200_000]) {
      await adapter.createSessionSandbox!(
        { sessionId: "s", ttlSeconds: 5, maxTtlSeconds, attemptNumber: 1 },
        BYOK,
      );
    }

    expect(creates.map((c) => c.params.timeoutMs)).toEqual([
      1_061_000, 86_400_000, 60_000, 3_601_000, 86_400_000,
    ]);
    expect(creates[2].params).not.toHaveProperty("idleTimeoutMs");
  });

  it.each([
    [5, 60_000],
    [3600.2, 3_601_000],
    [200_000, 86_400_000],
  ] as const)(
    "reports the clamped fixed timeout of a %s s maximum as the handle's hard deadline",
    async (maxTtlSeconds, timeoutMs) => {
      const startMs = Date.parse("2026-12-26T00:00:00.000Z");
      vi.useFakeTimers();
      vi.setSystemTime(startMs);
      try {
        const { adapter, creates } = setup();
        const handle = await adapter.createSessionSandbox!(
          {
            sessionId: "s",
            ttlSeconds: 60,
            maxTtlSeconds,
            attemptNumber: 1,
          },
          BYOK,
        );
        // The create request leaves at startMs, and the deadline is the same
        // clamped timeout Modal was given, so renewal can never push the
        // Session past it.
        expect(creates[0].params.timeoutMs).toBe(timeoutMs);
        expect(handle.hardDeadlineAt).toBe(startMs + timeoutMs);
        // A connect cannot learn the remaining fixed timeout from the SDK.
        const connected = await adapter.connectSessionSandbox!("sb-test", BYOK);
        expect(connected.hardDeadlineAt).toBeUndefined();
      } finally {
        vi.useRealTimers();
      }
    },
  );
});

describe("Modal create failures", () => {
  const spec = {
    sessionId: "s",
    ttlSeconds: 60,
    maxTtlSeconds: 60,
    attemptNumber: 1,
  };

  async function createRejecting(error: Error) {
    const { sandbox } = fakeSandbox();
    const { client } = fakeClient(sandbox, {
      create: async () => {
        throw error;
      },
    });
    const adapter = createModalAdapter(() => client, {});
    const result = adapter.createSessionSandbox!(spec, BYOK);
    await result.catch(() => {});
    expect(client.close).toHaveBeenCalled();
    return result;
  }

  it.each([
    [
      grpcError(3, "CPU request must be <= 64000 mCPU (got 999000)"),
      "infra",
      400,
    ],
    [
      grpcError(3, "memory request must be <= 344064 MiB (got 99999999)"),
      "infra",
      400,
    ],
    [grpcError(8, "RESOURCE_EXHAUSTED: workspace quota"), "infra", 429],
    [
      new Error("Image build for im-1 failed with the exception:\n"),
      "setup",
      422,
    ],
    [grpcError(16, "UNAUTHENTICATED: Token not found"), "setup", 401],
    [grpcError(5, "NOT_FOUND: Environment 'x' not found"), "setup", 404],
    [grpcError(14, "UNAVAILABLE: connection reset"), "infra", 503],
  ])("classifies %s", async (error, failureClass, status) => {
    await expect(createRejecting(error)).rejects.toMatchObject({
      providerId: "modal",
      failureClass,
      status,
    });
  });

  it("enforces createTimeoutMs and terminates a late Sandbox", async () => {
    const { sandbox } = fakeSandbox();
    let resolveCreate!: (value: ModalSandboxLike) => void;
    const { client } = fakeClient(sandbox, {
      create: () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    });
    const adapter = createModalAdapter(() => client, {});

    await expect(
      adapter.createSessionSandbox!(
        { ...spec, createTimeoutMs: 10, trackPendingCleanup: () => {} },
        BYOK,
      ),
    ).rejects.toMatchObject({ failureClass: "infra", status: 504 });
    expect(client.close).not.toHaveBeenCalled();

    resolveCreate(sandbox);
    await vi.waitFor(() => expect(client.close).toHaveBeenCalled());
    expect(sandbox.terminate).toHaveBeenCalledTimes(1);
  });

  it("sends nothing and closes the client when the boot was already cancelled", async () => {
    const { adapter, sandbox, client, creates } = setup();
    await expect(
      adapter.createSessionSandbox!(
        { ...spec, signal: AbortSignal.abort() },
        BYOK,
      ),
    ).rejects.toMatchObject({ status: 499, failureClass: "infra" });
    expect(client.apps.fromName).not.toHaveBeenCalled();
    expect(creates).toHaveLength(0);
    expect(sandbox.terminate).not.toHaveBeenCalled();
    expect(client.close).toHaveBeenCalled();
  });

  it("submits no create when the caller aborts during the app lookup", async () => {
    const { sandbox } = fakeSandbox();
    let resolveApp!: (app: string) => void;
    const { client, creates } = fakeClient(sandbox);
    client.apps.fromName.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveApp = (app: string) => resolve(app);
        }),
    );
    const adapter = createModalAdapter(() => client, {});
    let trackedCleanup: Promise<unknown> | undefined;
    const controller = new AbortController();
    const outcome = adapter.createSessionSandbox!(
      {
        ...spec,
        signal: controller.signal,
        trackPendingCleanup: (cleanup) => {
          trackedCleanup = cleanup;
        },
      },
      BYOK,
    ).catch((error: unknown) => error);
    await vi.waitFor(() => expect(resolveApp).toBeDefined());
    controller.abort();
    await expect(outcome).resolves.toMatchObject({
      status: 499,
      failureClass: "infra",
    });
    // The lookup finishes after the abort; no create may follow it.
    resolveApp("app");
    await vi.waitFor(() => expect(client.close).toHaveBeenCalled());
    expect(creates).toHaveLength(0);
    expect(sandbox.terminate).not.toHaveBeenCalled();
    expect(trackedCleanup).toBeDefined();
    await expect(trackedCleanup).resolves.toMatchObject({
      status: "settled",
      found: 0,
      deleted: 0,
    });
  });

  it("submits no create when the deadline passes during the app lookup", async () => {
    const { sandbox } = fakeSandbox();
    let resolveApp!: (app: string) => void;
    const { client, creates } = fakeClient(sandbox);
    client.apps.fromName.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveApp = (app: string) => resolve(app);
        }),
    );
    const adapter = createModalAdapter(() => client, {});
    let trackedCleanup: Promise<unknown> | undefined;
    const outcome = adapter.createSessionSandbox!(
      {
        ...spec,
        createTimeoutMs: 10,
        trackPendingCleanup: (cleanup) => {
          trackedCleanup = cleanup;
        },
      },
      BYOK,
    ).catch((error: unknown) => error);
    await vi.waitFor(() => expect(resolveApp).toBeDefined());
    await expect(outcome).resolves.toMatchObject({
      status: 504,
      failureClass: "infra",
    });
    // The lookup finishes after the deadline; no create may follow it.
    resolveApp("app");
    await vi.waitFor(() => expect(client.close).toHaveBeenCalled());
    expect(creates).toHaveLength(0);
    expect(sandbox.terminate).not.toHaveBeenCalled();
    expect(trackedCleanup).toBeDefined();
    await expect(trackedCleanup).resolves.toMatchObject({
      status: "settled",
      found: 0,
      deleted: 0,
    });
  });

  it("settles with nothing found when the app lookup fails after the abort", async () => {
    const { sandbox } = fakeSandbox();
    let rejectApp!: (reason?: unknown) => void;
    const { client, creates } = fakeClient(sandbox);
    client.apps.fromName.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectApp = reject;
        }),
    );
    const adapter = createModalAdapter(() => client, {});
    let trackedCleanup: Promise<unknown> | undefined;
    const controller = new AbortController();
    const outcome = adapter.createSessionSandbox!(
      {
        ...spec,
        signal: controller.signal,
        trackPendingCleanup: (cleanup) => {
          trackedCleanup = cleanup;
        },
      },
      BYOK,
    ).catch((error: unknown) => error);
    await vi.waitFor(() => expect(rejectApp).toBeDefined());
    controller.abort();
    await expect(outcome).resolves.toMatchObject({
      status: 499,
      failureClass: "infra",
    });
    // The lookup itself fails after the abort: no create was submitted, so
    // the cleanup settles with nothing found instead of reporting the
    // infra failure as something that may have made a sandbox.
    rejectApp(grpcError(14, "UNAVAILABLE: connection reset"));
    await vi.waitFor(() => expect(client.close).toHaveBeenCalled());
    expect(creates).toHaveLength(0);
    expect(sandbox.terminate).not.toHaveBeenCalled();
    expect(trackedCleanup).toBeDefined();
    await expect(trackedCleanup).resolves.toMatchObject({
      status: "settled",
      found: 0,
      deleted: 0,
    });
  });

  it("settles with nothing found when the app lookup fails after the deadline", async () => {
    const { sandbox } = fakeSandbox();
    let rejectApp!: (reason?: unknown) => void;
    const { client, creates } = fakeClient(sandbox);
    client.apps.fromName.mockImplementation(
      () =>
        new Promise((_resolve, reject) => {
          rejectApp = reject;
        }),
    );
    const adapter = createModalAdapter(() => client, {});
    let trackedCleanup: Promise<unknown> | undefined;
    const outcome = adapter.createSessionSandbox!(
      {
        ...spec,
        createTimeoutMs: 10,
        trackPendingCleanup: (cleanup) => {
          trackedCleanup = cleanup;
        },
      },
      BYOK,
    ).catch((error: unknown) => error);
    await vi.waitFor(() => expect(rejectApp).toBeDefined());
    await expect(outcome).resolves.toMatchObject({
      status: 504,
      failureClass: "infra",
    });
    rejectApp(grpcError(14, "UNAVAILABLE: connection reset"));
    await vi.waitFor(() => expect(client.close).toHaveBeenCalled());
    expect(creates).toHaveLength(0);
    expect(sandbox.terminate).not.toHaveBeenCalled();
    expect(trackedCleanup).toBeDefined();
    await expect(trackedCleanup).resolves.toMatchObject({
      status: "settled",
      found: 0,
      deleted: 0,
    });
  });
});

describe("Modal exec", () => {
  it("passes the command as an argument with a whole-second timeout", async () => {
    const { handle, execs } = await sessionHandle(() =>
      proc(["a", "b"], ["e"], 7),
    );
    const stdout: string[] = [];
    const stderr: string[] = [];

    const result = await handle.exec('echo "$HOME"', {
      timeoutSeconds: 1.2,
      cwd: "/tmp/work",
      onStdout: (chunk) => stdout.push(chunk),
      onStderr: (chunk) => stderr.push(chunk),
    });

    expect(result).toMatchObject({ exitCode: 7, stdout: "ab", stderr: "e" });
    expect(stdout).toEqual(["a", "b"]);
    expect(stderr).toEqual(["e"]);
    expect(execs[0].argv.slice(0, 2)).toEqual(["sh", "-c"]);
    // User commands are wrapped in a PID-file process group for abort kill.
    expect(execs[0].argv[4]).toContain('echo "$HOME"');
    expect(execs[0].argv[4]).toContain("__kubik_pgid_file");
    expect(execs[0].params).toEqual({ workdir: "/tmp/work", timeoutMs: 2000 });
  });

  it("maps the SDK exec deadline to a 408 command failure", async () => {
    const { handle } = await sessionHandle(() => {
      throw new Error("Deadline exceeded while streaming stdio for exec ex-1");
    });
    await expect(
      handle.exec("sleep 9", { timeoutSeconds: 1 }),
    ).rejects.toMatchObject({ failureClass: "command", status: 408 });
  });

  it("stops waiting when the caller aborts and kills the guest process group", async () => {
    const { handle, execs } = await sessionHandle(
      () => new Promise<ModalProcessLike>(() => {}),
    );
    const controller = new AbortController();
    const pending = handle.exec("sleep 9", {
      timeoutSeconds: 30,
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 408 });

    // The abort triggers a best-effort guest kill via a second exec.
    await vi.waitFor(() => expect(execs.length).toBeGreaterThanOrEqual(2));
    const killExec = execs.find((e) =>
      (e.argv[e.argv.length - 1] ?? "").includes("kill -TERM"),
    );
    expect(killExec).toBeDefined();
    expect(killExec!.argv[0]).toBe("sh");
    expect(killExec!.params?.timeoutMs).toBe(3000);

    // An already-aborted signal throws before any new sandbox exec.
    const beforeCount = execs.length;
    await expect(
      handle.exec("true", { timeoutSeconds: 1, signal: controller.signal }),
    ).rejects.toMatchObject({ status: 408 });
    expect(execs.length).toBe(beforeCount);
  });
});

describe("Modal lifecycle", () => {
  it.each([
    ["an unknown id", grpcError(5, "NOT_FOUND: sandbox sb-x not found")],
    ["a finished Sandbox", namedError("NotFoundError", "gone")],
  ])("treats %s as already killed", async (_label, error) => {
    const { adapter, sandbox, client } = setup();
    sandbox.terminate.mockRejectedValueOnce(error);
    await expect(adapter.killByRef("sb-x", BYOK)).resolves.toBeUndefined();
    expect(sandbox.detach).toHaveBeenCalled();
    expect(client.close).toHaveBeenCalled();
  });

  it("reports other terminate failures", async () => {
    const { adapter, sandbox } = setup();
    sandbox.terminate.mockRejectedValueOnce(grpcError(14, "UNAVAILABLE"));
    await expect(adapter.killByRef("sb-x", BYOK)).rejects.toMatchObject({
      failureClass: "infra",
      status: 503,
    });
  });

  it("detaches without terminating on dispose", async () => {
    const { handle, sandbox, client } = await sessionHandle();
    await handle.dispose!();
    expect(sandbox.detach).toHaveBeenCalled();
    expect(client.close).toHaveBeenCalled();
    expect(sandbox.terminate).not.toHaveBeenCalled();
  });

  it("cannot renew the provider TTL", async () => {
    const { handle } = await sessionHandle();
    await expect(handle.renewTtl(600)).resolves.toEqual({
      providerRenewed: false,
      note: "Modal sandbox timeout is fixed at creation (capped at maxTtlSeconds, up to 24h); Kubik's Session TTL reaper enforces active TTL.",
    });
  });
});

describe("Modal detached commands", () => {
  it("starts, polls and kills a job", async () => {
    const { handle, execs } = await sessionHandle((script) => {
      if (script.includes("setsid -f")) return proc(["42\n"]);
      if (script.includes('echo "STATUS $st"')) {
        return proc(["STATUS exited 3\nOUT 0 \nERR 0 \n"]);
      }
      return proc();
    });

    const started = await handle.startDetached("sleep 1", { cmdId: "job1" });
    expect(started).toEqual({ remoteCommandRef: "job1:42", pid: 42 });
    await expect(
      handle.pollDetached(started.remoteCommandRef, {
        stdoutOffset: 0,
        stderrOffset: 0,
        maxBytes: 1024,
      }),
    ).resolves.toMatchObject({ status: "exited", exitCode: 3 });
    await handle.killDetached(started.remoteCommandRef);
    expect(execs.at(-1)!.argv.at(-1)).toContain("kill -TERM -42 42");
  });

  it("reports lost and ignores a kill once the Sandbox is gone", async () => {
    const { handle } = await sessionHandle(() => {
      throw SHUT_DOWN();
    });
    await expect(
      handle.pollDetached("job1:42", {
        stdoutOffset: 5,
        stderrOffset: 6,
        maxBytes: 1024,
      }),
    ).resolves.toMatchObject({
      status: "lost",
      nextStdoutOffset: 5,
      nextStderrOffset: 6,
    });
    await expect(handle.killDetached("job1:42")).resolves.toBeUndefined();
    await expect(
      handle.exec("true", { timeoutSeconds: 1 }),
    ).rejects.toMatchObject({ failureClass: "infra", status: 404 });
  });
});

describe("Modal files", () => {
  it("writes with the bytes first and reads only a size-checked file", async () => {
    const { handle, writes, sandbox } = await sessionHandle(() =>
      proc(["3\n"]),
    );
    const bytes = new Uint8Array([9]);
    await handle.writeFile("/tmp/a", bytes);
    expect(writes).toEqual([[bytes, "/tmp/a"]]);
    await expect(handle.readFile("/tmp/a", 3)).resolves.toHaveLength(3);
    // The file grew after the size probe.
    sandbox.filesystem.readBytes.mockResolvedValueOnce(new Uint8Array(4));
    await expect(handle.readFile("/tmp/a", 3)).rejects.toMatchObject({
      status: 413,
    });
  });

  it("maps a missing file to 404", async () => {
    const { handle, sandbox } = await sessionHandle(() => proc(["MISSING\n"]));
    sandbox.filesystem.readBytes.mockRejectedValueOnce(
      namedError("SandboxFilesystemNotFoundError", "path does not exist"),
    );
    await expect(handle.readFile("/tmp/none", 10)).rejects.toMatchObject({
      failureClass: "setup",
      status: 404,
    });
  });

  it("refuses an oversized archive before downloading and removes the temp file", async () => {
    const { handle, execs, sandbox } = await sessionHandle((script) =>
      script.startsWith("tar -czf") ? proc(["2048\n"]) : proc(),
    );
    await expect(handle.downloadArchive("/tmp/d", 1024)).rejects.toMatchObject({
      status: 413,
    });
    expect(sandbox.filesystem.readBytes).not.toHaveBeenCalled();
    expect(execs.at(-1)!.argv.at(-1)).toMatch(/^rm -f /);
  });
});

describe("Modal preview URLs", () => {
  it.each(["auto", "signed"] as const)(
    "signs an %s URL with a connect token",
    async (access) => {
      const { handle, sandbox } = await sessionHandle();
      await expect(handle.getPreviewUrl!(3000, { access })).resolves.toEqual({
        url: "https://abc.w.modal.host/?_modal_connect_token=header.payload.signature",
        access: "signed",
        port: 3000,
        expiresAt: null,
      });
      expect(sandbox.createConnectToken).toHaveBeenCalledWith({ port: 3000 });
    },
  );

  it("rejects public access, bad ports and non-HTTPS URLs", async () => {
    const { handle, sandbox } = await sessionHandle();
    await expect(
      handle.getPreviewUrl!(3000, { access: "public" }),
    ).rejects.toMatchObject({ status: 422, code: "preview_unsupported" });
    await expect(handle.getPreviewUrl!(70_000)).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      handle.getPreviewUrl!(3000, { signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(sandbox.createConnectToken).not.toHaveBeenCalled();
    sandbox.createConnectToken.mockResolvedValueOnce({
      url: "http://abc.w.modal.host/",
      token: "t",
    });
    await expect(handle.getPreviewUrl!(3000)).rejects.toMatchObject({
      status: 502,
    });
  });

  it("keeps connect tokens out of preview error text", () => {
    const text = redactPreviewErrorText(
      'GET https://abc.w.modal.host/?_modal_connect_token=aaa.bbb.ccc failed {"_modal_connect_token":"ddd.eee.fff"}',
    );
    expect(text).not.toMatch(/aaa|ddd/);
  });
});

describe("classifyModalError", () => {
  it.each([
    [namedError("InvalidError", "bad"), "setup", 400],
    [namedError("SandboxFilesystemNotADirectoryError", "x"), "command", 400],
    [namedError("SandboxTimeoutError", "x"), "infra", 408],
    [new Error("Profile is missing credentials"), "setup", 401],
    [new Error("socket hang up"), "infra", undefined],
    [grpcError(9, "Sandbox has already finished"), "infra", 404],
  ])("classifies %s", (error, failureClass, status) => {
    expect(classifyModalError(error)).toMatchObject({ failureClass, status });
  });

  it("rethrows an abort", () => {
    const abort = new DOMException("x", "AbortError");
    expect(() => classifyModalError(abort)).toThrow(abort);
  });
});

describe("Modal exec hardening", () => {
  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["0", 0],
    ["-5", -5],
  ])(
    "always passes a finite positive multiple-of-1000 timeoutMs for %s timeoutSeconds",
    async (_label, timeoutSeconds) => {
      const { handle, execs } = await sessionHandle(() => proc());
      await handle.exec("true", { timeoutSeconds });
      const timeoutMs = execs[0].params?.timeoutMs;
      expect(timeoutMs).toBeDefined();
      expect(Number.isFinite(timeoutMs)).toBe(true);
      expect(timeoutMs!).toBeGreaterThan(0);
      expect(timeoutMs! % 1000).toBe(0);
    },
  );

  it("stops forwarding stdout/stderr chunks after the caller aborts", async () => {
    let releaseExec!: (proc: ModalProcessLike) => void;
    const { handle } = await sessionHandle(
      () =>
        new Promise<ModalProcessLike>((resolve) => {
          releaseExec = resolve;
        }),
    );
    const controller = new AbortController();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const pending = handle.exec("sleep 9", {
      timeoutSeconds: 30,
      signal: controller.signal,
      onStdout: (chunk) => stdout.push(chunk),
      onStderr: (chunk) => stderr.push(chunk),
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 408 });

    // The late-resolving exec must not forward chunks or leak rejections.
    releaseExec(proc(["late-out"], ["late-err"], 0));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stdout).toEqual([]);
    expect(stderr).toEqual([]);
  });

  it("kills the guest process group via PID file when aborted mid-exec", async () => {
    const { handle, execs } = await sessionHandle((script) => {
      if (script.includes("kill -TERM")) return proc();
      return proc(["partial"], [], 0);
    });
    const controller = new AbortController();
    const pending = handle.exec("sleep 9", {
      timeoutSeconds: 30,
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 408 });

    await vi.waitFor(() => {
      const killExec = execs.find((entry) =>
        (entry.argv[entry.argv.length - 1] ?? "").includes("kill -TERM"),
      );
      expect(killExec).toBeDefined();
    });
    const killEntry = execs.find((entry) =>
      (entry.argv[entry.argv.length - 1] ?? "").includes("kill -TERM"),
    )!;
    const killScript = killEntry.argv[killEntry.argv.length - 1];
    expect(killScript).toContain("kill -KILL");
    expect(killScript).toContain("rm -f");
    expect(killScript).toContain("/tmp/.kubik-pgid-");
  });

  it("does not schedule a backstop timer after abort while exec is pending", async () => {
    const { handle, execs } = await sessionHandle(
      () => new Promise<ModalProcessLike>(() => {}),
    );
    const controller = new AbortController();
    const pending = handle.exec("sleep 9", {
      timeoutSeconds: 30,
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 408 });

    // Only the initial exec and the best-effort kill exec may exist; no
    // backstop timer may fire later to trigger additional execs.
    const countAfterAbort = execs.length;
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(execs.length).toBe(countAfterAbort);
  });
});

describe("Modal detached poll fail-closed", () => {
  it("generates a BusyBox-safe poll script with tail/head fallback", async () => {
    const { handle, execs } = await sessionHandle((script) => {
      if (script.includes("STATUS")) {
        return proc(["STATUS running\nOUT 0 \nERR 0 \n"]);
      }
      return proc();
    });
    await handle.pollDetached("job1:42", {
      stdoutOffset: 0,
      stderrOffset: 0,
      maxBytes: 1024,
    });
    const pollScript = execs[0].argv[execs[0].argv.length - 1];
    expect(pollScript).toContain("tail -c +");
    expect(pollScript).toContain("head -c");
    expect(pollScript).toContain("dd iflag=skip_bytes,count_bytes");
  });

  it("fails closed with 502 infra on a non-zero probe exit code", async () => {
    const { handle } = await sessionHandle(() =>
      proc(["STATUS running\nOUT 0 \nERR 0 \n"], ["probe failed"], 1),
    );
    await expect(
      handle.pollDetached("job1:42", {
        stdoutOffset: 0,
        stderrOffset: 0,
        maxBytes: 1024,
      }),
    ).rejects.toMatchObject({
      providerId: "modal",
      failureClass: "infra",
      status: 502,
    });
  });

  it.each([
    ["missing STATUS", "OUT 0 \nERR 0 \n"],
    ["missing OUT", "STATUS running\nERR 0 \n"],
    ["missing ERR", "STATUS running\nOUT 0 \n"],
    ["non-numeric OUT count", "STATUS running\nOUT abc \nERR 0 \n"],
    ["non-numeric ERR count", "STATUS running\nOUT 0 \nERR xyz \n"],
    ["empty slice with unread bytes", "STATUS running\nOUT 100 \nERR 0 \n"],
  ])("fails closed with 502 infra on %s", async (_label, stdout) => {
    const { handle } = await sessionHandle(() => proc([stdout]));
    await expect(
      handle.pollDetached("job1:42", {
        stdoutOffset: 0,
        stderrOffset: 0,
        maxBytes: 1024,
      }),
    ).rejects.toMatchObject({
      providerId: "modal",
      failureClass: "infra",
      status: 502,
    });
  });
});

describe("Modal modalEnvironment-only credentials", () => {
  const env = { MODAL_TOKEN_ID: "ak-env", MODAL_TOKEN_SECRET: "as-env" };

  it("rejects modalEnvironment without a BYOK pair and never falls back to env tokens", async () => {
    const factory = vi.fn();
    const adapter = createModalAdapter(factory, env);
    const envOnly = { modalEnvironment: "attacker-workspace" };

    expect(adapter.configured(envOnly)).toBe(false);
    expect(isProviderConfiguredWithEnv("modal", envOnly, env)).toBe(false);
    await expect(
      adapter.create(
        { runId: "r", attemptNumber: 1, timeoutSeconds: 10 },
        envOnly,
      ),
    ).rejects.toMatchObject({ status: 401, failureClass: "setup" });
    await expect(
      adapter.createSessionSandbox!(
        { sessionId: "s", ttlSeconds: 60, maxTtlSeconds: 60, attemptNumber: 1 },
        envOnly,
      ),
    ).rejects.toMatchObject({ status: 401, failureClass: "setup" });
    await expect(adapter.killByRef("sb-test", envOnly)).rejects.toMatchObject({
      status: 401,
    });
    expect(factory).not.toHaveBeenCalled();
  });
});
