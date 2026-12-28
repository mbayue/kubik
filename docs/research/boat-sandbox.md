# boat.dev as a Kubik Provider

- **Scope:** whether boat.dev can be a Kubik cloud Provider (Runs and Sessions), against the contract in [`docs/agents/adding-a-provider.md`](../agents/adding-a-provider.md) and `packages/sdk/src/providers/adapter.ts`.
- **Sources (primary only):** [boat.dev](https://boat.dev/), [pricing](https://boat.dev/pricing), [Terms](https://boat.dev/terms), [docs index](https://docs.boat.dev/llms.txt) and its pages, the [OpenAPI spec](https://docs.boat.dev/openapi/boat-v1.yaml), and the npm tarballs of `@boatdev/sdk@1.17.0` and `@boatdev/convex@0.3.0`, unpacked outside the repo. `openapi L123` means a line in that spec as downloaded. `sdk:file:123` means a file under the SDK package's `dist/esm/`.
- **Evidence:** the initial research used public docs, two rejected-auth requests to `GET /me`, and a local bundle test. The [live probe results](#live-probe-results-2026-12-28) document the follow-up with an authenticated trial account.
- **Date inspected:** 2026-12-28.

## Summary

| #   | Question         | Answer                                                                                                                                                                                     | Confidence                                |
| --- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- |
| 1   | Architecture     | One Linux VM per sandbox on bare metal. Stop keeps the disk, delete erases it. No region choice, so **EU is not guaranteed**. Shared operator key is allowed by the Terms, with conditions | High                                      |
| 2   | SDK and bundling | `@boatdev/sdk` 1.17.0 (MIT). A **zero-dependency `fetch()` adapter** is better: 2.8 KB vs 1,087 KB                                                                                         | High                                      |
| 3   | Auth             | One key, `Authorization: Bearer boat_...`. Create with `noEnv: true`                                                                                                                       | High                                      |
| 4   | Pricing          | Flat price per size per second, from $0.018/h. `billingModel: "allocated"`                                                                                                                 | High, except the form of the $40 credit   |
| 5   | Sizes            | `small`, `default`, `large` ($100+), `xlarge` ($250+). No region parameter                                                                                                                 | High                                      |
| 6   | Images           | No OCI or Dockerfile boot. `imageKind: "none"`                                                                                                                                             | High                                      |
| 7   | Exec             | HTTP, NDJSON stream, native detached commands with byte offsets and process-group kill. No cancel for foreground commands                                                                  | High on the API, shell semantics unprobed |
| 8   | Files            | JSON up to 5 MiB, signed URLs with no size limit                                                                                                                                           | High                                      |
| 9   | Ports            | HTTPS URLs, token-gated or public, no TTL                                                                                                                                                  | High                                      |
| 10  | Lifecycle        | Native TTL and renewal. Auto-stop **never deletes**. `DELETE` erases disk and snapshots                                                                                                    | High                                      |
| 11  | Usage            | Per-sandbox seconds and dollars, readable 30 days after delete                                                                                                                             | High, lag unprobed                        |
| 12  | Verdict          | **Conditional Go**                                                                                                                                                                         |                                           |

## Q1. Product architecture

**Answer: full KVM-capable Ubuntu VMs on bare metal, with disk persistence through stop, permanent erase through delete, and no selectable region.** **Confidence: high.**

- Each sandbox is its own VM with its own kernel, disk and IP ([isolation](https://docs.boat.dev/security/isolation)). Ubuntu 24.04 LTS, Linux 6.8, x86_64, `/dev/kvm` on every sandbox, no GPU ([machines](https://docs.boat.dev/machines), [FAQ](https://docs.boat.dev/faq)). The API's `machineProvider` is `baremetal` (openapi L359).
- The `user` account has passwordless `sudo` ([isolation](https://docs.boat.dev/security/isolation)).
- **Regions:** boat picks the host. Without a signed DPA, sandboxes can run in France, Germany, Japan, Lithuania, the Netherlands, Poland, Sweden or the UK ([compliance](https://docs.boat.dev/compliance#data-location)). The standard DPA limits hosting to Europe and can only be signed on a $500+ plan ([DPA](https://docs.boat.dev/dpa)). Snapshots are stored in Europe ([FAQ](https://docs.boat.dev/faq)). Content providers: OVH, Cherry Servers, Hetzner, Cloudflare, Backblaze ([DPA](https://docs.boat.dev/dpa#subprocessors)).
- **Stop:** saves the disk, removes the VM; there is no pause. API state is `archived`. The disk is kept at least 14 days, and no compute is billed ([stop](https://docs.boat.dev/snapshots/stop), [data retention](https://docs.boat.dev/data-retention)). A resume within 10 minutes usually gets the same machine with memory, but the docs say not to rely on it ([FAQ](https://docs.boat.dev/faq)).
- **Delete:** irreversible erase of content, unshared snapshots and machine data ([delete](https://docs.boat.dev/data-retention/delete)). See Q10.
- States: `init, provisioning, provisioned, cloning, ready, idle, running, archiving, archived, error, cancelled` (openapi L255 area). IDs look like `bx_23456789`.

**Kubik mapping**

- **Run:** `POST /sandboxes` -> exec -> `DELETE`.
- **Session:** `POST /sandboxes` with `ttlSeconds` -> commands and files -> `PATCH` to renew -> `DELETE`.
- Never create saved snapshots. Never reuse a sandbox across end users; boat does not clean one between users ([isolation](https://docs.boat.dev/security/isolation)).

**Terms: shared operator key or BYOK only?** ([Terms](https://boat.dev/terms), version 2026-10-12)

- TOS-8 explicitly allows building an app, platform or service on boat that gives your own end users sandboxes and public URLs, and charging for it. **A shared operator key is allowed.**
- Conditions: end users reach boat only through your product; never give them account logins or keys; bind them to rules at least as protective as TOS-6/TOS-7 and enforce them; provide support; act on abuse notices; pay all usage; publish privacy notices.
- TOS-6 and TOS-2 forbid selling boat itself as a plain sandbox or compute offering without written approval. Kubik runs arbitrary user commands, so it sits near that line. Asking `support@boat.dev` for a written yes is cheap.
- TOS-5: trial credit may not be used for resale, shared access or continuous background work. TOS-6 bans mining, abusive scraping, idle parking and limit bypass. Public services can be taken down without notice (TOS-7).

## Q2. Official SDK, REST API and Convex bundling

**Answer: an official generated SDK exists and works in a Convex-like bundle, but Kubik should use a small `fetch()` adapter.** **Confidence: high.**

**Packages**

| Package                                                                  | Facts                                                                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`@boatdev/sdk`](https://www.npmjs.com/package/@boatdev/sdk) 1.17.0      | MIT, published 2026-12-12, OpenAPI Generator output. One dependency, `age-encryption ^0.3.1` (9 packages installed). No `engines`, no `exports`; CJS `main`, ESM `module`. 6.8 MB unpacked, 1,769 files. [Docs](https://docs.boat.dev/sdks/typescript) say Node 18+. No `.node` or `.wasm` files in the install |
| [`@boatdev/convex`](https://www.npmjs.com/package/@boatdev/convex) 0.3.0 | MIT, [source](https://github.com/ariana-dot-dev/boat-convex), peer `convex ^1.51.1`. A component with its own tables that reads one `BOAT_API_KEY` from env ([docs](https://docs.boat.dev/integrations/convex)). **Unsuitable for per-request BYOK**                                                            |

**REST API:** base `https://boat.dev/api/v1`, bearer auth (openapi L9, L56). Spec at `https://docs.boat.dev/openapi/boat-v1.yaml`. Main paths: `/sandboxes`, `/sandboxes/{sandboxId}` (GET, PATCH, DELETE), `.../stop`, `.../resume`, `.../commands`, `.../commands/{processId}[/stream]`, `.../files[/upload-url|/download-url]`, `.../host`, `.../ports`, `.../usage`, `/me`, `/limits`, `/deletion-operations/{operationId}`.

**SDK source observations**

- `BASE_PATH` is `https://boat.dev/api/v1` (`sdk:runtime.js:15`); a module-level `DefaultConfig` exists (`sdk:runtime.js:62`). No `process.env` fallback; env only appears in comments (`sdk:customer-key.js:124`).
- `Authorization: Bearer` is set per request (`sdk:apis/BoatApi.js:188`).
- The default fetch is a custom HTTP/2 client with module-level `sessions` and `http1Only` caches keyed by origin, loading `node:http2` through a variable (`sdk:http2-fetch.js:8`, `:9`, `:65`). Passing `fetchApi: fetch` avoids it (`sdk:runtime.js:81`).
- `pushDir`/`pullDir` import `node:child_process` (`sdk:boat-helpers.js:524`).

**Bundle test.** esbuild 0.27.0 with the options Convex 1.51.2 uses (`platform: "node"`, `format: "esm"`, `target: "esnext"`, `splitting`, `treeShaking`, `keepNames`, `conditions: ["convex","module"]`, minified syntax and identifiers), then run on Node 26 against the real API with an invalid key.

| Variant                      | Output                                  | Plain ESM run                                         | With a `require` shim (how Convex loads bundled CJS) |
| ---------------------------- | --------------------------------------- | ----------------------------------------------------- | ---------------------------------------------------- |
| A. SDK bundled               | 1,113,021 bytes, 353 inputs, 0 warnings | Fails: `Dynamic require of "crypto" is not supported` | Works (HTTP 401)                                     |
| B. SDK as `externalPackages` | 1,371 bytes                             | Works                                                 | Works                                                |
| C. Pure `fetch()` adapter    | 2,904 bytes, no externals               | Works                                                 | Works                                                |

The shim is a local approximation of Convex's runtime, not a deploy.

**Recommendation: C.** Every feature Kubik needs is plain HTTP plus NDJSON. It adds no dependency, no `externalPackages` entry and no SDK global state, and it runs the same in the Kubik SDK, Convex and Workers.

## Q3. Auth and BYOK

**Answer: a single bearer key. No region. Organization is optional.** **Confidence: high; exact key length and charset unknown.**

- `Authorization: Bearer boat_...`. Old `box_` keys still work ([API keys](https://docs.boat.dev/api-keys)). Env name `BOAT_API_KEY`; `BOAT_API_BASE` appears only in doc examples.
- Organization: `X-Boat-Org` header or `org` field, only needed for account keys acting for a team ([API keys](https://docs.boat.dev/api-keys)). Skip it in v1.
- **Keys expire:** 30 days by default, 365 days maximum ([FAQ](https://docs.boat.dev/faq), [API keys](https://docs.boat.dev/api-keys)). The FAQ also says `--ttl never` works, which conflicts with "every new key expires". Set an explicit expiry for the operator key and a reminder.
- Presets: `ci` can create, use and delete sandboxes; `full-sandbox` cannot create ([scopes](https://docs.boat.dev/api-keys/scopes)). Recommend `ci`.
- 401 body observed: `{"ok":false,"type":"sandbox.error","status":401,"code":"unauthorized","message":"unauthorized",...,"requestId":"req_..."}`.
- **Critical:** without `noEnv: true`, a new sandbox receives the key owner's environment variables, secret files, GitHub token, agent logins and an in-sandbox API key. With it, none of those ([access and credentials](https://docs.boat.dev/environments/access)). Set it on every create, operator and BYOK. It does not restrict networking. Every sandbox still has `ASCII_TOKEN`, limited to hosting its own ports ([FAQ](https://docs.boat.dev/faq)).

**Kubik wiring**

- Credential field `boatApiKey`, header `X-Kubik-Boat-Key`, env `BOAT_API_KEY`.
- Redaction now lives in `packages/sdk/src/redaction.ts`: add `{ prefixes: ["boat", "box"], separator: "_", body: "[A-Za-z0-9_-]{16,}" }` to `KEY_FAMILIES` (the length guard keeps words like `boat_sdk` visible), `x-kubik-boat-key` to `KUBIK_CREDENTIAL_HEADER_NAMES`, `boatApiKey` to `CREDENTIAL_FIELD_NAMES`. `_token` is already a preview token parameter. Also check the `_port_auth` cookie and signed file URLs.

## Q4. Pricing, plans, $40 credit and limits

**Answer: flat per-size hourly price, billed per second while running. `billingModel: "allocated"`.** **Confidence: high, except the credit.**

| Size      | vCPU / RAM / disk   | $/hour | Plan  |
| --------- | ------------------- | ------ | ----- |
| `small`   | 2 / 4 GB / 51 GB    | 0.018  | any   |
| `default` | 4 / 8 GB / 51 GB    | 0.036  | any   |
| `large`   | 8 / 16 GB / 111 GB  | 0.072  | $100+ |
| `xlarge`  | 16 / 32 GB / 251 GB | 0.200  | $250+ |

Source: [pricing](https://boat.dev/pricing). Accounts from before December 2026 keep older gates ([FAQ](https://docs.boat.dev/faq)).

| Plan / month         | VM time          | Concurrent | Starts min / hour / day |
| -------------------- | ---------------- | ---------- | ----------------------- |
| $20                  | $20              | 100        | 12 / 60 / 200           |
| $100                 | $105             | 330        | 33 / 231 / 924          |
| $250                 | $268             | 672        | 53 / 352 / 1,408        |
| $500                 | $545             | 1,150      | 75 / 1,000 / 8,000      |
| $1,000               | $1,110           | 1,661      | 90 / 1,225 / 9,800      |
| $2,000               | $2,250           | 2,400      | 108 / 1,500 / 12,000    |
| Trial (7 days, card) | 25 compute hours | 2          | 5 / 25 / 75             |

Sources: [pricing](https://boat.dev/pricing), [limits](https://docs.boat.dev/limits), [free trial](https://docs.boat.dev/free-trial).

- Trial also requires auto-stop of 2 hours or less and has no `large` ([FAQ](https://docs.boat.dev/faq)).
- Included plan time resets each period. Wallet money does not expire. The wallet needs a plan first and never pays the plan ([billing](https://docs.boat.dev/billing)).
- **Extra starts** above the included rate cost $0.03 to $0.07, paid from the wallet **by default**, up to 3x per minute and 6x per hour or day, then 429. `boat billing extra-starts fail` turns paying off ([limits](https://docs.boat.dev/limits#extra-starts)).
- Stopped sandboxes cost nothing. Saved snapshots beyond the included count cost $0.0448 per day. Egress is not billed ([pricing](https://boat.dev/pricing)).
- API rate limit: 10,000 requests per 60 s per IP, all endpoints ([limits](https://docs.boat.dev/limits)). Convex egress IPs may be shared, and polling counts. Prefer streams.
- No dollar spend cap on personal accounts; with auto top-up off, spend stops at plan plus wallet ([FAQ](https://docs.boat.dev/faq)).
- **The $40 credit:** primary sources do not say what form it takes (wallet, gift or other). The API has a gifted state (`LimitsResponse.pastDue` note, openapi). If it is wallet money, a plan is still required. Check `GET /limits` before assuming anything. At the `default` rate, $40 is about 1,111 hours; at `small`, about 2,222.

## Q5. Sizing and regions

**Answer: `type` is `small | default | large | xlarge`; there is no region parameter. `large` is gated on the $20 plan.** **Confidence: high.**

- `type` on create, resume and fork, default `default` (openapi `CreateSandboxRequest`, L1271). CLI `--type`. No custom sizes ([FAQ](https://docs.boat.dev/faq)).

| Kubik size     | boat `type` | Actual | $/hour | Note                                                   |
| -------------- | ----------- | ------ | ------ | ------------------------------------------------------ |
| none (default) | `small`     | 2 / 4  | 0.018  | boat's own default is `default`, so always send `type` |
| `small` 1/2    | `small`     | 2 / 4  | 0.018  | over-provisions                                        |
| `medium` 2/4   | `small`     | 2 / 4  | 0.018  | exact                                                  |
| `large` 4/8    | `default`   | 4 / 8  | 0.036  | exact                                                  |
| `xlarge` 8/16  | `large`     | 8 / 16 | 0.072  | needs $100+ plan                                       |

**Rejections** ([limits](https://docs.boat.dev/limits))

| HTTP | code                                          | Meaning                                                                  |
| ---- | --------------------------------------------- | ------------------------------------------------------------------------ |
| 403  | `machine_class_plan_required`                 | size not in plan; body has `requiredPlanDollars`                         |
| 403  | `trial_machine_class_not_allowed`             | `large` during trial                                                     |
| 403  | `plan_required`                               | feature not in plan                                                      |
| 402  | `billing_required`, `team_member_cap_reached` | no money or plan                                                         |
| 429  | `rate_limited`                                | start window full; `window`, `cause`, `nextStartAt`, `retryAfterSeconds` |
| 429  | `limit_reached`, `member_limit_reached`       | concurrency                                                              |
| 429  | `trial_compute_limit_reached`                 | trial hours used                                                         |
| 429  | `IP_RATE_LIMIT_EXCEEDED`                      | API rate limit                                                           |
| 503  | `no_ready_machine`, `service_unavailable`     | capacity                                                                 |

`reclassifySizeRejection` never reclassifies 401, 403 or 404 (`packages/sdk/src/providers/adapter.ts:408`), so the adapter must **map the 403 plan codes to an infra or plan error itself**. Parse both `code` and `error`: some plan errors use an `error` string. The trial docs and API reference name different codes for trial `large`; handle both.

## Q6. Custom images (`imageKind`)

**Answer: `none`.** **Confidence: high.**

- "boat has no custom image and no Dockerfile build" ([FAQ](https://docs.boat.dev/faq)). `CreateSandboxRequest` has no image field.
- `from` takes a saved snapshot name or share code. That could later back `provider-template`, but saving needs the $100+ plan ([pricing](https://boat.dev/pricing)). Do not declare it in v1, and do not declare `custom-image`.
- Docker runs inside the VM, so users can `docker run` any image themselves.
- Preinstalled ([base image](https://docs.boat.dev/machines/tools)): Node 24, Bun, Deno, pnpm, Python 3.12, uv, Go, Rust, Java 11, Docker 29 with compose, git, gh, rg, jq, curl, Chrome, ffmpeg and several coding agents. `bash`, `setsid`, `tar`, `base64`, `stat`, `dd` are not listed but are standard on Ubuntu 24.04 (**probe**). Docker may start a few seconds after `ready` ([readiness](https://docs.boat.dev/readiness)).

## Q7. Commands, streaming, timeouts, abort and background jobs

**Answer: native foreground, streamed and detached execution. Foreground commands cannot be cancelled.** **Confidence: high on the API, medium on semantics.**

`POST /sandboxes/{sandboxId}/commands` (openapi L9520; `CommandRequest` L3380):

- `command` (string), `cwd` (documented as **relative** to the work directory), `env` (32 KB, not saved), `stdin` (5 MB), `user`, `timeoutSeconds` 1 to 600 (default 30), `detached`, `stream`.
- The [FAQ](https://docs.boat.dev/faq) says the command API has no `env` field, while the spec defines one. **Probe it** before relying on it.
- No argv form, and the shell is not specified. Wrap as `bash -c` with quoting, and `cd` inside the script for absolute working directories.
- Result: `exitCode`, `signal`, `oomKilled`, `stdout`, `stderr`, `*Truncated`, `timedOut`, `commandId`. 8 MiB per stream.
- `stream: true` returns NDJSON frames `started, stdout, stderr, heartbeat, exit, error`. `error.retryable: true` means it never ran. No WebSocket needed.
- Retry hazard: `504 sandbox_unresponsive`, `409 sandbox_direct_failed` and `502 boat_direct_failed` may mean the command already ran. Never auto-retry those ([API](https://docs.boat.dev/api/v1)). Commands sent during start wait briefly, then `409 sandbox_starting`.

**Detached** ([background commands](https://docs.boat.dev/long-running-tasks/background-commands))

- Start returns `processId`, `pid`, log paths. No time limit. Does not survive a stop.
- `GET .../commands/{processId}?stdoutOffset&stderrOffset`: `running`, `exitCode`, `signal`, next offsets, `more`, up to 1 MiB per stream, cut on whole UTF-8 characters. This maps almost 1:1 to `pollDetached`. There is no `maxBytes`, so the adapter truncates and computes the next offset in UTF-8 bytes.
- `GET .../stream` attaches; it sends `reconnect` with offsets after 10 minutes.
- `DELETE .../commands/{processId}` sends SIGTERM to the process group, then SIGKILL after 5 s. Detached processes only. No `setsid` helper should be needed (**probe** child cleanup).

**Abort:** there is no kill endpoint for a foreground or streamed command, and aborting the HTTP request is not documented to stop it. For a cancellable command, run it detached and kill it, or delete the sandbox (correct for Runs).

**Privacy:** command history with output is kept 24 hours ([retention](https://docs.boat.dev/data-retention#command-history)). `monitoring: false` turns that off while keeping live attach and offset reads ([monitoring off](https://docs.boat.dev/data-retention/snapshots-and-monitoring-off#monitoring-off)). Recommended, after probing that detached status still works.

## Q8. Files and archives

**Answer: covers Kubik's 25 MiB file and 64 MiB archive caps through signed URLs.** **Confidence: high.**

- `GET`/`PUT /sandboxes/{sandboxId}/files`: JSON, `utf8` or `base64`, 5 MiB max (`413 file_too_large`).
- `POST .../files/upload-url` and `.../download-url` (openapi L9465, L9492; `FileUrlRequest` L3349): signed `PUT`/`GET`, no `Authorization` header, TTL 1 to 3600 s (default 900), no size limit ([large files](https://docs.boat.dev/ssh-access#large-files)).
- Paths must resolve under `/home/user` or `/tmp`, else `400 invalid_path`. For other paths, stage in `/tmp` and move with `sudo` through exec.
- Signed URLs do **not** work on a sandbox with `inbound: boat-only` ([large files](https://docs.boat.dev/ssh-access#large-files)). Turning that on to close raw ports (Q9) leaves only the 5 MiB JSON calls.
- Treat signed URLs as secrets. Their host is undocumented (**probe**). Convex must still stay within its own action memory limits for 64 MiB.

## Q9. Ports and preview URLs

**Answer: dynamic ports, `signed` and `public` access, no expiry.** **Confidence: high.**

- `POST /sandboxes/{sandboxId}/host` `{port, public?, localhost?, title?}` returns `url`, `isProtected`, `access` (openapi L9958, `HostPortRequest` L2113). Form: `https://<name>-<port>.on.boat.dev`.
- Default is token-gated with `?_token=`, which sets a `_port_auth` cookie for 7 days. `public: true` drops the token ([hosting](https://docs.boat.dev/hosting)).
- The URL carries its own credential, so Kubik `signed` fits, with `expiresAt: null`. A requested TTL cannot be enforced; say so or reject it. Revoke with `DELETE .../ports/{port}`.
- Create-time `hostedPorts` also exists. URLs and tokens survive resume. No custom domains. Cross-site iframes may block the cookie ([FAQ](https://docs.boat.dev/faq)).
- App must bind `0.0.0.0`, or set `localhost: true`.
- **Gotcha:** publishing a URL also opens a raw TCP port by default where the sandbox has a public IP, bypassing the token. `inbound: "boat-only"` blocks it ([hosting](https://docs.boat.dev/hosting#connect-to-the-public-address)), but network controls are a $500+ plan feature ([pricing](https://boat.dev/pricing)). Document this: a "signed" preview does not protect a service from direct IP access.

## Q10. Lifecycle, TTL, auto-stop and leak prevention

**Answer: native TTL and renewal exist. Expiry only stops. Kubik must `DELETE`.** **Confidence: high.**

- Create `ttlSeconds`: 1 to 2,592,000 or `null`, default 3600, counted from create or last resume, not activity ([auto-stop](https://docs.boat.dev/long-running-tasks/auto-stop)). Kubik's 24 h maximum fits.
- Renew: `PATCH /sandboxes/{sandboxId}` `{ttlSeconds, extendOnly}` sets now + TTL (openapi `UpdateSandboxRequest` L1623). Native `renewTtl`.
- Auto-stop stops the sandbox and keeps its disk. No delete-on-expiry option exists.
- **`DELETE /sandboxes/{sandboxId}`** needs header `X-Ascii-Confirm-Delete: <that id>`, else `409` and nothing happens. It returns `202` with a `DeletionOperation`; poll `GET /deletion-operations/{operationId}`. A running sandbox stops at once with no last snapshot, billing ends, and the sandbox and its unshared snapshots are erased ([delete](https://docs.boat.dev/data-retention/delete)).
- **Storage charges:** none leak. Automatic snapshots of stopped sandboxes are free in any case; only saved snapshots above the included count are billed, and Kubik creates none. After `DELETE`, erasure may wait for outstanding upload URLs to expire (`waiting_for_uploads`); that is a data retention delay, not a charge. Use short upload URL TTLs.
- Billing and usage records, and machine history, remain after delete ([retention](https://docs.boat.dev/data-retention#records-kept-after-content-deletion)).

**Leak defences**

1. Always `DELETE` in `finally`. A stop is not cleanup.
2. Send `Idempotency-Key` on create, so a retry never makes a second billed sandbox ([limits](https://docs.boat.dev/limits#retry-rules)).
3. Set `ttlSeconds` on every sandbox. It caps compute spend if Kubik crashes.
4. Set `snapshots: false`: a stop then erases the sandbox ([snapshots off](https://docs.boat.dev/data-retention/snapshots-and-monitoring-off#snapshots-off)). Kubik never resumes, so nothing is lost. Probe whether a record remains.
5. Set a `labels` entry such as `kubik=session` and sweep leftovers with a label filter.
6. Create returns `202` while provisioning; `cancelled` means no machine was obtained. The SDK's `waitUntilReady` does not treat `cancelled` as terminal (`sdk:boat-helpers.js:24`), so handle it in the adapter.

## Q11. Usage and cost settlement (`getUsageByRef`)

**Answer: strong. One endpoint gives billable seconds and list-price dollars, also after delete.** **Confidence: high; lag unprobed.**

- `GET /sandboxes/{sandboxId}/usage?since&until` (openapi L10675, `SandboxUsageResponse` L4040): `seconds`, `dollars`, `secondsPerDollar`, `billingMultiplier`, `sandboxType`, `running`.
- Works for stopped sandboxes and for 30 days after delete ([billing](https://docs.boat.dev/billing#per-sandbox-usage), [delete](https://docs.boat.dev/data-retention/delete#what-a-delete-keeps)).
- Return `null` while `running` is true; once false, report the figures as exact.
- `seconds` is **already scaled** by size (small 0.5, default 1, large 2, xlarge 50/9). Wall seconds = `seconds / billingMultiplier`; `vcpuSeconds` = wall seconds x vCPU. `dollars` is list price regardless of plan or credit, and excludes extra-start fees.
- `running` can also be false for an up-but-paused meter (refused stop or full server disk). Settle only after delete or stop.

## Q12. Verdict, descriptor, blockers and probe checklist

**Answer: Conditional Go.** **Confidence: medium until probed.**

Why it fits: cheap flat pricing, plain REST that bundles trivially, native detached commands with offsets and group kill, signed file URLs, preview URLs, native TTL renewal and post-delete usage.

```ts
defineProvider({
  id: "boat",
  name: "boat",
  kind: "real",
  capabilities: ["ports", "background"], // no "pause": boat has stop/resume only
  imageKind: "none",
  sizeTable: {
    default: { vcpu: 2, memoryGb: 4, hourlyUsd: 0.018, probedAt: "probe" },
    sizes: {
      small: { vcpu: 2, memoryGb: 4, hourlyUsd: 0.018, probedAt: "probe" },
      medium: { vcpu: 2, memoryGb: 4, hourlyUsd: 0.018, probedAt: "probe" },
      large: { vcpu: 4, memoryGb: 8, hourlyUsd: 0.036, probedAt: "probe" },
      // xlarge: { vcpu: 8, memoryGb: 16, hourlyUsd: 0.072 } needs the $100+ plan
    },
  },
  pricing: {
    vcpuHourUsd: 0.0045,
    gbHourUsd: 0.00225,
    billingModel: "allocated",
  },
  baselineBootMs: 0, // probe
  baselineExecMs: 0, // probe
});
```

The two rates are a derivation, not boat's price list: they reproduce the `small`, `default` and `large` prices exactly. BYOK header: `X-Kubik-Boat-Key`.

**Every create:** `{ type, ttlSeconds, noEnv: true, snapshots: false, monitoring: false, labels }` plus `Idempotency-Key`. The last three body flags need the probe.

**Conditions and blockers**

1. Confirm the plan on the account and what the $40 credit is. No plan and no trial means `402`.
2. `xlarge` (Kubik) needs the $100 plan. Omit it from the size table on $20.
3. $20 plan start limits (12/min, 200/day) are tight for a shared operator key, and overage starts draw on the wallet by default. Set extra starts to `fail`.
4. Region cannot be pinned; a sandbox may run in Japan.
5. No custom images.
6. Foreground commands cannot be cancelled.
7. Raw TCP exposure next to protected preview URLs.
8. TOS resale wording: get written confirmation from boat for a public Kubik deployment.
9. Operator key expiry.

**Doc inconsistencies seen:** command `env` (spec yes, FAQ no); trial `large` error code; key expiry "never".

### Live-probe checklist

Add `BOAT_API_KEY` to `.env.convex`. Never print the key. Delete every sandbox in `finally`.

- [ ] `GET /me`, `GET /limits?include=features`: plan, wallet or gift, sizes, start limits. Set extra starts to `fail`.
- [ ] Key prefix, length and character set (report shape only), to confirm the redaction rule. Confirm a `ci` key covers every call below.
- [ ] Create `small` with the full flag set. Is `snapshots: false` / `monitoring: false` accepted on this plan? Time to ready and first exec.
- [ ] Create `default`; create `large` and record the exact 403 body.
- [ ] `nproc`, `MemTotal`, and `which bash setsid tar base64 stat dd`; GNU `dd` `iflag` support.
- [ ] `noEnv`: no account variables, tokens or in-sandbox key present.
- [ ] Which shell runs `command`; `exit 3`; timeout result shape; absolute `cwd`; `env` field.
- [ ] Abort a foreground request and check whether the process survives.
- [ ] Detached: start, offset polling with multibyte output, stream attach, kill, child process cleanup, status with monitoring off.
- [ ] Output over 8 MiB sets `stdoutTruncated`.
- [x] 25 MiB and 64 MiB upload and download through signed URLs; record the URL host.
- [ ] Host private and public ports; token format; reachability of the raw IP and port; `DELETE` port.
- [ ] `PATCH` TTL with `extendOnly`; let a 60 s TTL expire and see what remains with `snapshots: false`.
- [ ] `DELETE` without and with the confirm header; poll the operation; `GET` gives 404; list and snapshots are empty.
- [ ] Usage before and after delete: settlement lag, `seconds` scaling.
- [ ] Replay a create with the same `Idempotency-Key`.

## Kubik Integration Verdict

**Conditional Go.** Build a zero-dependency `fetch()` adapter once the live probe confirms the plan and credit, the create flags (`noEnv`, `snapshots: false`), command shell behaviour and delete cleanup. It is a strong technical fit and unusually cheap. It is a poor fit if Kubik needs guaranteed EU placement, OCI images, or 8/16 sandboxes on the $20 plan.

## Live Probe Results (2026-12-28)

**Source and method:** direct `fetch()` calls to the documented API at `https://boat.dev/api/v1`, with the key supplied through Node's `--env-file` option. Times are wall-clock from the probe process. URLs and credentials were redacted in the probe output. The documented endpoints and response contracts are in the [boat API reference](https://docs.boat.dev/api/v1), [limits guide](https://docs.boat.dev/limits), [background command guide](https://docs.boat.dev/long-running-tasks/background-commands), [large file guide](https://docs.boat.dev/ssh-access#large-files), [hosting guide](https://docs.boat.dev/hosting), and [delete guide](https://docs.boat.dev/data-retention/delete).

### Account and limits

| Item                           | Observed                                                                                                                                                                                               |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Key shape                      | `prefix=boat_`, length 69, charset `alnum-_`. Raw key not recorded.                                                                                                                                    |
| `GET /me`                      | HTTP 200, account active, `accountPlan: user`.                                                                                                                                                         |
| `GET /limits?include=features` | HTTP 200, `accessTier: trial`, `plan: null`, `sandboxPlanKey: trial`, `billingStatus: gifted`, `subscriptionStatus: gifted`.                                                                           |
| Credit                         | Wallet balance `$40`; `packBalanceDollars: 40`; `creditBalanceHours: 1111.11`; `creditBalanceSeconds: 4000000`; `creditUsedSeconds: 0`. The credit is represented as a gifted pack and wallet balance. |
| Current limits                 | 2 active sandboxes, 5 starts/minute, 25/hour, 75/day. Standard limits shown as 100 active, 12/minute, 60/hour, 200/day.                                                                                |
| Size gates                     | `small` and `default` available; `large` unavailable until the $100/month plan; `xlarge` unavailable until $250/month.                                                                                 |
| Extra starts                   | `keepGoing.mode: wallet`, `available: false`, `enabled: false`; no settings were changed. `nextStartDollars: 0`.                                                                                       |

### Create, machine and command behavior

| Probe                 | Result                                                                                                                                                                                                                                                                            |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `small`, full flags   | HTTP 202. `noEnv: true`, `snapshots: false`, `monitoring: false`, TTL 300, labels, and idempotency header were accepted. Ready in 2,765 ms from request start. The created record reported 2 vCPU, 4 GB and multiplier 0.5.                                                       |
| Same idempotency key  | HTTP 202 and same sandbox ID, confirming replay did not create another sandbox. The response reflected the existing ready sandbox.                                                                                                                                                |
| First diagnostic exec | HTTP 200, 1,337 ms wall time; command result reported `startMs: 26`, `noticedMs: 27`. `nproc` was 2 and `MemTotal` was 4,004,508 kB.                                                                                                                                              |
| Tools and OS          | `bash`, `setsid`, `tar`, `base64`, `stat`, and `dd` were found. OS was Ubuntu 24.04.4 LTS. The initial `dd --help` grep did not prove `skip_bytes,count_bytes`; those flags remain unverified.                                                                                    |
| `noEnv` check         | Environment names matching boat, ASCII, token, GitHub, API key or secret were `ASCII_API_URL`, `ASCII_PORT`, `ASCII_TOKEN`, and `BOAT_ID`. No `BOAT_API_KEY` or account credential name appeared. `ASCII_TOKEN` is the documented in-sandbox hosting token.                       |
| `default`             | HTTP 202, ready in 1,200 ms. `nproc` was 4 and `MemTotal` was 8,127,436 kB.                                                                                                                                                                                                       |
| `large`               | HTTP 403, `code: machine_class_plan_required`; exact message: `Your plan does not include large machines. It comes with the $100/month plan and higher: run \`boat billing plan 100\` or open Billing in the dashboard.` `error.details.requiredPlanDollars` was 100.             |
| Shell and exit        | `$0` was `bash`. `exit 3` returned HTTP 200 with `success: false`, `exitCode: 3`, `signal: null`, `timedOut: false`.                                                                                                                                                              |
| Timeout               | `sleep 30` with `timeoutSeconds: 2` returned HTTP 200 with `success: false`, `exitCode: 143`, `signal: SIGTERM`, `timedOut: true`, and `oomKilled: false`.                                                                                                                        |
| `cwd` and `env`       | Absolute `/tmp` worked and response `cwd` was `../../tmp`. Supplied `env: { KUBIK_PROBE_ENV: ... }` was visible to the command.                                                                                                                                                   |
| Detached command      | Start returned process ID and PID. UTF-8 output `A🙂éZ` reported next offset 8 bytes; polling at byte offset 8 returned empty output and offset 8. DELETE returned `command.stopped`, `running: false`, `signaled: true`. A subsequent `pgrep` found no `sleep 60` child process. |

### File transfer, preview and lifecycle

| Probe                                       | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2 MiB signed upload/download                | Upload URL and download URL were on host `box-node-662df6bfc350050c.on.boat.dev`, both used `/file-transfer`; signed query values were redacted. Upload took 10,491 ms and download took 3,913 ms. Downloaded 2,097,152 bytes; SHA-256 matched `a095cb3ec83a81ee83e4f38668eb366aefef7e5f70160a044994cec435295f4c`.                                                                                                                                         |
| 25 MiB file and 63 MiB archive (2026-12-28) | Adapter path on a `small` sandbox from a residential uplink. 25 MiB `writeFile` took 7.5 to 22.6 s; `readFile` took 23.6 to 28.9 s on four of five reads with matching SHA-256. One read lost its connection mid-stream after 69 s, so staged downloads now retry once with a fresh signed URL. A 66,072,892 byte archive uploaded in 26.6 s and downloaded in 33.4 s with matching SHA-256. Host shape stayed `box-node-<hex>.on.boat.dev/file-transfer`. |
| `sudo` and paths outside home               | `sudo -n true` succeeded as user `user`, and `writeFile` to `/opt/kubik-probe.txt` succeeded.                                                                                                                                                                                                                                                                                                                                                              |
| Private preview                             | Host creation returned HTTP 200, `isProtected: true`, `access: private`. Token shape only: prefix `13766e`, length 64, charset `alnum-_`.                                                                                                                                                                                                                                                                                                                  |
| Public preview                              | Host creation returned HTTP 200, `isProtected: false`, `access: public`.                                                                                                                                                                                                                                                                                                                                                                                   |
| HTTPS reachability                          | Fetches of the private preview URL returned HTTP 404 `not found`; the public mapping was created but not fetched. In a follow-up sandbox, `python3 -m http.server` was reachable from inside the VM with `curl` HTTP 200, while the private boat preview HTTPS URL still returned 404. Port forwarding did not pass the live reachability probe and needs investigation before relying on previews.                                                        |
| Raw address exposure                        | Sandbox response contained an IPv6 address and an SSH endpoint in `IP:port` form. Port hosting did not hide these response fields.                                                                                                                                                                                                                                                                                                                         |
| Port deletion                               | `DELETE /sandboxes/{id}/ports/3000` returned HTTP 200, `port.unhosted`.                                                                                                                                                                                                                                                                                                                                                                                    |
| TTL extension                               | `PATCH` with `ttlSeconds: 600, extendOnly: true` returned HTTP 200 and an updated 600 second TTL.                                                                                                                                                                                                                                                                                                                                                          |
| Delete guard                                | Without `X-Ascii-Confirm-Delete`, HTTP 409 with `code: delete_confirmation_required`. With the exact target ID header, HTTP 202 and a deletion operation were returned. A subsequent `GET` returned HTTP 404 `not_found`.                                                                                                                                                                                                                                  |
| Usage settlement                            | Before delete, small usage was `seconds: 11`, `dollars: 0.00011`, `billingMultiplier: 0.5`, `sandboxType: small`, `running: true`. Immediately after delete and 15 seconds later it remained 11 seconds and `$0.00011`, with `running: false`.                                                                                                                                                                                                             |
| Resource cleanup                            | After all runs, `GET /sandboxes` returned an empty list and `GET /snapshots` returned an empty list. Port mappings were deleted. No probe resources remained. Temporary Node scripts were deleted.                                                                                                                                                                                                                                                         |

Observed error shape for the `large` gate:

```json
{
  "ok": false,
  "type": "sandbox.error",
  "status": 403,
  "code": "machine_class_plan_required",
  "message": "Your plan does not include large machines. It comes with the $100/month plan and higher: run `boat billing plan 100` or open Billing in the dashboard.",
  "error": {
    "code": "machine_class_plan_required",
    "status": 403,
    "details": {
      "requiredPlanDollars": 100
    }
  }
}
```

Observed delete guard shape (dynamic IDs omitted):

```json
{
  "ok": false,
  "type": "sandbox.error",
  "status": 409,
  "code": "delete_confirmation_required",
  "message": "Set X-Ascii-Confirm-Delete to the exact target id: [SANDBOX_ID]",
  "error": {
    "code": "delete_confirmation_required",
    "status": 409,
    "details": {
      "targetId": "[SANDBOX_ID]"
    }
  }
}
```

### Request timing samples (2026-12-28)

**Method:** a probe script kept outside the repository (run with `bun --env-file=.env.convex`), six sequential `small` sandboxes created one at a time on the trial account, each deleted in a `finally` block. The run covered 72 `api/v1` requests plus 24 signed-URL requests. The API key, the signed URLs and `ASCII_TOKEN` were never printed; the signed URL check logged only the host name.

| Request kind                                                 | Count | Median   | Slowest  |
| ------------------------------------------------------------ | ----- | -------- | -------- |
| Create to ready (POST accepted through the first ready poll) | 6     | 2,737 ms | 5,281 ms |
| DELETE `/sandboxes/{id}` (202 reply)                         | 6     | 344 ms   | 368 ms   |
| POST `.../commands` (detached start)                         | 6     | 591 ms   | 1,391 ms |
| GET `.../commands/{processId}` (poll)                        | 12    | 639 ms   | 6,018 ms |
| POST `.../files/upload-url` and `.../files/download-url`     | 12    | 307 ms   | 338 ms   |
| Signed URL PUT and GET (64 KiB payload)                      | 12    | 2,951 ms | 7,883 ms |

Context rows: the create POST alone took a median 1,123 ms (slowest 2,513 ms, 6 samples); the create-readiness poll took a median 292 ms (slowest 322 ms, 20 samples); `GET /sandboxes?limit=10&name=<name>` took a median 299 ms (slowest 310 ms, 5 samples); `GET /sandboxes?limit=10` took a median 301 ms (slowest 346 ms, 5 samples). The slowest single `api/v1` request in the whole set was a 6,018 ms command poll, and the slowest signed transfer was 7,883 ms for 64 KiB.

**Unprobed items closed:** the `name=` list filter returned exactly the probe's sandbox (`nameFilterItems=1`, `ours=true` in all five measured cycles), list items carry the create-time `labels` (`labelsMatch=true`), and `limit=10` was accepted on every list call.

**Notes:** one 64 KiB signed download in cycle 1 dropped with `ECONNRESET` mid-stream and the cycle's cleanup delete still ran, matching the earlier 25 MiB mid-stream drop and the adapter's one-retry staged-download policy. The samples justify keeping `API_TIMEOUT_MS` at 30 s (a 5x margin over the slowest observed request) and `FALLBACK_CREATE_TIMEOUT_MS` at 120 s: the slowest observed boot was 5.3 s, and the 120 s budget also absorbs provisioning queueing that a six-sample trial run cannot show.

### Redaction recommendation and updated verdict

Keep the documented key-family redaction rule `{ prefixes: ["boat", "box"], separator: "_", body: "[A-Za-z0-9_-]{16,}" }`. The observed 69-character `boat_` key matches it. Preview token query parameters must be redacted by parameter name, including `_token`; report only prefix, total length and character set. Treat every complete signed file URL as secret and log only its host and path, with query replaced by `[REDACTED]`. Do not log sandbox `ASCII_TOKEN` values.

**Updated verdict: Conditional Go for the REST sandbox, commands, signed file transfer and lifecycle adapter, with a preview blocker.** Trial credit is a `$40` gifted wallet/pack; trial limits still apply and `large` is gated. Create flags, idempotency, command shapes, TTL extension, delete confirmation, post-delete usage and cleanup worked. Do not expose boat preview URLs as a Kubik capability until the HTTP 404 is explained and a 200 reachability check succeeds. Raw IP and SSH endpoint fields are also present in the sandbox response, so the API adapter and logs should handle them deliberately.
