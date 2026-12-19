import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../_generated/server";
import { PROVIDER_CATALOG, isProviderConfigured } from "./registry";
import { ProviderAdapterError } from "./adapter";
import { DEFAULT_ROUTING_CHAIN } from "../routing/engine";
import {
  buildLuxorClientOptions,
  classifyLuxorError,
  createLuxorAdapter,
  LUXOR_DESCRIPTOR,
  type LuxorClientFactory,
  type LuxorClientLike,
  type LuxorCreateOptionsLike,
  type LuxorExecOptionsLike,
  type LuxorExecResultLike,
  type LuxorSessionLike,
  type ResolvedLuxorCredentials,
} from "./luxor";

const mutableEnv = env as Record<string, string | undefined>;
const ORIGINAL_LUXOR_KEY = mutableEnv.LUXOR_API_KEY;

afterEach(() => {
  if (ORIGINAL_LUXOR_KEY === undefined) {
    delete mutableEnv.LUXOR_API_KEY;
  } else {
    mutableEnv.LUXOR_API_KEY = ORIGINAL_LUXOR_KEY;
  }
});

describe("Luxor registration", () => {
  it("publishes the catalog entry from Luxor's list price and the research baselines", () => {
    expect(PROVIDER_CATALOG.find((p) => p.id === "luxor")).toEqual({
      id: "luxor",
      name: "Luxor",
      kind: "real",
      capabilities: ["pause", "background", "custom-image"],
      pricing: {
        vcpuHourUsd: 0.0504,
        gbHourUsd: 0.0162,
        hourlyUsd: 0.0666,
        billingModel: "allocated",
      },
      defaultSize: { vcpu: 1, memoryGb: 1 },
      baselineBootMs: 3500,
      baselineExecMs: 230,
    });
    expect(LUXOR_DESCRIPTOR.id).toBe("luxor");
  });

  it("ends the default routing chain with luxor", () => {
    expect(DEFAULT_ROUTING_CHAIN).toEqual([
      "daytona",
      "blaxel",
      "instabox",
      "boxd",
      "luxor",
    ]);
  });

  it("is configured from the BYOK key or LUXOR_API_KEY, and byokOnly never falls back to the env key", () => {
    delete mutableEnv.LUXOR_API_KEY;
    const adapter = createLuxorAdapter();

    expect(adapter.configured()).toBe(false);
    expect(isProviderConfigured("luxor")).toBe(false);
    expect(adapter.configured({ luxorApiKey: "lx_user" })).toBe(true);
    expect(adapter.configured({ luxorApiKey: "   " })).toBe(false);

    mutableEnv.LUXOR_API_KEY = "lx_shared";
    expect(adapter.configured()).toBe(true);
    expect(isProviderConfigured("luxor")).toBe(true);
    expect(adapter.configured({ byokOnly: true })).toBe(false);
    expect(isProviderConfigured("luxor", { byokOnly: true })).toBe(false);
    expect(
      adapter.configured({ byokOnly: true, luxorApiKey: "lx_user" }),
    ).toBe(true);
  });
});

interface FakeExecCall {
  command: string;
  options: LuxorExecOptionsLike | undefined;
}

interface FakeLuxor {
  client: LuxorClientLike;
  session: LuxorSessionLike;
  createCalls: LuxorCreateOptionsLike[];
  execCalls: FakeExecCall[];
  factoryCalls: ResolvedLuxorCredentials[];
  sessionClose: ReturnType<typeof vi.fn>;
  clientClose: ReturnType<typeof vi.fn>;
  getCalls: string[];
  factory: LuxorClientFactory;
}

function okResult(
  overrides: Partial<LuxorExecResultLike> = {},
): LuxorExecResultLike {
  return {
    status: "SUCCEEDED",
    exitCode: 0,
    stdout: new Uint8Array(),
    stderr: new Uint8Array(),
    durationMs: 12,
    ...overrides,
  };
}

function makeFakeLuxor(
  opts: {
    exec?: (
      command: string,
      options: LuxorExecOptionsLike | undefined,
    ) => Promise<LuxorExecResultLike>;
    create?: (options: LuxorCreateOptionsLike) => Promise<LuxorSessionLike>;
    get?: (id: string) => Promise<LuxorSessionLike>;
  } = {},
): FakeLuxor {
  const createCalls: LuxorCreateOptionsLike[] = [];
  const execCalls: FakeExecCall[] = [];
  const factoryCalls: ResolvedLuxorCredentials[] = [];
  const getCalls: string[] = [];
  const sessionClose = vi.fn(async () => {});
  const clientClose = vi.fn(() => {});

  const session: LuxorSessionLike = {
    id: "lx_session_1",
    exec: async (command, options) => {
      execCalls.push({ command, options });
      return opts.exec ? await opts.exec(command, options) : okResult();
    },
    close: sessionClose,
  };

  const client: LuxorClientLike = {
    create: async (options) => {
      createCalls.push(options);
      return opts.create ? await opts.create(options) : session;
    },
    get: async (id) => {
      getCalls.push(id);
      return opts.get ? await opts.get(id) : session;
    },
    close: clientClose,
  };

  return {
    client,
    session,
    createCalls,
    execCalls,
    factoryCalls,
    sessionClose,
    clientClose,
    getCalls,
    factory: async (creds) => {
      factoryCalls.push(creds);
      return client;
    },
  };
}

function namedError(name: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(`${name} from Luxor`), { name }, extra);
}

describe("Luxor one-shot Attempts", () => {
  it("creates a 1 vCPU / 1024 MB sandbox with inbound disabled, kubik tags, run metadata and a capped maxDurationMs", async () => {
    const fake = makeFakeLuxor();
    const adapter = createLuxorAdapter(fake.factory);

    const handle = await adapter.create(
      { runId: "run_luxor_1", attemptNumber: 2, timeoutSeconds: 30 },
      { luxorApiKey: "lx_user" },
    );

    expect(handle.nativeId).toBe("lx_session_1");
    expect(fake.createCalls).toHaveLength(1);
    expect(fake.createCalls[0]).toMatchObject({
      cpuCores: 1,
      memoryMb: 1024,
      allowInbound: false,
      maxDurationMs: 90_000,
      tags: ["kubik", "kubik-run"],
      metadata: { "kubik-run": "run_luxor_1", "kubik-attempt": "2" },
    });
    expect(fake.createCalls[0].name).toMatch(/^kubik-/);

    await adapter.create(
      { runId: "run_luxor_long", attemptNumber: 1, timeoutSeconds: 200_000 },
      { luxorApiKey: "lx_user" },
    );
    expect(fake.createCalls[1].maxDurationMs).toBe(86_400_000);
  });

  it("passes the BYOK key ahead of the env key, and uses LUXOR_API_KEY otherwise", async () => {
    mutableEnv.LUXOR_API_KEY = "lx_shared";
    const fake = makeFakeLuxor();
    const adapter = createLuxorAdapter(fake.factory);

    await adapter.create(
      { runId: "run_byok", attemptNumber: 1, timeoutSeconds: 10 },
      { luxorApiKey: "lx_user" },
    );
    await adapter.create({ runId: "run_env", attemptNumber: 1, timeoutSeconds: 10 });

    expect(fake.factoryCalls).toEqual([
      { apiKey: "lx_user", isByok: true },
      { apiKey: "lx_shared", isByok: false },
    ]);
  });

  it("refuses a BYOK-only create when only the shared env key is set, without building a client", async () => {
    mutableEnv.LUXOR_API_KEY = "lx_shared";
    const fake = makeFakeLuxor();
    const adapter = createLuxorAdapter(fake.factory);

    await expect(
      adapter.create(
        { runId: "run_byok_only", attemptNumber: 1, timeoutSeconds: 10 },
        { byokOnly: true },
      ),
    ).rejects.toMatchObject({
      providerId: "luxor",
      failureClass: "setup",
      status: 401,
      message: "LUXOR_API_KEY is not configured",
    });
    expect(fake.factoryCalls).toHaveLength(0);
  });

  it("runs bash -lc with the timeout budget and routes output chunks to stdout/stderr callbacks", async () => {
    const encoder = new TextEncoder();
    const fake = makeFakeLuxor({
      exec: async (_command, options) => {
        options?.onOutput?.({ data: encoder.encode("hello "), isStderr: false });
        options?.onOutput?.({ data: encoder.encode("warn\n"), isStderr: true });
        options?.onOutput?.({ data: encoder.encode("world\n"), isStderr: false });
        return okResult({
          status: "FAILED",
          exitCode: 3,
          stdout: encoder.encode("hello world\n"),
          stderr: encoder.encode("warn\n"),
          durationMs: 41,
        });
      },
    });
    const adapter = createLuxorAdapter(fake.factory);
    const handle = await adapter.create(
      { runId: "run_exec", attemptNumber: 1, timeoutSeconds: 30 },
      { luxorApiKey: "lx_user" },
    );

    const out: string[] = [];
    const err: string[] = [];
    const result = await handle.exec("echo hello world; echo warn >&2; exit 3", {
      timeoutSeconds: 5,
      onStdout: (chunk) => out.push(chunk),
      onStderr: (chunk) => err.push(chunk),
    });

    expect(fake.execCalls).toHaveLength(1);
    expect(fake.execCalls[0].command).toBe("bash");
    expect(fake.execCalls[0].options).toMatchObject({
      args: ["-lc", "echo hello world; echo warn >&2; exit 3"],
      timeoutMs: 5000,
    });
    expect(fake.execCalls[0].options?.signal).toBeInstanceOf(AbortSignal);
    expect(out.join("")).toBe("hello world\n");
    expect(err.join("")).toBe("warn\n");
    expect(result.exitCode).toBe(3);
    expect(result.stdout).toBe("hello world\n");
    expect(result.stderr).toBe("warn\n");
    expect(result.durationMs).toBeGreaterThan(0);
  });

  it("maps a TIMED_OUT result to a command failure with status 408", async () => {
    const fake = makeFakeLuxor({
      exec: async () =>
        okResult({ status: "TIMED_OUT", exitCode: -1 }),
    });
    const adapter = createLuxorAdapter(fake.factory);
    const handle = await adapter.create(
      { runId: "run_to", attemptNumber: 1, timeoutSeconds: 30 },
      { luxorApiKey: "lx_user" },
    );

    await expect(
      handle.exec("sleep 10", { timeoutSeconds: 1 }),
    ).rejects.toMatchObject({
      providerId: "luxor",
      failureClass: "command",
      status: 408,
    });
  });

  it("aborts an exec that outlives its budget 5 s after the timeout and fails it as command 408", async () => {
    vi.useFakeTimers();
    try {
      let seenSignal: AbortSignal | undefined;
      const fake = makeFakeLuxor({
        exec: (_command, options) =>
          new Promise<LuxorExecResultLike>((_resolve, reject) => {
            seenSignal = options?.signal;
            options?.signal?.addEventListener("abort", () => {
              reject(namedError("AbortError"));
            });
          }),
      });
      const adapter = createLuxorAdapter(fake.factory);
      const handle = await adapter.create(
        { runId: "run_hang", attemptNumber: 1, timeoutSeconds: 30 },
        { luxorApiKey: "lx_user" },
      );

      const pending = handle.exec("sleep 600", { timeoutSeconds: 1 });
      const assertion = expect(pending).rejects.toMatchObject({
        providerId: "luxor",
        failureClass: "command",
        status: 408,
      });

      await vi.advanceTimersByTimeAsync(5_999);
      expect(seenSignal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(seenSignal?.aborted).toBe(true);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Luxor error classification and cleanup", () => {
  it("builds client options with the explicit key, the fixed Luxor endpoint and a silent warning handler", () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const options = buildLuxorClientOptions({
        apiKey: "lx_user",
        isByok: true,
      });
      expect(options.authToken).toBe("lx_user");
      expect(options.baseUrl).toBe("https://api.luxor.ai");
      options.warningHandler({
        code: "RESTRICTED_NETWORK",
        message: "restricted",
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
  it.each([
    ["UnauthorizedError", "setup", 401],
    ["InvalidAuthTokenError", "setup", 401],
    ["MissingAuthTokenError", "setup", 401],
    ["PermissionDeniedError", "setup", 403],
    ["InvalidArgumentError", "setup", 400],
    ["InvalidResourceConfigError", "setup", 400],
    ["FileTooLargeError", "setup", 413],
    ["UnavailableError", "infra", 503],
    ["CapacityUnavailableError", "infra", 503],
    ["CapabilityUnavailableError", "infra", 501],
    ["RateLimitedError", "infra", 429],
    ["QuotaExceededError", "infra", 429],
    ["DataPlaneNotReadyError", "infra", 503],
    ["SessionExpiredError", "infra", 410],
    ["SessionTerminatedError", "infra", 410],
    ["SandboxError", "infra", undefined],
    ["TypeError", "infra", undefined],
    ["CommandTimeoutError", "command", 408],
  ] as const)("classifies %s as %s", (name, failureClass, status) => {
    const classified = classifyLuxorError(namedError(name));
    expect(classified).toBeInstanceOf(ProviderAdapterError);
    expect(classified).toMatchObject({
      providerId: "luxor",
      failureClass,
      status,
      message: `${name} from Luxor`,
    });
  });

  it("fails as setup 401 when the client constructor rejects a key without the lx_/tk_ prefix", async () => {
    const adapter = createLuxorAdapter(() => {
      throw namedError("InvalidAuthTokenError");
    });

    await expect(
      adapter.create(
        { runId: "run_badkey", attemptNumber: 1, timeoutSeconds: 10 },
        { luxorApiKey: "not-a-luxor-key" },
      ),
    ).rejects.toMatchObject({
      providerId: "luxor",
      failureClass: "setup",
      status: 401,
    });
  });

  it.each(["WaitReadyFailedError", "TemplateRuntimeFailedError"])(
    "closes the admitted sandbox carried by %s before throwing the classified error",
    async (name) => {
      const admittedClose = vi.fn(async () => {});
      const admitted: LuxorSessionLike = {
        id: "lx_admitted",
        exec: vi.fn(),
        close: admittedClose,
      };
      const fake = makeFakeLuxor({
        create: async () => {
          throw namedError(name, { session: admitted });
        },
      });
      const adapter = createLuxorAdapter(fake.factory);

      await expect(
        adapter.create(
          { runId: "run_notready", attemptNumber: 1, timeoutSeconds: 10 },
          { luxorApiKey: "lx_user" },
        ),
      ).rejects.toMatchObject({ providerId: "luxor", failureClass: "infra" });
      expect(admittedClose).toHaveBeenCalledTimes(1);
      expect(fake.clientClose).toHaveBeenCalledTimes(1);
    },
  );

  it("closes the client and classifies a create error that admitted nothing", async () => {
    const fake = makeFakeLuxor({
      create: async () => {
        throw namedError("CapacityUnavailableError");
      },
    });
    const adapter = createLuxorAdapter(fake.factory);

    await expect(
      adapter.create(
        { runId: "run_capacity", attemptNumber: 1, timeoutSeconds: 10 },
        { luxorApiKey: "lx_user" },
      ),
    ).rejects.toMatchObject({
      providerId: "luxor",
      failureClass: "infra",
      status: 503,
    });
    expect(fake.clientClose).toHaveBeenCalledTimes(1);
  });

  it("kill closes the sandbox, then the client, and treats an already-gone sandbox as closed", async () => {
    const fake = makeFakeLuxor();
    const adapter = createLuxorAdapter(fake.factory);
    const handle = await adapter.create(
      { runId: "run_kill", attemptNumber: 1, timeoutSeconds: 10 },
      { luxorApiKey: "lx_user" },
    );

    await handle.kill();
    expect(fake.sessionClose).toHaveBeenCalledTimes(1);
    expect(fake.clientClose).toHaveBeenCalledTimes(1);
    expect(fake.sessionClose.mock.invocationCallOrder[0]).toBeLessThan(
      fake.clientClose.mock.invocationCallOrder[0],
    );

    fake.sessionClose.mockRejectedValueOnce(namedError("SessionNotFoundError"));
    const second = await adapter.create(
      { runId: "run_kill_gone", attemptNumber: 1, timeoutSeconds: 10 },
      { luxorApiKey: "lx_user" },
    );
    await expect(second.kill()).resolves.toBeUndefined();
    expect(fake.clientClose).toHaveBeenCalledTimes(2);
  });

  it("killByRef closes by reference and succeeds quietly when the sandbox is already gone", async () => {
    const fake = makeFakeLuxor();
    const adapter = createLuxorAdapter(fake.factory);

    await adapter.killByRef("lx_session_1", { luxorApiKey: "lx_user" });
    expect(fake.getCalls).toEqual(["lx_session_1"]);
    expect(fake.sessionClose).toHaveBeenCalledTimes(1);
    expect(fake.clientClose).toHaveBeenCalledTimes(1);

    const gone = makeFakeLuxor({
      get: async () => {
        throw namedError("SessionNotFoundError");
      },
    });
    await expect(
      createLuxorAdapter(gone.factory).killByRef("lx_missing", {
        luxorApiKey: "lx_user",
      }),
    ).resolves.toBeUndefined();
    expect(gone.clientClose).toHaveBeenCalledTimes(1);

    const down = makeFakeLuxor({
      get: async () => {
        throw namedError("UnavailableError");
      },
    });
    await expect(
      createLuxorAdapter(down.factory).killByRef("lx_down", {
        luxorApiKey: "lx_user",
      }),
    ).rejects.toMatchObject({ failureClass: "infra", status: 503 });
    expect(down.clientClose).toHaveBeenCalledTimes(1);
  });

  it("killByRef refuses without credentials", async () => {
    delete mutableEnv.LUXOR_API_KEY;
    const fake = makeFakeLuxor();
    await expect(
      createLuxorAdapter(fake.factory).killByRef("lx_session_1"),
    ).rejects.toMatchObject({ failureClass: "setup", status: 401 });
    expect(fake.factoryCalls).toHaveLength(0);
  });
});
