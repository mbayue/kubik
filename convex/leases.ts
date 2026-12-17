import { ActionRetrier } from "@convex-dev/action-retrier";
import { components } from "./_generated/api";
import type { MutationCtx } from "./_generated/server";

export const LEASE_REAP_BUFFER_MS = 1_000;

export const killRetrier = new ActionRetrier(components.actionRetrier, {
  initialBackoffMs: 500,
  base: 2,
  maxFailures: 4,
});

export async function ensureLeaseCounters(ctx: MutationCtx) {
  const existing = await ctx.db
    .query("leaseCounters")
    .withIndex("by_key", (q) => q.eq("key", "global"))
    .first();
  if (existing) {
    return existing;
  }

  const [active, released, killed, reaped] = await Promise.all([
    ctx.db
      .query("sandboxLeases")
      .withIndex("by_status", (q) => q.eq("status", "active"))
      .take(500),
    ctx.db
      .query("sandboxLeases")
      .withIndex("by_status", (q) => q.eq("status", "released"))
      .take(500),
    ctx.db
      .query("sandboxLeases")
      .withIndex("by_status", (q) => q.eq("status", "killed"))
      .take(500),
    ctx.db
      .query("sandboxLeases")
      .withIndex("by_status", (q) => q.eq("status", "reaped"))
      .take(500),
  ]);

  const id = await ctx.db.insert("leaseCounters", {
    key: "global",
    active: active.length,
    released: released.length,
    killed: killed.length,
    reaped: reaped.length,
  });

  return (await ctx.db.get("leaseCounters", id))!;
}

export async function adjustLeaseCounters(
  ctx: MutationCtx,
  delta: {
    active?: number;
    released?: number;
    killed?: number;
    reaped?: number;
  },
): Promise<void> {
  const current = await ensureLeaseCounters(ctx);
  await ctx.db.patch("leaseCounters", current._id, {
    active: Math.max(0, current.active + (delta.active ?? 0)),
    released: Math.max(0, current.released + (delta.released ?? 0)),
    killed: Math.max(0, current.killed + (delta.killed ?? 0)),
    reaped: Math.max(0, current.reaped + (delta.reaped ?? 0)),
  });
}
