import {
  ProviderAdapterError,
  type ExecOptions,
  type ExecResult,
  type ProviderCredentials,
  type ProviderDescriptor,
  type SandboxCreateSpec,
  type SandboxHandle,
  type SandboxProviderAdapter,
} from "./adapter.js";
import { PROVIDER_CATALOG } from "./catalog.js";
import { getDefaultProcessEnv, importOptionalPackage, type ProviderEnv } from "./env.js";

export const LUXOR_DESCRIPTOR: ProviderDescriptor = PROVIDER_CATALOG.find(
  (p) => p.id === "luxor",
)!;

/** Luxor API endpoint; always passed explicitly so env vars cannot redirect a key. */
export const LUXOR_BASE_URL = "https://api.luxor.ai";

const MAX_DURATION_CAP_MS = 24 * 60 * 60 * 1000;
const RUN_DURATION_MARGIN_SECONDS = 60;
/** Backstop for execs that outlive their budget (a grandchild holding the pipe kept one open 5.3 s for a 1 s budget). */
const EXEC_ABORT_GRACE_MS = 5_000;

/** Luxor error names that mean the request or credentials are wrong (never fail over). */
const LUXOR_SETUP_ERRORS: Record<string, number> = {
  UnauthorizedError: 401,
  InvalidAuthTokenError: 401,
  MissingAuthTokenError: 401,
  PermissionDeniedError: 403,
  InvalidArgumentError: 400,
  InvalidResourceConfigError: 400,
  FileTooLargeError: 413,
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
    warningHandler: ((warning: { code: string; message: string }) => void) | null;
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

export interface LuxorSessionLike {
  readonly id: string;
  exec(
    command: string,
    options?: LuxorExecOptionsLike,
  ): Promise<LuxorExecResultLike>;
  close(): Promise<void>;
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
      : err && typeof err === "object" && typeof (err as { message?: unknown }).message === "string"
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
  return new ProviderAdapterError("luxor", "infra", text, LUXOR_INFRA_ERRORS[name]);
}

function luxorErrorName(err: unknown): string {
  return err &&
    typeof err === "object" &&
    typeof (err as { name?: unknown }).name === "string"
    ? (err as { name: string }).name
    : "";
}

function isLuxorSessionGone(err: unknown): boolean {
  return luxorErrorName(err) === "SessionNotFoundError";
}

/** Returns the admitted-but-not-ready session a failed create carries, if any. */
function admittedSessionOf(err: unknown): LuxorSessionLike | null {
  const name = luxorErrorName(err);
  if (name !== "WaitReadyFailedError" && name !== "TemplateRuntimeFailedError") {
    return null;
  }
  const session = (err as { session?: unknown }).session;
  return session &&
    typeof session === "object" &&
    typeof (session as { close?: unknown }).close === "function"
    ? (session as LuxorSessionLike)
    : null;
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
  const backstop = new AbortController();
  const timer = setTimeout(
    () => backstop.abort(),
    timeoutMs + EXEC_ABORT_GRACE_MS,
  );
  const stdoutDecoder = new TextDecoder();
  const stderrDecoder = new TextDecoder();

  try {
    const result = await session.exec("bash", {
      args: ["-lc", command],
      ...(opts.cwd ? { cwd: opts.cwd } : {}),
      timeoutMs,
      signal: backstop.signal,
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
    if (backstop.signal.aborted) {
      throw commandTimeoutError(opts.timeoutSeconds);
    }
    throw classifyLuxorError(error);
  } finally {
    clearTimeout(timer);
  }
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
      let session: LuxorSessionLike;
      try {
        session = await client.create({
          name: buildSessionName(spec.runId, spec.attemptNumber),
          cpuCores: LUXOR_DESCRIPTOR.defaultSize.vcpu,
          memoryMb: LUXOR_DESCRIPTOR.defaultSize.memoryGb * 1024,
          allowInbound: false,
          maxDurationMs: maxDurationMsFor(
            spec.timeoutSeconds,
            RUN_DURATION_MARGIN_SECONDS,
          ),
          waitTimeoutMs: Math.min(
            180_000,
            Math.max(30_000, Math.ceil(spec.timeoutSeconds) * 1000),
          ),
          tags: ["kubik", "kubik-run"],
          metadata: {
            "kubik-run": spec.runId,
            "kubik-attempt": String(spec.attemptNumber),
          },
        });
      } catch (error) {
        // An admitted-but-not-ready sandbox bills until closed; close it before reporting the failure.
        await admittedSessionOf(error)?.close().catch(() => {});
        closeClientQuietly(client);
        throw classifyLuxorError(error);
      }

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
  };
}
