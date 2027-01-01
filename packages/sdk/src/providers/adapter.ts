import type { ByokCredentials } from "../byok.js";
import type { ReconcileReport } from "./failedCreateReconciliation.js";
import { redactSensitiveText } from "../redaction.js";
import {
  CAPABILITIES,
  SANDBOX_SIZE_MINIMUMS,
  SANDBOX_SIZES,
  type Capability,
  type ImageKind,
  type ProviderId,
  type ProviderKind,
  type Runtime,
  type ProviderSizeTable,
  type SandboxResources,
  type SandboxSize,
  type SizeTableEntry,
} from "../types.js";

/** Create deadline for a Session booted from a Custom Image (5 minutes). */
export const IMAGE_SESSION_CREATE_DEADLINE_MS = 300_000;

/** Default lifetime of a signed preview URL (15 minutes). */
export const PREVIEW_DEFAULT_TTL_SECONDS = 900;
export const PREVIEW_MIN_TTL_SECONDS = 60;
export const PREVIEW_MAX_TTL_SECONDS = 3600;

export type { ProviderId, ProviderKind };
export const MAX_SESSION_TRANSFER_BYTES = 25 * 1024 * 1024;
export type FailureClass = "command" | "setup" | "infra";

export type PreviewAccess = "public" | "signed";
export type PreviewAccessRequest = "auto" | PreviewAccess;
export type ProviderAdapterErrorCode =
  "preview_unsupported" | "session_expired";

export interface PreviewUrlOptions {
  access?: PreviewAccessRequest;
  ttlSeconds?: number;
  signal?: AbortSignal;
}

/** Preview options used by Provider adapters. */
export interface AdapterPreviewUrlOptions extends PreviewUrlOptions {
  /** Session deadline in epoch milliseconds, when known by the caller. */
  sessionExpiresAt?: number;
}

export interface PreviewUrl {
  url: string;
  /** Epoch ms, or null when the Provider has no native preview TTL. */
  expiresAt: number | null;
  access: PreviewAccess;
  port: number;
}

export function isPreviewAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

export function throwIfPreviewAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Preview URL request aborted", "AbortError");
  }
}

/** Scrubs Provider diagnostics before they become public preview errors. */
export function redactPreviewErrorText(text: string): string {
  return redactSensitiveText(text);
}

/** Strictly parses an integer port in 1..65535; returns null for anything else. */
export function parsePreviewPort(value: unknown): number | null {
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < 1 ||
    value > 65535
  ) {
    return null;
  }
  return value;
}

/** Validates a Provider preview port and reports invalid input as a setup error. */
export function assertPreviewPort(
  providerId: ProviderId,
  port: number,
): number {
  const validPort = parsePreviewPort(port);
  if (validPort === null) {
    throw new ProviderAdapterError(
      providerId,
      "setup",
      `Invalid preview port: ${String(port)}`,
      400,
    );
  }
  return validPort;
}

/** Validates a Preview URL while preserving the Provider's original string. */
export function assertHttpsPreviewUrl(
  providerId: ProviderId,
  rawUrl: string,
): string {
  let parsed: URL | undefined;
  try {
    parsed = new URL(rawUrl);
  } catch {
    // Use a Provider error that does not include the raw URL.
  }
  if (parsed?.protocol !== "https:") {
    throw new ProviderAdapterError(
      providerId,
      "infra",
      `Provider "${providerId}" did not return a valid HTTPS preview URL`,
      502,
    );
  }
  return rawUrl;
}

/**
 * Clamps a preview TTL to 60..3600 seconds and never past the Session's
 * remaining lifetime when that is known.
 */
export function clampPreviewTtlSeconds(
  ttlSeconds?: number,
  remainingSessionSeconds?: number,
): number {
  const requested =
    typeof ttlSeconds === "number" && Number.isFinite(ttlSeconds)
      ? Math.floor(ttlSeconds)
      : PREVIEW_DEFAULT_TTL_SECONDS;
  let clamped = Math.min(
    PREVIEW_MAX_TTL_SECONDS,
    Math.max(PREVIEW_MIN_TTL_SECONDS, requested),
  );
  if (
    typeof remainingSessionSeconds === "number" &&
    Number.isFinite(remainingSessionSeconds)
  ) {
    const remaining = Math.floor(remainingSessionSeconds);
    if (remaining > 0) {
      clamped = Math.min(clamped, remaining);
    }
  }
  return clamped;
}

/** Builds a 422 preview_unsupported adapter error. */
export function previewUnsupportedError(
  providerId: ProviderId,
  message: string,
): ProviderAdapterError {
  return new ProviderAdapterError(
    providerId,
    "setup",
    message,
    422,
    "preview_unsupported",
  );
}

/** Recheck the Session deadline immediately before requesting a preview TTL. */
export function resolveSessionPreviewTtlSeconds(
  providerId: ProviderId,
  options?: AdapterPreviewUrlOptions,
  now = Date.now(),
): number {
  const remainingSeconds =
    options?.sessionExpiresAt === undefined
      ? undefined
      : Math.floor((options.sessionExpiresAt - now) / 1000);
  if (remainingSeconds !== undefined && remainingSeconds < 1) {
    throw new ProviderAdapterError(
      providerId,
      "setup",
      "Session expires too soon to request a preview URL",
      409,
      "session_expired",
    );
  }
  return clampPreviewTtlSeconds(options?.ttlSeconds, remainingSeconds);
}

export {
  CAPABILITIES,
  SANDBOX_SIZE_MINIMUMS,
  SANDBOX_SIZES,
  type Capability,
  type ImageKind,
  type ProviderSizeTable,
  type SandboxResources,
  type SandboxSize,
  type SizeTableEntry,
};

/** How a Provider serves Preview URLs, mirroring its `getPreviewUrl` behavior. */
export interface ProviderPreviewAccess {
  /** The access mode an `auto` request resolves to. */
  readonly auto: "signed" | "public";
  /** Whether the Provider can mint a signed (token-bearing) Preview URL. */
  readonly signed: boolean;
  /** Whether the Provider can serve a public (token-free) Preview URL. */
  readonly public: boolean;
}

export interface ProviderDescriptor {
  id: ProviderId;
  name: string;
  kind: ProviderKind;
  capabilities: Capability[];
  imageKind: ImageKind;
  /**
   * Preview URL access modes, derived from the adapter's `getPreviewUrl`;
   * null when the Provider offers no Preview URLs (no `"ports"` capability).
   */
  preview: ProviderPreviewAccess | null;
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

export interface ProviderCredentials extends ByokCredentials {
  /** Internal operator settings. Never accepted as HTTP BYOK headers. */
  dockerEnabled?: boolean;
  dockerHost?: string;
  dockerDefaultImage?: string;
  byokOnly?: boolean;
}

export type { ReconcileReport } from "./failedCreateReconciliation.js";

/** Optional metadata describing a tracked failed-create cleanup. */
export interface PendingCleanupMetadata {
  /** Redacted Provider identifier (for example `"archil"` or `"daytona"`). */
  provider: string;
  /** Redacted sandbox name, id, or lookup tag, when known. */
  target?: string;
  /**
   * Optional uncapped follow-up for a detached late-create delete that outlives
   * the bounded reconciliation report. Resolves to `"settled"` once the late
   * create is confirmed deleted or proven not owned, or `"unconfirmed"` if a
   * sandbox may still exist.
   */
  followUp?: Promise<"settled" | "unconfirmed">;
  /**
   * The uncapped report the same late work leaves behind once it settles,
   * past the budget if it must: it carries the real delete outcome, with the
   * failure and sandbox reference a delete that failed after the budget
   * leaves. Trackers read it only after the follow-up resolved
   * `"unconfirmed"`, so it never duplicates the bounded report.
   */
  finalReport?: Promise<ReconcileReport>;
}

/** Receives the redacted report promise as soon as failed-create recovery starts. */
export type TrackPendingCleanup = (
  cleanup: Promise<ReconcileReport>,
  meta?: PendingCleanupMetadata,
) => void;

export interface SandboxCreateSpec {
  runId: string;
  runtime?: Runtime;
  createTimeoutMs?: number;
  attemptNumber: number;
  timeoutSeconds: number;
  size?: SizeTableEntry;
  faultMode?: "none" | "forceBootError" | "forceSlowBoot";
  faultSlowBootMs?: number;
  signal?: AbortSignal;
  /** Internal hook used by the standalone client to track detached failed-create cleanups. */
  trackPendingCleanup?: TrackPendingCleanup;
}

export interface SessionCreateSpec {
  sessionId: string;
  ttlSeconds: number;
  maxTtlSeconds: number;
  attemptNumber: number;
  size?: SizeTableEntry;
  /** Public pinned OCI reference to boot instead of the Provider's default image. */
  image?: string;
  faultMode?: "none" | "forceBootError" | "forceSlowBoot";
  faultSlowBootMs?: number;
  /** Remaining create budget in ms; defaults to IMAGE_SESSION_CREATE_DEADLINE_MS when image is set. */
  createTimeoutMs?: number;
  signal?: AbortSignal;
  /** Internal hook used by the standalone client to track detached failed-create cleanups. */
  trackPendingCleanup?: TrackPendingCleanup;
}

export interface ExecOptions {
  signal?: AbortSignal;
  timeoutSeconds: number;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

export interface SessionExecOptions extends ExecOptions {
  cwd?: string;
}

export interface ExecResult {
  exitCode: number;
  /** The Provider reported a timeout, or mapped an exit code to one. */
  timedOut?: boolean;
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
  /** Tear down this Run's sandbox and read settled usage, when supported. */
  closeWithUsage?(): Promise<ProviderUsageSummary | null>;
}

export async function settleRunCostUsd(
  handle: SandboxHandle | null | undefined,
  estimate: number,
): Promise<number> {
  const usage = await handle?.closeWithUsage?.().catch(() => null);
  return usage?.exact ? (usage.costUsd ?? estimate) : estimate;
}

export interface SessionSandboxHandle extends SandboxHandle {
  /** Epoch ms when the Provider itself destroys the sandbox, when fixed at creation. */
  readonly hardDeadlineAt?: number;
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
  getPreviewUrl?(
    port: number,
    opts?: AdapterPreviewUrlOptions,
  ): Promise<PreviewUrl>;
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
  readonly code?: ProviderAdapterErrorCode;

  constructor(
    providerId: ProviderId,
    failureClass: FailureClass,
    message: string,
    status?: number,
    code?: ProviderAdapterErrorCode,
  ) {
    super(message);
    this.name = "ProviderAdapterError";
    this.providerId = providerId;
    this.failureClass = failureClass;
    this.status = status;
    if (code !== undefined) {
      this.code = code;
    }
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/** Quota, capacity and size-not-offered wording a Provider uses when it rejects a requested size. */
const SIZE_REJECTION_MESSAGE =
  /\b(?:quota|quota_exceeded|capacity|v?cpus?|memory|resources?\s+exhausted|spec_not_allowed|(?:size|spec)s?\s+(?:is\s+|are\s+)?not\s+(?:offered|allowed|available|supported))\b/i;

/** Wording a Provider uses for a bad, missing or unpullable image; these stay setup. */
const IMAGE_REJECTION_MESSAGE =
  /\b(?:image|manifest|registry|repository|pull(?:ing)?|unauthorized to pull)\b/i;

/** Auth and missing-resource statuses stay `setup` even when the message mentions a size. */
const NEVER_RECLASSIFIED_STATUSES = new Set([401, 403, 404]);

export function reclassifySizeRejection(
  providerId: ProviderId,
  error: ProviderAdapterError,
  size?: SizeTableEntry,
  image?: string,
): ProviderAdapterError {
  if (
    !size ||
    (image !== undefined && IMAGE_REJECTION_MESSAGE.test(error.message)) ||
    error.providerId !== providerId ||
    error.failureClass === "infra" ||
    (error.status !== undefined &&
      NEVER_RECLASSIFIED_STATUSES.has(error.status)) ||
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

export function buildRemoteRegularFileSizeProbeCommand(
  quotedPath: string,
): string {
  return `if [ ! -e ${quotedPath} ]; then printf 'MISSING\\n'; elif [ ! -f ${quotedPath} ]; then printf 'NONREGULAR\\n'; else wc -c < ${quotedPath}; fi`;
}

export function assertRemoteRegularFileProbeWithinLimit(
  probe: { exitCode: number; stdout: string | undefined },
  maxBytes: number,
  providerId: ProviderId,
): void {
  if (probe.exitCode !== 0) {
    throw new ProviderAdapterError(
      providerId,
      "infra",
      "Unable to verify remote file size before download",
      502,
    );
  }
  const trimmed = probe.stdout?.trim() ?? "";
  if (trimmed === "MISSING") return;
  if (trimmed === "NONREGULAR") {
    throw new ProviderAdapterError(
      providerId,
      "command",
      "Remote file path is not a regular file",
      400,
    );
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new ProviderAdapterError(
      providerId,
      "infra",
      "Unable to verify remote file size before download",
      502,
    );
  }
  const byteSize = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(byteSize) || byteSize > maxBytes) {
    throw new ProviderAdapterError(
      providerId,
      "setup",
      `Remote file exceeds ${maxBytes} bytes limit`,
      413,
    );
  }
}

export function assertRemoteByteCountWithinLimit(
  rawStdout: string | undefined,
  maxBytes: number,
  providerId: ProviderId,
  label: "Remote file" | "Archive",
): void {
  const trimmed = rawStdout?.trim() ?? "";
  if (trimmed === "NONREGULAR") {
    throw new ProviderAdapterError(
      providerId,
      "command",
      `${label} path is not a regular file`,
      400,
    );
  }
  if (!/^\d+$/.test(trimmed)) {
    throw new ProviderAdapterError(
      providerId,
      "infra",
      `Unable to verify ${label.toLowerCase()} size before download`,
      502,
    );
  }
  const byteSize = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(byteSize) || byteSize > maxBytes) {
    throw new ProviderAdapterError(
      providerId,
      "setup",
      `${label} exceeds ${maxBytes} bytes limit`,
      413,
    );
  }
}
