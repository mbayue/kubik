import { ConvexError, v } from "convex/values";
import { internalMutation, mutation, query } from "./_generated/server";
import { rateLimiter } from "./guardrails";
import {
  OPERATOR_OWNER_ID,
  requireOwnerId,
  resolveOwnerId,
  sha256Hex,
} from "./ownership";
import { apiKeyPublicValidator, apiKeyScopeValidator } from "./validators";

export { sha256Hex };

export type ApiKeyScope = "runs" | "sessions:demo" | "sessions";

export const DEFAULT_PUBLIC_API_KEY_SCOPES: readonly ApiKeyScope[] = [
  "runs",
  "sessions:demo",
];

export const DEFAULT_INTERNAL_API_KEY_SCOPES: readonly ApiKeyScope[] = [
  "runs",
  "sessions",
];

export function resolveApiKeyScopes(
  scopes?: readonly ApiKeyScope[],
): ApiKeyScope[] {
  if (!scopes || scopes.length === 0) {
    return [...DEFAULT_PUBLIC_API_KEY_SCOPES];
  }
  return Array.from(new Set(scopes));
}

function generateRawApiKey(): string {
  const randomBytes = new Uint8Array(24);
  globalThis.crypto.getRandomValues(randomBytes);
  const token = Array.from(randomBytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `kbk_${token}`;
}

export const createApiKey = mutation({
  args: {
    name: v.string(),
    ownerSecret: v.string(),
  },
  returns: v.object({
    apiKeyId: v.id("apiKeys"),
    name: v.string(),
    prefix: v.string(),
    rawKey: v.string(),
    scopes: v.array(apiKeyScopeValidator),
    createdAt: v.number(),
  }),
  handler: async (ctx, args) => {
    const ownerId = await requireOwnerId(ctx, args.ownerSecret);
    const name = args.name.trim();
    if (!name) {
      throw new ConvexError({
        code: "bad_request",
        message: "API key name cannot be empty",
      });
    }

    const recentKeys = await ctx.db
      .query("apiKeys")
      .withIndex("by_ownerId_createdAt", (q) => q.eq("ownerId", ownerId))
      .order("desc")
      .take(50);
    const activeCount = recentKeys.filter(
      (row) => row.revokedAt === null,
    ).length;
    if (activeCount >= 25) {
      throw new ConvexError({
        code: "bad_request",
        message:
          "Active API key limit (25) reached for your workspace. Revoke an unused key first.",
      });
    }

    const [ownerLimit, globalLimit] = await Promise.all([
      rateLimiter.limit(ctx, "createApiKeyPerHour", { key: ownerId }),
      rateLimiter.limit(ctx, "globalCreateApiKeyPerHour", { key: "global" }),
    ]);
    if (!ownerLimit.ok || !globalLimit.ok) {
      throw new ConvexError({
        code: "rate_limited",
        message: "API key creation rate limit reached. Try again later.",
        retryAfterMs:
          Math.max(
            ownerLimit.ok ? 0 : (ownerLimit.retryAfter ?? 3_600_000),
            globalLimit.ok ? 0 : (globalLimit.retryAfter ?? 3_600_000),
          ) || 3_600_000,
      });
    }

    const rawKey = generateRawApiKey();
    const keyHash = await sha256Hex(rawKey);
    const prefix = rawKey.slice(0, 12);
    const scopes = [...DEFAULT_PUBLIC_API_KEY_SCOPES];
    const createdAt = Date.now();

    const apiKeyId = await ctx.db.insert("apiKeys", {
      name: name.slice(0, 80),
      prefix,
      keyHash,
      ownerId,
      scopes,
      createdAt,
      lastUsedAt: null,
      revokedAt: null,
    });

    return {
      apiKeyId,
      name: name.slice(0, 80),
      prefix,
      rawKey,
      scopes,
      createdAt,
    };
  },
});

/**
 * Operator-only key minting via `npx convex run apiKeys:internalCreateApiKey`.
 * Issues `["runs", "sessions"]` by default for 1h+ real-provider Sessions.
 */
export const internalCreateApiKey = internalMutation({
  args: {
    name: v.string(),
    scopes: v.optional(v.array(apiKeyScopeValidator)),
  },
  returns: v.object({
    apiKeyId: v.id("apiKeys"),
    name: v.string(),
    prefix: v.string(),
    rawKey: v.string(),
    scopes: v.array(apiKeyScopeValidator),
    createdAt: v.number(),
  }),
  handler: async (ctx, args) => {
    const name = args.name.trim();
    if (!name) {
      throw new ConvexError({
        code: "bad_request",
        message: "API key name cannot be empty",
      });
    }

    const requestedScopes =
      args.scopes === undefined
        ? [...DEFAULT_INTERNAL_API_KEY_SCOPES]
        : Array.from(new Set(args.scopes));
    if (requestedScopes.length === 0) {
      throw new ConvexError({
        code: "bad_request",
        message: "API key scopes cannot be empty",
      });
    }

    const recentKeys = await ctx.db
      .query("apiKeys")
      .withIndex("by_ownerId_createdAt", (q) =>
        q.eq("ownerId", OPERATOR_OWNER_ID),
      )
      .order("desc")
      .take(50);
    const activeCount = recentKeys.filter(
      (row) => row.revokedAt === null,
    ).length;
    if (activeCount >= 25) {
      throw new ConvexError({
        code: "bad_request",
        message:
          "Active operator API key limit (25) reached. Revoke an unused key first.",
      });
    }

    const rawKey = generateRawApiKey();
    const keyHash = await sha256Hex(rawKey);
    const prefix = rawKey.slice(0, 12);
    const createdAt = Date.now();

    const apiKeyId = await ctx.db.insert("apiKeys", {
      name: name.slice(0, 80),
      prefix,
      keyHash,
      ownerId: OPERATOR_OWNER_ID,
      scopes: requestedScopes,
      createdAt,
      lastUsedAt: null,
      revokedAt: null,
    });

    return {
      apiKeyId,
      name: name.slice(0, 80),
      prefix,
      rawKey,
      scopes: requestedScopes,
      createdAt,
    };
  },
});

export const listApiKeys = query({
  args: {
    ownerSecret: v.optional(v.string()),
  },
  returns: v.array(apiKeyPublicValidator),
  handler: async (ctx, args) => {
    const ownerId = await resolveOwnerId(ctx, args.ownerSecret);
    if (!ownerId || ownerId === OPERATOR_OWNER_ID) {
      return [];
    }

    const rows = await ctx.db
      .query("apiKeys")
      .withIndex("by_ownerId_createdAt", (q) => q.eq("ownerId", ownerId))
      .order("desc")
      .take(50);

    return rows.map((row) => ({
      _id: row._id,
      name: row.name,
      prefix: row.prefix,
      scopes: resolveApiKeyScopes(row.scopes),
      createdAt: row.createdAt,
      lastUsedAt: row.lastUsedAt,
      revokedAt: row.revokedAt,
    }));
  },
});

export const revokeApiKey = mutation({
  args: {
    apiKeyId: v.id("apiKeys"),
    ownerSecret: v.string(),
  },
  returns: v.null(),
  handler: async (ctx, args) => {
    const ownerId = await requireOwnerId(ctx, args.ownerSecret);
    const existing = await ctx.db.get("apiKeys", args.apiKeyId);
    if (!existing) {
      return null;
    }
    if (
      existing.ownerId === OPERATOR_OWNER_ID ||
      existing.ownerId !== ownerId
    ) {
      throw new ConvexError({
        code: "forbidden",
        message: "Only the owner can revoke this API key",
      });
    }
    if (existing.revokedAt !== null) {
      return null;
    }
    await ctx.db.patch("apiKeys", args.apiKeyId, {
      revokedAt: Date.now(),
    });
    return null;
  },
});

export const internalRevokeApiKey = internalMutation({
  args: { apiKeyId: v.id("apiKeys") },
  returns: v.null(),
  handler: async (ctx, args) => {
    const existing = await ctx.db.get("apiKeys", args.apiKeyId);
    if (!existing || existing.revokedAt !== null) {
      return null;
    }
    await ctx.db.patch("apiKeys", args.apiKeyId, {
      revokedAt: Date.now(),
    });
    return null;
  },
});

export const internalVerifyApiKey = internalMutation({
  args: { keyHash: v.string() },
  returns: v.union(
    v.object({
      apiKeyId: v.id("apiKeys"),
      name: v.string(),
      prefix: v.string(),
      ownerId: v.string(),
      scopes: v.array(apiKeyScopeValidator),
    }),
    v.null(),
  ),
  handler: async (ctx, args) => {
    const keyDoc = await ctx.db
      .query("apiKeys")
      .withIndex("by_keyHash", (q) => q.eq("keyHash", args.keyHash))
      .first();

    if (!keyDoc || keyDoc.revokedAt !== null) {
      return null;
    }

    await ctx.db.patch("apiKeys", keyDoc._id, {
      lastUsedAt: Date.now(),
    });

    return {
      apiKeyId: keyDoc._id,
      name: keyDoc.name,
      prefix: keyDoc.prefix,
      ownerId: keyDoc.ownerId ?? OPERATOR_OWNER_ID,
      scopes: resolveApiKeyScopes(keyDoc.scopes),
    };
  },
});
