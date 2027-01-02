import {
  MAX_SESSION_TRANSFER_BYTES,
  ProviderAdapterError,
  assertRemoteRegularFileProbeWithinLimit,
  buildRemoteRegularFileSizeProbeCommand,
  type DetachedPollOptions,
  type DetachedPollResult,
  type ProviderCredentials,
  type ProviderUsageSummary,
  type SandboxProviderAdapter,
  type SessionExecOptions,
  type SessionSandboxHandle,
  type SizeTableEntry,
  type TrackPendingCleanup,
} from "./adapter.js";
import { assertSafeSandboxPath, shellQuote } from "./archive.js";
import { PROVIDER_CATALOG_BY_ID } from "./catalog.js";
import { getDefaultProcessEnv, type ProviderEnv } from "./env.js";
import { observeLateCreateCleanup } from "./failedCreateReconciliation.js";
import { downloadGuestArchive, uploadGuestArchive } from "./guestExec.js";
import { redactSensitiveText } from "../redaction.js";
import {
  abortable,
  composeAbortSignal,
  createRestClient,
  readBoundedBytes,
} from "./restClient.js";

export const BOAT_DESCRIPTOR = PROVIDER_CATALOG_BY_ID.get("boat")!;
// Every request stays on this origin; the API lives under `API_BASE_PATH`.
const ORIGIN = "https://boat.dev";
const API_BASE_PATH = "/api/v1";
// Observed IDs are `bx_` plus 8 lowercase base32 characters. Accept a wider
// shape so a format change never strands a created sandbox outside cleanup.
const SANDBOX_ID = /^bx_[a-z0-9]{6,32}$/;
// Deletion only needs a target that cannot reshape the URL: a created ID
// outside the handle shape must still be deletable, and the DELETE confirm
// header repeats it verbatim.
const DELETE_TARGET = /^[A-Za-z0-9_-]{1,128}$/;
const PROCESS_ID = /^[1-9]\d{0,15}$/;
// Per-request deadline for every boat.dev call. Dated sample (2026-12-28,
// "Request timing samples" in docs/research/boat-sandbox.md): the slowest of
// 72 api/v1 requests was a 6,018 ms command poll, so 30 s holds a 5x margin.
const API_TIMEOUT_MS = 30_000;
// Fallback create deadline when the caller sets no createTimeoutMs. Dated
// sample (2026-12-28, docs/research/boat-sandbox.md): 6 create-to-ready boots
// took a median 2,737 ms and at most 5,281 ms, so 120 s also absorbs the
// provisioning queueing a six-sample trial could not show.
const FALLBACK_CREATE_TIMEOUT_MS = 120_000;
const MIN_FILE_TIMEOUT_MS = 120_000;
const MAX_FILE_TIMEOUT_MS = 600_000;
/**
 * Assumed slowest sustained signed-URL throughput, in bytes per second,
 * sitting under its two anchor samples: boat.dev's 2 MiB signed upload
 * (10,491 ms on 2026-12-28, docs/research/boat-sandbox.md) and Blaxel's
 * 6 MiB read (32,296 ms in the 2027-01-01 concurrent run,
 * docs/research/provider-request-timings.md), about 195 and 190 KiB/s,
 * one sample each where the standards ask for six. boat.dev's other
 * signed transfers there (a 2 MiB read, 25 MiB writes and reads, a
 * 63 MiB archive) all ran faster per byte, and Daytona's slower about
 * 45 KiB/s 1 MiB read (2026-12-31) is covered by the timing doc's own
 * 600 s download deadline. The 25 MiB session cap gets 230 s at this
 * rate, against about 131 s at boat.dev's upload rate.
 */
const MIN_TRANSFER_BYTES_PER_SECOND = 128 * 1024;
/** Extra native TTL so Kubik's own deadline is reached before boat stops the VM. */
const TTL_GRACE_SECONDS = 120;
/**
 * Seconds a granted or confirmed TTL may fall short of the request before it
 * counts as refused. boat's clock starts at the request, so a reply composed
 * moments later can report a few seconds less.
 */
const TTL_TOLERANCE_SECONDS = 5;
const MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
const MAX_REPLY_BYTES = 13 * 1024 * 1024;
const MAX_EXEC_OUTPUT_BYTES = 1024 * 1024;
const POLL_MS = 250;
/** Longest a failed create spends finding and deleting what it may have made. */
const RECOVERY_BUDGET_MS = 60_000;
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const planErrors = new Set([
  "billing_required",
  "machine_class_plan_required",
  "plan_required",
  "team_member_cap_reached",
  "trial_machine_class_not_allowed",
  "trial_machine_type_not_allowed",
]);
/**
 * boat.dev error codes that refused the create before anything was billed
 * (503 capacity, per boat's limits guide). A replay after them can only
 * burn start quota.
 */
const refusalCodes = new Set(["no_ready_machine", "service_unavailable"]);

/**
 * A 4xx answer from the late POST proves the create was refused, so nothing
 * was made, except a 499: nginx's own 499 (client closed request) can reach
 * a client as an HTTP status and says as little about whether the create
 * landed as a caller abort does, so the main create path recovers it the
 * same way. Anything else (a timeout, a 5xx, a network drop, or a reply
 * whose ID cannot be used) leaves the outcome unknown and reports
 * incomplete.
 */
const isClearLateCreateRefusal = (error: unknown): boolean =>
  error instanceof BoatRequestError &&
  error.status !== 499 &&
  (error.status ?? 500) < 500;

type Json = Record<string, unknown>;
type BoatFetch = typeof globalThis.fetch;

function record(value: unknown): Json {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Json)
    : {};
}

function boatError(message: string, status = 502, setup = false) {
  return new ProviderAdapterError(
    "boat",
    setup ? "setup" : "infra",
    message,
    status,
  );
}

/** A boat.dev request error that carries the parsed API error code. */
class BoatRequestError extends ProviderAdapterError {
  readonly boatCode: string | undefined;

  constructor(message: string, status: number, setup: boolean, code?: string) {
    super("boat", setup ? "setup" : "infra", message, status);
    this.boatCode = code;
  }
}

function aborted() {
  return boatError("boat.dev operation cancelled", 499);
}

function sanitizeRef(id: unknown, pattern: RegExp): string {
  if (typeof id !== "string" || !pattern.test(id)) {
    throw boatError("Invalid boat.dev resource reference", 400, true);
  }
  return id;
}

function errorCode(body: Json): string | undefined {
  const code = body.code ?? record(body.error).code ?? body.error;
  return typeof code === "string" && /^[a-z][a-z0-9_]{1,63}$/i.test(code)
    ? code
    : undefined;
}

function requestError(status: number, code?: string) {
  const setup =
    status >= 400 &&
    status < 500 &&
    ![402, 408, 409, 429].includes(status) &&
    !(code && planErrors.has(code));
  const suffix = code ? " (" + code + ")" : "";
  return new BoatRequestError(
    "boat.dev request failed: HTTP " + status + suffix,
    status,
    setup,
    code,
  );
}

function keyFor(creds: ProviderCredentials | undefined, env: ProviderEnv) {
  return (
    creds?.boatApiKey?.trim() ||
    (!creds?.byokOnly ? env.BOAT_API_KEY?.trim() : undefined)
  );
}

function machineType(size?: SizeTableEntry): "small" | "default" {
  if (!size || (size.vcpu === 4 && size.memoryGb === 8)) return "default";
  if (size.vcpu === 2 && size.memoryGb === 4) return "small";
  throw boatError("boat.dev does not offer the requested sandbox size", 422);
}

/**
 * Native TTL for a Session sandbox. boat's TTL clock starts at the POST, but
 * Kubik's deadline starts once the sandbox is ready, so the grace must also
 * cover the boot window, bounded by the create timeout.
 */
function sessionTtlSeconds(ttlSeconds: number, createTimeoutMs?: number) {
  const bootSeconds = Math.ceil(
    (createTimeoutMs ?? FALLBACK_CREATE_TIMEOUT_MS) / 1000,
  );
  return ttlSeconds + TTL_GRACE_SECONDS + bootSeconds;
}

function wait(ms: number) {
  return new Promise<void>((resolve) => setTimeout(resolve, ms));
}

function makeClient(fetchImpl: BoatFetch, key: string) {
  // boat.dev is not retried here: a create is replayed only through its
  // Idempotency-Key, and a delete repeats on its own schedule below.
  const rest = createRestClient({
    providerId: "boat",
    origin: ORIGIN,
    fetcher: fetchImpl,
    headers: () => ({ authorization: "Bearer " + key }),
    timeoutMs: API_TIMEOUT_MS,
    maxBodyBytes: MAX_REPLY_BYTES,
    secrets: [key],
    classifyError: ({ status, parsed }) => {
      const code = errorCode(record(parsed));
      return requestError(
        status,
        code === key || (code && redactSensitiveText(code) !== code)
          ? undefined
          : code,
      );
    },
    onNetworkError: (_error, timedOut) =>
      timedOut
        ? boatError("boat.dev request timed out", 504)
        : // Network errors may contain the signed URL or headers.
          boatError("boat.dev network request failed"),
  });

  async function request(
    path: string,
    options: {
      method?: string;
      body?: Json;
      headers?: Record<string, string>;
      signal?: AbortSignal;
    } = {},
  ): Promise<Json> {
    let text: string;
    try {
      text = await rest.text({
        path: API_BASE_PATH + path,
        ...(options.method === undefined ? {} : { method: options.method }),
        ...(options.body === undefined ? {} : { json: options.body }),
        ...(options.headers === undefined ? {} : { headers: options.headers }),
        signal: options.signal,
      });
    } catch (error) {
      if (options.signal?.aborted) throw aborted();
      throw error;
    }
    let body: Json = {};
    if (text) {
      try {
        body = record(JSON.parse(text));
      } catch {
        throw boatError("Invalid boat.dev JSON response");
      }
    }
    if (body.ok === false) {
      const code = errorCode(body);
      throw requestError(
        Number(body.status) || 502,
        code === key || (code && redactSensitiveText(code) !== code)
          ? undefined
          : code,
      );
    }
    return body;
  }

  function path(id: string): string {
    return "/sandboxes/" + sanitizeRef(id, SANDBOX_ID);
  }

  async function remove(id: string) {
    const target = "/sandboxes/" + sanitizeRef(id, DELETE_TARGET);
    let lastError: unknown;
    for (const delay of [0, 500, 1500]) {
      if (delay) await wait(delay);
      try {
        await request(target, {
          method: "DELETE",
          headers: { "X-Ascii-Confirm-Delete": id },
        });
        return;
      } catch (error) {
        if (error instanceof ProviderAdapterError && error.status === 404)
          return;
        lastError = error;
        // Only rate limits and server-side failures are worth repeating.
        if (
          error instanceof ProviderAdapterError &&
          error.status !== 429 &&
          (error.status ?? 500) < 500
        )
          break;
      }
    }
    throw lastError;
  }

  /**
   * Finds the sandbox a failed create may have left behind and deletes it.
   * Replaying the POST with the same `Idempotency-Key` returns the original
   * sandbox (probed), so it stays authoritative after transport failures.
   * Returns true when a sandbox was deleted, so a caller that still holds the
   * original POST's reply knows whether that reply still owes a delete.
   */
  async function recoverCreated(
    post: () => Promise<Json>,
    name: string,
    token: string,
  ): Promise<boolean> {
    // Bound recovery so a cancelled or timed-out create settles promptly; the
    // sandbox TTL still caps spend if recovery runs out of time.
    const deadline = Date.now() + RECOVERY_BUDGET_MS;
    for (const delay of [0, 1000, 3000]) {
      if (delay) await wait(delay);
      if (Date.now() >= deadline) return false;
      try {
        const replayed = record((await post()).sandbox);
        if (
          typeof replayed.id === "string" &&
          DELETE_TARGET.test(replayed.id)
        ) {
          await remove(replayed.id);
          return true;
        }
        break;
      } catch (error) {
        if (
          error instanceof ProviderAdapterError &&
          error.failureClass === "setup"
        )
          break;
      }
    }
    return await removeIfCreated(name, token, deadline);
  }

  /**
   * The original POST may land after the recovery replay and the name lookup
   * both missed it; its reply then names a billed sandbox nobody else would
   * delete. The POST's own request timeout bounds this wait, and it runs only
   * when recovery deleted nothing, so a sandbox the replay or lookup already
   * handled is never deleted twice.
   */
  async function deleteLateOriginalPost(pending: Promise<Json>) {
    let sandbox: Json;
    try {
      sandbox = record((await pending).sandbox);
    } catch {
      // The POST never landed, so it created nothing to delete.
      return;
    }
    if (typeof sandbox.id === "string" && DELETE_TARGET.test(sandbox.id)) {
      await remove(sandbox.id).catch(() => {});
    }
  }

  async function removeIfCreated(
    name: string,
    token: string,
    deadline = Date.now() + RECOVERY_BUDGET_MS,
  ): Promise<boolean> {
    // Transport failure may hide a completed POST. Match both the unique name
    // and our operation label before deleting anything.
    for (const delay of [0, 500, 1500]) {
      if (delay) await wait(delay);
      if (Date.now() >= deadline) return false;
      // The list call can fail while the sandbox exists (5xx, 429); keep
      // looking while the deadline allows instead of abandoning the fallback.
      let result: Json;
      try {
        result = await request(
          "/sandboxes?limit=10&name=" + encodeURIComponent(name),
        );
      } catch {
        continue;
      }
      const sandboxes = Array.isArray(result.sandboxes) ? result.sandboxes : [];
      const owned = sandboxes
        .map(record)
        .find(
          (sandbox) =>
            sandbox.name === name && record(sandbox.labels).kubik === token,
        );
      if (owned && typeof owned.id === "string") {
        await remove(owned.id);
        return true;
      }
    }
    return false;
  }

  async function create(
    size: SizeTableEntry | undefined,
    ttlSeconds: number,
    createTimeoutMs: number | undefined,
    callerSignal: AbortSignal | undefined,
    track?: TrackPendingCleanup,
  ) {
    if (callerSignal?.aborted) throw aborted();
    const token = globalThis.crypto.randomUUID();
    const name = "kubik-" + token;
    const type = machineType(size);
    const composed = composeAbortSignal(
      createTimeoutMs ?? FALLBACK_CREATE_TIMEOUT_MS,
      callerSignal,
    );
    const signal = composed.signal;
    const post = () =>
      request("/sandboxes", {
        method: "POST",
        headers: { "Idempotency-Key": token },
        body: {
          name,
          type,
          ttlSeconds,
          noEnv: true,
          snapshots: false,
          monitoring: false,
          labels: { kubik: token },
        },
      });
    let id: string | undefined;
    // The raw ID of a 2xx create that failed the handle check: the sandbox is
    // billed, so it is still deleted by its raw ID when that is URL-safe.
    let createdId: string | undefined;
    let accepted = false;
    // The original POST, kept for the catch path: when recovery deletes
    // nothing, its late reply may still name a billed sandbox.
    let pendingPost: Promise<Json> | undefined;
    try {
      // The routing deadline may return before this POST settles. Keep this
      // promise pending through cleanup so the routing action can track it.
      // A caller abort stops waiting for the POST the same way: the create
      // itself keeps running, and the recovery below deletes what it lands.
      pendingPost = post();
      const created = await abortable(pendingPost, signal, aborted);
      accepted = true;
      let sandbox = record(created.sandbox);
      const rawId = sandbox.id;
      if (typeof rawId !== "string" || !SANDBOX_ID.test(rawId)) {
        if (typeof rawId === "string") createdId = rawId;
        // boat accepted the create, so an unusable ID is an infra failure and
        // the Run fails over rather than reporting a caller mistake.
        throw boatError("boat.dev returned an unusable sandbox ID");
      }
      id = rawId;
      const grantedTtl = sandbox.ttlSeconds ?? created.ttlSeconds;
      if (
        typeof grantedTtl !== "number" ||
        grantedTtl < ttlSeconds - TTL_TOLERANCE_SECONDS
      ) {
        throw boatError(
          "boat.dev could not honor the requested sandbox TTL",
          422,
        );
      }
      for (;;) {
        if (signal.aborted) throw aborted();
        if (
          sandbox.state === "ready" ||
          sandbox.state === "idle" ||
          sandbox.state === "running"
        )
          return id;
        if (
          !["init", "provisioning", "provisioned", "cloning"].includes(
            String(sandbox.state),
          )
        ) {
          throw boatError("boat.dev sandbox did not reach a usable state");
        }
        await abortable(wait(POLL_MS), signal, aborted);
        sandbox = record((await request(path(id), { signal })).sandbox);
      }
    } catch (error) {
      // A 4xx refusal means nothing was created. Anything else, including an
      // accepted reply Kubik could not read, may have left a billed sandbox.
      // A known capacity refusal code also means nothing was created, so the
      // recovery replay would only burn start quota.
      const refused =
        !accepted &&
        error instanceof BoatRequestError &&
        error.boatCode !== undefined &&
        refusalCodes.has(error.boatCode);
      // A caller abort is read from the caller's own signal, never from the
      // status: nginx's own 499 (client closed request) can reach a client
      // as an HTTP status, and nothing promises boat.dev never sends one.
      // A caller abort leaves the POST in flight, so a sandbox may still
      // land: the recovery replay and lookup below must run for it.
      const callerAborted = callerSignal?.aborted === true;
      const timedOut = composed.timedOut();
      const mayExist =
        !refused &&
        (accepted ||
          callerAborted ||
          timedOut ||
          // A server-sent 499 says as little about whether the create landed
          // as a caller abort does, so it recovers the same way.
          (error instanceof BoatRequestError && error.status === 499) ||
          !(error instanceof ProviderAdapterError) ||
          (error.status ?? 500) >= 500);
      // Cleanup failures must not replace the original error; the sandbox
      // TTL still caps spend if every delete attempt fails.
      if (id) await remove(id).catch(() => {});
      else if (createdId && DELETE_TARGET.test(createdId))
        await remove(createdId).catch(() => {});
      else if (mayExist) {
        const recovered = await recoverCreated(post, name, token).catch(
          () => false,
        );
        // Recovery confirmed nothing was left, so the original POST's own
        // reply is the last thing that can still name a billed sandbox.
        if (!recovered && pendingPost !== undefined) {
          if (track) {
            // A tracked caller is released at once and learns the late
            // delete's outcome from the report; a stalled POST must not
            // hold it for its whole request timeout.
            void observeLateCreateCleanup({
              pendingCreate: pendingPost.then((reply): string => {
                const sandbox = record(reply.sandbox);
                if (
                  typeof sandbox.id !== "string" ||
                  !DELETE_TARGET.test(sandbox.id)
                ) {
                  // A reply that names no deletable sandbox may still have
                  // billed one, so it reports incomplete, never settled.
                  throw boatError("boat.dev returned an unusable sandbox ID");
                }
                return sandbox.id;
              }),
              refused: isClearLateCreateRefusal,
              remove: (lateId) => remove(lateId),
              describe: (lateId) => lateId,
              track,
              provider: "boat",
              target: name,
              secrets: [key],
            });
          } else {
            await deleteLateOriginalPost(pendingPost);
          }
        }
      }
      if (composed.timedOut() && !callerSignal?.aborted) {
        throw boatError("boat.dev sandbox boot timed out", 504);
      }
      throw error;
    } finally {
      composed.dispose();
    }
  }

  async function transfer(
    id: string,
    guestPath: string,
    method: "GET" | "PUT",
    input: Uint8Array | number,
  ) {
    const bytes = typeof input === "number" ? input : input.byteLength;
    const timeoutMs = Math.min(
      MAX_FILE_TIMEOUT_MS,
      Math.max(
        MIN_FILE_TIMEOUT_MS,
        30_000 + Math.ceil((bytes / MIN_TRANSFER_BYTES_PER_SECOND) * 1000),
      ),
    );
    const urlResult = await request(
      path(id) +
        (method === "GET" ? "/files/download-url" : "/files/upload-url"),
      {
        method: "POST",
        // The URL only has to outlive this transfer; keep it short.
        body: { path: guestPath, ttlSeconds: Math.ceil(timeoutMs / 1000) + 30 },
      },
    );
    let url: URL;
    try {
      url = new URL(String(urlResult.url));
    } catch {
      throw boatError("boat.dev returned an invalid signed file URL");
    }
    if (
      urlResult.method !== method ||
      url.protocol !== "https:" ||
      !/^box-node-[a-z0-9]+\.on\.boat\.dev$/.test(url.hostname) ||
      url.pathname !== "/file-transfer" ||
      url.port ||
      url.username ||
      url.password ||
      url.hash
    ) {
      throw boatError("boat.dev returned an invalid signed file URL");
    }
    // The signed URL is on a different host than the API, so the transfer
    // uses the transport helpers directly instead of the pinned client.
    const composed = composeAbortSignal(timeoutMs);
    const signal = composed.signal;
    const timedOut = () => boatError("boat.dev file transfer timed out", 504);
    try {
      const response = await abortable(
        fetchImpl(url, {
          method,
          redirect: "error",
          ...(typeof input === "number" ? {} : { body: new Uint8Array(input) }),
          signal,
        }),
        signal,
        timedOut,
      );
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        throw requestError(response.status);
      }
      if (typeof input !== "number") {
        void response.body?.cancel().catch(() => {});
        return new Uint8Array();
      }
      return await abortable(
        readBoundedBytes(
          response,
          input,
          () =>
            boatError("boat.dev response exceeded the byte limit", 413, true),
          signal,
        ),
        signal,
        timedOut,
      );
    } catch (error) {
      if (signal.aborted) throw timedOut();
      if (error instanceof ProviderAdapterError) throw error;
      throw boatError("boat.dev file transfer request failed");
    } finally {
      composed.dispose();
    }
  }

  async function usage(id: string): Promise<ProviderUsageSummary | null> {
    try {
      const sandbox = record((await request(path(id))).sandbox);
      if (sandbox.state !== "archived") return null;
    } catch (error) {
      if (!(error instanceof ProviderAdapterError && error.status === 404))
        throw error;
    }
    let meter: Json;
    try {
      meter = await request(path(id) + "/usage");
    } catch (error) {
      if (error instanceof ProviderAdapterError && error.status === 404)
        return null;
      throw error;
    }
    const seconds = meter.seconds;
    const dollars = meter.dollars;
    const multiplier = meter.billingMultiplier;
    const size =
      meter.sandboxType === "small"
        ? BOAT_DESCRIPTOR.sizeTable.sizes.small
        : meter.sandboxType === "default"
          ? BOAT_DESCRIPTOR.sizeTable.default
          : undefined;
    if (
      meter.running !== false ||
      !size ||
      typeof dollars !== "number" ||
      !Number.isFinite(dollars) ||
      dollars < 0 ||
      typeof seconds !== "number" ||
      !Number.isFinite(seconds) ||
      seconds < 0 ||
      multiplier !== (meter.sandboxType === "small" ? 0.5 : 1)
    )
      return null;
    const runningSeconds = seconds / Number(multiplier);
    return {
      costUsd: dollars,
      exact: true,
      runningSeconds,
      vcpuSeconds: runningSeconds * size.vcpu,
      memGiBSeconds: runningSeconds * size.memoryGb,
    };
  }

  return { request, path, create, remove, transfer, usage };
}

function shellCommand(command: string, cwd?: string) {
  const prefix = cwd
    ? "cd -- " + shellQuote(assertSafeSandboxPath(cwd)) + " && "
    : "";
  return "env -u ASCII_TOKEN -- bash -c " + shellQuote(prefix + command);
}

const SIGNAL_NUMBERS: Readonly<Record<string, number>> = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGQUIT: 3,
  SIGILL: 4,
  SIGTRAP: 5,
  SIGABRT: 6,
  SIGBUS: 7,
  SIGFPE: 8,
  SIGKILL: 9,
  SIGUSR1: 10,
  SIGSEGV: 11,
  SIGUSR2: 12,
  SIGPIPE: 13,
  SIGALRM: 14,
  SIGTERM: 15,
};

/** A process killed by a signal exits like a shell reports it: 128 + n. */
function signalExitCode(signal: unknown): number | undefined {
  const number =
    typeof signal === "string"
      ? SIGNAL_NUMBERS[signal.toUpperCase()]
      : undefined;
  return number === undefined ? undefined : 128 + number;
}

function utf8Prefix(text: string, limit: number) {
  const bytes = encoder.encode(text);
  if (bytes.length <= limit) return { text, bytes: bytes.length };
  let stop = limit;
  while (stop > 0 && (bytes[stop] & 0xc0) === 0x80) stop--;
  return { text: decoder.decode(bytes.subarray(0, stop)), bytes: stop };
}

function readSlice(
  body: Json,
  stream: "stdout" | "stderr",
  offset: number,
  maxBytes: number,
) {
  const text = body[stream];
  const next = body[stream + "NextOffset"];
  if (typeof text !== "string" || !Number.isSafeInteger(next)) {
    throw boatError("Invalid boat.dev detached output");
  }
  const slice = utf8Prefix(text, maxBytes);
  const consumed = offset + slice.bytes;
  if (Number(next) !== offset + encoder.encode(text).byteLength) {
    throw boatError("boat.dev detached output offsets did not match its text");
  }
  return {
    chunk: slice.text,
    offset: consumed,
    remains: Number(next) > consumed,
  };
}

function sessionHandle(
  client: ReturnType<typeof makeClient>,
  id: string,
): SessionSandboxHandle {
  const path = client.path(id);
  const commandPath = path + "/commands";
  const processPath = (ref: string) =>
    commandPath + "/" + sanitizeRef(ref, PROCESS_ID);

  async function startDetached(command: string, opts?: { cwd?: string }) {
    const result = await client.request(commandPath, {
      method: "POST",
      body: { command: shellCommand(command, opts?.cwd), detached: true },
    });
    const processId = result.processId;
    if (!Number.isSafeInteger(processId) || Number(processId) <= 0) {
      throw boatError("boat.dev did not return a valid detached command ID");
    }
    const pid =
      typeof result.pid === "number" &&
      Number.isSafeInteger(result.pid) &&
      result.pid > 0
        ? result.pid
        : undefined;
    return { remoteCommandRef: String(processId), ...(pid ? { pid } : {}) };
  }

  async function killDetached(ref: string) {
    try {
      await client.request(processPath(ref), { method: "DELETE" });
    } catch (error) {
      if (!(error instanceof ProviderAdapterError && error.status === 404))
        throw error;
    }
  }

  async function pollDetached(
    ref: string,
    opts: DetachedPollOptions,
    signal?: AbortSignal,
  ): Promise<DetachedPollResult> {
    const { stdoutOffset, stderrOffset, maxBytes } = opts;
    if (
      ![stdoutOffset, stderrOffset, maxBytes].every(Number.isSafeInteger) ||
      stdoutOffset < 0 ||
      stderrOffset < 0 ||
      maxBytes < 4
    ) {
      throw boatError("Invalid boat.dev detached output cursor", 400, true);
    }
    const params = new URLSearchParams({
      stdoutOffset: String(stdoutOffset),
      stderrOffset: String(stderrOffset),
    });
    let result: Json;
    try {
      result = await client.request(
        processPath(ref) + "?" + params.toString(),
        {
          signal,
        },
      );
    } catch (error) {
      if (error instanceof ProviderAdapterError && error.status === 404) {
        return {
          status: "lost",
          stdoutChunk: "",
          stderrChunk: "",
          nextStdoutOffset: stdoutOffset,
          nextStderrOffset: stderrOffset,
        };
      }
      throw error;
    }
    if (
      typeof result.running !== "boolean" ||
      typeof result.more !== "boolean"
    ) {
      throw boatError("Invalid boat.dev detached command status");
    }
    const stdout = readSlice(result, "stdout", stdoutOffset, maxBytes);
    const stderr = readSlice(result, "stderr", stderrOffset, maxBytes);
    const running =
      result.running || result.more || stdout.remains || stderr.remains;
    const exitCode =
      result.status === "lost"
        ? undefined
        : Number.isSafeInteger(result.exitCode)
          ? Number(result.exitCode)
          : signalExitCode(result.signal);
    return {
      status: running ? "running" : exitCode === undefined ? "lost" : "exited",
      ...(!running && exitCode !== undefined ? { exitCode } : {}),
      stdoutChunk: stdout.chunk,
      stderrChunk: stderr.chunk,
      nextStdoutOffset: stdout.offset,
      nextStderrOffset: stderr.offset,
    };
  }

  async function exec(command: string, opts: SessionExecOptions) {
    if (opts.signal?.aborted) throw aborted();
    const started = Date.now();
    const seconds = Math.min(600, Math.max(1, Math.ceil(opts.timeoutSeconds)));
    const composed = composeAbortSignal(seconds * 1000, opts.signal);
    const signal = composed.signal;
    // Commands that are still starting when the caller disconnects must obey
    // an independent guest deadline until the native process ID is available.
    const pending = startDetached(
      "timeout --foreground --kill-after=1s " +
        seconds +
        "s " +
        shellCommand(command),
      { cwd: opts.cwd },
    );
    let ref: string | undefined;
    try {
      ref = (await abortable(pending, signal, aborted)).remoteCommandRef;
      let stdout = "";
      let stderr = "";
      let stdoutOffset = 0;
      let stderrOffset = 0;
      for (;;) {
        const result = await pollDetached(
          ref,
          { stdoutOffset, stderrOffset, maxBytes: 64 * 1024 },
          signal,
        );
        const nextOut = utf8Prefix(
          result.stdoutChunk,
          Math.max(0, MAX_EXEC_OUTPUT_BYTES - stdoutOffset),
        ).text;
        const nextErr = utf8Prefix(
          result.stderrChunk,
          Math.max(0, MAX_EXEC_OUTPUT_BYTES - stderrOffset),
        ).text;
        stdout += nextOut;
        stderr += nextErr;
        if (nextOut) opts.onStdout?.(nextOut);
        if (nextErr) opts.onStderr?.(nextErr);
        const progressed =
          stdoutOffset !== result.nextStdoutOffset ||
          stderrOffset !== result.nextStderrOffset;
        stdoutOffset = result.nextStdoutOffset;
        stderrOffset = result.nextStderrOffset;
        if (result.status === "lost")
          throw boatError("boat.dev lost the command state");
        if (result.status === "exited") {
          return {
            exitCode: result.exitCode!,
            stdout,
            stderr,
            durationMs: Date.now() - started,
          };
        }
        if (!progressed) await abortable(wait(POLL_MS), signal, aborted);
      }
    } catch (error) {
      if (ref) await killDetached(ref).catch(() => {});
      else
        // The start never resolved, so its ref is unknown until it does: the
        // kill is detached instead of blocking the rejection, the way a
        // caller abort must reject promptly while late cleanup runs.
        void pending
          .then((started) => killDetached(started.remoteCommandRef))
          .catch(() => {});
      if (composed.timedOut() && !opts.signal?.aborted)
        throw new ProviderAdapterError(
          "boat",
          "command",
          "boat.dev command timed out after " + seconds + "s",
          408,
        );
      throw error;
    } finally {
      composed.dispose();
    }
  }

  async function stage<T>(withStage: (temporary: string) => Promise<T>) {
    // mktemp creates the directory atomically with owner-only permissions.
    // Only accept its exact path shape before constructing the cleanup command.
    const created = await exec(
      "umask 077; mktemp -d -- /tmp/.kubik-boat-XXXXXXXXXX",
      { timeoutSeconds: 15 },
    );
    const dir = created.stdout.trim();
    if (
      created.exitCode !== 0 ||
      !/^\/tmp\/\.kubik-boat-[A-Za-z0-9]{10}$/.test(dir)
    ) {
      throw boatError("Could not create private boat.dev file staging");
    }
    const temporary = dir + "/payload";
    try {
      const allocated = await exec(
        "install -m 0600 -- /dev/null " + shellQuote(temporary),
        { timeoutSeconds: 15 },
      );
      if (allocated.exitCode !== 0)
        throw boatError("Could not allocate private boat.dev file staging");
      return await withStage(temporary);
    } finally {
      await exec("rm -rf -- " + shellQuote(dir), {
        timeoutSeconds: 15,
      }).catch(() => {});
    }
  }

  async function writeBytes(
    destination: string,
    bytes: Uint8Array,
    limit: number,
  ) {
    if (bytes.byteLength > limit)
      throw boatError("boat.dev file exceeds the byte limit", 413, true);
    await stage(async (temporary) => {
      await client.transfer(id, temporary, "PUT", bytes);
      const parent = destination.slice(0, destination.lastIndexOf("/")) || "/";
      const move = await exec(
        "chmod 0600 -- " +
          shellQuote(temporary) +
          " && mkdir -p -- " +
          shellQuote(parent) +
          " && mv -fT -- " +
          shellQuote(temporary) +
          " " +
          shellQuote(destination),
        { timeoutSeconds: 30 },
      );
      if (move.exitCode !== 0)
        throw boatError("Could not write the boat.dev sandbox file", 400, true);
    });
  }

  async function readBytes(source: string, limit: number) {
    const probe = await exec(
      buildRemoteRegularFileSizeProbeCommand(shellQuote(source)),
      { timeoutSeconds: 30 },
    );
    assertRemoteRegularFileProbeWithinLimit(probe, limit, "boat");
    return await stage(async (temporary) => {
      const copy = await exec(
        "cp -- " + shellQuote(source) + " " + shellQuote(temporary),
        { timeoutSeconds: 30 },
      );
      if (copy.exitCode !== 0)
        throw boatError("Could not read the boat.dev sandbox file", 404, true);
      try {
        return await client.transfer(id, temporary, "GET", limit);
      } catch (error) {
        // A dropped download of the staged copy is safe to repeat; a live
        // 25 MiB probe lost one connection mid-stream and then succeeded.
        if (
          !(error instanceof ProviderAdapterError) ||
          (error.status !== 502 && error.status !== 504)
        )
          throw error;
        return await client.transfer(id, temporary, "GET", limit);
      }
    });
  }

  return {
    nativeId: id,
    exec,
    startDetached,
    pollDetached,
    killDetached,
    kill: () => client.remove(id),
    getUsageSummary: () => client.usage(id),
    writeFile: (path, bytes) =>
      writeBytes(
        assertSafeSandboxPath(path),
        bytes,
        MAX_SESSION_TRANSFER_BYTES,
      ),
    readFile: (path, maxBytes) =>
      readBytes(
        assertSafeSandboxPath(path),
        Math.min(maxBytes, MAX_SESSION_TRANSFER_BYTES),
      ),
    uploadArchive: (dir, tarGzBytes) =>
      uploadGuestArchive({
        providerId: "boat",
        dir,
        tarGzBytes,
        exec,
        timeoutSeconds: 120,
        writeBytes: (path, bytes) => writeBytes(path, bytes, MAX_ARCHIVE_BYTES),
      }),
    downloadArchive: (dir, maxBytes) =>
      downloadGuestArchive({
        providerId: "boat",
        dir,
        maxBytes: Math.min(maxBytes, MAX_ARCHIVE_BYTES),
        exec: (command, opts) => exec("umask 077; " + command, opts),
        timeoutSeconds: 120,
        readBytes: (path, _probedBytes, limit) => readBytes(path, limit),
      }),
    async renewTtl(ttlSeconds) {
      const requested = ttlSeconds + TTL_GRACE_SECONDS;
      const result = await client.request(path, {
        method: "PATCH",
        body: { ttlSeconds: requested, extendOnly: true },
      });
      const renewed = record(result.sandbox).ttlSeconds ?? result.ttlSeconds;
      if (
        typeof renewed !== "number" ||
        renewed < requested - TTL_TOLERANCE_SECONDS
      ) {
        return {
          providerRenewed: false,
          note: "boat.dev did not confirm the requested sandbox TTL",
        };
      }
      return { providerRenewed: true };
    },
  };
}

const defaultFetch: BoatFetch = (input, init) => globalThis.fetch(input, init);

export function createBoatAdapter(
  fetchImpl: BoatFetch = defaultFetch,
  env: ProviderEnv = getDefaultProcessEnv(),
): SandboxProviderAdapter {
  function clientFor(creds?: ProviderCredentials) {
    const key = keyFor(creds, env);
    if (!key) throw boatError("boat.dev requires an API key", 401, true);
    return makeClient(fetchImpl, key);
  }

  return {
    descriptor: BOAT_DESCRIPTOR,
    configured: (creds) => Boolean(keyFor(creds, env)),
    async create(spec, creds) {
      const client = clientFor(creds);
      const id = await client.create(
        spec.size,
        Math.max(120, spec.timeoutSeconds + 60),
        spec.createTimeoutMs,
        spec.signal,
        spec.trackPendingCleanup,
      );
      return sessionHandle(client, id);
    },
    async createSessionSandbox(spec, creds) {
      if (spec.image)
        throw boatError("boat.dev does not support custom images", 400, true);
      const client = clientFor(creds);
      const id = await client.create(
        spec.size,
        sessionTtlSeconds(spec.ttlSeconds, spec.createTimeoutMs),
        spec.createTimeoutMs,
        spec.signal,
        spec.trackPendingCleanup,
      );
      return sessionHandle(client, id);
    },
    async connectSessionSandbox(id, creds) {
      return sessionHandle(clientFor(creds), id);
    },
    killByRef: (id, creds) => clientFor(creds).remove(id),
    getUsageByRef: (id, creds) => clientFor(creds).usage(id),
  };
}
