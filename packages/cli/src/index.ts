#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { runCli } from "./cli.js";
import { createDefaultCliIo } from "./output.js";

export * from "./constants.js";
export * from "./redact.js";
export * from "./errors.js";
export * from "./config.js";
export {
  createDefaultCliIo,
  createProcessSignalRegistrar,
  formatCliErrorForHuman,
  formatDurationMs,
  formatEpochMs,
  formatKeyValue,
  formatTable,
  formatUsd,
  readStreamBytes,
  writeError,
  writeJson,
  writeJsonl,
  type CliIo,
  type CliSignal,
  type CliSignalRegistrar,
  type CliWritable,
} from "./output.js";
export * from "./args.js";
export * from "./cli.js";
export * from "./commands/context.js";

function isDirectExecution(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return false;
  }
}

if (isDirectExecution()) {
  let unfinishedShutdown = false;
  runCli(process.argv.slice(2), createDefaultCliIo(), {
    onUnfinishedShutdown: () => {
      unfinishedShutdown = true;
    },
  }).then(
    async (code) => {
      process.exitCode = code;
      if (unfinishedShutdown) {
        // Flush both output streams before exiting with Provider work still pending.
        await Promise.all([
          new Promise<void>((resolve) =>
            process.stdout.write("", () => resolve()),
          ),
          new Promise<void>((resolve) =>
            process.stderr.write("", () => resolve()),
          ),
        ]);
        process.exit(code);
      }
    },
    () => {
      // runCli never rejects; this is a defensive fallback only.
      process.exitCode = 1;
    },
  );
}
