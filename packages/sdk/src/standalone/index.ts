import { KubikError, type KubikErrorEnvelope } from "../errors.ts";
import {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  type PollConfig,
} from "../polling.ts";
import {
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
} from "../providers/adapter.ts";
import { createBlaxelAdapter } from "../providers/blaxel.ts";
import { createBoxdAdapter } from "../providers/boxd.ts";
import { PROVIDER_CATALOG } from "../providers/catalog.ts";
import { createDaytonaAdapter } from "../providers/daytona.ts";
import { getDefaultProcessEnv, type ProviderEnv } from "../providers/env.ts";
import { createInstaboxAdapter } from "../providers/instabox.ts";
import {
  DEFAULT_QUICK_FALLBACK_MS,
  DEFAULT_ROUTING_CHAIN,
  type RoutingPolicyConfig,
} from "../routing/engine.ts";
import type { KubikClient } from "../runs.ts";
import type {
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
} from "../sessionTypes.ts";
import type {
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
} from "../types.ts";
import { createStandaloneRunsOperations } from "./runs.ts";
import { createStandaloneSessionsNamespace } from "./sessions.ts";
import { createStandaloneState } from "./state.ts";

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
};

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
};

export { KubikError, type KubikErrorEnvelope };
export {
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
};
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
  type ProviderSessionExecOptions,
  type SessionSandboxHandle,
};
export { PROVIDER_CATALOG };
export type { ProviderEnv };
export { DEFAULT_QUICK_FALLBACK_MS, DEFAULT_ROUTING_CHAIN };

/** Alias for the unified client interface returned by `createStandaloneClient`. */
export type StandaloneClientImpl = KubikClient;
export type { KubikClient };

/** Creates an in-process Kubik client without requiring a Convex deployment. */
export function createStandaloneClient(
  options: StandaloneKubikClientOptions = {},
  pollConfig?: PollConfig,
): StandaloneClientImpl {
  const defaultRequestTimeoutMs =
    options.requestTimeoutMs !== undefined &&
    Number.isFinite(options.requestTimeoutMs) &&
    options.requestTimeoutMs > 0
      ? options.requestTimeoutMs
      : DEFAULT_REQUEST_TIMEOUT_MS;

  const resolvedPollConfig: PollConfig = pollConfig ?? {
    defaultWaitTimeoutMs: options.defaultTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS,
    pollIntervalMs: Math.max(
      0,
      options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    ),
    defaultRequestTimeoutMs,
  };

  const env = options.env ?? getDefaultProcessEnv();
  const adapters: ProviderRegistry = {
    daytona:
      options.adapters?.daytona ?? createDaytonaAdapter(undefined, env),
    blaxel: options.adapters?.blaxel ?? createBlaxelAdapter(undefined, env),
    instabox:
      options.adapters?.instabox ?? createInstaboxAdapter(undefined, env),
    boxd: options.adapters?.boxd ?? createBoxdAdapter(undefined, env),
  };

  const policy: RoutingPolicyConfig = {
    strategy: options.policy?.strategy ?? "fastest",
    chain:
      options.policy?.chain && options.policy.chain.length > 0
        ? [...options.policy.chain]
        : [...DEFAULT_ROUTING_CHAIN],
    quickFallbackMs:
      options.policy?.quickFallbackMs !== undefined &&
      Number.isFinite(options.policy.quickFallbackMs)
        ? Math.max(1, options.policy.quickFallbackMs)
        : DEFAULT_QUICK_FALLBACK_MS,
  };

  const state = createStandaloneState({
    adapters,
    policy,
    credentials: options.credentials,
    env,
    faults: options.faults,
  });

  return {
    ...createStandaloneRunsOperations(
      state,
      resolvedPollConfig.defaultWaitTimeoutMs,
    ),
    sessions: createStandaloneSessionsNamespace(state, resolvedPollConfig),
  };
}

export { createStandaloneClient as createKubikClient };
