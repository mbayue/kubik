import type { ServerContext } from "@modelcontextprotocol/server";
import { redactSensitiveText } from "./redact.js";

/** Minimal progress reporter bound to a single MCP request. */
export interface ProgressReporter {
  report(message: string, total?: number, explicitProgress?: number): void;
}

const CHUNK_THROTTLE_MS = 250;

/**
 * Create a safe MCP `notifications/progress` emitter for long-running tools.
 * No-ops gracefully when the client did not supply a `progressToken`.
 */
export function createProgressReporter(
  ctx: ServerContext,
  knownSecrets?: readonly string[],
): ProgressReporter {
  const token = ctx.mcpReq._meta?.progressToken;
  let progress = 0;
  let lastChunkAt = 0;

  return {
    report(
      message: string,
      total?: number,
      explicitProgress?: number,
    ): void {
      if (token === undefined) {
        return;
      }
      const now = Date.now();
      if (message.startsWith("[stream]")) {
        if (now - lastChunkAt < CHUNK_THROTTLE_MS) {
          return;
        }
        lastChunkAt = now;
      }
      if (explicitProgress !== undefined) {
        progress = Math.max(progress, explicitProgress);
      } else {
        progress += 1;
      }
      const reportedProgress = explicitProgress ?? progress;
      const safeMessage = redactSensitiveText(message, knownSecrets);
      void ctx.mcpReq
        .notify({
          method: "notifications/progress",
          params: {
            progressToken: token,
            progress: reportedProgress,
            ...(total !== undefined ? { total } : {}),
            message: safeMessage,
          },
        })
        .catch(() => {});
    },
  };
}
