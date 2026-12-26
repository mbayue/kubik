export { CAPABILITIES, SANDBOX_SIZES } from "@kubik-dev/sdk";

/** Canonical binary name exposed by `@kubik-dev/cli`. */
export const CLI_NAME = "kubik";

/** Current `@kubik-dev/cli` package version. */
export const CLI_VERSION = "0.1.0";

/** Default Kubik Remote API origin (hosted SaaS). */
export const DEFAULT_KUBIK_HTTP_URL = "https://api.kubik.my.id";

/** Supported cloud sandbox Providers. */
export const PROVIDER_IDS = [
  "daytona",
  "blaxel",
  "instabox",
  "boxd",
  "luxor",
] as const;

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
