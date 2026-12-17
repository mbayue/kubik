const SESSION_BYOK_STORAGE_KEY = "kubik.byok.v1";

export type ByokProviderId = "daytona" | "blaxel" | "instabox" | "boxd";

export interface SessionByokCredentials {
  daytonaApiKey?: string;
  blaxelApiKey?: string;
  blaxelWorkspace?: string;
  instaboxApiKey?: string;
  boxdApiKey?: string;
  boxdRegion?: string;
}

function normalizeCredentials(
  creds: SessionByokCredentials,
): SessionByokCredentials {
  const daytonaApiKey = creds.daytonaApiKey?.trim();
  const blaxelApiKey = creds.blaxelApiKey?.trim();
  const blaxelWorkspace = creds.blaxelWorkspace?.trim();
  const instaboxApiKey = creds.instaboxApiKey?.trim();
  const boxdApiKey = creds.boxdApiKey?.trim();
  const boxdRegion = creds.boxdRegion?.trim();

  const normalized: SessionByokCredentials = {};
  if (daytonaApiKey) {
    normalized.daytonaApiKey = daytonaApiKey;
  }
  if (blaxelApiKey) {
    normalized.blaxelApiKey = blaxelApiKey;
  }
  if (blaxelWorkspace) {
    normalized.blaxelWorkspace = blaxelWorkspace;
  }
  if (instaboxApiKey) {
    normalized.instaboxApiKey = instaboxApiKey;
  }
  if (boxdApiKey) {
    normalized.boxdApiKey = boxdApiKey;
  }
  if (boxdRegion) {
    normalized.boxdRegion = boxdRegion;
  }
  return normalized;
}

function hasAnyCredential(creds: SessionByokCredentials): boolean {
  return Boolean(
    creds.daytonaApiKey ||
      creds.blaxelApiKey ||
      creds.blaxelWorkspace ||
      creds.instaboxApiKey ||
      creds.boxdApiKey ||
      creds.boxdRegion,
  );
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
    const record = parsed as Record<string, unknown>;
    return normalizeCredentials({
      daytonaApiKey:
        typeof record.daytonaApiKey === "string"
          ? record.daytonaApiKey
          : undefined,
      blaxelApiKey:
        typeof record.blaxelApiKey === "string"
          ? record.blaxelApiKey
          : undefined,
      blaxelWorkspace:
        typeof record.blaxelWorkspace === "string"
          ? record.blaxelWorkspace
          : undefined,
      instaboxApiKey:
        typeof record.instaboxApiKey === "string"
          ? record.instaboxApiKey
          : undefined,
      boxdApiKey:
        typeof record.boxdApiKey === "string" ? record.boxdApiKey : undefined,
      boxdRegion:
        typeof record.boxdRegion === "string" ? record.boxdRegion : undefined,
    });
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

export function getActiveByokProviders(
  creds: SessionByokCredentials,
): ByokProviderId[] {
  const active: ByokProviderId[] = [];
  if (creds.daytonaApiKey?.trim()) {
    active.push("daytona");
  }
  if (creds.blaxelApiKey?.trim() && creds.blaxelWorkspace?.trim()) {
    active.push("blaxel");
  }
  if (creds.instaboxApiKey?.trim()) {
    active.push("instabox");
  }
  if (creds.boxdApiKey?.trim()) {
    active.push("boxd");
  }
  return active;
}
