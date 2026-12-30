# `@kubik-dev/mcp` (`kubik-mcp-server`)

Official Model Context Protocol (MCP) server for [Kubik](https://kubik.my.id): multi-**Provider** cloud sandbox routing, parallel **Races**, ephemeral **Runs**, and 1h+ stateful **Sessions** across Daytona, Blaxel, InstaBox, Boxd, Luxor, Modal, Vercel Sandbox, Fly.io Sprites, Archil, boat.dev, and Smol Machines.

## Execution modes

- **Hosted Kubik MCP** (`https://mcp.kubik.my.id`, Streamable HTTP over Bearer `KUBIK_API_KEY`)
- **Hosted Kubik (`stdio`)** (`https://api.kubik.my.id`)
- **Self-Hosted Kubik** (any `https://` deployment or loopback `http://` server via `KUBIK_BASE_URL`)
- **Standalone Mode** (no Kubik control plane required; uses cloud Provider SDKs or opt-in Docker Engine)

---

## Hosted Remote Endpoint (`https://mcp.kubik.my.id`)

Connect any Streamable HTTP MCP client directly to **`https://mcp.kubik.my.id`** (`GET /health` exposes service status) using your Kubik `kbk_...` API key:

```json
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

Pass optional per-request `X-Kubik-*` BYOK headers (`X-Kubik-Daytona-Key`, `X-Kubik-Blaxel-Key`, `X-Kubik-Blaxel-Workspace`, `X-Kubik-Instabox-Key`, `X-Kubik-Boxd-Key`, `X-Kubik-Boxd-Region`, `X-Kubik-Luxor-Key`, `X-Kubik-Modal-Token-Id` + `X-Kubik-Modal-Token-Secret` with optional `X-Kubik-Modal-Environment`, `X-Kubik-Vercel-Token` + `X-Kubik-Vercel-Team-Id` + `X-Kubik-Vercel-Project-Id`, `X-Kubik-Sprites-Key`, `X-Kubik-Archil-Key` + `X-Kubik-Archil-Region` (both required together), `X-Kubik-Boat-Key`, or `X-Kubik-Smolmachines-Key`) alongside `Authorization` to use your own Provider keys. Self-serve keys need them to create non-demo remote Sessions. In Remote mode, BYOK covers Runs, Sessions and their Plans; Races use the deployment's shared keys and limits. A BYOK Run uses only the Providers your keys unlock and needs `wait=true`, because Kubik never stores BYOK credentials ([Security & self-hosting](https://kubik.my.id/docs/security)). Hosted deployments can include boat.dev in the shared fleet by setting `BOAT_API_KEY` on Convex.

---

## Quick Start (`stdio`)

Run directly via `npx` over `stdio` (zero optional Provider packages installed in Remote modes):

```bash
# Hosted Kubik
KUBIK_API_KEY=kbk_... npx -y @kubik-dev/mcp

# Self-Hosted Kubik instance
KUBIK_BASE_URL=https://sandbox.example.com KUBIK_API_KEY=kbk_... npx -y @kubik-dev/mcp

# Standalone (provisions selected Provider SDKs alongside @kubik-dev/mcp)
DAYTONA_API_KEY=dtn_... INSTABOX_API_KEY=ibk_... npx -y -p @kubik-dev/mcp -p @daytonaio/sdk -p @insforge/instabox-sdk kubik-mcp-server
```

Standalone mode loads the optional Provider SDK you enable, including `@luxorai/sandbox` for Luxor, the optional peer `modal@^0.12.1` for Modal (both require Node 22+ or Bun), and the optional peer `@vercel/sandbox@^5.4.1` for Vercel Sandbox (requires Node 22.19+; does not load under Bun's `undici` shim). Archil loads the optional peer `disk@^1.22.0` (requires Node 22.19+). `disk` is a generic npm name that is owned by Archil and publishes its SDK, so pin the version. Fly.io Sprites, boat.dev, and Smol Machines use REST adapters built on `fetch`. Set `DAYTONA_API_KEY`, `BL_API_KEY` + `BL_WORKSPACE`, `INSTABOX_API_KEY`, `BOXD_API_KEY`, `LUXOR_API_KEY`, `MODAL_TOKEN_ID` + `MODAL_TOKEN_SECRET` (with optional `MODAL_ENVIRONMENT`), `VERCEL_TOKEN` + `VERCEL_TEAM_ID` + `VERCEL_PROJECT_ID` (all three required together), `SPRITES_TOKEN`, `ARCHIL_API_KEY` + `ARCHIL_REGION` (both required together, because an Archil key is bound to the region it was created in), `BOAT_API_KEY`, or `SMOL_CLOUD_TOKEN`.

> A Luxor workspace that has never purchased credits can only reach common developer services, so commands that download from other hosts fail there.

---

## Local Docker over stdio

For trusted workloads, start Docker Engine and run the server without cloud keys or additional Provider packages.

```bash
KUBIK_MODE=standalone KUBIK_DOCKER_ENABLED=1 npx -y @kubik-dev/mcp
```

Use `kubik_list_providers` to inspect Docker (`kind: "local"`, `$0`). Pin `provider: "docker"` on `kubik_create_run` or `kubik_create_session` to avoid cloud failover. The container shares the Docker host kernel and lacks VM isolation. Docker supports detached Session Commands and OCI Custom Images, with no Preview URLs.

Hosted MCP does not offer Docker. Only a trusted operator can set the daemon endpoint. Remote BYOK has no Docker header.

## Client Configurations

### Hosted Kubik (`stdio`)

```json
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

### Self-Hosted Kubik (`stdio`)

```json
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

### Standalone Direct Providers (`stdio`)

```json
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

---

## Streamable HTTP Transport (`TRANSPORT=http`)

Start a stateless Streamable HTTP server (exposing `/` and `GET /health`):

```bash
# Multi-tenant Remote HTTP server (callers pass their own Authorization: Bearer kbk_... header)
TRANSPORT=http \
HOST=0.0.0.0 \
PORT=3000 \
ALLOWED_HOSTS=mcp.example.com \
KUBIK_BASE_URL=https://api.kubik.my.id \
npx -y @kubik-dev/mcp
```

```bash
# Single-key / Standalone HTTP server behind a shared bearer gate
TRANSPORT=http \
HOST=0.0.0.0 \
PORT=3000 \
ALLOWED_HOSTS=mcp.internal.example \
KUBIK_MODE=standalone \
MCP_AUTH_TOKEN=replace_with_long_random_secret \
DAYTONA_API_KEY=dtn_... \
npx -y -p @kubik-dev/mcp -p @daytonaio/sdk kubik-mcp-server
```

> **Fail-closed defaults:** Non-loopback HTTP binds require `ALLOWED_HOSTS` (Origin validation defaults to `ALLOWED_HOSTS` or explicit `ALLOWED_ORIGINS`). Standalone mode exposed beyond loopback also requires `MCP_AUTH_TOKEN`. On loopback (`127.0.0.1` / `localhost` / `::1`), `createMcpExpressApp` enforces Host and Origin checks automatically.

---

## Configuration Reference

<!-- prettier-ignore -->
| Variable                            | Default                                | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| ----------------------------------- | -------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `KUBIK_MODE`                        | Auto                                   | `"remote"` or `"standalone"`. Auto-selects `"remote"` when `KUBIK_API_KEY` is set (or on HTTP without a configured Standalone Provider), otherwise `"standalone"`.                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `KUBIK_API_KEY`                     | Unset                                  | Kubik `kbk_...` API key for Remote mode (required for `stdio`; optional on HTTP when callers send per-request `Authorization: Bearer kbk_...`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `KUBIK_BASE_URL` / `KUBIK_HTTP_URL` | `https://api.kubik.my.id`              | Remote Kubik HTTP origin (`KUBIK_BASE_URL` takes precedence; non-loopback URLs must use `https://`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `TRANSPORT`                         | `stdio`                                | `"stdio"` or `"http"`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `HOST`, `PORT`                      | `127.0.0.1`, `3000`                    | HTTP bind host and port.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `ALLOWED_HOSTS`                     | Loopback only                          | Comma-separated Host allowlist required when binding `HOST` beyond loopback.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `ALLOWED_ORIGINS`                   | `ALLOWED_HOSTS` (or loopback)          | Optional comma-separated Origin hostname allowlist for non-loopback browser/extension CORS/CSRF checks (defaults to `ALLOWED_HOSTS` when `ALLOWED_HOSTS` is set).                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `MCP_AUTH_TOKEN`                    | Unset                                  | Static bearer token required on `/` when gating a shared-key Remote or non-loopback Standalone HTTP server.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `KUBIK_CLOSE_ON_EXIT`               | `true` (Standalone) / `false` (Remote) | Call `closeAll()` on `SIGINT`/`SIGTERM`/stdin close. Keeps Remote Convex-managed **Sessions** alive across reconnects while ensuring zero Standalone Sandbox Lease leaks.                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `KUBIK_DOCKER_ENABLED`              | Off                                    | Set to `1` or `true` to enable Docker in Standalone mode.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `DOCKER_HOST`                       | Platform default                       | Override the Docker Engine endpoint only after opt-in.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `KUBIK_DOCKER_IMAGE`                | Runtime default                        | Override the default image only after opt-in.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `KUBIK_ROUTING_POLICY`              | `fastest`                              | Standalone **Routing Policy**: `"fastest"`, `"cheapest"`, or `"failover_chain"`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `KUBIK_ROUTING_CHAIN`               | Catalog order                          | Comma-separated Standalone Provider failover order (`daytona,blaxel,instabox,boxd,luxor,modal,vercel,sprites,archil,boat,smolmachines,docker`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `KUBIK_QUICK_FALLBACK_MS`           | `2000`                                 | Standalone `failover_chain` boot stall deadline in ms.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `KUBIK_BYOK_*`                      | Unset                                  | Explicit Remote BYOK headers (`KUBIK_BYOK_DAYTONA_API_KEY`, `KUBIK_BYOK_BL_API_KEY`, `KUBIK_BYOK_BL_WORKSPACE`, `KUBIK_BYOK_INSTABOX_API_KEY`, `KUBIK_BYOK_BOXD_API_KEY`, `KUBIK_BYOK_BOXD_REGION`, `KUBIK_BYOK_LUXOR_API_KEY`, `KUBIK_BYOK_MODAL_TOKEN_ID`, `KUBIK_BYOK_MODAL_TOKEN_SECRET`, `KUBIK_BYOK_MODAL_ENVIRONMENT`, `KUBIK_BYOK_VERCEL_TOKEN`, `KUBIK_BYOK_VERCEL_TEAM_ID`, `KUBIK_BYOK_VERCEL_PROJECT_ID`, `KUBIK_BYOK_SPRITES_KEY`, `KUBIK_BYOK_ARCHIL_KEY`, `KUBIK_BYOK_ARCHIL_REGION`, `KUBIK_BYOK_BOAT_API_KEY`, `KUBIK_BYOK_SMOLMACHINES_API_KEY`).                                               |
| `KUBIK_REMOTE_BYOK`                 | `false`                                | Set `"true"` to forward ambient Provider env vars (`DAYTONA_API_KEY`, etc.) as Remote BYOK headers when `KUBIK_BYOK_*` is unset.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |

---

## Tools (20)

All tools accept `response_format`: `"markdown"` (default) or `"json"` (returns `structuredContent` + matching JSON text) and stay within `CHARACTER_LIMIT = 25,000`.

`kubik_create_run`, `kubik_create_race`, `kubik_create_session` and `kubik_route_preview` accept an optional `size`: a minimum **Sandbox Size** of `small` (1 vCPU / 2 GB), `medium` (2 / 4), `large` (4 / 8) or `xlarge` (8 / 16). Kubik routes only to **Providers** that can meet it and returns the `size` and `resources` actually given.

`kubik_create_run`, `kubik_create_race`, `kubik_create_session` and `kubik_plan` accept an optional `require` array of capabilities (`ports`, `pause`, `background`, `gpu`, `fault-injection`, `custom-image`). **Providers** missing any are skipped, and if none qualify the tool reports `capabilities_unsupported` with the capabilities each **Provider** offers.

`kubik_create_session`, `kubik_exec_session` and `kubik_start_session_command` accept optional `env` and `secrets` objects mapping variable names to string values. Names must match `/^[A-Za-z_][A-Za-z0-9_]*$/`, reserved names (`LD_PRELOAD`, `BASH_ENV`, `ENV`, `IFS`, `DYLD_*`, `KUBIK_*` and others) are rejected, values must be NUL-free strings, `env` and `secrets` keys must not overlap, and the combined payload is capped at 64 variables and 65,536 UTF-8 bytes. Secret values are never persisted or echoed back: only `envNames` and `secretNames` come back on the Session and Command, and secret values passed to a tool call are added to the redaction list so they cannot leak through output, progress notifications, or error logs. See [ADR-0012](https://github.com/mbayue/kubik/blob/main/docs/adr/0012-session-env-and-secrets-zero-persistence.md) for the zero-persistence names-record model.

`kubik_create_session` also accepts an optional `image`: a **Custom Image**, a public OCI reference pinned to an explicit non-`latest` tag or an `@sha256` digest. Only **Providers** with image kind `oci` (Daytona, Boxd, Modal, Fly.io Sprites, Archil, Smol Machines and opt-in Docker) can boot it. Blaxel, InstaBox, Luxor and Vercel Sandbox use Provider-managed templates (`provider-template`) and are skipped. Modal pulls the reference with `modal.images.fromRegistry` and always runs as root (uid 0). Fly.io Sprites boots the reference as `config.image_url` and refuses a `latest` tag or an unpinned reference. Archil boots the reference as `base_image` on a linux/amd64 Firecracker microVM. Remote Sessions require a `sessions`-scoped API key or cloud BYOK credentials. The image must include `bash`, `setsid`, `tar`, `base64`, `stat` and `dd`, boot gets a shared 5 minute deadline across candidate Providers, and a missing tool fails the Session without failing over. Debian and Ubuntu base images work out of the box, while minimal images like Alpine need `bash`, `coreutils`, `util-linux` and `tar` installed (`RUN apk add --no-cache bash coreutils util-linux tar`) and the image pushed to a public registry under an explicit tag (not `latest`) or an `@sha256` digest. If no Provider can serve it, the tool reports `image_unsupported` and lists the `oci` Providers.

### Providers & Routing (3)

- `kubik_list_providers`: List **Providers**, health status, default and per-size vCPU/memory/hourly pricing, image kind (`imageKind`: `oci` Providers can boot a Custom Image), median boot/exec latency, active **Sandbox Leases**, and **Cooldown** state.
- `kubik_route_preview`: Compute a read-only **Route Preview** for an optional `size`, showing selected **Provider**, candidate order, size given, and estimated cost/latency.
- `kubik_plan`: Plan whether a Run, Race or Session can be placed without creating anything. Accepts `kind`, `provider`, `providers` (race), `policy`, `size`, `require`, `image` and `ttl_seconds` (session), and returns `ok`, a typed `reason`, the placement, fallbacks, estimated cost, and a per-**Provider** walk of why each was eligible or skipped.

### Ephemeral Runs (3)

- `kubik_create_run`: Execute a command in a fresh ephemeral sandbox (`wait=true` by default with progress updates; `wait=false` returns `runId` immediately and is rejected with Remote BYOK credentials). Accepts an optional `size`.
- `kubik_get_run`: Inspect **Run** lifecycle, **Attempts**, **Sandbox Leases**, cost, and incremental logs (`after_seq`).
- `kubik_kill_run`: Cancel a queued/running **Run** and tear down its **Sandbox Lease**.

### Parallel Races (2)

- `kubik_create_race`: Run the same command simultaneously across 2-4 distinct **Providers** (`wait=true` by default until lanes settle). Accepts an optional `size` for every lane.
- `kubik_get_race`: Inspect **Race** fastest/cheapest winners, lane statuses, sizes given, and outputs.

### Stateful Sessions, Session Commands & Files (12)

> **Path portability:** Write files and working directories under `/tmp/...` (e.g. `/tmp/app`), because Providers such as InstaBox run sandboxes as non-root `uid=1000(user)`.

- `kubik_create_session`: Provision a long-lived stateful **Session** (60s-86,400s TTL; default 3,600s, default maximum 14,400s, hard ceiling 86,400s). Accepts an optional `size` and an optional `image` (Custom Image), both fixed for the Session's whole life, plus optional `env` and `secrets` maps injected at boot (only names are persisted).
- `kubik_list_sessions`: Paginated (`limit`, `offset`) list of **Sessions**.
- `kubik_get_session`: Inspect **Session** state, TTL, size, resources, **Session Commands**, **Sandbox Leases**, and incremental logs (`after_seq`).
- `kubik_get_session_preview`: Get an HTTPS Preview URL for a listening port on a ready **Session**. Pass `sessionId`, `port` (1 to 65535), optional `access` (`auto`, `signed`, or `public`), and optional `ttlSeconds`. Auto prefers signed access and uses public access on Boxd, Luxor, Vercel Sandbox, Fly.io Sprites and Archil. Explicit signed access on those Providers returns `422 preview_unsupported`. Explicit public access on Daytona makes the whole sandbox public. Modal serves signed connect tokens for any port and rejects explicit public access with `422 preview_unsupported`; its links have no native expiry and last for the **Session** lifetime. Smol Machines returns signed, expiring port links for up to 16 preview ports and rejects explicit public access with `422 preview_unsupported`. Vercel Sandbox registers ports dynamically via `sandbox.update({ ports })` for public `*.vercel.run` links (`expiresAt: null`). Fly.io Sprites registers the port as a public service on the running Sprite for public `*.sprites.app` links (`expiresAt: null`). Archil exposes the port on the running sandbox for a public `*.archil.app` link (`expiresAt: null`). InstaBox rotates the port token on every signed request with `rotateToken: true`, invalidating previous signed links for that port, and the redirect requires a retained cookie. HTTP `200` preview responses send `Cache-Control: no-store`. Boxd proxy DNS can take about 18 seconds to resolve. Treat signed URLs as credentials.
- `kubik_renew_session_ttl`: Extend an active **Session** TTL up to the default 14,400s maximum (`SESSION_MAX_TTL_SECONDS`) and the 24h hard ceiling.
- `kubik_close_session`: Tear down a **Session** and settle cost (`force=true` skips settlement via `kill`).
- `kubik_exec_session`: Execute a bounded foreground command (`<= 300s`) inside a ready **Session**. Accepts optional per-command `env` and `secrets`.
- `kubik_start_session_command`: Launch a detached 1h+ background **Session Command** (max 4 concurrent per **Session**). Accepts optional per-command `env` and `secrets`; detached secret values are recovered from the guest at poll time for redaction.
- `kubik_get_session_command`: Inspect a detached **Session Command** (`after_seq`) or set `wait=true` to stream progress until completion.
- `kubik_kill_session_command`: Terminate a running detached **Session Command** without closing its parent **Session**.
- `kubik_write_session_file`: Write inline UTF-8 text or base64 bytes (`<= 1 MiB` decoded) into a **Session** file.
- `kubik_read_session_file`: Read a **Session** file inline as UTF-8 or base64 (large files truncate cleanly with slice guidance).

## Resources & Prompts

- **Resources:** `kubik://providers`, `kubik://runs/{runId}`, `kubik://races/{raceId}`, `kubik://sessions/{sessionId}`
- **Prompts:** `kubik_race_and_recommend`, `kubik_debug_in_session`

## Security Boundaries

- **No host filesystem access:** File tools operate strictly on inline UTF-8/base64 payloads (`<= 1 MiB` write) and reject `..` path traversal segments.
- **No secret tool parameters:** Credentials come strictly from environment variables or HTTP `Authorization` headers; logs and error text redact `kbk_*`, `dtn_*`, `bl_*`, `ibk_*`, `bxd_*`, `lx_*`, `tk_*`, `vcp_*`, `vci_*`, `vca_*`, `vcr_*`, `vck_*`, `fm2_*` Fly tokens (bare and behind a `FlyV1` scheme), length-guarded Archil `key-*` and boat.dev `boat_*` keys, `smk_*` Smol Machines keys, `X-Kubik-Boat-Key`, `X-Kubik-Smolmachines-Key`, Smol Machines signed port links, Modal `ak-`/`as-` token pairs, Vercel, Fly.io Sprites and Archil BYOK headers, Archil `X-Archil-Token` port tokens, and `Bearer` tokens.
- **Explicit Remote BYOK:** Ambient shell Provider keys are never forwarded as `X-Kubik-*` BYOK headers in Remote mode unless `KUBIK_BYOK_*` or `KUBIK_REMOTE_BYOK=true` is explicitly set.

## License

Apache-2.0
