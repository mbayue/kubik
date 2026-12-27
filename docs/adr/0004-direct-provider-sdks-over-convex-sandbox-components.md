# Direct Provider SDKs Behind SandboxProviderAdapter Over Official Convex Sandbox Components

Wrap official provider TypeScript SDKs (`@daytonaio/sdk`, `@blaxel/core`, `@insforge/instabox-sdk`, `@boxd-sh/sdk`, `@luxorai/sandbox`, `modal`) directly behind Kubik's `"use node"` `SandboxProviderAdapter` seam rather than mounting `@daytona/convex`, `@instabox-sh/convex`, or `@boxd-sh/convex` as Convex Components, while porting their proven reliability patterns (guest detached process wrapper, immediate remote sandbox cleanup on adoption failure, explicit secret-injection opt-out, and native wall-clock TTLs) directly into Kubik's adapters.

## Considered Options

- **Mount provider-owned Convex Components (`@daytona/convex`, `@instabox-sh/convex`, `@boxd-sh/convex`):** Breaks Kubik's zero-config `unconfigured` fallback because `@instabox-sh/convex` (`INSTABOX_API_KEY: v.string()`) and `@boxd-sh/convex` (`BOXD_API_KEY: v.string()`) reject `convex dev` when unset; duplicates sandbox ledger tables across isolated component schemas; omits Blaxel (`@blaxel/convex` does not exist); and conflicts with ADR-0003's in-memory zero-persistence BYOK path.
- **Hand-rolled raw REST and gRPC clients per Provider:** Eliminates third-party provider SDK dependencies, but duplicates auth, request retries, stream framing, and API schema maintenance across six Providers.

## Consequences

- All six real cloud Providers (`daytona`, `blaxel`, `instabox`, `boxd`, `luxor`, `modal`) share one uniform adapter seam, `command | setup | infra` error taxonomy, `sandboxLeases` ledger, and `unconfigured` graceful fallback, without maintaining mock/simulator providers or custom API URL overrides (configuring only `INSTABOX_API_KEY`, `BOXD_API_KEY`, `BOXD_REGION`, `LUXOR_API_KEY`, and `MODAL_TOKEN_ID` + `MODAL_TOKEN_SECRET` alongside Daytona and Blaxel keys).
- Per-request BYOK credentials execute strictly in Node action memory without crossing Convex Component boundaries or reading component environment bindings.
- `@boxd-sh/sdk` (`@grpc/grpc-js`) was verified against Convex's Node action bundler cleanly, with `@boxd-sh/sdk/web` (`grpc-web` over `fetch`) kept as a drop-in fallback transport if bundler or cold-start constraints surface later.
- `@luxorai/sandbox` (Connect RPC over HTTP/2, CJS `ws`) bundles cleanly into Convex Node actions (~745 KB) without `externalPackages`; Luxor reuses the Boxd guest detached-process scripts unchanged (see `docs/research/luxor-sandbox.md`).
- `modal@0.12.1` (gRPC over `@grpc/grpc-js`/`nice-grpc`) bundles cleanly into Convex Node actions (~2.83 MB) with no `externalPackages`, but requires Node 22+ in Standalone mode (Convex Node actions run Node 24, so the Convex path meets the floor). Modal authenticates with the `MODAL_TOKEN_ID` (`ak-...`) + `MODAL_TOKEN_SECRET` (`as-...`) token pair and optional `MODAL_ENVIRONMENT`, and the adapter requires both halves together so a partial pair can never silently fall back to operator env vars (see `docs/research/modal-sandbox.md`).
