import { createAbortError, isAbortError, KubikError } from "./errors.js";
import type { LogStream } from "./types.js";

/** Default per-request AbortController timeout in milliseconds. */
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** Default client-side wait timeout for awaited runs (90 seconds). */
export const DEFAULT_WAIT_TIMEOUT_MS = 90_000;

/** Default client-side wait timeout for detached session commands (4 hours). */
export const DEFAULT_SESSION_WAIT_TIMEOUT_MS = 4 * 60 * 60 * 1000;

/** Default polling interval while waiting for run or command completion. */
export const DEFAULT_POLL_INTERVAL_MS = 200;

/** Maximum consecutive transient poll failures tolerated before `pollUntilTerminal` throws. */
export const DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES = 10;

const TERMINAL_DRAIN_PAGE_SIZE = 500;
const FINAL_CHECK_TIMEOUT_CAP_MS = 5_000;
const MAX_POLL_RETRY_BACKOFF_MS = 5_000;
const MIN_POLL_RETRY_BASE_MS = 50;

/** Shared polling and timeout defaults passed from client creation. */
export interface PollConfig {
  defaultWaitTimeoutMs: number;
  pollIntervalMs: number;
  defaultRequestTimeoutMs: number;
}

/** Minimal log entry shape required by incremental log polling. */
export interface StreamLogEntry {
  seq: number;
  stream: LogStream;
  text: string;
}

/** Paginated detail payload returned by run and session-command status endpoints. */
export interface PollPage<TLog extends StreamLogEntry> {
  logs: TLog[];
  nextAfterSeq: number;
}

/** Parameters for polling a resource until it reaches a terminal state and draining remaining logs. */
export interface PollUntilTerminalOptions<
  TLog extends StreamLogEntry,
  TDetail extends PollPage<TLog>,
> {
  fetchPage: (afterSeq: number, timeoutMs: number) => Promise<TDetail>;
  isTerminal: (detail: TDetail) => boolean;
  timeoutMs: number;
  pollIntervalMs: number;
  defaultRequestTimeoutMs: number;
  timeoutMessage: string;
  signal?: AbortSignal;
  maxConsecutiveFailures?: number;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

/** Sleeps for `ms`, cancelling immediately without listener leaks if `signal` aborts. */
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

/** Polls incremental log cursors until terminal status, deduplicating chunks and draining >500-entry pages. */
export async function pollUntilTerminal<
  TLog extends StreamLogEntry,
  TDetail extends PollPage<TLog>,
>(opts: PollUntilTerminalOptions<TLog, TDetail>): Promise<TDetail> {
  const timeoutMs = Math.max(0, opts.timeoutMs);
  const waitPollMs = Math.max(0, opts.pollIntervalMs);
  const maxFailures =
    opts.maxConsecutiveFailures !== undefined &&
    Number.isFinite(opts.maxConsecutiveFailures)
      ? Math.max(0, Math.floor(opts.maxConsecutiveFailures))
      : DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES;
  const deadline = Date.now() + timeoutMs;
  const seenSeqs = new Set<number>();
  const accumulatedLogs: TLog[] = [];
  let cursor = 0;
  let finalDeadlineCheckDone = false;
  let consecutiveFailures = 0;

  function ingestLogs(entries: TLog[]): void {
    const ordered = [...entries].sort((a, b) => a.seq - b.seq);
    for (const entry of ordered) {
      if (seenSeqs.has(entry.seq)) {
        continue;
      }
      seenSeqs.add(entry.seq);
      accumulatedLogs.push(entry);

      if (entry.stream === "stdout") {
        opts.onStdout?.(entry.text);
      } else if (entry.stream === "stderr") {
        opts.onStderr?.(entry.text);
      }
    }
  }

  for (;;) {
    if (opts.signal?.aborted) {
      throw createAbortError();
    }

    // Allow a viable HTTP timeout when the sleep crossed the deadline so the final status check can complete.
    const requestBudgetMs = finalDeadlineCheckDone
      ? Math.min(opts.defaultRequestTimeoutMs, FINAL_CHECK_TIMEOUT_CAP_MS)
      : Math.max(
          1,
          Math.min(opts.defaultRequestTimeoutMs, deadline - Date.now()),
        );
    let prevCursor = cursor;
    let detail: TDetail;
    try {
      detail = await opts.fetchPage(cursor, requestBudgetMs);
      consecutiveFailures = 0;
    } catch (error) {
      if (opts.signal?.aborted || isAbortError(error)) {
        throw createAbortError();
      }
      if (error instanceof KubikError && !error.retryable) {
        throw error;
      }
      const isTransient =
        (error instanceof KubikError && error.retryable) ||
        !(error instanceof KubikError);
      if (!isTransient) {
        throw error;
      }
      consecutiveFailures += 1;
      if (consecutiveFailures > maxFailures) {
        throw error;
      }
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0 || finalDeadlineCheckDone) {
        throw new KubikError(504, "timeout", opts.timeoutMessage, true);
      }
      const retryAfterDelay =
        error instanceof KubikError && error.retryAfterMs !== undefined
          ? Math.min(MAX_POLL_RETRY_BACKOFF_MS, Math.max(0, error.retryAfterMs))
          : undefined;
      const backoffMs =
        retryAfterDelay ??
        Math.min(
          MAX_POLL_RETRY_BACKOFF_MS,
          Math.max(MIN_POLL_RETRY_BASE_MS, waitPollMs) *
            2 ** (consecutiveFailures - 1),
        );
      const retrySleepMs = Math.min(remainingMs, backoffMs);
      await sleepWithSignal(retrySleepMs, opts.signal);
      if (retrySleepMs >= remainingMs || Date.now() >= deadline) {
        finalDeadlineCheckDone = true;
      }
      continue;
    }

    ingestLogs(detail.logs);

    if (typeof detail.nextAfterSeq === "number") {
      cursor = detail.nextAfterSeq;
    }

    if (opts.isTerminal(detail)) {
      while (
        detail.logs.length >= TERMINAL_DRAIN_PAGE_SIZE &&
        cursor > prevCursor
      ) {
        if (opts.signal?.aborted) {
          throw createAbortError();
        }
        prevCursor = cursor;
        const nextPage = await opts.fetchPage(
          prevCursor,
          Math.min(opts.defaultRequestTimeoutMs, FINAL_CHECK_TIMEOUT_CAP_MS),
        );
        ingestLogs(nextPage.logs);
        detail = nextPage;
        if (typeof nextPage.nextAfterSeq === "number") {
          cursor = nextPage.nextAfterSeq;
        }
      }
      return {
        ...detail,
        logs: accumulatedLogs,
      };
    }

    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0 || finalDeadlineCheckDone) {
      throw new KubikError(504, "timeout", opts.timeoutMessage, true);
    }

    const pollSleepMs = Math.min(waitPollMs, remainingMs);
    await sleepWithSignal(pollSleepMs, opts.signal);
    if (pollSleepMs >= remainingMs || Date.now() >= deadline) {
      finalDeadlineCheckDone = true;
    }
  }
}
