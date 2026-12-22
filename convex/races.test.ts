import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "./_generated/api";
import {
  resetProviderRegistryForTests,
  setProviderRegistryForTests,
} from "./providers/registry";
import {
  createKubikConvexTest,
  createMockProviderRegistry,
} from "./test.setup";

describe("Ticket 04: Side-by-Side Race Playground", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["blaxel", "instabox"],
        mockOptions: {
          // Faster total latency (20ms), higher hourly cost ($0.083/hr)
          blaxel: { fixedExecMs: 20 },
          // Slower total latency (80ms), lower hourly cost ($0.034/hr)
          instabox: { fixedExecMs: 80 },
        },
      }),
    );
  });

  afterEach(() => {
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  it("validates 2 to 4 configured distinct providers and non-empty command", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    await expect(
      t.mutation(api.races.submitRace, {
        command: "uname -a",
        runtime: "bash",
        providerIds: ["blaxel"],
      }),
    ).rejects.toThrow("2 and 4 distinct providers");

    await expect(
      t.mutation(api.races.submitRace, {
        command: "uname -a",
        runtime: "bash",
        providerIds: ["blaxel", "blaxel"],
      }),
    ).rejects.toThrow("2 and 4 distinct providers");

    await expect(
      t.mutation(api.races.submitRace, {
        command: "uname -a",
        runtime: "bash",
        providerIds: ["blaxel", "daytona"],
      }),
    ).rejects.toThrow("not configured");

    await expect(
      t.mutation(api.races.submitRace, {
        command: "   ",
        runtime: "bash",
        providerIds: ["blaxel", "instabox"],
      }),
    ).rejects.toThrow("Command cannot be empty");

    await expect(
      t.mutation(api.races.submitRace, {
        command: "uname -a",
        runtime: "bash",
        providerIds: [],
      }),
    ).rejects.toThrow("2 and 4 distinct providers");
  });

  it("runs a 2-provider race in parallel, computes Fastest and Cheapest winners, and exposes child runs in Mission Control", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const raceId = await t.mutation(api.races.submitRace, {
      command: "uname -a && python3 --version && node -v",
      runtime: "bash",
      providerIds: ["blaxel", "instabox"],
      presetId: "runtime-probe",
    });

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const detail = await t.query(api.races.getRaceDetail, { raceId });
    expect(detail).not.toBeNull();
    expect(detail!.status).toBe("completed");
    expect(detail!.totalCount).toBe(2);
    expect(detail!.completedCount).toBe(2);
    expect(detail!.fastestProviderId).toBe("blaxel");
    expect(detail!.cheapestProviderId).toBe("instabox");
    expect(detail!.lanes).toHaveLength(2);

    for (const lane of detail!.lanes) {
      expect(lane.run.raceId).toBe(String(raceId));
      expect(lane.run.status).toBe("succeeded");
      expect(lane.logs.some((log) => log.stream === "stdout")).toBe(true);
      expect(lane.leases[0].status).toBe("released");
    }

    const recentRuns = await t.query(api.runs.listRuns, { limit: 10 });
    expect(
      recentRuns.filter((run) => run.raceId === String(raceId)),
    ).toHaveLength(2);

    const raceList = await t.query(api.races.listRaces, { limit: 5 });
    expect(raceList).toHaveLength(1);
    expect(raceList[0].fastestProviderId).toBe("blaxel");
    expect(raceList[0].cheapestProviderId).toBe("instabox");

    const leaseSummary = await t.query(api.runs.getLeaseSummary, {});
    expect(leaseSummary).toEqual({
      active: 0,
      released: 2,
      killed: 0,
      reaped: 0,
    });
  });

  it("stores the requested size and each lane's resources, and refuses unsupported website Races atomically", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const args = {
      command: "uname -a",
      runtime: "bash",
      providerIds: ["blaxel", "instabox"],
    } as const;
    const submit = (size: "small" | "large" | "xlarge") =>
      t.mutation(api.races.submitRace, {
        ...args,
        providerIds: [...args.providerIds],
        size,
      });

    await expect(submit("large")).rejects.toMatchObject({
      data: {
        code: "size_unsupported",
        details: {
          size: "large",
          providers: [
            { id: "blaxel", sizes: ["small", "medium"] },
            { id: "instabox", sizes: ["small", "medium", "large"] },
          ],
        },
      },
    });
    await expect(submit("xlarge")).rejects.toMatchObject({
      data: { code: "size_requires_byok" },
    });
    expect(await t.query(api.races.listRaces, {})).toEqual([]);
    expect(await t.query(api.runs.listRuns, {})).toEqual([]);

    const raceId = await submit("small");
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const detail = await t.query(api.races.getRaceDetail, { raceId });
    expect(detail?.race.size).toBe("small");
    expect(detail?.lanes).toHaveLength(2);
    for (const [i, resources] of [
      { vcpu: 1, memoryGb: 2 },
      { vcpu: 4, memoryGb: 8 },
    ].entries()) {
      expect(detail?.lanes[i].run).toMatchObject({
        size: "small",
        resources,
        status: "succeeded",
      });
      expect(detail?.lanes[i].attempts[0]).toMatchObject({
        size: "small",
        resources,
      });
    }
  });

  it("rejects an SDK Race retry that reuses an Idempotency-Key with a different size", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { apiKeyId } = await t.mutation(api.apiKeys.createApiKey, {
      name: "race-idempotency",
      ownerSecret: "race-idempotency-owner-secret",
    });
    const submit = (size?: "small" | "medium", idempotencyKey = "race-1") =>
      t.mutation(internal.races.internalSubmitSdkRace, {
        apiKeyId,
        ownerId: "race-idempotency-owner",
        idempotencyKey,
        command: "uname -a",
        runtime: "bash",
        providerIds: ["blaxel", "instabox"],
        size,
      });

    const created = await submit("small");
    expect(created.deduplicated).toBe(false);
    const retry = await submit("small");
    expect(retry).toMatchObject({ raceId: created.raceId, deduplicated: true });

    await expect(submit("medium")).rejects.toMatchObject({
      data: { code: "idempotency_conflict" },
    });
    await expect(submit(undefined)).rejects.toMatchObject({
      data: { code: "idempotency_conflict" },
    });

    // An unsized Race retried without a size still deduplicates
    const unsized = await submit(undefined, "race-unsized");
    expect(await submit(undefined, "race-unsized")).toMatchObject({
      raceId: unsized.raceId,
      deduplicated: true,
    });
    await expect(submit("small", "race-unsized")).rejects.toMatchObject({
      data: { code: "idempotency_conflict" },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  it("promotes winning race insights to workspace Routing Policy and updates reactive Route Preview", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const ownerSecret = "race-test-owner-secret-1";
    const raceId = await t.mutation(api.races.submitRace, {
      command: "python3 -c 'print(\"primes=2064\")'",
      runtime: "python",
      providerIds: ["instabox", "blaxel"],
      presetId: "prime-bench",
      ownerSecret,
    });

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    // Promote cheapest winner
    const cheapestPolicy = await t.mutation(api.races.promoteRacePolicy, {
      raceId,
      strategy: "cheapest",
      ownerSecret,
    });
    expect(cheapestPolicy.strategy).toBe("cheapest");
    expect(cheapestPolicy.chain[0]).toBe("instabox");

    const cheapestPreview = await t.query(api.routing.getRoutePreview, {
      ownerSecret,
    });
    expect(cheapestPreview.providerId).toBe("instabox");

    // Promote winning failover chain (ordered fastest-first)
    const chainPolicy = await t.mutation(api.races.promoteRacePolicy, {
      raceId,
      strategy: "failover_chain",
      ownerSecret,
    });
    expect(chainPolicy.strategy).toBe("failover_chain");
    expect(chainPolicy.chain.slice(0, 2)).toEqual(["blaxel", "instabox"]);

    const chainPreview = await t.query(api.routing.getRoutePreview, {
      ownerSecret,
    });
    expect(chainPreview.providerId).toBe("blaxel");
  });
});
