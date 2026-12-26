// @vitest-environment node
import {
  createAbortError,
  KubikError as SdkKubikError,
  type PreviewUrl,
  type SessionCreateOptions,
} from "@kubik-dev/sdk";
import { describe, expect, it } from "vitest";
import { CHARACTER_LIMIT, MAX_INLINE_FILE_WRITE_BYTES } from "./constants.js";
import {
  connectTestClient,
  makeMockKubikClient,
  makeProviderInfo,
  makeRunDetail,
  makeSessionDetail,
  makeSessionInfo,
} from "./testHelpers.js";

describe("kubik-mcp server (sessions, commands, files)", () => {
  it("forwards the MCP request signal to the Session preview request", async () => {
    let signalReceived: AbortSignal | undefined;
    const mock = makeMockKubikClient({
      sessionGet: async (sessionId) =>
        makeSessionDetail({
          session: makeSessionInfo({
            _id: sessionId,
            selectedProvider: "blaxel",
            ttlDeadlineAt: Date.now() + 3600_000,
          }),
        }),
      sessionPreview: async (_sessionId, _port, opts) => {
        signalReceived = opts?.signal;
        return {
          url: "https://preview.example/",
          access: "signed",
          expiresAt: null,
          port: 8787,
        };
      },
    });
    const { client, close } = await connectTestClient({
      client: mock,
      mode: "remote",
    });
    try {
      const result = await client.callTool({
        name: "kubik_get_session_preview",
        arguments: { sessionId: "sess_preview_signal", port: 8787 },
      });
      expect(result.isError).toBeFalsy();
      expect(signalReceived).toBeInstanceOf(AbortSignal);
    } finally {
      await close();
    }
  });

  it("returns signed and public preview URLs intact in tool results", async () => {
    const ttlDeadlineAt = Date.now() + 3600_000;
    const signedUrl =
      "https://8787-agrkpzjoy4l5ri4eycvvcvz2iy.instabox.tech?_token=secret123";
    const mock = makeMockKubikClient({
      sessionGet: async (sessionId) =>
        makeSessionDetail({
          session: makeSessionInfo({
            _id: sessionId,
            selectedProvider: sessionId === "sandbox" ? "blaxel" : "boxd",
            ttlDeadlineAt,
          }),
        }),
      sessionPreview: async (sessionId, port, opts) =>
        sessionId === "sandbox"
          ? {
              url: signedUrl,
              access: "signed",
              expiresAt: Date.now() + (opts?.ttlSeconds ?? 900) * 1000,
              port,
            }
          : {
              url: `https://${sessionId}.preview.example/${port}`,
              access: "public",
              expiresAt: null,
              port,
            },
    });
    const { client, close } = await connectTestClient({
      client: mock,
      mode: "remote",
    });
    try {
      const before = Date.now();
      const signed = await client.callTool({
        name: "kubik_get_session_preview",
        arguments: {
          sessionId: "sandbox",
          port: 8787,
          access: "signed",
          ttlSeconds: 120,
          response_format: "json",
        },
      });
      expect(signed.isError).toBeFalsy();
      const signedPreview = signed.structuredContent as PreviewUrl;
      expect(signedPreview).toMatchObject({
        url: signedUrl,
        access: "signed",
        port: 8787,
      });
      expect(signedPreview.expiresAt).toBeGreaterThanOrEqual(before + 120_000);
      expect(signedPreview.expiresAt).toBeLessThanOrEqual(Date.now() + 120_000);
      expect(signed.content).toEqual([
        {
          type: "text",
          text: JSON.stringify(signedPreview, null, 2),
        },
      ]);

      const signedMarkdown = await client.callTool({
        name: "kubik_get_session_preview",
        arguments: { sessionId: "sandbox", port: 8787 },
      });
      expect(signedMarkdown.isError).toBeFalsy();
      expect(signedMarkdown.content).toEqual([
        { type: "text", text: expect.stringContaining(signedUrl) },
      ]);

      const publicUrl = "https://public-sandbox.preview.example/3000";
      const publicPreview = await client.callTool({
        name: "kubik_get_session_preview",
        arguments: {
          sessionId: "public-sandbox",
          port: 3000,
          access: "public",
          response_format: "json",
        },
      });
      expect(publicPreview.isError).toBeFalsy();
      expect(publicPreview.structuredContent).toEqual({
        url: publicUrl,
        access: "public",
        port: 3000,
        expiresAt: null,
      });

      const publicMarkdown = await client.callTool({
        name: "kubik_get_session_preview",
        arguments: { sessionId: "public-sandbox", port: 3000 },
      });
      expect(publicMarkdown.isError).toBeFalsy();
      expect(publicMarkdown.content).toEqual([
        {
          type: "text",
          text: expect.stringContaining(
            `- Access: public\n- Port: 3000\n- URL: ${publicUrl}\n- Expires: Session lifetime (no preview expiry)`,
          ),
        },
      ]);
    } finally {
      await close();
    }
  });

  it("formats unsupported previews and scrubs preview tokens outside successful preview responses", async () => {
    const url = "https://preview.example/?bl_preview_token=preview-fixture";
    const mock = makeMockKubikClient({
      sessionGet: async () =>
        makeSessionDetail({
          session: makeSessionInfo({
            ttlDeadlineAt: Date.now() + 3600_000,
            errorMessage: url,
          }),
        }),
      sessionPreview: async () => {
        throw new SdkKubikError(
          422,
          "preview_unsupported",
          `Provider refused ${url}`,
          false,
        );
      },
    });
    const { client, close } = await connectTestClient({
      client: mock,
      mode: "remote",
    });
    try {
      const error = await client.callTool({
        name: "kubik_get_session_preview",
        arguments: { sessionId: "sess_1", port: 8787, access: "signed" },
      });
      expect(error.isError).toBe(true);
      expect(error.content).toEqual([
        {
          type: "text",
          text: "Session preview unsupported: Provider refused https://preview.example/?bl_preview_token=[REDACTED]",
        },
      ]);

      const session = await client.callTool({
        name: "kubik_get_session",
        arguments: { session_id: "sess_1", response_format: "json" },
      });
      expect(session.isError).toBeFalsy();
      expect(JSON.stringify(session)).toContain("bl_preview_token=[REDACTED]");
      expect(JSON.stringify(session)).not.toContain("preview-fixture");
    } finally {
      await close();
    }
  });

  it("handles full Session lifecycle, pagination, detached Session Commands, inline files, scrubbing, and cancellation", async () => {
    let seenCreateByok: unknown;
    const seenSessionCreates: SessionCreateOptions[] = [];
    let seenCloseMode: "close" | "kill" | null = null;
    let killedCmdCall: { sessionId: string; commandId: string } | null = null;
    let seenAbortSignalAborted = false;
    let notifyRunStarted!: () => void;
    const runStarted = new Promise<void>((resolve) => {
      notifyRunStarted = resolve;
    });
    const writtenFiles = new Map<string, Uint8Array>();
    const longSessions = Array.from({ length: 6 }, (_, i) =>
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
        seenSessionCreates.push(opts ?? {});
        return makeSessionDetail({
          session: makeSessionInfo({
            ...(opts?.size
              ? { size: opts.size, resources: { vcpu: 4, memoryGb: 8 } }
              : {}),
          }),
        });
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
      sessionKillCommand: async (sessionId, commandId) => {
        killedCmdCall = { sessionId, commandId };
        return {
          commandId,
          status: "killed",
          alreadyTerminal: false,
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
      expect("size" in seenSessionCreates[0]).toBe(false);

      const createdSized = await client.callTool({
        name: "kubik_create_session",
        arguments: {
          size: "large",
          ttl_seconds: 1800,
          response_format: "json",
        },
      });
      expect(createdSized.isError).not.toBe(true);
      expect(seenSessionCreates[1].size).toBe("large");
      expect(createdSized.structuredContent).toMatchObject({
        session: {
          size: "large",
          resources: { vcpu: 4, memoryGb: 8 },
        },
      });

      const invalidSizedSession = await client.callTool({
        name: "kubik_create_session",
        arguments: { size: "giant" },
      });
      expect(invalidSizedSession.isError).toBe(true);

      // Pagination without truncation (limit: 1 with 6 sessions) + CHARACTER_LIMIT item reduction (limit: 5)
      const firstPageRes = await client.callTool({
        name: "kubik_list_sessions",
        arguments: { limit: 1, offset: 0, response_format: "json" },
      });
      expect(firstPageRes.isError).not.toBe(true);
      expect(firstPageRes.structuredContent).toMatchObject({
        count: 1,
        has_more: true,
        next_offset: 1,
      });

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
        arguments: {
          session_id: "sess_1",
          command: "pwd",
          response_format: "json",
        },
      });
      expect(execRes.structuredContent).toMatchObject({
        sessionId: "sess_1",
        exitCode: 0,
      });

      const started = await client.callTool({
        name: "kubik_start_session_command",
        arguments: {
          session_id: "sess_1",
          command: "echo bg",
          response_format: "json",
        },
      });
      expect(started.structuredContent).toMatchObject({
        sessionId: "sess_1",
        commandId: "cmd_bg_1",
        status: "running",
      });

      const snapCmd = await client.callTool({
        name: "kubik_get_session_command",
        arguments: {
          session_id: "sess_1",
          command_id: "cmd_bg_1",
          response_format: "json",
        },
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
        arguments: {
          session_id: "sess_1",
          command_id: "cmd_bg_1",
          response_format: "json",
        },
      });
      expect(killCmd.isError).not.toBe(true);
      expect(killedCmdCall).toEqual({
        sessionId: "sess_1",
        commandId: "cmd_bg_1",
      });
      expect(killCmd.structuredContent).toMatchObject({
        commandId: "cmd_bg_1",
        status: "killed",
        alreadyTerminal: false,
      });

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

  it("passes image to kubik_create_session, shows it in Session output, lists Provider image kinds, and formats image_unsupported", async () => {
    const seenCreates: SessionCreateOptions[] = [];
    const image = "node:22.11.0-bookworm";
    const mock = makeMockKubikClient({
      providers: async () => [
        makeProviderInfo({ providerId: "daytona" }),
        makeProviderInfo({ providerId: "instabox" }),
      ],
      sessionCreate: async (opts) => {
        seenCreates.push(opts ?? {});
        if (opts?.provider === "instabox") {
          throw new SdkKubikError(
            422,
            "image_unsupported",
            'Pinned provider "InstaBox" does not support custom images',
            false,
            { image, providers: ["boxd", "daytona"] },
          );
        }
        return makeSessionDetail({
          session: makeSessionInfo({
            ...(opts?.image ? { image: opts.image } : {}),
          }),
        });
      },
      sessionList: async () => [
        makeSessionInfo({ _id: "sess_img_1", image }),
        makeSessionInfo({ _id: "sess_plain_1" }),
      ],
    });
    const { client, close } = await connectTestClient({
      client: mock,
      mode: "remote",
    });

    try {
      const created = await client.callTool({
        name: "kubik_create_session",
        arguments: { image },
      });
      expect(created.isError).not.toBe(true);
      expect(seenCreates[0].image).toBe(image);
      const createdText = (created.content[0] as { text: string }).text;
      expect(createdText).toContain(`- Custom Image: \`${image}\``);

      const plain = await client.callTool({
        name: "kubik_create_session",
        arguments: { response_format: "json" },
      });
      expect(plain.isError).not.toBe(true);
      expect("image" in seenCreates[1]).toBe(false);

      const empty = await client.callTool({
        name: "kubik_create_session",
        arguments: { image: "" },
      });
      expect(empty.isError).toBe(true);

      const unsupported = await client.callTool({
        name: "kubik_create_session",
        arguments: { provider: "instabox", image },
      });
      expect(unsupported.isError).toBe(true);
      const errText = (unsupported.content[0] as { text: string }).text;
      expect(errText).toContain("Custom Image unsupported");
      expect(errText).toContain("(oci Providers: boxd, daytona)");
      expect(errText).toContain("kubik_list_providers");

      const listed = await client.callTool({
        name: "kubik_list_sessions",
        arguments: {},
      });
      const listText = (listed.content[0] as { text: string }).text;
      expect(listText).toContain("| Image |");
      expect(listText).toContain(`\`${image}\``);
      expect(listText).toContain("default");

      const providers = await client.callTool({
        name: "kubik_list_providers",
        arguments: {},
      });
      const providersText = (providers.content[0] as { text: string }).text;
      expect(providersText).toContain("| Image |");
      expect(providersText).toMatch(/\| oci \|/);
      expect(providersText).toMatch(/\| provider-template \|/);
    } finally {
      await close();
    }
  });

  it("validates Session env and secrets, forwards them, and never echoes secret values", async () => {
    const sessionSecret = "openai-secret-value-9f3a";
    const commandSecret = "postgres-password-77c1";
    const seenCreates: SessionCreateOptions[] = [];
    const seenExecs: Array<{
      command: string;
      env?: Record<string, string>;
      secrets?: Record<string, string>;
    }> = [];
    const mock = makeMockKubikClient({
      sessionCreate: async (opts) => {
        seenCreates.push(opts ?? {});
        return makeSessionDetail({
          session: makeSessionInfo({
            _id: "sess_env",
            envNames: Object.keys(opts?.env ?? {}).sort(),
            secretNames: Object.keys(opts?.secrets ?? {}).sort(),
          }),
        });
      },
      sessionExec: async (_sessionId, command, opts) => {
        seenExecs.push({ command, env: opts?.env, secrets: opts?.secrets });
        return {
          commandId: "cmd_fg_env",
          commandNumber: 1,
          status: "succeeded",
          exitCode: 0,
          stdout: `${commandSecret} leaked to stdout\n`,
          stderr: `warn: ${sessionSecret}\n`,
          durationMs: 12,
          failureClass: null,
          errorMessage: null,
        };
      },
      sessionGetCommand: async (sessionId, commandId) => ({
        command: {
          _id: commandId,
          _creationTime: 1,
          sessionId,
          commandNumber: 1,
          mode: "detached",
          command: "npm run build",
          runtime: "bash",
          status: "running",
          remoteCommandRef: "remote_cmd_bg_1",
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
          envNames: ["NODE_ENV"],
          secretNames: ["DB_PASSWORD"],
        },
        logs: [],
        nextAfterSeq: 0,
      }),
    });
    const { client, close } = await connectTestClient({
      client: mock,
      mode: "remote",
    });

    try {
      const created = await client.callTool({
        name: "kubik_create_session",
        arguments: {
          env: { LOG_LEVEL: "debug", NODE_ENV: "production" },
          secrets: { OPENAI_API_KEY: sessionSecret },
          response_format: "json",
        },
      });
      expect(created.isError).not.toBe(true);
      expect(seenCreates[0].env).toEqual({
        LOG_LEVEL: "debug",
        NODE_ENV: "production",
      });
      expect(seenCreates[0].secrets).toEqual({ OPENAI_API_KEY: sessionSecret });
      expect(created.structuredContent).toMatchObject({
        session: {
          envNames: ["LOG_LEVEL", "NODE_ENV"],
          secretNames: ["OPENAI_API_KEY"],
        },
      });
      expect((created.content[0] as { text: string }).text).not.toContain(
        sessionSecret,
      );

      const createdMarkdown = await client.callTool({
        name: "kubik_create_session",
        arguments: {
          env: { NODE_ENV: "production" },
          secrets: { OPENAI_API_KEY: sessionSecret },
        },
      });
      const createdText = (createdMarkdown.content[0] as { text: string }).text;
      expect(createdText).toContain("- Env vars: `NODE_ENV`");
      expect(createdText).toContain("- Secret names: `OPENAI_API_KEY`");
      expect(createdText).not.toContain(sessionSecret);

      const execRes = await client.callTool({
        name: "kubik_exec_session",
        arguments: {
          session_id: "sess_env",
          command: "printenv DB_PASSWORD",
          env: { NODE_ENV: "test" },
          secrets: { DB_PASSWORD: commandSecret },
        },
      });
      expect(execRes.isError).not.toBe(true);
      expect(seenExecs[0].env).toEqual({ NODE_ENV: "test" });
      expect(seenExecs[0].secrets).toEqual({ DB_PASSWORD: commandSecret });
      const execText = (execRes.content[0] as { text: string }).text;
      expect(execText).toContain("[REDACTED]");
      expect(execText).not.toContain(commandSecret);
      expect(execText).toContain("- Env vars: `NODE_ENV`");
      expect(execText).toContain("- Secret names: `DB_PASSWORD`");

      const started = await client.callTool({
        name: "kubik_start_session_command",
        arguments: {
          session_id: "sess_env",
          command: "npm run build",
          env: { NODE_ENV: "production" },
          secrets: { DB_PASSWORD: commandSecret },
          response_format: "json",
        },
      });
      expect(started.isError).not.toBe(true);
      expect(started.structuredContent).toMatchObject({
        sessionId: "sess_env",
        envNames: ["NODE_ENV"],
        secretNames: ["DB_PASSWORD"],
      });
      expect((started.content[0] as { text: string }).text).not.toContain(
        commandSecret,
      );

      const startedMarkdown = await client.callTool({
        name: "kubik_start_session_command",
        arguments: {
          session_id: "sess_env",
          command: "npm run test",
          secrets: { DB_PASSWORD: commandSecret },
        },
      });
      const startedMdText = (startedMarkdown.content[0] as { text: string })
        .text;
      expect(startedMdText).toContain("- Secret names: `DB_PASSWORD`");
      expect(startedMdText).not.toContain(commandSecret);

      const startedCommandId = (
        started.structuredContent as { commandId: string }
      ).commandId;
      const commandDetail = await client.callTool({
        name: "kubik_get_session_command",
        arguments: {
          session_id: "sess_env",
          command_id: startedCommandId,
          response_format: "json",
        },
      });
      expect(commandDetail.structuredContent).toMatchObject({
        command: { envNames: ["NODE_ENV"], secretNames: ["DB_PASSWORD"] },
      });
      expect((commandDetail.content[0] as { text: string }).text).not.toContain(
        commandSecret,
      );

      const commandDetailMarkdown = await client.callTool({
        name: "kubik_get_session_command",
        arguments: { session_id: "sess_env", command_id: startedCommandId },
      });
      const commandDetailText = (
        commandDetailMarkdown.content[0] as { text: string }
      ).text;
      expect(commandDetailText).toContain("- Env vars: `NODE_ENV`");
      expect(commandDetailText).toContain("- Secret names: `DB_PASSWORD`");

      // The stateful mock records names (never values) on detached commands.
      const directHandle = await mock.sessions.attach("sess_env");
      const directCommand = await directHandle.startCommand("echo direct", {
        env: { NODE_ENV: "production" },
        secrets: { DB_PASSWORD: commandSecret },
      });
      const directDetail = await directCommand.get();
      expect(directDetail.command.envNames).toEqual(["NODE_ENV"]);
      expect(directDetail.command.secretNames).toEqual(["DB_PASSWORD"]);
      expect(JSON.stringify(directDetail)).not.toContain(commandSecret);

      const reserved = await client.callTool({
        name: "kubik_create_session",
        arguments: { env: { LD_PRELOAD: "/tmp/evil.so" } },
      });
      expect(reserved.isError).toBe(true);
      const reservedText = (reserved.content[0] as { text: string }).text;
      expect(reservedText).toContain("bad_request");
      expect(reservedText).toContain("LD_PRELOAD");
      expect(reservedText).toContain("reserved");

      const kubikReserved = await client.callTool({
        name: "kubik_start_session_command",
        arguments: {
          session_id: "sess_env",
          command: "echo hi",
          secrets: { KUBIK_API_KEY: commandSecret },
        },
      });
      expect(kubikReserved.isError).toBe(true);
      expect((kubikReserved.content[0] as { text: string }).text).not.toContain(
        commandSecret,
      );

      const overlap = await client.callTool({
        name: "kubik_exec_session",
        arguments: {
          session_id: "sess_env",
          command: "echo hi",
          env: { DB_PASSWORD: "plain" },
          secrets: { DB_PASSWORD: commandSecret },
        },
      });
      expect(overlap.isError).toBe(true);
      const overlapText = (overlap.content[0] as { text: string }).text;
      expect(overlapText).toContain("both env and secrets");
      expect(overlapText).not.toContain(commandSecret);
      expect(overlapText).not.toContain("plain");

      const tooMany = await client.callTool({
        name: "kubik_exec_session",
        arguments: {
          session_id: "sess_env",
          command: "echo hi",
          env: Object.fromEntries(
            Array.from({ length: 65 }, (_, index) => [`VAR_${index}`, "1"]),
          ),
        },
      });
      expect(tooMany.isError).toBe(true);
      expect((tooMany.content[0] as { text: string }).text).toContain(
        "Too many environment variables",
      );

      const badName = await client.callTool({
        name: "kubik_exec_session",
        arguments: {
          session_id: "sess_env",
          command: "echo hi",
          env: { "1BAD-NAME": "1" },
        },
      });
      expect(badName.isError).toBe(true);
      expect((badName.content[0] as { text: string }).text).toContain(
        "Invalid env variable name",
      );
    } finally {
      await close();
    }
  });

  it("surfaces idempotent replays with different Session secrets as idempotency_conflict", async () => {
    const mock = makeMockKubikClient();
    const { client, close } = await connectTestClient({
      client: mock,
      mode: "remote",
    });
    try {
      const first = await client.callTool({
        name: "kubik_create_session",
        arguments: {
          idempotency_key: "idem_env_1",
          secrets: { OPENAI_API_KEY: "first-secret-value" },
        },
      });
      expect(first.isError).not.toBe(true);

      const replay = await client.callTool({
        name: "kubik_create_session",
        arguments: {
          idempotency_key: "idem_env_1",
          secrets: { OPENAI_API_KEY: "second-secret-value" },
        },
      });
      expect(replay.isError).toBe(true);
      const replayText = (replay.content[0] as { text: string }).text;
      expect(replayText).toContain("Conflict");
      expect(replayText).not.toContain("second-secret-value");
    } finally {
      await close();
    }
  });
});
