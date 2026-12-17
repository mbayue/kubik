import { KubikError, type KubikErrorEnvelope } from "./errors.ts";
import {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  type PollConfig,
} from "./polling.ts";
import { createRunsOperations, type KubikClient } from "./runs.ts";
import { createSessionsNamespace } from "./sessions.ts";
import { createTransport } from "./transport.ts";
import type { RemoteKubikClientOptions } from "./types.ts";

export type {
  AttemptInfo,
  AttemptStatus,
  BillingModel,
  FailureClass,
  FaultMode,
  KillRunResult,
  LeaseStatus,
  LogStream,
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
} from "./types.ts";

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
  SessionHandle,
  SessionInfo,
  SessionLogEntry,
  SessionRenewResult,
  SessionsNamespace,
  SessionStartCommandOptions,
  SessionStatus,
  SessionUploadResult,
} from "./sessionTypes.ts";

export { KubikError, type KubikErrorEnvelope };
export {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
};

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

  return {
    ...createRunsOperations(transport, pollConfig),
    sessions: createSessionsNamespace(transport, pollConfig),
  };
}

export { createRemoteKubikClient as createKubikClient };
