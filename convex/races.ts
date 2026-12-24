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
  isRealProvider,
  uiRunRateKey,
} from "./guardrails";
import {
  canViewResource,
  mergeVisibleByCreatedAt,
  requireOwnerId,
  resolveOwnerId,
  resolveWorkspaceKey,
  toPublicRace,
  toPublicRun,
  type ResourceVisibility,
} from "./ownership";
import type { Capability, ProviderId, SandboxSize } from "./providers/adapter";
import { withCatalogDescriptor } from "./providers/registry";
import {
  assertWebsiteSizeAllowed,
  sizeUnsupportedError,
  capabilitiesUnsupportedError,
  upsertWorkspacePolicy,
} from "./routing";
import {
  DEFAULT_QUICK_FALLBACK_MS,
  DEFAULT_ROUTING_CHAIN,
  findCapabilitiesUnsupported,
  findSizeUnsupported,
  narrowPoolBySizeAndImage,
  normalizeRequire,
  resolveProviderSizeEntry,
  sameRequire,
  sameSize,
  toResources,
} from "./routing/engine";
import {
  providerIdValidator,
  publicRaceDetailValidator,
  publicRaceSummaryValidator,
  raceDetailValidator,
  resourceVisibilityValidator,
  routingPolicyViewValidator,
  routingStrategyValidator,
  runtimeValidator,
  requireValidator,
  sandboxSizeValidator,
} from "./validators";

function isActiveStatus(status: Doc<"runs">["status"]): boolean {
  return status === "queued" || status === "booting" || status === "running";
}

function compareBySpeed(a: Doc<"runs">, b: Doc<"runs">): number {
  const totalA = a.bootMs + a.execMs;
  const totalB = b.bootMs + b.execMs;
  if (totalA !== totalB) return totalA - totalB;
  if (a.costUsd !== b.costUsd) return a.costUsd - b.costUsd;
  return (a.selectedProvider ?? "").localeCompare(b.selectedProvider ?? "");
}

function compareByCost(a: Doc<"runs">, b: Doc<"runs">): number {
  if (a.costUsd !== b.costUsd) return a.costUsd - b.costUsd;
  const totalA = a.bootMs + a.execMs;
  const totalB = b.bootMs + b.execMs;
  if (totalA !== totalB) return totalA - totalB;
  return (a.selectedProvider ?? "").localeCompare(b.selectedProvider ?? "");
}

export function summarizeRaceRuns(
  race: Doc<"races">,
  childRuns: Doc<"runs">[],
) {
  const hasActive = childRuns.some((run) => isActiveStatus(run.status));
  const succeeded = childRuns.filter((run) => run.status === "succeeded");
  const completedCount = childRuns.filter(
    (run) => !isActiveStatus(run.status),
  ).length;

  const status: "running" | "completed" | "failed" = hasActive
    ? "running"
    : succeeded.length > 0
      ? "completed"
      : "failed";

  let fastestRun: Doc<"runs"> | null = null;
  let cheapestRun: Doc<"runs"> | null = null;

  if (succeeded.length > 0) {
    fastestRun = [...succeeded].sort(compareBySpeed)[0] ?? null;
    cheapestRun = [...succeeded].sort(compareByCost)[0] ?? null;
  }

  return {
    race,
    status,
    fastestRunId: fastestRun?._id ?? null,
    fastestProviderId:
      fastestRun?.selectedProvider ?? fastestRun?.pinnedProvider ?? null,
    cheapestRunId: cheapestRun?._id ?? null,
    cheapestProviderId:
      cheapestRun?.selectedProvider ?? cheapestRun?.pinnedProvider ?? null,
    completedCount,
    totalCount: childRuns.length,
  };
}

async function submitRaceCore(
  ctx: MutationCtx,
  args: {
    source: "ui" | "sdk";
    ownerId?: string | null;
    apiKeyId?: Id<"apiKeys">;
    visibility: ResourceVisibility;
    command: string;
    runtime: "bash" | "python" | "node";
    size?: SandboxSize;
    require?: Capability[];
    providerIds: ProviderId[];
    presetId?: string | null;
    timeoutSeconds?: number;
    scopeKey: string;
  },
): Promise<{ raceId: Id<"races">; runIds: Id<"runs">[] }> {
  const command = args.command.trim();
  if (!command) {
    throw new ConvexError({
      code: "bad_request",
      message: "Command cannot be empty",
    });
  }

  const uniqueProviders: ProviderId[] = [];
  for (const providerId of args.providerIds) {
    if (!uniqueProviders.includes(providerId)) {
      uniqueProviders.push(providerId);
    }
  }

  if (uniqueProviders.length < 2 || uniqueProviders.length > 4) {
    throw new ConvexError({
      code: "bad_request",
      message: "A race requires between 2 and 4 distinct providers",
    });
  }

  const seededProviders = await ctx.db
    .query("providers")
    .withIndex("by_providerId")
    .take(20);
  const catalogProviders = withCatalogDescriptor(seededProviders);
  const byId = new Map(seededProviders.map((p) => [p.providerId, p]));

  const laneProviders = uniqueProviders.map((providerId) => {
    const provider = byId.get(providerId);
    if (!provider) {
      throw new ConvexError({
        code: "bad_request",
        message: `Provider "${providerId}" is not seeded yet`,
      });
    }
    if (provider.status === "unconfigured") {
      throw new ConvexError({
        code: "no_provider",
        message: `Provider "${provider.name}" is not configured`,
      });
    }
    return provider;
  });

  // Website Races always use shared keys, so no BYOK Provider is left for
  // sizes above SHARED_KEY_MAX_SIZE.
  assertWebsiteSizeAllowed({
    source: args.source,
    size: args.size,
    pool: laneProviders,
  });
  const unsupportedLane = findSizeUnsupported({
    pool: seededProviders,
    size: args.size,
    pinned: uniqueProviders,
  });
  if (unsupportedLane) {
    throw sizeUnsupportedError(unsupportedLane);
  }
  // Size and capability filters combine, so capabilities are checked over the Providers that take the size.
  const unsupportedCapabilityLane = findCapabilitiesUnsupported({
    pool: narrowPoolBySizeAndImage(catalogProviders, { size: args.size }),
    require: args.require,
    pinned: uniqueProviders,
    detailsPool: catalogProviders,
  });
  if (unsupportedCapabilityLane) {
    throw capabilitiesUnsupportedError(unsupportedCapabilityLane);
  }

  const now = Date.now();
  const realCount = uniqueProviders.filter((id) => isRealProvider(id)).length;
  if (realCount > 0) {
    await enforceSharedRealGuardrails(ctx, {
      source: args.source,
      scopeKey: args.scopeKey,
      realRunCount: realCount,
      now,
    });
  }

  const timeoutMs = clampTimeoutSeconds(args.timeoutSeconds) * 1000;
  const requireField = normalizeRequire(args.require)
    ? { require: normalizeRequire(args.require) }
    : {};
  const raceId = await ctx.db.insert("races", {
    source: args.source,
    ...(args.ownerId ? { ownerId: args.ownerId } : {}),
    ...(args.apiKeyId ? { apiKeyId: args.apiKeyId } : {}),
    visibility: args.visibility,
    command,
    runtime: args.runtime,
    ...(args.size ? { size: args.size } : {}),
    ...requireField,
    presetId: args.presetId ?? null,
    providerIds: uniqueProviders,
    runIds: [],
    createdAt: now,
  });

  const runIds: Id<"runs">[] = [];
  for (const provider of laneProviders) {
    const { providerId } = provider;
    const sizeEntry = args.size
      ? resolveProviderSizeEntry(provider, args.size)
      : null;
    const runId = await ctx.db.insert("runs", {
      source: args.source,
      ...(args.ownerId ? { ownerId: args.ownerId } : {}),
      ...(args.apiKeyId ? { apiKeyId: args.apiKeyId } : {}),
      visibility: args.visibility,
      command,
      runtime: args.runtime,
      ...(args.size ? { size: args.size } : {}),
      ...requireField,
      ...(sizeEntry ? { resources: toResources(sizeEntry) } : {}),
      policyUsed: "race",
      pinnedProvider: providerId,
      selectedProvider: providerId,
      raceId: String(raceId),
      isByok: false,
      status: "queued",
      bootMs: 0,
      execMs: 0,
      costUsd: 0,
      exitCode: null,
      failureClass: null,
      errorMessage: null,
      cancelRequestedAt: null,
      ttlDeadlineAt: now + timeoutMs,
      createdAt: now,
      completedAt: null,
    });

    await ctx.db.insert("runLogs", {
      runId,
      attemptId: null,
      seq: 1,
      stream: "system",
      text: `Queued for race lane (${providerId})`,
      ts: now,
    });

    await ctx.scheduler.runAfter(0, internal.runner.executeRun, {
      runId,
      candidateProviders: [providerId],
      quickFallbackMs: null,
    });

    runIds.push(runId);
  }

  await ctx.db.patch("races", raceId, { runIds });
  return { raceId, runIds };
}

async function readRaceDetailHelper(ctx: QueryCtx, raceId: Id<"races">) {
  const race = await ctx.db.get("races", raceId);
  if (!race) return null;

  const laneResults = await Promise.all(
    race.runIds.map(async (runId) => {
      const run = await ctx.db.get("runs", runId);
      if (!run) return null;

      const [attempts, logs, leases] = await Promise.all([
        ctx.db
          .query("attempts")
          .withIndex("by_runId", (q) => q.eq("runId", runId))
          .take(10),
        ctx.db
          .query("runLogs")
          .withIndex("by_runId_seq", (q) => q.eq("runId", runId))
          .take(250),
        ctx.db
          .query("sandboxLeases")
          .withIndex("by_runId", (q) => q.eq("runId", runId))
          .take(10),
      ]);

      return { run, attempts, logs, leases };
    }),
  );

  const lanes = laneResults.filter(
    (lane): lane is NonNullable<typeof lane> => lane !== null,
  );
  const summary = summarizeRaceRuns(
    race,
    lanes.map((lane) => lane.run),
  );

  return {
    ...summary,
    lanes,
  };
}

export const submitRace = mutation({
  args: {
    command: v.string(),
    runtime: runtimeValidator,
    size: v.optional(sandboxSizeValidator),
    providerIds: v.array(providerIdValidator),
    presetId: v.optional(v.union(v.string(), v.null())),
    timeoutSeconds: v.optional(v.number()),
    ownerSecret: v.optional(v.string()),
    visibility: v.optional(resourceVisibilityValidator),
  },
  returns: v.id("races"),
  handler: async (ctx, args) => {
    const ownerId = await resolveOwnerId(ctx, args.ownerSecret);
    const result = await submitRaceCore(ctx, {
      source: "ui",
      ownerId,
      visibility: args.visibility ?? "public",
      command: args.command,
      runtime: args.runtime,
      size: args.size,
      providerIds: args.providerIds,
      presetId: args.presetId,
      timeoutSeconds: args.timeoutSeconds,
      scopeKey: uiRunRateKey(ownerId),
    });
    return result.raceId;
  },
});

export const internalSubmitSdkRace = internalMutation({
  args: {
    apiKeyId: v.id("apiKeys"),
    ownerId: v.string(),
    visibility: v.optional(resourceVisibilityValidator),
    idempotencyKey: v.optional(v.string()),
    command: v.string(),
    runtime: runtimeValidator,
    size: v.optional(sandboxSizeValidator),
    require: v.optional(requireValidator),
    providerIds: v.array(providerIdValidator),
    presetId: v.optional(v.union(v.string(), v.null())),
    timeoutSeconds: v.optional(v.number()),
  },
  returns: v.object({
    raceId: v.id("races"),
    runIds: v.array(v.id("runs")),
    deduplicated: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const trimmedKey = args.idempotencyKey?.trim();
    if (trimmedKey) {
      const existingRecord = await ctx.db
        .query("idempotencyRecords")
        .withIndex("by_scope", (q) =>
          q
            .eq("apiKeyId", args.apiKeyId)
            .eq("endpoint", "POST /v1/races")
            .eq("idempotencyKey", trimmedKey),
        )
        .first();
      if (existingRecord) {
        const existingRaceId = ctx.db.normalizeId(
          "races",
          existingRecord.resourceId,
        );
        const existingRace = existingRaceId
          ? await ctx.db.get("races", existingRaceId)
          : null;
        if (existingRaceId && existingRace) {
          if (!sameSize(existingRace.size, args.size)) {
            throw new ConvexError({
              code: "idempotency_conflict",
              message: `Idempotency key "${trimmedKey}" was already used with a different size`,
            });
          }
          if (!sameRequire(existingRace.require, args.require)) {
            throw new ConvexError({
              code: "idempotency_conflict",
              message: `Idempotency key "${trimmedKey}" was already used with different required capabilities`,
            });
          }
          return {
            raceId: existingRaceId,
            runIds: existingRace.runIds,
            deduplicated: true,
          };
        }
      }
    }

    const created = await submitRaceCore(ctx, {
      source: "sdk",
      ownerId: args.ownerId,
      apiKeyId: args.apiKeyId,
      visibility: args.visibility ?? "private",
      command: args.command,
      runtime: args.runtime,
      size: args.size,
      require: args.require,
      providerIds: args.providerIds,
      presetId: args.presetId,
      timeoutSeconds: args.timeoutSeconds,
      scopeKey: `sdk:${args.apiKeyId}`,
    });

    if (trimmedKey) {
      await ctx.db.insert("idempotencyRecords", {
        apiKeyId: args.apiKeyId,
        endpoint: "POST /v1/races",
        idempotencyKey: trimmedKey,
        resourceId: String(created.raceId),
        createdAt: Date.now(),
      });
    }

    return {
      raceId: created.raceId,
      runIds: created.runIds,
      deduplicated: false,
    };
  },
});

export const listRaces = query({
  args: {
    limit: v.optional(v.number()),
    ownerSecret: v.optional(v.string()),
  },
  returns: v.array(publicRaceSummaryValidator),
  handler: async (ctx, args) => {
    const rawLimit =
      args.limit !== undefined && Number.isFinite(args.limit)
        ? Math.round(args.limit)
        : 12;
    const bounded = Math.min(Math.max(rawLimit, 1), 50);
    const viewerOwnerId = await resolveOwnerId(ctx, args.ownerSecret);

    const [publicRaces, ownedRaces] = await Promise.all([
      ctx.db
        .query("races")
        .withIndex("by_visibility_createdAt", (q) =>
          q.eq("visibility", "public"),
        )
        .order("desc")
        .take(bounded),
      viewerOwnerId
        ? ctx.db
            .query("races")
            .withIndex("by_ownerId_createdAt", (q) =>
              q.eq("ownerId", viewerOwnerId),
            )
            .order("desc")
            .take(bounded)
        : Promise.resolve([]),
    ]);

    const races = mergeVisibleByCreatedAt(publicRaces, ownedRaces, bounded);

    return await Promise.all(
      races.map(async (race) => {
        const fetched = await Promise.all(
          race.runIds.map((runId) => ctx.db.get("runs", runId)),
        );
        const childRuns = fetched.filter(
          (doc): doc is Doc<"runs"> => doc !== null,
        );
        const summary = summarizeRaceRuns(race, childRuns);
        return {
          ...summary,
          race: toPublicRace(summary.race, viewerOwnerId),
        };
      }),
    );
  },
});

export const getRaceDetail = query({
  args: {
    raceId: v.id("races"),
    ownerSecret: v.optional(v.string()),
  },
  returns: v.union(publicRaceDetailValidator, v.null()),
  handler: async (ctx, args) => {
    const [detail, viewerOwnerId] = await Promise.all([
      readRaceDetailHelper(ctx, args.raceId),
      resolveOwnerId(ctx, args.ownerSecret),
    ]);
    if (!detail || !canViewResource(detail.race, viewerOwnerId)) {
      return null;
    }
    return {
      ...detail,
      race: toPublicRace(detail.race, viewerOwnerId),
      lanes: detail.lanes.map((lane) => ({
        ...lane,
        run: toPublicRun(lane.run, viewerOwnerId),
      })),
    };
  },
});

export const internalGetRaceDetailByStringId = internalQuery({
  args: { raceId: v.string() },
  returns: v.union(raceDetailValidator, v.null()),
  handler: async (ctx, args) => {
    const normalized = ctx.db.normalizeId("races", args.raceId);
    if (!normalized) return null;
    return await readRaceDetailHelper(ctx, normalized);
  },
});

export const promoteRacePolicy = mutation({
  args: {
    raceId: v.id("races"),
    strategy: routingStrategyValidator,
    ownerSecret: v.optional(v.string()),
  },
  returns: routingPolicyViewValidator,
  handler: async (ctx, args) => {
    const callerOwnerId = await requireOwnerId(ctx, args.ownerSecret);
    const race = await ctx.db.get("races", args.raceId);
    if (!race || !canViewResource(race, callerOwnerId)) {
      throw new ConvexError({ code: "not_found", message: "Race not found" });
    }

    const fetched = await Promise.all(
      race.runIds.map((runId) => ctx.db.get("runs", runId)),
    );
    const childRuns = fetched.filter((doc): doc is Doc<"runs"> => doc !== null);
    const succeeded = childRuns.filter((run) => run.status === "succeeded");

    const sortedSucceeded = [...succeeded].sort(
      args.strategy === "cheapest" ? compareByCost : compareBySpeed,
    );

    const nextChain: ProviderId[] = [];
    for (const run of sortedSucceeded) {
      const providerId = run.selectedProvider ?? run.pinnedProvider;
      if (providerId && !nextChain.includes(providerId)) {
        nextChain.push(providerId);
      }
    }
    for (const providerId of race.providerIds) {
      if (!nextChain.includes(providerId)) {
        nextChain.push(providerId);
      }
    }
    for (const providerId of DEFAULT_ROUTING_CHAIN) {
      if (!nextChain.includes(providerId)) {
        nextChain.push(providerId);
      }
    }

    const workspaceKey = resolveWorkspaceKey(callerOwnerId);
    const existingPolicy = await ctx.db
      .query("routingPolicies")
      .withIndex("by_workspaceKey", (q) => q.eq("workspaceKey", workspaceKey))
      .first();

    const quickFallbackMs =
      existingPolicy?.quickFallbackMs ?? DEFAULT_QUICK_FALLBACK_MS;

    return await upsertWorkspacePolicy(ctx, {
      workspaceKey,
      strategy: args.strategy,
      chain: nextChain,
      quickFallbackMs,
    });
  },
});
