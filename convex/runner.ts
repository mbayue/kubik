"use node";

import { v } from "convex/values";
import { internalAction } from "./_generated/server";
import { ProviderAdapterError } from "./providers/adapter";
import { executeRunCandidates } from "./providers/executor";
import { getNodeProviderAdapter } from "./providers/nodeRegistry";
import { reportBackendError } from "./providers/sentry";
import { providerIdValidator } from "./validators";

export const killSandbox = internalAction({
  args: {
    providerId: providerIdValidator,
    sandboxRef: v.string(),
  },
  returns: v.null(),
  handler: async (_ctx, args) => {
    const adapter = getNodeProviderAdapter(args.providerId);
    try {
      await adapter.killByRef(args.sandboxRef);
    } catch (error) {
      if (
        error instanceof ProviderAdapterError &&
        (error.failureClass === "setup" || error.status === 404)
      ) {
        return null;
      }
      await reportBackendError({
        error,
        message:
          error instanceof Error ? error.message : "Sandbox teardown failed",
        level: "warning",
        tags: {
          component: "killSandbox",
          providerId: args.providerId,
        },
        extra: {
          sandboxRef: args.sandboxRef,
        },
      });
      throw error;
    }
    return null;
  },
});

export const executeRun = internalAction({
  args: {
    runId: v.id("runs"),
    candidateProviders: v.array(providerIdValidator),
    quickFallbackMs: v.union(v.number(), v.null()),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    return await executeRunCandidates(ctx, {
      runId: args.runId,
      candidateProviders: args.candidateProviders,
      quickFallbackMs: args.quickFallbackMs,
    });
  },
});
