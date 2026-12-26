import type { KubikClient } from "@kubik-dev/sdk";
import type { ParsedCliArgs } from "../args.js";
import type { CliRuntimeConfig } from "../config.js";
import type { CliIo } from "../output.js";

/** Timing knobs injectable through `runCli` deps so unit tests stay deterministic. */
export interface CliCommandDeps {
  /** Poll interval while awaiting Runs and Races. Defaults to the SDK default. */
  pollIntervalMs?: number;
  /** Default wait timeout when neither `--wait-timeout-ms` nor deps override it. */
  waitTimeoutMs?: number;
}

/** Shared context handed to every command module by `runCli`. */
export interface CliCommandContext {
  io: CliIo;
  config: CliRuntimeConfig;
  client: KubikClient;
  parsed: ParsedCliArgs;
  json: boolean;
  deps: CliCommandDeps;
  /**
   * Set by `--no-wait` submit paths after a successful submit so `runCli` skips
   * `client.closeAll()` (which would kill the just-submitted Run or Race lanes
   * in Standalone mode, where client state is in-process).
   */
  detached: boolean;
}
