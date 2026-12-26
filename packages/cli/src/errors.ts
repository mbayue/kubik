import { isAbortError, KubikError, ProviderAdapterError } from "@kubik-dev/sdk";
import { redactDeep, redactSensitiveText } from "./redact.js";

/** Closed set of error codes emitted by the Kubik CLI. */
export const CLI_ERROR_CODES = [
  "bad_request",
  "unauthenticated",
  "forbidden",
  "not_found",
  "conflict",
  "payload_too_large",
  "rate_limited",
  "capabilities_unsupported",
  "size_unsupported",
  "image_unsupported",
  "preview_unsupported",
  "no_eligible_provider",
  "provider_setup_error",
  "all_providers_failed",
  "timeout",
  "aborted",
  "no_credentials",
  "untrusted_host",
  "unsupported_in_standalone",
  "network",
  "server_error",
] as const;

export type CliErrorCode = (typeof CLI_ERROR_CODES)[number];

const CLI_ERROR_CODE_SET = new Set<string>(CLI_ERROR_CODES);

export interface CliErrorOptions {
  httpStatus?: number | null;
  retryable?: boolean;
  hint?: string;
  details?: Record<string, unknown>;
  cause?: unknown;
}

/** Closed JSON error envelope written to stderr in `--json` mode. */
export interface CliErrorEnvelope {
  ok: false;
  error: {
    code: CliErrorCode;
    message: string;
    httpStatus: number | null;
    retryable: boolean;
    hint: string;
    details?: Record<string, unknown>;
  };
}

/** Error type carrying a closed CLI error code, retry metadata, and an actionable hint. */
export class CliError extends Error {
  readonly code: CliErrorCode;
  readonly httpStatus: number | null;
  readonly retryable: boolean;
  readonly hint: string;
  readonly details?: Record<string, unknown>;

  constructor(
    code: CliErrorCode,
    message: string,
    options: CliErrorOptions = {},
  ) {
    super(
      message,
      options.cause !== undefined ? { cause: options.cause } : undefined,
    );
    this.name = "CliError";
    this.code = code;
    this.httpStatus = options.httpStatus ?? null;
    this.retryable = options.retryable ?? defaultRetryableForCode(code);
    this.hint = options.hint ?? defaultHintForCode(code);
    if (options.details !== undefined) {
      this.details = options.details;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export function isCliErrorCode(code: string): code is CliErrorCode {
  return CLI_ERROR_CODE_SET.has(code);
}

function defaultRetryableForCode(code: CliErrorCode): boolean {
  return (
    code === "rate_limited" ||
    code === "timeout" ||
    code === "network" ||
    code === "server_error" ||
    code === "all_providers_failed"
  );
}

function defaultHintForCode(code: CliErrorCode): string {
  switch (code) {
    case "bad_request":
      return "Check the command arguments and run `kubik --help` for usage.";
    case "unauthenticated":
      return "Verify KUBIK_API_KEY and KUBIK_BASE_URL (or KUBIK_HTTP_URL).";
    case "forbidden":
      return "Check API key scopes, resource ownership, or explicit Remote BYOK credentials (KUBIK_BYOK_* or KUBIK_REMOTE_BYOK=true).";
    case "not_found":
      return "Verify the resource ID with `kubik run get`, `kubik race get`, or `kubik session list`.";
    case "conflict":
      return "Inspect current state with `kubik session get` or `kubik run get` before retrying.";
    case "payload_too_large":
      return "Reduce payload size or split file writes into smaller chunks.";
    case "rate_limited":
      return "Wait for the rate limit window to reset before retrying.";
    case "capabilities_unsupported":
      return "Relax --require or run `kubik plan` / `kubik providers` to inspect Provider capabilities.";
    case "size_unsupported":
      return "Choose a supported Sandbox Size or run `kubik providers` to inspect size tables.";
    case "image_unsupported":
      return "Only oci Providers support a Custom Image; run `kubik providers` to check image kinds.";
    case "preview_unsupported":
      return "This Provider does not support Preview URLs; run commands inside the Session instead.";
    case "no_eligible_provider":
      return "Run `kubik providers` or `kubik plan` to check Provider health, Cooldowns, and routing constraints.";
    case "provider_setup_error":
      return "Verify Provider credentials and configuration with `kubik providers` (setup errors do not fail over).";
    case "all_providers_failed":
      return "Run `kubik providers` to inspect Provider health and Cooldowns, then retry.";
    case "timeout":
      return "Increase timeout limits or use --no-wait / detached session commands.";
    case "aborted":
      return "Operation was cancelled; retry when ready.";
    case "no_credentials":
      return "Set KUBIK_API_KEY for Remote mode, or set Provider API keys (for example DAYTONA_API_KEY) for Standalone mode.";
    case "untrusted_host":
      return "Use an https:// KUBIK_BASE_URL without credentials, query, or fragment (http:// is allowed only on loopback).";
    case "unsupported_in_standalone":
      return "This command requires Remote mode; set KUBIK_API_KEY (and optionally KUBIK_BASE_URL) instead of Standalone Provider keys.";
    case "network":
      return "Check network connectivity and verify KUBIK_BASE_URL is reachable, then retry.";
    case "server_error":
      return "Retry shortly or run `kubik providers` to check upstream Provider status.";
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasNodeErrorCode(error: unknown, codes: readonly string[]): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && codes.includes(code)) {
    return true;
  }
  const cause = (error as { cause?: unknown }).cause;
  return cause !== undefined && hasNodeErrorCode(cause, codes);
}

function isNetworkError(error: unknown): boolean {
  if (
    hasNodeErrorCode(error, [
      "ECONNREFUSED",
      "ECONNRESET",
      "ENOTFOUND",
      "EAI_AGAIN",
      "ETIMEDOUT",
      "EPIPE",
      "UND_ERR_CONNECT_TIMEOUT",
      "UND_ERR_SOCKET",
      "UND_ERR_HEADERS_TIMEOUT",
      "UND_ERR_BODY_TIMEOUT",
    ])
  ) {
    return true;
  }
  if (error instanceof TypeError) {
    return /fetch failed|network|socket|connect|dns|timed?\s*out/i.test(
      error.message,
    );
  }
  return false;
}

function mapKubikCodeToCliCode(error: KubikError): CliErrorCode {
  if (isCliErrorCode(error.code)) {
    return error.code;
  }
  switch (error.code) {
    case "no_provider":
      return "no_eligible_provider";
    case "budget_exceeded":
      return error.status === 403 ? "forbidden" : "no_eligible_provider";
    case "idempotency_conflict":
      return "conflict";
    case "session_expired":
      return "not_found";
    case "gateway_timeout":
      return "timeout";
    default:
      break;
  }
  switch (error.status) {
    case 400:
      return "bad_request";
    case 401:
      return "unauthenticated";
    case 403:
      return "forbidden";
    case 404:
      return "not_found";
    case 408:
    case 504:
      return "timeout";
    case 409:
      return "conflict";
    case 413:
      return "payload_too_large";
    case 429:
      return "rate_limited";
    case 422:
      return "no_eligible_provider";
    default:
      return error.status >= 500 ? "server_error" : "bad_request";
  }
}

function hintForKubikError(error: KubikError, code: CliErrorCode): string {
  const base = error.message || `Kubik error (${error.code})`;
  if (code === "unauthenticated" || error.status === 401) {
    return `Authentication failed: ${base}. Verify KUBIK_API_KEY and KUBIK_BASE_URL for self-hosted deployments.`;
  }
  if (code === "forbidden" || error.status === 403) {
    const lower = base.toLowerCase();
    if (lower.includes("byok") || lower.includes("sessions:demo")) {
      return `Permission denied: ${base}. Pass explicit Remote BYOK credentials (KUBIK_BYOK_* or KUBIK_REMOTE_BYOK=true) or use an operator-scoped API key.`;
    }
    return defaultHintForCode("forbidden");
  }
  if (code === "rate_limited") {
    return error.retryAfterMs !== undefined
      ? `Rate or concurrency limit reached. Wait about ${Math.ceil(error.retryAfterMs / 1000)}s before retrying.`
      : defaultHintForCode("rate_limited");
  }
  if (code === "timeout") {
    return "Timed out: increase timeout_seconds / wait limits or use --no-wait or detached Session commands.";
  }
  return defaultHintForCode(code);
}

/**
 * Normalize any thrown value into a `CliError` with a closed code and actionable hint.
 * Secrets and tokens are never scrubbed here unless `knownSecrets` is supplied by callers that stringify.
 */
export function normalizeCliError(
  error: unknown,
  knownSecrets?: readonly string[],
): CliError {
  if (error instanceof CliError) {
    return new CliError(
      error.code,
      redactSensitiveText(error.message, knownSecrets),
      {
        httpStatus: error.httpStatus,
        retryable: error.retryable,
        hint: redactSensitiveText(error.hint, knownSecrets),
        ...(error.details !== undefined
          ? { details: redactDeep(error.details, knownSecrets) }
          : {}),
      },
    );
  }

  if (
    isAbortError(error) ||
    (error instanceof Error && error.name === "AbortError")
  ) {
    const message =
      error instanceof Error && error.message
        ? redactSensitiveText(error.message, knownSecrets)
        : "Operation cancelled by caller.";
    return new CliError("aborted", message, {
      httpStatus: error instanceof KubikError ? error.status : 499,
      retryable: false,
      hint: defaultHintForCode("aborted"),
    });
  }

  if (error instanceof KubikError) {
    const code = mapKubikCodeToCliCode(error);
    const message = redactSensitiveText(
      error.message || `Kubik error (${error.code})`,
      knownSecrets,
    );
    return new CliError(code, message, {
      httpStatus: Number.isFinite(error.status) ? error.status : null,
      retryable: error.retryable,
      hint: redactSensitiveText(hintForKubikError(error, code), knownSecrets),
      ...(error.details !== undefined
        ? { details: redactDeep(error.details, knownSecrets) }
        : {}),
    });
  }

  if (error instanceof ProviderAdapterError) {
    const code: CliErrorCode =
      error.code === "preview_unsupported"
        ? "preview_unsupported"
        : error.failureClass === "setup"
          ? "provider_setup_error"
          : "server_error";
    return new CliError(
      code,
      redactSensitiveText(error.message, knownSecrets),
      {
        httpStatus: error.status ?? null,
        retryable: error.failureClass === "infra",
        hint: defaultHintForCode(code),
        details: {
          providerId: error.providerId,
          failureClass: error.failureClass,
        },
      },
    );
  }

  if (isNetworkError(error)) {
    const rawMessage =
      error instanceof Error && error.message
        ? error.message
        : "Network request failed.";
    return new CliError(
      "network",
      redactSensitiveText(rawMessage, knownSecrets),
      {
        httpStatus: null,
        retryable: true,
        hint: defaultHintForCode("network"),
      },
    );
  }

  const rawMessage =
    error instanceof Error && error.message
      ? error.message
      : typeof error === "string" && error
        ? error
        : "Unexpected internal error.";
  return new CliError(
    "server_error",
    redactSensitiveText(rawMessage, knownSecrets),
    {
      httpStatus: null,
      retryable: false,
      hint: defaultHintForCode("server_error"),
    },
  );
}

/** Convert any error into the closed, fully redacted `{ ok: false, error: ... }` CLI envelope. */
export function toCliError(
  error: unknown,
  knownSecrets?: readonly string[],
): CliErrorEnvelope {
  const normalized = normalizeCliError(error, knownSecrets);
  return {
    ok: false,
    error: {
      code: normalized.code,
      message: redactSensitiveText(normalized.message, knownSecrets),
      httpStatus: normalized.httpStatus,
      retryable: normalized.retryable,
      hint: redactSensitiveText(normalized.hint, knownSecrets),
      ...(normalized.details !== undefined
        ? { details: redactDeep(normalized.details, knownSecrets) }
        : {}),
    },
  };
}

/** Returns true when a value is already a closed CLI error envelope. */
export function isCliErrorEnvelope(value: unknown): value is CliErrorEnvelope {
  if (!isRecord(value) || value.ok !== false || !isRecord(value.error)) {
    return false;
  }
  return (
    typeof value.error.code === "string" &&
    isCliErrorCode(value.error.code) &&
    typeof value.error.message === "string"
  );
}
