import { KubikError } from "./errors.js";
import { ASYNC_DISPOSE } from "./lifecycle.js";
import {
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  pollUntilTerminal,
  type PollConfig,
} from "./polling.js";
import {
  parseSessionEnvPayload,
  scrubKubikError,
  type ValidatedEnvPayload,
} from "./providers/sessionEnv.js";
import type {
  SessionAttachOptions,
  SessionByokCredentials,
  PreviewUrl,
  SessionCloseResult,
  SessionCommandDetail,
  SessionCommandHandle,
  SessionCommandKillResult,
  SessionCommandStarted,
  SessionCommandStatus,
  SessionCommandWaitOptions,
  SessionCreateOptions,
  SessionDetail,
  SessionExecOptions,
  SessionExecResult,
  SessionFilesClient,
  SessionHandle,
  SessionInfo,
  SessionLogEntry,
  SessionRenewResult,
  SessionsNamespace,
  SessionStartCommandOptions,
  SessionUploadResult,
} from "./sessionTypes.js";
import { withAfterSeq, type KubikTransport } from "./transport.js";

const SESSION_CREATE_TIMEOUT_FLOOR_MS = 90_000;
/** Above the 5 minute server create deadline for Custom Image Sessions. */
const SESSION_IMAGE_CREATE_TIMEOUT_FLOOR_MS = 330_000;
const SESSION_EXEC_TIMEOUT_FLOOR_MS = 315_000;
const SESSION_EXEC_OVERHEAD_SECONDS = 15;

/** Internal lifecycle hooks for tracking created sessions across `closeAll()`. */
export interface SessionLifecycleTracker {
  trackSession(sessionId: string, byok?: SessionByokCredentials): void;
  untrackSession(sessionId: string): void;
}

const BYOK_HEADERS: ReadonlyArray<
  readonly [keyof SessionByokCredentials, string]
> = [
  ["daytonaApiKey", "X-Kubik-Daytona-Key"],
  ["blaxelApiKey", "X-Kubik-Blaxel-Key"],
  ["blaxelWorkspace", "X-Kubik-Blaxel-Workspace"],
  ["instaboxApiKey", "X-Kubik-Instabox-Key"],
  ["boxdApiKey", "X-Kubik-Boxd-Key"],
  ["boxdRegion", "X-Kubik-Boxd-Region"],
  ["luxorApiKey", "X-Kubik-Luxor-Key"],
  ["modalTokenId", "X-Kubik-Modal-Token-Id"],
  ["modalTokenSecret", "X-Kubik-Modal-Token-Secret"],
  ["modalEnvironment", "X-Kubik-Modal-Environment"],
  ["vercelToken", "X-Kubik-Vercel-Token"],
  ["vercelTeamId", "X-Kubik-Vercel-Team-Id"],
  ["vercelProjectId", "X-Kubik-Vercel-Project-Id"],
  ["spritesToken", "X-Kubik-Sprites-Key"],
];

export function buildByokHeaders(
  byok?: SessionByokCredentials,
): Record<string, string> {
  if (!byok) {
    return {};
  }
  const headers: Record<string, string> = {};
  for (const [field, headerName] of BYOK_HEADERS) {
    const trimmed = byok[field]?.trim();
    if (trimmed) {
      headers[headerName] = trimmed;
    }
  }
  return headers;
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

function createSessionFilesClient(
  transport: KubikTransport,
  encodedSessionId: string,
  byokHeaders: Record<string, string>,
): SessionFilesClient {
  const filePath = (path: string) =>
    `/v1/sessions/${encodedSessionId}/files?path=${encodeURIComponent(path)}`;
  const archivePath = (dir: string) =>
    `/v1/sessions/${encodedSessionId}/archive?dir=${encodeURIComponent(dir)}`;

  return {
    write: (path, data, opts) =>
      transport.uploadBinary<SessionUploadResult>(filePath(path), data, {
        headers: byokHeaders,
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs,
      }),
    read: (path, opts) =>
      transport.downloadBinary(filePath(path), {
        headers: byokHeaders,
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs,
      }),
    async readText(path, opts): Promise<string> {
      const bytes = await transport.downloadBinary(filePath(path), {
        headers: byokHeaders,
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs,
      });
      return new TextDecoder().decode(bytes);
    },
    uploadArchive: (dir, tarGzBytes, opts) =>
      transport.uploadBinary<SessionUploadResult>(
        archivePath(dir),
        tarGzBytes,
        {
          headers: byokHeaders,
          signal: opts?.signal,
          timeoutMs: opts?.timeoutMs,
        },
      ),
    downloadArchive: (dir, opts) =>
      transport.downloadBinary(archivePath(dir), {
        headers: byokHeaders,
        signal: opts?.signal,
        timeoutMs: opts?.timeoutMs,
      }),
  };
}

function createSessionCommandOps(
  transport: KubikTransport,
  pollConfig: PollConfig,
  sessionId: string,
  byokHeaders: Record<string, string>,
  knownSecrets: string[],
) {
  /** Scrubs known secret values out of thrown KubikError messages. */
  async function scrubbed<T>(operation: Promise<T>): Promise<T> {
    try {
      return await operation;
    } catch (error) {
      if (error instanceof KubikError) {
        throw scrubKubikError(error, knownSecrets);
      }
      throw error;
    }
  }

  function commandBasePath(commandId: string): string {
    return `/v1/sessions/${encodeURIComponent(sessionId)}/commands/${encodeURIComponent(commandId)}`;
  }

  async function fetchCommandDetail(
    commandId: string,
    opts?: {
      afterSeq?: number;
      timeoutMs?: number;
      signal?: AbortSignal;
    },
  ): Promise<SessionCommandDetail> {
    return await scrubbed(
      transport.requestJson<SessionCommandDetail>(
        "GET",
        withAfterSeq(commandBasePath(commandId), opts?.afterSeq),
        {
          headers: byokHeaders,
          timeoutMs: opts?.timeoutMs,
          signal: opts?.signal,
        },
      ),
    );
  }

  async function killCommandById(
    commandId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<SessionCommandKillResult> {
    return await scrubbed(
      transport.requestJson<SessionCommandKillResult>(
        "POST",
        `${commandBasePath(commandId)}/kill`,
        {
          headers: byokHeaders,
          signal: opts?.signal,
          retrySafe: true,
        },
      ),
    );
  }

  async function waitCommandById(
    commandId: string,
    opts: SessionCommandWaitOptions = {},
  ): Promise<SessionCommandDetail> {
    const waitPollMs = Math.max(
      0,
      opts.pollIntervalMs ?? pollConfig.pollIntervalMs,
    );
    return await scrubbed(
      pollUntilTerminal<SessionLogEntry, SessionCommandDetail>({
        fetchPage: (afterSeq, timeoutMs) =>
          fetchCommandDetail(commandId, {
            afterSeq,
            timeoutMs,
            signal: opts.signal,
          }),
        isTerminal: (detail) => isTerminalCommandStatus(detail.command.status),
        timeoutMs: opts.timeoutMs ?? DEFAULT_SESSION_WAIT_TIMEOUT_MS,
        pollIntervalMs: waitPollMs,
        defaultRequestTimeoutMs: pollConfig.defaultRequestTimeoutMs,
        timeoutMessage:
          "Timed out waiting for Kubik session command completion",
        signal: opts.signal,
        onStdout: opts.onStdout,
        onStderr: opts.onStderr,
      }),
    );
  }

  return {
    fetchCommandDetail,
    killCommandById,
    waitCommandById,
  };
}

function createCommandHandle(
  commandOps: ReturnType<typeof createSessionCommandOps>,
  sessionId: string,
  started: SessionCommandStarted,
): SessionCommandHandle {
  const commandId = started.commandId;
  let currentStatus: SessionCommandStatus = started.status;

  return {
    id: commandId,
    sessionId,
    commandNumber: started.commandNumber,
    get status() {
      return currentStatus;
    },
    deduplicated: started.deduplicated,

    async get(opts) {
      const detail = await commandOps.fetchCommandDetail(commandId, opts);
      currentStatus = detail.command.status;
      return detail;
    },
    async kill(opts) {
      const res = await commandOps.killCommandById(commandId, opts);
      currentStatus = res.status;
      return res;
    },
    async wait(opts) {
      const detail = await commandOps.waitCommandById(commandId, opts);
      currentStatus = detail.command.status;
      return detail;
    },
  };
}

function createSessionHandle(
  transport: KubikTransport,
  pollConfig: PollConfig,
  initialInfo: SessionInfo,
  byok?: SessionByokCredentials,
  lifecycle?: SessionLifecycleTracker,
  initialSecrets: string[] = [],
): SessionHandle {
  const byokHeaders = buildByokHeaders(byok);
  const encodedId = encodeURIComponent(initialInfo._id);
  /** Secret values passed to this handle, used only to scrub error messages. */
  const knownSecrets: string[] = [...initialSecrets];
  const commandOps = createSessionCommandOps(
    transport,
    pollConfig,
    initialInfo._id,
    byokHeaders,
    knownSecrets,
  );
  let currentInfo: SessionInfo = { ...initialInfo };

  /** Scrubs known secret values out of thrown KubikError messages. */
  async function scrubbed<T>(operation: Promise<T>): Promise<T> {
    try {
      return await operation;
    } catch (error) {
      if (error instanceof KubikError) {
        throw scrubKubikError(error, knownSecrets);
      }
      throw error;
    }
  }

  /** Validates env/secrets client-side and records secret values for scrubbing. */
  function validateEnvPayload(opts: {
    env?: Record<string, string>;
    secrets?: Record<string, string>;
  }): ValidatedEnvPayload {
    const parsed = parseSessionEnvPayload(opts.env, opts.secrets);
    if (!parsed.ok) {
      throw new KubikError(400, "bad_request", parsed.message, false);
    }
    const secretValues = Object.values(parsed.value.secrets ?? {});
    if (secretValues.length > 0) {
      knownSecrets.push(...secretValues);
    }
    return parsed.value;
  }

  async function terminate(
    action: "close" | "kill",
    signal?: AbortSignal,
  ): Promise<SessionCloseResult> {
    const res = await scrubbed(
      transport.requestJson<SessionCloseResult>(
        "POST",
        `/v1/sessions/${encodedId}/${action}`,
        { headers: byokHeaders, signal, retrySafe: true },
      ),
    );
    lifecycle?.untrackSession(initialInfo._id);
    currentInfo = {
      ...currentInfo,
      status: res.status,
      costUsd: res.costUsd,
      settledCostUsd: res.settledCostUsd,
      costSettled: res.costSettled,
    };
    return res;
  }

  return {
    id: initialInfo._id,

    get info() {
      return { ...currentInfo };
    },

    async refresh(opts?: {
      afterSeq?: number;
      signal?: AbortSignal;
    }): Promise<SessionDetail> {
      const detail = await scrubbed(
        transport.requestJson<SessionDetail>(
          "GET",
          withAfterSeq(`/v1/sessions/${encodedId}`, opts?.afterSeq),
          { headers: byokHeaders, signal: opts?.signal },
        ),
      );
      currentInfo = { ...detail.session };
      return detail;
    },

    async exec(
      command: string,
      opts: SessionExecOptions = {},
    ): Promise<SessionExecResult> {
      const envPayload = validateEnvPayload(opts);
      const timeoutMs =
        opts.timeoutSeconds !== undefined &&
        Number.isFinite(opts.timeoutSeconds)
          ? Math.max(
              transport.defaultRequestTimeoutMs,
              (opts.timeoutSeconds + SESSION_EXEC_OVERHEAD_SECONDS) * 1000,
            )
          : Math.max(
              transport.defaultRequestTimeoutMs,
              SESSION_EXEC_TIMEOUT_FLOOR_MS,
            );

      return await scrubbed(
        transport.requestJson<SessionExecResult>(
          "POST",
          `/v1/sessions/${encodedId}/exec`,
          {
            headers: byokHeaders,
            timeoutMs,
            signal: opts.signal,
            body: {
              command,
              runtime: opts.runtime,
              cwd: opts.cwd,
              timeoutSeconds: opts.timeoutSeconds,
              ...(envPayload.env ? { env: envPayload.env } : {}),
              ...(envPayload.secrets ? { secrets: envPayload.secrets } : {}),
            },
          },
        ),
      );
    },

    async startCommand(
      command: string,
      opts: SessionStartCommandOptions = {},
    ): Promise<SessionCommandHandle> {
      const envPayload = validateEnvPayload(opts);
      const started = await scrubbed(
        transport.requestJson<SessionCommandStarted>(
          "POST",
          `/v1/sessions/${encodedId}/commands`,
          {
            headers: byokHeaders,
            idempotencyKey: opts.idempotencyKey,
            signal: opts.signal,
            body: {
              command,
              runtime: opts.runtime,
              cwd: opts.cwd,
              ...(envPayload.env ? { env: envPayload.env } : {}),
              ...(envPayload.secrets ? { secrets: envPayload.secrets } : {}),
            },
          },
        ),
      );
      return createCommandHandle(commandOps, currentInfo._id, started);
    },

    getCommand: (commandId, opts) =>
      commandOps.fetchCommandDetail(commandId, opts),

    waitCommand: (commandId, opts) =>
      commandOps.waitCommandById(commandId, opts),

    killCommand: (commandId, opts) =>
      commandOps.killCommandById(commandId, opts),

    files: createSessionFilesClient(transport, encodedId, byokHeaders),

    getPreviewUrl(port, opts) {
      return scrubbed(
        transport.requestJson<PreviewUrl>(
          "POST",
          `/v1/sessions/${encodedId}/preview`,
          {
            headers: byokHeaders,
            signal: opts?.signal,
            body: {
              port,
              ...(opts?.access !== undefined ? { access: opts.access } : {}),
              ...(opts?.ttlSeconds !== undefined
                ? { ttlSeconds: opts.ttlSeconds }
                : {}),
            },
          },
        ),
      );
    },

    async renewTtl(
      ttlSeconds: number,
      opts?: { signal?: AbortSignal },
    ): Promise<SessionRenewResult> {
      const renewed = await scrubbed(
        transport.requestJson<SessionRenewResult>(
          "POST",
          `/v1/sessions/${encodedId}/renew`,
          {
            headers: byokHeaders,
            signal: opts?.signal,
            retrySafe: true,
            body: { ttlSeconds },
          },
        ),
      );
      currentInfo = {
        ...currentInfo,
        ttlSeconds: renewed.ttlSeconds,
        ttlDeadlineAt: renewed.ttlDeadlineAt,
      };
      return renewed;
    },

    close: (opts) => terminate("close", opts?.signal),
    kill: (opts) => terminate("kill", opts?.signal),

    async [ASYNC_DISPOSE](): Promise<void> {
      try {
        await terminate("close");
      } catch (error) {
        // Treat already-closed (409) or reaped/missing (404) sessions as cleanly disposed.
        if (
          error instanceof KubikError &&
          (error.status === 404 || error.status === 409)
        ) {
          lifecycle?.untrackSession(initialInfo._id);
          return;
        }
        throw error;
      }
    },
  };
}

/** Builds the `kubik.sessions` namespace for 1h+ stateful sessions. */
export function createSessionsNamespace(
  transport: KubikTransport,
  pollConfig: PollConfig,
  lifecycle?: SessionLifecycleTracker,
): SessionsNamespace {
  async function get(
    sessionId: string,
    opts?: {
      afterSeq?: number;
      byok?: SessionByokCredentials;
      signal?: AbortSignal;
    },
  ): Promise<SessionDetail> {
    return await transport.requestJson<SessionDetail>(
      "GET",
      withAfterSeq(
        `/v1/sessions/${encodeURIComponent(sessionId)}`,
        opts?.afterSeq,
      ),
      { headers: buildByokHeaders(opts?.byok), signal: opts?.signal },
    );
  }

  return {
    async create(opts: SessionCreateOptions = {}): Promise<SessionHandle> {
      const envPayload = parseSessionEnvPayload(opts.env, opts.secrets);
      if (!envPayload.ok) {
        throw new KubikError(400, "bad_request", envPayload.message, false);
      }
      const byokHeaders = buildByokHeaders(opts.byok);
      const detail = await transport.requestJson<SessionDetail>(
        "POST",
        "/v1/sessions",
        {
          headers: byokHeaders,
          idempotencyKey: opts.idempotencyKey,
          signal: opts.signal,
          timeoutMs: Math.max(
            transport.defaultRequestTimeoutMs,
            opts.image !== undefined
              ? SESSION_IMAGE_CREATE_TIMEOUT_FLOOR_MS
              : SESSION_CREATE_TIMEOUT_FLOOR_MS,
          ),
          body: {
            provider: opts.provider,
            policy: opts.policy,
            ...(opts.size !== undefined ? { size: opts.size } : {}),
            ...(opts.image !== undefined ? { image: opts.image } : {}),
            ...(opts.require !== undefined ? { require: opts.require } : {}),
            ttlSeconds: opts.ttlSeconds,
            visibility: opts.visibility,
            ...(envPayload.value.env ? { env: envPayload.value.env } : {}),
            ...(envPayload.value.secrets
              ? { secrets: envPayload.value.secrets }
              : {}),
          },
        },
      );
      lifecycle?.trackSession(detail.session._id, opts.byok);
      return createSessionHandle(
        transport,
        pollConfig,
        detail.session,
        opts.byok,
        lifecycle,
        Object.values(envPayload.value.secrets ?? {}),
      );
    },

    get,

    async attach(
      sessionId: string,
      opts?: SessionAttachOptions,
    ): Promise<SessionHandle> {
      const detail = await get(sessionId, {
        byok: opts?.byok,
        signal: opts?.signal,
      });
      return createSessionHandle(
        transport,
        pollConfig,
        detail.session,
        opts?.byok,
        lifecycle,
      );
    },

    async list(opts?: {
      limit?: number;
      signal?: AbortSignal;
    }): Promise<SessionInfo[]> {
      const query =
        opts?.limit !== undefined ? `?limit=${Math.floor(opts.limit)}` : "";
      const res = await transport.requestJson<{ sessions: SessionInfo[] }>(
        "GET",
        `/v1/sessions${query}`,
        { signal: opts?.signal },
      );
      return res.sessions;
    },

    async close(
      sessionId: string,
      opts?: { byok?: SessionByokCredentials; signal?: AbortSignal },
    ): Promise<SessionCloseResult> {
      const res = await transport.requestJson<SessionCloseResult>(
        "POST",
        `/v1/sessions/${encodeURIComponent(sessionId)}/close`,
        {
          headers: buildByokHeaders(opts?.byok),
          signal: opts?.signal,
          retrySafe: true,
        },
      );
      lifecycle?.untrackSession(sessionId);
      return res;
    },

    async kill(
      sessionId: string,
      opts?: { byok?: SessionByokCredentials; signal?: AbortSignal },
    ): Promise<SessionCloseResult> {
      const res = await transport.requestJson<SessionCloseResult>(
        "POST",
        `/v1/sessions/${encodeURIComponent(sessionId)}/kill`,
        {
          headers: buildByokHeaders(opts?.byok),
          signal: opts?.signal,
          retrySafe: true,
        },
      );
      lifecycle?.untrackSession(sessionId);
      return res;
    },
  };
}
