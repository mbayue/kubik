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
- Adding or changing a Provider: follow `docs/agents/adding-a-provider.md`.
- Making any code change or starting a child agent: follow `docs/agents/change-workflow.md`.

## Non-discoverable environment gotchas

- **Workspace packages (`packages/sdk/src/`, `packages/mcp/src/`, `packages/cli/src/`):** For `packages/sdk/src/` changes, run `bun run sdk:build`, `bun run sdk:verify`, and `npx convex dev --once` (mandatory so Convex re-bundles `@kubik-dev/sdk/dist`). For `packages/mcp/src/` changes, run `bun run mcp:build`, `bun run mcp:smoke`, and `bun run mcp:verify`. For `packages/cli/src/` changes, run `bun run cli:build`, `bun run cli:smoke`, and `bun run cli:verify`. Run `bun run check:ci` before opening a PR; `workers/mcp` links local `packages/{sdk,mcp}/dist` (gitignored), so both must be built before `npx cf build` or `deploy`.
- **TypeScript 6 CLI path:** Under `"typescript": "npm:@typescript/typescript6@^6.0.2"`, Node CLI scripts must invoke `node_modules/typescript/lib/tsc.js` rather than `bin/tsc`.
- **Live provider gate:** `scripts/smoke-sessions.ts` validates real HTTP/session/relay behavior across configured Providers when `.env.convex` keys are loaded.
- **Cloudflare Workers (`workers/api-proxy/`, `workers/mcp/`):** Run `npm` and `npx cf` with Node (`cloudflare.config.ts` is unsupported on Bun).
- **Production deploy parity:** Changes in `convex/` or `packages/sdk/src/` require Convex prod deploy (`bold-caiman-375`; confirm target `bold-caiman-375` and obtain fresh explicit production consent before running `node node_modules/convex/bin/main.js deploy -y`); `workers/api-proxy/` and `workers/mcp/` require `npx cf deploy`; `src/` or `vercel.json` requires Vercel prod deploy.
- **Windows Convex CLI scripts:** Invoke `node node_modules/convex/bin/main.js` directly in scripts so JSON arguments bypass `npx`/`cmd.exe` quoting issues.
- **GitHub CLI on Windows:** Use `gh` CLI (and `gh event listen` when waiting on PR reviews) instead of the `github` MCP server, which fails on Windows with `Mcp-Param-repo` header mismatches.
