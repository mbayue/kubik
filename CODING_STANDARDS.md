# Kubik Coding Standards

Judgement-call engineering conventions not already enforced by TypeScript, ESLint, or automated Vitest guardrails.

## Vocabulary & Design Authority

- **Domain terms:** Follow [`GLOSSARY.md`](GLOSSARY.md) across UI copy, API responses, docs, and new identifiers. Use `Provider`, `Run`, `Attempt`, `Race`, `Routing Policy`, `Route Preview`, `Cooldown`, `Sandbox Lease`, `Session`, and `Session Command` instead of banned synonyms.
- **Visual, copy, & accessibility rules:** Follow [`DESIGN.md`](DESIGN.md) (sentence case for headings/buttons, `>= 13px` interactive text above the fold, `>= 44px` mobile tap targets, no `em` dashes, `transition-all`, or `asChild`, and no nested bordered cards inside `.core-panel`).

## Architecture & Module Boundaries

- **Bundle splitting:** Keep heavy route data (such as [`src/lib/docsContent.ts`](src/lib/docsContent.ts)) imported only by lazy-loaded workspace components. Lightweight path parsers (`src/lib/docsRoutes.ts`) and shared route tables (`src/lib/navigation.ts`) belong in tiny pure modules.
- **Shared stateful hooks:** Extract repeated UI state machines (such as clipboard feedback timers via `useCopyFeedback`) instead of duplicating timers across views.
- **Single-purpose Convex runtimes:** Files with `"use node"` (for example `convex/sessionRunner.ts` and Node provider adapters) must never be imported by default V8 files (`convex/http.ts`, `convex/providers.ts`). Keep cross-runtime helpers such as [`convex/relayStorage.ts`](convex/relayStorage.ts) pure.

## Convex & Sandbox Provider Discipline

- **File storage MIME types:** Route all session relay uploads/downloads through `storeRelayBlob` in [`convex/relayStorage.ts`](convex/relayStorage.ts) so Convex Node storage fetches always receive an explicit `Content-Type`.
- **Failure boundaries:** Fail over only on `infra` errors during boot (`setup` auth/spec mistakes fail immediately; `command` exits never re-run on another Provider). Isolate `byokOnly: true` and fault-injected attempts from shared server env vars and from both failure and success cooldown/metric writes.
- **Portable sandbox paths:** Multi-provider scripts, quickstarts, and tests must write under `/tmp/...` rather than assuming `/workspace`, because Providers such as InstaBox run machines as non-root `uid=1000(user)`.
- **Security hygiene:** Never read or log `.env.local`, `.env.convex`, BYOK secrets, or `ownerSecret`. Keep all Sentry `beforeSend` / `scrubPayload` redaction helpers in sync when adding new key prefixes or BYOK fields.
- **SDK cancellation & teardown:** Keep timeouts and `AbortSignal` listeners bound through full response body reads, untrack client resources only after confirmed teardown (`2xx`/`404`/`409`), and reject promptly on caller abort while detaching late provider cleanups.
