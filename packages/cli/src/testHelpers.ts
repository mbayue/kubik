import {
  KubikError,
  PROVIDER_CATALOG,
  type CloseAllResult,
  type KillRunResult,
  type KubikClient,
  type Plan,
  type PlanOptions,
  type ProviderId,
  type ProviderInfo,
  type RaceCreated,
  type RaceDetail,
  type RaceOptions,
  type RoutePreview,
  type RoutePreviewOptions,
  type RunDetail,
  type RunOptions,
  type RunSubmitted,
  type SessionInfo,
} from "@kubik-dev/sdk";
import type { CliEnvMap } from "./config.js";
import type { CliIo, CliSignal, CliSignalRegistrar } from "./output.js";

/** In-memory `CliIo` that captures output and lets tests fire signals deterministically. */
export interface MockCliIo extends CliIo {
  stdoutText(): string;
  stderrText(): string;
  stdoutLines(): string[];
  stderrLines(): string[];
  /** Invokes the currently registered signal handler, if any. */
  triggerSignal(signal: CliSignal): void;
}

/** Build a captured `CliIo` backed by memory instead of process stdio. */
export function makeMockCliIo(env: CliEnvMap = {}): MockCliIo {
  let out = "";
  let err = "";
  let signalHandler: ((signal: CliSignal) => void) | null = null;
  const registrar: CliSignalRegistrar = {
    register(handler) {
      signalHandler = handler;
      return () => {
        if (signalHandler === handler) {
          signalHandler = null;
        }
      };
    },
  };
  const lines = (text: string): string[] =>
    text.length > 0 ? text.replace(/\n$/, "").split("\n") : [];
  return {
    stdout: {
      write: (chunk: string) => {
        out += chunk;
        return true;
      },
    },
    stderr: {
      write: (chunk: string) => {
        err += chunk;
        return true;
      },
    },
    stdin: process.stdin,
    isTTY: false,
    env,
    signals: registrar,
    stdoutText: () => out,
    stderrText: () => err,
    stdoutLines: () => lines(out),
    stderrLines: () => lines(err),
    triggerSignal: (signal) => {
      signalHandler?.(signal);
    },
  };
}

/** Build a faithful `ProviderInfo` fixture from the SDK catalog. */
export function makeProviderInfo(
  overrides: Partial<ProviderInfo> = {},
): ProviderInfo {
  const providerId = overrides.providerId ?? "daytona";
  const descriptor =
    PROVIDER_CATALOG.find((item) => item.id === providerId) ??
    PROVIDER_CATALOG[0];
  return {
    _id: `prov_${providerId}`,
    _creationTime: 1_700_000_000_000,
    providerId,
    name: descriptor.name,
    kind: "real",
    status: "healthy",
    billingModel: descriptor.pricing.billingModel,
    hourlyUsd: descriptor.sizeTable.default.hourlyUsd,
    vcpuHourUsd: descriptor.pricing.vcpuHourUsd,
    gbHourUsd: descriptor.pricing.gbHourUsd,
    defaultVcpu: descriptor.sizeTable.default.vcpu,
    defaultMemoryGb: descriptor.sizeTable.default.memoryGb,
    medianBootMs: 420,
    medianExecMs: 85,
    activeLeases: 0,
    consecutiveInfraFailures: 0,
    inCooldown: false,
    cooldownUntil: null,
    faultMode: "none",
    capabilities: [...descriptor.capabilities],
    imageKind: descriptor.imageKind,
    sizeTable: descriptor.sizeTable,
    ...overrides,
  };
}

/** Build a successful terminal `RunDetail` fixture. */
export function makeRunDetail(overrides: Partial<RunDetail> = {}): RunDetail {
  return {
    run: {
      _id: "run_1",
      _creationTime: 1_700_000_000_000,
      source: "sdk",
      visibility: "private",
      command: "echo ok",
      runtime: "bash",
      policyUsed: "fastest",
      pinnedProvider: null,
      selectedProvider: "daytona",
      raceId: null,
      status: "succeeded",
      bootMs: 310,
      execMs: 25,
      costUsd: 0.0001,
      exitCode: 0,
      failureClass: null,
      errorMessage: null,
      cancelRequestedAt: null,
      ttlDeadlineAt: 1_700_000_060_000,
      createdAt: 1_700_000_000_000,
      completedAt: 1_700_000_000_335,
    },
    attempts: [
      {
        _id: "att_1",
        _creationTime: 1_700_000_000_000,
        runId: "run_1",
        attemptNumber: 1,
        providerId: "daytona",
        status: "succeeded",
        bootMs: 310,
        execMs: 25,
        costUsd: 0.0001,
        exitCode: 0,
        failureClass: null,
        errorMessage: null,
        sandboxRef: "dt_sb_1",
        startedAt: 1_700_000_000_000,
        completedAt: 1_700_000_000_335,
      },
    ],
    logs: [
      {
        _id: "log_1",
        _creationTime: 1_700_000_000_315,
        runId: "run_1",
        attemptId: "att_1",
        seq: 1,
        stream: "stdout",
        text: "ok\n",
        ts: 1_700_000_000_315,
      },
    ],
    leases: [],
    nextAfterSeq: 1,
    ...overrides,
  };
}

/** Build an `ok: true` Plan fixture. */
export function makePlan(overrides: Partial<Plan> = {}): Plan {
  return {
    ok: true,
    reason: "ok",
    message: "Lowest rolling latency",
    kind: "run",
    strategy: "fastest",
    placement: {
      providerId: "daytona",
      providerName: "Daytona",
      estimatedCostUsd: 0.0005,
      expectedBootMs: 420,
      expectedTotalMs: 505,
    },
    fallbacks: [],
    estimatedCostUsd: 0.0005,
    quickFallbackMs: null,
    walk: [
      {
        providerId: "daytona",
        providerName: "Daytona",
        verdict: "eligible",
      },
    ],
    ...overrides,
  };
}

/** Build a completed two-lane `RaceDetail` fixture. */
export function makeRaceDetail(
  overrides: Partial<RaceDetail> = {},
): RaceDetail {
  const laneRun = (runId: string, providerId: ProviderId) =>
    makeRunDetail({
      run: {
        ...makeRunDetail().run,
        _id: runId,
        selectedProvider: providerId,
        raceId: "race_1",
      },
    }).run;
  return {
    race: {
      _id: "race_1",
      _creationTime: 1_700_000_000_000,
      source: "sdk",
      command: "uname -a",
      runtime: "bash",
      presetId: null,
      providerIds: ["daytona", "instabox"],
      runIds: ["run_lane_1", "run_lane_2"],
      createdAt: 1_700_000_000_000,
    },
    status: "completed",
    fastestRunId: "run_lane_2",
    fastestProviderId: "instabox",
    cheapestRunId: "run_lane_2",
    cheapestProviderId: "instabox",
    completedCount: 2,
    totalCount: 2,
    lanes: [
      {
        run: laneRun("run_lane_1", "daytona"),
        attempts: [],
        logs: [],
        leases: [],
      },
      {
        run: laneRun("run_lane_2", "instabox"),
        attempts: [],
        logs: [],
        leases: [],
      },
    ],
    ...overrides,
  };
}

/** Override hooks for `makeMockKubikClient`; unset hooks get faithful defaults. */
export interface MockKubikClientOverrides {
  providers?: (opts?: { signal?: AbortSignal }) => Promise<ProviderInfo[]>;
  routePreview?: (opts?: RoutePreviewOptions) => Promise<RoutePreview>;
  plan?: (opts?: PlanOptions) => Promise<Plan>;
  run?: (opts: RunOptions) => Promise<RunSubmitted | RunDetail>;
  getRun?: (
    runId: string,
    opts?: { afterSeq?: number; signal?: AbortSignal },
  ) => Promise<RunDetail>;
  kill?: (
    runId: string,
    opts?: { signal?: AbortSignal },
  ) => Promise<KillRunResult>;
  race?: (opts: RaceOptions) => Promise<RaceCreated>;
  getRace?: (
    raceId: string,
    opts?: { signal?: AbortSignal },
  ) => Promise<RaceDetail>;
  closeAll?: () => Promise<CloseAllResult>;
}

/**
 * Build a lightweight mocked `KubikClient` for CLI command tests. Session namespace
 * members throw `not_found` style errors unless a Ticket 03 test overrides them.
 */
export function makeMockKubikClient(
  overrides: MockKubikClientOverrides = {},
): KubikClient {
  function runFn(opts: RunOptions & { wait: false }): Promise<RunSubmitted>;
  function runFn(opts: RunOptions & { wait?: true }): Promise<RunDetail>;
  function runFn(opts: RunOptions): Promise<RunSubmitted | RunDetail>;
  async function runFn(opts: RunOptions): Promise<RunSubmitted | RunDetail> {
    if (overrides.run) {
      return await overrides.run(opts);
    }
    if (opts.wait === false) {
      return { runId: "run_1", status: "queued", deduplicated: false };
    }
    return makeRunDetail();
  }

  const sessionNotFound = (kind: string): never => {
    throw new KubikError(
      404,
      "not_found",
      `makeMockKubikClient: sessions.${kind} is not implemented; override it in the test`,
      false,
    );
  };

  return {
    providers: async (opts) =>
      overrides.providers
        ? await overrides.providers(opts)
        : [makeProviderInfo()],
    routePreview: async (opts) =>
      overrides.routePreview
        ? await overrides.routePreview(opts)
        : {
            providerId: "daytona",
            providerName: "Daytona",
            strategy: opts?.policy ?? "fastest",
            estimatedCostUsd: 0.0005,
            expectedBootMs: 420,
            expectedTotalMs: 505,
            quickFallbackMs: null,
            candidates: [],
            reason: "Lowest rolling median boot + exec",
          },
    plan: async (opts) =>
      overrides.plan ? await overrides.plan(opts) : makePlan(),
    run: runFn,
    getRun: async (runId, opts) =>
      overrides.getRun ? await overrides.getRun(runId, opts) : makeRunDetail(),
    kill: async (runId, opts) =>
      overrides.kill
        ? await overrides.kill(runId, opts)
        : { runId, status: "killed", alreadyTerminal: false },
    race: async (opts) =>
      overrides.race
        ? await overrides.race(opts)
        : {
            raceId: "race_1",
            runIds: opts.providers.map((_, i) => `run_lane_${i + 1}`),
            deduplicated: false,
          },
    getRace: async (raceId, opts) =>
      overrides.getRace
        ? await overrides.getRace(raceId, opts)
        : makeRaceDetail({ race: { ...makeRaceDetail().race, _id: raceId } }),
    sessions: {
      create: async () => sessionNotFound("create"),
      get: async () => sessionNotFound("get"),
      attach: async () => sessionNotFound("attach"),
      list: async (): Promise<SessionInfo[]> => [],
      close: async (sessionId) => ({
        sessionId,
        status: "closed",
        alreadyTerminal: false,
        costUsd: 0,
        settledCostUsd: 0,
        costSettled: true,
      }),
      kill: async (sessionId) => ({
        sessionId,
        status: "killed",
        alreadyTerminal: false,
        costUsd: 0,
        settledCostUsd: null,
        costSettled: false,
      }),
    },
    closeAll: async () =>
      overrides.closeAll
        ? await overrides.closeAll()
        : { closedSessions: 0, killedRuns: 0, errors: [] },
    [Symbol.asyncDispose]: async () => {},
  };
}
