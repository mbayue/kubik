# Direct Provider SDKs Behind SandboxProviderAdapter Over Official Convex Sandbox Components

Wrap official provider TypeScript SDKs (`@daytonaio/sdk`, `@blaxel/core`, `@insforge/instabox-sdk`, `@boxd-sh/sdk`, `@luxorai/sandbox`) directly behind Kubik's `"use node"` `SandboxProviderAdapter` seam rather than mounting `@daytona/convex`, `@instabox-sh/convex`, or `@boxd-sh/convex` as Convex Components, while porting their proven reliability patterns (guest detached process wrapper, immediate remote sandbox cleanup on adoption failure, explicit secret-injection opt-out, and native wall-clock TTLs) directly into Kubik's adapters.

## Considered Options

- **Mount provider-owned Convex Components (`@daytona/convex`, `@instabox-sh/convex`, `@boxd-sh/convex`):** Breaks Kubik's zero-config `unconfigured` fallback because `@instabox-sh/convex` (`INSTABOX_API_KEY: v.string()`) and `@boxd-sh/convex` (`BOXD_API_KEY: v.string()`) reject `convex dev` when unset; duplicates sandbox ledger tables across isolated component schemas; omits Blaxel (`@blaxel/convex` does not exist); and conflicts with ADR-0003's in-memory zero-persistence BYOK path.
- **Hand-rolled raw REST and gRPC clients per Provider:** Eliminates third-party provider SDK dependencies, but duplicates auth, request retries, stream framing, and API schema maintenance across five Providers.

## Consequences

- All five real cloud Providers (`daytona`, `blaxel`, `instabox`, `boxd`, `luxor`) share one uniform adapter seam, `command | setup | infra` error taxonomy, `sandboxLeases` ledger, and `unconfigured` graceful fallback, without maintaining mock/simulator providers or custom API URL overrides (configuring only `INSTABOX_API_KEY`, `BOXD_API_KEY`, `BOXD_REGION`, and `LUXOR_API_KEY` alongside Daytona and Blaxel keys).
- Per-request BYOK credentials execute strictly in Node action memory without crossing Convex Component boundaries or reading component environment bindings.
- `@boxd-sh/sdk` (`@grpc/grpc-js`) was verified against Convex's Node action bundler cleanly, with `@boxd-sh/sdk/web` (`grpc-web` over `fetch`) kept as a drop-in fallback transport if bundler or cold-start constraints surface later.
- `@luxorai/sandbox` (Connect RPC over HTTP/2, CJS `ws`) bundles cleanly into Convex Node actions (~745 KB) without `externalPackages`; Luxor reuses the Boxd guest detached-process scripts unchanged (see `docs/research/luxor-sandbox.md`).
