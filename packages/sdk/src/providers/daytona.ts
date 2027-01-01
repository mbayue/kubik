import {
  assertHttpsPreviewUrl,
  assertPreviewPort,
  isPreviewAbortError,
  throwIfPreviewAborted,
  assertRemoteRegularFileProbeWithinLimit,
  buildRemoteRegularFileSizeProbeCommand,
  resolveSessionPreviewTtlSeconds,
  IMAGE_SESSION_CREATE_DEADLINE_MS,
  previewUnsupportedError,
  ProviderAdapterError,
  reclassifySizeRejection,
  type AdapterPreviewUrlOptions,
  type DetachedPollOptions,
  type DetachedPollResult,
  type DetachedStartResult,
  type ExecOptions,
  type ExecResult,
  type PreviewUrl,
  type ProviderCredentials,
  type ProviderDescriptor,
  type SandboxCreateSpec,
  type SandboxHandle,
  type SandboxProviderAdapter,
  type SessionCreateSpec,
  type SessionExecOptions,
  type SessionSandboxHandle,
} from "./adapter.js";
import { assertSafeSandboxPath, shellQuote } from "./archive.js";
import {
  buildBoundedLogSlicePollCommand,
  buildDetachedLogCleanupCommand,
  buildProcessGroupKillCommand,
  detachedLogDirForToken,
  downloadGuestArchive,
  guestPgidFile,
  parseBoundedLogSliceOutput,
  sanitizeDetachedLogToken,
  uploadGuestArchive,
  wrapDetachedCommandWithLogFiles,
  wrapWithProcessGroup,
} from "./guestExec.js";
import { PROVIDER_CATALOG } from "./catalog.js";
import { getDefaultProcessEnv, type ProviderEnv } from "./env.js";
import {
  createDaytonaRestClient,
  type DaytonaFetch,
  type DaytonaSessionLogsFollow,
} from "./daytonaRest.js";
import { composeAbortSignal } from "./restClient.js";
import {
  observeCleanupReport,
  reconcileFailedCreate,
  type LateCreate,
  followUpFinalReport,
  type MissedDelete,
} from "./failedCreateReconciliation.js";
import { decodeUtf8BoundarySafe } from "./utf8.js";

export type { DaytonaFetch, DaytonaSessionLogsFollow };

export const DAYTONA_DESCRIPTOR: ProviderDescriptor = PROVIDER_CATALOG.find(
  (p) => p.id === "daytona",
)!;

export interface DaytonaProcessLike {
  executeCommand(
    command: string,
    cwd?: string,
    env?: Record<string, string>,
    timeout?: number,
    opts?: { signal?: AbortSignal },
  ): Promise<{
    exitCode: number;
    result: string;
    artifacts?: { stdout?: string };
  }>;
  createSession?(sessionId: string, signal?: AbortSignal): Promise<void>;
  executeSessionCommand?(
    sessionId: string,
    req: { command: string; runAsync?: boolean },
    timeout?: number,
    signal?: AbortSignal,
  ): Promise<{
    cmdId?: string;
    stdout?: string;
    stderr?: string;
    exitCode?: number;
  }>;
  getSessionCommandLogs?(
    sessionId: string,
    commandId: string,
    onStdout?: (chunk: string) => void,
    onStderr?: (chunk: string) => void,
    follow?: DaytonaSessionLogsFollow,
  ): Promise<void | {
    output?: string;
    stdout?: string;
    stderr?: string;
  }>;
  getSessionCommand?(
    sessionId: string,
    commandId: string,
    signal?: AbortSignal,
  ): Promise<{ exitCode?: number }>;
  deleteSession?(sessionId: string): Promise<void>;
}

export interface DaytonaFsLike {
  downloadFile(
    remotePath: string,
    signal?: AbortSignal,
  ): Promise<Uint8Array | ArrayBuffer | string>;
  uploadFile?(
    file: Uint8Array,
    remotePath: string,
    timeout?: number,
  ): Promise<void>;
  createFolder?(path: string, mode: string): Promise<void>;
}

export interface DaytonaSandboxLike {
  id: string;
  labels?: Record<string, string>;
  /** Allocation the API reported for the sandbox, in vCPU and GiB. */
  cpu?: number;
  memory?: number;
  process: DaytonaProcessLike;
  fs: DaytonaFsLike;
  setTtl?(ttlMinutes: number): Promise<void>;
  refreshActivity?(): Promise<void>;
  setPublic?(isPublic: boolean, signal?: AbortSignal): Promise<void>;
  getPreviewLink?(
    port: number,
    signal?: AbortSignal,
  ): Promise<{ url: string; token?: string }>;
  getSignedPreviewUrl?(
    port: number,
    expiresInSeconds?: number,
    signal?: AbortSignal,
  ): Promise<{ url: string; token?: string }>;
  delete(timeout?: number, wait?: boolean): Promise<void>;
}

export interface DaytonaClientLike {
  create(
    params?: {
      name?: string;
      labels?: Record<string, string>;
      snapshot?: string;
      image?: string;
      resources?: { cpu: number; memory: number };
      autoStopInterval?: number;
      autoDeleteInterval?: number;
      ttlMinutes?: number;
      ephemeral?: boolean;
    },
    options?: { timeout?: number },
  ): Promise<DaytonaSandboxLike>;
  get(sandboxIdOrName: string): Promise<DaytonaSandboxLike>;
  list(query?: {
    labels?: Record<string, string>;
  }): AsyncIterable<DaytonaSandboxLike>;
}

export type DaytonaClientFactory = (
  apiKey: string,
  opts?: { fetcher?: DaytonaFetch },
) => Promise<DaytonaClientLike>;

const DAYTONA_SIZE_SNAPSHOTS = [
  { name: "daytona-small", vcpu: 1, memoryGb: 1 },
  { name: "daytona-medium", vcpu: 2, memoryGb: 4 },
  { name: "daytona-large", vcpu: 4, memoryGb: 8 },
] as const;

function resolveDaytonaSizeSnapshot(
  size: SandboxCreateSpec["size"],
): string | undefined {
  if (!size) return undefined;
  const snapshot = DAYTONA_SIZE_SNAPSHOTS.find(
    (candidate) =>
      candidate.vcpu >= size.vcpu && candidate.memoryGb >= size.memoryGb,
  );
  if (!snapshot) {
    throw new ProviderAdapterError(
      "daytona",
      "infra",
      `No Daytona snapshot provides ${size.vcpu} vCPU / ${size.memoryGb} GiB`,
      400,
    );
  }
  return snapshot.name;
}

function extractHttpStatus(err: unknown): number | undefined {
  if (!err || typeof err !== "object") return undefined;
  const record = err as Record<string, unknown>;
  if (typeof record.statusCode === "number") return record.statusCode;
  if (typeof record.status === "number") return record.status;
  if (record.response && typeof record.response === "object") {
    const resp = record.response as Record<string, unknown>;
    if (typeof resp.status === "number") return resp.status;
  }
  const message = typeof record.message === "string" ? record.message : "";
  const match = /\b(?:HTTP|status(?:\s+code)?|failed with)\s+(\d{3})\b/i.exec(
    message,
  );
  return match ? Number(match[1]) : undefined;
}

/**
 * A not-found reply is the only download failure that means the target file
 * is gone: the REST transport derives it from a 404 status, and alternative
 * transports name the error after the vendor SDK's `DaytonaNotFoundError`.
 */
function isDaytonaNotFoundReply(err: unknown): boolean {
  if (extractHttpStatus(err) === 404) return true;
  const record =
    err && typeof err === "object" ? (err as Record<string, unknown>) : {};
  return typeof record.name === "string" && /not\s*found/i.test(record.name);
}

export function classifyDaytonaError(err: unknown): ProviderAdapterError {
  if (err instanceof ProviderAdapterError) {
    return err;
  }

  const record =
    err && typeof err === "object" ? (err as Record<string, unknown>) : {};
  const errorName =
    typeof record.name === "string"
      ? record.name
      : typeof (err as { constructor?: { name?: string } })?.constructor
            ?.name === "string"
        ? (err as { constructor: { name: string } }).constructor.name
        : "";
  const message =
    err instanceof Error
      ? err.message
      : typeof record.message === "string"
        ? record.message
        : String(err);
  const status = extractHttpStatus(err);

  if (
    status === 408 ||
    errorName === "DaytonaProcessExecutionTimeoutError" ||
    /timed?\s*out/i.test(message)
  ) {
    return new ProviderAdapterError("daytona", "infra", message, 408);
  }

  if (
    status === 402 ||
    status === 429 ||
    (status !== undefined && status >= 500)
  ) {
    return new ProviderAdapterError("daytona", "infra", message, status);
  }

  if (
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 422
  ) {
    return new ProviderAdapterError("daytona", "setup", message, status);
  }

  return new ProviderAdapterError("daytona", "infra", message, status);
}

function resolveDaytonaCredentials(
  creds: ProviderCredentials | undefined,
  env: ProviderEnv,
): { apiKey: string } | undefined {
  const fromCreds = creds?.daytonaApiKey?.trim();
  if (fromCreds) {
    return { apiKey: fromCreds };
  }
  // A byok-only caller never falls back to the shared env key, so no request
  // is ever sent with a key its caller did not supply.
  if (creds?.byokOnly) return undefined;
  const fromEnv = env.DAYTONA_API_KEY?.trim();
  return fromEnv ? { apiKey: fromEnv } : undefined;
}

/**
 * The default client is the pure REST transport: no optional peer, the
 * control plane pinned to `https://app.daytona.io/api`, and the API key
 * attached only to that origin and to a validated toolbox proxy URL.
 */
async function defaultDaytonaClientFactory(
  apiKey: string,
  opts?: { fetcher?: DaytonaFetch },
): Promise<DaytonaClientLike> {
  return createDaytonaRestClient(apiKey, { fetcher: opts?.fetcher });
}

const daytonaTextEncoder = new TextEncoder();

function decodeDownloadedBytes(
  data: Uint8Array | ArrayBuffer | string,
): string {
  if (typeof data === "string") return data;
  const bytes = data instanceof ArrayBuffer ? new Uint8Array(data) : data;
  return new TextDecoder().decode(bytes);
}

function toRawBytes(data: Uint8Array | ArrayBuffer | string): Uint8Array {
  if (typeof data === "string") return daytonaTextEncoder.encode(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
}

function wrapCommandWithCwd(command: string, cwd?: string): string {
  if (!cwd?.trim()) return command;
  const safeCwd = assertSafeSandboxPath(cwd);
  return `cd ${shellQuote(safeCwd)} && (\n${command}\n)`;
}

/**
 * Wraps `command` so the remote POSIX shell records the process-group leader
 * PID into `pgidFile` before running it, removes the file on normal exit, and
 * propagates the command's exact exit code.
 *
 * The canonical implementation lives in `guestExec.js`; this module keeps
 * re-exporting it because `@kubik-dev/sdk/providers/daytona` consumers import
 * it from here.
 */
export { wrapWithProcessGroup };

/**
 * Terminates the remote process group recorded in `pgidFile` with `TERM` and
 * then `KILL`, through the dash-safe process-group targets, and always
 * removes the file. Bounded to 5 seconds and error-swallowed so a dead
 * sandbox never masks the original timeout error.
 */
async function killProcessGroup(
  sbx: DaytonaSandboxLike,
  pgidFile: string,
  logDir?: string,
): Promise<void> {
  const cleanupLog = logDir
    ? `\n${buildDetachedLogCleanupCommand(logDir)}`
    : "";
  const killScript = `${buildProcessGroupKillCommand({ pidFile: pgidFile })}${cleanupLog}`;
  await sbx.process
    .executeCommand(killScript, undefined, undefined, 5)
    .catch(() => {});
}

function buildDaytonaSessionHandle(
  sandbox: DaytonaSandboxLike,
): SessionSandboxHandle {
  const execForeground = async (
    command: string,
    opts: SessionExecOptions,
  ): Promise<ExecResult> => {
    const wrappedCommand = wrapCommandWithCwd(command, opts.cwd);
    if (
      (opts.onStdout || opts.onStderr) &&
      typeof sandbox.process.createSession === "function" &&
      typeof sandbox.process.executeSessionCommand === "function" &&
      typeof sandbox.process.getSessionCommandLogs === "function" &&
      typeof sandbox.process.getSessionCommand === "function"
    ) {
      return await execViaSession(sandbox, wrappedCommand, opts);
    }
    return await execViaCommandFallback(sandbox, wrappedCommand, opts);
  };

  return {
    nativeId: sandbox.id,

    exec: execForeground,

    async startDetached(
      command: string,
      opts?: { cwd?: string; cmdId?: string },
    ): Promise<DetachedStartResult> {
      const proc = sandbox.process;
      if (
        typeof proc.createSession !== "function" ||
        typeof proc.executeSessionCommand !== "function"
      ) {
        throw new ProviderAdapterError(
          "daytona",
          "setup",
          "Daytona SDK session API is unavailable",
          501,
        );
      }

      const token = (opts?.cmdId ?? globalThis.crypto.randomUUID())
        .replace(/[^a-zA-Z0-9_-]/g, "")
        .slice(0, 24);
      const daytonaSessId = `kubik-${token}-${globalThis.crypto.randomUUID().slice(0, 8)}`;
      const pgidFile = guestPgidFile(daytonaSessId);

      try {
        const logToken = sanitizeDetachedLogToken(
          opts?.cmdId
            ? `${opts.cmdId}-${globalThis.crypto.randomUUID().slice(0, 8)}`
            : undefined,
        );
        const logDir = detachedLogDirForToken(logToken);
        const wrappedCommand = wrapDetachedCommandWithLogFiles(
          wrapCommandWithCwd(command, opts?.cwd),
          logDir,
        );
        await proc.createSession(daytonaSessId);
        const executed = await proc.executeSessionCommand(
          daytonaSessId,
          {
            command: wrapWithProcessGroup(wrappedCommand, pgidFile),
            runAsync: true,
          },
          0,
        );
        const cmdId = executed.cmdId?.trim();
        if (!cmdId) {
          throw new ProviderAdapterError(
            "daytona",
            "infra",
            "Daytona did not return a session command id",
            500,
          );
        }
        return {
          remoteCommandRef: `${daytonaSessId}::${cmdId}::log=${logToken}`,
        };
      } catch (error) {
        await proc.deleteSession?.(daytonaSessId).catch(() => {});
        throw classifyDaytonaError(error);
      }
    },

    async pollDetached(
      remoteCommandRef: string,
      opts: DetachedPollOptions,
    ): Promise<DetachedPollResult> {
      const sep = remoteCommandRef.indexOf("::");
      if (sep <= 0) {
        return {
          status: "lost",
          stdoutChunk: "",
          stderrChunk: "",
          nextStdoutOffset: opts.stdoutOffset,
          nextStderrOffset: opts.stderrOffset,
        };
      }
      const daytonaSessId = remoteCommandRef.slice(0, sep);
      const rest = remoteCommandRef.slice(sep + 2);
      const logMarker = rest.lastIndexOf("::log=");
      const cmdId = logMarker > 0 ? rest.slice(0, logMarker) : rest;
      const logToken = logMarker > 0 ? rest.slice(logMarker + 6) : "";
      if (!daytonaSessId || !cmdId) {
        return {
          status: "lost",
          stdoutChunk: "",
          stderrChunk: "",
          nextStdoutOffset: opts.stdoutOffset,
          nextStderrOffset: opts.stderrOffset,
        };
      }
      const proc = sandbox.process;

      try {
        if (logToken) {
          const logDir = detachedLogDirForToken(logToken);
          // Query status before slicing logs so an exit observed here
          // guarantees the log file already holds all final bytes.
          const cmdInfo = await proc.getSessionCommand!(daytonaSessId, cmdId);
          const sliceRes = await proc.executeCommand(
            buildBoundedLogSlicePollCommand(
              logDir,
              opts.stdoutOffset,
              opts.stderrOffset,
              opts.maxBytes,
            ),
            undefined,
            undefined,
            15,
          );
          if (sliceRes.exitCode !== 0) {
            throw new ProviderAdapterError(
              "daytona",
              "infra",
              "Failed to read detached command logs",
              502,
            );
          }
          const cmdExited = cmdInfo.exitCode !== undefined;
          let parsed: ReturnType<typeof parseBoundedLogSliceOutput>;
          try {
            parsed = parseBoundedLogSliceOutput(
              sliceRes.result ?? sliceRes.artifacts?.stdout ?? "",
              {
                stdoutOffset: opts.stdoutOffset,
                stderrOffset: opts.stderrOffset,
                cmdExited,
              },
            );
          } catch (parseErr) {
            throw new ProviderAdapterError(
              "daytona",
              "infra",
              parseErr instanceof Error
                ? parseErr.message
                : "Failed to parse detached command logs",
              502,
            );
          }
          if (parsed.fullyDrained) {
            await Promise.allSettled([
              proc.deleteSession?.(daytonaSessId),
              proc.executeCommand(
                buildDetachedLogCleanupCommand(logDir),
                undefined,
                undefined,
                15,
              ),
            ]);
            return {
              status: "exited",
              exitCode: cmdInfo.exitCode ?? 0,
              stdoutChunk: parsed.stdoutChunk,
              stderrChunk: parsed.stderrChunk,
              nextStdoutOffset: parsed.nextStdoutOffset,
              nextStderrOffset: parsed.nextStderrOffset,
            };
          }
          return {
            status: "running",
            stdoutChunk: parsed.stdoutChunk,
            stderrChunk: parsed.stderrChunk,
            nextStdoutOffset: parsed.nextStdoutOffset,
            nextStderrOffset: parsed.nextStderrOffset,
          };
        }

        const [cmdInfo, logsRaw] = await Promise.all([
          proc.getSessionCommand!(daytonaSessId, cmdId),
          (
            proc.getSessionCommandLogs as unknown as (
              s: string,
              c: string,
            ) => Promise<{ output?: string; stdout?: string; stderr?: string }>
          )(daytonaSessId, cmdId),
        ]);

        const fullStdout = daytonaTextEncoder.encode(
          logsRaw?.stdout ?? logsRaw?.output ?? "",
        );
        const fullStderr = daytonaTextEncoder.encode(logsRaw?.stderr ?? "");

        const stdoutSliceEnd = Math.min(
          fullStdout.length,
          opts.stdoutOffset + opts.maxBytes,
        );
        const stderrSliceEnd = Math.min(
          fullStderr.length,
          opts.stderrOffset + opts.maxBytes,
        );

        const stdoutSlice = fullStdout.subarray(
          opts.stdoutOffset,
          stdoutSliceEnd,
        );
        const stderrSlice = fullStderr.subarray(
          opts.stderrOffset,
          stderrSliceEnd,
        );

        const hasMoreStdout = stdoutSliceEnd < fullStdout.length;
        const hasMoreStderr = stderrSliceEnd < fullStderr.length;
        const cmdExited = cmdInfo.exitCode !== undefined;

        const outDecoded = decodeUtf8BoundarySafe(
          stdoutSlice,
          cmdExited && !hasMoreStdout,
        );
        const errDecoded = decodeUtf8BoundarySafe(
          stderrSlice,
          cmdExited && !hasMoreStderr,
        );

        const nextStdoutOffset = opts.stdoutOffset + outDecoded.consumedBytes;
        const nextStderrOffset = opts.stderrOffset + errDecoded.consumedBytes;
        const fullyDrained =
          cmdExited &&
          nextStdoutOffset >= fullStdout.length &&
          nextStderrOffset >= fullStderr.length;

        if (fullyDrained) {
          await proc.deleteSession?.(daytonaSessId).catch(() => {});
          return {
            status: "exited",
            exitCode: cmdInfo.exitCode ?? 0,
            stdoutChunk: outDecoded.text,
            stderrChunk: errDecoded.text,
            nextStdoutOffset,
            nextStderrOffset,
          };
        }

        return {
          status: "running",
          stdoutChunk: outDecoded.text,
          stderrChunk: errDecoded.text,
          nextStdoutOffset,
          nextStderrOffset,
        };
      } catch (error) {
        const classified = classifyDaytonaError(error);
        if (classified.status === 404) {
          return {
            status: "lost",
            stdoutChunk: "",
            stderrChunk: "",
            nextStdoutOffset: opts.stdoutOffset,
            nextStderrOffset: opts.stderrOffset,
          };
        }
        throw classified;
      }
    },

    async killDetached(remoteCommandRef: string): Promise<void> {
      const sep = remoteCommandRef.indexOf("::");
      const daytonaSessId =
        sep > 0 ? remoteCommandRef.slice(0, sep) : remoteCommandRef;
      const logMarker = remoteCommandRef.lastIndexOf("::log=");
      const logToken =
        logMarker > 0 ? remoteCommandRef.slice(logMarker + 6) : "";
      if (!daytonaSessId) return;
      try {
        await killProcessGroup(
          sandbox,
          guestPgidFile(daytonaSessId),
          logToken ? detachedLogDirForToken(logToken) : undefined,
        );
        await sandbox.process.deleteSession?.(daytonaSessId);
      } catch (error) {
        const classified = classifyDaytonaError(error);
        if (classified.status === 404) return;
        throw classified;
      }
    },

    async writeFile(path: string, bytes: Uint8Array): Promise<void> {
      const safePath = assertSafeSandboxPath(path);
      const lastSlash = safePath.lastIndexOf("/");
      const parentDir = lastSlash > 0 ? safePath.slice(0, lastSlash) : "/";

      try {
        if (parentDir && parentDir !== "/" && sandbox.fs.createFolder) {
          await sandbox.fs.createFolder(parentDir, "0755").catch(() => {});
        }
        if (typeof sandbox.fs.uploadFile === "function") {
          await sandbox.fs.uploadFile(bytes, safePath);
          return;
        }
        throw new ProviderAdapterError(
          "daytona",
          "setup",
          "Daytona fs.uploadFile is unavailable",
          501,
        );
      } catch (error) {
        throw classifyDaytonaError(error);
      }
    },

    async readFile(path: string, maxBytes: number): Promise<Uint8Array> {
      const safePath = assertSafeSandboxPath(path);
      try {
        const sizeRes = await sandbox.process.executeCommand(
          buildRemoteRegularFileSizeProbeCommand(shellQuote(safePath)),
          undefined,
          undefined,
          15,
        );
        assertRemoteRegularFileProbeWithinLimit(
          {
            exitCode: sizeRes.exitCode,
            stdout: sizeRes.result ?? sizeRes.artifacts?.stdout,
          },
          maxBytes,
          "daytona",
        );
        const raw = await sandbox.fs.downloadFile(safePath);
        const bytes = toRawBytes(raw);
        if (bytes.byteLength > maxBytes) {
          throw new ProviderAdapterError(
            "daytona",
            "setup",
            `Remote file exceeds ${maxBytes} bytes limit`,
            413,
          );
        }
        return bytes;
      } catch (error) {
        throw classifyDaytonaError(error);
      }
    },

    async uploadArchive(dir: string, tarGzBytes: Uint8Array): Promise<void> {
      if (typeof sandbox.fs.uploadFile !== "function") {
        throw new ProviderAdapterError(
          "daytona",
          "setup",
          "Daytona fs.uploadFile is unavailable",
          501,
        );
      }
      await uploadGuestArchive({
        providerId: "daytona",
        dir,
        tarGzBytes,
        writeBytes: (path, bytes) => sandbox.fs.uploadFile!(bytes, path),
        exec: execForeground,
        timeoutSeconds: 60,
      });
    },

    async downloadArchive(dir: string, maxBytes: number): Promise<Uint8Array> {
      try {
        return await downloadGuestArchive({
          providerId: "daytona",
          dir,
          maxBytes,
          exec: execForeground,
          readBytes: async (path) =>
            toRawBytes(await sandbox.fs.downloadFile(path)),
          timeoutSeconds: 60,
        });
      } catch (error) {
        if (error instanceof ProviderAdapterError) throw error;
        throw classifyDaytonaError(error);
      }
    },

    async renewTtl(
      ttlSeconds: number,
    ): Promise<{ providerRenewed: boolean; note?: string }> {
      const ttlMinutes = Math.max(1, Math.ceil(ttlSeconds / 60));
      try {
        await sandbox.refreshActivity?.();
        await sandbox.setTtl?.(ttlMinutes);
        return {
          providerRenewed: typeof sandbox.setTtl === "function",
          note: `Daytona TTL renewed to ${ttlMinutes}m`,
        };
      } catch (error) {
        throw classifyDaytonaError(error);
      }
    },

    async getPreviewUrl(
      port: number,
      opts?: AdapterPreviewUrlOptions,
    ): Promise<PreviewUrl> {
      const validPort = assertPreviewPort("daytona", port);
      const access = opts?.access ?? "auto";
      try {
        const now = Date.now();
        const ttlSeconds = resolveSessionPreviewTtlSeconds(
          "daytona",
          opts,
          now,
        );
        if (access === "public") {
          if (
            typeof sandbox.setPublic !== "function" ||
            typeof sandbox.getPreviewLink !== "function"
          ) {
            throw previewUnsupportedError(
              "daytona",
              "Daytona SDK public preview API is unavailable",
            );
          }
          throwIfPreviewAborted(opts?.signal);
          // The signal rides with each request, so an abort ends the
          // in-flight request instead of only landing between the steps.
          await sandbox.setPublic(true, opts?.signal);
          throwIfPreviewAborted(opts?.signal);
          const link = await sandbox.getPreviewLink(validPort, opts?.signal);
          return {
            url: assertHttpsPreviewUrl("daytona", link.url),
            expiresAt: null,
            access: "public",
            port: validPort,
          };
        }
        if (typeof sandbox.getSignedPreviewUrl !== "function") {
          throw previewUnsupportedError(
            "daytona",
            "Daytona SDK signed preview API is unavailable",
          );
        }
        throwIfPreviewAborted(opts?.signal);
        const signed = await sandbox.getSignedPreviewUrl(
          validPort,
          ttlSeconds,
          opts?.signal,
        );
        return {
          url: assertHttpsPreviewUrl("daytona", signed.url),
          expiresAt: now + ttlSeconds * 1000,
          access: "signed",
          port: validPort,
        };
      } catch (error) {
        if (isPreviewAbortError(error)) throw error;
        const status = extractHttpStatus(error);
        if (
          !(error instanceof ProviderAdapterError) &&
          (status === 422 || status === 501)
        ) {
          throw previewUnsupportedError(
            "daytona",
            "Daytona refused preview access",
          );
        }
        throw classifyDaytonaError(error);
      }
    },

    async kill(): Promise<void> {
      try {
        await sandbox.delete();
      } catch (error) {
        const classified = classifyDaytonaError(error);
        if (classified.status === 404) return;
        throw classified;
      }
    },
  };
}

/** Bounded delays between failed-create lookup retries, matching Daytona's list-index lag. */
const DAYTONA_RECONCILE_RETRY_DELAYS_MS = [500, 1_000] as const;
const DAYTONA_RECONCILE_MAX_ATTEMPTS = 3;

/** Obvious setup failures: an orphan from this create cannot exist, so do not retry. */
function isDaytonaSetupStatus(status: number | undefined): boolean {
  return status === 400 || status === 401 || status === 403;
}

async function createDaytonaSandbox(
  client: DaytonaClientLike,
  tag: string,
  create: () => Promise<DaytonaSandboxLike>,
  spec: SandboxCreateSpec | SessionCreateSpec,
  apiKey: string,
  sleep?: (ms: number) => Promise<void>,
): Promise<DaytonaSandboxLike> {
  const signal = spec.signal;
  const cancelled = () =>
    new ProviderAdapterError(
      "daytona",
      "infra",
      "Sandbox boot cancelled on Daytona",
      499,
    );
  if (signal?.aborted) throw cancelled();

  const retry = {
    attempts: DAYTONA_RECONCILE_MAX_ATTEMPTS,
    delaysMs: DAYTONA_RECONCILE_RETRY_DELAYS_MS,
  };
  const target = `kubik-create=${tag}`;
  let lateSandbox: DaytonaSandboxLike | undefined;
  let lateDeletePromise: Promise<void> | undefined;
  const remove = (sandbox: DaytonaSandboxLike) => {
    if (sandbox === lateSandbox) {
      lateDeletePromise ??= sandbox.delete();
      return lateDeletePromise;
    }
    return sandbox.delete();
  };
  const pending = (async () => await create())();
  const reconcile = (
    lateCreate?: Promise<LateCreate<DaytonaSandboxLike>>,
    withFollowUp = false,
  ) => {
    const cleanup = reconcileFailedCreate<DaytonaSandboxLike>({
      lookup: () => client.list({ labels: { "kubik-create": tag } }),
      owns: (sandbox) =>
        sandbox === lateSandbox || sandbox.labels?.["kubik-create"] === tag,
      remove,
      describe: (sandbox) => sandbox.id,
      lateCreate,
      retry,
      wait: sleep,
    });
    // The delete a follow-up could not finish, read only after the
    // follow-up resolved, so the sandbox reference is never lost to it.
    let missedDelete: MissedDelete | undefined;
    const followUp: Promise<"settled" | "unconfirmed"> | undefined =
      withFollowUp
        ? cleanup.then(async (report) => {
            if (report.status === "settled") return "settled";
            if (lateDeletePromise) {
              try {
                await lateDeletePromise;
                return "settled";
              } catch (error) {
                missedDelete = { target: lateSandbox?.id, error };
                return "unconfirmed";
              }
            }
            try {
              const sandbox = await pending;
              lateSandbox = sandbox;
              await remove(sandbox);
              return "settled";
            } catch (error) {
              // A create failure names nothing; only a failed delete leaves a
              // reference a retry can target.
              if (lateSandbox !== undefined) {
                missedDelete = { target: lateSandbox.id, error };
              }
              return "unconfirmed";
            }
          })
        : undefined;
    observeCleanupReport(cleanup, spec.trackPendingCleanup, [apiKey], {
      provider: "daytona",
      target,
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
    const sandbox = await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        const interrupt = (error: ProviderAdapterError) => {
          interruption = error;
          detach();
          const lateCreate = pending.then(
            (sandbox): LateCreate<DaytonaSandboxLike> => {
              lateSandbox = sandbox;
              return { kind: "owned", resource: sandbox };
            },
            (failure): LateCreate<DaytonaSandboxLike> => {
              if (isDaytonaSetupStatus(extractHttpStatus(failure)))
                retry.attempts = 1;
              return { kind: "failed" };
            },
          );
          // Register before returning control to the shutdown caller.
          void reconcile(lateCreate, true);
          reject(error);
        };
        onAbort = () => interrupt(cancelled());
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        if (spec.createTimeoutMs !== undefined) {
          timer = setTimeout(
            () =>
              interrupt(
                new ProviderAdapterError(
                  "daytona",
                  "infra",
                  `Daytona sandbox create exceeded ${spec.createTimeoutMs}ms`,
                  504,
                ),
              ),
            Math.max(0, spec.createTimeoutMs),
          );
        }
      }),
    ]);
    if (interruption) throw interruption;
    return sandbox;
  } catch (error) {
    detach();
    if (!interruption) {
      if (isDaytonaSetupStatus(extractHttpStatus(error))) retry.attempts = 1;
      await reconcile();
    }
    throw error;
  } finally {
    detach();
  }
}

/** A caller abort before or during a foreground exec: the exec ends at once. */
function daytonaCommandAborted(): ProviderAdapterError {
  return new ProviderAdapterError(
    "daytona",
    "infra",
    "Daytona command aborted",
    499,
  );
}

/**
 * The one fixed line a non-streaming exec reports in place of stderr when the
 * temp stderr file could not be read for any reason other than the file being
 * gone. The read's own error text is never included, because it can hold
 * secrets.
 */
export const DAYTONA_STDERR_UNREADABLE_NOTICE =
  "[kubik] command stderr could not be read from the sandbox";

async function execViaSession(
  sbx: DaytonaSandboxLike,
  command: string,
  opts: ExecOptions,
): Promise<ExecResult> {
  const startedAt = Date.now();
  // A caller that already gave up never creates the remote session.
  if (opts.signal?.aborted) throw daytonaCommandAborted();
  const sessionId = `kubik-${globalThis.crypto.randomUUID()}`;
  const pgidFile = guestPgidFile(sessionId);
  const proc = sbx.process;
  let stdout = "";
  let stderr = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sessionCreated = false;
  let commandCompleted = false;
  // The follow loop runs until this exec ends, not until its own soft
  // deadline: the composed signal stops it the moment the command exits,
  // the exec times out or the caller aborts, instead of letting it poll on
  // as an untracked background loop.
  const followAbort = new AbortController();
  const follow = composeAbortSignal(
    Number.POSITIVE_INFINITY,
    opts.signal,
    followAbort.signal,
  );

  try {
    // The caller's signal rides with each request, so an abort ends the
    // in-flight request at once. The cleanup in the finally block never
    // reuses this signal.
    await proc.createSession!(sessionId, opts.signal);
    sessionCreated = true;
    const executed = await proc.executeSessionCommand!(
      sessionId,
      {
        command: wrapWithProcessGroup(command, pgidFile),
        runAsync: true,
      },
      opts.timeoutSeconds,
      opts.signal,
    );
    const cmdId = executed.cmdId ?? "";
    const logsPromise = proc.getSessionCommandLogs!(
      sessionId,
      cmdId,
      (chunk) => {
        stdout += chunk;
        opts.onStdout?.(chunk);
      },
      (chunk) => {
        stderr += chunk;
        opts.onStderr?.(chunk);
      },
      {
        // The soft deadline still bounds a loop nothing stops, but the
        // composed signal is what normally ends it, the moment this exec does.
        followTimeoutMs: Math.max(1, opts.timeoutSeconds) * 1000 + 5_000,
        signal: follow.signal,
      },
    );

    const timeoutMs = Math.max(1, opts.timeoutSeconds) * 1000;
    const timedOut = await Promise.race([
      logsPromise.then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), timeoutMs);
      }),
    ]);

    if (timedOut) {
      logsPromise.catch(() => {});
      throw new ProviderAdapterError(
        "daytona",
        "command",
        `Daytona command timed out after ${opts.timeoutSeconds}s`,
        408,
      );
    }

    commandCompleted = true;
    const done = await proc.getSessionCommand!(sessionId, cmdId, opts.signal);
    return {
      exitCode: done.exitCode ?? 0,
      stdout,
      stderr,
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  } catch (error) {
    // A caller abort wins over whatever the interrupted follow loop or its
    // in-flight status poll reported, with the same clean 499 the fallback
    // path reports, so the raw reason a signal carries never reaches the
    // classified message.
    if (opts.signal?.aborted) throw daytonaCommandAborted();
    throw classifyDaytonaError(error);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
    // Whatever ended this exec, the follow loop is stopped at once.
    followAbort.abort();
    follow.dispose();
    // Any path that did not see the logs promise settle (local timeout, an SDK
    // 408 rejection, or a dropped connection) leaves the remote command tree
    // running, so the process group is killed before the session is deleted.
    if (!commandCompleted && sessionCreated) {
      await killProcessGroup(sbx, pgidFile);
    }
    await proc.deleteSession?.(sessionId).catch(() => {});
  }
}

async function execViaCommandFallback(
  sbx: DaytonaSandboxLike,
  command: string,
  opts: ExecOptions,
): Promise<ExecResult> {
  const startedAt = Date.now();
  const errFile = `/tmp/kubik-stderr-${globalThis.crypto.randomUUID()}`;
  const pgidFile = guestPgidFile(`exec-${globalThis.crypto.randomUUID()}`);
  // The command runs inside the same process-group wrapper the session path
  // uses, so a timeout or abort can kill the whole remote tree, with its
  // stderr parked in the temp file.
  const wrapped = `{\n${wrapWithProcessGroup(command, pgidFile)}\n} 2>${errFile}`;
  let sent = false;
  let completed = false;

  try {
    // A caller that already gave up never sends the command, so the finally
    // block below has no remote state to clean up either.
    if (opts.signal?.aborted) throw daytonaCommandAborted();
    // From here the command is on the wire, so the finally block cleans up.
    sent = true;
    // The signal rides with the exec request, so a midflight abort ends the
    // HTTP wait at once instead of leaving the client parked until the
    // daemon's own timeout; the finally block then kills the remote process
    // group before the temp stderr file is removed.
    const res = await sbx.process.executeCommand(
      wrapped,
      undefined,
      undefined,
      opts.timeoutSeconds,
      opts.signal ? { signal: opts.signal } : undefined,
    );
    completed = true;
    let stderr = "";
    try {
      // The caller's signal rides with the read, so an abort during it
      // ends the request at once instead of parking the exec on it. The
      // read runs on the file download's own budget like every download:
      // a temp stderr file can hold megabytes on a slow connection, and
      // a short limit here would swallow them as empty stderr.
      const raw = await sbx.fs.downloadFile(errFile, opts.signal);
      stderr = decodeDownloadedBytes(raw);
    } catch (error) {
      // An abort during the read is the command abort, never a missing
      // temp file.
      if (opts.signal?.aborted) throw daytonaCommandAborted();
      // Only a not-found reply means the temp file is gone (e.g., /tmp
      // deleted), so empty stderr stays reserved for that. Any other
      // read failure keeps the command's real exit code and stdout, with
      // one fixed notice in place of the stderr: the read's own error
      // text is dropped because it can hold secrets, and no infra error
      // is thrown, because the command already ran and an infra failure
      // could fail the Run over and execute it twice.
      if (!isDaytonaNotFoundReply(error)) {
        stderr = DAYTONA_STDERR_UNREADABLE_NOTICE;
      }
    }
    // An abort that raced the read is honored before any output is
    // delivered, so a caller that gave up is told so, not handed the
    // output of a command it no longer wants.
    if (opts.signal?.aborted) throw daytonaCommandAborted();

    const stdout = res.result ?? res.artifacts?.stdout ?? "";
    if (stdout) {
      opts.onStdout?.(stdout);
    }
    if (stderr) {
      opts.onStderr?.(stderr);
    }

    return {
      exitCode: res.exitCode ?? 0,
      stdout,
      stderr,
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  } catch (error) {
    // A caller abort wins over whatever the interrupted request reported,
    // the same 499 the session path reports.
    if (opts.signal?.aborted) throw daytonaCommandAborted();
    const classified = classifyDaytonaError(error);
    if (classified.status === 408) {
      throw new ProviderAdapterError(
        "daytona",
        "command",
        classified.message,
        408,
      );
    }
    throw classified;
  } finally {
    if (sent) {
      // A timeout or abort leaves the remote command tree running, so the
      // process group is killed before the temp stderr file is removed.
      if (!completed) {
        await killProcessGroup(sbx, pgidFile);
      }
      await sbx.process
        .executeCommand(
          `rm -f ${shellQuote(errFile)}`,
          undefined,
          undefined,
          15,
        )
        .catch(() => {});
    }
  }
}

export interface DaytonaAdapterOptions {
  /** Injectable delay hook for orphan-cleanup retries, so tests avoid real timers. */
  sleep?: (ms: number) => Promise<void>;
  /**
   * Injectable client seam for tests and alternative transports. The default
   * builds the pure REST client, which is why Daytona needs no optional peer.
   */
  clientFactory?: DaytonaClientFactory;
}

export function createDaytonaAdapter(
  fetcher?: DaytonaFetch,
  env: ProviderEnv = getDefaultProcessEnv(),
  opts: DaytonaAdapterOptions = {},
): SandboxProviderAdapter {
  const clientFactory: DaytonaClientFactory =
    opts.clientFactory ??
    ((apiKey: string, factoryOpts?: { fetcher?: DaytonaFetch }) =>
      defaultDaytonaClientFactory(apiKey, {
        fetcher: factoryOpts?.fetcher ?? fetcher,
      }));
  return {
    descriptor: DAYTONA_DESCRIPTOR,

    configured(creds?: ProviderCredentials): boolean {
      return Boolean(resolveDaytonaCredentials(creds, env));
    },

    async create(
      spec: SandboxCreateSpec,
      creds?: ProviderCredentials,
    ): Promise<SandboxHandle> {
      const resolved = resolveDaytonaCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "daytona",
          "setup",
          "DAYTONA_API_KEY is not configured",
          401,
        );
      }

      const client = await clientFactory(resolved.apiKey, {
        fetcher,
      });
      const createTag = globalThis.crypto.randomUUID();
      const snapshot = resolveDaytonaSizeSnapshot(spec.size);
      let sandbox: DaytonaSandboxLike;

      try {
        sandbox = await createDaytonaSandbox(
          client,
          createTag,
          () =>
            client.create({
              labels: {
                "kubik-create": createTag,
                "kubik-run": spec.runId,
                "kubik-attempt": String(spec.attemptNumber),
              },
              ...(snapshot ? { snapshot } : {}),
              autoStopInterval: 1,
              autoDeleteInterval: 1,
              ttlMinutes: Math.max(1, Math.ceil(spec.timeoutSeconds / 60)),
              ephemeral: true,
            }),
          spec,
          resolved.apiKey,
          opts.sleep,
        );
      } catch (error) {
        throw reclassifySizeRejection(
          "daytona",
          classifyDaytonaError(error),
          spec.size,
        );
      }

      return {
        nativeId: sandbox.id,
        async exec(command: string, opts: ExecOptions): Promise<ExecResult> {
          if (
            (opts.onStdout || opts.onStderr) &&
            typeof sandbox.process.createSession === "function" &&
            typeof sandbox.process.executeSessionCommand === "function" &&
            typeof sandbox.process.getSessionCommandLogs === "function" &&
            typeof sandbox.process.getSessionCommand === "function"
          ) {
            return await execViaSession(sandbox, command, opts);
          }
          return await execViaCommandFallback(sandbox, command, opts);
        },
        async kill(): Promise<void> {
          try {
            await sandbox.delete();
          } catch (error) {
            const classified = classifyDaytonaError(error);
            if (classified.status === 404) return;
            throw classified;
          }
        },
      };
    },

    async killByRef(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<void> {
      const resolved = resolveDaytonaCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "daytona",
          "setup",
          "DAYTONA_API_KEY is not configured",
          401,
        );
      }

      const client = await clientFactory(resolved.apiKey, {
        fetcher,
      });
      try {
        const sandbox = await client.get(sandboxRef);
        await sandbox.delete();
      } catch (error) {
        const classified = classifyDaytonaError(error);
        if (classified.status === 404) {
          return;
        }
        throw classified;
      }
    },

    async createSessionSandbox(
      spec: SessionCreateSpec,
      creds?: ProviderCredentials,
    ): Promise<SessionSandboxHandle> {
      const resolved = resolveDaytonaCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "daytona",
          "setup",
          "DAYTONA_API_KEY is not configured",
          401,
        );
      }

      const client = await clientFactory(resolved.apiKey, {
        fetcher,
      });
      const createTag = globalThis.crypto.randomUUID();
      // `snapshot` and `image` are mutually exclusive in the Daytona SDK, so an
      // image create sizes through resources instead of a named snapshot.
      const snapshot = spec.image
        ? undefined
        : resolveDaytonaSizeSnapshot(spec.size);
      let sandbox: DaytonaSandboxLike;

      try {
        const params = {
          labels: {
            "kubik-create": createTag,
            "kubik-session": spec.sessionId,
            "kubik-attempt": String(spec.attemptNumber),
          },
          ...(spec.image
            ? {
                image: spec.image,
                ...(spec.size
                  ? {
                      resources: {
                        cpu: spec.size.vcpu,
                        memory: spec.size.memoryGb,
                      },
                    }
                  : {}),
              }
            : snapshot
              ? { snapshot }
              : {}),
          autoStopInterval: 0,
          autoDeleteInterval: 1,
          ttlMinutes: Math.max(1, Math.ceil(spec.ttlSeconds / 60)),
          ephemeral: true,
        };
        sandbox = await createDaytonaSandbox(
          client,
          createTag,
          () =>
            spec.image
              ? client.create(params, {
                  // +5s so the "create deadline" race error wins over the SDK timeout.
                  timeout: Math.max(
                    1,
                    Math.ceil(
                      (spec.createTimeoutMs ??
                        IMAGE_SESSION_CREATE_DEADLINE_MS) / 1000,
                    ) + 5,
                  ),
                })
              : client.create(params),
          spec,
          resolved.apiKey,
          opts.sleep,
        );
      } catch (error) {
        throw reclassifySizeRejection(
          "daytona",
          classifyDaytonaError(error),
          spec.size,
          spec.image,
        );
      }
      return buildDaytonaSessionHandle(sandbox);
    },

    async connectSessionSandbox(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<SessionSandboxHandle> {
      const resolved = resolveDaytonaCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "daytona",
          "setup",
          "DAYTONA_API_KEY is not configured",
          401,
        );
      }

      const client = await clientFactory(resolved.apiKey, {
        fetcher,
      });
      try {
        const sandbox = await client.get(sandboxRef);
        return buildDaytonaSessionHandle(sandbox);
      } catch (error) {
        throw classifyDaytonaError(error);
      }
    },
  };
}
