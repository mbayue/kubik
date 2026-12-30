import { parseArgs as nodeParseArgs } from "node:util";
import type {
  Capability,
  PreviewAccessRequest,
  ProviderId,
  ResourceVisibility,
  RoutingStrategy,
  Runtime,
  SandboxSize,
  SessionStatus,
} from "@kubik-dev/sdk";
import {
  CAPABILITIES,
  PREVIEW_ACCESS_REQUESTS,
  PROVIDER_IDS,
  ROUTING_POLICIES,
  RUNTIMES,
  SANDBOX_SIZES,
  SESSION_STATUSES,
} from "./constants.js";
import type { KubikCliMode } from "./config.js";
import { CliError } from "./errors.js";

export type TopLevelCommand =
  "status" | "providers" | "plan" | "run" | "race" | "session";

export const TOP_LEVEL_COMMANDS: readonly TopLevelCommand[] = [
  "status",
  "providers",
  "plan",
  "run",
  "race",
  "session",
];

export const PLAN_KINDS = ["run", "race", "session"] as const;

export const SESSION_SUBCOMMANDS = [
  "create",
  "list",
  "get",
  "exec",
  "start",
  "cmd",
  "preview",
  "read",
  "write",
  "renew",
  "close",
  "kill",
] as const;

export type SessionSubcommand = (typeof SESSION_SUBCOMMANDS)[number];

export const SESSION_CMD_ACTIONS = ["get", "wait", "kill"] as const;
export type SessionCmdAction = (typeof SESSION_CMD_ACTIONS)[number];

/** Validated per-command flag values parsed by `parseCliArgs`. */
export interface CliCommandFlags {
  check?: boolean;
  provider?: ProviderId;
  policy?: RoutingStrategy;
  size?: SandboxSize;
  image?: string;
  runtime?: Runtime;
  require?: Capability[];
  providers?: ProviderId[];
  timeoutSeconds?: number;
  ttlSeconds?: number;
  wait?: boolean;
  port?: number;
  access?: PreviewAccessRequest;
  limit?: number;
  waitTimeoutMs?: number;
  idempotencyKey?: string;
  visibility?: ResourceVisibility;
  byok?: boolean;
  /** Working directory for a Session Command. */
  cwd?: string;
  /** Session status filter for `session list` (applied client side). */
  status?: SessionStatus;
  /** Local path written by `session read --out`. */
  outPath?: string;
  /** Local path read by `session write --in`. */
  inPath?: string;
  /** Byte cap enforced by `session read --max-bytes`. */
  maxBytes?: number;
  /** Repeatable `--env KEY=VALUE` pairs applied to a Session or Session Command. */
  env?: string[];
  /** Repeatable `--secret-env KEY` names read from the process environment. */
  secretEnv?: string[];
}

/** Result of strict CLI argument parsing. */
export interface ParsedCliArgs {
  json: boolean;
  help: boolean;
  version: boolean;
  helpTopic?: string;
  mode?: KubikCliMode;
  baseUrl?: string;
  command?: TopLevelCommand;
  /** Second-level selector: plan kind, run/race action, or session subcommand. */
  subcommand?: string;
  /** Sub-action for `session cmd` (`get`, `wait`, `kill`). */
  action?: SessionCmdAction;
  /**
   * Remaining positional arguments after command, subcommand, and action:
   * - `plan`: command words
   * - `run`/`race` create: command words; get/kill: `[id]`
   * - `session exec`/`start`: `[sessionId, ...commandWords]`
   * - other commands: command-specific arguments
   */
  positionals: string[];
  /** Space-joined sandbox command string when the positionals represent a command. */
  commandText?: string;
  flags: CliCommandFlags;
}

const PARSE_OPTIONS = {
  json: { type: "boolean" },
  mode: { type: "string" },
  "base-url": { type: "string" },
  help: { type: "boolean", short: "h" },
  version: { type: "boolean", short: "V" },
  check: { type: "boolean" },
  provider: { type: "string" },
  policy: { type: "string" },
  size: { type: "string" },
  image: { type: "string" },
  runtime: { type: "string" },
  require: { type: "string", multiple: true },
  providers: { type: "string", multiple: true },
  timeout: { type: "string" },
  "timeout-seconds": { type: "string" },
  ttl: { type: "string" },
  "ttl-seconds": { type: "string" },
  "no-wait": { type: "boolean" },
  wait: { type: "boolean" },
  port: { type: "string" },
  access: { type: "string" },
  limit: { type: "string" },
  "wait-timeout-ms": { type: "string" },
  "wait-timeout": { type: "string" },
  "idempotency-key": { type: "string" },
  visibility: { type: "string" },
  byok: { type: "boolean" },
  cwd: { type: "string" },
  status: { type: "string" },
  out: { type: "string" },
  in: { type: "string" },
  "max-bytes": { type: "string" },
  env: { type: "string", multiple: true },
  "secret-env": { type: "string", multiple: true },
} as const;

const GLOBAL_OPTION_NAMES = new Set([
  "json",
  "mode",
  "base-url",
  "help",
  "version",
]);

/** Boolean flags that reject an attached `=value` (for example `--json=foo`). */
const BOOLEAN_OPTION_NAMES = new Set([
  "json",
  "help",
  "version",
  "check",
  "no-wait",
  "wait",
  "byok",
]);

const PLACEMENT_OPTIONS = [
  "provider",
  "policy",
  "size",
  "image",
  "runtime",
  "require",
  "providers",
  "timeout",
  "timeout-seconds",
  "ttl",
  "ttl-seconds",
  "byok",
];

const RUN_CREATE_OPTIONS = [
  "provider",
  "policy",
  "size",
  "runtime",
  "require",
  "timeout",
  "timeout-seconds",
  "no-wait",
  "wait",
  "wait-timeout-ms",
  "wait-timeout",
  "idempotency-key",
  "visibility",
];

const RACE_CREATE_OPTIONS = [
  "providers",
  "size",
  "runtime",
  "require",
  "timeout",
  "timeout-seconds",
  "no-wait",
  "wait",
  "wait-timeout-ms",
  "wait-timeout",
  "idempotency-key",
  "visibility",
];

/**
 * Per-subcommand flag allowlist for `kubik session <subcommand>`. Each entry
 * lists only the flags meaningful for that subcommand; anything else is a
 * `bad_request` instead of being silently accepted and ignored.
 */
const SESSION_OPTIONS_BY_SUBCOMMAND: Record<
  SessionSubcommand,
  readonly string[]
> = {
  create: [
    "provider",
    "policy",
    "size",
    "image",
    "require",
    "ttl",
    "ttl-seconds",
    "idempotency-key",
    "visibility",
    "no-wait",
    "wait",
    "wait-timeout-ms",
    "wait-timeout",
    "env",
    "secret-env",
  ],
  list: ["status", "limit"],
  get: [],
  exec: ["cwd", "timeout", "timeout-seconds", "env", "secret-env"],
  start: [
    "cwd",
    "idempotency-key",
    "timeout",
    "timeout-seconds",
    "env",
    "secret-env",
  ],
  cmd: ["wait-timeout-ms", "wait-timeout"],
  preview: ["port", "access", "ttl", "ttl-seconds"],
  read: ["out", "max-bytes"],
  write: ["in"],
  renew: ["ttl", "ttl-seconds"],
  close: [],
  kill: [],
};

const OPTIONS_BY_COMMAND: Record<TopLevelCommand, readonly string[]> = {
  status: ["check"],
  providers: [],
  plan: PLACEMENT_OPTIONS,
  run: RUN_CREATE_OPTIONS,
  race: RACE_CREATE_OPTIONS,
  session: [],
};

const PROVIDER_SET = new Set<string>(PROVIDER_IDS);
const POLICY_SET = new Set<string>(ROUTING_POLICIES);
const SIZE_SET = new Set<string>(SANDBOX_SIZES);
const RUNTIME_SET = new Set<string>(RUNTIMES);
const CAPABILITY_SET = new Set<string>(CAPABILITIES);
const ACCESS_SET = new Set<string>(PREVIEW_ACCESS_REQUESTS);
const SESSION_STATUS_SET = new Set<string>(SESSION_STATUSES);
const TOP_LEVEL_SET = new Set<string>(TOP_LEVEL_COMMANDS);
const SESSION_SUBCOMMAND_SET = new Set<string>(SESSION_SUBCOMMANDS);
const SESSION_CMD_ACTION_SET = new Set<string>(SESSION_CMD_ACTIONS);

function badRequest(message: string, hint?: string): CliError {
  return new CliError("bad_request", message, {
    ...(hint !== undefined ? { hint } : {}),
  });
}

function readStringValue(
  values: Record<string, unknown>,
  key: string,
  displayFlag: string,
): string | undefined {
  if (!(key in values) || values[key] === undefined) {
    return undefined;
  }
  const raw = values[key];
  if (typeof raw !== "string" || raw.trim() === "") {
    throw badRequest(`Option ${displayFlag} requires a non-empty value.`);
  }
  return raw;
}

function readPositiveIntValue(
  raw: string | undefined,
  displayFlag: string,
  max?: number,
): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!/^\d+$/.test(raw)) {
    throw badRequest(`Option ${displayFlag} expects an integer, got "${raw}".`);
  }
  const value = Number.parseInt(raw, 10);
  if (
    !Number.isSafeInteger(value) ||
    value < 1 ||
    (max !== undefined && value > max)
  ) {
    throw badRequest(
      max !== undefined
        ? `Option ${displayFlag} expects an integer between 1 and ${max}, got "${raw}".`
        : `Option ${displayFlag} expects a positive integer, got "${raw}".`,
    );
  }
  return value;
}

function parseEnumValue<T extends string>(
  raw: string | undefined,
  displayFlag: string,
  allowed: readonly T[],
  set: Set<string>,
): T | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!set.has(raw)) {
    throw badRequest(
      `Invalid value "${raw}" for ${displayFlag}. Expected one of: ${allowed.join(", ")}.`,
    );
  }
  return raw as T;
}

function parseListFlag<T extends string>(
  values: Record<string, unknown>,
  key: string,
  displayFlag: string,
  allowed: readonly T[],
  set: Set<string>,
): T[] | undefined {
  if (!(key in values) || values[key] === undefined) {
    return undefined;
  }
  const raw = values[key];
  const entries = Array.isArray(raw) ? raw : [raw];
  const out: T[] = [];
  const seen = new Set<T>();
  for (const entry of entries) {
    if (typeof entry !== "string" || entry.trim() === "") {
      throw badRequest(
        `Option ${displayFlag} requires a comma-separated value.`,
      );
    }
    for (const part of entry.split(",")) {
      const candidate = part.trim();
      if (!candidate) {
        continue;
      }
      if (!set.has(candidate)) {
        throw badRequest(
          `Invalid value "${candidate}" in ${displayFlag}. Expected one of: ${allowed.join(", ")}.`,
        );
      }
      const typed = candidate as T;
      if (!seen.has(typed)) {
        seen.add(typed);
        out.push(typed);
      }
    }
  }
  if (out.length === 0) {
    throw badRequest(`Option ${displayFlag} must include at least one value.`);
  }
  return out;
}

/**
 * Reads a repeatable string flag, preserving each occurrence verbatim so callers
 * can validate `KEY=VALUE` syntax and duplicates themselves.
 */
function readRepeatableStrings(
  values: Record<string, unknown>,
  key: string,
  displayFlag: string,
): string[] | undefined {
  if (!(key in values) || values[key] === undefined) {
    return undefined;
  }
  const raw = values[key];
  const entries = Array.isArray(raw) ? raw : [raw];
  const out: string[] = [];
  for (const entry of entries) {
    if (typeof entry !== "string") {
      throw badRequest(`Option ${displayFlag} requires a value.`);
    }
    out.push(entry);
  }
  if (out.length === 0) {
    throw badRequest(`Option ${displayFlag} must be passed at least once.`);
  }
  return out;
}

function parseFlags(
  values: Record<string, unknown>,
  command: TopLevelCommand,
  subcommand?: string,
): CliCommandFlags {
  const flags: CliCommandFlags = {};

  if (command === "status" && values.check === true) {
    flags.check = true;
  }

  const provider = parseEnumValue(
    readStringValue(values, "provider", "--provider"),
    "--provider",
    PROVIDER_IDS,
    PROVIDER_SET,
  );
  if (provider !== undefined) flags.provider = provider;

  const policy = parseEnumValue(
    readStringValue(values, "policy", "--policy"),
    "--policy",
    ROUTING_POLICIES,
    POLICY_SET,
  );
  if (policy !== undefined) flags.policy = policy;

  const size = parseEnumValue(
    readStringValue(values, "size", "--size"),
    "--size",
    SANDBOX_SIZES,
    SIZE_SET,
  );
  if (size !== undefined) flags.size = size;

  const image = readStringValue(values, "image", "--image");
  if (image !== undefined) flags.image = image;

  const runtime = parseEnumValue(
    readStringValue(values, "runtime", "--runtime"),
    "--runtime",
    RUNTIMES,
    RUNTIME_SET,
  );
  if (runtime !== undefined) flags.runtime = runtime;

  const require = parseListFlag(
    values,
    "require",
    "--require",
    CAPABILITIES,
    CAPABILITY_SET,
  );
  if (require !== undefined) flags.require = require;

  const providers = parseListFlag(
    values,
    "providers",
    "--providers",
    PROVIDER_IDS,
    PROVIDER_SET,
  );
  if (providers !== undefined) {
    if (
      command === "race" &&
      subcommand === "create" &&
      (providers.length < 2 || providers.length > 4)
    ) {
      throw badRequest(
        `Race requires 2 to 4 distinct Providers, got ${providers.length}.`,
      );
    }
    flags.providers = providers;
  }

  const timeoutSeconds = readPositiveIntValue(
    readStringValue(values, "timeout-seconds", "--timeout-seconds") ??
      readStringValue(values, "timeout", "--timeout"),
    "--timeout-seconds",
  );
  if (timeoutSeconds !== undefined) flags.timeoutSeconds = timeoutSeconds;

  const ttlSeconds = readPositiveIntValue(
    readStringValue(values, "ttl-seconds", "--ttl-seconds") ??
      readStringValue(values, "ttl", "--ttl"),
    "--ttl-seconds",
  );
  if (ttlSeconds !== undefined) flags.ttlSeconds = ttlSeconds;

  if (values["no-wait"] === true) {
    flags.wait = false;
  } else if (values.wait === true) {
    flags.wait = true;
  }

  const port = readPositiveIntValue(
    readStringValue(values, "port", "--port"),
    "--port",
    65535,
  );
  if (port !== undefined) flags.port = port;

  const access = parseEnumValue(
    readStringValue(values, "access", "--access"),
    "--access",
    PREVIEW_ACCESS_REQUESTS,
    ACCESS_SET,
  );
  if (access !== undefined) flags.access = access;

  const limit = readPositiveIntValue(
    readStringValue(values, "limit", "--limit"),
    "--limit",
  );
  if (limit !== undefined) flags.limit = limit;

  const waitTimeoutMs = readPositiveIntValue(
    readStringValue(values, "wait-timeout-ms", "--wait-timeout-ms") ??
      readStringValue(values, "wait-timeout", "--wait-timeout"),
    "--wait-timeout-ms",
  );
  if (waitTimeoutMs !== undefined) flags.waitTimeoutMs = waitTimeoutMs;

  const idempotencyKey = readStringValue(
    values,
    "idempotency-key",
    "--idempotency-key",
  );
  if (idempotencyKey !== undefined) flags.idempotencyKey = idempotencyKey;

  const visibilityRaw = readStringValue(values, "visibility", "--visibility");
  if (visibilityRaw !== undefined) {
    if (visibilityRaw !== "public" && visibilityRaw !== "private") {
      throw badRequest(
        `Invalid value "${visibilityRaw}" for --visibility. Expected "public" or "private".`,
      );
    }
    flags.visibility = visibilityRaw;
  }

  if (values.byok === true) {
    flags.byok = true;
  }

  const cwd = readStringValue(values, "cwd", "--cwd");
  if (cwd !== undefined) flags.cwd = cwd;

  const status = parseEnumValue(
    readStringValue(values, "status", "--status"),
    "--status",
    SESSION_STATUSES,
    SESSION_STATUS_SET,
  );
  if (status !== undefined) flags.status = status;

  const outPath = readStringValue(values, "out", "--out");
  if (outPath !== undefined) flags.outPath = outPath;

  const inPath = readStringValue(values, "in", "--in");
  if (inPath !== undefined) flags.inPath = inPath;

  const maxBytes = readPositiveIntValue(
    readStringValue(values, "max-bytes", "--max-bytes"),
    "--max-bytes",
  );
  if (maxBytes !== undefined) flags.maxBytes = maxBytes;

  const env = readRepeatableStrings(values, "env", "--env");
  if (env !== undefined) flags.env = env;

  const secretEnv = readRepeatableStrings(values, "secret-env", "--secret-env");
  if (secretEnv !== undefined) flags.secretEnv = secretEnv;

  return flags;
}

/**
 * Strictly parse CLI arguments using Node's built-in `node:util` `parseArgs`.
 * Global flags (`--json`, `--mode`, `--base-url`, `--help`, `--version`) are accepted
 * anywhere before `--`; tokens after `--` are never interpreted as CLI options.
 */
export function parseCliArgs(argv: readonly string[]): ParsedCliArgs {
  let parsed: ReturnType<typeof nodeParseArgs>;
  try {
    parsed = nodeParseArgs({
      args: [...argv],
      options: PARSE_OPTIONS,
      strict: false,
      allowPositionals: true,
      tokens: true,
    });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw badRequest(`Failed to parse arguments: ${detail}`);
  }

  const values = parsed.values as Record<string, unknown>;
  const tokens = parsed.tokens ?? [];
  const terminator = tokens.find((t) => t.kind === "option-terminator");
  const terminatorIndex = terminator
    ? terminator.index
    : Number.POSITIVE_INFINITY;

  const prePositionals = tokens
    .filter(
      (t): t is Extract<(typeof tokens)[number], { kind: "positional" }> =>
        t.kind === "positional" && t.index < terminatorIndex,
    )
    .map((t) => t.value);
  const optionTokens = tokens.filter(
    (t): t is Extract<(typeof tokens)[number], { kind: "option" }> =>
      t.kind === "option" && t.index < terminatorIndex,
  );
  const postTokens =
    terminator !== undefined ? argv.slice(terminator.index + 1) : [];

  // Boolean flags never take a value: reject `--json=foo`, `--check=foo`,
  // `--byok=0`, `--no-wait=true`, `--help=1` instead of silently ignoring the
  // attached value.
  for (const token of optionTokens) {
    if (BOOLEAN_OPTION_NAMES.has(token.name) && token.inlineValue === true) {
      throw badRequest(
        `Option "${token.rawName}" is a boolean flag and does not accept an attached value.`,
        `Use "${token.rawName}" alone, without "=<value>".`,
      );
    }
  }

  const json = values.json === true;
  let help = values.help === true;
  const version = values.version === true;

  const rawMode = readStringValue(values, "mode", "--mode");
  let mode: KubikCliMode | undefined;
  if (rawMode !== undefined) {
    const normalized = rawMode.toLowerCase();
    if (normalized !== "remote" && normalized !== "standalone") {
      throw badRequest(
        `Invalid value "${rawMode}" for --mode. Expected "remote" or "standalone".`,
      );
    }
    mode = normalized;
  }

  const baseUrl = readStringValue(values, "base-url", "--base-url");

  const baseResult: ParsedCliArgs = {
    json,
    help,
    version,
    ...(mode !== undefined ? { mode } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    positionals: [],
    flags: {},
  };

  if (version && !help) {
    return baseResult;
  }

  if (help) {
    const topicParts = prePositionals.slice(0, 2);
    const helpTopic =
      topicParts[0] === "session" &&
      topicParts[1] &&
      SESSION_SUBCOMMAND_SET.has(topicParts[1])
        ? `session ${topicParts[1]}`
        : topicParts[0];
    return {
      ...baseResult,
      ...(helpTopic !== undefined ? { helpTopic } : {}),
    };
  }

  const commandArg = prePositionals[0];
  const restPre = prePositionals.slice(1);

  if (commandArg === "help") {
    help = true;
    const helpTopic = restPre[0];
    return {
      ...baseResult,
      help,
      ...(helpTopic !== undefined ? { helpTopic } : {}),
    };
  }

  if (commandArg === undefined) {
    if (postTokens.length > 0) {
      throw badRequest(
        "A Kubik command must appear before `--`.",
        "Example: kubik run -- echo hello",
      );
    }
    return baseResult;
  }

  if (!TOP_LEVEL_SET.has(commandArg)) {
    throw badRequest(
      `Unknown command "${commandArg}".`,
      "Run `kubik --help` to list available commands.",
    );
  }

  const command = commandArg as TopLevelCommand;

  const validateOptionTokens = (allowed: readonly string[]): void => {
    const allowedSet = new Set([...GLOBAL_OPTION_NAMES, ...allowed]);
    for (const token of optionTokens) {
      if (!allowedSet.has(token.name)) {
        throw badRequest(
          `Unknown option "${token.rawName}" for command "${command}".`,
          "Run `kubik --help` or pass command arguments after `--` when running a shell command.",
        );
      }
    }
  };

  if (command === "status" || command === "providers") {
    validateOptionTokens(OPTIONS_BY_COMMAND[command]);
    if (restPre.length > 0 || postTokens.length > 0) {
      throw badRequest(
        `Command "${command}" does not accept positional arguments.`,
      );
    }
    const flags = parseFlags(values, command);
    return {
      ...baseResult,
      command,
      positionals: [],
      flags,
    };
  }

  if (command === "plan") {
    validateOptionTokens(OPTIONS_BY_COMMAND.plan);
    const planKind = restPre[0];
    if (!planKind || !(PLAN_KINDS as readonly string[]).includes(planKind)) {
      throw badRequest(
        planKind
          ? `Invalid plan kind "${planKind}". Expected run, race, or session.`
          : "Missing plan kind. Expected `kubik plan <run|race|session> [command]`.",
      );
    }
    const commandTokens = [...restPre.slice(1), ...postTokens];
    const flags = parseFlags(values, command, planKind);
    return {
      ...baseResult,
      command,
      subcommand: planKind,
      positionals: commandTokens,
      ...(commandTokens.length > 0
        ? { commandText: commandTokens.join(" ") }
        : {}),
      flags,
    };
  }

  if (command === "run" || command === "race") {
    const subName = restPre[0];
    const isSubAction =
      command === "run"
        ? subName === "get" || subName === "kill"
        : subName === "get";

    if (isSubAction) {
      // run get/kill and race get accept only global flags; placement flags
      // like --size, --require, or --provider are rejected here.
      validateOptionTokens([]);
      const ids = restPre.slice(1);
      if (postTokens.length > 0) {
        throw badRequest(
          `Unexpected arguments after \`--\` for \`kubik ${command} ${subName}\`.`,
        );
      }
      if (ids.length !== 1) {
        throw badRequest(
          `Expected exactly one ID for \`kubik ${command} ${subName}\`, got ${ids.length}.`,
        );
      }
      const flags = parseFlags(values, command, subName);
      return {
        ...baseResult,
        command,
        subcommand: subName,
        positionals: ids,
        flags,
      };
    }

    validateOptionTokens(OPTIONS_BY_COMMAND[command]);
    // Validate flag values before the empty-command check so `kubik run
    // --provider` or `kubik run --require bad` surfaces the option error
    // rather than "Missing command to run".
    const flags = parseFlags(values, command, "create");
    const commandTokens = [...restPre, ...postTokens];
    if (commandTokens.length === 0) {
      throw badRequest(
        `Missing command to run. Usage: kubik ${command} [flags] <command>`,
        "Run `kubik --help` for examples, or use `--` before commands starting with `-`.",
      );
    }
    return {
      ...baseResult,
      command,
      subcommand: "create",
      positionals: commandTokens,
      commandText: commandTokens.join(" "),
      flags,
    };
  }

  // session
  const sessionSub = restPre[0];
  if (!sessionSub || !SESSION_SUBCOMMAND_SET.has(sessionSub)) {
    throw badRequest(
      sessionSub
        ? `Unknown session subcommand "${sessionSub}".`
        : "Missing session subcommand.",
      `Expected one of: ${SESSION_SUBCOMMANDS.join(", ")}.`,
    );
  }
  const sessionSubcommand = sessionSub as SessionSubcommand;
  validateOptionTokens(SESSION_OPTIONS_BY_SUBCOMMAND[sessionSubcommand]);
  const afterSub = restPre.slice(1);

  let action: SessionCmdAction | undefined;
  let positionalRest = afterSub;
  if (sessionSub === "cmd") {
    const actionCandidate = afterSub[0];
    if (!actionCandidate || !SESSION_CMD_ACTION_SET.has(actionCandidate)) {
      throw badRequest(
        actionCandidate
          ? `Unknown session cmd action "${actionCandidate}". Expected get, wait, or kill.`
          : "Missing session cmd action. Expected `kubik session cmd <get|wait|kill>`.",
      );
    }
    action = actionCandidate as SessionCmdAction;
    positionalRest = afterSub.slice(1);
  }

  const positionals = [...positionalRest, ...postTokens];
  const flags = parseFlags(values, command, sessionSub);

  // Basic positional arity validation for well-defined Session operations.
  if (sessionSub === "create" || sessionSub === "list") {
    if (positionals.length > 0) {
      throw badRequest(
        `session ${sessionSub} does not accept positional arguments (got ${positionals.map((p) => JSON.stringify(p)).join(" ")}).`,
      );
    }
  } else if (
    sessionSub === "get" ||
    sessionSub === "renew" ||
    sessionSub === "close" ||
    sessionSub === "kill"
  ) {
    if (positionals.length !== 1) {
      throw badRequest(
        `session ${sessionSub} expects exactly one session ID, got ${positionals.length}.`,
      );
    }
  } else if (sessionSub === "read") {
    if (positionals.length !== 2) {
      throw badRequest(
        `session read expects <sessionId> <path>, got ${positionals.length} argument(s).`,
      );
    }
  } else if (sessionSub === "write") {
    if (positionals.length !== 2) {
      throw badRequest(
        "session write expects <sessionId> <path>; pass content with --in <file> or pipe it on stdin.",
      );
    }
  } else if (sessionSub === "exec" || sessionSub === "start") {
    if (positionals.length < 2) {
      throw badRequest(
        `session ${sessionSub} expects <sessionId> <command...>, got ${positionals.length} argument(s).`,
      );
    }
  } else if (sessionSub === "cmd") {
    if (positionals.length !== 2) {
      throw badRequest(
        `session cmd ${action ?? "<action>"} expects <sessionId> <commandId>, got ${positionals.length} argument(s).`,
      );
    }
  } else if (sessionSub === "preview") {
    if (positionals.length < 1 || positionals.length > 2) {
      throw badRequest(
        "session preview expects <sessionId> <port> (or --port <port>).",
      );
    }
    if (positionals.length === 2) {
      const positionalPort = readPositiveIntValue(
        positionals[1],
        "preview port",
        65535,
      );
      if (positionalPort !== undefined && flags.port === undefined) {
        flags.port = positionalPort;
      }
    }
    if (flags.port === undefined) {
      throw badRequest(
        "session preview requires a port between 1 and 65535.",
        "Pass it positionally, for example `kubik session preview <sessionId> 8080`, or with --port 8080.",
      );
    }
  }

  const isSessionCommandWords = sessionSub === "exec" || sessionSub === "start";
  const commandText = isSessionCommandWords
    ? positionals.slice(1).join(" ")
    : undefined;

  return {
    ...baseResult,
    command,
    subcommand: sessionSub,
    ...(action !== undefined ? { action } : {}),
    positionals,
    ...(commandText ? { commandText } : {}),
    flags,
  };
}

const ROOT_HELP = `Usage: kubik [global flags] <command> [command flags]

Machine-first CLI for Kubik sandbox routing, Runs, Races, and Sessions.

Commands:
  status [--check]                       Check credentials, Provider readiness, and dry Plan
  providers                              List Providers with health, latency, sizes, and prices
  plan <run|race|session> [command]      Preview placement, fallbacks, and cost without creating
  run <command>                          Run an ephemeral command (also: run get|kill <runId>)
  race <command>                         Run 2..4 Providers in parallel (also: race get <raceId>)
  session <subcommand>                   Manage stateful Sessions (see: kubik session --help)

Global flags (accepted anywhere before --):
  --json                                 Emit machine-readable JSON (JSONL for streaming runs)
  --mode <remote|standalone>             Force execution mode (default: auto-detect from env)
  --base-url <url>                       Override KUBIK_BASE_URL (https required outside loopback)
  -h, --help                             Show help for kubik or a specific command
  -V, --version                          Print the CLI version

Environment:
  KUBIK_API_KEY                          Remote API key (kbk_...); secrets never come from argv
  KUBIK_BASE_URL / KUBIK_HTTP_URL        Remote base URL (default: https://api.kubik.my.id)
  KUBIK_MODE                             remote or standalone
  KUBIK_BYOK_* / KUBIK_REMOTE_BYOK=true  Explicit Remote BYOK Provider credentials
  Provider keys                          DAYTONA_API_KEY, BL_API_KEY+BL_WORKSPACE,
                                         INSTABOX_API_KEY, BOXD_API_KEY, LUXOR_API_KEY,
                                         MODAL_TOKEN_ID+MODAL_TOKEN_SECRET,
                                         VERCEL_TOKEN+VERCEL_TEAM_ID+VERCEL_PROJECT_ID,
                                         SPRITES_TOKEN, ARCHIL_API_KEY+ARCHIL_REGION, BOAT_API_KEY
  KUBIK_DOCKER_ENABLED=1 or true         Standalone local container (not a VM) sharing the host kernel
  DOCKER_HOST / KUBIK_DOCKER_IMAGE       Optional Docker endpoint and default image when enabled

Use \`--\` to separate kubik flags from sandbox commands starting with \`-\` or \`get\`/\`kill\`.
`;

const SESSION_HELP = `Usage: kubik session <subcommand> [flags] [args]

Subcommands:
  create                              Create a Session (--provider, --policy, --size, --image, --require, --ttl, --visibility, --idempotency-key, --no-wait, --wait-timeout-ms, --env, --secret-env)
  list                                List Sessions (--status, --limit)
  get <sessionId>                     Get Session details
  exec <sessionId> <command...>       Execute a command synchronously inside a Session (--cwd, --timeout-seconds, --env, --secret-env)
  start <sessionId> <command...>      Start a detached Session Command (--cwd, --idempotency-key, --env, --secret-env)
  cmd get <sessionId> <commandId>     Inspect a detached Session Command
  cmd wait <sessionId> <commandId>    Stream and await a Session Command (--wait-timeout-ms)
  cmd kill <sessionId> <commandId>    Cancel a Session Command
  preview <sessionId> <port>          Get a Preview URL (--access auto|public|signed, --ttl)
  read <sessionId> <path>             Read a file (--out <localPath>, --max-bytes <n>)
  write <sessionId> <path>            Write a file (--in <localPath>, or pipe content on stdin)
  renew <sessionId>                   Renew Session TTL (--ttl, required)
  close <sessionId>                   Close and tear down a Session cleanly
  kill <sessionId>                    Force-kill a Session

Notes:
  Session commands require Remote mode (KUBIK_API_KEY).
  Preview URLs are printed intact on success; errors always redact tokens.
  write rejects input larger than 25 MiB before uploading, and needs --in when stdin is a terminal.
  exec exits with the command exit code; --json still prints {"ok":true,"result":{...}}.
  --env KEY=VALUE (repeatable) sets a non-secret variable; split on the first "=".
  --secret-env KEY (repeatable) reads the value from the process environment, so secret values never reach argv or shell history.
  Secret values are redacted from CLI output, streams, and error envelopes; only their names are shown.

Session env flags:
  --env KEY=VALUE      Non-secret variable applied to create, exec, or start (repeatable)
  --secret-env KEY     Secret variable name read from the environment (repeatable, no "=")
`;

const HELP_BY_TOPIC: Record<string, string> = {
  status: `Usage: kubik status [--check] [global flags]

Verifies credentials and Provider readiness and runs a dry Plan (kind "run") without creating a sandbox.
With --check, exits with code 1 when the environment is not ready.

Flags:
  --check      Exit non-zero when not ready
  --json       Emit JSON to stdout
`,
  providers: `Usage: kubik providers [global flags]

Lists Providers with health status, boot/exec latency, hourly USD price, Sandbox Sizes, image kind, and capabilities.
`,
  plan: `Usage: kubik plan <run|race|session> [command] [flags]

Runs a read-only Plan placement check. Exits 0 when plan.ok is true and 1 when plan.ok is false.

Flags:
  --provider <id>          Pin a Provider (${PROVIDER_IDS.join(", ")})
  --policy <policy>        Routing Policy (fastest, cheapest, failover_chain)
  --size <size>            Sandbox Size (small, medium, large, xlarge)
  --image <ref>            Custom Image reference (oci Providers)
  --runtime <runtime>      Runtime (bash, python, node)
  --require <caps>         Required capabilities, repeatable or comma-separated
  --providers <ids>        Providers for race plans, repeatable or comma-separated
  --timeout-seconds <n>    Timeout in seconds
  --ttl-seconds <n>        Requested Session TTL in seconds
  --byok                   Require Remote BYOK credentials for run or session plans (see below)
  --json                   Print structured Plan JSON to stdout

BYOK on plan: for kinds "run" and "session", configured Remote BYOK credentials
(KUBIK_BYOK_* or KUBIK_REMOTE_BYOK=true) are sent automatically. --byok asserts that
requirement explicitly and fails with no_credentials when none are configured. Race
plans never send BYOK credentials.`,
  run: `Usage: kubik run [flags] <command...>
       kubik run get <runId>
       kubik run kill <runId>

Executes an ephemeral Run. Streams stdout/stderr in human mode or JSONL events in --json mode.
Exits with the sandbox command exit code (1 on failed, killed, or timed_out Run).

Flags:
  --provider <id>          Pin a Provider (${PROVIDER_IDS.join(", ")})
  --policy <policy>        Routing Policy (fastest, cheapest, failover_chain)
  --size <size>            Sandbox Size (small, medium, large, xlarge)
  --runtime <runtime>      Runtime (bash, python, node)
  --require <caps>         Required capabilities, repeatable or comma-separated
  --timeout-seconds <n>    Command timeout in seconds
  --idempotency-key <key>  Idempotency key for safe retries
  --visibility <level>     Resource visibility (public, private)
  --no-wait                Submit and return immediately without waiting
  --wait-timeout-ms <n>    Max milliseconds to wait for completion
  --json                   Emit JSONL (started, log, summary) or a JSON object for get/kill

BYOK on run: configured Remote BYOK credentials (KUBIK_BYOK_* or KUBIK_REMOTE_BYOK=true)
are sent automatically, and the Run uses only the Providers they unlock. Kubik never
stores them, so --no-wait is rejected and output prints when the Run ends.

Use \`kubik run -- get ...\` to execute a shell command that begins with "get" or "kill".
`,
  race: `Usage: kubik race [flags] <command...>
       kubik race get <raceId>

Runs the same command on 2 to 4 distinct Providers in parallel and reports Fastest and Cheapest winners.

Flags:
  --providers <ids>        Comma-separated or repeatable Providers (2 to 4 required)
  --size <size>            Sandbox Size (small, medium, large, xlarge)
  --runtime <runtime>      Runtime (bash, python, node)
  --require <caps>         Required capabilities, repeatable or comma-separated
  --timeout-seconds <n>    Command timeout in seconds
  --idempotency-key <key>  Idempotency key for safe retries
  --visibility <level>     Resource visibility (public, private)
  --no-wait                Submit and return immediately without waiting
  --wait-timeout-ms <n>    Max milliseconds to wait for completion
  --json                   Emit JSON to stdout
`,
  session: SESSION_HELP,
};

/** Format human-readable help text for the root CLI or a specific command topic. */
export function formatHelp(topic?: string): string {
  const normalized = topic?.trim();
  if (!normalized) {
    return ROOT_HELP;
  }
  if (normalized === "session") {
    return SESSION_HELP;
  }
  if (normalized.startsWith("session ")) {
    const sub =
      normalized.slice("session ".length).trim().split(/\s+/)[0] ?? "";
    if (SESSION_SUBCOMMAND_SET.has(sub)) {
      return `Usage: kubik session ${sub} [flags] [args]\n\n${SESSION_SUBCOMMAND_DESCRIPTIONS[sub as SessionSubcommand]}\n\nGlobal flags:\n  --json, --mode <mode>, --base-url <url>, -h/--help\n`;
    }
    return SESSION_HELP;
  }
  const direct = HELP_BY_TOPIC[normalized];
  if (direct !== undefined) {
    return direct;
  }
  return ROOT_HELP;
}

const SESSION_SUBCOMMAND_DESCRIPTIONS: Record<SessionSubcommand, string> = {
  create:
    "Creates a stateful Session. Supports --provider, --policy, --size, --image, --require, --ttl, --visibility, --idempotency-key, --no-wait, --wait-timeout-ms, --env, and --secret-env.",
  list: "Lists Sessions. Supports --status (applied client side) and --limit.",
  get: "Fetches a Session by ID: kubik session get <sessionId>.",
  exec: "Runs a foreground command in a Session and exits with its exit code: kubik session exec <sessionId> <command...> (--cwd, --timeout-seconds, --env, --secret-env).",
  start:
    "Starts a detached Session Command: kubik session start <sessionId> <command...> (--cwd, --idempotency-key, --env, --secret-env).",
  cmd: "Manages a Session Command: kubik session cmd <get|wait|kill> <sessionId> <commandId> (wait supports --wait-timeout-ms).",
  preview:
    "Returns a Preview URL for a Session port: kubik session preview <sessionId> <port> (--access auto|public|signed, --ttl).",
  read: "Reads a file from a Session: kubik session read <sessionId> <path> (--out <localPath>, --max-bytes <n>).",
  write:
    "Writes a file to a Session: kubik session write <sessionId> <path> (--in <localPath>, or piped stdin, up to 25 MiB).",
  renew:
    "Renews a Session TTL: kubik session renew <sessionId> --ttl <seconds>.",
  close:
    "Closes and releases a Session cleanly: kubik session close <sessionId>.",
  kill: "Force-terminates a Session: kubik session kill <sessionId>.",
};
