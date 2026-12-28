"use node";

import { isProviderConfiguredWithEnv } from "@kubik-dev/sdk/providers/catalog";
import { redactStreamText } from "@kubik-dev/sdk/providers/streamRedactor";
import {
  cleanupDetachedCommandSecrets,
  type EnvRecord,
  parseSessionEnvPayload,
  recoverSessionSecrets,
  wrapCommandWithEnv,
  writeDetachedCommandSecretsToSandbox,
  writeSessionEnvToSandbox,
} from "@kubik-dev/sdk/providers/sessionEnv";
import { ConvexError, v, type Value } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { action, internalAction, type ActionCtx } from "./_generated/server";
import { resolveOwnerId, resolveWorkspaceKey } from "./ownership";
import {
  clampSessionTtlSeconds,
  MAX_FOREGROUND_EXEC_SECONDS,
  MAX_SESSION_TRANSFER_BYTES,
} from "./guardrails";
import {
  assertHttpsPreviewUrl,
  estimateRunCostUsd,
  parsePreviewPort,
  previewUnsupportedError,
  resolveSessionPreviewTtlSeconds,
  type PreviewUrlOptions,
  ProviderAdapterError,
  type PreviewUrl,
  type ProviderCredentials,
  type ProviderId,
  type SandboxProviderAdapter,
  type SandboxSize,
  type SessionCreateSpec,
  type SessionSandboxHandle,
} from "./providers/adapter";
import { assertSafeSandboxPath } from "./providers/archive";
import {
  raceCreateWithDeadline,
  redactByokSecrets,
} from "./providers/executor";
import { getNodeProviderAdapter } from "./providers/nodeRegistry";
import { PROVIDER_CATALOG } from "./providers/registry";
import {
  redactBackendRecord,
  redactBackendText,
  collectSecrets,
  reportBackendError,
} from "./providers/sentry";
import { storeRelayBlob } from "./relayStorage";
import {
  IMAGE_SESSION_CREATE_DEADLINE_MS,
  resolveProviderSizeEntry,
  verifyImageSessionTools,
} from "./routing/engine";
import {
  envRecordArgValidator,
  failureClassValidator,
  previewAccessRequestValidator,
  previewUrlResultValidator,
  providerCredentialsArgValidator,
  validateModalByokPair,
  validateVercelByokTriple,
  providerIdValidator,
  runtimeValidator,
  sandboxSizeValidator,
  sessionCommandStatusValidator,
  sessionStatusValidator,
} from "./validators";

const POLL_ACTIVE_INTERVAL_MS = 2_000;
const POLL_BACKOFF_MID_MS = 5_000;
const POLL_BACKOFF_MAX_MS = 10_000;
const MAX_DETACHED_POLL_SLICE_BYTES = 256 * 1024;
const MAX_CONSECUTIVE_POLL_FAILURES = 6;
/**
 * Delays before each post-close cost re-read. Some Providers (Luxor) report
 * usage as still accruing with nothing billed for about a minute after close.
 */
const COST_RESETTLE_DELAYS_MS = [90_000, 180_000, 360_000] as const;
const textEncoder = new TextEncoder();

function previewErrorDetails(
  error: unknown,
): Record<string, unknown> | undefined {
  if (!error || typeof error !== "object" || !("details" in error)) {
    return undefined;
  }
  const details = error.details;
  if (!details || typeof details !== "object" || Array.isArray(details)) {
    return undefined;
  }
  return Object.fromEntries(Object.entries(details));
}

async function runSessionPreviewUrlAction(
  ctx: ActionCtx,
  args: {
    sessionId: Id<"sessions">;
    apiKeyId?: Id<"apiKeys">;
    ownerId?: string;
    port: number;
    access?: PreviewUrlOptions["access"];
    ttlSeconds?: number;
    credentials?: ProviderCredentials;
  },
): Promise<PreviewUrl> {
  const port = parsePreviewPort(args.port);
  if (port === null) {
    throw new ConvexError({
      code: "bad_request",
      message: "port must be an integer from 1 to 65535",
    });
  }
  if (
    args.ttlSeconds !== undefined &&
    (!Number.isFinite(args.ttlSeconds) || args.ttlSeconds <= 0)
  ) {
    throw new ConvexError({
      code: "bad_request",
      message: "ttlSeconds must be a positive finite number",
    });
  }

  const session = await ctx.runQuery(
    internal.sessions.internalAuthorizeSessionPreview,
    {
      sessionId: args.sessionId,
      ...(args.apiKeyId ? { apiKeyId: args.apiKeyId } : {}),
      ...(args.ownerId ? { ownerId: args.ownerId } : {}),
    },
  );
  const credentials = session.isByok
    ? { ...toProviderCredentials(args.credentials), byokOnly: true }
    : undefined;
  if (
    session.isByok &&
    !isProviderConfiguredWithEnv(session.selectedProvider, credentials, {})
  ) {
    throw new ConvexError({
      code: "forbidden",
      message: `Credentials for "${session.selectedProvider}" are required for this BYOK Session`,
    });
  }

  const options = {
    access: args.access ?? "auto",
    ttlSeconds: args.ttlSeconds,
    sessionExpiresAt: session.expiresAt,
  } satisfies PreviewUrlOptions & { sessionExpiresAt: number };
  const adapter = getNodeProviderAdapter(session.selectedProvider);
  if (typeof adapter.connectSessionSandbox !== "function") {
    throw new ConvexError({
      code: "preview_unsupported",
      message: `Provider "${session.selectedProvider}" does not support preview URLs`,
    });
  }

  let handle: SessionSandboxHandle | null = null;
  const scopeKey = args.apiKeyId
    ? `sdk:${args.apiKeyId}`
    : (args.ownerId ?? "shared:ui");
  await ctx.runMutation(
    internal.guardrails.internalConsumeSessionPreviewRateLimit,
    { scopeKey },
  );
  try {
    resolveSessionPreviewTtlSeconds(session.selectedProvider, options);
    handle = await adapter.connectSessionSandbox(
      session.providerRef,
      credentials,
    );
    if (typeof handle.getPreviewUrl !== "function") {
      throw previewUnsupportedError(
        session.selectedProvider,
        `Provider "${session.selectedProvider}" does not support preview URLs`,
      );
    }
    const adapterOptions = {
      access: options.access,
      ttlSeconds: resolveSessionPreviewTtlSeconds(
        session.selectedProvider,
        options,
      ),
      sessionExpiresAt: options.sessionExpiresAt,
    } satisfies Parameters<NonNullable<typeof handle.getPreviewUrl>>[1];
    const preview = await handle.getPreviewUrl(port, adapterOptions);
    assertHttpsPreviewUrl(session.selectedProvider, preview.url);
    return preview;
  } catch (error) {
    if (!(error instanceof ProviderAdapterError)) {
      throw new ConvexError({
        code: "internal_error",
        message: "Failed to create preview URL on Provider",
      });
    }
    const message = redactBackendText(error.message, credentials);
    if (error.code === "session_expired") {
      throw new ConvexError({ code: "conflict", message });
    }
    if (error.code === "preview_unsupported") {
      const details = previewErrorDetails(error);
      throw new ConvexError({
        code: "preview_unsupported",
        message,
        ...(details
          ? { details: redactBackendRecord(details, credentials) as Value }
          : {}),
      });
    }
    if (error.status === 404) {
      throw new ConvexError({ code: "not_found", message });
    }
    if (error.failureClass === "setup") {
      throw new ConvexError({ code: "provider_setup_error", message });
    }
    throw new ConvexError({
      code: "provider_infra_error",
      message,
      ...(error.status !== undefined ? { status: error.status } : {}),
    });
  } finally {
    try {
      await handle?.dispose?.();
    } catch {
      // Cleanup errors must not replace the result or expose Provider data.
    }
  }
}

export const internalGetSessionPreviewUrl = internalAction({
  args: {
    sessionId: v.id("sessions"),
    apiKeyId: v.optional(v.id("apiKeys")),
    ownerId: v.optional(v.string()),
    port: v.number(),
    access: v.optional(previewAccessRequestValidator),
    ttlSeconds: v.optional(v.number()),
    credentials: v.optional(providerCredentialsArgValidator),
  },
  returns: previewUrlResultValidator,
  handler: async (ctx, args) => {
    return await runSessionPreviewUrlAction(ctx, args);
  },
});

export const getSessionPreviewUrl = action({
  args: {
    sessionId: v.id("sessions"),
    port: v.number(),
    access: v.optional(previewAccessRequestValidator),
    ttlSeconds: v.optional(v.number()),
    ownerSecret: v.optional(v.string()),
    credentials: v.optional(providerCredentialsArgValidator),
  },
  returns: previewUrlResultValidator,
  handler: async (ctx, args): Promise<PreviewUrl> => {
    const ownerId = await resolveOwnerId(ctx, args.ownerSecret);
    return await runSessionPreviewUrlAction(ctx, {
      sessionId: args.sessionId,
      port: args.port,
      access: args.access,
      ttlSeconds: args.ttlSeconds,
      ownerId: ownerId ?? undefined,
      credentials: args.credentials,
    });
  },
});
export function nextAdaptivePollIntervalMs(
  previousIntervalMs: number,
  hadOutput: boolean,
): number {
  if (hadOutput) {
    return POLL_ACTIVE_INTERVAL_MS;
  }
  if (previousIntervalMs < POLL_BACKOFF_MID_MS) {
    return POLL_BACKOFF_MID_MS;
  }
  return POLL_BACKOFF_MAX_MS;
}

function toProviderCredentials(
  input?: ProviderCredentials,
): ProviderCredentials | undefined {
  if (!input) return undefined;
  validateModalByokPair(input);
  validateVercelByokTriple(input);
  return {
    daytonaApiKey: input.daytonaApiKey?.trim() || undefined,
    blaxelApiKey: input.blaxelApiKey?.trim() || undefined,
    blaxelWorkspace: input.blaxelWorkspace?.trim() || undefined,
    instaboxApiKey: input.instaboxApiKey?.trim() || undefined,
    boxdApiKey: input.boxdApiKey?.trim() || undefined,
    boxdRegion: input.boxdRegion?.trim() || undefined,
    luxorApiKey: input.luxorApiKey?.trim() || undefined,
    modalTokenId: input.modalTokenId?.trim() || undefined,
    modalTokenSecret: input.modalTokenSecret?.trim() || undefined,
    modalEnvironment: input.modalEnvironment?.trim() || undefined,
    vercelToken: input.vercelToken?.trim() || undefined,
    vercelTeamId: input.vercelTeamId?.trim() || undefined,
    vercelProjectId: input.vercelProjectId?.trim() || undefined,
    spritesToken: input.spritesToken?.trim() || undefined,
    byokOnly: input.byokOnly ?? true,
  };
}

/** Non-empty secret values of an in-memory env/secrets payload (ADR-0012). */
function envSecretValues(secrets?: EnvRecord): string[] {
  return Object.values(secrets ?? {}).filter((value) => value.length > 0);
}

/**
 * Returns an error copy whose message and stack are scrubbed of every session
 * secret value, so `reportBackendError` cannot leak them to Sentry (ADR-0012).
 * Returns the same instance when nothing needed scrubbing.
 */
function scrubErrorForReport(
  error: unknown,
  extraSecrets: readonly string[],
): unknown {
  if (extraSecrets.length === 0 || !(error instanceof Error)) {
    return error;
  }
  const message = redactStreamText(error.message, { extraSecrets });
  const stack =
    error.stack === undefined
      ? undefined
      : redactStreamText(error.stack, { extraSecrets });
  if (
    message === error.message &&
    (stack === undefined || stack === error.stack)
  ) {
    return error;
  }
  const copy = new Error(message);
  copy.name = error.name;
  if (stack !== undefined) {
    copy.stack = stack;
  }
  return copy;
}

async function createSessionWithOptionalDeadline(
  adapter: SandboxProviderAdapter,
  spec: SessionCreateSpec,
  quickFallbackMs: number | null,
  creds?: ProviderCredentials,
  onTimeoutKill?: (promise: Promise<void>) => void,
  onKillFallback?: (sandboxRef: string) => Promise<void>,
  deadlineLabel?: string,
): Promise<SessionSandboxHandle> {
  if (typeof adapter.createSessionSandbox !== "function") {
    throw new ProviderAdapterError(
      adapter.descriptor.id,
      "setup",
      `Provider "${adapter.descriptor.id}" does not support stateful sessions`,
      501,
    );
  }
  const createFn = adapter.createSessionSandbox.bind(adapter);

  return await raceCreateWithDeadline({
    providerId: adapter.descriptor.id,
    providerName: adapter.descriptor.name,
    spec,
    quickFallbackMs,
    timeoutLabel: "Session boot",
    ...(deadlineLabel ? { deadlineLabel } : {}),
    create: (specWithSignal) => createFn(specWithSignal, creds),
    onTimeoutKill,
    onKillFallback,
  });
}

type SessionDoc = Doc<"sessions">;

type BootSessionResult = {
  status: SessionDoc["status"];
  selectedProvider: ProviderId | null;
  sandboxRef: string | null;
  failureClass: "command" | "setup" | "infra" | null;
  errorMessage: string | null;
};

type SessionExecActionResult = {
  commandId: Id<"sessionCommands">;
  commandNumber: number;
  status:
    | "queued"
    | "running"
    | "succeeded"
    | "failed"
    | "killed"
    | "timed_out"
    | "lost";
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  failureClass: "command" | "setup" | "infra" | null;
  errorMessage: string | null;
};

type StartDetachedResult = {
  commandId: Id<"sessionCommands">;
  commandNumber: number;
  status:
    | "queued"
    | "running"
    | "succeeded"
    | "failed"
    | "killed"
    | "timed_out"
    | "lost";
  deduplicated: boolean;
};

async function executeBootSession(
  ctx: ActionCtx,
  args: {
    sessionId: Id<"sessions">;
    candidateProviders: ProviderId[];
    quickFallbackMs: number | null;
    ttlSeconds: number;
    maxTtlSeconds: number;
    credentials?: ProviderCredentials;
    skipReaper?: boolean;
    env?: EnvRecord;
    secrets?: EnvRecord;
  },
): Promise<BootSessionResult> {
  const creds = toProviderCredentials(args.credentials);
  const sessionSecretValues = envSecretValues(args.secrets);
  const redact = (value: string) =>
    redactByokSecrets(
      redactStreamText(value, { extraSecrets: sessionSecretValues }),
      creds,
    );

  // Defense in depth: HTTP validates before planning, and a direct internal
  // call with an invalid payload must fail before any sandbox is created.
  const envPayload = parseSessionEnvPayload(args.env, args.secrets);
  if (!envPayload.ok) {
    throw new ConvexError({ code: "bad_request", message: envPayload.message });
  }

  let lastFailureClass: "command" | "setup" | "infra" | null = null;
  let lastErrorMessage: string | null = null;
  const initialSession = await ctx.runQuery(
    internal.sessions.internalGetSession,
    { sessionId: args.sessionId },
  );
  const faultWorkspaceKey = resolveWorkspaceKey(
    initialSession?.ownerId ?? null,
  );
  const pendingTimeoutKills: Array<Promise<void>> = [];
  let lastAttemptProviderId: ProviderId | null = null;
  let lastAttemptBootMs = 1;
  // One total create budget shared by every candidate of an image boot.
  const imageBootDeadlineAt = initialSession?.image
    ? Date.now() + IMAGE_SESSION_CREATE_DEADLINE_MS
    : null;

  try {
    for (let index = 0; index < args.candidateProviders.length; index++) {
      const providerId = args.candidateProviders[index];
      const attemptNumber = index + 1;
      const hasMoreCandidates = index < args.candidateProviders.length - 1;
      const nextProviderId = hasMoreCandidates
        ? args.candidateProviders[index + 1]
        : undefined;

      if (
        imageBootDeadlineAt !== null &&
        imageBootDeadlineAt - Date.now() <= 0
      ) {
        // Budget spent before this candidate started: finalize against the
        // candidate that actually ran so the untried one is never touched.
        await ctx.runMutation(
          internal.sessions.internalRecordSessionBootFailure,
          {
            sessionId: args.sessionId,
            providerId: lastAttemptProviderId ?? providerId,
            bootMs: lastAttemptProviderId ? lastAttemptBootMs : 1,
            failureClass: lastFailureClass ?? "infra",
            errorMessage:
              lastErrorMessage ??
              `Session boot exceeded create deadline (${IMAGE_SESSION_CREATE_DEADLINE_MS}ms)`,
            finalize: true,
            skipOutcomeRecording: lastAttemptProviderId !== null,
          },
        );
        break;
      }

      const bootCheck = await ctx.runMutation(
        internal.sessions.internalMarkSessionBooting,
        {
          sessionId: args.sessionId,
          providerId,
          attemptNumber,
        },
      );
      if (!bootCheck.proceed) {
        const current = await ctx.runQuery(
          internal.sessions.internalGetSession,
          {
            sessionId: args.sessionId,
          },
        );
        return {
          status: current?.status ?? "killed",
          selectedProvider: current?.selectedProvider ?? null,
          sandboxRef: current?.sandboxRef ?? null,
          failureClass: current?.failureClass ?? null,
          errorMessage: current?.errorMessage ?? null,
        };
      }

      const faultDoc = await ctx.runQuery(
        internal.providers.internalGetProviderFault,
        {
          workspaceKey: faultWorkspaceKey,
          providerId,
        },
      );
      const adapter = getNodeProviderAdapter(providerId);
      const bootStartedAt = Date.now();
      const remainingMs =
        imageBootDeadlineAt === null
          ? null
          : Math.max(1, imageBootDeadlineAt - bootStartedAt);
      let handle: SessionSandboxHandle | null = null;

      try {
        const sizeEntry = initialSession?.size
          ? resolveProviderSizeEntry({ providerId }, initialSession.size)
          : undefined;
        if (sizeEntry === null) {
          throw new ProviderAdapterError(
            providerId,
            "infra",
            `Provider "${providerId}" does not support size "${initialSession?.size}"`,
          );
        }
        handle = await createSessionWithOptionalDeadline(
          adapter,
          {
            sessionId: String(args.sessionId),
            ttlSeconds: args.ttlSeconds,
            maxTtlSeconds: args.maxTtlSeconds,
            attemptNumber,
            ...(sizeEntry ? { size: sizeEntry } : {}),
            ...(initialSession?.image ? { image: initialSession.image } : {}),
            ...(remainingMs !== null ? { createTimeoutMs: remainingMs } : {}),
            faultMode: faultDoc.faultMode,
            faultSlowBootMs: faultDoc.faultSlowBootMs,
          },
          // Image boots share one shared create deadline across candidates and
          // no quick fallback; only an `infra` failure fails over.
          remainingMs !== null
            ? remainingMs
            : hasMoreCandidates
              ? args.quickFallbackMs
              : null,
          creds,
          (killPromise) => {
            pendingTimeoutKills.push(killPromise);
          },
          async (sandboxRef) => {
            if (!creds?.byokOnly) {
              await ctx.runMutation(
                internal.sessions.internalEnqueueKillRetry,
                {
                  providerId,
                  sandboxRef,
                },
              );
            }
          },
          initialSession?.image ? "create deadline" : undefined,
        );

        if (initialSession?.image) {
          const bootedRef = handle.nativeId;
          const verifyHandle = handle;
          handle = null;
          await verifyImageSessionTools({
            handle: verifyHandle,
            providerId,
            onKillFallback: async () => {
              if (!creds?.byokOnly) {
                await ctx.runMutation(
                  internal.sessions.internalEnqueueKillRetry,
                  { providerId, sandboxRef: bootedRef },
                );
              }
            },
          });
          handle = verifyHandle;
        }

        const killOrEnqueueRetry = async (
          targetHandle: SessionSandboxHandle,
          phase:
            "env_write_failure" | "mark_ready_adoption_error" | "aborted_boot",
        ) => {
          try {
            await targetHandle.kill();
          } catch (killErr) {
            if (!creds?.byokOnly) {
              await ctx
                .runMutation(internal.sessions.internalEnqueueKillRetry, {
                  providerId,
                  sandboxRef: targetHandle.nativeId,
                })
                .catch(async (enqueueErr) => {
                  await reportBackendError({
                    error: enqueueErr,
                    message: `Failed to enqueue kill retry during ${phase}`,
                    level: "error",
                    credentials: creds,
                    tags: { providerId, phase: `${phase}_enqueue` },
                  }).catch(() => {});
                });
            }
            await reportBackendError({
              error: killErr,
              message: `Failed to kill session sandbox during ${phase}`,
              level: "warning",
              credentials: creds,
              tags: { providerId, phase },
            }).catch(() => {});
          }
        };

        // Session env/secrets land in the guest before the Session is marked
        // ready, so every later command can source them (ADR-0012). A write
        // failure means this sandbox is unusable: kill it and fail over.
        if (
          envPayload.value.envNames.length > 0 ||
          envPayload.value.secretNames.length > 0
        ) {
          try {
            await writeSessionEnvToSandbox(handle, envPayload.value);
          } catch (envWriteError) {
            await killOrEnqueueRetry(handle, "env_write_failure");
            throw new ProviderAdapterError(
              providerId,
              "infra",
              redact(
                `Failed to write session env files into the sandbox: ${
                  envWriteError instanceof Error
                    ? envWriteError.message
                    : "unknown error"
                }`,
              ),
              500,
            );
          }
        }

        const bootMs = Math.max(1, Date.now() - bootStartedAt);

        let markResult: {
          leaseId: Id<"sandboxLeases">;
          aborted: boolean;
          ttlDeadlineAt: number;
        };
        try {
          markResult = await ctx.runMutation(
            internal.sessions.internalMarkSessionReady,
            {
              sessionId: args.sessionId,
              providerId,
              sandboxRef: handle.nativeId,
              bootMs,
              skipReaper: args.skipReaper,
              faultInjected: faultDoc.faultMode !== "none",
            },
          );
        } catch (adoptionErr) {
          await killOrEnqueueRetry(handle, "mark_ready_adoption_error");
          throw adoptionErr;
        }

        if (markResult.aborted) {
          await killOrEnqueueRetry(handle, "aborted_boot");
          return {
            status: "killed",
            selectedProvider: providerId,
            sandboxRef: handle.nativeId,
            failureClass: null,
            errorMessage: "Session cancelled during boot",
          };
        }

        await handle.dispose?.().catch(() => {});
        return {
          status: "ready",
          selectedProvider: providerId,
          sandboxRef: handle.nativeId,
          failureClass: null,
          errorMessage: null,
        };
      } catch (error) {
        if (handle) {
          await handle.dispose?.().catch(() => {});
        }
        const failureClass =
          error instanceof ProviderAdapterError ? error.failureClass : "infra";
        const message = redact(
          error instanceof Error ? error.message : "Session boot failed",
        );
        const bootMs = Math.max(1, Date.now() - bootStartedAt);
        const remainingAfterFailure =
          imageBootDeadlineAt === null
            ? null
            : imageBootDeadlineAt - Date.now();
        const shouldFailover =
          failureClass === "infra" &&
          hasMoreCandidates &&
          (remainingAfterFailure === null || remainingAfterFailure > 0);

        lastAttemptProviderId = providerId;
        lastAttemptBootMs = bootMs;

        lastFailureClass = failureClass;
        lastErrorMessage = message;

        await reportBackendError({
          error: scrubErrorForReport(error, sessionSecretValues),
          message,
          level: failureClass === "infra" ? "error" : "warning",
          tags: {
            component: "sessionBoot",
            providerId,
            failureClass,
            byok: String(Boolean(creds?.byokOnly)),
            failover: String(shouldFailover),
          },
          extra: {
            sessionId: String(args.sessionId),
            attemptNumber,
            bootMs,
          },
          credentials: creds,
        });

        await ctx.runMutation(
          internal.sessions.internalRecordSessionBootFailure,
          {
            sessionId: args.sessionId,
            providerId,
            bootMs,
            failureClass,
            errorMessage: message,
            finalize: !shouldFailover,
            failoverTargetProvider: shouldFailover ? nextProviderId : undefined,
            faultInjected: faultDoc.faultMode !== "none",
          },
        );

        if (!shouldFailover) {
          break;
        }
      }
    }
  } finally {
    if (pendingTimeoutKills.length > 0) {
      await Promise.allSettled(pendingTimeoutKills);
    }
  }

  const latest = await ctx.runQuery(internal.sessions.internalGetSession, {
    sessionId: args.sessionId,
  });
  return {
    status: latest?.status ?? "failed",
    selectedProvider: latest?.selectedProvider ?? null,
    sandboxRef: latest?.sandboxRef ?? null,
    failureClass: latest?.failureClass ?? lastFailureClass,
    errorMessage: latest?.errorMessage ?? lastErrorMessage,
  };
}

export const bootSession = internalAction({
  args: {
    sessionId: v.id("sessions"),
    candidateProviders: v.array(providerIdValidator),
    quickFallbackMs: v.union(v.number(), v.null()),
    ttlSeconds: v.number(),
    maxTtlSeconds: v.number(),
    credentials: v.optional(providerCredentialsArgValidator),
    skipReaper: v.optional(v.boolean()),
    env: v.optional(envRecordArgValidator),
    secrets: v.optional(envRecordArgValidator),
  },
  returns: v.object({
    status: sessionStatusValidator,
    selectedProvider: v.union(providerIdValidator, v.null()),
    sandboxRef: v.union(v.string(), v.null()),
    failureClass: v.union(failureClassValidator, v.null()),
    errorMessage: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, args): Promise<BootSessionResult> => {
    return await executeBootSession(ctx, {
      sessionId: args.sessionId,
      candidateProviders: args.candidateProviders,
      quickFallbackMs: args.quickFallbackMs,
      ttlSeconds: args.ttlSeconds,
      maxTtlSeconds: args.maxTtlSeconds,
      credentials: toProviderCredentials(args.credentials),
      skipReaper: args.skipReaper,
      env: args.env,
      secrets: args.secrets,
    });
  },
});

async function executeExecInSession(
  ctx: ActionCtx,
  args: {
    sessionId: Id<"sessions">;
    command: string;
    runtime: "bash" | "python" | "node";
    cwd?: string;
    timeoutSeconds?: number;
    credentials?: ProviderCredentials;
    env?: EnvRecord;
    secrets?: EnvRecord;
  },
): Promise<SessionExecActionResult> {
  const creds = toProviderCredentials(args.credentials);
  // Defense in depth: HTTP validates before planning, and a direct internal
  // call with an invalid or mismatched payload must fail before any command
  // row exists. Names always come from the validated payload (ADR-0012).
  const envPayload = parseSessionEnvPayload(args.env, args.secrets);
  if (!envPayload.ok) {
    throw new ConvexError({ code: "bad_request", message: envPayload.message });
  }
  const perCommandSecretValues = envSecretValues(envPayload.value.secrets);
  // BYOK credentials plus this command's secret values; Session secret values
  // recovered from the guest join once the handle connects (ADR-0012).
  let attemptSecrets: string[] = [
    ...collectSecrets(creds),
    ...perCommandSecretValues,
  ];
  const redact = (value: string) =>
    redactByokSecrets(
      redactStreamText(value, { extraSecrets: attemptSecrets }),
      creds,
    );

  const session = await ctx.runQuery(internal.sessions.internalGetSession, {
    sessionId: args.sessionId,
  });
  if (!session) {
    throw new ConvexError({ code: "not_found", message: "Session not found" });
  }
  if (session.status !== "ready" || !session.selectedProvider) {
    throw new ConvexError({
      code: "conflict",
      message: `Session is "${session.status}", must be "ready" before executing commands`,
    });
  }

  const boundedTimeout = Math.min(
    MAX_FOREGROUND_EXEC_SECONDS,
    Math.max(1, Math.round(args.timeoutSeconds ?? 60)),
  );

  const started = await ctx.runMutation(
    internal.sessions.internalStartSessionCommand,
    {
      sessionId: args.sessionId,
      mode: "foreground",
      command: args.command,
      runtime: args.runtime,
      cwd: args.cwd,
      ...(envPayload.value.envNames.length > 0
        ? { envNames: envPayload.value.envNames }
        : {}),
      ...(envPayload.value.secretNames.length > 0
        ? { secretNames: envPayload.value.secretNames }
        : {}),
    },
  );

  const providerId = session.selectedProvider;
  const execStart = Date.now();
  let handle: SessionSandboxHandle | null = null;

  try {
    if (!session.sandboxRef) {
      throw new ProviderAdapterError(
        providerId,
        "infra",
        "Session sandbox reference is missing",
        500,
      );
    }
    const adapter = getNodeProviderAdapter(providerId);
    if (typeof adapter.connectSessionSandbox !== "function") {
      throw new ProviderAdapterError(
        providerId,
        "setup",
        `Provider "${providerId}" does not support connectSessionSandbox`,
        501,
      );
    }
    handle = await adapter.connectSessionSandbox(session.sandboxRef, creds);

    // Recover Session secret values from the guest env files so reconnects
    // keep redacting streams without persisting values anywhere (ADR-0012).
    const recoveredSessionSecrets =
      (session.secretNames?.length ?? 0) > 0
        ? await recoverSessionSecrets(handle)
        : [];
    attemptSecrets = [
      ...collectSecrets(creds),
      ...recoveredSessionSecrets,
      ...perCommandSecretValues,
    ];

    const wrappedCommand = wrapCommandWithEnv(args.command, {
      loadSessionEnv: Boolean(
        session.envNames?.length || session.secretNames?.length,
      ),
      env: envPayload.value.env,
      secrets: envPayload.value.secrets,
    });
    const result = await handle.exec(wrappedCommand, {
      timeoutSeconds: boundedTimeout,
      cwd: args.cwd,
    });

    // A single pass over each completed stream: no emit cut means no secret can be
    // split by a chunk boundary, and plain ANSI colours survive when none is found.
    const stdout = redactStreamText(result.stdout, {
      extraSecrets: attemptSecrets,
    });
    const stderr = redactStreamText(result.stderr, {
      extraSecrets: attemptSecrets,
    });
    const status = result.exitCode === 0 ? "succeeded" : "failed";
    const failureClass = result.exitCode === 0 ? null : "command";
    const errorMessage =
      result.exitCode === 0
        ? null
        : `Process exited with code ${result.exitCode}`;

    await ctx.runMutation(internal.sessions.internalCompleteForegroundCommand, {
      sessionId: args.sessionId,
      commandId: started.commandId,
      status,
      exitCode: result.exitCode,
      failureClass,
      errorMessage,
      stdout,
      stderr,
    });

    return {
      commandId: started.commandId,
      commandNumber: started.commandNumber,
      status,
      exitCode: result.exitCode,
      stdout,
      stderr,
      durationMs: result.durationMs,
      failureClass,
      errorMessage,
    };
  } catch (error) {
    if (error instanceof ConvexError) throw error;
    const failureClass =
      error instanceof ProviderAdapterError ? error.failureClass : "infra";
    const message = redact(
      error instanceof Error ? error.message : "Session command failed",
    );
    const isTimeout =
      (error instanceof ProviderAdapterError && error.status === 408) ||
      /timed?\s*out/i.test(message);
    const finalStatus = isTimeout ? "timed_out" : "failed";

    await reportBackendError({
      error: scrubErrorForReport(error, attemptSecrets),
      message,
      level: failureClass === "infra" ? "error" : "warning",
      tags: {
        component: "sessionExec",
        providerId,
        failureClass,
        byok: String(Boolean(creds?.byokOnly)),
      },
      extra: {
        sessionId: String(args.sessionId),
        commandId: String(started.commandId),
      },
      credentials: creds,
    });

    await ctx.runMutation(internal.sessions.internalCompleteForegroundCommand, {
      sessionId: args.sessionId,
      commandId: started.commandId,
      status: finalStatus,
      exitCode: null,
      failureClass,
      errorMessage: message,
      stdout: "",
      stderr: message,
    });

    return {
      commandId: started.commandId,
      commandNumber: started.commandNumber,
      status: finalStatus,
      exitCode: null,
      stdout: "",
      stderr: message,
      durationMs: Math.max(1, Date.now() - execStart),
      failureClass,
      errorMessage: message,
    };
  } finally {
    await handle?.dispose?.().catch(() => {});
  }
}

export const execInSession = internalAction({
  args: {
    sessionId: v.id("sessions"),
    command: v.string(),
    runtime: runtimeValidator,
    cwd: v.optional(v.string()),
    timeoutSeconds: v.optional(v.number()),
    credentials: v.optional(providerCredentialsArgValidator),
    env: v.optional(envRecordArgValidator),
    secrets: v.optional(envRecordArgValidator),
  },
  returns: v.object({
    commandId: v.id("sessionCommands"),
    commandNumber: v.number(),
    status: sessionCommandStatusValidator,
    exitCode: v.union(v.number(), v.null()),
    stdout: v.string(),
    stderr: v.string(),
    durationMs: v.number(),
    failureClass: v.union(failureClassValidator, v.null()),
    errorMessage: v.union(v.string(), v.null()),
  }),
  handler: async (ctx, args): Promise<SessionExecActionResult> => {
    return await executeExecInSession(ctx, {
      sessionId: args.sessionId,
      command: args.command,
      runtime: args.runtime,
      cwd: args.cwd,
      timeoutSeconds: args.timeoutSeconds,
      credentials: toProviderCredentials(args.credentials),
      env: args.env,
      secrets: args.secrets,
    });
  },
});

async function executeStartDetachedCommand(
  ctx: ActionCtx,
  args: {
    sessionId: Id<"sessions">;
    apiKeyId?: Id<"apiKeys">;
    idempotencyKey?: string;
    command: string;
    runtime: "bash" | "python" | "node";
    cwd?: string;
    credentials?: ProviderCredentials;
    skipBackgroundPoller?: boolean;
    env?: EnvRecord;
    secrets?: EnvRecord;
    envHash?: string;
  },
): Promise<StartDetachedResult> {
  const creds = toProviderCredentials(args.credentials);
  // Defense in depth: HTTP validates before planning, and a direct internal
  // call with an invalid or mismatched payload must fail before any command
  // row exists. Names always come from the validated payload (ADR-0012).
  const envPayload = parseSessionEnvPayload(args.env, args.secrets);
  if (!envPayload.ok) {
    throw new ConvexError({ code: "bad_request", message: envPayload.message });
  }
  const perCommandSecretValues = envSecretValues(envPayload.value.secrets);
  const redact = (value: string) =>
    redactByokSecrets(
      redactStreamText(value, { extraSecrets: perCommandSecretValues }),
      creds,
    );

  const session = await ctx.runQuery(internal.sessions.internalGetSession, {
    sessionId: args.sessionId,
  });
  if (!session) {
    throw new ConvexError({ code: "not_found", message: "Session not found" });
  }
  if (session.status !== "ready" || !session.selectedProvider) {
    throw new ConvexError({
      code: "conflict",
      message: `Session is "${session.status}", must be "ready" before starting commands`,
    });
  }

  const started = await ctx.runMutation(
    internal.sessions.internalStartSessionCommand,
    {
      sessionId: args.sessionId,
      apiKeyId: args.apiKeyId,
      idempotencyKey: args.idempotencyKey,
      mode: "detached",
      command: args.command,
      runtime: args.runtime,
      cwd: args.cwd,
      ...(envPayload.value.envNames.length > 0
        ? { envNames: envPayload.value.envNames }
        : {}),
      ...(envPayload.value.secretNames.length > 0
        ? { secretNames: envPayload.value.secretNames }
        : {}),
      ...(args.envHash ? { envHash: args.envHash } : {}),
    },
  );

  if (started.deduplicated) {
    return {
      commandId: started.commandId,
      commandNumber: started.commandNumber,
      status: started.status,
      deduplicated: true,
    };
  }

  const providerId = session.selectedProvider;
  let handle: SessionSandboxHandle | null = null;
  // Set before the guest write so a partial write (chmod step failing after
  // the file landed) is also cleaned up on error.
  let wroteCommandSecrets = false;

  try {
    if (!session.sandboxRef) {
      throw new ProviderAdapterError(
        providerId,
        "infra",
        "Session sandbox reference is missing",
        500,
      );
    }
    const adapter = getNodeProviderAdapter(providerId);
    if (typeof adapter.connectSessionSandbox !== "function") {
      throw new ProviderAdapterError(
        providerId,
        "setup",
        `Provider "${providerId}" does not support detached commands`,
        501,
      );
    }
    handle = await adapter.connectSessionSandbox(session.sandboxRef, creds);
    // Per-command secrets land in the guest before the command starts so later
    // poll ticks can recover them in memory for redaction (ADR-0012).
    wroteCommandSecrets = envPayload.value.secretNames.length > 0;
    await writeDetachedCommandSecretsToSandbox(
      handle,
      String(started.commandId),
      envPayload.value.secrets ?? {},
    );
    const wrappedCommand = wrapCommandWithEnv(args.command, {
      loadSessionEnv: Boolean(
        session.envNames?.length || session.secretNames?.length,
      ),
      env: envPayload.value.env,
      secrets: envPayload.value.secrets,
    });
    const launch = await handle.startDetached(wrappedCommand, {
      cwd: args.cwd,
      cmdId: String(started.commandId),
    });
    const remoteCommandRef = launch.remoteCommandRef;

    try {
      await ctx.runMutation(internal.sessions.internalMarkCommandRunning, {
        commandId: started.commandId,
        remoteCommandRef,
      });

      if (!session.isByok && !args.skipBackgroundPoller) {
        await ctx.scheduler.runAfter(
          POLL_ACTIVE_INTERVAL_MS,
          internal.sessionRunner.pollSessionCommand,
          {
            sessionId: args.sessionId,
            commandId: started.commandId,
          },
        );
      }
    } catch (adoptionError) {
      await handle.killDetached(remoteCommandRef).catch(() => {});
      if (wroteCommandSecrets) {
        await cleanupDetachedCommandSecrets(handle, String(started.commandId));
      }
      throw adoptionError;
    }

    return {
      commandId: started.commandId,
      commandNumber: started.commandNumber,
      status: "running",
      deduplicated: false,
    };
  } catch (error) {
    // The per-command secrets file must not outlive a failed launch: remove
    // it before rethrowing or marking the command row failed (ADR-0012).
    if (wroteCommandSecrets && handle) {
      await cleanupDetachedCommandSecrets(handle, String(started.commandId));
    }
    if (error instanceof ConvexError) throw error;
    const failureClass =
      error instanceof ProviderAdapterError ? error.failureClass : "infra";
    const message = redact(
      error instanceof Error
        ? error.message
        : "Failed to start detached session command",
    );

    await ctx.runMutation(internal.sessions.internalCompleteForegroundCommand, {
      sessionId: args.sessionId,
      commandId: started.commandId,
      status: "failed",
      exitCode: null,
      failureClass,
      errorMessage: message,
      stdout: "",
      stderr: message,
    });

    throw new ConvexError({
      code:
        failureClass === "setup" ? "provider_setup_error" : "internal_error",
      message,
    });
  } finally {
    await handle?.dispose?.().catch(() => {});
  }
}

export const startDetachedCommand = internalAction({
  args: {
    sessionId: v.id("sessions"),
    apiKeyId: v.optional(v.id("apiKeys")),
    idempotencyKey: v.optional(v.string()),
    command: v.string(),
    runtime: runtimeValidator,
    cwd: v.optional(v.string()),
    credentials: v.optional(providerCredentialsArgValidator),
    skipBackgroundPoller: v.optional(v.boolean()),
    env: v.optional(envRecordArgValidator),
    secrets: v.optional(envRecordArgValidator),
    envHash: v.optional(v.string()),
  },
  returns: v.object({
    commandId: v.id("sessionCommands"),
    commandNumber: v.number(),
    status: sessionCommandStatusValidator,
    deduplicated: v.boolean(),
  }),
  handler: async (ctx, args): Promise<StartDetachedResult> => {
    return await executeStartDetachedCommand(ctx, {
      sessionId: args.sessionId,
      apiKeyId: args.apiKeyId,
      idempotencyKey: args.idempotencyKey,
      command: args.command,
      runtime: args.runtime,
      cwd: args.cwd,
      credentials: toProviderCredentials(args.credentials),
      skipBackgroundPoller: args.skipBackgroundPoller,
      env: args.env,
      secrets: args.secrets,
      envHash: args.envHash,
    });
  },
});

export const pollSessionCommand = internalAction({
  args: {
    sessionId: v.id("sessions"),
    commandId: v.id("sessionCommands"),
    credentials: v.optional(providerCredentialsArgValidator),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const creds = toProviderCredentials(args.credentials);
    const redact = (value: string) => redactByokSecrets(value, creds);

    const state = await ctx.runQuery(
      internal.sessions.internalGetSessionCommandState,
      {
        sessionId: args.sessionId,
        commandId: args.commandId,
      },
    );
    if (!state) return null;

    const { session, command } = state;
    if (
      session.status !== "ready" ||
      !session.selectedProvider ||
      command.status === "succeeded" ||
      command.status === "failed" ||
      command.status === "killed" ||
      command.status === "timed_out" ||
      command.status === "lost"
    ) {
      return null;
    }

    const providerId = session.selectedProvider;
    const isScheduledTick = !args.credentials;

    // Security invariant: never allow scheduled background ticks for BYOK sessions.
    if (session.isByok && isScheduledTick) {
      return null;
    }

    const commandHasSecrets = (command.secretNames?.length ?? 0) > 0;
    const sessionHasSecrets = (session.secretNames?.length ?? 0) > 0;

    let handle: SessionSandboxHandle | null = null;
    let recoveredSecrets: string[] = [];
    // Best-effort removal of this command's guest secrets file once it can no
    // longer be polled: terminal exit, lost, or kill (ADR-0012).
    const cleanupCommandSecrets = async () => {
      if (handle && commandHasSecrets) {
        await cleanupDetachedCommandSecrets(handle, String(args.commandId));
      }
    };

    try {
      if (!session.sandboxRef || !command.remoteCommandRef) {
        // A startDetached failure can leave this command's guest secrets file
        // behind with no remote ref ever recorded: connect best-effort and
        // remove it before marking the command lost (ADR-0012).
        if (
          session.sandboxRef &&
          !command.remoteCommandRef &&
          commandHasSecrets
        ) {
          try {
            const adapter = getNodeProviderAdapter(providerId);
            if (typeof adapter.connectSessionSandbox === "function") {
              handle = await adapter.connectSessionSandbox(
                session.sandboxRef,
                creds,
              );
              await cleanupCommandSecrets();
            }
          } catch {
            // Best-effort cleanup only; the handle is disposed in finally.
          }
        }
        await ctx.runMutation(internal.sessions.internalApplyCommandPoll, {
          sessionId: args.sessionId,
          commandId: args.commandId,
          stdoutOffset: command.stdoutOffset,
          stderrOffset: command.stderrOffset,
          pollFailures: command.pollFailures,
          pollIntervalMs: command.pollIntervalMs,
          nextStatus: "lost",
          failureClass: "infra",
          errorMessage: "Detached command lost: sandbox or remote ref missing",
        });
        return null;
      }

      const adapter = getNodeProviderAdapter(providerId);
      if (typeof adapter.connectSessionSandbox !== "function") {
        return null;
      }
      handle = await adapter.connectSessionSandbox(session.sandboxRef, creds);

      if (command.cancelRequestedAt !== null) {
        await handle.killDetached(command.remoteCommandRef).catch(() => {});
        await cleanupCommandSecrets();
        await ctx.runMutation(internal.sessions.internalMarkCommandKilled, {
          sessionId: args.sessionId,
          commandId: args.commandId,
        });
        return null;
      }

      // Recover Session and per-command secret values from the guest files
      // into memory only, so this tick's slices redact without persistence.
      if (sessionHasSecrets || commandHasSecrets) {
        recoveredSecrets = await recoverSessionSecrets(handle, {
          commandId: String(args.commandId),
          readCommandSecrets: commandHasSecrets,
        });
      }
      const pollSecrets = [...collectSecrets(creds), ...recoveredSecrets];

      const polled = await handle.pollDetached(command.remoteCommandRef, {
        stdoutOffset: command.stdoutOffset,
        stderrOffset: command.stderrOffset,
        maxBytes: MAX_DETACHED_POLL_SLICE_BYTES,
      });

      // Each scheduled poll action invocation redacts only its own batch: a Convex
      // action is stateless across scheduled invocations, so a secret split between
      // two poll batches is not tracked here. Per batch, the single-pass redactor
      // still catches ANSI-interleaved and token-shaped secrets.
      const stdoutChunk = redactStreamText(polled.stdoutChunk, {
        extraSecrets: pollSecrets,
      });
      const stderrChunk = redactStreamText(polled.stderrChunk, {
        extraSecrets: pollSecrets,
      });
      const hadOutput =
        stdoutChunk.length > 0 ||
        stderrChunk.length > 0 ||
        polled.nextStdoutOffset > command.stdoutOffset ||
        polled.nextStderrOffset > command.stderrOffset;

      const nextIntervalMs = nextAdaptivePollIntervalMs(
        command.pollIntervalMs,
        hadOutput,
      );

      let nextStatus: "succeeded" | "failed" | "lost" | undefined;
      let failureClass: "command" | "infra" | null | undefined;
      let errorMessage: string | null | undefined;
      let exitCode: number | null | undefined;

      if (polled.status === "exited") {
        const code = polled.exitCode ?? 0;
        exitCode = code;
        nextStatus = code === 0 ? "succeeded" : "failed";
        failureClass = code === 0 ? null : "command";
        errorMessage = code === 0 ? null : `Process exited with code ${code}`;
      } else if (polled.status === "lost") {
        nextStatus = "lost";
        failureClass = "infra";
        errorMessage =
          "Detached command process could not be located on sandbox";
      }

      const applyRes = await ctx.runMutation(
        internal.sessions.internalApplyCommandPoll,
        {
          sessionId: args.sessionId,
          commandId: args.commandId,
          stdoutOffset: polled.nextStdoutOffset,
          stderrOffset: polled.nextStderrOffset,
          stdoutChunk,
          stderrChunk,
          pollFailures: 0,
          pollIntervalMs: nextIntervalMs,
          ...(nextStatus !== undefined ? { nextStatus } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(failureClass !== undefined ? { failureClass } : {}),
          ...(errorMessage !== undefined ? { errorMessage } : {}),
        },
      );

      if (nextStatus !== undefined) {
        await cleanupCommandSecrets();
      }

      if (applyRes.shouldContinue && isScheduledTick && !session.isByok) {
        await ctx.scheduler.runAfter(
          nextIntervalMs,
          internal.sessionRunner.pollSessionCommand,
          {
            sessionId: args.sessionId,
            commandId: args.commandId,
          },
        );
      }
      return null;
    } catch (error) {
      const nextFailures = command.pollFailures + 1;
      const msg = redact(
        redactStreamText(
          error instanceof Error ? error.message : "Detached poll failed",
          { extraSecrets: [...collectSecrets(creds), ...recoveredSecrets] },
        ),
      );
      const exhausted = nextFailures >= MAX_CONSECUTIVE_POLL_FAILURES;
      const backoffMs = Math.min(
        POLL_BACKOFF_MAX_MS,
        POLL_ACTIVE_INTERVAL_MS * nextFailures,
      );

      const applyRes = await ctx.runMutation(
        internal.sessions.internalApplyCommandPoll,
        {
          sessionId: args.sessionId,
          commandId: args.commandId,
          stdoutOffset: command.stdoutOffset,
          stderrOffset: command.stderrOffset,
          pollFailures: nextFailures,
          pollIntervalMs: backoffMs,
          ...(exhausted
            ? {
                nextStatus: "lost" as const,
                failureClass: "infra" as const,
                errorMessage: `Detached poller lost contact after ${nextFailures} errors: ${msg}`,
              }
            : {}),
        },
      );

      if (exhausted) {
        await cleanupCommandSecrets();
      }

      if (
        !exhausted &&
        applyRes.shouldContinue &&
        isScheduledTick &&
        !session.isByok
      ) {
        await ctx.scheduler.runAfter(
          backoffMs,
          internal.sessionRunner.pollSessionCommand,
          {
            sessionId: args.sessionId,
            commandId: args.commandId,
          },
        );
      }
      return null;
    } finally {
      await handle?.dispose?.().catch(() => {});
    }
  },
});

export const killSessionCommand = internalAction({
  args: {
    sessionId: v.id("sessions"),
    commandId: v.id("sessionCommands"),
    credentials: v.optional(providerCredentialsArgValidator),
  },
  returns: v.object({
    status: sessionCommandStatusValidator,
    alreadyTerminal: v.boolean(),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{
    status:
      | "queued"
      | "running"
      | "succeeded"
      | "failed"
      | "killed"
      | "timed_out"
      | "lost";
    alreadyTerminal: boolean;
  }> => {
    const creds = toProviderCredentials(args.credentials);
    const session = await ctx.runQuery(internal.sessions.internalGetSession, {
      sessionId: args.sessionId,
    });
    if (!session) {
      throw new ConvexError({
        code: "not_found",
        message: "Session not found",
      });
    }

    const req = await ctx.runMutation(
      internal.sessions.internalRequestKillCommand,
      {
        sessionId: args.sessionId,
        commandId: args.commandId,
        finalizeImmediately: !session.selectedProvider,
      },
    );

    if (req.alreadyTerminal) {
      return { status: req.status, alreadyTerminal: true };
    }

    if (
      session.selectedProvider &&
      session.sandboxRef &&
      req.remoteCommandRef
    ) {
      const adapter = getNodeProviderAdapter(session.selectedProvider);
      if (typeof adapter.connectSessionSandbox === "function") {
        let handle: SessionSandboxHandle | null = null;
        try {
          handle = await adapter.connectSessionSandbox(
            session.sandboxRef,
            creds,
          );
          await handle.killDetached(req.remoteCommandRef);
          // Best-effort removal of the killed command's guest secrets file.
          if (req.hasCommandSecrets) {
            await cleanupDetachedCommandSecrets(handle, String(args.commandId));
          }
        } catch (error) {
          if (error instanceof ConvexError) throw error;
          const classified =
            error instanceof ProviderAdapterError
              ? error
              : new ProviderAdapterError(
                  session.selectedProvider,
                  "infra",
                  error instanceof Error
                    ? error.message
                    : "Failed to kill detached session command",
                );
          throw new ConvexError({
            code:
              classified.failureClass === "setup"
                ? "provider_setup_error"
                : "internal_error",
            message: redactByokSecrets(classified.message, creds),
          });
        } finally {
          await handle?.dispose?.().catch(() => {});
        }
      }
      const killed = await ctx.runMutation(
        internal.sessions.internalMarkCommandKilled,
        {
          sessionId: args.sessionId,
          commandId: args.commandId,
        },
      );
      return { status: killed.status, alreadyTerminal: false };
    }

    return { status: "killed" as const, alreadyTerminal: false };
  },
});

export const renewSessionTtlAction = internalAction({
  args: {
    sessionId: v.id("sessions"),
    ttlSeconds: v.number(),
    credentials: v.optional(providerCredentialsArgValidator),
  },
  returns: v.object({
    sessionId: v.id("sessions"),
    ttlSeconds: v.number(),
    ttlDeadlineAt: v.number(),
    providerRenewed: v.boolean(),
    note: v.optional(v.string()),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{
    sessionId: Id<"sessions">;
    ttlSeconds: number;
    ttlDeadlineAt: number;
    providerRenewed: boolean;
    note?: string;
  }> => {
    const creds = toProviderCredentials(args.credentials);
    const renewal = await ctx.runQuery(
      internal.sessions.internalCheckSessionTtlRenewal,
      { sessionId: args.sessionId, ttlSeconds: args.ttlSeconds },
    );
    let providerRenewed = false;
    let note: string | undefined;

    if (renewal.sandboxRef) {
      const adapter = getNodeProviderAdapter(renewal.providerId);
      if (typeof adapter.connectSessionSandbox === "function") {
        let handle: SessionSandboxHandle | null = null;
        try {
          handle = await adapter.connectSessionSandbox(
            renewal.sandboxRef,
            creds,
          );
          const renewed = await handle.renewTtl(
            renewal.ttlSeconds,
            renewal.createdAt,
          );
          providerRenewed = renewed.providerRenewed;
          note = renewed.note;
        } catch (error) {
          if (error instanceof ConvexError) throw error;
          const classified =
            error instanceof ProviderAdapterError
              ? error
              : new ProviderAdapterError(
                  renewal.providerId,
                  "infra",
                  error instanceof Error
                    ? error.message
                    : "Failed to renew TTL",
                );
          throw new ConvexError({
            code:
              classified.failureClass === "setup"
                ? "provider_setup_error"
                : "internal_error",
            message: redactByokSecrets(classified.message, creds),
          });
        } finally {
          await handle?.dispose?.().catch(() => {});
        }
      }
    }

    const updated = await ctx.runMutation(
      internal.sessions.internalRenewSessionTtl,
      {
        sessionId: args.sessionId,
        ttlSeconds: renewal.ttlSeconds,
      },
    );

    return {
      sessionId: args.sessionId,
      ttlSeconds: updated.ttlSeconds,
      ttlDeadlineAt: updated.ttlDeadlineAt,
      providerRenewed,
      ...(note ? { note } : {}),
    };
  },
});

async function performRemoteTeardownAndSettle(
  ctx: ActionCtx,
  args: {
    sessionId: Id<"sessions">;
    providerId: ProviderId;
    sandboxRef: string;
    createdAt: number;
    size?: SandboxSize;
    finalStatus: "closed" | "killed";
    creds?: ProviderCredentials;
    isByok?: boolean;
  },
): Promise<{
  costUsd: number;
  settledCostUsd: number | null;
  costSettled: boolean;
}> {
  const adapter = getNodeProviderAdapter(args.providerId);
  let teardownFailed = false;
  try {
    await adapter.killByRef(args.sandboxRef, args.creds);
  } catch (error) {
    teardownFailed = true;
    await reportBackendError({
      error,
      message: redactByokSecrets(
        error instanceof Error ? error.message : "Session sandbox kill failed",
        args.creds,
      ),
      level: "warning",
      tags: {
        component: "sessionTeardown",
        providerId: args.providerId,
      },
      extra: {
        sessionId: String(args.sessionId),
        sandboxRef: args.sandboxRef,
      },
      credentials: args.creds,
    });
    if (!args.creds?.byokOnly) {
      await ctx.runMutation(internal.sessions.internalEnqueueKillRetry, {
        providerId: args.providerId,
        sandboxRef: args.sandboxRef,
      });
    }
  }

  const descriptor =
    PROVIDER_CATALOG.find((item) => item.id === args.providerId) ??
    adapter.descriptor;
  const elapsedMs = Math.max(1_000, Date.now() - args.createdAt);
  const sizeEntry = resolveProviderSizeEntry(
    { providerId: args.providerId },
    args.size,
  );
  const estimatedCost = estimateRunCostUsd(
    descriptor,
    elapsedMs,
    sizeEntry ?? undefined,
  );

  let settledCostUsd: number | null = null;
  let costSettled = false;
  let finalCostUsd = estimatedCost;

  if (typeof adapter.getUsageByRef === "function") {
    try {
      const usage = await adapter.getUsageByRef(args.sandboxRef, args.creds);
      if (usage && usage.costUsd !== null) {
        settledCostUsd = usage.costUsd;
        costSettled = usage.exact;
        finalCostUsd = usage.costUsd;
      }
    } catch {
      // Usage endpoints can lag or require org admin rights; keep duration estimate.
    }
  }

  await ctx.runMutation(internal.sessions.internalFinalizeSession, {
    sessionId: args.sessionId,
    status: args.finalStatus,
    costUsd: finalCostUsd,
    settledCostUsd,
    costSettled,
    ...(teardownFailed && args.finalStatus === "closed"
      ? {
          errorMessage:
            "Remote teardown scheduled for retry via action retrier",
        }
      : {}),
  });

  // BYOK keys are request-scoped: never re-read usage for BYOK Sessions from the
  // scheduler, which only has the shared env credentials.
  if (
    !costSettled &&
    !args.isByok &&
    !args.creds &&
    typeof adapter.getUsageByRef === "function"
  ) {
    await ctx.scheduler.runAfter(
      COST_RESETTLE_DELAYS_MS[0],
      internal.sessionRunner.resettleSessionCost,
      { sessionId: args.sessionId, attempt: 1 },
    );
  }

  return {
    costUsd: finalCostUsd,
    settledCostUsd,
    costSettled,
  };
}

export const closeOrKillSessionAction = internalAction({
  args: {
    sessionId: v.id("sessions"),
    mode: v.union(v.literal("close"), v.literal("kill")),
    credentials: v.optional(providerCredentialsArgValidator),
  },
  returns: v.object({
    sessionId: v.id("sessions"),
    status: sessionStatusValidator,
    alreadyTerminal: v.boolean(),
    costUsd: v.number(),
    settledCostUsd: v.union(v.number(), v.null()),
    costSettled: v.boolean(),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{
    sessionId: Id<"sessions">;
    status: SessionDoc["status"];
    alreadyTerminal: boolean;
    costUsd: number;
    settledCostUsd: number | null;
    costSettled: boolean;
  }> => {
    const creds = toProviderCredentials(args.credentials);
    const began = await ctx.runMutation(
      internal.sessions.internalBeginCloseSession,
      {
        sessionId: args.sessionId,
        mode: args.mode,
      },
    );

    if (began.alreadyTerminal) {
      return {
        sessionId: args.sessionId,
        status: began.status,
        alreadyTerminal: true,
        costUsd: began.costUsd,
        settledCostUsd: began.settledCostUsd,
        costSettled: began.costSettled,
      };
    }

    const finalStatus =
      args.mode === "kill" ? ("killed" as const) : ("closed" as const);
    if (!began.selectedProvider || !began.sandboxRef) {
      await ctx.runMutation(internal.sessions.internalFinalizeSession, {
        sessionId: args.sessionId,
        status: finalStatus,
        costUsd: 0,
        settledCostUsd: null,
        costSettled: false,
      });
      return {
        sessionId: args.sessionId,
        status: finalStatus,
        alreadyTerminal: false,
        costUsd: 0,
        settledCostUsd: null,
        costSettled: false,
      };
    }

    const settled = await performRemoteTeardownAndSettle(ctx, {
      sessionId: args.sessionId,
      providerId: began.selectedProvider,
      sandboxRef: began.sandboxRef,
      createdAt: began.createdAt,
      size: began.size,
      finalStatus,
      creds,
      isByok: began.isByok,
    });

    return {
      sessionId: args.sessionId,
      status: finalStatus,
      alreadyTerminal: false,
      ...settled,
    };
  },
});

export const teardownAndSettleSession = internalAction({
  args: {
    sessionId: v.id("sessions"),
    providerId: providerIdValidator,
    sandboxRef: v.string(),
    createdAt: v.number(),
    size: v.optional(sandboxSizeValidator),
    finalStatus: v.union(v.literal("closed"), v.literal("killed")),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    await performRemoteTeardownAndSettle(ctx, args);
    return null;
  },
});

/**
 * Re-reads a closed Session's Provider usage with the shared env credentials
 * and settles the exact cost once the Provider reports it. Reschedules itself
 * with backoff up to COST_RESETTLE_DELAYS_MS.length attempts, then stops.
 * Never throws: usage endpoints can lag or fail transiently.
 */
export const resettleSessionCost = internalAction({
  args: {
    sessionId: v.id("sessions"),
    attempt: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    try {
      const session = await ctx.runQuery(internal.sessions.internalGetSession, {
        sessionId: args.sessionId,
      });
      if (
        !session ||
        session.isByok ||
        session.costSettled ||
        (session.status !== "closed" && session.status !== "killed") ||
        !session.selectedProvider ||
        !session.sandboxRef
      ) {
        return null;
      }
      const adapter = getNodeProviderAdapter(session.selectedProvider);
      if (typeof adapter.getUsageByRef !== "function") return null;

      let exactCostUsd: number | null = null;
      try {
        const usage = await adapter.getUsageByRef(session.sandboxRef);
        if (
          usage?.exact &&
          typeof usage.costUsd === "number" &&
          Number.isFinite(usage.costUsd)
        ) {
          exactCostUsd = usage.costUsd;
        }
      } catch {
        // Usage still lagging or temporarily unavailable; retry below.
      }

      if (exactCostUsd !== null) {
        await ctx.runMutation(
          internal.sessions.internalApplyDelayedCostSettlement,
          { sessionId: args.sessionId, costUsd: exactCostUsd },
        );
        return null;
      }

      if (args.attempt < COST_RESETTLE_DELAYS_MS.length) {
        await ctx.scheduler.runAfter(
          COST_RESETTLE_DELAYS_MS[args.attempt],
          internal.sessionRunner.resettleSessionCost,
          { sessionId: args.sessionId, attempt: args.attempt + 1 },
        );
      }
    } catch {
      // Best effort: the Session keeps its close-time estimate.
    }
    return null;
  },
});

export const uploadSessionBlob = internalAction({
  args: {
    sessionId: v.id("sessions"),
    kind: v.union(v.literal("file"), v.literal("archive")),
    targetPath: v.string(),
    storageId: v.id("_storage"),
    credentials: v.optional(providerCredentialsArgValidator),
  },
  returns: v.object({
    byteLength: v.number(),
    filesCount: v.optional(v.number()),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{ byteLength: number; filesCount?: number }> => {
    const creds = toProviderCredentials(args.credentials);
    const session = await ctx.runQuery(internal.sessions.internalGetSession, {
      sessionId: args.sessionId,
    });
    if (!session) {
      throw new ConvexError({
        code: "not_found",
        message: "Session not found",
      });
    }
    if (session.status !== "ready" || !session.selectedProvider) {
      throw new ConvexError({
        code: "conflict",
        message: `Session is "${session.status}", must be "ready" before uploading`,
      });
    }

    const blob = await ctx.storage.get(args.storageId);
    if (!blob) {
      throw new ConvexError({
        code: "bad_request",
        message: "Staged upload blob is missing",
      });
    }

    const rawBytes = new Uint8Array(await blob.arrayBuffer());
    if (rawBytes.byteLength > MAX_SESSION_TRANSFER_BYTES) {
      throw new ConvexError({
        code: "payload_too_large",
        message: `Payload exceeds maximum ${MAX_SESSION_TRANSFER_BYTES} bytes limit`,
      });
    }

    let safeTarget: string;
    try {
      safeTarget = assertSafeSandboxPath(args.targetPath);
      if (args.kind === "file" && safeTarget === "/") {
        throw new Error("Target file path cannot be root directory '/'");
      }
    } catch (pathError) {
      throw new ConvexError({
        code: "bad_request",
        message:
          pathError instanceof Error
            ? pathError.message
            : "Invalid target path",
      });
    }
    const providerId = session.selectedProvider;

    if (!session.sandboxRef) {
      throw new ConvexError({
        code: "internal_error",
        message: "Session sandbox reference is missing",
      });
    }

    const adapter = getNodeProviderAdapter(providerId);
    if (typeof adapter.connectSessionSandbox !== "function") {
      throw new ConvexError({
        code: "provider_setup_error",
        message: `Provider "${providerId}" does not support file operations`,
      });
    }

    let handle: SessionSandboxHandle | null = null;
    try {
      handle = await adapter.connectSessionSandbox(session.sandboxRef, creds);
      if (args.kind === "file") {
        await handle.writeFile(safeTarget, rawBytes);
      } else {
        await handle.uploadArchive(safeTarget, rawBytes);
      }
      return { byteLength: rawBytes.byteLength };
    } catch (error) {
      if (error instanceof ConvexError) throw error;
      const classified =
        error instanceof ProviderAdapterError
          ? error
          : new ProviderAdapterError(
              providerId,
              "infra",
              error instanceof Error ? error.message : "Upload failed",
            );
      throw new ConvexError({
        code:
          classified.status === 413
            ? "payload_too_large"
            : classified.failureClass === "setup"
              ? "bad_request"
              : "internal_error",
        message: redactByokSecrets(classified.message, creds),
      });
    } finally {
      await handle?.dispose?.().catch(() => {});
    }
  },
});

export const downloadSessionBlob = internalAction({
  args: {
    sessionId: v.id("sessions"),
    kind: v.union(v.literal("file"), v.literal("archive")),
    targetPath: v.string(),
    credentials: v.optional(providerCredentialsArgValidator),
  },
  returns: v.object({
    storageId: v.id("_storage"),
    byteLength: v.number(),
    contentType: v.string(),
  }),
  handler: async (
    ctx,
    args,
  ): Promise<{
    storageId: Id<"_storage">;
    byteLength: number;
    contentType: string;
  }> => {
    const creds = toProviderCredentials(args.credentials);
    const session = await ctx.runQuery(internal.sessions.internalGetSession, {
      sessionId: args.sessionId,
    });
    if (!session) {
      throw new ConvexError({
        code: "not_found",
        message: "Session not found",
      });
    }
    if (session.status !== "ready" || !session.selectedProvider) {
      throw new ConvexError({
        code: "conflict",
        message: `Session is "${session.status}", must be "ready" before downloading`,
      });
    }

    let safeTarget: string;
    try {
      safeTarget = assertSafeSandboxPath(args.targetPath);
      if (args.kind === "file" && safeTarget === "/") {
        throw new Error("Target file path cannot be root directory '/'");
      }
    } catch (pathError) {
      throw new ConvexError({
        code: "bad_request",
        message:
          pathError instanceof Error
            ? pathError.message
            : "Invalid target path",
      });
    }
    const providerId = session.selectedProvider;

    if (!session.sandboxRef) {
      throw new ConvexError({
        code: "internal_error",
        message: "Session sandbox reference is missing",
      });
    }

    const adapter = getNodeProviderAdapter(providerId);
    if (typeof adapter.connectSessionSandbox !== "function") {
      throw new ConvexError({
        code: "provider_setup_error",
        message: `Provider "${providerId}" does not support file operations`,
      });
    }

    let outBytes: Uint8Array;
    let handle: SessionSandboxHandle | null = null;
    try {
      handle = await adapter.connectSessionSandbox(session.sandboxRef, creds);
      outBytes =
        args.kind === "file"
          ? await handle.readFile(safeTarget, MAX_SESSION_TRANSFER_BYTES)
          : await handle.downloadArchive(
              safeTarget,
              MAX_SESSION_TRANSFER_BYTES,
            );
    } catch (error) {
      if (error instanceof ConvexError) throw error;
      const classified =
        error instanceof ProviderAdapterError
          ? error
          : new ProviderAdapterError(
              providerId,
              "infra",
              error instanceof Error ? error.message : "Download failed",
            );
      throw new ConvexError({
        code:
          classified.status === 404
            ? "not_found"
            : classified.status === 413
              ? "payload_too_large"
              : classified.failureClass === "setup"
                ? "bad_request"
                : "internal_error",
        message: redactByokSecrets(classified.message, creds),
      });
    } finally {
      await handle?.dispose?.().catch(() => {});
    }

    if (outBytes.byteLength > MAX_SESSION_TRANSFER_BYTES) {
      throw new ConvexError({
        code: "payload_too_large",
        message: `Downloaded payload exceeds ${MAX_SESSION_TRANSFER_BYTES} bytes limit`,
      });
    }

    const contentType =
      args.kind === "archive" ? "application/gzip" : "application/octet-stream";
    const storageId = await storeRelayBlob(ctx, outBytes, contentType);
    await ctx.runMutation(internal.sessions.internalRegisterStagedRelayBlob, {
      storageId,
    });

    return {
      storageId,
      byteLength: outBytes.byteLength,
      contentType,
    };
  },
});

export const runDemoSessionWorkflow = internalAction({
  args: {
    sessionId: v.id("sessions"),
    candidateProviders: v.array(providerIdValidator),
    ttlSeconds: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args): Promise<null> => {
    const ttlSeconds = clampSessionTtlSeconds(args.ttlSeconds ?? 120);
    const bootRes = await executeBootSession(ctx, {
      sessionId: args.sessionId,
      candidateProviders: args.candidateProviders,
      quickFallbackMs: 4_000,
      ttlSeconds,
      maxTtlSeconds: 14400,
    });
    if (
      bootRes.status !== "ready" ||
      !bootRes.selectedProvider ||
      !bootRes.sandboxRef
    ) {
      return null;
    }

    const demoContent = textEncoder.encode(
      "kubik stateful session demo workspace\ncreated at runtime\n",
    );
    const adapter = getNodeProviderAdapter(bootRes.selectedProvider);
    if (typeof adapter.connectSessionSandbox === "function") {
      let handle: SessionSandboxHandle | null = null;
      try {
        handle = await adapter.connectSessionSandbox(bootRes.sandboxRef);
        await handle.writeFile("/tmp/kubik-demo.txt", demoContent);
      } finally {
        await handle?.dispose?.().catch(() => {});
      }
    }

    await ctx.runMutation(internal.sessions.internalAppendSessionLogs, {
      sessionId: args.sessionId,
      chunks: [
        {
          commandId: null,
          stream: "system",
          text: `Wrote /tmp/kubik-demo.txt (${demoContent.byteLength} bytes) into ${bootRes.selectedProvider} session workspace`,
          ts: Date.now(),
        },
      ],
    });

    await executeExecInSession(ctx, {
      sessionId: args.sessionId,
      command: "cat /tmp/kubik-demo.txt",
      runtime: "bash",
      timeoutSeconds: 30,
    });

    await executeStartDetachedCommand(ctx, {
      sessionId: args.sessionId,
      command: "echo 'streaming background worker' && exit 0",
      runtime: "bash",
    });

    return null;
  },
});
