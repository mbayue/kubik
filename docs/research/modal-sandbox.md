# Modal Sandbox Research (Candidate Kubik Provider)

- **Scope:** Evaluate Modal Sandboxes (`modal` official JS/TS SDK on npm) against Kubik's `SandboxProviderAdapter` contract (`packages/sdk/src/providers/adapter.ts`) and Provider onboarding requirements (`docs/agents/adding-a-provider.md`) before designing or writing an adapter: auth and BYOK isolation, sizing and pricing, OCI images, execution and detached commands, preview URLs and ports, filesystem I/O, TTL renewal, exact usage/cost reporting, and Convex `"use node"` bundling.
- **Sources:** `modal@0.12.1` npm package (`npm pack modal`, cited as `sdk:package.json`, `sdk:README.md`, `sdk:dist/index.d.ts:<line>`, `sdk:dist/index.js:<line>`; source repo [modal-labs/modal-client](https://github.com/modal-labs/modal-client)), Modal official documentation ([Sandboxes](https://modal.com/docs/guide/sandbox), [Sandbox Lifecycle](https://modal.com/docs/guide/sandbox-lifecycle), [Sandbox Resources & Pricing](https://modal.com/docs/guide/sandbox-resources), [Sandbox Networking](https://modal.com/docs/guide/sandbox-networking), [Sandbox Filesystem Access](https://modal.com/docs/guide/sandbox-files), [Running Commands](https://modal.com/docs/guide/sandbox-spawn), [Resources](https://modal.com/docs/guide/resources), [Existing Images](https://modal.com/docs/guide/existing-images), [Runtime & Platform](https://modal.com/docs/guide/runtime-and-platform), [Tunnels](https://modal.com/docs/guide/tunnels), [GPU Acceleration](https://modal.com/docs/guide/gpu), [Billing](https://modal.com/docs/guide/billing), [JS/Go SDKs](https://modal.com/docs/guide/sdk-javascript-go), [Pricing](https://modal.com/pricing)), and `convex` bundler internals (`node_modules/convex/dist/cjs/bundler/debugBundle.js` and `index.js`).
- **Live probe:** Completed 2026-12-27 with `modal@0.12.1` and real credentials (see Live Probe Results below). Cold smoke measured 2315 ms boot / 2301 ms exec; warm steady-state measured 240-1492 ms boot and 363-541 ms exec across live probes and dev Run/Race. Catalog baselines (`baselineBootMs: 1800`, `baselineExecMs: 400`) are traced to the measured warm steady-state numbers, not the cold smoke.
- **Date inspected:** 2026-12-27

---

## Live Probe Results (2026-12-27)

Probed with `modal@0.12.1` and real credentials. These results replace the "not yet run" line and the open questions above where they differ.

- **Tokens:** `MODAL_TOKEN_ID` is `ak-` plus 22 alphanumerics, `MODAL_TOKEN_SECRET` is `as-` plus 22. Bad credentials throw `ClientError` code 16 (`UNAUTHENTICATED: Token not found`).
- **Sizing:** `cpu` is the physical core limit (`cpu = vcpu`, table Option B). The guest runs gVisor (kernel `4.19.0-gvisor`, cgroup v1) and `nproc` reports `max(2, cpu)`. cgroup files show the enforced limits (`cpu.cfs_quota_us` 100000 for `cpu: 1`, `memory.limit_in_bytes` 1073741824 for 1 GiB). Kubik passes `cpu`, `cpuLimit`, `memoryMiB` and `memoryLimitMiB` on every create. Hourly USD: default 0.1659, small 0.1899, medium 0.3799, large 0.7597, xlarge 1.5195.
- **Boot:** Cold smoke: a Run took 2315 ms to boot and 2301 ms to exec. Warm steady-state (cached image, dev Run/Race): boot 240-1492 ms, exec 363-541 ms. A cached `node:22-bookworm-slim` booted in 2.4 s with `bash`, `setsid`, `tar`, `base64`, `stat` and `dd` present. Catalog baselines (`baselineBootMs: 1800`, `baselineExecMs: 400`) sit near the measured warm steady-state ranges and below cold pulls.
- **Exec timeout:** `timeoutMs: 2000` throws plain `Error("Deadline exceeded while streaming stdio for exec <id>")` after about 2.5 s, also with an orphaned grandchild. The wording differs from the `waiting for exec` message read in the source.
- **Errors:** `cpu: 999` and oversized memory give `ClientError` code 3. A bad image gives plain `Error("Image build for im-... failed with the exception:\n")`. After terminate, exec gives code 5 ("already shut down"), filesystem calls give `NotFoundError` ("Sandbox is unavailable") and `createConnectToken` gives code 9.
- **Termination:** `terminate()` twice succeeds. An unknown id gives code 5 `NOT_FOUND`. Node exits cleanly after `client.close()`.
- **Files:** `sb.filesystem` works on `debian:bookworm-slim` and `python:3.12-slim`. `stat` on a symlink reports `symlink`.
- **Detached jobs:** The Boxd `setsid -f` helpers survive the start exec, poll correctly from a fresh client, and `killDetached` stops the process group.
- **Preview:** `createConnectToken({ port: 3000 })` works without `encryptedPorts`. The URL is `https://*.w.modal.host/` with no query and the token is a JWT of about 1,000 characters. With `?_modal_connect_token=` the proxy returns 200 and sets the cookie; without it, 401.

---

## Summary

| #   | Area                               | Answer                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | Confidence                                                                         |
| --- | ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------- |
| 1   | Auth, BYOK & client isolation      | Token pair `MODAL_TOKEN_ID` (`ak-...`) + `MODAL_TOKEN_SECRET` (`as-...`), optional `MODAL_ENVIRONMENT`. Per-client `new ModalClient(...)` with no global singleton, **but** passing only one of `tokenId`/`tokenSecret` silently falls back to env/`.modal.toml` for the missing half. `ModalClient.close()` does not close gRPC channels (`Sandbox.detach()` closes the command-router channel).                                                                                                                   | Confirmed by source                                                                |
| 2   | Sizing, pricing & GPUs             | Starter plan is `$0/mo` with `$30/mo` free compute credits (250 containers, 10 GPUs, payment method required). Sandboxes bill `max(request, actual)` per second at 3x non-preemptible Function rates: `$0.00003942/physical-core-s` (`$0.070956/vCPU-h`, 1 physical core = 2 vCPUs) and `$0.00000667/GiB-s` (`$0.024012/GiB-h`). Min `0.125` cores / `128 MiB`, max `64` cores / `336 GiB`. All 4 Kubik sizes fit; live `nproc` mapping needs probing. GPUs (T4 to B300) supported (V1 + gVisor only, preemptible). | Confirmed by docs + pricing page                                                   |
| 3   | Images & App requirement           | `modal.images.fromRegistry(ref)` pulls arbitrary public OCI images (`linux/amd64` default), making Modal a strong `imageKind: "oci"` candidate (pending live tool-check probe). Requires an `App` (`modal.apps.fromName("kubik-sandboxes", { createIfMissing: true })`). First pull builds and caches the tag permanently; named Images (`images.fromName`) avoid cold-pull latency for defaults. Containers run as root (`uid 0`).                                                                                 | Confirmed by source + docs                                                         |
| 4   | Exec, timeouts & detached jobs     | `sb.exec(argv, params)` streams via worker command router. `timeoutMs` must be a positive multiple of `1000`. Client-side exec timeout throws plain `Error("Deadline exceeded while waiting for exec ...")`, not `TimeoutError`. No public `AbortSignal` on `exec()`/`wait()`. Native `sb.processes.get(id)` has 600 s post-exit retention and no public `kill()`; Kubik's Boxd `setsid -f` helpers are preferred once live-verified. Do not set `idleTimeoutMs` on Sessions.                                       | Confirmed by source + docs; survival needs live probe                              |
| 5   | Preview URLs & ports (`ports`)     | Raw `tunnels()` (`encryptedPorts`/`h2Ports`/`unencryptedPorts`) must be declared upfront at `sandboxes.create()`, so dynamic `access: "public"` previews are unsupported (422). However, `sb.createConnectToken({ port })` dynamically routes to any port `1..65535` on an already-running Sandbox without pre-declaring `encryptedPorts`, returning `{ url, token }` usable as `${url}?_modal_connect_token=${token}` (sets browser cookie, valid for Sandbox lifetime -> `expiresAt: null`, `access: "signed"`).  | Confirmed by source + docs; dynamic port without `encryptedPorts` needs live probe |
| 6   | File I/O & archives                | Legacy `sb.open()` / `FileIO` is deprecated and removed from `modal@0.12.1`. Replaced by `sb.filesystem` (`readBytes`, `writeBytes`, `stat`, `listFiles`, `makeDirectory`, `remove`, etc.), which takes absolute paths (including `/tmp`), reads up to 5 GiB (`SandboxFilesystemFileTooLargeError`), writes any size, and runs `/__modal/.bin/modal-sandbox-fs-tools` via `sb.exec`. Archives work via `sb.exec` + `tar` or `writeBytes` + `tar -xzf`.                                                              | Confirmed by source + docs                                                         |
| 7   | TTL & lifetime (`renewTtl`)        | Default timeout 5 min (`300 s`), max 24 h (`86,400 s`), set only at `sandboxes.create({ timeoutMs })` (positive multiple of `1000`). **No `setTimeout` / `extendTimeout` API exists** on `Sandbox` or in the protos. `renewTtl` must return `{ providerRenewed: false, note }` and Sessions should boot with `Math.min(spec.maxTtlSeconds, 86400) * 1000` relying on Kubik's lease reaper (`killByRef`).                                                                                                            | Confirmed by source + docs                                                         |
| 8   | Usage / cost API (`getUsageByRef`) | No public per-sandbox cost API on `Sandbox`. Public `app.sandboxes.stats()` is UTC-hour-aligned, tag-grouped, and best-effort/delayed. Internal gRPC RPCs (`SandboxGetStats`, `SandboxGetResourceUsage`) exist in protos with an explicit no-stability warning. Recommend omitting `getUsageByRef` initially (use `estimateRunCostUsd`).                                                                                                                                                                            | Confirmed by source + docs                                                         |
| 9   | Convex `"use node"` bundling       | Bundles cleanly with 0 errors and 0 warnings at **2.83 MB** (`2,965,297 bytes`), well under Convex's 230 MB limit. Requires Node >= 22 (Convex Node runtime is Node 24). Optional native addon `cbor-extract` is wrapped in `try/catch` with pure-JS fallback. CJS deps (`@grpc/grpc-js`, `nice-grpc`, `protobufjs`) emit esbuild's `__require` shim for Node builtins (`http2`, `net`, `tls`, etc.), same as existing Providers. **No `externalPackages` needed.**                                                 | Confirmed by local Convex-equivalent esbuild bundle + runtime test                 |

---

## Q1. Auth, BYOK shape, client isolation, and redaction

**Answer: `ModalClient` uses a two-part token (`tokenId` + `tokenSecret`) and supports per-client credentials with no global singleton, but the adapter must strictly pass both fields together to prevent silent fallback to operator env vars.** **Confidence: confirmed by source.**

- **Credential pair and prefixes:**
  - Modal machine authentication uses `MODAL_TOKEN_ID` (`ak-...`) and `MODAL_TOKEN_SECRET` (`as-...`), with optional `MODAL_ENVIRONMENT` (`sdk:README.md:94-103`, `sdk:dist/index.d.ts:12874-12886`).
  - `modal@0.12.1` also supports `accessToken` (`MODAL_ACCESS_TOKEN`), OAuth (`oauthRefreshToken`, `oauthClientId` with `oc-` prefix, `oauthJwtKey`), and OIDC (`MODAL_OIDC_TOKEN_FILE`, `MODAL_OIDC_TRUST_ID`), and throws `InvalidError` if multiple credential types are combined (`sdk:dist/index.js:93967-93973`, `94425-94435`).
  - The SDK itself does **not** validate `ak-` / `as-` prefixes locally (`sdk:dist/index.js` contains zero occurrences of `ak-` or `as-`); missing credentials throw a plain `Error("Profile is missing credentials...")` inside `authMiddleware` on the first RPC, not in the constructor (`sdk:dist/index.js:94346-94351`).
- **Per-client isolation and critical BYOK gotchas:**
  - At module import time, `var config = readConfigFile()` synchronously reads `~/.modal.toml` (or `MODAL_CONFIG_PATH`) once and ignores `ENOENT` (`sdk:dist/index.js:86379-86393`).
  - Inside `new ModalClient(params)`, `getProfile(process.env["MODAL_PROFILE"])` reads `process.env["MODAL_TOKEN_ID"]`, `MODAL_TOKEN_SECRET`, `MODAL_SERVER_URL`, `MODAL_ENVIRONMENT`, `MODAL_SANDBOX_V2`, etc. (`sdk:dist/index.js:86394-86452`, `93965`).
  - When `params.tokenId !== undefined || params.tokenSecret !== undefined`, `ModalClient` clears other credential types (`NO_CREDENTIALS`) and assigns:
    `tokenId: params?.tokenId ?? this.profile.tokenId`, `tokenSecret: params?.tokenSecret ?? this.profile.tokenSecret` (`sdk:dist/index.js:93982-93985`).
  - **BYOK leak hazard:** if a caller supplies only `tokenId` or only `tokenSecret`, the omitted half silently inherits the operator's `process.env` credential. Kubik's adapter must require **both** non-empty `modalTokenId` and `modalTokenSecret` before constructing `ModalClient` (mirroring Blaxel's `blaxelApiKey` + `blaxelWorkspace` pairing in `packages/sdk/src/providers/catalog.ts:593-600`).
  - **Unused `ModalClientParams` fields in `0.12.1`:** `ModalClientParams` declares `endpoint`, `timeoutMs`, and `maxRetries` (`sdk:dist/index.d.ts:12887-12889`), but the `ModalClient` constructor never reads `params?.endpoint`, `params?.timeoutMs`, or `params?.maxRetries` (`sdk:dist/index.js:93963-94030`). Only `environment` and `maxThrottleWaitSecs` are applied to `this.profile`.
  - **Channel lifecycle and `close()`:** `ModalClient.close()` only nulls `authTokenManager` and `oidcTokenManager`; it does **not** close `cpClient` or `ipClients` gRPC channels (`sdk:dist/index.js:94083-94087`). `Sandbox.detach()` closes the worker command-router channel (`this.#commandRouter.close()`, `sdk:dist/index.js:92954-92957`), and `TaskCommandRouterClientImpl` auto-releases idle connections after 30 s (`DEFAULT_SANDBOX_CHANNEL_IDLE_TIMEOUT_MS = 3e4`) with an `.unref?.()` timer (`sdk:dist/index.js:86365`, `86464-86475`). Always call `sb.detach()` in `SessionSandboxHandle.dispose()` and verify in a live probe whether `cpClient`'s keepalive (`grpc.keepalive_time_ms: 30000`, `sdk:dist/index.js:94440-94446`) keeps short-lived Node scripts open after `client.close()`.
- **Recommended Kubik BYOK & env mapping:**
  - `ProviderCredentials`: `modalTokenId?: string`, `modalTokenSecret?: string`, `modalEnvironment?: string` (optional; omit to use the workspace's default environment).
  - Convex & standalone env vars: `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET`, optional `MODAL_ENVIRONMENT`.
  - HTTP BYOK headers (two required headers, like Blaxel): `X-Kubik-Modal-Token-Id` + `X-Kubik-Modal-Token-Secret`, plus optional `X-Kubik-Modal-Environment`.
  - **Redaction rules (keep identical across `convex/http.ts`, `convex/providers/sentry.ts`, `src/lib/sentry.ts`, `packages/mcp/src/redact.ts`, and `packages/sdk/src/providers/adapter.ts`):**
    - Add credential field names (`modalTokenId`, `modalTokenSecret`, `x-kubik-modal-token-id`, `x-kubik-modal-token-secret`).
    - Add length-guarded token prefix regex for Modal tokens: `(?<![A-Za-z0-9])(?:ak|as)-[A-Za-z0-9]{16,}` (matching `ak-...` and `as-...` while avoiding ordinary hyphenated prose like `as-is` or `ak-47`; verify exact token length and character set on real tokens during the live probe).
    - Add `_modal_connect_token` alongside `bl_preview_token` and `_token` in preview URL query/JSON redaction (`packages/sdk/src/providers/adapter.ts:68-73`).

---

## Q2. Sizing, pricing, billing model, and GPUs

**Answer: Modal Sandboxes bill per second on `max(request, actual)` at 3x standard Function rates, with 1 physical core = 2 vCPUs. Starter includes `$30/mo` in compute credits (payment method on file required). All four Kubik sizes (`small` through `xlarge`) fit well inside Modal's `0.125..64` core and `128 MiB..336 GiB` bounds.** **Confidence: confirmed by official pricing page and docs; guest `nproc` vs physical-core mapping needs live verification.**

- **Plans and quotas ([Pricing](https://modal.com/pricing), [Billing](https://modal.com/docs/guide/billing)):**
  - **Starter:** `$0 / month` + **`$30 / month`** included compute credits (covers Functions, Sandboxes, CPUs, Memory, GPUs; does **not** cover Model APIs as of 2026-09-01). Limits: up to 3 seats, **250 concurrent containers**, **10 concurrent GPUs**, 200 deployed apps, 1 TiB/mo network egress, 1-day log retention. **Payment method requirement:** _"you must have a payment method on file in order to use Modal"_ ([Billing](https://modal.com/docs/guide/billing)).
  - **Team:** `$250 / month` + `$100 / month` compute credits, unlimited seats, 10,000 concurrent containers, 50 concurrent GPUs, 1,000 deployed apps, 10 TiB/mo egress, 30-day log retention, custom domains, static IP proxy, environment budgets, and programmatic billing reports.
- **Exact Sandbox unit rates ([Pricing](https://modal.com/pricing)):**
  - Standard Functions (preemptible): `$0.0000131 / physical core / sec` (`$0.04716 / core / hr`) and `$0.00000222 / GiB / sec` (`$0.007992 / GiB / hr`).
  - **CPU Sandboxes (non-preemptible, 3x multiplier):**
    - **CPU:** **`$0.00003942 / physical core / sec`** = `$0.141912 / physical core / hr`. Because Modal explicitly states _"Physical core (2 vCPU equivalent)"_ ([Pricing](https://modal.com/pricing), [Resources](https://modal.com/docs/guide/resources)), the per-vCPU-equivalent rate is **`$0.070956 / vCPU / hr`** (`$0.00001971 / vCPU / sec`).
    - **Memory:** **`$0.00000667 / GiB / sec`** = **`$0.024012 / GiB / hr`**.
  - **Region multipliers:** Leaving `regions` unset uses `1.0x` list price. Broad region pinning (e.g., `us`, `eu`) adds `1.15x`; narrow region pinning adds up to `1.75x` ([Pricing](https://modal.com/pricing)). Keep `regions` unset by default.
  - **Disk:** Fixed 512 GiB per-container quota (VM runtime root filesystem is fixed 512 GiB) and cannot be increased on Sandboxes ([Sandbox Resources](https://modal.com/docs/guide/sandbox-resources)).
- **Billing model (`active-cpu` vs `allocated`):**
  - Modal bills **`max(request, actual)`** per second for both CPU and memory ([Sandbox Resources](https://modal.com/docs/guide/sandbox-resources)).
  - Default request (when `cpu` and `memoryMiB` are omitted): `0.125` physical cores (`0.25` vCPU) and `128 MiB` RAM, bursting up to `request + 16` physical cores (`16.125` cores) unless `cpuLimit` / `memoryLimitMiB` are set ([Resources](https://modal.com/docs/guide/resources)). Minimum idle floor at defaults: `0.125 * $0.141912 + 0.125 * $0.024012 = $0.020741 / hr` (matching the pricing page's _"$0.0207/hour on average"_).
  - For Kubik's `ProviderDescriptor.pricing`:
    - If Kubik sets `cpu` and `memoryMiB` directly to the size table entry (guaranteeing no burst eviction and matching Kubik's minimum resource contract), Modal bills the full requested allocation (`billingModel: "allocated"`).
    - If Kubik instead passes `cpuLimit`/`memoryLimitMiB` with a low reservation (or omits `cpu`/`memoryMiB` on default), Modal bills `max(request, actual)` (`billingModel: "active-cpu"`), and per `docs/agents/adding-a-provider.md` the catalog `hourlyUsd` must still reflect the full-use worst case for that size step.
- **Candidate Kubik size table mapping (must be verified by `scripts/probe-sizes.ts` before committing):**
  - SDK create params: `cpu` (physical cores, converted via `Math.trunc(1000 * cpu)` milli-CPU), `cpuLimit`, `memoryMiB` (integer MiB), `memoryLimitMiB` (`sdk:dist/index.js:92299-92343`). Note: `cpuLimit` requires `cpu`, and `memoryLimitMiB` requires `memoryMiB`.
  - **Crucial live-probe question:** Does `nproc` / `/proc/cpuinfo` inside a Modal Sandbox report `2 * cpu` (logical vCPUs) or `Math.ceil(cpu)`? `scripts/probe-sizes.ts` checks guest CPU count against `SANDBOX_SIZE_MINIMUMS` (`small` 1/2, `medium` 2/4, `large` 4/8, `xlarge` 8/16). The table below shows exact full-use hourly rates under Modal's `1 physical core = 2 vCPUs` pricing definition (`cpu = vcpu / 2`) vs `1:1` (`cpu = vcpu`) if guest `nproc` exposes only `cpu` cores:

| Kubik Size | Minimum (`vCPU / GB`) | Option A: `cpu = vcpu / 2` (2 vCPU/core)     | Option A Hourly USD | Option B: `cpu = vcpu` (if `nproc == cpu`) | Option B Hourly USD |
| ---------- | --------------------- | -------------------------------------------- | ------------------- | ------------------------------------------ | ------------------- |
| `default`  | (unpinned)            | `cpu: 0.5, memoryMiB: 1024` (1 vCPU / 1 GiB) | `$0.094968`         | `cpu: 1.0, memoryMiB: 1024`                | `$0.165924`         |
| `small`    | `1 / 2`               | `cpu: 0.5, memoryMiB: 2048`                  | `$0.118980`         | `cpu: 1.0, memoryMiB: 2048`                | `$0.189936`         |
| `medium`   | `2 / 4`               | `cpu: 1.0, memoryMiB: 4096`                  | `$0.237960`         | `cpu: 2.0, memoryMiB: 4096`                | `$0.379872`         |
| `large`    | `4 / 8`               | `cpu: 2.0, memoryMiB: 8192`                  | `$0.475920`         | `cpu: 4.0, memoryMiB: 8192`                | `$0.759744`         |
| `xlarge`   | `8 / 16`              | `cpu: 4.0, memoryMiB: 16384`                 | `$0.951840`         | `cpu: 8.0, memoryMiB: 16384`               | `$1.519488`         |

- **GPUs:**
  - Supported GPU types: `T4` (`$0.000150/s`), `L4` (`$0.000206/s`), `A10` (`$0.000275/s`), `L40S` (`$0.000553/s`), `A100-40GB` (`$0.000608/s`), `A100-80GB` (`$0.000747/s`), `RTX-PRO-6000` (`$0.000942/s`), `H100` (`$0.001192/s`), `H200` (`$0.001386/s`), `B200` (`$0.002081/s`), `B300` (`$0.002497/s`), up to 8x (`A10` up to 4x) ([Pricing](https://modal.com/pricing), [GPU Acceleration](https://modal.com/docs/guide/gpu)).
  - **Constraints:** Passing `gpu` forces the SDK onto **V1** Sandboxes (`implClassForCreateParams`, `sdk:dist/index.js:92539-92542`), requires `runtime: "gvisor"` ([Sandbox Resources](https://modal.com/docs/guide/sandbox-resources)), and makes the Sandbox **preemptible** (unlike CPU Sandboxes). Modal qualifies for Kubik's `"gpu"` metadata capability.

---

## Q3. Images (`imageKind: "oci"`) and App requirement

**Answer: Modal pulls arbitrary public OCI images via `modal.images.fromRegistry(ref)`, making it a strong `imageKind: "oci"` candidate pending Kubik's live image probe. Every Sandbox creation requires a Modal `App`.** **Confidence: confirmed by source and docs; cold-pull timing and tool availability need live verification.**

- **App requirement:**
  - `modal.sandboxes.create(app, image, params)` requires a deployed `App` object (`sdk:dist/index.d.ts:12078`).
  - Obtain or lazily create a dedicated Kubik app via `await client.apps.fromName("kubik-sandboxes", { createIfMissing: true })` (`sdk:dist/index.js:78759-78784`). This is a single `appGetOrCreate` RPC; per-client caching of the `App` handle avoids redundant lookups within a process, while BYOK requests safely create/lookup `"kubik-sandboxes"` inside the caller's own Modal workspace.
- **Public OCI images (`images.fromRegistry`):**
  - `modal.images.fromRegistry("<ref>")` accepts any public OCI registry reference (Docker Hub, `ghcr.io`, `nvcr.io`, public ECR, etc.) and defaults to `linux/amd64` ([Existing Images](https://modal.com/docs/guide/existing-images), `sdk:dist/index.js:80565-80586`).
  - Inside `SandboxImplV2.create` (and `SandboxImplV1.create`), the SDK automatically runs `await image.build(app)` whenever `image.imageId === ""` (`sdk:dist/index.js:89998`, `89427`).
  - `image.build(app)` calls `imageGetOrCreate` with `dockerfileCommands: ["FROM <ref>"]`, then streams `imageJoinStreaming` (55 s chunks) until `GENERIC_STATUS_SUCCESS` (`sdk:dist/index.js:80744-80823`).
  - **Caching behavior:** Modal caches pulled external registry images per workspace and treats external tags as **immutable once pulled**; subsequent creates using the same tag return a cached `resp.result` immediately without re-pulling ([Sandboxes](https://modal.com/docs/guide/sandbox#separating-image-builds-from-sandbox-creation)). First-time pulls depend on image size and registry speed (images built with eStargz lazy-pulling start faster).
  - **Default image recommendation:** Modal explicitly warns against relying on inline builds during hot-path Sandbox launch and recommends pre-building a named Image (`images.fromName`) or reusing a pinned lightweight base image (`ubuntu:24.04` or a Kubik-maintained image with `bash`, `python3`, `node`, `setsid`, `tar`, `base64`, `stat`, `dd`) so the image is cached after the first create. Because BYOK users will not have a pre-published named Modal Image in their workspace, defaulting to a pinned public OCI image (e.g. `node:22-bookworm-slim` or a single multi-runtime public image) works identically for both shared and BYOK workspaces after the first cached pull.
  - **Image build error classification:** `image.build(app)` throws plain `Error("Image build for im-... failed with the exception:\n...")` on `GENERIC_STATUS_FAILURE`, `Error("... terminated ...")` on `TERMINATED`, and `Error("... timed out ...")` on `TIMEOUT`, or `NotFoundError` (`sdk:dist/index.js:80778-80818`). Per `docs/agents/adding-a-provider.md`, bad/missing/unpullable image errors must classify as `setup` (no failover), while `TERMINATED`/`TIMEOUT`/5xx/429 classify as `infra`. Note that `image.build(app)` does **not** accept an `AbortSignal` or `timeoutMs` parameter (`sdk:dist/index.js:80723`), so Kubik must enforce `spec.createTimeoutMs` / `IMAGE_SESSION_CREATE_DEADLINE_MS` externally via `Promise.race` and terminate any late Sandbox.
  - **Root user:** Modal containers always run as `root` (`uid 0`); Dockerfile `USER` directives are ignored ([Existing Images](https://modal.com/docs/guide/existing-images#user)).
  - **Runtime choice:** `params.runtime` accepts `"gvisor"` or `"vm"` (microVM), or `undefined` to let Modal choose (`sdk:dist/index.d.ts:11943`, [Runtime & Platform](https://modal.com/docs/guide/runtime-and-platform)). Default V2 Sandboxes (`profile.sandboxV2 = true`) boot without GPUs; live probe should verify both default runtime and `runtime: "vm"` boot latency and `setsid`/cgroup behavior.

---

## Q4. Execution, timeouts, detached commands, and termination

**Answer: `sb.exec()` runs over a direct worker gRPC connection with fast command latency, but has strict `1000 ms` timeout granularity, throws plain `Error` on timeout, and lacks an `AbortSignal` parameter. Kubik's Boxd `setsid -f` detached helpers are a better fit than Modal's `sb.processes` API once background survival is confirmed live.** **Confidence: confirmed by source and docs; background process survival needs live verification.**

- **`sb.exec(command, params)` behavior:**
  - Takes `argv: string[]` (total arg byte length <= 65,536 bytes, else throws `InvalidError`, `sdk:dist/index.js:92586-92593`), plus optional `{ mode: "text" | "binary", stdout: "pipe" | "ignore", stderr: "pipe" | "ignore", workdir, timeoutMs, env, secrets, pty }` (`sdk:dist/index.d.ts:12146-12165`).
  - `workdir`, when set, must be an absolute path (`sdk:dist/index.js:92595-92599`).
  - **Timeout granularity trap:** `timeoutMs` must be positive **and an exact multiple of 1000 ms** (`params.timeoutMs % 1e3 !== 0` throws plain `Error`, `sdk:dist/index.js:92625-92634`). Always pass `Math.max(1, Math.ceil(opts.timeoutSeconds)) * 1000`.
  - **Timeout error shape:**
    - `execViaTcr` sets `deadline = params?.timeoutMs ? Date.now() + params.timeoutMs : null` and sends `timeoutSecs` to the container runtime (`sdk:dist/index.js:91922`, `92662`).
    - If the container kills the command first, `ContainerProcess.wait()` resolves with `128 + signal` (e.g., `137` for SIGKILL) (`sdk:dist/index.js:93392-93396`).
    - If the client-side `deadline` expires first in `execWait` or `execPoll`, `TaskCommandRouterClientImpl` throws a **plain `Error`** (`"Deadline exceeded while waiting for exec <id>"`), **not** `TimeoutError` or `SandboxTimeoutError` (`sdk:dist/index.js:87124-87158`). Adapter error classification must match `/Deadline exceeded while (?:waiting|polling) for exec/i` -> `408` timeout!
  - **Streaming & abort:** `p.stdout` and `p.stderr` are `ExecOutputStream<string>` (`AsyncIterable` + `.readText()` / `.readBytes()`). Neither `sb.exec()` nor `p.wait()` accepts a public `AbortSignal` (only internal `p._wait(signal)` exists, `sdk:dist/index.d.ts:12779`). The adapter must race `opts.signal` against `p.wait()` and stream reads, and call `sb.exec(["kill", ...])` or terminate on abort.
  - **Concurrency:** Modal documents exec latency as low as ~3 ms end-to-end and recommends <= 16 concurrent execs per Sandbox ([Running Commands](https://modal.com/docs/guide/sandbox-spawn#performance-and-throughput)).
- **Detached Session Commands (`startDetached` / `pollDetached` / `killDetached`):**
  - **Option A (recommended): Reuse Kubik's Boxd `setsid -f` helpers (`packages/sdk/src/providers/boxd.ts`):**
    - Starts the command with `setsid -f ... < /dev/null` writing stdout/stderr/exit-code to `/tmp/.kubik-jobs/<token>`, polls via `dd`/`stat`/`base64`, and kills via `kill -TERM -- -<pid>`.
    - Works identically across fresh `ModalClient` + `client.sandboxes.fromId(sandboxRef)` reconnects (in separate Convex actions) as long as detached children survive the start `exec` exiting. **Must verify live** (both on default gVisor and `runtime: "vm"`).
    - **Critical `idleTimeoutMs` warning:** Modal's `idleTimeoutMs` only treats active `sb.exec(...)`, `sb.stdin.write()`, and open Tunnel TCP connections as activity ([Sandbox Lifecycle](https://modal.com/docs/guide/sandbox-lifecycle#idle-timeouts)). A detached `setsid` background job would **not** keep an `idleTimeoutMs`-configured Sandbox alive! Leave `idleTimeoutMs` unset on Kubik Sessions.
  - **Option B (not recommended for Kubik): Native `sb.processes.get(processId)`:**
    - `modal@0.12.1` supports recovering an `exec` across clients via `const proc = await sb.processes.get(savedProcessId)` (`ex-...`) and seeking its output stream with `proc.stdout.seek(offset)` / `proc.stdout.tell()` (`sdk:dist/index.d.ts:12701-12738`).
    - **Why it does not cleanly fit Kubik's `SessionSandboxHandle`:** (1) recovered processes expire **600 seconds after exit** (`sdk:dist/index.d.ts:12708`), which is shorter than Kubik Session TTLs; (2) `ContainerProcess` exposes **no `kill()` method** and its `poll()` (`_poll()`) is marked `@internal @hidden` (`sdk:dist/index.d.ts:12767-12771`).
- **Reconnect & termination (`connectSessionSandbox`, `killByRef`):**
  - `await client.sandboxes.fromId(sandboxRef)` is completely **lazy** (0 RPCs; constructs a `SandboxImplV2` for V2 IDs or `SandboxImplV1` for 22-char `sb-...` V1 IDs, `sdk:dist/index.js:91974-91984`, `92446-92448`).
  - `killByRef(sandboxRef)`: call `const sb = await client.sandboxes.fromId(sandboxRef); await sb.terminate();` (`sandboxTerminateV2` or `sandboxTerminate` RPC, `sdk:dist/index.js:89543`, `90065`). Check in live probe whether `terminate()` on an already-terminated Sandbox succeeds idempotently or throws `NotFoundError` / `ConflictError` (treat both as idempotent success in `killByRef`).
  - `sb.status()` returns structured `{ state, stateName, terminationReason, exitCode, isRunning, terminatedWithError }` (`sdk:dist/index.d.ts:12325-12362`), useful for detecting expired/terminated Sessions cleanly on `connectSessionSandbox`.

---

## Q5. Preview URLs and ports (`ports` capability)

**Answer: Raw `tunnels()` require declaring ports upfront at `sandboxes.create()`, so dynamic `access: "public"` previews are not supported. However, `sb.createConnectToken({ port })` dynamically exposes any container port `1..65535` on an already-booted Sandbox and maps cleanly to Kubik's `access: "signed"` preview contract.** **Confidence: confirmed by source and docs; live verification required for dynamic ports without `encryptedPorts`.**

- **Two distinct Modal ingress mechanisms ([Sandbox Networking](https://modal.com/docs/guide/sandbox-networking)):**
  1. **Tunnels (`encryptedPorts`, `h2Ports`, `unencryptedPorts` + `sb.tunnels()`):**
     - Ports **must** be passed in `SandboxCreateParams` at `sandboxes.create()` (`sdk:dist/index.d.ts:12008-12013`, `sdk:dist/index.js:92241-92271`). There is no RPC or SDK method to add a tunnel port to a running Sandbox.
     - Returns unauthenticated public HTTPS URLs on `*.w.modal.host` / `*.r*.modal.host` (`Tunnel.url`, `sdk:dist/index.js:92551-92557`).
     - Because Kubik does not know which ports a user will request at Session creation time, Modal **cannot** support dynamic `access: "public"` previews.
  2. **Sandbox Connect Tokens (`sb.createConnectToken({ port, userMetadata })`):**
     - Accepts any integer `port` in `1..65535` (defaults to `8080`, `sdk:dist/index.js:92909-92917`) and calls `sandboxCreateConnectTokenV2` / `sandboxCreateConnectToken` (`sdk:dist/index.js:89748`, `90282`).
     - Both the official docs ([Sandbox Networking](https://modal.com/docs/guide/sandbox-networking#connecting-to-sandboxes-with-http-and-websockets)) and Modal's JS example ([`js/examples/sandbox-connect-token.ts`](https://github.com/modal-labs/modal-client/blob/main/js/examples/sandbox-connect-token.ts)) create the Sandbox **without** `encryptedPorts` and then call `sb.createConnectToken({ port: 8000 })` dynamically after creation.
     - Returns `{ url, token }`. Clients authenticate via `Authorization: Bearer <token>`, query param `?_modal_connect_token=<token>`, or cookie `_modal_connect_token`. Passing `?_modal_connect_token=<token>` on the URL causes Modal's proxy to return a `Set-Cookie` header so browser sub-resources and WebSockets work seamlessly ([Sandbox Networking](https://modal.com/docs/guide/sandbox-networking#connecting-to-sandboxes-with-http-and-websockets)).
     - **Token lifetime:** Connect tokens have no per-token TTL parameter and remain valid for the lifetime of the Sandbox ([Sandbox Networking](https://modal.com/docs/guide/sandbox-networking)).
- **Mapping to Kubik `SessionSandboxHandle.getPreviewUrl(port, opts)`:**
  - Declare `"ports"` in `capabilities` (after live verification).
  - Validate `port` with `assertPreviewPort("modal", port)` and check `opts?.signal` with `throwIfPreviewAborted`.
  - If `opts?.access === "public"`: throw `previewUnsupportedError("modal", 'Modal does not support dynamic public preview URLs; request access "signed" or "auto"')` (`422 preview_unsupported`).
  - For `access: "signed"` or `"auto"` (default):
    - Call `const creds = await sb.createConnectToken({ port })`.
    - Validate `creds.url` with `assertHttpsPreviewUrl("modal", creds.url)`.
    - Append `_modal_connect_token` via `URL.searchParams.set("_modal_connect_token", creds.token)`.
    - Return `{ url, access: "signed", port, expiresAt: null }` (`adapter.ts:44` explicitly supports `expiresAt: null` when the Provider has no native preview TTL).
  - **Security note:** Add `_modal_connect_token` to `redactPreviewErrorText` (`packages/sdk/src/providers/adapter.ts:68-73`) and all four Kubik redaction regexes so preview URLs are never leaked in error messages or logs.

---

## Q6. File I/O and archives

**Answer: `sb.open()` is gone in `modal@0.12.1`; use `sb.filesystem` (`readBytes`, `writeBytes`, `stat`) for single files and `sb.exec` + `tar` for archives.** **Confidence: confirmed by source and docs.**

- **New path-based `sb.filesystem` API (`sdk:dist/index.d.ts:11500-11680`, [Sandbox Filesystem Access](https://modal.com/docs/guide/sandbox-files)):**
  - `sb.open()` and `FileHandle` / `FileIO` are deprecated in Python and **not present** in `modal@0.12.1`.
  - `sb.filesystem` requires **absolute** remote paths (`isAbsoluteSandboxPath`, `sdk:dist/index.js:87525-87532`), including `/tmp` and `/workspace` (no workdir jail like Luxor; containers run as root).
  - **How it works under the hood:** every `sb.filesystem.*` method invokes `/__modal/.bin/modal-sandbox-fs-tools` via `this.exec(...)` (`sdk:dist/index.js:87524`, `87950-88330`), parsing structured JSON error payloads on stderr into typed subclasses of `SandboxFilesystemError` (`SandboxFilesystemNotFoundError`, `SandboxFilesystemIsADirectoryError`, `SandboxFilesystemNotADirectoryError`, `SandboxFilesystemPermissionError`, `SandboxFilesystemFileTooLargeError`, `SandboxFilesystemDirectoryNotEmptyError`, `SandboxFilesystemPathAlreadyExistsError`).
  - **Limits:**
    - `readBytes` / `readText`: up to **5 GiB** ([Sandbox Filesystem Access](https://modal.com/docs/guide/sandbox-files)).
    - `writeBytes` / `writeText`: **any size**, automatically creates parent directories, overwrites existing files, and streams via resumable stdin chunks (`_stdinWriteStream`, `sdk:dist/index.js:88272-88318`).
- **Mapping to Kubik `SessionSandboxHandle`:**
  - `writeFile(path, bytes)`: call `await sb.filesystem.writeBytes(bytes, path)` directly (after validating absolute/safe path).
  - `readFile(path, maxBytes)`: call `const info = await sb.filesystem.stat(path)` first; reject non-files (`info.type !== "file"` -> `400 command`) and files with `info.size > maxBytes` (`413 setup`) before calling `sb.filesystem.readBytes(path)`. (Or keep Kubik's `buildRemoteRegularFileSizeProbeCommand` if symlink-following semantics are preferred, since `sb.filesystem.stat` returns symlink metadata rather than following symlinks, `sdk:dist/index.d.ts:11622-11625`.)
  - `uploadArchive(dir, tarGzBytes)` / `downloadArchive(dir, maxBytes)`: write `.tar.gz` to a temp file via `sb.filesystem.writeBytes` + extract via `sb.exec(["tar", "-xzf", tmp, "-C", dir])` (or pipe directly into `tar`'s `p.stdin.writeBytes`), and tar + size-check + `sb.filesystem.readBytes` for download. Confirm in live probe that `/__modal/.bin/modal-sandbox-fs-tools` is injected into arbitrary third-party OCI images (e.g., `alpine` or `node:22-bookworm-slim`).

---

## Q7. TTL, lifetime, and `renewTtl`

**Answer: Modal Sandboxes have a 5-minute default timeout and a hard 24-hour maximum set only at creation time. There is no `setTimeout` or `extendTimeout` API in `modal@0.12.1` or Modal's gRPC protos.** **Confidence: confirmed by source and docs.**

- **Verified limits ([Sandbox Lifecycle](https://modal.com/docs/guide/sandbox-lifecycle#timeouts), `sdk:dist/index.js:92192-92211`, `92377`):**
  - Default `timeoutMs`: **5 minutes** (`300 s`, `timeoutSecs: params.timeoutMs != void 0 ? params.timeoutMs / 1e3 : 300`).
  - Maximum `timeoutMs`: **24 hours** (`86,400 s`). Both `timeoutMs` and `idleTimeoutMs` must be positive multiples of `1000` (`sdk:dist/index.js:92192-92211`).
  - At timeout, the Sandbox is **terminated** (not paused, unlike Luxor), with `terminationReason: "timeout"` (`terminatedWithError: true`).
  - `modal@0.12.1` has an `experimentalPersistent: true` mode (`sx-` IDs) with `experimentalPause()` / `experimentalResume()` and `persistent_sandbox_session_timeout` (default 1 h), but it is explicitly labeled `EXPERIMENTAL: the API is subject to change` (`sdk:dist/index.d.ts:12472-12497`) and should **not** be used to claim Kubik's `"pause"` capability yet.
- **No dynamic TTL renewal (`renewTtl`):**
  - Audited every method on `Sandbox`, `SandboxService`, `SandboxImplV1`, `SandboxImplV2`, and all protobuf RPC definitions in `sdk:dist/index.d.ts`: **zero** methods or RPCs exist to extend or update a running Sandbox's `timeoutSecs`.
  - **Kubik adapter design for `renewTtl`:**
    - For **Runs** (`create`): set `timeoutMs: Math.min(Math.max(60, Math.ceil(spec.timeoutSeconds) + 60), 86400) * 1000` as a leak safety net (always call `sb.terminate()` in `kill()`).
    - For **Sessions** (`createSessionSandbox`): set `timeoutMs: Math.min(Math.max(60, Math.ceil(spec.maxTtlSeconds)), 86400) * 1000` (and leave `idleTimeoutMs` unset so detached background jobs are not killed while idle). Kubik's lease reaper (`killByRef`) enforces the active Session `ttlSeconds` deadline, while Modal's `maxTtlSeconds` cap (up to 24 h) acts as the hard provider backstop.
    - In `renewTtl(ttlSeconds)`: return `{ providerRenewed: false, note: "Modal sandbox timeout is fixed at creation (capped at maxTtlSeconds, up to 24h); Kubik lease reaper enforces active TTL." }`. (Note: if a Session's total lifetime ever exceeds `maxTtlSeconds` / 24 h, Modal will terminate it at the original ceiling.)

---

## Q8. Exact usage and cost API (`getUsageByRef`)

**Answer: `modal@0.12.1` has no public per-sandbox usage/cost API. Recommend omitting `getUsageByRef` initially and relying on Kubik's `estimateRunCostUsd`, rather than calling private gRPC RPCs.** **Confidence: confirmed by source and docs.**

- **Public SDK surface:**
  - `Sandbox` has **no** `.stats()`, `.cost()`, or `.usage()` method (`sdk:dist/index.d.ts:12379-12700`).
  - The only public cost method is `app.sandboxes.stats({ since, until, groupByTags, tags })` (`sdk:dist/index.d.ts:13041-13066`, `sdk:dist/index.js:79060-79120`), which calls `sandboxGetTimeRangeStats` and yields `{ tags, cost, costByResource }`.
  - **Why `app.sandboxes.stats()` is awkward for `getUsageByRef`:** `since` (and `until`) must fall on a UTC hour boundary, `getUsageByRef(sandboxRef)` receives only a `sandboxId` (not tags or creation time), and [Billing](https://modal.com/docs/guide/billing#generating-billing-reports) notes collection delays of minutes. Tagging every Session with `{ kubik_session_id: spec.sessionId }` would allow querying `app.sandboxes.stats({ since: floorUtcHour(now - 24h), tags: { kubik_session_id } })` only if `sandboxRef` encodes or carries the tag, and lag still needs live probing.
- **Unexposed internal gRPC RPCs:**
  - The bundled protobuf definitions include `SandboxGetStats` (`SandboxGetStatsRequest { sandboxId, since, until }` -> `SandboxGetStatsResponse { cost?, costByResource, durationHours, billedCpuCoreSeconds, billedMemoryGibSeconds }`) and `SandboxGetResourceUsage` (`cpuCoreNanosecs`, `memGibNanosecs`, `gpuNanosecs`) (`sdk:dist/index.d.ts:4760-4823`).
  - However, `sdk:dist/index.d.ts:34-37` explicitly warns: _"direct usage of Modal's gRPC API is discouraged, and no support or compatibility guarantees are provided. Message fields or entire RPCs may be changed or removed without notice."_
- **Recommendation:** Omit `getUsageByRef` in v1 of the Modal adapter (Kubik falls back cleanly to `estimateRunCostUsd` from `sizeTable`), and watch `modal` SDK releases for a public `sandbox.stats()` wrapper.

---

## Q9. Convex `"use node"` bundling and runtime compatibility

**Answer: `modal@0.12.1` bundles cleanly for Convex `"use node"` actions at 2.83 MB with 0 warnings, 0 errors, and no `externalPackages` required.** **Confidence: confirmed by local Convex-equivalent esbuild bundle and runtime test.**

- **Package shape & Node engine floor (`sdk:package.json`, `sdk:README.md:27-29`):**
  - Dual ESM/CJS (`exports["."].import = "./dist/index.js"`, `require = "./dist/index.cjs"`), `"type": "module"`, `"sideEffects": false`.
  - **Runtime floor:** **Node 22 or later** (`sdk:README.md:27`, `@types/node: ^22.15.2`). Note: `package.json` omits an explicit `engines` field, while Kubik's `@kubik-dev/sdk` advertises Node 20+; per `docs/agents/adding-a-provider.md`, document that the Modal provider requires Node 22+ in standalone mode (Convex Node actions run on Node 24 by default, so Convex meets this floor).
  - **Dependencies (7 direct, 45 total packages, 19.4 MiB on disk):** `@grpc/grpc-js@1.14.7` (CJS), `nice-grpc@2.2.0` (CJS), `protobufjs@7.6.6` (CJS), `cbor-x@1.6.12` (ESM/CJS), `long@5.3.2`, `smol-toml@1.9.0`, `uuid@11.1.0`.
- **Native addon check (`cbor-extract`):**
  - Installing `modal@0.12.1` pulls one optional native addon via `cbor-x`'s `optionalDependencies`: `cbor-extract@2.2.3` (`@cbor-extract/cbor-extract-<platform>/node.napi.node`, `binding.gyp`).
  - `modal`'s own `package.json` sets `"allowScripts": { "cbor-extract": false }` (`sdk:package.json:68`).
  - Inside `cbor-x/node-index.js`, loading `cbor-extract` is wrapped in a `try/catch` (`// native module is optional`) and falls back to pure-JS CBOR when unavailable.
- **Local Convex-equivalent esbuild bundle test:**
  - Bundled an entry importing `ModalClient` and 7 Modal error classes using exact `node_modules/convex/dist/cjs/bundler/debugBundle.js` `"use node"` options (`platform: "node"`, `format: "esm"`, `target: "esnext"`, `conditions: ["convex", "module"]`, `splitting: true`, `treeShaking: true`, `minifySyntax: true`, `minifyIdentifiers: true`, `minifyWhitespace: false`, `keepNames: true`, `define: { "process.env.NODE_ENV": '"production"' }`). Note: Convex's `convex-async-hooks-shim` plugin skips `platform: "node"` (`debugBundle.js:55`), so `modal`'s `import { AsyncLocalStorage } from "node:async_hooks"` (`sdk:dist/index.js:86313`) stays a native Node import.
  - **Result:** **0 warnings, 0 errors**, single output `out/entry.js` = **`2,965,297 bytes` (2.83 MB / 2,895.8 KB)**, ~1.2% of Convex's 230 MB code-size limit (inputs: `modal` 2,921.8 KB, `@grpc/grpc-js` 671.8 KB, `protobufjs` 352.5 KB, `cbor-x` 122.7 KB, `nice-grpc` 59.5 KB, `smol-toml` 55.6 KB, `long` 49.8 KB).
  - **Dynamic `require` shims:** esbuild emits its `__require` helper for CJS dependencies (`@grpc/grpc-js`, `nice-grpc`, `protobufjs`, `node-gyp-build-optional-packages`), calling `require` for Node builtins (`net` x7, `http2` x5, `fs` x5, `tls` x3, `events` x2, `stream` x2, `os` x2, `zlib` x2, `url` x2, `path` x2, `util` x2, `dns` x1, `http` x1, `process` x1, `child_process` x1, `module` x1).
  - **Runtime verification (Node 26, `--input-type=module`):**
    - Without `globalThis.require` (pure ESM): fails with `Dynamic require of "process" is not supported`, identical to `@luxorai/sandbox` and Kubik's existing bundled Node providers (`daytona`, `blaxel`, `boxd`, `instabox`), which rely on Convex's Node runtime providing global `require`.
    - With `globalThis.require` AND `cbor-extract` / `.node` explicitly forced to throw (simulating Linux Convex without prebuilt `.node` binaries): **succeeded cleanly**, constructed `ModalClient`, returned `version: "0.12.1"`, and preserved exact `.name` on `InvalidError`, `NotFoundError`, `ResourceExhaustedError`, `TimeoutError`, `SandboxTimeoutError`, `SandboxTerminatedError`, and `SandboxFilesystemFileTooLargeError`.
  - **Verdict:** No `node.externalPackages` needed. Add `modal` as an optional `peerDependency` in `packages/sdk/package.json` and `packages/mcp/package.json`, and as a direct dependency in root `package.json`, with a static `await import("modal")` inside `convex/providers/modal.ts`.

---

## Kubik Integration Verdict

**Verdict: Strong, viable candidate Provider (6th cloud Provider), with three specific design constraints to accommodate cleanly.**

**Strengths:**

- True public OCI image support (`modal.images.fromRegistry(ref)`) with fast cached reuse, making Modal a strong candidate for `imageKind: "oci"` (joining Daytona and Boxd).
- Dynamic signed Preview URLs on any port `1..65535` via `sb.createConnectToken({ port })` (`?_modal_connect_token=...`), enabling `"ports"` capability for `"signed"` / `"auto"` previews.
- Clean binary file I/O (`sb.filesystem`) up to 5 GiB read / unlimited write, plus root access to `/tmp`.
- `$30/mo` free Starter credits with 250 concurrent containers, flexible continuous CPU/RAM sizing (`0.125..64` cores, `128 MiB..336 GiB`), and GPU availability.
- Bundles cleanly into Convex `"use node"` actions (2.83 MB, no `externalPackages`).

**Blockers and gotchas to handle explicitly in the adapter:**

1. **Two-part auth & BYOK fallback trap:** Requires both `MODAL_TOKEN_ID` (`ak-...`) and `MODAL_TOKEN_SECRET` (`as-...`), so HTTP BYOK needs two headers (`X-Kubik-Modal-Token-Id` + `X-Kubik-Modal-Token-Secret`, optional `X-Kubik-Modal-Environment`). Never pass a partial credential pair to `ModalClient` or the missing half will silently read operator `process.env`.
2. **No dynamic TTL extension (`renewTtl`):** Modal has no `setTimeout` / `extendTimeout` API. Sessions must boot with `timeoutMs = Math.min(spec.maxTtlSeconds, 86400) * 1000` (and `idleTimeoutMs` unset), `renewTtl` returns `{ providerRenewed: false, note }`, and Kubik's lease reaper handles active TTL expiry via `killByRef`.
3. **No dynamic public previews:** `access: "public"` must throw `422 preview_unsupported`; `"auto"` and `"signed"` return `createConnectToken` URLs with `expiresAt: null`.
4. **No public per-sandbox cost API (`getUsageByRef`):** Omit `getUsageByRef` in v1 (rely on `estimateRunCostUsd`) until Modal exposes a public per-sandbox stats method.
5. **Plain `Error` throws and 1000 ms rounding:** `timeoutMs` (create and exec) must be a positive multiple of `1000`. Client-side exec timeout throws plain `Error("Deadline exceeded while waiting for exec ...")`, and image build failures throw plain `Error("Image build for ... failed ...")`. Classify both explicitly in `classifyModalError`.
6. **Pre-paid payment method & Node 22+ floor:** Modal Starter requires a payment method on file even for the `$30/mo` free credits, and `modal@0.12.1` requires Node 22+ in standalone mode.

---

## Live-Probe Checklist (Completed 2026-12-27)

All items below were probed on 2026-12-27 with `modal@0.12.1` and real credentials (loaded from `.env.convex`, never printed, every sandbox terminated in `finally`). Results are recorded in the Live Probe Results section above. The original checklist is preserved for future re-verification:

1. **Auth & token format:** Confirm actual `ak-...` / `as-...` token lengths and character sets for the redaction regex, and confirm `ModalClient` fails with `UNAUTHENTICATED` (maps to `401 setup`) on an invalid key pair.
2. **Boot & cold-vs-warm OCI pull timing:** Measure `apps.fromName("kubik-sandboxes", { createIfMissing: true })` + `sandboxes.create` + first `exec` latency on (a) first uncached pull of a pinned public image, (b) second cached create of the same image, and (c) reconnect via `new ModalClient(...)` + `sandboxes.fromId(id)`. Set `baselineBootMs` and `baselineExecMs` from these numbers.
3. **Sizing (`scripts/probe-sizes.ts modal`):** Probe `cpu` values `0.5`, `1.0`, `2.0`, `4.0` (with `memoryMiB` `2048`, `4096`, `8192`, `16384`) on default runtime and `runtime: "vm"` to verify what `nproc` and `/proc/meminfo` report inside the guest! This determines whether Kubik `small`/`medium`/`large`/`xlarge` pass `cpu = vcpu / 2` (physical cores) or `cpu = vcpu`, and locks in exact `hourlyUsd` and `probedAt`.
4. **Custom OCI image probe (`scripts/probe-sizes.ts modal --image <ref>`):** Boot a pinned public image (e.g., `ubuntu:24.04` or `node:22-bookworm-slim` or `oven/bun:1.2-debian`), verify `/etc/os-release`, required tools (`bash`, `setsid`, `tar`, `base64`, `stat`, `dd`), and confirm `/__modal/.bin/modal-sandbox-fs-tools` (`sb.filesystem.writeBytes` / `stat` / `readBytes`) works on arbitrary third-party OCI images.
5. **Detached job survival:** Start a 20 s job via `buildBoxdDetachedStartScript("/tmp/.kubik-jobs/<token>", "sleep 20; echo done; echo oops >&2; exit 3")`, verify start `exec` returns immediately, reconnect from a **second fresh `ModalClient`** via `sandboxes.fromId(id)`, poll with `parseBoxdDetachedPollOutput` while running and after exit, and verify `killDetached` (`kill -TERM -- -<pid>`) terminates a long-running child process group.
6. **Dynamic Preview URL (`createConnectToken`):** On a Sandbox created **without** `encryptedPorts`, start an HTTP server on an arbitrary port (e.g. `3000`) via `sb.exec` after boot, call `sb.createConnectToken({ port: 3000 })`, verify `creds.url` is `https://`, and verify `GET ${creds.url}?_modal_connect_token=${creds.token}` returns `200` and sets the cookie. Inspect exact token/URL format for `redactPreviewErrorText`.
7. **Exec timeout & termination edge cases:** Run `sleep 10` with `timeoutMs: 2000`, record whether `p.wait()` resolves with `137` or throws `"Deadline exceeded while waiting for exec ..."`, and check wall-clock time (especially with an orphaned grandchild holding stdout open). Verify `sb.terminate()` idempotency on an already-terminated Sandbox and verify whether `sb.detach()` + `client.close()` lets the Node process exit cleanly without hanging on gRPC keepalive timers.
8. **Error shapes for bad image & quota/size limits:** Trigger a nonexistent public image (`images.fromRegistry("nonexistent-repo-kubik-test/missing:0.0.1")`) and an oversized request (`cpu: 999`) to capture exact error classes/messages for `classifyModalError` and `reclassifySizeRejection`.
