import type { KubikClient } from "@kubik-dev/sdk";
import { formatHelp, parseCliArgs, type TopLevelCommand } from "./args.js";
import {
  collectKnownSecrets,
  createCliClient,
  resolveCliConfig,
  type CliEnvMap,
  type CliRuntimeConfig,
} from "./config.js";
import { CLI_VERSION } from "./constants.js";
import { CliError, toCliError } from "./errors.js";
import {
  createDefaultCliIo,
  formatCliErrorForHuman,
  writeError,
  type CliIo,
} from "./output.js";
import type { CliCommandContext, CliCommandDeps } from "./commands/context.js";
import { planCommand } from "./commands/plan.js";
import { providersCommand } from "./commands/providers.js";
import { raceCommand } from "./commands/race.js";
import { runCommand } from "./commands/run.js";
import { sessionCommand } from "./commands/session.js";
import { statusCommand } from "./commands/status.js";

/** Injectable dependencies for `runCli` (unit tests and embedders). */
export interface CliDeps extends CliCommandDeps {
  /** Overrides client construction (defaults to `createCliClient`). */
  clientFactory?: (config: CliRuntimeConfig) => KubikClient;
  /** Overrides the environment map (defaults to `io.env`). */
  env?: CliEnvMap;
  /** Notifies the executable when Standalone teardown leaves work outstanding. */
  onUnfinishedShutdown?: () => void;
}

/** Routes a validated top-level command to its command module. */
async function dispatchCommand(
  ctx: CliCommandContext,
  command: TopLevelCommand,
): Promise<number> {
  switch (command) {
    case "status":
      return await statusCommand(ctx);
    case "providers":
      return await providersCommand(ctx);
    case "plan":
      return await planCommand(ctx);
    case "run":
      return await runCommand(ctx);
    case "race":
      return await raceCommand(ctx);
    case "session":
      return await sessionCommand(ctx);
    default: {
      const exhaustive: never = command;
      throw new CliError(
        "bad_request",
        `Unhandled command ${String(exhaustive)}.`,
      );
    }
  }
}

/**
 * Entry point for the Kubik CLI. Parses argv, resolves config, routes to the
 * command modules, and converts any thrown value into the closed error envelope.
 * Resolves with the process exit code; never rejects.
 */
export async function runCli(
  argv: readonly string[],
  io: CliIo = createDefaultCliIo(),
  deps: CliDeps = {},
): Promise<number> {
  const env = deps.env ?? io.env;
  let knownSecrets = collectKnownSecrets(env);
  // Detect --json only among tokens before the `--` terminator so
  // `kubik -- echo --json` (where --json belongs to the sandbox command) does
  // not falsely emit a JSON error envelope.
  const dashDashIndex = argv.indexOf("--");
  const beforeDashDash =
    dashDashIndex === -1 ? argv : argv.slice(0, dashDashIndex);
  let jsonMode = beforeDashDash.includes("--json");

  try {
    const parsed = parseCliArgs(argv);
    jsonMode = parsed.json;

    if (parsed.version) {
      io.stdout.write(`${CLI_VERSION}\n`);
      return 0;
    }
    if (parsed.help || !parsed.command) {
      io.stdout.write(formatHelp(parsed.helpTopic));
      return 0;
    }

    const config = resolveCliConfig(env, {
      ...(parsed.mode !== undefined ? { mode: parsed.mode } : {}),
      ...(parsed.baseUrl !== undefined ? { baseUrl: parsed.baseUrl } : {}),
    });
    knownSecrets = config.knownSecrets;
    const command = parsed.command;

    const client = (deps.clientFactory ?? createCliClient)(config);
    const ctx: CliCommandContext = {
      io,
      config,
      client,
      parsed,
      json: parsed.json,
      deps,
      detached: false,
    };

    try {
      return await dispatchCommand(ctx, command);
    } finally {
      // Close client resources unless a --no-wait submit detached them: in
      // Standalone mode closeAll() kills in-process Runs, and in Remote mode it
      // kills Runs the client still tracks. Signal interrupts already issued a
      // best-effort kill for the active Run, so closing again is safe there.
      if (!ctx.detached) {
        const res = await client.closeAll().catch(() => null);
        if (
          config.mode === "standalone" &&
          res &&
          (res.errors.length > 0 || res.unconfirmedCleanups > 0)
        ) {
          deps.onUnfinishedShutdown?.();
        }
        if (res && res.unconfirmedCleanups > 0 && !jsonMode) {
          io.stderr.write(
            `kubik: warning: ${res.unconfirmedCleanups} sandbox cleanup${res.unconfirmedCleanups === 1 ? "" : "s"} could not be confirmed.\n`,
          );
        }
      }
    }
  } catch (error) {
    const envelope = toCliError(error, knownSecrets);
    if (jsonMode) {
      writeError(io, envelope, knownSecrets);
    } else {
      io.stderr.write(formatCliErrorForHuman(envelope, knownSecrets));
    }
    return 1;
  }
}
