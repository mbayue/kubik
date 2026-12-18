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

- Issue tracker: local `.scratch/` files (`docs/agents/issue-tracker.md`)
- Triage labels: `docs/agents/triage-labels.md`
- Domain docs (`GLOSSARY.md`, `docs/adr/`): `docs/agents/domain.md`
- Design & coding standards (UI, docs, `convex/`): `CODING_STANDARDS.md`, `DESIGN.md`, `GLOSSARY.md`

## Non-discoverable environment gotchas

- **SDK changes (`packages/sdk/src/`):** Run `bun run sdk:build`, `bun run sdk:verify`, and `npx convex dev --once` so Convex re-bundles `@kubik-dev/sdk/dist` (gitignored) and clean-room TypeScript consumer declarations are validated.
- **TypeScript 6 CLI path:** Under `"typescript": "npm:@typescript/typescript6@^6.0.2"`, Node CLI scripts must invoke `node_modules/typescript/lib/tsc.js` rather than `bin/tsc`.
- **Live provider gate:** `scripts/smoke-sessions.ts` validates real HTTP/session/relay behavior across configured Providers when `.env.convex` keys are loaded.
- **Cloudflare Workers (`workers/api-proxy/`, `workers/mcp/`):** Run `npm` and `npx cf` with Node (`cloudflare.config.ts` is unsupported on Bun).
- **Production deploy parity:** Changes in `convex/` or `packages/sdk/src/` require Convex prod deploy (`bold-caiman-375`); `workers/api-proxy/` and `workers/mcp/` require `npx cf deploy`; `src/` or `vercel.json` requires Vercel prod deploy.
- **Windows Convex CLI scripts:** Invoke `node node_modules/convex/bin/main.js` directly in scripts so JSON arguments bypass `npx`/`cmd.exe` quoting issues.
