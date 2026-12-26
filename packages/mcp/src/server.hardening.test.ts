// @vitest-environment node
import {
  createAbortError,
  KubikError as SdkKubikError,
  type RaceDetail,
} from "@kubik-dev/sdk";
import { describe, expect, it } from "vitest";
import { CHARACTER_LIMIT } from "./constants.js";
import { formatToolError } from "./errors.js";
import {
  connectTestClient,
  makeMockKubikClient,
  makeProviderInfo,
  makeRunDetail,
  makeSessionDetail,
  makeSessionInfo,
} from "./testHelpers.js";

describe("kubik-mcp server (redaction, bounds, hardening)", () => {
  it("scrubs secrets in Resources/progress, bounds JSON escaped responses under CHARACTER_LIMIT, prevents Session Lease loss on refresh error, bounds stalled Race polls, and reports detached deduplicated status", async () => {
    const notifications: string[] = [];
    let closedFallbackSession = false;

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
      sessionClose: async (sessionId) => {
        if (sessionId === "sess_refresh_fallback") {
          closedFallbackSession = true;
        }
        return {
          sessionId,
          status: "closed",
          alreadyTerminal: false,
          costUsd: 0,
          settledCostUsd: 0,
          costSettled: true,
        };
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
      expect(notifications.some((m) => m.includes("[REDACTED]"))).toBe(true);
      expect(notifications.some((m) => m.includes("stream_tok_secret"))).toBe(
        false,
      );
      expect(notifications.some((m) => m.includes("dtn_stream_abc"))).toBe(
        false,
      );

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
      expect(
        (execJson.structuredContent as { outputTruncated?: boolean })
          .outputTruncated,
      ).toBe(true);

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
      expect(
        (fileJson.structuredContent as { truncated?: boolean }).truncated,
      ).toBe(true);

      // 4. kubik_create_session falls back to session.info on refresh failure (no Sandbox Lease leak)
      const createdSess = await client.callTool({
        name: "kubik_create_session",
        arguments: { response_format: "json" },
      });
      expect(createdSess.isError).toBeUndefined();
      expect(
        (createdSess.structuredContent as { session: { _id: string } }).session
          ._id,
      ).toBe("sess_refresh_fallback");
      expect(closedFallbackSession).toBe(false);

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
        return new TextEncoder().encode(
          "TOKEN=kbk_base64_leak_999\nCUSTOM=b64_extra\n",
        );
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
      expect((provMd.content[0] as { text: string }).text).toContain(
        "ports, pause, gpu",
      );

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
      expect(
        raceProgressEvents.every((e) => e.total === 2 && e.progress <= 2),
      ).toBe(true);
      expect(raceProgressEvents.map((e) => e.progress)).toEqual([0, 1, 2]);
      expect(
        (raceRes.content[0] as { text: string }).text.length,
      ).toBeLessThanOrEqual(CHARACTER_LIMIT);

      // 6. Resource JSON strictly enforces CHARACTER_LIMIT even with oversized non-log fields
      const bigRunRes = await client.readResource({
        uri: "kubik://runs/run_big",
      });
      expect(
        (bigRunRes.contents[0] as { text: string }).text.length,
      ).toBeLessThanOrEqual(CHARACTER_LIMIT);
    } finally {
      await close();
    }

    // 7. Distinct 502/503 error classifications
    expect(
      formatToolError(
        new SdkKubikError(502, "http_error", "Bad gateway", true),
      ),
    ).toContain("Upstream service temporarily unavailable (502)");
    expect(
      formatToolError(
        new SdkKubikError(
          422,
          "provider_setup_error",
          "Invalid provider token",
          false,
        ),
      ),
    ).toContain("Provider setup error");
    expect(
      formatToolError(
        new SdkKubikError(503, "all_providers_failed", "All failed", true),
      ),
    ).toContain("All candidate Providers failed");
    const sizeUnsupportedMsg = formatToolError(
      new SdkKubikError(
        422,
        "size_unsupported",
        'No configured providers support size "xlarge"',
        false,
        {
          size: "xlarge",
          providers: [
            { id: "daytona", sizes: ["small", "medium", "large"] },
            { id: "blaxel", sizes: ["small", "medium"] },
          ],
        },
      ),
    );
    expect(sizeUnsupportedMsg).toContain("Sandbox Size unsupported");
    expect(sizeUnsupportedMsg).toContain("daytona=[small, medium, large]");
    expect(sizeUnsupportedMsg).toContain("blaxel=[small, medium]");
    const capabilitiesUnsupportedMsg = formatToolError(
      new SdkKubikError(
        422,
        "capabilities_unsupported",
        "No configured providers support required capabilities: gpu",
        false,
        {
          require: ["gpu"],
          providers: [
            { id: "daytona", capabilities: ["ports", "pause"] },
            { id: "blaxel", capabilities: [] },
          ],
        },
      ),
    );
    expect(capabilitiesUnsupportedMsg).toContain("Capabilities unsupported");
    expect(capabilitiesUnsupportedMsg).toContain("(required: gpu)");
    expect(capabilitiesUnsupportedMsg).toContain("daytona=[ports, pause]");
    expect(capabilitiesUnsupportedMsg).toContain("blaxel=[none]");
    expect(capabilitiesUnsupportedMsg).toContain("kubik_plan");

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

  it("never echoes passed Session secret values in output, progress, or error text", async () => {
    const sessionSecret = "session-secret-value-4b2e";
    const commandSecret = "command-secret-value-8d17";
    const notifications: string[] = [];
    const mock = makeMockKubikClient({
      sessionStartCommand: async (sessionId, command) => {
        return {
          id: "cmd_env_secret",
          sessionId,
          commandNumber: 1,
          status: "running",
          deduplicated: false,
          get: async () => ({
            command: {
              _id: "cmd_env_secret",
              _creationTime: 1,
              sessionId,
              commandNumber: 1,
              mode: "detached",
              command,
              runtime: "bash",
              status: "running",
              remoteCommandRef: "remote_cmd_env_secret",
              stdoutOffset: 0,
              stderrOffset: 0,
              exitCode: null,
              failureClass: null,
              errorMessage: `failed while using ${commandSecret}`,
              cancelRequestedAt: null,
              pollFailures: 0,
              pollIntervalMs: 200,
              startedAt: 1,
              completedAt: null,
            },
            logs: [
              {
                _id: "log_env_secret",
                _creationTime: 2,
                sessionId,
                commandId: "cmd_env_secret",
                seq: 1,
                stream: "stdout",
                text: "printed [REDACTED]\n",
                ts: 2,
              },
            ],
            nextAfterSeq: 1,
          }),
          wait: async () => {
            throw new Error("unused");
          },
          kill: async () => ({
            commandId: "cmd_env_secret",
            status: "killed",
            alreadyTerminal: false,
          }),
        };
      },
      sessionExec: async () => {
        throw new SdkKubikError(
          500,
          "internal_error",
          `sandbox failed with ${commandSecret}`,
          false,
        );
      },
      sessionGetCommand: async (sessionId) => ({
        command: {
          _id: "cmd_env_secret",
          _creationTime: 1,
          sessionId,
          commandNumber: 1,
          mode: "detached",
          command: "npm run build",
          runtime: "bash",
          status: "running",
          remoteCommandRef: "remote_cmd_env_secret",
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
        logs: [
          {
            _id: "log_env_secret",
            _creationTime: 2,
            sessionId,
            commandId: "cmd_env_secret",
            seq: 1,
            stream: "stdout",
            text: "printed [REDACTED]\n",
            ts: 2,
          },
        ],
        nextAfterSeq: 1,
      }),
    });
    const { client, close } = await connectTestClient({
      client: mock,
      mode: "remote",
    });

    try {
      const created = await client.callTool({
        name: "kubik_create_session",
        arguments: { secrets: { OPENAI_API_KEY: sessionSecret } },
      });
      expect(created.isError).not.toBe(true);
      expect((created.content[0] as { text: string }).text).not.toContain(
        sessionSecret,
      );

      const execFailed = await client.callTool({
        name: "kubik_exec_session",
        arguments: {
          session_id: "sess_1",
          command: "npm run deploy",
          secrets: { DB_PASSWORD: commandSecret },
        },
      });
      expect(execFailed.isError).toBe(true);
      const execFailedText = (execFailed.content[0] as { text: string }).text;
      expect(execFailedText).toContain("[REDACTED]");
      expect(execFailedText).not.toContain(commandSecret);

      const started = await client.callTool(
        {
          name: "kubik_start_session_command",
          arguments: {
            session_id: "sess_1",
            command: "npm run build",
            secrets: { DB_PASSWORD: commandSecret },
          },
        },
        {
          onprogress: (progress) => {
            if (progress.message) {
              notifications.push(progress.message);
            }
          },
        },
      );
      expect(started.isError).not.toBe(true);
      expect((started.content[0] as { text: string }).text).not.toContain(
        commandSecret,
      );

      const detail = await client.callTool({
        name: "kubik_get_session_command",
        arguments: { session_id: "sess_1", command_id: "cmd_env_secret" },
      });
      const detailText = (detail.content[0] as { text: string }).text;
      expect(detailText).toContain("printed [REDACTED]");
      expect(detailText).not.toContain(commandSecret);

      const invalid = await client.callTool({
        name: "kubik_create_session",
        arguments: { secrets: { LD_AUDIT: "libevil.so" } },
      });
      expect(invalid.isError).toBe(true);
      const invalidText = (invalid.content[0] as { text: string }).text;
      expect(invalidText).toContain("LD_AUDIT");
      expect(invalidText).toContain("reserved");
      expect(invalidText).not.toContain("libevil.so");
      expect(notifications.every((m) => !m.includes(commandSecret))).toBe(true);
    } finally {
      await close();
    }
  });
});
