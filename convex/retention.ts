import { v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { cascade, getRetentionDays } from "./cascade";
import { isTerminalRunStatus } from "./runs";
import { isTerminalSessionStatus } from "./sessions";

const DAY_MS = 86_400_000;
const DEFAULT_BATCH_SIZE = 50;
const MAX_BATCH_SIZE = 100;
/** Follow-up batches one daily run may schedule, so a stuck row cannot loop forever. */
const MAX_FOLLOW_UP_BATCHES = 20;

const cursorsValidator = v.object({
  runs: v.optional(v.union(v.string(), v.null())),
  races: v.optional(v.union(v.string(), v.null())),
  sessions: v.optional(v.union(v.string(), v.null())),
  idempotencyRecords: v.optional(v.union(v.string(), v.null())),
});

type Cursors = {
  runs?: string | null;
  races?: string | null;
  sessions?: string | null;
  idempotencyRecords?: string | null;
};

function runIsExpired(run: Doc<"runs">, cutoffMs: number): boolean {
  return (
    isTerminalRunStatus(run.status) &&
    (run.completedAt ?? run.createdAt) < cutoffMs
  );
}

async function hasActiveLease(
  ctx: MutationCtx,
  owner: { runId: Doc<"runs">["_id"] } | { sessionId: Doc<"sessions">["_id"] },
): Promise<boolean> {
  const leases =
    "runId" in owner
      ? await ctx.db
          .query("sandboxLeases")
          .withIndex("by_runId", (q) => q.eq("runId", owner.runId))
          .collect()
      : await ctx.db
          .query("sandboxLeases")
          .withIndex("by_sessionId", (q) => q.eq("sessionId", owner.sessionId))
          .collect();
  return leases.some((lease) => lease.status === "active");
}

function clampBatchSize(batchSize: number | undefined): number {
  if (batchSize === undefined || !Number.isFinite(batchSize)) {
    return DEFAULT_BATCH_SIZE;
  }
  return Math.min(Math.max(Math.floor(batchSize), 1), MAX_BATCH_SIZE);
}

/**
 * Daily prune of finished history older than `RETENTION_DAYS`. Deletes only
 * terminal Runs and Sessions with no active Sandbox Lease, Races whose Runs
 * are all gone or expired, and idempotency records. Each table is walked
 * with a pagination cursor so old non-terminal rows are skipped, not
 * re-read, and follow-ups are capped at `MAX_FOLLOW_UP_BATCHES`.
 */
export const internalPruneExpiredHistory = internalMutation({
  args: {
    nowMs: v.optional(v.number()),
    batchSize: v.optional(v.number()),
    remainingBatches: v.optional(v.number()),
    cursors: v.optional(cursorsValidator),
  },
  returns: v.object({
    disabled: v.boolean(),
    cutoffMs: v.union(v.number(), v.null()),
    deletedRuns: v.number(),
    deletedRaces: v.number(),
    deletedSessions: v.number(),
    deletedIdempotencyRecords: v.number(),
    scheduledMore: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const retentionDays = getRetentionDays();
    if (retentionDays === 0) {
      return {
        disabled: true,
        cutoffMs: null,
        deletedRuns: 0,
        deletedRaces: 0,
        deletedSessions: 0,
        deletedIdempotencyRecords: 0,
        scheduledMore: false,
      };
    }

    const nowMs = args.nowMs ?? Date.now();
    const batchSize = clampBatchSize(args.batchSize);
    const remainingBatches = args.remainingBatches ?? MAX_FOLLOW_UP_BATCHES;
    const cutoffMs = nowMs - retentionDays * DAY_MS;
    const cursors: Cursors = args.cursors ?? {};

    // Races first, while their Runs still exist to be checked.
    let deletedRaces = 0;
    const racePage = await ctx.db
      .query("races")
      .withIndex("by_createdAt", (q) => q.lt("createdAt", cutoffMs))
      .paginate({ numItems: batchSize, cursor: cursors.races ?? null });
    for (const race of racePage.page) {
      let prunable = true;
      for (const runId of race.runIds) {
        const run = await ctx.db.get("runs", runId);
        if (run && !runIsExpired(run, cutoffMs)) {
          prunable = false;
          break;
        }
      }
      if (prunable) {
        await ctx.db.delete("races", race._id);
        deletedRaces += 1;
      }
    }

    let deletedRuns = 0;
    const runPage = await ctx.db
      .query("runs")
      .withIndex("by_createdAt", (q) => q.lt("createdAt", cutoffMs))
      .paginate({ numItems: batchSize, cursor: cursors.runs ?? null });
    for (const run of runPage.page) {
      if (!runIsExpired(run, cutoffMs)) continue;
      if (await hasActiveLease(ctx, { runId: run._id })) continue;
      const result = await cascade.delete(ctx, "runs", run._id);
      if (result.status === "done" || result.status === "running") {
        deletedRuns += 1;
      }
    }

    let deletedSessions = 0;
    const sessionPage = await ctx.db
      .query("sessions")
      .withIndex("by_createdAt", (q) => q.lt("createdAt", cutoffMs))
      .paginate({ numItems: batchSize, cursor: cursors.sessions ?? null });
    for (const session of sessionPage.page) {
      if (!isTerminalSessionStatus(session.status)) continue;
      if ((session.closedAt ?? session.createdAt) >= cutoffMs) continue;
      if (await hasActiveLease(ctx, { sessionId: session._id })) continue;
      const result = await cascade.delete(ctx, "sessions", session._id);
      if (result.status === "done" || result.status === "running") {
        deletedSessions += 1;
      }
    }

    let deletedIdempotencyRecords = 0;
    const idempotencyPage = await ctx.db
      .query("idempotencyRecords")
      .withIndex("by_createdAt", (q) => q.lt("createdAt", cutoffMs))
      .paginate({
        numItems: batchSize,
        cursor: cursors.idempotencyRecords ?? null,
      });
    for (const record of idempotencyPage.page) {
      await ctx.db.delete("idempotencyRecords", record._id);
      deletedIdempotencyRecords += 1;
    }

    const hasMore =
      !racePage.isDone ||
      !runPage.isDone ||
      !sessionPage.isDone ||
      !idempotencyPage.isDone;
    const scheduledMore = hasMore && remainingBatches > 0;
    if (scheduledMore) {
      await ctx.scheduler.runAfter(
        0,
        internal.retention.internalPruneExpiredHistory,
        {
          nowMs,
          batchSize,
          remainingBatches: remainingBatches - 1,
          cursors: {
            races: racePage.isDone ? null : racePage.continueCursor,
            runs: runPage.isDone ? null : runPage.continueCursor,
            sessions: sessionPage.isDone ? null : sessionPage.continueCursor,
            idempotencyRecords: idempotencyPage.isDone
              ? null
              : idempotencyPage.continueCursor,
          },
        },
      );
    }

    return {
      disabled: false,
      cutoffMs,
      deletedRuns,
      deletedRaces,
      deletedSessions,
      deletedIdempotencyRecords,
      scheduledMore,
    };
  },
});
