# Kubik MCP Server (`@kubik-dev/mcp`) and Open-Core Tooling Boundary

Expose Kubik's routing, racing, ephemeral **Runs**, and stateful **Sessions** to coding agents via `@kubik-dev/mcp` (MCP server `kubik-mcp-server`, built on MCP TypeScript SDK v2 and `@kubik-dev/sdk@0.3.0`) with strict one-way package boundaries so public developer tooling can extract alongside a private SaaS repository while serving **Hosted Kubik** (`https://api.kubik.my.id`), **Self-Hosted** (`KUBIK_BASE_URL`), and **Standalone** deployments from a single package.

## Considered Options

- **Keep detached `Session Command` handles in MCP server memory:** Avoids touching `@kubik-dev/sdk`, but breaks across process restarts and stateless Streamable HTTP requests; adding `getCommand`, `waitCommand`, and `killCommand` directly to `SessionHandle` in `@kubik-dev/sdk` keeps `@kubik-dev/mcp` completely stateless.
- **Bridge host filesystem paths in MCP file tools:** Convenient for uploading local directories, but turns any prompt-injected tool call into arbitrary host-file exfiltration and fails when running remotely over HTTP.
- **Silently forward ambient Provider env vars as Remote BYOK headers:** Risks bypassing shared server credits or violating operator key expectations when both `KUBIK_API_KEY` and shell Provider keys exist.
- **Coupled `packages/mcp` imports into `convex/` or `src/`:** Blocks open-core extraction of public `@kubik-dev/*` tooling packages when the main Kubik application repo transitions to private SaaS + self-hosted releases.

## Consequences

- **One-way public tooling seam:** `packages/mcp` depends solely on `@kubik-dev/sdk` public exports (`@kubik-dev/sdk`, plus optional peer Provider SDKs for Standalone mode) and never imports from `convex/`, `src/`, or `packages/sdk/src/`.
- **Three deployment targets, two transports:** Auto-detection selects Remote mode against Hosted Kubik (`https://api.kubik.my.id`) or any Self-Hosted `KUBIK_BASE_URL`/`KUBIK_HTTP_URL` when `KUBIK_API_KEY` is configured (or on unconfigured non-Standalone HTTP servers), and Standalone mode otherwise, over `stdio` (default) or Streamable HTTP (`TRANSPORT=http`), with one `McpServer` per stdio connection and a fresh instance per HTTP request.
- **Fail-closed HTTP & multi-tenant auth:** Remote HTTP validates per-request `Authorization: Bearer <kbk_...>` headers to construct isolated per-caller `KubikClient` instances (never inheriting server `KUBIK_BYOK_*` credentials); when `MCP_AUTH_TOKEN` is paired with `KUBIK_API_KEY` for a shared-key Remote HTTP deployment, callers share that configured client instead of per-request pass-through; non-loopback binds require `ALLOWED_HOSTS` (with Origin enforcement and optional `ALLOWED_ORIGINS`), and Standalone HTTP binds outside loopback require `MCP_AUTH_TOKEN`.
- **Inline-only files & explicit BYOK:** `kubik_write_session_file` (`<= 1 MiB`) and `kubik_read_session_file` accept and return inline UTF-8/base64 payloads only, all tool/resource errors scrub `kbk_*`/`dtn_*`/`bl_*`/`ibk_*`/`bxd_*`/`lx_*`/`tk_*`/`Bearer` secrets, ambient Remote BYOK headers attach only via `KUBIK_BYOK_*` or `KUBIK_REMOTE_BYOK=true`, and Remote HTTP callers may send explicit per-request `X-Kubik-*` headers.
- **Mode-aware exit teardown (`KUBIK_CLOSE_ON_EXIT`):** Defaults to `true` in Standalone mode (attempting best-effort `client.closeAll()` cleanup on `SIGINT`/`SIGTERM`, plus `stdin` close in `stdio` transport, so Sandbox Leases close cleanly) and `false` in Remote mode so durable Convex-managed **Sessions** survive agent reconnects under Convex TTL reaping.
