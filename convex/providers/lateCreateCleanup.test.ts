import { describe, expect, it, vi } from "vitest";
import type { ReconcileReport } from "./adapter";
import { createLateCreateCleanupTracker } from "./lateCreateCleanup";

/** A report whose delete failed, whether or not a later attempt succeeded. */
function deleteFailureReport(
  status: "settled" | "incomplete",
  target: string,
): ReconcileReport {
  return {
    status,
    ...(status === "incomplete" ? { reason: "failed" as const } : {}),
    found: 1,
    deleted: status === "settled" ? 1 : 0,
    foreign: 0,
    lookupAttempts: 0,
    failures: [
      {
        phase: "delete" as const,
        target,
        error: new Error("vendor 503 during late delete"),
      },
    ],
  };
}

function makeTracker(byokOnly = false) {
  const enqueueKillRetry = vi.fn(async () => {});
  const tracker = createLateCreateCleanupTracker({
    providerId: "instabox",
    byokOnly,
    enqueueKillRetry,
  });
  return { tracker, enqueueKillRetry };
}

describe("Late-create cleanup tracker queueing", () => {
  it("queues nothing for a settled report whose earlier delete failed", async () => {
    const { tracker, enqueueKillRetry } = makeTracker();
    tracker.track(Promise.resolve(deleteFailureReport("settled", "ref-1")));
    await tracker.settle();
    expect(enqueueKillRetry).not.toHaveBeenCalled();
  });

  it("queues each reference once across reports", async () => {
    const { tracker, enqueueKillRetry } = makeTracker();
    tracker.track(Promise.resolve(deleteFailureReport("incomplete", "ref-1")));
    tracker.track(Promise.resolve(deleteFailureReport("incomplete", "ref-1")));
    await tracker.settle();
    expect(enqueueKillRetry).toHaveBeenCalledTimes(1);
    expect(enqueueKillRetry).toHaveBeenCalledWith("ref-1");
  });

  it("queues distinct references once each", async () => {
    const { tracker, enqueueKillRetry } = makeTracker();
    tracker.track(Promise.resolve(deleteFailureReport("incomplete", "ref-a")));
    tracker.track(Promise.resolve(deleteFailureReport("incomplete", "ref-b")));
    await tracker.settle();
    expect(enqueueKillRetry).toHaveBeenCalledTimes(2);
    expect(enqueueKillRetry).toHaveBeenCalledWith("ref-a");
    expect(enqueueKillRetry).toHaveBeenCalledWith("ref-b");
  });

  it("queues nothing for BYOK credentials", async () => {
    const { tracker, enqueueKillRetry } = makeTracker(true);
    tracker.track(Promise.resolve(deleteFailureReport("incomplete", "ref-1")));
    await tracker.settle();
    expect(enqueueKillRetry).not.toHaveBeenCalled();
  });
});
