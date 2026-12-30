import type { SessionByokCredentials } from "./sessionTypes.js";
import type {
  ProviderCredentials,
  ProviderRegistry,
} from "./providers/adapter.js";
import type { DockerProviderOptions } from "./providers/docker.js";
import type { ProviderEnv } from "./providers/env.js";

/** Named minimum sandbox sizes, smallest first (see GLOSSARY.md, "Sandbox Size"). */
export type SandboxSize = "small" | "medium" | "large" | "xlarge";

/** Ordered list of supported Sandbox Sizes, smallest first. */
export const SANDBOX_SIZES = [
  "small",
  "medium",
  "large",
  "xlarge",
] as const satisfies readonly SandboxSize[];

/** The least vCPU and memory a Provider must give to serve each Sandbox Size. */
export const SANDBOX_SIZE_MINIMUMS: Readonly<
  Record<SandboxSize, { vcpu: number; memoryGb: number }>
> = {
  small: { vcpu: 1, memoryGb: 2 },
  medium: { vcpu: 2, memoryGb: 4 },
  large: { vcpu: 4, memoryGb: 8 },
  xlarge: { vcpu: 8, memoryGb: 16 },
};

/** How a Provider accepts images: public OCI references, its own template ids, or none. */
export type ImageKind = "oci" | "provider-template" | "none";

/** What a Provider gives at one size, what it costs, and when it was verified. */
export interface SizeTableEntry {
  vcpu: number;
  memoryGb: number;
  hourlyUsd: number;
  /** ISO date (YYYY-MM-DD) of the cloud probe or local resource mapping check. */
  probedAt: string;
}

/** vCPU and memory GB actually given for a sandbox. */
export interface SandboxResources {
  vcpu: number;
  memoryGb: number;
}

/** A Provider's default (no size requested) entry plus one entry per supported Sandbox Size. */
export interface ProviderSizeTable {
  default: SizeTableEntry;
  /** A missing key means that Sandbox Size is unsupported. */
  sizes: Partial<Record<SandboxSize, SizeTableEntry>>;
}

/** Supported Sandbox Sizes for one configured Provider in `size_unsupported` details. */
export type ProviderSupportedSizes = {
  id: ProviderId;
  sizes: SandboxSize[];
};

/** Error details payload returned on `422 size_unsupported`. */
export type SizeUnsupportedDetails = {
  size: SandboxSize;
  providers: ProviderSupportedSizes[];
};

/** Error details payload returned on 422 image_unsupported; providers lists the oci Providers. */
export type ImageUnsupportedDetails = {
  image: string;
  providers: ProviderId[];
};

/** Every capability a request may require through `require`. */
export const CAPABILITIES = [
  "ports",
  "pause",
  "background",
  "gpu",
  "fault-injection",
  "custom-image",
] as const;

/** A feature a request can require; only Providers that offer every one are routed to. */
export type Capability = (typeof CAPABILITIES)[number];

/** Per-Provider capabilities listed in `capabilities_unsupported` details. */
export type ProviderCapabilities = {
  id: ProviderId;
  capabilities: Capability[];
};

/** Error details payload returned on `422 capabilities_unsupported`. */
export type CapabilitiesUnsupportedDetails = {
  require: Capability[];
  providers: ProviderCapabilities[];
};

/** Supported sandbox provider identifiers. */
export type ProviderId =
  | "daytona"
  | "blaxel"
  | "instabox"
  | "boxd"
  | "luxor"
  | "docker"
  | "modal"
  | "vercel"
  | "sprites"
  | "archil"
  | "boat"
  | "smolmachines";

/** Supported workspace routing strategies. */
export type RoutingStrategy = "fastest" | "cheapest" | "failover_chain";

/** Supported execution runtimes inside a sandbox. */
export type Runtime = "bash" | "python" | "node";

/** Lifecycle states for a Kubik run. */
export type RunStatus =
  | "queued"
  | "booting"
  | "running"
  | "succeeded"
  | "failed"
  | "killed"
  | "timed_out";

/** Terminal or active status of an individual provider attempt. */
export type AttemptStatus =
  "booting" | "running" | "succeeded" | "failed" | "killed" | "timed_out";

/** Origin of a run or race submission. */
export type RunSource = "ui" | "sdk";

/** Visibility scope for Kubik runs, races, and sessions. */
export type ResourceVisibility = "public" | "private";

/** Classification for non-zero or failed attempts. */
export type FailureClass = "command" | "setup" | "infra";

/** Output stream classification for run logs. */
export type LogStream = "stdout" | "stderr" | "system";

/** Status of a tracked sandbox lease. */
export type LeaseStatus = "active" | "released" | "reaped" | "killed";

/** Overall status of a multi-provider race. */
export type RaceStatus = "running" | "completed" | "failed";

/** Local containers share the host kernel. */
export type ProviderKind = "real" | "local";

/** Operational health status of a provider. */
export type ProviderStatus =
  "healthy" | "degraded" | "cooldown" | "unconfigured";

/** Provider billing calculation model. */
export type BillingModel = "allocated" | "active-cpu";

/** Pre-call fault-injection mode for failover testing ($0 cloud spend). */
export type FaultMode = "none" | "forceBootError" | "forceSlowBoot";

/** Provider metadata and rolling telemetry returned by `GET /v1/providers`. */
export interface ProviderInfo {
  _id: string;
  _creationTime: number;
  providerId: ProviderId;
  name: string;
  kind: ProviderKind;
  status: ProviderStatus;
  billingModel: BillingModel;
  hourlyUsd: number;
  vcpuHourUsd: number;
  gbHourUsd: number;
  defaultVcpu: number;
  defaultMemoryGb: number;
  medianBootMs: number;
  medianExecMs: number;
  activeLeases: number;
  consecutiveInfraFailures: number;
  inCooldown: boolean;
  cooldownUntil: number | null;
  faultMode: FaultMode;
  faultSlowBootMs?: number;
  capabilities: Capability[];
  imageKind: ImageKind;
  sizeTable: ProviderSizeTable;
}

/** Candidate provider entry in a route preview response. */
export interface RouteCandidate {
  providerId: ProviderId;
  providerName: string;
  estimatedCostUsd: number;
  expectedBootMs: number;
  expectedTotalMs: number;
  resources?: SandboxResources;
}

/** Response payload from `POST /v1/route-preview`. */
export interface RoutePreview {
  providerId: ProviderId | null;
  providerName: string | null;
  strategy: RoutingStrategy | "pinned";
  size?: SandboxSize;
  resources?: SandboxResources | null;
  estimatedCostUsd: number;
  expectedBootMs: number;
  expectedTotalMs: number;
  quickFallbackMs: number | null;
  candidates: RouteCandidate[];
  reason: string;
}

/** Run record returned by Kubik HTTP endpoints. */
export interface RunInfo {
  _id: string;
  _creationTime: number;
  source: RunSource;
  visibility?: ResourceVisibility;
  command: string;
  runtime: Runtime;
  size?: SandboxSize;
  /** Capabilities every routed Provider had to offer. */
  require?: Capability[];
  resources?: SandboxResources;
  policyUsed: string;
  pinnedProvider: ProviderId | null;
  selectedProvider: ProviderId | null;
  raceId: string | null;
  isByok?: boolean;
  status: RunStatus;
  bootMs: number;
  execMs: number;
  costUsd: number;
  exitCode: number | null;
  failureClass: FailureClass | null;
  errorMessage: string | null;
  cancelRequestedAt: number | null;
  ttlDeadlineAt: number;
  createdAt: number;
  completedAt: number | null;
}

/** Attempt record associated with a run. */
export interface AttemptInfo {
  _id: string;
  _creationTime: number;
  runId: string;
  attemptNumber: number;
  providerId: ProviderId;
  size?: SandboxSize;
  resources?: SandboxResources;
  status: AttemptStatus;
  bootMs: number;
  execMs: number;
  costUsd: number;
  exitCode: number | null;
  failureClass: FailureClass | null;
  errorMessage: string | null;
  sandboxRef: string | null;
  startedAt: number;
  completedAt: number | null;
}

/** Ordered log entry for a run. */
export interface RunLogEntry {
  _id: string;
  _creationTime: number;
  runId: string;
  attemptId: string | null;
  seq: number;
  stream: LogStream;
  text: string;
  ts: number;
}

/** Sandbox lease record associated with an attempt or session. */
export interface SandboxLeaseInfo {
  _id: string;
  _creationTime: number;
  ownerKind?: "attempt" | "session";
  runId?: string;
  attemptId?: string;
  sessionId?: string;
  providerId: ProviderId;
  sandboxRef: string;
  status: LeaseStatus;
  createdAt: number;
  expiresAt: number;
  reapedAt: number | null;
}

/** Immediate response from `POST /v1/runs` with `wait: false`. */
export interface RunSubmitted {
  runId: string;
  status: RunStatus;
  deduplicated: boolean;
}

/** Detailed run state returned by `GET /v1/runs/:id` and awaited `run()`. */
export interface RunDetail {
  run: RunInfo;
  attempts: AttemptInfo[];
  logs: RunLogEntry[];
  leases: SandboxLeaseInfo[];
  nextAfterSeq: number;
  /** Set on submit responses: true when an Idempotency-Key matched an earlier Run. */
  deduplicated?: boolean;
}

/** Response returned by `POST /v1/runs/:id/kill`. */
export interface KillRunResult {
  runId: string;
  status: RunStatus;
  alreadyTerminal: boolean;
}

/** Race record metadata. */
export interface RaceInfo {
  _id: string;
  _creationTime: number;
  source: RunSource;
  visibility?: ResourceVisibility;
  command: string;
  runtime: Runtime;
  size?: SandboxSize;
  /** Capabilities every routed Provider had to offer. */
  require?: Capability[];
  presetId: string | null;
  providerIds: ProviderId[];
  runIds: string[];
  createdAt: number;
}

/** Per-provider lane inside a race detail payload. */
export interface RaceLaneDetail {
  run: RunInfo;
  attempts: AttemptInfo[];
  logs: RunLogEntry[];
  leases: SandboxLeaseInfo[];
}

/** Immediate response from `POST /v1/races`. */
export interface RaceCreated {
  raceId: string;
  runIds: string[];
  deduplicated: boolean;
}

/** Detailed race status, winner summary, and lanes from `GET /v1/races/:id`. */
export interface RaceDetail {
  race: RaceInfo;
  status: RaceStatus;
  fastestRunId: string | null;
  fastestProviderId: ProviderId | null;
  cheapestRunId: string | null;
  cheapestProviderId: ProviderId | null;
  completedCount: number;
  totalCount: number;
  lanes: RaceLaneDetail[];
}

/** Retry telemetry emitted before sleeping between transient HTTP retries. */
export interface KubikRetryEvent {
  method: "GET" | "POST" | "PUT";
  path: string;
  attempt: number;
  maxRetries: number;
  delayMs: number;
  status?: number;
  code?: string;
  message: string;
}

/** A failed-create cleanup that is still pending or finished unconfirmed. */
export interface PendingCleanupInfo {
  /** Provider identifier (for example `"archil"` or `"daytona"`). */
  provider: string;
  /** Redacted sandbox name, id, or lookup tag, when known. */
  target?: string;
  /**
   * `"pending"` while recovery or a late-create delete is still running;
   * `"incomplete"` once recovery finished without confirming deletion.
   */
  status: "pending" | "incomplete";
}

/** Options for `kubik.waitForPendingCleanups()`. */
export interface WaitForPendingCleanupsOptions {
  /** Maximum time in milliseconds to wait for pending cleanups to settle. Defaults to 30000. */
  timeoutMs?: number;
  /** Stops waiting early without cancelling the underlying provider cleanup. */
  signal?: AbortSignal;
}

/** Summary returned by `kubik.closeAll()` after tearing down active client resources. */
export interface CloseAllResult {
  closedSessions: number;
  killedRuns: number;
  errors: Array<{ kind: "session" | "run"; id: string; message: string }>;
  /** Background failed-create reconciliations still running at the wait limit or settled as incomplete. */
  unconfirmedCleanups: number;
  /** Redacted descriptors for failed-create cleanups still pending or unconfirmed when shutdown returned. */
  pendingCleanups: PendingCleanupInfo[];
}

/** Configuration options for connecting `createKubikClient` to a remote Kubik deployment. */
export interface RemoteKubikClientOptions {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  defaultTimeoutMs?: number;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  onRetry?: (event: KubikRetryEvent) => void;
}

/** Routing policy overrides for in-process standalone mode. */
export interface StandaloneRoutingPolicy {
  strategy?: RoutingStrategy;
  chain?: ProviderId[];
  quickFallbackMs?: number;
}

/** Optional pre-call fault injection for standalone failover testing. */
export interface StandaloneProviderFault {
  faultMode: FaultMode;
  faultSlowBootMs?: number;
}

/** Configuration options for running `createKubikClient` directly in-process without Convex. */
export interface StandaloneKubikClientOptions {
  baseUrl?: undefined;
  apiKey?: undefined;
  /** Opt in to local Docker containers sharing the host kernel. */
  docker?: boolean | DockerProviderOptions;
  credentials?: ProviderCredentials;
  policy?: StandaloneRoutingPolicy;
  env?: ProviderEnv;
  adapters?: Partial<ProviderRegistry>;
  faults?: Partial<Record<ProviderId, StandaloneProviderFault>>;
  defaultTimeoutMs?: number;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
}

/** Configuration options accepted by `createKubikClient` (remote Convex or standalone direct mode). */
export type KubikClientOptions =
  RemoteKubikClientOptions | StandaloneKubikClientOptions;

/** Options for submitting or awaiting a sandbox run. */
export interface RunOptions {
  command: string;
  runtime?: Runtime;
  provider?: ProviderId;
  policy?: RoutingStrategy;
  size?: SandboxSize;
  /** Capabilities every routed Provider must offer. */
  require?: Capability[];
  timeoutSeconds?: number;
  visibility?: ResourceVisibility;
  wait?: boolean;
  waitTimeoutMs?: number;
  idempotencyKey?: string;
  /**
   * BYOK credentials for this Run only. Routing uses only the Providers they
   * unlock, never shared keys. They are never stored, so the Run executes while
   * the request is open: `wait: false` is rejected with 400 `bad_request`, and
   * in Remote mode `onStdout`/`onStderr` receive the output when the Run ends.
   */
  byok?: SessionByokCredentials;
  signal?: AbortSignal;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

/** Options for launching a side-by-side provider race. */
export interface RaceOptions {
  command: string;
  runtime?: Runtime;
  providers: ProviderId[];
  size?: SandboxSize;
  /** Capabilities every Race lane Provider must offer. */
  require?: Capability[];
  presetId?: string;
  timeoutSeconds?: number;
  visibility?: ResourceVisibility;
  idempotencyKey?: string;
  signal?: AbortSignal;
}

/** What `kubik.plan()` is planning for. */
export type PlanKind = "run" | "race" | "session";

/** Why a plan could not place the request; matches the 422 error code a submit would return. */
export type PlanReason =
  | "ok"
  | "no_provider"
  | "budget_exceeded"
  | "size_unsupported"
  | "image_unsupported"
  | "capabilities_unsupported"
  | "ttl_unsupported"
  | "byok_required"
  | "all_in_cooldown";

/** Why the plan skipped one Provider. */
export type PlanSkipReason =
  | "unconfigured"
  | "sessions_unsupported"
  | "budget_exceeded"
  | "not_pinned"
  | "not_in_race"
  | "byok_required"
  | "size_unsupported"
  | "image_unsupported"
  | "capabilities_unsupported"
  | "cooldown"
  | "not_in_chain";

/** The verdict for one Provider in a plan. */
export interface PlanWalkEntry {
  providerId: ProviderId;
  providerName: string;
  verdict: "eligible" | "skipped";
  reason?: PlanSkipReason;
  details?: Record<string, unknown>;
}

/** Response payload from `POST /v1/plan`. */
export interface Plan {
  ok: boolean;
  reason: PlanReason;
  message: string;
  kind: PlanKind;
  strategy: RoutingStrategy | "pinned" | "race";
  placement: RouteCandidate | null;
  fallbacks: RouteCandidate[];
  estimatedCostUsd: number;
  quickFallbackMs: number | null;
  walk: PlanWalkEntry[];
  /** Structured facts for a failed plan, matching the 422 error details. */
  details?: Record<string, unknown>;
}

/** Options for `kubik.plan()`: a routing forecast for a Run, Race or Session. */
export interface PlanOptions {
  /** Defaults to "run". */
  kind?: PlanKind;
  provider?: ProviderId | null;
  /** Race lanes (2 to 4 distinct Providers) when `kind` is "race". */
  providers?: ProviderId[];
  policy?: RoutingStrategy;
  size?: SandboxSize;
  /** Custom Image, for `kind` "session". */
  image?: string;
  /** Capabilities every routed Provider must offer. */
  require?: Capability[];
  /** Requested Session TTL, for `kind` "session". */
  ttlSeconds?: number;
  expectedSeconds?: number;
  /** BYOK credentials, for `kind` "run" or "session". Races always use shared keys. */
  byok?: SessionByokCredentials;
  signal?: AbortSignal;
}

/** Options for previewing routing selection without executing a sandbox. */
export interface RoutePreviewOptions {
  provider?: ProviderId | null;
  policy?: RoutingStrategy;
  size?: SandboxSize;
  expectedSeconds?: number;
  signal?: AbortSignal;
}
