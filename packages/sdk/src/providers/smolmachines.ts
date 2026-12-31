import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { redactSensitiveText } from "../redaction.js";
import {
  assertHttpsPreviewUrl,
  assertPreviewPort,
  assertRemoteRegularFileProbeWithinLimit,
  buildRemoteRegularFileSizeProbeCommand,
  MAX_SESSION_TRANSFER_BYTES,
  PREVIEW_MIN_TTL_SECONDS,
  previewUnsupportedError,
  ProviderAdapterError,
  resolveSessionPreviewTtlSeconds,
  throwIfPreviewAborted,
  type AdapterPreviewUrlOptions,
  type ExecResult,
  type PreviewUrl,
  type ProviderCredentials,
  type ProviderUsageSummary,
  type SandboxHandle,
  type SandboxProviderAdapter,
  type SessionExecOptions,
  type SessionSandboxHandle,
  type SizeTableEntry,
  type TrackPendingCleanup,
} from "./adapter.js";
import { assertSafeSandboxPath, shellQuote } from "./archive.js";
import { PROVIDER_CATALOG } from "./catalog.js";
import { base64ToUint8Array, decodeUtf8BoundarySafe } from "./utf8.js";
import { getDefaultProcessEnv, type ProviderEnv } from "./env.js";
import {
  observeCleanupReport,
  reconcileFailedCreate,
} from "./failedCreateReconciliation.js";
import {
  buildDetachedProcessGroupKillCommand,
  buildProcessGroupKillCommand,
  downloadGuestArchive,
  uploadGuestArchive,
  wrapWithProcessGroup,
} from "./guestExec.js";

const ORIGIN = "https://api.smolmachines.com";
// Pinned default image, verified with the required guest tools.
const DEFAULT_IMAGE =
  "docker.io/library/node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e";
// Six calls per operation on 2026-12-28, docs/research/smolmachines-sandbox.md:
// create to ready <= 5,295 ms, exec start <= 317 ms, poll <= 262 ms,
// delete <= 420 ms. The API can hold exec polling for up to 25 seconds.
const API_TIMEOUT_MS = 30_000;
const CREATE_TIMEOUT_MS = 60_000;
const RUN_TTL_GRACE_SECONDS = 60;
// 64 MiB downloads took about 69 s on 2026-12-28, so transfers scale by size.
const TRANSFER_BASE_TIMEOUT_MS = 30_000;
const TRANSFER_TIMEOUT_MS_PER_MIB = 1_500;
const MAX_ARCHIVE_TRANSFER_BYTES = 64 * 1024 * 1024;
const ARCHIVE_EXEC_TIMEOUT_SECONDS = 120;
const PROBE_EXEC_TIMEOUT_SECONDS = 15;
const GUEST_STOP_TIMEOUT_MS = 3_000;
const MAX_PUBLISHED_PORTS = 16;
const PORT_UPDATE_ATTEMPTS = 3;
const ID = "smolmachines";
export const SMOLMACHINES_DESCRIPTOR = PROVIDER_CATALOG.find(
  (entry) => entry.id === ID,
)!;

interface Machine {
  id: string;
  name: string;
  ready: boolean;
  state?: string;
  ports?: Array<{ port: number }>;
  /** RFC 3339 create time, when the API reports it. */
  createdAt?: string | null;
  /** Hard TTL the machine was created with, when the API reports it. */
  ttlSeconds?: number | null;
  /** RFC 3339 time the API deletes the machine, when it reports one. */
  expiresAt?: string | null;
}

/**
 * Epoch ms when the API deletes the machine. The TTL is fixed at creation, so
 * the machine response's `expiresAt` (or `createdAt` + `ttlSeconds`) pins it;
 * a create falls back to the pre-request clock plus the requested TTL, a
 * conservative bound because the machine was created after that clock.
 */
function machineHardDeadlineAt(
  machine: Machine,
  requestedTtlSeconds?: number,
  requestedAtMs?: number,
): number | undefined {
  const expiresAt = Date.parse(machine.expiresAt ?? "");
  if (Number.isFinite(expiresAt)) return expiresAt;
  const createdAt = Date.parse(machine.createdAt ?? "");
  const ttlSeconds = machine.ttlSeconds ?? Number.NaN;
  if (
    Number.isFinite(createdAt) &&
    Number.isFinite(ttlSeconds) &&
    ttlSeconds > 0
  ) {
    return createdAt + ttlSeconds * 1000;
  }
  if (requestedTtlSeconds !== undefined && requestedAtMs !== undefined) {
    return requestedAtMs + Math.ceil(requestedTtlSeconds) * 1000;
  }
  return undefined;
}

interface PortLinks {
  urls?: Record<string, string>;
  expiresAt?: string | null;
}

interface Problem {
  code?: string;
  detail?: string;
  retryable?: boolean;
}

interface Usage {
  usage?: {
    totalUptimeSeconds: number;
    cpuHours: number;
    memoryGbHours: number;
  };
  cost?: { totalMicros: number };
}

interface ExecPoll {
  done: boolean;
  next: number;
  output: Array<{ stream: "stdout" | "stderr"; data: string }>;
  exitCode?: number | null;
  lost?: { from: number; to: number } | null;
  error?: string | null;
}

interface RequestOptions {
  method?: "GET" | "POST" | "PUT" | "DELETE";
  body?: object;
  bytes?: Uint8Array;
  signal?: AbortSignal;
  timeoutMs?: number;
  idempotent?: boolean;
}

const REGISTRY_REFUSAL =
  /\b(?:image|manifest|registry|repository|pull(?:ing)?)\b/i;
const RESOURCE_REFUSAL =
  /\b(?:quota|concurrency limit reached|capacity|no ready\b[^.]*\bnode|plan\b[^.]*\b(?:limits?|allows?|supports?|maximum|size|cpu|memory)|(?:size|cpu|memory|resources?)\b[^.]*\b(?:exceeds?|limits?|not allowed|not supported|too (?:large|small)))\b/i;

function providerError(
  message: string,
  status?: number,
  failureClass: "command" | "setup" | "infra" = "infra",
) {
  return new ProviderAdapterError(
    ID,
    failureClass,
    `Smol Machines: ${message}`,
    status,
  );
}

function requestError(status: number, problem: Problem, key: string) {
  const detail = typeof problem.detail === "string" ? problem.detail : "";
  const resourceRefusal =
    status === 422 &&
    !REGISTRY_REFUSAL.test(detail) &&
    RESOURCE_REFUSAL.test(detail);
  const setup = [400, 401, 403, 404, 422].includes(status) && !resourceRefusal;
  const message = detail || `HTTP ${status}`;
  return providerError(
    redactSensitiveText(message, [key]),
    status,
    setup ? "setup" : "infra",
  );
}

function retryDelay(header: string | null, attempt: number) {
  if (header !== null) {
    const ms = /^\d+$/.test(header)
      ? Number(header) * 1000
      : Date.parse(header) - Date.now();
    if (Number.isFinite(ms)) return Math.max(0, ms);
  }
  return 200 * 2 ** attempt;
}

function machinePath(id: string) {
  if (!id || id === "." || id === "..")
    throw providerError("Invalid machine reference", 400, "setup");
  return "/v1/machines/" + encodeURIComponent(id);
}

function transferTimeoutMs(bytes: number) {
  return (
    TRANSFER_BASE_TIMEOUT_MS +
    Math.ceil((bytes / (1024 * 1024)) * TRANSFER_TIMEOUT_MS_PER_MIB)
  );
}

function tooLarge(maxBytes: number) {
  return providerError(
    `Transfer exceeds ${maxBytes} bytes limit`,
    413,
    "setup",
  );
}

function cancelReaderOnAbort<T>(
  reader: ReadableStreamDefaultReader<T>,
  signal: AbortSignal,
) {
  const cancel = () => {
    void reader.cancel().catch(() => {});
  };
  signal.addEventListener("abort", cancel, { once: true });
  if (signal.aborted) cancel();
  return () => {
    signal.removeEventListener("abort", cancel);
    cancel();
  };
}

function client(fetcher: typeof fetch, key: string) {
  async function request<T>(
    path: string,
    options: RequestOptions,
    read: (response: Response, signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const {
      method = "GET",
      body,
      bytes,
      signal: external,
      timeoutMs = API_TIMEOUT_MS,
    } = options;
    const timeout = new AbortController();
    const start = Date.now();
    const timer = setTimeout(() => timeout.abort(), timeoutMs);
    const signal = external
      ? AbortSignal.any([external, timeout.signal])
      : timeout.signal;
    try {
      for (let attempt = 0; ; attempt++) {
        signal.throwIfAborted();
        const url = new URL(path, ORIGIN);
        if (url.origin !== ORIGIN)
          throw providerError("Invalid API origin", 400, "setup");
        let response: Response;
        try {
          response = await fetcher(url, {
            method,
            redirect: "error",
            headers: {
              Authorization: `Bearer ${key}`,
              ...(body ? { "Content-Type": "application/json" } : {}),
              ...(bytes
                ? {
                    "Content-Type": "application/octet-stream",
                    "Content-Length": String(bytes.byteLength),
                  }
                : {}),
            },
            body: body
              ? JSON.stringify(body)
              : (bytes as Uint8Array<ArrayBuffer> | undefined),
            signal,
          });
        } catch (error) {
          const waitMs = retryDelay(null, attempt);
          if (
            !signal.aborted &&
            method === "GET" &&
            attempt < 2 &&
            Date.now() - start + waitMs < timeoutMs
          ) {
            await delay(waitMs, undefined, { signal });
            continue;
          }
          throw error;
        }
        if (response.ok) {
          const result = await read(response, signal);
          signal.throwIfAborted();
          return result;
        }
        const problem: Problem =
          (await response.json().catch(() => null)) ?? {};
        signal.throwIfAborted();
        const retry =
          response.status === 429 ||
          ((options.idempotent ?? method !== "POST") &&
            [502, 503, 504].includes(response.status) &&
            !(
              response.status === 503 && problem.code === "machine_interrupted"
            ));
        const waitMs = retryDelay(response.headers.get("Retry-After"), attempt);
        if (
          !retry ||
          attempt >= 2 ||
          Date.now() - start + waitMs >= timeoutMs
        ) {
          throw requestError(response.status, problem, key);
        }
        await delay(waitMs, undefined, { signal });
      }
    } catch (error) {
      if (signal.aborted) {
        throw providerError(
          external?.aborted ? "Request aborted" : "Request timed out",
          408,
        );
      }
      if (error instanceof ProviderAdapterError) throw error;
      throw providerError(
        `API request failed: ${redactSensitiveText(error instanceof Error ? error.message : String(error), [key])}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    upload(path: string, bytes: Uint8Array, signal: AbortSignal) {
      return request(
        path,
        {
          method: "PUT",
          bytes,
          signal,
          timeoutMs: transferTimeoutMs(bytes.byteLength),
        },
        async () => {},
      );
    },
    download(
      path: string,
      expectedBytes: number,
      maxBytes: number,
      signal: AbortSignal,
    ) {
      return request(
        path,
        { signal, timeoutMs: transferTimeoutMs(expectedBytes) },
        async (response, requestSignal) => {
          if (Number(response.headers.get("Content-Length")) > maxBytes) {
            void response.body?.cancel().catch(() => {});
            throw tooLarge(maxBytes);
          }
          if (!response.body) return new Uint8Array();
          const reader = response.body.getReader();
          const finish = cancelReaderOnAbort(reader, requestSignal);
          const chunks: Uint8Array[] = [];
          let length = 0;
          try {
            while (true) {
              const { value, done } = await reader.read();
              requestSignal.throwIfAborted();
              if (done) break;
              length += value.byteLength;
              if (length > maxBytes) throw tooLarge(maxBytes);
              chunks.push(value);
            }
          } finally {
            finish();
          }
          const result = new Uint8Array(length);
          let offset = 0;
          for (const chunk of chunks) {
            result.set(chunk, offset);
            offset += chunk.byteLength;
          }
          return result;
        },
      );
    },
    json<T>(path: string, options: RequestOptions = {}) {
      return request<T | undefined>(path, options, async (response) =>
        response.status === 204 ? undefined : ((await response.json()) as T),
      );
    },
    sse(
      path: string,
      options: RequestOptions,
      emit: (stream: "stdout" | "stderr", text: string) => void,
    ) {
      return request(path, options, (response, signal) =>
        readExecEvents(response, emit, key, signal),
      );
    },
  };
}

async function readExecEvents(
  response: Response,
  emit: (stream: "stdout" | "stderr", text: string) => void,
  key: string,
  signal: AbortSignal,
): Promise<number> {
  if (!response.body) throw providerError("Missing exec event stream");
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  const finish = cancelReaderOnAbort(reader, signal);
  let pending = "";
  let event = "";
  let data: string[] = [];
  function readLine(line: string) {
    if (!line) {
      const value = data.join("\n");
      const type = event;
      event = "";
      data = [];
      if (type === "stdout" || type === "stderr") emit(type, value);
      if (type === "error")
        throw providerError(redactSensitiveText(value, [key]));
      if (type === "exit") {
        const payload = JSON.parse(value) as { exitCode?: number };
        if (Number.isInteger(payload.exitCode)) return payload.exitCode;
      }
    } else if (line.startsWith("event:")) {
      event = line.slice(6).replace(/^ /, "");
    } else if (line.startsWith("data:")) {
      data.push(line.slice(5).replace(/^ /, ""));
    }
    return undefined;
  }
  try {
    while (true) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      pending += value;
      let end: number;
      while ((end = pending.indexOf("\n")) !== -1) {
        const exitCode = readLine(pending.slice(0, end).replace(/\r$/, ""));
        if (exitCode !== undefined) return exitCode;
        pending = pending.slice(end + 1);
      }
    }
    throw providerError("Exec event stream ended before exit");
  } finally {
    finish();
  }
}

/** SHA-256 of a caller key, so equality checks never need the plaintext value. */
function hashCallerKey(key: string) {
  return createHash("sha256").update(key).digest("hex");
}

function settledUsage(result?: Usage): ProviderUsageSummary | null {
  const { usage, cost } = result ?? {};
  if (
    !usage ||
    !cost ||
    !Number.isFinite(cost.totalMicros) ||
    !Number.isFinite(usage.totalUptimeSeconds) ||
    (usage.totalUptimeSeconds === 0 && cost.totalMicros === 0)
  )
    return null;
  // The API can omit the per-resource fields, so they record zero instead of NaN.
  return {
    costUsd: cost.totalMicros / 1e6,
    exact: true,
    vcpuSeconds: Number.isFinite(usage.cpuHours) ? usage.cpuHours * 3600 : 0,
    memGiBSeconds: Number.isFinite(usage.memoryGbHours)
      ? usage.memoryGbHours * 3600
      : 0,
    runningSeconds: usage.totalUptimeSeconds,
    currency: "usd",
  };
}

function isStatus(error: unknown, status: number) {
  return error instanceof ProviderAdapterError && error.status === status;
}

type SmolClient = ReturnType<typeof client>;

async function remove(api: SmolClient, path: string, signal?: AbortSignal) {
  try {
    return await api.json<Usage>(path, { method: "DELETE", signal });
  } catch (error) {
    if (!isStatus(error, 404)) throw error;
    return undefined;
  }
}

// The API has no running-state condition for exec or file calls. An external stop
// can still race between this check and a request that would wake the machine.
async function assertStarted(
  api: SmolClient,
  path: string,
  signal: AbortSignal,
) {
  const machine = await api.json<Machine>(path, { signal });
  if (machine?.state !== "started")
    throw providerError("Machine is not running", 409);
}

function handleFor(
  id: string,
  api: SmolClient,
  key: string,
  destroy: () => Promise<void>,
  getUsageSummary: () => Promise<ProviderUsageSummary | null>,
  session?: { trackPendingCleanup?: TrackPendingCleanup },
): SandboxHandle {
  const path = machinePath(id);
  const active = new Set<{
    abort: AbortController;
    stop: () => Promise<unknown>;
  }>();
  let killed = false;
  let deletion: Promise<void> | undefined;
  return {
    nativeId: id,
    async closeWithUsage() {
      await this.kill();
      return getUsageSummary();
    },
    async exec(command: string, opts: SessionExecOptions): Promise<ExecResult> {
      if (killed) throw providerError("Machine is closing", 409);
      const started = Date.now();
      const abort = new AbortController();
      const deadline = AbortSignal.timeout((opts.timeoutSeconds + 5) * 1000);
      const signal = AbortSignal.any([
        abort.signal,
        deadline,
        ...(opts.signal ? [opts.signal] : []),
      ]);
      const execId = crypto.randomUUID();
      const execPath = `${path}/execs/${encodeURIComponent(execId)}`;
      const pgidFile = "/tmp/.kubik-exec-" + execId + ".pid";
      const cancelledFile = shellQuote(pgidFile + ".cancelled");
      let supported = true;
      let sent = false;
      let stopGroup = false;
      let stopping: Promise<unknown> | undefined;
      const running = {
        abort,
        stop: () => {
          stopGroup ||= signal.aborted;
          if (!sent) return Promise.resolve();
          stopping ??= (async () => {
            try {
              if (session && stopGroup) {
                const cleanupSignal = AbortSignal.timeout(
                  GUEST_STOP_TIMEOUT_MS,
                );
                await assertStarted(api, path, cleanupSignal);
                // The marker closes the race with an exec that starts after this cleanup.
                const cleanup = await api.json<{ exitCode: number }>(
                  path + "/exec",
                  {
                    method: "POST",
                    signal: cleanupSignal,
                    body: {
                      command: [
                        "sh",
                        "-c",
                        ": > " +
                          cancelledFile +
                          " || exit 1\n" +
                          buildProcessGroupKillCommand({ pidFile: pgidFile }),
                      ],
                      timeoutSeconds: GUEST_STOP_TIMEOUT_MS / 1000,
                    },
                  },
                );
                if (cleanup?.exitCode !== 0)
                  throw providerError("Guest process cleanup failed");
              }
            } finally {
              if (supported) {
                await remove(
                  api,
                  execPath,
                  AbortSignal.timeout(GUEST_STOP_TIMEOUT_MS),
                );
              }
            }
          })();
          return stopping;
        },
      };
      const output = { stdout: "", stderr: "" };
      const decoders = {
        stdout: new TextDecoder("utf-8", { ignoreBOM: true }),
        stderr: new TextDecoder("utf-8", { ignoreBOM: true }),
      };
      const emit = (stream: "stdout" | "stderr", text: string) => {
        if (!text) return;
        output[stream] += text;
        (stream === "stdout" ? opts.onStdout : opts.onStderr)?.(text);
      };
      const body = {
        command: [
          session ? "sh" : "bash",
          session ? "-c" : "-lc",
          session
            ? wrapWithProcessGroup(
                "if [ -e " +
                  cancelledFile +
                  " ]; then exit 125; fi\nexec bash -lc " +
                  shellQuote(command),
                pgidFile,
              )
            : command,
        ],
        timeoutSeconds: opts.timeoutSeconds,
        ...(opts.cwd?.trim() ? { cwd: assertSafeSandboxPath(opts.cwd) } : {}),
      };
      const flush = () => {
        for (const stream of ["stdout", "stderr"] as const)
          emit(stream, decoders[stream].decode());
      };
      const result = (exitCode: number): ExecResult => {
        flush();
        return {
          ...output,
          exitCode,
          durationMs: Date.now() - started,
          ...(exitCode === 124 ? { timedOut: true } : {}),
        };
      };
      active.add(running);
      try {
        if (signal.aborted) throw providerError("Exec aborted", 408);
        if (session) await assertStarted(api, path, signal);
        sent = true;
        let poll;
        try {
          poll = await api.json<ExecPoll>(`${path}/execs`, {
            method: "POST",
            body: { ...body, execId },
            signal,
            idempotent: true,
          });
        } catch (error) {
          if (!isStatus(error, 501)) throw error;
          supported = false;
          sent = false;
          if (session) await assertStarted(api, path, signal);
          sent = true;
          const exitCode = await api.sse(
            `${path}/exec/stream`,
            {
              method: "POST",
              body,
              signal,
              timeoutMs: (opts.timeoutSeconds + 5) * 1000,
            },
            emit,
          );
          stopGroup = exitCode === 124;
          return result(exitCode);
        }
        while (poll) {
          for (const chunk of poll.output) {
            if (chunk.stream !== "stdout" && chunk.stream !== "stderr")
              throw providerError("Invalid exec output stream");
            let bytes: Uint8Array;
            try {
              bytes = base64ToUint8Array(chunk.data);
            } catch {
              throw providerError("Invalid exec output encoding");
            }
            emit(
              chunk.stream,
              decoders[chunk.stream].decode(bytes, { stream: true }),
            );
          }
          if (poll.lost)
            throw providerError(
              `Exec output lost at offsets ${poll.lost.from} to ${poll.lost.to}`,
            );
          if (poll.done) {
            if (!Number.isInteger(poll.exitCode)) {
              throw providerError(
                redactSensitiveText(
                  poll.error || "Exec stopped without an exit code",
                  [key],
                ),
              );
            }
            stopGroup = poll.exitCode === 124;
            return result(poll.exitCode!);
          }
          if (!Number.isSafeInteger(poll.next) || poll.next < 0)
            throw providerError("Invalid exec cursor");
          poll = await api.json<ExecPoll>(
            `${execPath}?after=${poll.next}&wait=20`,
            { signal },
          );
        }
        throw providerError("Missing exec response");
      } catch (error) {
        stopGroup = true;
        if (
          deadline.aborted &&
          !abort.signal.aborted &&
          !opts.signal?.aborted &&
          isStatus(error, 408)
        )
          return result(124);
        throw error;
      } finally {
        try {
          flush();
        } finally {
          const cleanup = running.stop();
          if (sent && stopGroup && session?.trackPendingCleanup) {
            const followUp = cleanup.then(
              () => "settled" as const,
              () => "unconfirmed" as const,
            );
            session.trackPendingCleanup(
              followUp.then((status) => ({
                status: status === "settled" ? "settled" : "incomplete",
                found: 0,
                deleted: 0,
                foreign: 0,
                lookupAttempts: 0,
                failures: [],
              })),
              { provider: ID, followUp },
            );
            void followUp.then(() => active.delete(running));
          } else {
            await cleanup.catch(() => {});
            active.delete(running);
          }
        }
      }
    },
    async kill() {
      killed = true;
      deletion ??= (async () => {
        const running = [...active];
        for (const exec of running) exec.abort.abort();
        await Promise.allSettled(running.map((exec) => exec.stop()));
        await destroy();
      })();
      try {
        await deletion;
      } catch (error) {
        deletion = undefined;
        throw error;
      }
    },
  };
}

// `PUT ports` replaces the whole list, so updates to one machine run in turn
// within this process. The API's 409 only covers writers whose PUTs overlap. A
// PUT that starts after another writer's PUT finished still replaces that
// writer's port, because the request carries no version.
const portUpdates = new Map<string, Promise<unknown>>();

async function publishPort(
  api: SmolClient,
  path: string,
  port: number,
  signal: AbortSignal,
  callerSignal?: AbortSignal,
) {
  const update = async () => {
    signal.throwIfAborted();
    for (let attempt = 1; ; attempt++) {
      const machine = await api.json<Machine>(path, { signal });
      // A stopped machine is left stopped: it could not serve the link anyway.
      if (machine?.state !== "started")
        throw providerError("Machine is not running", 409);
      const ports = (machine.ports ?? []).map((entry) => ({
        port: entry.port,
      }));
      if (ports.some((entry) => entry.port === port)) return;
      if (ports.length >= MAX_PUBLISHED_PORTS)
        throw previewUnsupportedError(
          ID,
          `Smol Machines: a machine can publish at most ${MAX_PUBLISHED_PORTS} ports`,
        );
      try {
        await api.json(path + "/ports", {
          method: "PUT",
          body: { ports: [...ports, { port }] },
          signal,
        });
        return;
      } catch (error) {
        if (!isStatus(error, 409) || attempt >= PORT_UPDATE_ATTEMPTS)
          throw error;
      }
    }
  };
  const next = (portUpdates.get(path) ?? Promise.resolve()).then(
    update,
    update,
  );
  portUpdates.set(path, next);
  // The entry leaves when the update settles, not when its caller stops waiting,
  // so a later update still queues behind one that is running.
  const release = () => {
    if (portUpdates.get(path) === next) portUpdates.delete(path);
  };
  void next.then(release, release);
  await abortable(next, callerSignal);
}

/** Stops waiting for `work` when `signal` aborts; `work` itself carries on. */
async function abortable(work: Promise<unknown>, signal?: AbortSignal) {
  if (!signal) return void (await work);
  let abort = () => {};
  const aborted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(providerError("Request aborted", 408));
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    await Promise.race([work, aborted]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

// The shared clamp goes below the API's 60 s minimum only when the Session has
// less than that left, and a link must not outlive its Session.
function portLinkTtlSeconds(opts?: AdapterPreviewUrlOptions) {
  const ttlSeconds = resolveSessionPreviewTtlSeconds(ID, opts);
  if (ttlSeconds < PREVIEW_MIN_TTL_SECONDS)
    throw new ProviderAdapterError(
      ID,
      "setup",
      "Session expires too soon to request a preview URL",
      409,
      "session_expired",
    );
  return ttlSeconds;
}

// A port link is a login-free credential: it goes to the caller and nowhere
// else, and Kubik never requests it, so the API key cannot reach the guest.
async function issuePortLink(
  api: SmolClient,
  path: string,
  port: number,
  signal: AbortSignal,
  opts?: AdapterPreviewUrlOptions,
): Promise<PreviewUrl> {
  const ttlSeconds = portLinkTtlSeconds(opts);
  const links = await api
    .json<PortLinks>(path + "/port-links", {
      method: "POST",
      body: { ttlSeconds, port },
      signal,
    })
    .catch((error: unknown) => {
      // Without an HTTP status the message may quote part of the response.
      if (error instanceof ProviderAdapterError && error.status !== undefined)
        throw error;
      throw providerError("Port link request failed");
    });
  const expiresAt = Date.parse(links?.expiresAt ?? "");
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now())
    throw providerError("Port link response has no future expiry", 502);
  return {
    url: assertHttpsPreviewUrl(ID, links?.urls?.[String(port)] ?? ""),
    expiresAt,
    access: "signed",
    port,
  };
}

function sessionHandleFor(
  run: SandboxHandle & {
    exec(command: string, opts: SessionExecOptions): Promise<ExecResult>;
  },
  api: SmolClient,
  getUsageSummary: () => Promise<ProviderUsageSummary | null>,
  hardDeadlineAt?: number,
): SessionSandboxHandle {
  const path = machinePath(run.nativeId);
  const closing = new AbortController();
  const cancellationReads = new Map<string, Promise<boolean>>();
  function detachedRef(ref: string) {
    const match = /^([a-f0-9]{32}):(.+)$/.exec(ref);
    if (!match)
      throw providerError("Invalid detached command reference", 400, "setup");
    return {
      token: match[1],
      job: `${path}/jobs/${encodeURIComponent(match[2])}`,
    };
  }
  function detachedFiles(token: string) {
    return {
      pid: `/tmp/.kubik-smol-${token}.pid`,
      cancelled: `/tmp/.kubik-smol-${token}.cancelled`,
      verifiedGroup: `/tmp/.kubik-smol-${token}.pgid`,
    };
  }
  function filePath(file: string) {
    const segments = assertSafeSandboxPath(file).slice(1).split("/");
    return `${path}/files/${segments.map(encodeURIComponent).join("/")}`;
  }
  async function exec(command: string, opts: SessionExecOptions) {
    const result = await run.exec(command, {
      ...opts,
      signal: opts.signal
        ? AbortSignal.any([opts.signal, closing.signal])
        : closing.signal,
    });
    if (result.timedOut)
      throw providerError(
        `Command timed out after ${opts.timeoutSeconds}s`,
        408,
        "command",
      );
    return result;
  }
  function wasDetachedCancelled(ref: string, token: string): Promise<boolean> {
    const cached = cancellationReads.get(ref);
    if (cached) return cached;
    const read = exec(
      `if [ -e ${shellQuote(detachedFiles(token).cancelled)} ]; then printf cancelled; fi`,
      { timeoutSeconds: PROBE_EXEC_TIMEOUT_SECONDS },
    ).then((marker) => {
      if (marker.exitCode !== 0)
        throw providerError("Detached cancellation probe failed");
      return marker.stdout === "cancelled";
    });
    cancellationReads.set(ref, read);
    void read.catch(() => {
      if (cancellationReads.get(ref) === read) cancellationReads.delete(ref);
    });
    return read;
  }
  async function upload(file: string, bytes: Uint8Array, maxBytes: number) {
    if (bytes.byteLength > maxBytes) throw tooLarge(maxBytes);
    const target = filePath(file);
    await assertStarted(api, path, closing.signal);
    await api.upload(target, bytes, closing.signal);
  }
  async function download(file: string, size: number, maxBytes: number) {
    const target = filePath(file);
    await assertStarted(api, path, closing.signal);
    return api.download(target, size, maxBytes, closing.signal);
  }

  return {
    nativeId: run.nativeId,
    ...(hardDeadlineAt !== undefined ? { hardDeadlineAt } : {}),
    exec,
    kill: () => {
      closing.abort();
      return run.kill();
    },
    getUsageSummary,
    async getPreviewUrl(port, opts) {
      const validPort = assertPreviewPort(ID, port);
      if (opts?.access === "public")
        throw previewUnsupportedError(
          ID,
          'Smol Machines does not support public preview URLs; request access "signed" or "auto"',
        );
      // Fails a Session with too little time left before any request.
      portLinkTtlSeconds(opts);
      const signal = opts?.signal
        ? AbortSignal.any([opts.signal, closing.signal])
        : closing.signal;
      try {
        throwIfPreviewAborted(signal);
        await publishPort(api, path, validPort, signal, opts?.signal);
        return await issuePortLink(api, path, validPort, signal, opts);
      } catch (error) {
        throwIfPreviewAborted(opts?.signal);
        throw error;
      }
    },
    async startDetached(command, opts) {
      await assertStarted(api, path, closing.signal);
      const token = crypto.randomUUID().replaceAll("-", "");
      const files = detachedFiles(token);
      const guarded = `if [ -e ${shellQuote(files.cancelled)} ]; then exit 143; fi\nbash -lc ${shellQuote(command)}\n__kubik_exit=$?\nexit "$__kubik_exit"`;
      const response = await api.json<{ id: string }>(`${path}/jobs`, {
        method: "POST",
        signal: closing.signal,
        body: {
          command: ["sh", "-c", wrapWithProcessGroup(guarded, files.pid)],
          ...(opts?.cwd?.trim()
            ? { cwd: assertSafeSandboxPath(opts.cwd) }
            : {}),
        },
      });
      if (!response || typeof response.id !== "string" || !response.id)
        throw providerError("Invalid detached job response");
      return { remoteCommandRef: `${token}:${response.id}` };
    },
    async pollDetached(ref, opts) {
      const { token, job } = detachedRef(ref);
      const machine = await api
        .json<Machine>(path, { signal: closing.signal })
        .catch((error: unknown) => {
          if (isStatus(error, 404)) return undefined;
          throw error;
        });
      if (machine?.state !== "started")
        return {
          status: "lost",
          stdoutChunk: "",
          stderrChunk: "",
          nextStdoutOffset: opts.stdoutOffset,
          nextStderrOffset: opts.stderrOffset,
        };
      const state = await api.json<{ state: string; exitCode?: number }>(job, {
        signal: closing.signal,
      });
      if (state?.state === "lost")
        return {
          status: "lost",
          stdoutChunk: "",
          stderrChunk: "",
          nextStdoutOffset: opts.stdoutOffset,
          nextStderrOffset: opts.stderrOffset,
        };
      if (state?.state !== "running" && state?.state !== "exited")
        throw providerError("Invalid detached job state");
      const read = async (stream: "stdout" | "stderr", offset: number) => {
        const query = new URLSearchParams({
          stream,
          offset: String(offset),
          limit: String(
            Math.max(1, Math.min(1048576, Math.floor(opts.maxBytes))),
          ),
        });
        const out = await api.json<{
          dataB64?: string;
          offset: number;
          nextOffset: number;
          eof: boolean;
        }>(`${job}/output?${query.toString()}`, { signal: closing.signal });
        if (
          !out ||
          !Number.isSafeInteger(out.offset) ||
          out.offset < offset ||
          !Number.isSafeInteger(out.nextOffset) ||
          out.nextOffset < out.offset ||
          (typeof out.dataB64 !== "string" &&
            (out.dataB64 !== undefined || out.nextOffset !== offset)) ||
          typeof out.eof !== "boolean"
        )
          throw providerError("Invalid detached job output");
        const bytes = base64ToUint8Array(out.dataB64 ?? "");
        if (bytes.length !== out.nextOffset - out.offset)
          throw providerError("Invalid detached job offset");
        const decoded = decodeUtf8BoundarySafe(bytes, out.eof);
        const next = out.nextOffset - (bytes.length - decoded.consumedBytes);
        // Detached polls deliver partial history with a visible marker. A
        // resumable exec promises complete output and fails on a lost range.
        const gap =
          out.offset > offset
            ? `[Smol Machines output gap: bytes ${offset} to ${out.offset} lost]\n`
            : "";
        return {
          text: gap + decoded.text,
          next,
          eof: out.eof && next === out.nextOffset,
        };
      };
      const [out, err] = await Promise.all([
        read("stdout", opts.stdoutOffset),
        read("stderr", opts.stderrOffset),
      ]);
      const exited = state.state === "exited" && out.eof && err.eof;
      let exitCode = state.exitCode;
      if (exited) {
        if (await wasDetachedCancelled(ref, token)) exitCode = 143;
        if (!Number.isInteger(exitCode))
          throw providerError("Invalid detached exit code");
      }
      return {
        status: exited ? "exited" : "running",
        ...(exited ? { exitCode } : {}),
        stdoutChunk: out.text,
        stderrChunk: err.text,
        nextStdoutOffset: out.next,
        nextStderrOffset: err.next,
      };
    },
    async killDetached(ref) {
      const { token, job } = detachedRef(ref);
      const state = await api.json<{ state: string }>(job, {
        signal: closing.signal,
      });
      if (state?.state === "exited" || state?.state === "lost") return;
      const script = buildDetachedProcessGroupKillCommand(detachedFiles(token));
      try {
        const result = await exec(script, {
          timeoutSeconds: PROBE_EXEC_TIMEOUT_SECONDS,
        });
        if (result.exitCode !== 0)
          throw providerError("Detached process cleanup failed");
      } finally {
        cancellationReads.delete(ref);
      }
    },
    writeFile: (file, bytes) => upload(file, bytes, MAX_SESSION_TRANSFER_BYTES),
    async readFile(file, maxBytes) {
      const limit = Math.min(maxBytes, MAX_SESSION_TRANSFER_BYTES);
      const probe = await exec(
        buildRemoteRegularFileSizeProbeCommand(
          shellQuote(assertSafeSandboxPath(file)),
        ),
        { timeoutSeconds: PROBE_EXEC_TIMEOUT_SECONDS },
      );
      assertRemoteRegularFileProbeWithinLimit(probe, limit, ID);
      // A missing file has no size; the GET then reports 404.
      return download(file, Number(probe.stdout.trim()) || 0, limit);
    },
    async uploadArchive(dir, tarGzBytes) {
      if (tarGzBytes.byteLength > MAX_ARCHIVE_TRANSFER_BYTES)
        throw tooLarge(MAX_ARCHIVE_TRANSFER_BYTES);
      await uploadGuestArchive({
        providerId: ID,
        dir,
        tarGzBytes,
        writeBytes: (file, bytes) =>
          upload(file, bytes, MAX_ARCHIVE_TRANSFER_BYTES),
        exec,
        timeoutSeconds: ARCHIVE_EXEC_TIMEOUT_SECONDS,
      });
    },
    downloadArchive: (dir, maxBytes) =>
      downloadGuestArchive({
        providerId: ID,
        dir,
        maxBytes: Math.min(maxBytes, MAX_ARCHIVE_TRANSFER_BYTES),
        exec,
        readBytes: download,
        timeoutSeconds: ARCHIVE_EXEC_TIMEOUT_SECONDS,
      }),
    async renewTtl() {
      return {
        providerRenewed: false,
        note: "Smol Machines fixes a machine's hard TTL at creation, so it was not extended. Kubik enforces the Session deadline.",
      };
    },
  };
}

export function createSmolmachinesAdapter(
  fetcher: typeof fetch = globalThis.fetch,
  env: ProviderEnv = getDefaultProcessEnv(),
  namePrefix: "kubik-" | "kubik-probe-" = "kubik-",
): SandboxProviderAdapter {
  const token = (creds?: ProviderCredentials) =>
    creds?.smolmachinesApiKey?.trim() ||
    (!creds?.byokOnly ? env.SMOL_CLOUD_TOKEN?.trim() : undefined);
  const requireToken = (creds?: ProviderCredentials) => {
    const key = token(creds);
    if (!key) throw providerError("An API key is required", 401, "setup");
    return key;
  };
  // The cache never holds a caller's plaintext key (only its SHA-256, for
  // same-caller equality) and never holds an unsettleable usage summary.
  const settled = new Map<
    string,
    { keyHash: string; usage: ProviderUsageSummary }
  >();
  async function destroy(api: SmolClient, id: string, key: string) {
    const result = await remove(api, machinePath(id) + "?includeUsage=true");
    if (!result) return;
    settled.delete(id);
    const usage = settledUsage(result);
    if (usage) settled.set(id, { keyHash: hashCallerKey(key), usage });
    const oldest = settled.keys().next();
    if (settled.size > 128 && !oldest.done) settled.delete(oldest.value);
  }
  async function getUsageByRef(id: string, creds?: ProviderCredentials) {
    const key = requireToken(creds);
    const keyHash = hashCallerKey(key);
    const cached = settled.get(id);
    if (cached?.keyHash === keyHash) {
      settled.delete(id);
      return cached.usage;
    }
    const api = client(fetcher, key);
    const path = machinePath(id);
    try {
      const machine = await api.json<Machine>(path).catch((error: unknown) => {
        if (isStatus(error, 404)) return undefined;
        throw error;
      });
      if (machine && machine.state !== "stopped") return null;
      return settledUsage(await api.json<Usage>(path + "/usage"));
    } catch (error) {
      if (isStatus(error, 404)) return null;
      throw error;
    }
  }
  interface CreateRequest {
    size?: SizeTableEntry;
    /** Public pinned OCI reference; the default image when omitted. */
    image?: string;
    ttlSeconds: number;
    timeoutMs?: number;
    signal?: AbortSignal;
    trackPendingCleanup?: TrackPendingCleanup;
    session?: boolean;
  }
  // Runs and Sessions share create, failed-create recovery and teardown.
  async function provision(spec: CreateRequest, creds?: ProviderCredentials) {
    const key = requireToken(creds);
    if (spec.signal?.aborted) throw providerError("Create aborted", 408);
    const api = client(fetcher, key);
    const name = namePrefix + crypto.randomUUID();
    const size = spec.size ?? SMOLMACHINES_DESCRIPTOR.sizeTable.default;
    // The machine's hard TTL starts when the API accepts the create, so the
    // pre-request clock bounds it from below.
    const createStartedAt = Date.now();
    try {
      const machine = await api.json<Machine>("/v1/machines", {
        method: "POST",
        signal: spec.signal,
        timeoutMs: spec.timeoutMs ?? CREATE_TIMEOUT_MS,
        body: {
          name,
          labels: { "kubik-create": name, "smol.recovery": "off" },
          source: {
            type: "image",
            reference: spec.image ?? DEFAULT_IMAGE,
            arch: "amd64",
          },
          command: ["sh", "-c", "while :; do sleep 3600; done"],
          resources: { cpus: size.vcpu, memoryMb: size.memoryGb * 1024 },
          network: { mode: "open" },
          ephemeral: true,
          start: true,
          waitReady: true,
          autoStopSeconds: 0,
          ttlSeconds: spec.ttlSeconds,
        },
      });
      if (!machine?.id || !machine.ready)
        throw providerError("Machine did not become ready");
      // The caller gave up while the create was in flight: fail into the
      // reconciliation below so the machine is deleted by its exact name.
      if (spec.signal?.aborted) throw providerError("Create aborted", 408);
      const id = machine.id;
      const getUsage = () => getUsageByRef(id, creds);
      return {
        api,
        getUsage,
        hardDeadlineAt: machineHardDeadlineAt(
          machine,
          spec.ttlSeconds,
          createStartedAt,
        ),
        handle: handleFor(
          id,
          api,
          key,
          () => destroy(api, id, key),
          getUsage,
          spec.session
            ? { trackPendingCleanup: spec.trackPendingCleanup }
            : undefined,
        ),
      };
    } catch (error) {
      if (
        error instanceof ProviderAdapterError &&
        (error.status === undefined ||
          [408, 409].includes(error.status) ||
          error.status >= 500)
      ) {
        const cleanup = reconcileFailedCreate<Machine>({
          lookup: async (signal) =>
            (await api.json<Machine[]>(
              `/v1/machines?name=${encodeURIComponent(name)}`,
              { signal },
            )) ?? [],
          owns: (resource) =>
            resource.name === name &&
            typeof resource.id === "string" &&
            resource.id !== "",
          remove: async (resource, signal) => {
            await remove(api, machinePath(resource.id), signal);
          },
          describe: (resource) => resource.id,
          retry: { attempts: 6, delaysMs: [500, 1500, 4000, 9000, 15000] },
        });
        // Create is synchronous, so there is no detached late-create follow-up.
        observeCleanupReport(cleanup, spec.trackPendingCleanup, [key], {
          provider: ID,
          target: name,
        });
        if (!spec.trackPendingCleanup) await cleanup;
      }
      throw error;
    }
  }
  return {
    descriptor: SMOLMACHINES_DESCRIPTOR,
    configured: (creds) => Boolean(token(creds)),
    async create(spec, creds) {
      const { handle } = await provision(
        {
          size: spec.size,
          ttlSeconds: spec.timeoutSeconds + RUN_TTL_GRACE_SECONDS,
          timeoutMs: spec.createTimeoutMs,
          signal: spec.signal,
          trackPendingCleanup: spec.trackPendingCleanup,
        },
        creds,
      );
      return handle;
    },
    async createSessionSandbox(spec, creds) {
      const { api, handle, getUsage, hardDeadlineAt } = await provision(
        {
          size: spec.size,
          image: spec.image,
          ttlSeconds: Math.ceil(spec.maxTtlSeconds),
          session: true,
          timeoutMs: spec.createTimeoutMs,
          signal: spec.signal,
          trackPendingCleanup: spec.trackPendingCleanup,
        },
        creds,
      );
      return sessionHandleFor(handle, api, getUsage, hardDeadlineAt);
    },
    async connectSessionSandbox(id, creds) {
      // No request here: each operation checks the machine before touching it.
      // The fixed hard TTL is learned at create and stored with the Session,
      // so a reconnect reports no `hardDeadlineAt` instead of reading the
      // machine. That read would also fail a deleted machine with a 404
      // where a detached poll reports it as lost.
      const key = requireToken(creds);
      const api = client(fetcher, key);
      const getUsage = () => getUsageByRef(id, creds);
      return sessionHandleFor(
        handleFor(id, api, key, () => destroy(api, id, key), getUsage, {}),
        api,
        getUsage,
      );
    },
    killByRef: async (id, creds) => {
      const key = requireToken(creds);
      await destroy(client(fetcher, key), id, key);
    },
    getUsageByRef,
  };
}
