import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PendingCleanupMetadata, TrackPendingCleanup } from "./adapter.js";
import {
  createPendingCleanupTracker,
  observeCleanupReport,
  observeLateCreateCleanup,
  reconcileFailedCreate,
  redactReconcileReport,
  type LateCreate,
  type ReconcileReport,
} from "./failedCreateReconciliation.js";

interface Resource {
  id: string;
  owned: boolean;
}

const owned = { id: "owned", owned: true };
const another = { id: "another", owned: true };
const foreign = { id: "foreign", owned: false };
const uncertain = { id: "uncertain", owned: true };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

function scriptedProvider(
  lookups: (() =>
    | Iterable<Resource>
    | AsyncIterable<Resource>
    | Promise<Iterable<Resource> | AsyncIterable<Resource>>)[],
  removals: (() => Promise<void>)[] = [],
) {
  const events: string[] = [];
  const signals: AbortSignal[] = [];
  const options = {
    lookup(signal: AbortSignal) {
      events.push("lookup");
      signals.push(signal);
      return lookups.shift()?.() ?? [];
    },
    owns(resource: Resource) {
      if (resource === uncertain) throw new Error("ownership unavailable");
      return resource.owned;
    },
    async remove(resource: Resource, signal: AbortSignal) {
      events.push(`remove ${resource.id}`);
      signals.push(signal);
      await removals.shift()?.();
    },
    describe: (resource: Resource) => resource.id,
    wait(ms: number) {
      events.push(`wait ${ms}`);
      return new Promise<void>((resolve) => setTimeout(resolve, ms));
    },
  };
  return { options, events, signals };
}

describe("reconcileFailedCreate", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("waits through index lag and stops after the first successful delete pass", async () => {
    const provider = scriptedProvider([() => [], () => [owned]]);
    const recovery = reconcileFailedCreate({
      ...provider.options,
      retry: { attempts: 3, delaysMs: [500, 1_000] },
    });

    await vi.advanceTimersByTimeAsync(499);
    expect(provider.events).toEqual(["lookup", "wait 500"]);
    await vi.advanceTimersByTimeAsync(1);
    await expect(recovery).resolves.toEqual({
      status: "settled",
      found: 1,
      deleted: 1,
      foreign: 0,
      lookupAttempts: 2,
      failures: [],
    });
    expect(provider.events).toEqual([
      "lookup",
      "wait 500",
      "lookup",
      "remove owned",
    ]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("deletes only proven resources in yield order and retries after a failed delete", async () => {
    const firstDelete = deferred<void>();
    const error = new Error("delete unavailable");
    async function* firstPass() {
      yield foreign;
      yield uncertain;
      yield owned;
      provider.events.push("next page");
      yield another;
    }
    const provider = scriptedProvider(
      [firstPass, () => [owned]],
      [() => firstDelete.promise],
    );
    const recovery = reconcileFailedCreate({
      ...provider.options,
      retry: { attempts: 2, delaysMs: [10] },
    });

    await vi.advanceTimersByTimeAsync(20);
    expect(provider.events).toEqual(["lookup", "remove owned"]);
    firstDelete.reject(error);
    await vi.advanceTimersByTimeAsync(10);
    expect(provider.events).toEqual([
      "lookup",
      "remove owned",
      "next page",
      "remove another",
      "wait 10",
      "lookup",
      "remove owned",
    ]);
    await expect(recovery).resolves.toEqual({
      status: "settled",
      found: 2,
      deleted: 2,
      foreign: 2,
      lookupAttempts: 2,
      failures: [{ phase: "delete", target: "owned", error }],
    });
  });

  it("keeps a failed delete unconfirmed when later lookups are empty", async () => {
    const error = new Error("delete failed");
    const provider = scriptedProvider(
      [() => [owned], () => []],
      [() => Promise.reject(error)],
    );
    const recovery = reconcileFailedCreate({
      ...provider.options,
      retry: { attempts: 2 },
    });
    await vi.advanceTimersByTimeAsync(1);
    await expect(recovery).resolves.toMatchObject({
      status: "incomplete",
      found: 1,
      deleted: 0,
      failures: [{ phase: "delete", target: "owned", error }],
    });
  });

  it("closes an abandoned iterator without waiting for its return", async () => {
    const close = vi.fn(() => deferred<IteratorResult<Resource>>().promise);
    const provider = scriptedProvider([
      () => ({
        [Symbol.asyncIterator]: () => ({
          next: () => deferred<IteratorResult<Resource>>().promise,
          return: close,
        }),
      }),
    ]);
    const recovery = reconcileFailedCreate({
      ...provider.options,
      budgetMs: 10,
    });
    await vi.advanceTimersByTimeAsync(10);
    await expect(recovery).resolves.toMatchObject({ reason: "budget" });
    expect(close).toHaveBeenCalledOnce();
  });

  it("counts a fulfilled delete even when its result is processed after the deadline", async () => {
    const provider = scriptedProvider([]);
    const recovery = reconcileFailedCreate({
      ...provider.options,
      lateCreate: Promise.resolve({ kind: "owned", resource: owned }),
      budgetMs: 10,
      remove: async () => {
        vi.spyOn(performance, "now").mockReturnValueOnce(Infinity);
      },
    });
    await expect(recovery).resolves.toMatchObject({ deleted: 1, failures: [] });
  });

  it("reports an abort during ownership inspection as a late handle delete failure", async () => {
    const controller = new AbortController();
    const provider = scriptedProvider([]);
    await expect(
      reconcileFailedCreate({
        ...provider.options,
        signal: controller.signal,
        lateCreate: Promise.resolve({ kind: "owned", resource: owned }),
        owns: () => {
          controller.abort();
          return true;
        },
      }),
    ).resolves.toMatchObject({
      status: "incomplete",
      lookupAttempts: 0,
      failures: [{ phase: "delete" }],
    });
  });

  it.each(["lookup", "page", "delete", "wait"] as const)(
    "returns at the shared deadline when a %s hangs and swallows its late rejection",
    async (stage) => {
      const lookup = deferred<Iterable<Resource>>();
      const page = deferred<IteratorResult<Resource>>();
      const deletion = deferred<void>();
      const wait = deferred<void>();
      const provider = scriptedProvider(
        [
          () => {
            if (stage === "lookup") return lookup.promise;
            if (stage === "page") {
              return {
                [Symbol.asyncIterator]: () => ({ next: () => page.promise }),
              };
            }
            return stage === "delete" ? [owned] : [];
          },
        ],
        [() => deletion.promise],
      );
      const recovery = reconcileFailedCreate({
        ...provider.options,
        budgetMs: 100,
        retry: { attempts: 2, delaysMs: [50] },
        wait: () => wait.promise,
      });
      await vi.advanceTimersByTimeAsync(100);
      await expect(recovery).resolves.toMatchObject({
        status: "incomplete",
        reason: "budget",
        lookupAttempts: 1,
        deleted: 0,
        failures: [
          {
            phase:
              stage === "delete"
                ? "delete"
                : stage === "wait"
                  ? "late"
                  : "lookup",
          },
        ],
      });
      expect(
        provider.signals.every(
          (signal) => signal === provider.signals[0] && signal.aborted,
        ),
      ).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
      const lateError = new Error("rejected after recovery returned");
      if (stage === "lookup") lookup.reject(lateError);
      if (stage === "page") page.reject(lateError);
      if (stage === "delete") deletion.reject(lateError);
      if (stage === "wait") wait.reject(lateError);
      await vi.advanceTimersByTimeAsync(0);
      expect(provider.events).toEqual(
        stage === "delete" ? ["lookup", "remove owned"] : ["lookup"],
      );
    },
  );

  it.each(["owned", "not-owned", "failed", "rejected"] as const)(
    "handles a late create that reports %s",
    async (kind) => {
      const late = deferred<LateCreate<Resource>>();
      const provider = scriptedProvider([() => [another]]);
      const recovery = reconcileFailedCreate({
        ...provider.options,
        lateCreate: late.promise,
      });
      await vi.advanceTimersByTimeAsync(10);
      expect(provider.events).toEqual([]);

      const error = new Error("late create rejected");
      if (kind === "rejected") late.reject(error);
      else if (kind === "owned") late.resolve({ kind, resource: owned });
      else late.resolve({ kind });

      const direct = kind === "owned";
      const conflict = kind === "not-owned";
      await expect(recovery).resolves.toMatchObject({
        status: "settled",
        lookupAttempts: direct || conflict ? 0 : 1,
        deleted: conflict ? 0 : 1,
        failures: kind === "rejected" ? [{ phase: "late", error }] : [],
      });
      expect(provider.events).toEqual(
        direct
          ? ["remove owned"]
          : conflict
            ? []
            : ["lookup", "remove another"],
      );
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it.each(["budget", "aborted"] as const)(
    "skips lookup when %s stops the late-create wait",
    async (reason) => {
      const late = deferred<LateCreate<Resource>>();
      const provider = scriptedProvider([() => [owned]]);
      const external = new AbortController();
      const recovery = reconcileFailedCreate({
        ...provider.options,
        lateCreate: late.promise,
        signal: external.signal,
      });
      await vi.advanceTimersByTimeAsync(59_999);
      expect(provider.events).toEqual([]);
      if (reason === "aborted") external.abort();
      await vi.advanceTimersByTimeAsync(reason === "budget" ? 1 : 0);
      await expect(recovery).resolves.toMatchObject({
        status: "incomplete",
        reason,
        lookupAttempts: 0,
        failures: [{ phase: "late" }],
      });
      late.resolve({ kind: "owned", resource: owned });
      await vi.advanceTimersByTimeAsync(0);
      expect(provider.events).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    },
  );

  it("retries a synchronous lookup throw and settles when the final lookup is empty", async () => {
    const error = new Error("lookup threw");
    const provider = scriptedProvider([
      () => {
        throw error;
      },
      () => [],
    ]);
    const recovery = reconcileFailedCreate({
      ...provider.options,
      retry: { attempts: 2, delaysMs: [5] },
    });
    await vi.advanceTimersByTimeAsync(5);
    await expect(recovery).resolves.toMatchObject({
      status: "settled",
      lookupAttempts: 2,
      found: 0,
      failures: [{ phase: "lookup", error }],
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports a synchronous delete throw after the last pass", async () => {
    const error = new Error("remove threw");
    const provider = scriptedProvider([() => [owned]]);
    await expect(
      reconcileFailedCreate({
        ...provider.options,
        remove() {
          throw error;
        },
      }),
    ).resolves.toMatchObject({
      status: "incomplete",
      reason: "failed",
      found: 1,
      deleted: 0,
      lookupAttempts: 1,
      failures: [{ phase: "delete", target: "owned", error }],
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("uses only the remaining budget when a lookup delays a hanging delete", async () => {
    const listing = deferred<Iterable<Resource>>();
    const deletion = deferred<void>();
    const provider = scriptedProvider(
      [() => listing.promise],
      [() => deletion.promise],
    );
    const recovery = reconcileFailedCreate({
      ...provider.options,
      budgetMs: 100,
    });
    await vi.advanceTimersByTimeAsync(90);
    listing.resolve([owned]);
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.events).toEqual(["lookup", "remove owned"]);
    expect(provider.signals[1]).toBe(provider.signals[0]);
    await vi.advanceTimersByTimeAsync(10);
    await expect(recovery).resolves.toMatchObject({
      status: "incomplete",
      reason: "budget",
      failures: [{ phase: "delete", target: "owned" }],
    });
    expect(provider.signals[1].aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clears its retry delay on external abort and never starts another lookup", async () => {
    const provider = scriptedProvider([() => [], () => [owned]]);
    const external = new AbortController();
    const recovery = reconcileFailedCreate({
      ...provider.options,
      signal: external.signal,
      retry: { attempts: 2, delaysMs: [1_000] },
      wait: undefined,
    });
    await vi.advanceTimersByTimeAsync(20);
    expect(provider.events).toEqual(["lookup"]);
    external.abort();
    await expect(recovery).resolves.toMatchObject({
      status: "incomplete",
      reason: "aborted",
      lookupAttempts: 1,
    });
    expect(provider.signals[0].aborted).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(provider.events).toEqual(["lookup"]);
  });

  it("skips every Provider callback after a pre-abort and observes a rejected late create", async () => {
    const provider = scriptedProvider([() => [owned]]);
    const external = new AbortController();
    const late = deferred<LateCreate<Resource>>();
    external.abort();
    await expect(
      reconcileFailedCreate({
        ...provider.options,
        signal: external.signal,
        lateCreate: late.promise,
      }),
    ).resolves.toMatchObject({
      status: "incomplete",
      reason: "aborted",
      lookupAttempts: 0,
    });
    late.reject(new Error("create rejected after pre-abort"));
    await vi.advanceTimersByTimeAsync(0);
    expect(provider.events).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("createPendingCleanupTracker", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const settledReport: ReconcileReport = {
    status: "settled",
    found: 1,
    deleted: 1,
    foreign: 0,
    lookupAttempts: 1,
    failures: [],
  };

  it("logs settled cleanup details only when SDK debug output is enabled", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const tracker = createPendingCleanupTracker();
    try {
      vi.stubEnv("NODE_DEBUG", "");
      tracker.track(Promise.resolve(settledReport));
      await vi.advanceTimersByTimeAsync(0);
      expect(warn).not.toHaveBeenCalled();

      vi.stubEnv("NODE_DEBUG", "kubik");
      const secret = "synthetic-debug-marker";
      tracker.track(
        Promise.resolve({
          ...settledReport,
          failures: [{ phase: "lookup", error: new Error(secret) }],
        }),
        [secret],
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(warn).toHaveBeenCalledOnce();
      expect(warn.mock.calls[0][0]).toContain('"status":"settled"');
      expect(warn.mock.calls[0][0]).toContain("[REDACTED]");
      expect(warn.mock.calls[0][0]).not.toContain(secret);
    } finally {
      vi.unstubAllEnvs();
      warn.mockRestore();
    }
  });

  it("awaits settled cleanups and counts none as unconfirmed", async () => {
    const tracker = createPendingCleanupTracker();
    const cleanup = deferred<ReconcileReport>();
    tracker.track(cleanup.promise);

    let drained = false;
    const drain = tracker.drain({ timeoutMs: 5_000 }).then((res) => {
      drained = true;
      return res;
    });

    await vi.advanceTimersByTimeAsync(500);
    expect(drained).toBe(false);

    cleanup.resolve(settledReport);
    await expect(drain).resolves.toEqual({
      unconfirmed: 0,
      reports: [],
      pendingCleanups: [],
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops waiting at the bound and counts still-running cleanups as unconfirmed", async () => {
    const tracker = createPendingCleanupTracker();
    const hanging = deferred<ReconcileReport>();
    tracker.track(hanging.promise, undefined, {
      provider: "archil",
      target: "kubik-run-hang-1",
    });

    let drained = false;
    const drain = tracker.drain({ timeoutMs: 1_000 }).then((res) => {
      drained = true;
      return res;
    });

    await vi.advanceTimersByTimeAsync(999);
    expect(drained).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(drained).toBe(true);
    await expect(drain).resolves.toEqual({
      unconfirmed: 1,
      reports: [],
      pendingCleanups: [
        { provider: "archil", target: "kubik-run-hang-1", status: "pending" },
      ],
    });
    expect(vi.getTimerCount()).toBe(0);

    hanging.resolve(settledReport);
    await vi.advanceTimersByTimeAsync(0);
    await expect(tracker.drain({ timeoutMs: 1_000 })).resolves.toEqual({
      unconfirmed: 0,
      reports: [],
      pendingCleanups: [],
    });
  });

  it("counts incomplete and rejected cleanups with redacted reports and drains them once", async () => {
    const tracker = createPendingCleanupTracker();
    const secret = "key-supersecret0123456789abcdef"; // secret-scan:allow
    tracker.track(
      Promise.resolve({
        status: "incomplete",
        reason: "budget",
        found: 1,
        deleted: 0,
        foreign: 0,
        lookupAttempts: 1,
        failures: [
          {
            phase: "delete",
            target: `sb_${secret}`,
            error: new Error(`delete failed with ${secret}`),
          },
        ],
      }),
      [secret],
      { provider: "archil", target: `kubik-${secret}` },
    );
    tracker.track(Promise.reject(new Error(`boom ${secret}`)), [secret], {
      provider: "daytona",
      target: `https://example.com/?token=${secret}`,
    });
    await vi.advanceTimersByTimeAsync(0);

    const drained = await tracker.drain({
      timeoutMs: 1_000,
    });
    expect(drained.unconfirmed).toBe(2);
    expect(drained.reports).toHaveLength(2);
    expect(drained.pendingCleanups).toHaveLength(2);
    const serialized = JSON.stringify(drained.reports);
    expect(serialized).not.toContain(secret);
    expect(serialized).toContain("[REDACTED]");
    const serializedPending = JSON.stringify(drained.pendingCleanups);
    expect(serializedPending).not.toContain(secret);
    expect(serializedPending).toContain("[REDACTED]");
    expect(drained.pendingCleanups[0]).toMatchObject({
      provider: "archil",
      status: "incomplete",
    });
    expect(drained.pendingCleanups[1]).toMatchObject({
      provider: "daytona",
      status: "incomplete",
    });

    await expect(tracker.drain({ timeoutMs: 1_000 })).resolves.toEqual({
      unconfirmed: 0,
      reports: [],
      pendingCleanups: [],
    });
  });

  it("keeps state isolated per tracker and stops waiting on abort", async () => {
    const a = createPendingCleanupTracker();
    const b = createPendingCleanupTracker();
    const hanging = deferred<ReconcileReport>();
    a.track(hanging.promise, undefined, {
      provider: "archil",
      target: "kubik-abort-1",
    });

    await expect(b.drain({ timeoutMs: 1_000 })).resolves.toEqual({
      unconfirmed: 0,
      reports: [],
      pendingCleanups: [],
    });

    const controller = new AbortController();
    const drainA = a.drain({ timeoutMs: 30_000, signal: controller.signal });
    controller.abort();
    await expect(drainA).resolves.toEqual({
      unconfirmed: 1,
      reports: [],
      pendingCleanups: [
        { provider: "archil", target: "kubik-abort-1", status: "pending" },
      ],
    });
    expect(vi.getTimerCount()).toBe(0);

    hanging.resolve(settledReport);
    await vi.advanceTimersByTimeAsync(0);
  });

  it("keeps a cleanup pending past the bounded report while an uncapped followUp runs", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const tracker = createPendingCleanupTracker();
      const report = deferred<ReconcileReport>();
      const followUp = deferred<"settled" | "unconfirmed">();
      tracker.track(report.promise, undefined, {
        provider: "archil",
        target: "kubik-late-follow",
        followUp: followUp.promise,
      });

      // Bounded 60 s reconcile report hits budget while late delete is still running.
      report.resolve({
        status: "incomplete",
        reason: "budget",
        found: 0,
        deleted: 0,
        foreign: 0,
        lookupAttempts: 0,
        failures: [{ phase: "late", error: new Error("budget") }],
      });
      await vi.advanceTimersByTimeAsync(0);

      let settled = false;
      const wait = tracker.drain({ timeoutMs: 120_000 }).then((res) => {
        settled = true;
        return res;
      });
      await vi.advanceTimersByTimeAsync(10_000);
      expect(settled).toBe(false);

      followUp.resolve("settled");
      await expect(wait).resolves.toEqual({
        unconfirmed: 0,
        reports: [],
        pendingCleanups: [],
      });
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it("redacts Error messages and targets in redactReconcileReport", () => {
    const secret = "tok_custom_secret_value_1234";
    const redacted = redactReconcileReport(
      {
        status: "incomplete",
        reason: "failed",
        found: 1,
        deleted: 0,
        foreign: 0,
        lookupAttempts: 1,
        failures: [
          {
            phase: "lookup",
            target: `https://example.com/?token=${secret}`,
            error: new Error(`Authorization: Bearer ${secret}`),
          },
        ],
      },
      [secret],
    );
    expect(JSON.stringify(redacted)).not.toContain(secret);
    expect(redacted.failures[0].error).toContain("[REDACTED]");
    expect(redacted.failures[0].target).toContain("[REDACTED]");
  });

  it("never double-counts an entry across microtask hops when settling incomplete", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const incompleteReport: ReconcileReport = {
      status: "incomplete",
      reason: "failed",
      found: 1,
      deleted: 0,
      foreign: 0,
      lookupAttempts: 1,
      failures: [
        { phase: "delete", target: "sbx-race", error: new Error("500") },
      ],
    };
    try {
      for (const hops of [0, 1, 2, 3, 4]) {
        const tracker = createPendingCleanupTracker();
        const cleanup = deferred<ReconcileReport>();
        tracker.track(cleanup.promise, undefined, {
          provider: "archil",
          target: "kubik-race",
        });

        cleanup.resolve(incompleteReport);
        for (let i = 0; i < hops; i += 1) {
          await Promise.resolve();
        }

        const drained = await tracker.drain({ timeoutMs: 0 });
        expect(drained.unconfirmed).toBe(1);
        expect(drained.pendingCleanups).toHaveLength(1);
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("swallows early followUp rejections in observeCleanupReport and track without unhandled rejections", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      // 1. observeCleanupReport with undefined track and throwing track
      const earlyFailA = Promise.reject(new Error("early followUp fail A"));
      observeCleanupReport(
        Promise.resolve(settledReport),
        undefined,
        undefined,
        {
          provider: "archil",
          target: "kubik-early-a",
          followUp: earlyFailA,
        },
      );

      const earlyFailB = Promise.reject(new Error("early followUp fail B"));
      observeCleanupReport(
        Promise.resolve(settledReport),
        () => {
          throw new Error("track exploded");
        },
        undefined,
        {
          provider: "archil",
          target: "kubik-early-b",
          followUp: earlyFailB,
        },
      );

      // 2. tracker.track with followUp rejecting while cleanup is still pending
      const tracker = createPendingCleanupTracker();
      const cleanup = deferred<ReconcileReport>();
      const earlyFailC = Promise.reject(new Error("early followUp fail C"));
      tracker.track(cleanup.promise, undefined, {
        provider: "archil",
        target: "kubik-early-c",
        followUp: earlyFailC,
      });

      await vi.advanceTimersByTimeAsync(10);
      expect(unhandled).toEqual([]);

      cleanup.resolve({
        status: "incomplete",
        reason: "budget",
        found: 0,
        deleted: 0,
        foreign: 0,
        lookupAttempts: 0,
        failures: [{ phase: "late", error: new Error("budget") }],
      });
      await vi.advanceTimersByTimeAsync(0);
      const drained = await tracker.drain({ timeoutMs: 0 });
      expect(drained.unconfirmed).toBe(1);
      expect(drained.pendingCleanups).toEqual([
        { provider: "archil", target: "kubik-early-c", status: "incomplete" },
      ]);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      warn.mockRestore();
    }
  });

  it("hands trackers a redacted final report and observes its rejection", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const apiKey = "opaque-probe-value-6f4wm9zt-final";
      let captured: PendingCleanupMetadata | undefined;
      observeCleanupReport(
        Promise.resolve(settledReport),
        (_cleanup, meta) => {
          captured = meta;
        },
        [apiKey],
        {
          provider: "archil",
          target: "kubik-final",
          followUp: Promise.resolve("unconfirmed"),
          finalReport: Promise.resolve({
            status: "incomplete",
            reason: "failed",
            found: 1,
            deleted: 0,
            foreign: 0,
            lookupAttempts: 0,
            failures: [
              {
                phase: "delete",
                target: "sb_kubik-final",
                error: new Error(`delete failed for ${apiKey}`),
              },
            ],
          } satisfies ReconcileReport),
        },
      );
      expect(captured).toBeDefined();
      const finalReport = await captured!.finalReport!;
      const failure = finalReport.failures[0];
      const errorText =
        failure.error instanceof Error
          ? failure.error.message
          : String(failure.error);
      expect(errorText).toContain("delete failed");
      expect(errorText, "the delete error leaked the secret").not.toContain(
        apiKey,
      );
      expect(failure.target, "the target must survive redaction").toBe(
        "sb_kubik-final",
      );

      // A final report that rejects never becomes an unhandled rejection,
      // whether the tracker consumes it or not.
      const trackers: Array<TrackPendingCleanup | undefined> = [
        (_cleanup, _meta) => {},
        undefined,
      ];
      for (const track of trackers) {
        observeCleanupReport(Promise.resolve(settledReport), track, undefined, {
          provider: "archil",
          target: "kubik-rejecting",
          followUp: Promise.resolve("unconfirmed"),
          finalReport: Promise.reject(new Error("final report failed")),
        });
      }
      await vi.advanceTimersByTimeAsync(10);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
      warn.mockRestore();
    }
  });

  it("treats timeoutMs: Infinity as unbounded (clamped) rather than falling back to defaultWaitMs", async () => {
    const tracker = createPendingCleanupTracker({ waitMs: 1_000 });
    const hanging = deferred<ReconcileReport>();
    tracker.track(hanging.promise, undefined, {
      provider: "archil",
      target: "kubik-inf",
    });

    let settled = false;
    const wait = tracker.drain({ timeoutMs: Infinity }).then((res) => {
      settled = true;
      return res;
    });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(settled).toBe(false);

    hanging.resolve(settledReport);
    await expect(wait).resolves.toEqual({
      unconfirmed: 0,
      reports: [],
      pendingCleanups: [],
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("surfaces failureTarget alongside meta.target when they differ", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const tracker = createPendingCleanupTracker();
      tracker.track(
        Promise.resolve({
          status: "incomplete",
          reason: "failed",
          found: 1,
          deleted: 0,
          foreign: 0,
          lookupAttempts: 1,
          failures: [
            { phase: "delete", target: "sbx-999", error: new Error("500") },
          ],
        }),
        undefined,
        { provider: "daytona", target: "kubik-create=tag-1" },
      );
      tracker.track(
        Promise.resolve({
          status: "incomplete",
          reason: "failed",
          found: 1,
          deleted: 0,
          foreign: 0,
          lookupAttempts: 1,
          failures: [
            { phase: "delete", target: "kubik-same", error: new Error("500") },
          ],
        }),
        undefined,
        { provider: "archil", target: "kubik-same" },
      );
      await vi.advanceTimersByTimeAsync(0);

      const drained = await tracker.drain({ timeoutMs: 0 });
      expect(drained.pendingCleanups).toEqual([
        {
          provider: "daytona",
          target: "sbx-999 (kubik-create=tag-1)",
          status: "incomplete",
        },
        {
          provider: "archil",
          target: "kubik-same",
          status: "incomplete",
        },
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it("holds the 60 s incomplete warn while a waiter is active and suppresses it if followUp settles", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NODE_DEBUG", "");
    try {
      const tracker = createPendingCleanupTracker();
      const report = deferred<ReconcileReport>();
      const followUp = deferred<"settled" | "unconfirmed">();
      tracker.track(report.promise, undefined, {
        provider: "archil",
        target: "kubik-hold-settle",
        followUp: followUp.promise,
      });

      const wait = tracker.drain({ timeoutMs: 120_000 });
      report.resolve({
        status: "incomplete",
        reason: "budget",
        found: 0,
        deleted: 0,
        foreign: 0,
        lookupAttempts: 0,
        failures: [{ phase: "late", error: new Error("budget") }],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(warn).not.toHaveBeenCalled();

      followUp.resolve("settled");
      await expect(wait).resolves.toEqual({
        unconfirmed: 0,
        reports: [],
        pendingCleanups: [],
      });
      expect(warn).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllEnvs();
      warn.mockRestore();
    }
  });

  it("logs immediately at 60 s when NODE_DEBUG=kubik is set or no waiter is active, and debug-logs settled followUp", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      // 1. No waiter active: logs immediately at 60 s.
      vi.stubEnv("NODE_DEBUG", "");
      const noWaiterTracker = createPendingCleanupTracker();
      const reportA = deferred<ReconcileReport>();
      const followUpA = deferred<"settled" | "unconfirmed">();
      noWaiterTracker.track(reportA.promise, undefined, {
        provider: "archil",
        target: "kubik-no-waiter",
        followUp: followUpA.promise,
      });
      reportA.resolve({
        status: "incomplete",
        reason: "budget",
        found: 0,
        deleted: 0,
        foreign: 0,
        lookupAttempts: 0,
        failures: [{ phase: "late", error: new Error("budget") }],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('"status":"incomplete"');
      followUpA.resolve("settled");
      await vi.advanceTimersByTimeAsync(0);
      expect(warn).toHaveBeenCalledTimes(1);

      // 2. Active waiter with NODE_DEBUG=kubik: logs at 60 s and debug-logs settled followUp.
      warn.mockClear();
      vi.stubEnv("NODE_DEBUG", "kubik");
      const debugTracker = createPendingCleanupTracker();
      const reportB = deferred<ReconcileReport>();
      const followUpB = deferred<"settled" | "unconfirmed">();
      debugTracker.track(reportB.promise, undefined, {
        provider: "archil",
        target: "kubik-debug-waiter",
        followUp: followUpB.promise,
      });
      const waitB = debugTracker.drain({ timeoutMs: 120_000 });
      reportB.resolve({
        status: "incomplete",
        reason: "budget",
        found: 0,
        deleted: 0,
        foreign: 0,
        lookupAttempts: 0,
        failures: [{ phase: "late", error: new Error("budget") }],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain('"status":"incomplete"');

      followUpB.resolve("settled");
      await expect(waitB).resolves.toEqual({
        unconfirmed: 0,
        reports: [],
        pendingCleanups: [],
      });
      expect(warn).toHaveBeenCalledTimes(2);
      expect(warn.mock.calls[1][0]).toContain('"status":"settled"');
    } finally {
      vi.unstubAllEnvs();
      warn.mockRestore();
    }
  });

  it("flushes the held redacted report once when followUp ends unconfirmed or rejects", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NODE_DEBUG", "");
    try {
      for (const mode of ["unconfirmed", "reject"] as const) {
        warn.mockClear();
        const secret = "key-heldsecret0123456789abcdef"; // secret-scan:allow
        const tracker = createPendingCleanupTracker();
        const report = deferred<ReconcileReport>();
        const followUp = deferred<"settled" | "unconfirmed">();
        tracker.track(report.promise, [secret], {
          provider: "archil",
          target: "kubik-hold-fail",
          followUp: followUp.promise,
        });

        const wait = tracker.drain({ timeoutMs: 120_000 });
        report.resolve({
          status: "incomplete",
          reason: "budget",
          found: 0,
          deleted: 0,
          foreign: 0,
          lookupAttempts: 0,
          failures: [{ phase: "late", error: new Error(`budget ${secret}`) }],
        });
        await vi.advanceTimersByTimeAsync(0);
        expect(warn).not.toHaveBeenCalled();

        if (mode === "unconfirmed") {
          followUp.resolve("unconfirmed");
        } else {
          followUp.reject(new Error("followUp failed"));
        }
        const drained = await wait;
        expect(drained.unconfirmed).toBe(1);
        expect(warn).toHaveBeenCalledTimes(1);
        const logged = String(warn.mock.calls[0][0]);
        expect(logged).toContain('"status":"incomplete"');
        expect(logged).not.toContain(secret);
        expect(logged).toContain("[REDACTED]");
      }
    } finally {
      vi.unstubAllEnvs();
      warn.mockRestore();
    }
  });

  it("flushes the held redacted report only when the last active waiter leaves", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NODE_DEBUG", "");
    try {
      const tracker = createPendingCleanupTracker();
      const report = deferred<ReconcileReport>();
      const followUp = deferred<"settled" | "unconfirmed">();
      tracker.track(report.promise, undefined, {
        provider: "archil",
        target: "kubik-hold-leave",
        followUp: followUp.promise,
      });

      const ac1 = new AbortController();
      const ac2 = new AbortController();
      const wait1 = tracker.drain({ timeoutMs: 120_000, signal: ac1.signal });
      const wait2 = tracker.drain({ timeoutMs: 120_000, signal: ac2.signal });

      report.resolve({
        status: "incomplete",
        reason: "budget",
        found: 0,
        deleted: 0,
        foreign: 0,
        lookupAttempts: 0,
        failures: [{ phase: "late", error: new Error("budget") }],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(warn).not.toHaveBeenCalled();

      // First waiter leaves; second is still waiting -> still held.
      ac1.abort();
      await wait1;
      expect(warn).not.toHaveBeenCalled();

      // Last waiter leaves -> flushes once.
      ac2.abort();
      await wait2;
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('"status":"incomplete"');

      // Settling followUp later must not log a duplicate report.
      followUp.resolve("unconfirmed");
      await vi.advanceTimersByTimeAsync(0);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
      warn.mockRestore();
    }
  });

  it("logs the final report after the at-once budget notice when no waiter held it", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NODE_DEBUG", "");
    try {
      const secret = "synthetic-final-report-marker";
      const tracker = createPendingCleanupTracker();
      const report = deferred<ReconcileReport>();
      const followUp = deferred<"settled" | "unconfirmed">();
      const finalReport = deferred<ReconcileReport>();
      tracker.track(report.promise, [secret], {
        provider: "archil",
        target: "kubik-no-waiter-final",
        followUp: followUp.promise,
        finalReport: finalReport.promise,
      });
      report.resolve({
        status: "incomplete",
        reason: "budget",
        found: 0,
        deleted: 0,
        foreign: 0,
        lookupAttempts: 0,
        failures: [{ phase: "late", error: new Error("budget") }],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(String(warn.mock.calls[0][0])).toContain('"reason":"budget"');

      finalReport.resolve({
        status: "incomplete",
        reason: "failed",
        found: 1,
        deleted: 0,
        foreign: 0,
        lookupAttempts: 1,
        failures: [
          {
            phase: "delete",
            target: "sb_kubik-final",
            error: new Error(`delete failed ${secret}`),
          },
        ],
      });
      followUp.resolve("unconfirmed");
      await vi.advanceTimersByTimeAsync(0);
      expect(warn).toHaveBeenCalledTimes(2);
      const logged = String(warn.mock.calls[1][0]);
      expect(logged).toContain('"reason":"failed"');
      expect(logged).toContain("sb_kubik-final");
      expect(logged, "the delete error leaked the secret").not.toContain(
        secret,
      );

      const drained = await tracker.drain({ timeoutMs: 0 });
      expect(drained.unconfirmed).toBe(1);
      expect(drained.pendingCleanups).toEqual([
        {
          provider: "archil",
          target: "sb_kubik-final (kubik-no-waiter-final)",
          status: "incomplete",
        },
      ]);
    } finally {
      vi.unstubAllEnvs();
      warn.mockRestore();
    }
  });

  it("keeps the held line to one when a waiter outlives an unconfirmed follow-up", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NODE_DEBUG", "");
    try {
      const secret = "synthetic-held-final-marker";
      const tracker = createPendingCleanupTracker();
      const report = deferred<ReconcileReport>();
      const followUp = deferred<"settled" | "unconfirmed">();
      const finalReport = deferred<ReconcileReport>();
      tracker.track(report.promise, [secret], {
        provider: "archil",
        target: "kubik-held-final",
        followUp: followUp.promise,
        finalReport: finalReport.promise,
      });
      const wait = tracker.drain({ timeoutMs: 120_000 });
      report.resolve({
        status: "incomplete",
        reason: "budget",
        found: 0,
        deleted: 0,
        foreign: 0,
        lookupAttempts: 0,
        failures: [{ phase: "late", error: new Error("budget") }],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(warn).not.toHaveBeenCalled();

      finalReport.resolve({
        status: "incomplete",
        reason: "failed",
        found: 1,
        deleted: 0,
        foreign: 0,
        lookupAttempts: 1,
        failures: [
          {
            phase: "delete",
            target: "sb_kubik-held",
            error: new Error(`delete failed ${secret}`),
          },
        ],
      });
      followUp.resolve("unconfirmed");
      const drained = await wait;
      expect(drained.unconfirmed).toBe(1);
      expect(warn).toHaveBeenCalledTimes(1);
      const logged = String(warn.mock.calls[0][0]);
      expect(logged).toContain('"reason":"failed"');
      expect(logged).toContain("sb_kubik-held");
      expect(logged, "the delete error leaked the secret").not.toContain(
        secret,
      );
    } finally {
      vi.unstubAllEnvs();
      warn.mockRestore();
    }
  });

  it("does not repeat the notice when an unconfirmed follow-up has no final report", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.stubEnv("NODE_DEBUG", "");
    try {
      const tracker = createPendingCleanupTracker();
      const report = deferred<ReconcileReport>();
      const followUp = deferred<"settled" | "unconfirmed">();
      tracker.track(report.promise, undefined, {
        provider: "archil",
        target: "kubik-no-final",
        followUp: followUp.promise,
      });
      report.resolve({
        status: "incomplete",
        reason: "budget",
        found: 0,
        deleted: 0,
        foreign: 0,
        lookupAttempts: 0,
        failures: [{ phase: "late", error: new Error("budget") }],
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(warn).toHaveBeenCalledTimes(1);

      followUp.resolve("unconfirmed");
      await vi.advanceTimersByTimeAsync(0);
      expect(warn).toHaveBeenCalledTimes(1);
      const drained = await tracker.drain({ timeoutMs: 0 });
      expect(drained.unconfirmed).toBe(1);
    } finally {
      vi.unstubAllEnvs();
      warn.mockRestore();
    }
  });
});

describe("observeLateCreateCleanup", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  /** A late-create world whose create and delete are gated by hand. */
  function lateCreateWorld(remove: (sandbox: { id: string }) => Promise<void>) {
    const create = deferred<{ id: string }>();
    const tracked: Array<{
      report: Promise<ReconcileReport>;
      meta?: Parameters<TrackPendingCleanup>[1];
    }> = [];
    const tracker = createPendingCleanupTracker();
    const budgetReport = observeLateCreateCleanup({
      pendingCreate: create.promise,
      remove,
      describe: (sandbox) => sandbox.id,
      provider: "daytona",
      target: "sbx-late-1",
      track: (report, meta) => {
        tracked.push({ report, meta });
        tracker.track(report, undefined, meta);
      },
    });
    return { create, tracked, tracker, budgetReport };
  }

  it("counts a sandbox whose late delete fails after the budget once", async () => {
    const world = lateCreateWorld(() =>
      Promise.reject(new Error("vendor delete failed")),
    );
    // The budget settles first while the create is still pending.
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(world.budgetReport).resolves.toMatchObject({
      status: "incomplete",
      reason: "budget",
    });
    // The create lands late; its delete fails.
    world.create.resolve({ id: "sbx-late-1" });
    await vi.advanceTimersByTimeAsync(0);
    const drained = await world.tracker.drain({ timeoutMs: 0 });
    expect(drained.unconfirmed).toBe(1);
    expect(drained.pendingCleanups).toHaveLength(1);
    expect(drained.reports).toHaveLength(1);
    expect(drained.reports[0]).toMatchObject({
      status: "incomplete",
      reason: "failed",
    });
    expect(drained.reports[0].failures[0]).toMatchObject({
      phase: "delete",
      target: "sbx-late-1",
    });
  });

  it("still logs a post-budget delete on stderr when the tracker throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const apiKey = "opaque-probe-value-6f4wm9zt-throws";
      const create = deferred<{ id: string }>();
      const budgetReport = observeLateCreateCleanup({
        pendingCreate: create.promise,
        remove: () => Promise.reject(new Error(`delete failed for ${apiKey}`)),
        describe: (sandbox) => sandbox.id,
        provider: "daytona",
        target: "sbx-late-1",
        secrets: [apiKey],
        track: () => {
          throw new Error("tracker exploded");
        },
      });
      // The budget settles first while the create is still pending; the
      // throwing tracker falls back to stderr for the bounded report.
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(budgetReport).resolves.toMatchObject({
        status: "incomplete",
        reason: "budget",
      });
      expect(warn).toHaveBeenCalledTimes(1);
      // The create lands late and its delete fails after the budget: the
      // final report reaches stderr too, redacted, naming the target.
      create.resolve({ id: "sbx-late-1" });
      await vi.advanceTimersByTimeAsync(0);
      await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
      const finalLine = String(warn.mock.calls[1]?.[0]);
      expect(finalLine).toContain("sbx-late-1");
      expect(finalLine).toContain("delete failed");
      expect(finalLine, "the stderr report leaked the secret").not.toContain(
        apiKey,
      );
    } finally {
      warn.mockRestore();
    }
  });

  it("exposes the final report through the registration metadata", async () => {
    const world = lateCreateWorld(() =>
      Promise.reject(new Error("vendor delete failed")),
    );
    await vi.advanceTimersByTimeAsync(60_000);
    expect(world.tracked).toHaveLength(1);
    expect(
      world.tracked[0].meta?.finalReport,
      "the registration metadata has no final report",
    ).toBeDefined();
    world.create.resolve({ id: "sbx-late-1" });
    await expect(world.tracked[0].meta!.finalReport!).resolves.toMatchObject({
      status: "incomplete",
      reason: "failed",
      found: 1,
      deleted: 0,
    });
    expect(
      (await world.tracked[0].meta!.finalReport!).failures[0],
    ).toMatchObject({
      phase: "delete",
      target: "sbx-late-1",
    });
    // The after-budget outcome must not be registered a second time.
    expect(world.tracked).toHaveLength(1);
  });
});
