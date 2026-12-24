import { isRestrictedError } from "@convex-dev/cascade-delete";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "./_generated/api";
import type { Doc, Id, TableNames } from "./_generated/dataModel";
import { env, type MutationCtx } from "./_generated/server";
import { cascade, getRetentionDays } from "./cascade";
import { leaseGlobalKey, shardedCounter } from "./counters";
import { createKubikConvexTest } from "./test.setup";

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 5, 15, 12, 0, 0);
const OLD = NOW - 40 * DAY;
const RECENT = NOW - 5 * DAY;

type TestConvex = ReturnType<typeof createKubikConvexTest>;
type RunStatus = Doc<"runs">["status"];
type SessionStatus = Doc<"sessions">["status"];

const mutableEnv = env as Record<string, string | undefined>;
let originalRetention: string | undefined;

beforeEach(() => {
  vi.useFakeTimers();
  originalRetention = mutableEnv.RETENTION_DAYS;
  delete mutableEnv.RETENTION_DAYS;
});

afterEach(() => {
  vi.useRealTimers();
  if (originalRetention === undefined) delete mutableEnv.RETENTION_DAYS;
  else mutableEnv.RETENTION_DAYS = originalRetention;
});

async function insertApiKey(t: TestConvex): Promise<Id<"apiKeys">> {
  return await t.run(
    async (ctx) =>
      await ctx.db.insert("apiKeys", {
        name: "retention",
        prefix: "kb_test",
        keyHash: `hash-${Math.random()}`,
        createdAt: OLD,
        lastUsedAt: null,
        revokedAt: null,
      }),
  );
}

interface RunSeed {
  status?: RunStatus;
  createdAt?: number;
  completedAt?: number | null;
  apiKeyId?: Id<"apiKeys">;
  raceId?: string | null;
}

async function insertRun(t: TestConvex, seed: RunSeed = {}) {
  const createdAt = seed.createdAt ?? OLD;
  const status = seed.status ?? "succeeded";
  return await t.run(
    async (ctx) =>
      await ctx.db.insert("runs", {
        source: "sdk",
        apiKeyId: seed.apiKeyId,
        command: "echo hi",
        runtime: "bash",
        policyUsed: "balanced",
        pinnedProvider: null,
        selectedProvider: "daytona",
        raceId: seed.raceId ?? null,
        status,
        bootMs: 1,
        execMs: 1,
        costUsd: 0,
        exitCode: 0,
        failureClass: null,
        errorMessage: null,
        cancelRequestedAt: null,
        ttlDeadlineAt: createdAt + 60_000,
        createdAt,
        completedAt:
          seed.completedAt === undefined
            ? status === "succeeded" || status === "failed"
              ? createdAt + 1_000
              : null
            : seed.completedAt,
      }),
  );
}

interface RunChildren {
  attemptId: Id<"attempts">;
  logId: Id<"runLogs">;
  leaseId: Id<"sandboxLeases">;
  explanationId: Id<"runExplanations">;
}

async function insertRunChildren(
  t: TestConvex,
  runId: Id<"runs">,
  leaseStatus: Doc<"sandboxLeases">["status"] = "released",
): Promise<RunChildren> {
  return await t.run(async (ctx) => {
    const attemptId = await ctx.db.insert("attempts", {
      runId,
      attemptNumber: 1,
      providerId: "daytona",
      status: "succeeded",
      bootMs: 1,
      execMs: 1,
      costUsd: 0,
      exitCode: 0,
      failureClass: null,
      errorMessage: null,
      sandboxRef: "sbx-1",
      startedAt: OLD,
      completedAt: OLD,
    });
    const logId = await ctx.db.insert("runLogs", {
      runId,
      attemptId,
      seq: 1,
      stream: "stdout",
      text: "hi",
      ts: OLD,
    });
    const leaseId = await ctx.db.insert("sandboxLeases", {
      ownerKind: "attempt",
      runId,
      attemptId,
      providerId: "daytona",
      sandboxRef: `sbx-${runId}`,
      status: leaseStatus,
      createdAt: OLD,
      expiresAt: OLD + 60_000,
      reapedAt: null,
    });
    const explanationId = await ctx.db.insert("runExplanations", {
      runId,
      status: "done",
      attempt: 1,
      text: "because",
      model: "m",
      ttftMs: null,
      tokensPerSecond: null,
      promptTokens: null,
      completionTokens: null,
      costUsd: null,
      errorMessage: null,
      createdAt: OLD,
      startedAt: OLD,
      completedAt: OLD,
    });
    return { attemptId, logId, leaseId, explanationId };
  });
}

interface SessionSeed {
  status?: SessionStatus;
  createdAt?: number;
  closedAt?: number | null;
  apiKeyId?: Id<"apiKeys">;
}

async function insertSession(t: TestConvex, seed: SessionSeed = {}) {
  const createdAt = seed.createdAt ?? OLD;
  const status = seed.status ?? "closed";
  const terminal =
    status === "closed" ||
    status === "failed" ||
    status === "killed" ||
    status === "timed_out";
  return await t.run(
    async (ctx) =>
      await ctx.db.insert("sessions", {
        source: "sdk",
        apiKeyId: seed.apiKeyId,
        status,
        policyUsed: "balanced",
        pinnedProvider: null,
        selectedProvider: "daytona",
        isByok: false,
        sandboxRef: null,
        bootMs: 1,
        costUsd: 0,
        settledCostUsd: null,
        costSettled: false,
        failureClass: null,
        errorMessage: null,
        cancelRequestedAt: null,
        ttlSeconds: 3600,
        ttlDeadlineAt: createdAt + 3_600_000,
        createdAt,
        readyAt: null,
        closedAt:
          seed.closedAt === undefined
            ? terminal
              ? createdAt + 1_000
              : null
            : seed.closedAt,
      }),
  );
}

interface SessionChildren {
  commandId: Id<"sessionCommands">;
  sessionLogId: Id<"sessionLogs">;
  commandLogId: Id<"sessionLogs">;
  leaseId: Id<"sandboxLeases">;
}

async function insertSessionChildren(
  t: TestConvex,
  sessionId: Id<"sessions">,
  leaseStatus: Doc<"sandboxLeases">["status"] = "released",
): Promise<SessionChildren> {
  return await t.run(async (ctx) => {
    const commandId = await ctx.db.insert("sessionCommands", {
      sessionId,
      commandNumber: 1,
      mode: "foreground",
      command: "ls",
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
      pollIntervalMs: 500,
      startedAt: OLD,
      completedAt: OLD,
    });
    const sessionLogId = await ctx.db.insert("sessionLogs", {
      sessionId,
      commandId: null,
      seq: 1,
      stream: "system",
      text: "booted",
      ts: OLD,
    });
    const commandLogId = await ctx.db.insert("sessionLogs", {
      sessionId,
      commandId,
      seq: 1,
      stream: "stdout",
      text: "out",
      ts: OLD,
    });
    const leaseId = await ctx.db.insert("sandboxLeases", {
      ownerKind: "session",
      sessionId,
      providerId: "daytona",
      sandboxRef: `sbx-${sessionId}`,
      status: leaseStatus,
      createdAt: OLD,
      expiresAt: OLD + 60_000,
      reapedAt: null,
    });
    return { commandId, sessionLogId, commandLogId, leaseId };
  });
}

async function insertRace(
  t: TestConvex,
  runIds: Id<"runs">[],
  createdAt = OLD,
  apiKeyId?: Id<"apiKeys">,
) {
  return await t.run(
    async (ctx) =>
      await ctx.db.insert("races", {
        source: "sdk",
        apiKeyId,
        command: "echo hi",
        runtime: "bash",
        presetId: null,
        providerIds: ["daytona", "blaxel"],
        runIds,
        createdAt,
      }),
  );
}

async function insertIdempotency(
  t: TestConvex,
  apiKeyId: Id<"apiKeys">,
  key: string,
  createdAt: number,
) {
  return await t.run(
    async (ctx) =>
      await ctx.db.insert("idempotencyRecords", {
        apiKeyId,
        endpoint: "POST /runs",
        idempotencyKey: key,
        resourceId: "r",
        createdAt,
      }),
  );
}

async function exists<T extends TableNames>(
  t: TestConvex,
  table: T,
  id: Id<T>,
): Promise<boolean> {
  return await t.run(async (ctx) => (await ctx.db.get(table, id)) !== null);
}

async function count(t: TestConvex, table: TableNames): Promise<number> {
  return await t.run(
    async (ctx) => (await ctx.db.query(table).collect()).length,
  );
}

async function prune(
  t: TestConvex,
  args: {
    batchSize?: number;
    nowMs?: number;
    stage?: "races" | "runs" | "sessions" | "idempotencyRecords";
  } = {},
) {
  return await t.mutation(internal.retention.internalPruneExpiredHistory, {
    nowMs: NOW,
    ...args,
  });
}

async function drain(t: TestConvex) {
  await t.finishAllScheduledFunctions(vi.runAllTimers);
}

describe("getRetentionDays", () => {
  it.each([
    [undefined, 30],
    ["", 30],
    ["   ", 30],
    ["abc", 30],
    ["-5", 30],
    ["Infinity", 30],
    ["0", 0],
    ["7", 7],
    ["7.9", 7],
    ["0.5", 1],
    ["99999", 3650],
  ])("parses %j as %j", (raw, expected) => {
    if (raw === undefined) delete mutableEnv.RETENTION_DAYS;
    else mutableEnv.RETENTION_DAYS = raw;
    expect(getRetentionDays()).toBe(expected);
  });
});

describe("retention: Runs", () => {
  it("cascades an expired terminal Run and keeps a newer one", async () => {
    const t = createKubikConvexTest();
    const oldRun = await insertRun(t);
    const oldChildren = await insertRunChildren(t, oldRun);
    const newRun = await insertRun(t, { createdAt: RECENT });
    const newChildren = await insertRunChildren(t, newRun);

    const result = await prune(t);
    await drain(t);

    expect(result).toMatchObject({
      disabled: false,
      cutoffMs: NOW - 30 * DAY,
    });
    expect(await exists(t, "runs", oldRun)).toBe(false);
    expect(await exists(t, "attempts", oldChildren.attemptId)).toBe(false);
    expect(await exists(t, "runLogs", oldChildren.logId)).toBe(false);
    expect(await exists(t, "sandboxLeases", oldChildren.leaseId)).toBe(false);
    expect(await exists(t, "runExplanations", oldChildren.explanationId)).toBe(
      false,
    );
    expect(await exists(t, "runs", newRun)).toBe(true);
    expect(await exists(t, "attempts", newChildren.attemptId)).toBe(true);
    expect(await exists(t, "runLogs", newChildren.logId)).toBe(true);
    expect(await exists(t, "sandboxLeases", newChildren.leaseId)).toBe(true);
    expect(await exists(t, "runExplanations", newChildren.explanationId)).toBe(
      true,
    );
  });

  it("never deletes non-terminal Runs, however old", async () => {
    const t = createKubikConvexTest();
    const ids = [
      await insertRun(t, { status: "queued" }),
      await insertRun(t, { status: "booting" }),
      await insertRun(t, { status: "running" }),
    ];

    await prune(t);
    await drain(t);

    for (const id of ids) expect(await exists(t, "runs", id)).toBe(true);
  });

  it("keeps an old terminal Run that completed inside the window", async () => {
    const t = createKubikConvexTest();
    const run = await insertRun(t, { completedAt: RECENT });

    await prune(t);
    await drain(t);

    expect(await exists(t, "runs", run)).toBe(true);
  });

  it("keeps an old terminal Run that still has an active Sandbox Lease", async () => {
    const t = createKubikConvexTest();
    const run = await insertRun(t);
    const children = await insertRunChildren(t, run, "active");

    await prune(t);
    await drain(t);

    expect(await exists(t, "runs", run)).toBe(true);
    expect(await exists(t, "sandboxLeases", children.leaseId)).toBe(true);
  });
});

describe("retention: Sessions", () => {
  it("cascades an expired terminal Session and keeps a newer one", async () => {
    const t = createKubikConvexTest();
    const oldSession = await insertSession(t);
    const oldChildren = await insertSessionChildren(t, oldSession);
    const newSession = await insertSession(t, { createdAt: RECENT });
    const newChildren = await insertSessionChildren(t, newSession);

    await prune(t);
    await drain(t);

    expect(await exists(t, "sessions", oldSession)).toBe(false);
    expect(await exists(t, "sessionCommands", oldChildren.commandId)).toBe(
      false,
    );
    expect(await exists(t, "sessionLogs", oldChildren.sessionLogId)).toBe(
      false,
    );
    expect(await exists(t, "sessionLogs", oldChildren.commandLogId)).toBe(
      false,
    );
    expect(await exists(t, "sandboxLeases", oldChildren.leaseId)).toBe(false);
    expect(await exists(t, "sessions", newSession)).toBe(true);
    expect(await exists(t, "sessionCommands", newChildren.commandId)).toBe(
      true,
    );
    expect(await exists(t, "sessionLogs", newChildren.sessionLogId)).toBe(true);
    expect(await exists(t, "sessionLogs", newChildren.commandLogId)).toBe(true);
    expect(await exists(t, "sandboxLeases", newChildren.leaseId)).toBe(true);
  });

  it("never deletes queued, booting, ready or closing Sessions", async () => {
    const t = createKubikConvexTest();
    const ids = [
      await insertSession(t, { status: "queued" }),
      await insertSession(t, { status: "booting" }),
      await insertSession(t, { status: "ready" }),
      await insertSession(t, { status: "closing" }),
    ];

    await prune(t);
    await drain(t);

    for (const id of ids) expect(await exists(t, "sessions", id)).toBe(true);
  });

  it("keeps an old terminal Session that closed inside the window", async () => {
    const t = createKubikConvexTest();
    const session = await insertSession(t, { closedAt: RECENT });

    await prune(t);
    await drain(t);

    expect(await exists(t, "sessions", session)).toBe(true);
  });

  it("keeps an old terminal Session that still has an active Sandbox Lease", async () => {
    const t = createKubikConvexTest();
    const session = await insertSession(t);
    const children = await insertSessionChildren(t, session, "active");

    await prune(t);
    await drain(t);

    expect(await exists(t, "sessions", session)).toBe(true);
    expect(await exists(t, "sandboxLeases", children.leaseId)).toBe(true);
  });
});

describe("retention: Races and idempotency records", () => {
  it("prunes an expired Race whose Runs are expired or already gone", async () => {
    const t = createKubikConvexTest();
    const runA = await insertRun(t);
    const runB = await insertRun(t, { status: "failed" });
    const race = await insertRace(t, [runA, runB]);
    const goneRun = await insertRun(t);
    const goneRace = await insertRace(t, [goneRun]);
    await t.run(async (ctx) => {
      await ctx.db.delete("runs", goneRun);
    });

    const result = await prune(t);
    await drain(t);

    expect(result.deletedRaces).toBe(2);
    expect(await exists(t, "races", race)).toBe(false);
    expect(await exists(t, "races", goneRace)).toBe(false);
  });

  it("keeps an expired Race while one of its Runs is still running", async () => {
    const t = createKubikConvexTest();
    const done = await insertRun(t);
    const running = await insertRun(t, { status: "running" });
    const race = await insertRace(t, [done, running]);

    const result = await prune(t);

    expect(result.deletedRaces).toBe(0);
    expect(await exists(t, "races", race)).toBe(true);
    expect(await exists(t, "runs", running)).toBe(true);
  });

  it("keeps a Race whose Run finished inside the window", async () => {
    const t = createKubikConvexTest();
    const run = await insertRun(t, { completedAt: RECENT });
    const race = await insertRace(t, [run]);

    expect((await prune(t)).deletedRaces).toBe(0);
    expect(await exists(t, "races", race)).toBe(true);
  });

  it("prunes expired idempotency records and keeps recent ones", async () => {
    const t = createKubikConvexTest();
    const key = await insertApiKey(t);
    const oldRecord = await insertIdempotency(t, key, "old", OLD);
    const newRecord = await insertIdempotency(t, key, "new", RECENT);

    const result = await prune(t, { stage: "idempotencyRecords" });

    expect(result.deletedIdempotencyRecords).toBe(1);
    expect(await exists(t, "idempotencyRecords", oldRecord)).toBe(false);
    expect(await exists(t, "idempotencyRecords", newRecord)).toBe(true);
  });
});

describe("retention: apiKeys restrict", () => {
  it.each(["run", "race", "session", "idempotency"] as const)(
    "rejects deleting an API key referenced by a %s",
    async (kind) => {
      const t = createKubikConvexTest();
      const key = await insertApiKey(t);
      if (kind === "run") await insertRun(t, { apiKeyId: key });
      if (kind === "race") await insertRace(t, [], OLD, key);
      if (kind === "session") await insertSession(t, { apiKeyId: key });
      if (kind === "idempotency") await insertIdempotency(t, key, "k", OLD);

      await expect(
        t.run(async (ctx) => {
          await cascade.delete(ctx as unknown as MutationCtx, "apiKeys", key);
        }),
      ).rejects.toSatisfy(isRestrictedError);
      expect(await exists(t, "apiKeys", key)).toBe(true);
    },
  );
});

describe("retention: RETENTION_DAYS", () => {
  it("disables pruning when set to 0", async () => {
    mutableEnv.RETENTION_DAYS = "0";
    const t = createKubikConvexTest();
    const run = await insertRun(t);
    const session = await insertSession(t);

    const result = await prune(t);

    expect(result).toEqual({
      disabled: true,
      cutoffMs: null,
      deletedRuns: 0,
      deletedRaces: 0,
      deletedSessions: 0,
      deletedIdempotencyRecords: 0,
      retriedJobs: 0,
      scheduledMore: false,
    });
    expect(await exists(t, "runs", run)).toBe(true);
    expect(await exists(t, "sessions", session)).toBe(true);
  });

  it("prunes 8-day-old records and keeps 5-day-old ones with RETENTION_DAYS=7", async () => {
    mutableEnv.RETENTION_DAYS = "7";
    const t = createKubikConvexTest();
    const oldRun = await insertRun(t, { createdAt: NOW - 8 * DAY });
    const newRun = await insertRun(t, { createdAt: NOW - 5 * DAY });

    const result = await prune(t);
    await drain(t);

    expect(result.cutoffMs).toBe(NOW - 7 * DAY);
    expect(await exists(t, "runs", oldRun)).toBe(false);
    expect(await exists(t, "runs", newRun)).toBe(true);
  });

  it.each(["abc", "-5"])("falls back to 30 days for %j", async (raw) => {
    mutableEnv.RETENTION_DAYS = raw;
    const t = createKubikConvexTest();
    const twentyDays = await insertRun(t, { createdAt: NOW - 20 * DAY });
    const fortyDays = await insertRun(t, { createdAt: NOW - 40 * DAY });

    const result = await prune(t);
    await drain(t);

    expect(result.cutoffMs).toBe(NOW - 30 * DAY);
    expect(await exists(t, "runs", twentyDays)).toBe(true);
    expect(await exists(t, "runs", fortyDays)).toBe(false);
  });
});

describe("retention: batching", () => {
  it("drains more expired records than one batch through bounded follow-ups", async () => {
    const t = createKubikConvexTest();
    const key = await insertApiKey(t);
    for (let i = 0; i < 7; i += 1) {
      await insertRun(t, { createdAt: OLD + i });
      await insertSession(t, { createdAt: OLD + i });
      await insertIdempotency(t, key, `k${i}`, OLD + i);
    }

    const first = await prune(t, { batchSize: 3 });
    expect(first.scheduledMore).toBe(true);

    await drain(t);

    expect(await count(t, "runs")).toBe(0);
    expect(await count(t, "sessions")).toBe(0);
    expect(await count(t, "idempotencyRecords")).toBe(0);
  });

  it("does not loop forever or starve later rows behind old non-terminal rows", async () => {
    const t = createKubikConvexTest();
    for (let i = 0; i < 6; i += 1) {
      await insertRun(t, { status: "running", createdAt: OLD + i });
    }
    const expired = await insertRun(t, { createdAt: OLD + 100 });

    const first = await prune(t, { batchSize: 2 });
    expect(first.scheduledMore).toBe(true);
    expect(first.deletedRuns).toBe(0);

    await drain(t);

    expect(await exists(t, "runs", expired)).toBe(false);
    expect(await count(t, "runs")).toBe(6);
  });

  it("stops scheduling follow-ups once the batch cap is spent", async () => {
    const t = createKubikConvexTest();
    for (let i = 0; i < 4; i += 1) {
      await insertRun(t, { createdAt: OLD + i });
    }

    const result = await t.mutation(
      internal.retention.internalPruneExpiredHistory,
      { nowMs: NOW, batchSize: 1, remainingBatches: 0, stage: "runs" },
    );

    expect(result.scheduledMore).toBe(false);
    expect(result.deletedRuns).toBe(1);
  });
});

describe("retention: ledgers and config are preserved", () => {
  it("leaves providers, apiKeys, ledgers and sharded counters untouched", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const key = await insertApiKey(t);
    await t.run(async (ctx) => {
      await ctx.db.insert("budgetLedger", {
        dayKey: "2026-04-01",
        spentUsd: 1,
        capUsd: 2,
        realRunsCount: 1,
        tripped: false,
        updatedAt: OLD,
      });
      await ctx.db.insert("sessionBudgetLedger", {
        dayKey: "2026-04-01",
        spentUsd: 1,
        capUsd: 5,
        realSessionsCount: 1,
        tripped: false,
        updatedAt: OLD,
      });
      await ctx.db.insert("explanationBudgetLedger", {
        dayKey: "2026-04-01",
        spentUsd: 1,
        capUsd: 2,
        explanationsCount: 1,
        tripped: false,
        updatedAt: OLD,
      });
      await shardedCounter.add(ctx, leaseGlobalKey("released"), 3);
      await shardedCounter.add(ctx, leaseGlobalKey("killed"), 2);
      await shardedCounter.add(ctx, leaseGlobalKey("reaped"), 1);
    });
    const run = await insertRun(t, { apiKeyId: undefined });
    await insertRunChildren(t, run);
    const before = {
      providers: await count(t, "providers"),
      apiKeys: await count(t, "apiKeys"),
      budget: await count(t, "budgetLedger"),
      sessionBudget: await count(t, "sessionBudgetLedger"),
      explanationBudget: await count(t, "explanationBudgetLedger"),
    };

    await prune(t);
    await drain(t);

    expect(await exists(t, "runs", run)).toBe(false);
    expect({
      providers: await count(t, "providers"),
      apiKeys: await count(t, "apiKeys"),
      budget: await count(t, "budgetLedger"),
      sessionBudget: await count(t, "sessionBudgetLedger"),
      explanationBudget: await count(t, "explanationBudgetLedger"),
    }).toEqual(before);
    expect(await exists(t, "apiKeys", key)).toBe(true);
    await t.run(async (ctx) => {
      expect(await shardedCounter.count(ctx, leaseGlobalKey("released"))).toBe(
        3,
      );
      expect(await shardedCounter.count(ctx, leaseGlobalKey("killed"))).toBe(2);
      expect(await shardedCounter.count(ctx, leaseGlobalKey("reaped"))).toBe(1);
    });
  });
});

describe("retention: staged execution", () => {
  async function insertLinkedRace(
    t: TestConvex,
    lanes: { status?: RunStatus; completedAt?: number | null }[],
  ) {
    const runIds: Id<"runs">[] = [];
    for (const lane of lanes) runIds.push(await insertRun(t, lane));
    const race = await insertRace(t, runIds);
    await t.run(async (ctx) => {
      for (const id of runIds) await ctx.db.patch("runs", id, { raceId: race });
    });
    return { race, runIds };
  }

  it("keeps the Race and its expired sibling Run while another lane is running", async () => {
    const t = createKubikConvexTest();
    const { race, runIds } = await insertLinkedRace(t, [
      {},
      { status: "running" },
    ]);

    await prune(t);
    await drain(t);

    expect(await exists(t, "races", race)).toBe(true);
    for (const id of runIds) expect(await exists(t, "runs", id)).toBe(true);
  });

  it("keeps the Race and its Runs while a lane completed inside the window", async () => {
    const t = createKubikConvexTest();
    const { race, runIds } = await insertLinkedRace(t, [
      {},
      { completedAt: RECENT },
    ]);

    await prune(t);
    await drain(t);

    expect(await exists(t, "races", race)).toBe(true);
    for (const id of runIds) expect(await exists(t, "runs", id)).toBe(true);
  });

  it("keeps the Race and Run when an expired lane still has an active Sandbox Lease", async () => {
    const t = createKubikConvexTest();
    const { race, runIds } = await insertLinkedRace(t, [{}]);
    const children = await insertRunChildren(t, runIds[0], "active");

    await prune(t);
    await drain(t);

    expect(await exists(t, "races", race)).toBe(true);
    expect(await exists(t, "runs", runIds[0])).toBe(true);
    expect(await exists(t, "sandboxLeases", children.leaseId)).toBe(true);
  });

  it("deletes a Race and all its expired lanes together", async () => {
    const t = createKubikConvexTest();
    const { race, runIds } = await insertLinkedRace(t, [
      {},
      { status: "failed" },
    ]);

    await prune(t);
    await drain(t);

    expect(await exists(t, "races", race)).toBe(false);
    for (const id of runIds) expect(await exists(t, "runs", id)).toBe(false);
  });

  it("deletes at most 3 cascade roots per transaction despite a larger batchSize", async () => {
    const t = createKubikConvexTest();
    const ids: Id<"runs">[] = [];
    for (let i = 0; i < 5; i += 1) {
      ids.push(await insertRun(t, { createdAt: OLD + i }));
    }

    const first = await prune(t, { batchSize: 50, stage: "runs" });

    expect(first.deletedRuns).toBe(3);
    expect(first.scheduledMore).toBe(true);
    await drain(t);
    for (const id of ids) expect(await exists(t, "runs", id)).toBe(false);
  });

  it("deletes at most 3 Sessions per transaction despite a larger batchSize", async () => {
    const t = createKubikConvexTest();
    for (let i = 0; i < 5; i += 1) {
      await insertSession(t, { createdAt: OLD + i });
    }

    const first = await prune(t, { batchSize: 50, stage: "sessions" });

    expect(first.deletedSessions).toBe(3);
    expect(first.scheduledMore).toBe(true);
    await drain(t);
    expect(await count(t, "sessions")).toBe(0);
  });

  it("walks stages in order and stops after idempotency records", async () => {
    const t = createKubikConvexTest();
    const last = await prune(t, { stage: "idempotencyRecords" });
    expect(last.scheduledMore).toBe(false);
    const first = await prune(t);
    expect(first.scheduledMore).toBe(true);
  });
});

describe("retention: failed cascade job retry", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function fakeJob(jobId: string, state: "failed" | "blocked") {
    return { jobId, state } as Awaited<ReturnType<typeof cascade.list>>[number];
  }

  it("retries failed jobs on the initial batch and leaves blocked jobs alone", async () => {
    const t = createKubikConvexTest();
    const list = vi
      .spyOn(cascade, "list")
      .mockImplementation(async (_ctx, opts) =>
        opts?.state === "failed"
          ? [fakeJob("failed-1", "failed"), fakeJob("failed-2", "failed")]
          : [fakeJob("blocked-1", "blocked")],
      );
    const retry = vi.spyOn(cascade, "retry").mockResolvedValue(undefined);

    const result = await prune(t);

    expect(result.retriedJobs).toBe(2);
    expect(list).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ state: "failed", limit: 10 }),
    );
    expect(retry.mock.calls.map((call) => call[1])).toEqual([
      "failed-1",
      "failed-2",
    ]);
  });

  it("does not retry jobs on follow-up batches", async () => {
    const t = createKubikConvexTest();
    const list = vi.spyOn(cascade, "list").mockResolvedValue([]);
    const retry = vi.spyOn(cascade, "retry").mockResolvedValue(undefined);

    const result = await prune(t, { stage: "runs" });

    expect(result.retriedJobs).toBe(0);
    expect(list).not.toHaveBeenCalled();
    expect(retry).not.toHaveBeenCalled();
  });
});
