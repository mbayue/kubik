import { ShardedCounter } from "@convex-dev/sharded-counter";
import { v } from "convex/values";
import { components } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import type { ProviderId } from "./providers/adapter";

/**
 * Write-spread counters for hot totals (Sandbox Lease counts, per-Provider
 * active leases, the daily shared Run budget). Writers only `add`; reading
 * `count` touches every shard, so keep it out of hot mutations.
 */
export const shardedCounter = new ShardedCounter<string>(
  components.shardedCounter,
  { defaultShards: 4 },
);

export type LeaseGlobalKind = "active" | "released" | "killed" | "reaped";

export function leaseGlobalKey(kind: LeaseGlobalKind): string {
  return `lease:global:${kind}`;
}

export function leaseProviderKey(providerId: ProviderId): string {
  return `lease:provider:${providerId}`;
}

export function runBudgetSpendKey(dayKey: string): string {
  return `budget:global:run-microusd:${dayKey}`;
}

export function runBudgetCountKey(dayKey: string): string {
  return `budget:global:run-count:${dayKey}`;
}

export function usdToMicroUsd(usd: number): number {
  return Math.max(0, Math.round(usd * 1_000_000));
}

export function microUsdToUsd(micro: number): number {
  return Number((Math.max(0, micro) / 1_000_000).toFixed(6));
}

export const BACKFILL_MARKER_KEY = "sharded_counter_backfill_v1";

const backfillResultValidator = v.object({
  skipped: v.boolean(),
  active: v.number(),
  released: v.number(),
  killed: v.number(),
  reaped: v.number(),
  budgetDayKey: v.union(v.string(), v.null()),
  budgetSeeded: v.boolean(),
});

/**
 * One-time seed of the sharded counters from the legacy `leaseCounters` row,
 * active `sandboxLeases`, and the daily Run `budgetLedger`. The marker row in
 * `leaseCounters` makes a second call a no-op. Run it once after deploying the
 * sharded counters, before traffic depends on them.
 */
export const internalBackfillShardedCounters = internalMutation({
  args: { dayKey: v.optional(v.string()) },
  returns: backfillResultValidator,
  handler: async (ctx, args) => {
    const marker = await ctx.db
      .query("leaseCounters")
      .withIndex("by_key", (q) => q.eq("key", BACKFILL_MARKER_KEY))
      .first();
    if (marker) {
      return {
        skipped: true,
        active: marker.active,
        released: marker.released,
        killed: marker.killed,
        reaped: marker.reaped,
        budgetDayKey: null,
        budgetSeeded: false,
      };
    }

    const legacy = await ctx.db
      .query("leaseCounters")
      .withIndex("by_key", (q) => q.eq("key", "global"))
      .first();
    const released = Math.max(0, legacy?.released ?? 0);
    const killed = Math.max(0, legacy?.killed ?? 0);
    const reaped = Math.max(0, legacy?.reaped ?? 0);

    const activeLeases = await ctx.db
      .query("sandboxLeases")
      .withIndex("by_status", (q) => q.eq("status", "active"))
      .take(500);
    const activeByProvider = new Map<ProviderId, number>();
    for (const lease of activeLeases) {
      activeByProvider.set(
        lease.providerId,
        (activeByProvider.get(lease.providerId) ?? 0) + 1,
      );
    }

    const writes: Array<Promise<void>> = [];
    const seed = (key: string, delta: number) => {
      if (delta > 0) writes.push(shardedCounter.add(ctx, key, delta));
    };
    seed(leaseGlobalKey("active"), activeLeases.length);
    seed(leaseGlobalKey("released"), released);
    seed(leaseGlobalKey("killed"), killed);
    seed(leaseGlobalKey("reaped"), reaped);
    for (const [providerId, count] of activeByProvider) {
      seed(leaseProviderKey(providerId), count);
    }
    await Promise.all(writes);

    const ledger = args.dayKey
      ? await ctx.db
          .query("budgetLedger")
          .withIndex("by_dayKey", (q) => q.eq("dayKey", args.dayKey!))
          .first()
      : await ctx.db
          .query("budgetLedger")
          .withIndex("by_dayKey")
          .order("desc")
          .first();

    let budgetSeeded = false;
    if (ledger && (ledger.spentUsd > 0 || ledger.realRunsCount > 0)) {
      const spendKey = runBudgetSpendKey(ledger.dayKey);
      const countKey = runBudgetCountKey(ledger.dayKey);
      const [currentMicro, currentCount] = await Promise.all([
        shardedCounter.count(ctx, spendKey),
        shardedCounter.count(ctx, countKey),
      ]);
      const micro = usdToMicroUsd(ledger.spentUsd);
      await Promise.all([
        currentMicro === 0 && micro > 0
          ? shardedCounter.add(ctx, spendKey, micro)
          : Promise.resolve(),
        currentCount === 0 && ledger.realRunsCount > 0
          ? shardedCounter.add(ctx, countKey, ledger.realRunsCount)
          : Promise.resolve(),
      ]);
      budgetSeeded = true;
    }

    await ctx.db.insert("leaseCounters", {
      key: BACKFILL_MARKER_KEY,
      active: activeLeases.length,
      released,
      killed,
      reaped,
    });

    return {
      skipped: false,
      active: activeLeases.length,
      released,
      killed,
      reaped,
      budgetDayKey: ledger?.dayKey ?? null,
      budgetSeeded,
    };
  },
});
