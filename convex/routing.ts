import { ConvexError, v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import {
  internalQuery,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import {
  getSessionMaxTtlSeconds,
  isRealProvider,
  readBudgetTrippedInQuery,
  readSessionBudgetTrippedInQuery,
} from "./guardrails";
import {
  DEFAULT_WORKSPACE_KEY,
  requireOwnerId,
  resolveOwnerId,
  resolveWorkspaceKey,
} from "./ownership";
import type { ProviderId, SandboxSize } from "./providers/adapter";
import {
  isProviderConfigured,
  isVisibleProvider,
  withCatalogDescriptor,
} from "./providers/registry";
import {
  DEFAULT_QUICK_FALLBACK_MS,
  DEFAULT_ROUTING_CHAIN,
  computePlan,
  computeRoutePreview,
  isProviderSizeSupported,
  requiresByokOnWebsite,
  type RoutingPolicyConfig,
  type RoutingProviderSnapshot,
  type CapabilitiesUnsupported,
  type ImageUnsupported,
  type SizeUnsupported,
} from "./routing/engine";
import {
  planKindValidator,
  planResultValidator,
  providerIdValidator,
  requireValidator,
  routePreviewValidator,
  routingPolicyViewValidator,
  routingStrategyValidator,
  sandboxSizeValidator,
} from "./validators";

type WebsiteSizeCheck<T> = {
  source: "ui" | "sdk";
  size?: SandboxSize;
  pool: T[];
  byokProviders?: ProviderId[];
  pinnedProvider?: ProviderId | null;
};

function sizeRequiresByokMessage(size?: SandboxSize): string {
  return `Sandbox size "${size}" requires BYOK credentials on the website`;
}

/**
 * Above SHARED_KEY_MAX_SIZE only configured local or visitor-funded
 * Providers can run. Keep the visitor's BYOK pool for an unsupported pin
 * so the caller reports 422 `size_unsupported` instead of 403.
 */
export function websiteSizePool<
  T extends Pick<
    RoutingProviderSnapshot,
    "providerId" | "sizeTable" | "status"
  >,
>(check: WebsiteSizeCheck<T>): T[] | null {
  if (check.source !== "ui" || !requiresByokOnWebsite(check.size)) {
    return check.pool;
  }
  const byokSet = new Set<ProviderId>(check.byokProviders ?? []);
  const fitting = check.pool.filter(
    (provider) =>
      (isRealProvider(provider.providerId)
        ? byokSet.has(provider.providerId)
        : provider.status !== "unconfigured") &&
      isProviderSizeSupported(provider, check.size),
  );
  if (fitting.length === 0) {
    return null;
  }
  const pinned = check.pinnedProvider;
  if (!pinned || fitting.some((provider) => provider.providerId === pinned)) {
    return fitting;
  }
  return byokSet.has(pinned)
    ? check.pool.filter((provider) => byokSet.has(provider.providerId))
    : null;
}

/** Like `websiteSizePool`, but throws 403 `size_requires_byok` when no BYOK Provider is left. */
export function assertWebsiteSizeAllowed<
  T extends Pick<
    RoutingProviderSnapshot,
    "providerId" | "sizeTable" | "status"
  >,
>(check: WebsiteSizeCheck<T>): T[] {
  const pool = websiteSizePool(check);
  if (!pool) {
    throw new ConvexError({
      code: "size_requires_byok",
      message: sizeRequiresByokMessage(check.size),
    });
  }
  return pool;
}

/** Wraps a size check failure in the 422 `size_unsupported` error. */
export function sizeUnsupportedError(found: SizeUnsupported) {
  return new ConvexError({
    code: "size_unsupported",
    message: found.message,
    details: found.details,
  });
}

/** Wraps an image check failure in the 422 `image_unsupported` error. */
export function imageUnsupportedError(found: ImageUnsupported) {
  return new ConvexError({
    code: "image_unsupported",
    message: found.message,
    details: found.details,
  });
}

/** Wraps a capability check failure in the 422 `capabilities_unsupported` error. */
export function capabilitiesUnsupportedError(found: CapabilitiesUnsupported) {
  return new ConvexError({
    code: "capabilities_unsupported",
    message: found.message,
    details: found.details,
  });
}

const MIN_QUICK_FALLBACK_MS = 1_500;
const MAX_QUICK_FALLBACK_MS = 30_000;

export async function loadWorkspacePolicy(
  ctx: QueryCtx | MutationCtx,
  workspaceKey: string,
): Promise<Doc<"routingPolicies"> | null> {
  const scoped = await ctx.db
    .query("routingPolicies")
    .withIndex("by_workspaceKey", (q) => q.eq("workspaceKey", workspaceKey))
    .first();
  if (scoped || workspaceKey === DEFAULT_WORKSPACE_KEY) {
    return scoped;
  }
  return await ctx.db
    .query("routingPolicies")
    .withIndex("by_workspaceKey", (q) =>
      q.eq("workspaceKey", DEFAULT_WORKSPACE_KEY),
    )
    .first();
}

export function normalizePolicyChain(chain: ProviderId[]): ProviderId[] {
  const deduped: ProviderId[] = [];
  for (const id of chain) {
    if (!deduped.includes(id)) {
      deduped.push(id);
    }
  }
  for (const id of DEFAULT_ROUTING_CHAIN) {
    if (!deduped.includes(id)) {
      deduped.push(id);
    }
  }
  return deduped;
}

export async function upsertWorkspacePolicy(
  ctx: MutationCtx,
  args: {
    workspaceKey: string;
    strategy: RoutingPolicyConfig["strategy"];
    chain: ProviderId[];
    quickFallbackMs: number;
  },
) {
  if (args.workspaceKey === DEFAULT_WORKSPACE_KEY) {
    throw new ConvexError({
      code: "forbidden",
      message: "Cannot overwrite the global default routing policy",
    });
  }
  const now = Date.now();
  const existing = await ctx.db
    .query("routingPolicies")
    .withIndex("by_workspaceKey", (q) =>
      q.eq("workspaceKey", args.workspaceKey),
    )
    .first();

  if (existing) {
    await ctx.db.patch("routingPolicies", existing._id, {
      strategy: args.strategy,
      chain: args.chain,
      quickFallbackMs: args.quickFallbackMs,
      updatedAt: now,
    });
  } else {
    await ctx.db.insert("routingPolicies", {
      workspaceKey: args.workspaceKey,
      strategy: args.strategy,
      chain: args.chain,
      quickFallbackMs: args.quickFallbackMs,
      updatedAt: now,
    });
  }

  return {
    strategy: args.strategy,
    chain: args.chain.filter(isVisiblePolicyProvider),
    quickFallbackMs: args.quickFallbackMs,
    updatedAt: now,
  };
}

// Keep the stored chain complete, but omit disabled local Providers from the UI.
function isVisiblePolicyProvider(id: ProviderId) {
  return isRealProvider(id) || isProviderConfigured(id);
}

export const getRoutingPolicy = query({
  args: {
    ownerSecret: v.optional(v.string()),
  },
  returns: routingPolicyViewValidator,
  handler: async (ctx, args) => {
    const ownerId = await resolveOwnerId(ctx, args.ownerSecret);
    const workspaceKey = resolveWorkspaceKey(ownerId);
    const existing = await loadWorkspacePolicy(ctx, workspaceKey);
    if (!existing) {
      return {
        strategy: "failover_chain" as const,
        chain: DEFAULT_ROUTING_CHAIN.filter(isVisiblePolicyProvider),
        quickFallbackMs: DEFAULT_QUICK_FALLBACK_MS,
        updatedAt: 0,
      };
    }

    return {
      strategy: existing.strategy,
      chain: normalizePolicyChain(existing.chain).filter(
        isVisiblePolicyProvider,
      ),
      quickFallbackMs: existing.quickFallbackMs,
      updatedAt: existing.updatedAt,
    };
  },
});

export const updateRoutingPolicy = mutation({
  args: {
    strategy: routingStrategyValidator,
    chain: v.array(providerIdValidator),
    quickFallbackMs: v.number(),
    ownerSecret: v.optional(v.string()),
  },
  returns: routingPolicyViewValidator,
  handler: async (ctx, args) => {
    const ownerId = await requireOwnerId(ctx, args.ownerSecret);
    const workspaceKey = resolveWorkspaceKey(ownerId);

    const dedupedChain: ProviderId[] = [];
    for (const id of args.chain) {
      if (!dedupedChain.includes(id)) {
        dedupedChain.push(id);
      }
    }
    const finalChain =
      dedupedChain.length > 0 ? dedupedChain : [...DEFAULT_ROUTING_CHAIN];
    const rawFallbackMs = Number.isFinite(args.quickFallbackMs)
      ? Math.round(args.quickFallbackMs)
      : DEFAULT_QUICK_FALLBACK_MS;
    const quickFallbackMs = Math.min(
      Math.max(rawFallbackMs, MIN_QUICK_FALLBACK_MS),
      MAX_QUICK_FALLBACK_MS,
    );

    return await upsertWorkspacePolicy(ctx, {
      workspaceKey,
      strategy: args.strategy,
      chain: finalChain,
      quickFallbackMs,
    });
  },
});

async function computeWorkspaceRoutePreview(
  ctx: QueryCtx,
  args: {
    workspaceKey: string;
    pinnedProvider?: ProviderId | null;
    policyOverride?: "fastest" | "cheapest" | "failover_chain";
    size?: SandboxSize;
    expectedSeconds?: number;
    byokProviders?: ProviderId[];
    dayKey?: string;
    source: "ui" | "sdk";
  },
) {
  const [providers, storedPolicy, budgetExhaustedForReal] = await Promise.all([
    ctx.db
      .query("providers")
      .withIndex("by_providerId")
      .take(20)
      .then(withCatalogDescriptor),
    loadWorkspacePolicy(ctx, args.workspaceKey),
    readBudgetTrippedInQuery(ctx, args.dayKey),
  ]);

  const policy: RoutingPolicyConfig = {
    strategy: args.policyOverride ?? storedPolicy?.strategy ?? "failover_chain",
    chain: storedPolicy
      ? normalizePolicyChain(storedPolicy.chain)
      : [...DEFAULT_ROUTING_CHAIN],
    quickFallbackMs: storedPolicy?.quickFallbackMs ?? DEFAULT_QUICK_FALLBACK_MS,
  };

  const expectedSeconds =
    args.expectedSeconds !== undefined && Number.isFinite(args.expectedSeconds)
      ? args.expectedSeconds
      : 5;

  const byokProviders = args.byokProviders?.filter(isRealProvider);
  const routingProviders = websiteSizePool({
    source: args.source,
    size: args.size,
    pool: providers,
    byokProviders,
    pinnedProvider: args.pinnedProvider,
  });
  if (!routingProviders) {
    return {
      providerId: null,
      providerName: null,
      strategy: args.pinnedProvider ? ("pinned" as const) : policy.strategy,
      size: args.size,
      resources: null,
      estimatedCostUsd: 0,
      expectedBootMs: 0,
      expectedTotalMs: 0,
      quickFallbackMs: null,
      candidates: [],
      reason: sizeRequiresByokMessage(args.size),
    };
  }

  return computeRoutePreview({
    providers: routingProviders,
    policy,
    pinnedProvider: args.pinnedProvider ?? null,
    size: args.size,
    expectedSeconds,
    byokProviders,
    budgetExhaustedForReal,
  });
}

export const getRoutePreview = query({
  args: {
    pinnedProvider: v.optional(v.union(providerIdValidator, v.null())),
    policyOverride: v.optional(routingStrategyValidator),
    size: v.optional(sandboxSizeValidator),
    expectedSeconds: v.optional(v.number()),
    byokProviders: v.optional(v.array(providerIdValidator)),
    dayKey: v.optional(v.string()),
    ownerSecret: v.optional(v.string()),
  },
  returns: routePreviewValidator,
  handler: async (ctx, args) => {
    const ownerId = await resolveOwnerId(ctx, args.ownerSecret);
    return await computeWorkspaceRoutePreview(ctx, {
      workspaceKey: resolveWorkspaceKey(ownerId),
      pinnedProvider: args.pinnedProvider,
      policyOverride: args.policyOverride,
      size: args.size,
      expectedSeconds: args.expectedSeconds,
      byokProviders: args.byokProviders,
      dayKey: args.dayKey,
      source: "ui",
    });
  },
});

export const internalGetPlan = internalQuery({
  args: {
    workspaceKey: v.optional(v.string()),
    kind: planKindValidator,
    pinnedProvider: v.optional(v.union(providerIdValidator, v.null())),
    raceProviders: v.optional(v.array(providerIdValidator)),
    policyOverride: v.optional(routingStrategyValidator),
    size: v.optional(sandboxSizeValidator),
    image: v.optional(v.string()),
    require: v.optional(requireValidator),
    ttlSeconds: v.optional(v.number()),
    expectedSeconds: v.optional(v.number()),
    byokProviders: v.optional(v.array(providerIdValidator)),
    /** Route only to `byokProviders`, as Runs and Sessions with BYOK headers, or Sessions on a `sessions:demo` key, do. */
    byokOnly: v.optional(v.boolean()),
    dayKey: v.optional(v.string()),
  },
  returns: planResultValidator,
  handler: async (ctx, args) => {
    const workspaceKey = args.workspaceKey ?? DEFAULT_WORKSPACE_KEY;
    const [providers, storedPolicy, budgetTripped] = await Promise.all([
      ctx.db
        .query("providers")
        .withIndex("by_providerId")
        .take(20)
        .then(withCatalogDescriptor),
      loadWorkspacePolicy(ctx, workspaceKey),
      args.kind === "session"
        ? readSessionBudgetTrippedInQuery(ctx, args.dayKey)
        : readBudgetTrippedInQuery(ctx, args.dayKey),
    ]);
    const policy: RoutingPolicyConfig = {
      strategy:
        args.policyOverride ?? storedPolicy?.strategy ?? "failover_chain",
      chain: storedPolicy
        ? normalizePolicyChain(storedPolicy.chain)
        : [...DEFAULT_ROUTING_CHAIN],
      quickFallbackMs:
        storedPolicy?.quickFallbackMs ?? DEFAULT_QUICK_FALLBACK_MS,
    };
    return computePlan({
      kind: args.kind,
      // Keep explicit pins and Race lanes so the Plan can explain their rejection.
      providers: providers.filter(
        (p) =>
          isVisibleProvider(p) ||
          p.providerId === args.pinnedProvider ||
          args.raceProviders?.includes(p.providerId),
      ),
      policy,
      pinnedProvider: args.pinnedProvider ?? null,
      ...(args.kind === "race"
        ? { raceProviders: args.raceProviders ?? [] }
        : {}),
      size: args.size,
      image: args.image,
      require: args.require,
      expectedSeconds: args.expectedSeconds,
      byokProviders: args.byokProviders?.filter(isRealProvider),
      byokOnly: args.byokOnly,
      // Sessions are gated by the Session daily budget; Runs and Races by the Run budget.
      budgetExhaustedForReal: budgetTripped,
      ttlSeconds: args.ttlSeconds,
      maxTtlSeconds: getSessionMaxTtlSeconds(),
    });
  },
});

export const internalGetRoutePreview = internalQuery({
  args: {
    workspaceKey: v.optional(v.string()),
    pinnedProvider: v.optional(v.union(providerIdValidator, v.null())),
    policyOverride: v.optional(routingStrategyValidator),
    size: v.optional(sandboxSizeValidator),
    expectedSeconds: v.optional(v.number()),
    byokProviders: v.optional(v.array(providerIdValidator)),
    dayKey: v.optional(v.string()),
  },
  returns: routePreviewValidator,
  handler: async (ctx, args) => {
    return await computeWorkspaceRoutePreview(ctx, {
      workspaceKey: args.workspaceKey ?? DEFAULT_WORKSPACE_KEY,
      pinnedProvider: args.pinnedProvider,
      policyOverride: args.policyOverride,
      size: args.size,
      expectedSeconds: args.expectedSeconds,
      byokProviders: args.byokProviders,
      dayKey: args.dayKey,
      source: "sdk",
    });
  },
});
