# First-Class Stateful Sessions with Adaptive Detached Polling, Storage Relay, and Scoped Keys

Extend ADR-0002 and ADR-0003 by modeling 1h+ stateful sandboxes as a first-class **Session** entity (peer to ephemeral **Run**), driving >10-minute **Session Commands** via short adaptive scheduled `"use node"` poll ticks, relaying file and archive transfers (`<= 25 MiB`) ephemerally through Convex File Storage, and gating deployment-backed real-provider Sessions behind operator-minted `sessions`-scoped API keys while public self-serve keys receive `["runs", "sessions:demo"]` supporting stateless per-request BYOK header Sessions (and Mission Control offers a guarded 120s demo session workflow).

## Considered Options

- **Overload `runs` (`mode: "stateful"`) and `attempts`:** Fewer tables, but conflates failover `Attempt` semantics with multi-command stateful reuse and risks contaminating ephemeral `Race` cold-start telemetry.
- **Client-driven polling only or long-lived Node actions:** Long-lived actions fail at Convex's 10-minute Node action ceiling; client-only polling leaves Mission Control stale and delays terminal status detection whenever an SDK caller disconnects.
- **Inline base64 JSON file payloads in Node actions:** Exceeds Convex's 5 MiB Node action argument limit on real workspace tarballs and E2E trace artifacts.
- **Require WorkOS AuthKit login before shipping Sessions:** Delays Phase 2 delivery and adds signup friction to the public Build Break demo, whereas scoped `apiKeys` (`sessions` vs `sessions:demo` + stateless BYOK headers) plus real-session rate/concurrency/budget guardrails protect shared deployment credits immediately while keeping 1h+ Sessions testable within 30 seconds.

## Consequences

- ADR-0002's fresh-sandbox-per-Attempt guarantee remains strictly intact for ephemeral `Run`s and `Race`s, while `Sandbox Lease` tracks both `Attempt`-owned and `Session`-owned sandboxes with `expectedExpiresAt`-guarded reaping for safe `renewTtl`.
- Session failover is restricted strictly to boot and provisioning (with `quickFallbackMs >= 1500ms` and `raceCreateWithDeadline` `AbortSignal` cleanup for late provider creates) so stateful filesystems are never silently replaced mid-session and failed-over boots do not orphan instances.
- Session TTL renewal (`renewTtl`) strictly enforces the 24h `HARD_SESSION_MAX_TTL_SECONDS` (`createdAt + 86_400s`) ceiling and rejects exhausted renewals with `conflict`.
- Close-during-boot races are guarded via `cancelRequestedAt` (blocking late booting or boot-failure transitions) alongside residual `"active"` lease sweeps in `internalFinalizeSession`.
- Every Node action finishes in seconds (well under Convex's 10-minute limit), Mission Control streams detached 1h+ Session Commands live via Convex `useQuery`, and up to 4 concurrent active Session Commands per Session support dev-server plus E2E test workflows.
- File and archive relays stream request bodies through a `<= 25 MiB` cancel-early cap (`readBoundedRequestBlob`), verify remote byte counts before downloading (`assertRemoteByteCountWithinLimit`), and track transient Convex File Storage blobs in `stagedRelayBlobs` with both `finally` cleanup and a 10-minute `convex/crons.ts` sweeper (`internalSweepExpiredRelayBlobs`).
- Session close settles cost once via `getUsageByRef`; when the Provider's metering lags (Luxor reports nothing billed for about a minute after close), `resettleSessionCost` re-reads usage with shared env credentials after 90 s, then after another 180 s and 360 s (about 90 s, 270 s and 630 s after close) and patches the Session's exact cost through the idempotent `internalApplyDelayedCostSettlement`. BYOK Sessions are never re-settled because their keys are never persisted or scheduled. The daily `sessionBudgetLedger` keeps the close-time estimate, since the ledger only adds and a correction could land on a different UTC day.
