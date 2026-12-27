# Vercel Sandbox Research (Candidate Provider)

- **Scope:** Evaluate Vercel Sandbox (`@vercel/sandbox`) as a candidate Kubik Provider against `SandboxProviderAdapter` (`packages/sdk/src/providers/adapter.ts`) and `docs/agents/adding-a-provider.md`: authentication and BYOK shape, sizing and pricing, images and guest tools, foreground and detached execution, dynamic preview ports, file I/O and archives, TTL and persistence, and Convex `"use node"` bundling.
- **Sources:** `@vercel/sandbox@5.4.1` npm package (`npm pack`, cited as `sdk:<relative-path>:<line>`), Vercel official documentation ([Overview](https://vercel.com/docs/sandbox), [Concepts](https://vercel.com/docs/sandbox/concepts), [Pricing and Quotas](https://vercel.com/docs/sandbox/pricing), [Authentication](https://vercel.com/docs/sandbox/concepts/authentication), [Images](https://vercel.com/docs/sandbox/concepts/images), [Legacy Runtimes](https://vercel.com/docs/sandbox/concepts/runtimes), [Persistence](https://vercel.com/docs/sandbox/concepts/persistent-sandboxes), [Security](https://vercel.com/docs/sandbox/concepts/security), [Tags](https://vercel.com/docs/sandbox/concepts/tags), [Expose a Port](https://vercel.com/docs/sandbox/examples/expose-a-port), [Long-Running Tasks](https://vercel.com/docs/sandbox/examples/execute-long-running-tasks), [Stop a Sandbox](https://vercel.com/docs/sandbox/examples/stop-a-sandbox), [JS SDK Reference](https://vercel.com/docs/sandbox/sdk/javascript), [Token Formats Changelog](https://vercel.com/changelog/new-token-formats-and-secret-scanning)), upstream Dockerfiles ([`images/universal/Dockerfile`](https://raw.githubusercontent.com/vercel/sandbox/main/images/universal/Dockerfile), [`images/ubuntu/Dockerfile`](https://raw.githubusercontent.com/vercel/sandbox/main/images/ubuntu/Dockerfile)), and `convex@1.51.2` bundler config (`node_modules/convex/dist/cjs/bundler/debugBundle.js`).
- **Live probe:** Run on 2026-12-27 in `iad1` on a Hobby team; see [Live Probe Results (2026-12-27)](#live-probe-results-2026-12-27). Behaviors that only the SDK source or docs establish stay marked **Needs live probe** where the probe did not cover them.
- **Date inspected:** 2026-12-27

---

## Summary

| #   | Question                           | Answer                                                                                                                                                                                                                                    | Confidence                                                        |
| --- | ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------- |
| 1   | Auth & BYOK shape                  | Requires 3 explicit fields outside Vercel (`token`, `teamId`, `projectId`); per-call (no global state). New token prefixes: `vcp_`, `vci_`, `vca_`, `vcr_`, `vck_`.                                                                       | Confirmed by SDK source + official docs                           |
| 2   | Sizing, pricing & usage API        | Fixed 2 GB RAM per vCPU (1 or even 2..32 vCPUs). Covers `small`..`large` on Hobby, `small`..`xlarge` on Pro. `active-cpu` billing (`$0.128`/vCPU-hr + `$0.0212`/GB-hr in `iad1`). No USD billing API; raw stop-time meters exist.         | Confirmed by SDK source + official docs; meter lag needs probe    |
| 3   | Images, runtimes & guest tools     | Legacy `runtime` removed in v5. Default image is `vcr.vercel.com/vercel/sandbox/universal:latest` (Ubuntu 26.04). Custom images must live in Vercel Container Registry (VCR), not arbitrary public OCI registries -> `provider-template`. | Confirmed by SDK source + official docs; tools need live probe    |
| 4   | Exec, timeouts & detached commands | Foreground `runCommand` streams NDJSON with native `timeoutMs` (`SIGKILL`). `getCommand(cmdId)` reconnects across actions, but `logs()` has no byte-offset or `maxBytes` slice -> reuse Boxd detached scripts or hybrid file polling.     | Confirmed by SDK source + official docs; survival needs probe     |
| 5   | Dynamic preview URLs (`ports`)     | `domain(port)` requires a registered port, but `sandbox.update({ ports })` dynamically replaces the active session's port list (up to 15 ports, public `.vercel.run` HTTPS only, no signed TTL).                                          | Confirmed by SDK source + official docs; live routing needs probe |
| 6   | File I/O & archives                | `writeFiles` uploads tar.gz with `extractDir: "/"` (binary-safe, `/tmp` supported); `readFileToBuffer` streams raw bytes. No documented MB cap; pre-probe size before read.                                                               | Confirmed by SDK source + official docs; 25 MiB cap needs probe   |
| 7   | TTL, lifetime & persistence        | Default 5 min; max 45 min (Hobby) or 24 h (Pro/Enterprise). `persistent` defaults to `true` (billed snapshots!). Must pass `persistent: false` on create; `stop()` halts compute without snapshotting while keeping usage readable 14 d.  | Confirmed by SDK source + official docs                           |
| 8   | Convex `"use node"` bundling       | Bundles with 0 errors/warnings; no native addons or WASM; `engines.node >= 22.19.0`. Output is 3.25 MB (driven by `zod` + `undici`). No `externalPackages` needed; `APIError` does not set `this.name`.                                   | Confirmed by local bundle; Convex runtime init needs live push    |

---

## Q1. Authentication and BYOK Shape

**Answer: outside Vercel (including Convex `"use node"` actions and standalone Kubik), `@vercel/sandbox@5.4.1` requires three explicit credential fields (`token`, `teamId`, `projectId`) passed per call, with no process-global credential mutation.** **Confidence: confirmed by SDK source and official docs.**

### Required credentials outside Vercel

- **SDK credential resolution (`sdk:dist/utils/get-credentials.js:87-122`):** `getCredentials(params)` checks explicit parameters first via `getCredentialsFromParams()`, then falls back to `@vercel/oidc` (`VERCEL_OIDC_TOKEN`), then environment variables (`VERCEL_TOKEN`, `VERCEL_ORG_ID` or `VERCEL_TEAM_ID`, and `VERCEL_PROJECT_ID`, read in `sdk:dist/auth/environment.js:6-12`), and finally interactive CLI device login when `NODE_ENV !== "production"` and stdio is a TTY (`sdk:dist/utils/dev-credentials.js:9-11`).
- **All-or-nothing parameter rule (`sdk:dist/utils/get-credentials.js:104-122`):** If any one of `token`, `teamId`, or `projectId` is passed in `params`, all three are required (unless a custom `getAuthHeaders` function replaces `token`). Passing only `token` (even an OIDC JWT) throws `Error("Missing credentials parameters to access the Vercel API: teamId, projectId")`.
- **Why OIDC is not viable for Kubik:** Vercel OIDC tokens are automatically rotated only inside Vercel Functions/Deployments; local development tokens pulled via `vercel env pull` expire after 12 hours ([Authentication](https://vercel.com/docs/sandbox/concepts/authentication#vercel-oidc-token-recommended)). Convex actions and standalone Kubik clients run outside Vercel, so Kubik must authenticate with an access token plus `teamId` (`team_...`) and `projectId` (`prj_...`) ([Authentication, Access tokens](https://vercel.com/docs/sandbox/concepts/authentication#access-tokens)).

### Per-call isolation and endpoint pinning

- **No global SDK state:** Every static entry point (`Sandbox.create`, `Sandbox.get`, `Sandbox.list`, `Sandbox.fork`) constructs a fresh `APIClient` bound to the `token`, `teamId`, and optional `baseUrl` passed in `params` (`sdk:dist/sandbox.js:373-381`, `:491-499`). Handles keep their own `_client` instance.
- **Pin `baseUrl` explicitly:** `resolveBaseUrl()` reads `process.env.VERCEL_SANDBOX_API_URL` whenever `params.baseUrl` is omitted (`sdk:dist/api-client/base-client.js:11`, `:19-20`). Passing `baseUrl: "https://api.vercel.com"` explicitly in Kubik's adapter prevents environment variables from redirecting a BYOK token, matching Kubik's Luxor/Boxd pattern.
- **Avoid `@workflow/serde` lazy fallback:** Instance methods call `ensureClient()`, which only calls `getCredentials()` (reading env/OIDC) if `_client` is `null` (`sdk:dist/sandbox.js:60-68`). Instances created via `Sandbox.create()` or `Sandbox.get()` always receive a non-null `client`, so env credentials are never consulted after construction.
- **JWT token refresh behavior:** If a caller passes a 3-part JWT containing `owner_id` as `token`, `APIClient` detects it via `decodeUnverifiedToken()` (`sdk:dist/api-client/api-client.js:79-91`, `:105-110`) and silently tries `getVercelOidcToken()` when within 300 s of expiry (swallowing errors). With standard Vercel access tokens, `isJwtToken` stays `false`.

### Kubik BYOK header and env design

- **BYOK headers (3 required):** Unlike single-key Providers (Daytona, InstaBox, Luxor) or 2-header Blaxel (`X-Kubik-Blaxel-Key` + `X-Kubik-Blaxel-Workspace`), Vercel Sandbox needs **3 required BYOK headers**:
  - `X-Kubik-Vercel-Token` (or `X-Kubik-Vercel-Key`)
  - `X-Kubik-Vercel-Team-Id`
  - `X-Kubik-Vercel-Project-Id`
- **Env vars:** In Convex (`convex/convex.config.ts`) and standalone (`packages/sdk/src/providers/env.ts`), avoid colliding with Vercel CLI/deploy tokens if users already have `VERCEL_TOKEN` set for deploys, or support explicit `VERCEL_SANDBOX_TOKEN` / `VERCEL_TOKEN`, `VERCEL_TEAM_ID` / `VERCEL_ORG_ID`, and `VERCEL_PROJECT_ID` (confirming naming conventions across `packages/sdk`, `convex/http.ts`, `packages/mcp`, and `workers/mcp`).
- **Token prefix patterns for redaction:** On 2026-02-09 Vercel introduced prefixed credentials for secret scanning ([Token Formats Changelog](https://vercel.com/changelog/new-token-formats-and-secret-scanning)):
  - `vcp_` (Vercel personal access tokens)
  - `vci_` (Vercel integration tokens)
  - `vca_` (Vercel app access tokens)
  - `vcr_` (Vercel app refresh tokens)
  - `vck_` (Vercel API keys)
- **Redaction caveat:** Older pre-2026 Vercel personal access tokens have no prefix (plain alphanumeric strings), and `team_...` / `prj_...` IDs are non-secret identifiers but may still be sensitive in BYOK headers. Add `(?:vcp|vci|vca|vcr|vck)_[A-Za-z0-9]{20,}` to all four synced prefix regexes (`convex/http.ts`, `convex/providers/sentry.ts`, `src/lib/sentry.ts`, `packages/mcp/src/redact.ts`) plus `packages/sdk/src/providers/adapter.ts` (`redactPreviewErrorText`), and add the three credential field names to the JSON field-name redaction rule and `collectServerSecrets()`.

---

## Q2. Sizing, Pricing, and Usage Settlement

**Answer: Vercel Sandbox uses a fixed 2 GB RAM per vCPU ratio, covers `small`/`medium`/`large` on Hobby and `small`/`medium`/`large`/`xlarge` on Pro, and bills `active-cpu` plus allocated memory (1-minute minimum). There is no dollar billing endpoint, but stopped sessions expose raw CPU and wall-clock meters.** **Confidence: confirmed by SDK source and official docs; meter population timing needs live probe.**

### Resource sizing (`sizeTable`)

- **Fixed CPU-to-RAM ratio:** `Sandbox.create({ resources: { vcpus } })` accepts `vcpus` only; Vercel automatically allocates **2048 MB (2 GB) of RAM per vCPU** (`sdk:dist/sandbox.d.ts:62-68`, `sdk:dist/sandbox.js:1126`, [Pricing, Provisioned Memory](https://vercel.com/docs/sandbox/pricing#provisioned-memory)).
- **Allowed vCPU steps:** `1` or an even number between `2` and `32`, capped by plan ([Pricing, Active CPU](https://vercel.com/docs/sandbox/pricing#active-cpu), [Resource limits](https://vercel.com/docs/sandbox/pricing#resource-limits)):
  - **Hobby:** up to **4 vCPUs / 8 GB RAM**, 64 GB ephemeral NVMe disk
  - **Pro:** up to **8 vCPUs / 16 GB RAM**, 64 GB ephemeral NVMe disk
  - **Enterprise:** up to **32 vCPUs / 64 GB RAM**, 64 GB ephemeral NVMe disk
  - **Default when omitted:** **2 vCPUs / 4 GB RAM** ([Pricing, Active CPU](https://vercel.com/docs/sandbox/pricing#active-cpu)).
- **Mapping to Kubik `SANDBOX_SIZE_MINIMUMS` (`packages/sdk/src/types.ts:19-26`):**

  | Kubik size | Minimum (`vcpu` / `memoryGb`) | Vercel `resources.vcpus`           | Provisioned    | Worst-case `iad1` hourly USD | Plan required             |
  | ---------- | ----------------------------- | ---------------------------------- | -------------- | ---------------------------- | ------------------------- |
  | `default`  | (no size)                     | `2` (or `1` if pinned to smallest) | 2 vCPU / 4 GB  | `$0.3408` (at 2 vCPU)        | Hobby / Pro               |
  | `small`    | 1 / 2                         | `1`                                | 1 vCPU / 2 GB  | `$0.1704`                    | Hobby / Pro               |
  | `medium`   | 2 / 4                         | `2`                                | 2 vCPU / 4 GB  | `$0.3408`                    | Hobby / Pro               |
  | `large`    | 4 / 8                         | `4`                                | 4 vCPU / 8 GB  | `$0.6816`                    | Hobby / Pro               |
  | `xlarge`   | 8 / 16                        | `8`                                | 8 vCPU / 16 GB | `$1.3632`                    | **Pro / Enterprise only** |

  _Note:_ Per `docs/agents/adding-a-provider.md`, do not enter these into `catalog.ts` until `scripts/probe-sizes.ts` measures each step live on the target plan. If Kubik's shared key is on Hobby (or Pro Trial), omit `xlarge` from `sizeTable.sizes` or verify that Hobby's rejection of `vcpus: 8` classifies as `infra` via `reclassifySizeRejection()` so failover moves to another Provider.

### Pricing and billing model (`iad1` default region)

From [Pricing and Quotas](https://vercel.com/docs/sandbox/pricing):

| Metric             | Hobby (included/mo) | Pro on-demand (`iad1`)           | Enterprise on-demand (`iad1`)   |
| ------------------ | ------------------- | -------------------------------- | ------------------------------- |
| Active CPU         | 5 hours             | `$0.128` / vCPU-hour             | `$0.128` / vCPU-hour            |
| Provisioned Memory | 420 GB-hours        | `$0.0212` / GB-hour (1-min min)  | `$0.0212` / GB-hour (1-min min) |
| Sandbox Creations  | 5,000               | `$0.60` / 1M (`$0.0000006` each) | `$0.60` / 1M                    |
| Data Transfer      | 20 GB               | Included in Flat Rate CDN        | `$0.15` / GB                    |
| Snapshot Storage   | 15 GB (lifetime)    | `$0.08` / GB-month               | `$0.08` / GB-month              |

- **Billing model:** `billingModel: "active-cpu"` (`vcpuHourUsd: 0.128`, `gbHourUsd: 0.0212` in `iad1`). Idle wait (network/LLM I/O) pauses Active CPU billing while Provisioned Memory continues to bill in **1-minute minimum increments** ([Pricing, Provisioned Memory](https://vercel.com/docs/sandbox/pricing#provisioned-memory)). Worst-case hourly price per vCPU at 100% CPU utilization is `$0.128 + 2 * $0.0212 = $0.1704`.
- **Regional variance:** `iad1`, `cle1`, and `pdx1` share the lowest compute rate (`$0.128`/hr CPU, `$0.0212`/GB-hr RAM), whereas `fra1` is `$0.184`/`$0.0304`, `hnd1` is `$0.202`/`$0.0334`, and `gru1` is `$0.221`/`$0.0366` ([Regional pricing](https://vercel.com/docs/sandbox/pricing#regional-pricing)). Pin `region: "iad1"` (the SDK default, `sdk:dist/constants.d.ts:19`) so catalog estimates align with actual invoices.
- **Hobby & Pro Trial quotas:** Once Hobby or Pro Trial hits any monthly allotment, new `Sandbox.create()` calls return **HTTP 402** and pause until the next billing cycle ([Pricing](https://vercel.com/docs/sandbox/pricing)). Pro usage draws from the team's `$20`/month credit first.
- **Concurrency & rate limits ([Quotas and limits](https://vercel.com/docs/sandbox/pricing#quotas-and-limits)):**
  - Concurrent sandboxes: **10** (Hobby), **10,000** (Pro/Enterprise).
  - Dynamic vCPU allocation rate: **20 -> 40 vCPUs/min** (Hobby); **150 -> 5,000 vCPUs/min** (Pro/Enterprise, +500/min ramp).
  - Control plane API: **1,000 req/min** (Hobby), **10,000 req/min** (Pro), **100,000 req/min** (Enterprise).
  - Deletion quota: **20 req/sec** per team on all plans.

### Cost settlement (`getUsageByRef`)

- **No USD billing API:** Neither `@vercel/sandbox@5.4.1` nor the Sandbox REST endpoints return a billed USD amount or billing status enum (unlike Luxor's `getSessionCost()`).
- **Raw meters on stopped sessions:** Once a session stops, `StopSessionResponse` and `GET /v2/sandboxes/:name` expose (`sdk:dist/api-client/validators.js:97-105`, `:203-206`, `sdk:dist/sandbox.js:149-156`, `:253-260`, [JS SDK Reference](https://vercel.com/docs/sandbox/sdk/javascript#activecpuusagems)):
  - `session.activeCpuDurationMs` / `sandbox.activeCpuUsageMs` / `sandbox.totalActiveCpuDurationMs`
  - `session.duration` / `sandbox.totalDurationMs` (wall-clock ms)
  - `session.vcpus`, `session.memory` (MB), `session.region`
  - `session.networkTransfer` (`{ ingress, egress }` bytes, usage metric rather than billable-only transfer)
- **Implications for `ProviderUsageSummary`:**
  - `getUsageByRef(sandboxRef, creds)` can call `Sandbox.get({ name: sandboxRef, resume: false, ...creds })`, return `null` while `session.status` is not terminal or `activeCpuDurationMs === undefined`, and once populated compute `vcpuSeconds = activeCpuDurationMs / 1000`, `runningSeconds = duration / 1000`, `memGiBSeconds = (memory / 1024) * Math.max(60, Math.ceil(runningSeconds / 60) * 60)` (reflecting the 1-minute memory minimum), and regional list-price USD for `session.region`.
  - Because list-price computation cannot observe Hobby free quotas, Pro credits, Enterprise discounts, or billable egress, set `exact: false` (or confirm whether Kubik wants `exact: false` for meter-derived estimates).
  - **Lifecycle dependency:** Calling `sandbox.delete()` removes the sandbox immediately so a subsequent `getUsageByRef` returns 404. Using `persistent: false` + `sandbox.stop()` keeps the stopped sandbox metadata readable for up to 14 days at `$0` storage cost (see Q7). **Needs live probe:** confirm whether `activeCpuDurationMs` and `duration` are populated synchronously in `stop()`'s response or lag behind close.

---

## Q3. Images, Runtimes, and Guest Tools (`imageKind`)

**Answer: `@vercel/sandbox@5.x` removed legacy `runtime` options completely and boots exclusively from Vercel Container Registry (VCR) images. Arbitrary public OCI registries (Docker Hub, GHCR) are not supported at runtime, so Kubik must declare `imageKind: "provider-template"`.** **Confidence: confirmed by SDK source and official docs; required guest tool flags need live probe.**

### Runtimes and Managed Images

- **Legacy runtimes removed in v5:** `node22`, `node24`, `node26`, and `python3.13` are deprecated; `@vercel/sandbox@5.4.1` no longer accepts a `runtime` field on `Sandbox.create()` ([Legacy Runtimes](https://vercel.com/docs/sandbox/concepts/runtimes), `sdk:dist/sandbox.d.ts:238-262`).
- **Default image:** Omitting `image` boots `vcr.vercel.com/vercel/sandbox/universal:latest` (`sdk:dist/sandbox.d.ts:242-246`, `sdk:README.md:201-206`), built from `ubuntu:26.04` (`images/ubuntu/Dockerfile` -> `images/universal/Dockerfile`). It runs as user `ubuntu` with passwordless `sudo`, `HOME=/vercel`, `WORKDIR=/vercel`, `SHELL=/bin/bash`, and preinstalls **Node.js 24 LTS**, **Bun**, **Python 3.14**, `pnpm`, `pip`, `uv`, `git`, `gh`, `curl`, `jq`, `ripgrep`, `procps`, and coding agents (`claude`, `codex`, `opencode`, `pi`, `vercel`).
- **Other Vercel Managed Images (`sdk:dist/constants.d.ts:7`, [Images](https://vercel.com/docs/sandbox/concepts/images#vercel-managed-images)):**
  - `vercel/sandbox/universal` (`amd64`, `arm64`)
  - `vercel/sandbox/node:22`, `node:24`, `node:26` (`amd64`, `arm64`)
  - `vercel/sandbox/python:3.14`, `python:3.15` (`amd64`, `arm64`)
  - `vercel/sandbox/ubuntu` (`amd64`, `arm64`, minimal Ubuntu 26.04 + `sudo`)
  - `vercel/sandbox/arch` (`amd64`)
  - Amazon Linux 2023 equivalents: `vercel/sandbox/node:al-22|24|26`, `vercel/sandbox/python:al-3.13.1` (`amd64` only).
- **Kubik `runtime` mapping (`bash` | `python` | `node`):** Because `vercel/sandbox/universal:latest` includes `bash`, `python`/`python3` (3.14), and `node` (24), one default image covers all three Kubik runtimes without per-runtime image switching (though `vercel/sandbox/ubuntu:latest` is smaller if only `bash` is needed, at the cost of lacking Node/Python).

### Arbitrary public OCI images (`imageKind`)

- **VCR-only:** `Sandbox.create({ image })` resolves references strictly against **Vercel Container Registry (`vcr.vercel.com`)** (the authenticated project's repos, team-shared VCR repos, or public VCR repos) ([Images](https://vercel.com/docs/sandbox/concepts/images#how-images-work), `sdk:dist/sandbox.d.ts:242-254`). Even custom VCR images must finish an asynchronous VCR optimization pass (`Ready` state) before `Sandbox.create()` succeeds (`image_not_ready` otherwise), and Vercel skips Docker `ENTRYPOINT` and `CMD` ([Custom images](https://vercel.com/docs/sandbox/concepts/images#custom-images)).
- **Verdict for Kubik:** Vercel Sandbox **cannot** boot arbitrary public OCI references (such as `oven/bun:1.2.15-alpine` or `python:3.12-slim`) that Kubik's Custom Image Sessions accept. Declare **`imageKind: "provider-template"`** in `packages/sdk/src/providers/catalog.ts`, matching Blaxel, InstaBox, and Luxor. Routing will then never send Custom Image Sessions to Vercel Sandbox.

### Required Kubik Session guest tools (`bash`, `setsid`, `tar`, `base64`, `stat`, `dd`)

- **Static evidence:**
  - `images/ubuntu/Dockerfile` builds on `ubuntu:26.04` with `ENV SHELL=/bin/bash` and `sudo`.
  - `images/universal/Dockerfile` runs `tar -xzf` and `sha256sum` during image build and installs `procps`, `curl`, `python3.14`, `node`, `bun`.
  - `sdk:README.md:332-334` states that all Vercel Managed Images include `/bin/bash`.
  - Standard Ubuntu 26.04 includes `bash`, `util-linux` (`setsid`), `tar`, and GNU `coreutils` (`base64`, `stat`, `dd`).
- **Needs live probe:** Run Kubik's post-boot tool check (`bash`, `setsid`, `tar`, `base64`, `stat`, `dd`) plus verify GNU `dd iflag=skip_bytes,count_bytes`, `setsid -f`, and `/proc/sys/kernel/random/boot_id` inside a live Firecracker microVM.

---

## Q4. Execution, Timeouts, and Detached Commands

**Answer: foreground `runCommand` streams NDJSON with native `timeoutMs` (`SIGKILL`) and `AbortSignal`. Native detached commands can be reconnected across stateless Convex actions via `getCommand(cmdId)`, but `logs()` replays from byte 0 with no offset or `maxBytes` slicing. Reuse Kubik's Boxd file-backed scripts (either directly or launched via `detached: true`).** **Confidence: confirmed by SDK source and official docs; background process survival and timeout exit code need live probe.**

### Foreground execution (`exec`)

- **API (`sdk:dist/session.js:249-313`, `sdk:dist/api-client/api-client.js:226-296`):** Calling `session.runCommand({ cmd: "bash", args: ["-lc", command], cwd, timeoutMs, signal, stdout, stderr })` sends `POST /v2/sandboxes/sessions/:sessionId/cmd` with `wait: true, logs: true`, receives an `application/x-ndjson` stream of `{ stream: "stdout" | "stderr", data }` chunks followed by the final `CommandFinished` record, and returns `CommandFinished` (`exitCode`, `durationMs`, cached `stdout()` / `stderr()`).
- **Streaming callbacks:** Passing lightweight Node `Writable` adapters for `stdout` and `stderr` pipes chunks directly to Kubik's `opts.onStdout` and `opts.onStderr` without waiting for completion (`sdk:dist/session.js:269-278`).
- **Avoid `sandbox.runCommand()` auto-resume:** `Sandbox.prototype.runCommand` wraps calls in `withResume()` (`sdk:dist/sandbox.js:650-665`), which silently boots a new VM if a persistent sandbox stopped. Using `persistent: false` and calling `sandbox.currentSession().runCommand(...)` guarantees single-VM execution.
- **Secret hygiene warning:** Official docs warn that Vercel Sandbox may store `cmd` and `args` and return them in command API responses; pass secrets via `env`, not CLI args ([JS SDK Reference, `sandbox.runCommand()`](https://vercel.com/docs/sandbox/sdk/javascript#sandbox.runcommand)).

### Timeouts, `AbortSignal`, and idle connection limit

- **Native `timeoutMs`:** Enforced server-side inside the sandbox at exec time (works for both foreground and `detached: true` commands); expiry kills the process with **`SIGKILL`** (`sdk:dist/session.d.ts:74-78`, [JS SDK Reference](https://vercel.com/docs/sandbox/sdk/javascript#sandbox.runcommand)). **Needs live probe:** verify whether server-side `timeoutMs` expiry resolves `CommandFinished` with `exitCode: 137` (or `-1`) or throws a `StreamError` / `APIError` so Kubik maps it cleanly to 408 timeout.
- **`AbortSignal`:** Cancels the HTTP/NDJSON request on the client (`sdk:dist/api-client/api-client.js:698-715`) without killing the remote command. Use `onStart: (cmd) => { startedCmd = cmd; }` combined with `AbortSignal` so if Kubik aborts early (e.g., user kill or backstop grace timeout), the adapter can best-effort call `startedCmd.kill("SIGKILL")`.
- **340-second idle connection timeout:** Vercel Sandbox drops any open streaming connection (`runCommand`, `logs`, `wait`) that sees **no data for 340 seconds** without stopping the command ([Long-Running Tasks, Idle connection timeout](https://vercel.com/docs/sandbox/examples/execute-long-running-tasks#idle-connection-timeout)). The SDK's `api-client.js:278-289` catches `ConnectionError` and reconnects via `getLogsStream` + `getCommand({ wait: true })`, skipping already-delivered char counts. **Needs live probe** for a silent command exceeding 340 s if Kubik ever runs silent foreground commands longer than 5.5 minutes.

### Detached commands across separate Convex actions

- **Native `detached: true` + `getCommand(cmdId)`:**
  - `session.runCommand({ ..., detached: true })` calls `POST .../cmd` without `wait` and returns a `Command` with `cmd.cmdId` (`sdk:dist/session.js:315-343`).
  - Across a separate Convex action invocation, `Sandbox.get({ name, resume: false })` -> `sandbox.currentSession().getCommand(cmdId)` (`GET /v2/sandboxes/sessions/:sessionId/cmd/:cmdId`) returns the `Command` with `exitCode` (`null` while running, `number` once exited) (`sdk:dist/api-client/api-client.js:314-331`, `sdk:dist/command.js:68`).
  - `cmd.kill("SIGTERM" | "SIGKILL")` terminates the process via `POST .../cmd/:cmdId/kill` (`sdk:dist/command.js:256-264`).
- **Why native `cmd.logs()` does NOT fit Kubik's `pollDetached`:**
  - `GET /v2/sandboxes/sessions/:sessionId/cmd/:cmdId/logs` takes **no offset, cursor, or `maxBytes` query parameter** (`sdk:dist/api-client/api-client.js:524-561`). Every call streams the full log from byte 0 and holds the HTTP stream open until the command finishes (or the caller aborts).
  - Polling a chatty detached command every few seconds from stateless Convex actions would re-download the entire log history on every poll and risk hitting Convex action memory/time limits.
- **Recommended Kubik pattern:**
  - Reuse Kubik's Boxd file-backed helpers (`buildBoxdDetachedStartScript`, `buildBoxdDetachedPollScript`, `parseBoxdDetachedPollOutput` in `packages/sdk/src/providers/boxd.ts`), writing to `/tmp/.kubik-jobs/<token>` and polling bounded slices with `dd` + `stat`.
  - **Needs live probe:** verify whether a `setsid -f ... < /dev/null > out 2> err` child started inside a foreground `runCommand` survives after `runCommand` exits. If Vercel's guest runner reaps child processes in a per-command cgroup when a foreground `runCommand` finishes, use a **hybrid**: start the Boxd file-redirecting wrapper with `detached: true` (storing `cmdId` alongside the job token in `remoteCommandRef`), poll bounded output via `buildBoxdDetachedPollScript` (or `getCommand(cmdId)` for exit status), and kill via `cmd.kill("SIGKILL")` + process-group kill.

---

## Q5. Preview URLs and Ports (`ports` Capability)

**Answer: `sandbox.domain(port)` requires the port to be registered, but `@vercel/sandbox@5.4.1` supports `sandbox.update({ ports: [...] })` to dynamically update exposed ports on an already-running session (up to 15 ports, public `.vercel.run` HTTPS only, no signed preview or native TTL).** **Confidence: confirmed by SDK source and official docs; live reachability without session restart needs live probe.**

- **Dynamic post-boot port exposure works in the SDK and docs:**
  - `sandbox.domain(port)` synchronously looks up `this.routes.find(({ port }) => port == p)` and returns `https://${route.subdomain}.vercel.run` or throws `Error("No route for port <p>")` (`sdk:dist/session.js:465-469`).
  - `sandbox.update({ ports })` sends `PATCH /v2/sandboxes/:name` with `{ ports }` and immediately updates the active session's route table via `if (params.ports !== void 0 && response.json.routes) this.session?.updateRoutes(response.json.routes)` (`sdk:dist/sandbox.js:1120-1159`, `sdk:dist/api-client/api-client.js:633-657`).
  - Official docs confirm: "`ports` replaces the full exposed port list and updates the current session's routes" ([JS SDK Reference, `sandbox.update()`](https://vercel.com/docs/sandbox/sdk/javascript#sandbox.update)) and "Update the list of ports without creating a new sandbox" ([Expose a Port](https://vercel.com/docs/sandbox/examples/expose-a-port)).
- **Critical implementation rules for Kubik's `getPreviewUrl(port, opts)`:**
  1. **Merge, do not overwrite:** Because `ports` is a full-replacement list (omitted ports are deregistered), `getPreviewUrl(port)` must read existing ports from `sandbox.routes.map((r) => r.port)`. If `port` is already present, return `sandbox.domain(port)` immediately with zero extra API calls. Otherwise, check the **15-port maximum** (`merged.length > 15` -> throw `ProviderAdapterError("vercel", "setup", ..., 422)`), call `await sandbox.update({ ports: [...existing, port] }, { signal })`, and return `assertHttpsPreviewUrl("vercel", sandbox.domain(port))`.
  2. **Public access only (`access: "public"`, `expiresAt: null`):** Vercel Sandbox URLs (`https://sb-<id>.vercel.run`) are publicly accessible to anyone with the URL and have no signed token or native preview TTL ([Expose a Port](https://vercel.com/docs/sandbox/examples/expose-a-port)). When `opts?.access === "signed"`, throw `previewUnsupportedError("vercel", ...)` (422) per `packages/sdk/src/providers/adapter.ts:154-166`.
  3. **Binding requirement:** Servers inside the sandbox must listen on `0.0.0.0`, not `127.0.0.1`.
  4. **URL redaction:** Subdomains contain no bearer/preview token, so no special URL-token redaction regex is needed.
  5. **Billing note:** All ingress and egress through exposed ports counts toward billable Sandbox Data Transfer ([Pricing, Network](https://vercel.com/docs/sandbox/pricing#network)).
- **Needs live probe:** Confirm that calling `sandbox.update({ ports: [3000] })` on a sandbox created with `ports: []` (and later `ports: [3000, 8080]`) returns both routes immediately, makes both `.vercel.run` URLs reachable while running processes stay alive, and persists across a fresh `Sandbox.get({ name, resume: false })` reconnect.

---

## Q6. File I/O and Archives

**Answer: `writeFiles` packs entries into a gzipped tar stream extracted at `/` (supporting `/tmp` and binary payloads cleanly), and `readFile` / `readFileToBuffer` stream raw bytes from `/fs/read`. No hard single-file MB limit is documented; enforce Kubik's 25 MiB cap before reading.** **Confidence: confirmed by SDK source and official docs; 25 MiB ceiling and auto-mkdir behavior need live probe.**

- **Writing files (`writeFiles`):**
  - `session.writeFiles(files)` calls `client.writeFiles({ sessionId, cwd: session.cwd, extractDir: "/", files })` (`sdk:dist/session.js:448-457`).
  - `normalizePath()` resolves relative paths against `session.cwd` (`/vercel`) and normalizes absolute paths (such as `/tmp/foo.bin`) relative to `extractDir: "/"` (`sdk:dist/utils/normalizePath.js:15-20`), avoiding Luxor's home-dir-only restriction.
  - `FileWriter` builds an in-memory gzipped tar archive via `tar-stream` + `zlib.createGzip()` (`sdk:dist/api-client/file-writer.js:14-101`) and `writeFileArchive` POSTs it as `Content-Type: application/gzip` with header `x-cwd: "/"` to `/v2/sandboxes/sessions/:sessionId/fs/write` (`sdk:dist/api-client/write-file-archive.js:9-29`). Binary `Uint8Array`/`Buffer` payloads and optional `mode` are preserved.
  - **Parent directories:** Official docs recommend calling `sandbox.mkDir()` before `writeFiles()` if parent directories do not exist ([JS SDK Reference, `sandbox.mkDir()`](https://vercel.com/docs/sandbox/sdk/javascript#sandbox.mkdir)). **Needs live probe** to check whether `/fs/write` creates missing parent dirs during tar extraction or requires `mkDir` first.
- **Reading files (`readFile` / `readFileToBuffer`):**
  - `client.readFile()` POSTs `{ path, cwd }` to `/v2/sandboxes/sessions/:sessionId/fs/read`, returns `null` on HTTP 404, validates `content-type: application/octet-stream`, and returns a Node `Readable` stream (`sdk:dist/api-client/api-client.js:410-436`). Binary-safe.
  - Because `readFileToBuffer()` consumes the full stream into memory (`sdk:dist/session.js:396-405`), Kubik's `readFile(path, maxBytes)` should run `buildRemoteRegularFileSizeProbeCommand` (`packages/sdk/src/providers/adapter.ts:461-505`) before downloading, or read via `session.readFile()` with a streaming byte counter that aborts past `maxBytes`.
- **Transfer size limits:** Official docs document 64 GB ephemeral NVMe disk and list no explicit MB cap on `/fs/write` or `/fs/read` (unlike `writeStdin`'s 1 MB JSON body limit noted in `sdk:dist/command.js:11-14`). **Needs live probe:** verify a 25 MiB (`MAX_SESSION_TRANSFER_BYTES`) write and read round-trip against `api.vercel.com` to confirm no undocumented gateway body limit (e.g., 4.5 MB or 10 MB) rejects large transfers.
- **Archives (`uploadArchive` / `downloadArchive`):**
  - `uploadArchive(dir, tarGzBytes)` can either write the `.tar.gz` to a temp file via `writeFiles` and extract with `tar -xzf` (matching Kubik's existing adapters) or unpack entries in Node via `extractTarGz` (`packages/sdk/src/providers/archive.ts`) and batch-send via `writeFiles`.
  - `downloadArchive(dir, maxBytes)` can create `/tmp/.kubik-archive-<id>.tar.gz` via `tar -czf`, verify size with `assertRemoteByteCountWithinLimit`, download via `readFileToBuffer`, and remove the temp archive in `finally`.

---

## Q7. TTL, Lifetime, and Persistence

**Answer: default session timeout is 5 minutes, max is 45 minutes on Hobby or 24 hours on Pro/Enterprise, and `persistent` defaults to `true` (saving paid snapshots on stop). Kubik MUST pass `persistent: false` on every `Sandbox.create()` and call `stop()` rather than `delete()` if `getUsageByRef` will read post-close meters.** **Confidence: confirmed by SDK source and official docs.**

- **Timeouts ([Pricing, Runtime limits](https://vercel.com/docs/sandbox/pricing#runtime-limits)):**
  - Default: **5 minutes** (`300_000 ms`).
  - Maximum per session: **45 minutes** (`2_700_000 ms`) on **Hobby**; **24 hours** (`86_400_000 ms`) on **Pro and Enterprise**.
  - **Kubik Sessions implication:** Kubik supports 1h+ Sessions (`SESSION_MAX_TTL_SECONDS`). A Hobby account cannot fulfill TTLs over 45 minutes (a create or `extendTimeout` above 45 minutes will be rejected by Vercel). Document Pro/Enterprise as required for 1h+ Sessions, and classify timeout-limit rejections appropriately.
- **Extending TTL (`renewTtl`):**
  - `session.extendTimeout(durationMs)` sends `POST /v2/sandboxes/sessions/:sessionId/extend-timeout` with `{ duration: durationMs }` (`sdk:dist/api-client/api-client.js:578-585`), adding `durationMs` to the live session's deadline up to the plan max ([JS SDK Reference, `sandbox.extendTimeout()`](https://vercel.com/docs/sandbox/sdk/javascript#sandbox.extendtimeout)).
  - Note: `duration` is an **incremental delta**, not an absolute TTL. Compute `deltaMs = desiredDeadlineMs - sandbox.expiresAt.getTime()` (using `sandbox.expiresAt`, `sdk:dist/sandbox.js:186-192`), skip if `<= 0`, and call `sandbox.currentSession().extendTimeout(deltaMs)` (not `sandbox.extendTimeout()`, which wraps `withResume()`).
- **Persistence default (`true`) is a billing trap:**
  - Every `Sandbox.create()` defaults to **`persistent: true`** ([Persistence](https://vercel.com/docs/sandbox/concepts/persistent-sandboxes)). Stopping or timing out a persistent sandbox automatically writes a filesystem snapshot billed at **`$0.08 / GB-month`** (retained 30 days by default; capped at 15 GB lifetime on Hobby).
  - Passing **`persistent: false`** opts out completely: stopping or timing out discards the filesystem with **zero snapshots created** and `$0` snapshot storage cost ([Opt out of persistence](https://vercel.com/docs/sandbox/concepts/persistent-sandboxes#opt-out-of-persistence)).
- **`stop()` vs `delete()`:**
  - `sandbox.stop()` (`POST /v2/sandboxes/sessions/:sessionId/stop`) blocks until the VM stops, halts compute billing, is safe to call multiple times, and returns final `activeCpuDurationMs` and `networkTransfer` (`sdk:dist/session.js:477-490`, [Stop a Sandbox](https://vercel.com/docs/sandbox/examples/stop-a-sandbox)).
  - For a `persistent: false` sandbox, Vercel automatically removes the stopped sandbox record after **14 days of inactivity** ([Sandbox retention](https://vercel.com/docs/sandbox/concepts/persistent-sandboxes#sandbox-retention)), leaving its metadata and usage counters readable for Kubik's `getUsageByRef` / `resettleSessionCost` without accruing any storage charges.
  - `sandbox.delete()` (`DELETE /v2/sandboxes/:name`) immediately stops the VM (without snapshotting) and deletes the sandbox record permanently (`sdk:dist/sandbox.js:1164-1189`), which would cause subsequent `getUsageByRef` calls to 404.
  - **Recommendation:** Create all Kubik sandboxes (Runs and Sessions) with `persistent: false`, call `sandbox.stop()` on teardown (and `killByRef`), and always pass `resume: false` to `Sandbox.get()` so reconnects and usage reads never trigger auto-resume.
- **Sandbox identifier (`nativeId` / `sandboxRef`):**
  - Store `sandbox.name` (unique per project, `Sandbox.create({ name: "kubik-..." })`) as Kubik's `nativeId` / `sandboxRef`, because `Sandbox.get({ name })`, `Sandbox.update`, and `Sandbox.delete` all address sandboxes by `name` (`sdk:dist/api-client/api-client.js:606-668`).

---

## Q8. Convex `"use node"` Bundling and Runtime Compatibility

**Answer: `@vercel/sandbox@5.4.1` bundles cleanly with Convex's exact esbuild config (0 warnings, 0 errors, no native addons or WASM) and does not require `node.externalPackages`, though its bundle is 3.25 MB (4.4x larger than Luxor's 745 KB) and it requires Node `>= 22.19.0`.** **Confidence: confirmed by local Convex-equivalent bundle test; Convex cloud Node 24 init with `undici@8` needs live dev push.**

### Package and dependency audit

- **Package shape (`sdk:package.json`):** `@vercel/sandbox@5.4.1`, dual ESM (`dist/index.js`) and CJS (`dist/index.cjs`), Apache-2.0, `engines.node >= 22.19.0`.
- **Dependency tree:** 14 direct dependencies (`@vercel/detect-agent`, `@vercel/drives`, `@vercel/oidc`, `@workflow/serde`, `async-retry`, `jose`, `jsonlines`, `lru-cache`, `ms`, `picocolors`, `tar-stream`, `undici`, `xdg-app-paths`, `zod`); 46 packages installed total.
- **Native addons / WASM:** **Zero** `.node`, `binding.gyp`, or `.wasm` files anywhere in `node_modules`.
- **Node floor caveat:** Convex Node actions default to Node 24 (satisfies `>= 22.19.0`), but `@kubik-dev/sdk` advertises `engines.node >= 20` (`packages/sdk/package.json:37`). Per `docs/agents/adding-a-provider.md`, document Node `>= 22.19.0` as the provider-specific floor for standalone `@vercel/sandbox` usage.

### Local Convex-equivalent esbuild bundle test

Ran `esbuild` from Kubik's installed `convex@1.51.2` dependency tree in a throwaway temp directory using the exact options from `node_modules/convex/dist/cjs/bundler/debugBundle.js:72-103` (`platform: "node"`, `format: "esm"`, `target: "esnext"`, `splitting: true`, `conditions: ["convex", "module"]`, `treeShaking: true`, `minifySyntax: true`, `minifyIdentifiers: true`, `minifyWhitespace: false`, `keepNames: true`) against a wrapper doing `await import("@vercel/sandbox")`:

- **Build result:** **0 errors, 0 warnings.**
- **Total bundled output:** **3,326,063 bytes (3.25 MB / 3,248.1 KB)** across 15 chunks (well within Convex's 230 MB total code limit, ~1.4% of budget, though notably heavier than `@luxorai/sandbox` at 745 KB).
- **Largest input contributors:**
  - `zod`: 1,821.5 KB
  - `undici`: 1,579.9 KB
  - `@vercel/drives`: 213.0 KB
  - `@vercel/sandbox`: 209.6 KB
  - `@vercel/oidc`: 198.9 KB
  - `@vercel/cli-config`: 155.3 KB
  - `jose`: 142.2 KB
- **Dynamic CJS `require(...)` calls in bundled output:** Built-in Node modules only (`path` x17, `os` x12, `node:path` x12, `fs` x10, `node:fs/promises` x8, `stream` x3, `node:fs` x2, `child_process` x2, `node:os` x1, `assert` x1, `events` x1, `buffer` x1, `util` x1; plus `node:assert` in `undici`). Zero third-party optional native requires.
- **Load test:** Pure Node ESM without `globalThis.require` fails on `Dynamic require of "node:assert" is not supported` (same esbuild CJS-shim pattern Kubik's existing Convex Node wrappers use). In a fresh process with `globalThis.require = createRequire(...)` (matching Convex's Node runtime), the bundle loads cleanly and exports `Sandbox`, `APIError`, `StreamError`, `Command`, and `CommandFinished`.
- **Error-name minification gotcha:** `APIError` (`sdk:dist/api-client/api-error.js:6-19`) does **not** set `this.name = "APIError"`, and because it imports `APIError` from `@vercel/drives`, its compiled class name is `APIError$1` while `new APIError(...).name === "Error"`. Classify errors using `err instanceof APIError` (or duck-typing `response.status` + `json?.error?.code`) rather than `err.name === "APIError"`. `StreamError` sets `this.name = "StreamError"` (`sdk:dist/api-client/api-error.js:25-33`).
- **Built-in SDK retries (`sdk:dist/api-client/with-retry.js:18-68`):** `BaseClient` wraps `fetch` with `async-retry` (`retries: 2`, `minTimeout: 400`, `factor: 2`) on network errors, 5xx, and 429 (when `Retry-After <= 20`). Note that `runCommand({ wait: true })` disables fetch retries (`retry: { retries: 0 }`) so commands are not executed twice (`sdk:dist/api-client/api-client.js:240`).
- **Telemetry opt-out:** `detectAgentName()` (`sdk:dist/utils/detect-agent.js:10-14`) appends agent metadata to `User-Agent` unless `VERCEL_TELEMETRY_DISABLED` or `VERCEL_SANDBOX_TELEMETRY_DISABLED` is set.
- **`externalPackages` verdict:** **Not needed.** Bundle normally in `convex/providers/vercel.ts` via static `await import("@vercel/sandbox")`, matching `convex/providers/luxor.ts`. Keep `externalPackages: ["@vercel/sandbox"]` only as a fallback if Convex cold-start memory or `undici@8` initialization ever hits issues during `npx convex dev --once`.

---

## Kubik Integration Verdict

**Verdict: Viable candidate Provider (strong runtime fit for standard Runs, Races, and Sessions; notable friction on BYOK ergonomics and no public OCI Custom Images).**

### Strengths

- Fast Firecracker microVM boot (documented <300 ms; verify live) with dedicated Linux kernel, 64 GB ephemeral NVMe disk, and `ubuntu:26.04` universal image containing `bash`, `node`, `bun`, and `python`.
- Clean 1:2 vCPU:GB sizing covering `small`, `medium`, `large`, and (on Pro) `xlarge` with exact matches to `SANDBOX_SIZE_MINIMUMS`.
- `active-cpu` billing model (`$0.128`/vCPU-hr + `$0.0212`/GB-hr in `iad1`) fits Kubik's existing `active-cpu` billing support (same as Boxd).
- Dynamic post-boot port exposure via `sandbox.update({ ports })` unlocks Kubik's `ports` capability without pre-declaring ports at Session create time.
- Clean per-call credentials (no process-global SDK state) and clean Convex esbuild bundling with zero native addons.

### Friction points and blockers to account for in design

1. **3-header BYOK surface:** Requires `token`, `teamId`, and `projectId` (3 headers across `convex/http.ts`, `packages/sdk`, `packages/mcp`, `workers/mcp`, and `ByokDrawer.tsx`).
2. **No arbitrary public OCI images:** `imageKind` must be `"provider-template"` (VCR-only). Cannot participate in Custom Image Sessions.
3. **Persistence default trap:** Must pass `persistent: false` on every `Sandbox.create()` so Kubik never leaves billed snapshots behind; use `stop()` (not `delete()`) on teardown if `getUsageByRef` reads stopped-session meters.
4. **Detached polling:** Native `cmd.logs()` lacks byte offsets and `maxBytes`; reuse Kubik's Boxd file-backed polling scripts (or hybrid `detached: true` + file redirection if foreground children are reaped).
5. **No direct USD billing endpoint:** `getUsageByRef` must compute estimated cost from `activeCpuDurationMs` + `duration` + regional list prices (`exact: false`).
6. **Hobby plan ceilings:** Hobby caps sandboxes at 4 vCPU / 8 GB (`xlarge` unavailable), 45-minute max session duration (below Kubik's 1h+ Session tier), and 10 concurrent sandboxes. A Pro team is recommended for Kubik's shared operator key.
7. **Bundle weight & Node floor:** 3.25 MB bundled into Convex (`zod` + `undici`) and Node `>= 22.19.0` floor for standalone users.
8. **Error classification:** Never match `err.name === "APIError"` (always `"Error"`). Match `err instanceof APIError` / `response.status` + `json?.error?.code` (`401`/`403`/`400`/`404` -> `setup`; `402`/`429`/`5xx`/size rejection -> `infra`).

---

## Live Probe Results (2026-12-27)

Measured against `@vercel/sandbox@5.4.1` on a Hobby team in `iad1`, the same day the adapter was written. Values below are what the catalog entry and adapter rely on.

- **Runtime floor and Bun:** The SDK builds `new undici.Dispatcher1Wrapper(DEFAULT_AGENT)` (`@vercel/drives`) when it loads. That class needs Node 22.19+ and throws `Dispatcher1Wrapper is not a constructor` under Bun 1.5.0's `undici` shim. Run `scripts/smoke-vercel.ts` and `scripts/probe-sizes.ts vercel` with `node --env-file=.env.convex --import ./scripts/node-ts-resolve.mjs ...`; the hook maps the SDK's `.js` import specifiers onto their `.ts` sources. Convex Node actions run Node 24, and an esbuild bundle with Convex's own options loads cleanly.
- **Sizing:** RAM is fixed at 2 GB per vCPU (`resources: { vcpus }`). Omitting `resources` gives 2 vCPU / 4 GB, so the adapter always passes `resources.vcpus` and Kubik's default entry is 1 vCPU / 2 GB. The guest's `MemTotal` reports about 12% more than the allocation (2.23, 4.18 and 8.21 GiB for 1, 2 and 4 vCPUs), so the probe records the allocation, which is also what Vercel bills, and lists the guest reading as a note.

  | `resources.vcpus` | Guest         |   Boot | Trivial exec | `iad1` list price |
  | ----------------- | ------------- | -----: | -----------: | ----------------: |
  | 1                 | 1 vCPU / 2 GB | 483 ms |       325 ms |     `$0.1704` / h |
  | 2                 | 2 vCPU / 4 GB | 422 ms |       352 ms |     `$0.3408` / h |
  | 4                 | 4 vCPU / 8 GB | 425 ms |       336 ms |     `$0.6816` / h |
  | omitted           | 2 vCPU / 4 GB | 523 ms |       338 ms |     `$0.3408` / h |

- **Hobby ceiling:** `resources: { vcpus: 8 }` on Hobby fails with HTTP 400 `` `resources.vcpus` should be <= 4 ``. The catalog therefore lists `small`, `medium` and `large` only; `xlarge` stays unsupported until a Pro team measures it.
- **Exec timeout shape:** `runCommand({ cmd: "bash", args: ["-c", "sleep 10; echo late"], timeoutMs: 1500 })` killed bash with `exitCode: 137` but did not resolve for 10,328 ms, because the orphaned `sleep 10` kept stdout open. The server-side kill reaches the command process, not its process group. The adapter wraps user commands in the PID-file process group and runs a bounded `TERM` then `KILL` against that group on timeout or abort.
- **Dynamic ports:** `Sandbox.create({ ports: [] })` followed by `sandbox.update({ ports: [3000] })` registers the route on the running session and `sandbox.domain(3000)` returns the public `https://<subdomain>.vercel.run` URL. `ports` is a full replacement list (15 ports at most), so the adapter merges the new port into `sandbox.routes` before calling `update`.
- **File I/O:** `sandbox.writeFiles([{ path: "/tmp/nested/dir/file.bin", content }])` creates missing parent directories; 10 MiB took 1.3 s. `readFileToBuffer` streams raw bytes, so the adapter checks the remote size first.
- **Timeout extension:** `session.extendTimeout(durationMs)` adds `durationMs` to the running session's deadline and refreshes the local snapshot, so `sandbox.expiresAt` moves forward. Hobby rejects totals above 45 minutes.
- **Stop and usage:** `persistent: false` creates no snapshot. `sandbox.stop()` blocks until the VM stops and the resulting session snapshot carries `activeCpuUsageMs` and `duration` at once, so `getUsageByRef` can settle cost from a later `Sandbox.get({ name, resume: false })`. `activeCpuUsageMs` adds up CPU time across vCPUs: two 3 s busy loops on a 2 vCPU sandbox used 5.99 s of guest CPU time and the session meter read 7.82 s for the whole session, so `activeCpuHours * $0.128` matches the billed vCPU-hours.
- **Plan ceiling:** A 1 h Session on a Hobby team fails at create with HTTP 400 `` `timeout` restricted to <= 45m on Hobby plans ``, which the adapter classifies as `infra` so the request fails over.
- **Shell:** `wrapWithProcessGroup` evaluates its command with `sh`, which is dash on the managed image. The Vercel adapter re-execs the command under `bash` inside that shell, keeping the recorded PID.
- **Error shape:** `APIError` compiles to `APIError$1` and `new APIError(...).name === "Error"`, so classification reads `err.response.status`, `err.json.error.code` and `err.message` (`"Status code 400 is not ok: <server message>"`). A command against a stopped session returns HTTP 410; an unknown sandbox returns 404; `422` with code `sandbox_stopping` or `sandbox_snapshotting` means the SDK would auto-resume, which only the `Sandbox.prototype` wrappers do. The adapter calls `sandbox.currentSession().*` so a stopped sandbox is never resumed.

## Live-Probe Checklist (Before Writing the Adapter)

Once Vercel credentials (`VERCEL_TOKEN`, `VERCEL_TEAM_ID`, `VERCEL_PROJECT_ID`) are available, run a single disposable probe script (with `persistent: false` and `stop()` in `finally`) to settle every remaining unknown:

1. **Sizes & boot latency (`scripts/probe-sizes.ts`):** Measure actual vCPU, `MemTotal`, create latency, and trivial `exec` latency at `default` (no `resources`), `small` (`vcpus: 1`), `medium` (`vcpus: 2`), `large` (`vcpus: 4`), and `xlarge` (`vcpus: 8`, plus verify Hobby 4-vCPU rejection status/message for `reclassifySizeRejection`).
2. **Required guest tools:** Confirm `bash`, `setsid -f`, `tar`, `base64`, `stat -c %s`, GNU `dd iflag=skip_bytes,count_bytes`, and `/proc/sys/kernel/random/boot_id` on `vercel/sandbox/universal:latest`.
3. **Detached command survival:** Verify whether `buildBoxdDetachedStartScript` (`setsid -f ... < /dev/null > out 2> err`) run inside a foreground `runCommand` survives after `runCommand` exits and can be polled/killed from a fresh `Sandbox.get({ name, resume: false })`. If reaped on foreground exit, verify the hybrid (`detached: true` + redirected files) pattern.
4. **Exec timeout shape:** Run `sleep 10; echo late` with `timeoutMs: 1000` and record whether `runCommand` resolves `CommandFinished` (and its exact `exitCode`, e.g. `137`) or throws `StreamError`/`APIError`, plus wall-clock duration.
5. **Dynamic preview ports:** Create with `ports: []`, start a `0.0.0.0` HTTP server on port `3000`, call `sandbox.update({ ports: [3000] })`, fetch `sandbox.domain(3000)`, then call `sandbox.update({ ports: [3000, 8080] })`, and verify (a) port 3000 stays reachable with no VM restart, (b) port 8080 becomes reachable, and (c) a fresh `Sandbox.get({ name, resume: false })` returns both routes.
6. **File I/O under `/tmp` & 25 MiB ceiling:** Test `writeFiles` into a non-existent nested `/tmp/kubik-probe/sub/file.bin` (check whether `mkDir` is required first), binary round-trip via `readFileToBuffer`, and a ~25 MiB (`MAX_SESSION_TRANSFER_BYTES`) upload/download to confirm no gateway body-size rejection.
7. **Non-persistent stop + usage meters:** Create with `persistent: false`, run a short CPU workload, call `sandbox.stop()`, verify `result.snapshot === undefined` (no snapshot created), verify whether `activeCpuDurationMs` and `duration` are populated immediately on `stop()` and on a subsequent `Sandbox.get({ name, resume: false })`, and confirm `Sandbox.listSnapshots({ name })` is empty.
8. **TTL extension:** Create with `timeout: 300_000`, call `sandbox.currentSession().extendTimeout(60_000)`, and confirm `sandbox.expiresAt` moves forward by 60 s and matches a fresh `Sandbox.get({ name, resume: false })`.
9. **Convex Node 24 dev push:** Verify `convex/providers/vercel.ts` pushes and executes `Sandbox.create()` cleanly in Convex's Node 24 runtime without needing `node.externalPackages` for `undici@8`.
