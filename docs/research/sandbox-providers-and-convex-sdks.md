# Official Convex Sandbox Components & Provider SDKs Research (Daytona, Blaxel, InstaBox, Boxd)

- **Scope:** Evaluate official Convex Sandbox Components (`@daytona/convex`, `@instabox-sh/convex`, `@boxd-sh/convex`, and Blaxel status) alongside the official TypeScript provider SDKs (`@daytonaio/sdk`, `@blaxel/core`, `@insforge/instabox-sdk`, `@boxd-sh/sdk`), with specific focus on **adding InstaBox and Boxd as Kubik providers** and **supporting 1-hour+ production E2E test workloads** without hitting Convex's 10-minute Node action limit.
- **Kubik Context (`package.json` / `node_modules`):** `convex@^1.51.2`, `@daytonaio/sdk@0.241.0`, `@blaxel/core@0.3.47`, existing evaluation [`.scratch/week1-mvp/research/convex-components.md`](../../.scratch/week1-mvp/research/convex-components.md).
- **Date Inspected:** 2026-12-17

---

## 1. Executive Summary & Comparison Matrix

Convex does **not** ship a single monolithic `@convex-dev/sandbox` core component. Instead, `https://www.convex.dev/components?category=sandbox` hosts provider-owned Convex Components alongside official TypeScript SDKs. As of inspection:

- **Daytona**, **InstaBox**, and **Boxd** each publish an official Convex Component **and** an official TypeScript SDK.
- **Blaxel** has an official TypeScript SDK (`@blaxel/core@0.3.47`), **not** a Convex Component (`@blaxel/convex` returns `E404` on npm).

| Dimension                                  | Daytona                                                                                                    | Blaxel                                                                                                                         | InstaBox                                                                                                                                                                                                                                        | Boxd                                                                                                                                                                                                      |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Official TS SDK (npm latest)**           | `@daytonaio/sdk@0.241.0`                                                                                   | `@blaxel/core@0.3.47`                                                                                                          | `@insforge/instabox-sdk@0.11.0`                                                                                                                                                                                                                 | `@boxd-sh/sdk@0.3.9`                                                                                                                                                                                      |
| **Official Convex Component (npm latest)** | `@daytona/convex@2.2.0` (`daytona/integrations`)                                                           | **None** (`@blaxel/convex` `E404`)                                                                                             | `@instabox-sh/convex@0.2.1` (`InsForge/instabox-convex`)                                                                                                                                                                                        | `@boxd-sh/convex@0.1.1` (`azin-tech/boxd-convex`)                                                                                                                                                         |
| **Convex Runtime Compatibility**           | SDK requires `"use node"` (Axios); Component uses `fetch`                                                  | `"use node"` (`@blaxel/core`)                                                                                                  | SDK + Component use global `fetch` (zero runtime deps; works in V8 & Node)                                                                                                                                                                      | Default `@boxd-sh/sdk` uses `@grpc/grpc-js` (Node); `@boxd-sh/sdk/web` & `@boxd-sh/convex` use `grpc-web` over `fetch` (V8 & Node)                                                                        |
| **Authentication / Env Vars**              | `DAYTONA_API_KEY` (or JWT + orgId); SDK accepts per-instance `{ apiKey }`                                  | `BL_API_KEY` + `BL_WORKSPACE`, optional `BL_REGION`; global settings require per-call scoping for BYOK                         | `X-API-Key: ibk_...` (`INSTABOX_API_KEY`); SDK accepts per-call `{ apiKey, apiUrl }`                                                                                                                                                            | `BOXD_API_KEY` (`bxd_...`) or `BOXD_TOKEN`, `BOXD_REGION`; SDK accepts `{ apiKey, region, baseURL }`                                                                                                      |
| **Default VM Size & Tiers**                | 1 vCPU / 1 GiB snapshot default; custom resources when creating from `Image`                               | Image + memory tier (`2 GB` XS, `4 GB` S, up to `32 GB` XL; CPU bundled with RAM; ~50% RAM reserved for tmpfs)                 | Fixed `4 vCPU / 8 GiB RAM` (`16 GiB` root + `20 GiB /data`) on `api.instabox.sh` (`spec_not_allowed` on create); paid `resize()` up to `32 vCPU / 64 GiB`                                                                                       | `2 vCPU / 8 GiB RAM` + `100 GiB` CoW disk default; tiers `1/4G`, `2/8G`, `4/16G`, `8/32G`                                                                                                                 |
| **Verified Pricing & Metering**            | `$0.0504/vCPU-hr`, `$0.0162/GiB-hr`, `$0.000108/GiB-hr` disk (first `5 GiB` free), per-second              | Memory-bundled (`~$0.0000115/GB-s`; `2 GB` `~$0.0828/hr`, `4 GB` `~$0.1656/hr`), `$0` active compute in `<25ms`-resume standby | Per-second while running, `$0` compute when paused; Free tier `1` active box; `$0.004/vCPU-hr` listed overage rate; Pro `$20/mo`, Builder `$100/mo`, Team `$500/mo`; GPUs `$0.59-$3.00/hr` (RAM GiB-hr overage rate unverified — see Section 8) | Active-usage per-second metering: `$0.047/active vCPU-hr`, `$0.014/active GiB-hr`, `$0.000096/GiB-hr` CoW disk; `$0` compute+RAM when hibernated; `machines.usage()` returns `costMicro` even post-delete |
| **Wall-Clock TTL Controls**                | `ttlMinutes` (destroys regardless of state), `autoStopInterval`, `autoPauseInterval`, `autoDeleteInterval` | `ttl` / `ttl-max-age` (`min 5m`), `ttl-idle` (`min 60s`), `date` (ISO), live `updateTtl` / `updateLifecycle`                   | **`timeoutMs` retired** in SDK `0.6.0+` (`retired_option`); `archiveMs` (`60s-24h` stop deadline) + `autoSuspendMs` (`2m-24h` or `0` on paid plan); `deleteAfterSeconds` in `@instabox-sh/convex` needs live verify                             | `deleteAfter` (seconds, keeps ticking during sleep/hibernation), `deleteAfterCron`, live `setDeleteAfter()` / `setDeleteAfterCron()`, `autoSuspendTimeout`                                                |
| **Live Separated `stdout`/`stderr`**       | Via `executeSessionCommand(..., { runAsync: true })` + `getSessionCommandLogs`                             | Via `process.exec({ waitForCompletion, onStdout, onStderr })` or `streamLogs()`                                                | Via `commands.run(cmd, { onStdout, onStderr })` SSE stream (`Accept: text/event-stream`)                                                                                                                                                        | Via Node `machines.streamExec()` (`@grpc/grpc-js` bidi stream); `@boxd-sh/sdk/web` & `@boxd-sh/convex` buffer separated `stdout`/`stderr` only                                                            |
| **Detached >10-min Jobs (1h+ E2E)**        | Native `createSession` + `executeSessionCommand({ runAsync: true })` + `getSessionCommand`                 | Native `process.exec({ name, keepAlive: true, timeout: 0, callbackUrl, callbackSecret })` + `process.wait()` / `logs()`        | Native `commands.run(cmd, { background: true })` + `handle.wait()` / `kill()` (mirrors `@instabox-sh/convex` `spawn`/`jobStatus`)                                                                                                               | **No built-in job manager** (`exec` idle-output timeout `30m`); requires guest `setsid`/`nohup` wrapper + polling from Convex                                                                             |
| **Post-Delete Cost/Usage Query**           | Analytics API / metrics while active                                                                       | Console telemetry                                                                                                              | `Sandbox.getUsage(sandboxId)` works after deletion (`runningSeconds`, `vcpuSeconds`, `memGiBSeconds`, `diskGiBSeconds`, `gpuUSD`)                                                                                                               | `boxd.machines.usage(id)` works after deletion (`costMicro`, `currency`, `rates`)                                                                                                                         |

### Architectural Verdict for Kubik

1. **Keep Kubik's unified `SandboxProviderAdapter` seam in `"use node"` actions backed by the four official TypeScript SDKs — do NOT adopt `@daytona/convex`, `@instabox-sh/convex`, or `@boxd-sh/convex` as Kubik's runtime execution layer.**
   - **Isolation & schema duplication:** Each Convex Component creates its own isolated component tables (`sandboxes`/`machines`/`executions`), imposes its own `(ownerId, key)` addressing, and diverges on error formats and streaming semantics.
   - **Startup crash on unconfigured keys:** Both `@instabox-sh/convex` (`INSTABOX_API_KEY: v.string()`) and `@boxd-sh/convex` (`BOXD_API_KEY: v.string()`) require non-optional API keys at deploy/push time (`npx convex dev` rejects initial push when unset), breaking Kubik's zero-config local/demo fallback (`status: "unconfigured"`).
   - **Zero-persistence BYOK conflict (ADR-0003):** Component calls cross a `ctx.runAction` component boundary and/or read strictly from component `env`, whereas Kubik's public BYOK action executes in memory inside a root `"use node"` action and passes explicit per-request credentials to each adapter without touching DB tables or `_scheduled_functions`.
2. **Adopt four proven patterns from those official components & SDKs directly into Kubik's Node adapters and Week 2 session engine:**
   - From `@instabox-sh/convex`: the guest **detached background job protocol** (`~/.instabox/jobs/<jobId>` / `/tmp/.kubik-jobs/<jobId>` via `setsid` + `dd`/`base64` offset reads + exit-code marker) for 1-hour+ runs across providers without a native async job API (especially Boxd).
   - From `@boxd-sh/convex`: **orphan cleanup on adoption failure** (`adopt()` deletes the remote VM immediately if Convex DB registration throws) and **retaining `machineId`/`sandboxRef` in readiness errors** (`ready()`), plus awareness of **IP-scoped token-exchange rate limits** on shared Convex egress IPs.
   - From `@daytonaio/sdk` & `@blaxel/core`: **native wall-clock hard TTLs** (`ttlMinutes` on Daytona, `ttl`/`ttl-max-age` on Blaxel) and **native detached execution** (`runAsync: true` sessions on Daytona, `keepAlive: true, timeout: 0` + signed webhooks on Blaxel) so no Convex action stays open past ~30–60s even during a 60-minute Playwright E2E run.

---

## 2. Deep Dive 1: Official Convex Sandbox Components

### 2.1 `@daytona/convex@2.2.0` (Status: **Evaluated & Skipped**)

- **Primary Source:** [`github.com/daytona/integrations/tree/main/packages/convex`](https://github.com/daytona/integrations/tree/main/packages/convex), `npm view @daytona/convex@2.2.0`, already audited in [`.scratch/week1-mvp/research/convex-components.md`](../../.scratch/week1-mvp/research/convex-components.md#L36-L112).
- **Architecture:** Zero runtime dependencies (`fetch` against Daytona REST + toolbox proxy); registers optional `DAYTONA_API_KEY` and `DAYTONA_WEBHOOK_SECRET` in component `convex.config.ts`.
- **Key Gaps for Kubik:**
  1. `run()` / `runCode()` concatenate `result`/`artifacts.stdout` without `onStdout`/`onStderr` live callbacks; `runBackground()` polls at `>= 250ms`, merges `{ stdout, stderr }` into a `64 KB`-capped string, and ignores `options.apiKey` (reads component `env` only — incompatible with BYOK).
  2. `sandboxes.create` does not delete an already-created sandbox if `waitForState` later fails (`error`, `build_failed`, or timeout).
  3. Custom `DaytonaApiError.status` is not serialized through `ConvexError` across `ctx.runAction`, stripping HTTP status codes needed to separate `infra` (`408`/`429`/`402`/`5xx`) from `setup` (`400`/`401`/`403`/`404`/`422`).
  4. Component `purge` queries use `.filter(...)`, while Kubik enforces index-only queries.

### 2.2 `@instabox-sh/convex@0.2.1` (Status: **Pattern Reference; Use Direct SDK for Kubik**)

- **Primary Source:** `npm view @instabox-sh/convex@0.2.1`, [`github.com/InsForge/instabox-convex`](https://github.com/InsForge/instabox-convex) (`README.md`, `src/client/index.ts`, `src/component/{convex.config.ts,lifecycle.ts,exec.ts}`).
- **Dependencies:** `peerDependencies`: `convex@^1.45.0` (plus optional `ai@^7.0.0` and `@convex-dev/agent@^0.7.11`). Zero runtime HTTP client deps (raw `fetch` against `https://api.instabox.sh`).
- **Config & Auth (`src/component/convex.config.ts`):**
  - Requires `INSTABOX_API_KEY: v.string()` (optional `INSTABOX_API_URL`, `INSTABOX_WEBHOOK_SECRET`). Forces callers to set an API key before `convex dev` succeeds.
- **API & Design Strengths:**
  - **Idempotent Create (`lifecycle.ts`):** Sends `Idempotency-Key` on `POST` mutations so lost Convex action responses retry safely without duplicate VMs, and handles explicit `404` / `400–499` (excluding `408`/`409`/`429`) refusals cleanly; `destroy` sends `X-Confirm-Delete: <sandboxId>`.
  - **Rich Create Options (`lifecycle.ts`):** Exposes `template`, `snapshotId`, `env`, `metadata`, `autoSuspendAfterSeconds` (default `1800`), `archiveSeconds`, `deleteAfterSeconds` (`60-86400`), `maxRunMinutes` (`-1` unlimited), `vault` (`false` default in component! Critical safety default when end users drive sandboxes), `vcpus`, `memMiB`.
  - **Sync `exec` vs Detached `spawn` (`exec.ts`):**
    - `exec` runs `bash -lc`, caps `timeoutSeconds` at `600s` (default `60s`), returns `{ exitCode, stdout, stderr, timedOut, truncated, oomKilled? }` (1 MiB stream limit; non-zero exit is a normal return, not a thrown error).
    - `spawn` runs `startScript(jobId)` (using `bash` + `setsid` + GNU coreutils inside the sandbox), returns `{ jobId, pid }` immediately, and pairs with `jobStatus({ jobId, offset, waitSeconds })` (long-polls up to `25s` inside the VM, returns UTF-8-boundary-safe `512 KiB` chunks using `wholeUtf8()` + `nextOffset` + `"running" | "exited" | "lost"`) and `killJob`. **This cleanly bypasses Convex's 10-minute action limit for hours-long test suites.**
- **Why Skip Component vs `@insforge/instabox-sdk` in Kubik:**
  - Hard `v.string()` requirement on `INSTABOX_API_KEY`, single workspace `env` binding (no BYOK injection), non-streaming `exec` (chunked `jobStatus` only for background jobs), and component-owned table lifecycle duplicate Kubik's `runs`/`sandboxLeases`.

### 2.3 `@boxd-sh/convex@0.1.1` (Status: **Pattern Reference; Use Direct SDK for Kubik**)

- **Primary Source:** `npm view @boxd-sh/convex@0.1.1`, [`github.com/azin-tech/boxd-convex`](https://github.com/azin-tech/boxd-convex) (`README.md`, `src/client/index.ts`, `src/component/{convex.config.ts,boxd.ts,machines.ts,exec.ts,limits.ts}`).
- **Dependencies:** `dependencies: { "@boxd-sh/sdk": "^0.2.13" }` (using `@boxd-sh/sdk/web`), `peerDependencies: { "convex": "^1.46.0" }`.
- **Config & Auth (`src/component/convex.config.ts`, `boxd.ts`):**
  - Requires `BOXD_API_KEY: v.string()` (optional `BOXD_BASE_URL`, default `https://boxd.sh:9443`).
  - **Critical Infrastructure Finding (`boxd.ts`):** Convex cloud deployments share outbound egress IPs, and Boxd rate-limits `POST /api/v1/auth/token` per source IP. `@boxd-sh/convex` solves this by exchanging `BOXD_API_KEY` once, caching the token + expiry in a `sessions` component table (`REFRESH_SKEW_MS = 5 * 60_000`), falling back to a still-valid cached token on transient `429`, and refreshing immediately if a cached token returns `UNAUTHENTICATED`. _(Note: `@boxd-sh/sdk@0.3.9` also sends `apiKey` directly as Bearer over TLS / `rawKeyAllowed(baseURL)` before falling back to token exchange on older servers.)_
- **Operational & Safety Strengths (`machines.ts`, `limits.ts`):**
  - **`adopt()` orphan guarantee:** Immediately deletes a freshly created VM if `upsert` into Convex fails so untracked VMs cannot continue billing.
  - **`ready()` error metadata:** If `waitUntilReady` fails after creation, throws `ConvexError({ ...data, machineId })` so callers know the `machineId` to tear down or retry instead of spawning duplicates.
  - **Explicit Convex Limits (`limits.ts`):** Clamps `readyTimeoutMs` to `120s` default / `480s` max, clamps `exec` `timeoutMs` to `540s` default / `570s` max (strictly under Convex's 10-minute action limit), truncates stored logs to `64 KB`/stream (`1 MiB` Convex doc ceiling) and returned logs to `2 MB`/stream (`16 MiB` function return limit).
  - **`exec.ts` Long-Running Limitation:** Runs `boxd.machines.exec()` synchronously (no `streamExec` over `@boxd-sh/sdk/web` grpc-web, and no built-in `spawn`); `exec.ts` docstring explicitly advises running `nohup ... &` + polling for `> 10m` commands.
- **Why Skip Component vs `@boxd-sh/sdk` in Kubik:**
  - Hard `BOXD_API_KEY: v.string()`, no BYOK, no region parameter exposed on component `create` args (`machines.ts:305-325`), no streaming `exec`, and no >10-min background runner.

### 2.4 Blaxel Convex Component Status

- Verified `npm view @blaxel/convex` returns `E404` and npm search confirms Blaxel does **not** publish an official Convex Component. Blaxel integration must continue using `@blaxel/core` inside Kubik's Node adapter.

---

## 3. Deep Dive 2: Daytona (`@daytonaio/sdk@0.241.0`)

- **Primary Sources:** Installed type definitions [`node_modules/@daytonaio/sdk/cjs/Daytona.d.ts`](../../node_modules/@daytonaio/sdk/cjs/Daytona.d.ts), [`Sandbox.d.ts`](../../node_modules/@daytonaio/sdk/cjs/Sandbox.d.ts), [`Process.d.ts`](../../node_modules/@daytonaio/sdk/cjs/Process.d.ts), Kubik's existing adapter [`convex/providers/daytona.ts`](../../convex/providers/daytona.ts), and `https://daytona.io` pricing docs.
- **Runtime & Auth:** Axios + WebSocket client (`"use node"` required in Convex). `new Daytona({ apiKey, apiUrl, target })` or env `DAYTONA_API_KEY` (or `DAYTONA_JWT_TOKEN` + `DAYTONA_ORGANIZATION_ID`), `DAYTONA_API_URL` (default `https://app.daytona.io/api`). Defaults cleanly per client instance (already BYOK-safe in Kubik).
- **Lifecycle & TTL Parameters (`CreateSandboxBaseParams`):**
  - `autoStopInterval`: idle minutes before stop (`0` disables; default `15`, or disabled when pause-capable).
  - `autoPauseInterval`: idle minutes before pause (`0` disables; default `60` on pause-capable classes; **cannot** combine non-zero with `autoStopInterval` and disallowed when `ephemeral: true`).
  - `autoArchiveInterval`: minutes before archive (default 7 days; `0` uses max).
  - `autoDeleteInterval`: minutes after stop (`0` = immediate on stop, negative = disabled). Setting `ephemeral: true` forces `autoDeleteInterval: 0`.
  - **`ttlMinutes`**: Wall-clock hard lifetime in minutes since creation (`0` = disabled) — destroys the sandbox regardless of state (`started`, `stopped`, `paused`, `archived`). **Critical for Week 2 leases:** replace Kubik's fixed `autoStopInterval: 1, autoDeleteInterval: 1` with `ttlMinutes: Math.max(1, Math.ceil(ttlSeconds / 60))` + `ephemeral: true` (or `autoDeleteInterval: 0`) for longer/E2E sandboxes!
  - Additional primitives: `WarmPoolService`, `VolumeService`, `SnapshotService`, `networkBlockAll` / `domainAllowList` / `secrets`, `fork()`.
- **Sync vs Long-Running Async Exec (`Process.d.ts`):**
  - **One-shot sync:** `process.executeCommand(command, cwd, env, timeout)` (`timeout: 0` disables server timeout; HTTP wait follows `timeout`). Returns `{ exitCode, result, artifacts: { stdout, charts } }` (does not separate `stderr` cleanly unless using sessions or temp-file redirection).
  - **Long-running detached (recommended for >10-min E2E):**
    1. `await sandbox.process.createSession(sessionId)`
    2. `const { cmdId } = await sandbox.process.executeSessionCommand(sessionId, { command, runAsync: true }, timeout)`
    3. Poll `getSessionCommand(sessionId, cmdId)` (`exitCode === undefined` while still running) and `getSessionCommandLogs(sessionId, cmdId)` (`{ output, stdout, stderr }` separated streams!) from short Convex actions.
    4. `await sandbox.process.deleteSession(sessionId)` when done.
  - **Guest caveat (`Process.d.ts:56-58`):** Tools like `nproc` / `os.cpus()` inside a sandbox may report host CPU/RAM rather than container allocation; advise E2E runners to pass explicit worker counts (e.g. Playwright `--workers=1` or `--workers=2`).
- **Pricing:** Billed per second: **`$0.0504 / vCPU-hr`**, **`$0.0162 / GiB-hr`**, **`$0.000108 / GiB-hr` disk** (first `5 GiB` free). Default `1 vCPU / 1 GiB` snapshot computes to **`$0.0666/hr`** active (`$0.0000185/s`).

---

## 4. Deep Dive 3: Blaxel (`@blaxel/core@0.3.47`)

- **Primary Sources:** Installed type definitions [`node_modules/@blaxel/core/dist/cjs/types/sandbox/sandbox.d.ts`](../../node_modules/@blaxel/core/dist/cjs/types/sandbox/sandbox.d.ts), [`process/process.d.ts`](../../node_modules/@blaxel/core/dist/cjs/types/sandbox/process/process.d.ts), [`blaxel-sdk` skill](../../../../../.agents/skills/blaxel-sdk/SKILL.md), Kubik's [`convex/providers/blaxel.ts`](../../convex/providers/blaxel.ts), and `https://docs.blaxel.ai`.
- **Runtime & Auth:** Reads `BL_API_KEY` (or `BL_CLIENT_CREDENTIALS`) + `BL_WORKSPACE` (+ optional `BL_REGION`) or `~/.blaxel/config.yaml` via global settings and working-dir `.env`. Inside Convex Node actions with concurrent shared + BYOK calls, Kubik must serialize/restore global Blaxel settings per request (already built in `convex/providers/blaxel.ts`).
- **Lifecycle, Standby & Expiry (`SandboxInstance`):**
  - microVMs suspend to **standby** ~15s after the last request/connection/active-process ends, freezing non-`keepAlive` processes in memory and resuming in **`<25ms`** on demand at **`$0` compute cost during standby**.
  - `TERMINATED` records remain visible for `>= 5m` (`terminatedRetention`), so `get` can return a dead sandbox; always use **`SandboxInstance.createIfNotExists`** or unique Kubik attempt names (`sanitizeSandboxName` — lowercase `[a-z0-9-]`, max `49` chars).
  - **Expiry rules:** Minimums are **`5m`** for `ttl` / `ttl-max-age` (counts from creation, deletes even while active) and **`60s`** for `ttl-idle` (counts standby idle time only, resets on resume); `date` deletes at an ISO 8601 timestamp. Can be updated live without restart via `SandboxInstance.updateTtl(name, ttl)` or `updateLifecycle(name, lifecycle)`.
  - **Deletion safety rule:** Always delete strictly by exact created sandbox name (`SandboxInstance.delete(name)`), **never** iterate `list()` results to delete.
- **Sync vs Long-Running Detached Exec (`SandboxProcess`):**
  - **Edge gateway 120s limit:** Non-streamed `exec({ command, waitForCompletion: true })` hits **`SandboxGatewayError` (HTTP 504)** at **120s** while the remote process keeps running in the VM.
  - **Live streaming (`exec({ waitForCompletion: true, onLog/onStdout/onStderr })`):** Sends periodic keepalives over the same HTTP connection (bounded by Convex's 10-min action limit).
  - **Detached 1-hour+ E2E pattern (ideal for Kubik Week 2):**
    1. Start detached **without** `waitForCompletion`:
       ```ts
       await sandbox.process.exec({
         name: jobName,
         command,
         keepAlive: true, // keeps sandbox from sleeping into standby while tests run
         timeout: 0, // disables the 600s default keepAlive auto-kill
         callbackUrl, // optional signed webhook (`process.exited`, callbackSecret >= 32 chars)
         callbackSecret,
       });
       ```
    2. Track/stream from short Convex actions via `sandbox.process.get(jobName)` (last `64 KB`/stream), `sandbox.process.logs(jobName, "stdout" | "stderr")` (last `4 MB`/stream), `sandbox.process.wait(jobName, { maxWait })` (holds up to `119s` per request or polls every `interval`), or `sandbox.process.stop()` / `kill()`.
- **Operational Gotchas:**
  - Set `envs: [{ name: "SANDBOX_DISABLE_PROCESS_LOGGING", value: "true" }]` to prevent chatty test logs from triggering platform log-export CPU spikes (`process.logs` / SDK streaming still works!).
  - Ports must be declared at creation (`80`, `443`, `8080` reserved); dev servers must bind `0.0.0.0`.
  - ~50% of sandbox memory is reserved for tmpfs; size `memory >= max(memoryGb, vcpu * 2) * 1024` MB.
- **Pricing:** Memory-bundled tiers (`~$0.0000115 / GB-s` active): **2 GB (1 vCPU)** `~$0.0828/hr` (`$0.083/hr` in Kubik's catalog), **4 GB** `~$0.1656/hr`, **32 GB XL** `~$1.3248/hr`; **`$0` active compute during standby**.

---

## 5. Deep Dive 4: InstaBox (`@insforge/instabox-sdk@0.11.0`)

- **Primary Sources:** npm [`@insforge/instabox-sdk@0.11.0`](https://registry.npmjs.org/@insforge/instabox-sdk/-/instabox-sdk-0.11.0.tgz) (`dist/index.d.ts`, `README.md`), [`github.com/InsForge/instabox-convex`](https://github.com/InsForge/instabox-convex), neighbor workflow [`gitg/scripts/orca-vm/instabox-common.ps1`](../../../gitg/scripts/orca-vm/instabox-common.ps1), and `https://instabox.sh` / `https://instacloud.mintlify.site` docs & pricing.
- **Runtime & Auth:**
  - Zero runtime dependencies; uses global `fetch` (works natively in Node, Bun, Deno, Cloudflare Workers, and Convex V8 or Node runtimes).
  - Auth via `X-API-Key: ibk_...` (`INSTABOX_API_KEY`, default `https://api.instabox.sh`) passed in per-call `{ apiKey, apiUrl }` options — **cleanest BYOK isolation** alongside Daytona.
  - Required key scopes: `machines:read`, `machines:write`, `machines:delete` (`images:read`/`write`/`delete` for snapshots). Missing scope throws `InstaboxAuthError` (`403 insufficient_scope`).
- **Critical Adapter Constraints (`dist/index.d.ts`, `README.md`):**
  1. **Security — MUST pass `vault: false` on every `Sandbox.create()` call in Kubik:** Otherwise InstaBox injects all account Vault secrets/files into every booted VM at boot and resume, allowing untrusted run commands to exfiltrate operator secrets! (Confirmed in `README.md:254-260` and `@instabox-sh/convex`.)
  2. **Fixed Spec on `api.instabox.sh`:** Default template `agent-browser` (`4 vCPU`, `8 GiB RAM`, `16 GiB` root + `20 GiB /data`). Passing `vcpus`, `memMiB`, `diskGiB`, or `rootDiskGiB` to `api.instabox.sh` fails with `400 spec_not_allowed` (paid plans use `sandbox.resize({ vcpus, memMiB })` after boot, restarting if running).
  3. **Free-Plan Template & Auto-Suspend Restrictions:** Free keys allow only `agent-browser`, `android`, and `ci` (`universal`, `t3`, `herdr`, `orca` throw `403 template_not_allowed`), and fix `autoSuspendMs` at 30 minutes (passing custom `autoSuspendMs` / `autoSuspendMs: 0` on free throws `403`). On paid plans, `autoSuspendMs` takes `2m–24h` in whole seconds or `0` (manual pause only).
  4. **Retired Lifetime Timeout (`0.6.0+`):** `timeoutMs`, `onTimeout`, and `setTimeout()` were **removed** on `2026-10-20` and throw `InstaboxError` (`code: 'retired_option'`) client-side before sending a request. Use **`archiveMs`** (`60_000`–`86_400_000`, stops & keeps `/data`), `autoSuspendMs` (paid plan pause), and explicit `sandbox.kill()` (sends `X-Confirm-Delete: <sandboxId>`, returns `false` if already absent). Note `@instabox-sh/convex@0.2.1` also declares `deleteAfterSeconds` (`60-86400`) and `maxRunMinutes` (`-1` unlimited) — verify on live `https://api.instabox.sh/v1/openapi.json` before relying on hard auto-delete vs `archiveMs`.
- **Execution, Streaming & Detached 1-Hour+ Jobs (`Commands`):**
  - **Foreground streamed (`commands.run(cmd, { cwd, envs, timeoutMs, onStdout, onStderr, signal })`):**
    - `timeoutMs` supports **`1s–600s` (`600_000 ms`)** (default `60s`; client HTTP deadline is `timeoutMs + 30s`).
    - Setting `onStdout` / `onStderr` switches `Accept: text/event-stream` SSE streaming with separated chunks and removes the `1 MiB`/stream buffered cap.
    - Non-zero exit throws `CommandExitError` (carrying `{ stdout, stderr, exitCode, timedOut, truncated }`; timeout throws with `timedOut: true`, `exitCode: 124`) — Kubik's adapter must catch `CommandExitError` and return normal `ExecResult` when `!err.timedOut`, while classifying `err.timedOut` as `infra` timeout!
  - **Detached unlimited-duration job (`commands.run(cmd, { background: true, cwd, envs })`):**
    - Immediately returns `{ pid, jobId, kill(), wait({ onStdout, timeoutMs, signal }) }`. **No 10-minute limit** — designed for multi-hour builds/E2E suites!
    - Requires `bash`, `util-linux` (`setsid`), and GNU `coreutils` (`stat`, `dd`, `base64`) in the sandbox (present in standard templates; throws `background_unsupported` otherwise). Logs merged stdout+stderr to `~/.instabox/jobs/<jobId>/out`.
    - For Convex actions, store `sandboxId` + `jobId` + `offset` and call `wait()`/`GET` or run the same idempotent chunked reader (`~/.instabox/jobs/<jobId>`) used by `@instabox-sh/convex`.
- **Files, SSH, Desktop & Usage API:**
  - `files.write` / `files.read` / `files.readStream` up to **`5 GiB`** over `/v1/machines/{id}/files`, plus `files.upload(localDir, remoteDir)` / `download()` streaming gzipped tar (`tar`).
  - `sshCredentials(publicKey, { ttlSeconds })` (`1–86400s`), `desktop` + `computerUse` MCP tools, GPU queue (`l4`, `rtx4090`, `rtx5090`, `a100`, `h100`), and **`Sandbox.getUsage(sandboxId)`** (still queryable after `kill()`).
- **Pricing:** Billed per second while running (`$0` compute when paused/stopped, storage billed only). Free tier: `$0/mo`, 1 active `4 vCPU / 8 GiB / 20 GiB` machine, `100 GiB` egress, auto-pauses at `30m`. Paid plans: Pro `$20/mo` (up to `8 vCPU / 16 GiB`, `200 GiB` disk, `1 TiB` egress), Builder `$100/mo` (`16 vCPU / 32 GiB`, `500 GiB` max disk), Team `$500/mo` (`32 vCPU / 64 GiB`); `$0.004/vCPU-hr` listed overage rate + GPUs `$0.59–$3.00/hr`.
- **Kubik Error Taxonomy Mapping (`LIMIT_CODES`, `InstaboxAuthError`, `InstaboxQuotaError`, `InstaboxError`):**
  - Non-zero `CommandExitError` (`!timedOut`) -> `command` failure (`ExecResult.exitCode !== 0`).
  - `InstaboxAuthError` (`401`/`403`, `missing_api_key`), `400`/`404`/`422` (`spec_not_allowed`, `bad_request`, `retired_option`) -> **`setup`**.
  - `InstaboxQuotaError` (`402`/`429`, `credit_exhausted`, `quota_exceeded`, `rate_limited`, `concurrency_limit`), `403 template_not_allowed` (when quota/plan limited — verify whether plan gating should mark `setup` vs `infra`), `InstaboxTimeoutError`, `CommandExitError` with `timedOut: true`, `5xx`, network/abort -> **`infra`**. _(Note: distinguish credential/request `setup` vs billing/capacity `infra` carefully so invalid API keys don't trigger cooldown/retry loops while rate limits and timeouts fail over cleanly.)_

---

## 6. Deep Dive 5: Boxd (`@boxd-sh/sdk@0.3.9`)

- **Primary Sources:** npm `@boxd-sh/sdk@0.3.9`, [`github.com/boxd-sh/sdk`](https://github.com/boxd-sh/sdk/tree/main/typescript/src) (`{client,machines,exec,web,errors,models}.ts`), [`github.com/azin-tech/boxd-convex`](https://github.com/azin-tech/boxd-convex), and `https://docs.boxd.sh` / `https://boxd.sh` pricing docs.
- **Runtime & Dual Transports:**
  - **`@boxd-sh/sdk` (Node.js):** Uses `@grpc/grpc-js` + `@bufbuild/protobuf` against `https://boxd.sh:9443`. Supports **full-duplex `streamExec()`** (`ExecStream` with separate async iterables `stdout` & `stderr`, interactive `write()`, `end()`, `resize()`, and `close()` that sends `SIGTERM -> SIGKILL` to the remote process group). Requires `"use node"`.
  - **`@boxd-sh/sdk/web` (V8/Edge fallback):** Uses `grpc-web` over `fetch` with zero Node built-ins. Supports unary/half-duplex `exec()` (returns buffered separated `stdout`/`stderr`, optional `encoding: "buffer"`), files, snapshots, and lifecycle, but **`streamExec()` throws** because `grpc-web` cannot bidi-stream.
- **Auth & Multi-Region:**
  - `new Boxd({ apiKey, region, baseURL, timeout, maxRetries })` reads `BOXD_API_KEY` (`bxd_...`), `BOXD_TOKEN`, `BOXD_REGION` (`fra` -> `<machine>.boxd.sh`, `nyc` -> `<machine>.nyc.boxd.sh`), `BOXD_BASE_URL` (also supports self-hosting via `github.com/boxd-sh/self-host`).
  - Supports clean per-call BYOK credentials, **with one Convex caveat:** if an older/non-TLS exchange falls back to `POST /api/v1/auth/token`, Boxd rate-limits token exchange per egress IP (`boxd-convex/src/component/boxd.ts`); shared-key deployments should test latency/rate-limit headroom with `@boxd-sh/sdk@0.3.9` directly over TLS (`rawKeyAllowed`).
- **Lifecycle & Native Wall-Clock TTL (`machines.ts`, `models.ts`):**
  - Sizes: `1 vCPU / 4G`, `2 vCPU / 8G` (**default**, `100 GB` CoW disk), `4 vCPU / 16G`, `8 vCPU / 32G` (`config: { vcpu, memory, autoSuspendTimeout, autoDestroyTimeout, ssh, idleIgnoreOutbound }`). Supports `os: "windows"` as well as Linux, and immutable `isolated: true` (no metadata endpoint / no in-VM CLI — **pass `isolated: true` when running untrusted multi-tenant workloads** if outbound east-west isolation is wanted).
  - **Mandatory readiness step:** Always call `await boxd.machines.waitUntilReady(machine.id, { timeout })` after `create()` before `exec()`.
  - **Strongest native wall-clock TTL:**
    - `deleteAfter` (seconds from creation, written atomically with VM creation) and `deleteAfterCron` (UTC cron) are enforced by the **control plane**, so they **keep ticking even while paused/hibernated**.
    - Live renewal: `boxd.machines.setDeleteAfter(id, seconds)` / `setDeleteAfterCron(id, cron)` + `setAutoSuspendTimeout(id, seconds)` enable lease-heartbeat extension during multi-hour E2E runs!
  - Full state machine: `pause`/`resume` (RAM suspend), `hibernate`/`wake` (disk suspend, `$0` RAM/CPU), `stop`/`start`, `fork` (`<200ms`), `snapshots`, `disks`, `proxies`/`ports`, `fs`/`files`.
- **Execution & 1-Hour+ Detached Job Gap (`machines.ts`, `exec.ts`):**
  - **`exec(id, { command, cwd, env, timeout, encoding })`:** Returns `{ stdout, stderr, exitCode, success }` cleanly; retries automatically when the VM guest agent is transiently unreachable (`agentUnreachable`) within `timeout`. Non-zero `exitCode` resolves normally with `success: false`.
  - **`streamExec(id, { command, ... })`:** Gives live separated `stdout` & `stderr` streams (`ExecStream`) in Node actions (`@boxd-sh/sdk`), and cancelling via `stream.close()` kills the remote process group (`SIGTERM` -> `SIGKILL`).
  - **>10-minute / 1-hour E2E gap:** Neither `@boxd-sh/sdk` nor `@boxd-sh/convex` ships a built-in detached background job API (`exec` holds the gRPC stream open and cuts idle-output commands at `30m`). Therefore, in Convex (where Node actions cap at `10m`), Kubik's detached session executor on Boxd must wrap long commands with a lightweight guest job runner (`setsid bash -c ... > /tmp/.kubik-jobs/<id>/out 2>/tmp/.kubik-jobs/<id>/err` + exit code file) and poll byte offsets/status via short `exec()` calls (identical in principle to InstaBox's `spawn` + `jobStatus`, cleanly separated into `stdout`/`stderr` files).
- **Pricing & Exact Metering:**
  - Active-usage per-second metering (not full reserved CPU): **`$0.047 / active vCPU-hr`**, **`$0.014 / active GiB-hr`**, **`$0.000096 / GiB-hr` CoW written disk**. Default `2 vCPU / 8 GiB` VM typically costs **`~$0.04–$0.22/hr`** running (`~$0.206/hr` at 100% allocated baseline if estimated conservatively, much less under realistic 10–30% active CPU usage) and drops compute+RAM to **`$0` when hibernated**.
  - **`await boxd.machines.usage(id)`** returns exact `{ costMicro, currency, rates, runningSeconds, ... }` even after the machine is destroyed!
- **Kubik Error Taxonomy Mapping (`errors.ts`):**
  - `exec()` exit `!== 0` -> **`command`** (not thrown by SDK).
  - `AuthenticationError`, `PermissionDeniedError`, `NotFoundError`, `GrpcStatus.INVALID_ARGUMENT` / `ALREADY_EXISTS` / `FAILED_PRECONDITION` (`400`/`401`/`403`/`404`/`409` config errors) -> **`setup`**.
  - `APIConnectionError`, `APIStatusError` (`GrpcStatus.UNAVAILABLE` / `RESOURCE_EXHAUSTED` / `DEADLINE_EXCEEDED` / `INTERNAL` / `ABORTED` / `429` / `5xx`), timeout errors -> **`infra`**.

---

## 7. Blueprint for Kubik: Adding InstaBox & Boxd + 1-Hour+ Sessions

### Phase A: Add `instabox` and `boxd` as First-Class Providers (Fits Existing Seam)

1. **Extend `ProviderId` & Catalog (`convex/providers/adapter.ts`, `convex/validators.ts`, `convex/providers/registry.ts`, `convex/providers/nodeRegistry.ts`, `convex/convex.config.ts`):**
   - Add `"instabox"` and `"boxd"` to `ProviderId` and `PROVIDER_CATALOG` (plus `INSTABOX_API_KEY`, `INSTABOX_API_URL`, `BOXD_API_KEY`, `BOXD_REGION`, `BOXD_BASE_URL` optional validators in `convex/convex.config.ts` and `.env.convex.example`).
   - Add optional BYOK fields in `src/lib/byok.ts`, `src/components/ByokDrawer.tsx`, `convex/byok.ts`, and `redactByokSecrets()` / `src/lib/sentry.ts` (`ibk_*` and `bxd_*` secret scrubbing!).
2. **Implement Node Adapters:**
   - **`convex/providers/instabox.ts`** wrapping `@insforge/instabox-sdk`: always pass `{ vault: false, apiKey }` on `Sandbox.create()`, `archiveMs` matched to run timeout (`>= 60_000`), `commands.run(..., { onStdout, onStderr, timeoutMs })` (and `signal: AbortController.signal`), catching `CommandExitError` so `!timedOut` maps cleanly to `ExecResult` and `killByRef` calls `Sandbox.kill(ref, { apiKey })`.
   - **`convex/providers/boxd.ts`** wrapping `@boxd-sh/sdk`: pass `{ apiKey, region, maxRetries: 1 }`, `config: { vcpu: 2, memory: "8G", ssh: false, autoDestroyTimeout: ... }`, `deleteAfter: Math.max(60, timeoutSeconds + 60)`, call `waitUntilReady(machine.id)`, execute with `streamExec()` in `"use node"` (forwarding `stdout`/`stderr` byte chunks via `TextDecoder` with `{ stream: true }`), `stream.close()` on abort/kill, and `boxd.machines.delete(ref)` on teardown (treating `NotFoundError` / `GrpcStatus.NOT_FOUND` as idempotent success).

### Phase B: Extend Seam for 1-Hour+ Stateful E2E Sessions (`kubik.sessions` for Week 2)

To support workflows like `gitg`'s [60-minute `luxor-verify.ts`](../../../gitg/scripts/orca-vm/luxor-verify.ts) cleanly inside Convex's 10-minute Node action limit:

| Capability                             | Daytona (`@daytonaio/sdk`)                                                  | Blaxel (`@blaxel/core`)                                                                | InstaBox (`@insforge/instabox-sdk`)                                                        | Boxd (`@boxd-sh/sdk`)                                                           |
| -------------------------------------- | --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------- |
| **Session Boot TTL (`maxDurationMs`)** | `ttlMinutes: Math.ceil(ms/60_000)` + optional `autoPauseInterval`           | `ttl` / `ttl-max-age` (`>= "5m"`) + optional `ttl-idle` (`>= "60s"`), live `updateTtl` | `archiveMs` (`60s–24h`) + `autoSuspendMs` (paid plan; keep `0` or default `30m` carefully) | `deleteAfter: Math.ceil(ms/1000)` + `autoSuspendTimeout`, live `setDeleteAfter` |
| **Detached >10m Start**                | `process.createSession` + `executeSessionCommand(..., { runAsync: true })`  | `process.exec({ name, keepAlive: true, timeout: 0, callbackUrl })`                     | `commands.run(cmd, { background: true })`                                                  | Guest `setsid` + separated `/tmp/.kubik-jobs/<id>/{out,err,exit}` runner        |
| **Incremental Log Poll / Status**      | `getSessionCommand` + `getSessionCommandLogs` (separated `stdout`/`stderr`) | `process.get` + `process.logs(name, "stdout"\|"stderr")` / webhooks                    | Job offset reader (port `@instabox-sh/convex` `readScript`+`wholeUtf8`)                    | Offset reader via short `exec()` (`dd`+`base64`+exit file)                      |
| **Artifact / Repo Transfer**           | `fs.uploadFile` / `downloadFile`                                            | `fs.writeBinary` + `unzip` / archive                                                   | Native `files.write` (stream up to `5 GiB`) / `readStream` / `upload` / `download`         | `machines.files` / `fs`                                                         |
| **Exact Billing Settlement**           | Estimated rate * duration                                                   | Estimated tier rate * active time                                                      | `Sandbox.getUsage(sandboxId)` post-kill                                                    | `boxd.machines.usage(id)` (`costMicro`) post-delete                             |

---

## 8. Open Unknowns & Verification Before Implementation

The following items must be checked experimentally against live deployments or OpenAPI/bundler targets before enabling `instabox` / `boxd` in production:

1. **InstaBox exact RAM overage unit rate & API `deleteAfterSeconds` parity:** `instabox.sh` pricing docs clearly specify per-second billing and `$0.004/vCPU-hr` overage plus GPU rates, while `@instabox-sh/convex@0.2.1` exposes `deleteAfterSeconds`/`maxRunMinutes` even though `@insforge/instabox-sdk@0.11.0` retired `timeoutMs`. Check `https://api.instabox.sh/v1/openapi.json` and dashboard billing docs for exact RAM GiB-hr pricing and hard-delete vs `archiveMs` fields.
2. **`@boxd-sh/sdk@0.3.9` (`@grpc/grpc-js`) in Convex `"use node"` bundle:** Confirm `@grpc/grpc-js` bundles and passes Convex's external/module size checks smoothly in Kubik's Node actions (with `@boxd-sh/sdk/web` `exec()` as an instant fallback if native/HTTP2 grpc-js shows cold-start or bundling issues, noting `@boxd-sh/sdk/web` drops bidi `streamExec()`).
3. **Boxd `/api/v1/auth/token` vs raw Bearer key on production cluster:** Verify against `https://boxd.sh:9443` whether `new Boxd({ apiKey })` sends `bxd_...` directly without hitting `/api/v1/auth/token` IP rate limits from shared Convex egress IPs (otherwise port `@boxd-sh/convex`'s `sessions` token cache for shared-key mode while keeping BYOK in memory).

---

## 9. Primary Sources Cited

1. **Convex Sandbox Components Ecosystem:** `https://www.convex.dev/components?category=sandbox`, [`node_modules/convex/docs/production/state/limits.mdx`](../../node_modules/convex/docs/production/state/limits.mdx) (`10 min` Node action ceiling, `64` concurrent Node actions on S16), [`.scratch/week1-mvp/research/convex-components.md`](../../.scratch/week1-mvp/research/convex-components.md).
2. **Daytona:** Installed [`node_modules/@daytonaio/sdk/cjs/Daytona.d.ts`](../../node_modules/@daytonaio/sdk/cjs/Daytona.d.ts), [`Sandbox.d.ts`](../../node_modules/@daytonaio/sdk/cjs/Sandbox.d.ts), [`Process.d.ts`](../../node_modules/@daytonaio/sdk/cjs/Process.d.ts) (`@daytonaio/sdk@0.241.0`); `npm view @daytona/convex@2.2.0`; `https://github.com/daytona/integrations/tree/main/packages/convex`; `https://daytona.io` pricing & Convex guide.
3. **Blaxel:** Installed [`node_modules/@blaxel/core/dist/cjs/types/sandbox/sandbox.d.ts`](../../node_modules/@blaxel/core/dist/cjs/types/sandbox/sandbox.d.ts), [`process/process.d.ts`](../../node_modules/@blaxel/core/dist/cjs/types/sandbox/process/process.d.ts) (`@blaxel/core@0.3.47`); `npm view @blaxel/convex` (`E404`); [`blaxel-sdk` skill](../../../../../.agents/skills/blaxel-sdk/SKILL.md); `https://docs.blaxel.ai` & `https://blaxel.ai`.
4. **InstaBox:** `npm view @insforge/instabox-sdk@0.11.0` & extracted tarball `dist/index.d.ts`, `README.md`; `npm view @instabox-sh/convex@0.2.1` & [`github.com/InsForge/instabox-convex`](https://github.com/InsForge/instabox-convex) (`src/client/index.ts`, `src/component/{convex.config.ts,lifecycle.ts,exec.ts}`); [`gitg/scripts/orca-vm/instabox-common.ps1`](../../../gitg/scripts/orca-vm/instabox-common.ps1); `https://instabox.sh` & `https://instacloud.mintlify.site`.
5. **Boxd:** `npm view @boxd-sh/sdk@0.3.9` & [`github.com/boxd-sh/sdk/tree/main/typescript/src`](https://github.com/boxd-sh/sdk/tree/main/typescript/src) (`client.ts`, `machines.ts`, `exec.ts`, `web.ts`, `errors.ts`, `models.ts`); `npm view @boxd-sh/convex@0.1.1` & [`github.com/azin-tech/boxd-convex`](https://github.com/azin-tech/boxd-convex) (`README.md`, `src/client/index.ts`, `src/component/{convex.config.ts,boxd.ts,machines.ts,exec.ts,limits.ts}`); `https://docs.boxd.sh` & `https://boxd.sh`.
