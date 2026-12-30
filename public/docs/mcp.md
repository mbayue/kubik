# MCP server

Connect MCP-compatible coding agents to Kubik via hosted https://mcp.kubik.my.id, local stdio (npx -y @kubik-dev/mcp), self-hosted HTTP, or standalone direct Provider execution.

Guide 07 (Core platform). Canonical page: https://kubik.my.id/docs/mcp

## Hosted remote endpoint

Connect Streamable HTTP MCP clients directly to https://mcp.kubik.my.id using a Kubik kbk_ API key in Authorization: Bearer. GET /health returns service status.

**Hosted MCP client config (https://mcp.kubik.my.id)**

*MCP JSON*

```
{
  "mcpServers": {
    "kubik": {
      "url": "https://mcp.kubik.my.id",
      "headers": {
        "Authorization": "Bearer kbk_your_api_key"
      }
    }
  }
}
```

*curl probe*

```
curl -sS https://mcp.kubik.my.id/health

curl -sS -X POST https://mcp.kubik.my.id \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -H "MCP-Protocol-Version: 2025-11-25" \
  -H "Authorization: Bearer kbk_your_api_key" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

Self-serve API keys with sessions:demo scope can send these headers to provision real-provider Sessions. In Remote mode, BYOK covers Runs, Sessions and their Plans. A BYOK Run uses only the Providers your keys unlock and requires wait=true because Kubik never stores the credentials. Races use the deployment's shared keys and limits.

**Optional per-request BYOK headers**

| Provider | BYOK headers |
| --- | --- |
| Daytona | X-Kubik-Daytona-Key |
| Blaxel | Use together: X-Kubik-Blaxel-Key + X-Kubik-Blaxel-Workspace |
| InstaBox | X-Kubik-Instabox-Key |
| Boxd | X-Kubik-Boxd-Key, X-Kubik-Boxd-Region (optional) |
| Luxor | X-Kubik-Luxor-Key |
| Modal | Use together: X-Kubik-Modal-Token-Id + X-Kubik-Modal-Token-Secret, X-Kubik-Modal-Environment (optional) |
| Vercel Sandbox | Use together: X-Kubik-Vercel-Token + X-Kubik-Vercel-Team-Id + X-Kubik-Vercel-Project-Id |
| Fly.io Sprites | X-Kubik-Sprites-Key |
| Archil | Use together: X-Kubik-Archil-Key + X-Kubik-Archil-Region |
| boat.dev | X-Kubik-Boat-Key (required on hosted Kubik for Runs and Sessions) |
| Smol Machines | X-Kubik-Smolmachines-Key |

Related: [Review Sessions guide](https://kubik.my.id/docs/sessions.md) | [Open Security & self-hosting](https://kubik.my.id/docs/security.md)

## Local stdio with npx

Run kubik-mcp-server locally over standard input/output via npx -y @kubik-dev/mcp. Auto-detection targets Hosted Kubik (https://api.kubik.my.id) or a self-hosted server when KUBIK_API_KEY is present, and falls back to Standalone in-process Provider execution otherwise.

**Local stdio MCP configs across Hosted Kubik, Self-hosted, and Standalone**

*Hosted Kubik*

```
{
  "mcpServers": {
    "kubik": {
      "command": "npx",
      "args": ["-y", "@kubik-dev/mcp"],
      "env": {
        "KUBIK_API_KEY": "kbk_your_api_key"
      }
    }
  }
}
```

*Self-hosted*

```
{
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
}
```

*Local Docker*

```
{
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
}
```

*Standalone*

```
{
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
}
```

> **Warning: Local Docker over stdio**
> Use a running Docker Engine for trusted workloads. Each container shares the host kernel and lacks VM isolation.

- **Pin local execution:** Set provider to "docker" on kubik_create_run or kubik_create_session to prevent cloud failover.
- **Capabilities:** Docker costs $0 and supports OCI Custom Images. It has no Preview URLs.
- **Hosted MCP:** Docker and Docker BYOK headers are unavailable.

Remote modes install zero cloud Provider SDKs. In Standalone mode, install the optional peer packages for the Providers you enable.

**Provider keys and BYOK headers**

| Provider | Deployment env vars | BYOK headers | Standalone package and runtime |
| --- | --- | --- | --- |
| Daytona | DAYTONA_API_KEY | X-Kubik-Daytona-Key | @daytonaio/sdk |
| Blaxel | BL_API_KEY + BL_WORKSPACE | Use together: X-Kubik-Blaxel-Key + X-Kubik-Blaxel-Workspace | @blaxel/core |
| InstaBox | INSTABOX_API_KEY | X-Kubik-Instabox-Key | @insforge/instabox-sdk |
| Boxd | BOXD_API_KEY, BOXD_REGION (optional) | X-Kubik-Boxd-Key, X-Kubik-Boxd-Region (optional) | @boxd-sh/sdk |
| Luxor | LUXOR_API_KEY | X-Kubik-Luxor-Key | @luxorai/sandbox. Requires Node 22+ or Bun. |
| Modal | MODAL_TOKEN_ID + MODAL_TOKEN_SECRET, MODAL_ENVIRONMENT (optional) | Use together: X-Kubik-Modal-Token-Id + X-Kubik-Modal-Token-Secret, X-Kubik-Modal-Environment (optional) | modal. Requires Node 22+ or Bun. |
| Vercel Sandbox | VERCEL_TOKEN + VERCEL_TEAM_ID + VERCEL_PROJECT_ID | Use together: X-Kubik-Vercel-Token + X-Kubik-Vercel-Team-Id + X-Kubik-Vercel-Project-Id | @vercel/sandbox. Requires Node 22.19+. Bun's undici shim does not support Dispatcher1Wrapper. |
| Fly.io Sprites | SPRITES_TOKEN | X-Kubik-Sprites-Key | No package. The adapter uses fetch on Node 20+, Bun or Convex. |
| Archil | ARCHIL_API_KEY + ARCHIL_REGION | Use together: X-Kubik-Archil-Key + X-Kubik-Archil-Region | disk (^1.22.0), the npm package for Archil's SDK. Requires Node 22.19+. Use the region that issued the API key. |
| boat.dev | None on hosted Kubik. Standalone clients can read BOAT_API_KEY. | X-Kubik-Boat-Key (required on hosted Kubik for Runs and Sessions) | No package. The adapter uses fetch on Node 20+, Bun or Convex. No Preview URLs, Custom Images or xlarge Sandbox Size. |
| Smol Machines | SMOL_CLOUD_TOKEN | X-Kubik-Smolmachines-Key | No package. The adapter uses fetch on Node 20+, Bun or Convex. |
| Docker | KUBIK_DOCKER_ENABLED | None | No package. Requires a running Docker Engine. |

## Self-hosted Streamable HTTP & Cloudflare Worker

Run your own HTTP MCP server either via Node Express (TRANSPORT=http) or deploy the edge Cloudflare Worker from workers/mcp/ in front of your self-hosted or Convex deployment.

**Self-hosted Streamable HTTP & Cloudflare Worker deployment**

*Node HTTP (TRANSPORT=http)*

```
# Multi-tenant Remote HTTP server (/ + GET /health)
TRANSPORT=http \
HOST=0.0.0.0 \
PORT=3000 \
ALLOWED_HOSTS=mcp.company.internal \
ALLOWED_ORIGINS=mcp.company.internal,app.company.internal \
KUBIK_BASE_URL=https://api.company.internal \
npx -y @kubik-dev/mcp

# Single-key Standalone HTTP server behind MCP_AUTH_TOKEN
TRANSPORT=http \
HOST=0.0.0.0 \
PORT=3000 \
ALLOWED_HOSTS=mcp.company.internal \
KUBIK_MODE=standalone \
MCP_AUTH_TOKEN=replace_with_long_random_secret \
DAYTONA_API_KEY=dtn_... \
npx -y -p @kubik-dev/mcp -p @daytonaio/sdk kubik-mcp-server
```

*Cloudflare Worker*

```
# Build workspace packages first, then deploy workers/mcp/ with Node (npm + cf)
bun run sdk:build && bun run mcp:build
cd workers/mcp
npm install
npx cf deploy

# Example bindings in workers/mcp/cloudflare.config.ts:
# KUBIK_API_ORIGIN = "https://<your-deployment>.convex.site"
# ALLOWED_HOSTS    = "mcp.company.internal"
# ALLOWED_ORIGINS  = "mcp.company.internal,app.company.internal"
```

## Configuration & environment variables

**@kubik-dev/mcp runtime configuration and defaults**

| Variable | Default | Purpose |
| --- | --- | --- |
| KUBIK_MODE | Auto | Force remote or standalone mode (auto-selects remote when KUBIK_API_KEY is set or on unconfigured HTTP) |
| KUBIK_API_KEY | Unset | Kubik kbk_ API key (required in remote stdio; optional on HTTP when callers pass Bearer tokens) |
| KUBIK_BASE_URL / KUBIK_HTTP_URL | https://api.kubik.my.id | Remote Kubik HTTP origin (non-loopback targets require https://; KUBIK_BASE_URL takes precedence) |
| TRANSPORT | stdio | stdio or http (mounts Streamable HTTP on / plus GET /health) |
| HOST / PORT | 127.0.0.1 / 3000 | HTTP listen host and TCP port when TRANSPORT=http |
| ALLOWED_HOSTS | Loopback only | Required comma-separated Host allowlist when binding HTTP beyond loopback |
| ALLOWED_ORIGINS | ALLOWED_HOSTS | Optional comma-separated bare Origin hostnames (e.g. mcp.company.internal,app.company.internal) for browser/extension CSRF checks on non-loopback HTTP binds |
| MCP_AUTH_TOKEN | Unset | Static Bearer token required when exposing Standalone mode on non-loopback HTTP, and also gates shared-key Remote HTTP when paired with KUBIK_API_KEY |
| KUBIK_CLOSE_ON_EXIT | true (Standalone) / false (Remote) | Call closeAll() on exit signals/stdin close so Standalone Sandbox Leases close cleanly while Remote Sessions persist |
| KUBIK_ROUTING_POLICY | fastest | Standalone Routing Policy (fastest, cheapest, or failover_chain) |
| KUBIK_ROUTING_CHAIN | daytona,blaxel,instabox,boxd,luxor,modal,vercel,sprites,archil,boat,smolmachines,docker | Comma-separated Standalone Provider failover order |
| KUBIK_QUICK_FALLBACK_MS | 2000 | Standalone failover_chain stall deadline in milliseconds |
| KUBIK_DOCKER_ENABLED | Off | Set to 1 or true to opt in to Docker in Standalone mode |
| DOCKER_HOST / KUBIK_DOCKER_IMAGE | Unset | Override the daemon endpoint or default image only after opt-in |
| KUBIK_BYOK_* | Unset | Explicit Remote BYOK secrets (KUBIK_BYOK_DAYTONA_API_KEY, KUBIK_BYOK_BL_API_KEY, KUBIK_BYOK_BL_WORKSPACE, KUBIK_BYOK_INSTABOX_API_KEY, KUBIK_BYOK_BOXD_API_KEY, KUBIK_BYOK_BOXD_REGION, KUBIK_BYOK_LUXOR_API_KEY, KUBIK_BYOK_MODAL_TOKEN_ID, KUBIK_BYOK_MODAL_TOKEN_SECRET, KUBIK_BYOK_MODAL_ENVIRONMENT, KUBIK_BYOK_VERCEL_TOKEN, KUBIK_BYOK_VERCEL_TEAM_ID, KUBIK_BYOK_VERCEL_PROJECT_ID, KUBIK_BYOK_SPRITES_KEY, KUBIK_BYOK_ARCHIL_KEY, KUBIK_BYOK_ARCHIL_REGION, KUBIK_BYOK_BOAT_API_KEY, KUBIK_BYOK_SMOLMACHINES_API_KEY) |
| KUBIK_REMOTE_BYOK | false | Set true to opt into forwarding ambient shell Provider keys as Remote BYOK headers |

## Tools, Resources, and Prompts

**20 MCP tools exposed by kubik-mcp-server**

| Category | Tools | Highlights |
| --- | --- | --- |
| Providers & Routing (3) | kubik_list_providers, kubik_route_preview, kubik_plan | Inspect health, default and per-Sandbox-Size pricing, size tables, Cooldown state, compute a read-only Route Preview for an optional size, and plan whether a Run, Race or Session can be placed (with require, size, image and TTL) without creating anything |
| Ephemeral Runs (3) | kubik_create_run, kubik_get_run, kubik_kill_run | Routed single-command Runs with optional size, progress streaming, after_seq log pagination, and kill |
| Parallel Races (2) | kubik_create_race, kubik_get_race | Simultaneous 2-to-4 Provider Races with optional size for every lane, comparing boot, command time, and USD cost |
| Sessions & Commands (10) | kubik_create_session, kubik_list_sessions, kubik_get_session, kubik_get_session_preview, kubik_renew_session_ttl, kubik_close_session, kubik_exec_session, kubik_start_session_command, kubik_get_session_command, kubik_kill_session_command | Stateful Sessions with optional size, Preview URLs, <= 300s foreground exec, detached Session Commands, TTL renewal (default max 14400s, hard ceiling 86400s), settlement, and optional env/secrets injection (names only are persisted) |
| Inline Files (2) | kubik_write_session_file, kubik_read_session_file | Inline UTF-8 or base64 single-file read/write under /tmp/... (<= 1 MiB decoded write limit) |

- **Sandbox Size:** kubik_create_run, kubik_create_race, kubik_create_session and kubik_route_preview accept an optional size: small (1 vCPU / 2 GB), medium (2 / 4), large (4 / 8) or xlarge (8 / 16). A size is a minimum; results include the size and resources given, and kubik_list_providers shows each Provider's sizes and prices.
- **Required capabilities:** kubik_create_run, kubik_create_race, kubik_create_session and kubik_plan accept an optional require array of capabilities (ports, pause, background, gpu, fault-injection, custom-image). Providers missing any are skipped; if none qualify the tool reports Capabilities unsupported with the capabilities each Provider offers. Call kubik_plan first to see why each Provider was eligible or skipped.
- **Session env & secrets:** kubik_create_session, kubik_exec_session and kubik_start_session_command accept optional env and secrets objects mapping variable names to string values. Names must match /^[A-Za-z_][A-Za-z0-9_]*$/, reserved names (LD_PRELOAD, BASH_ENV, ENV, IFS, DYLD_*, KUBIK_* and others) are rejected, values must be NUL-free strings, env and secrets keys must not overlap, and the combined payload is capped at 64 variables and 65,536 UTF-8 bytes. Secret values are never persisted or echoed back: only envNames and secretNames come back on the Session and Command, and secret values passed to a tool call are added to the redaction list so they cannot leak through output, progress notifications, or error logs.
- **Preview URLs:** kubik_get_session_preview takes sessionId, port (1 to 65535), optional access and optional ttlSeconds. Auto prefers signed links and uses public links on Luxor, Boxd, Vercel Sandbox, Fly.io Sprites and Archil. Explicit signed access on those Providers returns 422 preview_unsupported. Modal serves signed connect tokens for any port; explicit public access on Modal returns 422 preview_unsupported, and its links have no native expiry (they last for the Session lifetime). Smol Machines returns signed, expiring port links for up to 16 preview ports, and explicit public access on it returns 422 preview_unsupported. Vercel Sandbox registers ports dynamically via sandbox.update({ ports }) and returns public *.vercel.run links (expiresAt: null). Fly.io Sprites registers the port as a public service on the running Sprite and returns public *.sprites.app links (expiresAt: null). Archil exposes the port on the running sandbox and returns a public *.archil.app link (expiresAt: null). boat.dev does not offer Preview URLs, so any preview request on a boat.dev Session returns 422 preview_unsupported. The tool returns the HTTPS URL, access mode and expiry (or Session lifetime). Treat signed URLs as credentials. InstaBox signed links need cookies across the redirect. Boxd proxy DNS can take about 18 seconds to resolve.
- **4 read-only JSON Resources:** Read kubik://providers, kubik://runs/{runId}, kubik://races/{raceId}, and kubik://sessions/{sessionId} with automatic secret scrubbing.
- **2 workflow Prompts:** Use kubik_race_and_recommend (with runtime autocompletion) to compare Providers and recommend a Routing Policy, or kubik_debug_in_session (with Provider autocompletion) to iterate under /tmp/... and close cleanly.

> **Warning: Portable paths and Session teardown**
> Write files under /tmp/... (for example /tmp/work/main.py) because Providers such as InstaBox run sandboxes as non-root uid=1000, keep inline file writes within 1 MiB, and call kubik_close_session when finished to settle cost and release the Sandbox Lease.

## Security boundaries & exit teardown

- **Multi-tenant Bearer isolation:** HTTP deployments construct a fresh KubikClient and McpServer per request from the caller's Authorization Bearer header and never inject server KUBIK_BYOK_* keys onto external tenant requests.
- **Fail-closed HTTP & Origin checks:** Non-loopback HTTP binds reject startup without ALLOWED_HOSTS (and MCP_AUTH_TOKEN in Standalone mode) and enforce Origin validation against ALLOWED_ORIGINS / ALLOWED_HOSTS.
- **25,000-character budget & redaction:** All tool and Resource payloads stay within 25,000 characters (CHARACTER_LIMIT = 25000) with clean log, list, and file truncation while scrubbing kbk_*, dtn_*, bl_*, ibk_*, bxd_*, lx_*, tk_*, vcp_*, vci_*, vca_*, vcr_*, vck_*, fm2_* Fly tokens, length-guarded key-* Archil keys, length-guarded boat_* and box_* boat.dev keys, smk_* Smol Machines keys, boat.dev signed file-transfer URLs and ASCII_TOKEN hosting tokens, Smol Machines signed port links (https://p<port>-<token>.apps.smolmachines.com), Modal ak-*/as- token pairs, Vercel, Fly.io Sprites, Archil, boat.dev and Smol Machines BYOK headers, Archil's X-Archil-Token port tokens, Bearer tokens, and configured secrets from tools, Resources, progress notifications, and server error logs.
- **Exit teardown (KUBIK_CLOSE_ON_EXIT):** Standalone stdio processes call closeAll() on exit signals or stdin close so zero Sandbox Leases leak, while Remote servers keep durable Sessions alive across agent reconnects under Convex TTL reaping.
- **Host filesystem isolation:** Inline file tools never read local host paths and reject .. traversal segments and NUL bytes.

Related: [Open Security & self-hosting](https://kubik.my.id/docs/security.md)
