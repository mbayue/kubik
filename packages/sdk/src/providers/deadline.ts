import { ProviderAdapterError, type ProviderId } from "./adapter.js";

/** Races a provider sandbox boot against `quickFallbackMs` and optional cancellation, killing late creates cleanly. */
export async function raceCreateWithDeadline<
  TSpec extends {
    faultMode?: "none" | "forceBootError" | "forceSlowBoot";
    faultSlowBootMs?: number;
    signal?: AbortSignal;
  },
  THandle extends { nativeId: string; kill(): Promise<void> },
>(options: {
  providerId: ProviderId;
  providerName: string;
  spec: TSpec;
  quickFallbackMs: number | null;
  timeoutLabel: string;
  /** Names the deadline in timeout errors; defaults to quickFallbackMs. */
  deadlineLabel?: string;
  cancelSignal?: AbortSignal;
  create: (specWithSignal: TSpec) => Promise<THandle>;
  onTimeoutKill?: (promise: Promise<void>) => void;
  onKillFallback?: (sandboxRef: string) => Promise<void>;
}): Promise<THandle> {
  const {
    providerId,
    providerName,
    spec,
    quickFallbackMs,
    timeoutLabel,
    deadlineLabel = "quickFallbackMs",
    cancelSignal,
    create,
    onTimeoutKill,
    onKillFallback,
  } = options;

  if (cancelSignal?.aborted) {
    throw new ProviderAdapterError(
      providerId,
      "infra",
      `${timeoutLabel} cancelled on ${providerName}`,
      499,
    );
  }

  if (spec.faultMode === "forceBootError") {
    throw new ProviderAdapterError(
      providerId,
      "infra",
      `Injected boot failure on ${providerName}`,
      503,
    );
  }

  let timedOut = false;
  let cancelled = false;
  let settledBeforeReturn = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let slowTimer: ReturnType<typeof setTimeout> | undefined;
  let resolveSlowWait: (() => void) | undefined;
  const abortController = new AbortController();

  const invokeCreate = async (): Promise<THandle> => {
    if (spec.faultMode === "forceSlowBoot") {
      const slowMs = Math.max(0, spec.faultSlowBootMs ?? 3_500);
      await new Promise<void>((resolve) => {
        resolveSlowWait = resolve;
        slowTimer = setTimeout(() => {
          slowTimer = undefined;
          resolveSlowWait = undefined;
          resolve();
        }, slowMs);
      });
      if (cancelled || abortController.signal.aborted) {
        if (timedOut) {
          throw new ProviderAdapterError(
            providerId,
            "infra",
            `${timeoutLabel} exceeded ${deadlineLabel} (${quickFallbackMs}ms)`,
            504,
          );
        }
        throw new ProviderAdapterError(
          providerId,
          "infra",
          `${timeoutLabel} cancelled on ${providerName}`,
          499,
        );
      }
    }
    return await create({
      ...spec,
      signal: abortController.signal,
    });
  };

  if (quickFallbackMs === null && !cancelSignal) {
    return await invokeCreate();
  }

  const createPromise = invokeCreate();
  const cleanupPromise = createPromise.then(
    async (handle) => {
      if (!timedOut && !cancelled) return;
      try {
        await handle.kill();
      } catch {
        await onKillFallback?.(handle.nativeId).catch(() => {});
      }
    },
    () => {},
  );

  const guardedCreate = createPromise.then(
    (handle) => handle,
    (error: unknown) => {
      if (timedOut || cancelled) {
        return null;
      }
      throw error;
    },
  );

  let rejectAbort!: (reason?: unknown) => void;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    rejectAbort = reject;
  });

  const abortInFlight = () => {
    abortController.abort();
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
    if (slowTimer !== undefined) {
      clearTimeout(slowTimer);
      slowTimer = undefined;
    }
    resolveSlowWait?.();
    resolveSlowWait = undefined;
    onTimeoutKill?.(cleanupPromise);
  };

  const onCancel = () => {
    if (settledBeforeReturn || timedOut || cancelled) {
      return;
    }
    cancelled = true;
    abortInFlight();
    rejectAbort(
      new ProviderAdapterError(
        providerId,
        "infra",
        `${timeoutLabel} cancelled on ${providerName}`,
        499,
      ),
    );
  };

  if (cancelSignal) {
    cancelSignal.addEventListener("abort", onCancel, { once: true });
  }

  if (quickFallbackMs !== null) {
    timer = setTimeout(() => {
      if (settledBeforeReturn || timedOut || cancelled) {
        return;
      }
      timedOut = true;
      abortInFlight();
      rejectAbort(
        new ProviderAdapterError(
          providerId,
          "infra",
          `${timeoutLabel} exceeded ${deadlineLabel} (${quickFallbackMs}ms)`,
          504,
        ),
      );
    }, quickFallbackMs);
  }

  try {
    const handle = await Promise.race([guardedCreate, abortPromise]);
    if (!handle) {
      throw new ProviderAdapterError(
        providerId,
        "infra",
        `${timeoutLabel} timed out on ${providerName}`,
        504,
      );
    }
    settledBeforeReturn = true;
    return handle;
  } finally {
    cancelSignal?.removeEventListener("abort", onCancel);
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    if (slowTimer !== undefined) {
      clearTimeout(slowTimer);
      resolveSlowWait?.();
      resolveSlowWait = undefined;
    }
  }
}
