/**
 * Built-binary self-check: spawns `dist/index.js` with the Node runtime in a
 * credential-free environment (zero `KUBIK_*` or Provider keys) and verifies
 * the machine-first contract: `--version`, `--help`, and the closed
 * `no_credentials` error envelope on stderr.
 */
import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const PKG_JSON_PATH = path.resolve(import.meta.dirname, "..", "package.json");
const BIN_PATH = path.resolve(import.meta.dirname, "..", "dist", "index.js");
const EXPECTED_VERSION = (
  JSON.parse(fs.readFileSync(PKG_JSON_PATH, "utf8")) as { version: string }
).version;

/** Provider credential env vars the CLI reads in Standalone mode. */
const PROVIDER_ENV_KEYS = [
  "DAYTONA_API_KEY",
  "BL_API_KEY",
  "BL_WORKSPACE",
  "BL_REGION",
  "INSTABOX_API_KEY",
  "BOXD_API_KEY",
  "BOXD_REGION",
  "LUXOR_API_KEY",
  "MODAL_TOKEN_ID",
  "MODAL_TOKEN_SECRET",
  "MODAL_ENVIRONMENT",
  "VERCEL_TOKEN",
  "VERCEL_TEAM_ID",
  "VERCEL_PROJECT_ID",
  "SPRITES_TOKEN",
  "ARCHIL_API_KEY",
  "ARCHIL_REGION",
  "BOAT_API_KEY",
  "KUBIK_DOCKER_ENABLED",
  "DOCKER_HOST",
  "KUBIK_DOCKER_IMAGE",
];

/** Copy of `process.env` with every `KUBIK_*` and Provider credential removed. */
function sanitizedEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    const name = key.toUpperCase();
    if (name.startsWith("KUBIK_") || PROVIDER_ENV_KEYS.includes(name)) {
      continue;
    }
    env[key] = value;
  }
  return env;
}

interface CliSpawnResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Run the built CLI with Node (the runtime `npx kubik` uses) and capture stdio. */
function runBuiltCli(
  args: string[],
  label: string,
  extraEnv?: NodeJS.ProcessEnv,
): CliSpawnResult {
  const result = spawnSync("node", [BIN_PATH, ...args], {
    encoding: "utf8",
    stdio: "pipe",
    env: { ...sanitizedEnv(), ...extraEnv },
  });
  if (result.error) {
    throw new Error(`${label} failed to spawn: ${result.error.message}`);
  }
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
  };
}

if (!fs.existsSync(BIN_PATH)) {
  throw new Error(
    `Missing built CLI entrypoint: ${BIN_PATH}. Run bun run cli:build first.`,
  );
}

// 1. `--version` prints the package version and exits 0.
const version = runBuiltCli(["--version"], "kubik --version");
assert.equal(version.status, 0, `--version stdout: ${version.stdout}`);
assert.equal(version.stdout.trim(), EXPECTED_VERSION);

// 2. `--help` exits 0 and lists every top-level command.
const help = runBuiltCli(["--help"], "kubik --help");
assert.equal(help.status, 0, `--help stderr: ${help.stderr}`);
const expectedCommands = [
  "status",
  "providers",
  "plan",
  "run",
  "race",
  "session",
];
for (const command of expectedCommands) {
  assert.ok(
    help.stdout.includes(command),
    `--help must list the "${command}" command`,
  );
}

// 3. `status --json` without credentials writes the closed error envelope to
//    stderr only and exits 1.
const status = runBuiltCli(["status", "--json"], "kubik status --json");
assert.equal(status.status, 1, `status --json stderr: ${status.stderr}`);
assert.equal(status.stdout, "");
const envelope = JSON.parse(status.stderr) as {
  ok: boolean;
  error: {
    code: string;
    message: string;
    httpStatus: number | null;
    retryable: boolean;
    hint: string;
  };
};
assert.equal(envelope.ok, false);
assert.equal(envelope.error.code, "no_credentials");
assert.equal(envelope.error.retryable, false);
assert.equal(envelope.error.httpStatus, null);
assert.equal(typeof envelope.error.message, "string");
assert.equal(typeof envelope.error.hint, "string");

const docker = runBuiltCli(
  ["plan", "run", "--provider", "docker", "--json"],
  "kubik plan run --provider docker --json",
  { KUBIK_DOCKER_ENABLED: "1" },
);
assert.equal(docker.status, 0, docker.stderr);
const plan = JSON.parse(docker.stdout);
assert.equal(plan.ok, true);
assert.equal(plan.placement.providerId, "docker");
assert.equal(plan.estimatedCostUsd, 0);

console.error("CLI smoke test passed");
