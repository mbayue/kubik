# Changelog

All notable changes to `@kubik-dev/mcp` (`kubik-mcp-server`) are documented in this file.

## Unreleased

## 0.7.0 - 2027-01-02

### Added

- **Smol Machines Provider:** `smolmachines` joins the provider tools and prompts. Standalone mode reads `SMOL_CLOUD_TOKEN` with no optional peer. Remote BYOK adds `KUBIK_BYOK_SMOLMACHINES_API_KEY`, sent as `X-Kubik-Smolmachines-Key`. All four Sandbox Sizes, OCI Custom Images, detached Session Commands and signed-only Preview URLs (`public` returns `422 preview_unsupported`).
- **boat.dev Provider:** Use `provider: "boat"` in Standalone mode with `BOAT_API_KEY`. Remote mode uses deployment `BOAT_API_KEY` for shared Runs, Races and Sessions. For BYOK, set `KUBIK_BYOK_BOAT_API_KEY` or send `X-Kubik-Boat-Key` over HTTP.
- **Archil Provider:** `archil` joins the provider tools, prompts and the default Standalone chain. Standalone mode reads `ARCHIL_API_KEY` + `ARCHIL_REGION` together through the optional `disk@^1.22.0` peer SDK (requires Node 22.19+). Remote BYOK adds `KUBIK_BYOK_ARCHIL_KEY` and `KUBIK_BYOK_ARCHIL_REGION` (both required together), sent as `X-Kubik-Archil-Key` and `X-Kubik-Archil-Region`.
- **Fly.io Sprites Provider:** `sprites` joins the provider id union, prompts, provider tools and the default Standalone chain (after Vercel Sandbox, before Docker). Standalone mode reads `SPRITES_TOKEN`; the adapter calls the Sprites REST API with plain `fetch`, so no extra peer package is needed in any mode. Remote BYOK adds `KUBIK_BYOK_SPRITES_KEY`, forwarded as `X-Kubik-Sprites-Key`.
- **Vercel Sandbox Provider:** `vercel` joins the provider tools and prompts. Standalone mode loads the optional `@vercel/sandbox@^5.4.1` peer SDK (Node 22.19+, not Bun) with `VERCEL_TOKEN` + `VERCEL_TEAM_ID` + `VERCEL_PROJECT_ID` together. Remote BYOK adds `KUBIK_BYOK_VERCEL_TOKEN`, `KUBIK_BYOK_VERCEL_TEAM_ID` and `KUBIK_BYOK_VERCEL_PROJECT_ID` as the matching `X-Kubik-Vercel-*` headers.
- **Modal Provider:** `modal` joins the provider tools and prompts. Standalone mode loads the optional `modal` peer SDK (Node 22+ or Bun) with `MODAL_TOKEN_ID` + `MODAL_TOKEN_SECRET` and optional `MODAL_ENVIRONMENT`. Remote BYOK adds `KUBIK_BYOK_MODAL_TOKEN_ID` + `KUBIK_BYOK_MODAL_TOKEN_SECRET` with optional `KUBIK_BYOK_MODAL_ENVIRONMENT`, as the matching `X-Kubik-Modal-*` headers.
- **BYOK Runs:** `kubik_create_run` and `kubik_plan` with `kind: "run"` now send Remote BYOK credentials (`KUBIK_BYOK_*`, `KUBIK_REMOTE_BYOK=true` or `X-Kubik-*` headers over HTTP), and route only to the Providers they unlock. Previously these Runs used shared keys. `wait=false` returns a `bad_request` error with BYOK, because Kubik never stores the credentials. Races still use shared keys.

### Changed

- **Daytona zero-peer Standalone:** Standalone mode reaches Daytona through the SDK's pure REST adapter (pinned `app.daytona.io` control plane plus validated toolbox proxy), so the server no longer bundles or requires `@daytonaio/sdk` as an optional peer.
- **Blaxel without a Provider package:** Standalone mode reaches Blaxel over its REST API, so the optional `@blaxel/core` peer dependency is removed. `BL_API_KEY` + `BL_WORKSPACE` and the `X-Kubik-Blaxel-Key` + `X-Kubik-Blaxel-Workspace` headers work as before.
- **InstaBox:** InstaBox runs on the SDK's plain `fetch` REST adapter. The optional `@insforge/instabox-sdk` peer package is removed, so Standalone MCP needs no extra install for it.
- **Plan walk:** `kubik_plan` no longer formats the removed `sessions_unsupported` skip reason. Every Provider supports Sessions, so no walk entry could carry it.
- **Standalone shutdown:** The MCP teardown log includes `unconfirmedCleanups` for pending or incomplete Archil and Daytona recovery, alongside the Run and Session teardown counts. The server stops waiting for `closeAll()` after 10 seconds (`DEFAULT_SHUTDOWN_TIMEOUT_MS`), inside the SDK's own 30-second teardown-and-recovery bound.
- **Redaction:** Smol Machines `smk_*` keys, the `smolmachinesApiKey` field, `X-Kubik-Smolmachines-Key` header values and Smol Machines signed port links are scrubbed from tool output, Resources, progress notifications and error logs.
- **Redaction:** Archil `key-` keys (length-guarded), the `archilApiKey` field, `X-Kubik-Archil-Key` header values and Archil's `X-Archil-Token` port tokens are scrubbed from tool output, Resources, progress notifications and error logs.
- **Redaction:** Fly `fm2_` tokens (bare and behind a `FlyV1` scheme), the `spritesToken` field and `X-Kubik-Sprites-Key` header values are scrubbed from tool output, Resources, progress notifications and error logs.
- **Redaction:** Vercel token prefixes (`vcp_`, `vci_`, `vca_`, `vcr_`, `vck_`), Vercel credential fields and `X-Kubik-Vercel-Token`/`X-Kubik-Vercel-Team-Id`/`X-Kubik-Vercel-Project-Id` header values are scrubbed from tool output, Resources, progress notifications and error logs.
- **Redaction:** Modal `ak-`/`as-` token pairs, `_modal_connect_token` preview values and `X-Kubik-Modal-Token-Id`/`X-Kubik-Modal-Token-Secret` header values are scrubbed from tool output, Resources, progress notifications and error logs.
- **Shared redaction & BYOK schema:** Redaction rules and BYOK specs come from `@kubik-dev/sdk/redaction` and `@kubik-dev/sdk/byok`, so tool output, Resources, progress notifications and error logs additionally scrub third-party auth headers, cookies, curl credentials and URL userinfo.
- Updated `@kubik-dev/sdk` dependency to `^0.10.0`, bringing the zero-peer Daytona, Blaxel and InstaBox REST adapters, Provider Session hard deadlines, and pending failed-create cleanup tracking into Standalone MCP execution, and BYOK Runs into Remote MCP execution.

### Fixed

- **Failed creates:** Recovery reports are capped at 60 seconds. Late Archil creates are still deleted in the background, and Archil deletes run one at a time. Daytona recovery deletes only exact `kubik-create` label matches from lookup results.

## 0.6.0 - 2026-12-27

### Added

- **Local Docker Provider (`KUBIK_DOCKER_ENABLED=1`):** Set `KUBIK_DOCKER_ENABLED=1` to run Standalone MCP with Docker Engine alone. Provider tools accept `docker` and disclose that local containers share the host kernel without VM isolation. Docker costs `$0` and has no Remote BYOK header.

### Changed

- Updated `@kubik-dev/sdk` dependency to `^0.9.0`, bringing the zero-dependency Local Docker Engine adapter and GNU/BSD tar root `"./"` directory extraction fix into Standalone MCP execution.

## 0.5.0 - 2026-12-26

### Added

- **Session env & secrets:** `kubik_create_session`, `kubik_exec_session` and `kubik_start_session_command` accept optional `env` and `secrets` objects. Secret values are never persisted (only `envNames`/`secretNames` come back) and are added to the redaction list for the duration of the tool call so they cannot leak through output, progress notifications, or error logs. Shared validation with the SDK: name regex, reserved names, NUL-free values, no overlap, 64 variables / 64 KiB cap. See ADR-0012.

### Changed

- Updated `@kubik-dev/sdk` dependency to `^0.8.0`, bringing fail-closed remote file/archive size probes and guest-side bounded detached log slicing for Daytona and Blaxel into Standalone MCP execution.

## 0.4.1 - 2026-12-26

### Changed

- Updated `@kubik-dev/sdk` dependency to `^0.7.0`, bringing Daytona process-group teardown, 3-attempt orphan sandbox recovery, cross-chunk stream redaction, and adapter contract validation into Standalone MCP execution.

## 0.4.0 - 2026-12-24

### Added

- **`kubik_get_session_preview`:** Gets a signed or public HTTPS Preview URL for a listening port on a ready Session and reports the access mode and expiry. Explicit signed access fails if unsupported. The server now exposes 20 tools.
- **`kubik_plan`:** Plans whether a Run, Race or Session can be placed (with `require`, `size`, `image` and `ttl_seconds`) without creating anything, returning `ok`, a typed `reason`, the placement, fallbacks, estimated cost and a per-Provider walk.
- **Required capabilities:** `kubik_create_run`, `kubik_create_race`, `kubik_create_session` and `kubik_plan` accept an optional `require` array (`ports`, `pause`, `background`, `gpu`, `fault-injection`, `custom-image`). `capabilities_unsupported` errors list each Provider's capabilities and point to `kubik_plan`.
- **`kubik_plan` `byok_required`:** A Session plan from a `sessions:demo` key without BYOK credentials returns `ok: false` with reason `byok_required`, and Providers outside the BYOK set are skipped with the same reason. Depends on `@kubik-dev/sdk@^0.6.0`.

## 0.3.0 - 2026-12-23

### Added

- **Custom Images:** Added optional `image` (a pinned public OCI reference: explicit non-`latest` tag or `@sha256` digest) to `kubik_create_session`; the `sessions` scope or BYOK is required and only `oci` Providers (Daytona and Boxd) can serve it; Blaxel, InstaBox and Luxor are `provider-template` and are skipped. Session detail and list output show `image` when set, `kubik_list_providers` shows each Provider's image kind, and `image_unsupported` errors list the `oci` Providers and point to `kubik_list_providers`. Depends on `@kubik-dev/sdk@^0.5.0`.

## 0.2.0 - 2026-12-22

### Added

- **Sandbox Sizes:** Added optional `size` (`small`, `medium`, `large`, `xlarge`) to `kubik_create_run`, `kubik_create_race`, `kubik_create_session`, and `kubik_route_preview`; updated `kubik_list_providers` to display each Provider's default and per-Sandbox-Size vCPU, memory GB, and hourly USD rates; surfaced per-Provider supported sizes on `size_unsupported` errors; and updated Session `ttl_seconds` descriptions to state the `14400`s default server maximum alongside the `86400`s hard ceiling.
- **Luxor Provider:** `kubik_*` tools, prompts, and `KUBIK_ROUTING_CHAIN` accept `luxor`; Remote and Worker BYOK forwarding supports `X-Kubik-Luxor-Key` and `KUBIK_BYOK_LUXOR_API_KEY`, with `LUXOR_API_KEY` for Standalone mode.

## 0.1.0 - 2026-12-18

### Added

- Initial release of `@kubik-dev/mcp` built on `@modelcontextprotocol/server` v2, `zod` v4, and `@kubik-dev/sdk@0.3.0`.
- Unified support for **Hosted Kubik** (`https://api.kubik.my.id`), **Self-Hosted Kubik** (`KUBIK_BASE_URL` / `KUBIK_HTTP_URL`), and **Standalone** in-process Provider execution across Daytona, Blaxel, InstaBox, and Boxd.
- Dual transports from one binary (`kubik-mcp-server`): `stdio` by default and opt-in stateless Streamable HTTP (`TRANSPORT=http`) with Host/Origin protection, multi-tenant per-request `Bearer` pass-through, and optional `MCP_AUTH_TOKEN` gating.
- 18 scoped tools covering **Providers**, **Route Preview**, ephemeral **Runs**, parallel **Races**, stateful **Sessions**, foreground `exec`, detached **Session Commands**, and inline UTF-8/base64 file read/write (`<= 1 MiB` writes, `CHARACTER_LIMIT = 25,000` response bounding).
- 4 read-only MCP Resources (`kubik://providers`, `kubik://runs/{runId}`, `kubik://races/{raceId}`, `kubik://sessions/{sessionId}`) and 2 workflow Prompts (`kubik_race_and_recommend`, `kubik_debug_in_session`).
