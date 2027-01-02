# Changelog

All notable changes to `@kubik-dev/sdk` are documented in this file.

## Unreleased

## 0.10.0 - 2027-01-02

### Added

- **Archil Provider:** On the optional `disk@^1.22.0` peer (Node 22.19+ in Standalone mode). All four Sandbox Sizes, OCI Custom Images, detached Session Commands and public-only Preview URLs (explicit `signed` access fails with `422 preview_unsupported`). Standalone reads `ARCHIL_API_KEY` + `ARCHIL_REGION` together; BYOK sends `X-Kubik-Archil-Key` + `X-Kubik-Archil-Region`.
- **Archil Convex bundling:** A Convex deployment lists `disk` in `convex.json` under `node.externalPackages`, the first Kubik Provider to need that setting.
- **Redaction:** The length-guarded Archil `key-` prefix, the `archilApiKey` and `archilRegion` fields, `X-Kubik-Archil-Key` header values and Archil's `X-Archil-Token` port tokens are scrubbed from stream and preview error text.
- **BYOK credential module:** `@kubik-dev/sdk/byok` is the one dependency-free table of BYOK fields, headers and environment variables, with `validateByokCredentials`, `normalizeByokCredentials`, `buildByokHeaders`, `extractByokHeaders`, `extractByokFromEnv` and `collectByokSecretValues`. Behavior, header names and error messages are unchanged.
- **Shared redaction module:** `@kubik-dev/sdk/redaction` exports `redactSensitiveText`, `redactDeep`, `isSensitiveKey`, `createStreamRedactor`, `redactStreamText` and `DEFAULT_STREAM_REDACTOR_MAX_HOLDBACK_BYTES`; the rules copied across Convex, Sentry, the MCP server and the CLI now live here. `@kubik-dev/sdk/providers/streamRedactor` keeps working as a re-export.
- **Fly.io Sprites Provider:** New adapter calling the Sprites REST API with plain `fetch`, so it needs no extra peer package on Node 20+, Bun or Convex. All four Sandbox Sizes, OCI Custom Images pinned by an explicit non-`latest` tag or `@sha256` digest, detached Session Commands and public Preview URLs. Standalone reads `SPRITES_TOKEN`; Remote BYOK sends `spritesToken` as `X-Kubik-Sprites-Key`.
- **Redaction:** The `fm2_` Fly token prefix (length-guarded), `FlyV1` token headers, the `spritesToken` field and `X-Kubik-Sprites-Key` header values are scrubbed from stream and preview error text.
- **Vercel Sandbox Provider:** New adapter with the optional `@vercel/sandbox` peer dependency (Node 22.19+; not under Bun). Supports `small`, `medium` and `large`, detached Session Commands and public Preview URLs. Standalone reads `VERCEL_TOKEN`, `VERCEL_TEAM_ID` and `VERCEL_PROJECT_ID` together; Remote BYOK sends them as the matching `X-Kubik-Vercel-*` headers.
- **Redaction:** Vercel credential fields, BYOK headers and the `vcp_`, `vci_`, `vca_`, `vcr_` and `vck_` token prefixes are scrubbed from stream and preview error text.
- **Modal Provider:** New adapter with the optional `modal` peer dependency (Node 22+ or Bun). All four Sandbox Sizes, OCI Custom Images, detached Session Commands, signed Preview URLs and the `gpu` metadata capability. Standalone reads `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET` and optional `MODAL_ENVIRONMENT`; Remote BYOK sends them as the matching `X-Kubik-Modal-*` headers.
- **Redaction:** Modal credential fields and `_modal_connect_token` are scrubbed from stream and preview error text.
- **Provider Session deadline:** Added `SessionSandboxHandle.hardDeadlineAt`, the epoch ms when a Provider that fixes its Sandbox lifetime at creation destroys it. Smol Machines and Modal report it, so hosted and Standalone Sessions cannot renew past that Provider deadline. The deadline is recorded with the Session at create; a reconnected handle reports none and makes no request.
- **Preview access matrix:** Added `ProviderDescriptor.preview`, a `ProviderPreviewAccess` with `auto`, `signed` and `public` that declares the access an `auto` request resolves to and whether each explicit access is served, or `null` for a Provider with no Preview URLs.
- **BYOK Runs:** `kubik.run({ byok })` and `kubik.plan({ kind: "run", byok })` use only the Providers your credentials unlock, never shared keys. Kubik never stores the credentials, so the Run executes in one waiting request: `wait: false` returns `400 bad_request`, a pinned Provider outside the set `403 forbidden`, and a reused `idempotencyKey` across BYOK modes `409 idempotency_conflict`.
- **Deduplicated Runs:** `RunDetail` gains an optional `deduplicated`.
- **Smol Machines detached Session Commands:** native jobs support incremental output and process-group cancellation, with explicit output gap reporting.
- **Smol Machines Provider:** Runs on all four Sandbox Sizes, with resumable command output and settled per-machine cost. Standalone reads `SMOL_CLOUD_TOKEN`; hosted Kubik uses the deployment's shared key or the caller's key. Smol Machines sits after boat.dev and before Docker in the default routing chain. The REST adapter needs no optional Provider package.
- **Smol Machines Sessions:** stateful Sessions with resumable execs, file and archive transfer (25 MiB for public Session transfers, 64 MiB for archives through the direct adapter, and deadlines that scale with size) and lifetime set to Kubik's maximum Session lifetime. `renewTtl` reports `providerRenewed: false` because Smol's hard TTL is fixed at creation.
- **Smol Machines Custom Image Sessions:** a Session can boot any public OCI image pinned by an explicit non-`latest` tag or an `@sha256` digest, and Smol Machines is now `imageKind: "oci"`. A missing, private or unpullable image fails as a setup error without failover; quota, capacity and 5xx errors fail over as infra.
- **Smol Machines Preview URLs:** `getPreviewUrl` publishes the port (up to 16 per machine) and returns a signed port link with its native `expiresAt`, `ttlSeconds` clamped to 60 to 3600 and capped by the time left on the Session. Less than 60 seconds left returns `session_expired`; explicit `public` access returns `preview_unsupported`. Smol Machines now satisfies `require: ["ports"]`.
- **Pending cleanup tracking:** `CloseAllResult` gains `unconfirmedCleanups` and `pendingCleanups`; `closeAll()` and `await using` share a 30-second limit for teardown and pending Archil or Daytona recovery. `closeAll()` reports already-settled `incomplete` cleanups only once, so combine its `pendingCleanups` with the `waitForPendingCleanups()` result. Remote clients report none.
- **Pending cleanup exports:** `PendingCleanupInfo` and `WaitForPendingCleanupsOptions` are exported from `@kubik-dev/sdk`, `@kubik-dev/sdk/remote` and `@kubik-dev/sdk/standalone`; `PendingCleanupMetadata` from the root entry only. `client.waitForPendingCleanups({ timeoutMs, signal })` waits longer for still-pending cleanups and returns the remaining redacted `PendingCleanupInfo` items.
- **Redaction key patterns:** `@kubik-dev/sdk/redaction` exports `SECRET_KEY_PATTERNS` and the `SecretKeyPattern` type for consumers that need the shared Provider key-prefix rules.
- **boat.dev Provider:** REST adapter with no optional dependency. Standalone Runs and Sessions with `BOAT_API_KEY`, shared hosted Runs, Races and Sessions with `BOAT_API_KEY` on Convex, and hosted BYOK with `X-Kubik-Boat-Key`. Includes native background commands, signed file transfers, TTL extension, and post-delete usage. No preview, Custom Image, or `xlarge` capability.

### Changed

- **Daytona pure REST:** The Daytona adapter calls the pinned `https://app.daytona.io/api` control plane and each sandbox's toolbox proxy with plain `fetch`. `@daytonaio/sdk` is removed from `peerDependencies`, so Standalone Daytona works with zero optional peers on Node 20+. The toolbox proxy URL must be `https:` on a Daytona domain, so the key never reaches a lookalike host.
- **Blaxel pure REST:** The Blaxel adapter calls Blaxel's REST API with plain `fetch`, so the optional `@blaxel/core` peer dependency is removed and Standalone Blaxel needs no extra package on Node 20+, Bun or Convex. The adapter contract is unchanged. Credentials travel on each request, so a shared deployment key and a caller's key never meet.
- **InstaBox Provider:** The InstaBox adapter now calls the InstaBox REST API with plain `fetch`, so `@insforge/instabox-sdk` is no longer an optional peer and Standalone InstaBox needs zero extra installs. Runs and Sessions behavior, the `INSTABOX_DESCRIPTOR` sizes and prices, `renewTtl`, `getUsageByRef`, and the signed and public Preview URLs are unchanged.
- **Sessions on every Provider:** Removed `ProviderDescriptor.supportsSessions`, `providerSupportsSessions` and the `sessions_unsupported` `PlanSkipReason`. Every Provider supports Sessions, so nothing could produce that skip.
- **Uniform redaction:** The MCP server, the CLI, HTTP errors and Provider preview errors additionally scrub shapes only Sentry scrubbed before: third-party auth headers, `Cookie` and `Set-Cookie` headers, curl `-u`/`--user` credentials and URL userinfo. Secrets are also matched in their URI-encoded, JSON-escaped and base64 spellings; structured flags and name lists stay readable.

### Fixed

- **Bounded exec stream buffers (Sprites, Smol Machines):** The Sprites and Smol Machines exec readers cap unfinished stream buffers at 16 MiB in bytes and fail as a `502` infra error, matching the Blaxel limit (`SPRITES_MAX_STREAM_LINE_BYTES`, `SMOL_MAX_STREAM_EVENT_BYTES`). A stalled event can no longer grow memory; normal-sized output still drains in full.
- **Daytona in-flight request cancellation:** The Daytona session exec and Preview URL requests now take the caller's `AbortSignal` into the REST request itself, so an abort ends an in-flight request instead of only landing between steps. An abort still reports a clean `499`, and the exec cleanup (remote process-group kill plus session delete) still runs.
- **InstaBox detached poll replies fail closed:** A lost job is reported only on the guest script's explicit `STATUS lost` or `STATUS missing`, a `404 not_found`, or an invalid command reference. Any empty, truncated or malformed reply fails closed as a `502` infra error the caller's poll retry handles, so no command is marked lost or endlessly running by a reply the guest never wrote.
- **InstaBox create cancellation and deadline:** InstaBox Run and Session creates honor `spec.signal` and `spec.createTimeoutMs`: an abort rejects with `499`, and the timeout bounds the whole create. A stopped create deletes the machine it made, and a delete answered with 409 while the create operation still runs waits it out within one 30 s bound (`kill` and `killByRef` wait the same way).
- **Blaxel BYOK region isolation:** The Blaxel adapter sends the deployment's `BL_REGION` tag only on requests made with the server's own credentials, so a create on a caller's own Blaxel credentials carries Blaxel's default region instead. `byokOnly` without caller credentials fails as a setup error before any request is sent.
- **Partial BYOK credential sets:** A partial Blaxel pair, or a Boxd credential carrying only a region, is treated as unconfigured instead of being completed from the server's environment variables, so a caller's half-set never borrows the deployment's keys.
- **Daytona file download deadline:** A whole Daytona file download carries a 600 s budget of its own, so a large or slow `readFile`, `downloadArchive` or post-exec stderr read no longer fails with the client-side 408 the 60 s toolbox request deadline produced.
- **Daytona exec stderr notice:** A command whose stderr file cannot be fetched after it ran now keeps its exit code and stdout and reports a fixed notice through stderr and `onStderr`, instead of silently treating the failure as empty stderr. Only a missing stderr file still means empty stderr.
- **Blaxel and Smol Machines transfer deadlines:** File and archive transfers now scale at 60 s plus 10 s per MiB on Blaxel and 60 s plus 7.5 s per MiB on Smol Machines, so a 25 MiB file gets about 310 s and 248 s instead of 135 s, and a 64 MiB Smol Machines archive gets 540 s instead of 252 s.
- **Prompt create and exec aborts on Boxd, Luxor, Modal and Vercel:** An aborted sandbox or session boot, readiness wait or command now rejects at once instead of running to completion, and a sandbox or session that lands after the abort is still deleted, closed, terminated or stopped. When an aborted create never settles, its late-create cleanup is bounded by the shared 60-second reconcile budget.
- **Prompt preview aborts:** An aborted Preview URL request now stops waiting mid-request on Archil, Boxd, Luxor, Modal and Sprites; InstaBox, Smol Machines and Vercel already did. A port Archil exposes after the abort is unexposed again.
- **Archil preview port closes:** A preview expose that waits for a pending unexpose on the same port now stops after 3 s with a 504 infra error instead of hanging a caller without a signal. A failed unexpose is retried a few times, and when every attempt fails the port stays recorded, so a later failed preview call on that port tries again.
- **boat.dev create aborts:** A caller abort is now read from the caller's own signal rather than from an HTTP status, so no boat.dev reply can be mistaken for a cancellation, and a create the server answers with its own 499 still deletes a sandbox that landed.
- **boat.dev late create replies:** A reply the server answers with its own 499 after the caller gave up now reports the create's outcome as unknown instead of settling with nothing found.
- **boat.dev file transfer deadlines:** Signed file transfers now assume 128 KiB/s sustained throughput instead of 256 KiB/s, so a 25 MiB upload carries a 230 s budget instead of 130 s. The 2 MiB signed upload in the research notes ran at about 195 KiB/s, which implies about 131 s for 25 MiB, just over the old 130 s budget.
- **Node 20.0-safe shared REST transport:** Smol Machines no longer composes aborts with `AbortSignal.any` (Node 20.3+), so the SDK no longer crashes on the Node 20.0 it declares, and the plain-`fetch` adapters (Smol Machines, boat.dev, Fly.io Sprites, InstaBox, and Archil usage reads) share one `restClient.ts` transport that pins each API origin, sends `redirect: "error"`, composes every deadline with the caller's `AbortSignal`, and bounds response reads.
- **Rest client origin scheme:** `createRestClient` accepts an `https:` API origin only. A plain `http:` origin is refused the same way as any other invalid origin, with no opt-out, and embedded credentials in the origin stay refused, so a Provider credential can never travel unencrypted.
- **BYOK Plans:** `kubik.plan()` previously ignored `byok` for Runs.
- **Standalone Run errors:** Provider error messages stored on a Run are scrubbed of known credentials, like Session errors.
- **Failed-create reconciliation:** Archil and Daytona generate a recovery report within 60 seconds, and a create that succeeds after the cap is still deleted in the background, observable through `waitForPendingCleanups()`. Archil matches the exact sandbox name and deletes one at a time; Daytona's lookup only deletes exact `kubik-create` label matches.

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
