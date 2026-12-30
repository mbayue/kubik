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
  canAffordSessionBudget,
  clampSessionTtlSeconds,
  enforceByokSessionGuardrails,
  enforceSessionBudget,
  enforceSessionRealGuardrails,
  HARD_SESSION_MAX_TTL_SECONDS,
  isRealProvider,
  MAX_CONCURRENT_SESSION_COMMANDS,
  recordRealSessionSpend,
  SESSION_DEFAULT_TTL_SECONDS,
  sessionRateScopeKey,
} from "./guardrails";
import {
  adjustLeaseCounters,
  adjustProviderActiveLeases,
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
  toPublicSession,
  toPublicSessionCommand,
  type ResourceVisibility,
} from "./ownership";
import { recordProviderAttemptOutcome } from "./providers";
import type { Capability, ProviderId, SandboxSize } from "./providers/adapter";
import { isVisibleProvider, withCatalogDescriptor } from "./providers/registry";
import {
  assertWebsiteSizeAllowed,
  imageUnsupportedError,
  loadWorkspacePolicy,
  normalizePolicyChain,
  sizeUnsupportedError,
  capabilitiesUnsupportedError,
} from "./routing";
import {
  DEFAULT_QUICK_FALLBACK_MS,
  DEFAULT_ROUTING_CHAIN,
  findCapabilitiesUnsupported,
  findImageUnsupported,
  findSizeUnsupported,
  narrowPoolBySizeAndImage,
  normalizeRequire,
  parseCustomImageRef,
  providerSupportsSessions,
  resolveProviderSizeEntry,
  sameImage,
  sameRequire,
  sameSize,
  selectCandidates,
  toResources,
  type RoutingPolicyConfig,
} from "./routing/engine";
import {
  failureClassValidator,
  logStreamValidator,
  providerIdValidator,
  publicSessionDocValidator,
  resourceVisibilityValidator,
  routingStrategyValidator,
  runSourceValidator,
  runtimeValidator,
  sandboxLeaseDocValidator,
  sandboxResourcesValidator,
  requireValidator,
  sandboxSizeValidator,
  sessionCommandDocValidator,
  sessionCommandModeValidator,
  sessionCommandStatusValidator,
  sessionDocValidator,
  sessionLogDocValidator,
  sessionStatusValidator,
} from "./validators";

export function isTerminalSessionStatus(
  status: Doc<"sessions">["status"],
): boolean {
  return (
    status === "closed" ||
    status === "failed" ||
    status === "killed" ||
    status === "timed_out"
  );
}

export function isTerminalCommandStatus(
  status: Doc<"sessionCommands">["status"],
): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "killed" ||
    status === "timed_out" ||
    status === "lost"
  );
}

export function packSessionOutputChunks(
  raw: string,
  maxChunkChars = 4096,
  maxChunks = 64,
): string[] {
  const normalized = raw.replace(/\r\n/g, "\n").replace(/\n$/, "");
  if (!normalized) return [];
  const lines = normalized.split("\n");
  if (
    lines.length <= maxChunks &&
    lines.every((line) => line.length <= maxChunkChars)
  ) {
    return lines;
  }

  const packed: string[] = [];
  let current = "";
  let truncated = false;
  for (const line of lines) {
    let remaining = line;
    while (remaining.length > maxChunkChars) {
      if (current) {
        packed.push(current);
        current = "";
        if (packed.length >= maxChunks - 1) {
          truncated = true;
          break;
        }
      }
      packed.push(remaining.slice(0, maxChunkChars));
      remaining = remaining.slice(maxChunkChars);
      if (packed.length >= maxChunks - 1) {
        truncated = true;
        break;
      }
    }
    if (truncated) break;

    const next = current ? `${current}\n${remaining}` : remaining;
    if (next.length <= maxChunkChars) {
      current = next;
    } else {
      if (current) {
        packed.push(current);
      }
      if (packed.length >= maxChunks - 1) {
        truncated = true;
        break;
      }
      current = remaining;
    }
  }

  if (!truncated && current) {
    if (packed.length >= maxChunks) {
      truncated = true;
    } else {
      packed.push(current);
    }
  }
  if (truncated) {
    packed.push("[logs truncated: per-command chunk limit reached]");
  }
  return packed;
}

async function appendSessionLogsBatch(
  ctx: MutationCtx,
  sessionId: Id<"sessions">,
  entries: Array<{
    commandId: Id<"sessionCommands"> | null;
    stream: "stdout" | "stderr" | "system";
    text: string;
    ts: number;
  }>,
): Promise<void> {
  if (entries.length === 0) return;

  const lastLog = await ctx.db
    .query("sessionLogs")
    .withIndex("by_sessionId_seq", (q) => q.eq("sessionId", sessionId))
    .order("desc")
    .first();
  let seq = lastLog?.seq ?? 0;

  for (const entry of entries) {
    await ctx.db.insert("sessionLogs", {
      sessionId,
      commandId: entry.commandId,
      seq: ++seq,
      stream: entry.stream,
      text: entry.text,
      ts: entry.ts,
    });
  }
}

async function appendSingleSessionLog(
  ctx: MutationCtx,
  args: {
    sessionId: Id<"sessions">;
    commandId: Id<"sessionCommands"> | null;
    stream: "stdout" | "stderr" | "system";
    text: string;
    ts: number;
  },
): Promise<void> {
  await appendSessionLogsBatch(ctx, args.sessionId, [
    {
      commandId: args.commandId,
      stream: args.stream,
      text: args.text,
      ts: args.ts,
    },
  ]);
}

async function readSessionDetailHelper(
  ctx: QueryCtx,
  sessionId: Id<"sessions">,
  afterSeq?: number,
) {
  const session = await ctx.db.get("sessions", sessionId);
  if (!session) return null;

  const logsQuery =
    afterSeq !== undefined
      ? ctx.db
          .query("sessionLogs")
          .withIndex("by_sessionId_seq", (q) =>
            q.eq("sessionId", sessionId).gt("seq", afterSeq),
          )
      : ctx.db
          .query("sessionLogs")
          .withIndex("by_sessionId_seq", (q) => q.eq("sessionId", sessionId));

  const [commands, logs, leases] = await Promise.all([
    ctx.db
      .query("sessionCommands")
      .withIndex("by_sessionId", (q) => q.eq("sessionId", sessionId))
      .order("desc")
      .take(50),
    logsQuery.take(500),
    ctx.db
      .query("sandboxLeases")
      .withIndex("by_sessionId", (q) => q.eq("sessionId", sessionId))
      .take(10),
  ]);

  const nextAfterSeq =
    logs.length > 0 ? logs[logs.length - 1].seq : (afterSeq ?? 0);

  return {
    session,
    commands: commands.slice().reverse(),
    logs,
    leases,
    nextAfterSeq,
  };
}

/** Worst-case shared spend for keeping a Session at `hourlyUsd` for `seconds`. */
function worstCaseSessionCostUsd(hourlyUsd: number, seconds: number): number {
  return (hourlyUsd * seconds) / 3600;
}

async function planAndCreateSessionInternal(
  ctx: MutationCtx,
  args: {
    source: "ui" | "sdk";
    ownerId?: string | null;
    apiKeyId?: Id<"apiKeys">;
    visibility: ResourceVisibility;
    idempotencyKey?: string;
    providerId: ProviderId | null;
    size?: SandboxSize;
    image?: string;
    require?: Capability[];
    policyOverride?: "fastest" | "cheapest" | "failover_chain";
    ttlSeconds?: number;
    byokProviders?: ProviderId[];
    isByok: boolean;
    demoOnly: boolean;
    /** Sorted env variable names; values never persist (ADR-0012). */
    envNames?: string[];
    /** Sorted secret variable names; values never persist (ADR-0012). */
    secretNames?: string[];
    /** SHA-256 of the canonical env+secrets payload, internal only. */
    envHash?: string;
  },
) {
  const now = Date.now();
  const trimmedKey = args.idempotencyKey?.trim();

  if (args.image !== undefined) {
    const parsedImage = parseCustomImageRef(args.image);
    if (!parsedImage.ok) {
      throw new ConvexError({
        code: "bad_request",
        message: parsedImage.message,
      });
    }
    if (args.source === "ui" || (args.demoOnly && !args.isByok)) {
      throw new ConvexError({
        code: "forbidden",
        message:
          "Custom images need an API key with the sessions scope or BYOK credentials. Demo Sessions can't use them.",
      });
    }
  }

  if (trimmedKey && args.apiKeyId) {
    const existingRecord = await ctx.db
      .query("idempotencyRecords")
      .withIndex("by_scope", (q) =>
        q
          .eq("apiKeyId", args.apiKeyId!)
          .eq("endpoint", "POST /v1/sessions")
          .eq("idempotencyKey", trimmedKey),
      )
      .first();

    if (existingRecord) {
      const existingSessionId = ctx.db.normalizeId(
        "sessions",
        existingRecord.resourceId,
      );
      const existingSession = existingSessionId
        ? await ctx.db.get("sessions", existingSessionId)
        : null;
      if (existingSessionId && existingSession) {
        if (!sameSize(existingSession.size, args.size)) {
          throw new ConvexError({
            code: "idempotency_conflict",
            message: `Idempotency key "${trimmedKey}" was already used with a different size`,
          });
        }
        if (!sameImage(existingSession.image, args.image)) {
          throw new ConvexError({
            code: "idempotency_conflict",
            message: `Idempotency key "${trimmedKey}" was already used with a different image`,
          });
        }
        if (!sameRequire(existingSession.require, args.require)) {
          throw new ConvexError({
            code: "idempotency_conflict",
            message: `Idempotency key "${trimmedKey}" was already used with different required capabilities`,
          });
        }
        if ((existingSession.envHash ?? null) !== (args.envHash ?? null)) {
          throw new ConvexError({
            code: "idempotency_conflict",
            message: `Idempotency key "${trimmedKey}" was already used with different env or secrets`,
          });
        }
        return {
          sessionId: existingSessionId,
          deduplicated: true,
          status: existingSession.status,
          candidateProviders: [] as ProviderId[],
          quickFallbackMs: null as number | null,
          ttlSeconds: existingSession.ttlSeconds,
          ttlDeadlineAt: existingSession.ttlDeadlineAt,
          size: existingSession.size,
          ...(existingSession.image ? { image: existingSession.image } : {}),
          resources: existingSession.resources,
        };
      }
    }
  }

  const ttlSeconds = clampSessionTtlSeconds(args.ttlSeconds);
  const byokProviders = args.isByok
    ? args.byokProviders?.filter(isRealProvider)
    : undefined;
  const byokSet = new Set(byokProviders);

  if (args.isByok && args.providerId && !byokSet.has(args.providerId)) {
    throw new ConvexError({
      code: "forbidden",
      message: `Stateless BYOK credentials for provider "${args.providerId}" are required for this session request.`,
    });
  }

  if (args.demoOnly && !args.isByok) {
    throw new ConvexError({
      code: "forbidden",
      message:
        'API key scope "sessions:demo" requires stateless X-Kubik-* BYOK headers. Mint an operator "sessions" key via CLI for deployment credentials.',
    });
  }

  const workspaceKey = resolveWorkspaceKey(args.ownerId ?? null);
  const [providers, storedPolicy] = await Promise.all([
    ctx.db
      .query("providers")
      .withIndex("by_providerId")
      .take(20)
      .then(withCatalogDescriptor),
    loadWorkspacePolicy(ctx, workspaceKey),
  ]);

  const eligiblePool = assertWebsiteSizeAllowed({
    source: args.source,
    size: args.size,
    pool: providers.filter(
      (p) =>
        providerSupportsSessions(p) &&
        (!args.isByok || byokSet.has(p.providerId)),
    ),
    byokProviders,
    pinnedProvider: args.providerId,
  });

  if (args.providerId) {
    const target = providers.find((p) => p.providerId === args.providerId);
    if (!target) {
      throw new ConvexError({
        code: "bad_request",
        message: `Provider "${args.providerId}" is not seeded yet`,
      });
    }
    if (!providerSupportsSessions(target)) {
      throw new ConvexError({
        code: "no_provider",
        message: `Provider "${target.name}" does not support Sessions`,
      });
    }
    const unlockedByByok = byokSet.has(args.providerId);
    if (target.status === "unconfigured" && !unlockedByByok) {
      throw new ConvexError({
        code: "no_provider",
        message: `Provider "${target.name}" is not configured`,
      });
    }
  }

  // Size, image and capability filters combine: each check runs over the Providers
  // the earlier filters left, so the error names the filter that empties the pool.
  const sizeUnsupported = findSizeUnsupported({
    pool: eligiblePool,
    size: args.size,
    byokProviders,
    pinned: args.providerId,
  });
  if (sizeUnsupported) {
    throw sizeUnsupportedError(sizeUnsupported);
  }

  const detailsPool = providers.filter(
    (p) =>
      providerSupportsSessions(p) &&
      isVisibleProvider(p) &&
      (!args.isByok || p.kind === "real"),
  );
  const imageUnsupported = findImageUnsupported({
    pool: narrowPoolBySizeAndImage(eligiblePool, { size: args.size }),
    image: args.image,
    byokProviders,
    pinned: args.providerId,
    detailsPool,
  });
  if (imageUnsupported) {
    throw imageUnsupportedError(imageUnsupported);
  }

  const capabilitiesUnsupported = findCapabilitiesUnsupported({
    pool: narrowPoolBySizeAndImage(eligiblePool, {
      size: args.size,
      image: args.image,
    }),
    require: args.require,
    byokProviders,
    pinned: args.providerId,
    detailsPool,
  });
  if (capabilitiesUnsupported) {
    throw capabilitiesUnsupportedError(capabilitiesUnsupported);
  }

  const effectivePolicy: RoutingPolicyConfig = {
    strategy: args.policyOverride ?? storedPolicy?.strategy ?? "failover_chain",
    chain: storedPolicy
      ? normalizePolicyChain(storedPolicy.chain)
      : [...DEFAULT_ROUTING_CHAIN],
    quickFallbackMs: storedPolicy?.quickFallbackMs ?? DEFAULT_QUICK_FALLBACK_MS,
  };

  let candidates = selectCandidates({
    providers: eligiblePool,
    policy: effectivePolicy,
    pinnedProvider: args.providerId,
    size: args.size,
    image: args.image,
    require: args.require,
    expectedSeconds: ttlSeconds,
    byokProviders,
  });

  if (candidates.length === 0) {
    throw new ConvexError({
      code: "no_provider",
      message: "No healthy configured provider available for session routing",
    });
  }

  if (args.isByok) {
    await enforceByokSessionGuardrails(ctx, {
      scopeKey: sessionRateScopeKey({
        apiKeyId: args.apiKeyId,
        isDemoUi: false,
        ownerId: args.ownerId,
      }),
    });
  } else {
    const isDemoUi = args.source === "ui" && !args.apiKeyId;
    const scopeKey = sessionRateScopeKey({
      apiKeyId: args.apiKeyId,
      isDemoUi,
      ownerId: args.ownerId,
    });
    // A tripped or nearly exhausted cloud ledger can still leave a local route in the chain.
    const local = candidates.filter((c) => !isRealProvider(c.providerId));
    if (local.length > 0 && local.length < candidates.length) {
      const cloudHourlyUsd = Math.max(
        ...candidates
          .filter((c) => isRealProvider(c.providerId))
          .map(
            ({ providerId }) =>
              resolveProviderSizeEntry({ providerId }, args.size)?.hourlyUsd ??
              0,
          ),
      );
      const cloudBudgetFits = await canAffordSessionBudget(ctx, {
        now,
        isDemoUi,
        estimatedCostUsd: worstCaseSessionCostUsd(cloudHourlyUsd, ttlSeconds),
      });
      if (!cloudBudgetFits) {
        candidates = local;
      }
    }
    const maxHourlyUsd = Math.max(
      ...candidates.map(
        ({ providerId }) =>
          resolveProviderSizeEntry({ providerId }, args.size)?.hourlyUsd ?? 0,
      ),
    );
    await enforceSessionRealGuardrails(ctx, {
      now,
      scopeKey,
      isDemoUi,
      // Cloud failovers are checked again before their own boot.
      estimatedCostUsd: isRealProvider(candidates[0].providerId)
        ? worstCaseSessionCostUsd(maxHourlyUsd, ttlSeconds)
        : null,
    });
  }

  const primary = candidates[0];
  const candidateProviders = candidates.map((c) => c.providerId);
  const policyUsed = args.providerId
    ? `pinned:${args.providerId}`
    : effectivePolicy.strategy;
  // No quick fallback while an image boots; failover happens only on `infra`.
  const quickFallbackMs =
    !args.image &&
    !args.providerId &&
    effectivePolicy.strategy === "failover_chain"
      ? effectivePolicy.quickFallbackMs
      : null;
  const ttlDeadlineAt = now + ttlSeconds * 1000;

  const sessionId = await ctx.db.insert("sessions", {
    source: args.source,
    ...(args.ownerId ? { ownerId: args.ownerId } : {}),
    apiKeyId: args.apiKeyId,
    visibility: args.visibility,
    ...(args.size ? { size: args.size } : {}),
    ...(normalizeRequire(args.require)
      ? { require: normalizeRequire(args.require) }
      : {}),
    ...(args.image ? { image: args.image } : {}),
    resources: primary.resources,
    ...(args.envNames && args.envNames.length > 0
      ? { envNames: [...args.envNames].sort() }
      : {}),
    ...(args.secretNames && args.secretNames.length > 0
      ? { secretNames: [...args.secretNames].sort() }
      : {}),
    ...(args.envHash ? { envHash: args.envHash } : {}),
    status: "queued",
    policyUsed,
    pinnedProvider: args.providerId,
    selectedProvider: primary.providerId,
    isByok: args.isByok,
    sandboxRef: null,
    bootMs: 0,
    costUsd: 0,
    settledCostUsd: null,
    costSettled: false,
    failureClass: null,
    errorMessage: null,
    cancelRequestedAt: null,
    ttlSeconds,
    ttlDeadlineAt,
    createdAt: now,
    readyAt: null,
    closedAt: null,
  });

  const routeChainLabel = candidateProviders.join(" -> ");
  const modeNote = args.isByok ? " [BYOK session]" : "";
  await appendSingleSessionLog(ctx, {
    sessionId,
    commandId: null,
    stream: "system",
    text: `Queued session (${ttlSeconds}s TTL) via ${policyUsed} (${routeChainLabel})${modeNote}`,
    ts: now,
  });

  if (trimmedKey && args.apiKeyId) {
    await ctx.db.insert("idempotencyRecords", {
      apiKeyId: args.apiKeyId,
      endpoint: "POST /v1/sessions",
      idempotencyKey: trimmedKey,
      resourceId: String(sessionId),
      createdAt: now,
    });
  }

  return {
    sessionId,
    deduplicated: false,
    status: "queued" as const,
    candidateProviders,
    quickFallbackMs,
    ttlSeconds,
    ttlDeadlineAt,
    size: args.size,
    ...(args.image ? { image: args.image } : {}),
    resources: primary.resources,
  };
}

export const internalPlanAndCreateSession = internalMutation({
  args: {
    source: runSourceValidator,
    ownerId: v.optional(v.string()),
    apiKeyId: v.optional(v.id("apiKeys")),
    visibility: v.optional(resourceVisibilityValidator),
    idempotencyKey: v.optional(v.string()),
    providerId: v.optional(v.union(providerIdValidator, v.null())),
    size: v.optional(sandboxSizeValidator),
    image: v.optional(v.string()),
    require: v.optional(requireValidator),
    policyOverride: v.optional(routingStrategyValidator),
    ttlSeconds: v.optional(v.number()),
    byokProviders: v.optional(v.array(providerIdValidator)),
    isByok: v.boolean(),
    demoOnly: v.boolean(),
    envNames: v.optional(v.array(v.string())),
    secretNames: v.optional(v.array(v.string())),
    envHash: v.optional(v.string()),
  },
  returns: v.object({
    sessionId: v.id("sessions"),
    deduplicated: v.boolean(),
    status: sessionStatusValidator,
    candidateProviders: v.array(providerIdValidator),
    quickFallbackMs: v.union(v.number(), v.null()),
    ttlSeconds: v.number(),
    ttlDeadlineAt: v.number(),
    size: v.optional(sandboxSizeValidator),
    image: v.optional(v.string()),
    resources: v.optional(sandboxResourcesValidator),
  }),
  handler: async (ctx, args) => {
    return await planAndCreateSessionInternal(ctx, {
      source: args.source,
      ownerId: args.ownerId,
      apiKeyId: args.apiKeyId,
      visibility: args.visibility ?? "private",
      idempotencyKey: args.idempotencyKey,
      providerId: args.providerId ?? null,
      size: args.size,
      image: args.image,
      require: args.require,
      policyOverride: args.policyOverride,
      ttlSeconds: args.ttlSeconds,
      byokProviders: args.byokProviders,
      isByok: args.isByok,
      demoOnly: args.demoOnly,
      envNames: args.envNames,
      secretNames: args.secretNames,
      envHash: args.envHash,
    });
  },
});

export const internalMarkSessionBooting = internalMutation({
  args: {
    sessionId: v.id("sessions"),
    providerId: providerIdValidator,
    attemptNumber: v.number(),
  },
  returns: v.object({
    proceed: v.boolean(),
    ttlSeconds: v.number(),
  }),
  handler: async (ctx, args) => {
    const session = await ctx.db.get("sessions", args.sessionId);
    if (
      !session ||
      session.cancelRequestedAt !== null ||
      isTerminalSessionStatus(session.status) ||
      session.status === "closing"
    ) {
      return { proceed: false, ttlSeconds: SESSION_DEFAULT_TTL_SECONDS };
    }

    const now = Date.now();
    const sizeEntry = resolveProviderSizeEntry(
      { providerId: args.providerId },
      session.size,
    );
    if (
      args.attemptNumber > 1 &&
      isRealProvider(args.providerId) &&
      !session.isByok
    ) {
      try {
        const isDemoUi = session.source === "ui" && !session.apiKeyId;
        const scopeKey = sessionRateScopeKey({
          apiKeyId: session.apiKeyId,
          isDemoUi,
          ownerId: session.ownerId,
        });
        await enforceSessionRealGuardrails(ctx, {
          now,
          scopeKey,
          isDemoUi,
          excludeSessionId: args.sessionId,
          skipRateLimit: args.attemptNumber > 1,
          estimatedCostUsd: worstCaseSessionCostUsd(
            sizeEntry?.hourlyUsd ?? 0,
            session.ttlSeconds,
          ),
        });
      } catch (error) {
        const message =
          error instanceof Error
            ? error.message
            : "Session failover blocked by guardrails";
        await ctx.db.patch("sessions", args.sessionId, {
          status: "failed",
          failureClass: "infra",
          errorMessage: message,
          closedAt: now,
        });
        await appendSingleSessionLog(ctx, {
          sessionId: args.sessionId,
          commandId: null,
          stream: "system",
          text: `Boot failover to ${args.providerId} blocked: ${message}`,
          ts: now,
        });
        return { proceed: false, ttlSeconds: session.ttlSeconds };
      }
    }

    await ctx.db.patch("sessions", args.sessionId, {
      status: "booting",
      selectedProvider: args.providerId,
      resources: sizeEntry ? toResources(sizeEntry) : undefined,
    });

    await appendSingleSessionLog(ctx, {
      sessionId: args.sessionId,
      commandId: null,
      stream: "system",
      text: `Attempt ${args.attemptNumber}: booting ${args.providerId} session sandbox`,
      ts: now,
    });

    return { proceed: true, ttlSeconds: session.ttlSeconds };
  },
});

export const internalMarkSessionReady = internalMutation({
  args: {
    sessionId: v.id("sessions"),
    providerId: providerIdValidator,
    sandboxRef: v.string(),
    bootMs: v.number(),
    providerDeadlineAt: v.optional(v.number()),
    skipReaper: v.optional(v.boolean()),
    faultInjected: v.optional(v.boolean()),
  },
  returns: v.object({
    leaseId: v.id("sandboxLeases"),
    aborted: v.boolean(),
    ttlDeadlineAt: v.number(),
  }),
  handler: async (ctx, args) => {
    const now = Date.now();
    const session = await ctx.db.get("sessions", args.sessionId);
    const expiresAt = Math.min(
      now + (session?.ttlSeconds ?? SESSION_DEFAULT_TTL_SECONDS) * 1000,
      args.providerDeadlineAt ?? Infinity,
    );

    if (
      !session ||
      session.cancelRequestedAt !== null ||
      isTerminalSessionStatus(session.status) ||
      session.status === "closing"
    ) {
      const leaseId = await ctx.db.insert("sandboxLeases", {
        ownerKind: "session",
        sessionId: args.sessionId,
        providerId: args.providerId,
        sandboxRef: args.sandboxRef,
        status: "killed",
        createdAt: now,
        expiresAt,
        reapedAt: now,
      });
      await adjustLeaseCounters(ctx, { killed: 1 });
      await appendSingleSessionLog(ctx, {
        sessionId: args.sessionId,
        commandId: null,
        stream: "system",
        text: `Session lease killed immediately on boot (${args.sandboxRef})`,
        ts: now,
      });
      return { leaseId, aborted: true, ttlDeadlineAt: expiresAt };
    }

    await ctx.db.patch("sessions", args.sessionId, {
      status: "ready",
      selectedProvider: args.providerId,
      sandboxRef: args.sandboxRef,
      bootMs: args.bootMs,
      readyAt: now,
      ttlDeadlineAt: expiresAt,
      providerDeadlineAt: args.providerDeadlineAt,
    });

    const leaseId = await ctx.db.insert("sandboxLeases", {
      ownerKind: "session",
      sessionId: args.sessionId,
      providerId: args.providerId,
      sandboxRef: args.sandboxRef,
      status: "active",
      createdAt: now,
      expiresAt,
      reapedAt: null,
    });

    await adjustLeaseCounters(ctx, { active: 1 });

    await adjustProviderActiveLeases(ctx, args.providerId, 1);

    if (!args.skipReaper) {
      await ctx.scheduler.runAt(
        Math.max(now + 100, expiresAt + LEASE_REAP_BUFFER_MS),
        internal.runs.internalReapExpiredLease,
        {
          leaseId,
          expectedExpiresAt: expiresAt,
        },
      );
    }

    await recordProviderAttemptOutcome(ctx, {
      providerId: args.providerId,
      succeeded: true,
      failureClass: null,
      bootMs: args.bootMs,
      execMs: 0,
      now,
      isByok: session.isByok,
      faultInjected: Boolean(args.faultInjected),
    });

    await appendSingleSessionLog(ctx, {
      sessionId: args.sessionId,
      commandId: null,
      stream: "system",
      text: `Session ready on ${args.providerId} (${args.sandboxRef}) in ${args.bootMs}ms`,
      ts: now,
    });

    return { leaseId, aborted: false, ttlDeadlineAt: expiresAt };
  },
});

export const internalRecordSessionBootFailure = internalMutation({
  args: {
    sessionId: v.id("sessions"),
    providerId: providerIdValidator,
    bootMs: v.number(),
    failureClass: failureClassValidator,
    errorMessage: v.string(),
    finalize: v.boolean(),
    failoverTargetProvider: v.optional(providerIdValidator),
    faultInjected: v.optional(v.boolean()),
    skipOutcomeRecording: v.optional(v.boolean()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const now = Date.now();
    const session = await ctx.db.get("sessions", args.sessionId);
    if (
      !session ||
      isTerminalSessionStatus(session.status) ||
      session.status === "closing" ||
      session.cancelRequestedAt !== null
    ) {
      return null;
    }

    if (!args.skipOutcomeRecording) {
      await recordProviderAttemptOutcome(ctx, {
        providerId: args.providerId,
        succeeded: false,
        failureClass: args.failureClass,
        bootMs: args.bootMs,
        execMs: 0,
        now,
        isByok: session.isByok,
        faultInjected: Boolean(args.faultInjected),
      });
    }

    if (args.finalize) {
      await ctx.db.patch("sessions", args.sessionId, {
        status: "failed",
        failureClass: args.failureClass,
        errorMessage: args.errorMessage,
        bootMs: args.bootMs,
        closedAt: now,
      });
      await appendSingleSessionLog(ctx, {
        sessionId: args.sessionId,
        commandId: null,
        stream: "stderr",
        text: `Session boot failed on ${args.providerId}: ${args.errorMessage}`,
        ts: now,
      });
    } else if (args.failoverTargetProvider) {
      await appendSingleSessionLog(ctx, {
        sessionId: args.sessionId,
        commandId: null,
        stream: "system",
        text: `Boot failover: ${args.providerId} failed (${args.errorMessage}); switching to ${args.failoverTargetProvider}`,
        ts: now,
      });
    }

    return null;
  },
});

export const internalStartSessionCommand = internalMutation({
  args: {
    sessionId: v.id("sessions"),
    apiKeyId: v.optional(v.id("apiKeys")),
    idempotencyKey: v.optional(v.string()),
    mode: sessionCommandModeValidator,
    command: v.string(),
    runtime: runtimeValidator,
    cwd: v.optional(v.string()),
    envNames: v.optional(v.array(v.string())),
    secretNames: v.optional(v.array(v.string())),
    envHash: v.optional(v.string()),
  },
  returns: v.object({
    commandId: v.id("sessionCommands"),
    commandNumber: v.number(),
    deduplicated: v.boolean(),
    status: sessionCommandStatusValidator,
  }),
  handler: async (ctx, args) => {
    const session = await ctx.db.get("sessions", args.sessionId);
    if (!session) {
      throw new ConvexError({
        code: "not_found",
        message: "Session not found",
      });
    }
    if (session.status !== "ready") {
      throw new ConvexError({
        code: "conflict",
        message: `Session is "${session.status}", must be "ready" to execute commands`,
      });
    }

    const command = args.command.trim();
    if (!command) {
      throw new ConvexError({
        code: "bad_request",
        message: "Command cannot be empty",
      });
    }

    const trimmedKey = args.idempotencyKey?.trim();
    const endpoint = `POST /v1/sessions/${args.sessionId}/commands`;
    if (trimmedKey && args.apiKeyId && args.mode === "detached") {
      const existingRecord = await ctx.db
        .query("idempotencyRecords")
        .withIndex("by_scope", (q) =>
          q
            .eq("apiKeyId", args.apiKeyId!)
            .eq("endpoint", endpoint)
            .eq("idempotencyKey", trimmedKey),
        )
        .first();
      if (existingRecord) {
        const existingCmdId = ctx.db.normalizeId(
          "sessionCommands",
          existingRecord.resourceId,
        );
        const existingCmd = existingCmdId
          ? await ctx.db.get("sessionCommands", existingCmdId)
          : null;
        if (existingCmdId && existingCmd) {
          if ((existingCmd.envHash ?? null) !== (args.envHash ?? null)) {
            throw new ConvexError({
              code: "idempotency_conflict",
              message: `Idempotency key "${trimmedKey}" was already used with different env or secrets`,
            });
          }
          return {
            commandId: existingCmdId,
            commandNumber: existingCmd.commandNumber,
            deduplicated: true,
            status: existingCmd.status,
          };
        }
      }
    }

    const [queuedCommands, runningCommands] = await Promise.all([
      ctx.db
        .query("sessionCommands")
        .withIndex("by_sessionId_status", (q) =>
          q.eq("sessionId", args.sessionId).eq("status", "queued"),
        )
        .take(MAX_CONCURRENT_SESSION_COMMANDS + 2),
      ctx.db
        .query("sessionCommands")
        .withIndex("by_sessionId_status", (q) =>
          q.eq("sessionId", args.sessionId).eq("status", "running"),
        )
        .take(MAX_CONCURRENT_SESSION_COMMANDS + 2),
    ]);

    if (
      queuedCommands.length + runningCommands.length >=
      MAX_CONCURRENT_SESSION_COMMANDS
    ) {
      throw new ConvexError({
        code: "concurrency_limit",
        message: `Maximum of ${MAX_CONCURRENT_SESSION_COMMANDS} concurrent active commands per session reached.`,
        retryAfterMs: 2_000,
      });
    }

    const latestCmd = await ctx.db
      .query("sessionCommands")
      .withIndex("by_sessionId", (q) => q.eq("sessionId", args.sessionId))
      .order("desc")
      .first();
    const commandNumber = (latestCmd?.commandNumber ?? 0) + 1;
    const now = Date.now();
    const initialStatus =
      args.mode === "foreground" ? ("running" as const) : ("queued" as const);

    const commandId = await ctx.db.insert("sessionCommands", {
      sessionId: args.sessionId,
      commandNumber,
      mode: args.mode,
      command,
      runtime: args.runtime,
      cwd: args.cwd,
      ...(args.envNames && args.envNames.length > 0
        ? { envNames: [...args.envNames].sort() }
        : {}),
      ...(args.secretNames && args.secretNames.length > 0
        ? { secretNames: [...args.secretNames].sort() }
        : {}),
      ...(args.envHash ? { envHash: args.envHash } : {}),
      status: initialStatus,
      remoteCommandRef: null,
      stdoutOffset: 0,
      stderrOffset: 0,
      exitCode: null,
      failureClass: null,
      errorMessage: null,
      cancelRequestedAt: null,
      pollFailures: 0,
      pollIntervalMs: 2_000,
      startedAt: now,
      completedAt: null,
    });

    if (trimmedKey && args.apiKeyId && args.mode === "detached") {
      await ctx.db.insert("idempotencyRecords", {
        apiKeyId: args.apiKeyId,
        endpoint,
        idempotencyKey: trimmedKey,
        resourceId: String(commandId),
        createdAt: now,
      });
    }

    await appendSingleSessionLog(ctx, {
      sessionId: args.sessionId,
      commandId,
      stream: "system",
      text: `Command #${commandNumber} (${args.mode}): ${command}`,
      ts: now,
    });

    return {
      commandId,
      commandNumber,
      deduplicated: false,
      status: initialStatus,
    };
  },
});

export const internalMarkCommandRunning = internalMutation({
  args: {
    commandId: v.id("sessionCommands"),
    remoteCommandRef: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const cmd = await ctx.db.get("sessionCommands", args.commandId);
    if (!cmd || isTerminalCommandStatus(cmd.status)) {
      return null;
    }

    await ctx.db.patch("sessionCommands", args.commandId, {
      status: "running",
      remoteCommandRef: args.remoteCommandRef,
    });
    return null;
  },
});

export const internalAppendSessionLogs = internalMutation({
  args: {
    sessionId: v.id("sessions"),
    chunks: v.array(
      v.object({
        commandId: v.union(v.id("sessionCommands"), v.null()),
        stream: logStreamValidator,
        text: v.string(),
        ts: v.number(),
      }),
    ),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await appendSessionLogsBatch(ctx, args.sessionId, args.chunks);
    return null;
  },
});

export const internalCompleteForegroundCommand = internalMutation({
  args: {
    sessionId: v.id("sessions"),
    commandId: v.id("sessionCommands"),
    status: v.union(
      v.literal("succeeded"),
      v.literal("failed"),
      v.literal("timed_out"),
    ),
    exitCode: v.union(v.number(), v.null()),
    failureClass: v.union(failureClassValidator, v.null()),
    errorMessage: v.union(v.string(), v.null()),
    stdout: v.string(),
    stderr: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const cmd = await ctx.db.get("sessionCommands", args.commandId);
    if (!cmd || isTerminalCommandStatus(cmd.status)) {
      return null;
    }

    const now = Date.now();
    await ctx.db.patch("sessionCommands", args.commandId, {
      status: args.status,
      exitCode: args.exitCode,
      failureClass: args.failureClass,
      errorMessage: args.errorMessage,
      completedAt: now,
    });

    const entries: Array<{
      commandId: Id<"sessionCommands"> | null;
      stream: "stdout" | "stderr" | "system";
      text: string;
      ts: number;
    }> = [];

    for (const line of packSessionOutputChunks(args.stdout)) {
      entries.push({
        commandId: args.commandId,
        stream: "stdout",
        text: line,
        ts: now,
      });
    }
    for (const line of packSessionOutputChunks(args.stderr)) {
      entries.push({
        commandId: args.commandId,
        stream: "stderr",
        text: line,
        ts: now,
      });
    }
    if (
      args.errorMessage &&
      args.status !== "succeeded" &&
      entries.every((e) => e.stream !== "stderr")
    ) {
      entries.push({
        commandId: args.commandId,
        stream: "stderr",
        text: args.errorMessage,
        ts: now,
      });
    }

    await appendSessionLogsBatch(ctx, args.sessionId, entries);
    return null;
  },
});

export const internalApplyCommandPoll = internalMutation({
  args: {
    sessionId: v.id("sessions"),
    commandId: v.id("sessionCommands"),
    stdoutOffset: v.number(),
    stderrOffset: v.number(),
    stdoutChunk: v.optional(v.string()),
    stderrChunk: v.optional(v.string()),
    pollFailures: v.number(),
    pollIntervalMs: v.number(),
    nextStatus: v.optional(sessionCommandStatusValidator),
    exitCode: v.optional(v.union(v.number(), v.null())),
    failureClass: v.optional(v.union(failureClassValidator, v.null())),
    errorMessage: v.optional(v.union(v.string(), v.null())),
  },
  returns: v.object({
    shouldContinue: v.boolean(),
    cancelRequested: v.boolean(),
    sessionActive: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const [session, cmd] = await Promise.all([
      ctx.db.get("sessions", args.sessionId),
      ctx.db.get("sessionCommands", args.commandId),
    ]);

    if (!session || !cmd || session.status !== "ready") {
      return {
        shouldContinue: false,
        cancelRequested: true,
        sessionActive: false,
      };
    }

    if (isTerminalCommandStatus(cmd.status)) {
      return {
        shouldContinue: false,
        cancelRequested: cmd.cancelRequestedAt !== null,
        sessionActive: true,
      };
    }

    const now = Date.now();
    const isTerminal =
      args.nextStatus !== undefined && isTerminalCommandStatus(args.nextStatus);

    await ctx.db.patch("sessionCommands", args.commandId, {
      stdoutOffset: args.stdoutOffset,
      stderrOffset: args.stderrOffset,
      pollFailures: args.pollFailures,
      pollIntervalMs: args.pollIntervalMs,
      ...(args.nextStatus !== undefined ? { status: args.nextStatus } : {}),
      ...(args.exitCode !== undefined ? { exitCode: args.exitCode } : {}),
      ...(args.failureClass !== undefined
        ? { failureClass: args.failureClass }
        : {}),
      ...(args.errorMessage !== undefined
        ? { errorMessage: args.errorMessage }
        : {}),
      ...(isTerminal ? { completedAt: now } : {}),
    });

    const entries: Array<{
      commandId: Id<"sessionCommands"> | null;
      stream: "stdout" | "stderr" | "system";
      text: string;
      ts: number;
    }> = [];

    if (args.stdoutChunk) {
      for (const line of packSessionOutputChunks(args.stdoutChunk)) {
        entries.push({
          commandId: args.commandId,
          stream: "stdout",
          text: line,
          ts: now,
        });
      }
    }
    if (args.stderrChunk) {
      for (const line of packSessionOutputChunks(args.stderrChunk)) {
        entries.push({
          commandId: args.commandId,
          stream: "stderr",
          text: line,
          ts: now,
        });
      }
    }
    if (isTerminal && args.errorMessage && args.nextStatus === "lost") {
      entries.push({
        commandId: args.commandId,
        stream: "system",
        text: args.errorMessage,
        ts: now,
      });
    }

    await appendSessionLogsBatch(ctx, args.sessionId, entries);

    return {
      shouldContinue: !isTerminal && cmd.cancelRequestedAt === null,
      cancelRequested: cmd.cancelRequestedAt !== null,
      sessionActive: true,
    };
  },
});

export const internalRequestKillCommand = internalMutation({
  args: {
    sessionId: v.id("sessions"),
    commandId: v.id("sessionCommands"),
    finalizeImmediately: v.optional(v.boolean()),
  },
  returns: v.object({
    alreadyTerminal: v.boolean(),
    status: sessionCommandStatusValidator,
    remoteCommandRef: v.union(v.string(), v.null()),
    hasCommandSecrets: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const [session, cmd] = await Promise.all([
      ctx.db.get("sessions", args.sessionId),
      ctx.db.get("sessionCommands", args.commandId),
    ]);
    if (!session || !cmd || cmd.sessionId !== args.sessionId) {
      throw new ConvexError({
        code: "not_found",
        message: "Session command not found",
      });
    }

    if (isTerminalCommandStatus(cmd.status)) {
      return {
        alreadyTerminal: true,
        status: cmd.status,
        remoteCommandRef: cmd.remoteCommandRef,
        hasCommandSecrets: (cmd.secretNames?.length ?? 0) > 0,
      };
    }

    const now = Date.now();
    const shouldFinalize = Boolean(
      args.finalizeImmediately || !cmd.remoteCommandRef,
    );
    await ctx.db.patch("sessionCommands", args.commandId, {
      cancelRequestedAt: now,
      ...(shouldFinalize
        ? {
            status: "killed" as const,
            errorMessage: "Command killed by operator",
            completedAt: now,
          }
        : {}),
    });

    await appendSingleSessionLog(ctx, {
      sessionId: args.sessionId,
      commandId: args.commandId,
      stream: "system",
      text: `Kill requested for command #${cmd.commandNumber}`,
      ts: now,
    });

    return {
      alreadyTerminal: false,
      status: shouldFinalize ? ("killed" as const) : cmd.status,
      remoteCommandRef: cmd.remoteCommandRef,
      hasCommandSecrets: (cmd.secretNames?.length ?? 0) > 0,
    };
  },
});

export const internalMarkCommandKilled = internalMutation({
  args: {
    sessionId: v.id("sessions"),
    commandId: v.id("sessionCommands"),
  },
  returns: v.object({
    status: sessionCommandStatusValidator,
  }),
  handler: async (ctx, args) => {
    const cmd = await ctx.db.get("sessionCommands", args.commandId);
    if (!cmd || cmd.sessionId !== args.sessionId) {
      throw new ConvexError({
        code: "not_found",
        message: "Session command not found",
      });
    }
    if (isTerminalCommandStatus(cmd.status)) {
      return { status: cmd.status };
    }

    const now = Date.now();
    await ctx.db.patch("sessionCommands", args.commandId, {
      status: "killed",
      errorMessage: "Command killed",
      completedAt: now,
    });
    await appendSingleSessionLog(ctx, {
      sessionId: args.sessionId,
      commandId: args.commandId,
      stream: "system",
      text: `Command #${cmd.commandNumber} killed`,
      ts: now,
    });
    return { status: "killed" as const };
  },
});

async function planSessionTtlRenewal(
  ctx: QueryCtx,
  args: { sessionId: Id<"sessions">; ttlSeconds: number },
) {
  const session = await ctx.db.get("sessions", args.sessionId);
  if (!session) {
    throw new ConvexError({ code: "not_found", message: "Session not found" });
  }
  const providerId = session.selectedProvider;
  if (session.status !== "ready" || !providerId) {
    throw new ConvexError({
      code: "conflict",
      message: `Cannot renew TTL when session is "${session.status}"`,
    });
  }

  const now = Date.now();
  const sessionCapAt = session.createdAt + HARD_SESSION_MAX_TTL_SECONDS * 1000;
  // Legacy Smol records have no fixed deadline on file. Keep their current expiry as an upper bound.
  const providerCapAt =
    providerId === "smolmachines"
      ? (session.providerDeadlineAt ?? session.ttlDeadlineAt)
      : Infinity;
  const hardCapAt = Math.min(sessionCapAt, providerCapAt);
  const remainingSeconds = Math.floor((hardCapAt - now) / 1000);
  if (remainingSeconds <= 0) {
    throw new ConvexError({
      code: "conflict",
      message:
        providerCapAt < sessionCapAt
          ? "Session has reached the Provider lifetime limit"
          : "Session has reached the 24-hour maximum lifetime limit",
    });
  }
  const ttlSeconds = Math.min(
    clampSessionTtlSeconds(args.ttlSeconds),
    remainingSeconds,
  );
  const ttlDeadlineAt = now + ttlSeconds * 1000;
  const addedMs = ttlDeadlineAt - session.ttlDeadlineAt;
  if (addedMs > 0 && !session.isByok && isRealProvider(providerId)) {
    const entry = resolveProviderSizeEntry({ providerId }, session.size);
    await enforceSessionBudget(ctx, {
      now,
      isDemoUi: session.source === "ui" && !session.apiKeyId,
      estimatedCostUsd: worstCaseSessionCostUsd(
        entry?.hourlyUsd ?? 0,
        addedMs / 1000,
      ),
    });
  }

  return { session, providerId, now, ttlSeconds, ttlDeadlineAt };
}

export const internalCheckSessionTtlRenewal = internalQuery({
  args: {
    sessionId: v.id("sessions"),
    ttlSeconds: v.number(),
  },
  returns: v.object({
    providerId: providerIdValidator,
    sandboxRef: v.union(v.string(), v.null()),
    createdAt: v.number(),
    ttlSeconds: v.number(),
  }),
  handler: async (ctx, args) => {
    const { session, providerId, ttlSeconds } = await planSessionTtlRenewal(
      ctx,
      args,
    );
    return {
      providerId,
      sandboxRef: session.sandboxRef,
      createdAt: session.createdAt,
      ttlSeconds,
    };
  },
});

export const internalRenewSessionTtl = internalMutation({
  args: {
    sessionId: v.id("sessions"),
    ttlSeconds: v.number(),
  },
  returns: v.object({
    ttlSeconds: v.number(),
    ttlDeadlineAt: v.number(),
  }),
  handler: async (ctx, args) => {
    const { now, ttlSeconds, ttlDeadlineAt } = await planSessionTtlRenewal(
      ctx,
      args,
    );

    await ctx.db.patch("sessions", args.sessionId, {
      ttlSeconds,
      ttlDeadlineAt,
    });

    const leases = await ctx.db
      .query("sandboxLeases")
      .withIndex("by_sessionId", (q) => q.eq("sessionId", args.sessionId))
      .take(10);

    for (const lease of leases) {
      if (lease.status !== "active") continue;
      await ctx.db.patch("sandboxLeases", lease._id, {
        expiresAt: ttlDeadlineAt,
      });

      await ctx.scheduler.runAt(
        Math.max(now + 100, ttlDeadlineAt + LEASE_REAP_BUFFER_MS),
        internal.runs.internalReapExpiredLease,
        {
          leaseId: lease._id,
          expectedExpiresAt: ttlDeadlineAt,
        },
      );
    }

    await appendSingleSessionLog(ctx, {
      sessionId: args.sessionId,
      commandId: null,
      stream: "system",
      text: `Session TTL renewed to ${ttlSeconds}s`,
      ts: now,
    });

    return { ttlSeconds, ttlDeadlineAt };
  },
});

async function beginCloseSessionInternal(
  ctx: MutationCtx,
  args: {
    sessionId: Id<"sessions">;
    mode: "close" | "kill";
  },
) {
  const session = await ctx.db.get("sessions", args.sessionId);
  if (!session) {
    throw new ConvexError({ code: "not_found", message: "Session not found" });
  }

  if (isTerminalSessionStatus(session.status) || session.status === "closing") {
    return {
      alreadyTerminal: true,
      status: session.status,
      sandboxRef: session.sandboxRef,
      selectedProvider: session.selectedProvider,
      isByok: session.isByok,
      size: session.size,
      createdAt: session.createdAt,
      costUsd: session.costUsd,
      settledCostUsd: session.settledCostUsd,
      costSettled: session.costSettled,
    };
  }

  const now = Date.now();
  await ctx.db.patch("sessions", args.sessionId, {
    status: "closing",
    cancelRequestedAt: session.cancelRequestedAt ?? now,
  });

  const activeCommandBatches = await Promise.all([
    ctx.db
      .query("sessionCommands")
      .withIndex("by_sessionId_status", (q) =>
        q.eq("sessionId", args.sessionId).eq("status", "queued"),
      )
      .take(20),
    ctx.db
      .query("sessionCommands")
      .withIndex("by_sessionId_status", (q) =>
        q.eq("sessionId", args.sessionId).eq("status", "running"),
      )
      .take(20),
  ]);

  for (const cmd of [...activeCommandBatches[0], ...activeCommandBatches[1]]) {
    await ctx.db.patch("sessionCommands", cmd._id, {
      status: "killed",
      cancelRequestedAt: now,
      errorMessage:
        args.mode === "kill"
          ? "Parent session killed"
          : "Parent session closed",
      completedAt: now,
    });
  }

  const leases = await ctx.db
    .query("sandboxLeases")
    .withIndex("by_sessionId", (q) => q.eq("sessionId", args.sessionId))
    .take(10);

  const activeLeases = leases.filter((lease) => lease.status === "active");
  if (activeLeases.length > 0) {
    const nextLeaseStatus = args.mode === "kill" ? "killed" : "released";
    for (const lease of activeLeases) {
      await ctx.db.patch("sandboxLeases", lease._id, {
        status: nextLeaseStatus,
        reapedAt: now,
      });

      await adjustProviderActiveLeases(ctx, lease.providerId, -1);
    }

    await adjustLeaseCounters(
      ctx,
      args.mode === "kill"
        ? { active: -activeLeases.length, killed: activeLeases.length }
        : { active: -activeLeases.length, released: activeLeases.length },
    );
  }

  await appendSingleSessionLog(ctx, {
    sessionId: args.sessionId,
    commandId: null,
    stream: "system",
    text:
      args.mode === "kill"
        ? "Session kill requested; tearing down sandbox"
        : "Closing session cleanly and settling usage",
    ts: now,
  });

  return {
    alreadyTerminal: false,
    status: "closing" as const,
    sandboxRef: session.sandboxRef,
    selectedProvider: session.selectedProvider,
    isByok: session.isByok,
    size: session.size,
    createdAt: session.createdAt,
    costUsd: session.costUsd,
    settledCostUsd: session.settledCostUsd,
    costSettled: session.costSettled,
  };
}

export const internalBeginCloseSession = internalMutation({
  args: {
    sessionId: v.id("sessions"),
    mode: v.union(v.literal("close"), v.literal("kill")),
  },
  returns: v.object({
    alreadyTerminal: v.boolean(),
    status: sessionStatusValidator,
    sandboxRef: v.union(v.string(), v.null()),
    selectedProvider: v.union(providerIdValidator, v.null()),
    isByok: v.boolean(),
    size: v.optional(sandboxSizeValidator),
    createdAt: v.number(),
    costUsd: v.number(),
    settledCostUsd: v.union(v.number(), v.null()),
    costSettled: v.boolean(),
  }),
  handler: async (ctx, args) => {
    return await beginCloseSessionInternal(ctx, args);
  },
});

export const internalFinalizeSession = internalMutation({
  args: {
    sessionId: v.id("sessions"),
    status: v.union(v.literal("closed"), v.literal("killed")),
    costUsd: v.number(),
    settledCostUsd: v.union(v.number(), v.null()),
    costSettled: v.boolean(),
    errorMessage: v.optional(v.union(v.string(), v.null())),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const session = await ctx.db.get("sessions", args.sessionId);
    if (!session) return null;

    const now = Date.now();
    const shouldRecordSpend = session.closedAt === null;

    await ctx.db.patch("sessions", args.sessionId, {
      status: args.status,
      costUsd: args.costUsd,
      settledCostUsd: args.settledCostUsd,
      costSettled: args.costSettled,
      ...(args.errorMessage !== undefined
        ? { errorMessage: args.errorMessage }
        : {}),
      closedAt: session.closedAt ?? now,
    });

    const residualLeases = await ctx.db
      .query("sandboxLeases")
      .withIndex("by_sessionId", (q) => q.eq("sessionId", args.sessionId))
      .take(10);
    const activeResidual = residualLeases.filter((l) => l.status === "active");
    if (activeResidual.length > 0) {
      const nextStatus = args.status === "killed" ? "killed" : "released";
      for (const lease of activeResidual) {
        await ctx.db.patch("sandboxLeases", lease._id, {
          status: nextStatus,
          reapedAt: now,
        });
        await adjustProviderActiveLeases(ctx, lease.providerId, -1);
        if (!session.isByok) {
          await killRetrier.run(ctx, internal.runner.killSandbox, {
            providerId: lease.providerId,
            sandboxRef: lease.sandboxRef,
          });
        }
      }
      await adjustLeaseCounters(
        ctx,
        args.status === "killed"
          ? { active: -activeResidual.length, killed: activeResidual.length }
          : { active: -activeResidual.length, released: activeResidual.length },
      );
    }

    if (
      shouldRecordSpend &&
      session.selectedProvider &&
      isRealProvider(session.selectedProvider) &&
      !session.isByok &&
      args.costUsd > 0
    ) {
      await recordRealSessionSpend(ctx, {
        costUsd: args.costUsd,
        now,
        isDemoUi: session.source === "ui" && !session.apiKeyId,
      });
    }

    const costSource = args.costSettled ? "exact usage" : "duration estimate";
    await appendSingleSessionLog(ctx, {
      sessionId: args.sessionId,
      commandId: null,
      stream: "system",
      text: `Session ${args.status}; final cost $${args.costUsd.toFixed(6)} (${costSource})`,
      ts: now,
    });

    return null;
  },
});

/**
 * Applies an exact Provider cost that arrived after close (Provider metering
 * can lag teardown). Idempotent: no-op unless the Session is closed or killed
 * and still unsettled. Daily spend stays as recorded at finalize time.
 */
export const internalApplyDelayedCostSettlement = internalMutation({
  args: {
    sessionId: v.id("sessions"),
    costUsd: v.number(),
  },
  returns: v.boolean(),
  handler: async (ctx, args) => {
    const session = await ctx.db.get("sessions", args.sessionId);
    if (!session) return false;
    if (session.status !== "closed" && session.status !== "killed") {
      return false;
    }
    if (session.costSettled) return false;

    await ctx.db.patch("sessions", args.sessionId, {
      costUsd: args.costUsd,
      settledCostUsd: args.costUsd,
      costSettled: true,
    });
    await appendSingleSessionLog(ctx, {
      sessionId: args.sessionId,
      commandId: null,
      stream: "system",
      text: `Session cost settled at $${args.costUsd.toFixed(6)} (exact usage, reported after close)`,
      ts: Date.now(),
    });
    return true;
  },
});

export const internalEnqueueKillRetry = internalMutation({
  args: {
    providerId: providerIdValidator,
    sandboxRef: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    await killRetrier.run(ctx, internal.runner.killSandbox, {
      providerId: args.providerId,
      sandboxRef: args.sandboxRef,
    });
    return null;
  },
});

const DEFAULT_STAGED_RELAY_BLOB_TTL_MS = 5 * 60 * 1000;

export const internalRegisterStagedRelayBlob = internalMutation({
  args: {
    storageId: v.id("_storage"),
    ttlMs: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const now = Date.now();
    const ttlMs = Math.max(
      5_000,
      Math.round(args.ttlMs ?? DEFAULT_STAGED_RELAY_BLOB_TTL_MS),
    );
    await ctx.db.insert("stagedRelayBlobs", {
      storageId: args.storageId,
      createdAt: now,
      expiresAt: now + ttlMs,
    });
    await ctx.scheduler.runAfter(
      ttlMs,
      internal.sessions.internalCleanupStagedRelayBlob,
      { storageId: args.storageId },
    );
    return null;
  },
});

export const internalCleanupStagedRelayBlob = internalMutation({
  args: {
    storageId: v.id("_storage"),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("stagedRelayBlobs")
      .withIndex("by_storageId", (q) => q.eq("storageId", args.storageId))
      .take(10);
    for (const row of rows) {
      await ctx.db.delete("stagedRelayBlobs", row._id);
    }
    await ctx.storage.delete(args.storageId).catch(() => {});
    return null;
  },
});

export const internalSweepExpiredRelayBlobs = internalMutation({
  args: {},
  returns: v.number(),
  handler: async (ctx) => {
    const now = Date.now();
    const expired = await ctx.db
      .query("stagedRelayBlobs")
      .withIndex("by_expiresAt", (q) => q.lte("expiresAt", now))
      .take(50);
    let cleaned = 0;
    for (const row of expired) {
      await ctx.storage.delete(row.storageId).catch(() => {});
      await ctx.db.delete("stagedRelayBlobs", row._id);
      cleaned += 1;
    }
    return cleaned;
  },
});

export const listSessions = query({
  args: {
    limit: v.optional(v.number()),
    ownerSecret: v.optional(v.string()),
  },
  returns: v.array(publicSessionDocValidator),
  handler: async (ctx, args) => {
    const rawLimit =
      args.limit !== undefined && Number.isFinite(args.limit)
        ? Math.round(args.limit)
        : 25;
    const bounded = Math.min(Math.max(rawLimit, 1), 100);
    const viewerOwnerId = await resolveOwnerId(ctx, args.ownerSecret);

    const [publicSessions, ownedSessions] = await Promise.all([
      ctx.db
        .query("sessions")
        .withIndex("by_visibility_createdAt", (q) =>
          q.eq("visibility", "public"),
        )
        .order("desc")
        .take(bounded),
      viewerOwnerId
        ? ctx.db
            .query("sessions")
            .withIndex("by_ownerId_createdAt", (q) =>
              q.eq("ownerId", viewerOwnerId),
            )
            .order("desc")
            .take(bounded)
        : Promise.resolve([]),
    ]);

    return mergeVisibleByCreatedAt(publicSessions, ownedSessions, bounded).map(
      (doc) => toPublicSession(doc, viewerOwnerId),
    );
  },
});

export const internalListSessionsByApiKey = internalQuery({
  args: {
    apiKeyId: v.id("apiKeys"),
    limit: v.optional(v.number()),
  },
  returns: v.array(sessionDocValidator),
  handler: async (ctx, args) => {
    const rawLimit =
      args.limit !== undefined && Number.isFinite(args.limit)
        ? Math.round(args.limit)
        : 25;
    const bounded = Math.min(Math.max(rawLimit, 1), 100);
    return await ctx.db
      .query("sessions")
      .withIndex("by_apiKeyId", (q) => q.eq("apiKeyId", args.apiKeyId))
      .order("desc")
      .take(bounded);
  },
});

export const getSessionDetail = query({
  args: {
    sessionId: v.id("sessions"),
    afterSeq: v.optional(v.number()),
    ownerSecret: v.optional(v.string()),
  },
  returns: v.union(
    v.object({
      session: publicSessionDocValidator,
      commands: v.array(sessionCommandDocValidator),
      logs: v.array(sessionLogDocValidator),
      leases: v.array(sandboxLeaseDocValidator),
      nextAfterSeq: v.number(),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const [detail, viewerOwnerId] = await Promise.all([
      readSessionDetailHelper(ctx, args.sessionId, args.afterSeq),
      resolveOwnerId(ctx, args.ownerSecret),
    ]);
    if (!detail || !canViewResource(detail.session, viewerOwnerId)) {
      return null;
    }
    return {
      session: toPublicSession(detail.session, viewerOwnerId),
      commands: detail.commands.map(toPublicSessionCommand),
      logs: detail.logs,
      leases: detail.leases,
      nextAfterSeq: detail.nextAfterSeq,
    };
  },
});

export const internalGetSession = internalQuery({
  args: { sessionId: v.id("sessions") },
  returns: v.union(sessionDocValidator, v.null()),
  handler: async (ctx, args) => {
    return await ctx.db.get("sessions", args.sessionId);
  },
});

export const internalAuthorizeSessionPreview = internalQuery({
  args: {
    sessionId: v.id("sessions"),
    apiKeyId: v.optional(v.id("apiKeys")),
    ownerId: v.optional(v.string()),
  },
  returns: v.object({
    sessionId: v.id("sessions"),
    selectedProvider: providerIdValidator,
    providerRef: v.string(),
    isByok: v.boolean(),
    ttlDeadlineAt: v.number(),
    expiresAt: v.number(),
  }),
  handler: async (ctx, args) => {
    const session = await ctx.db.get("sessions", args.sessionId);
    if (!session) {
      throw new ConvexError({
        code: "not_found",
        message: "Session not found",
      });
    }

    const ownsByApiKey =
      args.apiKeyId !== undefined && session.apiKeyId === args.apiKeyId;
    const ownsByUser =
      args.apiKeyId === undefined &&
      canControlResource(session, args.ownerId ?? null);
    if (!ownsByApiKey && !ownsByUser) {
      throw new ConvexError({
        code: "forbidden",
        message: "Only the Session owner can request a preview URL",
      });
    }

    if (session.status !== "ready") {
      throw new ConvexError({
        code: "conflict",
        message: `Session is "${session.status}", must be "ready" to request a preview URL`,
      });
    }

    if (!session.selectedProvider || !session.sandboxRef) {
      throw new ConvexError({
        code: "conflict",
        message: "Ready Session is missing its Provider or sandbox reference",
      });
    }

    return {
      sessionId: session._id,
      selectedProvider: session.selectedProvider,
      providerRef: session.sandboxRef,
      isByok: session.isByok,
      ttlDeadlineAt: session.ttlDeadlineAt,
      expiresAt: session.ttlDeadlineAt,
    };
  },
});

export const internalGetSessionByStringId = internalQuery({
  args: { sessionId: v.string() },
  returns: v.union(sessionDocValidator, v.null()),
  handler: async (ctx, args) => {
    const normalized = ctx.db.normalizeId("sessions", args.sessionId);
    if (!normalized) return null;
    return await ctx.db.get("sessions", normalized);
  },
});

export const internalGetSessionDetailWithCursor = internalQuery({
  args: {
    sessionId: v.string(),
    afterSeq: v.optional(v.number()),
  },
  returns: v.union(
    v.object({
      session: sessionDocValidator,
      commands: v.array(sessionCommandDocValidator),
      logs: v.array(sessionLogDocValidator),
      leases: v.array(sandboxLeaseDocValidator),
      nextAfterSeq: v.number(),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const normalized = ctx.db.normalizeId("sessions", args.sessionId);
    if (!normalized) return null;
    return await readSessionDetailHelper(ctx, normalized, args.afterSeq);
  },
});

export const internalGetSessionCommandDetailWithCursor = internalQuery({
  args: {
    sessionId: v.string(),
    commandId: v.string(),
    afterSeq: v.optional(v.number()),
  },
  returns: v.union(
    v.object({
      command: sessionCommandDocValidator,
      logs: v.array(sessionLogDocValidator),
      nextAfterSeq: v.number(),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const normalizedSessionId = ctx.db.normalizeId("sessions", args.sessionId);
    const normalizedCommandId = ctx.db.normalizeId(
      "sessionCommands",
      args.commandId,
    );
    if (!normalizedSessionId || !normalizedCommandId) return null;

    const command = await ctx.db.get("sessionCommands", normalizedCommandId);
    if (!command || command.sessionId !== normalizedSessionId) {
      return null;
    }

    const logsQuery =
      args.afterSeq !== undefined
        ? ctx.db
            .query("sessionLogs")
            .withIndex("by_commandId_seq", (q) =>
              q.eq("commandId", normalizedCommandId).gt("seq", args.afterSeq!),
            )
        : ctx.db
            .query("sessionLogs")
            .withIndex("by_commandId_seq", (q) =>
              q.eq("commandId", normalizedCommandId),
            );

    const logs = await logsQuery.take(500);
    const nextAfterSeq =
      logs.length > 0 ? logs[logs.length - 1].seq : (args.afterSeq ?? 0);

    return {
      command,
      logs,
      nextAfterSeq,
    };
  },
});

export const internalGetSessionCommandState = internalQuery({
  args: {
    sessionId: v.id("sessions"),
    commandId: v.id("sessionCommands"),
  },
  returns: v.union(
    v.object({
      session: sessionDocValidator,
      command: sessionCommandDocValidator,
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const [session, command] = await Promise.all([
      ctx.db.get("sessions", args.sessionId),
      ctx.db.get("sessionCommands", args.commandId),
    ]);
    if (!session || !command || command.sessionId !== args.sessionId) {
      return null;
    }
    return { session, command };
  },
});

async function executeKillSessionInternal(
  ctx: MutationCtx,
  sessionId: Id<"sessions">,
) {
  const began = await beginCloseSessionInternal(ctx, {
    sessionId,
    mode: "kill",
  });

  if (began.alreadyTerminal) {
    return {
      status: began.status,
      alreadyTerminal: true,
    };
  }

  if (!began.isByok && began.selectedProvider && began.sandboxRef) {
    await ctx.scheduler.runAfter(
      0,
      internal.sessionRunner.teardownAndSettleSession,
      {
        sessionId,
        providerId: began.selectedProvider,
        sandboxRef: began.sandboxRef,
        size: began.size,
        createdAt: began.createdAt,
        finalStatus: "killed",
      },
    );
  } else {
    await ctx.db.patch("sessions", sessionId, {
      status: "killed",
      closedAt: Date.now(),
    });
  }

  return {
    status: "killed" as const,
    alreadyTerminal: false,
  };
}

export const killSession = mutation({
  args: {
    sessionId: v.id("sessions"),
    ownerSecret: v.string(),
  },
  returns: v.object({
    status: sessionStatusValidator,
    alreadyTerminal: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const callerOwnerId = await requireOwnerId(ctx, args.ownerSecret);
    const session = await ctx.db.get("sessions", args.sessionId);
    if (!session) {
      throw new ConvexError({
        code: "not_found",
        message: "Session not found",
      });
    }
    if (!canControlResource(session, callerOwnerId)) {
      throw new ConvexError({
        code: "forbidden",
        message: "Only the owner can stop this session",
      });
    }
    return await executeKillSessionInternal(ctx, args.sessionId);
  },
});

export const internalKillSession = internalMutation({
  args: { sessionId: v.id("sessions") },
  returns: v.object({
    status: sessionStatusValidator,
    alreadyTerminal: v.boolean(),
  }),
  handler: async (ctx, args) => {
    return await executeKillSessionInternal(ctx, args.sessionId);
  },
});

export const launchDemoSession = mutation({
  args: {
    ownerSecret: v.optional(v.string()),
    size: v.optional(sandboxSizeValidator),
  },
  returns: v.id("sessions"),
  handler: async (ctx, args) => {
    const DEMO_SESSION_TTL_SECONDS = 120;
    const ownerId = await requireOwnerId(ctx, args.ownerSecret);
    const plan = await planAndCreateSessionInternal(ctx, {
      source: "ui",
      ownerId,
      visibility: "public",
      providerId: null,
      size: args.size,
      policyOverride: "cheapest" as const,
      ttlSeconds: DEMO_SESSION_TTL_SECONDS,
      isByok: false,
      demoOnly: false,
    });

    await ctx.scheduler.runAfter(
      0,
      internal.sessionRunner.runDemoSessionWorkflow,
      {
        sessionId: plan.sessionId,
        candidateProviders: plan.candidateProviders,
        ttlSeconds: DEMO_SESSION_TTL_SECONDS,
      },
    );

    return plan.sessionId;
  },
});
