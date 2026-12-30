// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleMcpWorkerRequest } from "./handler.ts";

const API_ORIGIN = "https://bold-caiman-375.convex.site/";

describe("kubik-mcp Cloudflare Worker handler", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("serves /health and root discovery metadata, and rejects unknown paths and unsupported /health methods", async () => {
    const healthRes = await handleMcpWorkerRequest(
      new Request("https://mcp.kubik.my.id/health", {
        headers: { Host: "mcp.kubik.my.id" },
      }),
      { apiOrigin: API_ORIGIN },
    );
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("strict-transport-security")).toBe(
      "max-age=63072000; includeSubDomains",
    );
    expect(healthRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await healthRes.json()).toMatchObject({
      service: "kubik-mcp-server",
      status: "ok",
      mode: "remote",
      transport: "streamable-http",
      endpoint: "https://mcp.kubik.my.id",
      docs: "https://kubik.my.id/docs/mcp",
    });

    const healthPreflight = await handleMcpWorkerRequest(
      new Request("https://mcp.kubik.my.id/health", {
        method: "OPTIONS",
        headers: {
          Host: "mcp.kubik.my.id",
          Origin: "https://kubik.my.id",
        },
      }),
      {
        apiOrigin: API_ORIGIN,
        allowedHosts: "mcp.kubik.my.id",
        allowedOrigins: "mcp.kubik.my.id,kubik.my.id",
      },
    );
    expect(healthPreflight.status).toBe(204);
    expect(healthPreflight.headers.get("access-control-allow-origin")).toBe(
      "https://kubik.my.id",
    );
    expect(
      healthPreflight.headers.get("access-control-allow-headers"),
    ).toContain("MCP-Method");
    expect(
      healthPreflight.headers.get("access-control-allow-headers"),
    ).toContain("Last-Event-ID");

    const discoveryRes = await handleMcpWorkerRequest(
      new Request("https://mcp.kubik.my.id/", {
        method: "GET",
        headers: { Host: "mcp.kubik.my.id", Accept: "application/json" },
      }),
      { apiOrigin: API_ORIGIN },
    );
    expect(discoveryRes.status).toBe(200);
    const discoveryJson = (await discoveryRes.json()) as Record<
      string,
      unknown
    >;
    expect(discoveryJson).toMatchObject({
      endpoint: "https://mcp.kubik.my.id",
      docs: "https://kubik.my.id/docs/mcp",
    });
    expect(discoveryJson).not.toHaveProperty("aliasEndpoint");

    const postHealth = await handleMcpWorkerRequest(
      new Request("https://mcp.kubik.my.id/health", {
        method: "POST",
        headers: { Host: "mcp.kubik.my.id" },
      }),
      { apiOrigin: API_ORIGIN },
    );
    expect(postHealth.status).toBe(405);
    expect(postHealth.headers.get("allow")).toBe("GET, HEAD, OPTIONS");

    const notFoundRes = await handleMcpWorkerRequest(
      new Request("https://mcp.kubik.my.id/unknown", {
        headers: { Host: "mcp.kubik.my.id" },
      }),
      { apiOrigin: API_ORIGIN },
    );
    expect(notFoundRes.status).toBe(404);

    const legacyAliasRes = await handleMcpWorkerRequest(
      new Request("https://mcp.kubik.my.id/mcp", {
        method: "POST",
        headers: {
          Host: "mcp.kubik.my.id",
          Authorization: "Bearer kbk_test_1",
        },
        body: "{}",
      }),
      { apiOrigin: API_ORIGIN },
    );
    expect(legacyAliasRes.status).toBe(404);
  });

  it("enforces ALLOWED_HOSTS, ALLOWED_ORIGINS, CORS preflight, and Bearer authentication", async () => {
    const evilOrigin = await handleMcpWorkerRequest(
      new Request("https://mcp.kubik.my.id/", {
        method: "POST",
        headers: {
          Host: "mcp.kubik.my.id",
          Origin: "https://evil.example",
          Authorization: "Bearer kbk_test_1",
        },
        body: "{}",
      }),
      {
        apiOrigin: API_ORIGIN,
        allowedHosts: "mcp.kubik.my.id",
        allowedOrigins: "mcp.kubik.my.id,kubik.my.id",
      },
    );
    expect(evilOrigin.status).toBe(403);

    const wrongHost = await handleMcpWorkerRequest(
      new Request("https://wrong.example/", {
        method: "POST",
        headers: {
          Host: "wrong.example",
          Authorization: "Bearer kbk_test_1",
        },
        body: "{}",
      }),
      {
        apiOrigin: API_ORIGIN,
        allowedHosts: "mcp.kubik.my.id",
        allowedOrigins: "mcp.kubik.my.id,kubik.my.id",
      },
    );
    expect(wrongHost.status).toBe(403);

    const preflight = await handleMcpWorkerRequest(
      new Request("https://mcp.kubik.my.id/", {
        method: "OPTIONS",
        headers: {
          Host: "mcp.kubik.my.id",
          Origin: "https://kubik.my.id",
        },
      }),
      {
        apiOrigin: API_ORIGIN,
        allowedHosts: "mcp.kubik.my.id",
        allowedOrigins: "mcp.kubik.my.id,kubik.my.id",
      },
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(
      "https://kubik.my.id",
    );
    expect(preflight.headers.get("vary")).toContain("Origin");

    const unauthRoot = await handleMcpWorkerRequest(
      new Request("https://mcp.kubik.my.id/", {
        method: "POST",
        headers: {
          Host: "mcp.kubik.my.id",
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      { apiOrigin: API_ORIGIN },
    );
    expect(unauthRoot.status).toBe(401);
    expect(unauthRoot.headers.get("www-authenticate")).toContain("Bearer");

    const badFormatAuth = await handleMcpWorkerRequest(
      new Request("https://mcp.kubik.my.id/", {
        method: "POST",
        headers: {
          Host: "mcp.kubik.my.id",
          Authorization: "Basic abc123",
          "Content-Type": "application/json",
        },
        body: "{}",
      }),
      { apiOrigin: API_ORIGIN },
    );
    expect(badFormatAuth.status).toBe(401);
  });

  it("serves Streamable HTTP JSON-RPC on / and /mcp with isolated per-request Bearer + BYOK forwarding and secret redaction", async () => {
    const seenAuthHeaders: Array<string | null> = [];
    const seenDaytonaByok: Array<string | null> = [];
    const dockerHeaders: string[] = [];

    const fetcherMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const headers = new Headers(init?.headers);
        seenAuthHeaders.push(headers.get("authorization"));
        seenDaytonaByok.push(headers.get("x-kubik-daytona-key"));
        headers.forEach((_, name) => {
          if (name.startsWith("x-kubik-docker-")) dockerHeaders.push(name);
        });

        if (url === "https://bold-caiman-375.convex.site/v1/providers") {
          return new Response(
            JSON.stringify({
              providers: [
                {
                  providerId: "daytona",
                  name: `Daytona ${headers.get("authorization")} https://p.example/?bl_preview_token=worker_preview_secret`,
                  kind: "cloud",
                  status: "healthy",
                  hourlyUsd: 0.08,
                  billingModel: "per_second",
                  medianBootMs: 420,
                  medianExecMs: 85,
                  activeLeases: 0,
                  inCooldown: false,
                  cooldownUntil: null,
                  consecutiveInfraFailures: 0,
                  capabilities: ["bash", "python"],
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        if (url === "https://bold-caiman-375.convex.site/v1/sessions") {
          return new Response(
            JSON.stringify({
              session: {
                _id: "sess_worker_1",
                _creationTime: 1,
                source: "sdk",
                visibility: "private",
                status: "ready",
                policyUsed: "fastest",
                pinnedProvider: "daytona",
                selectedProvider: "daytona",
                isByok: true,
                sandboxRef: "dt_worker_1",
                bootMs: 300,
                costUsd: 0,
                settledCostUsd: null,
                costSettled: false,
                failureClass: null,
                errorMessage: null,
                cancelRequestedAt: null,
                ttlSeconds: 3600,
                ttlDeadlineAt: 1_700_003_600_000,
                createdAt: 1,
                readyAt: 301,
                closedAt: null,
              },
              commands: [],
              logs: [],
              leases: [],
              nextAfterSeq: 0,
            }),
            { status: 201, headers: { "Content-Type": "application/json" } },
          );
        }

        if (
          url ===
          "https://bold-caiman-375.convex.site/v1/sessions/sess_worker_1"
        ) {
          return new Response(
            JSON.stringify({
              session: {
                _id: "sess_worker_1",
                _creationTime: 1,
                source: "sdk",
                visibility: "private",
                status: "ready",
                policyUsed: "fastest",
                pinnedProvider: "daytona",
                selectedProvider: "daytona",
                isByok: true,
                sandboxRef: "dt_worker_1",
                bootMs: 300,
                costUsd: 0,
                settledCostUsd: null,
                costSettled: false,
                failureClass: null,
                errorMessage: null,
                cancelRequestedAt: null,
                ttlSeconds: 3600,
                ttlDeadlineAt: 1_700_003_600_000,
                createdAt: 1,
                readyAt: 301,
                closedAt: null,
              },
              commands: [],
              logs: [],
              leases: [],
              nextAfterSeq: 0,
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }

        return new Response(
          JSON.stringify({
            error: { code: "not_found", message: "missing", retryable: false },
          }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        );
      },
    ) as unknown as typeof fetch;

    const callWorker = async (
      path: "/" | "/mcp",
      body: unknown,
      headers: Record<string, string>,
    ) => {
      const res = await handleMcpWorkerRequest(
        new Request(`https://mcp.kubik.my.id${path}`, {
          method: "POST",
          headers: {
            Host: "mcp.kubik.my.id",
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": "2025-11-25",
            ...headers,
          },
          body: JSON.stringify(body),
        }),
        { apiOrigin: API_ORIGIN, fetcher: fetcherMock },
      );
      return res;
    };

    const parseMcpResponse = async (res: Response): Promise<unknown> => {
      const ct = res.headers.get("content-type") ?? "";
      const raw = await res.text();
      if (ct.includes("application/json")) {
        return JSON.parse(raw);
      }
      const dataLines = raw
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trim())
        .filter((line) => line.length > 0 && line !== "[DONE]");
      const last = dataLines[dataLines.length - 1];
      if (!last) {
        throw new Error(
          `No JSON-RPC payload found in response (${ct}): ${raw}`,
        );
      }
      return JSON.parse(last);
    };

    // Initialize on root `/`
    const initRoot = await callWorker(
      "/",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "worker-test", version: "1.0.0" },
        },
      },
      { Authorization: "Bearer kbk_worker_caller_a" },
    );
    expect(initRoot.status).toBe(200);
    const initJson = (await parseMcpResponse(initRoot)) as {
      result?: { serverInfo?: { name: string } };
    };
    expect(initJson.result?.serverInfo?.name).toBe("kubik-mcp-server");

    // List tools on `/`
    const listRoot = await callWorker(
      "/",
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
      { Authorization: "Bearer kbk_worker_caller_a" },
    );
    expect(listRoot.status).toBe(200);
    const listJson = (await parseMcpResponse(listRoot)) as {
      result?: { tools?: Array<{ name: string }> };
    };
    expect(listJson.result?.tools).toHaveLength(20);
    expect(listJson.result?.tools).toContainEqual(
      expect.objectContaining({ name: "kubik_get_session_preview" }),
    );

    // Call kubik_list_providers on `/` - verifies Bearer forwarded & secret scrubbed
    const providersCall = await callWorker(
      "/",
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: {
          name: "kubik_list_providers",
          arguments: { response_format: "json" },
        },
      },
      { Authorization: "Bearer kbk_worker_caller_a" },
    );
    expect(providersCall.status).toBe(200);
    const providersBody = await providersCall.text();
    expect(providersBody).not.toContain("kbk_worker_caller_a");
    expect(providersBody).not.toContain("worker_preview_secret");
    expect(providersBody).toContain("bl_preview_token=[REDACTED]");
    expect(providersBody).toContain("[REDACTED]");

    // Caller B sends BYOK header; ensure caller A earlier had null BYOK
    const sessionCall = await callWorker(
      "/",
      {
        jsonrpc: "2.0",
        id: 4,
        method: "tools/call",
        params: {
          name: "kubik_create_session",
          arguments: { provider: "daytona", response_format: "json" },
        },
      },
      {
        Authorization: "Bearer kbk_worker_caller_b",
        "X-Kubik-Daytona-Key": "dtn_caller_b_secret",
        "X-Kubik-Docker-Host": "tcp://untrusted.invalid:2375",
        "X-Kubik-Docker-Enabled": "1",
        "X-Kubik-Docker-Image": "node:22-slim",
      },
    );
    expect(sessionCall.status).toBe(200);
    const sessionJson = (await parseMcpResponse(sessionCall)) as {
      result?: { structuredContent?: { session?: { _id: string } } };
    };
    expect(sessionJson.result?.structuredContent?.session?._id).toBe(
      "sess_worker_1",
    );

    expect(seenAuthHeaders[0]).toBe("Bearer kbk_worker_caller_a");
    expect(seenDaytonaByok[0]).toBeNull();
    expect(seenAuthHeaders[1]).toBe("Bearer kbk_worker_caller_b");
    expect(seenDaytonaByok[1]).toBe("dtn_caller_b_secret");
    expect(dockerHeaders).toEqual([]);
  });

  it("forwards X-Kubik-Luxor-Key as a secret BYOK header and advertises it in CORS preflight", async () => {
    const preflight = await handleMcpWorkerRequest(
      new Request("https://mcp.kubik.my.id/", {
        method: "OPTIONS",
        headers: {
          Host: "mcp.kubik.my.id",
          Origin: "https://kubik.my.id",
        },
      }),
      {
        apiOrigin: API_ORIGIN,
        allowedHosts: "mcp.kubik.my.id",
        allowedOrigins: "mcp.kubik.my.id,kubik.my.id",
      },
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-headers")).not.toMatch(
      /x-kubik-docker/i,
    );
    expect(preflight.headers.get("access-control-allow-headers")).toContain(
      "X-Kubik-Luxor-Key",
    );

    const seenLuxorHeaders: Array<string | null> = [];
    const fetcherMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const headers = new Headers(init?.headers);
        seenLuxorHeaders.push(headers.get("x-kubik-luxor-key"));

        if (url === "https://bold-caiman-375.convex.site/v1/sessions") {
          return new Response(
            JSON.stringify({
              session: {
                _id: "sess_worker_luxor",
                _creationTime: 1,
                source: "sdk",
                visibility: "private",
                status: "ready",
                policyUsed: "fastest",
                pinnedProvider: "luxor",
                selectedProvider: "luxor",
                isByok: true,
                sandboxRef: "lx_worker_1",
                bootMs: 300,
                costUsd: 0,
                settledCostUsd: null,
                costSettled: false,
                failureClass: null,
                errorMessage: null,
                cancelRequestedAt: null,
                ttlSeconds: 3600,
                ttlDeadlineAt: 1_700_003_600_000,
                createdAt: 1,
                readyAt: 301,
                closedAt: null,
              },
              commands: [],
              logs: [],
              leases: [],
              nextAfterSeq: 0,
            }),
            { status: 201, headers: { "Content-Type": "application/json" } },
          );
        }

        return new Response(
          JSON.stringify({
            error: { code: "not_found", message: "missing", retryable: false },
          }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        );
      },
    ) as unknown as typeof fetch;

    const res = await handleMcpWorkerRequest(
      new Request("https://mcp.kubik.my.id/", {
        method: "POST",
        headers: {
          Host: "mcp.kubik.my.id",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-11-25",
          Authorization: "Bearer kbk_worker_luxor",
          "X-Kubik-Luxor-Key": "lx_worker_secret",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "kubik_create_session",
            arguments: { provider: "luxor", response_format: "json" },
          },
        }),
      }),
      { apiOrigin: API_ORIGIN, fetcher: fetcherMock },
    );

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("sess_worker_luxor");
    expect(body).not.toContain("lx_worker_secret");
    expect(seenLuxorHeaders.length).toBeGreaterThan(0);
    expect(
      seenLuxorHeaders.every((header) => header === "lx_worker_secret"),
    ).toBe(true);
  });

  it("forwards Modal BYOK headers, redacts token ID and secret, and advertises them in CORS preflight", async () => {
    const preflight = await handleMcpWorkerRequest(
      new Request("https://mcp.kubik.my.id/", {
        method: "OPTIONS",
        headers: {
          Host: "mcp.kubik.my.id",
          Origin: "https://kubik.my.id",
        },
      }),
      {
        apiOrigin: API_ORIGIN,
        allowedHosts: "mcp.kubik.my.id",
        allowedOrigins: "mcp.kubik.my.id,kubik.my.id",
      },
    );
    expect(preflight.status).toBe(204);
    const allowHeaders = preflight.headers.get("access-control-allow-headers");
    expect(allowHeaders).toContain("X-Kubik-Modal-Token-Id");
    expect(allowHeaders).toContain("X-Kubik-Modal-Token-Secret");
    expect(allowHeaders).toContain("X-Kubik-Modal-Environment");

    const seenModalHeaders: Array<{
      id: string | null;
      secret: string | null;
      environment: string | null;
    }> = [];
    const fetcherMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.href
              : input.url;
        const headers = new Headers(init?.headers);
        seenModalHeaders.push({
          id: headers.get("x-kubik-modal-token-id"),
          secret: headers.get("x-kubik-modal-token-secret"),
          environment: headers.get("x-kubik-modal-environment"),
        });

        if (url === "https://bold-caiman-375.convex.site/v1/sessions") {
          return new Response(
            JSON.stringify({
              session: {
                _id: "sess_worker_modal",
                _creationTime: 1,
                source: "sdk",
                visibility: "private",
                status: "ready",
                policyUsed: "fastest",
                pinnedProvider: "modal",
                selectedProvider: "modal",
                isByok: true,
                sandboxRef: "sb-worker-1",
                bootMs: 300,
                costUsd: 0,
                settledCostUsd: null,
                costSettled: false,
                failureClass: null,
                errorMessage: null,
                cancelRequestedAt: null,
                ttlSeconds: 3600,
                ttlDeadlineAt: 1_700_003_600_000,
                createdAt: 1,
                readyAt: 301,
                closedAt: null,
              },
              commands: [],
              logs: [],
              leases: [],
              nextAfterSeq: 0,
            }),
            { status: 201, headers: { "Content-Type": "application/json" } },
          );
        }

        return new Response(
          JSON.stringify({
            error: {
              code: "bad_request",
              message:
                "echo raw-modal-worker-id raw-modal-worker-sec _modal_connect_token=tok_leak",
              retryable: false,
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      },
    ) as unknown as typeof fetch;

    const res = await handleMcpWorkerRequest(
      new Request("https://mcp.kubik.my.id/", {
        method: "POST",
        headers: {
          Host: "mcp.kubik.my.id",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-11-25",
          Authorization: "Bearer kbk_worker_modal",
          "X-Kubik-Modal-Token-Id": "raw-modal-worker-id",
          "X-Kubik-Modal-Token-Secret": "raw-modal-worker-sec",
          "X-Kubik-Modal-Environment": "staging",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "kubik_create_session",
            arguments: { provider: "modal", response_format: "json" },
          },
        }),
      }),
      { apiOrigin: API_ORIGIN, fetcher: fetcherMock },
    );

    expect(res.status).toBe(200);
    const body = await res.text();
    expect(body).toContain("sess_worker_modal");
    expect(body).not.toContain("raw-modal-worker-id");
    expect(body).not.toContain("raw-modal-worker-sec");
    expect(seenModalHeaders.length).toBeGreaterThan(0);
    expect(
      seenModalHeaders.every(
        (header) =>
          header.id === "raw-modal-worker-id" &&
          header.secret === "raw-modal-worker-sec" &&
          header.environment === "staging",
      ),
    ).toBe(true);
  });

  it("forwards Vercel BYOK headers, redacts the token, and advertises them in CORS preflight", async () => {
    const preflight = await handleMcpWorkerRequest(
      new Request("https://mcp.kubik.my.id/", {
        method: "OPTIONS",
        headers: {
          Host: "mcp.kubik.my.id",
          Origin: "https://kubik.my.id",
        },
      }),
      {
        apiOrigin: API_ORIGIN,
        allowedHosts: "mcp.kubik.my.id",
        allowedOrigins: "mcp.kubik.my.id,kubik.my.id",
      },
    );
    expect(preflight.status).toBe(204);
    const allowHeaders = preflight.headers.get("access-control-allow-headers");
    expect(allowHeaders).toContain("X-Kubik-Vercel-Token");
    expect(allowHeaders).toContain("X-Kubik-Vercel-Team-Id");
    expect(allowHeaders).toContain("X-Kubik-Vercel-Project-Id");

    const seenVercelHeaders: Array<Array<string | null>> = [];
    const fetcherMock = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seenVercelHeaders.push([
          headers.get("x-kubik-vercel-token"),
          headers.get("x-kubik-vercel-team-id"),
          headers.get("x-kubik-vercel-project-id"),
        ]);
        return new Response(
          JSON.stringify({
            error: {
              code: "bad_request",
              message: "echo raw-vercel-worker-token team_worker",
              retryable: false,
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      },
    ) as unknown as typeof fetch;

    const res = await handleMcpWorkerRequest(
      new Request("https://mcp.kubik.my.id/", {
        method: "POST",
        headers: {
          Host: "mcp.kubik.my.id",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-11-25",
          Authorization: "Bearer kbk_worker_vercel",
          "X-Kubik-Vercel-Token": "raw-vercel-worker-token",
          "X-Kubik-Vercel-Team-Id": "team_worker",
          "X-Kubik-Vercel-Project-Id": "prj_worker",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "kubik_create_session",
            arguments: { provider: "vercel", response_format: "json" },
          },
        }),
      }),
      { apiOrigin: API_ORIGIN, fetcher: fetcherMock },
    );

    expect(res.status).toBe(200);
    const body = await res.text();
    // The team ID is a non-secret identifier, so only the token is scrubbed.
    expect(body).toContain("echo [REDACTED] team_worker");
    expect(body).not.toContain("raw-vercel-worker-token");
    expect(seenVercelHeaders.length).toBeGreaterThan(0);
    for (const seen of seenVercelHeaders) {
      expect(seen).toEqual([
        "raw-vercel-worker-token",
        "team_worker",
        "prj_worker",
      ]);
    }
  });

  it.each([
    { provider: "sprites", header: "X-Kubik-Sprites-Key" },
    { provider: "boat", header: "X-Kubik-Boat-Key" },
    { provider: "smolmachines", header: "X-Kubik-Smolmachines-Key" },
  ])(
    "forwards the $provider BYOK header, redacts the token, and advertises it in CORS preflight",
    async ({ provider, header }) => {
      const preflight = await handleMcpWorkerRequest(
        new Request("https://mcp.kubik.my.id/", {
          method: "OPTIONS",
          headers: {
            Host: "mcp.kubik.my.id",
            Origin: "https://kubik.my.id",
          },
        }),
        {
          apiOrigin: API_ORIGIN,
          allowedHosts: "mcp.kubik.my.id",
          allowedOrigins: "mcp.kubik.my.id,kubik.my.id",
        },
      );
      expect(preflight.status).toBe(204);
      const allowHeaders = preflight.headers.get(
        "access-control-allow-headers",
      );
      expect(allowHeaders).toContain(header);

      const secret = "prefixless-worker-provider-key";
      const seenByokHeaders: Array<string | null> = [];
      const fetcherMock = vi.fn(
        async (_input: string | URL | Request, init?: RequestInit) => {
          const headers = new Headers(init?.headers);
          seenByokHeaders.push(headers.get(header));
          return new Response(
            JSON.stringify({
              error: {
                code: "bad_request",
                message: `echo ${secret}`,
                retryable: false,
              },
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          );
        },
      ) as unknown as typeof fetch;

      const res = await handleMcpWorkerRequest(
        new Request("https://mcp.kubik.my.id/", {
          method: "POST",
          headers: {
            Host: "mcp.kubik.my.id",
            "Content-Type": "application/json",
            Accept: "application/json, text/event-stream",
            "MCP-Protocol-Version": "2025-11-25",
            Authorization: "Bearer kbk_worker_provider",
            [header]: secret,
          },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "kubik_create_session",
              arguments: { provider, response_format: "json" },
            },
          }),
        }),
        { apiOrigin: API_ORIGIN, fetcher: fetcherMock },
      );

      expect(res.status).toBe(200);
      const body = await res.text();
      expect(body).toContain("echo [REDACTED]");
      expect(body).not.toContain(secret);
      expect(seenByokHeaders.length).toBeGreaterThan(0);
      for (const seen of seenByokHeaders) {
        expect(seen).toBe(secret);
      }
    },
  );

  it("forwards Archil BYOK headers, redacts the key, and advertises them in CORS preflight", async () => {
    const preflight = await handleMcpWorkerRequest(
      new Request("https://mcp.kubik.my.id/", {
        method: "OPTIONS",
        headers: {
          Host: "mcp.kubik.my.id",
          Origin: "https://kubik.my.id",
        },
      }),
      {
        apiOrigin: API_ORIGIN,
        allowedHosts: "mcp.kubik.my.id",
        allowedOrigins: "mcp.kubik.my.id,kubik.my.id",
      },
    );
    expect(preflight.status).toBe(204);
    const allowHeaders = preflight.headers.get("access-control-allow-headers");
    expect(allowHeaders).toContain("X-Kubik-Archil-Key");
    expect(allowHeaders).toContain("X-Kubik-Archil-Region");

    const seenArchilHeaders: Array<Array<string | null>> = [];
    const fetcherMock = vi.fn(
      async (_input: string | URL | Request, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        seenArchilHeaders.push([
          headers.get("x-kubik-archil-key"),
          headers.get("x-kubik-archil-region"),
        ]);
        return new Response(
          JSON.stringify({
            error: {
              code: "bad_request",
              message: "echo key-workerArchilKeyValue1 aws-us-east-1",
              retryable: false,
            },
          }),
          { status: 400, headers: { "Content-Type": "application/json" } },
        );
      },
    ) as unknown as typeof fetch;

    const res = await handleMcpWorkerRequest(
      new Request("https://mcp.kubik.my.id/", {
        method: "POST",
        headers: {
          Host: "mcp.kubik.my.id",
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "MCP-Protocol-Version": "2025-11-25",
          Authorization: "Bearer kbk_worker_archil",
          "X-Kubik-Archil-Key": "key-workerArchilKeyValue1",
          "X-Kubik-Archil-Region": "aws-us-east-1",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "kubik_create_session",
            arguments: { provider: "archil", response_format: "json" },
          },
        }),
      }),
      { apiOrigin: API_ORIGIN, fetcher: fetcherMock },
    );

    expect(res.status).toBe(200);
    const body = await res.text();
    // The region is not a credential, so it stays visible beside the scrubbed key.
    expect(body).toContain("echo [REDACTED] aws-us-east-1");
    expect(body).not.toContain("key-workerArchilKeyValue1");
    expect(seenArchilHeaders.length).toBeGreaterThan(0);
    for (const seen of seenArchilHeaders) {
      expect(seen).toEqual(["key-workerArchilKeyValue1", "aws-us-east-1"]);
    }
  });
});
