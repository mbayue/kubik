import {
  type McpServer,
  ProtocolError,
  ProtocolErrorCode,
  ResourceNotFoundError,
  ResourceTemplate,
} from "@modelcontextprotocol/server";
import { KubikError, type KubikClient, type SessionByokCredentials } from "@kubik-dev/sdk/remote";
import { redactDeep, redactSensitiveText } from "./redact.js";

/** Dependencies required to register read-only Kubik MCP Resources. */
export interface ResourceDeps {
  client: KubikClient;
  remoteByok?: SessionByokCredentials;
  knownSecrets?: readonly string[];
}

function requireNonEmptyParam(
  value: string | string[] | undefined,
  label: string,
): string {
  const str = Array.isArray(value) ? value[0] : value;
  const trimmed = str?.trim();
  if (!trimmed) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      `${label} must be a non-empty string`,
    );
  }
  return trimmed;
}

async function mapResourceError<T>(
  uriHref: string,
  knownSecrets: readonly string[] | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  try {
    return await fn();
  } catch (error) {
    if (error instanceof ProtocolError) {
      throw error;
    }
    if (error instanceof KubikError && error.status === 404) {
      throw new ResourceNotFoundError(uriHref);
    }
    const cleanMessage = redactSensitiveText(
      error instanceof Error ? error.message : String(error),
      knownSecrets,
    );
    throw new ProtocolError(ProtocolErrorCode.InternalError, cleanMessage);
  }
}

/** Register read-only MCP Resources (`kubik://providers`, `runs/{runId}`, `races/{raceId}`, `sessions/{sessionId}`). */
export function registerKubikResources(
  server: McpServer,
  deps: ResourceDeps,
): void {
  server.registerResource(
    "kubik-providers",
    "kubik://providers",
    {
      title: "Kubik Providers",
      description:
        "Live Provider catalog, billing rates, median boot/exec metrics, and Cooldown status",
      mimeType: "application/json",
    },
    async (uri, ctx) =>
      await mapResourceError(uri.href, deps.knownSecrets, async () => {
        const providers = await deps.client.providers({
          signal: ctx.mcpReq.signal,
        });
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(
                redactDeep({ providers }, deps.knownSecrets),
                null,
                2,
              ),
            },
          ],
        };
      }),
  );

  server.registerResource(
    "kubik-run",
    new ResourceTemplate("kubik://runs/{runId}", { list: undefined }),
    {
      title: "Kubik Run Detail",
      description: "Run lifecycle record, Attempts, Sandbox Leases, and logs",
      mimeType: "application/json",
    },
    async (uri, { runId }, ctx) =>
      await mapResourceError(uri.href, deps.knownSecrets, async () => {
        const id = requireNonEmptyParam(runId, "runId");
        const detail = await deps.client.getRun(id, {
          signal: ctx.mcpReq.signal,
        });
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(
                redactDeep(detail, deps.knownSecrets),
                null,
                2,
              ),
            },
          ],
        };
      }),
  );

  server.registerResource(
    "kubik-race",
    new ResourceTemplate("kubik://races/{raceId}", { list: undefined }),
    {
      title: "Kubik Race Detail",
      description:
        "Multi-Provider Race winner summary, lane metrics, and per-lane Run details",
      mimeType: "application/json",
    },
    async (uri, { raceId }, ctx) =>
      await mapResourceError(uri.href, deps.knownSecrets, async () => {
        const id = requireNonEmptyParam(raceId, "raceId");
        const detail = await deps.client.getRace(id, {
          signal: ctx.mcpReq.signal,
        });
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(
                redactDeep(detail, deps.knownSecrets),
                null,
                2,
              ),
            },
          ],
        };
      }),
  );

  server.registerResource(
    "kubik-session",
    new ResourceTemplate("kubik://sessions/{sessionId}", { list: undefined }),
    {
      title: "Kubik Session Detail",
      description:
        "Stateful Session state, TTL deadline, Session Commands, Sandbox Leases, and logs",
      mimeType: "application/json",
    },
    async (uri, { sessionId }, ctx) =>
      await mapResourceError(uri.href, deps.knownSecrets, async () => {
        const id = requireNonEmptyParam(sessionId, "sessionId");
        const detail = await deps.client.sessions.get(id, {
          ...(deps.remoteByok ? { byok: deps.remoteByok } : {}),
          signal: ctx.mcpReq.signal,
        });
        return {
          contents: [
            {
              uri: uri.href,
              mimeType: "application/json",
              text: JSON.stringify(
                redactDeep(detail, deps.knownSecrets),
                null,
                2,
              ),
            },
          ],
        };
      }),
  );
}
