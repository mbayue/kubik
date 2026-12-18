import { completable, type McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { PROVIDER_IDS, RUNTIMES } from "./constants.js";

/** Register workflow MCP Prompts for Kubik Racing and Session debugging. */
export function registerKubikPrompts(server: McpServer): void {
  server.registerPrompt(
    "kubik_race_and_recommend",
    {
      title: "Race Providers and Recommend Routing Policy",
      description:
        "Compare 2-4 healthy Providers side-by-side on a command and recommend a Routing Policy.",
      argsSchema: z.object({
        command: z.string().min(1).describe("Command to race across Providers"),
        runtime: completable(
          z.string().optional().describe("Runtime ('bash', 'python', or 'node')"),
          (value) => {
            const prefix = value ?? "";
            return RUNTIMES.filter((rt) => rt.startsWith(prefix));
          },
        ),
      }),
    },
    async ({ command, runtime }) => ({
      messages: [
        {
          role: "user" as const,
          content: {
            type: "text" as const,
            text: `Race the command below across healthy Kubik Providers and recommend a Routing Policy:

1. Call \`kubik_list_providers\` to see which Providers are healthy and not in Cooldown.
2. Call \`kubik_create_race\` with 2 to 4 healthy Providers, \`command=${JSON.stringify(command)}\`${runtime ? `, and \`runtime=${JSON.stringify(runtime)}\`` : ""}.
3. Compare boot latency, command execution duration, cost per lane, and output parity.
4. Recommend either \`fastest\`, \`cheapest\`, or a pinned Provider / \`failover_chain\` Routing Policy with concise supporting numbers.`,
          },
        },
      ],
    }),
  );

  server.registerPrompt(
    "kubik_debug_in_session",
    {
      title: "Debug Inside a Stateful Session",
      description:
        "Provision a stateful Session under /tmp/..., iterate with files and commands, and close cleanly.",
      argsSchema: z.object({
        task: z.string().min(1).describe("Debugging or verification task to perform inside the Session"),
        provider: completable(
          z
            .string()
            .optional()
            .describe("Optional Provider ID ('daytona', 'blaxel', 'instabox', 'boxd')"),
          (value) => {
            const prefix = value ?? "";
            return PROVIDER_IDS.filter((id) => id.startsWith(prefix));
          },
        ),
        ttl_seconds: z
          .string()
          .optional()
          .describe("Optional Session TTL in seconds (60..86400, default 3600)"),
      }),
    },
    async ({ task, provider, ttl_seconds }) => {
      const parsedTtl =
        ttl_seconds && /^\d+$/.test(ttl_seconds.trim())
          ? Number.parseInt(ttl_seconds.trim(), 10)
          : undefined;
      return {
        messages: [
          {
            role: "user" as const,
            content: {
              type: "text" as const,
              text: `Complete the task below inside a stateful Kubik Session:

Task: ${task}

Workflow:
1. Provision a Session via \`kubik_create_session\`${provider ? ` with \`provider=${JSON.stringify(provider)}\`` : ""}${parsedTtl !== undefined ? ` and \`ttl_seconds=${parsedTtl}\`` : ""}.
2. Store all workspace files and scripts under \`/tmp/...\` (for example \`/tmp/work\`) for cross-Provider portability.
3. Use \`kubik_write_session_file\`, \`kubik_read_session_file\`, \`kubik_exec_session\` (<=300s), or \`kubik_start_session_command\` + \`kubik_get_session_command\` (1h+ background) to iterate and verify.
4. Always close the Session via \`kubik_close_session\` when done so its Sandbox Lease is released and cost is settled.`,
            },
          },
        ],
      };
    },
  );
}
