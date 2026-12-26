import { ConvexError } from "convex/values";
import type { Doc } from "./_generated/dataModel";

export type ResourceVisibility = "public" | "private";

export const OPERATOR_OWNER_ID = "operator";
export const DEFAULT_WORKSPACE_KEY = "default";

const MIN_OWNER_SECRET_LEN = 16;
const MAX_OWNER_SECRET_LEN = 256;

type AuthLikeCtx = {
  auth?: {
    getUserIdentity: () => Promise<{
      subject?: string;
      tokenIdentifier?: string;
    } | null>;
  };
};

export type PublicRunDoc = Omit<Doc<"runs">, "ownerId" | "apiKeyId"> & {
  visibility: ResourceVisibility;
  isOwner: boolean;
};

export type PublicRaceDoc = Omit<Doc<"races">, "ownerId" | "apiKeyId"> & {
  visibility: ResourceVisibility;
  isOwner: boolean;
};

export type PublicSessionDoc = Omit<
  Doc<"sessions">,
  "ownerId" | "apiKeyId" | "envHash"
> & {
  visibility: ResourceVisibility;
  isOwner: boolean;
};

/**
 * Session Command view for public queries. `envHash` is strictly internal
 * (ADR-0012): only `envNames` and `secretNames` are ever exposed.
 */
export type PublicSessionCommandDoc = Omit<Doc<"sessionCommands">, "envHash">;

/** Compute lowercase SHA-256 hex digest using Web Crypto (safe in V8 + Node). */
export async function sha256Hex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
}

/**
 * Resolve the caller's canonical owner identity.
 * Authenticated Convex user identity always takes precedence so user accounts
 * drop in cleanly later; otherwise falls back to a hashed anonymous browser secret.
 */
export async function resolveOwnerId(
  ctx: AuthLikeCtx,
  ownerSecret?: string | null,
): Promise<string | null> {
  if (ctx.auth) {
    const identity = await ctx.auth.getUserIdentity();
    if (identity) {
      const accountKey = identity.tokenIdentifier || identity.subject;
      if (accountKey) {
        return `user:${accountKey}`;
      }
    }
  }

  if (typeof ownerSecret === "string") {
    const trimmed = ownerSecret.trim();
    if (
      trimmed.length >= MIN_OWNER_SECRET_LEN &&
      trimmed.length <= MAX_OWNER_SECRET_LEN
    ) {
      const digest = await sha256Hex(trimmed);
      return `anon:${digest}`;
    }
  }

  return null;
}

/** Require a valid caller owner identity, throwing a structured ConvexError otherwise. */
export async function requireOwnerId(
  ctx: AuthLikeCtx,
  ownerSecret?: string | null,
): Promise<string> {
  const ownerId = await resolveOwnerId(ctx, ownerSecret);
  if (!ownerId) {
    throw new ConvexError({
      code: "bad_request",
      message: "Missing or invalid workspace owner token",
    });
  }
  return ownerId;
}

export function resolveWorkspaceKey(ownerId: string | null): string {
  return ownerId ?? DEFAULT_WORKSPACE_KEY;
}

export function effectiveVisibility(doc: {
  visibility?: ResourceVisibility;
  source?: "ui" | "sdk";
  isByok?: boolean;
}): ResourceVisibility {
  if (doc.visibility === "public" || doc.visibility === "private") {
    return doc.visibility;
  }
  return doc.source === "sdk" || doc.isByok === true ? "private" : "public";
}

export function canViewResource(
  doc: {
    ownerId?: string;
    visibility?: ResourceVisibility;
    source?: "ui" | "sdk";
    isByok?: boolean;
  },
  viewerOwnerId: string | null,
): boolean {
  if (viewerOwnerId !== null && doc.ownerId === viewerOwnerId) {
    return true;
  }
  return effectiveVisibility(doc) === "public";
}

export function canControlResource(
  doc: { ownerId?: string },
  callerOwnerId: string | null,
): boolean {
  if (!doc.ownerId || doc.ownerId === OPERATOR_OWNER_ID) {
    return false;
  }
  return callerOwnerId !== null && doc.ownerId === callerOwnerId;
}

export function mergeVisibleByCreatedAt<
  T extends { _id: unknown; createdAt: number },
>(publicDocs: T[], ownedDocs: T[], limit: number): T[] {
  const merged = new Map<string, T>();
  for (const doc of publicDocs) {
    merged.set(String(doc._id), doc);
  }
  for (const doc of ownedDocs) {
    merged.set(String(doc._id), doc);
  }
  return Array.from(merged.values())
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, limit);
}

export function toPublicRun(
  doc: Doc<"runs">,
  viewerOwnerId: string | null,
): PublicRunDoc {
  const { ownerId: _ownerId, apiKeyId: _apiKeyId, ...rest } = doc;
  return {
    ...rest,
    visibility: effectiveVisibility(doc),
    isOwner: canControlResource(doc, viewerOwnerId),
  };
}

export function toPublicRace(
  doc: Doc<"races">,
  viewerOwnerId: string | null,
): PublicRaceDoc {
  const { ownerId: _ownerId, apiKeyId: _apiKeyId, ...rest } = doc;
  return {
    ...rest,
    visibility: effectiveVisibility(doc),
    isOwner: canControlResource(doc, viewerOwnerId),
  };
}

export function toPublicSession(
  doc: Doc<"sessions">,
  viewerOwnerId: string | null,
): PublicSessionDoc {
  const {
    ownerId: _ownerId,
    apiKeyId: _apiKeyId,
    envHash: _envHash,
    ...rest
  } = doc;
  return {
    ...rest,
    visibility: effectiveVisibility(doc),
    isOwner: canControlResource(doc, viewerOwnerId),
  };
}

/** Strips the internal `envHash` from a Session Command for public queries. */
export function toPublicSessionCommand(
  doc: Doc<"sessionCommands">,
): PublicSessionCommandDoc {
  const { envHash: _envHash, ...rest } = doc;
  return rest;
}
