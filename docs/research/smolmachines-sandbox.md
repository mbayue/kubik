# Smol Machines Research (Candidate Kubik Provider)

- **Scope:** Evaluate Smol Cloud, the hosted platform of [Smol Machines](https://smolmachines.com/), as a candidate Kubik Provider against `SandboxProviderAdapter` (`packages/sdk/src/providers/adapter.ts`) and `docs/agents/adding-a-provider.md`. The local `smolvm` runtime is out of scope except where the SDK drags it in.
- **Sources (primary only):**
  - Live OpenAPI document, [`https://smolmachines.com/openapi.json`](https://smolmachines.com/openapi.json) (title "smolfleet API", version 0.1.0, server `https://api.smolmachines.com`), cited as `openapi: METHOD /path` or `openapi: SchemaName`.
  - Official docs: [llms.txt](https://smolmachines.com/llms.txt), [llms-full.txt](https://smolmachines.com/llms-full.txt), [auth.md](https://smolmachines.com/auth.md), [pricing.md](https://smolmachines.com/pricing.md), [pricing page](https://smolmachines.com/pricing), [Cloud Quick Start](https://smolmachines.com/docs/cloud), [Cloud API Reference](https://smolmachines.com/docs/cloud/api-reference), [Lifecycle, Storage, and Networking](https://smolmachines.com/docs/cloud/lifecycle-storage-networking), [Registry](https://smolmachines.com/docs/cloud/registry), [Error Handling](https://smolmachines.com/docs/guides/error-handling), the `cloud-machine`, `cloud-errors` and `cloud-usage` [skill packets](https://smolmachines.com/docs/guides/skills), [Terms](https://smolmachines.com/terms), [Privacy](https://smolmachines.com/privacy), [Acceptable Use Policy](https://smolmachines.com/legal/acceptable-use).
  - npm package `smolmachines@1.45.16` (published 2026-12-27), unpacked with `npm pack`, cited as `sdk:<path>:<line>`.
  - [smol-machines/smol](https://github.com/smol-machines/smol) (commit `2d48ed7` at inspection) and [smol-machines/smolvm](https://github.com/smol-machines/smolvm).
  - Kubik repo and the installed Convex bundling docs (`node_modules/convex/docs/functions/bundling.mdx`).
- **Live probes:** [Initial results](#live-probe-results-2026-12-27) and [follow-up results](#follow-up-live-probe-2026-12-28) from the configured account.
- **Date inspected:** 2026-12-28

---

## Summary

| #   | Question           | Answer                                                                                                                                                                                               | Confidence                                 |
| --- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ |
| 1   | Cloud vs local     | Smol Cloud is a plain HTTPS REST API over persistent microVMs. No local `smolvm` binary is needed. WebSocket is only for interactive terminals and attach. No E2B-compatible endpoint is documented. | Confirmed by OpenAPI + docs                |
| 2   | SDK and bundling   | `smolmachines@1.45.16` (Apache-2.0) is a JS cloud client plus an optional native engine per platform. A zero-dependency `fetch()` adapter covers everything Kubik needs and is the recommendation.   | Confirmed by source + bundle test          |
| 3   | Auth and BYOK      | One key, `smk_...`, sent as `Authorization: Bearer`. Env `SMOL_CLOUD_TOKEN`. The SDK also falls back to `SMOL_CLOUD_URL` and a saved CLI login.                                                      | Confirmed                                  |
| 4   | Pricing            | standard ($0), pro ($20), startup ($150), enterprise. No Free or Team plan. $0.05 per active vCPU-hour, $0.01 per GB-hour in use, $0.02 minimum per running machine-hour. `active-cpu`.              | Confirmed by pricing page + live rate card |
| 5   | Sizing and regions | Free-form `resources.cpus` and `resources.memoryMb`. Pro (16 vCPU / 24 GB) covers all four Kubik sizes. No region parameter; data is processed on Google Cloud in US regions.                        | Sizing by docs; regions by privacy policy  |
| 6   | Images             | Any OCI image (`source.type: "image"`) or a `.smolmachine` artifact. No default image: `source` is required.                                                                                         | Confirmed; required tools need probe       |
| 7   | Exec and jobs      | Buffered exec, SSE stream, resumable execs and native jobs. Use process groups for descendant cleanup and surface resumable output gaps.                                                             | Live probes and OpenAPI                    |
| 8   | Files              | `PUT`/`GET /v1/machines/{id}/files/{path}`; Kubik's 25 MiB and 64 MiB limits passed byte-exact round trips.                                                                                          | Live probe                                 |
| 9   | Previews           | Up to 16 ports, changeable live. Public ingress, or port links with a native TTL of 60 to 86,400 s (maps to Kubik `signed`).                                                                         | Confirmed by OpenAPI + docs                |
| 10  | Lifecycle          | `ttlSeconds` (hard delete), `autoStopSeconds`, `ephemeral`, `keepalive`. **TTL cannot be changed after create.**                                                                                     | Confirmed                                  |
| 11  | Usage              | `DELETE ?includeUsage=true` returns settled cost; `GET /v1/machines/{id}/usage` answers for 30 days, current billing period only.                                                                    | Confirmed; storage attribution needs probe |
| 12  | Verdict            | **Conditional Go.** BYOK is clean. A shared operator key is blocked by the Acceptable Use Policy without written agreement.                                                                          | See verdict                                |

---

## Q1. Cloud vs local architecture

**Answer: Smol Cloud is a hosted control plane over smolvm microVMs, reached purely over HTTPS. Kubik needs no local `smolvm`, no native binary and, for Run and Session features, no WebSocket.**

- Smol Machines separates three products: `smolvm` (local engine), smol cloud (hosted), and the `smol` SDK/CLI that targets either ([llms.txt](https://smolmachines.com/llms.txt)).
- Resources Kubik would use (`openapi.json`, [API reference](https://smolmachines.com/docs/cloud/api-reference#core-resources)):
  - **Machines:** `POST/GET /v1/machines`, `GET/DELETE /v1/machines/{id}`, `start`, `stop`, `pause`, `resume`, `resize`, `keepalive`.
  - **Exec:** `POST .../exec`, `POST .../exec/stream` (SSE), `POST .../execs` (resumable), `.../sessions` (shared cwd and env), `GET .../exec/interactive` (WebSocket terminal).
  - **Jobs:** `POST/GET .../jobs`, `GET .../jobs/{job_id}`, `GET .../jobs/{job_id}/output`, `POST .../jobs/{job_id}/cancel`.
  - **Files:** `GET/PUT .../files/{path}`.
  - **Checkpoints and branches:** `.../checkpoints`, `/v1/checkpoints/{id}/restore`, `.../branches`. Not needed by Kubik.
  - **Ports:** `PUT .../ports`, `POST/DELETE .../port-links`, `POST .../connect-token`, `GET .../connect/{port}`.
- **E2B compatibility:** none found. The OpenAPI document and docs contain no E2B-compatible endpoint; "E2B" appears in the docs only when naming other products. Use the native API.
- A newly created machine is **stopped**. `start: true` creates it running, and if that start fails the machine is deleted and the error returned (`openapi: POST /v1/machines`). An exec on a stopped machine starts it ([Cloud Quick Start](https://smolmachines.com/docs/cloud)).

---

## Q2. SDK, REST API and Convex bundling

### The `smolmachines` package

- `smolmachines@1.45.16`, Apache-2.0, `engines.node >= 18`, no `dependencies`; four `optionalDependencies` holding native builds: `smolmachines-darwin-arm64`, `-linux-x64-gnu`, `-linux-arm64-gnu`, `-win32-x64-msvc` (`sdk:package.json`). 857 KB unpacked for the JS package.
- The native packages are large: `smolmachines-linux-x64-gnu` is 118,954,426 bytes unpacked and `-linux-arm64-gnu` 104,792,993 (`npm view ... dist.unpackedSize`). The Windows build contains a `.node` addon, `smol-vmm.exe`, `krun.dll`, `libkrunfw.dll` and an agent rootfs.
- The cloud path is pure JS over global `fetch` (`sdk:dist/transport.js:1029-1096`). The native addon is loaded lazily only for local machines (`sdk:dist/native.js`, `getNapiMachine`), through a `require` hidden from bundlers (`sdk:dist/runtime-require.js`).
- Release cadence is very high: 111 versions since 2026-06-03, several per day ([releases](https://github.com/smol-machines/smol/releases)).

### REST API

Base URL `https://api.smolmachines.com`. Errors are RFC 9457 `application/problem+json` with `code`, `detail`, `retryable` (`openapi: ErrorResponse`). The API version is 0.1.0 and the docs warn that new fields "can precede this document" ([llms.txt](https://smolmachines.com/llms.txt)).

### Local Convex-equivalent bundle test

esbuild 0.27.0, `platform: "node"`, `format: "esm"`, `target: "esnext"`, `splitting: true`, `treeShaking: true`, `keepNames: true`, `conditions: ["convex","module"]`, in a throwaway directory outside the repo (deleted afterwards). Local Node 26.14.0. Each entry created a machine with an invalid key.

| Variant                   | Output                                                                                                                  | Runtime result                                                                                                                                                                                 |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| SDK bundled               | 173,257 bytes (131,884 with Convex-style `minifySyntax` + `minifyIdentifiers`), 1 file, 10 inputs, 0 errors, 0 warnings | Pure ESM **fails**: `Dynamic require of "node:crypto" is not supported`. With a global `require` shim (simulating Convex's CJS environment) it works and returns `SmolError` 401 `unknown_key` |
| SDK external              | 604 bytes (550 minified)                                                                                                | Works, 401 `unknown_key`                                                                                                                                                                       |
| Zero-dependency `fetch()` | 536 bytes (480 minified)                                                                                                | Works, 401 `unknown_key`                                                                                                                                                                       |

The bundle and runtime tests ran the minified builds. A real Convex push was not run.

### SDK vs pure `fetch()`

|                      | `smolmachines` SDK                                                                                                                                                                   | Pure `fetch()`               |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------- |
| Convex               | Bundles, relies on the `require` shim; no `externalPackages` needed. If externalized, a Linux install adds about 105 to 119 MB of optional native code against Convex's 230 MB limit | Nothing to configure         |
| Abort                | Aborting stops reading but does not `DELETE` the resumable exec, so the command keeps running (`sdk:dist/transport.js:1213-1256`)                                                    | Adapter sends the `DELETE`   |
| Credential isolation | Env and CLI-file fallbacks (Q3)                                                                                                                                                      | Only what the adapter passes |
| Coverage             | No `signed` port-link TTL option is sent (`sdk:dist/transport.js:1947` posts no body)                                                                                                | Full API                     |
| Churn                | Several releases a day                                                                                                                                                               | REST 0.1.0, also young       |

**Recommendation: pure `fetch()` REST adapter.** Kubik's surface is about a dozen endpoints. The SDK is useful as a reference for retry rules (`sdk:dist/transport.js:943-1013`): retry 429 for any call; retry 502/503/504 only for idempotent calls; never resend a create or plain exec.

---

## Q3. Auth and BYOK

- **Credential:** one API key. No org, region or workspace value is required: "an API key always acts in the account it was minted for" (`openapi: securitySchemes.ApiKeyAuth`). The `Smol-Tenant` header applies to user logins only.
- **Header:** `Authorization: Bearer smk_...` ([auth.md](https://smolmachines.com/auth.md)).
- **Format:** prefix `smk_`. Length and character set are not documented. **Needs live probe.**
- **Scopes:** keys carry scopes. Kubik needs `machine:create`, `machine:read`, `machine:exec`, `machine:files`, `machine:delete`, and optionally `usage:read` ([auth.md](https://smolmachines.com/auth.md#3-mint-narrower-keys-for-your-own-agents)). `machine:create` is also needed for `keepalive`, `port-links`, `stop` and `ports`.
- **Invalid key probe (live):** 401 `{"code":"unknown_key","detail":"unknown API key","retryable":false,...}`; no header gives 401 `code: "unauthorized"`.
- **SDK fallbacks:** `conn.apiKey ?? process.env.SMOL_CLOUD_TOKEN`, then a saved `smol auth login` session or CLI config file; base URL is `conn.baseUrl ?? SMOL_CLOUD_URL ?? CLI endpoint ?? default` (`sdk:dist/transport.js:2175-2227`). An operator env var could therefore redirect a BYOK key to another host. A `fetch()` adapter must hardcode the base URL.
- **Env var names:** `SMOL_CLOUD_TOKEN` (official), `SMOL_CLOUD_URL` (do not read it for BYOK) ([Cloud Quick Start](https://smolmachines.com/docs/cloud#1-create-an-account-and-api-key)).
- **Recommended Kubik mapping:** provider id `smolmachines`, `ProviderCredentials.smolmachinesApiKey`, header `X-Kubik-Smolmachines-Key`, env `SMOL_CLOUD_TOKEN`.
- **Redaction (all seven copies: `convex/http.ts`, `convex/providers/sentry.ts`, `src/lib/sentry.ts`, `packages/sdk/src/providers/adapter.ts`, `packages/sdk/src/providers/streamRedactor.ts`, `packages/cli/src/redact.ts`, `packages/mcp/src/redact.ts`):**
  - Key: `(?<![A-Za-z0-9])smk_[A-Za-z0-9_-]{16,}` (tighten after seeing a real key).
  - Field and header names: `smolmachinesApiKey`, `x-kubik-smolmachines-key`.
  - Port link URLs are credentials: `https://p<port>-<token>.<appsDomain>` (`openapi: POST /v1/machines/{id}/port-links`). Add a host rule once the apps domain and token shape are known.
  - WebSocket tickets are `wst_...` and the key may appear as `access_token=` in a URL ([interactive terminal](https://smolmachines.com/docs/cloud/api-reference#interactive-terminal)). Kubik should use neither.

---

## Q4. Pricing, plans, Pro limits and `billingModel`

**Plans are standard, pro, startup and enterprise.** There is no Free or Team plan; "free plan" in the docs refers to an account before its first payment ([pricing.md](https://smolmachines.com/pricing.md)).

| Plan       | Fee        | Usage credit     | Storage included | Machines     | vCPU / RAM / disk per machine |
| ---------- | ---------- | ---------------- | ---------------- | ------------ | ----------------------------- |
| standard   | $0         | sign-up $10 once | none             | 20           | 8 / 16 GB / not published     |
| **pro**    | $20/month  | $20/month        | 100 GB           | 100          | 16 / 24 GB / 200 GB           |
| startup    | $150/month | $150/month       | 1 TB             | 1,000        | 32 / 32 GB / 200 GB           |
| enterprise | custom     | per contract     | per contract     | per contract | per contract                  |

**Rates** (same on every self-serve plan; [pricing.md](https://smolmachines.com/pricing.md), live `GET https://api.smolmachines.com/v1/pricing`):

| Resource                                                          | Price |
| ----------------------------------------------------------------- | ----- |
| CPU, per vCPU-hour **used**                                       | $0.05 |
| Memory, per GB-hour **in use**                                    | $0.01 |
| Running minimum per machine-hour (CPU and memory count toward it) | $0.02 |
| Storage per GB-month above allowance (running or stopped disks)   | $0.04 |
| Egress per GB                                                     | $0.07 |

The live rate card returned `cpuHourMicros: 50000`, `memoryGbHourMicros: 10000`, `minimumHourMicros: 20000`, `baseHourMicros: 0`, `diskGbHourMicros: 0`, `egressGbMicros: 70000`. A new machine bills at least one minute at its configured size ([pricing](https://smolmachines.com/pricing)). The `cloud-usage` skill packet (verified 2026-11-09) still shows a $0.04 base fee per machine-hour, so rates have changed recently. Exec calls are free.

**Limits and behavior that matter:**

- **Concurrency:** docs state a running-machine ceiling counted over `started`, `creating` and `pausing`; read the account's real values from `GET /v1/account` (`effectiveMaxConcurrentMachines`, `effectiveMaxCpus`, `effectiveMaxMemoryMb`, `effectiveMaxMachines`) ([plan limits](https://smolmachines.com/docs/cloud/api-reference#plan-limits)). Stopped machines still use a machine slot.
- **New Pro hold:** "A plan an account subscribed to itself runs the free plan's concurrent machines and vCPUs per machine until its first payment or subscription is a week old" (same section). Check the account before probing `xlarge`.
- **Rate limit:** about 10,000 requests per period, with `ratelimit-*` headers (`cloud-errors` packet). Long-polls are bounded at 4 per machine, 64 per account, 128 per node ([jobs](https://smolmachines.com/docs/cloud/api-reference#commands-and-sessions)).
- **Session or TTL maximum:** none documented. Kubik's own 24 h cap applies.
- **Credit exhaustion:** running work continues 48 hours, then machines stop and creates return 402; the 7-day data deletion applies to standard only ([usage and account](https://smolmachines.com/docs/cloud/api-reference#usage-and-account)). Prepaid credits expire after 12 months ([Terms](https://smolmachines.com/terms)).
- **Egress rules:** outbound defaults to **open**. `network.mode` is `open`, `blocked` or `allowCidrs` (`openapi: MachineNetwork`). `blocked` also blocks the in-guest image pull.
- **`billingModel: "active-cpu"`.** Memory is also billed on use, not allocation. The catalog price should be the full-use worst case (as for Boxd): small $0.07/h, medium $0.14/h, large $0.28/h, xlarge $0.56/h. These are computed from list rates; `probedAt` still requires the size probe.

---

## Q5. Sizing and regions

- **Parameters:** `resources: { cpus: int, memoryMb: int, diskGb?: int, diskDurability?: "full" | "deferred" }` (`openapi: MachineResources`). Unknown top-level `cpus`/`memoryMb` are silently ignored (`cloud-machine` packet), so a wrong body shape yields the default size.
- **Default when omitted: 4 vCPU and 8,192 MB** ([Machines](https://smolmachines.com/docs/cloud/api-reference#machines)). Always pass `resources`.
- **Kubik tiers:** `{1, 2048}`, `{2, 4096}`, `{4, 8192}`, `{8, 16384}`. All fit Pro and standard ceilings. No list of discrete classes is documented. **Needs live probe** for the values seen inside the guest.
- **Architecture:** `source.arch` accepts `amd64` or `arm64` (`openapi: MachineSource`). Set `"amd64"` explicitly.
- **Regions:** no region field exists in the create schema and no region list is published. The [Privacy Policy](https://smolmachines.com/privacy) says compute is on Google Cloud in US regions and data is processed in the United States. `api.smolmachines.com` resolved to `34.60.186.165`, inside Google's published `us-central1` range; that locates the API front door only, not the worker nodes.
- **Rejections** ([plan limits](https://smolmachines.com/docs/cloud/api-reference#plan-limits), [errors](https://smolmachines.com/docs/cloud/api-reference#errors-and-request-ids), `cloud-errors` packet):

| Case                                 | Status / code                                                       | Detail text                                              | Kubik class         |
| ------------------------------------ | ------------------------------------------------------------------- | -------------------------------------------------------- | ------------------- |
| Machine count ceiling                | 422 `unprocessable`                                                 | `machine count quota exceeded: ...`                      | `infra`             |
| Running ceiling (at start)           | 422                                                                 | `concurrency limit reached: ...`                         | `infra`             |
| Size over plan                       | 422                                                                 | `machine size exceeds what ... can run` (unpaid wording) | `infra`             |
| No node of the arch                  | 422                                                                 | `no ready <arch> node`                                   | `infra`             |
| Capacity                             | 503 `insufficient_capacity` (documented for branches), 503 on start |                                                          | `infra`             |
| Balance, card, budget, egress budget | 402 `payment_required`                                              |                                                          | `infra` (fail over) |
| Rate limit                           | 429 `too_many_requests` + `Retry-After`                             |                                                          | `infra`             |
| Bad body                             | 422 `unprocessable` or 400 `bad_request`                            |                                                          | `setup`             |

**Gotcha:** quota refusals and schema errors share `422 unprocessable`, so the adapter must classify on `detail`. `reclassifySizeRejection` would not match `concurrency limit reached` (no `quota`, `capacity`, `vcpu` or `memory`), so handle it explicitly.

---

## Q6. Custom images (`imageKind`)

- `source` is required and tagged: `{"type":"image","reference":"..."}` for OCI, `{"type":"smolmachine","reference":"..."}` for packed artifacts (`openapi: MachineSource`). **There is no default image and no default toolset.** Kubik must choose and pin one.
- The [public catalog](https://smolmachines.com/registry) has `library/` artifacts including `alpine`, `debian`, `node`, `go`, `nginx`, `claude`, `codex`. For `smolmachine` sources a bare name resolves to your own artifact, then `library/`, then Docker Hub ([Registry](https://smolmachines.com/docs/cloud/registry#cloud-support-status)). Use fully qualified references for `image` sources to avoid surprises.
- Private registries need `PUT /v1/registry/credentials` ([Registry](https://smolmachines.com/docs/cloud/registry#cloud-support-status); not in the OpenAPI document). Kubik only needs public references.
- The image is pulled inside the guest, so networking must allow it. The docs record Docker Hub `TOOMANYREQUESTS` refusals for anonymous pulls and suggest `mirror.gcr.io` or `public.ecr.aws` mirrors.
- **Workload command:** without `command`, the image's own entrypoint runs. An interpreter or shell image exits at once and is relaunched, and an exec can land in the gap (1 in 20 in the docs' measurement, on a local host). Pass `"command": ["sh","-c","while true; do sleep 3600; done"]`. A create with `start: true` on an image with no command returns 400.
- **Errors:** 404 for a missing image or tag (with `start: true`); 422 for an image it cannot pull (`openapi: POST /v1/machines`). Keep these `setup`, as Kubik's image rules require.
- **Verdict:** declare `imageKind: "oci"` only after `scripts/probe-sizes.ts smolmachines --image <pinned-ref>` prints `PASS` for `bash`, `setsid`, `tar`, `base64`, `stat`, `dd`. Alpine lacks `bash`, so the default image should be a pinned Debian or Ubuntu based one.

---

## Q7. Exec, streaming, timeouts, abort and detached jobs

### Exec paths

- **`command`** is an argv array, or one string run with `sh -lc` ([Commands](https://smolmachines.com/docs/cloud/api-reference#commands-and-sessions)). For Kubik's `bash` runtime send `["bash","-lc", cmd]`.
- **Fields:** `cwd`, `env`, `user`, `stdin`, `timeoutSeconds`, `stream`, `background` (`openapi: MachineCommandRequest`).
- **Buffered `POST .../exec`:** returns `exitCode`, `durationMs`, text `stdout`/`stderr` (capped at 1 MiB, with truncation flags) and untruncated `stdoutB64`/`stderrB64` (`openapi: MachineExecResponse`). A failed command is still HTTP 200.
- **SSE `POST .../exec/stream`:** `event: stdout|stderr|error|exit`, exit data `{"exitCode": N}`, never truncated. Text, not byte-exact.
- **Resumable `POST .../execs`:** the node owns the command. Choose `execId` for an idempotent start, read `GET .../execs/{execId}?after=<next>&wait=<=25` (base64 chunks tagged `stdout`/`stderr`, one shared offset space) until `done`, then `DELETE`. Default timeout 600 s. The node keeps 8 MiB of unread output; a reader away over two minutes can lose bytes. Old nodes answer 501 (`openapi: POST /v1/machines/{id}/execs`, `GET .../execs/{exec_id}`).
- **Interactive WebSocket:** not needed.

### Timeouts and abort

- A command that hits `timeoutSeconds` returns **exit code 124** (`cloud-errors` packet: `sleep 30` with `timeoutSeconds: 3` gave 200, `exitCode 124`). A missing executable gives 255.
- Exec default timeout is 600 s ([Commands](https://smolmachines.com/docs/cloud/api-reference#commands-and-sessions): resumable exec timeout defaults to 600 "like `exec`"). Always pass it explicitly.
- **Kill:** `DELETE .../execs/{execId}` "Kills the command if it is still running". Nothing documents that dropping a buffered or SSE exec request kills the command. **Use resumable execs for Run and Session exec**, and `DELETE` on abort, with `exec/stream` only as the 501 fallback.
- **JSON request cap:** 1 MiB ([Files](https://smolmachines.com/docs/cloud/api-reference#files)).
- `503 machine_interrupted` means the command may have partly run; never retry it automatically.

### Detached jobs (native)

| Kubik method    | Smol Cloud                                                                                                                                    |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `startDetached` | `POST .../jobs` `{command, cwd, env, user, timeoutSeconds}` returns 202 with `id`. No PID is reported. Requires `sh`                          |
| `pollDetached`  | `GET .../jobs/{job_id}` for state, then `GET .../jobs/{job_id}/output?stream=stdout\|stderr&offset=&limit=` (default 262,144, max 1,048,576)  |
| `killDetached`  | A separate Bash exec verifies the guest process group and sends TERM, then KILL if members remain. Native cancel can leave descendants alive. |

Native job reads map directly onto `stdoutOffset` and `stderrOffset`. Use a `setsid` wrapper and verify its PGID before signalling the group. Caveats:

- `MachineJobOutput` includes `offset`, `nextOffset`, `data`, optional `dataB64`, `eof`, `stream` and `size`. It has no `lost` field. Kubik inserts a gap marker when the response starts after the requested offset so detached polls can still deliver the available logs. Resumable exec uses the reported `lost` range to fail an exec whose complete output cannot be returned.
- The normal job wrapper removes its PID file. The cancellation marker remains in guest `/tmp` for subsequent polls and jobs cancelled before launch. Teardown retains the verified PGID if descendants may still be present so a retry can signal them after the leader disappears. Any remaining marker and PGID files are removed with the ephemeral machine.
- Native cancel sent `SIGTERM` and left a child alive. A second exec with TERM/KILL escalation cleared the tested group. See [process-group cancellation](#process-group-cancellation).
- A job is `lost` if the machine stops or restarts.
- Reading job output **wakes a stopped machine**, which restarts billing.
- A running job keeps the machine from auto-stopping (except before first payment).
- Do not use `wait=` from Kubik polls on a shared key, because of the 64-per-account long-poll bound.

---

## Q8. Files and archives

- `PUT /v1/machines/{id}/files/{path}` (raw body, path without leading slash, parents created, `mode`/`uid`/`gid` query) returns 204; `GET` on the same path returns the bytes (`openapi: /v1/machines/{id}/files/{path}`).
- **Upload cap:** 1 GiB with a declared `Content-Length`, 100 MiB without (100 MiB on engines older than smolvm 1.31.0); an upload idle for 60 s gets 408 and writes nothing ([Files](https://smolmachines.com/docs/cloud/api-reference#files)). Connect route bodies are capped at 10 MiB.
- **Download cap:** not documented server-side. The SDK allows 100 MiB (`sdk:dist/transport.js:866`). Direct REST GET passed the live 64 MiB check.
- **Kubik caps:** 25 MiB files and 64 MiB archives fit.
- **Refused paths:** `/proc`, `/sys`, `/dev`, `/etc/resolv.conf`, `/etc/smolvm-host-trust` (422); `..` (400). Encode each path segment (`sdk:dist/transport.js:913-918`).
- **Persistence:** `/tmp`, `/run`, `/dev/shm` are empty after a restart; `/workspace` persists ([Paths that do not persist](https://smolmachines.com/docs/cloud/lifecycle-storage-networking#paths-that-do-not-persist)).
- **Archives:** no native archive endpoint for this use. Upload the `tar.gz` then `tar -xzf` over exec; create with `tar -czf`, size-check, then `GET`. Bound `readFile` with `buildRemoteRegularFileSizeProbeCommand` before downloading.

---

## Q9. Ports and preview URLs

- **Declare at create** `ports: [{port}]` (max 16), or **change live** with `PUT /v1/machines/{id}/ports`, which **replaces the whole list** (read, merge, write). A started machine serves new ports at once ([Ingress](https://smolmachines.com/docs/cloud/lifecycle-storage-networking#ingress-and-published-ports)). The service must listen on `0.0.0.0`.
- **Private by default.** A published port is reachable only with API auth at `/v1/machines/{id}/connect/{port}`.
- **Public:** `public: true` at create, or `POST /v1/machines/{id}/public` (needs a published port and a lowercase DNS-safe name). `url` is the ingress URL of the first port only.
- **Port links (login-free):** `POST /v1/machines/{id}/port-links` returns `urls` keyed by port, `https://p<port>-<token>.<appsDomain>`. With `{"ttlSeconds": 60..86400, "port": N}` each call issues a new expiring link and `expiresAt`; without a body the link lasts until `DELETE .../port-links` (`openapi: CreatePortLinksRequest`, `PortLinksResponse`).
- **Kubik mapping:**
  - `signed` (and `auto`): port link with `ttlSeconds` from `resolveSessionPreviewTtlSeconds` (Kubik's 60 to 3600 clamp fits), returning the native `expiresAt`. With less than 60 s left on the Session, the adapter fails with `session_expired` and sends no request.
  - `public`: `public: true` exposes every published port and only `url` covers the first one, so either use non-expiring port links or treat `public` as unsupported. Recommend returning a signed link for `auto` and `preview_unsupported` for explicit `public` until probed.
- **Security gotcha:** the `cloud-machine` packet states that ingress "forwards the caller's `authorization` header, the account key, to whatever listens". Never send the API key to a preview URL or proxy user traffic through the connect route.
- **Concurrent port updates (limitation, 2026-12-29):** `PUT ports` replaces the whole list and the request carries no version. The adapter runs updates to one machine in turn within one process. The API's 409 only covers writers whose PUTs overlap. A PUT that starts after another writer's PUT finished still replaces that writer's port.
  - 2026-12-30 live probe confirmed: stale GET-then-PUT returned HTTP 200 (outcome=overwritten; portA=4101, portB=4102, portBStillPresent=false, finalPorts=[3000,4101]).
- **Idle interaction:** a published port makes the machine subject to a platform idle stop unless the plan allows always-on (Pro does) and `autoStopSeconds: 0` or an explicit value is set.
- **Custom domains:** supported (`/v1/custom-domains`), public only. Not needed.

---

## Q10. Lifecycle, TTL, idle timeout and cleanup

- **Create-time controls** ([Automatic cleanup](https://smolmachines.com/docs/cloud/lifecycle-storage-networking#automatic-cleanup)):
  - `ttlSeconds`: machine is **deleted** this long after creation, regardless of activity.
  - `autoStopSeconds`: stop (or pause, with `idleAction`) after inactivity; `0` never. Exec, files and ingress count as activity.
  - `ephemeral`: delete instead of keep once stopped.
  - Sweeps run every 15 s with up to 60 s offset, so expect up to about 75 s lag.
- **Renewal:** `POST .../keepalive` resets only the idle clock. "Nothing changes `source`, `command`, `workdir`, `autoStopSeconds`, `idleAction`, `ttlSeconds`, `ephemeral` ... on an existing machine." **There is no `renewTtl`.**
- **Recommended shape:**
  - Run: `ephemeral: true`, `ttlSeconds` = timeout + grace, `autoStopSeconds: 0`.
  - Session: `ephemeral: true`, `ttlSeconds: maxTtlSeconds`. Set `autoStopSeconds` to allow the maximum supported Session duration. Keepalive can refresh the idle timer if needed. `renewTtl` returns `{ providerRenewed: false, note }` for the fixed Provider hard TTL and Kubik's own sweeper enforces the renewable Session deadline.
  - Always set label `smol.recovery: off` and a `kubik-` name plus label for reconciliation (`GET /v1/machines?label=`).
- **Billing by state:** stop and pause end compute charges but disks still count toward storage; delete ends it ([pricing](https://smolmachines.com/pricing), [Stop and Delete](https://smolmachines.com/docs/cloud/lifecycle-storage-networking#lifecycle)).
- **Zero-leak teardown:** `DELETE /v1/machines/{id}?includeUsage=true`, treat 404 as done. Never create `filesystems`, `mounts`, `cacheDisk`, checkpoints, branches or stored credentials (they outlive the machine or block delete: 409 with live branches). Optional confirmation: `GET /v1/machines/{id}/deletion` returns `executionGone`.
- **Before first payment** every machine stops 3 hours after last use and only one may run. A paid Pro account should not be in this state; verify.

---

## Q11. Usage and cost settlement (`getUsageByRef`)

- `GET /v1/machines/{id}/usage` returns `{ machineId, from, to, usage, cost }`; `cost` is in integer **micros** (`cpuMicros`, `memoryMicros`, `baseMicros`, `diskMicros`, `egressMicros`, `totalMicros`); `usage` has `totalUptimeSeconds`, `cpuHours`, `memoryGbHours`, `diskGbHours`, `egressGb` (`openapi: MachineUsageResponse`).
- **Settlement:** CPU and memory accrue every few minutes while running, but "Stop and delete take a synchronous final metering sample, so usage is fully settled the moment a machine ends" ([usage and account](https://smolmachines.com/docs/cloud/api-reference#usage-and-account)). `DELETE ?includeUsage=true` returns it directly.
- **After delete:** readable for 30 days, **current billing period only**; a machine deleted in an earlier month reads 0.
- **Org level:** `GET /v1/account` (plan, limits, `periodUsage`, `periodCost`, `prepaidCreditMicros`) and `GET /v1/usage`. `GET /v1/billing/meters` needs `admin`.
- **Kubik mapping:** `getUsageByRef` first confirms the machine is gone or stopped, else returns null. Then `{ costUsd: cost.totalMicros / 1e6, exact: true, vcpuSeconds: cpuHours * 3600, memGiBSeconds: memoryGbHours * 3600, runningSeconds: totalUptimeSeconds, currency: "usd" }`. Return null if both uptime and cost are zero (month rollover).
- **Caveats:** `totalMicros` is list value before plan credit. How per-machine `diskMicros` and `egressMicros` treat the account allowance is not documented. The usage schema says GB while Kubik says GiB. **Needs live probe.**

---

## Q12. Fit verdict

### Verdict: Conditional Go for BYOK

Technically this is a strong fit: a clean single-key REST API that needs no SDK, free-form sizing, OCI images, native detached jobs with per-stream offsets, expiring preview links and a settled per-machine cost returned by delete.

Conditions:

1. **Shared operator key (blocker for that mode):** the [Acceptable Use Policy](https://smolmachines.com/legal/acceptable-use) forbids "reselling the service or offering it to third parties as your own infrastructure without our written agreement". Running other users' Kubik sandboxes on the user's Pro account plausibly falls under this. Get written agreement, or ship BYOK-only (and do not set `SMOL_CLOUD_TOKEN` on the hosted deployment).
2. Recover timed-out creates by exact name. Supervise detached commands in a process group, retain Provider output offsets and surface reported gaps. Verify readiness before work and keep file and exec requests away from machines that should stay stopped.
3. Set the Provider hard TTL to Kubik's maximum Session lifetime at creation. Let Kubik enforce the renewable Session deadline and report that the Provider hard TTL cannot be renewed. Use the reported per-machine cost. See the [follow-up probe](#follow-up-live-probe-2026-12-28).

Other risks: API version 0.1.0 with very frequent releases and recently changed pricing; US only; young `smol` repo (52 stars; `smolvm` has about 7.5k).

### Recommended catalog descriptor (fill only after the probe)

```ts
{
  id: "smolmachines",
  name: "Smol Machines",
  kind: "real",
  capabilities: ["ports", "pause", "background"],
  imageKind: "oci", // only after the image probe prints PASS
  sizeTable: {
    default: /* small */ { vcpu: 1, memoryGb: 2, hourlyUsd: 0.07, probedAt: "<probe date>" },
    sizes: {
      small:  { vcpu: 1, memoryGb: 2,  hourlyUsd: 0.07, probedAt: "<probe date>" },
      medium: { vcpu: 2, memoryGb: 4,  hourlyUsd: 0.14, probedAt: "<probe date>" },
      large:  { vcpu: 4, memoryGb: 8,  hourlyUsd: 0.28, probedAt: "<probe date>" },
      xlarge: { vcpu: 8, memoryGb: 16, hourlyUsd: 0.56, probedAt: "<probe date>" },
    },
  },
  pricing: { vcpuHourUsd: 0.05, gbHourUsd: 0.01, hourlyUsd: 0.07, billingModel: "active-cpu" },
  baselineBootMs: 0, // measure
  baselineExecMs: 0, // measure
}
```

`SandboxCreateSpec` mapping: `POST /v1/machines` with `{ name, labels, source: {type: "image", reference, arch: "amd64"}, command: keepalive loop, resources: {cpus, memoryMb}, network: {mode: "open"}, ephemeral: true, ttlSeconds, autoStopSeconds, start: true }`. Set a client timeout above a boot; after a timeout or retry 409, find the machine by `name` and delete or reuse it. `killByRef` uses the machine `id`.

### Gotchas checklist for the adapter

- Default size is 4 vCPU / 8 GB and misplaced `cpus` fields are silently dropped.
- Default egress is open.
- 422 covers both quota and schema errors.
- Exec on a stopped machine restarts it.
- Aborting an HTTP request does not kill a resumable exec; send `DELETE`.
- Interpreter images need a keepalive workload command.
- Ingress forwards `authorization` to the guest.

### Live-probe checklist (after `SMOL_CLOUD_TOKEN` is in `.env.convex`)

Delete every created machine in `finally`; never print the key or port-link URLs.

1. `GET /v1/account` and `GET /v1/me`: plan is pro, effective limits, concurrency hold, scopes, key length and character set.
2. Create each size with `start: true`, `arch: "amd64"`; read `nproc` and `/proc/meminfo`; record create-to-ready and exec latency.
3. Request an oversize machine (for example 32 vCPU) and record status, `code`, `detail`; confirm nothing was created.
4. Image probe: a pinned Debian/Ubuntu image and `node` image; print `/etc/os-release`; check `bash setsid tar base64 stat dd`; record errors for a missing tag and a private image; check Docker Hub rate limiting.
5. Exec: stderr, `exitCode`, timeout 124, over 1 MiB output, resumable exec start/read/`DELETE`; confirm the process is gone. Drop an `exec/stream` connection and check whether the process survives. Check for 501.
6. Jobs: start, poll both offsets, cancel a process tree and a `SIGTERM`-ignoring process; stop the machine and confirm `lost`.
7. Files: round trip 25 MiB and 64 MiB by SHA-256; time them; upload as a non-root image user.
8. Ports: live `PUT ports`, server on `0.0.0.0`, port link with `ttlSeconds: 60`, confirm it stops after expiry, inspect which request headers reach the guest, record the apps domain and token shape.
9. Lifecycle: `ephemeral` + `autoStopSeconds: 60` deletes itself; `ttlSeconds` deletes under load; `keepalive` defers idle stop; `autoStopSeconds: 0` with a port is accepted on Pro.
10. Usage: compare `DELETE ?includeUsage=true` with `GET .../usage` immediately and after 10 minutes and with `GET /v1/account` deltas; check how disk and egress are attributed.
11. Run the real `npx convex dev --once` bundle with the REST adapter.

## Live Probe Results (2026-12-27)

Probe run against `https://api.smolmachines.com` with Node v26.14.0 and the configured `SMOL_CLOUD_TOKEN`. The token itself and the complete port-link URL were never printed. Endpoint shapes follow the [OpenAPI document](https://smolmachines.com/openapi.json) and [Cloud API Reference](https://smolmachines.com/docs/cloud/api-reference).

### Account and key

| Check             | Measured result                                                                                                                                                                 |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /v1/account` | HTTP 200; plan name `Pro`, id `plan-pro`; 16 vCPU, 24,576 MiB, 200 GB per machine; 100 machines and 100 concurrent machines; `allowAlwaysOn: true`; no hold field was returned. |
| `GET /v1/me`      | HTTP 200; scopes include machine create/read/exec/files/delete and usage read.                                                                                                  |
| Key shape         | Prefix `smk_`, total length 36, suffix charset base64url. Raw key not recorded.                                                                                                 |

### Size and latency checks

All four creates returned HTTP 201. The ready time is measured from request start until the create response, which represents ready because `start: true` is synchronous. Exec timings are the HTTP call duration for the `nproc` and `/proc/meminfo` command.

| Size   |          Requested | Guest nproc | Guest MemTotal | Create to ready |   Exec |
| ------ | -----------------: | ----------: | -------------: | --------------: | -----: |
| small  |  1 vCPU, 2,048 MiB |           1 |  2,073,972 KiB |        5,295 ms | 315 ms |
| medium |  2 vCPU, 4,096 MiB |           2 |  4,035,792 KiB |        1,527 ms | 305 ms |
| large  |  4 vCPU, 8,192 MiB |           4 |  8,158,412 KiB |        1,579 ms | 318 ms |
| xlarge | 8 vCPU, 16,384 MiB |           8 | 16,403,624 KiB |        1,869 ms | 314 ms |

The 32 vCPU / 32 GiB oversize request returned HTTP 422, `code: unprocessable`, detail: `machine size exceeds your Pro plan, which allows up to 16 vCPU, 24 GB memory and 200 GB disk per machine (requested 32 vCPU, 32 GB); upgrade at https://smolmachines.com/pricing`. It created no machine.

### OCI image checks

`docker.io/library/node:22-bookworm-slim` started with HTTP 201. Guest reported Debian GNU/Linux 12 (bookworm), Node `v22.24.0`, and all six required commands: `bash`, `setsid`, `tar`, `base64`, `stat`, and `dd`. A direct execution check of `dd if=/dev/zero of=/dev/null iflag=skip_bytes,count_bytes skip=0 count=1 status=none` exited 0, confirming the required GNU dd flags. **The `imageKind: "oci"` gate passes.**

The requested missing-image reference returned HTTP 422, not the documented 404. Error shape was `code: unprocessable`, detail: `the registry refused to serve docker.io/library/kubik-nonexistent-image-9999:v0 without credentials; it is private, or the token registered for docker.io cannot read it. Register one with PUT /v1/registry/credentials ({"registry":"docker.io","username":…,"password":…}) and retry; for ghcr.io the password is a GitHub token with read:packages. (the machine this request created was deleted)`. The API detail used an em dash between `credentials` and `it`; that separator is written as a semicolon here to satisfy the no em dash constraint. Treat this observed registry refusal as a setup error and do not depend on 404 for missing image classification.

### Exec and detached job behavior

| Operation                                   | Result                                                                                                                                                   |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Buffered exec printing stderr and exiting 3 | HTTP 200, `exitCode: 3`, stderr preserved as `stderr-text`                                                                                               |
| `sleep 30` with `timeoutSeconds: 2`         | HTTP 200 after 2,293 ms, `exitCode: 124`, timeout text in stderr                                                                                         |
| Resumable exec start/read/delete            | Start HTTP 201, read HTTP 200 and state `running`, DELETE HTTP 204; guest PID was gone on follow-up check                                                |
| Detached job                                | Start HTTP 202; stdout and stderr offsets returned separate expected output. Cancel returned HTTP 202; job reached `exited`, `exitCode: 143`             |
| Child process after job cancellation        | The child `sleep` process still answered `kill -0` after 10 seconds. Job cancellation signalled the job process but did not kill its child process tree. |

For Kubik, resumable exec cancellation is confirmed. Native job cancellation needs process-tree cleanup if child commands are allowed; cancelling a shell job alone can orphan descendants.

### File round trip

A deterministic 2 MiB binary payload was uploaded and downloaded through the files endpoints. `PUT` returned 204 in 2,316 ms; `GET` returned 200 in 2,785 ms. Both SHA-256 values were `15d80ba308304e391a817479e20a3922787105dfdff12e2251e83d80f8c32195`, with an exact byte match.

### Ports and preview URL

Live `PUT /v1/machines/{id}/ports` returned HTTP 200 while the machine had `autoStopSeconds: 0`. A Node HTTP server bound to `0.0.0.0:3000` was reachable through the generated link without an Authorization header: HTTP 200. The guest saw request header names including `user-agent`, `accept`, `via`, `host`, `x-forwarded-for`, `x-forwarded-host`, and `x-forwarded-proto`; header values were not inspected.

`POST /port-links` returned HTTP 200 and `expiresAt: 2026-12-27T17:11:27Z`. The observed shape was `https://p3000-<redacted-50-chars>.apps.smolmachines.com`. The embedded host token was 50 characters and did not match hex or base64url character sets. Never log this URL. Recommended URL redaction pattern for this observed domain: `(?i)https?://p[0-9]+-[^./:@?#]+\.apps\.smolmachines\.com(?:[^\s]*)?`. Recommended key pattern after this measurement: `(?<![A-Za-z0-9])smk_[A-Za-z0-9_-]{32}(?![A-Za-z0-9_-])`.

### Lifecycle, usage, and cleanup

`POST /keepalive` returned HTTP 200 with `idleDeadline: null`. The zero auto-stop setting remained accepted with the port published on Pro. The first delete returned HTTP 200. Deleting the same id again returned HTTP 404, `code: not_found`, detail `machine not found`.

Immediately after deletion, `GET /usage` returned HTTP 200. `DELETE ?includeUsage=true` and `GET /usage` both reported the same settled fields. Usage was `totalUptimeSeconds: 28`, `cpuHours: 0.016666666666666666`, `memoryGbHours: 0.0017740885416666667`, `diskGbHours: 0`, `egressGb: 0`, `machineCount: 1`. Cost micros were `cpuMicros: 833`, `memoryMicros: 18`, `diskMicros: 0`, `volumeMicros: 0`, `filesystemMicros: 0`, `volumeEgressMicros: 0`, `egressMicros: 0`, `execMicros: 0`, `baseMicros: 0`, `totalMicros: 851`, `volumeDiscountMicros: 0`, `freeCreditMicros: 0`, `creditAppliedMicros: 0`, `monthlyFeeMicros: 0`, and `amountDueMicros: 851`. Thus `totalMicros` was already positive on delete. Disk and egress were both zero in this probe, so it does not test attribution when those resources are used.

Every created machine was deleted in a `finally` cleanup path. Final `GET /v1/machines` returned HTTP 200 and contained zero names starting `kubik-probe-`.

### Updated verdict

**Conditional Go for BYOK; shared operator key remains blocked pending written agreement under the Acceptable Use Policy.** The real Pro account supports the four Kubik sizes, the OCI image gate passes, resumable exec deletion kills the guest process, file transfer is byte-exact, and deletion returns settled positive cost. The measured caveat is native detached job cancellation: it leaves child processes alive, so Kubik must clean process groups or otherwise constrain job commands before exposing that feature. The missing image error is 422 rather than 404. No TTL extension endpoint was probed; the documented fixed-TTL limitation remains.

## Follow-up Live Probe (2026-12-28)

The follow-up used Smol Cloud on the configured Pro account. Every create supplied explicit resources, used a `kubik-probe-` name and set `ephemeral: true` with a bounded `ttlSeconds`. The credential went only to `https://api.smolmachines.com`, with redirects disabled. No preview URL was logged or fetched in this follow-up. The detached survival check ran in parallel with the other probes.

### Timing samples

Each row has six samples. Elapsed client time includes the full HTTP response body. Each cycle used a small VM (1 vCPU, 2,048 MiB) with `docker.io/library/node:22-bookworm-slim`, `start: true` and `waitReady: true`. All six create responses reported `ready: true` and state `started`. The command was `printf ok`, the poll used `wait=0`, files were 4 KiB, and preview issuance used a configured port and a 60-second link TTL.

| Operation                     | HTTP | Median (ms) | Slowest (ms) |
| ----------------------------- | ---: | ----------: | -----------: |
| Create to ready               |  201 |     1,595.5 |        2,721 |
| Delete with usage             |  200 |       400.5 |          420 |
| Buffered exec                 |  200 |       315.5 |          324 |
| Resumable exec start          |  201 |         301 |          317 |
| Resumable exec immediate poll |  200 |         257 |          262 |
| File PUT                      |  204 |         304 |          307 |
| File GET                      |  200 |         275 |          292 |
| Port-link issuance            |  200 |       291.5 |          298 |

The creation sample used explicit readiness waiting. The current lifecycle docs distinguish `started` from `ready`. [Lifecycle, Storage, and Networking](https://smolmachines.com/docs/cloud/lifecycle-storage-networking).

### Large file transfers

Uploaded independent random binary payloads with explicit `Content-Length` using REST, then downloaded the same file and checked its byte count and SHA-256. Client timings include the complete transfer.

|    Size | PUT HTTP | PUT (ms) | GET HTTP | GET (ms) | Downloaded bytes | SHA-256 |
| ------: | -------: | -------: | -------: | -------: | ---------------: | ------- |
|  25 MiB |      204 |    7,930 |      200 |   30,019 |       26,214,400 | Match   |
|  64 MiB |      204 |   15,132 |      200 |   68,737 |       67,108,864 | Match   |
| 128 MiB |      204 |   30,051 |      200 |  138,316 |      134,217,728 | Match   |

Both directions supported at least 128 MiB. The exact maximum was not measured. The documented declared-length upload limit is 1 GiB on current engines. The REST download maximum remains unknown. The measured 64 MiB download took about 69 seconds, so a 60-second total client deadline would have failed this sample. [Cloud API Reference](https://smolmachines.com/docs/cloud/api-reference#files).

### Process-group cancellation

Each run used `setsid --fork --wait` to launch a shell with a child, an intermediate shell and a grandchild. A second buffered exec verified all four guest PIDs had the expected PGID via `/proc`, sent TERM via the Bash `kill` builtin, waited one second, and sent KILL if live members remained. Both signal execs used HTTP 200 when issued. The final inspection found zero live members and zero zombies for the four recorded PIDs in each trial.

| Surface        | Start HTTP | Workload after TERM   | After KILL | Final poll HTTP | Reported state and exit |
| -------------- | ---------: | --------------------- | ---------- | --------------: | ----------------------- |
| Native job     |        202 | 0 live                | Unneeded   |             200 | `exited`, 15            |
| Native job     |        202 | 4 live (ignored TERM) | 0 live     |             200 | `exited`, 9             |
| Resumable exec |        201 | 0 live                | Unneeded   |             200 | `exited`, 15            |
| Resumable exec |        201 | 4 live (ignored TERM) | 0 live     |             200 | `exited`, 9             |

Both resumable exit records also had `done: true`. This launcher reported TERM and KILL as 15 and 9. Plain command exits can have the same values, so the adapter needs its own cancellation record. The prior native cancel API trial reported 143 and left a child alive. Group signalling covers processes that remain in the group.

### Detached output retention

One native job and one resumable exec ran concurrently on a small machine with `autoStopSeconds: 900`, `ttlSeconds: 1050`, and an explicit 780-second command timeout. Each command printed a start marker, slept for 615 seconds, and printed a finish marker. Neither command had a poller for about 641 seconds after startup. The shorter gap test used its own exec reference.

| Surface        | Start HTTP | First poll HTTP | Result after 641 seconds                                          |
| -------------- | ---------: | --------------: | ----------------------------------------------------------------- |
| Resumable exec |        201 |             200 | `exited`, `done: true`, exit 0, both markers returned.            |
| Native job     |        202 |             200 | `exited`, exit 0. Stdout GET returned HTTP 200 with both markers. |

| Scenario                                        | Measured result                                                                                                                                                                                                                                                                                |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Output burst, first poll after about 12 seconds | Resumable start HTTP 201. After a command attempted to write just over 10 MiB, poll from offset 0 returned HTTP 200, state `running`, `start: 0`, `end: 8437776`, and the start marker. It reported no loss on this poll.                                                                      |
| Same output burst, first poll after 155 seconds | Resumable start HTTP 201. Poll from offset 0 returned HTTP 200, state `exited`, exit 0, `done: false`, `lost: {from: 0, to: 2097182}`, `start: 2097182`, `end: 10485790`, `next: 2101278`, and the first retained chunk at `2097182`. Exactly 8 MiB remained and the start marker was missing. |
| Read the retained tail                          | HTTP 200, state `exited`, exit 0, `done: true`, `next: 10485790`. The end marker was intact.                                                                                                                                                                                                   |

The client can detect the lost range explicitly. Keep the Provider's shared resumable cursor even if Kubik exposes separate stdout and stderr offsets, and distinguish command exit from draining all available output.

### TTL, stop and restart

| Check                                           | Result                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Hard TTL of 120 seconds                         | Machine GET returned HTTP 200 and `started` at about 126 seconds from the create request, then HTTP 404 `not_found`, `retryable: false` at about 137 seconds. DELETE returned 404 and usage remained available with HTTP 200.                                                                                      |
| Documented keepalive                            | At about 28 seconds, POST returned HTTP 200 and an `idleDeadline`. Machine GET returned HTTP 200 and still reported `ttlSeconds: 120`. Automatic deletion followed on the original schedule.                                                                                                                       |
| TTL extension route                             | The published machine mutation routes have no hard-TTL extension operation. No guessed routes were called, so there is no extension-specific 404/405 measurement.                                                                                                                                                  |
| Explicit stop of an ephemeral machine           | POST returned HTTP 200 and `stopped`. GET initially returned HTTP 200 and `stopped`, then 404 by the check at about 15 seconds in one run and 80 seconds in another. Compute and disk cost fields stayed unchanged across stop and deletion. After deletion, file GET and exec both returned HTTP 404 `not_found`. |
| File GET while the stopped record still existed | With a file created before stop, file GET returned HTTP 200 and the next machine GET reported `started`.                                                                                                                                                                                                           |
| File PUT while the stopped record still existed | File PUT returned HTTP 204 and the next machine GET reported `started`.                                                                                                                                                                                                                                            |
| Exec while the stopped record still existed     | Buffered exec returned HTTP 200, exit 0, and the next machine GET reported `started`.                                                                                                                                                                                                                              |
| Machine created with `start: false`             | Usage GET returned HTTP 200 and zero cost before and after 65 seconds stopped. On separate stopped VMs, GET of a nonexistent file returned HTTP 404, PUT returned HTTP 204, and exec returned HTTP 200 with exit 0. All three requests started the VM, including the failed file GET.                              |

Ephemeral stop deletion is asynchronous in these observations. Keepalive updates idle activity. Kubik should report `providerRenewed: false` for the Provider hard deadline. Retained stopped-disk billing beyond the Pro allowance was outside this probe. [Lifecycle, Storage, and Networking](https://smolmachines.com/docs/cloud/lifecycle-storage-networking).

### Create recovery and errors

Retried a named create with the same `Idempotency-Key` and then with no header. Both retries returned HTTP 409 `conflict`, `retryable: false`. Creating a differently named machine with that same header returned HTTP 201 and a distinct machine ID. The header has no documented create-replay contract and did not provide one in these trials. `GET /v1/machines?name=<name>` returned HTTP 200 with exactly the original machine. After a timeout, reconcile by stable per-attempt name before retrying or deleting. [Cloud API Reference](https://smolmachines.com/docs/cloud/api-reference), [Lifecycle, Storage, and Networking](https://smolmachines.com/docs/cloud/lifecycle-storage-networking).

| Request                         | HTTP | `code`        | `retryable` |
| ------------------------------- | ---: | ------------- | ----------- |
| Deliberately fake API key       |  401 | `unknown_key` | `false`     |
| GET a nonexistent machine ID    |  404 | `not_found`   | `false`     |
| Create with `resources.cpus: 0` |  400 | `bad_request` | `false`     |
| Buffered exec on a deleted VM   |  404 | `not_found`   | `false`     |

HTTP 429, billing HTTP 402 and capacity exhaustion were intentionally untested.

### Usage attribution and settlement

The transfer VM wrote a separate 32 MiB of random data with `dd`, synced it, verified the file existed, and ran a guest Node `HEAD` request to `https://example.com` (HTTP 200). No Smol credential was sent by the guest. `GET /usage` before deletion, `DELETE ?includeUsage=true`, and the first post-delete `GET /usage` all returned HTTP 200 with the same measurements.

| Field                |          Transfer VM |
| -------------------- | -------------------: |
| `totalUptimeSeconds` |                  293 |
| `diskGbHours`        | 0.029269205729166668 |
| `diskMicros`         |                    0 |
| `egressGb`           |                    0 |
| `egressMicros`       |                    0 |
| `cpuMicros`          |                  833 |
| `memoryMicros`       |                  203 |
| `totalMicros`        |                1,036 |

Disk usage was visible immediately and had no charge in this sample. The small outbound request produced no measurable egress on the usage endpoint. Follow-up reads at 15, 45 and 90 seconds after deletion all returned HTTP 200 with identical usage and cost values. Positive disk and egress charges and their settlement lag remain unverified.

Across 24 machine records with final usage readings, including setup retries and zero-cost records, the summed per-machine `totalMicros` was **19,328 (US$0.019328)** before account credits. Created machines were cleaned up in `finally` paths, allowing for those already deleted by TTL or stop. Final `GET /v1/machines` returned HTTP 200 and showed zero `kubik-probe-` machines.

### Updated verdict

**Conditional Go for BYOK.** Use exact-name recovery for ambiguous creates, explicit readiness waiting, process-group supervision with signal escalation, and offset-aware polling that reports loss. Size-check transfers against Kubik's limits and give large downloads a suitable deadline. Set a fixed hard TTL at creation, enforce the renewable Session deadline in Kubik, and account for file and exec calls waking stopped machines. Use per-machine usage for the reported cost and keep the key on the API origin. Shared operator access requires written agreement under the [Acceptable Use Policy](https://smolmachines.com/legal/acceptable-use).
