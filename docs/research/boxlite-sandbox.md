# BoxLite / BoxLite Cloud Research (Candidate Kubik Provider)

- **Scope:** Evaluate BoxLite Cloud (`https://boxlite.ai/`, `https://docs.boxlite.ai/`, `https://api.boxlite.ai`) against `SandboxProviderAdapter` in [adapter.ts:221](/C:/Users/bayue/Documents/projects/kubik/packages/sdk/src/providers/adapter.ts:221) and the onboarding contract in [adding-a-provider.md:1](/C:/Users/bayue/Documents/projects/kubik/docs/agents/adding-a-provider.md:1). Focus is the managed cloud REST API, not the local KVM/hypervisor runtime.
- **Sources (primary only):** the official site ([home](https://boxlite.ai/), [pricing](https://boxlite.ai/pricing)), official docs ([Cloud REST API](https://docs.boxlite.ai/cloud/rest-api), [API keys](https://docs.boxlite.ai/cloud/api-keys), [Box REST API guide](https://docs.boxlite.ai/guides/agent-service-endpoint), [Box sizes](https://docs.boxlite.ai/cloud/box-sizes), [Box lifecycle](https://docs.boxlite.ai/cloud/box-lifecycle), [Box costs](https://docs.boxlite.ai/cloud/box-costs), [Cost controls](https://docs.boxlite.ai/cloud/cost-controls), [Billing](https://docs.boxlite.ai/cloud/billing), [Plans and limits](https://docs.boxlite.ai/cloud/plans), [Cloud vs open source](https://docs.boxlite.ai/cloud/vs-opensource), [Network policy](https://docs.boxlite.ai/cloud/network-policy), [Tunnels](https://docs.boxlite.ai/cloud/tunnels), [Serve HTTP](https://docs.boxlite.ai/cloud/serve-http), [Images](https://docs.boxlite.ai/cloud/images), [Use your own image](https://docs.boxlite.ai/cloud/use-your-image), [Image catalog](https://docs.boxlite.ai/cloud/image-catalog), [Domains](https://docs.boxlite.ai/cloud/domains), [Node.js SDK reference](https://docs.boxlite.ai/reference/nodejs.md)), the official OpenAPI spec `openapi/box.openapi.yaml` in [boxlite-ai/boxlite](https://github.com/boxlite-ai/boxlite/blob/main/openapi/box.openapi.yaml) (cited as `openapi:<line>`), the live Swagger explorer at `https://api.boxlite.ai/swagger-ui-init.js`, unauthenticated live probes against `https://api.boxlite.ai/v1/config`, `/v1/me`, `/v1/boxes`, `/api/shared-regions`, `/api/config`, and the unpacked official npm package `@boxlite-ai/boxlite@0.18.0` (cited as `sdk:<path>:<line>`).
- **Live probe:** No real API key was available. Live calls were unauthenticated capability discovery and rejected-auth probes only (HTTP 200 on `/v1/config`, `/api/config`, `/api/shared-regions`; HTTP 401 on `/v1/me` and `/v1/boxes`; HTTP 404 on documented preview routes). A local Convex-equivalent esbuild bundle and runtime import test was run (see Q2). Everything requiring a real box is marked **Needs live probe**.
- **Date inspected:** 2026-12-28 (live probes on 2026-12-27 UTC).

---

## Summary

| #   | Question                            | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Confidence                                                                                                                                                                                                                                                                                    |
| --- | ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Cloud vs local architecture         | Yes. BoxLite Cloud is a public hosted REST API at `https://api.boxlite.ai/v1/...` callable with plain `fetch()` from Convex Node 24 actions. No local KVM/hypervisor binary is needed for Cloud. The open-source Rust/KVM runtime is the same core box model plus an optional `boxlite serve` REST server; Cloud adds orgs, quotas, managed tunnels, volumes, domains, checkpoints, and billing.                                                                                                                                                                                                    | Confirmed by docs, OpenAPI, and live probes                                                                                                                                                                                                                                                   |
| 2   | SDKs, REST API, Convex bundling     | Official TS SDK is `@boxlite-ai/boxlite@0.18.0` (Apache-2.0, Node >= 18, ESM only, zero runtime deps, optional native platform packages and optional peer `playwright-core`). It is a Rust N-API `.node` addon; the Linux x64 native package is 125.8 MB unpacked. Convex-equivalent esbuild bundling produces 58,152 bytes but fails at import with `Cannot find native binding`. A pure `fetch()` REST adapter is viable and much cleaner. Live Cloud base URL is `https://api.boxlite.ai`, with `/v1/...` routes and legacy `/api/...` platform routes.                                          | Confirmed by npm metadata, unpacked source, and local bundle test                                                                                                                                                                                                                             |
| 3   | Auth and BYOK                       | Single fleet-level key `blk_live_...`, header `Authorization: Bearer <key>`. No org/region header or region-scoped endpoint; one shared region `us`. `BOXLITE_API_KEY`, `BOXLITE_REST_URL`, `BOXLITE_REST_PATH_PREFIX` are the env names; `ApiKeyCredential.fromEnv()` reads `BOXLITE_API_KEY` only when called. Per-client credential with no silent global env fallback in `JsBoxlite.rest(options)`. Add `blk_live_` to the 7-surface redaction regex.                                                                                                                                           | Confirmed by docs, SDK source, and 401 probe; full key length/charset needs live key                                                                                                                                                                                                          |
| 4   | Pricing, plans, billing model       | No Free plan. Pay as you go (prepaid wallet, 20 boxes, 2 concurrent, max 1 vCPU/2 GiB/10 GiB), Starter ($10/mo, $100 quota, 80 boxes, 80 concurrent, max 2/4/20), Team ($100/mo, $1,000 quota, 1,000 boxes, 1,000 concurrent, max 16/32/100), Custom. Rates: $0.0504/vCPU-hr + $0.0144/GiB-hr running, $0.00018/GiB-hr disk until delete. Egress, API calls, preview URLs, boot time not metered. Kubik `billingModel: "allocated"`.                                                                                                                                                                | Confirmed by pricing page and docs                                                                                                                                                                                                                                                            |
| 5   | Sizing and regions                  | `cpus` 0.125 to 16 (multipleOf 0.001), `memory_mib` >= 128 whole MiB, `disk_size_gb` >= 1. All four Kubik sizes are expressible, but plan ceilings gate `medium` to Starter+ and `large`/`xlarge` to Team+. One shared region `us`; no region parameter. Size/quota errors: 400 `invalid_argument`, 403 `insufficient_balance`, 429 `resource_exhausted`, 408/503 capacity.                                                                                                                                                                                                                         | Confirmed by OpenAPI, pricing, live `/api/shared-regions`; exact error wording needs live probe                                                                                                                                                                                               |
| 6   | Custom images (`imageKind`)         | Arbitrary public OCI images via `image` on `CreateBoxRequest` (default `alpine:latest`), pinned to a digest on first boot. 20-image org catalog limit (built-ins free). Strong `imageKind: "oci"` candidate pending the live tools probe.                                                                                                                                                                                                                                                                                                                                                           | Confirmed by docs and OpenAPI; required tools need live probe                                                                                                                                                                                                                                 |
| 7   | Exec, streaming, timeouts, detached | `POST /exec` takes argv (`command` + `args`), not a shell. `sync: true` gives one HTTP response with exit code, stdout/stderr, timeout 0.1 to 300 s, `max_output_bytes` 1 KiB to 10 MiB per stream. Async `sync: false` returns `execution_id`, streams stdout/stderr over WebSocket `GET /executions/{id}/attach` with channel-tagged binary frames, survives WebSocket close, and supports `GET /executions/{id}`, `DELETE /executions/{id}` (SIGKILL), and `GET /executions`. Detached jobs need the Kubik Boxd-style `setsid` + `nohup` wrapper and exec-based polling for a pure REST adapter. | Confirmed by OpenAPI; live streaming/timeout behavior needs probe                                                                                                                                                                                                                             |
| 8   | Files and archives                  | Native REST `PUT                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    | GET /{prefix}/boxes/{box_id}/files`with`application/x-tar`payloads (tar archive extraction/download). Live`/v1/config`has no`file_transfer_max_bytes` advertised, so the parser limit is unknown; Kubik's 25 MiB file and 64 MiB archive caps are plausible but need a live round-trip check. | Confirmed by OpenAPI; size caps need live probe |
| 9   | Ports and preview URLs              | Dynamic `POST /v1/{prefix}/boxes/{id}/network/tunnel?port=N` with `isPublic` (default true) returns `{uri, isPublic, token}`. Inbound must be enabled (default disabled since 0.10.5). `private_tunnels_enabled: true` live. Docs describe signed preview URLs with `expiresInSeconds` (default 60) and `?BOXLITE_BOX_AUTH_KEY=`, but those `/api/box/...` routes returned 404 on the live control plane. No documented tunnel token TTL; custom domains require Starter/Team.                                                                                                                      | Confirmed by OpenAPI + live config; signed URL availability needs live probe                                                                                                                                                                                                                  |
| 10  | Lifecycle, TTL, cleanup             | Create-time `auto_stop` (idle seconds, 0 disables, platform default 900 and cloud rejects non-zero below 60), `auto_delete` (seconds after stop, 0 disables, must exceed `auto_stop` when both non-zero), `auto_resume` (default true). **No native TTL renewal and no hard TTL endpoint.** Stopping stops compute; deleting a box permanently removes its disk and ends all charges.                                                                                                                                                                                                               | Confirmed by OpenAPI and docs                                                                                                                                                                                                                                                                 |
| 11  | Usage and cost (`getUsageByRef`)    | `GET /v1/{prefix}/boxes/{box_id}/usage` returns archived periods `{start_at, end_at, cpu, memory_gib, disk_gib}` including after deletion; periods still running or ended in the last minute or so are excluded. Org-level `GET /api/organizations/{id}/usage/boxes` returns `cpuHours`, `memoryGibHours`, `diskGibHours`. **No USD cost anywhere in the public APIs.** Derived cost from published rates gives `exact: false`.                                                                                                                                                                     | Confirmed by OpenAPI and live Swagger; settle latency needs live probe                                                                                                                                                                                                                        |
| 12  | Verdict                             | **Conditional Go.** A pure `fetch()` REST adapter fits Kubik well on architecture, auth, OCI images, sizing, files, and cleanup. Conditions: accept derived (non-exact) cost, implement external TTL enforcement because `renewTtl` has no native server counterpart, verify deployed preview/signed URL behavior, verify detached polling and file caps, and verify required tools in a pinned OCI image.                                                                                                                                                                                          | See verdict section                                                                                                                                                                                                                                                                           |

---

## Q1. Cloud vs Local architecture

**Answer: Yes, BoxLite Cloud exposes a public, directly callable hosted REST API that can be used from Convex Node 24 actions and `@kubik-dev/sdk` without any local KVM/hypervisor binaries.**

- The official site separates the two products explicitly: "BoxLite is an open-source microVM runtime. Embed it in your application or use the same core API on infrastructure we manage." Under "BoxLite Cloud": "We manage capacity and storage. Set a Box to stop when idle and wake on access." Under "Open source": "Run BoxLite in your own process on a supported host with hardware virtualization. No Cloud account needed." ([boxlite.ai](https://boxlite.ai/); [Cloud vs open source](https://docs.boxlite.ai/cloud/vs-opensource.md))
- The open-source side is an embeddable Rust library (`libkrun`/KVM on Linux, Apple Hypervisor.framework on macOS) plus an optional `boxlite serve` REST server; its API contract is the BoxLite Box API (`openapi/box.openapi.yaml:15-24`, `openapi:120-136`). Cloud runs that same box API on managed infrastructure and adds organizations, quotas, managed volumes, checkpoints, domains, secrets, and billing ([Cloud vs open source](https://docs.boxlite.ai/cloud/vs-opensource.md)).
- The hosted API host is `https://api.boxlite.ai` with `/v1/...` routes. `openapi:120-136` sets `servers[0].url` to `{scheme}://{host}{basePath}/v1` with `host: api.boxlite.ai` and `basePath: ""`, and notes that Cloud stages still answer older `/api` forms. [Cloud REST API](https://docs.boxlite.ai/cloud/rest-api) confirms: "Base URL: `https://api.boxlite.ai`" and shows `curl ... https://api.boxlite.ai/v1/boxes`.
- Live proof that no local runtime is involved: `GET https://api.boxlite.ai/v1/config` returned HTTP 200 with `{"capabilities":{...}}`; `GET https://api.boxlite.ai/api/shared-regions` returned `[{"id":"us","name":"us","regionType":"shared",...}]`; `GET https://api.boxlite.ai/v1/me` with an invalid key returned HTTP 401 JSON.
- **Kubik rule:** a `"use node"` Convex action can call `https://api.boxlite.ai/v1/...` with `fetch()` directly. The virtualisation requirement stays on BoxLite's execution hosts, never on the Convex container (`sdk:README.md:188-206`, [Node.js SDK reference](https://docs.boxlite.ai/reference/nodejs.md)).

---

## Q2. Official SDK(s), REST API and Convex bundling

**Answer: There is one official TypeScript/JS SDK, `@boxlite-ai/boxlite@0.18.0`, and it is a native Rust N-API addon, not a pure HTTP client. Under Convex's esbuild options it fails at import. A pure `fetch()` REST adapter is viable and is the recommended integration path.**

### Packages (npm metadata, inspected 2026-12-28)

| Package                               | Version | License    | Deps                                                                                                              | Notes                                                                                                                                                                                                             |
| ------------------------------------- | ------- | ---------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `@boxlite-ai/boxlite`                 | 0.18.0  | Apache-2.0 | No runtime `dependencies`; `engines.node: ">=18.0.0"`; `type: "module"`; optional peer `playwright-core >=1.58.0` | Main ESM SDK, 369,675 bytes unpacked (`sdk:package.json:1-86`). `napi.binaryName: "boxlite"`, targets `aarch64-apple-darwin`, `x86_64-unknown-linux-gnu`, `aarch64-unknown-linux-gnu` (`sdk:package.json:15-25`). |
| `@boxlite-ai/boxlite-linux-x64-gnu`   | 0.18.0  | Apache-2.0 | Optional dependency of the above                                                                                  | **125,849,889 bytes unpacked** native `.node` addon (`npm view`), Linux x64 only.                                                                                                                                 |
| `@boxlite-ai/boxlite-linux-arm64-gnu` | 0.18.0  | Apache-2.0 | Optional dependency                                                                                               | Native `.node` addon.                                                                                                                                                                                             |
| `@boxlite-ai/boxlite-darwin-arm64`    | 0.18.0  | Apache-2.0 | Optional dependency                                                                                               | 79,747,328 bytes unpacked.                                                                                                                                                                                        |
| `boxlite`                             | 0.0.0   | UNLICENSED | Empty placeholder                                                                                                 | This is the Python package's name, not a usable JS SDK. Do not depend on it.                                                                                                                                      |

Third-party wrappers such as `@computesdk/boxlite` and `@sandbank.dev/boxlite` are not official SDKs. There is no separate pure-JS BoxLite Cloud HTTP client from the vendor.

### Unpacked SDK source facts

- `sdk:dist/index.js:21-29`: `JsBoxlite` is a subclass of `getJsBoxlite()` from `./native.js`, and `JsBoxlite.rest(options)` constructs a native `JsBoxliteRestOptions` handle. There is no bare `Boxlite` export in JS, even though Python docs use `boxlite.Boxlite.rest(...)`.
- `sdk:dist/native.js:12-27`: static `import * as native from "../native/boxlite.js"` and mutation of `native.JsBox.prototype` at module load time. Means the `.node` binary must load before any export is available.
- `sdk:native/boxlite.js:6-12,67-73`: auto-generated NAPI-RS loader using `createRequire(import.meta.url)` and `require('fs')`, checking `NAPI_RS_NATIVE_LIBRARY_PATH`, then local `./boxlite.<platform>.node`, then optional platform packages such as `@boxlite-ai/boxlite-linux-x64-gnu`.
- `sdk:dist/options.js:20-26`: `BoxliteRestOptions` is a pure-TS bag `{url, credential, pathPrefix}`; no `from_env()` in Node (Python has `BoxliteRestOptions.from_env()`).
- `sdk:dist/credential.js:20` and `sdk:dist/native-contracts.d.ts:394-400`: `ApiKeyCredential` is the native constructor with `new (key: string)` and `fromEnv(): ApiKeyCredential | null` reading `BOXLITE_API_KEY`.
- `sdk:dist/browserbox.js:403` contains `await import("playwright-core")`, which esbuild cannot resolve unless `playwright-core` is installed or marked external.

### REST API surface (primary OpenAPI + live Swagger)

Base URL `https://api.boxlite.ai`; Box API under `/v1` (with optional `{prefix}` routing slot discovered via `Principal.path_prefix` from `GET /v1/me`, `openapi:47-67`, `sdk:README.md:212-238`). Platform API under `/api` (live Swagger `swagger-ui-init.js`). Key endpoints from `openapi/box.openapi.yaml`:

- Discovery: `GET /v1/config` (`openapi:180-196`, no auth), `GET /v1/me` (`openapi:201-219`).
- Boxes: `GET|POST /{prefix}/boxes` (`openapi:405-504`), `GET|HEAD|DELETE /{prefix}/boxes/{box_id}` (`openapi:506-568`), `GET /{prefix}/boxes/{box_id}/usage` (`openapi:570-613`), `POST /{prefix}/boxes/{box_id}/start` (`openapi:618`), `POST .../stop` (`openapi:658`).
- Exec: `POST /{prefix}/boxes/{box_id}/exec` (`openapi:1025-1110`), `GET /{prefix}/boxes/{box_id}/executions` (`openapi:1112-1142`), `GET|DELETE /{prefix}/boxes/{box_id}/executions/{exec_id}` (`openapi:1144-1201`), `GET .../{exec_id}/attach` WebSocket (`openapi:1264-1362`), `GET /{prefix}/boxes/{box_id}/attach` (`openapi:1203-1262`), `POST .../{exec_id}/signal` (`openapi:1364-1408`), `POST .../{exec_id}/resize` (`openapi:1410-1454`).
- Files: `PUT|GET /{prefix}/boxes/{box_id}/files` (`openapi:1459-1562`).
- Network: `POST|DELETE /{prefix}/boxes/{box_id}/network/tunnel` (`openapi:1567-1672`), `PUT /{prefix}/boxes/{box_id}/network/inbound` (`openapi:1674`), `PUT .../network/outbound` (`openapi:1718`).
- Images / volumes / domains / metrics / checkpoints: `/{prefix}/images`, `/{prefix}/volumes`, `/{prefix}/domains`, `/{prefix}/metrics`, `/{prefix}/boxes/{box_id}/metrics`, `/{prefix}/checkpoints` (`openapi:224-405`, `openapi:2183-2760`).
- Live platform routes (not in `openapi/box.openapi.yaml`, from `https://api.boxlite.ai/swagger-ui-init.js`): `/api/box/paginated`, `/api/organizations/{organizationId}/usage/boxes`, `/api/images/usage`, `/api/preview/{boxId}/access`, `/api/shared-regions`, `/api/config`, `/api/admin/usage`.

### Convex-equivalent esbuild bundle test

Ran esbuild 0.27.0 from this repo's `node_modules/.bun/esbuild@0.27.0/node_modules/esbuild` with `platform: "node"`, `format: "esm"`, `target: "esnext"`, `conditions: ["convex", "module"]`, `splitting: true`, `treeShaking: true`, `minifySyntax: true`, `minifyIdentifiers: true`, `minifyWhitespace: false`, `keepNames: true`, `define: {"process.env.NODE_ENV": '"production"'}` on a wrapper statically importing `JsBoxlite`, `BoxliteRestOptions`, `ApiKeyCredential`, `BoxliteError`, `SimpleBox` and calling `JsBoxlite.rest(...)` with `playwright-core` external:

| Variant                                         | Output                                                          | Result                                                                                                                                                                                                                                                                                                                     |
| ----------------------------------------------- | --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Plain static import, `playwright-core` external | 0 errors, 0 warnings, **58,152 bytes** in 1 file from 15 inputs | **Fails at import** under Node: `Cannot find native binding. npm has a bug related to optional dependencies ...`. The bundled `native/boxlite.js` inlines `createRequire(import.meta.url)` and tries to `require()` the platform `.node` package relative to the bundle, which does not exist on disk in a Convex isolate. |
| Without `playwright-core` external              | Build fails                                                     | `Could not resolve "playwright-core"` from `sdk:dist/browserbox.js:403`.                                                                                                                                                                                                                                                   |

- **External packages option:** `node.externalPackages: ["@boxlite-ai/boxlite"]` (plus `playwright-core` if importing the package root) would leave the runtime `require` to Convex's npm-installed package. Convex docs explicitly allow native addon packages as external (`node_modules/convex/docs/functions/bundling.mdx:150-196`, using `sharp` as an example). However that installs a 125.8 MB Linux x64 `.node` binary into the Node action environment just to make HTTP calls. It needs a live `npx convex dev --once` push to confirm it loads, and it adds a heavy first-push latency and code-size cost.
- **Pure `fetch()` REST adapter verdict: viable and cleaner.** Every Kubik contract operation has a documented REST counterpart: create/start/stop/delete, `sync: true` exec, async exec start/status/kill, tar file upload/download, tunnel prepare/revoke, usage periods, and `/v1/config` capability discovery. Live streaming through WebSocket `GET .../attach` is the only feature requiring a WebSocket, and Convex actions cannot hold long-lived sockets across ticks anyway; Kubik's `ExecOptions.onStdout`/`onStderr` are optional ([adapter.ts:294](/C:/Users/bayue/Documents/projects/kubik/packages/sdk/src/providers/adapter.ts:294)). The adapter should be pure HTTP in `packages/sdk/src/providers/boxlite.ts` with no `@kubik-dev/sdk` runtime dependency on the native SDK, and no new `convex.json` needed.
- **Runtime floor:** the SDK advertises Node >= 18, compatible with `@kubik-dev/sdk`'s Node 20 floor, but the native addon is Linux x64/arm64 or macOS arm64 only; Windows native is not supported (`[Node.js SDK reference](https://docs.boxlite.ai/reference/nodejs.md)`). With a pure REST adapter this floor is irrelevant.

---

## Q3. Auth and BYOK

**Answer: One fleet-level API key with prefix `blk_live_...`, sent as `Authorization: Bearer <key>`. No org or region header is required. `blk_live_` is not covered by Kubik's current redaction regex and must be added to all seven surfaces.**

- **Credential shape:** [API keys and authentication](https://docs.boxlite.ai/cloud/api-keys) states: "Every call to BoxLite Cloud carries one credential: an API key you create in the console and send as a bearer token." Format `blk_live_...`, transport `Authorization: Bearer <YOUR_API_KEY>`. Masked form shown as `blk_live_********************UHK`. Permissions on keys issued today are `Full` ("a fleet-level credential, not a read-only token"); older `Boxes` keys cannot reach image endpoints and return 403. There is no narrower key to issue. Expiry is optional (default `No expiration`).
- **Live rejected-auth probe:** `GET https://api.boxlite.ai/v1/me` with `Authorization: Bearer blk_live_invalidprobe0000000000000000` returned `401`, `www-authenticate: Bearer`, `content-type: application/json`, body `{"path":"/api/v1/me","timestamp":"...","statusCode":401,"error":"Unauthorized","message":"Invalid credentials","code":"unauthenticated"}`. Without a header, `GET /v1/boxes` returned the same 401 shape.
- **No org/region header:** `CreateBoxRequest` (`openapi:4144-4305`) has no region or organization field. `GET /v1/me` returns `Principal.path_prefix` (used by the official SDK for `/v1/{prefix}/...` routes) but the docs' quickstarts call `https://api.boxlite.ai/v1/...` with no prefix, and `openapi:58-63` says a null/empty prefix means `/v1/boxes/...`. **Needs live probe:** whether a real Cloud key returns a non-null `path_prefix` that is mandatory for some orgs; a REST adapter should call `GET /v1/me` once per credential and prepend the returned prefix if present.
- **Env vars:** `BOXLITE_API_KEY` (required), `BOXLITE_REST_URL` (required, `https://api.boxlite.ai`), `BOXLITE_REST_PATH_PREFIX` (optional, self-hosted only; leave unset for Cloud). [API keys and authentication](https://docs.boxlite.ai/cloud/api-keys), [Box REST API guide](https://docs.boxlite.ai/guides/agent-service-endpoint). Also `BOXLITE_PROFILE` selects a CLI profile (`sdk:README.md` and docs), and `NAPI_RS_NATIVE_LIBRARY_PATH` is for the native loader (`sdk:native/boxlite.js:68`).
- **Global state / env fallbacks:** `JsBoxlite.rest(new BoxliteRestOptions({url, credential}))` takes the credential on the client (`sdk:dist/index.js:24-28`, `sdk:dist/options.js:20-26`). There is no documented silent `process.env` fallback in `JsBoxlite.rest`; `ApiKeyCredential.fromEnv()` is an explicit opt-in (`sdk:dist/native-contracts.d.ts:399-400`, `sdk:README.md:203-205`). Wrapper boxes (`SimpleBox`, etc.) use an internal default runtime and are not appropriate for BYOK ([Node.js SDK reference](https://docs.boxlite.ai/reference/nodejs.md)). A pure `fetch()` adapter has zero global state by construction.
- **Kubik mapping:**
  - `ProviderCredentials`: `boxliteApiKey?: string` only. No separate region or workspace.
  - HTTP BYOK header: `X-Kubik-Boxlite-Key`.
  - Env: `BOXLITE_API_KEY` (matching BoxLite's own name).
  - Redaction: add `blk_live_[A-Za-z0-9_-]{16,}` to the shared prefix regex in all seven surfaces, for example [convex/http.ts:122](/C:/Users/bayue/Documents/projects/kubik/convex/http.ts:122), [adapter.ts:68](/C:/Users/bayue/Documents/projects/kubik/packages/sdk/src/providers/adapter.ts:68), `convex/providers/sentry.ts`, `src/lib/sentry.ts`, `packages/sdk/src/providers/streamRedactor.ts`, `packages/cli/src/redact.ts`, `packages/mcp/src/redact.ts`; add `boxliteApiKey` and `x-kubik-boxlite-key` to the field-name rules. Note the existing `bl_` alternative does **not** match `blk_live_...` because the third character of `blk` is `k`, not `_`, so an explicit `blk_live_` rule is needed. `blk_live_` is specific enough to use directly, guarded by a left boundary `(?<![A-Za-z0-9])`. The existing `Bearer\s+[A-Za-z0-9._~+/=-]{4,}` rule already covers `Bearer blk_live_...` in error text.
  - Also redact private tunnel tokens and `BOXLITE_BOX_AUTH_KEY` values after probing their format.

---

## Q4. Pricing, plans and billing model

**Answer: There is no Free plan. BoxLite Cloud offers Pay as you go, Starter, Team, and Custom. Compute is metered on allocated vCPU and memory while running, which is Kubik's `allocated` billing model. Disk is charged separately until the box is deleted.**

- **Plans** ([pricing](https://boxlite.ai/pricing), [Plans and limits](https://docs.boxlite.ai/cloud/plans)):

| Plan          | Fee                   | Included quota | Total Boxes | Running at once | Max Box size             | Notable features                                                                              |
| ------------- | --------------------- | -------------- | ----------- | --------------- | ------------------------ | --------------------------------------------------------------------------------------------- |
| Pay as you go | $0/mo, prepaid wallet | None           | 20          | 2               | 1 vCPU, 2 GiB, 10 GiB    | URL for every Box, 2 hosted secrets, usage dashboard                                          |
| Starter       | $10/mo                | $100/mo        | 80          | 80              | 2 vCPU, 4 GiB, 20 GiB    | 1 managed domain, 5 hosted secrets, unlimited CI projects; 3-day trial with card verification |
| Team          | $100/mo               | $1,000/mo      | 1,000       | 1,000           | 16 vCPU, 32 GiB, 100 GiB | 5 managed + 10 custom domains, volumes, hosted custom images, unlimited secrets               |
| Custom        | By agreement          | By agreement   | Custom      | Custom          | Custom                   | Custom limits and pricing                                                                     |

- **Resource rates** ([pricing](https://boxlite.ai/pricing), [Box costs](https://docs.boxlite.ai/cloud/box-costs.md)): vCPU **$0.0504 per vCPU-hour**, memory **$0.0144 per GiB-hour**, disk **$0.00018 per GiB-hour**; `hourly = vCPU x 0.0504 + memory_GiB x 0.0144 + disk_GiB x 0.00018`. "Nothing else is metered. There is no charge for network traffic, API requests, mounted volumes, preview URLs, or the time a box spends booting." No minimum billable duration and no rounding up to the hour.
- **State billing** ([Box costs](https://docs.boxlite.ai/cloud/box-costs.md#what-each-box-state-costs)): creating/starting is free; running charges CPU + memory + disk; stopped charges disk only; deleted charges nothing. Compute stops when stop is requested, disk stops when deletion is requested. "Deleting a Box permanently removes its disk and ends charges for that Box" ([boxlite.ai](https://boxlite.ai/)).
- **Egress:** network traffic is included/not metered on all plans, but [Pricing](https://boxlite.ai/pricing) notes Team has "Higher bandwidth" and "Higher network ingress/egress" than Pay as you go and Starter, and an outbound `allow_net` policy is optional per box ([Network policy](https://docs.boxlite.ai/cloud/network-policy)).
- **Kubik `billingModel`:** `"allocated"`. `vcpuHourUsd: 0.0504`, `gbHourUsd: 0.0144`. Disk is not represented in `ProviderDescriptor.pricing` ([adapter.ts:229-234](/C:/Users/bayue/Documents/projects/kubik/packages/sdk/src/providers/adapter.ts:229)), so catalog `hourlyUsd` must include the disk component for the chosen `disk_size_gb` while noting that disk persists until deletion.
- **Derived compute + disk per hour at list rates (NOT probe values):**

| Kubik size                  | BoxLite create args (`cpus`, `memory_mib`, `disk_size_gb`) | USD/hr  | Minimum plan  |
| --------------------------- | ---------------------------------------------------------- | ------- | ------------- |
| `default` / `small` (1 / 2) | 1, 2048, 10                                                | $0.0810 | Pay as you go |
| `medium` (2 / 4)            | 2, 4096, 20                                                | $0.1620 | Starter       |
| `large` (4 / 8)             | 4, 8192, 50                                                | $0.3258 | Team          |
| `xlarge` (8 / 16)           | 8, 16384, 100 (within Team's 100 GiB cap)                  | $0.6516 | Team          |

`Small` (1/1/10 = $0.0666), `Medium` (2/4/20 = $0.1620), `Large` (4/8/50 = $0.3258) are BoxLite's own presets ([Box costs](https://docs.boxlite.ai/cloud/box-costs.md#what-the-standard-sizes-cost)). **Needs live probe:** confirm the exact `disk_size_gb` accepted for each size and record `probedAt` via `scripts/probe-sizes.ts`.

---

## Q5. Sizing and regions

**Answer: BoxLite accepts fractional CPU and independent memory, covers all four `SandboxSize` tiers, and has one shared region `us`. Plan ceilings and per-organization resource ceilings gate larger sizes.**

- **API parameters** (`CreateBoxRequest`, `openapi:4187-4212`): `cpus` (number, minimum 0.125, maximum 16, `multipleOf: 0.001`), `memory_mib` (integer, minimum 128, whole MiB), `disk_size_gb` (integer, minimum 1). All are creation-only; there is no resize endpoint. Guest sees `ceil(cpus)` vCPUs, so `nproc` reports 1 for fractional allocations, and `MemTotal` is smaller than `memory_mib` because the kernel reserves RAM ([Box sizes](https://docs.boxlite.ai/cloud/box-sizes.md#limits-and-units)). This means Kubik's `scripts/probe-sizes.ts` CPU/memory check will pass for integer `cpus` values.
- **Plan ceilings** ([pricing](https://boxlite.ai/pricing)): Pay as you go max 1/2/10, Starter max 2/4/20, Team max 16/32/100. [Billing](https://docs.boxlite.ai/cloud/billing.md#per-box-resource-ceilings) adds organization-specific CPU/memory/storage ceilings visible in the console Billing tab, and rejects requests above a ceiling before creating the box. `GET /v1/config` (live) did not advertise `capabilities.max_cpus`, `max_memory_mib`, `max_disk_size_gb`, or `max_boxes_per_path_prefix`, so those must be discovered from the account plan, not from `/v1/config`.
- **Regions:** live `GET https://api.boxlite.ai/api/shared-regions` returned a single region `{"id":"us","name":"us","regionType":"shared","proxyUrl":null}`. No region field appears in `CreateBoxRequest`, and no region header is required.
- **Error shapes** (`openapi:3060-3239`, `openapi:3780-3915`):
  - Hosted errors use `{path, timestamp, statusCode, error, message, code}` or `{error: {message, type, code, request_id}}`; `code` is the stable snake_case dispatch field.
  - `400 invalid_argument` for out-of-range values, e.g. `"invalid argument: cpus must be between 0.125 and 16, in increments of 0.001 cores"` (`openapi:3096-3107`).
  - `403` with `code: insufficient_balance` when the wallet/quota cannot fund the box (`openapi:3073-3094`).
  - `429 resource_exhausted`, e.g. `"Organization box creation limit reached: 2 of 2 boxes are already counted"` (`openapi:3203-3215`), and `503 service_unavailable` with optional `Retry-After`.
  - `408` on hosted creation timeout; the body carries `boxId` so the caller must query that box before retrying an unnamed create (`openapi:453-467`, `openapi:3196-3198`).
  - `409 invalid_state` on state conflict, `422 image_pull_failed` on an unpullable image.
- **Kubik mapping:** classify `429`, `503`, `403 insufficient_balance`, and `408` as `infra` immediately by status/code; `reclassifySizeRejection` ([adapter.ts:432](/C:/Users/bayue/Documents/projects/kubik/packages/sdk/src/providers/adapter.ts:432)) should still be called, but its message regex may not match `insufficient_balance`, so set the failure class yourself. `400 invalid_argument` for a genuinely out-of-range size is a caller bug, not a capacity signal.

---

## Q6. Custom images (`imageKind`)

**Answer: BoxLite Cloud boots arbitrary public OCI images via `image` on `CreateBoxRequest`, so it is an `imageKind: "oci"` candidate once the live tool probe passes.**

- `CreateBoxRequest.image` (`openapi:4167-4171`): "OCI image reference", default `"alpine:latest"`, example `python:3.11-slim`. [Use your own image](https://docs.boxlite.ai/cloud/use-your-image.md): "Start a Cloud box from any image on a public registry, and see what your catalog recorded about it. Name the image. There is nothing to upload, build, or approve first."
- **Warning on short names:** "`base`, `python`, and `node` are BoxLite's images, not Docker Hub's." Use fully qualified references such as `docker.io/library/python:3.12-slim` for Custom Image Sessions ([Use your own image](https://docs.boxlite.ai/cloud/use-your-image.md)).
- **Pinning:** first boot records the image in the org catalog and pins it by digest, so a moved upstream tag does not move for you ([Use your own image](https://docs.boxlite.ai/cloud/use-your-image.md), [Image catalog](https://docs.boxlite.ai/cloud/image-catalog.md)).
- **Catalog limit:** 20 images per organization, built-in images (`base`, `python`, `node`, `sandbaseai-hermes`) are free/not counted ([Images](https://docs.boxlite.ai/cloud/images.md), [Image catalog](https://docs.boxlite.ai/cloud/image-catalog.md)). Creating a box from a new image once the catalog is full is refused with no box left behind.
- **Leak gotcha:** "**A create that fails on its image still leaves the box behind**, and you never received its id. Remove it by the name you passed to `create()`" ([Use your own image](https://docs.boxlite.ai/cloud/use-your-image.md)). The adapter must always pass a known `name` (with a `kubik-` prefix) and remove by that name in `catch`/`finally` on image pull failures. `422 image_pull_failed` is a `setup` failure and does not fail over ([adding-a-provider.md:57](/C:/Users/bayue/Documents/projects/kubik/docs/agents/adding-a-provider.md:57)).
- **Built-in images:** `base`, `python`, `node`, `sandbaseai-hermes` ([Images](https://docs.boxlite.ai/cloud/images.md)). Default `alpine:latest` is Alpine/musl, so the Kubik required-tools probe (`bash`, `setsid`, `tar`, `base64`, `stat`, `dd`, GNU `dd iflag`) should use a pinned Debian/Ubuntu reference, not the default image.
- **`imageKind` verdict:** `"oci"` only after `scripts/probe-sizes.ts boxlite --image <pinned-ref>` prints `PASS`; otherwise `"provider-template"`.

---

## Q7. Command execution, streaming, timeouts, abort and detached jobs

**Answer: Commands take argv (`command` + `args`), not a shell string. Sync HTTP exec is simple but capped at 300 s and 10 MiB per stream; async exec streams over WebSocket and survives disconnect. Detached jobs are possible with either WebSocket attach or the Kubik Boxd `setsid` helper pattern.**

- **Sync exec (pure HTTP):** `POST /{prefix}/boxes/{box_id}/exec` with `"sync": true` returns `200 SyncExecResponse` `{exit_code, stdout, stderr, stdout_truncated, stderr_truncated, error_message?}` (`openapi:1049-1053`, `openapi:4927-4946`). Requires `capabilities.sync_exec_enabled: true` (confirmed live). stdin gets EOF, `tty: true` is rejected with 400, nonzero exit codes still return 200. `timeout_seconds` must be 0.1 to 300 inclusive (default 30); on timeout the server tries to kill the execution and returns `408`. `max_output_bytes` is 1,024 to 10,485,760 per stream (default 1,048,576). This covers Kubik's `exec()` contract for commands up to 300 s and 10 MiB per stream, but delivers stdout/stderr only at completion, so `onStdout`/`onStderr` callbacks cannot stream live.
- **Shell handling:** `ExecRequest` has `command: string` and `args: string[]` (`openapi:4860-4879`), i.e. argv, no shell interpretation. For Kubik's `bash` runtime call `command: "bash", args: ["-c", command]` (or pass the command in `env` to avoid argv quoting problems). Always pass `working_dir` from `SessionExecOptions.cwd`.
- **Async exec and streaming:** with `sync: false` (default), `POST /exec` returns `201 {execution_id}` (`openapi:4917-4925`). `GET /{prefix}/boxes/{box_id}/executions/{exec_id}/attach` upgrades to a WebSocket (`openapi:1264-1362`): server sends binary frames `[channel:u8][payload:bytes]` with `0x01` stdout and `0x02` stderr, and text frames `{"type":"exit","exit_code":N}` or `{"type":"error","message":"..."}`. Client sends binary stdin, `{"type":"resize",...}`, `{"type":"signal","sig":15}`, `{"type":"stdin_eof"}`. Server sends Ping every 15 s; >45 s without frames is dead. **Single-attach rule:** a second attach to the same `exec_id` returns `409`, but "the exec keeps running across WebSocket close" and the client can reconnect. Orphaned sessions are reaped per runner policy (default SIGHUP after 5 min idle). Hosted upgrade refusals repeat `code` in `X-BoxLite-Error-Code`.
- **Status, kill, abort:** `GET /executions/{exec_id}` returns `ExecutionInfo` `{execution_id, status: running|completed|killed|timed_out, exit_code, started_at, duration_ms, error_message}` (`openapi:4948-4974`). `DELETE /executions/{exec_id}` sends SIGKILL and evicts atomically, closing any attached WebSocket with an exit frame (`openapi:1165-1178`); prefer it over `POST .../signal` with signal 9, which is rejected. `GET /executions` lists live sessions including the main command (`openapi:1112-1142`), but note "polling does not refresh the box's idle clock" (`openapi:1128-1130`). On `AbortSignal`, call `DELETE /executions/{exec_id}`.
- **Detached jobs:** There is no dedicated detached-job API with byte-offset log polling. Two options:
  1. **Kubik Boxd-style helper (pure REST):** start `setsid sh -c '<command> > /tmp/.../stdout 2> /tmp/.../stderr & echo $!'` via `sync: true` exec; return `remoteCommandRef` containing the PID and log paths; `pollDetached` uses exec-based `buildRemoteRegularFileSizeProbeCommand` and `assertRemoteByteCountWithinLimit` from [adapter.ts:471](/C:/Users/bayue/Documents/projects/kubik/packages/sdk/src/providers/adapter.ts:471) and `tail -c +OFFSET` reads; `killDetached` sends `kill -TERM/-KILL`. This requires a GNU toolchain in the image (Alpine's BusyBox `dd iflag` differs).
  2. **WebSocket attach:** `startDetached` uses async `POST /exec` and returns `execution_id`; `pollDetached` uses `GET /executions/{id}` for status and a short WebSocket attach window to collect new output. This avoids shell scripts but needs WebSocket support in the Convex runtime or a separate client.
- **Idle interaction (critical):** `auto_stop` counts SDK, terminal, and preview traffic at the box boundary; "Work running inside the box does not count - a long job can be stopped mid-run" ([Box lifecycle](https://docs.boxlite.ai/cloud/box-lifecycle.md#stop-when-idle)). Create every Kubik Session with `auto_stop: 0` so detached jobs are never frozen, and enforce the hard deadline from Kubik with `killByRef`.
- **Needs live probe:** `exit_code` on `exit 3`, whether `sync: true` returns 408 on timeout and whether the process actually dies, `max_output_bytes` enforcement, and WebSocket attach from Node.

---

## Q8. Files and archives

**Answer: BoxLite Cloud has native tar-based REST file endpoints, so no exec-only fallback is needed for Kubik's 25 MiB file and 64 MiB archive caps, although the exact server parser limit must be probed.**

- `PUT /{prefix}/boxes/{box_id}/files?path=<dest>&overwrite=true` with `Content-Type: application/x-tar` uploads a tar archive and extracts it at `path`; requires the box to be running; returns `204` (`openapi:1464-1514`). A destination at or under a mount, or an archive entry landing on one, is rejected with `400`. Extracted files are owned by the container's configured user. Directory extraction follows `docker cp` semantics.
- `GET /{prefix}/boxes/{box_id}/files?path=<src>&follow_symlinks=false` downloads `application/x-tar` of the requested path; requires the box to be running; returns `200` (`openapi:1516-1562`). End a directory path with `/.` to download its contents rather than the directory itself.
- **Size caps:** `ServerConfig.capabilities.file_transfer_max_bytes` exists in the spec with an example of 1 GiB (`openapi:3624-3627`), but the live `GET /v1/config` response did **not** include this field. `RequestBodyTooLarge` (`413`, `invalid_argument`) applies when the body exceeds the parser limit (`openapi:3152-3157`). Kubik's `MAX_SESSION_TRANSFER_BYTES` of 25 MiB ([adapter.ts:25](/C:/Users/bayue/Documents/projects/kubik/packages/sdk/src/providers/adapter.ts:25)) and 64 MiB archive cap are below the example limit, but **Needs live probe**.
- **Kubik mapping:** `writeFile(path, bytes)` builds a single-file tar in memory and calls `PUT .../files?path=/`; `readFile(path, maxBytes)` either calls `GET .../files?path=<path>` with a bounded read and extracts the single entry, or probes the remote size through exec first using `buildRemoteRegularFileSizeProbeCommand` ([adapter.ts:471](/C:/Users/bayue/Documents/projects/kubik/packages/sdk/src/providers/adapter.ts:471)) before downloading. `uploadArchive`/`downloadArchive` can use the native tar endpoints directly for the whole directory, which is simpler than the SDK's `copyIn`/`copyOut` wrappers (`sdk:dist/simplebox.d.ts` documents `copyIn`/`copyOut` only at a high level).
- **Gotcha:** an `application/x-tar` upload extracts into the destination path; it is not a raw file write, so the adapter must construct tar headers correctly (including mode and parent directories) and enforce Kubik's 25 MiB limit client-side before sending.

---

## Q9. Ports and preview URLs

**Answer: Dynamic, per-port HTTPS tunnels are native with both public and private tokens, and custom domains are available on paid plans. However, the documented signed preview URL endpoints were absent from the live control plane, and tunnel token TTL is undocumented.**

- **Native tunnel endpoint (confirmed in OpenAPI + live config):** `POST /{prefix}/boxes/{box_id}/network/tunnel?port=<1..65535>` with optional body `{"isPublic": true|false}` (default true) returns `200 TunnelDescriptor` `{uri, isPublic, token}` (`openapi:1567-1634`, `openapi:5124-5140`). Safe to repeat; a private tunnel returns its complete token only when created and a masked token later. `DELETE ...?port=N` revokes access (`openapi:1635-1672`). Returns `409` while inbound is disabled.
- **Inbound default:** `network.inbound.mode` defaults to `disabled` since 0.10.5 (`openapi:4251-4258`, [Network policy](https://docs.boxlite.ai/cloud/network-policy)); `PUT /{prefix}/boxes/{box_id}/network/inbound` can flip an existing box (`openapi:1674`, live `inbound_update_enabled: true`). Kubik must create with `network: {inbound: {mode: "enabled"}}` when `"ports"` capability is declared.
- **Public vs signed/private:** for a public tunnel the `uri` is directly fetchable with no token (`https://{port}-{encodedBoxId}.{proxyDomain}`, [Serve HTTP](https://docs.boxlite.ai/cloud/serve-http.md)). For a private tunnel (`isPublic: false`, live `private_tunnels_enabled: true`), external visitors use `X-BoxLite-Access-Token` or `boxlite-access-token` in the URL query; SDKs use `X-BoxLite-Authorization` on CONNECT (`openapi:1583-1591`). [Network policy](https://docs.boxlite.ai/cloud/network-policy#present-the-token-when-the-box-is-private) also lists `Authorization: Bearer <token>`, `X-BoxLite-Preview-Token: <token>`, and `?BOXLITE_BOX_AUTH_KEY=<token>` (query parameter strips itself and sets a cookie for browser use).
- **Documented signed preview URLs (deployed status uncertain):** `GET /api/box/{boxIdOrName}/ports/{port}/preview-url` returns `{boxId, url, token}`; `GET /api/box/{boxIdOrName}/ports/{port}/signed-preview-url?expiresInSeconds=N` (default 60 s) returns `{boxId, port, token, url}` shaped `https://{port}-{token}.{proxyDomain}`; `POST /api/box/{boxIdOrName}/ports/{port}/signed-preview-url/{token}/expire` revokes it; `POST /api/box/{boxIdOrName}/public/{isPublic}` flips the public flag ([Network policy](https://docs.boxlite.ai/cloud/network-policy)). **Live probe result on 2026-12-27:** `GET .../preview-url` returned `404 {"code":"not_found","message":"Cannot GET /api/box/..."}`, and `POST .../signed-preview-url` and `POST .../public/true` returned `404 "Cannot POST /api/box/..."`, with no such paths in the live Swagger explorer. These docs appear ahead of the deployed control plane (or are served by a separate host). **Needs live probe with a real key** before relying on `signed` preview access or TTL.
- **TTL:** no TTL parameter exists on `prepareTunnel`; no expiry field is in `TunnelDescriptor`. The documented signed URL has `expiresInSeconds` with default 60 s. Kubik's `PREVIEW_DEFAULT_TTL_SECONDS` is 900 with range 60 to 3600 ([adapter.ts:19-22](/C:/Users/bayue/Documents/projects/kubik/packages/sdk/src/providers/adapter.ts:19)), so `clampPreviewTtlSeconds` can be honored only via the signed URL endpoint if it is actually deployed; otherwise `getPreviewUrl` should return `expiresAt: null`.
- **Custom domains:** managed domains (`*.boxliteapp.com`) are available on Starter (1) and Team (5); BYO domains on Team (10). A domain binds to a box port via `/{prefix}/domains` and `/{prefix}/domains/{domain}/target` (`openapi:2183-2350`, [Domains](https://docs.boxlite.ai/cloud/domains.md), [pricing](https://boxlite.ai/pricing)). Not needed for Kubik's preview URL contract.
- **Service binding:** the in-box service must bind `0.0.0.0`, not `127.0.0.1`, and a preview URL requires an open tunnel on that port ([Network policy](https://docs.boxlite.ai/cloud/network-policy#get-a-preview-url-for-a-port)).

---

## Q10. Lifecycle, TTL, idle timeout and cleanup

**Answer: BoxLite has idle-stop and delayed-delete policies set at creation, plus wake-on-access, but no hard TTL and no native TTL renewal endpoint. Deleting a box permanently deletes its disk volume and ends all charges.**

- **Create-time fields** (`CreateBoxRequest`, `openapi:4286-4304`; [Box lifecycle](https://docs.boxlite.ai/cloud/box-lifecycle.md)):
  - `auto_stop` (integer seconds, minimum 0, default 0 in the spec but **900 on Cloud**): idle time before AutoStop; `0` disables it. Cloud rejects non-zero values below 60 because its proxy idle-renewal interval is longer (`openapi/box.openapi.yaml:4286-4295`, [box.openapi.yaml:4286](https://github.com/boxlite-ai/boxlite/blob/main/openapi/box.openapi.yaml#L4286)).
  - `auto_delete` (integer seconds, minimum 0, default 0): time after a **successful stop** before AutoDelete; `0` disables it. Must be greater than `auto_stop` when both are non-zero, else creation fails with `auto_delete must be greater than auto_stop`.
  - `auto_resume` (boolean, default true): incoming operations wake an auto-stopped box with retained disk but cleared memory; a service must have a saved startup command to return.
- **No native TTL renewal:** `GET|HEAD|DELETE /{prefix}/boxes/{box_id}` (`openapi:506-568`) is the complete box resource surface; there is no `PATCH`, no `/ttl` or `/timeout` route in `openapi/box.openapi.yaml` or the live Swagger. `Box.auto_stop`/`auto_delete` are creation-only. Therefore `renewTtl(ttlSeconds)` cannot be implemented natively: return `{ providerRenewed: false, note: "BoxLite Cloud has no native TTL renewal; Kubik enforces the deadline externally" }` and rely on Kubik's `killByRef` at session expiry. Kubik's 24-hour hard session ceiling cannot be delegated to BoxLite.
- **Pause/stop:** `POST .../stop` terminates the VM while keeping disk and disk billing; `POST .../start` restarts (`openapi:618-701`). `paused` is a transient state during snapshot/export (`openapi:4061`), not a user-facing pause capability; do not declare `"pause"`.
- **Delete and leak prevention:** `DELETE /{prefix}/boxes/{box_id}?force=true` "Removes a box and all its associated data (disk, config, state)" (`openapi:537-568`). [boxlite.ai](https://boxlite.ai/) states "Deleting a Box permanently removes its disk and ends charges for that Box"; [Box costs](https://docs.boxlite.ai/cloud/box-costs.md) confirms disk billing stops when deletion is requested. Treat `404` as already deleted. There is no separate disk object to orphan (managed volumes under `/{prefix}/volumes` are separate resources; Kubik should never create them).
- **Recommended creation policy for Kubik:**
  - Runs: `auto_stop: 0`, `auto_delete: 0`, `auto_resume: false`, name prefixed `kubik-run-`, and explicit `DELETE ...?force=true` in `finally` plus a reconciliation sweep by name.
  - Sessions: `auto_stop: 0` (prevents idle stop of detached jobs), `auto_delete: 0` (since `auto_delete` only fires after a stop and cannot serve as a hard TTL), `auto_resume: false`, name prefixed `kubik-session-`, and explicit `killByRef` when Kubik's session deadline expires. A provider-side dead-man's switch is not available, so a crashed Kubik worker can leave a box billing disk indefinitely until reconciled.

---

## Q11. Usage and cost settlement (`getUsageByRef`)

**Answer: Per-box archived usage is readable after deletion and settles with roughly a one-minute lag, but it reports only physical resources (CPU, memory, disk), never USD. Kubik must derive cost from published rates and return `exact: false`.**

- **Per-box endpoint:** `GET /{prefix}/boxes/{box_id}/usage` (`openapi:570-613`), hosted only, box ID only (a reused name would be ambiguous). Description: "Returns every archived usage period of the box, oldest first, with the allocation metered for it, in every box state, including after the box is deleted. A period that is still running, or ended in the last minute or so, is not listed yet."
- **Response schema** (`BoxUsage` / `BoxUsagePeriod`, `openapi:4803-4842`): `{periods: [{start_at, end_at, cpu, memory_gib, disk_gib}]}`. `cpu` is vCPUs allocated (0 while stopped), `memory_gib` is GiB allocated rounded half-up to six decimals (0 while stopped), `disk_gib` is GiB allocated. Usage for a period is `allocation x (end_at - start_at)` counted to the millisecond. **No `cost` or `costUsd` field.**
- **Organization endpoint:** `GET /api/organizations/{organizationId}/usage/boxes` (live Swagger) returns `OrganizationUsageDto` with `items: [{boxId, cpuHours, memoryGibHours, diskGibHours}]`, paged, over a `from`/`to` window. Also resource-only, no USD.
- **Settlement latency:** "ended in the last minute or so" is not listed yet (`openapi:579-583`), so a final period should appear roughly 60 to 90 seconds after close. This fits Kubik's generic delayed `resettleSessionCost` schedule (~90/270/630 s after close, [adding-a-provider.md:150](/C:/Users/bayue/Documents/projects/kubik/docs/agents/adding-a-provider.md:150)) if `getUsageByRef` returns `null` until the final period is present. **Needs live probe** to confirm the exact delay and that archived periods survive deletion long enough for the 630 s retry.
- **Kubik mapping:** sum `period.cpu * hours` into `vcpuSeconds`, `period.memory_gib * hours` into `memGiBSeconds`, `period.disk_gib * hours` into disk GiB-seconds. Derive `costUsd = cpu_hours * 0.0504 + gib_hours * 0.0144 + disk_gib_hours * 0.00018`, return `{costUsd, exact: false, vcpuSeconds, memGiBSeconds, currency: "usd"}`. Return `null` while the box is still running or before the closing period is archived. Rationale for `exact: false`: the USD figure is computed from published list rates, not returned by the provider, and plan quotas/allowances and wallet-funded overages mean the settled invoice can differ (the console's Usage tab is "the authority on what you were actually charged", [Billing](https://docs.boxlite.ai/cloud/billing.md#read-the-usage-chart)).

---

## Q12. Fit verdict, recommended descriptor, blockers and live-probe checklist

**Verdict: Conditional Go.**

BoxLite Cloud is a genuinely public, directly callable hosted microVM REST API with the cleanest BYOK shape of recent candidates (one key, one header, no region), native OCI image support, exact fractional sizing, native tar file endpoints, dynamic HTTPS tunnels, and clean delete-stops-all-billing semantics. A pure `fetch()` adapter avoids the native N-API SDK entirely and fits Convex Node 24 actions without `node.externalPackages`. It is Conditional rather than Go because `renewTtl` has no native provider counterpart, cost must be derived rather than read from a provider USD meter, documented signed preview URLs were not deployed on the live control plane, and no capability has been measured with a real funded account.

### Recommended Kubik catalog descriptor

```ts
defineProvider({
  id: "boxlite",
  name: "BoxLite Cloud",
  kind: "real",
  capabilities: ["ports", "background"],
  imageKind: "oci", // only after the pinned-image probe prints PASS
  sizeTable: {
    default: { vcpu: 1, memoryGb: 2, hourlyUsd: probe, probedAt: probe },
    sizes: {
      small: { vcpu: 1, memoryGb: 2, hourlyUsd: probe, probedAt: probe },
      medium: { vcpu: 2, memoryGb: 4, hourlyUsd: probe, probedAt: probe },
      large: { vcpu: 4, memoryGb: 8, hourlyUsd: probe, probedAt: probe },
      xlarge: { vcpu: 8, memoryGb: 16, hourlyUsd: probe, probedAt: probe },
    },
  },
  pricing: {
    vcpuHourUsd: 0.0504,
    gbHourUsd: 0.0144,
    billingModel: "allocated",
  },
  baselineBootMs: probe,
  baselineExecMs: probe,
});
```

- `hourlyUsd` must come from `scripts/probe-sizes.ts` with `probedAt` set to the probe date; at list rates including disk it is $0.0810 for 1/2/10, $0.1620 for 2/4/20, $0.3258 for 4/8/50, and $0.6516 for 8/16/100. Note that `pricing` does not include disk, so `hourlyUsd` includes the disk component while `vcpuHourUsd`/`gbHourUsd` do not.
- **BYOK:** `ProviderCredentials` gets `boxliteApiKey?: string`; env `BOXLITE_API_KEY`; header `X-Kubik-Boxlite-Key`.
- **Adapter shape:** `packages/sdk/src/providers/boxlite.ts` with an injectable `fetch` client factory and base URL `https://api.boxlite.ai`; `convex/providers/boxlite.ts` needs no SDK import at all. `getUsageByRef` uses `GET /v1/{prefix}/boxes/{id}/usage` with derived cost and `exact: false`. `renewTtl` returns `{ providerRenewed: false, note }`.
- **`background`** is justified by detached jobs via the Boxd helper pattern; **`ports`** only after the live preview/tunnel probe; **`pause`** should not be declared.

### Blockers and gotchas

1. **No native `renewTtl` and no hard TTL:** `auto_stop`/`auto_delete` are create-time, idle/stop-based policies only. Kubik must enforce Session deadlines externally with `killByRef`, and a failed scheduler can leave a box billing disk until reconciliation.
2. **Derived, non-exact cost:** the usage API has no USD field. Return `exact: false` and expect plan quota/wallet effects to diverge from list-rate math.
3. **Native SDK cannot be bundled:** `@boxlite-ai/boxlite@0.18.0` is a 125.8 MB Linux x64 N-API addon that fails at import under Convex's esbuild options. Do not import it in Convex actions; use `fetch()`.
4. **Signed preview URL routes not deployed:** documented `/api/box/{id}/ports/{port}/signed-preview-url` and `/preview-url` returned 404 live. Use `POST /v1/{prefix}/boxes/{id}/network/tunnel` as the primary preview surface; treat `signed` with TTL as unsupported unless the live probe finds the endpoints.
5. **Tunnel requires public inbound:** inbound defaults to disabled since 0.10.5; `network.inbound.mode: "enabled"` must be passed at create. Tunnel token TTL is undocumented, so `expiresAt: null` unless signed URLs work.
6. **Default `auto_stop=900` on Cloud:** omitting `auto_stop` causes an unattended job to be stopped mid-run after 15 idle minutes. Always pass `auto_stop: 0`. Non-zero values below 60 are rejected.
7. **`auto_delete` constraints:** must exceed `auto_stop` when both non-zero, and only triggers after a successful stop. It cannot replace a hard deadline.
8. **Plan gating of sizes:** Pay as you go max 1/2/10; Starter max 2/4/20; Team max 16/32/100. On a Pay as you go account, `medium` and above fail at create with quota/ceiling errors and must be classified `infra` for failover.
9. **Failed image create leaves a box behind:** always pass a deterministic `kubik-` name and remove by name on create/image errors; `422 image_pull_failed` is `setup`, not failover.
10. **Image catalog limit:** 20 custom images per org (built-ins free), recorded on first boot (~12 s after create). A Custom Image Session workflow must respect this.
11. **Exec limits:** argv not shell, `sync: true` max 300 s and 10 MiB per stream, WebSocket attach is single-client with a 5-minute idle reap default. Detached jobs are polled via exec and require GNU tools in the image.
12. **Key redaction:** `blk_live_` needs an explicit rule in all seven redaction surfaces; `bl_` does not match it. The key is fleet-level `Full` permission, so BYOK isolation matters.
13. **Org routing prefix:** `GET /v1/me` may return a `Principal.path_prefix`; the adapter should discover it once per credential and prepend it to box-scoped URLs when non-empty. **Needs live probe** with a real key.

### Concrete live-probe checklist (after funding a wallet and setting `BOXLITE_API_KEY`; delete every box in `finally`, never print keys)

1. **Identity and prefix:** `GET /v1/me`; record `path_prefix` and scopes; `GET /v1/config`; record whether `file_transfer_max_bytes`, `max_cpus`, `exec_timeout_max_seconds` appear.
2. **Key shape:** record length and character set of the `blk_live_` key for the redaction rule; confirm a revoked key still returns 401.
3. **Sizes (`scripts/probe-sizes.ts boxlite`):** create `default`, `small`, `medium`, `large`, `xlarge` on a Team-eligible account with `cpus` 1/2/4/8, `memory_mib` 2048/4096/8192/16384, `disk_size_gb` 10/20/50/100, `auto_stop: 0`, `auto_delete: 0`; read `nproc` and `MemTotal`, measure boot and `sync: true` exec latency, record `probedAt`.
4. **Create errors:** try `cpus: 17` (expect 400 `invalid_argument`), a size over the current plan ceiling, an unfunded wallet (expect 403 `insufficient_balance`), and exceeding concurrency (expect 429 `resource_exhausted`); record exact `message` and `code`.
5. **Image probe (`scripts/probe-sizes.ts boxlite --image <pinned-ref>`):** boot a pinned Debian/Ubuntu OCI image, check `/etc/os-release`, `bash`, `setsid`, `tar`, `base64`, `stat`, `dd` and GNU `dd iflag`; also boot an invalid image by name and confirm cleanup of the leftover box and `422 image_pull_failed` shape.
6. **Exec semantics:** `bash -c` quoting, `exit 3` exit code, `sleep 30` with `timeout_seconds: 2` (expect 408 and process death), abort via `DELETE /executions/{id}`, `sync: true` with `max_output_bytes` below output size (check `stdout_truncated`), and a WebSocket attach collecting both `0x01`/`0x02` channels with reattach after disconnect.
7. **Detached job:** start a 90 s `setsid` job, poll via exec-based byte offsets, confirm it survives 15+ idle minutes with `auto_stop: 0`, and confirm `killDetached` ends it.
8. **Files:** round-trip a 25 MiB file and a 64 MiB `tar.gz` through `PUT|GET /v1/{prefix}/boxes/{id}/files`, measure time, and check the `413` threshold.
9. **Ports and preview:** start a server on `0.0.0.0:3000` bound to `network.inbound.mode: "enabled"`, call `POST .../network/tunnel?port=3000` with `isPublic: true` and fetch `uri`; repeat with `isPublic: false`, test `X-BoxLite-Access-Token` and `?boxlite-access-token=`; test whether `/api/box/{id}/ports/3000/signed-preview-url?expiresInSeconds=900` exists with a real key; record token format for redaction and any expiry.
10. **Lifecycle:** call `POST .../stop`, confirm compute stops and disk charge continues; call `DELETE ...?force=true`, confirm 204, then 404, and confirm charges stop; confirm `renewTtl` is genuinely absent by checking box resource routes.
11. **Usage settle:** create, run known CPU load for 60 s, delete, then poll `GET /v1/{prefix}/boxes/{id}/usage` every 15 s until the final period appears and stops changing; compare `cpu * hours` with expected allocation and check readability at 630 s after delete.
12. **Quota reconciliation:** list boxes by `kubik-` prefix before and after a create/delete cycle to confirm no leftover box or managed volume.
13. **Convex dev push:** add the provider as a pure `fetch()` adapter, run `npx convex dev --once`, then one create, `sync: true` exec, file upload/download, tunnel, usage read, and delete from a `"use node"` action.

## Live Probe Results (2026-12-27)

Authenticated direct `fetch()` probes ran on 2026-12-27 UTC against the [BoxLite Cloud REST API](https://docs.boxlite.ai/cloud/rest-api), using Node 26.14.0. Times are single observations, not benchmarks. All created boxes, including the failed image creation, were deleted in `finally` cleanup; the final box list returned HTTP 200 with zero `kubik-probe-*` boxes. No SDK was installed.

### Identity and configuration

`GET /v1/me` returned HTTP 200, a `service_account` principal, a nonempty UUID `path_prefix`, and scopes `box:read`, `box:write`, `box:exec`, `box:delete`, `image:read`, `image:write`, `volume:read`, `volume:write`, `volume:delete`, and `me:read`. It did not return plan or organization information. The configured key has prefix `blk_live_`, length 57, and an alphanumeric, underscore, and hyphen character set. `GET /v1/config` returned HTTP 200 with `sync_exec_enabled`, `inbound_update_enabled`, and `private_tunnels_enabled` true; it did not expose `file_transfer_max_bytes`, `max_cpus`, or `exec_timeout_max_seconds`. See [API keys](https://docs.boxlite.ai/cloud/api-keys) and [plans](https://docs.boxlite.ai/cloud/plans).

### Sizes, images, and errors

All requests used `auto_stop: 0` and `auto_delete: 0`. The small create using `node:22-bookworm-slim` returned 201 in 4,172 ms; an earlier equivalent create took 3,953 ms. A synchronous image and tools command returned in 282 ms, with `nproc` 1 and `MemTotal: 2040380 kB`.

| Request                         | HTTP | Code               | Exact message                                                                                                                                                                 |
| ------------------------------- | ---- | ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Medium, 2 CPU / 4 GiB / 20 GB   | 400  | `invalid_argument` | `Requested resources exceed per-box limits: disk 20GB exceeds the per-box limit of 10GB`                                                                                      |
| Large, 4 CPU / 8 GiB / 50 GB    | 400  | `invalid_argument` | `Requested resources exceed per-box limits: disk 50GB exceeds the per-box limit of 10GB`                                                                                      |
| Xlarge, 8 CPU / 16 GiB / 100 GB | 400  | `invalid_argument` | `Requested resources exceed per-box limits: cpu 8 exceeds the per-box limit of 4; memory 16GB exceeds the per-box limit of 8GB; disk 100GB exceeds the per-box limit of 10GB` |
| 17 CPU                          | 400  | `invalid_argument` | `cpus must not be greater than 16`                                                                                                                                            |

The observed account limits are 4 CPU, 8 GB memory, and 10 GB disk per box, not the previously assumed PAYG 1/2/10 ceiling. This does not identify the account plan, and does not prove the larger CPU and memory allocations independently succeed. See [box sizes](https://docs.boxlite.ai/cloud/box-sizes).

The OCI image booted Debian GNU/Linux 12 with Node v22.24.0. `bash`, `setsid`, `tar`, `base64`, `stat`, and `dd` were present; GNU coreutils `dd` 9.1 accepted `iflag=skip_bytes,count_bytes` and returned the expected byte. A later create resolved the tag to `docker.io/library/node@sha256:3f85f6ebae3420802287ac84c5d8f12390b5b594d1348c23940151ea59a2e3e6`. These results support an OCI image integration, although this is one image and digest. See [custom images](https://docs.boxlite.ai/cloud/use-your-image).

A nonexistent image returned HTTP 422, code `image_pull_failed`, and message `Box state transition failed: Failed to pull image 'docker.io/library/kubik-nonexistent-image-9999:v0': docker.io refused the pull (UNAUTHORIZED). The image is private or does not exist, and no registry login of the organization covers it.` The error included `boxId` and `recoverable: false`; listing by deterministic name found the leftover box, and force deletion returned 204. Reconciliation after failed creates is required.

### Execution and files

| Probe         | Observation                                                                                                                                                                                                                                                   |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Shell quoting | `bash -c` returned `hello quoted world`, exit 0, HTTP 200.                                                                                                                                                                                                    |
| Nonzero exit  | `exit 3` returned HTTP 200 with `exit_code: 3`.                                                                                                                                                                                                               |
| Timeout       | `sleep 30` with `timeout_seconds: 2` returned HTTP 408 in 2,262 to 2,270 ms, code `timeout`, message `execution timed out`. A separate PID check immediately afterward reported the guest process dead.                                                       |
| Async abort   | Async start returned 201 and an execution ID; DELETE returned 204 and subsequent GET returned 404 `not_found`. Guest process death after async abort was not independently checked.                                                                           |
| Output limit  | A 5,000-byte stdout with `max_output_bytes: 1024` returned 1,024 characters and `stdout_truncated: true`.                                                                                                                                                     |
| Tar files     | A 2 MiB random binary uploaded to `/workspace` with HTTP 204 in 1,610 ms and downloaded with HTTP 200 in 1,701 ms. SHA-256 matched byte for byte. Upload to `/tmp` returned HTTP 400 `unsupported`: that mount is inaccessible to the file-transfer endpoint. |

The file test uses the [native tar endpoint](https://docs.boxlite.ai/cloud/rest-api); it does not establish the maximum upload size or whether other container mounts are inaccessible.

### Tunnels, lifecycle, and usage

With inbound enabled and an HTTP server on `0.0.0.0:3000`, the [tunnel endpoint](https://docs.boxlite.ai/cloud/tunnels) returned HTTP 200 for both public and private tunnels. The public HTTPS URL returned 200. The private URL returned 200 with either `X-BoxLite-Access-Token` or the `boxlite-access-token` query parameter. The private token had prefix `blt_`, length 47, and an alphanumeric, underscore, and hyphen character set. No token or token-bearing URL is recorded here. Authenticated `GET /api/box/{id}/ports/3000/signed-preview-url?expiresInSeconds=900` returned HTTP 404, code `not_found`, with `Cannot GET` for that path. No tunnel expiration was established.

Force deletion returned HTTP 204; a second deletion returned HTTP 404 `not_found`. The [usage endpoint](https://docs.boxlite.ai/cloud/box-costs) returned HTTP 200 with exactly `{"periods":[]}` both immediately after deletion and approximately 30 seconds later. This establishes post-delete readability but not final settlement latency or populated period values.

For credential redaction, cover both observed prefixes, for example `\b(?:blk_live_|blt_)[A-Za-z0-9_-]+\b`, in every relevant log and error surface. Treat the observed lengths as samples rather than validation constraints. Also redact token-bearing URLs and authorization headers.

**Updated verdict: Conditional Go.** Live evidence supports pure HTTP, this OCI image, synchronous and asynchronous execution, 2 MiB tar transfer under `/workspace`, and public and private tunnels. Account disk limits block the requested medium and larger size configurations; failed image creates require name-based cleanup; signed preview URLs remain unavailable on this host; tunnel TTL and usage settlement remain unverified. External hard-TTL enforcement and derived, non-exact cost remain necessary. Long detached-job survival, WebSocket reattachment, larger file limits, usage settlement beyond 30 seconds, and a Convex action integration were not tested.

## Live Probe Results (2026-12-28)

Authenticated probes against `https://api.boxlite.ai` with a zero-dependency `fetch()` client (Bun 1.5.0, checked on Node 20.20.2), one box at a time, every box force-deleted in `finally`. The final list returned zero boxes. Times were measured from a developer machine (a trivial request costs about 270 ms round trip), so Convex actions may see different numbers. Scripts live outside the repo in `%TEMP%\boxlite-probe\`. Where this section disagrees with earlier sections, this section wins.

### 1. Sizes

`disk_size_gb: 10` on every box, pinned `node@sha256:3f85f6eb...` image.

| Kubik size | `cpus` / `memory_mib` | Create | Guest `nproc` | Guest `MemTotal` (kB) | `/tmp` tmpfs | USD/hr at list rates |
| ---------- | --------------------- | ------ | ------------- | --------------------- | ------------ | -------------------- |
| small      | 1 / 2048              | 201    | 1             | 2,040,380             | 997 MiB      | 0.0810               |
| medium     | 2 / 4096              | 201    | 2             | 4,035,200             | 1,971 MiB    | 0.1602               |
| large      | 4 / 8192              | 201    | 4             | 8,157,320             | 3,984 MiB    | 0.3186               |
| xlarge     | 8 / 16384             | 400    | none          | none                  | none         | unavailable          |

- The node image has no `free`. On the built-in `base` image at 2 / 4096, `free -m` showed total 3940, used 119, free 3882, swap 0.
- `cpus: 5`, `memory_mib: 8193`, `disk_size_gb: 11` and 8 / 16384 were each rejected: `400 invalid_argument`, `Requested resources exceed per-box limits: ...`. The limits are exactly 4 CPU, 8 GB and 10 GB.
- No API exposes a price. The box object has no price field. The USD column is `cpus x 0.0504 + GiB x 0.0144 + 10 x 0.00018` from the published rates.

### 2. Files

- **A 64 MiB `tar.gz` does not fit through one native upload.** Six of six attempts (67,122,265-byte file) returned `413` after the body was sent (18.9 to 20.7 s).
- **Upload limit:** the largest accepted request body (the whole tar) was 33,551,360 bytes and the smallest rejected was 33,553,920 bytes, just under 32 MiB (33,554,432). The 413 carried no JSON `code` that the client could parse. Kubik's 25 MiB file cap fits.
- **Workaround, verified:** four 16 MiB parts uploaded to `/workspace`, then `cat` in the guest. Six of six 64 MiB round trips matched SHA-256 (20.2 to 20.6 s, parts in sequence, including the concatenation).
- **Downloads are not capped there:** a 64 MiB file downloaded with matching SHA-256 six of six times; 128 MiB (40.7 s) and 512 MiB (170.9 s) returned 200 with the expected tar length.
- 25 MiB random file: seven of seven round-trips matched SHA-256 (timings in item 6).
- **Missing destination directory corrupts silently.** `PUT ?path=/workspace/no/such/dir` with one entry `a.txt` returned 204 and created a _file_ named `dir` (`docker cp` semantics). Upload only into an existing directory. A nested tar entry (`x/y/z.txt` into `/workspace`) creates its parents correctly.
- **The node image has no `/workspace`.** Create it after boot. The `base` image has it.
- **Writable paths:**

| Image (exec user) | Guest can write                                                                                                              | Files endpoint refuses (`400 unsupported`) |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| node (`root`)     | `/workspace` (after `mkdir`), `/tmp`, `/var/tmp`, `/root`, `/home`, `/opt`, `/srv`, `/etc`, `/usr/local`, `/dev/shm`, `/run` | `/tmp`, `/dev/shm`                         |
| `base` (uid 1000) | `/workspace`, `/tmp`, `/var/tmp`, `/home/boxlite`, `/dev/shm`                                                                | `/tmp`, `/dev/shm`                         |

On `base` the files endpoint also wrote to `/etc`, `/opt`, `/usr/local` and other paths the exec user cannot write, leaving them owned by uid 1000. It does not apply guest permissions. `/tmp` is a tmpfs counted against box memory; move bytes there through exec.

### 3. Detached job

Started with the repo's `buildFileBackedDetachedStartScript` (410 ms to return), box left without API calls for 16 minutes with `auto_stop: 0`.

- The box stayed `running`; `last_activity_at` did not move during the idle window.
- `buildFileBackedDetachedPollScript` read from byte offset 31 to 3,094: 97 sequential ticks in total, largest gap 10 s (the tick interval).
- `buildDetachedPidKillCommand` (process-group kill) ended the job, its `bash` child and its `sleep` child. The next poll reported exit 143. The Smol Machines failure does not reproduce.
- A grandchild that called `setsid` itself survived the group kill, as expected for a process-group kill.
- **`DELETE /executions/{id}` does not kill children.** On an async exec it returned 204, and the child `sleep` and `bash` processes were still alive 3 s later, reparented to PID 1. The adapter must wrap commands in a PID-file process group for timeout and abort.

### 4. Lifecycle

- `POST .../stop` returned 201 `stopping` (273 ms); `POST .../start` returned 201 `running` (319 ms). Disk contents survived, and a plain stop then start is a fresh boot (guest uptime 0.38 s).
- **Stopped boxes bill disk only.** Usage recorded the stopped interval as `cpu: 0, memory_gib: 0, disk_gib: 10`.
- **No TTL or renew route:** `PATCH` on the box, `POST` `/ttl`, `/renew`, `/renew-expiration`, `/timeout`, `/autostop` and `PUT /ttl` all returned `404 not_found`.
- **`auto_stop: 60`** stopped a box after about 61 s without API calls while a `setsid` job was running inside. `GET` polls every 15 s did not renew it. `auto_stop: 30` returned `400 invalid_argument` (0 or at least 60). It is an idle timer, so it cannot stand in for a TTL.
- With `auto_resume: false`, exec on a stopped box returned `409 invalid_state`.
- **File calls wake a stopped box.** `PUT /files` returned 204 and `GET /files` returned 200 on a stopped box. After start, guest uptime was 46.53 s (control without file calls: 0.38 s), so a VM had booted at the file call while the box still read `stopped`. Never call the files endpoint on a stopped box.

### 5. Usage settle and billing endpoints

2 / 4096 box, two busy loops for 60 s, then delete. Polled every 15 s for about 10 minutes.

- Empty at 1 s after delete, populated at the 31 s poll, unchanged through 612 s.
- Shape: `{"periods":[{"start_at","end_at","cpu":2,"memory_gib":4,"disk_gib":10}]}`. `end_at` was about 1 s after the delete call. Usage is allocation, not CPU load.
- A stop/start box produced three ordered periods (running, stopped, running).
- **No USD amount is reachable with an API key.** `/api/organizations/{org}`, `/concurrency` and `/usage/boxes` returned 401. `https://commerce.boxlite.ai/api/billing` (from `/api/config` `billingApiUrl`) returned 401 for `/organization/{org}/wallet` and `/portal-url`; the other guessed paths returned 404. The wallet route therefore exists but wants a console sign-in.
- **Derived cost** per period: `h = (end_at - start_at) / 3600000`; `costUsd = sum(h x (cpu x 0.0504 + memory_gib x 0.0144 + disk_gib x 0.00018))`, `exact: false`. Inputs are the periods and the published rates.
- `getUsageByRef` should return `null` until the last `end_at` is at or after the close request (allow for clock skew).

### 6. Timing samples (ms)

| Operation                          | n   | Median | Slowest | All samples                               |
| ---------------------------------- | --- | ------ | ------- | ----------------------------------------- |
| Create HTTP response               | 7   | 559    | 6,750   | 1360, 6750, 559, 552, 562, 536, 550       |
| Create to ready (first exec done)  | 7   | 876    | 7,033   | 2854, 7033, 856, 876, 846, 845, 880       |
| Delete (`force=true`)              | 7   | 282    | 298     | 292, 298, 274, 283, 279, 282, 274         |
| Sync exec (`true`)                 | 7   | 276    | 987     | 987, 285, 276, 272, 277, 273, 274         |
| Async exec start                   | 7   | 272    | 275     | 274, 272, 275, 271, 270, 270, 275         |
| Exec status poll                   | 7   | 281    | 298     | 281, 298, 272, 277, 279, 297, 285         |
| Upload 1 MiB                       | 7   | 596    | 1,309   | 1309, 1297, 610, 587, 581, 596, 572       |
| Download 1 MiB                     | 7   | 609    | 1,324   | 1324, 1299, 640, 594, 500, 585, 609       |
| Upload 25 MiB                      | 7   | 7,963  | 8,706   | 8706, 8140, 7771, 8136, 7680, 7871, 7963  |
| Download 25 MiB                    | 7   | 8,393  | 13,657  | 8223, 13657, 9942, 9963, 8127, 7706, 8393 |
| Upload 64 MiB (4 parts plus `cat`) | 6   | 20,458 | 20,614  | 20533, 20478, 20614, 20437, 20187, 20374  |
| Download 64 MiB                    | 6   | 21,187 | 22,325  | 22325, 21436, 20059, 21506, 20057, 20938  |
| Tunnel create, public              | 7   | 282    | 320     | 283, 320, 286, 282, 273, 274, 273         |
| Tunnel create, private             | 7   | 275    | 308     | 293, 308, 283, 271, 272, 272, 275         |

All boxes in the create samples were 1 / 2 / 10 on an already cached image. A cold pull of a new image was not sampled six times, so it has no deadline basis yet.

### 7. Error classes

| Case                     | HTTP / `code`              | Observed                                                                         | Kubik class                                                                                                       |
| ------------------------ | -------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Over per-box limit       | 400 `invalid_argument`     | yes                                                                              | `infra` (size not offered). `reclassifySizeRejection` matches the CPU and memory wording, not a disk-only message |
| Bad key                  | 401 `unauthenticated`      | yes                                                                              | `setup`                                                                                                           |
| Missing image            | 422 `image_pull_failed`    | yes, 486 ms, body has `boxId`, `recoverable`; box left behind (status `unknown`) | `setup`, then delete by name                                                                                      |
| Upload too large         | 413                        | yes                                                                              | `setup`; guard client-side                                                                                        |
| Operation on stopped box | 409 `invalid_state`        | yes                                                                              | `infra`                                                                                                           |
| Concurrency exhaustion   | 429 `resource_exhausted`   | **not reproduced** (would need many simultaneous boxes)                          | `infra`                                                                                                           |
| Insufficient balance     | 403 `insufficient_balance` | **not reproduced** (spec only)                                                   | `infra`, set explicitly: the helper never reclassifies 403                                                        |
| Capacity                 | 408, 503                   | not reproduced                                                                   | `infra`; on 408 query `boxId` before retrying                                                                     |

This corrects Q5, which treated a 400 size rejection as a caller bug.

### 8. Redaction

- API key: prefix `blk_live_`, length 57, characters `A-Za-z0-9_-`.
- Private tunnel token: prefix `blt_`, length 47, same characters. A repeat call returns a 36-character masked value containing `*`. Public tunnels return `token: null`.
- `X-BoxLite-Access-Token` returned 200. No header returned 401, and so did `Authorization: Bearer <token>` and `X-BoxLite-Preview-Token`, contrary to the network policy docs.
- Redact `blk_live_` and `blt_` values, the `x-boxlite-access-token` header and the `boxlite-access-token` / `BOXLITE_BOX_AUTH_KEY` query parameters.
- Tunnel host shape: `{port}-{encoded box id}.proxy.boxlite.ai`.
- The key has broad permissions (`GET /api/api-keys/current`), including member and secret writes, so treat it as an organization credential.

### 9. Bundling

The client imports only `node:crypto` (for test hashes), uses global `fetch`, and carries its own small tar writer and reader. It listed boxes, read `/v1/config` and round-tripped a tar entry on Node 20.20.2. No dependency and no native module. A Convex `"use node"` push was not tested.

### Updated verdict: Conditional Go

The adapter can be built as pure `fetch()`. The conditions are design requirements, not missing capabilities: chunk uploads above the 32 MiB body limit, enforce deadlines in Kubik, derive cost, and offer no `xlarge`.

```ts
defineProvider({
  id: "boxlite",
  name: "BoxLite Cloud",
  kind: "real",
  capabilities: ["ports", "background"],
  imageKind: "oci",
  sizeTable: {
    default: { vcpu: 1, memoryGb: 2, hourlyUsd: 0.081, probedAt: "2026-12-28" },
    sizes: {
      small: { vcpu: 1, memoryGb: 2, hourlyUsd: 0.081, probedAt: "2026-12-28" },
      medium: {
        vcpu: 2,
        memoryGb: 4,
        hourlyUsd: 0.1602,
        probedAt: "2026-12-28",
      },
      large: {
        vcpu: 4,
        memoryGb: 8,
        hourlyUsd: 0.3186,
        probedAt: "2026-12-28",
      },
    },
  },
  pricing: {
    vcpuHourUsd: 0.0504,
    gbHourUsd: 0.0144,
    billingModel: "allocated",
  },
  baselineBootMs: 876,
  baselineExecMs: 276,
});
```

Create with `disk_size_gb: 10`, `auto_stop: 0`, `auto_delete: 0`, `auto_resume: false`, a deterministic name, and inbound enabled for `ports`. `ports` means public and token-private tunnels with `expiresAt: null`; signed expiring URLs are not available. No `pause`. `renewTtl` returns `providerRenewed: false`. `imageKind: "oci"` rests on the 2026-12-27 tool check of one image; rerun `scripts/probe-sizes.ts boxlite --image` through the real adapter before shipping it.

### Remaining blockers and gaps

1. No server-side hard TTL. With `auto_stop: 0`, a box Kubik fails to delete bills compute and disk until reconciled. A sweep by name prefix is required.
2. Cost is derived from list rates (`exact: false`).
3. 64 MiB archive upload needs chunking plus guest reassembly, including for `/tmp` destinations (exec only).
4. Size table and image support still need to be re-run through `scripts/probe-sizes.ts` once the adapter exists.
5. Not reproduced: 429, 403, 503, 408 on create. Concurrency and plan limits cannot be read with an API key.
6. Not tested: Convex action integration, live stdout streaming over WebSocket, cold image pull timing samples.

Probe spend was about USD 0.07, estimated from box run time at list rates (no provider figure is available).
