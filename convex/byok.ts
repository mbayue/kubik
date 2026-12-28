"use node";

import {
  getConfiguredByokProviders,
  normalizeByokCredentials,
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
  assertValidByok,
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
    assertValidByok(args.credentials);
    const credentials: ProviderCredentials = {
      ...normalizeByokCredentials(args.credentials),
      byokOnly: true,
    };
    const byokProviders: ProviderId[] = getConfiguredByokProviders(credentials);

    if (byokProviders.length === 0) {
      throw new ConvexError({
        code: "bad_request",
        message:
          "Provide credentials for a supported Provider to run in BYOK mode.",
      });
    }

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
