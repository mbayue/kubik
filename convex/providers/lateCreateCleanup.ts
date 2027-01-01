import {
  type PendingCleanupMetadata,
  type ProviderId,
  type ReconcileReport,
  type TrackPendingCleanup,
} from "@kubik-dev/sdk/providers/adapter";

/**
 * How long one follow-up may keep a hosted boot waiting. Before the tracked
 * cleanup, a boot whose create was cut short waited for the vendor create
 * itself to land, which its provider's create timeout could hold for two
 * minutes or more, so 120 s bounds a follow-up without shortening any boot
 * that would have waited anyway.
 */
const PENDING_CLEANUP_FOLLOW_UP_WAIT_MS = 120_000;

/**
 * One tracked late-create cleanup: its bounded report, its uncapped
 * follow-up, and the final report the same late work leaves behind.
 */
interface LateCreateCleanupEntry {
  report: Promise<ReconcileReport>;
  followUp: Promise<"settled" | "unconfirmed"> | undefined;
  finalReport: Promise<ReconcileReport> | undefined;
}

export interface LateCreateCleanupTracker {
  /** Passed as `spec.trackPendingCleanup`. */
  track: TrackPendingCleanup;
  /**
   * Awaits every collected report, queues a durable kill retry for each
   * delete that failed with a known sandbox reference, then awaits each
   * follow-up so the action cannot finish before the late delete runs. It
   * never throws, so it cannot replace the boot result.
   */
  settle: () => Promise<void>;
}

/**
 * Collects the late-create cleanup reports the Provider adapters register
 * through `spec.trackPendingCleanup` while a hosted Run or Session boots.
 *
 * A report is incomplete when a delete failed; its delete-phase failure
 * target is the sandbox's `nativeId` for every Provider that reports
 * cleanups (their `describe` returns it), which is exactly what
 * `killSandbox` expects, so each one queues `internalEnqueueKillRetry` for
 * the durable killRetrier. BYOK credentials never queue retries, and a
 * failed enqueue is swallowed: the sandbox TTL still caps the spend.
 *
 * A delete that fails after the report budget reaches this tracker through
 * the registration's `finalReport`, which the follow-up await precedes, so
 * the action stays open until the late work settles and the retry is
 * queued from the report that names the sandbox.
 */
export function createLateCreateCleanupTracker(options: {
  providerId: ProviderId;
  /** BYOK credentials never queue kill retries. */
  byokOnly: boolean;
  /** Enqueues the durable retry for one sandbox reference. */
  enqueueKillRetry: (sandboxRef: string) => Promise<unknown>;
}): LateCreateCleanupTracker {
  const entries: LateCreateCleanupEntry[] = [];
  /** One queueing per sandbox reference, even across several reports. */
  const queuedRefs = new Set<string>();

  const queueRetryForReport = async (report: ReconcileReport) => {
    if (options.byokOnly) return;
    // A settled report means a later delete attempt already succeeded.
    if (report.status !== "incomplete") return;
    for (const failure of report.failures) {
      if (failure.phase !== "delete" || failure.target === undefined) {
        continue;
      }
      if (queuedRefs.has(failure.target)) continue;
      try {
        await options.enqueueKillRetry(failure.target);
        // Marked only once the enqueue succeeded, so a later report that
        // names the same sandbox can try again.
        queuedRefs.add(failure.target);
      } catch {
        // A failed enqueue must not replace the boot result.
      }
    }
  };

  return {
    track: (
      cleanup: Promise<ReconcileReport>,
      meta?: PendingCleanupMetadata,
    ) => {
      entries.push({
        report: Promise.resolve(cleanup),
        followUp: meta?.followUp,
        finalReport: meta?.finalReport,
      });
    },
    settle: async () => {
      // A plain index loop, so a registration that lands while an earlier
      // follow-up is awaited (the after-budget final report) is still seen.
      for (let i = 0; i < entries.length; i += 1) {
        const entry = entries[i];
        let report: ReconcileReport | undefined;
        try {
          report = await entry.report;
        } catch {
          // A tracked report never rejects; a hook failure must not
          // replace the boot result.
        }
        // Queueing from the bounded report, before the follow-up waits for
        // the late delete, is deliberate: a retry that deletes a sandbox
        // someone else already removed counts as done, and an early queue
        // survives an action that dies while the follow-up is pending.
        if (report) await queueRetryForReport(report);
        if (!entry.followUp) continue;
        // The follow-up is uncapped, so the wait is bounded here: a vendor
        // call that never settles cannot wedge the action. A follow-up that
        // settles within the bound is followed by its final report, which
        // settles in the same turn and carries the delete failure a retry
        // needs.
        const followUpSettled = await new Promise<boolean>((resolve) => {
          const timer = setTimeout(
            () => resolve(false),
            PENDING_CLEANUP_FOLLOW_UP_WAIT_MS,
          );
          entry.followUp!.then(
            () => {
              clearTimeout(timer);
              resolve(true);
            },
            () => {
              clearTimeout(timer);
              resolve(true);
            },
          );
        });
        if (!followUpSettled || !entry.finalReport) continue;
        let finalReport: ReconcileReport | undefined;
        try {
          finalReport = await entry.finalReport;
        } catch {
          // A tracked final report never rejects; a hook failure must not
          // replace the boot result.
        }
        if (finalReport) await queueRetryForReport(finalReport);
      }
    },
  };
}
