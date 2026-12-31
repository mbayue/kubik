"use node";

import {
  BYOK_REQUIRES_COMPLETE_PROVIDER_MESSAGE,
  ByokRequestError,
  resolveRequestByok,
  type ResolvedRequestByok,
} from "@kubik-dev/sdk/byok";
import { ConvexError, v } from "convex/values";
import { internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { action } from "./_generated/server";
import type { ProviderCredentials, ProviderId } from "./providers/adapter";
import { executeRunCandidates } from "./providers/executor";
import {
  providerIdValidator,
  resourceVisibilityValidator,
  routingStrategyValidator,
  runtimeValidator,
  sandboxSizeValidator,
  byokCredentialFields,
} from "./validators";

export { redactByokSecrets } from "./providers/executor";

export const executeRunWithByok = action({
  args: {
    command: v.string(),
    runtime: runtimeValidator,
    providerId: v.optional(v.union(providerIdValidator, v.null())),
    policyOverride: v.optional(routingStrategyValidator),
    size: v.optional(sandboxSizeValidator),
    timeoutSeconds: v.optional(v.number()),
    ownerSecret: v.string(),
    visibility: v.optional(resourceVisibilityValidator),
    credentials: v.object(byokCredentialFields),
  },
  returns: v.id("runs"),
  handler: async (ctx, args): Promise<Id<"runs">> => {
    let resolved: ResolvedRequestByok | undefined;
    try {
      resolved = resolveRequestByok(args.credentials);
    } catch (error) {
      if (error instanceof ByokRequestError) {
        throw new ConvexError({ code: "bad_request", message: error.message });
      }
      throw error;
    }
    // Unreachable with a complete set (the resolver throws first), kept so a
    // future change cannot turn a missing set into a 500 deeper in the action.
    if (!resolved) {
      throw new ConvexError({
        code: "bad_request",
        message: BYOK_REQUIRES_COMPLETE_PROVIDER_MESSAGE,
      });
    }
    const credentials: ProviderCredentials = resolved.credentials;
    const byokProviders: ProviderId[] = resolved.configuredProviders;

    const plan: {
      runId: Id<"runs">;
      candidateProviders: ProviderId[];
      quickFallbackMs: number | null;
      timeoutSeconds: number;
      ttlDeadlineAt: number;
    } = await ctx.runMutation(internal.runs.internalCreateByokRun, {
      command: args.command,
      runtime: args.runtime,
      providerId: args.providerId ?? null,
      policyOverride: args.policyOverride,
      size: args.size,
      timeoutSeconds: args.timeoutSeconds,
      byokProviders,
      ownerSecret: args.ownerSecret,
      visibility: args.visibility,
    });

    await executeRunCandidates(ctx, {
      runId: plan.runId,
      candidateProviders: plan.candidateProviders,
      quickFallbackMs: plan.quickFallbackMs,
      credentials,
    });

    return plan.runId;
  },
});
