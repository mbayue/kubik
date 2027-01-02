# @kubik-dev/sdk

Unified sandbox router, parallel provider race runner, and 1h+ stateful session SDK across [Daytona](https://daytona.io/), [Blaxel](https://blaxel.ai/), [InstaBox](https://instabox.sh/), [Boxd](https://boxd.sh/), [Luxor](https://luxor.ai/), [Modal](https://modal.com/), [Vercel Sandbox](https://vercel.com/docs/sandbox), [Fly.io Sprites](https://fly.io/sprites), [Archil](https://archil.com/), [boat.dev](https://boat.dev/), [Smol Machines](https://smolmachines.com/), and opt-in local Docker.

Use `createKubikClient(...)` in either mode with the exact same interface:

- **Standalone mode (no Convex required):** Omit `baseUrl` and `apiKey` to route, race, and manage stateful sessions directly in-process using your provider credentials or environment variables (`sessions.attach()` resolves sessions created within the same process).
- **Remote mode (Convex control plane):** Pass `baseUrl` and `apiKey` for a zero-dependency HTTPS client backed by Kubik's Convex control plane (shared Mission Control UI, durable TTL reapers, budgets, and cross-process `sessions.attach()`).

## Installation

```bash
npm install @kubik-dev/sdk
# or
bun add @kubik-dev/sdk
```

In **Remote mode**, no extra packages are needed, and browser or edge workers can import from `@kubik-dev/sdk/remote` to exclude standalone adapter code from their bundle. In **Standalone mode** (import from `@kubik-dev/sdk` or `@kubik-dev/sdk/standalone`), install the official SDK(s) for the cloud providers you enable:

```bash
npm install @boxd-sh/sdk @luxorai/sandbox modal @vercel/sandbox disk
```

`@luxorai/sandbox` and the optional peer `modal@^0.12.1` require Node 22+ or Bun. The optional peer `@vercel/sandbox@^5.4.1` requires Node 22.19+ and does not load under Bun. The optional peer `disk@^1.22.0` is Archil's SDK and requires Node 22.19+: `disk` is a generic npm name that Archil owns, so pin the version. Daytona, Blaxel, InstaBox, Fly.io Sprites, boat.dev, and Smol Machines need no extra package at all: their adapters call the REST API with plain `fetch` (Daytona through its pinned `app.daytona.io` control plane and per-sandbox toolbox proxy), so they run on Node 20+, Bun and in Convex with nothing added to `externalPackages`.

### Package Entrypoints

- **Stable public entrypoints:** `@kubik-dev/sdk`, `@kubik-dev/sdk/remote`, `@kubik-dev/sdk/standalone`, `@kubik-dev/sdk/routing`, `@kubik-dev/sdk/byok`, and `@kubik-dev/sdk/redaction`.
- **Provider-adapter subpaths:** `@kubik-dev/sdk/providers/*` are exported for runtime adapter integrations (such as Kubik's own Convex server wrappers) and may evolve alongside upstream provider SDK changes.

## Quick Start: Standalone Mode (No Convex)

Set provider keys in the environment (`DAYTONA_API_KEY`, `BL_API_KEY` + `BL_WORKSPACE`, `INSTABOX_API_KEY`, `BOXD_API_KEY`, `LUXOR_API_KEY`, `MODAL_TOKEN_ID` + `MODAL_TOKEN_SECRET` with optional `MODAL_ENVIRONMENT`, `VERCEL_TOKEN` + `VERCEL_TEAM_ID` + `VERCEL_PROJECT_ID`, `SPRITES_TOKEN`, `ARCHIL_API_KEY` + `ARCHIL_REGION`, `BOAT_API_KEY`, `SMOL_CLOUD_TOKEN`) or pass them via `credentials`:

```ts
import { createKubikClient } from "@kubik-dev/sdk";

await using kubik = createKubikClient({
  policy: { strategy: "fastest" }, // "fastest" | "cheapest" | "failover_chain"
  credentials: {
    daytonaApiKey: process.env.DAYTONA_API_KEY,
    instaboxApiKey: process.env.INSTABOX_API_KEY,
    luxorApiKey: process.env.LUXOR_API_KEY,
  },
});

const preview = await kubik.routePreview({ size: "large" });
console.log("Selected:", preview.providerId, preview.reason);

const run = await kubik.run({
  command: "python3 -c 'print(sum(range(1000)))'",
  runtime: "python",
  size: "large",
  onStdout: (chunk) => process.stdout.write(chunk),
});
console.log(run.run.status, run.run.costUsd);
```

### Modal

Modal needs both `modalTokenId` and `modalTokenSecret` (or both environment variables). Kubik treats half a pair as unconfigured, so a caller's token is never completed with yours. Sandboxes live in a Modal App named `kubik-sandboxes`.

- **Lifetime:** The timeout is fixed when the sandbox is created, at most 24 hours. `renewTtl` returns `providerRenewed: false` and Kubik's Session TTL still applies.
- **Preview URLs:** `auto` and `signed` return a connect-token link with `expiresAt: null`. It stays valid until the sandbox ends. Public access fails with `422 preview_unsupported`.
- **Sizes:** `vcpu` is Modal's physical core limit, so the guest can report more logical CPUs.

### Vercel Sandbox

Vercel Sandbox needs `vercelToken`, `vercelTeamId` and `vercelProjectId` together (or `VERCEL_TOKEN`, `VERCEL_TEAM_ID` and `VERCEL_PROJECT_ID`). Kubik treats any partial set as unconfigured, so the SDK never completes a caller's token from your environment or a CLI login. Sandboxes are created in `iad1` without persistence, so Vercel keeps no filesystem snapshot, and Kubik stops rather than deletes them so their usage stays readable.

- **Lifetime:** A Session starts with its requested TTL and `renewTtl` extends the running session's deadline. Hobby teams cannot run a session longer than 45 minutes, so a longer Session fails over to the next Provider.
- **Preview URLs:** `auto` and `public` register the port on the running session and return a public `https://<subdomain>.vercel.run` link with `expiresAt: null`. Signed access fails with `422 preview_unsupported`.
- **Sizes:** `small`, `medium` and `large` (1, 2 and 4 vCPUs, each with 2 GB of RAM per vCPU). `xlarge` needs a Pro team and is not listed.
- **Images:** Only Vercel Container Registry references can boot, so Custom Image Sessions with public OCI references are skipped.

### Fly.io Sprites

Fly.io Sprites needs one token, `spritesToken` (or `SPRITES_TOKEN`). The adapter speaks the Sprites 2 REST API (`Sprites-Api-Version: 2026-12-01`) with plain `fetch` pinned to `api.sprites.dev`, so there is no Provider SDK to install and no runtime floor above the SDK's own Node 20+. Every Sprite is created with an ephemeral disk and deleted on teardown, because a Sprite that still exists bills stored data.

- **Lifetime:** A Session sets the Sprite's idle timeout to its max TTL, and `renewTtl` takes a keep-awake lease of up to one hour (returning `providerRenewed: true` up to 3600s, or `false` with a note above one hour).
- **Preview URLs:** `auto` and `public` register the port as a service on the running Sprite and return a public `https://<service>--<sprite>--default--<org>.sprites.app` link with `expiresAt: null` (up to 31 preview ports). Signed access fails with `422 preview_unsupported`.
- **Sizes:** All four Sandbox Sizes at 2 GB of RAM per vCPU: `small` 1/2 at `$0.08225/hr`, `medium` 2/4 at `$0.1645/hr`, `large` 4/8 at `$0.329/hr` and `xlarge` 8/16 at `$0.658/hr`, the full-use worst case under `active-cpu` billing.
- **Images:** Any public OCI reference with an explicit tag (not `latest`) or an `@sha256` digest boots through `config.image_url`.
- **Usage:** `getUsageByRef` prices the settled per-Sprite usage report at list rates, so it returns `exact: false` and `null` until the report is final (about five minutes after close).

### Archil

Archil needs `archilApiKey` and `archilRegion` together (or `ARCHIL_API_KEY` and `ARCHIL_REGION`). A key is bound to the region it was created in, so Kubik treats half a pair as unconfigured and never completes it from your environment: the adapter passes both to every Archil client explicitly. Sandboxes are Firecracker microVMs created with `on_timeout: "delete"` and `idle_ttl_seconds: 0`, so Archil itself removes a forgotten sandbox and its root disk when the TTL ends and a detached command is never paused for idling. Kubik never mounts an extra disk, because a mounted disk outlives its sandbox.

- **Package:** The adapter uses Archil's SDK, published as the optional peer `disk@^1.22.0` (Node 22.19+). `disk` is a generic npm name that Archil owns, so pin the version. Commands need the SDK's WebSocket process protocol, so there is no REST-only path.
- **Lifetime:** A Session starts with its requested TTL, and `renewTtl` moves the sandbox's deadline natively (Archil caps it at 36 hours after the sandbox's session started). When the plan's TTL cap refuses the renewal, `renewTtl` returns `providerRenewed: false` with a note.
- **Preview URLs:** `auto` and `public` expose the port on the running sandbox and return a public `https://<port>-<sandbox>.archil.app` link with `expiresAt: null`. Signed access fails with `422 preview_unsupported`.
- **Sizes:** All four Sandbox Sizes map 1:1 to Archil's vCPU and memory counts: `small` 1/2 at `$0.095/hr`, `medium` 2/4 at `$0.19/hr`, `large` 4/8 at `$0.38/hr` and `xlarge` 8/16 at `$0.76/hr`, the full-session price under `allocated` billing (`$0.055/vCPU-hr` plus `$0.020/GiB-hr`). The root disk's storage is billed on top and is not attributed to the sandbox.
- **Images:** Any public OCI reference with a `linux/amd64` manifest boots through `base_image`. A reference that cannot boot fails the create and does not fail over.
- **Usage:** `getUsageByRef` reads Archil's per-sandbox usage endpoint and returns its exact compute cost (`exact: true`). A Session that never crossed a UTC minute boundary accrued nothing, so it returns `null` and Kubik keeps its estimate.
- **Convex:** Archil is the first Provider that a Convex deployment lists in `convex.json` under `node.externalPackages` (`["disk"]`).

### boat.dev

boat.dev uses its REST API with no optional package. Standalone credentials are `boatApiKey` or `BOAT_API_KEY`. Hosted deployments can set `BOAT_API_KEY` on Convex, and callers can use `X-Kubik-Boat-Key` for BYOK. Kubik `small` and `medium` use a 2 vCPU / 4 GB machine at $0.018/hr. `large` and an omitted size use a 4 vCPU / 8 GB machine at $0.036/hr. Sessions support detached commands, file transfers, archives, and native TTL extension. Custom Images, Preview URLs, and `xlarge` are unavailable. Sandboxes are created without account environment inheritance or snapshots and deleted at teardown.

### Smol Machines

Pin a Run to `smolmachines` or add it to your Routing Policy chain. Standalone clients use `smolmachinesApiKey` or `SMOL_CLOUD_TOKEN`. Hosted Kubik can run it on the deployment's shared key. To use your own, enter it in the key drawer for the Console, or send the `X-Kubik-Smolmachines-Key` header (or `byok.smolmachinesApiKey`) for Runs and Sessions. The Provider supports all four Sandbox Sizes, defaults to `small`, and reports settled cost after deleting the machine. The adapter uses the REST API with no optional package. Sessions support commands, detached Session Commands, files and archives, up to Kubik's maximum Session lifetime. Smol fixes a machine's hard TTL at creation, and on hosted Kubik that fixed TTL equals `SESSION_MAX_TTL_SECONDS` (default 4h; Standalone mode 24h), so renewal reports `providerRenewed: false` and Kubik enforces the deadline. A renewal that would cross the machine's fixed ceiling returns `409 conflict` (`Session has reached the Provider lifetime limit`). Custom Image Sessions boot any public OCI image pinned by tag or digest. Preview URLs are signed, expiring port links; explicit `public` access returns `preview_unsupported`.

The adapter pins `docker.io/library/node:22-bookworm-slim` to the OCI manifest digest. To resolve the pin, request an anonymous Docker Hub pull token for `repository:library/node:pull`, then send a HEAD request to `registry-1.docker.io/v2/library/node/manifests/22-bookworm-slim` accepting OCI indexes and Docker manifest lists. Use the returned `Docker-Content-Digest` header.

### Local Docker

Use a running Docker Engine for trusted workloads. Each sandbox is a container sharing the Engine host kernel, without VM isolation. Docker has no extra npm dependency and needs no cloud keys.

```ts
import { createKubikClient } from "@kubik-dev/sdk";

await using kubik = createKubikClient({ docker: true });
const run = await kubik.run({ provider: "docker", command: "echo hello" });
console.log(run.run.status, run.run.costUsd);

await using session = await kubik.sessions.create({
  provider: "docker",
  image: "debian:bookworm-slim",
  size: "small",
});
await session.files.write("/tmp/message", "hello");
console.log((await session.exec("cat /tmp/message")).stdout);
```

You can also opt in with `KUBIK_DOCKER_ENABLED=1` or `true`. `DOCKER_HOST` overrides the platform socket or named pipe and `KUBIK_DOCKER_IMAGE` sets the default image. Neither enables Docker on its own. For per-client settings pass a `docker` object with options such as `host`, `socketPath`, `defaultImage` or `networkMode`. An explicit Session `image` takes priority.

Docker reports `kind: "local"` and `$0` at every size. The default chain ends with Docker, and `cheapest` prefers it when eligible. Pin `provider: "docker"` to prevent failover to a paid cloud Provider. Docker supports detached commands and has no `ports` capability or Preview URLs. Hosted Kubik omits Docker. Remote clients cannot configure a daemon through BYOK.

## Quick Start: Remote Mode (Convex)

```ts
import { createKubikClient } from "@kubik-dev/sdk";

await using kubik = createKubikClient({
  baseUrl:
    process.env.KUBIK_BASE_URL ??
    process.env.KUBIK_HTTP_URL ??
    "https://api.kubik.my.id",
  apiKey: process.env.KUBIK_API_KEY!,
  maxRetries: 2, // default 2 transient retries for GET/PUT/idempotent requests
  retryBaseDelayMs: 250,
  retryMaxDelayMs: 5_000,
  onRetry: (event) => {
    console.warn(
      "Retrying Kubik request",
      event.method,
      event.path,
      event.attempt,
    );
  },
});
```

Outside loopback hosts (`localhost`, `127.0.0.1`, `::1`), remote mode requires `https://` and sends `redirect: "error"` on every request so Bearer and `X-Kubik-*` BYOK headers never leak across redirects.

## Sandbox Sizes

Every Run, Race and Session can ask for a minimum Sandbox Size: `small` (1 vCPU / 2 GB), `medium` (2 / 4), `large` (4 / 8) or `xlarge` (8 / 16). Pass `size` to `kubik.run()`, `kubik.race()`, `kubik.sessions.create()` or `kubik.routePreview()`, typed as `SandboxSize`. Omit it for each Provider's default size.

A size is a minimum. Kubik routes only to Providers that can meet it, prices candidates at the size they give, and returns the requested `size` plus the `resources` actually given on Run, Attempt, Session and Route Preview responses. If no Provider fits, the call rejects with `KubikError` code `size_unsupported` (status `422`, `details: { size, providers: [{ id, sizes }] }`). Reusing an idempotency key with a different size rejects with `idempotency_conflict` (status `409`). `ProviderInfo` exposes each Provider's `sizeTable` and `imageKind`.

## Required capabilities & Plan

Pass `require` to `kubik.run()`, `kubik.race()` or `kubik.sessions.create()` to route only to Providers that offer every listed capability (`ports`, `pause`, `background`, `gpu`, `fault-injection`, `custom-image`). If none qualify, the SDK throws `KubikError` with code `capabilities_unsupported` (422) and `details: { require, providers }`.

`kubik.plan()` checks a request without creating anything and returns a typed `Plan` instead of throwing:

```ts
const plan = await kubik.plan({ kind: "run", require: ["gpu"], size: "large" });
if (plan.ok) {
  console.log(plan.placement?.providerId, plan.estimatedCostUsd);
} else {
  console.log(plan.reason, plan.message);
}
for (const entry of plan.walk)
  console.log(entry.providerId, entry.verdict, entry.reason);
```

`kind` is `run` (default), `race` (with `providers`) or `session` (with `image` and `ttlSeconds`). Runs and Sessions also take an optional `byok`. `reason` matches the error code a create would return.

## Custom Images

`kubik.sessions.create({ image })` boots a Session from a Custom Image: a public OCI reference pinned to an explicit tag other than `latest`, or to an `@sha256` digest (at most 512 characters). The image is fixed for the Session's whole life and comes back as `SessionInfo.image`.

```ts
await using session = await kubik.sessions.create({
  image: "node:22.11.0-bookworm",
  size: "medium",
});
```

- **Providers:** Only Providers with `imageKind: "oci"` (Daytona, Boxd, Modal, Fly.io Sprites, Archil, Smol Machines and opt-in Docker) can boot one. Blaxel, InstaBox, Luxor and Vercel Sandbox use Provider-managed templates (`imageKind: "provider-template"`) and are skipped. Size and image filters combine.
- **Access:** On Hosted Kubik the key needs the `sessions` scope, or you pass BYOK credentials. Demo Sessions can't use images.
- **Required tools:** The image must include `bash`, `setsid`, `tar`, `base64`, `stat` and `dd`. Right after boot Kubik checks for them. A missing tool fails the create with `422 provider_setup_error` and does not fail over, because another Provider would boot the same image.
- **Compatible base images:** Debian and Ubuntu images such as `node:22.11.0-bookworm`, `python:3.12-slim` or `oven/bun:1.2.21-debian` work out of the box. Minimal images such as Alpine, distroless or scratch lack `bash`, and BusyBox `setsid` and `dd` differ from the GNU flags, so they fail the tool check. To use Alpine, install the tools in your `Dockerfile`:

  ```dockerfile
  FROM alpine:3.21
  RUN apk add --no-cache bash coreutils util-linux tar
  ```

  Then push the built image to a public registry under an explicit tag (not `latest`) or an `@sha256` digest.

- **Create deadline:** Candidate Providers share one 5 minute create deadline (`IMAGE_SESSION_CREATE_DEADLINE_MS`) with no quick fallback; only `infra` failures fail over. A timeout reads `Session boot exceeded create deadline (300000ms)`. In Remote mode the client raises its create timeout to `330000` ms when `image` is set (`90000` ms otherwise).
- **Errors:** A malformed or unpinned reference rejects with `bad_request` (`400`). If no configured Provider takes images, or the pinned Provider does not, the call rejects with `KubikError` code `image_unsupported` (status `422`, `details: { image, providers }`, where `providers` lists the `oci` Providers; typed as `ImageUnsupportedDetails`). Reusing an idempotency key with a different image rejects with `idempotency_conflict` (`409`).
- **Standalone parity:** Standalone mode applies the same rules, including the validation, `image_unsupported`, idempotency check, deadline and required tools check. `parseCustomImageRef`, `isValidCustomImageRef` and `REQUIRED_SESSION_TOOLS` are exported for pre-checking.

## Stateful Sessions, Files & Parallel Races

> Write session files and working directories under `/tmp/...` (for example `/tmp/app`), because providers such as InstaBox run sandboxes as non-root `uid=1000(user)`.

> A Luxor workspace that has never purchased credits can only reach common developer services, so commands that download from other hosts fail there.

Remote Runs, Sessions and Plans accept per-request BYOK headers (`X-Kubik-Daytona-Key`, `X-Kubik-Blaxel-Key` + `X-Kubik-Blaxel-Workspace`, `X-Kubik-Instabox-Key`, `X-Kubik-Boxd-Key` with optional `X-Kubik-Boxd-Region`, `X-Kubik-Luxor-Key`, `X-Kubik-Modal-Token-Id` + `X-Kubik-Modal-Token-Secret` with optional `X-Kubik-Modal-Environment`, `X-Kubik-Vercel-Token` + `X-Kubik-Vercel-Team-Id` + `X-Kubik-Vercel-Project-Id`, `X-Kubik-Sprites-Key`, or `X-Kubik-Archil-Key` + `X-Kubik-Archil-Region` (both required together), `X-Kubik-Boat-Key`, or `X-Kubik-Smolmachines-Key`) or the `byok` option. BYOK covers Runs, Sessions and their Plans; Races use the deployment's shared keys and limits. A BYOK Run uses only the Providers your keys unlock and needs `wait: true`, because Kubik never stores BYOK credentials ([Security & self-hosting](https://kubik.my.id/docs/security)).

```ts
const run = await kubik.run({
  command: "uname -a",
  provider: "smolmachines",
  byok: { smolmachinesApiKey: process.env.MY_SMOL_KEY },
});
```

A BYOK Run holds one request open for boot plus the command, so `onStdout` and `onStderr` receive the output when it ends. If the request drops, retry with the same `idempotencyKey` to get the original Run without executing it again.

```ts
// Auto-closes remote sandboxes on block exit via Symbol.asyncDispose
// Pass byok: { ... } when using a self-serve sessions:demo API key
await using session = await kubik.sessions.create({
  policy: "cheapest",
  ttlSeconds: 3600,
});

await session.files.write(
  "/tmp/input.json",
  JSON.stringify({ hello: "kubik" }),
);
const fg = await session.exec("cat /tmp/input.json");
console.log(fg.stdout);

const cmd = await session.startCommand(
  "python3 -u -c 'import time; print(1); time.sleep(2); print(2)'",
);
const done = await cmd.wait({
  onStdout: (chunk) => process.stdout.write(chunk),
});
console.log(done.command.status, done.command.exitCode);

// Side-by-side race across 2 to 4 providers
const race = await kubik.race({
  command: "uname -a",
  providers: ["daytona", "instabox"],
});
const summary = await kubik.getRace(race.raceId);
console.log(
  "Fastest:",
  summary.fastestProviderId,
  "Cheapest:",
  summary.cheapestProviderId,
);
```

## Session env & secrets

`kubik.sessions.create()`, `session.exec()` and `session.startCommand()` accept optional `env` and `secrets` records mapping variable names to string values, in both Remote and Standalone mode. Secret values are never persisted: `SessionInfo` and `SessionCommandInfo` expose only `envNames` and `secretNames` (sorted arrays), and the server keeps an internal `envHash` (SHA-256 of the canonical payload, stripped from every response) solely for idempotency replay comparison. Values live in memory for one call and inside the guest sandbox under `/tmp/.kubik` (`0700` directory, `0600` files), and reconnecting clients recover them from the guest (`recoverSecrets`, default `true`) to keep redacting streamed output.

```ts
await using session = await kubik.sessions.create({
  ttlSeconds: 3600,
  env: { NODE_ENV: "production" },
  secrets: { API_TOKEN: process.env.MY_API_TOKEN! },
});

// Per-command overrides on exec and startCommand
const result = await session.exec("echo $NODE_ENV", {
  env: { EXTRA: "1" },
  secrets: { DB_PASSWORD: process.env.DB_PASSWORD! },
});

// Names only come back; values never do
console.log(session.info.envNames, session.info.secretNames);
```

- **Validation:** Names must match `/^[A-Za-z_][A-Za-z0-9_]*$/`. Reserved shell and loader names (`LD_PRELOAD`, `LD_LIBRARY_PATH`, `BASH_ENV`, `ENV`, `IFS`, `SHELLOPTS`, `PROMPT_COMMAND` and others, plus any `DYLD_*` or `KUBIK_*` prefix) are rejected. Values must be NUL-free strings, `env` and `secrets` keys must not overlap, and the combined payload is capped at 64 variables and 65,536 UTF-8 bytes (64 KiB). Violations throw `KubikError` `400 bad_request` naming only the offending variable, never a value. `parseSessionEnvPayload`, `MAX_SESSION_ENV_VARS` and `MAX_SESSION_ENV_BYTES` are exported for pre-checking.
- **Command wrapping:** Every command sources `/tmp/.kubik/env.sh` when readable, then applies per-command exports in the same shell, so `$MY_TOKEN` references work naturally and positional parameters, `cwd` and exit codes are preserved.
- **Idempotency:** Reusing an `idempotencyKey` with a different `env` or `secrets` payload throws `409 idempotency_conflict`.
- **Guest lifecycle:** Session files are ephemeral with the sandbox; Session close or kill destroys them, so secrets never outlive their Session. If user code deletes `/tmp/.kubik`, recovery degrades gracefully to an empty list.

## Session Preview URLs

Once a server is listening inside a ready Session, request its HTTPS Preview URL in Remote or Standalone mode.

```ts
const preview = await session.getPreviewUrl(3000, {
  access: "signed",
  ttlSeconds: 300,
});
// Open preview.url in a browser. Treat signed URLs as credentials.
```

The result is `{ url, port, access, expiresAt }`. Expiry is epoch milliseconds or `null` for Session-lifetime links. For links with native expiry, TTL defaults to 900 seconds, is clamped to 60 to 3600 seconds, and is capped at the remaining Session lifetime. HTTP `200` preview responses send `Cache-Control: no-store`.

Auto prefers signed links on Daytona, Blaxel, InstaBox, Modal and Smol Machines and uses public links on Luxor, Boxd, Vercel Sandbox, Fly.io Sprites and Archil. Explicit signed access fails with `422 preview_unsupported` when unsupported, and explicit public access fails with `422 preview_unsupported` on Modal and Smol Machines. Smol Machines returns signed, expiring port links for up to 16 ports per machine (less than 60 seconds remaining on the Session returns `409 session_expired`). Explicit public access on Daytona makes the whole sandbox public. Each InstaBox signed request rotates the port token with `rotateToken: true`, invalidating previous signed links for that port. The 303 redirect requires clients to retain the cookie. Fly.io Sprites registers the port as a public service on the running Sprite and returns a public `*.sprites.app` link with `expiresAt: null`. Archil exposes the port on the running sandbox and returns a public `*.archil.app` link with `expiresAt: null`. Boxd proxy DNS can take about 18 seconds to resolve.

## Retries, Cancellation & Client Teardown

- **Automatic transient HTTP retries (Remote mode):** Safe `GET` requests, `PUT` file/archive transfers, explicitly idempotent endpoints (`routePreview`, `kill`, `close`, `renewTtl`), and `POST` calls with `idempotencyKey` automatically retry `408`/`429`/`5xx` and network errors with jittered exponential delay (default `maxRetries: 2`, `retryBaseDelayMs: 250`, `retryMaxDelayMs: 5000`), honoring `Retry-After` headers. Non-idempotent `POST /v1/runs`, `POST /v1/races`, `POST /v1/sessions` without `idempotencyKey`, and `session.exec()` never retry automatically.
- **Polling resilience:** Awaited `kubik.run()` and detached `cmd.wait()` tolerate up to `10` consecutive transient poll errors or poll request timeouts within `waitTimeoutMs` while keeping `afterSeq` output deduplicated.
- **Caller `AbortSignal`:** Pass `signal` to any run, race, route preview, session, file transfer, or command wait call to cancel cleanly with `KubikError` (`status: 499`, `code: "aborted"`, checkable via `isAbortError(err)`). Aborting an awaited standalone `kubik.run()` also tears down its in-process sandbox; aborting `cmd.wait({ signal })` stops waiting without killing the detached background command.
- **Clean client shutdown:** Call `await kubik.closeAll()` (returns `CloseAllResult`) or bind the client with `await using kubik = createKubikClient(...)` to close owned active Sessions and kill in-flight Runs in parallel. Standalone shutdown waits up to 30 seconds for teardown and failed-create recovery. `CloseAllResult.unconfirmedCleanups` counts pending or incomplete recoveries, `CloseAllResult.pendingCleanups` lists redacted `{ provider, target, status }` descriptors for them, and `errors` includes unfinished teardown. Short-lived hosts can call `await kubik.waitForPendingCleanups({ timeoutMs, signal })` after `closeAll()` to wait longer for still-pending cleanups (including detached late-create deletes past the 60-second reconcile cap) and get any remaining unconfirmed descriptors. Because `closeAll()` drains already-settled `"incomplete"` entries once, a following `waitForPendingCleanups()` will not return them again; keep those earlier `"incomplete"` entries alongside the wait result:

```ts
const closed = await kubik.closeAll();
const alreadyIncomplete = closed.pendingCleanups.filter(
  (c) => c.status === "incomplete",
);
const stillPending = closed.pendingCleanups.filter(
  (c) => c.status === "pending",
);
const remaining =
  stillPending.length > 0
    ? await kubik.waitForPendingCleanups({ timeoutMs: 120_000 })
    : [];
const leftovers = [...alreadyIncomplete, ...remaining];
```

Remote clients report `unconfirmedCleanups: 0`, `pendingCleanups: []`, and resolve `waitForPendingCleanups()` immediately with `[]`.

## Routing Policies & Failover

- **`fastest`:** Ranks configured, non-cooldown providers that fit the requested Sandbox Size by lowest rolling `bootMs + execMs`.
- **`cheapest`:** Picks the lowest hourly rate at the requested Sandbox Size, breaking ties within a 10% price band by speed.
- **`failover_chain`:** Boots candidates in your `chain` order with a `quickFallbackMs` stall deadline (default `2000ms`), tearing down late boots cleanly. Candidates that cannot meet the requested size are skipped.
- **Error boundaries:** Only `infra` errors during boot trigger failover and count toward the 60s Cooldown (after 2 consecutive infra failures). A Provider that rejects the requested size at create time counts as `infra`, so failover moves to the next fitting Provider. `setup` errors and non-zero `command` exits fail immediately without re-running on another provider.

## Typed Error Handling

```ts
import { isAbortError, KubikError } from "@kubik-dev/sdk";

try {
  await kubik.run({ command: "echo ok" });
} catch (error) {
  if (isAbortError(error)) {
    console.log("Cancelled by caller");
  } else if (error instanceof KubikError) {
    console.error(
      error.status,
      error.code,
      error.retryable,
      error.retryAfterMs,
      error.message,
    );
  }
}
```

## License

Apache-2.0
