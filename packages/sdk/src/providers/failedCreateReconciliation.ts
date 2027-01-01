import type { PendingCleanupMetadata, TrackPendingCleanup } from "./adapter.js";
import { redactDeep, redactSensitiveText } from "../redaction.js";
import type { PendingCleanupInfo } from "../types.js";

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

/**
 * The default time a failed-create reconciliation report may take before it
 * settles as incomplete with reason `budget`. Shared by the lookup-based
 * reconciliation and the late-create cleanup so every bounded cleanup stops
 * on the same clock.
 */
export const DEFAULT_RECONCILE_BUDGET_MS = 60_000;

/** Best-effort recovery. Redact the report before logging it. */
export async function reconcileFailedCreate<R>(
  options: ReconcileOptions<R>,
): Promise<ReconcileReport> {
  const { lateCreate, retry, signal: external } = options;
  const budgetMs = options.budgetMs ?? DEFAULT_RECONCILE_BUDGET_MS;
  const deadline = performance.now() + budgetMs;
  const controller = new AbortController();
  const signal = controller.signal;
  let stopped: { reason: "budget" | "aborted"; error: Error } | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  const failures: ReconcileFailure[] = [];
  const seen = new Set<string | symbol>();
  const undeleted = new Set<string | symbol>();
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

  async function bounded<T>(
    invoke: () => T | Promise<T>,
    acceptFulfilledDelete = false,
  ): Promise<T> {
    let cancel!: () => void;
    try {
      const result = await new Promise<T>((resolve, reject) => {
        cancel = () => {
          if (stopped) reject(stopped.error);
        };
        signal.addEventListener("abort", cancel, { once: true });
        checkStopped();
        // Keep observing the operation if abort wins.
        void Promise.resolve(invoke()).then(resolve, reject);
      });
      if (!acceptFulfilledDelete) checkStopped();
      return result;
    } catch (error) {
      checkStopped();
      throw error;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  function incomplete(): ReconcileReport {
    return {
      ...report,
      status: "incomplete",
      reason: stopped?.reason ?? "failed",
    };
  }

  async function deleteOwned(resource: R): Promise<boolean> {
    let target: string | undefined;
    try {
      checkStopped();
      let owned = false;
      try {
        owned = options.owns(resource) === true;
      } catch {
        // An ownership check must succeed before a delete can start.
      }
      if (!owned) {
        report.foreign += 1;
        return false;
      }
      try {
        target = options.describe(resource);
      } catch (error) {
        failures.push({ phase: "delete", error });
      }
      const key = target ?? Symbol();
      if (!seen.has(key)) {
        seen.add(key);
        undeleted.add(key);
        report.found += 1;
      }
      if (undeleted.has(key)) {
        await bounded(() => options.remove(resource, signal), true);
        undeleted.delete(key);
        report.deleted += 1;
      }
      return true;
    } catch (error) {
      failures.push({ phase: "delete", target, error });
      return true;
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
        return stopped || undeleted.size > 0 ? incomplete() : report;
      }
    }

    const attempts = retry?.attempts ?? 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      let foundOwned = false;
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
        let done = false;
        try {
          while (!done) {
            const next = await bounded(() => iterator.next());
            if (next.done) {
              done = true;
            } else {
              if (await deleteOwned(next.value)) foundOwned = true;
              if (stopped) return incomplete();
            }
          }
        } finally {
          if (!done) {
            try {
              void Promise.resolve(iterator.return?.()).catch(() => {});
            } catch {
              // Closing an abandoned iterator is best effort.
            }
          }
        }
        listed = true;
      } catch (error) {
        failures.push({ phase: "lookup", error });
      }
      if (stopped) return incomplete();
      if (
        listed &&
        undeleted.size === 0 &&
        (foundOwned || attempt + 1 >= attempts)
      ) {
        return report;
      }
      if (attempt + 1 >= attempts) return incomplete();
      const delay = retry?.delaysMs?.[attempt] ?? 0;
      try {
        await bounded(() =>
          options.wait
            ? options.wait(delay)
            : new Promise<void>((resolve) => {
                waitTimer = setTimeout(resolve, delay);
              }),
        );
      } catch (error) {
        // Both late-create and retry waits use the existing wait-related phase.
        failures.push({ phase: "late", error });
        return incomplete();
      }
    }
    return report;
  } catch (error) {
    failures.push({ phase: lateCreate ? "late" : "lookup", error });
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
  pendingCleanups: PendingCleanupInfo[];
}

export interface PendingCleanupTracker {
  track(
    cleanup: Promise<ReconcileReport>,
    extraSecrets?: readonly string[],
    meta?: PendingCleanupMetadata,
  ): void;
  wait(signal: AbortSignal): Promise<void>;
  drain(opts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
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

function isKubikDebugEnabled(): boolean {
  return Boolean(
    typeof process !== "undefined" &&
    process.env?.NODE_DEBUG?.split(/[\s,]+/).some(
      (category) => category.toLowerCase() === "kubik" || category === "*",
    ),
  );
}

/** Sends each redacted report to stderr. Enable settled reports with NODE_DEBUG=kubik. */
function logCleanupReport(report: RedactedReconcileReport): void {
  if (report.status === "incomplete" || isKubikDebugEnabled()) {
    console.warn(`[kubik] Failed-create cleanup: ${JSON.stringify(report)}`);
  }
}

/** Formats the best known redacted target, surfacing a distinct sandbox id alongside the lookup target. */
function formatCleanupTarget(
  target: string | undefined,
  failureTarget: string | undefined,
): string | undefined {
  if (failureTarget && target && failureTarget !== target) {
    return `${failureTarget} (${target})`;
  }
  return failureTarget ?? target;
}

/** Uses the caller's report sink when present, with a redacted stderr fallback. */
export function observeCleanupReport(
  cleanup: Promise<ReconcileReport>,
  track: TrackPendingCleanup | undefined,
  extraSecrets?: readonly string[],
  meta?: PendingCleanupMetadata,
): boolean {
  // Attach a rejection observer synchronously so an early followUp or final
  // report failure can never become an unhandled rejection when `track` is
  // absent or throws.
  void meta?.followUp?.catch(() => {});
  void meta?.finalReport?.catch(() => {});
  // The final report carries the late delete's real failure, whose error
  // text may hold Provider secrets; trackers are promised redacted reports,
  // so it is redacted with the same secrets before it reaches them. The
  // derived promise needs its own rejection observer, because a tracker
  // may never await it.
  const redactedFinalReport =
    meta?.finalReport === undefined
      ? undefined
      : meta.finalReport.then((report) =>
          redactReconcileReport(report, extraSecrets),
        );
  if (redactedFinalReport !== undefined) {
    void redactedFinalReport.catch(() => {});
  }
  const redacted = cleanup.then((report) =>
    redactReconcileReport(report, extraSecrets),
  );
  const redactedMeta = meta
    ? {
        ...meta,
        provider: redactSensitiveText(meta.provider, extraSecrets),
        ...(meta.target !== undefined
          ? { target: redactSensitiveText(meta.target, extraSecrets) }
          : {}),
        ...(redactedFinalReport !== undefined
          ? { finalReport: redactedFinalReport }
          : {}),
      }
    : undefined;
  if (track) {
    try {
      track(redacted, redactedMeta);
      return true;
    } catch {
      // A reporting hook must not replace the create error or interrupt cleanup.
    }
  }
  void redacted.then(logCleanupReport).catch(() => {});
  return false;
}

export interface LateCreateCleanupOptions<R> {
  /**
   * The vendor create that is still running after its caller stopped waiting;
   * it resolves with the resource the create may yet make, or already made.
   */
  pendingCreate: Promise<R>;
  /**
   * Reads a resource a create rejection still made and named, when the vendor
   * error carries one (an admitted-but-errored session).
   */
  lateResource?(error: unknown): R | undefined;
  /**
   * True when a create rejection clearly made nothing: the vendor refused the
   * create. A rejection that is not a clear refusal is reported as incomplete,
   * because the vendor may still have made a sandbox nobody can identify.
   */
  refused?(error: unknown): boolean;
  remove(resource: R): Promise<void>;
  describe(resource: R): string;
  track?: TrackPendingCleanup;
  provider: string;
  target?: string;
  secrets?: readonly string[];
  /** The report budget; defaults to the shared reconciliation budget. */
  budgetMs?: number;
  /**
   * Runs once the late work settles, even past the budget; its failures are
   * swallowed. Adapters close their vendor client here.
   */
  onLateSettled?(): void | Promise<unknown>;
}

function settledLateCreateReport(
  found: number,
  deleted: number,
  failures: ReconcileFailure[] = [],
): ReconcileReport {
  return {
    status: "settled",
    found,
    deleted,
    foreign: 0,
    lookupAttempts: 0,
    failures,
  };
}

function incompleteLateCreateReport(
  reason: "budget" | "failed",
  found: number,
  deleted: number,
  failures: ReconcileFailure[],
): ReconcileReport {
  return {
    status: "incomplete",
    reason,
    found,
    deleted,
    foreign: 0,
    lookupAttempts: 0,
    failures,
  };
}

/** The delete a follow-up could not finish, with the reference it leaves. */
export interface MissedDelete {
  target?: string;
  error: unknown;
}

/**
 * Builds the final report a follow-up leaves behind: the bounded report,
 * settled, when the follow-up confirms the delete, and an incomplete report
 * carrying the delete failure and its sandbox reference when it does not.
 * Adapters record the delete error their follow-up swallows into a slot the
 * `missedDelete` reader returns, so the reference a failed delete leaves is
 * never lost to the follow-up's `"unconfirmed"`.
 */
export function followUpFinalReport(
  base: Promise<ReconcileReport>,
  followUp: Promise<"settled" | "unconfirmed">,
  missedDelete: () => MissedDelete | undefined,
): Promise<ReconcileReport> {
  return Promise.all([base, followUp]).then(([report, outcome]) => {
    if (outcome === "settled") {
      if (report.status === "settled") return report;
      const settled = { ...report, status: "settled" as const };
      delete settled.reason;
      return settled;
    }
    const missed = missedDelete();
    if (missed === undefined) {
      // The follow-up never ran a delete it could name, so the bounded
      // report already says everything that is known.
      return report;
    }
    return incompleteLateCreateReport("failed", 1, 0, [
      {
        phase: "delete",
        ...(missed.target !== undefined ? { target: missed.target } : {}),
        error: missed.error,
      },
    ]);
  });
}

/**
 * Deletes the resource a create landed after its caller stopped waiting, and
 * reports the outcome through the caller's pending-cleanup tracker. The
 * returned promise settles within `budgetMs` even when the vendor create
 * never settles, so a caller without a tracker waits at most the budget
 * before rejecting; a caller that registered the cleanup can detach it.
 * The late work keeps running past the budget and is exposed through the
 * registration's `followUp` and `finalReport`, so a delete that fails after
 * the budget still reaches trackers that queue durable retries while the
 * cleanup is counted once. A failed delete is reported as incomplete, never
 * swallowed as success.
 */
export function observeLateCreateCleanup<R>(
  options: LateCreateCleanupOptions<R>,
): Promise<ReconcileReport> {
  const budgetMs = options.budgetMs ?? DEFAULT_RECONCILE_BUDGET_MS;
  const failures: ReconcileFailure[] = [];
  /** True once the create resolved or its rejection named a resource. */
  let landed = false;

  const deleteLateResource = async (resource: R): Promise<ReconcileReport> => {
    let target: string | undefined;
    try {
      target = options.describe(resource);
    } catch (error) {
      failures.push({ phase: "delete", error });
    }
    try {
      await options.remove(resource);
      return settledLateCreateReport(1, 1, failures);
    } catch (error) {
      failures.push({
        phase: "delete",
        ...(target !== undefined ? { target } : {}),
        error,
      });
      return incompleteLateCreateReport("failed", 1, 0, failures);
    }
  };

  // The full, uncapped late work. It never rejects, so it can also be
  // detached behind a tracker.
  const lateWork: Promise<ReconcileReport> = options.pendingCreate.then(
    async (resource): Promise<ReconcileReport> => {
      landed = true;
      return await deleteLateResource(resource);
    },
    async (error: unknown): Promise<ReconcileReport> => {
      let named: R | undefined;
      try {
        named = options.lateResource?.(error);
      } catch {
        // A hook that throws cannot name a resource; treat it as nameless.
      }
      if (named !== undefined) {
        landed = true;
        return await deleteLateResource(named);
      }
      let refused = false;
      try {
        refused = options.refused?.(error) === true;
      } catch {
        // A classifier that throws cannot prove a refusal.
      }
      if (refused) {
        return settledLateCreateReport(0, 0, failures);
      }
      failures.push({ phase: "late", error });
      return incompleteLateCreateReport("failed", 0, 0, failures);
    },
  );

  // The follow-up settles only once the late create is confirmed deleted or
  // proven not owned, past the budget if it must.
  const followUp: Promise<"settled" | "unconfirmed"> = lateWork.then(
    (report) =>
      report.status === "incomplete" && report.reason === "failed"
        ? "unconfirmed"
        : "settled",
    () => "unconfirmed" as const,
  );

  let budgetWon = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const budgetReport: Promise<ReconcileReport> = Promise.race([
    lateWork,
    new Promise<ReconcileReport>((resolve) => {
      timer = setTimeout(() => {
        budgetWon = true;
        resolve(
          incompleteLateCreateReport("budget", landed ? 1 : 0, 0, failures),
        );
      }, budgetMs);
      // On Node a pending timer keeps the process alive until it fires, so a
      // detached budget must not hold the event loop open.
      (timer as { unref?: () => void }).unref?.();
    }),
  ]).finally(() => {
    clearTimeout(timer);
  });

  const registered = observeCleanupReport(
    budgetReport,
    options.track,
    options.secrets,
    {
      provider: options.provider,
      ...(options.target !== undefined ? { target: options.target } : {}),
      followUp,
      finalReport: lateWork,
    },
  );

  // When the budget settles first, the late work keeps running; its final
  // report rides on the same registration, so a tracker sees one cleanup
  // while still learning about a delete that failed after the budget. A
  // caller whose registration never landed (no tracker, or one that threw)
  // has no registration to read it from, so its final report still reaches
  // stderr.
  void lateWork.then((finalReport) => {
    if (!budgetWon || registered) return;
    logCleanupReport(redactReconcileReport(finalReport, options.secrets));
  });

  // The vendor client closes only after the late work is fully done.
  void lateWork.then(async () => {
    try {
      await options.onLateSettled?.();
    } catch {
      // Tearing down after late work never surfaces to the caller.
    }
  });

  return budgetReport;
}

interface InFlightCleanup {
  done: Promise<void>;
  readonly info: PendingCleanupInfo;
}

interface IncompleteCleanupEntry {
  readonly report: RedactedReconcileReport;
  readonly info: PendingCleanupInfo;
}

/** Per-client tracker for background failed-create reconciliations. */
export function createPendingCleanupTracker(opts?: {
  waitMs?: number;
}): PendingCleanupTracker {
  const defaultWaitMs = opts?.waitMs ?? DEFAULT_PENDING_CLEANUP_WAIT_MS;
  const pending = new Set<InFlightCleanup>();
  const incomplete: IncompleteCleanupEntry[] = [];
  const heldLogs = new Set<() => void>();
  let droppedIncomplete = 0;
  let activeWaiters = 0;

  function recordIncomplete(
    report: RedactedReconcileReport,
    info: PendingCleanupInfo,
  ): void {
    if (incomplete.length < MAX_STORED_INCOMPLETE_REPORTS) {
      incomplete.push({ report, info });
    } else {
      droppedIncomplete += 1;
    }
  }

  function track(
    cleanup: Promise<ReconcileReport>,
    extraSecrets?: readonly string[],
    meta?: PendingCleanupMetadata,
  ): void {
    // Observe followUp and finalReport rejections synchronously before
    // awaiting `cleanup`.
    void meta?.followUp?.catch(() => {});
    void meta?.finalReport?.catch(() => {});
    const provider = redactSensitiveText(
      meta?.provider ?? "unknown",
      extraSecrets,
    );
    const target =
      meta?.target !== undefined
        ? redactSensitiveText(meta.target, extraSecrets)
        : undefined;
    const pendingInfo: PendingCleanupInfo = {
      provider,
      ...(target !== undefined ? { target } : {}),
      status: "pending",
    };

    const settledReport = Promise.resolve(cleanup).then(
      (report) => redactReconcileReport(report, extraSecrets),
      (error: unknown) =>
        redactReconcileReport(
          {
            status: "incomplete",
            reason: "failed",
            found: 0,
            deleted: 0,
            foreign: 0,
            lookupAttempts: 0,
            failures: [{ phase: "lookup", error }],
          },
          extraSecrets,
        ),
    );

    const entry: InFlightCleanup = {
      info: pendingInfo,
      done: Promise.resolve(),
    };
    entry.done = (async () => {
      let flushHeld: (() => void) | undefined;
      try {
        const redacted = await settledReport;
        // The final report joins the log once the follow-up proved the
        // delete failed: a notice already logged while no waiter held it
        // keeps its line and the final report adds its own, while a line
        // still held by a waiter is logged once, carrying the final report.
        let toLog = redacted;
        const hasFollowUp = meta?.followUp !== undefined;
        let reportLogged = false;
        const flushReportLog = (): void => {
          if (reportLogged) return;
          reportLogged = true;
          heldLogs.delete(flushReportLog);
          logCleanupReport(toLog);
        };
        flushHeld = flushReportLog;

        if (
          !hasFollowUp ||
          redacted.status !== "incomplete" ||
          activeWaiters === 0 ||
          isKubikDebugEnabled()
        ) {
          flushReportLog();
        } else {
          heldLogs.add(flushReportLog);
        }

        const failureTarget = redacted.failures.find(
          (failure) => failure.target !== undefined,
        )?.target;
        const resolvedTarget = formatCleanupTarget(target, failureTarget);
        const incompleteInfo: PendingCleanupInfo = {
          provider,
          ...(resolvedTarget !== undefined ? { target: resolvedTarget } : {}),
          status: "incomplete",
        };

        if (meta?.followUp) {
          let outcome: "settled" | "unconfirmed" = "unconfirmed";
          try {
            outcome = await meta.followUp;
          } catch {
            outcome = "unconfirmed";
          }
          heldLogs.delete(flushReportLog);
          // Remove from `pending` in the same synchronous turn as recording
          // `incomplete` so `drain()` can never observe the entry in both sets.
          pending.delete(entry);
          if (outcome === "settled") {
            if (redacted.status === "incomplete" && isKubikDebugEnabled()) {
              const settledCopy: RedactedReconcileReport = {
                ...redacted,
                status: "settled",
              };
              delete settledCopy.reason;
              logCleanupReport(settledCopy);
            }
          } else {
            let recorded = redacted;
            if (meta?.finalReport !== undefined) {
              try {
                recorded = redactReconcileReport(
                  await meta.finalReport,
                  extraSecrets,
                );
              } catch {
                // The bounded report already says the delete never settled.
              }
            }
            if (reportLogged) {
              // The budget notice already went out while no waiter held it,
              // so the final report gets its own line when it differs from
              // the one logged; the same report never logs twice.
              if (JSON.stringify(recorded) !== JSON.stringify(toLog)) {
                logCleanupReport(recorded);
              }
            } else {
              toLog = recorded;
            }
            flushReportLog();
            if (recorded === redacted) {
              recordIncomplete(recorded, incompleteInfo);
            } else {
              const finalTarget = recorded.failures.find(
                (failure) => failure.target !== undefined,
              )?.target;
              const resolvedFinalTarget = formatCleanupTarget(
                target,
                finalTarget,
              );
              recordIncomplete(recorded, {
                provider,
                ...(resolvedFinalTarget !== undefined
                  ? { target: resolvedFinalTarget }
                  : {}),
                status: "incomplete",
              });
            }
          }
        } else {
          pending.delete(entry);
          if (redacted.status === "incomplete") {
            recordIncomplete(redacted, incompleteInfo);
          }
        }
      } catch {
        pending.delete(entry);
      } finally {
        if (flushHeld) heldLogs.delete(flushHeld);
        pending.delete(entry);
      }
    })();
    pending.add(entry);
  }

  async function wait(signal: AbortSignal): Promise<void> {
    if (signal.aborted || pending.size === 0) return;
    activeWaiters += 1;
    let onAbort!: () => void;
    const stopped = new Promise<void>((resolve) => {
      onAbort = resolve;
      signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      while (!signal.aborted && pending.size > 0) {
        await Promise.race([
          Promise.allSettled([...pending].map((entry) => entry.done)),
          stopped,
        ]);
      }
    } finally {
      signal.removeEventListener("abort", onAbort);
      activeWaiters -= 1;
      if (activeWaiters === 0 && heldLogs.size > 0) {
        const toFlush = [...heldLogs];
        heldLogs.clear();
        for (const flush of toFlush) flush();
      }
    }
  }

  async function drain(drainOpts?: {
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<PendingCleanupDrainResult> {
    const rawTimeout = drainOpts?.timeoutMs;
    const timeoutMs =
      rawTimeout !== undefined && !Number.isNaN(rawTimeout)
        ? Math.max(0, rawTimeout)
        : defaultWaitMs;
    const signal = drainOpts?.signal;

    if (pending.size > 0 && timeoutMs > 0 && !signal?.aborted) {
      const controller = new AbortController();
      const onAbort = () => controller.abort();
      const timer = setTimeout(onAbort, Math.min(2_147_483_647, timeoutMs));
      signal?.addEventListener("abort", onAbort, { once: true });
      try {
        await wait(controller.signal);
      } finally {
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      }
    }

    const drainedEntries = incomplete.splice(0);
    const drainedDropped = droppedIncomplete;
    droppedIncomplete = 0;

    const pendingCleanups: PendingCleanupInfo[] = [
      ...[...pending].map((entry) => ({ ...entry.info })),
      ...drainedEntries.map((entry) => ({ ...entry.info })),
    ];

    return {
      unconfirmed: pending.size + drainedEntries.length + drainedDropped,
      reports: drainedEntries.map((entry) => entry.report),
      pendingCleanups,
    };
  }

  return { track, wait, drain };
}
