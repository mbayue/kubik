import {
  BYOK_REQUIRES_COMPLETE_PROVIDER_MESSAGE,
  BYOK_RUN_REQUIRES_WAIT_MESSAGE,
  buildByokHeaders,
  normalizeByokCredentials,
  validateByokCredentials,
  type ByokCredentials,
} from "./byok.js";
import { KubikError } from "./errors.js";
import { pollUntilTerminal, type PollConfig } from "./polling.js";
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

/** Sandbox boot allowance for a BYOK Run, matching `sessions.create()`. */
const BYOK_RUN_BOOT_TIMEOUT_MS = 90_000;
const BYOK_RUN_OVERHEAD_SECONDS = 15;
/** Server default when `timeoutSeconds` is omitted. */
const DEFAULT_RUN_TIMEOUT_SECONDS = 30;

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

  function buildRunByokHeaders(byok: ByokCredentials): Record<string, string> {
    // Validate before normalizing so explicitly empty fields still count toward partial sets.
    const validation = validateByokCredentials(byok);
    if (!validation.ok) {
      throw new KubikError(400, "bad_request", validation.message, false);
    }
    if (validation.configuredProviders.length === 0) {
      throw new KubikError(
        400,
        "bad_request",
        BYOK_REQUIRES_COMPLETE_PROVIDER_MESSAGE,
        false,
      );
    }
    return buildByokHeaders(normalizeByokCredentials(byok));
  }

  async function plan(opts: PlanOptions = {}): Promise<Plan> {
    const { signal, byok, ...rest } = opts;
    const kind = rest.kind ?? "run";
    const headers =
      kind === "run" && byok !== undefined
        ? buildRunByokHeaders(byok)
        : kind === "session"
          ? buildByokHeaders(byok)
          : undefined;
    return await transport.requestJson<Plan>("POST", "/v1/plan", {
      body: { ...rest, kind },
      headers,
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
    if (opts.byok !== undefined) {
      if (opts.wait === false) {
        throw new KubikError(
          400,
          "bad_request",
          BYOK_RUN_REQUIRES_WAIT_MESSAGE,
          false,
        );
      }
      return await runWithByok(opts, buildRunByokHeaders(opts.byok));
    }
    const submitted = await transport.requestJson<RunSubmitted>(
      "POST",
      "/v1/runs",
      {
        body: { ...runRequestBody(opts), wait: false },
        idempotencyKey: opts.idempotencyKey,
        signal: opts.signal,
      },
    );

    if (opts.wait === false) {
      return submitted;
    }
    return await waitForRun(
      submitted.runId,
      opts,
      opts.waitTimeoutMs ?? pollConfig.defaultWaitTimeoutMs,
    );
  }

  function runRequestBody(opts: RunOptions): Record<string, unknown> {
    return {
      command: opts.command,
      runtime: opts.runtime,
      provider: opts.provider,
      policy: opts.policy,
      ...(opts.size !== undefined ? { size: opts.size } : {}),
      ...(opts.require !== undefined ? { require: opts.require } : {}),
      timeoutSeconds: opts.timeoutSeconds,
      visibility: opts.visibility,
    };
  }

  /**
   * Submits a BYOK Run. The server executes it inside this request because it
   * never stores the credentials, so the request itself waits for completion.
   */
  async function runWithByok(
    opts: RunOptions,
    byokHeaders: Record<string, string>,
  ): Promise<RunDetail> {
    const commandSeconds =
      opts.timeoutSeconds !== undefined && opts.timeoutSeconds > 0
        ? opts.timeoutSeconds
        : DEFAULT_RUN_TIMEOUT_SECONDS;
    const timeoutMs =
      opts.waitTimeoutMs !== undefined
        ? Math.max(1, opts.waitTimeoutMs)
        : Math.max(
            transport.defaultRequestTimeoutMs,
            pollConfig.defaultWaitTimeoutMs,
            BYOK_RUN_BOOT_TIMEOUT_MS +
              (commandSeconds + BYOK_RUN_OVERHEAD_SECONDS) * 1000,
          );
    const deadline = Date.now() + timeoutMs;
    const response = await transport.requestJson<RunDetail | RunSubmitted>(
      "POST",
      "/v1/runs",
      {
        body: { ...runRequestBody(opts), wait: true },
        headers: byokHeaders,
        idempotencyKey: opts.idempotencyKey,
        signal: opts.signal,
        timeoutMs,
      },
    );
    // The response is the first page: a finished Run returns at once, while a
    // retry of a Run that is still executing keeps polling.
    const firstPage = "run" in response ? response : undefined;
    const detail = await waitForRun(
      "run" in response ? response.run._id : response.runId,
      opts,
      Math.max(0, deadline - Date.now()),
      firstPage,
    );
    return response.deduplicated === undefined
      ? detail
      : { ...detail, deduplicated: response.deduplicated };
  }

  /** Polls a Run to completion, streaming logs. `firstPage` replaces the first request. */
  async function waitForRun(
    runId: string,
    opts: RunOptions,
    timeoutMs: number,
    firstPage?: RunDetail,
  ): Promise<RunDetail> {
    let pendingPage = firstPage;
    lifecycle?.trackRun(runId);
    try {
      return await pollUntilTerminal<RunLogEntry, RunDetail>({
        fetchPage: async (afterSeq, requestTimeoutMs) => {
          if (pendingPage) {
            const page = pendingPage;
            pendingPage = undefined;
            return page;
          }
          return await fetchRunDetail(runId, {
            afterSeq,
            timeoutMs: requestTimeoutMs,
            signal: opts.signal,
          });
        },
        isTerminal: (detail) => isTerminalRunStatus(detail.run.status),
        timeoutMs,
        pollIntervalMs: pollConfig.pollIntervalMs,
        defaultRequestTimeoutMs: pollConfig.defaultRequestTimeoutMs,
        timeoutMessage: "Timed out waiting for Kubik run completion",
        signal: opts.signal,
        onStdout: opts.onStdout,
        onStderr: opts.onStderr,
      });
    } finally {
      lifecycle?.untrackRun(runId);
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
