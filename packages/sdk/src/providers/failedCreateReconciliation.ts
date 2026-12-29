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
  const {
    lookup,
    owns,
    remove,
    describe,
    lateCreate,
    retry,
    wait,
    signal: external,
  } = options;
  const budgetMs = options.budgetMs ?? 60_000;
  const deadline = performance.now() + budgetMs;
  const controller = new AbortController();
  const signal = controller.signal;
  let stopReason: "budget" | "aborted" | undefined;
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
    if (stopReason) return;
    stopReason = reason;
    controller.abort(
      new Error(`Failed-create reconciliation stopped: ${reason}`),
    );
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
    if (signal.aborted) throw signal.reason;
  }

  async function bounded<T>(invoke: () => T | Promise<T>): Promise<T> {
    let cancel!: () => void;
    try {
      return await new Promise<T>((resolve, reject) => {
        cancel = () => reject(signal.reason);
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
    return { ...report, status: "incomplete", reason: stopReason ?? "failed" };
  }

  async function deleteOwned(resource: R): Promise<void> {
    checkStopped();
    let owned = false;
    try {
      owned = owns(resource) === true;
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
      target = describe(resource);
    } catch (error) {
      failures.push({ phase: "delete", error });
    }
    try {
      await bounded(() => remove(resource, signal));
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
        if (stopReason) return incomplete();
      }
      if (late?.kind === "not-owned") return report;
      if (late?.kind === "owned") {
        await deleteOwned(late.resource);
        return stopReason || report.found !== report.deleted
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
          return lookup(signal);
        });
        checkStopped();
        const iterator =
          (source as Partial<AsyncIterable<R>>)[Symbol.asyncIterator]?.() ??
          (source as Iterable<R>)[Symbol.iterator]();
        for (;;) {
          const next = await bounded(() => iterator.next());
          if (next.done) break;
          await deleteOwned(next.value);
          if (stopReason) return incomplete();
        }
        listed = true;
      } catch (error) {
        failures.push({ phase: "lookup", error });
      }
      if (stopReason) return incomplete();
      const found = report.found - foundBefore;
      const allDeleted = report.deleted - deletedBefore === found;
      if (listed && allDeleted && (found > 0 || attempt + 1 >= attempts)) {
        return report;
      }
      if (attempt + 1 >= attempts) return incomplete();
      const delay = retry?.delaysMs?.[attempt] ?? 0;
      await bounded(() =>
        wait
          ? wait(delay)
          : new Promise<void>((resolve) => {
              waitTimer = setTimeout(resolve, delay);
            }),
      );
    }
    return report;
  } catch (error) {
    if (!stopReason || report.lookupAttempts > 0)
      failures.push({ phase: "lookup", error });
    return incomplete();
  } finally {
    clearTimeout(timer);
    clearTimeout(waitTimer);
    external?.removeEventListener("abort", onAbort);
  }
}
