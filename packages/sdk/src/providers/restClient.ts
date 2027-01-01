/**
 * Shared transport core for the REST adapters that call a Provider with plain
 * `fetch`.
 *
 * Every rule a REST call has to keep lives here once: the API origin is pinned
 * so no request path can send a credential to another host, redirects are
 * refused, each request has a deadline that a caller's `AbortSignal` can only
 * shorten, response bodies are read within a byte limit, a retryable failure
 * waits for `Retry-After` before it is sent again, and a default error never
 * carries a secret.
 *
 * Zero runtime dependencies and web APIs only, so the same code runs on Node
 * 20.0, Bun, Convex actions and Cloudflare Workers. The `any()` method of
 * `AbortSignal` needs Node 20.3, so signals are composed by hand.
 */
import { redactSensitiveText } from "../redaction.js";
import { ProviderAdapterError, type ProviderId } from "./adapter.js";

/** Longest error body that is read before the status alone reports the failure. */
export const REST_ERROR_BODY_MAX_BYTES = 64 * 1024;

/** Methods that are idempotent by definition, so a failure can be retried on them. */
const DEFAULT_RETRY_METHODS: readonly string[] = [
  "GET",
  "HEAD",
  "OPTIONS",
  "PUT",
  "DELETE",
];

/** Longest delay a timer accepts everywhere; a longer deadline is clamped to it. */
const MAX_TIMER_MS = 2 ** 31 - 1;

const utf8Decoder = new TextDecoder();

export interface ComposedAbortSignal {
  readonly signal: AbortSignal;
  /** True once the deadline ended the request. A caller abort leaves it false. */
  timedOut(): boolean;
  /** Clears the deadline and detaches every caller listener. Safe to call again. */
  dispose(): void;
}

/**
 * Composes a deadline and any number of caller signals into one `AbortSignal`.
 *
 * The `any()` method of `AbortSignal` needs Node 20.3, and the signal of
 * `AbortSignal.timeout` can never be released, so the signals are composed by
 * hand. `dispose` clears the deadline and detaches every listener, so a
 * long-lived caller signal never gathers listeners across requests.
 *
 * @param timeoutMs Deadline in milliseconds. `Infinity` sets no deadline.
 * @param callers Signals that end the composed signal as soon as one aborts.
 */
export function composeAbortSignal(
  timeoutMs: number,
  ...callers: ReadonlyArray<AbortSignal | undefined>
): ComposedAbortSignal {
  const controller = new AbortController();
  const listeners: Array<[AbortSignal, () => void]> = [];
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  let timedOut = false;

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    for (const [source, listener] of listeners) {
      source.removeEventListener("abort", listener);
    }
    listeners.length = 0;
  }

  const result = (): ComposedAbortSignal => ({
    signal: controller.signal,
    timedOut: () => timedOut,
    dispose,
  });

  for (const source of callers) {
    if (!source) continue;
    if (source.aborted) {
      dispose();
      controller.abort(source.reason);
      return result();
    }
    const listener = () => {
      dispose();
      controller.abort(source.reason);
    };
    source.addEventListener("abort", listener, { once: true });
    listeners.push([source, listener]);
  }

  const delay = deadlineDelay(timeoutMs);
  if (delay !== undefined) {
    timer = setTimeout(() => {
      dispose();
      timedOut = true;
      controller.abort(new DOMException("Request timed out", "TimeoutError"));
    }, delay);
    // On Node a pending timer keeps the process alive until it fires, so a
    // deadline left behind by a handle nobody waits for must not hold the
    // event loop open. Runtimes whose timer has no `unref` are left alone.
    (timer as { unref?: () => void }).unref?.();
  }
  return result();
}

/** Timer delay for a deadline: none for `Infinity`, and never past the timer range. */
function deadlineDelay(timeoutMs: number): number | undefined {
  if (timeoutMs === Number.POSITIVE_INFINITY) return undefined;
  return Number.isNaN(timeoutMs)
    ? 0
    : Math.min(Math.max(0, timeoutMs), MAX_TIMER_MS);
}

/**
 * Stops waiting for `pending` once `signal` aborts, and detaches the listener
 * when either side settles. A signal that is already aborted rejects at once
 * and leaves `pending` to settle on its own. Without a signal the call is
 * simply awaited. `onLate` observes a value that settles after the abort won,
 * so the caller that stopped waiting never loses track of what it made; it
 * never runs when the call settles first, because that value is returned.
 */
export function abortable<T>(
  pending: Promise<T>,
  signal: AbortSignal | undefined,
  onAbortError: () => Error,
  onLate?: (value: T) => void,
): Promise<T> {
  if (!signal) return pending;
  const trackLate = (value: T): void => {
    if (!onLate) return;
    try {
      const observed = onLate(value) as unknown;
      if (
        typeof observed === "object" &&
        observed !== null &&
        typeof (observed as PromiseLike<unknown>).then === "function"
      ) {
        void (observed as PromiseLike<unknown>).then(
          () => {},
          () => {},
        );
      }
    } catch {
      // The caller already stopped waiting, so nobody would ever see a
      // late observer fail; it must not become an unhandled rejection.
    }
  };
  if (signal.aborted) {
    void pending.then(trackLate, () => {});
    return Promise.reject(onAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const detach = () => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      detach();
      void pending.then(trackLate, () => {});
      reject(onAbortError());
    };
    signal.addEventListener("abort", onAbort, { once: true });
    pending.then(
      (value) => {
        detach();
        resolve(value);
      },
      (error: Error) => {
        detach();
        reject(error);
      },
    );
  });
}

/**
 * Stops waiting for a Preview URL request the moment the caller's signal
 * aborts, surfacing the same raw abort `throwIfPreviewAborted` would, and
 * leaves the Provider call itself to settle. `onLate` observes a value that
 * lands after the abort, so nothing it created is left untracked.
 */
export function racePreviewAbort<T>(
  pending: Promise<T>,
  signal: AbortSignal | undefined,
  onLate?: (value: T) => void,
): Promise<T> {
  return abortable(
    pending,
    signal,
    () => new DOMException("Preview URL request aborted", "AbortError"),
    onLate,
  );
}

interface BodyPrefix {
  readonly bytes: Uint8Array<ArrayBuffer>;
  /** True when the body had more bytes than were read. */
  readonly truncated: boolean;
}

/** Byte limit for a body read: `Infinity` is unbounded and anything invalid is empty. */
function byteLimit(maxBytes: number): number {
  if (maxBytes === Number.POSITIVE_INFINITY) return maxBytes;
  return Number.isFinite(maxBytes) ? Math.max(0, Math.floor(maxBytes)) : 0;
}

/**
 * Reads at most `maxBytes` of a response body and cancels the rest, so a
 * server that streams past the limit never buffers in full.
 */
async function readBodyPrefix(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<BodyPrefix> {
  if (!response.body) return { bytes: new Uint8Array(0), truncated: false };
  const limit = byteLimit(maxBytes);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  let complete = false;
  let truncated = false;
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    if (signal?.aborted) {
      cancel();
      throw signal.reason;
    }
    for (;;) {
      const { value, done } = await reader.read();
      // A cancel resolves the pending read as done, so an abort is checked first.
      if (signal?.aborted) throw signal.reason;
      if (done) {
        complete = true;
        break;
      }
      if (length + value.byteLength > limit) {
        if (limit > length) chunks.push(value.subarray(0, limit - length));
        truncated = true;
        break;
      }
      chunks.push(value);
      length += value.byteLength;
    }
  } finally {
    signal?.removeEventListener("abort", cancel);
    if (!complete) cancel();
    reader.releaseLock();
  }
  const total = truncated ? limit : length;
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, truncated };
}

/**
 * True when `Content-Length` already places the body past `maxBytes`; the body
 * is then cancelled unread. A value that is not one finite number, such as a
 * malformed header or one that was sent twice, says nothing about how long
 * the body is, so the body is read and its bytes are counted instead.
 */
function declaredPastLimit(response: Response, maxBytes: number): boolean {
  const declared = response.headers.get("Content-Length");
  const limit = byteLimit(maxBytes);
  const n = Number(declared);
  if (declared === null || !Number.isFinite(n) || n <= limit) return false;
  void response.body?.cancel().catch(() => {});
  return true;
}

/**
 * Reads a response body up to `maxBytes`. A `Content-Length` past the limit is
 * refused before a byte is read, and a stream that crosses the limit is
 * cancelled. Either way the caller's `onLimitError` is thrown.
 */
export async function readBoundedBytes(
  response: Response,
  maxBytes: number,
  onLimitError: () => Error,
  signal?: AbortSignal,
): Promise<Uint8Array<ArrayBuffer>> {
  if (declaredPastLimit(response, maxBytes)) throw onLimitError();
  const { bytes, truncated } = await readBodyPrefix(response, maxBytes, signal);
  if (truncated) throw onLimitError();
  return bytes;
}

/** An IMF-fixdate, the one HTTP-date format a server may generate. */
const HTTP_DATE =
  /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/;

/**
 * Milliseconds a `Retry-After` header asks for, when it carries a value a
 * server may send: a number of seconds or an HTTP date in the format RFC
 * 9110 requires. A missing or unreadable value is undefined, so a caller
 * with its own fallback can tell the two apart.
 */
export function retryAfterHeaderMs(
  header: string | null | undefined,
): number | undefined {
  if (!header) return undefined;
  const value = header.trim();
  const ms = HTTP_DATE.test(value)
    ? Date.parse(value) - Date.now()
    : /^\d+$/.test(value)
      ? Number(value) * 1000
      : Number.NaN;
  return Number.isFinite(ms) ? Math.max(0, ms) : undefined;
}

/**
 * Waits for a `Retry-After` header: a number of seconds or an HTTP date in
 * the format RFC 9110 requires servers to send. A missing or unreadable value
 * falls back to an exponential wait that doubles with each failed attempt,
 * because the date parser also accepts ordinary words and numbers.
 */
export function parseRetryAfterMs(
  header: string | null | undefined,
  attempt: number,
): number {
  return (
    retryAfterHeaderMs(header) ?? 200 * 2 ** Math.max(0, Math.floor(attempt))
  );
}

/** The slice of `fetch` a client uses; `globalThis.fetch` fits it. */
export type RestClientFetch = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body?: string | Uint8Array<ArrayBuffer> | FormData;
    redirect: "error";
    signal: AbortSignal;
  },
) => Response | Promise<Response>;

export interface RestClientRetry {
  /** Attempts for one request in total, the first one included. */
  readonly maxAttempts: number;
  /**
   * Statuses retried on a request that can be replayed. A status is never
   * retried when this is omitted and `retryOn` is not set.
   */
  readonly statuses?: readonly number[];
  /** Upper bound for one wait, a `Retry-After` value included. */
  readonly maxDelayMs?: number;
  /**
   * Send a request again when its connection failed before any response
   * arrived. Only a method in `methods` is ever resent this way, because the
   * server may have acted on a request it never answered. Default: true.
   */
  readonly retryNetworkErrors?: boolean;
  /**
   * Methods that may be sent again, after a dropped connection or a status in
   * `statuses`. Default: GET, HEAD, OPTIONS, PUT and DELETE.
   */
  readonly methods?: readonly string[];
  /** Replaces `statuses` as the rule for a failed response. */
  readonly retryOn?: (decision: RestRetryDecision) => boolean;
}

/** A non-2xx response, reduced to what classifying or retrying it needs. */
export interface RestResponseFailure {
  readonly status: number;
  readonly statusText: string;
  /** First `REST_ERROR_BODY_MAX_BYTES` bytes of the body, decoded. */
  readonly bodyText: string;
  /** The body parsed as JSON, or undefined when it is not JSON. */
  readonly parsed: unknown;
  readonly headers: Headers;
}

export interface RestRetryDecision extends RestResponseFailure {
  /**
   * True for a request marked `idempotent: true`, and otherwise for a method
   * in `retry.methods`. A request marked `idempotent: false` is never
   * replayable.
   */
  readonly replayable: boolean;
}

export interface RestClientConfig {
  readonly providerId: ProviderId;
  /** API origin, such as `https://api.example.com`. Every request stays on it. */
  readonly origin: string;
  readonly fetcher: RestClientFetch;
  /** Headers sent with every request, built per attempt so a key can rotate. */
  readonly headers: () => Record<string, string>;
  /** Deadline for one request, retries and waits included. */
  readonly timeoutMs: number;
  /** Longest 2xx body accepted. */
  readonly maxBodyBytes: number;
  /** Exact values scrubbed from every default error message. */
  readonly secrets?: readonly string[];
  /** Retries. A request is sent once when omitted. */
  readonly retry?: RestClientRetry;
  /** Turns a non-2xx response into the Provider's own error. */
  readonly classifyError: (failure: RestResponseFailure) => Error;
  /** Maps a failed connection or an expired deadline. `timedOut` is true when the deadline ended the request. */
  readonly onNetworkError?: (error: unknown, timedOut: boolean) => Error;
  /** Maps a 2xx body longer than the byte limit. */
  readonly onBodyLimitError?: (maxBytes: number) => Error;
}

export interface RestRequestOptions {
  /** Request method. Default: GET. */
  readonly method?: string;
  /** Request path, resolved against the configured origin. */
  readonly path: string;
  /** JSON request body. Sent with `Content-Type: application/json`. */
  readonly json?: unknown;
  /** Binary request body. Sent with `Content-Type: application/octet-stream` and `Content-Length`. */
  readonly bytes?: Uint8Array<ArrayBuffer>;
  /**
   * Multipart request body. It is sent as `formData` with no `Content-Type`
   * of its own, so `fetch` adds the boundary its encoding uses. A request
   * sends one body: `json`, `bytes` or `formData`.
   */
  readonly formData?: FormData;
  /** Extra headers. A same-named header replaces one from the configuration. */
  readonly headers?: Record<string, string>;
  /** Ends the request when it aborts. */
  readonly signal?: AbortSignal;
  /** Deadline for this request, retries and waits included. Default: the configured `timeoutMs`. */
  readonly timeoutMs?: number;
  /** Longest 2xx body accepted for this request. Default: the configured `maxBodyBytes`. */
  readonly maxBodyBytes?: number;
  /** False sends this request once, whatever fails. */
  readonly retry?: boolean;
  /**
   * Marks a request as safe to send again after a status in `retry.statuses`,
   * for a method that `retry.methods` leaves out. A dropped connection never
   * resends such a request. `false` keeps a method in `retry.methods` from
   * being sent again after a status.
   */
  readonly idempotent?: boolean;
}

/** A 2xx response whose body has not been read. */
export interface RestRawResponse extends ComposedAbortSignal {
  readonly response: Response;
}

export interface RestClient {
  /**
   * Sends a request and resolves with a 2xx response. The deadline keeps
   * running and the caller listener stays attached until `dispose` is called,
   * so a streamed body stays bounded by the same deadline as its headers.
   */
  requestRaw(opts: RestRequestOptions): Promise<RestRawResponse>;
  /** Reads a 2xx body as JSON. An empty or malformed body fails with a 502 infra error. */
  json<T>(opts: RestRequestOptions): Promise<T>;
  /** Reads a 2xx body as text. */
  text(opts: RestRequestOptions): Promise<string>;
  /** Reads a 2xx body as bytes. */
  bytes(opts: RestRequestOptions): Promise<Uint8Array<ArrayBuffer>>;
}

/**
 * A failure of the connection itself, before or after the headers arrived.
 * It never leaves the client: the sender maps it to the Provider's error.
 */
class TransportFailure extends Error {
  /** The error the connection threw. */
  readonly cause: unknown;
  /** True once the headers arrived, so the request must not be resent. */
  readonly responded: boolean;

  constructor(cause: unknown, responded: boolean) {
    super("The connection failed before the request completed");
    this.name = "TransportFailure";
    this.cause = cause;
    this.responded = responded;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

/** The caller's own abort reason, so an `AbortError` reaches the caller as fetch would throw it. */
function abortOf(providerId: ProviderId, signal: AbortSignal): Error {
  const reason: unknown = signal.reason;
  return reason instanceof Error
    ? reason
    : new ProviderAdapterError(providerId, "infra", "Request aborted", 499);
}

export function createRestClient(cfg: RestClientConfig): RestClient {
  const { providerId } = cfg;
  const secrets = cfg.secrets ?? [];
  const retry = cfg.retry;
  const retryMethods = new Set(retry?.methods ?? DEFAULT_RETRY_METHODS);
  const redact = (text: string): string => redactSensitiveText(text, secrets);

  let origin: string | undefined;
  try {
    const parsed = new URL(cfg.origin);
    // A Provider credential never travels over plain http, and an origin
    // with embedded credentials is refused outright.
    if (parsed.protocol === "https:" && !parsed.username && !parsed.password) {
      origin = parsed.origin;
    }
  } catch {
    // An origin that is not a URL is refused below.
  }
  if (origin === undefined) {
    throw new ProviderAdapterError(
      providerId,
      "setup",
      "Invalid API origin",
      400,
    );
  }

  const offOrigin = (): Error =>
    new ProviderAdapterError(
      providerId,
      "setup",
      "Request path leaves the pinned API origin",
      400,
    );

  /** Resolves a request path and refuses anything that leaves the origin. */
  const target = (path: string): string => {
    let url: URL;
    try {
      url = new URL(path, cfg.origin);
    } catch {
      throw offOrigin();
    }
    if (url.origin !== origin || url.username !== "" || url.password !== "") {
      throw offOrigin();
    }
    return url.href;
  };

  const limitError = (maxBytes: number): Error =>
    cfg.onBodyLimitError
      ? cfg.onBodyLimitError(maxBytes)
      : new ProviderAdapterError(
          providerId,
          "infra",
          redact(`Response exceeded the ${maxBytes} byte limit`),
          502,
        );

  const networkError = (error: unknown, timedOut: boolean): Error => {
    if (cfg.onNetworkError) return cfg.onNetworkError(error, timedOut);
    if (timedOut) {
      return new ProviderAdapterError(
        providerId,
        "infra",
        "Request timed out",
        504,
      );
    }
    const detail = error instanceof Error ? error.message : String(error);
    return new ProviderAdapterError(
      providerId,
      "infra",
      redact(`Request failed: ${detail}`),
      502,
    );
  };

  /**
   * Merges configuration and request headers, then adds the headers a body
   * needs. A request header replaces a configured one of the same name,
   * whatever the case, because `fetch` would otherwise send both.
   */
  const buildHeaders = (opts: RestRequestOptions): Record<string, string> => {
    const headers: Record<string, string> = { ...cfg.headers() };
    for (const [name, value] of Object.entries(opts.headers ?? {})) {
      for (const existing of Object.keys(headers)) {
        if (existing.toLowerCase() === name.toLowerCase()) {
          delete headers[existing];
        }
      }
      headers[name] = value;
    }
    const has = (name: string): boolean =>
      Object.keys(headers).some((key) => key.toLowerCase() === name);
    if (opts.bytes !== undefined) {
      if (!has("content-type"))
        headers["Content-Type"] = "application/octet-stream";
      if (!has("content-length")) {
        headers["Content-Length"] = String(opts.bytes.byteLength);
      }
    } else if (opts.json !== undefined && !has("content-type")) {
      headers["Content-Type"] = "application/json";
    }
    // A form is left unlabelled: fetch adds the boundary of the encoding it uses.
    return headers;
  };

  const resendable = (method: string): boolean =>
    retry !== undefined &&
    retry.retryNetworkErrors !== false &&
    retryMethods.has(method);

  const retryStatus = (
    failure: RestResponseFailure,
    replayable: boolean,
  ): boolean =>
    retry?.retryOn
      ? retry.retryOn({ ...failure, replayable })
      : replayable && (retry?.statuses ?? []).includes(failure.status);

  /**
   * Waits before a retry. False when the wait would end at or past the
   * deadline. A caller abort ends the wait with the caller's own error, so
   * the raw reason of a signal never escapes from inside a catch block.
   */
  const pause = async (
    waitMs: number,
    signal: AbortSignal | undefined,
    startedAt: number,
    timeoutMs: number,
  ): Promise<boolean> => {
    const capped =
      retry?.maxDelayMs === undefined
        ? waitMs
        : Math.min(waitMs, retry.maxDelayMs);
    if (Date.now() - startedAt + capped >= timeoutMs) return false;
    try {
      await sleep(capped, signal);
    } catch (error) {
      throw signal?.aborted ? abortOf(providerId, signal) : error;
    }
    return true;
  };

  /** Reads the body of a non-2xx response. One that cannot be read still carries its status. */
  const readFailure = async (
    response: Response,
    signal: AbortSignal,
  ): Promise<RestResponseFailure> => {
    let bytes = new Uint8Array(0);
    try {
      bytes = (
        await readBodyPrefix(response, REST_ERROR_BODY_MAX_BYTES, signal)
      ).bytes;
    } catch (error) {
      if (signal.aborted) throw new TransportFailure(error, true);
    }
    const bodyText = utf8Decoder.decode(bytes);
    return {
      status: response.status,
      statusText: response.statusText,
      bodyText,
      parsed: parseJson(bodyText),
      headers: response.headers,
    };
  };

  /**
   * Reads a buffered 2xx body. It stays apart from `readBoundedBytes` because
   * the two failures have to leave differently: a body that fails to read is
   * wrapped as a transport failure, so `onNetworkError` maps it and the
   * request is never resent, while a body past the limit throws the limit
   * error as it is, which must not be reported as a failed connection.
   */
  const readBody = async (
    raw: RestRawResponse,
    maxBytes: number,
  ): Promise<Uint8Array<ArrayBuffer>> => {
    if (declaredPastLimit(raw.response, maxBytes)) throw limitError(maxBytes);
    let prefix: BodyPrefix;
    try {
      prefix = await readBodyPrefix(raw.response, maxBytes, raw.signal);
    } catch (error) {
      throw new TransportFailure(error, true);
    }
    if (prefix.truncated) throw limitError(maxBytes);
    return prefix.bytes;
  };

  /** Hands a 2xx response to the caller with its deadline still running. */
  const handoff = (raw: RestRawResponse): Promise<RestRawResponse> =>
    Promise.resolve(raw);

  /**
   * Sends a request until a 2xx response arrives, then hands it to `consume`.
   * A consumer that returns `raw` itself takes over its deadline and listener.
   */
  const send = async <T>(
    opts: RestRequestOptions,
    consume: (raw: RestRawResponse) => Promise<T>,
  ): Promise<T> => {
    const url = target(opts.path);
    const given = [opts.json, opts.bytes, opts.formData].filter(
      (part) => part !== undefined,
    ).length;
    if (given > 1) {
      throw new TypeError(
        "A request sends either json, bytes or formData, not two of them",
      );
    }
    const method = (opts.method ?? "GET").toUpperCase();
    const timeoutMs = opts.timeoutMs ?? cfg.timeoutMs;
    const replayable = opts.idempotent ?? retryMethods.has(method);
    const retries = opts.retry === false ? undefined : retry;
    const startedAt = Date.now();
    // One body serves every attempt, so a retry sends exactly what the first attempt sent.
    const body =
      opts.json !== undefined
        ? JSON.stringify(opts.json)
        : (opts.bytes ?? opts.formData);

    for (let attempt = 0; ; attempt += 1) {
      const remaining = timeoutMs - (Date.now() - startedAt);
      const composed = composeAbortSignal(remaining, opts.signal);
      let handedOff = false;
      try {
        composed.signal.throwIfAborted();
        if (remaining <= 0) {
          // The deadline is over before this attempt could start, which is
          // what a backoff that ends late leaves behind. Nothing is built or
          // sent, and the request fails as the timeout it already is.
          throw networkError(
            new DOMException("Request timed out", "TimeoutError"),
            true,
          );
        }
        const headers = buildHeaders(opts);
        let response: Response;
        try {
          response = await cfg.fetcher(url, {
            method,
            headers,
            ...(body !== undefined ? { body } : {}),
            redirect: "error",
            signal: composed.signal,
          });
        } catch (error) {
          throw new TransportFailure(error, false);
        }
        if (response.ok) {
          const raw: RestRawResponse = {
            response,
            signal: composed.signal,
            timedOut: () => composed.timedOut(),
            dispose: () => composed.dispose(),
          };
          const result = await consume(raw);
          handedOff = Object.is(result, raw);
          return result;
        }
        const failure = await readFailure(response, composed.signal);
        const waitMs = parseRetryAfterMs(
          failure.headers.get("Retry-After"),
          attempt,
        );
        if (
          retries !== undefined &&
          attempt + 1 < retries.maxAttempts &&
          retryStatus(failure, replayable) &&
          (await pause(waitMs, opts.signal, startedAt, timeoutMs))
        ) {
          continue;
        }
        throw cfg.classifyError(failure);
      } catch (error) {
        // A caller that gave up is told so, whatever else failed at the same time.
        if (opts.signal?.aborted) throw abortOf(providerId, opts.signal);
        if (error instanceof TransportFailure) {
          if (
            !error.responded &&
            // A request whose own deadline ended it is never sent again.
            !composed.timedOut() &&
            attempt + 1 < (retries?.maxAttempts ?? 0) &&
            resendable(method) &&
            (await pause(
              parseRetryAfterMs(null, attempt),
              opts.signal,
              startedAt,
              timeoutMs,
            ))
          ) {
            continue;
          }
          throw networkError(error.cause, composed.timedOut());
        }
        throw error;
      } finally {
        if (!handedOff) composed.dispose();
      }
    }
  };

  return {
    requestRaw: (opts) => send(opts, handoff),
    text: (opts) =>
      send(opts, async (raw) =>
        utf8Decoder.decode(
          await readBody(raw, opts.maxBodyBytes ?? cfg.maxBodyBytes),
        ),
      ),
    bytes: (opts) =>
      send(opts, (raw) => readBody(raw, opts.maxBodyBytes ?? cfg.maxBodyBytes)),
    json: <T>(opts: RestRequestOptions) =>
      send(opts, async (raw) => {
        const text = utf8Decoder.decode(
          await readBody(raw, opts.maxBodyBytes ?? cfg.maxBodyBytes),
        );
        try {
          return JSON.parse(text) as T;
        } catch {
          throw new ProviderAdapterError(
            providerId,
            "infra",
            "Response body is not valid JSON",
            502,
          );
        }
      }),
  };
}
