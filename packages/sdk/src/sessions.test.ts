import { describe, expect, it, vi } from "vitest";
import {
  createKubikClient,
  isAbortError,
  KubikError,
  type SessionCommandDetail,
  type SessionDetail,
} from "./index.js";
import {
  captureKubikError,
  jsonRes,
  makeFetchMock,
  makeSessionCommandInfo,
  makeSessionInfo,
  makeSessionLog,
} from "./testHelpers.js";

describe("@kubik-dev/sdk sessions", () => {
  it("requests a preview with optional settings and attached BYOK credentials", async () => {
    const sessionId = "session/preview";
    const preview = {
      url: "https://preview.example/?_token=preview-fixture",
      expiresAt: null,
      access: "signed",
      port: 8787,
    };
    const { fetchMock, requests } = makeFetchMock((req) =>
      req.method === "GET"
        ? jsonRes({
            session: makeSessionInfo({ _id: sessionId, isByok: true }),
          })
        : jsonRes(preview),
    );
    const kubik = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "test-api-key",
      fetch: fetchMock,
    });
    const session = await kubik.sessions.attach(sessionId, {
      byok: { instaboxApiKey: "test-provider-key" },
    });

    await expect(session.getPreviewUrl(8787)).resolves.toEqual(preview);
    await expect(
      session.getPreviewUrl(8787, { access: "signed", ttlSeconds: 120 }),
    ).resolves.toEqual(preview);
    expect(requests.slice(1)).toMatchObject([
      {
        method: "POST",
        url: "https://kubik.example/v1/sessions/session%2Fpreview/preview",
        headers: { "x-kubik-instabox-key": "test-provider-key" },
        body: { port: 8787 },
      },
      {
        method: "POST",
        body: { port: 8787, access: "signed", ttlSeconds: 120 },
      },
    ]);
    expect(requests[1].body).toEqual({ port: 8787 });
  });

  it.each(["", null])(
    "sends invalid preview access %j for server validation",
    async (access) => {
      const { fetchMock, requests } = makeFetchMock((req) =>
        req.method === "GET"
          ? jsonRes({ session: makeSessionInfo() })
          : jsonRes(
              {
                error: {
                  code: "bad_request",
                  message: "Invalid preview access",
                  retryable: false,
                },
              },
              400,
            ),
      );
      const kubik = createKubikClient({
        baseUrl: "https://kubik.example",
        apiKey: "test-api-key",
        fetch: fetchMock,
      });
      const session = await kubik.sessions.attach("sess_1");
      await expect(
        session.getPreviewUrl(8787, { access: access as never }),
      ).rejects.toMatchObject({ status: 400, code: "bad_request" });
      expect(requests[1].body).toEqual({ port: 8787, access });
    },
  );

  it("aborts an in-flight remote preview request", async () => {
    const controller = new AbortController();
    const { fetchMock, requests } = makeFetchMock((req) => {
      if (req.method === "GET") {
        return jsonRes({ session: makeSessionInfo() });
      }
      controller.abort();
      return jsonRes({ url: "https://preview.example/" });
    });
    const kubik = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "test-api-key",
      fetch: fetchMock,
    });
    const session = await kubik.sessions.attach("sess_1");

    await expect(
      session.getPreviewUrl(8787, { signal: controller.signal }),
    ).rejects.toMatchObject({ status: 499, code: "aborted" });
    expect(requests[1].signal?.aborted).toBe(true);
  });

  it.each([
    [400, "bad_request"],
    [403, "forbidden"],
    [404, "not_found"],
    [409, "conflict"],
    [422, "preview_unsupported"],
  ])(
    "surfaces preview HTTP %i as a structured KubikError",
    async (status, code) => {
      const details = { provider: "boxd", port: 8787 };
      const { fetchMock } = makeFetchMock((req) =>
        req.method === "GET"
          ? jsonRes({ session: makeSessionInfo() })
          : jsonRes(
              {
                error: {
                  code,
                  message: "Preview request failed",
                  retryable: false,
                  details,
                },
              },
              status,
            ),
      );
      const kubik = createKubikClient({
        baseUrl: "https://kubik.example",
        apiKey: "test-api-key",
        fetch: fetchMock,
      });
      const session = await kubik.sessions.attach("sess_1");
      const result = session.getPreviewUrl(8787, { access: "signed" });
      await expect(result).rejects.toThrow(KubikError);
      await expect(result).rejects.toMatchObject({
        status,
        code,
        details,
        retryable: false,
      });
    },
  );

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
        {
          error: { code: "not_found", message: "Unexpected", retryable: false },
        },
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
    expect(requests[0].body).toEqual({
      provider: "instabox",
      ttlSeconds: 3600,
    });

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

  it("maps all 7 BYOK fields into trimmed headers and omits blank entries", async () => {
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
        luxorApiKey: "  lx_key ",
        modalTokenId: "  ak_id ",
        modalTokenSecret: "  as_secret ",
        modalEnvironment: "  staging ",
        vercelToken: "  vcp_token ",
        vercelTeamId: "  team_id ",
        vercelProjectId: "  prj_id ",
        spritesToken: "  sprites_raw_key ",
        archilApiKey: "  key_archil_raw_0123456789abcdef ",
        archilRegion: "  aws-us-west-2 ",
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
      "x-kubik-luxor-key": "lx_key",
      "x-kubik-modal-token-id": "ak_id",
      "x-kubik-modal-token-secret": "as_secret",
      "x-kubik-modal-environment": "staging",
      "x-kubik-vercel-token": "vcp_token",
      "x-kubik-vercel-team-id": "team_id",
      "x-kubik-vercel-project-id": "prj_id",
      "x-kubik-sprites-key": "sprites_raw_key",
      "x-kubik-archil-key": "key_archil_raw_0123456789abcdef",
      "x-kubik-archil-region": "aws-us-west-2",
    });
    expect(requests[1].headers["x-kubik-daytona-key"]).toBeUndefined();
    expect(requests[1].headers["x-kubik-blaxel-key"]).toBeUndefined();
    expect(requests[1].headers["x-kubik-instabox-key"]).toBe("ib_only");
    expect(requests[1].headers["x-kubik-luxor-key"]).toBeUndefined();
    expect(requests[1].headers["x-kubik-modal-token-id"]).toBeUndefined();
    expect(requests[1].headers["x-kubik-vercel-token"]).toBeUndefined();
    expect(requests[1].headers["x-kubik-vercel-team-id"]).toBeUndefined();
    expect(requests[1].headers["x-kubik-vercel-project-id"]).toBeUndefined();
    expect(requests[1].headers["x-kubik-sprites-key"]).toBeUndefined();
    expect(requests[1].headers["x-kubik-archil-key"]).toBeUndefined();
    expect(requests[1].headers["x-kubik-archil-region"]).toBeUndefined();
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
        logs: [
          makeSessionLog(1, "stdout", "part 1", {
            sessionId: "sess_det_1",
            commandId: "cmd_det_1",
          }),
        ],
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
          makeSessionLog(1, "stdout", "part 1", {
            sessionId: "sess_det_1",
            commandId: "cmd_det_1",
          }),
          makeSessionLog(2, "stdout", "part 2", {
            sessionId: "sess_det_1",
            commandId: "cmd_det_1",
          }),
          makeSessionLog(3, "stderr", "warn!", {
            sessionId: "sess_det_1",
            commandId: "cmd_det_1",
          }),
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
        if (startCount === 4) {
          if (req.headers["idempotency-key"] !== "k-det-1") {
            return jsonRes(
              {
                error: {
                  code: "bad_request",
                  message:
                    "Missing Idempotency-Key header on deduplicated command",
                  retryable: false,
                },
              },
              400,
            );
          }
          return jsonRes(
            {
              commandId: "cmd_det_1",
              commandNumber: 1,
              status: "succeeded",
              deduplicated: true,
            },
            200,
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
        return jsonRes(
          pollReplies[Math.min(pollIdx++, pollReplies.length - 1)],
        );
      }
      if (
        req.method === "POST" &&
        req.url.endsWith("/commands/cmd_det_1/kill")
      ) {
        return jsonRes({
          commandId: "cmd_det_1",
          status: "killed",
          alreadyTerminal: false,
        });
      }
      return jsonRes(
        {
          error: { code: "not_found", message: "Unexpected", retryable: false },
        },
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
    expect(cmd.status).toBe("running");
    expect(cmd.deduplicated).toBe(false);

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const finished = await cmd.wait({
      onStdout: (c) => stdoutChunks.push(c),
      onStderr: (c) => stderrChunks.push(c),
    });
    expect(finished.command.status).toBe("succeeded");
    expect(cmd.status).toBe("succeeded");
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
    expect(cmd.status).toBe("killed");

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

    const dedupCmd = await session.startCommand("npm run e2e", {
      idempotencyKey: "k-det-1",
    });
    expect(dedupCmd.status).toBe("succeeded");
    expect(dedupCmd.deduplicated).toBe(true);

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
          return jsonRes({
            command: baseCmd,
            logs: cmdBatch1,
            nextAfterSeq: 500,
          });
        }
        if (afterSeq === 500) {
          return jsonRes({
            command: baseCmd,
            logs: cmdBatch2,
            nextAfterSeq: 503,
          });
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
    const drainSession = await cmdClient.sessions.create({
      provider: "blaxel",
    });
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
      drainRequests.some((r) =>
        r.url.endsWith("/commands/cmd_drain?afterSeq=0"),
      ),
    ).toBe(true);
    expect(
      drainRequests.some((r) =>
        r.url.endsWith("/commands/cmd_drain?afterSeq=500"),
      ),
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
        {
          error: { code: "not_found", message: "Unexpected", retryable: false },
        },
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
    const wrStr = await session.files.write(
      "/tmp/hello.txt",
      "kubik-sdk-bytes",
    );
    expect(wrStr.byteLength).toBe(15);
    expect(await session.files.readText("/tmp/hello.txt")).toBe(
      "kubik-sdk-bytes",
    );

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
    expect(Array.from(await session.files.read("/tmp/ab.bin"))).toEqual([
      4, 5, 6,
    ]);

    const blob = new Blob([new Uint8Array([7, 8])]);
    expect((await session.files.write("/tmp/blob.bin", blob)).byteLength).toBe(
      2,
    );
    expect(Array.from(await session.files.read("/tmp/blob.bin"))).toEqual([
      7, 8,
    ]);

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
    await expect(
      session.files.read("/tmp/forbidden.txt"),
    ).rejects.toMatchObject({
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
      const slowSession = await slowClient.sessions.create({
        provider: "blaxel",
      });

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

  it("forwards optional size and visibility on sessions.create()", async () => {
    const { fetchMock, requests } = makeFetchMock(() =>
      jsonRes(
        {
          session: makeSessionInfo({
            _id: "sess_vis",
            visibility: "public",
            size: "medium",
            resources: { vcpu: 2, memoryGb: 4 },
          }),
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
      policy: "cheapest",
      size: "medium",
      ttlSeconds: 1800,
      visibility: "public",
    });

    expect(requests[0].body).toEqual({
      provider: "blaxel",
      policy: "cheapest",
      size: "medium",
      ttlSeconds: 1800,
      visibility: "public",
    });
    expect(session.info.visibility).toBe("public");
    expect(session.info.size).toBe("medium");
    expect(session.info.resources).toEqual({ vcpu: 2, memoryGb: 4 });

    const clonedSnapshot = session.info as unknown as { visibility?: string };
    clonedSnapshot.visibility = "private";
    expect(session.info.visibility).toBe("public");
  });

  it("sends the Custom Image in the create body and raises the request timeout floor to 330s only when image is set", async () => {
    const { fetchMock, requests } = makeFetchMock(() =>
      jsonRes(
        {
          session: makeSessionInfo({
            _id: "sess_img",
            image: "node:22.11.0-bookworm",
          }),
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
      apiKey: "kbk_img",
      fetch: fetchMock,
    });

    const timeoutSpy = vi.spyOn(globalThis, "setTimeout");
    try {
      const withImage = await kubik.sessions.create({
        provider: "daytona",
        image: "node:22.11.0-bookworm",
      });
      expect(withImage.info.image).toBe("node:22.11.0-bookworm");
      expect(requests[0].body).toMatchObject({
        provider: "daytona",
        image: "node:22.11.0-bookworm",
      });
      const imageDelays = timeoutSpy.mock.calls.map((call) => call[1]);
      expect(imageDelays).toContain(330_000);
      expect(imageDelays).not.toContain(90_000);

      timeoutSpy.mockClear();
      await kubik.sessions.create({ provider: "daytona" });
      expect(requests[1].body).not.toHaveProperty("image");
      const plainDelays = timeoutSpy.mock.calls.map((call) => call[1]);
      expect(plainDelays).toContain(90_000);
      expect(plainDelays).not.toContain(330_000);
    } finally {
      timeoutSpy.mockRestore();
    }
  });

  it("surfaces image_unsupported with the oci Provider details as a KubikError", async () => {
    const { fetchMock } = makeFetchMock(() =>
      jsonRes(
        {
          error: {
            code: "image_unsupported",
            message: 'Pinned provider "Luxor" does not support custom images',
            retryable: false,
            details: {
              image: "node:22.11.0-bookworm",
              providers: ["daytona", "blaxel", "boxd"],
            },
          },
        },
        422,
      ),
    );
    const kubik = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_img_err",
      fetch: fetchMock,
    });

    const error = await captureKubikError(() =>
      kubik.sessions.create({
        provider: "luxor",
        image: "node:22.11.0-bookworm",
      }),
    );
    expect(error.status).toBe(422);
    expect(error.code).toBe("image_unsupported");
    expect(error.retryable).toBe(false);
    expect(error.details).toEqual({
      image: "node:22.11.0-bookworm",
      providers: ["daytona", "blaxel", "boxd"],
    });
  });

  it("recovers cmd.wait() from transient poll errors, cancels cmd.wait({ signal }) without killing command, and implements remote closeAll() + await using", async () => {
    let pollStep = 0;
    const cmdKillCalls: string[] = [];

    const { fetchMock } = makeFetchMock((req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/sessions")) {
        return jsonRes(
          {
            session: makeSessionInfo({ _id: "sess_wait_res" }),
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
            commandId: "cmd_wait_res",
            commandNumber: 1,
            status: "running",
            deduplicated: false,
          },
          202,
        );
      }
      if (req.method === "POST" && req.url.endsWith("/kill")) {
        cmdKillCalls.push(req.url);
        return jsonRes({
          commandId: "cmd_wait_res",
          status: "killed",
          alreadyTerminal: false,
        });
      }
      pollStep += 1;
      if (pollStep === 1) {
        return jsonRes({
          command: makeSessionCommandInfo({
            _id: "cmd_wait_res",
            sessionId: "sess_wait_res",
            status: "running",
          }),
          logs: [
            makeSessionLog(1, "stdout", "s1", {
              sessionId: "sess_wait_res",
              commandId: "cmd_wait_res",
            }),
          ],
          nextAfterSeq: 1,
        });
      }
      if (pollStep === 2) {
        return jsonRes(
          { error: { code: "upstream", message: "503", retryable: true } },
          503,
        );
      }
      if (pollStep === 3) {
        throw new KubikError(
          504,
          "timeout",
          "transient cmd poll timeout",
          true,
        );
      }
      return jsonRes({
        command: makeSessionCommandInfo({
          _id: "cmd_wait_res",
          sessionId: "sess_wait_res",
          status: "succeeded",
          exitCode: 0,
        }),
        logs: [
          makeSessionLog(1, "stdout", "s1", {
            sessionId: "sess_wait_res",
            commandId: "cmd_wait_res",
          }),
          makeSessionLog(2, "stdout", "s2", {
            sessionId: "sess_wait_res",
            commandId: "cmd_wait_res",
          }),
        ],
        nextAfterSeq: 2,
      });
    });

    const waitClient = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_cmd_res",
      fetch: fetchMock,
      maxRetries: 0,
      pollIntervalMs: 1,
    });
    const session = await waitClient.sessions.create();
    const cmd = await session.startCommand("echo wait");
    const streamed: string[] = [];
    const done = await cmd.wait({
      onStdout: (c) => streamed.push(c),
      timeoutMs: 5_000,
    });
    expect(done.command.status).toBe("succeeded");
    expect(streamed).toEqual(["s1", "s2"]);

    // Non-retryable 404 aborts cmd.wait() immediately
    let missPolls = 0;
    const { fetchMock: missFetch } = makeFetchMock((req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/sessions")) {
        return jsonRes(
          {
            session: makeSessionInfo({ _id: "sess_miss" }),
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
            commandId: "cmd_miss",
            commandNumber: 1,
            status: "running",
            deduplicated: false,
          },
          202,
        );
      }
      missPolls += 1;
      return jsonRes(
        { error: { code: "not_found", message: "Missing", retryable: false } },
        404,
      );
    });
    const missClient = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_cmd_404",
      maxRetries: 0,
      pollIntervalMs: 1,
      fetch: missFetch,
    });
    const missSess = await missClient.sessions.create();
    const missCmd = await missSess.startCommand("echo miss");
    const e404 = await captureKubikError(() =>
      missCmd.wait({ timeoutMs: 2_000 }),
    );
    expect(e404.status).toBe(404);
    expect(missPolls).toBe(1);

    // cmd.wait({ signal }) stops waiting WITHOUT killing the remote command
    const ac = new AbortController();
    let keepRunningPolls = 0;
    cmdKillCalls.length = 0;
    const { fetchMock: signalFetch } = makeFetchMock((req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/sessions")) {
        return jsonRes(
          {
            session: makeSessionInfo({ _id: "sess_sig" }),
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
            commandId: "cmd_sig",
            commandNumber: 1,
            status: "running",
            deduplicated: false,
          },
          202,
        );
      }
      if (req.method === "POST" && req.url.endsWith("/kill")) {
        cmdKillCalls.push(req.url);
        return jsonRes({
          commandId: "cmd_sig",
          status: "killed",
          alreadyTerminal: false,
        });
      }
      keepRunningPolls += 1;
      setTimeout(() => ac.abort(), 5);
      return jsonRes({
        command: makeSessionCommandInfo({
          _id: "cmd_sig",
          sessionId: "sess_sig",
          status: "running",
        }),
        logs: [],
        nextAfterSeq: 0,
      });
    });
    const signalClient = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_cmd_abort",
      maxRetries: 0,
      pollIntervalMs: 500,
      fetch: signalFetch,
    });
    const sigSess = await signalClient.sessions.create();
    const sigCmd = await sigSess.startCommand("sleep 60");
    const abortErr = await captureKubikError(() =>
      sigCmd.wait({ signal: ac.signal }),
    );
    expect(isAbortError(abortErr)).toBe(true);
    expect(keepRunningPolls).toBe(1);
    expect(cmdKillCalls).toHaveLength(0);

    // Remote closeAll() and await using close owned sessions (preserving BYOK, skipping attached, aggregating 500s) + kill in-flight runs
    let nextCreateNum = 0;
    let failOwned3 = true;
    const closedPaths: Array<{ path: string; byokHeader?: string }> = [];
    const killedRunPaths: string[] = [];

    const { fetchMock: teardownFetch } = makeFetchMock((req) => {
      if (req.method === "POST" && req.url.endsWith("/v1/sessions")) {
        nextCreateNum += 1;
        return jsonRes(
          {
            session: makeSessionInfo({ _id: `sess_owned_${nextCreateNum}` }),
            commands: [],
            logs: [],
            leases: [],
            nextAfterSeq: 0,
          },
          201,
        );
      }
      if (
        req.method === "GET" &&
        req.url.endsWith("/v1/sessions/sess_attached")
      ) {
        return jsonRes({
          session: makeSessionInfo({ _id: "sess_attached" }),
          commands: [],
          logs: [],
          leases: [],
          nextAfterSeq: 0,
        });
      }
      if (req.method === "POST" && req.url.endsWith("/close")) {
        const pathname = new URL(req.url).pathname;
        closedPaths.push({
          path: pathname,
          byokHeader: req.headers["x-kubik-instabox-key"],
        });
        if (pathname.includes("sess_owned_2")) {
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
        if (failOwned3 && pathname.includes("sess_owned_3")) {
          return jsonRes(
            {
              error: {
                code: "internal_error",
                message: "Cleanup failed",
                retryable: true,
              },
            },
            500,
          );
        }
        return jsonRes({
          sessionId: "ok",
          status: "closed",
          alreadyTerminal: false,
          costUsd: 0.01,
          settledCostUsd: 0.01,
          costSettled: true,
        });
      }
      if (req.method === "POST" && req.url.endsWith("/v1/runs")) {
        return jsonRes(
          { runId: "run_inflight", status: "queued", deduplicated: false },
          202,
        );
      }
      if (req.method === "GET" && req.url.includes("/v1/runs/run_inflight")) {
        return jsonRes({
          run: {
            _id: "run_inflight",
            _creationTime: 1,
            source: "sdk",
            command: "sleep 10",
            runtime: "bash",
            policyUsed: "fastest",
            pinnedProvider: null,
            selectedProvider: "blaxel",
            raceId: null,
            status: "running",
            bootMs: 10,
            execMs: 0,
            costUsd: 0,
            exitCode: null,
            failureClass: null,
            errorMessage: null,
            cancelRequestedAt: null,
            ttlDeadlineAt: 999999,
            createdAt: 1,
            completedAt: null,
          },
          attempts: [],
          logs: [],
          leases: [],
          nextAfterSeq: 0,
        });
      }
      if (
        req.method === "POST" &&
        req.url.endsWith("/v1/runs/run_inflight/kill")
      ) {
        killedRunPaths.push(new URL(req.url).pathname);
        return jsonRes({
          runId: "run_inflight",
          status: "killed",
          alreadyTerminal: false,
        });
      }
      return jsonRes(
        { error: { code: "not_found", message: "missing", retryable: false } },
        404,
      );
    });

    const cleanupClient = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_cleanup",
      fetch: teardownFetch,
      maxRetries: 0,
      pollIntervalMs: 15,
    });

    await cleanupClient.sessions.create({
      byok: { instaboxApiKey: "ibk_owned_1" },
    });
    await cleanupClient.sessions.create(); // sess_owned_2 -> 409 swallowed
    await cleanupClient.sessions.create(); // sess_owned_3 -> 500 aggregated
    await cleanupClient.sessions.attach("sess_attached"); // NOT owned -> NOT closed

    const inflightPromise = cleanupClient.run({
      command: "sleep 10",
      waitTimeoutMs: 2_000,
    });
    await new Promise((r) => setTimeout(r, 10));

    const summary = await cleanupClient.closeAll();
    expect(summary.closedSessions).toBe(1);
    expect(summary.killedRuns).toBe(1);
    expect(summary.unconfirmedCleanups).toBe(0);
    expect(summary.pendingCleanups).toEqual([]);
    await expect(
      cleanupClient.waitForPendingCleanups({ timeoutMs: 120_000 }),
    ).resolves.toEqual([]);
    expect(summary.errors).toEqual([
      { kind: "session", id: "sess_owned_3", message: "Cleanup failed" },
    ]);
    expect(
      closedPaths.some(
        (c) =>
          c.path.includes("sess_owned_1") && c.byokHeader === "ibk_owned_1",
      ),
    ).toBe(true);
    expect(closedPaths.some((c) => c.path.includes("sess_attached"))).toBe(
      false,
    );
    expect(killedRunPaths).toEqual(["/v1/runs/run_inflight/kill"]);

    // Drain in-flight promise cleanly (times out quickly on waitTimeoutMs or kill; attach catch so no unhandled rejection)
    await inflightPromise.catch(() => {});

    // Retrying closeAll() closes only the previously failed sess_owned_3
    failOwned3 = false;
    closedPaths.length = 0;
    const retryCloseSummary = await cleanupClient.closeAll();
    expect(retryCloseSummary).toEqual({
      closedSessions: 1,
      killedRuns: 0,
      errors: [],
      unconfirmedCleanups: 0,
      pendingCleanups: [],
    });
    expect(closedPaths.map((c) => c.path)).toEqual([
      "/v1/sessions/sess_owned_3/close",
    ]);

    // await using client invokes closeAll() automatically
    let disposedOwned = false;
    {
      const { fetchMock: scopedFetch } = makeFetchMock((req) => {
        if (req.method === "POST" && req.url.endsWith("/v1/sessions")) {
          return jsonRes(
            {
              session: makeSessionInfo({ _id: "sess_scoped" }),
              commands: [],
              logs: [],
              leases: [],
              nextAfterSeq: 0,
            },
            201,
          );
        }
        if (req.method === "POST" && req.url.endsWith("/close")) {
          disposedOwned = true;
          return jsonRes({
            sessionId: "sess_scoped",
            status: "closed",
            alreadyTerminal: false,
            costUsd: 0.002,
            settledCostUsd: 0.002,
            costSettled: true,
          });
        }
        return jsonRes(
          {
            error: { code: "not_found", message: "missing", retryable: false },
          },
          404,
        );
      });
      await using scopedClient = createKubikClient({
        baseUrl: "https://kubik.example",
        apiKey: "kbk_scoped",
        maxRetries: 0,
        fetch: scopedFetch,
      });
      await scopedClient.sessions.create();
    }
    expect(disposedOwned).toBe(true);
  });

  it("supports getCommand, waitCommand, and killCommand directly on SessionHandle after sessions.attach()", async () => {
    let pollCount = 0;
    const requestedUrls: string[] = [];

    const { fetchMock } = makeFetchMock((req) => {
      requestedUrls.push(
        `${req.method} ${new URL(req.url).pathname}${new URL(req.url).search}`,
      );
      if (
        req.method === "GET" &&
        req.url.endsWith("/v1/sessions/sess_attach_cmd")
      ) {
        return jsonRes({
          session: makeSessionInfo({ _id: "sess_attach_cmd" }),
          commands: [],
          logs: [],
          leases: [],
          nextAfterSeq: 0,
        });
      }
      if (
        req.method === "GET" &&
        req.url.includes("/v1/sessions/sess_attach_cmd/commands/cmd_missing")
      ) {
        return jsonRes(
          {
            error: {
              code: "not_found",
              message: "Command not found",
              retryable: false,
            },
          },
          404,
        );
      }
      if (
        req.method === "GET" &&
        req.url.includes("/v1/sessions/sess_attach_cmd/commands/cmd_attach_1")
      ) {
        pollCount += 1;
        if (pollCount <= 2) {
          return jsonRes({
            command: makeSessionCommandInfo({
              _id: "cmd_attach_1",
              sessionId: "sess_attach_cmd",
              status: "running",
            }),
            logs: [
              makeSessionLog(4, "stdout", "part1\n", {
                sessionId: "sess_attach_cmd",
                commandId: "cmd_attach_1",
              }),
            ],
            nextAfterSeq: 4,
          });
        }
        return jsonRes({
          command: makeSessionCommandInfo({
            _id: "cmd_attach_1",
            sessionId: "sess_attach_cmd",
            status: "succeeded",
            exitCode: 0,
          }),
          logs: [
            makeSessionLog(5, "stderr", "err1\n", {
              sessionId: "sess_attach_cmd",
              commandId: "cmd_attach_1",
            }),
          ],
          nextAfterSeq: 5,
        });
      }
      if (
        req.method === "POST" &&
        req.url.endsWith(
          "/v1/sessions/sess_attach_cmd/commands/cmd_attach_2/kill",
        )
      ) {
        return jsonRes({
          commandId: "cmd_attach_2",
          status: "killed",
          alreadyTerminal: false,
        });
      }
      return jsonRes(
        { error: { code: "not_found", message: "missing", retryable: false } },
        404,
      );
    });

    const kubik = createKubikClient({
      baseUrl: "https://kubik.example",
      apiKey: "kbk_attach_cmd",
      fetch: fetchMock,
      maxRetries: 0,
      pollIntervalMs: 1,
    });

    const attached = await kubik.sessions.attach("sess_attach_cmd", {
      byok: { instaboxApiKey: "ibk_attach_cmd" },
    });

    const snap = await attached.getCommand("cmd_attach_1", { afterSeq: 3 });
    expect(snap.command.status).toBe("running");
    expect(snap.logs).toHaveLength(1);
    expect(snap.nextAfterSeq).toBe(4);

    const out: string[] = [];
    const errOut: string[] = [];
    const waited = await attached.waitCommand("cmd_attach_1", {
      onStdout: (c) => out.push(c),
      onStderr: (c) => errOut.push(c),
      timeoutMs: 2_000,
    });
    expect(waited.command.status).toBe("succeeded");
    expect(out).toEqual(["part1\n"]);
    expect(errOut).toEqual(["err1\n"]);

    const killed = await attached.killCommand("cmd_attach_2");
    expect(killed).toEqual({
      commandId: "cmd_attach_2",
      status: "killed",
      alreadyTerminal: false,
    });

    const missingErr = await captureKubikError(() =>
      attached.getCommand("cmd_missing"),
    );
    expect(missingErr.status).toBe(404);
    expect(missingErr.code).toBe("not_found");

    const ac = new AbortController();
    ac.abort();
    const abortedGet = await captureKubikError(() =>
      attached.getCommand("cmd_attach_1", { signal: ac.signal }),
    );
    expect(isAbortError(abortedGet)).toBe(true);
    const abortedWait = await captureKubikError(() =>
      attached.waitCommand("cmd_attach_1", { signal: ac.signal }),
    );
    expect(isAbortError(abortedWait)).toBe(true);
    const abortedKill = await captureKubikError(() =>
      attached.killCommand("cmd_attach_2", { signal: ac.signal }),
    );
    expect(isAbortError(abortedKill)).toBe(true);

    expect(requestedUrls).toContain(
      "GET /v1/sessions/sess_attach_cmd/commands/cmd_attach_1?afterSeq=3",
    );
  });

  it("remote waitForPendingCleanups resolves immediately with [] and schedules no timers", async () => {
    vi.useFakeTimers();
    try {
      const { fetchMock } = makeFetchMock(() => jsonRes({}));
      const remoteClient = createKubikClient({
        baseUrl: "https://api.kubik.example",
        apiKey: "kbk_test",
        fetch: fetchMock,
      });

      const pending = await remoteClient.waitForPendingCleanups({
        timeoutMs: 120_000,
      });
      expect(pending).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
