<!-- BEGIN:convex-agent-rules -->

## This is NOT the Convex you know

<!-- prettier-ignore -->
This version of Convex may differ from your training data: APIs, conventions and
recommended components may all have changed. Before writing any Convex code,
read `node_modules/convex/docs/what-to-use-when.md` first, then the relevant
guide in `node_modules/convex/docs/`. They match the installed version.

`node_modules/convex/docs/index.md` lists every page.

`npx convex dev` adds this block back if it's removed, so commit it with your
work.

<!-- To turn this off, run npx convex ai-files disable. -->
<!-- END:convex-agent-rules -->


## Agent skills

### Issue tracker

Local-only markdown files under `.scratch/` (gitignored on clean clones). See `docs/agents/issue-tracker.md`.

### Triage labels

Default five canonical labels (`needs-triage`, `needs-info`, `ready-for-agent`, `ready-for-human`, `wontfix`). See `docs/agents/triage-labels.md`.

### Domain docs

Single-context (`GLOSSARY.md` and `docs/adr/` at the repo root). See `docs/agents/domain.md`.

## Repository pointers

- **Verification gate:** Run `bun run check`. Also run `bun run codegen` when `convex/` schemas or signatures change, and run `bun run sdk:build` + `npx convex dev --once` after editing `packages/sdk/src/` so Convex re-bundles `kubik-sdk/dist`.
- **Design & coding standards:** Read `CODING_STANDARDS.md`, `DESIGN.md`, and `GLOSSARY.md` before editing UI, docs, or `convex/` modules.
- **Portable sandbox paths:** Use `/tmp/...` in built-in demos, SDK examples, and tests because providers such as InstaBox run as non-root `uid=1000`.
- **Live provider gate:** `scripts/smoke-sessions.ts` validates real HTTP/session/relay behavior across configured providers when `.env.convex` keys are loaded.
