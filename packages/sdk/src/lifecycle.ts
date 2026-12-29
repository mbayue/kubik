import { KubikError } from "./errors.js";
import type { CloseAllResult } from "./types.js";

/** Shared `Symbol.asyncDispose` symbol with fallback for pre-ESNext targets. */
export const ASYNC_DISPOSE: typeof Symbol.asyncDispose =
  (Symbol as { asyncDispose?: symbol }).asyncDispose !== undefined
    ? Symbol.asyncDispose
    : (Symbol.for(
        "Symbol.asyncDispose",
      ) as unknown as typeof Symbol.asyncDispose);

/** Single teardown operation aggregated cleanly by `runTeardownTasks()`. */
export interface TeardownTask {
  kind: "session" | "run";
  id: string;
  run: () => Promise<{ alreadyTerminal: boolean }>;
}

/** Runs teardown tasks in parallel, ignores 404/409, and summarizes non-terminal cleanups and errors. */
export async function runTeardownTasks(
  tasks: TeardownTask[],
  signal?: AbortSignal,
): Promise<Omit<CloseAllResult, "unconfirmedCleanups" | "pendingCleanups">> {
  let closedSessions = 0;
  let killedRuns = 0;
  const errors: CloseAllResult["errors"] = [];
  const pending = new Set(tasks);

  let onAbort: (() => void) | undefined;
  const stopped = new Promise<void>((resolve) => {
    onAbort = resolve;
    if (signal?.aborted) resolve();
    else signal?.addEventListener("abort", onAbort, { once: true });
  });

  try {
    if (!signal?.aborted) {
      const teardown = Promise.allSettled(
        tasks.map(async (task) => {
          try {
            const res = await task.run();
            if (!pending.delete(task) || res.alreadyTerminal) return;
            if (task.kind === "session") closedSessions += 1;
            else killedRuns += 1;
          } catch (error) {
            if (!pending.delete(task)) return;
            if (
              error instanceof KubikError &&
              (error.status === 404 || error.status === 409)
            )
              return;
            errors.push({
              kind: task.kind,
              id: task.id,
              message: error instanceof Error ? error.message : String(error),
            });
          }
        }),
      );
      await Promise.race([teardown, stopped]);
    }
    for (const task of pending) {
      errors.push({
        kind: task.kind,
        id: task.id,
        message:
          signal?.reason instanceof Error
            ? signal.reason.message
            : "Shutdown aborted",
      });
    }
    pending.clear();
    return { closedSessions, killedRuns, errors };
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}
