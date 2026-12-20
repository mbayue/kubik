import {
  createAbortError,
  isAbortError,
  KubikError,
  parseErrorResponse,
  readResponseBody,
  throwIfAborted,
} from "./errors.js";
import { DEFAULT_REQUEST_TIMEOUT_MS, sleepWithSignal } from "./polling.js";
import type { KubikRetryEvent, RemoteKubikClientOptions } from "./types.js";

export { DEFAULT_REQUEST_TIMEOUT_MS };

/** Default maximum retries for safe or idempotent remote HTTP requests. */
export const DEFAULT_MAX_RETRIES = 2;

/** Default initial exponential backoff delay in milliseconds before equal jitter. */
export const DEFAULT_RETRY_BASE_DELAY_MS = 250;

/** Default upper bound for transient retry backoff delays in milliseconds. */
export const DEFAULT_RETRY_MAX_DELAY_MS = 5_000;

const BINARY_TRANSFER_TIMEOUT_FLOOR_MS = 120_000;
const RETRYABLE_HTTP_STATUSES = new Set([408, 429, 500, 502, 503, 504]);

/** Supported binary or text payloads for file and archive uploads. */
export type BinaryPayload = string | Uint8Array | ArrayBuffer | Blob;

/** Options for JSON requests sent over KubikTransport. */
export interface JsonRequestOptions {
  body?: unknown;
  idempotencyKey?: string;
  timeoutMs?: number;
  headers?: Record<string, string>;
  signal?: AbortSignal;
  retrySafe?: boolean;
}

/** Options for binary upload and download requests sent over KubikTransport. */
export interface BinaryRequestOptions {
  headers?: Record<string, string>;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** Internal HTTP transport seam hiding auth, URL normalization, timeouts, and error decoding. */
export interface KubikTransport {
  readonly defaultRequestTimeoutMs: number;
  requestJson<T>(
    method: "GET" | "POST",
    path: string,
    opts?: JsonRequestOptions,
  ): Promise<T>;
  uploadBinary<T>(
    path: string,
    data: BinaryPayload,
    opts?: BinaryRequestOptions,
  ): Promise<T>;
  downloadBinary(
    path: string,
    opts?: BinaryRequestOptions,
  ): Promise<Uint8Array>;
}

/** Appends an `afterSeq` query parameter when a cursor is provided. */
export function withAfterSeq(path: string, afterSeq?: number): string {
  return afterSeq !== undefined ? `${path}?afterSeq=${afterSeq}` : path;
}

function resolvePositiveTimeout(
  candidate: number | undefined,
  fallbackMs: number,
): number {
  return candidate !== undefined && Number.isFinite(candidate) && candidate > 0
    ? candidate
    : fallbackMs;
}

function resolveNonNegativeInt(
  candidate: number | undefined,
  fallback: number,
): number {
  return candidate !== undefined && Number.isFinite(candidate) && candidate >= 0
    ? Math.floor(candidate)
    : fallback;
}

function resolveNonNegativeNumber(
  candidate: number | undefined,
  fallback: number,
): number {
  return candidate !== undefined && Number.isFinite(candidate) && candidate >= 0
    ? candidate
    : fallback;
}

function normalizeKubikBaseUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) {
    throw new Error("KubikClientOptions.baseUrl must be a non-empty string");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("KubikClientOptions.baseUrl must be a valid URL");
  }
  if (parsed.username || parsed.password) {
    throw new Error("KubikClientOptions.baseUrl must not include credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new Error(
      "KubikClientOptions.baseUrl must not contain a query string or fragment",
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback =
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]";
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && isLoopback)
  ) {
    throw new Error(
      "KubikClientOptions.baseUrl must use https:// (http:// is allowed only for loopback addresses)",
    );
  }
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${pathname === "/" ? "" : pathname}`;
}

function toBinaryBody(data: BinaryPayload): NonNullable<RequestInit["body"]> {
  if (typeof data === "string") {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Blob([new Uint8Array(data)]);
  }
  if (ArrayBuffer.isView(data)) {
    // Copy the typed-array slice so Blob construction never exposes bytes outside byteOffset..byteLength.
    const copy = new Uint8Array(data.byteLength);
    copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    return new Blob([copy]);
  }
  return data;
}

function isTransientRetryableError(error: unknown): boolean {
  if (isAbortError(error)) {
    return false;
  }
  if (error instanceof KubikError) {
    return (
      error.retryable === true &&
      error.code !== "timeout" &&
      RETRYABLE_HTTP_STATUSES.has(error.status)
    );
  }
  return !(error instanceof Error && error.name === "AbortError");
}

function computeRetryDelayMs(
  error: unknown,
  attempt: number,
  baseDelayMs: number,
  maxDelayMs: number,
): number {
  if (error instanceof KubikError && error.retryAfterMs !== undefined) {
    return Math.min(maxDelayMs, Math.max(0, Math.round(error.retryAfterMs)));
  }
  const expCeiling = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
  return Math.round(expCeiling * (0.5 + Math.random() * 0.5));
}

async function awaitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    promise.catch(() => {});
    throw new DOMException("Aborted", "AbortError");
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      promise.catch(() => {});
      reject(new DOMException("Aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) {
      signal.removeEventListener("abort", onAbort);
    }
  }
}

/** Creates a validated HTTP transport bound to a single Kubik origin and API key. */
export function createTransport(
  options: RemoteKubikClientOptions,
): KubikTransport {
  if (typeof options.baseUrl !== "string") {
    throw new Error("KubikClientOptions.baseUrl must be a non-empty string");
  }
  const baseUrl = normalizeKubikBaseUrl(options.baseUrl);

  if (typeof options.apiKey !== "string" || !options.apiKey.trim()) {
    throw new Error("KubikClientOptions.apiKey must be a non-empty string");
  }
  const apiKey = options.apiKey.trim();

  const customFetch = options.fetch;
  if (customFetch === undefined && typeof globalThis.fetch !== "function") {
    throw new Error(
      "No fetch implementation available. Provide options.fetch in environments without global fetch.",
    );
  }
  // Wrap globalThis.fetch so edge/browser runtimes keep the global receiver binding.
  const fetchFn: typeof globalThis.fetch = customFetch
    ? customFetch
    : (input, init) => globalThis.fetch(input, init);

  const defaultRequestTimeoutMs = resolvePositiveTimeout(
    options.requestTimeoutMs,
    DEFAULT_REQUEST_TIMEOUT_MS,
  );
  const binaryTimeoutMs = Math.max(
    defaultRequestTimeoutMs,
    BINARY_TRANSFER_TIMEOUT_FLOOR_MS,
  );
  const maxRetries = resolveNonNegativeInt(
    options.maxRetries,
    DEFAULT_MAX_RETRIES,
  );
  const explicitMaxDelay =
    options.retryMaxDelayMs !== undefined &&
    Number.isFinite(options.retryMaxDelayMs) &&
    options.retryMaxDelayMs >= 0
      ? options.retryMaxDelayMs
      : undefined;
  const requestedBaseDelay = resolveNonNegativeNumber(
    options.retryBaseDelayMs,
    DEFAULT_RETRY_BASE_DELAY_MS,
  );
  const retryMaxDelayMs =
    explicitMaxDelay !== undefined
      ? explicitMaxDelay
      : Math.max(DEFAULT_RETRY_MAX_DELAY_MS, requestedBaseDelay);
  const retryBaseDelayMs = Math.min(requestedBaseDelay, retryMaxDelayMs);

  async function send<T>(req: {
    method: "GET" | "POST" | "PUT";
    path: string;
    headers?: Record<string, string>;
    body?: NonNullable<RequestInit["body"]>;
    timeoutMs: number;
    timeoutMessage: string;
    signal?: AbortSignal;
    retrySafe?: boolean;
    hasIdempotencyKey?: boolean;
    consumeBody: (response: Response) => Promise<T>;
  }): Promise<T> {
    throwIfAborted(req.signal);

    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      ...(req.headers ?? {}),
    };
    const canRetry =
      req.method === "GET" ||
      req.method === "PUT" ||
      req.retrySafe === true ||
      req.hasIdempotencyKey === true;

    for (let retryCount = 0; ; retryCount += 1) {
      throwIfAborted(req.signal);

      const controller = new AbortController();
      const onCallerAbort = () => {
        controller.abort();
      };
      req.signal?.addEventListener("abort", onCallerAbort, { once: true });
      const timer = setTimeout(() => {
        controller.abort();
      }, req.timeoutMs);

      try {
        const response = await fetchFn(`${baseUrl}${req.path}`, {
          method: req.method,
          headers,
          // Disallow redirects so Bearer and BYOK headers never leak across hops.
          redirect: "error",
          signal: controller.signal,
          ...(req.body !== undefined ? { body: req.body } : {}),
        });
        if (!response.ok) {
          throw await awaitWithAbort(
            parseErrorResponse(response),
            controller.signal,
          );
        }
        return await awaitWithAbort(
          req.consumeBody(response),
          controller.signal,
        );
      } catch (error) {
        if (req.signal?.aborted) {
          throw createAbortError();
        }
        const normalizedError =
          controller.signal.aborted && !(error instanceof KubikError)
            ? new KubikError(504, "timeout", req.timeoutMessage, true)
            : error;

        const nextAttempt = retryCount + 1;
        if (
          !canRetry ||
          nextAttempt > maxRetries ||
          !isTransientRetryableError(normalizedError)
        ) {
          throw normalizedError;
        }

        const delayMs = computeRetryDelayMs(
          normalizedError,
          nextAttempt,
          retryBaseDelayMs,
          retryMaxDelayMs,
        );
        const event: KubikRetryEvent = {
          method: req.method,
          path: req.path,
          attempt: nextAttempt,
          maxRetries,
          delayMs,
          ...(normalizedError instanceof KubikError
            ? {
                status: normalizedError.status,
                code: normalizedError.code,
                message: normalizedError.message,
              }
            : {
                message:
                  normalizedError instanceof Error
                    ? normalizedError.message
                    : String(normalizedError),
              }),
        };
        try {
          options.onRetry?.(event);
        } catch {
          // Ignore telemetry hook errors so retries stay resilient.
        }
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onCallerAbort);
        await sleepWithSignal(delayMs, req.signal);
      } finally {
        clearTimeout(timer);
        req.signal?.removeEventListener("abort", onCallerAbort);
      }
    }
  }

  return {
    defaultRequestTimeoutMs,

    async requestJson<T>(
      method: "GET" | "POST",
      path: string,
      opts?: JsonRequestOptions,
    ): Promise<T> {
      const headers: Record<string, string> = { ...(opts?.headers ?? {}) };
      let serializedBody: string | undefined;
      if (opts?.body !== undefined) {
        headers["Content-Type"] = "application/json";
        serializedBody = JSON.stringify(opts.body);
      }
      const idempotencyKey = opts?.idempotencyKey?.trim();
      if (idempotencyKey) {
        headers["Idempotency-Key"] = idempotencyKey;
      }

      return await send<T>({
        method,
        path,
        headers,
        body: serializedBody,
        timeoutMs: resolvePositiveTimeout(
          opts?.timeoutMs,
          defaultRequestTimeoutMs,
        ),
        timeoutMessage: "Kubik HTTP request timed out",
        signal: opts?.signal,
        retrySafe: opts?.retrySafe,
        hasIdempotencyKey: Boolean(idempotencyKey),
        consumeBody: async (response) =>
          (await readResponseBody(response)) as T,
      });
    },

    async uploadBinary<T>(
      path: string,
      data: BinaryPayload,
      opts?: BinaryRequestOptions,
    ): Promise<T> {
      const body = toBinaryBody(data);
      return await send<T>({
        method: "PUT",
        path,
        headers: opts?.headers,
        body,
        timeoutMs: resolvePositiveTimeout(opts?.timeoutMs, binaryTimeoutMs),
        timeoutMessage: "Kubik file upload timed out",
        signal: opts?.signal,
        consumeBody: async (response) =>
          (await readResponseBody(response)) as T,
      });
    },

    async downloadBinary(
      path: string,
      opts?: BinaryRequestOptions,
    ): Promise<Uint8Array> {
      return await send<Uint8Array>({
        method: "GET",
        path,
        headers: opts?.headers,
        timeoutMs: resolvePositiveTimeout(opts?.timeoutMs, binaryTimeoutMs),
        timeoutMessage: "Kubik file download timed out",
        signal: opts?.signal,
        consumeBody: async (response) =>
          new Uint8Array(await response.arrayBuffer()),
      });
    },
  };
}
