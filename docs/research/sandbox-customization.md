# Sandbox Customization Research (ComputeSDK, Sandcovery, sandboxRouter vs Kubik)

- **Scope:** How two sandbox routers, **ComputeSDK** and **Sandcovery**, let callers customize a sandbox (size, image, env/secrets, network, lifecycle, capability-based routing), with **`@sandboxrouter/sdk`** as a third comparison point and a column for what Kubik can do today. Goal: decide what Kubik should copy so a heavier workload (Playwright e2e: ~4 vCPU / 8 GB, Bun, Chromium, ~15 min) can be requested per Run/Session instead of getting a fixed provider default.
- **Kubik context:** [`adapter.ts`](../../packages/sdk/src/providers/adapter.ts) (`SandboxCreateSpec` / `SessionCreateSpec`), [`catalog.ts`](../../packages/sdk/src/providers/catalog.ts) (fixed `defaultSize` per provider), [`guardrails.ts`](../../convex/guardrails.ts) (TTL and transfer caps). Prior art in this folder: [`sandbox-providers-and-convex-sdks.md`](./sandbox-providers-and-convex-sdks.md), [`luxor-sandbox.md`](./luxor-sandbox.md).
- **Date inspected:** 2026-12-20. Versions: `computesdk@4.2.0`, `@sandcovery/sdk@0.48.0`, `@sandboxrouter/sdk@0.21.1` (tarballs downloaded and read; `d.ts`/`mjs` quotes below come from those).
- **Confidence tags:** **[docs]** stated in the product's documentation, **[source]** read in the published package source/types, **[verified]** measured by calling a public endpoint, **[inferred]** concluded from docs/source without a direct statement, **[unknown]** not found.
- **Not read:** `gitg/scripts/orca-vm/sandcovery-state.json` (only the `.example.json`, which has no secrets). No API keys were used and no sandboxes were created.

---

## 1. Summary Comparison

| Question               | ComputeSDK                                                                                                                                                                                                                                                                                                            | Sandcovery                                                                                                                                                                                                                                                                        | sandboxRouter                                                                                                                                 | Kubik today                                                                                                                      |
| ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| **Product shape**      | Router over about 57 sandbox providers listed in `llms.txt` (36 with public managed rates). Hosted platform (`platform.computesdk.com`, "managed compute" on its own provider accounts, or your own keys) **plus** an MIT open-source SDK with direct per-provider adapters (`@computesdk/<provider>`) [docs][source] | Router only, over your own provider keys (606 on its board, 79 passed a live check in the last 8 days), plus Sandcovery Credit and a free pool (Sandworm on Cloudflare). REST + TS/Python SDKs + CLI + MCP. SDK is MIT; server is hosted, closed as far as found [docs][inferred] | In-process router library, MIT, your own keys (36 hosted providers + local Docker). Optional hosted key at `api.sandboxrouter.ai` [docs]      | Convex-hosted router over 5 real providers, BYOK or server keys                                                                  |
| **Pricing**            | Credits (5% fee on purchase) for managed compute; BYOK adds a fee of 5% of the managed-rate equivalent. Free credit is **$1** in `llms.txt` but **$5** in the billing doc [docs, conflicting]                                                                                                                         | **0% markup.** Free ($0, one key per provider, 500 vCPUh/mo + 250 per key), Pro $49/mo, Team $199/mo. Credits at provider list price + card fee [docs]                                                                                                                            | Free, MIT. Hosted key terms not checked [unknown]                                                                                             | Per-provider rates in catalog; daily budget caps ($2 runs, $5 sessions)                                                          |
| **Sizing**             | `size`: `small`..`3xlarge` (1/2 GB up to 32/64 GB) **or** raw `cpus`, `memoryMb`, `diskMb`. Direct adapters: `sizeClass` `xs`..`3xl` with strict validation [docs][source]                                                                                                                                            | Slug `<provider>/<vcpu>x<memGiB>`, `n` wildcard, any whole MiB; `disk_mib`, `gpu {type,count}`, `arch`, `os` [docs][source]                                                                                                                                                       | `vcpu`, `memoryGb`, `gpu` string. Unset = each provider's default size [source]                                                               | **None.** `defaultSize` per provider: Daytona 1/1, Blaxel 1/2, InstaBox 4/8, Boxd 2/8, Luxor 1/1                                 |
| **Unmet size**         | Platform: dry-run `plan()` reports `ok:false` + typed reason (e.g. `provider_resources_unavailable`). Direct: `InstanceSizeError` before any create [docs][source]                                                                                                                                                    | Provider dropped from candidates; if none, **422 `unsupported`** with a list of slugs that would run. An option no candidate can enforce is never ignored [docs]                                                                                                                  | Only providers that can give the size are tried; `no_provider` (422) otherwise [source]                                                       | Not applicable                                                                                                                   |
| **Images / templates** | `image`, `templateId`, `snapshotId`, `runtime` hint. Provider-specific meaning, **not** mapped across providers [docs][source]. Warm pools via org settings [docs]                                                                                                                                                    | `image` (OCI ref), `template_id` (one OCI image or Dockerfile, built lazily per provider account), `snapshot_id` (provider snapshot, or portable file copy kept 7 days) [source][docs]                                                                                            | `image` map keyed by provider; once any is named only those providers are routed. No templates/snapshots (`sbx.native` escape hatch) [source] | `custom-image` listed as a capability string but no way to pass an image                                                         |
| **Env / secrets**      | `envs` (command defaults), `secrets` (vault names, up to 100). `egress` credential-injector shim keeps real secrets off the box [docs][source]                                                                                                                                                                        | `env` map (passed to provider, **never returned**), per-exec `env`. No vault or secret reference [source]                                                                                                                                                                         | `env` map; per-exec `env` [source]                                                                                                            | None per Run/Session                                                                                                             |
| **Files / git**        | `filesystem.*` (~4 MB per call), `volumes`, `disk`, CLI project sync (unread). No git-on-create found [docs][source]                                                                                                                                                                                                  | `writeFile`/`readFile` (100 MiB, multipart to 1 GiB on Modal), `uploadDir`/`downloadDir`. No git-on-create [docs]                                                                                                                                                                 | `writeFile`/`readFile` [source]                                                                                                               | `writeFile`, `readFile`, tar upload/download (25 MiB cap) in sessions                                                            |
| **Network**            | `ports` (max 3), `getUrl`. `egress` allowlist mode (403 for non-credentialed hosts) [source]. Preview URLs "public unless provider documents otherwise" [docs]                                                                                                                                                        | `ports` (max 8) with signed preview URL + token; `egress` `allow_all` / `deny_all` / `allowlist` (hosts or CIDRs), routed only to providers that can enforce it [source]                                                                                                          | `ports`, `publicPorts` [source]                                                                                                               | `ports` capability flag only                                                                                                     |
| **Lifecycle**          | `timeout` ms (lifetime), `minLifetimeMs`, `extendLifetime`, per-provider pause/snapshot capabilities, `idempotencyKey` [docs][source]                                                                                                                                                                                 | `ttl_seconds` 60..86400 (default 3600) destroyed server-side even if the client dies, `extend`, `idle_timeout_seconds`, pause/resume, snapshot, idempotency key, webhooks [docs][source]                                                                                          | `timeoutMinutes` (default 30), `endAfter` where provider supports it, local ledger + `sandboxrouter gc` [source][docs]                        | Run timeout 5..60 s; session TTL 60 s up to 86,400 s hard max (default 3,600; default max 14,400 via `SESSION_MAX_TTL_SECONDS`)  |
| **Capability routing** | Partial. Declared per adapter: lifetime max, command limit, pause, snapshot, region, size support. `minLifetimeMs`, `regionClass/regionMode`, `only`/`ignore`/`byok`, `maxPrice`. `ports` is _not_ a skip reason [docs][source]                                                                                       | Full. Per-provider `ProviderFeatures` (max vCPU/memory/disk/TTL, GPU types, egress modes, regions, pause, snapshot, ports, detached exec...). Spec filtered against them, never silently dropped [source][docs]                                                                   | `require: ["gpu","pause","ports","background","custom-image"]`, `maxHourlyUsd`, size/image filtering, `plan()` and `quote()` [source]         | `capabilities[]` per provider is reported but **not used to filter** (only read at `providers.ts:76`, `standalone/state.ts:255`) |
| **Create call**        | `compute.instances.create({ size, timeout, envs, secrets, ports, providerOrder, ... })`                                                                                                                                                                                                                               | `sandcovery.sandboxes.create({ slug, snapshot_id, ttl_seconds, docker, env, egress, ... })`                                                                                                                                                                                       | `router.create({ vcpu, memoryGb, timeoutMinutes, ... }, { require, strategy, provider })`                                                     | `create({ runId, attemptNumber, timeoutSeconds })`                                                                               |

---

## 2. ComputeSDK

- **Sources:** [`llms.txt`](https://www.computesdk.com/llms.txt), [docs](https://docs.computesdk.com) ([SDK reference](https://docs.computesdk.com/interfaces/sdk/reference.md), [routing](https://docs.computesdk.com/platform/routing.md), [errors](https://docs.computesdk.com/interfaces/sdk/errors.md), [REST API](https://docs.computesdk.com/platform/api-reference.md)), [npm `computesdk`](https://www.npmjs.com/package/computesdk) (types read from `dist/index.d.ts`), [GitHub `computesdk/computesdk`](https://github.com/computesdk/computesdk) (MIT, 316 stars), public rate card `GET https://platform.computesdk.com/api/v1/sandboxes/pricing` (no key).

### 2.1 Product shape and pricing

- **Both a hosted router and an open-source SDK.** The `compute` singleton in `computesdk@4.x` talks to the hosted platform by default; explicit provider configs still work as direct adapters [docs]. Routing happens at create time only; a running sandbox stays on its provider [docs].
- **Provider count:** about 57 sandbox providers listed in `llms.txt` (the docs catalog lists more); the public rate card has 172 sandbox rates across 36 providers [docs][verified].
- **Account modes:** `off` (managed only), `first` (own keys, then managed), `fallback` (managed, then own keys), `only` (own keys only) [docs].
- **Pricing:** managed compute draws from credits (5% fee on credit purchase); BYOK usage is billed by the provider, and ComputeSDK deducts 5% of what the same usage would cost at its managed rate where one exists [docs]. The free-credit amount disagrees between [`llms.txt`](https://www.computesdk.com/llms.txt) ($1) and the [billing doc](https://docs.computesdk.com/platform/billing.md) ($5) [unknown which is current].

### 2.2 Sizing

- **Two request styles on the platform path:** `size` is one of `small`, `medium`, `large`, `xlarge`, `2xlarge`, `3xlarge`; `cpus`, `memoryMb`, `diskMb` are raw requirements "instead of `size`" [docs]. The rate card shows the presets as 1/2, 2/4, 4/8, 8/16, 16/32 and 32/64 (vCPU / GB); the public rate card also lists an `xsmall` 1/1 that is not in the SDK `PlatformSize` type [verified][source].
- **Presets do not pin disk.** At the same `large` (4 vCPU / 8 GB) the rate card shows disks from about 5.7 GB (Agent37) to 64 GB (Orble) and "no disk listed" for others, so a Playwright run needs `diskMb` or a provider filter as well as `size` [verified].
- **Direct adapters are stricter.** `sizeClass` (`xs`..`3xl` = 1/1 GB, 1/2, 2/4, 4/8, 8/16, 16/32, 32/64) is validated before create. Statuses are `supported`, `unconfigured`, `unavailable`, `requires-build`, `unknown`, `unsupported`; errors add `invalid` and `conflict`. vCPU picks the class and RAM may sit up to 10% below the profile only if the adapter records why (`belowStandard`) [source: `INSTANCE_SIZE_PROFILES`, `InstanceSizeSupport`].
- **Honest "unknown":** the Blaxel adapter marks `xl`/`2xl`/`3xl` as `unknown` because Blaxel's own docs disagree on CPU from 16 GB up, rather than guessing; it also refuses `sizeClass` together with a native `memory` option (`conflict`) [docs: [Blaxel provider page](https://docs.computesdk.com/platform/providers/blaxel.md)].
- **Unmet size on the platform:** `compute.instances.plan(options)` is a dry-run (`dryRun: true`) that runs every create check and returns `ok`, a typed `reason` (`insufficient_credits`, `no_provider_configured`, `api_key_spend_limit`, `provider_resources_unavailable`), `placement`, `rate`, `estimatedCostUsd`, and a `walk` of every provider with verdict `places` / `fallback` / `skipped` and a reason [docs].

### 2.3 Images, templates, snapshots

- `image` and `templateId` are "provider-specific" and `snapshotId` is "provider-supported"; each adapter maps them to its own concept (E2B template id, Daytona snapshot, Modal image id, CodeSandbox resume...) [docs][source]. There is **no** documented cross-provider image or Dockerfile build; "accepted option names do not imply that every provider offers the same resources, snapshots or images" [docs].
- `runtime` (`'node'`, `'python'`) picks a default image on providers that read it (for example Blaxel `blaxel/ts-app`) [source][docs].
- **Snapshot semantics are declared per provider** in `SnapshotCapabilities`: scope (`rootfs` or `volume`), whether memory survives, whether the source is kept/stopped/destroyed, `fork`, and `readiness` (`immediate` or `eventual`) [source].
- **Warm pools:** `/sandboxes/settings` covers "resource overrides and warm pools"; plans report `pool: { eligible, banked }`; `createMany({ count, spares, deadlineMs })` starts extras and keeps the first N ready [docs].

### 2.4 Environment, secrets, files

- `envs` are default env vars for commands. `secrets` takes up to 100 **org vault secret names** (values live in the platform vault; `GET /vault` never returns values, and a secret is revealable only if flagged at creation) [docs]. How injection happens and whether values are masked in command logs is **not documented** for sandboxes; masking is documented for Actions only [docs, via the docs Q&A endpoint].
- **Credential-injecting egress (best idea found).** `egress: { injectorUrl, injectorToken?, credentialedHosts, mode: 'passthrough' | 'allowlist', port? }` makes the provider write a forward-proxy shim into the sandbox that terminates TLS for the listed hosts with a CA generated inside the sandbox and relays those requests to an **off-box injector that attaches the real credentials**. The shim "never holds a credential value". `instance.egress` returns `{ proxyUrl, caCertPath, caBundlePath }`, and `instanceEgressEnvVars()` produces `HTTPS_PROXY`, `NODE_EXTRA_CA_CERTS`, `GIT_SSL_CAINFO` and similar. Providers that cannot host the shim throw an `egress:`-prefixed error instead of ignoring the option [source]. Whether the hosted platform honors `egress` on its own placements is **[unknown]** (the option is typed on `PlatformCreateOptions`).
- **Files and mounts:** `filesystem` read/write limited to about 4 MB UTF-8 per call; `volumes: [{ volume, mountPath, readOnly? }]` for providers with create-time mounts; platform `disk: { diskId, path, readonly?, branch? }` [docs][source]. A CLI "project sync" page exists but was not read. No git-clone-on-create option found [unknown].

### 2.5 Network

- `ports` (up to 3) are opened at create; Modal, Vercel and Buddy only open declared ports, other providers ignore the field; `getUrl({ port })` returns the provider URL. The docs say to treat the URL as public unless the provider documents access controls [docs].
- Outbound allowlists exist only through the `egress` shim above, or a provider-native option (for example CreateOS's allow-list) [source].

### 2.6 Lifecycle

- `timeout` is the sandbox lifetime in ms; `minLifetimeMs` restricts placement to providers whose declared `lifetime.maxMs` is at least that or unbounded; `extendLifetime(ms)` where `extendable`. Each adapter declares `lifetime` as `maxMs`, `unbounded`, `unknown` or `routed` (plus `maxMsByPlan`), and a separate `DeclaredCommandLimit` for foreground commands. The SDK passes a caller's timeout through unchanged and lets the provider accept or reject, since accounts may exceed published limits [source].
- Commands above 790 s use a tracked process automatically; `background: true` for detached work [docs]. Pause/resume capability is declared via `PauseCapabilities { memory, createOptions }` [source].
- **Safe creates:** every create carries an `sdk-create:<uuid>` idempotency key; supply `idempotencyKey` to survive process restarts; `create_outcome_unknown` suppresses fallback so a second billing sandbox is not started [docs].
- Cleanup is the caller's job (`destroy()`, `compute run` auto-cleans); closing the process does not destroy remote compute [docs].

### 2.7 Capability routing

- **Saved router (dashboard/REST):** strategy `auto` (weekly composite score), `cheapest` (price at the requested size), or `custom` order; plus `only`, `ignore`, `byok` per request [docs].
- **Per-create filters that act on declared capability:** `minLifetimeMs`, `regionClass` (`us`, `us-east`, ...) with `regionMode: 'prefer' | 'only'`, `size`/`sizeClass` support, `maxPrice { usd, per }` with `orderType: 'market' | 'limit'` [source].
- **Gap:** `ports` is not a skip reason, and the docs make no promise that every unsupported option causes a skip [docs, via the docs Q&A endpoint]. Capability filtering is real but partial.

### 2.8 Create call

Source: [SDK reference](https://docs.computesdk.com/interfaces/sdk/reference.md), types in `computesdk@4.2.0` `PlatformCreateOptions`.

```ts
const sandbox = await compute.instances.create({
  size: "large", // or cpus / memoryMb / diskMb
  timeout: 20 * 60_000, // lifetime in ms
  envs: { CI: "1" },
  secrets: ["REPO_TOKEN"], // org vault names, max 100
  ports: [3000], // max 3
  idempotencyKey: "run-123",
  providerOrder: ["e2b"], // optional; bypasses saved routing
});
```

---

## 3. Sandcovery

- **Sources:** [`llms.txt`](https://www.sandcovery.com/llms.txt), [Ephemeral Boxes](https://www.sandcovery.com/docs/sandboxes.md), [Routing](https://www.sandcovery.com/docs/routing.md), [Templates](https://www.sandcovery.com/docs/templates.md), [Pricing](https://www.sandcovery.com/pricing.md), [npm `@sandcovery/sdk`](https://www.npmjs.com/package/@sandcovery/sdk) (contract schemas read from `dist/packages/sandcovery-contract/src/*.mjs`), and the user's own scripts in `gitg/scripts/orca-vm/` (`sandcovery-common.ts`, `sandcovery-verify.ts`, `sandcovery-base-snapshot.ts`, `sandcovery-state.example.json`).

### 3.1 Product shape and pricing

- **Router, not a VM host.** "One API for Ephemeral Boxes on your own provider keys." It routes by price, start latency or uptime, falls back when a create fails, and destroys every sandbox at its TTL [docs]. It also runs a free pool (Sandworm, on Cloudflare) and sells Sandcovery Credit for providers it holds accounts with [docs]. Interfaces: REST, TypeScript SDK (MIT), Python SDK, CLI, MCP server, Vercel AI SDK tools [docs][source].
- **Pricing:** no markup on usage. Free: one key per provider, 500 vCPUh/month plus 250 per counted provider key. Pro $49/mo and Team $199/mo add multiple keys per provider, CI, and monthly credit. Credits pay provider list price; card fee passes through; snapshot storage above 50 GB is $0.05/GB-month [docs].

### 3.2 Sizing

- **Standard sizes** `1x2`, `2x4`, `4x8`, `8x16`; the slug accepts any `vcpu` and memory in GiB (whole MiB, for example `2x0.5`), and either side may be `n` ("any"), in which case each provider runs its cheapest matching size [docs]. Default slug is `sandcovery/2x4`.
- **Other knobs:** `disk_mib` (min 1024), `gpu { count 1..8, type }` (31 listed GPU types, no `region` allowed with GPU), `arch` (`x64`/`arm64`), `os` (`linux`/`windows`/`macos`) [source].
- **Ranking suffixes:** `:cheapest` (default), `:fastest`, `:most-reliable` [docs].
- **Unmet size:** providers that cannot run the spec are dropped; if no candidate remains, the call returns **422 `unsupported`** with an `options` list of slugs that would run. A spec option that no candidate can enforce "is never ignored" [docs][source]. A GPU, `docker`, `arch` or `os` request narrows candidates the same way.
- **Preview without creating:** `providers.previewRoute({ os, size })` returns every provider as a lane with a `refusal` of `key`, `plan`, `region` or `size`, plus price, latency and uptime [source].

### 3.3 Images, templates, snapshots

- **`image`:** an OCI reference, validated by a schema regex; unset means the provider default for `os` [source].
- **`template_id`:** a template of the org, created via `POST /api/v1/templates` from **one OCI image or one Dockerfile** (up to 64 KiB, empty build context, so no `COPY` of local files). Providers that accept an image reference use it directly; others **build it in your provider account on the first create** and reuse the build. While a build runs, the create tries the next provider and otherwise waits up to 30 minutes. Image templates run on about 27 listed providers (Daytona, E2B, Blaxel, Modal, Fly, Northflank, EC2...); Dockerfile templates on 5 (Agent37, Agent37 VM, Blaxel, Daytona, E2B). A built template never starts with a GPU, and some providers start it at one fixed size (2 vCPU / 4 GiB). No eligible provider returns 422 `unsupported` naming those that qualify [docs][source].
- **`snapshot_id`:** a provider-native snapshot (for example an EC2 AMI) starts on that provider; Sandcovery also keeps a **portable file copy** (home folder without `.cache`, plus `/workspace`, up to 1 GiB, 7 days) so a snapshot can restore on another provider when `slug`/`provider.only` names one. Memory and processes are not kept. A pending snapshot returns 409 until `ready` [docs][source].
- **Real use in `gitg`:** `sandcovery-base-snapshot.ts` boots `ec2/4x8` with `docker: true`, installs OS libs, Bun (pinned release, checksum-verified), pulls the pgvector image, clones the repo, runs `bun install` and `playwright install chromium`, checks WebGL, then calls `sandboxes.snapshot()` and polls `getSnapshot` every 10 s (15 min limit) until `ready`, deleting the previous snapshot. `sandcovery-verify.ts` then boots from `snapshot_id` with `ttl_seconds: 5400`, uploads a git bundle, and runs `bun run check` plus four Playwright projects over `execStream`. That is exactly the Playwright shape Kubik wants to serve [source: gitg scripts].

### 3.4 Environment, secrets, files

- **`env`** (create): names and values "passed to the provider and never returned" by the API; exec also takes a per-command `env` (names restricted to `[A-Za-z0-9_]`) [source][docs]. **No secret store or secret references** appear in the contract [source, absent]. The `gitg` scripts inline non-secret test credentials with `export` in the command text and read the API key from `SANDCOVERY_API_KEY` outside the sandbox [source: gitg scripts].
- **Files:** `writeFile` / `readFile` / `listFiles`; `uploadDir` / `downloadDir` (tar, executable bit kept, refuses links, `..`, over 1 GiB unpacked or 100,000 entries); one write call up to 100 MiB, larger via presigned multipart (up to 1 GiB on Modal) [docs]. No git-on-create option; `gitg` ships a git bundle with `writeFile` and bakes the clone into the snapshot [source: gitg scripts].
- **`docker: true`:** routes only to providers whose sandbox runs Docker from boot [source].

### 3.5 Network

- **`ports`:** up to 8; preview URLs are "signed ... addresses that reach a port inside the sandbox, the same on every provider", with `expires_at` and a `machine_token` for non-browser clients [source].
- **`egress`:** `{ mode: 'allow_all' }`, `{ mode: 'deny_all' }`, or `{ mode: 'allowlist', destinations: [hosts or CIDRs] }`. Unset means `allow_all`, which runs only on providers that can enforce it; on other providers you must pick one of their `egress_modes`. On the free Sandworm pool the default includes a 10 GiB traffic cap [source].

### 3.6 Lifecycle

- **`ttl_seconds`** 60..86,400, default 3,600; the API key may cap it lower (the `gitg` verifier comment cites a 7,200 s `max_ttl_seconds` on its key). **Guaranteed teardown:** Sandcovery records the sandbox before asking the provider and arms a timer, so it destroys at TTL "even if your client crashed or lost the create response" [docs].
- `extend` (new TTL measured from creation), `idle_timeout_seconds` (min 60, provider pauses), pause/resume, `Idempotency-Key`, detached exec (no timeout), live `monitor` (CPU, memory, disks, network, GPU, top processes) plus 30-day history, webhooks (`sandbox.running`, `destroyed`, `create_failed`, `paused`, `resumed`), and an `attempts` list per create [docs][source].
- **Key-level guardrails:** the create contract says the API key may cap TTL and carries a provider allowlist, and the SDK types include per-key spend limits [source]; the "API Keys" docs page was not read in detail.

### 3.7 Capability routing

- **Each provider declares what it can enforce** in `ProviderFeatures`: `custom_image`, `delete_file`, `detached_exec`, `egress_modes[]`, `files`, `gpu_types[]`, `idle_timeout`, `max_disk_mib`, `max_memory_mib`, `max_ttl_seconds`, `max_vcpu`, `operating_system`, `pause`, `ports`, `regions[]`, `reserved_ports[]`, `snapshot`, `streamed_exec`. The contract states "a spec asking for more answers `unsupported` on that provider" [source].
- **Routing order:** (1) providers you hold a credential for, (2) free vCPUh while they cover the full TTL, (3) Sandcovery Credit providers; candidates that cannot run the spec are dropped, the rest ranked by suffix/`sort`; a provider with an active major incident or 0% 15-minute uptime moves behind the others [docs].
- **Fallback:** `slugs` (up to 8, tried in order), `provider.{order, only, ignore, sort, allow_fallbacks}`. `capacity`, `quota`, `server_error`, `timeout` and `offline` fall back; any other refusal (`rejected`, for example a bad credential) stops with 502 `provider_error`, or 422 `unsupported` when the provider cannot apply an option. Every attempt is on `sandbox.attempts` [docs][source].

### 3.8 Create call

Source: the user's [`sandcovery-verify.ts`](file:///C:/Users/bayue/Documents/projects/gitg/scripts/orca-vm/sandcovery-verify.ts) plus [`@sandcovery/sdk` README](https://www.npmjs.com/package/@sandcovery/sdk) and contract.

```ts
const sandbox = await client.sandboxes.create({
  slug: "ec2/4x8", // or 'sandcovery/4x8:cheapest', or slugs: [...]
  snapshot_id: "snap_...", // or template_id / image
  ttl_seconds: 5400,
  docker: true,
  // optional: env, ports, region, gpu, disk_mib, egress, idle_timeout_seconds,
  //           provider: { only, ignore, order, sort, allow_fallbacks }
});
```

---

## 4. sandboxRouter (`@sandboxrouter/sdk@0.21.1`)

- **Sources:** [sandboxrouter.ai](https://sandboxrouter.ai), [GitHub `gigialc/sandboxrouter`](https://github.com/gigialc/sandboxrouter) (MIT, 15 stars), [npm](https://www.npmjs.com/package/@sandboxrouter/sdk) (README and `dist/types.d.ts` read).
- **Shape:** a library you run in your process with your own provider keys; picks the cheapest provider that fits, falls back on outage. Optional hosted key runs on its provider accounts [docs].
- **Spec (`SandboxSpec`):** `vcpu`, `memoryGb`, `gpu` (string), `env`, `ports`, `timeoutMinutes` (default 30), `publicPorts`, `expectedSeconds` and `cpuUtilization` (pricing hints for providers that bill busy CPU), `image` as `Partial<Record<ProviderId, string>>`, `metadata` [source].
- **Sizing:** leave `vcpu`/`memoryGb` out to take each provider at its default (E2B 2 / 0.5, Daytona 1 / 1); set either and only providers that can give that size are tried; `RoutedSandbox.size` reports what was delivered. The README notes that for providers whose default image is smaller (E2B, Daytona, Novita, OpenScale), the router skips that provider at 2 vCPU / 4 GB until you name an image for it [source][docs].
- **Images:** the per-provider `image` map is the only mechanism. "Once any image is named, only the providers named are routed to". No templates, no snapshots; `sbx.native` exposes the provider's own SDK object for those [source].
- **Capability routing:** `require: Capability[]` where `Capability = "gpu" | "pause" | "ports" | "background" | "custom-image"` ("the router skips providers that lack one"), `maxHourlyUsd`, `strategy` (`balanced`, `verified`, `cheapest`, `fastest`), `provider` pin or ordered list, `fallback: true | "any" | false`, `deadlineSeconds`. `plan(spec, route)` lists candidates with skip reasons and `quote(spec, route)` returns landing provider and run cost without starting anything [source].
- **Fallback rule worth copying:** try the next provider on timeout, network error, 429, 5xx or 402; **stop on 400/401/403/404/422** so a bad key or image is not hidden by quietly moving the work to a pricier provider [source].
- **Not covered:** secrets, egress policy, networking beyond `ports`/`publicPorts`, per-sandbox disk [source, absent]. Its `Capability` vocabulary is the same as Kubik's `Capability` union minus `fault-injection`.

---

## 5. Kubik Today (for the comparison column)

- **Create specs:** [`SandboxCreateSpec`](../../packages/sdk/src/providers/adapter.ts) carries `runId`, `attemptNumber`, `timeoutSeconds`, fault-injection fields, and `signal`; [`SessionCreateSpec`](../../packages/sdk/src/providers/adapter.ts) carries `sessionId`, `ttlSeconds`, `maxTtlSeconds`, `attemptNumber`, fault fields. **No** size, image, env, secrets, ports or network fields.
- **Sizes are fixed per provider** in [`catalog.ts`](../../packages/sdk/src/providers/catalog.ts): Daytona 1 vCPU / 1 GB, Blaxel 1 / 2, InstaBox 4 / 8, Boxd 2 / 8, Luxor 1 / 1. Of the five, only InstaBox meets the ~4 vCPU / 8 GB Playwright target by default.
- **Capabilities are descriptive.** `capabilities: Capability[]` (`ports`, `pause`, `background`, `custom-image`, `gpu`, `fault-injection`) are copied into API output (`convex/providers.ts:76`, `standalone/state.ts:255`) but a repo-wide search found no code that filters providers by them.
- **Routing policies** exist: `fastest`, `cheapest`, `failover_chain` with `quickFallbackMs` ([`convex/http.ts`](../../convex/http.ts), [`routing.ts`](../../convex/routing.ts)).
- **Guardrails** ([`guardrails.ts`](../../convex/guardrails.ts)): Run timeout 5 to 60 s (default 30); session TTL 60 s to 86,400 s, default 3,600, default max 14,400 (`SESSION_MAX_TTL_SECONDS`); foreground exec 300 s; concurrent session commands 4; transfer cap 25 MiB; default max 3 active real sessions (cap 50); daily budget caps $2 (runs) and $5 (sessions).
- **Constraint to keep:** zero-persistence BYOK (ADR-0003, see the earlier research doc). Any `env`/secret feature must pass values through an action's memory and store at most names or digests, never values, in Convex tables or scheduled-function arguments.

---

## 6. What Is Notable and Worth Copying

1. **Size as a minimum request plus declared limits, with a typed refusal.** Sandcovery's `ProviderFeatures` numbers (`max_vcpu`, `max_memory_mib`, `max_disk_mib`, `max_ttl_seconds`) plus "422 `unsupported` listing options" is cheaper to build than ComputeSDK's per-adapter resolver and gives the caller something actionable. ComputeSDK adds two good details: the `belowStandard` record when a shape is slightly under spec, and refusing to guess (`unknown`) when a provider's docs disagree.
2. **Dry-run before spending.** ComputeSDK `plan()`, Sandcovery `previewRoute`/estimate and sandboxRouter `quote()` all answer "where would this land and what does it cost" without creating anything. Kubik's existing budget caps pair naturally with this.
3. **Lazy per-provider template build with reuse** (Sandcovery) turns one image/Dockerfile into "works on every provider that can build it" without a portable image format, and handles the first-create latency by trying another provider meanwhile.
4. **Portable file-copy snapshots** (Sandcovery) allow restoring a prepared environment on a different provider; provider-native snapshots stay faster but pinned.
5. **Credential injection off the box** (ComputeSDK `egress`): secrets never enter the sandbox or its logs; the sandbox only holds a proxy URL and a throwaway CA. This is the strongest answer found to "how are secrets kept out of the sandbox".
6. **Fallback only on infrastructure errors** (sandboxRouter, Sandcovery): stop on bad key/image/spec errors. Kubik already classifies `command` / `setup` / `infra` failures ([`FailureClass`](../../packages/sdk/src/providers/adapter.ts)); the same split should decide fallback once more options exist.
7. **Server-side TTL teardown** recorded before the provider call (Sandcovery) and **idempotency keys** (both routers) protect against orphan billing when the client or action dies.
8. **Env that is never returned** by the API (Sandcovery) is a simple baseline for the secrets problem.

---

## 7. Ideas for Kubik (ranked by value for a Playwright e2e run)

Target workload: ~4 vCPU / 8 GB, Bun, Chromium, about 15 minutes.

1. **Request size per Run/Session and route on it.** Add an optional `resources: { minVcpu, minMemoryGb, minDiskGb? }` (minimums, not exact) to the Run/Session create arguments and to `SandboxCreateSpec`/`SessionCreateSpec`. Extend `ProviderDescriptor` from one `defaultSize` to the sizes each adapter can actually deliver (for example `sizes: [{vcpu, memoryGb}]` or `maxVcpu`/`maxMemoryGb`/`maxDiskGb`), then filter candidates before the existing `fastest`/`cheapest`/`failover_chain` policies run. If nothing fits, fail with a typed `unsupported` error that lists the providers and sizes that would. Per the earlier research, InstaBox (fixed 4/8, resize to 32/64 on paid), Boxd (tiers up to 8 vCPU / 32 GB), Blaxel (memory tiers up to 32 GB, CPU bundled) and Daytona (custom resources from an `Image`) can plausibly serve it; Luxor is unverified. This is the single change that makes the e2e case possible on more than one provider. Add a read-only dry-run (`plan`) that returns the chosen provider, size and estimated cost.
2. **A way to start from a prepared environment.** Phase 1: a per-provider `image`/`snapshotId` map (sandboxRouter style) plus a small set of named Kubik presets (for example `bun-playwright`) mapped to each adapter's native template or snapshot. Phase 2: a Kubik template (OCI image or Dockerfile) built lazily per provider account and reused (Sandcovery style). The `gitg` workflow proves the value: its prepared snapshot already holds Bun, Chromium, WebGL check and Docker/pgvector, so each verify run only uploads a bundle and runs tests. Without this, every 15-minute run first spends minutes installing Chromium libraries and Bun.
3. **Env vars and secrets by reference, never persisted.** Start with `env` on create and per exec (returned nowhere, redacted from logs, held only in action memory, name/digest stored). Next, secret references resolved at the action boundary; later, evaluate the off-box credential injector for Git and registry tokens. Needed to clone a private repo or hand a test run its config without baking values into commands.
4. **Make `capabilities` real filters.** Accept `require: Capability[]` (or derive it from the request: `ports` when ports are asked for, `pause` when idle pause is asked for) and exclude providers that lack it, as sandboxRouter and Sandcovery do. Pair with numeric limits from idea 1 so a request for a 90-minute session skips providers whose max TTL is shorter, with the same typed refusal.
5. **Ports and preview URLs per request, then egress policy.** `ports: number[]` (declared at create, because Modal/Vercel-style providers require it) is enough for serving a built app to Playwright. `egress: allow_all | deny_all | allowlist` is worth adding only where a provider can enforce it, declared as `egressModes` per provider (Sandcovery pattern); unsupported combinations must fail rather than be ignored.
6. **Lifecycle hygiene:** idempotency key on create with a "create outcome unknown, do not retry elsewhere" state (ComputeSDK `create_outcome_unknown`); a record-before-create plus timer teardown for sessions; `idle_timeout` where a provider supports it.
7. **Low priority:** live resource monitor (Sandcovery `monitor`) to help pick sizes, warm pools and `createMany` batching, GPU requests, multi-key per provider.

### Suggested request shape (illustration, not a design commitment)

```ts
// Run/Session create arguments
{
  resources: { minVcpu: 4, minMemoryGb: 8, minDiskGb: 20 },
  image: { preset: 'bun-playwright' },          // later: { ociImage } | { snapshotId } per provider
  env: { CI: '1' },                              // never returned or persisted as values
  ports: [3000],
  require: ['background'],                       // checked against descriptor capabilities
  plan: true,                                    // dry run: chosen provider, size, estimated cost
}
```

---

## 8. Open Unknowns and Things To Verify Before Building

- **ComputeSDK:** how `secrets` are injected and whether commands/logs are masked on sandboxes; whether the hosted platform honors `egress` or only direct adapters do; free credit ($1 vs $5); the CLI `project sync` mechanism (page not read); whether any provider supports git clone on create.
- **Sandcovery:** the server is hosted and its source was not found, so routing behavior beyond the docs and published contract is **[inferred]**; secrets are absent from the contract (not just undocumented); how API-key limits (TTL cap, spend limit, provider allowlist) are configured was not read in detail.
- **sandboxRouter:** hosted-key pricing and security terms were not read; project is young (15 stars, `0.21.1`).
- **Kubik:** actual deliverable sizes per adapter beyond defaults must be verified against each provider SDK before putting numbers in the catalog (the earlier research gives Daytona, Blaxel, InstaBox and Boxd limits; Luxor is covered only in [`luxor-sandbox.md`](./luxor-sandbox.md)). Confirm that ADR-0003 allows `env` values to pass through an action without any persisted copy, including retries and `_scheduled_functions` arguments.

---

## 9. Primary Sources Cited

- ComputeSDK: [llms.txt](https://www.computesdk.com/llms.txt), [docs index](https://docs.computesdk.com/llms.txt), [SDK reference](https://docs.computesdk.com/interfaces/sdk/reference.md), [routing](https://docs.computesdk.com/platform/routing.md), [errors and limits](https://docs.computesdk.com/interfaces/sdk/errors.md), [lifecycle](https://docs.computesdk.com/sandboxes/lifecycle.md), [previews](https://docs.computesdk.com/sandboxes/previews.md), [billing](https://docs.computesdk.com/platform/billing.md), [REST API](https://docs.computesdk.com/platform/api-reference.md), [Blaxel provider page](https://docs.computesdk.com/platform/providers/blaxel.md), [rate card API](https://platform.computesdk.com/api/v1/sandboxes/pricing), [npm `computesdk@4.2.0`](https://www.npmjs.com/package/computesdk), [GitHub](https://github.com/computesdk/computesdk).
- Sandcovery: [llms.txt](https://www.sandcovery.com/llms.txt), [Ephemeral Boxes](https://www.sandcovery.com/docs/sandboxes.md), [Routing](https://www.sandcovery.com/docs/routing.md), [Templates](https://www.sandcovery.com/docs/templates.md), [Pricing](https://www.sandcovery.com/pricing.md), [Amazon EC2 provider page](https://www.sandcovery.com/providers/ec2.md), [npm `@sandcovery/sdk@0.48.0`](https://www.npmjs.com/package/@sandcovery/sdk); local: `gitg/scripts/orca-vm/sandcovery-common.ts`, `sandcovery-verify.ts`, `sandcovery-base-snapshot.ts`, `sandcovery-state.example.json`.
- sandboxRouter: [site](https://sandboxrouter.ai), [GitHub `gigialc/sandboxrouter`](https://github.com/gigialc/sandboxrouter), [npm `@sandboxrouter/sdk@0.21.1`](https://www.npmjs.com/package/@sandboxrouter/sdk).
- Kubik: [`adapter.ts`](../../packages/sdk/src/providers/adapter.ts), [`catalog.ts`](../../packages/sdk/src/providers/catalog.ts), [`guardrails.ts`](../../convex/guardrails.ts), [`sandbox-providers-and-convex-sdks.md`](./sandbox-providers-and-convex-sdks.md).
