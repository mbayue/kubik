import { isAbortError, KubikError } from "@kubik-dev/sdk/remote";
import { redactSensitiveText } from "./redact.js";

/** Translate any Kubik or runtime error into a redacted, actionable tool error message. */
export function formatToolError(
  error: unknown,
  knownSecrets?: readonly string[],
): string {
  if (isAbortError(error)) {
    return "Operation cancelled by caller.";
  }

  let message: string;

  if (error instanceof KubikError) {
    const base = error.message || `Kubik error (${error.code})`;
    if (error.status === 401) {
      message = `Authentication failed: ${base}. Verify KUBIK_API_KEY (or your Authorization: Bearer kbk_... header) and KUBIK_BASE_URL for self-hosted deployments.`;
    } else if (error.status === 403) {
      const lower = base.toLowerCase();
      if (lower.includes("sessions:demo") || lower.includes("byok")) {
        message = `Permission denied: ${base}. Self-serve API keys require explicit Remote BYOK credentials (KUBIK_BYOK_* or KUBIK_REMOTE_BYOK=true) or an operator sessions-scoped API key.`;
      } else {
        message = `Permission denied: ${base}. Check API key scopes or resource ownership.`;
      }
    } else if (error.status === 404) {
      message = `Not found: ${base}. Verify the ID with kubik_list_sessions, kubik_get_run, kubik_get_race, or kubik_get_session.`;
    } else if (error.status === 409) {
      message = `Conflict: ${base}. Inspect the current state with kubik_get_session or kubik_get_run before retrying.`;
    } else if (error.status === 413) {
      message = `Payload too large: ${base}. Reduce payload size or split writes into smaller files.`;
    } else if (error.status === 429) {
      const waitHint =
        error.retryAfterMs !== undefined
          ? ` Wait about ${Math.ceil(error.retryAfterMs / 1000)}s before retrying.`
          : " Wait briefly before retrying.";
      message = `Rate or concurrency limit reached: ${base}.${waitHint}`;
    } else if (error.code === "provider_setup_error") {
      message = `Provider setup error: ${base}. Verify Provider credentials/configuration via kubik_list_providers (setup errors do not fail over automatically).`;
    } else if (error.code === "size_unsupported") {
      const providers = Array.isArray(error.details?.providers)
        ? (
            error.details.providers as Array<{
              id?: unknown;
              sizes?: unknown;
            }>
          )
            .filter(
              (item): item is { id: string; sizes?: unknown } =>
                typeof item?.id === "string",
            )
            .map((item) => {
              const sizes = Array.isArray(item.sizes)
                ? item.sizes.filter((s): s is string => typeof s === "string")
                : [];
              return `${item.id}=[${sizes.join(", ") || "none"}]`;
            })
        : [];
      const supportedSuffix =
        providers.length > 0 ? ` (supported: ${providers.join("; ")})` : "";
      message = `Sandbox Size unsupported: ${base}${supportedSuffix}. Call kubik_list_providers to inspect sizes and prices.`;
    } else if (error.code === "image_unsupported") {
      const providers = Array.isArray(error.details?.providers)
        ? (error.details.providers as unknown[]).filter(
            (item): item is string => typeof item === "string",
          )
        : [];
      const supportedSuffix =
        providers.length > 0
          ? ` (oci Providers: ${providers.join(", ")})`
          : " (no oci Providers are configured)";
      message = `Custom Image unsupported: ${base}${supportedSuffix}. Only oci Providers can boot a custom image; call kubik_list_providers to see each Provider's image kind.`;
    } else if (error.code === "capabilities_unsupported") {
      const required = Array.isArray(error.details?.require)
        ? (error.details.require as unknown[]).filter(
            (item): item is string => typeof item === "string",
          )
        : [];
      const providers = Array.isArray(error.details?.providers)
        ? (
            error.details.providers as Array<{
              id?: unknown;
              capabilities?: unknown;
            }>
          )
            .filter(
              (item): item is { id: string; capabilities?: unknown } =>
                typeof item?.id === "string",
            )
            .map((item) => {
              const capabilities = Array.isArray(item.capabilities)
                ? item.capabilities.filter(
                    (c): c is string => typeof c === "string",
                  )
                : [];
              return `${item.id}=[${capabilities.join(", ") || "none"}]`;
            })
        : [];
      const requiredSuffix =
        required.length > 0 ? ` (required: ${required.join(", ")})` : "";
      const offeredSuffix =
        providers.length > 0 ? ` (offered: ${providers.join("; ")})` : "";
      message = `Capabilities unsupported: ${base}${requiredSuffix}${offeredSuffix}. Remove a required capability, or call kubik_plan or kubik_list_providers to see which Providers offer it.`;
    } else if (error.code === "preview_unsupported") {
      message = `Session preview unsupported: ${base}`;
    } else if (
      error.code === "no_eligible_provider" ||
      error.code === "no_provider" ||
      error.status === 422
    ) {
      message = `No eligible Provider available: ${base}. Run kubik_list_providers or kubik_route_preview to check Provider health and Cooldown windows.`;
    } else if (error.code === "all_providers_failed") {
      message = `All candidate Providers failed: ${base}. Run kubik_list_providers to inspect Provider health and Cooldown state, then retry.`;
    } else if (error.status === 502 || error.status === 503) {
      message = `Upstream service temporarily unavailable (${error.status}): ${base}. Retry shortly or check kubik_list_providers.`;
    } else if (error.status === 504 || error.code === "timeout") {
      message = `Timed out: ${base}. Increase wait_timeout_ms or timeout_seconds, or use wait=false / detached kubik_start_session_command.`;
    } else {
      message = `Kubik error [${error.status} ${error.code}]: ${base}`;
    }
  } else if (error instanceof Error) {
    message = error.message;
  } else {
    message = String(error);
  }

  return redactSensitiveText(message, knownSecrets);
}
