import { KubikError } from "../errors.js";
import {
  SANDBOX_SIZES,
  type Capability,
  type ProviderCredentials,
  type ProviderId,
  type ProviderRegistry,
  type SandboxHandle,
  type SandboxSize,
  type SessionSandboxHandle,
} from "../providers/adapter.js";
import { getDefaultProcessEnv, type ProviderEnv } from "../providers/env.js";
import type { StreamRedactor } from "../providers/streamRedactor.js";
import {
  parseRequiredCapabilities,
  resolveProviderCapabilities,
} from "../routing/engine.js";
import type {
  CapabilitiesUnsupported,
  RoutingPolicyConfig,
  RoutingProviderSnapshot,
  ImageUnsupported,
  SizeUnsupported,
} from "../routing/engine.js";
import type {
  SessionCloseResult,
  SessionCommandInfo,
  SessionInfo,
  SessionLogEntry,
} from "../sessionTypes.js";
import type {
  AttemptInfo,
  FaultMode,
  KillRunResult,
  ProviderInfo,
  ProviderStatus,
  RaceInfo,
  RunDetail,
  RunInfo,
  RunLogEntry,
  SandboxLeaseInfo,
  StandaloneProviderFault,
} from "../types.js";

export const COOLDOWN_FAILURE_THRESHOLD = 2;
export const COOLDOWN_DURATION_MS = 60_000;
const MEDIAN_WINDOW_SIZE = 20;
export const MAX_STORED_RUNS = 200;
export const MAX_STORED_RACES = 100;
export const MAX_STORED_SESSIONS = 100;
export const MAX_STORED_LOGS = 2_000;

/**
 * BYOK credentials plus configured provider env keys used by the standalone
 * client, seeding the stream redactors that scrub sandbox output.
 */
export function collectStandaloneSecrets(
  credentials?: ProviderCredentials,
  env: ProviderEnv = getDefaultProcessEnv(),
): string[] {
  return [
    credentials?.daytonaApiKey,
    credentials?.blaxelApiKey,
    credentials?.blaxelWorkspace,
    credentials?.instaboxApiKey,
    credentials?.boxdApiKey,
    credentials?.luxorApiKey,
    credentials?.modalTokenId,
    credentials?.modalTokenSecret,
    credentials?.vercelToken,
    credentials?.vercelTeamId,
    credentials?.vercelProjectId,
    credentials?.spritesToken,
    credentials?.archilApiKey,
    credentials?.boatApiKey,
    env.DAYTONA_API_KEY,
    env.BL_API_KEY,
    env.BL_WORKSPACE,
    env.INSTABOX_API_KEY,
    env.BOXD_API_KEY,
    env.LUXOR_API_KEY,
    env.MODAL_TOKEN_ID,
    env.MODAL_TOKEN_SECRET,
    env.VERCEL_TOKEN,
    env.VERCEL_TEAM_ID,
    env.VERCEL_PROJECT_ID,
    env.SPRITES_TOKEN,
    env.ARCHIL_API_KEY,
    env.BOAT_API_KEY,
  ]
    .map((entry) => entry?.trim() ?? "")
    .filter((entry) => entry.length >= 4);
}

/** Validates a requested Sandbox Size against the supported catalog sizes. */
export function assertValidSandboxSize(size?: SandboxSize): void {
  if (
    size !== undefined &&
    !(SANDBOX_SIZES as readonly string[]).includes(size)
  ) {
    throw new KubikError(
      400,
      "bad_request",
      `Invalid size "${String(size)}". Expected one of: ${SANDBOX_SIZES.join(", ")}`,
      false,
    );
  }
}

/** Wraps a size check failure in the 422 `size_unsupported` error. */
export function sizeUnsupportedError(found: SizeUnsupported): KubikError {
  return new KubikError(
    422,
    "size_unsupported",
    found.message,
    false,
    found.details,
  );
}

/** Validates `require`; throws 400 `bad_request` for an unknown capability. */
export function assertValidCapabilities(raw: unknown): Capability[] {
  const parsed = parseRequiredCapabilities(raw);
  if (!parsed.ok) {
    throw new KubikError(400, "bad_request", parsed.message, false);
  }
  return parsed.value;
}

/** Wraps a capability check failure in the 422 `capabilities_unsupported` error. */
export function capabilitiesUnsupportedError(
  found: CapabilitiesUnsupported,
): KubikError {
  return new KubikError(
    422,
    "capabilities_unsupported",
    found.message,
    false,
    found.details,
  );
}

/** Wraps a custom image check failure in the 422 `image_unsupported` error. */
export function imageUnsupportedError(found: ImageUnsupported): KubikError {
  return new KubikError(
    422,
    "image_unsupported",
    found.message,
    false,
    found.details,
  );
}

/** Returns true once a standalone run reaches any terminal lifecycle status. */
export function isTerminalRunStatus(status: RunInfo["status"]): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "killed" ||
    status === "timed_out"
  );
}

/** Returns true once a standalone session reaches any terminal lifecycle status. */
export function isTerminalSessionStatus(
  status: SessionInfo["status"],
): boolean {
  return (
    status === "closed" ||
    status === "failed" ||
    status === "killed" ||
    status === "timed_out"
  );
}

interface ProviderRuntimeMetrics {
  bootSamples: number[];
  execSamples: number[];
  activeLeases: number;
  consecutiveInfraFailures: number;
  cooldownUntil: number | null;
  faultMode: FaultMode;
  faultSlowBootMs?: number;
}

export interface StoredRun {
  run: RunInfo;
  attempts: AttemptInfo[];
  logs: RunLogEntry[];
  leases: SandboxLeaseInfo[];
  nextSeq: number;
  activeHandle: SandboxHandle | null;
  cancelController: AbortController;
  completionPromise: Promise<RunDetail>;
  resolveCompletion: (detail: RunDetail) => void;
  inFlightKill: Promise<KillRunResult> | null;
}

export interface StoredRace {
  race: RaceInfo;
}

/**
 * Cross-chunk redactors for one detached command's output streams. Held in a
 * side map so secret-derived state never reaches stored command records.
 */
export interface StoredCommandRedaction {
  stdout: StreamRedactor;
  stderr: StreamRedactor;
  /** Secret values the redactors scrub, reused for poll error scrubbing. */
  secrets: readonly string[];
}

export interface StoredSession {
  info: SessionInfo;
  commands: SessionCommandInfo[];
  commandIndex: Map<string, SessionCommandInfo>;
  logs: SessionLogEntry[];
  leases: SandboxLeaseInfo[];
  nextSeq: number;
  nextCommandNumber: number;
  byok?: ProviderCredentials;
  sandbox: SessionSandboxHandle | null;
  reapTimer: ReturnType<typeof setTimeout> | null;
  inFlightClose: Promise<SessionCloseResult> | null;
  /** SHA-256 of the canonical session env/secrets payload, for idempotency replays. */
  envHash?: string;
  /** Per-command env payload hashes keyed by command id, for idempotency replays. */
  commandEnvHashes: Map<string, string>;
  /** Per-command stream redactors keyed by command id, created lazily at poll time. */
  commandRedactors: Map<string, StoredCommandRedaction>;
}

export interface StandaloneState {
  readonly adapters: ProviderRegistry;
  readonly policy: RoutingPolicyConfig;
  readonly credentials?: ProviderCredentials;
  readonly env: ProviderEnv;
  readonly runs: Map<string, StoredRun>;
  readonly races: Map<string, StoredRace>;
  readonly sessions: Map<string, StoredSession>;
  readonly idempotency: Map<string, string>;
  readonly bootAbortControllers: Set<AbortController>;
  readonly pendingBackgroundKills: Set<Promise<void>>;
  nextId(prefix: string): string;
  mergeCredentials(
    override?: ProviderCredentials,
  ): ProviderCredentials | undefined;
  unlockedByokProviders(override?: ProviderCredentials): ProviderId[];
  getFault(providerId: ProviderId): StandaloneProviderFault;
  listProviders(credsOverride?: ProviderCredentials): ProviderInfo[];
  routingSnapshots(
    credsOverride?: ProviderCredentials,
  ): RoutingProviderSnapshot[];
  adjustLeases(providerId: ProviderId, delta: number): void;
  recordSuccess(
    providerId: ProviderId,
    bootMs: number,
    execMs: number,
    opts?: { skipMetrics?: boolean },
  ): void;
  recordInfraFailure(
    providerId: ProviderId,
    opts?: { skipCooldown?: boolean },
  ): void;
  pruneRuns(maxEntries?: number): void;
  pruneRaces(maxEntries?: number): void;
  pruneSessions(maxEntries?: number): void;
}

function computeMedian(samples: number[], fallback: number): number {
  if (samples.length === 0) return fallback;
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid];
  }
  return Math.round((sorted[mid - 1] + sorted[mid]) / 2);
}

export function createStandaloneState(opts: {
  adapters: ProviderRegistry;
  policy: RoutingPolicyConfig;
  credentials?: ProviderCredentials;
  env?: ProviderEnv;
  faults?: Partial<Record<ProviderId, StandaloneProviderFault>>;
}): StandaloneState {
  const env = opts.env ?? getDefaultProcessEnv();
  const providerOrder: ProviderId[] = [
    "daytona",
    "blaxel",
    "instabox",
    "boxd",
    "luxor",
    "modal",
    "vercel",
    "sprites",
    "archil",
    "boat",
    "docker",
  ];
  const metrics = new Map<ProviderId, ProviderRuntimeMetrics>();
  let idCounter = 0;

  for (const id of providerOrder) {
    const fault = opts.faults?.[id];
    metrics.set(id, {
      bootSamples: [],
      execSamples: [],
      activeLeases: 0,
      consecutiveInfraFailures: 0,
      cooldownUntil: null,
      faultMode: fault?.faultMode ?? "none",
      faultSlowBootMs: fault?.faultSlowBootMs,
    });
  }

  function refreshCooldown(m: ProviderRuntimeMetrics, now: number): boolean {
    if (m.cooldownUntil !== null && now >= m.cooldownUntil) {
      m.cooldownUntil = null;
      m.consecutiveInfraFailures = 0;
    }
    return m.cooldownUntil !== null && now < m.cooldownUntil;
  }

  function mergeCredentials(
    override?: ProviderCredentials,
  ): ProviderCredentials | undefined {
    if (!opts.credentials && !override) {
      return undefined;
    }
    if (override?.byokOnly) {
      return { ...override };
    }
    return {
      ...opts.credentials,
      ...override,
    };
  }

  function unlockedByokProviders(override?: ProviderCredentials): ProviderId[] {
    if (!override) return [];
    const unlocked: ProviderId[] = [];
    if (override.daytonaApiKey?.trim()) unlocked.push("daytona");
    if (override.blaxelApiKey?.trim() && override.blaxelWorkspace?.trim()) {
      unlocked.push("blaxel");
    }
    if (override.instaboxApiKey?.trim()) unlocked.push("instabox");
    if (override.boxdApiKey?.trim()) unlocked.push("boxd");
    if (override.luxorApiKey?.trim()) unlocked.push("luxor");
    if (override.modalTokenId?.trim() && override.modalTokenSecret?.trim()) {
      unlocked.push("modal");
    }
    if (
      override.vercelToken?.trim() &&
      override.vercelTeamId?.trim() &&
      override.vercelProjectId?.trim()
    ) {
      unlocked.push("vercel");
    }
    if (override.spritesToken?.trim()) {
      unlocked.push("sprites");
    }
    if (override.archilApiKey?.trim() && override.archilRegion?.trim()) {
      unlocked.push("archil");
    }
    if (override.boatApiKey?.trim()) unlocked.push("boat");
    return unlocked;
  }

  function buildProviderInfo(
    id: ProviderId,
    credsOverride?: ProviderCredentials,
  ): ProviderInfo {
    const adapter = opts.adapters[id];
    const desc = adapter.descriptor;
    const m = metrics.get(id)!;
    const now = Date.now();
    const inCooldown = refreshCooldown(m, now);
    const mergedCreds = mergeCredentials(credsOverride);
    const isConfigured = adapter.configured(mergedCreds);

    const status: ProviderStatus = !isConfigured
      ? "unconfigured"
      : inCooldown
        ? "cooldown"
        : m.consecutiveInfraFailures > 0
          ? "degraded"
          : "healthy";

    return {
      _id: `prov_${id}`,
      _creationTime: 0,
      providerId: id,
      name: desc.name,
      kind: desc.kind,
      status,
      billingModel: desc.pricing.billingModel,
      hourlyUsd: desc.sizeTable.default.hourlyUsd,
      vcpuHourUsd: desc.pricing.vcpuHourUsd,
      gbHourUsd: desc.pricing.gbHourUsd,
      defaultVcpu: desc.sizeTable.default.vcpu,
      defaultMemoryGb: desc.sizeTable.default.memoryGb,
      medianBootMs: computeMedian(m.bootSamples, desc.baselineBootMs),
      medianExecMs: computeMedian(m.execSamples, desc.baselineExecMs),
      activeLeases: m.activeLeases,
      consecutiveInfraFailures: m.consecutiveInfraFailures,
      inCooldown,
      cooldownUntil: m.cooldownUntil,
      faultMode: m.faultMode,
      ...(m.faultSlowBootMs !== undefined
        ? { faultSlowBootMs: m.faultSlowBootMs }
        : {}),
      capabilities: resolveProviderCapabilities({
        providerId: id,
        imageKind: desc.imageKind,
        capabilities: desc.capabilities,
      }),
      imageKind: desc.imageKind,
      sizeTable: desc.sizeTable,
    };
  }

  const runs = new Map<string, StoredRun>();
  const races = new Map<string, StoredRace>();
  const sessions = new Map<string, StoredSession>();
  const idempotency = new Map<string, string>();
  const bootAbortControllers = new Set<AbortController>();
  const pendingBackgroundKills = new Set<Promise<void>>();
  const isTerminalStatus = (status: string): boolean =>
    status === "succeeded" ||
    status === "failed" ||
    status === "killed" ||
    status === "timed_out" ||
    status === "closed";

  function deleteMatchingIdempotency(
    prefixOrValue: string,
    matchByKeyPrefix = false,
  ): void {
    for (const [key, value] of idempotency.entries()) {
      if (
        (matchByKeyPrefix && key.startsWith(prefixOrValue)) ||
        value === prefixOrValue
      ) {
        idempotency.delete(key);
      }
    }
  }

  return {
    adapters: opts.adapters,
    policy: opts.policy,
    credentials: opts.credentials,
    env,
    runs,
    races,
    sessions,
    idempotency,
    bootAbortControllers,
    pendingBackgroundKills,

    nextId(prefix: string): string {
      idCounter += 1;
      const suffix =
        typeof globalThis.crypto?.randomUUID === "function"
          ? globalThis.crypto.randomUUID().slice(0, 8)
          : String(idCounter);
      return `${prefix}_${idCounter}_${suffix}`;
    },

    mergeCredentials,
    unlockedByokProviders,

    getFault(providerId: ProviderId): StandaloneProviderFault {
      const m = metrics.get(providerId)!;
      return {
        faultMode: m.faultMode,
        ...(m.faultSlowBootMs !== undefined
          ? { faultSlowBootMs: m.faultSlowBootMs }
          : {}),
      };
    },

    listProviders(credsOverride?: ProviderCredentials): ProviderInfo[] {
      return providerOrder.map((id) => buildProviderInfo(id, credsOverride));
    },

    routingSnapshots(
      credsOverride?: ProviderCredentials,
    ): RoutingProviderSnapshot[] {
      return providerOrder.map((id) => {
        const p = buildProviderInfo(id, credsOverride);
        return {
          providerId: p.providerId,
          name: p.name,
          kind: p.kind,
          status: p.status,
          hourlyUsd: p.hourlyUsd,
          medianBootMs: p.medianBootMs,
          medianExecMs: p.medianExecMs,
          inCooldown: p.inCooldown,
          cooldownUntil: p.cooldownUntil,
          sizeTable: opts.adapters[id].descriptor.sizeTable,
          imageKind: opts.adapters[id].descriptor.imageKind,
          capabilities: p.capabilities,
        };
      });
    },

    adjustLeases(providerId: ProviderId, delta: number): void {
      const m = metrics.get(providerId);
      if (!m) return;
      m.activeLeases = Math.max(0, m.activeLeases + delta);
    },

    recordSuccess(
      providerId: ProviderId,
      bootMs: number,
      execMs: number,
      successOpts?: { skipMetrics?: boolean },
    ): void {
      if (successOpts?.skipMetrics) return;
      const m = metrics.get(providerId);
      if (!m) return;
      m.consecutiveInfraFailures = 0;
      m.cooldownUntil = null;
      if (bootMs > 0) {
        m.bootSamples.push(Math.max(1, Math.round(bootMs)));
        if (m.bootSamples.length > MEDIAN_WINDOW_SIZE) {
          m.bootSamples.shift();
        }
      }
      if (execMs > 0) {
        m.execSamples.push(Math.max(1, Math.round(execMs)));
        if (m.execSamples.length > MEDIAN_WINDOW_SIZE) {
          m.execSamples.shift();
        }
      }
    },

    recordInfraFailure(
      providerId: ProviderId,
      failureOpts?: { skipCooldown?: boolean },
    ): void {
      if (failureOpts?.skipCooldown) return;
      const m = metrics.get(providerId);
      if (!m) return;
      m.consecutiveInfraFailures += 1;
      if (m.consecutiveInfraFailures >= COOLDOWN_FAILURE_THRESHOLD) {
        m.cooldownUntil = Date.now() + COOLDOWN_DURATION_MS;
      }
    },

    pruneRuns(maxEntries = MAX_STORED_RUNS): void {
      const referencedByRaces = new Set<string>();
      for (const storedRace of races.values()) {
        for (const runId of storedRace.race.runIds) {
          referencedByRaces.add(runId);
        }
      }

      while (runs.size > maxEntries) {
        let evicted = false;
        for (const [id, stored] of runs.entries()) {
          if (
            isTerminalStatus(stored.run.status) &&
            !referencedByRaces.has(id)
          ) {
            runs.delete(id);
            deleteMatchingIdempotency(id);
            evicted = true;
            break;
          }
        }
        if (!evicted) break;
      }
    },

    pruneRaces(maxEntries = MAX_STORED_RACES): void {
      while (races.size > maxEntries) {
        let evicted = false;
        for (const [id, stored] of races.entries()) {
          const allChildrenDone = stored.race.runIds.every((runId) => {
            const child = runs.get(runId);
            return !child || isTerminalStatus(child.run.status);
          });
          if (allChildrenDone) {
            races.delete(id);
            deleteMatchingIdempotency(id);
            evicted = true;
            break;
          }
        }
        if (!evicted) break;
      }
    },

    pruneSessions(maxEntries = MAX_STORED_SESSIONS): void {
      while (sessions.size > maxEntries) {
        let evicted = false;
        for (const [id, stored] of sessions.entries()) {
          if (isTerminalStatus(stored.info.status)) {
            sessions.delete(id);
            deleteMatchingIdempotency(id);
            deleteMatchingIdempotency(`cmd:${id}:`, true);
            evicted = true;
            break;
          }
        }
        if (!evicted) break;
      }
    },
  };
}
