/**
 * InstaBox adapter built on the InstaBox REST API with plain `fetch`.
 *
 * No Provider SDK is needed, so nothing is added to `externalPackages`
 * and the same code runs on Node, Bun and in Convex actions. Every wire
 * detail (paths, headers, the exec body, the file routes, the port
 * publish payload and the background job scripts the guest runs) was
 * ported from `@insforge/instabox-sdk` 0.11.0, so requests are identical
 * to what the vendored SDK sent.
 */
import {
  assertHttpsPreviewUrl,
  assertPreviewPort,
  isPreviewAbortError,
  throwIfPreviewAborted,
  previewUnsupportedError,
  type AdapterPreviewUrlOptions,
  ProviderAdapterError,
  type DetachedPollOptions,
  type DetachedPollResult,
  type DetachedStartResult,
  type ExecOptions,
  type ExecResult,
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
  type TrackPendingCleanup,
} from "./adapter.js";
import {
  assertSafeSandboxPath,
  createTarGz,
  extractTarGz,
  shellQuote,
} from "./archive.js";
import { PROVIDER_CATALOG } from "./catalog.js";
import { getDefaultProcessEnv, type ProviderEnv } from "./env.js";
import { redactSensitiveText } from "../redaction.js";
import {
  observeCleanupReport,
  reconcileFailedCreate,
  type LateCreate,
  followUpFinalReport,
  type MissedDelete,
} from "./failedCreateReconciliation.js";
import {
  composeAbortSignal,
  createRestClient,
  readBoundedBytes,
  type RestClient,
  type RestRawResponse,
} from "./restClient.js";
import { base64ToUint8Array, decodeUtf8BoundarySafe } from "./utf8.js";

export const INSTABOX_DESCRIPTOR: ProviderDescriptor = PROVIDER_CATALOG.find(
  (p) => p.id === "instabox",
)!;

const DEFAULT_INSTABOX_API_URL = "https://api.instabox.sh";
const MAX_EXEC_TIMEOUT_MS = 600_000;
/**
 * Deadline of the operation wait a create boots through. Create-to-ready on
 * 2026-12-31, docs/research/provider-request-timings.md: 7 session creates,
 * slowest 10,960 ms end to end, with 90 operation GETs in between, slowest
 * 331 ms.
 */
const CREATE_OP_TIMEOUT_MS = 90_000;
/**
 * Deadline of one plain request; exec and file requests carry their own.
 * Plain requests on 2026-12-31, docs/research/provider-request-timings.md:
 * 10 create POSTs slowest 859 ms, 90 operation GETs slowest 331 ms,
 * 13 delete requests slowest 641 ms.
 */
const REQUEST_TIMEOUT_MS = 30_000;
/**
 * The total time one delete may spend waiting out a 409 refusal: the API
 * keeps a machine with an active operation undeletable, and a boot runs
 * for seconds, so the wait is long enough to cover one and short enough
 * to stay inside the failed-create recovery's budget. No direct duration
 * sample: the 2 live 409 waits on 2026-12-31
 * (docs/research/provider-request-timings.md) were not timed; the boot one
 * covers ran to 10,960 ms end to end at the slowest.
 */
const KILL_CONFLICT_WAIT_MS = 30_000;
/**
 * The backoff between delete retries when no operation can be learned. Not
 * measured: the pause is client-side and was never timed, and of the 4 live
 * 409 refusals on 2026-12-31
 * (docs/research/provider-request-timings.md) only 2 were met by this
 * code's retry.
 */
const KILL_CONFLICT_BACKOFF_MS = 500;
/** Longest JSON reply read from the API; an operation or lease reply is a few hundred bytes. */
const MAX_REPLY_BYTES = 4 * 1024 * 1024;
/** Added to a command's own timeout to get the request deadline, as the vendor SDK did. */
const EXEC_DEADLINE_GRACE_MS = 30_000;
/** Default command window used when a caller gives no timeout, as the vendor SDK did. */
const EXEC_DEFAULT_SECONDS = 60;
/**
 * Deadline of one file-content read. File reads on 2026-12-31,
 * docs/research/provider-request-timings.md: 8 file content GETs slowest
 * 2,289 ms; one whole 6 MiB read took 24,072 ms (1 sample).
 */
const FILE_READ_TIMEOUT_MS = 300_000;
/**
 * Floor and ceiling for one file upload, plus the throughput a deadline
 * assumes. File writes on 2026-12-31,
 * docs/research/provider-request-timings.md: 8 file PUTs slowest 4,194 ms;
 * one whole 6 MiB write took 4,216 ms (1 sample).
 */
const FILE_WRITE_MIN_TIMEOUT_MS = 300_000;
const FILE_WRITE_MAX_TIMEOUT_MS = 7_320_000;
const FILE_WRITE_BYTES_PER_SECOND = 65_536;
/** Longest stdin one exec request may carry, as the API refuses more. */
const MAX_EXEC_STDIN_BYTES = 1024 * 1024;

/** InstaBox reserves the desktop port and Orca's control port from publication. */
const INSTABOX_RESERVED_PREVIEW_PORTS = new Set([5901, 6768]);

const SETUP_CODES = new Set([
  "spec_not_allowed",
  "template_not_allowed",
  "retired_option",
  "bad_request",
  "missing_api_key",
  "permission_denied",
  "insufficient_scope",
  "not_found",
  "unknown_field",
  "file_too_large",
  "background_unsupported",
]);

const INFRA_CODES = new Set([
  "credit_exhausted",
  "quota_exceeded",
  "rate_limited",
  "concurrency_limit",
  "operation_timeout",
  "operation_failed",
  "service_unavailable",
]);

export interface InstaboxOperationLike {
  id: string;
  machineId: string;
  state: "queued" | "running" | "succeeded" | "failed";
  error?: {
    code?: string;
    message?: string;
    status?: number;
  } | null;
}

/** The slice of `GET /v1/machines/{id}` the adapter reads. */
export interface InstaboxMachineLike {
  id?: string;
  operationId?: string | null;
}

/** Response of `POST /v1/machines/{id}/exec`. */
export interface InstaboxCommandResultLike {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  truncated?: boolean;
  error?: string;
}

export interface InstaboxSandboxUsageLike {
  runningSeconds: number;
  vcpuSeconds: number;
  memGiBSeconds: number;
  diskGiBSeconds?: number;
  gpuUSD?: number;
}

/** Response of `POST /v1/machines/{id}/ports`, the fields the adapter uses. */
export interface InstaboxPublishedPortLike {
  port: number;
  url: string;
  access: "public" | "private";
  token?: string;
  tokenUrl?: string;
}

/** Ack of `PUT /v1/machines/{id}/files`, checked against what was sent. */
export interface InstaboxWriteAckLike {
  path?: string;
  size?: number;
  sha256?: string;
}

export interface InstaboxCreateMachinePayload {
  name: string;
  templateId: string;
  vault: false;
  secrets: [];
  envSecrets: [];
  deleteAfterSeconds: number;
  archiveSeconds: number;
  metadata: Record<string, string>;
}

/**
 * The reduced create the fallback path sends, exactly what the vendor SDK's
 * own create built: none of the fields an older server refuses.
 */
export interface InstaboxFallbackCreatePayload {
  name: string;
  templateId: string;
  vault: false;
  archiveSeconds: number;
  metadata: Record<string, string>;
}

interface ResolvedInstaboxCredentials {
  apiKey: string;
  apiUrl: string;
}

function resolveInstaboxCredentials(
  creds: ProviderCredentials | undefined,
  env: ProviderEnv,
): ResolvedInstaboxCredentials | null {
  const fromCreds = creds?.instaboxApiKey?.trim();
  const apiUrl = DEFAULT_INSTABOX_API_URL;

  if (fromCreds) {
    return { apiKey: fromCreds, apiUrl };
  }
  if (creds?.byokOnly) {
    return null;
  }

  const fromEnv = env.INSTABOX_API_KEY?.trim();
  if (!fromEnv) {
    return null;
  }
  return { apiKey: fromEnv, apiUrl };
}

function buildMachineName(runId: string, attemptNumber: number): string {
  const cleanRun = runId
    .slice(-8)
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "x");
  const suffix = globalThis.crypto
    .randomUUID()
    .replace(/[^a-z0-9]/g, "")
    .slice(0, 8);
  return `kubik-${cleanRun}-${attemptNumber}-${suffix}`.slice(0, 48);
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(signal.reason as Error);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal!.reason as Error);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isCommandExitErrorLike(
  err: unknown,
): err is InstaboxCommandResultLike & { message?: string } {
  if (!err || typeof err !== "object") return false;
  const record = err as Record<string, unknown>;
  return (
    record.name === "CommandExitError" ||
    (typeof record.exitCode === "number" &&
      typeof record.timedOut === "boolean" &&
      typeof record.stdout === "string" &&
      typeof record.stderr === "string")
  );
}

function extractErrorDetails(err: unknown): {
  name: string;
  code: string;
  status: number | undefined;
  message: string;
} {
  if (err instanceof Error) {
    const record = err as Error & {
      code?: unknown;
      status?: unknown;
      statusCode?: unknown;
    };
    return {
      name: err.name || err.constructor?.name || "",
      code: typeof record.code === "string" ? record.code : "",
      status:
        typeof record.status === "number"
          ? record.status
          : typeof record.statusCode === "number"
            ? record.statusCode
            : undefined,
      message: err.message || "InstaBox error",
    };
  }
  if (err && typeof err === "object") {
    const record = err as Record<string, unknown>;
    return {
      name: typeof record.name === "string" ? record.name : "",
      code: typeof record.code === "string" ? record.code : "",
      status:
        typeof record.status === "number"
          ? record.status
          : typeof record.statusCode === "number"
            ? record.statusCode
            : undefined,
      message:
        typeof record.message === "string" ? record.message : "InstaBox error",
    };
  }
  return {
    name: "",
    code: "",
    status: undefined,
    message: String(err),
  };
}

function isNotFoundError(err: unknown): boolean {
  const details = extractErrorDetails(err);
  return details.status === 404 || details.code === "not_found";
}

/**
 * True when the API refused a delete because the machine has an operation
 * still running. Matched on the status alone: the message text belongs to
 * the server and may change.
 */
function isConflictError(err: unknown): boolean {
  return extractErrorDetails(err).status === 409;
}

export function classifyInstaboxError(err: unknown): ProviderAdapterError {
  if (err instanceof ProviderAdapterError) {
    return err;
  }

  const { name, code, status, message } = extractErrorDetails(err);

  if (SETUP_CODES.has(code)) {
    return new ProviderAdapterError(
      "instabox",
      "setup",
      message,
      status ?? 400,
    );
  }

  if (
    status === 402 ||
    status === 429 ||
    INFRA_CODES.has(code) ||
    name === "InstaboxTimeoutError" ||
    status === 408 ||
    (status !== undefined && status >= 500) ||
    /timed?\s*out/i.test(message)
  ) {
    return new ProviderAdapterError("instabox", "infra", message, status);
  }

  if (
    name === "InstaboxAuthError" ||
    status === 400 ||
    status === 401 ||
    status === 403 ||
    status === 404 ||
    status === 422
  ) {
    return new ProviderAdapterError("instabox", "setup", message, status);
  }

  return new ProviderAdapterError("instabox", "infra", message, status);
}

/**
 * The error a connection threw, or an expired deadline, as an Error that keeps
 * its name and has the key scrubbed from its message. Nothing else of the
 * original is carried over, because its other fields can hold the key too.
 */
function scrubbedNetworkError(
  error: unknown,
  redact: (text: string) => string,
): Error {
  const { name, message } = extractErrorDetails(error);
  const scrubbed = new Error(redact(message));
  if (name) scrubbed.name = name;
  return scrubbed;
}

/** The transport and its key redaction, shared by every machine operation. */
interface InstaboxContext {
  readonly rest: RestClient;
  /** Scrubs the API key out of any text an operation builds an error from. */
  readonly redact: (text: string) => string;
  /** The key every request carries, reported as a cleanup secret. */
  readonly apiKey: string;
}

/** The pinned transport for one key against the API, with its redaction. */
function instaboxRest(
  fetcher: typeof fetch,
  apiKey: string,
  apiUrl: string,
): InstaboxContext {
  // An error response can echo the key back in its message or its code. The
  // client scrubs only the errors it builds itself, so the hooks that read
  // the response scrub the key out of what they build.
  const redact = (text: string): string => redactSensitiveText(text, [apiKey]);
  return {
    redact,
    apiKey,
    rest: createRestClient({
      providerId: "instabox",
      origin: apiUrl,
      fetcher: (input, init) => fetcher(input, init),
      headers: () => ({ "X-API-Key": apiKey, Accept: "application/json" }),
      timeoutMs: REQUEST_TIMEOUT_MS,
      maxBodyBytes: MAX_REPLY_BYTES,
      secrets: [apiKey],
      // The same error shape the API client has always thrown, so every caller
      // keeps classifying it through `classifyInstaboxError`.
      classifyError: ({ status, statusText, parsed }) => {
        const body = parsed as Record<string, unknown> | null;
        const apiErr =
          body?.error && typeof body.error === "object"
            ? (body.error as Record<string, unknown>)
            : body;
        const errCode =
          typeof apiErr?.code === "string" ? redact(apiErr.code) : "http_error";
        const errMsg = redact(
          typeof apiErr?.message === "string"
            ? apiErr.message
            : statusText || `HTTP ${status}`,
        );
        return Object.assign(new Error(errMsg), {
          name:
            status === 401 || status === 403
              ? "InstaboxAuthError"
              : "InstaboxError",
          status,
          code: errCode,
        });
      },
      // A failed connection or an expired deadline keeps its name, with the key
      // scrubbed from its message.
      onNetworkError: (error) => scrubbedNetworkError(error, redact),
    }),
  };
}

/** Sends one JSON or binary request to the pinned API and reads its 2xx body. */
async function fetchInstaboxJson<T>(
  ctx: InstaboxContext,
  path: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    json?: unknown;
    bytes?: Uint8Array<ArrayBuffer>;
    signal?: AbortSignal;
    timeoutMs?: number;
  } = {},
): Promise<T> {
  const text = await ctx.rest.text({
    path,
    ...(init.method === undefined ? {} : { method: init.method }),
    ...(init.headers === undefined ? {} : { headers: init.headers }),
    ...(init.json === undefined ? {} : { json: init.json }),
    ...(init.bytes === undefined ? {} : { bytes: init.bytes }),
    ...(init.signal === undefined ? {} : { signal: init.signal }),
    ...(init.timeoutMs === undefined ? {} : { timeoutMs: init.timeoutMs }),
  });
  // An empty body is the API's own "nothing to report"; a non-empty body
  // that is not JSON is a broken reply rather than an empty one.
  if (text.trim() === "") {
    return {} as T;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw instaboxError(
      ctx.redact("InstaBox returned a body that is not valid JSON"),
      "invalid_response",
      502,
    );
  }
  return (parsed ?? {}) as T;
}

function instaboxError(
  message: string,
  code: string,
  status?: number,
): Error & { code: string; status?: number } {
  return Object.assign(new Error(message), {
    name: "InstaboxError",
    code,
    ...(status === undefined ? {} : { status }),
  });
}

/** A fresh `Idempotency-Key`, as the API asks for on every write it may replay. */
function idempotencyHeader(): Record<string, string> {
  return { "Idempotency-Key": globalThis.crypto.randomUUID() };
}

/**
 * The machine path prefix. An id that is empty, `.` or `..` is refused before
 * any request is built, the same guard the smolmachines adapter keeps.
 */
function machinePath(id: string): string {
  if (!id || id === "." || id === "..") {
    throw instaboxError("invalid machine reference", "bad_request", 400);
  }
  return `/v1/machines/${encodeURIComponent(id)}`;
}

/** `POST /v1/machines`, the create both the primary and the fallback paths send. */
async function createInstaboxMachine(
  ctx: InstaboxContext,
  payload: InstaboxCreateMachinePayload | InstaboxFallbackCreatePayload,
): Promise<InstaboxOperationLike> {
  return await fetchInstaboxJson<InstaboxOperationLike>(ctx, "/v1/machines", {
    method: "POST",
    headers: idempotencyHeader(),
    json: payload,
  });
}

/** `GET /v1/operations/{id}`, the poll of an async machine operation. */
async function getInstaboxOperation(
  ctx: InstaboxContext,
  operationId: string,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<InstaboxOperationLike> {
  return await fetchInstaboxJson<InstaboxOperationLike>(
    ctx,
    `/v1/operations/${encodeURIComponent(operationId)}`,
    {
      method: "GET",
      ...(signal === undefined ? {} : { signal }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    },
  );
}

/**
 * Polls an operation until it is `succeeded`, the vendor SDK's own loop:
 * 250 ms doubling up to 1.5 s, a failed operation thrown with its own error
 * code, and an expired deadline thrown as the timeout error. A `signal`
 * ends the wait and its in-flight poll at once.
 */
async function waitForInstaboxOperation(
  ctx: InstaboxContext,
  initialOp: InstaboxOperationLike,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<InstaboxOperationLike> {
  const deadline = Date.now() + timeoutMs;
  let current = initialOp;
  let delay = 250;
  const timedOut = (): Error =>
    Object.assign(
      new Error(
        `InstaBox operation ${current.id} did not finish within ${timeoutMs}ms`,
      ),
      {
        name: "InstaboxTimeoutError",
        code: "operation_timeout",
        status: 408,
      },
    );

  while (current.state !== "succeeded") {
    if (current.state === "failed") {
      // The operation record comes from the server, so its error can quote
      // the key; both the message and the code are scrubbed. The dedicated
      // class is the only proof of "made nothing": an error from the poll
      // request itself says nothing about the machine.
      throw new InstaboxOperationFailedError(
        ctx.redact(
          current.error?.message || `InstaBox operation ${current.id} failed`,
        ),
        ctx.redact(current.error?.code || "operation_failed"),
        current.error?.status,
      );
    }

    if (Date.now() + delay > deadline) {
      throw timedOut();
    }

    await sleep(delay, signal);
    delay = Math.min(Math.round(delay * 1.5), 1_500);
    const left = deadline - Date.now();
    if (left <= 0) throw timedOut();
    // A poll never outlives the wait's own deadline: clamped to the time
    // left it cannot hang past it on the default request deadline, and
    // the min keeps every other wait on the same per-request limit as
    // before. A poll the clamp cuts surfaces as the wait's own timeout,
    // never as a bare request timeout; a poll that fails for any other
    // reason keeps its error, as does a caller abort.
    try {
      current = await getInstaboxOperation(
        ctx,
        current.id,
        signal,
        Math.min(REQUEST_TIMEOUT_MS, left),
      );
    } catch (error) {
      if (signal?.aborted) throw error;
      if (deadline - Date.now() <= 0) throw timedOut();
      throw error;
    }
  }

  return current;
}

/** `GET /v1/machines/{id}`, the machine record the adapter connects through. */
async function getInstaboxMachine(
  ctx: InstaboxContext,
  machineId: string,
  signal?: AbortSignal,
  timeoutMs?: number,
): Promise<InstaboxMachineLike> {
  return await fetchInstaboxJson<InstaboxMachineLike>(
    ctx,
    machinePath(machineId),
    {
      method: "GET",
      ...(signal === undefined ? {} : { signal }),
      ...(timeoutMs === undefined ? {} : { timeoutMs }),
    },
  );
}

/**
 * Attaches to a machine the way the vendor SDK's `Sandbox.connect` did with
 * `resume: false`: read the machine, let an operation still recorded on it
 * settle, then hand back the id the caller asked for. The reply's own id
 * must agree with that id: a record that names a different machine
 * contradicts the create's own report, so attaching fails closed with a
 * 502 rather than handing back, or acting on, an id the create never
 * reported. The caller's named machine is then cleaned up the way any
 * failed create is.
 */
async function connectInstaboxMachine(
  ctx: InstaboxContext,
  machineId: string,
  signal?: AbortSignal,
): Promise<string> {
  let machine = await readNamedMachine(ctx, machineId, signal);
  if (machine.operationId) {
    const op = await getInstaboxOperation(ctx, machine.operationId, signal);
    await waitForInstaboxOperation(ctx, op, CREATE_OP_TIMEOUT_MS, signal).catch(
      () => {},
    );
    machine = await readNamedMachine(ctx, machineId, signal);
  }
  return machineId;
}

/**
 * Reads the machine record under the id the create reported, refusing a
 * reply that names a different machine: the create flow and its recovery
 * act only on ids the create itself reported.
 */
async function readNamedMachine(
  ctx: InstaboxContext,
  machineId: string,
  signal?: AbortSignal,
): Promise<InstaboxMachineLike> {
  const machine = await getInstaboxMachine(ctx, machineId, signal);
  const id = asMachineId(machine.id);
  if (id !== undefined && id !== machineId) {
    throw instaboxError(
      "InstaBox machine record names a different machine",
      "invalid_response",
      502,
    );
  }
  return machine;
}

/**
 * Resolves a template name the fallback create sends, the way the vendor
 * SDK's `resolveSource` did: the template must be one the account's server
 * lists, or the create is refused before anything is provisioned.
 */
async function resolveInstaboxTemplateId(
  ctx: InstaboxContext,
  template: string,
  signal?: AbortSignal,
): Promise<string> {
  const page = await fetchInstaboxJson<{
    templates?: Array<{ id?: string }>;
  }>(ctx, "/v1/templates", {
    method: "GET",
    ...(signal === undefined ? {} : { signal }),
  });
  const listed = (page.templates ?? []).some((t) => t?.id === template);
  if (!listed) {
    throw instaboxError(
      `template or snapshot not found: ${template}`,
      "not_found",
      404,
    );
  }
  return template;
}

/**
 * The operation the machine record names as active, when the caller does
 * not already know it. A machine that is gone surfaces as its own 404,
 * which the caller treats as deleted; an operation record that cannot be
 * read resolves no operation, so the caller retries on the backoff. Each
 * read is clamped to the time `deadline` has left when that read starts,
 * and neither starts once the deadline has passed, so the two reads
 * together cannot outlive it.
 */
async function readActiveInstaboxOperation(
  ctx: InstaboxContext,
  machineId: string,
  deadline: number,
  signal?: AbortSignal,
): Promise<InstaboxOperationLike | undefined> {
  const beforeMachine = deadline - Date.now();
  if (beforeMachine <= 0) return undefined;
  const machine = await getInstaboxMachine(
    ctx,
    machineId,
    signal,
    beforeMachine,
  );
  const operationId = asMachineId(machine.operationId);
  if (operationId === undefined) return undefined;
  const beforeOperation = deadline - Date.now();
  if (beforeOperation <= 0) return undefined;
  try {
    return await getInstaboxOperation(
      ctx,
      operationId,
      signal,
      beforeOperation,
    );
  } catch {
    return undefined;
  }
}

/**
 * `DELETE /v1/machines/{id}` with the confirm header the API demands, then
 * the same operation wait the vendor SDK performed. A machine that is
 * already gone answers 404 and resolves `false`.
 *
 * The API refuses to delete a machine with an operation still running, so
 * a 409 waits that operation out and deletes again. The bound covers
 * exactly the machine read, the operation polls and the backoffs of that
 * wait: the time it has left is recomputed before every one of them, and
 * none of them starts once it is spent, so together they end at the
 * bound and a hung status request cannot outlive it. A delete in flight
 * when the bound passes keeps its own request deadline, because a
 * cut-off delete has an unknown outcome; no delete starts once the
 * bound is spent, and the API's own 409 is what travels then, never a
 * timeout error. The
 * operation is the one the caller knows (`activeOp`, the create's own),
 * else the one the machine record names; an operation that ended failed
 * may still leave the machine record, so the delete is retried then too.
 * The `signal` is the failed-create recovery's stop signal, never the
 * aborted create's: it ends the waits and the in-flight requests at once.
 */
async function killInstaboxMachine(
  ctx: InstaboxContext,
  machineId: string,
  opts: { activeOp?: InstaboxOperationLike; signal?: AbortSignal } = {},
): Promise<boolean> {
  const signal = opts.signal;
  const deadline = Date.now() + KILL_CONFLICT_WAIT_MS;
  let activeOp = opts.activeOp;
  let conflict: Error | undefined;
  for (;;) {
    if (conflict !== undefined && deadline - Date.now() <= 0) {
      // The bound is spent and a refusal is on record: no further delete
      // starts, and the API's own answer is the truthful thing to throw.
      throw conflict;
    }
    let op: InstaboxOperationLike;
    try {
      op = await fetchInstaboxJson<InstaboxOperationLike>(
        ctx,
        machinePath(machineId),
        {
          method: "DELETE",
          headers: {
            "X-Confirm-Delete": machineId,
            // A fresh Idempotency-Key on every attempt: the API stores
            // its answer for a repeated key, so a retry that reused the
            // key would replay the stored 409 instead of deleting.
            ...idempotencyHeader(),
          },
          ...(signal === undefined ? {} : { signal }),
        },
      );
    } catch (error) {
      if (isNotFoundError(error)) return false;
      if (!isConflictError(error)) throw error;
      conflict = error as Error;
      if (deadline - Date.now() <= 0) {
        // The refusal outlived the bound: it travels as itself, so no
        // caller can read a leaked machine as deleted.
        throw conflict;
      }
      if (activeOp === undefined) {
        try {
          activeOp = await readActiveInstaboxOperation(
            ctx,
            machineId,
            deadline,
            signal,
          );
        } catch (learnError) {
          if (isNotFoundError(learnError)) return false;
          if (signal?.aborted) throw learnError;
        }
      }
      if (activeOp !== undefined) {
        if (deadline - Date.now() <= 0) {
          // The reads spent the whole bound: no wait starts, and the
          // API's own refusal is what travels.
          throw conflict;
        }
        try {
          // The wait's budget is whatever the bound still has left once
          // the reads above are done, never its full span again.
          await waitForInstaboxOperation(
            ctx,
            activeOp,
            deadline - Date.now(),
            signal,
          );
        } catch (waitError) {
          if (waitError instanceof InstaboxOperationFailedError) {
            // The operation ended failed, but the machine record may
            // still exist, so the delete is retried, not reported done.
          } else if (signal?.aborted) {
            throw waitError;
          } else if (
            extractErrorDetails(waitError).name === "InstaboxTimeoutError"
          ) {
            // The operation outlived the bound: the API's own refusal
            // is the truthful thing to throw.
            throw error;
          }
          // A poll that failed: the bound decides on the next round.
        }
        // The next round learns the machine's current operation instead
        // of the one that may have settled already.
        activeOp = undefined;
      }
      // Every round waits a little before its next delete, so a server
      // that refuses without an operation to wait out cannot spin.
      await sleep(
        Math.max(0, Math.min(KILL_CONFLICT_BACKOFF_MS, deadline - Date.now())),
        signal,
      );
      continue;
    }
    if (!op?.id) return true;
    await waitForInstaboxOperation(ctx, op, CREATE_OP_TIMEOUT_MS, signal);
    return true;
  }
}

/**
 * `GET /v1/machines/{id}/usage`, the settled per-machine usage report. A
 * machine the account can no longer see answers 404 and resolves `null`.
 */
async function getInstaboxUsage(
  ctx: InstaboxContext,
  machineId: string,
): Promise<InstaboxSandboxUsageLike | null> {
  try {
    return await fetchInstaboxJson<InstaboxSandboxUsageLike>(
      ctx,
      `${machinePath(machineId)}/usage`,
      { method: "GET" },
    );
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw error;
  }
}

/**
 * `PUT /v1/machines/{id}/activity-leases/{leaseId}`, which keeps a machine
 * from being archived while a Session still works on it. Servers without
 * the route answer 404, 405 or 501 and the renewal reports `false`.
 */
async function putInstaboxActivityLease(
  ctx: InstaboxContext,
  machineId: string,
  leaseId: string,
  ttlSeconds: number,
): Promise<boolean> {
  const clampedTtl = Math.min(3600, Math.max(30, Math.round(ttlSeconds)));
  try {
    await fetchInstaboxJson<Record<string, unknown>>(
      ctx,
      `${machinePath(machineId)}/activity-leases/${encodeURIComponent(leaseId)}`,
      { method: "PUT", json: { ttlSeconds: clampedTtl } },
    );
    return true;
  } catch (error) {
    const details = extractErrorDetails(error);
    if (
      details.status === 404 ||
      details.status === 405 ||
      details.status === 501
    ) {
      return false;
    }
    throw error;
  }
}

/** One command the adapter sends to the exec route. */
interface InstaboxExecOptions {
  cwd?: string;
  timeoutMs?: number;
  stdin?: string;
  historyCommand?: string;
  signal?: AbortSignal;
  onStdout?: (chunk: string) => unknown;
  onStderr?: (chunk: string) => unknown;
}

/** The request deadline of an exec: its command timeout plus a grace, as the vendor SDK computed it. */
function instaboxExecDeadline(timeoutSeconds: number | undefined): number {
  return (
    (Number(timeoutSeconds) || EXEC_DEFAULT_SECONDS) * 1_000 +
    EXEC_DEADLINE_GRACE_MS
  );
}

/**
 * The error a non-zero exit builds, the vendor SDK's `CommandExitError`: the
 * result rides along so the caller can map it to a normal `ExecResult`.
 */
function commandExitError(result: InstaboxCommandResultLike): Error {
  const tail = result.stderr.trim().split("\n").slice(-1)[0] ?? "";
  return Object.assign(
    new Error(
      `command exited with code ${result.exitCode}${tail ? `: ${tail}` : ""}`,
    ),
    {
      name: "CommandExitError",
      code: "command_exit",
      stdout: result.stdout,
      stderr: result.stderr,
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      truncated: result.truncated === true,
    },
  );
}

/**
 * `POST /v1/machines/{id}/exec`, the one route every command takes. The body
 * and the request deadline match the vendor SDK, output callbacks receive
 * the whole streams (the SDK's own behavior when the server does not
 * stream), and a non-zero exit throws the command exit error.
 */
async function execInstaboxCommand(
  ctx: InstaboxContext,
  machineId: string,
  command: string,
  opts: InstaboxExecOptions = {},
): Promise<InstaboxCommandResultLike> {
  const body: Record<string, unknown> = { cmd: command };
  if (opts.cwd !== undefined) body.cwd = opts.cwd;
  if (opts.stdin !== undefined) {
    if (new TextEncoder().encode(opts.stdin).length > MAX_EXEC_STDIN_BYTES) {
      throw instaboxError(
        `stdin is longer than ${MAX_EXEC_STDIN_BYTES} bytes`,
        "bad_request",
      );
    }
    body.stdin = opts.stdin;
  }
  if (opts.historyCommand !== undefined) {
    body.historyCommand = opts.historyCommand;
  }
  if (opts.timeoutMs !== undefined) {
    if (
      !Number.isFinite(opts.timeoutMs) ||
      opts.timeoutMs <= 0 ||
      opts.timeoutMs > MAX_EXEC_TIMEOUT_MS
    ) {
      throw instaboxError(
        `command timeoutMs must be greater than 0 and at most ${MAX_EXEC_TIMEOUT_MS}`,
        "bad_request",
      );
    }
    body.timeoutSeconds = Math.ceil(opts.timeoutMs / 1_000);
  }

  const res = await fetchInstaboxJson<InstaboxCommandResultLike>(
    ctx,
    `${machinePath(machineId)}/exec`,
    {
      method: "POST",
      json: body,
      signal: opts.signal,
      timeoutMs: instaboxExecDeadline(
        body.timeoutSeconds as number | undefined,
      ),
    },
  );
  if (!res || typeof res.exitCode !== "number") {
    throw instaboxError(
      "exec returned a result without an exit code",
      "invalid_response",
    );
  }
  const result: InstaboxCommandResultLike = {
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    stderr: typeof res.stderr === "string" ? res.stderr : "",
    exitCode: res.exitCode,
    timedOut: res.timedOut === true,
    ...(res.truncated === undefined ? {} : { truncated: res.truncated }),
    ...(typeof res.error === "string" && res.error ? { error: res.error } : {}),
  };
  if (opts.onStdout && result.stdout) await opts.onStdout(result.stdout);
  if (opts.onStderr && result.stderr) await opts.onStderr(result.stderr);
  if (result.exitCode !== 0) throw commandExitError(result);
  return result;
}

/** Job ids the guest scripts use: eight lowercase letters and digits, as the vendor SDK drew them. */
function instaboxJobId(): string {
  const alphabet = "abcdefghijklmnopqrstuvwxyz0123456789";
  let suffix = "";
  for (let i = 0; i < 8; i += 1) {
    suffix += alphabet[Math.floor(Math.random() * alphabet.length)];
  }
  return suffix;
}

/** The wrapper a detached job runs under: its own session, a PID file, an exit file. */
export const INSTABOX_JOB_WRAPPER = `d=$1
s=
trap 's=129' HUP; trap 's=130' INT; trap 's=131' QUIT; trap 's=143' TERM
echo $$ > "$d/pid.tmp" && mv -f -- "$d/pid.tmp" "$d/pid"
g=
while IFS= read -r l; do case $l in 0::*) g=\${l#0::} ;; esac; done 2>/dev/null < '/proc/self/cgroup'
ok() { [ -n "$g" ] || return; while read -r k v; do if [ "$k" = oom_kill ]; then echo "$v"; return; fi; done 2>/dev/null < '/sys/fs/cgroup'"$g"'/memory.events'; }
k0=$(ok)
x=$(cat -- "$d/cmd")
c=$?
if [ -n "$s" ]; then
  c=$s
elif [ "$c" = 0 ]; then
  INSTABOX_EXEC_CMD=$x bash -c 'export -n INSTABOX_EXEC_CMD; eval "$INSTABOX_EXEC_CMD"'
  c=$?
fi
k1=$(ok)
if [[ $k0 =~ ^[0-9]+$ && $k1 =~ ^[0-9]+$ ]]; then k=$((k1-k0)); else k=-; fi
[ -n "$g" ] && echo "$k $g" > "$d/oom"
echo "$c" > "$d/exit.tmp" && mv -f -- "$d/exit.tmp" "$d/exit"
`;

/** Status helpers every guest job script defines, the vendor SDK's own text. */
const INSTABOX_JOB_STATUS = `st() {
  if [ -s "$1/exit" ]; then echo "exited $(cat -- "$1/exit")"; return; fi
  if [ "$(cat -- "$1/boot" 2>/dev/null)" = "$(cat /proc/sys/kernel/random/boot_id)" ] &&
    p=$(cat -- "$1/pid" 2>/dev/null) && [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then echo running; return; fi
  if [ -s "$1/exit" ]; then echo "exited $(cat -- "$1/exit")"; else echo lost; fi
}
oo() { local k g b; b=$(cat -- "$1/boot" 2>/dev/null); if read -r k g < "$1/oom" 2>/dev/null && [ -n "$g" ] && [ -n "$b" ]; then printf ' %s %s %s' "$k" "$g" "$b"; fi; }
`;

const INSTABOX_JOB_UNSUPPORTED = "instabox-job-unsupported:";
const INSTABOX_JOB_UNSUPPORTED_EXIT = 97;

/** Checks the guest has the tools a background job needs, then reports the refusal verbatim. */
const INSTABOX_JOB_PREFLIGHT = `p=
command -v bash >/dev/null 2>&1 || p="$p, bash"
setsid -f true < /dev/null > /dev/null 2>&1 || p="$p, setsid -f (util-linux)"
[ "$(stat -c %s -- /dev/null 2>/dev/null)" = 0 ] || p="$p, stat -c (GNU coreutils)"
[ "$(printf abc | dd iflag=skip_bytes,count_bytes skip=1 count=1 bs=65536 status=none 2>/dev/null)" = b ] ||
  p="$p, dd iflag=skip_bytes,count_bytes (GNU coreutils)"
[ "$(printf abc | base64 -w0 2>/dev/null)" = YWJj ] || p="$p, base64 -w0 (GNU coreutils)"
if [ -n "$p" ]; then echo "${INSTABOX_JOB_UNSUPPORTED}\${p#, }" >&2; exit ${INSTABOX_JOB_UNSUPPORTED_EXIT}; fi
`;

/** Starts the wrapper as its own session and prints the job's PID, the vendor SDK's own script. */
const INSTABOX_JOB_START = `${INSTABOX_JOB_PREFLIGHT}set -e
mkdir -p -- "$J"
mkdir -- "$d"
cat > "$d/cmd"
date +%s.%N > "$d/started"
cat /proc/sys/kernel/random/boot_id > "$d/boot"
setsid -f bash -c "$W" instabox-job "$d" < /dev/null > "$d/out" 2>&1
i=0
while [ ! -s "$d/pid" ]; do
  i=$((i+1))
  if [ "$i" -gt 200 ]; then echo "the job did not start" >&2; exit 1; fi
  sleep 0.05
done
cat -- "$d/pid"
`;

/** Builds a guest job script the vendor SDK's way: the jobs dir, the quoted vars, the status helpers, the script. */
function instaboxJobScript(
  job: string,
  vars: Record<string, string>,
  script: string,
): string {
  let text = `J=$HOME/.instabox/jobs\nd=$J/${shellQuote(job)}\n`;
  for (const key of Object.keys(vars).sort()) {
    text += `${key}=${shellQuote(vars[key])}\n`;
  }
  return text + INSTABOX_JOB_STATUS + script;
}

/** Starts a detached job and returns its handle, the vendor SDK's `startJob` ported verbatim. */
async function startInstaboxJob(
  ctx: InstaboxContext,
  machineId: string,
  command: string,
  opts: { cwd?: string; signal?: AbortSignal },
): Promise<{ jobId: string; pid: number }> {
  if (command.includes("\0")) {
    throw instaboxError("the command contains a NUL byte", "bad_request");
  }
  const jobId = instaboxJobId();
  const res = await execInstaboxCommand(
    ctx,
    machineId,
    instaboxJobScript(jobId, { W: INSTABOX_JOB_WRAPPER }, INSTABOX_JOB_START),
    {
      ...(opts.cwd === undefined ? {} : { cwd: opts.cwd }),
      stdin: command,
      historyCommand: `background: ${command}`,
      signal: opts.signal,
    },
  ).catch((error: unknown) => {
    // The exec route reports a non-zero exit as a command exit error, so the
    // preflight's exit 97 is read out of the error the start would otherwise
    // bury as a plain command failure.
    if (
      isCommandExitErrorLike(error) &&
      error.exitCode === INSTABOX_JOB_UNSUPPORTED_EXIT
    ) {
      const missing = error.stderr
        .split("\n")
        .find((line) => line.startsWith(INSTABOX_JOB_UNSUPPORTED));
      if (missing) {
        throw instaboxError(
          `background commands need tools this sandbox lacks: ${missing.slice(INSTABOX_JOB_UNSUPPORTED.length).trim()}. Run the command without a background job, or use an image with bash, util-linux and GNU coreutils`,
          "background_unsupported",
        );
      }
    }
    throw error;
  });
  const pidText = res.stdout.trim();
  const pid = Number.parseInt(pidText, 10);
  if (!/^\d+$/.test(pidText) || !Number.isSafeInteger(pid) || pid <= 0) {
    throw instaboxError(
      "exec returned an invalid background PID",
      "invalid_response",
    );
  }
  return { jobId, pid };
}

/** SHA-256 hex of what was sent, when the runtime can compute one. */
async function instaboxSha256Hex(
  bytes: Uint8Array,
): Promise<string | undefined> {
  const subtle = (globalThis as { crypto?: { subtle?: Crypto["subtle"] } })
    .crypto?.subtle;
  if (!subtle) return undefined;
  const digest = new Uint8Array(
    await subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>),
  );
  return Array.from(digest, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** The upload deadline of one buffered write, scaled by size the vendor SDK's way. */
function instaboxWriteTimeoutMs(sizeBytes: number): number {
  return Math.min(
    FILE_WRITE_MAX_TIMEOUT_MS,
    Math.max(
      FILE_WRITE_MIN_TIMEOUT_MS,
      Math.ceil(sizeBytes / FILE_WRITE_BYTES_PER_SECOND) * 1_000,
    ),
  );
}

/**
 * `PUT /v1/machines/{id}/files?path=...&parents=true`, the binary write the
 * vendor SDK used. The size and SHA-256 the server reports are checked
 * against what was sent, and a path that is a directory is refused as such.
 */
async function writeInstaboxFile(
  ctx: InstaboxContext,
  machineId: string,
  path: string,
  bytes: Uint8Array,
  signal?: AbortSignal,
): Promise<void> {
  const abs = assertSafeSandboxPath(path);
  const query = new URLSearchParams({ path: abs, parents: "true" });
  let ack: InstaboxWriteAckLike;
  try {
    ack = await fetchInstaboxJson<InstaboxWriteAckLike>(
      ctx,
      `${machinePath(machineId)}/files?${query.toString()}`,
      {
        method: "PUT",
        bytes: bytes as Uint8Array<ArrayBuffer>,
        signal,
        timeoutMs: instaboxWriteTimeoutMs(bytes.byteLength),
      },
    );
  } catch (error) {
    if (extractErrorDetails(error).code === "not_a_file") {
      const probe = await execInstaboxCommand(
        ctx,
        machineId,
        `test -d ${shellQuote(abs)}`,
        { signal },
      ).catch(() => undefined);
      if (probe?.exitCode === 0) {
        throw instaboxError(`is a directory: ${path}`, "is_a_directory", 409);
      }
    }
    throw error;
  }
  const sent = bytes.byteLength;
  const want = await instaboxSha256Hex(bytes);
  if (ack?.size !== sent || (want !== undefined && ack?.sha256 !== want)) {
    // The ack comes from the server, so its fields are scrubbed before the
    // mismatch message is built.
    throw instaboxError(
      ctx.redact(
        `the sandbox received ${ack?.size} bytes with sha256 ${ack?.sha256}; sent ${sent} with ${want}`,
      ),
      "transfer_mismatch",
    );
  }
}

/** The error a file read past its limit throws, the vendor SDK's own wording. */
function instaboxFileTooLargeError(
  path: string,
  maxBytes: number,
): Error & { code: string } {
  return instaboxError(
    `${path} is larger than the ${maxBytes}-byte limit of files.read`,
    "file_too_large",
    413,
  );
}

/**
 * `GET /v1/machines/{id}/files/content?path=...`, the binary read the vendor
 * SDK used. The body is read within `maxBytes` on every path, a declared
 * `Content-Length` past the limit is refused before a byte is read, and a
 * body that ends short of its declared length reports the change.
 */
async function readInstaboxFile(
  ctx: InstaboxContext,
  machineId: string,
  path: string,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const abs = assertSafeSandboxPath(path);
  const query = new URLSearchParams({ path: abs });
  let raw: RestRawResponse;
  try {
    raw = await ctx.rest.requestRaw({
      path: `${machinePath(machineId)}/files/content?${query.toString()}`,
      method: "GET",
      headers: { Accept: "application/octet-stream" },
      signal,
      timeoutMs: FILE_READ_TIMEOUT_MS,
    });
  } catch (error) {
    const details = extractErrorDetails(error);
    if (
      details.code === "not_found" ||
      details.code === "not_a_file" ||
      details.status === 404
    ) {
      throw instaboxError(`file not found: ${path}`, "not_found", 404);
    }
    throw error;
  }
  try {
    let limitError: (Error & { code: string }) | undefined;
    let bytes: Uint8Array<ArrayBuffer>;
    try {
      bytes = await readBoundedBytes(
        raw.response,
        maxBytes,
        () => {
          limitError = instaboxFileTooLargeError(path, maxBytes);
          return limitError;
        },
        raw.signal,
      );
    } catch (error) {
      // The limit error is thrown as it is; any other body-read failure is
      // scrubbed, because a transport message can quote the key.
      if (limitError !== undefined && error === limitError) throw error;
      throw scrubbedNetworkError(error, ctx.redact);
    }
    // A header that is not a plain digit count says nothing, the vendor SDK
    // read it the same way, and a blank value never counts as zero.
    const declaredHeader = raw.response.headers.get("Content-Length");
    const declared =
      declaredHeader !== null && /^\d+$/.test(declaredHeader.trim())
        ? Number(declaredHeader)
        : Number.NaN;
    if (Number.isSafeInteger(declared) && bytes.byteLength !== declared) {
      throw instaboxError(
        `got ${bytes.byteLength} of ${declared} bytes of ${path}`,
        "file_changed",
      );
    }
    return bytes;
  } finally {
    raw.dispose();
  }
}

/**
 * `POST /v1/machines/{id}/ports`, which publishes a port at an HTTPS URL.
 * A private publish rotates a token; a public one needs none.
 */
async function publishInstaboxPort(
  ctx: InstaboxContext,
  machineId: string,
  port: number,
  opts: {
    access: "public" | "private";
    rotateToken?: boolean;
    signal?: AbortSignal;
  },
): Promise<InstaboxPublishedPortLike> {
  const body: Record<string, unknown> = { port };
  body.access = opts.access;
  if (opts.rotateToken) body.rotateToken = true;
  return await fetchInstaboxJson<InstaboxPublishedPortLike>(
    ctx,
    `${machinePath(machineId)}/ports`,
    {
      method: "POST",
      headers: idempotencyHeader(),
      json: body,
      ...(opts.signal === undefined ? {} : { signal: opts.signal }),
    },
  );
}

export function computeInstaboxUsageUsd(
  usage: InstaboxSandboxUsageLike,
): number {
  const { vcpuHourUsd, gbHourUsd } = INSTABOX_DESCRIPTOR.pricing;
  const cpuCost = (Math.max(0, usage.vcpuSeconds) / 3600) * vcpuHourUsd;
  const memCost = (Math.max(0, usage.memGiBSeconds) / 3600) * gbHourUsd;
  const gpuCost = Math.max(0, usage.gpuUSD ?? 0);
  return Number((cpuCost + memCost + gpuCost).toFixed(6));
}

function buildInstaboxPollScript(
  jobId: string,
  offset: number,
  maxBytes: number,
): string {
  const safeJob = jobId.replace(/[^a-zA-Z0-9_-]/g, "");
  const safeOff = Math.max(0, Math.floor(offset));
  const safeMax = Math.max(1, Math.floor(maxBytes));
  return [
    `d="$HOME/.instabox/jobs/${safeJob}"`,
    `if [ ! -d "$d" ]; then echo "STATUS missing"; exit 0; fi`,
    `st="lost"`,
    `if [ -s "$d/exit" ]; then st="exited $(cat -- "$d/exit")";`,
    `elif [ "$(cat -- "$d/boot" 2>/dev/null)" = "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null)" ] && p=$(cat -- "$d/pid" 2>/dev/null) && [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then st="running";`,
    `elif [ -s "$d/exit" ]; then st="exited $(cat -- "$d/exit")"; fi`,
    `sz=0`,
    `b64=""`,
    `if [ -f "$d/out" ]; then sz=$(stat -c %s -- "$d/out" 2>/dev/null || echo 0); b64=$(dd iflag=skip_bytes,count_bytes skip=${safeOff} count=${safeMax} bs=65536 status=none < "$d/out" 2>/dev/null | base64 -w0 2>/dev/null || true); fi`,
    `echo "STATUS $st"`,
    `echo "OUT $sz $b64"`,
  ].join("\n");
}

/** The infra error an unreadable poll reply fails closed with. */
function instaboxPollReplyError(detail: string): ProviderAdapterError {
  return new ProviderAdapterError(
    "instabox",
    "infra",
    `InstaBox detached command poll reply is unreadable: ${detail}`,
    502,
  );
}

/** Base64 exactly as `base64 -w0` writes it: full groups, at most two pads. */
const INSTABOX_POLL_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;

/**
 * Reads the reply of one detached command poll.
 *
 * Only the guest script's own explicit verdicts count: `STATUS lost` and
 * `STATUS missing` report a lost job. An empty, truncated or malformed
 * reply, a status the script never writes, a non-numeric exit code, an
 * unreadable or base64-invalid `OUT` line, or a slice that reports unread
 * bytes it did not deliver, fails closed as an infra error the caller's
 * poll retry handles. No offset is advanced and no output is dropped, and
 * no reply content reaches the error message: guest output can hold a
 * secret in a spelling no pattern recognises, so every message is fixed
 * text.
 */
export function parseInstaboxPollOutput(
  stdout: string,
  stdoutOffset: number,
  stderrOffset: number,
): DetachedPollResult {
  const lines = stdout.split(/\r?\n/);
  const statusLine = lines.find((line) => line.startsWith("STATUS "));
  const outLine = lines.find((line) => line.startsWith("OUT "));

  if (!statusLine) {
    throw instaboxPollReplyError("the reply carries no STATUS line");
  }
  const statusBody = statusLine.slice("STATUS ".length).trim();
  if (statusBody === "missing" || statusBody === "lost") {
    return {
      status: "lost",
      stdoutChunk: "",
      stderrChunk: "",
      nextStdoutOffset: stdoutOffset,
      nextStderrOffset: stderrOffset,
    };
  }

  const exitedMatch = /^exited\s+(-?\d+)$/.exec(statusBody);
  if (statusBody !== "running" && !exitedMatch) {
    throw instaboxPollReplyError(
      "the STATUS line is not one the guest script writes",
    );
  }
  const cmdExited = exitedMatch !== null;
  const exitCode = exitedMatch
    ? Number.parseInt(exitedMatch[1], 10)
    : undefined;
  if (exitCode !== undefined && !Number.isSafeInteger(exitCode)) {
    throw instaboxPollReplyError(
      "the STATUS line carries an out-of-range exit code",
    );
  }

  if (!outLine) {
    throw instaboxPollReplyError("the reply carries no OUT line");
  }
  const outMatch = /^OUT\s+(\d+)(?:\s+(.*))?$/.exec(outLine);
  if (!outMatch) {
    throw instaboxPollReplyError(
      "the OUT line is not one the guest script writes",
    );
  }
  const totalBytes = Number.parseInt(outMatch[1], 10);
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
    throw instaboxPollReplyError(
      "the OUT line carries an out-of-range byte count",
    );
  }
  const rawB64 = (outMatch[2] ?? "").trim();
  if (
    rawB64 &&
    (!INSTABOX_POLL_BASE64.test(rawB64) || rawB64.length % 4 !== 0)
  ) {
    throw instaboxPollReplyError("the OUT line is not valid base64");
  }
  const rawBytes = rawB64 ? base64ToUint8Array(rawB64) : new Uint8Array(0);
  if (totalBytes > stdoutOffset && rawBytes.byteLength === 0) {
    throw instaboxPollReplyError(
      `the slice delivered no bytes while ${totalBytes - stdoutOffset} stayed unread`,
    );
  }

  const hasMoreBytes = stdoutOffset + rawBytes.length < totalBytes;

  const decoded = decodeUtf8BoundarySafe(rawBytes, cmdExited && !hasMoreBytes);
  const nextStdoutOffset = stdoutOffset + decoded.consumedBytes;
  const fullyDrained = cmdExited && nextStdoutOffset >= totalBytes;

  return {
    status: fullyDrained ? "exited" : "running",
    ...(fullyDrained ? { exitCode: exitCode ?? 0 } : {}),
    stdoutChunk: decoded.text,
    stderrChunk: "",
    nextStdoutOffset,
    nextStderrOffset: stderrOffset,
  };
}

function buildInstaboxSessionHandle(
  ctx: InstaboxContext,
  machineId: string,
): SessionSandboxHandle {
  const execForeground = async (
    command: string,
    opts: SessionExecOptions,
  ): Promise<ExecResult> => {
    const startedAt = Date.now();
    const timeoutMs = Math.min(
      MAX_EXEC_TIMEOUT_MS,
      Math.max(1_000, Math.round(opts.timeoutSeconds * 1000)),
    );
    const safeCwd = opts.cwd?.trim()
      ? assertSafeSandboxPath(opts.cwd)
      : undefined;

    try {
      const res = await execInstaboxCommand(ctx, machineId, command, {
        ...(safeCwd ? { cwd: safeCwd } : {}),
        timeoutMs,
        signal: opts.signal,
        onStdout: opts.onStdout,
        onStderr: opts.onStderr,
      });
      return {
        exitCode: res.exitCode ?? 0,
        stdout: res.stdout ?? "",
        stderr: res.stderr ?? "",
        durationMs: Math.max(1, Date.now() - startedAt),
      };
    } catch (error) {
      if (isCommandExitErrorLike(error)) {
        if (error.timedOut) {
          throw new ProviderAdapterError(
            "instabox",
            "command",
            error.message ||
              `InstaBox command timed out after ${opts.timeoutSeconds}s`,
            408,
          );
        }
        return {
          exitCode: error.exitCode,
          stdout: error.stdout ?? "",
          stderr: error.stderr ?? "",
          durationMs: Math.max(1, Date.now() - startedAt),
        };
      }
      throw classifyInstaboxError(error);
    }
  };

  return {
    nativeId: machineId,

    exec: execForeground,

    async startDetached(
      command: string,
      opts?: { cwd?: string; cmdId?: string },
    ): Promise<DetachedStartResult> {
      const safeCwd = opts?.cwd?.trim()
        ? assertSafeSandboxPath(opts.cwd)
        : undefined;
      try {
        const job = await startInstaboxJob(ctx, machineId, command, {
          ...(safeCwd ? { cwd: safeCwd } : {}),
        });
        return {
          remoteCommandRef: `${job.jobId}:${job.pid}`,
          pid: job.pid,
        };
      } catch (error) {
        if (isCommandExitErrorLike(error)) {
          throw new ProviderAdapterError(
            "instabox",
            "infra",
            error.stderr ||
              error.message ||
              "InstaBox background command failed to start",
            500,
          );
        }
        throw classifyInstaboxError(error);
      }
    },

    async pollDetached(
      remoteCommandRef: string,
      opts: DetachedPollOptions,
    ): Promise<DetachedPollResult> {
      const colonIdx = remoteCommandRef.indexOf(":");
      const jobId =
        colonIdx > 0 ? remoteCommandRef.slice(0, colonIdx) : remoteCommandRef;
      if (!/^[a-zA-Z0-9_-]{4,64}$/.test(jobId)) {
        return {
          status: "lost",
          stdoutChunk: "",
          stderrChunk: "",
          nextStdoutOffset: opts.stdoutOffset,
          nextStderrOffset: opts.stderrOffset,
        };
      }

      const pollScript = buildInstaboxPollScript(
        jobId,
        opts.stdoutOffset,
        opts.maxBytes,
      );
      try {
        const res = await execInstaboxCommand(ctx, machineId, pollScript, {
          timeoutMs: 15_000,
        });
        return parseInstaboxPollOutput(
          res.stdout,
          opts.stdoutOffset,
          opts.stderrOffset,
        );
      } catch (error) {
        if (isNotFoundError(error)) {
          return {
            status: "lost",
            stdoutChunk: "",
            stderrChunk: "",
            nextStdoutOffset: opts.stdoutOffset,
            nextStderrOffset: opts.stderrOffset,
          };
        }
        throw classifyInstaboxError(error);
      }
    },

    async killDetached(remoteCommandRef: string): Promise<void> {
      const colonIdx = remoteCommandRef.indexOf(":");
      const pidText = colonIdx > 0 ? remoteCommandRef.slice(colonIdx + 1) : "";
      const pid = Number.parseInt(pidText, 10);
      if (!Number.isSafeInteger(pid) || pid <= 0) {
        return;
      }
      try {
        await execForeground(`kill -s TERM -- -${pid} 2>/dev/null || true`, {
          timeoutSeconds: 15,
        });
      } catch (error) {
        if (isNotFoundError(error)) return;
        throw classifyInstaboxError(error);
      }
    },

    async writeFile(path: string, bytes: Uint8Array): Promise<void> {
      const safePath = assertSafeSandboxPath(path);
      try {
        await writeInstaboxFile(ctx, machineId, safePath, bytes);
      } catch (error) {
        throw classifyInstaboxError(error);
      }
    },

    async readFile(path: string, maxBytes: number): Promise<Uint8Array> {
      const safePath = assertSafeSandboxPath(path);
      try {
        const bytes = await readInstaboxFile(
          ctx,
          machineId,
          safePath,
          maxBytes,
        );
        if (bytes.byteLength > maxBytes) {
          throw new ProviderAdapterError(
            "instabox",
            "setup",
            `Remote file exceeds ${maxBytes} bytes limit`,
            413,
          );
        }
        return bytes;
      } catch (error) {
        throw classifyInstaboxError(error);
      }
    },

    async uploadArchive(dir: string, tarGzBytes: Uint8Array): Promise<void> {
      const safeDir = assertSafeSandboxPath(dir);
      const entries = await extractTarGz(tarGzBytes, 64 * 1024 * 1024);
      const sanitizedTarGz = await createTarGz(entries);
      const tmpPath = `/tmp/kubik-arc-${globalThis.crypto.randomUUID()}.tar.gz`;
      try {
        await writeInstaboxFile(ctx, machineId, tmpPath, sanitizedTarGz);
        const unpackRes = await execForeground(
          `mkdir -p ${shellQuote(safeDir)} && tar -xzf ${shellQuote(tmpPath)} -C ${shellQuote(safeDir)}`,
          { timeoutSeconds: 60 },
        );
        if (unpackRes.exitCode !== 0) {
          throw new ProviderAdapterError(
            "instabox",
            "setup",
            unpackRes.stderr || `Failed to unpack archive into ${safeDir}`,
            400,
          );
        }
      } catch (error) {
        if (error instanceof ProviderAdapterError) throw error;
        throw classifyInstaboxError(error);
      } finally {
        await execForeground(`rm -f ${shellQuote(tmpPath)}`, {
          timeoutSeconds: 15,
        }).catch(() => {});
      }
    },

    async downloadArchive(dir: string, maxBytes: number): Promise<Uint8Array> {
      const safeDir = assertSafeSandboxPath(dir);
      const tmpPath = `/tmp/kubik-arc-${globalThis.crypto.randomUUID()}.tar.gz`;
      try {
        const packRes = await execForeground(
          `tar -czf ${shellQuote(tmpPath)} -C ${shellQuote(safeDir)} .`,
          { timeoutSeconds: 60 },
        );
        if (packRes.exitCode !== 0) {
          throw new ProviderAdapterError(
            "instabox",
            "setup",
            packRes.stderr || `Failed to pack archive from ${safeDir}`,
            404,
          );
        }
        const bytes = await readInstaboxFile(ctx, machineId, tmpPath, maxBytes);
        if (bytes.byteLength > maxBytes) {
          throw new ProviderAdapterError(
            "instabox",
            "setup",
            `Archive exceeds ${maxBytes} bytes limit`,
            413,
          );
        }
        return bytes;
      } catch (error) {
        if (error instanceof ProviderAdapterError) throw error;
        throw classifyInstaboxError(error);
      } finally {
        await execForeground(`rm -f ${shellQuote(tmpPath)}`, {
          timeoutSeconds: 15,
        }).catch(() => {});
      }
    },

    async renewTtl(
      ttlSeconds: number,
    ): Promise<{ providerRenewed: boolean; note?: string }> {
      try {
        const renewed = await putInstaboxActivityLease(
          ctx,
          machineId,
          "kubik-session",
          Math.min(3600, Math.max(30, ttlSeconds)),
        );
        return {
          providerRenewed: renewed,
          note: renewed
            ? "InstaBox activity lease renewed"
            : "InstaBox activity-lease endpoint unsupported; Convex TTL enforced",
        };
      } catch (error) {
        throw classifyInstaboxError(error);
      }
    },

    async getUsageSummary(): Promise<ProviderUsageSummary | null> {
      // A machine the account can no longer see reads as null; any other
      // failure, such as a transient 5xx, propagates instead of reading as
      // a settled cost of zero.
      const usage = await getInstaboxUsage(ctx, machineId);
      if (!usage) return null;
      return {
        costUsd: computeInstaboxUsageUsd(usage),
        exact: true,
        vcpuSeconds: usage.vcpuSeconds,
        memGiBSeconds: usage.memGiBSeconds,
        runningSeconds: usage.runningSeconds,
        currency: "usd",
      };
    },

    async getPreviewUrl(
      port: number,
      opts?: AdapterPreviewUrlOptions,
    ): Promise<PreviewUrl> {
      const validPort = assertPreviewPort("instabox", port);
      if (validPort < 1024 || INSTABOX_RESERVED_PREVIEW_PORTS.has(validPort)) {
        throw previewUnsupportedError(
          "instabox",
          `InstaBox cannot publish port ${validPort}: use a port from 1024 to 65535 that is not reserved for the desktop or Orca`,
        );
      }
      const access = opts?.access ?? "auto";
      try {
        if (access === "public") {
          throwIfPreviewAborted(opts?.signal);
          const published = await publishInstaboxPort(
            ctx,
            machineId,
            validPort,
            {
              access: "public",
              signal: opts?.signal,
            },
          );
          return {
            url: assertHttpsPreviewUrl("instabox", published.url),
            expiresAt: null,
            access: "public",
            port: validPort,
          };
        }
        throwIfPreviewAborted(opts?.signal);
        const published = await publishInstaboxPort(ctx, machineId, validPort, {
          access: "private",
          rotateToken: true,
          signal: opts?.signal,
        });
        const token = published.token?.trim();
        let url = assertHttpsPreviewUrl("instabox", published.url);
        const tokenUrl =
          published.tokenUrl === undefined
            ? undefined
            : assertHttpsPreviewUrl("instabox", published.tokenUrl);
        if (token) {
          const parsed = new URL(url);
          parsed.searchParams.set("_token", token);
          url = parsed.toString();
        } else if (tokenUrl) {
          url = tokenUrl;
        } else if (!/[?&]_token=/.test(url)) {
          throw new ProviderAdapterError(
            "instabox",
            "infra",
            "InstaBox private preview did not include a token",
            502,
          );
        }
        return {
          url,
          expiresAt: null,
          access: "signed",
          port: validPort,
        };
      } catch (error) {
        if (isPreviewAbortError(error)) throw error;
        const classified = classifyInstaboxError(error);
        if (classified.status === 422 || /reserved/i.test(classified.message)) {
          throw previewUnsupportedError("instabox", classified.message);
        }
        throw classified;
      }
    },

    async kill(): Promise<void> {
      try {
        await killInstaboxMachine(ctx, machineId);
      } catch (error) {
        if (isNotFoundError(error)) return;
        throw classifyInstaboxError(error);
      }
    },
  };
}

/** Cancellation, deadline and cleanup-tracking hooks a create honors. */
interface InstaboxProvisionSpec {
  signal?: AbortSignal;
  createTimeoutMs?: number;
  trackPendingCleanup?: TrackPendingCleanup;
}

/**
 * The operation record itself reported `state: "failed"`, so the create it
 * belonged to made nothing. Thrown by no other path: a failed poll request
 * carries its own error shape and proves nothing about the machine.
 */
class InstaboxOperationFailedError extends Error {
  readonly code: string;
  readonly status: number | undefined;

  constructor(message: string, code: string, status: number | undefined) {
    super(message);
    this.name = "InstaboxOperationFailedError";
    this.code = code;
    this.status = status;
  }
}

/**
 * A machine id only when the reply carried a non-empty string. A JSON
 * `null` or `""` is not an id, and must never become a "known" machine.
 */
function asMachineId(id: unknown): string | undefined {
  return typeof id === "string" && id !== "" ? id : undefined;
}

/**
 * The fixed-text error the recovery reports a create whose outcome it can
 * learn nothing about: the machine may exist, so the report stays
 * incomplete and the follow-up unconfirmed.
 */
function instaboxUnknownCreateOutcome(): Error {
  return new Error(
    "InstaBox create outcome unknown: no machine id was ever reported",
  );
}

/**
 * What the latest create POST itself proved: `none` is no POST sent,
 * `refused` a definite 4xx answer from the API, `accepted` a reply that
 * named an operation, `unknown` everything else.
 */
type InstaboxCreatePostOutcome = "none" | "refused" | "accepted" | "unknown";

function instaboxCreateCancelled(): ProviderAdapterError {
  return new ProviderAdapterError(
    "instabox",
    "infra",
    "Sandbox boot cancelled on InstaBox",
    499,
  );
}

function instaboxCreateTimeout(ms: number): ProviderAdapterError {
  return new ProviderAdapterError(
    "instabox",
    "infra",
    `InstaBox sandbox create exceeded ${ms}ms`,
    504,
  );
}

/**
 * Creates a machine and attaches to it, the create both the Run and the
 * Session paths share.
 *
 * The create POST is sent without the caller's signal on purpose: an abort
 * while it is in flight is ambiguous, because the machine may exist although
 * no id came back. The request keeps running and reports what became of the
 * machine, and the shared failed-create reconciliation deletes a machine
 * that was made, through the pending-cleanup tracking. Every wait and poll
 * after the POST answers the caller's signal at once, because the machine
 * id is known by then. `createTimeoutMs` bounds the whole create, the
 * reduced fallback create included, and never restarts the clock.
 *
 * The recovery may report settled only when it deleted a machine, or when
 * the create provably made none: a POST the API definitely refused, or an
 * operation record that itself reports failure. A POST whose outcome never
 * arrived, an accepted create that has named no machine, and a poll that
 * fails, all leave the machine unknown, reported incomplete and, through
 * the follow-up, unconfirmed.
 */
async function createInstaboxSandbox(
  ctx: InstaboxContext,
  name: string,
  metadata: Record<string, string>,
  deleteAfterSeconds: number,
  spec?: InstaboxProvisionSpec,
): Promise<string> {
  const signal = spec?.signal;
  if (signal?.aborted) throw instaboxCreateCancelled();

  // One composed signal ends the waits after the create POST at the earlier
  // of the caller's abort and the create deadline.
  const composed = composeAbortSignal(
    spec?.createTimeoutMs ?? Number.POSITIVE_INFINITY,
    signal,
  );
  /** The machine id the create reported, captured the moment it is known. */
  let machineId: string | undefined;
  /**
   * The outcome of the latest create POST, set from that POST's own result
   * only: `refused` is a definite 4xx answer from the API (a 408 is a
   * transport timeout, not an answer), `accepted` is a reply that named an
   * operation, `unknown` is everything else, and a 2xx that names no
   * operation is unknown, because there is nothing to poll. The latest POST
   * decides: a refused hardened create followed by an unknown fallback
   * create is unknown.
   */
  let postOutcome: InstaboxCreatePostOutcome = "none";
  // Read through a call: the outcome is written by nested closures, which
  // the flow analysis of the enclosing body does not observe.
  const latestPostOutcome = (): InstaboxCreatePostOutcome => postOutcome;
  /**
   * The operation of the last create POST the API accepted. A machine it
   * ends up creating can be learned from it even when the create flow was
   * interrupted before the operation named one.
   */
  let acceptedOp: InstaboxOperationLike | undefined;
  /** Machine ids this create itself reported; the recovery deletes only these. */
  const namedMachineIds = new Set<string>();
  const noteMachineId = (id: unknown): void => {
    const known = asMachineId(id);
    if (known !== undefined) {
      machineId = known;
      namedMachineIds.add(known);
    }
  };
  let lateMachineId: string | undefined;
  let lateDelete: Promise<void> | undefined;

  /**
   * Deletes a machine this create reported, handing the delete the create's
   * own accepted operation to wait out a 409 refusal with, and the stop
   * signal it is given, which is the recovery's, never the aborted
   * create's.
   */
  const killNamed = (id: string, signal?: AbortSignal): Promise<void> => {
    const knownCreate = acceptedOp !== undefined && namedMachineIds.has(id);
    return killInstaboxMachine(ctx, id, {
      ...(knownCreate ? { activeOp: acceptedOp } : {}),
      ...(signal === undefined ? {} : { signal }),
    }).then(() => undefined);
  };
  const remove = (id: string, signal?: AbortSignal): Promise<void> => {
    if (id === lateMachineId) {
      lateDelete ??= killNamed(id, signal);
      return lateDelete;
    }
    return killNamed(id, signal);
  };

  /** Sends one create POST and records its own outcome, whatever it is. */
  const sendCreate = async (
    payload: InstaboxCreateMachinePayload | InstaboxFallbackCreatePayload,
  ): Promise<InstaboxOperationLike> => {
    try {
      const op = await createInstaboxMachine(ctx, payload);
      if (asMachineId(op.id) === undefined) {
        postOutcome = "unknown";
        throw instaboxError(
          "InstaBox create reply named no operation",
          "invalid_response",
          502,
        );
      }
      postOutcome = "accepted";
      return op;
    } catch (error) {
      const details = extractErrorDetails(error);
      postOutcome =
        details.status !== undefined &&
        details.status >= 400 &&
        details.status < 500 &&
        details.status !== 408
          ? "refused"
          : "unknown";
      throw error;
    }
  };

  const pending = (async (): Promise<string> => {
    let op: InstaboxOperationLike;
    try {
      op = await sendCreate({
        name,
        templateId: "agent-browser",
        vault: false,
        secrets: [],
        envSecrets: [],
        deleteAfterSeconds,
        archiveSeconds: deleteAfterSeconds,
        metadata,
      });
    } catch (primaryErr) {
      const details = extractErrorDetails(primaryErr);
      if (details.status !== 400 || details.code !== "unknown_field") {
        throw primaryErr;
      }
      // Older servers refuse fields the hardened payload sends, so the
      // fallback create sends only what the vendor SDK's own create did.
      const templateId = await resolveInstaboxTemplateId(
        ctx,
        "agent-browser",
        composed.signal,
      );
      op = await sendCreate({
        name,
        templateId,
        vault: false,
        archiveSeconds: deleteAfterSeconds,
        metadata,
      });
    }
    acceptedOp = op;
    noteMachineId(op.machineId);
    const settledOp = await waitForInstaboxOperation(
      ctx,
      op,
      CREATE_OP_TIMEOUT_MS,
      composed.signal,
    );
    noteMachineId(settledOp.machineId);
    if (!machineId) {
      throw instaboxError(
        "InstaBox create did not report a machine id",
        "invalid_response",
      );
    }
    return await connectInstaboxMachine(ctx, machineId, composed.signal);
  })();

  /**
   * Runs the shared recovery for a create this adapter may have left a
   * machine behind. InstaBox has no list route, so the only resource the
   * recovery can name is a machine id this create itself reported: one that
   * a reply already carried, or one its accepted operation still names.
   * A create POST the API accepted names its machine through that
   * operation, polled without the aborted signal and within the recovery
   * budget; every other unknown outcome reports a fixed-text error, so the
   * report stays incomplete and the follow-up unconfirmed, never settled.
   */
  const reconcile = (lateCreate?: Promise<LateCreate<string>>) => {
    const cleanup = reconcileFailedCreate<string>({
      lookup: async (lookupSignal) => {
        if (postOutcome === "none" || postOutcome === "refused") {
          // No POST ever left, or the API definitely refused it.
          return [];
        }
        if (acceptedOp === undefined) {
          throw instaboxUnknownCreateOutcome();
        }
        let settled: InstaboxOperationLike;
        try {
          settled = await waitForInstaboxOperation(
            ctx,
            acceptedOp,
            CREATE_OP_TIMEOUT_MS,
            lookupSignal,
          );
        } catch (error) {
          // The operation record itself reported failure, so its create
          // made nothing. Any other error says nothing about the machine.
          if (error instanceof InstaboxOperationFailedError) return [];
          throw error;
        }
        const learned =
          asMachineId(settled.machineId) ?? asMachineId(acceptedOp.machineId);
        if (learned === undefined) {
          throw instaboxUnknownCreateOutcome();
        }
        // The id this recovery learned is recorded the way the create flow
        // records its own, so the delete of it is the tracked late delete
        // and the follow-up makes its promised fresh attempt when that
        // delete fails.
        noteMachineId(learned);
        lateMachineId = learned;
        return [learned];
      },
      owns: (id) => namedMachineIds.has(id),
      remove,
      describe: (id) => id,
      lateCreate,
      retry: { attempts: 1 },
    });
    // The delete a follow-up could not finish, read only after the
    // follow-up resolved, so the machine reference is never lost to it.
    let missedDelete: MissedDelete | undefined;
    const followUp: Promise<"settled" | "unconfirmed"> | undefined = lateCreate
      ? cleanup.then(async (report) => {
          if (report.status === "settled") return "settled";
          // A delete the recovery's budget cut short must not read as
          // final: one fresh attempt, free of its stop signal, runs before
          // anything is called unconfirmed.
          const retryDelete = async (
            id: string,
          ): Promise<"settled" | "unconfirmed"> => {
            try {
              await killNamed(id);
              return "settled";
            } catch (error) {
              missedDelete = { target: id, error };
              return "unconfirmed";
            }
          };
          if (lateDelete) {
            try {
              await lateDelete;
              return "settled";
            } catch {
              return lateMachineId !== undefined
                ? await retryDelete(lateMachineId)
                : "unconfirmed";
            }
          }
          // The recovery ran out of budget before the create reported its
          // machine: the id, once it arrives, is deleted the same way.
          const id = await pending.then(
            () => machineId ?? null,
            () => machineId ?? null,
          );
          if (id === null) return "unconfirmed";
          return await retryDelete(id);
        })
      : undefined;
    observeCleanupReport(cleanup, spec?.trackPendingCleanup, [ctx.apiKey], {
      provider: "instabox",
      target: name,
      ...(followUp ? { followUp } : {}),
      ...(followUp
        ? {
            finalReport: followUpFinalReport(
              cleanup,
              followUp,
              () => missedDelete,
            ),
          }
        : {}),
    });
    void followUp?.catch(() => {});
    return cleanup;
  };

  let interruption: ProviderAdapterError | undefined;
  let onComposedAbort: (() => void) | undefined;
  const detach = () => {
    if (onComposedAbort) {
      composed.signal.removeEventListener("abort", onComposedAbort);
    }
  };

  try {
    const created = await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        onComposedAbort = () => {
          interruption = composed.timedOut()
            ? instaboxCreateTimeout(spec?.createTimeoutMs ?? 0)
            : instaboxCreateCancelled();
          detach();
          const lateCreate = pending.then(
            (created): LateCreate<string> => {
              lateMachineId = created;
              return { kind: "owned", resource: created };
            },
            (): LateCreate<string> => {
              if (machineId !== undefined) {
                lateMachineId = machineId;
                return { kind: "owned", resource: machineId };
              }
              // Only a create POST the API definitely refused can count
              // as making nothing. A POST it accepted may still be naming
              // its machine, and a POST whose outcome never arrived leaves
              // the machine's fate unknown; both stay with the recovery,
              // which reports them unconfirmed instead of settled. The
              // error's own status says nothing about which request
              // failed, and this adapter's 499 abort sits inside the range
              // a refusal check would test.
              return postOutcome === "refused" || postOutcome === "none"
                ? { kind: "not-owned" }
                : { kind: "failed" };
            },
          );
          // Registered before returning control to the caller.
          void reconcile(lateCreate);
          reject(interruption);
        };
        composed.signal.addEventListener("abort", onComposedAbort, {
          once: true,
        });
      }),
    ]);
    // The interrupt can land in the microtask window after the race has
    // resolved with a machine but before this code resumes. Its recovery is
    // already deleting that machine, so the caller is told the create was
    // interrupted instead of being handed a machine that is going away.
    if (interruption) throw interruption;
    return created;
  } catch (error) {
    detach();
    // An interrupted create already registered its recovery above. Any
    // other failure runs the same tracked recovery: a machine it named is
    // deleted before the error travels on, while an accepted-but-unnamed
    // create, or one whose POST never answered, is recovered in the
    // background, so the caller never waits for a machine that may not
    // exist and its unknown outcome is still reported. A refused create,
    // or an operation that itself reported failure, made nothing, so
    // nothing is run for it.
    if (!interruption) {
      if (machineId !== undefined) {
        lateMachineId = machineId;
        const cleanup = reconcile(
          Promise.resolve({ kind: "owned" as const, resource: machineId }),
        );
        if (!spec?.trackPendingCleanup) await cleanup;
      } else if (
        (latestPostOutcome() === "accepted" ||
          latestPostOutcome() === "unknown") &&
        !(error instanceof InstaboxOperationFailedError)
      ) {
        void reconcile(Promise.resolve({ kind: "failed" as const }));
      }
    }
    throw error;
  } finally {
    detach();
    composed.dispose();
  }
}

const defaultInstaboxFetch: typeof fetch = (input, init) =>
  globalThis.fetch(input, init);

export function createInstaboxAdapter(
  fetcher: typeof fetch = defaultInstaboxFetch,
  env: ProviderEnv = getDefaultProcessEnv(),
): SandboxProviderAdapter {
  return {
    descriptor: INSTABOX_DESCRIPTOR,

    configured(creds?: ProviderCredentials): boolean {
      return resolveInstaboxCredentials(creds, env) !== null;
    },

    async create(
      spec: SandboxCreateSpec,
      creds?: ProviderCredentials,
    ): Promise<SandboxHandle> {
      const resolved = resolveInstaboxCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "instabox",
          "setup",
          "INSTABOX_API_KEY is not configured",
          401,
        );
      }

      const ctx = instaboxRest(fetcher, resolved.apiKey, resolved.apiUrl);
      let machineId: string;
      try {
        machineId = await createInstaboxSandbox(
          ctx,
          buildMachineName(spec.runId, spec.attemptNumber),
          {
            "kubik-run": spec.runId,
            "kubik-attempt": String(spec.attemptNumber),
          },
          Math.min(86_400, Math.max(60, Math.ceil(spec.timeoutSeconds) + 60)),
          {
            ...(spec.signal ? { signal: spec.signal } : {}),
            ...(spec.createTimeoutMs !== undefined
              ? { createTimeoutMs: spec.createTimeoutMs }
              : {}),
            ...(spec.trackPendingCleanup
              ? { trackPendingCleanup: spec.trackPendingCleanup }
              : {}),
          },
        );
      } catch (error) {
        throw classifyInstaboxError(error);
      }

      return {
        nativeId: machineId,

        async exec(command: string, opts: ExecOptions): Promise<ExecResult> {
          const startedAt = Date.now();
          const timeoutMs = Math.min(
            MAX_EXEC_TIMEOUT_MS,
            Math.max(1_000, Math.round(opts.timeoutSeconds * 1000)),
          );

          try {
            const res = await execInstaboxCommand(ctx, machineId, command, {
              timeoutMs,
              signal: opts.signal,
              onStdout: opts.onStdout,
              onStderr: opts.onStderr,
            });
            return {
              exitCode: res.exitCode ?? 0,
              stdout: res.stdout ?? "",
              stderr: res.stderr ?? "",
              durationMs: Math.max(1, Date.now() - startedAt),
            };
          } catch (error) {
            if (isCommandExitErrorLike(error)) {
              if (error.timedOut) {
                throw new ProviderAdapterError(
                  "instabox",
                  "command",
                  error.message ||
                    `InstaBox command timed out after ${opts.timeoutSeconds}s`,
                  408,
                );
              }
              return {
                exitCode: error.exitCode,
                stdout: error.stdout ?? "",
                stderr: error.stderr ?? "",
                durationMs: Math.max(1, Date.now() - startedAt),
              };
            }
            throw classifyInstaboxError(error);
          }
        },

        async kill(): Promise<void> {
          try {
            await killInstaboxMachine(ctx, machineId);
          } catch (error) {
            if (isNotFoundError(error)) return;
            throw classifyInstaboxError(error);
          }
        },
      };
    },

    async killByRef(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<void> {
      const resolved = resolveInstaboxCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "instabox",
          "setup",
          "INSTABOX_API_KEY is not configured",
          401,
        );
      }

      const ctx = instaboxRest(fetcher, resolved.apiKey, resolved.apiUrl);
      try {
        await killInstaboxMachine(ctx, sandboxRef);
      } catch (error) {
        if (isNotFoundError(error)) {
          return;
        }
        throw classifyInstaboxError(error);
      }
    },

    async createSessionSandbox(
      spec: SessionCreateSpec,
      creds?: ProviderCredentials,
    ): Promise<SessionSandboxHandle> {
      const resolved = resolveInstaboxCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "instabox",
          "setup",
          "INSTABOX_API_KEY is not configured",
          401,
        );
      }

      const ctx = instaboxRest(fetcher, resolved.apiKey, resolved.apiUrl);
      const deleteAfterSeconds = Math.min(
        86_400,
        Math.max(
          60,
          Math.ceil(Math.max(spec.ttlSeconds, spec.maxTtlSeconds)) + 120,
        ),
      );
      let machineId: string;
      try {
        machineId = await createInstaboxSandbox(
          ctx,
          buildMachineName(spec.sessionId, spec.attemptNumber),
          {
            "kubik-session": spec.sessionId,
            "kubik-attempt": String(spec.attemptNumber),
          },
          deleteAfterSeconds,
          {
            ...(spec.signal ? { signal: spec.signal } : {}),
            ...(spec.createTimeoutMs !== undefined
              ? { createTimeoutMs: spec.createTimeoutMs }
              : {}),
            ...(spec.trackPendingCleanup
              ? { trackPendingCleanup: spec.trackPendingCleanup }
              : {}),
          },
        );
      } catch (error) {
        throw classifyInstaboxError(error);
      }

      await putInstaboxActivityLease(
        ctx,
        machineId,
        "kubik-session",
        Math.min(3600, Math.max(30, spec.ttlSeconds)),
      ).catch(() => {});

      return buildInstaboxSessionHandle(ctx, machineId);
    },

    async connectSessionSandbox(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<SessionSandboxHandle> {
      const resolved = resolveInstaboxCredentials(creds, env);
      if (!resolved) {
        throw new ProviderAdapterError(
          "instabox",
          "setup",
          "INSTABOX_API_KEY is not configured",
          401,
        );
      }

      const ctx = instaboxRest(fetcher, resolved.apiKey, resolved.apiUrl);
      try {
        const machineId = await connectInstaboxMachine(ctx, sandboxRef);
        return buildInstaboxSessionHandle(ctx, machineId);
      } catch (error) {
        throw classifyInstaboxError(error);
      }
    },

    async getUsageByRef(
      sandboxRef: string,
      creds?: ProviderCredentials,
    ): Promise<ProviderUsageSummary | null> {
      const resolved = resolveInstaboxCredentials(creds, env);
      if (!resolved) return null;

      const ctx = instaboxRest(fetcher, resolved.apiKey, resolved.apiUrl);

      try {
        const usage = await getInstaboxUsage(ctx, sandboxRef);
        if (!usage) return null;
        return {
          costUsd: computeInstaboxUsageUsd(usage),
          exact: true,
          vcpuSeconds: usage.vcpuSeconds,
          memGiBSeconds: usage.memGiBSeconds,
          runningSeconds: usage.runningSeconds,
          currency: "usd",
        };
      } catch {
        return null;
      }
    },
  };
}
