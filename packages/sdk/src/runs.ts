import { pollUntilTerminal, type PollConfig } from "./polling.js";
import { buildByokHeaders } from "./sessions.js";
import type { SessionsNamespace } from "./sessionTypes.js";
import { withAfterSeq, type KubikTransport } from "./transport.js";
import type {
  CloseAllResult,
  KillRunResult,
  PendingCleanupInfo,
  Plan,
  PlanOptions,
  ProviderInfo,
  RaceCreated,
  RaceDetail,
  RaceOptions,
  RoutePreview,
  RoutePreviewOptions,
  RunDetail,
  RunLogEntry,
  RunOptions,
  RunStatus,
  RunSubmitted,
  WaitForPendingCleanupsOptions,
} from "./types.js";

/** Provider discovery, route previews, ephemeral runs, and side-by-side races. */
export interface RunsOperations {
  providers(opts?: { signal?: AbortSignal }): Promise<ProviderInfo[]>;
  routePreview(opts?: RoutePreviewOptions): Promise<RoutePreview>;
  plan(opts?: PlanOptions): Promise<Plan>;
  run(opts: RunOptions & { wait: false }): Promise<RunSubmitted>;
  run(opts: RunOptions & { wait?: true }): Promise<RunDetail>;
  run(opts: RunOptions): Promise<RunSubmitted | RunDetail>;
  getRun(
    runId: string,
    opts?: { afterSeq?: number; signal?: AbortSignal },
  ): Promise<RunDetail>;
  kill(runId: string, opts?: { signal?: AbortSignal }): Promise<KillRunResult>;
  race(opts: RaceOptions): Promise<RaceCreated>;
  getRace(raceId: string, opts?: { signal?: AbortSignal }): Promise<RaceDetail>;
}

/** Unified client interface returned by remote, standalone, and default Kubik clients. */
export interface KubikClient extends RunsOperations {
  readonly sessions: SessionsNamespace;
  closeAll(opts?: { signal?: AbortSignal }): Promise<CloseAllResult>;
  /**
   * Waits for background failed-create cleanups (including detached late-create
   * deletes) to settle within `opts.timeoutMs` or until `opts.signal` aborts.
   * Returns redacted descriptors for any cleanups still pending or unconfirmed.
   *
   * Note on drain semantics: `closeAll()` drains already-settled `"incomplete"`
   * entries once into `CloseAllResult.pendingCleanups`, so a subsequent
   * `waitForPendingCleanups()` will not return those earlier `"incomplete"`
   * entries again. Combine `closed.pendingCleanups.filter((c) => c.status === "incomplete")`
   * with the returned list to report every leftover.
   *
   * Remote clients resolve immediately with an empty list.
   */
  waitForPendingCleanups(
    opts?: WaitForPendingCleanupsOptions,
  ): Promise<PendingCleanupInfo[]>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** Internal lifecycle hooks for tracking in-flight awaited runs across `closeAll()`. */
export interface RunLifecycleTracker {
  trackRun(runId: string): void;
  untrackRun(runId: string): void;
}

function isTerminalRunStatus(status: RunStatus): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "killed" ||
    status === "timed_out"
  );
}

/** Builds the ephemeral run, race, and routing operations backed by KubikTransport. */
export function createRunsOperations(
  transport: KubikTransport,
  pollConfig: PollConfig,
  lifecycle?: RunLifecycleTracker,
): RunsOperations {
  async function providers(opts?: {
    signal?: AbortSignal;
  }): Promise<ProviderInfo[]> {
    const res = await transport.requestJson<{ providers: ProviderInfo[] }>(
      "GET",
      "/v1/providers",
      { signal: opts?.signal },
    );
    return res.providers;
  }

  async function routePreview(
    opts: RoutePreviewOptions = {},
  ): Promise<RoutePreview> {
    const { signal, size, ...rest } = opts;
    const body = {
      ...rest,
      ...(size !== undefined ? { size } : {}),
    };
    return await transport.requestJson<RoutePreview>(
      "POST",
      "/v1/route-preview",
      { body, signal, retrySafe: true },
    );
  }

  async function plan(opts: PlanOptions = {}): Promise<Plan> {
    const { signal, byok, ...rest } = opts;
    const kind = rest.kind ?? "run";
    return await transport.requestJson<Plan>("POST", "/v1/plan", {
      body: { ...rest, kind },
      headers: kind === "session" ? buildByokHeaders(byok) : undefined,
      signal,
      retrySafe: true,
    });
  }

  async function fetchRunDetail(
    runId: string,
    opts?: { afterSeq?: number; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<RunDetail> {
    const path = withAfterSeq(
      `/v1/runs/${encodeURIComponent(runId)}`,
      opts?.afterSeq,
    );
    return await transport.requestJson<RunDetail>("GET", path, {
      timeoutMs: opts?.timeoutMs,
      signal: opts?.signal,
    });
  }

  async function getRun(
    runId: string,
    opts?: { afterSeq?: number; signal?: AbortSignal },
  ): Promise<RunDetail> {
    return await fetchRunDetail(runId, opts);
  }

  function run(opts: RunOptions & { wait: false }): Promise<RunSubmitted>;
  function run(opts: RunOptions & { wait?: true }): Promise<RunDetail>;
  function run(opts: RunOptions): Promise<RunSubmitted | RunDetail>;
  async function run(opts: RunOptions): Promise<RunSubmitted | RunDetail> {
    const submitted = await transport.requestJson<RunSubmitted>(
      "POST",
      "/v1/runs",
      {
        body: {
          command: opts.command,
          runtime: opts.runtime,
          provider: opts.provider,
          policy: opts.policy,
          ...(opts.size !== undefined ? { size: opts.size } : {}),
          ...(opts.require !== undefined ? { require: opts.require } : {}),
          timeoutSeconds: opts.timeoutSeconds,
          visibility: opts.visibility,
          wait: false,
        },
        idempotencyKey: opts.idempotencyKey,
        signal: opts.signal,
      },
    );

    if (opts.wait === false) {
      return submitted;
    }

    lifecycle?.trackRun(submitted.runId);
    try {
      return await pollUntilTerminal<RunLogEntry, RunDetail>({
        fetchPage: (afterSeq, timeoutMs) =>
          fetchRunDetail(submitted.runId, {
            afterSeq,
            timeoutMs,
            signal: opts.signal,
          }),
        isTerminal: (detail) => isTerminalRunStatus(detail.run.status),
        timeoutMs: opts.waitTimeoutMs ?? pollConfig.defaultWaitTimeoutMs,
        pollIntervalMs: pollConfig.pollIntervalMs,
        defaultRequestTimeoutMs: pollConfig.defaultRequestTimeoutMs,
        timeoutMessage: "Timed out waiting for Kubik run completion",
        signal: opts.signal,
        onStdout: opts.onStdout,
        onStderr: opts.onStderr,
      });
    } finally {
      lifecycle?.untrackRun(submitted.runId);
    }
  }

  async function kill(
    runId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<KillRunResult> {
    const res = await transport.requestJson<KillRunResult>(
      "POST",
      `/v1/runs/${encodeURIComponent(runId)}/kill`,
      { signal: opts?.signal, retrySafe: true },
    );
    lifecycle?.untrackRun(runId);
    return res;
  }

  async function race(opts: RaceOptions): Promise<RaceCreated> {
    return await transport.requestJson<RaceCreated>("POST", "/v1/races", {
      body: {
        command: opts.command,
        runtime: opts.runtime,
        providers: opts.providers,
        ...(opts.size !== undefined ? { size: opts.size } : {}),
        ...(opts.require !== undefined ? { require: opts.require } : {}),
        presetId: opts.presetId,
        timeoutSeconds: opts.timeoutSeconds,
        visibility: opts.visibility,
      },
      idempotencyKey: opts.idempotencyKey,
      signal: opts.signal,
    });
  }

  async function getRace(
    raceId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<RaceDetail> {
    return await transport.requestJson<RaceDetail>(
      "GET",
      `/v1/races/${encodeURIComponent(raceId)}`,
      { signal: opts?.signal },
    );
  }

  return {
    providers,
    routePreview,
    plan,
    run,
    getRun,
    kill,
    race,
    getRace,
  };
}
