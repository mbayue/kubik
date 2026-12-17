<p>
  <img src="public/kubik.svg" width="44" height="44" alt="Kubik logo" />
</p>

# Kubik

**One command. Any sandbox.** Real-time Sandbox Router, Side-by-Side Race Playground, 1h+ Stateful Sessions (`kubik.sessions`), and Mission Control dashboard built on [Convex](https://convex.dev/), with cloud execution on [Daytona](https://daytona.io/), [Blaxel](https://blaxel.ai/), [InstaBox](https://insforge.dev/), and [Boxd](https://boxd.sh/), and redacted observability via [Sentry](https://sentry.io/).

> [!NOTE]
> Kubik opens straight into a zero-login Mode B+ workspace backed by public rate limits, strict per-run timeouts (5s to 60s), separate daily USD circuit breakers (`$2.00/day` for ephemeral Runs, `$5.00/day` for shared Sessions, and a dedicated `$0.50/day` sub-cap with max 1 active slot reserving operator capacity for public UI demo sessions), and per-owner isolation for private runs, workspaces, and API keys.

## Features & Architecture

- **Five-Route Core Print-Lab Interface** (`src/App.tsx`):
  - `/` **Landing Workbench:** Left-aligned policy-overridable runner (`Fastest`, `Cheapest`, `Failover`) with live route readout, collapsible output stream, interactive halftone-dither isometric sculpture (`CoreSculptureCanvas`), and live fleet/race/SDK previews.
  - `/console` **Mission Control:** Live 4-provider fleet grid with workspace-scoped `$0` pre-call fault injection (`forceBootError`, `forceSlowBoot`) and live cooldown countdowns (manual cooldown reset is operator-only via `internalResetProviderCooldown`), routing policy editor, dark command prompt, Runs/Sessions mode switch (`Launch demo session (2m)` + live TTL countdowns + attached Session Commands), attempt/lease ledger, `Private` / `Read-only` owner controls, and streaming `stdout`/`stderr` inspector.
  - `/race` **Race Playground:** Concurrent 2-to-4 provider command races with stacked boot-versus-execution latency bars, `Fastest`/`Cheapest` winner tags, live stream lanes, and 1-click routing policy promotion.
  - `/routing` **Routing & SDK:** Live candidate ordering preview, per-owner hashed `kbk_` Bearer API key management with scope badges (`runs`, `sessions:demo`, `sessions`), operator CLI snippet, and TypeScript SDK / `curl` quickstarts (`Runs` and `1h+ Sessions` with `await using`).
  - `/docs/*` **Developer Documentation (`DocsPage`):** Searchable 7-guide Core Print-Lab docs covering Quickstart, Routing & failover, Providers & BYOK, 1h+ stateful sessions, HTTP API reference (all 21 `/v1/*` routes), `@kubik/sdk`, and Security & self-hosting.
- **Universal Provider Adapter Seam** (`convex/providers/`):
  - `daytona` (`@daytonaio/sdk`), `blaxel` (`@blaxel/core`), `instabox` (`@insforge/instabox-sdk`), and `boxd` (`@boxd-sh/sdk`) behind a single `SandboxProviderAdapter` interface (`command`, `setup`, and `infra` error classification) with unified Session capabilities (`exec`, detached command polling, POSIX ustar tar/file relay, live TTL renewal, and post-delete USD usage settlement).
- **Routing Engine, Sessions & Mode B+ Ownership** (`convex/routing/engine.ts`, `convex/runs.ts`, `convex/sessions.ts`, `convex/ownership.ts`):
  - Reactive `getRoutePreview`, `fastest` rolling-median ranking, `cheapest` cost selection with 10% price-tie latency tie-breaker, `failover_chain` with `quickFallbackMs` (`>= 1500ms`) failover and late-create abort/cleanup on infra stalls, BYOK/fault-isolated global provider health with 2-failure 60s cooldowns (operator-only manual reset via `internalResetProviderCooldown`), owner-locked kill switches, tracked sandbox leases with `expectedExpiresAt`-guarded TTL reaping and 24h hard TTL ceiling (`HARD_SESSION_MAX_TTL_SECONDS`) on renewals, `@convex-dev/action-retrier` teardown retries, adaptive `2s–10s` detached command polling, and streaming `<= 25 MiB` Convex File Storage relays backed by a 10-minute `stagedRelayBlobs` cleanup cron (`convex/crons.ts`).
  - Mode B+ (`public` UI demos visible read-only vs. `private` BYOK/SDK/operator runs and sessions, per-workspace `routingPolicies` and `providerFaults`, and strict HTTP `apiKeyId` ownership).
- **Public Guardrails & Zero-Persistence BYOK** (`convex/guardrails.ts`, `convex/byok.ts`, `src/components/ByokDrawer.tsx`):
  - `@convex-dev/rate-limiter` throttling + separate daily budget ledgers for shared server keys.
  - Optional session BYOK drawer kept strictly in browser `sessionStorage` (`daytonaApiKey`, `blaxelApiKey`, `blaxelWorkspace`, `instaboxApiKey`, `boxdApiKey`, `boxdRegion`), forwarded per request in memory inside Node actions / HTTP headers (`X-Kubik-*`), and never written to database tables, logs, or scheduled arguments.

> [!IMPORTANT]
> Both frontend (`src/lib/sentry.ts`) and Convex backend (`convex/providers/sentry.ts`) Sentry integrations scrub BYOK secrets and workspace tokens (`daytonaApiKey`, `blaxelApiKey`, `blaxelWorkspace`, `instaboxApiKey`, `boxdApiKey`, `boxdRegion`, `ownerSecret`), `kbk_*`, `dtn_*`, `bl_*`, `ibk_*`, `bxd_*`, and `Authorization: Bearer ...` values before leaving the process.

## Local Development

```bash
bun install
cp .env.example .env.local
```

Start local anonymous Convex (or connect your own Convex project) and the Vite dev server, then seed default providers cleanly in another terminal:

```bash
bun run dev
bun run seed
```

### Verification & Quality Checks

```bash
bun run codegen
# Runs typecheck -> eslint -> 18-file Vitest suite -> vite build -> bundle-split check
bun run check
```

Real-provider smoke checks (skipped safely when env vars are unset):

```bash
bun run scripts/smoke-daytona.ts
bun run scripts/smoke-blaxel.ts
bun run scripts/smoke-instabox.ts
bun run scripts/smoke-boxd.ts
bun run scripts/smoke-sessions.ts
```

## Environment Variables

See [`.env.example`](.env.example) for the frontend/full template and [`.env.convex.example`](.env.convex.example) for backend Convex secrets (copy to `.env.convex` and run `bun run env:sync`, or `bun run env:sync:prod` for production).

| Variable | Scope | Required | Purpose |
| --- | --- | --- | --- |
| `VITE_CONVEX_URL` | Frontend (Vercel) | Yes | Convex deployment WebSocket/API URL |
| `VITE_CONVEX_SITE_URL` | Frontend (Vercel) | Optional | Convex HTTP Actions origin for `/v1/*` snippets |
| `VITE_SENTRY_DSN` | Frontend (Vercel) | Optional | Enables `@sentry/react` error boundary capture |
| `VITE_SENTRY_ENVIRONMENT` | Frontend (Vercel) | Optional | Sentry environment tag (defaults to Vite mode) |
| `DAYTONA_API_KEY` | Convex env | Optional | Shared server key for Daytona cloud sandboxes |
| `BL_API_KEY` | Convex env | Optional | Shared server key for Blaxel cloud sandboxes |
| `BL_WORKSPACE` | Convex env | Optional | Shared Blaxel workspace name |
| `BL_REGION` | Convex env | Optional | Optional Blaxel deployment region |
| `INSTABOX_API_KEY` | Convex env | Optional | Shared server key for InstaBox cloud sandboxes |
| `BOXD_API_KEY` | Convex env | Optional | Shared server key for Boxd cloud sandboxes |
| `BOXD_REGION` | Convex env | Optional | Optional Boxd deployment region |
| `DAILY_BUDGET_CAP_USD` | Convex env | Optional | Daily USD shared-key cap for Runs (default `2.00`) |
| `SESSION_DAILY_BUDGET_CAP_USD` | Convex env | Optional | Daily USD shared-key cap for Sessions (default `5.00`) |
| `SESSION_MAX_TTL_SECONDS` | Convex env | Optional | Max session TTL clamp in seconds (default `14400`, max `86400`) |
| `MAX_ACTIVE_REAL_SESSIONS` | Convex env | Optional | Concurrent shared real-provider sessions cap (default `3`) |
| `SENTRY_DSN` | Convex env | Optional | Enables scrubbed Node action error reporting |
| `SENTRY_ENVIRONMENT` | Convex env | Optional | Backend Sentry environment tag |

## HTTP API & `@kubik/sdk` Quickstart

All `/v1/*` routes authenticate with `Authorization: Bearer kbk_...` tokens (hashed with SHA-256 in `apiKeys`):
- **Runs, Races & Routing:** `GET /v1/providers`, `POST /v1/route-preview`, `POST /v1/runs`, `GET /v1/runs/:id`, `POST /v1/runs/:id/kill`, `POST /v1/races`, `GET /v1/races/:id`.
- **Stateful 1h+ Sessions:** `POST /v1/sessions`, `GET /v1/sessions`, `GET /v1/sessions/:id`, `POST /v1/sessions/:id/renew`, `POST /v1/sessions/:id/close`, `POST /v1/sessions/:id/kill`, `POST /v1/sessions/:id/exec`, `POST /v1/sessions/:id/commands`, `GET /v1/sessions/:id/commands/:commandId`, `POST /v1/sessions/:id/commands/:commandId/kill`, `PUT|GET /v1/sessions/:id/files`, `PUT|GET /v1/sessions/:id/archive`.

Public self-serve keys created in `/routing` carry `["runs", "sessions:demo"]` (requiring stateless `X-Kubik-*` BYOK headers to create real-provider Sessions); operators can mint full deployment-credential `sessions` keys via Convex CLI. `@kubik/sdk` requires `https:` outside loopback hosts (`localhost`, `127.0.0.1`, `::1`) and sets `redirect: "error"` so Bearer or BYOK headers are never leaked across plaintext HTTP or HTTP redirects:

```bash
npx convex run apiKeys:internalCreateApiKey '{"name":"ops-cli"}'
```

```ts
import { createKubikClient } from "@kubik/sdk";

const kubik = createKubikClient({
  baseUrl: process.env.VITE_CONVEX_SITE_URL!,
  apiKey: process.env.KUBIK_API_KEY!,
});

// Ephemeral routed run
const result = await kubik.run({
  command: "python3 -c 'print(sum(range(1000)))'",
  runtime: "python",
  idempotencyKey: "readme-example-001",
  onStdout: (chunk) => process.stdout.write(chunk),
  onStderr: (chunk) => process.stderr.write(chunk),
});
console.log(result.run.status, result.run.costUsd);

// Stateful 1h+ session (auto-closes cleanly via Symbol.asyncDispose)
await using session = await kubik.sessions.create({
  provider: "instabox",
  ttlSeconds: 3600,
});
await session.files.write("/tmp/hello.txt", "kubik\n");
const cmd = await session.startCommand({ command: "cat /tmp/hello.txt" });
const finished = await cmd.wait({
  onStdout: (chunk) => process.stdout.write(chunk),
});
console.log(finished.command.status, finished.command.exitCode);
```

## Deployment (Convex + Vercel)

Static hosting (`bun install --frozen-lockfile`), strict security headers (`Content-Security-Policy`, `Strict-Transport-Security`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy`), and SPA fallback routing for `/`, `/console`, `/race`, `/routing`, and `/docs/*` are configured in [`vercel.json`](vercel.json) with upload exclusions in [`.vercelignore`](.vercelignore), serving Vite's `dist/` build output.

1. Deploy Convex functions, seed providers, and sync production Convex environment variables:

   ```bash
   bunx convex deploy
   bunx convex run providers:seedProviders --prod
   cp .env.convex.example .env.convex
   # fill .env.convex, then:
   bun run env:sync:prod
   ```

2. Authenticate and link the Vercel project (using `vercel login` or the `VERCEL_TOKEN` environment variable), then add the `VITE_*` variables for Production and Preview:

   ```bash
   vercel login
   vercel link
   vercel env add VITE_CONVEX_URL production
   vercel env add VITE_CONVEX_SITE_URL production
   vercel env add VITE_SENTRY_DSN production
   vercel env add VITE_SENTRY_ENVIRONMENT production
   ```

3. Deploy a preview build, then deploy production and attach the custom domain when ready:

   ```bash
   bun run deploy:preview
   bun run deploy
   vercel domains add kubik.my.id
   ```
