# Adding a Provider

Template: copy the adapter whose transport is closest, either plain `fetch` through the shared `restClient` (`daytonaRest.ts`, `blaxelRest.ts`, `instabox.ts`, `sprites.ts`, `boat.ts`, `smolmachines.ts`) or a vendor SDK (`boxd.ts`, `luxor.ts`, `modal.ts`, `vercel.ts`, `archil.ts`). Prefer per-client credentials with no global SDK state, an exact cost API for `getUsageByRef` (Boxd, InstaBox, Luxor), and a VM-by-id lifecycle with an extendable deadline (Boxd, Luxor). Every adapter has the same shape: a pure adapter in `packages/sdk/src/providers/<id>.ts` with an injectable client factory, plus a thin Convex wrapper `convex/providers/<id>.ts` that statically imports the adapter; for a vendor-SDK Provider that import is what Convex esbuild bundles, while a REST adapter has no vendor SDK to bundle. For detached Session Commands and guest archives, reuse the helpers exported from `packages/sdk/src/providers/guestExec.ts`.

Any change to a Provider's network code runs its live smoke before review. `bun run smoke:network <provider>` covers `daytona`, `blaxel`, `instabox` and `smolmachines`: it downloads a 6 MiB file and cancels a create, because a 60 s download limit once reached production after nobody had downloaded a large file live. Every other Provider runs its own `bun run smoke:<id>` script. `bun run smoke:cancel <provider>` cancels a create mid-flight for exactly `boxd`, `luxor`, `modal`, `vercel`, `sprites`, `archil` and `boat`: when one of those seven changes its create or cleanup code, also run it so a leaked sandbox is caught live. The cancel races the create, so a run can end inconclusive (exit code 3) when no abort timing made and confirmed a sandbox; that is not a pass, so run it again. Docker has no `smoke:cancel`; it has only its local `bun run smoke:docker`. InstaBox's free plan allows 1 sandbox at a time and 3 starts a minute, so run its live checks one at a time.

Find every hardcoded provider list with `git grep -i -w <existing provider>` and update each hit. For any list of Providers or BYOK fields, prefer deriving from `PROVIDER_CATALOG` / `PROVIDER_CATALOG_BY_ID` (`packages/sdk/src/providers/catalog.ts`) or `PROVIDER_BYOK_SPECS` (`packages/sdk/src/byok.ts`) rather than typing provider ids out. The lists below are the known touchpoints. `src/lib/repoGuardrails.test.ts` fails if a catalog Provider lacks its `byok.ts` entry or a surface keeps its own BYOK table, a Race example lists an unknown id or more than 4, or the redaction regex copies drift.

## New files for the Provider

- `packages/sdk/src/providers/<id>.ts` (adapter) and `convex/providers/<id>.ts` (Convex wrapper).
- `convex/providers/<id>.test.ts`: fake-client tests through the adapter contract, in the style of `boxd.test.ts`.
- `scripts/smoke-<id>.ts` plus a `smoke:<id>` script in the root `package.json`: one real create, exec with stderr, close.
- `docs/research/<id>-sandbox.md`: live-verified SDK facts (detached jobs, file paths, timeouts, create errors, lifetime, cost) before writing the adapter.

## Sizes and images

Every Provider declares a size table and an image kind in `packages/sdk/src/providers/catalog.ts`. Routing reads only these declarations, so a new Provider needs no routing changes.

Providers size sandboxes in four ways:

- **Any numbers:** the Provider accepts vCPU and memory numbers, for example Luxor.
- **Fixed classes:** the Provider sells fixed vCPU / memory classes, for example Boxd 1 / 4, 2 / 8, 4 / 16 and 8 / 32.
- **CPU set by memory:** memory picks the CPU count, for example Blaxel.
- **One fixed size:** every sandbox has the same size, for example InstaBox 4 / 8.

Each adapter maps a size table entry to its own create arguments. A Provider that rejects the requested size at create time (quota, capacity, size not offered) must be classified as `infra`, so failover moves to the next fitting Provider.

### Filling the size table

In `catalog.ts`, `sizeTable.default` holds the "no size" entry and `sizeTable.sizes` holds one entry per supported Sandbox Size (`small` 1 vCPU / 2 GB, `medium` 2 / 4, `large` 4 / 8, `xlarge` 8 / 16). Leave a size out when the Provider cannot meet its minimum; routing never gives less than the minimum.

For each supported size, record the smallest Provider step at or above that size's minimum. An entry has `vcpu`, `memoryGb`, `hourlyUsd` and `probedAt` (the ISO date of the live probe). Compute `hourlyUsd` from the Provider's real billing model for that step: for example Blaxel bills memory only, and Boxd bills active CPU time so the price is the full-use worst case. Only add a size that the probe measured; an unmeasured size stays unsupported.

Declare `imageKind` on the same descriptor: `oci` for public image references, `provider-template` for the Provider's own template ids, or `none`. This replaces the old `custom-image` capability string.

### Running the probe

Add the Provider to `scripts/probe-sizes.ts` (`PROVIDERS`, `CANDIDATES`, `ADAPTERS`) and put its keys in `.env.convex`, then run:

```bash
bun --env-file=.env.convex scripts/probe-sizes.ts <provider> [size...]
```

The probe creates a sandbox at each size, reads the CPU count and total memory from inside it, tears the sandbox down in `finally`, and prints the measured table with the date. It never prints keys and never uses `list()` to clean up. Copy the printed entries into the catalog and use the printed date for `probedAt`.

### Probing custom images

A Provider that boots public OCI images is marked `imageKind: "oci"`, and only after a live image probe passes. The probe imports adapters from `packages/sdk/src/providers/<id>.ts` (live source, never a built `dist`) and prints the image's `/etc/os-release` (and `bun --version` for bun images), so a silent fallback to a default image shows up. Run it with a pinned public image (an explicit non-`latest` tag or an `@sha256` digest):

```bash
bun --env-file=.env.convex scripts/probe-sizes.ts <provider> --image <ref>
```

The probe validates the reference, boots a Session sandbox from the image through the adapter, runs the required tools check (`bash`, `setsid`, `tar`, `base64`, `stat` and `dd`, the same check Sessions run right after boot), tears the sandbox down in `finally`, and prints `PASS` or `FAIL`. Set `imageKind: "oci"` in the catalog only when it prints `PASS`. If it fails, leave `provider-template` or `none`; routing then never sends Custom Image Sessions there.

Custom Image Sessions share one 5 minute total create deadline (`IMAGE_SESSION_CREATE_DEADLINE_MS`) across all candidates and have no quick fallback. Each candidate gets the remaining budget as `createTimeoutMs` on `SessionCreateSpec`, and failover stops once the budget is spent. The adapter must honor the `image` field and `createTimeoutMs`. `raceCreateWithDeadline` aborts and kills late creates, and adapters that poll after create (such as Boxd) check `spec.signal?.aborted` before waiting.

A create-time bad, unknown or unpullable image error (400, 404 or 422) is a `setup` failure and does not fail over. Only infrastructure errors (5xx, 429, capacity, quota, timeout) are `infra` and fail over to the next `oci` Provider. A missing required tool is a `setup` failure and does not fail over; a transient `infra` error during the post-boot tool check tears the sandbox down and fails over.

The catalog check test (`src/lib/providerCatalog.test.ts`) fails when a Provider's table is missing, below a size's minimum, unpriced or unprobed, or its image kind is not declared.

## BYOK credentials

Add one entry to `SPEC_TABLE` in `packages/sdk/src/byok.ts`: credential keys, headers, environment variables, `required`/`secret`/`identifier` flags and `rejectPartial`. Types, Convex validators, HTTP header parsing and CORS, the MCP server and Worker, the CLI, OpenAPI parameters, the Console's normalization and labels, and exact-value redaction all derive from it. Still by hand: the field names (and any secret header) in `packages/sdk/src/redaction.ts`, the drawer inputs in `src/components/ByokDrawer.tsx`, the counts in `scripts/verify-sdk-package.ts`, and `isProviderConfiguredWithEnv`.

## SDK (`packages/sdk/`)

- `src/providers/adapter.ts`: `ProviderId`, `ProviderCredentials`.
- `src/types.ts`: `ProviderId`.
- `src/providers/catalog.ts`: catalog entry, `sizeTable`, `imageKind`, and the `isProviderConfiguredWithEnv` branch.
- `src/providers/<id>.ts`: map each size table entry to create arguments; classify size rejections as `infra`.
- For creates that can fail after the Provider has accepted them, use `reconcileFailedCreate` from `src/providers/failedCreateReconciliation.ts`. Supply an exact ownership check tied to the Attempt before deleting any lookup result. Archil checks the exact Attempt-specific sandbox name, and Daytona checks the exact `kubik-create` label value. Register background recovery with `spec.trackPendingCleanup` (through `observeCleanupReport`) as soon as it starts, passing `{ provider, target, followUp }` metadata where `target` identifies the sandbox name or lookup tag (redacted before exposure) and `followUp` observes any detached late-create delete that outlives the 60-second reconcile cap, so standalone shutdown and `waitForPendingCleanups()` can wait for it and name leftovers. Pass the report through the SDK redaction path before logging.
- `src/providers/env.ts`: `ProviderEnv`.
- `src/routing/engine.ts`: default chain.
- `src/standalone/index.ts`: registry.
- `src/testHelpers.ts`: names `Record`.
- `src/byok.ts`: see BYOK credentials above.
- `package.json`: optional `peerDependencies` + `peerDependenciesMeta`, `keywords`, `description`, `./providers/<id>` export.
- `README.md`, `CHANGELOG.md`.
- Tests asserting provider counts or chains: `src/standalone.test.ts`. BYOK header count: `src/sessions.test.ts`. Supported sizes and image kinds: `src/lib/providerCatalog.test.ts`. Size create arguments and size rejections: `convex/providers/<id>.test.ts`.

## Scripts and root

- `scripts/verify-sdk-package.ts`: `OPTIONAL_PEERS`, consumer imports, hardcoded counts (catalog, chain, standalone providers length).
- `scripts/verify-mcp-package.ts`: provider SDK must stay out of clean-room installs.
- `scripts/probe-sizes.ts`: `PROVIDERS`, `CANDIDATES`, `ADAPTERS`.
- `scripts/smoke-sessions.ts`: add the credential field to the `byok` object.
- `packages/mcp/scripts/smoke.ts`: provider counts.
- Root `package.json`: dependency on the provider SDK.

## Convex (`convex/`)

- `providers/nodeRegistry.ts`.
- `convex.config.ts`: `defineApp` env, `v.optional`.
- `validators.ts`: literal.
- `guardrails.ts`: `isRealProvider` derives from the Provider catalog.
- `providers/registry.ts`: per-id routing and lifecycle rules, including the Docker branch.
- `http.ts`: redaction rules live in `@kubik-dev/sdk/redaction` (`VALID_PROVIDERS` derives from the catalog).
- `providers/sentry.ts`: redaction.
- Test registries (`Record<ProviderId, ...>`), `test.setup.ts` ids, `routing/engine.test.ts` defaults `Record`.
- Count and chain assertions: `runs.test.ts` (seed count, backfilled chain), `http.test.ts` (`/v1/providers` length).
- Behaviour tests to extend: `http.test.ts` (BYOK header to credentials, CORS, redaction), `guardrailsAndByok.test.ts` (BYOK-only refuses the shared key), `killAndRouting.test.ts` (routing, `$0` fault injection, Cooldown), `providers/sentry.test.ts` (key scrubbing).

## Frontend (`src/`)

- Data-driven, no edit: fleet grid and Race lane picker (`providers:listProviders`, alphabetical by id). The Race picker preselects only the first four providers by id. The fleet grid auto-fills its columns; after adding, screenshot the `/console` fleet at 1600 and 1280 px and check the wrapped row keeps its hairlines.
- `components/ByokDrawer.tsx`: inputs for the new fields.
- `components/RoutingSdkView.tsx`, `LandingPage.tsx`, `MissionControl.tsx`: copy. Do not hardcode a provider count.
- `lib/sentry.ts` and `lib/sentry.test.ts`: the hand-rolled `HEADER_REDACT_PATTERN` header pattern; key prefixes come from `@kubik-dev/sdk/redaction`.
- `lib/docs/{providers,quickstart,routing,sdk,mcp,security,api}.ts`.

## MCP and Workers

- `packages/mcp/src/`: `constants.ts` (`PROVIDER_IDS`), `schemas.ts`, `prompts.ts`, `tools/providers.ts`, `server.ts`, `redact.ts`; tests in `config.test.ts` and `http.test.ts`.
- `packages/cli/src/constants.ts`: `PROVIDER_IDS`.
- `packages/mcp/package.json`: optional peer dependency, description, keywords.
- `packages/mcp/README.md` (provider list, BYOK headers, Standalone SDKs and env vars) and `packages/mcp/CHANGELOG.md` (Unreleased entry).
- `workers/mcp/src/handler.test.ts` (the handler itself derives headers from `byok.ts`).
- `workers/api-proxy/` forwards all headers (no allowlist): no edit.

## Docs

- `README.md` env and providers tables, `.env.example`, `.env.convex.example`.
- `src/lib/docs/providers.ts`: provider table size range and rate.
- `src/lib/providerFlags.ts`: the Provider's signal flag, different from the others (its test checks the entry).
- `GLOSSARY.md`: Provider id list.
- ADRs: `docs/adr/0003` (provider ids), `0004` (SDK list, "N Providers", env vars, bundling notes), `0007` (scrubbed key prefixes). `0005` only if the Provider changes the Session lifecycle.

## Ship

Each prod step needs fresh explicit consent (see `AGENTS.md` production deploy parity).

1. Dev first: set `<ID>_API_KEY` on the dev deployment through stdin (never on the command line), `npx convex dev --once`, `convex run providers:seedProviders`, then the smoke script and one live Run and Race.
2. Merge, then Vercel deploys `main` automatically. The console copy goes live before Convex knows the Provider; the fleet grid only lists Providers Convex reports.
3. Convex prod `bold-caiman-375`: `convex env set <ID>_API_KEY --deployment bold-caiman-375` via stdin, `node node_modules/convex/bin/main.js deploy -y`, then `convex run providers:seedProviders '{}' --prod`. Check `providers:listProviders --prod` shows the Provider `healthy`.
4. `npx cf deploy` in `workers/mcp` so the MCP Worker forwards the new BYOK header; check its `OPTIONS /` preflight lists `X-Kubik-<Id>-Key`.
5. npm: `@kubik-dev/sdk` and `@kubik-dev/mcp` users only get the Provider after a new publish.

## Mistakes caught in review

- Races accept only 2 to 4 distinct providers (`convex/races.ts`). Race examples in `src/lib/docs/sdk.ts`, `src/components/RoutingSdkView.tsx` and landing copy must not list all providers once there are more than 4.
- Key-prefix redaction lives in `@kubik-dev/sdk/redaction`; `convex/http.ts`, `convex/providers/sentry.ts`, `src/lib/sentry.ts` and `packages/mcp/src/redact.ts` import it, and `src/lib/repoGuardrails.test.ts` fails on a hand-copied pattern. MCP redaction also runs over Session file contents.
- A short or generic prefix (e.g. `tk_`) redacts ordinary identifiers like `tk_size`. Match credential-length values for such prefixes.
- Test the field-name redaction rule with a value that has no known prefix, or the prefix rule hides a broken field rule.
- README BYOK header lists show Blaxel as `X-Kubik-Blaxel-Key` + `X-Kubik-Blaxel-Workspace` (both required).
- Never write "existing routing unchanged": `seedProviders` appends a missing provider to the stored default-workspace chain, and `normalizePolicyChain` appends it at read time to every other workspace's chain without persisting it. Either way unpinned Runs and Sessions can route to it, and fastest/cheapest can pick it.
- Document provider-specific runtime floors (e.g. a provider SDK needing Node 22+ while `@kubik-dev/sdk` advertises Node 20+).
- Never guess a size table entry or its price. Run the probe, use the printed values, and use the probe date for `probedAt`.

## Gotchas

- `bun run check` typechecks `convex/` via `bun run typecheck:convex`. Vitest does not typecheck.
- Vitest resolves `@kubik-dev/sdk` from `packages/sdk/dist`. Run `bun run sdk:build` before tests after SDK edits.
- After Convex env changes, run `npx convex dev --once` so `convex/_generated/server.d.ts` picks up the new env var. Then run `convex run providers:seedProviders` to insert the provider row and append it to the default routing chain.
- Live dev check without an API key (provider env set on dev): `convex run runs:submitRun '{"command":"printf hello","providerId":"luxor","runtime":"bash"}'` and `convex run races:submitRace '{"command":"printf hello","runtime":"bash","providerIds":["luxor","daytona"]}'`, then `runs:getRunDetail '{"runId":"<id>"}'` / `races:getRaceDetail '{"raceId":"<id>"}'`. Dev deployment: `befitting-lobster-361`.
- Session close settles cost once via `getUsageByRef`. A lagging meter is handled by the generic delayed `resettleSessionCost` (non-BYOK only; delays 90/180/360 s between attempts, so reads land ~90/270/630 s after close). The adapter's `getUsageByRef` must return null until usage is final.
