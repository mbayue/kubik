import type { DocPage } from "./types";

export function getSecurityDocPage(): DocPage {
  return {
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
                text: 'UI Quick Runs, Races, and 2m demo sessions default to visibility: "public" (readable by visitors with isOwner: false). BYOK, SDK, and operator CLI sessions default to visibility: "private".',
              },
              {
                label: "Owner-locked writes",
                text: 'killRun, killSession, revokeApiKey, updateRoutingPolicy, promoteRacePolicy, toggleProviderFault, and launchDemoSession enforce requireOwnerId and cross-owner 403 checks. Operator keys (ownerId: "operator") stay invisible to browser queries.',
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
        id: "docker-host-isolation",
        title: "Local Docker and host access",
        blocks: [
          {
            kind: "callout",
            tone: "warning",
            title: "Restrict Docker to trusted callers and images",
            text: "Docker containers share the Engine host kernel and lack VM isolation. The daemon can access guest files, including Session secrets. Keep the daemon private. Pin docker if the workload must stay on this Engine because automatic routing can fail over to the cloud.",
          },
          {
            kind: "paragraph",
            text: "Kubik drops all Linux capabilities, enables no-new-privileges, limits each container to 256 processes and applies CPU and memory limits. It creates no host bind mounts and publishes no host ports. These settings still allow outbound traffic by default.",
          },
          {
            kind: "paragraph",
            text: "Only the Standalone process or self-hosted operator can configure the Engine. To prevent server-side request forgery, Kubik never uses HTTP request data to choose the daemon. There is no Docker BYOK header. After configuring self-hosted Convex, run providers:seedProviders to refresh availability. Hosted kubik.my.id omits Docker.",
          },
          {
            kind: "paragraph",
            text: "Docker usage costs $0 in Kubik and consumes no cloud budget. Shared Run and Session rate limits, Sandbox Leases and Session slots still apply. Local xlarge needs no BYOK. A cloud Provider in the same Race must independently meet all cloud limits.",
          },
        ],
      },
      {
        id: "guardrails-and-quotas",
        title: "Rate limits & daily spend caps",
        blocks: [
          {
            kind: "table",
            caption:
              "Enforced limits in convex/guardrails.ts and convex/apiKeys.ts",
            columns: ["Guardrail", "Default limit", "Scope & behavior"],
            rows: [
              [
                "Daily Runs USD cap",
                "$2.00 / UTC day",
                "Blocks shared cloud Runs until UTC midnight. Local Docker, BYOK and Standalone Runs consume no shared cloud budget",
              ],
              [
                "Daily Sessions USD cap",
                "$5.00 / UTC day",
                "Tracks real session spend independently of Runs",
              ],
              [
                "Session worst-case budget check",
                "Today's spend + worst case <= cap",
                "Shared-key Sessions, including demo Sessions, check before boot that today's Session spend plus price at the requested Sandbox Size times TTL (the most expensive fitting Provider) fits the daily Sessions cap or demo sub-cap; TTL renewal checks the added seconds the same way. BYOK skips the check",
              ],
              [
                "UI Demo Session sub-cap",
                "$2.00 / UTC day",
                "Part of the Sessions cap and never above it; up to 3 active UI demos, never in the last real session slot",
              ],
              [
                "Website Sandbox Size limit",
                "Up to large on shared keys",
                "On kubik.my.id, browser Runs and Sessions can request small to large on shared keys; xlarge needs BYOK keys and returns 403 size_requires_byok otherwise. Website Races always use shared keys, so they stop at large. API keys with runs, sessions or sessions:demo scope can use every size",
              ],
              [
                "Shared Runs rate limits",
                "Website: 5/min & 30/day per visitor; API keys: 10/min & 200/day per key; 60/min & 2,000/day global",
                'Visitor is the workspace owner, falling back to "shared:ui" with no owner; via @convex-dev/rate-limiter; paid by every shared-key Run and every Race, while BYOK Runs bypass these shared limits and the daily USD cap and pay the dedicated BYOK Run per-minute buckets instead; Standalone mode has no Kubik limits',
              ],
              [
                "BYOK Runs rate limits",
                "30/min per key or workspace owner; 180/min global",
                "Dedicated buckets that protect deployment Convex action concurrency without consuming shared Run buckets or the daily USD cap; keyed per API key for SDK Runs and per workspace owner for website Runs; Standalone mode has no Kubik limits",
              ],
              [
                "UI Demo Session rate limits",
                "2/min & 3/day per visitor; 100/day global",
                'Keyed per workspace owner, falling back to "shared:ui:demo"; demos also use the 3/min per-scope and 6/min global Sessions buckets, but not the 60/day one',
              ],
              [
                "Shared Sessions rate limits",
                "3/min per scope; 6/min & 60/day global",
                "Protects deployment provider concurrency",
              ],
              [
                "BYOK Sessions rate limits",
                "20/min per key or workspace owner; 120/min global",
                "Dedicated buckets that protect deployment Convex action concurrency without consuming shared Session buckets or daily caps; Standalone mode has no Kubik limits",
              ],
              [
                "Active shared real sessions",
                "6 concurrent default (cap 50)",
                "Checked before session provisioning; 1 slot reserved for operator and API-key Sessions",
              ],
              [
                "Daily Run Explanations USD cap",
                "$2.00 / UTC day",
                "Set by EXPLANATION_DAILY_BUDGET_CAP_USD; pauses Explain until UTC midnight",
              ],
              [
                "Run Explanation rate limits",
                "10/hr & 30/day per owner; 2,000/day global",
                "Saved explanations are free and never count; retrying a failed one does",
              ],
              [
                "API key creation quota",
                "Max 25 active keys per owner, then 10/hr per owner & 200/hr global",
                "Key cap checked prior to rate-limit consumption",
              ],
              [
                "Run timeout clamp",
                "5s to 60s (default 30s)",
                "Normalized server-side across UI and HTTP callers",
              ],
            ],
          },
          {
            kind: "paragraph",
            text: "In Remote mode (HTTP API, SDK remote, MCP), stateless BYOK covers Runs, Sessions and their Plans, never Races. BYOK credentials travel only as in-memory action arguments, never through tables or scheduled jobs, so a BYOK Run executes while its request is open and wait: false returns 400 bad_request. BYOK Runs skip shared Run limits, the daily budget and shared Provider health, and never fall back to a shared key; in hosted and self-hosted Convex they still pay the dedicated BYOK per-minute Run buckets, and Standalone mode has no Kubik limits. Shared-key Run limits apply to Docker and cloud Providers. Only shared cloud usage counts against the $2.00/day Runs budget.",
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
                text: "Frontend beforeSend/beforeBreadcrumb (src/lib/sentry.ts) and Convex server Envelopes (convex/providers/sentry.ts) strip kbk_*, dtn_*, bl_*, ibk_*, bxd_*, lx_*, tk_*, vcp_*, vci_*, vca_*, vcr_*, vck_*, fm2_* Fly tokens and FlyV1 headers, length-guarded key-* Archil keys, Modal ak-*/as- token pairs, length-guarded boat_* and box_* boat.dev keys, smk_* Smol Machines keys, Vercel, Fly.io Sprites, Archil, boat.dev and Smol Machines BYOK headers, Archil's X-Archil-Token port tokens, boat.dev ASCII_TOKEN hosting tokens and signed file-transfer URLs, Smol Machines signed port links (https://p<port>-<token>.apps.smolmachines.com), Authorization: Bearer headers, BYOK keys, and ownerSecret values while preserving safe metadata tags.",
              },
              {
                label: "Session env & secrets zero-persistence",
                text: "Sessions and Session Commands accept caller-supplied env and secrets maps (ADR-0012). Convex persists only envNames, secretNames and an internal envHash (SHA-256 of the canonical payload, stripped from every public response); no table, _scheduled_functions entry, sessionLogs row, HTTP response, or Sentry event ever stores a raw secret value. Values live in memory for one action call and inside the guest under /tmp/.kubik (0700 directory, 0600 files), and scheduled poll ticks recover them from the guest at tick time for stream redaction. Validation rejects reserved names (LD_PRELOAD, BASH_ENV, ENV, IFS, DYLD_*, KUBIK_* and others), NUL bytes, env/secrets key overlap, and payloads above 64 variables or 65,536 UTF-8 bytes, with 400 bad_request messages that name only the variable, never a value. The CLI reads secret values from the process environment via --secret-env KEY, never from argv or shell history.",
              },
              {
                label: "HTTP & CSP headers",
                text: "vercel.json sets frozen-lockfile installs, Strict-Transport-Security, X-Content-Type-Options: nosniff, Referrer-Policy, and Content-Security-Policy, whose frame-ancestors allows embedding only from https://app.merryshipmas.com. The same origin is allowed in script-src and connect-src for the Merry Shipmas user counter (u.js), which reads only its own ms_uid_v1 storage key (localStorage, falling back to sessionStorage, then memory) and sends the random visitor id stored there, the project slug kubik, channel web, tester_tag when the page URL has ?tester_tag=, and role when the tag sets data-role. It sends with navigator.sendBeacon, falling back to a POST fetch with credentials: include; the browser adds its usual User-Agent and Origin headers, and Merry Shipmas's server sees the request's source IP. Because u.js runs on the kubik.my.id origin it could read kubik_owner_secret and session BYOK keys; that risk is accepted in ADR 0006.",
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
            caption:
              "Frontend (.env.local / Vercel) and Convex (.env.convex / Convex env) configuration",
            columns: ["Variable", "Scope", "Required", "Purpose"],
            rows: [
              [
                "VITE_CONVEX_URL",
                "Frontend",
                "Yes",
                "Convex deployment API / WebSocket URL",
              ],
              [
                "VITE_CONVEX_SITE_URL",
                "Frontend",
                "Optional",
                "Convex HTTP Actions origin for /v1/* docs and SDK snippets",
              ],
              [
                "VITE_SENTRY_DSN",
                "Frontend",
                "Optional",
                "Enables redacted @sentry/react error boundary capture",
              ],
              [
                "VITE_SENTRY_ENVIRONMENT",
                "Frontend",
                "Optional",
                "Frontend Sentry environment label",
              ],
              [
                "DAYTONA_API_KEY",
                "Convex env",
                "Optional",
                "Shared server credential for Daytona",
              ],
              [
                "BL_API_KEY / BL_WORKSPACE / BL_REGION",
                "Convex env",
                "Optional",
                "Shared Blaxel credentials (region optional)",
              ],
              [
                "INSTABOX_API_KEY",
                "Convex env",
                "Optional",
                "Shared server credential for InstaBox",
              ],
              [
                "BOXD_API_KEY / BOXD_REGION",
                "Convex env",
                "Optional",
                "Shared Boxd credentials (region optional)",
              ],
              [
                "LUXOR_API_KEY",
                "Convex env",
                "Optional",
                "Shared server credential for Luxor (@luxorai/sandbox); per-request BYOK uses X-Kubik-Luxor-Key",
              ],
              [
                "MODAL_TOKEN_ID / MODAL_TOKEN_SECRET / MODAL_ENVIRONMENT",
                "Convex env",
                "Optional",
                "Shared server credentials for Modal (both tokens required together; environment optional); per-request BYOK uses X-Kubik-Modal-Token-Id + X-Kubik-Modal-Token-Secret",
              ],
              [
                "VERCEL_TOKEN / VERCEL_TEAM_ID / VERCEL_PROJECT_ID",
                "Convex env",
                "Optional",
                "Shared server credentials for Vercel Sandbox (all three required together); per-request BYOK uses X-Kubik-Vercel-Token + X-Kubik-Vercel-Team-Id + X-Kubik-Vercel-Project-Id",
              ],
              [
                "SPRITES_TOKEN",
                "Convex env",
                "Optional",
                "Shared server credential for Fly.io Sprites (plain fetch REST adapter, no Provider SDK); per-request BYOK uses X-Kubik-Sprites-Key",
              ],
              [
                "ARCHIL_API_KEY / ARCHIL_REGION",
                "Convex env",
                "Optional",
                "Shared server credentials for Archil (both required together, because a key is bound to the region it was created in); per-request BYOK uses X-Kubik-Archil-Key + X-Kubik-Archil-Region",
              ],
              [
                "BOAT_API_KEY",
                "Convex env",
                "Optional",
                "Shared server credential for boat.dev, also used in Standalone mode. Per-request BYOK uses X-Kubik-Boat-Key",
              ],
              [
                "SMOL_CLOUD_TOKEN",
                "Convex env",
                "Optional",
                "Shared server credential for Smol Machines (plain fetch REST adapter, no Provider SDK); per-request BYOK uses X-Kubik-Smolmachines-Key on Sessions, Runs and Plan",
              ],
              [
                "KUBIK_DOCKER_ENABLED",
                "Standalone or self-hosted Convex",
                "Optional",
                "Set to 1 or true to enable local Docker containers",
              ],
              [
                "DOCKER_HOST",
                "Standalone or self-hosted Convex",
                "Optional",
                "Override the Docker socket, named pipe or network endpoint after opt-in",
              ],
              [
                "KUBIK_DOCKER_IMAGE",
                "Standalone or self-hosted Convex",
                "Optional",
                "Override the runtime default image after opt-in",
              ],
              [
                "DAILY_BUDGET_CAP_USD",
                "Convex env",
                "Optional",
                "Overrides shared Runs USD cap (default 2.00; 0 disables the daily USD cap while keeping rate limits)",
              ],
              [
                "SESSION_DAILY_BUDGET_CAP_USD",
                "Convex env",
                "Optional",
                "Overrides shared Sessions USD cap (default 5.00; 0 disables both total and demo daily USD caps)",
              ],
              [
                "SESSION_MAX_TTL_SECONDS",
                "Convex env",
                "Optional",
                "Max session TTL clamp (default 14400, max 86400)",
              ],
              [
                "MAX_ACTIVE_REAL_SESSIONS",
                "Convex env",
                "Optional",
                "Concurrent shared real sessions limit (default 6, max 50; 1 slot reserved for operator and API-key Sessions)",
              ],
              [
                "SENTRY_DSN / SENTRY_ENVIRONMENT",
                "Convex env",
                "Optional",
                "Enables scrubbed Node action Envelope error reports",
              ],
              [
                "NEBIUS_API_KEY / NEBIUS_MODEL_ID",
                "Convex env",
                "Optional",
                "Run Explanations on Nebius Token Factory; Explain is hidden unless both are set. The key is redacted by exact value",
              ],
              [
                "NEBIUS_FALLBACK_MODEL_ID",
                "Convex env",
                "Optional",
                "Model for the one retry after a first-token stall (default: the same model)",
              ],
              [
                "EXPLANATION_DAILY_BUDGET_CAP_USD",
                "Convex env",
                "Optional",
                "Overrides the shared Run Explanations USD cap (default 2.00; 0 disables the daily USD cap)",
              ],
              [
                "RETENTION_DAYS",
                "Convex env",
                "Optional",
                "Days to keep finished Runs, Races, Sessions and idempotency records (default 30, max 3650). 0 disables the daily prune",
              ],
            ],
          },
        ],
      },
      {
        id: "self-hosting-compose",
        title: "One-command self-hosting (Docker Compose)",
        blocks: [
          {
            kind: "paragraph",
            text: "Run Kubik on your own machine or private server with docker-compose.yml (open-source Convex backend + hardened non-root web console on 127.0.0.1:3000). Optional profiles add the Convex dashboard (--profile dashboard on 127.0.0.1:6791) and Streamable HTTP MCP server (--profile mcp on 127.0.0.1:3333). Copy .env.selfhost.example to .env.selfhost for unlimited daily budgets (DAILY_BUDGET_CAP_USD=0, SESSION_DAILY_BUDGET_CAP_USD=0, EXPLANATION_DAILY_BUDGET_CAP_USD=0) while keeping rate limits active.",
          },
          {
            kind: "code",
            title: "Self-host with Docker Compose and bootstrap script",
            code: `# 1. Configure self-hosted env (defaults to 0 = unlimited USD caps)
cp .env.selfhost.example .env.selfhost

# 2. Start self-hosted Convex backend + Kubik web console
docker compose up -d
# Optional: include MCP server and Convex dashboard
# docker compose --profile mcp --profile dashboard up -d
# Optional (trusted private hosts only): opt in to Local Docker Provider
# docker compose -f docker-compose.yml -f docker-compose.local-docker.yml up -d

# 3. Generate the self-hosted admin key and paste it into .env.selfhost
docker compose exec backend ./generate_admin_key.sh

# 4. Sync allowlisted env vars via stdin, deploy Convex functions, and seed Providers
bun run selfhost:bootstrap`,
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
  };
}
