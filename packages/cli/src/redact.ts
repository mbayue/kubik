/**
 * Redaction bindings for the CLI.
 *
 * The rules live in `@kubik-dev/sdk/redaction` and are shared with Convex,
 * Sentry, the MCP server and the SDK, so a secret scrubbed on one surface is
 * scrubbed on all of them.
 */
export { redactDeep, redactSensitiveText } from "@kubik-dev/sdk/redaction";
