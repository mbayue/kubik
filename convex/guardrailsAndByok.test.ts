import { ConvexError } from "convex/values";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { env } from "./_generated/server";
import {
  API_KEY_REAL_RUNS_PER_MINUTE,
  BYOK_RUNS_GLOBAL_PER_MINUTE,
  BYOK_RUNS_PER_KEY_PER_MINUTE,
  BYOK_SESSIONS_GLOBAL_PER_MINUTE,
  BYOK_SESSIONS_PER_KEY_PER_MINUTE,
  DEFAULT_DAILY_BUDGET_CAP_USD,
  DEFAULT_EXPLANATION_DAILY_BUDGET_CAP_USD,
  DEFAULT_SESSION_DAILY_BUDGET_CAP_USD,
  enforceExplanationGuardrails,
  enforceSessionBudget,
  getDailyBudgetCapUsd,
  getDemoSessionDailyBudgetCapUsd,
  getExplanationDailyBudgetCapUsd,
  getSessionDailyBudgetCapUsd,
  GLOBAL_REAL_RUNS_PER_MINUTE,
  getUtcDayKey,
  isRealProvider,
  REAL_SESSIONS_PER_SCOPE_PER_MINUTE,
  recordExplanationSpend,
  recordRealProviderSpend,
  recordRealSessionSpend,
  VISITOR_REAL_RUNS_PER_MINUTE,
} from "./guardrails";
import type {
  ProviderCredentials,
  ProviderRegistry,
} from "./providers/adapter";
import {
  createLuxorAdapter,
  type ResolvedLuxorCredentials,
} from "./providers/luxor";
import { createArchilAdapter } from "./providers/archil";
import { createBoatAdapter } from "./providers/boat";
import { createModalAdapter } from "./providers/modal";
import { createSpritesAdapter } from "./providers/sprites";
import { createSmolmachinesAdapter } from "./providers/smolmachines";
import { createVercelAdapter } from "./providers/vercel";
import {
  isProviderConfigured,
  PROVIDER_CATALOG,
  resetProviderRegistryForTests,
  setProviderRegistryForTests,
} from "./providers/registry";
import {
  createKubikConvexTest,
  createMockProviderRegistry,
  pinRateLimiterShards,
} from "./test.setup";

function createRegistryWithMockDaytona(
  opts: {
    daytonaConfigured?: boolean;
    onDaytonaCreateCreds?: (creds?: ProviderCredentials) => void;
    emittedStdoutLine?: string;
  } = {},
): ProviderRegistry {
  return createMockProviderRegistry({
    mockOptions: {
      daytona: {
        configured: (creds) =>
          Boolean(opts.daytonaConfigured || creds?.daytonaApiKey),
        onCreateCreds: opts.onDaytonaCreateCreds,
        emittedStdoutLine: opts.emittedStdoutLine ?? "daytona ok\n",
      },
      instabox: {
        configured: (creds) => Boolean(creds?.instaboxApiKey),
        emittedStdoutLine: opts.emittedStdoutLine,
      },
      boxd: {
        configured: (creds) => Boolean(creds?.boxdApiKey),
        emittedStdoutLine: opts.emittedStdoutLine,
      },
      luxor: {
        configured: (creds) => Boolean(creds?.luxorApiKey),
        emittedStdoutLine: opts.emittedStdoutLine,
      },
    },
  });
}

const mutableEnv = env as Record<string, string | undefined>;
const ORIGINAL_LUXOR_API_KEY = mutableEnv.LUXOR_API_KEY;

function restoreLuxorEnv(): void {
  if (ORIGINAL_LUXOR_API_KEY === undefined) {
    delete mutableEnv.LUXOR_API_KEY;
  } else {
    mutableEnv.LUXOR_API_KEY = ORIGINAL_LUXOR_API_KEY;
  }
}

type RateLimitErrorData = {
  code: string;
  message: string;
  retryAfterMs: number;
};

/**
 * Awaits a call that must reject with a rate_limited ConvexError and returns
 * its structured data so tests can pin the message and a positive retryAfterMs.
 */
async function captureRateLimitError(
  promise: Promise<unknown>,
): Promise<RateLimitErrorData> {
  const error = await promise.then(
    () => {
      throw new Error("Expected the call to reject with rate_limited");
    },
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ConvexError);
  return (error as ConvexError<RateLimitErrorData>).data;
}

describe("Ticket 07: Public Guardrails and Zero-Persistence Session BYOK", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    restoreLuxorEnv();
    vi.unstubAllEnvs();
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  it("keeps Docker Runs metered by rate and lease while the cloud budget is exhausted", async () => {
    setProviderRegistryForTests(
      createMockProviderRegistry({ configured: ["boxd", "docker"] }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const dayKey = getUtcDayKey(Date.now());
    await t.run((ctx) =>
      recordRealProviderSpend(ctx, { costUsd: 2, now: Date.now() }),
    );
    const budget = await t.query(api.guardrails.getBudgetStatus, { dayKey });
    expect(budget.tripped).toBe(true);
    const preview = await t.query(api.routing.getRoutePreview, {
      size: "xlarge",
      dayKey,
    });
    expect(preview).toMatchObject({
      providerId: "docker",
      estimatedCostUsd: 0,
    });
    const submit = () =>
      t.mutation(api.runs.submitRun, {
        command: "uname",
        runtime: "bash",
        size: "xlarge",
      });
    const runId = await submit();
    for (let i = 1; i < VISITOR_REAL_RUNS_PER_MINUTE; i++) await submit();
    await expect(submit()).rejects.toMatchObject({
      data: { code: "rate_limited" },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const detail = await t.query(api.runs.getRunDetail, { runId });
    expect(detail?.run).toMatchObject({
      selectedProvider: "docker",
      status: "succeeded",
      costUsd: 0,
      resources: { vcpu: 8, memoryGb: 16 },
    });
    expect(detail?.leases).toMatchObject([
      { providerId: "docker", status: "released" },
    ]);
    expect(await t.query(api.guardrails.getBudgetStatus, { dayKey })).toEqual(
      budget,
    );
  });

  it("charges both Race lanes to the rate limit and keeps cloud sizes restricted", async () => {
    setProviderRegistryForTests(
      createMockProviderRegistry({ configured: ["boxd", "docker"] }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const race = (size?: "xlarge") =>
      t.mutation(api.races.submitRace, {
        command: "uname",
        runtime: "bash",
        providerIds: ["docker", "boxd"],
        size,
      });
    await expect(race("xlarge")).rejects.toMatchObject({
      data: { code: "size_requires_byok" },
    });
    await race();
    await race();
    await expect(race()).rejects.toMatchObject({
      data: { code: "rate_limited" },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  it("restricts BYOK Runs to the caller's cloud keys even when Docker is cheaper", async () => {
    setProviderRegistryForTests(
      createMockProviderRegistry({ configured: ["docker", "daytona"] }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const args = {
      command: "uname",
      runtime: "bash",
      policyOverride: "cheapest",
      ownerSecret: "docker-byok-test-owner",
      credentials: { daytonaApiKey: "test" },
    } as const;
    await expect(
      t.action(api.byok.executeRunWithByok, { ...args, providerId: "docker" }),
    ).rejects.toThrow(/BYOK credentials/);
    const runId = await t.action(api.byok.executeRunWithByok, args);
    const detail = await t.query(api.runs.getRunDetail, {
      runId,
      ownerSecret: args.ownerSecret,
    });
    expect(detail?.attempts).toMatchObject([
      { providerId: "daytona", status: "succeeded" },
    ]);
  });

  it("clamps execution timeouts to 5s minimum, 30s default, and 60s maximum", async () => {
    setProviderRegistryForTests(
      createRegistryWithMockDaytona({ daytonaConfigured: true }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const defaultId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      providerId: "daytona",
      runtime: "bash",
    });
    const overMaxId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      providerId: "daytona",
      runtime: "bash",
      timeoutSeconds: 999,
    });
    const underMinId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      providerId: "daytona",
      runtime: "bash",
      timeoutSeconds: 1,
    });

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const [d1, d2, d3] = await Promise.all([
      t.query(api.runs.getRunDetail, { runId: defaultId }),
      t.query(api.runs.getRunDetail, { runId: overMaxId }),
      t.query(api.runs.getRunDetail, { runId: underMinId }),
    ]);

    expect(d1!.run.ttlDeadlineAt - d1!.run.createdAt).toBe(30_000);
    expect(d2!.run.ttlDeadlineAt - d2!.run.createdAt).toBe(60_000);
    expect(d3!.run.ttlDeadlineAt - d3!.run.createdAt).toBe(5_000);
  });

  it("enforces per-minute rate limit on burst shared real-provider runs while BYOK runs stay operational", async () => {
    setProviderRegistryForTests(
      createRegistryWithMockDaytona({ daytonaConfigured: true }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    // Runs without a workspace owner share the "shared:ui" visitor bucket.
    for (let i = 0; i < VISITOR_REAL_RUNS_PER_MINUTE; i++) {
      await t.mutation(api.runs.submitRun, {
        command: `echo burst-${i}`,
        providerId: "daytona",
        runtime: "bash",
      });
    }

    let rateError: unknown;
    try {
      await t.mutation(api.runs.submitRun, {
        command: "echo burst-over-limit",
        providerId: "daytona",
        runtime: "bash",
      });
    } catch (error) {
      rateError = error;
    }

    expect(rateError).toBeInstanceOf(ConvexError);
    expect(
      (rateError as ConvexError<{ code: string; retryAfterMs: number }>).data
        .code,
    ).toBe("rate_limited");
    expect(
      (rateError as ConvexError<{ retryAfterMs: number }>).data.retryAfterMs,
    ).toBeGreaterThan(0);

    // Stateless BYOK runs bypass shared-credential throttling.
    const ownerSecret = "rate-limit-byok-owner-secret";
    const byokRunId = await t.action(api.byok.executeRunWithByok, {
      command: "uname -a",
      providerId: "daytona",
      runtime: "bash",
      ownerSecret,
      credentials: { daytonaApiKey: "dt_byok_unthrottled" },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const byokDetail = await t.query(api.runs.getRunDetail, {
      runId: byokRunId,
      ownerSecret,
    });
    expect(byokDetail?.run.status).toBe("succeeded");
  });

  it("trips the $2.00 daily USD budget circuit breaker for shared real providers while BYOK preview continues working", async () => {
    setProviderRegistryForTests(
      createRegistryWithMockDaytona({ daytonaConfigured: true }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const todayKey = getUtcDayKey(Date.now());
    await t.mutation(internal.guardrails.internalRecordSpend, {
      costUsd: 2.05,
      dayKey: todayKey,
    });

    const budget = await t.query(api.guardrails.getBudgetStatus, {
      dayKey: todayKey,
    });
    expect(budget.tripped).toBe(true);
    expect(budget.spentUsd).toBeGreaterThanOrEqual(2.0);
    expect(budget.remainingUsd).toBe(0);

    const preview = await t.query(api.routing.getRoutePreview, {
      dayKey: todayKey,
    });
    expect(preview.providerId).toBeNull();
    expect(preview.reason.toLowerCase()).toContain("budget");

    let budgetError: unknown;
    try {
      await t.mutation(api.runs.submitRun, {
        command: "uname -a",
        providerId: "daytona",
        runtime: "bash",
      });
    } catch (error) {
      budgetError = error;
    }
    expect(budgetError).toBeInstanceOf(ConvexError);
    expect((budgetError as ConvexError<{ code: string }>).data.code).toBe(
      "budget_exceeded",
    );

    const byokPreview = await t.query(api.routing.getRoutePreview, {
      byokProviders: ["daytona"],
      dayKey: todayKey,
    });
    expect(byokPreview.providerId).toBe("daytona");
  });

  it("executes BYOK runs in memory even when server env is unconfigured and budget tripped, with ZERO secret persistence across DB, logs, or _scheduled_functions", async () => {
    const canarySecret = "dt_secret_canary_998877";
    let receivedCreds: ProviderCredentials | undefined;

    setProviderRegistryForTests(
      createRegistryWithMockDaytona({
        daytonaConfigured: false,
        onDaytonaCreateCreds: (creds) => {
          receivedCreds = creds;
        },
        emittedStdoutLine: `output leaked canary ${canarySecret} test\n`,
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const todayKey = getUtcDayKey(Date.now());
    await t.mutation(internal.guardrails.internalRecordSpend, {
      costUsd: 2.05,
      dayKey: todayKey,
    });

    const previewWithByok = await t.query(api.routing.getRoutePreview, {
      byokProviders: ["daytona"],
      dayKey: todayKey,
    });
    expect(previewWithByok.providerId).toBe("daytona");

    const ownerSecret = "byok-test-owner-secret-1";
    const runId = await t.action(api.byok.executeRunWithByok, {
      command: "uname -a",
      runtime: "bash",
      providerId: "daytona",
      ownerSecret,
      credentials: { daytonaApiKey: canarySecret },
    });

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(receivedCreds?.daytonaApiKey).toBe(canarySecret);

    const detail = await t.query(api.runs.getRunDetail, {
      runId,
      ownerSecret,
    });
    expect(detail?.run.status).toBe("succeeded");
    expect(detail?.run.isByok).toBe(true);
    expect(detail?.leases[0].status).toBe("released");
    expect(detail?.logs.some((l) => l.text.includes("[REDACTED]"))).toBe(true);

    // Budget ledger spend must NOT increase from BYOK execution.
    const budgetAfter = await t.query(api.guardrails.getBudgetStatus, {
      dayKey: todayKey,
    });
    expect(budgetAfter.spentUsd).toBe(2.05);

    // Exhaustive persistence audit: canary secret must NEVER appear anywhere in Convex tables or _scheduled_functions.
    const dump = await t.run(async (ctx) => {
      const [runs, attempts, runLogs, sandboxLeases, budgetLedger, scheduled] =
        await Promise.all([
          ctx.db.query("runs").collect(),
          ctx.db.query("attempts").collect(),
          ctx.db.query("runLogs").collect(),
          ctx.db.query("sandboxLeases").collect(),
          ctx.db.query("budgetLedger").collect(),
          ctx.db.system.query("_scheduled_functions").collect(),
        ]);
      return JSON.stringify({
        runs,
        attempts,
        runLogs,
        sandboxLeases,
        budgetLedger,
        scheduled,
      });
    });

    expect(dump).not.toContain(canarySecret);
  });

  it("blocks BYOK fallback onto shared env real providers and enforces global rate limits plus active BYOK kill", async () => {
    const blaxelCalls: string[] = [];
    const killHandleCalls: string[] = [];
    let notifyExecStarted: (() => void) | null = null;
    const execStarted = new Promise<void>((resolve) => {
      notifyExecStarted = resolve;
    });

    const base = createRegistryWithMockDaytona({ daytonaConfigured: true });
    const blaxelDescriptor = PROVIDER_CATALOG.find((p) => p.id === "blaxel")!;
    const daytonaDescriptor = PROVIDER_CATALOG.find((p) => p.id === "daytona")!;

    setProviderRegistryForTests({
      ...base,
      daytona: {
        descriptor: daytonaDescriptor,
        configured: (creds) => Boolean(creds?.daytonaApiKey),
        async create(_spec, creds) {
          expect(creds?.byokOnly).toBe(true);
          return {
            nativeId: "dt-byok-hang",
            async exec() {
              notifyExecStarted?.();
              return await new Promise(() => {
                // Intentionally never resolves; terminated by mid-exec kill poll.
              });
            },
            async kill() {
              killHandleCalls.push("dt-byok-hang");
            },
          };
        },
        async killByRef() {},
      },
      blaxel: {
        descriptor: blaxelDescriptor,
        configured: () => true,
        async create() {
          blaxelCalls.push("called-shared-blaxel");
          throw new Error(
            "Should never execute shared Blaxel in Daytona-only BYOK",
          );
        },
        async killByRef() {},
      },
    });

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const ownerSecret = "byok-test-owner-secret-2";

    // 1. Pinned non-BYOK real provider is rejected in BYOK mode
    await expect(
      t.action(api.byok.executeRunWithByok, {
        command: "uname -a",
        runtime: "bash",
        providerId: "blaxel",
        ownerSecret,
        credentials: { daytonaApiKey: "dt_only_key" },
      }),
    ).rejects.toThrow("BYOK");
    expect(blaxelCalls).toEqual([]);

    // 2. Active BYOK Kill stops hung execution mid-flight via cancellation monitor
    const byokAction = t.action(api.byok.executeRunWithByok, {
      command: "sleep 60",
      runtime: "bash",
      providerId: "daytona",
      ownerSecret,
      credentials: { daytonaApiKey: "dt_only_key" },
    });

    await execStarted;
    const activeRuns = await t.query(api.runs.listRuns, {
      limit: 1,
      ownerSecret,
    });
    const killId = activeRuns[0]._id;
    await t.mutation(api.runs.killRun, { runId: killId, ownerSecret });
    await vi.advanceTimersByTimeAsync(600);
    const finishedRunId = await byokAction;

    expect(finishedRunId).toBe(killId);
    expect(killHandleCalls).toEqual(["dt-byok-hang"]);
    expect(blaxelCalls).toEqual([]);

    const killedDetail = await t.query(api.runs.getRunDetail, {
      runId: killId,
      ownerSecret,
    });
    expect(killedDetail?.run.status).toBe("killed");
    expect(killedDetail?.leases[0].status).toBe("killed");

    // 3. Global rate limit prevents API key multiplication bypass + throttles createApiKey (>10/hr)
    const keys: Array<Id<"apiKeys">> = [];
    for (let k = 0; k < 10; k++) {
      const created = await t.mutation(api.apiKeys.createApiKey, {
        name: `k-${k}`,
        ownerSecret,
      });
      keys.push(created.apiKeyId);
    }

    await expect(
      t.mutation(api.apiKeys.createApiKey, {
        name: "k-11",
        ownerSecret,
      }),
    ).rejects.toThrow("API key creation rate limit");

    // Distinct workspace owner must NOT be DoS'd by SECRET_A exhausting its 10/hr bucket
    const isolatedKey = await t.mutation(api.apiKeys.createApiKey, {
      name: "victim-ok",
      ownerSecret: "byok-test-victim-secret-unrelated-1",
    });
    expect(isolatedKey.rawKey.startsWith("kbk_")).toBe(true);

    // Fill the global per-minute cap with SDK runs split across distinct API
    // keys, each staying inside its own per-key bucket.
    setProviderRegistryForTests({
      ...base,
      daytona: {
        ...base.daytona,
        configured: () => true,
      },
    });
    await t.mutation(internal.providers.seedProviders, {});

    // The global bucket is sharded; pinned to two shards it holds half the cap.
    onTestFinished(pinRateLimiterShards());
    const keysToFillGlobal =
      GLOBAL_REAL_RUNS_PER_MINUTE / 2 / API_KEY_REAL_RUNS_PER_MINUTE;
    for (let k = 0; k < keysToFillGlobal; k++) {
      for (let i = 0; i < API_KEY_REAL_RUNS_PER_MINUTE; i++) {
        await t.mutation(internal.runs.internalSubmitSdkRun, {
          apiKeyId: keys[k],
          ownerId: "anon:byok-test",
          command: `echo k${k}-${i}`,
          runtime: "bash",
          providerId: "daytona",
        });
      }
    }

    // The next key has never run a single request, yet the global cap blocks it
    let globalLimitErr: unknown;
    try {
      await t.mutation(internal.runs.internalSubmitSdkRun, {
        apiKeyId: keys[keysToFillGlobal],
        ownerId: "anon:byok-test",
        command: "echo c-0",
        runtime: "bash",
        providerId: "daytona",
      });
    } catch (err) {
      globalLimitErr = err;
    }
    expect(globalLimitErr).toBeInstanceOf(ConvexError);
    expect((globalLimitErr as ConvexError<{ code: string }>).data.code).toBe(
      "rate_limited",
    );

    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  it("passes instabox, boxd and luxor BYOK credentials strictly in memory with zero DB or log persistence", async () => {
    const ibSecret = "ibk_canary_secret_9988";
    const bxSecret = "bxd_canary_secret_7766";
    const lxSecret = "lx_canary_secret_5544";

    setProviderRegistryForTests(createRegistryWithMockDaytona());

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const ownerSecret = "byok-test-owner-secret-3";
    const ibRunId = await t.action(api.byok.executeRunWithByok, {
      command: "uname -a",
      runtime: "bash",
      providerId: "instabox",
      ownerSecret,
      credentials: { instaboxApiKey: ibSecret },
    });
    const bxRunId = await t.action(api.byok.executeRunWithByok, {
      command: "uname -a",
      runtime: "bash",
      providerId: "boxd",
      ownerSecret,
      credentials: { boxdApiKey: bxSecret, boxdRegion: "fra" },
    });
    const lxRunId = await t.action(api.byok.executeRunWithByok, {
      command: "uname -a",
      runtime: "bash",
      providerId: "luxor",
      ownerSecret,
      credentials: { luxorApiKey: lxSecret },
    });

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const [ibDetail, bxDetail, lxDetail] = await Promise.all([
      t.query(api.runs.getRunDetail, { runId: ibRunId, ownerSecret }),
      t.query(api.runs.getRunDetail, { runId: bxRunId, ownerSecret }),
      t.query(api.runs.getRunDetail, { runId: lxRunId, ownerSecret }),
    ]);

    expect(ibDetail?.run.status).toBe("succeeded");
    expect(ibDetail?.run.selectedProvider).toBe("instabox");
    expect(bxDetail?.run.status).toBe("succeeded");
    expect(bxDetail?.run.selectedProvider).toBe("boxd");
    expect(lxDetail?.run.status).toBe("succeeded");
    expect(lxDetail?.run.selectedProvider).toBe("luxor");

    const dump = await t.run(async (ctx) => {
      const [runs, attempts, runLogs, sandboxLeases, scheduled] =
        await Promise.all([
          ctx.db.query("runs").collect(),
          ctx.db.query("attempts").collect(),
          ctx.db.query("runLogs").collect(),
          ctx.db.query("sandboxLeases").collect(),
          ctx.db.system.query("_scheduled_functions").collect(),
        ]);
      return JSON.stringify({
        runs,
        attempts,
        runLogs,
        sandboxLeases,
        scheduled,
      });
    });

    expect(dump).not.toContain(ibSecret);
    expect(dump).not.toContain(bxSecret);
    expect(dump).not.toContain(lxSecret);
  });

  it("refuses a BYOK-only Luxor session boot with only LUXOR_API_KEY set as setup 401 and never spends the shared key", async () => {
    mutableEnv.LUXOR_API_KEY = "lx_shared_env";
    const factoryCalls: ResolvedLuxorCredentials[] = [];
    const luxorAdapter = createLuxorAdapter((creds) => {
      factoryCalls.push(creds);
      throw new Error("Should not construct a Luxor client");
    });
    setProviderRegistryForTests(
      createMockProviderRegistry({
        adapters: { luxor: luxorAdapter },
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      {
        source: "sdk",
        providerId: "luxor",
        ttlSeconds: 300,
        isByok: true,
        byokProviders: ["luxor"],
        demoOnly: false,
      },
    );
    const boot = await t.action(internal.sessionRunner.bootSession, {
      sessionId: plan.sessionId,
      candidateProviders: plan.candidateProviders,
      quickFallbackMs: plan.quickFallbackMs,
      ttlSeconds: plan.ttlSeconds,
      maxTtlSeconds: 3600,
      credentials: { byokOnly: true },
    });

    expect(boot).toMatchObject({
      status: "failed",
      failureClass: "setup",
      errorMessage: "LUXOR_API_KEY is not configured",
    });
    expect(factoryCalls).toHaveLength(0);
  });

  it("treats Modal as a real Provider and requires complete visitor credentials for BYOK Runs", async () => {
    const onCreateCreds = vi.fn();
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["modal", "daytona"],
        mockOptions: { modal: { onCreateCreds }, daytona: { onCreateCreds } },
      }),
    );
    expect(isRealProvider("modal")).toBe(true);
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const args = {
      command: "printf hello",
      runtime: "bash",
      providerId: "modal",
      ownerSecret: "modal-run-byok-owner",
    } as const;
    await expect(
      t.action(api.byok.executeRunWithByok, {
        ...args,
        credentials: { modalTokenId: "caller-id", daytonaApiKey: "other-key" },
      }),
    ).rejects.toThrow("Modal BYOK requires both");
    expect(onCreateCreds).not.toHaveBeenCalled();

    const runId = await t.action(api.byok.executeRunWithByok, {
      ...args,
      size: "xlarge",
      credentials: {
        modalTokenId: " caller-id ",
        modalTokenSecret: " caller-secret ",
        modalEnvironment: " caller-env ",
      },
    });
    const detail = await t.query(api.runs.getRunDetail, {
      runId,
      ownerSecret: args.ownerSecret,
    });
    expect(detail?.run).toMatchObject({
      selectedProvider: "modal",
      status: "succeeded",
      size: "xlarge",
    });
    expect(onCreateCreds).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        modalTokenId: "caller-id",
        modalTokenSecret: "caller-secret",
        modalEnvironment: "caller-env",
        byokOnly: true,
      }),
    );
    expect(JSON.stringify(detail)).not.toMatch(/caller-id|caller-secret/);
  });

  it("treats Vercel as a real Provider and requires the whole triple for BYOK Runs", async () => {
    const onCreateCreds = vi.fn();
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["vercel", "daytona"],
        mockOptions: { vercel: { onCreateCreds }, daytona: { onCreateCreds } },
      }),
    );
    expect(isRealProvider("vercel")).toBe(true);
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const args = {
      command: "printf hello",
      runtime: "bash",
      providerId: "vercel",
      ownerSecret: "vercel-run-byok-owner",
    } as const;
    await expect(
      t.action(api.byok.executeRunWithByok, {
        ...args,
        credentials: {
          vercelToken: "vcp_caller_token_0123456789abcd",
          daytonaApiKey: "other-key",
        },
      }),
    ).rejects.toThrow("Vercel BYOK requires");
    expect(onCreateCreds).not.toHaveBeenCalled();

    const runId = await t.action(api.byok.executeRunWithByok, {
      ...args,
      size: "large",
      credentials: {
        vercelToken: " vcp_caller_token_0123456789abcd ",
        vercelTeamId: " team_caller ",
        vercelProjectId: " prj_caller ",
      },
    });
    const detail = await t.query(api.runs.getRunDetail, {
      runId,
      ownerSecret: args.ownerSecret,
    });
    expect(detail?.run).toMatchObject({
      selectedProvider: "vercel",
      status: "succeeded",
      size: "large",
    });
    expect(onCreateCreds).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        vercelToken: "vcp_caller_token_0123456789abcd",
        vercelTeamId: "team_caller",
        vercelProjectId: "prj_caller",
        byokOnly: true,
      }),
    );
    expect(JSON.stringify(detail)).not.toMatch(
      /vcp_caller_token_0123456789abcd|team_caller|prj_caller/,
    );
  });

  it("refuses to boot a BYOK-only Vercel Session with deployment credentials", async () => {
    const saved = {
      VERCEL_TOKEN: mutableEnv.VERCEL_TOKEN,
      VERCEL_TEAM_ID: mutableEnv.VERCEL_TEAM_ID,
      VERCEL_PROJECT_ID: mutableEnv.VERCEL_PROJECT_ID,
    };
    onTestFinished(() => {
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete mutableEnv[key];
        else mutableEnv[key] = value;
      }
    });
    mutableEnv.VERCEL_TOKEN = "vcp_deployment_token_0123456789";
    mutableEnv.VERCEL_TEAM_ID = "team_deployment";
    mutableEnv.VERCEL_PROJECT_ID = "prj_deployment";
    const factory = vi.fn(() => {
      throw new Error("Unexpected Vercel client");
    });
    const vercel = createVercelAdapter(factory);
    expect(vercel.configured()).toBe(true);
    setProviderRegistryForTests(
      createMockProviderRegistry({ adapters: { vercel } }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      {
        source: "sdk",
        providerId: "vercel",
        ttlSeconds: 300,
        isByok: true,
        byokProviders: ["vercel"],
        demoOnly: false,
      },
    );
    const args = {
      sessionId: plan.sessionId,
      candidateProviders: plan.candidateProviders,
      quickFallbackMs: plan.quickFallbackMs,
      ttlSeconds: plan.ttlSeconds,
      maxTtlSeconds: 3600,
    };
    await expect(
      t.action(internal.sessionRunner.bootSession, {
        ...args,
        credentials: {
          vercelToken: "vcp_caller_token_0123456789abcd",
          byokOnly: true,
        },
      }),
    ).rejects.toThrow("Vercel BYOK requires");
    await expect(
      t.action(internal.sessionRunner.bootSession, {
        ...args,
        credentials: { byokOnly: true },
      }),
    ).resolves.toMatchObject({
      status: "failed",
      failureClass: "setup",
      errorMessage:
        "VERCEL_TOKEN, VERCEL_TEAM_ID and VERCEL_PROJECT_ID are not all configured",
    });
    expect(factory).not.toHaveBeenCalled();
  });

  it("treats Fly Sprites as a real Provider and runs on the caller's token alone", async () => {
    const onCreateCreds = vi.fn();
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["sprites"],
        mockOptions: { sprites: { onCreateCreds } },
      }),
    );
    expect(isRealProvider("sprites")).toBe(true);
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "sprites-run-byok-owner";

    const runId = await t.action(api.byok.executeRunWithByok, {
      command: "printf hello",
      runtime: "bash",
      providerId: "sprites",
      ownerSecret,
      credentials: { spritesToken: " caller-sprites-token " },
    });
    const detail = await t.query(api.runs.getRunDetail, {
      runId,
      ownerSecret,
    });
    expect(detail?.run).toMatchObject({
      selectedProvider: "sprites",
      status: "succeeded",
    });
    expect(onCreateCreds).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        spritesToken: "caller-sprites-token",
        byokOnly: true,
      }),
    );
    expect(JSON.stringify(detail)).not.toContain("caller-sprites-token");
  });

  it("refuses to boot a BYOK-only Sprites Session with the deployment token", async () => {
    vi.stubEnv("SPRITES_TOKEN", "deployment-sprites-token");
    const fetchImpl = vi.fn(async (): Promise<Response> => {
      throw new Error("Unexpected Sprites request");
    });
    const sprites = createSpritesAdapter(fetchImpl);
    expect(sprites.configured()).toBe(true);
    setProviderRegistryForTests(
      createMockProviderRegistry({ adapters: { sprites } }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      {
        source: "sdk",
        providerId: "sprites",
        ttlSeconds: 300,
        isByok: true,
        byokProviders: ["sprites"],
        demoOnly: false,
      },
    );
    await expect(
      t.action(internal.sessionRunner.bootSession, {
        sessionId: plan.sessionId,
        candidateProviders: plan.candidateProviders,
        quickFallbackMs: plan.quickFallbackMs,
        ttlSeconds: plan.ttlSeconds,
        maxTtlSeconds: 3600,
        credentials: { byokOnly: true },
      }),
    ).resolves.toMatchObject({
      status: "failed",
      failureClass: "setup",
      errorMessage: "SPRITES_TOKEN is not configured",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("refuses to boot a BYOK-only Smol Session with the deployment token", async () => {
    vi.stubEnv("SMOL_CLOUD_TOKEN", "fake-shared-token");
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      throw new Error("Unexpected Smol request");
    });
    const smolmachines = createSmolmachinesAdapter(fetch);
    expect(smolmachines.configured()).toBe(true);
    setProviderRegistryForTests(
      createMockProviderRegistry({ adapters: { smolmachines } }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      {
        source: "sdk",
        providerId: "smolmachines",
        ttlSeconds: 300,
        isByok: true,
        byokProviders: ["smolmachines"],
        demoOnly: false,
      },
    );
    await expect(
      t.action(internal.sessionRunner.bootSession, {
        sessionId: plan.sessionId,
        candidateProviders: plan.candidateProviders,
        quickFallbackMs: plan.quickFallbackMs,
        ttlSeconds: plan.ttlSeconds,
        maxTtlSeconds: 3600,
        credentials: { byokOnly: true },
      }),
    ).resolves.toMatchObject({
      status: "failed",
      failureClass: "setup",
      errorMessage: "Smol Machines: An API key is required",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("runs hosted Smol on the shared key under the shared caps and size limit", async () => {
    vi.stubEnv("SMOL_CLOUD_TOKEN", "fake-shared-token");
    expect(isProviderConfigured("smolmachines")).toBe(true);
    expect(isProviderConfigured("smolmachines", { byokOnly: true })).toBe(
      false,
    );
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ id: "vm", ready: true }))
      .mockResolvedValueOnce(
        Response.json({ done: true, next: 0, output: [], exitCode: 0 }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        Response.json({
          usage: {
            totalUptimeSeconds: 28,
            cpuHours: 1 / 60,
            memoryGbHours: 1 / 120,
          },
          cost: { totalMicros: 851 },
        }),
      );
    setProviderRegistryForTests({
      ...createMockProviderRegistry(),
      smolmachines: createSmolmachinesAdapter(fetch),
    });
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    expect(
      (await t.query(api.providers.listProviders, {})).find(
        (p) => p.providerId === "smolmachines",
      )?.status,
    ).toBe("healthy");
    const submit = (size?: "xlarge") =>
      t.mutation(api.runs.submitRun, {
        command: "true",
        runtime: "bash",
        providerId: "smolmachines",
        size,
      });
    await expect(submit("xlarge")).rejects.toMatchObject({
      data: { code: "size_requires_byok" },
    });
    const runId = await submit();
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const detail = await t.query(api.runs.getRunDetail, { runId });
    expect(detail?.run).toMatchObject({
      selectedProvider: "smolmachines",
      status: "succeeded",
      costUsd: 0.000851,
    });
    expect(fetch.mock.calls).toHaveLength(4);
    for (const [, init] of fetch.mock.calls) {
      expect(new Headers(init?.headers).get("Authorization")).toBe(
        "Bearer fake-shared-token",
      );
    }
    const dayKey = getUtcDayKey(Date.now());
    expect(
      (await t.query(api.guardrails.getBudgetStatus, { dayKey })).spentUsd,
    ).toBe(0.000851);

    const session = () =>
      t.mutation(internal.sessions.internalPlanAndCreateSession, {
        source: "sdk",
        providerId: "smolmachines",
        ttlSeconds: 300,
        isByok: false,
        demoOnly: false,
      });
    await expect(session()).resolves.toMatchObject({
      candidateProviders: ["smolmachines"],
    });
    await expect(
      t.mutation(internal.sessions.internalPlanAndCreateSession, {
        source: "ui",
        providerId: "smolmachines",
        size: "xlarge",
        ttlSeconds: 300,
        isByok: false,
        demoOnly: false,
      }),
    ).rejects.toMatchObject({ data: { code: "size_requires_byok" } });

    await t.run(async (ctx) => {
      await recordRealProviderSpend(ctx, { costUsd: 2, now: Date.now() });
      await recordRealSessionSpend(ctx, { costUsd: 5, now: Date.now() });
    });
    await expect(submit()).rejects.toMatchObject({
      data: { code: "budget_exceeded" },
    });
    await expect(session()).rejects.toMatchObject({
      data: { code: "budget_exceeded" },
    });
    expect(fetch.mock.calls).toHaveLength(4);
  });

  it("refuses shared Smol credentials and settles a caller's timed-out Run", async () => {
    vi.stubEnv("SMOL_CLOUD_TOKEN", "fake-shared-token");
    expect(createSmolmachinesAdapter().configured({ byokOnly: true })).toBe(
      false,
    );
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ id: "vm", ready: true }))
      .mockResolvedValueOnce(
        Response.json({ done: true, next: 0, output: [], exitCode: 124 }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(
        Response.json({
          usage: {
            totalUptimeSeconds: 28,
            cpuHours: 1 / 60,
            memoryGbHours: 1 / 120,
          },
          cost: { totalMicros: 851 },
        }),
      );
    setProviderRegistryForTests({
      ...createMockProviderRegistry(),
      smolmachines: createSmolmachinesAdapter(fetch),
    });
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "smol-test-owner-token";
    const runId = await t.action(api.byok.executeRunWithByok, {
      command: "sleep 900",
      runtime: "bash",
      providerId: "smolmachines",
      ownerSecret,
      credentials: { smolmachinesApiKey: " fake-caller-token " },
    });
    const detail = await t.query(api.runs.getRunDetail, { runId, ownerSecret });
    expect(detail?.run).toMatchObject({
      status: "timed_out",
      exitCode: 124,
      costUsd: 0.000851,
    });
    expect(fetch.mock.calls).toHaveLength(4);
    for (const [, init] of fetch.mock.calls) {
      expect(new Headers(init?.headers).get("Authorization")).toBe(
        "Bearer fake-caller-token",
      );
    }
  });

  it("refuses to boot a BYOK-only Boat Session with the deployment key", async () => {
    vi.stubEnv("BOAT_API_KEY", "fake-shared-boat-key");
    const fetch = vi.fn<typeof globalThis.fetch>();
    const boat = createBoatAdapter(fetch);
    expect(boat.configured()).toBe(true);
    expect(boat.configured({ byokOnly: true })).toBe(false);
    setProviderRegistryForTests(
      createMockProviderRegistry({ adapters: { boat } }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      {
        source: "sdk",
        providerId: "boat",
        ttlSeconds: 300,
        isByok: true,
        byokProviders: ["boat"],
        demoOnly: false,
      },
    );
    await expect(
      t.action(internal.sessionRunner.bootSession, {
        sessionId: plan.sessionId,
        candidateProviders: plan.candidateProviders,
        quickFallbackMs: plan.quickFallbackMs,
        ttlSeconds: plan.ttlSeconds,
        maxTtlSeconds: 3600,
        credentials: { byokOnly: true },
      }),
    ).resolves.toMatchObject({
      status: "failed",
      failureClass: "setup",
      errorMessage: "boat.dev requires an API key",
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("records hosted Boat Run and Session costs under shared caps", async () => {
    const deploymentKey = "fake-shared-boat-key";
    vi.stubEnv("BOAT_API_KEY", deploymentKey);
    const runCost = 0.00001;
    const sessionCost = 0.0015;
    const createResponse = (id: string, ttlSeconds: number) =>
      Response.json({ ttlSeconds, sandbox: { id, state: "ready" } });
    const usageResponse = (dollars: number, seconds: number) =>
      Response.json({
        dollars,
        seconds,
        sandboxType: "default",
        billingMultiplier: 1,
        running: false,
      });
    const fetch = vi
      .fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(createResponse("bx_23456789", 120))
      .mockResolvedValueOnce(Response.json({ processId: 123 }))
      .mockResolvedValueOnce(
        Response.json({
          running: false,
          more: false,
          exitCode: 0,
          stdout: "",
          stderr: "",
          stdoutNextOffset: 0,
          stderrNextOffset: 0,
        }),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockImplementationOnce(async (_input, init) => {
        if (typeof init?.body !== "string")
          throw new Error("Expected a JSON body");
        return createResponse(
          "bx_34567890",
          (JSON.parse(init.body) as { ttlSeconds: number }).ttlSeconds,
        );
      })
      .mockResolvedValueOnce(new Response(null, { status: 204 }))
      .mockResolvedValueOnce(Response.json({}, { status: 404 }))
      .mockResolvedValueOnce(usageResponse(sessionCost, 150));
    const boat = createBoatAdapter(fetch);
    setProviderRegistryForTests(
      createMockProviderRegistry({ adapters: { boat } }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const submitRun = (size: "large" | "xlarge" = "large") =>
      t.mutation(api.runs.submitRun, {
        command: "true",
        runtime: "bash",
        providerId: "boat",
        size,
      });
    const planSession = (size: "large" | "xlarge" = "large") =>
      t.mutation(internal.sessions.internalPlanAndCreateSession, {
        source: "sdk",
        providerId: "boat",
        size,
        ttlSeconds: 300,
        isByok: false,
        demoOnly: false,
      });
    await expect(submitRun("xlarge")).rejects.toMatchObject({
      data: { code: "size_requires_byok" },
    });
    await expect(planSession("xlarge")).rejects.toMatchObject({
      data: { code: "size_unsupported" },
    });
    const runId = await submitRun();
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const detail = await t.query(api.runs.getRunDetail, { runId });
    expect(detail?.run).toMatchObject({
      selectedProvider: "boat",
      status: "succeeded",
      costUsd: runCost,
    });
    const plan = await planSession();
    expect(plan.candidateProviders).toEqual(["boat"]);
    await expect(
      t.action(internal.sessionRunner.bootSession, {
        sessionId: plan.sessionId,
        candidateProviders: plan.candidateProviders,
        quickFallbackMs: plan.quickFallbackMs,
        ttlSeconds: plan.ttlSeconds,
        maxTtlSeconds: 3600,
      }),
    ).resolves.toMatchObject({
      status: "ready",
      selectedProvider: "boat",
      errorMessage: null,
    });
    await expect(
      t.action(internal.sessionRunner.closeOrKillSessionAction, {
        sessionId: plan.sessionId,
        mode: "close",
      }),
    ).resolves.toMatchObject({ status: "closed", settledCostUsd: sessionCost });

    const dayKey = getUtcDayKey(Date.now());
    await expect(
      t.query(api.guardrails.getBudgetStatus, { dayKey }),
    ).resolves.toMatchObject({
      capUsd: 2,
      spentUsd: runCost,
    });
    await expect(
      t.query(api.guardrails.getSessionBudgetStatus, { dayKey }),
    ).resolves.toMatchObject({
      capUsd: 5,
      spentUsd: sessionCost,
    });
    await t.run(async (ctx) => {
      await recordRealProviderSpend(ctx, {
        costUsd: 2 - runCost,
        now: Date.now(),
        syncCapImmediately: true,
      });
      await recordRealSessionSpend(ctx, {
        costUsd: 5 - sessionCost,
        now: Date.now(),
      });
    });
    await expect(submitRun()).rejects.toMatchObject({
      data: { code: "budget_exceeded" },
    });
    await expect(planSession()).rejects.toMatchObject({
      data: { code: "budget_exceeded" },
    });
    expect(fetch).toHaveBeenCalledTimes(8);
    for (const [, init] of fetch.mock.calls) {
      expect(new Headers(init?.headers).get("Authorization")).toBe(
        `Bearer ${deploymentKey}`,
      );
    }
  });

  it("counts shared Boat Runs against the visitor rate limit", async () => {
    vi.stubEnv("BOAT_API_KEY", "fake-shared-boat-key");
    const boat = createBoatAdapter(vi.fn<typeof globalThis.fetch>());
    setProviderRegistryForTests(
      createMockProviderRegistry({ adapters: { boat } }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const submitRun = () =>
      t.mutation(api.runs.submitRun, {
        command: "true",
        runtime: "bash",
        providerId: "boat",
      });
    for (let i = 0; i < VISITOR_REAL_RUNS_PER_MINUTE; i++) await submitRun();
    await expect(submitRun()).rejects.toMatchObject({
      data: { code: "rate_limited" },
    });
  });

  it("routes Console Boat Runs with the caller key when no shared key is configured", async () => {
    const onCreateCreds = vi.fn();
    setProviderRegistryForTests(
      createMockProviderRegistry({
        mockOptions: {
          boat: {
            configured: (creds) => Boolean(creds?.boatApiKey),
            onCreateCreds,
          },
        },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const args = {
      command: "printf hello",
      runtime: "bash",
      providerId: "boat",
      ownerSecret: "boat-run-byok-owner",
    } as const;
    const runId = await t.action(api.byok.executeRunWithByok, {
      ...args,
      credentials: { boatApiKey: " caller-boat-key " },
    });
    const detail = await t.query(api.runs.getRunDetail, {
      runId,
      ownerSecret: args.ownerSecret,
    });
    expect(detail?.run).toMatchObject({
      selectedProvider: "boat",
      status: "succeeded",
    });
    expect(onCreateCreds).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        boatApiKey: "caller-boat-key",
        byokOnly: true,
      }),
    );
    expect(JSON.stringify(detail)).not.toContain("caller-boat-key");
    const providers = await t.query(api.providers.listProviders, {});
    expect(
      providers.find((provider) => provider.providerId === "boat")?.status,
    ).toBe("unconfigured");
  });

  it("treats Archil as a real Provider and requires the key and region for BYOK Runs", async () => {
    const onCreateCreds = vi.fn();
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["archil", "daytona"],
        mockOptions: { archil: { onCreateCreds }, daytona: { onCreateCreds } },
      }),
    );
    expect(isRealProvider("archil")).toBe(true);
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const args = {
      command: "printf hello",
      runtime: "bash",
      providerId: "archil",
      ownerSecret: "archil-run-byok-owner",
    } as const;
    await expect(
      t.action(api.byok.executeRunWithByok, {
        ...args,
        credentials: {
          archilApiKey: "caller-archil-key",
          daytonaApiKey: "other-key",
        },
      }),
    ).rejects.toThrow("Archil BYOK requires");
    expect(onCreateCreds).not.toHaveBeenCalled();

    const runId = await t.action(api.byok.executeRunWithByok, {
      ...args,
      credentials: {
        archilApiKey: " caller-archil-key ",
        archilRegion: " aws-eu-west-1 ",
      },
    });
    const detail = await t.query(api.runs.getRunDetail, {
      runId,
      ownerSecret: args.ownerSecret,
    });
    expect(detail?.run).toMatchObject({
      selectedProvider: "archil",
      status: "succeeded",
    });
    expect(onCreateCreds).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        archilApiKey: "caller-archil-key",
        archilRegion: "aws-eu-west-1",
        byokOnly: true,
      }),
    );
    expect(JSON.stringify(detail)).not.toContain("caller-archil-key");
  });

  it("refuses to boot a BYOK-only Archil Session with deployment credentials", async () => {
    vi.stubEnv("ARCHIL_API_KEY", "deployment-archil-key");
    vi.stubEnv("ARCHIL_REGION", "aws-us-east-1");
    const factory = vi.fn(() => {
      throw new Error("Unexpected Archil client");
    });
    const archil = createArchilAdapter(factory);
    expect(archil.configured()).toBe(true);
    setProviderRegistryForTests(
      createMockProviderRegistry({ adapters: { archil } }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      {
        source: "sdk",
        providerId: "archil",
        ttlSeconds: 300,
        isByok: true,
        byokProviders: ["archil"],
        demoOnly: false,
      },
    );
    const args = {
      sessionId: plan.sessionId,
      candidateProviders: plan.candidateProviders,
      quickFallbackMs: plan.quickFallbackMs,
      ttlSeconds: plan.ttlSeconds,
      maxTtlSeconds: 3600,
    };
    await expect(
      t.action(internal.sessionRunner.bootSession, {
        ...args,
        credentials: { archilRegion: "aws-us-east-1", byokOnly: true },
      }),
    ).rejects.toThrow("Archil BYOK requires");
    await expect(
      t.action(internal.sessionRunner.bootSession, {
        ...args,
        credentials: { byokOnly: true },
      }),
    ).resolves.toMatchObject({
      status: "failed",
      failureClass: "setup",
      errorMessage: "ARCHIL_API_KEY and ARCHIL_REGION are not both configured",
    });
    expect(factory).not.toHaveBeenCalled();
  });

  it("refuses to boot a BYOK-only Modal Session with deployment tokens", async () => {
    vi.stubEnv("MODAL_TOKEN_ID", "deployment-id");
    vi.stubEnv("MODAL_TOKEN_SECRET", "deployment-secret");
    const factory = vi.fn(() => {
      throw new Error("Unexpected Modal client");
    });
    const modal = createModalAdapter(factory);
    expect(modal.configured()).toBe(true);
    setProviderRegistryForTests(
      createMockProviderRegistry({ adapters: { modal } }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      {
        source: "sdk",
        providerId: "modal",
        ttlSeconds: 300,
        isByok: true,
        byokProviders: ["modal"],
        demoOnly: false,
      },
    );
    const args = {
      sessionId: plan.sessionId,
      candidateProviders: plan.candidateProviders,
      quickFallbackMs: plan.quickFallbackMs,
      ttlSeconds: plan.ttlSeconds,
      maxTtlSeconds: 3600,
    };
    await expect(
      t.action(internal.sessionRunner.bootSession, {
        ...args,
        credentials: { modalTokenSecret: "caller-secret", byokOnly: true },
      }),
    ).rejects.toThrow("Modal BYOK requires both");
    await expect(
      t.action(internal.sessionRunner.bootSession, {
        ...args,
        credentials: { byokOnly: true },
      }),
    ).resolves.toMatchObject({
      status: "failed",
      failureClass: "setup",
      errorMessage:
        "MODAL_TOKEN_ID and MODAL_TOKEN_SECRET are not both configured",
    });
    expect(factory).not.toHaveBeenCalled();
  });

  it("caps website shared-key runs at large and requires BYOK for xlarge while routing xlarge only to visitor BYOK providers", async () => {
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["daytona", "boxd", "luxor"],
        mockOptions: {
          daytona: {
            configured: (creds) =>
              Boolean(creds?.daytonaApiKey || !creds?.byokOnly),
          },
          boxd: {
            configured: (creds) =>
              Boolean(creds?.boxdApiKey || !creds?.byokOnly),
          },
          luxor: {
            configured: (creds) =>
              Boolean(creds?.luxorApiKey || !creds?.byokOnly),
          },
        },
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "size-byok-guardrail-owner-16";

    // Shared-key website runs allow up to large
    const largeRunId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      runtime: "bash",
      size: "large",
      ownerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const largeDetail = await t.query(api.runs.getRunDetail, {
      runId: largeRunId,
      ownerSecret,
    });
    expect(largeDetail?.run.status).toBe("succeeded");
    expect(largeDetail?.run.size).toBe("large");

    // Shared-key website xlarge fails with size_requires_byok even when boxd/luxor are configured
    let xlargeSharedErr: unknown;
    try {
      await t.mutation(api.runs.submitRun, {
        command: "uname -a",
        runtime: "bash",
        size: "xlarge",
        ownerSecret,
      });
    } catch (err) {
      xlargeSharedErr = err;
    }
    expect(xlargeSharedErr).toBeInstanceOf(ConvexError);
    expect((xlargeSharedErr as ConvexError<{ code: string }>).data.code).toBe(
      "size_requires_byok",
    );

    // Website Route Preview for xlarge without BYOK returns empty with BYOK reason
    const previewNoByok = await t.query(api.routing.getRoutePreview, {
      size: "xlarge",
      ownerSecret,
    });
    expect(previewNoByok.providerId).toBeNull();
    expect(previewNoByok.size).toBe("xlarge");
    expect(previewNoByok.resources).toBeNull();
    expect(previewNoByok.reason.toLowerCase()).toContain("byok");

    // Website Route Preview for xlarge with boxd BYOK routes only to visitor's BYOK provider
    const previewWithBoxdByok = await t.query(api.routing.getRoutePreview, {
      size: "xlarge",
      policyOverride: "cheapest",
      byokProviders: ["boxd"],
      expectedSeconds: 3600,
      ownerSecret,
    });
    expect(previewWithBoxdByok.providerId).toBe("boxd");
    expect(previewWithBoxdByok.size).toBe("xlarge");
    expect(previewWithBoxdByok.resources).toEqual({ vcpu: 8, memoryGb: 32 });
    expect(previewWithBoxdByok.estimatedCostUsd).toBe(0.824);
    expect(previewWithBoxdByok.candidates.map((c) => c.providerId)).toEqual([
      "boxd",
    ]);

    // Website BYOK xlarge succeeds on visitor's BYOK boxd (never falls back to shared luxor)
    const byokXlargeId = await t.action(api.byok.executeRunWithByok, {
      command: "uname -a",
      runtime: "bash",
      policyOverride: "cheapest",
      size: "xlarge",
      ownerSecret,
      credentials: { boxdApiKey: "bxd_byok_xlarge_key" },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const byokXlargeDetail = await t.query(api.runs.getRunDetail, {
      runId: byokXlargeId,
      ownerSecret,
    });
    expect(byokXlargeDetail?.run.status).toBe("succeeded");
    expect(byokXlargeDetail?.run.isByok).toBe(true);
    expect(byokXlargeDetail?.run.size).toBe("xlarge");
    expect(byokXlargeDetail?.run.selectedProvider).toBe("boxd");
    expect(byokXlargeDetail?.run.resources).toEqual({
      vcpu: 8,
      memoryGb: 32,
    });

    // Website BYOK with only daytona (no xlarge) leaves no BYOK Provider for xlarge: 403 size_requires_byok
    const previewDaytonaByok = await t.query(api.routing.getRoutePreview, {
      size: "xlarge",
      byokProviders: ["daytona"],
      ownerSecret,
    });
    expect(previewDaytonaByok.providerId).toBeNull();
    expect(previewDaytonaByok.reason).toBe(previewNoByok.reason);

    let daytonaOnlyErr: unknown;
    try {
      await t.action(api.byok.executeRunWithByok, {
        command: "uname -a",
        runtime: "bash",
        size: "xlarge",
        ownerSecret,
        credentials: { daytonaApiKey: "dtn_byok_only_key" },
      });
    } catch (err) {
      daytonaOnlyErr = err;
    }
    expect(daytonaOnlyErr).toBeInstanceOf(ConvexError);
    expect((daytonaOnlyErr as ConvexError<{ code: string }>).data.code).toBe(
      "size_requires_byok",
    );

    // Website BYOK pinning a non-BYOK provider for xlarge fails with size_requires_byok
    let nonByokPinErr: unknown;
    try {
      await t.action(api.byok.executeRunWithByok, {
        command: "uname -a",
        runtime: "bash",
        providerId: "boxd",
        size: "xlarge",
        ownerSecret,
        credentials: { daytonaApiKey: "dtn_byok_only_key" },
      });
    } catch (err) {
      nonByokPinErr = err;
    }
    expect(nonByokPinErr).toBeInstanceOf(ConvexError);
    expect((nonByokPinErr as ConvexError<{ code: string }>).data.code).toBe(
      "size_requires_byok",
    );

    // Pinning a provider without a BYOK key stays 403 even when another BYOK provider fits xlarge
    await expect(
      t.action(api.byok.executeRunWithByok, {
        command: "uname -a",
        runtime: "bash",
        providerId: "luxor",
        size: "xlarge",
        ownerSecret,
        credentials: { boxdApiKey: "bxd_byok_xlarge_key" },
      }),
    ).rejects.toMatchObject({ data: { code: "size_requires_byok" } });
    const previewPinnedNoKey = await t.query(api.routing.getRoutePreview, {
      size: "xlarge",
      pinnedProvider: "luxor",
      byokProviders: ["boxd"],
      ownerSecret,
    });
    expect(previewPinnedNoKey.reason).toBe(previewNoByok.reason);

    // A BYOK pinned provider without xlarge is 422 size_unsupported when another BYOK provider fits
    await expect(
      t.action(api.byok.executeRunWithByok, {
        command: "uname -a",
        runtime: "bash",
        providerId: "daytona",
        size: "xlarge",
        ownerSecret,
        credentials: {
          daytonaApiKey: "dtn_byok_pin_key",
          boxdApiKey: "bxd_byok_xlarge_key",
        },
      }),
    ).rejects.toMatchObject({
      data: {
        code: "size_unsupported",
        message: 'Pinned provider "Daytona" does not support size "xlarge"',
      },
    });
    const previewPinnedUnsized = await t.query(api.routing.getRoutePreview, {
      size: "xlarge",
      pinnedProvider: "daytona",
      byokProviders: ["daytona", "boxd"],
      ownerSecret,
    });
    expect(previewPinnedUnsized.providerId).toBeNull();
    expect(previewPinnedUnsized.reason).toBe(
      'Pinned provider "Daytona" does not support size "xlarge"',
    );
  });

  it("supports 0 as unlimited daily budget across runs, sessions, and explanations while rejecting negative values", async () => {
    const saved = {
      DAILY_BUDGET_CAP_USD: mutableEnv.DAILY_BUDGET_CAP_USD,
      SESSION_DAILY_BUDGET_CAP_USD: mutableEnv.SESSION_DAILY_BUDGET_CAP_USD,
      EXPLANATION_DAILY_BUDGET_CAP_USD:
        mutableEnv.EXPLANATION_DAILY_BUDGET_CAP_USD,
    };
    onTestFinished(() => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete mutableEnv[k];
        else mutableEnv[k] = v;
      }
    });

    // Negative and non-numeric values fall back to safe positive defaults;
    // sub-cent positive values clamp up to $0.01 instead of becoming unlimited.
    mutableEnv.DAILY_BUDGET_CAP_USD = "-5";
    mutableEnv.SESSION_DAILY_BUDGET_CAP_USD = "nope";
    mutableEnv.EXPLANATION_DAILY_BUDGET_CAP_USD = "-0.1";
    expect(getDailyBudgetCapUsd()).toBe(DEFAULT_DAILY_BUDGET_CAP_USD);
    expect(getSessionDailyBudgetCapUsd()).toBe(
      DEFAULT_SESSION_DAILY_BUDGET_CAP_USD,
    );
    expect(getExplanationDailyBudgetCapUsd()).toBe(
      DEFAULT_EXPLANATION_DAILY_BUDGET_CAP_USD,
    );
    mutableEnv.DAILY_BUDGET_CAP_USD = "0.001";
    expect(getDailyBudgetCapUsd()).toBe(0.01);
    delete mutableEnv.DAILY_BUDGET_CAP_USD;
    delete mutableEnv.SESSION_DAILY_BUDGET_CAP_USD;
    delete mutableEnv.EXPLANATION_DAILY_BUDGET_CAP_USD;

    setProviderRegistryForTests(
      createRegistryWithMockDaytona({ daytonaConfigured: true }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const now = Date.now();
    const dayKey = getUtcDayKey(now);

    // Trip all three ledgers under default caps first.
    await t.mutation(internal.guardrails.internalRecordSpend, {
      costUsd: 2.5,
      dayKey,
    });
    await t.mutation(internal.guardrails.internalRecordSessionSpend, {
      costUsd: 5.5,
      dayKey,
    });
    await t.run(async (ctx) => {
      await recordExplanationSpend(ctx, { costUsd: 2.5, now });
    });

    // Switching all three to "0" unblocks mid-day immediately while preserving spend tracking.
    mutableEnv.DAILY_BUDGET_CAP_USD = "0";
    mutableEnv.SESSION_DAILY_BUDGET_CAP_USD = "0";
    mutableEnv.EXPLANATION_DAILY_BUDGET_CAP_USD = "0";
    expect(getDailyBudgetCapUsd()).toBe(0);
    expect(getSessionDailyBudgetCapUsd()).toBe(0);
    expect(getDemoSessionDailyBudgetCapUsd()).toBe(0);
    expect(getExplanationDailyBudgetCapUsd()).toBe(0);

    const runBudget = await t.query(api.guardrails.getBudgetStatus, { dayKey });
    expect(runBudget).toMatchObject({
      spentUsd: 2.5,
      capUsd: 0,
      remainingUsd: 0,
      tripped: false,
    });
    const sessionBudget = await t.query(api.guardrails.getSessionBudgetStatus, {
      dayKey,
    });
    expect(sessionBudget).toMatchObject({
      spentUsd: 5.5,
      capUsd: 0,
      remainingUsd: 0,
      tripped: false,
    });

    // Shared cloud Run still submits and records additional spend without tripping.
    const ownerSecret = "unlimited-budget-selfhost-1";
    const runId = await t.mutation(api.runs.submitRun, {
      command: "echo unlimited",
      runtime: "bash",
      ownerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const detail = await t.query(api.runs.getRunDetail, { runId, ownerSecret });
    expect(detail?.run.status).toBe("succeeded");

    // Session & demo session budget checks + explanation guardrails pass under 0 cap.
    await t.run(async (ctx) => {
      await expect(
        enforceSessionBudget(ctx, {
          now,
          estimatedCostUsd: 10,
          isDemoUi: true,
        }),
      ).resolves.toBeUndefined();
      const recordedSession = await recordRealSessionSpend(ctx, {
        costUsd: 1,
        now,
        isDemoUi: true,
      });
      expect(recordedSession.tripped).toBe(false);
      await expect(
        enforceExplanationGuardrails(ctx, {
          ownerKey: "unlimited-owner",
          now,
        }),
      ).resolves.toBeUndefined();
      const recordedExp = await recordExplanationSpend(ctx, {
        costUsd: 1,
        now,
      });
      expect(recordedExp.tripped).toBe(false);
    });

    // Switching caps back from 0 to a positive cap mid-day enforces existing spend immediately,
    // and raising caps above existing spend unblocks immediately.
    mutableEnv.DAILY_BUDGET_CAP_USD = "1.00";
    mutableEnv.SESSION_DAILY_BUDGET_CAP_USD = "20.00";
    mutableEnv.EXPLANATION_DAILY_BUDGET_CAP_USD = "10.00";
    await expect(
      t.mutation(api.runs.submitRun, {
        command: "echo should-block",
        runtime: "bash",
        providerId: "daytona",
        ownerSecret,
      }),
    ).rejects.toMatchObject({ data: { code: "budget_exceeded" } });
    expect(
      await t.query(api.guardrails.getSessionBudgetStatus, { dayKey }),
    ).toMatchObject({
      capUsd: 20,
      tripped: false,
    });
    await t.run(async (ctx) => {
      await expect(
        enforceSessionBudget(ctx, { now, estimatedCostUsd: 2 }),
      ).resolves.toBeUndefined();
      await expect(
        enforceExplanationGuardrails(ctx, {
          ownerKey: "raised-cap-owner",
          now,
        }),
      ).resolves.toBeUndefined();
    });
  });

  it("rate-limits BYOK Runs per key and globally without consuming shared Run buckets or budget", async () => {
    onTestFinished(pinRateLimiterShards());
    setProviderRegistryForTests(
      createRegistryWithMockDaytona({ daytonaConfigured: true }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const dayKey = getUtcDayKey(Date.now());

    // Global bucket has 4 shards; pinned to 2 shards holds half the cap.
    const keysToFillGlobal =
      BYOK_RUNS_GLOBAL_PER_MINUTE / 2 / BYOK_RUNS_PER_KEY_PER_MINUTE;
    const apiKeys: Array<Id<"apiKeys">> = [];
    for (let k = 0; k <= keysToFillGlobal; k++) {
      const created = await t.mutation(internal.apiKeys.internalCreateApiKey, {
        name: `byok-run-rl-${k}`,
        scopes: ["runs"],
      });
      apiKeys.push(created.apiKeyId);
    }

    // Exhaust key 0's per-key BYOK Run bucket.
    for (let i = 0; i < BYOK_RUNS_PER_KEY_PER_MINUTE; i++) {
      await t.mutation(internal.runs.internalSubmitSdkRun, {
        apiKeyId: apiKeys[0],
        ownerId: "anon:byok-rl",
        command: `echo byok-0-${i}`,
        runtime: "bash",
        providerId: "daytona",
        isByok: true,
        byokProviders: ["daytona"],
      });
    }

    // Next BYOK Run on key 0 hits rate_limited with the per-key message and a positive retryAfterMs.
    const perKeyError = await captureRateLimitError(
      t.mutation(internal.runs.internalSubmitSdkRun, {
        apiKeyId: apiKeys[0],
        ownerId: "anon:byok-rl",
        command: "echo byok-0-over",
        runtime: "bash",
        providerId: "daytona",
        isByok: true,
        byokProviders: ["daytona"],
      }),
    );
    expect(perKeyError.code).toBe("rate_limited");
    expect(perKeyError.message).toBe(
      "BYOK run per-minute rate limit reached. Try again shortly.",
    );
    expect(perKeyError.retryAfterMs).toBeGreaterThan(0);

    // Fill the remaining global BYOK Run capacity using distinct keys.
    for (let k = 1; k < keysToFillGlobal; k++) {
      for (let i = 0; i < BYOK_RUNS_PER_KEY_PER_MINUTE; i++) {
        await t.mutation(internal.runs.internalSubmitSdkRun, {
          apiKeyId: apiKeys[k],
          ownerId: "anon:byok-rl",
          command: `echo byok-${k}-${i}`,
          runtime: "bash",
          providerId: "daytona",
          isByok: true,
          byokProviders: ["daytona"],
        });
      }
    }

    // A fresh key with zero prior BYOK Runs is blocked by the global BYOK ceiling
    // with the global message and a positive retryAfterMs.
    const globalError = await captureRateLimitError(
      t.mutation(internal.runs.internalSubmitSdkRun, {
        apiKeyId: apiKeys[keysToFillGlobal],
        ownerId: "anon:byok-rl",
        command: "echo byok-global-over",
        runtime: "bash",
        providerId: "daytona",
        isByok: true,
        byokProviders: ["daytona"],
      }),
    );
    expect(globalError.code).toBe("rate_limited");
    expect(globalError.message).toBe(
      "Global BYOK run per-minute rate limit reached. Try again shortly.",
    );
    expect(globalError.retryAfterMs).toBeGreaterThan(0);

    // The full shared per-minute Run quota on key 0 still succeeds, so BYOK
    // consumption never leaked into the shared API-key Run buckets. UI shared
    // Runs are unaffected too, and the shared budget is untouched.
    for (let i = 0; i < API_KEY_REAL_RUNS_PER_MINUTE; i++) {
      const sharedSdkRun = await t.mutation(
        internal.runs.internalSubmitSdkRun,
        {
          apiKeyId: apiKeys[0],
          ownerId: "anon:byok-rl",
          command: `echo shared-still-ok-${i}`,
          runtime: "bash",
          providerId: "daytona",
        },
      );
      expect(sharedSdkRun.status).toBe("queued");
    }

    const sharedUiRunId = await t.mutation(api.runs.submitRun, {
      command: "echo ui-shared-still-ok",
      runtime: "bash",
      providerId: "daytona",
    });
    expect(sharedUiRunId).toBeTruthy();

    const budgetBeforeExec = await t.query(api.guardrails.getBudgetStatus, {
      dayKey,
    });
    expect(budgetBeforeExec.spentUsd).toBe(0);
    expect(budgetBeforeExec.tripped).toBe(false);

    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  it("rate-limits BYOK Sessions per key and globally without consuming shared Session buckets or budget", async () => {
    onTestFinished(pinRateLimiterShards());
    setProviderRegistryForTests(
      createRegistryWithMockDaytona({ daytonaConfigured: true }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const dayKey = getUtcDayKey(Date.now());

    // Global bucket has 4 shards; pinned to 2 shards holds half the cap.
    const keysToFillGlobal =
      BYOK_SESSIONS_GLOBAL_PER_MINUTE / 2 / BYOK_SESSIONS_PER_KEY_PER_MINUTE;
    const apiKeys: Array<Id<"apiKeys">> = [];
    for (let k = 0; k <= keysToFillGlobal; k++) {
      const created = await t.mutation(internal.apiKeys.internalCreateApiKey, {
        name: `byok-sess-rl-${k}`,
        scopes: ["sessions"],
      });
      apiKeys.push(created.apiKeyId);
    }

    // Exhaust key 0's per-key BYOK Session bucket.
    for (let i = 0; i < BYOK_SESSIONS_PER_KEY_PER_MINUTE; i++) {
      await t.mutation(internal.sessions.internalPlanAndCreateSession, {
        source: "sdk",
        apiKeyId: apiKeys[0],
        providerId: "daytona",
        ttlSeconds: 300,
        isByok: true,
        byokProviders: ["daytona"],
        demoOnly: false,
      });
    }

    // Next BYOK Session on key 0 hits rate_limited with the per-key message and a positive retryAfterMs.
    const perKeyError = await captureRateLimitError(
      t.mutation(internal.sessions.internalPlanAndCreateSession, {
        source: "sdk",
        apiKeyId: apiKeys[0],
        providerId: "daytona",
        ttlSeconds: 300,
        isByok: true,
        byokProviders: ["daytona"],
        demoOnly: false,
      }),
    );
    expect(perKeyError.code).toBe("rate_limited");
    expect(perKeyError.message).toBe(
      "BYOK session per-minute rate limit reached. Try again shortly.",
    );
    expect(perKeyError.retryAfterMs).toBeGreaterThan(0);

    // Fill the remaining global BYOK Session capacity using distinct keys.
    for (let k = 1; k < keysToFillGlobal; k++) {
      for (let i = 0; i < BYOK_SESSIONS_PER_KEY_PER_MINUTE; i++) {
        await t.mutation(internal.sessions.internalPlanAndCreateSession, {
          source: "sdk",
          apiKeyId: apiKeys[k],
          providerId: "daytona",
          ttlSeconds: 300,
          isByok: true,
          byokProviders: ["daytona"],
          demoOnly: false,
        });
      }
    }

    // A fresh key with zero prior BYOK Sessions is blocked by the global BYOK
    // ceiling with the global message and a positive retryAfterMs.
    const globalError = await captureRateLimitError(
      t.mutation(internal.sessions.internalPlanAndCreateSession, {
        source: "sdk",
        apiKeyId: apiKeys[keysToFillGlobal],
        providerId: "daytona",
        ttlSeconds: 300,
        isByok: true,
        byokProviders: ["daytona"],
        demoOnly: false,
      }),
    );
    expect(globalError.code).toBe("rate_limited");
    expect(globalError.message).toBe(
      "Global BYOK session per-minute rate limit reached. Try again shortly.",
    );
    expect(globalError.retryAfterMs).toBeGreaterThan(0);

    // The full shared per-minute Session quota on key 0 still succeeds, so
    // BYOK consumption never leaked into the shared Session buckets.
    for (let i = 0; i < REAL_SESSIONS_PER_SCOPE_PER_MINUTE; i++) {
      const sharedPlan = await t.mutation(
        internal.sessions.internalPlanAndCreateSession,
        {
          source: "sdk",
          apiKeyId: apiKeys[0],
          providerId: "daytona",
          ttlSeconds: 300,
          isByok: false,
          demoOnly: false,
        },
      );
      expect(sharedPlan.status).toBe("queued");
    }

    // The shared Session budget is untouched.
    const sessionBudget = await t.query(api.guardrails.getSessionBudgetStatus, {
      dayKey,
    });
    expect(sessionBudget.spentUsd).toBe(0);
    expect(sessionBudget.tripped).toBe(false);
  });

  it("keys website BYOK Run rate limits per workspace owner", async () => {
    onTestFinished(pinRateLimiterShards());
    setProviderRegistryForTests(
      createRegistryWithMockDaytona({ daytonaConfigured: true }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const ownerASecret = "byok-owner-a-run-rate-secret";
    const ownerBSecret = "byok-owner-b-run-rate-secret";

    // Owner A exhausts their per-owner website BYOK Run bucket. The website
    // flow plans through internalCreateByokRun, whose scope key is the
    // workspace owner, so api.byok.executeRunWithByok shares this bucket.
    for (let i = 0; i < BYOK_RUNS_PER_KEY_PER_MINUTE; i++) {
      await t.mutation(internal.runs.internalCreateByokRun, {
        command: `echo owner-a-${i}`,
        runtime: "bash",
        byokProviders: ["daytona"],
        ownerSecret: ownerASecret,
      });
    }

    // Owner A's next website BYOK Run is rate_limited with the per-owner
    // bucket's message and a positive retryAfterMs.
    const ownerAError = await captureRateLimitError(
      t.action(api.byok.executeRunWithByok, {
        command: "echo owner-a-over",
        runtime: "bash",
        ownerSecret: ownerASecret,
        credentials: { daytonaApiKey: "dt_owner_a_key" },
      }),
    );
    expect(ownerAError.code).toBe("rate_limited");
    expect(ownerAError.message).toBe(
      "BYOK run per-minute rate limit reached. Try again shortly.",
    );
    expect(ownerAError.retryAfterMs).toBeGreaterThan(0);

    // Owner B's website BYOK Run immediately succeeds on an independent bucket.
    const ownerBRunId = await t.action(api.byok.executeRunWithByok, {
      command: "echo owner-b-ok",
      runtime: "bash",
      ownerSecret: ownerBSecret,
      credentials: { daytonaApiKey: "dt_owner_b_key" },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const ownerBDetail = await t.query(api.runs.getRunDetail, {
      runId: ownerBRunId,
      ownerSecret: ownerBSecret,
    });
    expect(ownerBDetail?.run.status).toBe("succeeded");
    expect(ownerBDetail?.attempts).toMatchObject([
      { providerId: "daytona", status: "succeeded" },
    ]);
  });
});
