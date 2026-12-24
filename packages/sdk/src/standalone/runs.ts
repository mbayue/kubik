import { createAbortError, KubikError, throwIfAborted } from "../errors.js";
import {
  estimateRunCostUsd,
  ProviderAdapterError,
  type FailureClass,
  type ProviderId,
  type SandboxHandle,
} from "../providers/adapter.js";
import { raceCreateWithDeadline } from "../providers/deadline.js";
import {
  computePlan,
  computeRoutePreview,
  findCapabilitiesUnsupported,
  findSizeUnsupported,
  resolveProviderSizeEntry,
  sameSize,
  toResources,
  type RoutePreviewResult,
} from "../routing/engine.js";
import type { RunsOperations } from "../runs.js";
import type {
  AttemptInfo,
  KillRunResult,
  Plan,
  PlanOptions,
  ProviderInfo,
  RaceCreated,
  RaceDetail,
  RaceLaneDetail,
  RaceOptions,
  RaceStatus,
  RoutePreview,
  RoutePreviewOptions,
  RunDetail,
  RunInfo,
  RunLogEntry,
  RunOptions,
  RunSubmitted,
  SandboxLeaseInfo,
} from "../types.js";
import {
  assertValidCapabilities,
  assertValidSandboxSize,
  capabilitiesUnsupportedError,
  isTerminalRunStatus,
  MAX_STORED_LOGS,
  sizeUnsupportedError,
  type StandaloneState,
  type StoredRun,
} from "./state.js";

/** Longest Session TTL a standalone client allows. */
const STANDALONE_SESSION_MAX_TTL_SECONDS = 86_400;
const DEFAULT_TIMEOUT_SECONDS = 30;
const MIN_TIMEOUT_SECONDS = 5;
const MAX_TIMEOUT_SECONDS = 60;

function clampRunTimeoutSeconds(raw?: number): number {
  if (raw === undefined || !Number.isFinite(raw)) {
    return DEFAULT_TIMEOUT_SECONDS;
  }
  return Math.min(
    MAX_TIMEOUT_SECONDS,
    Math.max(MIN_TIMEOUT_SECONDS, Math.round(raw)),
  );
}

function appendRunLog(
  stored: StoredRun,
  stream: RunLogEntry["stream"],
  text: string,
  attemptId: string | null,
): void {
  const seq = stored.nextSeq;
  stored.nextSeq += 1;
  const now = Date.now();
  stored.logs.push({
    _id: `${stored.run._id}_log_${seq}`,
    _creationTime: now,
    runId: stored.run._id,
    attemptId,
    seq,
    stream,
    text,
    ts: now,
  });
  if (stored.logs.length > MAX_STORED_LOGS) {
    stored.logs.shift();
  }
}

function buildRunDetail(stored: StoredRun, afterSeq?: number): RunDetail {
  const threshold = afterSeq ?? -1;
  const logs =
    afterSeq !== undefined
      ? stored.logs.filter((entry) => entry.seq > threshold)
      : [...stored.logs];
  return {
    run: { ...stored.run },
    attempts: stored.attempts.map((a) => ({ ...a })),
    logs,
    leases: stored.leases.map((l) => ({ ...l })),
    nextAfterSeq: stored.nextSeq - 1,
  };
}

function compareBySpeed(a: RunInfo, b: RunInfo): number {
  const totalA = a.bootMs + a.execMs;
  const totalB = b.bootMs + b.execMs;
  if (totalA !== totalB) return totalA - totalB;
  if (a.costUsd !== b.costUsd) return a.costUsd - b.costUsd;
  return (a.selectedProvider ?? "").localeCompare(b.selectedProvider ?? "");
}

function compareByCost(a: RunInfo, b: RunInfo): number {
  if (a.costUsd !== b.costUsd) return a.costUsd - b.costUsd;
  const totalA = a.bootMs + a.execMs;
  const totalB = b.bootMs + b.execMs;
  if (totalA !== totalB) return totalA - totalB;
  return (a.selectedProvider ?? "").localeCompare(b.selectedProvider ?? "");
}

/** Creates in-process provider, routing, run, and race operations. */
export function createStandaloneRunsOperations(
  state: StandaloneState,
  defaultWaitTimeoutMs: number,
): RunsOperations {
  async function providers(opts?: {
    signal?: AbortSignal;
  }): Promise<ProviderInfo[]> {
    throwIfAborted(opts?.signal);
    return state.listProviders();
  }

  function computePreview(opts: RoutePreviewOptions = {}): RoutePreviewResult {
    assertValidSandboxSize(opts.size);
    return computeRoutePreview({
      providers: state.routingSnapshots(),
      policy: {
        strategy: opts.policy ?? state.policy.strategy,
        chain: state.policy.chain,
        quickFallbackMs: state.policy.quickFallbackMs,
      },
      pinnedProvider: opts.provider ?? null,
      size: opts.size,
      expectedSeconds: opts.expectedSeconds,
    });
  }

  async function routePreview(
    opts: RoutePreviewOptions = {},
  ): Promise<RoutePreview> {
    throwIfAborted(opts.signal);
    return computePreview(opts);
  }

  async function plan(opts: PlanOptions = {}): Promise<Plan> {
    throwIfAborted(opts.signal);
    assertValidSandboxSize(opts.size);
    const require = assertValidCapabilities(opts.require);
    const kind = opts.kind ?? "run";
    return computePlan({
      kind,
      providers: state.routingSnapshots(),
      policy: {
        strategy: opts.policy ?? state.policy.strategy,
        chain: state.policy.chain,
        quickFallbackMs: state.policy.quickFallbackMs,
      },
      pinnedProvider: opts.provider ?? null,
      ...(kind === "race" ? { raceProviders: opts.providers ?? [] } : {}),
      size: opts.size,
      image: kind === "session" ? opts.image : undefined,
      require,
      expectedSeconds: opts.expectedSeconds,
      ...(kind === "session"
        ? {
            ttlSeconds: opts.ttlSeconds,
            maxTtlSeconds: STANDALONE_SESSION_MAX_TTL_SECONDS,
          }
        : {}),
    });
  }

  async function executeCandidates(
    stored: StoredRun,
    candidates: ProviderId[],
    quickFallbackMs: number | null,
    timeoutSeconds: number,
    onStdout?: (chunk: string) => void,
    onStderr?: (chunk: string) => void,
  ): Promise<void> {
    const pendingTimeoutKills: Array<Promise<void>> = [];

    try {
      for (let idx = 0; idx < candidates.length; idx++) {
        if (
          stored.run.cancelRequestedAt !== null ||
          isTerminalRunStatus(stored.run.status)
        ) {
          return;
        }

        const providerId = candidates[idx];
        const attemptNumber = idx + 1;
        const hasMoreCandidates = idx < candidates.length - 1;
        const adapter = state.adapters[providerId];
        const fault = state.getFault(providerId);
        const attemptId = `${stored.run._id}_att_${attemptNumber}`;
        const attemptStartedAt = Date.now();
        const resolvedEntry = resolveProviderSizeEntry(
          { providerId, sizeTable: adapter.descriptor.sizeTable },
          stored.run.size,
        );
        const requestedSizeEntry =
          stored.run.size && resolvedEntry ? resolvedEntry : undefined;
        const resources = resolvedEntry
          ? toResources(resolvedEntry)
          : undefined;

        const attempt: AttemptInfo = {
          _id: attemptId,
          _creationTime: attemptStartedAt,
          runId: stored.run._id,
          attemptNumber,
          providerId,
          ...(stored.run.size ? { size: stored.run.size } : {}),
          ...(resources ? { resources } : {}),
          status: "booting",
          bootMs: 0,
          execMs: 0,
          costUsd: 0,
          exitCode: null,
          failureClass: null,
          errorMessage: null,
          sandboxRef: null,
          startedAt: attemptStartedAt,
          completedAt: null,
        };
        stored.attempts.push(attempt);
        stored.run.status = "booting";
        stored.run.selectedProvider = providerId;
        if (resources) {
          stored.run.resources = resources;
        }
        appendRunLog(
          stored,
          "system",
          `Attempt ${attemptNumber}: booting ${adapter.descriptor.name}`,
          attemptId,
        );

        let handle: SandboxHandle | null = null;
        let lease: SandboxLeaseInfo | null = null;
        let bootMs = 0;
        let execStartedAt = 0;
        let shouldFailover = false;

        try {
          handle = await raceCreateWithDeadline({
            providerId,
            providerName: adapter.descriptor.name,
            spec: {
              runId: stored.run._id,
              attemptNumber,
              timeoutSeconds,
              ...(requestedSizeEntry ? { size: requestedSizeEntry } : {}),
              faultMode: fault.faultMode,
              faultSlowBootMs: fault.faultSlowBootMs,
            },
            quickFallbackMs: hasMoreCandidates ? quickFallbackMs : null,
            timeoutLabel: "Boot",
            cancelSignal: stored.cancelController.signal,
            create: (specWithSignal) =>
              adapter.create(specWithSignal, state.credentials),
            onTimeoutKill: (killPromise) => {
              pendingTimeoutKills.push(killPromise);
            },
          });

          bootMs = Math.max(1, Date.now() - attemptStartedAt);
          attempt.bootMs = bootMs;
          attempt.sandboxRef = handle.nativeId;
          stored.activeHandle = handle;

          const now = Date.now();
          lease = {
            _id: `${attemptId}_lease`,
            _creationTime: now,
            ownerKind: "attempt",
            runId: stored.run._id,
            attemptId,
            providerId,
            sandboxRef: handle.nativeId,
            status: "active",
            createdAt: now,
            expiresAt: now + timeoutSeconds * 1000,
            reapedAt: null,
          };
          stored.leases.push(lease);
          state.adjustLeases(providerId, 1);

          if (stored.run.cancelRequestedAt !== null) {
            attempt.status = "killed";
            attempt.completedAt = Date.now();
            stored.run.status = "killed";
            stored.run.completedAt = attempt.completedAt;
            return;
          }

          attempt.status = "running";
          stored.run.status = "running";
          stored.run.bootMs = bootMs;

          execStartedAt = Date.now();
          const execRes = await handle.exec(stored.run.command, {
            timeoutSeconds,
            onStdout: (chunk) => {
              appendRunLog(stored, "stdout", chunk, attemptId);
              onStdout?.(chunk);
            },
            onStderr: (chunk) => {
              appendRunLog(stored, "stderr", chunk, attemptId);
              onStderr?.(chunk);
            },
          });

          if (
            stored.run.cancelRequestedAt !== null ||
            isTerminalRunStatus(stored.run.status)
          ) {
            attempt.status = "killed";
            attempt.completedAt = Date.now();
            return;
          }

          const execMs = Math.max(1, execRes.durationMs);
          const costUsd = estimateRunCostUsd(
            adapter.descriptor,
            bootMs + execMs,
            requestedSizeEntry,
          );
          const isSuccess = execRes.exitCode === 0;
          const completedAt = Date.now();

          attempt.execMs = execMs;
          attempt.costUsd = costUsd;
          attempt.exitCode = execRes.exitCode;
          attempt.status = isSuccess ? "succeeded" : "failed";
          attempt.failureClass = isSuccess ? null : "command";
          attempt.errorMessage = isSuccess
            ? null
            : `Process exited with code ${execRes.exitCode}`;
          attempt.completedAt = completedAt;

          stored.run.execMs = execMs;
          stored.run.costUsd += costUsd;
          stored.run.exitCode = execRes.exitCode;
          stored.run.failureClass = attempt.failureClass;
          stored.run.errorMessage = attempt.errorMessage;
          stored.run.status = attempt.status;
          stored.run.completedAt = completedAt;

          state.recordSuccess(providerId, bootMs, execMs, {
            skipMetrics:
              Boolean(state.credentials?.byokOnly) ||
              fault.faultMode !== "none",
          });
          return;
        } catch (error) {
          const now = Date.now();
          const finalBootMs = bootMs || Math.max(1, now - attemptStartedAt);
          if (stored.run.cancelRequestedAt !== null) {
            attempt.status = "killed";
            attempt.bootMs = finalBootMs;
            attempt.completedAt = now;
            return;
          }

          const failureClass: FailureClass =
            error instanceof ProviderAdapterError
              ? error.failureClass
              : "infra";
          const message =
            error instanceof Error ? error.message : "Sandbox execution failed";
          const ranExec = execStartedAt > 0 && bootMs > 0;
          const measuredExecMs = ranExec ? Math.max(1, now - execStartedAt) : 0;
          const measuredCostUsd = ranExec
            ? estimateRunCostUsd(
                adapter.descriptor,
                finalBootMs + measuredExecMs,
                requestedSizeEntry,
              )
            : 0;

          appendRunLog(stored, "stderr", message, attemptId);

          if (failureClass === "infra") {
            state.recordInfraFailure(providerId, {
              skipCooldown:
                Boolean(state.credentials?.byokOnly) ||
                fault.faultMode !== "none",
            });
          }

          attempt.status = "failed";
          attempt.bootMs = finalBootMs;
          attempt.execMs = measuredExecMs;
          attempt.costUsd = measuredCostUsd;
          attempt.failureClass = failureClass;
          attempt.errorMessage = message;
          attempt.completedAt = now;

          stored.run.bootMs = finalBootMs;
          stored.run.execMs = measuredExecMs;
          stored.run.costUsd += measuredCostUsd;

          shouldFailover =
            failureClass === "infra" &&
            hasMoreCandidates &&
            stored.run.cancelRequestedAt === null;

          if (!shouldFailover && !isTerminalRunStatus(stored.run.status)) {
            stored.run.status = "failed";
            stored.run.failureClass = failureClass;
            stored.run.errorMessage = message;
            stored.run.completedAt = now;
          }
        } finally {
          const shouldKillHere = stored.activeHandle === handle;
          if (shouldKillHere) {
            stored.activeHandle = null;
          }
          if (handle && (shouldKillHere || attempt.sandboxRef === null)) {
            await handle.kill().catch(() => {});
          }
          if (lease && lease.status === "active") {
            state.adjustLeases(providerId, -1);
            lease.status =
              stored.run.cancelRequestedAt !== null ? "killed" : "released";
            appendRunLog(
              stored,
              "system",
              lease.status === "killed" ? "Lease killed" : "Lease released",
              attemptId,
            );
          }
        }

        if (!shouldFailover) {
          break;
        }
      }
    } finally {
      if (pendingTimeoutKills.length > 0) {
        await Promise.allSettled(pendingTimeoutKills);
      }
      if (!isTerminalRunStatus(stored.run.status)) {
        stored.run.status =
          stored.run.cancelRequestedAt !== null ? "killed" : "failed";
        stored.run.completedAt = stored.run.completedAt ?? Date.now();
      }
      stored.resolveCompletion(buildRunDetail(stored));
    }
  }

  function startRun(
    opts: RunOptions,
    raceId: string | null,
  ): { stored: StoredRun; deduplicated: boolean } {
    assertValidSandboxSize(opts.size);
    const require = assertValidCapabilities(opts.require);
    const trimmedKey = opts.idempotencyKey?.trim();
    if (trimmedKey && !raceId) {
      const existingId = state.idempotency.get(`run:${trimmedKey}`);
      const existing = existingId ? state.runs.get(existingId) : undefined;
      if (existing) {
        if (!sameSize(existing.run.size, opts.size)) {
          throw new KubikError(
            409,
            "idempotency_conflict",
            `Idempotency key "${trimmedKey}" was already used with a different size`,
            false,
          );
        }
        return { stored: existing, deduplicated: true };
      }
    }

    const command = opts.command.trim();
    if (!command) {
      throw new KubikError(
        400,
        "bad_request",
        "Command cannot be empty",
        false,
      );
    }

    const snapshots = state.routingSnapshots();
    const sizeUnsupported = findSizeUnsupported({
      pool: snapshots,
      size: opts.size,
      pinned: opts.provider ?? null,
    });
    if (sizeUnsupported) {
      throw sizeUnsupportedError(sizeUnsupported);
    }
    const capabilitiesUnsupported = findCapabilitiesUnsupported({
      pool: snapshots,
      require,
      pinned: opts.provider ?? null,
    });
    if (capabilitiesUnsupported) {
      throw capabilitiesUnsupportedError(capabilitiesUnsupported);
    }

    const preview = computeRoutePreview({
      providers: snapshots,
      policy: {
        strategy: opts.policy ?? state.policy.strategy,
        chain: state.policy.chain,
        quickFallbackMs: state.policy.quickFallbackMs,
      },
      pinnedProvider: opts.provider ?? null,
      size: opts.size,
      require,
      expectedSeconds: opts.timeoutSeconds,
    });
    if (preview.candidates.length === 0) {
      throw new KubikError(503, "no_eligible_provider", preview.reason, true);
    }

    const timeoutSeconds = clampRunTimeoutSeconds(opts.timeoutSeconds);
    const now = Date.now();
    const runId = state.nextId("run");

    let resolveCompletion!: (detail: RunDetail) => void;
    const completionPromise = new Promise<RunDetail>((resolve) => {
      resolveCompletion = resolve;
    });

    const runInfo: RunInfo = {
      _id: runId,
      _creationTime: now,
      source: "sdk",
      ...(opts.visibility ? { visibility: opts.visibility } : {}),
      command,
      runtime: opts.runtime ?? "bash",
      ...(opts.size ? { size: opts.size } : {}),
      ...(preview.resources ? { resources: { ...preview.resources } } : {}),
      policyUsed: opts.provider ? `pinned:${opts.provider}` : preview.strategy,
      pinnedProvider: opts.provider ?? null,
      selectedProvider: preview.providerId,
      raceId,
      isByok: Boolean(state.credentials?.byokOnly),
      status: "queued",
      bootMs: 0,
      execMs: 0,
      costUsd: 0,
      exitCode: null,
      failureClass: null,
      errorMessage: null,
      cancelRequestedAt: null,
      ttlDeadlineAt: now + timeoutSeconds * 1000,
      createdAt: now,
      completedAt: null,
    };

    const stored: StoredRun = {
      run: runInfo,
      attempts: [],
      logs: [],
      leases: [],
      nextSeq: 1,
      activeHandle: null,
      cancelController: new AbortController(),
      completionPromise,
      resolveCompletion,
      inFlightKill: null,
    };

    state.runs.set(runId, stored);
    state.pruneRuns();
    if (trimmedKey && !raceId) {
      state.idempotency.set(`run:${trimmedKey}`, runId);
    }

    const candidates = preview.candidates.map((c) => c.providerId);
    queueMicrotask(() => {
      void executeCandidates(
        stored,
        candidates,
        preview.quickFallbackMs,
        timeoutSeconds,
        opts.onStdout,
        opts.onStderr,
      ).catch(() => {});
    });

    return { stored, deduplicated: false };
  }

  function run(opts: RunOptions & { wait: false }): Promise<RunSubmitted>;
  function run(opts: RunOptions & { wait?: true }): Promise<RunDetail>;
  function run(opts: RunOptions): Promise<RunSubmitted | RunDetail>;
  async function run(opts: RunOptions): Promise<RunSubmitted | RunDetail> {
    throwIfAborted(opts.signal);
    const { stored, deduplicated } = startRun(opts, null);

    if (opts.wait === false) {
      return {
        runId: stored.run._id,
        status: stored.run.status,
        deduplicated,
      };
    }

    const waitMs = Math.max(0, opts.waitTimeoutMs ?? defaultWaitTimeoutMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        stored.completionPromise,
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              new KubikError(
                504,
                "timeout",
                "Timed out waiting for Kubik run completion",
                true,
              ),
            );
          }, waitMs);
          if (opts.signal) {
            onAbort = () => {
              void kill(stored.run._id).catch(() => {});
              reject(createAbortError());
            };
            if (opts.signal.aborted) {
              onAbort();
            } else {
              opts.signal.addEventListener("abort", onAbort, { once: true });
            }
          }
        }),
      ]);
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      if (opts.signal && onAbort) {
        opts.signal.removeEventListener("abort", onAbort);
      }
    }
  }

  async function getRun(
    runId: string,
    opts?: { afterSeq?: number; signal?: AbortSignal },
  ): Promise<RunDetail> {
    throwIfAborted(opts?.signal);
    const stored = state.runs.get(runId);
    if (!stored) {
      throw new KubikError(404, "not_found", "Run not found", false);
    }
    return buildRunDetail(stored, opts?.afterSeq);
  }

  async function kill(
    runId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<KillRunResult> {
    throwIfAborted(opts?.signal);
    const stored = state.runs.get(runId);
    if (!stored) {
      throw new KubikError(404, "not_found", "Run not found", false);
    }
    if (stored.inFlightKill) {
      return await stored.inFlightKill;
    }
    if (isTerminalRunStatus(stored.run.status)) {
      return {
        runId,
        status: stored.run.status,
        alreadyTerminal: true,
      };
    }

    const work = (async (): Promise<KillRunResult> => {
      const killedAt = Date.now();
      stored.run.cancelRequestedAt = killedAt;
      stored.run.status = "killed";
      stored.run.completedAt = stored.run.completedAt ?? killedAt;
      stored.cancelController.abort();
      const handleToKill = stored.activeHandle;
      stored.activeHandle = null;
      await handleToKill?.kill().catch(() => {});
      for (const lease of stored.leases) {
        if (lease.status === "active") {
          lease.status = "killed";
          state.adjustLeases(lease.providerId, -1);
          appendRunLog(
            stored,
            "system",
            "Lease killed",
            lease.attemptId ?? null,
          );
        }
      }
      stored.resolveCompletion(buildRunDetail(stored));
      return {
        runId,
        status: "killed",
        alreadyTerminal: false,
      };
    })();

    stored.inFlightKill = work;
    try {
      return await work;
    } finally {
      stored.inFlightKill = null;
    }
  }

  async function race(opts: RaceOptions): Promise<RaceCreated> {
    throwIfAborted(opts.signal);
    assertValidSandboxSize(opts.size);
    const require = assertValidCapabilities(opts.require);
    const trimmedKey = opts.idempotencyKey?.trim();
    if (trimmedKey) {
      const existingId = state.idempotency.get(`race:${trimmedKey}`);
      const existing = existingId ? state.races.get(existingId) : undefined;
      if (existing) {
        if (!sameSize(existing.race.size, opts.size)) {
          throw new KubikError(
            409,
            "idempotency_conflict",
            `Idempotency key "${trimmedKey}" was already used with a different size`,
            false,
          );
        }
        return {
          raceId: existing.race._id,
          runIds: [...existing.race.runIds],
          deduplicated: true,
        };
      }
    }

    const command = opts.command.trim();
    if (!command) {
      throw new KubikError(
        400,
        "invalid_request",
        "Command cannot be empty",
        false,
      );
    }

    const uniqueProviders = [...new Set(opts.providers)];
    if (uniqueProviders.length < 2 || uniqueProviders.length > 4) {
      throw new KubikError(
        400,
        "invalid_request",
        "Race requires 2 to 4 distinct providers",
        false,
      );
    }

    for (const pid of uniqueProviders) {
      const adapter = state.adapters[pid];
      if (!adapter.configured(state.credentials)) {
        throw new KubikError(
          422,
          "no_provider",
          `Provider "${adapter.descriptor.name}" is not configured`,
          false,
        );
      }
    }

    const unsupportedLane = findSizeUnsupported({
      pool: state.routingSnapshots(),
      size: opts.size,
      pinned: uniqueProviders,
    });
    if (unsupportedLane) {
      throw sizeUnsupportedError(unsupportedLane);
    }
    const unsupportedCapabilityLane = findCapabilitiesUnsupported({
      pool: state.routingSnapshots(),
      require,
      pinned: uniqueProviders,
    });
    if (unsupportedCapabilityLane) {
      throw capabilitiesUnsupportedError(unsupportedCapabilityLane);
    }

    const raceId = state.nextId("race");
    const runIds: string[] = [];
    for (const providerId of uniqueProviders) {
      const { stored } = startRun(
        {
          command,
          runtime: opts.runtime,
          provider: providerId,
          size: opts.size,
          require,
          timeoutSeconds: opts.timeoutSeconds,
          visibility: opts.visibility,
          wait: false,
        },
        raceId,
      );
      runIds.push(stored.run._id);
    }

    const now = Date.now();
    state.races.set(raceId, {
      race: {
        _id: raceId,
        _creationTime: now,
        source: "sdk",
        ...(opts.visibility ? { visibility: opts.visibility } : {}),
        command,
        runtime: opts.runtime ?? "bash",
        ...(opts.size ? { size: opts.size } : {}),
        presetId: opts.presetId ?? null,
        providerIds: uniqueProviders,
        runIds,
        createdAt: now,
      },
    });
    state.pruneRaces();
    if (trimmedKey) {
      state.idempotency.set(`race:${trimmedKey}`, raceId);
    }

    return {
      raceId,
      runIds,
      deduplicated: false,
    };
  }

  async function getRace(
    raceId: string,
    opts?: { signal?: AbortSignal },
  ): Promise<RaceDetail> {
    throwIfAborted(opts?.signal);
    const storedRace = state.races.get(raceId);
    if (!storedRace) {
      throw new KubikError(404, "not_found", "Race not found", false);
    }

    const lanes: RaceLaneDetail[] = [];
    for (const runId of storedRace.race.runIds) {
      const runRecord = state.runs.get(runId);
      if (!runRecord) continue;
      lanes.push({
        run: { ...runRecord.run },
        attempts: runRecord.attempts.map((a) => ({ ...a })),
        logs: [...runRecord.logs],
        leases: runRecord.leases.map((l) => ({ ...l })),
      });
    }

    const childRuns = lanes.map((lane) => lane.run);
    const hasActive = childRuns.some((r) => !isTerminalRunStatus(r.status));
    const succeeded = childRuns.filter((r) => r.status === "succeeded");
    const completedCount = childRuns.filter((r) =>
      isTerminalRunStatus(r.status),
    ).length;

    const status: RaceStatus = hasActive
      ? "running"
      : succeeded.length > 0
        ? "completed"
        : "failed";

    const fastestRun =
      succeeded.length > 0 ? [...succeeded].sort(compareBySpeed)[0] : null;
    const cheapestRun =
      succeeded.length > 0 ? [...succeeded].sort(compareByCost)[0] : null;

    return {
      race: { ...storedRace.race },
      status,
      fastestRunId: fastestRun?._id ?? null,
      fastestProviderId:
        fastestRun?.selectedProvider ?? fastestRun?.pinnedProvider ?? null,
      cheapestRunId: cheapestRun?._id ?? null,
      cheapestProviderId:
        cheapestRun?.selectedProvider ?? cheapestRun?.pinnedProvider ?? null,
      completedCount,
      totalCount: childRuns.length,
      lanes,
    };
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
