import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { assertCleanSdkDist } from "./sdkDistCheck.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SDK_DIR = path.join(REPO_ROOT, "packages/sdk");
const SDK_DIST = path.join(SDK_DIR, "dist");
const MCP_DIR = path.join(REPO_ROOT, "packages/mcp");
const MCP_DIST = path.join(MCP_DIR, "dist");
const TSC_BIN = path.join(REPO_ROOT, "node_modules/typescript/lib/tsc.js");

const OPTIONAL_PEERS = [
  "@daytonaio/sdk",
  "@blaxel/core",
  "@insforge/instabox-sdk",
  "@boxd-sh/sdk",
  "@luxorai/sandbox",
  "modal",
  "@vercel/sandbox",
  "disk",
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

function runCommand(
  cmd: string,
  args: string[],
  cwd: string,
  label: string,
  input?: string,
  extraEnv?: NodeJS.ProcessEnv,
): string {
  const useShell = process.platform === "win32" && cmd === "npm";
  const result = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
    shell: useShell,
    input,
    env: { ...sanitizedChildEnv(), ...extraEnv },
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

if (!fs.existsSync(SDK_DIST)) {
  throw new Error(
    `Missing built SDK dist directory: ${SDK_DIST}. Run bun run sdk:build first.`,
  );
}
if (!fs.existsSync(MCP_DIST)) {
  throw new Error(
    `Missing built MCP dist directory: ${MCP_DIST}. Run bun run mcp:build first.`,
  );
}

assertCleanSdkDist(SDK_DIST);
assertCleanSdkDist(MCP_DIST);

const binEntry = path.join(MCP_DIST, "index.js");
assert.equal(
  fs.existsSync(binEntry),
  true,
  `Missing built MCP CLI entrypoint: ${binEntry}`,
);
const binContent = fs.readFileSync(binEntry, "utf8");
assert.equal(
  binContent.startsWith("#!/usr/bin/env node"),
  true,
  "packages/mcp/dist/index.js must begin with #!/usr/bin/env node",
);

const npmCmd = "npm";
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "kubik-mcp-verify-"));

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
    MCP_DIR,
    "npm pack mcp",
  );

  const packed = fs.readdirSync(tmpRoot);
  const sdkTarball = packed.find((f) => /^kubik-dev-sdk-.*\.tgz$/.test(f));
  const mcpTarball = packed.find((f) => /^kubik-dev-mcp-.*\.tgz$/.test(f));
  assert.ok(sdkTarball, `Missing @kubik-dev/sdk tarball in ${tmpRoot}`);
  assert.ok(mcpTarball, `Missing @kubik-dev/mcp tarball in ${tmpRoot}`);

  const consumerDir = path.join(tmpRoot, "consumer");
  fs.mkdirSync(consumerDir, { recursive: true });
  fs.writeFileSync(
    path.join(consumerDir, "package.json"),
    JSON.stringify(
      {
        name: "kubik-mcp-cleanroom-consumer",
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
      "@types/node@^24",
      path.join(tmpRoot, sdkTarball),
      path.join(tmpRoot, mcpTarball),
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
import { createConfiguredKubikClient, createKubikMcpServer, resolveMcpConfig, SERVER_NAME } from "@kubik-dev/mcp";
import { createKubikMcpServer as createFromSubpath } from "@kubik-dev/mcp/server";
import { createKubikHttpApp } from "@kubik-dev/mcp/http";

assert.equal(SERVER_NAME, "kubik-mcp-server");
assert.equal(typeof createKubikMcpServer, "function");
assert.equal(createKubikMcpServer, createFromSubpath);
assert.equal(typeof createKubikHttpApp, "function");

const cfg = resolveMcpConfig({ KUBIK_API_KEY: "kbk_cleanroom" });
assert.equal(cfg.mode, "remote");
assert.equal(cfg.baseUrl, "https://api.kubik.my.id");

const docker = resolveMcpConfig({ KUBIK_DOCKER_ENABLED: "true" });
assert.equal(docker.mode, "standalone");
const standalone = createConfiguredKubikClient(docker);
const providers = await standalone.providers();
assert.equal(providers.length, 11);
assert.deepEqual(providers.filter(p => p.status === "healthy").map(p => [p.providerId, p.kind]), [["docker", "local"]]);
const plan = await standalone.plan({ kind: "session", provider: "docker" });
assert.equal(plan.ok, true);
assert.equal(plan.estimatedCostUsd, 0);
const server = createKubikMcpServer({ client: standalone, mode: "standalone" });
assert.equal(typeof server.connect, "function");
console.log("Clean-room MCP ESM and Docker-only Session plan OK");
`;
  fs.writeFileSync(path.join(consumerDir, "smoke.mjs"), esmScript);
  const esmOut = runCommand(
    "node",
    ["smoke.mjs"],
    consumerDir,
    "Node ESM clean-room MCP smoke",
  );

  // Verify installed CLI bin speaks clean JSON-RPC over stdio with zero stdout pollution
  const installedBin = path.join(
    consumerDir,
    "node_modules",
    "@kubik-dev",
    "mcp",
    "dist",
    "index.js",
  );
  const rpcInput =
    [
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "verify-cli", version: "1.0.0" },
        },
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized",
      }),
      JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/list",
        params: {},
      }),
    ].join("\n") + "\n";

  const rpcStdout = runCommand(
    "node",
    [installedBin],
    consumerDir,
    "Installed kubik-mcp-server stdio JSON-RPC check",
    rpcInput,
    { KUBIK_MODE: "standalone" },
  );
  const frames = rpcStdout
    .split(/\r?\n/)
    .filter((line) => line.trim().length > 0)
    .map(
      (line) =>
        JSON.parse(line) as {
          id?: number;
          result?: { tools?: Array<{ name: string }> };
        },
    );
  const initFrame = frames.find((f) => f.id === 1);
  const toolsFrame = frames.find((f) => f.id === 2);
  assert.ok(
    initFrame?.result,
    "Missing JSON-RPC initialize response on stdout",
  );
  assert.equal(
    toolsFrame?.result?.tools?.length,
    20,
    "Expected 20 MCP tools from installed bin",
  );
  assert.ok(
    toolsFrame?.result?.tools?.some(
      ({ name }) => name === "kubik_get_session_preview",
    ),
  );

  const tsConsumer = `
import {
  createKubikMcpServer,
  resolveMcpConfig,
  type KubikMcpServerDeps,
  type McpRuntimeConfig,
} from "@kubik-dev/mcp";
import { createKubikMcpServer as createFromServer } from "@kubik-dev/mcp/server";
import { createKubikHttpApp, type KubikHttpAppOptions } from "@kubik-dev/mcp/http";
import { createKubikClient } from "@kubik-dev/sdk";

export function verifyMcpConsumerTypes(): McpRuntimeConfig {
  const cfg = resolveMcpConfig({ KUBIK_MODE: "standalone" });
  const client = createKubikClient({ env: {} });
  const deps: KubikMcpServerDeps = { client, mode: cfg.mode };
  const s1 = createKubikMcpServer(deps);
  const s2 = createFromServer(deps);
  const httpOpts: KubikHttpAppOptions = { config: cfg, sharedClient: client };
  const app = createKubikHttpApp(httpOpts);
  void [s1, s2, app];
  return cfg;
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
    "tsc NodeNext MCP consumer check",
  );
  runCommand(
    "node",
    [TSC_BIN, "-p", "tsconfig.bundler.json"],
    consumerDir,
    "tsc Bundler MCP consumer check",
  );

  console.log(
    `verify-mcp-package OK: ${mcpTarball}, ${esmOut}, 20 stdio JSON-RPC tools, tsc --skipLibCheck false (NodeNext + Bundler) passed.`,
  );
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
