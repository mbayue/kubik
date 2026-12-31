import {
  assertHttpsPreviewUrl,
  assertPreviewPort,
  isPreviewAbortError,
  throwIfPreviewAborted,
  previewUnsupportedError,
  type AdapterPreviewUrlOptions,
  ProviderAdapterError,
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
import {
  assertSafeSandboxPath,
  createTarGz,
  extractTarGz,
  shellQuote,
} from "./archive.js";
import { PROVIDER_CATALOG } from "./catalog.js";
import {
  getDefaultProcessEnv,
  importOptionalPackage,
  type ProviderEnv,
} from "./env.js";
import { redactSensitiveText } from "../redaction.js";
import { createRestClient, type RestClient } from "./restClient.js";
import { base64ToUint8Array, decodeUtf8BoundarySafe } from "./utf8.js";

export const INSTABOX_DESCRIPTOR: ProviderDescriptor = PROVIDER_CATALOG.find(
  (p) => p.id === "instabox",
)!;

const DEFAULT_INSTABOX_API_URL = "https://api.instabox.sh";
const MAX_EXEC_TIMEOUT_MS = 600_000;
const CREATE_OP_TIMEOUT_MS = 90_000;
const REQUEST_TIMEOUT_MS = 30_000;
/** Longest JSON reply read from the API; an operation or lease reply is a few hundred bytes. */
const MAX_REPLY_BYTES = 4 * 1024 * 1024;

/** InstaBox reserves the desktop port and Orca's control port from publication. */
const INSTABOX_RESERVED_PREVIEW_PORTS = new Set([5901, 6768]);

const SETUP_CODES = new Set([
  "spec_not_allowed",
  "template_not_allowed",
  "retired_option",
  "bad_request",
  "missing_api_key",
  "permission_denied",
  "insufficient_scope",
  "not_found",
  "unknown_field",
]);

const INFRA_CODES = new Set([
  "credit_exhausted",
  "quota_exceeded",
  "rate_limited",
  "concurrency_limit",
  "operation_timeout",
  "operation_failed",
  "service_unavailable",
]);

export interface InstaboxOperationLike {
  id: string;
  machineId: string;
  state: "queued" | "running" | "succeeded" | "failed";
  error?: {
    code?: string;
    message?: string;
    status?: number;
  } | null;
}

export interface InstaboxCommandResultLike {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  truncated?: boolean;
  error?: string;
}

export interface InstaboxCommandHandleLike {
  pid: number;
  jobId: string;
  kill?(): Promise<boolean>;
}

export interface InstaboxSandboxUsageLike {
  runningSeconds: number;
  vcpuSeconds: number;
  memGiBSeconds: number;
  diskGiBSeconds?: number;
  gpuUSD?: number;
}

export interface InstaboxPublishedPortLike {
  port: number;
  url: string;
  access: "public" | "private";
  token?: string;
  tokenUrl?: string;
}

export interface InstaboxPortsLike {
  publish(
    port: number,
    opts?: {
      name?: string;
      access?: "public" | "private";
      rotateToken?: boolean;
    },
  ): Promise<InstaboxPublishedPortLike>;
}

export interface InstaboxSandboxLike {
  readonly sandboxId: string;
  ports?: InstaboxPortsLike;
  commands: {
    run(
      command: string,
      opts?: {
        cwd?: string;
        envs?: Record<string, string>;
        timeoutMs?: number;
        background?: boolean;
        onStdout?: (chunk: string) => unknown;
        onStderr?: (chunk: string) => unknown;
      },
    ): Promise<InstaboxCommandResultLike | InstaboxCommandHandleLike>;
  };
  files?: {
    write(path: string, data: string | Uint8Array): Promise<unknown>;
    read(
      path: string,
      opts: { format: "bytes"; maxBytes?: number },
    ): Promise<Uint8Array>;
  };
  kill(): Promise<boolean>;
}

export interface InstaboxCreateMachinePayload {
  name: string;
  templateId: string;
  vault: false;
  secrets: [];
  envSecrets: [];
  deleteAfterSeconds: number;
  archiveSeconds: number;
  metadata: Record<string, string>;
}

export interface InstaboxClientLike {
  createMachine(
    payload: InstaboxCreateMachinePayload,
  ): Promise<InstaboxOperationLike>;
  getOperation(operationId: string): Promise<InstaboxOperationLike>;
  connectSandbox(sandboxId: string): Promise<InstaboxSandboxLike>;
  createSandboxFallback(
    template: string,
    opts: {
      name: string;
      vault: false;
      archiveMs: number;
      metadata: Record<string, string>;
    },
  ): Promise<InstaboxSandboxLike>;
  killById(sandboxId: string): Promise<boolean>;
  putActivityLease?(
    sandboxId: string,
    leaseId: string,
    ttlSeconds: number,
  ): Promise<boolean>;
  getUsage?(sandboxId: string): Promise<InstaboxSandboxUsageLike | null>;
}

export type InstaboxClientFactory = (
  apiKey: string,
  apiUrl: string,
) => Promise<InstaboxClientLike>;

interface InstaboxModuleLike {
  Sandbox: {
    connect(
      sandboxId: string,
      opts: { apiKey: string; apiUrl: string; resume: boolean },
    ): Promise<InstaboxSandboxLike>;
    create(
      template: string,
      opts: {
        name: string;
        vault: false;
        archiveMs: number;
        metadata: Record<string, string>;
        apiKey: string;
        apiUrl: string;
      },
    ): Promise<InstaboxSandboxLike>;
    kill(
      sandboxId: string,
      opts: { apiKey: string; apiUrl: string },
    ): Promise<boolean>;
    getUsage(
      sandboxId: string,
      opts: { apiKey: string; apiUrl: string },
    ): Promise<InstaboxSandboxUsageLike | null>;
  };
}

interface ResolvedInstaboxCredentials {
  apiKey: string;
  apiUrl: string;
}

function resolveInstaboxCredentials(
  creds: ProviderCredentials | undefined,
  env: ProviderEnv,
): ResolvedInstaboxCredentials | null {
  const fromCreds = creds?.instaboxApiKey?.trim();
  const apiUrl = DEFAULT_INSTABOX_API_URL;

  if (fromCreds) {
    return { apiKey: fromCreds, apiUrl };
  }
  if (creds?.byokOnly) {
    return null;
  }

  const fromEnv = env.INSTABOX_API_KEY?.trim();
  if (!fromEnv) {
    return null;
  }
  return { apiKey: fromEnv, apiUrl };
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

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isCommandExitErrorLike(
  err: unknown,
): err is InstaboxCommandResultLike & { message?: string } {
  if (!err || typeof err !== "object") return false;
  const record = err as Record<string, unknown>;
  return (
    record.name === "CommandExitError" ||
    (typeof record.exitCode === "number" &&
      typeof record.timedOut === "boolean" &&
      typeof record.stdout === "string" &&
      typeof record.stderr === "string")
  );
}

function extractErrorDetails(err: unknown): {
  name: string;
  code: string;
  status: number | undefined;
  message: string;
} {
  if (err instanceof Error) {
    const record = err as Error & {
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
    };
    return {
      name: err.name || err.constructor?.name || "",
      code: typeof record.code === "string" ? record.code : "",
      status:
        typeof record.status === "number"
          ? record.status
          : typeof record.statusCode === "number"
            ? record.statusCode
            : undefined,
      message: err.message || "InstaBox error",
    };
  }
  if (err && typeof err === "object") {
    const record = err as Record<string, unknown>;
    return {
      name: typeof record.name === "string" ? record.name : "",
      code: typeof record.code === "string" ? record.code : "",
      status:
        typeof record.status === "number"
          ? record.status
          : typeof record.statusCode === "number"
            ? record.statusCode
            : undefined,
      message:
        typeof record.message === "string" ? record.message : "InstaBox error",
    };
  }
  return {
    name: "",
    code: "",
    status: undefined,
    message: String(err),
  };
}

function isNotFoundError(err: unknown): boolean {
  const details = extractErrorDetails(err);
  return details.status === 404 || details.code === "not_found";
}

export function classifyInstaboxError(err: unknown): ProviderAdapterError {
  if (err instanceof ProviderAdapterError) {
    return err;
  }

  const { name, code, status, message } = extractErrorDetails(err);

  if (SETUP_CODES.has(code)) {
    return new ProviderAdapterError(
      "instabox",
      "setup",
      message,
      status ?? 400,
    );
  }

  if (
    status === 402 ||
    status === 429 ||
    INFRA_CODES.has(code) ||
    name === "InstaboxTimeoutError" ||
    status === 408 ||
    (status !== undefined && status >= 500) ||
    /timed?\s*out/i.test(message)
  ) {
    return new ProviderAdapterError("instabox", "infra", message, status);
  }

  if (
    name === "InstaboxAuthError" ||
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 422
  ) {
    return new ProviderAdapterError("instabox", "setup", message, status);
  }

  return new ProviderAdapterError("instabox", "infra", message, status);
}

/**
 * The error a connection threw, or an expired deadline, as an Error that keeps
 * its name and has the key scrubbed from its message. Nothing else of the
 * original is carried over, because its other fields can hold the key too.
 */
function scrubbedNetworkError(
  error: unknown,
  redact: (text: string) => string,
): Error {
  const { name, message } = extractErrorDetails(error);
  const scrubbed = new Error(redact(message));
  if (name) scrubbed.name = name;
  return scrubbed;
}

/** The pinned transport for one key against the API. */
function instaboxRest(apiKey: string, apiUrl: string): RestClient {
  // An error response can echo the key back in its message or its code. The
  // client scrubs only the errors it builds itself, so the hooks that read
  // the response scrub the key out of what they build.
  const redact = (text: string): string => redactSensitiveText(text, [apiKey]);
  return createRestClient({
    providerId: "instabox",
    origin: apiUrl,
    // Read per call, so a fetch installed later is honoured.
    fetcher: (input, init) => globalThis.fetch(input, init),
    headers: () => ({ "X-API-Key": apiKey }),
    timeoutMs: REQUEST_TIMEOUT_MS,
    maxBodyBytes: MAX_REPLY_BYTES,
    secrets: [apiKey],
    // The same error shape the API client has always thrown, so every caller
    // keeps classifying it through `classifyInstaboxError`.
    classifyError: ({ status, statusText, parsed }) => {
      const body = parsed as Record<string, unknown> | null;
      const apiErr =
        body?.error && typeof body.error === "object"
          ? (body.error as Record<string, unknown>)
          : body;
      const errCode =
        typeof apiErr?.code === "string" ? redact(apiErr.code) : "http_error";
      const errMsg = redact(
        typeof apiErr?.message === "string"
          ? apiErr.message
          : statusText || `HTTP ${status}`,
      );
      return Object.assign(new Error(errMsg), {
        name:
          status === 401 || status === 403
            ? "InstaboxAuthError"
            : "InstaboxError",
        status,
        code: errCode,
      });
    },
    // A failed connection or an expired deadline keeps its name, with the key
    // scrubbed from its message.
    onNetworkError: (error) => scrubbedNetworkError(error, redact),
  });
}

/** Sends one JSON request to the pinned API and reads its 2xx body. */
async function fetchInstaboxJson<T>(
  rest: RestClient,
  path: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    json?: unknown;
  } = {},
): Promise<T> {
  const text = await rest.text({
    path,
    ...(init.method === undefined ? {} : { method: init.method }),
    ...(init.headers === undefined ? {} : { headers: init.headers }),
    ...(init.json === undefined ? {} : { json: init.json }),
  });
  let parsed: Record<string, unknown> | null = null;
  if (text) {
    try {
      parsed = JSON.parse(text) as Record<string, unknown>;
    } catch {
      parsed = null;
    }
  }
  return (parsed ?? {}) as T;
}

export function buildInstaboxClientFromSdk(
  Sandbox: InstaboxModuleLike["Sandbox"],
  apiKey: string,
  apiUrl: string,
): InstaboxClientLike {
  const rest = instaboxRest(apiKey, apiUrl);
  return {
    async createMachine(
      payload: InstaboxCreateMachinePayload,
    ): Promise<InstaboxOperationLike> {
      return await fetchInstaboxJson<InstaboxOperationLike>(
        rest,
        "/v1/machines",
        {
          method: "POST",
          headers: { "Idempotency-Key": globalThis.crypto.randomUUID() },
          json: payload,
        },
      );
    },

    async getOperation(operationId: string): Promise<InstaboxOperationLike> {
      return await fetchInstaboxJson<InstaboxOperationLike>(
        rest,
        `/v1/operations/${encodeURIComponent(operationId)}`,
        { method: "GET" },
      );
    },

    async connectSandbox(sandboxId: string): Promise<InstaboxSandboxLike> {
      return await Sandbox.connect(sandboxId, {
        apiKey,
        apiUrl,
        resume: false,
      });
    },

    async createSandboxFallback(
      template: string,
      opts: {
        name: string;
        vault: false;
        archiveMs: number;
        metadata: Record<string, string>;
      },
    ): Promise<InstaboxSandboxLike> {
      return await Sandbox.create(template, {
        ...opts,
        apiKey,
        apiUrl,
      });
    },

    async killById(sandboxId: string): Promise<boolean> {
      return await Sandbox.kill(sandboxId, { apiKey, apiUrl });
    },

    async putActivityLease(
      sandboxId: string,
      leaseId: string,
      ttlSeconds: number,
    ): Promise<boolean> {
      const clampedTtl = Math.min(3600, Math.max(30, Math.round(ttlSeconds)));
      try {
        await fetchInstaboxJson<Record<string, unknown>>(
          rest,
          `/v1/machines/${encodeURIComponent(sandboxId)}/activity-leases/${encodeURIComponent(leaseId)}`,
          { method: "PUT", json: { ttlSeconds: clampedTtl } },
        );
        return true;
      } catch (error) {
        const details = extractErrorDetails(error);
        if (
          details.status === 404 ||
          details.status === 405 ||
          details.status === 501
        ) {
          return false;
        }
        throw error;
      }
    },

    async getUsage(
      sandboxId: string,
    ): Promise<InstaboxSandboxUsageLike | null> {
      try {
        return await Sandbox.getUsage(sandboxId, { apiKey, apiUrl });
      } catch (error) {
        if (isNotFoundError(error)) return null;
        throw error;
      }
    },
  };
}

async function defaultInstaboxClientFactory(
  apiKey: string,
  apiUrl: string,
): Promise<InstaboxClientLike> {
  const { Sandbox } = await importOptionalPackage<InstaboxModuleLike>(
    "@insforge/instabox-sdk",
    "instabox",
    "InstaBox",
  );
  return buildInstaboxClientFromSdk(Sandbox, apiKey, apiUrl);
}

async function waitForCreateOperation(
  client: InstaboxClientLike,
  initialOp: InstaboxOperationLike,
  timeoutMs: number,
): Promise<InstaboxOperationLike> {
  const deadline = Date.now() + timeoutMs;
  let current = initialOp;
  let delay = 250;

  while (current.state !== "succeeded") {
    if (current.state === "failed") {
      throw Object.assign(
        new Error(
          current.error?.message || `InstaBox operation ${current.id} failed`,
        ),
        {
          code: current.error?.code || "operation_failed",
          status: current.error?.status,
        },
      );
    }

    if (Date.now() + delay > deadline) {
      throw Object.assign(
        new Error(
          `InstaBox operation ${current.id} did not finish within ${timeoutMs}ms`,
        ),
        {
          name: "InstaboxTimeoutError",
          code: "operation_timeout",
          status: 408,
        },
      );
    }

    await sleep(delay);
    delay = Math.min(Math.round(delay * 1.5), 1_500);
    current = await client.getOperation(current.id);
  }

  return current;
}

export function computeInstaboxUsageUsd(
  usage: InstaboxSandboxUsageLike,
): number {
  const { vcpuHourUsd, gbHourUsd } = INSTABOX_DESCRIPTOR.pricing;
  const cpuCost = (Math.max(0, usage.vcpuSeconds) / 3600) * vcpuHourUsd;
  const memCost = (Math.max(0, usage.memGiBSeconds) / 3600) * gbHourUsd;
  const gpuCost = Math.max(0, usage.gpuUSD ?? 0);
  return Number((cpuCost + memCost + gpuCost).toFixed(6));
}

function buildInstaboxPollScript(
  jobId: string,
  offset: number,
  maxBytes: number,
): string {
  const safeJob = jobId.replace(/[^a-zA-Z0-9_-]/g, "");
  const safeOff = Math.max(0, Math.floor(offset));
  const safeMax = Math.max(1, Math.floor(maxBytes));
  return [
    `d="$HOME/.instabox/jobs/${safeJob}"`,
    `if [ ! -d "$d" ]; then echo "STATUS missing"; exit 0; fi`,
    `st="lost"`,
    `if [ -s "$d/exit" ]; then st="exited $(cat -- "$d/exit")";`,
    `elif [ "$(cat -- "$d/boot" 2>/dev/null)" = "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)" ] && p=$(cat -- "$d/pid" 2>/dev/null) && [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then st="running";`,
    `elif [ -s "$d/exit" ]; then st="exited $(cat -- "$d/exit")"; fi`,
    `sz=0`,
    `b64=""`,
    `if [ -f "$d/out" ]; then sz=$(stat -c %s -- "$d/out" 2>/dev/null || echo 0); b64=$(dd iflag=skip_bytes,count_bytes skip=${safeOff} count=${safeMax} bs=65536 status=none < "$d/out" 2>/dev/null | base64 -w0 2>/dev/null || true); fi`,
    `echo "STATUS $st"`,
    `echo "OUT $sz $b64"`,
  ].join("\n");
}

export function parseInstaboxPollOutput(
  stdout: string,
  stdoutOffset: number,
  stderrOffset: number,
): DetachedPollResult {
  const lines = stdout.split(/\r?\n/);
  const statusLine =
    lines.find((line) => line.startsWith("STATUS ")) ?? "STATUS lost";
  const outLine = lines.find((line) => line.startsWith("OUT ")) ?? "OUT 0 ";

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

  const outMatch = /^OUT\s+(\d+)\s*(.*)$/.exec(outLine);
  const totalBytes = outMatch ? Number.parseInt(outMatch[1], 10) : stdoutOffset;
  const rawB64 = outMatch ? outMatch[2].trim() : "";
  const rawBytes = rawB64 ? base64ToUint8Array(rawB64) : new Uint8Array(0);

  const exitedMatch = /^exited\s+(-?\d+)/.exec(statusBody);
  const cmdExited = exitedMatch !== null;
  const exitCode = exitedMatch
    ? Number.parseInt(exitedMatch[1], 10)
    : undefined;
  const hasMoreBytes = stdoutOffset + rawBytes.length < totalBytes;

  const decoded = decodeUtf8BoundarySafe(rawBytes, cmdExited && !hasMoreBytes);
  const nextStdoutOffset = stdoutOffset + decoded.consumedBytes;
  const fullyDrained = cmdExited && nextStdoutOffset >= totalBytes;

  return {
    status: fullyDrained ? "exited" : "running",
    ...(fullyDrained ? { exitCode: exitCode ?? 0 } : {}),
    stdoutChunk: decoded.text,
    stderrChunk: "",
    nextStdoutOffset,
    nextStderrOffset: stderrOffset,
  };
}

function buildInstaboxSessionHandle(
  client: InstaboxClientLike,
  sandbox: InstaboxSandboxLike,
): SessionSandboxHandle {
  const execForeground = async (
    command: string,
    opts: SessionExecOptions,
  ): Promise<ExecResult> => {
    const startedAt = Date.now();
    const timeoutMs = Math.min(
      MAX_EXEC_TIMEOUT_MS,
      Math.max(1_000, Math.round(opts.timeoutSeconds * 1000)),
    );
    const safeCwd = opts.cwd?.trim()
      ? assertSafeSandboxPath(opts.cwd)
      : undefined;

    try {
      const res = await sandbox.commands.run(command, {
        ...(safeCwd ? { cwd: safeCwd } : {}),
        timeoutMs,
        onStdout: opts.onStdout,
        onStderr: opts.onStderr,
      });
      if (!("exitCode" in res)) {
        throw new ProviderAdapterError(
          "instabox",
          "infra",
          "Unexpected background handle from foreground command",
          500,
        );
      }
      return {
        exitCode: res.exitCode ?? 0,
        stdout: res.stdout ?? "",
        stderr: res.stderr ?? "",
        durationMs: Math.max(1, Date.now() - startedAt),
      };
    } catch (error) {
      if (isCommandExitErrorLike(error)) {
        if (error.timedOut) {
          throw new ProviderAdapterError(
            "instabox",
            "command",
            error.message ||
              `InstaBox command timed out after ${opts.timeoutSeconds}s`,
            408,
          );
        }
        return {
          exitCode: error.exitCode,
          stdout: error.stdout ?? "",
          stderr: error.stderr ?? "",
          durationMs: Math.max(1, Date.now() - startedAt),
        };
      }
      throw classifyInstaboxError(error);
    }
  };

  return {
    nativeId: sandbox.sandboxId,

    exec: execForeground,

    async startDetached(
      command: string,
      opts?: { cwd?: string; cmdId?: string },
    ): Promise<DetachedStartResult> {
      const safeCwd = opts?.cwd?.trim()
        ? assertSafeSandboxPath(opts.cwd)
        : undefined;
      try {
        const res = await sandbox.commands.run(command, {
          ...(safeCwd ? { cwd: safeCwd } : {}),
          background: true,
        });
        if (!("jobId" in res)) {
          throw new ProviderAdapterError(
            "instabox",
            "infra",
            "InstaBox did not return a background job handle",
            500,
          );
        }
        return {
          remoteCommandRef: `${res.jobId}:${res.pid}`,
          pid: res.pid,
        };
      } catch (error) {
        if (isCommandExitErrorLike(error)) {
          throw new ProviderAdapterError(
            "instabox",
            "infra",
            error.stderr ||
              error.message ||
              "InstaBox background command failed to start",
            500,
          );
        }
        throw classifyInstaboxError(error);
      }
    },

    async pollDetached(
      remoteCommandRef: string,
      opts: DetachedPollOptions,
    ): Promise<DetachedPollResult> {
      const colonIdx = remoteCommandRef.indexOf(":");
      const jobId =
        colonIdx > 0 ? remoteCommandRef.slice(0, colonIdx) : remoteCommandRef;
      if (!/^[a-zA-Z0-9_-]{4,64}$/.test(jobId)) {
        return {
          status: "lost",
          stdoutChunk: "",
          stderrChunk: "",
          nextStdoutOffset: opts.stdoutOffset,
          nextStderrOffset: opts.stderrOffset,
        };
      }

      const pollScript = buildInstaboxPollScript(
        jobId,
        opts.stdoutOffset,
        opts.maxBytes,
      );
      try {
        const res = await sandbox.commands.run(pollScript, {
          timeoutMs: 15_000,
        });
        const stdout = "stdout" in res ? (res.stdout ?? "") : "";
        return parseInstaboxPollOutput(
          stdout,
          opts.stdoutOffset,
          opts.stderrOffset,
        );
      } catch (error) {
        if (isNotFoundError(error)) {
          return {
            status: "lost",
            stdoutChunk: "",
            stderrChunk: "",
            nextStdoutOffset: opts.stdoutOffset,
            nextStderrOffset: opts.stderrOffset,
          };
        }
        throw classifyInstaboxError(error);
      }
    },

    async killDetached(remoteCommandRef: string): Promise<void> {
      const colonIdx = remoteCommandRef.indexOf(":");
      const pidText = colonIdx > 0 ? remoteCommandRef.slice(colonIdx + 1) : "";
      const pid = Number.parseInt(pidText, 10);
      if (!Number.isSafeInteger(pid) || pid <= 0) {
        return;
      }
      try {
        await execForeground(`kill -s TERM -- -${pid} 2>/dev/null || true`, {
          timeoutSeconds: 15,
        });
      } catch (error) {
        if (isNotFoundError(error)) return;
        throw classifyInstaboxError(error);
      }
    },

    async writeFile(path: string, bytes: Uint8Array): Promise<void> {
      if (!sandbox.files?.write) {
        throw new ProviderAdapterError(
          "instabox",
          "setup",
          "InstaBox files.write API is unavailable",
          501,
        );
      }
      const safePath = assertSafeSandboxPath(path);
      try {
        await sandbox.files.write(safePath, bytes);
      } catch (error) {
        throw classifyInstaboxError(error);
      }
    },

    async readFile(path: string, maxBytes: number): Promise<Uint8Array> {
      if (!sandbox.files?.read) {
        throw new ProviderAdapterError(
          "instabox",
          "setup",
          "InstaBox files.read API is unavailable",
          501,
        );
      }
      const safePath = assertSafeSandboxPath(path);
      try {
        const bytes = await sandbox.files.read(safePath, {
          format: "bytes",
          maxBytes,
        });
        if (bytes.byteLength > maxBytes) {
          throw new ProviderAdapterError(
            "instabox",
            "setup",
            `Remote file exceeds ${maxBytes} bytes limit`,
            413,
          );
        }
        return bytes;
      } catch (error) {
        throw classifyInstaboxError(error);
      }
    },

    async uploadArchive(dir: string, tarGzBytes: Uint8Array): Promise<void> {
      if (!sandbox.files?.write) {
        throw new ProviderAdapterError(
          "instabox",
          "setup",
          "InstaBox files.write API is unavailable",
          501,
        );
      }
      const safeDir = assertSafeSandboxPath(dir);
      const entries = await extractTarGz(tarGzBytes, 64 * 1024 * 1024);
      const sanitizedTarGz = await createTarGz(entries);
      const tmpPath = `/tmp/kubik-arc-${globalThis.crypto.randomUUID()}.tar.gz`;
      try {
        await sandbox.files.write(tmpPath, sanitizedTarGz);
        const unpackRes = await execForeground(
          `mkdir -p ${shellQuote(safeDir)} && tar -xzf ${shellQuote(tmpPath)} -C ${shellQuote(safeDir)}`,
          { timeoutSeconds: 60 },
        );
        if (unpackRes.exitCode !== 0) {
          throw new ProviderAdapterError(
            "instabox",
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
      if (!sandbox.files?.read) {
        throw new ProviderAdapterError(
          "instabox",
          "setup",
          "InstaBox files.read API is unavailable",
          501,
        );
      }
      const safeDir = assertSafeSandboxPath(dir);
      const tmpPath = `/tmp/kubik-arc-${globalThis.crypto.randomUUID()}.tar.gz`;
      try {
        const packRes = await execForeground(
          `tar -czf ${shellQuote(tmpPath)} -C ${shellQuote(safeDir)} .`,
          { timeoutSeconds: 60 },
        );
        if (packRes.exitCode !== 0) {
          throw new ProviderAdapterError(
            "instabox",
            "setup",
            packRes.stderr || `Failed to pack archive from ${safeDir}`,
            404,
          );
        }
        const bytes = await sandbox.files.read(tmpPath, {
          format: "bytes",
          maxBytes,
        });
        if (bytes.byteLength > maxBytes) {
          throw new ProviderAdapterError(
            "instabox",
            "setup",
            `Archive exceeds ${maxBytes} bytes limit`,
            413,
          );
        }
        return bytes;
      } catch (error) {
        if (error instanceof ProviderAdapterError) throw error;
        throw classifyInstaboxError(error);
      } finally {
        await execForeground(`rm -f ${shellQuote(tmpPath)}`, {
          timeoutSeconds: 15,
        }).catch(() => {});
      }
    },

    async renewTtl(
      ttlSeconds: number,
    ): Promise<{ providerRenewed: boolean; note?: string }> {
      if (typeof client.putActivityLease !== "function") {
        return {
          providerRenewed: false,
          note: "InstaBox activity-lease client unavailable",
        };
      }
      try {
        const renewed = await client.putActivityLease(
          sandbox.sandboxId,
          "kubik-session",
          Math.min(3600, Math.max(30, ttlSeconds)),
        );
        return {
          providerRenewed: renewed,
          note: renewed
            ? "InstaBox activity lease renewed"
            : "InstaBox activity-lease endpoint unsupported; Convex TTL enforced",
        };
      } catch (error) {
        throw classifyInstaboxError(error);
      }
    },

    async getUsageSummary(): Promise<ProviderUsageSummary | null> {
      if (typeof client.getUsage !== "function") return null;
      const usage = await client.getUsage(sandbox.sandboxId);
      if (!usage) return null;
      return {
        costUsd: computeInstaboxUsageUsd(usage),
        exact: true,
        vcpuSeconds: usage.vcpuSeconds,
        memGiBSeconds: usage.memGiBSeconds,
        runningSeconds: usage.runningSeconds,
        currency: "usd",
      };
    },

    async getPreviewUrl(
      port: number,
      opts?: AdapterPreviewUrlOptions,
    ): Promise<PreviewUrl> {
      const validPort = assertPreviewPort("instabox", port);
      if (validPort < 1024 || INSTABOX_RESERVED_PREVIEW_PORTS.has(validPort)) {
        throw previewUnsupportedError(
          "instabox",
          `InstaBox cannot publish port ${validPort}: use a port from 1024 to 65535 that is not reserved for the desktop or Orca`,
        );
      }
      if (!sandbox.ports || typeof sandbox.ports.publish !== "function") {
        throw previewUnsupportedError(
          "instabox",
          "InstaBox SDK ports API is unavailable",
        );
      }
      const access = opts?.access ?? "auto";
      try {
        if (access === "public") {
          throwIfPreviewAborted(opts?.signal);
          const published = await sandbox.ports.publish(validPort, {
            access: "public",
          });
          return {
            url: assertHttpsPreviewUrl("instabox", published.url),
            expiresAt: null,
            access: "public",
            port: validPort,
          };
        }
        throwIfPreviewAborted(opts?.signal);
        const published = await sandbox.ports.publish(validPort, {
          access: "private",
          rotateToken: true,
        });
        const token = published.token?.trim();
        let url = assertHttpsPreviewUrl("instabox", published.url);
        const tokenUrl =
          published.tokenUrl === undefined
            ? undefined
            : assertHttpsPreviewUrl("instabox", published.tokenUrl);
        if (token) {
          const parsed = new URL(url);
          parsed.searchParams.set("_token", token);
          url = parsed.toString();
        } else if (tokenUrl) {
          url = tokenUrl;
        } else if (!/[?&]_token=/.test(url)) {
          throw new ProviderAdapterError(
            "instabox",
            "infra",
            "InstaBox private preview did not include a token",
            502,
          );
        }
        return {
          url,
          expiresAt: null,
          access: "signed",
          port: validPort,
        };
      } catch (error) {
        if (isPreviewAbortError(error)) throw error;
        const classified = classifyInstaboxError(error);
        if (classified.status === 422 || /reserved/i.test(classified.message)) {
          throw previewUnsupportedError("instabox", classified.message);
        }
        throw classified;
      }
    },

    async kill(): Promise<void> {
      try {
        await sandbox.kill();
      } catch (error) {
        if (isNotFoundError(error)) return;
        throw classifyInstaboxError(error);
      }
    },
  };
}

export function createInstaboxAdapter(
  clientFactory: InstaboxClientFactory = defaultInstaboxClientFactory,
  env: ProviderEnv = getDefaultProcessEnv(),
): SandboxProviderAdapter {
  return {
    descriptor: INSTABOX_DESCRIPTOR,

    configured(creds?: ProviderCredentials): boolean {
      return resolveInstaboxCredentials(creds, env) !== null;
    },

    async create(
      spec: SandboxCreateSpec,
      creds?: ProviderCredentials,
    ): Promise<SandboxHandle> {
      const resolved = resolveInstaboxCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "instabox",
          "setup",
          "INSTABOX_API_KEY is not configured",
          401,
        );
      }

      const client = await clientFactory(resolved.apiKey, resolved.apiUrl);
      const name = buildMachineName(spec.runId, spec.attemptNumber);
      const deleteAfterSeconds = Math.min(
        86_400,
        Math.max(60, Math.ceil(spec.timeoutSeconds) + 60),
      );
      const metadata = {
        "kubik-run": spec.runId,
        "kubik-attempt": String(spec.attemptNumber),
      };

      let sandbox: InstaboxSandboxLike;
      let createdMachineId: string | undefined;

      try {
        try {
          const initialOp = await client.createMachine({
            name,
            templateId: "agent-browser",
            vault: false,
            secrets: [],
            envSecrets: [],
            deleteAfterSeconds,
            archiveSeconds: deleteAfterSeconds,
            metadata,
          });
          createdMachineId = initialOp.machineId;
          const settledOp = await waitForCreateOperation(
            client,
            initialOp,
            CREATE_OP_TIMEOUT_MS,
          );
          createdMachineId = settledOp.machineId || createdMachineId;
          sandbox = await client.connectSandbox(createdMachineId);
        } catch (primaryErr) {
          const details = extractErrorDetails(primaryErr);
          if (details.status === 400 && details.code === "unknown_field") {
            sandbox = await client.createSandboxFallback("agent-browser", {
              name,
              vault: false,
              archiveMs: deleteAfterSeconds * 1000,
              metadata,
            });
          } else {
            throw primaryErr;
          }
        }
      } catch (error) {
        if (createdMachineId) {
          await client.killById(createdMachineId).catch(() => {});
        }
        throw classifyInstaboxError(error);
      }

      return {
        nativeId: sandbox.sandboxId,

        async exec(command: string, opts: ExecOptions): Promise<ExecResult> {
          const startedAt = Date.now();
          const timeoutMs = Math.min(
            MAX_EXEC_TIMEOUT_MS,
            Math.max(1_000, Math.round(opts.timeoutSeconds * 1000)),
          );

          try {
            const res = await sandbox.commands.run(command, {
              timeoutMs,
              onStdout: opts.onStdout,
              onStderr: opts.onStderr,
            });
            if (!("exitCode" in res)) {
              throw new ProviderAdapterError(
                "instabox",
                "infra",
                "Unexpected background handle from foreground command",
                500,
              );
            }
            return {
              exitCode: res.exitCode ?? 0,
              stdout: res.stdout ?? "",
              stderr: res.stderr ?? "",
              durationMs: Math.max(1, Date.now() - startedAt),
            };
          } catch (error) {
            if (isCommandExitErrorLike(error)) {
              if (error.timedOut) {
                throw new ProviderAdapterError(
                  "instabox",
                  "command",
                  error.message ||
                    `InstaBox command timed out after ${opts.timeoutSeconds}s`,
                  408,
                );
              }
              return {
                exitCode: error.exitCode,
                stdout: error.stdout ?? "",
                stderr: error.stderr ?? "",
                durationMs: Math.max(1, Date.now() - startedAt),
              };
            }
            throw classifyInstaboxError(error);
          }
        },

        async kill(): Promise<void> {
          try {
            await sandbox.kill();
          } catch (error) {
            if (isNotFoundError(error)) return;
            throw classifyInstaboxError(error);
          }
        },
      };
    },

    async killByRef(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<void> {
      const resolved = resolveInstaboxCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "instabox",
          "setup",
          "INSTABOX_API_KEY is not configured",
          401,
        );
      }

      const client = await clientFactory(resolved.apiKey, resolved.apiUrl);
      try {
        await client.killById(sandboxRef);
      } catch (error) {
        if (isNotFoundError(error)) {
          return;
        }
        throw classifyInstaboxError(error);
      }
    },

    async createSessionSandbox(
      spec: SessionCreateSpec,
      creds?: ProviderCredentials,
    ): Promise<SessionSandboxHandle> {
      const resolved = resolveInstaboxCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "instabox",
          "setup",
          "INSTABOX_API_KEY is not configured",
          401,
        );
      }

      const client = await clientFactory(resolved.apiKey, resolved.apiUrl);
      const name = buildMachineName(spec.sessionId, spec.attemptNumber);
      const deleteAfterSeconds = Math.min(
        86_400,
        Math.max(
          60,
          Math.ceil(Math.max(spec.ttlSeconds, spec.maxTtlSeconds)) + 120,
        ),
      );
      const metadata = {
        "kubik-session": spec.sessionId,
        "kubik-attempt": String(spec.attemptNumber),
      };

      let sandbox: InstaboxSandboxLike;
      let createdMachineId: string | undefined;

      try {
        try {
          const initialOp = await client.createMachine({
            name,
            templateId: "agent-browser",
            vault: false,
            secrets: [],
            envSecrets: [],
            deleteAfterSeconds,
            archiveSeconds: deleteAfterSeconds,
            metadata,
          });
          createdMachineId = initialOp.machineId;
          const settledOp = await waitForCreateOperation(
            client,
            initialOp,
            CREATE_OP_TIMEOUT_MS,
          );
          createdMachineId = settledOp.machineId || createdMachineId;
          sandbox = await client.connectSandbox(createdMachineId);
        } catch (primaryErr) {
          const details = extractErrorDetails(primaryErr);
          if (details.status === 400 && details.code === "unknown_field") {
            sandbox = await client.createSandboxFallback("agent-browser", {
              name,
              vault: false,
              archiveMs: deleteAfterSeconds * 1000,
              metadata,
            });
          } else {
            throw primaryErr;
          }
        }

        if (client.putActivityLease) {
          await client
            .putActivityLease(
              sandbox.sandboxId,
              "kubik-session",
              Math.min(3600, Math.max(30, spec.ttlSeconds)),
            )
            .catch(() => {});
        }
      } catch (error) {
        if (createdMachineId) {
          await client.killById(createdMachineId).catch(() => {});
        }
        throw classifyInstaboxError(error);
      }

      return buildInstaboxSessionHandle(client, sandbox);
    },

    async connectSessionSandbox(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<SessionSandboxHandle> {
      const resolved = resolveInstaboxCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "instabox",
          "setup",
          "INSTABOX_API_KEY is not configured",
          401,
        );
      }

      const client = await clientFactory(resolved.apiKey, resolved.apiUrl);
      try {
        const sandbox = await client.connectSandbox(sandboxRef);
        return buildInstaboxSessionHandle(client, sandbox);
      } catch (error) {
        throw classifyInstaboxError(error);
      }
    },

    async getUsageByRef(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<ProviderUsageSummary | null> {
      const resolved = resolveInstaboxCredentials(creds, env);
      if (!resolved) return null;

      const client = await clientFactory(resolved.apiKey, resolved.apiUrl);
      if (typeof client.getUsage !== "function") return null;

      try {
        const usage = await client.getUsage(sandboxRef);
        if (!usage) return null;
        return {
          costUsd: computeInstaboxUsageUsd(usage),
          exact: true,
          vcpuSeconds: usage.vcpuSeconds,
          memGiBSeconds: usage.memGiBSeconds,
          runningSeconds: usage.runningSeconds,
          currency: "usd",
        };
      } catch {
        return null;
      }
    },
  };
}
