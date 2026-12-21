import { ConvexError, v } from "convex/values";
import type { Doc } from "./_generated/dataModel";
import {
  internalQuery,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { readBudgetTrippedInQuery } from "./guardrails";
import {
  DEFAULT_WORKSPACE_KEY,
  requireOwnerId,
  resolveOwnerId,
  resolveWorkspaceKey,
} from "./ownership";
import type { ProviderId, SandboxSize } from "./providers/adapter";
import { withCatalogPricing } from "./providers/registry";
import {
  DEFAULT_QUICK_FALLBACK_MS,
  DEFAULT_ROUTING_CHAIN,
  computeRoutePreview,
  type RoutingPolicyConfig,
} from "./routing/engine";
import {
  providerIdValidator,
  routePreviewValidator,
  routingPolicyViewValidator,
  routingStrategyValidator,
  sandboxSizeValidator,
} from "./validators";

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
    chain: args.chain,
    quickFallbackMs: args.quickFallbackMs,
    updatedAt: now,
  };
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
        chain: [...DEFAULT_ROUTING_CHAIN],
        quickFallbackMs: DEFAULT_QUICK_FALLBACK_MS,
        updatedAt: 0,
      };
    }

    return {
      strategy: existing.strategy,
      chain: normalizePolicyChain(existing.chain),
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
    websiteByokForXlarge?: boolean;
  },
) {
  const [providers, storedPolicy, budgetExhaustedForReal] = await Promise.all([
    ctx.db
      .query("providers")
      .withIndex("by_providerId")
      .take(20)
      .then(withCatalogPricing),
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

  let routingProviders = providers;
  if (args.websiteByokForXlarge && args.size === "xlarge") {
    const byokSet = new Set<ProviderId>(args.byokProviders ?? []);
    if (
      byokSet.size === 0 ||
      (args.pinnedProvider && !byokSet.has(args.pinnedProvider))
    ) {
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
        reason:
          'Sandbox size "xlarge" requires BYOK credentials on the website',
      };
    }
    routingProviders = providers.filter((p) => byokSet.has(p.providerId));
  }

  return computeRoutePreview({
    providers: routingProviders,
    policy,
    pinnedProvider: args.pinnedProvider ?? null,
    size: args.size,
    expectedSeconds,
    byokProviders: args.byokProviders,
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
      websiteByokForXlarge: true,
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
      websiteByokForXlarge: false,
    });
  },
});
