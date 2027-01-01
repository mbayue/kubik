# Kubik Coding Standards

Judgement-call engineering conventions and review rules that complement TypeScript, ESLint, and automated Vitest guardrails.

## Vocabulary & Design Authority

- **Domain terms:** Follow [`GLOSSARY.md`](GLOSSARY.md) across UI copy, API responses, docs, and new identifiers. Use `Provider`, `Run`, `Attempt`, `Race`, `Routing Policy`, `Route Preview`, `Plan`, `Cooldown`, `Sandbox Lease`, `Session`, `Session Command`, and `Preview URL` instead of banned synonyms.
- **Visual, copy, & accessibility rules:** Follow [`DESIGN.md`](DESIGN.md) (sentence case for headings/buttons, `>= 13px` interactive text above the fold, `>= 44px` mobile tap targets, and no panel nested in a `.core-panel`).
- **Live regions & confirmations:** Keep high-volume terminal streams out of live announcements (`role="log"` requires `aria-live="off"`), keep ticking countdowns out of `role="status"` text (pair a static `sr-only` message with an `aria-hidden` visual timer), and restore keyboard focus when a confirmation closes, falling back to an enabled control when the trigger is disabled or removed.

## Architecture & Module Boundaries

- **Bundle splitting:** Keep heavy route data (such as [`src/lib/docsContent.ts`](src/lib/docsContent.ts)) imported only by lazy-loaded workspace components. Lightweight path parsers (`src/lib/docsRoutes.ts`) and shared route tables (`src/lib/navigation.ts`) belong in tiny pure modules.
- **Shared stateful hooks:** Extract repeated UI state machines (such as clipboard feedback timers via `useCopyFeedback` and timed confirmations with focus return via `useConfirmWindow`) instead of duplicating timers or focus effects across views.
- **Single-purpose Convex runtimes:** Files with `"use node"` (for example `convex/sessionRunner.ts` and Node provider adapters) must never be imported by default V8 files (`convex/http.ts`, `convex/providers.ts`). Keep cross-runtime helpers such as [`convex/relayStorage.ts`](convex/relayStorage.ts) pure.

## Canvas Rendering

- **Backing store:** Keep the canvas backing store at least the CSS layout size (`dpr >= 1`); cap DPR only above 1.
- **Idle work:** Stop the frame loop when a canvas is off screen, the tab is hidden, or nothing is changing, and wake it from the event that changes something.
- **Cleanup:** Cancel pending animation frames, disconnect observers and delete GPU programs on unmount.

## Convex & Sandbox Provider Discipline

- **Failure boundaries:** Fail over only on `infra` errors during boot (`setup` auth/spec mistakes fail immediately; `command` exits never re-run on another Provider). Isolate `byokOnly: true` and fault-injected attempts from shared server env vars and from both failure and success cooldown/metric writes.
- **Portable sandbox paths:** Multi-provider scripts, quickstarts, and tests must write under `/tmp/...` rather than assuming `/workspace`, because Providers such as InstaBox run machines as non-root `uid=1000(user)`.
- **Security hygiene & response bounds:** Never read or log `.env.local`, `.env.convex`, BYOK secrets, or `ownerSecret`. Keep all redaction helpers (Sentry `beforeSend` / `scrubPayload`, MCP tools and resources, HTTP responses, encoded/base64 payloads, and sensitive object keys) in sync when adding key prefixes or BYOK fields, and enforce `CHARACTER_LIMIT` caps across every output format (`json`, `markdown`, and resources).
- **Sharded global rate limits:** Consume the minute bucket before the daily bucket, because `@convex-dev/rate-limiter` sharded `credit()` samples only two random shards and discards overflow; checking `globalRealRunsPerMinute` first ensures minute-capped bursts never debit or leak 24-hour daily tokens, while refunding the minute bucket on a daily-exhausted rejection affects only a 60-second window while the day is already closed (see `convex/guardrails.ts`, pinned by `convex/occHardening.test.ts`).
- **Clock-free budget queries:** Queries (Route Preview, budget reads) never call `Date.now()`. Take the day from a `dayKey` argument or the latest ledger row, and let mutations latch the cap (see `readBudgetTrippedInQuery` in `convex/guardrails.ts`).
- **Cascade-delete transaction caps:** Cascade roots (Runs, Races, Sessions) are capped per transaction at `MAX_CASCADE_BATCH_SIZE = 3`, and daily prune follow-ups at `MAX_FOLLOW_UP_BATCHES`, so each transaction stays under Convex read, scan, and write limits (see `convex/retention.ts`, pinned by `convex/retention.test.ts`).
- **Measured outside-service timeouts:** A timeout or retry deadline for a third-party call (Provider, Nebius) cites a dated sample of at least 6 calls in `docs/research/` that includes the slowest observed call (for Nebius, `bun run probe:nebius`). A deadline shorter than that slowest call needs a retry or fallback path.
- **Provider-calling actions & external URLs:** Every public Convex action or HTTP route that calls a third-party Provider API must enforce a `@convex-dev/rate-limiter` bucket before connecting, validate Provider-returned preview URLs strictly as `https:` before returning or attaching tokens (`assertHttpsPreviewUrl`), and mask host-embedded preview subdomain tokens in probe scripts and ADRs (regex scrubbing alone does not cover subdomain tokens).
- **SDK cancellation & teardown:** Keep timeouts and `AbortSignal` listeners bound through full response body reads, wire `opts?.signal` through every `SessionHandle` network method and every other request an operation makes, including follow-up reads, keep internal adapter plumbing (such as `sessionExpiresAt`) out of public SDK option types, untrack client resources only after confirmed teardown (`2xx`/`404`/`409`), and reject promptly on caller abort while detaching late provider cleanups.
- **Tracked adapter background work:** Register any background work an adapter or client starts (such as detached deletes or late-create handling) with the SDK's pending-cleanup or lifecycle tracking so a short-lived process can wait for or report it, and never leave it fire-and-forget.
- **Stream redaction & remote process-group teardown:** Scrub streamed command output with `createStreamRedactor` and call `flush()` on every completion and error path so a held-back tail cannot leak a secret split across chunks, and kill the remote process group (PID file plus bounded `TERM`/`KILL`) before deleting a sandbox on timeout or detach-kill so no command outlives its budget.
- **Guest env/secrets & trust boundaries:** Size guest read caps from worst-case encoder expansion (`4x` POSIX single-quote / `6x` JSON control-char -> `7x` cap), verify `exitCode === 0` on every guest permission command (`mkdir`/`chmod`) and re-apply `0700`/`0600` after `writeFile`, build user-keyed records with `Object.defineProperty` plus strict plain-object checks rejecting `__proto__`/`constructor`/`prototype`, derive persisted metadata (`envNames`/`secretNames`) inside internal actions from one validated payload, scrub HTTP errors (`mapConvexErrorToResponse`) and nested `error.details` with caller secrets, and clean up temporary guest secret files before rethrowing on every launch/adoption/lost path.
- **Guest probes & detached log slicing:** Check `exitCode === 0` and fail closed on empty or malformed stdout for every guest shell probe (remote file size, archive size, detached log slices), query process status before slicing detached logs so an exit guarantees complete log files, and pair GNU-only flags (`dd iflag=skip_bytes`) with POSIX/BusyBox fallbacks (`tail -c`/`head -c`) on OCI custom-image Providers.

## Error handling

- **Fail-closed catches:** A `catch` that turns a failure into an empty or default value names the explicit, documented set of errors it accepts, whether that set is one error or several, and surfaces everything else.

## Tests & Runnable Docs

- **Concrete test assertions:** Assert rejected error classes (such as `ResourceNotFoundError`) with `expect(...).rejects.toThrow(...)` rather than broad `try/catch` blocks, inspect HTTP status codes and wire headers (such as `Idempotency-Key`) directly on captured requests and responses, trigger `AbortSignal` mid-flight when testing server-side cancellation, and treat split or moved test blocks with the same assertion rigor as new tests.
- **Faithful stateful mocks:** Keep `makeMockKubikClient` aligned with real handle lifecycles (`refresh`, `renewTtl`, shared command sequence numbers, terminal states, and `cancelRequestedAt`), and make a fake transport reject when its signal aborts.
- **Copy-pasteable docs:** Include required `byok` / `X-Kubik-*` credentials in `sessions:demo` examples, optional Provider SDK installs in standalone quickstarts, and accurate consequences in ADRs.
- **Observed-effect live checks:** A live check passes only when it observed the effect it claims (for example a sandbox created and its delete confirmed); a run that could not observe it ends inconclusive with its own exit code, never as a pass.
- **Remote vs Standalone contract parity:** Remote (`POST /v1/*` on Convex) and Standalone SDK paths must match on input validation (`400 bad_request`), status codes (Runs and Races `202`, Sessions `201`, deduplicated replays keep the first create's status family), error `code` and `details`, idempotency conflict fields (`idempotency_conflict` when `size`, `image`, or `require` differs), and `estimatedCostUsd` (Sessions default to 3600s, 60s minimum). A change to one path lands in the other, with a test on each side.
