import type { Doc } from "../../convex/_generated/dataModel";

export interface LaneRun {
  status: Doc<"runs">["status"];
  bootMs: number;
  execMs: number;
}

/** Where boats wait while their Run has no finish time yet. */
const STAGE: Partial<Record<LaneRun["status"], number>> = {
  queued: 0,
  booting: 0.12,
  running: 0.28,
};

/**
 * How far along its lane a boat is, from 0 to 1. Every lane is the same
 * distance, so when the fastest Run docks at 1, a Run that needed twice the
 * time is halfway.
 */
export function laneProgress(run: LaneRun, fastestMs: number): number {
  const total = run.bootMs + run.execMs;
  if (run.status === "succeeded" && total > 0 && fastestMs > 0) {
    // Live positions are provisional. Once timed, boats ease to the measured position.
    return Math.min(1, fastestMs / total);
  }
  return STAGE[run.status] ?? STAGE.running ?? 0;
}

/** Shortest total time among the Runs that succeeded, or 0 while none has. */
export function fastestTotalMs(runs: ReadonlyArray<LaneRun>): number {
  const totals = runs
    .filter((run) => run.status === "succeeded")
    .map((run) => run.bootMs + run.execMs)
    .filter((total) => total > 0);
  return totals.length > 0 ? Math.min(...totals) : 0;
}

/** Length of the solid wake: the part of the way sailed while the command ran. */
export function wakeShare(run: LaneRun): number {
  const total = run.bootMs + run.execMs;
  return total > 0 ? run.execMs / total : 0;
}
