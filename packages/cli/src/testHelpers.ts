import {
  createAbortError,
  KubikError,
  PROVIDER_CATALOG,
  type CloseAllResult,
  type KillRunResult,
  type KubikClient,
  type LogStream,
  type PendingCleanupInfo,
  type Plan,
  type PlanOptions,
  type PreviewAccess,
  type PreviewUrl,
  type PreviewUrlOptions,
  type ProviderId,
  type ProviderInfo,
  type RaceCreated,
  type RaceDetail,
  type RaceOptions,
  type RoutePreview,
  type RoutePreviewOptions,
  type RunDetail,
  type RunOptions,
  type RunSubmitted,
  type SandboxLeaseInfo,
  type SessionAttachOptions,
  type SessionByokCredentials,
  type SessionCloseResult,
  type SessionCommandDetail,
  type SessionCommandHandle,
  type SessionCommandInfo,
  type SessionCommandKillResult,
  type SessionCommandStarted,
  type SessionCommandStatus,
  type SessionCommandWaitOptions,
  type SessionCreateOptions,
  type SessionDetail,
  type SessionExecOptions,
  type SessionExecResult,
  type SessionFilesClient,
  type SessionHandle,
  type SessionInfo,
  type SessionLogEntry,
  type SessionRenewResult,
  type SessionStartCommandOptions,
  type SessionStatus,
  type SessionUploadResult,
  type WaitForPendingCleanupsOptions,
} from "@kubik-dev/sdk";
import type { CliEnvMap } from "./config.js";
import type { CliIo, CliSignal, CliSignalRegistrar } from "./output.js";

/** Options for `makeMockCliIo`: deterministic stdin and terminal state. */
export interface MockCliIoOptions {
  /** Bytes returned by `io.readStdin` (default: empty). */
  stdin?: Uint8Array | string;
  /** Reports stdin as an interactive terminal. */
  stdinIsTTY?: boolean;
  /** Reports stdout as an interactive terminal. */
  isTTY?: boolean;
}

/** In-memory `CliIo` that captures output and lets tests fire signals deterministically. */
export interface MockCliIo extends CliIo {
  stdoutText(): string;
  stderrText(): string;
  stdoutLines(): string[];
  stderrLines(): string[];
  /** Invokes the currently registered signal handler, if any. */
  triggerSignal(signal: CliSignal): void;
  /** Number of times `readStdin()` was called. */
  stdinReads(): number;
}

/** Build a captured `CliIo` backed by memory instead of process stdio. */
export function makeMockCliIo(
  env: CliEnvMap = {},
  options: MockCliIoOptions = {},
): MockCliIo {
  let out = "";
  let err = "";
  let stdinReads = 0;
  const stdinBytes =
    typeof options.stdin === "string"
      ? new TextEncoder().encode(options.stdin)
      : (options.stdin ?? new Uint8Array(0));
  let signalHandler: ((signal: CliSignal) => void) | null = null;
  const registrar: CliSignalRegistrar = {
    register(handler) {
      signalHandler = handler;
      return () => {
        if (signalHandler === handler) {
          signalHandler = null;
        }
      };
    },
  };
  const lines = (text: string): string[] =>
    text.length > 0 ? text.replace(/\n$/, "").split("\n") : [];
  return {
    stdout: {
      write: (chunk: string) => {
        out += chunk;
        return true;
      },
    },
    stderr: {
      write: (chunk: string) => {
        err += chunk;
        return true;
      },
    },
    stdin: process.stdin,
    isTTY: options.isTTY ?? false,
    stdinIsTTY: options.stdinIsTTY ?? false,
    env,
    signals: registrar,
    readStdin: async () => {
      stdinReads += 1;
      return stdinBytes;
    },
    stdoutText: () => out,
    stderrText: () => err,
    stdoutLines: () => lines(out),
    stderrLines: () => lines(err),
    triggerSignal: (signal) => {
      signalHandler?.(signal);
    },
    stdinReads: () => stdinReads,
  };
}

/** Build a faithful `ProviderInfo` fixture from the SDK catalog. */
export function makeProviderInfo(
  overrides: Partial<ProviderInfo> = {},
): ProviderInfo {
  const providerId = overrides.providerId ?? "daytona";
  const descriptor =
    PROVIDER_CATALOG.find((item) => item.id === providerId) ??
    PROVIDER_CATALOG[0];
  return {
    _id: `prov_${providerId}`,
    _creationTime: 1_700_000_000_000,
    providerId,
    name: descriptor.name,
    kind: descriptor.kind,
    status: "healthy",
    billingModel: descriptor.pricing.billingModel,
    hourlyUsd: descriptor.sizeTable.default.hourlyUsd,
    vcpuHourUsd: descriptor.pricing.vcpuHourUsd,
    gbHourUsd: descriptor.pricing.gbHourUsd,
    defaultVcpu: descriptor.sizeTable.default.vcpu,
    defaultMemoryGb: descriptor.sizeTable.default.memoryGb,
    medianBootMs: 420,
    medianExecMs: 85,
    activeLeases: 0,
    consecutiveInfraFailures: 0,
    inCooldown: false,
    cooldownUntil: null,
    faultMode: "none",
    capabilities: [...descriptor.capabilities],
    imageKind: descriptor.imageKind,
    sizeTable: descriptor.sizeTable,
    ...overrides,
  };
}

/** Build a successful terminal `RunDetail` fixture. */
export function makeRunDetail(overrides: Partial<RunDetail> = {}): RunDetail {
  return {
    run: {
      _id: "run_1",
      _creationTime: 1_700_000_000_000,
      source: "sdk",
      visibility: "private",
      command: "echo ok",
      runtime: "bash",
      policyUsed: "fastest",
      pinnedProvider: null,
      selectedProvider: "daytona",
      raceId: null,
      status: "succeeded",
      bootMs: 310,
      execMs: 25,
      costUsd: 0.0001,
      exitCode: 0,
      failureClass: null,
      errorMessage: null,
      cancelRequestedAt: null,
      ttlDeadlineAt: 1_700_000_060_000,
      createdAt: 1_700_000_000_000,
      completedAt: 1_700_000_000_335,
    },
    attempts: [
      {
        _id: "att_1",
        _creationTime: 1_700_000_000_000,
        runId: "run_1",
        attemptNumber: 1,
        providerId: "daytona",
        status: "succeeded",
        bootMs: 310,
        execMs: 25,
        costUsd: 0.0001,
        exitCode: 0,
        failureClass: null,
        errorMessage: null,
        sandboxRef: "dt_sb_1",
        startedAt: 1_700_000_000_000,
        completedAt: 1_700_000_000_335,
      },
    ],
    logs: [
      {
        _id: "log_1",
        _creationTime: 1_700_000_000_315,
        runId: "run_1",
        attemptId: "att_1",
        seq: 1,
        stream: "stdout",
        text: "ok\n",
        ts: 1_700_000_000_315,
      },
    ],
    leases: [],
    nextAfterSeq: 1,
    ...overrides,
  };
}

/** Build an `ok: true` Plan fixture. */
export function makePlan(overrides: Partial<Plan> = {}): Plan {
  return {
    ok: true,
    reason: "ok",
    message: "Lowest rolling latency",
    kind: "run",
    strategy: "fastest",
    placement: {
      providerId: "daytona",
      providerName: "Daytona",
      estimatedCostUsd: 0.0005,
      expectedBootMs: 420,
      expectedTotalMs: 505,
    },
    fallbacks: [],
    estimatedCostUsd: 0.0005,
    quickFallbackMs: null,
    walk: [
      {
        providerId: "daytona",
        providerName: "Daytona",
        verdict: "eligible",
      },
    ],
    ...overrides,
  };
}

/** Build a completed two-lane `RaceDetail` fixture. */
export function makeRaceDetail(
  overrides: Partial<RaceDetail> = {},
): RaceDetail {
  const laneRun = (runId: string, providerId: ProviderId) =>
    makeRunDetail({
      run: {
        ...makeRunDetail().run,
        _id: runId,
        selectedProvider: providerId,
        raceId: "race_1",
      },
    }).run;
  return {
    race: {
      _id: "race_1",
      _creationTime: 1_700_000_000_000,
      source: "sdk",
      command: "uname -a",
      runtime: "bash",
      presetId: null,
      providerIds: ["daytona", "instabox"],
      runIds: ["run_lane_1", "run_lane_2"],
      createdAt: 1_700_000_000_000,
    },
    status: "completed",
    fastestRunId: "run_lane_2",
    fastestProviderId: "instabox",
    cheapestRunId: "run_lane_2",
    cheapestProviderId: "instabox",
    completedCount: 2,
    totalCount: 2,
    lanes: [
      {
        run: laneRun("run_lane_1", "daytona"),
        attempts: [],
        logs: [],
        leases: [],
      },
      {
        run: laneRun("run_lane_2", "instabox"),
        attempts: [],
        logs: [],
        leases: [],
      },
    ],
    ...overrides,
  };
}

/** Epoch-millisecond clock used by every Session fixture. */
const SESSION_CLOCK = 1_700_000_000_000;

/** Build a ready `SessionInfo` fixture. */
export function makeSessionInfo(
  overrides: Partial<SessionInfo> = {},
): SessionInfo {
  return {
    _id: "sess_1",
    _creationTime: SESSION_CLOCK,
    source: "sdk",
    visibility: "private",
    size: "small",
    require: [],
    resources: { vcpu: 1, memoryGb: 2 },
    status: "ready",
    policyUsed: "fastest",
    pinnedProvider: null,
    selectedProvider: "daytona",
    isByok: false,
    sandboxRef: "dt_sb_sess_1",
    bootMs: 640,
    costUsd: 0.0012,
    settledCostUsd: null,
    costSettled: false,
    failureClass: null,
    errorMessage: null,
    cancelRequestedAt: null,
    ttlSeconds: 3600,
    ttlDeadlineAt: SESSION_CLOCK + 3_600_000,
    createdAt: SESSION_CLOCK,
    readyAt: SESSION_CLOCK + 640,
    closedAt: null,
    ...overrides,
  };
}

/** Build a `SessionCommandInfo` fixture for a detached Session Command. */
export function makeSessionCommandInfo(
  overrides: Partial<SessionCommandInfo> = {},
): SessionCommandInfo {
  return {
    _id: "cmd_1",
    _creationTime: SESSION_CLOCK,
    sessionId: "sess_1",
    commandNumber: 1,
    mode: "detached",
    command: "npm run e2e",
    runtime: "bash",
    cwd: "/tmp",
    status: "running",
    remoteCommandRef: "dt_cmd_1",
    stdoutOffset: 0,
    stderrOffset: 0,
    exitCode: null,
    failureClass: null,
    errorMessage: null,
    cancelRequestedAt: null,
    pollFailures: 0,
    pollIntervalMs: 200,
    startedAt: SESSION_CLOCK,
    completedAt: null,
    ...overrides,
  };
}

/** Build a `SessionLogEntry` fixture. */
export function makeSessionLogEntry(
  overrides: Partial<SessionLogEntry> = {},
): SessionLogEntry {
  return {
    _id: "slog_1",
    _creationTime: SESSION_CLOCK,
    sessionId: "sess_1",
    commandId: "cmd_1",
    seq: 1,
    stream: "stdout",
    text: "ok\n",
    ts: SESSION_CLOCK,
    ...overrides,
  };
}

/** Build a `SandboxLeaseInfo` fixture bound to a Session. */
export function makeSessionLease(
  overrides: Partial<SandboxLeaseInfo> = {},
): SandboxLeaseInfo {
  return {
    _id: "lease_sess_1",
    _creationTime: SESSION_CLOCK,
    ownerKind: "session",
    sessionId: "sess_1",
    providerId: "daytona",
    sandboxRef: "dt_sb_sess_1",
    status: "active",
    createdAt: SESSION_CLOCK,
    expiresAt: SESSION_CLOCK + 3_600_000,
    reapedAt: null,
    ...overrides,
  };
}

/** Build a `SessionDetail` fixture. */
export function makeSessionDetail(
  overrides: Partial<SessionDetail> = {},
): SessionDetail {
  return {
    session: makeSessionInfo(),
    commands: [],
    logs: [],
    leases: [makeSessionLease()],
    nextAfterSeq: 0,
    ...overrides,
  };
}

/** Signed Preview URL used by the mock, carrying both host and query tokens. */
export const MOCK_PREVIEW_URL =
  "https://8080-sandboxabcdef1234.daytonaproxy01.net/app?bl_preview_token=tok_live_abc123";

/** Build a `PreviewUrl` fixture. */
export function makePreviewUrl(
  overrides: Partial<PreviewUrl> = {},
): PreviewUrl {
  return {
    url: MOCK_PREVIEW_URL,
    expiresAt: SESSION_CLOCK + 600_000,
    access: "signed",
    port: 8080,
    ...overrides,
  };
}

/** Initial records and streaming behavior for the stateful Session mock engine. */
export interface MockSessionsOptions {
  /** Seed Sessions; defaults to one ready `sess_1`. */
  sessions?: SessionInfo[];
  /** Seed Session Commands returned by `getCommand`/`waitCommand`. */
  commands?: SessionCommandInfo[];
  /** Remote paths readable in every Session before any write. */
  files?: Record<string, Uint8Array | string>;
  /** Preview overrides returned by `getPreviewUrl`. */
  preview?: Partial<PreviewUrl>;
  /** Foreground `exec` result overrides. */
  exec?: Partial<SessionExecResult>;
  /** Chunks streamed by `waitCommand` before the command completes. */
  waitChunks?: ReadonlyArray<{ stream: LogStream; text: string }>;
  /** Exit code reported for detached commands (default 0). */
  waitExitCode?: number;
  /** Leaves `waitCommand` pending until its signal aborts (default false). */
  waitForever?: boolean;
}

/** Per-method Session overrides; every unset hook uses the stateful default engine. */
export interface MockSessionsOverrides {
  create?: (opts: SessionCreateOptions) => Promise<SessionInfo>;
  get?: (
    sessionId: string,
    opts?: {
      afterSeq?: number;
      byok?: SessionByokCredentials;
      signal?: AbortSignal;
    },
  ) => Promise<SessionDetail>;
  attach?: (
    sessionId: string,
    opts?: SessionAttachOptions,
  ) => Promise<SessionInfo>;
  list?: (opts?: {
    limit?: number;
    signal?: AbortSignal;
  }) => Promise<SessionInfo[]>;
  close?: (sessionId: string) => Promise<SessionCloseResult>;
  kill?: (sessionId: string) => Promise<SessionCloseResult>;
  refresh?: (
    sessionId: string,
    opts?: { afterSeq?: number; signal?: AbortSignal },
  ) => Promise<SessionDetail>;
  exec?: (
    sessionId: string,
    command: string,
    opts?: SessionExecOptions,
  ) => Promise<SessionExecResult>;
  startCommand?: (
    sessionId: string,
    command: string,
    opts?: SessionStartCommandOptions,
  ) => Promise<SessionCommandStarted>;
  getCommand?: (
    sessionId: string,
    commandId: string,
    opts?: { afterSeq?: number; signal?: AbortSignal },
  ) => Promise<SessionCommandDetail>;
  waitCommand?: (
    sessionId: string,
    commandId: string,
    opts?: SessionCommandWaitOptions,
  ) => Promise<SessionCommandDetail>;
  killCommand?: (
    sessionId: string,
    commandId: string,
  ) => Promise<SessionCommandKillResult>;
  getPreviewUrl?: (
    sessionId: string,
    port: number,
    opts?: PreviewUrlOptions,
  ) => Promise<PreviewUrl>;
  filesRead?: (sessionId: string, path: string) => Promise<Uint8Array>;
  filesWrite?: (
    sessionId: string,
    path: string,
    data: string | Uint8Array | ArrayBuffer | Blob,
  ) => Promise<SessionUploadResult>;
  renewTtl?: (
    sessionId: string,
    ttlSeconds: number,
  ) => Promise<SessionRenewResult>;
}

/** Override hooks for `makeMockKubikClient`; unset hooks get faithful defaults. */
export interface MockKubikClientOverrides {
  providers?: (opts?: { signal?: AbortSignal }) => Promise<ProviderInfo[]>;
  routePreview?: (opts?: RoutePreviewOptions) => Promise<RoutePreview>;
  plan?: (opts?: PlanOptions) => Promise<Plan>;
  run?: (opts: RunOptions) => Promise<RunSubmitted | RunDetail>;
  getRun?: (
    runId: string,
    opts?: { afterSeq?: number; signal?: AbortSignal },
  ) => Promise<RunDetail>;
  kill?: (
    runId: string,
    opts?: { signal?: AbortSignal },
  ) => Promise<KillRunResult>;
  race?: (opts: RaceOptions) => Promise<RaceCreated>;
  getRace?: (
    raceId: string,
    opts?: { signal?: AbortSignal },
  ) => Promise<RaceDetail>;
  closeAll?: () => Promise<CloseAllResult>;
  waitForPendingCleanups?: (
    opts?: WaitForPendingCleanupsOptions,
  ) => Promise<PendingCleanupInfo[]>;
  /** Session namespace state and per-method overrides. */
  sessions?: MockSessionsOverrides;
  /** Session engine seed records and streaming behavior. */
  sessionOptions?: MockSessionsOptions;
  /** Records every mocked SDK call name (and payload) for assertions. */
  onCall?: (call: string, payload?: unknown) => void;
}

const TERMINAL_COMMAND_STATUSES: ReadonlySet<SessionCommandStatus> =
  new Set<SessionCommandStatus>([
    "succeeded",
    "failed",
    "killed",
    "timed_out",
    "lost",
  ]);

const TERMINAL_SESSION_STATUSES: ReadonlySet<SessionStatus> =
  new Set<SessionStatus>(["closed", "failed", "killed", "timed_out"]);

function byteLengthOf(data: string | Uint8Array | ArrayBuffer | Blob): number {
  if (typeof data === "string") {
    return new TextEncoder().encode(data).byteLength;
  }
  if (data instanceof Blob) {
    return data.size;
  }
  return data.byteLength;
}

function toBytes(data: string | Uint8Array | ArrayBuffer | Blob): Uint8Array {
  if (typeof data === "string") {
    return new TextEncoder().encode(data);
  }
  if (data instanceof Uint8Array) {
    return new Uint8Array(data);
  }
  if (data instanceof ArrayBuffer) {
    return new Uint8Array(data);
  }
  throw new KubikError(
    400,
    "bad_request",
    "makeMockKubikClient: consume Blob payloads with filesWrite",
    false,
  );
}

/**
 * Build a lightweight mocked `KubikClient` for CLI command tests. Runs, Races, and
 * Sessions share sequence numbers and lifecycle state the way the real SDK does, so
 * `attach`, `refresh`, renewal, and terminal commands behave statefully.
 */
/**
 * Sorted names-only view of an `env` / `secrets` payload, matching the names the
 * real server persists and echoes back on a Session or Session Command.
 */
function sessionEnvNames(
  env?: Record<string, string>,
  secrets?: Record<string, string>,
): { envNames?: string[]; secretNames?: string[] } {
  const envNames = Object.keys(env ?? {}).sort();
  const secretNames = Object.keys(secrets ?? {}).sort();
  return {
    ...(envNames.length > 0 ? { envNames } : {}),
    ...(secretNames.length > 0 ? { secretNames } : {}),
  };
}

export function makeMockKubikClient(
  overrides: MockKubikClientOverrides = {},
): KubikClient {
  function runFn(opts: RunOptions & { wait: false }): Promise<RunSubmitted>;
  function runFn(opts: RunOptions & { wait?: true }): Promise<RunDetail>;
  function runFn(opts: RunOptions): Promise<RunSubmitted | RunDetail>;
  async function runFn(opts: RunOptions): Promise<RunSubmitted | RunDetail> {
    if (overrides.run) {
      return await overrides.run(opts);
    }
    if (opts.wait === false) {
      return { runId: "run_1", status: "queued", deduplicated: false };
    }
    return makeRunDetail();
  }

  const record = (call: string, payload?: unknown): void => {
    overrides.onCall?.(call, payload);
  };

  const sessionOptions = overrides.sessionOptions ?? {};
  const sessionOverrides = overrides.sessions ?? {};
  const sessions = new Map<string, SessionInfo>();
  for (const session of sessionOptions.sessions ?? [makeSessionInfo()]) {
    sessions.set(session._id, { ...session });
  }
  const commands = new Map<string, SessionCommandInfo>();
  for (const command of sessionOptions.commands ?? []) {
    commands.set(command._id, { ...command });
  }
  const commandLogs = new Map<string, SessionLogEntry[]>();
  const sessionFiles = new Map<string, Uint8Array>();
  const seededFiles = new Map<string, Uint8Array>();
  for (const [path, data] of Object.entries(sessionOptions.files ?? {})) {
    seededFiles.set(path, toBytes(data));
  }
  let sessionCounter = sessions.size;
  let commandCounter = commands.size;
  let logCounter = 0;

  const notFound = (kind: "Session" | "Session Command", id: string): never => {
    throw new KubikError(404, "not_found", `${kind} not found: ${id}`, false);
  };

  const requireSession = (sessionId: string): SessionInfo =>
    sessions.get(sessionId) ?? notFound("Session", sessionId);

  const requireCommand = (commandId: string): SessionCommandInfo =>
    commands.get(commandId) ?? notFound("Session Command", commandId);

  const fileKey = (sessionId: string, path: string): string =>
    `${sessionId}:${path}`;

  const leasesFor = (session: SessionInfo): SandboxLeaseInfo[] => {
    if (
      session.sandboxRef === null ||
      TERMINAL_SESSION_STATUSES.has(session.status)
    ) {
      return [];
    }
    return [
      makeSessionLease({
        _id: `lease_${session._id}`,
        sessionId: session._id,
        providerId: session.selectedProvider ?? "daytona",
        sandboxRef: session.sandboxRef,
        createdAt: session.createdAt,
        expiresAt: session.ttlDeadlineAt,
      }),
    ];
  };

  const detailFor = (session: SessionInfo): SessionDetail => ({
    session: { ...session },
    commands: [...commands.values()]
      .filter((command) => command.sessionId === session._id)
      .sort((a, b) => a.commandNumber - b.commandNumber),
    logs: [...commandLogs.values()].flat(),
    leases: leasesFor(session),
    nextAfterSeq: 0,
  });

  const commandDetailFor = (
    command: SessionCommandInfo,
  ): SessionCommandDetail => {
    const logs = commandLogs.get(command._id) ?? [];
    return {
      command: { ...command },
      logs: logs.map((entry) => ({ ...entry })),
      nextAfterSeq: logs.length,
    };
  };

  const appendCommandLog = (
    command: SessionCommandInfo,
    stream: LogStream,
    text: string,
  ): void => {
    logCounter += 1;
    const logs = commandLogs.get(command._id) ?? [];
    logs.push(
      makeSessionLogEntry({
        _id: `slog_${logCounter}`,
        commandId: command._id,
        sessionId: command.sessionId,
        seq: logCounter,
        stream,
        text,
        ts: command.startedAt + logCounter,
      }),
    );
    commandLogs.set(command._id, logs);
  };

  const terminateSession = async (
    sessionId: string,
    action: "close" | "kill",
  ): Promise<SessionCloseResult> => {
    record(`sessions.${action}`, { sessionId });
    if (action === "close" && sessionOverrides.close) {
      return await sessionOverrides.close(sessionId);
    }
    if (action === "kill" && sessionOverrides.kill) {
      return await sessionOverrides.kill(sessionId);
    }
    const session = requireSession(sessionId);
    const alreadyTerminal = TERMINAL_SESSION_STATUSES.has(session.status);
    session.status = action === "close" ? "closed" : "killed";
    session.closedAt = session.closedAt ?? SESSION_CLOCK + 90_000;
    session.settledCostUsd = session.costUsd;
    session.costSettled = true;
    return {
      sessionId,
      status: session.status,
      alreadyTerminal,
      costUsd: session.costUsd,
      settledCostUsd: session.costUsd,
      costSettled: true,
    };
  };

  const startCommand = async (
    sessionId: string,
    command: string,
    opts?: SessionStartCommandOptions,
  ): Promise<SessionCommandStarted> => {
    record("sessions.startCommand", {
      sessionId,
      command,
      cwd: opts?.cwd,
      idempotencyKey: opts?.idempotencyKey,
      env: opts?.env,
      secrets: opts?.secrets,
    });
    if (sessionOverrides.startCommand) {
      return await sessionOverrides.startCommand(sessionId, command, opts);
    }
    requireSession(sessionId);
    commandCounter += 1;
    const created = makeSessionCommandInfo({
      _id: `cmd_${commandCounter}`,
      sessionId,
      commandNumber: commandCounter,
      command,
      ...(opts?.cwd !== undefined ? { cwd: opts.cwd } : {}),
      ...sessionEnvNames(opts?.env, opts?.secrets),
      startedAt: SESSION_CLOCK + commandCounter * 1_000,
    });
    commands.set(created._id, created);
    commandLogs.set(created._id, []);
    return {
      commandId: created._id,
      commandNumber: created.commandNumber,
      status: created.status,
      deduplicated: false,
    };
  };

  const getCommand = async (
    commandId: string,
    opts?: { afterSeq?: number; signal?: AbortSignal },
  ): Promise<SessionCommandDetail> => {
    record("sessions.getCommand", { commandId, afterSeq: opts?.afterSeq });
    if (opts?.signal?.aborted) {
      throw createAbortError();
    }
    const command = requireCommand(commandId);
    if (sessionOverrides.getCommand) {
      return await sessionOverrides.getCommand(
        command.sessionId,
        commandId,
        opts,
      );
    }
    return commandDetailFor(command);
  };

  const killCommand = async (
    commandId: string,
  ): Promise<SessionCommandKillResult> => {
    record("sessions.killCommand", { commandId });
    const command = requireCommand(commandId);
    if (sessionOverrides.killCommand) {
      return await sessionOverrides.killCommand(command.sessionId, commandId);
    }
    const alreadyTerminal = TERMINAL_COMMAND_STATUSES.has(command.status);
    if (!alreadyTerminal) {
      command.status = "killed";
      command.cancelRequestedAt = command.startedAt + 5;
      command.completedAt = command.startedAt + 6;
    }
    return { commandId, status: command.status, alreadyTerminal };
  };

  const waitCommand = async (
    commandId: string,
    opts?: SessionCommandWaitOptions,
  ): Promise<SessionCommandDetail> => {
    record("sessions.waitCommand", {
      commandId,
      timeoutMs: opts?.timeoutMs,
    });
    if (opts?.signal?.aborted) {
      throw createAbortError();
    }
    const command = requireCommand(commandId);
    if (sessionOverrides.waitCommand) {
      return await sessionOverrides.waitCommand(
        command.sessionId,
        commandId,
        opts,
      );
    }
    if (sessionOptions.waitForever) {
      await new Promise<void>((_resolve, reject) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = (): void => {
          opts?.signal?.removeEventListener("abort", onAbort);
          if (timer !== undefined) {
            clearTimeout(timer);
          }
        };
        function onAbort(): void {
          cleanup();
          reject(createAbortError());
        }
        opts?.signal?.addEventListener("abort", onAbort, { once: true });
        if (opts?.timeoutMs !== undefined) {
          timer = setTimeout(() => {
            cleanup();
            reject(
              new KubikError(
                504,
                "timeout",
                "Timed out waiting for Kubik session command completion",
                true,
              ),
            );
          }, opts.timeoutMs);
        }
      });
    }
    for (const chunk of sessionOptions.waitChunks ?? []) {
      if (opts?.signal?.aborted) {
        throw createAbortError();
      }
      if (chunk.stream === "stdout") {
        opts?.onStdout?.(chunk.text);
      } else if (chunk.stream === "stderr") {
        opts?.onStderr?.(chunk.text);
      }
      appendCommandLog(command, chunk.stream, chunk.text);
    }
    const exitCode = sessionOptions.waitExitCode ?? 0;
    command.status = exitCode === 0 ? "succeeded" : "failed";
    command.exitCode = exitCode;
    command.completedAt = command.startedAt + 1_250;
    return commandDetailFor(command);
  };

  const createFilesClient = (sessionId: string): SessionFilesClient => ({
    write: async (path, data) => {
      record("sessions.files.write", {
        sessionId,
        path,
        byteLength: byteLengthOf(data),
      });
      if (sessionOverrides.filesWrite) {
        return await sessionOverrides.filesWrite(sessionId, path, data);
      }
      const bytes =
        data instanceof Blob
          ? new Uint8Array(await data.arrayBuffer())
          : toBytes(data);
      sessionFiles.set(fileKey(sessionId, path), bytes);
      return { ok: true, path, byteLength: bytes.byteLength };
    },
    read: async (path) => {
      record("sessions.files.read", { sessionId, path });
      if (sessionOverrides.filesRead) {
        return await sessionOverrides.filesRead(sessionId, path);
      }
      const stored =
        sessionFiles.get(fileKey(sessionId, path)) ?? seededFiles.get(path);
      if (stored === undefined) {
        throw new KubikError(
          404,
          "not_found",
          `File not found: ${path}`,
          false,
        );
      }
      return new Uint8Array(stored);
    },
    async readText(path) {
      const stored =
        sessionFiles.get(fileKey(sessionId, path)) ?? seededFiles.get(path);
      if (stored === undefined) {
        throw new KubikError(
          404,
          "not_found",
          `File not found: ${path}`,
          false,
        );
      }
      return new TextDecoder().decode(stored);
    },
    uploadArchive: async (dir, tarGzBytes) => {
      record("sessions.files.uploadArchive", { sessionId, dir });
      const bytes =
        tarGzBytes instanceof Blob
          ? new Uint8Array(await tarGzBytes.arrayBuffer())
          : toBytes(tarGzBytes);
      sessionFiles.set(fileKey(sessionId, dir), bytes);
      return {
        ok: true,
        path: dir,
        byteLength: bytes.byteLength,
        filesCount: 1,
      };
    },
    downloadArchive: async (dir) => {
      record("sessions.files.downloadArchive", { sessionId, dir });
      const stored = sessionFiles.get(fileKey(sessionId, dir));
      if (stored === undefined) {
        throw new KubikError(
          404,
          "not_found",
          `Archive not found: ${dir}`,
          false,
        );
      }
      return new Uint8Array(stored);
    },
  });

  const createHandle = (sessionId: string): SessionHandle => ({
    id: sessionId,
    get info() {
      return { ...requireSession(sessionId) };
    },
    async refresh(opts) {
      record("sessions.refresh", { sessionId, afterSeq: opts?.afterSeq });
      if (sessionOverrides.refresh) {
        return await sessionOverrides.refresh(sessionId, opts);
      }
      return detailFor(requireSession(sessionId));
    },
    async exec(command, opts) {
      record("sessions.exec", {
        sessionId,
        command,
        cwd: opts?.cwd,
        timeoutSeconds: opts?.timeoutSeconds,
        env: opts?.env,
        secrets: opts?.secrets,
      });
      if (sessionOverrides.exec) {
        return await sessionOverrides.exec(sessionId, command, opts);
      }
      commandCounter += 1;
      return {
        commandId: `cmd_${commandCounter}`,
        commandNumber: commandCounter,
        status: "succeeded",
        exitCode: 0,
        stdout: "",
        stderr: "",
        durationMs: 42,
        failureClass: null,
        errorMessage: null,
        ...sessionOptions.exec,
      };
    },
    startCommand: async (command, opts) =>
      handleStarted(sessionId, await startCommand(sessionId, command, opts)),
    getCommand: async (commandId, opts) => await getCommand(commandId, opts),
    waitCommand: async (commandId, opts) => await waitCommand(commandId, opts),
    killCommand: async (commandId) => await killCommand(commandId),
    files: createFilesClient(sessionId),
    async getPreviewUrl(port, opts) {
      record("sessions.getPreviewUrl", {
        sessionId,
        port,
        access: opts?.access,
        ttlSeconds: opts?.ttlSeconds,
      });
      if (sessionOverrides.getPreviewUrl) {
        return await sessionOverrides.getPreviewUrl(sessionId, port, opts);
      }
      const access: PreviewAccess =
        opts?.access === "public" ? "public" : "signed";
      return makePreviewUrl({
        ...sessionOptions.preview,
        port,
        access,
      });
    },
    async renewTtl(ttlSeconds) {
      record("sessions.renewTtl", { sessionId, ttlSeconds });
      if (sessionOverrides.renewTtl) {
        return await sessionOverrides.renewTtl(sessionId, ttlSeconds);
      }
      const session = requireSession(sessionId);
      session.ttlSeconds = ttlSeconds;
      session.ttlDeadlineAt = SESSION_CLOCK + ttlSeconds * 1_000;
      return {
        sessionId,
        ttlSeconds,
        ttlDeadlineAt: session.ttlDeadlineAt,
        providerRenewed: true,
      };
    },
    close: async () => await terminateSession(sessionId, "close"),
    kill: async () => await terminateSession(sessionId, "kill"),
    async [Symbol.asyncDispose]() {
      await terminateSession(sessionId, "close").catch(() => {});
    },
  });

  const handleStarted = (
    sessionId: string,
    started: SessionCommandStarted,
  ): SessionCommandHandle => {
    let currentStatus = started.status;
    return {
      id: started.commandId,
      sessionId,
      commandNumber: started.commandNumber,
      get status() {
        return currentStatus;
      },
      deduplicated: started.deduplicated,
      get: async (opts) => {
        const detail = await getCommand(started.commandId, opts);
        currentStatus = detail.command.status;
        return detail;
      },
      kill: async () => {
        const result = await killCommand(started.commandId);
        currentStatus = result.status;
        return result;
      },
      wait: async (opts) => {
        const detail = await waitCommand(started.commandId, opts);
        currentStatus = detail.command.status;
        return detail;
      },
    };
  };

  return {
    providers: async (opts) =>
      overrides.providers
        ? await overrides.providers(opts)
        : [makeProviderInfo()],
    routePreview: async (opts) =>
      overrides.routePreview
        ? await overrides.routePreview(opts)
        : {
            providerId: "daytona",
            providerName: "Daytona",
            strategy: opts?.policy ?? "fastest",
            estimatedCostUsd: 0.0005,
            expectedBootMs: 420,
            expectedTotalMs: 505,
            quickFallbackMs: null,
            candidates: [],
            reason: "Lowest rolling median boot + exec",
          },
    plan: async (opts) =>
      overrides.plan ? await overrides.plan(opts) : makePlan(),
    run: runFn,
    getRun: async (runId, opts) =>
      overrides.getRun ? await overrides.getRun(runId, opts) : makeRunDetail(),
    kill: async (runId, opts) =>
      overrides.kill
        ? await overrides.kill(runId, opts)
        : { runId, status: "killed", alreadyTerminal: false },
    race: async (opts) =>
      overrides.race
        ? await overrides.race(opts)
        : {
            raceId: "race_1",
            runIds: opts.providers.map((_, i) => `run_lane_${i + 1}`),
            deduplicated: false,
          },
    getRace: async (raceId, opts) =>
      overrides.getRace
        ? await overrides.getRace(raceId, opts)
        : makeRaceDetail({ race: { ...makeRaceDetail().race, _id: raceId } }),
    sessions: {
      async create(opts: SessionCreateOptions = {}) {
        record("sessions.create", opts);
        if (sessionOverrides.create) {
          const created = await sessionOverrides.create(opts);
          sessions.set(created._id, { ...created });
          return createHandle(created._id);
        }
        sessionCounter += 1;
        const ttlSeconds = opts.ttlSeconds ?? 3600;
        const created = makeSessionInfo({
          _id: `sess_${sessionCounter}`,
          _creationTime: SESSION_CLOCK + sessionCounter * 1_000,
          createdAt: SESSION_CLOCK + sessionCounter * 1_000,
          readyAt: SESSION_CLOCK + sessionCounter * 1_000 + 640,
          ttlSeconds,
          ttlDeadlineAt:
            SESSION_CLOCK + sessionCounter * 1_000 + ttlSeconds * 1_000,
          selectedProvider: opts.provider ?? "daytona",
          pinnedProvider: opts.provider ?? null,
          policyUsed: opts.policy ?? "fastest",
          isByok: opts.byok !== undefined,
          sandboxRef: `dt_sb_sess_${sessionCounter}`,
          ...(opts.size !== undefined ? { size: opts.size } : {}),
          ...(opts.image !== undefined ? { image: opts.image } : {}),
          ...(opts.require !== undefined ? { require: opts.require } : {}),
          ...(opts.visibility !== undefined
            ? { visibility: opts.visibility }
            : {}),
          ...sessionEnvNames(opts.env, opts.secrets),
        });
        sessions.set(created._id, created);
        return createHandle(created._id);
      },
      async get(sessionId, opts) {
        record("sessions.get", {
          sessionId,
          afterSeq: opts?.afterSeq,
          byok: opts?.byok,
        });
        if (sessionOverrides.get) {
          return await sessionOverrides.get(sessionId, opts);
        }
        return detailFor(requireSession(sessionId));
      },
      async attach(sessionId, opts) {
        record("sessions.attach", { sessionId, byok: opts?.byok });
        if (sessionOverrides.attach) {
          const attached = await sessionOverrides.attach(sessionId, opts);
          sessions.set(attached._id, { ...attached });
          return createHandle(attached._id);
        }
        const session = requireSession(sessionId);
        return createHandle(session._id);
      },
      async list(opts) {
        record("sessions.list", opts);
        if (sessionOverrides.list) {
          return await sessionOverrides.list(opts);
        }
        const all = [...sessions.values()].sort(
          (a, b) => a._creationTime - b._creationTime,
        );
        return opts?.limit !== undefined
          ? all.slice(0, Math.floor(opts.limit))
          : all;
      },
      close: async (sessionId) => await terminateSession(sessionId, "close"),
      kill: async (sessionId) => await terminateSession(sessionId, "kill"),
    },
    closeAll: async () =>
      overrides.closeAll
        ? await overrides.closeAll()
        : {
            closedSessions: 0,
            killedRuns: 0,
            errors: [],
            unconfirmedCleanups: 0,
            pendingCleanups: [],
          },
    waitForPendingCleanups: async (opts) =>
      overrides.waitForPendingCleanups
        ? await overrides.waitForPendingCleanups(opts)
        : [],
    [Symbol.asyncDispose]: async () => {},
  };
}
