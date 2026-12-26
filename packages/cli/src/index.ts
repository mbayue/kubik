#!/usr/bin/env node
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { formatHelp, parseCliArgs } from "./args.js";
import { resolveCliConfig } from "./config.js";
import { CLI_VERSION } from "./constants.js";
import { CliError } from "./errors.js";
import { createDefaultCliIo, writeError } from "./output.js";

export * from "./constants.js";
export * from "./redact.js";
export * from "./errors.js";
export * from "./config.js";
export * from "./output.js";
export * from "./args.js";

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
  const io = createDefaultCliIo();
  try {
    const parsed = parseCliArgs(process.argv.slice(2));
    if (parsed.version) {
      io.stdout.write(`${CLI_VERSION}\n`);
    } else if (parsed.help || !parsed.command) {
      io.stdout.write(formatHelp(parsed.helpTopic));
    } else {
      const config = resolveCliConfig(io.env, {
        ...(parsed.mode !== undefined ? { mode: parsed.mode } : {}),
        ...(parsed.baseUrl !== undefined ? { baseUrl: parsed.baseUrl } : {}),
      });
      throw new CliError(
        "bad_request",
        `Command "${parsed.command}" execution is not wired in this scaffold yet (mode: ${config.mode}).`,
        { hint: "Ticket 02 and Ticket 03 implement command execution." },
      );
    }
  } catch (error) {
    writeError(io, error);
    process.exitCode = 1;
  }
}
