import {
  assertHttpsPreviewUrl,
  assertPreviewPort,
  isPreviewAbortError,
  throwIfPreviewAborted,
  assertRemoteByteCountWithinLimit,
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
import {
  assertSafeSandboxPath,
  createTarGz,
  extractTarGz,
  shellQuote,
} from "./archive.js";
import {
  buildBoundedLogSlicePollCommand,
  buildDetachedLogCleanupCommand,
  detachedLogDirForToken,
  parseBoundedLogSliceOutput,
  sanitizeDetachedLogToken,
  wrapDetachedCommandWithLogFiles,
} from "./detachedLogs.js";
import { PROVIDER_CATALOG } from "./catalog.js";
import {
  getDefaultProcessEnv,
  importOptionalPackage,
  type ProviderEnv,
} from "./env.js";
import { decodeUtf8BoundarySafe } from "./utf8.js";

export const DAYTONA_DESCRIPTOR: ProviderDescriptor = PROVIDER_CATALOG.find(
  (p) => p.id === "daytona",
)!;

export interface DaytonaProcessLike {
  executeCommand(
    command: string,
    cwd?: string,
    env?: Record<string, string>,
    timeout?: number,
  ): Promise<{
    exitCode: number;
    result: string;
    artifacts?: { stdout?: string };
  }>;
  createSession?(sessionId: string): Promise<void>;
  executeSessionCommand?(
    sessionId: string,
    req: { command: string; runAsync?: boolean },
    timeout?: number,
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
  ): Promise<void | {
    output?: string;
    stdout?: string;
    stderr?: string;
  }>;
  getSessionCommand?(
    sessionId: string,
    commandId: string,
  ): Promise<{ exitCode?: number }>;
  deleteSession?(sessionId: string): Promise<void>;
}

export interface DaytonaFsLike {
  downloadFile(remotePath: string): Promise<Uint8Array | ArrayBuffer | string>;
  uploadFile?(
    file: Uint8Array,
    remotePath: string,
    timeout?: number,
  ): Promise<void>;
  createFolder?(path: string, mode: string): Promise<void>;
}

export interface DaytonaSandboxLike {
  id: string;
  process: DaytonaProcessLike;
  fs: DaytonaFsLike;
  setTtl?(ttlMinutes: number): Promise<void>;
  refreshActivity?(): Promise<void>;
  setPublic?(isPublic: boolean): Promise<void>;
  getPreviewLink?(port: number): Promise<{ url: string; token?: string }>;
  getSignedPreviewUrl?(
    port: number,
    expiresInSeconds?: number,
  ): Promise<{ url: string; token?: string }>;
  delete(timeout?: number, wait?: boolean): Promise<void>;
}

export interface DaytonaClientLike {
  create(
    params?: {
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
  opts?: { isByok?: boolean },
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

interface DaytonaModuleLike {
  Daytona: new (opts: {
    apiKey: string;
    apiUrl?: string;
    otelEnabled?: boolean;
  }) => DaytonaClientLike;
}

type NodeBufferLike = {
  from(input: Uint8Array): Uint8Array;
};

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
): { apiKey: string; isByok: boolean } | undefined {
  const fromCreds = creds?.daytonaApiKey?.trim();
  if (fromCreds) {
    const envKey = env.DAYTONA_API_KEY?.trim();
    return { apiKey: fromCreds, isByok: fromCreds !== envKey };
  }
  if (creds?.byokOnly) return undefined;
  const fromEnv = env.DAYTONA_API_KEY?.trim();
  return fromEnv ? { apiKey: fromEnv, isByok: false } : undefined;
}

async function defaultDaytonaClientFactory(
  apiKey: string,
  opts?: { isByok?: boolean },
): Promise<DaytonaClientLike> {
  const { Daytona } = await importOptionalPackage<DaytonaModuleLike>(
    "@daytonaio/sdk",
    "daytona",
    "Daytona",
  );
  if (opts?.isByok) {
    return new Daytona({
      apiKey,
      apiUrl: "https://app.daytona.io/api",
      otelEnabled: false,
    });
  }
  return new Daytona({ apiKey });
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

function toUploadPayload(bytes: Uint8Array): Uint8Array {
  const nodeBuffer = (globalThis as { Buffer?: NodeBufferLike }).Buffer;
  if (nodeBuffer) {
    return nodeBuffer.from(bytes);
  }
  return bytes;
}

function wrapCommandWithCwd(command: string, cwd?: string): string {
  if (!cwd?.trim()) return command;
  const safeCwd = assertSafeSandboxPath(cwd);
  return `cd ${shellQuote(safeCwd)} && (\n${command}\n)`;
}

const DAYTONA_PGID_FILE_PREFIX = "/tmp/.kubik-pgid-";

/** Derives the remote process-group PID file path for a session token. */
function daytonaPgidFile(token: string): string {
  const safeToken = token.replace(/[^a-zA-Z0-9_-]/g, "");
  return `${DAYTONA_PGID_FILE_PREFIX}${safeToken}`;
}

/**
 * Wraps `command` so the remote POSIX shell records the process-group leader
 * PID into `pgidFile` before running it, removes the file on normal exit, and
 * propagates the command's exact exit code.
 *
 * Both branches record the PID of the very shell that runs the command, so no
 * intermediate child sits between the PID file and the executed command. When
 * `setsid --wait` is available the recorded shell is also a session and process
 * group leader and stays alive until the command finishes; plain `setsid` would
 * fork and exit immediately if called by a process group leader. Only opt in
 * to the BusyBox fallback when the caller guarantees a non-leader child.
 */
export function wrapWithProcessGroup(
  command: string,
  pgidFile: string,
  allowPlainSetsid = false,
): string {
  const file = shellQuote(pgidFile);
  const runner = `sh -c 'echo $$ > "$1"; __kubik_cmd=$2; shift 2; eval "$__kubik_cmd"' _ "$__kubik_pgid_file" ${shellQuote(command)}`;
  const busyboxBranch = allowPlainSetsid
    ? `elif command -v setsid >/dev/null 2>&1; then\n  ( setsid ${runner} ); __kubik_status=$?\n`
    : "";
  return `(
__kubik_pgid_file=${file}
if command -v setsid >/dev/null 2>&1 && setsid --wait true >/dev/null 2>&1; then
  setsid --wait ${runner}
  __kubik_status=$?
${busyboxBranch}else
  ${runner}
  __kubik_status=$?
fi
rm -f "$__kubik_pgid_file"
exit "$__kubik_status"
)`;
}

/**
 * Terminates the remote process group recorded in `pgidFile` with `TERM` and
 * then `KILL`, also reaping direct children with `pkill` when it exists, and
 * always removes the file. Bounded to 5 seconds and error-swallowed so a dead
 * sandbox never masks the original timeout error.
 */
async function killProcessGroup(
  sbx: DaytonaSandboxLike,
  pgidFile: string,
  logDir?: string,
): Promise<void> {
  const file = shellQuote(pgidFile);
  const cleanupLog = logDir
    ? `\n${buildDetachedLogCleanupCommand(logDir)}`
    : "";
  const killScript = `pid=$(cat ${file} 2>/dev/null || true)
case "$pid" in
  ''|*[!0-9]*) ;;
  *)
    kill -TERM -- -"$pid" 2>/dev/null || true
    pkill -TERM -P "$pid" 2>/dev/null || true
    kill -TERM "$pid" 2>/dev/null || true
    sleep 0.2
    kill -KILL -- -"$pid" 2>/dev/null || true
    pkill -KILL -P "$pid" 2>/dev/null || true
    kill -KILL "$pid" 2>/dev/null || true
    ;;
esac
rm -f ${file}${cleanupLog}`;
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
      const pgidFile = daytonaPgidFile(daytonaSessId);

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
          daytonaPgidFile(daytonaSessId),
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
          await sandbox.fs.uploadFile(toUploadPayload(bytes), safePath);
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
      const safeDir = assertSafeSandboxPath(dir);
      const entries = await extractTarGz(tarGzBytes, 64 * 1024 * 1024);
      const sanitizedTarGz = await createTarGz(entries);
      if (typeof sandbox.fs.uploadFile !== "function") {
        throw new ProviderAdapterError(
          "daytona",
          "setup",
          "Daytona fs.uploadFile is unavailable",
          501,
        );
      }
      await execForeground(`mkdir -p ${shellQuote(safeDir)}`, {
        timeoutSeconds: 30,
      });

      const tmpPath = `/tmp/kubik-arc-${globalThis.crypto.randomUUID()}.tar.gz`;
      try {
        await sandbox.fs.uploadFile(toUploadPayload(sanitizedTarGz), tmpPath);
        const unpackRes = await execForeground(
          `mkdir -p ${shellQuote(safeDir)} && tar -xzf ${shellQuote(tmpPath)} -C ${shellQuote(safeDir)}`,
          { timeoutSeconds: 60 },
        );
        if (unpackRes.exitCode !== 0) {
          throw new ProviderAdapterError(
            "daytona",
            "setup",
            unpackRes.stderr || `Failed to unpack archive into ${safeDir}`,
            400,
          );
        }
      } finally {
        await execForeground(`rm -f ${shellQuote(tmpPath)}`, {
          timeoutSeconds: 15,
        }).catch(() => {});
      }
    },

    async downloadArchive(dir: string, maxBytes: number): Promise<Uint8Array> {
      const safeDir = assertSafeSandboxPath(dir);
      const tmpPath = `/tmp/kubik-arc-${globalThis.crypto.randomUUID()}.tar.gz`;
      try {
        const packRes = await execForeground(
          `tar -czf ${shellQuote(tmpPath)} -C ${shellQuote(safeDir)} . && wc -c < ${shellQuote(tmpPath)}`,
          { timeoutSeconds: 60 },
        );
        if (packRes.exitCode !== 0) {
          throw new ProviderAdapterError(
            "daytona",
            "setup",
            packRes.stderr || `Failed to pack archive from ${safeDir}`,
            404,
          );
        }
        assertRemoteByteCountWithinLimit(
          packRes.stdout,
          maxBytes,
          "daytona",
          "Archive",
        );
        const raw = await sandbox.fs.downloadFile(tmpPath);
        const bytes = toRawBytes(raw);
        if (bytes.byteLength > maxBytes) {
          throw new ProviderAdapterError(
            "daytona",
            "setup",
            `Archive exceeds ${maxBytes} bytes limit`,
            413,
          );
        }
        return bytes;
      } catch (error) {
        if (error instanceof ProviderAdapterError) throw error;
        throw classifyDaytonaError(error);
      } finally {
        await execForeground(`rm -f ${shellQuote(tmpPath)}`, {
          timeoutSeconds: 15,
        }).catch(() => {});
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
          await sandbox.setPublic(true);
          throwIfPreviewAborted(opts?.signal);
          const link = await sandbox.getPreviewLink(validPort);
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
        const signed = await sandbox.getSignedPreviewUrl(validPort, ttlSeconds);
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

/** Bounded delays before each orphan-list retry, matching Daytona's list-index lag. */
const DAYTONA_DISCARD_RETRY_DELAYS_MS = [0, 500, 1_000] as const;
const DAYTONA_DISCARD_MAX_ATTEMPTS = 3;

/** Obvious setup failures: an orphan from this create cannot exist, so do not retry. */
function isDaytonaSetupStatus(status: number | undefined): boolean {
  return status === 400 || status === 401 || status === 403;
}

function defaultDaytonaSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

interface DaytonaDiscardOptions {
  /** How many list attempts to make; 400/401/403 setup errors use 1. */
  attempts?: number;
  /** Injectable delay hook so unit tests run without real timers. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * Deletes sandboxes tagged with this create's `kubik-create` label. Daytona's
 * list index lags behind a failed create, so transient failures retry with
 * bounded delays, stopping only once a tagged sandbox was found and every
 * sandbox that list returned was actually deleted. A delete that throws keeps
 * the next attempt alive instead of leaving the orphan behind.
 */
async function discardTaggedSandboxes(
  client: DaytonaClientLike,
  tag: string,
  options: DaytonaDiscardOptions = {},
): Promise<void> {
  const sleep = options.sleep ?? defaultDaytonaSleep;
  const maxAttempts = Math.min(
    DAYTONA_DISCARD_MAX_ATTEMPTS,
    Math.max(1, options.attempts ?? DAYTONA_DISCARD_MAX_ATTEMPTS),
  );

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    if (attempt > 0) {
      await sleep(
        DAYTONA_DISCARD_RETRY_DELAYS_MS[
          Math.min(attempt, DAYTONA_DISCARD_RETRY_DELAYS_MS.length - 1)
        ] ?? 0,
      );
    }
    let foundAny = false;
    let allDeleted = true;
    try {
      const listed = client.list({ labels: { "kubik-create": tag } });
      for await (const sbx of listed) {
        foundAny = true;
        try {
          await sbx.delete();
        } catch {
          allDeleted = false;
        }
      }
    } catch {
      // Best-effort cleanup; original creation error is reported.
    }
    if (foundAny && allDeleted) {
      return;
    }
  }
}

async function execViaSession(
  sbx: DaytonaSandboxLike,
  command: string,
  opts: ExecOptions,
): Promise<ExecResult> {
  const startedAt = Date.now();
  const sessionId = `kubik-${globalThis.crypto.randomUUID()}`;
  const pgidFile = daytonaPgidFile(sessionId);
  const proc = sbx.process;
  let stdout = "";
  let stderr = "";
  let timer: ReturnType<typeof setTimeout> | undefined;
  let sessionCreated = false;
  let commandCompleted = false;

  try {
    await proc.createSession!(sessionId);
    sessionCreated = true;
    const executed = await proc.executeSessionCommand!(
      sessionId,
      {
        command: wrapWithProcessGroup(command, pgidFile),
        runAsync: true,
      },
      opts.timeoutSeconds,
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
    const done = await proc.getSessionCommand!(sessionId, cmdId);
    return {
      exitCode: done.exitCode ?? 0,
      stdout,
      stderr,
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  } catch (error) {
    throw classifyDaytonaError(error);
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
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
  const wrapped = `{\n(\n${command}\n)\n} 2>${errFile}`;

  try {
    const res = await sbx.process.executeCommand(
      wrapped,
      undefined,
      undefined,
      opts.timeoutSeconds,
    );
    let stderr = "";
    try {
      const raw = await sbx.fs.downloadFile(errFile);
      stderr = decodeDownloadedBytes(raw);
    } catch {
      // Missing temp stderr file (e.g., /tmp deleted): treat as empty stderr.
    }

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
    await sbx.process
      .executeCommand(`rm -f ${shellQuote(errFile)}`, undefined, undefined, 15)
      .catch(() => {});
  }
}

export interface DaytonaAdapterOptions {
  /** Injectable delay hook for orphan-cleanup retries, so tests avoid real timers. */
  sleep?: (ms: number) => Promise<void>;
}

export function createDaytonaAdapter(
  clientFactory: DaytonaClientFactory = defaultDaytonaClientFactory,
  env: ProviderEnv = getDefaultProcessEnv(),
  opts: DaytonaAdapterOptions = {},
): SandboxProviderAdapter {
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
        isByok: resolved.isByok,
      });
      const createTag = globalThis.crypto.randomUUID();
      const snapshot = resolveDaytonaSizeSnapshot(spec.size);
      let sandbox: DaytonaSandboxLike;

      try {
        sandbox = await client.create({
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
        });
      } catch (error) {
        await discardTaggedSandboxes(client, createTag, {
          attempts: isDaytonaSetupStatus(extractHttpStatus(error)) ? 1 : 3,
          sleep: opts.sleep,
        });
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
        isByok: resolved.isByok,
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
        isByok: resolved.isByok,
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
        sandbox = spec.image
          ? await client.create(params, {
              // +5s so the "create deadline" race error wins over the SDK timeout.
              timeout: Math.max(
                1,
                Math.ceil(
                  (spec.createTimeoutMs ?? IMAGE_SESSION_CREATE_DEADLINE_MS) /
                    1000,
                ) + 5,
              ),
            })
          : await client.create(params);
      } catch (error) {
        await discardTaggedSandboxes(client, createTag, {
          attempts: isDaytonaSetupStatus(extractHttpStatus(error)) ? 1 : 3,
          sleep: opts.sleep,
        });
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
        isByok: resolved.isByok,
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
