/**
 * Archil adapter built on the official `disk` SDK.
 *
 * The SDK is an optional peer: the default client factory loads it at call
 * time through `importOptionalPackage`, so a consumer that never routes to
 * Archil never needs it installed. Every client is constructed with the key
 * and its region passed explicitly. The SDK's module-level helpers,
 * `configure()` and its `ARCHIL_API_KEY` / `ARCHIL_REGION` fallbacks are never
 * used, so a caller's key can neither be completed from nor redirected by the
 * operator's environment.
 *
 * Sandbox commands run over the SDK's WebSocket process protocol, so there is
 * no REST-only path. The one REST call the SDK does not expose, per-sandbox
 * usage, is read with plain `fetch` against the region's pinned control plane.
 * Failed-create reports are capped at 60 s. A create that succeeds later is
 * still deleted in the background using the handle returned by that create.
 */
import {
  assertHttpsPreviewUrl,
  assertPreviewPort,
  assertRemoteRegularFileProbeWithinLimit,
  buildRemoteRegularFileSizeProbeCommand,
  IMAGE_SESSION_CREATE_DEADLINE_MS,
  isPreviewAbortError,
  previewUnsupportedError,
  ProviderAdapterError,
  reclassifySizeRejection,
  throwIfPreviewAborted,
  type AdapterPreviewUrlOptions,
  type DetachedPollOptions,
  type DetachedPollResult,
  type DetachedStartResult,
  type ExecOptions,
  type ExecResult,
  type FailureClass,
  type PreviewUrl,
  type ProviderCredentials,
  type ProviderDescriptor,
  type ProviderUsageSummary,
  type SandboxCreateSpec,
  type SandboxHandle,
  type SandboxProviderAdapter,
  type SessionCreateSpec,
  type SessionExecOptions,
  type SessionSandboxHandle,
  type SizeTableEntry,
  type TrackPendingCleanup,
} from "./adapter.js";
import { ARCHIL_SANDBOX_REGIONS } from "../byok.js";
import { assertSafeSandboxPath, shellQuote } from "./archive.js";
import { PROVIDER_CATALOG } from "./catalog.js";
import {
  buildDetachedPidKillCommand,
  buildFileBackedDetachedPollScript,
  buildFileBackedDetachedStartScript,
  buildProcessGroupKillCommand,
  downloadGuestArchive,
  GUEST_JOBS_DIR,
  guestPgidFile,
  parseDetachedRemotePid,
  parseFileBackedDetachedPollOutput,
  parseFileBackedDetachedStartPid,
  uploadGuestArchive,
  wrapWithProcessGroup,
} from "./guestExec.js";
import {
  getDefaultProcessEnv,
  importOptionalPackage,
  type ProviderEnv,
} from "./env.js";
import {
  reconcileFailedCreate,
  type LateCreate,
  observeCleanupReport,
  type ReconcileReport,
  followUpFinalReport,
  type MissedDelete,
} from "./failedCreateReconciliation.js";
import {
  composeAbortSignal,
  racePreviewAbort,
  readBoundedBytes,
} from "./restClient.js";

export const ARCHIL_DESCRIPTOR: ProviderDescriptor = PROVIDER_CATALOG.find(
  (p) => p.id === "archil",
)!;

export { ARCHIL_SANDBOX_REGIONS };

export type ArchilRegion = (typeof ARCHIL_SANDBOX_REGIONS)[number];

/**
 * Pinned on every usage read: the URL follows from the region alone and is
 * never read from the environment, so nothing can redirect a caller's key.
 */
export const ARCHIL_CONTROL_BASE_URLS: Readonly<Record<ArchilRegion, string>> =
  {
    "aws-us-east-1": "https://control.green.us-east-1.aws.prod.archil.com",
    "aws-us-west-2": "https://control.green.us-west-2.aws.prod.archil.com",
    "aws-eu-west-1": "https://control.green.eu-west-1.aws.prod.archil.com",
  };

export function isArchilSandboxRegion(region: string): region is ArchilRegion {
  return (ARCHIL_SANDBOX_REGIONS as readonly string[]).includes(region);
}

/**
 * Seconds the SDK keeps retrying a throttled create before it throws. Pinned
 * on every client so `ARCHIL_MAX_THROTTLE_WAIT` cannot stretch a boot past
 * Kubik's own create deadline.
 */
export const ARCHIL_MAX_THROTTLE_WAIT_SECONDS = 10;

/** Bounds Archil accepts for `max_ttl_seconds` and `timeout`. */
export const ARCHIL_MIN_TTL_SECONDS = 60;
export const ARCHIL_MAX_TTL_SECONDS = 129_600;

/**
 * Bound on one file transfer. The SDK moves files through a process's stdio,
 * which measured about 0.39 MiB/s up and 0.97 MiB/s down on a warm sandbox
 * (2 MiB in 5.4 s and 2.2 s, `docs/research/archil-sandbox.md`, 2026-12-27),
 * so the 64 MiB archive cap needs about 165 s. Ten minutes leaves several
 * times that for a cold sandbox.
 */
export const ARCHIL_FILE_TRANSFER_TIMEOUT_MS = 600_000;

/** Longest exec the adapter asks Archil for: no command can outlive a Session. */
const ARCHIL_MAX_EXEC_SECONDS = 86_400;
/** Longest sandbox name Archil accepts. */
const ARCHIL_NAME_MAX_LENGTH = 63;
/** Longest label key or value Archil accepts. */
const ARCHIL_LABEL_MAX_LENGTH = 63;
const RUN_TIMEOUT_MARGIN_SECONDS = 60;
const SESSION_TIMEOUT_MARGIN_SECONDS = 60;
/** Backstop past the server-side exec deadline Archil is asked to enforce. */
const EXEC_BACKSTOP_GRACE_MS = 5_000;
/** Bound on `kill()` after an abort or a timeout, so a dead socket cannot hold the caller. */
const PROCESS_KILL_BUDGET_MS = 3_000;
/** Bound for the best-effort guest process-group kill after abort or timeout. */
const GUEST_KILL_BUDGET_MS = 3_000;
/**
 * How long a preview expose may wait for a pending unexpose on the same
 * port: a close that never settles must not hang a caller without a signal.
 */
export const PREVIEW_CLOSE_WAIT_MS = GUEST_KILL_BUDGET_MS;
/** Waits between the attempts of one best-effort preview port close. */
const UNEXPOSE_RETRY_DELAYS_MS = [0, 500, 1500];
const FILE_PROBE_TIMEOUT_SECONDS = 15;
/** Exec budget for one archive pack or unpack. */
const FILE_EXEC_TIMEOUT_SECONDS = 60;
const USAGE_READ_TIMEOUT_MS = 15_000;
/** Longest usage report read from the control plane; a real one is a few hundred bytes. */
const USAGE_READ_MAX_BYTES = 1024 * 1024;
/** Environment variable that carries the command into the guest unmodified. */
const COMMAND_ENV = "KUBIK_ARCHIL_COMMAND";

/** Plan ceilings Archil reports with 403, each of which the next Provider may satisfy. */
const INFRA_ERROR_CODES: ReadonlyMap<string, number> = new Map([
  ["allowance_exhausted", 403],
  ["allowance_insufficient", 403],
  ["concurrent_sandbox_limit_reached", 403],
  ["sandbox_ttl_limit_exceeded", 403],
  // The SDK has already waited `maxThrottleWait` before surfacing these.
  ["no_capacity", 503],
  ["runtime_retryable", 503],
]);

/** A failed boot whose exit reason names the image or its setup is the caller's to fix. */
const IMAGE_BOOT_FAILURE_MESSAGE = /user|image|pull|registry|config/i;

/**
 * Wording Archil uses when it validates the requested size against its own
 * ranges. Kubik only asks for sizes inside those ranges, so such a refusal
 * means this account cannot have the size and the next Provider is tried.
 */
const SIZE_REJECTION_MESSAGE = /\b(?:vcpu_count|mem_size_mib|vcpus?|memory)\b/i;

export interface ArchilProcessOutputLike {
  readonly stream: "stdout" | "stderr";
  readonly offset: number;
  readonly data: Uint8Array;
}

export interface ArchilProcessResultLike {
  readonly status: "completed" | "failed" | "cancelled" | "timed_out";
  readonly exitCode?: number;
  readonly exitReason?: string;
}

/** One running process, as the SDK's `Sandbox.run()` and `attach()` return it. */
export interface ArchilProcessLike {
  readonly id: string;
  readonly output: AsyncIterable<ArchilProcessOutputLike>;
  kill(): Promise<void>;
  disconnect(): Promise<void>;
  wait(): Promise<ArchilProcessResultLike>;
}

export interface ArchilRunOptionsLike {
  cwd?: string;
  env?: Record<string, string>;
  timeoutSeconds?: number;
  collectOutput?: boolean;
}

export interface ArchilFilesLike {
  uploadFile(source: Uint8Array, remotePath: string): Promise<void>;
  downloadFile(
    remotePath: string,
    write: (chunk: Uint8Array) => void | Promise<void>,
  ): Promise<void>;
}

export interface ArchilSandboxLike {
  readonly id: string;
  readonly name: string;
  readonly status: string;
  readonly exitReason?: string;
  readonly files: ArchilFilesLike;
  /** Deprecated in the SDK; drops the process transport without touching guest processes. */
  readonly processes?: { disconnect?(): Promise<void> };
  run(
    command: string,
    options?: ArchilRunOptionsLike,
  ): Promise<ArchilProcessLike>;
  setTimeout(timeoutSeconds: number): Promise<unknown>;
  exposePort(port: number): Promise<string>;
  unexposePort(port: number): Promise<void>;
  delete(): Promise<void>;
}

/**
 * The create body the adapter sends. Every field is always set: Archil's
 * defaults would otherwise pause a sandbox after 30 idle minutes and keep it,
 * and `mounts` is never sent because a mounted disk outlives the sandbox.
 */
export interface ArchilSandboxCreateRequestLike {
  readonly name: string;
  readonly vcpuCount: number;
  readonly memSizeMiB: number;
  readonly maxTtlSeconds: number;
  readonly idleTtlSeconds: 0;
  readonly onTimeout: "delete";
  readonly labels: Readonly<Record<string, string>>;
  readonly baseImage?: string;
}

export interface ArchilSandboxesLike {
  create(
    request: ArchilSandboxCreateRequestLike,
    options?: { wait?: boolean },
  ): Promise<ArchilSandboxLike>;
  list(options?: {
    name?: string;
    namePrefix?: string;
  }): Promise<ArchilSandboxLike[]>;
  get(id: string): Promise<ArchilSandboxLike>;
}

export interface ArchilClientLike {
  readonly sandboxes: ArchilSandboxesLike;
}

export interface ResolvedArchilCredentials {
  readonly apiKey: string;
  readonly region: ArchilRegion;
}

/** A complete key and region pair, before the region is checked. */
interface ArchilCredentialPair {
  readonly apiKey: string;
  readonly region: string;
}

export type ArchilClientFactory = (
  creds: ResolvedArchilCredentials,
) => ArchilClientLike | Promise<ArchilClientLike>;

interface ArchilModuleLike {
  Archil: new (options: {
    apiKey: string;
    region: string;
    maxThrottleWait: number;
  }) => ArchilClientLike;
}

/**
 * The slice of the global `fetch` the adapter reads usage with, so tests can
 * supply a fake and the request stays the same on every runtime.
 */
export type ArchilFetch = (
  input: string,
  init?: {
    headers?: Record<string, string>;
    redirect?: "error" | "follow" | "manual";
    signal?: AbortSignal;
  },
) => Promise<Response>;

const defaultArchilFetch: ArchilFetch = (input, init) =>
  globalThis.fetch(input, init);

function archilCredentialPair(
  creds: ProviderCredentials | undefined,
  env: ProviderEnv,
): ArchilCredentialPair | null {
  const byokKey = creds?.archilApiKey?.trim();
  const byokRegion = creds?.archilRegion?.trim();
  if (byokKey || byokRegion) {
    // A key is bound to its region and the SDK would fill a missing half
    // from the operator's environment, so a partial set is never passed on.
    if (!byokKey || !byokRegion) return null;
    return { apiKey: byokKey, region: byokRegion };
  }
  if (creds?.byokOnly) return null;
  const apiKey = env.ARCHIL_API_KEY?.trim();
  const region = env.ARCHIL_REGION?.trim();
  if (!apiKey || !region) return null;
  return { apiKey, region };
}

function resolveArchilCredentials(
  creds: ProviderCredentials | undefined,
  env: ProviderEnv,
): ResolvedArchilCredentials | null {
  const pair = archilCredentialPair(creds, env);
  // A key for a region that runs no sandboxes could only fail every request,
  // so it is never reported as configured.
  if (!pair || !isArchilSandboxRegion(pair.region)) return null;
  return { apiKey: pair.apiKey, region: pair.region };
}

function requireArchilCredentials(
  creds: ProviderCredentials | undefined,
  env: ProviderEnv,
): ResolvedArchilCredentials {
  const pair = archilCredentialPair(creds, env);
  if (pair && !isArchilSandboxRegion(pair.region)) {
    throw new ProviderAdapterError(
      "archil",
      "setup",
      `Archil region "${pair.region}" does not run sandboxes; expected one of ${ARCHIL_SANDBOX_REGIONS.join(", ")}`,
      400,
    );
  }
  if (!pair || !isArchilSandboxRegion(pair.region)) {
    throw new ProviderAdapterError(
      "archil",
      "setup",
      "ARCHIL_API_KEY and ARCHIL_REGION are not both configured",
      401,
    );
  }
  return { apiKey: pair.apiKey, region: pair.region };
}

async function defaultArchilClientFactory(
  creds: ResolvedArchilCredentials,
): Promise<ArchilClientLike> {
  const { Archil } = await importOptionalPackage<ArchilModuleLike>(
    "disk",
    "archil",
    "Archil",
  );
  return new Archil({
    apiKey: creds.apiKey,
    region: creds.region,
    maxThrottleWait: ARCHIL_MAX_THROTTLE_WAIT_SECONDS,
  });
}

function archilErrorFields(err: unknown): {
  name: string;
  status: number | undefined;
  code: string | undefined;
  message: string;
} {
  if (!err || typeof err !== "object") {
    return {
      name: "",
      status: undefined,
      code: undefined,
      message: String(err),
    };
  }
  const record = err as Record<string, unknown>;
  return {
    name: typeof record.name === "string" ? record.name : "",
    status:
      typeof record.status === "number" && Number.isFinite(record.status)
        ? record.status
        : undefined,
    code: typeof record.code === "string" ? record.code : undefined,
    message:
      typeof record.message === "string"
        ? record.message
        : "Archil sandbox error",
  };
}

function isArchilNotFound(error: unknown): boolean {
  return archilErrorFields(error).status === 404;
}

function isArchilNameConflict(error: unknown): boolean {
  return archilErrorFields(error).code === "sandbox_name_conflict";
}

/** True when the sandbox behind a handle no longer exists, so work on it cannot continue. */
export function isArchilSandboxGone(error: unknown): boolean {
  return (
    error instanceof ProviderAdapterError &&
    error.providerId === "archil" &&
    error.status === 404 &&
    error.failureClass === "infra"
  );
}

/**
 * Waits for a port's pending unexpose before exposing it, with a bound: a
 * close that never settles must not hang a caller without a signal. The
 * stalled close stays registered, so the next caller waits for it rather
 * than exposing against it.
 */
function waitForPendingUnexpose(
  closing: Promise<void>,
  port: number,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const boundTimer = setTimeout(() => {
      reject(
        new ProviderAdapterError(
          "archil",
          "infra",
          `Archil preview port ${port} close exceeded ${PREVIEW_CLOSE_WAIT_MS}ms`,
          504,
        ),
      );
    }, PREVIEW_CLOSE_WAIT_MS);
    void closing.then(() => {
      clearTimeout(boundTimer);
      resolve();
    });
  });
}

function wait(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

/**
 * Classifies an Archil failure. `context: "runtime"` treats a 404 as a
 * sandbox that is gone; on create a 404 is a rejected request.
 */
export function classifyArchilError(
  error: unknown,
  opts: { context?: "create" | "runtime" } = {},
): ProviderAdapterError {
  if (isPreviewAbortError(error)) throw error;
  if (error instanceof ProviderAdapterError) return error;
  const fields = archilErrorFields(error);
  if (fields.name === "SandboxFileTransferError") {
    // A file transfer wraps whatever stopped it. An API failure inside keeps
    // its own status; anything else is the SDK's generic transfer failure.
    const cause = archilErrorFields((error as { cause?: unknown }).cause);
    return cause.status !== undefined && cause.status > 0
      ? failFromArchilFields(cause, opts)
      : new ProviderAdapterError("archil", "infra", fields.message, 502);
  }
  return failFromArchilFields(fields, opts);
}

function failFromArchilFields(
  fields: {
    status: number | undefined;
    code: string | undefined;
    message: string;
  },
  opts: { context?: "create" | "runtime" },
): ProviderAdapterError {
  const fail = (failureClass: FailureClass, status?: number) =>
    new ProviderAdapterError("archil", failureClass, fields.message, status);
  const code = fields.code ?? "";

  // No response at all: the control plane or the process socket was unreachable.
  if (fields.status === undefined || fields.status === 0) {
    return fail("infra", 502);
  }
  const infraStatus = INFRA_ERROR_CODES.get(code);
  if (infraStatus !== undefined) return fail("infra", infraStatus);
  // Another attempt picks a fresh name, so a name collision is not final.
  if (code === "sandbox_name_conflict" && opts.context === "create") {
    return fail("infra", 409);
  }
  if (fields.status === 401 || fields.status === 403) {
    return fail("setup", fields.status);
  }
  if (
    opts.context === "create" &&
    fields.status === 400 &&
    SIZE_REJECTION_MESSAGE.test(fields.message)
  ) {
    return fail("infra", 400);
  }
  if (fields.status === 404) {
    return opts.context === "runtime" ? fail("infra", 404) : fail("setup", 404);
  }
  // A 409 on a live sandbox means it is changing state (pausing, resuming),
  // which a later call can outlive.
  if (fields.status === 409) {
    return opts.context === "runtime" ? fail("infra", 409) : fail("setup", 409);
  }
  if (fields.status === 408 || fields.status === 429 || fields.status >= 500) {
    return fail("infra", fields.status);
  }
  return fail("setup", fields.status);
}

async function buildClient(
  clientFactory: ArchilClientFactory,
  resolved: ResolvedArchilCredentials,
): Promise<ArchilClientLike> {
  try {
    return await clientFactory(resolved);
  } catch (error) {
    throw classifyArchilError(error);
  }
}

/** Lowercase DNS-safe name Archil accepts, unique per owner, attempt and random suffix. */
export function buildArchilSandboxName(
  kind: "run" | "session",
  ownerId: string,
  attemptNumber: number,
): string {
  const cleanOwner = ownerId
    .slice(-8)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "x");
  const suffix = globalThis.crypto
    .randomUUID()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 8);
  const attempt = Number.isFinite(attemptNumber)
    ? Math.max(0, Math.floor(attemptNumber))
    : 0;
  const name = `kubik-${kind}-${cleanOwner || "0"}-${attempt}-${suffix}`;
  return name.slice(0, ARCHIL_NAME_MAX_LENGTH).replace(/-+$/, "");
}

/** Label keys and values are 1 to 63 characters of letters, digits and `. _ -`. */
function archilLabelValue(value: string): string | undefined {
  const cleaned = value
    .replace(/[^A-Za-z0-9._-]/g, "x")
    .slice(0, ARCHIL_LABEL_MAX_LENGTH);
  return cleaned.length > 0 ? cleaned : undefined;
}

function buildArchilLabels(
  kind: "run" | "session",
  ownerId: string,
  attemptNumber: number,
): Record<string, string> {
  const labels: Record<string, string> = {};
  for (const [key, value] of [
    [`kubik-${kind}`, ownerId],
    ["kubik-attempt", String(Math.max(0, Math.floor(attemptNumber)))],
  ] as const) {
    const cleaned = archilLabelValue(value);
    if (cleaned) labels[key] = cleaned;
  }
  return labels;
}

/** Whole-second lifetime inside the bounds Archil accepts. */
export function clampArchilTtlSeconds(seconds: number): number {
  const safe = Number.isFinite(seconds)
    ? Math.ceil(seconds)
    : ARCHIL_MIN_TTL_SECONDS;
  return Math.min(
    ARCHIL_MAX_TTL_SECONDS,
    Math.max(ARCHIL_MIN_TTL_SECONDS, safe),
  );
}

export function buildArchilCreateRequest(
  kind: "run" | "session",
  ownerId: string,
  attemptNumber: number,
  size: SizeTableEntry,
  lifetimeSeconds: number,
  image?: string,
): ArchilSandboxCreateRequestLike {
  return {
    name: buildArchilSandboxName(kind, ownerId, attemptNumber),
    vcpuCount: Math.max(1, Math.round(size.vcpu)),
    memSizeMiB: Math.max(256, Math.round(size.memoryGb * 1024)),
    maxTtlSeconds: clampArchilTtlSeconds(lifetimeSeconds),
    idleTtlSeconds: 0,
    onTimeout: "delete",
    labels: buildArchilLabels(kind, ownerId, attemptNumber),
    ...(image ? { baseImage: image } : {}),
  };
}

function sandboxGoneError(message: string): ProviderAdapterError {
  return new ProviderAdapterError("archil", "infra", message, 404);
}

/** Deletes a sandbox. One already gone counts as deleted. */
async function deleteArchilSandbox(sandbox: ArchilSandboxLike): Promise<void> {
  try {
    await sandbox.delete();
  } catch (error) {
    if (isArchilNotFound(error)) return;
    throw classifyArchilError(error, { context: "runtime" });
  }
}

/**
 * Reconciles whatever a failed or late create left under `name`. Archil
 * answers a create whose image cannot boot with 202 and fails asynchronously,
 * so the SDK throws only after a `failed` sandbox exists, and `on_timeout`
 * does not promptly reap it. The name is unique to this attempt, and callers
 * skip this function on an immediate name conflict, so nothing else is touched.
 */
function reconcileArchilFailedCreate(
  client: ArchilClientLike,
  name: string,
  lateCreate?: Promise<LateCreate<ArchilSandboxLike>>,
  remove = deleteArchilSandbox,
): Promise<ReconcileReport> {
  return reconcileFailedCreate({
    lookup: () => client.sandboxes.list({ name }),
    owns: (sandbox) => sandbox.name === name,
    remove,
    describe: (sandbox) => sandbox.id,
    lateCreate,
    retry: { attempts: 1 },
  });
}

/**
 * The SDK's create returns whatever status follows `pending`, so a sandbox
 * that is not running is deleted here and never handed to the caller.
 */
async function assertArchilSandboxRunning(
  sandbox: ArchilSandboxLike,
): Promise<ArchilSandboxLike> {
  // Read before the delete: the SDK object may be refreshed in place.
  const { status, exitReason } = sandbox;
  if (status === "running") return sandbox;
  await deleteArchilSandbox(sandbox).catch(() => {});
  const reason = exitReason ? ` (${exitReason})` : "";
  if (
    status === "failed" &&
    IMAGE_BOOT_FAILURE_MESSAGE.test(exitReason ?? "")
  ) {
    throw new ProviderAdapterError(
      "archil",
      "setup",
      `Archil sandbox failed to start${reason}`,
      400,
    );
  }
  throw new ProviderAdapterError(
    "archil",
    "infra",
    `Archil sandbox is ${status}${reason} instead of running`,
    502,
  );
}

function cancelledBootError(): ProviderAdapterError {
  return new ProviderAdapterError(
    "archil",
    "infra",
    "Sandbox boot cancelled on Archil",
    499,
  );
}

/**
 * Creates a sandbox and returns once it is running. The SDK's create takes
 * no abort signal, so `deadlineMs` and `signal` are enforced here. Every
 * failure short of a name collision may have left a sandbox behind, so the
 * name is reconciled within a 60 s cap. After a deadline or an abort,
 * reconciliation waits for the SDK's answer (up to the same 60 s cap), which
 * may still turn out to be a name collision. A success after the cap is
 * deleted in the background. A create that never answers relies on `maxTtlSeconds`.
 */
async function createArchilSandbox(
  client: ArchilClientLike,
  request: ArchilSandboxCreateRequestLike,
  opts: {
    deadlineMs?: number;
    signal?: AbortSignal;
    trackPendingCleanup?: TrackPendingCleanup;
    extraSecrets?: readonly string[];
  } = {},
): Promise<ArchilSandboxLike> {
  // Checked before anything is sent: the SDK's create cannot be aborted.
  if (opts.signal?.aborted) throw cancelledBootError();
  const name = request.name;
  const pending = (async (): Promise<ArchilSandboxLike> => {
    const sandbox = await client.sandboxes.create(request);
    return await assertArchilSandboxRunning(sandbox);
  })();

  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  let cancelled = false;
  let onAbort: (() => void) | undefined;
  let backgroundCleanup: Promise<ReconcileReport> | undefined;
  const startBackgroundCleanup = (): Promise<ReconcileReport> => {
    if (backgroundCleanup) return backgroundCleanup;
    // Register synchronously so a closeAll() abort never misses this cleanup.
    let lateSandbox: ArchilSandboxLike | undefined;
    let lateDeletePromise: Promise<void> | undefined;
    const mappedLate = pending.then(
      (sandbox): LateCreate<ArchilSandboxLike> => {
        lateSandbox = sandbox;
        return { kind: "owned", resource: sandbox };
      },
      (error): LateCreate<ArchilSandboxLike> =>
        isArchilNameConflict(error)
          ? { kind: "not-owned" }
          : { kind: "failed" },
    );
    const remove = (sandbox: ArchilSandboxLike) => {
      if (sandbox === lateSandbox) {
        lateDeletePromise ??= deleteArchilSandbox(sandbox);
        return lateDeletePromise;
      }
      return deleteArchilSandbox(sandbox);
    };
    const cleanup = reconcileArchilFailedCreate(
      client,
      name,
      mappedLate,
      remove,
    );
    // The delete a follow-up could not finish, read only after the
    // follow-up resolved, so the sandbox reference is never lost to it.
    let missedDelete: MissedDelete | undefined;
    const followUp: Promise<"settled" | "unconfirmed"> = cleanup.then(
      async (report) => {
        if (report.status === "settled") return "settled";
        if (lateDeletePromise) {
          try {
            await lateDeletePromise;
            return "settled";
          } catch (error) {
            missedDelete = { target: lateSandbox?.id, error };
            return "unconfirmed";
          }
        }
        try {
          const sandbox = await pending;
          lateSandbox = sandbox;
          await remove(sandbox);
          return "settled";
        } catch (error) {
          if (isArchilNameConflict(error)) return "settled";
          // A create failure names nothing; only a failed delete leaves a
          // reference a retry can target.
          if (lateSandbox !== undefined) {
            missedDelete = { target: lateSandbox.id, error };
          }
          return "unconfirmed";
        }
      },
    );
    observeCleanupReport(cleanup, opts.trackPendingCleanup, opts.extraSecrets, {
      provider: "archil",
      target: name,
      followUp,
      finalReport: followUpFinalReport(cleanup, followUp, () => missedDelete),
    });
    void followUp.catch(() => {});
    backgroundCleanup = cleanup;
    return cleanup;
  };
  const detachCreateListeners = () => {
    clearTimeout(timer);
    if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
  };
  let sandbox: ArchilSandboxLike;
  try {
    sandbox = await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        if (opts.signal) {
          if (opts.signal.aborted) {
            cancelled = true;
            void startBackgroundCleanup();
            reject(cancelledBootError());
            return;
          }
          onAbort = () => {
            cancelled = true;
            void startBackgroundCleanup();
            reject(cancelledBootError());
          };
          opts.signal.addEventListener("abort", onAbort, { once: true });
        }
        if (opts.deadlineMs !== undefined) {
          timer = setTimeout(
            () => {
              timedOut = true;
              reject(
                new ProviderAdapterError(
                  "archil",
                  "infra",
                  `Archil sandbox create exceeded ${opts.deadlineMs}ms`,
                  504,
                ),
              );
            },
            Math.max(0, opts.deadlineMs),
          );
        }
      }),
    ]);
  } catch (error) {
    detachCreateListeners();
    if (timedOut || cancelled) {
      // A caller that tracks pending cleanups is told at once; everyone
      // else's create promise stays pending through the bounded cleanup,
      // within the shared budget, so the raced cleanup covers it.
      const cleanup = startBackgroundCleanup();
      if (!opts.trackPendingCleanup) await cleanup;
    } else if (!isArchilNameConflict(error)) {
      const cleanup = reconcileArchilFailedCreate(client, name);
      observeCleanupReport(
        cleanup,
        opts.trackPendingCleanup,
        opts.extraSecrets,
        { provider: "archil", target: name },
      );
      await cleanup;
    }
    throw classifyArchilError(error, { context: "create" });
  } finally {
    detachCreateListeners();
  }

  if (opts.signal?.aborted) {
    const cleanup = startBackgroundCleanup();
    if (!opts.trackPendingCleanup) await cleanup;
    throw cancelledBootError();
  }
  return sandbox;
}

/** Hands the command to bash unmodified when the image has one; `/bin/sh` on the default image is dash. */
function execUnderBash(): string {
  return `if command -v bash >/dev/null 2>&1; then exec bash -c "$${COMMAND_ENV}"; else eval "$${COMMAND_ENV}"; fi`;
}

/** `kill()` on a process, bounded so a dead socket cannot hold the caller. */
async function killArchilProcess(process: ArchilProcessLike): Promise<void> {
  const kill = process.kill().then(
    () => undefined,
    () => undefined,
  );
  const bound = new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, PROCESS_KILL_BUDGET_MS);
    (timer as { unref?: () => void }).unref?.();
  });
  await Promise.race([kill, bound]);
}

/** Drops a process's WebSocket handle. Never throws. */
async function disconnectArchilProcess(
  process: ArchilProcessLike,
): Promise<void> {
  try {
    await process.disconnect();
  } catch {
    // The transport is being discarded either way.
  }
}

function concatBytes(chunks: Uint8Array[], totalBytes: number): Uint8Array {
  if (chunks.length === 1) return chunks[0];
  const joined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

export interface ArchilExecCommandOptions {
  /**
   * Wrap the command in a PID-file process group so caller abort and timeout
   * can kill the whole guest process tree. Disabled for internal probes that
   * manage their own process groups (detached start/poll/kill, tar, rm).
   */
  wrapProcessGroup?: boolean;
}

async function execArchilCommand(
  sandbox: ArchilSandboxLike,
  command: string,
  opts: SessionExecOptions,
  execOpts?: ArchilExecCommandOptions,
): Promise<ExecResult> {
  const startedAt = Date.now();
  // Non-finite or non-positive timeouts must never reach the SDK, and a
  // huge one must not overflow the timer's 32-bit millisecond delay, which
  // would fire at once and report a command that never ran as timed out.
  const timeoutSeconds = Number.isFinite(opts.timeoutSeconds)
    ? Math.min(
        ARCHIL_MAX_EXEC_SECONDS,
        Math.max(1, Math.ceil(opts.timeoutSeconds)),
      )
    : 1;
  const timeoutMs = timeoutSeconds * 1000;
  const workdir = opts.cwd?.trim()
    ? assertSafeSandboxPath(opts.cwd)
    : undefined;
  const timedOut = () =>
    new ProviderAdapterError(
      "archil",
      "command",
      `Archil command timed out after ${timeoutSeconds}s`,
      408,
    );
  const aborted = () =>
    new ProviderAdapterError(
      "archil",
      "command",
      "Archil command was aborted",
      408,
    );
  if (opts.signal?.aborted) throw aborted();

  const pgidFile =
    execOpts?.wrapProcessGroup === false
      ? null
      : guestPgidFile(globalThis.crypto.randomUUID());
  let settled = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  /** The guest kill started by an abort or the backstop, awaited before the caller is told. */
  let guestKill: Promise<void> | null = null;
  let rejectGuard!: (error: ProviderAdapterError) => void;
  const guard = new Promise<never>((_, reject) => {
    rejectGuard = reject;
  });
  guard.catch(() => {});

  const clearBackstop = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };

  /**
   * Best-effort guest process-group kill, bounded to about 3 s and never
   * throwing. A process kill reaches the shell Archil started, not the
   * children it spawned, so the PID file the wrapper wrote is the only way
   * to reach those.
   */
  const killGuestProcessGroup = (): Promise<void> => {
    if (!pgidFile) return Promise.resolve();
    const killScript = buildProcessGroupKillCommand({ pidFile: pgidFile });
    const killExec = sandbox
      .run(killScript, {
        timeoutSeconds: Math.ceil(GUEST_KILL_BUDGET_MS / 1000),
      })
      .then(async (process) => {
        try {
          await process.wait();
        } finally {
          void disconnectArchilProcess(process);
        }
      })
      .then(
        () => undefined,
        () => undefined,
      );
    const bound = new Promise<void>((resolve) => {
      const boundTimer = setTimeout(resolve, GUEST_KILL_BUDGET_MS);
      (boundTimer as { unref?: () => void }).unref?.();
    });
    return Promise.race([killExec, bound]);
  };

  // Once settled (aborted, timed out, or completed), never forward stream
  // chunks to the caller's callbacks.
  const safeOnStdout = opts.onStdout
    ? (chunk: string): void => {
        if (!settled) opts.onStdout!(chunk);
      }
    : undefined;
  const safeOnStderr = opts.onStderr
    ? (chunk: string): void => {
        if (!settled) opts.onStderr!(chunk);
      }
    : undefined;

  if (opts.signal) {
    onAbort = () => {
      if (settled) return;
      settled = true;
      clearBackstop();
      rejectGuard(aborted());
      if (running) killing = killArchilProcess(running);
      guestKill = killGuestProcessGroup();
    };
    opts.signal.addEventListener("abort", onAbort, { once: true });
  }

  /** The running process once the SDK has started it; an abort kills it from here. */
  let running: ArchilProcessLike | undefined;
  /** The process kill in flight, which must finish before the socket is dropped. */
  let killing: Promise<void> | undefined;

  const run = async (): Promise<ExecResult> => {
    let stdout = "";
    let stderr = "";
    const decoders = { stdout: new TextDecoder(), stderr: new TextDecoder() };
    const forward = (stream: "stdout" | "stderr", bytes: Uint8Array): void => {
      const text = decoders[stream].decode(bytes, { stream: true });
      if (!text) return;
      if (stream === "stdout") {
        stdout += text;
        safeOnStdout?.(text);
      } else {
        stderr += text;
        safeOnStderr?.(text);
      }
    };
    const effectiveCommand = pgidFile
      ? wrapWithProcessGroup(execUnderBash(), pgidFile, true)
      : execUnderBash();
    // The command travels in the environment so no quoting layer can alter
    // it, and the output is not also collected by the SDK.
    const started = await sandbox.run(effectiveCommand, {
      env: { [COMMAND_ENV]: command },
      timeoutSeconds,
      collectOutput: false,
      ...(workdir ? { cwd: workdir } : {}),
    });
    running = started;
    if (settled) {
      // Abort or timeout fired while the start was still pending. The guest
      // may already be running the command, so the process and whatever it
      // has spawned are killed here.
      await Promise.all([killArchilProcess(started), killGuestProcessGroup()]);
      void disconnectArchilProcess(started);
      throw aborted();
    }
    timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      rejectGuard(timedOut());
      killing = killArchilProcess(started);
      guestKill = killGuestProcessGroup();
    }, timeoutMs + EXEC_BACKSTOP_GRACE_MS);
    (timer as { unref?: () => void }).unref?.();

    for await (const chunk of started.output) {
      if (settled) continue;
      forward(chunk.stream, chunk.data);
    }
    for (const stream of ["stdout", "stderr"] as const) {
      const tail = decoders[stream].decode();
      if (!tail || settled) continue;
      if (stream === "stdout") {
        stdout += tail;
        safeOnStdout?.(tail);
      } else {
        stderr += tail;
        safeOnStderr?.(tail);
      }
    }
    const result = await started.wait();
    if (result.status === "timed_out") throw timedOut();
    const reason = result.exitReason ? ` (${result.exitReason})` : "";
    if (result.status === "cancelled") {
      // Something outside this call killed the command, which is not an
      // Archil outage. Its children may have survived it.
      await killGuestProcessGroup();
      return {
        exitCode: Number.isInteger(result.exitCode) ? result.exitCode! : 137,
        stdout,
        stderr:
          stderr || `Archil process was cancelled before it finished${reason}`,
        durationMs: Math.max(1, Date.now() - startedAt),
      };
    }
    if (result.status === "failed") {
      throw new ProviderAdapterError(
        "archil",
        "setup",
        `Archil could not run the command${reason}`,
        400,
      );
    }
    // A non-zero exit is `completed` with that exit code, never `failed`.
    if (
      typeof result.exitCode !== "number" ||
      !Number.isInteger(result.exitCode)
    ) {
      return {
        exitCode: 1,
        stdout,
        // The exit reason is the only explanation when stderr is empty.
        stderr: stderr || (result.exitReason ?? ""),
        durationMs: Math.max(1, Date.now() - startedAt),
      };
    }
    return {
      exitCode: result.exitCode,
      stdout,
      stderr,
      durationMs: Math.max(1, Date.now() - startedAt),
    };
  };

  // Attach a no-op catch so the losing side of the race never surfaces an
  // unhandled rejection after the caller-visible promise has settled.
  const runPromise = run();
  runPromise.catch(() => {});

  try {
    return await Promise.race([runPromise, guard]);
  } catch (error) {
    // Settle at once, so no further output reaches the caller and no backstop
    // fires while the guest kill below is awaited.
    settled = true;
    clearBackstop();
    const classified = classifyArchilError(error, { context: "runtime" });
    // The server's own deadline also leaves orphans inside the process group.
    const kill =
      guestKill ?? (classified.status === 408 ? killGuestProcessGroup() : null);
    if (kill) await kill;
    throw classified;
  } finally {
    settled = true;
    clearBackstop();
    if (onAbort) opts.signal?.removeEventListener("abort", onAbort);
    const process = running;
    if (process) {
      void (killing ?? Promise.resolve()).then(() =>
        disconnectArchilProcess(process),
      );
    }
  }
}

/** Bounds one file transfer attempt; the SDK's stdio path has no deadline of its own. */
async function withTransferTimeout<T>(transfer: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const bound = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () =>
        reject(
          new ProviderAdapterError(
            "archil",
            "infra",
            `Archil file transfer exceeded ${ARCHIL_FILE_TRANSFER_TIMEOUT_MS}ms`,
            504,
          ),
        ),
      ARCHIL_FILE_TRANSFER_TIMEOUT_MS,
    );
    (timer as { unref?: () => void }).unref?.();
  });
  try {
    return await Promise.race([transfer, bound]);
  } finally {
    clearTimeout(timer);
  }
}

/** Wording the SDK uses when the process socket drops underneath a transfer. */
const TRANSFER_TRANSPORT_FAILURE =
  /Process connection|connection_closed|Process is disconnected/i;

/**
 * Runs one file transfer, repeating it once when the process socket dropped
 * underneath it. Only transfers are ever repeated: an upload lands through a
 * temporary file and an atomic rename, and a download only reads, so a second
 * attempt can neither duplicate nor cut a file short, whereas a command may
 * have side effects. Measured on 2026-12-28, about 1 transfer in 35 lost
 * its socket this way across the smoke runs and a 30-transfer probe.
 */
async function withTransferRetry<T>(attempt: () => Promise<T>): Promise<T> {
  try {
    return await withTransferTimeout(attempt());
  } catch (error) {
    const classified = classifyArchilError(error, { context: "runtime" });
    if (
      classified.failureClass !== "infra" ||
      !TRANSFER_TRANSPORT_FAILURE.test(classified.message)
    ) {
      throw classified;
    }
    return await withTransferTimeout(attempt());
  }
}

function recordOf(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function meter(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : null;
}

function isZeroRate(value: unknown): boolean {
  return typeof value === "number" && value <= 0;
}

/** An ISO 8601 string or a positive Unix timestamp. */
function hasReadableAsOf(value: unknown): boolean {
  if (typeof value === "string") return Number.isFinite(Date.parse(value));
  return typeof value === "number" && Number.isFinite(value) && value > 0;
}

function roundSix(value: number): number {
  return Number(value.toFixed(6));
}

/**
 * Settles cost from the per-sandbox usage endpoint, which reports the
 * account's own rates and the USD cost before allowances. Returns null when
 * a meter cannot be read, `as_of` is missing or unreadable, the plan prices
 * compute at zero, or nothing has accrued: a session that never crossed a UTC
 * minute boundary bills nothing, and the caller keeps its estimate. Compute only; the root disk's storage is billed elsewhere.
 */
export function archilUsageFromResponse(
  body: unknown,
): ProviderUsageSummary | null {
  const record = recordOf(body);
  if (record.success === false) return null;
  const data = recordOf(record.data ?? record);
  const vcpuHours = meter(data.vcpu_hours);
  const memoryGiBHours = meter(data.memory_gib_hours);
  const cost = meter(data.cost);
  if (vcpuHours === null || memoryGiBHours === null || cost === null) {
    return null;
  }
  if (vcpuHours === 0 && memoryGiBHours === 0 && cost === 0) return null;
  if (!hasReadableAsOf(data.as_of)) return null;
  const rates = recordOf(data.rates);
  if (isZeroRate(rates.vcpu_hour) && isZeroRate(rates.memory_gib_hour)) {
    return null;
  }
  return {
    costUsd: cost,
    exact: true,
    vcpuSeconds: roundSix(vcpuHours * 3600),
    memGiBSeconds: roundSix(memoryGiBHours * 3600),
    currency: "usd",
  };
}

/**
 * Reads one sandbox's usage from its region's control plane. Any failure
 * (404 for a sandbox that accrued nothing or is unknown, 503 while pricing
 * is unavailable, a transport error) answers null, so the delayed resettle
 * reads it again later.
 */
async function readArchilUsage(
  fetchImpl: ArchilFetch,
  creds: ResolvedArchilCredentials,
  sandboxId: string,
): Promise<ProviderUsageSummary | null> {
  const composed = composeAbortSignal(USAGE_READ_TIMEOUT_MS);
  try {
    const response = await fetchImpl(
      `${ARCHIL_CONTROL_BASE_URLS[creds.region]}/api/sandboxes/${encodeURIComponent(sandboxId)}/usage`,
      {
        headers: { Authorization: `Bearer ${creds.apiKey}` },
        redirect: "error",
        signal: composed.signal,
      },
    );
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return null;
    }
    const bytes = await readBoundedBytes(
      response,
      USAGE_READ_MAX_BYTES,
      () => new Error("Archil usage report exceeded the byte limit"),
      composed.signal,
    );
    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder().decode(bytes));
    } catch {
      return null;
    }
    return archilUsageFromResponse(body);
  } catch {
    return null;
  } finally {
    composed.dispose();
  }
}

type ExecInternal = (
  command: string,
  opts: SessionExecOptions,
) => Promise<ExecResult>;

function buildArchilSessionHandle(
  sandbox: ArchilSandboxLike,
  creds: ResolvedArchilCredentials,
  fetchImpl: ArchilFetch,
): SessionSandboxHandle {
  // Calls that exposed a port hold it: one that returned a URL keeps it for
  // the handle's lifetime, and one still waiting holds it until it settles.
  // An aborted call unexposes only when it was the last holder.
  const previewHolders = new Map<number, number>();
  // Ports whose exposure landed after the call that wanted it had left, while
  // another call still held the port: the port is public on the server, so
  // the last holder to leave without success still has to close it. A later
  // call that succeeds clears its port's record: it wants the port public.
  const abandonedExposures = new Set<number>();
  // The unexpose still in flight for a port, so a later expose on the same
  // port waits for the close instead of racing it.
  const pendingUnexposures = new Map<number, Promise<void>>();
  const acquirePreviewHold = (port: number): void => {
    previewHolders.set(port, (previewHolders.get(port) ?? 0) + 1);
  };
  const releasePreviewHold = (port: number): boolean => {
    const remaining = (previewHolders.get(port) ?? 1) - 1;
    if (remaining <= 0) previewHolders.delete(port);
    else previewHolders.set(port, remaining);
    return remaining <= 0;
  };
  /**
   * One close of a public port: a transient refusal is retried a few times
   * with short waits, inside the pending entry a later expose waits on. A
   * sandbox that is already gone cannot have a public port, which counts
   * as closed.
   */
  const closePortWithRetries = async (port: number): Promise<void> => {
    for (const delayMs of UNEXPOSE_RETRY_DELAYS_MS) {
      if (delayMs > 0) await wait(delayMs);
      try {
        await sandbox.unexposePort(port);
        return;
      } catch (error) {
        if (
          isArchilSandboxGone(
            classifyArchilError(error, { context: "runtime" }),
          )
        ) {
          return;
        }
      }
    }
    throw new Error(`archil preview port ${port} close failed after retries`);
  };
  /**
   * Closes a port through the one path every call site takes: it clears
   * the port's abandoned-landing record, remembers the close while it runs
   * so a later expose waits for it, and swallows its own failure so no
   * caller is disturbed. A close whose every attempt failed is recorded
   * again, so the next failing last holder tries once more.
   */
  const unexposeAbandonedPort = (port: number): Promise<void> => {
    abandonedExposures.delete(port);
    const pending = pendingUnexposures.get(port) ?? Promise.resolve();
    const unexpose = pending
      .then(() => closePortWithRetries(port))
      .catch(() => {
        // Every attempt failed: the port is still public and nothing is
        // closing it, so a later failing last holder must try again.
        abandonedExposures.add(port);
      })
      .finally(() => {
        if (pendingUnexposures.get(port) === unexpose) {
          pendingUnexposures.delete(port);
        }
      });
    pendingUnexposures.set(port, unexpose);
    return unexpose;
  };

  // User-facing exec wraps the command in a PID-file process group so caller
  // abort and timeout kill the whole guest process tree.
  const execUser = async (
    command: string,
    opts: SessionExecOptions,
  ): Promise<ExecResult> => await execArchilCommand(sandbox, command, opts);

  // Internal probes manage their own process groups (detached start/poll/kill)
  // or are short-lived file operations, so they run without the wrapper.
  const execInternal: ExecInternal = async (command, opts) =>
    await execArchilCommand(sandbox, command, opts, {
      wrapProcessGroup: false,
    });

  const fileTooLarge = (label: "Remote file" | "Archive", maxBytes: number) =>
    new ProviderAdapterError(
      "archil",
      "setup",
      `${label} exceeds ${maxBytes} bytes limit`,
      413,
    );
  const fileMissing = () =>
    new ProviderAdapterError(
      "archil",
      "setup",
      "Remote file does not exist",
      404,
    );

  /**
   * The SDK renames its upload into place inside the guest, and a transfer
   * cannot be aborted. So the SDK only ever writes a staging file, and the
   * destination is replaced here, once the transfer met its deadline. A
   * transfer that lands late is removed instead.
   */
  const writeBytes = async (path: string, bytes: Uint8Array): Promise<void> => {
    const staged = `${path.slice(0, path.lastIndexOf("/") + 1)}.kubik-upload-${globalThis.crypto.randomUUID()}`;
    const discardStaged = async (): Promise<void> => {
      await execInternal(`rm -f ${shellQuote(staged)}`, {
        timeoutSeconds: FILE_PROBE_TIMEOUT_SECONDS,
      }).catch(() => {});
    };
    let upload: Promise<void> | undefined;
    try {
      await withTransferRetry(() => {
        upload = sandbox.files.uploadFile(bytes, staged);
        return upload;
      });
    } catch (error) {
      void upload?.then(discardStaged, discardStaged);
      throw classifyArchilError(error, { context: "runtime" });
    }
    const target = shellQuote(path);
    const moved = await execInternal(
      `if [ -d ${target} ]; then echo 'target is a directory' >&2; exit 1; fi; mv -f ${shellQuote(staged)} ${target}`,
      { timeoutSeconds: FILE_PROBE_TIMEOUT_SECONDS },
    );
    if (moved.exitCode !== 0) {
      await discardStaged();
      throw new ProviderAdapterError(
        "archil",
        "infra",
        `Archil file upload failed: ${moved.stderr.trim() || `exit code ${moved.exitCode}`}`,
        502,
      );
    }
  };

  /**
   * Reads at most `maxBytes` of a file. The size probe that runs first can
   * be stale, so the stream itself is cut off as soon as it crosses the
   * limit: a file that grew is never buffered in full to be rejected after.
   */
  const readBytes = async (
    path: string,
    maxBytes: number,
    label: "Remote file" | "Archive",
  ): Promise<Uint8Array> => {
    let overLimit = false;
    let latest: Uint8Array = new Uint8Array(0);
    const download = async (): Promise<void> => {
      // Fresh state per attempt, so a repeated download never stacks slices.
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      await sandbox.files.downloadFile(path, (chunk) => {
        if (overLimit) return;
        if (totalBytes + chunk.byteLength > maxBytes) {
          overLimit = true;
          // The SDK kills the reader and wraps this failure; it is unwrapped below.
          throw new Error("transfer limit");
        }
        totalBytes += chunk.byteLength;
        chunks.push(chunk);
      });
      latest = concatBytes(chunks, totalBytes);
    };
    try {
      await withTransferRetry(download);
    } catch (error) {
      if (overLimit) throw fileTooLarge(label, maxBytes);
      throw classifyArchilError(error, { context: "runtime" });
    }
    if (overLimit) throw fileTooLarge(label, maxBytes);
    return latest;
  };

  return {
    nativeId: sandbox.id,

    exec: execUser,

    async startDetached(
      command: string,
      opts?: { cwd?: string; cmdId?: string },
    ): Promise<DetachedStartResult> {
      const cmdToken = (opts?.cmdId ?? globalThis.crypto.randomUUID())
        .replace(/[^a-zA-Z0-9_-]/g, "")
        .slice(0, 48);
      const res = await execInternal(
        buildFileBackedDetachedStartScript({
          jobDir: `${GUEST_JOBS_DIR}/${cmdToken}`,
          command,
          cwd: opts?.cwd,
        }),
        { timeoutSeconds: 30 },
      );
      const pid = parseFileBackedDetachedStartPid("archil", res);
      return { remoteCommandRef: `${cmdToken}:${pid}`, pid };
    },

    async pollDetached(
      remoteCommandRef: string,
      opts: DetachedPollOptions,
    ): Promise<DetachedPollResult> {
      const lost: DetachedPollResult = {
        status: "lost",
        stdoutChunk: "",
        stderrChunk: "",
        nextStdoutOffset: opts.stdoutOffset,
        nextStderrOffset: opts.stderrOffset,
      };
      const colonIdx = remoteCommandRef.indexOf(":");
      const cmdToken =
        colonIdx > 0 ? remoteCommandRef.slice(0, colonIdx) : remoteCommandRef;
      if (!/^[a-zA-Z0-9_-]{4,64}$/.test(cmdToken)) {
        return lost;
      }
      try {
        const res = await execInternal(
          buildFileBackedDetachedPollScript(
            `${GUEST_JOBS_DIR}/${cmdToken}`,
            opts.stdoutOffset,
            opts.stderrOffset,
            opts.maxBytes,
          ),
          { timeoutSeconds: 15 },
        );
        // Fail closed: a non-zero probe exit means the poll script itself
        // failed, so never silently report "running" from partial output.
        if (res.exitCode !== 0) {
          throw new ProviderAdapterError(
            "archil",
            "infra",
            res.stderr || "Archil detached poll probe failed",
            502,
          );
        }
        return parseFileBackedDetachedPollOutput("archil", res.stdout, opts);
      } catch (error) {
        if (isArchilSandboxGone(error)) return lost;
        throw classifyArchilError(error, { context: "runtime" });
      }
    },

    async killDetached(remoteCommandRef: string): Promise<void> {
      const pid = parseDetachedRemotePid(remoteCommandRef);
      if (pid === null) return;

      try {
        const res = await execInternal(buildDetachedPidKillCommand(pid), {
          timeoutSeconds: 15,
        });
        // The script always exits 0, so anything else means it never finished.
        if (res.exitCode !== 0) {
          throw new ProviderAdapterError(
            "archil",
            "infra",
            res.stderr || "Archil detached kill failed",
            502,
          );
        }
      } catch (error) {
        if (isArchilSandboxGone(error)) return;
        throw classifyArchilError(error, { context: "runtime" });
      }
    },

    async writeFile(path: string, bytes: Uint8Array): Promise<void> {
      await writeBytes(assertSafeSandboxPath(path), bytes);
    },

    async readFile(path: string, maxBytes: number): Promise<Uint8Array> {
      const safePath = assertSafeSandboxPath(path);
      const sizeRes = await execInternal(
        buildRemoteRegularFileSizeProbeCommand(shellQuote(safePath)),
        { timeoutSeconds: FILE_PROBE_TIMEOUT_SECONDS },
      );
      assertRemoteRegularFileProbeWithinLimit(sizeRes, maxBytes, "archil");
      const sizeText = sizeRes.stdout.trim();
      if (sizeText === "MISSING") throw fileMissing();
      return await readBytes(safePath, maxBytes, "Remote file");
    },

    async uploadArchive(dir: string, tarGzBytes: Uint8Array): Promise<void> {
      await uploadGuestArchive({
        providerId: "archil",
        dir,
        tarGzBytes,
        writeBytes,
        exec: execInternal,
        timeoutSeconds: FILE_EXEC_TIMEOUT_SECONDS,
      });
    },

    async downloadArchive(dir: string, maxBytes: number): Promise<Uint8Array> {
      return await downloadGuestArchive({
        providerId: "archil",
        dir,
        maxBytes,
        exec: execInternal,
        readBytes: async (path, _probedBytes, limit) =>
          await readBytes(path, limit, "Archive"),
        timeoutSeconds: FILE_EXEC_TIMEOUT_SECONDS,
      });
    },

    async renewTtl(
      ttlSeconds: number,
    ): Promise<{ providerRenewed: boolean; note?: string }> {
      const safeTtl = Number.isFinite(ttlSeconds)
        ? Math.max(1, Math.ceil(ttlSeconds))
        : 1;
      // Archil measures the deadline from now, so the margin keeps the
      // provider's deadline behind Kubik's own reaper for the same TTL.
      const targetSeconds = clampArchilTtlSeconds(
        safeTtl + SESSION_TIMEOUT_MARGIN_SECONDS,
      );
      try {
        await sandbox.setTimeout(targetSeconds);
      } catch (error) {
        const classified = classifyArchilError(error, { context: "runtime" });
        // The plan's session cap or a permission refused the longer timeout;
        // the sandbox keeps its current deadline and the caller is told.
        if (classified.status === 403) {
          return {
            providerRenewed: false,
            note: `Archil refused a ${safeTtl}s timeout: ${classified.message}`,
          };
        }
        throw classified;
      }
      if (safeTtl > ARCHIL_MAX_TTL_SECONDS) {
        return {
          providerRenewed: false,
          note: `Archil caps a sandbox at ${ARCHIL_MAX_TTL_SECONDS}s, short of the requested ${safeTtl}s`,
        };
      }
      return { providerRenewed: true };
    },

    async getPreviewUrl(
      port: number,
      opts?: AdapterPreviewUrlOptions,
    ): Promise<PreviewUrl> {
      throwIfPreviewAborted(opts?.signal);
      const validPort = assertPreviewPort("archil", port);
      if (opts?.access === "signed") {
        throw previewUnsupportedError(
          "archil",
          'Archil preview URLs are public only; request access "public" or "auto"',
        );
      }
      acquirePreviewHold(validPort);
      // Exactly one release per call: the abort paths release at the moment
      // the call stops waiting, and a late landing never releases twice.
      let holdReleased = false;
      const releaseHold = (): boolean => {
        if (holdReleased) return false;
        holdReleased = true;
        return releasePreviewHold(validPort);
      };
      // True once this call's own exposure landed, whatever it did after.
      let landed = false;
      // True once the after-abort branch already closed or recorded this
      // call's landing, so the catch does not decide for it a second time.
      let landingHandledByAbort = false;
      try {
        // The SDK call carries no signal, so the caller's abort races it
        // here; a port that lands after the abort is unexposed at once, but
        // only when no other call on this handle still holds it. A port an
        // unexpose is still closing is not exposed again until that close
        // settles: the expose waits for it within a bound, and an abort
        // during the wait rejects at once without ever exposing.
        const expose = async (): Promise<string> => {
          const closing = pendingUnexposures.get(validPort);
          if (closing !== undefined) {
            await waitForPendingUnexpose(closing, validPort);
            throwIfPreviewAborted(opts?.signal);
          }
          return await sandbox.exposePort(validPort);
        };
        const hostname = await racePreviewAbort(expose(), opts?.signal, () => {
          // The late landing can run before this call's own release, so
          // its hold is discounted either way: the port closes only when
          // no other call on this handle still holds it.
          const holders = previewHolders.get(validPort) ?? 0;
          if (holders - (holdReleased ? 0 : 1) <= 0) {
            void unexposeAbandonedPort(validPort);
          } else {
            // Another call still holds the port, but this landing's
            // caller is gone: if that holder later leaves without
            // success, the port must still close.
            abandonedExposures.add(validPort);
          }
        });
        landed = true;
        if (opts?.signal?.aborted) {
          // A cancelled call must not leave a public port behind, unless a
          // sibling on this handle still holds it. The close starts but does
          // not hold the caller: the rejection must be prompt.
          landingHandledByAbort = true;
          if (releaseHold()) {
            void unexposeAbandonedPort(validPort);
          } else {
            // The landing's caller is gone while a sibling still holds the
            // port; that sibling's own outcome now decides whether it stays.
            abandonedExposures.add(validPort);
          }
          throwIfPreviewAborted(opts.signal);
        }
        // Archil returns a bare hostname; every exposed port is served over TLS.
        const rawUrl = /^[a-z][a-z0-9+.-]*:\/\//i.test(hostname)
          ? hostname
          : `https://${hostname}`;
        const url = assertHttpsPreviewUrl("archil", rawUrl);
        // Only a URL this call accepted makes the landing wanted: the record
        // of an earlier landing nobody wanted stops counting now, and this
        // call keeps its hold for the handle's lifetime.
        abandonedExposures.delete(validPort);
        return {
          url,
          access: "public",
          port: validPort,
          expiresAt: null,
        };
      } catch (error) {
        // A call that gave up or never confirmed a port holds none; a late
        // landing above decides the unexpose from the remaining holders.
        const wasLastHolder = releaseHold();
        if (!landingHandledByAbort && landed) {
          // This call's own landing produced no URL it accepted, so the port
          // is public and unwanted: the last holder closes it, and a port
          // other calls still hold is recorded for its last holder to close.
          if (wasLastHolder) {
            void unexposeAbandonedPort(validPort);
          } else {
            abandonedExposures.add(validPort);
          }
        } else if (wasLastHolder && abandonedExposures.has(validPort)) {
          void unexposeAbandonedPort(validPort);
        }
        throw classifyArchilError(error, { context: "runtime" });
      }
    },

    async getUsageSummary(): Promise<ProviderUsageSummary | null> {
      // Read while the sandbox still exists: one that accrued nothing leaves
      // no readable record once deleted.
      return await readArchilUsage(fetchImpl, creds, sandbox.id);
    },

    async kill(): Promise<void> {
      await deleteArchilSandbox(sandbox);
    },

    async dispose(): Promise<void> {
      try {
        await sandbox.processes?.disconnect?.();
      } catch {
        // Dropping the process transport never affects the sandbox.
      }
    },
  };
}

export function createArchilAdapter(
  clientFactory: ArchilClientFactory = defaultArchilClientFactory,
  env: ProviderEnv = getDefaultProcessEnv(),
  fetchImpl: ArchilFetch = defaultArchilFetch,
): SandboxProviderAdapter {
  return {
    descriptor: ARCHIL_DESCRIPTOR,

    configured(creds?: ProviderCredentials): boolean {
      return resolveArchilCredentials(creds, env) !== null;
    },

    async create(
      spec: SandboxCreateSpec,
      creds?: ProviderCredentials,
    ): Promise<SandboxHandle> {
      const resolved = requireArchilCredentials(creds, env);
      const client = await buildClient(clientFactory, resolved);
      const lifetimeSeconds = Number.isFinite(spec.timeoutSeconds)
        ? Math.max(1, Math.ceil(spec.timeoutSeconds))
        : 1;
      let sandbox: ArchilSandboxLike;
      try {
        sandbox = await createArchilSandbox(
          client,
          buildArchilCreateRequest(
            "run",
            spec.runId,
            spec.attemptNumber,
            spec.size ?? ARCHIL_DESCRIPTOR.sizeTable.default,
            lifetimeSeconds + RUN_TIMEOUT_MARGIN_SECONDS,
          ),
          {
            deadlineMs: spec.createTimeoutMs,
            signal: spec.signal,
            trackPendingCleanup: spec.trackPendingCleanup,
            extraSecrets: [resolved.apiKey],
          },
        );
      } catch (error) {
        throw reclassifySizeRejection(
          "archil",
          classifyArchilError(error, { context: "create" }),
          spec.size,
        );
      }

      return {
        nativeId: sandbox.id,

        async exec(command: string, opts: ExecOptions): Promise<ExecResult> {
          return await execArchilCommand(sandbox, command, opts);
        },

        async kill(): Promise<void> {
          await deleteArchilSandbox(sandbox);
        },
      };
    },

    async killByRef(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<void> {
      const resolved = requireArchilCredentials(creds, env);
      const client = await buildClient(clientFactory, resolved);
      let sandbox: ArchilSandboxLike;
      try {
        sandbox = await client.sandboxes.get(sandboxRef);
      } catch (error) {
        // A sandbox that is already gone counts as killed.
        if (isArchilNotFound(error)) return;
        throw classifyArchilError(error, { context: "runtime" });
      }
      await deleteArchilSandbox(sandbox);
    },

    async createSessionSandbox(
      spec: SessionCreateSpec,
      creds?: ProviderCredentials,
    ): Promise<SessionSandboxHandle> {
      const resolved = requireArchilCredentials(creds, env);
      const client = await buildClient(clientFactory, resolved);
      let sandbox: ArchilSandboxLike;
      try {
        sandbox = await createArchilSandbox(
          client,
          buildArchilCreateRequest(
            "session",
            spec.sessionId,
            spec.attemptNumber,
            spec.size ?? ARCHIL_DESCRIPTOR.sizeTable.default,
            // The session starts with its TTL; `renewTtl` moves the deadline
            // when a renewal needs more time.
            spec.ttlSeconds + SESSION_TIMEOUT_MARGIN_SECONDS,
            spec.image,
          ),
          {
            deadlineMs:
              spec.createTimeoutMs ??
              (spec.image ? IMAGE_SESSION_CREATE_DEADLINE_MS : undefined),
            signal: spec.signal,
            trackPendingCleanup: spec.trackPendingCleanup,
            extraSecrets: [resolved.apiKey],
          },
        );
      } catch (error) {
        throw reclassifySizeRejection(
          "archil",
          classifyArchilError(error, { context: "create" }),
          spec.size,
          spec.image,
        );
      }
      return buildArchilSessionHandle(sandbox, resolved, fetchImpl);
    },

    async connectSessionSandbox(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<SessionSandboxHandle> {
      const resolved = requireArchilCredentials(creds, env);
      const client = await buildClient(clientFactory, resolved);
      let sandbox: ArchilSandboxLike;
      try {
        sandbox = await client.sandboxes.get(sandboxRef);
      } catch (error) {
        throw classifyArchilError(error, { context: "runtime" });
      }
      // A paused sandbox resumes on the next process connection; a stopped
      // or failed one has lost its memory, so the session cannot continue.
      if (sandbox.status !== "running" && sandbox.status !== "paused") {
        throw sandboxGoneError(
          `Archil sandbox is ${sandbox.status} instead of running`,
        );
      }
      return buildArchilSessionHandle(sandbox, resolved, fetchImpl);
    },

    async getUsageByRef(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<ProviderUsageSummary | null> {
      const resolved = resolveArchilCredentials(creds, env);
      if (!resolved) return null;
      return await readArchilUsage(fetchImpl, resolved, sandboxRef);
    },
  };
}
