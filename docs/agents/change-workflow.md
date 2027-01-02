# Change Workflow

The workflow for every code change and child agent run in this repository.

1. **Child builds; parent names provider and model.** A child agent builds the change. Before starting each child, the parent names the provider and model to the user. Child models come from the user's model-preferences file (a personal file outside this repository). Never write absolute personal paths or model names into the repository.
2. **Parent verifies.** The parent verifies the diff itself and runs `bun run check:ci` plus `bun run scan:secrets`. `bun run scan:secrets` runs inside `bun run check`, and `bun run check:ci` runs `bun run check`. `bun run check:parallel` runs the same steps as `check:ci` in at most three lanes and is the faster equivalent. A bug-fix test counts only after it is seen failing on the old code.
   For UI or preview checks behind a login (for example Vercel previews), use the `browse` MCP server (the user's real browser, already signed in); never sign into the user's accounts.
3. **Two-axis review.** Reviewers on different providers review along two axes: Standards (repo conventions and design rules) and Spec (matches the request). Fixes go to a child agent, not the parent. Give every review comment, human or bot, a verdict with its evidence (a failing test, or the file and line that proves it), including the comments you decline. Provider network changes run the live network check before review (see `docs/agents/adding-a-provider.md`). The first review round covers the whole change; in later rounds only a realistic failure that the change causes or leaves open blocks the merge, and every other finding goes to the follow-up notes. Check every changelog claim against the code: two entries in PR #61 promised more than the code did.
4. **Report, then ask.** Report the result and evidence to the user, then ask before any push and before opening a PR.
5. **Open the PR and wait for CI.** Use Conventional Commits for commits and the PR title, and give the PR body `Summary`, `Evidence` and `Merge Danger` sections. Wait for CI to finish. Treat a skipped check as distinct from a pass; investigate it rather than reporting it as green.
6. **Ask before merge.** Get an explicit yes from the user before merging.
7. **Ask for every external side effect.** Ask before each production deploy, environment variable change, npm release or external submission. Each one needs its own fresh yes; one approval never covers the next.

## Writing a child brief

- **Security tooling scope and fail-closed tests.** Any brief for security tooling (secret scanners, redaction, guardrail scripts, permission checks) must state what the tool must catch, what it must never miss (for example: staged content as well as worktree content, and untracked files), and how to test that it fails closed.
- **Final message as report.** Every brief must tell the child that its final message is its report: what changed, files touched, the commands run with pass or fail, and any open issues. Nothing should come after the report.

## Windows commit messages

On Windows, write commit messages to a file and run `git commit -F <file>`. Piping a PowerShell here-string to `git commit -F -` fails silently.
