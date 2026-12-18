/** HTTP methods supported by Kubik's /v1/* HTTP API. */
export const ALLOWED_PROXY_METHODS = new Set(["GET", "POST", "PUT", "OPTIONS"]);

/** Hop-by-hop and Cloudflare edge headers stripped before forwarding upstream. */
export const STRIPPED_REQUEST_HEADERS = [
  "host",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "cf-connecting-ip",
  "cf-ipcountry",
  "cf-ray",
  "cf-visitor",
  "cf-ew-via",
  "cdn-loop",
] as const;

function applySecurityHeaders(headers: Headers): Headers {
  headers.set(
    "Strict-Transport-Security",
    "max-age=63072000; includeSubDomains",
  );
  headers.set("X-Content-Type-Options", "nosniff");
  return headers;
}

function jsonResponse(
  status: number,
  body: unknown,
  headOnly = false,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = applySecurityHeaders(
    new Headers({
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      ...extraHeaders,
    }),
  );
  return new Response(headOnly ? null : JSON.stringify(body), {
    status,
    headers,
  });
}

function jsonError(
  status: number,
  code: string,
  message: string,
  retryable: boolean,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse(
    status,
    {
      error: {
        code,
        message,
        retryable,
      },
    },
    false,
    extraHeaders,
  );
}

/** Forward `/v1/*` requests to Convex HTTP Actions without buffering payloads. */
export async function handleApiProxyRequest(
  request: Request,
  upstreamOrigin: string,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  const origin = upstreamOrigin.replace(/\/+$/, "");
  const url = new URL(request.url);

  if (url.pathname === "/" || url.pathname === "/health") {
    if (request.method === "GET" || request.method === "HEAD") {
      return jsonResponse(
        200,
        {
          service: "kubik-api",
          status: "ok",
          docs: "https://kubik.my.id/docs/http-api",
          endpoints: "/v1/*",
        },
        request.method === "HEAD",
      );
    }
    return jsonError(405, "method_not_allowed", "Method not allowed", false, {
      Allow: "GET, HEAD",
    });
  }

  if (!url.pathname.startsWith("/v1/")) {
    return jsonError(
      404,
      "not_found",
      "Route not found. Use /v1/* endpoints.",
      false,
    );
  }

  if (!ALLOWED_PROXY_METHODS.has(request.method)) {
    return jsonError(405, "method_not_allowed", "Method not allowed", false, {
      Allow: "GET, POST, PUT, OPTIONS",
    });
  }

  const upstreamUrl = `${origin}${url.pathname}${url.search}`;
  const forwardHeaders = new Headers(request.headers);
  for (const headerName of STRIPPED_REQUEST_HEADERS) {
    forwardHeaders.delete(headerName);
  }

  const hasBody = request.method === "POST" || request.method === "PUT";
  try {
    const upstreamResponse = await fetcher(upstreamUrl, {
      method: request.method,
      headers: forwardHeaders,
      body: hasBody ? request.body : undefined,
      redirect: "manual",
    });
    const responseHeaders = applySecurityHeaders(
      new Headers(upstreamResponse.headers),
    );
    return new Response(upstreamResponse.body, {
      status: upstreamResponse.status,
      statusText: upstreamResponse.statusText,
      headers: responseHeaders,
    });
  } catch (err) {
    console.error(
      JSON.stringify({
        message: "upstream proxy failed",
        method: request.method,
        path: url.pathname,
        error: err instanceof Error ? err.message : String(err),
      }),
    );
    return jsonError(
      502,
      "upstream_unavailable",
      "Upstream Kubik API unreachable",
      true,
    );
  }
}
