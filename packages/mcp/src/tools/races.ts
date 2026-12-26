import type { McpServer } from "@modelcontextprotocol/server";
import {
  createAbortError,
  KubikError,
  type KubikClient,
  type RaceDetail,
} from "@kubik-dev/sdk/remote";
import * as z from "zod/v4";
import {
  DEFAULT_RACE_POLL_INTERVAL_MS,
  DEFAULT_RACE_WAIT_TIMEOUT_MS,
  DOCKER_NOTICE,
} from "../constants.js";
import {
  buildToolResponse,
  executeTool,
  formatRaceCreatedMarkdown,
  formatRaceDetailResult,
} from "../formatting.js";
import { createProgressReporter } from "../progress.js";
import {
  IdempotencyKeySchema,
  ProviderIdSchema,
  ResponseFormatSchema,
  RuntimeSchema,
  RequireSchema,
  SandboxSizeSchema,
  VisibilitySchema,
} from "../schemas.js";

/** Dependencies required to register side-by-side Race tools. */
export interface RaceToolDeps {
  client: KubikClient;
  knownSecrets?: readonly string[];
  racePollIntervalMs?: number;
}

async function sleepWithAbort(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw createAbortError();
  }
  if (ms <= 0) {
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

/** Register `kubik_create_race` and `kubik_get_race` on an McpServer instance. */
export function registerRaceTools(server: McpServer, deps: RaceToolDeps): void {
  const pollIntervalMs = Math.max(
    1,
    deps.racePollIntervalMs ?? DEFAULT_RACE_POLL_INTERVAL_MS,
  );

  server.registerTool(
    "kubik_create_race",
    {
      title: "Race Providers Side-by-Side",
      description: `Launch a parallel Race executing the same command simultaneously across 2 to 4 distinct Providers to compare boot latency, execution time, cost, and output. ${DOCKER_NOTICE}

Examples:
  - Race Daytona and InstaBox -> command="uname -a", providers=["daytona", "instabox"]`,
      inputSchema: z.strictObject({
        command: z
          .string()
          .min(1)
          .describe("Command to run across all selected Provider lanes"),
        providers: z
          .array(ProviderIdSchema)
          .min(2)
          .max(4)
          .refine((items) => new Set(items).size === items.length, {
            message: "providers must contain 2 to 4 unique Provider IDs",
          })
          .describe("2 to 4 distinct Provider IDs to race side-by-side"),
        runtime: RuntimeSchema.optional().describe(
          "Execution runtime hint ('bash', 'python', or 'node')",
        ),
        size: SandboxSizeSchema.optional().describe(
          "Optional minimum Sandbox Size required for every Race lane ('small', 'medium', 'large', or 'xlarge')",
        ),
        require: RequireSchema.optional(),
        timeout_seconds: z
          .number()
          .int()
          .min(1)
          .max(3_600)
          .optional()
          .describe("Per-lane command timeout in seconds"),
        visibility: VisibilitySchema.optional().describe(
          "Optional Race visibility ('private' default or 'public')",
        ),
        wait: z
          .boolean()
          .default(true)
          .describe(
            "Wait until all Race lanes settle and return fastest/cheapest winners (default true); set false to return immediately with raceId",
          ),
        wait_timeout_ms: z
          .number()
          .int()
          .min(1_000)
          .max(3_600_000)
          .optional()
          .describe("Maximum wait timeout in milliseconds when wait=true"),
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
        const created = await deps.client.race({
          command: args.command,
          providers: args.providers,
          ...(args.runtime !== undefined ? { runtime: args.runtime } : {}),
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
          signal: ctx.mcpReq.signal,
        });

        if (!args.wait) {
          return buildToolResponse(
            args.response_format,
            created,
            formatRaceCreatedMarkdown,
            deps.knownSecrets,
          );
        }

        const progress = createProgressReporter(ctx, deps.knownSecrets);
        const deadline =
          Date.now() + (args.wait_timeout_ms ?? DEFAULT_RACE_WAIT_TIMEOUT_MS);
        let lastCompleted = -1;
        progress.report(
          `Race ${created.raceId} launched (${args.providers.length} lanes)...`,
          args.providers.length,
          0,
        );

        let detail: RaceDetail;
        while (true) {
          if (ctx.mcpReq.signal.aborted) {
            throw createAbortError();
          }
          const remainingMs = deadline - Date.now();
          if (remainingMs <= 0) {
            throw new KubikError(
              504,
              "timeout",
              `Timed out waiting for Kubik Race "${created.raceId}" completion`,
              true,
            );
          }
          const pollSignal = AbortSignal.any([
            ctx.mcpReq.signal,
            AbortSignal.timeout(remainingMs),
          ]);
          try {
            detail = await deps.client.getRace(created.raceId, {
              signal: pollSignal,
            });
          } catch (error) {
            if (pollSignal.aborted && !ctx.mcpReq.signal.aborted) {
              throw new KubikError(
                504,
                "timeout",
                `Timed out waiting for Kubik Race "${created.raceId}" completion`,
                true,
              );
            }
            throw error;
          }
          if (detail.completedCount !== lastCompleted) {
            lastCompleted = detail.completedCount;
            progress.report(
              `Race ${created.raceId}: ${detail.completedCount}/${detail.totalCount} lanes finished`,
              detail.totalCount,
              detail.completedCount,
            );
          }
          if (detail.status !== "running") {
            break;
          }
          const sleepMs = deadline - Date.now();
          if (sleepMs <= 0) {
            throw new KubikError(
              504,
              "timeout",
              `Timed out waiting for Kubik Race "${created.raceId}" completion`,
              true,
            );
          }
          await sleepWithAbort(
            Math.min(pollIntervalMs, sleepMs),
            ctx.mcpReq.signal,
          );
        }

        return formatRaceDetailResult(
          detail,
          args.response_format,
          deps.knownSecrets,
        );
      }),
  );

  server.registerTool(
    "kubik_get_race",
    {
      title: "Get Kubik Race",
      description:
        "Inspect a Race's overall status, fastest and cheapest winning Providers, and individual lane Runs/Attempts/logs.",
      inputSchema: z.strictObject({
        race_id: z
          .string()
          .min(1)
          .describe("Race ID returned by kubik_create_race"),
        response_format: ResponseFormatSchema,
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async ({ race_id, response_format }, ctx) =>
      executeTool(deps.knownSecrets, async () => {
        const detail = await deps.client.getRace(race_id, {
          signal: ctx.mcpReq.signal,
        });
        return formatRaceDetailResult(
          detail,
          response_format,
          deps.knownSecrets,
        );
      }),
  );
}
