import type { McpServer } from "@modelcontextprotocol/server";
import type { KubikClient } from "@kubik-dev/sdk/remote";
import * as z from "zod/v4";
import {
  buildToolResponse,
  executeTool,
  formatProvidersMarkdown,
  formatRoutePreviewMarkdown,
} from "../formatting.js";
import {
  ProviderIdSchema,
  ResponseFormatSchema,
  RoutingPolicySchema,
  SandboxSizeSchema,
} from "../schemas.js";

/** Dependencies required to register Provider & Routing tools. */
export interface ProviderToolDeps {
  client: KubikClient;
  knownSecrets?: readonly string[];
}

/** Register `kubik_list_providers` and `kubik_route_preview` on an McpServer instance. */
export function registerProviderTools(
  server: McpServer,
  deps: ProviderToolDeps,
): void {
  server.registerTool(
    "kubik_list_providers",
    {
      title: "List Kubik Providers",
      description: `List all supported Kubik cloud sandbox Providers (daytona, blaxel, instabox, boxd, luxor) with current health status, default and per-Sandbox-Size vCPU/memory/hourly pricing, billing model, median boot/exec latency, active Sandbox Leases, Cooldown state, and capabilities.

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
}
