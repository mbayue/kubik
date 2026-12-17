import { useState } from "react";

const OWNER_SECRET_STORAGE_KEY = "kubik_owner_secret";
let inMemoryOwnerSecret: string | null = null;

function generateOwnerSecret(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join(
    "",
  );
}

/**
 * Return the current browser workspace's persistent anonymous owner secret.
 * Convex hashes this value with SHA-256 into `anon:<hash>` so only this
 * browser (and API keys minted by it) can manage its owned resources.
 */
export function getOrCreateOwnerSecret(): string {
  try {
    const existing = window.localStorage.getItem(OWNER_SECRET_STORAGE_KEY);
    if (existing && existing.trim().length >= 16) {
      inMemoryOwnerSecret = existing.trim();
      return inMemoryOwnerSecret;
    }
  } catch {
    // Ignore storage access errors in private browsing or restricted contexts.
  }

  if (inMemoryOwnerSecret && inMemoryOwnerSecret.length >= 16) {
    return inMemoryOwnerSecret;
  }

  const created = generateOwnerSecret();
  inMemoryOwnerSecret = created;

  try {
    window.localStorage.setItem(OWNER_SECRET_STORAGE_KEY, created);
  } catch {
    // Keep the generated secret in memory for this page session.
  }

  return created;
}

/** React hook providing a stable owner secret for the lifetime of the view. */
export function useOwnerSecret(): string {
  const [ownerSecret] = useState<string>(() => getOrCreateOwnerSecret());
  return ownerSecret;
}
