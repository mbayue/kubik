import {
  assertHttpsPreviewUrl,
  assertPreviewPort,
  assertRemoteRegularFileProbeWithinLimit,
  buildRemoteRegularFileSizeProbeCommand,
  IMAGE_SESSION_CREATE_DEADLINE_MS,
  isPreviewAbortError,
  previewUnsupportedError,
  ProviderAdapterError,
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
  type SandboxCreateSpec,
  type SandboxHandle,
  type SandboxProviderAdapter,
  type SessionCreateSpec,
  type SessionExecOptions,
  type SessionSandboxHandle,
  type SizeTableEntry,
  type TrackPendingCleanup,
} from "./adapter.js";
import { assertSafeSandboxPath, shellQuote } from "./archive.js";
import { PROVIDER_CATALOG } from "./catalog.js";
import { observeLateCreateCleanup } from "./failedCreateReconciliation.js";
import { abortable, racePreviewAbort } from "./restClient.js";
import {
  buildDetachedPidKillCommand,
  buildFileBackedDetachedPollScript,
  buildFileBackedDetachedStartScript,
  buildProcessGroupKillCommand,
  downloadGuestArchive,
  GUEST_JOBS_DIR,
  guestPgidFile,
  parseDetachedRemotePid,
  parseFileBackedDetachedPollOutput,
  parseFileBackedDetachedStartPid,
  uploadGuestArchive,
  wrapWithProcessGroup,
} from "./guestExec.js";
import {
  getDefaultProcessEnv,
  importOptionalPackage,
  type ProviderEnv,
} from "./env.js";

export const MODAL_DESCRIPTOR: ProviderDescriptor = PROVIDER_CATALOG.find(
  (p) => p.id === "modal",
)!;

/** Modal App that owns every Kubik Sandbox, created on demand in the key's workspace. */
export const MODAL_APP_NAME = "kubik-sandboxes";

/** Public images used when no Custom Image is requested. */
export const MODAL_DEFAULT_IMAGES = {
  bash: "debian:bookworm-slim",
  python: "python:3.12-slim",
  node: "node:22-slim",
} as const;

/** Modal's hard Sandbox lifetime ceiling (24 h). */
const MODAL_MAX_TIMEOUT_SECONDS = 86_400;
const MODAL_MIN_TIMEOUT_SECONDS = 60;
const RUN_TIMEOUT_MARGIN_SECONDS = 60;
/** Backstop past the SDK's own exec deadline. */
const EXEC_BACKSTOP_GRACE_MS = 5_000;
/** Bound for the best-effort guest process-group kill after abort/timeout. */
const GUEST_KILL_BUDGET_MS = 3_000;

/** gRPC status codes Modal returns that mean the request or credentials are wrong. */
const SETUP_GRPC_STATUSES: Record<number, number> = {
  3: 400, // INVALID_ARGUMENT
  5: 404, // NOT_FOUND
  6: 409, // ALREADY_EXISTS
  7: 403, // PERMISSION_DENIED
  9: 400, // FAILED_PRECONDITION
  16: 401, // UNAUTHENTICATED
};

const INFRA_GRPC_STATUSES: Record<number, number> = {
  4: 408, // DEADLINE_EXCEEDED
  8: 429, // RESOURCE_EXHAUSTED
  10: 503, // ABORTED
  13: 503, // INTERNAL
  14: 503, // UNAVAILABLE
};

/** SDK error classes (by `err.name`) that carry no gRPC code. */
const NAMED_ERRORS: Record<string, [FailureClass, number]> = {
  InvalidError: ["setup", 400],
  NotFoundError: ["setup", 404],
  AlreadyExistsError: ["setup", 409],
  ConflictError: ["setup", 409],
  ResourceExhaustedError: ["infra", 429],
  TimeoutError: ["infra", 408],
  SandboxTimeoutError: ["infra", 408],
  SandboxFilesystemNotFoundError: ["setup", 404],
  SandboxFilesystemPermissionError: ["setup", 403],
  SandboxFilesystemFileTooLargeError: ["setup", 413],
  SandboxFilesystemIsADirectoryError: ["command", 400],
  SandboxFilesystemNotADirectoryError: ["command", 400],
  SandboxFilesystemDirectoryNotEmptyError: ["command", 400],
  SandboxFilesystemPathAlreadyExistsError: ["command", 400],
  SandboxFilesystemError: ["infra", 502],
};

const EXEC_DEADLINE_MESSAGE =
  /Deadline exceeded while (?:waiting|polling|streaming stdio) for exec/i;
const UNAUTHENTICATED_MESSAGE = /UNAUTHENTICATED|Profile is missing/i;
const IMAGE_BUILD_FAILED_MESSAGE = /Image build for .* failed/i;
const SIZE_REJECTION_MESSAGE =
  /\b(?:v?cpus?|memory|quota|capacity|RESOURCE_EXHAUSTED)\b/i;
const SANDBOX_GONE_MESSAGE =
  /already (?:shut down|finished|terminated|completed)|Sandbox is unavailable|sandbox sb-\S+ not found|No Sandbox with ID|container ID \S+ not found/i;

export interface ModalExecParamsLike {
  workdir?: string;
  /** Must be a positive multiple of 1000. */
  timeoutMs?: number;
}

export interface ModalProcessLike {
  stdout: AsyncIterable<string>;
  stderr: AsyncIterable<string>;
  wait(): Promise<number>;
}

export interface ModalSandboxLike {
  readonly sandboxId: string;
  exec(
    command: string[],
    params?: ModalExecParamsLike,
  ): Promise<ModalProcessLike>;
  filesystem: {
    writeBytes(data: Uint8Array, remotePath: string): Promise<void>;
    readBytes(remotePath: string): Promise<Uint8Array>;
  };
  createConnectToken(params: {
    port: number;
  }): Promise<{ url: string; token: string }>;
  terminate(): Promise<unknown>;
  detach?(): void;
}

export interface ModalSandboxCreateParamsLike {
  cpu: number;
  cpuLimit: number;
  memoryMiB: number;
  memoryLimitMiB: number;
  timeoutMs: number;
  tags?: Record<string, string>;
}

export interface ModalClientLike<TApp = unknown, TImage = unknown> {
  apps: {
    fromName(name: string, params: { createIfMissing: boolean }): Promise<TApp>;
  };
  images: { fromRegistry(tag: string): TImage };
  sandboxes: {
    create(
      app: TApp,
      image: TImage,
      params: ModalSandboxCreateParamsLike,
    ): Promise<ModalSandboxLike>;
    fromId(sandboxId: string): Promise<ModalSandboxLike>;
  };
  close?(): void;
}

export interface ResolvedModalCredentials {
  tokenId: string;
  tokenSecret: string;
  environment?: string;
  isByok: boolean;
}

export type ModalClientFactory = (
  creds: ResolvedModalCredentials,
) => ModalClientLike | Promise<ModalClientLike>;

interface ModalModuleLike {
  ModalClient: new (params: {
    tokenId: string;
    tokenSecret: string;
    environment?: string;
  }) => ModalClientLike & { profile?: { environment?: string } };
}

function resolveModalCredentials(
  creds: ProviderCredentials | undefined,
  env: ProviderEnv,
): ResolvedModalCredentials | null {
  const byokId = creds?.modalTokenId?.trim();
  const byokSecret = creds?.modalTokenSecret?.trim();
  const byokEnvironment = creds?.modalEnvironment?.trim();
  if (byokId || byokSecret) {
    // Never pass half a pair: the Modal SDK would fill the other half from the
    // operator's environment or ~/.modal.toml.
    if (!byokId || !byokSecret) return null;
    return {
      tokenId: byokId,
      tokenSecret: byokSecret,
      environment: byokEnvironment || undefined,
      isByok: true,
    };
  }
  // An environment without a BYOK token pair must not silently attach to the
  // operator's env tokens: the caller would steer operator credentials into an
  // arbitrary Modal workspace.
  if (byokEnvironment) return null;
  if (creds?.byokOnly) {
    return null;
  }
  const tokenId = env.MODAL_TOKEN_ID?.trim();
  const tokenSecret = env.MODAL_TOKEN_SECRET?.trim();
  if (!tokenId || !tokenSecret) {
    return null;
  }
  const environment = env.MODAL_ENVIRONMENT?.trim() || undefined;
  return { tokenId, tokenSecret, environment, isByok: false };
}

function requireModalCredentials(
  creds: ProviderCredentials | undefined,
  env: ProviderEnv,
): ResolvedModalCredentials {
  const resolved = resolveModalCredentials(creds, env);
  if (!resolved) {
    throw new ProviderAdapterError(
      "modal",
      "setup",
      "MODAL_TOKEN_ID and MODAL_TOKEN_SECRET are not both configured",
      401,
    );
  }
  return resolved;
}

async function defaultModalClientFactory(
  creds: ResolvedModalCredentials,
): Promise<ModalClientLike> {
  const { ModalClient } = await importOptionalPackage<ModalModuleLike>(
    "modal",
    "modal",
    "Modal",
  );
  const client = new ModalClient({
    tokenId: creds.tokenId,
    tokenSecret: creds.tokenSecret,
    ...(creds.environment ? { environment: creds.environment } : {}),
  });
  // Without an explicit environment the SDK keeps the operator's
  // MODAL_ENVIRONMENT, which must not apply to a BYOK workspace.
  if (creds.isByok && !creds.environment && client.profile) {
    client.profile.environment = undefined;
  }
  return client;
}

function errorFields(err: unknown): {
  name: string;
  code: number | undefined;
  message: string;
} {
  if (!err || typeof err !== "object") {
    return { name: "", code: undefined, message: String(err) };
  }
  const record = err as Record<string, unknown>;
  return {
    name: typeof record.name === "string" ? record.name : "",
    code: typeof record.code === "number" ? record.code : undefined,
    message:
      typeof record.message === "string"
        ? record.message
        : "Modal sandbox error",
  };
}

/** True when the Sandbox behind a handle no longer exists or has finished. */
function isModalSandboxGone(err: unknown): boolean {
  if (err instanceof ProviderAdapterError) {
    return (
      err.providerId === "modal" &&
      err.status === 404 &&
      err.failureClass === "infra"
    );
  }
  return SANDBOX_GONE_MESSAGE.test(errorFields(err).message);
}

/** `terminate()` on an unknown or finished Sandbox counts as already killed. */
function isModalAlreadyTerminated(err: unknown): boolean {
  const { name, code } = errorFields(err);
  return code === 5 || name === "NotFoundError" || isModalSandboxGone(err);
}

export function classifyModalError(err: unknown): ProviderAdapterError {
  if (isPreviewAbortError(err)) throw err;
  if (err instanceof ProviderAdapterError) {
    return err;
  }
  const { name, code, message } = errorFields(err);
  const fail = (failureClass: FailureClass, status?: number) =>
    new ProviderAdapterError("modal", failureClass, message, status);

  if (EXEC_DEADLINE_MESSAGE.test(message)) return fail("command", 408);
  if (code === 16 || UNAUTHENTICATED_MESSAGE.test(message)) {
    return fail("setup", 401);
  }
  if (IMAGE_BUILD_FAILED_MESSAGE.test(message)) return fail("setup", 422);
  if (SANDBOX_GONE_MESSAGE.test(message)) return fail("infra", 404);
  // A size Modal cannot place fails over to the next fitting Provider.
  if ((code === 3 || code === 8) && SIZE_REJECTION_MESSAGE.test(message)) {
    return fail("infra", code === 3 ? 400 : 429);
  }
  if (code !== undefined) {
    const setupStatus = SETUP_GRPC_STATUSES[code];
    if (setupStatus !== undefined) return fail("setup", setupStatus);
    return fail("infra", INFRA_GRPC_STATUSES[code]);
  }
  const named = NAMED_ERRORS[name];
  if (named) return fail(named[0], named[1]);
  return fail("infra");
}

function closeClientQuietly(client: ModalClientLike): void {
  try {
    client.close?.();
  } catch {
    // Closing the client never affects running Sandboxes.
  }
}

function detachQuietly(sandbox: ModalSandboxLike): void {
  try {
    sandbox.detach?.();
  } catch {
    // Detaching only drops local connections.
  }
}

async function terminateModalSandbox(sandbox: ModalSandboxLike): Promise<void> {
  try {
    await sandbox.terminate();
  } catch (error) {
    if (isModalAlreadyTerminated(error)) return;
    throw classifyModalError(error);
  }
}

async function killModalSandbox(
  client: ModalClientLike,
  sandbox: ModalSandboxLike,
): Promise<void> {
  try {
    await terminateModalSandbox(sandbox);
  } finally {
    detachQuietly(sandbox);
    closeClientQuietly(client);
  }
}

async function buildClient(
  clientFactory: ModalClientFactory,
  resolved: ResolvedModalCredentials,
): Promise<ModalClientLike> {
  try {
    return await clientFactory(resolved);
  } catch (error) {
    throw classifyModalError(error);
  }
}

/** The fixed Sandbox timeout in whole seconds, clamped to Modal's 60 s..24 h bounds. */
function clampModalLifetimeSeconds(lifetimeSeconds: number): number {
  return Math.min(
    MODAL_MAX_TIMEOUT_SECONDS,
    Math.max(MODAL_MIN_TIMEOUT_SECONDS, Math.ceil(lifetimeSeconds)),
  );
}

function sandboxParams(
  size: SizeTableEntry,
  lifetimeSeconds: number,
  tags: Record<string, string>,
): ModalSandboxCreateParamsLike {
  const memoryMiB = Math.round(size.memoryGb * 1024);
  const seconds = clampModalLifetimeSeconds(lifetimeSeconds);
  // Always set both limits: without them a Sandbox may burst 16 cores past its
  // request, and Modal bills max(request, actual).
  return {
    cpu: size.vcpu,
    cpuLimit: size.vcpu,
    memoryMiB,
    memoryLimitMiB: memoryMiB,
    timeoutMs: seconds * 1000,
    tags,
  };
}

/**
 * Creates a Sandbox. On failure the client is closed. The SDK takes no abort
 * signal or create timeout, so `deadlineMs` is enforced here and a Sandbox that
 * arrives late is terminated.
 */
async function createModalSandbox(
  client: ModalClientLike,
  imageRef: string,
  params: ModalSandboxCreateParamsLike,
  opts: {
    deadlineMs?: number;
    signal?: AbortSignal;
    track?: TrackPendingCleanup;
    secrets?: readonly string[];
  },
): Promise<ModalSandboxLike> {
  // Checked before the request is sent: the SDK call carries no signal, so
  // an already-aborted caller must not start a create nobody waits for, and
  // the client it already built must not leak.
  if (opts.signal?.aborted) {
    closeClientQuietly(client);
    throw new ProviderAdapterError(
      "modal",
      "infra",
      "Sandbox boot cancelled on Modal",
      499,
    );
  }

  let timedOut = false;
  // True once sandboxes.create was submitted: only then can a failure have
  // made a Sandbox, and a rejection before it made nothing.
  let createSubmitted = false;
  const pending = (async () => {
    const app = await client.apps.fromName(MODAL_APP_NAME, {
      createIfMissing: true,
    });
    // The app lookup can outlast the caller: a create submitted after the
    // abort or the deadline is a sandbox start nobody waits for, and this
    // path never submitted one, so it stops before the create and the
    // cleanup reports a refusal that settles with nothing found.
    if (opts.signal?.aborted || timedOut) {
      throw new Error("Modal create stopped before it was submitted");
    }
    createSubmitted = true;
    return await client.sandboxes.create(
      app,
      client.images.fromRegistry(imageRef),
      params,
    );
  })();

  let timer: ReturnType<typeof setTimeout> | undefined;
  let sandbox: ModalSandboxLike;
  try {
    // A caller abort races the create the same way the deadline does; the
    // SDK call itself keeps running either way.
    sandbox = await abortable(
      opts.deadlineMs === undefined
        ? pending
        : Promise.race([
            pending,
            new Promise<never>((_, reject) => {
              timer = setTimeout(
                () => {
                  timedOut = true;
                  reject(
                    new ProviderAdapterError(
                      "modal",
                      "infra",
                      `Modal sandbox create exceeded ${opts.deadlineMs}ms`,
                      504,
                    ),
                  );
                },
                Math.max(0, opts.deadlineMs!),
              );
            }),
          ]),
      opts.signal,
      () =>
        new ProviderAdapterError(
          "modal",
          "infra",
          "Sandbox boot cancelled on Modal",
          499,
        ),
    );
  } catch (error) {
    if (timedOut || opts.signal?.aborted) {
      // The create keeps running: a sandbox that lands late is terminated, a
      // caller that tracks pending cleanups is told at once, and the create
      // promise stays pending through the termination for everyone else, so
      // the raced cleanup covers it. The client closes once that settles
      // either way.
      const cleanup = observeLateCreateCleanup({
        pendingCreate: pending,
        // A create that was never submitted made nothing, exactly like a
        // setup refusal, whatever the app lookup or the deadline did to
        // the path before it; only a submitted create can report unclear.
        refused: (lateError) =>
          !createSubmitted ||
          classifyModalError(lateError).failureClass === "setup",
        remove: async (late) => {
          await terminateModalSandbox(late);
          detachQuietly(late);
        },
        describe: (late) => late.sandboxId,
        track: opts.track,
        provider: "modal",
        secrets: opts.secrets,
        onLateSettled: () => {
          closeClientQuietly(client);
        },
      });
      if (!opts.track) await cleanup;
    } else {
      closeClientQuietly(client);
    }
    throw classifyModalError(error);
  } finally {
    clearTimeout(timer);
  }

  if (opts.signal?.aborted) {
    await killModalSandbox(client, sandbox).catch(() => {});
    throw new ProviderAdapterError(
      "modal",
      "infra",
      "Sandbox boot cancelled on Modal",
      499,
    );
  }
  return sandbox;
}

async function drainTextStream(
  stream: AsyncIterable<string>,
  onChunk?: (text: string) => void,
): Promise<string> {
  let collected = "";
  for await (const chunk of stream) {
    if (!chunk) continue;
    collected += chunk;
    onChunk?.(chunk);
  }
  return collected;
}

export interface ModalExecCommandOptions {
  /**
   * Wrap the command in a PID-file process group so caller abort and timeout
   * can kill the whole guest process tree. Disabled for internal probes that
   * manage their own process groups (detached start/poll/kill, tar, rm).
   */
  wrapProcessGroup?: boolean;
}

async function execModalCommand(
  sandbox: ModalSandboxLike,
  command: string,
  opts: SessionExecOptions,
  execOpts?: ModalExecCommandOptions,
): Promise<ExecResult> {
  const wrapProcessGroup = execOpts?.wrapProcessGroup ?? true;
  const startedAt = Date.now();
  // Non-finite or non-positive timeouts must never reach the Modal SDK, which
  // rejects anything that is not a positive multiple of 1000 ms.
  const timeoutSeconds = Number.isFinite(opts.timeoutSeconds)
    ? Math.max(1, Math.ceil(opts.timeoutSeconds))
    : 1;
  const timeoutMs = timeoutSeconds * 1000;
  const workdir = opts.cwd?.trim()
    ? assertSafeSandboxPath(opts.cwd)
    : undefined;
  const timedOut = () =>
    new ProviderAdapterError(
      "modal",
      "command",
      `Modal command timed out after ${timeoutSeconds}s`,
      408,
    );
  const aborted = () =>
    new ProviderAdapterError(
      "modal",
      "command",
      "Modal command was aborted",
      408,
    );
  if (opts.signal?.aborted) throw aborted();

  const pgidFile = wrapProcessGroup
    ? guestPgidFile(globalThis.crypto.randomUUID())
    : null;
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let rejectGuard!: (error: ProviderAdapterError) => void;
  const guard = new Promise<never>((_, reject) => {
    rejectGuard = reject;
  });
  guard.catch(() => {});

  const clearBackstop = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  /**
   * Best-effort guest process-group kill, bounded to ~3 s and never throwing
   * out of cleanup. Reads the PID file written by wrapWithProcessGroup, sends
   * TERM then KILL to the process group, and removes the file.
   */
  const killGuestProcessGroup = (): void => {
    if (!pgidFile) return;
    const killScript = buildProcessGroupKillCommand({ pidFile: pgidFile });
    const killExec = sandbox
      .exec(["sh", "-c", killScript], { timeoutMs: GUEST_KILL_BUDGET_MS })
      .then((proc) =>
        Promise.allSettled([
          drainTextStream(proc.stdout),
          drainTextStream(proc.stderr),
          proc.wait(),
        ]),
      )
      .catch(() => {});
    const bound = new Promise<void>((resolve) => {
      const t = setTimeout(resolve, GUEST_KILL_BUDGET_MS);
      (t as { unref?: () => void }).unref?.();
    });
    void Promise.race([killExec, bound]).catch(() => {});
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
      killGuestProcessGroup();
    };
    opts.signal.addEventListener("abort", onAbort, { once: true });
  }

  const run = async (): Promise<ExecResult> => {
    const effectiveCommand = pgidFile
      ? wrapWithProcessGroup(command, pgidFile, true)
      : command;
    // Images without bash still run, so the Session tool check can report it.
    const proc = await sandbox.exec(
      [
        "sh",
        "-c",
        'if command -v bash >/dev/null 2>&1; then exec bash -c "$1"; else eval "$1"; fi',
        "sh",
        effectiveCommand,
      ],
      { ...(workdir ? { workdir } : {}), timeoutMs },
    );
    if (settled) {
      // Abort or timeout fired while sandbox.exec was still pending. The guest
      // may have started the command, so kill the process group via the PID
      // file and drain the streams to avoid unhandled rejections.
      killGuestProcessGroup();
      void Promise.allSettled([
        drainTextStream(proc.stdout),
        drainTextStream(proc.stderr),
        proc.wait(),
      ]).catch(() => {});
      throw aborted();
    }
    // The SDK's deadline starts here, after any wait for the Sandbox to boot.
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectGuard(timedOut());
      killGuestProcessGroup();
    }, timeoutMs + EXEC_BACKSTOP_GRACE_MS);
    (timer as { unref?: () => void }).unref?.();
    const [stdout, stderr, exitCode] = await Promise.all([
      drainTextStream(proc.stdout, safeOnStdout),
      drainTextStream(proc.stderr, safeOnStderr),
      proc.wait(),
    ]);
    // Modal may kill the process (128 + SIGKILL) before the client deadline.
    if (exitCode === 137 && Date.now() - startedAt >= timeoutMs) {
      throw timedOut();
    }
    return {
      exitCode,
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
    const classified = classifyModalError(error);
    // On SDK deadline timeouts (not already handled by abort/backstop), also
    // terminate any orphaned grandchildren inside the setsid session.
    if (!settled && classified.status === 408) {
      killGuestProcessGroup();
    }
    throw classified;
  } finally {
    settled = true;
    clearBackstop();
    if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
  }
}

function buildModalSessionHandle(
  client: ModalClientLike,
  sandbox: ModalSandboxLike,
  hardDeadlineAt?: number,
): SessionSandboxHandle {
  // User-facing exec wraps the command in a PID-file process group so caller
  // abort and timeout kill the whole guest process tree.
  const execUser = async (
    command: string,
    opts: SessionExecOptions,
  ): Promise<ExecResult> =>
    await execModalCommand(sandbox, command, opts, { wrapProcessGroup: true });

  // Internal probes manage their own process groups (detached start/poll/kill)
  // or are short-lived cleanup commands, so they run without the wrapper.
  const execInternal = async (
    command: string,
    opts: SessionExecOptions,
  ): Promise<ExecResult> =>
    await execModalCommand(sandbox, command, opts, {
      wrapProcessGroup: false,
    });

  const fileTooLarge = (label: "Remote file" | "Archive", maxBytes: number) =>
    new ProviderAdapterError(
      "modal",
      "setup",
      `${label} exceeds ${maxBytes} bytes limit`,
      413,
    );

  return {
    nativeId: sandbox.sandboxId,
    ...(hardDeadlineAt !== undefined ? { hardDeadlineAt } : {}),
    exec: execUser,

    async startDetached(
      command: string,
      opts?: { cwd?: string; cmdId?: string },
    ): Promise<DetachedStartResult> {
      const cmdToken = (opts?.cmdId ?? globalThis.crypto.randomUUID())
        .replace(/[^a-zA-Z0-9_-]/g, "")
        .slice(0, 48);
      const res = await execInternal(
        buildFileBackedDetachedStartScript({
          jobDir: `${GUEST_JOBS_DIR}/${cmdToken}`,
          command,
          cwd: opts?.cwd,
        }),
        { timeoutSeconds: 30 },
      );
      const pid = parseFileBackedDetachedStartPid("modal", res);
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
        `${GUEST_JOBS_DIR}/${cmdToken}`,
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
            "modal",
            "infra",
            res.stderr || "Modal detached poll probe failed",
            502,
          );
        }
        return parseFileBackedDetachedPollOutput("modal", res.stdout, opts);
      } catch (error) {
        if (isModalSandboxGone(error)) return lost;
        throw classifyModalError(error);
      }
    },

    async killDetached(remoteCommandRef: string): Promise<void> {
      const pid = parseDetachedRemotePid(remoteCommandRef);
      if (pid === null) return;

      try {
        await execInternal(buildDetachedPidKillCommand(pid), {
          timeoutSeconds: 15,
        });
      } catch (error) {
        if (isModalSandboxGone(error)) return;
        throw classifyModalError(error);
      }
    },

    async writeFile(path: string, bytes: Uint8Array): Promise<void> {
      const safePath = assertSafeSandboxPath(path);
      try {
        await sandbox.filesystem.writeBytes(bytes, safePath);
      } catch (error) {
        throw classifyModalError(error);
      }
    },

    async readFile(path: string, maxBytes: number): Promise<Uint8Array> {
      const safePath = assertSafeSandboxPath(path);
      try {
        const sizeRes = await execInternal(
          buildRemoteRegularFileSizeProbeCommand(shellQuote(safePath)),
          { timeoutSeconds: 15 },
        );
        assertRemoteRegularFileProbeWithinLimit(sizeRes, maxBytes, "modal");
        const bytes = await sandbox.filesystem.readBytes(safePath);
        if (bytes.byteLength > maxBytes) {
          throw fileTooLarge("Remote file", maxBytes);
        }
        return bytes;
      } catch (error) {
        throw classifyModalError(error);
      }
    },

    async uploadArchive(dir: string, tarGzBytes: Uint8Array): Promise<void> {
      await uploadGuestArchive({
        providerId: "modal",
        dir,
        tarGzBytes,
        writeBytes: async (path, bytes) => {
          try {
            await sandbox.filesystem.writeBytes(bytes, path);
          } catch (error) {
            throw classifyModalError(error);
          }
        },
        exec: execInternal,
        timeoutSeconds: 60,
      });
    },

    async downloadArchive(dir: string, maxBytes: number): Promise<Uint8Array> {
      return await downloadGuestArchive({
        providerId: "modal",
        dir,
        maxBytes,
        exec: execInternal,
        readBytes: async (path) => {
          try {
            return await sandbox.filesystem.readBytes(path);
          } catch (error) {
            throw classifyModalError(error);
          }
        },
        timeoutSeconds: 60,
      });
    },

    async renewTtl(): Promise<{ providerRenewed: boolean; note?: string }> {
      return {
        providerRenewed: false,
        note: "Modal sandbox timeout is fixed at creation (capped at maxTtlSeconds, up to 24h); Kubik's Session TTL reaper enforces active TTL.",
      };
    },

    async getPreviewUrl(
      port: number,
      opts?: AdapterPreviewUrlOptions,
    ): Promise<PreviewUrl> {
      throwIfPreviewAborted(opts?.signal);
      const validPort = assertPreviewPort("modal", port);
      if (opts?.access === "public") {
        throw previewUnsupportedError(
          "modal",
          'Modal does not support dynamic public preview URLs; request access "signed" or "auto"',
        );
      }
      try {
        // The SDK call carries no signal, so the caller's abort races it
        // here; a connect token that lands after the abort is never
        // returned and expires on its own.
        const creds = await racePreviewAbort(
          sandbox.createConnectToken({ port: validPort }),
          opts?.signal,
        );
        throwIfPreviewAborted(opts?.signal);
        const url = new URL(assertHttpsPreviewUrl("modal", creds.url));
        url.searchParams.set("_modal_connect_token", creds.token);
        return {
          url: url.toString(),
          access: "signed",
          port: validPort,
          expiresAt: null,
        };
      } catch (error) {
        throw classifyModalError(error);
      }
    },

    async kill(): Promise<void> {
      await killModalSandbox(client, sandbox);
    },

    async dispose(): Promise<void> {
      detachQuietly(sandbox);
      closeClientQuietly(client);
    },
  };
}

export function createModalAdapter(
  clientFactory: ModalClientFactory = defaultModalClientFactory,
  env: ProviderEnv = getDefaultProcessEnv(),
): SandboxProviderAdapter {
  return {
    descriptor: MODAL_DESCRIPTOR,

    configured(creds?: ProviderCredentials): boolean {
      return resolveModalCredentials(creds, env) !== null;
    },

    async create(
      spec: SandboxCreateSpec,
      creds?: ProviderCredentials,
    ): Promise<SandboxHandle> {
      const resolved = requireModalCredentials(creds, env);
      const client = await buildClient(clientFactory, resolved);
      const sandbox = await createModalSandbox(
        client,
        MODAL_DEFAULT_IMAGES[spec.runtime ?? "bash"],
        sandboxParams(
          spec.size ?? MODAL_DESCRIPTOR.sizeTable.default,
          Math.ceil(spec.timeoutSeconds) + RUN_TIMEOUT_MARGIN_SECONDS,
          {
            "kubik-run": spec.runId,
            "kubik-attempt": String(spec.attemptNumber),
          },
        ),
        {
          deadlineMs: spec.createTimeoutMs,
          signal: spec.signal,
          track: spec.trackPendingCleanup,
          secrets: [resolved.tokenId, resolved.tokenSecret],
        },
      );

      return {
        nativeId: sandbox.sandboxId,

        async exec(command: string, opts: ExecOptions): Promise<ExecResult> {
          return await execModalCommand(sandbox, command, opts);
        },

        async kill(): Promise<void> {
          await killModalSandbox(client, sandbox);
        },
      };
    },

    async killByRef(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<void> {
      const resolved = requireModalCredentials(creds, env);
      const client = await buildClient(clientFactory, resolved);
      let sandbox: ModalSandboxLike | undefined;
      try {
        sandbox = await client.sandboxes.fromId(sandboxRef);
        await sandbox.terminate();
      } catch (error) {
        if (isModalAlreadyTerminated(error)) return;
        throw classifyModalError(error);
      } finally {
        if (sandbox) detachQuietly(sandbox);
        closeClientQuietly(client);
      }
    },

    async createSessionSandbox(
      spec: SessionCreateSpec,
      creds?: ProviderCredentials,
    ): Promise<SessionSandboxHandle> {
      const resolved = requireModalCredentials(creds, env);
      const client = await buildClient(clientFactory, resolved);
      // Fixed for the Sandbox's life. No idle timeout: a detached command
      // does not count as activity. The deadline clock starts when the create
      // request leaves, so the pre-request clock bounds it from below.
      const params = sandboxParams(
        spec.size ?? MODAL_DESCRIPTOR.sizeTable.default,
        spec.maxTtlSeconds,
        {
          "kubik-session": spec.sessionId,
          "kubik-attempt": String(spec.attemptNumber),
        },
      );
      const createStartedAt = Date.now();
      const sandbox = await createModalSandbox(
        client,
        spec.image ?? MODAL_DEFAULT_IMAGES.bash,
        params,
        {
          deadlineMs:
            spec.createTimeoutMs ??
            (spec.image ? IMAGE_SESSION_CREATE_DEADLINE_MS : undefined),
          signal: spec.signal,
          track: spec.trackPendingCleanup,
          secrets: [resolved.tokenId, resolved.tokenSecret],
        },
      );
      // Read from the same clamped timeout the Sandbox was created with, so
      // the handle's deadline cannot drift from what Modal will enforce.
      return buildModalSessionHandle(
        client,
        sandbox,
        createStartedAt + params.timeoutMs,
      );
    },

    async connectSessionSandbox(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<SessionSandboxHandle> {
      const resolved = requireModalCredentials(creds, env);
      const client = await buildClient(clientFactory, resolved);
      try {
        const sandbox = await client.sandboxes.fromId(sandboxRef);
        return buildModalSessionHandle(client, sandbox);
      } catch (error) {
        closeClientQuietly(client);
        throw classifyModalError(error);
      }
    },
  };
}
