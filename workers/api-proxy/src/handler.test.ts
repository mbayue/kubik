// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { handleApiProxyRequest } from "./handler";

const UPSTREAM_ORIGIN = "https://bold-caiman-375.convex.site/";

describe("kubik-api-proxy handler", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("serves service metadata on GET / and GET/HEAD /health", async () => {
    const rootRes = await handleApiProxyRequest(
      new Request("https://api.kubik.my.id/"),
      UPSTREAM_ORIGIN,
    );
    expect(rootRes.status).toBe(200);
    expect(rootRes.headers.get("content-type")).toBe("application/json");
    expect(rootRes.headers.get("cache-control")).toBe("no-store");
    expect(rootRes.headers.get("strict-transport-security")).toBe(
      "max-age=63072000; includeSubDomains",
    );
    expect(rootRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await rootRes.json()).toEqual({
      service: "kubik-api",
      status: "ok",
      docs: "https://kubik.my.id/docs/api",
      endpoints: "/v1/*",
    });

    const healthRes = await handleApiProxyRequest(
      new Request("https://api.kubik.my.id/health"),
      UPSTREAM_ORIGIN,
    );
    expect(healthRes.status).toBe(200);
    expect(await healthRes.json()).toEqual({
      service: "kubik-api",
      status: "ok",
      docs: "https://kubik.my.id/docs/api",
      endpoints: "/v1/*",
    });

    const headRes = await handleApiProxyRequest(
      new Request("https://api.kubik.my.id/health", { method: "HEAD" }),
      UPSTREAM_ORIGIN,
    );
    expect(headRes.status).toBe(200);
    expect(headRes.headers.get("content-type")).toBe("application/json");
    expect(await headRes.text()).toBe("");
  });

  it("rejects non-GET/HEAD on health, non-/v1 routes, and unsupported /v1 methods", async () => {
    const postHealth = await handleApiProxyRequest(
      new Request("https://api.kubik.my.id/health", { method: "POST" }),
      UPSTREAM_ORIGIN,
    );
    expect(postHealth.status).toBe(405);
    expect(postHealth.headers.get("allow")).toBe("GET, HEAD");
    expect(await postHealth.json()).toEqual({
      error: {
        code: "method_not_allowed",
        message: "Method not allowed",
        retryable: false,
      },
    });

    const unknownPath = await handleApiProxyRequest(
      new Request("https://api.kubik.my.id/other"),
      UPSTREAM_ORIGIN,
    );
    expect(unknownPath.status).toBe(404);
    expect(await unknownPath.json()).toEqual({
      error: {
        code: "not_found",
        message: "Route not found. Use /v1/* endpoints.",
        retryable: false,
      },
    });

    const deleteRun = await handleApiProxyRequest(
      new Request("https://api.kubik.my.id/v1/runs", { method: "DELETE" }),
      UPSTREAM_ORIGIN,
    );
    expect(deleteRun.status).toBe(405);
    expect(deleteRun.headers.get("allow")).toBe("GET, POST, PUT, OPTIONS");
  });

  it("forwards GET /v1/providers with auth/BYOK headers while stripping edge headers", async () => {
    const fetcherMock = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        expect(input).toBe("https://bold-caiman-375.convex.site/v1/providers");
        expect(init?.method).toBe("GET");
        expect(init?.redirect).toBe("manual");
        expect(init?.body).toBeUndefined();

        const headers = new Headers(init?.headers);
        expect(headers.get("authorization")).toBe("Bearer kbk_test_key");
        expect(headers.get("idempotency-key")).toBe("idem-123");
        expect(headers.get("x-kubik-daytona-key")).toBe("dtn_test");
        expect(headers.get("x-kubik-boxd-region")).toBe("us-east");
        expect(headers.get("host")).toBeNull();
        expect(headers.get("cf-ray")).toBeNull();
        expect(headers.get("cf-connecting-ip")).toBeNull();

        return new Response(JSON.stringify({ providers: [] }), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Access-Control-Allow-Origin": "*",
          },
        });
      },
    ) as unknown as typeof fetch;

    const req = new Request("https://api.kubik.my.id/v1/providers", {
      method: "GET",
      headers: {
        Authorization: "Bearer kbk_test_key",
        "Idempotency-Key": "idem-123",
        "X-Kubik-Daytona-Key": "dtn_test",
        "X-Kubik-Boxd-Region": "us-east",
        "CF-Ray": "abc123",
        "CF-Connecting-IP": "192.0.2.1",
      },
    });
    const res = await handleApiProxyRequest(req, UPSTREAM_ORIGIN, fetcherMock);
    expect(res.status).toBe(200);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
    expect(res.headers.get("strict-transport-security")).toBe(
      "max-age=63072000; includeSubDomains",
    );
    expect(res.headers.get("x-content-type-options")).toBe("nosniff");
    expect(await res.json()).toEqual({ providers: [] });
  });

  it("streams PUT upload body with preserved query params and forwards OPTIONS preflight", async () => {
    const putFetcher = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        expect(input).toBe(
          "https://bold-caiman-375.convex.site/v1/sessions/s1/files?path=%2Ftmp%2Fa.txt",
        );
        expect(init?.method).toBe("PUT");
        expect(init?.body).toBeDefined();
        const forwardedText = await new Response(init?.body).text();
        expect(forwardedText).toBe("binary-payload-content");
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    ) as unknown as typeof fetch;

    const putReq = new Request(
      "https://api.kubik.my.id/v1/sessions/s1/files?path=%2Ftmp%2Fa.txt",
      {
        method: "PUT",
        headers: {
          "Content-Type": "application/octet-stream",
          Authorization: "Bearer kbk_test_key",
        },
        body: "binary-payload-content",
      },
    );
    const putRes = await handleApiProxyRequest(
      putReq,
      UPSTREAM_ORIGIN,
      putFetcher,
    );
    expect(putRes.status).toBe(200);

    const optionsFetcher = vi.fn(
      async (input: string | URL | Request, init?: RequestInit) => {
        expect(input).toBe("https://bold-caiman-375.convex.site/v1/runs");
        expect(init?.method).toBe("OPTIONS");
        const headers = new Headers(init?.headers);
        expect(headers.get("origin")).toBe("https://kubik.my.id");
        expect(headers.get("access-control-request-headers")).toBe(
          "authorization, content-type",
        );
        return new Response(null, {
          status: 204,
          headers: { "Access-Control-Allow-Origin": "*" },
        });
      },
    ) as unknown as typeof fetch;

    const optReq = new Request("https://api.kubik.my.id/v1/runs", {
      method: "OPTIONS",
      headers: {
        Origin: "https://kubik.my.id",
        "Access-Control-Request-Headers": "authorization, content-type",
      },
    });
    const optRes = await handleApiProxyRequest(
      optReq,
      UPSTREAM_ORIGIN,
      optionsFetcher,
    );
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get("access-control-allow-origin")).toBe("*");
  });

  it("returns structured 502 on upstream failure without logging secrets or query strings", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const failingFetcher = vi.fn(async () => {
      throw new Error("socket hang up");
    }) as unknown as typeof fetch;

    const res = await handleApiProxyRequest(
      new Request("https://api.kubik.my.id/v1/runs?secretQuery=shouldNotLog", {
        method: "POST",
        headers: {
          Authorization: "Bearer kbk_super_secret",
          "X-Kubik-Daytona-Key": "dtn_super_secret",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ command: "echo hi" }),
      }),
      UPSTREAM_ORIGIN,
      failingFetcher,
    );

    expect(res.status).toBe(502);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(await res.json()).toEqual({
      error: {
        code: "upstream_unavailable",
        message: "Upstream Kubik API unreachable",
        retryable: true,
      },
    });
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const logged = String(errorSpy.mock.calls[0]?.[0] ?? "");
    expect(logged).toContain("socket hang up");
    expect(logged).toContain("/v1/runs");
    expect(logged).not.toContain("shouldNotLog");
    expect(logged).not.toContain("kbk_super_secret");
    expect(logged).not.toContain("dtn_super_secret");
  });
});
