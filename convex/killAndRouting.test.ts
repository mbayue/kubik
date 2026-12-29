import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "./_generated/api";
import {
  ProviderAdapterError,
  type ExecResult,
  type ProviderId,
  type ProviderRegistry,
  type SandboxProviderAdapter,
} from "./providers/adapter";
import { createDockerAdapter } from "./providers/docker";
import {
  PROVIDER_CATALOG,
  resetProviderRegistryForTests,
  setProviderRegistryForTests,
} from "./providers/registry";
import { DEFAULT_ROUTING_CHAIN } from "./routing/engine";
import {
  createKubikConvexTest,
  createMockProviderAdapter,
  createMockProviderRegistry,
} from "./test.setup";

function createTestRegistry(
  overrides: Partial<ProviderRegistry> = {},
): ProviderRegistry {
  return createMockProviderRegistry({
    configured: ["blaxel", "instabox"],
    adapters: overrides,
  });
}

function createControllableAdapter(providerId: ProviderId): {
  adapter: SandboxProviderAdapter;
  killByRefCalls: string[];
  handleKillCalls: string[];
  waitForExecStarted: () => Promise<void>;
  resolveExec: (result?: ExecResult) => void;
} {
  const descriptor = PROVIDER_CATALOG.find((p) => p.id === providerId)!;
  const killByRefCalls: string[] = [];
  const handleKillCalls: string[] = [];

  let notifyExecStarted: (() => void) | null = null;
  let execStarted = false;
  const execStartedPromise = new Promise<void>((resolve) => {
    notifyExecStarted = resolve;
  });

  let resolvePendingExec: ((res: ExecResult) => void) | null = null;

  const adapter: SandboxProviderAdapter = {
    descriptor,
    configured: () => true,
    async create(spec) {
      const ref = `${providerId}-ctrl-${spec.attemptNumber}`;
      return {
        nativeId: ref,
        async exec(_command, opts) {
          opts.onStdout?.("starting long job\n");
          execStarted = true;
          notifyExecStarted?.();
          return await new Promise<ExecResult>((resolve) => {
            resolvePendingExec = resolve;
          });
        },
        async closeWithUsage() {
          return { costUsd: 0.0123, exact: true, currency: "USD" };
        },
        async kill() {
          handleKillCalls.push(ref);
        },
      };
    },
    async killByRef(sandboxRef) {
      killByRefCalls.push(sandboxRef);
    },
  };

  return {
    adapter,
    killByRefCalls,
    handleKillCalls,
    waitForExecStarted: async () => {
      if (execStarted) return;
      await execStartedPromise;
    },
    resolveExec: (
      result: ExecResult = {
        exitCode: 0,
        stdout: "done\n",
        stderr: "",
        durationMs: 100,
      },
    ) => {
      resolvePendingExec?.(result);
    },
  };
}

describe("Ticket 02: Kill Switch and TTL Reaper", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setProviderRegistryForTests(createTestRegistry());
  });

  afterEach(() => {
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  it("kills an in-flight run immediately, calls killByRef once with exact sandboxRef, and stays idempotent", async () => {
    const controllable = createControllableAdapter("blaxel");
    setProviderRegistryForTests(
      createTestRegistry({ blaxel: controllable.adapter }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const ownerSecret = "kill-test-owner-secret-1";
    const runId = await t.mutation(api.runs.submitRun, {
      command: "sleep 60",
      providerId: "blaxel",
      runtime: "bash",
      ownerSecret,
    });

    vi.advanceTimersByTime(10);
    await controllable.waitForExecStarted();

    const runningDetail = await t.query(api.runs.getRunDetail, {
      runId,
      ownerSecret,
    });
    expect(runningDetail?.run.status).toBe("running");
    expect(runningDetail?.leases).toHaveLength(1);
    expect(runningDetail?.leases[0].status).toBe("active");
    const sandboxRef = runningDetail!.leases[0].sandboxRef;

    const killResult = await t.mutation(api.runs.killRun, {
      runId,
      ownerSecret,
    });
    expect(killResult).toEqual({ status: "killed", alreadyTerminal: false });

    const secondKill = await t.mutation(api.runs.killRun, {
      runId,
      ownerSecret,
    });
    expect(secondKill).toEqual({ status: "killed", alreadyTerminal: true });

    const afterKill = await t.query(api.runs.getRunDetail, { runId });
    expect(afterKill?.run.status).toBe("killed");
    expect(afterKill?.run.cancelRequestedAt).not.toBeNull();
    expect(afterKill?.attempts[0].status).toBe("killed");
    expect(afterKill?.leases[0].status).toBe("killed");

    // Let the executor observe cancellation while the Provider exec remains pending.
    await vi.advanceTimersByTimeAsync(600);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    controllable.resolveExec();

    const finalDetail = await t.query(api.runs.getRunDetail, { runId });
    expect(finalDetail?.run.status).toBe("killed");
    expect(finalDetail?.attempts[0].costUsd).toBe(0.0123);
    expect(finalDetail?.run.costUsd).toBe(0.0123);
    expect(await t.query(api.guardrails.getBudgetStatus, {})).toMatchObject({
      spentUsd: 0.0123,
      realRunsCount: 1,
    });
    expect(finalDetail?.leases[0].status).toBe("killed");
    expect(controllable.killByRefCalls).toEqual([sandboxRef]);

    const summary = await t.query(api.runs.getLeaseSummary, {});
    expect(summary).toEqual({
      active: 0,
      released: 0,
      killed: 1,
      reaped: 0,
    });
  });

  it("reaps an expired active lease via scheduled TTL reaper and ignores a later finally release", async () => {
    const controllable = createControllableAdapter("blaxel");
    setProviderRegistryForTests(
      createTestRegistry({ blaxel: controllable.adapter }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const runId = await t.mutation(api.runs.submitRun, {
      command: "sleep 120",
      providerId: "blaxel",
      runtime: "bash",
    });

    vi.advanceTimersByTime(10);
    await controllable.waitForExecStarted();

    const activeDetail = await t.query(api.runs.getRunDetail, { runId });
    const sandboxRef = activeDetail!.leases[0].sandboxRef;
    expect(activeDetail!.leases[0].status).toBe("active");

    // Advance past the 30s TTL + 1s buffer while exec is still hung
    await vi.advanceTimersByTimeAsync(32_000);
    // Run the killSandbox action scheduled by the reaper (runAfter(0))
    await vi.advanceTimersByTimeAsync(50);

    const reapedDetail = await t.query(api.runs.getRunDetail, { runId });
    expect(reapedDetail?.leases[0].status).toBe("reaped");
    expect(reapedDetail?.leases[0].reapedAt).not.toBeNull();
    expect(reapedDetail?.attempts[0].status).toBe("timed_out");
    expect(reapedDetail?.run.status).toBe("timed_out");
    expect(controllable.killByRefCalls).toEqual([sandboxRef]);

    // Simulate the hung action waking up and running its finally block
    controllable.resolveExec();
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const afterFinally = await t.query(api.runs.getRunDetail, { runId });
    expect(afterFinally?.leases[0].status).toBe("reaped");
    expect(afterFinally?.run.status).toBe("timed_out");
    expect(controllable.killByRefCalls).toEqual([sandboxRef]);

    const summary = await t.query(api.runs.getLeaseSummary, {});
    expect(summary).toEqual({
      active: 0,
      released: 0,
      killed: 0,
      reaped: 1,
    });
  });

  it("retries transient infra killByRef failures via action-retrier and counts killed lease once", async () => {
    const controllable = createControllableAdapter("blaxel");
    let killAttempts = 0;
    const flakyKillAdapter: SandboxProviderAdapter = {
      ...controllable.adapter,
      async killByRef(sandboxRef) {
        killAttempts += 1;
        controllable.killByRefCalls.push(sandboxRef);
        if (killAttempts === 1) {
          throw new ProviderAdapterError(
            "blaxel",
            "infra",
            "temporary 503 during teardown",
            503,
          );
        }
      },
    };
    setProviderRegistryForTests(
      createTestRegistry({ blaxel: flakyKillAdapter }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const ownerSecret = "kill-test-owner-secret-3";
    const runId = await t.mutation(api.runs.submitRun, {
      command: "sleep 60",
      providerId: "blaxel",
      runtime: "bash",
      ownerSecret,
    });

    vi.advanceTimersByTime(10);
    await controllable.waitForExecStarted();

    const activeDetail = await t.query(api.runs.getRunDetail, { runId });
    const sandboxRef = activeDetail!.leases[0].sandboxRef;

    await t.mutation(api.runs.killRun, { runId, ownerSecret });
    controllable.resolveExec();
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(killAttempts).toBe(2);
    expect(controllable.killByRefCalls).toEqual([sandboxRef, sandboxRef]);

    const summary = await t.query(api.runs.getLeaseSummary, {});
    expect(summary).toEqual({
      active: 0,
      released: 0,
      killed: 1,
      reaped: 0,
    });
  });
});

describe("Ticket 03: Routing Policy, Failover, Cooldown, and Route Preview", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setProviderRegistryForTests(createTestRegistry());
  });

  afterEach(() => {
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  it("updates workspace policy and reflects fastest, cheapest, and failover_chain in reactive Route Preview", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "routing-test-owner-secret-1";

    const defaultPreview = await t.query(api.routing.getRoutePreview, {});
    expect(defaultPreview.strategy).toBe("failover_chain");
    expect(defaultPreview.providerId).toBe("blaxel");
    expect(defaultPreview.candidates.map((c) => c.providerId)).toEqual([
      "blaxel",
      "instabox",
    ]);

    await t.mutation(api.routing.updateRoutingPolicy, {
      strategy: "cheapest",
      chain: ["daytona", "boxd", "blaxel", "instabox"],
      quickFallbackMs: 2000,
      ownerSecret,
    });
    const cheapestPreview = await t.query(api.routing.getRoutePreview, {
      ownerSecret,
    });
    expect(cheapestPreview.strategy).toBe("cheapest");
    expect(cheapestPreview.providerId).toBe("instabox");

    await t.mutation(api.routing.updateRoutingPolicy, {
      strategy: "fastest",
      chain: ["daytona", "boxd", "blaxel", "instabox"],
      quickFallbackMs: 2000,
      ownerSecret,
    });
    const fastestPreview = await t.query(api.routing.getRoutePreview, {
      ownerSecret,
    });
    expect(fastestPreview.strategy).toBe("fastest");
    expect(fastestPreview.providerId).toBe("blaxel");

    await t.mutation(api.routing.updateRoutingPolicy, {
      strategy: "failover_chain",
      chain: ["instabox", "blaxel"],
      quickFallbackMs: 1500,
      ownerSecret,
    });
    const customChainPreview = await t.query(api.routing.getRoutePreview, {
      ownerSecret,
    });
    expect(customChainPreview.providerId).toBe("instabox");
    expect(customChainPreview.quickFallbackMs).toBe(1500);

    await t.mutation(api.routing.updateRoutingPolicy, {
      strategy: "failover_chain",
      chain: ["instabox", "blaxel"],
      quickFallbackMs: 250,
      ownerSecret,
    });
    const clampedChainPreview = await t.query(api.routing.getRoutePreview, {
      ownerSecret,
    });
    expect(clampedChainPreview.quickFallbackMs).toBe(1500);
  });

  it("fails over across Attempts on $0 pre-call infra faults, but never fails over on non-zero command exit codes", async () => {
    const blaxelMock = createMockProviderAdapter("blaxel");
    setProviderRegistryForTests(
      createTestRegistry({ blaxel: blaxelMock.adapter }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "routing-test-owner-secret-2";

    await t.mutation(api.providers.toggleProviderFault, {
      providerId: "blaxel",
      faultMode: "forceBootError",
      ownerSecret,
    });

    const failoverRunId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      runtime: "bash",
      ownerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    // $0 pre-call guarantee: adapter.create was never called during injected boot error
    expect(blaxelMock.createCalls).toBe(0);

    const failoverDetail = await t.query(api.runs.getRunDetail, {
      runId: failoverRunId,
      ownerSecret,
    });
    expect(failoverDetail?.run.status).toBe("succeeded");
    expect(failoverDetail?.run.selectedProvider).toBe("instabox");
    expect(failoverDetail?.attempts).toHaveLength(2);
    expect(failoverDetail?.attempts[0].providerId).toBe("blaxel");
    expect(failoverDetail?.attempts[0].status).toBe("failed");
    expect(failoverDetail?.attempts[0].failureClass).toBe("infra");
    expect(failoverDetail?.attempts[1].providerId).toBe("instabox");
    expect(failoverDetail?.attempts[1].status).toBe("succeeded");

    // Clear fault on blaxel and run a script that exits 1 (command error)
    await t.mutation(api.providers.toggleProviderFault, {
      providerId: "blaxel",
      faultMode: "none",
      ownerSecret,
    });

    const cmdFailRunId = await t.mutation(api.runs.submitRun, {
      command: "echo failing && exit 1",
      runtime: "bash",
      ownerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const cmdFailDetail = await t.query(api.runs.getRunDetail, {
      runId: cmdFailRunId,
      ownerSecret,
    });
    expect(cmdFailDetail?.run.status).toBe("failed");
    expect(cmdFailDetail?.run.failureClass).toBe("command");
    expect(cmdFailDetail?.run.exitCode).toBe(1);
    expect(cmdFailDetail?.attempts).toHaveLength(1);
    expect(cmdFailDetail?.attempts[0].providerId).toBe("blaxel");

    // Non-infra command failure clears failure streak rather than degrading provider
    const providers = await t.query(api.providers.listProviders, {
      ownerSecret,
    });
    const blaxel = providers.find((p) => p.providerId === "blaxel")!;
    expect(blaxel.consecutiveInfraFailures).toBe(0);
    expect(blaxel.status).toBe("healthy");
  });

  it("fails over when pre-call slow boot stalls beyond quickFallbackMs without invoking adapter.create", async () => {
    const blaxelMock = createMockProviderAdapter("blaxel");
    setProviderRegistryForTests(
      createTestRegistry({ blaxel: blaxelMock.adapter }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "routing-test-owner-secret-3";

    await t.mutation(api.routing.updateRoutingPolicy, {
      strategy: "failover_chain",
      chain: ["blaxel", "instabox"],
      quickFallbackMs: 1500,
      ownerSecret,
    });
    await t.mutation(api.providers.toggleProviderFault, {
      providerId: "blaxel",
      faultMode: "forceSlowBoot",
      faultSlowBootMs: 3500,
      ownerSecret,
    });

    const runId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      runtime: "bash",
      ownerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(blaxelMock.createCalls).toBe(0);

    const detail = await t.query(api.runs.getRunDetail, {
      runId,
      ownerSecret,
    });
    expect(detail?.run.status).toBe("succeeded");
    expect(detail?.run.selectedProvider).toBe("instabox");
    expect(detail?.attempts).toHaveLength(2);
    expect(detail?.attempts[0].providerId).toBe("blaxel");
    expect(detail?.attempts[0].failureClass).toBe("infra");
    expect(detail?.attempts[0].errorMessage).toContain("quickFallbackMs");
    expect(detail?.attempts[1].providerId).toBe("instabox");
    expect(detail?.attempts[1].status).toBe("succeeded");

    const leaseSummary = await t.query(api.runs.getLeaseSummary, {});
    expect(leaseSummary.active).toBe(0);
    expect(leaseSummary.released).toBe(1);
  });

  it("places a provider into 60s cooldown after 2 consecutive infra failures, supports operator reset, and auto-recovers via scheduled job", async () => {
    const blaxelDesc = PROVIDER_CATALOG.find((p) => p.id === "blaxel")!;
    setProviderRegistryForTests(
      createTestRegistry({
        blaxel: {
          descriptor: blaxelDesc,
          configured: () => true,
          async create() {
            throw new ProviderAdapterError(
              "blaxel",
              "infra",
              "Simulated upstream Blaxel 503 outage",
              503,
            );
          },
          async killByRef() {},
        },
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "routing-test-owner-secret-4";

    // Failure #1 -> degraded, not in cooldown yet
    await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      runtime: "bash",
      ownerSecret,
    });
    vi.advanceTimersByTime(100);
    await t.finishInProgressScheduledFunctions();

    let providers = await t.query(api.providers.listProviders, {
      ownerSecret,
    });
    let blaxel = providers.find((p) => p.providerId === "blaxel")!;
    expect(blaxel.consecutiveInfraFailures).toBe(1);
    expect(blaxel.inCooldown).toBe(false);
    expect(blaxel.status).toBe("degraded");

    // Failure #2 -> enters 60s cooldown
    await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      runtime: "bash",
      ownerSecret,
    });
    vi.advanceTimersByTime(100);
    await t.finishInProgressScheduledFunctions();

    providers = await t.query(api.providers.listProviders, { ownerSecret });
    blaxel = providers.find((p) => p.providerId === "blaxel")!;
    expect(blaxel.consecutiveInfraFailures).toBe(2);
    expect(blaxel.inCooldown).toBe(true);
    expect(blaxel.cooldownUntil).not.toBeNull();
    expect(blaxel.status).toBe("cooldown");

    // Route Preview excludes cooled-down blaxel immediately without Date.now()
    const previewDuringCooldown = await t.query(api.routing.getRoutePreview, {
      ownerSecret,
    });
    expect(previewDuringCooldown.providerId).toBe("instabox");

    // Operator internal reset clears cooldown immediately
    await t.mutation(internal.providers.internalResetProviderCooldown, {
      providerId: "blaxel",
    });
    providers = await t.query(api.providers.listProviders, { ownerSecret });
    blaxel = providers.find((p) => p.providerId === "blaxel")!;
    expect(blaxel.inCooldown).toBe(false);
    expect(blaxel.status).toBe("healthy");
    expect(blaxel.consecutiveInfraFailures).toBe(0);

    const previewAfterReset = await t.query(api.routing.getRoutePreview, {
      ownerSecret,
    });
    expect(previewAfterReset.providerId).toBe("blaxel");

    // Trigger 2 failures again, then verify scheduled internalClearCooldown recovers at +60s.
    // Each failing Run spends 2 Attempts of its visitor's 5/min bucket, so a
    // second visitor submits these.
    const secondOwnerSecret = "routing-test-owner-secret-4-second";
    await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      runtime: "bash",
      ownerSecret: secondOwnerSecret,
    });
    vi.advanceTimersByTime(100);
    await t.finishInProgressScheduledFunctions();

    await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      runtime: "bash",
      ownerSecret: secondOwnerSecret,
    });
    vi.advanceTimersByTime(100);
    await t.finishInProgressScheduledFunctions();

    providers = await t.query(api.providers.listProviders, { ownerSecret });
    blaxel = providers.find((p) => p.providerId === "blaxel")!;
    expect(blaxel.inCooldown).toBe(true);

    // Advance all timers past 60s -> scheduled internalClearCooldown runs
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    providers = await t.query(api.providers.listProviders, { ownerSecret });
    blaxel = providers.find((p) => p.providerId === "blaxel")!;
    expect(blaxel.inCooldown).toBe(false);
    expect(blaxel.cooldownUntil).toBeNull();
    expect(blaxel.status).toBe("healthy");
    expect(blaxel.consecutiveInfraFailures).toBe(0);
  });

  it("keeps cooldown intact on setup failures, guards NaN policy inputs, and aggregates multi-attempt metrics", async () => {
    let daytonaMode: "infra" | "setup" | "ok" = "infra";
    const controllableBlaxel = createControllableAdapter("blaxel");
    const daytonaDescriptor = PROVIDER_CATALOG.find((p) => p.id === "daytona")!;

    setProviderRegistryForTests(
      createTestRegistry({
        daytona: {
          descriptor: daytonaDescriptor,
          configured: () => true,
          async create() {
            if (daytonaMode === "infra") {
              throw new ProviderAdapterError("daytona", "infra", "503", 503);
            }
            if (daytonaMode === "setup") {
              throw new ProviderAdapterError(
                "daytona",
                "setup",
                "401 Unauthorized",
                401,
              );
            }
            return {
              nativeId: "dt-ok-1",
              async exec() {
                return {
                  exitCode: 0,
                  stdout: "ok\n",
                  stderr: "",
                  durationMs: 120,
                };
              },
              async kill() {},
            };
          },
          async killByRef() {},
        },
        blaxel: controllableBlaxel.adapter,
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "routing-test-owner-secret-5";

    // Guard NaN numeric inputs safely
    const sanitizedPolicy = await t.mutation(api.routing.updateRoutingPolicy, {
      strategy: "failover_chain",
      chain: ["daytona", "instabox"],
      quickFallbackMs: Number.NaN,
      ownerSecret,
    });
    expect(Number.isFinite(sanitizedPolicy.quickFallbackMs)).toBe(true);
    expect(sanitizedPolicy.quickFallbackMs).toBe(2000);

    await t.mutation(api.providers.toggleProviderFault, {
      providerId: "blaxel",
      faultMode: "forceSlowBoot",
      faultSlowBootMs: Number.NaN,
      ownerSecret,
    });
    const seededProviders = await t.query(api.providers.listProviders, {
      ownerSecret,
    });
    expect(
      Number.isFinite(
        seededProviders.find((p) => p.providerId === "blaxel")!.faultSlowBootMs,
      ),
    ).toBe(true);

    // Trigger 2 infra failures on daytona -> aggregates failover attempt metrics and enters cooldown
    const failoverId1 = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      runtime: "bash",
      ownerSecret,
    });
    vi.advanceTimersByTime(100);
    await t.finishInProgressScheduledFunctions();

    const aggDetail = await t.query(api.runs.getRunDetail, {
      runId: failoverId1,
      ownerSecret,
    });
    expect(aggDetail?.attempts).toHaveLength(2);
    const expectedBootSum =
      aggDetail!.attempts[0].bootMs + aggDetail!.attempts[1].bootMs;
    const expectedExecSum =
      aggDetail!.attempts[0].execMs + aggDetail!.attempts[1].execMs;
    expect(aggDetail!.run.bootMs).toBe(expectedBootSum);
    expect(aggDetail!.run.execMs).toBe(expectedExecSum);

    // 2nd infra failure -> daytona enters cooldown
    await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      providerId: "daytona",
      runtime: "bash",
      ownerSecret,
    });
    vi.advanceTimersByTime(100);
    await t.finishInProgressScheduledFunctions();

    let providers = await t.query(api.providers.listProviders, {
      ownerSecret,
    });
    expect(providers.find((p) => p.providerId === "daytona")!.inCooldown).toBe(
      true,
    );

    // Setup failure (401) during cooldown must NOT reset inCooldown or mark healthy
    daytonaMode = "setup";
    await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      providerId: "daytona",
      runtime: "bash",
      ownerSecret,
    });
    vi.advanceTimersByTime(100);
    await t.finishInProgressScheduledFunctions();

    providers = await t.query(api.providers.listProviders, {
      ownerSecret,
    });
    const afterSetup = providers.find((p) => p.providerId === "daytona")!;
    expect(afterSetup.inCooldown).toBe(true);
    expect(afterSetup.status).toBe("cooldown");

    // Successful attempt clears cooldown
    daytonaMode = "ok";
    await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      providerId: "daytona",
      runtime: "bash",
      ownerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    providers = await t.query(api.providers.listProviders, {
      ownerSecret,
    });
    const afterOk = providers.find((p) => p.providerId === "daytona")!;
    expect(afterOk.inCooldown).toBe(false);
    expect(afterOk.status).toBe("healthy");
  });

  it("isolates global provider cooldown and metrics from workspace providerFaults and BYOK runs", async () => {
    const daytonaDesc = PROVIDER_CATALOG.find((p) => p.id === "daytona")!;
    setProviderRegistryForTests(
      createTestRegistry({
        daytona: {
          descriptor: daytonaDesc,
          configured: () => true,
          async create() {
            throw new ProviderAdapterError(
              "daytona",
              "infra",
              "Personal BYOK quota exceeded",
              402,
            );
          },
          async killByRef() {},
        },
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const attackerSecret = "attacker-isolation-secret-16";
    const victimSecret = "victim-isolation-secret-16ch";

    // Workspace fault injection must NOT put shared providers into global cooldown
    await t.mutation(api.providers.toggleProviderFault, {
      providerId: "blaxel",
      faultMode: "forceBootError",
      ownerSecret: attackerSecret,
    });
    await t.mutation(api.runs.submitRun, {
      command: "echo fault-1",
      runtime: "bash",
      ownerSecret: attackerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    await t.mutation(api.runs.submitRun, {
      command: "echo fault-2",
      runtime: "bash",
      ownerSecret: attackerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    // Pinned failing BYOK runs must NOT put shared providers into global cooldown
    await t.action(api.byok.executeRunWithByok, {
      command: "echo byok-1",
      runtime: "bash",
      providerId: "daytona",
      ownerSecret: attackerSecret,
      credentials: { daytonaApiKey: "dtn_dummy_123456" },
    });
    await t.action(api.byok.executeRunWithByok, {
      command: "echo byok-2",
      runtime: "bash",
      providerId: "daytona",
      ownerSecret: attackerSecret,
      credentials: { daytonaApiKey: "dtn_dummy_123456" },
    });

    const victimProviders = await t.query(api.providers.listProviders, {
      ownerSecret: victimSecret,
    });
    for (const p of victimProviders) {
      expect(p.inCooldown).toBe(false);
      expect(p.consecutiveInfraFailures).toBe(0);
    }
    const victimPreview = await t.query(api.routing.getRoutePreview, {
      ownerSecret: victimSecret,
    });
    expect(victimPreview.providerId).not.toBeNull();
  });

  it("awaits late-settling quickFallbackMs cleanup and enqueues killRetrier on kill failure before action return", async () => {
    const daytonaDesc = PROVIDER_CATALOG.find((p) => p.id === "daytona")!;
    const handleKillCalls: string[] = [];
    const killByRefCalls: string[] = [];

    setProviderRegistryForTests(
      createTestRegistry({
        daytona: {
          descriptor: daytonaDesc,
          configured: () => true,
          async create() {
            await new Promise((resolve) => setTimeout(resolve, 2500));
            return {
              nativeId: "late-daytona-1",
              async exec() {
                return {
                  exitCode: 0,
                  stdout: "late",
                  stderr: "",
                  durationMs: 1,
                };
              },
              async kill() {
                handleKillCalls.push("late-daytona-1");
                throw new ProviderAdapterError("daytona", "infra", "503", 503);
              },
            };
          },
          async killByRef(ref) {
            killByRefCalls.push(ref);
          },
        },
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "quickfallback-late-kill-secret-1";

    await t.mutation(api.routing.updateRoutingPolicy, {
      strategy: "failover_chain",
      chain: ["daytona", "blaxel"],
      quickFallbackMs: 1500,
      ownerSecret,
    });

    await t.mutation(api.runs.submitRun, {
      command: "echo fallback",
      runtime: "bash",
      ownerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(handleKillCalls).toEqual(["late-daytona-1"]);
    expect(killByRefCalls).toEqual(["late-daytona-1"]);
  });

  it("never fails over or increments infra failures when a guest command times out", async () => {
    const daytonaDesc = PROVIDER_CATALOG.find((p) => p.id === "daytona")!;
    const blaxelMock = createMockProviderAdapter("blaxel");

    setProviderRegistryForTests(
      createTestRegistry({
        daytona: {
          descriptor: daytonaDesc,
          configured: () => true,
          async create() {
            return {
              nativeId: "dt-cmd-timeout-1",
              async exec() {
                throw new ProviderAdapterError(
                  "daytona",
                  "command",
                  "Daytona command timed out after 5s",
                  408,
                );
              },
              async kill() {},
            };
          },
          async killByRef() {},
        },
        blaxel: blaxelMock.adapter,
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "cmd-timeout-no-failover-16";

    await t.mutation(api.routing.updateRoutingPolicy, {
      strategy: "failover_chain",
      chain: ["daytona", "blaxel"],
      quickFallbackMs: 2000,
      ownerSecret,
    });

    const runId = await t.mutation(api.runs.submitRun, {
      command: "sleep 30",
      runtime: "bash",
      timeoutSeconds: 5,
      ownerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const detail = await t.query(api.runs.getRunDetail, {
      runId,
      ownerSecret,
    });
    expect(detail?.run.status).toBe("failed");
    expect(detail?.run.failureClass).toBe("command");
    expect(detail?.attempts).toHaveLength(1);
    expect(blaxelMock.createCalls).toBe(0);

    const providers = await t.query(api.providers.listProviders, {
      ownerSecret,
    });
    const daytona = providers.find((p) => p.providerId === "daytona")!;
    expect(daytona.consecutiveInfraFailures).toBe(0);
    expect(daytona.inCooldown).toBe(false);
  });

  it("tries the cheapest local container first and fails over on daemon failure", async () => {
    vi.stubEnv("KUBIK_DOCKER_ENABLED", "1");
    try {
      const docker = createDockerAdapter({
        async request() {
          throw new Error("ECONNREFUSED");
        },
      });
      setProviderRegistryForTests(createTestRegistry({ docker }));
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      const preview = await t.query(api.routing.getRoutePreview, {
        policyOverride: "cheapest",
      });
      expect(preview).toMatchObject({
        providerId: "docker",
        estimatedCostUsd: 0,
      });
      const runId = await t.mutation(api.runs.submitRun, {
        command: "uname",
        runtime: "bash",
        policyOverride: "cheapest",
      });
      await t.finishAllScheduledFunctions(vi.runAllTimers);
      const detail = await t.query(api.runs.getRunDetail, { runId });
      expect(detail?.attempts).toMatchObject([
        { providerId: "docker", failureClass: "infra", costUsd: 0 },
        { providerId: "instabox", status: "succeeded" },
      ]);
      expect(detail?.run.costUsd).toBeGreaterThan(0);
      expect(
        (
          await t.query(internal.providers.internalGetProvider, {
            providerId: "docker",
          })
        )?.status,
      ).toBe("degraded");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("routes to Modal after a free injected failure and skips a faulted Modal before boot", async () => {
    const boxdMock = createMockProviderAdapter("boxd", { configured: true });
    const modalMock = createMockProviderAdapter("modal", { configured: true });
    setProviderRegistryForTests(
      createMockProviderRegistry({
        adapters: { boxd: boxdMock.adapter, modal: modalMock.adapter },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "modal-routing-owner-secret-17";

    const policy = await t.query(api.routing.getRoutingPolicy, { ownerSecret });
    const realIds = new Set(
      PROVIDER_CATALOG.filter((p) => p.kind === "real").map((p) => p.id),
    );
    expect(policy.chain).toEqual(
      DEFAULT_ROUTING_CHAIN.filter((id) => realIds.has(id)),
    );
    expect(policy.chain).not.toContain("smolmachines");
    expect(new Set(policy.chain).size).toBe(policy.chain.length);
    const preview = await t.query(api.routing.getRoutePreview, { ownerSecret });
    expect(preview.providerId).toBe("boxd");
    expect(preview.candidates.map((c) => c.providerId)).toEqual([
      "boxd",
      "modal",
    ]);

    await t.mutation(api.providers.toggleProviderFault, {
      providerId: "boxd",
      faultMode: "forceBootError",
      ownerSecret,
    });
    const failoverRunId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      runtime: "bash",
      ownerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(boxdMock.createCalls).toBe(0);
    const failover = await t.query(api.runs.getRunDetail, {
      runId: failoverRunId,
      ownerSecret,
    });
    expect(failover?.run.status).toBe("succeeded");
    expect(failover?.run.selectedProvider).toBe("modal");
    expect(failover?.attempts).toMatchObject([
      { providerId: "boxd", failureClass: "infra", costUsd: 0 },
      { providerId: "modal", failureClass: null },
    ]);
    expect(modalMock.createCalls).toBe(1);

    await t.mutation(api.providers.toggleProviderFault, {
      providerId: "modal",
      faultMode: "forceBootError",
      ownerSecret,
    });
    const pinnedRunId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      providerId: "modal",
      runtime: "bash",
      ownerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(modalMock.createCalls).toBe(1);
    const pinned = await t.query(api.runs.getRunDetail, {
      runId: pinnedRunId,
      ownerSecret,
    });
    expect(pinned?.run.status).toBe("failed");
    expect(pinned?.attempts).toMatchObject([
      { providerId: "modal", failureClass: "infra", costUsd: 0 },
    ]);
    expect(pinned?.run.costUsd).toBe(0);
  });

  it("puts Modal into Cooldown after two consecutive infrastructure failures", async () => {
    const modalDesc = PROVIDER_CATALOG.find((p) => p.id === "modal")!;
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["instabox"],
        adapters: {
          modal: {
            descriptor: modalDesc,
            configured: () => true,
            async create() {
              throw new ProviderAdapterError(
                "modal",
                "infra",
                "Simulated Modal UnavailableError",
                503,
              );
            },
            async killByRef() {},
          },
        },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "modal-cooldown-owner-secret-18";

    for (let i = 0; i < 2; i += 1) {
      await t.mutation(api.runs.submitRun, {
        command: "uname -a",
        providerId: "modal",
        runtime: "bash",
        ownerSecret,
      });
      vi.advanceTimersByTime(100);
      await t.finishInProgressScheduledFunctions();
    }

    const providers = await t.query(api.providers.listProviders, {
      ownerSecret,
    });
    const modal = providers.find((p) => p.providerId === "modal")!;
    expect(modal.consecutiveInfraFailures).toBe(2);
    expect(modal.inCooldown).toBe(true);
    expect(modal.status).toBe("cooldown");

    await t.mutation(api.routing.updateRoutingPolicy, {
      strategy: "failover_chain",
      chain: ["modal", "instabox"],
      quickFallbackMs: 2000,
      ownerSecret,
    });
    const preview = await t.query(api.routing.getRoutePreview, { ownerSecret });
    expect(preview.providerId).toBe("instabox");
  });

  it("filters and prices Route Preview by requested size and reports given resources", async () => {
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["blaxel", "daytona", "instabox", "boxd"],
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "size-preview-owner-secret-19";

    const largePreview = await t.query(api.routing.getRoutePreview, {
      size: "large",
      policyOverride: "failover_chain",
      expectedSeconds: 3600,
      ownerSecret,
    });
    expect(largePreview.size).toBe("large");
    expect(largePreview.providerId).toBe("daytona");
    expect(largePreview.resources).toEqual({ vcpu: 4, memoryGb: 8 });
    expect(largePreview.estimatedCostUsd).toBe(0.3312);
    // Blaxel does not support large and is filtered out
    expect(largePreview.candidates.map((c) => c.providerId)).toEqual([
      "daytona",
      "instabox",
      "boxd",
    ]);
    expect(largePreview.candidates[2].resources).toEqual({
      vcpu: 4,
      memoryGb: 16,
    });
    expect(largePreview.candidates[2].estimatedCostUsd).toBe(0.412);
  });

  it("forwards run.runtime to adapter.create and never replays mid-exec infra failures on another Provider", async () => {
    vi.stubEnv("KUBIK_DOCKER_ENABLED", "1");
    const observedRuntimes: Array<string | undefined> = [];
    const daytonaMock = createMockProviderAdapter("daytona");
    const dockerDesc = PROVIDER_CATALOG.find((p) => p.id === "docker")!;

    setProviderRegistryForTests(
      createTestRegistry({
        docker: {
          descriptor: dockerDesc,
          configured: () => true,
          async create(spec) {
            observedRuntimes.push(spec.runtime);
            return {
              nativeId: "docker-mid-exec-1",
              async exec() {
                throw new ProviderAdapterError(
                  "docker",
                  "infra",
                  "Docker daemon restarted mid-exec",
                  502,
                );
              },
              async kill() {},
            };
          },
          async killByRef() {},
        },
        daytona: daytonaMock.adapter,
      }),
    );

    try {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      const ownerSecret = "docker-no-mid-exec-replay-1";

      await t.mutation(api.routing.updateRoutingPolicy, {
        strategy: "failover_chain",
        chain: ["docker", "daytona"],
        quickFallbackMs: 2000,
        ownerSecret,
      });

      const runId = await t.mutation(api.runs.submitRun, {
        command: "python3 -c 'print(1)'",
        runtime: "python",
        ownerSecret,
      });
      await t.finishAllScheduledFunctions(vi.runAllTimers);

      expect(observedRuntimes).toEqual(["python"]);
      expect(daytonaMock.createCalls).toBe(0);
      const detail = await t.query(api.runs.getRunDetail, {
        runId,
        ownerSecret,
      });
      expect(detail?.run.status).toBe("failed");
      expect(detail?.attempts).toHaveLength(1);
      expect(detail?.attempts[0].providerId).toBe("docker");
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("routes to Vercel Sandbox, fails over on an injected fault at $0, and cools it down after two infra failures", async () => {
    const vercelMock = createMockProviderAdapter("vercel", {
      configured: true,
    });
    const instaboxMock = createMockProviderAdapter("instabox", {
      configured: true,
    });
    setProviderRegistryForTests(
      createMockProviderRegistry({
        adapters: {
          vercel: vercelMock.adapter,
          instabox: instaboxMock.adapter,
        },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "vercel-routing-owner-secret-20";

    await t.mutation(api.routing.updateRoutingPolicy, {
      strategy: "failover_chain",
      chain: ["vercel", "instabox"],
      quickFallbackMs: 2000,
      ownerSecret,
    });
    const preview = await t.query(api.routing.getRoutePreview, { ownerSecret });
    expect(preview.providerId).toBe("vercel");
    expect(preview.candidates.map((c) => c.providerId)).toEqual([
      "vercel",
      "instabox",
    ]);

    // Pinned to Vercel Sandbox, the Run is placed there.
    const pinnedRunId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      providerId: "vercel",
      runtime: "bash",
      ownerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const pinned = await t.query(api.runs.getRunDetail, {
      runId: pinnedRunId,
      ownerSecret,
    });
    expect(pinned?.run.status).toBe("succeeded");
    expect(pinned?.run.selectedProvider).toBe("vercel");
    expect(pinned?.attempts).toMatchObject([
      { providerId: "vercel", failureClass: null },
    ]);
    expect(vercelMock.createCalls).toBe(1);

    // $0 pre-call guarantee: an injected boot fault fails the Attempt over
    // without adapter.create ever being called.
    await t.mutation(api.providers.toggleProviderFault, {
      providerId: "vercel",
      faultMode: "forceBootError",
      ownerSecret,
    });
    const failoverRunId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      runtime: "bash",
      ownerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(vercelMock.createCalls).toBe(1);
    const failover = await t.query(api.runs.getRunDetail, {
      runId: failoverRunId,
      ownerSecret,
    });
    expect(failover?.run.status).toBe("succeeded");
    expect(failover?.run.selectedProvider).toBe("instabox");
    expect(failover?.attempts).toMatchObject([
      { providerId: "vercel", failureClass: "infra", costUsd: 0 },
      { providerId: "instabox", failureClass: null },
    ]);
    expect(instaboxMock.createCalls).toBe(1);

    // A workspace's injected fault never degrades the shared Provider.
    const afterFault = await t.query(api.providers.listProviders, {
      ownerSecret,
    });
    const vercelAfterFault = afterFault.find((p) => p.providerId === "vercel")!;
    expect(vercelAfterFault.consecutiveInfraFailures).toBe(0);
    expect(vercelAfterFault.inCooldown).toBe(false);
    expect(vercelAfterFault.status).toBe("healthy");

    // Two real infra failures from the Provider put it into Cooldown.
    const vercelDescriptor = PROVIDER_CATALOG.find((p) => p.id === "vercel")!;
    setProviderRegistryForTests(
      createMockProviderRegistry({
        adapters: {
          vercel: {
            descriptor: vercelDescriptor,
            configured: () => true,
            async create() {
              throw new ProviderAdapterError(
                "vercel",
                "infra",
                "Simulated Vercel Sandbox capacity 503",
                503,
              );
            },
            async killByRef() {},
          },
          instabox: instaboxMock.adapter,
        },
      }),
    );
    // Each failing Run spends 2 Attempts of a visitor's 5/min bucket, so a
    // second visitor submits these.
    const secondOwnerSecret = "vercel-routing-owner-secret-20-second";
    for (let i = 0; i < 2; i += 1) {
      await t.mutation(api.runs.submitRun, {
        command: "uname -a",
        providerId: "vercel",
        runtime: "bash",
        ownerSecret: secondOwnerSecret,
      });
      vi.advanceTimersByTime(100);
      await t.finishInProgressScheduledFunctions();
    }

    const inCooldown = await t.query(api.providers.listProviders, {
      ownerSecret,
    });
    const vercel = inCooldown.find((p) => p.providerId === "vercel")!;
    expect(vercel.consecutiveInfraFailures).toBe(2);
    expect(vercel.inCooldown).toBe(true);
    expect(vercel.cooldownUntil).not.toBeNull();
    expect(vercel.status).toBe("cooldown");

    // Route Preview routes around the cooled-down Provider at once.
    const previewDuringCooldown = await t.query(api.routing.getRoutePreview, {
      ownerSecret,
    });
    expect(previewDuringCooldown.providerId).toBe("instabox");
    expect(previewDuringCooldown.candidates.map((c) => c.providerId)).toEqual([
      "instabox",
    ]);

    // The operator reset restores it to the head of the chain.
    await t.mutation(internal.providers.internalResetProviderCooldown, {
      providerId: "vercel",
    });
    const previewAfterReset = await t.query(api.routing.getRoutePreview, {
      ownerSecret,
    });
    expect(previewAfterReset.providerId).toBe("vercel");
  });

  it("routes to Fly Sprites, fails over on an injected fault at $0, and cools it down after two infra failures", async () => {
    const spritesMock = createMockProviderAdapter("sprites", {
      configured: true,
    });
    const instaboxMock = createMockProviderAdapter("instabox", {
      configured: true,
    });
    setProviderRegistryForTests(
      createMockProviderRegistry({
        adapters: {
          sprites: spritesMock.adapter,
          instabox: instaboxMock.adapter,
        },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "sprites-routing-owner-secret-21";

    await t.mutation(api.routing.updateRoutingPolicy, {
      strategy: "failover_chain",
      chain: ["sprites", "instabox"],
      quickFallbackMs: 2000,
      ownerSecret,
    });
    const preview = await t.query(api.routing.getRoutePreview, { ownerSecret });
    expect(preview.providerId).toBe("sprites");
    expect(preview.candidates.map((c) => c.providerId)).toEqual([
      "sprites",
      "instabox",
    ]);

    // Pinned to Fly Sprites, the Run is placed there.
    const pinnedRunId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      providerId: "sprites",
      runtime: "bash",
      ownerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const pinned = await t.query(api.runs.getRunDetail, {
      runId: pinnedRunId,
      ownerSecret,
    });
    expect(pinned?.run.status).toBe("succeeded");
    expect(pinned?.run.selectedProvider).toBe("sprites");
    expect(pinned?.attempts).toMatchObject([
      { providerId: "sprites", failureClass: null },
    ]);
    expect(spritesMock.createCalls).toBe(1);

    // $0 pre-call guarantee: an injected boot fault fails the Attempt over
    // without adapter.create ever being called.
    await t.mutation(api.providers.toggleProviderFault, {
      providerId: "sprites",
      faultMode: "forceBootError",
      ownerSecret,
    });
    const failoverRunId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      runtime: "bash",
      ownerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(spritesMock.createCalls).toBe(1);
    const failover = await t.query(api.runs.getRunDetail, {
      runId: failoverRunId,
      ownerSecret,
    });
    expect(failover?.run.status).toBe("succeeded");
    expect(failover?.run.selectedProvider).toBe("instabox");
    expect(failover?.attempts).toMatchObject([
      { providerId: "sprites", failureClass: "infra", costUsd: 0 },
      { providerId: "instabox", failureClass: null },
    ]);
    expect(instaboxMock.createCalls).toBe(1);

    // A workspace's injected fault never degrades the shared Provider.
    const afterFault = await t.query(api.providers.listProviders, {
      ownerSecret,
    });
    const spritesAfterFault = afterFault.find(
      (p) => p.providerId === "sprites",
    )!;
    expect(spritesAfterFault.consecutiveInfraFailures).toBe(0);
    expect(spritesAfterFault.inCooldown).toBe(false);
    expect(spritesAfterFault.status).toBe("healthy");

    // Two real infra failures from the Provider put it into Cooldown.
    const spritesDescriptor = PROVIDER_CATALOG.find((p) => p.id === "sprites")!;
    setProviderRegistryForTests(
      createMockProviderRegistry({
        adapters: {
          sprites: {
            descriptor: spritesDescriptor,
            configured: () => true,
            async create() {
              throw new ProviderAdapterError(
                "sprites",
                "infra",
                "Simulated Fly Sprites capacity 503",
                503,
              );
            },
            async killByRef() {},
          },
          instabox: instaboxMock.adapter,
        },
      }),
    );
    // Each failing Run spends 2 Attempts of a visitor's 5/min bucket, so a
    // second visitor submits these.
    const secondOwnerSecret = "sprites-routing-owner-secret-21-second";
    for (let i = 0; i < 2; i += 1) {
      await t.mutation(api.runs.submitRun, {
        command: "uname -a",
        providerId: "sprites",
        runtime: "bash",
        ownerSecret: secondOwnerSecret,
      });
      vi.advanceTimersByTime(100);
      await t.finishInProgressScheduledFunctions();
    }

    const inCooldown = await t.query(api.providers.listProviders, {
      ownerSecret,
    });
    const sprites = inCooldown.find((p) => p.providerId === "sprites")!;
    expect(sprites.consecutiveInfraFailures).toBe(2);
    expect(sprites.inCooldown).toBe(true);
    expect(sprites.cooldownUntil).not.toBeNull();
    expect(sprites.status).toBe("cooldown");

    // Route Preview routes around the cooled-down Provider at once.
    const previewDuringCooldown = await t.query(api.routing.getRoutePreview, {
      ownerSecret,
    });
    expect(previewDuringCooldown.providerId).toBe("instabox");
    expect(previewDuringCooldown.candidates.map((c) => c.providerId)).toEqual([
      "instabox",
    ]);

    // The operator reset restores it to the head of the chain.
    await t.mutation(internal.providers.internalResetProviderCooldown, {
      providerId: "sprites",
    });
    const previewAfterReset = await t.query(api.routing.getRoutePreview, {
      ownerSecret,
    });
    expect(previewAfterReset.providerId).toBe("sprites");
  });

  it("routes to Archil, fails over on an injected fault at $0, and cools it down after two infra failures", async () => {
    const archilMock = createMockProviderAdapter("archil", {
      configured: true,
    });
    const instaboxMock = createMockProviderAdapter("instabox", {
      configured: true,
    });
    setProviderRegistryForTests(
      createMockProviderRegistry({
        adapters: {
          archil: archilMock.adapter,
          instabox: instaboxMock.adapter,
        },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const ownerSecret = "archil-routing-owner-secret-22";

    await t.mutation(api.routing.updateRoutingPolicy, {
      strategy: "failover_chain",
      chain: ["archil", "instabox"],
      quickFallbackMs: 2000,
      ownerSecret,
    });
    const preview = await t.query(api.routing.getRoutePreview, { ownerSecret });
    expect(preview.providerId).toBe("archil");
    expect(preview.candidates.map((c) => c.providerId)).toEqual([
      "archil",
      "instabox",
    ]);

    // Pinned to Archil, the Run is placed there.
    const pinnedRunId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      providerId: "archil",
      runtime: "bash",
      ownerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const pinned = await t.query(api.runs.getRunDetail, {
      runId: pinnedRunId,
      ownerSecret,
    });
    expect(pinned?.run.status).toBe("succeeded");
    expect(pinned?.run.selectedProvider).toBe("archil");
    expect(pinned?.attempts).toMatchObject([
      { providerId: "archil", failureClass: null },
    ]);
    expect(archilMock.createCalls).toBe(1);

    // $0 pre-call guarantee: an injected boot fault fails the Attempt over
    // without adapter.create ever being called.
    await t.mutation(api.providers.toggleProviderFault, {
      providerId: "archil",
      faultMode: "forceBootError",
      ownerSecret,
    });
    const failoverRunId = await t.mutation(api.runs.submitRun, {
      command: "uname -a",
      runtime: "bash",
      ownerSecret,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    expect(archilMock.createCalls).toBe(1);
    const failover = await t.query(api.runs.getRunDetail, {
      runId: failoverRunId,
      ownerSecret,
    });
    expect(failover?.run.status).toBe("succeeded");
    expect(failover?.run.selectedProvider).toBe("instabox");
    expect(failover?.attempts).toMatchObject([
      { providerId: "archil", failureClass: "infra", costUsd: 0 },
      { providerId: "instabox", failureClass: null },
    ]);
    expect(instaboxMock.createCalls).toBe(1);

    // A workspace's injected fault never degrades the shared Provider.
    const afterFault = await t.query(api.providers.listProviders, {
      ownerSecret,
    });
    const archilAfterFault = afterFault.find((p) => p.providerId === "archil")!;
    expect(archilAfterFault.consecutiveInfraFailures).toBe(0);
    expect(archilAfterFault.inCooldown).toBe(false);
    expect(archilAfterFault.status).toBe("healthy");

    // Two real infra failures from the Provider put it into Cooldown.
    const archilDescriptor = PROVIDER_CATALOG.find((p) => p.id === "archil")!;
    setProviderRegistryForTests(
      createMockProviderRegistry({
        adapters: {
          archil: {
            descriptor: archilDescriptor,
            configured: () => true,
            async create() {
              throw new ProviderAdapterError(
                "archil",
                "infra",
                "Simulated Archil capacity 503",
                503,
              );
            },
            async killByRef() {},
          },
          instabox: instaboxMock.adapter,
        },
      }),
    );
    // Each failing Run spends 2 Attempts of a visitor's 5/min bucket, so a
    // second visitor submits these.
    const secondOwnerSecret = "archil-routing-owner-secret-22-second";
    for (let i = 0; i < 2; i += 1) {
      await t.mutation(api.runs.submitRun, {
        command: "uname -a",
        providerId: "archil",
        runtime: "bash",
        ownerSecret: secondOwnerSecret,
      });
      vi.advanceTimersByTime(100);
      await t.finishInProgressScheduledFunctions();
    }

    const inCooldown = await t.query(api.providers.listProviders, {
      ownerSecret,
    });
    const archil = inCooldown.find((p) => p.providerId === "archil")!;
    expect(archil.consecutiveInfraFailures).toBe(2);
    expect(archil.inCooldown).toBe(true);
    expect(archil.cooldownUntil).not.toBeNull();
    expect(archil.status).toBe("cooldown");

    // Route Preview routes around the cooled-down Provider at once.
    const previewDuringCooldown = await t.query(api.routing.getRoutePreview, {
      ownerSecret,
    });
    expect(previewDuringCooldown.providerId).toBe("instabox");
    expect(previewDuringCooldown.candidates.map((c) => c.providerId)).toEqual([
      "instabox",
    ]);

    // The operator reset restores it to the head of the chain.
    await t.mutation(internal.providers.internalResetProviderCooldown, {
      providerId: "archil",
    });
    const previewAfterReset = await t.query(api.routing.getRoutePreview, {
      ownerSecret,
    });
    expect(previewAfterReset.providerId).toBe("archil");
  });
});
