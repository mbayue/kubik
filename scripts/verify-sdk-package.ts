import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  assertCleanSdkDist,
  assertSdkByokIsSelfContained,
  assertSdkRedactionIsSelfContained,
  assertSdkSubpathIsolation,
} from "./sdkDistCheck.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const SDK_DIR = path.join(REPO_ROOT, "packages/sdk");
const SDK_DIST = path.join(SDK_DIR, "dist");
const TSC_BIN = path.join(REPO_ROOT, "node_modules/typescript/lib/tsc.js");
const OPTIONAL_PEERS = [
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
): string {
  const useShell = process.platform === "win32" && cmd === "npm";
  const result = spawnSync(cmd, args, {
    cwd,
    encoding: "utf8",
    stdio: "pipe",
    shell: useShell,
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

if (!fs.existsSync(SDK_DIST)) {
  throw new Error(
    `Missing built SDK dist directory: ${SDK_DIST}. Run bun run sdk:build first.`,
  );
}
const SDK_VERSION = (
  JSON.parse(fs.readFileSync(path.join(SDK_DIR, "package.json"), "utf8")) as {
    version: string;
  }
).version;

assertCleanSdkDist(SDK_DIST);
assertSdkSubpathIsolation(SDK_DIST);
assertSdkRedactionIsSelfContained(SDK_DIST);
assertSdkByokIsSelfContained(SDK_DIST);
assert.doesNotMatch(
  fs.readFileSync(path.join(SDK_DIST, "remote.js"), "utf8"),
  /node:/,
);

const npmCmd = "npm";
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "kubik-sdk-verify-"));

try {
  runCommand(
    npmCmd,
    ["pack", "--pack-destination", tmpRoot],
    SDK_DIR,
    "npm pack",
  );
  const tarballs = fs
    .readdirSync(tmpRoot)
    .filter((f) => /^kubik-dev-sdk-.*\.tgz$/.test(f));
  assert.equal(
    tarballs.length,
    1,
    `Expected 1 tarball in ${tmpRoot}, found ${tarballs.join(", ")}`,
  );
  const tarballPath = path.join(tmpRoot, tarballs[0]);

  const consumerDir = path.join(tmpRoot, "consumer");
  fs.mkdirSync(consumerDir, { recursive: true });
  fs.writeFileSync(
    path.join(consumerDir, "package.json"),
    JSON.stringify(
      {
        name: "kubik-sdk-cleanroom-consumer",
        private: true,
        type: "module",
      },
      null,
      2,
    ),
  );

  runCommand(
    npmCmd,
    ["install", "--no-audit", "--no-fund", tarballPath],
    consumerDir,
    "npm install cleanroom tarball",
  );

  for (const peerPkg of OPTIONAL_PEERS) {
    const peerDir = path.join(consumerDir, "node_modules", peerPkg);
    assert.equal(
      fs.existsSync(peerDir),
      false,
      `Expected clean-room consumer node_modules to exclude optional peer ${peerPkg}`,
    );
  }

  const smokeScript = `
import assert from "node:assert/strict";
import { createKubikClient, DEFAULT_MAX_RETRIES, isAbortError } from "@kubik-dev/sdk";
import { createRemoteKubikClient } from "@kubik-dev/sdk/remote";
import { createStandaloneClient } from "@kubik-dev/sdk/standalone";
import { computeRoutePreview, DEFAULT_ROUTING_CHAIN } from "@kubik-dev/sdk/routing";
import { ProviderAdapterError, estimateRunCostUsd } from "@kubik-dev/sdk/providers/adapter";
import { assertSafeSandboxPath, shellQuote } from "@kubik-dev/sdk/providers/archive";
import { decodeUtf8BoundarySafe } from "@kubik-dev/sdk/providers/utf8";
import { PROVIDER_CATALOG } from "@kubik-dev/sdk/providers/catalog";
import { raceCreateWithDeadline } from "@kubik-dev/sdk/providers/deadline";
import { createDaytonaAdapter, DAYTONA_DESCRIPTOR } from "@kubik-dev/sdk/providers/daytona";
import { createBlaxelAdapter, BLAXEL_DESCRIPTOR, BLAXEL_USER_AGENT } from "@kubik-dev/sdk/providers/blaxel";
import { createInstaboxAdapter, INSTABOX_DESCRIPTOR } from "@kubik-dev/sdk/providers/instabox";
import { createBoxdAdapter, BOXD_DESCRIPTOR } from "@kubik-dev/sdk/providers/boxd";
import { createLuxorAdapter, LUXOR_DESCRIPTOR } from "@kubik-dev/sdk/providers/luxor";
import { createDockerAdapter, DOCKER_PROVIDER_DESCRIPTOR, demuxDockerStream, parseDockerHost } from "@kubik-dev/sdk/providers/docker";
import { createModalAdapter, MODAL_DESCRIPTOR } from "@kubik-dev/sdk/providers/modal";
import { createVercelAdapter, VERCEL_DESCRIPTOR } from "@kubik-dev/sdk/providers/vercel";
import { createSpritesAdapter, SPRITES_DESCRIPTOR } from "@kubik-dev/sdk/providers/sprites";
import { createArchilAdapter, ARCHIL_DESCRIPTOR, ARCHIL_MAX_THROTTLE_WAIT_SECONDS, buildArchilSandboxName, archilUsageFromResponse } from "@kubik-dev/sdk/providers/archil";
import { createSmolmachinesAdapter, SMOLMACHINES_DESCRIPTOR } from "@kubik-dev/sdk/providers/smolmachines";
import { createBoatAdapter, BOAT_DESCRIPTOR } from "@kubik-dev/sdk/providers/boat";
import { createStreamRedactor, DEFAULT_STREAM_REDACTOR_MAX_HOLDBACK_BYTES, isSensitiveKey, redactDeep, redactSensitiveText, redactStreamText } from "@kubik-dev/sdk/redaction";
import { buildByokHeaders, extractByokHeaders, PROVIDER_BYOK_SPECS, validateByokCredentials } from "@kubik-dev/sdk/byok";

assert.equal(DEFAULT_MAX_RETRIES, 2);
assert.equal(PROVIDER_BYOK_SPECS.length, 11);
assert.deepEqual(buildByokHeaders({ spritesToken: " t " }), { "X-Kubik-Sprites-Key": "t" });
assert.equal(validateByokCredentials({ modalTokenId: "ak-only" }).ok, false);
// An Archil key is bound to its region, so a partial set is rejected.
assert.equal(validateByokCredentials({ archilApiKey: "key_cleanroom" }).ok, false);
assert.deepEqual(buildByokHeaders({ archilApiKey: " key_cleanroom ", archilRegion: " aws-us-east-1 " }), { "X-Kubik-Archil-Key": "key_cleanroom", "X-Kubik-Archil-Region": "aws-us-east-1" });
assert.deepEqual(extractByokHeaders((name) => (name === "X-Kubik-Daytona-Key" ? "k" : null)).configuredProviders, ["daytona"]);
assert.equal(DEFAULT_ROUTING_CHAIN.length, 12);
assert.equal(PROVIDER_CATALOG.length, 12);
assert.equal(BOAT_DESCRIPTOR.id, "boat");
assert.equal(SMOLMACHINES_DESCRIPTOR.id, "smolmachines");
assert.equal(createSmolmachinesAdapter(undefined, { SMOL_CLOUD_TOKEN: "fake-cleanroom-token" }).configured(), true);
assert.equal(DEFAULT_ROUTING_CHAIN.includes("smolmachines"), true);
assert.equal(createBoatAdapter(undefined, {}).configured(), false);
assert.equal(createBoatAdapter(undefined, { BOAT_API_KEY: "boat_cleanroom" }).configured(), true);
assert.deepEqual(buildByokHeaders({ boatApiKey: " boat_cleanroom " }), { "X-Kubik-Boat-Key": "boat_cleanroom" });
assert.equal(typeof ProviderAdapterError, "function");
assert.equal(typeof estimateRunCostUsd, "function");
assert.equal(assertSafeSandboxPath("/tmp/ok"), "/tmp/ok");
assert.equal(typeof shellQuote, "function");
assert.equal(typeof decodeUtf8BoundarySafe, "function");
assert.equal(typeof raceCreateWithDeadline, "function");
assert.equal(DAYTONA_DESCRIPTOR.id, "daytona");
// Daytona is pure REST: with zero optional peers installed it still
// resolves credentials and would send plain fetch requests.
assert.equal(createDaytonaAdapter(undefined, {}).configured(), false);
assert.equal(
  createDaytonaAdapter(undefined, { DAYTONA_API_KEY: "dt_cleanroom" }).configured(),
  true,
);
assert.equal(BLAXEL_DESCRIPTOR.id, "blaxel");
assert.equal(BLAXEL_DESCRIPTOR.imageKind, "provider-template");
// Blaxel needs no optional package either: its REST adapter runs on fetch.
assert.equal(createBlaxelAdapter(undefined, {}).configured(), false);
assert.equal(createBlaxelAdapter(undefined, { BL_API_KEY: "bl_key" }).configured(), false);
assert.equal(createBlaxelAdapter(undefined, { BL_API_KEY: "bl_key", BL_WORKSPACE: "ws_cleanroom" }).configured(), true);
// The User-Agent Blaxel's edge requires names the published package version.
assert.equal(BLAXEL_USER_AGENT, "kubik-sdk/" + ${JSON.stringify(SDK_VERSION)});
assert.equal(INSTABOX_DESCRIPTOR.id, "instabox");
assert.equal(BOXD_DESCRIPTOR.id, "boxd");
assert.equal(LUXOR_DESCRIPTOR.id, "luxor");
assert.equal(typeof createDaytonaAdapter, "function");
assert.equal(typeof createBlaxelAdapter, "function");
assert.equal(typeof createInstaboxAdapter, "function");
// InstaBox needs no optional package either: plain fetch reaches it.
assert.equal(createInstaboxAdapter(undefined, {}).configured(), false);
assert.equal(createInstaboxAdapter(undefined, { INSTABOX_API_KEY: "instabox_cleanroom" }).configured(), true);
assert.equal(typeof createBoxdAdapter, "function");
assert.equal(typeof createLuxorAdapter, "function");
assert.equal(MODAL_DESCRIPTOR.id, "modal");
assert.equal(typeof createModalAdapter, "function");
assert.equal(createModalAdapter(undefined, {}).configured(), false);
assert.equal(VERCEL_DESCRIPTOR.id, "vercel");
assert.equal(typeof createVercelAdapter, "function");
// A partial credential set is never completed from the environment.
assert.equal(createVercelAdapter(undefined, { VERCEL_TOKEN: "vcp_cleanroom" }).configured(), false);
assert.equal(createVercelAdapter(undefined, { VERCEL_TOKEN: "vcp_cleanroom", VERCEL_TEAM_ID: "team_cleanroom", VERCEL_PROJECT_ID: "prj_cleanroom" }).configured(), true);
// Fly Sprites needs no optional package: plain fetch reaches it.
assert.equal(SPRITES_DESCRIPTOR.id, "sprites");
assert.equal(typeof createSpritesAdapter, "function");
assert.equal(createSpritesAdapter(undefined, {}).configured(), false);
assert.equal(createSpritesAdapter(undefined, { SPRITES_TOKEN: "sprites_cleanroom" }).configured(), true);
// Archil needs the optional disk package only when a sandbox is actually
// created; the adapter itself loads without it.
assert.equal(ARCHIL_DESCRIPTOR.id, "archil");
assert.equal(ARCHIL_DESCRIPTOR.imageKind, "oci");
assert.equal(typeof createArchilAdapter, "function");
assert.equal(ARCHIL_MAX_THROTTLE_WAIT_SECONDS, 10);
assert.equal(createArchilAdapter(undefined, {}).configured(), false);
// A partial credential set is never completed from the environment.
assert.equal(createArchilAdapter(undefined, { ARCHIL_API_KEY: "key_cleanroom" }).configured(), false);
assert.equal(createArchilAdapter(undefined, { ARCHIL_REGION: "aws-us-east-1" }).configured(), false);
assert.equal(createArchilAdapter(undefined, { ARCHIL_API_KEY: "key_cleanroom", ARCHIL_REGION: "aws-us-east-1" }).configured(), true);
assert.equal(createArchilAdapter(undefined, { ARCHIL_API_KEY: "key_cleanroom", ARCHIL_REGION: "gcp-us-central1" }).configured(), false);
assert.match(buildArchilSandboxName("session", "sess_cleanroom", 1), /^kubik-session-[a-z0-9]{8}-1-[a-f0-9]{8}$/);
assert.deepEqual(archilUsageFromResponse({ success: true, data: { vcpu_hours: 0, memory_gib_hours: 0, cost: 0 } }), null);
assert.deepEqual(archilUsageFromResponse({ success: true, data: { as_of: "2026-12-28T00:00:00Z", vcpu_hours: 1 / 60, memory_gib_hours: 2 / 60, cost: 0.001583 } }), { costUsd: 0.001583, exact: true, vcpuSeconds: 60, memGiBSeconds: 120, currency: "usd" });
// Shared redaction: one rule set for text, structured data and streams.
assert.equal(redactSensitiveText("Bearer abc.def.ghi-123 dtn_abc123def456"), "Bearer [REDACTED] [REDACTED]");
assert.equal(redactSensitiveText('{"vercelTeamId":"team_plain"}'), '{"vercelTeamId":"[REDACTED]"}');
assert.equal(redactSensitiveText('{"archilApiKey":"plain-secret-99"}'), '{"archilApiKey":"[REDACTED]"}');
assert.equal(redactSensitiveText("X-Archil-Token: opaque-port-token-01"), "X-Archil-Token: [REDACTED]");
assert.equal(redactSensitiveText("Authorization: Bearer key-AbCd1234EfGh5678IjKl9012MnOp"), "Authorization: Bearer [REDACTED]");
assert.equal(redactSensitiveText("monkey-key-AbCd1234EfGh5678IjKl9012MnOp key-value"), "monkey-key-AbCd1234EfGh5678IjKl9012MnOp key-value");
assert.deepEqual(redactDeep({ isByok: true, vercelToken: "plain_token" }), { isByok: true, vercelToken: "[REDACTED]" });
assert.equal(isSensitiveKey("password"), true);
assert.equal(isSensitiveKey("providerId"), false);
assert.equal(redactStreamText("k=dtn_abc123def456"), "k=[REDACTED]");
const cleanroomRedactor = createStreamRedactor({ extraSecrets: ["cleanroom-secret-value"] });
const streamed = cleanroomRedactor.push("token cleanroom-secret-") + cleanroomRedactor.push("value ok\\n") + cleanroomRedactor.flush();
assert.equal(streamed, "token [REDACTED] ok\\n");
assert.equal(DEFAULT_STREAM_REDACTOR_MAX_HOLDBACK_BYTES, 65536);
assert.equal(DOCKER_PROVIDER_DESCRIPTOR.kind, "local");
assert.equal(createDockerAdapter({}, {}).configured(), false);
assert.equal(typeof demuxDockerStream, "function");
assert.equal(typeof parseDockerHost, "function");
assert.equal((await createKubikClient({ docker: true, env: {} }).routePreview()).providerId, "docker");

let attempts = 0;
let closed = 0;
const retryEvents = [];
const fetchMock = async (input, init) => {
  const url = typeof input === "string" ? input : input.url;
  const method = (init?.method ?? "GET").toUpperCase();
  if (url.endsWith("/v1/providers")) {
    attempts += 1;
    if (attempts === 1) {
      return new Response(
        JSON.stringify({ error: { code: "upstream", message: "retry me", retryable: true } }),
        { status: 503, headers: { "Content-Type": "application/json", "Retry-After": "0" } },
      );
    }
    return new Response(JSON.stringify({ providers: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  if (method === "POST" && url.endsWith("/v1/sessions")) {
    return new Response(
      JSON.stringify({
        session: {
          _id: "sess_clean",
          _creationTime: 1,
          source: "sdk",
          status: "ready",
          policyUsed: "fastest",
          pinnedProvider: null,
          selectedProvider: "blaxel",
          isByok: false,
          sandboxRef: "sb_clean",
          bootMs: 10,
          costUsd: 0,
          settledCostUsd: null,
          costSettled: false,
          failureClass: null,
          errorMessage: null,
          cancelRequestedAt: null,
          ttlSeconds: 300,
          ttlDeadlineAt: Date.now() + 300_000,
          createdAt: 1,
          readyAt: 11,
          closedAt: null,
        },
        commands: [],
        logs: [],
        leases: [],
        nextAfterSeq: 0,
      }),
      { status: 201, headers: { "Content-Type": "application/json" } },
    );
  }
  if (method === "POST" && url.endsWith("/close")) {
    closed += 1;
    return new Response(
      JSON.stringify({
        sessionId: "sess_clean",
        status: "closed",
        alreadyTerminal: false,
        costUsd: 0.001,
        settledCostUsd: 0.001,
        costSettled: true,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }
  return new Response(
    JSON.stringify({ error: { code: "not_found", message: "missing", retryable: false } }),
    { status: 404, headers: { "Content-Type": "application/json" } },
  );
};

const asyncDisposeSymbol = Symbol.asyncDispose ?? Symbol.for("Symbol.asyncDispose");
{
  const remote = createRemoteKubikClient({
    baseUrl: "https://kubik.example",
    apiKey: "kbk_cleanroom",
    fetch: fetchMock,
    retryBaseDelayMs: 1,
    onRetry: (ev) => retryEvents.push(ev),
  });
  try {
    assert.deepEqual(await remote.providers(), []);
    assert.equal(attempts, 2);
    assert.equal(retryEvents.length, 1);

    const ac = new AbortController();
    ac.abort();
    await assert.rejects(() => remote.providers({ signal: ac.signal }), (err) => isAbortError(err));

    await remote.sessions.create();
    assert.deepEqual(await remote.waitForPendingCleanups({ timeoutMs: 1000 }), []);
  } finally {
    await remote[asyncDisposeSymbol]();
  }
}
assert.equal(closed, 1);

const standalone = createStandaloneClient({ env: {} });
try {
  const standaloneProviders = await standalone.providers();
  assert.equal(standaloneProviders.length, 12);
  assert.equal(standaloneProviders.every((p) => p.status === "unconfigured"), true);
  const closeSummary = await standalone.closeAll();
  assert.deepEqual(closeSummary, {
    closedSessions: 0,
    killedRuns: 0,
    errors: [],
    unconfirmedCleanups: 0,
    pendingCleanups: [],
  });
  assert.deepEqual(await standalone.waitForPendingCleanups({ timeoutMs: 0 }), []);
} finally {
  await standalone[asyncDisposeSymbol]();
}

const unified = createKubikClient({ env: {} });
assert.equal((await unified.providers()).length, 12);

const preview = computeRoutePreview({
  providers: [],
  policy: { strategy: "fastest", chain: DEFAULT_ROUTING_CHAIN, quickFallbackMs: 2000 },
});
assert.equal(preview.providerId, null);
console.log("Clean-room Node ESM smoke OK");
`;

  fs.writeFileSync(path.join(consumerDir, "smoke.mjs"), smokeScript);
  const smokeOut = runCommand(
    "node",
    ["smoke.mjs"],
    consumerDir,
    "Node ESM clean-room smoke",
  );

  const tsConsumer = `
import {
  createKubikClient,
  DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES,
  DEFAULT_MAX_RETRIES,
  isAbortError,
  SANDBOX_SIZES,
  type CloseAllResult,
  type KubikClient,
  type KubikRetryEvent,
  type PendingCleanupInfo,
  type SandboxResources,
  type SandboxSize,
  type SessionCommandDetail,
  type SessionCommandKillResult,
  type SessionFileTransferOptions,
  type SessionHandle,
  type WaitForPendingCleanupsOptions,
} from "@kubik-dev/sdk";
import {
  createRemoteKubikClient,
  SANDBOX_SIZES as REMOTE_SANDBOX_SIZES,
  type PendingCleanupInfo as RemotePendingCleanupInfo,
  type SandboxSize as RemoteSandboxSize,
  type WaitForPendingCleanupsOptions as RemoteWaitForPendingCleanupsOptions,
} from "@kubik-dev/sdk/remote";
import {
  createStandaloneClient,
  SANDBOX_SIZES as STANDALONE_SANDBOX_SIZES,
  type PendingCleanupInfo as StandalonePendingCleanupInfo,
  type SandboxSize as StandaloneSandboxSize,
  type WaitForPendingCleanupsOptions as StandaloneWaitForPendingCleanupsOptions,
} from "@kubik-dev/sdk/standalone";
import { computeRoutePreview, DEFAULT_ROUTING_CHAIN } from "@kubik-dev/sdk/routing";
import {
  ProviderAdapterError,
  type ProviderDescriptor,
} from "@kubik-dev/sdk/providers/adapter";
import { assertSafeSandboxPath } from "@kubik-dev/sdk/providers/archive";
import { decodeUtf8BoundarySafe } from "@kubik-dev/sdk/providers/utf8";
import { PROVIDER_CATALOG } from "@kubik-dev/sdk/providers/catalog";
import { raceCreateWithDeadline } from "@kubik-dev/sdk/providers/deadline";
import { createDaytonaAdapter, DAYTONA_DESCRIPTOR } from "@kubik-dev/sdk/providers/daytona";
import { createBlaxelAdapter, BLAXEL_DESCRIPTOR, BLAXEL_USER_AGENT } from "@kubik-dev/sdk/providers/blaxel";
import { createInstaboxAdapter, INSTABOX_DESCRIPTOR } from "@kubik-dev/sdk/providers/instabox";
import { createBoxdAdapter, BOXD_DESCRIPTOR } from "@kubik-dev/sdk/providers/boxd";
import { createLuxorAdapter, LUXOR_DESCRIPTOR } from "@kubik-dev/sdk/providers/luxor";
import { createDockerAdapter, DOCKER_PROVIDER_DESCRIPTOR, demuxDockerStream, parseDockerHost } from "@kubik-dev/sdk/providers/docker";
import { createModalAdapter, MODAL_DESCRIPTOR } from "@kubik-dev/sdk/providers/modal";
import { createVercelAdapter, VERCEL_DESCRIPTOR } from "@kubik-dev/sdk/providers/vercel";
import { createSpritesAdapter, SPRITES_DESCRIPTOR } from "@kubik-dev/sdk/providers/sprites";
import { createArchilAdapter, ARCHIL_DESCRIPTOR, ARCHIL_CONTROL_BASE_URLS } from "@kubik-dev/sdk/providers/archil";
import {
  createStreamRedactor,
  DEFAULT_STREAM_REDACTOR_MAX_HOLDBACK_BYTES,
  isSensitiveKey,
  redactDeep,
  redactSensitiveText,
  redactStreamText,
  type StreamRedactor,
  type StreamRedactorOptions,
} from "@kubik-dev/sdk/redaction";
import {
  PROVIDER_BYOK_SPECS,
  validateByokCredentials,
  type ByokCredentials,
  type ByokProviderId,
} from "@kubik-dev/sdk/byok";

export async function verifyConsumerTypes(): Promise<CloseAllResult> {
  const events: KubikRetryEvent[] = [];
  const byokCreds: ByokCredentials = { daytonaApiKey: "k" };
  const byokIds: ByokProviderId[] = PROVIDER_BYOK_SPECS.map((s) => s.providerId);
  void [validateByokCredentials(byokCreds), byokIds];
  const fileOpts: SessionFileTransferOptions = { timeoutMs: 5000 };
  const ac = new AbortController();

  await using remote: KubikClient = createRemoteKubikClient({
    baseUrl: "https://kubik.example",
    apiKey: "kbk_types",
    maxRetries: DEFAULT_MAX_RETRIES,
    retryBaseDelayMs: 50,
    retryMaxDelayMs: 1000,
    onRetry: (ev) => events.push(ev),
  });

  await using standalone: KubikClient = createStandaloneClient({ env: {} });
  const unified: KubikClient = createKubikClient({ env: {}, docker: { networkMode: "none" } });

  const requestedSize: SandboxSize = SANDBOX_SIZES[2];
  const remoteSize: RemoteSandboxSize = REMOTE_SANDBOX_SIZES[0];
  const standaloneSize: StandaloneSandboxSize = STANDALONE_SANDBOX_SIZES[1];
  const sampleResources: SandboxResources = { vcpu: 4, memoryGb: 8 };
  const redactorOptions: StreamRedactorOptions = {
    extraSecrets: ["kbk_types"],
    stripAnsi: false,
  };
  const redactor: StreamRedactor = createStreamRedactor(redactorOptions);
  const redacted: string = [
    redactSensitiveText("api_key=kbk_types"),
    JSON.stringify(redactDeep({ isByok: true, apiKey: "kbk_types" })),
    redactStreamText("Bearer kbk_types"),
    String(isSensitiveKey("apiKey")),
    String(DEFAULT_STREAM_REDACTOR_MAX_HOLDBACK_BYTES),
  ].join(" ");
  void [
    requestedSize,
    remoteSize,
    standaloneSize,
    sampleResources,
    redactor,
    redacted,
  ];
  void unified.routePreview({ size: requestedSize, signal: ac.signal });
  void remote.providers({ signal: ac.signal }).catch((err) => isAbortError(err));
  void DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES;
  void computeRoutePreview({
    providers: [],
    policy: { strategy: "fastest", chain: DEFAULT_ROUTING_CHAIN, quickFallbackMs: 2000 },
  });
  void fileOpts;
  const verifyAttachCommandTypes = async (
    handle: SessionHandle,
  ): Promise<[SessionCommandDetail, SessionCommandDetail, SessionCommandKillResult]> => {
    return [
      await handle.getCommand("cmd_1", { afterSeq: 0, signal: ac.signal }),
      await handle.waitCommand("cmd_1", { signal: ac.signal }),
      await handle.killCommand("cmd_1", { signal: ac.signal }),
    ];
  };
  void verifyAttachCommandTypes;
  const descriptors: ProviderDescriptor[] = [
    DAYTONA_DESCRIPTOR,
    BLAXEL_DESCRIPTOR,
    INSTABOX_DESCRIPTOR,
    BOXD_DESCRIPTOR,
    LUXOR_DESCRIPTOR,
    DOCKER_PROVIDER_DESCRIPTOR,
    MODAL_DESCRIPTOR,
    VERCEL_DESCRIPTOR,
    SPRITES_DESCRIPTOR,
    ARCHIL_DESCRIPTOR,
  ];
  void [
    descriptors,
    PROVIDER_CATALOG,
    ProviderAdapterError,
    ARCHIL_CONTROL_BASE_URLS,
    BLAXEL_USER_AGENT,
    assertSafeSandboxPath("/tmp/a"),
    decodeUtf8BoundarySafe,
    raceCreateWithDeadline,
    createDaytonaAdapter(),
    createBlaxelAdapter(),
    createInstaboxAdapter(),
    createBoxdAdapter(),
    createLuxorAdapter(),
    createDockerAdapter(),
    createModalAdapter(),
    createVercelAdapter(),
    createSpritesAdapter(),
    createArchilAdapter(),
    demuxDockerStream,
    parseDockerHost,
  ];

  const waitOpts: WaitForPendingCleanupsOptions = {
    timeoutMs: 1000,
    signal: ac.signal,
  };
  const remoteWaitOpts: RemoteWaitForPendingCleanupsOptions = waitOpts;
  const standaloneWaitOpts: StandaloneWaitForPendingCleanupsOptions = waitOpts;
  const pendingFromStandalone: PendingCleanupInfo[] =
    await standalone.waitForPendingCleanups(standaloneWaitOpts);
  const pendingFromRemote: RemotePendingCleanupInfo[] =
    await remote.waitForPendingCleanups(remoteWaitOpts);
  const pendingFromAlias: StandalonePendingCleanupInfo[] = pendingFromStandalone;
  void [pendingFromRemote, pendingFromAlias];

  return await standalone.closeAll({ signal: ac.signal });
}
`;
  fs.writeFileSync(path.join(consumerDir, "consumer.ts"), tsConsumer);

  const nodeNextConfig = {
    compilerOptions: {
      target: "ES2022",
      lib: ["ES2022", "ESNext.Disposable", "DOM"],
      module: "NodeNext",
      moduleResolution: "NodeNext",
      strict: true,
      skipLibCheck: false,
      types: [],
      noEmit: true,
    },
    files: ["consumer.ts"],
  };
  const bundlerConfig = {
    compilerOptions: {
      target: "ES2022",
      lib: ["ES2022", "ESNext.Disposable", "DOM"],
      module: "ESNext",
      moduleResolution: "Bundler",
      strict: true,
      skipLibCheck: false,
      types: [],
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
    "tsc NodeNext consumer check",
  );
  runCommand(
    "node",
    [TSC_BIN, "-p", "tsconfig.bundler.json"],
    consumerDir,
    "tsc Bundler consumer check",
  );

  console.log(
    `verify-sdk-package OK: ${tarballs[0]}, ${smokeOut}, tsc --skipLibCheck false (NodeNext + Bundler) passed.`,
  );
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}
