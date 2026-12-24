import { v, type Infer } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import { internalMutation, type MutationCtx } from "./_generated/server";
import { cascade, getRetentionDays } from "./cascade";
import { isTerminalRunStatus } from "./runs";
import { isTerminalSessionStatus } from "./sessions";

const DAY_MS = 86_400_000;
const DEFAULT_BATCH_SIZE = 50;
const MAX_BATCH_SIZE = 100;
/**
 * Hard cap on cascade roots (Runs or Sessions) per transaction. Each root can
 * read up to 4 MiB and scan 2,048 docs, so 3 roots stay under the 16 MiB read
 * and 32,000 scanned-doc limits (and 387 writes, 768 index ranges).
 */
const MAX_CASCADE_BATCH_SIZE = 3;
/** Follow-up batches one daily run may schedule, so a stuck row cannot loop forever. */
const MAX_FOLLOW_UP_BATCHES = 100;
/** Failed background cascade jobs retried per daily run. */
const MAX_RETRIED_JOBS = 10;

const retentionStageValidator = v.union(
  v.literal("races"),
  v.literal("runs"),
  v.literal("sessions"),
  v.literal("idempotencyRecords"),
);
type RetentionStage = Infer<typeof retentionStageValidator>;

const NEXT_STAGE: Record<RetentionStage, RetentionStage | null> = {
  races: "runs",
  runs: "sessions",
  sessions: "idempotencyRecords",
  idempotencyRecords: null,
};

async function hasActiveLease(
  ctx: MutationCtx,
  owner: { runId: Doc<"runs">["_id"] } | { sessionId: Doc<"sessions">["_id"] },
): Promise<boolean> {
  const query =
    "runId" in owner
      ? ctx.db
          .query("sandboxLeases")
          .withIndex("by_runId", (q) => q.eq("runId", owner.runId))
      : ctx.db
          .query("sandboxLeases")
          .withIndex("by_sessionId", (q) => q.eq("sessionId", owner.sessionId));
  for await (const lease of query) {
    if (lease.status === "active") return true;
  }
  return false;
}

async function isRunPrunable(
  ctx: MutationCtx,
  run: Doc<"runs">,
  cutoffMs: number,
): Promise<boolean> {
  return (
    isTerminalRunStatus(run.status) &&
    (run.completedAt ?? run.createdAt) < cutoffMs &&
    !(await hasActiveLease(ctx, { runId: run._id }))
  );
}

async function isSessionPrunable(
  ctx: MutationCtx,
  session: Doc<"sessions">,
  cutoffMs: number,
): Promise<boolean> {
  return (
    isTerminalSessionStatus(session.status) &&
    (session.closedAt ?? session.createdAt) < cutoffMs &&
    !(await hasActiveLease(ctx, { sessionId: session._id }))
  );
}

function clampBatchSize(batchSize: number | undefined): number {
  if (batchSize === undefined || !Number.isFinite(batchSize)) {
    return DEFAULT_BATCH_SIZE;
  }
  return Math.min(Math.max(Math.floor(batchSize), 1), MAX_BATCH_SIZE);
}

/**
 * Daily prune of finished history older than `RETENTION_DAYS`. Each mutation
 * walks one table stage (`races`, `runs`, `sessions`, `idempotencyRecords`)
 * with a pagination cursor and schedules the next page or stage. Cascade
 * stages are capped at `MAX_CASCADE_BATCH_SIZE` roots per transaction. A Race
 * is deleted only when every Run it lists is prunable, and a Run whose Race
 * still exists is kept, so surviving Races keep all their lanes. Follow-ups
 * are capped at `MAX_FOLLOW_UP_BATCHES`. The first batch of a daily run also
 * retries failed background cascade jobs.
 */
export const internalPruneExpiredHistory = internalMutation({
  args: {
    nowMs: v.optional(v.number()),
    batchSize: v.optional(v.number()),
    remainingBatches: v.optional(v.number()),
    stage: v.optional(retentionStageValidator),
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  returns: v.object({
    disabled: v.boolean(),
    cutoffMs: v.union(v.number(), v.null()),
    deletedRuns: v.number(),
    deletedRaces: v.number(),
    deletedSessions: v.number(),
    deletedIdempotencyRecords: v.number(),
    retriedJobs: v.number(),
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
        retriedJobs: 0,
        scheduledMore: false,
      };
    }

    const nowMs = args.nowMs ?? Date.now();
    const remainingBatches = args.remainingBatches ?? MAX_FOLLOW_UP_BATCHES;
    const cutoffMs = nowMs - retentionDays * DAY_MS;
    const stage: RetentionStage = args.stage ?? "races";
    const cursor = args.cursor ?? null;
    const requested = clampBatchSize(args.batchSize);
    const pageSize =
      stage === "runs" || stage === "sessions"
        ? Math.min(requested, MAX_CASCADE_BATCH_SIZE)
        : requested;

    let retriedJobs = 0;
    if (args.stage === undefined) {
      // Blocked jobs are left alone: retrying a restrict violation just spins.
      const failedJobs = await cascade.list(ctx, {
        state: "failed",
        limit: MAX_RETRIED_JOBS,
      });
      for (const job of failedJobs) {
        await cascade.retry(ctx, job.jobId);
        retriedJobs += 1;
      }
    }

    let deletedRaces = 0;
    let deletedRuns = 0;
    let deletedSessions = 0;
    let deletedIdempotencyRecords = 0;
    let page: { isDone: boolean; continueCursor: string };

    if (stage === "races") {
      const racePage = await ctx.db
        .query("races")
        .withIndex("by_createdAt", (q) => q.lt("createdAt", cutoffMs))
        .paginate({ numItems: pageSize, cursor });
      for (const race of racePage.page) {
        let prunable = true;
        for (const runId of race.runIds) {
          const run = await ctx.db.get("runs", runId);
          if (run && !(await isRunPrunable(ctx, run, cutoffMs))) {
            prunable = false;
            break;
          }
        }
        if (prunable) {
          await ctx.db.delete("races", race._id);
          deletedRaces += 1;
        }
      }
      page = racePage;
    } else if (stage === "runs") {
      const runPage = await ctx.db
        .query("runs")
        .withIndex("by_createdAt", (q) => q.lt("createdAt", cutoffMs))
        .paginate({ numItems: pageSize, cursor });
      for (const run of runPage.page) {
        if (!(await isRunPrunable(ctx, run, cutoffMs))) continue;
        if (run.raceId !== null) {
          // The races stage already ran, so a Race that still exists has a
          // sibling lane that is not prunable. Keep every lane of it.
          const raceId = ctx.db.normalizeId("races", run.raceId);
          if (raceId !== null && (await ctx.db.get("races", raceId)) !== null) {
            continue;
          }
        }
        const result = await cascade.delete(ctx, "runs", run._id);
        if (result.status === "done" || result.status === "running") {
          deletedRuns += 1;
        }
      }
      page = runPage;
    } else if (stage === "sessions") {
      const sessionPage = await ctx.db
        .query("sessions")
        .withIndex("by_createdAt", (q) => q.lt("createdAt", cutoffMs))
        .paginate({ numItems: pageSize, cursor });
      for (const session of sessionPage.page) {
        if (!(await isSessionPrunable(ctx, session, cutoffMs))) continue;
        const result = await cascade.delete(ctx, "sessions", session._id);
        if (result.status === "done" || result.status === "running") {
          deletedSessions += 1;
        }
      }
      page = sessionPage;
    } else {
      const idempotencyPage = await ctx.db
        .query("idempotencyRecords")
        .withIndex("by_createdAt", (q) => q.lt("createdAt", cutoffMs))
        .paginate({ numItems: pageSize, cursor });
      for (const record of idempotencyPage.page) {
        await ctx.db.delete("idempotencyRecords", record._id);
        deletedIdempotencyRecords += 1;
      }
      page = idempotencyPage;
    }

    const nextStage = page.isDone ? NEXT_STAGE[stage] : stage;
    const nextCursor = page.isDone ? null : page.continueCursor;
    const scheduledMore = nextStage !== null && remainingBatches > 0;
    if (scheduledMore) {
      await ctx.scheduler.runAfter(
        0,
        internal.retention.internalPruneExpiredHistory,
        {
          nowMs,
          batchSize: args.batchSize,
          stage: nextStage,
          cursor: nextCursor,
          remainingBatches: remainingBatches - 1,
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
      retriedJobs,
      scheduledMore,
    };
  },
});
