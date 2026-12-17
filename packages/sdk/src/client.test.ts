import { describe, expect, it } from "vitest";
import {
  createKubikClient,
  type ProviderInfo,
  type RoutePreview,
} from "./index.ts";
import {
  captureKubikError,
  jsonRes,
  makeFetchMock,
  makeProvider,
} from "./testHelpers.ts";

describe("kubik-sdk createKubikClient", () => {
  it("validates baseUrl and apiKey and normalizes trailing slashes", async () => {
    expect(() =>
      createKubikClient({ baseUrl: "   ", apiKey: "kbk_test" }),
    ).toThrow();
    expect(() =>
      createKubikClient({ baseUrl: "/", apiKey: "kbk_test" }),
    ).toThrow();
    expect(() =>
      createKubikClient({ baseUrl: "https://kubik.example", apiKey: "  " }),
    ).toThrow();
    expect(() =>
      createKubikClient({ baseUrl: "http://kubik.example", apiKey: "kbk_test" }),
    ).toThrow();
    expect(() =>
      createKubikClient({
        baseUrl: "https://kubik.example?foo=bar",
        apiKey: "kbk_test",
      }),
    ).toThrow();
    expect(() =>
      createKubikClient({
        baseUrl: "https://kubik.example#frag",
        apiKey: "kbk_test",
      }),
    ).toThrow();
    expect(() =>
      createKubikClient({
        baseUrl: "https://user:pass@kubik.example",
        apiKey: "kbk_test",
      }),
    ).toThrow();

    const { fetchMock, requests } = makeFetchMock(() =>
      jsonRes({ providers: [makeProvider("blaxel")] }),
    );
    const localClient = createKubikClient({
      baseUrl: "http://127.0.0.1:8787/",
      apiKey: "kbk_local",
      fetch: fetchMock,
    });
    await localClient.providers();
    expect(requests[0].url).toBe("http://127.0.0.1:8787/v1/providers");
    expect(requests[0].redirect).toBe("error");

    const client = createKubikClient({
      baseUrl: "https://kubik.example///",
      apiKey: "kbk_secret_123",
      fetch: fetchMock,
    });

    const providers = await client.providers();
    expect(providers).toHaveLength(1);
    expect(providers[0].providerId).toBe("blaxel");

    const instaboxSample: ProviderInfo = makeProvider("instabox");
    const boxdSample: ProviderInfo = makeProvider("boxd");
    expect(instaboxSample.providerId).toBe("instabox");
    expect(boxdSample.providerId).toBe("boxd");
    expect(requests[1].url).toBe("https://kubik.example/v1/providers");
    expect(requests[1].method).toBe("GET");
    expect(requests[1].redirect).toBe("error");
    expect(requests[1].headers["authorization"]).toBe("Bearer kbk_secret_123");
    expect(requests[1].headers["content-type"]).toBeUndefined();
  });

  it("calls routePreview() with JSON body and Bearer auth", async () => {
    const preview: RoutePreview = {
      providerId: "blaxel",
      providerName: "Blaxel",
      strategy: "fastest",
      estimatedCostUsd: 0.000015,
      expectedBootMs: 120,
      expectedTotalMs: 200,
      quickFallbackMs: null,
      candidates: [
        {
          providerId: "blaxel",
          providerName: "Blaxel",
          estimatedCostUsd: 0.000015,
          expectedBootMs: 120,
          expectedTotalMs: 200,
        },
      ],
      reason: "Fastest eligible provider",
    };

    const { fetchMock, requests } = makeFetchMock(() => jsonRes(preview));
    const client = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_preview",
      fetch: fetchMock,
    });

    const defaultPreview = await client.routePreview();
    expect(defaultPreview.providerId).toBe("blaxel");
    expect(requests[0].url).toBe("https://kubik.example/v1/route-preview");
    expect(requests[0].method).toBe("POST");
    expect(requests[0].headers["authorization"]).toBe("Bearer kbk_preview");
    expect(requests[0].headers["content-type"]).toBe("application/json");
    expect(requests[0].body).toEqual({});

    await client.routePreview({
      provider: null,
      policy: "cheapest",
      expectedSeconds: 12,
    });
    expect(requests[1].body).toEqual({
      provider: null,
      policy: "cheapest",
      expectedSeconds: 12,
    });
  });

  it("maps 401 unauthorized, 404 not_found, 429 budget_exceeded/rate_limited, and non-JSON errors into KubikError", async () => {
    const responses: Response[] = [
      jsonRes(
        {
          error: {
            code: "unauthorized",
            message: "API key is invalid or revoked",
            retryable: false,
          },
        },
        401,
      ),
      jsonRes(
        {
          error: {
            code: "not_found",
            message: "Run not found",
            retryable: false,
          },
        },
        404,
      ),
      jsonRes(
        {
          error: {
            code: "budget_exceeded",
            message: "Daily shared real-provider budget reached",
            retryable: false,
            details: { retryAfterMs: 3600000 },
          },
        },
        429,
      ),
      jsonRes(
        {
          error: {
            code: "rate_limited",
            message: "Too many requests",
            retryable: true,
            details: { retryAfterMs: 1250 },
          },
        },
        429,
      ),
      new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway" }),
    ];

    let idx = 0;
    const { fetchMock } = makeFetchMock(() => responses[idx++]);
    const client = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_err",
      fetch: fetchMock,
    });

    const e401 = await captureKubikError(() => client.providers());
    expect(e401.status).toBe(401);
    expect(e401.code).toBe("unauthorized");
    expect(e401.retryable).toBe(false);
    expect(e401.retryAfterMs).toBeUndefined();

    const e404 = await captureKubikError(() => client.getRun("missing"));
    expect(e404.status).toBe(404);
    expect(e404.code).toBe("not_found");
    expect(e404.retryable).toBe(false);

    const eBudget = await captureKubikError(() =>
      client.run({ command: "echo 1", provider: "daytona" }),
    );
    expect(eBudget.status).toBe(429);
    expect(eBudget.code).toBe("budget_exceeded");
    expect(eBudget.retryable).toBe(false);
    expect(eBudget.retryAfterMs).toBe(3600000);
    expect(eBudget.details).toEqual({ retryAfterMs: 3600000 });

    const eRate = await captureKubikError(() =>
      client.run({ command: "echo 1", provider: "daytona" }),
    );
    expect(eRate.status).toBe(429);
    expect(eRate.code).toBe("rate_limited");
    expect(eRate.retryable).toBe(true);
    expect(eRate.retryAfterMs).toBe(1250);

    const ePlain = await captureKubikError(() => client.providers());
    expect(ePlain.status).toBe(502);
    expect(ePlain.code).toBe("http_error");
    expect(ePlain.retryable).toBe(true);
    expect(ePlain.message).toBe("Bad Gateway");
  });

  it("aborts hung HTTP requests after requestTimeoutMs with KubikError 504 timeout", async () => {
    const fetchMock: typeof globalThis.fetch = (_input, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () => {
            reject(new DOMException("Aborted", "AbortError"));
          },
          { once: true },
        );
      });
    };

    const client = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_abort",
      fetch: fetchMock,
      requestTimeoutMs: 15,
    });

    const err = await captureKubikError(() => client.providers());
    expect(err.status).toBe(504);
    expect(err.code).toBe("timeout");
    expect(err.retryable).toBe(true);
    expect(err.message).toBe("Kubik HTTP request timed out");
  });
});
