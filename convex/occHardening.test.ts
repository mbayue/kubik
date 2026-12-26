import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { ConvexError } from "convex/values";
import { api, internal } from "./_generated/api";
import { env } from "./_generated/server";
import {
  leaseGlobalKey,
  leaseProviderKey,
  runBudgetCountKey,
  runBudgetSpendKey,
  shardedCounter,
} from "./counters";
import {
  GLOBAL_REAL_RUNS_PER_DAY,
  enforceSharedRunGuardrails,
  getUtcDayKey,
  rateLimiter,
  recordRealProviderSpend,
  uiRunRateKey,
} from "./guardrails";
import { recordProviderAttemptOutcome } from "./providers";
import {
  resetProviderRegistryForTests,
  setProviderRegistryForTests,
} from "./providers/registry";
import {
  createKubikConvexTest,
  createMockProviderAdapter,
  createMockProviderRegistry,
  pinRateLimiterShards,
} from "./test.setup";

type KubikTest = ReturnType<typeof createKubikConvexTest>;

const NOW = Date.parse("2026-12-20T09:00:00.000Z");
const DAY_KEY = getUtcDayKey(NOW);

/**
 * Registers a Blaxel mock whose exec blocks until `release()`, so a test can
 * observe the Run while its Sandbox Lease is active.
 */
function registerGatedBlaxel() {
  const base = createMockProviderAdapter("blaxel", { configured: true });
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let notifyStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    notifyStarted = resolve;
  });
  setProviderRegistryForTests(
    createMockProviderRegistry({
      configured: ["blaxel", "instabox", "daytona"],
      adapters: {
        blaxel: {
          ...base.adapter,
          async create(spec, creds) {
            const handle = await base.adapter.create(spec, creds);
            return {
              ...handle,
              async exec(command, opts) {
                notifyStarted();
                await gate;
                return await handle.exec(command, opts);
              },
            };
          },
        },
      },
    }),
  );
  return { started, release };
}
async function rawProviderActiveLeases(t: KubikTest, providerId: string) {
  return await t.run(async (ctx) => {
    const rows = await ctx.db.query("providers").collect();
    return rows.find((row) => row.providerId === providerId)!.activeLeases;
  });
}

async function listedActiveLeases(t: KubikTest, providerId: string) {
  const providers = await t.query(api.providers.listProviders, {});
  return providers.find((p) => p.providerId === providerId)!.activeLeases;
}

describe("Core OCC hardening", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["blaxel", "instabox", "daytona"],
      }),
    );
  });

  afterEach(() => {
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  describe("sharded global rate limits", () => {
    it("never touches the global per-minute bucket when the global daily bucket blocks a failover", async () => {
      onTestFinished(pinRateLimiterShards());
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});

      const runId = await t.mutation(api.runs.submitRun, {
        command: "echo hi",
        providerId: "daytona",
        runtime: "bash",
        ownerSecret: "occ-failover-owner-secret-0001",
      });
      const run = await t.query(internal.runs.internalGetRun, { runId });
      const visitorKey = uiRunRateKey(run!.ownerId);

      // Pinned to shards 0 and 1 (one token already spent by the submit), two
      // calls empty the sharded daily bucket.
      await t.run(async (ctx) => {
        for (let call = 0; call < 2; call += 1) {
          const status = await rateLimiter.limit(ctx, "globalRealRunsPerDay", {
            key: "global",
            count: GLOBAL_REAL_RUNS_PER_DAY / 4 - 1,
          });
          expect(status.ok).toBe(true);
        }
        // Take the single token left on shard 0.
        while (
          (
            await rateLimiter.limit(ctx, "globalRealRunsPerDay", {
              key: "global",
            })
          ).ok
        ) {
          /* drain */
        }
      });

      const readTokens = () =>
        t.run(async (ctx) => ({
          visitor: (
            await rateLimiter.getValue(ctx, "visitorRealRunsPerMinute", {
              key: visitorKey,
            })
          ).value,
          visitorDay: (
            await rateLimiter.getValue(ctx, "visitorRealRunsPerDay", {
              key: visitorKey,
            })
          ).value,
        }));
      const before = await readTokens();

      const credit = vi.spyOn(rateLimiter, "credit");
      const check = vi.spyOn(rateLimiter, "check");
      const limit = vi.spyOn(rateLimiter, "limit");
      onTestFinished(() => {
        credit.mockRestore();
        check.mockRestore();
        limit.mockRestore();
      });

      const attemptId = await t.mutation(internal.runs.internalBeginAttempt, {
        runId,
        providerId: "blaxel",
        attemptNumber: 2,
      });
      expect(attemptId).toBeNull();
      expect(
        (await t.query(internal.runs.internalGetRun, { runId }))?.status,
      ).toBe("failed");

      // The minute bucket is consumed first, so when the daily bucket blocks
      // a failover, the minute token is refunded and visitor buckets stay
      // untouched. Sharded global buckets are never `check`ed.
      expect(credit).toHaveBeenCalledTimes(1);
      expect(credit.mock.calls[0][1]).toBe("globalRealRunsPerMinute");
      expect(limit.mock.calls.map((call) => call[1])).toEqual([
        "globalRealRunsPerMinute",
        "globalRealRunsPerDay",
      ]);
      expect(check.mock.calls.map((call) => call[1])).toEqual([
        "visitorRealRunsPerMinute",
        "visitorRealRunsPerDay",
      ]);

      const after = await readTokens();
      expect(after.visitor).toBeCloseTo(before.visitor, 1);
      expect(after.visitorDay).toBeCloseTo(before.visitorDay, 1);
    });
    async function drain(
      t: KubikTest,
      name: "globalRealRunsPerDay" | "globalRealRunsPerMinute",
    ) {
      await t.run(async (ctx) => {
        while ((await rateLimiter.limit(ctx, name, { key: "global" })).ok) {
          /* drain */
        }
      });
    }

    async function enforceFourRuns(t: KubikTest) {
      return await t.run(async (ctx) => {
        try {
          await enforceSharedRunGuardrails(ctx, {
            source: "ui",
            scopeKey: "occ-four-provider-race",
            providerIds: ["daytona", "blaxel", "instabox", "boxd"],
            now: NOW,
          });
          return null;
        } catch (error) {
          return error instanceof ConvexError
            ? (error.data as { code: string })
            : { code: String(error) };
        }
      });
    }

    it("leaves the daily bucket untouched when the minute bucket rejects a 4-Provider race", async () => {
      onTestFinished(pinRateLimiterShards());
      const t = createKubikConvexTest();
      await drain(t, "globalRealRunsPerMinute");

      const credit = vi.spyOn(rateLimiter, "credit");
      const limit = vi.spyOn(rateLimiter, "limit");
      onTestFinished(() => {
        credit.mockRestore();
        limit.mockRestore();
      });

      const error = await enforceFourRuns(t);
      expect(error).toEqual(expect.objectContaining({ code: "rate_limited" }));
      expect(limit.mock.calls.map((call) => call[1])).toEqual([
        "globalRealRunsPerMinute",
      ]);
      expect(credit).not.toHaveBeenCalled();
    });

    it("never leaks daily tokens across unpinned random shards when minute-capped bursts reject", async () => {
      let step = 0;
      const randomSpy = vi.spyOn(Math, "random").mockImplementation(() => {
        step += 1;
        return (((step * 0.37) % 1) + 1) % 1;
      });
      onTestFinished(() => randomSpy.mockRestore());

      const t = createKubikConvexTest();
      await drain(t, "globalRealRunsPerMinute");

      const limit = vi.spyOn(rateLimiter, "limit");
      onTestFinished(() => limit.mockRestore());

      for (let i = 0; i < 20; i += 1) {
        const error = await t.run(async (ctx) => {
          try {
            await enforceSharedRunGuardrails(ctx, {
              source: "ui",
              scopeKey: `burst-visitor-${i}`,
              providerIds: ["daytona"],
              now: NOW,
            });
            return null;
          } catch (caught) {
            return caught instanceof ConvexError
              ? (caught.data as { code: string })
              : { code: String(caught) };
          }
        });
        expect(error).toEqual(
          expect.objectContaining({ code: "rate_limited" }),
        );
      }

      const calledNames = limit.mock.calls.map((call) => call[1]);
      expect(calledNames).not.toContain("globalRealRunsPerDay");
    });

    it("refunds the minute tokens when the daily bucket rejects after the minute bucket passed", async () => {
      onTestFinished(pinRateLimiterShards());
      const t = createKubikConvexTest();
      await drain(t, "globalRealRunsPerDay");

      const credit = vi.spyOn(rateLimiter, "credit");
      const limit = vi.spyOn(rateLimiter, "limit");
      onTestFinished(() => {
        credit.mockRestore();
        limit.mockRestore();
      });

      const error = await enforceFourRuns(t);
      expect(error).toEqual(expect.objectContaining({ code: "rate_limited" }));
      expect(limit.mock.calls.map((call) => call[1])).toEqual([
        "globalRealRunsPerMinute",
        "globalRealRunsPerDay",
      ]);
      expect(credit).toHaveBeenCalledTimes(1);
      expect(credit.mock.calls[0][1]).toBe("globalRealRunsPerMinute");
      expect(credit.mock.calls[0][2]).toMatchObject({
        key: "global",
        count: 4,
      });
    });
  });

  describe("sharded lease counters", () => {
    it("tracks Run lease start and kill without mutating providers.activeLeases", async () => {
      const gated = registerGatedBlaxel();
      onTestFinished(() => gated.release());
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      const ownerSecret = "occ-run-lease-owner-secret-0001";

      const runId = await t.mutation(api.runs.submitRun, {
        command: "sleep 5",
        providerId: "blaxel",
        runtime: "bash",
        ownerSecret,
      });
      vi.advanceTimersByTime(10);
      await gated.started;

      expect(await t.query(api.runs.getLeaseSummary, {})).toEqual({
        active: 1,
        released: 0,
        killed: 0,
        reaped: 0,
      });
      expect(await listedActiveLeases(t, "blaxel")).toBe(1);
      expect(await listedActiveLeases(t, "instabox")).toBe(0);
      expect(await rawProviderActiveLeases(t, "blaxel")).toBe(0);

      await t.mutation(api.runs.killRun, { runId, ownerSecret });
      expect(await t.query(api.runs.getLeaseSummary, {})).toEqual({
        active: 0,
        released: 0,
        killed: 1,
        reaped: 0,
      });
      expect(await listedActiveLeases(t, "blaxel")).toBe(0);
      expect(await rawProviderActiveLeases(t, "blaxel")).toBe(0);

      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect(await t.query(api.runs.getLeaseSummary, {})).toMatchObject({
        active: 0,
        killed: 1,
      });
    });

    it("releases a Run lease at completion without mutating providers.activeLeases", async () => {
      const gated = registerGatedBlaxel();
      onTestFinished(() => gated.release());
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});

      await t.mutation(api.runs.submitRun, {
        command: "echo done",
        providerId: "blaxel",
        runtime: "bash",
        ownerSecret: "occ-run-release-owner-secret-0001",
      });
      vi.advanceTimersByTime(10);
      await gated.started;
      expect(await listedActiveLeases(t, "blaxel")).toBe(1);

      gated.release();
      await vi.advanceTimersByTimeAsync(100);
      await t.finishInProgressScheduledFunctions();
      expect(await t.query(api.runs.getLeaseSummary, {})).toEqual({
        active: 0,
        released: 1,
        killed: 0,
        reaped: 0,
      });
      expect(await listedActiveLeases(t, "blaxel")).toBe(0);
      expect(await rawProviderActiveLeases(t, "blaxel")).toBe(0);
    });

    it("tracks Session lease start and kill without mutating providers.activeLeases", async () => {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      const ownerSecret = "occ-session-lease-owner-secret-0001";

      const sessionId = await t.mutation(api.sessions.launchDemoSession, {
        ownerSecret,
      });
      await vi.advanceTimersByTimeAsync(100);
      await t.finishInProgressScheduledFunctions();

      const active = await t.query(api.runs.getLeaseSummary, {});
      expect(active.active).toBe(1);
      const providers = await t.query(api.providers.listProviders, {});
      expect(
        providers.reduce((sum, provider) => sum + provider.activeLeases, 0),
      ).toBe(1);
      const rawTotal = await t.run(async (ctx) =>
        (await ctx.db.query("providers").collect()).reduce(
          (sum, row) => sum + row.activeLeases,
          0,
        ),
      );
      expect(rawTotal).toBe(0);

      await t.mutation(api.sessions.killSession, { sessionId, ownerSecret });
      await vi.advanceTimersByTimeAsync(100);
      await t.finishInProgressScheduledFunctions();

      const killed = await t.query(api.runs.getLeaseSummary, {});
      expect(killed.active).toBe(0);
      expect(killed.killed).toBe(1);
      const after = await t.query(api.providers.listProviders, {});
      expect(after.every((provider) => provider.activeLeases === 0)).toBe(true);
    });
  });

  describe("steady-state Provider write throttling", () => {
    async function outcome(
      t: KubikTest,
      args: Partial<Parameters<typeof recordProviderAttemptOutcome>[1]>,
    ) {
      return await t.run(async (ctx) => {
        const patch = vi.spyOn(ctx.db, "patch");
        await recordProviderAttemptOutcome(ctx, {
          providerId: "blaxel",
          succeeded: true,
          failureClass: null,
          bootMs: 0,
          execMs: 0,
          now: NOW,
          isByok: false,
          faultInjected: false,
          ...args,
        });
        const providerPatches = patch.mock.calls.filter(
          (call) => call[0] === "providers",
        ).length;
        const row = (await ctx.db.query("providers").collect()).find(
          (p) => p.providerId === "blaxel",
        )!;
        return { providerPatches, row };
      });
    }

    it("skips the write for small latency jitter on a clean Provider", async () => {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      const { row: start } = await outcome(t, {});

      const { providerPatches, row } = await outcome(t, {
        bootMs: Math.round(start.medianBootMs * 1.05),
        execMs: Math.round(start.medianExecMs * 0.95),
      });
      expect(providerPatches).toBe(0);
      expect(row.medianBootMs).toBe(start.medianBootMs);
      expect(row.medianExecMs).toBe(start.medianExecMs);
    });

    it("writes when the median moves by 10% or 150ms or more", async () => {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      const { row: start } = await outcome(t, {});

      const slow = await outcome(t, { bootMs: start.medianBootMs + 4_000 });
      expect(slow.providerPatches).toBe(1);
      expect(slow.row.medianBootMs).toBeGreaterThan(start.medianBootMs);
    });

    async function setMedians(t: KubikTest, bootMs: number, execMs: number) {
      await t.run(async (ctx) => {
        const row = (await ctx.db.query("providers").collect()).find(
          (p) => p.providerId === "blaxel",
        )!;
        await ctx.db.patch("providers", row._id, {
          medianBootMs: bootMs,
          medianExecMs: execMs,
        });
      });
    }

    it("compares the raw sample at the exact 10% boundary (write at 10%, skip below)", async () => {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      await setMedians(t, 1_000, 2_000);

      const below = await outcome(t, { bootMs: 1_099 });
      expect(below.providerPatches).toBe(0);
      expect(below.row.medianBootMs).toBe(1_000);

      const exact = await outcome(t, { bootMs: 1_100 });
      expect(exact.providerPatches).toBe(1);
      expect(exact.row.medianBootMs).toBe(1_025);
    });

    it("compares the raw sample at the exact 150ms boundary (write at 150ms, skip below)", async () => {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      await setMedians(t, 10_000, 20_000);

      const below = await outcome(t, { bootMs: 10_149 });
      expect(below.providerPatches).toBe(0);

      const exact = await outcome(t, { bootMs: 10_150 });
      expect(exact.providerPatches).toBe(1);
    });

    it("keeps writing for a sustained shift the smoothed median would hide", async () => {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      await setMedians(t, 1_000, 2_000);

      // A 40% shift moves the smoothed median by only 10%, yet the raw sample
      // is far outside the band.
      const shifted = await outcome(t, { bootMs: 1_400 });
      expect(shifted.providerPatches).toBe(1);
    });

    it("writes on a positive sample when the stored median is 0", async () => {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      await setMedians(t, 0, 0);

      const first = await outcome(t, { bootMs: 10 });
      expect(first.providerPatches).toBe(1);
      expect(first.row.medianBootMs).toBeGreaterThan(0);
    });

    it("skips the write for Sessions (execMs 0) with a small boot delta", async () => {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      await setMedians(t, 1_000, 2_000);

      const session = await outcome(t, { bootMs: 1_050, execMs: 0 });
      expect(session.providerPatches).toBe(0);
      expect(session.row.medianBootMs).toBe(1_000);
      expect(session.row.medianExecMs).toBe(2_000);
    });
    it("writes immediately for infra failures, Cooldown entry and recovery", async () => {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});

      const degraded = await outcome(t, {
        succeeded: false,
        failureClass: "infra",
      });
      expect(degraded.providerPatches).toBe(1);
      expect(degraded.row.status).toBe("degraded");
      expect(degraded.row.consecutiveInfraFailures).toBe(1);

      const cooldown = await outcome(t, {
        succeeded: false,
        failureClass: "infra",
      });
      expect(cooldown.providerPatches).toBe(1);
      expect(cooldown.row.status).toBe("cooldown");
      expect(cooldown.row.inCooldown).toBe(true);

      // Recovery with unchanged medians still writes, because the Provider
      // was not clean.
      const recovered = await outcome(t, {});
      expect(recovered.providerPatches).toBe(1);
      expect(recovered.row.status).toBe("healthy");
      expect(recovered.row.consecutiveInfraFailures).toBe(0);
      expect(recovered.row.inCooldown).toBe(false);
      expect(recovered.row.cooldownUntil).toBeNull();

      const steady = await outcome(t, {});
      expect(steady.providerPatches).toBe(0);
    });
  });

  describe("sharded daily Run budget", () => {
    const readLedger = (t: KubikTest) =>
      t.run(async (ctx) => await ctx.db.query("budgetLedger").collect());
    const spend = (t: KubikTest, costUsd: number) =>
      t.run(async (ctx) => {
        await recordRealProviderSpend(ctx, { costUsd, now: NOW });
      });

    it("keeps budgetLedger untouched below the cap and latches once when it is crossed", async () => {
      const t = createKubikConvexTest();

      await spend(t, 0.5);
      // Exact totals are readable before any sync runs, with no ledger row.
      expect(await readLedger(t)).toHaveLength(0);
      expect(
        await t.query(api.guardrails.getBudgetStatus, { dayKey: DAY_KEY }),
      ).toMatchObject({
        spentUsd: 0.5,
        realRunsCount: 1,
        remainingUsd: 1.5,
        tripped: false,
      });

      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const [anchor] = await readLedger(t);
      expect(anchor).toMatchObject({
        dayKey: DAY_KEY,
        spentUsd: 0,
        realRunsCount: 0,
        tripped: false,
      });
      // `getBudgetStatus({})` finds the day from the anchor row, no clock.
      expect(await t.query(api.guardrails.getBudgetStatus, {})).toMatchObject({
        dayKey: DAY_KEY,
        spentUsd: 0.5,
        realRunsCount: 1,
        tripped: false,
      });

      vi.setSystemTime(NOW + 60_000);
      await spend(t, 0.5);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect((await readLedger(t))[0]).toEqual(anchor);

      // Crossing the cap with sub-cap increments: status trips immediately
      // from the counters, the ledger row latches on the scheduled sync.
      await spend(t, 1.5);
      expect((await readLedger(t))[0].tripped).toBe(false);
      expect(await t.query(api.guardrails.getBudgetStatus, {})).toMatchObject({
        spentUsd: 2.5,
        realRunsCount: 3,
        remainingUsd: 0,
        tripped: true,
      });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect((await readLedger(t))[0]).toMatchObject({
        spentUsd: 2.5,
        realRunsCount: 3,
        tripped: true,
      });

      // Already tripped: further spend does not patch the ledger again.
      const latched = (await readLedger(t))[0];
      await spend(t, 0.25);
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      expect((await readLedger(t))[0]).toEqual(latched);
    });

    it("latches inline for internalRecordSpend and for a single Run at the cap", async () => {
      const t = createKubikConvexTest();
      const result = await t.mutation(internal.guardrails.internalRecordSpend, {
        costUsd: 2,
      });
      expect(result).toMatchObject({ spentUsd: 2, tripped: true });
      expect((await readLedger(t))[0].tripped).toBe(true);
    });

    describe("DAILY_BUDGET_CAP_USD changes mid-day", () => {
      const mutableEnv = env as Record<string, string | undefined>;
      const originalCap = mutableEnv.DAILY_BUDGET_CAP_USD;
      afterEach(() => {
        if (originalCap === undefined) delete mutableEnv.DAILY_BUDGET_CAP_USD;
        else mutableEnv.DAILY_BUDGET_CAP_USD = originalCap;
      });

      it("untrips immediately when the cap is raised and re-syncs the ledger on the next spend", async () => {
        setProviderRegistryForTests(
          createMockProviderRegistry({
            configured: ["blaxel", "instabox", "daytona"],
          }),
        );
        const t = createKubikConvexTest();
        await t.mutation(internal.providers.seedProviders, {});
        await t.mutation(internal.guardrails.internalRecordSpend, {
          costUsd: 2.05,
          dayKey: DAY_KEY,
        });
        expect(
          await t.query(api.guardrails.getBudgetStatus, { dayKey: DAY_KEY }),
        ).toMatchObject({ tripped: true, capUsd: 2 });
        expect((await readLedger(t))[0]).toMatchObject({
          tripped: true,
          capUsd: 2,
        });
        await expect(
          t.mutation(api.runs.submitRun, {
            command: "echo blocked",
            providerId: "daytona",
            runtime: "bash",
            ownerSecret: "occ-cap-raise-owner-secret-0001",
          }),
        ).rejects.toMatchObject({ data: { code: "budget_exceeded" } });

        mutableEnv.DAILY_BUDGET_CAP_USD = "5.00";

        expect(
          await t.query(api.guardrails.getBudgetStatus, { dayKey: DAY_KEY }),
        ).toMatchObject({ tripped: false, capUsd: 5, spentUsd: 2.05 });
        const preview = await t.query(api.routing.getRoutePreview, {
          dayKey: DAY_KEY,
        });
        expect(preview.providerId).not.toBeNull();
        await expect(
          t.mutation(api.runs.submitRun, {
            command: "echo allowed",
            providerId: "daytona",
            runtime: "bash",
            ownerSecret: "occ-cap-raise-owner-secret-0002",
          }),
        ).resolves.toBeDefined();

        await t.mutation(internal.guardrails.internalSyncRunBudgetCap, {
          dayKey: DAY_KEY,
          now: NOW,
        });
        expect((await readLedger(t))[0]).toMatchObject({
          tripped: false,
          capUsd: 5,
        });
      });

      it("blocks immediately when the cap is lowered below stored spend", async () => {
        const t = createKubikConvexTest();
        await t.mutation(internal.providers.seedProviders, {});
        mutableEnv.DAILY_BUDGET_CAP_USD = "5.00";
        await t.mutation(internal.guardrails.internalRecordSpend, {
          costUsd: 1,
          dayKey: DAY_KEY,
        });
        await t.mutation(internal.guardrails.internalSyncRunBudgetCap, {
          dayKey: DAY_KEY,
          now: NOW,
        });
        expect((await readLedger(t))[0]).toMatchObject({
          tripped: false,
          capUsd: 5,
        });

        mutableEnv.DAILY_BUDGET_CAP_USD = "0.50";
        expect(
          await t.query(api.guardrails.getBudgetStatus, { dayKey: DAY_KEY }),
        ).toMatchObject({ tripped: true, capUsd: 0.5 });
        await t.mutation(internal.guardrails.internalSyncRunBudgetCap, {
          dayKey: DAY_KEY,
          now: NOW,
        });
        expect((await readLedger(t))[0]).toMatchObject({
          tripped: true,
          capUsd: 0.5,
        });
      });
    });

    it("skips the shard scan and the ledger write when already tripped at the same cap", async () => {
      const t = createKubikConvexTest();
      await t.mutation(internal.guardrails.internalRecordSpend, {
        costUsd: 2.05,
        dayKey: DAY_KEY,
      });
      const latched = (await readLedger(t))[0];
      expect(latched.tripped).toBe(true);

      const count = vi.spyOn(shardedCounter, "count");
      onTestFinished(() => count.mockRestore());
      await t.mutation(internal.guardrails.internalSyncRunBudgetCap, {
        dayKey: DAY_KEY,
        now: NOW + 5_000,
      });
      expect(count).not.toHaveBeenCalled();
      expect((await readLedger(t))[0]).toEqual(latched);
    });
  });

  describe("internalBackfillShardedCounters", () => {
    it("seeds counters from legacy rows once and is a no-op the second time", async () => {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      await t.run(async (ctx) => {
        await ctx.db.insert("leaseCounters", {
          key: "global",
          active: 99,
          released: 3,
          killed: 2,
          reaped: 1,
        });
        for (const [providerId, sandboxRef] of [
          ["blaxel", "bx-1"],
          ["blaxel", "bx-2"],
          ["daytona", "dt-1"],
        ] as const) {
          await ctx.db.insert("sandboxLeases", {
            ownerKind: "attempt",
            providerId,
            sandboxRef,
            status: "active",
            createdAt: NOW,
            expiresAt: NOW + 60_000,
            reapedAt: null,
          });
        }
        await ctx.db.insert("budgetLedger", {
          dayKey: DAY_KEY,
          spentUsd: 1.25,
          capUsd: 2,
          realRunsCount: 4,
          tripped: false,
          updatedAt: NOW,
        });
      });

      const first = await t.mutation(
        internal.counters.internalBackfillShardedCounters,
        {},
      );
      expect(first).toMatchObject({
        skipped: false,
        active: 3,
        released: 3,
        killed: 2,
        reaped: 1,
        budgetDayKey: DAY_KEY,
        budgetSeeded: true,
      });

      const snapshot = async () => ({
        leases: await t.query(api.runs.getLeaseSummary, {}),
        blaxel: await listedActiveLeases(t, "blaxel"),
        daytona: await listedActiveLeases(t, "daytona"),
        budget: await t.query(api.guardrails.getBudgetStatus, {}),
      });
      const seeded = await snapshot();
      expect(seeded.leases).toEqual({
        active: 3,
        released: 3,
        killed: 2,
        reaped: 1,
      });
      expect(seeded.blaxel).toBe(2);
      expect(seeded.daytona).toBe(1);
      expect(seeded.budget).toMatchObject({
        dayKey: DAY_KEY,
        spentUsd: 1.25,
        realRunsCount: 4,
      });

      const second = await t.mutation(
        internal.counters.internalBackfillShardedCounters,
        {},
      );
      expect(second.skipped).toBe(true);
      expect(await snapshot()).toEqual(seeded);
    });

    it("reconciles post-deploy leases, negative drift and spend instead of double counting", async () => {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      await t.run(async (ctx) => {
        await ctx.db.insert("leaseCounters", {
          key: "global",
          active: 7,
          released: 3,
          killed: 2,
          reaped: 1,
        });
        // Pre-deploy-visible active lease that also incremented the shards
        // after the deploy.
        await ctx.db.insert("sandboxLeases", {
          ownerKind: "attempt",
          providerId: "blaxel",
          sandboxRef: "bx-live",
          status: "active",
          createdAt: NOW,
          expiresAt: NOW + 60_000,
          reapedAt: null,
        });
        await shardedCounter.add(ctx, leaseGlobalKey("active"), 1);
        await shardedCounter.add(ctx, leaseProviderKey("blaxel"), 1);
        // A pre-deploy lease on daytona released after the deploy: the shard
        // went negative.
        await shardedCounter.add(ctx, leaseGlobalKey("active"), -1);
        await shardedCounter.add(ctx, leaseProviderKey("daytona"), -1);
        // Post-deploy spend already in the shards, pre-deploy spend in the ledger.
        await shardedCounter.add(ctx, runBudgetSpendKey(DAY_KEY), 500_000);
        await shardedCounter.add(ctx, runBudgetCountKey(DAY_KEY), 1);
        await ctx.db.insert("budgetLedger", {
          dayKey: DAY_KEY,
          spentUsd: 1.25,
          capUsd: 5,
          realRunsCount: 4,
          tripped: false,
          updatedAt: NOW,
        });
      });

      const result = await t.mutation(
        internal.counters.internalBackfillShardedCounters,
        {},
      );
      expect(result).toMatchObject({
        skipped: false,
        active: 1,
        budgetDayKey: DAY_KEY,
        budgetSeeded: true,
      });
      expect(await t.query(api.runs.getLeaseSummary, {})).toEqual({
        active: 1,
        released: 3,
        killed: 2,
        reaped: 1,
      });
      expect(await listedActiveLeases(t, "blaxel")).toBe(1);
      expect(await listedActiveLeases(t, "daytona")).toBe(0);
      expect(
        await t.query(api.guardrails.getBudgetStatus, { dayKey: DAY_KEY }),
      ).toMatchObject({ spentUsd: 1.75, realRunsCount: 5 });
    });

    it("ignores yesterday's ledger when today has no row", async () => {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      const yesterday = getUtcDayKey(NOW - 24 * 60 * 60 * 1000);
      await t.run(async (ctx) => {
        await ctx.db.insert("budgetLedger", {
          dayKey: yesterday,
          spentUsd: 1.5,
          capUsd: 2,
          realRunsCount: 2,
          tripped: false,
          updatedAt: NOW - 24 * 60 * 60 * 1000,
        });
      });

      const result = await t.mutation(
        internal.counters.internalBackfillShardedCounters,
        {},
      );
      expect(result).toMatchObject({
        skipped: false,
        budgetDayKey: null,
        budgetSeeded: false,
      });
      expect(
        await t.query(api.guardrails.getBudgetStatus, { dayKey: yesterday }),
      ).toMatchObject({ spentUsd: 0, realRunsCount: 0 });
    });
  });
});
