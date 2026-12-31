import {
  assertHttpsPreviewUrl,
  assertPreviewPort,
  isPreviewAbortError,
  throwIfPreviewAborted,
  assertRemoteByteCountWithinLimit,
  assertRemoteRegularFileProbeWithinLimit,
  buildRemoteRegularFileSizeProbeCommand,
  resolveSessionPreviewTtlSeconds,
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

export const BLAXEL_DESCRIPTOR: ProviderDescriptor = PROVIDER_CATALOG.find(
  (p) => p.id === "blaxel",
)!;

export function computeBlaxelMemoryGb(vcpu: number, memoryGb: number): number {
  return Math.max(memoryGb, vcpu * 2);
}

export interface BlaxelProcessResponseLike {
  pid?: string;
  name?: string;
  status?: string;
  exitCode?: number | null;
  stdout?: string | null;
  stderr?: string | null;
}

export interface BlaxelPreviewTokenLike {
  readonly value: string;
  readonly expiresAt?: Date | string | number;
}

export interface BlaxelPreviewLike {
  readonly url: string;
  readonly spec?: { readonly port?: number; readonly public?: boolean };
  readonly tokens: {
    create(expiresAt: Date): Promise<BlaxelPreviewTokenLike>;
  };
}

export interface BlaxelPreviewsLike {
  createIfNotExists(preview: {
    port: number;
    name?: string;
    public?: boolean;
  }): Promise<BlaxelPreviewLike>;
}

export interface BlaxelSandboxLike {
  metadata?: { name?: string };
  process: {
    exec(req: {
      name?: string;
      command: string;
      workingDir?: string;
      timeout?: number;
      keepAlive?: boolean;
      waitForCompletion?: boolean;
      onStdout?: (chunk: string) => void;
      onStderr?: (chunk: string) => void;
    }): Promise<BlaxelProcessResponseLike>;
    wait(
      identifier: string,
      opts?: { maxWait?: number },
    ): Promise<BlaxelProcessResponseLike>;
    get?(identifier: string): Promise<BlaxelProcessResponseLike>;
    logs?(
      identifier: string,
      type?: "stdout" | "stderr" | "all",
    ): Promise<string>;
    kill?(identifier: string): Promise<unknown>;
  };
  fs?: {
    writeBinary(path: string, content: Uint8Array): Promise<unknown>;
    readBinary(path: string): Promise<Blob | Uint8Array | ArrayBuffer>;
  };
  previews?: BlaxelPreviewsLike;
  delete(): Promise<unknown>;
}

export interface BlaxelSdkLike {
  initialize(config: { apiKey?: string; workspace?: string }): void;
  clearCredentials?(): void;
  SandboxInstance: {
    create(config: {
      name?: string;
      image?: string;
      memory?: number;
      region?: string;
      ttl?: string;
      envs?: Array<{ name: string; value: string }>;
      labels?: Record<string, string>;
    }): Promise<BlaxelSandboxLike>;
    get?(sandboxName: string): Promise<BlaxelSandboxLike>;
    updateTtl?(sandboxName: string, ttl: string | null): Promise<unknown>;
    delete(sandboxName: string): Promise<unknown>;
    list?: () => Promise<unknown>;
  };
}

export type BlaxelSdkFactory = () => Promise<BlaxelSdkLike>;

interface BlaxelModuleLike {
  initialize(config: { apiKey?: string; workspace?: string }): void;
  settings: { credentials?: unknown };
  SandboxInstance: BlaxelSdkLike["SandboxInstance"];
}

interface ResolvedBlaxelCredentials {
  apiKey: string;
  workspace: string;
  isByok: boolean;
}

let activeSharedReaders = 0;
let exclusivesPending = 0;
let credentialQueue: Promise<void> = Promise.resolve();
const sharedDrainWaiters: Array<() => void> = [];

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
    const envKey = env.BL_API_KEY?.trim();
    const envWorkspace = env.BL_WORKSPACE?.trim();
    const isByok = byokKey !== envKey || byokWorkspace !== envWorkspace;
    return { apiKey: byokKey, workspace: byokWorkspace, isByok };
  }
  if (creds?.byokOnly) {
    return null;
  }

  const envKey = env.BL_API_KEY?.trim();
  const envWorkspace = env.BL_WORKSPACE?.trim();
  if (envKey && envWorkspace) {
    return { apiKey: envKey, workspace: envWorkspace, isByok: false };
  }
  return null;
}

async function withBlaxelCredentials<T>(
  sdk: BlaxelSdkLike,
  resolved: ResolvedBlaxelCredentials,
  env: ProviderEnv,
  fn: () => Promise<T>,
): Promise<T> {
  if (!resolved.isByok) {
    while (exclusivesPending > 0) {
      await credentialQueue;
    }
    activeSharedReaders += 1;
    try {
      sdk.initialize({
        apiKey: resolved.apiKey,
        workspace: resolved.workspace,
      });
      return await fn();
    } finally {
      activeSharedReaders -= 1;
      if (activeSharedReaders === 0) {
        while (sharedDrainWaiters.length > 0) {
          sharedDrainWaiters.shift()?.();
        }
      }
    }
  }

  exclusivesPending += 1;
  const prevQueue = credentialQueue;
  let releaseQueue!: () => void;
  credentialQueue = new Promise<void>((resolve) => {
    releaseQueue = resolve;
  });

  await prevQueue;
  while (activeSharedReaders > 0) {
    await new Promise<void>((resolve) => sharedDrainWaiters.push(resolve));
  }

  try {
    sdk.initialize({
      apiKey: resolved.apiKey,
      workspace: resolved.workspace,
    });
    return await fn();
  } finally {
    const defaultKey = env.BL_API_KEY?.trim();
    const defaultWorkspace = env.BL_WORKSPACE?.trim();
    if (defaultKey && defaultWorkspace) {
      sdk.initialize({ apiKey: defaultKey, workspace: defaultWorkspace });
    } else {
      sdk.initialize({ apiKey: "", workspace: "" });
      sdk.clearCredentials?.();
    }
    exclusivesPending -= 1;
    releaseQueue();
  }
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

async function defaultBlaxelSdkFactory(): Promise<BlaxelSdkLike> {
  const core = await importOptionalPackage<BlaxelModuleLike>(
    "@blaxel/core",
    "blaxel",
    "Blaxel",
  );
  return {
    initialize: (config) => core.initialize(config),
    clearCredentials: () => {
      core.settings.credentials = null;
    },
    SandboxInstance: core.SandboxInstance,
  };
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

const blaxelTextEncoder = new TextEncoder();

async function toBytesFromBlaxelRead(
  data: Blob | Uint8Array | ArrayBuffer,
): Promise<Uint8Array> {
  if (data instanceof Uint8Array) {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  const buf = await data.arrayBuffer();
  return new Uint8Array(buf);
}

function buildBlaxelSessionHandle(
  sdk: BlaxelSdkLike,
  resolved: ResolvedBlaxelCredentials,
  env: ProviderEnv,
  sandbox: BlaxelSandboxLike,
  nativeId: string,
): SessionSandboxHandle {
  const execForeground = async (
    command: string,
    opts: SessionExecOptions,
  ): Promise<ExecResult> => {
    const startedAt = Date.now();
    const timeoutSeconds = Math.max(1, opts.timeoutSeconds);
    const safeWorkingDir = opts.cwd?.trim()
      ? assertSafeSandboxPath(opts.cwd)
      : undefined;
    let processResult: BlaxelProcessResponseLike;

    try {
      processResult = await withBlaxelCredentials(
        sdk,
        resolved,
        env,
        async () => {
          let res = await sandbox.process.exec({
            command,
            ...(safeWorkingDir ? { workingDir: safeWorkingDir } : {}),
            timeout: timeoutSeconds,
            waitForCompletion: true,
            onStdout: opts.onStdout,
            onStderr: opts.onStderr,
          });
          if (res.status === "running" && res.pid) {
            res = await sandbox.process.wait(res.pid, {
              maxWait: (timeoutSeconds + 15) * 1000,
            });
          }
          return res;
        },
      );
    } catch (error) {
      const classified = classifyBlaxelError(error);
      if (
        classified.status === 408 ||
        (classified.status === 422 && /timed?\s*out/i.test(classified.message))
      ) {
        throw new ProviderAdapterError(
          "blaxel",
          "command",
          classified.message,
          classified.status,
        );
      }
      throw classified;
    }

    if (
      processResult.status === "killed" ||
      processResult.status === "stopped"
    ) {
      throw new ProviderAdapterError(
        "blaxel",
        "command",
        `Blaxel process ${processResult.status} before completion`,
        408,
      );
    }

    return {
      exitCode: processResult.exitCode ?? 0,
      stdout: processResult.stdout ?? "",
      stderr: processResult.stderr ?? "",
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  };

  return {
    nativeId,

    exec: execForeground,

    async startDetached(
      command: string,
      opts?: { cwd?: string; cmdId?: string },
    ): Promise<DetachedStartResult> {
      const token = (opts?.cmdId ?? globalThis.crypto.randomUUID())
        .toLowerCase()
        .replace(/[^a-z0-9-]/g, "")
        .slice(0, 24);
      const procName = `kubik-${token}-${globalThis.crypto.randomUUID().slice(0, 8)}`;
      const safeWorkingDir = opts?.cwd?.trim()
        ? assertSafeSandboxPath(opts.cwd)
        : undefined;
      const logToken = sanitizeDetachedLogToken(
        opts?.cmdId
          ? `${opts.cmdId}-${globalThis.crypto.randomUUID().slice(0, 8)}`
          : undefined,
      );
      const logDir = detachedLogDirForToken(logToken);
      const wrappedCommand = wrapDetachedCommandWithLogFiles(command, logDir);

      try {
        const res = await withBlaxelCredentials(sdk, resolved, env, () =>
          sandbox.process.exec({
            name: procName,
            command: wrappedCommand,
            ...(safeWorkingDir ? { workingDir: safeWorkingDir } : {}),
            keepAlive: true,
            timeout: 0,
            waitForCompletion: false,
          }),
        );
        const ref = res.name?.trim() || res.pid?.trim() || procName;
        const parsedPid = res.pid ? Number.parseInt(res.pid, 10) : NaN;
        return {
          remoteCommandRef: `${ref}::${logToken}`,
          ...(Number.isSafeInteger(parsedPid) && parsedPid > 0
            ? { pid: parsedPid }
            : {}),
        };
      } catch (error) {
        throw classifyBlaxelError(error);
      }
    },

    async pollDetached(
      remoteCommandRef: string,
      opts: DetachedPollOptions,
    ): Promise<DetachedPollResult> {
      const sep = remoteCommandRef.indexOf("::");
      const procRef =
        sep > 0 ? remoteCommandRef.slice(0, sep) : remoteCommandRef;
      const logToken = sep > 0 ? remoteCommandRef.slice(sep + 2) : "";

      if (
        typeof sandbox.process.get !== "function" ||
        (!logToken && typeof sandbox.process.logs !== "function")
      ) {
        throw new ProviderAdapterError(
          "blaxel",
          "setup",
          "Blaxel process get/logs API is unavailable",
          501,
        );
      }

      try {
        if (logToken) {
          const logDir = detachedLogDirForToken(logToken);
          // Query status before slicing logs so an exit observed here
          // guarantees the log file already holds all final bytes.
          const proc = await withBlaxelCredentials(sdk, resolved, env, () =>
            sandbox.process.get!(procRef),
          );
          const sliceRes = await execForeground(
            buildBoundedLogSlicePollCommand(
              logDir,
              opts.stdoutOffset,
              opts.stderrOffset,
              opts.maxBytes,
            ),
            { timeoutSeconds: 15 },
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
            parsed = parseBoundedLogSliceOutput(sliceRes.stdout ?? "", {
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
          await execForeground(buildDetachedLogCleanupCommand(logDir), {
            timeoutSeconds: 15,
          }).catch(() => {});
          const exitCode =
            proc.exitCode !== undefined && proc.exitCode !== null
              ? proc.exitCode
              : proc.status === "completed"
                ? 0
                : proc.status === "killed" || proc.status === "stopped"
                  ? 137
                  : 1;
          return {
            status: "exited",
            exitCode,
            stdoutChunk: parsed.stdoutChunk,
            stderrChunk: parsed.stderrChunk,
            nextStdoutOffset: parsed.nextStdoutOffset,
            nextStderrOffset: parsed.nextStderrOffset,
          };
        }

        const [proc, rawStdout, rawStderr] = await withBlaxelCredentials(
          sdk,
          resolved,
          env,
          () =>
            Promise.all([
              sandbox.process.get!(procRef),
              sandbox.process.logs!(procRef, "stdout"),
              sandbox.process.logs!(procRef, "stderr"),
            ]),
        );

        const fullStdout = blaxelTextEncoder.encode(rawStdout ?? "");
        const fullStderr = blaxelTextEncoder.encode(rawStderr ?? "");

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
        const procEnded =
          proc.status !== undefined && proc.status !== "running";

        const outDecoded = decodeUtf8BoundarySafe(
          stdoutSlice,
          procEnded && !hasMoreStdout,
        );
        const errDecoded = decodeUtf8BoundarySafe(
          stderrSlice,
          procEnded && !hasMoreStderr,
        );

        const nextStdoutOffset = opts.stdoutOffset + outDecoded.consumedBytes;
        const nextStderrOffset = opts.stderrOffset + errDecoded.consumedBytes;

        const fullyDrained =
          procEnded &&
          nextStdoutOffset >= fullStdout.length &&
          nextStderrOffset >= fullStderr.length;

        if (!fullyDrained) {
          return {
            status: "running",
            stdoutChunk: outDecoded.text,
            stderrChunk: errDecoded.text,
            nextStdoutOffset,
            nextStderrOffset,
          };
        }

        const exitCode =
          proc.exitCode !== undefined && proc.exitCode !== null
            ? proc.exitCode
            : proc.status === "completed"
              ? 0
              : proc.status === "killed" || proc.status === "stopped"
                ? 137
                : 1;

        return {
          status: "exited",
          exitCode,
          stdoutChunk: outDecoded.text,
          stderrChunk: errDecoded.text,
          nextStdoutOffset,
          nextStderrOffset,
        };
      } catch (error) {
        const classified = classifyBlaxelError(error);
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
      const procRef =
        sep > 0 ? remoteCommandRef.slice(0, sep) : remoteCommandRef;
      const logToken = sep > 0 ? remoteCommandRef.slice(sep + 2) : "";
      const cleanupLogs = async () => {
        if (!logToken) return;
        await execForeground(
          buildDetachedLogCleanupCommand(detachedLogDirForToken(logToken)),
          { timeoutSeconds: 15 },
        ).catch(() => {});
      };
      if (typeof sandbox.process.kill !== "function") {
        await cleanupLogs();
        return;
      }
      try {
        await withBlaxelCredentials(sdk, resolved, env, () =>
          sandbox.process.kill!(procRef),
        );
      } catch (error) {
        const classified = classifyBlaxelError(error);
        if (classified.status !== 404) {
          throw classified;
        }
      } finally {
        await cleanupLogs();
      }
    },

    async writeFile(path: string, bytes: Uint8Array): Promise<void> {
      if (!sandbox.fs?.writeBinary) {
        throw new ProviderAdapterError(
          "blaxel",
          "setup",
          "Blaxel fs.writeBinary is unavailable",
          501,
        );
      }
      const safePath = assertSafeSandboxPath(path);
      try {
        await withBlaxelCredentials(sdk, resolved, env, () =>
          sandbox.fs!.writeBinary(safePath, bytes),
        );
      } catch (error) {
        throw classifyBlaxelError(error);
      }
    },

    async readFile(path: string, maxBytes: number): Promise<Uint8Array> {
      if (!sandbox.fs?.readBinary) {
        throw new ProviderAdapterError(
          "blaxel",
          "setup",
          "Blaxel fs.readBinary is unavailable",
          501,
        );
      }
      const safePath = assertSafeSandboxPath(path);
      try {
        const sizeRes = await execForeground(
          buildRemoteRegularFileSizeProbeCommand(shellQuote(safePath)),
          { timeoutSeconds: 15 },
        );
        assertRemoteRegularFileProbeWithinLimit(sizeRes, maxBytes, "blaxel");
        const raw = await withBlaxelCredentials(sdk, resolved, env, () =>
          sandbox.fs!.readBinary(safePath),
        );
        const bytes = await toBytesFromBlaxelRead(raw);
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

    async uploadArchive(dir: string, tarGzBytes: Uint8Array): Promise<void> {
      if (!sandbox.fs?.writeBinary) {
        throw new ProviderAdapterError(
          "blaxel",
          "setup",
          "Blaxel fs.writeBinary is unavailable",
          501,
        );
      }
      const safeDir = assertSafeSandboxPath(dir);
      const entries = await extractTarGz(tarGzBytes, 64 * 1024 * 1024);
      const sanitizedTarGz = await createTarGz(entries);
      const tmpPath = `/tmp/kubik-arc-${globalThis.crypto.randomUUID()}.tar.gz`;
      try {
        await withBlaxelCredentials(sdk, resolved, env, () =>
          sandbox.fs!.writeBinary(tmpPath, sanitizedTarGz),
        );
        const unpackRes = await execForeground(
          `mkdir -p ${shellQuote(safeDir)} && tar -xzf ${shellQuote(tmpPath)} -C ${shellQuote(safeDir)}`,
          { timeoutSeconds: 60 },
        );
        if (unpackRes.exitCode !== 0) {
          throw new ProviderAdapterError(
            "blaxel",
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
      if (!sandbox.fs?.readBinary) {
        throw new ProviderAdapterError(
          "blaxel",
          "setup",
          "Blaxel fs.readBinary is unavailable",
          501,
        );
      }
      const safeDir = assertSafeSandboxPath(dir);
      const tmpPath = `/tmp/kubik-arc-${globalThis.crypto.randomUUID()}.tar.gz`;
      try {
        const packRes = await execForeground(
          `tar -czf ${shellQuote(tmpPath)} -C ${shellQuote(safeDir)} . && wc -c < ${shellQuote(tmpPath)}`,
          { timeoutSeconds: 60 },
        );
        if (packRes.exitCode !== 0) {
          throw new ProviderAdapterError(
            "blaxel",
            "setup",
            packRes.stderr || `Failed to pack archive from ${safeDir}`,
            404,
          );
        }
        assertRemoteByteCountWithinLimit(
          packRes.stdout,
          maxBytes,
          "blaxel",
          "Archive",
        );
        const raw = await withBlaxelCredentials(sdk, resolved, env, () =>
          sandbox.fs!.readBinary(tmpPath),
        );
        const bytes = await toBytesFromBlaxelRead(raw);
        if (bytes.byteLength > maxBytes) {
          throw new ProviderAdapterError(
            "blaxel",
            "setup",
            `Archive exceeds ${maxBytes} bytes limit`,
            413,
          );
        }
        return bytes;
      } catch (error) {
        if (error instanceof ProviderAdapterError) throw error;
        throw classifyBlaxelError(error);
      } finally {
        await execForeground(`rm -f ${shellQuote(tmpPath)}`, {
          timeoutSeconds: 15,
        }).catch(() => {});
      }
    },

    async renewTtl(
      ttlSeconds: number,
      sessionCreatedAtMs?: number,
    ): Promise<{ providerRenewed: boolean; note?: string }> {
      if (typeof sdk.SandboxInstance.updateTtl !== "function") {
        return {
          providerRenewed: false,
          note: "SandboxInstance.updateTtl unavailable",
        };
      }
      const elapsedSec = sessionCreatedAtMs
        ? Math.max(0, Math.ceil((Date.now() - sessionCreatedAtMs) / 1000))
        : 0;
      const rawTotalSeconds = Math.max(
        300,
        elapsedSec + Math.round(ttlSeconds),
      );
      const totalSeconds = sessionCreatedAtMs
        ? Math.min(86_400, rawTotalSeconds)
        : rawTotalSeconds;
      const ttlSpec = `${totalSeconds}s`;
      try {
        await withBlaxelCredentials(sdk, resolved, env, () =>
          sdk.SandboxInstance.updateTtl!(nativeId, ttlSpec),
        );
        return {
          providerRenewed: true,
          note: `Blaxel max-age TTL updated to ${ttlSpec}`,
        };
      } catch (error) {
        throw classifyBlaxelError(error);
      }
    },

    async getPreviewUrl(
      port: number,
      opts?: AdapterPreviewUrlOptions,
    ): Promise<PreviewUrl> {
      const validPort = assertPreviewPort("blaxel", port);
      const previews = sandbox.previews;
      if (!previews || typeof previews.createIfNotExists !== "function") {
        throw previewUnsupportedError(
          "blaxel",
          "Blaxel SDK preview API is unavailable",
        );
      }
      const access = opts?.access ?? "auto";
      try {
        return await withBlaxelCredentials(sdk, resolved, env, async () => {
          resolveSessionPreviewTtlSeconds("blaxel", opts);
          const wantPublic = access === "public";
          throwIfPreviewAborted(opts?.signal);
          const preview = await previews.createIfNotExists({
            port: validPort,
            name: wantPublic
              ? `kubik-pub-${validPort}`
              : `kubik-p-${validPort}`,
            public: wantPublic,
          });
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
          if (wantPublic) {
            return {
              url: assertHttpsPreviewUrl("blaxel", preview.url),
              expiresAt: null,
              access: "public",
              port: validPort,
            };
          }
          const url = new URL(assertHttpsPreviewUrl("blaxel", preview.url));
          const now = Date.now();
          const ttlSeconds = resolveSessionPreviewTtlSeconds(
            "blaxel",
            opts,
            now,
          );
          const requestedExpiryMs = now + ttlSeconds * 1000;
          throwIfPreviewAborted(opts?.signal);
          const token = await preview.tokens.create(
            new Date(requestedExpiryMs),
          );
          let tokenExpiry: number | undefined;
          if (token.expiresAt instanceof Date) {
            tokenExpiry = token.expiresAt.getTime();
          } else if (typeof token.expiresAt === "string") {
            tokenExpiry = Date.parse(token.expiresAt);
          } else if (typeof token.expiresAt === "number") {
            tokenExpiry = token.expiresAt;
          }
          const expiresAt =
            typeof tokenExpiry === "number" && Number.isFinite(tokenExpiry)
              ? tokenExpiry
              : requestedExpiryMs;
          url.searchParams.set("bl_preview_token", token.value);
          return {
            url: url.toString(),
            expiresAt,
            access: "signed",
            port: validPort,
          };
        });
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

    async kill(): Promise<void> {
      try {
        await withBlaxelCredentials(sdk, resolved, env, () =>
          sdk.SandboxInstance.delete(nativeId),
        );
      } catch (error) {
        const classified = classifyBlaxelError(error);
        if (classified.status === 404) return;
        throw classified;
      }
    },
  };
}

export function createBlaxelAdapter(
  sdkFactory: BlaxelSdkFactory = defaultBlaxelSdkFactory,
  env: ProviderEnv = getDefaultProcessEnv(),
): SandboxProviderAdapter {
  return {
    descriptor: BLAXEL_DESCRIPTOR,

    configured(creds?: ProviderCredentials): boolean {
      return resolveBlaxelCredentials(creds, env) !== null;
    },

    async create(
      spec: SandboxCreateSpec,
      creds?: ProviderCredentials,
    ): Promise<SandboxHandle> {
      const resolved = resolveBlaxelCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "blaxel",
          "setup",
          "BL_API_KEY and BL_WORKSPACE are required",
          401,
        );
      }

      const sdk = await sdkFactory();
      const requestedName = buildSandboxName(spec.runId, spec.attemptNumber);
      const size = spec.size ?? BLAXEL_DESCRIPTOR.defaultSize;
      const memoryGb = computeBlaxelMemoryGb(size.vcpu, size.memoryGb);

      let sandbox: BlaxelSandboxLike;
      try {
        sandbox = await withBlaxelCredentials(sdk, resolved, env, () =>
          sdk.SandboxInstance.create({
            name: requestedName,
            image: "blaxel/base-image:latest",
            memory: Math.round(memoryGb * 1024),
            region: env.BL_REGION?.trim() || "us-pdx-1",
            ttl: "5m",
            envs: [{ name: "SANDBOX_DISABLE_PROCESS_LOGGING", value: "true" }],
            labels: {
              "kubik-run": spec.runId,
              "kubik-attempt": String(spec.attemptNumber),
            },
          }),
        );
      } catch (error) {
        throw reclassifySizeRejection(
          "blaxel",
          classifyBlaxelError(error),
          spec.size,
        );
      }

      const nativeId = sandbox.metadata?.name?.trim() || requestedName;

      return {
        nativeId,
        async exec(command: string, opts: ExecOptions): Promise<ExecResult> {
          const startedAt = Date.now();
          const timeoutSeconds = Math.max(1, opts.timeoutSeconds);
          let processResult: BlaxelProcessResponseLike;

          try {
            processResult = await withBlaxelCredentials(
              sdk,
              resolved,
              env,
              async () => {
                let res = await sandbox.process.exec({
                  command,
                  timeout: timeoutSeconds,
                  waitForCompletion: true,
                  onStdout: opts.onStdout,
                  onStderr: opts.onStderr,
                });
                if (res.status === "running" && res.pid) {
                  res = await sandbox.process.wait(res.pid, {
                    maxWait: (timeoutSeconds + 15) * 1000,
                  });
                }
                return res;
              },
            );
          } catch (error) {
            const classified = classifyBlaxelError(error);
            if (
              classified.status === 408 ||
              (classified.status === 422 &&
                /timed?\s*out/i.test(classified.message))
            ) {
              throw new ProviderAdapterError(
                "blaxel",
                "command",
                classified.message,
                classified.status,
              );
            }
            throw classified;
          }

          if (
            processResult.status === "killed" ||
            processResult.status === "stopped"
          ) {
            throw new ProviderAdapterError(
              "blaxel",
              "command",
              `Blaxel process ${processResult.status} before completion`,
              408,
            );
          }

          return {
            exitCode: processResult.exitCode ?? 0,
            stdout: processResult.stdout ?? "",
            stderr: processResult.stderr ?? "",
            durationMs: Math.max(1, Date.now() - startedAt),
          };
        },
        async kill(): Promise<void> {
          try {
            await withBlaxelCredentials(sdk, resolved, env, () =>
              sdk.SandboxInstance.delete(nativeId),
            );
          } catch (error) {
            const classified = classifyBlaxelError(error);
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
      const resolved = resolveBlaxelCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "blaxel",
          "setup",
          "BL_API_KEY and BL_WORKSPACE are required",
          401,
        );
      }

      const sdk = await sdkFactory();
      try {
        await withBlaxelCredentials(sdk, resolved, env, () =>
          sdk.SandboxInstance.delete(sandboxRef),
        );
      } catch (error) {
        const classified = classifyBlaxelError(error);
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
      const resolved = resolveBlaxelCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "blaxel",
          "setup",
          "BL_API_KEY and BL_WORKSPACE are required",
          401,
        );
      }

      const sdk = await sdkFactory();
      const requestedName = buildSandboxName(
        spec.sessionId,
        spec.attemptNumber,
      );
      const size = spec.size ?? BLAXEL_DESCRIPTOR.defaultSize;
      const memoryGb = computeBlaxelMemoryGb(size.vcpu, size.memoryGb);
      const initialTtl = `${Math.max(300, Math.round(spec.ttlSeconds))}s`;

      let sandbox: BlaxelSandboxLike;
      try {
        sandbox = await withBlaxelCredentials(sdk, resolved, env, () =>
          sdk.SandboxInstance.create({
            name: requestedName,
            image: spec.image ?? "blaxel/base-image:latest",
            memory: Math.round(memoryGb * 1024),
            region: env.BL_REGION?.trim() || "us-pdx-1",
            ttl: initialTtl,
            envs: [{ name: "SANDBOX_DISABLE_PROCESS_LOGGING", value: "true" }],
            labels: {
              "kubik-session": spec.sessionId,
              "kubik-attempt": String(spec.attemptNumber),
            },
          }),
        );
      } catch (error) {
        throw reclassifySizeRejection(
          "blaxel",
          classifyBlaxelError(error),
          spec.size,
          spec.image,
        );
      }

      const nativeId = sandbox.metadata?.name?.trim() || requestedName;
      return buildBlaxelSessionHandle(sdk, resolved, env, sandbox, nativeId);
    },

    async connectSessionSandbox(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<SessionSandboxHandle> {
      const resolved = resolveBlaxelCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "blaxel",
          "setup",
          "BL_API_KEY and BL_WORKSPACE are required",
          401,
        );
      }
      const sdk = await sdkFactory();
      if (typeof sdk.SandboxInstance.get !== "function") {
        throw new ProviderAdapterError(
          "blaxel",
          "setup",
          "Blaxel SandboxInstance.get is unavailable",
          501,
        );
      }

      try {
        const sandbox = await withBlaxelCredentials(sdk, resolved, env, () =>
          sdk.SandboxInstance.get!(sandboxRef),
        );
        const nativeId = sandbox.metadata?.name?.trim() || sandboxRef;
        return buildBlaxelSessionHandle(sdk, resolved, env, sandbox, nativeId);
      } catch (error) {
        throw classifyBlaxelError(error);
      }
    },
  };
}
