import { createRemoteKubikClient, type KubikClient } from "./remote.js";
import { createStandaloneClient } from "./standalone/index.js";
import type { KubikClientOptions, RemoteKubikClientOptions } from "./types.js";

export type {
  AttemptInfo,
  AttemptStatus,
  BillingModel,
  CloseAllResult,
  FailureClass,
  FaultMode,
  KillRunResult,
  KubikClientOptions,
  KubikRetryEvent,
  LeaseStatus,
  LogStream,
  PendingCleanupInfo,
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
  StandaloneKubikClientOptions,
  StandaloneProviderFault,
  StandaloneRoutingPolicy,
  WaitForPendingCleanupsOptions,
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

export {
  createAbortError,
  isAbortError,
  KubikError,
  type KubikErrorEnvelope,
} from "./errors.js";
export {
  DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
} from "./polling.js";
export {
  DEFAULT_MAX_RETRIES,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_RETRY_BASE_DELAY_MS,
  DEFAULT_RETRY_MAX_DELAY_MS,
} from "./transport.js";

export {
  CAPABILITIES,
  PREVIEW_DEFAULT_TTL_SECONDS,
  PREVIEW_MAX_TTL_SECONDS,
  PREVIEW_MIN_TTL_SECONDS,
  ProviderAdapterError,
  SANDBOX_SIZE_MINIMUMS,
  SANDBOX_SIZES,
  clampPreviewTtlSeconds,
  parsePreviewPort,
  previewUnsupportedError,
  type Capability,
  type DetachedPollOptions,
  type DetachedPollResult,
  type DetachedStartResult,
  type ExecOptions,
  type ExecResult,
  type ImageKind,
  type ProviderAdapterErrorCode,
  type ProviderCredentials,
  type ProviderDescriptor,
  type ProviderPreviewAccess,
  type ProviderRegistry,
  type ProviderSizeTable,
  type ProviderUsageSummary,
  type SandboxCreateSpec,
  type SandboxHandle,
  type SandboxProviderAdapter,
  type SandboxResources,
  type SandboxSize,
  type SessionCreateSpec,
  type SessionExecOptions as ProviderSessionExecOptions,
  type SessionSandboxHandle,
  type SizeTableEntry,
} from "./providers/adapter.js";
export {
  ADAPTER_METHOD_CAPABILITIES,
  findProviderCatalogProblems,
  PROVIDER_CATALOG,
  PROVIDER_METADATA_CAPABILITIES,
  validateProviderAdapterContract,
} from "./providers/catalog.js";
export type { ProviderEnv } from "./providers/env.js";
export {
  createStreamRedactor,
  redactStreamText,
  stripAnsiSequences,
  type StreamRedactor,
  type StreamRedactorOptions,
} from "./providers/streamRedactor.js";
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
export {
  DEFAULT_QUICK_FALLBACK_MS,
  DEFAULT_ROUTING_CHAIN,
  IMAGE_SESSION_CREATE_DEADLINE_MS,
  isValidCustomImageRef,
  parseCustomImageRef,
  parseRequiredCapabilities,
  REQUIRED_SESSION_TOOLS,
  requiresByokOnWebsite,
  SHARED_KEY_MAX_SIZE,
  VALID_CAPABILITIES,
  type CapabilitiesUnsupportedDetails,
  type ImageUnsupportedDetails,
  type ProviderCapabilities,
  type ProviderSupportedSizes,
  type SizeUnsupportedDetails,
} from "./routing/engine.js";

export { createRemoteKubikClient, type KubikClient } from "./remote.js";
export { createStandaloneClient } from "./standalone/index.js";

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

export type {
  PendingCleanupMetadata,
  ReconcileReport,
  TrackPendingCleanup,
} from "./providers/adapter.js";
