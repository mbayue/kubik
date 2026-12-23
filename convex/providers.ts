import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import {
  internalMutation,
  internalQuery,
  mutation,
  query,
  type MutationCtx,
  type QueryCtx,
} from "./_generated/server";
import { leaseProviderKey, shardedCounter } from "./counters";
import {
  DEFAULT_WORKSPACE_KEY,
  requireOwnerId,
  resolveOwnerId,
} from "./ownership";
import type { ProviderId } from "./providers/adapter";
import { isProviderConfigured, PROVIDER_CATALOG } from "./providers/registry";
import {
  DEFAULT_QUICK_FALLBACK_MS,
  DEFAULT_ROUTING_CHAIN,
} from "./routing/engine";
import {
  faultModeValidator,
  providerDocValidator,
  providerIdValidator,
} from "./validators";

export const COOLDOWN_FAILURE_THRESHOLD = 2;
export const COOLDOWN_DURATION_MS = 60_000;
export const DEFAULT_SLOW_BOOT_MS = 3_500;

export const seedProviders = internalMutation({
  args: {},
  returns: v.null(),
  handler: async (ctx) => {
    for (const descriptor of PROVIDER_CATALOG) {
      const isConfigured = isProviderConfigured(descriptor.id);
      const existing = await ctx.db
        .query("providers")
        .withIndex("by_providerId", (q) => q.eq("providerId", descriptor.id))
        .first();
      // Catalog-owned fields are refreshed on every seed so stored rows never
      // drift from the code catalog that charged cost is computed from.
      const catalogFields = {
        name: descriptor.name,
        kind: descriptor.kind,
        billingModel: descriptor.pricing.billingModel,
        hourlyUsd: descriptor.sizeTable.default.hourlyUsd,
        vcpuHourUsd: descriptor.pricing.vcpuHourUsd,
        gbHourUsd: descriptor.pricing.gbHourUsd,
        defaultVcpu: descriptor.sizeTable.default.vcpu,
        defaultMemoryGb: descriptor.sizeTable.default.memoryGb,
        capabilities: [...descriptor.capabilities],
      };
      if (existing) {
        if (existing.status === "unconfigured" && isConfigured) {
          await ctx.db.patch("providers", existing._id, {
            ...catalogFields,
            status: "healthy",
          });
        } else if (existing.status !== "unconfigured" && !isConfigured) {
          await ctx.db.patch("providers", existing._id, {
            ...catalogFields,
            status: "unconfigured",
            consecutiveInfraFailures: 0,
            inCooldown: false,
            cooldownUntil: null,
          });
        } else {
          await ctx.db.patch("providers", existing._id, catalogFields);
        }
        continue;
      }

      await ctx.db.insert("providers", {
        providerId: descriptor.id,
        ...catalogFields,
        status: isConfigured ? "healthy" : "unconfigured",
        medianBootMs: descriptor.baselineBootMs,
        medianExecMs: descriptor.baselineExecMs,
        activeLeases: 0,
        consecutiveInfraFailures: 0,
        inCooldown: false,
        cooldownUntil: null,
        faultMode: "none",
        faultSlowBootMs: DEFAULT_SLOW_BOOT_MS,
      });
    }

    const now = Date.now();
    const defaultPolicy = await ctx.db
      .query("routingPolicies")
      .withIndex("by_workspaceKey", (q) =>
        q.eq("workspaceKey", DEFAULT_WORKSPACE_KEY),
      )
      .first();
    if (!defaultPolicy) {
      await ctx.db.insert("routingPolicies", {
        workspaceKey: DEFAULT_WORKSPACE_KEY,
        strategy: "failover_chain",
        chain: [...DEFAULT_ROUTING_CHAIN],
        quickFallbackMs: DEFAULT_QUICK_FALLBACK_MS,
        updatedAt: now,
      });
    } else {
      const missing = DEFAULT_ROUTING_CHAIN.filter(
        (id) => !defaultPolicy.chain.includes(id),
      );
      if (missing.length > 0) {
        await ctx.db.patch("routingPolicies", defaultPolicy._id, {
          chain: [...defaultPolicy.chain, ...missing],
          updatedAt: now,
        });
      }
    }

    const existingCounters = await ctx.db
      .query("leaseCounters")
      .withIndex("by_key", (q) => q.eq("key", "global"))
      .first();
    if (!existingCounters) {
      await ctx.db.insert("leaseCounters", {
        key: "global",
        active: 0,
        released: 0,
        killed: 0,
        reaped: 0,
      });
    }

    return null;
  },
});

async function overlayActiveLeases<
  T extends { providerId: ProviderId; activeLeases: number },
>(ctx: QueryCtx, provider: T): Promise<T> {
  const count = await shardedCounter.count(
    ctx,
    leaseProviderKey(provider.providerId),
  );
  return { ...provider, activeLeases: Math.max(0, count) };
}

export const listProviders = query({
  args: {
    ownerSecret: v.optional(v.string()),
  },
  returns: v.array(providerDocValidator),
  handler: async (ctx, args) => {
    const [providerRows, ownerId] = await Promise.all([
      ctx.db.query("providers").withIndex("by_providerId").take(20),
      resolveOwnerId(ctx, args.ownerSecret),
    ]);
    // `providers.activeLeases` is deprecated; live counts are sharded.
    const providers = await Promise.all(
      providerRows.map((provider) => overlayActiveLeases(ctx, provider)),
    );

    const faultByProvider = new Map<
      ProviderId,
      {
        faultMode: "none" | "forceBootError" | "forceSlowBoot";
        faultSlowBootMs: number;
      }
    >();

    if (ownerId) {
      const faultOverrides = await ctx.db
        .query("providerFaults")
        .withIndex("by_workspaceKey_providerId", (q) =>
          q.eq("workspaceKey", ownerId),
        )
        .take(10);
      for (const row of faultOverrides) {
        faultByProvider.set(row.providerId, {
          faultMode: row.faultMode,
          faultSlowBootMs: row.faultSlowBootMs,
        });
      }
    }

    return providers.map((provider) => {
      const override = faultByProvider.get(provider.providerId);
      return {
        ...provider,
        faultMode: override?.faultMode ?? ("none" as const),
        faultSlowBootMs:
          override?.faultSlowBootMs ??
          provider.faultSlowBootMs ??
          DEFAULT_SLOW_BOOT_MS,
      };
    });
  },
});

export const internalGetProvider = internalQuery({
  args: { providerId: providerIdValidator },
  returns: v.union(providerDocValidator, v.null()),
  handler: async (ctx, args) => {
    const provider = await ctx.db
      .query("providers")
      .withIndex("by_providerId", (q) => q.eq("providerId", args.providerId))
      .first();
    return provider ? await overlayActiveLeases(ctx, provider) : null;
  },
});

export const internalGetProviderFault = internalQuery({
  args: {
    workspaceKey: v.string(),
    providerId: providerIdValidator,
  },
  returns: v.object({
    faultMode: faultModeValidator,
    faultSlowBootMs: v.number(),
  }),
  handler: async (ctx, args) => {
    if (args.workspaceKey === DEFAULT_WORKSPACE_KEY) {
      return {
        faultMode: "none" as const,
        faultSlowBootMs: DEFAULT_SLOW_BOOT_MS,
      };
    }
    const override = await ctx.db
      .query("providerFaults")
      .withIndex("by_workspaceKey_providerId", (q) =>
        q
          .eq("workspaceKey", args.workspaceKey)
          .eq("providerId", args.providerId),
      )
      .first();
    return {
      faultMode: override?.faultMode ?? ("none" as const),
      faultSlowBootMs: override?.faultSlowBootMs ?? DEFAULT_SLOW_BOOT_MS,
    };
  },
});

export const toggleProviderFault = mutation({
  args: {
    providerId: providerIdValidator,
    faultMode: faultModeValidator,
    faultSlowBootMs: v.optional(v.number()),
    ownerSecret: v.optional(v.string()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const ownerId = await requireOwnerId(ctx, args.ownerSecret);
    const provider = await ctx.db
      .query("providers")
      .withIndex("by_providerId", (q) => q.eq("providerId", args.providerId))
      .first();
    if (!provider) {
      throw new ConvexError({
        code: "not_found",
        message: `Provider "${args.providerId}" not found`,
      });
    }

    const existingOverride = await ctx.db
      .query("providerFaults")
      .withIndex("by_workspaceKey_providerId", (q) =>
        q.eq("workspaceKey", ownerId).eq("providerId", args.providerId),
      )
      .first();

    const slowMs =
      args.faultSlowBootMs !== undefined &&
      Number.isFinite(args.faultSlowBootMs)
        ? Math.min(Math.max(Math.round(args.faultSlowBootMs), 250), 15_000)
        : (existingOverride?.faultSlowBootMs ?? DEFAULT_SLOW_BOOT_MS);

    const now = Date.now();
    if (existingOverride) {
      await ctx.db.patch("providerFaults", existingOverride._id, {
        faultMode: args.faultMode,
        faultSlowBootMs: slowMs,
        updatedAt: now,
      });
    } else {
      await ctx.db.insert("providerFaults", {
        workspaceKey: ownerId,
        providerId: args.providerId,
        faultMode: args.faultMode,
        faultSlowBootMs: slowMs,
        updatedAt: now,
      });
    }
    return null;
  },
});

export const internalResetProviderCooldown = internalMutation({
  args: {
    providerId: providerIdValidator,
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const provider = await ctx.db
      .query("providers")
      .withIndex("by_providerId", (q) => q.eq("providerId", args.providerId))
      .first();
    if (!provider) {
      throw new ConvexError({
        code: "not_found",
        message: `Provider "${args.providerId}" not found`,
      });
    }
    if (provider.status === "unconfigured") {
      return null;
    }

    await ctx.db.patch("providers", provider._id, {
      consecutiveInfraFailures: 0,
      inCooldown: false,
      cooldownUntil: null,
      status: "healthy",
    });
    return null;
  },
});

export const internalClearCooldown = internalMutation({
  args: {
    providerId: providerIdValidator,
    expectedCooldownUntil: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const provider = await ctx.db
      .query("providers")
      .withIndex("by_providerId", (q) => q.eq("providerId", args.providerId))
      .first();
    if (
      !provider ||
      !provider.inCooldown ||
      provider.cooldownUntil !== args.expectedCooldownUntil
    ) {
      return null;
    }

    await ctx.db.patch("providers", provider._id, {
      consecutiveInfraFailures: 0,
      inCooldown: false,
      cooldownUntil: null,
      status: provider.status === "unconfigured" ? "unconfigured" : "healthy",
    });
    return null;
  },
});

/** True when a median moved by under 150ms and under 10% of its value. */
function isSmallMedianDelta(next: number, current: number): boolean {
  const delta = Math.abs(next - current);
  return delta < 150 && (current === 0 ? delta === 0 : delta / current < 0.1);
}

export async function recordProviderAttemptOutcome(
  ctx: MutationCtx,
  args: {
    providerId: ProviderId;
    succeeded: boolean;
    failureClass: "command" | "setup" | "infra" | null;
    bootMs: number;
    execMs: number;
    now: number;
    isByok: boolean;
    faultInjected: boolean;
  },
): Promise<{ enteredCooldown: boolean; cooldownUntil: number | null }> {
  if (args.isByok || args.faultInjected) {
    return { enteredCooldown: false, cooldownUntil: null };
  }

  const provider = await ctx.db
    .query("providers")
    .withIndex("by_providerId", (q) => q.eq("providerId", args.providerId))
    .first();
  if (!provider || provider.status === "unconfigured") {
    return { enteredCooldown: false, cooldownUntil: null };
  }

  if (args.failureClass === "infra") {
    const nextFailures = provider.consecutiveInfraFailures + 1;
    if (nextFailures >= COOLDOWN_FAILURE_THRESHOLD) {
      const cooldownUntil = args.now + COOLDOWN_DURATION_MS;
      await ctx.db.patch("providers", provider._id, {
        consecutiveInfraFailures: nextFailures,
        inCooldown: true,
        cooldownUntil,
        status: "cooldown",
      });
      await ctx.scheduler.runAt(
        cooldownUntil,
        internal.providers.internalClearCooldown,
        {
          providerId: args.providerId,
          expectedCooldownUntil: cooldownUntil,
        },
      );
      return { enteredCooldown: true, cooldownUntil };
    }

    await ctx.db.patch("providers", provider._id, {
      consecutiveInfraFailures: nextFailures,
      status: "degraded",
    });
    return { enteredCooldown: false, cooldownUntil: null };
  }

  // Only a successful attempt (or non-cooldown script exit) clears degraded/cooldown state.
  // Setup errors (bad credentials/request) never clear an active cooldown.
  if (
    !args.succeeded &&
    (args.failureClass === "setup" || provider.inCooldown)
  ) {
    return { enteredCooldown: false, cooldownUntil: null };
  }

  const nextBootMs =
    args.bootMs > 0
      ? Math.round((provider.medianBootMs * 3 + args.bootMs) / 4)
      : provider.medianBootMs;
  const nextExecMs =
    args.execMs > 0
      ? Math.round((provider.medianExecMs * 3 + args.execMs) / 4)
      : provider.medianExecMs;

  // A clean Provider whose medians barely moved needs no write; skipping it
  // keeps steady-state Attempts from contending on the `providers` row.
  const alreadyClean =
    provider.status === "healthy" &&
    provider.consecutiveInfraFailures === 0 &&
    !provider.inCooldown &&
    provider.cooldownUntil === null;
  if (
    alreadyClean &&
    isSmallMedianDelta(nextBootMs, provider.medianBootMs) &&
    isSmallMedianDelta(nextExecMs, provider.medianExecMs)
  ) {
    return { enteredCooldown: false, cooldownUntil: null };
  }

  await ctx.db.patch("providers", provider._id, {
    consecutiveInfraFailures: 0,
    inCooldown: false,
    cooldownUntil: null,
    status: "healthy",
    medianBootMs: nextBootMs,
    medianExecMs: nextExecMs,
  });
  return { enteredCooldown: false, cooldownUntil: null };
}
