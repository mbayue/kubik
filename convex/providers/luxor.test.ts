import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../_generated/server";
import { PROVIDER_CATALOG, isProviderConfigured } from "./registry";
import { ProviderAdapterError } from "./adapter";
import { DEFAULT_ROUTING_CHAIN } from "../routing/engine";
import { createTarGz, extractTarGz } from "./archive";
import {
  buildBoxdDetachedPollScript,
  buildBoxdDetachedStartScript,
} from "./boxd";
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
  type LuxorSessionCostLike,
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
      capabilities: ["ports", "pause", "background"],
      imageKind: "provider-template",
      preview: { auto: "public", signed: false, public: true },
      sizeTable: {
        default: {
          vcpu: 1,
          memoryGb: 1,
          hourlyUsd: 0.0666,
          probedAt: "2026-12-20",
        },
        sizes: {
          small: {
            vcpu: 1,
            memoryGb: 2,
            hourlyUsd: 0.0828,
            probedAt: "2026-12-21",
          },
          medium: {
            vcpu: 2,
            memoryGb: 4,
            hourlyUsd: 0.1656,
            probedAt: "2026-12-21",
          },
          large: {
            vcpu: 4,
            memoryGb: 8,
            hourlyUsd: 0.3312,
            probedAt: "2026-12-21",
          },
          xlarge: {
            vcpu: 8,
            memoryGb: 16,
            hourlyUsd: 0.6624,
            probedAt: "2026-12-21",
          },
        },
      },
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

  it("places Modal, Vercel, Sprites and Archil after Luxor in the default routing chain", () => {
    const catalogIds = PROVIDER_CATALOG.map((p) => p.id);
    expect(DEFAULT_ROUTING_CHAIN).toHaveLength(catalogIds.length);
    expect(new Set(DEFAULT_ROUTING_CHAIN).size).toBe(
      DEFAULT_ROUTING_CHAIN.length,
    );
    expect([...DEFAULT_ROUTING_CHAIN].sort()).toEqual([...catalogIds].sort());

    const luxorIndex = DEFAULT_ROUTING_CHAIN.indexOf("luxor");
    expect(luxorIndex).toBeGreaterThanOrEqual(0);
    for (const follower of ["modal", "vercel", "sprites", "archil"] as const) {
      expect(DEFAULT_ROUTING_CHAIN.indexOf(follower)).toBeGreaterThan(
        luxorIndex,
      );
    }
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
    expect(adapter.configured({ byokOnly: true, luxorApiKey: "lx_user" })).toBe(
      true,
    );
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
  sessionRelease: ReturnType<typeof vi.fn>;
  sessionRefresh: ReturnType<typeof vi.fn>;
  sessionExtend: ReturnType<typeof vi.fn>;
  clientClose: ReturnType<typeof vi.fn>;
  getCalls: string[];
  costCalls: string[];
  /** Files written through the fake, keyed by path; seeded entries are readable. */
  files: Map<string, Uint8Array>;
  fileCalls: Array<{
    op: "write" | "read" | "stat";
    path: string;
    user?: string;
  }>;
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
    cost?: (id: string) => Promise<LuxorSessionCostLike>;
    timeoutAt?: Date;
    /** Deadline the server reports on refresh(); defaults to the current timeoutAt. */
    refreshedTimeoutAt?: Date;
  } = {},
): FakeLuxor {
  const createCalls: LuxorCreateOptionsLike[] = [];
  const execCalls: FakeExecCall[] = [];
  const factoryCalls: ResolvedLuxorCredentials[] = [];
  const getCalls: string[] = [];
  const costCalls: string[] = [];
  const files = new Map<string, Uint8Array>();
  const fileCalls: FakeLuxor["fileCalls"] = [];
  const sessionClose = vi.fn(async () => {});
  const clientClose = vi.fn(() => {});
  const sessionRelease = vi.fn(() => {});

  const session: LuxorSessionLike = {
    id: "lx_session_1",
    timeoutAt: opts.timeoutAt ?? new Date(Date.now() + 30 * 60_000),
    exec: async (command, options) => {
      execCalls.push({ command, options });
      return opts.exec ? await opts.exec(command, options) : okResult();
    },
    close: sessionClose,
    release: sessionRelease,
    refresh: async () => {},
    extend: async () => {},
    writeFile: async (path, data, options) => {
      fileCalls.push({ op: "write", path, user: options?.user });
      files.set(path, data);
    },
    readFile: async (path, options) => {
      fileCalls.push({ op: "read", path, user: options?.user });
      const data = files.get(path);
      if (!data) throw namedError("FileNotFoundError");
      return data;
    },
    stat: async (path, options) => {
      fileCalls.push({ op: "stat", path, user: options?.user });
      const data = files.get(path);
      if (!data) throw namedError("FileNotFoundError");
      return { size: BigInt(data.byteLength) };
    },
  };
  const sessionRefresh = vi.fn(async () => {
    if (opts.refreshedTimeoutAt) session.timeoutAt = opts.refreshedTimeoutAt;
  });
  const sessionExtend = vi.fn(async (additionalMs: number) => {
    session.timeoutAt = new Date(session.timeoutAt.getTime() + additionalMs);
  });
  session.refresh = sessionRefresh;
  session.extend = sessionExtend;

  const client: LuxorClientLike = {
    create: async (options) => {
      createCalls.push(options);
      return opts.create ? await opts.create(options) : session;
    },
    get: async (id) => {
      getCalls.push(id);
      return opts.get ? await opts.get(id) : session;
    },
    getSessionCost: async (id) => {
      costCalls.push(id);
      if (opts.cost) return await opts.cost(id);
      return { status: "FINAL", totalUsd: "0", billedRunningSeconds: 0 };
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
    sessionRelease,
    sessionRefresh,
    sessionExtend,
    clientClose,
    getCalls,
    costCalls,
    files,
    fileCalls,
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
    await adapter.create({
      runId: "run_env",
      attemptNumber: 1,
      timeoutSeconds: 10,
    });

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
        options?.onOutput?.({
          data: encoder.encode("hello "),
          isStderr: false,
        });
        options?.onOutput?.({ data: encoder.encode("warn\n"), isStderr: true });
        options?.onOutput?.({
          data: encoder.encode("world\n"),
          isStderr: false,
        });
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
    const result = await handle.exec(
      "echo hello world; echo warn >&2; exit 3",
      {
        timeoutSeconds: 5,
        onStdout: (chunk) => out.push(chunk),
        onStderr: (chunk) => err.push(chunk),
      },
    );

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
      exec: async () => okResult({ status: "TIMED_OUT", exitCode: -1 }),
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
    ["FileNotFoundError", "setup", 404],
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
        ...makeFakeLuxor().session,
        id: "lx_admitted",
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

  it("retries closing an admitted sandbox when the first close attempts fail", async () => {
    const admittedClose = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(namedError("UnavailableError"))
      .mockRejectedValueOnce(namedError("UnavailableError"))
      .mockResolvedValueOnce(undefined);
    const admitted: LuxorSessionLike = {
      ...makeFakeLuxor().session,
      id: "lx_admitted_flaky",
      close: admittedClose,
    };
    const fake = makeFakeLuxor({
      create: async () => {
        throw namedError("WaitReadyFailedError", { session: admitted });
      },
    });
    const adapter = createLuxorAdapter(fake.factory);

    await expect(
      adapter.create(
        { runId: "run_flakyclose", attemptNumber: 1, timeoutSeconds: 10 },
        { luxorApiKey: "lx_user" },
      ),
    ).rejects.toMatchObject({ providerId: "luxor", failureClass: "infra" });
    expect(admittedClose).toHaveBeenCalledTimes(3);
  });

  it("stops after three close attempts and still throws the original create error", async () => {
    const admittedClose = vi.fn(async () => {
      throw namedError("UnavailableError");
    });
    const admitted: LuxorSessionLike = {
      ...makeFakeLuxor().session,
      id: "lx_admitted_stuck",
      close: admittedClose,
    };
    const fake = makeFakeLuxor({
      create: async () => {
        throw namedError("WaitReadyFailedError", { session: admitted });
      },
    });
    const adapter = createLuxorAdapter(fake.factory);

    await expect(
      adapter.create(
        { runId: "run_stuckclose", attemptNumber: 1, timeoutSeconds: 10 },
        { luxorApiKey: "lx_user" },
      ),
    ).rejects.toMatchObject({
      providerId: "luxor",
      failureClass: "infra",
      message: expect.stringContaining("WaitReadyFailedError"),
    });
    expect(admittedClose).toHaveBeenCalledTimes(3);
    expect(fake.clientClose).toHaveBeenCalledTimes(1);
  });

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

  it("kill and killByRef resolve quietly when close throws Luxor's terminal 410 errors", async () => {
    for (const name of ["SessionTerminatedError", "SessionExpiredError"]) {
      const fake = makeFakeLuxor();
      const adapter = createLuxorAdapter(fake.factory);
      const handle = await adapter.create(
        { runId: `run_kill_${name}`, attemptNumber: 1, timeoutSeconds: 10 },
        { luxorApiKey: "lx_user" },
      );

      fake.sessionClose.mockRejectedValueOnce(namedError(name));
      await expect(handle.kill()).resolves.toBeUndefined();
      expect(fake.clientClose).toHaveBeenCalledTimes(1);

      fake.sessionClose.mockRejectedValueOnce(namedError(name));
      await expect(
        adapter.killByRef("lx_session_1", { luxorApiKey: "lx_user" }),
      ).resolves.toBeUndefined();
      expect(fake.clientClose).toHaveBeenCalledTimes(2);
    }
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

describe("Luxor Sessions", () => {
  const sessionSpec = (ttlSeconds: number) => ({
    sessionId: "sess_luxor_1",
    ttlSeconds,
    maxTtlSeconds: 86_400,
    attemptNumber: 1,
  });

  async function openSession(fake: FakeLuxor, ttlSeconds = 3600) {
    const adapter = createLuxorAdapter(fake.factory);
    return await adapter.createSessionSandbox!(sessionSpec(ttlSeconds), {
      luxorApiKey: "lx_user",
    });
  }

  it("creates a session sandbox with kubik-session tags, Session metadata and maxDurationMs = TTL + margin capped at 24 h", async () => {
    const fake = makeFakeLuxor();

    const handle = await openSession(fake, 3600);
    await openSession(fake, 90_000);

    expect(handle.nativeId).toBe("lx_session_1");
    expect(fake.createCalls[0]).toMatchObject({
      cpuCores: 1,
      memoryMb: 1024,
      allowInbound: true,
      maxDurationMs: 3_720_000,
      tags: ["kubik", "kubik-session"],
      metadata: { "kubik-session": "sess_luxor_1", "kubik-attempt": "1" },
    });
    expect(fake.createCalls[1].maxDurationMs).toBe(86_400_000);
  });

  it("maps each size entry to Luxor cpuCores and memoryMb for Run and Session creates", async () => {
    const sizes = [
      {
        vcpu: 1,
        memoryGb: 2,
        hourlyUsd: 0.0834,
        probedAt: "2026-12-21",
      },
      {
        vcpu: 2,
        memoryGb: 4,
        hourlyUsd: 0.1668,
        probedAt: "2026-12-21",
      },
      {
        vcpu: 4,
        memoryGb: 8,
        hourlyUsd: 0.3336,
        probedAt: "2026-12-21",
      },
      {
        vcpu: 8,
        memoryGb: 16,
        hourlyUsd: 0.6672,
        probedAt: "2026-12-21",
      },
    ];
    const fake = makeFakeLuxor();
    const adapter = createLuxorAdapter(fake.factory);
    const creds = { luxorApiKey: "lx_user" };

    for (const size of sizes) {
      await adapter.create(
        { runId: "run_sized", attemptNumber: 1, timeoutSeconds: 30, size },
        creds,
      );
      expect(fake.createCalls.at(-1)).toMatchObject({
        cpuCores: size.vcpu,
        memoryMb: size.memoryGb * 1024,
      });

      await adapter.createSessionSandbox!(
        { ...sessionSpec(3600), size },
        creds,
      );
      expect(fake.createCalls.at(-1)).toMatchObject({
        cpuCores: size.vcpu,
        memoryMb: size.memoryGb * 1024,
      });
    }
  });

  it("classifies a create-time size rejection as infra for Run and Session", async () => {
    const fake = makeFakeLuxor({
      create: async () => {
        throw Object.assign(new Error("requested size is not allowed"), {
          name: "InvalidResourceConfigError",
        });
      },
    });
    const adapter = createLuxorAdapter(fake.factory);
    const size = {
      vcpu: 2,
      memoryGb: 4,
      hourlyUsd: 0.1668,
      probedAt: "2026-12-21",
    };
    const creds = { luxorApiKey: "lx_user" };

    await expect(
      adapter.create(
        { runId: "run_rejected", attemptNumber: 1, timeoutSeconds: 30, size },
        creds,
      ),
    ).rejects.toMatchObject({ failureClass: "infra", status: 400 });
    await expect(
      adapter.createSessionSandbox!({ ...sessionSpec(3600), size }, creds),
    ).rejects.toMatchObject({ failureClass: "infra", status: 400 });
  });

  it("runs foreground Session Commands through bash -lc and passes cwd through", async () => {
    const fake = makeFakeLuxor();
    const handle = await openSession(fake);

    await handle.exec("ls", { timeoutSeconds: 10, cwd: "/tmp/app" });
    await handle.exec("pwd", { timeoutSeconds: 10 });

    expect(fake.execCalls[0].options).toMatchObject({
      args: ["-lc", "ls"],
      cwd: "/tmp/app",
      timeoutMs: 10_000,
    });
    expect(fake.execCalls[1].options).not.toHaveProperty("cwd");
  });

  it("passes user tenki on every file call and round-trips a /tmp file", async () => {
    const fake = makeFakeLuxor();
    const handle = await openSession(fake);
    const bytes = new TextEncoder().encode("kubik-session-smoke-ok\n");

    await handle.writeFile("/tmp/a.txt", bytes);
    const read = await handle.readFile("/tmp/a.txt", 1024);

    expect(new TextDecoder().decode(read)).toBe("kubik-session-smoke-ok\n");
    expect(fake.fileCalls.length).toBeGreaterThanOrEqual(2);
    for (const call of fake.fileCalls) {
      expect(call).toMatchObject({ path: "/tmp/a.txt", user: "tenki" });
    }
  });

  it("rejects a file read above maxBytes with 413 before reading it", async () => {
    const fake = makeFakeLuxor();
    fake.files.set("/tmp/big.bin", new Uint8Array(2048));
    const handle = await openSession(fake);

    await expect(handle.readFile("/tmp/big.bin", 1024)).rejects.toMatchObject({
      providerId: "luxor",
      failureClass: "setup",
      status: 413,
    });
    expect(fake.fileCalls.some((call) => call.op === "read")).toBe(false);
  });

  it("maps a missing file to setup 404", async () => {
    const fake = makeFakeLuxor();
    const handle = await openSession(fake);

    await expect(
      handle.readFile("/tmp/missing.txt", 1024),
    ).rejects.toMatchObject({
      providerId: "luxor",
      failureClass: "setup",
      status: 404,
    });
  });

  it("uploads a tar.gz by writing a /tmp temp file as tenki, extracting it with tar, then removing the temp file", async () => {
    const fake = makeFakeLuxor();
    const handle = await openSession(fake);
    const tarGz = await createTarGz([
      { path: "hello.txt", bytes: new TextEncoder().encode("hi\n") },
    ]);

    await handle.uploadArchive("/tmp/app", tarGz);

    const write = fake.fileCalls.find((call) => call.op === "write");
    expect(write?.path).toMatch(/^\/tmp\/kubik-arc-[0-9a-f-]+\.tar\.gz$/);
    expect(write?.user).toBe("tenki");
    const written = await extractTarGz(fake.files.get(write!.path)!, 64 * 1024);
    expect(written.map((entry) => entry.path)).toEqual(["hello.txt"]);
    const scripts = fake.execCalls.map((call) => call.options?.args?.[1] ?? "");
    expect(scripts[0]).toBe(
      `mkdir -p '/tmp/app' && tar -xzf '${write!.path}' -C '/tmp/app'`,
    );
    expect(scripts[1]).toBe(`rm -f '${write!.path}'`);
  });

  it("fails an upload whose tar exits non-zero as setup 400 and still removes the temp file", async () => {
    const fake = makeFakeLuxor({
      exec: async (_command, options) =>
        options?.args?.[1]?.includes("tar -xzf")
          ? okResult({
              status: "FAILED",
              exitCode: 2,
              stderr: new TextEncoder().encode("tar: bad"),
            })
          : okResult(),
    });
    const handle = await openSession(fake);
    const tarGz = await createTarGz([
      { path: "a", bytes: new Uint8Array([1]) },
    ]);

    await expect(handle.uploadArchive("/tmp/app", tarGz)).rejects.toMatchObject(
      {
        failureClass: "setup",
        status: 400,
        message: "tar: bad",
      },
    );
    expect(fake.execCalls.at(-1)?.options?.args?.[1]).toMatch(
      /^rm -f '\/tmp\/kubik-arc-/,
    );
  });

  it("downloads a tar.gz by packing it into a /tmp temp file and reading it back as tenki", async () => {
    const tarGz = await createTarGz([
      { path: "out.txt", bytes: new TextEncoder().encode("result\n") },
    ]);
    const fake: FakeLuxor = makeFakeLuxor({
      exec: async (_command, options) => {
        const script = options?.args?.[1] ?? "";
        const tmp = /tar -czf '([^']+)'/.exec(script)?.[1];
        if (tmp) {
          fake.files.set(tmp, tarGz);
          return okResult({
            stdout: new TextEncoder().encode(`${tarGz.byteLength}\n`),
          });
        }
        return okResult();
      },
    });
    const handle = await openSession(fake);

    const bytes = await handle.downloadArchive("/tmp/app", 1024 * 1024);

    expect(bytes).toEqual(tarGz);
    const scripts = fake.execCalls.map((call) => call.options?.args?.[1] ?? "");
    expect(scripts[0]).toMatch(
      /^tar -czf '\/tmp\/kubik-arc-[0-9a-f-]+\.tar\.gz' -C '\/tmp\/app' \. && wc -c < '\/tmp\/kubik-arc-[0-9a-f-]+\.tar\.gz'$/,
    );
    expect(scripts.at(-1)).toMatch(/^rm -f '\/tmp\/kubik-arc-/);
    const read = fake.fileCalls.find((call) => call.op === "read");
    expect(read?.user).toBe("tenki");
  });

  it("rejects an archive above maxBytes with 413 before reading it", async () => {
    const fake = makeFakeLuxor({
      exec: async (_command, options) =>
        options?.args?.[1]?.startsWith("tar -czf")
          ? okResult({ stdout: new TextEncoder().encode("5000000\n") })
          : okResult(),
    });
    const handle = await openSession(fake);

    await expect(
      handle.downloadArchive("/tmp/app", 1024),
    ).rejects.toMatchObject({
      failureClass: "setup",
      status: 413,
    });
    expect(fake.fileCalls.some((call) => call.op === "read")).toBe(false);
    expect(fake.execCalls.at(-1)?.options?.args?.[1]).toMatch(
      /^rm -f '\/tmp\/kubik-arc-/,
    );
  });

  it("starts a detached command with the Boxd start script under /tmp/.kubik-jobs and returns a <token>:<pid> ref", async () => {
    const fake = makeFakeLuxor({
      exec: async () =>
        okResult({ stdout: new TextEncoder().encode("4242\n") }),
    });
    const handle = await openSession(fake);

    const started = await handle.startDetached("sleep 20; exit 3", {
      cwd: "/tmp/app",
      cmdId: "cmd_abc-123",
    });

    expect(started).toEqual({
      remoteCommandRef: "cmd_abc-123:4242",
      pid: 4242,
    });
    expect(fake.execCalls[0].options?.args).toEqual([
      "-lc",
      buildBoxdDetachedStartScript(
        "/tmp/.kubik-jobs/cmd_abc-123",
        "sleep 20; exit 3",
        "/tmp/app",
      ),
    ]);
    expect(fake.execCalls[0].options?.args?.[1]).toContain("setsid -f");
  });

  it("fails a detached start that exits non-zero or prints no PID as infra", async () => {
    const failing = makeFakeLuxor({
      exec: async () =>
        okResult({
          status: "FAILED",
          exitCode: 1,
          stderr: new TextEncoder().encode("job failed to start"),
        }),
    });
    await expect(
      (await openSession(failing)).startDetached("true"),
    ).rejects.toMatchObject({
      failureClass: "infra",
      message: "job failed to start",
    });

    const noPid = makeFakeLuxor({
      exec: async () =>
        okResult({ stdout: new TextEncoder().encode("nope\n") }),
    });
    await expect(
      (await openSession(noPid)).startDetached("true"),
    ).rejects.toMatchObject({ failureClass: "infra" });
  });

  it("polls a detached command with the Boxd poll script and reports its output and real exit code", async () => {
    const encoder = new TextEncoder();
    const out = Buffer.from("done\n").toString("base64");
    const err = Buffer.from("oops\n").toString("base64");
    const fake = makeFakeLuxor({
      exec: async () =>
        okResult({
          stdout: encoder.encode(
            `STATUS exited 3\nOUT 5 ${out}\nERR 5 ${err}\n`,
          ),
        }),
    });
    const handle = await openSession(fake);

    const polled = await handle.pollDetached("cmd_abc-123:4242", {
      stdoutOffset: 0,
      stderrOffset: 0,
      maxBytes: 65536,
    });

    expect(polled).toEqual({
      status: "exited",
      exitCode: 3,
      stdoutChunk: "done\n",
      stderrChunk: "oops\n",
      nextStdoutOffset: 5,
      nextStderrOffset: 5,
    });
    expect(fake.execCalls[0].options?.args?.[1]).toBe(
      buildBoxdDetachedPollScript("/tmp/.kubik-jobs/cmd_abc-123", 0, 0, 65536),
    );
  });

  it("polls a malformed command ref as lost without running anything", async () => {
    const fake = makeFakeLuxor();
    const handle = await openSession(fake);

    const polled = await handle.pollDetached("../etc:1", {
      stdoutOffset: 7,
      stderrOffset: 2,
      maxBytes: 1024,
    });

    expect(polled).toEqual({
      status: "lost",
      stdoutChunk: "",
      stderrChunk: "",
      nextStdoutOffset: 7,
      nextStderrOffset: 2,
    });
    expect(fake.execCalls).toHaveLength(0);
  });

  it("polls as lost when the sandbox is gone", async () => {
    const fake = makeFakeLuxor({
      exec: async () => {
        throw namedError("SessionNotFoundError");
      },
    });
    const handle = await openSession(fake);

    await expect(
      handle.pollDetached("cmd_abc-123:4242", {
        stdoutOffset: 0,
        stderrOffset: 0,
        maxBytes: 1024,
      }),
    ).resolves.toMatchObject({ status: "lost" });
  });

  it("cancels a detached command by signalling its whole process group", async () => {
    const fake = makeFakeLuxor();
    const handle = await openSession(fake);

    await handle.killDetached("cmd_abc-123:4242");
    await handle.killDetached("cmd_abc-123:not-a-pid");

    expect(fake.execCalls).toHaveLength(1);
    expect(fake.execCalls[0].options?.args?.[1]).toBe(
      "kill -TERM -- -4242 2>/dev/null || true; sleep 0.2; kill -KILL -- -4242 2>/dev/null || true",
    );
  });

  it("renewTtl re-reads timeoutAt and extends Luxor's deadline only by the missing amount", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-20T00:00:00Z"));
      const tenMinutes = new Date(Date.now() + 600_000);
      const fake = makeFakeLuxor({
        timeoutAt: new Date(Date.now() + 60_000),
        refreshedTimeoutAt: tenMinutes,
      });
      const handle = await openSession(fake);

      const renewed = await handle.renewTtl(3600);

      expect(fake.sessionRefresh).toHaveBeenCalledTimes(1);
      expect(fake.sessionExtend).toHaveBeenCalledTimes(1);
      expect(fake.sessionExtend).toHaveBeenCalledWith(3_120_000);
      expect(fake.sessionRefresh.mock.invocationCallOrder[0]).toBeLessThan(
        fake.sessionExtend.mock.invocationCallOrder[0],
      );
      expect(renewed.providerRenewed).toBe(true);
      expect(fake.session.timeoutAt.getTime()).toBe(Date.now() + 3_720_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("renewTtl skips extend when Luxor's deadline is already late enough and still reports providerRenewed", async () => {
    const twoHours = new Date(Date.now() + 2 * 3_600_000);
    const fake = makeFakeLuxor({
      timeoutAt: twoHours,
      refreshedTimeoutAt: twoHours,
    });
    const handle = await openSession(fake);

    const renewed = await handle.renewTtl(600);

    expect(fake.sessionExtend).not.toHaveBeenCalled();
    expect(renewed.providerRenewed).toBe(true);
  });

  it("kill terminates the session sandbox and closes the client", async () => {
    const fake = makeFakeLuxor();
    const handle = await openSession(fake);

    await handle.kill();

    expect(fake.sessionClose).toHaveBeenCalledTimes(1);
    expect(fake.clientClose).toHaveBeenCalledTimes(1);
  });

  it("connectSessionSandbox reaches the same sandbox via client.get from a fresh client, and dispose never terminates it", async () => {
    const fake = makeFakeLuxor();
    const adapter = createLuxorAdapter(fake.factory);

    const handle = await adapter.connectSessionSandbox!("lx_session_1", {
      luxorApiKey: "lx_user",
    });
    await handle.exec("true", { timeoutSeconds: 5 });
    await handle.dispose!();

    expect(fake.factoryCalls).toEqual([{ apiKey: "lx_user", isByok: true }]);
    expect(fake.getCalls).toEqual(["lx_session_1"]);
    expect(handle.nativeId).toBe("lx_session_1");
    expect(fake.execCalls).toHaveLength(1);
    expect(fake.sessionRelease).toHaveBeenCalledTimes(1);
    expect(fake.clientClose).toHaveBeenCalledTimes(1);
    expect(fake.sessionClose).not.toHaveBeenCalled();
    expect(fake.createCalls).toHaveLength(0);
  });

  it("connectSessionSandbox classifies a gone sandbox and closes the client", async () => {
    const fake = makeFakeLuxor({
      get: async () => {
        throw namedError("SessionNotFoundError");
      },
    });

    await expect(
      createLuxorAdapter(fake.factory).connectSessionSandbox!("lx_gone", {
        luxorApiKey: "lx_user",
      }),
    ).rejects.toMatchObject({
      providerId: "luxor",
      failureClass: "infra",
      status: 404,
    });
    expect(fake.clientClose).toHaveBeenCalledTimes(1);
  });

  it.each([
    [
      "FINAL",
      { status: "FINAL", totalUsd: "0.0123", billedRunningSeconds: 400 },
      { costUsd: 0.0123, exact: true, runningSeconds: 400, currency: "USD" },
    ],
    [
      "ACCRUING with billed seconds",
      { status: "ACCRUING", totalUsd: "0.000518", billedRunningSeconds: 37 },
      { costUsd: 0.000518, exact: false, runningSeconds: 37, currency: "USD" },
    ],
    [
      "ACCRUING with zero billed seconds",
      { status: "ACCRUING", totalUsd: "0", billedRunningSeconds: 0 },
      null,
    ],
    ["UNAVAILABLE", { status: "UNAVAILABLE", billedRunningSeconds: 0 }, null],
    [
      "FINAL without a total",
      { status: "FINAL", billedRunningSeconds: 12 },
      null,
    ],
  ] as const)("getUsageByRef maps %s", async (_label, cost, expected) => {
    const fake = makeFakeLuxor({ cost: async () => ({ ...cost }) });

    const usage = await createLuxorAdapter(fake.factory).getUsageByRef!(
      "lx_session_1",
      { luxorApiKey: "lx_user" },
    );

    expect(usage).toEqual(expected);
    expect(fake.costCalls).toEqual(["lx_session_1"]);
    expect(fake.clientClose).toHaveBeenCalledTimes(1);
  });

  it("getUsageByRef returns null on an error or without credentials", async () => {
    const fake = makeFakeLuxor({
      cost: async () => {
        throw namedError("UnavailableError");
      },
    });
    await expect(
      createLuxorAdapter(fake.factory).getUsageByRef!("lx_session_1", {
        luxorApiKey: "lx_user",
      }),
    ).resolves.toBeNull();
    expect(fake.clientClose).toHaveBeenCalledTimes(1);

    delete mutableEnv.LUXOR_API_KEY;
    const noKey = makeFakeLuxor();
    await expect(
      createLuxorAdapter(noKey.factory).getUsageByRef!("lx_session_1"),
    ).resolves.toBeNull();
    expect(noKey.factoryCalls).toHaveLength(0);
  });
});

describe("Luxor preview URLs", () => {
  const sessionSpec = (ttlSeconds: number) => ({
    sessionId: "sess_luxor_preview",
    ttlSeconds,
    maxTtlSeconds: 86_400,
    attemptNumber: 1,
  });

  const openWithExpose = async (exposePort: LuxorSessionLike["exposePort"]) => {
    const fake = makeFakeLuxor();
    fake.session.exposePort = exposePort;
    const adapter = createLuxorAdapter(fake.factory);
    const handle = await adapter.createSessionSandbox!(sessionSpec(3600), {
      luxorApiKey: "lx_user",
    });
    return { handle, fake };
  };

  it("auto and public expose the port publicly with the clamped TTL and exact expiry", async () => {
    const exposePort = vi.fn(
      async (port: number, _options?: { ttlMs?: number }) => ({
        port,
        previewUrl: "https://kubik-lx.preview.app/",
        expiresAt: new Date("2026-12-24T12:15:00.000Z"),
      }),
    );
    const { handle } = await openWithExpose(exposePort);

    const auto = await handle.getPreviewUrl!(8787);
    expect(exposePort).toHaveBeenLastCalledWith(8787, { ttlMs: 900_000 });
    expect(auto).toEqual({
      url: "https://kubik-lx.preview.app/",
      expiresAt: new Date("2026-12-24T12:15:00.000Z").getTime(),
      access: "public",
      port: 8787,
    });

    await handle.getPreviewUrl!(8787, { access: "public", ttlSeconds: 10 });
    expect(exposePort).toHaveBeenLastCalledWith(8787, { ttlMs: 60_000 });
    await handle.getPreviewUrl!(8787, { access: "public", ttlSeconds: 9000 });
    expect(exposePort).toHaveBeenLastCalledWith(8787, { ttlMs: 3_600_000 });
  });

  it("falls back to the requested TTL when Luxor omits expiresAt", async () => {
    const exposePort = vi.fn(async (port: number) => ({
      port,
      previewUrl: "https://kubik-lx.preview.app/",
    }));
    const { handle } = await openWithExpose(exposePort);
    const before = Date.now();
    const result = await handle.getPreviewUrl!(8787, { ttlSeconds: 300 });
    expect(result.expiresAt).not.toBeNull();
    expect(result.expiresAt!).toBeGreaterThanOrEqual(before + 300_000);
    expect(result.expiresAt!).toBeLessThanOrEqual(Date.now() + 300_000);
  });

  it("fails closed with preview_unsupported for explicit signed access", async () => {
    const exposePort = vi.fn();
    const { handle } = await openWithExpose(exposePort);
    await expect(
      handle.getPreviewUrl!(8787, { access: "signed" }),
    ).rejects.toMatchObject({
      providerId: "luxor",
      status: 422,
      code: "preview_unsupported",
    });
    expect(exposePort).not.toHaveBeenCalled();
  });

  it("reports preview_unsupported when exposePort is unavailable or refused", async () => {
    const { handle: missingHandle } = await openWithExpose(undefined);
    await expect(missingHandle.getPreviewUrl!(8787)).rejects.toMatchObject({
      providerId: "luxor",
      status: 422,
      code: "preview_unsupported",
    });

    const { handle: refusedHandle } = await openWithExpose(async () => {
      throw namedError("CapabilityUnavailableError");
    });
    await expect(refusedHandle.getPreviewUrl!(8787)).rejects.toMatchObject({
      providerId: "luxor",
      status: 422,
      code: "preview_unsupported",
    });

    const { handle: inboundDisabledHandle } = await openWithExpose(async () => {
      throw namedError("InboundDisabledError");
    });
    await expect(
      inboundDisabledHandle.getPreviewUrl!(8787),
    ).rejects.toMatchObject({
      providerId: "luxor",
      status: 422,
      code: "preview_unsupported",
    });

    const { handle } = await openWithExpose(vi.fn());
    await expect(handle.getPreviewUrl!(70000)).rejects.toMatchObject({
      providerId: "luxor",
      status: 400,
    });
  });
});
