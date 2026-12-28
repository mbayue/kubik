/**
 * Redaction bindings for the MCP server.
 *
 * The rules live in `@kubik-dev/sdk/redaction` and are shared with Convex,
 * Sentry, the CLI and the SDK, so a secret scrubbed on one surface is scrubbed
 * on all of them.
 */
import { redactDeep, redactSensitiveText } from "@kubik-dev/sdk/redaction";

export { redactDeep, redactSensitiveText };

/** Write a redacted diagnostic line to stderr (never stdout, which carries stdio JSON-RPC). */
export function logStderr(
  message: string,
  extraSecrets?: readonly string[],
): void {
  console.error(redactSensitiveText(message, extraSecrets));
}
