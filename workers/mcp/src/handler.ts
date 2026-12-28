import {
  createMcpHandler,
  validateHostHeader,
  validateOriginHeader,
} from "@modelcontextprotocol/server";
import {
  createKubikMcpServer,
  redactSensitiveText,
  SERVER_NAME,
  SERVER_VERSION,
} from "@kubik-dev/mcp/server";
import {
  createRemoteKubikClient,
  type SessionByokCredentials,
} from "@kubik-dev/sdk/remote";

/** Runtime configuration for the hosted Kubik Streamable HTTP MCP Worker. */
export interface McpWorkerConfig {
  apiOrigin: string;
  allowedHosts?: string;
  allowedOrigins?: string;
  fetcher?: typeof fetch;
}

const DEFAULT_ALLOWED_HOSTS = ["mcp.kubik.my.id"];
const MAX_WORKER_REQUEST_BODY_BYTES = 6 * 1024 * 1024;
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

const CORS_ALLOWED_HEADERS = [
  "Authorization",
  "Content-Type",
  "Accept",
  "MCP-Protocol-Version",
  "Mcp-Session-Id",
  "MCP-Method",
  "MCP-Name",
  "Last-Event-ID",
  ...BYOK_HEADER_MAP.map(([, headerName]) => headerName),
].join(", ");

function parseCommaList(raw: string | undefined, fallback: string[]): string[] {
  const trimmed = raw?.trim();
  if (!trimmed) {
    return fallback;
  }
  const parsed = trimmed
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return parsed.length > 0 ? parsed : fallback;
}

function applySecurityAndCorsHeaders(
  headers: Headers,
  validatedOrigin: string | null,
): Headers {
  headers.set(
    "Strict-Transport-Security",
    "max-age=63072000; includeSubDomains",
  );
  headers.set("X-Content-Type-Options", "nosniff");
  if (!headers.has("Cache-Control")) {
    headers.set("Cache-Control", "no-store");
  }
  if (validatedOrigin) {
    headers.set("Access-Control-Allow-Origin", validatedOrigin);
    headers.append("Vary", "Origin");
  }
  return headers;
}

function jsonResponse(
  status: number,
  body: unknown,
  validatedOrigin: string | null,
  headOnly = false,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = applySecurityAndCorsHeaders(
    new Headers({
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...extraHeaders,
    }),
    validatedOrigin,
  );
  return new Response(headOnly ? null : JSON.stringify(body), {
    status,
    headers,
  });
}

function jsonErrorResponse(
  status: number,
  code: string,
  message: string,
  validatedOrigin: string | null,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse(
    status,
    {
      error: {
        code,
        message,
        retryable: false,
      },
    },
    validatedOrigin,
    false,
    extraHeaders,
  );
}

function jsonRpcForbidden(
  message: string,
  validatedOrigin: string | null,
): Response {
  return jsonResponse(
    403,
    {
      jsonrpc: "2.0",
      error: {
        code: -32_000,
        message,
      },
      id: null,
    },
    validatedOrigin,
  );
}

function unauthorizedResponse(
  description: string,
  validatedOrigin: string | null,
): Response {
  return jsonResponse(
    401,
    {
      error: "invalid_token",
      error_description: description,
    },
    validatedOrigin,
    false,
    {
      "WWW-Authenticate": `Bearer realm="${SERVER_NAME}", error="invalid_token", error_description="${description.replace(/"/g, "'")}"`,
    },
  );
}

function buildServiceMetadata() {
  return {
    service: SERVER_NAME,
    version: SERVER_VERSION,
    status: "ok",
    mode: "remote",
    transport: "streamable-http",
    endpoint: "https://mcp.kubik.my.id",
    docs: "https://kubik.my.id/docs/mcp",
  };
}

function corsPreflightResponse(
  allowMethods: string,
  validatedOrigin: string | null,
): Response {
  const headers = applySecurityAndCorsHeaders(
    new Headers({
      "Access-Control-Allow-Methods": allowMethods,
      "Access-Control-Allow-Headers": CORS_ALLOWED_HEADERS,
      "Access-Control-Max-Age": "86400",
      "Cache-Control": "no-store",
    }),
    validatedOrigin,
  );
  return new Response(null, { status: 204, headers });
}

function parseBearerToken(headerValue: string | null): {
  present: boolean;
  valid: boolean;
  token?: string;
} {
  if (!headerValue || !headerValue.trim()) {
    return { present: false, valid: false };
  }
  const match = /^Bearer\s+(\S+)$/i.exec(headerValue.trim());
  if (!match || !match[1]) {
    return { present: true, valid: false };
  }
  return { present: true, valid: true, token: match[1] };
}

function extractCallerByok(
  headers: Headers,
  callerToken: string,
): { remoteByok?: SessionByokCredentials; knownSecrets: string[] } {
  const byok: SessionByokCredentials = {};
  const secrets: string[] = [callerToken];

  for (const [field, headerName, isSecret] of BYOK_HEADER_MAP) {
    const val = headers.get(headerName)?.trim();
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

/** Handle hosted Cloudflare Worker requests for `https://mcp.kubik.my.id`. */
export async function handleMcpWorkerRequest(
  request: Request,
  config: McpWorkerConfig,
): Promise<Response> {
  const allowedHosts = parseCommaList(
    config.allowedHosts,
    DEFAULT_ALLOWED_HOSTS,
  );
  const allowedOrigins = parseCommaList(config.allowedOrigins, allowedHosts);

  const originHeader = request.headers.get("origin");
  const originValidation = validateOriginHeader(originHeader, allowedOrigins);
  if (!originValidation.ok) {
    return jsonRpcForbidden(originValidation.message, null);
  }
  const validatedOrigin =
    originHeader && originHeader.trim().length > 0 ? originHeader.trim() : null;

  const hostValidation = validateHostHeader(
    request.headers.get("host"),
    allowedHosts,
  );
  if (!hostValidation.ok) {
    return jsonRpcForbidden(hostValidation.message, validatedOrigin);
  }

  const url = new URL(request.url);
  if (url.pathname === "/health") {
    if (request.method === "OPTIONS") {
      return corsPreflightResponse("GET, HEAD, OPTIONS", validatedOrigin);
    }
    if (request.method === "GET" || request.method === "HEAD") {
      return jsonResponse(
        200,
        buildServiceMetadata(),
        validatedOrigin,
        request.method === "HEAD",
      );
    }
    return jsonErrorResponse(
      405,
      "method_not_allowed",
      "Method not allowed",
      validatedOrigin,
      { Allow: "GET, HEAD, OPTIONS" },
    );
  }

  if (url.pathname !== "/") {
    return jsonErrorResponse(
      404,
      "not_found",
      "Route not found. Connect MCP clients to /, or inspect GET /health.",
      validatedOrigin,
    );
  }

  if (request.method === "OPTIONS") {
    return corsPreflightResponse("GET, POST, DELETE, OPTIONS", validatedOrigin);
  }

  const acceptHeader = (request.headers.get("accept") ?? "").toLowerCase();
  if (
    request.method === "HEAD" ||
    (request.method === "GET" && !acceptHeader.includes("text/event-stream"))
  ) {
    return jsonResponse(
      200,
      {
        ...buildServiceMetadata(),
        auth: "Authorization: Bearer <KUBIK_API_KEY>",
      },
      validatedOrigin,
      request.method === "HEAD",
    );
  }

  const parsedAuth = parseBearerToken(request.headers.get("authorization"));
  if (!parsedAuth.valid || !parsedAuth.token) {
    return unauthorizedResponse(
      parsedAuth.present
        ? "Invalid Authorization header format, expected Bearer token"
        : "Authorization: Bearer <KUBIK_API_KEY> header is required",
      validatedOrigin,
    );
  }

  const callerToken = parsedAuth.token;
  const { remoteByok, knownSecrets } = extractCallerByok(
    request.headers,
    callerToken,
  );
  const apiOrigin = config.apiOrigin.replace(/\/+$/, "");
  const client = createRemoteKubikClient({
    baseUrl: apiOrigin,
    apiKey: callerToken,
    ...(config.fetcher ? { fetch: config.fetcher } : {}),
  });

  const handler = createMcpHandler(
    () =>
      createKubikMcpServer({
        client,
        mode: "remote",
        remoteByok,
        knownSecrets,
      }),
    {
      maxRequestBodySize: MAX_WORKER_REQUEST_BODY_BYTES,
      onerror: (error) => {
        console.error(
          JSON.stringify({
            message: "mcp worker handler error",
            method: request.method,
            path: url.pathname,
            error: redactSensitiveText(error.message, knownSecrets),
          }),
        );
      },
    },
  );

  const response = await handler.fetch(request, {
    authInfo: {
      token: callerToken,
      clientId: "kubik-worker-bearer",
      scopes: [],
    },
  });

  const responseHeaders = applySecurityAndCorsHeaders(
    new Headers(response.headers),
    validatedOrigin,
  );
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: responseHeaders,
  });
}
