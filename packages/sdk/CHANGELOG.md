# Changelog

All notable changes to `@kubik-dev/sdk` are documented in this file.

## Unreleased

- **Daytona pure REST:** The Daytona adapter no longer wraps `@daytonaio/sdk`; it talks to the pinned `https://app.daytona.io/api` control plane and each sandbox's toolbox proxy over plain `fetch` through the shared `restClient` transport (redirects refused, bounded reads, exact-value key redaction, GET-only retries). The toolbox proxy URL is validated as `https` on a Daytona domain before the key is attached, session and command ids are single path segments, and a timed-out or aborted Session command kills its remote process group. `@daytonaio/sdk` is removed from `peerDependencies`, so Standalone Daytona works with zero optional peers on Node 20+.
- **Blaxel pure REST:** The Blaxel adapter calls Blaxel's REST API with plain `fetch` (`packages/sdk/src/providers/blaxelRest.ts`), so the optional `@blaxel/core` peer dependency is removed and Standalone mode needs no extra package for Blaxel on Node 20+, Bun or Convex. The adapter contract is unchanged: Runs, Sessions, detached Session Commands, file and archive transfer, signed and public Preview URLs, `renewTtl` and `killByRef` behave as before. Credentials now travel on each request (`Authorization`, `X-Blaxel-Workspace`, `Blaxel-Version: 2026-09-22` and a `User-Agent`, which Blaxel's edge requires), so a shared deployment key and a caller's key never meet and concurrent requests no longer wait on one another behind a process-wide lock. The control plane is pinned to `https://api.blaxel.ai/v0`. A sandbox address Blaxel returns is used only when it is `https:`, carries no user info and its host is `run.blaxel.ai`, `*.bl.run` or `*.blaxel.ai`; a sandbox with any other address is refused and deleted. A command's output streams while it runs. Files over 5 MiB upload in 5 MiB parts. A create the edge cuts with a 504 is resolved by reading the sandbox record, and a create whose outcome is unknown is looked up by the Attempt's own `kubik-create` label, so only a sandbox this Attempt made is deleted.
- **InstaBox Provider:** The adapter at `@kubik-dev/sdk/providers/instabox` now calls the InstaBox REST API at `api.instabox.sh` with plain `fetch` through the shared `restClient.ts` transport, porting every wire detail from `@insforge/instabox-sdk` 0.11.0, so `@insforge/instabox-sdk` is no longer an optional peer and Standalone InstaBox needs zero extra installs. Requests keep the SDK's shape: `POST /v1/machines` with an `Idempotency-Key` plus `GET /v1/operations/{id}` polling, the hardened create payload with its 400 `unknown_field` fallback create, `POST /v1/machines/{id}/exec` with its command deadline, the binary `PUT .../files` and `GET .../files/content` routes with size and SHA-256 ack checks, `POST .../ports` publishing with tokens, the guest background-job scripts for detached Session Commands, `DELETE /v1/machines/{id}` with its confirm header (idempotent on 404), the per-machine usage endpoint, and the activity-lease renewal. The origin stays pinned with `redirect: "error"`, response bodies stay bounded, and the `X-API-Key` value is scrubbed from every error. Runs and Sessions behavior, the `INSTABOX_DESCRIPTOR` sizes and prices, `renewTtl`, `getUsageByRef`, and the signed and public Preview URLs are unchanged.
- **Provider Session deadline:** Added `SessionSandboxHandle.hardDeadlineAt`, the epoch ms when a Provider that fixes its Sandbox lifetime at creation destroys it. Smol Machines and Modal report it, so hosted and Standalone Sessions cannot renew past that Provider deadline. The deadline is recorded with the Session at create; a reconnected handle reports none and makes no request.
- **Preview access matrix:** Added `ProviderDescriptor.preview` (a `ProviderPreviewAccess` with `auto`, `signed` and `public`), which declares the access an `auto` request resolves to and whether each explicit access is served, or `null` for a Provider with no Preview URLs. `validateProviderAdapterContract` rejects a matrix that disagrees with the `ports` capability or names an `auto` access the Provider does not serve.
- **Sessions on every Provider:** Removed `ProviderDescriptor.supportsSessions`, `providerSupportsSessions` and the `sessions_unsupported` `PlanSkipReason`. Every Provider supports Sessions, so nothing could produce that skip.
- **BYOK Runs:** `kubik.run({ byok })` and `kubik.plan({ kind: "run", byok })` use only the Providers your credentials unlock, in Remote and Standalone mode, and never fall back to shared keys. Kubik never stores the credentials, so the Run executes in one waiting request: `wait: false` throws `400 bad_request`, a pinned Provider outside the set throws `403 forbidden`, and an `idempotencyKey` reused with a different BYOK mode throws `409 idempotency_conflict`. `kubik.plan()` previously ignored `byok` for Runs. `RunDetail` gains an optional `deduplicated`.
- **Standalone Run errors:** Provider error messages stored on a Run are scrubbed of known credentials, like Session errors.
- **Smol Machines detached Session Commands:** native jobs support incremental output and process-group cancellation, with explicit output gap reporting.
- **Smol Machines Provider:** Runs on all four Sandbox Sizes, with resumable command output and settled per-machine cost. Standalone reads `SMOL_CLOUD_TOKEN`; hosted Kubik uses the deployment's shared key or the caller's key. Smol Machines sits after boat.dev and before Docker in the default routing chain. The REST adapter needs no optional Provider package.
- **Smol Machines Sessions:** stateful Sessions with resumable execs, file and archive transfer (25 MiB for public Session transfers, 64 MiB for archives through the direct adapter, and deadlines that scale with size) and lifetime set to Kubik's maximum Session lifetime. `renewTtl` reports `providerRenewed: false` because Smol's hard TTL is fixed at creation.
- **Smol Machines Custom Image Sessions:** a Session can boot any public OCI image pinned by an explicit non-`latest` tag or an `@sha256` digest, and Smol Machines is now `imageKind: "oci"`. A missing, private or unpullable image (400, 404, or a 422 registry or schema refusal) fails as a setup error without failover. Quota, concurrency, capacity and 5xx errors fail over as infra. A create that the caller aborts, or that outlives `createTimeoutMs`, deletes its machine by exact name.
- **Smol Machines Preview URLs:** `getPreviewUrl` publishes the port (up to 16 per machine, existing ports kept) and returns a signed port link with its native `expiresAt`, with `ttlSeconds` clamped to 60 to 3600 and capped by the time left on the Session. Less than 60 seconds left returns `session_expired`. Explicit `public` access returns `preview_unsupported`. Smol Machines now satisfies `require: ["ports"]`.
- **Failed-create reconciliation:** Archil and Daytona generate a recovery report within 60 seconds. Archil matches the exact sandbox name and deletes matching sandboxes one at a time. An Archil or Daytona create that succeeds after the cap is still deleted in the background, and the detached late-create delete stays observable by `waitForPendingCleanups()`. Daytona's lookup only deletes exact `kubik-create` label matches. Incomplete reports go to stderr after redaction; when a caller is actively waiting on a detached follow-up, the 60-second incomplete warning is held until the follow-up settles or the last waiter leaves (suppressed if the late delete confirms cleanup, or logged immediately when `NODE_DEBUG=kubik` is set).
- **Pending cleanup tracking (`CloseAllResult.unconfirmedCleanups`, `CloseAllResult.pendingCleanups`, `waitForPendingCleanups`):** Standalone clients track Archil and Daytona recovery. `closeAll()` and `await using` share a 30-second limit for Run and Session teardown and pending recovery. The result lists unfinished teardown in `errors`, counts pending or incomplete recovery in `unconfirmedCleanups`, and lists redacted `PendingCleanupInfo` descriptors (`provider`, optional `target`, and required `status`) in `pendingCleanups`. Call `client.waitForPendingCleanups({ timeoutMs, signal })` to wait longer for still-pending cleanups (including detached late-create deletes) and receive any remaining redacted `PendingCleanupInfo` items (`closeAll()` drains already-settled `"incomplete"` entries once, so combine them with the wait result). Remote clients return `unconfirmedCleanups: 0`, `pendingCleanups: []`, and resolve `waitForPendingCleanups()` immediately with `[]`. `PendingCleanupInfo` and `WaitForPendingCleanupsOptions` are exported from `@kubik-dev/sdk`, `@kubik-dev/sdk/remote`, and `@kubik-dev/sdk/standalone`; `PendingCleanupMetadata` is exported from the root `@kubik-dev/sdk` entry only.
- **Redaction key patterns:** `@kubik-dev/sdk/redaction` exports `SECRET_KEY_PATTERNS` and the `SecretKeyPattern` type for consumers that need the shared Provider key-prefix rules.
- **boat.dev Provider:** REST adapter at `@kubik-dev/sdk/providers/boat` with no optional dependency. Supports standalone Runs and Sessions with `BOAT_API_KEY`, shared hosted Runs, Races and Sessions with `BOAT_API_KEY` on Convex, and hosted BYOK with `X-Kubik-Boat-Key`. Includes native background commands, signed file transfers, TTL extension, and post-delete usage. No preview, Custom Image, or `xlarge` capability.

### Added

- **Archil Provider:** New adapter at `@kubik-dev/sdk/providers/archil` on the optional `disk@^1.22.0` peer dependency (Node 22.19+ in Standalone mode). `disk` is a generic npm name owned by Archil that publishes its SDK, so pin the version. It supports all four Sandbox Sizes with a 1:1 vCPU and memory mapping, OCI Custom Images through `base_image`, detached Session Commands, native `renewTtl` and public Preview URLs exposed on the running sandbox (`expiresAt: null`; `signed` access fails with `422 preview_unsupported`). Sandboxes are created with `on_timeout: "delete"`, `idle_ttl_seconds: 0` and no `mounts`, and are deleted on every teardown path. `getUsageByRef` reads Archil's per-sandbox usage endpoint and returns its exact compute cost (`exact: true`). Standalone mode reads `ARCHIL_API_KEY` and `ARCHIL_REGION` together. Remote BYOK adds `archilApiKey` and `archilRegion` (both required together, because a key is bound to its region), sent as `X-Kubik-Archil-Key` and `X-Kubik-Archil-Region`. Archil sits after Fly.io Sprites and before Docker in the default routing chain. A Convex deployment lists `disk` in `convex.json` under `node.externalPackages`, the first Kubik Provider to need that setting.
- **Redaction:** The length-guarded Archil `key-` prefix, the `archilApiKey` and `archilRegion` fields, `X-Kubik-Archil-Key` header values and Archil's `X-Archil-Token` port tokens are scrubbed from stream and preview error text.
- **BYOK credential module:** `@kubik-dev/sdk/byok` is the one dependency-free table of BYOK fields, headers and environment variables, with `validateByokCredentials`, `normalizeByokCredentials`, `buildByokHeaders`, `extractByokHeaders`, `extractByokFromEnv` and `collectByokSecretValues`. The SDK client, Convex, the MCP server and Worker, the CLI, OpenAPI generation and the Console derive from it. Behavior, header names and error messages are unchanged.
- **Shared redaction module:** `@kubik-dev/sdk/redaction` exports `redactSensitiveText`, `redactDeep`, `isSensitiveKey`, `createStreamRedactor`, `redactStreamText` and `DEFAULT_STREAM_REDACTOR_MAX_HOLDBACK_BYTES`. The redaction rules that were previously copied into the Convex HTTP actions, both Sentry reporters, the MCP server, the CLI and Provider preview errors now live in this one dependency-free module, so every surface scrubs the same shapes: Provider key prefixes, `Bearer` and `FlyV1` schemes, Kubik credential headers, third-party auth and cookie headers, JSON credential fields, query parameters, signed preview hosts, curl basic-auth flags and URL userinfo. `@kubik-dev/sdk/providers/streamRedactor` keeps working as a re-export.
- **Fly.io Sprites Provider:** New adapter at `@kubik-dev/sdk/providers/sprites` that calls the Sprites 2 REST API (`Sprites-Api-Version: 2026-12-01`) with plain `fetch`, so it needs no extra peer dependency package on Node 20+, Bun or Convex and adds nothing to `externalPackages`. It supports all four Sandbox Sizes, OCI Custom Images pinned to an explicit tag or digest, detached Session Commands and public Preview URLs registered as services on the running Sprite (`expiresAt: null`). Sprites are created with an ephemeral disk and deleted on every teardown path, `renewTtl` takes a native keep-awake lease, and `getUsageByRef` prices the settled usage report at list rates (`exact: false`). Standalone mode reads `SPRITES_TOKEN`. Remote BYOK adds `spritesToken`, sent as `X-Kubik-Sprites-Key`. Fly.io Sprites sits after Vercel Sandbox and before Docker in the default routing chain.
- **Redaction:** The `fm2_` Fly token prefix (length-guarded), `FlyV1` token headers, the `spritesToken` field and `X-Kubik-Sprites-Key` header values are scrubbed from stream and preview error text.
- **Vercel Sandbox Provider:** New adapter at `@kubik-dev/sdk/providers/vercel` with the optional `@vercel/sandbox` peer dependency (Node 22.19+; it does not load under Bun). It supports `small`, `medium` and `large`, detached Session Commands and public Preview URLs registered on the running session. Sandboxes are created without persistence and stopped, not deleted, so usage stays readable. Standalone mode reads `VERCEL_TOKEN`, `VERCEL_TEAM_ID` and `VERCEL_PROJECT_ID` together. Remote BYOK adds `vercelToken`, `vercelTeamId` and `vercelProjectId`, sent as `X-Kubik-Vercel-Token`, `X-Kubik-Vercel-Team-Id` and `X-Kubik-Vercel-Project-Id`. Vercel Sandbox sits after Modal and before Docker in the default routing chain.
- **Redaction:** Vercel credential fields, BYOK headers and the `vcp_`, `vci_`, `vca_`, `vcr_` and `vck_` token prefixes are scrubbed from stream and preview error text.
- **Modal Provider:** New adapter at `@kubik-dev/sdk/providers/modal` with the optional `modal` peer dependency (Node 22+ or Bun). It supports all four Sandbox Sizes, OCI Custom Images, detached Session Commands, signed Preview URLs and the `gpu` metadata capability. Standalone mode reads `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET` and optional `MODAL_ENVIRONMENT`. Remote BYOK adds `modalTokenId`, `modalTokenSecret` and `modalEnvironment`, sent as `X-Kubik-Modal-Token-Id`, `X-Kubik-Modal-Token-Secret` and `X-Kubik-Modal-Environment`. Modal sits before Docker in the default routing chain.
- **Redaction:** Modal credential fields and `_modal_connect_token` are scrubbed from stream and preview error text.

### Fixed

- **Blaxel BYOK region isolation:** The Blaxel adapter sends the deployment's `BL_REGION` tag only when it runs on the server's own environment credentials. A create made with a caller's own Blaxel credentials (or `byokOnly`) carries Blaxel's default region instead, so a deployment setting never rides along on a request its credentials do not belong to.
- **Rest client origin scheme:** `createRestClient` accepts an `https:` API origin only. A plain `http:` origin is refused the same way as any other invalid origin, with no opt-out, and embedded credentials in the origin stay refused, so a Provider credential can never travel unencrypted.

### Changed

- **Uniform redaction:** Because every surface now shares one rule set, the MCP server, the CLI, HTTP error messages and Provider preview errors additionally scrub shapes that only Sentry scrubbed before: third-party auth headers (`x-api-key`, `Private-Token`, `Proxy-Authorization`, ...), `Cookie` and `Set-Cookie` headers, curl `-u`/`--user` credentials and URL userinfo. `Bearer` tokens are scrubbed regardless of length, and caller-supplied secrets are also matched in their URI-encoded, JSON-escaped and base64 spellings. Sentry events additionally redact the `vercelTeamId`, `vercelProjectId`, `modalEnvironment`, `x-kubik-vercel-team-id` and `x-kubik-vercel-project-id` properties. Structured API output is unchanged: `redactDeep` still leaves flags and name lists such as `isByok` and `secretNames` readable.

## 0.9.0 - 2026-12-27

### Added

- **Local Docker Provider (`kind: "local"`):** The Standalone SDK now supports `createKubikClient({ docker: true })` or `KUBIK_DOCKER_ENABLED=1`. The zero-dependency Docker Engine adapter runs containers sharing the host kernel without VM isolation. `ProviderKind` now includes `"local"`. Docker supports all four Sandbox Sizes at `$0`, OCI Custom Images, and detached Session Commands. See ADR-0013.

### Fixed

- **GNU/BSD tar root directory extraction (`archive.ts`):** `extractTarGz` now permits benign root `"."` and `"./"` directory entries (`typeFlag === "5"`) emitted by `tar -C dir .` while continuing to reject absolute paths, path traversal, and non-root directory bypasses.

## 0.8.0 - 2026-12-26

### Added

- **Session env & secrets:** `SessionCreateOptions`, `SessionExecOptions` and `SessionStartCommandOptions` accept optional `env` and `secrets` records in Remote and Standalone mode. `SessionInfo` and `SessionCommandInfo` expose `envNames` and `secretNames` (sorted arrays); secret values are never persisted. Validation (name regex, reserved names, NUL-free values, no env/secrets overlap, 64 variables / 65,536 UTF-8 bytes cap) is shared via `parseSessionEnvPayload`, with `MAX_SESSION_ENV_VARS`, `MAX_SESSION_ENV_BYTES`, `hashSessionEnvPayload`, `wrapCommandWithEnv`, `writeSessionEnvToSandbox`, `recoverSessionSecrets` and related guest-file helpers exported from `@kubik-dev/sdk/providers/sessionEnv`. Reusing an `idempotencyKey` with a different `env`/`secrets` payload throws `409 idempotency_conflict`. See ADR-0012 for the zero-persistence names-record model.

### Fixed

- **Fail-closed remote file & archive size probes:** Daytona, Blaxel, and Boxd `readFile` now run `buildRemoteRegularFileSizeProbeCommand` + `assertRemoteRegularFileProbeWithinLimit`, rejecting non-regular files (FIFOs, devices, sockets, symlinks to `/dev/zero`) with `400` and failing closed (`502`) on probe errors, non-zero exits, or malformed stdout before buffering downloads. `assertRemoteByteCountWithinLimit` likewise fails closed (`502`) on empty or malformed `wc -c` stdout during `downloadArchive` across Daytona, Blaxel, Boxd, and Luxor.
- **Guest-side bounded detached log slicing (Daytona & Blaxel):** `startDetached` redirects stdout and stderr to `/tmp/.kubik-logs/<token>` and `pollDetached` queries process status first and slices at most `maxBytes` via `dd` (with a POSIX/BusyBox `tail -c`/`head -c` fallback for Alpine custom images), failing closed (`502`) on probe errors without deleting unread logs while preserving legacy in-flight ref fallback.

## 0.7.0 - 2026-12-26

### Added

- **Cross-chunk stream redaction:** `createStreamRedactor`, `redactStreamText`, and `stripAnsiSequences`, exported from `@kubik-dev/sdk` and `@kubik-dev/sdk/providers/streamRedactor`, scrub secrets split across consecutive stdout/stderr chunks and ANSI/OSC-obfuscated output via a stateful escape stripper, a bounded holdback, and a fail-closed `[REDACTED]` fallback. Wired into the Convex executor and session runner, Standalone runs and sessions, and the CLI `run`/`session` commands, and proven by deterministic 2,000-case seeded fuzz suites.
- **Adapter contract validation:** `validateProviderAdapterContract(adapter, sampleSessionHandle?)` checks a Provider adapter's descriptor against its `PROVIDER_CATALOG` entry and verifies every declared adapter-method capability against real methods, bidirectionally for `ports` (`getPreviewUrl` present if and only if declared). `ADAPTER_METHOD_CAPABILITIES` (`ports`, `background`, `custom-image`) and `PROVIDER_METADATA_CAPABILITIES` (`pause`, `gpu`, `fault-injection`) partition `CAPABILITIES` with no overlap and no omission, pinned by `packages/sdk/src/providers/contract.test.ts`, which validates all 5 real adapters and mechanically asserts zero Convex imports inside `packages/sdk/src/providers/`.

### Fixed

- **Daytona process-group teardown:** `execViaSession` timeouts and aborts, and `killDetached`, now read the remote process-group PID file and send bounded `TERM`/`KILL` signals to the whole group before `deleteSession`, so timed-out commands no longer keep running on the sandbox.
- **Orphan sandbox recovery:** `discardTaggedSandboxes` retries up to 3 attempts with bounded backoff on transient create failures, so Daytona's list-index lag does not leave orphaned sandboxes behind.

## 0.6.0 - 2026-12-24

### Added

- **Session Preview URLs:** `session.getPreviewUrl(port, options?)` works in Remote and Standalone modes and returns `PreviewUrl` with signed or public access and native expiry when available. Unsupported ports or access modes return `422 preview_unsupported`. Luxor now offers `ports` for Sessions.
- **Required capabilities:** Added `require?: Capability[]` to `RunOptions`, `RaceOptions` and `SessionCreateOptions`. Only Providers that offer every listed capability (`ports`, `pause`, `background`, `gpu`, `fault-injection`, `custom-image`) are routed to; if none qualify the SDK throws `KubikError` `422 capabilities_unsupported` with `details: { require, providers: [{ id, capabilities }] }`, and an unknown capability throws `400 bad_request`. Standalone mode enforces the same rules.
- **`kubik.plan()`:** Added `plan(options)` in Remote (`POST /v1/plan`) and Standalone modes. It returns a typed `Plan` (`ok`, `reason`, `placement`, `fallbacks`, `estimatedCostUsd`, `quickFallbackMs`, and a per-Provider `walk`) for a `run`, `race` or `session` without creating anything. BYOK credentials are sent only for `kind: "session"`.
- **Exports:** `Plan`, `PlanOptions`, `PlanKind`, `PlanReason`, `PlanSkipReason`, `PlanWalkEntry`, `CAPABILITIES`, `VALID_CAPABILITIES`, `parseRequiredCapabilities` and `CapabilitiesUnsupportedDetails`.
- **Exports:** `sameRequire`, `normalizeRequire` and `narrowPoolBySizeAndImage` routing helpers, and the `byok_required` value of `PlanReason` and `PlanSkipReason`.
- **`ProviderInfo.capabilities`:** Now typed `Capability[]` and includes the derived `custom-image` for `oci` Providers in Remote and Standalone mode.
- **`RunInfo`, `RaceInfo` and `SessionInfo`:** Added optional `require`, the normalized capability list the request was created with.

### Changed

- Reusing an `idempotencyKey` with a different `require` set now throws `409 idempotency_conflict` on Runs, Races and Sessions in Remote and Standalone mode.
- `plan()` in Standalone mode validates its input with the same `400 bad_request` rules as `POST /v1/plan` (kind, provider, 2 to 4 distinct race `providers`, policy, size, `image`, `require`, positive `ttlSeconds`), honors `byok` for `kind: "session"`, and plans a Session at 3600 seconds by default with a 60 second minimum. A pinned Provider and Race lanes stay eligible during Cooldown.
- A request whose size, image and `require` filters match no Provider together now fails with `422 capabilities_unsupported` instead of `422 no_provider` or `503 no_eligible_provider`, matching `plan()`.

## 0.5.0 - 2026-12-23

### Added

- **Custom Images:** Added `image?: string` to `SessionCreateOptions` and `SessionInfo`. `kubik.sessions.create({ image })` boots a Session from a pinned public OCI reference (an explicit non-`latest` tag or an `@sha256` digest) on the `oci` Providers (Daytona and Boxd). Blaxel, InstaBox and Luxor are `provider-template` and are skipped. Remote mode sends `image` in the `POST /v1/sessions` body and raises the client HTTP timeout floor to `330000`ms for these Sessions; Standalone mode applies the same validation (`400 bad_request`), `422 image_unsupported`, `409 idempotency_conflict`, size and image filter combination, shared 5 minute create deadline, and required-tools check (a missing tool fails as `422 provider_setup_error` without failover).
- **Exports:** `ImageUnsupportedDetails` from `@kubik-dev/sdk`, `@kubik-dev/sdk/remote`, and `@kubik-dev/sdk/standalone`, plus `IMAGE_SESSION_CREATE_DEADLINE_MS`, `REQUIRED_SESSION_TOOLS`, `parseCustomImageRef`, and `isValidCustomImageRef` from `@kubik-dev/sdk`.

### Changed

- Image Session create timeouts now read `Session boot exceeded create deadline (300000ms)` instead of naming `quickFallbackMs`.

## 0.4.0 - 2026-12-22

### Added

- **Sandbox Sizes:** Exported `SandboxSize`, `SANDBOX_SIZES`, `SANDBOX_SIZE_MINIMUMS`, `SandboxResources`, `ImageKind`, `ProviderSizeTable`, `SizeTableEntry`, `ProviderSupportedSizes`, and `SizeUnsupportedDetails` across `@kubik-dev/sdk`, `@kubik-dev/sdk/remote`, and `@kubik-dev/sdk/standalone`. Added `size?: SandboxSize` to `RunOptions`, `RaceOptions`, `SessionCreateOptions`, and `RoutePreviewOptions`; added `size` and `resources` to `RunInfo`, `AttemptInfo`, `SessionInfo`, and `RoutePreview` (plus `size` on `RaceInfo` and `imageKind` + `sizeTable` on `ProviderInfo`); and wired size filtering, per-size pricing, `size_unsupported` (`422` with per-Provider details), and `idempotency_conflict` (`409`) in Standalone mode.
- **Luxor Provider:** Added `luxor` as a fifth real Provider with `ProviderId`, catalog entry, `LUXOR_API_KEY`, `luxorApiKey` credentials and `X-Kubik-Luxor-Key` BYOK header, a `./providers/luxor` export with `@luxorai/sandbox` as an optional peer dependency, and one-shot Runs/Races plus 1h+ Sessions support.

## 0.3.0 - 2026-12-18

### Changed

- **Package rename:** Renamed package from `kubik-sdk` to `@kubik-dev/sdk` (imports and subpaths now `@kubik-dev/sdk`, `@kubik-dev/sdk/remote`, `@kubik-dev/sdk/standalone`, `@kubik-dev/sdk/routing`, and `@kubik-dev/sdk/providers/*`).

### Added

- **Direct detached command operations on `SessionHandle`:** Added `getCommand(commandId, opts)`, `waitCommand(commandId, opts)`, and `killCommand(commandId, opts)` to `SessionHandle` in both Remote (`@kubik-dev/sdk/remote`) and Standalone (`@kubik-dev/sdk/standalone`) clients so callers can inspect, stream/wait on, or kill detached `Session Command`s by ID after `kubik.sessions.attach(...)` without holding process-local `SessionCommandHandle` state.

## 0.2.0 - 2026-12-17

### Added

- **Resilient HTTP transport retries:** Remote `GET` requests, `PUT` binary transfers, explicitly idempotent control endpoints (`POST /v1/route-preview`, `/kill`, `/close`, `/renew`), and `POST` calls with `idempotencyKey` now automatically retry transient `408`, `429`, `500`, `502`, `503`, and `504` responses (plus network drops) with exponential jitter or `Retry-After` delays. Non-idempotent `POST` requests without `idempotencyKey` and `session.exec()` are never retried automatically.
- **Retry telemetry and configuration:** Added `maxRetries` (default `2`), `retryBaseDelayMs` (default `250`), `retryMaxDelayMs` (default `5000`), and `onRetry` (`KubikRetryEvent`) to `RemoteKubikClientOptions`.
- **`Retry-After` header parsing:** `parseErrorResponse` now parses numeric-second and HTTP-date `Retry-After` headers into `KubikError.retryAfterMs` when omitted from JSON error details.
- **Transient poll recovery:** `pollUntilTerminal` (used by awaited `kubik.run()` and detached `cmd.wait()`) now tolerates up to `DEFAULT_MAX_CONSECUTIVE_POLL_FAILURES` (`10`) consecutive transient poll errors or poll request timeouts within `waitTimeoutMs` while deduplicating `afterSeq` logs.
- **Caller `AbortSignal` support:** Added `signal?: AbortSignal` across run, race, route preview, session, file transfer (`SessionFileTransferOptions`), and session command operations, normalizing caller cancellations to `KubikError(499, "aborted", ..., false)` with `createAbortError()` and `isAbortError()` helpers.
- **Client-level teardown:** Added `kubik.closeAll()` (returning `CloseAllResult`) and `await using kubik = createKubikClient(...)` (`[Symbol.asyncDispose]`) to both Remote and Standalone clients for deterministic cleanup of owned active sessions and in-flight runs.
- **Clean-room consumer verification:** Added `scripts/verify-sdk-package.ts` (`bun run sdk:verify`) covering `.tgz` installation with zero optional peer dependencies and TypeScript `--skipLibCheck false` compilation under both `NodeNext` and `Bundler`.

### Fixed

- **Declaration relative import specifiers:** Switched internal relative module specifiers from `.ts` to `.js` (and removed `rewriteRelativeImportExtensions`) so generated `.d.ts` files resolve cleanly for external TypeScript `NodeNext` consumers.

## 0.1.0 - 2026-12-17

### Added

- Initial release of `kubik-sdk` with unified `createKubikClient(...)`, Remote Convex mode (`kubik-sdk/remote`), in-process Standalone mode (`kubik-sdk/standalone`), and shared routing engine (`kubik-sdk/routing`) across Daytona, Blaxel, InstaBox, and Boxd.
- Ephemeral Runs, side-by-side Races, and 1h+ stateful Sessions (`exec`, detached `startCommand` + incremental `cmd.wait()`, file/archive transfers, TTL renewal, and `await using` disposal).
