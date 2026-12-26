import { createAbortError } from "@kubik-dev/sdk";
import { CliError, toCliError } from "../errors.js";
import { formatCliErrorForHuman, writeError } from "../output.js";
import type { CliCommandContext } from "./context.js";

/**
 * Multi-process attach commands (`run get`, `run kill`, `race get`) require Remote
 * mode: Standalone client state lives inside the process that created it, so a
 * fresh CLI process could never see those Runs or Races.
 */
export function requireRemoteMode(
  ctx: CliCommandContext,
  action: string,
): void {
  if (ctx.config.mode === "standalone") {
    throw new CliError(
      "unsupported_in_standalone",
      `\`kubik ${action}\` requires Remote mode because Standalone Runs and Races live inside the process that created them.`,
      {
        hint: "Set KUBIK_API_KEY (and optionally KUBIK_BASE_URL) so any process can attach, or re-run the creating command in the same process.",
      },
    );
  }
}

/** Sleep for `ms`, rejecting immediately with an abort error when `signal` aborts. */
export function sleepWithSignal(
  ms: number,
  signal?: AbortSignal,
): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError());
  }
  const delayMs = Math.max(0, ms);
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Write the closed `aborted` error for a signal interruption in the active output mode. */
export function writeInterruptedError(
  ctx: CliCommandContext,
  message: string,
): void {
  const envelope = toCliError(
    new CliError("aborted", message, {
      hint: "The interrupt was forwarded as a best-effort kill; verify state with `kubik run get` or `kubik race get` in Remote mode.",
    }),
    ctx.config.knownSecrets,
  );
  if (ctx.json) {
    writeError(ctx.io, envelope, ctx.config.knownSecrets);
  } else {
    ctx.io.stderr.write(
      formatCliErrorForHuman(envelope, ctx.config.knownSecrets),
    );
  }
}

/** Exit code convention for signal interruptions (128 + signal number). */
export function exitCodeForSignal(signal: "SIGINT" | "SIGTERM"): 130 | 143 {
  return signal === "SIGINT" ? 130 : 143;
}

/**
 * Mutable holder for the signal that interrupted an active wait. The property
 * keeps its full union type across closures, unlike a captured `let` binding
 * that TypeScript narrows to `null` at the catch site.
 */
export interface InterruptState {
  signal: "SIGINT" | "SIGTERM" | null;
}

/** Create a fresh `InterruptState` for one active wait. */
export function createInterruptState(): InterruptState {
  return { signal: null };
}
