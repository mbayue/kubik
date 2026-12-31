import { DEFAULT_ROUTING_CHAIN } from "@kubik-dev/sdk";

export { CAPABILITIES, SANDBOX_SIZES } from "@kubik-dev/sdk/remote";

/** Canonical MCP server implementation name advertised in handshake metadata. */
export const SERVER_NAME = "kubik-mcp-server";

/** Current `@kubik-dev/mcp` server version. */
export const SERVER_VERSION = "0.6.0";

/** Default Kubik Remote API origin (official hosted SaaS). */
export const DEFAULT_KUBIK_HTTP_URL = "https://api.kubik.my.id";

/** Maximum character length for any single MCP tool text response. */
export const CHARACTER_LIMIT = 25_000;

/** Maximum decoded byte size accepted by `kubik_write_session_file` (1 MiB). */
export const MAX_INLINE_FILE_WRITE_BYTES = 1_048_576;

/** Default shutdown teardown grace period in milliseconds. */
export const DEFAULT_SHUTDOWN_TIMEOUT_MS = 10_000;

/** Default wait timeout when awaiting a multi-provider Race to completion. */
export const DEFAULT_RACE_WAIT_TIMEOUT_MS = 120_000;

/** Polling interval in milliseconds when awaiting a Race. */
export const DEFAULT_RACE_POLL_INTERVAL_MS = 500;

/**
 * Supported sandbox Providers, derived from the SDK default routing chain so
 * the opt-in local Docker Provider stays last. zod enums need the literal
 * tuple type, which cannot be derived from a runtime array, so the value
 * comes from the chain and tests pin the two never drift apart.
 */
export const PROVIDER_IDS = [...DEFAULT_ROUTING_CHAIN] as unknown as readonly [
  "daytona",
  "blaxel",
  "instabox",
  "boxd",
  "luxor",
  "modal",
  "vercel",
  "sprites",
  "archil",
  "boat",
  "smolmachines",
  "docker",
];

export const DOCKER_NOTICE =
  "Docker runs a local container (not a VM) that shares the host kernel.";

/** Supported workspace Routing Policies. */
export const ROUTING_POLICIES = [
  "fastest",
  "cheapest",
  "failover_chain",
] as const;

/** Supported execution runtimes inside a sandbox. */
export const RUNTIMES = ["bash", "python", "node"] as const;

/** Supported visibility scopes for Kubik Runs, Races, and Sessions. */
export const VISIBILITIES = ["public", "private"] as const;

/** Supported access requests for a Session preview URL. */
export const PREVIEW_ACCESS_REQUESTS = ["auto", "public", "signed"] as const;
