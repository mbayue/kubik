/// <reference types="node" />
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
import {
  getDefaultProcessEnv,
  importOptionalPackage,
  type ProviderEnv,
} from "./env.js";
import { base64ToUint8Array, decodeUtf8BoundarySafe } from "./utf8.js";

export const VERCEL_DESCRIPTOR: ProviderDescriptor = PROVIDER_CATALOG.find(
  (p) => p.id === "vercel",
)!;

/**
 * Pinned on every call: without it the SDK reads `VERCEL_SANDBOX_API_URL`, so
 * an environment variable could redirect a caller's token to another host.
 */
export const VERCEL_API_BASE_URL = "https://api.vercel.com";

/** The catalog prices are `iad1` list prices, so sandboxes are created there. */
export const VERCEL_REGION = "iad1";

/** Ports a sandbox can expose at once. */
export const VERCEL_MAX_PORTS = 15;

/** Longest session Pro and Enterprise teams can run; Hobby caps at 45 minutes. */
const VERCEL_MAX_TIMEOUT_SECONDS = 86_400;
/**
 * Longest timeout a Hobby team accepts. A request that fits it is never
 * pushed past it by the margin that keeps the provider deadline behind
 * Kubik's own, which would turn a request Hobby can serve into a rejection.
 */
const VERCEL_HOBBY_MAX_TIMEOUT_SECONDS = 2_700;
const VERCEL_MIN_TIMEOUT_SECONDS = 60;
const RUN_TIMEOUT_MARGIN_SECONDS = 60;
const SESSION_TIMEOUT_MARGIN_SECONDS = 60;
/** Backstop past the SDK's own exec deadline. */
const EXEC_BACKSTOP_GRACE_MS = 5_000;
const VERCEL_JOBS_DIR = "/tmp/.kubik-jobs";
/** Prefix for the remote process-group PID file used by wrapWithProcessGroup. */
const VERCEL_PGID_FILE_PREFIX = "/tmp/.kubik-pgid-";
/** Bound for the best-effort guest process-group kill after abort or timeout. */
const GUEST_KILL_BUDGET_MS = 3_000;
/** Longest sandbox name the adapter generates. */
const VERCEL_NAME_MAX_LENGTH = 48;
/** Tag values longer than this are rejected by the API. */
const VERCEL_TAG_VALUE_MAX_LENGTH = 256;

/** `iad1` list prices, which the catalog entry is priced at. */
const VERCEL_VCPU_HOUR_USD = 0.128;
const VERCEL_GB_HOUR_USD = 0.0212;

/** On-demand list prices per region; unlisted regions bill at `iad1` rates. */
const REGION_HOUR_USD: Readonly<
  Record<string, { vcpu: number; memory: number }>
> = {
  iad1: { vcpu: VERCEL_VCPU_HOUR_USD, memory: VERCEL_GB_HOUR_USD },
  cle1: { vcpu: VERCEL_VCPU_HOUR_USD, memory: VERCEL_GB_HOUR_USD },
  pdx1: { vcpu: VERCEL_VCPU_HOUR_USD, memory: VERCEL_GB_HOUR_USD },
  fra1: { vcpu: 0.184, memory: 0.0304 },
  hnd1: { vcpu: 0.202, memory: 0.0334 },
  gru1: { vcpu: 0.221, memory: 0.0366 },
};

/** Memory bills in whole minutes, so a session shorter than a minute bills as one. */
const MEMORY_BILLING_INCREMENT_SECONDS = 60;

export type VercelSessionStatus =
  | "pending"
  | "running"
  | "stopping"
  | "stopped"
  | "failed"
  | "aborted"
  | "snapshotting";

const TERMINAL_SESSION_STATUSES: ReadonlySet<VercelSessionStatus> = new Set([
  "stopped",
  "failed",
  "aborted",
]);

/**
 * The SDK pipes command output into a Writable. The adapter only needs the
 * chunks, so the client factory supplies a sink it can build without pulling
 * `node:stream` into every consumer of this module.
 */
export interface VercelLogSinkLike {
  write(chunk: string): unknown;
}

export interface VercelRouteLike {
  port: number;
  subdomain: string;
}

export interface VercelRunCommandParamsLike {
  cmd: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  stdout?: VercelLogSinkLike;
  stderr?: VercelLogSinkLike;
}

export interface VercelCommandFinishedLike {
  exitCode: number;
  durationMs?: number;
}

export interface VercelFileWriteLike {
  path: string;
  content: string | Uint8Array;
  mode?: number;
}

/**
 * The byte stream `readFile` returns. The SDK hands back a Node `Readable`,
 * which yields the file's bytes in order (or text, were an encoding set) and
 * is released by `destroy`.
 */
export interface VercelByteStreamLike extends AsyncIterable<
  Uint8Array | string
> {
  destroy?(error?: Error): unknown;
}

/**
 * One running VM. Every call goes through `currentSession()` rather than the
 * `Sandbox` wrapper methods, which resume a stopped persistent sandbox.
 */
export interface VercelSessionLike {
  readonly status: VercelSessionStatus;
  readonly vcpus: number;
  /** Allocated memory in MB. */
  readonly memory: number;
  readonly region: string;
  /** Wall-clock duration in ms, reported once the VM has stopped. */
  readonly duration: number | undefined;
  /** Active CPU in ms, reported once the VM has stopped. */
  readonly activeCpuUsageMs: number | undefined;
  readonly routes: readonly VercelRouteLike[];
  runCommand(
    params: VercelRunCommandParamsLike,
  ): Promise<VercelCommandFinishedLike>;
  extendTimeout(
    durationMs: number,
    opts?: { signal?: AbortSignal },
  ): Promise<void>;
  writeFiles(files: VercelFileWriteLike[]): Promise<void>;
  /**
   * Streams a file, or returns null when it does not exist. Absent on SDK
   * builds that only offer `readFileToBuffer`.
   */
  readFile?(
    file: { path: string },
    opts?: { signal?: AbortSignal },
  ): Promise<VercelByteStreamLike | null>;
  readFileToBuffer(file: { path: string }): Promise<Uint8Array | null>;
  domain(port: number): string;
}

export interface VercelSandboxLike {
  readonly name: string;
  readonly status: VercelSessionStatus;
  readonly expiresAt: Date | undefined;
  readonly totalActiveCpuDurationMs: number | undefined;
  currentSession(): VercelSessionLike;
  update(
    params: { ports?: number[] },
    opts?: { signal?: AbortSignal },
  ): Promise<void>;
  /** Stops the VM and keeps the stopped record, with its usage meters, readable. */
  stop(opts?: { signal?: AbortSignal }): Promise<unknown>;
}

export interface VercelSandboxCreateParamsLike {
  name: string;
  ports: number[];
  timeout: number;
  resources: { vcpus: number };
  region: string;
  persistent: false;
  tags: Record<string, string>;
  /** Vercel Container Registry reference; omitted for the managed universal image. */
  image?: string;
}

export interface VercelSandboxGetParamsLike {
  name: string;
  resume: false;
}

export interface VercelClientLike {
  createSandbox(
    params: VercelSandboxCreateParamsLike,
  ): Promise<VercelSandboxLike>;
  getSandbox(params: VercelSandboxGetParamsLike): Promise<VercelSandboxLike>;
  createLogSink(onChunk: (chunk: string) => void): VercelLogSinkLike;
}

export interface ResolvedVercelCredentials {
  token: string;
  teamId: string;
  projectId: string;
}

export type VercelClientFactory = (
  creds: ResolvedVercelCredentials,
) => VercelClientLike | Promise<VercelClientLike>;

interface VercelAuthParams {
  token: string;
  teamId: string;
  projectId: string;
  baseUrl: string;
}

interface VercelModuleLike {
  Sandbox: {
    create(
      params: VercelSandboxCreateParamsLike & VercelAuthParams,
    ): Promise<VercelSandboxLike>;
    get(
      params: VercelSandboxGetParamsLike & VercelAuthParams,
    ): Promise<VercelSandboxLike>;
  };
}

/** The caller's or the operator's complete credential set, or null when there is none. */
function vercelCredentialTriple(
  creds: ProviderCredentials | undefined,
  env: ProviderEnv,
): ResolvedVercelCredentials | null {
  const byokToken = creds?.vercelToken?.trim();
  const byokTeamId = creds?.vercelTeamId?.trim();
  const byokProjectId = creds?.vercelProjectId?.trim();
  if (byokToken || byokTeamId || byokProjectId) {
    // The SDK fills any missing field from the operator's environment or a
    // CLI login, so a partial set is never passed on.
    if (!byokToken || !byokTeamId || !byokProjectId) return null;
    return {
      token: byokToken,
      teamId: byokTeamId,
      projectId: byokProjectId,
    };
  }
  if (creds?.byokOnly) return null;
  const token = env.VERCEL_TOKEN?.trim();
  const teamId = env.VERCEL_TEAM_ID?.trim();
  const projectId = env.VERCEL_PROJECT_ID?.trim();
  if (!token || !teamId || !projectId) return null;
  return { token, teamId, projectId };
}

function resolveVercelCredentials(
  creds: ProviderCredentials | undefined,
  env: ProviderEnv,
): ResolvedVercelCredentials | null {
  const triple = vercelCredentialTriple(creds, env);
  // An OIDC token is refused here as well, so a Provider that could only
  // fail every request is never reported as configured.
  return triple && !isVercelOidcJwtToken(triple.token) ? triple : null;
}

function requireVercelCredentials(
  creds: ProviderCredentials | undefined,
  env: ProviderEnv,
): ResolvedVercelCredentials {
  const triple = vercelCredentialTriple(creds, env);
  assertVercelAccessToken(triple);
  if (!triple) {
    throw new ProviderAdapterError(
      "vercel",
      "setup",
      "VERCEL_TOKEN, VERCEL_TEAM_ID and VERCEL_PROJECT_ID are not all configured",
      401,
    );
  }
  return triple;
}

/**
 * A Vercel OIDC token is a signed JWT: three dot-separated parts. Given one,
 * the SDK ignores the team and project it was passed in favour of the token's
 * own claims, treats the token as expiring and refreshes it through
 * `@vercel/oidc`, which reads whatever `VERCEL_OIDC_TOKEN` the host holds.
 * Only a personal access token keeps the caller's team and project pinned.
 */
const VERCEL_OIDC_JWT_PATTERN = /^[^.\s]+\.[^.\s]+\.[^.\s]+$/;

function isVercelOidcJwtToken(token: string): boolean {
  return VERCEL_OIDC_JWT_PATTERN.test(token);
}

const VERCEL_OIDC_REJECTED_MESSAGE =
  "Vercel OIDC JWT tokens are not supported; provide a Vercel access token";

/**
 * Refuses OIDC tokens before the SDK sees any credentials. Every client
 * factory calls this, so a token that reached one by another path is stopped
 * before the SDK could refresh it from the host's environment.
 */
export function assertVercelAccessToken(
  creds: ResolvedVercelCredentials | null,
): void {
  if (creds && isVercelOidcJwtToken(creds.token)) {
    throw new ProviderAdapterError(
      "vercel",
      "setup",
      VERCEL_OIDC_REJECTED_MESSAGE,
      401,
    );
  }
}

async function defaultVercelClientFactory(
  creds: ResolvedVercelCredentials,
): Promise<VercelClientLike> {
  assertVercelAccessToken(creds);
  const { Sandbox } = await importOptionalPackage<VercelModuleLike>(
    "@vercel/sandbox",
    "vercel",
    "Vercel",
  );
  const { Writable } = await import("node:stream");
  const auth: VercelAuthParams = {
    ...creds,
    baseUrl: VERCEL_API_BASE_URL,
  };
  return {
    createSandbox: (params) => Sandbox.create({ ...params, ...auth }),
    getSandbox: (params) => Sandbox.get({ ...params, ...auth }),
    createLogSink: (onChunk) =>
      new Writable({
        // Keep the SDK's strings intact instead of re-encoding them as buffers.
        decodeStrings: false,
        write(chunk, _encoding, callback) {
          onChunk(
            typeof chunk === "string"
              ? chunk
              : new TextDecoder().decode(chunk as Uint8Array),
          );
          callback();
        },
      }),
  };
}

interface VercelErrorFields {
  name: string;
  status: number | undefined;
  code: string | undefined;
  message: string;
}

/**
 * `APIError` keeps `name === "Error"` (its compiled class is `APIError$1`), so
 * the HTTP status, error code and message are read off the object instead.
 */
function vercelErrorFields(err: unknown): VercelErrorFields {
  if (!err || typeof err !== "object") {
    return {
      name: "",
      status: undefined,
      code: undefined,
      message: String(err),
    };
  }
  const record = err as Record<string, unknown>;
  const response = record.response as Record<string, unknown> | undefined;
  const json = record.json as { error?: { code?: unknown } } | undefined;
  const status = [response?.status, record.status, record.statusCode].find(
    (value): value is number =>
      typeof value === "number" && Number.isFinite(value),
  );
  return {
    name: typeof record.name === "string" ? record.name : "",
    status,
    code: typeof json?.error?.code === "string" ? json.error.code : undefined,
    message:
      typeof record.message === "string"
        ? record.message
        : "Vercel Sandbox error",
  };
}

/** Wording Vercel uses when it rejects a size or lifetime the account cannot have. */
const INFRA_REJECTION_MESSAGE =
  /vcpus?|memory|resources|quota|limit|capacity|timeout/i;

/** The SDK throws this plain Error from accessors of a sandbox with no session. */
const NO_SESSION_MESSAGE = /No active session/i;

/**
 * True when the Sandbox behind a handle no longer exists or has stopped, so
 * work on it cannot continue.
 */
function isVercelSandboxGone(err: unknown): boolean {
  if (err instanceof ProviderAdapterError) {
    return (
      err.providerId === "vercel" &&
      err.status === 404 &&
      err.failureClass === "infra"
    );
  }
  return false;
}

/** A stop of an unknown or already stopped sandbox counts as already killed. */
function isVercelAlreadyStopped(err: unknown): boolean {
  if (isVercelSandboxGone(err)) return true;
  if (err instanceof ProviderAdapterError) return false;
  const { status, code, message } = vercelErrorFields(err);
  return (
    status === 404 ||
    status === 410 ||
    code === "sandbox_stopping" ||
    code === "sandbox_snapshotting" ||
    NO_SESSION_MESSAGE.test(message)
  );
}

function sandboxGoneError(message: string): ProviderAdapterError {
  return new ProviderAdapterError("vercel", "infra", message, 404);
}

export function classifyVercelError(
  err: unknown,
  opts: { runtime?: boolean } = {},
): ProviderAdapterError {
  if (isPreviewAbortError(err)) throw err;
  if (err instanceof ProviderAdapterError) {
    return err;
  }
  const { name, status, code, message } = vercelErrorFields(err);
  const fail = (failureClass: FailureClass, status?: number) =>
    new ProviderAdapterError("vercel", failureClass, message, status);

  // A command against a stopped session returns 410. On the runtime paths a
  // 404 means the sandbox or session is gone; on create it is a bad request.
  if (status === 410 || (opts.runtime === true && status === 404)) {
    return fail("infra", 404);
  }
  if (code === "sandbox_stopping" || code === "sandbox_snapshotting") {
    return fail("infra", 404);
  }
  if (status === undefined && NO_SESSION_MESSAGE.test(message)) {
    return fail("infra", 404);
  }
  if (name === "StreamError") return fail("infra", 502);
  if (status === 401 || status === 403) return fail("setup", status);
  // A size or lifetime this account cannot have fails over to the next
  // fitting Provider instead of failing the request.
  if (status === 400 && INFRA_REJECTION_MESSAGE.test(message)) {
    return fail("infra", 400);
  }
  if (
    status === 402 ||
    status === 408 ||
    status === 429 ||
    (status !== undefined && status >= 500)
  ) {
    return fail("infra", status);
  }
  if (status !== undefined) return fail("setup", status);
  return fail("infra");
}

async function buildClient(
  clientFactory: VercelClientFactory,
  resolved: ResolvedVercelCredentials,
): Promise<VercelClientLike> {
  try {
    return await clientFactory(resolved);
  } catch (error) {
    throw classifyVercelError(error);
  }
}

function buildSandboxName(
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
  const name = `kubik-${kind}-${cleanOwner}-${attemptNumber}-${suffix}`;
  return name.slice(0, VERCEL_NAME_MAX_LENGTH).replace(/-+$/, "");
}

function tagValue(value: string): string {
  return value.slice(0, VERCEL_TAG_VALUE_MAX_LENGTH);
}

/** Whole-minute-or-better lifetime in ms, kept inside the plan ceiling. */
function sandboxTimeoutMs(lifetimeSeconds: number): number {
  const safeLifetime = Number.isFinite(lifetimeSeconds)
    ? Math.max(0, Math.ceil(lifetimeSeconds))
    : 0;
  const seconds = Math.min(
    VERCEL_MAX_TIMEOUT_SECONDS,
    Math.max(VERCEL_MIN_TIMEOUT_SECONDS, safeLifetime),
  );
  return seconds * 1000;
}

function runTimeoutMs(timeoutSeconds: number): number {
  const safeTimeout = Number.isFinite(timeoutSeconds)
    ? Math.max(1, Math.ceil(timeoutSeconds))
    : 1;
  return sandboxTimeoutMs(safeTimeout + RUN_TIMEOUT_MARGIN_SECONDS);
}

/**
 * Provider deadline in seconds for a lifetime plus its margin. A lifetime
 * that fits the 45-minute Hobby maximum stays inside it, so the margin is
 * trimmed rather than making Vercel reject the request.
 */
function deadlineSeconds(
  lifetimeSeconds: number,
  marginSeconds: number,
): number {
  const ceiling =
    lifetimeSeconds <= VERCEL_HOBBY_MAX_TIMEOUT_SECONDS
      ? VERCEL_HOBBY_MAX_TIMEOUT_SECONDS
      : VERCEL_MAX_TIMEOUT_SECONDS;
  return Math.max(
    VERCEL_MIN_TIMEOUT_SECONDS,
    Math.min(ceiling, lifetimeSeconds + marginSeconds),
  );
}

function sessionTimeoutMs(ttlSeconds: number): number {
  const safeTtl = Number.isFinite(ttlSeconds)
    ? Math.max(VERCEL_MIN_TIMEOUT_SECONDS, Math.ceil(ttlSeconds))
    : VERCEL_MIN_TIMEOUT_SECONDS;
  // The provider deadline stays past Kubik's own reaper for the same TTL.
  return deadlineSeconds(safeTtl, SESSION_TIMEOUT_MARGIN_SECONDS) * 1000;
}

function sizeVcpus(size: SizeTableEntry): number {
  return Math.max(1, Math.round(size.vcpu));
}

/** Reads the current session, or null when the sandbox has none to use. */
function currentSessionOf(
  sandbox: VercelSandboxLike,
): VercelSessionLike | null {
  try {
    return sandbox.currentSession();
  } catch {
    return null;
  }
}

function sandboxStatusOf(
  sandbox: VercelSandboxLike,
): VercelSessionStatus | null {
  try {
    return sandbox.status;
  } catch {
    return null;
  }
}

async function stopVercelSandbox(sandbox: VercelSandboxLike): Promise<void> {
  try {
    await sandbox.stop();
  } catch (error) {
    if (isVercelAlreadyStopped(error)) return;
    throw classifyVercelError(error, { runtime: true });
  }
}

/**
 * Creates a sandbox. On a deadline or a cancelled boot the sandbox is stopped
 * once the SDK reports it, because aborting the request would leave a sandbox
 * the adapter can no longer name.
 */
async function createVercelSandbox(
  client: VercelClientLike,
  params: VercelSandboxCreateParamsLike,
  opts: { deadlineMs?: number; signal?: AbortSignal },
): Promise<VercelSandboxLike> {
  const pending = client.createSandbox(params);

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let sandbox: VercelSandboxLike;
  try {
    sandbox =
      opts.deadlineMs === undefined
        ? await pending
        : await Promise.race([
            pending,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => {
                  timedOut = true;
                  reject(
                    new ProviderAdapterError(
                      "vercel",
                      "infra",
                      `Vercel sandbox create exceeded ${opts.deadlineMs}ms`,
                      504,
                    ),
                  );
                },
                Math.max(0, opts.deadlineMs!),
              );
            }),
          ]);
  } catch (error) {
    if (timedOut) {
      void pending.then(stopVercelSandbox).catch(() => {});
    }
    throw classifyVercelError(error);
  } finally {
    clearTimeout(timer);
  }

  if (opts.signal?.aborted) {
    await stopVercelSandbox(sandbox).catch(() => {});
    throw new ProviderAdapterError(
      "vercel",
      "infra",
      "Sandbox boot cancelled on Vercel Sandbox",
      499,
    );
  }
  return sandbox;
}

/** Derives the remote process-group PID file path for one exec invocation. */
function vercelPgidFile(token: string): string {
  const safeToken = token.replace(/[^a-zA-Z0-9_-]/g, "");
  return `${VERCEL_PGID_FILE_PREFIX}${safeToken}`;
}

/**
 * Runs a shell script without the process-group wrapper. Images without bash
 * still run, so the Session tool check can report it.
 */
async function runVercelScript(
  sandbox: VercelSandboxLike,
  script: string,
  opts: {
    timeoutMs: number;
    cwd?: string;
    signal?: AbortSignal;
    stdout?: VercelLogSinkLike;
    stderr?: VercelLogSinkLike;
  },
): Promise<VercelCommandFinishedLike> {
  const session = sandbox.currentSession();
  return await session.runCommand({
    cmd: "sh",
    args: [
      "-c",
      'if command -v bash >/dev/null 2>&1; then exec bash -c "$1"; else eval "$1"; fi',
      "sh",
      script,
    ],
    ...(opts.cwd ? { cwd: opts.cwd } : {}),
    timeoutMs: opts.timeoutMs,
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.stdout ? { stdout: opts.stdout } : {}),
    ...(opts.stderr ? { stderr: opts.stderr } : {}),
  });
}

export interface VercelExecCommandOptions {
  /**
   * Wrap the command in a PID-file process group so caller abort and timeout
   * can kill the whole guest process tree. Disabled for internal probes that
   * manage their own process groups (detached start/poll/kill, tar, rm).
   */
  wrapProcessGroup?: boolean;
}

/**
 * `wrapWithProcessGroup` evaluates its command with `sh`, which is dash on the
 * Debian and Ubuntu images Kubik boots. Re-exec bash inside that shell when
 * the image has one: `exec` keeps the PID recorded in the PID file, so the
 * process-group kill still reaches the command, and the exit code is
 * unchanged.
 */
function execUnderBash(command: string): string {
  const quoted = shellQuote(command);
  return `if command -v bash >/dev/null 2>&1; then exec bash -c ${quoted}; else eval ${quoted}; fi`;
}

async function execVercelCommand(
  client: VercelClientLike,
  sandbox: VercelSandboxLike,
  command: string,
  opts: SessionExecOptions,
  execOpts?: VercelExecCommandOptions,
): Promise<ExecResult> {
  const wrapProcessGroup = execOpts?.wrapProcessGroup ?? true;
  const startedAt = Date.now();
  // Non-finite or non-positive timeouts must never reach the SDK, and a
  // huge one must not overflow the timer's 32-bit millisecond delay, which
  // would fire at once and report a command that never ran as timed out.
  const timeoutSeconds = Number.isFinite(opts.timeoutSeconds)
    ? Math.min(
        VERCEL_MAX_TIMEOUT_SECONDS,
        Math.max(1, Math.ceil(opts.timeoutSeconds)),
      )
    : 1;
  const timeoutMs = timeoutSeconds * 1000;
  const workdir = opts.cwd?.trim()
    ? assertSafeSandboxPath(opts.cwd)
    : undefined;
  const timedOut = () =>
    new ProviderAdapterError(
      "vercel",
      "command",
      `Vercel command timed out after ${timeoutSeconds}s`,
      408,
    );
  const aborted = () =>
    new ProviderAdapterError(
      "vercel",
      "command",
      "Vercel command was aborted",
      408,
    );
  if (opts.signal?.aborted) throw aborted();

  const pgidFile = wrapProcessGroup
    ? vercelPgidFile(globalThis.crypto.randomUUID())
    : null;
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
  // Aborting cancels the SDK's HTTP stream; the guest process group is killed
  // separately because the SDK's cancel does not reach the sandbox.
  const execController = new AbortController();

  const clearBackstop = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  /**
   * Best-effort guest process-group kill, bounded to ~3 s and never throwing
   * out of cleanup. Reads the PID file written by wrapWithProcessGroup, sends
   * TERM then KILL to the process group, and removes the file. Resolves once
   * the kill has been sent or the budget is spent, whichever comes first.
   */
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
    const killExec = runVercelScript(sandbox, killScript, {
      timeoutMs: GUEST_KILL_BUDGET_MS,
    }).then(
      () => undefined,
      () => undefined,
    );
    const bound = new Promise<void>((resolve) => {
      const t = setTimeout(resolve, GUEST_KILL_BUDGET_MS);
      (t as { unref?: () => void }).unref?.();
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
    const stdoutSink = client.createLogSink((chunk) => {
      stdout += chunk;
      safeOnStdout?.(chunk);
    });
    const stderrSink = client.createLogSink((chunk) => {
      stderr += chunk;
      safeOnStderr?.(chunk);
    });
    const effectiveCommand = pgidFile
      ? wrapWithProcessGroup(execUnderBash(command), pgidFile, true)
      : command;
    // The backstop starts with the request because the SDK resolves only once
    // the command and every process holding its output pipes have exited.
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectGuard(timedOut());
      execController.abort();
      guestKill = killGuestProcessGroup();
    }, timeoutMs + EXEC_BACKSTOP_GRACE_MS);
    (timer as { unref?: () => void }).unref?.();

    const finished = await runVercelScript(sandbox, effectiveCommand, {
      timeoutMs,
      ...(workdir ? { cwd: workdir } : {}),
      signal: execController.signal,
      stdout: stdoutSink,
      stderr: stderrSink,
    });
    // Vercel kills a timed-out command with SIGKILL (128 + 9) before the
    // adapter's own deadline.
    if (finished.exitCode === 137 && Date.now() - startedAt >= timeoutMs) {
      throw timedOut();
    }
    return {
      exitCode: finished.exitCode,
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
    const classified = classifyVercelError(error, { runtime: true });
    // On SDK deadline timeouts (not already handled by abort/backstop), also
    // terminate any orphaned grandchildren inside the setsid session.
    const kill =
      guestKill ?? (classified.status === 408 ? killGuestProcessGroup() : null);
    // The caller is told the command is over only once the guest process
    // group has been signalled, or the kill budget is spent.
    if (kill) await kill;
    throw classified;
  } finally {
    settled = true;
    clearBackstop();
    if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * Builds a BusyBox and uutils-safe detached poll script. The `dd` slice falls
 * back to `tail -c +N | head -c M` for images whose `dd` lacks
 * `iflag=skip_bytes,count_bytes`. The output format matches the Boxd job
 * directory layout (`STATUS`/`OUT`/`ERR` lines).
 */
function buildVercelDetachedPollScript(
  jobDir: string,
  stdoutOffset: number,
  stderrOffset: number,
  maxBytes: number,
): string {
  const safeJobDir = assertSafeSandboxPath(jobDir);
  const outOff = Math.max(0, Math.floor(stdoutOffset));
  const errOff = Math.max(0, Math.floor(stderrOffset));
  const maxSlice = Math.max(1, Math.floor(maxBytes));

  return [
    `d=${shellQuote(safeJobDir)}`,
    `if [ ! -d "$d" ]; then echo "STATUS missing"; exit 0; fi`,
    `st="lost"`,
    `if [ -s "$d/exit" ]; then st="exited $(cat -- "$d/exit")";`,
    `elif [ "$(cat -- "$d/boot" 2>/dev/null)" = "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || echo noboot)" ] && p=$(cat -- "$d/pid" 2>/dev/null) && [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then st="running";`,
    `fi`,
    `osz=0; ob64=""`,
    `if [ -f "$d/out" ]; then osz=$(stat -c %s -- "$d/out" 2>/dev/null || wc -c < "$d/out" | tr -d ' '); ob64=$({ dd iflag=skip_bytes,count_bytes skip=${outOff} count=${maxSlice} bs=65536 status=none < "$d/out" 2>/dev/null || tail -c +${outOff + 1} "$d/out" 2>/dev/null | head -c ${maxSlice}; } | base64 2>/dev/null | tr -d '\\r\\n'); fi`,
    `esz=0; eb64=""`,
    `if [ -f "$d/err" ]; then esz=$(stat -c %s -- "$d/err" 2>/dev/null || wc -c < "$d/err" | tr -d ' '); eb64=$({ dd iflag=skip_bytes,count_bytes skip=${errOff} count=${maxSlice} bs=65536 status=none < "$d/err" 2>/dev/null || tail -c +${errOff + 1} "$d/err" 2>/dev/null | head -c ${maxSlice}; } | base64 2>/dev/null | tr -d '\\r\\n'); fi`,
    `echo "STATUS $st"`,
    `echo "OUT $osz $ob64"`,
    `echo "ERR $esz $eb64"`,
  ].join("\n");
}

/**
 * Parses Vercel detached poll output, failing closed with a 502 infra error on
 * any malformed input: a missing STATUS line, a missing OUT or ERR line for a
 * job that still has its directory, a non-numeric or out-of-range byte count,
 * or an empty slice while unread bytes remain (which means the probe silently
 * failed). A job whose directory is gone is reported as lost.
 */
function parseVercelDetachedPollOutput(
  rawStdout: string,
  stdoutOffset: number,
  stderrOffset: number,
): DetachedPollResult {
  const fail = (detail: string): ProviderAdapterError =>
    new ProviderAdapterError(
      "vercel",
      "infra",
      `Vercel detached poll returned malformed output: ${detail}`,
      502,
    );

  const lines = rawStdout.split(/\r?\n/);
  const statusLine = lines.find((line) => line.startsWith("STATUS "));
  if (!statusLine) throw fail("missing STATUS line");
  // The probe exits right after this line when the job directory is gone,
  // so a lost job is reported before any OUT or ERR line is required.
  const statusBody = statusLine.slice("STATUS ".length).trim();
  if (statusBody === "missing" || statusBody === "lost") {
    return {
      status: "lost",
      stdoutChunk: "",
      stderrChunk: "",
      nextStdoutOffset: stdoutOffset,
      nextStderrOffset: stderrOffset,
    };
  }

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

/** A meter reading Vercel has populated: a finite, non-negative number of ms. */
function populatedMs(value: number | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/**
 * Settles cost from the meters of a stopped session at on-demand list price.
 * Returns null until the session has stopped and its meters are populated.
 * Hobby allowances, Pro credits and billable egress are not observable here,
 * so the result is an estimate.
 */
export function vercelUsageFromSandbox(
  sandbox: VercelSandboxLike,
): ProviderUsageSummary | null {
  const session = currentSessionOf(sandbox);
  if (!session || !TERMINAL_SESSION_STATUSES.has(session.status)) return null;
  // Vercel omits the session's active-CPU meter until the stop is fully
  // processed. The sandbox total reads 0 until then, so it only stands in
  // once it holds a reading; an absent meter is never billed as zero.
  const sessionCpuMs = populatedMs(session.activeCpuUsageMs);
  const sandboxCpuMs = populatedMs(sandbox.totalActiveCpuDurationMs);
  const activeCpuMs =
    sessionCpuMs ??
    (sandboxCpuMs !== undefined && sandboxCpuMs > 0 ? sandboxCpuMs : undefined);
  const durationMs = populatedMs(session.duration);
  const memoryMb = session.memory;
  if (
    activeCpuMs === undefined ||
    durationMs === undefined ||
    !Number.isFinite(memoryMb) ||
    memoryMb <= 0
  ) {
    return null;
  }
  const prices = REGION_HOUR_USD[session.region] ?? REGION_HOUR_USD.iad1;
  const activeCpuHours = activeCpuMs / 3_600_000;
  const runningSeconds = durationMs / 1000;
  // Memory bills in whole minutes, so the reported memory-seconds are the
  // billed time as well: a session shorter than a minute counts as one.
  const billedMinutes = Math.max(
    1,
    Math.ceil(runningSeconds / MEMORY_BILLING_INCREMENT_SECONDS),
  );
  const memoryGb = memoryMb / 1024;
  const billedMemoryGbHours = memoryGb * (billedMinutes / 60);
  const costUsd =
    activeCpuHours * prices.vcpu + billedMemoryGbHours * prices.memory;
  return {
    costUsd: Number(costUsd.toFixed(6)),
    exact: false,
    vcpuSeconds: activeCpuMs / 1000,
    memGiBSeconds: memoryGb * billedMinutes * MEMORY_BILLING_INCREMENT_SECONDS,
    runningSeconds,
    currency: "USD",
  };
}

function buildVercelSessionHandle(
  client: VercelClientLike,
  sandbox: VercelSandboxLike,
): SessionSandboxHandle {
  // User-facing exec wraps the command in a PID-file process group so caller
  // abort and timeout kill the whole guest process tree.
  const execUser = async (
    command: string,
    opts: SessionExecOptions,
  ): Promise<ExecResult> =>
    await execVercelCommand(client, sandbox, command, opts, {
      wrapProcessGroup: true,
    });

  // Internal probes manage their own process groups (detached start/poll/kill)
  // or are short-lived cleanup commands, so they run without the wrapper.
  const execInternal = async (
    command: string,
    opts: SessionExecOptions,
  ): Promise<ExecResult> =>
    await execVercelCommand(client, sandbox, command, opts, {
      wrapProcessGroup: false,
    });

  const archiveTempPath = () =>
    `/tmp/kubik-arc-${globalThis.crypto.randomUUID()}.tar.gz`;

  const removeTempFile = async (tmpPath: string): Promise<void> => {
    await execInternal(`rm -f ${shellQuote(tmpPath)}`, {
      timeoutSeconds: 15,
    }).catch(() => {});
  };

  const fileTooLarge = (label: "Remote file" | "Archive", maxBytes: number) =>
    new ProviderAdapterError(
      "vercel",
      "setup",
      `${label} exceeds ${maxBytes} bytes limit`,
      413,
    );
  const fileMissing = () =>
    new ProviderAdapterError(
      "vercel",
      "setup",
      "Remote file does not exist",
      404,
    );

  const writeBytes = async (path: string, bytes: Uint8Array): Promise<void> => {
    try {
      await sandbox.currentSession().writeFiles([{ path, content: bytes }]);
    } catch (error) {
      throw classifyVercelError(error, { runtime: true });
    }
  };

  /**
   * Joins the chunks read so far. No more than the byte cap plus one chunk
   * is ever held.
   */
  const concatChunks = (
    chunks: Uint8Array[],
    totalBytes: number,
  ): Uint8Array => {
    if (chunks.length === 1) return chunks[0];
    const joined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      joined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return joined;
  };

  /** Reads the whole file into memory; used only when the SDK cannot stream. */
  const readWholeFile = async (
    session: VercelSessionLike,
    path: string,
    maxBytes: number,
    label: "Remote file" | "Archive",
  ): Promise<Uint8Array> => {
    let bytes: Uint8Array | null;
    try {
      bytes = await session.readFileToBuffer({ path });
    } catch (error) {
      throw classifyVercelError(error, { runtime: true });
    }
    if (bytes === null) throw fileMissing();
    if (bytes.byteLength > maxBytes) throw fileTooLarge(label, maxBytes);
    return bytes;
  };

  /**
   * Reads at most `maxBytes` of a file. The size probe that runs first can
   * be stale, so the stream itself is cut off as soon as it crosses the
   * limit: a file that grew is never buffered in full to be rejected after.
   */
  const readBytes = async (
    path: string,
    maxBytes: number,
    label: "Remote file" | "Archive",
  ): Promise<Uint8Array> => {
    const session = sandbox.currentSession();
    if (!session.readFile) {
      return readWholeFile(session, path, maxBytes, label);
    }
    const controller = new AbortController();
    let stream: VercelByteStreamLike | null;
    try {
      stream = await session.readFile({ path }, { signal: controller.signal });
    } catch (error) {
      throw classifyVercelError(error, { runtime: true });
    }
    if (stream === null) throw fileMissing();

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    let overLimit = false;
    try {
      for await (const part of stream) {
        // Text only arrives if a read set an encoding; the SDK's never does.
        const chunk =
          typeof part === "string" ? new TextEncoder().encode(part) : part;
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          overLimit = true;
          break;
        }
        chunks.push(chunk);
      }
    } catch (error) {
      throw classifyVercelError(error, { runtime: true });
    } finally {
      if (overLimit) {
        // Release the response so the rest of the file is never fetched.
        controller.abort();
        stream.destroy?.();
      }
    }
    if (overLimit) throw fileTooLarge(label, maxBytes);
    return concatChunks(chunks, totalBytes);
  };

  // `update({ ports })` replaces the whole port list. Registrations are
  // queued so each one reads, merges and writes in turn; run at once, two
  // would both start from the same list and each would drop the other's port.
  let portUpdateQueue: Promise<void> = Promise.resolve();
  const registerPort = (
    validPort: number,
    signal?: AbortSignal,
  ): Promise<void> => {
    const registration = portUpdateQueue.then(async () => {
      const existingPorts = sandbox
        .currentSession()
        .routes.map((route) => route.port);
      if (existingPorts.includes(validPort)) return;
      if (existingPorts.length >= VERCEL_MAX_PORTS) {
        throw new ProviderAdapterError(
          "vercel",
          "setup",
          `Vercel Sandbox exposes at most ${VERCEL_MAX_PORTS} ports and ${existingPorts.length} are already registered`,
          422,
        );
      }
      throwIfPreviewAborted(signal);
      await sandbox.update(
        { ports: [...existingPorts, validPort] },
        signal ? { signal } : undefined,
      );
    });
    // A failed registration must not hold up the ones queued behind it.
    portUpdateQueue = registration.catch(() => {});
    return registration;
  };

  return {
    nativeId: sandbox.name,

    exec: execUser,

    async startDetached(
      command: string,
      opts?: { cwd?: string; cmdId?: string },
    ): Promise<DetachedStartResult> {
      const cmdToken = (opts?.cmdId ?? globalThis.crypto.randomUUID())
        .replace(/[^a-zA-Z0-9_-]/g, "")
        .slice(0, 48);
      const startScript = buildBoxdDetachedStartScript(
        `${VERCEL_JOBS_DIR}/${cmdToken}`,
        command,
        opts?.cwd,
      );
      const res = await execInternal(startScript, { timeoutSeconds: 30 });
      if (res.exitCode !== 0) {
        throw new ProviderAdapterError(
          "vercel",
          "infra",
          res.stderr || "Vercel detached job failed to start",
          500,
        );
      }
      const pid = Number.parseInt(res.stdout.trim(), 10);
      if (!Number.isSafeInteger(pid) || pid <= 0) {
        throw new ProviderAdapterError(
          "vercel",
          "infra",
          `Invalid Vercel detached PID: ${res.stdout.trim()}`,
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
      const pollScript = buildVercelDetachedPollScript(
        `${VERCEL_JOBS_DIR}/${cmdToken}`,
        opts.stdoutOffset,
        opts.stderrOffset,
        opts.maxBytes,
      );
      try {
        const res = await execInternal(pollScript, { timeoutSeconds: 15 });
        // Fail closed: a non-zero probe exit means the poll script itself
        // failed, so never silently report "running" from partial output.
        if (res.exitCode !== 0) {
          throw new ProviderAdapterError(
            "vercel",
            "infra",
            res.stderr || "Vercel detached poll probe failed",
            502,
          );
        }
        return parseVercelDetachedPollOutput(
          res.stdout,
          opts.stdoutOffset,
          opts.stderrOffset,
        );
      } catch (error) {
        if (isVercelSandboxGone(error)) return lost;
        throw classifyVercelError(error, { runtime: true });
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
          `kill -TERM -- -${pid} 2>/dev/null || true; sleep 0.2; kill -KILL -- -${pid} 2>/dev/null || true`,
          { timeoutSeconds: 15 },
        );
      } catch (error) {
        if (isVercelSandboxGone(error)) return;
        throw classifyVercelError(error, { runtime: true });
      }
    },

    async writeFile(path: string, bytes: Uint8Array): Promise<void> {
      await writeBytes(assertSafeSandboxPath(path), bytes);
    },

    async readFile(path: string, maxBytes: number): Promise<Uint8Array> {
      const safePath = assertSafeSandboxPath(path);
      try {
        const sizeRes = await execInternal(
          buildRemoteRegularFileSizeProbeCommand(shellQuote(safePath)),
          { timeoutSeconds: 15 },
        );
        assertRemoteRegularFileProbeWithinLimit(sizeRes, maxBytes, "vercel");
        return await readBytes(safePath, maxBytes, "Remote file");
      } catch (error) {
        throw classifyVercelError(error, { runtime: true });
      }
    },

    async uploadArchive(dir: string, tarGzBytes: Uint8Array): Promise<void> {
      const safeDir = assertSafeSandboxPath(dir);
      const entries = await extractTarGz(tarGzBytes, 64 * 1024 * 1024);
      const sanitizedTarGz = await createTarGz(entries);
      const tmpPath = archiveTempPath();
      try {
        await writeBytes(tmpPath, sanitizedTarGz);
        const unpackRes = await execInternal(
          `mkdir -p ${shellQuote(safeDir)} && tar -xzf ${shellQuote(tmpPath)} -C ${shellQuote(safeDir)}`,
          { timeoutSeconds: 60 },
        );
        if (unpackRes.exitCode !== 0) {
          throw new ProviderAdapterError(
            "vercel",
            "setup",
            unpackRes.stderr || `Failed to unpack archive into ${safeDir}`,
            400,
          );
        }
      } catch (error) {
        throw classifyVercelError(error, { runtime: true });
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
          { timeoutSeconds: 60 },
        );
        if (packRes.exitCode !== 0) {
          throw new ProviderAdapterError(
            "vercel",
            "setup",
            packRes.stderr || `Failed to pack archive from ${safeDir}`,
            404,
          );
        }
        assertRemoteByteCountWithinLimit(
          packRes.stdout,
          maxBytes,
          "vercel",
          "Archive",
        );
        return await readBytes(tmpPath, maxBytes, "Archive");
      } catch (error) {
        throw classifyVercelError(error, { runtime: true });
      } finally {
        await removeTempFile(tmpPath);
      }
    },

    async renewTtl(
      ttlSeconds: number,
      sessionCreatedAtMs?: number,
    ): Promise<{ providerRenewed: boolean; note?: string }> {
      try {
        const expiresAtMs = sandbox.expiresAt?.getTime();
        if (
          sandboxStatusOf(sandbox) !== "running" ||
          expiresAtMs === undefined ||
          !Number.isFinite(expiresAtMs)
        ) {
          throw sandboxGoneError("Vercel Sandbox session is no longer running");
        }
        const safeTtlSeconds = Number.isFinite(ttlSeconds)
          ? Math.max(1, Math.ceil(ttlSeconds))
          : 1;
        // Vercel measures the deadline from the session's start, so the
        // 45-minute Hobby ceiling covers the elapsed time plus the TTL.
        const createdAtMs =
          typeof sessionCreatedAtMs === "number" &&
          Number.isFinite(sessionCreatedAtMs)
            ? sessionCreatedAtMs
            : undefined;
        const nowMs = Date.now();
        const elapsedSeconds =
          createdAtMs !== undefined
            ? Math.max(0, Math.ceil((nowMs - createdAtMs) / 1000))
            : 0;
        const anchorMs =
          createdAtMs !== undefined && elapsedSeconds > 0 ? createdAtMs : nowMs;
        const targetMs =
          anchorMs +
          deadlineSeconds(
            elapsedSeconds + safeTtlSeconds,
            SESSION_TIMEOUT_MARGIN_SECONDS,
          ) *
            1000;
        // `extendTimeout` adds to the running session's deadline, so only the
        // missing part of the new TTL is requested.
        const extendMs = Math.ceil(targetMs - expiresAtMs);
        if (extendMs <= 0) {
          return {
            providerRenewed: true,
            note: "Vercel Sandbox deadline already covers the TTL",
          };
        }
        await sandbox.currentSession().extendTimeout(extendMs);
        return {
          providerRenewed: true,
          note: `Vercel Sandbox deadline extended by ${Math.round(extendMs / 1000)}s`,
        };
      } catch (error) {
        throw classifyVercelError(error, { runtime: true });
      }
    },

    async getPreviewUrl(
      port: number,
      opts?: AdapterPreviewUrlOptions,
    ): Promise<PreviewUrl> {
      throwIfPreviewAborted(opts?.signal);
      const validPort = assertPreviewPort("vercel", port);
      if (opts?.access === "signed") {
        throw previewUnsupportedError(
          "vercel",
          'Vercel Sandbox only supports public preview URLs; request access "public" or "auto"',
        );
      }
      try {
        await registerPort(validPort, opts?.signal);
        throwIfPreviewAborted(opts?.signal);
        const url = sandbox.currentSession().domain(validPort);
        return {
          url: assertHttpsPreviewUrl("vercel", url),
          access: "public",
          port: validPort,
          expiresAt: null,
        };
      } catch (error) {
        throw classifyVercelError(error, { runtime: true });
      }
    },

    async kill(): Promise<void> {
      await stopVercelSandbox(sandbox);
    },

    async dispose(): Promise<void> {
      // The SDK holds no connection pool to close; stopping is `kill()`'s job.
    },
  };
}

export function createVercelAdapter(
  clientFactory: VercelClientFactory = defaultVercelClientFactory,
  env: ProviderEnv = getDefaultProcessEnv(),
): SandboxProviderAdapter {
  return {
    descriptor: VERCEL_DESCRIPTOR,

    configured(creds?: ProviderCredentials): boolean {
      return resolveVercelCredentials(creds, env) !== null;
    },

    async create(
      spec: SandboxCreateSpec,
      creds?: ProviderCredentials,
    ): Promise<SandboxHandle> {
      const resolved = requireVercelCredentials(creds, env);
      const client = await buildClient(clientFactory, resolved);
      let sandbox: VercelSandboxLike;
      try {
        sandbox = await createVercelSandbox(
          client,
          {
            name: buildSandboxName("run", spec.runId, spec.attemptNumber),
            ports: [],
            timeout: runTimeoutMs(spec.timeoutSeconds),
            resources: {
              vcpus: sizeVcpus(
                spec.size ?? VERCEL_DESCRIPTOR.sizeTable.default,
              ),
            },
            region: VERCEL_REGION,
            persistent: false,
            tags: {
              "kubik-run": tagValue(spec.runId),
              "kubik-attempt": tagValue(String(spec.attemptNumber)),
            },
          },
          { deadlineMs: spec.createTimeoutMs, signal: spec.signal },
        );
      } catch (error) {
        throw reclassifySizeRejection(
          "vercel",
          classifyVercelError(error),
          spec.size,
        );
      }

      return {
        nativeId: sandbox.name,

        async exec(command: string, opts: ExecOptions): Promise<ExecResult> {
          return await execVercelCommand(client, sandbox, command, opts);
        },

        async kill(): Promise<void> {
          await stopVercelSandbox(sandbox);
        },
      };
    },

    async killByRef(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<void> {
      const resolved = requireVercelCredentials(creds, env);
      const client = await buildClient(clientFactory, resolved);
      try {
        const sandbox = await client.getSandbox({
          name: sandboxRef,
          resume: false,
        });
        await stopVercelSandbox(sandbox);
      } catch (error) {
        if (isVercelAlreadyStopped(error)) return;
        throw classifyVercelError(error, { runtime: true });
      }
    },

    async createSessionSandbox(
      spec: SessionCreateSpec,
      creds?: ProviderCredentials,
    ): Promise<SessionSandboxHandle> {
      const resolved = requireVercelCredentials(creds, env);
      const client = await buildClient(clientFactory, resolved);
      // The session starts with the requested TTL; `renewTtl` extends the
      // provider deadline when a renewal needs more time.
      const params: VercelSandboxCreateParamsLike = {
        name: buildSandboxName("session", spec.sessionId, spec.attemptNumber),
        ports: [],
        timeout: sessionTimeoutMs(spec.ttlSeconds),
        resources: {
          vcpus: sizeVcpus(spec.size ?? VERCEL_DESCRIPTOR.sizeTable.default),
        },
        region: VERCEL_REGION,
        persistent: false,
        tags: {
          "kubik-session": tagValue(spec.sessionId),
          "kubik-attempt": tagValue(String(spec.attemptNumber)),
        },
      };
      let sandbox: VercelSandboxLike;
      try {
        sandbox = await createVercelSandbox(
          client,
          // Only Vercel Container Registry references can boot; routing never
          // sends a public OCI image to this Provider.
          spec.image ? { ...params, image: spec.image } : params,
          {
            deadlineMs:
              spec.createTimeoutMs ??
              (spec.image ? IMAGE_SESSION_CREATE_DEADLINE_MS : undefined),
            signal: spec.signal,
          },
        );
      } catch (error) {
        throw reclassifySizeRejection(
          "vercel",
          classifyVercelError(error),
          spec.size,
          spec.image,
        );
      }
      return buildVercelSessionHandle(client, sandbox);
    },

    async connectSessionSandbox(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<SessionSandboxHandle> {
      const resolved = requireVercelCredentials(creds, env);
      const client = await buildClient(clientFactory, resolved);
      let sandbox: VercelSandboxLike;
      try {
        sandbox = await client.getSandbox({
          name: sandboxRef,
          resume: false,
        });
      } catch (error) {
        throw classifyVercelError(error, { runtime: true });
      }
      const status = sandboxStatusOf(sandbox);
      if (status !== "running" && status !== "pending") {
        throw sandboxGoneError("Vercel Sandbox session is no longer running");
      }
      return buildVercelSessionHandle(client, sandbox);
    },

    async getUsageByRef(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<ProviderUsageSummary | null> {
      const resolved = resolveVercelCredentials(creds, env);
      if (!resolved) return null;
      try {
        const client = await clientFactory(resolved);
        const sandbox = await client.getSandbox({
          name: sandboxRef,
          resume: false,
        });
        return vercelUsageFromSandbox(sandbox);
      } catch {
        // The generic delayed resettle reads the meters again later.
        return null;
      }
    },
  };
}
