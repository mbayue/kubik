import {
  createAbortError,
  isAbortError,
  KubikError,
  type KubikErrorEnvelope,
} from "./errors.js";
import { ASYNC_DISPOSE, runTeardownTasks } from "./lifecycle.js";
import {
  DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  type PollConfig,
} from "./polling.js";
import { createRunsOperations, type KubikClient } from "./runs.js";
import { createSessionsNamespace } from "./sessions.js";
import type { SessionByokCredentials } from "./sessionTypes.js";
import {
  createTransport,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_MAX_DELAY_MS,
} from "./transport.js";
import {
  CAPABILITIES,
  SANDBOX_SIZE_MINIMUMS,
  SANDBOX_SIZES,
  type Capability,
  type CapabilitiesUnsupportedDetails,
  type CloseAllResult,
  type ImageKind,
  type ImageUnsupportedDetails,
  type ProviderCapabilities,
  type ProviderSizeTable,
  type ProviderSupportedSizes,
  type RemoteKubikClientOptions,
  type SandboxResources,
  type SandboxSize,
  type SizeTableEntry,
  type SizeUnsupportedDetails,
} from "./types.js";

export type {
  AttemptInfo,
  AttemptStatus,
  BillingModel,
  CloseAllResult,
  FailureClass,
  FaultMode,
  KillRunResult,
  KubikRetryEvent,
  LeaseStatus,
  LogStream,
  Plan,
  PlanKind,
  PlanOptions,
  PlanReason,
  PlanSkipReason,
  PlanWalkEntry,
  ProviderId,
  ProviderInfo,
  ProviderKind,
  ProviderStatus,
  RaceCreated,
  RaceDetail,
  RaceInfo,
  RaceLaneDetail,
  RaceOptions,
  RaceStatus,
  RemoteKubikClientOptions,
  ResourceVisibility,
  RouteCandidate,
  RoutePreview,
  RoutePreviewOptions,
  RoutingStrategy,
  RunDetail,
  RunInfo,
  RunLogEntry,
  RunOptions,
  RunSource,
  RunStatus,
  RunSubmitted,
  Runtime,
  SandboxLeaseInfo,
} from "./types.js";

export type {
  ApiKeyScope,
  SessionAttachOptions,
  SessionByokCredentials,
  SessionCloseResult,
  SessionCommandDetail,
  SessionCommandHandle,
  SessionCommandInfo,
  SessionCommandKillResult,
  SessionCommandMode,
  SessionCommandStarted,
  SessionCommandStatus,
  SessionCommandWaitOptions,
  SessionCreateOptions,
  SessionDetail,
  SessionExecOptions,
  SessionExecResult,
  SessionFilesClient,
  SessionFileTransferOptions,
  SessionHandle,
  PreviewAccess,
  PreviewAccessRequest,
  PreviewUrl,
  PreviewUrlOptions,
  SessionInfo,
  SessionLogEntry,
  SessionRenewResult,
  SessionsNamespace,
  SessionStartCommandOptions,
  SessionStatus,
  SessionUploadResult,
} from "./sessionTypes.js";

export { createAbortError, isAbortError, KubikError, type KubikErrorEnvelope };
export {
  CAPABILITIES,
  SANDBOX_SIZE_MINIMUMS,
  SANDBOX_SIZES,
  type Capability,
  type CapabilitiesUnsupportedDetails,
  type ImageKind,
  type ImageUnsupportedDetails,
  type ProviderCapabilities,
  type ProviderSizeTable,
  type ProviderSupportedSizes,
  type SandboxResources,
  type SandboxSize,
  type SizeTableEntry,
  type SizeUnsupportedDetails,
};
export {
  DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES,
  DEFAULT_MAX_RETRIES,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_MAX_DELAY_MS,
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
};
export {
  MAX_SESSION_ENV_BYTES,
  MAX_SESSION_ENV_VARS,
  SESSION_ENV_DIR,
  SESSION_ENV_FILE,
  SESSION_SECRET_NAMES_FILE,
  cleanupDetachedCommandSecrets,
  detachedCommandSecretsFile,
  hashSessionEnvPayload,
  parsePosixEnvExports,
  parseSessionEnvPayload,
  posixSingleQuote,
  recoverSessionSecrets,
  renderPosixEnvExports,
  scrubKubikError,
  wrapCommandWithEnv,
  writeDetachedCommandSecretsToSandbox,
  writeSessionEnvToSandbox,
  type EnvRecord,
  type ParseSessionEnvResult,
  type ValidatedEnvPayload,
} from "./providers/sessionEnv.js";

export type { KubikClient };

/** Creates a lightweight zero-dependency HTTPS client backed by Kubik's Convex control plane. */
export function createRemoteKubikClient(
  options: RemoteKubikClientOptions,
): KubikClient {
  const defaultRequestTimeoutMs =
    options.requestTimeoutMs !== undefined &&
    Number.isFinite(options.requestTimeoutMs) &&
    options.requestTimeoutMs > 0
      ? options.requestTimeoutMs
      : DEFAULT_REQUEST_TIMEOUT_MS;

  const transport = createTransport({
    ...options,
    requestTimeoutMs: defaultRequestTimeoutMs,
  });

  const pollConfig: PollConfig = {
    defaultWaitTimeoutMs: options.defaultTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
    pollIntervalMs: Math.max(
      0,
      options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    ),
    defaultRequestTimeoutMs: transport.defaultRequestTimeoutMs,
  };

  const ownedSessions = new Map<string, SessionByokCredentials | undefined>();
  const inFlightRuns = new Set<string>();

  const runs = createRunsOperations(transport, pollConfig, {
    trackRun: (runId) => {
      inFlightRuns.add(runId);
    },
    untrackRun: (runId) => {
      inFlightRuns.delete(runId);
    },
  });

  const sessions = createSessionsNamespace(transport, pollConfig, {
    trackSession: (sessionId, byok) => {
      ownedSessions.set(sessionId, byok);
    },
    untrackSession: (sessionId) => {
      ownedSessions.delete(sessionId);
    },
  });

  async function closeAll(opts?: {
    signal?: AbortSignal;
  }): Promise<CloseAllResult> {
    const sessionEntries = [...ownedSessions.entries()];
    const runIds = [...inFlightRuns];

    return await runTeardownTasks([
      ...sessionEntries.map(([sessionId, byok]) => ({
        kind: "session" as const,
        id: sessionId,
        run: async () => {
          try {
            const res = await sessions.close(sessionId, {
              byok,
              signal: opts?.signal,
            });
            ownedSessions.delete(sessionId);
            return res;
          } catch (error) {
            if (
              error instanceof KubikError &&
              (error.status === 404 || error.status === 409)
            ) {
              ownedSessions.delete(sessionId);
            }
            throw error;
          }
        },
      })),
      ...runIds.map((runId) => ({
        kind: "run" as const,
        id: runId,
        run: async () => {
          try {
            const res = await runs.kill(runId, { signal: opts?.signal });
            inFlightRuns.delete(runId);
            return res;
          } catch (error) {
            if (
              error instanceof KubikError &&
              (error.status === 404 || error.status === 409)
            ) {
              inFlightRuns.delete(runId);
            }
            throw error;
          }
        },
      })),
    ]);
  }

  return {
    ...runs,
    sessions,
    closeAll,
    async [ASYNC_DISPOSE](): Promise<void> {
      await closeAll();
    },
  };
}

export { createRemoteKubikClient as createKubikClient };
