import type { Breadcrumb, ErrorEvent } from "@sentry/react";
import { readSessionByok } from "@/lib/byok";

type SentryRuntimeModule = typeof import("@/lib/sentryRuntime");
let sentryModulePromise: Promise<SentryRuntimeModule | null> | null = null;

export const SENSITIVE_KEY_PATTERN =
  /api[-_]?key|token|secret|password|authorization|cookie|credential|byok|blaxel|daytona|instabox|boxd|luxor|sprites[-_]?(?:key|token)/i;

const HEADER_REDACT_PATTERN =
  /^(?:authorization|proxy-authorization|cookie|set-cookie|x-api-key|x-auth-token|x-access-token|x-secret-key|x-goog-api-key|private-token|x-daytona-.*|x-blaxel-.*|x-instabox-.*|x-boxd-.*|x-luxor-.*|x-modal-.*|x-kubik-.*)$/i;

function getActiveSessionSecrets(): string[] {
  const creds = readSessionByok();
  const secrets = [
    creds.daytonaApiKey,
    creds.blaxelApiKey,
    creds.blaxelWorkspace,
    creds.instaboxApiKey,
    creds.boxdApiKey,
    creds.luxorApiKey,
    creds.modalTokenId,
    creds.modalTokenSecret,
    creds.vercelToken,
    creds.vercelTeamId,
    creds.vercelProjectId,
    creds.spritesToken,
  ];
  try {
    const ownerSecret =
      typeof window !== "undefined"
        ? window.localStorage?.getItem("kubik_owner_secret")
        : null;
    if (ownerSecret) {
      secrets.push(ownerSecret);
    }
  } catch {
    // Storage access can throw in restricted contexts.
  }
  return secrets.filter((value): value is string =>
    Boolean(value && value.trim()),
  );
}

/** Scrub bearer tokens, provider keys, and dynamic BYOK secrets from free text. */
export function scrubSentryString(
  value: string,
  extraSecrets: ReadonlyArray<string> = [],
): string {
  let scrubbed = value;

  const sortedSecrets = [...extraSecrets]
    .map((secret) => secret.trim())
    .filter((secret) => secret.length >= 4)
    .sort((a, b) => b.length - a.length);

  for (const secret of sortedSecrets) {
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

/** Recursively scrub sensitive keys and strings inside structured Sentry payloads. */
export function scrubSentryValue(
  value: unknown,
  extraSecrets: ReadonlyArray<string> = [],
  seen: WeakSet<object> = new WeakSet<object>(),
): unknown {
  if (typeof value === "string") {
    return scrubSentryString(value, extraSecrets);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => scrubSentryValue(item, extraSecrets, seen));
  }

  const output: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    if (SENSITIVE_KEY_PATTERN.test(key)) {
      output[key] = "[REDACTED]";
    } else {
      output[key] = scrubSentryValue(entry, extraSecrets, seen);
    }
  }
  return output;
}

function scrubHeaders(
  headers: Record<string, string> | undefined,
  extraSecrets: ReadonlyArray<string>,
): Record<string, string> | undefined {
  if (!headers) return headers;
  const cleaned: Record<string, string> = {};
  for (const [key, val] of Object.entries(headers)) {
    if (HEADER_REDACT_PATTERN.test(key) || SENSITIVE_KEY_PATTERN.test(key)) {
      cleaned[key] = "[REDACTED]";
    } else {
      cleaned[key] = scrubSentryString(val, extraSecrets);
    }
  }
  return cleaned;
}

/** Scrub sensitive credentials from a Sentry Breadcrumb before storage or transmit. */
export function scrubSentryBreadcrumb<T extends Breadcrumb>(
  breadcrumb: T,
  extraSecrets: ReadonlyArray<string> = [],
): T {
  return {
    ...breadcrumb,
    message:
      typeof breadcrumb.message === "string"
        ? scrubSentryString(breadcrumb.message, extraSecrets)
        : breadcrumb.message,
    data: breadcrumb.data
      ? (scrubSentryValue(breadcrumb.data, extraSecrets) as Record<
          string,
          unknown
        >)
      : breadcrumb.data,
  };
}

/** Scrub sensitive BYOK, API key, and auth credentials from a Sentry event. */
export function scrubSentryEvent<T extends ErrorEvent>(
  event: T,
  extraSecrets: ReadonlyArray<string> = [],
): T {
  const scrubbed: ErrorEvent = {
    ...event,
  };

  if (typeof event.message === "string") {
    scrubbed.message = scrubSentryString(event.message, extraSecrets);
  }

  if (event.exception?.values) {
    scrubbed.exception = {
      ...event.exception,
      values: event.exception.values.map((item) => ({
        ...item,
        value:
          typeof item.value === "string"
            ? scrubSentryString(item.value, extraSecrets)
            : item.value,
        stacktrace: item.stacktrace?.frames
          ? {
              ...item.stacktrace,
              frames: item.stacktrace.frames.map((frame) => ({
                ...frame,
                vars: frame.vars
                  ? (scrubSentryValue(frame.vars, extraSecrets) as Record<
                      string,
                      unknown
                    >)
                  : frame.vars,
              })),
            }
          : item.stacktrace,
      })),
    };
  }

  if (event.request) {
    scrubbed.request = {
      ...event.request,
      url:
        typeof event.request.url === "string"
          ? scrubSentryString(event.request.url, extraSecrets)
          : event.request.url,
      headers: scrubHeaders(event.request.headers, extraSecrets),
      cookies: event.request.cookies
        ? (scrubSentryValue(event.request.cookies, extraSecrets) as Record<
            string,
            string
          >)
        : event.request.cookies,
      query_string:
        typeof event.request.query_string === "string"
          ? scrubSentryString(event.request.query_string, extraSecrets)
          : (scrubSentryValue(
              event.request.query_string,
              extraSecrets,
            ) as typeof event.request.query_string),
      data: scrubSentryValue(event.request.data, extraSecrets),
    };
  }

  if (event.breadcrumbs) {
    scrubbed.breadcrumbs = event.breadcrumbs.map((crumb) =>
      scrubSentryBreadcrumb(crumb, extraSecrets),
    );
  }

  if (event.tags) {
    scrubbed.tags = scrubSentryValue(
      event.tags,
      extraSecrets,
    ) as typeof event.tags;
  }

  if (event.extra) {
    scrubbed.extra = scrubSentryValue(
      event.extra,
      extraSecrets,
    ) as typeof event.extra;
  }

  if (event.contexts) {
    scrubbed.contexts = scrubSentryValue(
      event.contexts,
      extraSecrets,
    ) as typeof event.contexts;
  }

  if (event.user) {
    scrubbed.user = scrubSentryValue(
      event.user,
      extraSecrets,
    ) as typeof event.user;
  }

  return scrubbed as T;
}

/** Check whether frontend Sentry error tracking is configured in this build. */
export function isFrontendSentryEnabled(): boolean {
  return Boolean(import.meta.env.VITE_SENTRY_DSN?.trim());
}

async function loadFrontendSentry(): Promise<SentryRuntimeModule | null> {
  const dsn = import.meta.env.VITE_SENTRY_DSN?.trim();
  if (!dsn) {
    return null;
  }

  if (!sentryModulePromise) {
    const environment =
      import.meta.env.VITE_SENTRY_ENVIRONMENT?.trim() || import.meta.env.MODE;

    sentryModulePromise = import("@/lib/sentryRuntime")
      .then((runtime) => {
        runtime.initSentryClient({
          dsn,
          environment,
          beforeSend(event) {
            return scrubSentryEvent(event, getActiveSessionSecrets());
          },
          beforeBreadcrumb(breadcrumb) {
            return scrubSentryBreadcrumb(breadcrumb, getActiveSessionSecrets());
          },
        });
        return runtime;
      })
      .catch(() => {
        sentryModulePromise = null;
        return null;
      });
  }

  return sentryModulePromise;
}

/** Initialize frontend Sentry error tracking lazily if VITE_SENTRY_DSN is configured. */
export async function initFrontendSentry(): Promise<boolean> {
  const mod = await loadFrontendSentry();
  return mod !== null;
}

/** Forward an unexpected UI exception to Sentry lazily once configured. */
export function captureFrontendException(
  error: unknown,
  extra?: Record<string, unknown>,
): void {
  if (!isFrontendSentryEnabled()) {
    return;
  }

  void loadFrontendSentry()
    .then((runtime) => {
      runtime?.captureSentryClientException(error, extra);
    })
    .catch(() => {});
}
