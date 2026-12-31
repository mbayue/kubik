import {
  BYOK_CREDENTIAL_KEYS,
  getConfiguredByokProviders,
  normalizeByokCredentials,
  PROVIDER_BYOK_SPECS,
  type ByokCredentials,
  type ByokProviderId,
} from "@kubik-dev/sdk/byok";

const SESSION_BYOK_STORAGE_KEY = "kubik.byok.v1";

export type { ByokProviderId };
export type SessionByokCredentials = ByokCredentials;

function normalizeCredentials(
  creds: Readonly<Record<string, unknown>> | SessionByokCredentials,
): SessionByokCredentials {
  const normalized = normalizeByokCredentials(creds);
  const configured = getConfiguredByokProviders(normalized);
  // A set HTTP would reject as partial is kept whole or dropped entirely.
  for (const spec of PROVIDER_BYOK_SPECS) {
    if (spec.rejectPartial && !configured.includes(spec.providerId)) {
      for (const field of spec.fields) delete normalized[field.key];
    }
  }
  return normalized;
}

function hasAnyCredential(creds: SessionByokCredentials): boolean {
  return Object.keys(creds).length > 0;
}

export function readSessionByok(): SessionByokCredentials {
  if (typeof window === "undefined") {
    return {};
  }

  try {
    const raw = window.sessionStorage.getItem(SESSION_BYOK_STORAGE_KEY);
    if (!raw) {
      return {};
    }
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      return {};
    }
    return normalizeCredentials(parsed);
  } catch {
    return {};
  }
}

export function writeSessionByok(
  creds: SessionByokCredentials,
): SessionByokCredentials {
  const normalized = normalizeCredentials(creds);
  if (typeof window === "undefined") {
    return normalized;
  }

  try {
    if (!hasAnyCredential(normalized)) {
      window.sessionStorage.removeItem(SESSION_BYOK_STORAGE_KEY);
    } else {
      window.sessionStorage.setItem(
        SESSION_BYOK_STORAGE_KEY,
        JSON.stringify(normalized),
      );
    }
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }

  return normalized;
}

export function clearSessionByok(): SessionByokCredentials {
  if (typeof window === "undefined") {
    return {};
  }

  try {
    window.sessionStorage.removeItem(SESSION_BYOK_STORAGE_KEY);
  } catch {
    // Ignore storage quota or private-mode restrictions.
  }

  return {};
}

export const BYOK_FIELDS = BYOK_CREDENTIAL_KEYS;

/**
 * True when the drawer's typed keys differ from the saved ones, ignoring
 * surrounding whitespace (saving trims it anyway).
 */
export function isByokDraftDirty(
  draft: SessionByokCredentials,
  saved: SessionByokCredentials,
): boolean {
  return BYOK_FIELDS.some(
    (field) => (draft[field] ?? "").trim() !== (saved[field] ?? "").trim(),
  );
}

/** Missing required fields in credential groups started in the drawer. */
export function getMissingByokDraftFields(draft: SessionByokCredentials) {
  const missing: Partial<
    Record<ByokProviderId, (keyof SessionByokCredentials)[]>
  > = {};
  for (const spec of PROVIDER_BYOK_SPECS) {
    const required = spec.fields.filter((field) => field.required);
    if (
      required.length < 2 ||
      !spec.fields.some((field) => draft[field.key]?.trim())
    ) {
      continue;
    }
    const missingFields = required.filter((field) => !draft[field.key]?.trim());
    if (missingFields.length > 0) {
      missing[spec.providerId] = missingFields.map((field) => field.key);
    }
  }
  return missing;
}

export function getActiveByokProviders(
  creds: SessionByokCredentials,
): ByokProviderId[] {
  return getConfiguredByokProviders(creds);
}
