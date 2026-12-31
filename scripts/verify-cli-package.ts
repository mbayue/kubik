import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertCleanSdkDist } from "./sdkDistCheck.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SDK_DIR = path.join(REPO_ROOT, "packages/sdk");
const SDK_DIST = path.join(SDK_DIR, "dist");
const CLI_DIR = path.join(REPO_ROOT, "packages/cli");
const CLI_DIST = path.join(CLI_DIR, "dist");
const TSC_BIN = path.join(REPO_ROOT, "node_modules/typescript/lib/tsc.js");

const OPTIONAL_PEERS = [
  "@daytonaio/sdk",
  "@insforge/instabox-sdk",
  "@blaxel/core",
  "@boxd-sh/sdk",
  "@luxorai/sandbox",
  "modal",
  "@vercel/sandbox",
  "disk",
];

/** Provider credential env vars the CLI reads in Standalone mode. */
const PROVIDER_CREDENTIAL_ENV_KEYS = [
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
  "BOAT_API_KEY",
  "SMOL_CLOUD_TOKEN",
  "ARCHIL_REGION",
  "KUBIK_DOCKER_ENABLED",
  "DOCKER_HOST",
  "KUBIK_DOCKER_IMAGE",
];

function sanitizedChildEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toLowerCase().replace(/-/g, "_") === "npm_config_dry_run") {
      continue;
    }
    env[key] = value;
  }
  return env;
}

/** Environment for spawned `kubik` runs: no `KUBIK_*` and no Provider credentials. */
function credentialFreeEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(sanitizedChildEnv())) {
    const name = key.toUpperCase();
    if (
      name.startsWith("KUBIK_") ||
      PROVIDER_CREDENTIAL_ENV_KEYS.includes(name)
    ) {
      continue;
    }
    env[key] = value;
  }
  return env;
}

function runCommand(
  cmd: string,
  args: string[],
  cwd: string,
  label: string,
  input?: string,
): string {
  const useShell = process.platform === "win32" && cmd === "npm";
  const result = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
    shell: useShell,
    input,
    env: sanitizedChildEnv(),
  });
  if (result.error) {
    throw new Error(`${label} failed to spawn: ${result.error.message}`);
  }
  if (result.status !== 0) {
    const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`.trim();
    throw new Error(`${label} exited ${result.status}:\n${output}`);
  }
  return (result.stdout ?? "").trim();
}

interface InstalledCliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Spawn the installed `kubik` bin with Node and a credential-free environment. */
function runInstalledCli(
  binPath: string,
  cwd: string,
  args: string[],
  label: string,
  extraEnv?: NodeJS.ProcessEnv,
): InstalledCliResult {
  const result = spawnSync("node", [binPath, ...args], {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
    env: { ...credentialFreeEnv(), ...extraEnv },
  });
  if (result.error) {
    throw new Error(`${label} failed to spawn: ${result.error.message}`);
  }
  return {
    status: result.status,
    stdout: (result.stdout ?? "").trim(),
    stderr: result.stderr ?? "",
  };
}

if (!fs.existsSync(SDK_DIST)) {
  throw new Error(
    `Missing built SDK dist directory: ${SDK_DIST}. Run bun run sdk:build first.`,
  );
}
if (!fs.existsSync(CLI_DIST)) {
  throw new Error(
    `Missing built CLI dist directory: ${CLI_DIST}. Run bun run cli:build first.`,
  );
}

assertCleanSdkDist(SDK_DIST);
assertCleanSdkDist(CLI_DIST);

const binEntry = path.join(CLI_DIST, "index.js");
assert.equal(
  fs.existsSync(binEntry),
  true,
  `Missing built CLI entrypoint: ${binEntry}`,
);
const binContent = fs.readFileSync(binEntry, "utf8");
assert.equal(
  binContent.startsWith("#!/usr/bin/env node"),
  true,
  "packages/cli/dist/index.js must begin with #!/usr/bin/env node",
);

const cliVersion = (
  JSON.parse(fs.readFileSync(path.join(CLI_DIR, "package.json"), "utf8")) as {
    version: string;
  }
).version;

const npmCmd = "npm";
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "kubik-cli-verify-"));

try {
  runCommand(
    npmCmd,
    ["pack", "--pack-destination", tmpRoot],
    SDK_DIR,
    "npm pack sdk",
  );
  runCommand(
    npmCmd,
    ["pack", "--pack-destination", tmpRoot],
    CLI_DIR,
    "npm pack cli",
  );

  const packed = fs.readdirSync(tmpRoot);
  const sdkTarball = packed.find((f) => /^kubik-dev-sdk-.*\.tgz$/.test(f));
  const cliTarball = packed.find((f) => /^kubik-dev-cli-.*\.tgz$/.test(f));
  assert.ok(sdkTarball, `Missing @kubik-dev/sdk tarball in ${tmpRoot}`);
  assert.ok(cliTarball, `Missing @kubik-dev/cli tarball in ${tmpRoot}`);

  const consumerDir = path.join(tmpRoot, "consumer");
  fs.mkdirSync(consumerDir, { recursive: true });
  fs.writeFileSync(
    path.join(consumerDir, "package.json"),
    JSON.stringify(
      {
        name: "kubik-cli-cleanroom-consumer",
        private: true,
        type: "module",
      },
      null,
      2,
    ),
  );

  runCommand(
    npmCmd,
    [
      "install",
      "--no-audit",
      "--no-fund",
      "--omit=optional",
      "@types/node@^24",
      path.join(tmpRoot, sdkTarball),
      path.join(tmpRoot, cliTarball),
    ],
    consumerDir,
    "npm install cleanroom tarballs",
  );

  for (const peerPkg of OPTIONAL_PEERS) {
    const peerDir = path.join(consumerDir, "node_modules", peerPkg);
    assert.equal(
      fs.existsSync(peerDir),
      false,
      `Expected clean-room consumer node_modules to exclude optional peer ${peerPkg}`,
    );
  }

  const esmScript = `
import assert from "node:assert/strict";
const mod = await import("@kubik-dev/cli");
assert.equal(typeof mod.runCli, "function");
assert.equal(mod.CLI_VERSION, ${JSON.stringify(cliVersion)});
assert.equal(mod.CLI_NAME, "kubik");
assert.equal(typeof mod.resolveCliConfig, "function");
assert.equal(typeof mod.parseCliArgs, "function");
assert.equal(typeof mod.CliError, "function");
assert.equal(typeof mod.toCliError, "function");
assert.equal(typeof mod.redactSensitiveText, "function");

const cfg = mod.resolveCliConfig({ KUBIK_API_KEY: "kbk_cleanroom" });
assert.equal(cfg.mode, "remote");
assert.equal(cfg.baseUrl, "https://api.kubik.my.id");

const parsed = mod.parseCliArgs(["run", "--json", "--", "echo", "hi"]);
assert.equal(parsed.command, "run");
assert.equal(parsed.json, true);
assert.equal(parsed.commandText, "echo hi");

const standalone = mod.resolveCliConfig({ DAYTONA_API_KEY: "dtn_cleanroom" });
assert.equal(standalone.mode, "standalone");
console.log("Clean-room CLI ESM OK");
`;
  fs.writeFileSync(path.join(consumerDir, "smoke.mjs"), esmScript);
  const esmOut = runCommand(
    "node",
    ["smoke.mjs"],
    consumerDir,
    "Node ESM clean-room CLI smoke",
  );
  // Importing the package must be side-effect free: if `main()` ran, the root
  // help text would pollute stdout ahead of the sentinel line.
  assert.equal(
    esmOut,
    "Clean-room CLI ESM OK",
    "import(@kubik-dev/cli) must not run main() as a side effect",
  );

  // Execute the installed `kubik` bin exactly like an agent would.
  const installedBin = path.join(
    consumerDir,
    "node_modules",
    "@kubik-dev",
    "cli",
    "dist",
    "index.js",
  );
  assert.equal(
    fs.existsSync(installedBin),
    true,
    `Missing installed kubik bin: ${installedBin}`,
  );

  const version = runInstalledCli(
    installedBin,
    consumerDir,
    ["--version"],
    "Installed kubik --version",
  );
  assert.equal(version.status, 0, `kubik --version stderr: ${version.stderr}`);
  assert.equal(version.stdout, cliVersion);

  const help = runInstalledCli(
    installedBin,
    consumerDir,
    ["--help"],
    "Installed kubik --help",
  );
  assert.equal(help.status, 0, `kubik --help stderr: ${help.stderr}`);
  for (const command of [
    "status",
    "providers",
    "plan",
    "run",
    "race",
    "session",
  ]) {
    assert.ok(
      help.stdout.includes(command),
      `Installed kubik --help must list the "${command}" command`,
    );
  }

  const status = runInstalledCli(
    installedBin,
    consumerDir,
    ["status", "--json"],
    "Installed kubik status --json",
  );
  assert.equal(
    status.status,
    1,
    `kubik status --json stderr: ${status.stderr}`,
  );
  assert.equal(status.stdout, "");
  const envelope = JSON.parse(status.stderr) as {
    ok: boolean;
    error: { code: string; retryable: boolean; hint: string };
  };
  assert.equal(envelope.ok, false);
  assert.equal(envelope.error.code, "no_credentials");
  assert.equal(envelope.error.retryable, false);
  assert.equal(typeof envelope.error.hint, "string");

  const docker = runInstalledCli(
    installedBin,
    consumerDir,
    ["providers"],
    "Installed kubik providers with Docker only",
    { KUBIK_DOCKER_ENABLED: "true" },
  );
  assert.equal(docker.status, 0, docker.stderr);
  assert.match(docker.stdout, /docker\s+local\s+healthy/);
  assert.ok(docker.stdout.includes("local container (not a VM)"));

  const tsConsumer = `
import {
  CLI_NAME,
  CLI_VERSION,
  redactSensitiveText,
  resolveCliConfig,
  parseCliArgs,
  runCli,
  toCliError,
  CliError,
  type CliEnvMap,
  type CliErrorCode,
  type CliErrorEnvelope,
  type CliIo,
  type CliRuntimeConfig,
  type KubikCliMode,
  type ParsedCliArgs,
} from "@kubik-dev/cli";
import { createKubikClient, type KubikClient } from "@kubik-dev/sdk";

export async function verifyCliConsumerTypes(): Promise<number> {
  const env: CliEnvMap = { KUBIK_API_KEY: "kbk_types" };
  const config: CliRuntimeConfig = resolveCliConfig(env);
  const mode: KubikCliMode = config.mode;
  const parsed: ParsedCliArgs = parseCliArgs(["run", "--json", "--", "echo", "hi"]);
  const client: KubikClient = createKubikClient({
    baseUrl: config.baseUrl,
    apiKey: "kbk_types",
  });
  const code: CliErrorCode = "no_credentials";
  const envelope: CliErrorEnvelope = toCliError(
    new CliError(code, "clean room type check"),
  );
  const io: CliIo = {
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
    isTTY: false,
    env,
  };
  void [
    CLI_NAME,
    CLI_VERSION,
    mode,
    parsed,
    client,
    envelope,
    redactSensitiveText("Bearer kbk_types"),
  ];
  return runCli(["--version"], io);
}
`;
  fs.writeFileSync(path.join(consumerDir, "consumer.ts"), tsConsumer);

  const nodeNextConfig = {
    compilerOptions: {
      target: "ES2022",
      lib: ["ES2022", "ESNext.Disposable", "DOM"],
      types: ["node"],
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      skipLibCheck: false,
      noEmit: true,
    },
    files: ["consumer.ts"],
  };
  const bundlerConfig = {
    compilerOptions: {
      target: "ES2022",
      lib: ["ES2022", "ESNext.Disposable", "DOM"],
      types: ["node"],
      module: "ESNext",
      moduleResolution: "Bundler",
      strict: true,
      skipLibCheck: false,
      noEmit: true,
    },
    files: ["consumer.ts"],
  };

  fs.writeFileSync(
    path.join(consumerDir, "tsconfig.nodenext.json"),
    JSON.stringify(nodeNextConfig, null, 2),
  );
  fs.writeFileSync(
    path.join(consumerDir, "tsconfig.bundler.json"),
    JSON.stringify(bundlerConfig, null, 2),
  );

  runCommand(
    "node",
    [TSC_BIN, "-p", "tsconfig.nodenext.json"],
    consumerDir,
    "tsc NodeNext CLI consumer check",
  );
  runCommand(
    "node",
    [TSC_BIN, "-p", "tsconfig.bundler.json"],
    consumerDir,
    "tsc Bundler CLI consumer check",
  );

  console.log(
    `verify-cli-package OK: ${cliTarball}, ${esmOut}, installed kubik bin passed --version, --help, status --json (no_credentials), and Docker-only providers, tsc --skipLibCheck false (NodeNext + Bundler) passed.`,
  );
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
