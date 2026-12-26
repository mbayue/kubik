import type { McpServer } from "@modelcontextprotocol/server";
import type {
  KubikClient,
  SessionByokCredentials,
} from "@kubik-dev/sdk/remote";
import * as z from "zod/v4";
import { DOCKER_NOTICE, PROVIDER_IDS } from "../constants.js";
import {
  buildToolResponse,
  executeTool,
  formatPlanMarkdown,
  formatProvidersMarkdown,
  formatRoutePreviewMarkdown,
} from "../formatting.js";
import {
  ProviderIdSchema,
  RequireSchema,
  ResponseFormatSchema,
  RoutingPolicySchema,
  SandboxSizeSchema,
} from "../schemas.js";

/** Dependencies required to register Provider & Routing tools. */
export interface ProviderToolDeps {
  client: KubikClient;
  knownSecrets?: readonly string[];
  remoteByok?: SessionByokCredentials;
}

/** Register `kubik_list_providers`, `kubik_route_preview`, and `kubik_plan` on an McpServer instance. */
export function registerProviderTools(
  server: McpServer,
  deps: ProviderToolDeps,
): void {
  server.registerTool(
    "kubik_list_providers",
    {
      title: "List Kubik Providers",
      description: `List Kubik sandbox Providers available on this deployment (${PROVIDER_IDS.join(", ")}) with current health status, default and per-Sandbox-Size vCPU/memory/hourly pricing, billing model, median boot/exec latency, active Sandbox Leases, Cooldown state, and capabilities. ${DOCKER_NOTICE}

Use this before pinning a Provider, choosing a Sandbox Size, or diagnosing why a Run or Session failed with no eligible Provider.`,
      inputSchema: z.strictObject({
        response_format: ResponseFormatSchema,
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ response_format }, ctx) =>
      executeTool(deps.knownSecrets, async () => {
        const providers = await deps.client.providers({
          signal: ctx.mcpReq.signal,
        });
        return buildToolResponse(
          response_format,
          { providers },
          (data) => formatProvidersMarkdown(data.providers),
          deps.knownSecrets,
        );
      }),
  );

  server.registerTool(
    "kubik_route_preview",
    {
      title: "Preview Kubik Routing Policy",
      description: `Compute a read-only Route Preview showing which Provider Kubik's Routing Policy would select right now, along with candidate ranking, estimated cost, and expected boot latency.

Examples:
  - Preview cheapest Provider for a 5-minute workload -> policy="cheapest", expected_seconds=300
  - Preview a pinned Provider -> provider="instabox"`,
      inputSchema: z.strictObject({
        provider: ProviderIdSchema.optional().describe(
          "Optional pinned Provider override",
        ),
        policy: RoutingPolicySchema.optional().describe(
          "Optional Routing Policy override ('fastest', 'cheapest', or 'failover_chain')",
        ),
        size: SandboxSizeSchema.optional().describe(
          "Optional minimum Sandbox Size ('small', 'medium', 'large', or 'xlarge') to filter and price candidates",
        ),
        expected_seconds: z
          .number()
          .positive()
          .max(86_400)
          .optional()
          .describe(
            "Estimated execution duration in seconds for cost forecasting",
          ),
        response_format: ResponseFormatSchema,
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (
      { provider, policy, size, expected_seconds, response_format },
      ctx,
    ) =>
      executeTool(deps.knownSecrets, async () => {
        const preview = await deps.client.routePreview({
          ...(provider !== undefined ? { provider } : {}),
          ...(policy !== undefined ? { policy } : {}),
          ...(size !== undefined ? { size } : {}),
          ...(expected_seconds !== undefined
            ? { expectedSeconds: expected_seconds }
            : {}),
          signal: ctx.mcpReq.signal,
        });
        return buildToolResponse(
          response_format,
          preview,
          formatRoutePreviewMarkdown,
          deps.knownSecrets,
        );
      }),
  );

  server.registerTool(
    "kubik_plan",
    {
      title: "Plan a Kubik Run, Race or Session",
      description: `Plan where a Run, Race or Session would be placed without creating anything. Accepts the same inputs as a create (provider, policy, size, require, image and ttl_seconds for sessions) and always returns a result instead of an error: ok, a typed reason (ok, no_provider, budget_exceeded, size_unsupported, image_unsupported, capabilities_unsupported, ttl_unsupported, byok_required, all_in_cooldown), the placement, fallbacks, estimated cost, and a per-Provider walk showing why each Provider was eligible or skipped.

Use this before kubik_create_run, kubik_create_race or kubik_create_session to find out whether a request can be placed and what it would cost.

Examples:
  - Can a GPU Run be placed? -> require=["gpu"]
  - Can a 4-hour Session on a large sandbox be placed? -> kind="session", size="large", ttl_seconds=14400`,
      inputSchema: z.strictObject({
        kind: z
          .enum(["run", "race", "session"])
          .default("run")
          .describe("What to plan: 'run' (default), 'race' or 'session'"),
        provider: ProviderIdSchema.optional().describe(
          "Optional pinned Provider override",
        ),
        providers: z
          .array(ProviderIdSchema)
          .min(2)
          .max(4)
          .optional()
          .describe("2 to 4 distinct Provider IDs, required when kind='race'"),
        policy: RoutingPolicySchema.optional().describe(
          "Optional Routing Policy override",
        ),
        size: SandboxSizeSchema.optional().describe(
          "Optional minimum Sandbox Size ('small', 'medium', 'large', or 'xlarge')",
        ),
        require: RequireSchema.optional(),
        image: z
          .string()
          .min(1)
          .max(512)
          .optional()
          .describe(
            "Optional Custom Image (kind='session' only): a pinned public OCI reference with an explicit non-'latest' tag or an '@sha256:<digest>'",
          ),
        ttl_seconds: z
          .number()
          .int()
          .min(60)
          .max(86_400)
          .optional()
          .describe("Requested Session TTL in seconds (kind='session' only)"),
        expected_seconds: z
          .number()
          .positive()
          .max(86_400)
          .optional()
          .describe(
            "Estimated execution duration in seconds for cost forecasting",
          ),
        response_format: ResponseFormatSchema,
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args, ctx) =>
      executeTool(deps.knownSecrets, async () => {
        const plan = await deps.client.plan({
          kind: args.kind,
          ...(args.provider !== undefined ? { provider: args.provider } : {}),
          ...(args.providers !== undefined
            ? { providers: args.providers }
            : {}),
          ...(args.policy !== undefined ? { policy: args.policy } : {}),
          ...(args.size !== undefined ? { size: args.size } : {}),
          ...(args.require !== undefined ? { require: args.require } : {}),
          ...(args.image !== undefined ? { image: args.image } : {}),
          ...(args.ttl_seconds !== undefined
            ? { ttlSeconds: args.ttl_seconds }
            : {}),
          ...(args.expected_seconds !== undefined
            ? { expectedSeconds: args.expected_seconds }
            : {}),
          ...(args.kind === "session" && deps.remoteByok
            ? { byok: deps.remoteByok }
            : {}),
          signal: ctx.mcpReq.signal,
        });
        return buildToolResponse(
          args.response_format,
          plan,
          formatPlanMarkdown,
          deps.knownSecrets,
        );
      }),
  );
}
