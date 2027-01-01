import {
  type PendingCleanupMetadata,
  type ProviderId,
  type ReconcileReport,
  type TrackPendingCleanup,
} from "@kubik-dev/sdk/providers/adapter";

/**
 * The same 30-second teardown budget the SDK's waitForPendingCleanups uses
 * (its DEFAULT_PENDING_CLEANUP_WAIT_MS); kept local because the
 * reconciliation module is not a public SDK subpath.
 */
const PENDING_CLEANUP_FOLLOW_UP_WAIT_MS = 30_000;

/** One tracked late-create cleanup: its bounded report and uncapped follow-up. */
interface LateCreateCleanupEntry {
  report: Promise<ReconcileReport>;
  followUp: Promise<"settled" | "unconfirmed"> | undefined;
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
 * A delete that fails after the report budget reaches this tracker as a
 * second registration (the SDK helper re-registers the final report), and
 * is queued the same way because the follow-up await keeps the action open
 * until the late work settles.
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
      queuedRefs.add(failure.target);
      try {
        await options.enqueueKillRetry(failure.target);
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
        if (report) await queueRetryForReport(report);
        if (!entry.followUp) continue;
        // The follow-up is uncapped; the same teardown budget the SDK's
        // waitForPendingCleanups uses bounds it here so a vendor call that
        // never settles cannot wedge the action.
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, PENDING_CLEANUP_FOLLOW_UP_WAIT_MS);
          entry.followUp!.then(
            () => {
              clearTimeout(timer);
              resolve();
            },
            () => {
              clearTimeout(timer);
              resolve();
            },
          );
        });
      }
    },
  };
}
