import { ConvexError } from "convex/values";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";
import { api, internal } from "./_generated/api";
import type { Id } from "./_generated/dataModel";
import { env } from "./_generated/server";
import { streamNebiusChat } from "./explanations/nebius";
import {
  EXPLANATIONS_PER_OWNER_PER_HOUR,
  GLOBAL_EXPLANATIONS_PER_DAY,
  rateLimiter,
} from "./guardrails";
import {
  resetProviderRegistryForTests,
  setProviderRegistryForTests,
} from "./providers/registry";
import {
  createKubikConvexTest,
  createMockProviderRegistry,
  pinRateLimiterShards,
} from "./test.setup";

/** Empties shards 0 and 1 (one per call) of the sharded global daily bucket. */
async function drainPinnedExplanationShards(
  t: ReturnType<typeof createKubikConvexTest>,
): Promise<void> {
  await t.run(async (ctx) => {
    for (let call = 0; call < 2; call += 1) {
      const status = await rateLimiter.limit(ctx, "globalExplanationsPerDay", {
        key: "global",
        count: GLOBAL_EXPLANATIONS_PER_DAY / 4,
      });
      expect(status.ok).toBe(true);
    }
  });
}

const FAKE_NEBIUS_KEY = "nebius-fake-key-0123456789abcdef";
const MODEL = "nvidia/Nemotron-3_5-Lightning";
const FALLBACK_MODEL = "openai/gpt-oss-120b";
const NEBIUS_URL = "https://api.tokenfactory.nebius.com/v1/chat/completions";

const mutableEnv = env as Record<string, string | undefined>;
const ENV_KEYS = [
  "NEBIUS_API_KEY",
  "NEBIUS_MODEL_ID",
  "NEBIUS_FALLBACK_MODEL_ID",
  "EXPLANATION_DAILY_BUDGET_CAP_USD",
] as const;
const ORIGINAL_ENV = Object.fromEntries(
  ENV_KEYS.map((key) => [key, mutableEnv[key]]),
);

function restoreEnv(): void {
  for (const key of ENV_KEYS) {
    if (ORIGINAL_ENV[key] === undefined) {
      delete mutableEnv[key];
    } else {
      mutableEnv[key] = ORIGINAL_ENV[key];
    }
  }
}

type SseEvent = {
  /** Milliseconds after the request started when this event arrives. */
  atMs: number;
  data: Record<string, unknown> | "[DONE]";
  /** Runs just before the event is delivered (e.g. to read mid-stream state). */
  before?: () => Promise<void>;
};

type CapturedRequest = {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
  rawBody: string;
};

function contentChunk(
  content: string,
  model: string = MODEL,
): Record<string, unknown> {
  return {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    model,
    choices: [{ index: 0, delta: { content }, finish_reason: null }],
    usage: null,
  };
}

function usageChunk(
  promptTokens: number,
  completionTokens: number,
  model: string = MODEL,
): Record<string, unknown> {
  return {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    model,
    choices: [],
    usage: {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
    },
  };
}

const ANSWER_PARTS = [
  "Why this Provider: Blaxel was pinned for this Run.",
  "\nWhat happened: The command printed the kernel version and exited 0.",
  "\nFix: Nothing to fix.",
];

function standardStream(
  opts: {
    promptTokens?: number;
    completionTokens?: number;
    beforeThird?: () => Promise<void>;
    /** The model id Nebius reports in each chunk (defaults to MODEL). */
    model?: string;
  } = {},
): SseEvent[] {
  const model = opts.model ?? MODEL;
  return [
    { atMs: 400, data: contentChunk(ANSWER_PARTS[0], model) },
    { atMs: 500, data: contentChunk(ANSWER_PARTS[1], model) },
    {
      atMs: 650,
      data: contentChunk(ANSWER_PARTS[2], model),
      before: opts.beforeThird,
    },
    {
      atMs: 700,
      data: usageChunk(
        opts.promptTokens ?? 500,
        opts.completionTokens ?? 75,
        model,
      ),
    },
    { atMs: 700, data: "[DONE]" },
  ];
}

type FakeNebiusResponse =
  | {
      kind: "stream";
      events: SseEvent[];
      /** Keep the stream open after the last event until the request is aborted. */
      hangAfterEvents?: boolean;
    }
  | { kind: "http_error"; status: number; body: string }
  | { kind: "hang" };

/** Replaces global fetch with a scripted Nebius responder; records every request. */
function installFakeNebius(responses: () => FakeNebiusResponse) {
  const requests: CapturedRequest[] = [];
  const encoder = new TextEncoder();

  const fakeFetch = async (
    input: RequestInfo | URL,
    init?: RequestInit,
  ): Promise<Response> => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url;
    const rawBody = typeof init?.body === "string" ? init.body : "";
    requests.push({
      url,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      body: rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {},
      rawBody,
    });

    const plan = responses();
    const signal = init?.signal;
    if (plan.kind === "hang") {
      return await new Promise<Response>((_resolve, reject) => {
        signal?.addEventListener("abort", () => {
          reject(new DOMException("The operation was aborted.", "AbortError"));
        });
      });
    }
    if (plan.kind === "http_error") {
      return new Response(plan.body, { status: plan.status });
    }

    const startedAt = Date.now();
    let index = 0;
    const stream = new ReadableStream<Uint8Array>({
      async pull(controller) {
        const event = plan.events[index];
        index += 1;
        if (!event) {
          if (plan.hangAfterEvents) {
            await new Promise<void>((resolve) => {
              signal?.addEventListener("abort", () => resolve());
            });
            controller.error(
              new DOMException("The operation was aborted.", "AbortError"),
            );
            return;
          }
          controller.close();
          return;
        }
        await event.before?.();
        vi.setSystemTime(startedAt + event.atMs);
        const payload =
          event.data === "[DONE]" ? "[DONE]" : JSON.stringify(event.data);
        controller.enqueue(encoder.encode(`data: ${payload}\n\n`));
      },
    });
    return new Response(stream, {
      status: 200,
      headers: { "Content-Type": "text/event-stream" },
    });
  };

  vi.stubGlobal("fetch", fakeFetch);
  return { requests };
}

type PromptPayload = {
  command: string;
  runStatus: string;
  policyUsed: string;
  routeChain: string[];
  attempts: Array<Record<string, unknown>>;
  candidateProviders: Array<Record<string, unknown>>;
  stderrTail: string;
  stdoutTail: string;
};

function promptPayloadOf(request: CapturedRequest): PromptPayload {
  const messages = request.body.messages as Array<{
    role: string;
    content: string;
  }>;
  const user = messages.find((message) => message.role === "user");
  const json = user?.content.replace(/^Run data \(JSON\):\n/, "") ?? "{}";
  return JSON.parse(json) as PromptPayload;
}

const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).length;

async function finishAll(t: ReturnType<typeof createKubikConvexTest>) {
  await t.finishAllScheduledFunctions(() => {});
}

/**
 * Advances fake timers in small steps, so a retry started after one timeout
 * runs before the next timer is due (`vi.runAllTimers` would fire every
 * pending timeout at once).
 */
function stepTimers(): void {
  vi.advanceTimersByTime(100);
}

async function submitFinishedPublicRun(
  t: ReturnType<typeof createKubikConvexTest>,
  command = "uname -a",
): Promise<Id<"runs">> {
  const runId = await t.mutation(api.runs.submitRun, {
    command,
    providerId: "blaxel",
    runtime: "bash",
  });
  await finishAll(t);
  return runId;
}

/** A finished public Run fixture, for tests that need many Runs quickly. */
async function insertFinishedRun(
  t: ReturnType<typeof createKubikConvexTest>,
): Promise<Id<"runs">> {
  return await t.run(async (ctx) => {
    const now = Date.now();
    const runId = await ctx.db.insert("runs", {
      source: "ui",
      visibility: "public",
      command: "echo hi",
      runtime: "bash",
      policyUsed: "pinned:blaxel",
      pinnedProvider: "blaxel",
      selectedProvider: "blaxel",
      raceId: null,
      isByok: false,
      status: "succeeded",
      bootMs: 10,
      execMs: 5,
      costUsd: 0.00001,
      exitCode: 0,
      failureClass: null,
      errorMessage: null,
      cancelRequestedAt: null,
      ttlDeadlineAt: now + 30_000,
      createdAt: now,
      completedAt: now,
    });
    await ctx.db.insert("runLogs", {
      runId,
      attemptId: null,
      seq: 1,
      stream: "system",
      text: "Queued via pinned:blaxel (blaxel)",
      ts: now,
    });
    return runId;
  });
}

type ExplanationErrorData = {
  code: string;
  message: string;
  retryAfterMs?: number;
  window?: string;
};

async function captureConvexError(
  promise: Promise<unknown>,
): Promise<ExplanationErrorData> {
  const error = await promise.then(
    () => null,
    (caught: unknown) => caught,
  );
  expect(error).toBeInstanceOf(ConvexError);
  return (error as ConvexError<ExplanationErrorData>).data;
}

describe("Run Explanations", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-21T08:00:00.000Z"));
    mutableEnv.NEBIUS_API_KEY = FAKE_NEBIUS_KEY;
    mutableEnv.NEBIUS_MODEL_ID = MODEL;
    delete mutableEnv.NEBIUS_FALLBACK_MODEL_ID;
    delete mutableEnv.EXPLANATION_DAILY_BUDGET_CAP_USD;
    setProviderRegistryForTests(
      createMockProviderRegistry({ configured: ["blaxel", "instabox"] }),
    );
  });

  afterEach(() => {
    resetProviderRegistryForTests();
    restoreEnv();
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("explains a finished public Run once, streams it, measures it, and reuses it for the next request", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const runId = await submitFinishedPublicRun(t);

    const midStream: Array<{ status: string; text: string } | null> = [];
    const fake = installFakeNebius(() => ({
      kind: "stream",
      events: standardStream({
        beforeThird: async () => {
          const doc = await t.query(api.explanations.getRunExplanation, {
            runId,
          });
          midStream.push(doc ? { status: doc.status, text: doc.text } : null);
        },
      }),
    }));

    const requestedAt = Date.now();
    const first = await t.mutation(api.explanations.requestRunExplanation, {
      runId,
      ownerSecret: "viewer-secret-aaaaaaaaaaaa",
    });
    expect(first.cached).toBe(false);
    await finishAll(t);

    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0].url).toBe(NEBIUS_URL);
    expect(fake.requests[0].headers.authorization).toBe(
      `Bearer ${FAKE_NEBIUS_KEY}`,
    );
    expect(fake.requests[0].body).toMatchObject({
      model: MODEL,
      reasoning_effort: "none",
      temperature: 0.2,
      max_tokens: 400,
      stream: true,
      stream_options: { include_usage: true },
    });

    // The first delta was flushed (400 ms after start) before the third arrived.
    expect(midStream).toEqual([{ status: "streaming", text: ANSWER_PARTS[0] }]);

    const done = await t.query(api.explanations.getRunExplanation, { runId });
    expect(done).toMatchObject({
      _id: first.explanationId,
      runId,
      status: "done",
      text: ANSWER_PARTS.join(""),
      model: MODEL,
      ttftMs: 400,
      // 75 completion tokens over the 300 ms between first token and stream end.
      tokensPerSecond: 250,
      promptTokens: 500,
      completionTokens: 75,
      // 500 x $0.06/1M + 75 x $0.24/1M
      costUsd: 0.000048,
      errorMessage: null,
    });
    // The real request time, which the UI's elapsed counter counts from.
    expect(done!.startedAt).toBeGreaterThanOrEqual(requestedAt);
    expect(done!.startedAt).toBeLessThan(requestedAt + 400);
    expect(done?.completedAt).not.toBeNull();

    const second = await t.mutation(api.explanations.requestRunExplanation, {
      runId,
      ownerSecret: "another-viewer-bbbbbbbbbbbb",
    });
    await finishAll(t);
    expect(second).toEqual({
      explanationId: first.explanationId,
      cached: true,
    });
    expect(fake.requests).toHaveLength(1);
  });

  it("refuses a private Run to non-owners and explains it for the owner", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "private-run-owner-secret-1";
    const runId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      providerId: "blaxel",
      runtime: "bash",
      ownerSecret,
      visibility: "private",
    });
    await finishAll(t);
    const fake = installFakeNebius(() => ({
      kind: "stream",
      events: standardStream(),
    }));

    const strangerError = await captureConvexError(
      t.mutation(api.explanations.requestRunExplanation, {
        runId,
        ownerSecret: "someone-else-secret-0001",
      }),
    );
    expect(strangerError.code).toBe("forbidden");
    const anonymousError = await captureConvexError(
      t.mutation(api.explanations.requestRunExplanation, { runId }),
    );
    expect(anonymousError.code).toBe("forbidden");
    expect(fake.requests).toHaveLength(0);

    await t.mutation(api.explanations.requestRunExplanation, {
      runId,
      ownerSecret,
    });
    await finishAll(t);
    expect(fake.requests).toHaveLength(1);

    const forOwner = await t.query(api.explanations.getRunExplanation, {
      runId,
      ownerSecret,
    });
    expect(forOwner?.status).toBe("done");
    const forStranger = await t.query(api.explanations.getRunExplanation, {
      runId,
      ownerSecret: "someone-else-secret-0001",
    });
    expect(forStranger).toBeNull();
  });

  it("refuses Runs that have not finished", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const fake = installFakeNebius(() => ({
      kind: "stream",
      events: standardStream(),
    }));
    const queuedRunId = await t.mutation(api.runs.submitRun, {
      command: "sleep 5",
      providerId: "blaxel",
      runtime: "bash",
    });

    for (const status of ["queued", "booting", "running"] as const) {
      await t.run(async (ctx) => {
        await ctx.db.patch("runs", queuedRunId, { status });
      });
      const error = await captureConvexError(
        t.mutation(api.explanations.requestRunExplanation, {
          runId: queuedRunId,
        }),
      );
      expect(error.code).toBe("conflict");
    }
    expect(fake.requests).toHaveLength(0);
  });

  it("hides and refuses explanations when the Nebius key or model is missing", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const runId = await submitFinishedPublicRun(t);
    const fake = installFakeNebius(() => ({
      kind: "stream",
      events: standardStream(),
    }));

    expect(await t.query(api.explanations.isRunExplanationEnabled, {})).toBe(
      true,
    );

    delete mutableEnv.NEBIUS_API_KEY;
    expect(await t.query(api.explanations.isRunExplanationEnabled, {})).toBe(
      false,
    );
    const noKey = await captureConvexError(
      t.mutation(api.explanations.requestRunExplanation, { runId }),
    );
    expect(noKey.code).toBe("not_configured");

    mutableEnv.NEBIUS_API_KEY = FAKE_NEBIUS_KEY;
    mutableEnv.NEBIUS_MODEL_ID = "  ";
    expect(await t.query(api.explanations.isRunExplanationEnabled, {})).toBe(
      false,
    );
    const noModel = await captureConvexError(
      t.mutation(api.explanations.requestRunExplanation, { runId }),
    );
    expect(noModel.code).toBe("not_configured");
    expect(fake.requests).toHaveLength(0);
  });

  it("sends only the decided Run fields, with today's prices and boot baselines for the route chain", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const runId = await t.mutation(api.runs.submitRun, {
      command: "echo checking && exit 1",
      runtime: "bash",
      policyOverride: "cheapest",
    });
    await finishAll(t);
    const fake = installFakeNebius(() => ({
      kind: "stream",
      events: standardStream(),
    }));

    await t.mutation(api.explanations.requestRunExplanation, { runId });
    await finishAll(t);

    const detail = await t.query(api.runs.getRunDetail, { runId });
    const providers = await t.query(api.providers.listProviders, {});
    const queuedChain = /\((.+)\)/.exec(detail!.logs[0].text)![1].split(" -> ");

    const messages = fake.requests[0].body.messages as Array<{
      role: string;
      content: string;
    }>;
    expect(messages.map((message) => message.role)).toEqual(["system", "user"]);
    expect(messages[0].content).toContain("Why this Provider:");
    expect(messages[0].content).toContain("What happened:");
    expect(messages[0].content).toContain("Fix:");
    expect(messages[0].content).toContain("not a snapshot");

    const payload = promptPayloadOf(fake.requests[0]);
    expect(Object.keys(payload).sort()).toEqual(
      [
        "attempts",
        "candidateProviders",
        "command",
        "policyUsed",
        "routeChain",
        "runStatus",
        "stderrTail",
        "stdoutTail",
      ].sort(),
    );
    expect(payload.command).toBe("echo checking && exit 1");
    expect(payload.runStatus).toBe("failed");
    expect(payload.policyUsed).toBe("cheapest");
    expect(payload.routeChain).toEqual(queuedChain);
    expect(payload.attempts).toEqual(
      detail!.attempts.map((attempt) => ({
        attemptNumber: attempt.attemptNumber,
        provider: attempt.providerId,
        status: attempt.status,
        bootMs: attempt.bootMs,
        execMs: attempt.execMs,
        costUsd: attempt.costUsd,
        exitCode: attempt.exitCode,
        failureClass: attempt.failureClass,
        errorMessage: attempt.errorMessage,
      })),
    );
    expect(payload.candidateProviders).toEqual(
      queuedChain.map((providerId) => {
        const provider = providers.find((p) => p.providerId === providerId)!;
        return {
          provider: providerId,
          hourlyUsd: provider.hourlyUsd,
          bootBaselineMs: provider.medianBootMs,
        };
      }),
    );
    expect(payload.stderrTail).toContain("command exited with status 1");
    expect(payload.stdoutTail).toContain("echo checking");
    // System log lines are not part of either tail.
    expect(payload.stdoutTail).not.toContain("Queued via");
    expect(payload.stderrTail).not.toContain("Queued via");
  });

  it("never sends a BYOK key, a Kubik or Luxor key, or the Nebius key to Nebius", async () => {
    const byokCanary = "byok-canary-daytona-998877";
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["blaxel"],
        mockOptions: {
          daytona: {
            configured: (creds) => Boolean(creds?.daytonaApiKey),
            emittedStdoutLine: `leaked ${byokCanary} in output\n`,
          },
        },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "byok-explain-owner-secret-1";
    const byokRunId = await t.action(api.byok.executeRunWithByok, {
      command: "uname -a",
      runtime: "bash",
      providerId: "daytona",
      ownerSecret,
      credentials: { daytonaApiKey: byokCanary },
    });
    await finishAll(t);

    const kubikKey = "kbk_live_abcdefghijklmnop1234";
    const luxorKey = "lx_a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8";
    const sharedRunId = await submitFinishedPublicRun(
      t,
      `curl -H "Authorization: Bearer ${FAKE_NEBIUS_KEY}" https://example.test`,
    );
    // Older or third-party rows may hold raw secrets; the prompt must still be clean.
    await t.run(async (ctx) => {
      const attempt = await ctx.db
        .query("attempts")
        .withIndex("by_runId", (q) => q.eq("runId", sharedRunId))
        .first();
      await ctx.db.patch("attempts", attempt!._id, {
        errorMessage: `upstream rejected key ${FAKE_NEBIUS_KEY} and ${kubikKey}`,
      });
      for (const [seq, stream, text] of [
        [100, "stderr", `auth failed for ${luxorKey}`],
        [101, "stderr", `retrying with ${FAKE_NEBIUS_KEY}`],
        [102, "stdout", `token=${kubikKey}`],
        [103, "stdout", `nebius key is ${FAKE_NEBIUS_KEY}`],
      ] as const) {
        await ctx.db.insert("runLogs", {
          runId: sharedRunId,
          attemptId: attempt!._id,
          seq,
          stream,
          text,
          ts: Date.now(),
        });
      }
    });

    const fake = installFakeNebius(() => ({
      kind: "stream",
      events: standardStream(),
    }));
    await t.mutation(api.explanations.requestRunExplanation, {
      runId: byokRunId,
      ownerSecret,
    });
    await t.mutation(api.explanations.requestRunExplanation, {
      runId: sharedRunId,
    });
    await finishAll(t);

    expect(fake.requests).toHaveLength(2);
    for (const request of fake.requests) {
      expect(request.rawBody).not.toContain(byokCanary);
      expect(request.rawBody).not.toContain(kubikKey);
      expect(request.rawBody).not.toContain(luxorKey);
      expect(request.rawBody).not.toContain(FAKE_NEBIUS_KEY);
    }
    const sharedPayload = promptPayloadOf(fake.requests[1]);
    expect(sharedPayload.stderrTail).toContain("[REDACTED]");
    expect(sharedPayload.stdoutTail).toContain("[REDACTED]");
    expect(sharedPayload.attempts[0].errorMessage).toContain("[REDACTED]");
    expect(sharedPayload.command).toContain("[REDACTED]");
  });

  it("cuts stderr to its last 2 KB and stdout to its last 1 KB", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const runId = await submitFinishedPublicRun(t);
    await t.run(async (ctx) => {
      let seq = 1_000;
      const insert = (stream: "stdout" | "stderr", text: string) =>
        ctx.db.insert("runLogs", {
          runId,
          attemptId: null,
          seq: seq++,
          stream,
          text,
          ts: Date.now(),
        });
      await insert("stderr", "STDERR-OLDEST");
      await insert("stdout", "STDOUT-OLDEST");
      for (let i = 0; i < 80; i += 1) {
        await insert("stderr", `stderr line ${i} é ${"x".repeat(60)}`);
        await insert("stdout", `stdout line ${i} ü ${"y".repeat(60)}`);
      }
      await insert("stderr", "STDERR-NEWEST");
      await insert("stdout", "STDOUT-NEWEST");
    });
    const fake = installFakeNebius(() => ({
      kind: "stream",
      events: standardStream(),
    }));

    await t.mutation(api.explanations.requestRunExplanation, { runId });
    await finishAll(t);

    const payload = promptPayloadOf(fake.requests[0]);
    expect(byteLength(payload.stderrTail)).toBeLessThanOrEqual(2 * 1024);
    expect(byteLength(payload.stderrTail)).toBeGreaterThan(2 * 1024 - 4);
    expect(byteLength(payload.stdoutTail)).toBeLessThanOrEqual(1024);
    expect(byteLength(payload.stdoutTail)).toBeGreaterThan(1024 - 4);
    expect(payload.stderrTail.endsWith("STDERR-NEWEST")).toBe(true);
    expect(payload.stdoutTail.endsWith("STDOUT-NEWEST")).toBe(true);
    expect(payload.stderrTail).not.toContain("STDERR-OLDEST");
    expect(payload.stdoutTail).not.toContain("STDOUT-OLDEST");
    expect(payload.stderrTail).not.toContain("\uFFFD");
    expect(payload.stdoutTail).not.toContain("\uFFFD");
  });

  it("keeps the stderr error line even when a noisy stdout buried it far back", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const runId = await submitFinishedPublicRun(t);
    await t.run(async (ctx) => {
      let seq = 1_000;
      await ctx.db.insert("runLogs", {
        runId,
        attemptId: null,
        seq: seq++,
        stream: "stderr",
        text: "fatal: STDERR-ROOT-CAUSE",
        ts: Date.now(),
      });
      for (let i = 0; i < 1_500; i += 1) {
        await ctx.db.insert("runLogs", {
          runId,
          attemptId: null,
          seq: seq++,
          stream: "stdout",
          text: `progress ${i}`,
          ts: Date.now(),
        });
      }
    });
    const fake = installFakeNebius(() => ({
      kind: "stream",
      events: standardStream(),
    }));

    await t.mutation(api.explanations.requestRunExplanation, { runId });
    await finishAll(t);

    const payload = promptPayloadOf(fake.requests[0]);
    expect(payload.stderrTail).toContain("fatal: STDERR-ROOT-CAUSE");
    expect(payload.stdoutTail).toContain("progress 1499");
  });

  it("lets a streaming explanation older than 60 s be retried, but not a fresh one", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const fake = installFakeNebius(() => ({
      kind: "stream",
      events: standardStream(),
    }));
    const insertStreaming = async (ageMs: number) => {
      const runId = await insertFinishedRun(t);
      const explanationId = await t.run(async (ctx) => {
        const now = Date.now();
        return await ctx.db.insert("runExplanations", {
          runId,
          status: "streaming",
          text: "Why this Provider: half",
          model: MODEL,
          ttftMs: null,
          tokensPerSecond: null,
          promptTokens: null,
          completionTokens: null,
          costUsd: null,
          errorMessage: null,
          attempt: 1,
          startedAt: now - ageMs,
          createdAt: now - ageMs,
          completedAt: null,
        });
      });
      return { runId, explanationId };
    };

    const fresh = await insertStreaming(30_000);
    expect(
      await t.mutation(api.explanations.requestRunExplanation, {
        runId: fresh.runId,
      }),
    ).toEqual({ explanationId: fresh.explanationId, cached: true });
    await finishAll(t);
    expect(fake.requests).toHaveLength(0);

    const stale = await insertStreaming(61_000);
    expect(
      await t.mutation(api.explanations.requestRunExplanation, {
        runId: stale.runId,
      }),
    ).toEqual({ explanationId: stale.explanationId, cached: false });
    await finishAll(t);
    expect(fake.requests).toHaveLength(1);
    expect(
      await t.query(api.explanations.getRunExplanation, {
        runId: stale.runId,
      }),
    ).toMatchObject({ status: "done", text: ANSWER_PARTS.join("") });
  });

  it("ignores late writes from an older attempt", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const runId = await insertFinishedRun(t);
    // Attempt 2 is the live one; attempt 1 was abandoned but may still write.
    const explanationId = await t.run(async (ctx) => {
      const now = Date.now();
      return await ctx.db.insert("runExplanations", {
        runId,
        status: "streaming",
        text: "Why this Provider: current",
        model: MODEL,
        ttftMs: null,
        tokensPerSecond: null,
        promptTokens: null,
        completionTokens: null,
        costUsd: null,
        errorMessage: null,
        attempt: 2,
        startedAt: now,
        createdAt: now,
        completedAt: null,
      });
    });
    const before = await t.query(api.explanations.getRunExplanation, {
      runId,
    });
    expect(before?.status).toBe("streaming");

    await t.mutation(internal.explanations.internalUpdateStreamingText, {
      explanationId,
      attempt: 1,
      text: "Why this Provider: stale text",
    });
    await t.mutation(internal.explanations.internalCompleteExplanation, {
      explanationId,
      attempt: 1,
      text: "Why this Provider: stale answer",
      model: MODEL,
      ttftMs: 100,
      tokensPerSecond: 100,
      promptTokens: 10,
      completionTokens: 10,
      costUsd: 0.000003,
    });
    await t.mutation(internal.explanations.internalFailExplanation, {
      explanationId,
      attempt: 1,
      errorMessage: "stale failure",
    });

    expect(
      await t.query(api.explanations.getRunExplanation, { runId }),
    ).toEqual(before);
  });

  it("uses no limit capacity for requests refused before calling Nebius", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const fake = installFakeNebius(() => ({
      kind: "stream",
      events: standardStream(),
    }));
    const ownerSecret = "refused-owner-secret-0001";
    const request = (runId: Id<"runs">) =>
      t.mutation(api.explanations.requestRunExplanation, {
        runId,
        ownerSecret,
      });
    const refuseTimes = async (times: number, code: string) => {
      const runId = await insertFinishedRun(t);
      for (let i = 0; i < times; i += 1) {
        expect((await captureConvexError(request(runId))).code).toBe(code);
      }
    };

    delete mutableEnv.NEBIUS_API_KEY;
    await refuseTimes(4, "not_configured");
    mutableEnv.NEBIUS_API_KEY = FAKE_NEBIUS_KEY;

    const runningRunId = await insertFinishedRun(t);
    await t.run(async (ctx) => {
      await ctx.db.patch("runs", runningRunId, { status: "running" });
    });
    for (let i = 0; i < 4; i += 1) {
      expect((await captureConvexError(request(runningRunId))).code).toBe(
        "conflict",
      );
    }

    const privateRunId = await insertFinishedRun(t);
    await t.run(async (ctx) => {
      await ctx.db.patch("runs", privateRunId, {
        visibility: "private",
        ownerId: "someone-else",
      });
    });
    for (let i = 0; i < 4; i += 1) {
      expect((await captureConvexError(request(privateRunId))).code).toBe(
        "forbidden",
      );
    }

    // A tripped global limit refuses after the per-owner limits were checked.
    // The bucket is sharded; pinned to two shards it holds half its cap.
    onTestFinished(pinRateLimiterShards());
    await drainPinnedExplanationShards(t);
    await refuseTimes(4, "rate_limited");
    await t.run(async (ctx) => {
      await rateLimiter.reset(ctx, "globalExplanationsPerDay", {
        key: "global",
      });
    });

    const ledgerId = await t.run(
      async (ctx) =>
        await ctx.db.insert("explanationBudgetLedger", {
          dayKey: new Date().toISOString().slice(0, 10),
          spentUsd: 2,
          capUsd: 2,
          explanationsCount: 1,
          tripped: true,
          updatedAt: Date.now(),
        }),
    );
    await refuseTimes(4, "budget_exceeded");
    await t.run(async (ctx) => {
      await ctx.db.delete("explanationBudgetLedger", ledgerId);
    });

    expect(fake.requests).toHaveLength(0);
    for (let i = 0; i < EXPLANATIONS_PER_OWNER_PER_HOUR; i += 1) {
      expect((await request(await insertFinishedRun(t))).cached).toBe(false);
      await finishAll(t);
    }
    expect(fake.requests).toHaveLength(EXPLANATIONS_PER_OWNER_PER_HOUR);
    const error = await captureConvexError(request(await insertFinishedRun(t)));
    expect(error).toMatchObject({ code: "rate_limited", window: "hour" });
  });

  it("limits each owner to 10 Nebius calls per hour and 30 per day, and cached answers use none", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const fake = installFakeNebius(() => ({
      kind: "stream",
      events: standardStream(),
    }));
    const ownerSecret = "limit-owner-secret-0001";
    const request = (runId: Id<"runs">) =>
      t.mutation(api.explanations.requestRunExplanation, {
        runId,
        ownerSecret,
      });

    const firstRun = await insertFinishedRun(t);
    await request(firstRun);
    await finishAll(t);
    for (let i = 0; i < 20; i += 1) {
      expect((await request(firstRun)).cached).toBe(true);
    }
    for (let i = 0; i < 9; i += 1) {
      await request(await insertFinishedRun(t));
      await finishAll(t);
    }
    expect(fake.requests).toHaveLength(10);

    const hourError = await captureConvexError(
      request(await insertFinishedRun(t)),
    );
    expect(hourError).toMatchObject({ code: "rate_limited", window: "hour" });
    expect(hourError.retryAfterMs).toBeGreaterThan(0);
    // Another owner is unaffected.
    await t.mutation(api.explanations.requestRunExplanation, {
      runId: await insertFinishedRun(t),
      ownerSecret: "limit-other-owner-secret-02",
    });

    // Refill the hourly bucket twice more to reach the 30/day cap.
    for (let hour = 1; hour <= 2; hour += 1) {
      vi.setSystemTime(Date.UTC(2026, 11, 21, 8 + hour));
      for (let i = 0; i < 10; i += 1) {
        await request(await insertFinishedRun(t));
        await finishAll(t);
      }
    }
    vi.setSystemTime(new Date("2026-12-21T12:00:00.000Z"));
    const dayError = await captureConvexError(
      request(await insertFinishedRun(t)),
    );
    expect(dayError).toMatchObject({ code: "rate_limited", window: "day" });
    expect(dayError.message).toContain("paused until tomorrow");
    expect(fake.requests).toHaveLength(31);
  });

  it("stops every requester once the global 2,000 per day limit is used", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const fake = installFakeNebius(() => ({
      kind: "stream",
      events: standardStream(),
    }));
    const runId = await insertFinishedRun(t);
    // The bucket is sharded; pinned to two shards it holds half its cap.
    onTestFinished(pinRateLimiterShards());
    await drainPinnedExplanationShards(t);

    const error = await captureConvexError(
      t.mutation(api.explanations.requestRunExplanation, {
        runId,
        ownerSecret: "fresh-owner-secret-00001",
      }),
    );
    expect(error).toMatchObject({ code: "rate_limited", window: "day" });
    expect(error.retryAfterMs).toBeGreaterThan(0);
    expect(fake.requests).toHaveLength(0);
  });

  it("pauses explanations until tomorrow once the daily USD cap is spent", async () => {
    mutableEnv.EXPLANATION_DAILY_BUDGET_CAP_USD = "0.01";
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    // 200,000 x $0.06/1M + 100 x $0.24/1M = $0.012024, over the $0.01 cap.
    const fake = installFakeNebius(() => ({
      kind: "stream",
      events: standardStream({ promptTokens: 200_000, completionTokens: 100 }),
    }));
    const expensiveRun = await insertFinishedRun(t);
    await t.mutation(api.explanations.requestRunExplanation, {
      runId: expensiveRun,
    });
    await finishAll(t);
    const saved = await t.query(api.explanations.getRunExplanation, {
      runId: expensiveRun,
    });
    expect(saved?.costUsd).toBe(0.012024);

    const error = await captureConvexError(
      t.mutation(api.explanations.requestRunExplanation, {
        runId: await insertFinishedRun(t),
      }),
    );
    expect(error).toMatchObject({ code: "budget_exceeded", window: "day" });
    expect(error.message).toContain("paused until tomorrow");
    // About 16 h: from just after 08:00 UTC to the next UTC midnight.
    expect(error.retryAfterMs).toBeGreaterThan(16 * 60 * 60 * 1000 - 5_000);
    expect(error.retryAfterMs).toBeLessThanOrEqual(16 * 60 * 60 * 1000);

    // The saved answer is still served without a call.
    const cached = await t.mutation(api.explanations.requestRunExplanation, {
      runId: expensiveRun,
    });
    expect(cached.cached).toBe(true);
    expect(fake.requests).toHaveLength(1);
  });

  it("retries a first-token stall once on NEBIUS_FALLBACK_MODEL_ID, and saves and prices the model that answered", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T08:00:00.000Z"));
    mutableEnv.NEBIUS_FALLBACK_MODEL_ID = FALLBACK_MODEL;
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const runId = await insertFinishedRun(t);
    const plans: FakeNebiusResponse[] = [
      { kind: "hang" },
      { kind: "stream", events: standardStream({ model: FALLBACK_MODEL }) },
    ];
    const fake = installFakeNebius(() => plans.shift()!);

    const startedAt = Date.now();
    await t.mutation(api.explanations.requestRunExplanation, { runId });
    await t.finishAllScheduledFunctions(stepTimers, 1_000);

    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[0].body).toMatchObject({
      model: MODEL,
      reasoning_effort: "none",
    });
    expect(fake.requests[1].body).toMatchObject({
      model: FALLBACK_MODEL,
      reasoning_effort: "low",
    });
    const done = await t.query(api.explanations.getRunExplanation, { runId });
    // 500 x $0.15/1M + 75 x $0.60/1M = $0.00012 (gpt-oss-120b prices).
    expect(done).toMatchObject({
      status: "done",
      text: ANSWER_PARTS.join(""),
      model: FALLBACK_MODEL,
      ttftMs: 400,
      costUsd: 0.00012,
      errorMessage: null,
    });
    const elapsedMs = done!.completedAt! - startedAt;
    expect(elapsedMs).toBeGreaterThanOrEqual(4_000);
    expect(elapsedMs).toBeLessThan(6_000);
  });

  it("retries a first-token stall on the primary model when no fallback model is set", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T08:00:00.000Z"));
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const runId = await insertFinishedRun(t);
    const plans: FakeNebiusResponse[] = [
      { kind: "hang" },
      { kind: "stream", events: standardStream() },
    ];
    const fake = installFakeNebius(() => plans.shift()!);

    const startedAt = Date.now();
    await t.mutation(api.explanations.requestRunExplanation, { runId });
    await t.finishAllScheduledFunctions(stepTimers, 1_000);

    expect(fake.requests).toHaveLength(2);
    expect(fake.requests[1].body).toMatchObject({
      model: MODEL,
      reasoning_effort: "none",
    });
    const done = await t.query(api.explanations.getRunExplanation, { runId });
    expect(done).toMatchObject({
      status: "done",
      text: ANSWER_PARTS.join(""),
      model: MODEL,
      costUsd: 0.000048,
      errorMessage: null,
    });
    const elapsedMs = done!.completedAt! - startedAt;
    expect(elapsedMs).toBeGreaterThanOrEqual(4_000);
    expect(elapsedMs).toBeLessThan(6_000);
  });

  it("prices an unpriced fallback model at the deliberately high fallback price", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T08:00:00.000Z"));
    mutableEnv.NEBIUS_FALLBACK_MODEL_ID = "vendor/unpriced-model";
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const runId = await insertFinishedRun(t);
    const plans: FakeNebiusResponse[] = [
      { kind: "hang" },
      {
        kind: "stream",
        events: standardStream({ model: "vendor/unpriced-model" }),
      },
    ];
    installFakeNebius(() => plans.shift()!);

    await t.mutation(api.explanations.requestRunExplanation, { runId });
    await t.finishAllScheduledFunctions(stepTimers, 1_000);

    const done = await t.query(api.explanations.getRunExplanation, { runId });
    // 500 x $1.00/1M + 75 x $3.00/1M = $0.000725, not the primary's price.
    expect(done).toMatchObject({
      status: "done",
      model: "vendor/unpriced-model",
      costUsd: 0.000725,
    });
  });

  it("fails when the fallback also gets no first token within 4 s", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T08:00:00.000Z"));
    mutableEnv.NEBIUS_FALLBACK_MODEL_ID = FALLBACK_MODEL;
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const runId = await insertFinishedRun(t);
    const fake = installFakeNebius(() => ({ kind: "hang" }));

    const startedAt = Date.now();
    await t.mutation(api.explanations.requestRunExplanation, { runId });
    await t.finishAllScheduledFunctions(stepTimers, 1_000);

    expect(fake.requests.map((request) => request.body.model)).toEqual([
      MODEL,
      FALLBACK_MODEL,
    ]);
    const failed = await t.query(api.explanations.getRunExplanation, { runId });
    expect(failed).toMatchObject({
      status: "failed",
      text: "",
      errorMessage: "Nebius did not start answering on two tries (4 s each)",
      costUsd: null,
    });
    const elapsedMs = failed!.completedAt! - startedAt;
    expect(elapsedMs).toBeGreaterThanOrEqual(8_000);
    expect(elapsedMs).toBeLessThan(9_000);
  });

  it("sends reasoning_effort only for models with a known setting", async () => {
    const fake = installFakeNebius(() => ({
      kind: "stream",
      events: standardStream({ model: "Qwen/Qwen3-30B-A3B-Instruct-2507" }),
    }));

    const result = await streamNebiusChat({
      apiKey: FAKE_NEBIUS_KEY,
      model: "Qwen/Qwen3-30B-A3B-Instruct-2507",
      fallbackModel: null,
      system: "system",
      user: "user",
      onText: async () => {},
    });

    expect(result.model).toBe("Qwen/Qwen3-30B-A3B-Instruct-2507");
    expect(fake.requests[0].body).not.toHaveProperty("reasoning_effort");
  });

  it("never retries once content has streamed, gives up after 20 s in total, and allows a new request", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-21T08:00:00.000Z"));
    mutableEnv.NEBIUS_FALLBACK_MODEL_ID = FALLBACK_MODEL;
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const runId = await insertFinishedRun(t);
    let plan: FakeNebiusResponse = {
      kind: "stream",
      events: [{ atMs: 300, data: contentChunk("Why this Provider: Bla") }],
      hangAfterEvents: true,
    };
    const fake = installFakeNebius(() => plan);

    const startedAt = Date.now();
    await t.mutation(api.explanations.requestRunExplanation, { runId });
    await t.finishAllScheduledFunctions(stepTimers, 1_000);

    expect(fake.requests).toHaveLength(1);
    const failed = await t.query(api.explanations.getRunExplanation, { runId });
    expect(failed).toMatchObject({
      status: "failed",
      text: "",
      errorMessage: "Nebius did not finish within 20 s",
      costUsd: null,
    });
    const elapsedMs = failed!.completedAt! - startedAt;
    expect(elapsedMs).toBeGreaterThanOrEqual(20_000);
    expect(elapsedMs).toBeLessThan(21_000);

    plan = { kind: "stream", events: standardStream() };
    const retry = await t.mutation(api.explanations.requestRunExplanation, {
      runId,
    });
    expect(retry.cached).toBe(false);
    await t.finishAllScheduledFunctions(stepTimers, 1_000);
    expect(fake.requests).toHaveLength(2);
    const done = await t.query(api.explanations.getRunExplanation, { runId });
    expect(done).toMatchObject({
      _id: failed!._id,
      status: "done",
      text: ANSWER_PARTS.join(""),
      errorMessage: null,
    });
  });

  it("passes a failing stream write through unchanged instead of blaming Nebius", async () => {
    installFakeNebius(() => ({ kind: "stream", events: standardStream() }));
    const writeError = new Error("streaming text mutation failed");

    const outcome = await streamNebiusChat({
      apiKey: FAKE_NEBIUS_KEY,
      model: MODEL,
      system: "system",
      user: "user",
      onText: () => Promise.reject(writeError),
    }).then(
      () => null,
      (caught: unknown) => caught,
    );

    expect(outcome).toBe(writeError);
  });

  it("marks HTTP errors and mid-stream errors as failed, and each retry counts against the hourly limit", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const runId = await insertFinishedRun(t);
    let plan: FakeNebiusResponse = {
      kind: "http_error",
      status: 503,
      body: '{"detail":"overloaded"}',
    };
    const fake = installFakeNebius(() => plan);
    const ownerSecret = "retry-owner-secret-00001";
    const request = () =>
      t.mutation(api.explanations.requestRunExplanation, {
        runId,
        ownerSecret,
      });

    await request();
    await finishAll(t);
    expect(
      await t.query(api.explanations.getRunExplanation, { runId }),
    ).toMatchObject({
      status: "failed",
      text: "",
      errorMessage: "Nebius returned HTTP 503",
    });

    plan = {
      kind: "stream",
      events: [
        { atMs: 300, data: contentChunk("Why this Provider: partial") },
        { atMs: 350, data: { error: { message: "internal error" } } },
        { atMs: 360, data: "[DONE]" },
      ],
    };
    await request();
    await finishAll(t);
    expect(
      await t.query(api.explanations.getRunExplanation, { runId }),
    ).toMatchObject({
      status: "failed",
      text: "",
      errorMessage: "Nebius reported an error mid-stream",
    });

    for (let i = 0; i < 8; i += 1) {
      expect((await request()).cached).toBe(false);
      await finishAll(t);
    }
    expect(fake.requests).toHaveLength(10);
    const error = await captureConvexError(request());
    expect(error).toMatchObject({ code: "rate_limited", window: "hour" });
  });

  it("records explanationBudgetLedger spend on mid-stream errors, missing usage, empty answers, and stall retries", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T08:00:00.000Z"));
    mutableEnv.NEBIUS_FALLBACK_MODEL_ID = FALLBACK_MODEL;

    const readLedgerSpent = async (
      t: ReturnType<typeof createKubikConvexTest>,
    ) =>
      await t.run(async (ctx) => {
        const rows = await ctx.db.query("explanationBudgetLedger").collect();
        return rows.reduce((sum, row) => sum + row.spentUsd, 0);
      });

    // 1. Mid-stream error frame after content
    {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      const runId = await insertFinishedRun(t);
      installFakeNebius(() => ({
        kind: "stream",
        events: [
          { atMs: 100, data: contentChunk("Why this Provider: partial") },
          { atMs: 150, data: { error: { message: "mid-stream fail" } } },
          { atMs: 160, data: "[DONE]" },
        ],
      }));
      await t.mutation(api.explanations.requestRunExplanation, { runId });
      await t.finishAllScheduledFunctions(stepTimers, 1_000);
      expect(await readLedgerSpent(t)).toBeGreaterThan(0);
    }

    // 2. Missing usage chunk after content
    {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      const runId = await insertFinishedRun(t);
      installFakeNebius(() => ({
        kind: "stream",
        events: [
          { atMs: 100, data: contentChunk("Answer without usage chunk") },
          { atMs: 150, data: "[DONE]" },
        ],
      }));
      await t.mutation(api.explanations.requestRunExplanation, { runId });
      await t.finishAllScheduledFunctions(stepTimers, 1_000);
      expect(await readLedgerSpent(t)).toBeGreaterThan(0);
    }

    // 3. Empty answer with explicit usage chunk records exact usage cost
    {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      const runId = await insertFinishedRun(t);
      installFakeNebius(() => ({
        kind: "stream",
        events: [
          { atMs: 100, data: usageChunk(1_000, 100, MODEL) },
          { atMs: 120, data: "[DONE]" },
        ],
      }));
      await t.mutation(api.explanations.requestRunExplanation, { runId });
      await t.finishAllScheduledFunctions(stepTimers, 1_000);
      // 1000 * $0.06/1M + 100 * $0.24/1M = $0.000084
      expect(await readLedgerSpent(t)).toBeCloseTo(0.000084, 8);
    }

    // 4. Stall retry records attempt 1 prompt estimate plus attempt 2 exact cost
    {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      const runId = await insertFinishedRun(t);
      const plans: FakeNebiusResponse[] = [
        { kind: "hang" },
        { kind: "stream", events: standardStream({ model: FALLBACK_MODEL }) },
      ];
      installFakeNebius(() => plans.shift()!);
      await t.mutation(api.explanations.requestRunExplanation, { runId });
      await t.finishAllScheduledFunctions(stepTimers, 1_000);
      const done = await t.query(api.explanations.getRunExplanation, { runId });
      // Document keeps the answering model receipt; ledger includes attempt 1 estimate.
      expect(done?.costUsd).toBe(0.00012);
      expect(await readLedgerSpent(t)).toBeGreaterThan(0.00012);
    }
  });

  it("redacts non-Bearer credential headers, curl -u, and URL userinfo in run.command before Nebius egress", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const runId = await insertFinishedRun(t);
    await t.run(async (ctx) => {
      await ctx.db.patch("runs", runId, {
        command:
          "curl -H 'x-api-key: canary-opaque-9f8e7d6c5b' -H 'Authorization: Basic Y2FuYXJ5OmJhc2lj' -u dev:canary-basic-pass https://svc:canary-url-pass@api.example.com/v1",
      });
    });
    const fake = installFakeNebius(() => ({
      kind: "stream",
      events: standardStream(),
    }));

    await t.mutation(api.explanations.requestRunExplanation, { runId });
    await finishAll(t);

    expect(fake.requests).toHaveLength(1);
    const rawBody = fake.requests[0].rawBody;
    expect(rawBody).not.toContain("canary-opaque-9f8e7d6c5b");
    expect(rawBody).not.toContain("Y2FuYXJ5OmJhc2lj");
    expect(rawBody).not.toContain("canary-basic-pass");
    expect(rawBody).not.toContain("canary-url-pass");
    expect(rawBody).toContain("[REDACTED]");
  });
});
