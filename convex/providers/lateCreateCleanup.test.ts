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

/** The budget report a delete that fails after the budget leaves behind. */
function budgetReport(): ReconcileReport {
  return {
    status: "incomplete",
    reason: "budget",
    found: 0,
    deleted: 0,
    foreign: 0,
    lookupAttempts: 2,
    failures: [{ phase: "late", error: new Error("budget stopped") }],
  };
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

  it("queues a kill retry from the final report a delete fails after the budget", async () => {
    const { tracker, enqueueKillRetry } = makeTracker();
    const followUp = Promise.resolve("unconfirmed" as const);
    tracker.track(Promise.resolve(budgetReport()), {
      provider: "daytona",
      target: "kubik-create=tag-1",
      followUp,
      finalReport: Promise.resolve(
        deleteFailureReport("incomplete", "sbx-late-1"),
      ),
    });
    await tracker.settle();
    expect(enqueueKillRetry).toHaveBeenCalledTimes(1);
    expect(enqueueKillRetry).toHaveBeenCalledWith("sbx-late-1");
  });

  it("queues nothing from a final report that settled", async () => {
    const { tracker, enqueueKillRetry } = makeTracker();
    tracker.track(Promise.resolve(budgetReport()), {
      provider: "daytona",
      target: "kubik-create=tag-1",
      followUp: Promise.resolve("settled" as const),
      finalReport: Promise.resolve(
        deleteFailureReport("settled", "sbx-late-1"),
      ),
    });
    await tracker.settle();
    expect(enqueueKillRetry).not.toHaveBeenCalled();
  });

  it("retries a reference whose enqueue failed when a later report names it again", async () => {
    const { tracker, enqueueKillRetry } = makeTracker();
    enqueueKillRetry.mockRejectedValueOnce(new Error("convex write failed"));
    tracker.track(Promise.resolve(deleteFailureReport("incomplete", "ref-x")));
    // Both reports are in place before one settle, so the second enqueue can
    // only come from the later report, never from settle reprocessing the
    // first entry: the first enqueue fails, the second succeeds.
    tracker.track(Promise.resolve(deleteFailureReport("incomplete", "ref-x")));
    await tracker.settle();
    expect(enqueueKillRetry).toHaveBeenCalledTimes(2);
    expect(enqueueKillRetry).toHaveBeenNthCalledWith(1, "ref-x");
    expect(enqueueKillRetry).toHaveBeenNthCalledWith(2, "ref-x");
  });

  it("bounds each follow-up wait at 120 s", async () => {
    vi.useFakeTimers();
    try {
      const { tracker } = makeTracker();
      const followUp = new Promise<"settled" | "unconfirmed">(() => {});
      tracker.track(Promise.resolve(budgetReport()), {
        provider: "daytona",
        target: "kubik-create=tag-1",
        followUp,
      });
      const settle = tracker.settle();
      await vi.advanceTimersByTimeAsync(0);
      vi.advanceTimersByTime(119_999);
      let settled = false;
      void settle.then(() => {
        settled = true;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(settled, "the follow-up wait ended before 120 s").toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(settle).resolves.toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
