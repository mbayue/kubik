import { ActionRetrier } from "@convex-dev/action-retrier";
import { components } from "./_generated/api";
import {
  leaseGlobalKey,
  leaseProviderKey,
  shardedCounter,
  type LeaseGlobalKind,
} from "./counters";
import type { MutationCtx } from "./_generated/server";
import type { ProviderId } from "./providers/adapter";

export const LEASE_REAP_BUFFER_MS = 1_000;

export const killRetrier = new ActionRetrier(components.actionRetrier, {
  initialBackoffMs: 500,
  base: 2,
  maxFailures: 4,
});

/**
 * Adds signed deltas to the sharded global lease totals. Totals are write-only
 * here; negative results are clamped when read.
 */
export async function adjustLeaseCounters(
  ctx: MutationCtx,
  delta: Partial<Record<LeaseGlobalKind, number>>,
): Promise<void> {
  const writes: Array<Promise<void>> = [];
  for (const kind of ["active", "released", "killed", "reaped"] as const) {
    const amount = delta[kind] ?? 0;
    if (amount !== 0) {
      writes.push(shardedCounter.add(ctx, leaseGlobalKey(kind), amount));
    }
  }
  await Promise.all(writes);
}

/** Adds a signed delta to one Provider's sharded active-lease total. */
export async function adjustProviderActiveLeases(
  ctx: MutationCtx,
  providerId: ProviderId,
  delta: number,
): Promise<void> {
  if (delta === 0) return;
  await shardedCounter.add(ctx, leaseProviderKey(providerId), delta);
}
