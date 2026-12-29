import { redactDeep } from "../redaction.js";

type Source<R> = Iterable<R> | AsyncIterable<R>;

export type LateCreate<R> =
  { kind: "owned"; resource: R } | { kind: "not-owned" } | { kind: "failed" };

export interface ReconcileOptions<R> {
  lookup(signal: AbortSignal): Source<R> | Promise<Source<R>>;
  owns(resource: R): boolean;
  remove(resource: R, signal: AbortSignal): Promise<void>;
  describe(resource: R): string;
  lateCreate?: Promise<LateCreate<R>>;
  retry?: { attempts: number; delaysMs?: readonly number[] };
  budgetMs?: number;
  /** Stops recovery itself. Never pass the create's signal here. */
  signal?: AbortSignal;
  wait?: (ms: number) => Promise<void>;
}

interface ReconcileFailure {
  phase: "late" | "lookup" | "delete";
  target?: string;
  error: unknown;
}

export interface ReconcileReport {
  status: "settled" | "incomplete";
  reason?: "budget" | "aborted" | "failed";
  found: number;
  deleted: number;
  foreign: number;
  lookupAttempts: number;
  failures: readonly ReconcileFailure[];
}

/** Best-effort recovery. Redact the report before logging it. */
export async function reconcileFailedCreate<R>(
  options: ReconcileOptions<R>,
): Promise<ReconcileReport> {
  const { lateCreate, retry, signal: external } = options;
  const budgetMs = options.budgetMs ?? 60_000;
  const deadline = performance.now() + budgetMs;
  const controller = new AbortController();
  const signal = controller.signal;
  let stopped: { reason: "budget" | "aborted"; error: Error } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  const failures: ReconcileFailure[] = [];
  const report: ReconcileReport = {
    status: "settled",
    found: 0,
    deleted: 0,
    foreign: 0,
    lookupAttempts: 0,
    failures,
  };

  function stop(reason: "budget" | "aborted"): void {
    if (stopped) return;
    const error = new Error(`Failed-create reconciliation stopped: ${reason}`);
    stopped = { reason, error };
    controller.abort(error);
  }

  const onAbort = () => stop("aborted");
  function armDeadline(): void {
    const remaining = deadline - performance.now();
    if (remaining <= 0) stop("budget");
    else
      timer = setTimeout(
        armDeadline,
        Math.min(2_147_483_647, Math.ceil(remaining)),
      );
  }

  function checkStopped(): void {
    if (external?.aborted) onAbort();
    if (performance.now() >= deadline) stop("budget");
    if (stopped) throw stopped.error;
  }

  async function bounded<T>(invoke: () => T | Promise<T>): Promise<T> {
    let cancel!: () => void;
    try {
      return await new Promise<T>((resolve, reject) => {
        cancel = () => {
          if (stopped) reject(stopped.error);
        };
        signal.addEventListener("abort", cancel, { once: true });
        checkStopped();
        // Keep observing the operation if abort wins.
        void Promise.resolve(invoke()).then(resolve, reject);
      });
    } finally {
      signal.removeEventListener("abort", cancel);
      checkStopped();
    }
  }

  function incomplete(): ReconcileReport {
    return {
      ...report,
      status: "incomplete",
      reason: stopped?.reason ?? "failed",
    };
  }

  async function deleteOwned(resource: R): Promise<void> {
    checkStopped();
    let owned = false;
    try {
      owned = options.owns(resource) === true;
    } catch {
      // An ownership check must succeed before a delete can start.
    }
    if (!owned) {
      report.foreign += 1;
      return;
    }
    report.found += 1;
    let target: string | undefined;
    checkStopped();
    try {
      target = options.describe(resource);
    } catch (error) {
      failures.push({ phase: "delete", error });
    }
    try {
      await bounded(() => options.remove(resource, signal));
      report.deleted += 1;
    } catch (error) {
      failures.push({ phase: "delete", target, error });
    }
  }

  try {
    // The create may reject even if recovery is already cancelled.
    void lateCreate?.catch(() => {});
    external?.addEventListener("abort", onAbort, { once: true });
    checkStopped();
    armDeadline();

    if (lateCreate) {
      let late: LateCreate<R> | undefined;
      try {
        late = await bounded(() => lateCreate);
      } catch (error) {
        failures.push({ phase: "late", error });
        if (stopped) return incomplete();
      }
      if (late?.kind === "not-owned") return report;
      if (late?.kind === "owned") {
        await deleteOwned(late.resource);
        return stopped || report.found !== report.deleted
          ? incomplete()
          : report;
      }
    }

    const attempts = retry?.attempts ?? 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      const foundBefore = report.found;
      const deletedBefore = report.deleted;
      let listed = false;
      try {
        const source = await bounded(() => {
          report.lookupAttempts += 1;
          return options.lookup(signal);
        });
        checkStopped();
        const iterator =
          (source as Partial<AsyncIterable<R>>)[Symbol.asyncIterator]?.() ??
          (source as Iterable<R>)[Symbol.iterator]();
        for (;;) {
          const next = await bounded(() => iterator.next());
          if (next.done) break;
          await deleteOwned(next.value);
          if (stopped) return incomplete();
        }
        listed = true;
      } catch (error) {
        failures.push({ phase: "lookup", error });
      }
      if (stopped) return incomplete();
      const found = report.found - foundBefore;
      const allDeleted = report.deleted - deletedBefore === found;
      if (listed && allDeleted && (found > 0 || attempt + 1 >= attempts)) {
        return report;
      }
      if (attempt + 1 >= attempts) return incomplete();
      const delay = retry?.delaysMs?.[attempt] ?? 0;
      await bounded(() =>
        options.wait
          ? options.wait(delay)
          : new Promise<void>((resolve) => {
              waitTimer = setTimeout(resolve, delay);
            }),
      );
    }
    return report;
  } catch (error) {
    if (!stopped || report.lookupAttempts > 0)
      failures.push({ phase: "lookup", error });
    return incomplete();
  } finally {
    clearTimeout(timer);
    clearTimeout(waitTimer);
    external?.removeEventListener("abort", onAbort);
  }
}

export const DEFAULT_PENDING_CLEANUP_WAIT_MS = 30_000;
const MAX_STORED_INCOMPLETE_REPORTS = 100;

export interface RedactedReconcileReport {
  status: "settled" | "incomplete";
  reason?: "budget" | "aborted" | "failed";
  found: number;
  deleted: number;
  foreign: number;
  lookupAttempts: number;
  failures: Array<{
    phase: "late" | "lookup" | "delete";
    target?: string;
    error: string;
  }>;
}

export interface PendingCleanupDrainResult {
  unconfirmed: number;
  reports: RedactedReconcileReport[];
}

export interface PendingCleanupTracker {
  track(cleanup: Promise<ReconcileReport>): void;
  drain(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    extraSecrets?: readonly string[];
  }): Promise<PendingCleanupDrainResult>;
}

/** Converts a reconciliation report into a plain, redacted structure safe for logging. */
export function redactReconcileReport(
  report: ReconcileReport,
  extraSecrets?: readonly string[],
): RedactedReconcileReport {
  return redactDeep(
    {
      status: report.status,
      ...(report.reason !== undefined ? { reason: report.reason } : {}),
      found: report.found,
      deleted: report.deleted,
      foreign: report.foreign,
      lookupAttempts: report.lookupAttempts,
      failures: report.failures.map((failure) => ({
        phase: failure.phase,
        ...(failure.target !== undefined ? { target: failure.target } : {}),
        error:
          failure.error instanceof Error
            ? failure.error.message
            : String(failure.error),
      })),
    },
    extraSecrets,
  );
}

/** Per-client tracker for background failed-create reconciliations. */
export function createPendingCleanupTracker(opts?: {
  waitMs?: number;
}): PendingCleanupTracker {
  const defaultWaitMs = opts?.waitMs ?? DEFAULT_PENDING_CLEANUP_WAIT_MS;
  const pending = new Set<Promise<void>>();
  const incomplete: ReconcileReport[] = [];
  let droppedIncomplete = 0;

  function recordIncomplete(report: ReconcileReport): void {
    if (incomplete.length < MAX_STORED_INCOMPLETE_REPORTS) {
      incomplete.push(report);
    } else {
      droppedIncomplete += 1;
    }
  }

  function track(cleanup: Promise<ReconcileReport>): void {
    const tracked = Promise.resolve(cleanup)
      .then(
        (report) => {
          if (report.status !== "settled") {
            recordIncomplete(report);
          }
        },
        (error: unknown) => {
          recordIncomplete({
            status: "incomplete",
            reason: "failed",
            found: 0,
            deleted: 0,
            foreign: 0,
            lookupAttempts: 0,
            failures: [{ phase: "lookup", error }],
          });
        },
      )
      .finally(() => {
        pending.delete(tracked);
      });
    pending.add(tracked);
  }

  async function drain(drainOpts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
    extraSecrets?: readonly string[];
  }): Promise<PendingCleanupDrainResult> {
    const inFlight = [...pending];
    const timeoutMs = drainOpts?.timeoutMs ?? defaultWaitMs;
    const signal = drainOpts?.signal;

    if (inFlight.length > 0 && timeoutMs > 0 && !signal?.aborted) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      try {
        await Promise.race([
          Promise.allSettled(inFlight),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, Math.min(2_147_483_647, timeoutMs));
            if (signal) {
              onAbort = resolve;
              signal.addEventListener("abort", onAbort, { once: true });
            }
          }),
        ]);
      } finally {
        clearTimeout(timer);
        if (onAbort) signal?.removeEventListener("abort", onAbort);
      }
    }

    const drainedReports = incomplete.splice(0);
    const drainedDropped = droppedIncomplete;
    droppedIncomplete = 0;

    return {
      unconfirmed: pending.size + drainedReports.length + drainedDropped,
      reports: drainedReports.map((report) =>
        redactReconcileReport(report, drainOpts?.extraSecrets),
      ),
    };
  }

  return { track, drain };
}
