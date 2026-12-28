const SENSITIVE_FIELD_PATTERN =
  /("(?:spritesToken|daytonaApiKey|blaxelApiKey|blaxelWorkspace|instaboxApiKey|boxdApiKey|boxdRegion|luxorApiKey|modalTokenId|modalTokenSecret|modalEnvironment|vercelToken|vercelTeamId|vercelProjectId|ownerSecret|apiKey|authorization|token|secret|mcpAuthToken|bl_preview_token|_modal_connect_token|_token|x-[a-z0-9-]*-preview-token|x-kubik-modal-token-id|x-kubik-modal-token-secret|x-kubik-vercel-token|x-kubik-vercel-team-id|x-kubik-vercel-project-id|x-kubik-sprites-key)"\s*:\s*")((?:\\.|[^"\\])*)(")/gi;

const SENSITIVE_KEY_PATTERN =
  /^(?:spritesToken|daytonaApiKey|blaxelApiKey|blaxelWorkspace|instaboxApiKey|boxdApiKey|boxdRegion|luxorApiKey|modalTokenId|modalTokenSecret|modalEnvironment|vercelToken|vercelTeamId|vercelProjectId|ownerSecret|apiKey|authorization|token|secret|mcpAuthToken|bl_preview_token|_modal_connect_token|_token|x-[a-z0-9-]*-preview-token|x-kubik-modal-token-id|x-kubik-modal-token-secret|x-kubik-vercel-token|x-kubik-vercel-team-id|x-kubik-vercel-project-id|x-kubik-sprites-key)$/i;

const SENSITIVE_PARAM_PATTERN =
  /((?:api[-_]?key|token|secret|authorization|ownerSecret)=)([^&\s"']+)/gi;

const PREVIEW_TOKEN_HEADER_PATTERN =
  /((?:x-[a-z0-9-]*-preview-token|x-kubik-modal-token-id|x-kubik-modal-token-secret)\s*[:=]\s*)([^\s,;"'}]+)/gi;

const VERCEL_CREDENTIAL_HEADER_PATTERN =
  /((?:x-kubik-vercel-token|x-kubik-vercel-team-id|x-kubik-vercel-project-id)\s*[:=]\s*)([^\s,;"'}]+)/gi;

const SPRITES_CREDENTIAL_HEADER_PATTERN =
  /((?:x-kubik-sprites-key)\s*[:=]\s*)([^\s,;"'}]+)/gi;

const PREVIEW_TOKEN_PARAM_PATTERN =
  /((?:bl_preview_token|_modal_connect_token|_token)=)([^&#\s"']+)/gi;

const PREVIEW_HOST_PATTERN =
  /(\b\d+-)[A-Za-z0-9_-]{8,}(\.(?:daytonaproxy\d+\.net|instabox\.tech)\b)/gi;

const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;

/** Fly.io tokens presented with the `FlyV1` scheme. */
const FLY_TOKEN_PATTERN = /FlyV1\s+\S+/gi;

const KEY_PREFIX_PATTERN =
  /(?<![A-Za-z0-9])(?:(?:kbk|dtn|bl|ibk|bxd)_(?!preview_token\b)[A-Za-z0-9._-]{3,}|(?:lx|tk)_[A-Za-z0-9]{20,}|(?:ak|as)-[A-Za-z0-9]{16,}|(?:vcp|vci|vca|vcr|vck)_[A-Za-z0-9_-]{20,}|fm2_[A-Za-z0-9+\u002f=_-]{20,})/g;

function normalizeSecrets(extraSecrets?: readonly string[]): string[] {
  if (!extraSecrets || extraSecrets.length === 0) {
    return [];
  }
  const unique = new Set<string>();
  for (const raw of extraSecrets) {
    const trimmed = raw.trim();
    if (trimmed.length >= 4) {
      unique.add(trimmed);
    }
  }
  return [...unique].sort((a, b) => b.length - a.length);
}

/** Redact API keys, Bearer tokens, BYOK secrets, and runtime secret values from text. */
export function redactSensitiveText(
  value: string,
  extraSecrets?: readonly string[],
): string {
  let scrubbed = value;

  for (const secret of normalizeSecrets(extraSecrets)) {
    if (scrubbed.includes(secret)) {
      scrubbed = scrubbed.split(secret).join("[REDACTED]");
    }
  }

  scrubbed = scrubbed.replace(BEARER_PATTERN, "Bearer [REDACTED]");
  scrubbed = scrubbed.replace(FLY_TOKEN_PATTERN, "FlyV1 [REDACTED]");
  scrubbed = scrubbed.replace(KEY_PREFIX_PATTERN, "[REDACTED]");
  scrubbed = scrubbed.replace(PREVIEW_TOKEN_HEADER_PATTERN, "$1[REDACTED]");
  scrubbed = scrubbed.replace(VERCEL_CREDENTIAL_HEADER_PATTERN, "$1[REDACTED]");
  scrubbed = scrubbed.replace(
    SPRITES_CREDENTIAL_HEADER_PATTERN,
    "$1[REDACTED]",
  );
  scrubbed = scrubbed.replace(PREVIEW_TOKEN_PARAM_PATTERN, "$1[REDACTED]");
  scrubbed = scrubbed.replace(PREVIEW_HOST_PATTERN, "$1[REDACTED]$2");
  scrubbed = scrubbed.replace(SENSITIVE_FIELD_PATTERN, "$1[REDACTED]$3");
  scrubbed = scrubbed.replace(SENSITIVE_PARAM_PATTERN, "$1[REDACTED]");

  return scrubbed;
}

/** Recursively clone a value and redact secrets inside all strings and nested objects/arrays. */
export function redactDeep<T>(value: T, extraSecrets?: readonly string[]): T {
  if (typeof value === "string") {
    return redactSensitiveText(value, extraSecrets) as unknown as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactDeep(item, extraSecrets)) as unknown as T;
  }
  if (value !== null && typeof value === "object") {
    const proto = Object.getPrototypeOf(value) as object | null;
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(value)) {
        if (
          SENSITIVE_KEY_PATTERN.test(k) &&
          v !== null &&
          v !== undefined &&
          v !== ""
        ) {
          out[k] = "[REDACTED]";
        } else {
          out[k] = redactDeep(v, extraSecrets);
        }
      }
      return out as T;
    }
  }
  return value;
}

/** Write a redacted diagnostic line to stderr (never stdout, which carries stdio JSON-RPC). */
export function logStderr(
  message: string,
  extraSecrets?: readonly string[],
): void {
  console.error(redactSensitiveText(message, extraSecrets));
}
