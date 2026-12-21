import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "./_generated/api";
import {
  GLOBAL_REAL_RUNS_PER_MINUTE,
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

    const visitorsToFillGlobal =
      GLOBAL_REAL_RUNS_PER_MINUTE / VISITOR_REAL_RUNS_PER_MINUTE;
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
    await expect(submitRealRun(t, visitorA)).rejects.toMatchObject({
      data: expect.objectContaining({
        code: "rate_limited",
        message: expect.stringContaining("daily"),
      }),
    });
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
