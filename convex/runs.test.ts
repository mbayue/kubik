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

describe("Mission Control tracer bullet", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setProviderRegistryForTests(
      createMockProviderRegistry({ configured: ["blaxel", "instabox"] }),
    );
  });

  afterEach(() => {
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  it("seeds all five cloud providers cleanly and stays idempotent", async () => {
    const t = createKubikConvexTest();

    await t.mutation(internal.providers.seedProviders, {});
    await t.mutation(internal.providers.seedProviders, {});

    const providers = await t.query(api.providers.listProviders, {});
    expect(providers).toHaveLength(5);

    const byId = new Map(providers.map((p) => [p.providerId, p]));
    expect(byId.get("daytona")?.status).toBe("unconfigured");
    expect(byId.get("blaxel")?.status).toBe("healthy");
    expect(byId.get("instabox")?.status).toBe("healthy");
    expect(byId.get("boxd")?.status).toBe("unconfigured");
    expect(byId.get("luxor")?.status).toBe("unconfigured");
  });

  it("executes a command end-to-end on blaxel, streams ordered logs, and releases the sandbox lease", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const runId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      providerId: "blaxel",
      runtime: "bash",
    });

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const detail = await t.query(api.runs.getRunDetail, { runId });
    expect(detail).not.toBeNull();
    expect(detail!.run.status).toBe("succeeded");
    expect(detail!.run.exitCode).toBe(0);
    expect(detail!.run.failureClass).toBeNull();
    expect(detail!.run.costUsd).toBeGreaterThan(0);

    expect(detail!.attempts).toHaveLength(1);
    expect(detail!.attempts[0].status).toBe("succeeded");
    expect(detail!.attempts[0].sandboxRef).toContain("blaxel-");

    expect(detail!.logs.length).toBeGreaterThanOrEqual(4);
    const seqs = detail!.logs.map((l) => l.seq);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    expect(
      detail!.logs.some(
        (l) => l.stream === "stdout" && l.text.includes("Linux"),
      ),
    ).toBe(true);

    expect(detail!.leases).toHaveLength(1);
    expect(detail!.leases[0].status).toBe("released");

    const leaseSummary = await t.query(api.runs.getLeaseSummary, {});
    expect(leaseSummary).toEqual({
      active: 0,
      released: 1,
      killed: 0,
      reaped: 0,
    });
  });

  it("marks non-zero exit codes as command failures without losing stdout or stderr and still releases the lease", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const runId = await t.mutation(api.runs.submitRun, {
      command: "echo checking && exit 1",
      providerId: "instabox",
      runtime: "bash",
    });

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const detail = await t.query(api.runs.getRunDetail, { runId });
    expect(detail!.run.status).toBe("failed");
    expect(detail!.run.failureClass).toBe("command");
    expect(detail!.run.exitCode).toBe(1);
    expect(
      detail!.logs.some(
        (l) => l.stream === "stderr" && l.text.includes("status 1"),
      ),
    ).toBe(true);

    const leaseSummary = await t.query(api.runs.getLeaseSummary, {});
    expect(leaseSummary.active).toBe(0);
    expect(leaseSummary.released).toBe(1);
  });

  it("rejects blank commands at the submitRun seam", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    await expect(
      t.mutation(api.runs.submitRun, {
        command: "   ",
        providerId: "blaxel",
        runtime: "bash",
      }),
    ).rejects.toThrow("Command cannot be empty");
  });

  it("backfills missing providers onto existing partial default routingPolicies during seedProviders and normalizes workspace reads", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    // Simulate a legacy partial default policy persisted before adding new providers
    await t.run(async (ctx) => {
      const defaultPolicy = await ctx.db
        .query("routingPolicies")
        .withIndex("by_workspaceKey", (q) => q.eq("workspaceKey", "default"))
        .unique();
      if (!defaultPolicy) throw new Error("Missing default policy");
      await ctx.db.patch("routingPolicies", defaultPolicy._id, {
        strategy: "cheapest",
        chain: ["blaxel", "daytona"],
        quickFallbackMs: 1500,
      });
    });

    await t.mutation(internal.providers.seedProviders, {});

    const defaultRestored = await t.query(api.routing.getRoutingPolicy, {});
    expect(defaultRestored.strategy).toBe("cheapest");
    expect(defaultRestored.quickFallbackMs).toBe(1500);
    expect(defaultRestored.chain).toEqual([
      "blaxel",
      "daytona",
      "instabox",
      "boxd",
      "luxor",
    ]);

    const ownerSecret = "runs-test-owner-secret-1";
    const updated = await t.mutation(api.routing.updateRoutingPolicy, {
      strategy: "cheapest",
      chain: ["blaxel", "daytona"],
      quickFallbackMs: 1500,
      ownerSecret,
    });
    expect(updated.chain).toEqual(["blaxel", "daytona"]);

    const workspacePolicy = await t.query(api.routing.getRoutingPolicy, {
      ownerSecret,
    });
    expect(workspacePolicy.strategy).toBe("cheapest");
    expect(workspacePolicy.quickFallbackMs).toBe(1500);
    expect(workspacePolicy.chain).toEqual([
      "blaxel",
      "daytona",
      "instabox",
      "boxd",
      "luxor",
    ]);
  });
});
