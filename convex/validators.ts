import { ConvexError, v } from "convex/values";

export const providerIdValidator = v.union(
  v.literal("daytona"),
  v.literal("blaxel"),
  v.literal("instabox"),
  v.literal("boxd"),
  v.literal("luxor"),
  v.literal("modal"),
  v.literal("vercel"),
  v.literal("sprites"),
  v.literal("docker"),
);

export const providerKindValidator = v.union(
  v.literal("real"),
  v.literal("local"),
);

export const providerStatusValidator = v.union(
  v.literal("healthy"),
  v.literal("degraded"),
  v.literal("cooldown"),
  v.literal("unconfigured"),
);

export const billingModelValidator = v.union(
  v.literal("allocated"),
  v.literal("active-cpu"),
);

export const faultModeValidator = v.union(
  v.literal("none"),
  v.literal("forceBootError"),
  v.literal("forceSlowBoot"),
);

export const runSourceValidator = v.union(v.literal("ui"), v.literal("sdk"));

export const runExplanationStatusValidator = v.union(
  v.literal("streaming"),
  v.literal("done"),
  v.literal("failed"),
);

export const runStatusValidator = v.union(
  v.literal("queued"),
  v.literal("booting"),
  v.literal("running"),
  v.literal("succeeded"),
  v.literal("failed"),
  v.literal("killed"),
  v.literal("timed_out"),
);

export const attemptStatusValidator = v.union(
  v.literal("booting"),
  v.literal("running"),
  v.literal("succeeded"),
  v.literal("failed"),
  v.literal("killed"),
  v.literal("timed_out"),
);

export const failureClassValidator = v.union(
  v.literal("command"),
  v.literal("setup"),
  v.literal("infra"),
);

export const logStreamValidator = v.union(
  v.literal("stdout"),
  v.literal("stderr"),
  v.literal("system"),
);

export const leaseStatusValidator = v.union(
  v.literal("active"),
  v.literal("released"),
  v.literal("reaped"),
  v.literal("killed"),
);

export const runtimeValidator = v.union(
  v.literal("bash"),
  v.literal("python"),
  v.literal("node"),
);

export const capabilityValidator = v.union(
  v.literal("ports"),
  v.literal("pause"),
  v.literal("background"),
  v.literal("gpu"),
  v.literal("fault-injection"),
  v.literal("custom-image"),
);

/** Capabilities every routed Provider must offer. */
export const requireValidator = v.array(capabilityValidator);

export const sandboxSizeValidator = v.union(
  v.literal("small"),
  v.literal("medium"),
  v.literal("large"),
  v.literal("xlarge"),
);

export const sandboxResourcesValidator = v.object({
  vcpu: v.number(),
  memoryGb: v.number(),
});

export const routingStrategyValidator = v.union(
  v.literal("fastest"),
  v.literal("cheapest"),
  v.literal("failover_chain"),
);

export const raceStatusValidator = v.union(
  v.literal("running"),
  v.literal("completed"),
  v.literal("failed"),
);

export const resourceVisibilityValidator = v.union(
  v.literal("public"),
  v.literal("private"),
);
export const previewAccessValidator = v.union(
  v.literal("public"),
  v.literal("signed"),
);

export const previewAccessRequestValidator = v.union(
  v.literal("auto"),
  previewAccessValidator,
);

export const previewUrlResultValidator = v.object({
  url: v.string(),
  expiresAt: v.union(v.number(), v.null()),
  access: previewAccessValidator,
  port: v.number(),
});

export const apiKeyScopeValidator = v.union(
  v.literal("runs"),
  v.literal("sessions:demo"),
  v.literal("sessions"),
);

export const leaseOwnerKindValidator = v.union(
  v.literal("attempt"),
  v.literal("session"),
);

export const sessionStatusValidator = v.union(
  v.literal("queued"),
  v.literal("booting"),
  v.literal("ready"),
  v.literal("closing"),
  v.literal("closed"),
  v.literal("failed"),
  v.literal("killed"),
  v.literal("timed_out"),
);

export const sessionCommandModeValidator = v.union(
  v.literal("foreground"),
  v.literal("detached"),
);

export const sessionCommandStatusValidator = v.union(
  v.literal("queued"),
  v.literal("running"),
  v.literal("succeeded"),
  v.literal("failed"),
  v.literal("killed"),
  v.literal("timed_out"),
  v.literal("lost"),
);

export const providerCredentialsArgValidator = v.object({
  daytonaApiKey: v.optional(v.string()),
  blaxelApiKey: v.optional(v.string()),
  blaxelWorkspace: v.optional(v.string()),
  instaboxApiKey: v.optional(v.string()),
  boxdApiKey: v.optional(v.string()),
  boxdRegion: v.optional(v.string()),
  luxorApiKey: v.optional(v.string()),
  modalTokenId: v.optional(v.string()),
  modalTokenSecret: v.optional(v.string()),
  modalEnvironment: v.optional(v.string()),
  vercelToken: v.optional(v.string()),
  vercelTeamId: v.optional(v.string()),
  vercelProjectId: v.optional(v.string()),
  spritesToken: v.optional(v.string()),
  byokOnly: v.optional(v.boolean()),
});

export function validateModalByokPair(credentials: {
  modalTokenId?: string;
  modalTokenSecret?: string;
  modalEnvironment?: string;
}): void {
  const { modalTokenId, modalTokenSecret, modalEnvironment } = credentials;
  if (
    (modalTokenId !== undefined ||
      modalTokenSecret !== undefined ||
      modalEnvironment !== undefined) &&
    (!modalTokenId?.trim() || !modalTokenSecret?.trim())
  ) {
    throw new ConvexError({
      code: "bad_request",
      message:
        "Modal BYOK requires both a non-empty token ID and token secret.",
    });
  }
}

/**
 * Vercel BYOK needs the token, team and project together: the SDK would
 * otherwise fill a partial set from the operator's environment, so a partial
 * set is rejected instead of being completed or passed on.
 */
export function validateVercelByokTriple(credentials: {
  vercelToken?: string;
  vercelTeamId?: string;
  vercelProjectId?: string;
}): void {
  const { vercelToken, vercelTeamId, vercelProjectId } = credentials;
  if (
    (vercelToken !== undefined ||
      vercelTeamId !== undefined ||
      vercelProjectId !== undefined) &&
    (!vercelToken?.trim() || !vercelTeamId?.trim() || !vercelProjectId?.trim())
  ) {
    throw new ConvexError({
      code: "bad_request",
      message:
        "Vercel BYOK requires a non-empty token, team ID and project ID together.",
    });
  }
}

/**
 * In-memory `env`/`secrets` record for Node action arguments ONLY (ADR-0012).
 * Values must NEVER be stored in a table or passed to `ctx.scheduler.runAfter`.
 */
export const envRecordArgValidator = v.record(v.string(), v.string());

export const providerDocValidator = v.object({
  _id: v.id("providers"),
  _creationTime: v.number(),
  providerId: providerIdValidator,
  name: v.string(),
  kind: providerKindValidator,
  status: providerStatusValidator,
  billingModel: billingModelValidator,
  hourlyUsd: v.number(),
  vcpuHourUsd: v.number(),
  gbHourUsd: v.number(),
  defaultVcpu: v.number(),
  defaultMemoryGb: v.number(),
  medianBootMs: v.number(),
  medianExecMs: v.number(),
  activeLeases: v.number(),
  consecutiveInfraFailures: v.number(),
  inCooldown: v.boolean(),
  cooldownUntil: v.union(v.number(), v.null()),
  faultMode: faultModeValidator,
  faultSlowBootMs: v.optional(v.number()),
  capabilities: v.array(capabilityValidator),
});

export const routingPolicyViewValidator = v.object({
  strategy: routingStrategyValidator,
  chain: v.array(providerIdValidator),
  quickFallbackMs: v.number(),
  updatedAt: v.number(),
});

export const candidateDecisionValidator = v.object({
  providerId: providerIdValidator,
  providerName: v.string(),
  estimatedCostUsd: v.number(),
  expectedBootMs: v.number(),
  expectedTotalMs: v.number(),
  resources: sandboxResourcesValidator,
});

export const planKindValidator = v.union(
  v.literal("run"),
  v.literal("race"),
  v.literal("session"),
);

/** Extra facts for one Provider's verdict in a plan. */
export const planWalkDetailsValidator = v.object({
  size: v.optional(sandboxSizeValidator),
  supportedSizes: v.optional(v.array(sandboxSizeValidator)),
  image: v.optional(v.string()),
  missing: v.optional(v.array(capabilityValidator)),
  cooldownUntil: v.optional(v.union(v.number(), v.null())),
  inCooldown: v.optional(v.boolean()),
});

/** Structured facts for a failed plan, matching the 422 error details. */
export const planFailureDetailsValidator = v.object({
  size: v.optional(sandboxSizeValidator),
  image: v.optional(v.string()),
  require: v.optional(v.array(capabilityValidator)),
  providers: v.optional(
    v.union(
      v.array(providerIdValidator),
      v.array(
        v.object({
          id: providerIdValidator,
          sizes: v.array(sandboxSizeValidator),
        }),
      ),
      v.array(
        v.object({
          id: providerIdValidator,
          capabilities: v.array(capabilityValidator),
        }),
      ),
    ),
  ),
  ttlSeconds: v.optional(v.number()),
  maxTtlSeconds: v.optional(v.number()),
});

export const planWalkEntryValidator = v.object({
  providerId: providerIdValidator,
  providerName: v.string(),
  verdict: v.union(v.literal("eligible"), v.literal("skipped")),
  reason: v.optional(
    v.union(
      v.literal("unconfigured"),
      v.literal("budget_exceeded"),
      v.literal("not_pinned"),
      v.literal("not_in_race"),
      v.literal("byok_required"),
      v.literal("size_unsupported"),
      v.literal("image_unsupported"),
      v.literal("capabilities_unsupported"),
      v.literal("cooldown"),
      v.literal("not_in_chain"),
    ),
  ),
  details: v.optional(planWalkDetailsValidator),
});

export const planResultValidator = v.object({
  ok: v.boolean(),
  reason: v.union(
    v.literal("ok"),
    v.literal("no_provider"),
    v.literal("budget_exceeded"),
    v.literal("size_unsupported"),
    v.literal("image_unsupported"),
    v.literal("capabilities_unsupported"),
    v.literal("ttl_unsupported"),
    v.literal("byok_required"),
    v.literal("all_in_cooldown"),
  ),
  message: v.string(),
  kind: planKindValidator,
  strategy: v.union(
    routingStrategyValidator,
    v.literal("pinned"),
    v.literal("race"),
  ),
  placement: v.union(candidateDecisionValidator, v.null()),
  fallbacks: v.array(candidateDecisionValidator),
  estimatedCostUsd: v.number(),
  quickFallbackMs: v.union(v.number(), v.null()),
  walk: v.array(planWalkEntryValidator),
  details: v.optional(planFailureDetailsValidator),
});

export const routePreviewValidator = v.object({
  providerId: v.union(providerIdValidator, v.null()),
  providerName: v.union(v.string(), v.null()),
  strategy: v.union(routingStrategyValidator, v.literal("pinned")),
  size: v.optional(sandboxSizeValidator),
  resources: v.union(sandboxResourcesValidator, v.null()),
  estimatedCostUsd: v.number(),
  expectedBootMs: v.number(),
  expectedTotalMs: v.number(),
  quickFallbackMs: v.union(v.number(), v.null()),
  candidates: v.array(candidateDecisionValidator),
  reason: v.string(),
});

export const runDocValidator = v.object({
  _id: v.id("runs"),
  _creationTime: v.number(),
  source: runSourceValidator,
  ownerId: v.optional(v.string()),
  apiKeyId: v.optional(v.id("apiKeys")),
  visibility: v.optional(resourceVisibilityValidator),
  command: v.string(),
  runtime: runtimeValidator,
  size: v.optional(sandboxSizeValidator),
  require: v.optional(requireValidator),
  resources: v.optional(sandboxResourcesValidator),
  policyUsed: v.string(),
  pinnedProvider: v.union(providerIdValidator, v.null()),
  selectedProvider: v.union(providerIdValidator, v.null()),
  raceId: v.union(v.string(), v.null()),
  isByok: v.optional(v.boolean()),
  status: runStatusValidator,
  bootMs: v.number(),
  execMs: v.number(),
  costUsd: v.number(),
  exitCode: v.union(v.number(), v.null()),
  failureClass: v.union(failureClassValidator, v.null()),
  errorMessage: v.union(v.string(), v.null()),
  cancelRequestedAt: v.union(v.number(), v.null()),
  ttlDeadlineAt: v.number(),
  createdAt: v.number(),
  completedAt: v.union(v.number(), v.null()),
});

export const publicRunDocValidator = v.object({
  _id: v.id("runs"),
  _creationTime: v.number(),
  source: runSourceValidator,
  visibility: resourceVisibilityValidator,
  isOwner: v.boolean(),
  command: v.string(),
  runtime: runtimeValidator,
  size: v.optional(sandboxSizeValidator),
  require: v.optional(requireValidator),
  resources: v.optional(sandboxResourcesValidator),
  policyUsed: v.string(),
  pinnedProvider: v.union(providerIdValidator, v.null()),
  selectedProvider: v.union(providerIdValidator, v.null()),
  raceId: v.union(v.string(), v.null()),
  isByok: v.optional(v.boolean()),
  status: runStatusValidator,
  bootMs: v.number(),
  execMs: v.number(),
  costUsd: v.number(),
  exitCode: v.union(v.number(), v.null()),
  failureClass: v.union(failureClassValidator, v.null()),
  errorMessage: v.union(v.string(), v.null()),
  cancelRequestedAt: v.union(v.number(), v.null()),
  ttlDeadlineAt: v.number(),
  createdAt: v.number(),
  completedAt: v.union(v.number(), v.null()),
});

export const attemptDocValidator = v.object({
  _id: v.id("attempts"),
  _creationTime: v.number(),
  runId: v.id("runs"),
  attemptNumber: v.number(),
  providerId: providerIdValidator,
  size: v.optional(sandboxSizeValidator),
  resources: v.optional(sandboxResourcesValidator),
  status: attemptStatusValidator,
  bootMs: v.number(),
  execMs: v.number(),
  costUsd: v.number(),
  exitCode: v.union(v.number(), v.null()),
  failureClass: v.union(failureClassValidator, v.null()),
  errorMessage: v.union(v.string(), v.null()),
  sandboxRef: v.union(v.string(), v.null()),
  startedAt: v.number(),
  completedAt: v.union(v.number(), v.null()),
});

export const runLogDocValidator = v.object({
  _id: v.id("runLogs"),
  _creationTime: v.number(),
  runId: v.id("runs"),
  attemptId: v.union(v.id("attempts"), v.null()),
  seq: v.number(),
  stream: logStreamValidator,
  text: v.string(),
  ts: v.number(),
});

/** What any viewer of a Run sees of its Run Explanation (no requester identity). */
export const publicRunExplanationValidator = v.object({
  _id: v.id("runExplanations"),
  runId: v.id("runs"),
  status: runExplanationStatusValidator,
  text: v.string(),
  model: v.string(),
  ttftMs: v.union(v.number(), v.null()),
  tokensPerSecond: v.union(v.number(), v.null()),
  promptTokens: v.union(v.number(), v.null()),
  completionTokens: v.union(v.number(), v.null()),
  costUsd: v.union(v.number(), v.null()),
  errorMessage: v.union(v.string(), v.null()),
  createdAt: v.number(),
  startedAt: v.number(),
  completedAt: v.union(v.number(), v.null()),
});

export const sandboxLeaseDocValidator = v.object({
  _id: v.id("sandboxLeases"),
  _creationTime: v.number(),
  ownerKind: v.optional(leaseOwnerKindValidator),
  runId: v.optional(v.id("runs")),
  attemptId: v.optional(v.id("attempts")),
  sessionId: v.optional(v.id("sessions")),
  providerId: providerIdValidator,
  sandboxRef: v.string(),
  status: leaseStatusValidator,
  createdAt: v.number(),
  expiresAt: v.number(),
  reapedAt: v.union(v.number(), v.null()),
});

export const raceDocValidator = v.object({
  _id: v.id("races"),
  _creationTime: v.number(),
  source: runSourceValidator,
  ownerId: v.optional(v.string()),
  apiKeyId: v.optional(v.id("apiKeys")),
  visibility: v.optional(resourceVisibilityValidator),
  command: v.string(),
  runtime: runtimeValidator,
  size: v.optional(sandboxSizeValidator),
  require: v.optional(requireValidator),
  presetId: v.union(v.string(), v.null()),
  providerIds: v.array(providerIdValidator),
  runIds: v.array(v.id("runs")),
  createdAt: v.number(),
});

export const publicRaceDocValidator = v.object({
  _id: v.id("races"),
  _creationTime: v.number(),
  source: runSourceValidator,
  visibility: resourceVisibilityValidator,
  isOwner: v.boolean(),
  command: v.string(),
  runtime: runtimeValidator,
  size: v.optional(sandboxSizeValidator),
  require: v.optional(requireValidator),
  presetId: v.union(v.string(), v.null()),
  providerIds: v.array(providerIdValidator),
  runIds: v.array(v.id("runs")),
  createdAt: v.number(),
});

export const raceSummaryValidator = v.object({
  race: raceDocValidator,
  status: raceStatusValidator,
  fastestRunId: v.union(v.id("runs"), v.null()),
  fastestProviderId: v.union(providerIdValidator, v.null()),
  cheapestRunId: v.union(v.id("runs"), v.null()),
  cheapestProviderId: v.union(providerIdValidator, v.null()),
  completedCount: v.number(),
  totalCount: v.number(),
});

export const publicRaceSummaryValidator = v.object({
  race: publicRaceDocValidator,
  status: raceStatusValidator,
  fastestRunId: v.union(v.id("runs"), v.null()),
  fastestProviderId: v.union(providerIdValidator, v.null()),
  cheapestRunId: v.union(v.id("runs"), v.null()),
  cheapestProviderId: v.union(providerIdValidator, v.null()),
  completedCount: v.number(),
  totalCount: v.number(),
});

export const raceLaneDetailValidator = v.object({
  run: runDocValidator,
  attempts: v.array(attemptDocValidator),
  logs: v.array(runLogDocValidator),
  leases: v.array(sandboxLeaseDocValidator),
});

export const publicRaceLaneDetailValidator = v.object({
  run: publicRunDocValidator,
  attempts: v.array(attemptDocValidator),
  logs: v.array(runLogDocValidator),
  leases: v.array(sandboxLeaseDocValidator),
});

export const raceDetailValidator = v.object({
  race: raceDocValidator,
  status: raceStatusValidator,
  fastestRunId: v.union(v.id("runs"), v.null()),
  fastestProviderId: v.union(providerIdValidator, v.null()),
  cheapestRunId: v.union(v.id("runs"), v.null()),
  cheapestProviderId: v.union(providerIdValidator, v.null()),
  completedCount: v.number(),
  totalCount: v.number(),
  lanes: v.array(raceLaneDetailValidator),
});

export const publicRaceDetailValidator = v.object({
  race: publicRaceDocValidator,
  status: raceStatusValidator,
  fastestRunId: v.union(v.id("runs"), v.null()),
  fastestProviderId: v.union(providerIdValidator, v.null()),
  cheapestRunId: v.union(v.id("runs"), v.null()),
  cheapestProviderId: v.union(providerIdValidator, v.null()),
  completedCount: v.number(),
  totalCount: v.number(),
  lanes: v.array(publicRaceLaneDetailValidator),
});

export const budgetStatusValidator = v.object({
  dayKey: v.string(),
  spentUsd: v.number(),
  capUsd: v.number(),
  remainingUsd: v.number(),
  realRunsCount: v.number(),
  tripped: v.boolean(),
});

export const apiKeyPublicValidator = v.object({
  _id: v.id("apiKeys"),
  name: v.string(),
  prefix: v.string(),
  scopes: v.array(apiKeyScopeValidator),
  createdAt: v.number(),
  lastUsedAt: v.union(v.number(), v.null()),
  revokedAt: v.union(v.number(), v.null()),
});

export const sessionBudgetStatusValidator = v.object({
  dayKey: v.string(),
  spentUsd: v.number(),
  capUsd: v.number(),
  remainingUsd: v.number(),
  realSessionsCount: v.number(),
  tripped: v.boolean(),
});

export const sessionDocValidator = v.object({
  _id: v.id("sessions"),
  _creationTime: v.number(),
  source: runSourceValidator,
  ownerId: v.optional(v.string()),
  apiKeyId: v.optional(v.id("apiKeys")),
  visibility: v.optional(resourceVisibilityValidator),
  size: v.optional(sandboxSizeValidator),
  require: v.optional(requireValidator),
  image: v.optional(v.string()),
  resources: v.optional(sandboxResourcesValidator),
  envNames: v.optional(v.array(v.string())),
  secretNames: v.optional(v.array(v.string())),
  envHash: v.optional(v.string()),
  status: sessionStatusValidator,
  policyUsed: v.string(),
  pinnedProvider: v.union(providerIdValidator, v.null()),
  selectedProvider: v.union(providerIdValidator, v.null()),
  isByok: v.boolean(),
  sandboxRef: v.union(v.string(), v.null()),
  bootMs: v.number(),
  costUsd: v.number(),
  settledCostUsd: v.union(v.number(), v.null()),
  costSettled: v.boolean(),
  failureClass: v.union(failureClassValidator, v.null()),
  errorMessage: v.union(v.string(), v.null()),
  cancelRequestedAt: v.union(v.number(), v.null()),
  ttlSeconds: v.number(),
  ttlDeadlineAt: v.number(),
  createdAt: v.number(),
  readyAt: v.union(v.number(), v.null()),
  closedAt: v.union(v.number(), v.null()),
});

export const publicSessionDocValidator = v.object({
  _id: v.id("sessions"),
  _creationTime: v.number(),
  source: runSourceValidator,
  visibility: resourceVisibilityValidator,
  isOwner: v.boolean(),
  size: v.optional(sandboxSizeValidator),
  require: v.optional(requireValidator),
  image: v.optional(v.string()),
  resources: v.optional(sandboxResourcesValidator),
  envNames: v.optional(v.array(v.string())),
  secretNames: v.optional(v.array(v.string())),
  status: sessionStatusValidator,
  policyUsed: v.string(),
  pinnedProvider: v.union(providerIdValidator, v.null()),
  selectedProvider: v.union(providerIdValidator, v.null()),
  isByok: v.boolean(),
  sandboxRef: v.union(v.string(), v.null()),
  bootMs: v.number(),
  costUsd: v.number(),
  settledCostUsd: v.union(v.number(), v.null()),
  costSettled: v.boolean(),
  failureClass: v.union(failureClassValidator, v.null()),
  errorMessage: v.union(v.string(), v.null()),
  cancelRequestedAt: v.union(v.number(), v.null()),
  ttlSeconds: v.number(),
  ttlDeadlineAt: v.number(),
  createdAt: v.number(),
  readyAt: v.union(v.number(), v.null()),
  closedAt: v.union(v.number(), v.null()),
});

export const sessionCommandDocValidator = v.object({
  _id: v.id("sessionCommands"),
  _creationTime: v.number(),
  sessionId: v.id("sessions"),
  commandNumber: v.number(),
  mode: sessionCommandModeValidator,
  command: v.string(),
  runtime: runtimeValidator,
  cwd: v.optional(v.string()),
  envNames: v.optional(v.array(v.string())),
  secretNames: v.optional(v.array(v.string())),
  envHash: v.optional(v.string()),
  status: sessionCommandStatusValidator,
  remoteCommandRef: v.union(v.string(), v.null()),
  stdoutOffset: v.number(),
  stderrOffset: v.number(),
  exitCode: v.union(v.number(), v.null()),
  failureClass: v.union(failureClassValidator, v.null()),
  errorMessage: v.union(v.string(), v.null()),
  cancelRequestedAt: v.union(v.number(), v.null()),
  pollFailures: v.number(),
  pollIntervalMs: v.number(),
  startedAt: v.number(),
  completedAt: v.union(v.number(), v.null()),
});

export const sessionLogDocValidator = v.object({
  _id: v.id("sessionLogs"),
  _creationTime: v.number(),
  sessionId: v.id("sessions"),
  commandId: v.union(v.id("sessionCommands"), v.null()),
  seq: v.number(),
  stream: logStreamValidator,
  text: v.string(),
  ts: v.number(),
});
