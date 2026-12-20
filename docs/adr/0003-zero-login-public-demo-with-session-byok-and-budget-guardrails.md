# Zero-Login Public Demo with Session BYOK and Budget Guardrails

Ship Week 1 as a zero-login public Mission Control workspace backed by deployment-level Daytona and Blaxel credentials protected by server-side rate limits, per-run TTL caps, and a daily USD budget circuit breaker, while offering an optional BYOK drawer stored strictly in browser `sessionStorage` and passed per request without ever persisting keys in the database. Defer user authentication (WorkOS AuthKit) to Week 2.

## Considered Options

- **Mandatory WorkOS AuthKit sign-in from Day 1:** Protects shared provider keys per user, but adds signup friction that blocks a 30-second judge demo.
- **Keyless simulator-only public demo:** Safe against abuse, but fails to prove real cloud sandbox execution with Daytona and Blaxel.

## Consequences

- Build Break visitors can run and race live cloud sandboxes (`daytona`, `blaxel`, `instabox`, `boxd`, `luxor`) within 30 seconds with zero signup friction whenever deployment keys are configured, or via their own BYOK credentials in the header drawer.
- Strict rate limits and daily USD circuit breakers (`budgetLedger` `$2.00/day` for Runs, `sessionBudgetLedger` `$5.00/day` for Sessions) cap shared-key exposure cleanly while returning structured quota errors when exhausted. Public UI demo sessions (`launchDemoSession`) are pinned to `visibility: "public"` on the cheapest healthy provider behind a dedicated `demoSpentUsd` sub-cap (`min($0.50, 20% of session cap)`), `"shared:ui:demo"` rate limits (`2/min`, `15/day`), and a max-1 active demo cap that reserves operator slots.
- Global provider health and cooldown telemetry (`recordProviderAttemptOutcome`) exclude BYOK and fault-injected attempts so caller faults cannot poison public routing, and manual cooldown reset is operator-only (`internalResetProviderCooldown`, with no public Reset UI control).
- Self-serve API key creation enforces the per-owner 25-key cap before applying per-owner `createApiKeyPerHour` (`10/hr`) and `globalCreateApiKeyPerHour` (`200/hr`) limits.
- BYOK Runs execute directly inside a public Node action (never passing credentials through `ctx.scheduler` arguments or database mutations) so user keys never enter Convex tables or `_scheduled_functions`; native provider TTLs backstop cleanup alongside lease reaping if a BYOK action terminates unexpectedly.
