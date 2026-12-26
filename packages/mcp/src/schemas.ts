import * as z from "zod/v4";
import {
  CAPABILITIES,
  DOCKER_NOTICE,
  PREVIEW_ACCESS_REQUESTS,
  PROVIDER_IDS,
  ROUTING_POLICIES,
  RUNTIMES,
  SANDBOX_SIZES,
  VISIBILITIES,
} from "./constants.js";

/** Supported Kubik sandbox Provider identifier schema. */
export const ProviderIdSchema = z
  .enum(PROVIDER_IDS)
  .describe(
    `Sandbox Provider ID (${PROVIDER_IDS.join(", ")}). ${DOCKER_NOTICE}`,
  );

/** Supported Kubik Routing Policy schema. */
export const RoutingPolicySchema = z
  .enum(ROUTING_POLICIES)
  .describe("Workspace Routing Policy: fastest, cheapest, or failover_chain");

/** Shared optional idempotency key schema for retrying Run, Race, and Session mutations. */
export const IdempotencyKeySchema = z
  .string()
  .trim()
  .min(1)
  .max(200)
  .optional()
  .describe("Optional idempotency key for safe retries");

/** Supported sandbox execution runtime schema. */
export const RuntimeSchema = z
  .enum(RUNTIMES)
  .describe("Execution runtime inside the sandbox: bash, python, or node");

/** Supported Sandbox Size schema (named vCPU / memory minimums). */
export const SandboxSizeSchema = z
  .enum(SANDBOX_SIZES)
  .describe(
    "Minimum Sandbox Size: 'small' (1 vCPU / 2 GB), 'medium' (2 / 4), 'large' (4 / 8), or 'xlarge' (8 / 16)",
  );

/** Capabilities every routed Provider must offer. */
export const RequireSchema = z
  .array(z.enum(CAPABILITIES))
  .max(CAPABILITIES.length)
  .refine((items) => new Set(items).size === items.length, {
    message: "require must not repeat a capability",
  })
  .describe(
    "Optional capabilities every routed Provider must offer: ports, pause, background, gpu, fault-injection, or custom-image. Providers missing any are skipped; if none qualify the request fails with capabilities_unsupported. Call kubik_list_providers to see each Provider's capabilities.",
  );

/** Visibility scope schema. */
export const VisibilitySchema = z
  .enum(VISIBILITIES)
  .describe(
    "Resource visibility: 'private' (caller only) or 'public' (read-only showcase)",
  );

/** Requested access for a Session preview URL. */
export const PreviewAccessRequestSchema = z
  .enum(PREVIEW_ACCESS_REQUESTS)
  .describe(
    "Preview access: auto (default), public, or signed. Explicit signed access requires Provider support.",
  );

/** Tool response format schema. */
export const ResponseFormatSchema = z
  .enum(["markdown", "json"])
  .default("markdown")
  .describe(
    "Output format: 'markdown' (concise human-readable text) or 'json' (machine-readable structured data)",
  );

/** Shared optional non-secret environment variables for Session payloads. */
export const SessionEnvSchema = z
  .record(z.string(), z.string())
  .optional()
  .describe(
    'Optional non-secret environment variables as a name to value map (for example {"NODE_ENV":"production"}). Validated before any call; values are never persisted server side, and the variable names are echoed back on the Session or Session Command.',
  );

/** Shared optional secret environment variables for Session payloads. */
export const SessionSecretsSchema = z
  .record(z.string(), z.string())
  .optional()
  .describe(
    'Optional secret environment variables as a name to value map (for example {"OPENAI_API_KEY":"..."}). Values are never persisted server side, are written only inside the sandbox, are redacted from tool output and streamed logs, and only the names are echoed back.',
  );

/** Safe sandbox file path rejecting NUL bytes and `..` traversal segments. */
export const SandboxPathSchema = z
  .string()
  .min(1)
  .max(1024)
  .refine(
    (raw) => {
      const normalized = raw.trim().replace(/\\/g, "/");
      if (!normalized || normalized.includes("\0")) {
        return false;
      }
      return !normalized.split("/").some((segment) => segment === "..");
    },
    {
      message:
        "Sandbox path must be non-empty without NUL bytes or '..' traversal segments",
    },
  )
  .describe(
    "Path inside the sandbox (prefer /tmp/..., e.g. '/tmp/app/main.py', because Providers such as InstaBox run as non-root uid=1000)",
  );
