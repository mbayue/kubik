# Convex as Cloud Sandbox Ledger and Realtime Engine

Use Convex as the single backend for Mission Control reactivity (`useQuery`), HTTP API endpoints for the connected TypeScript SDK, Node actions for live Provider calls, and scheduled TTL reaping (`ctx.scheduler`), rather than splitting state across a local JSONL leak ledger, Redis/queues, and a separate API server.

## Considered Options

- **Separate Node/Hono API + Postgres/Redis + WebSockets:** Higher operational complexity and manual realtime sync before the Week 1 deadline.
- **Client-side BYOK SDK with local JSONL ledger:** Matches `@sandboxrouter/sdk`, but provides no shared live Mission Control view, no cross-caller coordination, and no cloud-enforced lease reaping.

## Consequences

- Browser Mission Control and external SDK Runs share one reactive source of truth with zero polling.
- Node actions must bound execution within action time limits and batch log chunk writes periodically rather than per-byte to avoid unnecessary mutation contention.
