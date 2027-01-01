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
// 2. When the stub answers 302 pointing at a second local origin, the tool
//    call returns an error and the second origin receives no request at all,
//    so the Bearer and BYOK headers cannot leak across a redirect.
//
// Run `npm run build` first: the check reads
// .cloudflare/output/v1/workers/default/worker.config.json and bundle/index.js.
// The bindings below are overridden for this check only; the production
// config is never touched. miniflare is resolved from the dependency tree of
// the `cf` and `@cloudflare/vite-plugin` devDependencies already installed by
// `npm ci`; no extra dependency is needed.

import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Miniflare } from "miniflare";

/** Non-credential sentinel, shared with scripts/verify-*.ts. */
const API_TOKEN = "kbk_cleanroom";
const OUTPUT_DIR_URL = new URL("../.cloudflare/output/v1/", import.meta.url);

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

/** Minimal provider list response, same shape the Convex API returns. */
const PROVIDERS_RESPONSE = {
  providers: [
    {
      providerId: "daytona",
      name: "Daytona",
      kind: "cloud",
      status: "healthy",
      hourlyUsd: 0.08,
      billingModel: "per_second",
      medianBootMs: 420,
      medianExecMs: 85,
      activeLeases: 0,
      inCooldown: false,
      cooldownUntil: null,
      consecutiveInfraFailures: 0,
      capabilities: ["bash", "python"],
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

// Second local origin that must never receive a request when the stub
// redirects: any hit here would mean the Authorization header leaked.
const redirectSinkRequests = [];
const redirectSink = http.createServer((req, res) => {
  redirectSinkRequests.push(req.url);
  res.writeHead(200, { "Content-Type": "text/plain" });
  res.end("redirect target reached");
});
const redirectSinkOrigin = await listen(redirectSink);

// Stub Kubik API. The mode switches between serving providers and answering
// 302 toward the sink.
const stubRequests = [];
let stubMode = "providers";
const stubApi = http.createServer((req, res) => {
  stubRequests.push({
    url: req.url,
    authorization: req.headers.authorization ?? null,
  });
  if (stubMode === "redirect") {
    res.writeHead(302, { Location: `${redirectSinkOrigin}/leaked` });
    res.end();
    return;
  }
  res.writeHead(200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(PROVIDERS_RESPONSE));
});

const stubOrigin = await listen(stubApi);

const miniflare = new Miniflare({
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
          // The in-process dispatcher pins the Host header to 127.0.0.1, so
          // the check relaxes the host allowlist for its own traffic only.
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

try {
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

  // Scenario 1: the tool call must succeed against the stub and carry the
  // caller's Bearer header.
  const providersResult = await callJsonRpc(2, "tools/call", {
    name: "kubik_list_providers",
    arguments: { response_format: "json" },
  });
  const toolText = (providersResult?.content ?? [])
    .map((part) => part?.text ?? "")
    .join("\n");
  assert.equal(
    providersResult?.isError,
    undefined,
    `kubik_list_providers failed: ${toolText}`,
  );
  const providers = providersResult?.structuredContent?.providers;
  assert.ok(
    Array.isArray(providers) &&
      providers.some((provider) => provider.providerId === "daytona"),
    "kubik_list_providers did not return the stub provider list",
  );
  assert.ok(
    stubRequests.length > 0,
    "the tool call never reached the stub Kubik API; if it failed with " +
      '"Invalid redirect value", enable fetch_redirect_error in workers/mcp/cloudflare.config.ts',
  );
  for (const request of stubRequests) {
    assert.equal(request.url, "/v1/providers");
    assert.equal(
      request.authorization,
      `Bearer ${API_TOKEN}`,
      "stub Kubik API received a request without the caller Bearer header",
    );
  }
  assert.equal(
    redirectSinkRequests.length,
    0,
    "the redirect sink unexpectedly received traffic without any 302",
  );
  console.log(
    `kubik_list_providers ok: stub Kubik API reached with the Bearer header ` +
      `(${stubRequests.length} request${stubRequests.length === 1 ? "" : "s"})`,
  );

  // Scenario 2: the stub answers 302 toward the sink. The tool call must
  // fail and the sink must stay untouched.
  stubMode = "redirect";
  const redirectResult = await callJsonRpc(3, "tools/call", {
    name: "kubik_list_providers",
    arguments: { response_format: "json" },
  });
  const redirectText = (redirectResult?.content ?? [])
    .map((part) => part?.text ?? "")
    .join("\n");
  assert.equal(
    redirectResult?.isError,
    true,
    `expected the 302 tool call to fail, got: ${redirectText}`,
  );
  assert.match(
    redirectText,
    /redirect/i,
    "expected the tool error to name the redirect",
  );
  assert.equal(
    redirectSinkRequests.length,
    0,
    "the redirect sink received a request: the Worker followed the 302 and " +
      "leaked the Authorization header across origins",
  );
  console.log(
    "302 redirect rejected: tool call failed and the redirect target received " +
      "no request",
  );
  console.log("MCP Worker runtime redirect check passed");
} finally {
  await miniflare.dispose();
  await closeServer(stubApi);
  await closeServer(redirectSink);
}
