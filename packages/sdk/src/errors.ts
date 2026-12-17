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
    this.retryAfterMs =
      typeof details?.retryAfterMs === "number"
        ? details.retryAfterMs
        : undefined;
    // Restore prototype chain when compiled targets downlevel Error subclasses.
    Object.setPrototypeOf(this, new.target.prototype);
  }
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
export async function parseErrorResponse(response: Response): Promise<KubikError> {
  let parsed: unknown = null;
  try {
    parsed = await readResponseBody(response);
  } catch {
    parsed = null;
  }

  const defaultRetryable = response.status >= 500 || response.status === 429;
  if (isRecord(parsed) && isRecord(parsed.error)) {
    const err = parsed.error;
    const code = typeof err.code === "string" ? err.code : "http_error";
    const message =
      typeof err.message === "string"
        ? err.message
        : response.statusText || `HTTP ${response.status}`;
    const retryable =
      typeof err.retryable === "boolean" ? err.retryable : defaultRetryable;
    const details = isRecord(err.details) ? err.details : undefined;
    return new KubikError(response.status, code, message, retryable, details);
  }

  const fallbackMessage =
    typeof parsed === "string" && parsed.trim()
      ? parsed.trim()
      : response.statusText || `HTTP ${response.status}`;
  return new KubikError(
    response.status,
    "http_error",
    fallbackMessage,
    defaultRetryable,
  );
}
