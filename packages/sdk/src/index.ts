/** Supported cloud sandbox provider identifiers. */
export type ProviderId = "daytona" | "blaxel" | "instabox" | "boxd";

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
  | "booting"
  | "running"
  | "succeeded"
  | "failed"
  | "killed"
  | "timed_out";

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

/** Provider classification (`real` cloud sandbox). */
export type ProviderKind = "real";

/** Operational health status of a provider. */
export type ProviderStatus = "healthy" | "degraded" | "cooldown" | "unconfigured";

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
  capabilities: string[];
}

/** Candidate provider entry in a route preview response. */
export interface RouteCandidate {
  providerId: ProviderId;
  providerName: string;
  estimatedCostUsd: number;
  expectedBootMs: number;
  expectedTotalMs: number;
}

/** Response payload from `POST /v1/route-preview`. */
export interface RoutePreview {
  providerId: ProviderId | null;
  providerName: string | null;
  strategy: RoutingStrategy | "pinned";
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

/** Granted API key scopes. */
export type ApiKeyScope = "runs" | "sessions:demo" | "sessions";

/** Lifecycle states for a Kubik stateful session. */
export type SessionStatus =
  | "queued"
  | "booting"
  | "ready"
  | "closing"
  | "closed"
  | "failed"
  | "killed"
  | "timed_out";

/** Execution mode of a session command. */
export type SessionCommandMode = "foreground" | "detached";

/** Lifecycle states for a command executed inside a session. */
export type SessionCommandStatus =
  | "queued"
  | "running"
  | "succeeded"
  | "failed"
  | "killed"
  | "timed_out"
  | "lost";

/** Stateless per-request BYOK headers for real-provider sessions. */
export interface SessionByokCredentials {
  daytonaApiKey?: string;
  blaxelApiKey?: string;
  blaxelWorkspace?: string;
  instaboxApiKey?: string;
  boxdApiKey?: string;
  boxdRegion?: string;
}

/** Persistent session record returned by `/v1/sessions` endpoints. */
export interface SessionInfo {
  _id: string;
  _creationTime: number;
  source: RunSource;
  visibility?: ResourceVisibility;
  status: SessionStatus;
  policyUsed: string;
  pinnedProvider: ProviderId | null;
  selectedProvider: ProviderId | null;
  isByok: boolean;
  sandboxRef: string | null;
  bootMs: number;
  costUsd: number;
  settledCostUsd: number | null;
  costSettled: boolean;
  failureClass: FailureClass | null;
  errorMessage: string | null;
  cancelRequestedAt: number | null;
  ttlSeconds: number;
  ttlDeadlineAt: number;
  createdAt: number;
  readyAt: number | null;
  closedAt: number | null;
}

/** Command executed inside a stateful session. */
export interface SessionCommandInfo {
  _id: string;
  _creationTime: number;
  sessionId: string;
  commandNumber: number;
  mode: SessionCommandMode;
  command: string;
  runtime: Runtime;
  cwd?: string;
  status: SessionCommandStatus;
  remoteCommandRef: string | null;
  stdoutOffset: number;
  stderrOffset: number;
  exitCode: number | null;
  failureClass: FailureClass | null;
  errorMessage: string | null;
  cancelRequestedAt: number | null;
  pollFailures: number;
  pollIntervalMs: number;
  startedAt: number;
  completedAt: number | null;
}

/** Ordered log entry for a session or command. */
export interface SessionLogEntry {
  _id: string;
  _creationTime: number;
  sessionId: string;
  commandId: string | null;
  seq: number;
  stream: LogStream;
  text: string;
  ts: number;
}

/** Detailed session state returned by `POST /v1/sessions` and `GET /v1/sessions/:id`. */
export interface SessionDetail {
  session: SessionInfo;
  commands: SessionCommandInfo[];
  logs: SessionLogEntry[];
  leases: SandboxLeaseInfo[];
  nextAfterSeq: number;
  deduplicated?: boolean;
}

/** Command detail + incremental log cursor returned by `GET /v1/sessions/:id/commands/:cmdId`. */
export interface SessionCommandDetail {
  command: SessionCommandInfo;
  logs: SessionLogEntry[];
  nextAfterSeq: number;
}

/** Foreground command result returned by `POST /v1/sessions/:id/exec`. */
export interface SessionExecResult {
  commandId: string;
  commandNumber: number;
  status: SessionCommandStatus;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  durationMs: number;
  failureClass: FailureClass | null;
  errorMessage: string | null;
}

/** Initial response from starting a detached command (`POST /v1/sessions/:id/commands`). */
export interface SessionCommandStarted {
  commandId: string;
  commandNumber: number;
  status: SessionCommandStatus;
  deduplicated: boolean;
}

/** Result returned by `POST /v1/sessions/:id/renew`. */
export interface SessionRenewResult {
  sessionId: string;
  ttlSeconds: number;
  ttlDeadlineAt: number;
  providerRenewed: boolean;
  note?: string;
}

/** Result returned by `POST /v1/sessions/:id/close` or `kill`. */
export interface SessionCloseResult {
  sessionId: string;
  status: SessionStatus;
  alreadyTerminal: boolean;
  costUsd: number;
  settledCostUsd: number | null;
  costSettled: boolean;
}

/** Result returned by `POST /v1/sessions/:id/commands/:cmdId/kill`. */
export interface SessionCommandKillResult {
  commandId: string;
  status: SessionCommandStatus;
  alreadyTerminal: boolean;
}

/** Result returned by `PUT /v1/sessions/:id/files` or `/archive`. */
export interface SessionUploadResult {
  ok: boolean;
  path: string;
  byteLength: number;
  filesCount?: number;
}

/** Options for creating a stateful session. */
export interface SessionCreateOptions {
  provider?: ProviderId;
  policy?: RoutingStrategy;
  ttlSeconds?: number;
  visibility?: ResourceVisibility;
  idempotencyKey?: string;
  byok?: SessionByokCredentials;
}

/** Options for attaching to an existing session. */
export interface SessionAttachOptions {
  byok?: SessionByokCredentials;
}

/** Options for executing a bounded foreground command (`<= 300s`). */
export interface SessionExecOptions {
  runtime?: Runtime;
  cwd?: string;
  timeoutSeconds?: number;
}

/** Options for launching a 1h+ detached background command. */
export interface SessionStartCommandOptions {
  runtime?: Runtime;
  cwd?: string;
  idempotencyKey?: string;
}

/** Options for awaiting a detached command with incremental output streaming. */
export interface SessionCommandWaitOptions {
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
  timeoutMs?: number;
  pollIntervalMs?: number;
}

/** File and archive transfer helpers bound to a session. */
export interface SessionFilesClient {
  write(
    path: string,
    data: string | Uint8Array | ArrayBuffer | Blob,
  ): Promise<SessionUploadResult>;
  read(path: string): Promise<Uint8Array>;
  readText(path: string): Promise<string>;
  uploadArchive(
    dir: string,
    tarGzBytes: Uint8Array | ArrayBuffer | Blob,
  ): Promise<SessionUploadResult>;
  downloadArchive(dir: string): Promise<Uint8Array>;
}

/** Bound handle to a detached background command inside a session. */
export interface SessionCommandHandle {
  readonly id: string;
  readonly sessionId: string;
  readonly commandNumber: number;
  get(opts?: { afterSeq?: number }): Promise<SessionCommandDetail>;
  kill(): Promise<SessionCommandKillResult>;
  wait(opts?: SessionCommandWaitOptions): Promise<SessionCommandDetail>;
}

/** Bound stateful session handle supporting `await using` (`[Symbol.asyncDispose]()`). */
export interface SessionHandle {
  readonly id: string;
  info: SessionInfo;
  refresh(opts?: { afterSeq?: number }): Promise<SessionDetail>;
  exec(command: string, opts?: SessionExecOptions): Promise<SessionExecResult>;
  startCommand(
    command: string,
    opts?: SessionStartCommandOptions,
  ): Promise<SessionCommandHandle>;
  readonly files: SessionFilesClient;
  renewTtl(ttlSeconds: number): Promise<SessionRenewResult>;
  close(): Promise<SessionCloseResult>;
  kill(): Promise<SessionCloseResult>;
  [Symbol.asyncDispose](): Promise<void>;
}

/** Namespace for managing persistent 1h+ stateful sessions. */
export interface SessionsNamespace {
  create(opts?: SessionCreateOptions): Promise<SessionHandle>;
  get(
    sessionId: string,
    opts?: { afterSeq?: number; byok?: SessionByokCredentials },
  ): Promise<SessionDetail>;
  attach(sessionId: string, opts?: SessionAttachOptions): Promise<SessionHandle>;
  list(opts?: { limit?: number }): Promise<SessionInfo[]>;
  close(
    sessionId: string,
    opts?: { byok?: SessionByokCredentials },
  ): Promise<SessionCloseResult>;
  kill(
    sessionId: string,
    opts?: { byok?: SessionByokCredentials },
  ): Promise<SessionCloseResult>;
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

/** Configuration options for `createKubikClient`. */
export interface KubikClientOptions {
  baseUrl: string;
  apiKey: string;
  fetch?: typeof globalThis.fetch;
  defaultTimeoutMs?: number;
  pollIntervalMs?: number;
  requestTimeoutMs?: number;
}

/** Options for submitting or awaiting a sandbox run. */
export interface RunOptions {
  command: string;
  runtime?: Runtime;
  provider?: ProviderId;
  policy?: RoutingStrategy;
  timeoutSeconds?: number;
  visibility?: ResourceVisibility;
  wait?: boolean;
  waitTimeoutMs?: number;
  idempotencyKey?: string;
  onStdout?: (chunk: string) => void;
  onStderr?: (chunk: string) => void;
}

/** Options for launching a side-by-side provider race. */
export interface RaceOptions {
  command: string;
  runtime?: Runtime;
  providers: ProviderId[];
  presetId?: string;
  timeoutSeconds?: number;
  visibility?: ResourceVisibility;
  idempotencyKey?: string;
}

/** Options for previewing routing selection without executing a sandbox. */
export interface RoutePreviewOptions {
  provider?: ProviderId | null;
  policy?: RoutingStrategy;
  expectedSeconds?: number;
}

/** Uniform JSON error envelope returned by Kubik HTTP endpoints. */
export interface KubikErrorEnvelope {
  error: {
    code: string;
    message: string;
    retryable: boolean;
    details?: {
      retryAfterMs?: number;
      [key: string]: unknown;
    };
  };
}

/** Client interface returned by `createKubikClient`. */
export interface KubikClient {
  providers(): Promise<ProviderInfo[]>;
  routePreview(opts?: RoutePreviewOptions): Promise<RoutePreview>;
  run(opts: RunOptions & { wait: false }): Promise<RunSubmitted>;
  run(opts: RunOptions & { wait?: true }): Promise<RunDetail>;
  run(opts: RunOptions): Promise<RunSubmitted | RunDetail>;
  getRun(runId: string, opts?: { afterSeq?: number }): Promise<RunDetail>;
  kill(runId: string): Promise<KillRunResult>;
  race(opts: RaceOptions): Promise<RaceCreated>;
  getRace(raceId: string): Promise<RaceDetail>;
  readonly sessions: SessionsNamespace;
}

/** Structured error thrown for Kubik API failures and client wait timeouts. */
export class KubikError extends Error {
  readonly status: number;
  readonly code: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    retryable = false,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "KubikError";
    this.status = status;
    this.code = code;
    this.retryable = retryable;
    this.details = details;
    this.retryAfterMs =
      typeof details?.retryAfterMs === "number"
        ? details.retryAfterMs
        : undefined;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export const DEFAULT_WAIT_TIMEOUT_MS = 90_000;
export const DEFAULT_SESSION_WAIT_TIMEOUT_MS = 4 * 60 * 60 * 1000;
export const DEFAULT_POLL_INTERVAL_MS = 200;
export const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

const ASYNC_DISPOSE: typeof Symbol.asyncDispose =
  (Symbol as { asyncDispose?: symbol }).asyncDispose !== undefined
    ? Symbol.asyncDispose
    : (Symbol.for("Symbol.asyncDispose") as unknown as typeof Symbol.asyncDispose);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTerminalStatus(status: RunStatus): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "killed" ||
    status === "timed_out"
  );
}

function isTerminalCommandStatus(status: SessionCommandStatus): boolean {
  return (
    status === "succeeded" ||
    status === "failed" ||
    status === "killed" ||
    status === "timed_out" ||
    status === "lost"
  );
}

function buildByokHeaders(byok?: SessionByokCredentials): Record<string, string> {
  if (!byok) return {};
  const headers: Record<string, string> = {};
  if (byok.daytonaApiKey?.trim()) {
    headers["X-Kubik-Daytona-Key"] = byok.daytonaApiKey.trim();
  }
  if (byok.blaxelApiKey?.trim()) {
    headers["X-Kubik-Blaxel-Key"] = byok.blaxelApiKey.trim();
  }
  if (byok.blaxelWorkspace?.trim()) {
    headers["X-Kubik-Blaxel-Workspace"] = byok.blaxelWorkspace.trim();
  }
  if (byok.instaboxApiKey?.trim()) {
    headers["X-Kubik-Instabox-Key"] = byok.instaboxApiKey.trim();
  }
  if (byok.boxdApiKey?.trim()) {
    headers["X-Kubik-Boxd-Key"] = byok.boxdApiKey.trim();
  }
  if (byok.boxdRegion?.trim()) {
    headers["X-Kubik-Boxd-Region"] = byok.boxdRegion.trim();
  }
  return headers;
}

function toBinaryBody(
  data: string | Uint8Array | ArrayBuffer | Blob,
): NonNullable<RequestInit["body"]> {
  if (typeof data === "string") {
    return data;
  }
  if (data instanceof ArrayBuffer) {
    const copy = new Uint8Array(data);
    return new Blob([copy]);
  }
  if (ArrayBuffer.isView(data)) {
    const copy = new Uint8Array(data.byteLength);
    copy.set(new Uint8Array(data.buffer, data.byteOffset, data.byteLength));
    return new Blob([copy]);
  }
  return data;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

async function readResponseBody(response: Response): Promise<unknown> {
  if (typeof response.text === "function") {
    const raw = await response.text();
    if (!raw) {
      return null;
    }
    try {
      return JSON.parse(raw) as unknown;
    } catch {
      return raw;
    }
  }
  return await response.json();
}

async function parseErrorResponse(response: Response): Promise<KubikError> {
  let parsed: unknown = null;
  try {
    parsed = await readResponseBody(response);
  } catch {
    parsed = null;
  }

  if (isRecord(parsed) && isRecord(parsed.error)) {
    const err = parsed.error;
    const code = typeof err.code === "string" ? err.code : "http_error";
    const message =
      typeof err.message === "string"
        ? err.message
        : response.statusText || `HTTP ${response.status}`;
    const retryable =
      typeof err.retryable === "boolean"
        ? err.retryable
        : response.status >= 500 || response.status === 429;
    const details = isRecord(err.details) ? err.details : undefined;
    return new KubikError(response.status, code, message, retryable, details);
  }

  const fallbackMessage =
    typeof parsed === "string" && parsed.trim()
      ? parsed.trim()
      : response.statusText || `HTTP ${response.status}`;
  const retryable = response.status >= 500 || response.status === 429;
  return new KubikError(response.status, "http_error", fallbackMessage, retryable);
}

function normalizeKubikBaseUrl(rawBaseUrl: string): string {
  const trimmed = rawBaseUrl.trim();
  if (!trimmed) {
    throw new Error("KubikClientOptions.baseUrl must be a non-empty string");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("KubikClientOptions.baseUrl must be a valid URL");
  }
  if (parsed.username || parsed.password) {
    throw new Error("KubikClientOptions.baseUrl must not include credentials");
  }
  if (parsed.search || parsed.hash) {
    throw new Error(
      "KubikClientOptions.baseUrl must not contain a query string or fragment",
    );
  }
  const hostname = parsed.hostname.toLowerCase();
  const isLoopback =
    hostname === "localhost" ||
    hostname === "127.0.0.1" ||
    hostname === "::1" ||
    hostname === "[::1]";
  if (
    parsed.protocol !== "https:" &&
    !(parsed.protocol === "http:" && isLoopback)
  ) {
    throw new Error(
      "KubikClientOptions.baseUrl must use https:// (http:// is allowed only for loopback addresses)",
    );
  }
  const pathname = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${pathname === "/" ? "" : pathname}`;
}

/** Creates a zero-dependency Kubik HTTP API client. */
export function createKubikClient(options: KubikClientOptions): KubikClient {
  if (typeof options.baseUrl !== "string") {
    throw new Error("KubikClientOptions.baseUrl must be a non-empty string");
  }
  const baseUrl = normalizeKubikBaseUrl(options.baseUrl);

  if (typeof options.apiKey !== "string" || !options.apiKey.trim()) {
    throw new Error("KubikClientOptions.apiKey must be a non-empty string");
  }
  const apiKey = options.apiKey.trim();

  const customFetch = options.fetch;
  if (customFetch === undefined && typeof globalThis.fetch !== "function") {
    throw new Error(
      "No fetch implementation available. Provide options.fetch in environments without global fetch.",
    );
  }
  const fetchFn: typeof globalThis.fetch = customFetch
    ? customFetch
    : (input, init) => globalThis.fetch(input, init);

  const defaultTimeoutMs =
    options.defaultTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const pollIntervalMs = Math.max(
    0,
    options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
  );
  const defaultRequestTimeoutMs =
    options.requestTimeoutMs !== undefined &&
    Number.isFinite(options.requestTimeoutMs) &&
    options.requestTimeoutMs > 0
      ? options.requestTimeoutMs
      : DEFAULT_REQUEST_TIMEOUT_MS;

  async function requestJson<T>(
    method: "GET" | "POST",
    path: string,
    opts?: {
      body?: unknown;
      idempotencyKey?: string;
      timeoutMs?: number;
      headers?: Record<string, string>;
    },
  ): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      ...(opts?.headers ?? {}),
    };

    let serializedBody: string | undefined;
    if (opts?.body !== undefined) {
      headers["Content-Type"] = "application/json";
      serializedBody = JSON.stringify(opts.body);
    }

    const idempotencyKey = opts?.idempotencyKey?.trim();
    if (idempotencyKey) {
      headers["Idempotency-Key"] = idempotencyKey;
    }

    const timeoutMs =
      opts?.timeoutMs !== undefined &&
      Number.isFinite(opts.timeoutMs) &&
      opts.timeoutMs > 0
        ? opts.timeoutMs
        : defaultRequestTimeoutMs;
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, timeoutMs);

    let response: Response;
    try {
      response = await fetchFn(`${baseUrl}${path}`, {
        method,
        headers,
        redirect: "error",
        signal: controller.signal,
        ...(serializedBody !== undefined ? { body: serializedBody } : {}),
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new KubikError(
          504,
          "timeout",
          "Kubik HTTP request timed out",
          true,
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    return (await readResponseBody(response)) as T;
  }

  async function requestBinaryUpload<T>(
    path: string,
    data: string | Uint8Array | ArrayBuffer | Blob,
    extraHeaders?: Record<string, string>,
  ): Promise<T> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      ...(extraHeaders ?? {}),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, Math.max(defaultRequestTimeoutMs, 120_000));

    let response: Response;
    try {
      response = await fetchFn(`${baseUrl}${path}`, {
        method: "PUT",
        headers,
        body: toBinaryBody(data),
        redirect: "error",
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new KubikError(
          504,
          "timeout",
          "Kubik file upload timed out",
          true,
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    return (await readResponseBody(response)) as T;
  }

  async function requestBinaryDownload(
    path: string,
    extraHeaders?: Record<string, string>,
  ): Promise<Uint8Array> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      ...(extraHeaders ?? {}),
    };

    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, Math.max(defaultRequestTimeoutMs, 120_000));

    let response: Response;
    try {
      response = await fetchFn(`${baseUrl}${path}`, {
        method: "GET",
        headers,
        redirect: "error",
        signal: controller.signal,
      });
    } catch (error) {
      if (controller.signal.aborted) {
        throw new KubikError(
          504,
          "timeout",
          "Kubik file download timed out",
          true,
        );
      }
      throw error;
    } finally {
      clearTimeout(timer);
    }

    if (!response.ok) {
      throw await parseErrorResponse(response);
    }

    const buf = await response.arrayBuffer();
    return new Uint8Array(buf);
  }

  async function providers(): Promise<ProviderInfo[]> {
    const res = await requestJson<{ providers: ProviderInfo[] }>(
      "GET",
      "/v1/providers",
    );
    return res.providers;
  }

  async function routePreview(
    opts: RoutePreviewOptions = {},
  ): Promise<RoutePreview> {
    return await requestJson<RoutePreview>("POST", "/v1/route-preview", {
      body: opts,
    });
  }

  async function getRunWithTimeout(
    runId: string,
    opts?: { afterSeq?: number; timeoutMs?: number },
  ): Promise<RunDetail> {
    const query =
      opts?.afterSeq !== undefined ? `?afterSeq=${opts.afterSeq}` : "";
    return await requestJson<RunDetail>(
      "GET",
      `/v1/runs/${encodeURIComponent(runId)}${query}`,
      { timeoutMs: opts?.timeoutMs },
    );
  }

  async function getRun(
    runId: string,
    opts?: { afterSeq?: number },
  ): Promise<RunDetail> {
    return await getRunWithTimeout(runId, opts);
  }

  function run(opts: RunOptions & { wait: false }): Promise<RunSubmitted>;
  function run(opts: RunOptions & { wait?: true }): Promise<RunDetail>;
  function run(opts: RunOptions): Promise<RunSubmitted | RunDetail>;
  async function run(opts: RunOptions): Promise<RunSubmitted | RunDetail> {
    const submitted = await requestJson<RunSubmitted>("POST", "/v1/runs", {
      body: {
        command: opts.command,
        runtime: opts.runtime,
        provider: opts.provider,
        policy: opts.policy,
        timeoutSeconds: opts.timeoutSeconds,
        visibility: opts.visibility,
        wait: false,
      },
      idempotencyKey: opts.idempotencyKey,
    });

    if (opts.wait === false) {
      return submitted;
    }

    const timeoutMs = Math.max(0, opts.waitTimeoutMs ?? defaultTimeoutMs);
    const deadline = Date.now() + timeoutMs;
    let cursor = 0;
    const seenSeqs = new Set<number>();
    const accumulatedLogs: RunLogEntry[] = [];
    let finalDeadlineCheckDone = false;

    for (;;) {
      const requestBudgetMs = finalDeadlineCheckDone
        ? Math.min(defaultRequestTimeoutMs, 5_000)
        : Math.max(1, Math.min(defaultRequestTimeoutMs, deadline - Date.now()));
      let prevCursor = cursor;
      let detail = await getRunWithTimeout(submitted.runId, {
        afterSeq: cursor,
        timeoutMs: requestBudgetMs,
      });
      const orderedLogs = [...detail.logs].sort((a, b) => a.seq - b.seq);

      for (const entry of orderedLogs) {
        if (seenSeqs.has(entry.seq)) {
          continue;
        }
        seenSeqs.add(entry.seq);
        accumulatedLogs.push(entry);

        if (entry.stream === "stdout") {
          opts.onStdout?.(entry.text);
        } else if (entry.stream === "stderr") {
          opts.onStderr?.(entry.text);
        }
      }

      if (typeof detail.nextAfterSeq === "number") {
        cursor = detail.nextAfterSeq;
      }

      if (isTerminalStatus(detail.run.status)) {
        while (detail.logs.length >= 500 && cursor > prevCursor) {
          prevCursor = cursor;
          const nextPage = await getRunWithTimeout(submitted.runId, {
            afterSeq: prevCursor,
            timeoutMs: Math.min(defaultRequestTimeoutMs, 5_000),
          });
          const moreLogs = [...nextPage.logs].sort((a, b) => a.seq - b.seq);
          for (const entry of moreLogs) {
            if (seenSeqs.has(entry.seq)) continue;
            seenSeqs.add(entry.seq);
            accumulatedLogs.push(entry);
            if (entry.stream === "stdout") {
              opts.onStdout?.(entry.text);
            } else if (entry.stream === "stderr") {
              opts.onStderr?.(entry.text);
            }
          }
          detail = nextPage;
          if (typeof nextPage.nextAfterSeq === "number") {
            cursor = nextPage.nextAfterSeq;
          }
        }
        return {
          ...detail,
          logs: accumulatedLogs,
        };
      }

      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0 || finalDeadlineCheckDone) {
        throw new KubikError(
          504,
          "timeout",
          "Timed out waiting for Kubik run completion",
          true,
        );
      }

      await sleep(Math.min(pollIntervalMs, remainingMs));
      if (Date.now() >= deadline) {
        finalDeadlineCheckDone = true;
      }
    }
  }

  async function kill(runId: string): Promise<KillRunResult> {
    return await requestJson<KillRunResult>(
      "POST",
      `/v1/runs/${encodeURIComponent(runId)}/kill`,
    );
  }

  async function race(opts: RaceOptions): Promise<RaceCreated> {
    return await requestJson<RaceCreated>("POST", "/v1/races", {
      body: {
        command: opts.command,
        runtime: opts.runtime,
        providers: opts.providers,
        presetId: opts.presetId,
        timeoutSeconds: opts.timeoutSeconds,
        visibility: opts.visibility,
      },
      idempotencyKey: opts.idempotencyKey,
    });
  }

  async function getRace(raceId: string): Promise<RaceDetail> {
    return await requestJson<RaceDetail>(
      "GET",
      `/v1/races/${encodeURIComponent(raceId)}`,
    );
  }

  function createCommandHandle(
    sessionId: string,
    started: SessionCommandStarted,
    byokHeaders: Record<string, string>,
  ): SessionCommandHandle {
    const commandId = started.commandId;
    const encodedSess = encodeURIComponent(sessionId);
    const encodedCmd = encodeURIComponent(commandId);

    async function get(opts?: {
      afterSeq?: number;
      timeoutMs?: number;
    }): Promise<SessionCommandDetail> {
      const query =
        opts?.afterSeq !== undefined ? `?afterSeq=${opts.afterSeq}` : "";
      return await requestJson<SessionCommandDetail>(
        "GET",
        `/v1/sessions/${encodedSess}/commands/${encodedCmd}${query}`,
        {
          headers: byokHeaders,
          timeoutMs: opts?.timeoutMs,
        },
      );
    }

    async function killCommand(): Promise<SessionCommandKillResult> {
      return await requestJson<SessionCommandKillResult>(
        "POST",
        `/v1/sessions/${encodedSess}/commands/${encodedCmd}/kill`,
        { headers: byokHeaders },
      );
    }

    async function wait(
      opts: SessionCommandWaitOptions = {},
    ): Promise<SessionCommandDetail> {
      const timeoutMs = Math.max(
        0,
        opts.timeoutMs ?? DEFAULT_SESSION_WAIT_TIMEOUT_MS,
      );
      const waitPollMs = Math.max(0, opts.pollIntervalMs ?? pollIntervalMs);
      const deadline = Date.now() + timeoutMs;
      let cursor = 0;
      const seenSeqs = new Set<number>();
      const accumulatedLogs: SessionLogEntry[] = [];
      let finalDeadlineCheckDone = false;

      for (;;) {
        const requestBudgetMs = finalDeadlineCheckDone
          ? Math.min(defaultRequestTimeoutMs, 5_000)
          : Math.max(1, Math.min(defaultRequestTimeoutMs, deadline - Date.now()));
        let prevCursor = cursor;
        let detail = await get({
          afterSeq: cursor,
          timeoutMs: requestBudgetMs,
        });
        const orderedLogs = [...detail.logs].sort((a, b) => a.seq - b.seq);

        for (const entry of orderedLogs) {
          if (seenSeqs.has(entry.seq)) continue;
          seenSeqs.add(entry.seq);
          accumulatedLogs.push(entry);

          if (entry.stream === "stdout") {
            opts.onStdout?.(entry.text);
          } else if (entry.stream === "stderr") {
            opts.onStderr?.(entry.text);
          }
        }

        if (typeof detail.nextAfterSeq === "number") {
          cursor = detail.nextAfterSeq;
        }

        if (isTerminalCommandStatus(detail.command.status)) {
          while (detail.logs.length >= 500 && cursor > prevCursor) {
            prevCursor = cursor;
            const nextPage = await get({
              afterSeq: prevCursor,
              timeoutMs: Math.min(defaultRequestTimeoutMs, 5_000),
            });
            const moreLogs = [...nextPage.logs].sort((a, b) => a.seq - b.seq);
            for (const entry of moreLogs) {
              if (seenSeqs.has(entry.seq)) continue;
              seenSeqs.add(entry.seq);
              accumulatedLogs.push(entry);
              if (entry.stream === "stdout") {
                opts.onStdout?.(entry.text);
              } else if (entry.stream === "stderr") {
                opts.onStderr?.(entry.text);
              }
            }
            detail = nextPage;
            if (typeof nextPage.nextAfterSeq === "number") {
              cursor = nextPage.nextAfterSeq;
            }
          }
          return {
            ...detail,
            logs: accumulatedLogs,
          };
        }

        const remainingMs = deadline - Date.now();
        if (remainingMs <= 0 || finalDeadlineCheckDone) {
          throw new KubikError(
            504,
            "timeout",
            "Timed out waiting for Kubik session command completion",
            true,
          );
        }

        await sleep(Math.min(waitPollMs, remainingMs));
        if (Date.now() >= deadline) {
          finalDeadlineCheckDone = true;
        }
      }
    }

    return {
      id: commandId,
      sessionId,
      commandNumber: started.commandNumber,
      get,
      kill: killCommand,
      wait,
    };
  }

  function createSessionHandle(
    initialInfo: SessionInfo,
    byok?: SessionByokCredentials,
  ): SessionHandle {
    const byokHeaders = buildByokHeaders(byok);
    const encodedId = encodeURIComponent(initialInfo._id);
    let currentInfo: SessionInfo = { ...initialInfo };

    async function refresh(opts?: {
      afterSeq?: number;
    }): Promise<SessionDetail> {
      const query =
        opts?.afterSeq !== undefined ? `?afterSeq=${opts.afterSeq}` : "";
      const detail = await requestJson<SessionDetail>(
        "GET",
        `/v1/sessions/${encodedId}${query}`,
        { headers: byokHeaders },
      );
      currentInfo = { ...detail.session };
      return detail;
    }

    async function exec(
      command: string,
      opts: SessionExecOptions = {},
    ): Promise<SessionExecResult> {
      const timeoutMs =
        opts.timeoutSeconds !== undefined &&
        Number.isFinite(opts.timeoutSeconds)
          ? Math.max(defaultRequestTimeoutMs, (opts.timeoutSeconds + 15) * 1000)
          : Math.max(defaultRequestTimeoutMs, 315_000);

      return await requestJson<SessionExecResult>(
        "POST",
        `/v1/sessions/${encodedId}/exec`,
        {
          headers: byokHeaders,
          timeoutMs,
          body: {
            command,
            runtime: opts.runtime,
            cwd: opts.cwd,
            timeoutSeconds: opts.timeoutSeconds,
          },
        },
      );
    }

    async function startCommand(
      command: string,
      opts: SessionStartCommandOptions = {},
    ): Promise<SessionCommandHandle> {
      const started = await requestJson<SessionCommandStarted>(
        "POST",
        `/v1/sessions/${encodedId}/commands`,
        {
          headers: byokHeaders,
          idempotencyKey: opts.idempotencyKey,
          body: {
            command,
            runtime: opts.runtime,
            cwd: opts.cwd,
          },
        },
      );
      return createCommandHandle(currentInfo._id, started, byokHeaders);
    }

    const files: SessionFilesClient = {
      async write(path, data): Promise<SessionUploadResult> {
        return await requestBinaryUpload<SessionUploadResult>(
          `/v1/sessions/${encodedId}/files?path=${encodeURIComponent(path)}`,
          data,
          byokHeaders,
        );
      },
      async read(path): Promise<Uint8Array> {
        return await requestBinaryDownload(
          `/v1/sessions/${encodedId}/files?path=${encodeURIComponent(path)}`,
          byokHeaders,
        );
      },
      async readText(path): Promise<string> {
        const bytes = await requestBinaryDownload(
          `/v1/sessions/${encodedId}/files?path=${encodeURIComponent(path)}`,
          byokHeaders,
        );
        return new TextDecoder().decode(bytes);
      },
      async uploadArchive(dir, tarGzBytes): Promise<SessionUploadResult> {
        return await requestBinaryUpload<SessionUploadResult>(
          `/v1/sessions/${encodedId}/archive?dir=${encodeURIComponent(dir)}`,
          tarGzBytes,
          byokHeaders,
        );
      },
      async downloadArchive(dir): Promise<Uint8Array> {
        return await requestBinaryDownload(
          `/v1/sessions/${encodedId}/archive?dir=${encodeURIComponent(dir)}`,
          byokHeaders,
        );
      },
    };

    async function renewTtl(ttlSeconds: number): Promise<SessionRenewResult> {
      const renewed = await requestJson<SessionRenewResult>(
        "POST",
        `/v1/sessions/${encodedId}/renew`,
        {
          headers: byokHeaders,
          body: { ttlSeconds },
        },
      );
      currentInfo = {
        ...currentInfo,
        ttlSeconds: renewed.ttlSeconds,
        ttlDeadlineAt: renewed.ttlDeadlineAt,
      };
      return renewed;
    }

    async function close(): Promise<SessionCloseResult> {
      const res = await requestJson<SessionCloseResult>(
        "POST",
        `/v1/sessions/${encodedId}/close`,
        { headers: byokHeaders },
      );
      currentInfo = {
        ...currentInfo,
        status: res.status,
        costUsd: res.costUsd,
        settledCostUsd: res.settledCostUsd,
        costSettled: res.costSettled,
      };
      return res;
    }

    async function killSession(): Promise<SessionCloseResult> {
      const res = await requestJson<SessionCloseResult>(
        "POST",
        `/v1/sessions/${encodedId}/kill`,
        { headers: byokHeaders },
      );
      currentInfo = {
        ...currentInfo,
        status: res.status,
        costUsd: res.costUsd,
        settledCostUsd: res.settledCostUsd,
        costSettled: res.costSettled,
      };
      return res;
    }

    const handle: SessionHandle = {
      id: initialInfo._id,
      get info() {
        return currentInfo;
      },
      set info(next: SessionInfo) {
        currentInfo = next;
      },
      refresh,
      exec,
      startCommand,
      files,
      renewTtl,
      close,
      kill: killSession,
      async [ASYNC_DISPOSE](): Promise<void> {
        try {
          await close();
        } catch (error) {
          if (
            error instanceof KubikError &&
            (error.status === 404 || error.status === 409)
          ) {
            return;
          }
          throw error;
        }
      },
    };

    return handle;
  }

  const sessions: SessionsNamespace = {
    async create(opts: SessionCreateOptions = {}): Promise<SessionHandle> {
      const byokHeaders = buildByokHeaders(opts.byok);
      const detail = await requestJson<SessionDetail>("POST", "/v1/sessions", {
        headers: byokHeaders,
        idempotencyKey: opts.idempotencyKey,
        timeoutMs: Math.max(defaultRequestTimeoutMs, 90_000),
        body: {
          provider: opts.provider,
          policy: opts.policy,
          ttlSeconds: opts.ttlSeconds,
          visibility: opts.visibility,
        },
      });
      return createSessionHandle(detail.session, opts.byok);
    },

    async get(
      sessionId: string,
      opts?: { afterSeq?: number; byok?: SessionByokCredentials },
    ): Promise<SessionDetail> {
      const query =
        opts?.afterSeq !== undefined ? `?afterSeq=${opts.afterSeq}` : "";
      return await requestJson<SessionDetail>(
        "GET",
        `/v1/sessions/${encodeURIComponent(sessionId)}${query}`,
        { headers: buildByokHeaders(opts?.byok) },
      );
    },

    async attach(
      sessionId: string,
      opts?: SessionAttachOptions,
    ): Promise<SessionHandle> {
      const detail = await sessions.get(sessionId, { byok: opts?.byok });
      return createSessionHandle(detail.session, opts?.byok);
    },

    async list(opts?: { limit?: number }): Promise<SessionInfo[]> {
      const query =
        opts?.limit !== undefined ? `?limit=${Math.floor(opts.limit)}` : "";
      const res = await requestJson<{ sessions: SessionInfo[] }>(
        "GET",
        `/v1/sessions${query}`,
      );
      return res.sessions;
    },

    async close(
      sessionId: string,
      opts?: { byok?: SessionByokCredentials },
    ): Promise<SessionCloseResult> {
      return await requestJson<SessionCloseResult>(
        "POST",
        `/v1/sessions/${encodeURIComponent(sessionId)}/close`,
        { headers: buildByokHeaders(opts?.byok) },
      );
    },

    async kill(
      sessionId: string,
      opts?: { byok?: SessionByokCredentials },
    ): Promise<SessionCloseResult> {
      return await requestJson<SessionCloseResult>(
        "POST",
        `/v1/sessions/${encodeURIComponent(sessionId)}/kill`,
        { headers: buildByokHeaders(opts?.byok) },
      );
    },
  };

  return {
    providers,
    routePreview,
    run,
    getRun,
    kill,
    race,
    getRace,
    sessions,
  };
}
