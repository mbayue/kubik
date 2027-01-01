import type { ConvexError } from "convex/values";
import {
  detachedCommandSecretsFile,
  SESSION_ENV_FILE,
  SESSION_SECRET_NAMES_FILE,
} from "@kubik-dev/sdk/providers/sessionEnv";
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
import {
  clampSessionTtlSeconds,
  DEFAULT_MAX_ACTIVE_REAL_SESSIONS,
  DEMO_SESSIONS_PER_VISITOR_PER_DAY,
  GLOBAL_DEMO_SESSIONS_PER_DAY,
  MAX_ACTIVE_DEMO_SESSIONS,
  rateLimiter,
  recordRealSessionSpend,
} from "./guardrails";
import { sha256Hex } from "./ownership";
import { packSessionOutputChunks } from "./sessions";
import {
  ProviderAdapterError,
  type ProviderRegistry,
  type ProviderUsageSummary,
  type SandboxProviderAdapter,
  type SessionSandboxHandle,
} from "./providers/adapter";
import { createTarGz, extractTarGz } from "./providers/archive";
import {
  PROVIDER_CATALOG,
  resetProviderRegistryForTests,
  setProviderRegistryForTests,
} from "./providers/registry";
import {
  createKubikConvexTest,
  createMockProviderAdapter,
  createMockProviderRegistry,
  pinRateLimiterShards,
} from "./test.setup";

function createTestRegistry(
  overrides: Partial<ProviderRegistry> = {},
): ProviderRegistry {
  return createMockProviderRegistry({
    configured: ["blaxel", "instabox"],
    adapters: overrides,
  });
}

type KubikTest = ReturnType<typeof createKubikConvexTest>;

const RATE_LIMITED = {
  data: expect.objectContaining({ code: "rate_limited" }),
};
const CONCURRENCY_LIMITED = {
  data: expect.objectContaining({ code: "concurrency_limit" }),
};

function demoVisitorSecret(name: string): string {
  return `demo-${name}-owner-secret-0001`;
}

async function launchAndKillDemo(
  t: KubikTest,
  ownerSecret: string,
): Promise<void> {
  const sessionId = await t.mutation(api.sessions.launchDemoSession, {
    ownerSecret,
  });
  await t.mutation(api.sessions.killSession, { sessionId, ownerSecret });
  vi.advanceTimersByTime(100);
  await t.finishInProgressScheduledFunctions();
}

function createOperatorSessionWithKey(t: KubikTest, apiKeyId: Id<"apiKeys">) {
  return t.mutation(internal.sessions.internalPlanAndCreateSession, {
    source: "sdk",
    ownerId: "operator",
    apiKeyId,
    visibility: "private",
    providerId: "instabox",
    isByok: false,
    demoOnly: false,
  });
}

async function createOperatorSession(t: KubikTest, keyName: string) {
  const opsKey = await t.mutation(internal.apiKeys.internalCreateApiKey, {
    name: keyName,
  });
  return await createOperatorSessionWithKey(t, opsKey.apiKeyId);
}

describe("Phase 2 Sessions control, guardrails, reaper, detached poller & settlement (Tickets 03-04)", () => {
  beforeEach(() => {
    setProviderRegistryForTests(createTestRegistry());
  });

  afterEach(() => {
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  it("enforces three-tier API key scopes, legacy fallback, and zero keyHash exposure", async () => {
    const t = createKubikConvexTest();
    const ownerSecret = "session-test-owner-secret-1";
    const ownerId = `anon:${await sha256Hex(ownerSecret)}`;

    const pub = await t.mutation(api.apiKeys.createApiKey, {
      name: "judge-key",
      ownerSecret,
    });
    expect(pub.scopes).toEqual(["runs", "sessions:demo"]);

    const internalKey = await t.mutation(
      internal.apiKeys.internalCreateApiKey,
      { name: "ops-agent" },
    );
    expect(internalKey.scopes).toEqual(["runs", "sessions"]);

    // Insert legacy document omitting scopes
    await t.run(async (ctx) => {
      await ctx.db.insert("apiKeys", {
        name: "legacy-week1",
        prefix: "kbk_legacy12",
        keyHash: "deadbeef".repeat(8),
        ownerId,
        createdAt: Date.now() - 10_000,
        lastUsedAt: null,
        revokedAt: null,
      });
    });

    const listed = await t.query(api.apiKeys.listApiKeys, { ownerSecret });
    expect(listed).toHaveLength(2);
    expect(listed.some((k) => k.name === "ops-agent")).toBe(false);
    for (const row of listed) {
      expect("keyHash" in row).toBe(false);
    }
    const legacyListed = listed.find((k) => k.name === "legacy-week1");
    expect(legacyListed?.scopes).toEqual(["runs", "sessions:demo"]);

    const verifiedInternal = await t.mutation(
      internal.apiKeys.internalVerifyApiKey,
      { keyHash: await sha256Hex(internalKey.rawKey) },
    );
    expect(verifiedInternal?.scopes).toEqual(["runs", "sessions"]);
  });

  it("enforces Session TTL clamping, MAX_ACTIVE_REAL_SESSIONS limit, and isolated sessionBudgetLedger", async () => {
    expect(clampSessionTtlSeconds(undefined)).toBe(3600);
    expect(clampSessionTtlSeconds(10)).toBe(60);
    expect(clampSessionTtlSeconds(99_999)).toBe(14400);

    const instaboxDesc = PROVIDER_CATALOG.find((p) => p.id === "instabox")!;
    const createSessionSandbox = vi.fn(
      async (spec): Promise<SessionSandboxHandle> => ({
        nativeId: `ib-sess-${spec.sessionId}`,
        async exec() {
          return { exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 5 };
        },
        async startDetached() {
          return { remoteCommandRef: "j1:1" };
        },
        async pollDetached(_ref, opts) {
          return {
            status: "exited",
            exitCode: 0,
            stdoutChunk: "",
            stderrChunk: "",
            nextStdoutOffset: opts.stdoutOffset,
            nextStderrOffset: opts.stderrOffset,
          };
        },
        async killDetached() {},
        async writeFile() {},
        async readFile() {
          return new Uint8Array(0);
        },
        async uploadArchive() {},
        async downloadArchive() {
          return new Uint8Array(0);
        },
        async renewTtl(ttlSeconds) {
          return { providerRenewed: true, note: `${ttlSeconds}s` };
        },
        async kill() {},
      }),
    );

    setProviderRegistryForTests(
      createTestRegistry({
        instabox: {
          descriptor: instaboxDesc,
          configured: () => true,
          create: vi.fn(),
          killByRef: vi.fn(async () => {}),
          createSessionSandbox,
        },
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    // Boot the default max of active real sessions. Distinct owners keep each
    // under its 3/min per-scope Session rate limit.
    const createdIds = [];
    for (let i = 0; i < DEFAULT_MAX_ACTIVE_REAL_SESSIONS; i++) {
      const plan = await t.mutation(
        internal.sessions.internalPlanAndCreateSession,
        {
          source: "sdk",
          ownerId: `operator-max-active-${i}`,
          providerId: "instabox",
          isByok: false,
          demoOnly: false,
        },
      );
      createdIds.push(plan.sessionId);
    }

    // 7th real session is rejected with concurrency_limit
    await expect(
      t.mutation(internal.sessions.internalPlanAndCreateSession, {
        source: "sdk",
        providerId: "instabox",
        isByok: false,
        demoOnly: false,
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "concurrency_limit" }),
    });

    // Stateless BYOK session still allowed even at shared real concurrency limit
    const byokPlan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      {
        source: "sdk",
        providerId: "instabox",
        isByok: true,
        byokProviders: ["instabox"],
        demoOnly: false,
      },
    );
    expect(byokPlan.candidateProviders).toEqual(["instabox"]);

    // Exhaust ephemeral run budgetLedger ($2.00) -> Session budget ($5.00) remains open once a real slot frees
    await t.mutation(internal.guardrails.internalRecordSpend, {
      costUsd: 2.5,
    });
    const runBudget = await t.query(api.guardrails.getBudgetStatus, {});
    const sessBudget = await t.query(api.guardrails.getSessionBudgetStatus, {});
    expect(runBudget.tripped).toBe(true);
    expect(sessBudget.tripped).toBe(false);

    // Exhaust Session budget -> subsequent real session hits budget_exceeded
    await t.action(internal.sessionRunner.closeOrKillSessionAction, {
      sessionId: createdIds[0],
      mode: "close",
    });
    await t.mutation(internal.guardrails.internalRecordSessionSpend, {
      costUsd: 5.5,
    });
    await expect(
      t.mutation(internal.sessions.internalPlanAndCreateSession, {
        source: "sdk",
        providerId: "instabox",
        isByok: false,
        demoOnly: false,
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "budget_exceeded" }),
    });
  });

  it("shares atomic leaseCounters and guards internalReapExpiredLease with expectedExpiresAt after renewTtl", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T12:00:00.000Z"));

    const killByRefCalls: string[] = [];
    const renewCalls: number[] = [];
    const daytonaDesc = PROVIDER_CATALOG.find((p) => p.id === "daytona")!;

    setProviderRegistryForTests(
      createTestRegistry({
        daytona: {
          descriptor: daytonaDesc,
          configured: () => true,
          create: vi.fn(),
          killByRef: async (ref) => {
            killByRefCalls.push(ref);
          },
          createSessionSandbox: async (spec) => ({
            nativeId: `dt-reap-${spec.sessionId}`,
            async exec() {
              return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
            },
            async startDetached() {
              return { remoteCommandRef: "d:1" };
            },
            async pollDetached(_r, opts) {
              return {
                status: "exited",
                exitCode: 0,
                stdoutChunk: "",
                stderrChunk: "",
                nextStdoutOffset: opts.stdoutOffset,
                nextStderrOffset: opts.stderrOffset,
              };
            },
            async killDetached() {},
            async writeFile() {},
            async readFile() {
              return new Uint8Array(0);
            },
            async uploadArchive() {},
            async downloadArchive() {
              return new Uint8Array(0);
            },
            async renewTtl(ttlSeconds) {
              renewCalls.push(ttlSeconds);
              return { providerRenewed: true };
            },
            async kill() {},
          }),
          connectSessionSandbox: async (ref) => ({
            nativeId: ref,
            async exec() {
              return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
            },
            async startDetached() {
              return { remoteCommandRef: "d:1" };
            },
            async pollDetached(_r, opts) {
              return {
                status: "exited",
                exitCode: 0,
                stdoutChunk: "",
                stderrChunk: "",
                nextStdoutOffset: opts.stdoutOffset,
                nextStderrOffset: opts.stderrOffset,
              };
            },
            async killDetached() {},
            async writeFile() {},
            async readFile() {
              return new Uint8Array(0);
            },
            async uploadArchive() {},
            async downloadArchive() {
              return new Uint8Array(0);
            },
            async renewTtl(ttlSeconds) {
              renewCalls.push(ttlSeconds);
              return { providerRenewed: true };
            },
            async kill() {},
          }),
        },
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "session-test-owner-secret-3";
    const ownerId = `anon:${await sha256Hex(ownerSecret)}`;

    // Plan & boot a 60s Session
    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      {
        source: "sdk",
        ownerId,
        providerId: "daytona",
        ttlSeconds: 60,
        isByok: false,
        demoOnly: false,
      },
    );
    await t.action(internal.sessionRunner.bootSession, {
      sessionId: plan.sessionId,
      candidateProviders: plan.candidateProviders,
      quickFallbackMs: plan.quickFallbackMs,
      ttlSeconds: plan.ttlSeconds,
      maxTtlSeconds: 14400,
    });

    const summaryBefore = await t.query(api.runs.getLeaseSummary, {});
    expect(summaryBefore.active).toBe(1);

    // Renew TTL to 180s at t+20s
    await vi.advanceTimersByTimeAsync(20_000);
    const renewed = await t.action(
      internal.sessionRunner.renewSessionTtlAction,
      {
        sessionId: plan.sessionId,
        ttlSeconds: 180,
      },
    );
    expect(renewed.ttlSeconds).toBe(180);
    expect(renewCalls).toContain(180);

    // Advance past original 60s deadline -> stale reaper fires, MUST NO-OP!
    await vi.advanceTimersByTimeAsync(50_000);
    const midDetail = await t.query(api.sessions.getSessionDetail, {
      sessionId: plan.sessionId,
      ownerSecret,
    });
    expect(midDetail?.session.status).toBe("ready");
    expect(midDetail?.leases[0].status).toBe("active");
    expect(killByRefCalls).toHaveLength(0);

    // Advance past renewed 180s deadline -> new reaper fires cleanly!
    await vi.advanceTimersByTimeAsync(150_000);
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const finalDetail = await t.query(api.sessions.getSessionDetail, {
      sessionId: plan.sessionId,
      ownerSecret,
    });
    expect(finalDetail?.session.status).toBe("timed_out");
    expect(finalDetail?.session.failureClass).toBeNull();
    expect(finalDetail?.leases[0].status).toBe("reaped");
    expect(killByRefCalls).toEqual([`dt-reap-${plan.sessionId}`]);

    const summaryAfter = await t.query(api.runs.getLeaseSummary, {});
    expect(summaryAfter.active).toBe(0);
    expect(summaryAfter.reaped).toBe(1);
  });

  it("performs boot-only failover on infra errors, forbids mid-session failover, and kills aborted boot handles immediately", async () => {
    const primaryKillMock = vi.fn(async () => {});
    let backupExecInfraError = false;
    const backupCreateCount = { count: 0 };

    const daytonaDesc = PROVIDER_CATALOG.find((p) => p.id === "daytona")!;
    const boxdDesc = PROVIDER_CATALOG.find((p) => p.id === "boxd")!;

    setProviderRegistryForTests(
      createTestRegistry({
        daytona: {
          descriptor: daytonaDesc,
          configured: () => true,
          create: vi.fn(),
          killByRef: primaryKillMock,
          createSessionSandbox: async () => {
            throw new ProviderAdapterError(
              "daytona",
              "infra",
              "Daytona boot capacity exhausted",
              503,
            );
          },
        },
        boxd: {
          descriptor: boxdDesc,
          configured: () => true,
          create: vi.fn(),
          killByRef: vi.fn(async () => {}),
          createSessionSandbox: async () => {
            backupCreateCount.count += 1;
            return {
              nativeId: "bx-pinned-session-1",
              async exec() {
                return {
                  exitCode: 0,
                  stdout: "ok\n",
                  stderr: "",
                  durationMs: 1,
                };
              },
              async startDetached() {
                return { remoteCommandRef: "bx:1" };
              },
              async pollDetached(_r, opts) {
                return {
                  status: "exited",
                  exitCode: 0,
                  stdoutChunk: "",
                  stderrChunk: "",
                  nextStdoutOffset: opts.stdoutOffset,
                  nextStderrOffset: opts.stderrOffset,
                };
              },
              async killDetached() {},
              async writeFile() {},
              async readFile() {
                return new Uint8Array(0);
              },
              async uploadArchive() {},
              async downloadArchive() {
                return new Uint8Array(0);
              },
              async renewTtl() {
                return { providerRenewed: true };
              },
              async kill() {},
            };
          },
          connectSessionSandbox: async (ref) => ({
            nativeId: ref,
            async exec() {
              if (backupExecInfraError) {
                throw new ProviderAdapterError(
                  "boxd",
                  "infra",
                  "Mid-session gRPC connection reset",
                  503,
                );
              }
              return { exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 1 };
            },
            async startDetached() {
              return { remoteCommandRef: "bx:1" };
            },
            async pollDetached(_r, opts) {
              return {
                status: "exited",
                exitCode: 0,
                stdoutChunk: "",
                stderrChunk: "",
                nextStdoutOffset: opts.stdoutOffset,
                nextStderrOffset: opts.stderrOffset,
              };
            },
            async killDetached() {},
            async writeFile() {},
            async readFile() {
              return new Uint8Array(0);
            },
            async uploadArchive() {},
            async downloadArchive() {
              return new Uint8Array(0);
            },
            async renewTtl() {
              return { providerRenewed: true };
            },
            async kill() {},
          }),
        },
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "session-test-owner-secret-4";
    const ownerId = `anon:${await sha256Hex(ownerSecret)}`;

    // Boot fails over Daytona -> Boxd cleanly
    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      {
        source: "sdk",
        ownerId,
        policyOverride: "failover_chain",
        isByok: false,
        demoOnly: false,
      },
    );
    const bootRes = await t.action(internal.sessionRunner.bootSession, {
      sessionId: plan.sessionId,
      candidateProviders: ["daytona", "boxd"],
      quickFallbackMs: 2_000,
      ttlSeconds: 3600,
      maxTtlSeconds: 14400,
      skipReaper: true,
    });
    expect(bootRes.status).toBe("ready");
    expect(bootRes.selectedProvider).toBe("boxd");
    expect(backupCreateCount.count).toBe(1);

    // Mid-session infra failure must NOT replace sandbox
    backupExecInfraError = true;
    const execRes = await t.action(internal.sessionRunner.execInSession, {
      sessionId: plan.sessionId,
      command: "echo should-fail-without-swap",
      runtime: "bash",
    });
    expect(execRes.status).toBe("failed");
    expect(execRes.failureClass).toBe("infra");
    expect(backupCreateCount.count).toBe(1);

    const detail = await t.query(api.sessions.getSessionDetail, {
      sessionId: plan.sessionId,
      ownerSecret,
    });
    expect(detail?.session.status).toBe("ready");
    expect(detail?.session.sandboxRef).toBe("bx-pinned-session-1");

    // If Session is cancelled mid-boot before internalMarkSessionReady runs, remote handle is killed immediately
    const slowKillMock = vi.fn(async () => {});
    const instaboxDesc = PROVIDER_CATALOG.find((p) => p.id === "instabox")!;
    setProviderRegistryForTests(
      createTestRegistry({
        instabox: {
          descriptor: instaboxDesc,
          configured: () => true,
          create: vi.fn(),
          killByRef: vi.fn(async () => {}),
          createSessionSandbox: async (spec) => {
            // Simulate operator cancelling the session while VM was booting
            await t.mutation(api.sessions.killSession, {
              sessionId: spec.sessionId as never,
              ownerSecret,
            });
            return {
              nativeId: "ib-aborted-mid-boot",
              async exec() {
                return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
              },
              async startDetached() {
                return { remoteCommandRef: "j:1" };
              },
              async pollDetached(_r, opts) {
                return {
                  status: "exited",
                  exitCode: 0,
                  stdoutChunk: "",
                  stderrChunk: "",
                  nextStdoutOffset: opts.stdoutOffset,
                  nextStderrOffset: opts.stderrOffset,
                };
              },
              async killDetached() {},
              async writeFile() {},
              async readFile() {
                return new Uint8Array(0);
              },
              async uploadArchive() {},
              async downloadArchive() {
                return new Uint8Array(0);
              },
              async renewTtl() {
                return { providerRenewed: true };
              },
              kill: slowKillMock,
            };
          },
        },
      }),
    );

    await t.mutation(internal.providers.seedProviders, {});

    const abortedPlan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      {
        source: "sdk",
        ownerId,
        providerId: "instabox",
        isByok: false,
        demoOnly: false,
      },
    );
    const abortedBoot = await t.action(internal.sessionRunner.bootSession, {
      sessionId: abortedPlan.sessionId,
      candidateProviders: ["instabox"],
      quickFallbackMs: null,
      ttlSeconds: 3600,
      maxTtlSeconds: 14400,
      skipReaper: true,
    });
    expect(abortedBoot.status).toBe("killed");
    expect(slowKillMock).toHaveBeenCalledTimes(1);
  });

  it("drives adaptive detached poller across active/quiet backoff ticks, enforces 4-command concurrency cap, and settles exact post-delete usage", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T14:00:00.000Z"));

    const killDetachedMock = vi.fn(async () => {});
    const pollTicksByCmd = new Map<string, number>();

    const instaboxDesc = PROVIDER_CATALOG.find((p) => p.id === "instabox")!;
    const createHandle = (ref: string): SessionSandboxHandle => ({
      nativeId: ref,
      async exec() {
        return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
      },
      async startDetached(command, opts) {
        return {
          remoteCommandRef: `job-${opts?.cmdId}:${command.slice(0, 8)}`,
        };
      },
      async pollDetached(remoteRef, opts) {
        const tick = (pollTicksByCmd.get(remoteRef) ?? 0) + 1;
        pollTicksByCmd.set(remoteRef, tick);

        // Adaptive sequence:
        // Tick 1 (at 2s): active stdout chunk -> schedules 2s
        // Tick 2 (at 4s): quiet -> backs off to 5s
        // Tick 3 (at 9s): quiet -> backs off to 10s
        // Tick 4 (at 19s): exited + stderr + stdout -> terminates cleanly!
        if (tick === 1) {
          return {
            status: "running",
            stdoutChunk: "line 1\n",
            stderrChunk: "",
            nextStdoutOffset: opts.stdoutOffset + 7,
            nextStderrOffset: opts.stderrOffset,
          };
        }
        if (tick === 2 || tick === 3) {
          return {
            status: "running",
            stdoutChunk: "",
            stderrChunk: "",
            nextStdoutOffset: opts.stdoutOffset,
            nextStderrOffset: opts.stderrOffset,
          };
        }
        return {
          status: "exited",
          exitCode: 0,
          stdoutChunk: "final line\n",
          stderrChunk: "diag\n",
          nextStdoutOffset: opts.stdoutOffset + 11,
          nextStderrOffset: opts.stderrOffset + 5,
        };
      },
      killDetached: killDetachedMock,
      async writeFile() {},
      async readFile() {
        return new Uint8Array(0);
      },
      async uploadArchive() {},
      async downloadArchive() {
        return new Uint8Array(0);
      },
      async renewTtl() {
        return { providerRenewed: true };
      },
      async kill() {},
    });

    setProviderRegistryForTests(
      createTestRegistry({
        instabox: {
          descriptor: instaboxDesc,
          configured: () => true,
          create: vi.fn(),
          killByRef: vi.fn(async () => {}),
          createSessionSandbox: async (spec) =>
            createHandle(`ib-poll-${spec.sessionId}`),
          connectSessionSandbox: async (ref) => createHandle(ref),
          getUsageByRef: async () => ({
            costUsd: 0.123456,
            exact: true,
            vcpuSeconds: 3600,
            memGiBSeconds: 7200,
            runningSeconds: 900,
            currency: "usd",
          }),
        },
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      {
        source: "sdk",
        providerId: "instabox",
        ttlSeconds: 3600,
        isByok: false,
        demoOnly: false,
      },
    );
    await t.action(internal.sessionRunner.bootSession, {
      sessionId: plan.sessionId,
      candidateProviders: ["instabox"],
      quickFallbackMs: null,
      ttlSeconds: 3600,
      maxTtlSeconds: 14400,
      skipReaper: true,
    });

    // Launch primary long detached command (runs across ticks via scheduler)
    const cmd1 = await t.action(internal.sessionRunner.startDetachedCommand, {
      sessionId: plan.sessionId,
      command: "playwright test --long",
      runtime: "bash",
    });

    // Start 3 more concurrent active commands without polling them yet -> hits 4/4 active cap
    const extraCmds = [];
    for (let i = 0; i < 3; i++) {
      const cmd = await t.action(internal.sessionRunner.startDetachedCommand, {
        sessionId: plan.sessionId,
        command: `worker-${i}`,
        runtime: "bash",
        skipBackgroundPoller: true,
      });
      extraCmds.push(cmd);
    }

    // 5th concurrent active command MUST throw concurrency_limit
    await expect(
      t.action(internal.sessionRunner.startDetachedCommand, {
        sessionId: plan.sessionId,
        command: "overflow-cmd",
        runtime: "bash",
        skipBackgroundPoller: true,
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "concurrency_limit" }),
    });

    // Kill one command individually -> Session stays ready & frees concurrency slot
    const killedOne = await t.action(
      internal.sessionRunner.killSessionCommand,
      {
        sessionId: plan.sessionId,
        commandId: extraCmds[0].commandId,
      },
    );
    expect(killedOne.status).toBe("killed");
    expect(killDetachedMock).toHaveBeenCalledTimes(1);

    // Advance virtual clock cleanly through 2s -> 5s -> 10s adaptive poll schedule
    await vi.advanceTimersByTimeAsync(2_100);
    let cmd1Detail = await t.query(
      internal.sessions.internalGetSessionCommandDetailWithCursor,
      {
        sessionId: String(plan.sessionId),
        commandId: String(cmd1.commandId),
      },
    );
    expect(cmd1Detail?.command.pollIntervalMs).toBe(2_000);
    expect(cmd1Detail?.logs.some((l) => l.text === "line 1")).toBe(true);

    // After quiet tick at +2s -> backs off to 5000ms
    await vi.advanceTimersByTimeAsync(2_100);
    cmd1Detail = await t.query(
      internal.sessions.internalGetSessionCommandDetailWithCursor,
      {
        sessionId: String(plan.sessionId),
        commandId: String(cmd1.commandId),
      },
    );
    expect(cmd1Detail?.command.pollIntervalMs).toBe(5_000);

    // After quiet tick at +5s -> backs off to 10000ms
    await vi.advanceTimersByTimeAsync(5_100);
    cmd1Detail = await t.query(
      internal.sessions.internalGetSessionCommandDetailWithCursor,
      {
        sessionId: String(plan.sessionId),
        commandId: String(cmd1.commandId),
      },
    );
    expect(cmd1Detail?.command.pollIntervalMs).toBe(10_000);

    // Final tick at +10s -> completes cleanly with exitCode 0 & separated stdout/stderr
    await vi.advanceTimersByTimeAsync(10_100);
    cmd1Detail = await t.query(
      internal.sessions.internalGetSessionCommandDetailWithCursor,
      {
        sessionId: String(plan.sessionId),
        commandId: String(cmd1.commandId),
      },
    );
    expect(cmd1Detail?.command.status).toBe("succeeded");
    expect(cmd1Detail?.command.exitCode).toBe(0);
    expect(
      cmd1Detail?.logs.some(
        (l) => l.stream === "stdout" && l.text === "final line",
      ),
    ).toBe(true);
    expect(
      cmd1Detail?.logs.some((l) => l.stream === "stderr" && l.text === "diag"),
    ).toBe(true);

    // Close session and verify exact USD usage settlement
    const closed = await t.action(
      internal.sessionRunner.closeOrKillSessionAction,
      {
        sessionId: plan.sessionId,
        mode: "close",
      },
    );
    expect(closed.status).toBe("closed");
    expect(closed.settledCostUsd).toBe(0.123456);
    expect(closed.costSettled).toBe(true);

    const budget = await t.query(api.guardrails.getSessionBudgetStatus, {});
    expect(budget.spentUsd).toBe(0.123456);
  });

  it("creates and extracts tar.gz archives cleanly while rejecting traversal paths", async () => {
    const tgz = await createTarGz([
      {
        path: "src/index.ts",
        bytes: new TextEncoder().encode("export const x = 1;\n"),
      },
      { path: "README.md", bytes: new TextEncoder().encode("# Demo\n") },
    ]);
    const extracted = await extractTarGz(tgz, 1024 * 1024);
    expect(extracted).toHaveLength(2);
    expect(extracted[0].path).toBe("src/index.ts");
    expect(new TextDecoder().decode(extracted[1].bytes)).toBe("# Demo\n");

    await expect(
      createTarGz([{ path: "../etc/passwd", bytes: new Uint8Array([1]) }]),
    ).rejects.toThrow(/traversal/i);
  });

  it.each(["close", "reap"] as const)(
    "keeps boot failover within size-matched Providers and prices the winning size on %s",
    async (ending) => {
      vi.useFakeTimers();
      const instabox = createMockProviderAdapter("instabox");
      vi.spyOn(instabox.adapter, "createSessionSandbox").mockRejectedValue(
        new ProviderAdapterError("instabox", "infra", "Capacity unavailable"),
      );
      const boxd = createMockProviderAdapter("boxd");
      setProviderRegistryForTests(
        createMockProviderRegistry({
          configured: ["instabox", "blaxel", "boxd"],
          adapters: { instabox: instabox.adapter, boxd: boxd.adapter },
        }),
      );
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      const plan = await t.mutation(
        internal.sessions.internalPlanAndCreateSession,
        {
          source: "sdk",
          policyOverride: "cheapest",
          size: "large",
          ttlSeconds: 3600,
          isByok: false,
          demoOnly: false,
        },
      );
      expect(plan.candidateProviders).toEqual(["instabox", "boxd"]);
      const boot = await t.action(internal.sessionRunner.bootSession, {
        sessionId: plan.sessionId,
        candidateProviders: plan.candidateProviders,
        quickFallbackMs: plan.quickFallbackMs,
        ttlSeconds: plan.ttlSeconds,
        maxTtlSeconds: 14_400,
        skipReaper: true,
      });
      expect(boot).toMatchObject({ status: "ready", selectedProvider: "boxd" });
      expect(
        await t.query(internal.sessions.internalGetSession, {
          sessionId: plan.sessionId,
        }),
      ).toMatchObject({ size: "large", resources: { vcpu: 4, memoryGb: 16 } });

      vi.advanceTimersByTime(3_600_000);
      if (ending === "close") {
        const closed = await t.action(
          internal.sessionRunner.closeOrKillSessionAction,
          { sessionId: plan.sessionId, mode: "close" },
        );
        expect(closed.costUsd).toBe(0.412);
      } else {
        const detail = await t.query(
          internal.sessions.internalGetSessionDetailWithCursor,
          { sessionId: plan.sessionId },
        );
        await t.mutation(internal.runs.internalReapExpiredLease, {
          leaseId: detail!.leases[0]._id,
          expectedExpiresAt: detail!.leases[0].expiresAt,
        });
        expect(
          await t.query(internal.sessions.internalGetSession, {
            sessionId: plan.sessionId,
          }),
        ).toMatchObject({ status: "timed_out", costUsd: 0.412 });
      }
    },
  );

  it("checks the most expensive fitting candidate for sized and default shared Sessions", async () => {
    setProviderRegistryForTests(
      createMockProviderRegistry({ configured: ["instabox", "boxd"] }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    await t.run((ctx) =>
      recordRealSessionSpend(ctx, { costUsd: 4.9, now: Date.now() }),
    );
    const plan = {
      source: "sdk",
      policyOverride: "cheapest",
      ttlSeconds: 3600,
      isByok: false,
      demoOnly: false,
    } as const;
    for (const size of ["large", undefined] as const) {
      await expect(
        t.mutation(internal.sessions.internalPlanAndCreateSession, {
          ...plan,
          size,
        }),
      ).rejects.toMatchObject({
        data: { code: "budget_exceeded", retryAfterMs: expect.any(Number) },
      });
    }
    expect(await t.run((ctx) => ctx.db.query("sessions").take(1))).toEqual([]);
    await expect(
      t.mutation(internal.sessions.internalPlanAndCreateSession, {
        ...plan,
        size: "large",
        providerId: "instabox",
      }),
    ).resolves.toMatchObject({ candidateProviders: ["instabox"] });
  });

  it("uses configured Docker for demo Sessions without consuming cloud spend or bypassing throttles", async () => {
    vi.useFakeTimers();
    setProviderRegistryForTests(
      createMockProviderRegistry({ configured: ["docker", "boxd"] }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    await t.run((ctx) =>
      recordRealSessionSpend(ctx, {
        costUsd: 5,
        now: Date.now(),
        isDemoUi: true,
      }),
    );
    const ownerSecret = demoVisitorSecret("local");
    const sessionId = await t.mutation(api.sessions.launchDemoSession, {
      ownerSecret,
      size: "xlarge",
    });
    await vi.advanceTimersByTimeAsync(100);
    await t.finishInProgressScheduledFunctions();
    const detail = await t.query(api.sessions.getSessionDetail, {
      sessionId,
      ownerSecret,
    });
    expect(detail?.session).toMatchObject({
      status: "ready",
      selectedProvider: "docker",
      costUsd: 0,
    });
    const provider = await t.query(internal.providers.internalGetProvider, {
      providerId: "docker",
    });
    expect(provider?.activeLeases).toBe(1);
    await t.mutation(api.sessions.killSession, { sessionId, ownerSecret });
    await launchAndKillDemo(t, ownerSecret);
    await expect(
      t.mutation(api.sessions.launchDemoSession, { ownerSecret }),
    ).rejects.toMatchObject(RATE_LIMITED);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(
      (
        await t.query(internal.providers.internalGetProvider, {
          providerId: "docker",
        })
      )?.activeLeases,
    ).toBe(0);
    expect(
      await t.run((ctx) => ctx.db.query("sessionBudgetLedger").first()),
    ).toMatchObject({ spentUsd: 5, realSessionsCount: 1 });
  });

  it("allows large demo Sessions and checks the demo sub-cap before queuing", async () => {
    vi.useFakeTimers();
    setProviderRegistryForTests(
      createMockProviderRegistry({ configured: ["instabox", "boxd"] }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = demoVisitorSecret("sized");
    await expect(
      t.mutation(api.sessions.launchDemoSession, {
        ownerSecret,
        size: "xlarge",
      }),
    ).rejects.toMatchObject({ data: { code: "size_requires_byok" } });
    const sessionId = await t.mutation(api.sessions.launchDemoSession, {
      ownerSecret,
      size: "large",
    });
    vi.advanceTimersByTime(0);
    await t.finishInProgressScheduledFunctions();
    const detail = await t.query(api.sessions.getSessionDetail, {
      sessionId,
      ownerSecret,
    });
    expect(detail?.session).toMatchObject({
      size: "large",
      resources: { vcpu: 4, memoryGb: 8 },
      status: "ready",
    });

    await t.run((ctx) =>
      recordRealSessionSpend(ctx, {
        costUsd: 1.99,
        now: Date.now(),
        isDemoUi: true,
      }),
    );
    // The cheaper InstaBox fits the remaining $0.01, but Boxd does not.
    await expect(
      t.mutation(api.sessions.launchDemoSession, {
        ownerSecret: demoVisitorSecret("sized-over-budget"),
        size: "large",
      }),
    ).rejects.toMatchObject({
      data: {
        code: "budget_exceeded",
        message: expect.stringContaining("$2.00/day"),
      },
    });
  });

  it("returns 422 size_unsupported for a website BYOK Session pinned to a BYOK provider without xlarge, and 403 size_requires_byok otherwise", async () => {
    setProviderRegistryForTests(
      createMockProviderRegistry({ configured: ["daytona", "boxd", "luxor"] }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const plan = (providerId: "daytona" | "luxor", byok: string[]) =>
      t.mutation(internal.sessions.internalPlanAndCreateSession, {
        source: "ui",
        providerId,
        size: "xlarge",
        ttlSeconds: 600,
        isByok: byok.length > 0,
        byokProviders: byok as ("daytona" | "boxd")[],
        demoOnly: false,
      });

    await expect(plan("daytona", ["daytona", "boxd"])).rejects.toMatchObject({
      data: {
        code: "size_unsupported",
        message: 'Pinned provider "Daytona" does not support size "xlarge"',
      },
    });
    // No BYOK keys, and no BYOK provider fitting xlarge, stay 403 size_requires_byok
    for (const [providerId, byok] of [
      ["daytona", []],
      ["luxor", []],
      ["daytona", ["daytona"]],
    ] as const) {
      await expect(plan(providerId, [...byok])).rejects.toMatchObject({
        data: { code: "size_requires_byok" },
      });
    }
    // A BYOK Session pinned to a provider without a key is refused (403) before the size check
    await expect(plan("luxor", ["boxd"])).rejects.toMatchObject({
      data: { code: "forbidden" },
    });
    expect(await t.run((ctx) => ctx.db.query("sessions").take(1))).toEqual([]);
  });

  it("launches a 120s real-provider demo session on the cheapest healthy provider and executes workspace commands", async () => {
    vi.useFakeTimers();
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const ownerSecret = "demo-session-owner-secret-1";
    const sessionId = await t.mutation(api.sessions.launchDemoSession, {
      ownerSecret,
    });

    await vi.advanceTimersByTimeAsync(100);
    await t.finishInProgressScheduledFunctions();
    await vi.advanceTimersByTimeAsync(5_000);
    await t.finishInProgressScheduledFunctions();

    const detail = await t.query(api.sessions.getSessionDetail, {
      sessionId,
      ownerSecret,
    });
    expect(detail).not.toBeNull();
    expect(detail!.session.selectedProvider).toBe("instabox");
    expect(detail!.session.ttlSeconds).toBe(120);
    expect(detail!.session.isByok).toBe(false);
    expect(
      detail!.logs.some((l) => l.text.includes("Wrote /tmp/kubik-demo.txt")),
    ).toBe(true);
    expect(
      detail!.logs.some((l) =>
        l.text.includes("kubik stateful session demo workspace"),
      ),
    ).toBe(true);

    // Cleanly reap/teardown the 120s lease
    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  it("rejects unsafe tar entry types (symlink, hardlink, PAX) and leading slashes during extractTarGz", async () => {
    const buildSyntheticTarGz = async (
      typeFlag: string,
      entryName: string,
    ): Promise<Uint8Array> => {
      const header = new Uint8Array(512);
      const enc = new TextEncoder();
      header.set(enc.encode(entryName).subarray(0, 100), 0);
      header.set(enc.encode("0000644\0"), 100);
      header.set(enc.encode("0000000\0"), 108);
      header.set(enc.encode("0000000\0"), 116);
      header.set(enc.encode("00000000000\0"), 124);
      header.set(enc.encode("00000000000\0"), 136);
      header.fill(0x20, 148, 156);
      header[156] = typeFlag.charCodeAt(0);
      header.set(enc.encode("ustar\0"), 257);
      header.set(enc.encode("00"), 263);

      const tar = new Uint8Array(512 + 1024);
      tar.set(header, 0);
      const compressed = await new Response(
        new Blob([tar]).stream().pipeThrough(new CompressionStream("gzip")),
      ).arrayBuffer();
      return new Uint8Array(compressed);
    };

    await expect(
      extractTarGz(await buildSyntheticTarGz("2", "evil-symlink"), 1024 * 1024),
    ).rejects.toThrow(/Unsupported or unsafe tar entry type/i);
    await expect(
      extractTarGz(
        await buildSyntheticTarGz("1", "evil-hardlink"),
        1024 * 1024,
      ),
    ).rejects.toThrow(/Unsupported or unsafe tar entry type/i);
    await expect(
      extractTarGz(
        await buildSyntheticTarGz("x", "PaxHeader/foo"),
        1024 * 1024,
      ),
    ).rejects.toThrow(/Unsupported or unsafe tar entry type/i);
    await expect(
      extractTarGz(await buildSyntheticTarGz("0", "/etc/passwd"), 1024 * 1024),
    ).rejects.toThrow(/Absolute archive entry path/i);
    // GNU/BSD `tar -C dir .` emits root "." / "./" directory entries; allow those
    // while continuing to reject absolute or traversal directory entries.
    await expect(
      extractTarGz(await buildSyntheticTarGz("5", "./"), 1024 * 1024),
    ).resolves.toEqual([]);
    await expect(
      extractTarGz(await buildSyntheticTarGz("5", "."), 1024 * 1024),
    ).resolves.toEqual([]);
    await expect(
      extractTarGz(await buildSyntheticTarGz("5", "../escape/"), 1024 * 1024),
    ).rejects.toThrow(/Archive path traversal/i);
    await expect(
      extractTarGz(await buildSyntheticTarGz("5", "/etc/"), 1024 * 1024),
    ).rejects.toThrow(/Absolute archive entry path/i);
  });

  it("packs massive multi-line and ultra-long outputs safely in packSessionOutputChunks", () => {
    const tenThousandLines = Array.from(
      { length: 10_000 },
      (_, i) => `line-${i}: output payload`,
    ).join("\n");
    const packedMany = packSessionOutputChunks(tenThousandLines);
    expect(packedMany.length).toBeLessThanOrEqual(64);
    expect(packedMany[packedMany.length - 1]).toContain("truncated");
    for (const chunk of packedMany) {
      expect(chunk.length).toBeLessThanOrEqual(4096);
    }

    const hugeLine = "x".repeat(12_000);
    const packedLong = packSessionOutputChunks(hugeLine);
    expect(packedLong).toHaveLength(3);
    expect(packedLong.join("").length).toBe(12_000);
    for (const chunk of packedLong) {
      expect(chunk.length).toBeLessThanOrEqual(4096);
    }
  });

  it("rate-limits UI demo Sessions per visitor without starving other visitors or operator sessions", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T13:00:00.000Z"));
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const visitorA = demoVisitorSecret("rate-a");
    for (let i = 0; i < 2; i++) {
      await launchAndKillDemo(t, visitorA);
    }

    // 3rd demo for the same visitor inside the minute hits the 2/min bucket.
    await expect(
      t.mutation(api.sessions.launchDemoSession, { ownerSecret: visitorA }),
    ).rejects.toMatchObject(RATE_LIMITED);

    // Another visitor has their own bucket.
    await expect(
      t.mutation(api.sessions.launchDemoSession, {
        ownerSecret: demoVisitorSecret("rate-b"),
      }),
    ).resolves.toBeDefined();

    // Operator sessions still have reserved pool & separate sdk: rate bucket
    await expect(createOperatorSession(t, "ops-rate-test")).resolves.toEqual(
      expect.objectContaining({ sessionId: expect.anything() }),
    );

    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  it("limits each visitor to 3 UI demo Sessions per UTC day", async () => {
    vi.useFakeTimers();
    const start = Date.parse("2026-12-16T13:05:00.000Z");
    vi.setSystemTime(start);
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const visitorA = demoVisitorSecret("daily-a");
    for (let i = 0; i < DEMO_SESSIONS_PER_VISITOR_PER_DAY; i++) {
      // Step past the per-minute bucket so only the daily cap can trip.
      vi.setSystemTime(start + i * 61_000);
      await launchAndKillDemo(t, visitorA);
    }

    vi.setSystemTime(start + DEMO_SESSIONS_PER_VISITOR_PER_DAY * 61_000);
    const error = await t
      .mutation(api.sessions.launchDemoSession, { ownerSecret: visitorA })
      .catch((e: unknown) => e);
    expect(error).toMatchObject(RATE_LIMITED);
    // A per-minute refusal retries within a minute; the daily one does not.
    expect(
      (error as ConvexError<{ retryAfterMs: number }>).data.retryAfterMs,
    ).toBeGreaterThan(60_000);
    await expect(
      t.mutation(api.sessions.launchDemoSession, {
        ownerSecret: demoVisitorSecret("daily-b"),
      }),
    ).resolves.toBeDefined();

    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  it("caps UI demo Sessions at 100/day across all visitors", async () => {
    vi.useFakeTimers();
    const start = Date.parse("2026-12-16T13:30:00.000Z");
    vi.setSystemTime(start);
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    // The daily demo bucket is sharded; pinned to two shards it holds half
    // the cap.
    onTestFinished(pinRateLimiterShards());
    const demosToFill = GLOBAL_DEMO_SESSIONS_PER_DAY / 2;

    // Each demo is killed before the next, and 11s between launches keeps
    // the global 6/min Session bucket refilled.
    for (let i = 0; i < demosToFill; i++) {
      vi.setSystemTime(start + i * 11_000);
      await launchAndKillDemo(t, demoVisitorSecret(`global-day-${i}`));
    }

    vi.setSystemTime(start + demosToFill * 11_000);
    const overDayCap = await t
      .mutation(api.sessions.launchDemoSession, {
        ownerSecret: demoVisitorSecret("global-day-over"),
      })
      .catch((e: unknown) => e);
    expect(overDayCap).toMatchObject(RATE_LIMITED);
    // The daily window tripped, not a per-minute bucket.
    expect(
      (overDayCap as ConvexError<{ retryAfterMs: number }>).data.retryAfterMs,
    ).toBeGreaterThan(60_000);

    // 100 demos exceed the 60/day Sessions bucket, yet operator sessions start.
    await expect(
      createOperatorSession(t, "ops-after-demo-day"),
    ).resolves.toEqual(
      expect.objectContaining({ sessionId: expect.anything() }),
    );

    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  it("does not spend the 60/day Sessions bucket on UI demo Sessions", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T13:40:00.000Z"));
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const sessionsLeftToday = () =>
      t.run(
        async (ctx) =>
          (
            await rateLimiter.getValue(ctx, "globalRealSessionsPerDay", {
              key: "global",
            })
          ).value,
      );
    const before = await sessionsLeftToday();

    await launchAndKillDemo(t, demoVisitorSecret("day-bucket"));
    expect(await sessionsLeftToday()).toBe(before);

    await createOperatorSession(t, "ops-day-bucket");
    expect(await sessionsLeftToday()).toBe(before - 1);

    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  it("allows 3 active UI demo Sessions and refuses the 4th while operator sessions still start", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T13:10:00.000Z"));
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    for (let i = 0; i < MAX_ACTIVE_DEMO_SESSIONS; i++) {
      await t.mutation(api.sessions.launchDemoSession, {
        ownerSecret: demoVisitorSecret(`conc-${i}`),
      });
    }

    await expect(
      t.mutation(api.sessions.launchDemoSession, {
        ownerSecret: demoVisitorSecret("conc-4th"),
      }),
    ).rejects.toMatchObject(CONCURRENCY_LIMITED);

    await expect(
      createOperatorSession(t, "ops-conc-slot-test"),
    ).resolves.toEqual(
      expect.objectContaining({ sessionId: expect.anything() }),
    );

    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  it("never lets UI demo Sessions take the reserved last MAX_ACTIVE_REAL_SESSIONS slot", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T13:15:00.000Z"));
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    // 3 operator + 2 demo Sessions leave exactly the reserved slot of 6 free.
    const opsKey = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "ops-reserved-fill",
    });
    for (let i = 0; i < 3; i++) {
      await createOperatorSessionWithKey(t, opsKey.apiKeyId);
    }
    for (let i = 0; i < 2; i++) {
      await t.mutation(api.sessions.launchDemoSession, {
        ownerSecret: demoVisitorSecret(`reserved-${i}`),
      });
    }

    // Under the 3-demo cap, but the only free slot is the reserved one.
    await expect(
      t.mutation(api.sessions.launchDemoSession, {
        ownerSecret: demoVisitorSecret("reserved-3rd"),
      }),
    ).rejects.toMatchObject(CONCURRENCY_LIMITED);

    // An operator Session takes the reserved slot, then the pool is full.
    await expect(
      createOperatorSession(t, "ops-reserved-last"),
    ).resolves.toEqual(
      expect.objectContaining({ sessionId: expect.anything() }),
    );
    await expect(
      createOperatorSession(t, "ops-reserved-over"),
    ).rejects.toMatchObject(CONCURRENCY_LIMITED);

    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  it("caps UI demo Session spend at $2.00/day while operator sessions continue", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-16T13:20:00.000Z"));
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const recordDemoSpend = (costUsd: number) =>
      t.run(async (ctx) => {
        await recordRealSessionSpend(ctx, {
          costUsd,
          now: Date.now(),
          isDemoUi: true,
        });
      });

    // $1.99 of demo spend is under the cap, so a demo still launches.
    await recordDemoSpend(1.99);
    await expect(
      t.mutation(api.sessions.launchDemoSession, {
        ownerSecret: demoVisitorSecret("cap-a"),
      }),
    ).resolves.toBeDefined();

    await recordDemoSpend(0.01);
    await expect(
      t.mutation(api.sessions.launchDemoSession, {
        ownerSecret: demoVisitorSecret("cap-b"),
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({
        code: "budget_exceeded",
        message: expect.stringContaining("$2.00/day"),
      }),
    });

    // The $5.00 Sessions cap is not reached, so operator sessions still start.
    await expect(createOperatorSession(t, "ops-demo-cap")).resolves.toEqual(
      expect.objectContaining({ sessionId: expect.anything() }),
    );

    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  it("enforces HARD_SESSION_MAX_TTL_SECONDS 24h ceiling strictly during renewSessionTtl", async () => {
    vi.useFakeTimers();
    const baseMs = Date.parse("2026-12-16T00:00:00.000Z");
    vi.setSystemTime(baseMs);

    const renewTtlCalls: Array<{ ttl: number; createdAt?: number }> = [];
    const ibDesc = PROVIDER_CATALOG.find((p) => p.id === "instabox")!;
    setProviderRegistryForTests(
      createTestRegistry({
        instabox: {
          descriptor: ibDesc,
          configured: () => true,
          create: vi.fn(),
          killByRef: vi.fn(async () => {}),
          createSessionSandbox: async () => ({
            nativeId: "ib-hard-cap-1",
            async exec() {
              return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
            },
            async startDetached() {
              return { remoteCommandRef: "j:1" };
            },
            async pollDetached(_r, opts) {
              return {
                status: "exited",
                exitCode: 0,
                stdoutChunk: "",
                stderrChunk: "",
                nextStdoutOffset: opts.stdoutOffset,
                nextStderrOffset: opts.stderrOffset,
              };
            },
            async killDetached() {},
            async writeFile() {},
            async readFile() {
              return new Uint8Array(0);
            },
            async uploadArchive() {},
            async downloadArchive() {
              return new Uint8Array(0);
            },
            async renewTtl(ttl, createdAt) {
              renewTtlCalls.push({ ttl, createdAt });
              return { providerRenewed: true };
            },
            async kill() {},
          }),
          connectSessionSandbox: async (ref) => ({
            nativeId: ref,
            async exec() {
              return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
            },
            async startDetached() {
              return { remoteCommandRef: "j:1" };
            },
            async pollDetached(_r, opts) {
              return {
                status: "exited",
                exitCode: 0,
                stdoutChunk: "",
                stderrChunk: "",
                nextStdoutOffset: opts.stdoutOffset,
                nextStderrOffset: opts.stderrOffset,
              };
            },
            async killDetached() {},
            async writeFile() {},
            async readFile() {
              return new Uint8Array(0);
            },
            async uploadArchive() {},
            async downloadArchive() {
              return new Uint8Array(0);
            },
            async renewTtl(ttl, createdAt) {
              renewTtlCalls.push({ ttl, createdAt });
              return { providerRenewed: true };
            },
            async kill() {},
          }),
        },
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const opsKey = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "ops-hard-cap",
    });
    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      {
        source: "sdk",
        ownerId: "operator",
        apiKeyId: opsKey.apiKeyId,
        visibility: "private",
        providerId: "instabox",
        ttlSeconds: 14_400,
        isByok: false,
        demoOnly: false,
      },
    );
    await t.action(internal.sessionRunner.bootSession, {
      sessionId: plan.sessionId,
      candidateProviders: ["instabox"],
      quickFallbackMs: null,
      ttlSeconds: 14_400,
      maxTtlSeconds: 14_400,
      skipReaper: true,
    });

    const sessionRow = await t.query(internal.sessions.internalGetSession, {
      sessionId: plan.sessionId,
    });
    const hardCapAt = sessionRow!.createdAt + 86_400_000;

    // 10s remaining before 24h cap -> must cap at 10s (NOT clamp up to 60s!)
    vi.setSystemTime(hardCapAt - 10_000);
    const renewed = await t.action(
      internal.sessionRunner.renewSessionTtlAction,
      {
        sessionId: plan.sessionId,
        ttlSeconds: 3_600,
      },
    );
    expect(renewed.ttlSeconds).toBe(10);
    expect(renewed.ttlDeadlineAt).toBeLessThanOrEqual(hardCapAt);
    expect(renewTtlCalls[renewTtlCalls.length - 1]?.ttl).toBe(10);

    // At or past 24h hard cap -> must throw conflict immediately
    vi.setSystemTime(hardCapAt);
    await expect(
      t.action(internal.sessionRunner.renewSessionTtlAction, {
        sessionId: plan.sessionId,
        ttlSeconds: 3_600,
      }),
    ).rejects.toThrow("24-hour maximum lifetime limit");
  });

  it("caps renewSessionTtl at the hard deadline any Session handle reports", async () => {
    vi.useFakeTimers();
    const baseMs = Date.parse("2026-12-16T00:00:00.000Z");
    vi.setSystemTime(baseMs);
    // A fixed-TTL Provider (Modal, Smol Machines) kills the sandbox 2 h in,
    // well before the 24 h Session ceiling.
    const providerDeadlineAt = baseMs + 7_200_000;

    const modalDesc = PROVIDER_CATALOG.find((p) => p.id === "modal")!;
    const renewTtlCalls: Array<{ ttl: number; createdAt?: number }> = [];
    const sessionHandle = (nativeId: string): SessionSandboxHandle => ({
      nativeId,
      hardDeadlineAt: providerDeadlineAt,
      async exec() {
        return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
      },
      async startDetached() {
        return { remoteCommandRef: "j:1" };
      },
      async pollDetached(_r, opts) {
        return {
          status: "exited",
          exitCode: 0,
          stdoutChunk: "",
          stderrChunk: "",
          nextStdoutOffset: opts.stdoutOffset,
          nextStderrOffset: opts.stderrOffset,
        };
      },
      async killDetached() {},
      async writeFile() {},
      async readFile() {
        return new Uint8Array(0);
      },
      async uploadArchive() {},
      async downloadArchive() {
        return new Uint8Array(0);
      },
      async renewTtl(ttl, createdAt) {
        renewTtlCalls.push({ ttl, createdAt });
        return { providerRenewed: false };
      },
      async kill() {},
    });
    setProviderRegistryForTests(
      createTestRegistry({
        modal: {
          descriptor: modalDesc,
          configured: () => true,
          create: vi.fn(),
          killByRef: vi.fn(async () => {}),
          createSessionSandbox: async () => sessionHandle("modal-fixed-1"),
          connectSessionSandbox: async (ref) => sessionHandle(ref),
        },
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const opsKey = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "ops-provider-deadline",
    });
    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      {
        source: "sdk",
        ownerId: "operator",
        apiKeyId: opsKey.apiKeyId,
        visibility: "private",
        providerId: "modal",
        ttlSeconds: 3_600,
        isByok: false,
        demoOnly: false,
      },
    );
    await t.action(internal.sessionRunner.bootSession, {
      sessionId: plan.sessionId,
      candidateProviders: ["modal"],
      quickFallbackMs: null,
      ttlSeconds: 3_600,
      maxTtlSeconds: 7_200,
      skipReaper: true,
    });

    // The handle's fixed Provider kill deadline is persisted on the Session.
    const sessionRow = await t.query(internal.sessions.internalGetSession, {
      sessionId: plan.sessionId,
    });
    expect(sessionRow!.providerDeadlineAt).toBe(providerDeadlineAt);

    // 10 s before the Provider's fixed deadline the renewal caps at 10 s.
    vi.setSystemTime(providerDeadlineAt - 10_000);
    const renewed = await t.action(
      internal.sessionRunner.renewSessionTtlAction,
      {
        sessionId: plan.sessionId,
        ttlSeconds: 3_600,
      },
    );
    expect(renewed.ttlSeconds).toBe(10);
    expect(renewed.ttlDeadlineAt).toBeLessThanOrEqual(providerDeadlineAt);
    expect(renewTtlCalls[renewTtlCalls.length - 1]?.ttl).toBe(10);

    // At the fixed Provider deadline the renewal refuses with the
    // Provider-lifetime message, not the 24 h one.
    vi.setSystemTime(providerDeadlineAt);
    await expect(
      t.action(internal.sessionRunner.renewSessionTtlAction, {
        sessionId: plan.sessionId,
        ttlSeconds: 3_600,
      }),
    ).rejects.toThrow("Provider lifetime limit");
  });

  it("prevents close-during-boot races from booting or leaving active leases on closed sessions", async () => {
    vi.useFakeTimers();
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "close-during-boot-owner-secret-1";
    const ownerId = `anon:${await sha256Hex(ownerSecret)}`;

    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      {
        source: "sdk",
        ownerId,
        visibility: "private",
        providerId: "instabox",
        isByok: false,
        demoOnly: false,
      },
    );

    const closeBegin = await t.mutation(
      internal.sessions.internalBeginCloseSession,
      { sessionId: plan.sessionId, mode: "close" },
    );
    expect(closeBegin.alreadyTerminal).toBe(false);
    expect(closeBegin.status).toBe("closing");

    // In-flight boot step must abort cleanly instead of transitioning closing -> booting
    const bootAttempt = await t.mutation(
      internal.sessions.internalMarkSessionBooting,
      {
        sessionId: plan.sessionId,
        providerId: "instabox",
        attemptNumber: 1,
      },
    );
    expect(bootAttempt.proceed).toBe(false);

    // Finalizing session sweeps any stray active lease cleanly
    await t.run(async (ctx) => {
      await ctx.db.insert("sandboxLeases", {
        ownerKind: "session",
        sessionId: plan.sessionId,
        providerId: "instabox",
        sandboxRef: "stray-ref-1",
        status: "active",
        createdAt: Date.now(),
        expiresAt: Date.now() + 60_000,
        reapedAt: null,
      });
    });

    await t.mutation(internal.sessions.internalFinalizeSession, {
      sessionId: plan.sessionId,
      status: "closed",
      costUsd: 0,
      settledCostUsd: null,
      costSettled: false,
    });

    const state = await t.run(async (ctx) => {
      const s = await ctx.db.get("sessions", plan.sessionId);
      const leases = await ctx.db
        .query("sandboxLeases")
        .withIndex("by_sessionId", (q) => q.eq("sessionId", plan.sessionId))
        .collect();
      return { status: s?.status, leaseStatuses: leases.map((l) => l.status) };
    });
    expect(state.status).toBe("closed");
    expect(state.leaseStatuses).toEqual(["released"]);

    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });
});

describe("Delayed Session cost re-settle after Provider metering catches up", () => {
  afterEach(() => {
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  async function bootAndClose(options: {
    usage: (callNumber: number) => ProviderUsageSummary | null;
    isByok?: boolean;
  }) {
    const usageCalls: Array<{ creds: unknown }> = [];
    const mock = createMockProviderAdapter("instabox", { configured: true });
    const adapter: SandboxProviderAdapter = {
      ...mock.adapter,
      async getUsageByRef(_ref, creds) {
        usageCalls.push({ creds });
        return options.usage(usageCalls.length);
      },
    };
    setProviderRegistryForTests(createTestRegistry({ instabox: adapter }));

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const isByok = options.isByok ?? false;
    const credentials = isByok
      ? { instaboxApiKey: "ib_byok_test_key", byokOnly: true }
      : undefined;
    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      {
        source: "sdk",
        providerId: "instabox",
        ttlSeconds: 600,
        isByok,
        ...(isByok ? { byokProviders: ["instabox" as const] } : {}),
        demoOnly: false,
      },
    );
    await t.action(internal.sessionRunner.bootSession, {
      sessionId: plan.sessionId,
      candidateProviders: ["instabox"],
      quickFallbackMs: null,
      ttlSeconds: 600,
      maxTtlSeconds: 14400,
      skipReaper: true,
      ...(credentials ? { credentials } : {}),
    });
    await vi.advanceTimersByTimeAsync(30_000);
    const closed = await t.action(
      internal.sessionRunner.closeOrKillSessionAction,
      {
        sessionId: plan.sessionId,
        mode: "close",
        ...(credentials ? { credentials } : {}),
      },
    );
    return { t, sessionId: plan.sessionId, closed, usageCalls };
  }

  async function pendingResettles(t: ReturnType<typeof createKubikConvexTest>) {
    return await t.run(async (ctx) => {
      const rows = await ctx.db.system.query("_scheduled_functions").collect();
      return rows.filter(
        (row) =>
          row.name.includes("resettleSessionCost") &&
          row.state.kind === "pending",
      );
    });
  }

  it("settles the exact cost once the Provider stops returning unknown usage after close", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T10:00:00.000Z"));
    const { t, sessionId, closed } = await bootAndClose({
      usage: (call) =>
        call === 1
          ? null
          : {
              costUsd: 0.000241,
              exact: true,
              vcpuSeconds: 13,
              memGiBSeconds: 13,
              runningSeconds: 13,
              currency: "usd",
            },
    });
    expect(closed.costSettled).toBe(false);
    expect(closed.settledCostUsd).toBeNull();
    expect(await pendingResettles(t)).toHaveLength(1);

    await vi.advanceTimersByTimeAsync(90_000);
    await t.finishInProgressScheduledFunctions();

    const session = await t.query(internal.sessions.internalGetSession, {
      sessionId,
    });
    expect(session?.status).toBe("closed");
    expect(session?.costUsd).toBe(0.000241);
    expect(session?.settledCostUsd).toBe(0.000241);
    expect(session?.costSettled).toBe(true);
    expect(await pendingResettles(t)).toHaveLength(0);
  });

  it("stops after three re-settle attempts when usage never becomes exact and keeps the close-time estimate", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T11:00:00.000Z"));
    const { t, sessionId, closed, usageCalls } = await bootAndClose({
      usage: () => null,
    });
    expect(closed.costSettled).toBe(false);
    expect(closed.costUsd).toBeGreaterThan(0);
    expect(usageCalls).toHaveLength(1);

    for (const delayMs of [90_000, 180_000, 360_000]) {
      expect(await pendingResettles(t)).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(delayMs);
      await t.finishInProgressScheduledFunctions();
    }
    expect(usageCalls).toHaveLength(4);
    expect(await pendingResettles(t)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(3_600_000);
    await t.finishInProgressScheduledFunctions();
    expect(usageCalls).toHaveLength(4);
    expect(usageCalls.every((call) => call.creds === undefined)).toBe(true);

    const session = await t.query(internal.sessions.internalGetSession, {
      sessionId,
    });
    expect(session?.costUsd).toBe(closed.costUsd);
    expect(session?.settledCostUsd).toBeNull();
    expect(session?.costSettled).toBe(false);
  });

  it("never schedules a re-settle for a BYOK Session", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T12:00:00.000Z"));
    const { t, closed, usageCalls } = await bootAndClose({
      usage: () => null,
      isByok: true,
    });
    expect(closed.status).toBe("closed");
    expect(closed.costSettled).toBe(false);
    expect(usageCalls).toHaveLength(1);
    expect(await pendingResettles(t)).toHaveLength(0);

    await vi.advanceTimersByTimeAsync(3_600_000);
    await t.finishInProgressScheduledFunctions();
    expect(usageCalls).toHaveLength(1);
  });

  it("does not schedule a re-settle when the cost is already exact at close, and the delayed settlement is a no-op on settled or open Sessions", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T13:00:00.000Z"));
    const { t, closed, usageCalls } = await bootAndClose({
      usage: () => ({
        costUsd: 0.000685,
        exact: true,
        runningSeconds: 37,
        currency: "usd",
      }),
    });
    expect(closed.costSettled).toBe(true);
    expect(closed.settledCostUsd).toBe(0.000685);
    expect(usageCalls).toHaveLength(1);
    expect(await pendingResettles(t)).toHaveLength(0);

    const { sessionId } = await t.run(async (ctx) => {
      const row = await ctx.db.query("sessions").first();
      return { sessionId: row!._id };
    });
    const applied = await t.mutation(
      internal.sessions.internalApplyDelayedCostSettlement,
      { sessionId, costUsd: 9.99 },
    );
    expect(applied).toBe(false);
    const openPlan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      {
        source: "sdk",
        providerId: "instabox",
        isByok: false,
        demoOnly: false,
      },
    );
    expect(
      await t.mutation(internal.sessions.internalApplyDelayedCostSettlement, {
        sessionId: openPlan.sessionId,
        costUsd: 9.99,
      }),
    ).toBe(false);
    const after = await t.query(internal.sessions.internalGetSession, {
      sessionId,
    });
    expect(after?.costUsd).toBe(0.000685);
    expect(after?.settledCostUsd).toBe(0.000685);
  });
});

describe("Custom Image Sessions (Ticket 09)", () => {
  const image = "oven/bun:1.2.21-debian";
  const basePlan = {
    source: "sdk",
    ttlSeconds: 3600,
    isByok: false,
    demoOnly: false,
  } as const;

  /** Makes a mock Provider report the given missing tools for the post-boot tool check. */
  function reportMissingTools(
    mock: ReturnType<typeof createMockProviderAdapter>,
    missing: string[],
  ) {
    const original = mock.adapter.createSessionSandbox!.bind(mock.adapter);
    mock.adapter.createSessionSandbox = async (spec, creds) => {
      const handle = await original(spec, creds);
      handle.exec = vi.fn(async (command: string) => ({
        exitCode: 0,
        stdout: command.includes("command -v")
          ? missing.map((tool) => `${tool}\n`).join("")
          : "",
        stderr: "",
        durationMs: 1,
      }));
      return handle;
    };
  }

  beforeEach(() => {
    setProviderRegistryForTests(createTestRegistry());
  });

  afterEach(() => {
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  it("stores the image, routes only to oci Providers without a quick fallback, and passes the image to the adapter", async () => {
    const daytona = createMockProviderAdapter("daytona");
    const create = vi.spyOn(daytona.adapter, "createSessionSandbox");
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["daytona", "instabox", "luxor"],
        adapters: { daytona: daytona.adapter },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      { ...basePlan, policyOverride: "failover_chain", image },
    );
    expect(plan.candidateProviders).toEqual(["daytona"]);
    expect(plan.quickFallbackMs).toBeNull();
    expect(plan.image).toBe(image);
    const stored = await t.query(internal.sessions.internalGetSession, {
      sessionId: plan.sessionId,
    });
    expect(stored?.image).toBe(image);

    const noImage = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      { ...basePlan, policyOverride: "failover_chain" },
    );
    expect(noImage.quickFallbackMs).toBe(2000);
    expect(noImage.image).toBeUndefined();

    const boot = await t.action(internal.sessionRunner.bootSession, {
      sessionId: plan.sessionId,
      candidateProviders: plan.candidateProviders,
      quickFallbackMs: plan.quickFallbackMs,
      ttlSeconds: plan.ttlSeconds,
      maxTtlSeconds: 14400,
      skipReaper: true,
    });
    expect(boot.status).toBe("ready");
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ image }),
      undefined,
    );
  });

  it("rejects untagged, latest and malformed image references as bad_request", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    for (const bad of [
      "",
      "ubuntu",
      "oven/bun",
      "ubuntu:latest",
      "ubuntu:LATEST",
      "https://docker.io/library/ubuntu:22.04",
      "user:pass@ghcr.io/org/app:1.0",
      "ubuntu :22.04",
    ]) {
      await expect(
        t.mutation(internal.sessions.internalPlanAndCreateSession, {
          ...basePlan,
          image: bad,
        }),
      ).rejects.toMatchObject({ data: { code: "bad_request" } });
    }
    expect(await t.run((ctx) => ctx.db.query("sessions").take(1))).toEqual([]);
  });

  it("refuses images for website demo Sessions and for demo-scoped keys without BYOK", async () => {
    setProviderRegistryForTests(
      createMockProviderRegistry({ configured: ["daytona", "boxd"] }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    await expect(
      t.mutation(internal.sessions.internalPlanAndCreateSession, {
        ...basePlan,
        source: "ui",
        image,
      }),
    ).rejects.toMatchObject({ data: { code: "forbidden" } });
    await expect(
      t.mutation(internal.sessions.internalPlanAndCreateSession, {
        ...basePlan,
        demoOnly: true,
        image,
      }),
    ).rejects.toMatchObject({ data: { code: "forbidden" } });
    // BYOK callers may use images, even with a demo-scoped key.
    await expect(
      t.mutation(internal.sessions.internalPlanAndCreateSession, {
        ...basePlan,
        demoOnly: true,
        isByok: true,
        byokProviders: ["daytona"],
        image,
      }),
    ).resolves.toMatchObject({ candidateProviders: ["daytona"], image });
    expect(
      await t.run((ctx) => ctx.db.query("sessions").collect()),
    ).toHaveLength(1);
  });

  it("returns image_unsupported listing the oci Providers when none of the configured ones fits", async () => {
    setProviderRegistryForTests(
      createMockProviderRegistry({ configured: ["instabox", "luxor"] }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const expected = {
      code: "image_unsupported",
      details: {
        image,
        providers: [
          "archil",
          "boxd",
          "daytona",
          "modal",
          "smolmachines",
          "sprites",
        ],
      },
    };
    await expect(
      t.mutation(internal.sessions.internalPlanAndCreateSession, {
        ...basePlan,
        image,
      }),
    ).rejects.toMatchObject({ data: expected });
    await expect(
      t.mutation(internal.sessions.internalPlanAndCreateSession, {
        ...basePlan,
        image,
        providerId: "instabox",
      }),
    ).rejects.toMatchObject({ data: expected });
    expect(await t.run((ctx) => ctx.db.query("sessions").take(1))).toEqual([]);
  });

  it("combines image and size filters and fails with a clear 422 when the intersection is empty", async () => {
    setProviderRegistryForTests(
      createMockProviderRegistry({ configured: ["daytona", "luxor", "boxd"] }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    // Luxor has xlarge but no images; Boxd has both.
    await expect(
      t.mutation(internal.sessions.internalPlanAndCreateSession, {
        ...basePlan,
        policyOverride: "cheapest",
        image,
        size: "xlarge",
        byokProviders: ["boxd"],
        isByok: true,
      }),
    ).resolves.toMatchObject({
      candidateProviders: ["boxd"],
      size: "xlarge",
      image,
    });

    setProviderRegistryForTests(
      createMockProviderRegistry({ configured: ["daytona", "luxor"] }),
    );
    await expect(
      t.mutation(internal.sessions.internalPlanAndCreateSession, {
        ...basePlan,
        image,
        size: "xlarge",
        byokProviders: ["daytona", "luxor"],
        isByok: true,
      }),
    ).rejects.toMatchObject({
      // The size passes (Luxor) and no Provider left after it takes images, as POST /v1/plan reports.
      data: {
        code: "image_unsupported",
        message: expect.stringContaining("custom images"),
        details: { image },
      },
    });
  });

  it("returns idempotency_conflict when a retry changes the image", async () => {
    setProviderRegistryForTests(
      createMockProviderRegistry({ configured: ["daytona", "boxd"] }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { apiKeyId } = await t.mutation(
      internal.apiKeys.internalCreateApiKey,
      { name: "image-idempotency" },
    );
    const plan = (imageArg?: string) =>
      t.mutation(internal.sessions.internalPlanAndCreateSession, {
        ...basePlan,
        apiKeyId,
        idempotencyKey: "image-key",
        ...(imageArg ? { image: imageArg } : {}),
      });

    const first = await plan(image);
    const retry = await plan(image);
    expect(retry).toMatchObject({
      deduplicated: true,
      sessionId: first.sessionId,
      image,
    });
    for (const other of ["oven/bun:1.2.20-debian", undefined]) {
      await expect(plan(other)).rejects.toMatchObject({
        data: { code: "idempotency_conflict" },
      });
    }
  });

  it("checks the worst-case budget over the image-eligible candidates", async () => {
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["daytona", "instabox", "boxd"],
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    await t.run((ctx) =>
      recordRealSessionSpend(ctx, { costUsd: 4.9, now: Date.now() }),
    );

    // Boxd at large costs ~$0.41 for an hour, more than the $0.10 left.
    await expect(
      t.mutation(internal.sessions.internalPlanAndCreateSession, {
        ...basePlan,
        image,
        size: "large",
      }),
    ).rejects.toMatchObject({
      data: { code: "budget_exceeded", retryAfterMs: expect.any(Number) },
    });
    expect(await t.run((ctx) => ctx.db.query("sessions").take(1))).toEqual([]);
    // BYOK skips the shared budget.
    await expect(
      t.mutation(internal.sessions.internalPlanAndCreateSession, {
        ...basePlan,
        image,
        size: "large",
        isByok: true,
        byokProviders: ["boxd"],
      }),
    ).resolves.toMatchObject({ candidateProviders: ["boxd"] });
  });

  it("fails a Session as setup with the missing tools, kills the sandbox and does not fail over", async () => {
    const daytona = createMockProviderAdapter("daytona");
    const boxd = createMockProviderAdapter("boxd");
    reportMissingTools(daytona, ["setsid", "dd"]);
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["daytona", "boxd"],
        adapters: { daytona: daytona.adapter, boxd: boxd.adapter },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      { ...basePlan, policyOverride: "failover_chain", image },
    );
    expect(plan.candidateProviders).toEqual(["daytona", "boxd"]);

    const boot = await t.action(internal.sessionRunner.bootSession, {
      sessionId: plan.sessionId,
      candidateProviders: plan.candidateProviders,
      quickFallbackMs: plan.quickFallbackMs,
      ttlSeconds: plan.ttlSeconds,
      maxTtlSeconds: 14400,
      skipReaper: true,
    });

    expect(boot.status).toBe("failed");
    expect(boot.failureClass).toBe("setup");
    expect(boot.errorMessage).toContain("setsid, dd");
    expect(daytona.sessionCreateCalls).toBe(1);
    expect(boxd.sessionCreateCalls).toBe(0);
    expect(daytona.handleKillCalls).toHaveLength(1);
    const session = await t.query(internal.sessions.internalGetSession, {
      sessionId: plan.sessionId,
    });
    expect(session).toMatchObject({
      status: "failed",
      failureClass: "setup",
      selectedProvider: "daytona",
    });
  });

  it("still fails over on infra errors and verifies the image on the next candidate", async () => {
    const boxd = createMockProviderAdapter("boxd");
    const boxdCreate = vi.spyOn(boxd.adapter, "createSessionSandbox");
    const daytonaDescriptor = PROVIDER_CATALOG.find((p) => p.id === "daytona")!;
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["daytona", "boxd"],
        adapters: {
          boxd: boxd.adapter,
          daytona: {
            descriptor: daytonaDescriptor,
            configured: () => true,
            create: vi.fn(),
            killByRef: vi.fn(async () => {}),
            createSessionSandbox: async () => {
              throw new ProviderAdapterError(
                "daytona",
                "infra",
                "Daytona image pull capacity exhausted",
                503,
              );
            },
          },
        },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      { ...basePlan, policyOverride: "failover_chain", image },
    );

    const boot = await t.action(internal.sessionRunner.bootSession, {
      sessionId: plan.sessionId,
      candidateProviders: ["daytona", "boxd"],
      quickFallbackMs: plan.quickFallbackMs,
      ttlSeconds: plan.ttlSeconds,
      maxTtlSeconds: 14400,
      skipReaper: true,
    });

    expect(boot).toMatchObject({ status: "ready", selectedProvider: "boxd" });
    expect(boxdCreate).toHaveBeenCalledWith(
      expect.objectContaining({ image, attemptNumber: 2 }),
      undefined,
    );
  });

  it("does not run the tool check for Sessions without an image", async () => {
    const daytona = createMockProviderAdapter("daytona");
    const exec = vi.fn(async () => ({
      exitCode: 0,
      stdout: "",
      stderr: "",
      durationMs: 1,
    }));
    const original = daytona.adapter.createSessionSandbox!.bind(
      daytona.adapter,
    );
    daytona.adapter.createSessionSandbox = async (spec, creds) => {
      const handle = await original(spec, creds);
      handle.exec = exec;
      return handle;
    };
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["daytona"],
        adapters: { daytona: daytona.adapter },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      { ...basePlan, providerId: "daytona" },
    );
    const boot = await t.action(internal.sessionRunner.bootSession, {
      sessionId: plan.sessionId,
      candidateProviders: ["daytona"],
      quickFallbackMs: null,
      ttlSeconds: plan.ttlSeconds,
      maxTtlSeconds: 14400,
      skipReaper: true,
    });
    expect(boot.status).toBe("ready");
    expect(exec).not.toHaveBeenCalled();
  });

  it("gives image boots a 5 minute deadline and ignores the quick fallback", async () => {
    const boxd = createMockProviderAdapter("boxd");
    const daytona = createMockProviderAdapter("daytona", { bootDelayMs: 300 });
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["daytona", "boxd"],
        adapters: { daytona: daytona.adapter, boxd: boxd.adapter },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      { ...basePlan, policyOverride: "failover_chain", image },
    );
    const timers = vi.spyOn(globalThis, "setTimeout");

    const boot = await t.action(internal.sessionRunner.bootSession, {
      sessionId: plan.sessionId,
      candidateProviders: ["daytona", "boxd"],
      // A caller-supplied quick fallback must not apply to image boots.
      quickFallbackMs: 50,
      ttlSeconds: plan.ttlSeconds,
      maxTtlSeconds: 14400,
      skipReaper: true,
    });

    expect(boot).toMatchObject({
      status: "ready",
      selectedProvider: "daytona",
    });
    expect(boxd.sessionCreateCalls).toBe(0);
    const delays = timers.mock.calls.map((call) => call[1]);
    expect(
      delays.some((d) => typeof d === "number" && d > 299_000 && d <= 300_000),
    ).toBe(true);
    expect(delays).not.toContain(50);
    timers.mockRestore();
  });

  /** Boots an image Session on daytona then boxd and returns the boot result. */
  async function bootImageSession(t: ReturnType<typeof createKubikConvexTest>) {
    await t.mutation(internal.providers.seedProviders, {});
    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      { ...basePlan, policyOverride: "failover_chain", image },
    );
    const boot = await t.action(internal.sessionRunner.bootSession, {
      sessionId: plan.sessionId,
      candidateProviders: ["daytona", "boxd"],
      quickFallbackMs: plan.quickFallbackMs,
      ttlSeconds: plan.ttlSeconds,
      maxTtlSeconds: 14400,
      skipReaper: true,
    });
    return { plan, boot };
  }

  it("shares one 5 minute create budget across failover candidates", async () => {
    const realNow = Date.now.bind(Date);
    let skewMs = 0;
    const nowSpy = vi
      .spyOn(Date, "now")
      .mockImplementation(() => realNow() + skewMs);
    try {
      const boxd = createMockProviderAdapter("boxd");
      const boxdCreate = vi.spyOn(boxd.adapter, "createSessionSandbox");
      const daytona = createMockProviderAdapter("daytona");
      daytona.adapter.createSessionSandbox = async () => {
        skewMs += 120_000;
        throw new ProviderAdapterError(
          "daytona",
          "infra",
          "Daytona image pull capacity exhausted",
          503,
        );
      };
      setProviderRegistryForTests(
        createMockProviderRegistry({
          configured: ["daytona", "boxd"],
          adapters: { daytona: daytona.adapter, boxd: boxd.adapter },
        }),
      );
      const t = createKubikConvexTest();
      const { boot } = await bootImageSession(t);

      expect(boot).toMatchObject({ status: "ready", selectedProvider: "boxd" });
      const spec = boxdCreate.mock.calls[0][0];
      expect(spec.createTimeoutMs).toBeLessThanOrEqual(180_000);
      expect(spec.createTimeoutMs).toBeGreaterThan(170_000);
    } finally {
      nowSpy.mockRestore();
    }
  });

  /** Reads Provider health rows and Session log text after a boot. */
  async function readBootAftermath(
    t: ReturnType<typeof createKubikConvexTest>,
    sessionId: Id<"sessions">,
  ) {
    const snapshot = await t.run(async (ctx) => {
      const rows = await ctx.db.query("providers").collect();
      const allLogs = await ctx.db.query("sessionLogs").collect();
      const now = Date.now();
      return {
        providers: rows.map((r) => ({
          providerId: r.providerId,
          consecutiveInfraFailures: r.consecutiveInfraFailures,
          inCooldown: r.cooldownUntil !== null && r.cooldownUntil > now,
        })),
        logText: allLogs
          .filter((l) => l.sessionId === sessionId)
          .map((l) => l.text)
          .join("\n"),
      };
    });
    return {
      health: (id: string) => {
        const row = snapshot.providers.find((r) => r.providerId === id);
        return {
          consecutiveInfraFailures: row?.consecutiveInfraFailures ?? -1,
          inCooldown: row?.inCooldown ?? false,
        };
      },
      logText: snapshot.logText,
    };
  }

  it("stops failing over once the shared create budget is spent", async () => {
    const realNow = Date.now.bind(Date);
    let skewMs = 0;
    const nowSpy = vi
      .spyOn(Date, "now")
      .mockImplementation(() => realNow() + skewMs);
    try {
      const boxd = createMockProviderAdapter("boxd");
      const daytona = createMockProviderAdapter("daytona");
      daytona.adapter.createSessionSandbox = async () => {
        skewMs += 301_000;
        throw new ProviderAdapterError(
          "daytona",
          "infra",
          "Session boot exceeded create deadline",
          504,
        );
      };
      setProviderRegistryForTests(
        createMockProviderRegistry({
          configured: ["daytona", "boxd"],
          adapters: { daytona: daytona.adapter, boxd: boxd.adapter },
        }),
      );
      const t = createKubikConvexTest();
      const { plan, boot } = await bootImageSession(t);

      expect(boot.status).toBe("failed");
      expect(boot.failureClass).toBe("infra");
      expect(boot.errorMessage).toContain("create deadline");
      expect(boxd.sessionCreateCalls).toBe(0);
      const session = await t.query(internal.sessions.internalGetSession, {
        sessionId: plan.sessionId,
      });
      expect(session).toMatchObject({
        status: "failed",
        failureClass: "infra",
        selectedProvider: "daytona",
      });
      const after = await readBootAftermath(t, plan.sessionId);
      expect(after.health("boxd")).toEqual({
        consecutiveInfraFailures: 0,
        inCooldown: false,
      });
      expect(after.health("daytona").consecutiveInfraFailures).toBe(1);
      expect(after.logText).not.toContain("Session boot failed on boxd");
      expect(after.logText).not.toContain("switching to boxd");
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("never marks or charges an untried Provider when the budget expires after an infra failure", async () => {
    const base = Date.now();
    let offset = 0;
    let armed = false;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => {
      const value = base + offset;
      if (armed) offset += 6;
      return value;
    });
    try {
      const boxd = createMockProviderAdapter("boxd");
      const daytona = createMockProviderAdapter("daytona");
      daytona.adapter.createSessionSandbox = async () => {
        offset += 299_990;
        armed = true;
        throw new ProviderAdapterError(
          "daytona",
          "infra",
          "Daytona image pull capacity exhausted",
          503,
        );
      };
      setProviderRegistryForTests(
        createMockProviderRegistry({
          configured: ["daytona", "boxd"],
          adapters: { daytona: daytona.adapter, boxd: boxd.adapter },
        }),
      );
      const t = createKubikConvexTest();
      const { plan, boot } = await bootImageSession(t);
      armed = false;

      expect(boot.status).toBe("failed");
      expect(boxd.sessionCreateCalls).toBe(0);
      const session = await t.query(internal.sessions.internalGetSession, {
        sessionId: plan.sessionId,
      });
      expect(session?.selectedProvider).toBe("daytona");
      const after = await readBootAftermath(t, plan.sessionId);
      expect(after.health("boxd").consecutiveInfraFailures).toBe(0);
      expect(after.health("daytona").consecutiveInfraFailures).toBe(1);
    } finally {
      nowSpy.mockRestore();
    }
  });

  it("tears down the sandbox and fails over when the tool check hits a transient infra error", async () => {
    const daytona = createMockProviderAdapter("daytona");
    const boxd = createMockProviderAdapter("boxd");
    const original = daytona.adapter.createSessionSandbox!.bind(
      daytona.adapter,
    );
    daytona.adapter.createSessionSandbox = async (spec, creds) => {
      const handle = await original(spec, creds);
      handle.exec = vi.fn(async () => {
        throw new ProviderAdapterError(
          "daytona",
          "infra",
          "Daytona command timed out after 30s",
          504,
        );
      });
      return handle;
    };
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["daytona", "boxd"],
        adapters: { daytona: daytona.adapter, boxd: boxd.adapter },
      }),
    );
    const t = createKubikConvexTest();
    const { boot } = await bootImageSession(t);

    expect(boot).toMatchObject({ status: "ready", selectedProvider: "boxd" });
    expect(daytona.handleKillCalls).toHaveLength(1);
    expect(boxd.sessionCreateCalls).toBe(1);
  });

  it("fails an unknown image as setup without failing over", async () => {
    const daytona = createMockProviderAdapter("daytona");
    const boxd = createMockProviderAdapter("boxd");
    daytona.adapter.createSessionSandbox = async () => {
      throw new ProviderAdapterError(
        "daytona",
        "setup",
        "Image oven/bun:1.2.21-debian not found",
        404,
      );
    };
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["daytona", "boxd"],
        adapters: { daytona: daytona.adapter, boxd: boxd.adapter },
      }),
    );
    const t = createKubikConvexTest();
    const { plan, boot } = await bootImageSession(t);

    expect(boot.status).toBe("failed");
    expect(boot.failureClass).toBe("setup");
    expect(boxd.sessionCreateCalls).toBe(0);
    const session = await t.query(internal.sessions.internalGetSession, {
      sessionId: plan.sessionId,
    });
    expect(session).toMatchObject({ status: "failed", failureClass: "setup" });
  });
});

describe("Session Preview URLs (Ticket 03)", () => {
  beforeEach(() => {
    setProviderRegistryForTests(
      createMockProviderRegistry({ configured: ["boxd"] }),
    );
  });

  afterEach(() => {
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  it("returns an owner-only ephemeral preview URL, clamps TTL, and disposes the sandbox handle", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-12-24T12:00:00.000Z");
    vi.setSystemTime(now);

    const boxd = createMockProviderAdapter("boxd");
    const preview = vi.fn(
      async (
        port: number,
        _options?: { access?: string; ttlSeconds?: number },
      ) => ({
        url: `https://preview.example.test:${port}/?bl_preview_token=test-only-preview-token`,
        expiresAt: null,
        access: "public" as const,
        port,
      }),
    );
    const dispose = vi.fn(async () => {});
    const originalConnect = boxd.adapter.connectSessionSandbox!.bind(
      boxd.adapter,
    );
    boxd.adapter.connectSessionSandbox = async (ref, credentials) => {
      credentialsSeen.push({
        boxdApiKey: credentials?.boxdApiKey,
        byokOnly: credentials?.byokOnly,
      });
      const handle = await originalConnect(ref, credentials);
      handle.getPreviewUrl = preview;
      handle.dispose = dispose;
      return handle;
    };
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["boxd"],
        adapters: { boxd: boxd.adapter },
      }),
    );

    const t = createKubikConvexTest();
    const ownerSecret = "session-preview-owner-secret-01";
    const ownerId = `anon:${await sha256Hex(ownerSecret)}`;
    const credentialsSeen: Array<{ boxdApiKey?: string; byokOnly?: boolean }> =
      [];
    const byokSessionId = await t.run((ctx) =>
      ctx.db.insert("sessions", {
        source: "ui",
        ownerId,
        visibility: "private",
        status: "ready",
        policyUsed: "pinned",
        pinnedProvider: "boxd",
        selectedProvider: "boxd",
        isByok: true,
        sandboxRef: "preview-byok-sandbox",
        bootMs: 1,
        costUsd: 0,
        settledCostUsd: null,
        costSettled: false,
        failureClass: null,
        errorMessage: null,
        cancelRequestedAt: null,
        ttlSeconds: 3600,
        ttlDeadlineAt: now + 3_600_000,
        createdAt: now,
        readyAt: now,
        closedAt: null,
      }),
    );
    const sessionId = await t.run((ctx) =>
      ctx.db.insert("sessions", {
        source: "ui",
        ownerId,
        visibility: "private",
        status: "ready",
        policyUsed: "pinned",
        pinnedProvider: "boxd",
        selectedProvider: "boxd",
        isByok: false,
        sandboxRef: "preview-owner-sandbox",
        bootMs: 1,
        costUsd: 0,
        settledCostUsd: null,
        costSettled: false,
        failureClass: null,
        errorMessage: null,
        cancelRequestedAt: null,
        ttlSeconds: 3600,
        ttlDeadlineAt: now + 75_000,
        createdAt: now,
        readyAt: now,
        closedAt: null,
      }),
    );

    const result = await t.action(api.sessionRunner.getSessionPreviewUrl, {
      sessionId,
      port: 8787,
      ttlSeconds: 3600,
      ownerSecret,
    });
    expect(result).toEqual({
      url: "https://preview.example.test:8787/?bl_preview_token=test-only-preview-token",
      expiresAt: null,
      access: "public",
      port: 8787,
    });
    expect(preview).toHaveBeenCalledWith(8787, {
      access: "auto",
      ttlSeconds: 75,
      sessionExpiresAt: now + 75_000,
    });
    expect(dispose).toHaveBeenCalledTimes(1);
    await expect(
      t.action(api.sessionRunner.getSessionPreviewUrl, {
        sessionId: byokSessionId,
        port: 8787,
        ownerSecret,
      }),
    ).rejects.toMatchObject({ data: { code: "forbidden" } });
    await t.action(api.sessionRunner.getSessionPreviewUrl, {
      sessionId: byokSessionId,
      port: 8787,
      ownerSecret,
      credentials: { boxdApiKey: "fixture-ui-boxd-key" },
    });
    expect(credentialsSeen.at(-1)).toEqual({
      boxdApiKey: "fixture-ui-boxd-key",
      byokOnly: true,
    });

    await expect(
      t.action(api.sessionRunner.getSessionPreviewUrl, {
        sessionId,
        port: 8787,
        ownerSecret: "session-preview-other-owner-01",
      }),
    ).rejects.toMatchObject({ data: { code: "forbidden" } });

    const nonReadyId = await t.run((ctx) =>
      ctx.db.insert("sessions", {
        source: "ui",
        ownerId,
        visibility: "private",
        status: "booting",
        policyUsed: "pinned",
        pinnedProvider: "boxd",
        selectedProvider: "boxd",
        isByok: false,
        sandboxRef: "preview-booting-sandbox",
        bootMs: 1,
        costUsd: 0,
        settledCostUsd: null,
        costSettled: false,
        failureClass: null,
        errorMessage: null,
        cancelRequestedAt: null,
        ttlSeconds: 3600,
        ttlDeadlineAt: now + 3_600_000,
        createdAt: now,
        readyAt: null,
        closedAt: null,
      }),
    );
    await expect(
      t.action(api.sessionRunner.getSessionPreviewUrl, {
        sessionId: nonReadyId,
        port: 8787,
        ownerSecret,
      }),
    ).rejects.toMatchObject({ data: { code: "conflict" } });

    const persisted = await t.run(async (ctx) => ({
      sessions: await ctx.db.query("sessions").collect(),
      sessionLogs: await ctx.db.query("sessionLogs").collect(),
    }));
    expect(persisted.sessions).toHaveLength(3);
    const serialized = JSON.stringify(persisted);
    expect(serialized).not.toContain("preview.example.test");
    expect(serialized).not.toContain("test-only-preview-token");
    expect(serialized).not.toContain("fixture-ui-boxd-key");
  });
});

describe("Session env and secrets wiring (ADR-0012 zero-persistence)", () => {
  afterEach(() => {
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  async function planSession(
    t: KubikTest,
    args: {
      envNames?: string[];
      secretNames?: string[];
      envHash?: string;
    },
  ) {
    return await t.mutation(internal.sessions.internalPlanAndCreateSession, {
      source: "sdk",
      providerId: "instabox",
      ttlSeconds: 600,
      isByok: false,
      demoOnly: false,
      ...(args.envNames ? { envNames: args.envNames } : {}),
      ...(args.secretNames ? { secretNames: args.secretNames } : {}),
      ...(args.envHash ? { envHash: args.envHash } : {}),
    });
  }

  it("bootSession writes guest env files and persists names plus the internal envHash", async () => {
    const instabox = createMockProviderAdapter("instabox", {
      configured: true,
    });
    setProviderRegistryForTests(
      createTestRegistry({ instabox: instabox.adapter }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const sessionSecret = "st_runner_boot_canary_909090";
    const plan = await planSession(t, {
      envNames: ["APP_FLAG", "SESSION_TOKEN"],
      secretNames: ["SESSION_TOKEN"],
      envHash: "a".repeat(64),
    });
    const boot = await t.action(internal.sessionRunner.bootSession, {
      sessionId: plan.sessionId,
      candidateProviders: ["instabox"],
      quickFallbackMs: null,
      ttlSeconds: 600,
      maxTtlSeconds: 14400,
      skipReaper: true,
      env: { APP_FLAG: "on" },
      secrets: { SESSION_TOKEN: sessionSecret },
    });
    expect(boot.status).toBe("ready");

    const session = await t.query(internal.sessions.internalGetSession, {
      sessionId: plan.sessionId,
    });
    expect(session).toMatchObject({
      status: "ready",
      envNames: ["APP_FLAG", "SESSION_TOKEN"],
      secretNames: ["SESSION_TOKEN"],
      envHash: "a".repeat(64),
    });

    const decoder = new TextDecoder();
    const files = instabox.getFiles(session!.sandboxRef!);
    expect(files).toBeDefined();
    const envSh = decoder.decode(files!.get(SESSION_ENV_FILE));
    expect(envSh).toBe(
      "export APP_FLAG='on'\nexport SESSION_TOKEN='st_runner_boot_canary_909090'\n",
    );
    const names = decoder.decode(files!.get(SESSION_SECRET_NAMES_FILE));
    expect(JSON.parse(names)).toEqual(["SESSION_TOKEN"]);

    const dump = await t.run(async (ctx) => {
      const [sessions, sessionLogs, scheduled] = await Promise.all([
        ctx.db.query("sessions").collect(),
        ctx.db.query("sessionLogs").collect(),
        ctx.db.system.query("_scheduled_functions").collect(),
      ]);
      return JSON.stringify({ sessions, sessionLogs, scheduled });
    });
    expect(dump).not.toContain(sessionSecret);
  });

  it("kills the sandbox, fails the Session, and scrubs secret values when guest env writing fails", async () => {
    const base = createMockProviderAdapter("instabox", { configured: true });
    const decoder = new TextDecoder();
    const failGuestEnvWrites = (handle: SessionSandboxHandle) => ({
      ...handle,
      async writeFile(path: string, bytes: Uint8Array) {
        if (path.startsWith("/tmp/.kubik")) {
          throw new ProviderAdapterError(
            "instabox",
            "infra",
            `upload rejected payload: ${decoder.decode(bytes)}`,
            500,
          );
        }
        return handle.writeFile(path, bytes);
      },
    });
    const adapter: SandboxProviderAdapter = {
      ...base.adapter,
      async createSessionSandbox(spec, creds) {
        return failGuestEnvWrites(
          await base.adapter.createSessionSandbox!(spec, creds),
        );
      },
      async connectSessionSandbox(ref, creds) {
        return failGuestEnvWrites(
          await base.adapter.connectSessionSandbox!(ref, creds),
        );
      },
    };
    setProviderRegistryForTests(createTestRegistry({ instabox: adapter }));
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const sessionSecret = "st_runner_bootfail_canary_121212";
    const plan = await planSession(t, {
      envNames: ["SESSION_TOKEN"],
      secretNames: ["SESSION_TOKEN"],
    });
    const boot = await t.action(internal.sessionRunner.bootSession, {
      sessionId: plan.sessionId,
      candidateProviders: ["instabox"],
      quickFallbackMs: null,
      ttlSeconds: 600,
      maxTtlSeconds: 14400,
      skipReaper: true,
      env: { APP_FLAG: "on" },
      secrets: { SESSION_TOKEN: sessionSecret },
    });
    expect(boot.status).toBe("failed");
    expect(boot.failureClass).toBe("infra");
    expect(boot.errorMessage).toContain("Failed to write session env files");
    expect(boot.errorMessage).not.toContain(sessionSecret);
    expect(boot.errorMessage).toContain("[REDACTED]");
    expect(base.handleKillCalls).toHaveLength(1);

    const dump = await t.run(async (ctx) => {
      const [sessions, sessionLogs, scheduled] = await Promise.all([
        ctx.db.query("sessions").collect(),
        ctx.db.query("sessionLogs").collect(),
        ctx.db.system.query("_scheduled_functions").collect(),
      ]);
      return JSON.stringify({ sessions, sessionLogs, scheduled });
    });
    expect(dump).not.toContain(sessionSecret);
  });

  it("execInSession wraps commands with the session env loader and persists per-command names only", async () => {
    const instabox = createMockProviderAdapter("instabox", {
      configured: true,
    });
    setProviderRegistryForTests(
      createTestRegistry({ instabox: instabox.adapter }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const plan = await planSession(t, {
      envNames: ["APP_FLAG", "SESSION_TOKEN"],
      secretNames: ["SESSION_TOKEN"],
    });
    await t.action(internal.sessionRunner.bootSession, {
      sessionId: plan.sessionId,
      candidateProviders: ["instabox"],
      quickFallbackMs: null,
      ttlSeconds: 600,
      maxTtlSeconds: 14400,
      skipReaper: true,
      env: { APP_FLAG: "on" },
      secrets: { SESSION_TOKEN: "st_exec_wrap_canary_343434" },
    });

    const cmdSecret = "sk_exec_wrap_canary_565656";
    const execResult = await t.action(internal.sessionRunner.execInSession, {
      sessionId: plan.sessionId,
      command: "echo hi",
      runtime: "bash",
      timeoutSeconds: 30,
      env: { CMD_FLAG: "on" },
      secrets: { CMD_TOKEN: cmdSecret },
    });
    expect(execResult.status).toBe("succeeded");
    // The mock echoes the exact command it received: the wrapper must source
    // the session env file, apply per-command exports, and stay scrubbed.
    expect(execResult.stdout).toContain(
      "[ -r '/tmp/.kubik/env.sh' ] && . '/tmp/.kubik/env.sh'",
    );
    expect(execResult.stdout).toContain("export CMD_FLAG='on'");
    expect(execResult.stdout).toContain("export CMD_TOKEN='[REDACTED]'");
    expect(execResult.stdout).not.toContain(cmdSecret);

    const dump = await t.run(async (ctx) => {
      const [commands, logs, scheduled] = await Promise.all([
        ctx.db.query("sessionCommands").collect(),
        ctx.db.query("sessionLogs").collect(),
        ctx.db.system.query("_scheduled_functions").collect(),
      ]);
      return JSON.stringify({ commands, logs, scheduled });
    });
    expect(dump).not.toContain(cmdSecret);
    expect(dump).not.toContain("st_exec_wrap_canary_343434");
    const command = await t.run(async (ctx) => {
      const rows = await ctx.db.query("sessionCommands").collect();
      return rows[0];
    });
    expect(command).toMatchObject({
      envNames: ["CMD_FLAG"],
      secretNames: ["CMD_TOKEN"],
    });
    expect(command?.envHash).toBeUndefined();
  });

  it("rejects invalid or injection-shaped per-command env when invoked directly", async () => {
    const instabox = createMockProviderAdapter("instabox", {
      configured: true,
    });
    setProviderRegistryForTests(
      createTestRegistry({ instabox: instabox.adapter }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const plan = await planSession(t, {});
    const boot = await t.action(internal.sessionRunner.bootSession, {
      sessionId: plan.sessionId,
      candidateProviders: ["instabox"],
      quickFallbackMs: null,
      ttlSeconds: 600,
      maxTtlSeconds: 14400,
      skipReaper: true,
    });
    expect(boot.status).toBe("ready");

    // Defense in depth: the HTTP layer validates first, but a direct internal
    // call with an invalid or shell-injection env key must fail with
    // bad_request before any Session Command row exists.
    await expect(
      t.action(internal.sessionRunner.execInSession, {
        sessionId: plan.sessionId,
        command: "echo hi",
        runtime: "bash",
        env: { "EVIL; rm -rf /": "x" },
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "bad_request" }),
    });

    await expect(
      t.action(internal.sessionRunner.startDetachedCommand, {
        sessionId: plan.sessionId,
        command: "echo hi",
        runtime: "bash",
        secrets: { LD_PRELOAD: "evil.so" },
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "bad_request" }),
    });

    // Rejected direct calls never created a Session Command row.
    const commands = await t.run(async (ctx) =>
      ctx.db.query("sessionCommands").collect(),
    );
    expect(commands).toHaveLength(0);
  });

  it("removes cmd-<id>.secrets.json from the guest when startDetached throws", async () => {
    const base = createMockProviderAdapter("instabox", {
      configured: true,
    });
    const adapter: SandboxProviderAdapter = {
      ...base.adapter,
      async connectSessionSandbox(ref, creds) {
        const handle = await base.adapter.connectSessionSandbox!(ref, creds);
        return {
          ...handle,
          async startDetached() {
            throw new ProviderAdapterError(
              "instabox",
              "infra",
              "detached launcher offline",
              500,
            );
          },
        };
      },
    };
    setProviderRegistryForTests(createTestRegistry({ instabox: adapter }));
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const plan = await planSession(t, {});
    const boot = await t.action(internal.sessionRunner.bootSession, {
      sessionId: plan.sessionId,
      candidateProviders: ["instabox"],
      quickFallbackMs: null,
      ttlSeconds: 600,
      maxTtlSeconds: 14400,
      skipReaper: true,
    });
    expect(boot.status).toBe("ready");

    const cmdSecret = "st_detached_throw_canary_616161";
    await expect(
      t.action(internal.sessionRunner.startDetachedCommand, {
        sessionId: plan.sessionId,
        command: "echo bg",
        runtime: "bash",
        skipBackgroundPoller: true,
        secrets: { BG_TOKEN: cmdSecret },
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "internal_error" }),
    });

    // The per-command secrets file was removed from the guest after the
    // startDetached failure instead of being left behind.
    const files = base.getFiles(boot.sandboxRef!);
    expect(files).toBeDefined();
    expect(
      [...files!.keys()].filter((path) => path.endsWith(".secrets.json")),
    ).toEqual([]);

    const dump = await t.run(async (ctx) => {
      const [commands, logs, scheduled] = await Promise.all([
        ctx.db.query("sessionCommands").collect(),
        ctx.db.query("sessionLogs").collect(),
        ctx.db.system.query("_scheduled_functions").collect(),
      ]);
      return JSON.stringify({ commands, logs, scheduled });
    });
    expect(dump).not.toContain(cmdSecret);
  });

  it("removes orphaned command secrets when pollSessionCommand finds no remote ref", async () => {
    const instabox = createMockProviderAdapter("instabox", {
      configured: true,
    });
    setProviderRegistryForTests(
      createTestRegistry({ instabox: instabox.adapter }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const plan = await planSession(t, {});
    const boot = await t.action(internal.sessionRunner.bootSession, {
      sessionId: plan.sessionId,
      candidateProviders: ["instabox"],
      quickFallbackMs: null,
      ttlSeconds: 600,
      maxTtlSeconds: 14400,
      skipReaper: true,
    });
    expect(boot.status).toBe("ready");

    // Simulate the aftermath of a startDetached failure: a detached command
    // row with secret names but no remote ref, plus its guest secrets file.
    const commandId = await t.run(async (ctx) =>
      ctx.db.insert("sessionCommands", {
        sessionId: plan.sessionId,
        commandNumber: 1,
        mode: "detached",
        command: "echo orphan",
        runtime: "bash",
        secretNames: ["ORPHAN_TOKEN"],
        status: "running",
        remoteCommandRef: null,
        stdoutOffset: 0,
        stderrOffset: 0,
        exitCode: null,
        failureClass: null,
        errorMessage: null,
        cancelRequestedAt: null,
        pollFailures: 0,
        pollIntervalMs: 2_000,
        startedAt: Date.now(),
        completedAt: null,
      }),
    );
    const secretsPath = detachedCommandSecretsFile(String(commandId));
    const files = instabox.getFiles(boot.sandboxRef!)!;
    files.set(
      secretsPath,
      new TextEncoder().encode(
        JSON.stringify({ ORPHAN_TOKEN: "orphan-secret-value" }),
      ),
    );

    await t.action(internal.sessionRunner.pollSessionCommand, {
      sessionId: plan.sessionId,
      commandId,
    });

    // The orphaned secrets file was removed and the command is lost.
    expect(files.has(secretsPath)).toBe(false);
    const command = await t.run(async (ctx) =>
      ctx.db.get("sessionCommands", commandId),
    );
    expect(command?.status).toBe("lost");
  });

  it("enqueues durable killRetrier when an aborted-boot sandbox kill fails for non-BYOK Sessions (and skips retry for BYOK)", async () => {
    for (const isByok of [false, true]) {
      let releaseCreate!: () => void;
      const createGate = new Promise<void>((resolve) => {
        releaseCreate = resolve;
      });
      let createStarted!: () => void;
      const createStartedPromise = new Promise<void>((resolve) => {
        createStarted = resolve;
      });

      const killSpy = vi.fn(async () => {
        throw new Error("transient provider 503 during aborted-boot kill");
      });
      const killByRefSpy = vi.fn(async () => {});
      const mock = createMockProviderAdapter("instabox", { configured: true });
      const adapter: SandboxProviderAdapter = {
        ...mock.adapter,
        async createSessionSandbox(input, creds) {
          createStarted();
          await createGate;
          const handle = await mock.adapter.createSessionSandbox!(input, creds);
          return {
            ...handle,
            kill: killSpy,
          };
        },
        killByRef: killByRefSpy,
      };
      setProviderRegistryForTests(createTestRegistry({ instabox: adapter }));

      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      const ownerSecret = `aborted-boot-retry-secret-${isByok ? "byok" : "shared"}`;
      const ownerId = `anon:${await sha256Hex(ownerSecret)}`;

      const plan = await t.mutation(
        internal.sessions.internalPlanAndCreateSession,
        {
          source: "sdk",
          ownerId,
          visibility: "private",
          providerId: "instabox",
          isByok,
          ...(isByok ? { byokProviders: ["instabox"] } : {}),
          demoOnly: false,
        },
      );

      const bootPromise = t.action(internal.sessionRunner.bootSession, {
        sessionId: plan.sessionId,
        candidateProviders: ["instabox"],
        quickFallbackMs: null,
        ttlSeconds: 600,
        maxTtlSeconds: 14400,
        skipReaper: true,
        ...(isByok
          ? {
              credentials: {
                instaboxApiKey: "ib_byok_test_key",
                byokOnly: true,
              },
            }
          : {}),
      });

      await createStartedPromise;
      await t.mutation(internal.sessions.internalBeginCloseSession, {
        sessionId: plan.sessionId,
        mode: "kill",
      });
      releaseCreate();

      const boot = await bootPromise;
      expect(boot.status).toBe("killed");
      expect(killSpy).toHaveBeenCalledTimes(1);

      vi.useFakeTimers();
      try {
        await t.finishAllScheduledFunctions(vi.runAllTimers);
      } finally {
        vi.useRealTimers();
      }

      const leaseStatuses = await t.run(async (ctx) => {
        const leases = await ctx.db
          .query("sandboxLeases")
          .withIndex("by_sessionId", (q) => q.eq("sessionId", plan.sessionId))
          .collect();
        return leases.map((l) => l.status);
      });

      expect(leaseStatuses).toEqual(["killed"]);
      if (isByok) {
        expect(killByRefSpy).not.toHaveBeenCalled();
      } else {
        expect(killByRefSpy).toHaveBeenCalledWith(boot.sandboxRef);
      }
      resetProviderRegistryForTests();
    }
  });

  it("queues a durable kill retry when a tracked late-create delete fails (and skips retry for BYOK)", async () => {
    for (const isByok of [false, true]) {
      const lateRef = "insta-late-delete-1";
      const killByRefSpy = vi.fn(async () => {});
      const mock = createMockProviderAdapter("instabox", { configured: true });
      const adapter: SandboxProviderAdapter = {
        ...mock.adapter,
        async createSessionSandbox(input) {
          // The report shape the Boxd, Luxor, Modal, Vercel and Sprites
          // adapters register after an aborted boot whose late delete failed.
          input.trackPendingCleanup?.(
            Promise.resolve({
              status: "incomplete" as const,
              reason: "failed" as const,
              found: 1,
              deleted: 0,
              foreign: 0,
              lookupAttempts: 0,
              failures: [
                {
                  phase: "delete" as const,
                  target: lateRef,
                  error: new Error("vendor 503 during late delete"),
                },
              ],
            }),
            {
              provider: "instabox",
              target: lateRef,
              followUp: Promise.resolve("unconfirmed" as const),
            },
          );
          throw new ProviderAdapterError(
            "instabox",
            "infra",
            "Session boot cancelled on InstaBox",
            499,
          );
        },
        killByRef: killByRefSpy,
      };
      setProviderRegistryForTests(createTestRegistry({ instabox: adapter }));

      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      const ownerSecret = `late-delete-retry-secret-${isByok ? "byok" : "shared"}`;
      const ownerId = `anon:${await sha256Hex(ownerSecret)}`;
      const plan = await t.mutation(
        internal.sessions.internalPlanAndCreateSession,
        {
          source: "sdk",
          ownerId,
          visibility: "private",
          providerId: "instabox",
          isByok,
          ...(isByok ? { byokProviders: ["instabox"] } : {}),
          demoOnly: false,
        },
      );

      const boot = await t.action(internal.sessionRunner.bootSession, {
        sessionId: plan.sessionId,
        candidateProviders: ["instabox"],
        quickFallbackMs: null,
        ttlSeconds: 600,
        maxTtlSeconds: 14400,
        skipReaper: true,
        ...(isByok
          ? {
              credentials: {
                instaboxApiKey: "ib_byok_test_key",
                byokOnly: true,
              },
            }
          : {}),
      });
      expect(boot.status).toBe("failed");

      vi.useFakeTimers();
      try {
        await t.finishAllScheduledFunctions(vi.runAllTimers);
      } finally {
        vi.useRealTimers();
      }

      if (isByok) {
        expect(killByRefSpy).not.toHaveBeenCalled();
      } else {
        expect(killByRefSpy).toHaveBeenCalledWith(lateRef);
      }
      resetProviderRegistryForTests();
    }
  });

  it("does not let the boot action finish before the tracked late delete settles", async () => {
    let releaseDelete!: () => void;
    const deleteGate = new Promise<void>((resolve) => {
      releaseDelete = resolve;
    });
    let lateDeletes = 0;
    const mock = createMockProviderAdapter("instabox", { configured: true });
    const adapter: SandboxProviderAdapter = {
      ...mock.adapter,
      async createSessionSandbox(input) {
        input.trackPendingCleanup?.(
          (async () => {
            await deleteGate;
            lateDeletes += 1;
            return {
              status: "settled" as const,
              found: 1,
              deleted: 1,
              foreign: 0,
              lookupAttempts: 0,
              failures: [],
            };
          })(),
          {
            provider: "instabox",
            followUp: (async () => {
              await deleteGate;
              return "settled" as const;
            })(),
          },
        );
        throw new ProviderAdapterError(
          "instabox",
          "infra",
          "Session boot cancelled on InstaBox",
          499,
        );
      },
    };
    setProviderRegistryForTests(createTestRegistry({ instabox: adapter }));

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "boot-waits-for-late-delete-secret";
    const ownerId = `anon:${await sha256Hex(ownerSecret)}`;
    const plan = await t.mutation(
      internal.sessions.internalPlanAndCreateSession,
      {
        source: "sdk",
        ownerId,
        visibility: "private",
        providerId: "instabox",
        isByok: false,
        demoOnly: false,
      },
    );

    let bootDone = false;
    const bootPromise = (async () => {
      const boot = await t.action(internal.sessionRunner.bootSession, {
        sessionId: plan.sessionId,
        candidateProviders: ["instabox"],
        quickFallbackMs: null,
        ttlSeconds: 600,
        maxTtlSeconds: 14400,
        skipReaper: true,
      });
      bootDone = true;
      return boot;
    })();
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(bootDone, "the boot action finished before the late delete").toBe(
      false,
    );
    expect(lateDeletes).toBe(0);
    releaseDelete();
    await bootPromise;
    expect(bootDone).toBe(true);
    expect(lateDeletes).toBe(1);
  });

  it("routes shared Sessions to local docker when remaining cloud session budget cannot fit worst-case cloud cost", async () => {
    vi.stubEnv("KUBIK_DOCKER_ENABLED", "1");
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["daytona", "docker"],
      }),
    );
    try {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      const now = Date.now();
      const dayKey = new Date(now).toISOString().slice(0, 10);
      await t.run(async (ctx) => {
        await ctx.db.insert("sessionBudgetLedger", {
          dayKey,
          spentUsd: 4.98,
          capUsd: 5.0,
          realSessionsCount: 10,
          tripped: false,
          updatedAt: now,
        });
      });

      const ownerSecret = "near-cap-session-docker-fallback-1";
      const ownerId = `anon:${await sha256Hex(ownerSecret)}`;
      const plan = await t.mutation(
        internal.sessions.internalPlanAndCreateSession,
        {
          source: "sdk",
          ownerId,
          visibility: "private",
          policyOverride: "failover_chain",
          ttlSeconds: 3600,
          isByok: false,
          demoOnly: false,
        },
      );

      expect(plan.candidateProviders).toEqual(["docker"]);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
