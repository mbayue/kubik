import {
  assertHttpsPreviewUrl,
  assertRemoteByteCountWithinLimit,
  assertPreviewPort,
  isPreviewAbortError,
  throwIfPreviewAborted,
  resolveSessionPreviewTtlSeconds,
  type AdapterPreviewUrlOptions,
  previewUnsupportedError,
  ProviderAdapterError,
  reclassifySizeRejection,
  type DetachedPollOptions,
  type DetachedPollResult,
  type DetachedStartResult,
  type ExecOptions,
  type ExecResult,
  type PreviewUrl,
  type ProviderCredentials,
  type ProviderDescriptor,
  type ProviderUsageSummary,
  type SandboxCreateSpec,
  type SandboxHandle,
  type SandboxProviderAdapter,
  type SizeTableEntry,
  type SessionCreateSpec,
  type SessionExecOptions,
  type SessionSandboxHandle,
  type TrackPendingCleanup,
} from "./adapter.js";
import {
  assertSafeSandboxPath,
  createTarGz,
  extractTarGz,
  shellQuote,
} from "./archive.js";
import {
  buildFileBackedDetachedPollScript,
  buildFileBackedDetachedStartScript,
  parseFileBackedDetachedPollOutput,
} from "./guestExec.js";
import { PROVIDER_CATALOG } from "./catalog.js";
import { observeLateCreateCleanup } from "./failedCreateReconciliation.js";
import {
  abortable,
  composeAbortSignal,
  racePreviewAbort,
} from "./restClient.js";
import {
  getDefaultProcessEnv,
  importOptionalPackage,
  type ProviderEnv,
} from "./env.js";

export const LUXOR_DESCRIPTOR: ProviderDescriptor = PROVIDER_CATALOG.find(
  (p) => p.id === "luxor",
)!;

/** Luxor API endpoint; always passed explicitly so env vars cannot redirect a key. */
export const LUXOR_BASE_URL = "https://api.luxor.ai";

const MAX_DURATION_CAP_MS = 24 * 60 * 60 * 1000;
const RUN_DURATION_MARGIN_SECONDS = 60;
/** Session sandboxes outlive Kubik's TTL deadline by this much so the reaper, not Luxor, ends them. */
const SESSION_DURATION_MARGIN_SECONDS = 120;
/** Backstop for execs that outlive their budget (a grandchild holding the pipe kept one open 5.3 s for a 1 s budget). */
const EXEC_ABORT_GRACE_MS = 5_000;
/** Luxor roots file calls at /home/tenki unless they act as a user; Kubik writes under /tmp. Needs SDK >= 1.12.0. */
export const LUXOR_FILE_USER = "tenki";
const LUXOR_FILE_OPTIONS: LuxorFileOptionsLike = { user: LUXOR_FILE_USER };
/** Detached Session Command job dirs; the Boxd start/poll scripts work unchanged on Luxor (research Q1). */
const LUXOR_JOBS_DIR = "/tmp/.kubik-jobs";

/** Luxor error names that mean the request or credentials are wrong (never fail over). */
const LUXOR_SETUP_ERRORS: Record<string, number> = {
  UnauthorizedError: 401,
  InvalidAuthTokenError: 401,
  MissingAuthTokenError: 401,
  PermissionDeniedError: 403,
  InvalidArgumentError: 400,
  InvalidResourceConfigError: 400,
  FileTooLargeError: 413,
  FileNotFoundError: 404,
};

/** HTTP-like statuses for known infra errors; unknown names are infra without a status. */
const LUXOR_INFRA_ERRORS: Record<string, number> = {
  UnavailableError: 503,
  CapacityUnavailableError: 503,
  CapabilityUnavailableError: 501,
  RateLimitedError: 429,
  QuotaExceededError: 429,
  DataPlaneNotReadyError: 503,
  SessionExpiredError: 410,
  SessionTerminatedError: 410,
  SessionNotFoundError: 404,
};

interface LuxorModuleLike {
  LuxorSandbox: new (options: {
    authToken: string;
    baseUrl: string;
    warningHandler:
      ((warning: { code: string; message: string }) => void) | null;
  }) => LuxorClientLike;
}

export interface ResolvedLuxorCredentials {
  apiKey: string;
  isByok: boolean;
}

export interface LuxorOutputLike {
  data: Uint8Array;
  isStderr: boolean;
}

export interface LuxorExecOptionsLike {
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  onOutput?: (output: LuxorOutputLike) => void;
}

export interface LuxorExecResultLike {
  status: string;
  exitCode: number;
  stdout: Uint8Array;
  stderr: Uint8Array;
  durationMs: number;
}

export interface LuxorExposedPortLike {
  port: number;
  previewUrl: string;
  expiresAt?: Date;
}

export interface LuxorSessionLike {
  readonly id: string;
  /** Luxor's own deadline; `extend` moves it on the handle, `refresh` re-reads it. */
  timeoutAt: Date;
  exec(
    command: string,
    options?: LuxorExecOptionsLike,
  ): Promise<LuxorExecResultLike>;
  exposePort?(
    port: number,
    options?: { ttlMs?: number },
  ): Promise<LuxorExposedPortLike>;
  writeFile(
    path: string,
    data: Uint8Array,
    options?: LuxorFileOptionsLike,
  ): Promise<void>;
  readFile(path: string, options?: LuxorFileOptionsLike): Promise<Uint8Array>;
  stat(
    path: string,
    options?: LuxorFileOptionsLike,
  ): Promise<{ size: bigint | number }>;
  extend(additionalMs: number): Promise<void>;
  refresh(): Promise<void>;
  /** Drops this handle's data-plane connections without terminating the sandbox. */
  release(): void;
  close(): Promise<void>;
}

export interface LuxorFileOptionsLike {
  user?: string;
}

export interface LuxorSessionCostLike {
  status: string;
  /** Decimal USD; unset while nothing has been metered. */
  totalUsd?: string;
  billedRunningSeconds: number;
}

export interface LuxorCreateOptionsLike {
  name?: string;
  cpuCores?: number;
  memoryMb?: number;
  allowInbound?: boolean;
  maxDurationMs?: number;
  waitTimeoutMs?: number;
  tags?: string[];
  metadata?: Record<string, string>;
}

export interface LuxorClientLike {
  create(options: LuxorCreateOptionsLike): Promise<LuxorSessionLike>;
  get(sessionId: string): Promise<LuxorSessionLike>;
  getSessionCost(sessionId: string): Promise<LuxorSessionCostLike>;
  close(): void;
}

/** Builds a Luxor client; may throw synchronously (the SDK constructor validates the key prefix). */
export type LuxorClientFactory = (
  creds: ResolvedLuxorCredentials,
) => LuxorClientLike | Promise<LuxorClientLike>;

function resolveLuxorCredentials(
  creds: ProviderCredentials | undefined,
  env: ProviderEnv,
): ResolvedLuxorCredentials | null {
  const fromCreds = creds?.luxorApiKey?.trim();
  if (fromCreds) {
    return { apiKey: fromCreds, isByok: true };
  }
  if (creds?.byokOnly) {
    return null;
  }
  const fromEnv = env.LUXOR_API_KEY?.trim();
  return fromEnv ? { apiKey: fromEnv, isByok: false } : null;
}

function requireLuxorCredentials(
  creds: ProviderCredentials | undefined,
  env: ProviderEnv,
): ResolvedLuxorCredentials {
  const resolved = resolveLuxorCredentials(creds, env);
  if (!resolved) {
    throw new ProviderAdapterError(
      "luxor",
      "setup",
      "LUXOR_API_KEY is not configured",
      401,
    );
  }
  return resolved;
}

function buildSessionName(runId: string, attemptNumber: number): string {
  const cleanRun = runId
    .slice(-8)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "x");
  const suffix = globalThis.crypto
    .randomUUID()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 8);
  return `kubik-${cleanRun}-${attemptNumber}-${suffix}`;
}

function maxDurationMsFor(seconds: number, marginSeconds: number): number {
  return Math.min(
    MAX_DURATION_CAP_MS,
    (Math.max(1, Math.ceil(seconds)) + marginSeconds) * 1000,
  );
}

/**
 * Client options for `new LuxorSandbox(...)`: an explicit key and endpoint (so env vars can never swap or
 * redirect a key) and a warning handler. Create warnings (such as `RESTRICTED_NETWORK`) are dropped
 * rather than printed with `console.warn`; Kubik's adapters never log from the SDK package.
 */
export function buildLuxorClientOptions(creds: ResolvedLuxorCredentials): {
  authToken: string;
  baseUrl: string;
  warningHandler: (warning: { code: string; message: string }) => void;
} {
  return {
    authToken: creds.apiKey,
    baseUrl: LUXOR_BASE_URL,
    warningHandler: () => {},
  };
}

async function defaultLuxorClientFactory(
  creds: ResolvedLuxorCredentials,
): Promise<LuxorClientLike> {
  const { LuxorSandbox } = await importOptionalPackage<LuxorModuleLike>(
    "@luxorai/sandbox",
    "luxor",
    "Luxor",
  );
  return new LuxorSandbox(buildLuxorClientOptions(creds));
}

/** Classifies a Luxor SDK error by `err.name` (Luxor sets it to the class name, which survives minification). */
export function classifyLuxorError(err: unknown): ProviderAdapterError {
  if (err instanceof ProviderAdapterError) {
    return err;
  }
  const name = luxorErrorName(err);
  const message =
    err instanceof Error
      ? err.message
      : err &&
          typeof err === "object" &&
          typeof (err as { message?: unknown }).message === "string"
        ? (err as { message: string }).message
        : "Luxor sandbox error";
  const text = message || name || "Luxor sandbox error";

  if (name === "CommandTimeoutError") {
    return new ProviderAdapterError("luxor", "command", text, 408);
  }
  const setupStatus = LUXOR_SETUP_ERRORS[name];
  if (setupStatus !== undefined) {
    return new ProviderAdapterError("luxor", "setup", text, setupStatus);
  }
  return new ProviderAdapterError(
    "luxor",
    "infra",
    text,
    LUXOR_INFRA_ERRORS[name],
  );
}

function luxorErrorName(err: unknown): string {
  return err &&
    typeof err === "object" &&
    typeof (err as { name?: unknown }).name === "string"
    ? (err as { name: string }).name
    : "";
}

function isLuxorSessionGone(err: unknown): boolean {
  if (err instanceof ProviderAdapterError) {
    // execLuxorCommand classifies; Luxor's terminal infra statuses mean the sandbox is already
    // gone: 404 (SessionNotFoundError) and 410 (SessionTerminatedError / SessionExpiredError).
    return (
      err.providerId === "luxor" &&
      err.failureClass === "infra" &&
      (err.status === 404 || err.status === 410)
    );
  }
  return (
    luxorErrorName(err) === "SessionNotFoundError" ||
    luxorErrorName(err) === "SessionTerminatedError" ||
    luxorErrorName(err) === "SessionExpiredError"
  );
}

/** Returns the admitted-but-not-ready session a failed create carries, if any. */
function admittedSessionOf(err: unknown): LuxorSessionLike | null {
  const name = luxorErrorName(err);
  if (
    name !== "WaitReadyFailedError" &&
    name !== "TemplateRuntimeFailedError"
  ) {
    return null;
  }
  const session = (err as { session?: unknown }).session;
  return session &&
    typeof session === "object" &&
    typeof (session as { close?: unknown }).close === "function"
    ? (session as LuxorSessionLike)
    : null;
}

/**
 * True when a late create rejection proves nothing was made: Luxor's setup
 * refusals, the capacity and quota refusals it answers before admitting a
 * session, and a session that has already ended (terminated, expired, or
 * not found). Only WaitReadyFailedError and TemplateRuntimeFailedError
 * carry the session a create may have made; any other rejection, such as a
 * network error or a timeout on the create RPC, proves nothing either way
 * and is reported as incomplete.
 */
function isClearLuxorCreateRefusal(error: unknown): boolean {
  const name = luxorErrorName(error);
  if (
    name === "CapacityUnavailableError" ||
    name === "QuotaExceededError" ||
    name === "SessionTerminatedError" ||
    name === "SessionExpiredError" ||
    name === "SessionNotFoundError"
  ) {
    return true;
  }
  return classifyLuxorError(error).failureClass === "setup";
}

function closeClientQuietly(client: LuxorClientLike): void {
  try {
    client.close();
  } catch {
    // Dropping the HTTP/2 connection never terminates sandboxes; ignore errors.
  }
}

/** Closes (terminates) a Luxor sandbox; an already-gone sandbox counts as closed. */
async function closeLuxorSession(session: LuxorSessionLike): Promise<void> {
  try {
    await session.close();
  } catch (error) {
    if (isLuxorSessionGone(error)) return;
    throw classifyLuxorError(error);
  }
}

async function buildClient(
  clientFactory: LuxorClientFactory,
  resolved: ResolvedLuxorCredentials,
): Promise<LuxorClientLike> {
  try {
    return await clientFactory(resolved);
  } catch (error) {
    throw classifyLuxorError(error);
  }
}

const ADMITTED_CLOSE_RETRY_DELAYS_MS = [100, 400];

/**
 * Closes a session with the same transient-failure retry ladder an admitted
 * one gets, letting the last failure escape so it can be reported.
 */
async function closeSessionWithRetries(
  session: LuxorSessionLike,
): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await closeLuxorSession(session);
      return;
    } catch (error) {
      const delay = ADMITTED_CLOSE_RETRY_DELAYS_MS[attempt];
      if (delay === undefined) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
}

/**
 * Closes an admitted-but-not-ready sandbox, retrying transient failures so a
 * billing sandbox is not dropped on the first error. If every attempt fails,
 * the never-used sandbox is still terminated by Luxor at its `maxDurationMs`.
 */
async function closeAdmittedSession(session: LuxorSessionLike): Promise<void> {
  try {
    await closeSessionWithRetries(session);
  } catch {
    // Luxor still terminates the never-used sandbox at its `maxDurationMs`.
  }
}

/** Options for reporting the cleanup of a create that outlives its caller. */
interface LuxorCreateCleanupReport {
  track?: TrackPendingCleanup;
  secrets?: readonly string[];
}

/** Creates a sandbox; on failure closes any admitted-but-not-ready sandbox and the client, then throws classified. */
async function createLuxorSession(
  client: LuxorClientLike,
  options: LuxorCreateOptionsLike,
  size: SizeTableEntry | undefined,
  signal: AbortSignal | undefined,
  cleanupReport?: LuxorCreateCleanupReport,
): Promise<LuxorSessionLike> {
  // Checked before anything is sent: the SDK's create cannot be aborted.
  const cancelled = () =>
    new ProviderAdapterError(
      "luxor",
      "infra",
      "Sandbox boot cancelled on Luxor",
      499,
    );
  if (signal?.aborted) {
    // The client is already built: an already-aborted caller must not leak it.
    closeClientQuietly(client);
    throw cancelled();
  }
  const pending = client.create(options);
  try {
    return await abortable(pending, signal, cancelled);
  } catch (error) {
    if (signal?.aborted) {
      // The create keeps running after the abort: a session that lands late
      // is closed, an admitted one a late failure reports is closed too, a
      // caller that tracks pending cleanups is told at once, and the create
      // promise stays pending through the close for everyone else, so the
      // raced cleanup covers it. The client closes once that settles either
      // way.
      const cleanup = observeLateCreateCleanup({
        pendingCreate: pending,
        lateResource: (lateError) => admittedSessionOf(lateError) ?? undefined,
        refused: isClearLuxorCreateRefusal,
        remove: (late) => closeSessionWithRetries(late),
        describe: (late) => late.id,
        track: cleanupReport?.track,
        provider: "luxor",
        target: options.name,
        secrets: cleanupReport?.secrets,
        onLateSettled: () => {
          closeClientQuietly(client);
        },
      });
      if (!cleanupReport?.track) await cleanup;
    } else {
      // An admitted-but-not-ready sandbox bills until closed; close it
      // before reporting the failure.
      const admitted = admittedSessionOf(error);
      if (admitted) await closeAdmittedSession(admitted);
      closeClientQuietly(client);
    }
    throw reclassifySizeRejection(
      "luxor",
      classifyLuxorError(error),
      signal?.aborted ? undefined : size,
    );
  }
}

function createWaitTimeoutMs(seconds: number): number {
  return Math.min(180_000, Math.max(30_000, Math.ceil(seconds) * 1000));
}

function fileTooLargeError(
  label: "Remote file" | "Archive",
  maxBytes: number,
): ProviderAdapterError {
  return new ProviderAdapterError(
    "luxor",
    "setup",
    `${label} exceeds ${maxBytes} bytes limit`,
    413,
  );
}

function commandTimeoutError(timeoutSeconds: number): ProviderAdapterError {
  return new ProviderAdapterError(
    "luxor",
    "command",
    `Luxor command timed out after ${timeoutSeconds}s`,
    408,
  );
}

async function execLuxorCommand(
  session: LuxorSessionLike,
  command: string,
  opts: ExecOptions & { cwd?: string },
): Promise<ExecResult> {
  const startedAt = Date.now();
  const timeoutMs = Math.max(1, Math.ceil(opts.timeoutSeconds * 1000));
  const commandAborted = () =>
    new ProviderAdapterError(
      "luxor",
      "command",
      "Luxor command was aborted",
      408,
    );
  if (opts.signal?.aborted) throw commandAborted();
  // One signal ends the command: the timeout backstop or the caller's abort.
  const composed = composeAbortSignal(
    timeoutMs + EXEC_ABORT_GRACE_MS,
    opts.signal,
  );
  const stdoutDecoder = new TextDecoder();
  const stderrDecoder = new TextDecoder();

  try {
    const result = await session.exec("bash", {
      args: ["-lc", command],
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      timeoutMs,
      signal: composed.signal,
      onOutput: (output) => {
        if (output.isStderr) {
          const text = stderrDecoder.decode(output.data, { stream: true });
          if (text) opts.onStderr?.(text);
        } else {
          const text = stdoutDecoder.decode(output.data, { stream: true });
          if (text) opts.onStdout?.(text);
        }
      },
    });
    const stdoutTail = stdoutDecoder.decode();
    if (stdoutTail) opts.onStdout?.(stdoutTail);
    const stderrTail = stderrDecoder.decode();
    if (stderrTail) opts.onStderr?.(stderrTail);

    if (result.status === "TIMED_OUT") {
      throw commandTimeoutError(opts.timeoutSeconds);
    }
    return {
      exitCode: result.exitCode,
      stdout: new TextDecoder().decode(result.stdout),
      stderr: new TextDecoder().decode(result.stderr),
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  } catch (error) {
    if (composed.timedOut()) {
      throw commandTimeoutError(opts.timeoutSeconds);
    }
    if (opts.signal?.aborted) {
      throw commandAborted();
    }
    throw classifyLuxorError(error);
  } finally {
    composed.dispose();
  }
}

/**
 * Maps Luxor's session cost to Kubik's usage summary. `FINAL` is exact; `ACCRUING` with billed seconds is a
 * running figure. Right after close Luxor reports `ACCRUING` with `totalUsd: "0"` for ~1 min, so zero billed
 * seconds, `UNAVAILABLE` or a missing/invalid total mean "not yet known" (null), never a false $0.
 */
function luxorUsageFromCost(
  cost: LuxorSessionCostLike,
): ProviderUsageSummary | null {
  const total =
    cost.totalUsd === undefined ? Number.NaN : Number(cost.totalUsd);
  if (!Number.isFinite(total) || total < 0) return null;
  const exact = cost.status === "FINAL";
  if (
    !exact &&
    !(cost.status === "ACCRUING" && cost.billedRunningSeconds > 0)
  ) {
    return null;
  }
  return {
    costUsd: Number(total.toFixed(6)),
    exact,
    runningSeconds: cost.billedRunningSeconds,
    currency: "USD",
  };
}

function buildLuxorSessionHandle(
  client: LuxorClientLike,
  session: LuxorSessionLike,
): SessionSandboxHandle {
  const execForeground = async (
    command: string,
    opts: SessionExecOptions,
  ): Promise<ExecResult> => {
    const cwd = opts.cwd?.trim() ? assertSafeSandboxPath(opts.cwd) : undefined;
    return await execLuxorCommand(session, command, { ...opts, cwd });
  };

  const archiveTempPath = () =>
    `/tmp/kubik-arc-${globalThis.crypto.randomUUID()}.tar.gz`;

  const removeTempFile = async (tmpPath: string): Promise<void> => {
    await execForeground(`rm -f ${shellQuote(tmpPath)}`, {
      timeoutSeconds: 15,
    }).catch(() => {});
  };

  return {
    nativeId: session.id,

    exec: execForeground,

    async startDetached(
      command: string,
      opts?: { cwd?: string; cmdId?: string },
    ): Promise<DetachedStartResult> {
      const cmdToken = (opts?.cmdId ?? globalThis.crypto.randomUUID())
        .replace(/[^a-zA-Z0-9_-]/g, "")
        .slice(0, 48);
      const startScript = buildFileBackedDetachedStartScript({
        jobDir: `${LUXOR_JOBS_DIR}/${cmdToken}`,
        command,
        cwd: opts?.cwd,
      });

      const res = await execForeground(startScript, { timeoutSeconds: 30 });
      if (res.exitCode !== 0) {
        throw new ProviderAdapterError(
          "luxor",
          "infra",
          res.stderr || "Luxor detached job failed to start",
          500,
        );
      }
      const pid = Number.parseInt(res.stdout.trim(), 10);
      if (!Number.isSafeInteger(pid) || pid <= 0) {
        throw new ProviderAdapterError(
          "luxor",
          "infra",
          `Invalid Luxor detached PID: ${res.stdout.trim()}`,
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

      const pollScript = buildFileBackedDetachedPollScript(
        `${LUXOR_JOBS_DIR}/${cmdToken}`,
        opts.stdoutOffset,
        opts.stderrOffset,
        opts.maxBytes,
      );
      try {
        const res = await execLuxorCommand(session, pollScript, {
          timeoutSeconds: 15,
        });
        return parseFileBackedDetachedPollOutput("luxor", res.stdout, {
          stdoutOffset: opts.stdoutOffset,
          stderrOffset: opts.stderrOffset,
        });
      } catch (error) {
        if (isLuxorSessionGone(error)) return lost;
        throw classifyLuxorError(error);
      }
    },

    async killDetached(remoteCommandRef: string): Promise<void> {
      const colonIdx = remoteCommandRef.indexOf(":");
      const pidText = colonIdx > 0 ? remoteCommandRef.slice(colonIdx + 1) : "";
      if (!/^\d+$/.test(pidText)) return;
      const pid = Number.parseInt(pidText, 10);
      if (!Number.isSafeInteger(pid) || pid <= 0) return;

      try {
        await execLuxorCommand(
          session,
          `kill -TERM -- -${pid} 2>/dev/null || true; sleep 0.2; kill -KILL -- -${pid} 2>/dev/null || true`,
          { timeoutSeconds: 15 },
        );
      } catch (error) {
        if (isLuxorSessionGone(error)) return;
        throw classifyLuxorError(error);
      }
    },

    async writeFile(path: string, bytes: Uint8Array): Promise<void> {
      const safePath = assertSafeSandboxPath(path);
      try {
        await session.writeFile(safePath, bytes, LUXOR_FILE_OPTIONS);
      } catch (error) {
        throw classifyLuxorError(error);
      }
    },

    async readFile(path: string, maxBytes: number): Promise<Uint8Array> {
      const safePath = assertSafeSandboxPath(path);
      try {
        const info = await session.stat(safePath, LUXOR_FILE_OPTIONS);
        if (Number(info.size) > maxBytes) {
          throw fileTooLargeError("Remote file", maxBytes);
        }
        const bytes = await session.readFile(safePath, LUXOR_FILE_OPTIONS);
        if (bytes.byteLength > maxBytes) {
          throw fileTooLargeError("Remote file", maxBytes);
        }
        return bytes;
      } catch (error) {
        throw classifyLuxorError(error);
      }
    },

    async uploadArchive(dir: string, tarGzBytes: Uint8Array): Promise<void> {
      const safeDir = assertSafeSandboxPath(dir);
      const entries = await extractTarGz(tarGzBytes, 64 * 1024 * 1024);
      const sanitizedTarGz = await createTarGz(entries);
      const tmpPath = archiveTempPath();
      try {
        await session.writeFile(tmpPath, sanitizedTarGz, LUXOR_FILE_OPTIONS);
        const unpackRes = await execForeground(
          `mkdir -p ${shellQuote(safeDir)} && tar -xzf ${shellQuote(tmpPath)} -C ${shellQuote(safeDir)}`,
          { timeoutSeconds: 60 },
        );
        if (unpackRes.exitCode !== 0) {
          throw new ProviderAdapterError(
            "luxor",
            "setup",
            unpackRes.stderr || `Failed to unpack archive into ${safeDir}`,
            400,
          );
        }
      } catch (error) {
        throw classifyLuxorError(error);
      } finally {
        await removeTempFile(tmpPath);
      }
    },

    async downloadArchive(dir: string, maxBytes: number): Promise<Uint8Array> {
      const safeDir = assertSafeSandboxPath(dir);
      const tmpPath = archiveTempPath();
      try {
        const packRes = await execForeground(
          `tar -czf ${shellQuote(tmpPath)} -C ${shellQuote(safeDir)} . && wc -c < ${shellQuote(tmpPath)}`,
          { timeoutSeconds: 60 },
        );
        if (packRes.exitCode !== 0) {
          throw new ProviderAdapterError(
            "luxor",
            "setup",
            packRes.stderr || `Failed to pack archive from ${safeDir}`,
            404,
          );
        }
        assertRemoteByteCountWithinLimit(
          packRes.stdout,
          maxBytes,
          "luxor",
          "Archive",
        );
        const bytes = await session.readFile(tmpPath, LUXOR_FILE_OPTIONS);
        if (bytes.byteLength > maxBytes) {
          throw fileTooLargeError("Archive", maxBytes);
        }
        return bytes;
      } catch (error) {
        throw classifyLuxorError(error);
      } finally {
        await removeTempFile(tmpPath);
      }
    },

    async renewTtl(
      ttlSeconds: number,
    ): Promise<{ providerRenewed: boolean; note?: string }> {
      try {
        await session.refresh();
        const targetMs =
          Date.now() +
          (Math.max(1, Math.ceil(ttlSeconds)) +
            SESSION_DURATION_MARGIN_SECONDS) *
            1000;
        const missingMs = Math.ceil(targetMs - session.timeoutAt.getTime());
        if (missingMs <= 0) {
          return {
            providerRenewed: true,
            note: "Luxor deadline already covers the TTL",
          };
        }
        // One extend adds at most 24 h; Luxor silently caps anything larger.
        const extendMs = Math.min(missingMs, MAX_DURATION_CAP_MS);
        await session.extend(extendMs);
        return {
          providerRenewed: true,
          note: `Luxor deadline extended by ${Math.round(extendMs / 1000)}s`,
        };
      } catch (error) {
        throw classifyLuxorError(error);
      }
    },

    async getPreviewUrl(
      port: number,
      opts?: AdapterPreviewUrlOptions,
    ): Promise<PreviewUrl> {
      const validPort = assertPreviewPort("luxor", port);
      const access = opts?.access ?? "auto";
      if (access === "signed") {
        throw previewUnsupportedError(
          "luxor",
          "Luxor preview URLs are public-only; signed access is unsupported",
        );
      }
      if (typeof session.exposePort !== "function") {
        throw previewUnsupportedError(
          "luxor",
          "Luxor SDK exposePort API is unavailable",
        );
      }
      const now = Date.now();
      const ttlSeconds = resolveSessionPreviewTtlSeconds("luxor", opts, now);
      try {
        throwIfPreviewAborted(opts?.signal);
        // The SDK call carries no signal, so the caller's abort races it
        // here; an exposure that lands after the abort carries its own TTL
        // and expires by itself.
        const exposed = await racePreviewAbort(
          session.exposePort(validPort, {
            ttlMs: ttlSeconds * 1000,
          }),
          opts?.signal,
        );
        const exposedExpiry = exposed.expiresAt?.getTime();
        const expiresAt =
          typeof exposedExpiry === "number" && Number.isFinite(exposedExpiry)
            ? exposedExpiry
            : now + ttlSeconds * 1000;
        return {
          url: assertHttpsPreviewUrl("luxor", exposed.previewUrl),
          expiresAt,
          access: "public",
          port: validPort,
        };
      } catch (error) {
        if (isPreviewAbortError(error)) throw error;
        if (luxorErrorName(error) === "InboundDisabledError") {
          throw previewUnsupportedError(
            "luxor",
            "Luxor Session was created with inbound access disabled; preview URLs need allowInbound",
          );
        }
        const classified = classifyLuxorError(error);
        if (classified.status === 422 || classified.status === 501) {
          throw previewUnsupportedError("luxor", classified.message);
        }
        throw classified;
      }
    },

    async kill(): Promise<void> {
      try {
        await closeLuxorSession(session);
      } finally {
        closeClientQuietly(client);
      }
    },

    async dispose(): Promise<void> {
      try {
        session.release();
      } finally {
        closeClientQuietly(client);
      }
    },
  };
}

export function createLuxorAdapter(
  clientFactory: LuxorClientFactory = defaultLuxorClientFactory,
  env: ProviderEnv = getDefaultProcessEnv(),
): SandboxProviderAdapter {
  return {
    descriptor: LUXOR_DESCRIPTOR,

    configured(creds?: ProviderCredentials): boolean {
      return resolveLuxorCredentials(creds, env) !== null;
    },

    async create(
      spec: SandboxCreateSpec,
      creds?: ProviderCredentials,
    ): Promise<SandboxHandle> {
      const resolved = requireLuxorCredentials(creds, env);
      const client = await buildClient(clientFactory, resolved);
      const size = spec.size ?? LUXOR_DESCRIPTOR.defaultSize;
      const session = await createLuxorSession(
        client,
        {
          name: buildSessionName(spec.runId, spec.attemptNumber),
          cpuCores: size.vcpu,
          memoryMb: size.memoryGb * 1024,
          allowInbound: false,
          maxDurationMs: maxDurationMsFor(
            spec.timeoutSeconds,
            RUN_DURATION_MARGIN_SECONDS,
          ),
          waitTimeoutMs: createWaitTimeoutMs(spec.timeoutSeconds),
          tags: ["kubik", "kubik-run"],
          metadata: {
            "kubik-run": spec.runId,
            "kubik-attempt": String(spec.attemptNumber),
          },
        },
        spec.size,
        spec.signal,
        {
          track: spec.trackPendingCleanup,
          secrets: [resolved.apiKey],
        },
      );

      return {
        nativeId: session.id,

        async exec(command: string, opts: ExecOptions): Promise<ExecResult> {
          return await execLuxorCommand(session, command, opts);
        },

        async kill(): Promise<void> {
          try {
            await closeLuxorSession(session);
          } finally {
            closeClientQuietly(client);
          }
        },
      };
    },

    async killByRef(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<void> {
      const resolved = requireLuxorCredentials(creds, env);
      const client = await buildClient(clientFactory, resolved);
      try {
        const session = await client.get(sandboxRef);
        await closeLuxorSession(session);
      } catch (error) {
        if (isLuxorSessionGone(error)) return;
        throw classifyLuxorError(error);
      } finally {
        closeClientQuietly(client);
      }
    },

    async createSessionSandbox(
      spec: SessionCreateSpec,
      creds?: ProviderCredentials,
    ): Promise<SessionSandboxHandle> {
      const resolved = requireLuxorCredentials(creds, env);
      const client = await buildClient(clientFactory, resolved);
      const size = spec.size ?? LUXOR_DESCRIPTOR.defaultSize;
      const session = await createLuxorSession(
        client,
        {
          name: buildSessionName(spec.sessionId, spec.attemptNumber),
          cpuCores: size.vcpu,
          memoryMb: size.memoryGb * 1024,
          allowInbound: true,
          maxDurationMs: maxDurationMsFor(
            spec.ttlSeconds,
            SESSION_DURATION_MARGIN_SECONDS,
          ),
          waitTimeoutMs: createWaitTimeoutMs(spec.ttlSeconds),
          tags: ["kubik", "kubik-session"],
          metadata: {
            "kubik-session": spec.sessionId,
            "kubik-attempt": String(spec.attemptNumber),
          },
        },
        spec.size,
        spec.signal,
        {
          track: spec.trackPendingCleanup,
          secrets: [resolved.apiKey],
        },
      );
      return buildLuxorSessionHandle(client, session);
    },

    async connectSessionSandbox(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<SessionSandboxHandle> {
      const resolved = requireLuxorCredentials(creds, env);
      const client = await buildClient(clientFactory, resolved);
      try {
        const session = await client.get(sandboxRef);
        return buildLuxorSessionHandle(client, session);
      } catch (error) {
        closeClientQuietly(client);
        throw classifyLuxorError(error);
      }
    },

    async getUsageByRef(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<ProviderUsageSummary | null> {
      const resolved = resolveLuxorCredentials(creds, env);
      if (!resolved) return null;
      let client: LuxorClientLike | null = null;
      try {
        client = await clientFactory(resolved);
        return luxorUsageFromCost(await client.getSessionCost(sandboxRef));
      } catch {
        return null;
      } finally {
        if (client) closeClientQuietly(client);
      }
    },
  };
}
