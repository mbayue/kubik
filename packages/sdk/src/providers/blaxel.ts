import {
  assertHttpsPreviewUrl,
  assertPreviewPort,
  assertRemoteRegularFileProbeWithinLimit,
  buildRemoteRegularFileSizeProbeCommand,
  isPreviewAbortError,
  previewUnsupportedError,
  ProviderAdapterError,
  reclassifySizeRejection,
  resolveSessionPreviewTtlSeconds,
  throwIfPreviewAborted,
  type DetachedPollOptions,
  type DetachedPollResult,
  type ExecOptions,
  type ExecResult,
  type ProviderCredentials,
  type ProviderDescriptor,
  type SandboxHandle,
  type SandboxProviderAdapter,
  type SessionExecOptions,
  type SessionSandboxHandle,
  type TrackPendingCleanup,
} from "./adapter.js";
import { assertSafeSandboxPath, shellQuote } from "./archive.js";
import { PROVIDER_CATALOG } from "./catalog.js";
import { getDefaultProcessEnv, type ProviderEnv } from "./env.js";
import {
  observeCleanupReport,
  reconcileFailedCreate,
  type LateCreate,
  type ReconcileReport,
  followUpFinalReport,
  type MissedDelete,
} from "./failedCreateReconciliation.js";
import {
  buildBoundedLogSlicePollCommand,
  buildDetachedLogCleanupCommand,
  detachedLogDirForToken,
  downloadGuestArchive,
  parseBoundedLogSliceOutput,
  sanitizeDetachedLogToken,
  uploadGuestArchive,
  wrapDetachedCommandWithLogFiles,
} from "./guestExec.js";
import {
  BLAXEL_CREATE_GATEWAY_POLL_BUDGET_MS,
  BlaxelApiError,
  blaxelSleep,
  createBlaxelControlClient,
  createBlaxelSandboxClient,
  resolveBlaxelSandboxBaseUrl,
  type BlaxelControlClient,
  type BlaxelExecRequest,
  type BlaxelFetch,
  type BlaxelPreview,
  type BlaxelProcessResponse,
  type BlaxelSandboxClient,
  type BlaxelSandboxRecord,
} from "./blaxelRest.js";
import { decodeUtf8BoundarySafe } from "./utf8.js";
import { composeAbortSignal } from "./restClient.js";

export const BLAXEL_DESCRIPTOR: ProviderDescriptor = PROVIDER_CATALOG.find(
  (p) => p.id === "blaxel",
)!;

export function computeBlaxelMemoryGb(vcpu: number, memoryGb: number): number {
  return Math.max(memoryGb, vcpu * 2);
}

export {
  BLAXEL_CONTROL_ORIGIN,
  BLAXEL_API_VERSION,
  BLAXEL_USER_AGENT,
  type BlaxelFetch,
  type BlaxelProcessResponse,
  type BlaxelSandboxRecord,
} from "./blaxelRest.js";

const DEFAULT_IMAGE = "blaxel/base-image:latest";
const DEFAULT_REGION = "us-pdx-1";
/** Lifetime of a Run sandbox: Blaxel deletes it this long after creation. */
const RUN_TTL = "5m";
/** Shortest max-age TTL Blaxel accepts. */
const MIN_TTL_SECONDS = 300;
/** Longest max-age TTL Kubik asks for. */
const MAX_TTL_SECONDS = 86_400;
/** Label that marks a sandbox as created by one Attempt of Kubik. */
const CREATE_LABEL = "kubik-create";
/** Statuses of a sandbox record that is over, or never coming up. */
const DEAD_SANDBOX_STATUSES: readonly string[] = [
  "FAILED",
  "TERMINATED",
  "DELETING",
];
const DEPLOYED_SANDBOX_STATUS = "DEPLOYED";
/** Slower polling of the record after the edge cut a create, as the vendor SDK does. */
const GATEWAY_POLL_BASE_DELAY_MS = 1_000;
const GATEWAY_POLL_MAX_DELAY_MS = 5_000;
/**
 * Lookups for a sandbox a failed create may have left behind, and the waits
 * between them. The record can lag a moment behind a create the control
 * plane accepted just before the connection dropped.
 */
const RECONCILE_ATTEMPTS = 4;
const RECONCILE_DELAYS_MS: readonly number[] = [500, 1_500, 4_000];
/** Slack for a command to report its result after its own timeout. */
const EXEC_GRACE_SECONDS = 15;
/**
 * Bound on the best-effort stop of a command whose request ended early.
 * 2 kill samples on 2026-12-31, docs/research/provider-request-timings.md,
 * slowest 459 ms: too few for evidence, only the slowest seen.
 */
const PROCESS_STOP_BUDGET_MS = 3_000;
const PROBE_EXEC_TIMEOUT_SECONDS = 15;
const ARCHIVE_EXEC_TIMEOUT_SECONDS = 60;
const TEMP_CLEANUP_TIMEOUT_SECONDS = 15;

const encoder = new TextEncoder();

export interface BlaxelAdapterOptions {
  /** Delay between retries and reconciliation lookups, so tests avoid real timers. */
  sleep?: (ms: number) => Promise<void>;
}

export function classifyBlaxelError(err: unknown): ProviderAdapterError {
  if (err instanceof ProviderAdapterError) {
    return err;
  }

  const status = extractStatus(err);
  const message = extractMessage(err);

  if (status === 422 && /timed?\s*out/i.test(message)) {
    return new ProviderAdapterError("blaxel", "infra", message, 422);
  }

  if (/timed?\s*out/i.test(message)) {
    return new ProviderAdapterError("blaxel", "infra", message, status ?? 408);
  }

  if (
    status === 402 ||
    status === 429 ||
    (status !== undefined && status >= 500)
  ) {
    return new ProviderAdapterError("blaxel", "infra", message, status);
  }

  if (
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 422
  ) {
    return new ProviderAdapterError("blaxel", "setup", message, status);
  }

  return new ProviderAdapterError("blaxel", "infra", message, status);
}

function extractStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const record = err as Record<string, unknown>;
  if (typeof record.status === "number") return record.status;
  if (typeof record.statusCode === "number") return record.statusCode;
  if (typeof record.status_code === "number") return record.status_code;
  if (typeof record.code === "number") return record.code;
  if (record.response && typeof record.response === "object") {
    const resp = record.response as Record<string, unknown>;
    if (typeof resp.status === "number") return resp.status;
  }
  const message =
    typeof record.message === "string"
      ? record.message
      : typeof record.error === "string"
        ? record.error
        : "";
  const match = /\b(?:HTTP|status(?:\s+code)?|failed with)\s+(\d{3})\b/i.exec(
    message,
  );
  return match ? Number(match[1]) : undefined;
}

function extractMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (err && typeof err === "object") {
    const record = err as Record<string, unknown>;
    if (typeof record.message === "string" && record.message) {
      return record.message;
    }
    if (typeof record.error === "string" && record.error) {
      return record.error;
    }
    if (typeof record.reason === "string" && record.reason) {
      return record.reason;
    }
    try {
      return JSON.stringify(record);
    } catch {
      return "Blaxel sandbox error";
    }
  }
  return String(err);
}

interface ResolvedBlaxelCredentials {
  apiKey: string;
  workspace: string;
  /**
   * Deployment region tag, read from `BL_REGION` on the server credential
   * path only: a caller's own credentials never carry a deployment setting.
   */
  region?: string;
}

function resolveBlaxelCredentials(
  creds: ProviderCredentials | undefined,
  env: ProviderEnv,
): ResolvedBlaxelCredentials | null {
  const byokKey = creds?.blaxelApiKey?.trim();
  const byokWorkspace = creds?.blaxelWorkspace?.trim();

  // Any caller field means the caller supplied this Provider's set, which is
  // then used whole and never completed from the environment, matching
  // `isByokProviderConfigured`. A half set is unconfigured, not env-backed.
  if (byokKey || byokWorkspace) {
    if (!byokKey || !byokWorkspace) {
      return null;
    }
    return { apiKey: byokKey, workspace: byokWorkspace };
  }
  if (creds?.byokOnly) {
    return null;
  }

  const envKey = env.BL_API_KEY?.trim();
  const envWorkspace = env.BL_WORKSPACE?.trim();
  if (envKey && envWorkspace) {
    return {
      apiKey: envKey,
      workspace: envWorkspace,
      region: env.BL_REGION?.trim() || undefined,
    };
  }
  return null;
}

function requireBlaxelCredentials(
  creds: ProviderCredentials | undefined,
  env: ProviderEnv,
): ResolvedBlaxelCredentials {
  const resolved = resolveBlaxelCredentials(creds, env);
  if (!resolved) {
    throw new ProviderAdapterError(
      "blaxel",
      "setup",
      "BL_API_KEY and BL_WORKSPACE are required",
      401,
    );
  }
  return resolved;
}

function buildSandboxName(runId: string, attemptNumber: number): string {
  const cleanRun = runId
    .slice(-8)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "x");
  const suffix = globalThis.crypto
    .randomUUID()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 8);
  return `kubik-${cleanRun}-${attemptNumber}-${suffix}`.slice(0, 48);
}

function randomHex(bytes: number): string {
  return globalThis.crypto
    .randomUUID()
    .replace(/[^a-f0-9]/g, "")
    .slice(0, bytes);
}

function sandboxName(record: BlaxelSandboxRecord, fallback: string): string {
  return record.metadata?.name?.trim() || fallback;
}

function isStatus(error: unknown, status: number): boolean {
  return error instanceof ProviderAdapterError && error.status === status;
}

/**
 * A create the control plane refused with a 4xx, other than a timeout,
 * created nothing, so there is no sandbox to look for.
 */
function createRefused(error: unknown): boolean {
  return (
    error instanceof ProviderAdapterError &&
    error.status !== undefined &&
    error.status >= 400 &&
    error.status < 500 &&
    error.status !== 408
  );
}

function cancelledCreate(): ProviderAdapterError {
  return new ProviderAdapterError(
    "blaxel",
    "infra",
    "Sandbox boot cancelled on Blaxel",
    499,
  );
}

function createTimeoutError(ms: number): ProviderAdapterError {
  return new ProviderAdapterError(
    "blaxel",
    "infra",
    `Blaxel sandbox create exceeded ${ms}ms`,
    504,
  );
}

/**
 * Reads the record of a create the edge cut with a 504. The control plane
 * keeps deploying for up to 300 seconds, so the record is read until it is
 * deployed, fails, or the wait runs out.
 */
async function pollAfterGatewayTimeout(
  control: BlaxelControlClient,
  name: string,
  cut: ProviderAdapterError,
  sleep: (ms: number) => Promise<void>,
  interrupted: () => boolean,
): Promise<BlaxelSandboxRecord> {
  const deadline = Date.now() + BLAXEL_CREATE_GATEWAY_POLL_BUDGET_MS;
  let delay = GATEWAY_POLL_BASE_DELAY_MS;
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw cut;
    await sleep(Math.min(delay, remaining));
    delay = Math.min(delay * 2, GATEWAY_POLL_MAX_DELAY_MS);
    if (interrupted()) throw cancelledCreate();
    let current: BlaxelSandboxRecord;
    try {
      current = await control.getSandbox(name);
    } catch (error) {
      // The record can lag behind the create the control plane accepted.
      if (isStatus(error, 404)) continue;
      throw error;
    }
    if (current.status === DEPLOYED_SANDBOX_STATUS) return current;
    if (DEAD_SANDBOX_STATUSES.includes(current.status ?? "")) {
      throw new ProviderAdapterError(
        "blaxel",
        "infra",
        `Sandbox ${name} is ${current.status} after the create timed out at the edge (504)`,
        500,
      );
    }
  }
}

interface ProvisionSpec {
  signal?: AbortSignal;
  createTimeoutMs?: number;
  trackPendingCleanup?: TrackPendingCleanup;
}

/**
 * Creates a sandbox and recovers one that a failed create may have left
 * behind. The request is sent without the caller's signal on purpose: when
 * the caller gives up first, the request still reports what became of the
 * sandbox, and a sandbox that was created is deleted and tracked.
 */
async function provisionSandbox(
  control: BlaxelControlClient,
  body: Record<string, unknown>,
  spec: ProvisionSpec,
  secrets: readonly string[],
  sleep: (ms: number) => Promise<void>,
): Promise<BlaxelSandboxRecord> {
  const name = String((body.metadata as { name: string }).name);
  const nonce = String(
    (body.metadata as { labels: Record<string, string> }).labels[CREATE_LABEL],
  );
  const signal = spec.signal;
  if (signal?.aborted) throw cancelledCreate();

  const retry = { attempts: RECONCILE_ATTEMPTS, delaysMs: RECONCILE_DELAYS_MS };
  let lateRecord: BlaxelSandboxRecord | undefined;
  let lateDelete: Promise<void> | undefined;
  const remove = (record: BlaxelSandboxRecord): Promise<void> => {
    if (record === lateRecord) {
      lateDelete ??= control.deleteSandbox(sandboxName(record, name));
      return lateDelete;
    }
    return control.deleteSandbox(sandboxName(record, name));
  };
  const pending = (async (): Promise<BlaxelSandboxRecord> => {
    try {
      return await control.createSandbox(body, { wait: sleep });
    } catch (error) {
      // The edge gave up on the connection while the creation keeps running.
      const cut =
        isStatus(error, 504) ||
        (error instanceof BlaxelApiError && error.kind === "timeout");
      if (!cut) throw error;
      return await pollAfterGatewayTimeout(
        control,
        name,
        classifyBlaxelError(error),
        sleep,
        () => signal?.aborted === true,
      );
    }
  })();

  const reconcile = (lateCreate?: Promise<LateCreate<BlaxelSandboxRecord>>) => {
    const cleanup = reconcileFailedCreate<BlaxelSandboxRecord>({
      lookup: (lookupSignal) => control.listSandboxes(nonce, lookupSignal),
      // Only a sandbox that carries this Attempt's own marker is deleted.
      owns: (record) =>
        record.metadata?.labels?.[CREATE_LABEL] === nonce &&
        typeof record.metadata?.name === "string" &&
        record.metadata.name !== "",
      remove,
      describe: (record) => sandboxName(record, name),
      lateCreate,
      retry,
      wait: sleep,
    });
    // The delete a follow-up could not finish, read only after the
    // follow-up resolved, so the sandbox reference is never lost to it.
    let missedDelete: MissedDelete | undefined;
    const followUp: Promise<"settled" | "unconfirmed"> | undefined = lateCreate
      ? cleanup.then(async (report) => {
          if (report.status === "settled") return "settled";
          if (lateDelete) {
            try {
              await lateDelete;
              return "settled";
            } catch (error) {
              missedDelete = {
                target:
                  lateRecord === undefined
                    ? undefined
                    : sandboxName(lateRecord, name),
                error,
              };
              return "unconfirmed";
            }
          }
          try {
            const record = await pending;
            lateRecord = record;
            await remove(record);
            return "settled";
          } catch (error) {
            // A create failure names nothing; only a failed delete leaves a
            // reference a retry can target.
            if (lateRecord !== undefined) {
              missedDelete = { target: sandboxName(lateRecord, name), error };
            }
            return "unconfirmed";
          }
        })
      : undefined;
    observeCleanupReport(cleanup, spec.trackPendingCleanup, secrets, {
      provider: "blaxel",
      target: name,
      ...(followUp ? { followUp } : {}),
      ...(followUp
        ? {
            finalReport: followUpFinalReport(
              cleanup,
              followUp,
              () => missedDelete,
            ),
          }
        : {}),
    });
    void followUp?.catch(() => {});
    return cleanup;
  };

  let interruption: ProviderAdapterError | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const detach = () => {
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  };

  try {
    const record = await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        const interrupt = (error: ProviderAdapterError) => {
          interruption = error;
          detach();
          const lateCreate = pending.then(
            (created): LateCreate<BlaxelSandboxRecord> => {
              lateRecord = created;
              return { kind: "owned", resource: created };
            },
            (failure: unknown): LateCreate<BlaxelSandboxRecord> => {
              // A refused create made nothing, so one lookup settles it.
              if (createRefused(failure)) retry.attempts = 1;
              return { kind: "failed" };
            },
          );
          // Registered before returning control to the caller.
          void reconcile(lateCreate);
          reject(error);
        };
        onAbort = () => interrupt(cancelledCreate());
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        if (spec.createTimeoutMs !== undefined) {
          timer = setTimeout(
            () => interrupt(createTimeoutError(spec.createTimeoutMs!)),
            Math.max(0, spec.createTimeoutMs),
          );
          // On Node a pending timer keeps the process alive until it fires,
          // so a create deadline nobody waits for must not hold the event
          // loop open. Runtimes whose timer has no `unref` are left alone.
          (timer as { unref?: () => void }).unref?.();
        }
      }),
    ]);
    if (interruption) throw interruption;
    return record;
  } catch (error) {
    detach();
    // An interrupted create already registered its recovery above. A
    // refused create made nothing. Any other failure may have made a
    // sandbox, which the lookup finds by this Attempt's marker. A caller
    // that tracks pending cleanups gets that lookup in the background and
    // fails right away; nobody else would observe it later.
    if (!interruption && !createRefused(error)) {
      const cleanup = reconcile();
      if (!spec.trackPendingCleanup) await cleanup;
    }
    throw error;
  } finally {
    detach();
  }
}

/**
 * Deletes a sandbox this adapter created whose data-plane URL was refused,
 * so it does not keep running until its TTL. The deletion is reported to a
 * caller that tracks pending cleanups and awaited otherwise, so it is never
 * left unobserved, and its own failure never replaces the refusal it follows.
 */
async function deleteRefusedSandbox(
  control: BlaxelControlClient,
  nativeId: string,
  spec: ProvisionSpec,
  secrets: readonly string[],
): Promise<void> {
  const deletion: Promise<ReconcileReport> = control
    .deleteSandbox(nativeId)
    .then(
      (): ReconcileReport => ({
        status: "settled",
        found: 1,
        deleted: 1,
        foreign: 0,
        lookupAttempts: 0,
        failures: [],
      }),
      (error: unknown): ReconcileReport => ({
        status: "incomplete",
        reason: "failed",
        found: 1,
        deleted: 0,
        foreign: 0,
        lookupAttempts: 0,
        failures: [{ phase: "delete", error }],
      }),
    );
  observeCleanupReport(deletion, spec.trackPendingCleanup, secrets, {
    provider: "blaxel",
    target: nativeId,
  });
  if (!spec.trackPendingCleanup) await deletion;
}

/**
 * Runs a command to its result. The command runs under its own process
 * name, so a request that ends early can still stop it.
 */
async function execForeground(
  sb: BlaxelSandboxClient,
  request: BlaxelExecRequest,
  opts: {
    timeoutSeconds: number;
    onStdout?: (chunk: string) => void;
    onStderr?: (chunk: string) => void;
    signal?: AbortSignal;
  },
): Promise<ExecResult> {
  const startedAt = Date.now();
  const timeoutSeconds = Math.max(1, opts.timeoutSeconds);
  const name = request.name ?? `kubik-exec-${randomHex(8)}`;
  let result: BlaxelProcessResponse;
  try {
    result = await sb.exec(
      { ...request, name, timeout: timeoutSeconds, waitForCompletion: true },
      {
        signal: opts.signal,
        ...(opts.onStdout ? { onStdout: opts.onStdout } : {}),
        ...(opts.onStderr ? { onStderr: opts.onStderr } : {}),
        timeoutMs: (timeoutSeconds + EXEC_GRACE_SECONDS) * 1000,
      },
    );
    if (result.status === "running") {
      result = await sb.waitProcess(result.pid ?? result.name ?? name, {
        maxWaitMs: (timeoutSeconds + EXEC_GRACE_SECONDS) * 1000,
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
    }
  } catch (error) {
    await stopProcess(sb, name, error, opts.signal);
    throw mapExecError(error);
  }

  if (result.status === "killed" || result.status === "stopped") {
    throw new ProviderAdapterError(
      "blaxel",
      "command",
      `Blaxel process ${result.status} before completion`,
      408,
    );
  }

  return {
    exitCode: result.exitCode ?? 0,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    durationMs: Math.max(1, Date.now() - startedAt),
  };
}

/** A command failure is the caller's when it ran out of time, not the platform's. */
function mapExecError(error: unknown): ProviderAdapterError {
  const classified = classifyBlaxelError(error);
  const localTimeout =
    error instanceof BlaxelApiError && error.kind === "timeout";
  if (
    classified.status === 408 ||
    localTimeout ||
    (classified.status === 422 && /timed?\s*out/i.test(classified.message))
  ) {
    return new ProviderAdapterError(
      "blaxel",
      "command",
      classified.message,
      localTimeout ? 408 : classified.status,
    );
  }
  return classified;
}

/**
 * Stops a command whose request ended before its result arrived, so it
 * cannot outlive its budget. Bounded and best effort: a sandbox that is
 * already gone must not mask the original error.
 */
async function stopProcess(
  sb: BlaxelSandboxClient,
  name: string,
  error: unknown,
  signal?: AbortSignal,
): Promise<void> {
  const mayRun =
    signal?.aborted === true ||
    (error instanceof BlaxelApiError &&
      (error.kind === "timeout" ||
        error.kind === "network" ||
        error.kind === "stream" ||
        error.status === 408));
  if (!mayRun) return;
  const budget = composeAbortSignal(PROCESS_STOP_BUDGET_MS);
  try {
    await sb.killProcess(name, budget.signal);
  } catch {
    // Best effort: the original error is reported.
  } finally {
    budget.dispose();
  }
}

/** Builds the Session handle of one sandbox. */
function buildBlaxelSessionHandle(
  sb: BlaxelSandboxClient,
  control: BlaxelControlClient,
  nativeId: string,
): SessionSandboxHandle {
  const exec = (command: string, opts: SessionExecOptions) =>
    execForeground(
      sb,
      {
        command,
        ...(opts.cwd?.trim()
          ? { workingDir: assertSafeSandboxPath(opts.cwd) }
          : {}),
      },
      opts,
    );

  const detachedRef = (remoteCommandRef: string) => {
    const sep = remoteCommandRef.indexOf("::");
    return {
      processRef: sep > 0 ? remoteCommandRef.slice(0, sep) : remoteCommandRef,
      logToken: sep > 0 ? remoteCommandRef.slice(sep + 2) : "",
    };
  };

  return {
    nativeId,

    exec,

    async startDetached(command, opts) {
      const token = (opts?.cmdId ?? globalThis.crypto.randomUUID())
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, "")
        .slice(0, 24);
      const procName = `kubik-${token}-${randomHex(8)}`;
      const logToken = sanitizeDetachedLogToken(
        opts?.cmdId ? `${opts.cmdId}-${randomHex(8)}` : undefined,
      );
      const wrappedCommand = wrapDetachedCommandWithLogFiles(
        command,
        detachedLogDirForToken(logToken),
      );
      try {
        const res = await sb.exec({
          name: procName,
          command: wrappedCommand,
          ...(opts?.cwd?.trim()
            ? { workingDir: assertSafeSandboxPath(opts.cwd) }
            : {}),
          keepAlive: true,
          timeout: 0,
          waitForCompletion: false,
        });
        const ref = res.name?.trim() || res.pid?.trim() || procName;
        const parsedPid = res.pid ? Number.parseInt(res.pid, 10) : NaN;
        return {
          remoteCommandRef: `${ref}::${logToken}`,
          ...(Number.isSafeInteger(parsedPid) && parsedPid > 0
            ? { pid: parsedPid }
            : {}),
        };
      } catch (error) {
        await stopProcess(sb, procName, error);
        throw classifyBlaxelError(error);
      }
    },

    async pollDetached(remoteCommandRef, opts) {
      const { processRef, logToken } = detachedRef(remoteCommandRef);
      try {
        if (logToken) {
          const logDir = detachedLogDirForToken(logToken);
          // Query status before slicing logs so an exit observed here
          // guarantees the log file already holds all final bytes.
          const proc = await sb.getProcess(processRef);
          const sliceRes = await exec(
            buildBoundedLogSlicePollCommand(
              logDir,
              opts.stdoutOffset,
              opts.stderrOffset,
              opts.maxBytes,
            ),
            { timeoutSeconds: PROBE_EXEC_TIMEOUT_SECONDS },
          );
          if (sliceRes.exitCode !== 0) {
            throw new ProviderAdapterError(
              "blaxel",
              "infra",
              "Failed to read detached command logs",
              502,
            );
          }
          const procEnded =
            proc.status !== undefined && proc.status !== "running";
          let parsed: ReturnType<typeof parseBoundedLogSliceOutput>;
          try {
            parsed = parseBoundedLogSliceOutput(sliceRes.stdout, {
              stdoutOffset: opts.stdoutOffset,
              stderrOffset: opts.stderrOffset,
              cmdExited: procEnded,
            });
          } catch (parseErr) {
            throw new ProviderAdapterError(
              "blaxel",
              "infra",
              parseErr instanceof Error
                ? parseErr.message
                : "Failed to parse detached command logs",
              502,
            );
          }
          if (!parsed.fullyDrained) {
            return {
              status: "running",
              stdoutChunk: parsed.stdoutChunk,
              stderrChunk: parsed.stderrChunk,
              nextStdoutOffset: parsed.nextStdoutOffset,
              nextStderrOffset: parsed.nextStderrOffset,
            };
          }
          await exec(buildDetachedLogCleanupCommand(logDir), {
            timeoutSeconds: TEMP_CLEANUP_TIMEOUT_SECONDS,
          }).catch(() => {});
          return {
            status: "exited",
            exitCode: exitCodeOf(proc),
            stdoutChunk: parsed.stdoutChunk,
            stderrChunk: parsed.stderrChunk,
            nextStdoutOffset: parsed.nextStdoutOffset,
            nextStderrOffset: parsed.nextStderrOffset,
          };
        }

        // A reference from before log files were kept: the output Blaxel
        // retained for the process is sliced per stream instead.
        const [proc, logs] = await Promise.all([
          sb.getProcess(processRef),
          sb.getProcessLogs(processRef),
        ]);
        return sliceDetachedOutput(
          proc,
          encoder.encode(logs.stdout),
          encoder.encode(logs.stderr),
          opts,
        );
      } catch (error) {
        const classified = classifyBlaxelError(error);
        if (classified.status === 404) {
          return lostPoll(opts);
        }
        throw classified;
      }
    },

    async killDetached(remoteCommandRef) {
      const { processRef, logToken } = detachedRef(remoteCommandRef);
      const cleanupLogs = async () => {
        if (!logToken) return;
        await exec(
          buildDetachedLogCleanupCommand(detachedLogDirForToken(logToken)),
          { timeoutSeconds: TEMP_CLEANUP_TIMEOUT_SECONDS },
        ).catch(() => {});
      };
      try {
        await sb.killProcess(processRef);
      } catch (error) {
        const classified = classifyBlaxelError(error);
        if (classified.status !== 404) {
          throw classified;
        }
      } finally {
        await cleanupLogs();
      }
    },

    async writeFile(path, bytes) {
      try {
        await sb.writeFile(assertSafeSandboxPath(path), bytes);
      } catch (error) {
        throw classifyBlaxelError(error);
      }
    },

    async readFile(path, maxBytes) {
      const safePath = assertSafeSandboxPath(path);
      try {
        const sizeRes = await exec(
          buildRemoteRegularFileSizeProbeCommand(shellQuote(safePath)),
          { timeoutSeconds: PROBE_EXEC_TIMEOUT_SECONDS },
        );
        assertRemoteRegularFileProbeWithinLimit(sizeRes, maxBytes, "blaxel");
        const bytes = await sb.readFile(safePath, { maxBytes });
        if (bytes.byteLength > maxBytes) {
          throw new ProviderAdapterError(
            "blaxel",
            "setup",
            `Remote file exceeds ${maxBytes} bytes limit`,
            413,
          );
        }
        return bytes;
      } catch (error) {
        throw classifyBlaxelError(error);
      }
    },

    uploadArchive(dir, tarGzBytes) {
      return uploadGuestArchive({
        providerId: "blaxel",
        dir,
        tarGzBytes,
        writeBytes: (path, bytes) => sb.writeFile(path, bytes),
        exec,
        timeoutSeconds: ARCHIVE_EXEC_TIMEOUT_SECONDS,
      }).catch((error: unknown) => {
        throw classifyBlaxelError(error);
      });
    },

    async downloadArchive(dir, maxBytes) {
      try {
        return await downloadGuestArchive({
          providerId: "blaxel",
          dir,
          maxBytes,
          exec,
          readBytes: (path, _probedBytes, limit) =>
            sb.readFile(path, { maxBytes: limit }),
          timeoutSeconds: ARCHIVE_EXEC_TIMEOUT_SECONDS,
        });
      } catch (error) {
        throw classifyBlaxelError(error);
      }
    },

    async renewTtl(ttlSeconds, sessionCreatedAtMs) {
      const elapsedSec = sessionCreatedAtMs
        ? Math.max(0, Math.ceil((Date.now() - sessionCreatedAtMs) / 1000))
        : 0;
      const rawTotalSeconds = Math.max(
        MIN_TTL_SECONDS,
        elapsedSec + Math.round(ttlSeconds),
      );
      const totalSeconds = sessionCreatedAtMs
        ? Math.min(MAX_TTL_SECONDS, rawTotalSeconds)
        : rawTotalSeconds;
      const ttlSpec = `${totalSeconds}s`;
      try {
        // The TTL is a field of the sandbox record, which is written back whole.
        const record = await control.getSandbox(nativeId);
        await control.updateSandbox(nativeId, {
          ...record,
          spec: {
            ...record.spec,
            runtime: { ...record.spec?.runtime, ttl: ttlSpec },
          },
        });
        return {
          providerRenewed: true,
          note: `Blaxel max-age TTL updated to ${ttlSpec}`,
        };
      } catch (error) {
        throw classifyBlaxelError(error);
      }
    },

    async getPreviewUrl(port, opts) {
      const validPort = assertPreviewPort("blaxel", port);
      const access = opts?.access ?? "auto";
      try {
        // Fails a Session with too little time left before any request.
        resolveSessionPreviewTtlSeconds("blaxel", opts);
        const wantPublic = access === "public";
        throwIfPreviewAborted(opts?.signal);
        const previewName = wantPublic
          ? `kubik-pub-${validPort}`
          : `kubik-p-${validPort}`;
        const preview = await findOrCreatePreview(
          control,
          nativeId,
          { name: previewName, port: validPort, public: wantPublic },
          opts?.signal,
        );
        if (
          (preview.spec?.port !== undefined &&
            preview.spec.port !== validPort) ||
          (preview.spec?.public !== undefined &&
            Boolean(preview.spec.public) !== wantPublic)
        ) {
          throw previewUnsupportedError(
            "blaxel",
            "Existing Blaxel preview does not match the requested port or access",
          );
        }
        const previewUrl = assertHttpsPreviewUrl(
          "blaxel",
          preview.spec?.url ?? "",
        );
        if (wantPublic) {
          return {
            url: previewUrl,
            expiresAt: null,
            access: "public",
            port: validPort,
          };
        }
        const url = new URL(previewUrl);
        const now = Date.now();
        const requestedExpiryMs =
          now + resolveSessionPreviewTtlSeconds("blaxel", opts, now) * 1000;
        throwIfPreviewAborted(opts?.signal);
        const token = await control.createPreviewToken(
          nativeId,
          previewName,
          new Date(requestedExpiryMs).toISOString(),
          opts?.signal,
        );
        const value = token.spec?.token;
        if (!value) {
          throw new ProviderAdapterError(
            "blaxel",
            "infra",
            "Blaxel preview token response has no token",
            502,
          );
        }
        const expiresAt = Date.parse(token.spec?.expiresAt ?? "");
        url.searchParams.set("bl_preview_token", value);
        return {
          url: url.toString(),
          expiresAt: Number.isFinite(expiresAt) ? expiresAt : requestedExpiryMs,
          access: "signed",
          port: validPort,
        };
      } catch (error) {
        if (isPreviewAbortError(error)) throw error;
        const classified = classifyBlaxelError(error);
        if (classified.status === 422 || classified.status === 501) {
          throw previewUnsupportedError(
            "blaxel",
            "Blaxel refused preview access",
          );
        }
        throw classified;
      }
    },

    async kill() {
      try {
        await control.deleteSandbox(nativeId);
      } catch (error) {
        const classified = classifyBlaxelError(error);
        if (classified.status === 404) return;
        throw classified;
      }
    },
  };
}

/** The exit code of an ended process; a killed or stopped one counts as 137. */
function exitCodeOf(proc: BlaxelProcessResponse): number {
  if (proc.exitCode !== undefined && proc.exitCode !== null) {
    return proc.exitCode;
  }
  if (proc.status === "completed") return 0;
  return proc.status === "killed" || proc.status === "stopped" ? 137 : 1;
}

function lostPoll(opts: DetachedPollOptions): DetachedPollResult {
  return {
    status: "lost",
    stdoutChunk: "",
    stderrChunk: "",
    nextStdoutOffset: opts.stdoutOffset,
    nextStderrOffset: opts.stderrOffset,
  };
}

/** Slices the output Blaxel retained for a process, holding back a split character. */
function sliceDetachedOutput(
  proc: BlaxelProcessResponse,
  fullStdout: Uint8Array,
  fullStderr: Uint8Array,
  opts: DetachedPollOptions,
): DetachedPollResult {
  const stdoutSliceEnd = Math.min(
    fullStdout.length,
    opts.stdoutOffset + opts.maxBytes,
  );
  const stderrSliceEnd = Math.min(
    fullStderr.length,
    opts.stderrOffset + opts.maxBytes,
  );
  const outDecoded = decodeUtf8BoundarySafe(
    fullStdout.subarray(opts.stdoutOffset, stdoutSliceEnd),
    proc.status !== "running" && stdoutSliceEnd >= fullStdout.length,
  );
  const errDecoded = decodeUtf8BoundarySafe(
    fullStderr.subarray(opts.stderrOffset, stderrSliceEnd),
    proc.status !== "running" && stderrSliceEnd >= fullStderr.length,
  );
  const nextStdoutOffset = opts.stdoutOffset + outDecoded.consumedBytes;
  const nextStderrOffset = opts.stderrOffset + errDecoded.consumedBytes;
  const drained =
    proc.status !== "running" &&
    nextStdoutOffset >= fullStdout.length &&
    nextStderrOffset >= fullStderr.length;
  return {
    status: drained ? "exited" : "running",
    ...(drained ? { exitCode: exitCodeOf(proc) } : {}),
    stdoutChunk: outDecoded.text,
    stderrChunk: errDecoded.text,
    nextStdoutOffset,
    nextStderrOffset,
  };
}

/** Returns the preview with this name, creating it when the sandbox has none. */
async function findOrCreatePreview(
  control: BlaxelControlClient,
  sandboxName: string,
  wanted: { name: string; port: number; public: boolean },
  signal?: AbortSignal,
): Promise<BlaxelPreview> {
  try {
    return await control.getPreview(sandboxName, wanted.name, signal);
  } catch (error) {
    if (!isStatus(error, 404)) throw error;
  }
  try {
    return await control.createPreview(sandboxName, wanted, signal);
  } catch (error) {
    // Another request created it in the meantime.
    if (!isStatus(error, 409)) throw error;
    return control.getPreview(sandboxName, wanted.name, signal);
  }
}

function sandboxBody(
  name: string,
  nonce: string,
  options: {
    image: string;
    memoryGb: number;
    region: string | undefined;
    ttl: string;
    labels: Record<string, string>;
  },
): Record<string, unknown> {
  return {
    metadata: { name, labels: { ...options.labels, [CREATE_LABEL]: nonce } },
    spec: {
      region: options.region || DEFAULT_REGION,
      runtime: {
        image: options.image,
        // Blaxel sizes CPU from memory: 2048 MB is one core.
        memory: Math.round(options.memoryGb * 1024),
        generation: "mk3",
        envs: [{ name: "SANDBOX_DISABLE_PROCESS_LOGGING", value: "true" }],
        ttl: options.ttl,
      },
    },
  };
}

const defaultFetch: BlaxelFetch = (input, init) =>
  globalThis.fetch(input, init);

/**
 * The Blaxel adapter, on Blaxel's REST API with plain `fetch`. No Provider
 * package is needed, and no state is shared between requests: every request
 * carries the credentials of the caller it serves.
 */
export function createBlaxelAdapter(
  fetcher: BlaxelFetch = defaultFetch,
  env: ProviderEnv = getDefaultProcessEnv(),
  opts: BlaxelAdapterOptions = {},
): SandboxProviderAdapter {
  const sleep = (ms: number): Promise<void> =>
    opts.sleep ? opts.sleep(ms) : blaxelSleep(ms);

  const controlFor = (resolved: ResolvedBlaxelCredentials) =>
    createBlaxelControlClient(resolved, fetcher);

  const handleFor = async (
    resolved: ResolvedBlaxelCredentials,
    record: BlaxelSandboxRecord,
    requestedName: string,
    onRefused?: (nativeId: string) => Promise<void>,
  ): Promise<{ nativeId: string; sb: BlaxelSandboxClient }> => {
    const nativeId = sandboxName(record, requestedName);
    let sb: BlaxelSandboxClient;
    try {
      sb = createBlaxelSandboxClient(
        resolved,
        fetcher,
        resolveBlaxelSandboxBaseUrl(record, resolved.workspace, nativeId),
      );
    } catch (error) {
      // A sandbox this adapter created whose address is refused cannot be
      // used, so the caller that created it has it deleted instead of
      // leaving it to its TTL. One that was only connected is never
      // deleted: it predates this request.
      await onRefused?.(nativeId);
      throw classifyBlaxelError(error);
    }
    return { nativeId, sb };
  };

  const provision = async (
    spec: ProvisionSpec,
    resolved: ResolvedBlaxelCredentials,
    body: Record<string, unknown>,
  ): Promise<{ record: BlaxelSandboxRecord; control: BlaxelControlClient }> => {
    const control = controlFor(resolved);
    const record = await provisionSandbox(
      control,
      body,
      spec,
      [resolved.apiKey, resolved.workspace],
      (ms) => sleep(ms),
    );
    return { record, control };
  };

  const runHandle = async (
    resolved: ResolvedBlaxelCredentials,
    control: BlaxelControlClient,
    record: BlaxelSandboxRecord,
    requestedName: string,
    onRefused: (nativeId: string) => Promise<void>,
  ): Promise<SandboxHandle> => {
    const { nativeId, sb } = await handleFor(
      resolved,
      record,
      requestedName,
      onRefused,
    );
    return {
      nativeId,
      exec: (command, options: ExecOptions) =>
        execForeground(sb, { command }, options),
      kill: () =>
        control.deleteSandbox(nativeId).catch((error: unknown) => {
          const classified = classifyBlaxelError(error);
          if (classified.status === 404) return;
          throw classified;
        }),
    };
  };

  return {
    descriptor: BLAXEL_DESCRIPTOR,

    configured(creds?: ProviderCredentials): boolean {
      return resolveBlaxelCredentials(creds, env) !== null;
    },

    async create(spec, creds) {
      const resolved = requireBlaxelCredentials(creds, env);
      const requestedName = buildSandboxName(spec.runId, spec.attemptNumber);
      const size = spec.size ?? BLAXEL_DESCRIPTOR.defaultSize;
      const { record, control } = await provision(
        spec,
        resolved,
        sandboxBody(requestedName, globalThis.crypto.randomUUID(), {
          image: DEFAULT_IMAGE,
          memoryGb: computeBlaxelMemoryGb(size.vcpu, size.memoryGb),
          region: resolved.region,
          ttl: RUN_TTL,
          labels: {
            "kubik-run": spec.runId,
            "kubik-attempt": String(spec.attemptNumber),
          },
        }),
      ).catch((error: unknown) => {
        throw reclassifySizeRejection(
          "blaxel",
          classifyBlaxelError(error),
          spec.size,
        );
      });
      return runHandle(resolved, control, record, requestedName, (nativeId) =>
        deleteRefusedSandbox(control, nativeId, spec, [
          resolved.apiKey,
          resolved.workspace,
        ]),
      );
    },

    async killByRef(sandboxRef, creds) {
      const resolved = requireBlaxelCredentials(creds, env);
      try {
        await controlFor(resolved).deleteSandbox(sandboxRef);
      } catch (error) {
        const classified = classifyBlaxelError(error);
        if (classified.status === 404) return;
        throw classified;
      }
    },

    async createSessionSandbox(spec, creds) {
      const resolved = requireBlaxelCredentials(creds, env);
      const requestedName = buildSandboxName(
        spec.sessionId,
        spec.attemptNumber,
      );
      const size = spec.size ?? BLAXEL_DESCRIPTOR.defaultSize;
      const { record, control } = await provision(
        spec,
        resolved,
        sandboxBody(requestedName, globalThis.crypto.randomUUID(), {
          image: spec.image ?? DEFAULT_IMAGE,
          memoryGb: computeBlaxelMemoryGb(size.vcpu, size.memoryGb),
          region: resolved.region,
          ttl: `${Math.max(MIN_TTL_SECONDS, Math.round(spec.ttlSeconds))}s`,
          labels: {
            "kubik-session": spec.sessionId,
            "kubik-attempt": String(spec.attemptNumber),
          },
        }),
      ).catch((error: unknown) => {
        throw reclassifySizeRejection(
          "blaxel",
          classifyBlaxelError(error),
          spec.size,
          spec.image,
        );
      });
      const { nativeId, sb } = await handleFor(
        resolved,
        record,
        requestedName,
        (nativeId) =>
          deleteRefusedSandbox(control, nativeId, spec, [
            resolved.apiKey,
            resolved.workspace,
          ]),
      );
      return buildBlaxelSessionHandle(sb, control, nativeId);
    },

    async connectSessionSandbox(sandboxRef, creds) {
      const resolved = requireBlaxelCredentials(creds, env);
      const control = controlFor(resolved);
      let record: BlaxelSandboxRecord;
      try {
        record = await control.getSandbox(sandboxRef);
      } catch (error) {
        throw classifyBlaxelError(error);
      }
      const { nativeId, sb } = await handleFor(resolved, record, sandboxRef);
      return buildBlaxelSessionHandle(sb, control, nativeId);
    },
  };
}
