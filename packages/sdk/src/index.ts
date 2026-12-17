import { createRemoteKubikClient, type KubikClient } from "./remote.ts";
import { createStandaloneClient } from "./standalone/index.ts";
import type {
  KubikClientOptions,
  RemoteKubikClientOptions,
} from "./types.ts";

export type {
  AttemptInfo,
  AttemptStatus,
  BillingModel,
  FailureClass,
  FaultMode,
  KillRunResult,
  KubikClientOptions,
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
  StandaloneKubikClientOptions,
  StandaloneProviderFault,
  StandaloneRoutingPolicy,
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

export { KubikError, type KubikErrorEnvelope } from "./errors.ts";
export {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
} from "./polling.ts";
export { DEFAULT_REQUEST_TIMEOUT_MS } from "./transport.ts";

export {
  ProviderAdapterError,
  type Capability,
  type DetachedPollOptions,
  type DetachedPollResult,
  type DetachedStartResult,
  type ExecOptions,
  type ExecResult,
  type ProviderCredentials,
  type ProviderDescriptor,
  type ProviderRegistry,
  type ProviderUsageSummary,
  type SandboxCreateSpec,
  type SandboxHandle,
  type SandboxProviderAdapter,
  type SessionCreateSpec,
  type SessionExecOptions as ProviderSessionExecOptions,
  type SessionSandboxHandle,
} from "./providers/adapter.ts";
export { PROVIDER_CATALOG } from "./providers/catalog.ts";
export type { ProviderEnv } from "./providers/env.ts";
export {
  DEFAULT_QUICK_FALLBACK_MS,
  DEFAULT_ROUTING_CHAIN,
} from "./routing/engine.ts";

export { createRemoteKubikClient, type KubikClient } from "./remote.ts";
export { createStandaloneClient } from "./standalone/index.ts";

function isRemoteOptions(
  options: KubikClientOptions,
): options is RemoteKubikClientOptions {
  return (
    ("baseUrl" in options && options.baseUrl !== undefined) ||
    ("apiKey" in options && options.apiKey !== undefined)
  );
}

/**
 * Creates a unified Kubik client.
 * Pass `baseUrl` and `apiKey` for remote Convex execution, or omit both to route directly in-process.
 */
export function createKubikClient(
  options: KubikClientOptions = {},
): KubikClient {
  if (isRemoteOptions(options)) {
    return createRemoteKubikClient(options);
  }
  return createStandaloneClient(options);
}
