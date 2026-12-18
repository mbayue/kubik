import type { DocSlug } from "@/lib/docsRoutes";

export type DocGroup = "Getting started" | "Core platform" | "Operations";

export type DocActionTarget =
  | { type: "view"; view: "console" | "race" | "routing" }
  | { type: "doc"; slug: DocSlug }
  | { type: "byok" };

export interface DocEndpointItem {
  method: "GET" | "POST" | "PUT";
  path: string;
  scope: string;
  summary: string;
  notes?: string;
}

export interface DocCodeTab {
  label: string;
  code: string;
}

export type DocCodeBlockData =
  | {
      kind: "code";
      title: string;
      code: string;
      tabs?: never;
    }
  | {
      kind: "code";
      title: string;
      tabs: ReadonlyArray<DocCodeTab>;
      code?: never;
    };

export type DocBlock =
  | { kind: "paragraph"; text: string }
  | { kind: "bullets"; items: Array<{ label?: string; text: string }> }
  | { kind: "callout"; tone: "note" | "warning"; title: string; text: string }
  | DocCodeBlockData
  | { kind: "table"; caption: string; columns: string[]; rows: string[][] }
  | { kind: "endpoints"; items: DocEndpointItem[] }
  | {
      kind: "actions";
      items: Array<{ label: string; target: DocActionTarget }>;
    };

export interface DocSection {
  id: string;
  title: string;
  blocks: DocBlock[];
}

export interface DocPage {
  slug: DocSlug;
  chapter: string;
  kicker: string;
  title: string;
  group: DocGroup;
  summary: string;
  sections: DocSection[];
}

export interface DocSearchMatch {
  page: DocPage;
  matchingSections: Array<{ id: string; title: string }>;
}

export const DOC_GROUPS: ReadonlyArray<DocGroup> = [
  "Getting started",
  "Core platform",
  "Operations",
];

function blockSearchText(block: DocBlock): string {
  switch (block.kind) {
    case "paragraph":
      return block.text;
    case "bullets":
      return block.items
        .map((item) => `${item.label ?? ""} ${item.text}`)
        .join(" ");
    case "callout":
      return `${block.title} ${block.text}`;
    case "code": {
      const codeBody = block.tabs
        ? block.tabs.map((tab) => `${tab.label} ${tab.code}`).join(" ")
        : block.code;
      return `${block.title} ${codeBody}`;
    }
    case "table":
      return `${block.caption} ${block.columns.join(" ")} ${block.rows
        .flat()
        .join(" ")}`;
    case "endpoints":
      return block.items
        .map(
          (item) =>
            `${item.method} ${item.path} ${item.scope} ${item.summary} ${item.notes ?? ""}`,
        )
        .join(" ");
    case "actions":
      return block.items.map((item) => item.label).join(" ");
  }
}

/** Filter documentation guides and section anchors against a plain-text search query. */
export function filterDocsIndex(
  pages: ReadonlyArray<DocPage>,
  rawQuery: string,
): DocSearchMatch[] {
  const query = rawQuery.trim().toLowerCase();
  if (!query) {
    return pages.map((page) => ({ page, matchingSections: [] }));
  }

  const results: DocSearchMatch[] = [];
  for (const page of pages) {
    const pageMetaMatches =
      page.title.toLowerCase().includes(query) ||
      page.summary.toLowerCase().includes(query) ||
      page.kicker.toLowerCase().includes(query) ||
      page.group.toLowerCase().includes(query);

    const matchingSections: Array<{ id: string; title: string }> = [];
    for (const section of page.sections) {
      const sectionText =
        `${section.title} ${section.blocks.map(blockSearchText).join(" ")}`.toLowerCase();
      if (sectionText.includes(query)) {
        matchingSections.push({ id: section.id, title: section.title });
      }
    }

    if (pageMetaMatches || matchingSections.length > 0) {
      results.push({ page, matchingSections });
    }
  }
  return results;
}

/** Return the full suite of 8 Core Print-Lab developer guides with live base URL examples. */
export function getDocsPages(httpBaseUrl: string): DocPage[] {
  const base = httpBaseUrl.replace(/\/+$/, "");

  return [
    {
      slug: "quickstart",
      chapter: "01",
      kicker: "01 / Quickstart",
      title: "Quickstart",
      group: "Getting started",
      summary:
        "Route ephemeral commands and 1h+ stateful sessions across Daytona, Blaxel, InstaBox, and Boxd through one Convex control plane.",
      sections: [
        {
          id: "what-kubik-routes",
          title: "What Kubik routes",
          blocks: [
            {
              kind: "paragraph",
              text: "Kubik separates compute into two first-class primitives backed by Convex realtime state: ephemeral Runs (one freshly booted sandbox per Attempt with automatic teardown and action-retrier cleanup) and long-lived stateful Sessions (persistent filesystems, foreground commands up to 300s, 1h+ detached Session Commands, file/archive relay, and live TTL renewal).",
            },
            {
              kind: "bullets",
              items: [
                {
                  label: "Runs & Races",
                  text: "Use ephemeral Runs for stateless script grading, untrusted code execution, and side-by-side latency/cost races across 2 to 4 providers.",
                },
                {
                  label: "Stateful Sessions",
                  text: "Use kubik.sessions when multiple commands, builds, dev servers, or browser test suites share a filesystem across minutes or hours.",
                },
                {
                  label: "Tracked Sandbox Leases",
                  text: "Every Attempt and Session owns an explicit Sandbox Lease with expectedExpiresAt-guarded TTL reaping and @convex-dev/action-retrier cleanup.",
                },
              ],
            },
          ],
        },
        {
          id: "explore-without-signup",
          title: "Try the live workspace without signup",
          blocks: [
            {
              kind: "paragraph",
              text: "Kubik requires no account or login: each browser stores a local workspace token (kubik_owner_secret) hashed via SHA-256 on Convex so your private BYOK runs, routing policies, fault toggles, and API keys stay isolated while public UI demos remain inspectable read-only.",
            },
            {
              kind: "actions",
              items: [
                {
                  label: "Open Mission Control",
                  target: { type: "view", view: "console" },
                },
                {
                  label: "Open Race Playground",
                  target: { type: "view", view: "race" },
                },
                {
                  label: "Configure Session BYOK",
                  target: { type: "byok" },
                },
              ],
            },
          ],
        },
        {
          id: "create-api-key",
          title: "Generate an API key",
          blocks: [
            {
              kind: "paragraph",
              text: "Create a hashed kbk_ Bearer token from Routing & SDK (self-serve workspace keys carry [\"runs\", \"sessions:demo\"] scopes and require stateless X-Kubik-* BYOK headers to launch real Sessions) or mint an operator key with full deployment-credential session access via Convex CLI.",
            },
            {
              kind: "code",
              title: "Mint an operator key (Convex CLI)",
              code: `npx convex run apiKeys:internalCreateApiKey '{"name":"prod-agent","scopes":["runs","sessions"]}'`,
            },
            {
              kind: "actions",
              items: [
                {
                  label: "Manage keys in Routing & SDK",
                  target: { type: "view", view: "routing" },
                },
              ],
            },
          ],
        },
        {
          id: "first-ephemeral-run",
          title: "First ephemeral run",
          blocks: [
            {
              kind: "paragraph",
              text: "Execute a single command through the active workspace Routing Policy using the zero-dependency @kubik-dev/sdk package or plain curl.",
            },
            {
              kind: "code",
              title: "Run an ephemeral command",
              tabs: [
                {
                  label: "TypeScript SDK",
                  code: `import { createKubikClient } from "@kubik-dev/sdk";

const kubik = createKubikClient({
  baseUrl: "${base}",
  apiKey: process.env.KUBIK_API_KEY!,
});

const result = await kubik.run({
  command: "python3 -c 'print(sum(range(1000)))'",
  runtime: "python",
  idempotencyKey: "quickstart-run-001",
  onStdout: (chunk) => process.stdout.write(chunk),
  onStderr: (chunk) => process.stderr.write(chunk),
});

console.log(result.run.status, result.run.selectedProvider, result.run.costUsd);`,
                },
                {
                  label: "curl",
                  code: `curl -X POST "${base}/v1/runs" \\
  -H "Authorization: Bearer $KUBIK_API_KEY" \\
  -H "Content-Type: application/json" \\
  -H "Idempotency-Key: quickstart-run-001" \\
  -d '{"command":"python3 -c '\\''print(sum(range(1000)))'\\''","runtime":"python","wait":true}'`,
                },
              ],
            },
          ],
        },
        {
          id: "first-stateful-session",
          title: "First 1h+ stateful session",
          blocks: [
            {
              kind: "paragraph",
              text: "Create a persistent Session handle with automatic disposal (await using), upload files to portable /tmp paths, run commands, and stream detached Session Commands.",
            },
            {
              kind: "callout",
              tone: "note",
              title: "Portable /tmp workspace convention",
              text: "Built-in Kubik demos and multi-provider examples write under /tmp (for example /tmp/hello.txt) because providers such as InstaBox run machines as non-root uid=1000(user) with root-owned / and no default /workspace directory.",
            },
            {
              kind: "code",
              title: "Run a stateful session with file relay and detached command",
              tabs: [
                {
                  label: "TypeScript SDK",
                  code: `import { createKubikClient } from "@kubik-dev/sdk";

const kubik = createKubikClient({
  baseUrl: "${base}",
  apiKey: process.env.KUBIK_API_KEY!,
});

// Omit byok when using an operator sessions-scoped key
await using session = await kubik.sessions.create({
  provider: "instabox",
  ttlSeconds: 3600,
  byok: { instaboxApiKey: process.env.INSTABOX_API_KEY! },
});

await session.files.write("/tmp/hello.txt", "kubik-ok\\n");
const text = await session.files.readText("/tmp/hello.txt");
console.log("File contents:", text.trim());

const cmd = await session.startCommand("cat /tmp/hello.txt && uname -a");
const finished = await cmd.wait({
  onStdout: (chunk) => process.stdout.write(chunk),
  onStderr: (chunk) => process.stderr.write(chunk),
});

console.log("Exit code:", finished.command.exitCode);`,
                },
                {
                  label: "curl",
                  code: `# Omit X-Kubik-* header when using an operator sessions-scoped key
SESSION_ID=$(curl -sS -X POST "${base}/v1/sessions" \\
  -H "Authorization: Bearer $KUBIK_API_KEY" \\
  -H "X-Kubik-Instabox-Key: $INSTABOX_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"provider":"instabox","ttlSeconds":3600}' | jq -r '.session._id')

curl -sS -X PUT "${base}/v1/sessions/$SESSION_ID/files?path=%2Ftmp%2Fhello.txt" \\
  -H "Authorization: Bearer $KUBIK_API_KEY" \\
  --data-binary $'kubik-ok\\n'

curl -sS -X POST "${base}/v1/sessions/$SESSION_ID/exec" \\
  -H "Authorization: Bearer $KUBIK_API_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"command":"cat /tmp/hello.txt","runtime":"bash"}'

curl -sS -X POST "${base}/v1/sessions/$SESSION_ID/close" \\
  -H "Authorization: Bearer $KUBIK_API_KEY" \\
  -H "Content-Type: application/json" -d '{}'`,
                },
              ],
            },
          ],
        },
      ],
    },
    {
      slug: "routing",
      chapter: "02",
      kicker: "02 / Routing & failover",
      title: "Routing & failover",
      group: "Getting started",
      summary:
        "Deterministic provider selection, bounded quickFallbackMs stall hedging, 3-class error classification, cooldown isolation, and Race promotion.",
      sections: [
        {
          id: "routing-policies",
          title: "Routing Policies",
          blocks: [
            {
              kind: "paragraph",
              text: "Every unpinned Run or Session resolves candidate order through convex/routing/engine.ts against the caller's workspace Routing Policy (stored per workspaceKey in routingPolicies). Route Preview stays reactive in Convex queries without Date.now() jitter.",
            },
            {
              kind: "table",
              caption: "Routing Policies evaluated in convex/routing/engine.ts",
              columns: ["Routing Policy", "Ranking criterion", "Tie-breaker & behavior"],
              rows: [
                [
                  "fastest",
                  "Lowest expected total duration (medianBootMs + medianExecMs)",
                  "Tries fastest configured non-cooldown provider first; falls back across remaining candidates on infra errors.",
                ],
                [
                  "cheapest",
                  "Lowest estimated hourlyUsd for expected duration",
                  "10% price tie-breaker (PRICE_TIE_RATIO = 0.1): candidates within 10% of minimum cost sort by lower total latency.",
                ],
                [
                  "failover_chain",
                  "Explicit ordered chain (default: daytona, blaxel, instabox, boxd)",
                  "Boots candidate 1 with quickFallbackMs timer (clamped 1500ms to 30000ms, default 2000ms). Late creates abort and clean up.",
                ],
              ],
            },
          ],
        },
        {
          id: "failure-taxonomy",
          title: "Error classification & failover boundaries",
          blocks: [
            {
              kind: "paragraph",
              text: "Provider adapters normalize raw SDK errors into three failure classes. Only infra failures trigger automatic multi-provider failover during boot; setup errors (such as auth or invalid spec) fail immediately with provider_setup_error (HTTP 502), and once user code runs inside a sandbox, non-zero exit codes or command timeouts never re-run blindly on another provider.",
            },
            {
              kind: "table",
              caption: "Failure classes across adapters and execution loops",
              columns: ["Failure class", "Typical cause", "Fails over?", "Counts toward cooldown?"],
              rows: [
                [
                  "command",
                  "Non-zero script exit or guest command timeout",
                  "No (command executed)",
                  "No",
                ],
                [
                  "setup",
                  "Auth error (401/403), bad spec (400/422), missing key, path error",
                  "No (fails immediately with provider_setup_error / 502)",
                  "No (bad config does not quarantine shared fleet)",
                ],
                [
                  "infra",
                  "Boot timeout / stall, 429 rate limit, 5xx upstream outage, quickFallbackMs exceed",
                  "Yes (next healthy candidate)",
                  "Yes (only on shared non-BYOK non-fault attempts)",
                ],
              ],
            },
          ],
        },
        {
          id: "quick-fallback-and-cleanup",
          title: "quickFallbackMs & late-creation cleanup",
          blocks: [
            {
              kind: "paragraph",
              text: "When failover_chain races against quickFallbackMs (minimum 1500ms), raceCreateWithDeadline passes an AbortSignal to adapter.create or adapter.createSessionSandbox and tracks the slow promise synchronously. If a slow create settles after fallback triggers, Kubik immediately kills the superseded remote sandbox before returning (and enqueues @convex-dev/action-retrier if immediate teardown throws).",
            },
            {
              kind: "callout",
              tone: "warning",
              title: "Session failover stops after boot",
              text: "Once a stateful Session marks ready, Kubik never fails over mid-session to a second provider because filesystem state on the original VM cannot be transparently cloned after commands begin.",
            },
          ],
        },
        {
          id: "cooldowns-and-faults",
          title: "Cooldown isolation & $0 pre-call fault injection",
          blocks: [
            {
              kind: "bullets",
              items: [
                {
                  label: "2-failure 60s quarantine",
                  text: "Two consecutive shared-key infra failures place a provider into cooldown for 60s with a scheduled idempotent internalClearCooldown recovery.",
                },
                {
                  label: "BYOK & fault isolation",
                  text: "recordProviderAttemptOutcome ignores BYOK requests and fault-injected chaos attempts so external callers cannot poison global public routing.",
                },
                {
                  label: "Operator-only cooldown reset",
                  text: "Manual cooldown clearing is restricted to internalResetProviderCooldown via Convex CLI; public browsers display live remaining cooldown countdowns only.",
                },
                {
                  label: "$0 pre-call fault injection",
                  text: "Per-workspace providerFaults (forceBootError, forceSlowBoot 3500ms) fire before any remote SDK billable call so failover can be rehearsed locally at zero cost.",
                },
              ],
            },
          ],
        },
        {
          id: "race-playground",
          title: "Side-by-Side Race Playground",
          blocks: [
            {
              kind: "paragraph",
              text: "The /race workspace and POST /v1/races execute the same runtime and command simultaneously across 2 to 4 selected providers, comparing boot ms vs execution ms stacked bars, live stdout/stderr lanes, Fastest and Cheapest badges, and 1-click workspace policy promotion.",
            },
            {
              kind: "actions",
              items: [
                {
                  label: "Launch Race Playground",
                  target: { type: "view", view: "race" },
                },
              ],
            },
          ],
        },
      ],
    },
    {
      slug: "providers",
      chapter: "03",
      kicker: "03 / Providers & BYOK",
      title: "Providers & BYOK",
      group: "Getting started",
      summary:
        "Four real cloud sandbox Providers behind SandboxProviderAdapter plus zero-persistence sessionStorage BYOK and HTTP header passthrough.",
      sections: [
        {
          id: "provider-catalog",
          title: "Supported cloud providers",
          blocks: [
            {
              kind: "paragraph",
              text: "Kubik ships zero simulators in production code: every run and session executes on real cloud infrastructure from Daytona, Blaxel, InstaBox, or Boxd.",
            },
            {
              kind: "table",
              caption: "Verified provider defaults from convex/providers/registry.ts",
              columns: ["Provider ID", "SDK package", "Default size", "Rate & billing model", "Capabilities"],
              rows: [
                [
                  "daytona",
                  "@daytonaio/sdk",
                  "1 vCPU / 1 GB",
                  "$0.0666/hr (allocated)",
                  "ports, pause, custom-image, background",
                ],
                [
                  "blaxel",
                  "@blaxel/core",
                  "1 vCPU / 2 GB",
                  "$0.0830/hr (allocated)",
                  "ports, custom-image, background",
                ],
                [
                  "instabox",
                  "@insforge/instabox-sdk",
                  "4 vCPU / 8 GB",
                  "$0.0340/hr (allocated)",
                  "ports, pause, background, custom-image, gpu",
                ],
                [
                  "boxd",
                  "@boxd-sh/sdk",
                  "2 vCPU / 8 GB",
                  "$0.2060/hr (active-cpu)",
                  "ports, pause, background, custom-image",
                ],
              ],
            },
          ],
        },
        {
          id: "session-byok",
          title: "Stateless session BYOK (UI drawer)",
          blocks: [
            {
              kind: "paragraph",
              text: "When deployment-level shared budgets are exhausted or you want isolated billing, enter your own credentials in the header BYOK drawer. Keys remain strictly in browser sessionStorage and travel per request directly into Convex Node actions with byokOnly: true (never written to Convex tables, run logs, or scheduled action arguments).",
            },
            {
              kind: "bullets",
              items: [
                {
                  label: "Strict byokOnly barrier",
                  text: "When BYOK credentials are active for a request, adapters refuse to fall back to shared server environment variables.",
                },
                {
                  label: "Visibility default",
                  text: "BYOK runs and sessions default to visibility: \"private\" under workspace owner isolation so other visitors cannot read logs or touch your sandboxes.",
                },
              ],
            },
            {
              kind: "actions",
              items: [
                {
                  label: "Open BYOK drawer",
                  target: { type: "byok" },
                },
              ],
            },
          ],
        },
        {
          id: "byok-http-headers",
          title: "BYOK HTTP headers",
          blocks: [
            {
              kind: "paragraph",
              text: "Pass stateless BYOK headers on HTTP API requests directly or via the byok option in @kubik-dev/sdk. Self-serve keys with sessions:demo scope require at least one complete provider credential set via X-Kubik-* headers to create real-provider Sessions.",
            },
            {
              kind: "table",
              caption: "Allowed CORS BYOK headers parsed by convex/http.ts",
              columns: ["Header name", "Provider", "Required pair / notes"],
              rows: [
                ["X-Kubik-Daytona-Key", "daytona", "Single API key"],
                [
                  "X-Kubik-Blaxel-Key",
                  "blaxel",
                  "Must be paired with X-Kubik-Blaxel-Workspace",
                ],
                [
                  "X-Kubik-Blaxel-Workspace",
                  "blaxel",
                  "Workspace slug matching Blaxel key",
                ],
                ["X-Kubik-Instabox-Key", "instabox", "Single API key"],
                ["X-Kubik-Boxd-Key", "boxd", "Single API key"],
                [
                  "X-Kubik-Boxd-Region",
                  "boxd",
                  "Optional region override alongside Boxd key",
                ],
              ],
            },
          ],
        },
        {
          id: "filesystem-notes",
          title: "Non-root sandbox & adapter notes",
          blocks: [
            {
              kind: "bullets",
              items: [
                {
                  label: "Daytona",
                  text: "Explicitly passes apiUrl and otelEnabled: false; pre-creates parent directories on uploadFile and checks remote byte counts before download.",
                },
                {
                  label: "Blaxel",
                  text: "Resets SDK credential state on dispose and wraps credential mutations inside try/finally.",
                },
                {
                  label: "InstaBox",
                  text: "Runs machines as uid=1000(user) with home /data/home and world-writable /tmp. Prefer /tmp/... over /workspace/... for portable scripts.",
                },
                {
                  label: "Boxd",
                  text: "Uses machines.fs binary transfers and POSIX-safe base64 shell piping for archive packing, checking remote file sizes prior to transfer.",
                },
              ],
            },
          ],
        },
      ],
    },
    {
      slug: "sessions",
      chapter: "04",
      kicker: "04 / 1h+ stateful sessions",
      title: "1h+ stateful sessions",
      group: "Core platform",
      summary:
        "Persistent sandboxes, 2s to 10s adaptive detached polling, <= 25 MiB Convex File Storage relays, 24h max TTL renewals, and exact lease settlement.",
      sections: [
        {
          id: "session-lifecycle",
          title: "Session lifecycle & boot guards",
          blocks: [
            {
              kind: "paragraph",
              text: "Sessions follow queued -> booting -> ready -> closing -> closed | killed | timed_out | failed (while their underlying Sandbox Lease transitions through active -> released | reaped | killed). During boot, cancelRequestedAt guards prevent close or kill requests issued mid-provision from transitioning a dying session into ready or leaving dangling active leases.",
            },
            {
              kind: "table",
              caption: "Session lifetime limits from convex/guardrails.ts",
              columns: ["Parameter", "Value / range", "Enforcement"],
              rows: [
                [
                  "Default TTL (SESSION_DEFAULT_TTL_SECONDS)",
                  "3600s (1 hour)",
                  "Applied when ttlSeconds is omitted",
                ],
                [
                  "Minimum TTL (SESSION_MIN_TTL_SECONDS)",
                  "60s",
                  "Lower clamp bound",
                ],
                [
                  "Configurable Max TTL (SESSION_MAX_TTL_SECONDS)",
                  "14400s default (4h)",
                  "Environment override capped by hard limit",
                ],
                [
                  "Hard TTL Ceiling (HARD_SESSION_MAX_TTL_SECONDS)",
                  "86400s (24 hours)",
                  "renewTtl rejects remainingSeconds <= 0 with 409 conflict",
                ],
                [
                  "Foreground exec cap",
                  "300s (MAX_FOREGROUND_EXEC_SECONDS)",
                  "Use detached startCommand for longer Session Commands",
                ],
                [
                  "Concurrent detached commands",
                  "4 active commands per Session",
                  "5th concurrent start returns 429 concurrency_limit",
                ],
              ],
            },
          ],
        },
        {
          id: "detached-polling",
          title: "Adaptive detached command polling",
          blocks: [
            {
              kind: "paragraph",
              text: "Convex Node actions have a 10-minute runtime ceiling, so 1h+ dev servers, test suites, or model builds cannot block in one action. Instead, POST /v1/sessions/:id/commands launches the process detached inside the provider sandbox and schedules short adaptive poll ticks (2s while output flows, stepping back to 5s and 10s while idle) that stream incremental stdout/stderr into sessionLogs and pack oversized output chunks safely.",
            },
            {
              kind: "bullets",
              items: [
                {
                  label: "UTF-8 split safety",
                  text: "Multi-byte characters split across poll boundaries are buffered cleanly in convex/providers/utf8.ts so logs never emit corrupted replacement glyphs.",
                },
                {
                  label: "Incremental cursors",
                  text: "GET /v1/sessions/:id and GET /v1/sessions/:id/commands/:commandId accept ?afterSeq=N and return nextAfterSeq for O(new lines) tailing.",
                },
              ],
            },
          ],
        },
        {
          id: "file-and-archive-relay",
          title: "File & archive relay (<= 25 MiB)",
          blocks: [
            {
              kind: "paragraph",
              text: "To bypass Convex's 5 MiB Node action argument limit without buffering unbounded HTTP bodies, file and .tar.gz archive transfers stream through ephemeral Convex File Storage (ctx.storage) with a strict 25 MiB limit (MAX_SESSION_TRANSFER_BYTES = 26,214,400 bytes).",
            },
            {
              kind: "bullets",
              items: [
                {
                  label: "Streaming upload guard",
                  text: "readBoundedRequestBlob cancels the ReadableStream as soon as cumulative bytes cross 25 MiB, returning 413 payload_too_large.",
                },
                {
                  label: "Pre-download size check",
                  text: "Adapters run remote wc -c checks (assertRemoteByteCountWithinLimit) prior to downloading archives or files.",
                },
                {
                  label: "Tar sanitization & MIME safety",
                  text: "extractTarGz rejects symlinks, hardlinks, PAX headers, absolute paths, and '..' traversal. Stored relay blobs explicitly specify application/gzip or application/octet-stream so Convex's Node storage client sends valid Content-Type headers.",
                },
                {
                  label: "Zero-leak blob cleanup",
                  text: "Staged blobs are deleted in HTTP finally blocks and tracked in stagedRelayBlobs with a 10-minute cleanup cron in convex/crons.ts (internalSweepExpiredRelayBlobs).",
                },
              ],
            },
          ],
        },
        {
          id: "ttl-renewal-and-settlement",
          title: "Live TTL renewal & post-delete settlement",
          blocks: [
            {
              kind: "paragraph",
              text: "POST /v1/sessions/:id/renew updates both remote provider TTLs (where supported, such as Daytona setTtl and Blaxel metadata renewal) and Convex lease expirations guarded by expectedExpiresAt so stale reapers never kill a renewed session. When a session closes, expires, or is killed, Convex queries provider usage summaries where available or settles elapsed wall-clock cost into sessionBudgetLedger.",
            },
          ],
        },
      ],
    },
    {
      slug: "api",
      chapter: "05",
      kicker: "05 / HTTP API reference",
      title: "HTTP API reference",
      group: "Core platform",
      summary:
        "Complete reference for all 21 /v1/* HTTP endpoints, Bearer key scopes, ownership enforcement, and KubikError JSON envelopes.",
      sections: [
        {
          id: "auth-and-scopes",
          title: "Authentication, scopes & ownership",
          blocks: [
            {
              kind: "paragraph",
              text: `Every HTTP request targets ${base} and authenticates with Authorization: Bearer kbk_... (verified by SHA-256 hash against apiKeys). API routes strictly enforce doc.apiKeyId === auth.apiKeyId across runs, races, and sessions, returning 403 forbidden on cross-key resource access.`,
            },
            {
              kind: "table",
              caption: "API key scopes and issuance paths",
              columns: ["Scope", "Issued via", "Allowed capabilities"],
              rows: [
                [
                  "runs",
                  "UI (/routing) & CLI",
                  "Submit POST /v1/runs and POST /v1/races (provider reads, route preview, and owner-checked Run/Race inspection/kill accept any valid kbk_ key)",
                ],
                [
                  "sessions:demo",
                  "UI (/routing) default",
                  "Create/manage Sessions only when valid X-Kubik-* BYOK headers are provided (stateless caller billing)",
                ],
                [
                  "sessions",
                  "Operator CLI (internalCreateApiKey)",
                  "Create/manage Sessions using shared deployment provider keys (hidden from public UI lists)",
                ],
              ],
            },
            {
              kind: "bullets",
              items: [
                {
                  label: "Idempotency-Key",
                  text: "HTTP endpoints read only the Idempotency-Key request header on POST /v1/runs, POST /v1/races, POST /v1/sessions, and POST /v1/sessions/:id/commands (@kubik-dev/sdk sets that header automatically from its idempotencyKey option).",
                },
                {
                  label: "visibility flag",
                  text: "SDK and HTTP resources default to \"private\". Pass \"visibility\": \"public\" in JSON bodies to make a Run, Race, or Session inspectable read-only in Mission Control.",
                },
              ],
            },
          ],
        },
        {
          id: "runs-and-routing-endpoints",
          title: "Runs, Races & Routing endpoints",
          blocks: [
            {
              kind: "endpoints",
              items: [
                {
                  method: "GET",
                  path: "/v1/providers",
                  scope: "any valid kbk_ key",
                  summary:
                    "List all 4 configured cloud providers, pricing metadata, median latencies, and cooldown state.",
                },
                {
                  method: "POST",
                  path: "/v1/route-preview",
                  scope: "any valid kbk_ key",
                  summary:
                    "Compute ordered candidate providers and cost/boot estimates without provisioning a sandbox.",
                  notes: "Body: { provider?, policy?, expectedSeconds? }",
                },
                {
                  method: "POST",
                  path: "/v1/runs",
                  scope: "runs",
                  summary:
                    "Submit an ephemeral Run. With wait: true (default), polls up to 45s and returns 200 if terminal, or HTTP 202 with { runId, status } if still running.",
                  notes:
                    "Header: Idempotency-Key? · Body: { command, runtime?, provider?, policy?, timeoutSeconds?, visibility?, wait? }",
                },
                {
                  method: "GET",
                  path: "/v1/runs/:id",
                  scope: "any valid kbk_ key (owner-checked)",
                  summary:
                    "Fetch Run detail, Attempts, Leases, and ordered logs with optional ?afterSeq=N cursor.",
                },
                {
                  method: "POST",
                  path: "/v1/runs/:id/kill",
                  scope: "any valid kbk_ key (owner-checked)",
                  summary:
                    "Idempotent kill switch terminating an in-flight Run and tearing down its Sandbox Lease.",
                },
                {
                  method: "POST",
                  path: "/v1/races",
                  scope: "runs",
                  summary:
                    "Launch a parallel 2-to-4 provider Race running the same command across distinct providers.",
                  notes:
                    "Header: Idempotency-Key? · Body: { command, runtime?, providers[], presetId?, timeoutSeconds?, visibility? }",
                },
                {
                  method: "GET",
                  path: "/v1/races/:id",
                  scope: "any valid kbk_ key (owner-checked)",
                  summary:
                    "Read Race progress, Fastest and Cheapest winners, and per-provider telemetry.",
                },
              ],
            },
          ],
        },
        {
          id: "sessions-endpoints",
          title: "Stateful Sessions endpoints",
          blocks: [
            {
              kind: "endpoints",
              items: [
                {
                  method: "POST",
                  path: "/v1/sessions",
                  scope: "sessions (or sessions:demo + BYOK)",
                  summary:
                    "Provision and wait for a stateful Session sandbox, tracking TTL lease and initial state.",
                  notes:
                    "Header: Idempotency-Key? · Body: { provider?, policy?, ttlSeconds?, visibility? }",
                },
                {
                  method: "GET",
                  path: "/v1/sessions",
                  scope: "sessions | sessions:demo",
                  summary:
                    "List Sessions belonging to the authenticated apiKeyId (supports ?limit=N, default 25, max 100).",
                },
                {
                  method: "GET",
                  path: "/v1/sessions/:id",
                  scope: "sessions | sessions:demo",
                  summary:
                    "Get Session detail, active commands, Leases, and ordered logs (?afterSeq=N).",
                },
                {
                  method: "POST",
                  path: "/v1/sessions/:id/renew",
                  scope: "sessions | sessions:demo",
                  summary:
                    "Extend TTL from now up to HARD_SESSION_MAX_TTL_SECONDS (86400s from createdAt).",
                  notes: "Body: { ttlSeconds }",
                },
                {
                  method: "POST",
                  path: "/v1/sessions/:id/close",
                  scope: "sessions | sessions:demo",
                  summary:
                    "Gracefully tear down the sandbox, settle final USD usage, and release the Sandbox Lease.",
                },
                {
                  method: "POST",
                  path: "/v1/sessions/:id/kill",
                  scope: "sessions | sessions:demo",
                  summary:
                    "Force-kill the sandbox and cancel active leases (guarded against close-during-boot races).",
                },
                {
                  method: "POST",
                  path: "/v1/sessions/:id/exec",
                  scope: "sessions | sessions:demo",
                  summary:
                    "Run a synchronous foreground command bounded to <= 300s inside the Session.",
                  notes: "Body: { command, runtime?, cwd?, timeoutSeconds? }",
                },
                {
                  method: "POST",
                  path: "/v1/sessions/:id/commands",
                  scope: "sessions | sessions:demo",
                  summary:
                    "Start a detached 1h+ Session Command (max 4 concurrent active commands per Session).",
                  notes: "Header: Idempotency-Key? · Body: { command, runtime?, cwd? }",
                },
                {
                  method: "GET",
                  path: "/v1/sessions/:id/commands/:commandId",
                  scope: "sessions | sessions:demo",
                  summary:
                    "Poll detached command status, exit code, and incremental stdout/stderr (?afterSeq=N).",
                },
                {
                  method: "POST",
                  path: "/v1/sessions/:id/commands/:commandId/kill",
                  scope: "sessions | sessions:demo",
                  summary:
                    "Terminate a running detached process inside the Session.",
                },
                {
                  method: "PUT",
                  path: "/v1/sessions/:id/files?path=...",
                  scope: "sessions | sessions:demo",
                  summary:
                    "Stream raw file bytes (<= 25 MiB) into the Session sandbox via ephemeral File Storage.",
                },
                {
                  method: "GET",
                  path: "/v1/sessions/:id/files?path=...",
                  scope: "sessions | sessions:demo",
                  summary:
                    "Download raw file bytes (<= 25 MiB) with Cache-Control: no-store and nosniff headers.",
                },
                {
                  method: "PUT",
                  path: "/v1/sessions/:id/archive?dir=...",
                  scope: "sessions | sessions:demo",
                  summary:
                    "Upload and safely unpack a sanitized .tar.gz directory archive (<= 25 MiB compressed).",
                },
                {
                  method: "GET",
                  path: "/v1/sessions/:id/archive?dir=...",
                  scope: "sessions | sessions:demo",
                  summary:
                    "Pack a sandbox directory on remote host and stream back the .tar.gz archive (<= 25 MiB).",
                },
              ],
            },
          ],
        },
        {
          id: "error-envelope",
          title: "Uniform error envelope & status codes",
          blocks: [
            {
              kind: "code",
              title: "JSON error payload format",
              code: `{
  "error": {
    "code": "rate_limited",
    "message": "Shared real-session per-minute rate limit reached.",
    "retryable": true,
    "details": {
      "retryAfterMs": 12000
    }
  }
}`,
            },
            {
              kind: "table",
              caption: "HTTP status mappings returned by mapConvexErrorToResponse",
              columns: ["Status", "Error code", "Retryable", "Meaning"],
              rows: [
                ["400", "bad_request", "false", "Invalid arguments, malformed JSON, or path error"],
                ["401", "unauthorized", "false", "Missing or invalid Bearer kbk_ API key"],
                ["403", "forbidden", "false", "Missing scope, cross-key access, or missing BYOK headers"],
                ["404", "not_found", "false", "Unknown endpoint, runId, sessionId, or remote file"],
                ["409", "conflict", "false", "Session not ready or hard 24h TTL ceiling exhausted"],
                ["413", "payload_too_large", "false", "Upload or remote file/archive exceeds 25 MiB"],
                ["422", "no_provider", "false", "No configured healthy non-cooldown provider matched"],
                ["429", "rate_limited / concurrency_limit / budget_exceeded", "true / false", "Quota or concurrency limit hit; inspect retryAfterMs"],
                ["502", "provider_setup_error", "false", "Upstream provider rejected setup/auth configuration"],
                ["503", "all_providers_failed", "true", "All candidate providers failed during failover"],
                ["504", "timeout", "true", "Upstream Convex action or provider request exceeded deadline (POST /v1/runs returns 202 when the 45s sync wait expires)"],
              ],
            },
          ],
        },
      ],
    },
    {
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
              text: "@kubik-dev/sdk exports createKubikClient across Bun, Node 20+, and edge runtimes. Public entrypoints are @kubik-dev/sdk, @kubik-dev/sdk/remote, @kubik-dev/sdk/standalone, and @kubik-dev/sdk/routing (provider-specific subpaths @kubik-dev/sdk/providers/* are internal adapter bindings). Pass baseUrl and apiKey for Remote mode against Kubik's Convex HTTP Actions, or omit both to run Standalone in-process directly against installed Provider SDKs. Outside loopback hosts (localhost, 127.0.0.1, ::1), Remote mode requires https: base URLs and sets redirect: \"error\" on every fetch call so Authorization Bearer and X-Kubik-* BYOK headers cannot leak across plaintext HTTP or redirects.",
            },
            {
              kind: "table",
              caption: "KubikClientOptions fields",
              columns: ["Option", "Default", "Purpose"],
              rows: [
                ["baseUrl", "Optional (remote mode)", "Kubik HTTP API origin (for example https://api.kubik.my.id or your self-hosted Convex site URL); omit with apiKey for Standalone mode"],
                ["apiKey", "Optional (remote mode)", "Bearer kbk_ token; omit with baseUrl for Standalone mode"],
                ["credentials", "process.env", "Standalone mode provider credentials (daytonaApiKey, blaxelApiKey, blaxelWorkspace, instaboxApiKey, boxdApiKey, boxdRegion)"],
                ["policy", "fastest", "Standalone mode Routing Policy ({ strategy, chain, quickFallbackMs })"],
                ["fetch", "globalThis.fetch", "Custom fetch implementation for Remote mode tests or proxies"],
                ["defaultTimeoutMs", "90000", "Client-side wait ceiling for awaited runs (90s); detached cmd.wait() defaults to 4h (14400000ms)"],
                ["pollIntervalMs", "200", "Polling interval while waiting for run or command completion"],
                ["requestTimeoutMs", "30000", "Per-HTTP request AbortController timeout"],
                ["maxRetries", "2", "Maximum transient HTTP retries for GET, PUT, idempotent control routes, or requests with idempotencyKey"],
                ["retryBaseDelayMs", "250", "Initial exponential retry delay ceiling before equal jitter"],
                ["retryMaxDelayMs", "5000", "Maximum delay cap in ms for retry sleeps and parsed Retry-After headers"],
                ["onRetry", "Optional", "Telemetry callback receiving sanitized KubikRetryEvent details before each retry sleep"],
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
  providers: ["daytona", "blaxel", "instabox", "boxd"],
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
          id: "typed-error-handling",
          title: "Retries, AbortSignal & KubikError",
          blocks: [
            {
              kind: "paragraph",
              text: "Remote transport automatically retries GET, PUT, and idempotent POST requests on 408/429/5xx or network drops while respecting Retry-After headers, and poll loops tolerate up to 10 consecutive transient poll errors. Caller AbortSignal cancellation rejects with KubikError(499, \"aborted\", ..., false), matching isAbortError(error).",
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
    },
    {
      slug: "mcp",
      chapter: "07",
      kicker: "07 / MCP server",
      title: "MCP server",
      group: "Core platform",
      summary:
        "Connect MCP-compatible coding agents to Kubik via hosted https://mcp.kubik.my.id, local stdio (npx -y @kubik-dev/mcp), self-hosted HTTP, or standalone direct Provider execution.",
      sections: [
        {
          id: "hosted-endpoint",
          title: "Hosted remote endpoint",
          blocks: [
            {
              kind: "paragraph",
              text: "Connect Streamable HTTP MCP clients directly to https://mcp.kubik.my.id using a Kubik kbk_ API key in Authorization: Bearer. GET /health returns service status.",
            },
            {
              kind: "code",
              title: "Hosted MCP client config (https://mcp.kubik.my.id)",
              tabs: [
                {
                  label: "MCP JSON",
                  code: `{
  "mcpServers": {
    "kubik": {
      "url": "https://mcp.kubik.my.id",
      "headers": {
        "Authorization": "Bearer kbk_your_api_key"
      }
    }
  }
}`,
                },
                {
                  label: "curl probe",
                  code: `curl -sS https://mcp.kubik.my.id/health

curl -sS -X POST https://mcp.kubik.my.id \\
  -H "Content-Type: application/json" \\
  -H "Accept: application/json, text/event-stream" \\
  -H "MCP-Protocol-Version: 2025-11-25" \\
  -H "Authorization: Bearer kbk_your_api_key" \\
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'`,
                },
              ],
            },
            {
              kind: "callout",
              tone: "note",
              title: "Optional per-request BYOK headers",
              text: "Self-serve API keys with sessions:demo scope can pass X-Kubik-Daytona-Key, X-Kubik-Blaxel-Key + X-Kubik-Blaxel-Workspace, X-Kubik-Instabox-Key, or X-Kubik-Boxd-Key (+ optional X-Kubik-Boxd-Region) headers to provision real-provider Sessions without persisting keys on the server.",
            },
            {
              kind: "actions",
              items: [
                {
                  label: "Generate API key",
                  target: { type: "view", view: "routing" },
                },
                {
                  label: "Review Sessions guide",
                  target: { type: "doc", slug: "sessions" },
                },
              ],
            },
          ],
        },
        {
          id: "local-stdio",
          title: "Local stdio with npx",
          blocks: [
            {
              kind: "paragraph",
              text: "Run kubik-mcp-server locally over standard input/output via npx -y @kubik-dev/mcp. Auto-detection targets Hosted Kubik (https://api.kubik.my.id) or a Self-Hosted server when KUBIK_API_KEY is present, and falls back to Standalone in-process Provider execution otherwise.",
            },
            {
              kind: "code",
              title: "Local stdio MCP configs across Hosted Kubik, Self-Hosted, and Standalone",
              tabs: [
                {
                  label: "Hosted Kubik",
                  code: `{
  "mcpServers": {
    "kubik": {
      "command": "npx",
      "args": ["-y", "@kubik-dev/mcp"],
      "env": {
        "KUBIK_API_KEY": "kbk_your_api_key"
      }
    }
  }
}`,
                },
                {
                  label: "Self-Hosted",
                  code: `{
  "mcpServers": {
    "kubik": {
      "command": "npx",
      "args": ["-y", "@kubik-dev/mcp"],
      "env": {
        "KUBIK_BASE_URL": "https://kubik.internal.company.com",
        "KUBIK_API_KEY": "kbk_your_self_hosted_key"
      }
    }
  }
}`,
                },
                {
                  label: "Standalone",
                  code: `{
  "mcpServers": {
    "kubik": {
      "command": "npx",
      "args": [
        "-y",
        "-p",
        "@kubik-dev/mcp",
        "-p",
        "@daytonaio/sdk",
        "-p",
        "@insforge/instabox-sdk",
        "kubik-mcp-server"
      ],
      "env": {
        "KUBIK_MODE": "standalone",
        "KUBIK_ROUTING_POLICY": "cheapest",
        "DAYTONA_API_KEY": "dtn_...",
        "INSTABOX_API_KEY": "ibk_..."
      }
    }
  }
}`,
                },
              ],
            },
            {
              kind: "callout",
              tone: "note",
              title: "Optional peer Provider packages",
              text: "Remote modes install zero cloud Provider SDKs. Only Standalone mode loads @daytonaio/sdk, @blaxel/core, @insforge/instabox-sdk, or @boxd-sh/sdk for the Providers you enable.",
            },
          ],
        },
        {
          id: "self-hosted-http",
          title: "Self-hosted Streamable HTTP & Cloudflare Worker",
          blocks: [
            {
              kind: "paragraph",
              text: "Run your own HTTP MCP server either via Node Express (TRANSPORT=http) or deploy the edge Cloudflare Worker from workers/mcp/ in front of your Self-Hosted or Convex deployment.",
            },
            {
              kind: "code",
              title: "Self-hosted Streamable HTTP & Cloudflare Worker deployment",
              tabs: [
                {
                  label: "Node HTTP (TRANSPORT=http)",
                  code: `# Multi-tenant Remote HTTP server (/ + GET /health)
TRANSPORT=http \\
HOST=0.0.0.0 \\
PORT=3000 \\
ALLOWED_HOSTS=mcp.company.internal \\
ALLOWED_ORIGINS=mcp.company.internal,app.company.internal \\
KUBIK_BASE_URL=https://api.company.internal \\
npx -y @kubik-dev/mcp

# Single-key Standalone HTTP server behind MCP_AUTH_TOKEN
TRANSPORT=http \\
HOST=0.0.0.0 \\
PORT=3000 \\
ALLOWED_HOSTS=mcp.company.internal \\
KUBIK_MODE=standalone \\
MCP_AUTH_TOKEN=replace_with_long_random_secret \\
DAYTONA_API_KEY=dtn_... \\
npx -y -p @kubik-dev/mcp -p @daytonaio/sdk kubik-mcp-server`,
                },
                {
                  label: "Cloudflare Worker",
                  code: `# Build workspace packages first, then deploy workers/mcp/ with Node (npm + cf)
bun run sdk:build && bun run mcp:build
cd workers/mcp
npm install
npx cf deploy

# Example bindings in workers/mcp/cloudflare.config.ts:
# KUBIK_API_ORIGIN = "https://<your-deployment>.convex.site"
# ALLOWED_HOSTS    = "mcp.company.internal"
# ALLOWED_ORIGINS  = "mcp.company.internal,app.company.internal"`,
                },
              ],
            },
          ],
        },
        {
          id: "configuration-reference",
          title: "Configuration & environment variables",
          blocks: [
            {
              kind: "table",
              caption: "@kubik-dev/mcp runtime configuration and defaults",
              columns: ["Variable", "Default", "Purpose"],
              rows: [
                ["KUBIK_MODE", "Auto", "Force remote or standalone mode (auto-selects remote when KUBIK_API_KEY is set or on unconfigured HTTP)"],
                ["KUBIK_API_KEY", "Unset", "Kubik kbk_ API key (required in remote stdio; optional on HTTP when callers pass Bearer tokens)"],
                ["KUBIK_BASE_URL / KUBIK_HTTP_URL", "https://api.kubik.my.id", "Remote Kubik HTTP origin (non-loopback targets require https://; KUBIK_BASE_URL takes precedence)"],
                ["TRANSPORT", "stdio", "stdio or http (mounts Streamable HTTP on / plus GET /health)"],
                ["HOST / PORT", "127.0.0.1 / 3000", "HTTP listen host and TCP port when TRANSPORT=http"],
                ["ALLOWED_HOSTS", "Loopback only", "Required comma-separated Host allowlist when binding HTTP beyond loopback"],
                ["ALLOWED_ORIGINS", "ALLOWED_HOSTS", "Optional comma-separated bare Origin hostnames (e.g. mcp.company.internal,app.company.internal) for browser/extension CSRF checks on non-loopback HTTP binds"],
                ["MCP_AUTH_TOKEN", "Unset", "Static Bearer token required when exposing Standalone mode on non-loopback HTTP, and also gates shared-key Remote HTTP when paired with KUBIK_API_KEY"],
                ["KUBIK_CLOSE_ON_EXIT", "true (Standalone) / false (Remote)", "Call closeAll() on exit signals/stdin close so Standalone Sandbox Leases close cleanly while Remote Sessions persist"],
                ["KUBIK_ROUTING_POLICY", "fastest", "Standalone Routing Policy (fastest, cheapest, or failover_chain)"],
                ["KUBIK_ROUTING_CHAIN", "daytona,blaxel,instabox,boxd", "Comma-separated Standalone Provider failover order"],
                ["KUBIK_QUICK_FALLBACK_MS", "2000", "Standalone failover_chain stall deadline in milliseconds"],
                ["KUBIK_BYOK_*", "Unset", "Explicit Remote BYOK secrets (KUBIK_BYOK_DAYTONA_API_KEY, KUBIK_BYOK_BL_API_KEY, KUBIK_BYOK_BL_WORKSPACE, KUBIK_BYOK_INSTABOX_API_KEY, KUBIK_BYOK_BOXD_API_KEY, KUBIK_BYOK_BOXD_REGION)"],
                ["KUBIK_REMOTE_BYOK", "false", "Set true to opt into forwarding ambient shell Provider keys as Remote BYOK headers"],
              ],
            },
          ],
        },
        {
          id: "tools-resources-prompts",
          title: "Tools, Resources, and Prompts",
          blocks: [
            {
              kind: "table",
              caption: "18 MCP tools exposed by kubik-mcp-server",
              columns: ["Category", "Tools", "Highlights"],
              rows: [
                ["Providers & Routing (2)", "kubik_list_providers, kubik_route_preview", "Inspect health, hourly pricing, Cooldown state, and compute a read-only Route Preview"],
                ["Ephemeral Runs (3)", "kubik_create_run, kubik_get_run, kubik_kill_run", "Routed single-command Runs with progress streaming, after_seq log pagination, and kill"],
                ["Parallel Races (2)", "kubik_create_race, kubik_get_race", "Simultaneous 2-to-4 Provider Races comparing boot, command time, and USD cost"],
                ["Sessions & Commands (9)", "kubik_create_session, kubik_list_sessions, kubik_get_session, kubik_renew_session_ttl, kubik_close_session, kubik_exec_session, kubik_start_session_command, kubik_get_session_command, kubik_kill_session_command", "Stateful 1h+ Sessions with <= 300s foreground exec, detached Session Commands, TTL renewal, and settlement"],
                ["Inline Files (2)", "kubik_write_session_file, kubik_read_session_file", "Inline UTF-8 or base64 single-file read/write under /tmp/... (<= 1 MiB decoded write limit)"],
              ],
            },
            {
              kind: "bullets",
              items: [
                {
                  label: "4 read-only JSON Resources",
                  text: "Read kubik://providers, kubik://runs/{runId}, kubik://races/{raceId}, and kubik://sessions/{sessionId} with automatic secret scrubbing.",
                },
                {
                  label: "2 workflow Prompts",
                  text: "Use kubik_race_and_recommend (with runtime autocompletion) to compare Providers and recommend a Routing Policy, or kubik_debug_in_session (with Provider autocompletion) to iterate under /tmp/... and close cleanly.",
                },
              ],
            },
            {
              kind: "callout",
              tone: "warning",
              title: "Portable paths and Session teardown",
              text: "Write files under /tmp/... (for example /tmp/work/main.py) because Providers such as InstaBox run sandboxes as non-root uid=1000, keep inline file writes within 1 MiB, and call kubik_close_session when finished to settle cost and release the Sandbox Lease.",
            },
          ],
        },
        {
          id: "security-and-lifecycle",
          title: "Security boundaries & exit teardown",
          blocks: [
            {
              kind: "bullets",
              items: [
                {
                  label: "Multi-tenant Bearer isolation",
                  text: "HTTP deployments construct a fresh KubikClient and McpServer per request from the caller's Authorization Bearer header and never inject server KUBIK_BYOK_* keys onto external tenant requests.",
                },
                {
                  label: "Fail-closed HTTP & Origin checks",
                  text: "Non-loopback HTTP binds reject startup without ALLOWED_HOSTS (and MCP_AUTH_TOKEN in Standalone mode) and enforce Origin validation against ALLOWED_ORIGINS / ALLOWED_HOSTS.",
                },
                {
                  label: "25,000-character budget & redaction",
                  text: "All tool and Resource payloads stay within 25,000 characters (CHARACTER_LIMIT = 25000) with clean log, list, and file truncation while scrubbing kbk_*, dtn_*, bl_*, ibk_*, bxd_*, Bearer tokens, and configured secrets from tools, Resources, progress notifications, and server error logs.",
                },
                {
                  label: "Exit teardown (KUBIK_CLOSE_ON_EXIT)",
                  text: "Standalone stdio processes call closeAll() on exit signals or stdin close so zero Sandbox Leases leak, while Remote servers keep durable Sessions alive across agent reconnects under Convex TTL reaping.",
                },
                {
                  label: "Host filesystem isolation",
                  text: "Inline file tools never read local host paths and reject .. traversal segments and NUL bytes.",
                },
              ],
            },
            {
              kind: "actions",
              items: [
                {
                  label: "Generate API key",
                  target: { type: "view", view: "routing" },
                },
                {
                  label: "Open Security & self-hosting",
                  target: { type: "doc", slug: "security" },
                },
              ],
            },
          ],
        },
      ],
    },
    {
      slug: "security",
      chapter: "08",
      kicker: "08 / Security & self-hosting",
      title: "Security & self-hosting",
      group: "Operations",
      summary:
        "Workspace owner isolation, budget & rate-limit tables, BYOK/Sentry scrubbing, environment variables, and local/production deployment workflow.",
      sections: [
        {
          id: "ownership-and-visibility",
          title: "Ownership & visibility",
          blocks: [
            {
              kind: "paragraph",
              text: "Ownership routes through resolveOwnerId() in convex/ownership.ts (checking ctx.auth.getUserIdentity() tokenIdentifier with subject fallback first, then falling back to anon:<sha256(ownerSecret)>).",
            },
            {
              kind: "bullets",
              items: [
                {
                  label: "Public demos vs private workloads",
                  text: "UI Quick Runs, Races, and 2m demo sessions default to visibility: \"public\" (readable by visitors with isOwner: false). BYOK, SDK, and operator CLI sessions default to visibility: \"private\".",
                },
                {
                  label: "Owner-locked writes",
                  text: "killRun, killSession, revokeApiKey, updateRoutingPolicy, promoteRacePolicy, toggleProviderFault, and launchDemoSession enforce requireOwnerId and cross-owner 403 checks. Operator keys (ownerId: \"operator\") stay invisible to browser queries.",
                },
                {
                  label: "HTTP key scoping",
                  text: "GET /v1/sessions filters strictly by auth.apiKeyId, and all /v1/* item endpoints verify doc.apiKeyId === auth.apiKeyId.",
                },
              ],
            },
          ],
        },
        {
          id: "guardrails-and-quotas",
          title: "Rate limits & budget circuit breakers",
          blocks: [
            {
              kind: "table",
              caption: "Enforced limits in convex/guardrails.ts and convex/apiKeys.ts",
              columns: ["Guardrail", "Default limit", "Scope & behavior"],
              rows: [
                ["Daily Runs USD cap", "$2.00 / UTC day", "Trips shared real runs until UTC midnight or BYOK"],
                ["Daily Sessions USD cap", "$5.00 / UTC day", "Tracks real session spend independently of Runs"],
                ["UI Demo Session sub-cap", "min($0.50, 20% of cap)/day", "Max 1 active UI demo reserving operator slots"],
                ["Shared Runs rate limits", "10/min & 200/day per scope; 20/min & 250/day global", "Via @convex-dev/rate-limiter; bypassed only with BYOK"],
                ["UI Demo Session rate limits", "2/min & 15/day", "Isolated under key \"shared:ui:demo\""],
                ["Shared Sessions rate limits", "3/min per scope; 6/min & 60/day global", "Protects deployment provider concurrency"],
                ["Active shared real sessions", "3 concurrent default (cap 50)", "Checked before session provisioning"],
                ["API key creation quota", "Max 25 active keys per owner, then 10/hr per owner & 200/hr global", "Key cap checked prior to rate-limit consumption"],
                ["Run timeout clamp", "5s to 60s (default 30s)", "Normalized server-side across UI and HTTP callers"],
              ],
            },
          ],
        },
        {
          id: "redaction-and-hardening",
          title: "Telemetry redaction & bundle security",
          blocks: [
            {
              kind: "bullets",
              items: [
                {
                  label: "Sentry BYOK & ownerSecret scrubbing",
                  text: "Frontend beforeSend/beforeBreadcrumb (src/lib/sentry.ts) and Convex server Envelopes (convex/providers/sentry.ts) strip kbk_*, dtn_*, bl_*, ibk_*, bxd_*, Authorization: Bearer headers, BYOK keys, and ownerSecret values while preserving safe metadata tags.",
                },
                {
                  label: "HTTP & CSP headers",
                  text: "vercel.json sets frozen-lockfile installs, Strict-Transport-Security, X-Frame-Options: DENY, X-Content-Type-Options: nosniff, Referrer-Policy, and Content-Security-Policy.",
                },
              ],
            },
          ],
        },
        {
          id: "environment-variables",
          title: "Environment variables",
          blocks: [
            {
              kind: "table",
              caption: "Frontend (.env.local / Vercel) and Convex (.env.convex / Convex env) configuration",
              columns: ["Variable", "Scope", "Required", "Purpose"],
              rows: [
                ["VITE_CONVEX_URL", "Frontend", "Yes", "Convex deployment API / WebSocket URL"],
                ["VITE_CONVEX_SITE_URL", "Frontend", "Optional", "Convex HTTP Actions origin for /v1/* docs and SDK snippets"],
                ["VITE_SENTRY_DSN", "Frontend", "Optional", "Enables redacted @sentry/react error boundary capture"],
                ["VITE_SENTRY_ENVIRONMENT", "Frontend", "Optional", "Frontend Sentry environment label"],
                ["DAYTONA_API_KEY", "Convex env", "Optional", "Shared server credential for Daytona"],
                ["BL_API_KEY / BL_WORKSPACE / BL_REGION", "Convex env", "Optional", "Shared Blaxel credentials (region optional)"],
                ["INSTABOX_API_KEY", "Convex env", "Optional", "Shared server credential for InstaBox"],
                ["BOXD_API_KEY / BOXD_REGION", "Convex env", "Optional", "Shared Boxd credentials (region optional)"],
                ["DAILY_BUDGET_CAP_USD", "Convex env", "Optional", "Overrides shared Runs USD cap (default 2.00)"],
                ["SESSION_DAILY_BUDGET_CAP_USD", "Convex env", "Optional", "Overrides shared Sessions USD cap (default 5.00)"],
                ["SESSION_MAX_TTL_SECONDS", "Convex env", "Optional", "Max session TTL clamp (default 14400, max 86400)"],
                ["MAX_ACTIVE_REAL_SESSIONS", "Convex env", "Optional", "Concurrent shared real sessions limit (default 3)"],
                ["SENTRY_DSN / SENTRY_ENVIRONMENT", "Convex env", "Optional", "Enables scrubbed Node action Envelope error reports"],
              ],
            },
          ],
        },
        {
          id: "local-and-prod-deploy",
          title: "Local development & deployment",
          blocks: [
            {
              kind: "code",
              title: "Local dev, verification suite, and production deploy",
              code: `# Local development (anonymous or linked Convex + Vite)
bun install
cp .env.example .env.local
bun run dev
bun run seed

# Verification gate
bun run codegen
bun run check

# Production deployment (Convex + Vercel)
bunx convex deploy
bunx convex run providers:seedProviders --prod
bun run env:sync:prod
bun run deploy:preview
bun run deploy`,
            },
          ],
        },
      ],
    },
  ];
}
