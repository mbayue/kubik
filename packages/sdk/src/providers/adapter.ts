export type ProviderId = "daytona" | "blaxel" | "instabox" | "boxd" | "luxor";
export type ProviderKind = "real";
export type Capability =
  "ports" | "pause" | "background" | "custom-image" | "gpu" | "fault-injection";
export type FailureClass = "command" | "setup" | "infra";

export interface ProviderDescriptor {
  id: ProviderId;
  name: string;
  kind: ProviderKind;
  capabilities: Capability[];
  pricing: {
    vcpuHourUsd: number;
    gbHourUsd: number;
    hourlyUsd: number;
    billingModel: "allocated" | "active-cpu";
  };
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
  faultMode?: "none" | "forceBootError" | "forceSlowBoot";
  faultSlowBootMs?: number;
  signal?: AbortSignal;
}

export interface SessionCreateSpec {
  sessionId: string;
  ttlSeconds: number;
  maxTtlSeconds: number;
  attemptNumber: number;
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

export type ProviderRegistry = Record<ProviderId, SandboxProviderAdapter>;

export function estimateRunCostUsd(
  descriptor: ProviderDescriptor,
  durationMs: number,
): number {
  const seconds = Math.max(1, durationMs / 1000);
  return Number(((descriptor.pricing.hourlyUsd / 3600) * seconds).toFixed(6));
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
