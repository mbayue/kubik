import {
  createAbortError,
  isAbortError,
  KubikError,
  throwIfAborted,
} from "../errors.js";
import { ASYNC_DISPOSE } from "../lifecycle.js";
import {
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  pollUntilTerminal,
  type PollConfig,
} from "../polling.js";
import {
  assertHttpsPreviewUrl,
  MAX_SESSION_TRANSFER_BYTES,
  estimateRunCostUsd,
  isPreviewAbortError,
  parsePreviewPort,
  ProviderAdapterError,
  redactPreviewErrorText,
  resolveSessionPreviewTtlSeconds,
  type FailureClass,
  type ProviderCredentials,
  type ProviderId,
  type SessionSandboxHandle,
  type TrackPendingCleanup,
} from "../providers/adapter.js";
import { assertSafeSandboxPath } from "../providers/archive.js";
import { raceCreateWithDeadline } from "../providers/deadline.js";
import {
  cleanupDetachedCommandSecrets,
  hashSessionEnvPayload,
  parseSessionEnvPayload,
  recoverSessionSecrets,
  scrubKubikError,
  wrapCommandWithEnv,
  writeDetachedCommandSecretsToSandbox,
  writeSessionEnvToSandbox,
} from "../providers/sessionEnv.js";
import {
  createStreamRedactor,
  redactStreamText,
} from "../providers/streamRedactor.js";
import {
  computeRoutePreview,
  findCapabilitiesUnsupported,
  findImageUnsupported,
  findSizeUnsupported,
  IMAGE_SESSION_CREATE_DEADLINE_MS,
  narrowPoolBySizeAndImage,
  normalizeRequire,
  parseCustomImageRef,
  providerSupportsSessions,
  resolveProviderSizeEntry,
  sameImage,
  sameRequire,
  sameSize,
  toResources,
  verifyImageSessionTools,
} from "../routing/engine.js";
import type {
  SessionAttachOptions,
  SessionByokCredentials,
  SessionCloseResult,
  SessionCommandDetail,
  SessionCommandHandle,
  SessionCommandInfo,
  SessionCommandKillResult,
  SessionCommandStatus,
  SessionCommandWaitOptions,
  SessionCreateOptions,
  SessionDetail,
  SessionExecOptions,
  SessionExecResult,
  SessionFilesClient,
  SessionFileTransferOptions,
  SessionHandle,
  SessionInfo,
  SessionLogEntry,
  SessionRenewResult,
  SessionsNamespace,
  SessionStartCommandOptions,
  SessionUploadResult,
} from "../sessionTypes.js";
import type { SandboxLeaseInfo } from "../types.js";
import {
  assertValidCapabilities,
  assertValidSandboxSize,
  capabilitiesUnsupportedError,
  collectStandaloneSecrets,
  imageUnsupportedError,
  isTerminalSessionStatus,
  MAX_STORED_LOGS,
  sizeUnsupportedError,
  type StandaloneState,
  type StoredSession,
} from "./state.js";

const SESSION_DEFAULT_TTL_SECONDS = 3600;
const SESSION_MIN_TTL_SECONDS = 60;
/** Longest Session TTL a standalone client allows. */
export const HARD_SESSION_MAX_TTL_SECONDS = 86_400;
const MAX_FOREGROUND_EXEC_SECONDS = 300;
const MAX_CONCURRENT_SESSION_COMMANDS = 4;
const MAX_DETACHED_POLL_SLICE_BYTES = 256 * 1024;

async function raceWithAbort<T>(
  promise: Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  if (!signal) {
    return await promise;
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(createAbortError());
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
  });
  try {
    return await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort) signal.removeEventListener("abort", onAbort);
  }
}

function isTerminalCommandStatus(status: SessionCommandStatus): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "killed" ||
    status === "timed_out" ||
    status === "lost"
  );
}

function clampSessionTtl(ttlSeconds?: number): number {
  if (ttlSeconds === undefined || !Number.isFinite(ttlSeconds)) {
    return SESSION_DEFAULT_TTL_SECONDS;
  }
  return Math.min(
    HARD_SESSION_MAX_TTL_SECONDS,
    Math.max(SESSION_MIN_TTL_SECONDS, Math.round(ttlSeconds)),
  );
}

async function toUint8Array(
  data: string | Uint8Array | ArrayBuffer | Blob,
): Promise<Uint8Array> {
  if (typeof data === "string") {
    return new TextEncoder().encode(data);
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  return new Uint8Array(await data.arrayBuffer());
}

function toKubikError(
  error: unknown,
  fallbackCode = "internal_error",
  fallbackStatus = 500,
): KubikError {
  if (error instanceof KubikError) {
    return error;
  }
  if (error instanceof ProviderAdapterError) {
    if (error.status === 413) {
      return new KubikError(413, "payload_too_large", error.message, false);
    }
    if (error.status === 404) {
      return new KubikError(404, "not_found", error.message, false);
    }
    if (error.failureClass === "setup") {
      return new KubikError(
        error.status ?? 400,
        "provider_setup_error",
        error.message,
        false,
      );
    }
    return new KubikError(
      error.status ?? 503,
      "provider_infra_error",
      error.message,
      true,
    );
  }
  return new KubikError(
    fallbackStatus,
    fallbackCode,
    error instanceof Error ? error.message : String(error),
    fallbackStatus >= 500,
  );
}

function appendSessionLog(
  stored: StoredSession,
  stream: SessionLogEntry["stream"],
  text: string,
  commandId: string | null = null,
): void {
  const seq = stored.nextSeq;
  stored.nextSeq += 1;
  const now = Date.now();
  stored.logs.push({
    _id: `${stored.info._id}_slog_${seq}`,
    _creationTime: now,
    sessionId: stored.info._id,
    commandId,
    seq,
    stream,
    text,
    ts: now,
  });
  if (stored.logs.length > MAX_STORED_LOGS) {
    stored.logs.shift();
  }
}

export function hasExplicitByokInput(byok?: SessionByokCredentials): boolean {
  if (byok === undefined) return false;
  return (
    Object.keys(byok).length === 0 ||
    Object.values(byok).some((value) => typeof value === "string")
  );
}

function buildSessionDetail(
  stored: StoredSession,
  afterSeq?: number,
  deduplicated?: boolean,
): SessionDetail {
  const threshold = afterSeq ?? -1;
  const logs =
    afterSeq !== undefined
      ? stored.logs.filter((entry) => entry.seq > threshold)
      : [...stored.logs];
  return {
    session: { ...stored.info },
    commands: stored.commands.map((c) => ({ ...c })),
    logs,
    leases: stored.leases.map((l) => ({ ...l })),
    nextAfterSeq: stored.nextSeq - 1,
    ...(deduplicated !== undefined ? { deduplicated } : {}),
  };
}

function safePathOrThrow(rawPath: string): string {
  try {
    return assertSafeSandboxPath(rawPath);
  } catch (error) {
    throw new KubikError(
      400,
      "invalid_path",
      error instanceof Error ? error.message : "Invalid sandbox path",
      false,
    );
  }
}

async function runWithTransferOptions<T>(
  operation: Promise<T>,
  opts: SessionFileTransferOptions | undefined,
  timeoutMessage: string,
): Promise<T> {
  throwIfAborted(opts?.signal);
  const timeoutMs =
    opts?.timeoutMs !== undefined &&
    Number.isFinite(opts.timeoutMs) &&
    opts.timeoutMs > 0
      ? opts.timeoutMs
      : undefined;
  if (timeoutMs === undefined && !opts?.signal) {
    try {
      return await operation;
    } catch (error) {
      throw toKubikError(error);
    }
  }

  operation.catch(() => {});

  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      reject(createAbortError());
    };

    if (timeoutMs !== undefined) {
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        opts?.signal?.removeEventListener("abort", onAbort);
        reject(new KubikError(504, "timeout", timeoutMessage, true));
      }, timeoutMs);
    }
    opts?.signal?.addEventListener("abort", onAbort, { once: true });

    operation.then(
      (value) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        opts?.signal?.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        opts?.signal?.removeEventListener("abort", onAbort);
        reject(toKubikError(error));
      },
    );
  });
}

/** Creates the in-process `kubik.sessions` namespace for standalone mode. */
export function createStandaloneSessionsNamespace(
  state: StandaloneState,
  pollConfig: PollConfig,
): SessionsNamespace {
  function clearReapTimer(stored: StoredSession): void {
    if (stored.reapTimer !== null) {
      clearTimeout(stored.reapTimer);
      stored.reapTimer = null;
    }
  }

  function scheduleReapTimer(stored: StoredSession): void {
    clearReapTimer(stored);
    if (isTerminalSessionStatus(stored.info.status)) {
      return;
    }
    const delayMs = Math.max(1, stored.info.ttlDeadlineAt - Date.now());
    const timer = setTimeout(() => {
      stored.reapTimer = null;
      void terminateSession(stored, "timed_out").catch(() => {});
    }, delayMs);
    // Do not keep CLI/script Node processes alive waiting on long session TTL timers.
    (timer as { unref?: () => void }).unref?.();
    stored.reapTimer = timer;
  }

  async function terminateSession(
    stored: StoredSession,
    targetStatus: "closed" | "killed" | "timed_out",
  ): Promise<SessionCloseResult> {
    if (isTerminalSessionStatus(stored.info.status)) {
      return {
        sessionId: stored.info._id,
        status: stored.info.status,
        alreadyTerminal: true,
        costUsd: stored.info.costUsd,
        settledCostUsd: stored.info.settledCostUsd,
        costSettled: stored.info.costSettled,
      };
    }

    if (stored.inFlightClose) {
      return await stored.inFlightClose;
    }

    const work = (async (): Promise<SessionCloseResult> => {
      clearReapTimer(stored);
      stored.info.status = "closing";

      const providerId = stored.info.selectedProvider;
      const sandbox = stored.sandbox;
      stored.sandbox = null;

      let settledCostUsd = stored.info.settledCostUsd;
      let costSettled = stored.info.costSettled;
      let costUsd = stored.info.costUsd;
      // Set once a close reads an exact provider usage summary.
      let usageExact = false;

      /** Reads the provider's settled usage, preferring its exact cost. */
      const readUsage = async (target: SessionSandboxHandle): Promise<void> => {
        try {
          const summary = await target.getUsageSummary?.();
          if (summary && summary.costUsd !== null) {
            settledCostUsd = summary.costUsd;
            costUsd = summary.costUsd;
            costSettled = true;
            usageExact = true;
          }
        } catch {
          // Fall back to the elapsed-time estimate when the usage read fails.
        }
      };

      if (providerId && sandbox) {
        const adapter = state.adapters[providerId];
        if (targetStatus === "closed") {
          await readUsage(sandbox);
        }
        if (!costSettled) {
          const activeMs = Math.max(
            1,
            Date.now() - (stored.info.readyAt ?? stored.info.createdAt),
          );
          const requestedSizeEntry = stored.info.size
            ? (resolveProviderSizeEntry(
                { providerId, sizeTable: adapter.descriptor.sizeTable },
                stored.info.size,
              ) ?? undefined)
            : undefined;
          const estimated = estimateRunCostUsd(
            adapter.descriptor,
            stored.info.bootMs + activeMs,
            requestedSizeEntry,
          );
          costUsd = estimated;
          if (targetStatus === "closed") {
            settledCostUsd = estimated;
            costSettled = true;
          }
        }

        await sandbox.kill().catch(() => {});
        // Some providers settle their meter only once the sandbox is torn
        // down (boat.dev reports running: true until the delete lands), so
        // the read above can return nothing; re-read after the kill.
        if (targetStatus === "closed" && !usageExact) {
          await readUsage(sandbox);
        }
        await sandbox.dispose?.().catch(() => {});
        state.adjustLeases(providerId, -1);
      }

      const closedAt = Date.now();
      const cmdStatus: SessionCommandStatus =
        targetStatus === "timed_out" ? "timed_out" : "killed";
      const cmdError =
        targetStatus === "timed_out"
          ? "Parent session TTL expired"
          : `Parent session ${targetStatus}`;
      for (const cmd of stored.commands) {
        if (!isTerminalCommandStatus(cmd.status)) {
          cmd.status = cmdStatus;
          cmd.failureClass = null;
          cmd.errorMessage = cmdError;
          cmd.completedAt = closedAt;
        }
      }

      for (const lease of stored.leases) {
        if (lease.status === "active") {
          lease.status =
            targetStatus === "killed"
              ? "killed"
              : targetStatus === "timed_out"
                ? "reaped"
                : "released";
          if (targetStatus === "timed_out") {
            lease.reapedAt = closedAt;
          }
        }
      }

      stored.info.status = targetStatus;
      stored.info.costUsd = costUsd;
      stored.info.settledCostUsd = settledCostUsd;
      stored.info.costSettled = costSettled;
      stored.info.closedAt = closedAt;
      appendSessionLog(stored, "system", `Session ${targetStatus}`);

      return {
        sessionId: stored.info._id,
        status: targetStatus,
        alreadyTerminal: false,
        costUsd,
        settledCostUsd,
        costSettled,
      };
    })();

    stored.inFlightClose = work;
    try {
      return await work;
    } finally {
      stored.inFlightClose = null;
    }
  }

  function requireReadySession(stored: StoredSession): {
    sandbox: SessionSandboxHandle;
    providerId: ProviderId;
  } {
    if (
      stored.info.status !== "ready" ||
      !stored.sandbox ||
      !stored.info.selectedProvider
    ) {
      throw new KubikError(
        409,
        "conflict",
        `Session is "${stored.info.status}", must be "ready"`,
        false,
      );
    }
    return {
      sandbox: stored.sandbox,
      providerId: stored.info.selectedProvider,
    };
  }

  function createCommandHandle(
    stored: StoredSession,
    cmdInfo: SessionCommandInfo,
    deduplicated = false,
    recoverSecretsEnabled = true,
  ): SessionCommandHandle {
    /**
     * Flushes held-back redacted output, drops the redactor state, and removes
     * the per-command secrets file once a detached command reaches a terminal
     * status or is killed.
     */
    async function finalizeCommandSecrets(
      sandbox: SessionSandboxHandle,
    ): Promise<void> {
      const redaction = stored.commandRedactors.get(cmdInfo._id);
      if (redaction) {
        const stdoutTail = redaction.stdout.flush();
        const stderrTail = redaction.stderr.flush();
        if (stdoutTail) {
          appendSessionLog(stored, "stdout", stdoutTail, cmdInfo._id);
        }
        if (stderrTail) {
          appendSessionLog(stored, "stderr", stderrTail, cmdInfo._id);
        }
        stored.commandRedactors.delete(cmdInfo._id);
      }
      await cleanupDetachedCommandSecrets(sandbox, cmdInfo._id);
    }

    async function pollAndReadDetail(opts?: {
      afterSeq?: number;
      signal?: AbortSignal;
    }): Promise<SessionCommandDetail> {
      throwIfAborted(opts?.signal);
      if (
        !isTerminalCommandStatus(cmdInfo.status) &&
        cmdInfo.remoteCommandRef &&
        stored.sandbox
      ) {
        const sandbox = stored.sandbox;
        // Lazily build cross-chunk redactors when this command carries session
        // or per-command secrets, recovering the values from the guest files.
        if (
          recoverSecretsEnabled &&
          !stored.commandRedactors.has(cmdInfo._id) &&
          (stored.info.secretNames?.length || cmdInfo.secretNames?.length)
        ) {
          const recovered = await recoverSessionSecrets(sandbox, {
            commandId: cmdInfo._id,
            readCommandSecrets: true,
          });
          const extraSecrets = [
            ...recovered,
            ...collectStandaloneSecrets(
              stored.byok ?? state.credentials,
              state.env,
            ),
          ];
          stored.commandRedactors.set(cmdInfo._id, {
            stdout: createStreamRedactor({ extraSecrets }),
            stderr: createStreamRedactor({ extraSecrets }),
            secrets: extraSecrets,
          });
        }
        try {
          const poll = await raceWithAbort(
            sandbox.pollDetached(cmdInfo.remoteCommandRef, {
              stdoutOffset: cmdInfo.stdoutOffset,
              stderrOffset: cmdInfo.stderrOffset,
              maxBytes: MAX_DETACHED_POLL_SLICE_BYTES,
            }),
            opts?.signal,
          );
          if (isTerminalCommandStatus(cmdInfo.status)) {
            const threshold = opts?.afterSeq ?? -1;
            const logs = stored.logs.filter(
              (entry) =>
                entry.commandId === cmdInfo._id &&
                (opts?.afterSeq === undefined || entry.seq > threshold),
            );
            return {
              command: { ...cmdInfo },
              logs,
              nextAfterSeq: stored.nextSeq - 1,
            };
          }
          const redaction = stored.commandRedactors.get(cmdInfo._id);
          const stdoutText = redaction
            ? redaction.stdout.push(poll.stdoutChunk)
            : poll.stdoutChunk;
          const stderrText = redaction
            ? redaction.stderr.push(poll.stderrChunk)
            : poll.stderrChunk;
          if (stdoutText) {
            appendSessionLog(stored, "stdout", stdoutText, cmdInfo._id);
          }
          if (stderrText) {
            appendSessionLog(stored, "stderr", stderrText, cmdInfo._id);
          }
          cmdInfo.stdoutOffset = poll.nextStdoutOffset;
          cmdInfo.stderrOffset = poll.nextStderrOffset;
          if (poll.status === "exited") {
            const exitCode = poll.exitCode ?? 0;
            cmdInfo.exitCode = exitCode;
            cmdInfo.status = exitCode === 0 ? "succeeded" : "failed";
            cmdInfo.failureClass = exitCode === 0 ? null : "command";
            cmdInfo.errorMessage =
              exitCode === 0 ? null : `Process exited with code ${exitCode}`;
            cmdInfo.completedAt = Date.now();
            await finalizeCommandSecrets(sandbox);
          } else if (poll.status === "lost") {
            cmdInfo.status = "lost";
            cmdInfo.failureClass = "infra";
            cmdInfo.errorMessage = "Detached command state lost on provider";
            cmdInfo.completedAt = Date.now();
            await finalizeCommandSecrets(sandbox);
          }
        } catch (error) {
          if (opts?.signal?.aborted || isAbortError(error)) {
            throw createAbortError();
          }
          // A failed poll must not lose held-back output: flush the redactor
          // tails into the logs, then scrub the error with the same secret
          // values before it reaches the caller (ADR-0012).
          const redaction = stored.commandRedactors.get(cmdInfo._id);
          if (redaction) {
            const stdoutTail = redaction.stdout.flush();
            const stderrTail = redaction.stderr.flush();
            if (stdoutTail) {
              appendSessionLog(stored, "stdout", stdoutTail, cmdInfo._id);
            }
            if (stderrTail) {
              appendSessionLog(stored, "stderr", stderrTail, cmdInfo._id);
            }
          }
          throw scrubKubikError(toKubikError(error), redaction?.secrets ?? []);
        }
      }

      const threshold = opts?.afterSeq ?? -1;
      const logs = stored.logs.filter(
        (entry) =>
          entry.commandId === cmdInfo._id &&
          (opts?.afterSeq === undefined || entry.seq > threshold),
      );
      return {
        command: { ...cmdInfo },
        logs,
        nextAfterSeq: stored.nextSeq - 1,
      };
    }

    return {
      id: cmdInfo._id,
      sessionId: stored.info._id,
      commandNumber: cmdInfo.commandNumber,
      get status() {
        return cmdInfo.status;
      },
      deduplicated,

      get: (opts) => {
        throwIfAborted(opts?.signal);
        return pollAndReadDetail(opts);
      },

      async kill(opts?: {
        signal?: AbortSignal;
      }): Promise<SessionCommandKillResult> {
        throwIfAborted(opts?.signal);
        if (isTerminalCommandStatus(cmdInfo.status)) {
          return {
            commandId: cmdInfo._id,
            status: cmdInfo.status,
            alreadyTerminal: true,
          };
        }
        cmdInfo.cancelRequestedAt = Date.now();
        if (cmdInfo.remoteCommandRef && stored.sandbox) {
          try {
            await stored.sandbox.killDetached(cmdInfo.remoteCommandRef);
          } catch (error) {
            throw toKubikError(error);
          }
        }
        cmdInfo.status = "killed";
        cmdInfo.completedAt = Date.now();
        if (stored.sandbox) {
          await finalizeCommandSecrets(stored.sandbox);
        } else {
          stored.commandRedactors.delete(cmdInfo._id);
        }
        return {
          commandId: cmdInfo._id,
          status: "killed",
          alreadyTerminal: false,
        };
      },

      async wait(
        opts: SessionCommandWaitOptions = {},
      ): Promise<SessionCommandDetail> {
        const waitPollMs = Math.max(
          0,
          opts.pollIntervalMs ?? pollConfig.pollIntervalMs,
        );
        return await pollUntilTerminal<SessionLogEntry, SessionCommandDetail>({
          fetchPage: (afterSeq) =>
            pollAndReadDetail({ afterSeq, signal: opts.signal }),
          isTerminal: (detail) =>
            isTerminalCommandStatus(detail.command.status),
          timeoutMs: opts.timeoutMs ?? DEFAULT_SESSION_WAIT_TIMEOUT_MS,
          pollIntervalMs: waitPollMs,
          defaultRequestTimeoutMs: pollConfig.defaultRequestTimeoutMs,
          timeoutMessage:
            "Timed out waiting for Kubik session command completion",
          signal: opts.signal,
          onStdout: opts.onStdout,
          onStderr: opts.onStderr,
        });
      },
    };
  }

  function requireStoredCommand(
    stored: StoredSession,
    commandId: string,
  ): SessionCommandInfo {
    const cmdInfo = stored.commandIndex.get(commandId);
    if (!cmdInfo) {
      throw new KubikError(
        404,
        "not_found",
        "Session command not found",
        false,
      );
    }
    return cmdInfo;
  }

  function buildSessionHandle(
    stored: StoredSession,
    opts?: { recoverSecrets?: boolean },
  ): SessionHandle {
    const handleRecoverSecrets = opts?.recoverSecrets !== false;
    let cachedInfo: SessionInfo = { ...stored.info };

    const files: SessionFilesClient = {
      async write(path, data, opts): Promise<SessionUploadResult> {
        throwIfAborted(opts?.signal);
        const { sandbox } = requireReadySession(stored);
        const safePath = safePathOrThrow(path);
        const bytes = await toUint8Array(data);
        if (bytes.byteLength > MAX_SESSION_TRANSFER_BYTES) {
          throw new KubikError(
            413,
            "payload_too_large",
            `File upload exceeds ${MAX_SESSION_TRANSFER_BYTES} bytes limit`,
            false,
          );
        }
        await runWithTransferOptions(
          sandbox.writeFile(safePath, bytes),
          opts,
          "Kubik file upload timed out",
        );
        return { ok: true, path: safePath, byteLength: bytes.byteLength };
      },

      async read(path, opts): Promise<Uint8Array> {
        throwIfAborted(opts?.signal);
        const { sandbox } = requireReadySession(stored);
        const safePath = safePathOrThrow(path);
        return await runWithTransferOptions(
          sandbox.readFile(safePath, MAX_SESSION_TRANSFER_BYTES),
          opts,
          "Kubik file download timed out",
        );
      },

      async readText(path, opts): Promise<string> {
        const bytes = await files.read(path, opts);
        return new TextDecoder().decode(bytes);
      },

      async uploadArchive(
        path,
        tarGzBytes,
        opts,
      ): Promise<SessionUploadResult> {
        throwIfAborted(opts?.signal);
        const { sandbox } = requireReadySession(stored);
        const safeDir = safePathOrThrow(path);
        const bytes = await toUint8Array(tarGzBytes);
        if (bytes.byteLength > MAX_SESSION_TRANSFER_BYTES) {
          throw new KubikError(
            413,
            "payload_too_large",
            `Archive exceeds ${MAX_SESSION_TRANSFER_BYTES} bytes limit`,
            false,
          );
        }
        await runWithTransferOptions(
          sandbox.uploadArchive(safeDir, bytes),
          opts,
          "Kubik archive upload timed out",
        );
        return { ok: true, path: safeDir, byteLength: bytes.byteLength };
      },

      async downloadArchive(dir, opts): Promise<Uint8Array> {
        throwIfAborted(opts?.signal);
        const { sandbox } = requireReadySession(stored);
        const safeDir = safePathOrThrow(dir);
        return await runWithTransferOptions(
          sandbox.downloadArchive(safeDir, MAX_SESSION_TRANSFER_BYTES),
          opts,
          "Kubik archive download timed out",
        );
      },
    };

    return {
      id: stored.info._id,

      get info() {
        cachedInfo = { ...stored.info };
        return cachedInfo;
      },

      async refresh(opts?: {
        afterSeq?: number;
        signal?: AbortSignal;
      }): Promise<SessionDetail> {
        throwIfAborted(opts?.signal);
        const detail = buildSessionDetail(stored, opts?.afterSeq);
        cachedInfo = { ...detail.session };
        return detail;
      },

      async exec(
        command: string,
        opts: SessionExecOptions = {},
      ): Promise<SessionExecResult> {
        throwIfAborted(opts.signal);
        const { sandbox } = requireReadySession(stored);
        const envPayload = parseSessionEnvPayload(opts.env, opts.secrets);
        if (!envPayload.ok) {
          throw new KubikError(400, "bad_request", envPayload.message, false);
        }
        const timeoutSeconds =
          opts.timeoutSeconds !== undefined &&
          Number.isFinite(opts.timeoutSeconds)
            ? Math.min(
                MAX_FOREGROUND_EXEC_SECONDS,
                Math.max(1, Math.round(opts.timeoutSeconds)),
              )
            : 60;

        const cmdId = state.nextId("cmd");
        const commandNumber = stored.nextCommandNumber;
        stored.nextCommandNumber += 1;
        const startedAt = Date.now();

        const cmdInfo: SessionCommandInfo = {
          _id: cmdId,
          _creationTime: startedAt,
          sessionId: stored.info._id,
          commandNumber,
          mode: "foreground",
          command,
          runtime: opts.runtime ?? "bash",
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          ...(envPayload.value.envNames.length > 0
            ? { envNames: envPayload.value.envNames }
            : {}),
          ...(envPayload.value.secretNames.length > 0
            ? { secretNames: envPayload.value.secretNames }
            : {}),
          status: "running",
          remoteCommandRef: null,
          stdoutOffset: 0,
          stderrOffset: 0,
          exitCode: null,
          failureClass: null,
          errorMessage: null,
          cancelRequestedAt: null,
          pollFailures: 0,
          pollIntervalMs: 0,
          startedAt,
          completedAt: null,
        };
        stored.commands.push(cmdInfo);
        stored.commandIndex.set(cmdId, cmdInfo);

        // Secret values for redaction: session secrets recovered from the
        // guest, per-command secrets, and standalone provider credentials.
        const recoverEnabled = opts.recoverSecrets ?? handleRecoverSecrets;
        let recoveredSecrets: string[] = [];
        if (recoverEnabled && stored.info.secretNames?.length) {
          recoveredSecrets = await recoverSessionSecrets(sandbox);
        }
        const extraSecrets = [
          ...recoveredSecrets,
          ...Object.values(envPayload.value.secrets ?? {}),
          ...collectStandaloneSecrets(
            stored.byok ?? state.credentials,
            state.env,
          ),
        ];
        const loadSessionEnv = Boolean(
          stored.info.envNames?.length || stored.info.secretNames?.length,
        );
        const wrappedCommand = wrapCommandWithEnv(command, {
          loadSessionEnv,
          env: envPayload.value.env,
          secrets: envPayload.value.secrets,
        });

        try {
          const res = await sandbox.exec(wrappedCommand, {
            signal: opts.signal,
            timeoutSeconds,
            cwd: opts.cwd,
          });
          // A single pass over each completed stream: no emit cut means no secret
          // can be split by a chunk boundary, and plain ANSI colours survive when
          // the text carries no secret.
          const stdout = redactStreamText(res.stdout, {
            extraSecrets,
          });
          const stderr = redactStreamText(res.stderr, {
            extraSecrets,
          });
          if (stdout) {
            appendSessionLog(stored, "stdout", stdout, cmdId);
          }
          if (stderr) {
            appendSessionLog(stored, "stderr", stderr, cmdId);
          }
          const status: SessionCommandStatus =
            res.exitCode === 0 ? "succeeded" : "failed";
          const failureClass: FailureClass | null =
            res.exitCode === 0 ? null : "command";
          const errorMessage =
            res.exitCode === 0
              ? null
              : `Process exited with code ${res.exitCode}`;
          cmdInfo.status = status;
          cmdInfo.exitCode = res.exitCode;
          cmdInfo.failureClass = failureClass;
          cmdInfo.errorMessage = errorMessage;
          cmdInfo.completedAt = Date.now();

          return {
            commandId: cmdId,
            commandNumber,
            status,
            exitCode: res.exitCode,
            stdout,
            stderr,
            durationMs: res.durationMs,
            failureClass,
            errorMessage,
          };
        } catch (error) {
          const failureClass: FailureClass =
            error instanceof ProviderAdapterError
              ? error.failureClass
              : "infra";
          const message =
            error instanceof Error ? error.message : "Session exec failed";
          cmdInfo.status = "failed";
          cmdInfo.failureClass = failureClass;
          cmdInfo.errorMessage = redactStreamText(message, { extraSecrets });
          cmdInfo.completedAt = Date.now();
          throw scrubKubikError(toKubikError(error), extraSecrets);
        }
      },

      async startCommand(
        command: string,
        opts: SessionStartCommandOptions = {},
      ): Promise<SessionCommandHandle> {
        throwIfAborted(opts.signal);
        const envPayload = parseSessionEnvPayload(opts.env, opts.secrets);
        if (!envPayload.ok) {
          throw new KubikError(400, "bad_request", envPayload.message, false);
        }
        const commandEnvHash = await hashSessionEnvPayload({
          env: envPayload.value.env,
          secrets: envPayload.value.secrets,
        });
        const trimmedKey = opts.idempotencyKey?.trim();
        if (trimmedKey) {
          const existingCmdId = state.idempotency.get(
            `cmd:${stored.info._id}:${trimmedKey}`,
          );
          const existingCmd = existingCmdId
            ? stored.commandIndex.get(existingCmdId)
            : undefined;
          if (existingCmd) {
            const existingHash = stored.commandEnvHashes.get(existingCmd._id);
            if ((existingHash ?? undefined) !== (commandEnvHash ?? undefined)) {
              throw new KubikError(
                409,
                "idempotency_conflict",
                `Idempotency key "${trimmedKey}" was already used with different env or secrets`,
                false,
              );
            }
            return createCommandHandle(
              stored,
              existingCmd,
              true,
              handleRecoverSecrets,
            );
          }
        }

        const { sandbox } = requireReadySession(stored);
        const activeCount = stored.commands.filter(
          (c) => !isTerminalCommandStatus(c.status),
        ).length;
        if (activeCount >= MAX_CONCURRENT_SESSION_COMMANDS) {
          throw new KubikError(
            429,
            "concurrency_limit",
            `Max ${MAX_CONCURRENT_SESSION_COMMANDS} concurrent active commands reached`,
            true,
            { retryAfterMs: 2_000 },
          );
        }

        const cmdId = state.nextId("cmd");
        const commandNumber = stored.nextCommandNumber;
        stored.nextCommandNumber += 1;
        const startedAt = Date.now();

        const cmdInfo: SessionCommandInfo = {
          _id: cmdId,
          _creationTime: startedAt,
          sessionId: stored.info._id,
          commandNumber,
          mode: "detached",
          command,
          runtime: opts.runtime ?? "bash",
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          ...(envPayload.value.envNames.length > 0
            ? { envNames: envPayload.value.envNames }
            : {}),
          ...(envPayload.value.secretNames.length > 0
            ? { secretNames: envPayload.value.secretNames }
            : {}),
          status: "running",
          remoteCommandRef: null,
          stdoutOffset: 0,
          stderrOffset: 0,
          exitCode: null,
          failureClass: null,
          errorMessage: null,
          cancelRequestedAt: null,
          pollFailures: 0,
          pollIntervalMs: pollConfig.pollIntervalMs,
          startedAt,
          completedAt: null,
        };

        const loadSessionEnv = Boolean(
          stored.info.envNames?.length || stored.info.secretNames?.length,
        );
        const wrappedCommand = wrapCommandWithEnv(command, {
          loadSessionEnv,
          env: envPayload.value.env,
          secrets: envPayload.value.secrets,
        });

        const activeSandbox = sandbox;
        try {
          // Persist per-command secrets before starting so later polls can
          // recover the values in memory for stream redaction.
          if (envPayload.value.secrets) {
            await writeDetachedCommandSecretsToSandbox(
              activeSandbox,
              cmdId,
              envPayload.value.secrets,
            );
          }
          const launched = await activeSandbox.startDetached(wrappedCommand, {
            cwd: opts.cwd,
            cmdId,
          });
          if (
            opts.signal?.aborted ||
            stored.info.status !== "ready" ||
            stored.sandbox !== activeSandbox
          ) {
            await activeSandbox
              .killDetached(launched.remoteCommandRef)
              .catch(() => {});
            await cleanupDetachedCommandSecrets(activeSandbox, cmdId);
            if (opts.signal?.aborted) {
              throw createAbortError();
            }
            throw new KubikError(
              409,
              "conflict",
              `Session is "${stored.info.status}", must be "ready"`,
              false,
            );
          }
          cmdInfo.remoteCommandRef = launched.remoteCommandRef;
        } catch (error) {
          if (opts.signal?.aborted || isAbortError(error)) {
            throw createAbortError();
          }
          if (envPayload.value.secretNames.length > 0) {
            await cleanupDetachedCommandSecrets(activeSandbox, cmdId);
          }
          throw scrubKubikError(
            toKubikError(error),
            Object.values(envPayload.value.secrets ?? {}),
          );
        }

        stored.commands.push(cmdInfo);
        stored.commandIndex.set(cmdId, cmdInfo);
        if (commandEnvHash !== undefined) {
          stored.commandEnvHashes.set(cmdId, commandEnvHash);
        }
        if (trimmedKey) {
          state.idempotency.set(`cmd:${stored.info._id}:${trimmedKey}`, cmdId);
        }
        return createCommandHandle(
          stored,
          cmdInfo,
          false,
          handleRecoverSecrets,
        );
      },

      async getCommand(
        commandId: string,
        opts?: { afterSeq?: number; signal?: AbortSignal },
      ): Promise<SessionCommandDetail> {
        throwIfAborted(opts?.signal);
        const cmdInfo = requireStoredCommand(stored, commandId);
        return await createCommandHandle(
          stored,
          cmdInfo,
          false,
          handleRecoverSecrets,
        ).get(opts);
      },

      async waitCommand(
        commandId: string,
        opts?: SessionCommandWaitOptions,
      ): Promise<SessionCommandDetail> {
        throwIfAborted(opts?.signal);
        const cmdInfo = requireStoredCommand(stored, commandId);
        return await createCommandHandle(
          stored,
          cmdInfo,
          false,
          handleRecoverSecrets,
        ).wait(opts);
      },

      async killCommand(
        commandId: string,
        opts?: { signal?: AbortSignal },
      ): Promise<SessionCommandKillResult> {
        throwIfAborted(opts?.signal);
        const cmdInfo = requireStoredCommand(stored, commandId);
        return await createCommandHandle(
          stored,
          cmdInfo,
          false,
          handleRecoverSecrets,
        ).kill(opts);
      },

      files,

      async getPreviewUrl(port, opts) {
        throwIfAborted(opts?.signal);
        const parsedPort = parsePreviewPort(port);
        if (parsedPort === null) {
          throw new KubikError(
            400,
            "bad_request",
            "port must be an integer from 1 to 65535",
            false,
          );
        }
        const { access, ttlSeconds } = opts ?? {};
        if (
          access !== undefined &&
          access !== "auto" &&
          access !== "public" &&
          access !== "signed"
        ) {
          throw new KubikError(
            400,
            "bad_request",
            'access must be "auto", "public" or "signed"',
            false,
          );
        }
        if (
          ttlSeconds !== undefined &&
          (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0)
        ) {
          throw new KubikError(
            400,
            "bad_request",
            "ttlSeconds must be a positive finite number",
            false,
          );
        }

        const { sandbox, providerId } = requireReadySession(stored);
        const options = {
          access: access ?? "auto",
          ttlSeconds,
          sessionExpiresAt: stored.info.ttlDeadlineAt,
        } as const;
        try {
          const previewTtlSeconds = resolveSessionPreviewTtlSeconds(
            providerId,
            options,
          );
          if (!sandbox.getPreviewUrl) {
            throw new KubikError(
              422,
              "preview_unsupported",
              `Provider "${providerId}" does not support preview URLs`,
              false,
            );
          }
          const preview = await raceWithAbort(
            sandbox.getPreviewUrl(parsedPort, {
              ...options,
              ttlSeconds: previewTtlSeconds,
              ...(opts?.signal ? { signal: opts.signal } : {}),
            }),
            opts?.signal,
          );
          assertHttpsPreviewUrl(providerId, preview.url);
          return preview;
        } catch (error) {
          if (
            opts?.signal?.aborted ||
            isAbortError(error) ||
            isPreviewAbortError(error)
          ) {
            throw createAbortError();
          }
          if (error instanceof ProviderAdapterError) {
            if (error.code === "preview_unsupported") {
              throw new KubikError(
                422,
                error.code,
                redactPreviewErrorText(error.message),
              );
            }
            if (error.code === "session_expired") {
              throw new KubikError(
                409,
                "conflict",
                redactPreviewErrorText(error.message),
              );
            }
          }
          const failure = toKubikError(error);
          const message = redactPreviewErrorText(failure.message);
          if (message === failure.message) throw failure;
          throw new KubikError(
            failure.status,
            failure.code,
            message,
            failure.retryable,
            failure.details,
          );
        }
      },

      async renewTtl(
        ttlSeconds: number,
        opts?: { signal?: AbortSignal },
      ): Promise<SessionRenewResult> {
        throwIfAborted(opts?.signal);
        const { sandbox } = requireReadySession(stored);
        const clamped = clampSessionTtl(ttlSeconds);
        const now = Date.now();
        const hardCapAt = Math.min(
          stored.info.createdAt + HARD_SESSION_MAX_TTL_SECONDS * 1000,
          stored.providerDeadlineAt ?? Infinity,
        );
        const targetDeadline = Math.min(hardCapAt, now + clamped * 1000);
        const remainingSeconds = (targetDeadline - now) / 1000;
        const effectiveSeconds =
          stored.providerDeadlineAt === undefined
            ? Math.max(SESSION_MIN_TTL_SECONDS, Math.round(remainingSeconds))
            : Math.floor(remainingSeconds);
        if (effectiveSeconds <= 0) {
          throw new KubikError(
            409,
            "conflict",
            "Session has reached the maximum lifetime limit",
          );
        }
        const ttlDeadlineAt =
          stored.providerDeadlineAt === undefined
            ? targetDeadline
            : now + effectiveSeconds * 1000;

        let providerResult: { providerRenewed: boolean; note?: string };
        try {
          providerResult = await sandbox.renewTtl(
            effectiveSeconds,
            stored.info.createdAt,
          );
        } catch (error) {
          if (opts?.signal?.aborted || isAbortError(error)) {
            throw createAbortError();
          }
          throw toKubikError(error);
        }

        stored.info.ttlSeconds = effectiveSeconds;
        stored.info.ttlDeadlineAt = ttlDeadlineAt;
        for (const lease of stored.leases) {
          if (lease.status === "active") {
            lease.expiresAt = ttlDeadlineAt;
          }
        }
        scheduleReapTimer(stored);
        cachedInfo = { ...stored.info };

        return {
          sessionId: stored.info._id,
          ttlSeconds: effectiveSeconds,
          ttlDeadlineAt,
          providerRenewed: providerResult.providerRenewed,
          ...(providerResult.note ? { note: providerResult.note } : {}),
        };
      },

      close: async (opts?: { signal?: AbortSignal }) => {
        throwIfAborted(opts?.signal);
        const res = await terminateSession(stored, "closed");
        cachedInfo = { ...stored.info };
        return res;
      },

      kill: async (opts?: { signal?: AbortSignal }) => {
        throwIfAborted(opts?.signal);
        const res = await terminateSession(stored, "killed");
        cachedInfo = { ...stored.info };
        return res;
      },

      async [ASYNC_DISPOSE](): Promise<void> {
        try {
          await terminateSession(stored, "closed");
        } catch (error) {
          if (
            error instanceof KubikError &&
            (error.status === 404 || error.status === 409)
          ) {
            return;
          }
          throw error;
        }
      },
    };
  }

  function requireStoredSession(sessionId: string): StoredSession {
    const stored = state.sessions.get(sessionId);
    if (!stored) {
      throw new KubikError(404, "not_found", "Session not found", false);
    }
    return stored;
  }

  return {
    async create(opts: SessionCreateOptions = {}): Promise<SessionHandle> {
      throwIfAborted(opts.signal);
      assertValidSandboxSize(opts.size);
      const require = assertValidCapabilities(opts.require);
      if (opts.image !== undefined) {
        const parsedImage = parseCustomImageRef(opts.image);
        if (!parsedImage.ok) {
          throw new KubikError(400, "bad_request", parsedImage.message, false);
        }
      }
      const envPayload = parseSessionEnvPayload(opts.env, opts.secrets);
      if (!envPayload.ok) {
        throw new KubikError(400, "bad_request", envPayload.message, false);
      }
      const envHash = await hashSessionEnvPayload({
        env: envPayload.value.env,
        secrets: envPayload.value.secrets,
      });
      const trimmedKey = opts.idempotencyKey?.trim();
      if (trimmedKey) {
        const existingId = state.idempotency.get(`session:${trimmedKey}`);
        const existing = existingId
          ? state.sessions.get(existingId)
          : undefined;
        if (existing) {
          if (!sameSize(existing.info.size, opts.size)) {
            throw new KubikError(
              409,
              "idempotency_conflict",
              `Idempotency key "${trimmedKey}" was already used with a different size`,
              false,
            );
          }
          if (!sameImage(existing.info.image, opts.image)) {
            throw new KubikError(
              409,
              "idempotency_conflict",
              `Idempotency key "${trimmedKey}" was already used with a different image`,
              false,
            );
          }
          if (!sameRequire(existing.info.require, require)) {
            throw new KubikError(
              409,
              "idempotency_conflict",
              `Idempotency key "${trimmedKey}" was already used with different required capabilities`,
              false,
            );
          }
          if ((existing.envHash ?? undefined) !== (envHash ?? undefined)) {
            throw new KubikError(
              409,
              "idempotency_conflict",
              `Idempotency key "${trimmedKey}" was already used with different env or secrets`,
              false,
            );
          }
          return buildSessionHandle(existing, {
            recoverSecrets: opts.recoverSecrets,
          });
        }
      }

      const hasSessionByok = hasExplicitByokInput(opts.byok);
      const sessionCreds: ProviderCredentials | undefined = hasSessionByok
        ? { ...opts.byok, byokOnly: true }
        : state.credentials;
      const trackPendingCleanup: TrackPendingCleanup = (cleanup, meta) =>
        state.pendingCleanups.track(
          cleanup,
          collectStandaloneSecrets(sessionCreds, state.env),
          meta,
        );
      const unlocked = hasSessionByok
        ? state.unlockedByokProviders(sessionCreds)
        : [];
      const unlockedSet = new Set(unlocked);

      if (hasSessionByok && opts.provider && !unlockedSet.has(opts.provider)) {
        throw new KubikError(
          403,
          "forbidden",
          `BYOK credentials for provider "${opts.provider}" are required when pinning "${opts.provider}" with opts.byok.`,
          false,
        );
      }

      if (
        opts.provider &&
        !providerSupportsSessions({ providerId: opts.provider })
      ) {
        const target = state
          .routingSnapshots()
          .find((p) => p.providerId === opts.provider);
        throw new KubikError(
          422,
          "no_provider",
          `Provider "${target?.name ?? opts.provider}" does not support Sessions`,
          false,
        );
      }

      const routingSnapshots = state
        .routingSnapshots(hasSessionByok ? sessionCreds : undefined)
        .filter(
          (p) =>
            providerSupportsSessions(p) &&
            (!hasSessionByok || unlockedSet.has(p.providerId)),
        );
      const detailsPool = state
        .routingSnapshots()
        .filter(providerSupportsSessions);

      // Size, image and capability filters combine: each check runs over the
      // Providers the earlier filters left, so the error names the filter that
      // empties the pool.
      const sizeUnsupported = findSizeUnsupported({
        pool: routingSnapshots,
        size: opts.size,
        byokProviders: unlocked,
        pinned: opts.provider ?? null,
      });
      if (sizeUnsupported) {
        throw sizeUnsupportedError(sizeUnsupported);
      }

      const imageUnsupported = findImageUnsupported({
        pool: narrowPoolBySizeAndImage(routingSnapshots, { size: opts.size }),
        image: opts.image,
        byokProviders: unlocked,
        pinned: opts.provider ?? null,
        detailsPool,
      });
      if (imageUnsupported) {
        throw imageUnsupportedError(imageUnsupported);
      }

      const capabilitiesUnsupported = findCapabilitiesUnsupported({
        pool: narrowPoolBySizeAndImage(routingSnapshots, {
          size: opts.size,
          image: opts.image,
        }),
        require,
        byokProviders: unlocked,
        pinned: opts.provider ?? null,
        detailsPool,
      });
      if (capabilitiesUnsupported) {
        throw capabilitiesUnsupportedError(capabilitiesUnsupported);
      }

      const preview = computeRoutePreview({
        providers: routingSnapshots,
        policy: {
          strategy: opts.policy ?? state.policy.strategy,
          chain: state.policy.chain,
          quickFallbackMs: state.policy.quickFallbackMs,
        },
        pinnedProvider: opts.provider ?? null,
        size: opts.size,
        image: opts.image,
        require,
        byokProviders: hasSessionByok ? unlocked : undefined,
      });

      if (preview.candidates.length === 0) {
        throw new KubikError(503, "no_eligible_provider", preview.reason, true);
      }

      const ttlSeconds = clampSessionTtl(opts.ttlSeconds);
      const now = Date.now();
      const sessionId = state.nextId("sess");
      const candidates = preview.candidates.map((c) => c.providerId);
      const pendingTimeoutKills: Array<Promise<void>> = [];

      const bootController = new AbortController();
      state.bootAbortControllers.add(bootController);
      const onCallerAbort = () => {
        bootController.abort();
      };
      opts.signal?.addEventListener("abort", onCallerAbort, { once: true });

      const stored: StoredSession = {
        info: {
          _id: sessionId,
          _creationTime: now,
          source: "sdk",
          ...(opts.visibility ? { visibility: opts.visibility } : {}),
          ...(opts.size ? { size: opts.size } : {}),
          ...(normalizeRequire(require)
            ? { require: normalizeRequire(require) }
            : {}),
          ...(opts.image ? { image: opts.image } : {}),
          ...(envPayload.value.envNames.length > 0
            ? { envNames: envPayload.value.envNames }
            : {}),
          ...(envPayload.value.secretNames.length > 0
            ? { secretNames: envPayload.value.secretNames }
            : {}),
          status: "booting",
          policyUsed: opts.provider
            ? `pinned:${opts.provider}`
            : preview.strategy,
          pinnedProvider: opts.provider ?? null,
          selectedProvider: null,
          isByok: Boolean(hasSessionByok || state.credentials?.byokOnly),
          sandboxRef: null,
          bootMs: 0,
          costUsd: 0,
          settledCostUsd: null,
          costSettled: false,
          failureClass: null,
          errorMessage: null,
          cancelRequestedAt: null,
          ttlSeconds,
          ttlDeadlineAt: now + ttlSeconds * 1000,
          createdAt: now,
          readyAt: null,
          closedAt: null,
        },
        commands: [],
        commandIndex: new Map(),
        logs: [],
        leases: [],
        nextSeq: 1,
        nextCommandNumber: 1,
        byok: sessionCreds,
        sandbox: null,
        reapTimer: null,
        inFlightClose: null,
        ...(envHash !== undefined ? { envHash } : {}),
        commandEnvHashes: new Map(),
        commandRedactors: new Map(),
      };

      let lastFailure: KubikError | null = null;
      // One total create budget shared by every candidate of an image boot.
      const imageBootDeadlineAt = opts.image
        ? Date.now() + IMAGE_SESSION_CREATE_DEADLINE_MS
        : null;
      try {
        for (let idx = 0; idx < candidates.length; idx++) {
          if (bootController.signal.aborted || opts.signal?.aborted) {
            throw createAbortError();
          }
          const providerId = candidates[idx];
          const attemptNumber = idx + 1;
          const hasMore = idx < candidates.length - 1;
          const adapter = state.adapters[providerId];
          const fault = state.getFault(providerId);
          if (typeof adapter.createSessionSandbox !== "function") {
            lastFailure = new KubikError(
              501,
              "provider_setup_error",
              `Provider "${providerId}" does not support stateful sessions`,
              false,
            );
            break;
          }

          const bootStartedAt = Date.now();
          const remainingMs =
            imageBootDeadlineAt === null
              ? null
              : imageBootDeadlineAt - bootStartedAt;
          if (remainingMs !== null && remainingMs <= 0) {
            throw (
              lastFailure ??
              new KubikError(
                504,
                "provider_infra_error",
                `Session boot exceeded create deadline (${IMAGE_SESSION_CREATE_DEADLINE_MS}ms)`,
                true,
              )
            );
          }
          const createFn = adapter.createSessionSandbox.bind(adapter);
          const resolvedEntry = resolveProviderSizeEntry(
            { providerId, sizeTable: adapter.descriptor.sizeTable },
            opts.size,
          );
          const requestedSizeEntry =
            opts.size && resolvedEntry ? resolvedEntry : undefined;
          if (resolvedEntry) {
            stored.info.resources = toResources(resolvedEntry);
          }

          try {
            const sandbox = await raceCreateWithDeadline({
              providerId,
              providerName: adapter.descriptor.name,
              spec: {
                sessionId,
                ttlSeconds,
                maxTtlSeconds: HARD_SESSION_MAX_TTL_SECONDS,
                attemptNumber,
                ...(requestedSizeEntry ? { size: requestedSizeEntry } : {}),
                ...(opts.image ? { image: opts.image } : {}),
                ...(remainingMs !== null
                  ? { createTimeoutMs: remainingMs }
                  : {}),
                faultMode: fault.faultMode,
                faultSlowBootMs: fault.faultSlowBootMs,
                trackPendingCleanup,
              },
              // Image boots get a longer create deadline on every candidate and
              // no quick fallback; only an `infra` failure fails over.
              quickFallbackMs:
                remainingMs !== null
                  ? remainingMs
                  : hasMore
                    ? preview.quickFallbackMs
                    : null,
              timeoutLabel: "Session boot",
              ...(opts.image ? { deadlineLabel: "create deadline" } : {}),
              cancelSignal: bootController.signal,
              create: (specWithSignal) =>
                createFn(specWithSignal, sessionCreds),
              onTimeoutKill: (killPromise) => {
                pendingTimeoutKills.push(killPromise);
              },
            });

            if (bootController.signal.aborted || opts.signal?.aborted) {
              pendingTimeoutKills.push(sandbox.kill().catch(() => {}));
              throw createAbortError();
            }

            if (opts.image) {
              await verifyImageSessionTools({ handle: sandbox, providerId });
            }

            if (
              envPayload.value.envNames.length > 0 ||
              envPayload.value.secretNames.length > 0
            ) {
              try {
                await writeSessionEnvToSandbox(sandbox, envPayload.value);
              } catch (error) {
                // Tear the sandbox down and fail the boot attempt; the boot
                // loop classifies this as infra and can fail over.
                await sandbox.kill().catch(() => {});
                await sandbox.dispose?.().catch(() => {});
                const secretValues = Object.values(
                  envPayload.value.secrets ?? {},
                );
                if (error instanceof Error && secretValues.length > 0) {
                  const scrubbed = redactStreamText(error.message, {
                    extraSecrets: secretValues,
                  });
                  if (scrubbed !== error.message) {
                    throw new ProviderAdapterError(
                      providerId,
                      "infra",
                      scrubbed,
                      500,
                    );
                  }
                }
                throw error;
              }
            }

            const readyAt = Date.now();
            const bootMs = Math.max(1, readyAt - bootStartedAt);
            if (providerId === "smolmachines") {
              stored.providerDeadlineAt =
                bootStartedAt + HARD_SESSION_MAX_TTL_SECONDS * 1000;
            }
            const expiresAt = Math.min(
              readyAt + ttlSeconds * 1000,
              stored.providerDeadlineAt ?? Infinity,
            );
            const lease: SandboxLeaseInfo = {
              _id: `${sessionId}_lease_${attemptNumber}`,
              _creationTime: readyAt,
              ownerKind: "session",
              sessionId,
              providerId,
              sandboxRef: sandbox.nativeId,
              status: "active",
              createdAt: readyAt,
              expiresAt,
              reapedAt: null,
            };

            stored.sandbox = sandbox;
            stored.leases.push(lease);
            stored.info.status = "ready";
            stored.info.selectedProvider = providerId;
            stored.info.sandboxRef = sandbox.nativeId;
            stored.info.bootMs = bootMs;
            stored.info.readyAt = readyAt;
            stored.info.ttlDeadlineAt = expiresAt;

            state.adjustLeases(providerId, 1);
            state.recordSuccess(providerId, bootMs, 0, {
              skipMetrics:
                Boolean(sessionCreds?.byokOnly) || fault.faultMode !== "none",
            });
            state.sessions.set(sessionId, stored);
            state.pruneSessions();
            if (trimmedKey) {
              state.idempotency.set(`session:${trimmedKey}`, sessionId);
            }
            scheduleReapTimer(stored);
            appendSessionLog(
              stored,
              "system",
              `Session ready on ${adapter.descriptor.name}`,
            );
            return buildSessionHandle(stored, {
              recoverSecrets: opts.recoverSecrets,
            });
          } catch (error) {
            if (
              bootController.signal.aborted ||
              opts.signal?.aborted ||
              isAbortError(error)
            ) {
              throw createAbortError();
            }
            const failureClass: FailureClass =
              error instanceof ProviderAdapterError
                ? error.failureClass
                : "infra";
            const kubikErr = toKubikError(error);
            lastFailure = kubikErr;

            if (failureClass === "infra") {
              state.recordInfraFailure(providerId, {
                skipCooldown:
                  Boolean(sessionCreds?.byokOnly) || fault.faultMode !== "none",
              });
            }
            if (failureClass !== "infra" || !hasMore) {
              throw kubikErr;
            }
          }
        }
      } finally {
        state.bootAbortControllers.delete(bootController);
        opts.signal?.removeEventListener("abort", onCallerAbort);
        if (pendingTimeoutKills.length > 0) {
          if (bootController.signal.aborted || opts.signal?.aborted) {
            for (const killPromise of pendingTimeoutKills) {
              const tracked = killPromise
                .catch(() => {})
                .finally(() => {
                  state.pendingBackgroundKills.delete(tracked);
                });
              state.pendingBackgroundKills.add(tracked);
            }
          } else {
            await Promise.allSettled(pendingTimeoutKills);
          }
        }
      }

      throw (
        lastFailure ??
        new KubikError(
          503,
          "provider_infra_error",
          "All configured providers failed to boot session",
          true,
        )
      );
    },

    async get(
      sessionId: string,
      opts?: {
        afterSeq?: number;
        byok?: SessionByokCredentials;
        signal?: AbortSignal;
      },
    ): Promise<SessionDetail> {
      throwIfAborted(opts?.signal);
      const stored = requireStoredSession(sessionId);
      return buildSessionDetail(stored, opts?.afterSeq);
    },

    async attach(
      sessionId: string,
      opts?: SessionAttachOptions,
    ): Promise<SessionHandle> {
      throwIfAborted(opts?.signal);
      const stored = requireStoredSession(sessionId);
      return buildSessionHandle(stored, {
        recoverSecrets: opts?.recoverSecrets,
      });
    },

    async list(opts?: {
      limit?: number;
      signal?: AbortSignal;
    }): Promise<SessionInfo[]> {
      throwIfAborted(opts?.signal);
      const all = [...state.sessions.values()]
        .map((s) => ({ ...s.info }))
        .sort((a, b) => b.createdAt - a.createdAt);
      if (opts?.limit !== undefined) {
        const limit = Math.max(0, Math.floor(opts.limit));
        return all.slice(0, limit);
      }
      return all;
    },

    async close(
      sessionId: string,
      opts?: { byok?: SessionByokCredentials; signal?: AbortSignal },
    ): Promise<SessionCloseResult> {
      throwIfAborted(opts?.signal);
      const stored = requireStoredSession(sessionId);
      return await terminateSession(stored, "closed");
    },

    async kill(
      sessionId: string,
      opts?: { byok?: SessionByokCredentials; signal?: AbortSignal },
    ): Promise<SessionCloseResult> {
      throwIfAborted(opts?.signal);
      const stored = requireStoredSession(sessionId);
      return await terminateSession(stored, "killed");
    },
  };
}
