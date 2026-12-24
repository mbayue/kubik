import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { internal } from "./_generated/api";
import type { Capability, ProviderId } from "./providers/adapter";
import {
  PROVIDER_CATALOG,
  resetProviderRegistryForTests,
  setProviderRegistryForTests,
} from "./providers/registry";
import {
  createKubikConvexTest,
  createMockProviderRegistry,
} from "./test.setup";

type KubikConvexTest = ReturnType<typeof createKubikConvexTest>;

async function readProviderRow(t: KubikConvexTest, providerId: ProviderId) {
  return await t.run(async (ctx) =>
    ctx.db
      .query("providers")
      .withIndex("by_providerId", (q) => q.eq("providerId", providerId))
      .first(),
  );
}

async function patchProviderRow(
  t: KubikConvexTest,
  providerId: ProviderId,
  patch: {
    name?: string;
    hourlyUsd?: number;
    vcpuHourUsd?: number;
    gbHourUsd?: number;
    billingModel?: "allocated" | "active-cpu";
    defaultVcpu?: number;
    defaultMemoryGb?: number;
    capabilities?: Capability[];
    medianBootMs?: number;
  },
) {
  await t.run(async (ctx) => {
    const row = await ctx.db
      .query("providers")
      .withIndex("by_providerId", (q) => q.eq("providerId", providerId))
      .first();
    if (!row) throw new Error(`Missing provider row ${providerId}`);
    await ctx.db.patch("providers", row._id, patch);
  });
}

describe("Provider catalog in Convex", () => {
  beforeEach(() => {
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["daytona", "blaxel", "instabox", "boxd", "luxor"],
      }),
    );
  });

  afterEach(() => {
    resetProviderRegistryForTests();
  });

  it("refreshes catalog-owned fields on a stale Provider row when seeding", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    await patchProviderRow(t, "daytona", {
      name: "Old Daytona",
      hourlyUsd: 9.99,
      vcpuHourUsd: 1,
      gbHourUsd: 1,
      billingModel: "active-cpu",
      defaultVcpu: 16,
      defaultMemoryGb: 64,
      capabilities: ["ports", "custom-image"],
      medianBootMs: 1234,
    });

    await t.mutation(internal.providers.seedProviders, {});

    const daytona = PROVIDER_CATALOG.find((p) => p.id === "daytona")!;
    const row = await readProviderRow(t, "daytona");
    expect(row).toMatchObject({
      name: "Daytona",
      status: "healthy",
      hourlyUsd: 0.0666,
      vcpuHourUsd: 0.0504,
      gbHourUsd: 0.0162,
      billingModel: "allocated",
      defaultVcpu: 1,
      defaultMemoryGb: 1,
      capabilities: [...daytona.capabilities],
      // Rolling telemetry is not catalog-owned and stays as measured.
      medianBootMs: 1234,
    });
    expect(row?.capabilities).not.toContain("custom-image");
  });

  it("prices route candidates from the catalog, not from stale Provider rows", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    await patchProviderRow(t, "boxd", { hourlyUsd: 0.0001 });
    await patchProviderRow(t, "instabox", { hourlyUsd: 9.99 });

    const preview = await t.query(internal.routing.internalGetRoutePreview, {
      policyOverride: "cheapest",
      expectedSeconds: 3600,
    });

    expect(
      Object.fromEntries(
        preview.candidates.map((c) => [c.providerId, c.estimatedCostUsd]),
      ),
    ).toEqual({
      daytona: 0.0666,
      blaxel: 0.083,
      instabox: 0.034,
      boxd: 0.206,
      luxor: 0.0666,
    });
    expect(preview.providerId).toBe("instabox");
  });
});
