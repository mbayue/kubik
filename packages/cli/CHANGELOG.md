# Changelog

All notable changes to `@kubik-dev/cli` (`kubik`) are documented in this file.

## Unreleased

- **Daytona zero-peer Standalone:** `kubik run --provider daytona` in Standalone mode needs no `@daytonaio/sdk` install; the SDK's pure REST adapter reaches Daytona with plain `fetch` on Node 20+.
- **Blaxel without a Provider package:** Standalone mode reaches Blaxel over its REST API, so the optional `@blaxel/core` peer dependency is removed. `KUBIK_BYOK_BL_API_KEY` + `KUBIK_BYOK_BL_WORKSPACE` (or `BL_API_KEY` + `BL_WORKSPACE`) work as before.
- **InstaBox:** Standalone InstaBox runs on the SDK's plain `fetch` REST adapter. The optional `@insforge/instabox-sdk` peer package is removed, so `INSTABOX_API_KEY` needs no extra install.
- **Plan output:** `kubik plan` no longer formats the removed `sessions_unsupported` skip reason in its Provider walk. Every Provider supports Sessions, so no walk entry could carry it.
- **BYOK Runs:** `kubik run`, `kubik plan run` and `kubik status` now send configured Remote BYOK credentials and route only to the Providers they unlock. Previously they used shared keys. `--byok` is accepted for run plans. With BYOK, `kubik run` prints output when the Run ends and rejects `--no-wait` with `bad_request`, because Kubik never stores the credentials. Races still use shared keys.
- **Standalone shutdown:** The CLI shares the SDK's 30-second deadline for teardown and pending Archil and Daytona recovery. When failed-create recovery or a late-create delete is still pending after `closeAll()`, Standalone mode prints one waiting line to stderr (`kubik: waiting for N sandbox cleanup(s) (Ctrl-C to skip)`) and waits up to 120 seconds via `client.waitForPendingCleanups()`, stopping as soon as everything settles. Pressing Ctrl-C (`SIGINT`) or sending `SIGTERM` during that wait skips straight to the final warning and exits cleanly. Any still-unconfirmed leftovers are named on stderr by Provider and redacted sandbox name or id, pointing to the Provider dashboard. Under `--json`, stdout stays strictly the JSON result while the waiting line, warnings, and redacted SDK diagnostics go to stderr. The executable flushes both streams before exiting when shutdown leaves work outstanding.
- **Failed creates:** Recovery reports are capped at 60 seconds. Late Archil creates are still deleted in the background, and Archil deletes run one at a time. Daytona recovery deletes only exact `kubik-create` label matches from lookup results.

### Added

- **Smol Machines Provider:** `smolmachines` is accepted by `--provider` and `--providers` and joins the default Standalone chain (after boat.dev, before Docker). Standalone mode recognizes `SMOL_CLOUD_TOKEN` through the plain `fetch` REST adapter with no optional peer package. Remote BYOK adds `KUBIK_BYOK_SMOLMACHINES_API_KEY` for Runs, Sessions and Plans.
- **boat.dev Provider:** Use `--provider boat` for Standalone Runs with `BOAT_API_KEY`. Remote mode uses deployment `BOAT_API_KEY` for shared Runs, Races and Sessions. Set `KUBIK_BYOK_BOAT_API_KEY` for BYOK Runs and Sessions.
- **Archil Provider:** `archil` is accepted by `--provider` and `--providers` and joins the default Standalone chain (after Fly.io Sprites, before Docker). Standalone mode recognizes `ARCHIL_API_KEY` + `ARCHIL_REGION` together through the optional `disk@^1.22.0` peer SDK (requires Node 22.19+; `disk` is the generic npm name that publishes Archil's SDK). Remote BYOK adds `KUBIK_BYOK_ARCHIL_KEY` and `KUBIK_BYOK_ARCHIL_REGION` (both required together).
- **Fly.io Sprites Provider:** `sprites` is accepted by `--provider` and `--providers` and joins the default Standalone chain (after Vercel Sandbox, before Docker). Standalone mode recognizes `SPRITES_TOKEN`; the adapter calls the Sprites REST API with plain `fetch`, so no extra peer package is needed. Remote BYOK adds `KUBIK_BYOK_SPRITES_KEY`.
- **Vercel Sandbox Provider:** `vercel` is accepted by `--provider` and `--providers` and joins the default Standalone chain (after Modal, before Docker). Standalone mode recognizes `VERCEL_TOKEN` + `VERCEL_TEAM_ID` + `VERCEL_PROJECT_ID` together through the optional `@vercel/sandbox@^5.4.1` peer SDK (requires Node 22.19+; does not load under Bun's `undici` shim). Remote BYOK adds `KUBIK_BYOK_VERCEL_TOKEN`, `KUBIK_BYOK_VERCEL_TEAM_ID` and `KUBIK_BYOK_VERCEL_PROJECT_ID` (all three required together).
- **Modal Provider:** `modal` is accepted by `--provider` and `--providers` and joins the default Standalone chain (before Docker). Standalone mode recognizes `MODAL_TOKEN_ID` + `MODAL_TOKEN_SECRET` (with optional `MODAL_ENVIRONMENT`) through the optional `modal` peer SDK (Node 22+ or Bun). Remote BYOK adds `KUBIK_BYOK_MODAL_TOKEN_ID` + `KUBIK_BYOK_MODAL_TOKEN_SECRET` (both required together) with optional `KUBIK_BYOK_MODAL_ENVIRONMENT`.

### Changed

- **Redaction:** error envelopes redact Smol Machines `smk_*` keys, the `smolmachinesApiKey` field, `X-Kubik-Smolmachines-Key` header values and Smol Machines signed port links, alongside Archil `key-` keys (length-guarded), the `archilApiKey` field, `X-Kubik-Archil-Key` header values and Archil's `X-Archil-Token` port tokens, Fly `fm2_` tokens (bare and behind a `FlyV1` scheme), the `spritesToken` field and `X-Kubik-Sprites-Key` header values, Vercel token prefixes (`vcp_`, `vci_`, `vca_`, `vcr_`, `vck_`), Vercel credential fields and `X-Kubik-Vercel-Token`/`X-Kubik-Vercel-Team-Id`/`X-Kubik-Vercel-Project-Id` header values, plus Modal `ak-`/`as-` token pairs and `X-Kubik-Modal-Token-Id`/`X-Kubik-Modal-Token-Secret` header values.
- **Shared redaction & BYOK schema:** Redaction rules and BYOK credential/header specs now come from the dependency-free `@kubik-dev/sdk/redaction` and `@kubik-dev/sdk/byok` subpaths (raise `@kubik-dev/sdk` dependency floor to `^0.10.0` in the next lockstep release before publishing), so error envelopes additionally scrub third-party auth headers (`x-api-key`, `Private-Token`, `Proxy-Authorization`, ...), `Cookie` and `Set-Cookie` headers, curl `-u`/`--user` credentials and URL userinfo, and match caller-supplied secrets in their URI-encoded, JSON-escaped and base64 spellings.

## 0.3.0 - 2026-12-27

### Added

- **Local Docker Provider (`KUBIK_DOCKER_ENABLED=1`):** Standalone mode recognizes `KUBIK_DOCKER_ENABLED=1` without cloud keys. Use `--provider docker` for local Plans and Runs or include Docker in a Race. Provider output identifies local containers, which share the host kernel without VM isolation. Docker costs `$0`. Session commands still require Remote mode.

### Changed

- Updated `@kubik-dev/sdk` dependency to `^0.9.0`, bringing the zero-dependency Local Docker Engine adapter and GNU/BSD tar root `"./"` directory extraction fix into Standalone CLI execution.

## 0.2.0 - 2026-12-26

### Added

- **Session env & secrets flags:** `kubik session create`, `exec` and `start` accept repeatable `--env KEY=VAL` for non-secret variables and `--secret-env KEY`, which reads the secret value from the process environment so it never appears in argv or shell history. `--secret-env KEY=VAL` is rejected with `bad_request` and a hint; a missing `KEY` fails with `bad_request` naming the variable. Secret values are appended to the CLI redaction list. Shared validation with the SDK: name regex, reserved names, 64 variables / 64 KiB cap. See ADR-0012.

### Changed

- Updated `@kubik-dev/sdk` dependency to `^0.8.0`, bringing fail-closed remote file/archive size probes and guest-side bounded detached log slicing for Daytona and Blaxel into Standalone CLI execution.

## 0.1.0 - 2026-12-26

### Added

- Initial `0.1.0` release of `@kubik-dev/cli` (`kubik`), a machine-first CLI for Kubik built with zero framework code on top of Node 20+ `node:util` `parseArgs`, with `@kubik-dev/sdk@^0.7.0` as the only runtime dependency (including cross-chunk stream redaction across interleaved stdout/stderr logs) and the 5 Provider SDKs (`@daytonaio/sdk`, `@blaxel/core`, `@insforge/instabox-sdk`, `@boxd-sh/sdk`, `@luxorai/sandbox`) as optional peers for Standalone mode.
- Commands: `kubik status [--check]` (credential and Provider readiness plus a dry Plan), `kubik providers` (health, latency, sizes, prices, image kind, capabilities), `kubik plan <run|race|session> [command]` (read-only placement with per-Provider walk; exit 0 on `plan.ok` and 1 otherwise), `kubik run` with `run get`/`run kill` and `--` escaping (live streaming, `killRun` on SIGINT/SIGTERM, sandbox exit code parity), `kubik race` with `race get` (2 to 4 Provider lanes with Fastest and Cheapest winners), and `kubik session` with `create`, `list`, `get`, `exec`, `start`, `cmd get|wait|kill`, `preview`, `read`, `write`, `renew`, `close`, and `kill`.
- Remote vs. Standalone execution with exact env-var parity with `@kubik-dev/mcp`: `KUBIK_API_KEY`, `KUBIK_BASE_URL`/`KUBIK_HTTP_URL` (strict `https:` outside loopback, rejecting embedded credentials, query strings, and fragments), `KUBIK_MODE`, `KUBIK_ROUTING_POLICY`, `KUBIK_ROUTING_CHAIN`, `KUBIK_QUICK_FALLBACK_MS`, `KUBIK_DEFAULT_TIMEOUT_SECONDS`, and Provider keys.
- Explicit Remote BYOK: `KUBIK_BYOK_DAYTONA_API_KEY`, `KUBIK_BYOK_BL_API_KEY` + `KUBIK_BYOK_BL_WORKSPACE`, `KUBIK_BYOK_INSTABOX_API_KEY`, `KUBIK_BYOK_BOXD_API_KEY` (+ `KUBIK_BYOK_BOXD_REGION`), `KUBIK_BYOK_LUXOR_API_KEY`, and opt-in ambient forwarding via `KUBIK_REMOTE_BYOK=true`.
- Machine-first `--json` contract: one JSON object on stdout for non-streaming commands, JSONL streaming (`started`, `log`, `summary`) for `kubik run` and `session cmd wait`, and a single closed error envelope JSON line on stderr with exit codes 0/1 plus 130/143 on signals.
- Closed 21-code error union (`bad_request` through `server_error`) with `httpStatus`, `retryable`, and actionable `hint` fields, and full secret redaction (key prefixes, Bearer tokens, preview tokens, host-embedded subdomain tokens) across every error path. `session preview` keeps the raw HTTPS Preview URL intact on success only.
- Multi-process stateful attach commands (`run get`/`run kill`, `race get`, all `session` subcommands) require Remote mode and fail in Standalone mode with `unsupported_in_standalone`.
