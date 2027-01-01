import {
  assertHttpsPreviewUrl,
  assertRemoteRegularFileProbeWithinLimit,
  buildRemoteRegularFileSizeProbeCommand,
  IMAGE_SESSION_CREATE_DEADLINE_MS,
  assertPreviewPort,
  isPreviewAbortError,
  throwIfPreviewAborted,
  previewUnsupportedError,
  type AdapterPreviewUrlOptions,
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
  type SessionCreateSpec,
  type SessionExecOptions,
  type SessionSandboxHandle,
} from "./adapter.js";
import { assertSafeSandboxPath, shellQuote } from "./archive.js";
import { PROVIDER_CATALOG } from "./catalog.js";
import { abortable, racePreviewAbort } from "./restClient.js";
import {
  getDefaultProcessEnv,
  importOptionalPackage,
  type ProviderEnv,
} from "./env.js";
import {
  observeLateCreateCleanup,
  type LateCreate,
} from "./failedCreateReconciliation.js";
import {
  buildDetachedPidKillCommand,
  buildFileBackedDetachedPollScript,
  buildFileBackedDetachedStartScript,
  downloadGuestArchive,
  GUEST_JOBS_DIR,
  parseDetachedRemotePid,
  parseFileBackedDetachedPollOutput,
  parseFileBackedDetachedStartPid,
  uploadGuestArchive,
} from "./guestExec.js";

export const BOXD_DESCRIPTOR: ProviderDescriptor = PROVIDER_CATALOG.find(
  (p) => p.id === "boxd",
)!;

const SETUP_GRPC_CODES = new Set([
  3, // INVALID_ARGUMENT
  5, // NOT_FOUND
  6, // ALREADY_EXISTS
  7, // PERMISSION_DENIED
  9, // FAILED_PRECONDITION
  16, // UNAUTHENTICATED
]);

const INFRA_GRPC_CODES = new Set([
  4, // DEADLINE_EXCEEDED
  8, // RESOURCE_EXHAUSTED
  10, // ABORTED
  13, // INTERNAL
  14, // UNAVAILABLE
]);

const SETUP_ERROR_NAMES = new Set([
  "AuthenticationError",
  "PermissionDeniedError",
  "NotFoundError",
]);

export interface BoxdExecStreamLike {
  stdout: AsyncIterable<Uint8Array>;
  stderr: AsyncIterable<Uint8Array>;
  wait(): Promise<number>;
  close(): void;
}

export type BoxdProxyAuthSetting = "on" | "off" | "inherit";

export interface BoxdCreatedProxyLike {
  name: string;
  port: number;
  auth: boolean;
  authSetting: BoxdProxyAuthSetting;
}

export interface BoxdProxyLike {
  name: string | null;
  machineId: string;
  machineName: string;
  domain: string;
  port: number;
  portMode: "locked" | "auto";
  isDefault: boolean;
  auth: boolean;
  authSetting: BoxdProxyAuthSetting;
}

export interface BoxdProxiesLike {
  create(
    machine: string,
    name: string,
    port: number,
    opts?: { auth?: BoxdProxyAuthSetting },
  ): Promise<BoxdCreatedProxyLike>;
  list(machine: string): Promise<BoxdProxyLike[]>;
  setPort?(
    machine: string,
    port: number,
    params?: { name?: string },
  ): Promise<void>;
  setAuth?(
    machine: string,
    auth: BoxdProxyAuthSetting,
    params?: { name?: string },
  ): Promise<unknown>;
}

export interface BoxdClientLike {
  machines: {
    proxies?: BoxdProxiesLike;
    create(params: {
      name?: string;
      image?: string;
      config?: {
        vcpu?: number;
        memory?: string;
        ssh?: boolean;
      };
      isolated?: boolean;
      deleteAfter?: number;
      labels?: Record<string, string>;
    }): Promise<{ id: string; name?: string }>;
    waitUntilReady(
      id: string,
      params?: { timeout?: number; pollInterval?: number },
    ): Promise<unknown>;
    exec(
      id: string,
      params: { command: string; cwd?: string; timeout?: number },
    ): Promise<{
      stdout: string;
      stderr: string;
      exitCode: number;
      success: boolean;
    }>;
    streamExec?(
      id: string,
      params: { command: string; cwd?: string; closeStdin?: boolean },
    ): BoxdExecStreamLike;
    setDeleteAfter?(id: string, seconds: number): Promise<Date | null>;
    usage?(id: string): Promise<{
      costMicro: number;
      currency: string;
      complete: boolean;
      seconds?: { running?: number };
    }>;
    fs?: {
      write(
        id: string,
        path: string,
        data: Uint8Array | string,
      ): Promise<unknown>;
      read(id: string, path: string): Promise<Uint8Array>;
    };
    delete(id: string): Promise<void>;
  };
  close?(): Promise<void>;
}

export type BoxdClientFactory = (
  creds: ResolvedBoxdCredentials,
) => Promise<BoxdClientLike>;

export interface ResolvedBoxdCredentials {
  apiKey: string;
  region?: string;
  isByok?: boolean;
}

interface BoxdModuleLike {
  Boxd: new (opts: {
    apiKey: string;
    region?: string;
    baseURL?: string;
    maxRetries?: number;
  }) => BoxdClientLike;
}

function resolveBoxdCredentials(
  creds: ProviderCredentials | undefined,
  env: ProviderEnv,
): ResolvedBoxdCredentials | null {
  const fromCreds = creds?.boxdApiKey?.trim();
  const fromCredsRegion = creds?.boxdRegion?.trim();

  if (fromCreds) {
    const region = fromCredsRegion || undefined;
    return { apiKey: fromCreds, region, isByok: true };
  }
  // A caller-supplied region alone is an incomplete caller set, never
  // completed from the environment, matching `isByokProviderConfigured`.
  if (fromCredsRegion) {
    return null;
  }
  if (creds?.byokOnly) {
    return null;
  }

  const fromEnv = env.BOXD_API_KEY?.trim();
  if (!fromEnv) {
    return null;
  }
  const region = env.BOXD_REGION?.trim() || undefined;
  return { apiKey: fromEnv, region, isByok: false };
}

function buildMachineName(runId: string, attemptNumber: number): string {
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

function extractBoxdErrorFields(err: unknown): {
  name: string;
  grpcCode: number | undefined;
  httpStatus: number | undefined;
  reason: string;
  message: string;
} {
  if (!err || typeof err !== "object") {
    return {
      name: "",
      grpcCode: undefined,
      httpStatus: undefined,
      reason: "",
      message: String(err),
    };
  }
  const record = err as Record<string, unknown>;
  const name =
    err instanceof Error && err.name
      ? err.name
      : typeof record.name === "string"
        ? record.name
        : typeof (err as { constructor?: { name?: string } }).constructor
              ?.name === "string"
          ? (err as { constructor: { name: string } }).constructor.name
          : "";
  const grpcCode =
    typeof record.grpcCode === "number"
      ? record.grpcCode
      : typeof record.code === "number"
        ? record.code
        : undefined;
  const httpStatus =
    typeof record.httpStatus === "number"
      ? record.httpStatus
      : typeof record.status === "number"
        ? record.status
        : typeof record.statusCode === "number"
          ? record.statusCode
          : undefined;
  const reason = typeof record.reason === "string" ? record.reason : "";
  const message =
    err instanceof Error
      ? err.message
      : typeof record.message === "string"
        ? record.message
        : "Boxd sandbox error";
  return { name, grpcCode, httpStatus, reason, message };
}

function isBoxdNotFound(err: unknown): boolean {
  const { name, grpcCode, httpStatus, reason } = extractBoxdErrorFields(err);
  return (
    name === "NotFoundError" ||
    grpcCode === 5 ||
    httpStatus === 404 ||
    reason === "not_found"
  );
}

function isBoxdConflict(err: unknown): boolean {
  const { name, grpcCode, httpStatus, reason } = extractBoxdErrorFields(err);
  return (
    name === "ConflictError" ||
    name === "AlreadyExistsError" ||
    grpcCode === 6 ||
    httpStatus === 409 ||
    reason === "already_exists" ||
    reason === "conflict"
  );
}

/** The abort a Run or Session boot rejects with. */
function boxdBootCancelled(kind: "run" | "session"): ProviderAdapterError {
  return new ProviderAdapterError(
    "boxd",
    "infra",
    kind === "run"
      ? "Sandbox boot cancelled on Boxd"
      : "Session boot cancelled on Boxd",
    499,
  );
}

/** The abort a caller-cancelled command rejects with. */
function boxdCommandAborted(): ProviderAdapterError {
  return new ProviderAdapterError(
    "boxd",
    "command",
    "Boxd command was aborted",
    408,
  );
}

export function classifyBoxdError(err: unknown): ProviderAdapterError {
  if (isPreviewAbortError(err)) throw err;
  if (err instanceof ProviderAdapterError) {
    return err;
  }

  const { name, grpcCode, httpStatus, message } = extractBoxdErrorFields(err);
  const derivedStatus =
    httpStatus ??
    (grpcCode === 16
      ? 401
      : grpcCode === 7
        ? 403
        : grpcCode === 5
          ? 404
          : grpcCode === 6
            ? 409
            : grpcCode === 3 || grpcCode === 9
              ? 400
              : grpcCode === 4
                ? 408
                : grpcCode === 8
                  ? 429
                  : grpcCode === 13 || grpcCode === 14
                    ? 503
                    : undefined);

  if (
    !SETUP_ERROR_NAMES.has(name) &&
    (grpcCode === 4 || httpStatus === 408 || /timed?\s*out/i.test(message))
  ) {
    return new ProviderAdapterError(
      "boxd",
      "infra",
      message,
      derivedStatus ?? 408,
    );
  }

  if (
    SETUP_ERROR_NAMES.has(name) ||
    (grpcCode !== undefined && SETUP_GRPC_CODES.has(grpcCode)) ||
    httpStatus === 400 ||
    httpStatus === 401 ||
    httpStatus === 403 ||
    httpStatus === 404 ||
    httpStatus === 409 ||
    httpStatus === 422
  ) {
    return new ProviderAdapterError("boxd", "setup", message, derivedStatus);
  }

  if (
    (grpcCode !== undefined && INFRA_GRPC_CODES.has(grpcCode)) ||
    name === "APIConnectionError" ||
    name === "RateLimitError" ||
    httpStatus === 429 ||
    (httpStatus !== undefined && httpStatus >= 500)
  ) {
    return new ProviderAdapterError("boxd", "infra", message, derivedStatus);
  }

  return new ProviderAdapterError("boxd", "infra", message, derivedStatus);
}

async function defaultBoxdClientFactory(
  creds: ResolvedBoxdCredentials,
): Promise<BoxdClientLike> {
  const { Boxd } = await importOptionalPackage<BoxdModuleLike>(
    "@boxd-sh/sdk",
    "boxd",
    "Boxd",
  );
  return new Boxd({
    apiKey: creds.apiKey,
    ...(creds.region ? { region: creds.region } : {}),
    ...(creds.isByok ? { baseURL: "https://boxd.sh:9443" } : {}),
    maxRetries: 1,
  });
}

async function drainByteStream(
  iterable: AsyncIterable<Uint8Array>,
  onChunk?: (text: string) => void,
): Promise<string> {
  const decoder = new TextDecoder();
  let collected = "";

  for await (const chunk of iterable) {
    const text = decoder.decode(chunk, { stream: true });
    if (text) {
      collected += text;
      onChunk?.(text);
    }
  }

  const tail = decoder.decode();
  if (tail) {
    collected += tail;
    onChunk?.(tail);
  }

  return collected;
}

/**
 * Builds the file-backed detached job start script. The canonical
 * implementation lives in `guestExec.js`; this wrapper keeps the historical
 * positional signature exported by `@kubik-dev/sdk/providers/boxd`.
 */
export function buildBoxdDetachedStartScript(
  jobDir: string,
  command: string,
  cwd?: string,
): string {
  return buildFileBackedDetachedStartScript({ jobDir, command, cwd });
}

/**
 * Builds the BusyBox-safe detached job poll script; see
 * `buildFileBackedDetachedPollScript` for the shared contract.
 */
export function buildBoxdDetachedPollScript(
  jobDir: string,
  stdoutOffset: number,
  stderrOffset: number,
  maxBytes: number,
): string {
  return buildFileBackedDetachedPollScript(
    jobDir,
    stdoutOffset,
    stderrOffset,
    maxBytes,
  );
}

/**
 * Parses a detached job poll, failing closed with a 502 infra error on
 * malformed output; see `parseFileBackedDetachedPollOutput` for the shared
 * contract.
 */
export function parseBoxdDetachedPollOutput(
  rawStdout: string,
  stdoutOffset: number,
  stderrOffset: number,
): DetachedPollResult {
  return parseFileBackedDetachedPollOutput("boxd", rawStdout, {
    stdoutOffset,
    stderrOffset,
  });
}

async function execViaStream(
  client: BoxdClientLike,
  machineId: string,
  command: string,
  opts: SessionExecOptions,
): Promise<ExecResult> {
  const startedAt = Date.now();
  const safeCwd = opts.cwd?.trim()
    ? assertSafeSandboxPath(opts.cwd)
    : undefined;
  if (opts.signal?.aborted) throw boxdCommandAborted();
  const stream = client.machines.streamExec!(machineId, {
    command,
    ...(safeCwd ? { cwd: safeCwd } : {}),
    closeStdin: true,
  });

  const timeoutMs = Math.max(1, opts.timeoutSeconds) * 1000;
  let timer: ReturnType<typeof setTimeout> | undefined;

  const execAll = Promise.all([
    drainByteStream(stream.stdout, opts.onStdout),
    drainByteStream(stream.stderr, opts.onStderr),
    stream.wait(),
  ]);
  void execAll.catch(() => {});

  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      try {
        stream.close();
      } catch {
        // Ignore stream close errors during timeout teardown.
      }
      reject(
        new ProviderAdapterError(
          "boxd",
          "command",
          `Boxd command timed out after ${opts.timeoutSeconds}s`,
          408,
        ),
      );
    }, timeoutMs);
  });

  try {
    // A caller abort races the stream: closing it ends the drains, while the
    // remote command keeps running until the machine is deleted.
    const [stdout, stderr, exitCode] = await abortable(
      Promise.race([execAll, timeoutPromise]),
      opts.signal,
      () => {
        try {
          stream.close();
        } catch {
          // Ignore stream close errors during abort teardown.
        }
        return boxdCommandAborted();
      },
    );
    return {
      exitCode: exitCode ?? 0,
      stdout,
      stderr,
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  } catch (error) {
    const classified = classifyBoxdError(error);
    if (classified.status === 408) {
      throw new ProviderAdapterError(
        "boxd",
        "command",
        classified.message,
        408,
      );
    }
    throw classified;
  } finally {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  }
}

async function execViaUnaryFallback(
  client: BoxdClientLike,
  machineId: string,
  command: string,
  opts: SessionExecOptions,
): Promise<ExecResult> {
  const startedAt = Date.now();
  const safeCwd = opts.cwd?.trim()
    ? assertSafeSandboxPath(opts.cwd)
    : undefined;
  if (opts.signal?.aborted) throw boxdCommandAborted();
  try {
    // The client call carries no signal, so the caller's abort races it; the
    // command itself keeps running until the machine is deleted.
    const res = await abortable(
      client.machines.exec(machineId, {
        command,
        ...(safeCwd ? { cwd: safeCwd } : {}),
        timeout: Math.max(1, opts.timeoutSeconds) * 1000,
      }),
      opts.signal,
      () => boxdCommandAborted(),
    );
    const stdout = res.stdout ?? "";
    const stderr = res.stderr ?? "";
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
    const classified = classifyBoxdError(error);
    if (classified.status === 408) {
      throw new ProviderAdapterError(
        "boxd",
        "command",
        classified.message,
        408,
      );
    }
    throw classified;
  }
}

function buildBoxdSessionHandle(
  client: BoxdClientLike,
  machineId: string,
): SessionSandboxHandle {
  const execForeground = async (
    command: string,
    opts: SessionExecOptions,
  ): Promise<ExecResult> => {
    if (
      (opts.onStdout || opts.onStderr) &&
      typeof client.machines.streamExec === "function"
    ) {
      return await execViaStream(client, machineId, command, opts);
    }
    return await execViaUnaryFallback(client, machineId, command, opts);
  };

  return {
    nativeId: machineId,

    exec: execForeground,

    async startDetached(
      command: string,
      opts?: { cwd?: string; cmdId?: string },
    ): Promise<DetachedStartResult> {
      const cmdToken = (opts?.cmdId ?? globalThis.crypto.randomUUID())
        .replace(/[^a-zA-Z0-9_-]/g, "")
        .slice(0, 48);
      const res = await execForeground(
        buildFileBackedDetachedStartScript({
          jobDir: `${GUEST_JOBS_DIR}/${cmdToken}`,
          command,
          cwd: opts?.cwd,
        }),
        { timeoutSeconds: 30 },
      );
      const pid = parseFileBackedDetachedStartPid("boxd", res);
      return {
        remoteCommandRef: `${cmdToken}:${pid}`,
        pid,
      };
    },

    async pollDetached(
      remoteCommandRef: string,
      opts: DetachedPollOptions,
    ): Promise<DetachedPollResult> {
      const colonIdx = remoteCommandRef.indexOf(":");
      const cmdToken =
        colonIdx > 0 ? remoteCommandRef.slice(0, colonIdx) : remoteCommandRef;
      if (!/^[a-zA-Z0-9_-]{4,64}$/.test(cmdToken)) {
        return {
          status: "lost",
          stdoutChunk: "",
          stderrChunk: "",
          nextStdoutOffset: opts.stdoutOffset,
          nextStderrOffset: opts.stderrOffset,
        };
      }

      const pollScript = buildFileBackedDetachedPollScript(
        `${GUEST_JOBS_DIR}/${cmdToken}`,
        opts.stdoutOffset,
        opts.stderrOffset,
        opts.maxBytes,
      );
      try {
        const res = await execForeground(pollScript, { timeoutSeconds: 15 });
        // Fail closed: a non-zero probe exit means the poll script itself
        // failed, so never silently report "running" from partial output.
        if (res.exitCode !== 0) {
          throw new ProviderAdapterError(
            "boxd",
            "infra",
            res.stderr || "Boxd detached poll probe failed",
            502,
          );
        }
        return parseFileBackedDetachedPollOutput("boxd", res.stdout, opts);
      } catch (error) {
        if (isBoxdNotFound(error)) {
          return {
            status: "lost",
            stdoutChunk: "",
            stderrChunk: "",
            nextStdoutOffset: opts.stdoutOffset,
            nextStderrOffset: opts.stderrOffset,
          };
        }
        throw classifyBoxdError(error);
      }
    },

    async killDetached(remoteCommandRef: string): Promise<void> {
      const pid = parseDetachedRemotePid(remoteCommandRef);
      if (pid === null) return;

      try {
        await execForeground(buildDetachedPidKillCommand(pid), {
          timeoutSeconds: 15,
        });
      } catch (error) {
        if (isBoxdNotFound(error)) return;
        throw classifyBoxdError(error);
      }
    },

    async writeFile(path: string, bytes: Uint8Array): Promise<void> {
      if (!client.machines.fs?.write) {
        throw new ProviderAdapterError(
          "boxd",
          "setup",
          "Boxd machines.fs.write API is unavailable",
          501,
        );
      }
      const safePath = assertSafeSandboxPath(path);
      try {
        await client.machines.fs.write(machineId, safePath, bytes);
      } catch (error) {
        throw classifyBoxdError(error);
      }
    },

    async readFile(path: string, maxBytes: number): Promise<Uint8Array> {
      if (!client.machines.fs?.read) {
        throw new ProviderAdapterError(
          "boxd",
          "setup",
          "Boxd machines.fs.read API is unavailable",
          501,
        );
      }
      const safePath = assertSafeSandboxPath(path);
      try {
        const sizeRes = await execForeground(
          buildRemoteRegularFileSizeProbeCommand(shellQuote(safePath)),
          { timeoutSeconds: 15 },
        );
        assertRemoteRegularFileProbeWithinLimit(sizeRes, maxBytes, "boxd");
        const bytes = await client.machines.fs.read(machineId, safePath);
        if (bytes.byteLength > maxBytes) {
          throw new ProviderAdapterError(
            "boxd",
            "setup",
            `Remote file exceeds ${maxBytes} bytes limit`,
            413,
          );
        }
        return bytes;
      } catch (error) {
        throw classifyBoxdError(error);
      }
    },

    async uploadArchive(dir: string, tarGzBytes: Uint8Array): Promise<void> {
      if (!client.machines.fs?.write) {
        throw new ProviderAdapterError(
          "boxd",
          "setup",
          "Boxd machines.fs.write API is unavailable",
          501,
        );
      }
      await uploadGuestArchive({
        providerId: "boxd",
        dir,
        tarGzBytes,
        writeBytes: async (path, bytes) => {
          await client.machines.fs!.write(machineId, path, bytes);
        },
        exec: execForeground,
        timeoutSeconds: 60,
      });
    },

    async downloadArchive(dir: string, maxBytes: number): Promise<Uint8Array> {
      if (!client.machines.fs?.read) {
        throw new ProviderAdapterError(
          "boxd",
          "setup",
          "Boxd machines.fs.read API is unavailable",
          501,
        );
      }
      try {
        return await downloadGuestArchive({
          providerId: "boxd",
          dir,
          maxBytes,
          exec: execForeground,
          readBytes: (path) => client.machines.fs!.read(machineId, path),
          timeoutSeconds: 60,
        });
      } catch (error) {
        if (error instanceof ProviderAdapterError) throw error;
        throw classifyBoxdError(error);
      }
    },

    async renewTtl(
      ttlSeconds: number,
    ): Promise<{ providerRenewed: boolean; note?: string }> {
      if (typeof client.machines.setDeleteAfter !== "function") {
        return {
          providerRenewed: false,
          note: "Boxd setDeleteAfter API unavailable",
        };
      }
      const deleteAfter = Math.max(60, Math.round(ttlSeconds) + 120);
      try {
        await client.machines.setDeleteAfter(machineId, deleteAfter);
        return {
          providerRenewed: true,
          note: `Boxd deleteAfter renewed to ${deleteAfter}s`,
        };
      } catch (error) {
        throw classifyBoxdError(error);
      }
    },

    async getUsageSummary(): Promise<ProviderUsageSummary | null> {
      if (typeof client.machines.usage !== "function") return null;
      const report = await client.machines.usage(machineId);
      if (!report.complete && report.costMicro <= 0) {
        return null;
      }
      return {
        costUsd: Number((Math.max(0, report.costMicro) / 1_000_000).toFixed(6)),
        exact: report.complete,
        runningSeconds: report.seconds?.running,
        currency: report.currency,
      };
    },

    async getPreviewUrl(
      port: number,
      opts?: AdapterPreviewUrlOptions,
    ): Promise<PreviewUrl> {
      throwIfPreviewAborted(opts?.signal);
      const validPort = assertPreviewPort("boxd", port);
      const access = opts?.access ?? "auto";
      if (access === "signed") {
        throw previewUnsupportedError(
          "boxd",
          "Boxd preview URLs are public-only; signed access is unsupported",
        );
      }
      const proxies = client.machines.proxies;
      if (!proxies) {
        throw previewUnsupportedError(
          "boxd",
          "Boxd SDK proxies API is unavailable",
        );
      }
      const name = `kubik-p-${validPort}`;
      try {
        // The SDK calls carry no signal, so the caller's abort races each
        // one; a proxy that lands after the abort stays until the machine is
        // deleted at session close, and serves nothing the caller did not
        // already ask to expose.
        const proxiesOnMachine = await racePreviewAbort(
          proxies.list(machineId),
          opts?.signal,
        );
        throwIfPreviewAborted(opts?.signal);
        const existing = proxiesOnMachine.find((proxy) => proxy.name === name);
        if (existing) {
          if (existing.port !== validPort || existing.portMode !== "locked") {
            if (typeof proxies.setPort !== "function") {
              throw previewUnsupportedError(
                "boxd",
                "Boxd proxy setPort API is unavailable",
              );
            }
            throwIfPreviewAborted(opts?.signal);
            await racePreviewAbort(
              proxies.setPort(machineId, validPort, { name }),
              opts?.signal,
            );
          }
          if (existing.authSetting !== "off") {
            if (typeof proxies.setAuth !== "function") {
              throw previewUnsupportedError(
                "boxd",
                "Boxd proxy setAuth API is unavailable",
              );
            }
            throwIfPreviewAborted(opts?.signal);
            await racePreviewAbort(
              proxies.setAuth(machineId, "off", { name }),
              opts?.signal,
            );
          }
        } else {
          try {
            throwIfPreviewAborted(opts?.signal);
            await racePreviewAbort(
              proxies.create(machineId, name, validPort, { auth: "off" }),
              opts?.signal,
            );
          } catch (error) {
            if (!isBoxdConflict(error)) throw error;
          }
        }
        throwIfPreviewAborted(opts?.signal);
        const listed = await racePreviewAbort(
          proxies.list(machineId),
          opts?.signal,
        );
        const resolved = listed.find((proxy) => proxy.name === name);
        const domain = resolved?.domain?.trim();
        if (!resolved || !domain) {
          throw new ProviderAdapterError(
            "boxd",
            "infra",
            "Boxd proxy domain is unavailable",
            502,
          );
        }
        const isBareHost = /^(?:[^\s:/?#\\@]+|\[[^\]]+\])(?::\d+)?$/.test(
          domain,
        );
        const url = assertHttpsPreviewUrl(
          "boxd",
          isBareHost ? `https://${domain}` : domain,
        );
        return {
          url,
          expiresAt: null,
          access: "public",
          port: validPort,
        };
      } catch (error) {
        const classified = classifyBoxdError(error);
        if (classified.status === 422 || classified.status === 501) {
          throw previewUnsupportedError("boxd", classified.message);
        }
        throw classified;
      }
    },

    async kill(): Promise<void> {
      try {
        await client.machines.delete(machineId);
      } catch (error) {
        if (isBoxdNotFound(error)) return;
        throw classifyBoxdError(error);
      } finally {
        await client.close?.().catch(() => {});
      }
    },

    async dispose(): Promise<void> {
      await client.close?.().catch(() => {});
    },
  };
}

export function createBoxdAdapter(
  clientFactory: BoxdClientFactory = defaultBoxdClientFactory,
  env: ProviderEnv = getDefaultProcessEnv(),
): SandboxProviderAdapter {
  return {
    descriptor: BOXD_DESCRIPTOR,

    configured(creds?: ProviderCredentials): boolean {
      return resolveBoxdCredentials(creds, env) !== null;
    },

    async create(
      spec: SandboxCreateSpec,
      creds?: ProviderCredentials,
    ): Promise<SandboxHandle> {
      const resolved = resolveBoxdCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "boxd",
          "setup",
          "BOXD_API_KEY is not configured",
          401,
        );
      }

      const client = await clientFactory(resolved);
      const deleteAfter = Math.max(60, Math.ceil(spec.timeoutSeconds) + 60);
      const size = spec.size ?? BOXD_DESCRIPTOR.defaultSize;
      if (spec.signal?.aborted) throw boxdBootCancelled("run");
      let machine: { id: string; name?: string };
      const machineName = buildMachineName(spec.runId, spec.attemptNumber);
      // The client call carries no signal, so the caller's abort races it;
      // the create itself keeps running after the abort.
      const pendingCreate = client.machines.create({
        name: machineName,
        config: {
          vcpu: size.vcpu,
          memory: `${size.memoryGb}G`,
          ssh: false,
        },
        isolated: true,
        deleteAfter,
        labels: {
          "kubik-run": spec.runId,
          "kubik-attempt": String(spec.attemptNumber),
        },
      });

      try {
        machine = await abortable(pendingCreate, spec.signal, () =>
          boxdBootCancelled("run"),
        );
      } catch (error) {
        if (spec.signal?.aborted) {
          // A machine that lands after the abort is deleted: a caller that
          // tracks pending cleanups is told at once, and the create promise
          // stays pending through the delete for everyone else, so the raced
          // cleanup covers it. The client closes once that settles either way.
          const lateCreate: Promise<LateCreate<{ id: string; name?: string }>> =
            pendingCreate.then(
              (late) => ({ kind: "owned", resource: late }),
              (): LateCreate<{ id: string; name?: string }> => ({
                kind: "failed",
              }),
            );
          const cleanup = observeLateCreateCleanup({
            lateCreate,
            remove: (late) => client.machines.delete(late.id),
            describe: (late) => late.id,
            track: spec.trackPendingCleanup,
            provider: "boxd",
            target: machineName,
            secrets: [resolved.apiKey],
          });
          const closed = cleanup.finally(() =>
            client.close?.().catch(() => {}),
          );
          if (!spec.trackPendingCleanup) await closed;
        } else {
          await client.close?.().catch(() => {});
        }
        throw reclassifySizeRejection(
          "boxd",
          classifyBoxdError(error),
          spec.signal?.aborted ? undefined : spec.size,
        );
      }

      try {
        await abortable(
          client.machines.waitUntilReady(machine.id, {
            timeout: Math.min(
              90_000,
              Math.max(15_000, spec.timeoutSeconds * 1000),
            ),
          }),
          spec.signal,
          () => boxdBootCancelled("run"),
        );
      } catch (error) {
        if (spec.signal?.aborted) {
          // The machine exists: a caller that tracks pending cleanups is
          // told at once, and the create promise stays pending through the
          // delete for everyone else, so the raced cleanup covers it. The
          // client closes once that settles either way.
          const lateCreate: Promise<LateCreate<{ id: string; name?: string }>> =
            Promise.resolve({ kind: "owned", resource: machine });
          const cleanup = observeLateCreateCleanup({
            lateCreate,
            remove: (existing) => client.machines.delete(existing.id),
            describe: (existing) => existing.id,
            track: spec.trackPendingCleanup,
            provider: "boxd",
            target: machineName,
            secrets: [resolved.apiKey],
          });
          const closed = cleanup.finally(() =>
            client.close?.().catch(() => {}),
          );
          if (!spec.trackPendingCleanup) await closed;
        } else {
          await client.machines.delete(machine.id).catch(() => {});
          await client.close?.().catch(() => {});
        }
        throw classifyBoxdError(error);
      }

      return {
        nativeId: machine.id,

        async exec(command: string, opts: ExecOptions): Promise<ExecResult> {
          if (
            (opts.onStdout || opts.onStderr) &&
            typeof client.machines.streamExec === "function"
          ) {
            return await execViaStream(client, machine.id, command, opts);
          }
          return await execViaUnaryFallback(client, machine.id, command, opts);
        },

        async kill(): Promise<void> {
          try {
            await client.machines.delete(machine.id);
          } catch (error) {
            if (isBoxdNotFound(error)) return;
            throw classifyBoxdError(error);
          } finally {
            await client.close?.().catch(() => {});
          }
        },
      };
    },

    async killByRef(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<void> {
      const resolved = resolveBoxdCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "boxd",
          "setup",
          "BOXD_API_KEY is not configured",
          401,
        );
      }

      const client = await clientFactory(resolved);
      try {
        await client.machines.delete(sandboxRef);
      } catch (error) {
        if (isBoxdNotFound(error)) {
          return;
        }
        throw classifyBoxdError(error);
      } finally {
        await client.close?.().catch(() => {});
      }
    },

    async createSessionSandbox(
      spec: SessionCreateSpec,
      creds?: ProviderCredentials,
    ): Promise<SessionSandboxHandle> {
      const resolved = resolveBoxdCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "boxd",
          "setup",
          "BOXD_API_KEY is not configured",
          401,
        );
      }

      const client = await clientFactory(resolved);
      const deleteAfter = Math.max(60, Math.ceil(spec.ttlSeconds) + 120);
      const size = spec.size ?? BOXD_DESCRIPTOR.defaultSize;
      if (spec.signal?.aborted) throw boxdBootCancelled("session");
      let machine: { id: string; name?: string };
      const machineName = buildMachineName(spec.sessionId, spec.attemptNumber);
      // The client call carries no signal, so the caller's abort races it;
      // the create itself keeps running after the abort.
      const pendingCreate = client.machines.create({
        name: machineName,
        ...(spec.image ? { image: spec.image } : {}),
        config: {
          vcpu: size.vcpu,
          memory: `${size.memoryGb}G`,
          ssh: false,
        },
        isolated: true,
        deleteAfter,
        labels: {
          "kubik-session": spec.sessionId,
          "kubik-attempt": String(spec.attemptNumber),
        },
      });

      try {
        machine = await abortable(pendingCreate, spec.signal, () =>
          boxdBootCancelled("session"),
        );
      } catch (error) {
        if (spec.signal?.aborted) {
          // A machine that lands after the abort is deleted: a caller that
          // tracks pending cleanups is told at once, and the create promise
          // stays pending through the delete for everyone else, so the raced
          // cleanup covers it. The client closes once that settles either way.
          const lateCreate: Promise<LateCreate<{ id: string; name?: string }>> =
            pendingCreate.then(
              (late) => ({ kind: "owned", resource: late }),
              (): LateCreate<{ id: string; name?: string }> => ({
                kind: "failed",
              }),
            );
          const cleanup = observeLateCreateCleanup({
            lateCreate,
            remove: (late) => client.machines.delete(late.id),
            describe: (late) => late.id,
            track: spec.trackPendingCleanup,
            provider: "boxd",
            target: machineName,
            secrets: [resolved.apiKey],
          });
          const closed = cleanup.finally(() =>
            client.close?.().catch(() => {}),
          );
          if (!spec.trackPendingCleanup) await closed;
        } else {
          await client.close?.().catch(() => {});
        }
        throw reclassifySizeRejection(
          "boxd",
          classifyBoxdError(error),
          spec.signal?.aborted ? undefined : spec.size,
          spec.image,
        );
      }

      if (spec.signal?.aborted) {
        // A create that resolved while its caller was aborting: the
        // machine exists, so it is deleted before the caller is told.
        await client.machines.delete(machine.id).catch(() => {});
        await client.close?.().catch(() => {});
        throw boxdBootCancelled("session");
      }

      try {
        await abortable(
          client.machines.waitUntilReady(machine.id, {
            timeout: spec.image
              ? (spec.createTimeoutMs ?? IMAGE_SESSION_CREATE_DEADLINE_MS)
              : Math.min(90_000, Math.max(30_000, spec.ttlSeconds * 1000)),
          }),
          spec.signal,
          () => boxdBootCancelled("session"),
        );
      } catch (error) {
        if (spec.signal?.aborted) {
          // The machine exists: a caller that tracks pending cleanups is
          // told at once, and the create promise stays pending through the
          // delete for everyone else, so the raced cleanup covers it. The
          // client closes once that settles either way.
          const lateCreate: Promise<LateCreate<{ id: string; name?: string }>> =
            Promise.resolve({ kind: "owned", resource: machine });
          const cleanup = observeLateCreateCleanup({
            lateCreate,
            remove: (existing) => client.machines.delete(existing.id),
            describe: (existing) => existing.id,
            track: spec.trackPendingCleanup,
            provider: "boxd",
            target: machineName,
            secrets: [resolved.apiKey],
          });
          const closed = cleanup.finally(() =>
            client.close?.().catch(() => {}),
          );
          if (!spec.trackPendingCleanup) await closed;
        } else {
          await client.machines.delete(machine.id).catch(() => {});
          await client.close?.().catch(() => {});
        }
        throw classifyBoxdError(error);
      }

      return buildBoxdSessionHandle(client, machine.id);
    },

    async connectSessionSandbox(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<SessionSandboxHandle> {
      const resolved = resolveBoxdCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "boxd",
          "setup",
          "BOXD_API_KEY is not configured",
          401,
        );
      }
      const client = await clientFactory(resolved);
      return buildBoxdSessionHandle(client, sandboxRef);
    },

    async getUsageByRef(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<ProviderUsageSummary | null> {
      const resolved = resolveBoxdCredentials(creds, env);
      if (!resolved) return null;

      const client = await clientFactory(resolved);
      if (typeof client.machines.usage !== "function") {
        await client.close?.().catch(() => {});
        return null;
      }

      try {
        const report = await client.machines.usage(sandboxRef);
        if (!report.complete && report.costMicro <= 0) {
          return null;
        }
        return {
          costUsd: Number(
            (Math.max(0, report.costMicro) / 1_000_000).toFixed(6),
          ),
          exact: report.complete,
          runningSeconds: report.seconds?.running,
          currency: report.currency,
        };
      } catch {
        return null;
      } finally {
        await client.close?.().catch(() => {});
      }
    },
  };
}
