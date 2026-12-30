// @vitest-environment node
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  createAbortError,
  KubikError,
  type SessionCreateOptions,
  type SessionDetail,
  type SessionExecResult,
} from "@kubik-dev/sdk";
import { runCli, type CliDeps } from "./cli.js";
import { MAX_SESSION_TRANSFER_BYTES } from "./constants.js";
import type { CliErrorEnvelope } from "./errors.js";
import {
  makeMockCliIo,
  makeMockKubikClient,
  makePreviewUrl,
  makeSessionCommandInfo,
  makeSessionDetail,
  makeSessionInfo,
  makeSessionLease,
  MOCK_PREVIEW_URL,
  type MockCliIo,
  type MockKubikClientOverrides,
} from "./testHelpers.js";

const REMOTE_ENV = { KUBIK_API_KEY: "kbk_test_secret_123" };
const STANDALONE_ENV = { DAYTONA_API_KEY: "dtn_test_secret_456" };

const SESSION_COMPLETED_AT = 1_700_000_001_000;

function makeExecResult(
  overrides: Partial<SessionExecResult> = {},
): SessionExecResult {
  return {
    commandId: "cmd_exec",
    commandNumber: 1,
    status: "succeeded",
    exitCode: 0,
    stdout: "",
    stderr: "",
    durationMs: 42,
    failureClass: null,
    errorMessage: null,
    ...overrides,
  };
}

let tempDir = "";

beforeAll(async () => {
  tempDir = await mkdtemp(join(tmpdir(), "kubik-cli-session-"));
});

afterAll(async () => {
  await rm(tempDir, { recursive: true, force: true });
});

function remoteDeps(
  overrides: MockKubikClientOverrides = {},
  extra: Partial<CliDeps> = {},
): { deps: CliDeps; client: ReturnType<typeof makeMockKubikClient> } {
  const client = makeMockKubikClient(overrides);
  return {
    client,
    deps: { clientFactory: () => client, pollIntervalMs: 1, ...extra },
  };
}

function parseJsonLines(text: string): unknown[] {
  return text
    .trim()
    .split("\n")
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as unknown);
}

function lastEnvelope(io: MockCliIo): CliErrorEnvelope {
  const lines = parseJsonLines(io.stderrText());
  const last = lines[lines.length - 1] as CliErrorEnvelope;
  expect(last.ok).toBe(false);
  return last;
}

function expectKeyValue(text: string, key: string, value: string): void {
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  expect(text).toMatch(new RegExp(`^${key}\\s*: ${escaped}$`, "m"));
}

function tempPath(name: string): string {
  return join(tempDir, name);
}

describe("kubik session Standalone guard", () => {
  const SUBCOMMAND_ARGV: ReadonlyArray<readonly string[]> = [
    ["create"],
    ["list"],
    ["get", "sess_1"],
    ["exec", "sess_1", "echo", "hi"],
    ["start", "sess_1", "echo", "hi"],
    ["cmd", "get", "sess_1", "cmd_1"],
    ["cmd", "wait", "sess_1", "cmd_1"],
    ["cmd", "kill", "sess_1", "cmd_1"],
    ["preview", "sess_1", "8080"],
    ["read", "sess_1", "/tmp/a.txt"],
    ["write", "sess_1", "/tmp/a.txt"],
    ["renew", "sess_1", "--ttl", "60"],
    ["close", "sess_1"],
    ["kill", "sess_1"],
  ];

  for (const argv of SUBCOMMAND_ARGV) {
    it(`refuses session ${argv.join(" ")} in Standalone mode`, async () => {
      const calls: string[] = [];
      const io = makeMockCliIo(STANDALONE_ENV);
      const { deps } = remoteDeps({ onCall: (call) => calls.push(call) });
      const code = await runCli(["--json", "session", ...argv], io, deps);
      expect(code).toBe(1);
      const envelope = lastEnvelope(io);
      expect(envelope.error.code).toBe("unsupported_in_standalone");
      expect(envelope.error.message).toContain(
        "Session subcommands require Remote mode",
      );
      expect(envelope.error.hint).toContain("KUBIK_API_KEY");
      expect(calls).toEqual([]);
    });
  }
});

describe("kubik session create", () => {
  it("pins Self-Hosted Docker without sending local daemon settings or BYOK", async () => {
    const io = makeMockCliIo({
      ...REMOTE_ENV,
      KUBIK_BASE_URL: "https://kubik.example.com",
      KUBIK_DOCKER_ENABLED: "1",
      DOCKER_HOST: "unix:///tmp/test.sock",
      KUBIK_DOCKER_IMAGE: "node:22-slim",
      KUBIK_REMOTE_BYOK: "true",
    });
    const calls: unknown[] = [];
    const { deps } = remoteDeps({
      onCall: (call, payload) => {
        if (call === "sessions.create") calls.push(payload);
      },
      sessionOptions: { sessions: [] },
    });
    expect(
      await runCli(
        ["session", "create", "--provider", "docker", "--json"],
        io,
        deps,
      ),
    ).toBe(0);
    expect(calls).toEqual([{ provider: "docker" }]);
    expect(JSON.parse(io.stdoutText()).session).toMatchObject({
      selectedProvider: "docker",
      isByok: false,
    });
  });

  it("creates a Session and forwards placement, TTL, visibility, and idempotency flags", async () => {
    const calls: Array<{ call: string; payload?: unknown }> = [];
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      onCall: (call, payload) => calls.push({ call, payload }),
      sessionOptions: { sessions: [] },
    });
    const code = await runCli(
      [
        "--json",
        "session",
        "create",
        "--provider",
        "instabox",
        "--policy",
        "cheapest",
        "--size",
        "medium",
        "--image",
        "node:20",
        "--require",
        "ports,background",
        "--ttl",
        "7200",
        "--visibility",
        "public",
        "--idempotency-key",
        "idem_1",
      ],
      io,
      deps,
    );

    expect(code).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      session: { _id: string; status: string; ttlSeconds: number };
    };
    expect(payload.ok).toBe(true);
    expect(payload.session._id).toBe("sess_1");
    expect(payload.session.status).toBe("ready");
    expect(payload.session.ttlSeconds).toBe(7200);

    const create = calls.find((entry) => entry.call === "sessions.create");
    expect(create?.payload).toMatchObject({
      provider: "instabox",
      policy: "cheapest",
      size: "medium",
      image: "node:20",
      require: ["ports", "background"],
      ttlSeconds: 7200,
      visibility: "public",
      idempotencyKey: "idem_1",
    });
  });

  it("forwards Remote BYOK credentials and never prints the secret", async () => {
    const captured: SessionCreateOptions[] = [];
    const io = makeMockCliIo({
      KUBIK_API_KEY: "kbk_test_secret_123",
      KUBIK_BYOK_DAYTONA_API_KEY: "dtn_byok_secret_9_secret",
    });
    const { deps } = remoteDeps({
      sessionOptions: { sessions: [] },
      sessions: {
        create: async (opts) => {
          captured.push(opts);
          return makeSessionInfo({ isByok: opts.byok !== undefined });
        },
      },
    });
    const code = await runCli(["--json", "session", "create"], io, deps);

    expect(code).toBe(0);
    expect(captured[0]?.byok?.daytonaApiKey).toBe("dtn_byok_secret_9_secret");
    expect(io.stdoutText()).toContain('"isByok":true');
    expect(io.stdoutText()).not.toContain("dtn_byok_secret_9_secret");
  });

  it("polls for readiness when create returns a booting Session", async () => {
    const calls: string[] = [];
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      onCall: (call) => calls.push(call),
      sessionOptions: { sessions: [] },
      sessions: {
        create: async () =>
          makeSessionInfo({
            _id: "sess_boot",
            status: "booting",
            readyAt: null,
          }),
        refresh: async (sessionId) =>
          makeSessionDetail({
            session: makeSessionInfo({ _id: sessionId, status: "ready" }),
          }),
      },
    });
    const code = await runCli(["--json", "session", "create"], io, deps);

    expect(code).toBe(0);
    expect(calls).toContain("sessions.refresh");
    const payload = JSON.parse(io.stdoutText()) as {
      session: { status: string };
    };
    expect(payload.session.status).toBe("ready");
  });

  it("returns immediately with --no-wait and never refreshes", async () => {
    const calls: string[] = [];
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      onCall: (call) => calls.push(call),
      sessionOptions: { sessions: [] },
      sessions: {
        create: async () =>
          makeSessionInfo({
            _id: "sess_boot",
            status: "booting",
            readyAt: null,
          }),
      },
    });
    const code = await runCli(
      ["--json", "session", "create", "--no-wait"],
      io,
      deps,
    );

    expect(code).toBe(0);
    expect(calls).not.toContain("sessions.refresh");
    const payload = JSON.parse(io.stdoutText()) as {
      session: { status: string };
    };
    expect(payload.session.status).toBe("booting");
  });

  it("times out the readiness poll with a timeout envelope", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessionOptions: { sessions: [] },
      sessions: {
        create: async () =>
          makeSessionInfo({
            _id: "sess_boot",
            status: "booting",
            readyAt: null,
          }),
        refresh: async (sessionId) =>
          makeSessionDetail({
            session: makeSessionInfo({
              _id: sessionId,
              status: "booting",
              readyAt: null,
            }),
          }),
      },
    });
    const code = await runCli(
      ["--json", "session", "create", "--wait-timeout-ms", "5"],
      io,
      deps,
    );

    expect(code).toBe(1);
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("timeout");
    expect(envelope.error.details).toMatchObject({ sessionId: "sess_boot" });
  });

  it("aborts the readiness wait on SIGINT during session create boot", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    let refreshes = 0;
    const { deps } = remoteDeps({
      sessionOptions: { sessions: [] },
      sessions: {
        create: async () =>
          makeSessionInfo({
            _id: "sess_boot",
            status: "booting",
            readyAt: null,
          }),
        refresh: async (sessionId, opts) => {
          refreshes += 1;
          if (refreshes === 1) {
            // First refresh: still booting, return immediately.
            return makeSessionDetail({
              session: makeSessionInfo({
                _id: sessionId,
                status: "booting",
                readyAt: null,
              }),
            });
          }
          // Second refresh: fire SIGINT, then hang until the signal aborts.
          io.triggerSignal("SIGINT");
          await new Promise<void>((_resolve, reject) => {
            if (opts?.signal?.aborted) {
              reject(createAbortError());
              return;
            }
            opts?.signal?.addEventListener("abort", () =>
              reject(createAbortError()),
            );
          });
          return makeSessionDetail({
            session: makeSessionInfo({ _id: sessionId, status: "booting" }),
          });
        },
      },
    });
    const code = await runCli(["--json", "session", "create"], io, deps);

    expect(code).toBe(130);
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("aborted");
    expect(envelope.error.message).toContain("SIGINT");
    expect(envelope.error.hint).toContain("keeps booting");
  });

  it("recovers from transient refresh errors during session create readiness", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    let refreshes = 0;
    const { deps } = remoteDeps({
      sessionOptions: { sessions: [] },
      sessions: {
        create: async () =>
          makeSessionInfo({
            _id: "sess_boot",
            status: "booting",
            readyAt: null,
          }),
        refresh: async (sessionId) => {
          refreshes += 1;
          if (refreshes <= 2) {
            throw new KubikError(503, "server_error", "temporary outage", true);
          }
          return makeSessionDetail({
            session: makeSessionInfo({ _id: sessionId, status: "ready" }),
          });
        },
      },
    });
    const code = await runCli(["--json", "session", "create"], io, deps);

    expect(code).toBe(0);
    expect(refreshes).toBeGreaterThanOrEqual(3);
    const payload = JSON.parse(io.stdoutText()) as {
      session: { status: string };
    };
    expect(payload.session.status).toBe("ready");
  });

  it("renders key-value Session detail in human mode", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessionOptions: { sessions: [] },
      sessions: {
        create: async () =>
          makeSessionInfo({
            image: "node:20",
            require: ["ports"],
            size: "large",
            selectedProvider: "instabox",
            ttlSeconds: 1800,
          }),
      },
    });
    const code = await runCli(["session", "create"], io, deps);

    expect(code).toBe(0);
    expectKeyValue(io.stdoutText(), "sessionId", "sess_1");
    expectKeyValue(io.stdoutText(), "provider", "instabox");
    expectKeyValue(io.stdoutText(), "status", "ready");
    expectKeyValue(io.stdoutText(), "size", "large");
    expectKeyValue(io.stdoutText(), "image", "node:20");
    expectKeyValue(io.stdoutText(), "require", "ports");
    expect(io.stdoutText()).toMatch(/expiresAt\s*: \d{4}-\d{2}-\d{2}T/);
  });

  it("maps create failures to closed JSON error envelopes", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessions: {
        create: async () => {
          throw new KubikError(
            422,
            "no_provider",
            "No eligible Provider for require=preview",
            false,
          );
        },
      },
    });
    const code = await runCli(["--json", "session", "create"], io, deps);

    expect(code).toBe(1);
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("no_eligible_provider");
    expect(envelope.error.httpStatus).toBe(422);
    expect(envelope.error.retryable).toBe(false);
    expect(envelope.error.hint.length).toBeGreaterThan(0);
  });

  it("does not run client.closeAll() after creating a Session", async () => {
    let closeAllCalls = 0;
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessionOptions: { sessions: [] },
      closeAll: async () => {
        closeAllCalls += 1;
        return {
          closedSessions: 1,
          killedRuns: 0,
          errors: [],
          unconfirmedCleanups: 0,
          pendingCleanups: [],
        };
      },
    });
    const code = await runCli(["--json", "session", "create"], io, deps);

    expect(code).toBe(0);
    expect(closeAllCalls).toBe(0);
  });
});

describe("kubik session list", () => {
  it("filters by --status client side and forwards --limit", async () => {
    const calls: Array<{ call: string; payload?: unknown }> = [];
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      onCall: (call, payload) => calls.push({ call, payload }),
      sessionOptions: {
        sessions: [
          makeSessionInfo({ _id: "sess_ready" }),
          makeSessionInfo({ _id: "sess_closed", status: "closed" }),
        ],
      },
    });
    const code = await runCli(
      ["--json", "session", "list", "--status", "ready", "--limit", "2"],
      io,
      deps,
    );

    expect(code).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      sessions: Array<{ _id: string; status: string }>;
    };
    expect(payload.ok).toBe(true);
    expect(payload.sessions.map((session) => session._id)).toEqual([
      "sess_ready",
    ]);
    expect(
      calls.find((entry) => entry.call === "sessions.list")?.payload,
    ).toMatchObject({ limit: 2 });
  });

  it("renders a Session table in human mode", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessionOptions: {
        sessions: [
          makeSessionInfo({
            _id: "sess_table",
            status: "ready",
            selectedProvider: "instabox",
            size: "large",
            costUsd: 0.0042,
          }),
        ],
      },
    });
    const code = await runCli(["session", "list"], io, deps);

    expect(code).toBe(0);
    expect(io.stdoutText()).toContain("Session ID");
    expect(io.stdoutText()).toContain("sess_table");
    expect(io.stdoutText()).toContain("instabox");
    expect(io.stdoutText()).toContain("large");
    expect(io.stdoutText()).toContain("$0.004200");
  });

  it("prints a clear empty state for unfiltered and filtered lists", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({ sessionOptions: { sessions: [] } });
    expect(await runCli(["session", "list"], io, deps)).toBe(0);
    expect(io.stdoutText()).toBe("No Sessions found.\n");

    const filteredIo = makeMockCliIo(REMOTE_ENV);
    const filtered = remoteDeps({
      sessionOptions: { sessions: [makeSessionInfo()] },
    });
    expect(
      await runCli(
        ["session", "list", "--status", "killed"],
        filteredIo,
        filtered.deps,
      ),
    ).toBe(0);
    expect(filteredIo.stdoutText()).toBe(
      'No Sessions with status "killed" found.\n',
    );
  });
});

describe("kubik session get", () => {
  it("prints Session detail with require, image, cost, commands, and leases", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessionOptions: {
        sessions: [
          makeSessionInfo({
            _id: "sess_detail",
            image: "node:20",
            require: ["ports", "custom-image"],
            size: "medium",
            costUsd: 0.0075,
          }),
        ],
        commands: [
          makeSessionCommandInfo({
            _id: "cmd_detail",
            sessionId: "sess_detail",
            status: "succeeded",
            exitCode: 0,
            command: "npm test",
            completedAt: SESSION_COMPLETED_AT,
          }),
        ],
      },
    });
    const code = await runCli(["session", "get", "sess_detail"], io, deps);

    expect(code).toBe(0);
    const text = io.stdoutText();
    expectKeyValue(text, "sessionId", "sess_detail");
    expectKeyValue(text, "require", "ports,custom-image");
    expectKeyValue(text, "image", "node:20");
    expectKeyValue(text, "size", "medium");
    expect(text).toMatch(/expiresAt\s*: \d{4}-\d{2}-\d{2}T/);
    expectKeyValue(text, "costUsd", "$0.007500");
    expect(text).toContain("Command ID");
    expect(text).toContain("cmd_detail");
    expect(text).toContain("npm test");
    expect(text).toContain("Lease ID");
    expect(text).toContain("active");
  });

  it("returns the full Session detail in --json mode", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessions: {
        get: async (sessionId) =>
          makeSessionDetail({
            session: makeSessionInfo({ _id: sessionId }),
            commands: [makeSessionCommandInfo({ sessionId })],
            logs: [],
            leases: [makeSessionLease({ sessionId })],
          }),
      },
    });
    const code = await runCli(
      ["--json", "session", "get", "sess_json"],
      io,
      deps,
    );

    expect(code).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      session: SessionDetail;
    };
    expect(payload.ok).toBe(true);
    expect(payload.session.session._id).toBe("sess_json");
    expect(payload.session.commands).toHaveLength(1);
    expect(payload.session.leases).toHaveLength(1);
  });

  it("fails with not_found for an unknown Session in both output modes", async () => {
    const jsonIo = makeMockCliIo(REMOTE_ENV);
    const jsonRun = remoteDeps();
    expect(
      await runCli(
        ["--json", "session", "get", "missing"],
        jsonIo,
        jsonRun.deps,
      ),
    ).toBe(1);
    expect(lastEnvelope(jsonIo).error.code).toBe("not_found");
    expect(lastEnvelope(jsonIo).error.httpStatus).toBe(404);

    const humanIo = makeMockCliIo(REMOTE_ENV);
    const humanRun = remoteDeps();
    expect(
      await runCli(["session", "get", "missing"], humanIo, humanRun.deps),
    ).toBe(1);
    expect(humanIo.stderrText()).toContain("kubik: error not_found");
    expect(humanIo.stdoutText()).toBe("");
  });
});

describe("kubik session exec", () => {
  it("streams stdout and stderr and exits with the command exit code", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessions: {
        exec: async (sessionId, command, opts) =>
          makeExecResult({
            stdout: `${sessionId}:${command}:${opts?.cwd ?? "-"}\n`,
            stderr: "warn\n",
            exitCode: 0,
          }),
      },
    });
    const code = await runCli(
      ["session", "exec", "sess_1", "echo", "hi", "--cwd", "/tmp/app"],
      io,
      deps,
    );

    expect(code).toBe(0);
    expect(io.stdoutText()).toBe("sess_1:echo hi:/tmp/app\n");
    expect(io.stderrText()).toContain("warn\n");
    expect(io.stderrText()).toContain("command cmd_exec succeeded exit=0");
    expect(io.stderrText()).toContain("duration=42ms");
  });

  it("exits with a non-zero guest exit code and keeps ok true in --json mode", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessions: {
        exec: async () =>
          makeExecResult({ stdout: "boom\n", status: "failed", exitCode: 7 }),
      },
    });
    const code = await runCli(
      ["--json", "session", "exec", "sess_1", "false"],
      io,
      deps,
    );

    expect(code).toBe(7);
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      result: { exitCode: number; status: string; stdout: string };
    };
    expect(payload.ok).toBe(true);
    expect(payload.result.exitCode).toBe(7);
    expect(payload.result.status).toBe("failed");
    expect(io.stderrText()).toBe("");
  });

  it("exits 1 when a failed command reports no exit code", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessions: {
        exec: async () =>
          makeExecResult({ status: "timed_out", exitCode: null }),
      },
    });
    expect(
      await runCli(
        ["--json", "session", "exec", "sess_1", "sleep", "60"],
        io,
        deps,
      ),
    ).toBe(1);
  });

  it("forwards --timeout-seconds and KUBIK_DEFAULT_TIMEOUT_SECONDS", async () => {
    const captured: Array<{ timeoutSeconds?: number }> = [];
    const io = makeMockCliIo({
      ...REMOTE_ENV,
      KUBIK_DEFAULT_TIMEOUT_SECONDS: "45",
    });
    const { deps } = remoteDeps({
      sessions: {
        exec: async (_sessionId, _command, opts) => {
          captured.push({ timeoutSeconds: opts?.timeoutSeconds });
          return makeExecResult({});
        },
      },
    });
    await runCli(["--json", "session", "exec", "sess_1", "true"], io, deps);
    await runCli(
      ["--json", "session", "exec", "sess_1", "true", "--timeout", "120"],
      io,
      deps,
    );

    expect(captured).toEqual([{ timeoutSeconds: 45 }, { timeoutSeconds: 120 }]);
  });

  it("redacts secrets from exec error envelopes", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessions: {
        exec: async () => {
          throw new KubikError(
            409,
            "conflict",
            "Session is closed for key kbk_test_secret_123",
            false,
          );
        },
      },
    });
    const code = await runCli(
      ["--json", "session", "exec", "sess_1", "true"],
      io,
      deps,
    );

    expect(code).toBe(1);
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("conflict");
    expect(envelope.error.message).toContain("[REDACTED]");
    expect(io.stderrText()).not.toContain("kbk_test_secret_123");
  });
});

describe("kubik session start and cmd", () => {
  it("starts a detached Session Command and prints its handle", async () => {
    const calls: Array<{ call: string; payload?: unknown }> = [];
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      onCall: (call, payload) => calls.push({ call, payload }),
    });
    const code = await runCli(
      [
        "--json",
        "session",
        "start",
        "sess_1",
        "npm",
        "run",
        "e2e",
        "--cwd",
        "/tmp/app",
        "--idempotency-key",
        "idem_2",
      ],
      io,
      deps,
    );

    expect(code).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      command: {
        commandId: string;
        commandNumber: number;
        status: string;
        deduplicated: boolean;
      };
    };
    expect(payload.ok).toBe(true);
    expect(payload.command).toMatchObject({
      commandId: "cmd_1",
      commandNumber: 1,
      status: "running",
      deduplicated: false,
    });
    expect(
      calls.find((entry) => entry.call === "sessions.startCommand")?.payload,
    ).toMatchObject({
      sessionId: "sess_1",
      command: "npm run e2e",
      cwd: "/tmp/app",
      idempotencyKey: "idem_2",
    });
  });

  it("rejects --timeout-seconds for detached commands", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    const code = await runCli(
      [
        "--json",
        "session",
        "start",
        "sess_1",
        "npm",
        "run",
        "e2e",
        "--timeout",
        "30",
      ],
      io,
      deps,
    );

    expect(code).toBe(1);
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("bad_request");
    expect(envelope.error.hint).toContain("session cmd wait");
  });

  it("gets a detached Session Command and streams its logs in human mode", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessionOptions: {
        commands: [
          makeSessionCommandInfo({ _id: "cmd_seeded", sessionId: "sess_1" }),
        ],
      },
      sessions: {
        getCommand: async (sessionId, commandId) => ({
          command: makeSessionCommandInfo({
            _id: commandId,
            sessionId,
            status: "running",
            command: "npm run e2e",
          }),
          logs: [
            {
              _id: "slog_1",
              _creationTime: 1,
              sessionId,
              commandId,
              seq: 1,
              stream: "stdout",
              text: "step 1\n",
              ts: 1,
            },
            {
              _id: "slog_2",
              _creationTime: 2,
              sessionId,
              commandId,
              seq: 2,
              stream: "stderr",
              text: "warn\n",
              ts: 2,
            },
          ],
          nextAfterSeq: 2,
        }),
      },
    });
    const code = await runCli(
      ["session", "cmd", "get", "sess_1", "cmd_seeded"],
      io,
      deps,
    );

    expect(code).toBe(0);
    expectKeyValue(io.stdoutText(), "commandId", "cmd_seeded");
    expectKeyValue(io.stdoutText(), "status", "running");
    expectKeyValue(io.stdoutText(), "command", "npm run e2e");
    expect(io.stdoutText()).toContain("step 1\n");
    expect(io.stderrText()).toBe("warn\n");
  });

  it("returns command detail JSON and a not_found envelope for unknown commands", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const run = remoteDeps({
      sessionOptions: {
        commands: [makeSessionCommandInfo({ _id: "cmd_json" })],
      },
    });
    expect(
      await runCli(
        ["--json", "session", "cmd", "get", "sess_1", "cmd_json"],
        io,
        run.deps,
      ),
    ).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      command: { command: { _id: string } };
    };
    expect(payload.ok).toBe(true);
    expect(payload.command.command._id).toBe("cmd_json");

    const missIo = makeMockCliIo(REMOTE_ENV);
    expect(
      await runCli(
        ["--json", "session", "cmd", "get", "sess_1", "cmd_missing"],
        missIo,
        run.deps,
      ),
    ).toBe(1);
    expect(lastEnvelope(missIo).error.code).toBe("not_found");
  });

  it("waits for a detached command, streams output, and emits JSONL log plus summary", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessionOptions: {
        commands: [makeSessionCommandInfo({ _id: "cmd_wait" })],
        waitChunks: [
          { stream: "stdout", text: "a\n" },
          { stream: "stderr", text: "b\n" },
          { stream: "stdout", text: "c\n" },
        ],
      },
    });
    const code = await runCli(
      [
        "--json",
        "session",
        "cmd",
        "wait",
        "sess_1",
        "cmd_wait",
        "--wait-timeout-ms",
        "2500",
      ],
      io,
      deps,
    );

    expect(code).toBe(0);
    const records = parseJsonLines(io.stdoutText()) as Array<
      Record<string, unknown>
    >;
    // Streams are only flushed on completion so cross-chunk redaction is never
    // broken when stdout and stderr interleave.
    expect(records).toHaveLength(3);
    expect(records[0]).toMatchObject({
      type: "log",
      commandId: "cmd_wait",
      stream: "stdout",
      chunk: "a\nc\n",
    });
    expect(records[1]).toMatchObject({
      type: "log",
      commandId: "cmd_wait",
      stream: "stderr",
      chunk: "b\n",
    });
    const summary = records[2] as { type: string; [key: string]: unknown };
    expect(summary.type).toBe("summary");
    expect(summary).toMatchObject({
      ok: true,
      sessionId: "sess_1",
      commandId: "cmd_wait",
      status: "succeeded",
      exitCode: 0,
      durationMs: 1250,
    });
    expect(io.stderrText()).toBe("");
  });

  it("redacts a stdout secret split across an interleaved stderr chunk while waiting", async () => {
    const secret = "workspace-Q7X2mZ9pLk4T";
    const io = makeMockCliIo({
      ...REMOTE_ENV,
      KUBIK_API_KEY: secret,
    });
    const { deps } = remoteDeps({
      sessionOptions: {
        commands: [makeSessionCommandInfo({ _id: "cmd_split_secret" })],
        waitChunks: [
          { stream: "stdout", text: "k=workspace-Q7X2" },
          { stream: "stderr", text: "warn\n" },
          { stream: "stdout", text: "mZ9pLk4T\n" },
        ],
      },
    });
    const code = await runCli(
      ["--json", "session", "cmd", "wait", "sess_1", "cmd_split_secret"],
      io,
      deps,
    );

    expect(code).toBe(0);
    const records = parseJsonLines(io.stdoutText()) as Array<
      Record<string, unknown>
    >;
    const logRecords = records.filter((record) => record.type === "log");
    const stdoutText = logRecords
      .filter((record) => record.stream === "stdout")
      .map((record) => String(record.chunk))
      .join("");
    const stderrText = logRecords
      .filter((record) => record.stream === "stderr")
      .map((record) => String(record.chunk))
      .join("");

    expect(stdoutText).toBe("k=[REDACTED]\n");
    expect(stderrText).toBe("warn\n");
    expect(io.stdoutText()).not.toContain(secret);
    expect(io.stdoutText()).not.toContain("workspace-Q7X2");
    expect(io.stdoutText()).not.toContain("mZ9pLk4T");
  });

  it("streams detached command output to stdout/stderr in human mode", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessionOptions: {
        commands: [makeSessionCommandInfo({ _id: "cmd_human" })],
        waitChunks: [
          { stream: "stdout", text: "out\n" },
          { stream: "stderr", text: "err\n" },
        ],
        waitExitCode: 3,
      },
    });
    const code = await runCli(
      ["session", "cmd", "wait", "sess_1", "cmd_human"],
      io,
      deps,
    );

    expect(code).toBe(3);
    expect(io.stdoutText()).toBe("out\n");
    expect(io.stderrText()).toContain("err\n");
    expect(io.stderrText()).toContain(
      "command cmd_human failed exit=3 mode=detached",
    );
  });

  it("detaches without killing the command on SIGINT and exits 130", async () => {
    const calls: string[] = [];
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      onCall: (call) => calls.push(call),
      sessionOptions: {
        commands: [makeSessionCommandInfo({ _id: "cmd_detach" })],
      },
      sessions: {
        waitCommand: async (_sessionId, _commandId, opts) =>
          await new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener("abort", () =>
              reject(createAbortError()),
            );
            setTimeout(() => io.triggerSignal("SIGINT"), 0);
          }),
      },
    });
    const code = await runCli(
      ["--json", "session", "cmd", "wait", "sess_1", "cmd_detach"],
      io,
      deps,
    );

    expect(code).toBe(130);
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("aborted");
    expect(envelope.error.message).toContain("Interrupted by SIGINT");
    expect(envelope.error.hint).toContain("keeps running");
    expect(calls).not.toContain("sessions.killCommand");
  });

  it("exits 143 on SIGTERM while waiting", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessionOptions: {
        commands: [makeSessionCommandInfo({ _id: "cmd_term" })],
      },
      sessions: {
        waitCommand: async (_sessionId, _commandId, opts) =>
          await new Promise((_resolve, reject) => {
            opts?.signal?.addEventListener("abort", () =>
              reject(createAbortError()),
            );
            setTimeout(() => io.triggerSignal("SIGTERM"), 0);
          }),
      },
    });
    const code = await runCli(
      ["session", "cmd", "wait", "sess_1", "cmd_term"],
      io,
      deps,
    );

    expect(code).toBe(143);
    expect(io.stderrText()).toContain("kubik: error aborted");
    expect(io.stderrText()).toContain("Interrupted by SIGTERM");
  });

  it("surfaces wait timeouts as timeout envelopes", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessionOptions: {
        commands: [makeSessionCommandInfo({ _id: "cmd_slow" })],
        waitForever: true,
      },
    });
    const code = await runCli(
      [
        "--json",
        "session",
        "cmd",
        "wait",
        "sess_1",
        "cmd_slow",
        "--wait-timeout-ms",
        "5",
      ],
      io,
      deps,
    );

    expect(code).toBe(1);
    expect(lastEnvelope(io).error.code).toBe("timeout");
  });

  it("kills a detached Session Command", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessionOptions: {
        commands: [makeSessionCommandInfo({ _id: "cmd_kill" })],
      },
    });
    const code = await runCli(
      ["--json", "session", "cmd", "kill", "sess_1", "cmd_kill"],
      io,
      deps,
    );

    expect(code).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      kill: { commandId: string; status: string; alreadyTerminal: boolean };
    };
    expect(payload.ok).toBe(true);
    expect(payload.kill).toEqual({
      commandId: "cmd_kill",
      status: "killed",
      alreadyTerminal: false,
    });
  });
});

describe("kubik session preview", () => {
  it("prints the signed Preview URL intact in human mode", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    const code = await runCli(
      ["session", "preview", "sess_1", "8080"],
      io,
      deps,
    );

    expect(code).toBe(0);
    expect(io.stdoutText()).toContain(`url: ${MOCK_PREVIEW_URL}`);
    expect(io.stdoutText()).toContain("access: signed");
    expect(io.stdoutText()).toContain("port: 8080");
    expect(io.stdoutText()).not.toContain("[REDACTED]");
  });

  it("prints the signed Preview URL intact in --json mode", async () => {
    const calls: Array<{ call: string; payload?: unknown }> = [];
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      onCall: (call, payload) => calls.push({ call, payload }),
    });
    const code = await runCli(
      [
        "--json",
        "session",
        "preview",
        "sess_1",
        "3000",
        "--access",
        "public",
        "--ttl",
        "600",
      ],
      io,
      deps,
    );

    expect(code).toBe(0);
    expect(io.stdoutText()).toContain(MOCK_PREVIEW_URL);
    expect(io.stdoutText()).toContain("tok_live_abc123");
    expect(io.stdoutText()).not.toContain("[REDACTED]");
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      preview: { url: string; access: string; port: number };
    };
    expect(payload.ok).toBe(true);
    expect(payload.preview.url).toBe(MOCK_PREVIEW_URL);
    expect(payload.preview.access).toBe("public");
    expect(payload.preview.port).toBe(3000);
    expect(
      calls.find((entry) => entry.call === "sessions.getPreviewUrl")?.payload,
    ).toMatchObject({ port: 3000, access: "public", ttlSeconds: 600 });
  });

  it("returns the Provider preview TTL when reported", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessions: {
        getPreviewUrl: async (_sessionId, port) =>
          makePreviewUrl({ port, expiresAt: null }),
      },
    });
    expect(
      await runCli(
        ["--json", "session", "preview", "sess_1", "8080"],
        io,
        deps,
      ),
    ).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as {
      preview: { expiresAt: number | null };
    };
    expect(payload.preview.expiresAt).toBeNull();
  });

  it("redacts preview tokens from error envelopes", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessions: {
        getPreviewUrl: async () => {
          throw new KubikError(
            502,
            "preview_unsupported",
            `Provider preview failed for ${MOCK_PREVIEW_URL}`,
            false,
          );
        },
      },
    });
    const code = await runCli(
      ["--json", "session", "preview", "sess_1", "8080"],
      io,
      deps,
    );

    expect(code).toBe(1);
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("preview_unsupported");
    expect(envelope.error.message).toContain("[REDACTED]");
    expect(io.stderrText()).not.toContain("tok_live_abc123");
    expect(io.stderrText()).not.toContain("sandboxabcdef1234");
  });
});

describe("kubik session read and write", () => {
  it("writes raw file bytes to stdout in human mode", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessionOptions: { files: { "/tmp/hello.txt": "hello\n" } },
    });
    const code = await runCli(
      ["session", "read", "sess_1", "/tmp/hello.txt"],
      io,
      deps,
    );

    expect(code).toBe(0);
    expect(io.stdoutText()).toBe("hello\n");
  });

  it("writes exact bytes to --out and reports the path", async () => {
    const outPath = tempPath("read-out.txt");
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessionOptions: { files: { "/tmp/hello.txt": "hello world\n" } },
    });
    const code = await runCli(
      [
        "--json",
        "session",
        "read",
        "sess_1",
        "/tmp/hello.txt",
        "--out",
        outPath,
      ],
      io,
      deps,
    );

    expect(code).toBe(0);
    expect(await readFile(outPath, "utf8")).toBe("hello world\n");
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      path: string;
      outPath: string;
      bytes: number;
    };
    expect(payload).toEqual({
      ok: true,
      path: "/tmp/hello.txt",
      outPath,
      bytes: 12,
    });
  });

  it("returns utf8 content in --json mode and base64 for binary files", async () => {
    const textIo = makeMockCliIo(REMOTE_ENV);
    const textRun = remoteDeps({
      sessionOptions: { files: { "/tmp/hello.txt": "hello\n" } },
    });
    expect(
      await runCli(
        ["--json", "session", "read", "sess_1", "/tmp/hello.txt"],
        textIo,
        textRun.deps,
      ),
    ).toBe(0);
    expect(JSON.parse(textIo.stdoutText())).toEqual({
      ok: true,
      path: "/tmp/hello.txt",
      bytes: 6,
      encoding: "utf8",
      content: "hello\n",
    });

    const binary = new Uint8Array([0, 1, 2, 255]);
    const binIo = makeMockCliIo(REMOTE_ENV);
    const binRun = remoteDeps({
      sessionOptions: { files: { "/tmp/blob.bin": binary } },
    });
    expect(
      await runCli(
        ["--json", "session", "read", "sess_1", "/tmp/blob.bin"],
        binIo,
        binRun.deps,
      ),
    ).toBe(0);
    expect(JSON.parse(binIo.stdoutText())).toEqual({
      ok: true,
      path: "/tmp/blob.bin",
      bytes: 4,
      encoding: "base64",
      content: Buffer.from(binary).toString("base64"),
    });
  });

  it("enforces --max-bytes before printing content", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessionOptions: { files: { "/tmp/hello.txt": "hello\n" } },
    });
    const code = await runCli(
      [
        "--json",
        "session",
        "read",
        "sess_1",
        "/tmp/hello.txt",
        "--max-bytes",
        "4",
      ],
      io,
      deps,
    );

    expect(code).toBe(1);
    expect(io.stdoutText()).toBe("");
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("payload_too_large");
    expect(envelope.error.details).toMatchObject({
      path: "/tmp/hello.txt",
      bytes: 6,
      maxBytes: 4,
    });
  });

  it("surfaces missing remote files as not_found", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    expect(
      await runCli(
        ["--json", "session", "read", "sess_1", "/tmp/none"],
        io,
        deps,
      ),
    ).toBe(1);
    expect(lastEnvelope(io).error.code).toBe("not_found");
  });

  it("uploads a local file with --in and reports the byte length", async () => {
    const inPath = tempPath("write-in.txt");
    await writeFile(inPath, "payload");
    const calls: Array<{ call: string; payload?: unknown }> = [];
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      onCall: (call, payload) => calls.push({ call, payload }),
    });
    const code = await runCli(
      ["--json", "session", "write", "sess_1", "/tmp/up.txt", "--in", inPath],
      io,
      deps,
    );

    expect(code).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      upload: { ok: boolean; path: string; byteLength: number };
    };
    expect(payload.ok).toBe(true);
    expect(payload.upload).toEqual({
      ok: true,
      path: "/tmp/up.txt",
      byteLength: 7,
    });
    expect(
      calls.find((entry) => entry.call === "sessions.files.write")?.payload,
    ).toMatchObject({
      sessionId: "sess_1",
      path: "/tmp/up.txt",
      byteLength: 7,
    });
  });

  it("uploads piped stdin and reports a human summary", async () => {
    const io = makeMockCliIo(REMOTE_ENV, { stdin: "piped data\n" });
    const { deps } = remoteDeps();
    const code = await runCli(
      ["session", "write", "sess_1", "/tmp/piped.txt"],
      io,
      deps,
    );

    expect(code).toBe(0);
    expect(io.stdinReads()).toBe(1);
    expectKeyValue(io.stdoutText(), "path", "/tmp/piped.txt");
    expectKeyValue(io.stdoutText(), "bytes", "11");
  });

  it("rejects an interactive terminal with no input before touching stdin", async () => {
    const io = makeMockCliIo(REMOTE_ENV, { stdinIsTTY: true });
    const calls: string[] = [];
    const { deps } = remoteDeps({ onCall: (call) => calls.push(call) });
    const code = await runCli(
      ["--json", "session", "write", "sess_1", "/tmp/tty.txt"],
      io,
      deps,
    );

    expect(code).toBe(1);
    expect(io.stdinReads()).toBe(0);
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("bad_request");
    expect(envelope.error.hint).toContain("--in");
    expect(calls).not.toContain("sessions.files.write");
  });

  it("treats an absent stdinIsTTY as interactive when isTTY is set", async () => {
    const { stdinIsTTY: _stdinIsTTY, ...base } = makeMockCliIo(REMOTE_ENV);
    const io: MockCliIo = { ...base, isTTY: true };
    const { deps } = remoteDeps();
    const code = await runCli(
      ["--json", "session", "write", "sess_1", "/tmp/tty.txt"],
      io,
      deps,
    );

    expect(code).toBe(1);
    expect(lastEnvelope(io).error.code).toBe("bad_request");
    expect(io.stdinReads()).toBe(0);
  });

  it("rejects stdin over the 25 MiB cap before uploading", async () => {
    const io = makeMockCliIo(REMOTE_ENV, {
      stdin: new Uint8Array(MAX_SESSION_TRANSFER_BYTES + 1),
    });
    const calls: string[] = [];
    const { deps } = remoteDeps({ onCall: (call) => calls.push(call) });
    const code = await runCli(
      ["--json", "session", "write", "sess_1", "/tmp/big.bin"],
      io,
      deps,
    );

    expect(code).toBe(1);
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("payload_too_large");
    expect(envelope.error.details).toMatchObject({
      bytes: MAX_SESSION_TRANSFER_BYTES + 1,
    });
    expect(calls).not.toContain("sessions.files.write");
  });

  it("rejects an oversized --in file before reading it", async () => {
    const inPath = tempPath("write-big.bin");
    await writeFile(inPath, new Uint8Array(MAX_SESSION_TRANSFER_BYTES + 1));
    const calls: string[] = [];
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({ onCall: (call) => calls.push(call) });
    const code = await runCli(
      ["--json", "session", "write", "sess_1", "/tmp/big.bin", "--in", inPath],
      io,
      deps,
    );

    expect(code).toBe(1);
    expect(lastEnvelope(io).error.code).toBe("payload_too_large");
    expect(calls).not.toContain("sessions.files.write");
    expect((await stat(inPath)).size).toBe(MAX_SESSION_TRANSFER_BYTES + 1);
  });

  it("reports a missing --in file as bad_request", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    const code = await runCli(
      [
        "--json",
        "session",
        "write",
        "sess_1",
        "/tmp/up.txt",
        "--in",
        tempPath("does-not-exist.txt"),
      ],
      io,
      deps,
    );

    expect(code).toBe(1);
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("bad_request");
    expect(envelope.error.hint).toContain("local path");
  });
});

describe("kubik session renew, close, and kill", () => {
  it("requires --ttl for renew", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    const code = await runCli(
      ["--json", "session", "renew", "sess_1"],
      io,
      deps,
    );

    expect(code).toBe(1);
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("bad_request");
    expect(envelope.error.hint).toContain("--ttl");
  });

  it("renews a Session TTL and prints the new deadline", async () => {
    const calls: Array<{ call: string; payload?: unknown }> = [];
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      onCall: (call, payload) => calls.push({ call, payload }),
    });
    const code = await runCli(
      ["--json", "session", "renew", "sess_1", "--ttl", "7200"],
      io,
      deps,
    );

    expect(code).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      renew: {
        sessionId: string;
        ttlSeconds: number;
        providerRenewed: boolean;
      };
    };
    expect(payload.ok).toBe(true);
    expect(payload.renew).toMatchObject({
      sessionId: "sess_1",
      ttlSeconds: 7200,
      providerRenewed: true,
    });
    expect(
      calls.find((entry) => entry.call === "sessions.renewTtl")?.payload,
    ).toMatchObject({ sessionId: "sess_1", ttlSeconds: 7200 });
  });

  it("closes a Session and leaves it closed for later reads", async () => {
    const client = makeMockKubikClient();
    const deps: CliDeps = {
      clientFactory: () => client,
      pollIntervalMs: 1,
    };
    const closeIo = makeMockCliIo(REMOTE_ENV);
    expect(
      await runCli(["--json", "session", "close", "sess_1"], closeIo, deps),
    ).toBe(0);
    const closed = JSON.parse(closeIo.stdoutText()) as {
      close: { sessionId: string; status: string; alreadyTerminal: boolean };
    };
    expect(closed.close).toMatchObject({
      sessionId: "sess_1",
      status: "closed",
      alreadyTerminal: false,
    });

    const getIo = makeMockCliIo(REMOTE_ENV);
    expect(
      await runCli(["--json", "session", "get", "sess_1"], getIo, deps),
    ).toBe(0);
    const detail = JSON.parse(getIo.stdoutText()) as {
      session: { session: { status: string } };
    };
    expect(detail.session.session.status).toBe("closed");
  });

  it("force-kills a Session", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    const code = await runCli(
      ["--json", "session", "kill", "sess_1"],
      io,
      deps,
    );

    expect(code).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      kill: { sessionId: string; status: string; costSettled: boolean };
    };
    expect(payload.ok).toBe(true);
    expect(payload.kill).toMatchObject({
      sessionId: "sess_1",
      status: "killed",
      costSettled: true,
    });
  });
});

describe("kubik session argument errors", () => {
  it("returns JSON error envelopes for invalid ports and missing IDs", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    expect(
      await runCli(
        ["--json", "session", "preview", "sess_1", "70000"],
        io,
        deps,
      ),
    ).toBe(1);
    expect(lastEnvelope(io).error.code).toBe("bad_request");

    const io2 = makeMockCliIo(REMOTE_ENV);
    expect(await runCli(["--json", "session", "get"], io2, deps)).toBe(1);
    expect(lastEnvelope(io2).error.code).toBe("bad_request");

    const io3 = makeMockCliIo(REMOTE_ENV);
    expect(
      await runCli(["--json", "session", "cmd", "wait", "sess_1"], io3, deps),
    ).toBe(1);
    expect(lastEnvelope(io3).error.code).toBe("bad_request");
  });
});

describe("kubik session --env and --secret-env", () => {
  it("forwards --env with values containing = and displays names only", async () => {
    const calls: Array<{ call: string; payload?: unknown }> = [];
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      onCall: (call, payload) => calls.push({ call, payload }),
      sessionOptions: { sessions: [] },
    });
    const code = await runCli(
      [
        "--json",
        "session",
        "create",
        "--env",
        "NODE_ENV=production",
        "--env",
        "URL=https://a?b=1",
      ],
      io,
      deps,
    );

    expect(code).toBe(0);
    const create = calls.find((entry) => entry.call === "sessions.create");
    expect(create?.payload).toMatchObject({
      env: { NODE_ENV: "production", URL: "https://a?b=1" },
    });
    expect(
      (create?.payload as { secrets?: unknown } | undefined)?.secrets,
    ).toBeUndefined();
    const payload = JSON.parse(io.stdoutText()) as {
      session: { envNames?: string[] };
    };
    expect(payload.session.envNames).toEqual(["NODE_ENV", "URL"]);

    const humanIo = makeMockCliIo(REMOTE_ENV);
    const human = await runCli(
      ["session", "create", "--env", "NODE_ENV=production"],
      humanIo,
      deps,
    );
    expect(human).toBe(0);
    expectKeyValue(humanIo.stdoutText(), "env", "NODE_ENV");
    expect(humanIo.stdoutText()).not.toContain("production");
  });

  it("reads --secret-env values from the environment and redacts them everywhere", async () => {
    const secret = "sk_live_cli_secret_7781";
    const calls: Array<{ call: string; payload?: unknown }> = [];
    const io = makeMockCliIo({ ...REMOTE_ENV, OPENAI_API_KEY: secret });
    const { deps } = remoteDeps({
      onCall: (call, payload) => calls.push({ call, payload }),
      sessionOptions: { sessions: [] },
      sessions: {
        exec: async () =>
          makeExecResult({
            stdout: `key=${secret}\n`,
            stderr: `${secret}\n`,
          }),
      },
    });

    const code = await runCli(
      [
        "session",
        "create",
        "--secret-env",
        "OPENAI_API_KEY",
        "--env",
        "NODE_ENV=production",
      ],
      io,
      deps,
    );
    expect(code).toBe(0);
    const create = calls.find((entry) => entry.call === "sessions.create");
    expect(
      (create?.payload as { secrets?: Record<string, string> } | undefined)
        ?.secrets,
    ).toEqual({ OPENAI_API_KEY: secret });
    expect(io.stdoutText()).toContain("OPENAI_API_KEY");
    expect(io.stdoutText()).not.toContain(secret);
    expect(io.stderrText()).not.toContain(secret);

    const execIo = makeMockCliIo({ ...REMOTE_ENV, OPENAI_API_KEY: secret });
    const execCode = await runCli(
      [
        "session",
        "exec",
        "sess_1",
        "node",
        "app.js",
        "--secret-env",
        "OPENAI_API_KEY",
      ],
      execIo,
      deps,
    );
    expect(execCode).toBe(0);
    expect(execIo.stdoutText()).toContain("[REDACTED]");
    expect(execIo.stdoutText()).not.toContain(secret);
    expect(execIo.stderrText()).not.toContain(secret);
  });

  it("rejects --secret-env KEY=VALUE without echoing the value", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({ sessionOptions: { sessions: [] } });
    const code = await runCli(
      [
        "--json",
        "session",
        "create",
        "--secret-env",
        "OPENAI_API_KEY=sk_inline_value_42",
      ],
      io,
      deps,
    );

    expect(code).toBe(1);
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("bad_request");
    expect(envelope.error.message).toContain("OPENAI_API_KEY");
    expect(envelope.error.message).not.toContain("sk_inline_value_42");
    expect(envelope.error.hint).toContain("never enters shell argv or history");
    expect(io.stderrText()).not.toContain("sk_inline_value_42");
  });

  it("rejects an unset --secret-env name and names the missing variable", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({ sessionOptions: { sessions: [] } });
    const code = await runCli(
      ["--json", "session", "create", "--secret-env", "MISSING_SECRET"],
      io,
      deps,
    );

    expect(code).toBe(1);
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("bad_request");
    expect(envelope.error.message).toContain("MISSING_SECRET");
  });

  it("starts detached commands with env and secret values from the environment", async () => {
    const secret = "start_secret_value_5512";
    const calls: Array<{ call: string; payload?: unknown }> = [];
    const io = makeMockCliIo({ ...REMOTE_ENV, DB_PASSWORD: secret });
    const { deps } = remoteDeps({
      onCall: (call, payload) => calls.push({ call, payload }),
    });
    const code = await runCli(
      [
        "--json",
        "session",
        "start",
        "sess_1",
        "npm",
        "run",
        "build",
        "--secret-env",
        "DB_PASSWORD",
        "--env",
        "CI=1",
      ],
      io,
      deps,
    );

    expect(code).toBe(0);
    const start = calls.find((entry) => entry.call === "sessions.startCommand");
    expect(start?.payload).toMatchObject({
      env: { CI: "1" },
      secrets: { DB_PASSWORD: secret },
    });
    expect(io.stdoutText()).not.toContain(secret);
    expect(io.stderrText()).not.toContain(secret);
  });

  it("rejects overlap, reserved names, invalid names, and duplicate --env keys", async () => {
    const secret = "overlap_secret_value";
    const cases: Array<{ argv: string[]; expected: string }> = [
      {
        argv: [
          "session",
          "create",
          "--env",
          "DB_PASSWORD=plain",
          "--secret-env",
          "DB_PASSWORD",
        ],
        expected: "both env and secrets",
      },
      {
        argv: ["session", "create", "--env", "LD_PRELOAD=/tmp/evil.so"],
        expected: "reserved",
      },
      {
        argv: ["session", "create", "--secret-env", "KUBIK_API_KEY"],
        expected: "reserved",
      },
      {
        argv: ["session", "create", "--env", "1BAD-NAME=1"],
        expected: "Invalid env variable name",
      },
      {
        argv: ["session", "create", "--env", "NODE_ENV"],
        expected: "expected KEY=VALUE",
      },
      {
        argv: [
          "session",
          "create",
          "--env",
          "NODE_ENV=production",
          "--env",
          "NODE_ENV=test",
        ],
        expected: 'Duplicate --env key "NODE_ENV"',
      },
    ];

    for (const testCase of cases) {
      const io = makeMockCliIo({ ...REMOTE_ENV, DB_PASSWORD: secret });
      const { deps } = remoteDeps({ sessionOptions: { sessions: [] } });
      const code = await runCli(["--json", ...testCase.argv], io, deps);
      expect(code).toBe(1);
      const envelope = lastEnvelope(io);
      expect(envelope.error.code).toBe("bad_request");
      expect(envelope.error.message).toContain(testCase.expected);
      expect(io.stderrText()).not.toContain(secret);
      expect(io.stdoutText()).not.toContain(secret);
    }
  });

  it("rejects --env and --secret-env on session list and session get", async () => {
    const { deps } = remoteDeps();
    for (const argv of [
      ["session", "list", "--env", "A=1"],
      ["session", "list", "--secret-env", "A"],
      ["session", "get", "sess_1", "--env", "A=1"],
      ["session", "get", "sess_1", "--secret-env", "A"],
    ]) {
      const io = makeMockCliIo({ ...REMOTE_ENV, A: "secret_value_a" });
      expect(await runCli(["--json", ...argv], io, deps)).toBe(1);
      const envelope = lastEnvelope(io);
      expect(envelope.error.code).toBe("bad_request");
      expect(envelope.error.message).toContain("Unknown option");
      expect(io.stderrText()).not.toContain("secret_value_a");
    }
  });

  it("renders Session env and secret names in session get human output", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      sessionOptions: {
        sessions: [
          makeSessionInfo({
            envNames: ["NODE_ENV"],
            secretNames: ["OPENAI_API_KEY"],
          }),
        ],
      },
    });
    const code = await runCli(["session", "get", "sess_1"], io, deps);

    expect(code).toBe(0);
    expectKeyValue(io.stdoutText(), "env", "NODE_ENV");
    expectKeyValue(io.stdoutText(), "secrets", "OPENAI_API_KEY");
  });
});
