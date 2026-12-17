import { KubikError } from "./errors.ts";
import {
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  pollUntilTerminal,
  type PollConfig,
} from "./polling.ts";
import type {
  SessionAttachOptions,
  SessionByokCredentials,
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
} from "./sessionTypes.ts";
import { withAfterSeq, type KubikTransport } from "./transport.ts";

const SESSION_CREATE_TIMEOUT_FLOOR_MS = 90_000;
const SESSION_EXEC_TIMEOUT_FLOOR_MS = 315_000;
const SESSION_EXEC_OVERHEAD_SECONDS = 15;

const ASYNC_DISPOSE: typeof Symbol.asyncDispose =
  (Symbol as { asyncDispose?: symbol }).asyncDispose !== undefined
    ? Symbol.asyncDispose
    : (Symbol.for("Symbol.asyncDispose") as unknown as typeof Symbol.asyncDispose);

const BYOK_HEADERS: ReadonlyArray<
  readonly [keyof SessionByokCredentials, string]
> = [
  ["daytonaApiKey", "X-Kubik-Daytona-Key"],
  ["blaxelApiKey", "X-Kubik-Blaxel-Key"],
  ["blaxelWorkspace", "X-Kubik-Blaxel-Workspace"],
  ["instaboxApiKey", "X-Kubik-Instabox-Key"],
  ["boxdApiKey", "X-Kubik-Boxd-Key"],
  ["boxdRegion", "X-Kubik-Boxd-Region"],
];

function buildByokHeaders(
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
    write: (path, data) =>
      transport.uploadBinary<SessionUploadResult>(filePath(path), data, {
        headers: byokHeaders,
      }),
    read: (path) =>
      transport.downloadBinary(filePath(path), { headers: byokHeaders }),
    async readText(path): Promise<string> {
      const bytes = await transport.downloadBinary(filePath(path), {
        headers: byokHeaders,
      });
      return new TextDecoder().decode(bytes);
    },
    uploadArchive: (dir, tarGzBytes) =>
      transport.uploadBinary<SessionUploadResult>(
        archivePath(dir),
        tarGzBytes,
        { headers: byokHeaders },
      ),
    downloadArchive: (dir) =>
      transport.downloadBinary(archivePath(dir), { headers: byokHeaders }),
  };
}

function createCommandHandle(
  transport: KubikTransport,
  pollConfig: PollConfig,
  sessionId: string,
  started: SessionCommandStarted,
  byokHeaders: Record<string, string>,
): SessionCommandHandle {
  const commandId = started.commandId;
  const basePath = `/v1/sessions/${encodeURIComponent(sessionId)}/commands/${encodeURIComponent(commandId)}`;

  async function fetchCommandDetail(opts?: {
    afterSeq?: number;
    timeoutMs?: number;
  }): Promise<SessionCommandDetail> {
    return await transport.requestJson<SessionCommandDetail>(
      "GET",
      withAfterSeq(basePath, opts?.afterSeq),
      { headers: byokHeaders, timeoutMs: opts?.timeoutMs },
    );
  }

  return {
    id: commandId,
    sessionId,
    commandNumber: started.commandNumber,

    get: (opts) => fetchCommandDetail(opts),

    kill: () =>
      transport.requestJson<SessionCommandKillResult>(
        "POST",
        `${basePath}/kill`,
        { headers: byokHeaders },
      ),

    async wait(
      opts: SessionCommandWaitOptions = {},
    ): Promise<SessionCommandDetail> {
      const waitPollMs = Math.max(
        0,
        opts.pollIntervalMs ?? pollConfig.pollIntervalMs,
      );
      return await pollUntilTerminal<SessionLogEntry, SessionCommandDetail>({
        fetchPage: (afterSeq, timeoutMs) =>
          fetchCommandDetail({ afterSeq, timeoutMs }),
        isTerminal: (detail) => isTerminalCommandStatus(detail.command.status),
        timeoutMs: opts.timeoutMs ?? DEFAULT_SESSION_WAIT_TIMEOUT_MS,
        pollIntervalMs: waitPollMs,
        defaultRequestTimeoutMs: pollConfig.defaultRequestTimeoutMs,
        timeoutMessage:
          "Timed out waiting for Kubik session command completion",
        onStdout: opts.onStdout,
        onStderr: opts.onStderr,
      });
    },
  };
}

function createSessionHandle(
  transport: KubikTransport,
  pollConfig: PollConfig,
  initialInfo: SessionInfo,
  byok?: SessionByokCredentials,
): SessionHandle {
  const byokHeaders = buildByokHeaders(byok);
  const encodedId = encodeURIComponent(initialInfo._id);
  let currentInfo: SessionInfo = { ...initialInfo };

  async function terminate(
    action: "close" | "kill",
  ): Promise<SessionCloseResult> {
    const res = await transport.requestJson<SessionCloseResult>(
      "POST",
      `/v1/sessions/${encodedId}/${action}`,
      { headers: byokHeaders },
    );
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

    async refresh(opts?: { afterSeq?: number }): Promise<SessionDetail> {
      const detail = await transport.requestJson<SessionDetail>(
        "GET",
        withAfterSeq(`/v1/sessions/${encodedId}`, opts?.afterSeq),
        { headers: byokHeaders },
      );
      currentInfo = { ...detail.session };
      return detail;
    },

    async exec(
      command: string,
      opts: SessionExecOptions = {},
    ): Promise<SessionExecResult> {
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

      return await transport.requestJson<SessionExecResult>(
        "POST",
        `/v1/sessions/${encodedId}/exec`,
        {
          headers: byokHeaders,
          timeoutMs,
          body: {
            command,
            runtime: opts.runtime,
            cwd: opts.cwd,
            timeoutSeconds: opts.timeoutSeconds,
          },
        },
      );
    },

    async startCommand(
      command: string,
      opts: SessionStartCommandOptions = {},
    ): Promise<SessionCommandHandle> {
      const started = await transport.requestJson<SessionCommandStarted>(
        "POST",
        `/v1/sessions/${encodedId}/commands`,
        {
          headers: byokHeaders,
          idempotencyKey: opts.idempotencyKey,
          body: {
            command,
            runtime: opts.runtime,
            cwd: opts.cwd,
          },
        },
      );
      return createCommandHandle(
        transport,
        pollConfig,
        currentInfo._id,
        started,
        byokHeaders,
      );
    },

    files: createSessionFilesClient(transport, encodedId, byokHeaders),

    async renewTtl(ttlSeconds: number): Promise<SessionRenewResult> {
      const renewed = await transport.requestJson<SessionRenewResult>(
        "POST",
        `/v1/sessions/${encodedId}/renew`,
        {
          headers: byokHeaders,
          body: { ttlSeconds },
        },
      );
      currentInfo = {
        ...currentInfo,
        ttlSeconds: renewed.ttlSeconds,
        ttlDeadlineAt: renewed.ttlDeadlineAt,
      };
      return renewed;
    },

    close: () => terminate("close"),
    kill: () => terminate("kill"),

    async [ASYNC_DISPOSE](): Promise<void> {
      try {
        await terminate("close");
      } catch (error) {
        // Treat already-closed (409) or reaped/missing (404) sessions as cleanly disposed.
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

/** Builds the `kubik.sessions` namespace for 1h+ stateful sessions. */
export function createSessionsNamespace(
  transport: KubikTransport,
  pollConfig: PollConfig,
): SessionsNamespace {
  async function get(
    sessionId: string,
    opts?: { afterSeq?: number; byok?: SessionByokCredentials },
  ): Promise<SessionDetail> {
    return await transport.requestJson<SessionDetail>(
      "GET",
      withAfterSeq(
        `/v1/sessions/${encodeURIComponent(sessionId)}`,
        opts?.afterSeq,
      ),
      { headers: buildByokHeaders(opts?.byok) },
    );
  }

  return {
    async create(opts: SessionCreateOptions = {}): Promise<SessionHandle> {
      const byokHeaders = buildByokHeaders(opts.byok);
      const detail = await transport.requestJson<SessionDetail>(
        "POST",
        "/v1/sessions",
        {
          headers: byokHeaders,
          idempotencyKey: opts.idempotencyKey,
          timeoutMs: Math.max(
            transport.defaultRequestTimeoutMs,
            SESSION_CREATE_TIMEOUT_FLOOR_MS,
          ),
          body: {
            provider: opts.provider,
            policy: opts.policy,
            ttlSeconds: opts.ttlSeconds,
            visibility: opts.visibility,
          },
        },
      );
      return createSessionHandle(transport, pollConfig, detail.session, opts.byok);
    },

    get,

    async attach(
      sessionId: string,
      opts?: SessionAttachOptions,
    ): Promise<SessionHandle> {
      const detail = await get(sessionId, { byok: opts?.byok });
      return createSessionHandle(transport, pollConfig, detail.session, opts?.byok);
    },

    async list(opts?: { limit?: number }): Promise<SessionInfo[]> {
      const query =
        opts?.limit !== undefined ? `?limit=${Math.floor(opts.limit)}` : "";
      const res = await transport.requestJson<{ sessions: SessionInfo[] }>(
        "GET",
        `/v1/sessions${query}`,
      );
      return res.sessions;
    },

    close: (sessionId, opts) =>
      transport.requestJson<SessionCloseResult>(
        "POST",
        `/v1/sessions/${encodeURIComponent(sessionId)}/close`,
        { headers: buildByokHeaders(opts?.byok) },
      ),

    kill: (sessionId, opts) =>
      transport.requestJson<SessionCloseResult>(
        "POST",
        `/v1/sessions/${encodeURIComponent(sessionId)}/kill`,
        { headers: buildByokHeaders(opts?.byok) },
      ),
  };
}
