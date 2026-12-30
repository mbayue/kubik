import type { McpServer } from "@modelcontextprotocol/server";
import type {
  KubikClient,
  SessionByokCredentials,
} from "@kubik-dev/sdk/remote";
import * as z from "zod/v4";
import { DOCKER_NOTICE } from "../constants.js";
import {
  buildToolResponse,
  executeTool,
  formatKillRunMarkdown,
  formatRunDetailResult,
  formatRunSubmittedMarkdown,
} from "../formatting.js";
import { createProgressReporter } from "../progress.js";
import {
  IdempotencyKeySchema,
  ProviderIdSchema,
  ResponseFormatSchema,
  RequireSchema,
  RoutingPolicySchema,
  RuntimeSchema,
  SandboxSizeSchema,
  VisibilitySchema,
} from "../schemas.js";

/** Dependencies required to register ephemeral Run tools. */
export interface RunToolDeps {
  client: KubikClient;
  /** Caller BYOK credentials; when set, Runs use only the Providers they unlock. */
  remoteByok?: SessionByokCredentials;
  knownSecrets?: readonly string[];
}

/** Register `kubik_create_run`, `kubik_get_run`, and `kubik_kill_run` on an McpServer instance. */
export function registerRunTools(server: McpServer, deps: RunToolDeps): void {
  server.registerTool(
    "kubik_create_run",
    {
      title: "Run Command in Ephemeral Sandbox",
      description: `Execute a single command in an ephemeral Run using the active Routing Policy or a pinned Provider. Each Attempt boots a fresh sandbox and tears down its Sandbox Lease upon completion. ${DOCKER_NOTICE}

With Remote BYOK credentials, the Run uses only the Providers they unlock and needs wait=true, because Kubik never stores BYOK credentials.

For multi-step stateful workspaces, persistent files under /tmp/..., or 1h+ background processes, use kubik_create_session instead.

Examples:
  - Quick Python snippet -> command="python3 -c 'print(sum(range(100)))'", runtime="python"
  - Async Run submission -> command="sleep 20 && echo done", wait=false`,
      inputSchema: z.strictObject({
        command: z
          .string()
          .min(1)
          .describe(
            "Shell or runtime command to execute inside the ephemeral sandbox",
          ),
        runtime: RuntimeSchema.optional().describe(
          "Execution runtime hint ('bash', 'python', or 'node'; defaults to 'bash')",
        ),
        provider: ProviderIdSchema.optional().describe(
          "Optional pinned Provider instead of automatic Routing Policy selection",
        ),
        policy: RoutingPolicySchema.optional().describe(
          "Optional Routing Policy override when provider is omitted",
        ),
        size: SandboxSizeSchema.optional().describe(
          "Optional minimum Sandbox Size ('small' 1 vCPU / 2 GB, 'medium' 2 / 4, 'large' 4 / 8, 'xlarge' 8 / 16; omit for Provider default)",
        ),
        require: RequireSchema.optional(),
        timeout_seconds: z
          .number()
          .int()
          .min(1)
          .max(3_600)
          .optional()
          .describe("Command execution timeout in seconds"),
        visibility: VisibilitySchema.optional().describe(
          "Optional Run visibility ('private' default or 'public')",
        ),
        wait: z
          .boolean()
          .default(true)
          .describe(
            "Wait for Run completion and return Attempts, cost, and logs (default true); set false to return immediately with runId (not available with BYOK credentials)",
          ),
        wait_timeout_ms: z
          .number()
          .int()
          .min(1_000)
          .max(3_600_000)
          .optional()
          .describe(
            "Client polling wait ceiling in milliseconds when wait=true",
          ),
        idempotency_key: IdempotencyKeySchema,
        response_format: ResponseFormatSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args, ctx) =>
      executeTool(deps.knownSecrets, async () => {
        const baseOpts = {
          command: args.command,
          ...(args.runtime !== undefined ? { runtime: args.runtime } : {}),
          ...(args.provider !== undefined ? { provider: args.provider } : {}),
          ...(args.policy !== undefined ? { policy: args.policy } : {}),
          ...(args.size !== undefined ? { size: args.size } : {}),
          ...(args.require !== undefined ? { require: args.require } : {}),
          ...(args.timeout_seconds !== undefined
            ? { timeoutSeconds: args.timeout_seconds }
            : {}),
          ...(args.visibility !== undefined
            ? { visibility: args.visibility }
            : {}),
          ...(args.idempotency_key !== undefined
            ? { idempotencyKey: args.idempotency_key }
            : {}),
          // The SDK rejects wait=false with BYOK, so a Run never falls back to shared keys.
          ...(deps.remoteByok ? { byok: deps.remoteByok } : {}),
          signal: ctx.mcpReq.signal,
        };

        if (!args.wait) {
          const submitted = await deps.client.run({
            ...baseOpts,
            wait: false,
          });
          return buildToolResponse(
            args.response_format,
            submitted,
            formatRunSubmittedMarkdown,
            deps.knownSecrets,
          );
        }

        const progress = createProgressReporter(ctx, deps.knownSecrets);
        progress.report("Submitting Kubik Run...");
        const detail = await deps.client.run({
          ...baseOpts,
          wait: true,
          ...(args.wait_timeout_ms !== undefined
            ? { waitTimeoutMs: args.wait_timeout_ms }
            : {}),
          onStdout: (chunk) =>
            progress.report(`[stream] stdout: ${chunk.slice(0, 120)}`),
          onStderr: (chunk) =>
            progress.report(`[stream] stderr: ${chunk.slice(0, 120)}`),
        });
        progress.report(`Run ${detail.run.status}`);
        return formatRunDetailResult(
          detail,
          args.response_format,
          deps.knownSecrets,
        );
      }),
  );

  server.registerTool(
    "kubik_get_run",
    {
      title: "Get Kubik Run",
      description:
        "Inspect a Run's lifecycle status, Attempts, Sandbox Leases, cost, and incremental logs (pass after_seq from a prior call to read only new log entries).",
      inputSchema: z.strictObject({
        run_id: z
          .string()
          .min(1)
          .describe("Run ID returned by kubik_create_run or kubik_create_race"),
        after_seq: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe(
            "Optional sequence cursor; return only log entries with seq > after_seq",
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
    async ({ run_id, after_seq, response_format }, ctx) =>
      executeTool(deps.knownSecrets, async () => {
        const detail = await deps.client.getRun(run_id, {
          ...(after_seq !== undefined ? { afterSeq: after_seq } : {}),
          signal: ctx.mcpReq.signal,
        });
        return formatRunDetailResult(
          detail,
          response_format,
          deps.knownSecrets,
        );
      }),
  );

  server.registerTool(
    "kubik_kill_run",
    {
      title: "Kill Kubik Run",
      description:
        "Immediately cancel a running or queued Run and tear down any active Sandbox Lease.",
      inputSchema: z.strictObject({
        run_id: z.string().min(1).describe("Run ID to terminate"),
        response_format: ResponseFormatSchema,
      }),
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ run_id, response_format }, ctx) =>
      executeTool(deps.knownSecrets, async () => {
        const res = await deps.client.kill(run_id, {
          signal: ctx.mcpReq.signal,
        });
        return buildToolResponse(
          response_format,
          res,
          formatKillRunMarkdown,
          deps.knownSecrets,
        );
      }),
  );
}
