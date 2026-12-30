import {
  BYOK_REQUIRES_COMPLETE_PROVIDER_MESSAGE,
  BYOK_RUN_REQUIRES_WAIT_MESSAGE,
  normalizeByokCredentials,
  validateByokCredentials,
} from "../byok.js";
import { createAbortError, KubikError, throwIfAborted } from "../errors.js";
import {
  estimateRunCostUsd,
  ProviderAdapterError,
  settleRunCostUsd,
  type FailureClass,
  type ProviderCredentials,
  type ProviderId,
  type SandboxHandle,
  type TrackPendingCleanup,
} from "../providers/adapter.js";
import { raceCreateWithDeadline } from "../providers/deadline.js";
import {
  createStreamRedactor,
  redactStreamText,
} from "../providers/streamRedactor.js";
import {
  computePlan,
  computeRoutePreview,
  findCapabilitiesUnsupported,
  findSizeUnsupported,
  narrowPoolBySizeAndImage,
  normalizeRequire,
  parseCustomImageRef,
  resolveProviderSizeEntry,
  sameRequire,
  sameSize,
  toResources,
  type RoutePreviewResult,
  type RoutingStrategy,
} from "../routing/engine.js";
import type { RunsOperations } from "../runs.js";
import type { SessionByokCredentials } from "../sessionTypes.js";
import type {
  AttemptInfo,
  KillRunResult,
  Plan,
  PlanKind,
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
  HARD_SESSION_MAX_TTL_SECONDS,
  hasExplicitByokInput,
} from "./sessions.js";
import {
  assertValidCapabilities,
  assertValidSandboxSize,
  capabilitiesUnsupportedError,
  collectStandaloneSecrets,
  isTerminalRunStatus,
  MAX_STORED_LOGS,
  sizeUnsupportedError,
  type StandaloneState,
  type StoredRun,
} from "./state.js";

const VALID_ROUTING_STRATEGIES: readonly RoutingStrategy[] = [
  "fastest",
  "cheapest",
  "failover_chain",
];
const PLAN_KINDS: readonly PlanKind[] = ["run", "race", "session"];

function badRequest(message: string): KubikError {
  return new KubikError(400, "bad_request", message, false);
}

/** Echoes a rejected value in a 400 message, capped at 64 characters. */
function describeInvalid(value: unknown): string {
  const raw =
    typeof value === "string" ? value : (JSON.stringify(value) ?? typeof value);
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ");
  return cleaned.length > 64 ? `${cleaned.slice(0, 61)}...` : cleaned;
}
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

/** Per-request BYOK: strict credentials and the only Providers they may route to. */
interface RequestByok {
  credentials: ProviderCredentials;
  unlocked: ProviderId[];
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

  function isProviderId(value: unknown): value is ProviderId {
    return (
      typeof value === "string" && Object.keys(state.adapters).includes(value)
    );
  }

  /** Validates a plan request with the same 400 `bad_request` rules as `POST /v1/plan`. */
  function assertValidPlanOptions(opts: PlanOptions): {
    kind: PlanKind;
    raceProviders?: ProviderId[];
  } {
    const kind: unknown = opts.kind ?? "run";
    if (
      typeof kind !== "string" ||
      !(PLAN_KINDS as readonly string[]).includes(kind)
    ) {
      throw badRequest(
        `Invalid kind "${describeInvalid(kind)}". Expected one of: run, race, session`,
      );
    }
    const planKind = kind as PlanKind;
    const provider: unknown = opts.provider;
    if (
      provider !== undefined &&
      provider !== null &&
      !isProviderId(provider)
    ) {
      throw badRequest(`Invalid provider "${describeInvalid(provider)}"`);
    }
    let raceProviders: ProviderId[] | undefined;
    if (planKind === "race") {
      const lanes: unknown = opts.providers;
      if (!Array.isArray(lanes)) {
        throw badRequest(
          "providers must be an array of 2 to 4 provider IDs when kind is race",
        );
      }
      raceProviders = [];
      for (const lane of lanes as unknown[]) {
        if (!isProviderId(lane)) {
          throw badRequest(`Invalid provider "${describeInvalid(lane)}"`);
        }
        if (raceProviders.includes(lane)) {
          throw badRequest(
            `Duplicate provider "${lane}" in providers; a race needs 2 to 4 distinct provider IDs`,
          );
        }
        raceProviders.push(lane);
      }
      if (raceProviders.length < 2 || raceProviders.length > 4) {
        throw badRequest(
          "providers must be an array of 2 to 4 distinct provider IDs when kind is race",
        );
      }
    }
    const policy: unknown = opts.policy;
    if (
      policy !== undefined &&
      policy !== null &&
      !(VALID_ROUTING_STRATEGIES as readonly unknown[]).includes(policy)
    ) {
      throw badRequest(`Invalid routing policy "${describeInvalid(policy)}"`);
    }
    if (opts.image !== undefined && opts.image !== null) {
      const parsedImage = parseCustomImageRef(opts.image);
      if (!parsedImage.ok) {
        throw badRequest(parsedImage.message);
      }
      if (planKind !== "session") {
        throw badRequest("image is only supported when kind is session");
      }
    }
    const ttl: unknown = opts.ttlSeconds;
    if (
      ttl !== undefined &&
      ttl !== null &&
      (typeof ttl !== "number" || !Number.isFinite(ttl) || ttl <= 0)
    ) {
      throw badRequest("ttlSeconds must be a positive finite number");
    }
    return { kind: planKind, raceProviders };
  }

  /**
   * Resolves `opts.byok` with the same 400 rules as BYOK headers over HTTP.
   * Returns undefined when the caller supplied none, so client credentials apply.
   */
  function resolveRequestByok(
    byok?: SessionByokCredentials,
  ): RequestByok | undefined {
    if (byok === undefined) return undefined;
    const validation = validateByokCredentials(byok);
    if (!validation.ok) {
      throw badRequest(validation.message);
    }
    if (validation.configuredProviders.length === 0) {
      throw badRequest(BYOK_REQUIRES_COMPLETE_PROVIDER_MESSAGE);
    }
    return {
      credentials: { ...normalizeByokCredentials(byok), byokOnly: true },
      unlocked: validation.configuredProviders,
    };
  }

  async function plan(opts: PlanOptions = {}): Promise<Plan> {
    throwIfAborted(opts.signal);
    const { kind, raceProviders } = assertValidPlanOptions(opts);
    assertValidSandboxSize(opts.size);
    const require = assertValidCapabilities(opts.require);

    // BYOK credentials shape routing for Runs and Sessions, matching `POST /v1/plan`.
    const byok =
      kind === "run" || (kind === "session" && hasExplicitByokInput(opts.byok))
        ? resolveRequestByok(opts.byok)
        : undefined;

    return computePlan({
      kind,
      providers: state.routingSnapshots(byok?.credentials),
      policy: {
        strategy: opts.policy ?? state.policy.strategy,
        chain: state.policy.chain,
        quickFallbackMs: state.policy.quickFallbackMs,
      },
      pinnedProvider: opts.provider ?? null,
      ...(raceProviders ? { raceProviders } : {}),
      size: opts.size,
      image: kind === "session" ? (opts.image ?? undefined) : undefined,
      require,
      expectedSeconds: opts.expectedSeconds,
      ...(byok ? { byokProviders: byok.unlocked, byokOnly: true } : {}),
      ...(kind === "session"
        ? {
            ttlSeconds: opts.ttlSeconds ?? undefined,
            maxTtlSeconds: HARD_SESSION_MAX_TTL_SECONDS,
          }
        : {}),
    });
  }

  /** `credentials` belong to this Run alone and are never written to its record. */
  async function executeCandidates(
    stored: StoredRun,
    credentials: ProviderCredentials | undefined,
    candidates: ProviderId[],
    quickFallbackMs: number | null,
    timeoutSeconds: number,
    onStdout?: (chunk: string) => void,
    onStderr?: (chunk: string) => void,
  ): Promise<void> {
    const pendingTimeoutKills: Array<Promise<void>> = [];
    const runSecrets = collectStandaloneSecrets(credentials, state.env);
    const trackPendingCleanup: TrackPendingCleanup = (cleanup, meta) =>
      state.pendingCleanups.track(cleanup, runSecrets, meta);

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
        // Separate cross-chunk redactors per attempt and stream, so a secret
        // split across consecutive chunks never reaches run logs or callbacks.
        const stdoutRedactor = createStreamRedactor({
          extraSecrets: runSecrets,
        });
        const stderrRedactor = createStreamRedactor({
          extraSecrets: runSecrets,
        });

        try {
          handle = await raceCreateWithDeadline({
            providerId,
            providerName: adapter.descriptor.name,
            spec: {
              runId: stored.run._id,
              runtime: stored.run.runtime,
              attemptNumber,
              timeoutSeconds,
              ...(requestedSizeEntry ? { size: requestedSizeEntry } : {}),
              faultMode: fault.faultMode,
              faultSlowBootMs: fault.faultSlowBootMs,
              trackPendingCleanup,
            },
            quickFallbackMs: hasMoreCandidates ? quickFallbackMs : null,
            timeoutLabel: "Boot",
            cancelSignal: stored.cancelController.signal,
            create: (specWithSignal) =>
              adapter.create(specWithSignal, credentials),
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
            signal: stored.cancelController.signal,
            timeoutSeconds,
            onStdout: (chunk) => {
              const safeChunk = stdoutRedactor.push(chunk);
              if (safeChunk === "") return;
              appendRunLog(stored, "stdout", safeChunk, attemptId);
              onStdout?.(safeChunk);
            },
            onStderr: (chunk) => {
              const safeChunk = stderrRedactor.push(chunk);
              if (safeChunk === "") return;
              appendRunLog(stored, "stderr", safeChunk, attemptId);
              onStderr?.(safeChunk);
            },
          });

          const execMs = Math.max(1, execRes.durationMs);
          const costUsd = await settleRunCostUsd(
            handle,
            estimateRunCostUsd(
              adapter.descriptor,
              bootMs + execMs,
              requestedSizeEntry,
            ),
          );

          if (
            stored.run.cancelRequestedAt !== null ||
            isTerminalRunStatus(stored.run.status)
          ) {
            attempt.status = "killed";
            attempt.execMs = execMs;
            attempt.costUsd = costUsd;
            attempt.completedAt = Date.now();
            return;
          }

          const isSuccess = execRes.exitCode === 0;
          const completedAt = Date.now();

          attempt.execMs = execMs;
          attempt.costUsd = costUsd;
          attempt.exitCode = execRes.exitCode;
          attempt.status = execRes.timedOut
            ? "timed_out"
            : isSuccess
              ? "succeeded"
              : "failed";
          attempt.failureClass = isSuccess ? null : "command";
          attempt.errorMessage = isSuccess
            ? null
            : execRes.timedOut
              ? `Command timed out after ${timeoutSeconds}s`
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
              Boolean(credentials?.byokOnly) || fault.faultMode !== "none",
          });
          return;
        } catch (error) {
          const now = Date.now();
          const finalBootMs = bootMs || Math.max(1, now - attemptStartedAt);

          const failureClass: FailureClass =
            error instanceof ProviderAdapterError
              ? error.failureClass
              : "infra";
          const message = redactStreamText(
            error instanceof Error ? error.message : "Sandbox execution failed",
            { extraSecrets: runSecrets },
          );
          const ranExec = execStartedAt > 0 && bootMs > 0;
          const measuredExecMs = ranExec ? Math.max(1, now - execStartedAt) : 0;
          const measuredCostUsd = ranExec
            ? await settleRunCostUsd(
                handle,
                estimateRunCostUsd(
                  adapter.descriptor,
                  finalBootMs + measuredExecMs,
                  requestedSizeEntry,
                ),
              )
            : 0;

          if (stored.run.cancelRequestedAt !== null) {
            attempt.status = "killed";
            attempt.bootMs = finalBootMs;
            attempt.execMs = measuredExecMs;
            attempt.costUsd = measuredCostUsd;
            attempt.completedAt = Date.now();
            return;
          }

          appendRunLog(stored, "stderr", message, attemptId);

          if (failureClass === "infra") {
            state.recordInfraFailure(providerId, {
              skipCooldown:
                Boolean(credentials?.byokOnly) || fault.faultMode !== "none",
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
            !ranExec &&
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
          // Release each redactor's held-back tail before the attempt completes
          // so plain output is preserved and split secrets stay scrubbed.
          const stdoutTail = stdoutRedactor.flush();
          if (stdoutTail !== "") {
            appendRunLog(stored, "stdout", stdoutTail, attemptId);
            onStdout?.(stdoutTail);
          }
          const stderrTail = stderrRedactor.flush();
          if (stderrTail !== "") {
            appendRunLog(stored, "stderr", stderrTail, attemptId);
            onStderr?.(stderrTail);
          }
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
    if (opts.byok !== undefined && opts.wait === false) {
      throw badRequest(BYOK_RUN_REQUIRES_WAIT_MESSAGE);
    }
    assertValidSandboxSize(opts.size);
    const require = assertValidCapabilities(opts.require);
    const byok = resolveRequestByok(opts.byok);
    const credentials = byok?.credentials ?? state.credentials;
    const isByok = Boolean(credentials?.byokOnly);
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
        if (!sameRequire(existing.run.require, require)) {
          throw new KubikError(
            409,
            "idempotency_conflict",
            `Idempotency key "${trimmedKey}" was already used with different required capabilities`,
            false,
          );
        }
        if (Boolean(existing.run.isByok) !== isByok) {
          throw new KubikError(
            409,
            "idempotency_conflict",
            `Idempotency key "${trimmedKey}" was already used with a different BYOK mode`,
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

    if (byok && opts.provider && !byok.unlocked.includes(opts.provider)) {
      throw new KubikError(
        403,
        "forbidden",
        `BYOK credentials for provider "${opts.provider}" are required when pinning "${opts.provider}" with opts.byok.`,
        false,
      );
    }

    const byokProviders = byok?.unlocked;
    const snapshots = state
      .routingSnapshots(byok?.credentials)
      .filter((p) => !byok || byok.unlocked.includes(p.providerId));
    const sizeUnsupported = findSizeUnsupported({
      pool: snapshots,
      size: opts.size,
      byokProviders,
      pinned: opts.provider ?? null,
    });
    if (sizeUnsupported) {
      throw sizeUnsupportedError(sizeUnsupported);
    }
    // Size and capability filters combine, so capabilities are checked over the Providers that take the size.
    const capabilitiesUnsupported = findCapabilitiesUnsupported({
      pool: narrowPoolBySizeAndImage(snapshots, { size: opts.size }),
      require,
      byokProviders,
      pinned: opts.provider ?? null,
      detailsPool: snapshots,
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
      byokProviders,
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
      ...(normalizeRequire(require)
        ? { require: normalizeRequire(require) }
        : {}),
      ...(preview.resources ? { resources: { ...preview.resources } } : {}),
      policyUsed: opts.provider ? `pinned:${opts.provider}` : preview.strategy,
      pinnedProvider: opts.provider ?? null,
      selectedProvider: preview.providerId,
      raceId,
      isByok,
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
        credentials,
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
        if (!sameRequire(existing.race.require, require)) {
          throw new KubikError(
            409,
            "idempotency_conflict",
            `Idempotency key "${trimmedKey}" was already used with different required capabilities`,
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
    const laneSnapshots = state.routingSnapshots();
    const unsupportedCapabilityLane = findCapabilitiesUnsupported({
      pool: narrowPoolBySizeAndImage(laneSnapshots, { size: opts.size }),
      require,
      pinned: uniqueProviders,
      detailsPool: laneSnapshots,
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
        ...(normalizeRequire(require)
          ? { require: normalizeRequire(require) }
          : {}),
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
