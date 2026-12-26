import {
  createAbortError,
  DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES,
  isAbortError,
  KubikError,
} from "@kubik-dev/sdk";
import { CliError, toCliError } from "../errors.js";
import { formatCliErrorForHuman, writeError } from "../output.js";
import type { CliCommandContext } from "./context.js";

/**
 * Multi-process attach commands (`run get`, `run kill`, `race get`) require Remote
 * mode: Standalone client state lives inside the process that created it, so a
 * fresh CLI process could never see those Runs or Races.
 */
export function requireRemoteMode(
  ctx: CliCommandContext,
  action: string,
): void {
  if (ctx.config.mode === "standalone") {
    throw new CliError(
      "unsupported_in_standalone",
      `\`kubik ${action}\` requires Remote mode because Standalone Runs and Races live inside the process that created them.`,
      {
        hint: "Set KUBIK_API_KEY (and optionally KUBIK_BASE_URL) so any process can attach, or re-run the creating command in the same process.",
      },
    );
  }
}

/** Sleep for `ms`, rejecting immediately with an abort error when `signal` aborts. */
export function sleepWithSignal(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  const delayMs = Math.max(0, ms);
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Write the closed `aborted` error for a signal interruption in the active output mode. */
export function writeInterruptedError(
  ctx: CliCommandContext,
  message: string,
  hint?: string,
): void {
  const envelope = toCliError(
    new CliError("aborted", message, {
      hint:
        hint ??
        "The interrupt was forwarded as a best-effort kill; verify state with `kubik run get` or `kubik race get` in Remote mode.",
    }),
    ctx.config.knownSecrets,
  );
  if (ctx.json) {
    writeError(ctx.io, envelope, ctx.config.knownSecrets);
  } else {
    ctx.io.stderr.write(
      formatCliErrorForHuman(envelope, ctx.config.knownSecrets),
    );
  }
}

/** Exit code convention for signal interruptions (128 + signal number). */
export function exitCodeForSignal(signal: "SIGINT" | "SIGTERM"): 130 | 143 {
  return signal === "SIGINT" ? 130 : 143;
}

/**
 * Mutable holder for the signal that interrupted an active wait. The property
 * keeps its full union type across closures, unlike a captured `let` binding
 * that TypeScript narrows to `null` at the catch site.
 */
export interface InterruptState {
  signal: "SIGINT" | "SIGTERM" | null;
}

/** Create a fresh `InterruptState` for one active wait. */
export function createInterruptState(): InterruptState {
  return { signal: null };
}

/** HTTP statuses treated as transient poll failures, mirroring the SDK transport retry set. */
const TRANSIENT_POLL_STATUSES: ReadonlySet<number> = new Set([
  408, 429, 500, 502, 503, 504,
]);

const MAX_POLL_RETRY_BACKOFF_MS = 5_000;
const MIN_POLL_RETRY_BASE_MS = 50;

/**
 * Returns true when a poll error is transient and worth retrying: a `KubikError`
 * flagged retryable or carrying a transient HTTP status, or a non-KubikError
 * network/fetch failure. Abort errors and non-retryable `KubikError`s are not
 * transient. Mirrors `packages/sdk/src/polling.ts` transient semantics.
 */
export function isTransientPollError(error: unknown): boolean {
  if (isAbortError(error)) {
    return false;
  }
  if (error instanceof KubikError) {
    return (
      error.retryable === true || TRANSIENT_POLL_STATUSES.has(error.status)
    );
  }
  // Non-KubikError throws from fetch (TypeError: fetch failed, Node system
  // error codes) are transient network failures, matching the SDK poller.
  return error instanceof Error && !(error instanceof CliError);
}

/** Options for `pollUntilDeadline`. */
export interface PollUntilDeadlineOptions<TSample> {
  /** Aborts the wait immediately, rejecting with an abort error. */
  signal?: AbortSignal;
  /** Total wall-clock budget for the wait in milliseconds. */
  waitTimeoutMs: number;
  /** Base delay between successful polls in milliseconds. */
  pollIntervalMs: number;
  /**
   * Consecutive transient poll failures tolerated before the last error
   * rethrows. Defaults to `DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES` (10).
   */
  maxConsecutiveFailures?: number;
  /** Fetches one poll sample. Transient throws are retried with backoff. */
  poll: (signal?: AbortSignal) => Promise<TSample>;
  /** Returns true when the sample satisfies the wait and polling stops. */
  isDone: (sample: TSample) => boolean;
  /** Builds the `CliError` thrown when the deadline elapses first. */
  timeoutError: () => CliError;
}

/**
 * Polls `opts.poll` until `opts.isDone` accepts a sample or the deadline
 * elapses. Transient poll errors (retryable `KubikError`, transient HTTP
 * statuses, network fetch failures) are tolerated up to
 * `maxConsecutiveFailures` consecutive times with exponential backoff, resetting
 * the counter on any successful poll. Abort signals reject immediately.
 * Shared by `run`, `race`, and `session create` readiness waits.
 */
export async function pollUntilDeadline<TSample>(
  opts: PollUntilDeadlineOptions<TSample>,
): Promise<TSample> {
  const maxFailures =
    opts.maxConsecutiveFailures !== undefined &&
    Number.isFinite(opts.maxConsecutiveFailures)
      ? Math.max(0, Math.floor(opts.maxConsecutiveFailures))
      : DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES;
  const deadline = Date.now() + Math.max(0, opts.waitTimeoutMs);
  const pollIntervalMs = Math.max(0, opts.pollIntervalMs);
  let consecutiveFailures = 0;

  for (;;) {
    if (opts.signal?.aborted) {
      throw createAbortError();
    }
    let sample: TSample;
    try {
      sample = await opts.poll(opts.signal);
      consecutiveFailures = 0;
    } catch (error) {
      if (opts.signal?.aborted || isAbortError(error)) {
        throw createAbortError();
      }
      if (!isTransientPollError(error)) {
        throw error;
      }
      consecutiveFailures += 1;
      if (consecutiveFailures > maxFailures) {
        throw error;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw opts.timeoutError();
      }
      const retryAfterMs =
        error instanceof KubikError && error.retryAfterMs !== undefined
          ? Math.min(MAX_POLL_RETRY_BACKOFF_MS, Math.max(0, error.retryAfterMs))
          : undefined;
      const backoffMs =
        retryAfterMs ??
        Math.min(
          MAX_POLL_RETRY_BACKOFF_MS,
          Math.max(MIN_POLL_RETRY_BASE_MS, pollIntervalMs) *
            2 ** (consecutiveFailures - 1),
        );
      await sleepWithSignal(Math.min(remainingMs, backoffMs), opts.signal);
      continue;
    }
    if (opts.isDone(sample)) {
      return sample;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw opts.timeoutError();
    }
    await sleepWithSignal(Math.min(pollIntervalMs, remainingMs), opts.signal);
  }
}
