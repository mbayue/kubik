import { McpServer } from "@modelcontextprotocol/server";
import type {
  KubikClient,
  SessionByokCredentials,
} from "@kubik-dev/sdk/remote";
import { DOCKER_NOTICE, SERVER_NAME, SERVER_VERSION } from "./constants.js";
import type { KubikMcpMode } from "./config.js";
import { registerKubikPrompts } from "./prompts.js";
import { redactSensitiveText } from "./redact.js";
import { registerKubikResources } from "./resources.js";
import { registerProviderTools } from "./tools/providers.js";
import { registerRaceTools } from "./tools/races.js";
import { registerRunTools } from "./tools/runs.js";
import { registerSessionTools } from "./tools/sessions.js";

/** Dependencies injected into each fresh `McpServer` created by `createKubikMcpServer`. */
export interface KubikMcpServerDeps {
  client: KubikClient;
  mode: KubikMcpMode;
  remoteByok?: SessionByokCredentials;
  knownSecrets?: readonly string[];
  racePollIntervalMs?: number;
}

/**
 * Create a fresh `McpServer` instance wired with all 19 Kubik tools, 4 Resources,
 * and 2 Prompts. Called once per stdio connection and once per HTTP request.
 */
export function createKubikMcpServer(deps: KubikMcpServerDeps): McpServer {
  const server = new McpServer(
    {
      name: SERVER_NAME,
      version: SERVER_VERSION,
    },
    {
      instructions: `Kubik MCP Server (${deps.mode} mode) routes ephemeral Runs, multi-Provider Races, and 1h+ stateful Sessions across Daytona, Blaxel, InstaBox, Boxd, Luxor, Modal, Vercel Sandbox, Fly.io Sprites, and opt-in Docker. ${DOCKER_NOTICE} Use /tmp/... paths inside Sessions for cross-Provider portability and close Sessions with kubik_close_session when finished.`,
    },
  );

  registerProviderTools(server, {
    client: deps.client,
    knownSecrets: deps.knownSecrets,
    remoteByok: deps.remoteByok,
  });
  registerRunTools(server, {
    client: deps.client,
    knownSecrets: deps.knownSecrets,
  });
  registerRaceTools(server, {
    client: deps.client,
    knownSecrets: deps.knownSecrets,
    racePollIntervalMs: deps.racePollIntervalMs,
  });
  registerSessionTools(server, {
    client: deps.client,
    remoteByok: deps.remoteByok,
    knownSecrets: deps.knownSecrets,
  });
  registerKubikResources(server, {
    client: deps.client,
    remoteByok: deps.remoteByok,
    knownSecrets: deps.knownSecrets,
  });
  registerKubikPrompts(server);

  return server;
}

export { redactSensitiveText, SERVER_NAME, SERVER_VERSION };
