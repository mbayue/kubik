/**
 * Blaxel REST transport: the control plane (`api.blaxel.ai/v0`) and the
 * sandbox data plane, on plain `fetch`.
 *
 * Nothing here is global. A client is built for one credential pair and sends
 * that pair's `Authorization` and `X-Blaxel-Workspace` headers on every
 * request, so a shared deployment key and a caller's key never meet. The
 * control plane is pinned to one origin. A data-plane URL that Blaxel returns
 * is used only when it is `https:`, carries no user info and its host is on
 * the allowlist. Field names follow `@blaxel/core@0.3.47`.
 */
import { redactSensitiveText } from "../redaction.js";
import { ProviderAdapterError, type FailureClass } from "./adapter.js";
import {
  composeAbortSignal,
  createRestClient,
  readBoundedBytes,
  retryAfterHeaderMs,
  type RestClient,
  type RestClientFetch,
  type RestRawResponse,
  type RestResponseFailure,
  type RestRetryDecision,
} from "./restClient.js";
import { decodeUtf8BoundarySafe } from "./utf8.js";

const ID = "blaxel";

/** The one origin every control-plane request goes to. Never read from the environment. */
export const BLAXEL_CONTROL_ORIGIN = "https://api.blaxel.ai";

/** Every control-plane path starts here. */
export const BLAXEL_CONTROL_BASE_PATH = "/v0";

/** API version pinned on every request, the one `@blaxel/core@0.3.47` sends. */
export const BLAXEL_API_VERSION = "2026-09-22";

/**
 * Product token for the `User-Agent` Blaxel's edge firewall requires: a
 * request without one is blocked before the API reads it. The version is the
 * `@kubik-dev/sdk` package version; `scripts/verify-sdk-package.ts` checks
 * that the two agree.
 */
export const BLAXEL_USER_AGENT = "kubik-sdk/0.10.0";

/**
 * True for a host a sandbox data-plane URL may point to: the run host, or a
 * subdomain of the two Blaxel hosts whose labels follow DNS syntax, so a
 * hostname with a leading, empty or trailing dot is not an allowed one.
 * Anything else, including a plain `http:` URL or one with user info, is
 * refused before a credential is attached.
 */
function isAllowedDataPlaneHost(host: string): boolean {
  return (
    host === "run.blaxel.ai" ||
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:bl\.run|blaxel\.ai)$/.test(
      host,
    )
  );
}

/** Statuses the edge answers when it, not Blaxel, failed to reach the origin. */
export const BLAXEL_TRANSIENT_STATUSES: readonly number[] = [502, 503, 504];

/** Extra sends of a GET or PUT after a transient failure. */
export const BLAXEL_MAX_TRANSIENT_RETRIES = 2;

/**
 * Extra sends of a create after the control plane failed its own credential
 * check (403 `UNAUTHORIZED`, 503 `AUTHENTICATION_UNAVAILABLE`). Both are
 * answered before anything is created, so the same body can be sent again.
 */
export const BLAXEL_CREATE_MAX_AUTH_RETRIES = 2;

/**
 * The edge answers a request it held for 60 seconds with a 504 while the
 * control plane keeps deploying the sandbox, so a create that gets one is
 * resolved by reading the record instead. This bounds that wait. Not
 * measured: the edge never answered a 504 during the 2026-12-31 samples
 * (docs/research/provider-request-timings.md), so the budget has no sample.
 */
export const BLAXEL_CREATE_GATEWAY_POLL_BUDGET_MS = 120_000;

/**
 * Deadline for one control-plane request, the create POST excepted: it
 * carries its own. Control-plane samples on 2026-12-31,
 * docs/research/provider-request-timings.md: 16 sandbox deletes slowest
 * 2,059 ms, 7 preview GETs slowest 3,228 ms, 6 preview creates slowest
 * 1,455 ms.
 */
export const BLAXEL_CONTROL_TIMEOUT_MS = 30_000;

/**
 * Deadline for one create request, past the edge's 60 second cut. Create
 * samples on 2026-12-31, docs/research/provider-request-timings.md: 8
 * create POSTs slowest 2,199 ms, 6 session creates slowest 2,202 ms.
 */
export const BLAXEL_CREATE_REQUEST_TIMEOUT_MS = 65_000;

/**
 * Deadline for one data-plane request that is not a transfer or a long
 * poll. Data-plane samples on 2026-12-31,
 * docs/research/provider-request-timings.md: 23 process GETs slowest
 * 596 ms, 2 process kills slowest 459 ms. Filesystem reads and writes
 * are transfers and carry the transfer deadline instead.
 */
export const BLAXEL_DATA_TIMEOUT_MS = 30_000;

/** A file up to this size goes through one multipart form `PUT`. */
export const BLAXEL_FS_MULTIPART_THRESHOLD_BYTES = 5 * 1024 * 1024;

/** Part size of a multipart upload. */
export const BLAXEL_FS_MULTIPART_PART_BYTES = 5 * 1024 * 1024;

/** Parts uploaded at once. */
export const BLAXEL_FS_MULTIPART_MAX_PARALLEL_UPLOADS = 3;

/**
 * Longest hold of one `GET /process/{id}/wait`. The edge cuts a request it
 * holds at 120 seconds, so a longer hold never returns.
 */
export const BLAXEL_PROCESS_WAIT_MAX_SECONDS = 119;

/** Slack on top of a wait hold before the request counts as stalled. */
const PROCESS_WAIT_GRACE_SECONDS = 10;

/** Cadence of the process polls a wait falls back to. */
const PROCESS_POLL_INTERVAL_MS = 1_000;

/** Caps a runaway reply. A sandbox record and a process result are a few KiB. */
export const BLAXEL_MAX_REPLY_BYTES = 8 * 1024 * 1024;

/** Longest single line of an exec stream that is held in memory. */
export const BLAXEL_MAX_STREAM_LINE_BYTES = 16 * 1024 * 1024;

/**
 * Transfer deadlines scale with payload size at this base and per-MiB rate.
 * Whole transfers on 2026-12-31, docs/research/provider-request-timings.md:
 * 64 KiB reads slowest 1,297 ms (6), 64 KiB writes slowest 451 ms (6); one
 * 6 MiB read took 9,691 ms (1 sample). The concurrent five-provider run on
 * 2027-01-01, same doc, read 6 MiB in 32,296 ms (1 sample, all providers at
 * once on one home connection; earlier same-day reads took 9.3 to 14.8 s),
 * which puts a 25 MiB read at about 135 s. These deadlines give the 25 MiB
 * session cap 310 s, more than twice that slowest rate, and the 64 MiB guest
 * archive cap 700 s against its about 344 s need.
 */
const TRANSFER_BASE_TIMEOUT_MS = 60_000;
const TRANSFER_TIMEOUT_MS_PER_MIB = 10_000;
const MAX_RETRY_DELAY_MS = 2_000;
const CREATE_AUTH_RETRY_BASE_DELAY_MS = 500;
const CREATE_AUTH_RETRY_MAX_DELAY_MS = 2_000;
const CREATE_RETRY_AFTER_MAX_MS = 10_000;
/**
 * Bound on the best-effort abort of a failed multipart upload. Not measured:
 * no multipart upload failed during the 2026-12-31 samples
 * (docs/research/provider-request-timings.md), so no abort call was made.
 */
const MULTIPART_ABORT_TIMEOUT_MS = 5_000;
const MESSAGE_MAX_CHARS = 300;
const TERMINAL_PROCESS_STATUSES: readonly string[] = [
  "completed",
  "failed",
  "killed",
  "stopped",
];
const RUNNING_PROCESS_STATUS = "running";

const utf8Decoder = new TextDecoder();

export type BlaxelFetch = RestClientFetch;

export interface BlaxelCredentials {
  readonly apiKey: string;
  readonly workspace: string;
}

export interface BlaxelSandboxRecord {
  readonly metadata?: {
    readonly name?: string;
    readonly url?: string;
    readonly labels?: Record<string, string>;
    readonly [key: string]: unknown;
  };
  readonly spec?: {
    readonly region?: string;
    readonly runtime?: Record<string, unknown>;
    readonly [key: string]: unknown;
  };
  readonly status?: string;
  readonly [key: string]: unknown;
}

export type BlaxelProcessStatus =
  "running" | "completed" | "failed" | "killed" | "stopped";

export interface BlaxelProcessResponse {
  readonly pid?: string;
  readonly name?: string;
  readonly status: BlaxelProcessStatus;
  readonly exitCode?: number | null;
  readonly stdout?: string | null;
  readonly stderr?: string | null;
  readonly [key: string]: unknown;
}

export interface BlaxelExecRequest {
  readonly command: string;
  readonly name?: string;
  readonly workingDir?: string;
  /** Seconds before the sandbox kills the process. `0` is no limit. */
  readonly timeout?: number;
  readonly keepAlive?: boolean;
  readonly waitForCompletion?: boolean;
}

export interface BlaxelExecOptions {
  readonly signal?: AbortSignal;
  readonly onStdout?: (chunk: string) => void;
  readonly onStderr?: (chunk: string) => void;
  /** Deadline for the whole request, the streamed body included. */
  readonly timeoutMs?: number;
}

export interface BlaxelPreview {
  readonly metadata?: { readonly name?: string };
  readonly spec?: {
    readonly port?: number;
    readonly public?: boolean;
    readonly url?: string;
  };
}

export interface BlaxelPreviewToken {
  readonly spec?: {
    readonly token?: string;
    readonly expiresAt?: string;
    readonly expired?: boolean;
  };
}

export type BlaxelErrorKind =
  "api" | "network" | "timeout" | "too_large" | "stream" | "invalid_response";

interface ErrorDetails {
  kind: BlaxelErrorKind;
  blaxelCode?: string;
  jsonBody?: boolean;
  retryable?: boolean;
  retryAfterSeconds?: number;
}

/**
 * A failed Blaxel request, already classified for the adapter contract.
 * `blaxelCode` is the registered string code of an error body, such as
 * `UNAUTHORIZED`, when it sent one.
 */
export class BlaxelApiError extends ProviderAdapterError {
  readonly kind: BlaxelErrorKind;
  readonly blaxelCode: string | undefined;
  /** True when the error body parsed as a JSON object. */
  readonly jsonBody: boolean;
  /** The server's own retry advice, when it gave one. */
  readonly retryable: boolean | undefined;
  readonly retryAfterSeconds: number | undefined;

  constructor(
    message: string,
    status: number | undefined,
    failureClass: FailureClass,
    details: ErrorDetails,
  ) {
    super(ID, failureClass, message, status);
    this.name = "BlaxelApiError";
    this.kind = details.kind;
    this.blaxelCode = details.blaxelCode;
    this.jsonBody = details.jsonBody === true;
    this.retryable = details.retryable;
    this.retryAfterSeconds = details.retryAfterSeconds;
  }
}

type Redact = (text: string) => string;

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

/**
 * The registered code of an error body: `error_code`, else a `code` that is
 * a string. A numeric `code` is the HTTP status again and is left out.
 */
function registeredCode(body: Record<string, unknown>): string | undefined {
  const sources = [body, recordOf(body.error), recordOf(body.details)];
  for (const source of sources) {
    const code = stringField(source, "error_code");
    if (code) return code;
  }
  for (const source of sources.slice(0, 2)) {
    const code = stringField(source, "code");
    if (code) return code;
  }
  return undefined;
}

/** The message of an error body: `message`, then the nested or string `error`. */
function serverMessage(body: Record<string, unknown>): string {
  const message = stringField(body, "message");
  if (message) return message;
  const nested = recordOf(body.error);
  return stringField(nested, "message") || stringField(body, "error");
}

function collapse(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  return cleaned.length > MESSAGE_MAX_CHARS
    ? `${cleaned.slice(0, MESSAGE_MAX_CHARS)}...`
    : cleaned;
}

/** The server's advice on sending the request again: a header, then the body. */
function shouldRetry(failure: RestResponseFailure): boolean | undefined {
  const header = failure.headers.get("x-should-retry")?.trim().toLowerCase();
  if (header === "true") return true;
  if (header === "false") return false;
  const body = recordOf(failure.parsed);
  for (const source of [recordOf(body.error), body, recordOf(body.details)]) {
    if (typeof source.retryable === "boolean") return source.retryable;
  }
  return undefined;
}

function secondsOf(value: unknown): number | undefined {
  if (typeof value === "number") {
    return Number.isInteger(value) && value >= 0 ? value : undefined;
  }
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!/^\d+$/.test(text)) return undefined;
  return Number(text);
}

/**
 * Seconds to wait before a retry, from `Retry-After` or the body. The header
 * is read only when it carries a value a server may send, so its absence
 * falls through to the body instead of the transport's own default wait.
 */
function retryAfterSeconds(failure: RestResponseFailure): number | undefined {
  const fromHeader = retryAfterHeaderMs(failure.headers.get("retry-after"));
  if (fromHeader !== undefined) return Math.ceil(fromHeader / 1000);
  const body = recordOf(failure.parsed);
  const sources = [recordOf(body.error), body, recordOf(body.details)];
  for (const source of sources) {
    for (const key of ["retry_after", "retryAfter", "retry_after_seconds"]) {
      const seconds = secondsOf(source[key]);
      if (seconds !== undefined) return seconds;
    }
  }
  return undefined;
}

/**
 * The failure class of an HTTP status, matching `classifyBlaxelError`: a
 * timeout is infra whatever status reports it, 402, 429 and 5xx are infra,
 * and every other 4xx is setup.
 */
function failureClassFor(status: number, message: string): FailureClass {
  if (/timed?\s*out/i.test(message)) return "infra";
  if (status === 402 || status === 429 || status >= 500) return "infra";
  return "setup";
}

function apiError(
  message: string,
  status: number | undefined,
  failureClass: FailureClass,
  details: ErrorDetails,
): BlaxelApiError {
  return new BlaxelApiError(message, status, failureClass, details);
}

/**
 * Builds the error of a non-2xx reply. The message ends with the status and
 * code, as the vendor SDK's does, so the size and image wording checks still
 * read it. An error page that is not JSON contributes no text.
 */
function errorFromResponse(
  failure: RestResponseFailure,
  redact: Redact,
): BlaxelApiError {
  const jsonBody =
    typeof failure.parsed === "object" && failure.parsed !== null;
  const body = recordOf(failure.parsed);
  const registered = registeredCode(body);
  // The code ends up in the message and on the error, so it is scrubbed
  // the same way as the message a server may echo a secret back in.
  const blaxelCode =
    registered === undefined ? undefined : redact(collapse(registered));
  const server = collapse(serverMessage(body));
  let message: string;
  if (server) {
    message = redact(server);
    if (!message.includes(`HTTP ${failure.status}`)) {
      message += ` (HTTP ${failure.status}${blaxelCode ? ` ${blaxelCode}` : ""})`;
    }
  } else {
    message = `Blaxel API HTTP ${failure.status}`;
    if (failure.status === 403 && !jsonBody) {
      message +=
        ": the request was blocked before the API answered it, so the API key was never checked";
    }
  }
  const retryable = shouldRetry(failure);
  const retryAfter = retryAfterSeconds(failure);
  return apiError(
    message,
    failure.status,
    failureClassFor(failure.status, message),
    {
      kind: "api",
      ...(blaxelCode ? { blaxelCode } : {}),
      jsonBody,
      ...(retryable === undefined ? {} : { retryable }),
      ...(retryAfter === undefined ? {} : { retryAfterSeconds: retryAfter }),
    },
  );
}

function invalidResponse(message: string): BlaxelApiError {
  return apiError(message, 502, "infra", { kind: "invalid_response" });
}

function streamError(message: string): BlaxelApiError {
  return apiError(message, 502, "infra", { kind: "stream" });
}

function requestTimedOut(): BlaxelApiError {
  return apiError("Blaxel request timed out", 504, "infra", {
    kind: "timeout",
  });
}

function replyTooLarge(): BlaxelApiError {
  return apiError(
    `Blaxel response exceeded the ${BLAXEL_MAX_REPLY_BYTES} byte limit`,
    502,
    "infra",
    { kind: "too_large" },
  );
}

function streamLineTooLarge(): BlaxelApiError {
  return apiError(
    `Blaxel exec stream line exceeded the ${BLAXEL_MAX_STREAM_LINE_BYTES} byte limit`,
    502,
    "infra",
    { kind: "too_large" },
  );
}

/**
 * The caller's own abort reason, as fetch would throw it, or undefined when
 * the caller did not abort.
 */
function callerAbort(signal: AbortSignal | undefined): Error | undefined {
  if (!signal?.aborted) return undefined;
  const reason: unknown = signal.reason;
  return reason instanceof Error
    ? reason
    : apiError("Blaxel request aborted", 499, "infra", { kind: "network" });
}

/** Resolves when `ms` passed, or rejects with the signal's reason on abort. */
export function blaxelSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject((signal as AbortSignal).reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
}

/** Delay before a create is sent again after a transient credential failure. */
export function createAuthRetryDelayMs(
  attempt: number,
  error: BlaxelApiError,
): number {
  if (error.status === 503 && error.retryAfterSeconds !== undefined) {
    return Math.min(error.retryAfterSeconds * 1000, CREATE_RETRY_AFTER_MAX_MS);
  }
  const backoff = Math.min(
    CREATE_AUTH_RETRY_BASE_DELAY_MS * 2 ** Math.max(0, attempt - 1),
    CREATE_AUTH_RETRY_MAX_DELAY_MS,
  );
  return backoff + Math.floor(Math.random() * CREATE_AUTH_RETRY_BASE_DELAY_MS);
}

/**
 * True for the two credential failures the control plane answers before it
 * creates anything, so the same create can be sent again.
 */
export function isTransientCreateAuthError(
  error: unknown,
): error is BlaxelApiError {
  if (!(error instanceof BlaxelApiError)) return false;
  if (error.status === 403) return error.blaxelCode === "UNAUTHORIZED";
  return (
    error.status === 503 &&
    error.blaxelCode === "AUTHENTICATION_UNAVAILABLE" &&
    error.retryable !== false
  );
}

function blaxelHeaders(creds: BlaxelCredentials): Record<string, string> {
  return {
    Authorization: `Bearer ${creds.apiKey}`,
    "X-Blaxel-Workspace": creds.workspace,
    "Blaxel-Version": BLAXEL_API_VERSION,
    "User-Agent": BLAXEL_USER_AGENT,
  };
}

function transferTimeoutMs(bytes: number): number {
  return (
    TRANSFER_BASE_TIMEOUT_MS +
    Math.ceil((bytes / (1024 * 1024)) * TRANSFER_TIMEOUT_MS_PER_MIB)
  );
}

function sandboxPath(name: string): string {
  if (!name || name === "." || name === "..") {
    throw apiError("Invalid Blaxel sandbox reference", 400, "setup", {
      kind: "api",
    });
  }
  return `${BLAXEL_CONTROL_BASE_PATH}/sandboxes/${encodeURIComponent(name)}`;
}

function asSandboxRecord(value: unknown): BlaxelSandboxRecord {
  const record = recordOf(value);
  if (!stringField(recordOf(record.metadata), "name")) {
    throw invalidResponse("Blaxel sandbox response is missing metadata.name");
  }
  return record;
}

function asProcessResponse(value: unknown): BlaxelProcessResponse {
  const record = recordOf(value);
  if (!stringField(record, "status")) {
    throw invalidResponse("Blaxel process response is missing its status");
  }
  return record as unknown as BlaxelProcessResponse;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * Reads a list reply, which is `{ data, meta }` on API version 2026-04-28
 * and later and a bare array before it.
 */
function sandboxList(value: unknown): BlaxelSandboxRecord[] {
  if (Array.isArray(value)) return value.map(asSandboxRecord);
  const data = recordOf(value).data;
  if (Array.isArray(data)) return data.map(asSandboxRecord);
  throw invalidResponse("Blaxel sandbox list response has no data array");
}

/**
 * True for a wait request that can simply be sent again: the gateway
 * statuses, the server's own retry statuses, and a connection that dropped
 * or stalled before the request completed.
 */
function isTransientWaitError(error: unknown): boolean {
  if (!(error instanceof BlaxelApiError)) return false;
  return (
    error.kind === "network" ||
    error.kind === "timeout" ||
    error.status === 408 ||
    error.status === 429 ||
    error.status === 500 ||
    BLAXEL_TRANSIENT_STATUSES.includes(error.status ?? 0)
  );
}

interface RestSetup {
  rest: RestClient;
  redact: Redact;
}

/** One pinned transport for one credential pair and one origin. */
function restSetup(
  creds: BlaxelCredentials,
  fetcher: BlaxelFetch,
  origin: string,
  timeoutMs: number,
): RestSetup {
  // A failed request can echo both the key and the workspace back, in the
  // body of an error reply or in the error its connection threw.
  const redact = (text: string): string =>
    redactSensitiveText(text, [creds.apiKey, creds.workspace]);
  const rest = createRestClient({
    providerId: ID,
    origin,
    fetcher,
    headers: () => blaxelHeaders(creds),
    timeoutMs,
    maxBodyBytes: BLAXEL_MAX_REPLY_BYTES,
    secrets: [creds.apiKey, creds.workspace],
    // A GET or PUT is sent again, at most twice, after a gateway status or a
    // dropped connection. Nothing else is ever resent: a POST or DELETE may
    // have acted already.
    retry: {
      maxAttempts: 1 + BLAXEL_MAX_TRANSIENT_RETRIES,
      methods: ["GET", "PUT"],
      maxDelayMs: MAX_RETRY_DELAY_MS,
      retryOn: ({ status, replayable }: RestRetryDecision) =>
        replayable && BLAXEL_TRANSIENT_STATUSES.includes(status),
    },
    classifyError: (failure) => errorFromResponse(failure, redact),
    onNetworkError: (error: unknown, timedOut: boolean) => {
      if (timedOut) return requestTimedOut();
      const detail = error instanceof Error ? error.message : String(error);
      return apiError(
        `Blaxel request failed: ${redact(detail)}`,
        502,
        "infra",
        {
          kind: "network",
        },
      );
    },
    onBodyLimitError: (maxBytes: number) =>
      apiError(
        `Blaxel response exceeded the ${maxBytes} byte limit`,
        502,
        "infra",
        { kind: "too_large" },
      ),
  });
  return { rest, redact };
}

/** Sends a request whose 2xx reply carries nothing the caller needs. */
async function sendWithoutReply(
  rest: RestClient,
  method: string,
  path: string,
  options: {
    signal?: AbortSignal;
    timeoutMs?: number;
    json?: unknown;
    formData?: FormData;
  },
): Promise<void> {
  let raw: RestRawResponse | undefined;
  try {
    raw = await rest.requestRaw({ method, path, ...options });
    // Release the body instead of leaving the connection open.
    void raw.response.body?.cancel().catch(() => {});
  } catch (error) {
    const aborted = callerAbort(options.signal);
    throw aborted ?? error;
  } finally {
    raw?.dispose();
  }
}

export interface BlaxelControlClient {
  /**
   * Creates a sandbox. The same body is sent again, at most
   * `BLAXEL_CREATE_MAX_AUTH_RETRIES` times, after a transient credential
   * failure; `wait` is the delay between sends.
   */
  createSandbox(
    body: unknown,
    options?: { signal?: AbortSignal; wait?: (ms: number) => Promise<void> },
  ): Promise<BlaxelSandboxRecord>;
  getSandbox(name: string, signal?: AbortSignal): Promise<BlaxelSandboxRecord>;
  /** Writes a whole sandbox record back, which is how the TTL is changed. */
  updateSandbox(
    name: string,
    record: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<BlaxelSandboxRecord>;
  /** Sandboxes whose name, display name or labels contain `query`, newest first. */
  listSandboxes(
    query: string,
    signal?: AbortSignal,
  ): Promise<BlaxelSandboxRecord[]>;
  deleteSandbox(name: string, signal?: AbortSignal): Promise<void>;
  getPreview(
    sandboxName: string,
    previewName: string,
    signal?: AbortSignal,
  ): Promise<BlaxelPreview>;
  createPreview(
    sandboxName: string,
    preview: { name: string; port: number; public: boolean },
    signal?: AbortSignal,
  ): Promise<BlaxelPreview>;
  createPreviewToken(
    sandboxName: string,
    previewName: string,
    expiresAt: string,
    signal?: AbortSignal,
  ): Promise<BlaxelPreviewToken>;
}

/** Builds the control-plane client of one credential pair. */
export function createBlaxelControlClient(
  creds: BlaxelCredentials,
  fetcher: BlaxelFetch,
): BlaxelControlClient {
  const { rest } = restSetup(
    creds,
    fetcher,
    BLAXEL_CONTROL_ORIGIN,
    BLAXEL_CONTROL_TIMEOUT_MS,
  );
  const previewPath = (sandboxName: string, previewName: string): string =>
    `${sandboxPath(sandboxName)}/previews/${encodeURIComponent(previewName)}`;

  return {
    async createSandbox(body, options = {}) {
      const wait = options.wait ?? blaxelSleep;
      for (let attempt = 1; ; attempt += 1) {
        let reply: unknown;
        try {
          reply = await rest.json({
            method: "POST",
            path: `${BLAXEL_CONTROL_BASE_PATH}/sandboxes`,
            json: body,
            signal: options.signal,
            timeoutMs: BLAXEL_CREATE_REQUEST_TIMEOUT_MS,
            // The sends below are the only ones this request ever gets.
            retry: false,
          });
        } catch (error) {
          const aborted = callerAbort(options.signal);
          if (aborted) throw aborted;
          if (
            attempt > BLAXEL_CREATE_MAX_AUTH_RETRIES ||
            !isTransientCreateAuthError(error)
          ) {
            throw error;
          }
          try {
            await wait(createAuthRetryDelayMs(attempt, error));
          } catch (waitError) {
            const abortedWhileWaiting = callerAbort(options.signal);
            throw abortedWhileWaiting ?? waitError;
          }
          continue;
        }
        return asSandboxRecord(reply);
      }
    },

    getSandbox(name, signal) {
      return rest
        .json({ path: sandboxPath(name), signal })
        .then(asSandboxRecord);
    },

    updateSandbox(name, record, signal) {
      return rest
        .json({ method: "PUT", path: sandboxPath(name), json: record, signal })
        .then(asSandboxRecord);
    },

    async listSandboxes(query, signal) {
      const params = new URLSearchParams({
        limit: "200",
        q: query,
        sort: "createdAt:desc",
      });
      const reply = await rest.json({
        path: `${BLAXEL_CONTROL_BASE_PATH}/sandboxes?${params.toString()}`,
        signal,
      });
      return sandboxList(reply);
    },

    deleteSandbox(name, signal) {
      return sendWithoutReply(rest, "DELETE", sandboxPath(name), { signal });
    },

    getPreview(sandboxName, previewName, signal) {
      return rest
        .json({ path: previewPath(sandboxName, previewName), signal })
        .then((reply) => recordOf(reply) as BlaxelPreview);
    },

    createPreview(sandboxName, preview, signal) {
      return rest
        .json({
          method: "POST",
          path: `${sandboxPath(sandboxName)}/previews`,
          json: {
            metadata: { name: preview.name },
            spec: { port: preview.port, public: preview.public },
          },
          signal,
        })
        .then((reply) => recordOf(reply) as BlaxelPreview);
    },

    createPreviewToken(sandboxName, previewName, expiresAt, signal) {
      return rest
        .json({
          method: "POST",
          path: `${previewPath(sandboxName, previewName)}/tokens`,
          json: {
            metadata: { name: `token-${Date.now()}` },
            spec: { expiresAt },
          },
          signal,
        })
        .then((reply) => recordOf(reply) as BlaxelPreviewToken);
    },
  };
}

function refusedSandboxUrl(): BlaxelApiError {
  return apiError(
    "Blaxel returned a sandbox URL that is not an allowed HTTPS address",
    400,
    "setup",
    { kind: "invalid_response" },
  );
}

/**
 * Validates a data-plane base URL and returns it with a trailing slash, so
 * every data-plane path keeps the base pathname Blaxel issued.
 */
function dataPlaneOrigin(rawUrl: string): string {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw refusedSandboxUrl();
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (
    url.protocol !== "https:" ||
    url.port !== "" ||
    url.username !== "" ||
    url.password !== "" ||
    url.search !== "" ||
    url.hash !== "" ||
    !isAllowedDataPlaneHost(host)
  ) {
    throw refusedSandboxUrl();
  }
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/`;
  return url.href;
}

/**
 * The base URL of a sandbox's data plane: the URL Blaxel issued for it, or
 * the run host when the record carries none. A URL that is present but not
 * allowed is refused, never replaced.
 */
export function resolveBlaxelSandboxBaseUrl(
  record: BlaxelSandboxRecord,
  workspace: string,
  name: string,
): string {
  const issued = record.metadata?.url;
  if (issued === undefined || issued === null || issued === "") {
    return dataPlaneOrigin(
      `https://run.blaxel.ai/${encodeURIComponent(workspace)}/sandboxes/${encodeURIComponent(name)}`,
    );
  }
  if (typeof issued !== "string") throw refusedSandboxUrl();
  return dataPlaneOrigin(issued);
}

/** Encodes an absolute sandbox path for a `/filesystem/...` route segment. */
function filesystemPath(path: string): string {
  return encodeURIComponent(path);
}

function joinBytes(parts: readonly Uint8Array[], last: Uint8Array): Uint8Array {
  let length = last.byteLength;
  for (const part of parts) length += part.byteLength;
  const joined = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  joined.set(last, offset);
  return joined;
}

interface ExecEvents {
  readonly onStdout?: (chunk: string) => void;
  readonly onStderr?: (chunk: string) => void;
}

/**
 * Applies one stream event. Returns the process result once the `result`
 * event arrives; an `error` event ends the stream with a failure.
 */
function applyExecEvent(
  line: string,
  events: ExecEvents,
  redact: Redact,
): BlaxelProcessResponse | undefined {
  const text = line.trim();
  if (!text) return undefined;
  // The accept header also allows `text/event-stream`; a line of that
  // framing carries the same JSON object behind a `data:` prefix.
  const body = text.startsWith("data:") ? text.slice(5).trim() : text;
  if (!body) return undefined;
  const parsed = parseJson(body);
  const event = recordOf(parsed);
  const type = stringField(event, "type");
  if (!type) {
    // Older images end the stream with a `result:` line instead of JSON.
    if (body.startsWith("result:")) {
      return asProcessResponse(parseJson(body.slice("result:".length)));
    }
    throw streamError("Blaxel exec stream sent a line that is not an event");
  }
  const data = event.data;
  if (type === "stdout" || type === "stderr") {
    if (typeof data === "string" && data.length > 0) {
      (type === "stdout" ? events.onStdout : events.onStderr)?.(data);
    }
    return undefined;
  }
  if (type === "keepalive") return undefined;
  if (type === "error") {
    const message = typeof data === "string" && data ? data : "process failed";
    throw streamError(`Blaxel process error: ${redact(message)}`);
  }
  if (type === "result") {
    return asProcessResponse(typeof data === "string" ? parseJson(data) : data);
  }
  return undefined;
}

/**
 * Reads an exec stream split on the newline byte. No byte of a multi-byte
 * UTF-8 sequence equals a newline, so every line is whole when it is decoded.
 */
async function readExecStream(
  raw: RestRawResponse,
  events: ExecEvents,
  redact: Redact,
): Promise<BlaxelProcessResponse> {
  const { response, signal } = raw;
  if (!response.body) throw streamError("Blaxel exec stream has no body");
  const reader = response.body.getReader();
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();

  let pending: Uint8Array[] = [];
  let pendingBytes = 0;
  let result: BlaxelProcessResponse | undefined;
  const readLine = (bytes: Uint8Array): void => {
    // A complete line is decoded as final; a split sequence cannot be in it.
    const line = decodeUtf8BoundarySafe(bytes, true).text;
    result = applyExecEvent(line, events, redact);
  };

  try {
    while (result === undefined) {
      const { value, done } = await reader.read();
      if (signal.aborted) break;
      if (done) {
        // The last line ends with the stream instead of a newline.
        if (pendingBytes > 0) {
          const last =
            pending.length === 1
              ? pending[0]
              : joinBytes(pending, new Uint8Array(0));
          pending = [];
          pendingBytes = 0;
          readLine(last);
        }
        break;
      }
      const chunk = value;
      let from = 0;
      while (result === undefined) {
        const newline = chunk.indexOf(0x0a, from);
        if (newline === -1) {
          if (from < chunk.byteLength) {
            const tail = chunk.subarray(from);
            if (pendingBytes + tail.byteLength > BLAXEL_MAX_STREAM_LINE_BYTES) {
              throw streamLineTooLarge();
            }
            pending.push(tail);
            pendingBytes += tail.byteLength;
          }
          break;
        }
        const segment = chunk.subarray(from, newline);
        // The limit is checked before the line is joined or held, so a whole
        // line that ends with a newline is bounded the same way as one that
        // is still waiting for it.
        if (pendingBytes + segment.byteLength > BLAXEL_MAX_STREAM_LINE_BYTES) {
          throw streamLineTooLarge();
        }
        const line =
          pending.length === 0 ? segment : joinBytes(pending, segment);
        pending = [];
        pendingBytes = 0;
        readLine(line);
        from = newline + 1;
      }
    }
    if (result === undefined) {
      throw streamError("Blaxel exec stream ended before a result event");
    }
    return result;
  } finally {
    signal.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

/**
 * Reads a reply that is one JSON process result, or NDJSON the server sent
 * without saying so.
 */
function readExecReply(
  text: string,
  events: ExecEvents,
  redact: Redact,
): BlaxelProcessResponse {
  const trimmed = text.trim();
  if (!trimmed) throw invalidResponse("Blaxel process response is empty");
  const parsed = parseJson(trimmed);
  const record = recordOf(parsed);
  if (stringField(record, "status") && !stringField(record, "type")) {
    const result = asProcessResponse(record);
    // A server that does not stream reports the output in the result only.
    if (result.stdout) events.onStdout?.(result.stdout);
    if (result.stderr) events.onStderr?.(result.stderr);
    return result;
  }
  let result: BlaxelProcessResponse | undefined;
  for (const line of trimmed.split(/\r?\n/)) {
    result = applyExecEvent(line, events, redact);
    if (result !== undefined) break;
  }
  if (result === undefined) {
    throw streamError("Blaxel exec stream ended before a result event");
  }
  return result;
}

export interface BlaxelSandboxClient {
  /** Base URL every data-plane request is resolved against. */
  readonly baseUrl: string;
  /**
   * Starts a command. With `waitForCompletion` the reply is read to the
   * process result, streaming output to the callbacks as it arrives. The
   * request is never sent again, whatever fails.
   */
  exec(
    request: BlaxelExecRequest,
    options?: BlaxelExecOptions,
  ): Promise<BlaxelProcessResponse>;
  getProcess(
    identifier: string,
    signal?: AbortSignal,
  ): Promise<BlaxelProcessResponse>;
  /**
   * Waits for a process to end. Each request holds up to
   * `BLAXEL_PROCESS_WAIT_MAX_SECONDS`; a sandbox without the wait route is
   * polled instead. A wait that runs out fails with status 408.
   */
  waitProcess(
    identifier: string,
    options: { maxWaitMs: number; signal?: AbortSignal },
  ): Promise<BlaxelProcessResponse>;
  killProcess(identifier: string, signal?: AbortSignal): Promise<void>;
  /** The output a process has written so far, per stream. */
  getProcessLogs(
    identifier: string,
    signal?: AbortSignal,
  ): Promise<{ stdout: string; stderr: string }>;
  /** Writes a file, in 5 MiB parts when it is over 5 MiB. */
  writeFile(
    path: string,
    bytes: Uint8Array,
    signal?: AbortSignal,
  ): Promise<void>;
  /** Reads at most `maxBytes` of a file. */
  readFile(
    path: string,
    options: { maxBytes: number; signal?: AbortSignal },
  ): Promise<Uint8Array>;
}

/**
 * The multipart form of one file part. The bytes are copied into their own
 * buffer, because a `Blob` is built from an `ArrayBuffer` and a caller may
 * hand over a view of a `SharedArrayBuffer`.
 */
function uploadForm(bytes: Uint8Array, filename: string): FormData {
  const form = new FormData();
  form.append("file", new Blob([bytes.slice()]), filename);
  return form;
}

/** Builds the data-plane client of one sandbox. */
export function createBlaxelSandboxClient(
  creds: BlaxelCredentials,
  fetcher: BlaxelFetch,
  baseUrl: string,
): BlaxelSandboxClient {
  const origin = dataPlaneOrigin(baseUrl);
  const { rest, redact } = restSetup(
    creds,
    fetcher,
    origin,
    BLAXEL_DATA_TIMEOUT_MS,
  );
  const processPath = (identifier: string): string => {
    if (!identifier || identifier === "." || identifier === "..") {
      throw apiError("Invalid Blaxel process reference", 400, "setup", {
        kind: "api",
      });
    }
    return `process/${encodeURIComponent(identifier)}`;
  };
  const getProcess = (
    identifier: string,
    signal?: AbortSignal,
  ): Promise<BlaxelProcessResponse> =>
    rest
      .json({ path: processPath(identifier), signal })
      .then(asProcessResponse);

  return {
    baseUrl: origin,

    async exec(request, options = {}) {
      let raw: RestRawResponse | undefined;
      try {
        raw = await rest.requestRaw({
          method: "POST",
          path: "process",
          json: request,
          // Only a command that is waited for streams: the server holds an
          // NDJSON reply open until the process ends, so one that is started
          // detached asks for the immediate JSON reply instead.
          headers: {
            Accept: request.waitForCompletion
              ? "application/x-ndjson"
              : "application/json",
          },
          signal: options.signal,
          ...(options.timeoutMs === undefined
            ? {}
            : { timeoutMs: options.timeoutMs }),
          // A command that was sent may be running: it is never sent again.
          retry: false,
        });
        const events: ExecEvents = {
          ...(options.onStdout ? { onStdout: options.onStdout } : {}),
          ...(options.onStderr ? { onStderr: options.onStderr } : {}),
        };
        const contentType =
          raw.response.headers.get("content-type")?.toLowerCase() ?? "";
        if (
          contentType.includes("ndjson") ||
          contentType.includes("event-stream")
        ) {
          return await readExecStream(raw, events, redact);
        }
        const bytes = await readBoundedBytes(
          raw.response,
          BLAXEL_MAX_REPLY_BYTES,
          replyTooLarge,
          raw.signal,
        );
        return readExecReply(utf8Decoder.decode(bytes), events, redact);
      } catch (error) {
        const aborted = callerAbort(options.signal);
        if (aborted) throw aborted;
        // The deadline ended the request while its reply was being read.
        if (raw?.timedOut()) throw requestTimedOut();
        if (error instanceof BlaxelApiError) throw error;
        // A stream that failed mid-read is the platform's failure. It is
        // wrapped with the error's kind, so a command that was started is
        // stopped, and scrubbed of what the connection may echo back.
        const detail = error instanceof Error ? error.message : String(error);
        throw apiError(
          `Blaxel request failed: ${redact(detail)}`,
          502,
          "infra",
          { kind: "stream" },
        );
      } finally {
        raw?.dispose();
      }
    },

    getProcess,

    async waitProcess(identifier, options) {
      const { signal } = options;
      const aborted = callerAbort(signal);
      if (aborted) throw aborted;
      if (!(options.maxWaitMs > 0)) throw processWaitTimeout(identifier);
      const deadline = Date.now() + options.maxWaitMs;
      let longPoll = true;
      for (;;) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) throw processWaitTimeout(identifier);
        let result: BlaxelProcessResponse | undefined;
        try {
          if (longPoll) {
            const seconds = Math.max(
              1,
              Math.min(
                BLAXEL_PROCESS_WAIT_MAX_SECONDS,
                Math.ceil(remaining / 1000),
              ),
            );
            result = asProcessResponse(
              await rest.json({
                path: `${processPath(identifier)}/wait?timeout=${seconds}`,
                signal,
                timeoutMs: Math.min(
                  remaining,
                  (seconds + PROCESS_WAIT_GRACE_SECONDS) * 1000,
                ),
                // This loop owns the retries of a wait.
                retry: false,
              }),
            );
          } else {
            result = await getProcess(identifier, signal);
          }
        } catch (error) {
          const interrupted = callerAbort(signal);
          if (interrupted) throw interrupted;
          // gin answers a route it does not have with a plain-text 404; the
          // wait route's own 404 is JSON and means the process is gone.
          if (
            longPoll &&
            error instanceof BlaxelApiError &&
            error.status === 404 &&
            !error.jsonBody
          ) {
            longPoll = false;
            continue;
          }
          if (!isTransientWaitError(error)) throw error;
        }
        const interrupted = callerAbort(signal);
        if (interrupted) throw interrupted;
        if (result !== undefined) {
          if (TERMINAL_PROCESS_STATUSES.includes(result.status)) return result;
          if (result.status !== RUNNING_PROCESS_STATUS) {
            throw invalidResponse(
              `Blaxel process has an unknown status: ${redact(collapse(result.status))}`,
            );
          }
        }
        if (Date.now() >= deadline) throw processWaitTimeout(identifier);
        await blaxelSleep(
          Math.min(
            PROCESS_POLL_INTERVAL_MS,
            Math.max(0, deadline - Date.now()),
          ),
          signal,
        ).catch(() => {
          throw callerAbort(signal) ?? processWaitTimeout(identifier);
        });
      }
    },

    killProcess(identifier, signal) {
      return sendWithoutReply(
        rest,
        "DELETE",
        `${processPath(identifier)}/kill`,
        {
          signal,
        },
      );
    },

    async getProcessLogs(identifier, signal) {
      const reply = recordOf(
        await rest.json({ path: `${processPath(identifier)}/logs`, signal }),
      );
      return {
        stdout: stringField(reply, "stdout"),
        stderr: stringField(reply, "stderr"),
      };
    },

    async writeFile(path, bytes, signal) {
      const filename =
        path
          .split("/")
          .pop()
          ?.replace(/[^A-Za-z0-9._-]/g, "_") || "file";
      if (bytes.byteLength <= BLAXEL_FS_MULTIPART_THRESHOLD_BYTES) {
        const form = uploadForm(bytes, filename);
        form.append("permissions", "0644");
        await sendWithoutReply(
          rest,
          "PUT",
          `filesystem/${filesystemPath(path)}`,
          {
            formData: form,
            signal,
            timeoutMs: transferTimeoutMs(bytes.byteLength),
          },
        );
        return;
      }
      await uploadMultipart(
        rest,
        filesystemPath(path),
        bytes,
        filename,
        signal,
      );
    },

    async readFile(path, options) {
      let raw: RestRawResponse | undefined;
      try {
        raw = await rest.requestRaw({
          path: `filesystem/${filesystemPath(path)}`,
          headers: { Accept: "application/octet-stream" },
          signal: options.signal,
          timeoutMs: transferTimeoutMs(options.maxBytes),
        });
        return await readBoundedBytes(
          raw.response,
          options.maxBytes,
          () => fileTooLarge(options.maxBytes),
          raw.signal,
        );
      } catch (error) {
        const aborted = callerAbort(options.signal);
        if (aborted) throw aborted;
        if (raw?.timedOut()) throw requestTimedOut();
        if (error instanceof BlaxelApiError) throw error;
        // A body that failed mid-read is a failed connection, wrapped and
        // scrubbed of what the connection may echo back.
        const detail = error instanceof Error ? error.message : String(error);
        throw apiError(
          `Blaxel request failed: ${redact(detail)}`,
          502,
          "infra",
          { kind: "network" },
        );
      } finally {
        raw?.dispose();
      }
    },
  };
}

function processWaitTimeout(identifier: string): BlaxelApiError {
  return apiError(
    `Blaxel process did not finish in time (${identifier}); it may still be running`,
    408,
    "infra",
    { kind: "timeout" },
  );
}

function fileTooLarge(maxBytes: number): BlaxelApiError {
  return apiError(`Remote file exceeds ${maxBytes} bytes limit`, 413, "setup", {
    kind: "too_large",
  });
}

/** Starts, fills and finishes a multipart upload, aborting it on failure. */
async function uploadMultipart(
  rest: RestClient,
  encodedPath: string,
  bytes: Uint8Array,
  filename: string,
  signal: AbortSignal | undefined,
): Promise<void> {
  // The caller's abort and the first part failure end the whole upload at
  // once, so parts still in flight stop instead of finishing after it.
  const uploadCancel = new AbortController();
  const upload = composeAbortSignal(
    Number.POSITIVE_INFINITY,
    signal,
    uploadCancel.signal,
  );
  try {
    const initiated = recordOf(
      await rest.json({
        method: "POST",
        path: `filesystem-multipart/initiate/${encodedPath}`,
        json: { permissions: "0644" },
        signal: upload.signal,
      }),
    );
    const uploadId = stringField(initiated, "uploadId");
    if (!uploadId) {
      throw invalidResponse("Blaxel multipart upload response has no uploadId");
    }
    const base = `filesystem-multipart/${encodeURIComponent(uploadId)}`;
    try {
      const partCount = Math.ceil(
        bytes.byteLength / BLAXEL_FS_MULTIPART_PART_BYTES,
      );
      const parts: Array<{ partNumber: number; etag?: string }> = [];
      let nextPart = 1;
      let stopped = false;
      let failure: Error | undefined;
      const worker = async (): Promise<void> => {
        while (!stopped) {
          const partNumber = nextPart;
          nextPart += 1;
          if (partNumber > partCount) return;
          const start = (partNumber - 1) * BLAXEL_FS_MULTIPART_PART_BYTES;
          const chunk = bytes.subarray(
            start,
            Math.min(start + BLAXEL_FS_MULTIPART_PART_BYTES, bytes.byteLength),
          );
          const form = uploadForm(chunk, filename);
          try {
            const reply = recordOf(
              await rest.json({
                method: "PUT",
                path: `${base}/part?partNumber=${partNumber}`,
                formData: form,
                signal: upload.signal,
                timeoutMs: transferTimeoutMs(chunk.byteLength),
              }),
            );
            parts.push({
              partNumber,
              ...(stringField(reply, "etag")
                ? { etag: stringField(reply, "etag") }
                : {}),
            });
          } catch (error) {
            if (!stopped) {
              stopped = true;
              failure =
                error instanceof Error ? error : new Error(String(error));
              // The parts still in flight end at once.
              uploadCancel.abort();
            }
            return;
          }
        }
      };
      await Promise.all(
        Array.from(
          {
            length: Math.min(
              partCount,
              BLAXEL_FS_MULTIPART_MAX_PARALLEL_UPLOADS,
            ),
          },
          () => worker(),
        ),
      );
      if (failure !== undefined) throw failure;
      // The parts are assembled in order.
      parts.sort((a, b) => a.partNumber - b.partNumber);
      await sendWithoutReply(rest, "POST", `${base}/complete`, {
        json: { parts },
        signal: upload.signal,
      });
    } catch (error) {
      const aborted = callerAbort(signal);
      // The upload is dropped so its parts do not stay in storage. The request
      // gets its own short deadline and outlives a caller that gave up, since
      // the cleanup is still wanted then. The original failure is reported.
      const abortDeadline = composeAbortSignal(MULTIPART_ABORT_TIMEOUT_MS);
      try {
        await sendWithoutReply(rest, "DELETE", `${base}/abort`, {
          signal: abortDeadline.signal,
        });
      } catch {
        // Best effort: the original error is reported either way.
      } finally {
        abortDeadline.dispose();
      }
      throw aborted ?? error;
    }
  } finally {
    upload.dispose();
  }
}
