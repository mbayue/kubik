import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import {
  clampTimeoutSeconds,
  enforceSharedRealGuardrails,
  getDailyBudgetCapUsd,
  isRealProvider,
  msUntilNextUtcDay,
  readBudgetTrippedInMutation,
  recordRealProviderSpend,
  recordRealSessionSpend,
  uiRunRateKey,
} from "./guardrails";
import {
  adjustLeaseCounters,
  ensureLeaseCounters,
  killRetrier,
  LEASE_REAP_BUFFER_MS,
} from "./leases";
import {
  canControlResource,
  canViewResource,
  mergeVisibleByCreatedAt,
  requireOwnerId,
  resolveOwnerId,
  resolveWorkspaceKey,
  toPublicRun,
  type ResourceVisibility,
} from "./ownership";
import { recordProviderAttemptOutcome } from "./providers";
import {
  estimateRunCostUsd,
  type ProviderId,
  type SandboxSize,
} from "./providers/adapter";
import { PROVIDER_CATALOG, withCatalogPricing } from "./providers/registry";
import { loadWorkspacePolicy, normalizePolicyChain } from "./routing";
import {
  DEFAULT_QUICK_FALLBACK_MS,
  DEFAULT_ROUTING_CHAIN,
  buildSizeUnsupportedDetails,
  isProviderSizeSupported,
  resolveProviderSizeEntry,
  selectCandidates,
  type RoutingPolicyConfig,
} from "./routing/engine";
import {
  attemptDocValidator,
  failureClassValidator,
  logStreamValidator,
  providerIdValidator,
  publicRunDocValidator,
  resourceVisibilityValidator,
  routingStrategyValidator,
  runDocValidator,
  runLogDocValidator,
  runStatusValidator,
  runtimeValidator,
  sandboxLeaseDocValidator,
  sandboxSizeValidator,
} from "./validators";

export function isTerminalRunStatus(status: Doc<"runs">["status"]): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "killed" ||
    status === "timed_out"
  );
}

function isTerminalAttemptStatus(status: Doc<"attempts">["status"]): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "killed" ||
    status === "timed_out"
  );
}

async function appendSystemLog(
  ctx: MutationCtx,
  args: {
    runId: Id<"runs">;
    attemptId: Id<"attempts"> | null;
    text: string;
    ts: number;
  },
): Promise<void> {
  const lastLog = await ctx.db
    .query("runLogs")
    .withIndex("by_runId_seq", (q) => q.eq("runId", args.runId))
    .order("desc")
    .first();

  await ctx.db.insert("runLogs", {
    runId: args.runId,
    attemptId: args.attemptId,
    seq: (lastLog?.seq ?? 0) + 1,
    stream: "system",
    text: args.text,
    ts: args.ts,
  });
}

async function planAndCreateRun(
  ctx: MutationCtx,
  args: {
    source: "ui" | "sdk";
    ownerId?: string | null;
    apiKeyId?: Id<"apiKeys">;
    visibility: ResourceVisibility;
    command: string;
    runtime: "bash" | "python" | "node";
    size?: SandboxSize;
    pinnedProvider: ProviderId | null;
    policyOverride?: "fastest" | "cheapest" | "failover_chain";
    timeoutSeconds?: number;
    byokProviders?: ProviderId[];
    scopeKey: string;
    isByok: boolean;
  },
) {
  const command = args.command.trim();
  if (!command) {
    throw new ConvexError({
      code: "bad_request",
      message: "Command cannot be empty",
    });
  }

  const now = Date.now();
  const timeoutSeconds = clampTimeoutSeconds(args.timeoutSeconds);
  const byokSet = new Set(args.byokProviders ?? []);
  const workspaceKey = resolveWorkspaceKey(args.ownerId ?? null);

  if (args.source === "ui" && args.size === "xlarge") {
    if (
      !args.isByok ||
      byokSet.size === 0 ||
      (args.pinnedProvider !== null && !byokSet.has(args.pinnedProvider))
    ) {
      throw new ConvexError({
        code: "size_requires_byok",
        message:
          'Sandbox size "xlarge" requires BYOK credentials on the website',
      });
    }
  }

  const [providers, storedPolicy, budgetExhaustedForReal] = await Promise.all([
    ctx.db
      .query("providers")
      .withIndex("by_providerId")
      .take(20)
      .then(withCatalogPricing),
    loadWorkspacePolicy(ctx, workspaceKey),
    readBudgetTrippedInMutation(ctx, now),
  ]);

  const eligiblePool = args.isByok
    ? providers.filter(
        (p) => !isRealProvider(p.providerId) || byokSet.has(p.providerId),
      )
    : providers;

  if (
    args.isByok &&
    args.pinnedProvider &&
    isRealProvider(args.pinnedProvider) &&
    !byokSet.has(args.pinnedProvider)
  ) {
    throw new ConvexError({
      code: "bad_request",
      message:
        "Provide BYOK credentials for this provider before running in BYOK mode.",
    });
  }

  if (args.pinnedProvider) {
    const target = providers.find((p) => p.providerId === args.pinnedProvider);
    if (!target) {
      throw new ConvexError({
        code: "bad_request",
        message: `Provider "${args.pinnedProvider}" is not seeded yet`,
      });
    }
    const unlockedByByok = byokSet.has(args.pinnedProvider);
    if (target.status === "unconfigured" && !unlockedByByok) {
      throw new ConvexError({
        code: "no_provider",
        message: `Provider "${target.name}" is not configured`,
      });
    }
    if (
      isRealProvider(args.pinnedProvider) &&
      !unlockedByByok &&
      budgetExhaustedForReal
    ) {
      const capUsd = getDailyBudgetCapUsd();
      throw new ConvexError({
        code: "budget_exceeded",
        message: `Daily shared real-provider budget ($${capUsd.toFixed(2)}/day) reached. Enter BYOK keys to continue.`,
        retryAfterMs: msUntilNextUtcDay(now),
      });
    }
    if (args.size && !isProviderSizeSupported(target, args.size)) {
      throw new ConvexError({
        code: "size_unsupported",
        message: `Pinned provider "${target.name}" does not support size "${args.size}"`,
        details: buildSizeUnsupportedDetails(
          eligiblePool,
          args.size,
          args.byokProviders,
        ),
      });
    }
  }

  const effectivePolicy: RoutingPolicyConfig = {
    strategy: args.policyOverride ?? storedPolicy?.strategy ?? "failover_chain",
    chain: storedPolicy
      ? normalizePolicyChain(storedPolicy.chain)
      : [...DEFAULT_ROUTING_CHAIN],
    quickFallbackMs: storedPolicy?.quickFallbackMs ?? DEFAULT_QUICK_FALLBACK_MS,
  };

  const candidates = selectCandidates({
    providers: eligiblePool,
    policy: effectivePolicy,
    pinnedProvider: args.pinnedProvider,
    size: args.size,
    expectedSeconds: Math.min(timeoutSeconds, 30),
    byokProviders: args.byokProviders,
    budgetExhaustedForReal,
  });

  if (candidates.length === 0) {
    if (args.size) {
      const configured = eligiblePool.filter(
        (p) => p.status !== "unconfigured" || byokSet.has(p.providerId),
      );
      const budgetAllowed = configured.filter(
        (p) =>
          !(
            budgetExhaustedForReal &&
            p.kind === "real" &&
            !byokSet.has(p.providerId)
          ),
      );
      const sizeMatched = budgetAllowed.filter((p) =>
        isProviderSizeSupported(p, args.size),
      );
      if (budgetAllowed.length > 0 && sizeMatched.length === 0) {
        throw new ConvexError({
          code: "size_unsupported",
          message: `No configured providers support size "${args.size}"`,
          details: buildSizeUnsupportedDetails(
            eligiblePool,
            args.size,
            args.byokProviders,
          ),
        });
      }
    }
    throw new ConvexError({
      code: "no_provider",
      message: "No healthy configured provider available for routing",
    });
  }

  const candidateProviders = candidates.map((c) => c.providerId);
  const usesSharedRealProvider =
    isRealProvider(candidateProviders[0]) &&
    !byokSet.has(candidateProviders[0]);

  if (usesSharedRealProvider) {
    await enforceSharedRealGuardrails(ctx, {
      source: args.source,
      scopeKey: args.scopeKey,
      realRunCount: 1,
      now,
    });
  }

  const primary = candidates[0];
  const policyUsed = args.pinnedProvider
    ? `pinned:${args.pinnedProvider}`
    : effectivePolicy.strategy;
  const quickFallbackMs =
    !args.pinnedProvider && effectivePolicy.strategy === "failover_chain"
      ? effectivePolicy.quickFallbackMs
      : null;
  const ttlDeadlineAt = now + timeoutSeconds * 1000;

  const runId = await ctx.db.insert("runs", {
    source: args.source,
    ...(args.ownerId ? { ownerId: args.ownerId } : {}),
    ...(args.apiKeyId ? { apiKeyId: args.apiKeyId } : {}),
    visibility: args.visibility,
    command,
    runtime: args.runtime,
    ...(args.size ? { size: args.size } : {}),
    policyUsed,
    pinnedProvider: args.pinnedProvider,
    selectedProvider: primary.providerId,
    raceId: null,
    isByok: args.isByok,
    status: "queued",
    bootMs: 0,
    execMs: 0,
    costUsd: 0,
    exitCode: null,
    failureClass: null,
    errorMessage: null,
    cancelRequestedAt: null,
    ttlDeadlineAt,
    createdAt: now,
    completedAt: null,
  });

  const routeChainLabel = candidateProviders.join(" -> ");
  const modeNote = args.isByok ? " [BYOK session]" : "";
  await ctx.db.insert("runLogs", {
    runId,
    attemptId: null,
    seq: 1,
    stream: "system",
    text: `Queued via ${policyUsed} (${routeChainLabel})${modeNote}`,
    ts: now,
  });

  return {
    runId,
    candidateProviders,
    quickFallbackMs,
    timeoutSeconds,
    ttlDeadlineAt,
  };
}

async function killRunInternal(
  ctx: MutationCtx,
  runId: Id<"runs">,
): Promise<{
  status: Doc<"runs">["status"];
  alreadyTerminal: boolean;
}> {
  const run = await ctx.db.get("runs", runId);
  if (!run) {
    throw new ConvexError({ code: "not_found", message: "Run not found" });
  }
  if (isTerminalRunStatus(run.status)) {
    return { status: run.status, alreadyTerminal: true };
  }

  const now = Date.now();
  const attempts = await ctx.db
    .query("attempts")
    .withIndex("by_runId", (q) => q.eq("runId", runId))
    .take(20);
  let killedRealCostUsd = 0;
  let totalCostUsd = 0;
  for (const attempt of attempts) {
    if (!isTerminalAttemptStatus(attempt.status)) {
      const elapsedMs = Math.max(1_000, now - attempt.startedAt);
      const descriptor = PROVIDER_CATALOG.find(
        (item) => item.id === attempt.providerId,
      );
      const sizeEntry = run.size
        ? descriptor?.sizeTable.sizes[run.size]
        : undefined;
      const estimatedCost =
        attempt.costUsd > 0
          ? attempt.costUsd
          : descriptor
            ? estimateRunCostUsd(descriptor, elapsedMs, sizeEntry)
            : 0;
      totalCostUsd += estimatedCost;
      if (isRealProvider(attempt.providerId) && estimatedCost > 0) {
        killedRealCostUsd += estimatedCost;
      }
      await ctx.db.patch("attempts", attempt._id, {
        status: "killed",
        costUsd: estimatedCost,
        errorMessage: "Killed by operator",
        completedAt: now,
      });
    } else {
      totalCostUsd += attempt.costUsd;
    }
  }

  await ctx.db.patch("runs", runId, {
    cancelRequestedAt: now,
    status: "killed",
    costUsd: Number(totalCostUsd.toFixed(6)),
    errorMessage: "Killed by operator",
    completedAt: now,
  });

  if (!run.isByok && killedRealCostUsd > 0) {
    await recordRealProviderSpend(ctx, {
      costUsd: Number(killedRealCostUsd.toFixed(6)),
      now,
    });
  }

  await appendSystemLog(ctx, {
    runId,
    attemptId: null,
    text: "Kill requested by operator",
    ts: now,
  });

  const leases = await ctx.db
    .query("sandboxLeases")
    .withIndex("by_runId", (q) => q.eq("runId", runId))
    .take(20);

  if (leases.some((lease) => lease.status === "active")) {
    await ensureLeaseCounters(ctx);
  }

  let killedLeases = 0;
  for (const lease of leases) {
    if (lease.status !== "active") continue;
    killedLeases += 1;

    await ctx.db.patch("sandboxLeases", lease._id, {
      status: "killed",
      reapedAt: now,
    });

    const provider = await ctx.db
      .query("providers")
      .withIndex("by_providerId", (q) => q.eq("providerId", lease.providerId))
      .first();
    if (provider) {
      await ctx.db.patch("providers", provider._id, {
        activeLeases: Math.max(0, provider.activeLeases - 1),
      });
    }

    await appendSystemLog(ctx, {
      runId,
      attemptId: lease.attemptId ?? null,
      text: `Lease killed (${lease.sandboxRef})`,
      ts: now,
    });

    if (!run.isByok) {
      await killRetrier.run(ctx, internal.runner.killSandbox, {
        providerId: lease.providerId,
        sandboxRef: lease.sandboxRef,
      });
    }
  }

  if (killedLeases > 0) {
    await adjustLeaseCounters(ctx, {
      active: -killedLeases,
      killed: killedLeases,
    });
  }

  return { status: "killed" as const, alreadyTerminal: false };
}

async function readRunDetailHelper(
  ctx: QueryCtx,
  runId: Id<"runs">,
  afterSeq?: number,
) {
  const run = await ctx.db.get("runs", runId);
  if (!run) return null;

  const logsQuery =
    afterSeq !== undefined
      ? ctx.db
          .query("runLogs")
          .withIndex("by_runId_seq", (q) =>
            q.eq("runId", runId).gt("seq", afterSeq),
          )
      : ctx.db
          .query("runLogs")
          .withIndex("by_runId_seq", (q) => q.eq("runId", runId));

  const [attempts, logs, leases] = await Promise.all([
    ctx.db
      .query("attempts")
      .withIndex("by_runId", (q) => q.eq("runId", runId))
      .take(20),
    logsQuery.take(500),
    ctx.db
      .query("sandboxLeases")
      .withIndex("by_runId", (q) => q.eq("runId", runId))
      .take(20),
  ]);

  const nextAfterSeq =
    logs.length > 0 ? logs[logs.length - 1].seq : (afterSeq ?? 0);

  return { run, attempts, logs, leases, nextAfterSeq };
}

export const submitRun = mutation({
  args: {
    command: v.string(),
    providerId: v.optional(v.union(providerIdValidator, v.null())),
    policyOverride: v.optional(routingStrategyValidator),
    size: v.optional(sandboxSizeValidator),
    timeoutSeconds: v.optional(v.number()),
    runtime: runtimeValidator,
    ownerSecret: v.optional(v.string()),
    visibility: v.optional(resourceVisibilityValidator),
  },
  returns: v.id("runs"),
  handler: async (ctx, args) => {
    const ownerId = await resolveOwnerId(ctx, args.ownerSecret);
    const plan = await planAndCreateRun(ctx, {
      source: "ui",
      ownerId,
      visibility: args.visibility ?? "public",
      command: args.command,
      runtime: args.runtime,
      size: args.size,
      pinnedProvider: args.providerId ?? null,
      policyOverride: args.policyOverride,
      timeoutSeconds: args.timeoutSeconds,
      scopeKey: uiRunRateKey(ownerId),
      isByok: false,
    });

    await ctx.scheduler.runAfter(0, internal.runner.executeRun, {
      runId: plan.runId,
      candidateProviders: plan.candidateProviders,
      quickFallbackMs: plan.quickFallbackMs,
    });

    return plan.runId;
  },
});

export const internalCreateByokRun = internalMutation({
  args: {
    command: v.string(),
    runtime: runtimeValidator,
    providerId: v.optional(v.union(providerIdValidator, v.null())),
    policyOverride: v.optional(routingStrategyValidator),
    size: v.optional(sandboxSizeValidator),
    timeoutSeconds: v.optional(v.number()),
    byokProviders: v.array(providerIdValidator),
    ownerSecret: v.string(),
    visibility: v.optional(resourceVisibilityValidator),
  },
  returns: v.object({
    runId: v.id("runs"),
    candidateProviders: v.array(providerIdValidator),
    quickFallbackMs: v.union(v.number(), v.null()),
    timeoutSeconds: v.number(),
    ttlDeadlineAt: v.number(),
  }),
  handler: async (ctx, args) => {
    const ownerId = await requireOwnerId(ctx, args.ownerSecret);
    return await planAndCreateRun(ctx, {
      source: "ui",
      ownerId,
      visibility: args.visibility ?? "private",
      command: args.command,
      runtime: args.runtime,
      size: args.size,
      pinnedProvider: args.providerId ?? null,
      policyOverride: args.policyOverride,
      timeoutSeconds: args.timeoutSeconds,
      byokProviders: args.byokProviders,
      scopeKey: "byok:session",
      isByok: true,
    });
  },
});

export const internalSubmitSdkRun = internalMutation({
  args: {
    apiKeyId: v.id("apiKeys"),
    ownerId: v.string(),
    visibility: v.optional(resourceVisibilityValidator),
    idempotencyKey: v.optional(v.string()),
    command: v.string(),
    runtime: runtimeValidator,
    providerId: v.optional(v.union(providerIdValidator, v.null())),
    policyOverride: v.optional(routingStrategyValidator),
    size: v.optional(sandboxSizeValidator),
    timeoutSeconds: v.optional(v.number()),
  },
  returns: v.object({
    runId: v.id("runs"),
    deduplicated: v.boolean(),
    status: runStatusValidator,
  }),
  handler: async (ctx, args) => {
    const trimmedKey = args.idempotencyKey?.trim();
    if (trimmedKey) {
      const existingRecord = await ctx.db
        .query("idempotencyRecords")
        .withIndex("by_scope", (q) =>
          q
            .eq("apiKeyId", args.apiKeyId)
            .eq("endpoint", "POST /v1/runs")
            .eq("idempotencyKey", trimmedKey),
        )
        .first();
      if (existingRecord) {
        const existingRunId = ctx.db.normalizeId(
          "runs",
          existingRecord.resourceId,
        );
        const existingRun = existingRunId
          ? await ctx.db.get("runs", existingRunId)
          : null;
        if (existingRunId && existingRun) {
          if ((existingRun.size ?? undefined) !== (args.size ?? undefined)) {
            throw new ConvexError({
              code: "idempotency_conflict",
              message: `Idempotency key "${trimmedKey}" was already used with a different size`,
            });
          }
          return {
            runId: existingRunId,
            deduplicated: true,
            status: existingRun.status,
          };
        }
      }
    }

    const plan = await planAndCreateRun(ctx, {
      source: "sdk",
      ownerId: args.ownerId,
      apiKeyId: args.apiKeyId,
      visibility: args.visibility ?? "private",
      command: args.command,
      runtime: args.runtime,
      size: args.size,
      pinnedProvider: args.providerId ?? null,
      policyOverride: args.policyOverride,
      timeoutSeconds: args.timeoutSeconds,
      scopeKey: `sdk:${args.apiKeyId}`,
      isByok: false,
    });

    if (trimmedKey) {
      await ctx.db.insert("idempotencyRecords", {
        apiKeyId: args.apiKeyId,
        endpoint: "POST /v1/runs",
        idempotencyKey: trimmedKey,
        resourceId: String(plan.runId),
        createdAt: Date.now(),
      });
    }

    await ctx.scheduler.runAfter(0, internal.runner.executeRun, {
      runId: plan.runId,
      candidateProviders: plan.candidateProviders,
      quickFallbackMs: plan.quickFallbackMs,
    });

    return {
      runId: plan.runId,
      deduplicated: false,
      status: "queued" as const,
    };
  },
});

export const killRun = mutation({
  args: {
    runId: v.id("runs"),
    ownerSecret: v.string(),
  },
  returns: v.object({
    status: runStatusValidator,
    alreadyTerminal: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const callerOwnerId = await requireOwnerId(ctx, args.ownerSecret);
    const run = await ctx.db.get("runs", args.runId);
    if (!run) {
      throw new ConvexError({ code: "not_found", message: "Run not found" });
    }
    if (!canControlResource(run, callerOwnerId)) {
      throw new ConvexError({
        code: "forbidden",
        message: "Only the owner can stop this run",
      });
    }
    return await killRunInternal(ctx, args.runId);
  },
});

export const internalKillRunByStringId = internalMutation({
  args: {
    runId: v.string(),
    expectedApiKeyId: v.optional(v.id("apiKeys")),
  },
  returns: v.union(
    v.object({
      runId: v.id("runs"),
      status: runStatusValidator,
      alreadyTerminal: v.boolean(),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const normalized = ctx.db.normalizeId("runs", args.runId);
    if (!normalized) return null;
    const existing = await ctx.db.get("runs", normalized);
    if (!existing) return null;
    if (
      args.expectedApiKeyId !== undefined &&
      existing.apiKeyId !== args.expectedApiKeyId
    ) {
      throw new ConvexError({
        code: "forbidden",
        message: "API key does not own this run",
      });
    }
    const result = await killRunInternal(ctx, normalized);
    return { runId: normalized, ...result };
  },
});

export const listRuns = query({
  args: {
    limit: v.optional(v.number()),
    ownerSecret: v.optional(v.string()),
  },
  returns: v.array(publicRunDocValidator),
  handler: async (ctx, args) => {
    const rawLimit =
      args.limit !== undefined && Number.isFinite(args.limit)
        ? Math.round(args.limit)
        : 25;
    const bounded = Math.min(Math.max(rawLimit, 1), 100);
    const viewerOwnerId = await resolveOwnerId(ctx, args.ownerSecret);

    const [publicRuns, ownedRuns] = await Promise.all([
      ctx.db
        .query("runs")
        .withIndex("by_visibility_createdAt", (q) =>
          q.eq("visibility", "public"),
        )
        .order("desc")
        .take(bounded),
      viewerOwnerId
        ? ctx.db
            .query("runs")
            .withIndex("by_ownerId_createdAt", (q) =>
              q.eq("ownerId", viewerOwnerId),
            )
            .order("desc")
            .take(bounded)
        : Promise.resolve([]),
    ]);

    return mergeVisibleByCreatedAt(publicRuns, ownedRuns, bounded).map((doc) =>
      toPublicRun(doc, viewerOwnerId),
    );
  },
});

export const getRunDetail = query({
  args: {
    runId: v.id("runs"),
    ownerSecret: v.optional(v.string()),
  },
  returns: v.union(
    v.object({
      run: publicRunDocValidator,
      attempts: v.array(attemptDocValidator),
      logs: v.array(runLogDocValidator),
      leases: v.array(sandboxLeaseDocValidator),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const [detail, viewerOwnerId] = await Promise.all([
      readRunDetailHelper(ctx, args.runId),
      resolveOwnerId(ctx, args.ownerSecret),
    ]);
    if (!detail || !canViewResource(detail.run, viewerOwnerId)) {
      return null;
    }
    return {
      run: toPublicRun(detail.run, viewerOwnerId),
      attempts: detail.attempts,
      logs: detail.logs,
      leases: detail.leases,
    };
  },
});

export const internalGetRunDetailWithCursor = internalQuery({
  args: {
    runId: v.string(),
    afterSeq: v.optional(v.number()),
  },
  returns: v.union(
    v.object({
      run: runDocValidator,
      attempts: v.array(attemptDocValidator),
      logs: v.array(runLogDocValidator),
      leases: v.array(sandboxLeaseDocValidator),
      nextAfterSeq: v.number(),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const normalized = ctx.db.normalizeId("runs", args.runId);
    if (!normalized) return null;
    return await readRunDetailHelper(ctx, normalized, args.afterSeq);
  },
});

export const getLeaseSummary = query({
  args: {},
  returns: v.object({
    active: v.number(),
    released: v.number(),
    killed: v.number(),
    reaped: v.number(),
  }),
  handler: async (ctx) => {
    const counters = await ctx.db
      .query("leaseCounters")
      .withIndex("by_key", (q) => q.eq("key", "global"))
      .first();

    if (!counters) {
      return { active: 0, released: 0, killed: 0, reaped: 0 };
    }

    return {
      active: counters.active,
      released: counters.released,
      killed: counters.killed,
      reaped: counters.reaped,
    };
  },
});

export const internalGetRun = internalQuery({
  args: { runId: v.id("runs") },
  returns: v.union(runDocValidator, v.null()),
  handler: async (ctx, args) => {
    return await ctx.db.get("runs", args.runId);
  },
});

export const internalBeginAttempt = internalMutation({
  args: {
    runId: v.id("runs"),
    providerId: providerIdValidator,
    attemptNumber: v.number(),
  },
  returns: v.union(v.id("attempts"), v.null()),
  handler: async (ctx, args) => {
    const run = await ctx.db.get("runs", args.runId);
    if (
      !run ||
      run.cancelRequestedAt !== null ||
      isTerminalRunStatus(run.status)
    ) {
      return null;
    }

    const now = Date.now();
    if (
      args.attemptNumber > 1 &&
      isRealProvider(args.providerId) &&
      !run.isByok
    ) {
      try {
        await enforceSharedRealGuardrails(ctx, {
          source: run.source,
          scopeKey:
            run.source === "sdk"
              ? run.apiKeyId
                ? `sdk:${run.apiKeyId}`
                : "sdk:failover"
              : uiRunRateKey(run.ownerId),
          realRunCount: 1,
          now,
        });
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Failover blocked by shared real-provider guardrails";
        await ctx.db.patch("runs", args.runId, {
          status: "failed",
          failureClass: "infra",
          errorMessage: message,
          completedAt: now,
        });
        await appendSystemLog(ctx, {
          runId: args.runId,
          attemptId: null,
          text: `Failover to ${args.providerId} blocked: ${message}`,
          ts: now,
        });
        return null;
      }
    }

    const sizeEntry = resolveProviderSizeEntry(
      { providerId: args.providerId },
      run.size,
    );
    const resources = sizeEntry
      ? { vcpu: sizeEntry.vcpu, memoryGb: sizeEntry.memoryGb }
      : undefined;

    await ctx.db.patch("runs", args.runId, {
      status: "booting",
      selectedProvider: args.providerId,
      ...(resources ? { resources } : {}),
    });

    const attemptId = await ctx.db.insert("attempts", {
      runId: args.runId,
      attemptNumber: args.attemptNumber,
      providerId: args.providerId,
      ...(run.size ? { size: run.size } : {}),
      ...(resources ? { resources } : {}),
      status: "booting",
      bootMs: 0,
      execMs: 0,
      costUsd: 0,
      exitCode: null,
      failureClass: null,
      errorMessage: null,
      sandboxRef: null,
      startedAt: now,
      completedAt: null,
    });

    await appendSystemLog(ctx, {
      runId: args.runId,
      attemptId,
      text: `Attempt ${args.attemptNumber}: booting ${args.providerId} sandbox`,
      ts: now,
    });

    return attemptId;
  },
});

export const internalMarkRunning = internalMutation({
  args: {
    runId: v.id("runs"),
    attemptId: v.id("attempts"),
    providerId: providerIdValidator,
    sandboxRef: v.string(),
    bootMs: v.number(),
    ttlDeadlineAt: v.number(),
    skipReaper: v.optional(v.boolean()),
  },
  returns: v.object({
    leaseId: v.id("sandboxLeases"),
    aborted: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const run = await ctx.db.get("runs", args.runId);

    if (
      !run ||
      run.cancelRequestedAt !== null ||
      run.status === "killed" ||
      run.status === "timed_out"
    ) {
      await ensureLeaseCounters(ctx);
      await ctx.db.patch("attempts", args.attemptId, {
        status: "killed",
        sandboxRef: args.sandboxRef,
        bootMs: args.bootMs,
        completedAt: now,
      });

      const leaseId = await ctx.db.insert("sandboxLeases", {
        ownerKind: "attempt",
        runId: args.runId,
        attemptId: args.attemptId,
        providerId: args.providerId,
        sandboxRef: args.sandboxRef,
        status: "killed",
        createdAt: now,
        expiresAt: args.ttlDeadlineAt,
        reapedAt: now,
      });

      await adjustLeaseCounters(ctx, { killed: 1 });

      await appendSystemLog(ctx, {
        runId: args.runId,
        attemptId: args.attemptId,
        text: `Lease killed immediately on boot (${args.sandboxRef})`,
        ts: now,
      });

      return { leaseId, aborted: true };
    }

    await ensureLeaseCounters(ctx);
    await ctx.db.patch("runs", args.runId, {
      status: "running",
      bootMs: run.bootMs + args.bootMs,
    });
    await ctx.db.patch("attempts", args.attemptId, {
      status: "running",
      sandboxRef: args.sandboxRef,
      bootMs: args.bootMs,
    });

    const leaseId = await ctx.db.insert("sandboxLeases", {
      ownerKind: "attempt",
      runId: args.runId,
      attemptId: args.attemptId,
      providerId: args.providerId,
      sandboxRef: args.sandboxRef,
      status: "active",
      createdAt: now,
      expiresAt: args.ttlDeadlineAt,
      reapedAt: null,
    });

    await adjustLeaseCounters(ctx, { active: 1 });

    const provider = await ctx.db
      .query("providers")
      .withIndex("by_providerId", (q) => q.eq("providerId", args.providerId))
      .first();
    if (provider) {
      await ctx.db.patch("providers", provider._id, {
        activeLeases: provider.activeLeases + 1,
      });
    }

    if (!args.skipReaper) {
      await ctx.scheduler.runAt(
        Math.max(now + 100, args.ttlDeadlineAt + LEASE_REAP_BUFFER_MS),
        internal.runs.internalReapExpiredLease,
        {
          leaseId,
          expectedExpiresAt: args.ttlDeadlineAt,
        },
      );
    }

    await appendSystemLog(ctx, {
      runId: args.runId,
      attemptId: args.attemptId,
      text: `Sandbox ready (${args.sandboxRef}) in ${args.bootMs}ms`,
      ts: now,
    });

    return { leaseId, aborted: false };
  },
});

export const internalAppendLogs = internalMutation({
  args: {
    runId: v.id("runs"),
    attemptId: v.id("attempts"),
    chunks: v.array(
      v.object({
        stream: logStreamValidator,
        text: v.string(),
        ts: v.number(),
      }),
    ),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    if (args.chunks.length === 0) return null;

    const lastLog = await ctx.db
      .query("runLogs")
      .withIndex("by_runId_seq", (q) => q.eq("runId", args.runId))
      .order("desc")
      .first();
    let seq = lastLog?.seq ?? 0;

    for (const chunk of args.chunks) {
      await ctx.db.insert("runLogs", {
        runId: args.runId,
        attemptId: args.attemptId,
        seq: ++seq,
        stream: chunk.stream,
        text: chunk.text,
        ts: chunk.ts,
      });
    }
    return null;
  },
});

export const internalCompleteAttempt = internalMutation({
  args: {
    runId: v.id("runs"),
    attemptId: v.id("attempts"),
    providerId: providerIdValidator,
    status: v.union(v.literal("succeeded"), v.literal("failed")),
    bootMs: v.number(),
    execMs: v.number(),
    costUsd: v.number(),
    exitCode: v.union(v.number(), v.null()),
    failureClass: v.union(failureClassValidator, v.null()),
    errorMessage: v.union(v.string(), v.null()),
    finalizeRun: v.boolean(),
    failoverTargetProvider: v.optional(providerIdValidator),
    faultInjected: v.boolean(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const now = Date.now();
    const [run, attempt] = await Promise.all([
      ctx.db.get("runs", args.runId),
      ctx.db.get("attempts", args.attemptId),
    ]);
    if (!run || !attempt) return null;

    const alreadyTerminatedByControl =
      run.status === "killed" ||
      run.status === "timed_out" ||
      attempt.status === "killed" ||
      attempt.status === "timed_out";

    if (alreadyTerminatedByControl) {
      return null;
    }

    await ctx.db.patch("attempts", args.attemptId, {
      status: args.status,
      bootMs: args.bootMs,
      execMs: args.execMs,
      costUsd: args.costUsd,
      exitCode: args.exitCode,
      failureClass: args.failureClass,
      errorMessage: args.errorMessage,
      completedAt: now,
    });

    const allAttempts = await ctx.db
      .query("attempts")
      .withIndex("by_runId", (q) => q.eq("runId", args.runId))
      .take(20);
    const totalBootMs = allAttempts.reduce((sum, item) => sum + item.bootMs, 0);
    const totalExecMs = allAttempts.reduce((sum, item) => sum + item.execMs, 0);
    const totalCostUsd = Number(
      allAttempts.reduce((sum, item) => sum + item.costUsd, 0).toFixed(6),
    );

    if (args.finalizeRun) {
      await ctx.db.patch("runs", args.runId, {
        selectedProvider: args.providerId,
        ...(attempt.resources ? { resources: attempt.resources } : {}),
        status: args.status,
        bootMs: totalBootMs,
        execMs: totalExecMs,
        costUsd: totalCostUsd,
        exitCode: args.exitCode,
        failureClass: args.failureClass,
        errorMessage: args.errorMessage,
        completedAt: now,
      });
    } else if (args.failoverTargetProvider) {
      await ctx.db.patch("runs", args.runId, {
        bootMs: totalBootMs,
        execMs: totalExecMs,
        costUsd: totalCostUsd,
      });
      await appendSystemLog(ctx, {
        runId: args.runId,
        attemptId: args.attemptId,
        text: `Failover: ${args.providerId} failed (${args.errorMessage ?? "infra error"}); switching to ${args.failoverTargetProvider}`,
        ts: now,
      });
    }

    if (args.costUsd > 0 && isRealProvider(args.providerId) && !run.isByok) {
      await recordRealProviderSpend(ctx, {
        costUsd: args.costUsd,
        now,
      });
    }

    const outcome = await recordProviderAttemptOutcome(ctx, {
      providerId: args.providerId,
      succeeded: args.status === "succeeded",
      failureClass: args.failureClass,
      bootMs: args.bootMs,
      execMs: args.execMs,
      now,
      isByok: Boolean(run.isByok),
      faultInjected: args.faultInjected,
    });

    if (outcome.enteredCooldown) {
      await appendSystemLog(ctx, {
        runId: args.runId,
        attemptId: args.attemptId,
        text: `Provider ${args.providerId} entered 60s cooldown after repeated infra failures`,
        ts: now,
      });
    }

    return null;
  },
});

export const internalReleaseLease = internalMutation({
  args: {
    leaseId: v.id("sandboxLeases"),
    runId: v.id("runs"),
    attemptId: v.id("attempts"),
    providerId: providerIdValidator,
    sandboxRef: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const lease = await ctx.db.get("sandboxLeases", args.leaseId);
    if (!lease || lease.status !== "active") {
      return null;
    }

    const now = Date.now();
    await ensureLeaseCounters(ctx);
    await ctx.db.patch("sandboxLeases", args.leaseId, {
      status: "released",
      reapedAt: now,
    });
    await adjustLeaseCounters(ctx, { active: -1, released: 1 });

    const provider = await ctx.db
      .query("providers")
      .withIndex("by_providerId", (q) => q.eq("providerId", args.providerId))
      .first();
    if (provider) {
      await ctx.db.patch("providers", provider._id, {
        activeLeases: Math.max(0, provider.activeLeases - 1),
      });
    }

    await appendSystemLog(ctx, {
      runId: args.runId,
      attemptId: args.attemptId,
      text: `Lease released (${args.sandboxRef})`,
      ts: now,
    });

    return null;
  },
});

export const internalReapExpiredLease = internalMutation({
  args: {
    leaseId: v.id("sandboxLeases"),
    expectedExpiresAt: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const lease = await ctx.db.get("sandboxLeases", args.leaseId);
    if (!lease || lease.status !== "active") {
      return null;
    }

    if (
      args.expectedExpiresAt !== undefined &&
      lease.expiresAt !== args.expectedExpiresAt
    ) {
      return null;
    }

    const now = Date.now();
    await ensureLeaseCounters(ctx);
    await ctx.db.patch("sandboxLeases", args.leaseId, {
      status: "reaped",
      reapedAt: now,
    });
    await adjustLeaseCounters(ctx, { active: -1, reaped: 1 });

    const provider = await ctx.db
      .query("providers")
      .withIndex("by_providerId", (q) => q.eq("providerId", lease.providerId))
      .first();
    if (provider) {
      await ctx.db.patch("providers", provider._id, {
        activeLeases: Math.max(0, provider.activeLeases - 1),
      });
    }

    if (lease.ownerKind === "session" || lease.sessionId !== undefined) {
      const session = lease.sessionId
        ? await ctx.db.get("sessions", lease.sessionId)
        : null;
      const descriptor = PROVIDER_CATALOG.find(
        (item) => item.id === lease.providerId,
      );

      if (session) {
        const isTerminal =
          session.status === "closed" ||
          session.status === "failed" ||
          session.status === "killed" ||
          session.status === "timed_out";

        let estimatedCostUsd = session.costUsd;
        if (!isTerminal && descriptor) {
          estimatedCostUsd = estimateRunCostUsd(
            descriptor,
            Math.max(1_000, now - session.createdAt),
            resolveProviderSizeEntry(
              { providerId: lease.providerId },
              session.size,
            ) ?? undefined,
          );
          await ctx.db.patch("sessions", session._id, {
            status: "timed_out",
            failureClass: null,
            errorMessage: "Session TTL expired and sandbox lease was reaped",
            costUsd: estimatedCostUsd,
            closedAt: now,
          });
        }

        const activeCommandBatches = await Promise.all([
          ctx.db
            .query("sessionCommands")
            .withIndex("by_sessionId_status", (q) =>
              q.eq("sessionId", session._id).eq("status", "queued"),
            )
            .take(20),
          ctx.db
            .query("sessionCommands")
            .withIndex("by_sessionId_status", (q) =>
              q.eq("sessionId", session._id).eq("status", "running"),
            )
            .take(20),
        ]);
        for (const cmd of [
          ...activeCommandBatches[0],
          ...activeCommandBatches[1],
        ]) {
          await ctx.db.patch("sessionCommands", cmd._id, {
            status: "timed_out",
            failureClass: null,
            errorMessage: "Parent session TTL expired",
            completedAt: now,
          });
        }

        const lastSessionLog = await ctx.db
          .query("sessionLogs")
          .withIndex("by_sessionId_seq", (q) => q.eq("sessionId", session._id))
          .order("desc")
          .first();
        await ctx.db.insert("sessionLogs", {
          sessionId: session._id,
          commandId: null,
          seq: (lastSessionLog?.seq ?? 0) + 1,
          stream: "system",
          text: `Lease reaped after TTL expiry (${lease.sandboxRef})`,
          ts: now,
        });

        if (
          !isTerminal &&
          !session.isByok &&
          isRealProvider(lease.providerId) &&
          estimatedCostUsd > 0
        ) {
          await recordRealSessionSpend(ctx, {
            costUsd: estimatedCostUsd,
            now,
            isDemoUi: session.source === "ui" && !session.apiKeyId,
          });
        }

        if (!session.isByok) {
          await killRetrier.run(ctx, internal.runner.killSandbox, {
            providerId: lease.providerId,
            sandboxRef: lease.sandboxRef,
          });
        }
      }

      return null;
    }

    const attempt = lease.attemptId
      ? await ctx.db.get("attempts", lease.attemptId)
      : null;
    const run = lease.runId ? await ctx.db.get("runs", lease.runId) : null;

    let reapCostUsd = 0;
    if (attempt && !isTerminalAttemptStatus(attempt.status)) {
      const elapsedMs = Math.max(1_000, now - attempt.startedAt);
      const descriptor = PROVIDER_CATALOG.find(
        (item) => item.id === attempt.providerId,
      );
      const sizeEntry = run?.size
        ? descriptor?.sizeTable.sizes[run.size]
        : undefined;
      reapCostUsd =
        attempt.costUsd > 0
          ? attempt.costUsd
          : descriptor
            ? estimateRunCostUsd(descriptor, elapsedMs, sizeEntry)
            : 0;
      await ctx.db.patch("attempts", attempt._id, {
        status: "timed_out",
        costUsd: reapCostUsd,
        failureClass: "infra",
        errorMessage: "Sandbox lease TTL expired and was reaped",
        completedAt: now,
      });
    }

    if (run && !isTerminalRunStatus(run.status)) {
      const nextRunCost = Number(((run.costUsd || 0) + reapCostUsd).toFixed(6));
      await ctx.db.patch("runs", run._id, {
        status: "timed_out",
        costUsd: nextRunCost,
        failureClass: "infra",
        errorMessage: "Sandbox lease TTL expired and was reaped",
        completedAt: now,
      });
    }

    if (!run?.isByok && isRealProvider(lease.providerId) && reapCostUsd > 0) {
      await recordRealProviderSpend(ctx, {
        costUsd: reapCostUsd,
        now,
      });
    }

    if (lease.runId) {
      await appendSystemLog(ctx, {
        runId: lease.runId,
        attemptId: lease.attemptId ?? null,
        text: `Lease reaped after TTL expiry (${lease.sandboxRef})`,
        ts: now,
      });
    }

    if (!run?.isByok) {
      await killRetrier.run(ctx, internal.runner.killSandbox, {
        providerId: lease.providerId,
        sandboxRef: lease.sandboxRef,
      });
    }

    return null;
  },
});
