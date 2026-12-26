/**
 * Session `env` and `secrets` validation, guest-file helpers, and command
 * wrapping shared by the Remote and Standalone SDK clients.
 *
 * Secret values are only ever handled in memory or written into the guest
 * sandbox under `/tmp/.kubik` with `0700`/`0600` permissions. They are never
 * included in error messages, `SessionInfo`, `SessionCommandInfo`, or stored
 * client state: only variable names and a SHA-256 payload hash are persisted.
 *
 * Zero runtime dependencies: only standard JS and Web APIs (`TextEncoder`,
 * `TextDecoder`, `crypto.subtle`), so this module runs unchanged in Node,
 * Convex V8, Cloudflare Workers, and browsers.
 */

import { KubikError } from "../errors.js";
import type { SessionSandboxHandle } from "./adapter.js";
import { redactStreamText } from "./streamRedactor.js";

/** Maximum combined number of `env` + `secrets` variables per payload. */
export const MAX_SESSION_ENV_VARS = 64;

/** Maximum combined UTF-8 byte size of all variable names and values. */
export const MAX_SESSION_ENV_BYTES = 65_536;

/** Guest directory holding session env files, created `0700`. */
export const SESSION_ENV_DIR = "/tmp/.kubik";

/** Guest file with POSIX `export` entries for every session variable. */
export const SESSION_ENV_FILE = "/tmp/.kubik/env.sh";

/** Guest file listing only the session secret names (sorted JSON array). */
export const SESSION_SECRET_NAMES_FILE = "/tmp/.kubik/secret-names.json";

/** Timeout for the short guest shell commands that manage env files. */
const SESSION_ENV_EXEC_TIMEOUT_SECONDS = 30;

/**
 * Read cap for guest env files. Seven times the maximum payload size: the
 * guest rendering of a legal 64 KiB payload can reach 4x bytes in `env.sh`
 * (100% single quotes become `'\''`) and 6x bytes in the per-command JSON
 * file (control characters become `\u00xx`), so `readFile` never overflows
 * and silently disables secret recovery.
 */
const SESSION_ENV_READ_CAP_BYTES = MAX_SESSION_ENV_BYTES * 7;

/** A validated string map of environment variable names to values. */
export type EnvRecord = Record<string, string>;

/** Result of validating a session `env`/`secrets` payload. */
export interface ValidatedEnvPayload {
  /** Validated non-secret variables, present only when non-empty. */
  env?: EnvRecord;
  /** Validated secret variables, present only when non-empty. */
  secrets?: EnvRecord;
  /** Sorted names of the non-secret variables. */
  envNames: string[];
  /** Sorted names of the secret variables. */
  secretNames: string[];
  /** Combined UTF-8 byte count of every name and value. */
  totalBytes: number;
}

export type ParseSessionEnvResult =
  { ok: true; value: ValidatedEnvPayload } | { ok: false; message: string };

const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Reserved names that would hijack shell or loader behavior when exported. */
const RESERVED_ENV_NAMES: ReadonlySet<string> = new Set([
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "LD_DEBUG",
  "BASH_ENV",
  "ENV",
  "IFS",
  "SHELLOPTS",
  "BASHOPTS",
  "PROMPT_COMMAND",
  "CDPATH",
  "GLOBIGNORE",
  "FPATH",
  "ZDOTDIR",
  // Prototype-pollution hazards: matched by the name pattern, but assigning
  // them through a plain record would invoke setters or drop the key.
  "__proto__",
  "constructor",
  "prototype",
]);

/** Reserved name prefixes covering loader overrides and Kubik internals. */
const RESERVED_ENV_PREFIXES: readonly string[] = ["DYLD_", "KUBIK_"];

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

function isReservedEnvName(name: string): boolean {
  return (
    RESERVED_ENV_NAMES.has(name) ||
    RESERVED_ENV_PREFIXES.some((prefix) => name.startsWith(prefix))
  );
}

function validateEnvRecord(
  input: unknown,
  label: "env" | "secrets",
): { ok: true; value: EnvRecord } | { ok: false; message: string } {
  if (input === undefined) {
    return { ok: true, value: {} };
  }
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return {
      ok: false,
      message: `"${label}" must be a plain object mapping variable names to string values`,
    };
  }
  // Strictly plain objects only: class instances (Date, Map, RegExp, ...) are
  // rejected even when their own enumerable entries look acceptable.
  const proto = Object.getPrototypeOf(input);
  if (proto !== Object.prototype && proto !== null) {
    return {
      ok: false,
      message: `"${label}" must be a plain object mapping variable names to string values`,
    };
  }
  const record: EnvRecord = {};
  for (const [name, value] of Object.entries(input)) {
    if (!ENV_NAME_PATTERN.test(name)) {
      return {
        ok: false,
        message: `Invalid ${label} variable name "${name}": names must match ${ENV_NAME_PATTERN.source}`,
      };
    }
    if (isReservedEnvName(name)) {
      return {
        ok: false,
        message: `Environment variable name "${name}" is reserved and cannot be set`,
      };
    }
    if (typeof value !== "string") {
      return {
        ok: false,
        message: `${label} variable "${name}" must have a string value`,
      };
    }
    if (value.includes("\0")) {
      return {
        ok: false,
        message: `${label} variable "${name}" must not contain NUL bytes`,
      };
    }
    // defineProperty never invokes inherited setters, so a reserved-looking
    // name can never mutate a prototype or be silently dropped.
    Object.defineProperty(record, name, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  }
  return { ok: true, value: record };
}

/**
 * Validates a session `env`/`secrets` payload.
 *
 * Error messages name only the offending variable or the violated count or
 * byte limit; secret values never appear in any message.
 */
export function parseSessionEnvPayload(
  envInput: unknown,
  secretsInput: unknown,
): ParseSessionEnvResult {
  const envResult = validateEnvRecord(envInput, "env");
  if (!envResult.ok) {
    return envResult;
  }
  const secretsResult = validateEnvRecord(secretsInput, "secrets");
  if (!secretsResult.ok) {
    return secretsResult;
  }

  const env = envResult.value;
  const secrets = secretsResult.value;

  for (const name of Object.keys(secrets)) {
    if (Object.prototype.hasOwnProperty.call(env, name)) {
      return {
        ok: false,
        message: `Variable "${name}" is present in both env and secrets; pass it only once`,
      };
    }
  }

  const envNames = Object.keys(env).sort();
  const secretNames = Object.keys(secrets).sort();
  const totalVars = envNames.length + secretNames.length;
  if (totalVars > MAX_SESSION_ENV_VARS) {
    return {
      ok: false,
      message: `Too many environment variables: ${totalVars} given, at most ${MAX_SESSION_ENV_VARS} allowed across env and secrets`,
    };
  }

  let totalBytes = 0;
  for (const name of envNames) {
    totalBytes += utf8ByteLength(name) + utf8ByteLength(env[name]);
  }
  for (const name of secretNames) {
    totalBytes += utf8ByteLength(name) + utf8ByteLength(secrets[name]);
  }
  if (totalBytes > MAX_SESSION_ENV_BYTES) {
    return {
      ok: false,
      message: `Environment payload totals ${totalBytes} bytes, exceeding the ${MAX_SESSION_ENV_BYTES} byte limit`,
    };
  }

  return {
    ok: true,
    value: {
      ...(envNames.length > 0 ? { env } : {}),
      ...(secretNames.length > 0 ? { secrets } : {}),
      envNames,
      secretNames,
      totalBytes,
    },
  };
}

function sortedEntries(record: EnvRecord | undefined): Array<[string, string]> {
  return Object.entries(record ?? {}).sort(([a], [b]) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
}

/**
 * Hashes a session `env`/`secrets` payload with SHA-256 over the canonical
 * sorted JSON form, so key order does not affect the digest. Returns
 * `undefined` when both records are empty. Uses Web Crypto only.
 */
export async function hashSessionEnvPayload(payload: {
  env?: EnvRecord;
  secrets?: EnvRecord;
}): Promise<string | undefined> {
  const envEntries = sortedEntries(payload.env);
  const secretEntries = sortedEntries(payload.secrets);
  if (envEntries.length === 0 && secretEntries.length === 0) {
    return undefined;
  }
  const canonical = JSON.stringify({
    env: envEntries,
    secrets: secretEntries,
  });
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    utf8Encoder.encode(canonical),
  );
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/**
 * Renders one value as a POSIX single-quoted literal. Embedded single quotes
 * become `'\''` so newlines, `$`, backticks, spaces, and UTF-8 bytes survive
 * verbatim when the shell sources the file.
 */
export function posixSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

/** Renders `export NAME='value'` lines sorted by variable name. */
export function renderPosixEnvExports(entries: EnvRecord): string {
  let script = "";
  for (const [name, value] of sortedEntries(entries)) {
    script += `export ${name}=${posixSingleQuote(value)}\n`;
  }
  return script;
}

/**
 * Parses `export NAME='value'` lines back into a record. A single-quote state
 * machine handles multiline values and `'\''` escape sequences, so values
 * containing newlines or single quotes round-trip exactly. Malformed input
 * degrades gracefully: parsing stops at the first unreadable entry.
 */
export function parsePosixEnvExports(script: string): EnvRecord {
  const entries: EnvRecord = {};
  let index = 0;
  const length = script.length;

  while (index < length) {
    // Skip whitespace between entries.
    while (
      index < length &&
      (script[index] === "\n" ||
        script[index] === "\r" ||
        script[index] === " " ||
        script[index] === "\t")
    ) {
      index += 1;
    }
    if (index >= length) {
      break;
    }

    // Require the `export` keyword followed by whitespace; otherwise skip the line.
    if (
      !script.startsWith("export", index) ||
      (script[index + 6] !== " " && script[index + 6] !== "\t")
    ) {
      const newline = script.indexOf("\n", index);
      if (newline === -1) {
        break;
      }
      index = newline + 1;
      continue;
    }
    index += 6;
    while (
      index < length &&
      (script[index] === " " || script[index] === "\t")
    ) {
      index += 1;
    }

    // Parse the variable name up to `=`.
    const nameStart = index;
    while (
      index < length &&
      script[index] !== "=" &&
      script[index] !== "\n" &&
      script[index] !== "\r"
    ) {
      index += 1;
    }
    if (index >= length || script[index] !== "=") {
      break;
    }
    const name = script.slice(nameStart, index);
    index += 1;
    while (
      index < length &&
      (script[index] === " " || script[index] === "\t")
    ) {
      index += 1;
    }

    // Parse the value: adjacent single-quoted segments joined by `\'` escapes.
    let value = "";
    let inQuote = false;
    while (index < length) {
      const char = script[index];
      if (inQuote) {
        if (char === "'") {
          inQuote = false;
          index += 1;
        } else {
          value += char;
          index += 1;
        }
      } else if (char === "'") {
        inQuote = true;
        index += 1;
      } else if (
        char === "\\" &&
        index + 1 < length &&
        script[index + 1] === "'"
      ) {
        value += "'";
        index += 2;
      } else {
        // Unquoted content ends the entry; the outer loop resyncs on the next line.
        break;
      }
    }
    if (!ENV_NAME_PATTERN.test(name)) {
      break;
    }
    entries[name] = value;
  }
  return entries;
}

/**
 * Prepends session env loading and per-command exports to a command.
 *
 * When `loadSessionEnv` is set, the wrapper sources `/tmp/.kubik/env.sh` when
 * readable, then applies per-command `env` exports followed by `secrets`
 * exports (each sorted by name), then the original command. Runs in the same
 * shell, so positional parameters, `cwd`, and the exit code are preserved. With
 * no session env and no per-command entries the command is returned unchanged.
 */
export function wrapCommandWithEnv(
  command: string,
  opts: {
    loadSessionEnv?: boolean;
    env?: EnvRecord;
    secrets?: EnvRecord;
  },
): string {
  const hasEnv = Object.keys(opts.env ?? {}).length > 0;
  const hasSecrets = Object.keys(opts.secrets ?? {}).length > 0;
  if (!opts.loadSessionEnv && !hasEnv && !hasSecrets) {
    return command;
  }
  let wrapped = "";
  if (opts.loadSessionEnv) {
    wrapped += `[ -r '${SESSION_ENV_FILE}' ] && . '${SESSION_ENV_FILE}'\n`;
  }
  if (hasEnv) {
    wrapped += renderPosixEnvExports(opts.env ?? {});
  }
  if (hasSecrets) {
    wrapped += renderPosixEnvExports(opts.secrets ?? {});
  }
  return wrapped + command;
}

/**
 * Returns the guest path of the per-command secrets file for a detached
 * command, sanitizing `commandId` to `[A-Za-z0-9_-]` so it cannot traverse.
 */
export function detachedCommandSecretsFile(commandId: string): string {
  const safe = commandId.replace(/[^A-Za-z0-9_-]/g, "_");
  return `${SESSION_ENV_DIR}/cmd-${safe}.secrets.json`;
}

/**
 * Runs one guest shell command managing the env files and throws unless it
 * exits `0`, so a silently failed `mkdir`/`chmod` can never leave the secret
 * files world-readable. Messages describe the failed step and its exit code
 * only; they never contain secret values.
 */
async function execGuestCommand(
  handle: SessionSandboxHandle,
  command: string,
  step: string,
): Promise<void> {
  const result = await handle.exec(command, {
    timeoutSeconds: SESSION_ENV_EXEC_TIMEOUT_SECONDS,
  });
  if (result.exitCode !== 0) {
    throw new Error(`${step} failed with exit code ${result.exitCode}`);
  }
}

/**
 * Writes the session env files into the guest sandbox: `0700` directory,
 * `0600` `env.sh` with every variable, and `0600` `secret-names.json` listing
 * only the secret names. The `0700` directory permission is re-applied after
 * the writes because adapters whose `writeFile` creates parent folders with
 * `0755` (Daytona) would otherwise leave `/tmp/.kubik` world-readable. No-op
 * when the payload has no variables.
 */
export async function writeSessionEnvToSandbox(
  handle: SessionSandboxHandle,
  payload: ValidatedEnvPayload,
): Promise<void> {
  if (payload.envNames.length === 0 && payload.secretNames.length === 0) {
    return;
  }
  await execGuestCommand(
    handle,
    `mkdir -p '${SESSION_ENV_DIR}' && chmod 700 '${SESSION_ENV_DIR}'`,
    "Creating the session env directory",
  );
  const allEntries: EnvRecord = {
    ...(payload.env ?? {}),
    ...(payload.secrets ?? {}),
  };
  await handle.writeFile(
    SESSION_ENV_FILE,
    utf8Encoder.encode(renderPosixEnvExports(allEntries)),
  );
  const chmodTargets = [SESSION_ENV_FILE];
  if (payload.secretNames.length > 0) {
    await handle.writeFile(
      SESSION_SECRET_NAMES_FILE,
      utf8Encoder.encode(JSON.stringify(payload.secretNames)),
    );
    chmodTargets.push(SESSION_SECRET_NAMES_FILE);
  }
  await execGuestCommand(
    handle,
    `chmod 700 '${SESSION_ENV_DIR}' && chmod 600 ${chmodTargets
      .map((path) => `'${path}'`)
      .join(" ")}`,
    "Restricting session env file permissions",
  );
}

/**
 * Writes per-command secrets for a detached command to
 * `/tmp/.kubik/cmd-<safe>.secrets.json` (`0600` inside the `0700` directory)
 * so later polls can recover the values in memory for stream redaction. The
 * directory permission is re-applied after the write because adapters whose
 * `writeFile` creates parent folders with `0755` (Daytona) would otherwise
 * leave `/tmp/.kubik` world-readable.
 */
export async function writeDetachedCommandSecretsToSandbox(
  handle: SessionSandboxHandle,
  commandId: string,
  secrets: EnvRecord,
): Promise<void> {
  if (Object.keys(secrets).length === 0) {
    return;
  }
  await execGuestCommand(
    handle,
    `mkdir -p '${SESSION_ENV_DIR}' && chmod 700 '${SESSION_ENV_DIR}'`,
    "Creating the session env directory",
  );
  const file = detachedCommandSecretsFile(commandId);
  await handle.writeFile(file, utf8Encoder.encode(JSON.stringify(secrets)));
  await execGuestCommand(
    handle,
    `chmod 700 '${SESSION_ENV_DIR}' && chmod 600 '${file}'`,
    "Restricting detached command secrets file permissions",
  );
}

/** Best-effort removal of a detached command's secrets file; errors are swallowed. */
export async function cleanupDetachedCommandSecrets(
  handle: SessionSandboxHandle,
  commandId: string,
): Promise<void> {
  try {
    await handle.exec(`rm -f '${detachedCommandSecretsFile(commandId)}'`, {
      timeoutSeconds: SESSION_ENV_EXEC_TIMEOUT_SECONDS,
    });
  } catch {
    // Best-effort cleanup only.
  }
}

/**
 * Recovers secret values from the guest env files into memory for stream
 * redaction. Reads `secret-names.json` and `env.sh`, plus the per-command
 * secrets file when `opts.readCommandSecrets` and `opts.commandId` are set.
 * Returns deduplicated non-empty values, or `[]` when files are missing or
 * unreadable (for example when user code deleted `/tmp/.kubik`).
 */
export async function recoverSessionSecrets(
  handle: SessionSandboxHandle,
  opts?: { commandId?: string; readCommandSecrets?: boolean },
): Promise<string[]> {
  const secrets = new Set<string>();
  try {
    const namesRaw = utf8Decoder.decode(
      await handle.readFile(
        SESSION_SECRET_NAMES_FILE,
        SESSION_ENV_READ_CAP_BYTES,
      ),
    );
    const names: unknown = JSON.parse(namesRaw);
    const script = utf8Decoder.decode(
      await handle.readFile(SESSION_ENV_FILE, SESSION_ENV_READ_CAP_BYTES),
    );
    const parsed = parsePosixEnvExports(script);
    if (Array.isArray(names)) {
      for (const name of names) {
        if (typeof name !== "string") {
          continue;
        }
        const value = parsed[name];
        if (typeof value === "string" && value.length > 0) {
          secrets.add(value);
        }
      }
    }
  } catch {
    // Missing or unreadable guest files degrade gracefully.
  }

  if (opts?.readCommandSecrets && opts.commandId) {
    try {
      const raw = utf8Decoder.decode(
        await handle.readFile(
          detachedCommandSecretsFile(opts.commandId),
          SESSION_ENV_READ_CAP_BYTES,
        ),
      );
      const parsed: unknown = JSON.parse(raw);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        for (const value of Object.values(parsed)) {
          if (typeof value === "string" && value.length > 0) {
            secrets.add(value);
          }
        }
      }
    } catch {
      // Best-effort recovery only.
    }
  }
  return [...secrets];
}

/**
 * Returns a copy of `value` with every string inside it (at any nesting depth
 * of plain objects and arrays) scrubbed of the given secret values. Objects
 * are rebuilt with `Object.defineProperty` so inherited setters can never drop
 * keys or mutate prototypes. The original value is returned when no string
 * changed.
 */
export function scrubSecretStrings(
  value: unknown,
  extraSecrets: readonly string[],
  seen = new WeakSet<object>(),
): unknown {
  if (typeof value === "string") {
    return redactStreamText(value, { extraSecrets });
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      let changed = false;
      const scrubbed = value.map((item) => {
        const next = scrubSecretStrings(item, extraSecrets, seen);
        changed = changed || next !== item;
        return next;
      });
      return changed ? scrubbed : value;
    }
    let changed = false;
    const scrubbed: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      const next = scrubSecretStrings(item, extraSecrets, seen);
      changed = changed || next !== item;
      Object.defineProperty(scrubbed, key, {
        value: next,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    return changed ? scrubbed : value;
  } finally {
    seen.delete(value);
  }
}

/**
 * Returns a copy of `error` whose message and every string inside
 * `error.details` are scrubbed of every known secret value, or the same error
 * instance when nothing changed.
 */
export function scrubKubikError(
  error: KubikError,
  extraSecrets: readonly string[],
): KubikError {
  if (extraSecrets.length === 0) {
    return error;
  }
  const scrubbed = redactStreamText(error.message, { extraSecrets });
  const scrubbedDetails =
    error.details === undefined
      ? undefined
      : (scrubSecretStrings(error.details, extraSecrets) as Record<
          string,
          unknown
        >);
  if (scrubbed === error.message && scrubbedDetails === error.details) {
    return error;
  }
  return new KubikError(
    error.status,
    error.code,
    scrubbed,
    error.retryable,
    scrubbedDetails,
  );
}
