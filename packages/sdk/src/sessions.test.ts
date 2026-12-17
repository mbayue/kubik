import { describe, expect, it, vi } from "vitest";
import {
  createKubikClient,
  KubikError,
  type SessionCommandDetail,
  type SessionDetail,
} from "./index.ts";
import {
  captureKubikError,
  jsonRes,
  makeFetchMock,
  makeSessionCommandInfo,
  makeSessionInfo,
  makeSessionLog,
} from "./testHelpers.ts";

describe("kubik-sdk sessions", () => {
  it("supports kubik.sessions lifecycle, await using auto-close, 404/409 dispose safety, and rethrows unexpected dispose errors", async () => {
    const baseSession = makeSessionInfo({
      _id: "sess_sdk_1",
      selectedProvider: "instabox",
      pinnedProvider: "instabox",
      policyUsed: "pinned:instabox",
      isByok: true,
      sandboxRef: "m_ib_sdk_1",
      bootMs: 420,
      readyAt: 1_700_000_000_420,
    });

    let closeMode: "ok" | "conflict409" | "server500" = "ok";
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
        if (closeMode === "server500") {
          return jsonRes(
            {
              error: {
                code: "internal_error",
                message: "Unexpected close failure",
                retryable: true,
              },
            },
            500,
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
      return jsonRes(
        { error: { code: "not_found", message: "Unexpected", retryable: false } },
        404,
      );
    });

    const kubik = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_sess",
      fetch: fetchMock,
    });

    {
      await using session = await kubik.sessions.create({
        provider: "instabox",
        ttlSeconds: 3600,
        idempotencyKey: "create-idem-1",
        byok: { instaboxApiKey: "ibk_local_only" },
      });
      expect(session.id).toBe("sess_sdk_1");
      const execRes = await session.exec("echo hi workspace", { cwd: "/tmp" });
      expect(execRes.stdout).toBe("hello workspace\n");
      const renewed = await session.renewTtl(7200);
      expect(renewed.ttlSeconds).toBe(7200);
      expect(session.info.ttlSeconds).toBe(7200);
    }

    const closeReqs = requests.filter((r) => r.url.endsWith("/close"));
    expect(closeReqs).toHaveLength(1);
    expect(closeReqs[0].headers["x-kubik-instabox-key"]).toBe("ibk_local_only");
    expect(requests[0].headers["idempotency-key"]).toBe("create-idem-1");

    // Thrown exception inside block still runs close(), and swallows 409 cleanly.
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

    // Unexpected non-404/409 failures during Symbol.asyncDispose must propagate.
    closeMode = "server500";
    const disposeErr = await captureKubikError(async () => {
      await using _session = await kubik.sessions.attach("sess_sdk_1");
    });
    expect(disposeErr.status).toBe(500);
    expect(disposeErr.code).toBe("internal_error");

    const listed = await kubik.sessions.list({ limit: 5 });
    expect(listed).toHaveLength(1);

    const killed = await kubik.sessions.kill("sess_sdk_1");
    expect(killed.status).toBe("killed");
  });

  it("maps all 6 BYOK fields into trimmed headers and omits blank entries", async () => {
    const { fetchMock, requests } = makeFetchMock(() =>
      jsonRes(
        {
          session: makeSessionInfo({ _id: "sess_byok", isByok: true }),
          commands: [],
          logs: [],
          leases: [],
          nextAfterSeq: 0,
        },
        201,
      ),
    );

    const kubik = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_byok",
      fetch: fetchMock,
    });

    await kubik.sessions.create({
      byok: {
        daytonaApiKey: "  dtn_key  ",
        blaxelApiKey: "  blx_key ",
        blaxelWorkspace: "  ws_team ",
        instaboxApiKey: "  ib_key ",
        boxdApiKey: "  bxd_key ",
        boxdRegion: "  us-east ",
      },
    });
    await kubik.sessions.get("sess_byok", {
      byok: {
        daytonaApiKey: "   ",
        blaxelApiKey: "",
        instaboxApiKey: "ib_only",
      },
    });

    expect(requests[0].headers).toMatchObject({
      "x-kubik-daytona-key": "dtn_key",
      "x-kubik-blaxel-key": "blx_key",
      "x-kubik-blaxel-workspace": "ws_team",
      "x-kubik-instabox-key": "ib_key",
      "x-kubik-boxd-key": "bxd_key",
      "x-kubik-boxd-region": "us-east",
    });
    expect(requests[1].headers["x-kubik-daytona-key"]).toBeUndefined();
    expect(requests[1].headers["x-kubik-blaxel-key"]).toBeUndefined();
    expect(requests[1].headers["x-kubik-instabox-key"]).toBe("ib_only");
  });

  it("streams detached SessionCommandHandle.wait incrementally, handles timeouts, drains >500 logs, and maps 429 errors", async () => {
    let pollIdx = 0;
    const pollReplies: SessionCommandDetail[] = [
      {
        command: makeSessionCommandInfo({
          _id: "cmd_det_1",
          sessionId: "sess_det_1",
          command: "npm run e2e",
          status: "running",
          stdoutOffset: 6,
        }),
        logs: [makeSessionLog(1, "stdout", "part 1", { sessionId: "sess_det_1", commandId: "cmd_det_1" })],
        nextAfterSeq: 1,
      },
      {
        command: makeSessionCommandInfo({
          _id: "cmd_det_1",
          sessionId: "sess_det_1",
          command: "npm run e2e",
          status: "succeeded",
          stdoutOffset: 12,
          stderrOffset: 5,
          exitCode: 0,
          completedAt: 1_700_000_003_000,
        }),
        logs: [
          makeSessionLog(1, "stdout", "part 1", { sessionId: "sess_det_1", commandId: "cmd_det_1" }),
          makeSessionLog(2, "stdout", "part 2", { sessionId: "sess_det_1", commandId: "cmd_det_1" }),
          makeSessionLog(3, "stderr", "warn!", { sessionId: "sess_det_1", commandId: "cmd_det_1" }),
        ],
        nextAfterSeq: 3,
      },
    ];

    let startCount = 0;
    const { fetchMock, requests } = makeFetchMock((req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/sessions")) {
        return jsonRes(
          {
            session: makeSessionInfo({ _id: "sess_det_1" }),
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
            commandNumber: startCount,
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
        if (startCount === 3) {
          return jsonRes({
            command: makeSessionCommandInfo({
              _id: "cmd_det_1",
              sessionId: "sess_det_1",
              status: "running",
            }),
            logs: [],
            nextAfterSeq: 0,
          });
        }
        return jsonRes(pollReplies[Math.min(pollIdx++, pollReplies.length - 1)]);
      }
      if (req.method === "POST" && req.url.endsWith("/commands/cmd_det_1/kill")) {
        return jsonRes({
          commandId: "cmd_det_1",
          status: "killed",
          alreadyTerminal: false,
        });
      }
      return jsonRes(
        { error: { code: "not_found", message: "Unexpected", retryable: false } },
        404,
      );
    });

    const kubik = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_det",
      fetch: fetchMock,
      pollIntervalMs: 0,
    });

    const session = await kubik.sessions.create({ provider: "blaxel" });
    const cmd = await session.startCommand("npm run e2e", { cwd: "/tmp" });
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

    await expect(session.startCommand("overflow")).rejects.toMatchObject({
      status: 429,
      code: "concurrency_limit",
      retryable: true,
      retryAfterMs: 2000,
    });

    // Timed out detached cmd.wait() must surface KubikError 504 timeout.
    const slowCmd = await session.startCommand("sleep 60");
    const cmdTimeoutErr = await captureKubikError(() =>
      slowCmd.wait({ timeoutMs: 10, pollIntervalMs: 2 }),
    );
    expect(cmdTimeoutErr.status).toBe(504);
    expect(cmdTimeoutErr.code).toBe("timeout");
    expect(cmdTimeoutErr.retryable).toBe(true);
    expect(cmdTimeoutErr.message).toBe(
      "Timed out waiting for Kubik session command completion",
    );

    // Drains >500 log entries cleanly on terminal SessionCommandHandle.wait().
    const cmdBatch1 = Array.from({ length: 500 }, (_, i) =>
      makeSessionLog(i + 1, "stdout", `cmd-line-${i + 1}`, {
        sessionId: "sess_drain",
        commandId: "cmd_drain",
      }),
    );
    const cmdBatch2 = Array.from({ length: 3 }, (_, i) =>
      makeSessionLog(501 + i, "stdout", `cmd-line-${501 + i}`, {
        sessionId: "sess_drain",
        commandId: "cmd_drain",
      }),
    );
    const baseCmd = makeSessionCommandInfo({
      _id: "cmd_drain",
      sessionId: "sess_drain",
      command: "seq 503",
      status: "succeeded",
      stdoutOffset: 503,
      exitCode: 0,
      completedAt: 1_700_000_001_000,
    });

    const { fetchMock: cmdDrainFetch, requests: drainRequests } = makeFetchMock(
      (req) => {
        if (req.method === "POST" && req.url.endsWith("/v1/sessions")) {
          return jsonRes(
            {
              session: makeSessionInfo({ _id: "sess_drain" }),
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
              commandId: "cmd_drain",
              commandNumber: 1,
              status: "running",
              deduplicated: false,
            },
            202,
          );
        }
        const afterSeq = Number(
          new URL(req.url).searchParams.get("afterSeq") ?? "0",
        );
        if (afterSeq === 0) {
          return jsonRes({ command: baseCmd, logs: cmdBatch1, nextAfterSeq: 500 });
        }
        if (afterSeq === 500) {
          return jsonRes({ command: baseCmd, logs: cmdBatch2, nextAfterSeq: 503 });
        }
        return jsonRes({ command: baseCmd, logs: [], nextAfterSeq: 503 });
      },
    );

    const cmdClient = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_cmd_drain",
      fetch: cmdDrainFetch,
      pollIntervalMs: 1,
    });
    const drainSession = await cmdClient.sessions.create({ provider: "blaxel" });
    const cmdHandle = await drainSession.startCommand("seq 503");
    const cmdLines: string[] = [];
    const cmdFinal = await cmdHandle.wait({
      onStdout: (chunk) => {
        cmdLines.push(chunk);
      },
    });
    expect(cmdLines).toHaveLength(503);
    expect(cmdLines[502]).toBe("cmd-line-503");
    expect(cmdFinal.nextAfterSeq).toBe(503);
    expect(
      drainRequests.some((r) => r.url.endsWith("/commands/cmd_drain?afterSeq=0")),
    ).toBe(true);
    expect(
      drainRequests.some((r) => r.url.endsWith("/commands/cmd_drain?afterSeq=500")),
    ).toBe(true);
  });

  it("transfers files/archives across binary payload types and maps 403/413/504 errors", async () => {
    const uploadedBlobs = new Map<string, Uint8Array>();

    const { fetchMock } = makeFetchMock((req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/sessions")) {
        return jsonRes(
          {
            session: makeSessionInfo({ _id: "sess_files" }),
            commands: [],
            logs: [],
            leases: [],
            nextAfterSeq: 0,
          },
          201,
        );
      }
      if (req.method === "PUT" && req.url.includes("/files?")) {
        const pathParam =
          new URL(req.url).searchParams.get("path") ?? "/tmp/unknown";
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
        uploadedBlobs.set(pathParam, bytes);
        return jsonRes({
          ok: true,
          path: pathParam,
          byteLength: bytes.byteLength,
        });
      }
      if (req.method === "GET" && req.url.includes("/files?")) {
        const pathParam =
          new URL(req.url).searchParams.get("path") ?? "/tmp/unknown";
        if (pathParam === "/tmp/forbidden.txt") {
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
        }
        const bytes = uploadedBlobs.get(pathParam) ?? new Uint8Array(0);
        const copy = new Uint8Array(bytes.byteLength);
        copy.set(bytes);
        return new Response(new Blob([copy]), {
          status: 200,
          headers: { "Content-Type": "application/octet-stream" },
        });
      }
      if (req.method === "PUT" && req.url.includes("/archive?")) {
        return jsonRes({
          ok: true,
          path: "/tmp/app",
          byteLength: 42,
          filesCount: 2,
        });
      }
      if (req.method === "GET" && req.url.includes("/archive?")) {
        return new Response(new Blob([new Uint8Array([31, 139, 8, 0])]), {
          status: 200,
          headers: { "Content-Type": "application/gzip" },
        });
      }
      return jsonRes(
        { error: { code: "not_found", message: "Unexpected", retryable: false } },
        404,
      );
    });

    const kubik = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_files",
      fetch: fetchMock,
    });

    const session = await kubik.sessions.create({ provider: "blaxel" });

    // String payload
    const wrStr = await session.files.write("/tmp/hello.txt", "kubik-sdk-bytes");
    expect(wrStr.byteLength).toBe(15);
    expect(await session.files.readText("/tmp/hello.txt")).toBe("kubik-sdk-bytes");

    // Uint8Array subarray with non-zero byteOffset must copy only the slice range
    const backed = new Uint8Array([99, 10, 20, 30, 88]);
    const slice = backed.subarray(1, 4);
    const wrSlice = await session.files.write("/tmp/slice.bin", slice);
    expect(wrSlice.byteLength).toBe(3);
    expect(Array.from(await session.files.read("/tmp/slice.bin"))).toEqual([
      10, 20, 30,
    ]);

    // ArrayBuffer and Blob payloads
    const ab = new Uint8Array([4, 5, 6]).buffer;
    expect((await session.files.write("/tmp/ab.bin", ab)).byteLength).toBe(3);
    expect(Array.from(await session.files.read("/tmp/ab.bin"))).toEqual([4, 5, 6]);

    const blob = new Blob([new Uint8Array([7, 8])]);
    expect((await session.files.write("/tmp/blob.bin", blob)).byteLength).toBe(2);
    expect(Array.from(await session.files.read("/tmp/blob.bin"))).toEqual([7, 8]);

    // Archive upload/download
    const arcUp = await session.files.uploadArchive(
      "/tmp/app",
      new Uint8Array([1, 2, 3]),
    );
    expect(arcUp.filesCount).toBe(2);
    const arcDown = await session.files.downloadArchive("/tmp/app");
    expect(Array.from(arcDown)).toEqual([31, 139, 8, 0]);

    // Error mappings: 413 on upload, 403 on download
    await expect(
      session.files.write("/tmp/too-big", new Uint8Array(150)),
    ).rejects.toMatchObject({
      status: 413,
      code: "payload_too_large",
      retryable: false,
    });
    await expect(session.files.read("/tmp/forbidden.txt")).rejects.toMatchObject({
      status: 403,
      code: "forbidden",
      retryable: false,
    });

    // Binary upload/download 120s timeout floor
    vi.useFakeTimers();
    try {
      const slowFetch: typeof globalThis.fetch = (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        if (url.endsWith("/v1/sessions")) {
          return Promise.resolve(
            jsonRes(
              {
                session: makeSessionInfo({ _id: "sess_bin_timeout" }),
                commands: [],
                logs: [],
                leases: [],
                nextAfterSeq: 0,
              },
              201,
            ),
          );
        }
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            "abort",
            () => reject(new DOMException("Aborted", "AbortError")),
            { once: true },
          );
        });
      };

      const slowClient = createKubikClient({
        baseUrl: "https://kubik.example",
        apiKey: "kbk_bin_timeout",
        fetch: slowFetch,
      });
      const slowSession = await slowClient.sessions.create({ provider: "blaxel" });

      const uploadAssertion = expect(
        slowSession.files.write("/tmp/hang.bin", "data"),
      ).rejects.toThrowError(KubikError);
      const uploadProps = expect(
        slowSession.files.write("/tmp/hang-2.bin", "data"),
      ).rejects.toMatchObject({
        status: 504,
        code: "timeout",
        retryable: true,
        message: "Kubik file upload timed out",
      });
      const downloadProps = expect(
        slowSession.files.read("/tmp/hang.bin"),
      ).rejects.toMatchObject({
        status: 504,
        code: "timeout",
        retryable: true,
        message: "Kubik file download timed out",
      });

      await vi.advanceTimersByTimeAsync(120_000);
      await uploadAssertion;
      await uploadProps;
      await downloadProps;
    } finally {
      vi.useRealTimers();
    }
  });

  it("forwards optional visibility on sessions.create()", async () => {
    const { fetchMock, requests } = makeFetchMock(() =>
      jsonRes(
        {
          session: makeSessionInfo({ _id: "sess_vis", visibility: "public" }),
          commands: [],
          logs: [],
          leases: [],
          nextAfterSeq: 0,
        },
        201,
      ),
    );

    const kubik = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_vis",
      fetch: fetchMock,
    });

    const session = await kubik.sessions.create({
      provider: "blaxel",
      visibility: "public",
    });

    expect((requests[0].body as { visibility?: string }).visibility).toBe(
      "public",
    );
    expect(session.info.visibility).toBe("public");

    const clonedSnapshot = session.info as unknown as { visibility?: string };
    clonedSnapshot.visibility = "private";
    expect(session.info.visibility).toBe("public");
  });
});
