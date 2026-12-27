const SESSION_BYOK_STORAGE_KEY = "kubik.byok.v1";

export type ByokProviderId =
  | "daytona"
  | "blaxel"
  | "instabox"
  | "boxd"
  | "luxor"
  | "modal"
  | "vercel"
  | "sprites";

export interface SessionByokCredentials {
  daytonaApiKey?: string;
  blaxelApiKey?: string;
  blaxelWorkspace?: string;
  instaboxApiKey?: string;
  boxdApiKey?: string;
  boxdRegion?: string;
  luxorApiKey?: string;
  modalTokenId?: string;
  modalTokenSecret?: string;
  modalEnvironment?: string;
  vercelToken?: string;
  vercelTeamId?: string;
  vercelProjectId?: string;
  spritesToken?: string;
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
  const luxorApiKey = creds.luxorApiKey?.trim();
  const modalTokenId = creds.modalTokenId?.trim();
  const modalTokenSecret = creds.modalTokenSecret?.trim();
  const vercelToken = creds.vercelToken?.trim();
  const vercelTeamId = creds.vercelTeamId?.trim();
  const vercelProjectId = creds.vercelProjectId?.trim();
  const spritesToken = creds.spritesToken?.trim();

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
  if (luxorApiKey) {
    normalized.luxorApiKey = luxorApiKey;
  }
  if (modalTokenId && modalTokenSecret) {
    normalized.modalTokenId = modalTokenId;
    normalized.modalTokenSecret = modalTokenSecret;
    const modalEnvironment = creds.modalEnvironment?.trim();
    if (modalEnvironment) normalized.modalEnvironment = modalEnvironment;
  }
  // The Vercel SDK fills a partial set from the environment, so the triple is
  // kept whole or dropped entirely.
  if (vercelToken && vercelTeamId && vercelProjectId) {
    normalized.vercelToken = vercelToken;
    normalized.vercelTeamId = vercelTeamId;
    normalized.vercelProjectId = vercelProjectId;
  }
  if (spritesToken) {
    normalized.spritesToken = spritesToken;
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
    creds.boxdRegion ||
    creds.luxorApiKey ||
    (creds.modalTokenId && creds.modalTokenSecret) ||
    (creds.vercelToken && creds.vercelTeamId && creds.vercelProjectId) ||
    creds.spritesToken,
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
      luxorApiKey:
        typeof record.luxorApiKey === "string" ? record.luxorApiKey : undefined,
      modalTokenId:
        typeof record.modalTokenId === "string"
          ? record.modalTokenId
          : undefined,
      modalTokenSecret:
        typeof record.modalTokenSecret === "string"
          ? record.modalTokenSecret
          : undefined,
      modalEnvironment:
        typeof record.modalEnvironment === "string"
          ? record.modalEnvironment
          : undefined,
      vercelToken:
        typeof record.vercelToken === "string" ? record.vercelToken : undefined,
      vercelTeamId:
        typeof record.vercelTeamId === "string"
          ? record.vercelTeamId
          : undefined,
      vercelProjectId:
        typeof record.vercelProjectId === "string"
          ? record.vercelProjectId
          : undefined,
      spritesToken:
        typeof record.spritesToken === "string"
          ? record.spritesToken
          : undefined,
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

/** Every BYOK field. A field added to SessionByokCredentials fails typecheck until it is listed here. */
const BYOK_FIELD_SET: Record<keyof SessionByokCredentials, true> = {
  daytonaApiKey: true,
  blaxelApiKey: true,
  blaxelWorkspace: true,
  instaboxApiKey: true,
  boxdApiKey: true,
  boxdRegion: true,
  luxorApiKey: true,
  modalTokenId: true,
  modalTokenSecret: true,
  modalEnvironment: true,
  vercelToken: true,
  vercelTeamId: true,
  vercelProjectId: true,
  spritesToken: true,
};

export const BYOK_FIELDS = Object.keys(BYOK_FIELD_SET) as ReadonlyArray<
  keyof SessionByokCredentials
>;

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
  if (creds.luxorApiKey?.trim()) {
    active.push("luxor");
  }
  if (creds.modalTokenId?.trim() && creds.modalTokenSecret?.trim()) {
    active.push("modal");
  }
  if (
    creds.vercelToken?.trim() &&
    creds.vercelTeamId?.trim() &&
    creds.vercelProjectId?.trim()
  ) {
    active.push("vercel");
  }
  if (creds.spritesToken?.trim()) {
    active.push("sprites");
  }
  return active;
}
