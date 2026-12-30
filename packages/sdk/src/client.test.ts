import { describe, expect, it, vi } from "vitest";
import {
  createKubikClient,
  DEFAULT_MAX_RETRIES,
  isAbortError,
  SANDBOX_SIZES,
  type KubikRetryEvent,
  type Plan,
  type ProviderInfo,
  type RoutePreview,
  type SandboxSize,
} from "./index.js";
import {
  SANDBOX_SIZES as REMOTE_SANDBOX_SIZES,
  type SandboxSize as RemoteSandboxSize,
} from "./remote.js";
import {
  SANDBOX_SIZES as STANDALONE_SANDBOX_SIZES,
  type SandboxSize as StandaloneSandboxSize,
} from "./standalone/index.js";
import {
  captureKubikError,
  jsonRes,
  makeFetchMock,
  makeLog,
  makeProvider,
  makeRunDetail,
  makeSessionInfo,
} from "./testHelpers.js";

describe("@kubik-dev/sdk createKubikClient", () => {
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
      createKubikClient({
        baseUrl: "http://kubik.example",
        apiKey: "kbk_test",
      }),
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
    expect(providers[0].imageKind).toBe("provider-template");
    expect(providers[0].sizeTable.sizes.medium).toMatchObject({
      vcpu: 2,
      memoryGb: 4,
    });

    const orderedSizes: readonly SandboxSize[] = SANDBOX_SIZES;
    const remoteSizes: readonly RemoteSandboxSize[] = REMOTE_SANDBOX_SIZES;
    const standaloneSizes: readonly StandaloneSandboxSize[] =
      STANDALONE_SANDBOX_SIZES;
    expect(orderedSizes).toEqual(["small", "medium", "large", "xlarge"]);
    expect(remoteSizes).toEqual(orderedSizes);
    expect(standaloneSizes).toEqual(orderedSizes);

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
      size: "large",
      expectedSeconds: 12,
    });
    expect(requests[1].body).toEqual({
      provider: null,
      policy: "cheapest",
      size: "large",
      expectedSeconds: 12,
    });
  });

  it("calls plan() with a typed body, defaults kind to run, and sends BYOK headers for runs and sessions but not races", async () => {
    const plan: Plan = {
      ok: true,
      reason: "ok",
      message: "Lowest rolling latency",
      kind: "run",
      strategy: "fastest",
      placement: {
        providerId: "instabox",
        providerName: "InstaBox",
        estimatedCostUsd: 0.00001,
        expectedBootMs: 300,
        expectedTotalMs: 400,
      },
      fallbacks: [],
      estimatedCostUsd: 0.00001,
      quickFallbackMs: null,
      walk: [
        {
          providerId: "instabox",
          providerName: "InstaBox",
          verdict: "eligible",
        },
        {
          providerId: "blaxel",
          providerName: "Blaxel",
          verdict: "skipped",
          reason: "capabilities_unsupported",
          details: { missing: ["gpu"] },
        },
      ],
    };
    const { fetchMock, requests } = makeFetchMock(() => jsonRes(plan));
    const client = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_plan",
      fetch: fetchMock,
    });

    const result = await client.plan({ require: ["gpu"], size: "large" });
    expect(result.ok).toBe(true);
    expect(result.walk[1].reason).toBe("capabilities_unsupported");
    expect(requests[0].url).toBe("https://kubik.example/v1/plan");
    expect(requests[0].method).toBe("POST");
    expect(requests[0].headers["authorization"]).toBe("Bearer kbk_plan");
    expect(requests[0].body).toEqual({
      kind: "run",
      require: ["gpu"],
      size: "large",
    });
    expect(requests[0].headers["x-kubik-daytona-key"]).toBeUndefined();

    await client.plan({
      kind: "run",
      byok: { daytonaApiKey: "dt-run-key" },
    });
    expect(requests[1].headers["x-kubik-daytona-key"]).toBe("dt-run-key");
    expect(requests[1].body).toEqual({ kind: "run" });

    await client.plan({
      kind: "session",
      ttlSeconds: 600,
      image: "oven/bun:1.2.21-debian",
      byok: { daytonaApiKey: "dt-session-key" },
    });
    expect(requests[2].headers["x-kubik-daytona-key"]).toBe("dt-session-key");
    expect(requests[2].body).toEqual({
      kind: "session",
      ttlSeconds: 600,
      image: "oven/bun:1.2.21-debian",
    });

    await client.plan();
    expect(requests[3].body).toEqual({ kind: "run" });

    await client.plan({
      kind: "race",
      providers: ["daytona", "instabox"],
      byok: { daytonaApiKey: "dt-ignored" },
    });
    expect(requests[4].headers["x-kubik-daytona-key"]).toBeUndefined();
  });

  it("run({ byok }) executes in one waiting POST, delivers logs and returns the RunDetail", async () => {
    const { fetchMock, requests } = makeFetchMock(() =>
      jsonRes({
        ...makeRunDetail(
          "succeeded",
          [makeLog(1, "stdout", "out\n"), makeLog(2, "stderr", "err\n")],
          2,
        ),
        deduplicated: false,
      }),
    );
    const client = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_test",
      fetch: fetchMock,
    });
    const stdout: string[] = [];
    const stderr: string[] = [];
    const detail = await client.run({
      command: "echo out",
      provider: "smolmachines",
      size: "xlarge",
      timeoutSeconds: 20,
      idempotencyKey: "byok-1",
      byok: { smolmachinesApiKey: " smol-caller-key " },
      onStdout: (chunk) => stdout.push(chunk),
      onStderr: (chunk) => stderr.push(chunk),
    });

    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("https://kubik.example/v1/runs");
    expect(requests[0].headers["x-kubik-smolmachines-key"]).toBe(
      "smol-caller-key",
    );
    expect(requests[0].headers["idempotency-key"]).toBe("byok-1");
    expect(requests[0].body).toEqual({
      command: "echo out",
      provider: "smolmachines",
      size: "xlarge",
      timeoutSeconds: 20,
      wait: true,
    });
    expect(stdout).toEqual(["out\n"]);
    expect(stderr).toEqual(["err\n"]);
    expect(detail.run.status).toBe("succeeded");
    expect(detail.logs).toHaveLength(2);
    expect(detail.deduplicated).toBe(false);
  });

  it("run({ byok, wait: false }) is rejected with 400 before any request", async () => {
    const { fetchMock, requests } = makeFetchMock(() => jsonRes({}));
    const client = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_test",
      fetch: fetchMock,
    });
    const error = await captureKubikError(() =>
      client.run({
        command: "echo hi",
        wait: false,
        byok: { daytonaApiKey: "dt-caller-key" },
      }),
    );
    expect(error).toMatchObject({
      status: 400,
      code: "bad_request",
      retryable: false,
    });
    expect(error.message).toContain("wait: true");
    expect(requests).toHaveLength(0);
  });

  it.each([
    { label: "an empty object", byok: {} },
    { label: "an empty key", byok: { smolmachinesApiKey: "" } },
    { label: "an undefined key", byok: { smolmachinesApiKey: undefined } },
    { label: "a partial set", byok: { blaxelApiKey: "bl-only" } },
  ])(
    "rejects $label for Runs and Run Plans before fetching",
    async ({ byok }) => {
      const { fetchMock, requests } = makeFetchMock(() => {
        throw new Error("Unexpected fetch");
      });
      const client = createKubikClient({
        baseUrl: "https://kubik.example",
        apiKey: "kbk_test",
        fetch: fetchMock,
      });

      for (const wait of [true, false]) {
        const error = await captureKubikError(() =>
          client.run({ command: "echo hi", wait, byok }),
        );
        expect(error).toMatchObject({ status: 400, code: "bad_request" });
        expect(error.message).toContain(wait ? "complete set" : "wait: true");
      }
      await expect(client.plan({ kind: "run", byok })).rejects.toMatchObject({
        status: 400,
        code: "bad_request",
      });
      expect(requests).toHaveLength(0);
    },
  );

  it.each([
    [
      "a 200 detail that is still running",
      () => ({
        ...makeRunDetail("running", [makeLog(1, "stdout", "a\n")], 1),
        deduplicated: true,
      }),
      200,
      1,
    ],
    [
      "a 202 submission",
      () => ({ runId: "run_123", status: "queued", deduplicated: true }),
      202,
      0,
    ],
  ] as const)(
    "run({ byok }) keeps polling after %s, without resending the credentials",
    async (_label, firstResponse, status, firstCursor) => {
      const { fetchMock, requests } = makeFetchMock((req) =>
        req.method === "POST"
          ? jsonRes(firstResponse(), status)
          : jsonRes(
              makeRunDetail(
                "succeeded",
                [makeLog(1, "stdout", "a\n"), makeLog(2, "stdout", "b\n")],
                2,
              ),
            ),
      );
      const client = createKubikClient({
        baseUrl: "https://kubik.example",
        apiKey: "kbk_test",
        fetch: fetchMock,
        pollIntervalMs: 1,
      });
      const stdout: string[] = [];
      const detail = await client.run({
        command: "echo hi",
        byok: { daytonaApiKey: "dt-caller-key" },
        onStdout: (chunk) => stdout.push(chunk),
      });
      expect(detail.run.status).toBe("succeeded");
      expect(detail.deduplicated).toBe(true);
      expect(stdout).toEqual(["a\n", "b\n"]);
      expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
        "POST https://kubik.example/v1/runs",
        `GET https://kubik.example/v1/runs/run_123?afterSeq=${firstCursor}`,
      ]);
      expect(requests[1].headers["x-kubik-daytona-key"]).toBeUndefined();
    },
  );

  it("run({ byok }) allows for boot plus the command instead of the default request timeout", async () => {
    vi.useFakeTimers();
    try {
      const fetchMock: typeof globalThis.fetch = (_input, init) =>
        new Promise<Response>((resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("Aborted", "AbortError")),
          );
          setTimeout(
            () => resolve(jsonRes(makeRunDetail("succeeded", [], 0))),
            150_000,
          );
        });
      const client = createKubikClient({
        baseUrl: "https://kubik.example",
        apiKey: "kbk_test",
        fetch: fetchMock,
      });
      const byok = { daytonaApiKey: "dt-caller-key" };
      const slow = client.run({
        command: "sleep 60",
        timeoutSeconds: 60,
        byok,
      });
      const capped = captureKubikError(() =>
        client.run({ command: "sleep 60", waitTimeoutMs: 5_000, byok }),
      );
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await capped).toMatchObject({ status: 504, code: "timeout" });
      await vi.advanceTimersByTimeAsync(145_000);
      expect((await slow).run.status).toBe("succeeded");
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards require on run(), race() and sessions.create(), and surfaces 422 capabilities_unsupported details", async () => {
    const details = {
      require: ["gpu"],
      providers: [{ id: "blaxel", capabilities: ["ports", "background"] }],
    };
    const { fetchMock, requests } = makeFetchMock((req) => {
      if (req.url.endsWith("/v1/runs")) {
        return jsonRes({ runId: "run_1", status: "queued" }, 202);
      }
      if (req.url.endsWith("/v1/races")) {
        return jsonRes({ raceId: "race_1", runIds: ["run_1"] }, 202);
      }
      if (req.url.endsWith("/v1/sessions")) {
        return jsonRes(
          {
            error: {
              code: "capabilities_unsupported",
              message:
                "No configured providers support required capabilities: gpu",
              retryable: false,
              details,
            },
          },
          422,
        );
      }
      return jsonRes(
        {
          session: makeSessionInfo({ _id: "sess_req" }),
          commands: [],
          logs: [],
          leases: [],
          nextAfterSeq: 0,
        },
        201,
      );
    });
    const client = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_require",
      fetch: fetchMock,
    });

    await client.run({ command: "echo 1", require: ["gpu"], wait: false });
    expect(requests[0].body).toMatchObject({ require: ["gpu"], wait: false });

    await client.run({ command: "echo 2", wait: false });
    expect(requests[1].body).not.toHaveProperty("require");

    await client.race({
      command: "echo 3",
      providers: ["blaxel", "instabox"],
      require: ["ports", "background"],
    });
    expect(requests[2].body).toMatchObject({
      require: ["ports", "background"],
    });

    const error = await captureKubikError(() =>
      client.sessions.create({ require: ["gpu"] }),
    );
    expect(requests[3].body).toMatchObject({ require: ["gpu"] });
    expect(error.status).toBe(422);
    expect(error.code).toBe("capabilities_unsupported");
    expect(error.details).toEqual(details);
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
      jsonRes(
        {
          error: {
            code: "size_unsupported",
            message: 'No configured providers support size "xlarge"',
            retryable: false,
            details: {
              size: "xlarge",
              providers: [
                { id: "daytona", sizes: ["small", "medium", "large"] },
              ],
            },
          },
        },
        422,
      ),
      new Response("Bad Gateway", { status: 502, statusText: "Bad Gateway" }),
    ];

    let idx = 0;
    const { fetchMock } = makeFetchMock(() => responses[idx++]);
    const client = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_err",
      fetch: fetchMock,
      maxRetries: 0,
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

    const eSize = await captureKubikError(() =>
      client.run({ command: "echo 1", size: "xlarge" }),
    );
    expect(eSize.status).toBe(422);
    expect(eSize.code).toBe("size_unsupported");
    expect(eSize.retryable).toBe(false);
    expect(eSize.details).toEqual({
      size: "xlarge",
      providers: [{ id: "daytona", sizes: ["small", "medium", "large"] }],
    });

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

  it("retries GET on 502/503/429 (with Retry-After header & telemetry) and network TypeError without retrying permanent errors", async () => {
    expect(DEFAULT_MAX_RETRIES).toBe(2);
    const retryEvents: KubikRetryEvent[] = [];

    let getCalls = 0;
    const { fetchMock } = makeFetchMock((req) => {
      if (req.url.endsWith("/v1/providers")) {
        getCalls += 1;
        if (getCalls === 1) {
          return new Response("Bad Gateway", {
            status: 502,
            statusText: "Bad Gateway",
          });
        }
        if (getCalls === 2) {
          return new Response(
            JSON.stringify({
              error: {
                code: "rate_limited",
                message: "Slow down",
                retryable: true,
              },
            }),
            {
              status: 429,
              headers: {
                "Content-Type": "application/json",
                "Retry-After": "0",
              },
            },
          );
        }
        return jsonRes({ providers: [makeProvider("blaxel")] });
      }
      if (req.url.endsWith("/v1/runs/missing")) {
        return jsonRes(
          {
            error: {
              code: "not_found",
              message: "Run not found",
              retryable: false,
            },
          },
          404,
        );
      }
      if (req.url.endsWith("/v1/runs/unauth")) {
        return jsonRes(
          {
            error: {
              code: "unauthorized",
              message: "Bad key",
              retryable: false,
            },
          },
          401,
        );
      }
      if (req.url.endsWith("/v1/runs/forbid")) {
        return jsonRes(
          {
            error: {
              code: "forbidden",
              message: "Forbidden",
              retryable: false,
            },
          },
          403,
        );
      }
      if (req.url.endsWith("/v1/runs/conflict")) {
        return jsonRes(
          {
            error: {
              code: "conflict",
              message: "Already closed",
              retryable: false,
            },
          },
          409,
        );
      }
      if (req.method === "POST" && req.url.endsWith("/v1/runs")) {
        return jsonRes(
          {
            error: {
              code: "budget_exceeded",
              message: "Budget hit",
              retryable: false,
            },
          },
          429,
          "Too Many Requests",
        );
      }
      return jsonRes({ ok: true });
    });

    const client = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_retry",
      fetch: fetchMock,
      maxRetries: 2,
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 5,
      onRetry: (event) => {
        retryEvents.push(event);
        if (event.attempt === 1) {
          throw new Error("Telemetry callback boom should be ignored");
        }
      },
    });

    const providers = await client.providers();
    expect(providers).toHaveLength(1);
    expect(getCalls).toBe(3);
    expect(retryEvents).toHaveLength(2);
    expect(retryEvents[0]).toMatchObject({
      method: "GET",
      path: "/v1/providers",
      attempt: 1,
      maxRetries: 2,
      status: 502,
      code: "http_error",
    });
    expect(retryEvents[1]).toMatchObject({
      method: "GET",
      path: "/v1/providers",
      attempt: 2,
      maxRetries: 2,
      delayMs: 0,
      status: 429,
      code: "rate_limited",
    });

    // Network TypeError retry recovery
    let netCalls = 0;
    const netClient = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_net",
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 5,
      fetch: async () => {
        netCalls += 1;
        if (netCalls === 1) {
          throw new TypeError("network socket hang up");
        }
        return jsonRes({ providers: [makeProvider("daytona")] });
      },
    });
    const recovered = await netClient.providers();
    expect(recovered[0].providerId).toBe("daytona");
    expect(netCalls).toBe(2);

    // Non-retryable 401/403/404/409/429(budget_exceeded) must never retry
    let permanentAttempts = 0;
    const permClient = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_perm",
      retryBaseDelayMs: 1,
      fetch: async (input, init) => {
        permanentAttempts += 1;
        return await fetchMock(input, init);
      },
    });
    await captureKubikError(() => permClient.getRun("missing"));
    await captureKubikError(() => permClient.getRun("unauth"));
    await captureKubikError(() => permClient.getRun("forbid"));
    await captureKubikError(() => permClient.getRun("conflict"));
    await captureKubikError(() =>
      permClient.run({ command: "echo no", idempotencyKey: "k-budget" }),
    );
    expect(permanentAttempts).toBe(5);

    // HTTP-date Retry-After fallback populates retryAfterMs
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-17T00:00:00.000Z"));
      const dateClient = createKubikClient({
        baseUrl: "https://kubik.example",
        apiKey: "kbk_date",
        maxRetries: 0,
        fetch: async () =>
          new Response("Rate limit", {
            status: 429,
            headers: { "Retry-After": "Thu, 17 Dec 2026 00:00:03 GMT" },
          }),
      });
      const eDate = await captureKubikError(() => dateClient.providers());
      expect(eDate.status).toBe(429);
      expect(eDate.retryAfterMs).toBe(3000);
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries idempotent POST/PUT routes, skips POST retries without idempotencyKey, never retries exec(), and handles AbortSignal across phases", async () => {
    const counts = {
      postRunNoKey: 0,
      postRunWithKey: 0,
      routePreview: 0,
      kill: 0,
      putFile: 0,
      exec: 0,
    };
    let capturedPreviewBody: unknown;

    const { fetchMock } = makeFetchMock((req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/runs")) {
        if (!req.headers["idempotency-key"]) {
          counts.postRunNoKey += 1;
          return jsonRes(
            { error: { code: "upstream", message: "503", retryable: true } },
            503,
          );
        }
        counts.postRunWithKey += 1;
        if (counts.postRunWithKey === 1) {
          return jsonRes(
            { error: { code: "upstream", message: "503", retryable: true } },
            503,
          );
        }
        return jsonRes(
          { runId: "run_idem", status: "queued", deduplicated: false },
          202,
        );
      }
      if (req.method === "POST" && req.url.endsWith("/v1/route-preview")) {
        capturedPreviewBody = req.body;
        counts.routePreview += 1;
        if (counts.routePreview === 1) {
          return jsonRes(
            { error: { code: "upstream", message: "503", retryable: true } },
            503,
          );
        }
        return jsonRes({
          providerId: "blaxel",
          providerName: "Blaxel",
          strategy: "fastest",
          estimatedCostUsd: 0.0001,
          expectedBootMs: 100,
          expectedTotalMs: 150,
          quickFallbackMs: null,
          candidates: [],
          reason: "ok",
        });
      }
      if (req.method === "POST" && req.url.endsWith("/kill")) {
        counts.kill += 1;
        if (counts.kill === 1) {
          return jsonRes(
            { error: { code: "upstream", message: "503", retryable: true } },
            503,
          );
        }
        return jsonRes({
          runId: "r1",
          status: "killed",
          alreadyTerminal: false,
        });
      }
      if (req.method === "POST" && req.url.endsWith("/v1/sessions")) {
        return jsonRes(
          {
            session: {
              _id: "s1",
              _creationTime: 1,
              source: "sdk",
              status: "ready",
              policyUsed: "fastest",
              pinnedProvider: null,
              selectedProvider: "blaxel",
              isByok: false,
              sandboxRef: "sb1",
              bootMs: 10,
              costUsd: 0,
              settledCostUsd: null,
              costSettled: false,
              failureClass: null,
              errorMessage: null,
              cancelRequestedAt: null,
              ttlSeconds: 300,
              ttlDeadlineAt: 999999,
              createdAt: 1,
              readyAt: 10,
              closedAt: null,
            },
            commands: [],
            logs: [],
            leases: [],
            nextAfterSeq: 0,
          },
          201,
        );
      }
      if (req.method === "PUT" && req.url.includes("/files?")) {
        counts.putFile += 1;
        if (counts.putFile === 1) {
          return jsonRes(
            { error: { code: "upstream", message: "503", retryable: true } },
            503,
          );
        }
        return jsonRes({ ok: true, path: "/tmp/a.txt", byteLength: 3 });
      }
      if (req.method === "POST" && req.url.endsWith("/exec")) {
        counts.exec += 1;
        return jsonRes(
          { error: { code: "upstream", message: "503", retryable: true } },
          503,
        );
      }
      return jsonRes(
        { error: { code: "not_found", message: "missing", retryable: false } },
        404,
      );
    });

    const client = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_safe",
      fetch: fetchMock,
      maxRetries: 2,
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 5,
    });

    // POST /v1/runs without idempotencyKey fails after 1 attempt
    await captureKubikError(() =>
      client.run({ command: "echo no-key", wait: false }),
    );
    expect(counts.postRunNoKey).toBe(1);

    // POST /v1/runs WITH idempotencyKey retries safely
    const sub = await client.run({
      command: "echo key",
      wait: false,
      idempotencyKey: "idem-run-1",
    });
    expect(sub.runId).toBe("run_idem");
    expect(counts.postRunWithKey).toBe(2);

    // routePreview + kill + PUT file retry safely; signal is stripped from JSON body
    const liveAc = new AbortController();
    const prev = await client.routePreview({
      policy: "fastest",
      signal: liveAc.signal,
    });
    expect(prev.providerId).toBe("blaxel");
    expect(counts.routePreview).toBe(2);
    expect(capturedPreviewBody).toEqual({ policy: "fastest" });

    expect((await client.kill("r1")).status).toBe("killed");
    expect(counts.kill).toBe(2);

    const session = await client.sessions.create();
    expect((await session.files.write("/tmp/a.txt", "abc")).ok).toBe(true);
    expect(counts.putFile).toBe(2);

    // session.exec NEVER retries even on 503
    const execErr = await captureKubikError(() => session.exec("echo hi"));
    expect(execErr.status).toBe(503);
    expect(counts.exec).toBe(1);

    // AbortSignal 1: pre-aborted makes 0 fetch calls
    const preAborted = new AbortController();
    preAborted.abort();
    let abortedCalls = 0;
    const abortClient = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_abort_sig",
      maxRetries: 2,
      retryBaseDelayMs: 100,
      fetch: async () => {
        abortedCalls += 1;
        return jsonRes({ providers: [] });
      },
    });
    const preErr = await captureKubikError(() =>
      abortClient.providers({ signal: preAborted.signal }),
    );
    expect(preErr.status).toBe(499);
    expect(preErr.code).toBe("aborted");
    expect(preErr.retryable).toBe(false);
    expect(isAbortError(preErr)).toBe(true);
    expect(abortedCalls).toBe(0);

    // AbortSignal 2: aborted mid-flight fetch rejects 499 aborted without retries
    let midFlightCalls = 0;
    const midAc = new AbortController();
    const midClient = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_mid",
      maxRetries: 2,
      retryBaseDelayMs: 5,
      fetch: (_input, init) => {
        midFlightCalls += 1;
        return new Promise((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
          setTimeout(() => midAc.abort(), 1);
        });
      },
    });
    const midErr = await captureKubikError(() =>
      midClient.providers({ signal: midAc.signal }),
    );
    expect(midErr.status).toBe(499);
    expect(midErr.code).toBe("aborted");
    expect(midFlightCalls).toBe(1);

    // AbortSignal 3: aborted during retry backoff sleep wakes immediately with 499
    const sleepAc = new AbortController();
    const sleepClient = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_sleep_abort",
      maxRetries: 2,
      retryBaseDelayMs: 5_000,
      retryMaxDelayMs: 5_000,
      fetch: async () => {
        setTimeout(() => sleepAc.abort(), 5);
        return jsonRes(
          { error: { code: "upstream", message: "503", retryable: true } },
          503,
        );
      },
    });
    const sleepErr = await captureKubikError(() =>
      sleepClient.providers({ signal: sleepAc.signal }),
    );
    expect(sleepErr.status).toBe(499);
    expect(sleepErr.code).toBe("aborted");
  });

  it("retries HTTP 408, ignores invalid/negative Retry-After headers, caps retryMaxDelayMs below default base delay, and aborts hung body reads", async () => {
    // 1. Plain HTTP 408 (text & JSON without explicit retryable) defaults to retryable: true and retries on GET
    let err408Attempts = 0;
    const { fetchMock: fetch408 } = makeFetchMock((req) => {
      if (req.url.endsWith("/v1/providers")) {
        err408Attempts += 1;
        if (err408Attempts === 1) {
          return new Response("Request Timeout", {
            status: 408,
            statusText: "Request Timeout",
          });
        }
        if (err408Attempts === 2) {
          return jsonRes(
            { error: { code: "request_timeout", message: "HTTP 408 JSON" } },
            408,
          );
        }
        return jsonRes({ providers: [makeProvider("instabox")] });
      }
      return jsonRes(
        { error: { code: "not_found", message: "missing", retryable: false } },
        404,
      );
    });
    const client408 = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_408",
      fetch: fetch408,
      retryBaseDelayMs: 1,
      retryMaxDelayMs: 5,
    });
    const prov408 = await client408.providers();
    expect(prov408[0].providerId).toBe("instabox");
    expect(err408Attempts).toBe(3);

    // 2. Invalid / negative Retry-After values leave retryAfterMs undefined
    for (const badHeader of ["-5", "garbage", "   "]) {
      const badHeaderClient = createKubikClient({
        baseUrl: "https://kubik.example",
        apiKey: "kbk_bad_ra",
        maxRetries: 0,
        fetch: async () =>
          new Response("Rate limited", {
            status: 429,
            headers: { "Retry-After": badHeader },
          }),
      });
      const errBad = await captureKubikError(() => badHeaderClient.providers());
      expect(errBad.retryAfterMs).toBeUndefined();
    }

    // 3. Explicit retryMaxDelayMs: 100 with default retryBaseDelayMs (250) caps delayMs <= 100
    const cappedDelays: number[] = [];
    let capAttempts = 0;
    const cappedClient = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_cap",
      maxRetries: 1,
      retryMaxDelayMs: 100,
      onRetry: (ev) => {
        cappedDelays.push(ev.delayMs);
      },
      fetch: async () => {
        capAttempts += 1;
        if (capAttempts === 1) {
          return jsonRes(
            {
              error: {
                code: "rate_limited",
                message: "Cap test",
                retryable: true,
                details: { retryAfterMs: 5_000 },
              },
            },
            429,
          );
        }
        return jsonRes({ providers: [] });
      },
    });
    await cappedClient.providers();
    expect(cappedDelays).toEqual([100]);

    // 4. Mid-body timeout on requestJson and mid-body caller abort on downloadBinary settle promptly
    const stalledJsonClient = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_stalled_json",
      maxRetries: 0,
      requestTimeoutMs: 15,
      fetch: async () =>
        new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
    });
    const bodyTimeoutErr = await captureKubikError(() =>
      stalledJsonClient.providers(),
    );
    expect(bodyTimeoutErr.status).toBe(504);
    expect(bodyTimeoutErr.code).toBe("timeout");

    let sessionCreated = false;
    const stalledDownloadAc = new AbortController();
    const stalledBinaryClient = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_stalled_bin",
      maxRetries: 0,
      fetch: async (input) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (!sessionCreated && url.endsWith("/v1/sessions")) {
          sessionCreated = true;
          return jsonRes(
            {
              session: {
                _id: "sess_stream_abort",
                _creationTime: 1,
                source: "sdk",
                status: "ready",
                policyUsed: "fastest",
                pinnedProvider: null,
                selectedProvider: "blaxel",
                isByok: false,
                sandboxRef: "sb_stream",
                bootMs: 10,
                costUsd: 0,
                settledCostUsd: null,
                costSettled: false,
                failureClass: null,
                errorMessage: null,
                cancelRequestedAt: null,
                ttlSeconds: 300,
                ttlDeadlineAt: 999999,
                createdAt: 1,
                readyAt: 10,
                closedAt: null,
              },
              commands: [],
              logs: [],
              leases: [],
              nextAfterSeq: 0,
            },
            201,
          );
        }
        setTimeout(() => stalledDownloadAc.abort(), 10);
        return new Response(new ReadableStream({ start() {} }), {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        });
      },
    });
    const streamSess = await stalledBinaryClient.sessions.create();
    const bodyAbortErr = await captureKubikError(() =>
      streamSess.files.read("/tmp/hung.bin", {
        signal: stalledDownloadAc.signal,
      }),
    );
    expect(isAbortError(bodyAbortErr)).toBe(true);
    expect(bodyAbortErr.status).toBe(499);
  });
});

describe("@kubik-dev/sdk remote session env and secrets", () => {
  function makeSessionDetailBody(overrides: Record<string, unknown> = {}) {
    return {
      session: makeSessionInfo({ _id: "sess_env", ...overrides }),
      commands: [],
      logs: [],
      leases: [],
      nextAfterSeq: 0,
    };
  }

  it("forwards env and secrets on sessions.create()", async () => {
    const { fetchMock, requests } = makeFetchMock(() =>
      jsonRes(makeSessionDetailBody(), 201),
    );
    const kubik = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_env",
      fetch: fetchMock,
    });

    const session = await kubik.sessions.create({
      env: { PUBLIC_VAR: "visible" },
      secrets: { API_TOKEN: "super-secret-value" },
    });
    expect(requests[0].method).toBe("POST");
    expect(requests[0].url).toBe("https://kubik.example/v1/sessions");
    expect(requests[0].body).toMatchObject({
      env: { PUBLIC_VAR: "visible" },
      secrets: { API_TOKEN: "super-secret-value" },
    });
    await session.close();
  });

  it("omits env and secrets from the create body when not provided", async () => {
    const { fetchMock, requests } = makeFetchMock(() =>
      jsonRes(makeSessionDetailBody(), 201),
    );
    const kubik = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_env",
      fetch: fetchMock,
    });
    const session = await kubik.sessions.create();
    expect(requests[0].body).not.toHaveProperty("env");
    expect(requests[0].body).not.toHaveProperty("secrets");
    await session.close();
  });

  it("rejects invalid env client-side with 400 bad_request before any network call", async () => {
    const { fetchMock, requests } = makeFetchMock(() =>
      jsonRes(makeSessionDetailBody(), 201),
    );
    const kubik = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_env",
      fetch: fetchMock,
    });

    const createErr = await captureKubikError(() =>
      kubik.sessions.create({ secrets: { LD_PRELOAD: "evil.so" } }),
    );
    expect(createErr.status).toBe(400);
    expect(createErr.code).toBe("bad_request");
    expect(createErr.message).toContain("LD_PRELOAD");
    expect(createErr.message).not.toContain("evil.so");

    const overlapErr = await captureKubikError(() =>
      kubik.sessions.create({
        env: { SHARED: "a" },
        secrets: { SHARED: "b" },
      }),
    );
    expect(overlapErr.status).toBe(400);
    expect(overlapErr.code).toBe("bad_request");
    expect(requests).toHaveLength(0);
  });

  it("forwards env and secrets on exec and startCommand, and rejects invalid input client-side", async () => {
    const { fetchMock, requests } = makeFetchMock((req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/sessions")) {
        return jsonRes(makeSessionDetailBody(), 201);
      }
      if (req.url.endsWith("/exec")) {
        return jsonRes({
          commandId: "cmd_1",
          commandNumber: 1,
          status: "succeeded",
          exitCode: 0,
          stdout: "ok",
          stderr: "",
          durationMs: 5,
          failureClass: null,
          errorMessage: null,
        });
      }
      if (req.url.endsWith("/commands")) {
        return jsonRes({
          commandId: "cmd_2",
          commandNumber: 2,
          status: "running",
          deduplicated: false,
        });
      }
      if (req.url.endsWith("/close") || req.url.endsWith("/kill")) {
        return jsonRes({
          sessionId: "sess_env",
          status: "closed",
          alreadyTerminal: false,
          costUsd: 0,
          settledCostUsd: null,
          costSettled: false,
        });
      }
      return jsonRes({ session: makeSessionInfo() });
    });
    const kubik = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_env",
      fetch: fetchMock,
    });
    const session = await kubik.sessions.create();

    await session.exec("echo hi", {
      env: { A: "1" },
      secrets: { TOKEN: "exec-secret" },
    });
    const execReq = requests.find((r) => r.url.endsWith("/exec"))!;
    expect(execReq.body).toMatchObject({
      command: "echo hi",
      env: { A: "1" },
      secrets: { TOKEN: "exec-secret" },
    });

    await session.startCommand("sleep 1", {
      secrets: { TOKEN: "cmd-secret" },
    });
    const cmdReq = requests.find((r) => r.url.endsWith("/commands"))!;
    expect(cmdReq.body).toMatchObject({
      command: "sleep 1",
      secrets: { TOKEN: "cmd-secret" },
    });
    expect(cmdReq.body).not.toHaveProperty("env");

    const before = requests.length;
    const execErr = await captureKubikError(() =>
      session.exec("echo hi", { env: { "BAD-NAME": "x" } }),
    );
    expect(execErr.status).toBe(400);
    expect(execErr.code).toBe("bad_request");
    const cmdErr = await captureKubikError(() =>
      session.startCommand("echo hi", { secrets: { KUBIK_INTERNAL: "x" } }),
    );
    expect(cmdErr.status).toBe(400);
    expect(cmdErr.code).toBe("bad_request");
    expect(requests.length).toBe(before);

    await session.close();
  });

  it("scrubs secret values from thrown KubikError messages", async () => {
    const secretValue = "super-secret-value-123";
    const { fetchMock } = makeFetchMock((req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/sessions")) {
        return jsonRes(makeSessionDetailBody(), 201);
      }
      if (req.url.endsWith("/close") || req.url.endsWith("/kill")) {
        return jsonRes({
          sessionId: "sess_env",
          status: "closed",
          alreadyTerminal: false,
          costUsd: 0,
          settledCostUsd: null,
          costSettled: false,
        });
      }
      return jsonRes(
        {
          error: {
            code: "provider_infra_error",
            message: `provider echoed the credential ${secretValue} in its failure`,
            retryable: true,
          },
        },
        503,
      );
    });
    const kubik = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_env",
      fetch: fetchMock,
    });
    const session = await kubik.sessions.create({
      secrets: { API_TOKEN: secretValue },
    });

    const err = await captureKubikError(() => session.exec("echo hi"));
    expect(err.status).toBe(503);
    expect(err.message).not.toContain(secretValue);
    expect(err.message).toContain("[REDACTED]");
    await session.close();
  });

  it("does not scrub error messages when no secrets were passed", async () => {
    const { fetchMock } = makeFetchMock((req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/sessions")) {
        return jsonRes(makeSessionDetailBody(), 201);
      }
      if (req.url.endsWith("/close") || req.url.endsWith("/kill")) {
        return jsonRes({
          sessionId: "sess_env",
          status: "closed",
          alreadyTerminal: false,
          costUsd: 0,
          settledCostUsd: null,
          costSettled: false,
        });
      }
      return jsonRes(
        {
          error: {
            code: "bad_request",
            message: "plain failure text",
            retryable: false,
          },
        },
        400,
      );
    });
    const kubik = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_env",
      fetch: fetchMock,
    });
    const session = await kubik.sessions.create();
    const err = await captureKubikError(() => session.exec("echo hi"));
    expect(err.message).toBe("plain failure text");
    await session.close();
  });
});
