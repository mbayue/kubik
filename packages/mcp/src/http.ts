import { createHash, timingSafeEqual } from "node:crypto";
import { createMcpExpressApp } from "@modelcontextprotocol/express";
import { toNodeHandler } from "@modelcontextprotocol/node";
import { createMcpHandler } from "@modelcontextprotocol/server";
import type { NextFunction, Request, Response } from "express";
import {
  createRemoteKubikClient,
  type KubikClient,
  type RemoteKubikClientOptions,
  type SessionByokCredentials,
} from "@kubik-dev/sdk/remote";
import {
  isLoopbackHost,
  normalizeBindHost,
  type McpRuntimeConfig,
} from "./config.js";
import { SERVER_NAME, SERVER_VERSION } from "./constants.js";
import { logStderr } from "./redact.js";
import { createKubikMcpServer } from "./server.js";

/** Options for constructing the Kubik Streamable HTTP Express application. */
export interface KubikHttpAppOptions {
  config: McpRuntimeConfig;
  sharedClient: KubikClient | null;
  createRemoteClient?: (options: RemoteKubikClientOptions) => KubikClient;
}

/** Minimal HTTP server handle returned by `KubikHttpAppHandler.listen`. */
export interface KubikHttpServerHandle {
  address: () =>
    string | { address: string; family: string; port: number } | null;
  close: (callback?: (err?: Error) => void) => unknown;
}

/** Structural Express/Node request handler interface exposed by `KubikHttpApp`. */
export interface KubikHttpAppHandler {
  (req: unknown, res: unknown, next?: (err?: unknown) => void): void;
  listen: (
    port: number,
    hostname: string,
    callback?: () => void,
  ) => KubikHttpServerHandle;
}

/** Return handle from `createKubikHttpApp`. */
export interface KubikHttpApp {
  app: KubikHttpAppHandler;
  close: () => Promise<void>;
}

interface ResolvedRequestContext {
  kubikClient: KubikClient;
  knownSecrets: string[];
  remoteByok?: SessionByokCredentials;
}

function attachAuthContext(
  req: Request,
  next: NextFunction,
  token: string,
  clientId: string,
  ctx: ResolvedRequestContext,
): void {
  req.auth = {
    token,
    clientId,
    scopes: [],
    extra: ctx as unknown as Record<string, unknown>,
  };
  next();
}

function timingSafeTokenEqual(provided: string, expected: string): boolean {
  const providedDigest = createHash("sha256").update(provided).digest();
  const expectedDigest = createHash("sha256").update(expected).digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

function parseBearerHeader(
  headerValue: string | undefined,
):
  | { present: false }
  | { present: true; valid: true; token: string }
  | { present: true; valid: false } {
  if (!headerValue || !headerValue.trim()) {
    return { present: false };
  }
  const match = /^Bearer\s+(\S+)$/i.exec(headerValue.trim());
  if (!match || !match[1]) {
    return { present: true, valid: false };
  }
  return { present: true, valid: true, token: match[1] };
}

const BYOK_HEADER_MAP: ReadonlyArray<
  readonly [keyof SessionByokCredentials, string, boolean]
> = [
  ["daytonaApiKey", "X-Kubik-Daytona-Key", true],
  ["blaxelApiKey", "X-Kubik-Blaxel-Key", true],
  ["blaxelWorkspace", "X-Kubik-Blaxel-Workspace", false],
  ["instaboxApiKey", "X-Kubik-Instabox-Key", true],
  ["boxdApiKey", "X-Kubik-Boxd-Key", true],
  ["boxdRegion", "X-Kubik-Boxd-Region", false],
  ["luxorApiKey", "X-Kubik-Luxor-Key", true],
  ["modalTokenId", "X-Kubik-Modal-Token-Id", true],
  ["modalTokenSecret", "X-Kubik-Modal-Token-Secret", true],
  ["modalEnvironment", "X-Kubik-Modal-Environment", false],
  ["vercelToken", "X-Kubik-Vercel-Token", true],
  ["vercelTeamId", "X-Kubik-Vercel-Team-Id", false],
  ["vercelProjectId", "X-Kubik-Vercel-Project-Id", false],
  ["spritesToken", "X-Kubik-Sprites-Key", true],
];

function extractCallerByok(req: Request): {
  remoteByok?: SessionByokCredentials;
  knownSecrets: string[];
} {
  const byok: SessionByokCredentials = {};
  const secrets: string[] = [];
  for (const [field, headerName, isSecret] of BYOK_HEADER_MAP) {
    const val = req.header(headerName)?.trim();
    if (val) {
      byok[field] = val;
      if (isSecret) {
        secrets.push(val);
      }
    }
  }
  return {
    remoteByok: Object.keys(byok).length > 0 ? byok : undefined,
    knownSecrets: secrets,
  };
}

function sendUnauthorized(res: Response, description: string): void {
  res
    .status(401)
    .set(
      "WWW-Authenticate",
      `Bearer realm="${SERVER_NAME}", error="invalid_token", error_description="${description.replace(/"/g, "'")}"`,
    )
    .json({
      error: "invalid_token",
      error_description: description,
    });
}

/**
 * Create the Streamable HTTP Express application for `@kubik-dev/mcp`.
 * Enforces Host/Origin checks, multi-tenant per-request Bearer pass-through in Remote mode,
 * optional `MCP_AUTH_TOKEN` gating, and one fresh `McpServer` per HTTP request.
 */
export function createKubikHttpApp(options: KubikHttpAppOptions): KubikHttpApp {
  const { config, sharedClient } = options;
  const remoteClientFactory =
    options.createRemoteClient ?? createRemoteKubikClient;
  const host = normalizeBindHost(config.host);
  const loopback = isLoopbackHost(host);

  if (!loopback && config.allowedHosts.length === 0) {
    throw new Error(
      `Refusing non-loopback HTTP bind (${host}) without ALLOWED_HOSTS.`,
    );
  }
  if (!loopback && config.mode === "standalone" && !config.mcpAuthToken) {
    throw new Error(
      `Refusing unauthenticated non-loopback HTTP bind (${host}) in standalone mode.`,
    );
  }

  const effectiveAllowedOrigins =
    config.allowedOrigins.length > 0
      ? config.allowedOrigins
      : config.allowedHosts.length > 0
        ? config.allowedHosts
        : undefined;

  const app = createMcpExpressApp({
    host,
    ...(config.allowedHosts.length > 0
      ? { allowedHosts: config.allowedHosts }
      : {}),
    ...(effectiveAllowedOrigins
      ? { allowedOrigins: effectiveAllowedOrigins }
      : {}),
    jsonLimit: "6mb",
  });

  app.get("/health", (_req, res) => {
    res.status(200).json({
      service: SERVER_NAME,
      version: SERVER_VERSION,
      status: "ok",
      mode: config.mode,
      transport: "http",
    });
  });

  const handler = createMcpHandler(
    ({ authInfo }) => {
      const resolved = authInfo?.extra as ResolvedRequestContext | undefined;
      if (!resolved?.kubikClient) {
        throw new Error(
          "Missing resolved Kubik client on HTTP request context",
        );
      }
      return createKubikMcpServer({
        client: resolved.kubikClient,
        mode: config.mode,
        remoteByok: resolved.remoteByok,
        knownSecrets: resolved.knownSecrets,
      });
    },
    {
      onerror: (error) => {
        logStderr(
          `MCP HTTP handler error: ${error.message}`,
          config.knownSecrets,
        );
      },
    },
  );

  const nodeHandler = toNodeHandler(handler, {
    onerror: (error) => {
      logStderr(
        `MCP HTTP transport error: ${error.message}`,
        config.knownSecrets,
      );
    },
  });

  const authenticateMcpRequest = (
    req: Request,
    res: Response,
    next: NextFunction,
  ): void => {
    const parsed = parseBearerHeader(req.headers.authorization);
    if (parsed.present && !parsed.valid) {
      sendUnauthorized(
        res,
        "Invalid Authorization header format, expected Bearer token",
      );
      return;
    }

    if (config.mcpAuthToken) {
      if (
        !parsed.present ||
        !timingSafeTokenEqual(parsed.token, config.mcpAuthToken)
      ) {
        sendUnauthorized(res, "Missing or invalid MCP_AUTH_TOKEN bearer token");
        return;
      }
      if (!sharedClient) {
        res.status(500).json({
          error: "server_error",
          error_description: "Server missing configured Kubik client",
        });
        return;
      }
      attachAuthContext(req, next, parsed.token, "mcp-auth-token", {
        kubikClient: sharedClient,
        knownSecrets: config.knownSecrets,
        ...(config.remoteByok ? { remoteByok: config.remoteByok } : {}),
      });
      return;
    }

    if (config.mode === "remote") {
      if (parsed.present) {
        const requestClient = remoteClientFactory({
          baseUrl: config.baseUrl,
          apiKey: parsed.token,
        });
        const callerByok = extractCallerByok(req);
        // Multi-tenant callers never inherit server operator BYOK secrets; only explicit request headers attach.
        attachAuthContext(req, next, parsed.token, "kubik-remote-bearer", {
          kubikClient: requestClient,
          knownSecrets: [
            ...config.knownSecrets,
            parsed.token,
            ...callerByok.knownSecrets,
          ],
          ...(callerByok.remoteByok
            ? { remoteByok: callerByok.remoteByok }
            : {}),
        });
        return;
      }
      if (loopback && sharedClient) {
        attachAuthContext(
          req,
          next,
          config.apiKey ?? "kubik-loopback-shared",
          "kubik-loopback-shared",
          {
            kubikClient: sharedClient,
            knownSecrets: config.knownSecrets,
            ...(config.remoteByok ? { remoteByok: config.remoteByok } : {}),
          },
        );
        return;
      }
      sendUnauthorized(
        res,
        "Authorization: Bearer <KUBIK_API_KEY> header is required",
      );
      return;
    }

    if (!sharedClient) {
      res.status(500).json({
        error: "server_error",
        error_description: "Server missing configured Standalone Kubik client",
      });
      return;
    }
    attachAuthContext(
      req,
      next,
      "kubik-standalone-local",
      "kubik-standalone-local",
      {
        kubikClient: sharedClient,
        knownSecrets: config.knownSecrets,
      },
    );
  };

  const handleMcpRequest = (req: Request, res: Response): void => {
    void nodeHandler(req, res, req.body);
  };

  app.all("/", authenticateMcpRequest, handleMcpRequest);

  const exposedApp: KubikHttpAppHandler = Object.assign(
    (req: unknown, res: unknown, next?: (err?: unknown) => void) => {
      app(req as Request, res as Response, next as NextFunction);
    },
    {
      listen: (port: number, hostname: string, callback?: () => void) =>
        app.listen(port, hostname, callback),
    },
  );

  return {
    app: exposedApp,
    close: () => handler.close(),
  };
}
