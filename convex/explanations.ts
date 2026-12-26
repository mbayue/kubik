import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Doc } from "./_generated/dataModel";
import {
  internalAction,
  internalMutation,
  internalQuery,
  mutation,
  query,
} from "./_generated/server";
import {
  explanationCostUsd,
  getNebiusConfig,
  getNebiusModelId,
  MAX_EXPLANATION_CHARS,
  NebiusCallError,
  NEBIUS_TIMEOUT_MS,
  streamNebiusChat,
} from "./explanations/nebius";
import {
  buildExplanationMessages,
  MAX_TAIL_LOG_LINES,
  parseRouteChain,
} from "./explanations/prompt";
import {
  enforceExplanationGuardrails,
  recordExplanationSpend,
} from "./guardrails";
import { canViewResource, resolveOwnerId } from "./ownership";
import { reportBackendError } from "./providers/sentry";
import { isTerminalRunStatus } from "./runs";
import { publicRunExplanationValidator } from "./validators";

/**
 * A `streaming` explanation older than this is treated as abandoned (its action
 * died) and may be retried. Well above the 20 s Nebius timeout.
 */
const STALE_STREAMING_MS = Math.max(60_000, NEBIUS_TIMEOUT_MS * 3);

function toPublicExplanation(doc: Doc<"runExplanations">) {
  return {
    _id: doc._id,
    runId: doc.runId,
    status: doc.status,
    text: doc.text,
    model: doc.model,
    ttftMs: doc.ttftMs,
    tokensPerSecond: doc.tokensPerSecond,
    promptTokens: doc.promptTokens,
    completionTokens: doc.completionTokens,
    costUsd: doc.costUsd,
    errorMessage: doc.errorMessage,
    createdAt: doc.createdAt,
    startedAt: doc.startedAt,
    completedAt: doc.completedAt,
  };
}

/** Whether the Explain control should be shown at all (Nebius key and model set). */
export const isRunExplanationEnabled = query({
  args: {},
  returns: v.boolean(),
  handler: async () => getNebiusModelId() !== null,
});

/** The saved Run Explanation for a Run the caller may view, or null. */
export const getRunExplanation = query({
  args: {
    runId: v.id("runs"),
    ownerSecret: v.optional(v.string()),
  },
  returns: v.union(publicRunExplanationValidator, v.null()),
  handler: async (ctx, args) => {
    const [run, viewerOwnerId] = await Promise.all([
      ctx.db.get("runs", args.runId),
      resolveOwnerId(ctx, args.ownerSecret),
    ]);
    if (!run || !canViewResource(run, viewerOwnerId)) return null;
    const doc = await ctx.db
      .query("runExplanations")
      .withIndex("by_runId", (q) => q.eq("runId", args.runId))
      .first();
    return doc ? toPublicExplanation(doc) : null;
  },
});

/**
 * Ask Nebius to explain a finished Run. Reuses the saved explanation (no call,
 * no limit used) when one is done or still streaming; otherwise checks limits
 * and starts the streaming call. Subscribe with `getRunExplanation`.
 */
export const requestRunExplanation = mutation({
  args: {
    runId: v.id("runs"),
    ownerSecret: v.optional(v.string()),
  },
  returns: v.object({
    explanationId: v.id("runExplanations"),
    cached: v.boolean(),
  }),
  handler: async (ctx, args) => {
    const model = getNebiusModelId();
    if (!model) {
      throw new ConvexError({
        code: "not_configured",
        message: "Run Explanations are not configured on this deployment.",
      });
    }

    const [run, viewerOwnerId] = await Promise.all([
      ctx.db.get("runs", args.runId),
      resolveOwnerId(ctx, args.ownerSecret),
    ]);
    if (!run) {
      throw new ConvexError({ code: "not_found", message: "Run not found" });
    }
    if (!canViewResource(run, viewerOwnerId)) {
      throw new ConvexError({
        code: "forbidden",
        message: "Only the owner can explain this private Run.",
      });
    }
    if (!isTerminalRunStatus(run.status)) {
      throw new ConvexError({
        code: "conflict",
        message: "Run Explanations are available once the Run finishes.",
      });
    }

    const now = Date.now();
    const existing = await ctx.db
      .query("runExplanations")
      .withIndex("by_runId", (q) => q.eq("runId", args.runId))
      .first();
    if (
      existing &&
      (existing.status === "done" ||
        (existing.status === "streaming" &&
          now - existing.startedAt < STALE_STREAMING_MS))
    ) {
      return { explanationId: existing._id, cached: true };
    }

    await enforceExplanationGuardrails(ctx, {
      ownerKey: viewerOwnerId ?? "anonymous",
      now,
    });

    const fresh = {
      status: "streaming" as const,
      text: "",
      model,
      ttftMs: null,
      tokensPerSecond: null,
      promptTokens: null,
      completionTokens: null,
      costUsd: null,
      errorMessage: null,
      startedAt: now,
      completedAt: null,
      ...(viewerOwnerId ? { requestedByOwnerId: viewerOwnerId } : {}),
    };
    let explanationId = existing?._id;
    const attempt = (existing?.attempt ?? 0) + 1;
    if (explanationId) {
      await ctx.db.patch("runExplanations", explanationId, {
        ...fresh,
        attempt,
      });
    } else {
      explanationId = await ctx.db.insert("runExplanations", {
        ...fresh,
        runId: args.runId,
        attempt,
        createdAt: now,
      });
    }

    await ctx.scheduler.runAfter(0, internal.explanations.internalGenerate, {
      explanationId,
      attempt,
    });
    return { explanationId, cached: false };
  },
});

export const internalBuildPrompt = internalQuery({
  args: { explanationId: v.id("runExplanations") },
  returns: v.union(
    v.object({ system: v.string(), user: v.string() }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const explanation = await ctx.db.get("runExplanations", args.explanationId);
    if (!explanation) return null;
    const run = await ctx.db.get("runs", explanation.runId);
    if (!run) return null;

    const tailOf = (stream: "stdout" | "stderr") =>
      ctx.db
        .query("runLogs")
        .withIndex("by_runId_stream_seq", (q) =>
          q.eq("runId", run._id).eq("stream", stream),
        )
        .order("desc")
        .take(MAX_TAIL_LOG_LINES);
    // Separate reads so a noisy stdout can never crowd out the stderr tail.
    const [
      attempts,
      providers,
      firstLog,
      stderrNewestFirst,
      stdoutNewestFirst,
    ] = await Promise.all([
      ctx.db
        .query("attempts")
        .withIndex("by_runId", (q) => q.eq("runId", run._id))
        .take(20),
      ctx.db.query("providers").withIndex("by_providerId").take(20),
      ctx.db
        .query("runLogs")
        .withIndex("by_runId_seq", (q) => q.eq("runId", run._id))
        .first(),
      tailOf("stderr"),
      tailOf("stdout"),
    ]);

    const knownProviders = new Set<string>(providers.map((p) => p.providerId));
    const routeChain = parseRouteChain(
      firstLog?.stream === "system" ? firstLog.text : null,
      attempts.map((attempt) => attempt.providerId),
      knownProviders,
    );
    const candidates = routeChain.flatMap((providerId) => {
      const provider = providers.find((p) => p.providerId === providerId);
      return provider ? [provider] : [];
    });

    return buildExplanationMessages({
      run,
      routeChain,
      attempts,
      candidates,
      logsNewestFirst: [...stderrNewestFirst, ...stdoutNewestFirst],
    });
  },
});

export const internalUpdateStreamingText = internalMutation({
  args: {
    explanationId: v.id("runExplanations"),
    attempt: v.number(),
    text: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const doc = await ctx.db.get("runExplanations", args.explanationId);
    if (!doc || doc.attempt !== args.attempt || doc.status !== "streaming") {
      return null;
    }
    await ctx.db.patch("runExplanations", args.explanationId, {
      text: args.text.slice(0, MAX_EXPLANATION_CHARS),
    });
    return null;
  },
});

export const internalCompleteExplanation = internalMutation({
  args: {
    explanationId: v.id("runExplanations"),
    attempt: v.number(),
    text: v.string(),
    model: v.string(),
    ttftMs: v.number(),
    tokensPerSecond: v.number(),
    promptTokens: v.number(),
    completionTokens: v.number(),
    costUsd: v.number(),
    ledgerCostUsd: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const now = Date.now();
    // Nebius billed this call (plus any abandoned stall retry) whatever happens to the document.
    await recordExplanationSpend(ctx, {
      costUsd: args.ledgerCostUsd ?? args.costUsd,
      now,
    });
    const doc = await ctx.db.get("runExplanations", args.explanationId);
    if (!doc || doc.attempt !== args.attempt || doc.status !== "streaming") {
      return null;
    }
    await ctx.db.patch("runExplanations", args.explanationId, {
      status: "done",
      text: args.text.slice(0, MAX_EXPLANATION_CHARS),
      model: args.model,
      ttftMs: args.ttftMs,
      tokensPerSecond: args.tokensPerSecond,
      promptTokens: args.promptTokens,
      completionTokens: args.completionTokens,
      costUsd: args.costUsd,
      errorMessage: null,
      completedAt: now,
    });
    return null;
  },
});

export const internalFailExplanation = internalMutation({
  args: {
    explanationId: v.id("runExplanations"),
    attempt: v.number(),
    errorMessage: v.string(),
    costUsd: v.optional(v.number()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const now = Date.now();
    if (args.costUsd !== undefined && args.costUsd > 0) {
      await recordExplanationSpend(ctx, { costUsd: args.costUsd, now });
    }
    const doc = await ctx.db.get("runExplanations", args.explanationId);
    if (!doc || doc.attempt !== args.attempt || doc.status !== "streaming") {
      return null;
    }
    await ctx.db.patch("runExplanations", args.explanationId, {
      status: "failed",
      text: "",
      errorMessage: args.errorMessage,
      completedAt: now,
    });
    return null;
  },
});

/** Streams the Nebius answer into the explanation document (ADR 0008). */
export const internalGenerate = internalAction({
  args: {
    explanationId: v.id("runExplanations"),
    attempt: v.number(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const fail = (errorMessage: string, costUsd?: number) =>
      ctx.runMutation(internal.explanations.internalFailExplanation, {
        explanationId: args.explanationId,
        attempt: args.attempt,
        errorMessage,
        ...(costUsd !== undefined && costUsd > 0 ? { costUsd } : {}),
      });

    const config = getNebiusConfig();
    if (!config) {
      await fail("Run Explanations are not configured on this deployment.");
      return null;
    }
    const prompt = await ctx.runQuery(
      internal.explanations.internalBuildPrompt,
      { explanationId: args.explanationId },
    );
    if (!prompt) {
      await fail("Run not found");
      return null;
    }

    try {
      const result = await streamNebiusChat({
        apiKey: config.apiKey,
        model: config.model,
        fallbackModel: config.fallbackModel,
        system: prompt.system,
        user: prompt.user,
        onText: (text) =>
          ctx.runMutation(internal.explanations.internalUpdateStreamingText, {
            explanationId: args.explanationId,
            attempt: args.attempt,
            text,
          }),
      });
      const answerCostUsd = explanationCostUsd(
        result.requestedModel,
        result.promptTokens,
        result.completionTokens,
      );
      const ledgerCostUsd = Number(
        (answerCostUsd + result.priorAttemptsCostUsd).toFixed(8),
      );
      await ctx.runMutation(internal.explanations.internalCompleteExplanation, {
        explanationId: args.explanationId,
        attempt: args.attempt,
        text: result.text,
        model: result.model,
        ttftMs: result.ttftMs,
        tokensPerSecond: result.tokensPerSecond,
        promptTokens: result.promptTokens,
        completionTokens: result.completionTokens,
        costUsd: answerCostUsd,
        ledgerCostUsd,
      });
    } catch (error) {
      if (!(error instanceof NebiusCallError)) {
        await reportBackendError({
          error,
          message: "Run Explanation failed unexpectedly",
          level: "warning",
          tags: { component: "runExplanation" },
        });
      }
      await fail(
        error instanceof NebiusCallError
          ? error.message
          : "Explanation failed, try again.",
        error instanceof NebiusCallError ? error.incurredCostUsd : undefined,
      );
    }
    return null;
  },
});
