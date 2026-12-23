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
import {
  GLOBAL_REAL_RUNS_PER_DAY,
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
    it("refunds the global per-minute tokens when the global daily bucket blocks a failover", async () => {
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
      onTestFinished(() => {
        credit.mockRestore();
        check.mockRestore();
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

      // The consumed global per-minute tokens are credited back, and sharded
      // global buckets are never `check`ed (that would sample extra shards).
      expect(credit).toHaveBeenCalledTimes(1);
      expect(credit.mock.calls[0][1]).toBe("globalRealRunsPerMinute");
      expect(check.mock.calls.map((call) => call[1])).toEqual([
        "visitorRealRunsPerMinute",
        "visitorRealRunsPerDay",
      ]);

      const after = await readTokens();
      expect(after.visitor).toBeCloseTo(before.visitor, 1);
      expect(after.visitorDay).toBeCloseTo(before.visitorDay, 1);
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
  });

  describe("internalBackfillShardedCounters", () => {
    it("seeds counters from legacy rows once and is a no-op the second time", async () => {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      await t.run(async (ctx) => {
        const legacy = await ctx.db
          .query("leaseCounters")
          .withIndex("by_key", (q) => q.eq("key", "global"))
          .first();
        await ctx.db.patch("leaseCounters", legacy!._id, {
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
  });
});
