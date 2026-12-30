// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createAbortError,
  createStandaloneClient,
  KubikError,
  type PlanOptions,
  type RunOptions,
} from "@kubik-dev/sdk";
import {
  createArchilAdapter,
  type ArchilClientLike,
  type ArchilSandboxLike,
} from "@kubik-dev/sdk/providers/archil";
import { runCli, type CliDeps } from "./cli.js";
import { CLI_VERSION } from "./constants.js";
import type { CliErrorEnvelope } from "./errors.js";
import {
  makeMockCliIo,
  makeMockKubikClient,
  makePlan,
  makeProviderInfo,
  makeRaceDetail,
  makeRunDetail,
  type MockCliIo,
  type MockKubikClientOverrides,
} from "./testHelpers.js";

const REMOTE_ENV = { KUBIK_API_KEY: "kbk_test_secret_123" };
const STANDALONE_ENV = { DAYTONA_API_KEY: "dtn_test_secret_456" };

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

describe("runCli meta commands", () => {
  it("prints the version and exits 0 for --version", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    const code = await runCli(["--version"], io, deps);
    expect(code).toBe(0);
    expect(io.stdoutText()).toBe(`${CLI_VERSION}\n`);
  });

  it("prints root help and exits 0 for --help and bare invocation", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    expect(await runCli(["--help"], io, deps)).toBe(0);
    expect(io.stdoutText()).toContain("Usage: kubik");
    const io2 = makeMockCliIo(REMOTE_ENV);
    expect(await runCli([], io2, deps)).toBe(0);
    expect(io2.stdoutText()).toContain("Usage: kubik");
  });

  it("rejects unknown commands with a bad_request envelope", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    const code = await runCli(["--json", "bogus"], io, deps);
    expect(code).toBe(1);
    expect(lastEnvelope(io).error.code).toBe("bad_request");
  });

  it("fails with no_credentials when no mode is configured", async () => {
    const io = makeMockCliIo({});
    const { deps } = remoteDeps();
    const code = await runCli(["--json", "status"], io, deps);
    expect(code).toBe(1);
    expect(lastEnvelope(io).error.code).toBe("no_credentials");
  });

  it("redacts known secrets from error envelopes", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      providers: async () => {
        throw new KubikError(
          401,
          "unauthenticated",
          `request failed with key ${REMOTE_ENV.KUBIK_API_KEY}`,
          false,
        );
      },
    });
    const code = await runCli(["--json", "status"], io, deps);
    expect(code).toBe(1);
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("unauthenticated");
    expect(io.stderrText()).not.toContain(REMOTE_ENV.KUBIK_API_KEY);
    expect(envelope.error.message).toContain("[REDACTED]");
  });
});

describe("status command", () => {
  it("reports mode, baseUrl, provider counts, and plan readiness in --json mode", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      providers: async () => [
        makeProviderInfo({ providerId: "daytona", status: "healthy" }),
        makeProviderInfo({ providerId: "instabox", status: "degraded" }),
        makeProviderInfo({ providerId: "boxd", status: "unconfigured" }),
      ],
    });
    const code = await runCli(["--json", "status"], io, deps);
    expect(code).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as Record<string, unknown>;
    expect(payload.ok).toBe(true);
    expect(payload.mode).toBe("remote");
    expect(payload.baseUrl).toBe("https://api.kubik.my.id");
    expect(payload.byokProviders).toEqual([]);
    expect(payload.providers).toEqual({ total: 3, configured: 2, healthy: 1 });
    expect(payload.ready).toBe(true);
    const plan = payload.plan as Record<string, unknown>;
    expect(plan.ok).toBe(true);
  });

  it("lists active BYOK Provider names without secret values", async () => {
    const io = makeMockCliIo({
      ...REMOTE_ENV,
      KUBIK_BYOK_DAYTONA_API_KEY: "dtn_byok_secret",
      KUBIK_BYOK_LUXOR_API_KEY: "lx_byok_secret",
      KUBIK_BYOK_MODAL_TOKEN_ID: "ak-modalByokId12345678",
      KUBIK_BYOK_MODAL_TOKEN_SECRET: "as-modalByokSec1234567",
      KUBIK_BYOK_MODAL_ENVIRONMENT: "staging",
      KUBIK_BYOK_VERCEL_TOKEN: "vercel-byok-token-value",
      KUBIK_BYOK_VERCEL_TEAM_ID: "team_byok",
      KUBIK_BYOK_VERCEL_PROJECT_ID: "prj_byok",
      KUBIK_BYOK_SPRITES_KEY: "fm2_spritesByokTokenValue1",
      KUBIK_BYOK_ARCHIL_KEY: "key-archilByokTokenValue1",
      KUBIK_BYOK_ARCHIL_REGION: "aws-us-east-1",
    });
    const { deps } = remoteDeps();
    const code = await runCli(["--json", "status"], io, deps);
    expect(code).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as Record<string, unknown>;
    expect(payload.byokProviders).toEqual([
      "daytona",
      "luxor",
      "modal",
      "vercel",
      "sprites",
      "archil",
    ]);
    expect(io.stdoutText()).not.toContain("dtn_byok_secret");
    expect(io.stdoutText()).not.toContain("lx_byok_secret");
    expect(io.stdoutText()).not.toContain("ak-modalByokId12345678");
    expect(io.stdoutText()).not.toContain("as-modalByokSec1234567");
    expect(io.stdoutText()).not.toContain("vercel-byok-token-value");
    expect(io.stdoutText()).not.toContain("fm2_spritesByokTokenValue1");
    expect(io.stdoutText()).not.toContain("key-archilByokTokenValue1");
  });

  it("prints a human report and exits 0 even when the plan is not ready (no --check)", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      plan: async () =>
        makePlan({
          ok: false,
          reason: "no_provider",
          message: "No Provider is configured",
          placement: null,
        }),
    });
    const code = await runCli(["status"], io, deps);
    expect(code).toBe(0);
    expect(io.stdoutText()).toContain("mode");
    expect(io.stdoutText()).toContain("remote");
    expect(io.stdoutText()).toContain("not ready");
    expect(io.stderrText()).toBe("");
  });

  it("exits 0 with --check when the plan is ready", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    expect(await runCli(["--json", "status", "--check"], io, deps)).toBe(0);
  });

  it("exits 1 with a mapped error envelope under --check when the plan is not ready", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      plan: async () =>
        makePlan({
          ok: false,
          reason: "all_in_cooldown",
          message: "All Providers are in Cooldown",
          placement: null,
        }),
    });
    const code = await runCli(["--json", "status", "--check"], io, deps);
    expect(code).toBe(1);
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("no_eligible_provider");
    expect(envelope.error.message).toContain("Cooldown");
  });

  it("works in Standalone mode and omits baseUrl", async () => {
    const io = makeMockCliIo(STANDALONE_ENV);
    const { deps } = remoteDeps();
    const code = await runCli(["--json", "status"], io, deps);
    expect(code).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as Record<string, unknown>;
    expect(payload.mode).toBe("standalone");
    expect(payload.baseUrl).toBeUndefined();
  });
});

describe("providers command", () => {
  it("identifies local containers in human output and keeps JSON structured", async () => {
    const { deps } = remoteDeps({
      providers: async () => [makeProviderInfo({ providerId: "docker" })],
    });
    const human = makeMockCliIo(REMOTE_ENV);
    expect(await runCli(["providers"], human, deps)).toBe(0);
    expect(human.stdoutText()).toMatch(/docker\s+local\s+healthy/);
    expect(human.stdoutText()).toContain("local container (not a VM)");

    const json = makeMockCliIo({ KUBIK_DOCKER_ENABLED: "1" });
    expect(await runCli(["providers", "--json"], json)).toBe(0);
    expect(JSON.parse(json.stdoutText()).providers).toContainEqual(
      expect.objectContaining({
        providerId: "docker",
        kind: "local",
        status: "healthy",
        hourlyUsd: 0,
      }),
    );
  });

  it("writes { ok: true, providers } in --json mode", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      providers: async () => [
        makeProviderInfo({ providerId: "daytona" }),
        makeProviderInfo({ providerId: "blaxel" }),
      ],
    });
    const code = await runCli(["--json", "providers"], io, deps);
    expect(code).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      providers: Array<{ providerId: string }>;
    };
    expect(payload.ok).toBe(true);
    expect(payload.providers.map((p) => p.providerId)).toEqual([
      "daytona",
      "blaxel",
    ]);
  });

  it("renders a table with all required columns in human mode", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    const code = await runCli(["providers"], io, deps);
    expect(code).toBe(0);
    const out = io.stdoutText();
    for (const header of [
      "Provider ID",
      "Status",
      "Boot ms",
      "Exec ms",
      "Hourly USD",
      "Image Kind",
      "Sizes",
      "Capabilities",
    ]) {
      expect(out).toContain(header);
    }
    expect(out).toContain("daytona");
    expect(out).toContain("healthy");
  });
});

describe("plan command", () => {
  it("prints the full Plan with ok at the top level and exits 0 when ready", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    const code = await runCli(
      ["--json", "plan", "run", "echo", "hi"],
      io,
      deps,
    );
    expect(code).toBe(0);
    const plan = JSON.parse(io.stdoutText()) as Record<string, unknown>;
    expect(plan.ok).toBe(true);
    expect(plan.reason).toBe("ok");
    expect(plan.kind).toBe("run");
    expect(plan).toHaveProperty("placement");
    expect(plan).toHaveProperty("walk");
    expect(io.stderrText()).toBe("");
  });

  it("exits 1 when plan.ok is false while still printing the Plan to stdout", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      plan: async () =>
        makePlan({
          ok: false,
          reason: "size_unsupported",
          message: "No Provider supports size xlarge",
          placement: null,
        }),
    });
    const code = await runCli(
      ["--json", "plan", "run", "--size", "xlarge"],
      io,
      deps,
    );
    expect(code).toBe(1);
    const plan = JSON.parse(io.stdoutText()) as Record<string, unknown>;
    expect(plan.ok).toBe(false);
    expect(plan.reason).toBe("size_unsupported");
    expect(io.stderrText()).toBe("");
  });

  it("forwards placement flags to client.plan", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    let captured: PlanOptions | undefined;
    const { deps } = remoteDeps({
      plan: async (opts) => {
        captured = opts;
        return makePlan();
      },
    });
    const code = await runCli(
      [
        "--json",
        "plan",
        "run",
        "--provider",
        "instabox",
        "--policy",
        "cheapest",
        "--size",
        "medium",
        "--require",
        "ports,gpu",
        "--timeout-seconds",
        "60",
        "echo",
        "hi",
      ],
      io,
      deps,
    );
    expect(code).toBe(0);
    expect(captured).toMatchObject({
      kind: "run",
      provider: "instabox",
      policy: "cheapest",
      size: "medium",
      require: ["ports", "gpu"],
    });
  });

  it("requires 2 to 4 --providers for plan race", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    const missing = await runCli(["--json", "plan", "race"], io, deps);
    expect(missing).toBe(1);
    expect(lastEnvelope(io).error.code).toBe("bad_request");

    const io2 = makeMockCliIo(REMOTE_ENV);
    const tooFew = await runCli(
      ["--json", "plan", "race", "--providers", "daytona"],
      io2,
      deps,
    );
    expect(tooFew).toBe(1);
    expect(lastEnvelope(io2).error.code).toBe("bad_request");
  });

  it("forwards providers for plan race", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    let captured: PlanOptions | undefined;
    const { deps } = remoteDeps({
      plan: async (opts) => {
        captured = opts;
        return makePlan({ kind: "race", strategy: "race" });
      },
    });
    const code = await runCli(
      ["--json", "plan", "race", "--providers", "daytona,instabox"],
      io,
      deps,
    );
    expect(code).toBe(0);
    expect(captured).toMatchObject({
      kind: "race",
      providers: ["daytona", "instabox"],
    });
  });

  it.each([["plan", "run"], ["plan", "run", "--byok"], ["status"]])(
    "sends configured Remote BYOK credentials on Run plans for: %s %s %s",
    async (...args) => {
      const io = makeMockCliIo({
        ...REMOTE_ENV,
        KUBIK_BYOK_SMOLMACHINES_API_KEY: "smol_byok_secret",
      });
      let captured: PlanOptions | undefined;
      const { deps } = remoteDeps({
        plan: async (opts) => {
          captured = opts;
          return makePlan({ kind: "run" });
        },
      });
      const argv = args.filter((arg) => arg !== undefined);
      expect(await runCli(["--json", ...argv], io, deps)).toBe(0);
      expect(captured).toMatchObject({
        kind: "run",
        byok: { smolmachinesApiKey: "smol_byok_secret" },
      });
      expect(io.stdoutText()).not.toContain("smol_byok_secret");
    },
  );

  it("never sends BYOK credentials for plan race", async () => {
    const io = makeMockCliIo({
      ...REMOTE_ENV,
      KUBIK_BYOK_DAYTONA_API_KEY: "dtn_byok_secret",
    });
    let captured: PlanOptions | undefined;
    const { deps } = remoteDeps({
      plan: async (opts) => {
        captured = opts;
        return makePlan({ kind: "race", strategy: "race" });
      },
    });
    const argv = ["--json", "plan", "race", "--providers", "daytona,instabox"];
    expect(await runCli(argv, io, deps)).toBe(0);
    expect(captured && "byok" in captured).toBe(false);
  });

  it("sends configured Remote BYOK credentials for plan session", async () => {
    const io = makeMockCliIo({
      ...REMOTE_ENV,
      KUBIK_BYOK_DAYTONA_API_KEY: "dtn_byok_secret",
    });
    let captured: PlanOptions | undefined;
    const { deps } = remoteDeps({
      plan: async (opts) => {
        captured = opts;
        return makePlan({ kind: "session" });
      },
    });
    const code = await runCli(
      ["--json", "plan", "session", "--ttl-seconds", "600"],
      io,
      deps,
    );
    expect(code).toBe(0);
    expect(captured?.kind).toBe("session");
    expect(captured?.ttlSeconds).toBe(600);
    expect(captured?.byok?.daytonaApiKey).toBe("dtn_byok_secret");
    // The raw secret must never appear in CLI output.
    expect(io.stdoutText()).not.toContain("dtn_byok_secret");
  });

  it("fails cleanly when --byok is passed without configured credentials", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    const code = await runCli(
      ["--json", "plan", "session", "--byok"],
      io,
      deps,
    );
    expect(code).toBe(1);
    expect(lastEnvelope(io).error.code).toBe("no_credentials");
  });

  it("rejects --byok for Race plans", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    const code = await runCli(
      ["--json", "plan", "race", "--providers", "daytona,instabox", "--byok"],
      io,
      deps,
    );
    expect(code).toBe(1);
    expect(lastEnvelope(io).error.code).toBe("bad_request");
  });

  it("explains an unsupported Session provider in the walk", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      plan: async () =>
        makePlan({
          kind: "session",
          walk: [
            {
              providerId: "smolmachines",
              providerName: "Smol Machines",
              verdict: "skipped",
              reason: "sessions_unsupported",
            },
          ],
        }),
    });
    await runCli(["plan", "session"], io, deps);
    expect(io.stdoutText()).toContain("Provider does not support Sessions");
  });

  it("renders a human-readable plan", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    const code = await runCli(["plan", "run"], io, deps);
    expect(code).toBe(0);
    const out = io.stdoutText();
    expect(out).toContain("ok");
    expect(out).toContain("reason");
    expect(out).toContain("placement");
    expect(out).toContain("walk:");
  });
});

describe("run command", () => {
  it("submits with --no-wait, prints { ok: true, run }, exits 0, and skips closeAll", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    let closeAllCalls = 0;
    let captured: RunOptions | undefined;
    const { deps } = remoteDeps({
      run: async (opts) => {
        captured = opts;
        return { runId: "run_9", status: "queued", deduplicated: false };
      },
      closeAll: async () => {
        closeAllCalls += 1;
        return {
          closedSessions: 0,
          killedRuns: 0,
          errors: [],
          unconfirmedCleanups: 0,
          pendingCleanups: [],
        };
      },
    });
    const code = await runCli(
      [
        "--json",
        "run",
        "--no-wait",
        "--runtime",
        "python",
        "--size",
        "small",
        "--timeout-seconds",
        "30",
        "--idempotency-key",
        "idem-1",
        "--visibility",
        "private",
        "echo",
        "hi",
      ],
      io,
      deps,
    );
    expect(code).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      run: { runId: string };
    };
    expect(payload.ok).toBe(true);
    expect(payload.run.runId).toBe("run_9");
    expect(captured).toMatchObject({
      command: "echo hi",
      runtime: "python",
      size: "small",
      timeoutSeconds: 30,
      idempotencyKey: "idem-1",
      visibility: "private",
      wait: false,
    });
    expect(closeAllCalls).toBe(0);
  });

  it("falls back to KUBIK_DEFAULT_TIMEOUT_SECONDS when --timeout is absent", async () => {
    const io = makeMockCliIo({
      ...REMOTE_ENV,
      KUBIK_DEFAULT_TIMEOUT_SECONDS: "45",
    });
    let captured: RunOptions | undefined;
    const { deps } = remoteDeps({
      run: async (opts) => {
        captured = opts;
        return { runId: "run_1", status: "queued", deduplicated: false };
      },
    });
    const code = await runCli(
      ["--json", "run", "--no-wait", "echo", "hi"],
      io,
      deps,
    );
    expect(code).toBe(0);
    expect(captured?.timeoutSeconds).toBe(45);
  });

  it("streams human output to stdout and keeps the footer on stderr", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const detail = makeRunDetail({
      logs: [
        {
          _id: "log_1",
          _creationTime: 1,
          runId: "run_1",
          attemptId: "att_1",
          seq: 1,
          stream: "stdout",
          text: "hello\n",
          ts: 1,
        },
        {
          _id: "log_2",
          _creationTime: 2,
          runId: "run_1",
          attemptId: "att_1",
          seq: 2,
          stream: "stderr",
          text: "warn\n",
          ts: 2,
        },
      ],
      nextAfterSeq: 2,
    });
    const { deps } = remoteDeps({ getRun: async () => detail });
    const code = await runCli(["run", "echo", "hi"], io, deps);
    expect(code).toBe(0);
    expect(io.stdoutText()).toBe("hello\n");
    expect(io.stderrText()).toContain("warn\n");
    expect(io.stderrText()).toContain("run run_1 succeeded");
    expect(io.stderrText()).toContain("provider=daytona");
  });

  it("emits JSONL started, log, and summary records in --json mode", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const detail = makeRunDetail({
      logs: [
        {
          _id: "log_1",
          _creationTime: 1,
          runId: "run_1",
          attemptId: "att_1",
          seq: 1,
          stream: "stdout",
          text: "hello\n",
          ts: 1,
        },
      ],
      nextAfterSeq: 1,
    });
    const { deps } = remoteDeps({ getRun: async () => detail });
    const code = await runCli(["--json", "run", "echo", "hi"], io, deps);
    expect(code).toBe(0);
    const records = parseJsonLines(io.stdoutText()) as Array<
      Record<string, unknown>
    >;
    expect(records.map((r) => r.type)).toEqual(["started", "log", "summary"]);
    expect(records[0]).toMatchObject({
      type: "started",
      runId: "run_1",
      providerId: "daytona",
      deduplicated: false,
    });
    expect(records[1]).toMatchObject({
      type: "log",
      seq: 1,
      stream: "stdout",
      chunk: "hello\n",
    });
    expect(records[2]).toMatchObject({
      type: "summary",
      ok: true,
      runId: "run_1",
      status: "succeeded",
      providerId: "daytona",
      exitCode: 0,
      bootMs: 310,
      execMs: 25,
      totalMs: 335,
      failureClass: null,
    });
    expect(io.stderrText()).toBe("");
  });

  it("redacts a secret split across consecutive log chunks and ANSI-wrapped secrets in human and JSONL modes", async () => {
    const LEAK_ENV = { KUBIK_API_KEY: "zq_PlainValueSecret42" };
    const makeLeakDetail = () =>
      makeRunDetail({
        logs: [
          {
            _id: "log_s1",
            _creationTime: 1,
            runId: "run_1",
            attemptId: "att_1",
            seq: 1,
            stream: "stdout",
            text: `auth key ${LEAK_ENV.KUBIK_API_KEY.slice(0, 12)}`,
            ts: 1,
          },
          {
            _id: "log_s2",
            _creationTime: 2,
            runId: "run_1",
            attemptId: "att_1",
            seq: 2,
            stream: "stdout",
            text: `${LEAK_ENV.KUBIK_API_KEY.slice(12)} plain tail\n`,
            ts: 2,
          },
          {
            _id: "log_s3",
            _creationTime: 3,
            runId: "run_1",
            attemptId: "att_1",
            seq: 3,
            stream: "stdout",
            text: "\x1b[31mdtn_ansi_secret_9x\x1b[0m after\n",
            ts: 3,
          },
        ],
        nextAfterSeq: 3,
      });
    const expectedChunk = "auth key [REDACTED] plain tail\n[REDACTED] after\n";

    const humanIo = makeMockCliIo(LEAK_ENV);
    const human = remoteDeps({ getRun: async () => makeLeakDetail() });
    expect(await runCli(["run", "echo", "hi"], humanIo, human.deps)).toBe(0);
    expect(humanIo.stdoutText()).toBe(expectedChunk);
    expect(humanIo.stdoutText()).not.toContain(LEAK_ENV.KUBIK_API_KEY);
    expect(humanIo.stderrText()).toContain("run run_1 succeeded");

    const jsonIo = makeMockCliIo(LEAK_ENV);
    const json = remoteDeps({ getRun: async () => makeLeakDetail() });
    expect(
      await runCli(["--json", "run", "echo", "hi"], jsonIo, json.deps),
    ).toBe(0);
    const records = parseJsonLines(jsonIo.stdoutText()) as Array<
      Record<string, unknown>
    >;
    // Plain output flushes completely before the final summary record.
    expect(records.map((r) => r.type)).toEqual(["started", "log", "summary"]);
    expect(records[1]).toMatchObject({
      type: "log",
      seq: 1,
      stream: "stdout",
      chunk: expectedChunk,
    });
    expect(jsonIo.stdoutText()).not.toContain(LEAK_ENV.KUBIK_API_KEY);
    expect(jsonIo.stderrText()).toBe("");
  });

  it("keeps JSONL log seq non-decreasing across interleaved streams while still redacting split secrets", async () => {
    const LEAK_ENV = { KUBIK_API_KEY: "zq_PlainValueSecret42" };
    const detail = makeRunDetail({
      logs: [
        {
          _id: "log_i1",
          _creationTime: 1,
          runId: "run_1",
          attemptId: "att_1",
          seq: 1,
          stream: "stdout",
          text: `auth key ${LEAK_ENV.KUBIK_API_KEY.slice(0, 12)}`,
          ts: 1,
        },
        {
          _id: "log_i2",
          _creationTime: 2,
          runId: "run_1",
          attemptId: "att_1",
          seq: 2,
          stream: "stderr",
          text: "warn\n",
          ts: 2,
        },
        {
          _id: "log_i3",
          _creationTime: 3,
          runId: "run_1",
          attemptId: "att_1",
          seq: 3,
          stream: "system",
          text: "system note\n",
          ts: 3,
        },
        {
          _id: "log_i4",
          _creationTime: 4,
          runId: "run_1",
          attemptId: "att_1",
          seq: 4,
          stream: "stdout",
          text: `${LEAK_ENV.KUBIK_API_KEY.slice(12)} plain tail\n`,
          ts: 4,
        },
      ],
      nextAfterSeq: 4,
    });
    const io = makeMockCliIo(LEAK_ENV);
    const { deps } = remoteDeps({ getRun: async () => detail });
    expect(await runCli(["--json", "run", "echo", "hi"], io, deps)).toBe(0);

    const records = parseJsonLines(io.stdoutText()) as Array<
      Record<string, unknown>
    >;
    expect(records[0]?.type).toBe("started");
    expect(records[records.length - 1]?.type).toBe("summary");

    const logRecords = records.filter((record) => record.type === "log");
    const seqs = logRecords.map((record) => record.seq as number);
    for (let index = 1; index < seqs.length; index += 1) {
      expect(seqs[index]).toBeGreaterThanOrEqual(seqs[index - 1]);
    }

    const stdoutCombined = logRecords
      .filter((record) => record.stream === "stdout")
      .map((record) => String(record.chunk))
      .join("");
    const stderrCombined = logRecords
      .filter((record) => record.stream === "stderr")
      .map((record) => String(record.chunk))
      .join("");
    const systemCombined = logRecords
      .filter((record) => record.stream === "system")
      .map((record) => String(record.chunk))
      .join("");

    expect(stdoutCombined).toBe("auth key [REDACTED] plain tail\n");
    expect(stderrCombined).toBe("warn\n");
    expect(systemCombined).toBe("system note\n");
    expect(io.stdoutText()).not.toContain(LEAK_ENV.KUBIK_API_KEY);
    expect(io.stdoutText()).not.toContain(LEAK_ENV.KUBIK_API_KEY.slice(0, 12));
    expect(io.stdoutText()).not.toContain(LEAK_ENV.KUBIK_API_KEY.slice(12));
    expect(io.stderrText()).toBe("");
  });

  it("returns the sandbox exit code when the Run succeeded", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const detail = makeRunDetail({
      run: { ...makeRunDetail().run, exitCode: 3 },
    });
    const { deps } = remoteDeps({ getRun: async () => detail });
    const code = await runCli(["--json", "run", "exit", "3"], io, deps);
    expect(code).toBe(3);
  });

  it("returns 1 when the Run failed and marks the summary not ok", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const detail = makeRunDetail({
      run: {
        ...makeRunDetail().run,
        status: "failed",
        exitCode: 1,
        failureClass: "command",
      },
    });
    const { deps } = remoteDeps({ getRun: async () => detail });
    const code = await runCli(["--json", "run", "false"], io, deps);
    expect(code).toBe(1);
    const records = parseJsonLines(io.stdoutText()) as Array<
      Record<string, unknown>
    >;
    const summary = records[records.length - 1];
    expect(summary).toMatchObject({
      type: "summary",
      ok: false,
      status: "failed",
      failureClass: "command",
    });
  });

  it("supports the -- escape for commands starting with get or kill", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    let captured: RunOptions | undefined;
    const { deps } = remoteDeps({
      run: async (opts) => {
        captured = opts;
        return { runId: "run_1", status: "queued", deduplicated: false };
      },
    });
    const code = await runCli(
      ["--json", "run", "--no-wait", "--", "get", "foo"],
      io,
      deps,
    );
    expect(code).toBe(0);
    expect(captured?.command).toBe("get foo");
  });

  it("kills the active Run on SIGINT and exits 130", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const killed: string[] = [];
    let polls = 0;
    const running = makeRunDetail({
      run: { ...makeRunDetail().run, status: "running", completedAt: null },
      logs: [],
      nextAfterSeq: 0,
    });
    const { deps } = remoteDeps({
      getRun: async () => {
        polls += 1;
        if (polls === 2) {
          io.triggerSignal("SIGINT");
        }
        return running;
      },
      kill: async (runId) => {
        killed.push(runId);
        return { runId, status: "killed", alreadyTerminal: false };
      },
    });
    const code = await runCli(["--json", "run", "sleep", "100"], io, deps);
    expect(code).toBe(130);
    expect(killed).toEqual(["run_1"]);
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("aborted");
    expect(envelope.error.message).toContain("SIGINT");
  });

  describe("with Remote BYOK credentials", () => {
    const BYOK_ENV = {
      ...REMOTE_ENV,
      KUBIK_BYOK_SMOLMACHINES_API_KEY: "smol_byok_secret",
    };

    it("submits one waiting Run and emits started, log and summary records", async () => {
      const io = makeMockCliIo(BYOK_ENV);
      const captured: RunOptions[] = [];
      const base = makeRunDetail();
      const { deps } = remoteDeps({
        run: async (opts) => {
          captured.push(opts);
          return makeRunDetail({
            run: { ...base.run, _id: "run_byok", isByok: true },
            logs: [{ ...base.logs[0], text: "key smol_byok_secret ok\n" }],
            deduplicated: true,
          });
        },
        getRun: async () => {
          throw new Error("a finished BYOK Run needs no polling");
        },
      });
      const code = await runCli(["--json", "run", "echo", "ok"], io, deps);
      expect(code).toBe(0);
      expect(captured).toHaveLength(1);
      expect(captured[0]).toMatchObject({
        command: "echo ok",
        wait: true,
        byok: { smolmachinesApiKey: "smol_byok_secret" },
      });
      // No default ceiling, so the SDK can allow for boot plus the command.
      expect("waitTimeoutMs" in captured[0]).toBe(false);
      const records = parseJsonLines(io.stdoutText());
      expect(records[0]).toMatchObject({
        type: "started",
        runId: "run_byok",
        deduplicated: true,
      });
      expect(records[records.length - 1]).toMatchObject({
        type: "summary",
        ok: true,
        runId: "run_byok",
      });
      expect(io.stdoutText()).toContain("[REDACTED]");
      expect(io.stdoutText()).not.toContain("smol_byok_secret");
    });

    it("rejects --no-wait with bad_request instead of falling back to shared keys", async () => {
      const io = makeMockCliIo(BYOK_ENV);
      let runs = 0;
      const { deps } = remoteDeps({
        run: async () => {
          runs += 1;
          return makeRunDetail();
        },
      });
      const code = await runCli(
        ["--json", "run", "--no-wait", "echo", "ok"],
        io,
        deps,
      );
      expect(code).toBe(1);
      const { error } = lastEnvelope(io);
      expect(error.code).toBe("bad_request");
      expect(error.message).toContain("wait: true");
      expect(runs).toBe(0);
    });

    it("cancels the request on SIGINT without killing an unknown Run", async () => {
      const io = makeMockCliIo(BYOK_ENV);
      const killed: string[] = [];
      const { deps } = remoteDeps({
        run: (opts) =>
          new Promise((_resolve, reject) => {
            opts.signal?.addEventListener("abort", () =>
              reject(createAbortError()),
            );
            io.triggerSignal("SIGINT");
          }),
        kill: async (runId) => {
          killed.push(runId);
          return { runId, status: "killed", alreadyTerminal: false };
        },
      });
      const code = await runCli(["--json", "run", "sleep", "9"], io, deps);
      expect(code).toBe(130);
      expect(killed).toEqual([]);
      expect(lastEnvelope(io).error).toMatchObject({ code: "aborted" });
    });
  });

  it("exits 143 on SIGTERM", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    let polls = 0;
    const running = makeRunDetail({
      run: { ...makeRunDetail().run, status: "running", completedAt: null },
      logs: [],
      nextAfterSeq: 0,
    });
    const { deps } = remoteDeps({
      getRun: async () => {
        polls += 1;
        if (polls === 2) {
          io.triggerSignal("SIGTERM");
        }
        return running;
      },
    });
    const code = await runCli(["--json", "run", "sleep", "100"], io, deps);
    expect(code).toBe(143);
    expect(lastEnvelope(io).error.code).toBe("aborted");
  });

  it("exits 1 with a timeout envelope when the wait timeout elapses", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const running = makeRunDetail({
      run: { ...makeRunDetail().run, status: "running", completedAt: null },
      logs: [],
      nextAfterSeq: 0,
    });
    const { deps } = remoteDeps({ getRun: async () => running });
    const code = await runCli(
      ["--json", "run", "--wait-timeout-ms", "1", "sleep", "100"],
      io,
      deps,
    );
    expect(code).toBe(1);
    expect(lastEnvelope(io).error.code).toBe("timeout");
  });

  it("run get works in Remote mode", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    const code = await runCli(["--json", "run", "get", "run_1"], io, deps);
    expect(code).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      run: { run: { _id: string } };
    };
    expect(payload.ok).toBe(true);
    expect(payload.run.run._id).toBe("run_1");
  });

  it("run get fails with unsupported_in_standalone in Standalone mode", async () => {
    const io = makeMockCliIo(STANDALONE_ENV);
    const { deps } = remoteDeps();
    const code = await runCli(["--json", "run", "get", "run_1"], io, deps);
    expect(code).toBe(1);
    expect(lastEnvelope(io).error.code).toBe("unsupported_in_standalone");
  });

  it("run kill works in Remote mode", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    const code = await runCli(["--json", "run", "kill", "run_1"], io, deps);
    expect(code).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      kill: { runId: string; status: string };
    };
    expect(payload.ok).toBe(true);
    expect(payload.kill.runId).toBe("run_1");
    expect(payload.kill.status).toBe("killed");
  });

  it("run kill fails with unsupported_in_standalone in Standalone mode", async () => {
    const io = makeMockCliIo(STANDALONE_ENV);
    const { deps } = remoteDeps();
    const code = await runCli(["--json", "run", "kill", "run_1"], io, deps);
    expect(code).toBe(1);
    expect(lastEnvelope(io).error.code).toBe("unsupported_in_standalone");
  });
});

describe("race command", () => {
  it("requires --providers with 2 to 4 IDs", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    const missing = await runCli(
      ["--json", "race", "--", "uname", "-a"],
      io,
      deps,
    );
    expect(missing).toBe(1);
    expect(lastEnvelope(io).error.code).toBe("bad_request");

    const io2 = makeMockCliIo(REMOTE_ENV);
    const tooFew = await runCli(
      ["--json", "race", "--providers", "daytona", "--", "uname", "-a"],
      io2,
      deps,
    );
    expect(tooFew).toBe(1);
    expect(lastEnvelope(io2).error.code).toBe("bad_request");
  });

  it("submits with --no-wait, prints { ok: true, race }, and skips closeAll", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    let closeAllCalls = 0;
    const { deps } = remoteDeps({
      closeAll: async () => {
        closeAllCalls += 1;
        return {
          closedSessions: 0,
          killedRuns: 0,
          errors: [],
          unconfirmedCleanups: 0,
          pendingCleanups: [],
        };
      },
    });
    const code = await runCli(
      [
        "--json",
        "race",
        "--no-wait",
        "--providers",
        "daytona,instabox",
        "--",
        "uname",
        "-a",
      ],
      io,
      deps,
    );
    expect(code).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      race: { raceId: string; runIds: string[] };
    };
    expect(payload.ok).toBe(true);
    expect(payload.race.raceId).toBe("race_1");
    expect(payload.race.runIds).toHaveLength(2);
    expect(closeAllCalls).toBe(0);
  });

  it("awaits completion and prints { ok: true, race } in --json mode", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      getRace: async () => makeRaceDetail(),
    });
    const code = await runCli(
      [
        "--json",
        "race",
        "--providers",
        "daytona,instabox",
        "--",
        "uname",
        "-a",
      ],
      io,
      deps,
    );
    expect(code).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      race: { status: string; fastestProviderId: string };
    };
    expect(payload.ok).toBe(true);
    expect(payload.race.status).toBe("completed");
    expect(payload.race.fastestProviderId).toBe("instabox");
  });

  it("renders the lane table with Fastest and Cheapest winners in human mode", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      getRace: async () => makeRaceDetail(),
    });
    const code = await runCli(
      ["race", "--providers", "daytona,instabox", "--", "uname", "-a"],
      io,
      deps,
    );
    expect(code).toBe(0);
    const out = io.stdoutText();
    expect(out).toContain("raceId");
    expect(out).toContain("fastest");
    expect(out).toContain("cheapest");
    expect(out).toContain("instabox");
    expect(out).toContain("Provider");
    expect(out).toContain("run_lane_1");
  });

  it("exits 1 when the race failed", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      getRace: async () => makeRaceDetail({ status: "failed" }),
    });
    const code = await runCli(
      [
        "--json",
        "race",
        "--providers",
        "daytona,instabox",
        "--",
        "uname",
        "-a",
      ],
      io,
      deps,
    );
    expect(code).toBe(1);
  });

  it("race get works in Remote mode", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps();
    const code = await runCli(["--json", "race", "get", "race_1"], io, deps);
    expect(code).toBe(0);
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      race: { race: { _id: string } };
    };
    expect(payload.ok).toBe(true);
    expect(payload.race.race._id).toBe("race_1");
  });

  it("race get fails with unsupported_in_standalone in Standalone mode", async () => {
    const io = makeMockCliIo(STANDALONE_ENV);
    const { deps } = remoteDeps();
    const code = await runCli(["--json", "race", "get", "race_1"], io, deps);
    expect(code).toBe(1);
    expect(lastEnvelope(io).error.code).toBe("unsupported_in_standalone");
  });

  it("exits 130 when interrupted while awaiting a race", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    let polls = 0;
    const { deps } = remoteDeps({
      getRace: async () => {
        polls += 1;
        if (polls === 2) {
          io.triggerSignal("SIGINT");
        }
        return makeRaceDetail({ status: "running" });
      },
    });
    const code = await runCli(
      [
        "--json",
        "race",
        "--providers",
        "daytona,instabox",
        "--",
        "uname",
        "-a",
      ],
      io,
      deps,
    );
    expect(code).toBe(130);
    expect(lastEnvelope(io).error.code).toBe("aborted");
  });
});

describe("resilient polling", () => {
  it("recovers from transient 503 poll errors during run", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    let polls = 0;
    const running = makeRunDetail({
      run: { ...makeRunDetail().run, status: "running", completedAt: null },
      logs: [],
      nextAfterSeq: 0,
    });
    const succeeded = makeRunDetail({
      logs: [
        {
          _id: "log_1",
          _creationTime: 1,
          runId: "run_1",
          attemptId: "att_1",
          seq: 1,
          stream: "stdout",
          text: "done\n",
          ts: 1,
        },
      ],
      nextAfterSeq: 1,
    });
    const { deps } = remoteDeps({
      getRun: async () => {
        polls += 1;
        // First two polls fail with transient 503, third succeeds (running),
        // fourth returns terminal.
        if (polls <= 2) {
          throw new KubikError(503, "server_error", "temporary outage", true);
        }
        if (polls === 3) {
          return running;
        }
        return succeeded;
      },
    });
    const code = await runCli(["--json", "run", "echo", "hi"], io, deps);
    expect(code).toBe(0);
    expect(polls).toBeGreaterThanOrEqual(4);
    const records = parseJsonLines(io.stdoutText()) as Array<
      Record<string, unknown>
    >;
    expect(records[records.length - 1]).toMatchObject({
      type: "summary",
      ok: true,
      status: "succeeded",
    });
  });

  it("recovers from transient 503 poll errors during race", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    let polls = 0;
    const { deps } = remoteDeps({
      getRace: async () => {
        polls += 1;
        if (polls <= 2) {
          throw new KubikError(503, "server_error", "temporary outage", true);
        }
        if (polls === 3) {
          return makeRaceDetail({ status: "running" });
        }
        return makeRaceDetail({ status: "completed" });
      },
    });
    const code = await runCli(
      [
        "--json",
        "race",
        "--providers",
        "daytona,instabox",
        "--",
        "uname",
        "-a",
      ],
      io,
      deps,
    );
    expect(code).toBe(0);
    expect(polls).toBeGreaterThanOrEqual(4);
    const payload = JSON.parse(io.stdoutText()) as {
      ok: boolean;
      race: { status: string };
    };
    expect(payload.race.status).toBe("completed");
  });

  it("rethrows non-retryable poll errors immediately during run", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    let polls = 0;
    const { deps } = remoteDeps({
      getRun: async () => {
        polls += 1;
        throw new KubikError(404, "not_found", "run not found", false);
      },
    });
    const code = await runCli(["--json", "run", "echo", "hi"], io, deps);
    expect(code).toBe(1);
    expect(polls).toBe(1);
    expect(lastEnvelope(io).error.code).toBe("not_found");
  });

  it("drains trailing log pages beyond 500 entries after terminal status", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    // Build a first page with exactly 500 logs (full page) and a terminal status.
    const firstPageLogs = Array.from({ length: 500 }, (_, i) => ({
      _id: `log_${i + 1}`,
      _creationTime: i + 1,
      runId: "run_1",
      attemptId: "att_1",
      seq: i + 1,
      stream: "stdout" as const,
      text: `line ${i + 1}\n`,
      ts: i + 1,
    }));
    // Second page has the trailing logs (seq 501+).
    const trailingLogs = Array.from({ length: 3 }, (_, i) => ({
      _id: `log_${501 + i}`,
      _creationTime: 501 + i,
      runId: "run_1",
      attemptId: "att_1",
      seq: 501 + i,
      stream: "stdout" as const,
      text: `trailing ${i + 1}\n`,
      ts: 501 + i,
    }));
    let getRunCalls = 0;
    const { deps } = remoteDeps({
      getRun: async (_runId, opts) => {
        getRunCalls += 1;
        const afterSeq = opts?.afterSeq ?? 0;
        if (afterSeq === 0) {
          // First poll: terminal with a full 500-entry page.
          return makeRunDetail({
            logs: firstPageLogs,
            nextAfterSeq: 500,
          });
        }
        // Drain poll: return the trailing entries, then an empty page.
        if (afterSeq === 500) {
          return makeRunDetail({
            logs: trailingLogs,
            nextAfterSeq: 503,
          });
        }
        return makeRunDetail({ logs: [], nextAfterSeq: 503 });
      },
    });
    const code = await runCli(["run", "echo", "hi"], io, deps);
    expect(code).toBe(0);
    // The drain loop must have fetched at least one extra page.
    expect(getRunCalls).toBeGreaterThanOrEqual(2);
    // All 503 log lines must appear on stdout.
    const stdout = io.stdoutText();
    expect(stdout).toContain("line 500\n");
    expect(stdout).toContain("trailing 1\n");
    expect(stdout).toContain("trailing 3\n");
  });

  it("does not drain when the terminal page has fewer than 500 logs", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    let getRunCalls = 0;
    const { deps } = remoteDeps({
      getRun: async () => {
        getRunCalls += 1;
        return makeRunDetail({
          logs: [
            {
              _id: "log_1",
              _creationTime: 1,
              runId: "run_1",
              attemptId: "att_1",
              seq: 1,
              stream: "stdout",
              text: "ok\n",
              ts: 1,
            },
          ],
          nextAfterSeq: 1,
        });
      },
    });
    const code = await runCli(["run", "echo", "hi"], io, deps);
    expect(code).toBe(0);
    // Only one getRun call: no drain needed for a partial page.
    expect(getRunCalls).toBe(1);
  });
});

describe("SIGINT teardown ordering", () => {
  it("awaits client.kill(runId) before returning 130 on SIGINT", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const events: string[] = [];
    let polls = 0;
    const running = makeRunDetail({
      run: { ...makeRunDetail().run, status: "running", completedAt: null },
      logs: [],
      nextAfterSeq: 0,
    });
    const { deps } = remoteDeps({
      getRun: async () => {
        polls += 1;
        if (polls === 2) {
          io.triggerSignal("SIGINT");
        }
        return running;
      },
      kill: async (runId) => {
        events.push("kill:start");
        // Simulate a slow kill to prove the CLI awaits it.
        await new Promise((resolve) => setTimeout(resolve, 20));
        events.push("kill:end");
        return { runId, status: "killed", alreadyTerminal: false };
      },
      closeAll: async () => {
        events.push("closeAll");
        return {
          closedSessions: 0,
          killedRuns: 0,
          errors: [],
          unconfirmedCleanups: 0,
          pendingCleanups: [],
        };
      },
    });
    const code = await runCli(["--json", "run", "sleep", "100"], io, deps);
    expect(code).toBe(130);
    // kill must complete before closeAll is called by cli.ts teardown.
    const killEndIndex = events.indexOf("kill:end");
    const closeAllIndex = events.indexOf("closeAll");
    expect(killEndIndex).toBeGreaterThanOrEqual(0);
    expect(closeAllIndex).toBeGreaterThanOrEqual(0);
    expect(killEndIndex).toBeLessThan(closeAllIndex);
  });
});

describe("--json detection before -- terminator", () => {
  it("does not emit a JSON error envelope when --json appears after --", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      run: async () => {
        throw new KubikError(400, "bad_request", "sandbox rejected", false);
      },
    });
    // `kubik run -- echo --json`: the --json after -- belongs to the sandbox
    // command, so the error must be human-readable, not a JSON envelope.
    const code = await runCli(["run", "--", "echo", "--json"], io, deps);
    expect(code).toBe(1);
    const stderr = io.stderrText();
    // Human mode: "kubik: error <code>: <message>" format, not JSON.
    expect(stderr).toContain("kubik: error");
    expect(stderr).not.toContain('"ok":false');
    // stdout must not contain a JSON error envelope either.
    expect(io.stdoutText()).not.toContain('"ok":false');
  });

  it("emits a JSON error envelope when --json appears before --", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const { deps } = remoteDeps({
      run: async () => {
        throw new KubikError(400, "bad_request", "sandbox rejected", false);
      },
    });
    const code = await runCli(["--json", "run", "--", "echo", "hi"], io, deps);
    expect(code).toBe(1);
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("bad_request");
  });
});

describe("race SIGINT mode-aware teardown", () => {
  it("sets detached in Remote mode so closeAll is skipped and lanes keep running", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    const events: string[] = [];
    let polls = 0;
    const { deps } = remoteDeps({
      getRace: async () => {
        polls += 1;
        if (polls === 2) {
          io.triggerSignal("SIGINT");
        }
        return makeRaceDetail({ status: "running" });
      },
      closeAll: async () => {
        events.push("closeAll");
        return {
          closedSessions: 0,
          killedRuns: 0,
          errors: [],
          unconfirmedCleanups: 0,
          pendingCleanups: [],
        };
      },
    });
    const code = await runCli(
      [
        "--json",
        "race",
        "--providers",
        "daytona,instabox",
        "--",
        "uname",
        "-a",
      ],
      io,
      deps,
    );
    expect(code).toBe(130);
    // Remote mode: ctx.detached = true means closeAll is never called.
    expect(events).not.toContain("closeAll");
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("aborted");
    expect(envelope.error.hint).toContain("keep running");
  });

  it("lets closeAll tear down Standalone lanes and emits the Standalone hint", async () => {
    const io = makeMockCliIo(STANDALONE_ENV);
    const events: string[] = [];
    let polls = 0;
    const { deps } = remoteDeps({
      getRace: async () => {
        polls += 1;
        if (polls === 2) {
          io.triggerSignal("SIGINT");
        }
        return makeRaceDetail({ status: "running" });
      },
      closeAll: async () => {
        events.push("closeAll");
        return {
          closedSessions: 0,
          killedRuns: 0,
          errors: [],
          unconfirmedCleanups: 0,
          pendingCleanups: [],
        };
      },
    });
    const code = await runCli(
      [
        "--json",
        "race",
        "--providers",
        "daytona,instabox",
        "--",
        "uname",
        "-a",
      ],
      io,
      deps,
    );
    expect(code).toBe(130);
    // Standalone mode: ctx.detached stays false so closeAll tears down lanes.
    expect(events).toContain("closeAll");
    const envelope = lastEnvelope(io);
    expect(envelope.error.code).toBe("aborted");
    expect(envelope.error.hint).toContain(
      "Standalone Race lanes are closed on interrupt.",
    );
  });
});

describe("closeAll incomplete shutdown", () => {
  it("signals the CLI entry point when teardown is unfinished and keeps JSON parseable", async () => {
    const io = makeMockCliIo(STANDALONE_ENV);
    let unfinished = 0;
    const onUnfinishedShutdown = () => {
      unfinished += 1;
    };
    const { deps } = remoteDeps({
      closeAll: async () => ({
        closedSessions: 0,
        killedRuns: 0,
        errors: [
          { kind: "run", id: "run-hanging", message: "Shutdown timed out" },
        ],
        unconfirmedCleanups: 0,
        pendingCleanups: [],
      }),
    });

    expect(
      await runCli(["--json", "status"], io, { ...deps, onUnfinishedShutdown }),
    ).toBe(0);
    expect(JSON.parse(io.stdoutText())).toMatchObject({ ok: true });
    expect(unfinished).toBe(1);
  });
});

describe("standalone late cleanup wait and named warnings", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function makeHangingArchilClient(opts: {
    onCreate: (
      name: string,
      resolve: (sb: ArchilSandboxLike) => void,
      reject: (err: Error) => void,
    ) => void;
  }) {
    const env = {
      ARCHIL_API_KEY: "key-archilclitest0123456789abcdef01234567", // secret-scan:allow
      ARCHIL_REGION: "aws-us-east-1",
    };
    const archilClient: ArchilClientLike = {
      sandboxes: {
        create: (req) =>
          new Promise<ArchilSandboxLike>((resolve, reject) => {
            opts.onCreate(req.name, resolve, reject);
          }),
        list: async () => [],
        get: async () => {
          throw Object.assign(new Error("not found"), { status: 404 });
        },
      },
    };
    const adapter = createArchilAdapter(
      () => archilClient,
      env,
      async () => new Response(null, { status: 404 }),
    );
    return {
      env,
      client: createStandaloneClient({
        adapters: { archil: adapter },
        env,
        policy: { strategy: "fastest", chain: ["archil"] },
      }),
    };
  }

  function makeFakeArchilSandbox(
    name: string,
    onDelete: () => Promise<void>,
  ): ArchilSandboxLike {
    return {
      id: `sb_${name}`,
      name,
      status: "running",
      files: {
        uploadFile: async () => {},
        downloadFile: async () => {},
      },
      run: async () => {
        throw new Error("not used");
      },
      setTimeout: async () => {},
      exposePort: async () => "https://example.archil.app",
      unexposePort: async () => {},
      delete: onDelete,
    };
  }

  it("ends the wait early when a late Archil create answers after 60 s and is deleted, with no leftover warning", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    let resolveCreate!: (sb: ArchilSandboxLike) => void;
    let createdName = "";
    let deletedCount = 0;
    const { env, client } = makeHangingArchilClient({
      onCreate: (name, resolve) => {
        createdName = name;
        resolveCreate = resolve;
      },
    });

    // Start a pending Archil boot on the client before running the CLI command
    // so closeAll() aborts it and enters the 30 s + 120 s shutdown flow.
    const pendingCreate = client.sessions.create({ provider: "archil" });
    void pendingCreate.catch(() => {});
    await vi.advanceTimersByTimeAsync(0);

    const io = makeMockCliIo(env);
    let unfinished = 0;
    let exitCode: number | undefined;
    const cliPromise = runCli(["status"], io, {
      clientFactory: () => client,
      onUnfinishedShutdown: () => {
        unfinished += 1;
      },
    }).then((code) => {
      exitCode = code;
      return code;
    });

    // Advance past closeAll()'s 30 s bound; CLI prints one waiting line and starts the 120 s wait.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(exitCode).toBeUndefined();
    expect(io.stderrLines()).toEqual([
      "kubik: waiting for 1 sandbox cleanup (Ctrl-C to skip)",
    ]);

    // Advance past the 60 s reconcile cap (to t = 75 s): still waiting.
    await vi.advanceTimersByTimeAsync(45_000);
    expect(exitCode).toBeUndefined();
    expect(io.stderrLines()).toEqual([
      "kubik: waiting for 1 sandbox cleanup (Ctrl-C to skip)",
    ]);

    // Late create answers at t = 75 s and deletes cleanly.
    resolveCreate(
      makeFakeArchilSandbox(createdName, async () => {
        deletedCount += 1;
      }),
    );
    await expect(cliPromise).resolves.toBe(0);
    expect(deletedCount).toBe(1);
    expect(unfinished).toBe(0);
    expect(warnSpy).not.toHaveBeenCalled();
    expect(io.stderrLines()).toEqual([
      "kubik: waiting for 1 sandbox cleanup (Ctrl-C to skip)",
    ]);
    expect(io.stderrText()).not.toContain("warning:");
  });

  it("times out at 120 s, names Provider and target, and redacts secrets in the target", async () => {
    vi.useFakeTimers();
    const secret = "dtn_super_secret_token_999"; // secret-scan:allow
    const io = makeMockCliIo({ DAYTONA_API_KEY: secret });
    let unfinished = 0;
    let observedTimeoutMs: number | undefined;

    const pendingItems = [
      {
        provider: "archil",
        target: "kubik-abc123",
        status: "pending" as const,
      },
      {
        provider: "daytona",
        target: `https://proxy.example.com/?token=${secret}`,
        status: "pending" as const,
      },
    ];

    const { deps } = remoteDeps(
      {
        closeAll: async () => ({
          closedSessions: 0,
          killedRuns: 0,
          errors: [],
          unconfirmedCleanups: 2,
          pendingCleanups: pendingItems,
        }),
        waitForPendingCleanups: (opts) => {
          observedTimeoutMs = opts?.timeoutMs;
          return new Promise((resolve) => {
            const timer = setTimeout(
              () => resolve(pendingItems),
              opts?.timeoutMs ?? 0,
            );
            opts?.signal?.addEventListener(
              "abort",
              () => {
                clearTimeout(timer);
                resolve(pendingItems);
              },
              { once: true },
            );
          });
        },
      },
      {
        onUnfinishedShutdown: () => {
          unfinished += 1;
        },
      },
    );

    let done = false;
    const cliPromise = runCli(["status"], io, deps).then((code) => {
      done = true;
      return code;
    });

    await vi.advanceTimersByTimeAsync(0);
    expect(observedTimeoutMs).toBe(120_000);
    expect(done).toBe(false);
    expect(io.stderrLines()).toEqual([
      "kubik: waiting for 2 sandbox cleanups (Ctrl-C to skip)",
    ]);

    await vi.advanceTimersByTimeAsync(119_999);
    expect(done).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    await expect(cliPromise).resolves.toBe(0);
    expect(unfinished).toBe(1);

    const stderr = io.stderrText();
    expect(stderr).toContain(
      "kubik: warning: archil sandbox kubik-abc123 may still exist; delete it in the Archil dashboard",
    );
    expect(stderr).toContain(
      "kubik: warning: daytona sandbox https://proxy.example.com/?token=[REDACTED] may still exist; delete it in the Daytona dashboard",
    );
    expect(stderr).not.toContain(secret);
  });

  it.each(["SIGINT", "SIGTERM"] as const)(
    "skips straight to the named warning on %s during the cleanup wait",
    async (signal) => {
      vi.useFakeTimers();
      const io = makeMockCliIo(STANDALONE_ENV);
      let unfinished = 0;
      let aborted = false;

      const pendingItem = {
        provider: "archil",
        target: "kubik-sigint-99",
        status: "pending" as const,
      };

      const { deps } = remoteDeps(
        {
          closeAll: async () => ({
            closedSessions: 0,
            killedRuns: 0,
            errors: [],
            unconfirmedCleanups: 1,
            pendingCleanups: [pendingItem],
          }),
          waitForPendingCleanups: (opts) =>
            new Promise((resolve) => {
              opts?.signal?.addEventListener(
                "abort",
                () => {
                  aborted = true;
                  resolve([pendingItem]);
                },
                { once: true },
              );
            }),
        },
        {
          onUnfinishedShutdown: () => {
            unfinished += 1;
          },
        },
      );

      const cliPromise = runCli(["status"], io, deps);
      await vi.advanceTimersByTimeAsync(0);
      expect(io.stderrLines()).toEqual([
        "kubik: waiting for 1 sandbox cleanup (Ctrl-C to skip)",
      ]);

      io.triggerSignal(signal);
      await expect(cliPromise).resolves.toBe(0);
      expect(aborted).toBe(true);
      expect(unfinished).toBe(1);
      expect(io.stderrLines()).toEqual([
        "kubik: waiting for 1 sandbox cleanup (Ctrl-C to skip)",
        "kubik: warning: archil sandbox kubik-sigint-99 may still exist; delete it in the Archil dashboard",
      ]);
    },
  );

  it("keeps --json stdout strictly valid JSON while waiting and warning on stderr", async () => {
    vi.useFakeTimers();
    const io = makeMockCliIo(STANDALONE_ENV);
    let waited = false;
    const pendingItem = {
      provider: "archil",
      target: "kubik-json-1",
      status: "pending" as const,
    };

    const { deps } = remoteDeps({
      closeAll: async () => ({
        closedSessions: 0,
        killedRuns: 0,
        errors: [],
        unconfirmedCleanups: 1,
        pendingCleanups: [pendingItem],
      }),
      waitForPendingCleanups: async () => {
        waited = true;
        return [pendingItem];
      },
    });

    expect(await runCli(["--json", "status"], io, deps)).toBe(0);
    expect(waited).toBe(true);
    expect(JSON.parse(io.stdoutText())).toMatchObject({ ok: true });
    expect(io.stderrLines()).toEqual([
      "kubik: waiting for 1 sandbox cleanup (Ctrl-C to skip)",
      "kubik: warning: archil sandbox kubik-json-1 may still exist; delete it in the Archil dashboard",
    ]);
  });

  it("does not run the standalone cleanup wait in remote mode", async () => {
    const io = makeMockCliIo(REMOTE_ENV);
    let waitCalls = 0;
    const { deps } = remoteDeps({
      closeAll: async () => ({
        closedSessions: 0,
        killedRuns: 0,
        errors: [],
        unconfirmedCleanups: 0,
        pendingCleanups: [],
      }),
      waitForPendingCleanups: async () => {
        waitCalls += 1;
        return [];
      },
    });

    expect(await runCli(["status"], io, deps)).toBe(0);
    expect(waitCalls).toBe(0);
    expect(io.stderrText()).toBe("");
  });

  it("warns immediately without waiting when a cleanup already finished incomplete before closeAll returned", async () => {
    const io = makeMockCliIo(STANDALONE_ENV);
    let waitCalls = 0;
    const { deps } = remoteDeps({
      closeAll: async () => ({
        closedSessions: 0,
        killedRuns: 0,
        errors: [],
        unconfirmedCleanups: 1,
        pendingCleanups: [
          {
            provider: "archil",
            target: "kubik-already-failed",
            status: "incomplete",
          },
        ],
      }),
      waitForPendingCleanups: async () => {
        waitCalls += 1;
        return [];
      },
    });

    expect(await runCli(["status"], io, deps)).toBe(0);
    expect(waitCalls).toBe(0);
    expect(io.stderrLines()).toEqual([
      "kubik: warning: archil sandbox kubik-already-failed may still exist; delete it in the Archil dashboard",
    ]);
  });
});
