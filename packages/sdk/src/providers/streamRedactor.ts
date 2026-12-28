/**
 * Compatibility re-export of the shared redaction module.
 *
 * The implementation lives in `@kubik-dev/sdk/redaction` so it can be shared
 * with Convex, Sentry, the MCP server and the CLI without pulling anything
 * from `./providers/` into browser or edge bundles. Existing imports of
 * `@kubik-dev/sdk/providers/streamRedactor` keep working through this file.
 */

export {
  createStreamRedactor,
  DEFAULT_STREAM_REDACTOR_MAX_HOLDBACK_BYTES,
  redactStreamText,
  stripAnsiSequences,
  type StreamRedactor,
  type StreamRedactorOptions,
} from "../redaction.js";
