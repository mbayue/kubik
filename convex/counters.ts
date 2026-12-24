import { ShardedCounter } from "@convex-dev/sharded-counter";
import { v } from "convex/values";
import { components } from "./_generated/api";
import { internalMutation } from "./_generated/server";
import { getUtcDayKey } from "./guardrails";
import type { ProviderId } from "./providers/adapter";
import { PROVIDER_CATALOG } from "./providers/registry";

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

    // Active gauges are reconciled against the live sharded value: post-deploy
    // leases may already have incremented it, and a pre-deploy lease releasing
    // before this backfill may have driven it negative.
    const gaugeTargets = new Map<string, number>([
      [leaseGlobalKey("active"), activeLeases.length],
    ]);
    for (const descriptor of PROVIDER_CATALOG) {
      gaugeTargets.set(
        leaseProviderKey(descriptor.id),
        activeByProvider.get(descriptor.id) ?? 0,
      );
    }
    const gaugeEntries = [...gaugeTargets];
    const gaugeCurrents = await Promise.all(
      gaugeEntries.map(([key]) => shardedCounter.count(ctx, key)),
    );
    const writes: Array<Promise<void>> = [];
    gaugeEntries.forEach(([key, target], i) => {
      const delta = target - gaugeCurrents[i];
      if (delta !== 0) writes.push(shardedCounter.add(ctx, key, delta));
    });
    // Cumulative totals: pre-deploy releases only wrote the legacy row and
    // post-deploy ones only write the shards, so the two are disjoint.
    const seedCumulative = (key: string, delta: number) => {
      if (delta > 0) writes.push(shardedCounter.add(ctx, key, delta));
    };
    seedCumulative(leaseGlobalKey("released"), released);
    seedCumulative(leaseGlobalKey("killed"), killed);
    seedCumulative(leaseGlobalKey("reaped"), reaped);
    await Promise.all(writes);

    const budgetDayKey = args.dayKey ?? getUtcDayKey(Date.now());
    const ledger = await ctx.db
      .query("budgetLedger")
      .withIndex("by_dayKey", (q) => q.eq("dayKey", budgetDayKey))
      .first();

    // Pre-deploy spend lives only in `budgetLedger` and post-deploy spend only
    // in the shards, so add the ledger totals on top of whatever is there.
    let didAddMicro = false;
    let didAddCount = false;
    if (ledger) {
      const micro = usdToMicroUsd(ledger.spentUsd);
      const adds: Array<Promise<void>> = [];
      if (micro > 0) {
        didAddMicro = true;
        adds.push(
          shardedCounter.add(ctx, runBudgetSpendKey(ledger.dayKey), micro),
        );
      }
      if (ledger.realRunsCount > 0) {
        didAddCount = true;
        adds.push(
          shardedCounter.add(
            ctx,
            runBudgetCountKey(ledger.dayKey),
            ledger.realRunsCount,
          ),
        );
      }
      await Promise.all(adds);
    }
    const budgetSeeded = didAddMicro || didAddCount;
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
