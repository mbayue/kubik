import { describe, expect, it } from "vitest";
import {
  KubikError,
  createKubikClient,
  type KillRunResult,
  type ProviderInfo,
  type RaceCreated,
  type RaceDetail,
  type RoutePreview,
  type RunDetail,
  type RunLogEntry,
  type RunStatus,
  type SessionCommandDetail,
  type SessionDetail,
  type SessionInfo,
} from "./index.ts";

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  rawBody?: string | Uint8Array;
  redirect?: RequestRedirect;
}

function jsonRes(body: unknown, status = 200, statusText = ""): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { "Content-Type": "application/json" },
  });
}

function makeFetchMock(
  handler: (req: RecordedRequest) => Response | Promise<Response>,
) {
  const requests: RecordedRequest[] = [];
  const fetchMock: typeof globalThis.fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    let body: unknown;
    let rawBody: string | Uint8Array | undefined;
    if (typeof init?.body === "string") {
      rawBody = init.body;
      if (headers["content-type"]?.includes("application/json")) {
        body = JSON.parse(init.body) as unknown;
      } else {
        body = init.body;
      }
    } else if (init?.body instanceof Blob) {
      rawBody = new Uint8Array(await init.body.arrayBuffer());
      body = rawBody;
    } else if (init?.body instanceof Uint8Array) {
      rawBody = init.body;
      body = rawBody;
    }

    const recorded: RecordedRequest = {
      url,
      method,
      headers,
      body,
      rawBody,
      redirect: init?.redirect,
    };
    requests.push(recorded);
    return await handler(recorded);
  };
  return { fetchMock, requests };
}

function makeProvider(id: ProviderInfo["providerId"]): ProviderInfo {
  return {
    _id: `prov_${id}`,
    _creationTime: 1_700_000_000_000,
    providerId: id,
    name:
      id === "blaxel"
        ? "Blaxel"
        : id === "instabox"
          ? "InstaBox"
          : id === "boxd"
            ? "Boxd"
            : "Daytona",
    kind: "real",
    status: "healthy",
    billingModel: "allocated",
    hourlyUsd: 0.05,
    vcpuHourUsd: 0.03,
    gbHourUsd: 0.02,
    defaultVcpu: 1,
    defaultMemoryGb: 1,
    medianBootMs: 120,
    medianExecMs: 80,
    activeLeases: 0,
    consecutiveInfraFailures: 0,
    inCooldown: false,
    cooldownUntil: null,
    faultMode: "none",
    capabilities: ["bash", "python", "node"],
  };
}

function makeLog(
  seq: number,
  stream: RunLogEntry["stream"],
  text: string,
): RunLogEntry {
  return {
    _id: `log_${seq}`,
    _creationTime: 1_700_000_000_000 + seq,
    runId: "run_123",
    attemptId: stream === "system" ? null : "att_1",
    seq,
    stream,
    text,
    ts: 1_700_000_000_000 + seq,
  };
}

function makeRunDetail(
  status: RunStatus,
  logs: RunLogEntry[],
  nextAfterSeq: number,
): RunDetail {
  return {
    run: {
      _id: "run_123",
      _creationTime: 1_700_000_000_000,
      source: "sdk",
      command: "echo hello",
      runtime: "bash",
      policyUsed: "fastest",
      pinnedProvider: null,
      selectedProvider: "blaxel",
      raceId: null,
      isByok: false,
      status,
      bootMs: 50,
      execMs: 20,
      costUsd: 0.00001,
      exitCode: status === "succeeded" ? 0 : null,
      failureClass: null,
      errorMessage: null,
      cancelRequestedAt: null,
      ttlDeadlineAt: 1_700_000_030_000,
      createdAt: 1_700_000_000_000,
      completedAt: status === "succeeded" ? 1_700_000_000_100 : null,
    },
    attempts: [
      {
        _id: "att_1",
        _creationTime: 1_700_000_000_000,
        runId: "run_123",
        attemptNumber: 1,
        providerId: "blaxel",
        status: status === "queued" ? "booting" : status,
        bootMs: 50,
        execMs: 20,
        costUsd: 0.00001,
        exitCode: status === "succeeded" ? 0 : null,
        failureClass: null,
        errorMessage: null,
        sandboxRef: "blaxel-abc",
        startedAt: 1_700_000_000_000,
        completedAt: status === "succeeded" ? 1_700_000_000_100 : null,
      },
    ],
    logs,
    leases: [],
    nextAfterSeq,
  };
}

describe("@kubik/sdk createKubikClient", () => {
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

  it("run({ wait: false, idempotencyKey }) sends wait: false and Idempotency-Key without polling", async () => {
    const { fetchMock, requests } = makeFetchMock(() =>
      jsonRes(
        { runId: "run_async_1", status: "queued", deduplicated: false },
        202,
      ),
    );
    const client = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_async",
      fetch: fetchMock,
    });

    const submitted = await client.run({
      command: "python -c 'print(1)'",
      runtime: "python",
      provider: "blaxel",
      policy: "fastest",
      timeoutSeconds: 15,
      wait: false,
      idempotencyKey: "k1",
    });

    expect(submitted).toEqual({
      runId: "run_async_1",
      status: "queued",
      deduplicated: false,
    });
    expect(requests).toHaveLength(1);
    expect(requests[0].url).toBe("https://kubik.example/v1/runs");
    expect(requests[0].method).toBe("POST");
    expect(requests[0].headers["authorization"]).toBe("Bearer kbk_async");
    expect(requests[0].headers["content-type"]).toBe("application/json");
    expect(requests[0].headers["idempotency-key"]).toBe("k1");
    expect(requests[0].body).toEqual({
      command: "python -c 'print(1)'",
      runtime: "python",
      provider: "blaxel",
      policy: "fastest",
      timeoutSeconds: 15,
      wait: false,
    });
  });

  it("run({ onStdout, onStderr }) polls incrementally via afterSeq, delivers ordered chunks once without duplicates, and returns RunDetail", async () => {
    let pollCount = 0;
    const { fetchMock, requests } = makeFetchMock((req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/runs")) {
        return jsonRes(
          { runId: "run_123", status: "queued", deduplicated: false },
          202,
        );
      }

      pollCount += 1;
      if (pollCount === 1) {
        return jsonRes(
          makeRunDetail(
            "running",
            [
              makeLog(1, "system", "Booting sandbox"),
              makeLog(2, "stdout", "line 1\n"),
            ],
            2,
          ),
        );
      }
      if (pollCount === 2) {
        return jsonRes(
          makeRunDetail(
            "running",
            [
              // Deliberate duplicate seq=2 plus new unordered seq=4, seq=3
              makeLog(2, "stdout", "line 1\n"),
              makeLog(4, "stderr", "warn 1\n"),
              makeLog(3, "stdout", "line 2\n"),
            ],
            4,
          ),
        );
      }
      return jsonRes(
        makeRunDetail(
          "succeeded",
          [makeLog(5, "stdout", "done\n"), makeLog(6, "system", "Lease released")],
          6,
        ),
      );
    });

    const client = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_poll",
      fetch: fetchMock,
      pollIntervalMs: 1,
    });

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];

    const detail = await client.run({
      command: "echo hi",
      idempotencyKey: "idem-poll-1",
      onStdout: (chunk) => stdoutChunks.push(chunk),
      onStderr: (chunk) => stderrChunks.push(chunk),
    });

    expect(stdoutChunks).toEqual(["line 1\n", "line 2\n", "done\n"]);
    expect(stderrChunks).toEqual(["warn 1\n"]);
    expect(detail.run.status).toBe("succeeded");
    expect(detail.logs.map((entry) => entry.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(detail.nextAfterSeq).toBe(6);

    expect(requests.map((r) => `${r.method} ${r.url}`)).toEqual([
      "POST https://kubik.example/v1/runs",
      "GET https://kubik.example/v1/runs/run_123?afterSeq=0",
      "GET https://kubik.example/v1/runs/run_123?afterSeq=2",
      "GET https://kubik.example/v1/runs/run_123?afterSeq=4",
    ]);
    expect(requests[0].headers["idempotency-key"]).toBe("idem-poll-1");
    expect(requests[0].body).toEqual({
      command: "echo hi",
      wait: false,
    });
  });

  it("run() throws KubikError 504 timeout when waitTimeoutMs expires before terminal completion", async () => {
    const { fetchMock } = makeFetchMock((req) => {
      if (req.method === "POST") {
        return jsonRes(
          { runId: "run_slow", status: "queued", deduplicated: false },
          202,
        );
      }
      return jsonRes(makeRunDetail("running", [], 0));
    });

    const client = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_timeout",
      fetch: fetchMock,
      pollIntervalMs: 5,
    });

    let caught: unknown;
    try {
      await client.run({
        command: "sleep 10",
        waitTimeoutMs: 20,
      });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(KubikError);
    const err = caught as KubikError;
    expect(err.status).toBe(504);
    expect(err.code).toBe("timeout");
    expect(err.retryable).toBe(true);
    expect(err.message).toBe("Timed out waiting for Kubik run completion");
  });

  it("supports getRun(), kill(), race() with Idempotency-Key, and getRace()", async () => {
    const killResult: KillRunResult = {
      runId: "run/special",
      status: "killed",
      alreadyTerminal: false,
    };
    const raceCreated: RaceCreated = {
      raceId: "race_1",
      runIds: ["run_a", "run_b"],
      deduplicated: false,
    };
    const raceDetail: RaceDetail = {
      race: {
        _id: "race_1",
        _creationTime: 1_700_000_000_000,
        source: "sdk",
        command: "node -v",
        runtime: "node",
        presetId: "runtime-probe",
        providerIds: ["blaxel", "instabox"],
        runIds: ["run_a", "run_b"],
        createdAt: 1_700_000_000_000,
      },
      status: "completed",
      fastestRunId: "run_a",
      fastestProviderId: "blaxel",
      cheapestRunId: "run_b",
      cheapestProviderId: "instabox",
      completedCount: 2,
      totalCount: 2,
      lanes: [],
    };

    const { fetchMock, requests } = makeFetchMock((req) => {
      if (req.method === "GET" && req.url.includes("/v1/runs/")) {
        return jsonRes(makeRunDetail("succeeded", [], 0));
      }
      if (req.method === "POST" && req.url.endsWith("/kill")) {
        return jsonRes(killResult);
      }
      if (req.method === "POST" && req.url.endsWith("/v1/races")) {
        return jsonRes(raceCreated, 202);
      }
      if (req.method === "GET" && req.url.endsWith("/v1/races/race_1")) {
        return jsonRes(raceDetail);
      }
      return jsonRes({ error: { code: "not_found", message: "missing", retryable: false } }, 404);
    });

    const client = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_ops",
      fetch: fetchMock,
    });

    await client.getRun("run/special");
    await client.getRun("run/special", { afterSeq: 10 });
    const killed = await client.kill("run/special");
    const raced = await client.race({
      command: "node -v",
      runtime: "node",
      providers: ["blaxel", "instabox"],
      presetId: "runtime-probe",
      timeoutSeconds: 20,
      idempotencyKey: "race-idem-1",
    });
    const detail = await client.getRace("race_1");

    expect(killed).toEqual(killResult);
    expect(raced).toEqual(raceCreated);
    expect(detail.cheapestProviderId).toBe("instabox");

    expect(requests[0].url).toBe("https://kubik.example/v1/runs/run%2Fspecial");
    expect(requests[1].url).toBe(
      "https://kubik.example/v1/runs/run%2Fspecial?afterSeq=10",
    );
    expect(requests[2].url).toBe(
      "https://kubik.example/v1/runs/run%2Fspecial/kill",
    );
    expect(requests[2].method).toBe("POST");
    expect(requests[2].headers["content-type"]).toBeUndefined();

    expect(requests[3].url).toBe("https://kubik.example/v1/races");
    expect(requests[3].method).toBe("POST");
    expect(requests[3].headers["idempotency-key"]).toBe("race-idem-1");
    expect(requests[3].headers["content-type"]).toBe("application/json");
    expect(requests[3].body).toEqual({
      command: "node -v",
      runtime: "node",
      providers: ["blaxel", "instabox"],
      presetId: "runtime-probe",
      timeoutSeconds: 20,
    });

    expect(requests[4].url).toBe("https://kubik.example/v1/races/race_1");
    expect(requests[4].method).toBe("GET");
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

    const captureError = async (fn: () => Promise<unknown>): Promise<KubikError> => {
      try {
        await fn();
      } catch (err) {
        expect(err).toBeInstanceOf(KubikError);
        return err as KubikError;
      }
      throw new Error("Expected KubikError to be thrown");
    };

    const e401 = await captureError(() => client.providers());
    expect(e401.status).toBe(401);
    expect(e401.code).toBe("unauthorized");
    expect(e401.retryable).toBe(false);
    expect(e401.retryAfterMs).toBeUndefined();

    const e404 = await captureError(() => client.getRun("missing"));
    expect(e404.status).toBe(404);
    expect(e404.code).toBe("not_found");
    expect(e404.retryable).toBe(false);

    const eBudget = await captureError(() =>
      client.run({ command: "echo 1", provider: "daytona" }),
    );
    expect(eBudget.status).toBe(429);
    expect(eBudget.code).toBe("budget_exceeded");
    expect(eBudget.retryable).toBe(false);
    expect(eBudget.retryAfterMs).toBe(3600000);
    expect(eBudget.details).toEqual({ retryAfterMs: 3600000 });

    const eRate = await captureError(() =>
      client.run({ command: "echo 1", provider: "daytona" }),
    );
    expect(eRate.status).toBe(429);
    expect(eRate.code).toBe("rate_limited");
    expect(eRate.retryable).toBe(true);
    expect(eRate.retryAfterMs).toBe(1250);

    const ePlain = await captureError(() => client.providers());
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

    let caught: unknown;
    try {
      await client.providers();
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(KubikError);
    expect((caught as KubikError).status).toBe(504);
    expect((caught as KubikError).code).toBe("timeout");
    expect((caught as KubikError).retryable).toBe(true);
  });

  it("supports kubik.sessions lifecycle, await using auto-close (even on error), and 404/409 dispose safety", async () => {
    const baseSession: SessionInfo = {
      _id: "sess_sdk_1",
      _creationTime: 1_700_000_000_000,
      source: "sdk",
      status: "ready",
      policyUsed: "pinned:instabox",
      pinnedProvider: "instabox",
      selectedProvider: "instabox",
      isByok: true,
      sandboxRef: "m_ib_sdk_1",
      bootMs: 420,
      costUsd: 0,
      settledCostUsd: null,
      costSettled: false,
      failureClass: null,
      errorMessage: null,
      cancelRequestedAt: null,
      ttlSeconds: 3600,
      ttlDeadlineAt: 1_700_003_600_000,
      createdAt: 1_700_000_000_000,
      readyAt: 1_700_000_000_420,
      closedAt: null,
    };

    let closeMode: "ok" | "conflict409" = "ok";
    const { fetchMock, requests } = makeFetchMock((req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/sessions")) {
        const detail: SessionDetail = {
          session: baseSession,
          commands: [],
          logs: [],
          leases: [],
          nextAfterSeq: 0,
          deduplicated: false,
        };
        return jsonRes(detail, 201);
      }
      if (req.method === "POST" && req.url.endsWith("/exec")) {
        return jsonRes({
          commandId: "cmd_1",
          commandNumber: 1,
          status: "succeeded",
          exitCode: 0,
          stdout: "hello workspace\n",
          stderr: "",
          durationMs: 12,
          failureClass: null,
          errorMessage: null,
        });
      }
      if (req.method === "POST" && req.url.endsWith("/renew")) {
        return jsonRes({
          sessionId: "sess_sdk_1",
          ttlSeconds: 7200,
          ttlDeadlineAt: 1_700_007_200_000,
          providerRenewed: true,
        });
      }
      if (req.method === "POST" && req.url.endsWith("/close")) {
        if (closeMode === "conflict409") {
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
        return jsonRes({
          sessionId: "sess_sdk_1",
          status: "closed",
          alreadyTerminal: false,
          costUsd: 0.017,
          settledCostUsd: 0.017,
          costSettled: true,
        });
      }
      if (req.method === "GET" && req.url.endsWith("/v1/sessions?limit=5")) {
        return jsonRes({ sessions: [baseSession] });
      }
      if (req.method === "GET" && req.url.endsWith("/v1/sessions/sess_sdk_1")) {
        return jsonRes({
          session: { ...baseSession, bootMs: 430 },
          commands: [],
          logs: [],
          leases: [],
          nextAfterSeq: 1,
        });
      }
      if (req.method === "POST" && req.url.endsWith("/kill")) {
        return jsonRes({
          sessionId: "sess_sdk_1",
          status: "killed",
          alreadyTerminal: false,
          costUsd: 0.004,
          settledCostUsd: null,
          costSettled: false,
        });
      }
      return jsonRes({ error: { code: "not_found", message: "Unexpected", retryable: false } }, 404);
    });

    const kubik = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_sess",
      fetch: fetchMock,
    });

    // Normal scope exit triggers close with BYOK headers
    {
      await using session = await kubik.sessions.create({
        provider: "instabox",
        ttlSeconds: 3600,
        idempotencyKey: "create-idem-1",
        byok: { instaboxApiKey: "ibk_local_only" },
      });
      expect(session.id).toBe("sess_sdk_1");
      const execRes = await session.exec("echo hi workspace", { cwd: "/app" });
      expect(execRes.stdout).toBe("hello workspace\n");
      const renewed = await session.renewTtl(7200);
      expect(renewed.ttlSeconds).toBe(7200);
      expect(session.info.ttlSeconds).toBe(7200);
    }

    const closeReqs = requests.filter((r) => r.url.endsWith("/close"));
    expect(closeReqs).toHaveLength(1);
    expect(closeReqs[0].headers["x-kubik-instabox-key"]).toBe("ibk_local_only");
    expect(requests[0].headers["idempotency-key"]).toBe("create-idem-1");

    // Thrown exception inside block STILL calls close(), and swallows 409/404 cleanly
    closeMode = "conflict409";
    await expect(
      (async () => {
        await using session = await kubik.sessions.attach("sess_sdk_1");
        await session.refresh();
        expect(session.info.bootMs).toBe(430);
        throw new Error("Simulated user failure inside session");
      })(),
    ).rejects.toThrow("Simulated user failure inside session");

    expect(requests.filter((r) => r.url.endsWith("/close"))).toHaveLength(2);

    const listed = await kubik.sessions.list({ limit: 5 });
    expect(listed).toHaveLength(1);

    const killed = await kubik.sessions.kill("sess_sdk_1");
    expect(killed.status).toBe("killed");
  });

  it("streams detached SessionCommandHandle.wait incrementally without duplicate chunks, transfers files/archives, and maps 403/413/429 errors", async () => {
    let pollIdx = 0;
    const pollReplies: SessionCommandDetail[] = [
      {
        command: {
          _id: "cmd_det_1",
          _creationTime: 1_700_000_000_000,
          sessionId: "sess_det_1",
          commandNumber: 1,
          mode: "detached",
          command: "npm run e2e",
          runtime: "bash",
          status: "running",
          remoteCommandRef: "j1:99",
          stdoutOffset: 6,
          stderrOffset: 0,
          exitCode: null,
          failureClass: null,
          errorMessage: null,
          cancelRequestedAt: null,
          pollFailures: 0,
          pollIntervalMs: 2000,
          startedAt: 1_700_000_000_000,
          completedAt: null,
        },
        logs: [
          {
            _id: "sl_1",
            _creationTime: 1_700_000_001_000,
            sessionId: "sess_det_1",
            commandId: "cmd_det_1",
            seq: 1,
            stream: "stdout",
            text: "part 1",
            ts: 1_700_000_001_000,
          },
        ],
        nextAfterSeq: 1,
      },
      {
        command: {
          _id: "cmd_det_1",
          _creationTime: 1_700_000_000_000,
          sessionId: "sess_det_1",
          commandNumber: 1,
          mode: "detached",
          command: "npm run e2e",
          runtime: "bash",
          status: "succeeded",
          remoteCommandRef: "j1:99",
          stdoutOffset: 12,
          stderrOffset: 5,
          exitCode: 0,
          failureClass: null,
          errorMessage: null,
          cancelRequestedAt: null,
          pollFailures: 0,
          pollIntervalMs: 2000,
          startedAt: 1_700_000_000_000,
          completedAt: 1_700_000_003_000,
        },
        logs: [
          {
            _id: "sl_1",
            _creationTime: 1_700_000_001_000,
            sessionId: "sess_det_1",
            commandId: "cmd_det_1",
            seq: 1,
            stream: "stdout",
            text: "part 1",
            ts: 1_700_000_001_000,
          },
          {
            _id: "sl_2",
            _creationTime: 1_700_000_002_000,
            sessionId: "sess_det_1",
            commandId: "cmd_det_1",
            seq: 2,
            stream: "stdout",
            text: "part 2",
            ts: 1_700_000_002_000,
          },
          {
            _id: "sl_3",
            _creationTime: 1_700_000_002_100,
            sessionId: "sess_det_1",
            commandId: "cmd_det_1",
            seq: 3,
            stream: "stderr",
            text: "warn!",
            ts: 1_700_000_002_100,
          },
        ],
        nextAfterSeq: 3,
      },
    ];

    let startCount = 0;
    const uploadedBlobs = new Map<string, Uint8Array>();

    const { fetchMock, requests } = makeFetchMock((req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/sessions")) {
        return jsonRes(
          {
            session: {
              _id: "sess_det_1",
              _creationTime: 1_700_000_000_000,
              source: "sdk",
              status: "ready",
              policyUsed: "pinned:blaxel",
              pinnedProvider: "blaxel",
              selectedProvider: "blaxel",
              isByok: false,
              sandboxRef: "blaxel-det",
              bootMs: 25,
              costUsd: 0,
              settledCostUsd: null,
              costSettled: false,
              failureClass: null,
              errorMessage: null,
              cancelRequestedAt: null,
              ttlSeconds: 3600,
              ttlDeadlineAt: 1_700_003_600_000,
              createdAt: 1_700_000_000_000,
              readyAt: 1_700_000_000_025,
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
      if (req.method === "POST" && req.url.endsWith("/commands")) {
        startCount += 1;
        if (startCount === 2) {
          return jsonRes(
            {
              error: {
                code: "concurrency_limit",
                message: "Max 4 concurrent active commands reached",
                retryable: true,
                details: { retryAfterMs: 2000 },
              },
            },
            429,
          );
        }
        return jsonRes(
          {
            commandId: "cmd_det_1",
            commandNumber: 1,
            status: "running",
            deduplicated: false,
          },
          202,
        );
      }
      if (
        req.method === "GET" &&
        req.url.includes("/v1/sessions/sess_det_1/commands/cmd_det_1")
      ) {
        return jsonRes(pollReplies[Math.min(pollIdx++, pollReplies.length - 1)]);
      }
      if (req.method === "POST" && req.url.endsWith("/commands/cmd_det_1/kill")) {
        return jsonRes({
          commandId: "cmd_det_1",
          status: "killed",
          alreadyTerminal: false,
        });
      }
      if (req.method === "PUT" && req.url.includes("/files?")) {
        const bytes =
          req.rawBody instanceof Uint8Array
            ? req.rawBody
            : new TextEncoder().encode(String(req.rawBody ?? ""));
        if (bytes.byteLength > 100) {
          return jsonRes(
            {
              error: {
                code: "payload_too_large",
                message: "Exceeds 25 MiB",
                retryable: false,
              },
            },
            413,
          );
        }
        uploadedBlobs.set("/app/hello.txt", bytes);
        return jsonRes({ ok: true, path: "/app/hello.txt", byteLength: bytes.byteLength });
      }
      if (req.method === "GET" && req.url.includes("/files?")) {
        const bytes = uploadedBlobs.get("/app/hello.txt") ?? new Uint8Array(0);
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return new Response(new Blob([copy]), {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        });
      }
      if (req.method === "PUT" && req.url.includes("/archive?")) {
        return jsonRes({ ok: true, path: "/app", byteLength: 42, filesCount: 2 });
      }
      if (req.method === "GET" && req.url.includes("/archive?")) {
        return new Response(new Blob([new Uint8Array([31, 139, 8, 0])]), {
          status: 200,
          headers: { "Content-Type": "application/gzip" },
        });
      }
      if (req.method === "POST" && req.url.endsWith("/close")) {
        return jsonRes({
          sessionId: "sess_det_1",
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
            code: "forbidden",
            message: "Missing sessions scope",
            retryable: false,
          },
        },
        403,
      );
    });

    const kubik = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_det",
      fetch: fetchMock,
      pollIntervalMs: 0,
    });

    const session = await kubik.sessions.create({ provider: "blaxel" });
    const cmd = await session.startCommand("npm run e2e", { cwd: "/app" });
    expect(cmd.id).toBe("cmd_det_1");

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const finished = await cmd.wait({
      onStdout: (c) => stdoutChunks.push(c),
      onStderr: (c) => stderrChunks.push(c),
    });
    expect(finished.command.status).toBe("succeeded");
    expect(stdoutChunks).toEqual(["part 1", "part 2"]);
    expect(stderrChunks).toEqual(["warn!"]);
    expect(
      requests.some((r) => r.url.endsWith("/commands/cmd_det_1?afterSeq=0")),
    ).toBe(true);
    expect(
      requests.some((r) => r.url.endsWith("/commands/cmd_det_1?afterSeq=1")),
    ).toBe(true);

    const killedCmd = await cmd.kill();
    expect(killedCmd.status).toBe("killed");

    // 429 concurrency_limit check
    await expect(session.startCommand("overflow")).rejects.toMatchObject({
      status: 429,
      code: "concurrency_limit",
      retryable: true,
      retryAfterMs: 2000,
    });

    // File & archive transfers
    const wr = await session.files.write("/app/hello.txt", "kubik-sdk-bytes");
    expect(wr.byteLength).toBe(15);
    expect(await session.files.readText("/app/hello.txt")).toBe("kubik-sdk-bytes");

    const arcUp = await session.files.uploadArchive(
      "/app",
      new Uint8Array([1, 2, 3]),
    );
    expect(arcUp.filesCount).toBe(2);
    const arcDown = await session.files.downloadArchive("/app");
    expect(Array.from(arcDown)).toEqual([31, 139, 8, 0]);

    // 413 payload_too_large mapping
    await expect(
      session.files.write("/app/too-big", new Uint8Array(150)),
    ).rejects.toMatchObject({
      status: 413,
      code: "payload_too_large",
      retryable: false,
    });

    await session.close();
  });

  it("forwards optional visibility across run, race, and sessions.create", async () => {
    const { fetchMock, requests } = makeFetchMock((req) => {
      if (req.url.endsWith("/v1/runs")) {
        return jsonRes({ runId: "run_vis", status: "queued", deduplicated: false }, 202);
      }
      if (req.url.endsWith("/v1/races")) {
        return jsonRes({ raceId: "race_vis", runIds: ["r1", "r2"], deduplicated: false }, 202);
      }
      return jsonRes(
        {
          session: {
            _id: "sess_vis",
            _creationTime: 1,
            source: "sdk",
            visibility: "public",
            status: "ready",
            policyUsed: "pinned:blaxel",
            pinnedProvider: "blaxel",
            selectedProvider: "blaxel",
            isByok: false,
            sandboxRef: "blaxel-vis",
            bootMs: 5,
            costUsd: 0,
            settledCostUsd: null,
            costSettled: false,
            failureClass: null,
            errorMessage: null,
            cancelRequestedAt: null,
            ttlSeconds: 300,
            ttlDeadlineAt: 300001,
            createdAt: 1,
            readyAt: 2,
            closedAt: null,
          },
          commands: [],
          logs: [],
          leases: [],
          nextAfterSeq: 0,
        },
        201,
      );
    });

    const kubik = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_vis",
      fetch: fetchMock,
    });

    await kubik.run({
      command: "echo hi",
      wait: false,
      visibility: "public",
    });
    await kubik.race({
      command: "echo hi",
      providers: ["blaxel", "instabox"],
      visibility: "public",
    });
    const session = await kubik.sessions.create({
      provider: "blaxel",
      visibility: "public",
    });

    expect((requests[0].body as { visibility?: string }).visibility).toBe("public");
    expect((requests[1].body as { visibility?: string }).visibility).toBe("public");
    expect((requests[2].body as { visibility?: string }).visibility).toBe("public");
    expect(session.info.visibility).toBe("public");
  });

  it("uses a viable request timeout on final deadline check and drains >500-entry terminal log pages", async () => {
    // 1. Final deadline check should not fail with a 1ms request timeout
    let pollAttempt = 0;
    const seenRequestTimeouts: Array<number | undefined> = [];
    const { fetchMock: timeoutFetch } = makeFetchMock(async (req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/runs")) {
        return jsonRes({ runId: "run_floor", status: "queued", deduplicated: false }, 202);
      }
      pollAttempt += 1;
      if (pollAttempt === 1) {
        return jsonRes(makeRunDetail("running", [], 0));
      }
      // On final deadline check (when sleep reached waitTimeoutMs), simulate 25ms RTT
      // which would abort if final request budget fell back to 1ms.
      await new Promise((resolve) => setTimeout(resolve, 25));
      seenRequestTimeouts.push(pollAttempt);
      return jsonRes(makeRunDetail("succeeded", [makeLog(1, "stdout", "done")], 1));
    });

    const deadlineClient = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_floor",
      fetch: timeoutFetch,
      pollIntervalMs: 25,
      requestTimeoutMs: 2000,
    });
    const completedRun = await deadlineClient.run({
      command: "echo done",
      waitTimeoutMs: 15,
    });
    expect(completedRun.run.status).toBe("succeeded");
    expect(pollAttempt).toBe(2);
    expect(seenRequestTimeouts).toEqual([2]);

    // 2. Drains >500 log entries cleanly on terminal client.run()
    const runLogsBatch1 = Array.from({ length: 500 }, (_, i) =>
      makeLog(i + 1, "stdout", `run-line-${i + 1}`),
    );
    const runLogsBatch2 = Array.from({ length: 5 }, (_, i) =>
      makeLog(501 + i, "stdout", `run-line-${501 + i}`),
    );
    const { fetchMock: runDrainFetch } = makeFetchMock((req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/runs")) {
        return jsonRes({ runId: "run_123", status: "queued", deduplicated: false }, 202);
      }
      const url = new URL(req.url);
      const afterSeq = Number(url.searchParams.get("afterSeq") ?? "0");
      if (afterSeq === 0) {
        return jsonRes(makeRunDetail("succeeded", runLogsBatch1, 500));
      }
      if (afterSeq === 500) {
        return jsonRes(makeRunDetail("succeeded", runLogsBatch2, 505));
      }
      return jsonRes(makeRunDetail("succeeded", [], 505));
    });

    const drainClient = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_drain",
      fetch: runDrainFetch,
      pollIntervalMs: 1,
    });
    const streamedRunLines: string[] = [];
    const drainedRun = await drainClient.run({
      command: "seq 505",
      onStdout: (chunk) => {
        streamedRunLines.push(chunk);
      },
    });
    expect(streamedRunLines).toHaveLength(505);
    expect(streamedRunLines[504]).toBe("run-line-505");
    expect(drainedRun.nextAfterSeq).toBe(505);

    // 3. Drains >500 log entries cleanly on terminal SessionCommandHandle.wait()
    const cmdBatch1 = Array.from({ length: 500 }, (_, i) => ({
      _id: `sl_${i + 1}`,
      _creationTime: 1_700_000_000_000 + i,
      sessionId: "sess_drain",
      commandId: "cmd_drain",
      seq: i + 1,
      stream: "stdout" as const,
      text: `cmd-line-${i + 1}`,
      ts: 1_700_000_000_000 + i,
    }));
    const cmdBatch2 = Array.from({ length: 3 }, (_, i) => ({
      _id: `sl_${501 + i}`,
      _creationTime: 1_700_000_000_500 + i,
      sessionId: "sess_drain",
      commandId: "cmd_drain",
      seq: 501 + i,
      stream: "stdout" as const,
      text: `cmd-line-${501 + i}`,
      ts: 1_700_000_000_500 + i,
    }));
    const baseCmd = {
      _id: "cmd_drain",
      _creationTime: 1_700_000_000_000,
      sessionId: "sess_drain",
      commandNumber: 1,
      mode: "detached" as const,
      command: "seq 503",
      runtime: "bash" as const,
      status: "succeeded" as const,
      remoteCommandRef: "j_drain:1",
      stdoutOffset: 503,
      stderrOffset: 0,
      exitCode: 0,
      failureClass: null,
      errorMessage: null,
      cancelRequestedAt: null,
      pollFailures: 0,
      pollIntervalMs: 2000,
      startedAt: 1_700_000_000_000,
      completedAt: 1_700_000_001_000,
    };

    const { fetchMock: cmdDrainFetch } = makeFetchMock((req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/sessions")) {
        return jsonRes(
          {
            session: {
              _id: "sess_drain",
              _creationTime: 1,
              source: "sdk",
              status: "ready",
              policyUsed: "pinned:blaxel",
              pinnedProvider: "blaxel",
              selectedProvider: "blaxel",
              isByok: false,
              sandboxRef: "blaxel-drain",
              bootMs: 5,
              costUsd: 0,
              settledCostUsd: null,
              costSettled: false,
              failureClass: null,
              errorMessage: null,
              cancelRequestedAt: null,
              ttlSeconds: 300,
              ttlDeadlineAt: 300001,
              createdAt: 1,
              readyAt: 2,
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
      if (req.method === "POST" && req.url.endsWith("/commands")) {
        return jsonRes(
          {
            command: { ...baseCmd, status: "running", completedAt: null, exitCode: null },
            logs: [],
            nextAfterSeq: 0,
          },
          202,
        );
      }
      const url = new URL(req.url);
      const afterSeq = Number(url.searchParams.get("afterSeq") ?? "0");
      if (afterSeq === 0) {
        return jsonRes({ command: baseCmd, logs: cmdBatch1, nextAfterSeq: 500 });
      }
      if (afterSeq === 500) {
        return jsonRes({ command: baseCmd, logs: cmdBatch2, nextAfterSeq: 503 });
      }
      return jsonRes({ command: baseCmd, logs: [], nextAfterSeq: 503 });
    });

    const cmdClient = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_cmd_drain",
      fetch: cmdDrainFetch,
      pollIntervalMs: 1,
    });
    const drainSession = await cmdClient.sessions.create({ provider: "blaxel" });
    const cmdHandle = await drainSession.startCommand({ command: "seq 503" });
    const cmdLines: string[] = [];
    const cmdFinal = await cmdHandle.wait({
      onStdout: (chunk) => {
        cmdLines.push(chunk);
      },
    });
    expect(cmdLines).toHaveLength(503);
    expect(cmdLines[502]).toBe("cmd-line-503");
    expect(cmdFinal.nextAfterSeq).toBe(503);
  });
});
