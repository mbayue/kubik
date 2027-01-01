// Runtime regression check for the hosted Kubik MCP Worker.
//
// The unit tests in src/handler.test.ts run in Node with a mocked fetch, so
// they cannot catch Workers runtime incompatibilities such as the SDK sending
// `redirect: "error"` on every remote request, which workerd only accepts when
// the `fetch_redirect_error` compatibility flag is enabled. This check loads
// the BUILT Worker bundle into miniflare (the real workerd runtime) using the
// compatibility date and flags from the actual build output, so removing the
// flag from cloudflare.config.ts makes this check fail. Over loopback only, it
// verifies that:
//
// 1. A real `tools/call` (kubik_list_providers) succeeds and reaches a stub
//    Kubik API carrying the caller's Bearer header.
// 2. When the stub answers 302 pointing at a second local origin, the stub
//    itself receives the request(s) with the Bearer header, the tool call
//    fails with workerd's redirect rejection, and the second origin receives
//    no request at all, so the Bearer and BYOK headers cannot leak across a
//    redirect.
//
// `npm run verify:runtime` runs `cf build` first so the check never runs
// against stale build output; the node script itself requires
// .cloudflare/output/v1/workers/default/{worker.config.json,bundle/index.js}.
// The bindings below are overridden for this check only; the production
// config is never touched.

import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

/** Non-credential sentinel, shared with scripts/verify-*.ts. */
const API_TOKEN = "kbk_cleanroom";
const OUTPUT_DIR_URL = new URL("../.cloudflare/output/v1/", import.meta.url);
/** Bound for workerd startup, dispatch, response reads, and cleanup. */
const RUNTIME_DEADLINE_MS = 30_000;
/** workerd's rejection for a redirect response in `redirect: "error"` mode. */
const WORKERD_REDIRECT_ERROR =
  'Received a redirect response with redirect mode set to "error".';

function loadBuildOutput() {
  const configUrl = new URL(
    "workers/default/worker.config.json",
    OUTPUT_DIR_URL,
  );
  const bundleUrl = new URL("workers/default/bundle/index.js", OUTPUT_DIR_URL);
  try {
    const workerConfig = JSON.parse(readFileSync(configUrl, "utf8"));
    const bundleContents = readFileSync(bundleUrl, "utf8");
    return { workerConfig, bundleContents };
  } catch {
    assert.fail(
      "Missing or unreadable build output under .cloudflare/output/v1. " +
        "Run `npm run build` in workers/mcp before this check.",
    );
  }
}

const { workerConfig, bundleContents } = loadBuildOutput();
assert.equal(
  typeof workerConfig.compatibilityDate,
  "string",
  "Build output must declare a compatibility date",
);
assert.ok(
  Array.isArray(workerConfig.compatibilityFlags),
  "Build output must declare compatibility flags",
);
console.log(
  `Loaded built worker with compatibilityDate ${workerConfig.compatibilityDate} ` +
    `and compatibilityFlags [${workerConfig.compatibilityFlags.join(", ")}]`,
);

/** One provider entry matching the SDK's ProviderInfo contract. */
const PROVIDERS_RESPONSE = {
  providers: [
    {
      _id: "providers/daytona",
      _creationTime: 1,
      providerId: "daytona",
      name: "Daytona",
      kind: "real",
      status: "healthy",
      billingModel: "allocated",
      hourlyUsd: 0.08,
      vcpuHourUsd: 0.04,
      gbHourUsd: 0.004,
      defaultVcpu: 1,
      defaultMemoryGb: 2,
      medianBootMs: 420,
      medianExecMs: 85,
      activeLeases: 0,
      consecutiveInfraFailures: 0,
      inCooldown: false,
      cooldownUntil: null,
      faultMode: "none",
      capabilities: ["ports", "background"],
      imageKind: "provider-template",
      sizeTable: {
        default: {
          vcpu: 1,
          memoryGb: 2,
          hourlyUsd: 0.08,
          probedAt: "2026-12-01",
        },
        sizes: {
          small: {
            vcpu: 1,
            memoryGb: 2,
            hourlyUsd: 0.08,
            probedAt: "2026-12-01",
          },
        },
      },
    },
  ],
};

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      const address = server.address();
      assert.equal(typeof address, "object", "expected a TCP listener address");
      resolve(`http://127.0.0.1:${address.port}`);
    });
  });
}

function closeServer(server) {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

let miniflare;
const closeServerSteps = [];

/**
 * Runs every cleanup step independently and never throws. Memoized so the
 * deadline path and the normal exit share one cleanup (one disposal and one
 * server teardown) instead of racing each other; the deadline path waits on
 * the same promise and the forced exit bounds it.
 */
let cleanupPromise;
function runCleanup() {
  if (cleanupPromise === undefined) {
    cleanupPromise = performCleanup();
  }
  return cleanupPromise;
}

async function performCleanup() {
  const failures = [];
  if (miniflare !== undefined) {
    const instance = miniflare;
    miniflare = undefined;
    try {
      await instance.dispose();
    } catch (error) {
      failures.push(error);
    }
  }
  for (const close of closeServerSteps) {
    try {
      await close();
    } catch (error) {
      failures.push(error);
    }
  }
  return failures;
}

// A stall in workerd startup, dispatch, a response body read, or cleanup must
// fail the check instead of hanging CI: wait on any cleanup already in
// flight, then dispose what exists and exit. Miniflare registers its own
// process exit hook that synchronously kills workerd, so the forced exit
// cannot leave the runtime process behind.
const deadlineTimer = setTimeout(() => {
  console.error(
    `MCP Worker runtime redirect check stalled for over ` +
      `${RUNTIME_DEADLINE_MS / 1000}s during workerd startup, dispatch, ` +
      "response read, or cleanup. Disposing the runtime and failing.",
  );
  const forceExitTimer = setTimeout(() => process.exit(1), 5_000);
  runCleanup()
    .catch(() => {})
    .finally(() => {
      clearTimeout(forceExitTimer);
      process.exit(1);
    });
}, RUNTIME_DEADLINE_MS);

let failure;
try {
  // Second local origin that must never receive a request when the stub
  // redirects: any hit here would mean the Worker followed the redirect.
  const redirectSinkRequests = [];
  const redirectSink = http.createServer((req, res) => {
    redirectSinkRequests.push(req.url);
    res.writeHead(200, { "Content-Type": "text/plain" });
    res.end("redirect target reached");
  });
  closeServerSteps.push(() => closeServer(redirectSink));
  const redirectSinkOrigin = await listen(redirectSink);

  // Stub Kubik API. The mode switches between serving providers and
  // answering 302 toward the sink.
  const stubRequests = [];
  let stubMode = "providers";
  const stubApi = http.createServer((req, res) => {
    const status = stubMode === "redirect" ? 302 : 200;
    stubRequests.push({
      url: req.url,
      authorization: req.headers.authorization ?? null,
      status,
    });
    if (stubMode === "redirect") {
      res.writeHead(302, { Location: `${redirectSinkOrigin}/leaked` });
      res.end();
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(PROVIDERS_RESPONSE));
  });
  closeServerSteps.push(() => closeServer(stubApi));
  const stubOrigin = await listen(stubApi);

  miniflare = new Miniflare({
    workers: [
      {
        // Compatibility date and flags come from the real build output, so
        // dropping `fetch_redirect_error` from cloudflare.config.ts (followed
        // by a rebuild) makes this check fail.
        config: {
          ...workerConfig,
          env: {
            ...workerConfig.env,
            KUBIK_API_ORIGIN: { type: "text", value: stubOrigin },
            // The in-process dispatcher pins the Host header to 127.0.0.1,
            // so the check relaxes the host allowlist for its own traffic
            // only.
            ALLOWED_HOSTS: { type: "text", value: "127.0.0.1,localhost" },
            ALLOWED_ORIGINS: { type: "text", value: "127.0.0.1,localhost" },
          },
          manifest: {
            mainModule: "index.js",
            modulesRoot: fileURLToPath(
              new URL("workers/default/bundle/", OUTPUT_DIR_URL),
            ),
            modules: {
              "index.js": { type: "esm", contents: bundleContents },
            },
          },
        },
      },
    ],
  });

  /** Reads one Streamable HTTP JSON-RPC payload from JSON or SSE bodies. */
  async function parseMcpPayload(response) {
    const contentType = response.headers.get("content-type") ?? "";
    const raw = await response.text();
    if (contentType.includes("application/json")) {
      return JSON.parse(raw);
    }
    const dataLines = raw
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .filter((line) => line.length > 0 && line !== "[DONE]");
    const last = dataLines[dataLines.length - 1];
    assert.ok(
      last,
      `No JSON-RPC payload found in response (${contentType}): ${raw}`,
    );
    return JSON.parse(last);
  }

  async function callJsonRpc(id, method, params) {
    const response = await miniflare.dispatchFetch("https://mcp.kubik.my.id/", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
        "MCP-Protocol-Version": "2025-11-25",
        Authorization: `Bearer ${API_TOKEN}`,
      },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    assert.equal(
      response.status,
      200,
      `MCP ${method} returned HTTP ${response.status}`,
    );
    const payload = await parseMcpPayload(response);
    assert.equal(
      payload.error,
      undefined,
      `MCP ${method} failed: ${JSON.stringify(payload.error)}`,
    );
    return payload.result;
  }

  function toolText(result) {
    return (result?.content ?? []).map((part) => part?.text ?? "").join("\n");
  }

  const initResult = await callJsonRpc(1, "initialize", {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "runtime-redirect-check", version: "1.0.0" },
  });
  assert.ok(
    typeof initResult?.serverInfo?.name === "string" &&
      initResult.serverInfo.name.length > 0,
    "initialize did not return server info",
  );
  console.log(`initialize ok: ${initResult.serverInfo.name}`);

  // Scenario 1: the tool call must succeed against the stub, reach it with
  // the caller's Bearer header, and stay off the redirect sink.
  const providersResult = await callJsonRpc(2, "tools/call", {
    name: "kubik_list_providers",
    arguments: { response_format: "json" },
  });
  assert.equal(
    providersResult?.isError,
    undefined,
    `kubik_list_providers failed: ${toolText(providersResult)}`,
  );
  const providers = providersResult?.structuredContent?.providers;
  assert.ok(
    Array.isArray(providers) &&
      providers.some((provider) => provider.providerId === "daytona"),
    "kubik_list_providers did not return the stub provider list",
  );
  assert.deepEqual(
    stubRequests,
    [
      {
        url: "/v1/providers",
        authorization: `Bearer ${API_TOKEN}`,
        status: 200,
      },
    ],
    "expected exactly one stub request carrying the caller Bearer header; " +
      'if the tool failed with "Invalid redirect value", enable ' +
      "fetch_redirect_error in workers/mcp/cloudflare.config.ts",
  );
  assert.equal(
    redirectSinkRequests.length,
    0,
    "the redirect sink unexpectedly received traffic without any 302",
  );
  console.log(
    "kubik_list_providers ok: stub Kubik API reached with the Bearer header",
  );

  // Scenario 2: the stub answers 302 toward the sink. The request(s) must
  // reach the stub with the Bearer header, the tool call must fail with
  // workerd's redirect rejection, and the sink must stay untouched.
  const stubCountBeforeRedirect = stubRequests.length;
  stubMode = "redirect";
  const redirectResult = await callJsonRpc(3, "tools/call", {
    name: "kubik_list_providers",
    arguments: { response_format: "json" },
  });
  const redirectAttempts = stubRequests.slice(stubCountBeforeRedirect);
  assert.ok(
    redirectAttempts.length > 0,
    "the 302 tool call never reached the stub Kubik API",
  );
  for (const attempt of redirectAttempts) {
    assert.deepEqual(
      attempt,
      {
        url: "/v1/providers",
        authorization: `Bearer ${API_TOKEN}`,
        status: 302,
      },
      "every stub request during the 302 scenario must carry the Bearer " +
        "header and be answered with the redirect",
    );
  }
  assert.equal(
    redirectResult?.isError,
    true,
    `expected the 302 tool call to fail, got: ${toolText(redirectResult)}`,
  );
  assert.ok(
    toolText(redirectResult).includes(WORKERD_REDIRECT_ERROR),
    `expected workerd's redirect rejection, got: ${toolText(redirectResult)}`,
  );
  assert.equal(
    redirectSinkRequests.length,
    0,
    "the redirect sink received a request: the Worker followed the 302 to " +
      "another origin",
  );
  console.log(
    "302 redirect rejected: tool call failed and the redirect target received " +
      "no request",
  );
  console.log("MCP Worker runtime redirect check passed");
} catch (error) {
  failure = error;
}

const cleanupFailures = await runCleanup();
clearTimeout(deadlineTimer);
if (failure !== undefined) {
  throw failure;
}
if (cleanupFailures.length > 0) {
  throw cleanupFailures[0];
}
