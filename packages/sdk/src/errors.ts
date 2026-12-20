/** Uniform JSON error envelope returned by Kubik HTTP endpoints. */
export interface KubikErrorEnvelope {
  error: {
    code: string;
    message: string;
    retryable: boolean;
    details?: {
      retryAfterMs?: number;
      [key: string]: unknown;
    };
  };
}

/** Structured error thrown for Kubik API failures and client wait timeouts. */
export class KubikError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    retryable = false,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "KubikError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.details = details;
    this.retryAfterMs = extractValidRetryAfterMs(details);
    // Restore prototype chain when compiled targets downlevel Error subclasses.
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Extracts a finite non-negative `retryAfterMs` millisecond delay from an error details object. */
export function extractValidRetryAfterMs(
  details?: Record<string, unknown>,
): number | undefined {
  const value = details?.retryAfterMs;
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/** Creates a non-retryable cancellation error (`499 aborted`) for AbortSignal exits. */
export function createAbortError(
  message = "Kubik operation aborted",
): KubikError {
  return new KubikError(499, "aborted", message, false);
}

/** Throws `KubikError(499, "aborted")` immediately when `signal` is already aborted. */
export function throwIfAborted(signal?: AbortSignal, message?: string): void {
  if (signal?.aborted) {
    throw createAbortError(message);
  }
}

/** Returns true when `error` is a cancellation `KubikError` emitted from an AbortSignal. */
export function isAbortError(error: unknown): boolean {
  return error instanceof KubikError && error.code === "aborted";
}

/** Parses an HTTP `Retry-After` header (delta seconds or HTTP-date) into non-negative milliseconds. */
export function parseRetryAfterHeader(
  value: string | null,
): number | undefined {
  if (!value) {
    return undefined;
  }
  const trimmed = value.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/^-?\d+(\.\d+)?$/.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0
      ? Math.round(seconds * 1000)
      : undefined;
  }
  const targetMs = Date.parse(trimmed);
  if (!Number.isFinite(targetMs)) {
    return undefined;
  }
  return Math.max(0, Math.round(targetMs - Date.now()));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Reads a Response body as parsed JSON when valid, falling back to raw text or null. */
export async function readResponseBody(response: Response): Promise<unknown> {
  if (typeof response.text === "function") {
    const raw = await response.text();
    if (!raw) {
      return null;
    }
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  return await response.json();
}

/** Decodes a non-2xx HTTP response into a structured KubikError. */
export async function parseErrorResponse(
  response: Response,
): Promise<KubikError> {
  let parsed: unknown = null;
  try {
    parsed = await readResponseBody(response);
  } catch {
    parsed = null;
  }

  const headerRetryAfterMs = parseRetryAfterHeader(
    response.headers?.get?.("retry-after") ?? null,
  );
  const defaultRetryable =
    response.status >= 500 ||
    response.status === 429 ||
    response.status === 408;
  if (isRecord(parsed) && isRecord(parsed.error)) {
    const err = parsed.error;
    const code = typeof err.code === "string" ? err.code : "http_error";
    const message =
      typeof err.message === "string"
        ? err.message
        : response.statusText || `HTTP ${response.status}`;
    const retryable =
      typeof err.retryable === "boolean" ? err.retryable : defaultRetryable;
    const rawDetails = isRecord(err.details) ? err.details : undefined;
    const hasValidRetryAfter =
      extractValidRetryAfterMs(rawDetails) !== undefined;
    const details =
      !hasValidRetryAfter && headerRetryAfterMs !== undefined
        ? { ...(rawDetails ?? {}), retryAfterMs: headerRetryAfterMs }
        : rawDetails;
    return new KubikError(response.status, code, message, retryable, details);
  }

  const fallbackMessage =
    typeof parsed === "string" && parsed.trim()
      ? parsed.trim()
      : response.statusText || `HTTP ${response.status}`;
  const details =
    headerRetryAfterMs !== undefined
      ? { retryAfterMs: headerRetryAfterMs }
      : undefined;
  return new KubikError(
    response.status,
    "http_error",
    fallbackMessage,
    defaultRetryable,
    details,
  );
}
