import { pollUntilTerminal, type PollConfig } from "./polling.ts";
import type { SessionsNamespace } from "./sessionTypes.ts";
import { withAfterSeq, type KubikTransport } from "./transport.ts";
import type {
  KillRunResult,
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
} from "./types.ts";

/** Provider discovery, route previews, ephemeral runs, and side-by-side races. */
export interface RunsOperations {
  providers(): Promise<ProviderInfo[]>;
  routePreview(opts?: RoutePreviewOptions): Promise<RoutePreview>;
  run(opts: RunOptions & { wait: false }): Promise<RunSubmitted>;
  run(opts: RunOptions & { wait?: true }): Promise<RunDetail>;
  run(opts: RunOptions): Promise<RunSubmitted | RunDetail>;
  getRun(runId: string, opts?: { afterSeq?: number }): Promise<RunDetail>;
  kill(runId: string): Promise<KillRunResult>;
  race(opts: RaceOptions): Promise<RaceCreated>;
  getRace(raceId: string): Promise<RaceDetail>;
}

/** Unified client interface returned by remote, standalone, and default Kubik clients. */
export interface KubikClient extends RunsOperations {
  readonly sessions: SessionsNamespace;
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
): RunsOperations {
  async function providers(): Promise<ProviderInfo[]> {
    const res = await transport.requestJson<{ providers: ProviderInfo[] }>(
      "GET",
      "/v1/providers",
    );
    return res.providers;
  }

  async function routePreview(
    opts: RoutePreviewOptions = {},
  ): Promise<RoutePreview> {
    return await transport.requestJson<RoutePreview>(
      "POST",
      "/v1/route-preview",
      { body: opts },
    );
  }

  async function fetchRunDetail(
    runId: string,
    opts?: { afterSeq?: number; timeoutMs?: number },
  ): Promise<RunDetail> {
    const path = withAfterSeq(
      `/v1/runs/${encodeURIComponent(runId)}`,
      opts?.afterSeq,
    );
    return await transport.requestJson<RunDetail>("GET", path, {
      timeoutMs: opts?.timeoutMs,
    });
  }

  async function getRun(
    runId: string,
    opts?: { afterSeq?: number },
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
          timeoutSeconds: opts.timeoutSeconds,
          visibility: opts.visibility,
          wait: false,
        },
        idempotencyKey: opts.idempotencyKey,
      },
    );

    if (opts.wait === false) {
      return submitted;
    }

    return await pollUntilTerminal<RunLogEntry, RunDetail>({
      fetchPage: (afterSeq, timeoutMs) =>
        fetchRunDetail(submitted.runId, { afterSeq, timeoutMs }),
      isTerminal: (detail) => isTerminalRunStatus(detail.run.status),
      timeoutMs: opts.waitTimeoutMs ?? pollConfig.defaultWaitTimeoutMs,
      pollIntervalMs: pollConfig.pollIntervalMs,
      defaultRequestTimeoutMs: pollConfig.defaultRequestTimeoutMs,
      timeoutMessage: "Timed out waiting for Kubik run completion",
      onStdout: opts.onStdout,
      onStderr: opts.onStderr,
    });
  }

  async function kill(runId: string): Promise<KillRunResult> {
    return await transport.requestJson<KillRunResult>(
      "POST",
      `/v1/runs/${encodeURIComponent(runId)}/kill`,
    );
  }

  async function race(opts: RaceOptions): Promise<RaceCreated> {
    return await transport.requestJson<RaceCreated>("POST", "/v1/races", {
      body: {
        command: opts.command,
        runtime: opts.runtime,
        providers: opts.providers,
        presetId: opts.presetId,
        timeoutSeconds: opts.timeoutSeconds,
        visibility: opts.visibility,
      },
      idempotencyKey: opts.idempotencyKey,
    });
  }

  async function getRace(raceId: string): Promise<RaceDetail> {
    return await transport.requestJson<RaceDetail>(
      "GET",
      `/v1/races/${encodeURIComponent(raceId)}`,
    );
  }

  return {
    providers,
    routePreview,
    run,
    getRun,
    kill,
    race,
    getRace,
  };
}
