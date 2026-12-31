<div align="center">
  <img src="public/kubik.svg" width="64" height="64" alt="Kubik logo" />

# Kubik

_One command. Any sandbox. Real-time sandbox router, race playground, 1h+ stateful sessions, and Mission Control on Convex._

[![CI](https://img.shields.io/github/actions/workflow/status/mbayue/kubik/ci.yml?branch=main&style=flat-square&label=CI)](https://github.com/mbayue/kubik/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/%40kubik-dev%2Fsdk?style=flat-square&label=%40kubik-dev%2Fsdk&color=193FDE)](https://www.npmjs.com/package/@kubik-dev/sdk)
[![Convex](https://img.shields.io/badge/Convex-1.51-ff5f00?style=flat-square)](https://www.convex.dev/)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6?style=flat-square&logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![Bun](https://img.shields.io/badge/Bun-workspaces-14151a?style=flat-square&logo=bun&logoColor=white)](https://bun.sh/)
[![License](https://img.shields.io/badge/License-Apache_2.0-blue?style=flat-square)](LICENSE.txt)

[Live App](https://kubik.my.id) · [Overview](#overview) · [Architecture](#architecture) · [Providers](#providers) · [Quick Start](#quick-start) · [HTTP API & SDK](#http-api--kubik-devsdk) · [Configuration](#configuration) · [Deployment](#deployment)
</div>

<br />

Kubik is a multi-provider sandbox router and operational console built on [Convex](https://www.convex.dev/). It routes ephemeral commands (`Runs`), parallel multi-provider `Races`, and 1h+ stateful workspaces (`Sessions`) across [Daytona](https://daytona.io/), [Blaxel](https://blaxel.ai/), [InstaBox](https://instabox.sh/), [Boxd](https://boxd.sh/), [Luxor](https://luxor.ai/), [Modal](https://modal.com/), [Vercel Sandbox](https://vercel.com/docs/sandbox), [Fly.io Sprites](https://fly.io/sprites), [Archil](https://archil.com/), [boat.dev](https://boat.dev/), and Smol Machines, with redacted error telemetry via [Sentry](https://sentry.io/).

> [!NOTE]
> Kubik opens in zero-login workspace isolation: each browser workspace holds a SHA-256-hashed `kubik_owner_secret` so private runs, BYOK credentials, fault toggles, Routing Policies, and API keys stay isolated while public UI demos remain inspectable read-only. Shared deployment keys are protected by `@convex-dev/rate-limiter` (per-visitor Run limits plus global ceilings), `5s` to `60s` timeout clamping, and separate daily USD circuit breakers (`$2.00/day` for Runs, `$5.00/day` for Sessions, and a `$2.00/day` sub-cap with up to 3 active UI demo sessions that never take the slot reserved for operator Sessions).

## Overview

### Five-route web console

| Route      | View              | Purpose                                                                                                                          |
| ---------- | ----------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `/`        | Landing Workbench | Hero command prompt, live reactive Route Preview, collapsible stream output with Run Explanation, and a live dotted harbor scene |
| `/console` | Mission Control   | Provider fleet grid, `$0` pre-call fault toggles, Routing Policy bar, live Runs/Sessions inspector, and Run Explanations         |
| `/race`    | Race Playground   | Parallel 2-to-4 provider command races with boot-vs-command timing bars and 1-click policy promotion                             |
| `/routing` | Routing & SDK     | Live candidate ranking readout, `kbk_` API key manager, operator CLI snippet, and `@kubik-dev/sdk` quickstarts                   |
| `/docs/*`  | Developer Docs    | Searchable 8-guide reference covering Quickstart, Routing, Providers & BYOK, Sessions, `/v1/*` API, SDK, MCP, and Security       |

### Core platform guarantees

- **Deterministic routing & stall hedging (`convex/routing/engine.ts`):** Supports `fastest` (lowest rolling median boot + command time), `cheapest` (lowest hourly rate with a 10% `PRICE_TIE_RATIO` latency tie-breaker), and `failover_chain` (boots candidate 1 with a bounded `quickFallbackMs >= 1500ms` abort timer). Late-settling fallback creates are torn down cleanly before returning.
- **3-class error classification & Cooldown isolation:** Normalizes adapter errors into `command`, `setup`, and `infra`. Only `infra` errors fail over during boot (`setup` errors fail immediately with `422 provider_setup_error`); two consecutive shared-key `infra` failures trigger a 60s Cooldown quarantined from BYOK and fault-injected attempts. Manual Cooldown clearing (`internalResetProviderCooldown`) is operator-only.
- **Zero-leak Sandbox Leases (`convex/leases.ts`):** Every Attempt and Session owns an explicit Sandbox Lease with `expectedExpiresAt`-guarded TTL reaping, `@convex-dev/action-retrier` teardown retries, atomic `leaseCounters`, and a 24h `HARD_SESSION_MAX_TTL_SECONDS` ceiling on Session renewals.
- **1h+ stateful Sessions & `<= 25 MiB` relay (`convex/sessionRunner.ts`, `convex/relayStorage.ts`):** Combines `<= 300s` foreground exec with detached 1h+ Session Commands polled adaptively (`2s` while output flows, stepping back to `5s` and `10s` while idle), UTF-8 multi-byte chunk buffering (`convex/providers/utf8.ts`), hardened `.tar.gz` extraction (`convex/providers/archive.ts`), explicit-MIME `storeRelayBlob` File Storage transfers, and a 10-minute `stagedRelayBlobs` cleanup cron (`convex/crons.ts`).

## Architecture

```mermaid
flowchart LR
  UI["Web Console (React 19 + Vite)"] -->|"Realtime queries & mutations"| CX["Convex Control Plane"]
  SDK["@kubik-dev/sdk & HTTP Clients"] -->|"HTTPS Bearer kbk_ (/v1/*)"| CX
  BYOK["Stateless BYOK (sessionStorage / X-Kubik-*)"] -.->|"In-memory Node action args"| CX
  CX -->|"Node actions"| AD["SandboxProviderAdapter Seam"]
  AD --> DY["Daytona (@daytonaio/sdk)"]
  AD --> BL["Blaxel (Blaxel REST API, plain fetch)"]
  AD --> IB["InstaBox (@insforge/instabox-sdk)"]
  AD --> BX["Boxd (@boxd-sh/sdk)"]
  AD --> LX["Luxor (@luxorai/sandbox)"]
  AD --> MD["Modal (modal)"]
  AD --> VC["Vercel Sandbox (@vercel/sandbox)"]
  AD --> FS["Fly.io Sprites (Sprites REST API, plain fetch)"]
  AD --> AR["Archil (disk SDK, convex.json externalPackages)"]
  AD -.->|"Self-hosted opt-in"| DK["Docker Engine (local containers)"]
  UI -.->|"Redacted error events"| SN["Sentry (optional)"]
  CX -.->|"Scrubbed Envelopes"| SN
```

### Repository layout

- [`src/`](src/): React 19 UI, lazy workspace routes (`/console`, `/race`, `/routing`, `/docs/*`), CSS design system, and static/parity guardrail tests.
- [`convex/`](convex/): Schema, workspace ownership helpers (`ownership.ts`), routing engine, rate limits & budget ledgers (`guardrails.ts`), HTTP router (`http.ts`), Run/Session runners, cron reaper/sweeper, `storeRelayBlob`, and Provider adapters.
- [`packages/sdk/`](packages/sdk/): Unified `@kubik-dev/sdk` TypeScript client (both direct in-process Standalone mode and zero-dependency `@kubik-dev/sdk/remote` Convex HTTP mode) with `kubik.run()`, `kubik.race()`, and `kubik.sessions` (`SessionHandle` supporting `await using` via `Symbol.asyncDispose`).
- [`packages/mcp/`](packages/mcp/): `@kubik-dev/mcp` (`kubik-mcp-server`) MCP TypeScript SDK v2 server (`stdio` and Streamable HTTP) layered on `@kubik-dev/sdk` for **Hosted Kubik**, **Self-Hosted** (`KUBIK_BASE_URL`), and **Standalone** workflows.
- [`packages/cli/`](packages/cli/): `@kubik-dev/cli` (`kubik`) zero-framework machine-first CLI (`node:util` `parseArgs`, `@kubik-dev/sdk` as its only runtime dependency) exposing **Providers**, **Plans**, **Runs**, **Races**, and **Sessions** with JSONL streaming, closed error codes, and Remote/Standalone env parity.
- [`workers/api-proxy/`](workers/api-proxy/): Stateless Cloudflare Worker reverse proxy (`kubik-api-proxy`) serving `https://api.kubik.my.id` for `/v1/*` and `/health` in front of Convex HTTP Actions.
- [`workers/mcp/`](workers/mcp/): Hosted Streamable HTTP Cloudflare Worker (`kubik-mcp`) serving [`@kubik-dev/mcp`](packages/mcp/) at `https://mcp.kubik.my.id` (`/` and `/health`) over `@kubik-dev/sdk/remote`.
- [`scripts/`](scripts/): Build lazy-split verifier (`verify-build.ts`) and env-gated live cloud smoke checks (`smoke-*.ts`).

## Providers

Hosted Kubik uses the cloud Providers below. Standalone clients and self-hosted Convex deployments can also enable Docker through the same `SandboxProviderAdapter` interface.

| Provider ID    | SDK or API                       | Sandbox Sizes       | Default rate & billing model | Capabilities                          | Adapter                                               |
| -------------- | -------------------------------- | ------------------- | ---------------------------- | ------------------------------------- | ----------------------------------------------------- |
| `daytona`      | `@daytonaio/sdk`                 | `small` to `large`  | `$0.0666/hr` (allocated)     | `ports`, `pause`, `background`        | [`daytona.ts`](convex/providers/daytona.ts)           |
| `blaxel`       | Blaxel REST API (`fetch`)        | `small` to `medium` | `$0.0830/hr` (allocated)     | `ports`, `background`                 | [`blaxel.ts`](convex/providers/blaxel.ts)             |
| `instabox`     | `@insforge/instabox-sdk`         | `small` to `large`  | `$0.0340/hr` (allocated)     | `ports`, `pause`, `background`, `gpu` | [`instabox.ts`](convex/providers/instabox.ts)         |
| `boxd`         | `@boxd-sh/sdk`                   | `small` to `xlarge` | `$0.2060/hr` (active-cpu)    | `ports`, `pause`, `background`        | [`boxd.ts`](convex/providers/boxd.ts)                 |
| `luxor`        | `@luxorai/sandbox`               | `small` to `xlarge` | `$0.0666/hr` (allocated)     | `ports`, `pause`, `background`        | [`luxor.ts`](convex/providers/luxor.ts)               |
| `modal`        | `modal`                          | `small` to `xlarge` | `$0.1659/hr` (allocated)     | `ports`, `background`, `gpu`          | [`modal.ts`](convex/providers/modal.ts)               |
| `vercel`       | `@vercel/sandbox`                | `small` to `large`  | `$0.1704/hr` (active-cpu)    | `ports`, `background`                 | [`vercel.ts`](convex/providers/vercel.ts)             |
| `sprites`      | Sprites 2 REST API (`fetch`)     | `small` to `xlarge` | `$0.08225/hr` (active-cpu)   | `ports`, `background`                 | [`sprites.ts`](convex/providers/sprites.ts)           |
| `boat`         | boat.dev REST API (`fetch`)      | `small` to `large`  | `$0.018/hr` (allocated)      | `background`                          | [`boat.ts`](convex/providers/boat.ts)                 |
| `smolmachines` | Smol Machines REST API (`fetch`) | `small` to `xlarge` | `$0.07/hr` (active-cpu)      | `ports`, `pause`, `background`        | [`smolmachines.ts`](convex/providers/smolmachines.ts) |
| `archil`       | `disk` (Archil SDK)              | `small` to `xlarge` | `$0.095/hr` (allocated)      | `ports`, `pause`, `background`        | [`archil.ts`](convex/providers/archil.ts)             |
| `docker`       | Docker Engine API                | `small` to `xlarge` | `$0/hr` (allocated)          | `background`                          | [`docker.ts`](convex/providers/docker.ts)             |

Every Run, Race and Session can ask for a Sandbox Size: `small` (1 vCPU / 2 GB), `medium` (2 / 4), `large` (4 / 8) or `xlarge` (8 / 16). A size is a minimum. Kubik routes only to Providers that can meet it, returns the `size` and `resources` actually given, and lists each Provider's size table and prices on `GET /v1/providers`. Without a size, each Provider uses its default entry. On kubik.my.id, shared keys can request up to `large`; `xlarge` needs BYOK keys.

A Luxor workspace that has never purchased credits can only reach common developer services, so commands that download from other hosts fail there.

Fly.io Sprites is reached over its REST API with plain `fetch`, so Standalone mode needs no extra package for it. Every Sprite is created with an ephemeral disk and deleted on teardown.

Smol Machines supports Runs and Sessions on the shared deployment key or your own key, including detached Session Commands, and Custom Image Sessions boot any public OCI image you pin. Preview URLs are signed and expiring; explicit `public` access is not supported. Standalone clients use `SMOL_CLOUD_TOKEN`, and strict BYOK requests never fall back to the shared key.

boat.dev uses REST and supports shared Runs, Sessions and Races when `BOAT_API_KEY` is set on Convex. Callers can supply their own key for Runs and Sessions, and Standalone clients also read `BOAT_API_KEY`. Kubik maps `small` and `medium` to boat's 2 vCPU / 4 GB machine. The default and `large` use 4 vCPU / 8 GB. Preview URLs and Custom Images are unavailable.

Archil runs Firecracker microVMs through its SDK, the npm package `disk` (a generic name that Archil owns), which Standalone mode loads as an optional peer on Node 22.19+. A key is bound to the region it was created in, so `ARCHIL_API_KEY` and `ARCHIL_REGION` are always set together. Every sandbox is created with `on_timeout: "delete"` and `idle_ttl_seconds: 0` and is deleted on teardown, and no extra disk is ever mounted. Archil is the first Kubik Provider listed in [`convex.json`](convex.json): Convex's bundler drops the named exports of the SDK's dynamic `undici` import when it splits chunks, and Convex only externalizes packages named in the root `package.json`, so `disk` is the package that `node.externalPackages` lists.

### Local Docker

Run trusted code on a running Docker Engine with no cloud keys or extra Provider SDK. **Each sandbox is a container sharing the Docker host kernel. It has no separate VM boundary.** Hosted kubik.my.id leaves Docker disabled.

```ts
import { createKubikClient } from "@kubik-dev/sdk";

const kubik = createKubikClient({ docker: true });
const result = await kubik.run({ provider: "docker", command: "echo hello" });
console.log(result.run.status, result.run.costUsd);
```

For Standalone SDK, CLI or MCP, set `KUBIK_DOCKER_ENABLED=1` in the process environment to opt in. For self-hosted Convex, set it on the deployment, give Node actions access to the daemon and run `bun run seed`. Only the operator can set the endpoint. Docker has no BYOK header.

Docker supports OCI Custom Images and detached Session Commands. It publishes no ports or Preview URLs. Kubik records `$0` at every size outside cloud budgets. Pin `docker` to keep execution local, since unpinned requests can fail over to a paid cloud Provider. See [ADR 0013](docs/adr/0013-local-docker-provider-and-host-isolation.md).

### Zero-persistence BYOK & `$0` fault injection

- **Browser BYOK drawer (`src/components/ByokDrawer.tsx`):** Stores optional user credentials solely in `sessionStorage` and passes `byokOnly: true` into Convex Node actions without writing secrets to tables, logs, or scheduled arguments.
- **Pre-call chaos testing (`providerFaults`):** Workspace-scoped `forceBootError` and `forceSlowBoot` (`3500ms`) toggles fire before any billable remote SDK call so failover and Cooldown behavior can be tested at `$0` cost.

## Quick Start

### Prerequisites

- [Bun](https://bun.sh/) (`>= 1.2`)
- Node.js `>= 20` (for Convex CLI codegen/dev compatibility)

### Local development

```bash
bun install
cp .env.example .env.local
```

Start Convex dev and the Vite server, then seed the Provider catalog in another terminal:

```bash
bun run dev
bun run seed
```

To test against real cloud Providers locally, copy `.env.convex.example` to `.env.convex`, add your keys, and sync them to your active Convex deployment:

```bash
cp .env.convex.example .env.convex
bun run env:sync
```

### Verification & smoke tests

```bash
bun run codegen
# Runs prettier --check -> sdk:build -> mcp:build -> typecheck -> typecheck:convex -> eslint --max-warnings 0 -> Vitest suite -> vite build -> verify-build
bun run check
```

With Docker Engine running, `KUBIK_DOCKER_ENABLED=1 bun run smoke:docker` creates a local container, checks stdout and stderr, then removes it.

Run live cloud verification across configured Providers (env-gated; tests skip cleanly when credentials are unset):

```bash
bun --env-file=.env.convex run scripts/smoke-daytona.ts
bun --env-file=.env.convex run scripts/smoke-blaxel.ts
bun --env-file=.env.convex run scripts/smoke-instabox.ts
bun --env-file=.env.convex run scripts/smoke-boxd.ts
bun --env-file=.env.convex run scripts/smoke-luxor.ts
bun --env-file=.env.convex run scripts/smoke-modal.ts
# Vercel Sandbox requires Node 22.19+ (does not run under Bun's undici shim)
node --env-file=.env.convex --import ./scripts/node-ts-resolve.mjs scripts/smoke-vercel.ts
# Fly.io Sprites uses plain fetch, so its smoke script also runs under Bun
node --env-file=.env.convex --import ./scripts/node-ts-resolve.mjs scripts/smoke-sprites.ts
# Archil requires Node 22.19+ (its SDK, the npm package disk)
node --env-file=.env.convex --import ./scripts/node-ts-resolve.mjs scripts/smoke-archil.ts
bun run smoke:boat
bun --env-file=.env.convex run scripts/smoke-sessions.ts
```

## HTTP API & `@kubik-dev/sdk`

All 23 `/v1/*` routes on `https://api.kubik.my.id` (backed by the stateless `kubik-api-proxy` Cloudflare Worker in front of your Convex HTTP Actions origin) authenticate via SHA-256-hashed `Authorization: Bearer kbk_...` keys and enforce `doc.apiKeyId === auth.apiKeyId` (`403 forbidden` on cross-key reads/writes), with `/health` returning service status metadata. `@kubik-dev/sdk` works either **Standalone** (`@kubik-dev/sdk/standalone`, or omit `baseUrl`/`apiKey` to route directly against installed Provider SDKs) or **Remote** (`baseUrl` + `apiKey`, with tree-shakable `@kubik-dev/sdk/remote`), requiring `https:` outside loopback hosts (`localhost`, `127.0.0.1`, `::1`) and sending `redirect: "error"` on every request.

- **Runs, Races & Routing (8 routes):** `GET /v1/providers`, `POST /v1/route-preview`, `POST /v1/plan` (answers whether a Run, Race or Session can be placed, with a per-Provider `walk`, without creating anything; always `200` unless the input is malformed), `POST /v1/runs` (`runs` scope; polls up to 45s on `wait: true` and returns HTTP `202` with `{ runId, status }` if still running), `GET /v1/runs/:id`, `POST /v1/runs/:id/kill`, `POST /v1/races` (`runs` scope), `GET /v1/races/:id`. Runs, Races, Sessions and Route Preview accept an optional `size`, and responses include `size` and `resources`. Runs, Races, Sessions and Plan also accept `require`, an array of capabilities (`ports`, `pause`, `background`, `gpu`, `fault-injection`, `custom-image`) every routed Provider must offer; if none qualify the request returns `422 capabilities_unsupported`. In the SDK, `kubik.plan()` returns the typed Plan.
- **Agent-readable docs:** `https://kubik.my.id/llms.txt` (index), `/llms-full.txt` (all guides), `/docs/<slug>.md` (one guide as Markdown) and `/openapi.json` (OpenAPI 3.1 for every `/v1/*` route). Regenerate them with `bun run docs:generate` after editing `src/lib/docs/`.
- **Stateful 1h+ Sessions (15 routes):** `POST /v1/sessions`, `GET /v1/sessions` (`?limit=N`, default `25`, max `100`), `GET /v1/sessions/:id`, `POST /v1/sessions/:id/preview`, `POST /v1/sessions/:id/renew`, `POST /v1/sessions/:id/close`, `POST /v1/sessions/:id/kill`, `POST /v1/sessions/:id/exec`, `POST /v1/sessions/:id/commands` (max 4 concurrent active commands per Session), `GET /v1/sessions/:id/commands/:commandId`, `POST /v1/sessions/:id/commands/:commandId/kill`, `PUT|GET /v1/sessions/:id/files?path=...`, `PUT|GET /v1/sessions/:id/archive?dir=...`.
- **Session env & secrets (zero-persistence):** `POST /v1/sessions`, `POST /v1/sessions/:id/exec` and `POST /v1/sessions/:id/commands` accept optional `env` and `secrets` maps. Convex persists only `envNames`/`secretNames` (sorted arrays) plus an internal `envHash` for idempotency replay comparison; no table, scheduled-function argument, log, HTTP response, or Sentry event ever stores a raw value (see [ADR 0012](docs/adr/0012-session-env-and-secrets-zero-persistence.md)). Names must match `/^[A-Za-z_][A-Za-z0-9_]*$/`, reserved names (`LD_PRELOAD`, `BASH_ENV`, `ENV`, `IFS`, `DYLD_*`, `KUBIK_*` and others) are rejected, and the combined payload is capped at 64 variables and 64 KiB (65,536 UTF-8 bytes). The CLI injects them via repeatable `--env KEY=VAL` (non-secret) and `--secret-env KEY` (reads the value from the process environment, so secrets never appear in argv or shell history).
- **Preview URLs:** Expose a listening port on a ready Session using Mission Control as the owner, `session.getPreviewUrl(port)` in the SDK, or `kubik_get_session_preview` in MCP. Auto prefers signed links and uses public links on Boxd, Luxor, Vercel Sandbox, Fly.io Sprites and Archil. Explicit signed access on those Providers returns `422 preview_unsupported`. Explicit public access on Daytona makes the entire sandbox public, and on Modal it returns `422 preview_unsupported` because Modal serves signed connect tokens only (no native expiry). See the [Sessions guide](https://kubik.my.id/docs/sessions#preview-urls).
- **API key scopes:** Self-serve keys created in `/routing` carry `["runs", "sessions:demo"]` and require stateless `X-Kubik-*` BYOK headers to create real Sessions. HTTP retries read only the `Idempotency-Key` request header (`@kubik-dev/sdk` sets it from `idempotencyKey`). Mint an operator CLI key with shared Session access via:

```bash
npx convex run apiKeys:internalCreateApiKey '{"name":"ops-cli","scopes":["runs","sessions"]}'
```

- **Remote BYOK scope:** In Remote mode, BYOK covers Runs, Sessions and their Plans; Races use the deployment's shared keys and limits. A BYOK Run uses only the Providers your keys unlock and needs `wait: true`, because Kubik never stores BYOK credentials ([Security & self-hosting](https://kubik.my.id/docs/security)).

> [!TIP]
> Write multi-provider session files and scripts under `/tmp/...` (for example `/tmp/hello.txt`), because Providers such as InstaBox run sandboxes as non-root `uid=1000(user)` without a writable `/workspace` directory.

```bash
npm install @kubik-dev/sdk
```

```ts
import { createKubikClient } from "@kubik-dev/sdk";

const kubik = createKubikClient({
  baseUrl: process.env.KUBIK_BASE_URL ?? "https://api.kubik.my.id",
  apiKey: process.env.KUBIK_API_KEY!,
});

// Ephemeral routed Run
const run = await kubik.run({
  command: "python3 -c 'print(sum(range(1000)))'",
  runtime: "python",
  idempotencyKey: "readme-run-001",
  onStdout: (chunk) => process.stdout.write(chunk),
});
console.log(run.run.status, run.run.costUsd);

// Stateful 1h+ Session (automatically closed on scope exit via Symbol.asyncDispose)
// Omit byok when using an operator sessions-scoped key
await using session = await kubik.sessions.create({
  provider: "instabox",
  ttlSeconds: 3600,
  byok: { instaboxApiKey: process.env.INSTABOX_API_KEY! },
});
await session.files.write("/tmp/hello.txt", "kubik\n");
const cmd = await session.startCommand("cat /tmp/hello.txt");
const done = await cmd.wait({
  onStdout: (chunk) => process.stdout.write(chunk),
});
console.log(done.command.status, done.command.exitCode);
```

### MCP Server (`@kubik-dev/mcp`)

Connect remotely to hosted **`https://mcp.kubik.my.id`** (`Authorization: Bearer kbk_...`) or run locally via `stdio` / self-hosted Streamable HTTP (`TRANSPORT=http`) to expose all **Providers**, **Route Preview**, **Runs**, **Races**, **Sessions**, detached **Session Commands**, and inline `/tmp/...` file operations. Create tools and Route Preview accept an optional `size`, create tools and `kubik_plan` accept `require`, and `kubik_list_providers` shows each Provider's sizes and prices:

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

```bash
# Hosted Kubik stdio (default https://api.kubik.my.id) or Self-Hosted (add KUBIK_BASE_URL=...)
KUBIK_API_KEY=kbk_... npx -y @kubik-dev/mcp

# Standalone (direct Provider SDKs alongside @kubik-dev/mcp, no Kubik control plane)
DAYTONA_API_KEY=dtn_... INSTABOX_API_KEY=ibk_... npx -y -p @kubik-dev/mcp -p @daytonaio/sdk -p @insforge/instabox-sdk kubik-mcp-server
```

See [`packages/mcp/README.md`](packages/mcp/README.md) for client configs, multi-tenant HTTP auth, 20 tool specs, Resources, Prompts, and security boundaries.

### Kubik CLI (`@kubik-dev/cli`)

Drive the same **Providers**, **Plans**, **Runs**, **Races**, and **Sessions** from any shell or coding agent with the machine-first `kubik` binary: one JSON object on stdout (JSONL for streaming Runs), one closed error-envelope JSON line on stderr, and meaningful exit codes. Remote and Standalone env vars match `@kubik-dev/mcp` (`KUBIK_API_KEY`, `KUBIK_BASE_URL`, `KUBIK_MODE`, `KUBIK_BYOK_*`, Provider keys), secrets never come from argv, and every error path redacts tokens:

```bash
# Hosted Kubik (or Self-Hosted via KUBIK_BASE_URL); npm i -g @kubik-dev/cli also works
KUBIK_API_KEY=kbk_... npx -y @kubik-dev/cli status --check --json

# Ephemeral Run with JSONL streaming (started, log, summary)
KUBIK_API_KEY=kbk_... npx -y @kubik-dev/cli run --json --size large -- python3 -c 'print(2 ** 64)'

# Standalone (direct Provider SDKs alongside the CLI, no Kubik control plane)
DAYTONA_API_KEY=dtn_... npx -y -p @kubik-dev/cli -p @daytonaio/sdk kubik providers
```

See [`packages/cli/README.md`](packages/cli/README.md) for all commands (`status`, `providers`, `plan`, `run`, `race`, `session`), the `--json`/JSONL contract, exit codes, and the closed error codes.

## Configuration

See [`.env.example`](.env.example) and [`.env.convex.example`](.env.convex.example). Set Docker variables only in the Standalone process or self-hosted Convex environment.

| Variable                                              | Scope      | Required | Default / Purpose                                                                                                                                                        |
| ----------------------------------------------------- | ---------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `VITE_CONVEX_URL`                                     | Frontend   | Yes      | Convex WebSocket and query/mutation origin                                                                                                                               |
| `VITE_CONVEX_SITE_URL`                                | Frontend   | Optional | Convex HTTP Actions origin (`/v1/*` snippets and `/docs` examples)                                                                                                       |
| `VITE_SENTRY_DSN`                                     | Frontend   | Optional | Enables redacted `@sentry/react` error boundary capture                                                                                                                  |
| `VITE_SENTRY_ENVIRONMENT`                             | Frontend   | Optional | Frontend Sentry environment label                                                                                                                                        |
| `DAYTONA_API_KEY`                                     | Convex env | Optional | Shared server credential for Daytona                                                                                                                                     |
| `BL_API_KEY`, `BL_WORKSPACE`, `BL_REGION`             | Convex env | Optional | Shared server credentials for Blaxel (plain `fetch` REST adapter, no Provider SDK; `region` optional)                                                                    |
| `INSTABOX_API_KEY`                                    | Convex env | Optional | Shared server credential for InstaBox                                                                                                                                    |
| `BOXD_API_KEY`, `BOXD_REGION`                         | Convex env | Optional | Shared server credentials for Boxd (`region` optional)                                                                                                                   |
| `LUXOR_API_KEY`                                       | Convex env | Optional | Shared server credential for Luxor (per-request BYOK header `X-Kubik-Luxor-Key`)                                                                                         |
| `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET`                | Convex env | Optional | Shared server credentials for Modal (both required together; optional `MODAL_ENVIRONMENT`; BYOK headers `X-Kubik-Modal-Token-Id` + `X-Kubik-Modal-Token-Secret`)         |
| `VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID` | Convex env | Optional | Shared server credentials for Vercel Sandbox (all three required together; BYOK headers `X-Kubik-Vercel-Token` + `X-Kubik-Vercel-Team-Id` + `X-Kubik-Vercel-Project-Id`) |
| `SPRITES_TOKEN`                                       | Convex env | Optional | Shared server credential for Fly.io Sprites (plain `fetch` REST adapter, no Provider SDK; BYOK header `X-Kubik-Sprites-Key`)                                             |
| `ARCHIL_API_KEY`, `ARCHIL_REGION`                     | Convex env | Optional | Shared server credentials for Archil (both required together; BYOK headers `X-Kubik-Archil-Key` + `X-Kubik-Archil-Region`)                                               |
| `BOAT_API_KEY`                                        | Convex env | Optional | Shared server credential for boat.dev (also used in Standalone mode; BYOK header `X-Kubik-Boat-Key`)                                                                     |
| `SMOL_CLOUD_TOKEN`                                    | Convex env | Optional | Shared server credential for Smol Machines (plain `fetch` REST adapter; BYOK header `X-Kubik-Smolmachines-Key`)                                                          |
| `KUBIK_DOCKER_ENABLED`                                | Process    | Optional | Disabled by default. Set to `1` or `true` to enable Docker                                                                                                               |
| `DOCKER_HOST`                                         | Process    | Optional | Engine endpoint override only. Defaults to the OS socket or named pipe                                                                                                   |
| `KUBIK_DOCKER_IMAGE`                                  | Process    | Optional | Override the default image. An explicit Session image takes priority                                                                                                     |
| `DAILY_BUDGET_CAP_USD`                                | Convex env | Optional | `2.00`: shared daily USD cap for ephemeral Runs (`0` disables the USD cap)                                                                                               |
| `SESSION_DAILY_BUDGET_CAP_USD`                        | Convex env | Optional | `5.00`: shared daily USD cap for stateful Sessions (`0` disables total/demo cap)                                                                                         |
| `SESSION_MAX_TTL_SECONDS`                             | Convex env | Optional | `14400` (4h): Session TTL clamp ceiling (hard cap `86400`s)                                                                                                              |
| `MAX_ACTIVE_REAL_SESSIONS`                            | Convex env | Optional | `6` (max `50`): concurrent shared real Sessions; 1 kept for operator Sessions                                                                                            |
| `SENTRY_DSN`, `SENTRY_ENVIRONMENT`                    | Convex env | Optional | Enables scrubbed Node action Envelope telemetry                                                                                                                          |
| `NEBIUS_API_KEY`, `NEBIUS_MODEL_ID`                   | Convex env | Optional | Run Explanations on Nebius Token Factory; Explain is hidden unless both are set                                                                                          |
| `NEBIUS_FALLBACK_MODEL_ID`                            | Convex env | Optional | Model for the one retry after a first-token stall (default: same model)                                                                                                  |
| `EXPLANATION_DAILY_BUDGET_CAP_USD`                    | Convex env | Optional | `2.00`: shared daily USD cap for Run Explanations (`0` disables the USD cap)                                                                                             |

> [!IMPORTANT]
> Both frontend ([`src/lib/sentry.ts`](src/lib/sentry.ts)) and server ([`convex/providers/sentry.ts`](convex/providers/sentry.ts)) Sentry hooks scrub BYOK credentials, `ownerSecret`, `kbk_*`, `dtn_*`, `bl_*`, `ibk_*`, `bxd_*`, `lx_*`, `tk_*`, `vcp_*`, `vci_*`, `vca_*`, `vcr_*`, `vck_*`, length-guarded `fm2_*` Fly tokens (bare and behind a `FlyV1` scheme), length-guarded Archil `key-*` keys and `X-Archil-Token` port tokens, length-guarded `boat_*` and `box_*` boat.dev keys, `smk_*` Smol Machines keys, boat.dev signed `file-transfer` URLs and `ASCII_TOKEN` hosting tokens, Smol Machines signed port links (`https://p<port>-<token>.apps.smolmachines.com`), Modal `ak-`/`as-` token pairs, Vercel, Fly.io Sprites, Archil, boat.dev and Smol Machines BYOK headers, and `Authorization: Bearer ...` headers before events leave the process. The server hook, Run logs and HTTP errors also redact the exact `NEBIUS_API_KEY`, `VERCEL_TOKEN`, `SPRITES_TOKEN`, `ARCHIL_API_KEY`, `BOAT_API_KEY` and `SMOL_CLOUD_TOKEN` values.

## Self-Hosting (Docker Compose)

Run the entire stack locally or on a private host with [`docker-compose.yml`](docker-compose.yml) (open-source Convex backend + hardened non-root web console bound to `127.0.0.1` by default) and [`.env.selfhost.example`](.env.selfhost.example) (`DAILY_BUDGET_CAP_USD=0`, `SESSION_DAILY_BUDGET_CAP_USD=0`, and `EXPLANATION_DAILY_BUDGET_CAP_USD=0` disable daily USD caps while keeping rate limits active):

```bash
cp .env.selfhost.example .env.selfhost
docker compose up -d
# Optional profiles: --profile mcp (127.0.0.1:3333) --profile dashboard (127.0.0.1:6791)
# Optional trusted-host Local Docker Provider:
# docker compose -f docker-compose.yml -f docker-compose.local-docker.yml up -d

# Generate the Convex admin key and add it to .env.selfhost as CONVEX_SELF_HOSTED_ADMIN_KEY
docker compose exec backend ./generate_admin_key.sh

# Sync allowlisted env vars over stdin, deploy Convex functions, and seed Providers
bun run selfhost:bootstrap
```

## Deployment

Production builds and strict security headers (`Content-Security-Policy` with self-hosted `Hedvig Letters Serif`, `Instrument Sans Variable` and `Geist Mono Variable`, `Strict-Transport-Security`, `frame-ancestors https://app.merryshipmas.com` (embedding allowed only for the Merry Shipmas preview), `app.merryshipmas.com` in `script-src`/`connect-src` for the Merry Shipmas user counter (`u.js` sends a random visitor id stored under `ms_uid_v1` in localStorage/sessionStorage/memory, project slug `kubik`, channel `web`, `tester_tag` from the URL and `role` from `data-role` when set, by `sendBeacon` or a credentialed `fetch`; the server also sees IP, User-Agent and Origin; it reads only its own key, accepted risk in ADR 0006), `X-Content-Type-Options: nosniff`, immutable `/assets/*` cache, and SPA rewrites) are configured in [`vercel.json`](vercel.json) and [`.vercelignore`](.vercelignore).

```bash
# 1. Deploy Convex functions, seed Providers, and sync production env vars
bunx convex deploy
bunx convex run providers:seedProviders --prod
bun run env:sync:prod

# 2. Build workspace packages, then deploy Cloudflare Workers (`https://api.kubik.my.id` and `https://mcp.kubik.my.id`)
bun run sdk:build && bun run mcp:build
cd workers/api-proxy && npm install && npx cf deploy
cd ../../workers/mcp && npm install && npx cf deploy

# 3. Deploy preview & production SPA to Vercel (configure VITE_* env vars in Vercel first)
bun run deploy:preview
bun run deploy
vercel domains add kubik.my.id
```

## Further Documentation

- [`DESIGN.md`](DESIGN.md): Visual system, typography, contrast, and interaction tokens
- [`GLOSSARY.md`](GLOSSARY.md): Canonical domain terms and banned synonyms
- [`CODING_STANDARDS.md`](CODING_STANDARDS.md): Judgement-call engineering rules and runtime boundaries
- [`hackathon.md`](hackathon.md): Evidence-based Build Break log and partner stack proof
- Architecture Decision Records:
  - [ADR 0001](docs/adr/0001-convex-as-cloud-sandbox-ledger-and-realtime-engine.md): Convex as cloud sandbox ledger and realtime engine
  - [ADR 0002](docs/adr/0002-ephemeral-sandbox-per-attempt-with-exact-ref-cleanup.md): Ephemeral sandbox per Attempt with exact-ref cleanup
  - [ADR 0003](docs/adr/0003-zero-login-public-demo-with-session-byok-and-budget-guardrails.md): Zero-login demo with session BYOK and budget guardrails
  - [ADR 0004](docs/adr/0004-direct-provider-sdks-over-convex-sandbox-components.md): Direct Provider SDKs over sandbox components
  - [ADR 0005](docs/adr/0005-first-class-stateful-sessions-with-detached-polling-and-scoped-keys.md): First-class stateful Sessions with detached polling and scoped keys
  - [ADR 0006](docs/adr/0006-mode-b-plus-owner-isolation-and-visibility.md): Owner isolation and visibility
  - [ADR 0007](docs/adr/0007-kubik-mcp-server-and-open-core-tooling-boundary.md): Kubik MCP Server (`@kubik-dev/mcp`) and open-core tooling boundary
  - [ADR 0008](docs/adr/0008-run-explanations-send-redacted-run-data-to-nebius.md): Run Explanations send redacted Run data to Nebius Token Factory
  - [ADR 0009](docs/adr/0009-sandbox-sizes-as-named-minimums-with-per-provider-size-tables.md): Sandbox Sizes are named minimums routed through per-Provider size tables
  - [ADR 0010](docs/adr/0010-session-preview-urls.md): Session Preview URLs use Provider port exposure
  - [ADR 0011](docs/adr/0011-kubik-cli-machine-first-interface.md): Kubik CLI (`@kubik-dev/cli`) machine-first interface
  - [ADR 0012](docs/adr/0012-session-env-and-secrets-zero-persistence.md): Session env and secrets use a zero-persistence names-record pattern
  - [ADR 0013](docs/adr/0013-local-docker-provider-and-host-isolation.md) covers the Local Docker Provider and host isolation
