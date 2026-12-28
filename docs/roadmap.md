# Kubik Roadmap and Convex Component Plan

Kubik is a **fully open-source** sandbox router and Mission Control dashboard with a **free hosted community platform** (`https://kubik.my.id`). There is no paid SaaS billing wall: visitors and developers can use the hosted platform on Kubik's shared quota out of the box, bring stateless BYOK keys today, save encrypted multi-account Provider keys in a future phase (falling back to shared quota when no saved key exists for a Provider), or self-host the entire stack on Convex Cloud or self-hosted Convex Docker.

All Convex components below are open-source and run on both Convex Cloud and self-hosted Convex backends.

## Active Convex Components

- **`@convex-dev/action-retrier@0.3.2`** (`convex/convex.config.ts`, `convex/leases.ts` `killRetrier`): durable teardown retries for shared-key Sandbox Leases.
- **`@convex-dev/rate-limiter@0.5.0`** (`convex/convex.config.ts`, `convex/guardrails.ts` `rateLimiter`): per-visitor, per-API-key, and global Run, Race, Session, API key, and Run Explanation rate limits.
- **`@convex-dev/sharded-counter@0.2.4`** (`convex/convex.config.ts`): sharded Sandbox Lease counts and global Run budget totals.
- **`@convex-dev/cascade-delete@0.1.0`** (`convex/convex.config.ts`): deletion of dependent records during bounded retention cleanup.

## Phase A: Core OCC Hardening (Shipped)

Eliminates the four low-volume OCC retry hotspots observed in 72-hour production insights (`providers`, `budgetLedger`, `rateLimits`, and `leaseCounters`) for both the hosted platform and high-concurrency self-hosted workloads. Zero public API, SDK, or MCP breaking changes.

### 1. Shard high-rate global rate-limiter buckets (`@convex-dev/rate-limiter@0.5.0`)

- **Scope (`convex/guardrails.ts`):** Add `shards: 4` to the five high-rate global buckets:
  - `globalRealRunsPerMinute` (60/min, 15/shard >= max 4-Provider Race count)
  - `globalRealRunsPerDay` (2,000/day)
  - `globalDemoSessionsPerDay` (100/day)
  - `globalCreateApiKeyPerHour` (200/hr)
  - `globalExplanationsPerDay` (2,000/day)
- **Leave unsharded:** `globalRealSessionsPerMinute` (6/min) and `globalRealSessionsPerDay` (60/day), where sharding would make per-shard capacity too small and cause false rejections.
- **Failover all-or-nothing handling:** Because `@convex-dev/rate-limiter@0.5.0` uses power-of-two choices (`2` random shards per call), running both `check()` and `limit()` on sharded global buckets in the same mutation can read up to all 4 shards and defeat sharding. In `enforceSharedRealGuardrails`, keep per-visitor/key `check()` first, then consume sharded global `limit()` directly (calling `rateLimiter.credit()` to refund the first global bucket if the second rejects), then consume per-visitor/key `limit()`. This keeps `internalBeginAttempt` failover catch paths (`convex/runs.ts`) strictly all-or-nothing while touching only 2 of 4 shards per call.

### 2. Sharded counters and steady-state Provider write throttling (`@convex-dev/sharded-counter@0.2.4`)

- **Registration:** Install `@convex-dev/sharded-counter@0.2.4`, register it in `convex/convex.config.ts` and `convex/test.setup.ts` (`@convex-dev/sharded-counter/test`), and instantiate `new ShardedCounter(components.shardedCounter, { defaultShards: 4 })`.
- **Key namespacing (multi-account ready):**
  - Global lease totals: `lease:global:active`, `lease:global:released`, `lease:global:killed`, `lease:global:reaped`.
  - Per-Provider active leases: `lease:provider:<providerId>` (leaves room for future `lease:account:<accountId>` keys in Phase C with zero migration).
  - Shared daily Run spend and count: `budget:global:run-microusd:<dayKey>` (integer micro-USD) and `budget:global:run-count:<dayKey>`.
- **Lease counter migration (`convex/leases.ts`, `convex/runs.ts`, `convex/sessions.ts`, `convex/providers.ts`):**
  - Replace `leaseCounters` writes in `adjustLeaseCounters` with `counter.add(...)` and read via `counter.count(...)` in `runs:getLeaseSummary`.
  - Replace the 7 `ctx.db.patch("providers", ..., { activeLeases })` writes across `convex/runs.ts` and `convex/sessions.ts` with `counter.add(ctx, "lease:provider:" + providerId, delta)`.
  - Overlay `counter.count(...)` in `providers:listProviders` so the public return validator and Mission Control stay backwards-compatible.
- **Steady-state `providers` EMA write throttling (`convex/providers.ts`):**
  - In `recordProviderAttemptOutcome`, skip patching `providers` when the Provider is already `healthy` (`consecutiveInfraFailures === 0`, not in Cooldown) and both `medianBootMs` and `medianExecMs` moved by less than `10%` and less than `150ms`.
  - All failure, degraded, Cooldown, and recovery transitions still write immediately.
- **Daily Run `budgetLedger` OCC elimination (`convex/guardrails.ts`):**
  - Because `ShardedCounter.count()` reads all shards, `submitRun` must not call `count()` directly.
  - `recordRealProviderSpend` records integer micro-USD and Run count via write-only `counter.add(...)` and schedules `internalSyncRunBudgetCap` (`ctx.scheduler.runAfter(0, ...)`) to sum `counter.count(...)` and latch `budgetLedger.tripped = true` once spend reaches `capUsd`.
  - `submitRun` reads only `budgetLedger.tripped` (unmodified until the `$2.00/day` cap trips), eliminating `submitRun` vs `internalCompleteAttempt` conflicts (accepting a ~50-200ms latch window at the `$2.00` boundary). `getBudgetStatus` reads exact reactive totals via `counter.count(...)`.
  - `sessionBudgetLedger` and `explanationBudgetLedger` remain direct synchronous rows (low write volume; Sessions require synchronous worst-case reservation before boot).
- **Zero-downtime rollout:**
  - Keep legacy `leaseCounters` and `providers.activeLeases` in `convex/schema.ts` as deprecated compatibility fields during this PR.
  - Add an idempotent one-time `internalBackfillShardedCounters` mutation (guarded against double-counting) to seed `ShardedCounter` from current `leaseCounters`, active `sandboxLeases`, and today's `budgetLedger` on deploy.
  - Drop unused legacy schema fields only in a later cleanup PR after verifying production parity.
- **Verification:** `convex/visitorRateLimits.test.ts`, `convex/guardrailsAndByok.test.ts`, `convex/runs.test.ts`, `convex/sessions.test.ts`, `convex/killAndRouting.test.ts`, `npx convex dev --once`, and `bun run check:ci`.

## Phase B: Bounded Storage and Retention (Shipped)

Prevents unbounded database growth on both self-hosted installations and the free hosted platform.

- **Registration:** Install `@convex-dev/cascade-delete@0.1.0` and register it in `convex/convex.config.ts` and `convex/test.setup.ts`.
- **Explicit `v.id(...)` rules (`convex/cascade.ts`):**
  - `cascade`: `attempts.runId` (`by_runId`), `runLogs.runId` (`by_runId_seq`), `sandboxLeases.runId` (`by_runId`), `runExplanations.runId` (`by_runId`), `sessionCommands.sessionId` (`by_sessionId`), `sessionLogs.sessionId` (`by_sessionId_seq`), `sessionLogs.commandId` (`by_commandId_seq`), `sandboxLeases.sessionId` (`by_sessionId`).
  - `noAction`: `runLogs.attemptId` and `sandboxLeases.attemptId` (already cascaded via parent `runId`), `races.runIds` (`v.array(v.id("runs"))`, pruned directly by `createdAt` in the same cron). `_storage` ids (`stagedRelayBlobs.storageId`) take no rule in `@convex-dev/cascade-delete`; the 10-minute cron in `convex/crons.ts` still owns that cleanup.
  - `restrict`: `runs.apiKeyId`, `races.apiKeyId`, `sessions.apiKeyId`, `idempotencyRecords.apiKeyId` (`apiKeys` are soft-revoked via `revokedAt`, never hard-deleted).
- **Retention cron (`convex/crons.ts`, `convex/retention.ts`):** Daily cron reading configurable `RETENTION_DAYS` (default `30`, `0` disables for archival self-hosters). Each mutation prunes one table stage in order (`races`, `runs`, `sessions`, `idempotencyRecords`) with a pagination cursor, then schedules the next page or stage (up to `100` follow-ups per day). `runs` and `sessions` stages cap cascade roots at `3` per transaction to stay inside Convex read, scan and write limits. Only terminal rows with no active Sandbox Lease are deleted, and a Race is kept with all its Runs unless every lane is prunable. The first batch of each daily run also retries up to `10` failed background cascade jobs and leaves blocked ones alone.

## Phase C: Optional Accounts and Multi-Account Encrypted Saved BYOK Keys

Optional sign-in for the hosted platform (and opt-in self-hosted teams), disabled by default in zero-config self-hosting.

- **Auth (`@convex-dev/better-auth` or `@convex-dev/auth`):** Plugs directly into the existing `resolveOwnerId` (`ctx.auth.getUserIdentity()`) seam documented in `docs/adr/0006-mode-b-plus-owner-isolation-and-visibility.md` (`convex/ownership.ts`), plus a one-time claim flow to migrate anonymous `anon:<hash>` browser history to `user:<tokenIdentifier>`. GitHub/Google OAuth requires no email vendor; add `@convex-dev/resend` only if email magic links are enabled later.
- **1:N Saved Provider Accounts (`providerAccounts`):**
  - Keyed by `ownerId` (not unique on `(ownerId, providerId)`), allowing users to save multiple accounts/keys for the same Provider (for example `Daytona #1` and `Daytona #2`, or `Blaxel US` and `Blaxel EU`).
  - Fields: `ownerId`, `providerId`, `label`, `encryptedSecret` (envelope-encrypted with `AES-256-GCM` using a Convex env master key `BYOK_ENCRYPTION_KEY`, decrypted only inside `"use node"` actions and never returned to clients), optional `region` / `workspace`, `priority`, `enabled`, and per-account Cooldown state (`inCooldown`, `cooldownUntil`).
  - **Routing and fallback behavior:** Routing can fail over across a user's duplicate accounts for the same Provider when one hits quota or rate limits, pin a specific saved account, and automatically fall back to Kubik's shared quota whenever no saved key is enabled for a Provider (unless the caller requests strict BYOK-only execution).

## Future Product Features (Prioritized)

1. **Multi-Account Provider Pools and Rotation (Phase C):** 1:N saved encrypted Provider keys with per-account Cooldown, priority/round-robin failover, and shared-quota fallback.
2. **Unified Session Preview URLs (Shipped):** Ready Sessions can expose HTTPS preview links through `POST /v1/sessions/:id/preview`, `session.getPreviewUrl(port)`, `kubik_get_session_preview`, and the owner-only Mission Control controls. See [ADR-0010](adr/0010-session-preview-urls.md).
3. **One-Command Self-Hosting and Local Docker Provider Adapter (Shipped):** Ships `docker-compose.yml` (open-source self-hosted Convex + hardened multi-stage web console + optional `--profile mcp` and `--profile dashboard` + explicit `docker-compose.local-docker.yml` host-socket opt-in), `scripts/self-host-bootstrap.ts`, unlimited-budget mode (`DAILY_BUDGET_CAP_USD=0`, `SESSION_DAILY_BUDGET_CAP_USD=0`, `EXPLANATION_DAILY_BUDGET_CAP_USD=0`), and the zero-dependency Local Docker Provider (`kind: "local"`) across SDK, Convex, MCP, and CLI ([ADR-0013](adr/0013-local-docker-provider-and-host-isolation.md)).
4. **Additional High-Demand Cloud Providers (`Modal` and `Vercel Sandbox` shipped):** `Modal` is live (`modal@0.12.1`: `oci` Custom Images via `modal.images.fromRegistry`, dynamic signed connect-token Preview URLs on any port, detached Session Commands, `gpu` metadata, `allocated` billing, shared `MODAL_TOKEN_ID` + `MODAL_TOKEN_SECRET` credentials and `X-Kubik-Modal-Token-Id` + `X-Kubik-Modal-Token-Secret` BYOK headers), and `Vercel Sandbox` is live (`@vercel/sandbox@5.4.1`: `provider-template` Ubuntu 26.04 universal image, `small` to `large` in `iad1` with `active-cpu` billing, dynamic public `*.vercel.run` Preview URLs via `sandbox.update({ ports })`, detached Session Commands, native `extendTimeout`, `persistent: false`, shared `VERCEL_TOKEN` + `VERCEL_TEAM_ID` + `VERCEL_PROJECT_ID` credentials and `X-Kubik-Vercel-Token` + `X-Kubik-Vercel-Team-Id` + `X-Kubik-Vercel-Project-Id` BYOK headers, Node 22.19+ standalone floor / Convex Node 24) behind `SandboxProviderAdapter` following `docs/agents/adding-a-provider.md`. `Fly.io Sprites` (`sprites`) is implemented and verified against the live API but not yet deployed to hosted Kubik (a pure `fetch` adapter over the Sprites 2 REST API with zero external SDK and zero `externalPackages`: `oci` Custom Images, `small` to `xlarge` at 2 GB per vCPU with `active-cpu` billing, dynamic public `*.sprites.app` Preview URLs with `expiresAt: null`, detached Session Commands, native keep-awake `renewTtl`, `ephemeral_disk: true` with a mandatory delete on teardown, shared `SPRITES_TOKEN` credential and `X-Kubik-Sprites-Key` BYOK header). `Archil` (`archil`) is implemented and verified against the live API but not yet deployed to hosted Kubik (the official `disk@1.22.0` SDK as an optional peer with a Node 22.19+ standalone floor: `oci` Custom Images through `base_image`, all four Sandbox Sizes mapped 1:1 with `allocated` billing, dynamic public `*.archil.app` Preview URLs with `expiresAt: null`, detached Session Commands, native `renewTtl`, `on_timeout: "delete"` with `idle_ttl_seconds: 0` and no mounted disks, exact per-sandbox usage from Archil's own cost endpoint, shared `ARCHIL_API_KEY` + `ARCHIL_REGION` credentials and `X-Kubik-Archil-Key` + `X-Kubik-Archil-Region` BYOK headers, and the first Provider listed in `convex.json` `node.externalPackages`, because Convex's bundler drops the named exports of the SDK's dynamic `undici` import and only externalizes packages named in the root `package.json`). `E2B` and `Cloudflare Sandboxes` remain candidates.
5. **Private OCI Registry Credentials for Custom Images:** Reuse Phase C encrypted secret storage so Sessions can boot private GHCR, Docker Hub, or ECR images in addition to public images.
6. **Interactive Browser Shell on Active Sessions:** Add an `xterm.js` attach tab in Mission Control so developers can inspect or unstick a live Session directly from the browser.
7. **Provider Health Webhooks and Spend Alerts:** Emit optional signed webhooks (Discord, Slack, or custom URL) when a Provider enters Cooldown, a Sandbox Lease is TTL-reaped, or shared daily spend reaches 80% / 100%.
8. **Session Branching / Workspace Forking:** Clone an active Session workspace into 2 to 3 parallel Sessions so a coding agent or developer can test competing patches concurrently and keep the winning workspace.

## Components Intentionally Excluded

- **`@convex-dev/polar` / `@convex-dev/stripe` / `@convex-dev/aggregate`:** Dropped because Kubik is fully open-source with a free hosted community platform (no paid billing, tax, or invoicing).
- **`@convex-dev/mcp`:** Kubik already runs a dedicated stateless Streamable HTTP MCP Worker (`mcp.kubik.my.id`) and publishes `@kubik-dev/mcp` with Standalone mode support (`docs/adr/0007-kubik-mcp-server-and-open-core-tooling-boundary.md`).
- **`@convex-dev/ai-budget` / `@convex-dev/persistent-text-streaming`:** Run Explanations already run cleanly on a dedicated `$2/day` ledger with 200ms streaming flushes and zero OCC contention.
- **`@convex-dev/workflow` / `@convex-dev/workpool`:** Detached Session Command polling and boot orchestration are already custom, tested, and stable.
