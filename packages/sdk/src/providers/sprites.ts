/**
 * Fly.io Sprites 2 adapter built on the REST API with plain `fetch`.
 *
 * No Provider SDK is needed, so nothing is added to `externalPackages` and
 * the same code runs on Node, Bun and in Convex actions.
 */
import {
  assertHttpsPreviewUrl,
  assertPreviewPort,
  assertRemoteByteCountWithinLimit,
  assertRemoteRegularFileProbeWithinLimit,
  buildRemoteRegularFileSizeProbeCommand,
  IMAGE_SESSION_CREATE_DEADLINE_MS,
  isPreviewAbortError,
  previewUnsupportedError,
  ProviderAdapterError,
  reclassifySizeRejection,
  throwIfPreviewAborted,
  type AdapterPreviewUrlOptions,
  type DetachedPollOptions,
  type DetachedPollResult,
  type DetachedStartResult,
  type ExecOptions,
  type ExecResult,
  type FailureClass,
  type PreviewUrl,
  type ProviderCredentials,
  type ProviderDescriptor,
  type ProviderUsageSummary,
  type SandboxCreateSpec,
  type SandboxHandle,
  type SandboxProviderAdapter,
  type SessionCreateSpec,
  type SessionExecOptions,
  type SessionSandboxHandle,
  type SizeTableEntry,
} from "./adapter.js";
import {
  assertSafeSandboxPath,
  createTarGz,
  extractTarGz,
  shellQuote,
} from "./archive.js";
import { buildBoxdDetachedStartScript } from "./boxd.js";
import { PROVIDER_CATALOG } from "./catalog.js";
import { wrapWithProcessGroup } from "./daytona.js";
import { getDefaultProcessEnv, type ProviderEnv } from "./env.js";
import { base64ToUint8Array, decodeUtf8BoundarySafe } from "./utf8.js";

export const SPRITES_DESCRIPTOR: ProviderDescriptor = PROVIDER_CATALOG.find(
  (p) => p.id === "sprites",
)!;

/**
 * Pinned on every call: the base URL is never read from the environment, so
 * nothing can redirect a caller's token to another host.
 */
export const SPRITES_API_BASE_URL = "https://api.sprites.dev";

/**
 * Selects the Sprites 2 REST contract. Without this header the API answers
 * with the Sprites 1 shapes.
 */
export const SPRITES_API_VERSION = "2026-12-01";

/** Longest body one `fs/write` accepts; the API answers 413 `file_too_large` above it. */
export const SPRITES_FS_WRITE_MAX_BYTES = 16 * 1024 * 1024;

/** Server-side ceiling for one exec; a larger `timeout_ms` is refused with `timeout_ms_too_large`. */
export const SPRITES_MAX_EXEC_SECONDS = 600;

/** Longest keep-awake lease one request can take. */
export const SPRITES_MAX_KEEP_AWAKE_MS = 3_600_000;

/** Idle window bounds the API accepts for `config.idle_timeout_ms`. */
export const SPRITES_MIN_IDLE_TIMEOUT_MS = 10_000;
export const SPRITES_MAX_IDLE_TIMEOUT_MS = 86_400_000;

/** A Sprite holds at most 32 services, and the built-in `http` service is one of them. */
export const SPRITES_MAX_PREVIEW_PORTS = 31;

/** Backstop past the server's own exec deadline. */
const EXEC_BACKSTOP_GRACE_MS = 5_000;
const RUN_TIMEOUT_MARGIN_SECONDS = 60;
const SPRITES_JOBS_DIR = "/tmp/.kubik-jobs";
/** Prefix for the remote process-group PID file used by wrapWithProcessGroup. */
const SPRITES_PGID_FILE_PREFIX = "/tmp/.kubik-pgid-";
/** Bound for the best-effort guest process-group kill after abort or timeout. */
const GUEST_KILL_BUDGET_MS = 3_000;
/** Longest Sprite name the API accepts. */
const SPRITES_NAME_MAX_LENGTH = 64;
/** Bytes read from the guest per exec when downloading a file. */
const REMOTE_READ_SLICE_BYTES = 4 * 1024 * 1024;
/** Slice reads in flight at once when downloading a file. */
const REMOTE_READ_CONCURRENCY = 4;
/** Exec budget for one archive pack, unpack or staged file write. */
const FILE_EXEC_TIMEOUT_SECONDS = 120;
/**
 * Usage for a Sprite is read over this window before "now". A name is unique
 * for its Sprite's life and Kubik never reuses one, so the window only has to
 * outlast the longest Session.
 */
const SPRITES_USAGE_LOOKBACK_MS = 48 * 3_600_000;
/** The API publishes usage about five minutes after it is recorded. */
const SPRITES_USAGE_PUBLICATION_DELAY_MS = 5 * 60_000;

/** List prices per hour that the catalog entries are priced at. */
const SPRITES_CPU_HOUR_USD = 0.0385;
const SPRITES_GB_HOUR_USD = 0.021875;
const SPRITES_HOT_GB_HOUR_USD = 0.000683;
const SPRITES_COLD_GB_HOUR_USD = 0.000027;
const SPRITES_STORAGE_WRITE_USD_PER_1000 = 0.005;

/**
 * The slice of the global `fetch` the adapter uses, so tests can supply a
 * fake and Convex, Bun and Node all run the same code.
 */
export type SpritesFetch = (
  input: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: Uint8Array<ArrayBuffer> | string;
    signal?: AbortSignal;
  },
) => Promise<Response>;

export interface ResolvedSpritesCredentials {
  token: string;
  isByok: boolean;
}

/** Size limits the API rejects with `invalid_config`; such a rejection is a size it cannot serve. */
const SIZE_CONFIG_FIELDS: ReadonlySet<string> = new Set([
  "config.max_cpus",
  "config.max_ram_gb",
]);

/** Errors the exec endpoint reports inside a 200 stream for a malformed request. */
const EXEC_REQUEST_REJECTED_CODES: ReadonlySet<string> = new Set([
  "max_output_bytes_too_large",
  "pass_argv_or_command_not_both",
  "timeout_ms_too_large",
]);

/** Image and boot failures the caller has to fix, so no other Provider is tried. */
const SETUP_ERROR_CODES: ReadonlySet<string> = new Set([
  "image_auth_failed",
  "image_not_found",
  "image_pull_size_exceeded",
  "image_unsupported",
  "invalid_image_ref",
  "invalid_registry_auth",
  "max_disk_gb_smaller_than_image",
  "system_init_failed",
]);

/**
 * Platform failures after which the next Provider is tried instead, with the
 * status each is reported as.
 */
const INFRA_ERROR_STATUSES: ReadonlyMap<string, number> = new Map([
  ["concurrent_sprite_limit_exceeded", 429],
  ["image_build_timeout", 504],
  ["image_publish_failed", 502],
  ["name_being_deleted", 409],
  ["org_limit_exceeded", 429],
  ["rate_limited", 429],
  ["sprite_creation_rate_limited", 429],
  // The organization's plan blocks the request, which the caller cannot fix.
  ["sprite_spend_limit_reached", 403],
]);

/** An API error or a failed request, before it is classified for Kubik. */
class SpritesApiError extends Error {
  readonly status: number | undefined;
  readonly code: string | undefined;
  readonly field: string | undefined;

  constructor(info: {
    status?: number;
    code?: string;
    field?: string;
    message: string;
  }) {
    super(info.message);
    this.name = "SpritesApiError";
    this.status = info.status;
    this.code = info.code;
    this.field = info.field;
  }
}

function resolveSpritesCredentials(
  creds: ProviderCredentials | undefined,
  env: ProviderEnv,
): ResolvedSpritesCredentials | null {
  const byokToken = creds?.spritesToken?.trim();
  // Caller credentials are used on their own; the environment is consulted
  // only when the caller supplied none.
  if (byokToken) return { token: byokToken, isByok: true };
  if (creds?.byokOnly) return null;
  const fromEnv = env.SPRITES_TOKEN?.trim();
  return fromEnv ? { token: fromEnv, isByok: false } : null;
}

function requireSpritesCredentials(
  creds: ProviderCredentials | undefined,
  env: ProviderEnv,
): ResolvedSpritesCredentials {
  const resolved = resolveSpritesCredentials(creds, env);
  if (!resolved) {
    throw new ProviderAdapterError(
      "sprites",
      "setup",
      "SPRITES_TOKEN is not configured",
      401,
    );
  }
  return resolved;
}

function truncateMessage(text: string): string {
  const cleaned = text.replace(/\s+/g, " ").trim();
  return cleaned.length > 300 ? `${cleaned.slice(0, 300)}...` : cleaned;
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object"
    ? (value as Record<string, unknown>)
    : {};
}

function stringField(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

function joinedErrors(errors: unknown): string {
  if (Array.isArray(errors)) {
    return errors
      .filter((entry): entry is string => typeof entry === "string")
      .slice(0, 3)
      .join("; ");
  }
  if (errors !== null && typeof errors === "object") {
    return Object.values(errors)
      .flatMap((entries) => (Array.isArray(entries) ? entries : []))
      .filter((entry): entry is string => typeof entry === "string")
      .slice(0, 3)
      .join("; ");
  }
  return "";
}

/** Reads the code, message and field out of every error body shape the API uses. */
function spritesErrorFromJson(
  status: number | undefined,
  body: unknown,
): SpritesApiError {
  const record = recordOf(body);
  const nested = recordOf(record.error);
  const code = stringField(nested, "code") || stringField(record, "code");
  const field = stringField(recordOf(nested.details), "field");
  let message =
    stringField(record, "error") ||
    stringField(nested, "message") ||
    stringField(record, "message");
  if (!message) message = joinedErrors(record.errors);
  if (!message) message = code || `Sprites API HTTP ${status ?? 200}`;
  return new SpritesApiError({
    status,
    code: code || undefined,
    field: field || undefined,
    message: truncateMessage(message),
  });
}

function spritesErrorFromText(status: number, text: string): SpritesApiError {
  const body = parseJson(text);
  if (body !== undefined) return spritesErrorFromJson(status, body);
  return new SpritesApiError({ status, message: `Sprites API HTTP ${status}` });
}

/** An error the API reports inside a 2xx NDJSON stream instead of a status code. */
function spritesErrorFromEvent(
  event: Record<string, unknown>,
): SpritesApiError {
  const nested = recordOf(event.error);
  const code = stringField(nested, "code");
  return new SpritesApiError({
    code: code || undefined,
    field: stringField(recordOf(nested.details), "field") || undefined,
    message: truncateMessage(
      stringField(nested, "message") ||
        stringField(event, "message") ||
        code ||
        "Sprites operation failed",
    ),
  });
}

function networkError(error: unknown): SpritesApiError {
  const causeCode = stringField(recordOf(recordOf(error).cause), "code");
  const detail =
    causeCode || (error instanceof Error ? error.message : undefined);
  const suffix = typeof detail === "string" && detail ? ` (${detail})` : "";
  return new SpritesApiError({
    code: "network_error",
    message: `Sprites request failed${suffix}`,
  });
}

/**
 * True when the Sprite behind a handle no longer exists or is being deleted,
 * so work on it cannot continue.
 */
export function isSpritesSandboxGone(error: unknown): boolean {
  return (
    error instanceof ProviderAdapterError &&
    error.providerId === "sprites" &&
    error.status === 404 &&
    error.failureClass === "infra"
  );
}

/**
 * Classifies a Sprites failure. `context: "runtime"` treats a 404 as a Sprite
 * that is gone; on create a 404 is a rejected request. Image and limit errors
 * keep their documented class whatever status they arrive with.
 */
export function classifySpritesError(
  error: unknown,
  opts: { context?: "create" | "runtime" } = {},
): ProviderAdapterError {
  if (isPreviewAbortError(error)) throw error;
  if (error instanceof ProviderAdapterError) return error;
  const info =
    error instanceof SpritesApiError
      ? error
      : error instanceof Error
        ? networkError(error)
        : new SpritesApiError({ message: "Sprites request failed" });
  const fail = (failureClass: FailureClass, status?: number) =>
    new ProviderAdapterError("sprites", failureClass, info.message, status);
  const code = info.code ?? "";

  if (code === "network_error") return fail("infra", 502);
  // The server killed the command at its deadline.
  if (code === "exec_timeout") return fail("command", 408);
  const infraStatus = INFRA_ERROR_STATUSES.get(code);
  if (infraStatus !== undefined) return fail("infra", infraStatus);
  // Another attempt picks a fresh name, so a name collision is not final.
  if (code === "already_exists" && opts.context === "create") {
    return fail("infra", 409);
  }
  if (SETUP_ERROR_CODES.has(code)) {
    const rejected = info.status ?? 400;
    return fail("setup", rejected >= 400 && rejected < 500 ? rejected : 400);
  }
  if (code === "invalid_config" && SIZE_CONFIG_FIELDS.has(info.field ?? "")) {
    return fail("infra", 400);
  }
  if (EXEC_REQUEST_REJECTED_CODES.has(code)) return fail("setup", 400);

  const status = info.status;
  if (status === undefined) return fail("infra", 502);
  if (status === 401 || status === 403) return fail("setup", status);
  if (status === 404) {
    return opts.context === "runtime" ? fail("infra", 404) : fail("setup", 404);
  }
  if (status === 402 || status === 408 || status === 429 || status >= 500) {
    return fail("infra", status);
  }
  return fail("setup", status);
}

interface SpritesRequestContext {
  fetchImpl: SpritesFetch;
  token: string;
}

interface SpritesHttpResponse {
  status: number;
  text: string;
}

function apiHeaders(
  token: string,
  contentType: string | undefined,
): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    "Sprites-Api-Version": SPRITES_API_VERSION,
    ...(contentType ? { "Content-Type": contentType } : {}),
  };
}

function encodePathSegment(value: string): string {
  return encodeURIComponent(value);
}

/** Sends one JSON or binary request and reads the whole body as text. */
async function spritesRequest(
  ctx: SpritesRequestContext,
  method: string,
  path: string,
  body?: { json: unknown } | { bytes: Uint8Array<ArrayBuffer> },
): Promise<SpritesHttpResponse> {
  const isBytes = body !== undefined && "bytes" in body;
  let response: Response;
  try {
    response = await ctx.fetchImpl(`${SPRITES_API_BASE_URL}${path}`, {
      method,
      headers: apiHeaders(
        ctx.token,
        body === undefined
          ? undefined
          : isBytes
            ? "application/octet-stream"
            : "application/json",
      ),
      ...(body === undefined
        ? {}
        : { body: isBytes ? body.bytes : JSON.stringify(body.json) }),
    });
  } catch (error) {
    if (isPreviewAbortError(error)) throw error;
    throw networkError(error);
  }
  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    if (isPreviewAbortError(error)) throw error;
    throw networkError(error);
  }
  return { status: response.status, text };
}

function throwIfRejected(
  response: SpritesHttpResponse,
  opts: { context?: "create" | "runtime" },
): void {
  if (response.status < 200 || response.status >= 300) {
    throw classifySpritesError(
      spritesErrorFromText(response.status, response.text),
      opts,
    );
  }
}

/** Throws when an NDJSON body the API answered with 200 carries an error event. */
function assertNoStreamError(text: string): void {
  for (const line of text.split("\n")) {
    if (!line.trim()) continue;
    const event = recordOf(parseJson(line));
    if (event.type === "error") throw spritesErrorFromEvent(event);
  }
}

async function readJson<T>(
  ctx: SpritesRequestContext,
  method: string,
  path: string,
  body?: unknown,
  opts: { context?: "create" | "runtime" } = {},
): Promise<T> {
  const response = await spritesRequest(ctx, method, path, { json: body });
  return parseJsonResponse<T>(response, opts);
}

/**
 * Reads a JSON response, rejecting a non-2xx status and the error payload the
 * API can also send with status 200 in place of a record.
 */
function parseJsonResponse<T>(
  response: SpritesHttpResponse,
  opts: { context?: "create" | "runtime" },
): T {
  throwIfRejected(response, opts);
  const parsed = parseJson(response.text);
  if (parsed === undefined) {
    try {
      assertNoStreamError(response.text);
    } catch (error) {
      throw classifySpritesError(error, opts);
    }
    throw new ProviderAdapterError(
      "sprites",
      "infra",
      "Sprites API returned a response that is not JSON",
      502,
    );
  }
  const record = recordOf(parsed);
  const hasStringError =
    typeof record.error === "string" && record.error.length > 0;
  const hasObjectError =
    record.error !== null &&
    typeof record.error === "object" &&
    !Array.isArray(record.error);
  const isErrorEvent = record.type === "error";
  if ((isErrorEvent || hasStringError || hasObjectError) && !record.name) {
    // No status: a 200 says nothing about the class, so the code decides.
    throw classifySpritesError(spritesErrorFromJson(undefined, record), opts);
  }
  return parsed as T;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

/** The fields of a Sprite response the adapter reads. */
export interface SpritesSpriteRecord {
  readonly name: string;
  readonly status?: string;
  readonly services?: Record<
    string,
    {
      endpoint?: { port?: number; protocol?: string } | null;
      exposure?: string;
      public_url?: string | null;
    }
  >;
}

/** Deletes a Sprite. One already gone counts as deleted; a transient failure is retried once. */
async function deleteSprite(
  ctx: SpritesRequestContext,
  name: string,
): Promise<void> {
  const path = `/v1/sprites/${encodePathSegment(name)}`;
  let lastError: unknown;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let response: SpritesHttpResponse | undefined;
    try {
      response = await spritesRequest(ctx, "DELETE", path);
    } catch (error) {
      if (isPreviewAbortError(error)) throw error;
      lastError = classifySpritesError(error, { context: "runtime" });
      if (attempt === 1) break;
      await delay(500);
      continue;
    }
    if (response.status === 204 || response.status === 404) return;
    lastError = classifySpritesError(
      spritesErrorFromText(response.status, response.text),
      { context: "runtime" },
    );
    const transient =
      lastError instanceof ProviderAdapterError &&
      lastError.failureClass === "infra";
    if (!transient || attempt === 1) break;
    await delay(500);
  }
  throw lastError;
}

function cancelledError(): ProviderAdapterError {
  return new ProviderAdapterError(
    "sprites",
    "infra",
    "Sandbox boot cancelled on Fly Sprites",
    499,
  );
}

/**
 * Creates a Sprite and returns once it is running. The create request itself
 * is never aborted: the API creates the Sprite whether or not anyone is still
 * listening. Every failure short of a 4xx rejection may have left a Sprite
 * behind, so its name is deleted, and deleted again if the answer arrives late.
 */
async function createSprite(
  ctx: SpritesRequestContext,
  body: Record<string, unknown> & { name: string },
  opts: { deadlineMs?: number; signal?: AbortSignal } = {},
): Promise<SpritesSpriteRecord> {
  const name = body.name;
  /** True once the API refused the request, so no Sprite was created. */
  let rejected = false;
  const pending = (async (): Promise<SpritesSpriteRecord> => {
    const response = await spritesRequest(ctx, "POST", "/v1/sprites", {
      json: body,
    });
    rejected =
      response.status >= 400 &&
      response.status < 500 &&
      response.status !== 408;
    return parseJsonResponse<SpritesSpriteRecord>(response, {
      context: "create",
    });
  })();
  const discard = (): Promise<void> => deleteSprite(ctx, name).catch(() => {});
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let cancelled = false;
  let onAbort: (() => void) | undefined;
  let sprite: SpritesSpriteRecord;
  try {
    sprite = await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        if (opts.signal) {
          if (opts.signal.aborted) {
            cancelled = true;
            reject(cancelledError());
            return;
          }
          onAbort = () => {
            cancelled = true;
            reject(cancelledError());
          };
          opts.signal.addEventListener("abort", onAbort, { once: true });
        }
        if (opts.deadlineMs !== undefined) {
          timer = setTimeout(
            () => {
              timedOut = true;
              reject(
                new ProviderAdapterError(
                  "sprites",
                  "infra",
                  `Fly Sprites create exceeded ${opts.deadlineMs}ms`,
                  504,
                ),
              );
            },
            Math.max(0, opts.deadlineMs),
          );
        }
      }),
    ]);
  } catch (error) {
    if (timedOut || cancelled) {
      // The caller is told at once; neither delete is awaited.
      void discard();
      void pending.then(discard, () => (rejected ? undefined : discard()));
    } else if (!rejected) {
      await discard();
    }
    throw classifySpritesError(error, { context: "create" });
  } finally {
    clearTimeout(timer);
    if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
  }
  if (!sprite.name) {
    await discard();
    throw new ProviderAdapterError(
      "sprites",
      "infra",
      "Sprites create response did not name the Sprite",
      502,
    );
  }
  return sprite;
}

/** One event of an exec NDJSON stream. */
export interface SpritesExecEvent {
  readonly type: string;
  readonly data?: string;
  readonly encoding?: string;
  readonly exit_status?: number;
  readonly error?: { code?: string; message?: string };
}

/** Hands every non-empty NDJSON line of a streamed response to `onLine`. */
async function readNdjson(
  response: Response,
  onLine: (line: string) => void,
): Promise<void> {
  const emit = (text: string): void => {
    for (const line of text.split("\n")) {
      if (line.trim()) onLine(line);
    }
  };
  if (!response.body) {
    emit(await response.text());
    return;
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const cut = buffer.lastIndexOf("\n");
      if (cut !== -1) {
        emit(buffer.slice(0, cut));
        buffer = buffer.slice(cut + 1);
      }
    }
    buffer += decoder.decode();
    emit(buffer);
  } catch (error) {
    // Stop the server streaming a response nobody will read.
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

/** Streams one exec, handing every event to `onEvent` as it arrives. */
async function streamSpritesExec(
  ctx: SpritesRequestContext,
  name: string,
  body: Record<string, unknown>,
  onEvent: (event: SpritesExecEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  let response: Response;
  try {
    response = await ctx.fetchImpl(
      `${SPRITES_API_BASE_URL}/v1/sprites/${encodePathSegment(name)}/exec`,
      {
        method: "POST",
        headers: apiHeaders(ctx.token, "application/json"),
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      },
    );
  } catch (error) {
    if (isPreviewAbortError(error)) throw error;
    throw networkError(error);
  }
  if (response.status < 200 || response.status >= 300) {
    let text = "";
    try {
      text = await response.text();
    } catch {
      // The status alone is enough to classify the failure.
    }
    throw classifySpritesError(spritesErrorFromText(response.status, text), {
      context: "runtime",
    });
  }
  try {
    await readNdjson(response, (line) => {
      const event = parseJson(line);
      if (event === undefined) {
        throw new ProviderAdapterError(
          "sprites",
          "infra",
          "Sprites exec stream returned a line that is not JSON",
          502,
        );
      }
      onEvent(event as SpritesExecEvent);
    });
  } catch (error) {
    if (isPreviewAbortError(error)) throw error;
    if (error instanceof ProviderAdapterError) throw error;
    throw networkError(error);
  }
}

/** Clamps an exec timeout to a whole second inside the server's ceiling. */
export function clampSpritesExecSeconds(timeoutSeconds: number): number {
  if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) return 1;
  return Math.min(SPRITES_MAX_EXEC_SECONDS, Math.ceil(timeoutSeconds));
}

/** Idle window that keeps a Sprite awake for a lifetime, inside the API bounds. */
export function spritesIdleTimeoutMs(lifetimeSeconds: number): number {
  const safeLifetime = Number.isFinite(lifetimeSeconds)
    ? Math.max(0, Math.ceil(lifetimeSeconds))
    : 0;
  return Math.min(
    SPRITES_MAX_IDLE_TIMEOUT_MS,
    Math.max(SPRITES_MIN_IDLE_TIMEOUT_MS, safeLifetime * 1000),
  );
}

/** Re-executes a command under bash when the image has one; `/bin/sh` on Sprites is dash. */
function execUnderBash(command: string): string {
  const quoted = shellQuote(command);
  return `if command -v bash >/dev/null 2>&1; then exec bash -c ${quoted}; else eval ${quoted}; fi`;
}

function spritesPgidFile(token: string): string {
  return `${SPRITES_PGID_FILE_PREFIX}${token.replace(/[^a-zA-Z0-9_-]/g, "")}`;
}

function base64EventBytes(event: SpritesExecEvent): Uint8Array {
  return base64ToUint8Array(event.data ?? "");
}

export interface SpritesExecCommandOptions {
  /**
   * Wrap the command in a PID-file process group so caller abort and timeout
   * can kill the whole guest process tree. Disabled for internal probes that
   * manage their own process groups.
   */
  wrapProcessGroup?: boolean;
}

async function execSpritesCommand(
  ctx: SpritesRequestContext,
  name: string,
  command: string,
  opts: SessionExecOptions,
  execOpts?: SpritesExecCommandOptions,
): Promise<ExecResult> {
  const startedAt = Date.now();
  const timeoutSeconds = clampSpritesExecSeconds(opts.timeoutSeconds);
  const timeoutMs = timeoutSeconds * 1000;
  const workdir = opts.cwd?.trim()
    ? assertSafeSandboxPath(opts.cwd)
    : undefined;
  const timedOut = () =>
    new ProviderAdapterError(
      "sprites",
      "command",
      `Sprites command timed out after ${timeoutSeconds}s`,
      408,
    );
  const aborted = () =>
    new ProviderAdapterError(
      "sprites",
      "command",
      "Sprites command was aborted",
      408,
    );
  if (opts.signal?.aborted) throw aborted();

  const pgidFile =
    execOpts?.wrapProcessGroup === false
      ? null
      : spritesPgidFile(globalThis.crypto.randomUUID());
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  /** The guest kill started by an abort or the backstop, awaited before the caller is told. */
  let guestKill: Promise<void> | null = null;
  let rejectGuard!: (error: ProviderAdapterError) => void;
  const guard = new Promise<never>((_, reject) => {
    rejectGuard = reject;
  });
  guard.catch(() => {});
  // Aborting the fetch does not stop the remote command, so the guest process
  // group is killed separately.
  const execController = new AbortController();

  const clearBackstop = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  /** Best-effort guest process-group kill, bounded to about 3 s and never throwing. */
  const killGuestProcessGroup = (): Promise<void> => {
    if (!pgidFile) return Promise.resolve();
    const file = shellQuote(pgidFile);
    const killScript = [
      `pid=$(cat ${file} 2>/dev/null || true)`,
      `case "$pid" in`,
      `  ''|*[!0-9]*) ;;`,
      `  *)`,
      `    kill -TERM -"$pid" "$pid" 2>/dev/null || true`,
      `    sleep 0.2`,
      `    kill -KILL -"$pid" "$pid" 2>/dev/null || true`,
      `    ;;`,
      `esac`,
      `rm -f ${file}`,
    ].join("\n");
    const killExec = streamSpritesExec(
      ctx,
      name,
      { command: killScript, timeout_ms: GUEST_KILL_BUDGET_MS, stream: false },
      () => {},
    ).then(
      () => undefined,
      () => undefined,
    );
    const bound = new Promise<void>((resolve) => {
      const boundTimer = setTimeout(resolve, GUEST_KILL_BUDGET_MS);
      (boundTimer as { unref?: () => void }).unref?.();
    });
    return Promise.race([killExec, bound]);
  };

  // Once settled (aborted, timed out, or completed), never forward stream
  // chunks to the caller's callbacks.
  const safeOnStdout = opts.onStdout
    ? (chunk: string): void => {
        if (!settled) opts.onStdout!(chunk);
      }
    : undefined;
  const safeOnStderr = opts.onStderr
    ? (chunk: string): void => {
        if (!settled) opts.onStderr!(chunk);
      }
    : undefined;

  if (opts.signal) {
    onAbort = () => {
      if (settled) return;
      settled = true;
      clearBackstop();
      rejectGuard(aborted());
      execController.abort();
      guestKill = killGuestProcessGroup();
    };
    opts.signal.addEventListener("abort", onAbort, { once: true });
  }

  const run = async (): Promise<ExecResult> => {
    let stdout = "";
    let stderr = "";
    let exitStatus: number | undefined;
    let streamError: SpritesApiError | undefined;
    const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
    const forward = (stream: "stdout" | "stderr", bytes: Uint8Array): void => {
      const text = decoders[stream].decode(bytes, { stream: true });
      if (!text) return;
      if (stream === "stdout") {
        stdout += text;
        safeOnStdout?.(text);
      } else {
        stderr += text;
        safeOnStderr?.(text);
      }
    };
    const effectiveCommand = pgidFile
      ? wrapWithProcessGroup(execUnderBash(command), pgidFile, true)
      : command;
    // The backstop starts with the request because the stream resolves only
    // once the command and every process holding its output pipes have exited.
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectGuard(timedOut());
      execController.abort();
      guestKill = killGuestProcessGroup();
    }, timeoutMs + EXEC_BACKSTOP_GRACE_MS);
    (timer as { unref?: () => void }).unref?.();

    await streamSpritesExec(
      ctx,
      name,
      {
        command: effectiveCommand,
        timeout_ms: timeoutMs,
        output_encoding: "base64",
        ...(workdir ? { dir: workdir } : {}),
      },
      (event) => {
        if (streamError) return;
        if (event.type === "stdout" || event.type === "stderr") {
          if (event.encoding !== "base64") {
            streamError = new SpritesApiError({
              message: "Sprites exec stream was not base64 encoded",
            });
            return;
          }
          forward(event.type, base64EventBytes(event));
        } else if (event.type === "exec") {
          exitStatus =
            typeof event.exit_status === "number" &&
            Number.isInteger(event.exit_status)
              ? event.exit_status
              : undefined;
        } else if (event.type === "error") {
          streamError = spritesErrorFromEvent(recordOf({ error: event.error }));
        }
      },
      execController.signal,
    );
    for (const stream of ["stdout", "stderr"] as const) {
      const tail = decoders[stream].decode();
      if (!tail) continue;
      if (stream === "stdout") {
        stdout += tail;
        safeOnStdout?.(tail);
      } else {
        stderr += tail;
        safeOnStderr?.(tail);
      }
    }
    if (streamError) throw streamError;
    if (exitStatus === undefined) {
      throw new ProviderAdapterError(
        "sprites",
        "infra",
        "Sprites exec stream ended without an exit status",
        502,
      );
    }
    return {
      exitCode: exitStatus,
      stdout,
      stderr,
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  };

  // Attach a no-op catch so the losing side of the race never surfaces an
  // unhandled rejection after the caller-visible promise has settled.
  const runPromise = run();
  runPromise.catch(() => {});

  try {
    return await Promise.race([runPromise, guard]);
  } catch (error) {
    // Settle at once, so no further output reaches the caller and no backstop
    // fires while the guest kill below is awaited.
    settled = true;
    clearBackstop();
    const classified = classifySpritesError(error, { context: "runtime" });
    // A server-side deadline also leaves orphans inside the process group.
    const kill =
      guestKill ?? (classified.status === 408 ? killGuestProcessGroup() : null);
    if (kill) await kill;
    throw classified;
  } finally {
    settled = true;
    clearBackstop();
    if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
  }
}

const IMAGE_DIGEST_PATTERN = /^(.+)@sha256:[0-9a-f]{64}$/;
/** An OCI tag: letters, digits, `_`, `.` and `-`, starting with a letter, digit or `_`. */
const IMAGE_TAG_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;

/**
 * Sprites boots an image with an explicit tag other than `latest`, or a
 * digest. Routing validates the same rule before it selects a Provider; this
 * refuses a bad reference before any request is sent.
 */
export function assertSpritesImageRef(image: string): string {
  const digest = IMAGE_DIGEST_PATTERN.exec(image);
  const shapeOk =
    image.length > 0 &&
    image.length <= 512 &&
    // eslint-disable-next-line no-control-regex
    !/[\s\u0000-\u001f\u007f]/.test(image) &&
    !image.includes("://");
  const lastSegment = (digest ? digest[1] : image).split("/").pop() ?? "";
  const colonIndex = lastSegment.indexOf(":");
  const tag = colonIndex === -1 ? "" : lastSegment.slice(colonIndex + 1);
  const pinnedTag =
    colonIndex !== -1 &&
    IMAGE_TAG_PATTERN.test(tag) &&
    tag.toLowerCase() !== "latest";
  // `@` is only ever the start of a digest.
  const valid =
    shapeOk &&
    (!image.includes("@") || digest !== null) &&
    (digest !== null || pinnedTag);
  if (!valid) {
    throw new ProviderAdapterError(
      "sprites",
      "setup",
      'Fly Sprites needs an image with an explicit tag (not "latest") or a @sha256 digest',
      400,
    );
  }
  return image;
}

/** Lowercase DNS-safe name the API accepts, unique per owner, attempt and random suffix. */
export function buildSpriteName(
  kind: "run" | "session",
  ownerId: string,
  attemptNumber: number,
): string {
  const cleanOwner = ownerId
    .slice(-8)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "x");
  const suffix = globalThis.crypto
    .randomUUID()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 8);
  const attempt = Number.isFinite(attemptNumber)
    ? Math.max(0, Math.floor(attemptNumber))
    : 0;
  const name = `kubik-${kind}-${cleanOwner || "0"}-${attempt}-${suffix}`;
  return name.slice(0, SPRITES_NAME_MAX_LENGTH).replace(/-+$/, "");
}

/** Label values may use letters, digits and `_ . : = -`, and must start with a letter or digit. */
function labelValue(value: string): string | undefined {
  const cleaned = value.replace(/[^A-Za-z0-9_.:=-]/g, "x").slice(0, 120);
  return /^[A-Za-z0-9]/.test(cleaned) ? cleaned : undefined;
}

function buildCreateBody(
  kind: "run" | "session",
  ownerId: string,
  attemptNumber: number,
  size: SizeTableEntry,
  image: string | undefined,
  idleTimeoutMs: number,
): Record<string, unknown> & { name: string } {
  const labels = [`kubik-${kind}=${ownerId}`, `kubik-attempt=${attemptNumber}`]
    .map(labelValue)
    .filter((label): label is string => label !== undefined);
  return {
    name: buildSpriteName(kind, ownerId, attemptNumber),
    labels,
    // Sizes are always pinned so a Sprite never gets the 8 vCPU / 8 GiB
    // platform default, and the disk is ephemeral so a leaked Sprite that
    // stops never accrues stored-data charges.
    config: {
      max_cpus: Math.max(1, Math.round(size.vcpu)),
      max_ram_gb: Math.max(1, size.memoryGb),
      ephemeral_disk: true,
      idle_timeout_ms: idleTimeoutMs,
      ...(image ? { image_url: image } : {}),
    },
  };
}

/**
 * Builds a BusyBox and uutils-safe detached poll script. The `dd` slice falls
 * back to `tail -c +N | head -c M` for images whose `dd` lacks
 * `iflag=skip_bytes,count_bytes`. The output format matches the Boxd job
 * directory layout (`STATUS`/`OUT`/`ERR` lines).
 */
export function buildSpritesDetachedPollScript(
  jobDir: string,
  stdoutOffset: number,
  stderrOffset: number,
  maxBytes: number,
): string {
  const safeJobDir = assertSafeSandboxPath(jobDir);
  const outOff = Math.max(0, Math.floor(stdoutOffset));
  const errOff = Math.max(0, Math.floor(stderrOffset));
  const maxSlice = Math.max(1, Math.floor(maxBytes));
  const slice = (file: string, offset: number): string =>
    `{ dd iflag=skip_bytes,count_bytes skip=${offset} count=${maxSlice} bs=65536 status=none < "$d/${file}" 2>/dev/null || tail -c +${offset + 1} "$d/${file}" 2>/dev/null | head -c ${maxSlice}; } | base64 2>/dev/null | tr -d '\\r\\n'`;
  const sizeOf = (file: string): string =>
    `$(stat -c %s -- "$d/${file}" 2>/dev/null || wc -c < "$d/${file}" | tr -d ' ')`;
  return [
    `d=${shellQuote(safeJobDir)}`,
    `if [ ! -d "$d" ]; then echo "STATUS missing"; exit 0; fi`,
    `st="lost"`,
    `if [ -s "$d/exit" ]; then st="exited $(cat -- "$d/exit")";`,
    `elif [ "$(cat -- "$d/boot" 2>/dev/null)" = "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || echo noboot)" ] && p=$(cat -- "$d/pid" 2>/dev/null) && [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then st="running";`,
    `fi`,
    `osz=0; ob64=""`,
    `if [ -f "$d/out" ]; then osz=${sizeOf("out")}; ob64=$(${slice("out", outOff)}); fi`,
    `esz=0; eb64=""`,
    `if [ -f "$d/err" ]; then esz=${sizeOf("err")}; eb64=$(${slice("err", errOff)}); fi`,
    `echo "STATUS $st"`,
    `echo "OUT $osz $ob64"`,
    `echo "ERR $esz $eb64"`,
  ].join("\n");
}

/**
 * Parses Sprites detached poll output, failing closed with a 502 infra error
 * on any malformed input: a missing STATUS, OUT or ERR line, a non-numeric or
 * out-of-range byte count, or an empty slice while unread bytes remain (which
 * means the probe silently failed). A job whose directory is gone is lost.
 */
export function parseSpritesDetachedPollOutput(
  rawStdout: string,
  stdoutOffset: number,
  stderrOffset: number,
): DetachedPollResult {
  const fail = (detail: string): ProviderAdapterError =>
    new ProviderAdapterError(
      "sprites",
      "infra",
      `Sprites detached poll returned malformed output: ${detail}`,
      502,
    );
  const lost: DetachedPollResult = {
    status: "lost",
    stdoutChunk: "",
    stderrChunk: "",
    nextStdoutOffset: stdoutOffset,
    nextStderrOffset: stderrOffset,
  };

  const lines = rawStdout.split(/\r?\n/);
  const statusLine = lines.find((line) => line.startsWith("STATUS "));
  if (!statusLine) throw fail("missing STATUS line");
  // The probe exits right after this line when the job directory is gone,
  // so a lost job is reported before any OUT or ERR line is required.
  const statusBody = statusLine.slice("STATUS ".length).trim();
  if (statusBody === "missing" || statusBody === "lost") return lost;

  const outLine = lines.find((line) => line.startsWith("OUT "));
  const errLine = lines.find((line) => line.startsWith("ERR "));
  if (!outLine) throw fail("missing OUT line");
  if (!errLine) throw fail("missing ERR line");

  const outMatch = /^OUT\s+(\d+)\s*(.*)$/.exec(outLine);
  const errMatch = /^ERR\s+(\d+)\s*(.*)$/.exec(errLine);
  if (!outMatch) throw fail(`non-numeric OUT line: ${outLine}`);
  if (!errMatch) throw fail(`non-numeric ERR line: ${errLine}`);

  const totalOutBytes = Number.parseInt(outMatch[1], 10);
  const totalErrBytes = Number.parseInt(errMatch[1], 10);
  if (!Number.isSafeInteger(totalOutBytes) || totalOutBytes < 0) {
    throw fail(`out-of-range OUT byte count: ${outMatch[1]}`);
  }
  if (!Number.isSafeInteger(totalErrBytes) || totalErrBytes < 0) {
    throw fail(`out-of-range ERR byte count: ${errMatch[1]}`);
  }

  const outB64 = outMatch[2].trim();
  const errB64 = errMatch[2].trim();
  const outBytes = outB64 ? base64ToUint8Array(outB64) : new Uint8Array(0);
  const errBytes = errB64 ? base64ToUint8Array(errB64) : new Uint8Array(0);

  if (totalOutBytes > stdoutOffset && outBytes.length === 0) {
    throw fail(
      `empty OUT slice with ${totalOutBytes - stdoutOffset} unread bytes`,
    );
  }
  if (totalErrBytes > stderrOffset && errBytes.length === 0) {
    throw fail(
      `empty ERR slice with ${totalErrBytes - stderrOffset} unread bytes`,
    );
  }

  const exitedMatch = /^exited\s+(-?\d+)/.exec(statusBody);
  const cmdExited = exitedMatch !== null;
  const exitCode = exitedMatch
    ? Number.parseInt(exitedMatch[1], 10)
    : undefined;

  const hasMoreOut = stdoutOffset + outBytes.length < totalOutBytes;
  const hasMoreErr = stderrOffset + errBytes.length < totalErrBytes;

  const outDecoded = decodeUtf8BoundarySafe(outBytes, cmdExited && !hasMoreOut);
  const errDecoded = decodeUtf8BoundarySafe(errBytes, cmdExited && !hasMoreErr);

  const nextStdoutOffset = stdoutOffset + outDecoded.consumedBytes;
  const nextStderrOffset = stderrOffset + errDecoded.consumedBytes;

  const fullyDrained =
    cmdExited &&
    nextStdoutOffset >= totalOutBytes &&
    nextStderrOffset >= totalErrBytes;

  return {
    status: fullyDrained ? "exited" : "running",
    ...(fullyDrained ? { exitCode: exitCode ?? 0 } : {}),
    stdoutChunk: outDecoded.text,
    stderrChunk: errDecoded.text,
    nextStdoutOffset,
    nextStderrOffset,
  };
}

type ExecInternal = (
  command: string,
  opts: SessionExecOptions,
) => Promise<ExecResult>;

function concatBytes(parts: Uint8Array[], totalBytes: number): Uint8Array {
  if (parts.length === 1) return parts[0];
  const joined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const part of parts) {
    joined.set(part, offset);
    offset += part.byteLength;
  }
  return joined;
}

function splitBytes(bytes: Uint8Array, maxBytes: number): Uint8Array[] {
  const chunks: Uint8Array[] = [];
  for (let offset = 0; offset < bytes.byteLength; offset += maxBytes) {
    chunks.push(
      bytes.subarray(offset, Math.min(bytes.byteLength, offset + maxBytes)),
    );
  }
  return chunks;
}

/**
 * Guest script that verifies every staged chunk's size, concatenates them
 * into a temporary file, renames it over the target, and removes the staging
 * directory. It runs as the image's default user, so the file ends up owned
 * by the same user the caller's commands run as.
 */
function buildStagedConcatScript(
  stageDir: string,
  targetPath: string,
  chunkLengths: number[],
): string {
  const tmp = `${targetPath}.kubik-tmp-${globalThis.crypto.randomUUID().replace(/-/g, "")}`;
  const parent = targetPath.slice(0, targetPath.lastIndexOf("/"));
  return [
    `set -e`,
    `d=${shellQuote(stageDir)}`,
    `t=${shellQuote(targetPath)}`,
    `tmp=${shellQuote(tmp)}`,
    `if [ -d "$t" ]; then echo 'kubik: target path is a directory' >&2; exit 1; fi`,
    ...(parent && parent !== "/" ? [`mkdir -p ${shellQuote(parent)}`] : []),
    `: > "$tmp"`,
    ...chunkLengths.flatMap((length, index) => [
      `n=$(wc -c < ${shellQuote(`${stageDir}/part.${index}`)} | tr -d ' \\n')`,
      `[ "$n" = ${shellQuote(String(length))} ] || { echo 'kubik: staged chunk ${index} has the wrong size' >&2; exit 1; }`,
      `cat ${shellQuote(`${stageDir}/part.${index}`)} >> "$tmp"`,
    ]),
    `mv -f "$tmp" "$t"`,
    `rm -rf "$d"`,
  ].join("\n");
}

async function writeStagedChunk(
  ctx: SpritesRequestContext,
  name: string,
  partPath: string,
  chunk: Uint8Array,
): Promise<void> {
  const query = `?path=${encodeURIComponent(partPath)}&mkdirParents=true`;
  // A fresh copy backed by its own ArrayBuffer is a `fetch` body on every
  // runtime's types, whatever buffer the caller's slice views.
  const staged = new Uint8Array(chunk.byteLength);
  staged.set(chunk);
  const response = await spritesRequest(
    ctx,
    "PUT",
    `/v1/sprites/${encodePathSegment(name)}/fs/write${query}`,
    { bytes: staged },
  );
  throwIfRejected(response, { context: "runtime" });
  const written = recordOf(parseJson(response.text)).size;
  if (written !== chunk.byteLength) {
    throw new ProviderAdapterError(
      "sprites",
      "infra",
      "Sprites accepted an incomplete file write",
      502,
    );
  }
}

/**
 * Writes a file the default user owns. `fs/write` runs as root and leaves
 * root-owned files and directories behind, which the caller's commands could
 * neither modify nor `chmod`, and it caps one request at 16 MiB. So the bytes
 * are staged in a directory the default user created and concatenated there.
 */
async function writeBytesAsUser(
  ctx: SpritesRequestContext,
  name: string,
  execInternal: ExecInternal,
  targetPath: string,
  bytes: Uint8Array,
): Promise<void> {
  const stageDir = `/tmp/.kubik-upload-${globalThis.crypto.randomUUID()}`;
  const makeStage = await execInternal(
    `mkdir -p -m 700 ${shellQuote(stageDir)}`,
    {
      timeoutSeconds: 30,
    },
  );
  if (makeStage.exitCode !== 0) {
    throw new ProviderAdapterError(
      "sprites",
      "setup",
      truncateMessage(makeStage.stderr) ||
        "Fly Sprites could not create an upload staging directory",
      400,
    );
  }
  try {
    const chunks = splitBytes(bytes, SPRITES_FS_WRITE_MAX_BYTES);
    for (const [index, chunk] of chunks.entries()) {
      await writeStagedChunk(ctx, name, `${stageDir}/part.${index}`, chunk);
    }
    const concat = await execInternal(
      buildStagedConcatScript(
        stageDir,
        targetPath,
        chunks.map((chunk) => chunk.byteLength),
      ),
      { timeoutSeconds: FILE_EXEC_TIMEOUT_SECONDS },
    );
    if (concat.exitCode !== 0) {
      throw new ProviderAdapterError(
        "sprites",
        "setup",
        truncateMessage(concat.stderr) ||
          "Fly Sprites could not write the file",
        400,
      );
    }
  } catch (error) {
    await execInternal(`rm -rf ${shellQuote(stageDir)}`, {
      timeoutSeconds: 15,
    }).catch(() => {});
    throw error;
  }
}

/**
 * Reads a regular file in slices and fails closed on any short or unreadable
 * slice. Slices are read a few at a time: the API streams exec output slowly,
 * and concurrent execs overlap that wait.
 */
async function readRemoteBytes(
  execInternal: ExecInternal,
  safePath: string,
  byteSize: number,
): Promise<Uint8Array> {
  const sliceCount = Math.ceil(byteSize / REMOTE_READ_SLICE_BYTES);
  const parts = new Array<Uint8Array>(sliceCount);
  let nextSlice = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = nextSlice;
      nextSlice += 1;
      if (index >= sliceCount) return;
      const offset = index * REMOTE_READ_SLICE_BYTES;
      const count = Math.min(REMOTE_READ_SLICE_BYTES, byteSize - offset);
      try {
        const slice = await execInternal(
          `tail -c +${offset + 1} ${shellQuote(safePath)} | head -c ${count} | base64 | tr -d '\\n'`,
          { timeoutSeconds: FILE_EXEC_TIMEOUT_SECONDS },
        );
        const bytes =
          slice.exitCode === 0 ? base64ToUint8Array(slice.stdout.trim()) : null;
        if (!bytes || bytes.byteLength !== count) {
          throw new ProviderAdapterError(
            "sprites",
            "infra",
            "Sprites could not read the remote file in full",
            502,
          );
        }
        parts[index] = bytes;
      } catch (error) {
        // Let the other workers finish their current slice and stop.
        nextSlice = sliceCount;
        throw error;
      }
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(REMOTE_READ_CONCURRENCY, sliceCount) }, () =>
      worker(),
    ),
  );
  return concatBytes(parts, byteSize);
}

function fileMissingError(): ProviderAdapterError {
  return new ProviderAdapterError(
    "sprites",
    "setup",
    "Remote file does not exist",
    404,
  );
}

async function putService(
  ctx: SpritesRequestContext,
  name: string,
  serviceName: string,
  port: number,
): Promise<void> {
  // A service with only an endpoint routes the port to whatever listens on
  // it, so the caller's own server needs no platform-supervised process.
  const response = await spritesRequest(
    ctx,
    "PUT",
    `/v1/sprites/${encodePathSegment(name)}/services/${encodePathSegment(serviceName)}`,
    { json: { endpoint: { port, protocol: "http" } } },
  );
  throwIfRejected(response, { context: "runtime" });
  assertNoStreamError(response.text);
}

/** Keeps a Sprite awake through work no exec covers; a lease replaces any earlier one. */
async function keepSpriteAwake(
  ctx: SpritesRequestContext,
  name: string,
  durationMs: number,
): Promise<void> {
  await readJson<unknown>(
    ctx,
    "POST",
    `/v1/sprites/${encodePathSegment(name)}/keep-awake`,
    { duration_ms: durationMs },
    { context: "runtime" },
  );
}

/**
 * Time left on the active keep-awake lease. Zero when there is none or it
 * cannot be read; the renewal that follows reports a Sprite that is gone.
 */
async function activeKeepAwakeMs(
  ctx: SpritesRequestContext,
  name: string,
): Promise<number> {
  try {
    const lease = await readJson<unknown>(
      ctx,
      "GET",
      `/v1/sprites/${encodePathSegment(name)}/keep-awake`,
      undefined,
      { context: "runtime" },
    );
    const until = recordOf(lease).keep_awake_until_ms;
    return typeof until === "number" && Number.isFinite(until)
      ? Math.max(0, Math.ceil(until - Date.now()))
      : 0;
  } catch {
    return 0;
  }
}

/** Keep-awake lease for a Session TTL: at least a minute, at most the API's one hour. */
export function spritesKeepAwakeDurationMs(ttlSeconds: number): number {
  const seconds = Number.isFinite(ttlSeconds) ? Math.ceil(ttlSeconds) : 60;
  return (
    Math.min(Math.max(seconds, 60), SPRITES_MAX_KEEP_AWAKE_MS / 1000) * 1000
  );
}

function meter(bucket: Record<string, unknown>, key: string): number {
  const value = bucket[key];
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : NaN;
}

/**
 * End of the UTC minute that holds the last recorded usage, rounded up. A
 * report requested with this `end` is complete once that minute is settled.
 * The default `end` (now) keeps a report partial forever, and an `end` before
 * the last usage returns a final report that leaves usage out. Null when no
 * bucket records an observation yet.
 */
export function spritesSettledUsageEndMs(body: unknown): number | null {
  const lastMs = lastRecordedUsageMs(body);
  if (lastMs === null) return null;
  return Math.floor(lastMs / 60_000) * 60_000 + 60_000;
}

/** When the newest usage in a report was recorded, or null without any. */
function lastRecordedUsageMs(body: unknown): number | null {
  const report = recordOf(body);
  if (!Array.isArray(report.usage)) return null;
  let lastMs = Number.NEGATIVE_INFINITY;
  for (const entry of report.usage) {
    const recordedAt = recordOf(entry).last_recorded_at;
    if (typeof recordedAt !== "string") continue;
    const ms = Date.parse(recordedAt);
    if (Number.isFinite(ms) && ms > lastMs) lastMs = ms;
  }
  return Number.isFinite(lastMs) ? lastMs : null;
}

function usagePath(sandboxRef: string, start: string, end?: string): string {
  const query = `?start=${encodeURIComponent(start)}${end ? `&end=${encodeURIComponent(end)}` : ""}`;
  return `/v1/usage/${encodePathSegment(sandboxRef)}${query}`;
}

function roundUsd(value: number): number {
  return Number(value.toFixed(6));
}

/**
 * Settles cost from a final Sprite usage report at list price. Returns null
 * while the report is partial, has no records, or carries a meter that cannot
 * be read, so the delayed resettle reads it again later. CPU is billed on
 * time used; the other meters are worst cases, so the result is an estimate.
 */
export function spritesUsageFromResponse(
  body: unknown,
): ProviderUsageSummary | null {
  const report = recordOf(body);
  if (report.partial !== false || !Array.isArray(report.usage)) return null;
  if (report.usage.length === 0) return null;
  let cpuSeconds = 0;
  let memoryByteSeconds = 0;
  let hotByteSeconds = 0;
  let coldByteSeconds = 0;
  let writeRequests = 0;
  for (const entry of report.usage) {
    const bucket = recordOf(entry);
    cpuSeconds += meter(bucket, "cpu_time_sec");
    memoryByteSeconds += meter(bucket, "reserved_memory_byte_sec");
    hotByteSeconds += meter(bucket, "hot_storage_byte_sec");
    coldByteSeconds += meter(bucket, "storage_byte_sec");
    writeRequests += meter(bucket, "storage_write_requests");
  }
  if (
    !Number.isFinite(
      cpuSeconds +
        memoryByteSeconds +
        hotByteSeconds +
        coldByteSeconds +
        writeRequests,
    )
  ) {
    return null;
  }
  const gibHours = (byteSeconds: number): number =>
    byteSeconds / 1024 ** 3 / 3600;
  const costUsd =
    (cpuSeconds / 3600) * SPRITES_CPU_HOUR_USD +
    gibHours(memoryByteSeconds) * SPRITES_GB_HOUR_USD +
    gibHours(hotByteSeconds) * SPRITES_HOT_GB_HOUR_USD +
    gibHours(coldByteSeconds) * SPRITES_COLD_GB_HOUR_USD +
    (writeRequests / 1000) * SPRITES_STORAGE_WRITE_USD_PER_1000;
  return {
    costUsd: roundUsd(costUsd),
    exact: false,
    vcpuSeconds: roundUsd(cpuSeconds),
    memGiBSeconds: roundUsd(memoryByteSeconds / 1024 ** 3),
    currency: "usd",
  };
}

function buildSpritesSessionHandle(
  ctx: SpritesRequestContext,
  name: string,
): SessionSandboxHandle {
  // User-facing exec wraps the command in a PID-file process group so caller
  // abort and timeout kill the whole guest process tree.
  const execUser = async (
    command: string,
    opts: SessionExecOptions,
  ): Promise<ExecResult> => await execSpritesCommand(ctx, name, command, opts);

  // Internal probes manage their own process groups (detached start/poll/kill)
  // or are short-lived file operations, so they run without the wrapper.
  const execInternal: ExecInternal = async (command, opts) =>
    await execSpritesCommand(ctx, name, command, opts, {
      wrapProcessGroup: false,
    });

  const archiveTempPath = () =>
    `/tmp/kubik-arc-${globalThis.crypto.randomUUID()}.tar.gz`;
  const removeTempFile = async (tmpPath: string): Promise<void> => {
    await execInternal(`rm -f ${shellQuote(tmpPath)}`, {
      timeoutSeconds: 15,
    }).catch(() => {});
  };
  // Service registrations are queued so each reads, registers and publishes
  // in turn.
  let previewQueue: Promise<void> = Promise.resolve();
  const previewServices = new Set<string>(["http"]);

  return {
    nativeId: name,

    exec: execUser,

    async startDetached(
      command: string,
      opts?: { cwd?: string; cmdId?: string },
    ): Promise<DetachedStartResult> {
      // A background process is not activity to Sprites, so the Sprite is
      // held awake for the job.
      await keepSpriteAwake(ctx, name, SPRITES_MAX_KEEP_AWAKE_MS);
      const cmdToken = (opts?.cmdId ?? globalThis.crypto.randomUUID())
        .replace(/[^a-zA-Z0-9_-]/g, "")
        .slice(0, 48);
      const res = await execInternal(
        buildBoxdDetachedStartScript(
          `${SPRITES_JOBS_DIR}/${cmdToken}`,
          command,
          opts?.cwd,
        ),
        { timeoutSeconds: 30 },
      );
      if (res.exitCode !== 0) {
        throw new ProviderAdapterError(
          "sprites",
          "infra",
          res.stderr || "Sprites detached job failed to start",
          500,
        );
      }
      const pid = Number.parseInt(res.stdout.trim(), 10);
      if (!Number.isSafeInteger(pid) || pid <= 0) {
        throw new ProviderAdapterError(
          "sprites",
          "infra",
          `Invalid Sprites detached PID: ${res.stdout.trim()}`,
          500,
        );
      }
      return { remoteCommandRef: `${cmdToken}:${pid}`, pid };
    },

    async pollDetached(
      remoteCommandRef: string,
      opts: DetachedPollOptions,
    ): Promise<DetachedPollResult> {
      const lost: DetachedPollResult = {
        status: "lost",
        stdoutChunk: "",
        stderrChunk: "",
        nextStdoutOffset: opts.stdoutOffset,
        nextStderrOffset: opts.stderrOffset,
      };
      const colonIdx = remoteCommandRef.indexOf(":");
      const cmdToken =
        colonIdx > 0 ? remoteCommandRef.slice(0, colonIdx) : remoteCommandRef;
      if (!/^[a-zA-Z0-9_-]{4,64}$/.test(cmdToken)) {
        return lost;
      }
      try {
        const res = await execInternal(
          buildSpritesDetachedPollScript(
            `${SPRITES_JOBS_DIR}/${cmdToken}`,
            opts.stdoutOffset,
            opts.stderrOffset,
            opts.maxBytes,
          ),
          { timeoutSeconds: 15 },
        );
        // Fail closed: a non-zero probe exit means the poll script itself
        // failed, so never silently report "running" from partial output.
        if (res.exitCode !== 0) {
          throw new ProviderAdapterError(
            "sprites",
            "infra",
            res.stderr || "Sprites detached poll probe failed",
            502,
          );
        }
        return parseSpritesDetachedPollOutput(
          res.stdout,
          opts.stdoutOffset,
          opts.stderrOffset,
        );
      } catch (error) {
        if (isSpritesSandboxGone(error)) return lost;
        throw classifySpritesError(error, { context: "runtime" });
      }
    },

    async killDetached(remoteCommandRef: string): Promise<void> {
      const colonIdx = remoteCommandRef.indexOf(":");
      const pidText = colonIdx > 0 ? remoteCommandRef.slice(colonIdx + 1) : "";
      if (!/^\d+$/.test(pidText)) return;
      const pid = Number.parseInt(pidText, 10);
      if (!Number.isSafeInteger(pid) || pid <= 0) return;
      try {
        await execInternal(
          // `/bin/sh` is dash, which rejects `-- -PID`. The bare PID covers a
          // job that is not a process group leader.
          `kill -TERM -${pid} ${pid} 2>/dev/null || true; sleep 0.2; kill -KILL -${pid} ${pid} 2>/dev/null || true`,
          { timeoutSeconds: 15 },
        );
      } catch (error) {
        if (isSpritesSandboxGone(error)) return;
        throw classifySpritesError(error, { context: "runtime" });
      }
    },

    async writeFile(path: string, bytes: Uint8Array): Promise<void> {
      await writeBytesAsUser(
        ctx,
        name,
        execInternal,
        assertSafeSandboxPath(path),
        bytes,
      );
    },

    async readFile(path: string, maxBytes: number): Promise<Uint8Array> {
      const safePath = assertSafeSandboxPath(path);
      const sizeProbe = await execInternal(
        buildRemoteRegularFileSizeProbeCommand(shellQuote(safePath)),
        { timeoutSeconds: 30 },
      );
      assertRemoteRegularFileProbeWithinLimit(sizeProbe, maxBytes, "sprites");
      const sizeText = sizeProbe.stdout.trim();
      if (sizeText === "MISSING") throw fileMissingError();
      return await readRemoteBytes(
        execInternal,
        safePath,
        Number.parseInt(sizeText, 10),
      );
    },

    async uploadArchive(dir: string, tarGzBytes: Uint8Array): Promise<void> {
      const safeDir = assertSafeSandboxPath(dir);
      const entries = await extractTarGz(tarGzBytes, 64 * 1024 * 1024);
      const sanitizedTarGz = await createTarGz(entries);
      const tmpPath = archiveTempPath();
      try {
        await writeBytesAsUser(
          ctx,
          name,
          execInternal,
          tmpPath,
          sanitizedTarGz,
        );
        const unpackRes = await execInternal(
          `mkdir -p ${shellQuote(safeDir)} && tar -xzf ${shellQuote(tmpPath)} -C ${shellQuote(safeDir)}`,
          { timeoutSeconds: FILE_EXEC_TIMEOUT_SECONDS },
        );
        if (unpackRes.exitCode !== 0) {
          throw new ProviderAdapterError(
            "sprites",
            "setup",
            unpackRes.stderr || `Failed to unpack archive into ${safeDir}`,
            400,
          );
        }
      } finally {
        await removeTempFile(tmpPath);
      }
    },

    async downloadArchive(dir: string, maxBytes: number): Promise<Uint8Array> {
      const safeDir = assertSafeSandboxPath(dir);
      const tmpPath = archiveTempPath();
      try {
        const packRes = await execInternal(
          `tar -czf ${shellQuote(tmpPath)} -C ${shellQuote(safeDir)} . && wc -c < ${shellQuote(tmpPath)}`,
          { timeoutSeconds: FILE_EXEC_TIMEOUT_SECONDS },
        );
        if (packRes.exitCode !== 0) {
          throw new ProviderAdapterError(
            "sprites",
            "setup",
            packRes.stderr || `Failed to pack archive from ${safeDir}`,
            404,
          );
        }
        assertRemoteByteCountWithinLimit(
          packRes.stdout,
          maxBytes,
          "sprites",
          "Archive",
        );
        return await readRemoteBytes(
          execInternal,
          tmpPath,
          Number.parseInt(packRes.stdout.trim(), 10),
        );
      } finally {
        await removeTempFile(tmpPath);
      }
    },

    async renewTtl(
      ttlSeconds: number,
    ): Promise<{ providerRenewed: boolean; note?: string }> {
      // A new lease replaces the old one, so it must not end any sooner: a
      // detached job may be relying on the longer lease it started with.
      const durationMs = Math.min(
        SPRITES_MAX_KEEP_AWAKE_MS,
        Math.max(
          spritesKeepAwakeDurationMs(ttlSeconds),
          await activeKeepAwakeMs(ctx, name),
        ),
      );
      await keepSpriteAwake(ctx, name, durationMs);
      const renewed = `Fly Sprites keep-awake renewed for ${Math.round(durationMs / 1000)}s`;
      if (ttlSeconds > SPRITES_MAX_KEEP_AWAKE_MS / 1000) {
        return {
          providerRenewed: false,
          note: `${renewed}; one lease is capped at ${SPRITES_MAX_KEEP_AWAKE_MS / 1000}s, short of the requested ${Math.ceil(ttlSeconds)}s`,
        };
      }
      return { providerRenewed: true, note: renewed };
    },

    async getPreviewUrl(
      port: number,
      opts?: AdapterPreviewUrlOptions,
    ): Promise<PreviewUrl> {
      throwIfPreviewAborted(opts?.signal);
      const validPort = assertPreviewPort("sprites", port);
      if (opts?.access === "signed") {
        throw previewUnsupportedError(
          "sprites",
          'Fly Sprites preview URLs are public only; request access "public" or "auto"',
        );
      }
      const serviceName = `kubik-${validPort}`;
      const registration = previewQueue.then(async (): Promise<PreviewUrl> => {
        if (
          !previewServices.has(serviceName) &&
          previewServices.size - 1 >= SPRITES_MAX_PREVIEW_PORTS
        ) {
          throw new ProviderAdapterError(
            "sprites",
            "setup",
            `Fly Sprites exposes at most ${SPRITES_MAX_PREVIEW_PORTS} preview ports and ${previewServices.size - 1} are already registered`,
            422,
          );
        }
        throwIfPreviewAborted(opts?.signal);
        await putService(ctx, name, serviceName, validPort);
        throwIfPreviewAborted(opts?.signal);
        // Public access is a separate request: the API refuses `url_settings`
        // combined with any other update.
        const updated = await readJson<SpritesSpriteRecord>(
          ctx,
          "PUT",
          `/v1/sprites/${encodePathSegment(name)}`,
          { url_settings: { services: { [serviceName]: { auth: "public" } } } },
          { context: "runtime" },
        );
        const service = updated.services
          ? updated.services[serviceName]
          : undefined;
        const publicUrl =
          service && typeof service.public_url === "string"
            ? service.public_url
            : "";
        if (!service || service.exposure !== "public" || !publicUrl) {
          throw new ProviderAdapterError(
            "sprites",
            "infra",
            "Fly Sprites did not return a public preview URL for the port",
            502,
          );
        }
        if (service.endpoint && service.endpoint.port !== validPort) {
          throw new ProviderAdapterError(
            "sprites",
            "infra",
            "Fly Sprites returned a preview URL for a different port",
            502,
          );
        }
        previewServices.add(serviceName);
        throwIfPreviewAborted(opts?.signal);
        return {
          url: assertHttpsPreviewUrl("sprites", publicUrl),
          access: "public",
          port: validPort,
          expiresAt: null,
        };
      });
      // A failed registration must not hold up the ones queued behind it.
      previewQueue = registration.then(
        () => undefined,
        () => undefined,
      );
      try {
        return await registration;
      } catch (error) {
        // The service request reports failures inside a 200 stream, so they
        // arrive as unclassified API errors.
        throw classifySpritesError(error, { context: "runtime" });
      }
    },

    async kill(): Promise<void> {
      await deleteSprite(ctx, name);
    },

    async dispose(): Promise<void> {
      // Plain `fetch` holds no connection pool or client to close.
    },
  };
}

const defaultSpritesFetch: SpritesFetch = (input, init) =>
  globalThis.fetch(input, init);

export function createSpritesAdapter(
  fetchImpl: SpritesFetch = defaultSpritesFetch,
  env: ProviderEnv = getDefaultProcessEnv(),
): SandboxProviderAdapter {
  return {
    descriptor: SPRITES_DESCRIPTOR,

    configured(creds?: ProviderCredentials): boolean {
      return resolveSpritesCredentials(creds, env) !== null;
    },

    async create(
      spec: SandboxCreateSpec,
      creds?: ProviderCredentials,
    ): Promise<SandboxHandle> {
      const resolved = requireSpritesCredentials(creds, env);
      const ctx: SpritesRequestContext = { fetchImpl, token: resolved.token };
      let sprite: SpritesSpriteRecord;
      try {
        sprite = await createSprite(
          ctx,
          buildCreateBody(
            "run",
            spec.runId,
            spec.attemptNumber,
            spec.size ?? SPRITES_DESCRIPTOR.sizeTable.default,
            undefined,
            spritesIdleTimeoutMs(
              spec.timeoutSeconds + RUN_TIMEOUT_MARGIN_SECONDS,
            ),
          ),
          { deadlineMs: spec.createTimeoutMs, signal: spec.signal },
        );
      } catch (error) {
        throw reclassifySizeRejection(
          "sprites",
          classifySpritesError(error, { context: "create" }),
          spec.size,
        );
      }
      const name = sprite.name;
      return {
        nativeId: name,

        async exec(command: string, opts: ExecOptions): Promise<ExecResult> {
          return await execSpritesCommand(ctx, name, command, opts);
        },

        async kill(): Promise<void> {
          await deleteSprite(ctx, name);
        },
      };
    },

    async killByRef(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<void> {
      const resolved = requireSpritesCredentials(creds, env);
      await deleteSprite({ fetchImpl, token: resolved.token }, sandboxRef);
    },

    async createSessionSandbox(
      spec: SessionCreateSpec,
      creds?: ProviderCredentials,
    ): Promise<SessionSandboxHandle> {
      const resolved = requireSpritesCredentials(creds, env);
      const ctx: SpritesRequestContext = { fetchImpl, token: resolved.token };
      let sprite: SpritesSpriteRecord;
      try {
        sprite = await createSprite(
          ctx,
          buildCreateBody(
            "session",
            spec.sessionId,
            spec.attemptNumber,
            spec.size ?? SPRITES_DESCRIPTOR.sizeTable.default,
            spec.image === undefined
              ? undefined
              : assertSpritesImageRef(spec.image),
            // The idle window is fixed at create, so it covers every renewal.
            spritesIdleTimeoutMs(spec.maxTtlSeconds),
          ),
          {
            deadlineMs:
              spec.createTimeoutMs ??
              (spec.image ? IMAGE_SESSION_CREATE_DEADLINE_MS : undefined),
            signal: spec.signal,
          },
        );
      } catch (error) {
        throw reclassifySizeRejection(
          "sprites",
          classifySpritesError(error, { context: "create" }),
          spec.size,
          spec.image,
        );
      }
      return buildSpritesSessionHandle(ctx, sprite.name);
    },

    async connectSessionSandbox(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<SessionSandboxHandle> {
      const resolved = requireSpritesCredentials(creds, env);
      const ctx: SpritesRequestContext = { fetchImpl, token: resolved.token };
      const sprite = await readJson<SpritesSpriteRecord>(
        ctx,
        "GET",
        `/v1/sprites/${encodePathSegment(sandboxRef)}`,
        undefined,
        { context: "runtime" },
      );
      if (sprite.status === "deleting") {
        throw new ProviderAdapterError(
          "sprites",
          "infra",
          "Fly Sprites sandbox is being deleted",
          404,
        );
      }
      return buildSpritesSessionHandle(ctx, sandboxRef);
    },

    async getUsageByRef(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<ProviderUsageSummary | null> {
      const resolved = resolveSpritesCredentials(creds, env);
      if (!resolved) return null;
      try {
        const start = new Date(
          Date.now() - SPRITES_USAGE_LOOKBACK_MS,
        ).toISOString();
        const ctx: SpritesRequestContext = {
          fetchImpl,
          token: resolved.token,
        };
        const live = await readJson<unknown>(
          ctx,
          "GET",
          usagePath(sandboxRef, start),
          undefined,
          { context: "runtime" },
        );
        if (recordOf(live).partial === false) {
          return spritesUsageFromResponse(live);
        }
        const lastMs = lastRecordedUsageMs(live);
        const settledEndMs = spritesSettledUsageEndMs(live);
        // Nothing is recorded yet, or later usage may still be unpublished, in
        // which case a bounded report would settle only a prefix of the cost.
        if (
          lastMs === null ||
          settledEndMs === null ||
          Date.now() - lastMs < SPRITES_USAGE_PUBLICATION_DELAY_MS
        ) {
          return null;
        }
        const report = await readJson<unknown>(
          ctx,
          "GET",
          usagePath(sandboxRef, start, new Date(settledEndMs).toISOString()),
          undefined,
          { context: "runtime" },
        );
        return spritesUsageFromResponse(report);
      } catch {
        // The generic delayed resettle reads the usage again later.
        return null;
      }
    },
  };
}
