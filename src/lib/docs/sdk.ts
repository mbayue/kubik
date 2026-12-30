import { providerCredentialsTable } from "./providerCredentials";
import type { DocPage } from "./types";

export function getSdkDocPage(base: string): DocPage {
  return {
    slug: "sdk",
    chapter: "06",
    kicker: "06 / TypeScript SDK",
    title: "TypeScript SDK",
    group: "Core platform",
    summary:
      "Unified @kubik-dev/sdk package supporting both Remote Convex control-plane execution (@kubik-dev/sdk/remote) and direct in-process Standalone execution, with retries, AbortSignal, and Symbol.asyncDispose cleanup.",
    sections: [
      {
        id: "client-configuration",
        title: "Client configuration & transport security",
        blocks: [
          {
            kind: "paragraph",
            text: "@kubik-dev/sdk exports createKubikClient on Bun, Node 20+, and edge runtimes.",
          },
          {
            kind: "bullets",
            items: [
              {
                label: "Public entrypoints",
                text: "@kubik-dev/sdk, @kubik-dev/sdk/remote, @kubik-dev/sdk/standalone, and @kubik-dev/sdk/routing. The @kubik-dev/sdk/providers/* subpaths are internal adapter bindings.",
              },
              {
                label: "Remote mode",
                text: 'Pass baseUrl and apiKey to use Convex HTTP Actions. Outside localhost, 127.0.0.1 and ::1, baseUrl must use https:. Every fetch sets redirect: "error" so Authorization Bearer and X-Kubik-* BYOK headers stay off plaintext HTTP and redirected requests.',
              },
              {
                label: "Standalone mode",
                text: "Omit baseUrl and apiKey to run in-process. Install optional peer packages for the Providers you enable. The SDK itself supports Node 20+ without the optional peers that require a newer runtime.",
              },
            ],
          },
          providerCredentialsTable,
          {
            kind: "paragraph",
            text: "In Remote mode, BYOK covers Runs, Sessions and their Plans; Races use the deployment's shared keys and limits. Pass byok to kubik.run(). A BYOK Run uses only the Providers your keys unlock and needs wait: true, because Kubik never stores BYOK credentials (see Security & self-hosting).",
          },
          {
            kind: "actions",
            items: [
              {
                label: "Open Security & self-hosting",
                target: { type: "doc", slug: "security" },
              },
            ],
          },
          {
            kind: "table",
            caption: "KubikClientOptions fields",
            columns: ["Option", "Default", "Purpose"],
            rows: [
              [
                "baseUrl",
                "Optional (remote mode)",
                "Kubik HTTP API origin (for example https://api.kubik.my.id or your self-hosted Convex site URL); omit with apiKey for Standalone mode",
              ],
              [
                "apiKey",
                "Optional (remote mode)",
                "Bearer kbk_ token; omit with baseUrl for Standalone mode",
              ],
              [
                "credentials",
                "process.env",
                "Standalone mode provider credentials (daytonaApiKey, blaxelApiKey, blaxelWorkspace, instaboxApiKey, boxdApiKey, boxdRegion, luxorApiKey, modalTokenId, modalTokenSecret, modalEnvironment, vercelToken, vercelTeamId, vercelProjectId, spritesToken, archilApiKey, archilRegion, boatApiKey, smolmachinesApiKey)",
              ],
              [
                "docker",
                "Off unless KUBIK_DOCKER_ENABLED=1 or true",
                "Standalone only. Pass true or DockerProviderOptions with settings such as host, socketPath and defaultImage.",
              ],
              [
                "policy",
                "fastest",
                "Standalone mode Routing Policy ({ strategy, chain, quickFallbackMs })",
              ],
              [
                "fetch",
                "globalThis.fetch",
                "Custom fetch implementation for Remote mode tests or proxies",
              ],
              [
                "defaultTimeoutMs",
                "90000",
                "Client-side wait ceiling for awaited runs (90s); detached cmd.wait() defaults to 4h (14400000ms)",
              ],
              [
                "pollIntervalMs",
                "200",
                "Polling interval while waiting for run or command completion",
              ],
              [
                "requestTimeoutMs",
                "30000",
                "Per-HTTP request AbortController timeout",
              ],
              [
                "maxRetries",
                "2",
                "Maximum transient HTTP retries for GET, PUT, idempotent control routes, or requests with idempotencyKey",
              ],
              [
                "retryBaseDelayMs",
                "250",
                "Initial exponential retry delay ceiling before equal jitter",
              ],
              [
                "retryMaxDelayMs",
                "5000",
                "Maximum delay cap in ms for retry sleeps and parsed Retry-After headers",
              ],
              [
                "onRetry",
                "Optional",
                "Telemetry callback receiving sanitized KubikRetryEvent details before each retry sleep",
              ],
            ],
          },
          {
            kind: "code",
            title: "Remote mode vs. Standalone mode initialization",
            tabs: [
              {
                label: "Remote mode (Convex)",
                code: `import { createKubikClient } from "@kubik-dev/sdk/remote";

const kubik = createKubikClient({
  baseUrl: "${base}",
  apiKey: process.env.KUBIK_API_KEY!,
});`,
              },
              {
                label: "Local Docker",
                code: `import { createKubikClient } from "@kubik-dev/sdk";

const kubik = createKubikClient({ docker: true });
const result = await kubik.run({ provider: "docker", command: "echo hello" });
console.log(result.run.status, result.run.costUsd);`,
              },
              {
                label: "Standalone mode (no Convex)",
                code: `import { createKubikClient } from "@kubik-dev/sdk/standalone";

const kubik = createKubikClient({
  policy: { strategy: "fastest" },
  credentials: {
    daytonaApiKey: process.env.DAYTONA_API_KEY,
    instaboxApiKey: process.env.INSTABOX_API_KEY,
  },
});`,
              },
            ],
          },
        ],
      },
      {
        id: "local-docker",
        title: "Standalone Docker",
        blocks: [
          {
            kind: "paragraph",
            text: 'With a running Docker Engine, the Local Docker example needs no extra Provider SDK. The sandbox is a container sharing the host kernel, without VM isolation. Pin provider: "docker" to prevent cloud failover. Docker reports kind: "local", imageKind: "oci" and $0 usage. It supports detached Session Commands but has no Preview URLs or BYOK header.',
          },
          {
            kind: "paragraph",
            text: "DOCKER_HOST only overrides the daemon endpoint. KUBIK_DOCKER_IMAGE sets a default image for Runs and Sessions. An explicit Session image wins. Remote clients use the deployment's Providers and cannot enable Docker on kubik.my.id.",
          },
        ],
      },
      {
        id: "sandbox-sizes",
        title: "Sandbox Sizes",
        blocks: [
          {
            kind: "paragraph",
            text: "Pass an optional size to kubik.run(), kubik.race(), kubik.sessions.create() or kubik.routePreview(), typed as SandboxSize: small (1 vCPU / 2 GB), medium (2 / 4), large (4 / 8) or xlarge (8 / 16). A size is a minimum; omit it for each Provider's default size. Run, Attempt, Session and Route Preview responses include the requested size and the resources actually given. If no Provider fits, the SDK throws KubikError with code size_unsupported (422) and details listing the requested size and each Provider's supported sizes. Reusing an idempotency key with a different size throws idempotency_conflict (409). ProviderInfo exposes each Provider's sizeTable and imageKind.",
          },
          {
            kind: "code",
            title: "Request a Sandbox Size",
            code: `const preview = await kubik.routePreview({ size: "large" });
console.log(preview.size, preview.resources, preview.estimatedCostUsd);

const run = await kubik.run({
  command: "bun test",
  runtime: "bash",
  size: "large",
});
console.log(run.run.size, run.run.resources);`,
          },
        ],
      },
      {
        id: "capabilities-and-plan",
        title: "Required capabilities & kubik.plan()",
        blocks: [
          {
            kind: "paragraph",
            text: "Pass require to kubik.run(), kubik.race() or kubik.sessions.create() to route only to Providers that offer every listed Capability: ports, pause, background, gpu, fault-injection or custom-image. If none qualify, the SDK throws KubikError with code capabilities_unsupported (422) and details listing the required capabilities and what each Provider offers; an unknown capability throws bad_request (400). Standalone mode enforces the same rules.",
          },
          {
            kind: "paragraph",
            text: "kubik.plan() returns a typed Plan instead of throwing: ok, a reason that matches the error code a create would return, placement, fallbacks, estimatedCostUsd, quickFallbackMs and a per-Provider walk. Set kind to run (default), race (with providers) or session (with image and ttlSeconds). Runs and Sessions also take byok, which limits the Plan to the Providers it unlocks; Races never send it.",
          },
          {
            kind: "code",
            title: "Check a request, then create it",
            code: `const plan = await kubik.plan({ require: ["gpu"], size: "large" });
if (plan.ok) {
  console.log(plan.placement?.providerId, plan.estimatedCostUsd);
} else {
  console.log(plan.reason, plan.message);
  for (const entry of plan.walk) console.log(entry.providerId, entry.verdict, entry.reason);
}

const run = await kubik.run({ command: "nvidia-smi", require: ["gpu"] });`,
          },
        ],
      },
      {
        id: "ephemeral-runs-and-races",
        title: "Ephemeral Runs & Races",
        blocks: [
          {
            kind: "code",
            title: "Runs, status polling, kill switches, and parallel Races",
            code: `import { createKubikClient } from "@kubik-dev/sdk";

const kubik = createKubikClient({
  baseUrl: "${base}",
  apiKey: process.env.KUBIK_API_KEY!,
});

// 1. Async fire-and-poll or immediate kill
const submitted = await kubik.run({
  command: "node -e 'setTimeout(() => console.log(\\"done\\"), 5000)'",
  runtime: "node",
  wait: false,
});
const detail = await kubik.getRun(submitted.runId);
if (detail.run.status === "running") {
  await kubik.kill(submitted.runId);
}

// 2. Compare 2 to 4 providers side-by-side
const race = await kubik.race({
  command: "python3 -c 'print(2 ** 64)'",
  runtime: "python",
  providers: ["daytona", "blaxel", "instabox", "luxor"],
});
const raceResult = await kubik.getRace(race.raceId);
console.log("Fastest:", raceResult.fastestProviderId, "Cheapest:", raceResult.cheapestProviderId);`,
          },
        ],
      },
      {
        id: "stateful-sessions-api",
        title: "SessionHandle, files & detached commands",
        blocks: [
          {
            kind: "paragraph",
            text: "kubik.sessions exposes create(), attach(), get(), list(), close(), and kill(). Remote mode persists Leases in Convex for cross-process sessions.attach(), while Standalone sessions.attach() resolves sessions created in the same process. SessionHandle and the KubikClient itself implement [Symbol.asyncDispose] (plus kubik.closeAll()) so active sandboxes close cleanly even when an intermediate operation throws or AbortSignal cancels waiting.",
          },
          {
            kind: "code",
            title: "File sync, TTL renewal, cancellation, and detached polling",
            code: `await using kubik = createKubikClient({ baseUrl: "${base}", apiKey: process.env.KUBIK_API_KEY! });
// Omit byok when using an operator sessions-scoped key
await using session = await kubik.sessions.create({
  policy: "cheapest",
  ttlSeconds: 3600,
  visibility: "private",
  byok: { instaboxApiKey: process.env.INSTABOX_API_KEY! },
});

// Upload & read files under /tmp
await session.files.write("/tmp/app/input.json", JSON.stringify({ hello: "kubik" }));
const bytes = await session.files.read("/tmp/app/input.json");
console.log("Bytes read:", bytes.byteLength);

// Extend lease up to the 24h ceiling
await session.renewTtl(7200);

// Detach long command and stream incrementally with optional AbortSignal
const controller = new AbortController();
const cmd = await session.startCommand("python3 -u -c 'import time; print(1); time.sleep(2); print(2)'");
const finished = await cmd.wait({
  signal: controller.signal,
  onStdout: (chunk) => process.stdout.write(chunk),
  timeoutMs: 120_000,
});
console.log("Completed status:", finished.command.status);`,
          },
        ],
      },
      {
        id: "session-env-and-secrets",
        title: "Session env & secrets",
        blocks: [
          {
            kind: "paragraph",
            text: "kubik.sessions.create(), session.exec() and session.startCommand() accept optional env and secrets records mapping variable names to string values, in both Remote and Standalone mode. Secret values are never persisted: SessionInfo and SessionCommandInfo expose only envNames and secretNames (sorted arrays), and an internal envHash on the server handles idempotency replay comparison. Values live in memory and inside the guest under /tmp/.kubik, and reconnecting clients recover them from the guest (recoverSecrets, default true) to keep redacting streamed output.",
          },
          {
            kind: "code",
            title: "Inject env vars and secrets into a Session",
            code: `await using session = await kubik.sessions.create({
  ttlSeconds: 3600,
  env: { NODE_ENV: "production" },
  secrets: { API_TOKEN: process.env.MY_API_TOKEN! },
});

// Per-command overrides on exec and startCommand
const result = await session.exec("echo $NODE_ENV", {
  env: { EXTRA: "1" },
  secrets: { DB_PASSWORD: process.env.DB_PASSWORD! },
});

// Names only come back; values never do
console.log(session.info.envNames, session.info.secretNames);`,
          },
          {
            kind: "bullets",
            items: [
              {
                label: "Validation",
                text: "Names must match /^[A-Za-z_][A-Za-z0-9_]*$/; reserved names (LD_PRELOAD, BASH_ENV, ENV, IFS, DYLD_*, KUBIK_* and others) are rejected; values must be NUL-free strings; env and secrets keys must not overlap; and the combined payload is capped at 64 variables and 65,536 UTF-8 bytes. Violations throw KubikError 400 bad_request naming only the variable, never a value. parseSessionEnvPayload, MAX_SESSION_ENV_VARS and MAX_SESSION_ENV_BYTES are exported for pre-checking.",
              },
              {
                label: "Idempotency",
                text: "Reusing an idempotencyKey with a different env or secrets payload throws 409 idempotency_conflict.",
              },
            ],
          },
        ],
      },
      {
        id: "session-preview-urls",
        title: "Get a Session Preview URL",
        blocks: [
          {
            kind: "paragraph",
            text: "On a ready Session, session.getPreviewUrl(port, options?) exposes a listening port in both Remote and Standalone mode. It returns a PreviewUrl with url, access, port and expiresAt (epoch milliseconds or null for the Session lifetime). Remote mode sends the owning API key and the Session handle's BYOK credentials when applicable.",
          },
          {
            kind: "code",
            title: "Request signed access for a server listening on port 3000",
            code: `const preview = await session.getPreviewUrl(3000, {
  access: "signed",
  ttlSeconds: 300,
});
// Open preview.url in a browser. Treat signed URLs as credentials.`,
          },
          {
            kind: "paragraph",
            text: "Auto prefers signed access and uses public access on Boxd, Luxor, Vercel Sandbox, Fly.io Sprites and Archil. Request signed access explicitly to require a token. Unsupported access or ports return KubikError with code preview_unsupported (422).",
          },
          {
            kind: "table",
            caption: "Provider-specific Preview URL behavior",
            columns: ["Provider", "Preview URL behavior"],
            rows: [
              [
                "Daytona",
                "Explicit public access makes the entire sandbox public.",
              ],
              [
                "Modal",
                "Offers signed connect tokens only, with expiresAt null for the Session lifetime. Explicit public access returns 422 preview_unsupported.",
              ],
              [
                "Vercel Sandbox",
                "Registers up to 15 ports with sandbox.update({ ports }). Public *.vercel.run links have expiresAt null. Explicit signed access returns 422 preview_unsupported.",
              ],
              [
                "Fly.io Sprites",
                "Registers up to 31 ports as public services on the running Sprite. Public *.sprites.app links have expiresAt null. Explicit signed access returns 422 preview_unsupported.",
              ],
              [
                "Archil",
                "Exposes ports on the running sandbox. Public *.archil.app links have expiresAt null. Private port tokens require a header browsers cannot send, so explicit signed access returns 422 preview_unsupported.",
              ],
              [
                "boat.dev",
                "Any Preview URL request returns 422 preview_unsupported.",
              ],
              [
                "Smol Machines",
                "Returns signed, expiring links for up to 16 ports per machine. Explicit public access returns 422 preview_unsupported.",
              ],
              [
                "InstaBox",
                "Signed links need cookies across the 303 redirect.",
              ],
              ["Boxd", "Proxy DNS can take about 18 seconds to resolve."],
            ],
          },
        ],
      },
      {
        id: "kubik-cli",
        title: "Machine-first CLI (kubik)",
        blocks: [
          {
            kind: "bullets",
            items: [
              {
                label: "Install",
                text: "Use @kubik-dev/cli (the kubik binary) to script the same Providers, Plans, Runs, Races and Sessions from any shell.",
              },
              {
                label: "Machine output",
                text: "--json prints exactly one object to stdout. Streaming Runs emit JSON Lines (started, log, summary), and session cmd wait emits JSON Lines (log, summary). Every failure writes one closed error envelope to stderr.",
              },
              {
                label: "Credentials",
                text: "Remote and Standalone env vars match the SDK (KUBIK_API_KEY, KUBIK_BASE_URL, KUBIK_MODE and Provider keys). Set explicit KUBIK_BYOK_* credentials for Remote BYOK. The CLI never reads secrets from argv.",
              },
              {
                label: "Guest variables",
                text: "kubik session create, exec and start accept repeatable --env KEY=VAL for non-secret variables. Use --secret-env KEY to read a secret from the process environment and keep its value out of argv and shell history.",
              },
            ],
          },
          {
            kind: "code",
            title: "Agent examples with --json",
            code: `# Readiness gate (exits 1 when not ready)
KUBIK_API_KEY=kbk_... npx -y @kubik-dev/cli status --check --json

# Stream an ephemeral Run as JSON Lines and keep the summary
KUBIK_API_KEY=kbk_... npx -y @kubik-dev/cli run --json --size large -- \\
  python3 -c 'print(2 ** 64)' | jq -c 'select(.type == "summary")'

# Read-only placement check (exits 0 when plan.ok, 1 otherwise)
KUBIK_API_KEY=kbk_... npx -y @kubik-dev/cli plan race --providers daytona,luxor 'bun test'

# Standalone mode with direct Provider SDKs, no Kubik control plane
DAYTONA_API_KEY=dtn_... npx -y -p @kubik-dev/cli -p @daytonaio/sdk kubik providers`,
          },
          {
            kind: "code",
            title: "Error envelope on stderr (exit 1)",
            code: `{"ok":false,"error":{"code":"no_credentials","message":"No Kubik credentials are configured for Remote or Standalone mode.","httpStatus":null,"retryable":false,"hint":"Set KUBIK_API_KEY for Remote mode. For Standalone mode, set Provider keys or KUBIK_DOCKER_ENABLED=1 for a local container (not a VM) sharing the host kernel."}}`,
          },
          {
            kind: "paragraph",
            text: "The envelope code is a closed 21-code union (bad_request, unauthenticated, forbidden, not_found, conflict, payload_too_large, rate_limited, capabilities_unsupported, size_unsupported, image_unsupported, preview_unsupported, no_eligible_provider, provider_setup_error, all_providers_failed, timeout, aborted, no_credentials, untrusted_host, unsupported_in_standalone, network, server_error). kubik run and kubik session exec exit with the sandbox command exit code, SIGINT and SIGTERM exit 130 and 143, and multi-process attach commands (run get, run kill, race get, session subcommands) require Remote mode.",
          },
        ],
      },
      {
        id: "typed-error-handling",
        title: "Retries, AbortSignal & KubikError",
        blocks: [
          {
            kind: "paragraph",
            text: 'Remote transport automatically retries GET, PUT, and idempotent POST requests on 408/429/5xx or network drops while respecting Retry-After headers, and poll loops tolerate up to 10 consecutive transient poll errors. Caller AbortSignal cancellation rejects with KubikError(499, "aborted", ..., false), matching isAbortError(error).',
          },
          {
            kind: "code",
            title: "Catch typed KubikError responses",
            code: `import { isAbortError, KubikError } from "@kubik-dev/sdk";

try {
  await kubik.run({ command: "echo ok", timeoutSeconds: 30 });
} catch (error) {
  if (isAbortError(error)) {
    console.log("Aborted by caller signal");
  } else if (error instanceof KubikError) {
    console.error({
      status: error.status,
      code: error.code,
      retryable: error.retryable,
      retryAfterMs: error.retryAfterMs,
      message: error.message,
    });
  }
}`,
          },
          {
            kind: "actions",
            items: [
              {
                label: "Open MCP server guide",
                target: { type: "doc", slug: "mcp" },
              },
            ],
          },
        ],
      },
    ],
  };
}
