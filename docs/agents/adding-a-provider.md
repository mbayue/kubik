# Adding a Provider

Template: Boxd. Pure adapter in `packages/sdk/src/providers/<id>.ts` with an injectable client factory, plus a thin Convex wrapper `convex/providers/<id>.ts` that statically imports the SDK so Convex esbuild bundles it.

Find every hardcoded provider list with `git grep -i -w <existing provider>` and update each hit. The lists below are the known touchpoints.

## SDK (`packages/sdk/`)

- `src/providers/adapter.ts`: `ProviderId`, `ProviderCredentials`.
- `src/types.ts`: `ProviderId`.
- `src/providers/catalog.ts`: catalog entry and the `isProviderConfiguredWithEnv` branch.
- `src/providers/env.ts`: `ProviderEnv`.
- `src/routing/engine.ts`: default chain.
- `src/standalone/index.ts`: registry.
- `src/standalone/state.ts`: `providerOrder`, `unlockedByokProviders`.
- `src/testHelpers.ts`: names `Record`.
- `src/sessions.ts`, `src/sessionTypes.ts`: Session BYOK header map.
- `package.json`: optional `peerDependencies` + `peerDependenciesMeta`, `keywords`, `description`, `./providers/<id>` export.
- `README.md`, `CHANGELOG.md`.
- Tests asserting provider counts or chains: `src/standalone.test.ts`.

## Scripts and root

- `scripts/verify-sdk-package.ts`: `OPTIONAL_PEERS`, consumer imports, hardcoded counts (catalog, chain, standalone providers length).
- `scripts/verify-mcp-package.ts`: provider SDK must stay out of clean-room installs.
- `scripts/smoke-sessions.ts`: add the credential field to the `byok` object.
- `packages/mcp/scripts/smoke.ts`: provider counts.
- Root `package.json`: dependency on the provider SDK.

## Convex (`convex/`)

- `providers/nodeRegistry.ts`.
- `convex.config.ts`: `defineApp` env, `v.optional`.
- `validators.ts`: literal and credential field.
- `guardrails.ts`: `isRealProvider`.
- `byok.ts`, `sessionRunner.ts`.
- `http.ts`: `VALID_PROVIDERS`, BYOK header `x-kubik-<id>-key`, CORS allow-headers, `byokProviders`, redaction regex (credential field names and key prefixes).
- `providers/sentry.ts`: redaction.
- Test registries (`Record<ProviderId, ...>`), `test.setup.ts` ids, `routing/engine.test.ts` defaults `Record`.
- Count and chain assertions: `runs.test.ts` (seed count, backfilled chain), `http.test.ts` (`/v1/providers` length).

## Frontend (`src/`)

- Data-driven, no edit: fleet grid and Race lane picker (`providers:listProviders`). The Race picker preselects only the first four providers by id.
- `lib/runDisplay.ts`: `REAL_BYOK_PROVIDERS`.
- `lib/byok.ts`, `components/ByokDrawer.tsx`.
- `components/RoutingSdkView.tsx`, `LandingPage.tsx`, `MissionControl.tsx`: copy. Do not hardcode a provider count.
- `lib/sentry.ts`: key and header regexes.
- `lib/docs/{providers,quickstart,routing,sdk,mcp,security,api}.ts`.

## MCP and Workers

- `packages/mcp/src/`: `constants.ts` (`PROVIDER_IDS`), `schemas.ts`, `prompts.ts`, `tools/providers.ts`, `server.ts`, `config.ts` (BYOK env map), `redact.ts`, `http.ts` (header map).
- `packages/mcp/package.json`: optional peer dependency, description, keywords.
- `packages/mcp/README.md` (provider list, BYOK headers, Standalone SDKs and env vars) and `packages/mcp/CHANGELOG.md` (Unreleased entry).
- `workers/mcp/src/handler.ts` (header map) and `handler.test.ts`.
- `workers/api-proxy/` forwards all headers (no allowlist): no edit.

## Docs

- `README.md` env and providers tables, `.env.example`, `.env.convex.example`.
- `GLOSSARY.md`: Provider id list.
- ADRs: `docs/adr/0003` (provider ids), `0004` (SDK list, "N Providers", env vars), `0007` (scrubbed key prefixes).

## Mistakes caught in review

- Races accept only 2 to 4 distinct providers (`convex/races.ts`). Race examples in `src/lib/docs/sdk.ts`, `src/components/RoutingSdkView.tsx` and landing copy must not list all providers once there are more than 4.
- The key-prefix redaction regex is duplicated in `convex/http.ts`, `convex/providers/sentry.ts`, `src/lib/sentry.ts`, `packages/mcp/src/redact.ts`. Keep all four identical. MCP redaction also runs over Session file contents.
- A short or generic prefix (e.g. `tk_`) redacts ordinary identifiers like `tk_size`. Match credential-length values for such prefixes.
- Test the field-name redaction rule with a value that has no known prefix, or the prefix rule hides a broken field rule.
- README BYOK header lists show Blaxel as `X-Kubik-Blaxel-Key` + `X-Kubik-Blaxel-Workspace` (both required).
- Never write "existing routing unchanged": `seedProviders` appends a missing provider to the stored default-workspace chain, and `normalizePolicyChain` appends it at read time to every other workspace's chain without persisting it. Either way unpinned Runs and Sessions can route to it, and fastest/cheapest can pick it.
- Document provider-specific runtime floors (e.g. a provider SDK needing Node 22+ while `@kubik-dev/sdk` advertises Node 20+).

## Gotchas

- `bun run check` typechecks `convex/` via `bun run typecheck:convex`. Vitest does not typecheck.
- Vitest resolves `@kubik-dev/sdk` from `packages/sdk/dist`. Run `bun run sdk:build` before tests after SDK edits.
- After Convex env changes, run `npx convex dev --once` so `convex/_generated/server.d.ts` picks up the new env var. Then run `convex run providers:seedProviders` to insert the provider row and append it to the default routing chain.
- Live dev check without an API key (provider env set on dev): `convex run runs:submitRun '{"command":"printf hello","providerId":"luxor","runtime":"bash"}'` and `convex run races:submitRace '{"command":"printf hello","runtime":"bash","providerIds":["luxor","daytona"]}'`, then `runs:getRunDetail '{"runId":"<id>"}'` / `races:getRaceDetail '{"raceId":"<id>"}'`. Dev deployment: `befitting-lobster-361`.
- Session close settles cost once via `getUsageByRef`. A lagging meter is handled by the generic delayed `resettleSessionCost` (non-BYOK only; delays 90/180/360 s between attempts, so reads land ~90/270/630 s after close). The adapter's `getUsageByRef` must return null until usage is final.
