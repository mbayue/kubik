"use node";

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
  validateModalByokPair,
  validateVercelByokTriple,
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
    credentials: v.object({
      daytonaApiKey: v.optional(v.string()),
      blaxelApiKey: v.optional(v.string()),
      blaxelWorkspace: v.optional(v.string()),
      instaboxApiKey: v.optional(v.string()),
      boxdApiKey: v.optional(v.string()),
      boxdRegion: v.optional(v.string()),
      luxorApiKey: v.optional(v.string()),
      modalTokenId: v.optional(v.string()),
      modalTokenSecret: v.optional(v.string()),
      modalEnvironment: v.optional(v.string()),
      vercelToken: v.optional(v.string()),
      vercelTeamId: v.optional(v.string()),
      vercelProjectId: v.optional(v.string()),
      spritesToken: v.optional(v.string()),
    }),
  },
  returns: v.id("runs"),
  handler: async (ctx, args): Promise<Id<"runs">> => {
    validateModalByokPair(args.credentials);
    validateVercelByokTriple(args.credentials);
    const credentials: ProviderCredentials = {
      daytonaApiKey: args.credentials.daytonaApiKey?.trim() || undefined,
      blaxelApiKey: args.credentials.blaxelApiKey?.trim() || undefined,
      blaxelWorkspace: args.credentials.blaxelWorkspace?.trim() || undefined,
      instaboxApiKey: args.credentials.instaboxApiKey?.trim() || undefined,
      boxdApiKey: args.credentials.boxdApiKey?.trim() || undefined,
      boxdRegion: args.credentials.boxdRegion?.trim() || undefined,
      luxorApiKey: args.credentials.luxorApiKey?.trim() || undefined,
      modalTokenId: args.credentials.modalTokenId?.trim() || undefined,
      modalTokenSecret: args.credentials.modalTokenSecret?.trim() || undefined,
      modalEnvironment: args.credentials.modalEnvironment?.trim() || undefined,
      vercelToken: args.credentials.vercelToken?.trim() || undefined,
      vercelTeamId: args.credentials.vercelTeamId?.trim() || undefined,
      vercelProjectId: args.credentials.vercelProjectId?.trim() || undefined,
      spritesToken: args.credentials.spritesToken?.trim() || undefined,
      byokOnly: true,
    };

    const byokProviders: ProviderId[] = [];
    if (credentials.daytonaApiKey) {
      byokProviders.push("daytona");
    }
    if (credentials.blaxelApiKey && credentials.blaxelWorkspace) {
      byokProviders.push("blaxel");
    }
    if (credentials.instaboxApiKey) {
      byokProviders.push("instabox");
    }
    if (credentials.boxdApiKey) {
      byokProviders.push("boxd");
    }
    if (credentials.luxorApiKey) {
      byokProviders.push("luxor");
    }
    if (credentials.modalTokenId && credentials.modalTokenSecret) {
      byokProviders.push("modal");
    }
    if (
      credentials.vercelToken &&
      credentials.vercelTeamId &&
      credentials.vercelProjectId
    ) {
      byokProviders.push("vercel");
    }
    if (credentials.spritesToken) {
      byokProviders.push("sprites");
    }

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
