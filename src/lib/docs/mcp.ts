import type { DocPage } from "./types";

export function getMcpDocPage(): DocPage {
  return {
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
            text: "Self-serve API keys with sessions:demo scope can pass X-Kubik-Daytona-Key, X-Kubik-Blaxel-Key + X-Kubik-Blaxel-Workspace, X-Kubik-Instabox-Key, X-Kubik-Boxd-Key (+ optional X-Kubik-Boxd-Region), X-Kubik-Luxor-Key, X-Kubik-Modal-Token-Id + X-Kubik-Modal-Token-Secret (+ optional X-Kubik-Modal-Environment), X-Kubik-Vercel-Token + X-Kubik-Vercel-Team-Id + X-Kubik-Vercel-Project-Id (all three required together), X-Kubik-Sprites-Key, X-Kubik-Archil-Key + X-Kubik-Archil-Region (both required together), X-Kubik-Boat-Key, or X-Kubik-Smolmachines-Key headers to provision real-provider Sessions without persisting keys on the server. In Remote mode, BYOK covers Runs, Sessions and their Plans; Races use the deployment's shared keys and limits. A BYOK Run uses only the Providers your keys unlock and needs wait=true, because Kubik never stores BYOK credentials (see Security & self-hosting).",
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
              {
                label: "Open Security & self-hosting",
                target: { type: "doc", slug: "security" },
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
            text: "Run kubik-mcp-server locally over standard input/output via npx -y @kubik-dev/mcp. Auto-detection targets Hosted Kubik (https://api.kubik.my.id) or a self-hosted server when KUBIK_API_KEY is present, and falls back to Standalone in-process Provider execution otherwise.",
          },
          {
            kind: "code",
            title:
              "Local stdio MCP configs across Hosted Kubik, Self-hosted, and Standalone",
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
                label: "Self-hosted",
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
                label: "Local Docker",
                code: `{
  "mcpServers": {
    "kubik": {
      "command": "npx",
      "args": ["-y", "@kubik-dev/mcp"],
      "env": {
        "KUBIK_MODE": "standalone",
        "KUBIK_DOCKER_ENABLED": "1"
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
            tone: "warning",
            title: "Local Docker over stdio",
            text: 'Use a running Docker Engine for trusted workloads. Each container shares the host kernel and lacks VM isolation. Set provider to "docker" on kubik_create_run or kubik_create_session to prevent cloud failover. Docker costs $0, supports OCI Custom Images and has no Preview URLs. Hosted MCP has no Docker Provider or Docker BYOK header.',
          },
          {
            kind: "callout",
            tone: "note",
            title: "Optional peer Provider packages",
            text: "Remote modes install zero cloud Provider SDKs. Only Standalone mode loads @daytonaio/sdk, @blaxel/core, @insforge/instabox-sdk, @boxd-sh/sdk, @luxorai/sandbox, modal, @vercel/sandbox or disk for the Providers you enable (Luxor and Modal require Node 22+ or Bun; Vercel Sandbox requires Node 22.19+ and does not load under Bun's undici shim; disk is Archil's SDK, published under a generic npm name, and requires Node 22.19+). Fly.io Sprites, boat.dev and Smol Machines need no package in any mode: their adapters call the REST API with plain fetch on Node 20+, Bun or Convex. Shared credentials use env vars such as LUXOR_API_KEY, MODAL_TOKEN_ID + MODAL_TOKEN_SECRET, VERCEL_TOKEN + VERCEL_TEAM_ID + VERCEL_PROJECT_ID, SPRITES_TOKEN, ARCHIL_API_KEY + ARCHIL_REGION and SMOL_CLOUD_TOKEN; boat.dev has no shared credential on hosted Kubik (BYOK only, with BOAT_API_KEY read only by Standalone clients); per-request BYOK uses X-Kubik-Luxor-Key, the X-Kubik-Modal-Token-Id + X-Kubik-Modal-Token-Secret pair, the X-Kubik-Vercel-Token + X-Kubik-Vercel-Team-Id + X-Kubik-Vercel-Project-Id triple, X-Kubik-Sprites-Key, the X-Kubik-Archil-Key + X-Kubik-Archil-Region pair, X-Kubik-Boat-Key, or X-Kubik-Smolmachines-Key.",
          },
        ],
      },
      {
        id: "self-hosted-http",
        title: "Self-hosted Streamable HTTP & Cloudflare Worker",
        blocks: [
          {
            kind: "paragraph",
            text: "Run your own HTTP MCP server either via Node Express (TRANSPORT=http) or deploy the edge Cloudflare Worker from workers/mcp/ in front of your self-hosted or Convex deployment.",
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
              [
                "KUBIK_MODE",
                "Auto",
                "Force remote or standalone mode (auto-selects remote when KUBIK_API_KEY is set or on unconfigured HTTP)",
              ],
              [
                "KUBIK_API_KEY",
                "Unset",
                "Kubik kbk_ API key (required in remote stdio; optional on HTTP when callers pass Bearer tokens)",
              ],
              [
                "KUBIK_BASE_URL / KUBIK_HTTP_URL",
                "https://api.kubik.my.id",
                "Remote Kubik HTTP origin (non-loopback targets require https://; KUBIK_BASE_URL takes precedence)",
              ],
              [
                "TRANSPORT",
                "stdio",
                "stdio or http (mounts Streamable HTTP on / plus GET /health)",
              ],
              [
                "HOST / PORT",
                "127.0.0.1 / 3000",
                "HTTP listen host and TCP port when TRANSPORT=http",
              ],
              [
                "ALLOWED_HOSTS",
                "Loopback only",
                "Required comma-separated Host allowlist when binding HTTP beyond loopback",
              ],
              [
                "ALLOWED_ORIGINS",
                "ALLOWED_HOSTS",
                "Optional comma-separated bare Origin hostnames (e.g. mcp.company.internal,app.company.internal) for browser/extension CSRF checks on non-loopback HTTP binds",
              ],
              [
                "MCP_AUTH_TOKEN",
                "Unset",
                "Static Bearer token required when exposing Standalone mode on non-loopback HTTP, and also gates shared-key Remote HTTP when paired with KUBIK_API_KEY",
              ],
              [
                "KUBIK_CLOSE_ON_EXIT",
                "true (Standalone) / false (Remote)",
                "Call closeAll() on exit signals/stdin close so Standalone Sandbox Leases close cleanly while Remote Sessions persist",
              ],
              [
                "KUBIK_ROUTING_POLICY",
                "fastest",
                "Standalone Routing Policy (fastest, cheapest, or failover_chain)",
              ],
              [
                "KUBIK_ROUTING_CHAIN",
                "daytona,blaxel,instabox,boxd,luxor,modal,vercel,sprites,archil,boat,smolmachines,docker",
                "Comma-separated Standalone Provider failover order",
              ],
              [
                "KUBIK_QUICK_FALLBACK_MS",
                "2000",
                "Standalone failover_chain stall deadline in milliseconds",
              ],
              [
                "KUBIK_DOCKER_ENABLED",
                "Off",
                "Set to 1 or true to opt in to Docker in Standalone mode",
              ],
              [
                "DOCKER_HOST / KUBIK_DOCKER_IMAGE",
                "Unset",
                "Override the daemon endpoint or default image only after opt-in",
              ],
              [
                "KUBIK_BYOK_*",
                "Unset",
                "Explicit Remote BYOK secrets (KUBIK_BYOK_DAYTONA_API_KEY, KUBIK_BYOK_BL_API_KEY, KUBIK_BYOK_BL_WORKSPACE, KUBIK_BYOK_INSTABOX_API_KEY, KUBIK_BYOK_BOXD_API_KEY, KUBIK_BYOK_BOXD_REGION, KUBIK_BYOK_LUXOR_API_KEY, KUBIK_BYOK_MODAL_TOKEN_ID, KUBIK_BYOK_MODAL_TOKEN_SECRET, KUBIK_BYOK_MODAL_ENVIRONMENT, KUBIK_BYOK_VERCEL_TOKEN, KUBIK_BYOK_VERCEL_TEAM_ID, KUBIK_BYOK_VERCEL_PROJECT_ID, KUBIK_BYOK_SPRITES_KEY, KUBIK_BYOK_ARCHIL_KEY, KUBIK_BYOK_ARCHIL_REGION, KUBIK_BYOK_BOAT_API_KEY, KUBIK_BYOK_SMOLMACHINES_API_KEY)",
              ],
              [
                "KUBIK_REMOTE_BYOK",
                "false",
                "Set true to opt into forwarding ambient shell Provider keys as Remote BYOK headers",
              ],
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
            caption: "20 MCP tools exposed by kubik-mcp-server",
            columns: ["Category", "Tools", "Highlights"],
            rows: [
              [
                "Providers & Routing (3)",
                "kubik_list_providers, kubik_route_preview, kubik_plan",
                "Inspect health, default and per-Sandbox-Size pricing, size tables, Cooldown state, compute a read-only Route Preview for an optional size, and plan whether a Run, Race or Session can be placed (with require, size, image and TTL) without creating anything",
              ],
              [
                "Ephemeral Runs (3)",
                "kubik_create_run, kubik_get_run, kubik_kill_run",
                "Routed single-command Runs with optional size, progress streaming, after_seq log pagination, and kill",
              ],
              [
                "Parallel Races (2)",
                "kubik_create_race, kubik_get_race",
                "Simultaneous 2-to-4 Provider Races with optional size for every lane, comparing boot, command time, and USD cost",
              ],
              [
                "Sessions & Commands (10)",
                "kubik_create_session, kubik_list_sessions, kubik_get_session, kubik_get_session_preview, kubik_renew_session_ttl, kubik_close_session, kubik_exec_session, kubik_start_session_command, kubik_get_session_command, kubik_kill_session_command",
                "Stateful Sessions with optional size, Preview URLs, <= 300s foreground exec, detached Session Commands, TTL renewal (default max 14400s, hard ceiling 86400s), settlement, and optional env/secrets injection (names only are persisted)",
              ],
              [
                "Inline Files (2)",
                "kubik_write_session_file, kubik_read_session_file",
                "Inline UTF-8 or base64 single-file read/write under /tmp/... (<= 1 MiB decoded write limit)",
              ],
            ],
          },
          {
            kind: "bullets",
            items: [
              {
                label: "Sandbox Size",
                text: "kubik_create_run, kubik_create_race, kubik_create_session and kubik_route_preview accept an optional size: small (1 vCPU / 2 GB), medium (2 / 4), large (4 / 8) or xlarge (8 / 16). A size is a minimum; results include the size and resources given, and kubik_list_providers shows each Provider's sizes and prices.",
              },
              {
                label: "Required capabilities",
                text: "kubik_create_run, kubik_create_race, kubik_create_session and kubik_plan accept an optional require array of capabilities (ports, pause, background, gpu, fault-injection, custom-image). Providers missing any are skipped; if none qualify the tool reports Capabilities unsupported with the capabilities each Provider offers. Call kubik_plan first to see why each Provider was eligible or skipped.",
              },
              {
                label: "Session env & secrets",
                text: "kubik_create_session, kubik_exec_session and kubik_start_session_command accept optional env and secrets objects mapping variable names to string values. Names must match /^[A-Za-z_][A-Za-z0-9_]*$/, reserved names (LD_PRELOAD, BASH_ENV, ENV, IFS, DYLD_*, KUBIK_* and others) are rejected, values must be NUL-free strings, env and secrets keys must not overlap, and the combined payload is capped at 64 variables and 65,536 UTF-8 bytes. Secret values are never persisted or echoed back: only envNames and secretNames come back on the Session and Command, and secret values passed to a tool call are added to the redaction list so they cannot leak through output, progress notifications, or error logs.",
              },
              {
                label: "Preview URLs",
                text: "kubik_get_session_preview takes sessionId, port (1 to 65535), optional access and optional ttlSeconds. Auto prefers signed links and uses public links on Luxor, Boxd, Vercel Sandbox, Fly.io Sprites and Archil. Explicit signed access on those Providers returns 422 preview_unsupported. Modal serves signed connect tokens for any port; explicit public access on Modal returns 422 preview_unsupported, and its links have no native expiry (they last for the Session lifetime). Smol Machines returns signed, expiring port links for up to 16 preview ports, and explicit public access on it returns 422 preview_unsupported. Vercel Sandbox registers ports dynamically via sandbox.update({ ports }) and returns public *.vercel.run links (expiresAt: null). Fly.io Sprites registers the port as a public service on the running Sprite and returns public *.sprites.app links (expiresAt: null). Archil exposes the port on the running sandbox and returns a public *.archil.app link (expiresAt: null). boat.dev does not offer Preview URLs, so any preview request on a boat.dev Session returns 422 preview_unsupported. The tool returns the HTTPS URL, access mode and expiry (or Session lifetime). Treat signed URLs as credentials. InstaBox signed links need cookies across the redirect. Boxd proxy DNS can take about 18 seconds to resolve.",
              },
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
                text: "All tool and Resource payloads stay within 25,000 characters (CHARACTER_LIMIT = 25000) with clean log, list, and file truncation while scrubbing kbk_*, dtn_*, bl_*, ibk_*, bxd_*, lx_*, tk_*, vcp_*, vci_*, vca_*, vcr_*, vck_*, fm2_* Fly tokens, length-guarded key-* Archil keys, length-guarded boat_* and box_* boat.dev keys, smk_* Smol Machines keys, boat.dev signed file-transfer URLs and ASCII_TOKEN hosting tokens, Smol Machines signed port links (https://p<port>-<token>.apps.smolmachines.com), Modal ak-*/as- token pairs, Vercel, Fly.io Sprites, Archil, boat.dev and Smol Machines BYOK headers, Archil's X-Archil-Token port tokens, Bearer tokens, and configured secrets from tools, Resources, progress notifications, and server error logs.",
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
  };
}
