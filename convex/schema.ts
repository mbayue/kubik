import { defineSchema, defineTable } from "convex/server";
import { v } from "convex/values";
import {
  apiKeyScopeValidator,
  attemptStatusValidator,
  billingModelValidator,
  capabilityValidator,
  failureClassValidator,
  faultModeValidator,
  leaseOwnerKindValidator,
  leaseStatusValidator,
  logStreamValidator,
  providerIdValidator,
  providerKindValidator,
  providerStatusValidator,
  requireValidator,
  resourceVisibilityValidator,
  routingStrategyValidator,
  runExplanationStatusValidator,
  runSourceValidator,
  runStatusValidator,
  runtimeValidator,
  sandboxResourcesValidator,
  sandboxSizeValidator,
  sessionCommandModeValidator,
  sessionCommandStatusValidator,
  sessionStatusValidator,
} from "./validators";

export default defineSchema({
  providers: defineTable({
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
    /** @deprecated Live counts are sharded (counters.ts); kept for compatibility until a cleanup PR. */
    activeLeases: v.number(),
    consecutiveInfraFailures: v.number(),
    inCooldown: v.boolean(),
    cooldownUntil: v.union(v.number(), v.null()),
    faultMode: faultModeValidator,
    faultSlowBootMs: v.optional(v.number()),
    capabilities: v.array(capabilityValidator),
  }).index("by_providerId", ["providerId"]),

  routingPolicies: defineTable({
    workspaceKey: v.string(),
    strategy: routingStrategyValidator,
    chain: v.array(providerIdValidator),
    quickFallbackMs: v.number(),
    updatedAt: v.number(),
  }).index("by_workspaceKey", ["workspaceKey"]),

  providerFaults: defineTable({
    workspaceKey: v.string(),
    providerId: providerIdValidator,
    faultMode: faultModeValidator,
    faultSlowBootMs: v.number(),
    updatedAt: v.number(),
  }).index("by_workspaceKey_providerId", ["workspaceKey", "providerId"]),

  runs: defineTable({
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
  })
    .index("by_createdAt", ["createdAt"])
    .index("by_status", ["status"])
    .index("by_raceId", ["raceId"])
    .index("by_visibility_createdAt", ["visibility", "createdAt"])
    .index("by_ownerId_createdAt", ["ownerId", "createdAt"])
    .index("by_apiKeyId", ["apiKeyId", "createdAt"]),

  attempts: defineTable({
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
  }).index("by_runId", ["runId", "attemptNumber"]),

  runLogs: defineTable({
    runId: v.id("runs"),
    attemptId: v.union(v.id("attempts"), v.null()),
    seq: v.number(),
    stream: logStreamValidator,
    text: v.string(),
    ts: v.number(),
  })
    .index("by_runId_seq", ["runId", "seq"])
    .index("by_runId_stream_seq", ["runId", "stream", "seq"]),

  sandboxLeases: defineTable({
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
  })
    .index("by_runId", ["runId"])
    .index("by_sessionId", ["sessionId"])
    .index("by_status", ["status"])
    .index("by_ownerKind_status", ["ownerKind", "status"])
    .index("by_sandboxRef", ["sandboxRef"]),

  /**
   * @deprecated Live lease totals are sharded (counters.ts). Kept for
   * compatibility; also holds the one-time backfill marker row.
   */
  leaseCounters: defineTable({
    key: v.string(),
    active: v.number(),
    released: v.number(),
    killed: v.number(),
    reaped: v.number(),
  }).index("by_key", ["key"]),

  races: defineTable({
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
  })
    .index("by_createdAt", ["createdAt"])
    .index("by_visibility_createdAt", ["visibility", "createdAt"])
    .index("by_ownerId_createdAt", ["ownerId", "createdAt"])
    .index("by_apiKeyId", ["apiKeyId", "createdAt"]),

  budgetLedger: defineTable({
    dayKey: v.string(),
    spentUsd: v.number(),
    capUsd: v.number(),
    realRunsCount: v.number(),
    tripped: v.boolean(),
    updatedAt: v.number(),
  }).index("by_dayKey", ["dayKey"]),

  apiKeys: defineTable({
    name: v.string(),
    prefix: v.string(),
    keyHash: v.string(),
    ownerId: v.optional(v.string()),
    scopes: v.optional(v.array(apiKeyScopeValidator)),
    createdAt: v.number(),
    lastUsedAt: v.union(v.number(), v.null()),
    revokedAt: v.union(v.number(), v.null()),
  })
    .index("by_keyHash", ["keyHash"])
    .index("by_createdAt", ["createdAt"])
    .index("by_ownerId_createdAt", ["ownerId", "createdAt"]),

  sessions: defineTable({
    source: runSourceValidator,
    ownerId: v.optional(v.string()),
    apiKeyId: v.optional(v.id("apiKeys")),
    visibility: v.optional(resourceVisibilityValidator),
    size: v.optional(sandboxSizeValidator),
    require: v.optional(requireValidator),
    image: v.optional(v.string()),
    resources: v.optional(sandboxResourcesValidator),
    /** Variable names only; values never persist (ADR-0012). */
    envNames: v.optional(v.array(v.string())),
    /** Secret variable names only; values never persist (ADR-0012). */
    secretNames: v.optional(v.array(v.string())),
    /** Internal SHA-256 of the canonical env+secrets payload, never returned. */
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
    providerDeadlineAt: v.optional(v.number()),
    createdAt: v.number(),
    readyAt: v.union(v.number(), v.null()),
    closedAt: v.union(v.number(), v.null()),
  })
    .index("by_createdAt", ["createdAt"])
    .index("by_status_isByok", ["status", "isByok"])
    .index("by_visibility_createdAt", ["visibility", "createdAt"])
    .index("by_ownerId_createdAt", ["ownerId", "createdAt"])
    .index("by_apiKeyId", ["apiKeyId", "createdAt"]),

  sessionCommands: defineTable({
    sessionId: v.id("sessions"),
    commandNumber: v.number(),
    mode: sessionCommandModeValidator,
    command: v.string(),
    runtime: runtimeValidator,
    cwd: v.optional(v.string()),
    /** Variable names only; values never persist (ADR-0012). */
    envNames: v.optional(v.array(v.string())),
    /** Secret variable names only; values never persist (ADR-0012). */
    secretNames: v.optional(v.array(v.string())),
    /** Internal SHA-256 of the canonical env+secrets payload, never returned. */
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
  })
    .index("by_sessionId", ["sessionId", "commandNumber"])
    .index("by_sessionId_status", ["sessionId", "status"]),

  sessionLogs: defineTable({
    sessionId: v.id("sessions"),
    commandId: v.union(v.id("sessionCommands"), v.null()),
    seq: v.number(),
    stream: logStreamValidator,
    text: v.string(),
    ts: v.number(),
  })
    .index("by_sessionId_seq", ["sessionId", "seq"])
    .index("by_commandId_seq", ["commandId", "seq"]),

  sessionBudgetLedger: defineTable({
    dayKey: v.string(),
    spentUsd: v.number(),
    demoSpentUsd: v.optional(v.number()),
    capUsd: v.number(),
    realSessionsCount: v.number(),
    tripped: v.boolean(),
    updatedAt: v.number(),
  }).index("by_dayKey", ["dayKey"]),

  runExplanations: defineTable({
    runId: v.id("runs"),
    requestedByOwnerId: v.optional(v.string()),
    status: runExplanationStatusValidator,
    attempt: v.number(),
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
  }).index("by_runId", ["runId"]),

  explanationBudgetLedger: defineTable({
    dayKey: v.string(),
    spentUsd: v.number(),
    capUsd: v.number(),
    explanationsCount: v.number(),
    tripped: v.boolean(),
    updatedAt: v.number(),
  }).index("by_dayKey", ["dayKey"]),

  stagedRelayBlobs: defineTable({
    storageId: v.id("_storage"),
    createdAt: v.number(),
    expiresAt: v.number(),
  })
    .index("by_storageId", ["storageId"])
    .index("by_expiresAt", ["expiresAt"]),

  idempotencyRecords: defineTable({
    apiKeyId: v.id("apiKeys"),
    endpoint: v.string(),
    idempotencyKey: v.string(),
    resourceId: v.string(),
    createdAt: v.number(),
  })
    .index("by_scope", ["apiKeyId", "endpoint", "idempotencyKey"])
    .index("by_createdAt", ["createdAt"]),
});
