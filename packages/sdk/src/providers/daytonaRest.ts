/**
 * Pure REST transport for Daytona on the shared `restClient` core.
 *
 * The control plane is pinned to `https://app.daytona.io/api` and the toolbox
 * daemon of one sandbox is reached through the proxy URL the control plane
 * issued for it, validated before any credential is attached. Every wire
 * detail here was verified against the installed vendor SDK 0.241.0 source
 * (`@daytona/api-client` and `@daytona/toolbox-api-client`):
 *
 * - Control plane: `POST /sandbox`, `GET /sandbox/{id}`, `GET /sandbox`,
 *   `DELETE /sandbox/{id}`, `POST /sandbox/{id}/ttl/{minutes}`,
 *   `POST /sandbox/{id}/last-activity`,
 *   `GET /sandbox/{id}/ports/{port}/preview-url`,
 *   `GET /sandbox/{id}/ports/{port}/signed-preview-url`,
 *   `POST /sandbox/{id}/public/{isPublic}` and
 *   `GET /sandbox/{id}/toolbox-proxy-url`.
 * - Toolbox, under `<toolboxProxyUrl>/<sandboxId>`: `POST /process/session`,
 *   `POST /process/session/{sid}/exec`,
 *   `GET /process/session/{sid}/command/{cid}`,
 *   `GET /process/session/{sid}/command/{cid}/logs`,
 *   `DELETE /process/session/{sid}`, `POST /process/execute`,
 *   `POST /files/bulk-upload` (multipart form), `POST /files/bulk-download`
 *   (multipart reply) and `POST /files/folder?path=&mode=`.
 * - Auth is `Authorization: Bearer <apiKey>` on both planes, an SDK create
 *   always labels the sandbox `code-toolbox-language: python`, a custom
 *   image create sends `buildInfo.dockerfileContent` of `FROM <image>`, and
 *   an `ephemeral` create maps to `autoDeleteInterval: 0`.
 *
 * Zero runtime dependencies and web APIs only, so the module runs on Node
 * 20.0, Bun, Convex actions and Cloudflare Workers.
 */
import { redactSensitiveText } from "../redaction.js";
import { ProviderAdapterError } from "./adapter.js";
import {
  createRestClient,
  readBoundedBytes,
  type RestClient,
  type RestClientFetch,
} from "./restClient.js";
import type {
  DaytonaClientLike,
  DaytonaFsLike,
  DaytonaProcessLike,
  DaytonaSandboxLike,
} from "./daytona.js";

/** The one API origin every control-plane request stays on. */
export const DAYTONA_CONTROL_ORIGIN = "https://app.daytona.io";
const CONTROL_API = "/api";
/**
 * SDK generation the toolbox daemon is told it is serving, the same
 * `X-Daytona-SDK-Version` header the vendor SDK sends on every request.
 */
const DAYTONA_SDK_VERSION = "0.241.0";
/**
 * Deadline for one control-plane request. The vendor SDK set no per-request
 * deadline at all and gave its own create call a 60 second budget, so 60 s
 * never cuts a call the SDK allowed. Control-plane samples on 2026-12-31,
 * docs/research/provider-request-timings.md: 8 sandbox deletes slowest
 * 852 ms, 8 sandbox GETs after delete slowest 878 ms, 6 signed preview
 * calls slowest 494 ms, 6 TTL calls slowest 526 ms. The create POST and
 * its wait carry the create's own one-deadline budget instead.
 */
const CONTROL_TIMEOUT_MS = 60_000;
/**
 * Deadline for one toolbox request that carries no timeout of its own.
 * Toolbox samples on 2026-12-31, docs/research/provider-request-timings.md:
 * 8 session creates slowest 300 ms, 20 command GETs slowest 836 ms,
 * 8 session deletes slowest 1,428 ms. The small stderr read an exec makes
 * after its command keeps this limit (a same-size 64 KiB whole download
 * took 2,711 ms at most, 6 samples, body included); a whole file
 * download carries DOWNLOAD_FILE_TIMEOUT_MS instead.
 */
const TOOLBOX_TIMEOUT_MS = 60_000;
/**
 * Deadline for a `/process/execute` whose caller set no command timeout.
 * The slowest of 53 process execute requests on 2026-12-31,
 * docs/research/provider-request-timings.md, request start to response
 * headers, was 1,137 ms; the window exists for commands longer than any
 * sampled.
 */
const EXEC_DEFAULT_TIMEOUT_MS = 120_000;
/** Client-side slack the vendor SDK added on top of an exec deadline. */
const EXEC_TIMEOUT_BUFFER_MS = 5_000;
/**
 * Default deadline for a session log follow loop whose caller set none. The
 * follow's polls, 20 session command GETs on 2026-12-31,
 * docs/research/provider-request-timings.md, were slowest 836 ms; this
 * budget covers a whole loop of them, not one poll.
 */
const DEFAULT_FOLLOW_TIMEOUT_MS = 120_000;
/** Gap between state polls, the vendor SDK's own polling cadence. */
const POLL_INTERVAL_MS = 1_000;
/**
 * Upload deadlines scale with payload size at this base and per-MiB rate;
 * downloads carry their own whole-file deadline (DOWNLOAD_FILE_TIMEOUT_MS)
 * instead. Upload samples on 2026-12-31,
 * docs/research/provider-request-timings.md: 7 bulk uploads slowest
 * 2,658 ms to headers, 64 KiB writes slowest 1,487 ms (6, body included);
 * one 6 MiB write took 2,967 ms (1 sample).
 */
const TRANSFER_BASE_TIMEOUT_MS = 120_000;
const TRANSFER_TIMEOUT_MS_PER_MIB = 1_500;
/**
 * Default deadline for one whole file download, headers and body
 * together, covering `readFile` and `downloadArchive`; the vendor SDK
 * 0.241.0 this transport replaced allowed 30 minutes by default. The
 * second live run on 2026-12-31 (docs/research/provider-request-timings.md),
 * on a slower connection, read 1 MiB in 23,411 ms at worst, so the
 * permitted 25 MiB needs about 585 s at that rate: 600 s only just
 * covers the slowest rate measured, and a slower connection can still
 * outrun it. Bulk downloads to headers were slowest 1,000 ms (15).
 */
const DOWNLOAD_FILE_TIMEOUT_MS = 600_000;
/** Longest control-plane JSON reply accepted. */
const MAX_CONTROL_REPLY_BYTES = 4 * 1024 * 1024;
/** Longest toolbox JSON reply accepted (session logs carry command output). */
const MAX_TOOLBOX_JSON_BYTES = 16 * 1024 * 1024;
/**
 * Longest single-file download accepted: the public relay cap plus the
 * multipart framing and one error part around it.
 */
const MAX_DOWNLOAD_BYTES = 25 * 1024 * 1024 + 1024 * 1024;
/** Longest 2xx reply read from the upload, folder and delete endpoints. */
const MAX_BRIEF_REPLY_BYTES = 64 * 1024;
/**
 * Daytona's own domain: the vendor SDK pins `app.daytona.io` as its default
 * control plane, and its own network allowlist example is `*.daytona.io`, so
 * a toolbox host outside this domain never receives the API key.
 */
const DAYTONA_DOMAIN = "daytona.io";
/** A host label per RFC 1123: letters, digits and inner hyphens only. */
const DNS_LABEL = /^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/;
/** One IPv4 label: decimal digits only. */
const IPV4_LABEL = /^\d{1,3}$/;

const utf8Decoder = new TextDecoder();
const utf8Encoder = new TextEncoder();

export type DaytonaFetch = RestClientFetch;

/** The error names the vendor SDK derives from an HTTP status. */
const STATUS_ERROR_NAMES: Record<number, string> = {
  400: "DaytonaValidationError",
  401: "DaytonaAuthenticationError",
  403: "DaytonaAuthorizationError",
  404: "DaytonaNotFoundError",
  408: "DaytonaTimeoutError",
  409: "DaytonaConflictError",
  410: "DaytonaGoneError",
  422: "DaytonaUnprocessableEntityError",
  429: "DaytonaRateLimitError",
  500: "DaytonaInternalServerError",
  502: "DaytonaBadGatewayError",
  503: "DaytonaServiceUnavailableError",
  504: "DaytonaTimeoutError",
};

function record(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function daytonaError(message: string, status?: number): Error {
  const error = new Error(message);
  error.name =
    (status !== undefined && STATUS_ERROR_NAMES[status]) || "DaytonaError";
  Object.assign(error, { statusCode: status });
  return error;
}

/**
 * Builds the error a non-2xx response maps to, mirroring the vendor SDK's
 * `createDaytonaError`: the body's `message` (or string `error`) wins, the
 * error carries the HTTP status as `statusCode`, and the API key is scrubbed
 * from everything that leaves the client.
 */
function classifyHttpError(
  redact: (text: string) => string,
): (failure: { status: number; statusText: string; parsed: unknown }) => Error {
  return ({ status, statusText, parsed }) => {
    const body = record(parsed);
    const raw =
      typeof body.message === "string" && body.message
        ? body.message
        : typeof body.error === "string" && body.error
          ? body.error
          : statusText || `HTTP ${status}`;
    const code =
      typeof body.code === "string"
        ? body.code
        : typeof body.error_code === "string"
          ? body.error_code
          : undefined;
    const error = daytonaError(redact(raw), status);
    if (code) Object.assign(error, { code: redact(code) });
    return error;
  };
}

/** Maps a failed connection or an expired deadline, with the key scrubbed. */
function networkErrorFactory(
  redact: (text: string) => string,
): (error: unknown, timedOut: boolean) => Error {
  return (error, timedOut) => {
    if (timedOut) {
      return daytonaError(
        "HTTP request timed out waiting for a response. This is a client-side deadline; any operation already started on the server may still be running.",
        408,
      );
    }
    const detail =
      error instanceof Error
        ? error.message
        : typeof error === "string"
          ? error
          : "connection failed";
    const connection = new Error(
      redact(`The connection failed before the request completed: ${detail}`),
    );
    connection.name = "DaytonaConnectionError";
    return connection;
  };
}

/** Deadline for a file transfer sized from its payload. */
function transferTimeoutMs(bytes: number): number {
  return (
    TRANSFER_BASE_TIMEOUT_MS +
    Math.ceil((bytes / (1024 * 1024)) * TRANSFER_TIMEOUT_MS_PER_MIB)
  );
}

/**
 * The gap between two polls of a loop the caller awaits. The timer keeps the
 * event loop alive until it settles, and a `signal` that aborts ends the
 * wait at once with the signal's reason after clearing the timer and
 * detaching its own listener. A signal that is already aborted rejects at
 * once and never registers a listener.
 */
function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason as Error);
  }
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

/**
 * Encodes an id for a hand-built toolbox URL as exactly one path segment.
 *
 * Ported from the vendor SDK's `pathSegment`: every character outside the
 * unreserved set is percent-encoded so the id cannot add segments, a query
 * or a fragment, and an id that is not a string, is empty or whitespace
 * only, is `.` or `..`, or holds an unpaired UTF-16 surrogate is rejected
 * before any request is made.
 */
export function daytonaPathSegment(value: string, name: string): string {
  if (typeof value !== "string") {
    throw daytonaError(`${name} must be a string`, 400);
  }
  if (isBlankSegment(value)) {
    throw daytonaError(`${name} must be a non-empty string`, 400);
  }
  if (value === "." || value === "..") {
    throw daytonaError(`${name} must not be '.' or '..'`, 400);
  }
  if (hasLoneSurrogate(value)) {
    throw daytonaError(`${name} must not contain a surrogate code point`, 400);
  }
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

// Python's `str.isspace()` set, the blank rule the vendor SDK uses.
const SEGMENT_SPACE = new Set([
  0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x1c, 0x1d, 0x1e, 0x1f, 0x20, 0x85, 0xa0,
  0x1680, 0x2000, 0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007,
  0x2008, 0x2009, 0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000,
]);

function isBlankSegment(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    if (!SEGMENT_SPACE.has(value.charCodeAt(index))) return false;
  }
  return true;
}

function hasLoneSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        index += 1;
        continue;
      }
      return true;
    }
    if (unit >= 0xdc00 && unit <= 0xdfff) return true;
  }
  return false;
}

export interface DaytonaToolboxTarget {
  /** The validated proxy origin every toolbox request stays on. */
  readonly origin: string;
  /** Base path prefix the proxy URL carried before the sandbox id segment. */
  readonly basePath: string;
}

/**
 * Validates a toolbox proxy URL issued by the control plane before the API
 * key is ever attached to it: `https:` only, no embedded userinfo, no query
 * or fragment, no non-default port, and a hostname that is a strictly
 * well-formed DNS name under Daytona's own domain. IP literals, leading,
 * trailing and doubled dots, and cross-host lookalikes are all refused.
 */
export function assertDaytonaToolboxTarget(
  rawUrl: string,
): DaytonaToolboxTarget {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw toolboxRefusal("Invalid Daytona toolbox proxy URL");
  }
  if (url.protocol !== "https:") {
    throw toolboxRefusal("Daytona toolbox proxy URL must use https");
  }
  if (url.username !== "" || url.password !== "") {
    throw toolboxRefusal(
      "Daytona toolbox proxy URL must not embed credentials",
    );
  }
  if (url.search !== "" || url.hash !== "") {
    throw toolboxRefusal(
      "Daytona toolbox proxy URL must not carry a query or fragment",
    );
  }
  if (url.port !== "") {
    throw toolboxRefusal("Daytona toolbox proxy URL must use the default port");
  }
  const host = url.hostname.toLowerCase();
  if (!host.endsWith(`.${DAYTONA_DOMAIN}`)) {
    throw toolboxRefusal(
      "Daytona toolbox proxy URL host is not a Daytona domain",
    );
  }
  // A trailing dot yields an empty last label; a doubled dot an inner one.
  const labels = host.split(".");
  if (labels.some((label) => label === "")) {
    throw toolboxRefusal(
      "Daytona toolbox proxy URL host is not a valid DNS name",
    );
  }
  for (const label of labels) {
    if (!DNS_LABEL.test(label)) {
      throw toolboxRefusal(
        "Daytona toolbox proxy URL host is not a valid DNS name",
      );
    }
    if (IPV4_LABEL.test(label)) {
      throw toolboxRefusal(
        "Daytona toolbox proxy URL host must not be an IP literal",
      );
    }
  }
  let basePath = url.pathname;
  if (basePath === "/") {
    basePath = "";
  } else if (basePath.endsWith("/")) {
    basePath = basePath.slice(0, -1);
  }
  return { origin: url.origin, basePath };
}

/**
 * The refusal of an untrusted toolbox proxy URL. It is already a Provider
 * error because it can surface from a lazy sandbox accessor that no adapter
 * classify wrapper surrounds.
 */
function toolboxRefusal(message: string): ProviderAdapterError {
  return new ProviderAdapterError("daytona", "setup", message, 400);
}

/**
 * Extracts the boundary of a multipart reply from its Content-Type. The
 * parameter name is anchored to the start of the header value or to a
 * preceding `;` or whitespace, so a lookalike parameter never matches, and
 * a quoted value may hold `;` before its closing quote.
 */
function extractMultipartBoundary(contentType: string | null): string | null {
  const match = /(?:^|[;\s])boundary\s*=\s*(?:"([^"]*)"|([^;\s]+))/i.exec(
    contentType ?? "",
  );
  if (!match) return null;
  return (match[1] ?? match[2] ?? "").trim() || null;
}

/** First index at or after `from` where `needle` occurs, or -1. */
function findBytes(
  haystack: Uint8Array,
  needle: Uint8Array,
  from: number,
  to?: number,
): number {
  const end = to ?? haystack.length;
  if (needle.length === 0) return from;
  for (let at = from; at + needle.length <= end; at += 1) {
    let matched = true;
    for (let index = 0; index < needle.length; index += 1) {
      if (haystack[at + index] !== needle[index]) {
        matched = false;
        break;
      }
    }
    if (matched) return at;
  }
  return -1;
}

export interface DaytonaMultipartPart {
  readonly name: string | undefined;
  readonly filename: string | undefined;
  readonly contentType: string | undefined;
  readonly data: Uint8Array;
}

/**
 * Parses a `multipart/form-data` reply body the way the vendor SDK does: the
 * parts are split on `--boundary`, each header block ends at the blank line,
 * and a part's data runs to the next boundary minus its trailing CRLF. Only
 * a delimiter that starts a line counts, one that is itself followed by a
 * line ending or the closing `--`, so a binary payload that happens to hold
 * the boundary bytes mid-line is never cut, and a reply that lost its
 * closing `--boundary--` delimiter or closed it with trailing data fails
 * closed instead of handing back corrupted bytes. A bulk-download reply
 * names its payload parts `file` and
 * its per-file failure parts `error`, whose JSON body carries `message` and
 * `statusCode`.
 */
export function parseDaytonaMultipart(
  body: Uint8Array,
  contentType: string | null,
): DaytonaMultipartPart[] {
  const boundary = extractMultipartBoundary(contentType);
  if (!boundary) return [];
  const dashBoundary = utf8Encoder.encode(`--${boundary}`);
  const headerSeparator = utf8Encoder.encode("\r\n\r\n");
  const CR = 0x0d;
  const LF = 0x0a;
  const DASH = 0x2d;
  const SPACE = 0x20;
  const TAB = 0x09;
  /** True when a position starts a line, so a delimiter may sit there. */
  const atLineStart = (at: number): boolean =>
    at === 0 || (at >= 2 && body[at - 2] === CR && body[at - 1] === LF);
  /** One delimiter of the frame: a part boundary or the closing `--`. */
  const delimiters: Array<{ at: number; closing: boolean }> = [];
  for (let at = 0; ;) {
    const index = findBytes(body, dashBoundary, at);
    if (index < 0) break;
    at = index + 1;
    if (!atLineStart(index)) continue;
    const after = index + dashBoundary.length;
    if (body[after] === DASH && body[after + 1] === DASH) {
      // RFC 2046: the closing delimiter may be followed only by linear
      // whitespace and its line ending, then the end of the body. Anything
      // else means the framing is corrupt, so the reply fails closed.
      let cursor = after + 2;
      while (body[cursor] === SPACE || body[cursor] === TAB) cursor += 1;
      if (body[cursor] === CR && body[cursor + 1] === LF) cursor += 2;
      else if (body[cursor] === LF) cursor += 1;
      if (cursor < body.length) {
        throw daytonaError(
          "Daytona multipart reply closed with a malformed boundary",
          502,
        );
      }
      delimiters.push({ at: index, closing: true });
      // The first closing delimiter ends the multipart body.
      break;
    }
    if ((body[after] === CR && body[after + 1] === LF) || body[after] === LF) {
      delimiters.push({ at: index, closing: false });
    }
  }
  if (!delimiters.some((delimiter) => delimiter.closing)) {
    throw daytonaError(
      "Daytona multipart reply carried no closing boundary",
      502,
    );
  }
  const parts: DaytonaMultipartPart[] = [];
  for (let index = 0; index < delimiters.length; index += 1) {
    const start = delimiters[index].at;
    if (delimiters[index].closing) break;
    const next = delimiters[index + 1];
    if (!next) continue;
    const headStart = start + dashBoundary.length;
    // The delimiter's own line ends in CRLF, or leniently in a lone LF.
    const headersAt =
      headStart +
      (body[headStart] === CR && body[headStart + 1] === LF ? 2 : 1);
    // The data runs to the CRLF that precedes the next delimiter.
    let partEnd = next.at - 2;
    if (partEnd < headersAt) partEnd = headersAt;
    const separator = findBytes(body, headerSeparator, headersAt, partEnd);
    if (separator < 0) continue;
    const headers = parsePartHeaders(
      utf8Decoder.decode(body.subarray(headersAt, separator)),
    );
    const disposition = headers["content-disposition"] ?? "";
    parts.push({
      name: dispositionParam(disposition, "name"),
      filename: dispositionParam(disposition, "filename"),
      contentType: headers["content-type"],
      data: body.subarray(separator + headerSeparator.length, partEnd),
    });
  }
  return parts;
}

function parsePartHeaders(text: string): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const line of text.split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon > 0) {
      headers[line.slice(0, colon).trim().toLowerCase()] = line
        .slice(colon + 1)
        .trim();
    }
  }
  return headers;
}

/**
 * Splits a header at the semicolons that sit outside double-quoted strings,
 * so a quoted value holding `;` or ` name=` stays one token.
 */
function splitDispositionTokens(disposition: string): string[] {
  const tokens: string[] = [];
  let start = 0;
  let inQuotes = false;
  let escaped = false;
  for (let at = 0; at < disposition.length; at += 1) {
    const char = disposition[at];
    if (escaped) {
      escaped = false;
    } else if (inQuotes && char === "\\") {
      escaped = true;
    } else if (char === '"') {
      inQuotes = !inQuotes;
    } else if (char === ";" && !inQuotes) {
      tokens.push(disposition.slice(start, at));
      start = at + 1;
    }
  }
  tokens.push(disposition.slice(start));
  return tokens;
}

/**
 * Reads one `Content-Disposition` parameter. The header is scanned token by
 * token at semicolons outside quoted strings, so `name` never matches inside
 * a quoted `filename` value. A quoted-string value may hold `;` and
 * backslash-escaped characters (`\"`, `\\`), which are unescaped, exactly as
 * RFC 2045 defines the token.
 */
function dispositionParam(
  disposition: string,
  param: string,
): string | undefined {
  for (const token of splitDispositionTokens(disposition)) {
    const match = new RegExp(
      `^\\s*${param}\\*?\\s*=\\s*(?:"((?:[^"\\\\]|\\\\[\\s\\S])*)"|(\\S.*))`,
      "i",
    ).exec(token);
    if (!match) continue;
    if (match[1] !== undefined) {
      return match[1].replace(/\\([\s\S])/g, "$1").trim();
    }
    return (match[2] ?? "").replace(/^"|"$/g, "").trim();
  }
  return undefined;
}

/**
 * The parsed JSON body of a 2xx reply, or an empty object on an empty body.
 * A caller that gives up is told so with a normalized error, never the raw
 * reason its signal carries, the same way readRawReply reports it.
 */
async function readJsonReply<T>(
  rest: RestClient,
  opts: {
    path: string;
    method?: string;
    json?: unknown;
    timeoutMs?: number;
    maxBodyBytes?: number;
    signal?: AbortSignal;
  },
): Promise<T> {
  let text: string;
  try {
    text = await rest.text({
      path: opts.path,
      ...(opts.method === undefined ? {} : { method: opts.method }),
      ...(opts.json === undefined ? {} : { json: opts.json }),
      ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
      ...(opts.signal ? { signal: opts.signal } : {}),
      maxBodyBytes: opts.maxBodyBytes ?? MAX_CONTROL_REPLY_BYTES,
    });
  } catch (error) {
    if (opts.signal?.aborted) {
      throw daytonaError("Daytona request aborted", 499);
    }
    throw error;
  }
  if (!text) return {} as T;
  try {
    return JSON.parse(text) as T;
  } catch {
    throw daytonaError("Response body is not valid JSON", 502);
  }
}

interface RawReply {
  readonly bytes: Uint8Array<ArrayBuffer>;
  readonly contentType: string | null;
}

/**
 * True for an error this module built itself, such as the byte-limit error of
 * a streamed body: it already carries a status and a redacted message, so it
 * is not re-mapped as a connection failure.
 */
function isOwnDaytonaError(error: unknown): boolean {
  return (
    error instanceof Error &&
    typeof (error as { statusCode?: unknown }).statusCode === "number"
  );
}

/**
 * Reads a 2xx body as bytes together with its Content-Type header. A caller
 * that gives up is told so with a normalized error, never the raw reason its
 * signal carries, and an unexpected failure of the body stream after the
 * headers arrived leaves through the same redaction net as every connection
 * error: a fresh redacted error with no raw `cause` attached.
 */
async function readRawReply(
  rest: RestClient,
  redact: (text: string) => string,
  opts: {
    path: string;
    method?: string;
    json?: unknown;
    formData?: FormData;
    headers?: Record<string, string>;
    timeoutMs?: number;
    maxBodyBytes?: number;
    signal?: AbortSignal;
  },
): Promise<RawReply> {
  let raw: Awaited<ReturnType<typeof rest.requestRaw>> | undefined;
  try {
    raw = await rest.requestRaw({
      path: opts.path,
      ...(opts.method === undefined ? {} : { method: opts.method }),
      ...(opts.json === undefined ? {} : { json: opts.json }),
      ...(opts.formData === undefined ? {} : { formData: opts.formData }),
      ...(opts.headers === undefined ? {} : { headers: opts.headers }),
      ...(opts.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
      ...(opts.signal === undefined ? {} : { signal: opts.signal }),
    });
    const bytes = await readBoundedBytes(
      raw.response,
      opts.maxBodyBytes ?? MAX_TOOLBOX_JSON_BYTES,
      () => daytonaError("Response exceeded the byte limit", 502),
      raw.signal,
    );
    return { bytes, contentType: raw.response.headers.get("Content-Type") };
  } catch (error) {
    if (opts.signal?.aborted) {
      throw daytonaError("Daytona request aborted", 499);
    }
    if (raw?.timedOut()) {
      throw daytonaError(
        "HTTP request timed out waiting for a response. This is a client-side deadline; any operation already started on the server may still be running.",
        408,
      );
    }
    if (raw !== undefined && !isOwnDaytonaError(error)) {
      // The body stream failed after the headers arrived: an unexpected
      // failure, or one whose `cause` chain could carry the API key, is
      // mapped to a fresh redacted connection error.
      throw networkErrorFactory(redact)(error, false);
    }
    if (error instanceof Error) {
      const detail = redact(error.message);
      if (detail !== error.message) error.message = detail;
    }
    throw error;
  } finally {
    raw?.dispose();
  }
}

interface SandboxDto {
  id?: string;
  name?: string;
  state?: string;
  labels?: Record<string, string>;
  toolboxProxyUrl?: string;
  errorReason?: string;
  cpu?: number;
  memory?: number;
}

function assertDtoId(dto: SandboxDto): string {
  if (typeof dto.id !== "string" || !dto.id) {
    throw daytonaError("Daytona reply carried no sandbox id", 502);
  }
  return dto.id;
}

interface ToolboxDeps {
  readonly apiKey: string;
  readonly fetcher: DaytonaFetch;
  readonly proxyUrl: string;
  readonly sandboxId: string;
  readonly redact: (text: string) => string;
}

/** One toolbox transport for one sandbox, built once and reused. */
interface Toolbox {
  readonly rest: RestClient;
  /** Toolbox request path: any base path, the sandbox id, then the route. */
  path(route: string): string;
}

function buildToolbox(deps: ToolboxDeps): Toolbox {
  const target = assertDaytonaToolboxTarget(deps.proxyUrl);
  const sandboxSegment = daytonaPathSegment(deps.sandboxId, "sandboxId");
  const rest = createRestClient({
    providerId: "daytona",
    origin: target.origin,
    fetcher: deps.fetcher,
    headers: () => ({
      Authorization: `Bearer ${deps.apiKey}`,
      // The daemon keys its wire format on the generation of its caller.
      "X-Daytona-SDK-Version": DAYTONA_SDK_VERSION,
    }),
    timeoutMs: TOOLBOX_TIMEOUT_MS,
    maxBodyBytes: MAX_TOOLBOX_JSON_BYTES,
    secrets: [deps.apiKey],
    // Only reads are replayed: an exec or upload the daemon may already have
    // acted on is never sent again.
    retry: {
      maxAttempts: 3,
      methods: ["GET"],
      statuses: [429, 500, 502, 503, 504],
    },
    classifyError: classifyHttpError(deps.redact),
    onNetworkError: networkErrorFactory(deps.redact),
  });
  return {
    rest,
    path: (route: string) => `${target.basePath}/${sandboxSegment}${route}`,
  };
}

export interface DaytonaSessionLogsFollow {
  /** Deadline for the follow loop, which streams deltas until the command exits. */
  readonly followTimeoutMs?: number;
  /** Ends the follow loop when it aborts. */
  readonly signal?: AbortSignal;
}

interface CommandDto {
  exitCode?: number;
}

interface SessionCommandLogsDto {
  output?: string;
  stdout?: string;
  stderr?: string;
}

/** The 3-byte stream marker the daemon prefixes to a stdout log chunk. */
const STDOUT_LOG_MARKER = new Uint8Array([0x01, 0x01, 0x01]);
/** The 3-byte stream marker the daemon prefixes to a stderr log chunk. */
const STDERR_LOG_MARKER = new Uint8Array([0x02, 0x02, 0x02]);

/** Concatenates byte chunks into one array. */
function concatBytes(chunks: Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Splits the plain-text session log body the toolbox daemon streams when it
 * does not answer JSON: every chunk is prefixed with the 3-byte marker
 * `0x01 0x01 0x01` for stdout or `0x02 0x02 0x02` for stderr, and a body
 * with no marker at all is plain output, so all of it is stdout.
 */
export function demuxSessionLogs(bytes: Uint8Array): {
  stdout: string;
  stderr: string;
} {
  const stdout: Uint8Array[] = [];
  const stderr: Uint8Array[] = [];
  let target = stdout;
  let at = 0;
  for (;;) {
    const stdoutAt = findBytes(bytes, STDOUT_LOG_MARKER, at);
    const stderrAt = findBytes(bytes, STDERR_LOG_MARKER, at);
    const next =
      stdoutAt < 0
        ? stderrAt
        : stderrAt < 0
          ? stdoutAt
          : Math.min(stdoutAt, stderrAt);
    if (next < 0) {
      if (at < bytes.length) target.push(bytes.subarray(at));
      break;
    }
    if (next > at) target.push(bytes.subarray(at, next));
    target = bytes[next] === STDOUT_LOG_MARKER[0] ? stdout : stderr;
    at = next + STDOUT_LOG_MARKER.length;
  }
  return {
    stdout: utf8Decoder.decode(concatBytes(stdout)),
    stderr: utf8Decoder.decode(concatBytes(stderr)),
  };
}

/** True when a reply's Content-Type says its body is JSON. */
function isJsonContentType(contentType: string | null): boolean {
  const mediaType =
    (contentType ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

function buildDaytonaProcess(
  toolbox: Toolbox,
  redact: (text: string) => string,
): DaytonaProcessLike {
  const rest = toolbox.rest;
  const commandPath = (sessionId: string, commandId: string): string =>
    `${toolbox.path("/process/session")}/${daytonaPathSegment(sessionId, "sessionId")}/command/${daytonaPathSegment(commandId, "commandId")}`;

  const getSessionCommand = async (
    sessionId: string,
    commandId: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<CommandDto> =>
    readJsonReply<CommandDto>(rest, {
      path: commandPath(sessionId, commandId),
      ...(opts?.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
      ...(opts?.signal ? { signal: opts.signal } : {}),
    });

  const getLogsSnapshot = async (
    sessionId: string,
    commandId: string,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<SessionCommandLogsDto> => {
    const { bytes, contentType } = await readRawReply(rest, redact, {
      path: `${commandPath(sessionId, commandId)}/logs`,
      // The daemon answers JSON or its raw demuxed stream, and its
      // Content-Type says which.
      headers: { Accept: "application/json,text/plain" },
      ...(opts?.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
      ...(opts?.signal ? { signal: opts.signal } : {}),
      maxBodyBytes: MAX_TOOLBOX_JSON_BYTES,
    });
    if (isJsonContentType(contentType)) {
      const text = utf8Decoder.decode(bytes);
      if (!text) return {};
      try {
        return JSON.parse(text) as SessionCommandLogsDto;
      } catch {
        throw daytonaError("Response body is not valid JSON", 502);
      }
    }
    return demuxSessionLogs(bytes);
  };

  /**
   * Streams stdout and stderr deltas while a session command runs, over plain
   * HTTP: the command status and its accumulated logs are polled together,
   * and once an exit is observed one last log read is guaranteed complete.
   * Every poll, and the wait between polls, is bounded by the deadline and
   * stopped by the signal of the caller that owns the loop.
   */
  const followLogs = async (
    sessionId: string,
    commandId: string,
    onStdout?: (chunk: string) => void,
    onStderr?: (chunk: string) => void,
    follow?: DaytonaSessionLogsFollow,
  ): Promise<void> => {
    const deadline =
      Date.now() + (follow?.followTimeoutMs ?? DEFAULT_FOLLOW_TIMEOUT_MS);
    const signal = follow?.signal;
    /** Whatever is left of the loop's own deadline, never less than 1 ms. */
    const remaining = (): number => Math.max(1, deadline - Date.now());
    const pollOpts = (): { timeoutMs: number; signal?: AbortSignal } => ({
      timeoutMs: remaining(),
      ...(signal ? { signal } : {}),
    });
    let stdoutLength = 0;
    let stderrLength = 0;
    const deliver = (logs: SessionCommandLogsDto): void => {
      const stdout = logs.stdout ?? "";
      const stderr = logs.stderr ?? "";
      if (stdout.length > stdoutLength && onStdout) {
        onStdout(stdout.slice(stdoutLength));
      }
      if (stderr.length > stderrLength && onStderr) {
        onStderr(stderr.slice(stderrLength));
      }
      stdoutLength = stdout.length;
      stderrLength = stderr.length;
    };
    for (;;) {
      if (signal?.aborted) {
        throw daytonaError("Daytona session command logs follow aborted", 499);
      }
      const command = await getSessionCommand(sessionId, commandId, pollOpts());
      if (command.exitCode !== undefined) {
        // An exit guarantees the log buffer already holds every final byte,
        // so the last snapshot is read after the exit is observed.
        deliver(await getLogsSnapshot(sessionId, commandId, pollOpts()));
        return;
      }
      // The status poll may itself have spent the deadline: the logs read
      // the loop no longer has budget for is never sent.
      if (Date.now() >= deadline) {
        throw daytonaError(
          "Daytona session command logs follow timed out",
          408,
        );
      }
      deliver(await getLogsSnapshot(sessionId, commandId, pollOpts()));
      if (Date.now() >= deadline) {
        throw daytonaError(
          "Daytona session command logs follow timed out",
          408,
        );
      }
      try {
        await sleep(
          Math.min(POLL_INTERVAL_MS, Math.max(1, deadline - Date.now())),
          signal,
        );
      } catch {
        // The signal ended the wait: the loop stops with the same
        // normalized error its head reports.
        throw daytonaError("Daytona session command logs follow aborted", 499);
      }
      // The wait may have spent the deadline: never poll past it.
      if (Date.now() >= deadline) {
        throw daytonaError(
          "Daytona session command logs follow timed out",
          408,
        );
      }
    }
  };

  return {
    async executeCommand(
      command: string,
      cwd?: string,
      env?: Record<string, string>,
      timeout?: number,
      opts?: { signal?: AbortSignal },
    ): Promise<{
      exitCode: number;
      result: string;
      artifacts?: { stdout?: string };
    }> {
      const bounded = timeout !== undefined && timeout > 0;
      const response = await readJsonReply<{
        exitCode?: number;
        code?: number;
        result?: string;
      }>(rest, {
        path: toolbox.path("/process/execute"),
        method: "POST",
        // The daemon terminates the command itself when the body timeout
        // elapses, and the client waits the deadline plus the vendor's slack.
        json: {
          command,
          ...(cwd ? { cwd } : {}),
          ...(env && Object.keys(env).length ? { envs: env } : {}),
          ...(bounded ? { timeout } : {}),
        },
        timeoutMs: bounded
          ? timeout * 1000 + EXEC_TIMEOUT_BUFFER_MS
          : EXEC_DEFAULT_TIMEOUT_MS,
        ...(opts?.signal ? { signal: opts.signal } : {}),
        maxBodyBytes: MAX_TOOLBOX_JSON_BYTES,
      });
      const result = response.result ?? "";
      return {
        // The daemon reports the exit as `code` when it reports no
        // `exitCode`, the same fallback the vendor SDK's Process takes.
        exitCode: response.exitCode ?? response.code ?? 0,
        result,
        artifacts: { stdout: result },
      };
    },

    async createSession(
      sessionId: string,
      signal?: AbortSignal,
    ): Promise<void> {
      await readJsonReply(rest, {
        path: toolbox.path("/process/session"),
        method: "POST",
        json: { sessionId },
        maxBodyBytes: MAX_BRIEF_REPLY_BYTES,
        ...(signal ? { signal } : {}),
      });
    },

    async executeSessionCommand(
      sessionId: string,
      req: { command: string; runAsync?: boolean },
      timeout?: number,
      signal?: AbortSignal,
    ): Promise<{
      cmdId?: string;
      stdout?: string;
      stderr?: string;
      exitCode?: number;
    }> {
      const response = await readJsonReply<{
        cmdId?: string;
        stdout?: string;
        stderr?: string;
        exitCode?: number;
      }>(rest, {
        path: `${toolbox.path("/process/session")}/${daytonaPathSegment(sessionId, "sessionId")}/exec`,
        method: "POST",
        json: {
          command: req.command,
          ...(req.runAsync ? { runAsync: true } : {}),
        },
        // The vendor SDK gave the exec POST exactly the caller's deadline.
        ...(timeout && timeout > 0 ? { timeoutMs: timeout * 1000 } : {}),
        ...(signal ? { signal } : {}),
        maxBodyBytes: MAX_TOOLBOX_JSON_BYTES,
      });
      return {
        ...(response.cmdId !== undefined ? { cmdId: response.cmdId } : {}),
        stdout: response.stdout ?? "",
        stderr: response.stderr ?? "",
        exitCode: response.exitCode,
      };
    },

    async getSessionCommandLogs(
      sessionId: string,
      commandId: string,
      onStdout?: (chunk: string) => void,
      onStderr?: (chunk: string) => void,
      follow?: DaytonaSessionLogsFollow,
    ): Promise<void | { output?: string; stdout?: string; stderr?: string }> {
      if (!onStdout && !onStderr) {
        return getLogsSnapshot(sessionId, commandId);
      }
      await followLogs(sessionId, commandId, onStdout, onStderr, follow);
      return undefined;
    },

    async getSessionCommand(
      sessionId: string,
      commandId: string,
      signal?: AbortSignal,
    ): Promise<{ exitCode?: number }> {
      return getSessionCommand(sessionId, commandId, signal ? { signal } : {});
    },

    async deleteSession(sessionId: string): Promise<void> {
      await readJsonReply(rest, {
        path: `${toolbox.path("/process/session")}/${daytonaPathSegment(sessionId, "sessionId")}`,
        method: "DELETE",
        maxBodyBytes: MAX_BRIEF_REPLY_BYTES,
      });
    },
  };
}

function buildDaytonaFs(
  toolbox: Toolbox,
  redact: (text: string) => string,
): DaytonaFsLike {
  const rest = toolbox.rest;
  return {
    async downloadFile(
      remotePath: string,
      timeout?: number,
      signal?: AbortSignal,
    ): Promise<Uint8Array> {
      const { bytes, contentType } = await readRawReply(rest, redact, {
        path: toolbox.path("/files/bulk-download"),
        method: "POST",
        json: { paths: [remotePath] },
        // A whole download spans headers and body, so it carries the
        // file download's own budget; the small stderr read after an
        // exec opts back down to the toolbox deadline.
        timeoutMs:
          timeout !== undefined && timeout > 0
            ? timeout * 1000
            : DOWNLOAD_FILE_TIMEOUT_MS,
        maxBodyBytes: MAX_DOWNLOAD_BYTES,
        ...(signal === undefined ? {} : { signal }),
      });
      const parts = parseDaytonaMultipart(bytes, contentType);
      const filePart =
        parts.find(
          (part) => part.name === "file" && part.filename === remotePath,
        ) ?? parts.find((part) => part.name === "file");
      if (filePart) return filePart.data;
      const errorPart = parts.find((part) => part.name === "error");
      if (errorPart) throw downloadErrorPart(errorPart.data, redact);
      throw daytonaError(
        "Daytona file download reply carried no file part",
        502,
      );
    },

    async uploadFile(
      file: Uint8Array,
      remotePath: string,
      timeout?: number,
    ): Promise<void> {
      const form = new FormData();
      form.append("files[0].path", remotePath);
      form.append(
        "files[0].file",
        new Blob([uploadBlobPart(file)], { type: "application/octet-stream" }),
        remotePath,
      );
      await readRawReply(rest, redact, {
        path: toolbox.path("/files/bulk-upload"),
        method: "POST",
        formData: form,
        timeoutMs:
          timeout !== undefined && timeout > 0
            ? timeout * 1000
            : transferTimeoutMs(file.byteLength),
        maxBodyBytes: MAX_BRIEF_REPLY_BYTES,
      });
    },

    async createFolder(path: string, mode: string): Promise<void> {
      const query = new URLSearchParams({ path, mode });
      await readRawReply(rest, redact, {
        path: `${toolbox.path("/files/folder")}?${query.toString()}`,
        method: "POST",
        maxBodyBytes: MAX_BRIEF_REPLY_BYTES,
      });
    },
  };
}

/** A Blob part of the upload: a SharedArrayBuffer view is copied, the rest sent as is. */
function uploadBlobPart(bytes: Uint8Array): Uint8Array<ArrayBuffer> {
  if (bytes.buffer instanceof ArrayBuffer) {
    return bytes as unknown as Uint8Array<ArrayBuffer>;
  }
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy;
}

/** Maps a bulk-download `error` part to the vendor SDK's download error. */
function downloadErrorPart(
  data: Uint8Array,
  redact: (text: string) => string,
): Error {
  const text = utf8Decoder.decode(data).trim();
  let message = text;
  let status: number | undefined;
  try {
    const parsed = record(JSON.parse(text));
    if (typeof parsed.message === "string") message = parsed.message;
    if (typeof parsed.statusCode === "number") status = parsed.statusCode;
    else if (typeof parsed.status_code === "number") {
      status = parsed.status_code;
    }
  } catch {
    // The part was not JSON: its text is the message, as the vendor SDK treats it.
  }
  return daytonaError(
    redact(message || "Daytona file download failed"),
    status,
  );
}

/** One sandbox bound to the control plane and its own toolbox daemon. */
function buildDaytonaSandbox(
  control: RestClient,
  apiKey: string,
  fetcher: DaytonaFetch,
  redact: (text: string) => string,
  dto: SandboxDto,
): DaytonaSandboxLike {
  const sandboxId = assertDtoId(dto);
  let toolboxCached: Toolbox | undefined;
  // One toolbox transport per sandbox: the proxy validation and the client
  // are built once, then shared by the process and fs accessors.
  const toolbox = (): Toolbox =>
    (toolboxCached ??= buildToolbox({
      apiKey,
      fetcher,
      proxyUrl: dto.toolboxProxyUrl ?? "",
      sandboxId,
      redact,
    }));
  const controlPath = (route: string): string =>
    `${CONTROL_API}/sandbox/${daytonaPathSegment(sandboxId, "sandboxId")}${route}`;
  let processCached: DaytonaProcessLike | undefined;
  let fsCached: DaytonaFsLike | undefined;

  return {
    id: sandboxId,
    ...(dto.labels ? { labels: dto.labels } : {}),
    ...(typeof dto.cpu === "number" ? { cpu: dto.cpu } : {}),
    ...(typeof dto.memory === "number" ? { memory: dto.memory } : {}),

    get process(): DaytonaProcessLike {
      processCached ??= buildDaytonaProcess(toolbox(), redact);
      return processCached;
    },

    get fs(): DaytonaFsLike {
      fsCached ??= buildDaytonaFs(toolbox(), redact);
      return fsCached;
    },

    async setTtl(ttlMinutes: number): Promise<void> {
      await readJsonReply(control, {
        path: `${controlPath("/ttl")}/${daytonaPathSegment(String(ttlMinutes), "ttlMinutes")}`,
        method: "POST",
        maxBodyBytes: MAX_BRIEF_REPLY_BYTES,
      });
    },

    async refreshActivity(): Promise<void> {
      await readJsonReply(control, {
        path: controlPath("/last-activity"),
        method: "POST",
        maxBodyBytes: MAX_BRIEF_REPLY_BYTES,
      });
    },

    async setPublic(isPublic: boolean, signal?: AbortSignal): Promise<void> {
      await readJsonReply(control, {
        path: `${controlPath("/public")}/${isPublic ? "true" : "false"}`,
        method: "POST",
        maxBodyBytes: MAX_BRIEF_REPLY_BYTES,
        ...(signal ? { signal } : {}),
      });
    },

    async getPreviewLink(
      port: number,
      signal?: AbortSignal,
    ): Promise<{ url: string; token?: string }> {
      const link = await readJsonReply<{ url?: string; token?: string }>(
        control,
        {
          path: `${controlPath("/ports")}/${daytonaPathSegment(String(port), "port")}/preview-url`,
          ...(signal ? { signal } : {}),
        },
      );
      if (typeof link.url !== "string" || !link.url) {
        throw daytonaError("Daytona reply carried no preview URL", 502);
      }
      return { url: link.url, ...(link.token ? { token: link.token } : {}) };
    },

    async getSignedPreviewUrl(
      port: number,
      expiresInSeconds?: number,
      signal?: AbortSignal,
    ): Promise<{ url: string; token?: string }> {
      const query =
        expiresInSeconds !== undefined
          ? `?${new URLSearchParams({
              expiresInSeconds: String(expiresInSeconds),
            }).toString()}`
          : "";
      const signed = await readJsonReply<{ url?: string; token?: string }>(
        control,
        {
          path: `${controlPath("/ports")}/${daytonaPathSegment(String(port), "port")}/signed-preview-url${query}`,
          ...(signal ? { signal } : {}),
        },
      );
      if (typeof signed.url !== "string" || !signed.url) {
        throw daytonaError("Daytona reply carried no signed preview URL", 502);
      }
      return {
        url: signed.url,
        ...(signed.token ? { token: signed.token } : {}),
      };
    },

    async delete(): Promise<void> {
      await readJsonReply(control, {
        path: controlPath(""),
        method: "DELETE",
        maxBodyBytes: MAX_BRIEF_REPLY_BYTES,
      });
    },
  };
}

/** Fills in the toolbox proxy URL a create or get reply left empty. */
async function ensureToolboxProxyUrl(
  control: RestClient,
  dto: SandboxDto,
  opts?: { timeoutMs?: number; deadlineAt?: number },
): Promise<SandboxDto> {
  if (dto.toolboxProxyUrl) return dto;
  // A create whose deadline is already spent spends nothing more on the
  // lookup; it fails as the timeout it is, with the sandbox id preserved.
  if (opts?.deadlineAt !== undefined && Date.now() >= opts.deadlineAt) {
    throw daytonaError(
      "Sandbox failed to become ready within the timeout period",
      408,
    );
  }
  const sandboxId = assertDtoId(dto);
  const reply = await readJsonReply<{ url?: string }>(control, {
    path: `${CONTROL_API}/sandbox/${daytonaPathSegment(sandboxId, "sandboxId")}/toolbox-proxy-url`,
    ...(opts?.timeoutMs === undefined ? {} : { timeoutMs: opts.timeoutMs }),
  });
  if (typeof reply.url !== "string" || !reply.url) {
    throw daytonaError("Daytona reply carried no toolbox proxy URL", 502);
  }
  return { ...dto, toolboxProxyUrl: reply.url };
}

/**
 * Builds the wire body of `POST /sandbox` exactly as the vendor SDK does: an
 * `ephemeral` create forces `autoDeleteInterval: 0`, a custom image rides in
 * `buildInfo.dockerfileContent`, resources size the sandbox directly, and
 * every create is labeled `code-toolbox-language: python`.
 */
function buildCreateBody(
  params?: Parameters<DaytonaClientLike["create"]>[0],
): Record<string, unknown> {
  const labels: Record<string, string> = {
    "code-toolbox-language": "python",
    ...(params?.labels ?? {}),
  };
  const body: Record<string, unknown> = { env: {}, labels };
  if (params?.name) body.name = params.name;
  if (params?.snapshot) body.snapshot = params.snapshot;
  if (params?.image) {
    body.buildInfo = { dockerfileContent: `FROM ${params.image}\n` };
  }
  if (params?.resources) {
    body.cpu = params.resources.cpu;
    body.memory = params.resources.memory;
  }
  if (params?.autoStopInterval !== undefined) {
    body.autoStopInterval = params.autoStopInterval;
  }
  if (params?.ephemeral) {
    body.autoDeleteInterval = 0;
  } else if (params?.autoDeleteInterval !== undefined) {
    body.autoDeleteInterval = params.autoDeleteInterval;
  }
  if (params?.ttlMinutes !== undefined) body.ttlMinutes = params.ttlMinutes;
  return body;
}

/**
 * Polls `GET /sandbox/{id}` until the sandbox reaches `started`. Each poll
 * and each wait between polls is bounded by the deadline it is handed, so a
 * create never runs past the budget its caller set.
 */
async function waitUntilStarted(
  control: RestClient,
  redact: (text: string) => string,
  dto: SandboxDto,
  deadlineAt: number,
): Promise<void> {
  let current: SandboxDto = dto;
  for (;;) {
    if (current.state === "started") return;
    if (current.state === "error" || current.state === "build_failed") {
      const reason = current.errorReason
        ? `, error reason: ${redact(current.errorReason)}`
        : "";
      throw daytonaError(
        `Sandbox ${current.id} failed to start with status: ${current.state}${reason}`,
      );
    }
    if (Date.now() >= deadlineAt) {
      throw daytonaError(
        "Sandbox failed to become ready within the timeout period",
        408,
      );
    }
    await sleep(
      Math.min(POLL_INTERVAL_MS, Math.max(1, deadlineAt - Date.now())),
    );
    // The wait itself may have spent the deadline: never poll past it.
    if (Date.now() >= deadlineAt) {
      throw daytonaError(
        "Sandbox failed to become ready within the timeout period",
        408,
      );
    }
    current = await readJsonReply<SandboxDto>(control, {
      path: `${CONTROL_API}/sandbox/${daytonaPathSegment(assertDtoId(current), "sandboxId")}`,
      timeoutMs: Math.max(1, deadlineAt - Date.now()),
    });
  }
}

/**
 * Creates the pure REST Daytona client: one pinned control-plane transport
 * plus one validated toolbox transport per sandbox, with the API key
 * redacted from every error either plane produces.
 */
export function createDaytonaRestClient(
  apiKey: string,
  opts?: { fetcher?: DaytonaFetch },
): DaytonaClientLike {
  const fetcher: DaytonaFetch =
    opts?.fetcher ?? ((input, init) => globalThis.fetch(input, init));
  const redact = (text: string): string => redactSensitiveText(text, [apiKey]);
  const control = createRestClient({
    providerId: "daytona",
    origin: DAYTONA_CONTROL_ORIGIN,
    fetcher,
    headers: () => ({ Authorization: `Bearer ${apiKey}` }),
    timeoutMs: CONTROL_TIMEOUT_MS,
    maxBodyBytes: MAX_CONTROL_REPLY_BYTES,
    secrets: [apiKey],
    // Only reads are replayed; a create or delete the API may already have
    // acted on is never sent again.
    retry: {
      maxAttempts: 3,
      methods: ["GET"],
      statuses: [429, 500, 502, 503, 504],
    },
    classifyError: classifyHttpError(redact),
    onNetworkError: networkErrorFactory(redact),
  });

  const sandboxFromDto = (dto: SandboxDto): DaytonaSandboxLike =>
    buildDaytonaSandbox(control, apiKey, fetcher, redact, dto);

  return {
    async create(params, options) {
      // The vendor SDK treats one timeout as the budget for the create and
      // its wait, and `0` as no deadline at all.
      const timeoutSec = options?.timeout ?? 60;
      const deadlineMs =
        timeoutSec > 0 ? timeoutSec * 1000 : Number.POSITIVE_INFINITY;
      // One deadline spans the create, the toolbox lookup and the wait, so
      // no step ever restarts the clock the caller set.
      const deadlineAt = Date.now() + deadlineMs;
      const remaining = (): number => Math.max(1, deadlineAt - Date.now());
      const created = await readJsonReply<SandboxDto>(control, {
        path: `${CONTROL_API}/sandbox`,
        method: "POST",
        json: buildCreateBody(params),
        timeoutMs: remaining(),
      });
      // One deadline spans the create, the toolbox lookup and the wait, so
      // no step ever restarts the clock the caller set, and a timeout from
      // either late step still names the sandbox it belongs to.
      let withToolbox: SandboxDto;
      try {
        withToolbox = await ensureToolboxProxyUrl(control, created, {
          timeoutMs: remaining(),
          deadlineAt,
        });
        await waitUntilStarted(control, redact, withToolbox, deadlineAt);
      } catch (error) {
        if (
          error instanceof Error &&
          (error as { statusCode?: number }).statusCode === 408
        ) {
          Object.assign(error, { sandboxId: assertDtoId(created) });
        }
        throw error;
      }
      return sandboxFromDto(withToolbox);
    },

    async get(sandboxIdOrName: string) {
      const dto = await readJsonReply<SandboxDto>(control, {
        path: `${CONTROL_API}/sandbox/${daytonaPathSegment(sandboxIdOrName, "sandboxIdOrName")}`,
      });
      const withToolbox = await ensureToolboxProxyUrl(control, dto);
      return sandboxFromDto(withToolbox);
    },

    async *list(query?: { labels?: Record<string, string> }) {
      let cursor: string | undefined;
      for (;;) {
        const search = new URLSearchParams();
        if (query?.labels && Object.keys(query.labels).length > 0) {
          search.set("labels", JSON.stringify(query.labels));
        }
        if (cursor) search.set("cursor", cursor);
        const suffix = search.size > 0 ? `?${search.toString()}` : "";
        const page = await readJsonReply<{
          items?: SandboxDto[];
          nextCursor?: string | null;
        }>(control, {
          path: `${CONTROL_API}/sandbox${suffix}`,
        });
        for (const item of page.items ?? []) {
          // A list reply carries the toolbox proxy URL itself, so every
          // listed sandbox is fully usable with no extra request.
          yield sandboxFromDto(item);
        }
        cursor = page.nextCursor ?? undefined;
        if (!cursor) return;
      }
    },
  };
}
