import {
  createAbortError,
  isAbortError,
  KubikError,
  type KubikErrorEnvelope,
} from "../errors.js";
import { ASYNC_DISPOSE, runTeardownTasks } from "../lifecycle.js";
import {
  DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  type PollConfig,
} from "../polling.js";
import {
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
  type PreviewAccess,
  type PreviewAccessRequest,
  type PreviewUrl,
  type PreviewUrlOptions,
  type ProviderAdapterErrorCode,
  type ProviderCredentials,
  type ProviderDescriptor,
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
} from "../providers/adapter.js";
import { createBlaxelAdapter } from "../providers/blaxel.js";
import { createBoxdAdapter } from "../providers/boxd.js";
import { PROVIDER_CATALOG } from "../providers/catalog.js";
import { createDaytonaAdapter } from "../providers/daytona.js";
import {
  createDockerAdapter,
  type DockerProviderOptions,
  type DockerTransport,
} from "../providers/docker.js";
import { getDefaultProcessEnv, type ProviderEnv } from "../providers/env.js";
import { DEFAULT_PENDING_CLEANUP_WAIT_MS } from "../providers/failedCreateReconciliation.js";
import { createArchilAdapter } from "../providers/archil.js";
import { createBoatAdapter } from "../providers/boat.js";
import { createSmolmachinesAdapter } from "../providers/smolmachines.js";
import { createInstaboxAdapter } from "../providers/instabox.js";
import { createLuxorAdapter } from "../providers/luxor.js";
import { createModalAdapter } from "../providers/modal.js";
import { createSpritesAdapter } from "../providers/sprites.js";
import { createVercelAdapter } from "../providers/vercel.js";
import {
  DEFAULT_QUICK_FALLBACK_MS,
  DEFAULT_ROUTING_CHAIN,
  type ProviderSupportedSizes,
  type ImageUnsupportedDetails,
  type RoutingPolicyConfig,
  type SizeUnsupportedDetails,
} from "../routing/engine.js";
import type { KubikClient } from "../runs.js";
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
  SessionFileTransferOptions,
  SessionHandle,
  SessionInfo,
  SessionLogEntry,
  SessionRenewResult,
  SessionsNamespace,
  SessionStartCommandOptions,
  SessionStatus,
  SessionUploadResult,
} from "../sessionTypes.js";
import type {
  AttemptInfo,
  AttemptStatus,
  BillingModel,
  CloseAllResult,
  FailureClass,
  FaultMode,
  KillRunResult,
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
} from "../types.js";
import { createStandaloneRunsOperations } from "./runs.js";
import { createStandaloneSessionsNamespace } from "./sessions.js";
import {
  createStandaloneState,
  isTerminalRunStatus,
  isTerminalSessionStatus,
} from "./state.js";

export type {
  AttemptInfo,
  AttemptStatus,
  BillingModel,
  CloseAllResult,
  FailureClass,
  FaultMode,
  KillRunResult,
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
  SessionFileTransferOptions,
  SessionHandle,
  SessionInfo,
  SessionLogEntry,
  SessionRenewResult,
  SessionsNamespace,
  SessionStartCommandOptions,
  SessionStatus,
  SessionUploadResult,
};

export { createAbortError, isAbortError, KubikError, type KubikErrorEnvelope };
export {
  DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
};
export {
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
  type PreviewAccess,
  type PreviewAccessRequest,
  type PreviewUrl,
  type PreviewUrlOptions,
  type ProviderAdapterErrorCode,
  type ProviderCredentials,
  type ProviderDescriptor,
  type ProviderRegistry,
  type ProviderSizeTable,
  type ProviderSupportedSizes,
  type ProviderUsageSummary,
  type SandboxCreateSpec,
  type SandboxHandle,
  type SandboxProviderAdapter,
  type SandboxResources,
  type SandboxSize,
  type SessionCreateSpec,
  type ProviderSessionExecOptions,
  type SessionSandboxHandle,
  type ImageUnsupportedDetails,
  type SizeTableEntry,
  type SizeUnsupportedDetails,
};
export {
  PROVIDER_CATALOG,
  createDockerAdapter,
  type DockerProviderOptions,
  type DockerTransport,
};
export type { ProviderEnv };
export { DEFAULT_QUICK_FALLBACK_MS, DEFAULT_ROUTING_CHAIN };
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
} from "../providers/sessionEnv.js";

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
    daytona: options.adapters?.daytona ?? createDaytonaAdapter(undefined, env),
    blaxel: options.adapters?.blaxel ?? createBlaxelAdapter(undefined, env),
    instabox:
      options.adapters?.instabox ?? createInstaboxAdapter(undefined, env),
    boxd: options.adapters?.boxd ?? createBoxdAdapter(undefined, env),
    luxor: options.adapters?.luxor ?? createLuxorAdapter(undefined, env),
    docker:
      options.adapters?.docker ??
      createDockerAdapter(
        typeof options.docker === "object" ? options.docker : {},
        env,
      ),
    modal: options.adapters?.modal ?? createModalAdapter(undefined, env),
    vercel: options.adapters?.vercel ?? createVercelAdapter(undefined, env),
    sprites: options.adapters?.sprites ?? createSpritesAdapter(undefined, env),
    archil: options.adapters?.archil ?? createArchilAdapter(undefined, env),
    boat: options.adapters?.boat ?? createBoatAdapter(undefined, env),
    smolmachines:
      options.adapters?.smolmachines ??
      createSmolmachinesAdapter(undefined, env),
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
    credentials: options.docker
      ? { ...options.credentials, dockerEnabled: true }
      : options.credentials,
    env,
    faults: options.faults,
  });

  const runs = createStandaloneRunsOperations(
    state,
    resolvedPollConfig.defaultWaitTimeoutMs,
  );
  const sessions = createStandaloneSessionsNamespace(state, resolvedPollConfig);

  let inFlightCloseAll: Promise<CloseAllResult> | undefined;

  function closeAll(opts?: { signal?: AbortSignal }): Promise<CloseAllResult> {
    inFlightCloseAll ??= Promise.resolve()
      .then(() => shutdown(opts?.signal))
      .finally(() => {
        inFlightCloseAll = undefined;
      });
    return inFlightCloseAll;
  }

  async function shutdown(callerSignal?: AbortSignal): Promise<CloseAllResult> {
    const controller = new AbortController();
    const { signal } = controller;
    const onAbort = () => controller.abort(new Error("Shutdown aborted"));
    if (callerSignal?.aborted) onAbort();
    else callerSignal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(
      () => controller.abort(new Error("Shutdown timed out")),
      DEFAULT_PENDING_CLEANUP_WAIT_MS,
    );

    try {
      for (const boot of state.bootAbortControllers) boot.abort();
      const runTasks = [...state.runs.entries()]
        .filter(
          ([, stored]) =>
            !isTerminalRunStatus(stored.run.status) ||
            stored.inFlightKill !== null,
        )
        .map(([runId]) => ({
          kind: "run" as const,
          id: runId,
          run: () => runs.kill(runId, { signal }),
        }));

      const sessionTasks = [...state.sessions.entries()]
        .filter(
          ([, stored]) =>
            !isTerminalSessionStatus(stored.info.status) ||
            stored.inFlightClose !== null,
        )
        .map(([sessionId]) => ({
          kind: "session" as const,
          id: sessionId,
          run: () => sessions.close(sessionId, { signal }),
        }));

      const [teardown] = await Promise.all([
        runTeardownTasks([...runTasks, ...sessionTasks], signal),
        state.pendingCleanups.wait(signal),
      ]);
      const pending = await state.pendingCleanups.drain({ timeoutMs: 0 });
      return {
        ...teardown,
        unconfirmedCleanups: pending.unconfirmed,
        pendingCleanups: pending.pendingCleanups,
      };
    } finally {
      clearTimeout(timer);
      callerSignal?.removeEventListener("abort", onAbort);
    }
  }

  async function waitForPendingCleanups(
    opts?: WaitForPendingCleanupsOptions,
  ): Promise<PendingCleanupInfo[]> {
    const drained = await state.pendingCleanups.drain({
      timeoutMs: opts?.timeoutMs,
      signal: opts?.signal,
    });
    return drained.pendingCleanups;
  }

  return {
    ...runs,
    sessions,
    closeAll,
    waitForPendingCleanups,
    async [ASYNC_DISPOSE](): Promise<void> {
      await closeAll();
    },
  };
}

export { createStandaloneClient as createKubikClient };
