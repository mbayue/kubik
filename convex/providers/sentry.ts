import { env } from "../_generated/server";
import type { ProviderCredentials } from "./adapter";

const REPORT_TIMEOUT_MS = 2_000;

const SENSITIVE_KEY_PATTERN =
  /api[-_]?key|token|secret|password|authorization|cookie|credential|byok|blaxel|daytona|instabox|boxd|luxor|sprites[-_]?(?:key|token)/i;

const TAG_SECRET_KEY_PATTERN =
  /api[-_]?key|token|secret|password|authorization|cookie|credential/i;

export interface ParsedSentryDsn {
  envelopeUrl: string;
  publicKey: string;
}

/** Parse a Sentry DSN into its Envelope API URL and public project key. */
export function parseSentryDsn(dsn: string): ParsedSentryDsn | null {
  const trimmed = dsn.trim();
  if (!trimmed) return null;

  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
      !parsed.username ||
      !parsed.host
    ) {
      return null;
    }

    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length === 0) {
      return null;
    }

    const projectId = segments[segments.length - 1];
    if (!projectId) {
      return null;
    }

    const prefix = segments.slice(0, -1).join("/");
    const envelopePath = prefix
      ? `/${prefix}/api/${projectId}/envelope/`
      : `/api/${projectId}/envelope/`;

    return {
      envelopeUrl: `${parsed.protocol}//${parsed.host}${envelopePath}`,
      publicKey: parsed.username,
    };
  } catch {
    return null;
  }
}

/** BYOK credential values plus shared server secrets, for exact-value redaction. */
export function collectSecrets(credentials?: ProviderCredentials): string[] {
  return [
    credentials?.daytonaApiKey,
    credentials?.blaxelApiKey,
    credentials?.blaxelWorkspace,
    credentials?.instaboxApiKey,
    credentials?.boxdApiKey,
    credentials?.luxorApiKey,
    credentials?.modalTokenId,
    credentials?.modalTokenSecret,
    credentials?.vercelToken,
    credentials?.vercelTeamId,
    credentials?.vercelProjectId,
    credentials?.spritesToken,
    ...collectServerSecrets(),
  ]
    .map((entry) => entry?.trim() ?? "")
    .filter((entry) => entry.length >= 4)
    .sort((a, b) => b.length - a.length);
}

/**
 * Server-side keys and identifiers with no recognisable prefix, redacted by
 * exact value wherever Kubik redacts keys (Sentry, logs, HTTP errors).
 */
export function collectServerSecrets(): string[] {
  return [
    env.NEBIUS_API_KEY,
    env.VERCEL_TOKEN,
    env.VERCEL_TEAM_ID,
    env.VERCEL_PROJECT_ID,
    env.SPRITES_TOKEN,
  ]
    .map((entry) => entry?.trim() ?? "")
    .filter((entry) => entry.length >= 4);
}

/** Redact BYOK credentials, Kubik API keys, and Bearer tokens from text. */
export function redactBackendText(
  value: string,
  credentials?: ProviderCredentials,
): string {
  let scrubbed = value;

  for (const secret of collectSecrets(credentials)) {
    if (scrubbed.includes(secret)) {
      scrubbed = scrubbed.split(secret).join("[REDACTED]");
    }
  }

  scrubbed = scrubbed.replace(
    /Bearer\s+[A-Za-z0-9._~+/=-]{4,}/gi,
    "Bearer [REDACTED]",
  );
  scrubbed = scrubbed.replace(/FlyV1\s+\S+/gi, "FlyV1 [REDACTED]");
  scrubbed = scrubbed.replace(
    /(?<![A-Za-z0-9])(?:(?:kbk|dtn|bl|ibk|bxd)_(?!preview_token\b)[A-Za-z0-9._-]{3,}|(?:lx|tk)_[A-Za-z0-9]{20,}|(?:ak|as)-[A-Za-z0-9]{16,}|(?:vcp|vci|vca|vcr|vck)_[A-Za-z0-9_-]{20,}|fm2_[A-Za-z0-9+\u002f=_-]{20,})/g,
    "[REDACTED]",
  );
  scrubbed = scrubbed.replace(
    /((?:x-[a-z0-9-]*-preview-token|x-kubik-modal-token-id|x-kubik-modal-token-secret)\s*[:=]\s*)([^\s,;"'}]+)/gi,
    "$1[REDACTED]",
  );
  scrubbed = scrubbed.replace(
    /((?:x-kubik-vercel-token|x-kubik-vercel-team-id|x-kubik-vercel-project-id)\s*[:=]\s*)([^\s,;"'}]+)/gi,
    "$1[REDACTED]",
  );
  scrubbed = scrubbed.replace(
    /((?:x-kubik-sprites-key)\s*[:=]\s*)([^\s,;"'}]+)/gi,
    "$1[REDACTED]",
  );
  scrubbed = scrubbed.replace(
    /((?:bl_preview_token|_modal_connect_token|_token)=)([^&#\s"']+)/gi,
    "$1[REDACTED]",
  );
  scrubbed = scrubbed.replace(
    /(\b\d+-)[A-Za-z0-9_-]{8,}(\.(?:daytonaproxy\d+\.net|instabox\.tech)\b)/gi,
    "$1[REDACTED]$2",
  );
  scrubbed = scrubbed.replace(
    /("(?:spritesToken|daytonaApiKey|blaxelApiKey|blaxelWorkspace|instaboxApiKey|boxdApiKey|boxdRegion|luxorApiKey|modalTokenId|modalTokenSecret|modalEnvironment|vercelToken|vercelTeamId|vercelProjectId|ownerSecret|apiKey|authorization|token|secret|bl_preview_token|_modal_connect_token|_token|x-[a-z0-9-]*-preview-token|x-kubik-modal-token-id|x-kubik-modal-token-secret|x-kubik-vercel-token|x-kubik-vercel-team-id|x-kubik-vercel-project-id|x-kubik-sprites-key|x-api-key|api-key|x-auth-token|x-access-token|x-secret-key|x-goog-api-key|private-token|proxy-authorization|set-cookie|cookie)"\s*:\s*")((?:\\.|[^"\\])*)(")/gi,
    "$1[REDACTED]$3",
  );
  scrubbed = scrubbed.replace(
    /((?:api[-_]?key|token|secret|authorization|ownerSecret)=)([^&\s"']+)/gi,
    "$1[REDACTED]",
  );
  scrubbed = scrubbed.replace(
    /((?:^|[\s'"({,;])(?:x-api-key|api[-_]?key|x-auth-token|x-access-token|x-secret-key|x-goog-api-key|private-token|proxy-authorization|authorization)\s*:\s*(?:(?:Bearer|Basic|Token|ApiKey|Digest)\s+)?)([^\s,'"`};)]+)/gi,
    "$1[REDACTED]",
  );
  scrubbed = scrubbed.replace(
    /((?:^|[\s'"({,])(?:set-cookie|cookie)\s*:\s*)([^'"\r\n}]+)/gi,
    "$1[REDACTED]",
  );
  scrubbed = scrubbed.replace(
    /((?:^|\s)(?:-u(?:\s+|=)?|--user(?:\s+|=))['"]?[A-Za-z0-9._][^:\s'"]*:)([^\s'"]+)/g,
    "$1[REDACTED]",
  );
  scrubbed = scrubbed.replace(
    /(https?:\/\/[^/\s:@'"]+:)([^@\s/'"]+)(@)/gi,
    "$1[REDACTED]$3",
  );

  return scrubbed;
}

function scrubValue(
  value: unknown,
  credentials: ProviderCredentials | undefined,
  seen: WeakSet<object>,
): unknown {
  if (typeof value === "string") {
    return redactBackendText(value, credentials);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => scrubValue(item, credentials, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      out[key] = "[REDACTED]";
    } else {
      out[key] = scrubValue(entry, credentials, seen);
    }
  }
  return out;
}

/** Recursively redact sensitive keys and credential strings from metadata records. */
export function redactBackendRecord(
  record: Record<string, unknown>,
  credentials?: ProviderCredentials,
): Record<string, unknown> {
  return scrubValue(record, credentials, new WeakSet<object>()) as Record<
    string,
    unknown
  >;
}

function createEventId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID().replace(/-/g, "");
  }
  const part = () =>
    Math.floor(Math.random() * 0xffffffff)
      .toString(16)
      .padStart(8, "0");
  return `${part()}${part()}${part()}${part()}`;
}

/**
 * Send a scrubbed failure event to Sentry's Envelope API without leaking BYOK
 * credentials or disrupting action execution if reporting fails.
 */
export async function reportBackendError(params: {
  error: unknown;
  message: string;
  level?: "error" | "warning";
  tags: Record<string, string>;
  extra?: Record<string, unknown>;
  credentials?: ProviderCredentials;
  dsn?: string;
  environment?: string;
  fetchImpl?: typeof fetch;
}): Promise<boolean> {
  const rawDsn = (params.dsn ?? env.SENTRY_DSN ?? "").trim();
  const parsedDsn = parseSentryDsn(rawDsn);
  if (!parsedDsn) {
    return false;
  }

  const fetchImpl = params.fetchImpl ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    return false;
  }

  const environment =
    (params.environment ?? env.SENTRY_ENVIRONMENT ?? "production").trim() ||
    "production";
  const eventId = createEventId();
  const timestampSec = Date.now() / 1000;
  const sentAtIso = new Date().toISOString();

  const errorType =
    params.error instanceof Error && params.error.name
      ? redactBackendText(params.error.name, params.credentials)
      : "BackendError";
  const errorValue = redactBackendText(
    params.error instanceof Error ? params.error.message : params.message,
    params.credentials,
  );
  const cleanMessage = redactBackendText(params.message, params.credentials);

  const extraRecord: Record<string, unknown> = params.extra
    ? redactBackendRecord(params.extra, params.credentials)
    : {};
  if (params.error instanceof Error && params.error.stack) {
    extraRecord.stack = redactBackendText(
      params.error.stack,
      params.credentials,
    );
  }

  const scrubbedTags: Record<string, string> = {};
  for (const [key, val] of Object.entries(params.tags)) {
    scrubbedTags[key] = TAG_SECRET_KEY_PATTERN.test(key)
      ? "[REDACTED]"
      : redactBackendText(val, params.credentials);
  }

  const eventPayload = {
    event_id: eventId,
    timestamp: timestampSec,
    platform: "node",
    level: params.level ?? "error",
    environment,
    message: cleanMessage,
    exception: {
      values: [
        {
          type: errorType,
          value: errorValue,
        },
      ],
    },
    tags: scrubbedTags,
    extra: extraRecord,
  };

  const envelopeHeader = JSON.stringify({
    event_id: eventId,
    sent_at: sentAtIso,
    dsn: rawDsn,
  });
  const itemHeader = JSON.stringify({
    type: "event",
    content_type: "application/json",
  });
  const body = `${envelopeHeader}\n${itemHeader}\n${JSON.stringify(eventPayload)}`;

  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, REPORT_TIMEOUT_MS);

  try {
    const response = await fetchImpl(parsedDsn.envelopeUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/x-sentry-envelope",
        "X-Sentry-Auth": `Sentry sentry_version=7, sentry_client=kubik-convex/1.0, sentry_key=${parsedDsn.publicKey}`,
      },
      body,
      signal: controller.signal,
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}
