import type { ConvexError } from "convex/values";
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
import {
  GLOBAL_REAL_RUNS_PER_MINUTE,
  rateLimiter,
  uiRunRateKey,
  VISITOR_REAL_RUNS_PER_DAY,
  VISITOR_REAL_RUNS_PER_MINUTE,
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

type KubikTest = ReturnType<typeof createKubikConvexTest>;

const RATE_LIMITED = {
  data: expect.objectContaining({ code: "rate_limited" }),
};

function visitorSecret(name: string): string {
  return `visitor-${name}-owner-secret-0001`;
}

function submitRealRun(t: KubikTest, ownerSecret?: string) {
  return t.mutation(api.runs.submitRun, {
    command: "echo hi",
    providerId: "daytona",
    runtime: "bash",
    ...(ownerSecret ? { ownerSecret } : {}),
  });
}

async function submitRealRuns(
  t: KubikTest,
  count: number,
  ownerSecret?: string,
): Promise<void> {
  for (let i = 0; i < count; i++) {
    await submitRealRun(t, ownerSecret);
  }
}

describe("Per-visitor Run and Race rate limits", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T09:00:00.000Z"));
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["daytona", "blaxel", "instabox"],
      }),
    );
  });

  afterEach(() => {
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  it("gives each visitor their own 5/min Run bucket", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const visitorA = visitorSecret("a");
    const visitorB = visitorSecret("b");
    await submitRealRuns(t, VISITOR_REAL_RUNS_PER_MINUTE, visitorA);

    await expect(submitRealRun(t, visitorA)).rejects.toMatchObject(
      RATE_LIMITED,
    );
    await expect(submitRealRun(t, visitorB)).resolves.toBeDefined();
  });

  it("counts each real Race lane against the visitor's Run bucket", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const visitorA = visitorSecret("race-a");
    const race = (ownerSecret: string) =>
      t.mutation(api.races.submitRace, {
        command: "echo hi",
        runtime: "bash",
        providerIds: ["daytona", "blaxel"],
        ownerSecret,
      });

    await submitRealRuns(t, VISITOR_REAL_RUNS_PER_MINUTE - 2, visitorA);
    await expect(race(visitorA)).resolves.toBeDefined();

    await expect(submitRealRun(t, visitorA)).rejects.toMatchObject(
      RATE_LIMITED,
    );
    await expect(race(visitorSecret("race-b"))).resolves.toBeDefined();
  });

  it("still trips the global 60/min Run cap across many visitors", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    // The global bucket is sharded; pinned to two shards it holds half the cap.
    const restoreShards = pinRateLimiterShards();
    try {
      const visitorsToFillGlobal =
        GLOBAL_REAL_RUNS_PER_MINUTE / 2 / VISITOR_REAL_RUNS_PER_MINUTE;
      for (let v = 0; v < visitorsToFillGlobal; v++) {
        await submitRealRuns(
          t,
          VISITOR_REAL_RUNS_PER_MINUTE,
          visitorSecret(`global-${v}`),
        );
      }

      await expect(
        submitRealRun(t, visitorSecret("fresh-after-global")),
      ).rejects.toMatchObject(RATE_LIMITED);
    } finally {
      restoreShards();
    }
  });

  it("leaves the visitor's Run tokens unspent when only the global cap blocks a failover", async () => {
    onTestFinished(pinRateLimiterShards());
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const visitorA = visitorSecret("failover-a");
    const runId = await submitRealRun(t, visitorA);
    const run = await t.query(internal.runs.internalGetRun, { runId });
    const visitorKey = uiRunRateKey(run!.ownerId);

    // Other visitors spend the rest of the global per-minute cap.
    // Pinned to two shards, the sharded global bucket holds half its cap.
    const runsLeft = GLOBAL_REAL_RUNS_PER_MINUTE / 2 - 1;
    for (let v = 0; v * VISITOR_REAL_RUNS_PER_MINUTE < runsLeft; v++) {
      await submitRealRuns(
        t,
        Math.min(
          VISITOR_REAL_RUNS_PER_MINUTE,
          runsLeft - v * VISITOR_REAL_RUNS_PER_MINUTE,
        ),
        visitorSecret(`failover-fill-${v}`),
      );
    }

    const visitorTokens = () =>
      t.run(
        async (ctx) =>
          (
            await rateLimiter.getValue(ctx, "visitorRealRunsPerMinute", {
              key: visitorKey,
            })
          ).value,
      );
    const tokensBefore = await visitorTokens();

    const attemptId = await t.mutation(internal.runs.internalBeginAttempt, {
      runId,
      providerId: "blaxel",
      attemptNumber: 2,
    });

    expect(attemptId).toBeNull();
    const failed = await t.query(internal.runs.internalGetRun, { runId });
    expect(failed?.status).toBe("failed");
    expect(await visitorTokens()).toBeCloseTo(tokensBefore, 1);
  });

  it("limits each visitor to 30 Runs per UTC day", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const visitorA = visitorSecret("daily-a");
    const start = Date.now();
    const minutesToFillDay =
      VISITOR_REAL_RUNS_PER_DAY / VISITOR_REAL_RUNS_PER_MINUTE;
    for (let minute = 0; minute < minutesToFillDay; minute++) {
      vi.setSystemTime(start + minute * 61_000);
      await submitRealRuns(t, VISITOR_REAL_RUNS_PER_MINUTE, visitorA);
    }

    // A fresh minute refills the per-minute bucket, so only the daily cap is left.
    vi.setSystemTime(start + minutesToFillDay * 61_000);
    const error = await submitRealRun(t, visitorA).catch((e: unknown) => e);
    expect(error).toMatchObject(RATE_LIMITED);
    // A per-minute refusal retries within a minute; the daily one does not.
    expect(
      (error as ConvexError<{ retryAfterMs: number }>).data.retryAfterMs,
    ).toBeGreaterThan(60_000);
    await expect(
      submitRealRun(t, visitorSecret("daily-b")),
    ).resolves.toBeDefined();
  });

  it("puts Runs without a workspace owner in one shared bucket", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    // No ownerSecret, and a secret too short to resolve to an owner.
    await submitRealRuns(t, VISITOR_REAL_RUNS_PER_MINUTE - 1);
    await submitRealRun(t, "too-short");

    await expect(submitRealRun(t)).rejects.toMatchObject(RATE_LIMITED);
    await expect(submitRealRun(t, "short")).rejects.toMatchObject(RATE_LIMITED);
    await expect(
      submitRealRun(t, visitorSecret("with-owner")),
    ).resolves.toBeDefined();
  });
});
