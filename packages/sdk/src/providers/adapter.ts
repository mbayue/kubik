export type ProviderId = "daytona" | "blaxel" | "instabox" | "boxd" | "luxor";
export type ProviderKind = "real";
export type Capability =
  "ports" | "pause" | "background" | "gpu" | "fault-injection";
export type FailureClass = "command" | "setup" | "infra";

/** Named minimum sandbox sizes, smallest first (see GLOSSARY.md, "Sandbox Size"). */
export type SandboxSize = "small" | "medium" | "large" | "xlarge";

export const SANDBOX_SIZES: readonly SandboxSize[] = [
  "small",
  "medium",
  "large",
  "xlarge",
];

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

/** What a Provider gives at one size, what it costs, and when a live probe measured it. */
export interface SizeTableEntry {
  vcpu: number;
  memoryGb: number;
  hourlyUsd: number;
  /** ISO date (YYYY-MM-DD) of the live probe behind this entry. */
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

export interface ProviderDescriptor {
  id: ProviderId;
  name: string;
  kind: ProviderKind;
  capabilities: Capability[];
  imageKind: ImageKind;
  sizeTable: ProviderSizeTable;
  /** Derived from `sizeTable.default`; `hourlyUsd` mirrors its price. */
  pricing: {
    vcpuHourUsd: number;
    gbHourUsd: number;
    hourlyUsd: number;
    billingModel: "allocated" | "active-cpu";
  };
  /** Derived from `sizeTable.default`. */
  defaultSize: {
    vcpu: number;
    memoryGb: number;
  };
  baselineBootMs: number;
  baselineExecMs: number;
}

export interface ProviderCredentials {
  daytonaApiKey?: string;
  blaxelApiKey?: string;
  blaxelWorkspace?: string;
  instaboxApiKey?: string;
  boxdApiKey?: string;
  boxdRegion?: string;
  luxorApiKey?: string;
  byokOnly?: boolean;
}

export interface SandboxCreateSpec {
  runId: string;
  attemptNumber: number;
  timeoutSeconds: number;
  size?: SizeTableEntry;
  faultMode?: "none" | "forceBootError" | "forceSlowBoot";
  faultSlowBootMs?: number;
  signal?: AbortSignal;
}

export interface SessionCreateSpec {
  sessionId: string;
  ttlSeconds: number;
  maxTtlSeconds: number;
  attemptNumber: number;
  size?: SizeTableEntry;
  faultMode?: "none" | "forceBootError" | "forceSlowBoot";
  faultSlowBootMs?: number;
  signal?: AbortSignal;
}

export interface ExecOptions {
  timeoutSeconds: number;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface SessionExecOptions extends ExecOptions {
  cwd?: string;
}

export interface ExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface DetachedStartResult {
  remoteCommandRef: string;
  pid?: number;
}

export interface DetachedPollOptions {
  stdoutOffset: number;
  stderrOffset: number;
  maxBytes: number;
}

export interface DetachedPollResult {
  status: "running" | "exited" | "lost";
  exitCode?: number;
  stdoutChunk: string;
  stderrChunk: string;
  nextStdoutOffset: number;
  nextStderrOffset: number;
}

export interface ProviderUsageSummary {
  costUsd: number | null;
  exact: boolean;
  vcpuSeconds?: number;
  memGiBSeconds?: number;
  runningSeconds?: number;
  currency?: string;
}

export interface SandboxHandle {
  readonly nativeId: string;
  exec(command: string, opts: ExecOptions): Promise<ExecResult>;
  kill(): Promise<void>;
}

export interface SessionSandboxHandle extends SandboxHandle {
  exec(command: string, opts: SessionExecOptions): Promise<ExecResult>;
  startDetached(
    command: string,
    opts?: { cwd?: string; cmdId?: string },
  ): Promise<DetachedStartResult>;
  pollDetached(
    remoteCommandRef: string,
    opts: DetachedPollOptions,
  ): Promise<DetachedPollResult>;
  killDetached(remoteCommandRef: string): Promise<void>;
  writeFile(path: string, bytes: Uint8Array): Promise<void>;
  readFile(path: string, maxBytes: number): Promise<Uint8Array>;
  uploadArchive(dir: string, tarGzBytes: Uint8Array): Promise<void>;
  downloadArchive(dir: string, maxBytes: number): Promise<Uint8Array>;
  renewTtl(
    ttlSeconds: number,
    sessionCreatedAtMs?: number,
  ): Promise<{ providerRenewed: boolean; note?: string }>;
  getUsageSummary?(): Promise<ProviderUsageSummary | null>;
  dispose?(): Promise<void>;
}

export interface SandboxProviderAdapter {
  readonly descriptor: ProviderDescriptor;
  configured(creds?: ProviderCredentials): boolean;
  create(
    spec: SandboxCreateSpec,
    creds?: ProviderCredentials,
  ): Promise<SandboxHandle>;
  killByRef(sandboxRef: string, creds?: ProviderCredentials): Promise<void>;
  createSessionSandbox?(
    spec: SessionCreateSpec,
    creds?: ProviderCredentials,
  ): Promise<SessionSandboxHandle>;
  connectSessionSandbox?(
    sandboxRef: string,
    creds?: ProviderCredentials,
  ): Promise<SessionSandboxHandle>;
  getUsageByRef?(
    sandboxRef: string,
    creds?: ProviderCredentials,
  ): Promise<ProviderUsageSummary | null>;
}

export class ProviderAdapterError extends Error {
  readonly providerId: ProviderId;
  readonly failureClass: FailureClass;
  readonly status?: number;

  constructor(
    providerId: ProviderId,
    failureClass: FailureClass,
    message: string,
    status?: number,
  ) {
    super(message);
    this.name = "ProviderAdapterError";
    this.providerId = providerId;
    this.failureClass = failureClass;
    this.status = status;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

const SIZE_REJECTION_MESSAGE =
  /\b(?:quota|capacity|size|spec|limit|exceed(?:ed|s)?|not\s+allowed|insufficient|resource)\b/i;

export function reclassifySizeRejection(
  providerId: ProviderId,
  error: ProviderAdapterError,
  size?: SizeTableEntry,
): ProviderAdapterError {
  if (
    !size ||
    error.providerId !== providerId ||
    error.failureClass === "infra" ||
    error.status === 401 ||
    !SIZE_REJECTION_MESSAGE.test(error.message)
  ) {
    return error;
  }
  return new ProviderAdapterError(
    providerId,
    "infra",
    error.message,
    error.status,
  );
}

export type ProviderRegistry = Record<ProviderId, SandboxProviderAdapter>;

export function estimateRunCostUsd(
  descriptor: ProviderDescriptor,
  durationMs: number,
  sizeEntry?: SizeTableEntry,
): number {
  const seconds = Math.max(1, durationMs / 1000);
  const hourlyUsd = sizeEntry
    ? sizeEntry.hourlyUsd
    : descriptor.pricing.hourlyUsd;
  return Number(((hourlyUsd / 3600) * seconds).toFixed(6));
}

export function assertRemoteByteCountWithinLimit(
  rawStdout: string | undefined,
  maxBytes: number,
  providerId: ProviderId,
  label: "Remote file" | "Archive",
): void {
  const trimmed = rawStdout?.trim() ?? "";
  if (!/^\d+$/.test(trimmed)) return;
  const byteSize = Number.parseInt(trimmed, 10);
  if (Number.isSafeInteger(byteSize) && byteSize > maxBytes) {
    throw new ProviderAdapterError(
      providerId,
      "setup",
      `${label} exceeds ${maxBytes} bytes limit`,
      413,
    );
  }
}
