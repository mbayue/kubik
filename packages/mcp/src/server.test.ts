// @vitest-environment node
import { Client } from "@modelcontextprotocol/client";
import {
  InMemoryTransport,
  ResourceNotFoundError,
} from "@modelcontextprotocol/server";
import {
  createAbortError,
  KubikError as SdkKubikError,
  type RaceDetail,
} from "@kubik-dev/sdk";
import { describe, expect, it } from "vitest";
import { CHARACTER_LIMIT, MAX_INLINE_FILE_WRITE_BYTES } from "./constants.js";
import { formatToolError } from "./errors.js";
import { createKubikMcpServer } from "./server.js";
import {
  makeMockKubikClient,
  makeProviderInfo,
  makeRunDetail,
  makeSessionDetail,
  makeSessionInfo,
} from "./testHelpers.js";

async function connectTestClient(
  deps: Parameters<typeof createKubikMcpServer>[0],
): Promise<{ client: Client; close: () => Promise<void> }> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = createKubikMcpServer(deps);
  const client = new Client({ name: "mcp-unit-test", version: "1.0.0" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

describe("kubik-mcp server", () => {
  it("registers all 18 tools with annotations, validates strict schemas, and serves Providers & Route Preview", async () => {
    const mock = makeMockKubikClient({
      providers: async () => [
        makeProviderInfo({ providerId: "daytona", name: "Daytona" }),
        makeProviderInfo({
          providerId: "instabox",
          name: "InstaBox",
          hourlyUsd: 0.034,
          inCooldown: true,
          cooldownUntil: 1_700_000_060_000,
        }),
      ],
    });
    const { client, close } = await connectTestClient({
      client: mock,
      mode: "remote",
    });

    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "kubik_close_session",
        "kubik_create_race",
        "kubik_create_run",
        "kubik_create_session",
        "kubik_exec_session",
        "kubik_get_race",
        "kubik_get_run",
        "kubik_get_session",
        "kubik_get_session_command",
        "kubik_kill_run",
        "kubik_kill_session_command",
        "kubik_list_providers",
        "kubik_list_sessions",
        "kubik_read_session_file",
        "kubik_renew_session_ttl",
        "kubik_route_preview",
        "kubik_start_session_command",
        "kubik_write_session_file",
      ]);

      const listTool = tools.find((t) => t.name === "kubik_list_providers")!;
      expect(listTool.annotations?.readOnlyHint).toBe(true);
      const closeTool = tools.find((t) => t.name === "kubik_close_session")!;
      expect(closeTool.annotations?.destructiveHint).toBe(true);

      // Markdown default (no structuredContent)
      const mdRes = await client.callTool({
        name: "kubik_list_providers",
        arguments: {},
      });
      expect(mdRes.isError).not.toBe(true);
      expect(mdRes.structuredContent).toBeUndefined();
      expect((mdRes.content[0] as { text: string }).text).toContain("InstaBox");

      // JSON mode (returns structuredContent + matching text)
      const jsonRes = await client.callTool({
        name: "kubik_route_preview",
        arguments: { policy: "cheapest", expected_seconds: 120, response_format: "json" },
      });
      expect(jsonRes.isError).not.toBe(true);
      expect(jsonRes.structuredContent).toMatchObject({
        providerId: "daytona",
        strategy: "cheapest",
      });
      expect(
        JSON.parse((jsonRes.content[0] as { text: string }).text),
      ).toEqual(jsonRes.structuredContent);

      // Unknown parameter rejected by strictObject
      const strictReject = await client.callTool({
        name: "kubik_list_providers",
        arguments: { unexpected_flag: true },
      });
      expect(strictReject.isError).toBe(true);
    } finally {
      await close();
    }
  });

  it("executes Runs (awaited with progress, wait=false, get, kill, log truncation) and Races", async () => {
    let racePolls = 0;
    const mock = makeMockKubikClient({
      run: async (opts) => {
        if (opts.wait === false) {
          return { runId: "run_async_1", status: "queued", deduplicated: false };
        }
        opts.onStdout?.("hello stdout\n");
        return makeRunDetail();
      },
      getRun: async (runId) => {
        if (runId === "run_huge_logs") {
          const hugeLogs = Array.from({ length: 120 }, (_, i) => ({
            _id: `l_${i}`,
            _creationTime: 1_700_000_000_000 + i,
            runId,
            attemptId: "att_1",
            seq: i + 1,
            stream: "stdout" as const,
            text: "x".repeat(400),
            ts: 1_700_000_000_000 + i,
          }));
          return makeRunDetail({ logs: hugeLogs, nextAfterSeq: 120 });
        }
        return makeRunDetail();
      },
      getRace: async (raceId): Promise<RaceDetail> => {
        racePolls += 1;
        return {
          race: {
            _id: raceId,
            _creationTime: 1_700_000_000_000,
            source: "sdk",
            command: "uname -a",
            runtime: "bash",
            presetId: null,
            providerIds: ["daytona", "instabox"],
            runIds: ["r1", "r2"],
            createdAt: 1_700_000_000_000,
          },
          status: racePolls >= 2 ? "completed" : "running",
          fastestRunId: racePolls >= 2 ? "r2" : null,
          fastestProviderId: racePolls >= 2 ? "instabox" : null,
          cheapestRunId: racePolls >= 2 ? "r2" : null,
          cheapestProviderId: racePolls >= 2 ? "instabox" : null,
          completedCount: racePolls >= 2 ? 2 : 1,
          totalCount: 2,
          lanes: [],
        };
      },
    });

    const { client, close } = await connectTestClient({
      client: mock,
      mode: "standalone",
      racePollIntervalMs: 1,
    });

    try {
      const progressEvents: string[] = [];
      const awaitedRun = await client.callTool(
        {
          name: "kubik_create_run",
          arguments: { command: "echo ok", response_format: "json" },
        },
        {
          onprogress: (p) => {
            if (p.message) progressEvents.push(p.message);
          },
        },
      );
      expect(awaitedRun.isError).not.toBe(true);
      expect(progressEvents.some((m) => m.includes("stdout"))).toBe(true);

      const asyncRun = await client.callTool({
        name: "kubik_create_run",
        arguments: { command: "sleep 10", wait: false, response_format: "json" },
      });
      expect(asyncRun.structuredContent).toEqual({
        runId: "run_async_1",
        status: "queued",
        deduplicated: false,
      });

      const hugeRun = await client.callTool({
        name: "kubik_get_run",
        arguments: { run_id: "run_huge_logs", response_format: "json" },
      });
      const hugeText = (hugeRun.content[0] as { text: string }).text;
      expect(hugeText.length).toBeLessThanOrEqual(CHARACTER_LIMIT);
      expect((hugeRun.structuredContent as { logsTruncated?: boolean }).logsTruncated).toBe(true);

      const killRun = await client.callTool({
        name: "kubik_kill_run",
        arguments: { run_id: "run_async_1" },
      });
      expect(killRun.isError).not.toBe(true);

      const raceEvents: string[] = [];
      const raceRes = await client.callTool(
        {
          name: "kubik_create_race",
          arguments: {
            command: "uname -a",
            providers: ["daytona", "instabox"],
            response_format: "json",
          },
        },
        {
          onprogress: (p) => {
            if (p.message) raceEvents.push(p.message);
          },
        },
      );
      expect(raceRes.isError).not.toBe(true);
      expect(raceRes.structuredContent).toMatchObject({
        status: "completed",
        fastestProviderId: "instabox",
      });
      expect(raceEvents.some((m) => m.includes("1/2 lanes"))).toBe(true);

      const asyncRace = await client.callTool({
        name: "kubik_create_race",
        arguments: {
          command: "uname -a",
          providers: ["daytona", "instabox"],
          wait: false,
          response_format: "json",
        },
      });
      expect(asyncRace.structuredContent).toMatchObject({ raceId: "race_1" });

      const gotRace = await client.callTool({
        name: "kubik_get_race",
        arguments: { race_id: "race_1" },
      });
      expect(gotRace.isError).not.toBe(true);
    } finally {
      await close();
    }
  });

  it("handles full Session lifecycle, pagination, detached Session Commands, inline files, scrubbing, and cancellation", async () => {
    let seenCreateByok: unknown;
    let seenCloseMode: "close" | "kill" | null = null;
    let seenAbortSignalAborted = false;
    let notifyRunStarted!: () => void;
    const runStarted = new Promise<void>((resolve) => {
      notifyRunStarted = resolve;
    });
    const writtenFiles = new Map<string, Uint8Array>();
    const longSessions = Array.from({ length: 5 }, (_, i) =>
      makeSessionInfo({
        _id: `sess_p_${i + 1}`,
        errorMessage: "y".repeat(6_000),
      }),
    );

    const mock = makeMockKubikClient({
      run: async (opts) => {
        if (opts.command === "sleep-abort") {
          notifyRunStarted();
          return await new Promise((_, reject) => {
            opts.signal?.addEventListener(
              "abort",
              () => {
                seenAbortSignalAborted = true;
                reject(createAbortError());
              },
              { once: true },
            );
          });
        }
        return makeRunDetail();
      },
      sessionCreate: async (opts) => {
        seenCreateByok = opts?.byok;
        return makeSessionDetail();
      },
      sessionList: async (opts) => longSessions.slice(0, opts?.limit ?? 100),
      sessionClose: async (sessionId) => {
        seenCloseMode = "close";
        return {
          sessionId,
          status: "closed",
          alreadyTerminal: false,
          costUsd: 0.01,
          settledCostUsd: 0.01,
          costSettled: true,
        };
      },
      sessionKill: async (sessionId) => {
        seenCloseMode = "kill";
        return {
          sessionId,
          status: "killed",
          alreadyTerminal: false,
          costUsd: 0.01,
          settledCostUsd: null,
          costSettled: false,
        };
      },
      sessionGetCommand: async (sessionId, commandId) => ({
        command: {
          _id: commandId,
          _creationTime: 1,
          sessionId,
          commandNumber: 2,
          mode: "detached",
          command: "echo bg",
          runtime: "bash",
          status: "running",
          remoteCommandRef: "r_bg",
          stdoutOffset: 0,
          stderrOffset: 0,
          exitCode: null,
          failureClass: null,
          errorMessage: null,
          cancelRequestedAt: null,
          pollFailures: 0,
          pollIntervalMs: 200,
          startedAt: 1,
          completedAt: null,
        },
        logs: [],
        nextAfterSeq: 0,
      }),
      sessionWaitCommand: async (sessionId, commandId, opts) => {
        opts?.onStdout?.("bg-done\n");
        return {
          command: {
            _id: commandId,
            _creationTime: 1,
            sessionId,
            commandNumber: 2,
            mode: "detached",
            command: "echo bg",
            runtime: "bash",
            status: "succeeded",
            remoteCommandRef: "r_bg",
            stdoutOffset: 8,
            stderrOffset: 0,
            exitCode: 0,
            failureClass: null,
            errorMessage: null,
            cancelRequestedAt: null,
            pollFailures: 0,
            pollIntervalMs: 200,
            startedAt: 1,
            completedAt: 2,
          },
          logs: [],
          nextAfterSeq: 1,
        };
      },
      sessionWriteFile: async (_sid, path, data) => {
        const bytes =
          data instanceof Uint8Array
            ? data
            : data instanceof ArrayBuffer
              ? new Uint8Array(data)
              : typeof data === "string"
                ? new TextEncoder().encode(data)
                : new Uint8Array(await data.arrayBuffer());
        writtenFiles.set(path, bytes);
        return { ok: true, path, byteLength: bytes.byteLength };
      },
      sessionReadFile: async (_sid, path) => {
        if (path === "/tmp/huge.bin") {
          return new Uint8Array(24_000).fill(65);
        }
        if (path === "/tmp/secret-fail") {
          throw new SdkKubikError(
            403,
            "forbidden",
            "sessions:demo key denied with token kbk_leak_me_999 and custom_raw_secret",
            false,
          );
        }
        return writtenFiles.get(path) ?? new TextEncoder().encode("default");
      },
    });

    const { client, close } = await connectTestClient({
      client: mock,
      mode: "remote",
      remoteByok: { instaboxApiKey: "ibk_explicit_1" },
      knownSecrets: ["custom_raw_secret"],
    });

    try {
      const created = await client.callTool({
        name: "kubik_create_session",
        arguments: { ttl_seconds: 1800, response_format: "json" },
      });
      expect(created.isError).not.toBe(true);
      expect(seenCreateByok).toEqual({ instaboxApiKey: "ibk_explicit_1" });

      // Pagination + CHARACTER_LIMIT item reduction (each session is ~6KB, so 5 items > 25KB -> halved)
      const listRes = await client.callTool({
        name: "kubik_list_sessions",
        arguments: { limit: 5, offset: 0, response_format: "json" },
      });
      const listText = (listRes.content[0] as { text: string }).text;
      expect(listText.length).toBeLessThanOrEqual(CHARACTER_LIMIT);
      const page = listRes.structuredContent as {
        count: number;
        has_more: boolean;
        next_offset?: number;
      };
      expect(page.count).toBeLessThan(5);
      expect(page.has_more).toBe(true);
      expect(page.next_offset).toBe(page.count);

      const renew = await client.callTool({
        name: "kubik_renew_session_ttl",
        arguments: { session_id: "sess_1", ttl_seconds: 7200 },
      });
      expect(renew.isError).not.toBe(true);

      const execRes = await client.callTool({
        name: "kubik_exec_session",
        arguments: { session_id: "sess_1", command: "pwd", response_format: "json" },
      });
      expect(execRes.structuredContent).toMatchObject({
        sessionId: "sess_1",
        exitCode: 0,
      });

      const started = await client.callTool({
        name: "kubik_start_session_command",
        arguments: { session_id: "sess_1", command: "echo bg", response_format: "json" },
      });
      expect(started.structuredContent).toMatchObject({
        sessionId: "sess_1",
        commandId: "cmd_bg_1",
        status: "running",
      });

      const snapCmd = await client.callTool({
        name: "kubik_get_session_command",
        arguments: { session_id: "sess_1", command_id: "cmd_bg_1", response_format: "json" },
      });
      expect(snapCmd.structuredContent).toMatchObject({
        command: { status: "running" },
      });

      const waitCmd = await client.callTool({
        name: "kubik_get_session_command",
        arguments: {
          session_id: "sess_1",
          command_id: "cmd_bg_1",
          wait: true,
          response_format: "json",
        },
      });
      expect(waitCmd.structuredContent).toMatchObject({
        command: { status: "succeeded" },
      });

      const killCmd = await client.callTool({
        name: "kubik_kill_session_command",
        arguments: { session_id: "sess_1", command_id: "cmd_bg_1" },
      });
      expect(killCmd.isError).not.toBe(true);

      // File write & read (utf8 + base64 + traversal rejection + 1 MiB cap + truncation)
      const wrUtf8 = await client.callTool({
        name: "kubik_write_session_file",
        arguments: {
          session_id: "sess_1",
          path: "/tmp/hello.txt",
          content: "hello kubik",
          response_format: "json",
        },
      });
      expect(wrUtf8.structuredContent).toMatchObject({ byteLength: 11 });

      const rdUtf8 = await client.callTool({
        name: "kubik_read_session_file",
        arguments: {
          session_id: "sess_1",
          path: "/tmp/hello.txt",
          response_format: "json",
        },
      });
      expect(rdUtf8.structuredContent).toMatchObject({
        content: "hello kubik",
        encoding: "utf8",
      });

      const wrB64 = await client.callTool({
        name: "kubik_write_session_file",
        arguments: {
          session_id: "sess_1",
          path: "/tmp/bytes.bin",
          content: Buffer.from([1, 2, 3, 4]).toString("base64"),
          encoding: "base64",
          response_format: "json",
        },
      });
      expect(wrB64.structuredContent).toMatchObject({ byteLength: 4 });

      const rdHugeB64 = await client.callTool({
        name: "kubik_read_session_file",
        arguments: {
          session_id: "sess_1",
          path: "/tmp/huge.bin",
          encoding: "base64",
          response_format: "json",
        },
      });
      const hugeB64Payload = rdHugeB64.structuredContent as {
        truncated: boolean;
        content: string;
      };
      expect(hugeB64Payload.truncated).toBe(true);
      expect(hugeB64Payload.content.length % 4).toBe(0);
      expect(hugeB64Payload.content).not.toContain("truncated");

      const traversal = await client.callTool({
        name: "kubik_write_session_file",
        arguments: {
          session_id: "sess_1",
          path: "/tmp/../etc/passwd",
          content: "bad",
        },
      });
      expect(traversal.isError).toBe(true);

      const badB64 = await client.callTool({
        name: "kubik_write_session_file",
        arguments: {
          session_id: "sess_1",
          path: "/tmp/bad.bin",
          content: "not-valid-base64!",
          encoding: "base64",
        },
      });
      expect(badB64.isError).toBe(true);

      const oversized = await client.callTool({
        name: "kubik_write_session_file",
        arguments: {
          session_id: "sess_1",
          path: "/tmp/big.txt",
          content: "a".repeat(MAX_INLINE_FILE_WRITE_BYTES + 1),
        },
      });
      expect(oversized.isError).toBe(true);

      // Secret redaction + actionable sessions:demo error guidance
      const leakedErr = await client.callTool({
        name: "kubik_read_session_file",
        arguments: { session_id: "sess_1", path: "/tmp/secret-fail" },
      });
      expect(leakedErr.isError).toBe(true);
      const errText = (leakedErr.content[0] as { text: string }).text;
      expect(errText).not.toContain("kbk_leak_me_999");
      expect(errText).not.toContain("custom_raw_secret");
      expect(errText).toContain("[REDACTED]");
      expect(errText).toContain("KUBIK_BYOK_*");

      // Close vs force kill
      await client.callTool({
        name: "kubik_close_session",
        arguments: { session_id: "sess_1" },
      });
      expect(seenCloseMode).toBe("close");

      await client.callTool({
        name: "kubik_close_session",
        arguments: { session_id: "sess_1", force: true },
      });
      expect(seenCloseMode).toBe("kill");

      // Abort propagation (dispatch call first, then abort while in flight)
      const ac = new AbortController();
      const pendingCall = client.callTool(
        { name: "kubik_create_run", arguments: { command: "sleep-abort" } },
        { signal: ac.signal },
      );
      await runStarted;
      ac.abort();
      await expect(pendingCall).rejects.toThrow();
      expect(seenAbortSignalAborted).toBe(true);
    } finally {
      await close();
    }
  });

  it("exposes all 4 Resources (including 404 ResourceNotFoundError) and 2 workflow Prompts", async () => {
    const mock = makeMockKubikClient({
      getRun: async (runId) => {
        if (runId === "missing_run") {
          throw new SdkKubikError(404, "not_found", "Run not found", false);
        }
        return makeRunDetail();
      },
    });
    const { client, close } = await connectTestClient({
      client: mock,
      mode: "remote",
    });

    try {
      const { resources } = await client.listResources();
      expect(resources.map((r) => r.uri)).toEqual(["kubik://providers"]);

      const { resourceTemplates } = await client.listResourceTemplates();
      expect(resourceTemplates.map((t) => t.uriTemplate).sort()).toEqual([
        "kubik://races/{raceId}",
        "kubik://runs/{runId}",
        "kubik://sessions/{sessionId}",
      ]);

      const providersRes = await client.readResource({ uri: "kubik://providers" });
      expect(JSON.parse((providersRes.contents[0] as { text: string }).text).providers).toHaveLength(1);

      const runRes = await client.readResource({ uri: "kubik://runs/run_1" });
      expect(JSON.parse((runRes.contents[0] as { text: string }).text).run._id).toBe("run_1");

      const raceRes = await client.readResource({ uri: "kubik://races/race_1" });
      expect(JSON.parse((raceRes.contents[0] as { text: string }).text).race._id).toBe("race_1");

      const sessRes = await client.readResource({ uri: "kubik://sessions/sess_1" });
      expect(JSON.parse((sessRes.contents[0] as { text: string }).text).session._id).toBe("sess_1");

      let missingRunErr: unknown;
      try {
        await client.readResource({ uri: "kubik://runs/missing_run" });
      } catch (err) {
        missingRunErr = err;
      }
      const expectedNotFound = new ResourceNotFoundError("kubik://runs/missing_run");
      expect(missingRunErr).toBeDefined();
      expect((missingRunErr as { code?: number }).code).toBe(expectedNotFound.code);
      expect((missingRunErr as { message?: string }).message).toContain(
        "Resource not found: kubik://runs/missing_run",
      );

      const { prompts } = await client.listPrompts();
      expect(prompts.map((p) => p.name).sort()).toEqual([
        "kubik_debug_in_session",
        "kubik_race_and_recommend",
      ]);

      const racePrompt = await client.getPrompt({
        name: "kubik_race_and_recommend",
        arguments: { command: "python3 --version", runtime: "python" },
      });
      expect((racePrompt.messages[0].content as { text: string }).text).toContain(
        "kubik_create_race",
      );

      const debugPrompt = await client.getPrompt({
        name: "kubik_debug_in_session",
        arguments: { task: "Run pytest", provider: "daytona", ttl_seconds: "1800" },
      });
      expect((debugPrompt.messages[0].content as { text: string }).text).toContain(
        "kubik_close_session",
      );
    } finally {
      await close();
    }
  });

  it("scrubs secrets in Resources/progress, bounds JSON escaped responses under CHARACTER_LIMIT, prevents Session Lease loss on refresh error, bounds stalled Race polls, and reports detached deduplicated status", async () => {
    const notifications: string[] = [];

    const mock = makeMockKubikClient({
      run: async (opts) => {
        opts.onStdout?.("Bearer stream_tok_secret dtn_stream_abc");
        return makeRunDetail();
      },
      getRun: async () =>
        makeRunDetail({
          run: {
            ...makeRunDetail().run,
            errorMessage: "Failed with Bearer res_tok_999 and secret_extra_1",
          },
        }),
      sessionCreate: async () =>
        makeSessionDetail({
          session: makeSessionInfo({ _id: "sess_refresh_fallback" }),
        }),
      sessionGet: async (sid) => {
        if (sid === "sess_refresh_fallback") {
          throw new Error("transient refresh error");
        }
        return makeSessionDetail({ session: makeSessionInfo({ _id: sid }) });
      },
      sessionExec: async () => ({
        commandId: "cmd_escaped",
        commandNumber: 1,
        status: "succeeded",
        exitCode: 0,
        stdout: "\n".repeat(22_000),
        stderr: "",
        durationMs: 10,
        failureClass: null,
        errorMessage: null,
      }),
      sessionReadFile: async () =>
        new TextEncoder().encode("\n".repeat(22_000)),
      sessionStartCommand: async () => ({
        id: "cmd_dedup_1",
        sessionId: "sess_1",
        commandNumber: 4,
        status: "succeeded",
        deduplicated: true,
        get: async () => ({
          command: {
            _id: "cmd_dedup_1",
            _creationTime: 1,
            sessionId: "sess_1",
            commandNumber: 4,
            mode: "detached",
            command: "echo done",
            runtime: "bash",
            status: "succeeded",
            remoteCommandRef: null,
            stdoutOffset: 0,
            stderrOffset: 0,
            exitCode: 0,
            failureClass: null,
            errorMessage: null,
            cancelRequestedAt: null,
            pollFailures: 0,
            pollIntervalMs: 200,
            startedAt: 1,
            completedAt: 2,
          },
          logs: [],
          nextAfterSeq: 0,
        }),
        wait: async () => {
          throw new Error("unused");
        },
        kill: async () => ({
          commandId: "cmd_dedup_1",
          status: "succeeded",
          alreadyTerminal: true,
        }),
      }),
      getRace: async (_id, opts) =>
        await new Promise<RaceDetail>((_resolve, reject) => {
          opts?.signal?.addEventListener(
            "abort",
            () => reject(createAbortError()),
            { once: true },
          );
        }),
    });

    const { client, close } = await connectTestClient({
      client: mock,
      mode: "remote",
      knownSecrets: ["secret_extra_1"],
    });

    try {
      // 1. Resource JSON redaction
      const runRes = await client.readResource({ uri: "kubik://runs/run_1" });
      const runText = (runRes.contents[0] as { text: string }).text;
      expect(runText).not.toContain("res_tok_999");
      expect(runText).not.toContain("secret_extra_1");
      expect(runText).toContain("[REDACTED]");

      // 2. Progress stream secret redaction
      await client.callTool(
        {
          name: "kubik_create_run",
          arguments: { command: "echo hi", response_format: "json" },
        },
        {
          onprogress: (p) => {
            if (p.message) {
              notifications.push(p.message);
            }
          },
        },
      );
      expect(notifications.some((m) => m.includes("stream_tok_secret"))).toBe(false);
      expect(notifications.some((m) => m.includes("dtn_stream_abc"))).toBe(false);

      // 3. JSON CHARACTER_LIMIT strictly enforced even when 100% newline-escaped
      const execJson = await client.callTool({
        name: "kubik_exec_session",
        arguments: {
          session_id: "sess_1",
          command: "yes",
          response_format: "json",
        },
      });
      const execJsonText = (execJson.content[0] as { text: string }).text;
      expect(execJsonText.length).toBeLessThanOrEqual(CHARACTER_LIMIT);
      expect((execJson.structuredContent as { outputTruncated?: boolean }).outputTruncated).toBe(true);

      const fileJson = await client.callTool({
        name: "kubik_read_session_file",
        arguments: {
          session_id: "sess_1",
          path: "/tmp/escaped.txt",
          response_format: "json",
        },
      });
      const fileJsonText = (fileJson.content[0] as { text: string }).text;
      expect(fileJsonText.length).toBeLessThanOrEqual(CHARACTER_LIMIT);
      expect((fileJson.structuredContent as { truncated?: boolean }).truncated).toBe(true);

      // 4. kubik_create_session falls back to session.info on refresh failure (no Sandbox Lease leak)
      const createdSess = await client.callTool({
        name: "kubik_create_session",
        arguments: { response_format: "json" },
      });
      expect(createdSess.isError).toBeUndefined();
      expect(
        (createdSess.structuredContent as { session: { _id: string } }).session._id,
      ).toBe("sess_refresh_fallback");

      // 5. Honest detached command start status & deduplicated propagation
      const startedCmd = await client.callTool({
        name: "kubik_start_session_command",
        arguments: {
          session_id: "sess_1",
          command: "echo done",
          idempotency_key: "idem_1",
          response_format: "json",
        },
      });
      expect(startedCmd.structuredContent).toMatchObject({
        commandId: "cmd_dedup_1",
        status: "succeeded",
        deduplicated: true,
      });

      // 6. kubik_create_race binds wait_timeout_ms to getRace signal
      const timedOutRace = await client.callTool({
        name: "kubik_create_race",
        arguments: {
          command: "sleep 60",
          providers: ["daytona", "instabox"],
          wait: true,
          wait_timeout_ms: 1_000,
        },
      });
      expect(timedOutRace.isError).toBe(true);
      expect((timedOutRace.content[0] as { text: string }).text).toContain(
        "Timed out: Timed out waiting for Kubik Race",
      );
    } finally {
      await close();
    }
  });

  it("redacts built-in secrets in kubik_read_session_file and when knownSecrets is omitted", async () => {
    const mock = makeMockKubikClient({
      sessionReadFile: async () =>
        new TextEncoder().encode(
          "KUBIK_API_KEY=kbk_file_secret_999\nDAYTONA_API_KEY=dtn_file_secret_888\nCUSTOM=extra_file_secret\n",
        ),
      sessionRenew: async (sessionId, ttlSeconds) => ({
        sessionId,
        ttlSeconds,
        ttlDeadlineAt: 9_999,
        providerRenewed: true,
        note: "Bearer kbk_leaked_note_secret",
      }),
    });

    const withSecrets = await connectTestClient({
      client: mock,
      mode: "remote",
      knownSecrets: ["extra_file_secret"],
    });
    try {
      const readMd = await withSecrets.client.callTool({
        name: "kubik_read_session_file",
        arguments: {
          session_id: "sess_1",
          path: "/tmp/.env",
          response_format: "markdown",
        },
      });
      const readMdText = (readMd.content[0] as { text: string }).text;
      expect(readMdText).not.toContain("kbk_file_secret_999");
      expect(readMdText).not.toContain("dtn_file_secret_888");
      expect(readMdText).not.toContain("extra_file_secret");
      expect(readMdText).toContain("[REDACTED]");

      const readJson = await withSecrets.client.callTool({
        name: "kubik_read_session_file",
        arguments: {
          session_id: "sess_1",
          path: "/tmp/.env",
          response_format: "json",
        },
      });
      const readJsonText = (readJson.content[0] as { text: string }).text;
      expect(readJsonText).not.toContain("kbk_file_secret_999");
      expect(readJsonText).not.toContain("dtn_file_secret_888");
      expect(readJsonText).not.toContain("extra_file_secret");
      expect(readJsonText).toContain("[REDACTED]");
    } finally {
      await withSecrets.close();
    }

    // Even when library callers omit knownSecrets, built-in key patterns remain scrubbed.
    const withoutSecrets = await connectTestClient({
      client: mock,
      mode: "remote",
    });
    try {
      const renewed = await withoutSecrets.client.callTool({
        name: "kubik_renew_session_ttl",
        arguments: {
          session_id: "sess_1",
          ttl_seconds: 300,
          response_format: "json",
        },
      });
      const renewedText = (renewed.content[0] as { text: string }).text;
      expect(renewedText).not.toContain("kbk_leaked_note_secret");
      expect(renewedText).toContain("[REDACTED]");
    } finally {
      await withoutSecrets.close();
    }
  });

  it("hardens base64 file redaction, refresh abort cleanup, pagination/prompt bounds, 502/503 errors, Race progress, and 25k JSON caps", async () => {
    let closedAfterAbort = false;
    const raceProgressEvents: Array<{ progress: number; total?: number }> = [];
    const binaryClean = new Uint8Array([0, 1, 2, 255, 254, 128]);
    let racePollCount = 0;

    const mock = makeMockKubikClient({
      providers: async () => [
        makeProviderInfo({ capabilities: ["ports", "pause", "gpu"] }),
      ],
      sessionReadFile: async (_sid, p) => {
        if (p === "/tmp/clean.bin") {
          return binaryClean;
        }
        if (p === "/tmp/binary-secret.bin") {
          return Uint8Array.from([
            0xff,
            0xfe,
            0x00,
            0x80,
            ...Buffer.from("kbk_bin_secret_777", "latin1"),
            0x81,
            0xfe,
            0xff,
          ]);
        }
        return new TextEncoder().encode("TOKEN=kbk_base64_leak_999\nCUSTOM=b64_extra\n");
      },
      getRace: async () => {
        racePollCount += 1;
        return {
          race: {
            _id: "race_big",
            _creationTime: 1,
            source: "sdk",
            command: "c".repeat(20_000),
            runtime: "bash",
            presetId: null,
            providerIds: ["daytona", "instabox"],
            runIds: ["run_a", "run_2"],
            createdAt: 1,
          },
          status: racePollCount >= 2 ? "completed" : "running",
          totalCount: 2,
          completedCount: racePollCount >= 2 ? 2 : 1,
          fastestProviderId: "instabox",
          cheapestProviderId: "instabox",
          fastestRunId: "run_a",
          cheapestRunId: "run_a",
          lanes: [
            {
              run: makeRunDetail({
                run: { ...makeRunDetail().run, command: "c".repeat(20_000) },
              }).run,
              attempts: [],
              logs: [],
              leases: [],
            },
            {
              run: makeRunDetail({
                run: {
                  ...makeRunDetail().run,
                  _id: "run_2",
                  selectedProvider: "instabox",
                  command: "c".repeat(20_000),
                },
              }).run,
              attempts: [],
              logs: [],
              leases: [],
            },
          ],
        };
      },
      getRun: async () =>
        makeRunDetail({
          run: { ...makeRunDetail().run, command: "r".repeat(30_000) },
        }),
    });

    const { client, close } = await connectTestClient({
      client: mock,
      mode: "remote",
      knownSecrets: ["b64_extra"],
      racePollIntervalMs: 1,
    });

    try {
      // 1. Capabilities in kubik_list_providers Markdown
      const provMd = await client.callTool({
        name: "kubik_list_providers",
        arguments: { response_format: "markdown" },
      });
      expect((provMd.content[0] as { text: string }).text).toContain("ports, pause, gpu");

      // 2. Base64 file read scrubs secrets while keeping secret-free binary reads bit-exact
      const b64Secret = await client.callTool({
        name: "kubik_read_session_file",
        arguments: {
          session_id: "sess_1",
          path: "/tmp/secret.env",
          encoding: "base64",
          response_format: "json",
        },
      });
      const decodedScrubbed = Buffer.from(
        (b64Secret.structuredContent as { content: string }).content,
        "base64",
      ).toString("utf8");
      expect(decodedScrubbed).not.toContain("kbk_base64_leak_999");
      expect(decodedScrubbed).not.toContain("b64_extra");
      expect(decodedScrubbed).toContain("[REDACTED]");

      const b64Clean = await client.callTool({
        name: "kubik_read_session_file",
        arguments: {
          session_id: "sess_1",
          path: "/tmp/clean.bin",
          encoding: "base64",
          response_format: "json",
        },
      });
      expect((b64Clean.structuredContent as { content: string }).content).toBe(
        Buffer.from(binaryClean).toString("base64"),
      );

      // Secret inside binary payload scrubs the token without corrupting surrounding binary bytes
      const b64BinarySecret = await client.callTool({
        name: "kubik_read_session_file",
        arguments: {
          session_id: "sess_1",
          path: "/tmp/binary-secret.bin",
          encoding: "base64",
          response_format: "json",
        },
      });
      const decodedBinarySecret = Buffer.from(
        (b64BinarySecret.structuredContent as { content: string }).content,
        "base64",
      );
      expect(decodedBinarySecret.toString("latin1")).not.toContain(
        "kbk_bin_secret_777",
      );
      expect(decodedBinarySecret.toString("latin1")).toContain("[REDACTED]");
      expect([...decodedBinarySecret.subarray(0, 4)]).toEqual([
        0xff, 0xfe, 0x00, 0x80,
      ]);
      expect([...decodedBinarySecret.subarray(-3)]).toEqual([0x81, 0xfe, 0xff]);

      // 3. List sessions pagination rejects offset + limit > 100
      const overPaginated = await client.callTool({
        name: "kubik_list_sessions",
        arguments: { limit: 20, offset: 90 },
      });
      expect(overPaginated.isError).toBe(true);

      // 4. Rejects whitespace-only idempotency_key and out-of-range prompt ttl_seconds
      const blankIdem = await client.callTool({
        name: "kubik_create_run",
        arguments: { command: "echo hi", idempotency_key: "   " },
      });
      expect(blankIdem.isError).toBe(true);

      await expect(
        client.getPrompt({
          name: "kubik_debug_in_session",
          arguments: { task: "Check bounds", ttl_seconds: "999999" },
        }),
      ).rejects.toThrow();

      // 5. Race progress tracks completedCount (never exceeds total) and JSON enforces 25k cap
      const raceRes = await client.callTool(
        {
          name: "kubik_create_race",
          arguments: {
            command: "echo race",
            providers: ["daytona", "instabox"],
            wait: true,
            response_format: "json",
          },
        },
        {
          onprogress: (p) => {
            raceProgressEvents.push({ progress: p.progress, total: p.total });
          },
        },
      );
      expect(raceProgressEvents.every((e) => e.total === 2 && e.progress <= 2)).toBe(true);
      expect(raceProgressEvents.map((e) => e.progress)).toEqual([0, 1, 2]);
      expect((raceRes.content[0] as { text: string }).text.length).toBeLessThanOrEqual(
        CHARACTER_LIMIT,
      );

      // 6. Resource JSON strictly enforces CHARACTER_LIMIT even with oversized non-log fields
      const bigRunRes = await client.readResource({ uri: "kubik://runs/run_big" });
      expect((bigRunRes.contents[0] as { text: string }).text.length).toBeLessThanOrEqual(
        CHARACTER_LIMIT,
      );
    } finally {
      await close();
    }

    // 7. Distinct 502/503 error classifications
    expect(
      formatToolError(new SdkKubikError(502, "http_error", "Bad gateway", true)),
    ).toContain("Upstream service temporarily unavailable (502)");
    expect(
      formatToolError(
        new SdkKubikError(502, "provider_setup_error", "Invalid provider token", false),
      ),
    ).toContain("Provider setup error");
    expect(
      formatToolError(
        new SdkKubikError(503, "all_providers_failed", "All failed", true),
      ),
    ).toContain("All candidate Providers failed");

    // 8. Refresh abort during kubik_create_session closes Session instead of falling back
    let releaseRefresh!: () => void;
    const refreshBlocked = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const abortMock = makeMockKubikClient({
      sessionCreate: async () => makeSessionDetail(),
      sessionGet: async () => {
        await refreshBlocked;
        throw new Error("aborted after wait");
      },
      sessionClose: async (sessionId) => {
        closedAfterAbort = true;
        return {
          sessionId,
          status: "closed",
          alreadyTerminal: false,
          costUsd: 0,
          settledCostUsd: 0,
          costSettled: true,
        };
      },
    });
    const abortConn = await connectTestClient({
      client: abortMock,
      mode: "remote",
    });
    try {
      const ac = new AbortController();
      const createPromise = abortConn.client.callTool(
        { name: "kubik_create_session", arguments: {} },
        { signal: ac.signal },
      );
      setTimeout(() => {
        ac.abort();
        releaseRefresh();
      }, 20);
      await expect(createPromise).rejects.toThrow();
      expect(closedAfterAbort).toBe(true);
    } finally {
      await abortConn.close();
    }
  });
});
