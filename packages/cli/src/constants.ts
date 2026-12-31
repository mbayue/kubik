import { type ProviderId } from "@kubik-dev/sdk";
import { DEFAULT_ROUTING_CHAIN } from "@kubik-dev/sdk/routing";

export { CAPABILITIES, SANDBOX_SIZES } from "@kubik-dev/sdk";

/** Canonical binary name exposed by `@kubik-dev/cli`. */
export const CLI_NAME = "kubik";

/** Current `@kubik-dev/cli` package version. */
export const CLI_VERSION = "0.3.0";

/** Default Kubik Remote API origin (hosted SaaS). */
export const DEFAULT_KUBIK_HTTP_URL = "https://api.kubik.my.id";

/**
 * Supported sandbox Providers, derived from the SDK default routing chain so
 * the opt-in local Docker Provider stays last. Annotated against `ProviderId`
 * so arg parsing accepts the list and a new Provider cannot drift the
 * entries out of sync with the union.
 */
export const PROVIDER_IDS: readonly ProviderId[] = [...DEFAULT_ROUTING_CHAIN];

/** Supported workspace Routing Policies. */
export const ROUTING_POLICIES = [
  "fastest",
  "cheapest",
  "failover_chain",
] as const;

/** Supported command runtimes inside a sandbox. */
export const RUNTIMES = ["bash", "python", "node"] as const;

/** Supported access requests for a Session Preview URL. */
export const PREVIEW_ACCESS_REQUESTS = ["auto", "public", "signed"] as const;

/** Lifecycle statuses a Session can report (`kubik session list --status`). */
export const SESSION_STATUSES = [
  "queued",
  "booting",
  "ready",
  "closing",
  "closed",
  "failed",
  "killed",
  "timed_out",
] as const;

/**
 * Maximum bytes for a Session file transfer, matching the server-side
 * `MAX_SESSION_TRANSFER_BYTES` cap enforced by `PUT /v1/sessions/:id/files`.
 */
export const MAX_SESSION_TRANSFER_BYTES = 25 * 1024 * 1024;
