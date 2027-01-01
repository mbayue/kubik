import { ConvexError, type Value } from "convex/values";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "./_generated/api";
import {
  ProviderAdapterError,
  reclassifySizeRejection,
  type ExecOptions,
  type SandboxCreateSpec,
  type SandboxProviderAdapter,
} from "./providers/adapter";
import {
  PROVIDER_CATALOG,
  resetProviderRegistryForTests,
  setProviderRegistryForTests,
} from "./providers/registry";
import {
  createKubikConvexTest,
  createMockProviderAdapter,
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
    vi.unstubAllEnvs();
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  it("seeds Docker idempotently but only shows it after operator opt-in", async () => {
    resetProviderRegistryForTests();
    vi.stubEnv("KUBIK_DOCKER_ENABLED", undefined);
    vi.stubEnv("DOCKER_HOST", "tcp://localhost:2375");
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const hosted = await t.query(api.providers.listProviders, {});
    expect(hosted.map((p) => p.providerId)).toEqual([
      "archil",
      "blaxel",
      "boat",
      "boxd",
      "daytona",
      "instabox",
      "luxor",
      "modal",
      "smolmachines",
      "sprites",
      "vercel",
    ]);
    const docker = await t.query(internal.providers.internalGetProvider, {
      providerId: "docker",
    });
    expect(docker).toMatchObject({
      kind: "local",
      status: "unconfigured",
      hourlyUsd: 0,
    });
    const preview = await t.query(api.routing.getRoutePreview, {
      pinnedProvider: "docker",
      byokProviders: ["docker"],
    });
    expect(preview.providerId).toBeNull();
    const hostedPlan = await t.query(internal.routing.internalGetPlan, {
      kind: "session",
    });
    expect(hostedPlan.walk.map((p) => p.providerId)).not.toContain("docker");
    vi.stubEnv("KUBIK_DOCKER_ENABLED", "1");
    await t.mutation(internal.providers.seedProviders, {});
    const enabled = await t.query(api.providers.listProviders, {});
    expect(enabled).toHaveLength(12);
    expect(enabled.find((p) => p.providerId === "docker")).toMatchObject({
      _id: docker!._id,
      kind: "local",
      status: "healthy",
      hourlyUsd: 0,
    });
    expect((await t.query(api.routing.getRoutingPolicy, {})).chain.at(-1)).toBe(
      "docker",
    );
    vi.stubEnv("KUBIK_DOCKER_ENABLED", undefined);
    await t.mutation(internal.providers.seedProviders, {});
    expect(await t.query(api.providers.listProviders, {})).toEqual(hosted);
  });

  it("seeds all eleven cloud Providers cleanly and stays idempotent", async () => {
    const t = createKubikConvexTest();

    await t.mutation(internal.providers.seedProviders, {});
    await t.mutation(internal.providers.seedProviders, {});

    const providers = await t.query(api.providers.listProviders, {});
    expect(providers).toHaveLength(11);

    const byId = new Map(providers.map((p) => [p.providerId, p]));
    expect(byId.get("archil")).toMatchObject({
      kind: "real",
      status: "unconfigured",
    });
    expect(byId.get("boat")).toMatchObject({
      kind: "real",
      status: "unconfigured",
    });
    expect(byId.get("daytona")?.status).toBe("unconfigured");
    expect(byId.get("blaxel")?.status).toBe("healthy");
    expect(byId.get("instabox")?.status).toBe("healthy");
    expect(byId.get("boxd")?.status).toBe("unconfigured");
    expect(byId.get("luxor")?.status).toBe("unconfigured");
    expect(byId.get("modal")).toMatchObject({
      kind: "real",
      status: "unconfigured",
    });
    expect(byId.get("sprites")).toMatchObject({
      kind: "real",
      status: "unconfigured",
    });
    expect(byId.get("vercel")).toMatchObject({
      kind: "real",
      status: "unconfigured",
    });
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
      "modal",
      "vercel",
      "sprites",
      "archil",
      "boat",
      "smolmachines",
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
      "modal",
      "vercel",
      "sprites",
      "archil",
      "boat",
      "smolmachines",
    ]);
  });

  it("stores requested size, passes SizeTableEntry to the adapter, records given resources, and keeps no-size runs unchanged", async () => {
    const capturedSpecs: SandboxCreateSpec[] = [];
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["daytona", "blaxel", "instabox"],
        mockOptions: {
          daytona: {
            fixedExecMs: 10_000,
            onCreateSpec: (spec) => capturedSpecs.push(spec),
          },
          blaxel: {
            onCreateSpec: (spec) => capturedSpecs.push(spec),
          },
        },
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    // Sized run passes the catalog's SizeTableEntry and charges at the size's hourly rate
    const sizedRunId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      providerId: "daytona",
      runtime: "bash",
      size: "large",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const daytonaCatalog = PROVIDER_CATALOG.find((p) => p.id === "daytona")!;
    expect(capturedSpecs[0].size).toEqual(daytonaCatalog.sizeTable.sizes.large);

    const sizedDetail = await t.query(api.runs.getRunDetail, {
      runId: sizedRunId,
    });
    expect(sizedDetail?.run.size).toBe("large");
    expect(sizedDetail?.run.resources).toEqual({ vcpu: 4, memoryGb: 8 });
    expect(sizedDetail?.attempts[0].resources).toEqual({
      vcpu: 4,
      memoryGb: 8,
    });
    // 10s at Daytona large ($0.3312/hr) > 10s at Daytona default ($0.0666/hr = 0.000185)
    expect(sizedDetail!.run.costUsd).toBeGreaterThan(0.0009);

    const listed = await t.query(api.runs.listRuns, { limit: 5 });
    const listedSized = listed.find((r) => r._id === sizedRunId);
    expect(listedSized?.size).toBe("large");
    expect(listedSized?.resources).toEqual({ vcpu: 4, memoryGb: 8 });

    // Unsized run omits spec.size and run.size, while recording default resources
    const defaultRunId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      providerId: "blaxel",
      runtime: "bash",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(capturedSpecs[1].size).toBeUndefined();
    const defaultDetail = await t.query(api.runs.getRunDetail, {
      runId: defaultRunId,
    });
    expect(defaultDetail?.run.size).toBeUndefined();
    expect(defaultDetail?.run.resources).toEqual({ vcpu: 1, memoryGb: 2 });
    expect(defaultDetail?.attempts[0].resources).toEqual({
      vcpu: 1,
      memoryGb: 2,
    });
  });

  it("fails with size_unsupported and configured-provider details for unpinned and pinned runs", async () => {
    setProviderRegistryForTests(
      createMockProviderRegistry({ configured: ["blaxel"] }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    let unpinnedErr: unknown;
    try {
      await t.mutation(api.runs.submitRun, {
        command: "uname -a",
        runtime: "bash",
        size: "large",
      });
    } catch (err) {
      unpinnedErr = err;
    }
    expect(unpinnedErr).toBeInstanceOf(ConvexError);
    expect((unpinnedErr as ConvexError<Value>).data).toEqual(
      expect.objectContaining({
        code: "size_unsupported",
        details: {
          size: "large",
          providers: [{ id: "blaxel", sizes: ["small", "medium"] }],
        },
      }),
    );

    // Pinned provider that doesn't fit fails with size_unsupported listing every configured provider
    setProviderRegistryForTests(
      createMockProviderRegistry({ configured: ["blaxel", "instabox"] }),
    );
    await t.mutation(internal.providers.seedProviders, {});

    let pinnedErr: unknown;
    try {
      await t.mutation(api.runs.submitRun, {
        command: "uname -a",
        providerId: "blaxel",
        runtime: "bash",
        size: "large",
      });
    } catch (err) {
      pinnedErr = err;
    }
    expect(pinnedErr).toBeInstanceOf(ConvexError);
    expect((pinnedErr as ConvexError<Value>).data).toEqual(
      expect.objectContaining({
        code: "size_unsupported",
        details: {
          size: "large",
          providers: [
            { id: "blaxel", sizes: ["small", "medium"] },
            { id: "instabox", sizes: ["small", "medium", "large"] },
          ],
        },
      }),
    );
  });

  it("fails over after an infra size rejection only to the next candidate that fits the requested size", async () => {
    const daytonaDesc = PROVIDER_CATALOG.find((p) => p.id === "daytona")!;
    const blaxelMock = createMockProviderAdapter("blaxel", {
      configured: true,
    });
    const boxdSpecs: SandboxCreateSpec[] = [];
    const boxdMock = createMockProviderAdapter("boxd", {
      configured: true,
      onCreateSpec: (spec) => boxdSpecs.push(spec),
    });

    setProviderRegistryForTests(
      createMockProviderRegistry({
        adapters: {
          daytona: {
            descriptor: daytonaDesc,
            configured: () => true,
            async create(spec) {
              throw reclassifySizeRejection(
                "daytona",
                new ProviderAdapterError(
                  "daytona",
                  "setup",
                  "quota exceeded for requested size",
                  429,
                ),
                spec.size,
              );
            },
            async killByRef() {},
          },
          blaxel: blaxelMock.adapter,
          boxd: boxdMock.adapter,
        },
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "size-failover-owner-secret-1";

    await t.mutation(api.routing.updateRoutingPolicy, {
      strategy: "failover_chain",
      chain: ["daytona", "blaxel", "boxd"],
      quickFallbackMs: 2000,
      ownerSecret,
    });

    const runId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      runtime: "bash",
      size: "large",
      ownerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    // Blaxel cannot fit large so it was never attempted; failover moved straight to Boxd.
    expect(blaxelMock.createCalls).toBe(0);
    expect(boxdSpecs).toHaveLength(1);
    expect(boxdSpecs[0].size).toEqual(
      PROVIDER_CATALOG.find((p) => p.id === "boxd")!.sizeTable.sizes.large,
    );

    const detail = await t.query(api.runs.getRunDetail, {
      runId,
      ownerSecret,
    });
    expect(detail?.run.status).toBe("succeeded");
    expect(detail?.run.size).toBe("large");
    expect(detail?.run.selectedProvider).toBe("boxd");
    expect(detail?.run.resources).toEqual({ vcpu: 4, memoryGb: 16 });
    expect(detail?.attempts).toHaveLength(2);
    expect(detail?.attempts[0]).toMatchObject({
      providerId: "daytona",
      status: "failed",
      failureClass: "infra",
      resources: { vcpu: 4, memoryGb: 8 },
    });
    expect(detail?.attempts[1]).toMatchObject({
      providerId: "boxd",
      status: "succeeded",
      resources: { vcpu: 4, memoryGb: 16 },
    });
  });

  it("fails over like Sessions when a candidate's adapter has no entry for the size", async () => {
    const daytonaDesc = PROVIDER_CATALOG.find((p) => p.id === "daytona")!;
    const { small, medium } = daytonaDesc.sizeTable.sizes;
    let daytonaCreates = 0;
    const boxdMock = createMockProviderAdapter("boxd", { configured: true });

    setProviderRegistryForTests(
      createMockProviderRegistry({
        adapters: {
          daytona: {
            descriptor: {
              ...daytonaDesc,
              sizeTable: { ...daytonaDesc.sizeTable, sizes: { small, medium } },
            },
            configured: () => true,
            async create() {
              daytonaCreates += 1;
              throw new Error("daytona create must not run without a size");
            },
            async killByRef() {},
          },
          boxd: boxdMock.adapter,
        },
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "size-missing-entry-owner-1";
    await t.mutation(api.routing.updateRoutingPolicy, {
      strategy: "failover_chain",
      chain: ["daytona", "boxd"],
      quickFallbackMs: 2000,
      ownerSecret,
    });

    const runId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      runtime: "bash",
      size: "large",
      ownerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const detail = await t.query(api.runs.getRunDetail, {
      runId,
      ownerSecret,
    });
    expect(daytonaCreates).toBe(0);
    expect(boxdMock.createCalls).toBe(1);
    expect(detail?.run.status).toBe("succeeded");
    expect(detail?.run.selectedProvider).toBe("boxd");
    expect(detail?.attempts[0]).toMatchObject({
      providerId: "daytona",
      status: "failed",
      failureClass: "infra",
    });
  });

  it("redacts a BYOK secret split across consecutive stdout chunks and preserves plain tail text on flush", async () => {
    const byokSecret = "zq_byok_crosschunk_77";
    const blaxelDesc = PROVIDER_CATALOG.find((p) => p.id === "blaxel")!;

    setProviderRegistryForTests(
      createMockProviderRegistry({
        adapters: {
          blaxel: {
            descriptor: blaxelDesc,
            configured: () => true,
            async create() {
              return {
                nativeId: "bl-split-1",
                async exec(_command: string, execOpts: ExecOptions) {
                  execOpts.onStdout?.(`leak ${byokSecret.slice(0, 11)}`);
                  execOpts.onStdout?.(`${byokSecret.slice(11)} tail intact\n`);
                  return {
                    exitCode: 0,
                    stdout: `leak ${byokSecret} tail intact\n`,
                    stderr: "",
                    durationMs: 4,
                  };
                },
                async kill() {},
              };
            },
            async killByRef() {},
          },
        },
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const ownerSecret = "byok-crosschunk-owner-1";
    const runId = await t.action(api.byok.executeRunWithByok, {
      command: "echo leak",
      runtime: "bash",
      providerId: "blaxel",
      ownerSecret,
      credentials: {
        blaxelApiKey: byokSecret,
        blaxelWorkspace: "ws-split",
      },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const detail = await t.query(api.runs.getRunDetail, {
      runId,
      ownerSecret,
    });
    expect(detail?.run.status).toBe("succeeded");
    expect(detail?.run.isByok).toBe(true);

    const logText = detail!.logs.map((l) => l.text).join("\n");
    expect(logText).not.toContain(byokSecret);
    // Chunk-wise redaction would leak both halves; the cross-chunk redactor
    // scrubs the whole secret while the plain tail survives.
    expect(logText).not.toContain(byokSecret.slice(0, 11));
    expect(logText).not.toContain(byokSecret.slice(11));
    expect(logText).toContain("[REDACTED]");
    expect(logText).toContain("tail intact");
  });
});

describe("Hosted run late-create cleanup tracking", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  /** An adapter whose create registers the report a failed late delete leaves. */
  function lateDeleteFailureAdapter(killByRefSpy: () => Promise<void>) {
    const lateRef = "run-late-delete-1";
    const mock = createMockProviderAdapter("instabox", { configured: true });
    const adapter: SandboxProviderAdapter = {
      ...mock.adapter,
      async create(spec) {
        spec.trackPendingCleanup?.(
          Promise.resolve({
            status: "incomplete" as const,
            reason: "failed" as const,
            found: 1,
            deleted: 0,
            foreign: 0,
            lookupAttempts: 0,
            failures: [
              {
                phase: "delete" as const,
                target: lateRef,
                error: new Error("vendor 503 during late delete"),
              },
            ],
          }),
          {
            provider: "instabox",
            target: lateRef,
            followUp: Promise.resolve("unconfirmed" as const),
          },
        );
        throw new ProviderAdapterError(
          "instabox",
          "infra",
          "Sandbox boot cancelled on InstaBox",
          499,
        );
      },
      killByRef: killByRefSpy,
    };
    return { adapter, lateRef };
  }

  it("queues a durable kill retry when a tracked late-create delete fails for a hosted Run", async () => {
    const killByRefSpy = vi.fn(async () => {});
    const { adapter, lateRef } = lateDeleteFailureAdapter(killByRefSpy);
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["instabox"],
        adapters: { instabox: adapter },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const runId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      providerId: "instabox",
      runtime: "bash",
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const detail = await t.query(api.runs.getRunDetail, { runId });
    expect(detail?.run.status).toBe("failed");
    expect(killByRefSpy).toHaveBeenCalledWith(lateRef);
  });

  it("queues no kill retry for a BYOK Run whose tracked late delete fails", async () => {
    const killByRefSpy = vi.fn(async () => {});
    const { adapter } = lateDeleteFailureAdapter(killByRefSpy);
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["instabox"],
        adapters: { instabox: adapter },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    await t.action(api.byok.executeRunWithByok, {
      command: "uname -a",
      runtime: "bash",
      ownerSecret: "byok-late-delete-owner",
      credentials: { instaboxApiKey: "ib_byok_test_key" },
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    expect(killByRefSpy).not.toHaveBeenCalled();
  });
});
