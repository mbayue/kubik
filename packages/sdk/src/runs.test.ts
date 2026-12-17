import { describe, expect, it } from "vitest";
import {
  createKubikClient,
  type KillRunResult,
  type RaceCreated,
  type RaceDetail,
} from "./index.ts";
import {
  captureKubikError,
  jsonRes,
  makeFetchMock,
  makeLog,
  makeRunDetail,
} from "./testHelpers.ts";

describe("kubik-sdk runs & races", () => {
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

    const err = await captureKubikError(() =>
      client.run({
        command: "sleep 10",
        waitTimeoutMs: 20,
      }),
    );
    expect(err.status).toBe(504);
    expect(err.code).toBe("timeout");
    expect(err.retryable).toBe(true);
    expect(err.message).toBe("Timed out waiting for Kubik run completion");
  });

  it("uses a viable request timeout on final deadline check and drains >500-entry terminal log pages", async () => {
    let pollAttempt = 0;
    const seenRequestTimeouts: number[] = [];
    const { fetchMock: timeoutFetch } = makeFetchMock(async (req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/runs")) {
        return jsonRes(
          { runId: "run_floor", status: "queued", deduplicated: false },
          202,
        );
      }
      pollAttempt += 1;
      if (pollAttempt === 1) {
        return jsonRes(makeRunDetail("running", [], 0));
      }
      // On final deadline check after sleep reached waitTimeoutMs, 25ms RTT would abort if budget stayed 1ms.
      await new Promise((resolve) => setTimeout(resolve, 25));
      seenRequestTimeouts.push(pollAttempt);
      return jsonRes(
        makeRunDetail("succeeded", [makeLog(1, "stdout", "done")], 1),
      );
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

    const runLogsBatch1 = Array.from({ length: 500 }, (_, i) =>
      makeLog(i + 1, "stdout", `run-line-${i + 1}`),
    );
    const runLogsBatch2 = Array.from({ length: 5 }, (_, i) =>
      makeLog(501 + i, "stdout", `run-line-${501 + i}`),
    );
    const { fetchMock: runDrainFetch } = makeFetchMock((req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/runs")) {
        return jsonRes(
          { runId: "run_123", status: "queued", deduplicated: false },
          202,
        );
      }
      const afterSeq = Number(
        new URL(req.url).searchParams.get("afterSeq") ?? "0",
      );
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
      return jsonRes(
        { error: { code: "not_found", message: "missing", retryable: false } },
        404,
      );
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

  it("forwards optional visibility across run() and race()", async () => {
    const { fetchMock, requests } = makeFetchMock((req) => {
      if (req.url.endsWith("/v1/runs")) {
        return jsonRes(
          { runId: "run_vis", status: "queued", deduplicated: false },
          202,
        );
      }
      return jsonRes(
        { raceId: "race_vis", runIds: ["r1", "r2"], deduplicated: false },
        202,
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

    expect((requests[0].body as { visibility?: string }).visibility).toBe(
      "public",
    );
    expect((requests[1].body as { visibility?: string }).visibility).toBe(
      "public",
    );
  });
});
