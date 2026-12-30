import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import {
  clampPreviewTtlSeconds,
  KubikError,
  parsePreviewPort,
  PROVIDER_CATALOG,
  type CloseAllResult,
  type KillRunResult,
  type KubikClient,
  type Plan,
  type PlanOptions,
  type PreviewUrl,
  type PreviewUrlOptions,
  type ProviderInfo,
  type RaceCreated,
  type RaceDetail,
  type RaceOptions,
  type RoutePreview,
  type RoutePreviewOptions,
  type RunDetail,
  type RunOptions,
  type RunSubmitted,
  type SessionAttachOptions,
  type SessionCloseResult,
  type SessionCommandDetail,
  type SessionCommandHandle,
  type SessionCommandInfo,
  type SessionCommandKillResult,
  type SessionCommandWaitOptions,
  type SessionCreateOptions,
  type SessionDetail,
  type SessionExecOptions,
  type SessionExecResult,
  type SessionHandle,
  type SessionInfo,
  type SessionRenewResult,
  type SessionStartCommandOptions,
} from "@kubik-dev/sdk";
import { createKubikMcpServer, type KubikMcpServerDeps } from "./server.js";

/** Connect an in-memory MCP `Client` pair to a fresh `kubik-mcp-server` instance for tests. */
export async function connectTestClient(
  deps: KubikMcpServerDeps,
): Promise<{ client: Client; close: () => Promise<void> }> {
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const server = createKubikMcpServer(deps);
  const client = new Client({ name: "mcp-unit-test", version: "1.0.0" });
  await Promise.all([
    server.connect(serverTransport),
    client.connect(clientTransport),
  ]);
  return {
    client,
    close: async () => {
      await client.close();
      await server.close();
    },
  };
}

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
    leases: [
      {
        _id: "lease_1",
        _creationTime: 1_700_000_000_000,
        ownerKind: "attempt",
        runId: "run_1",
        attemptId: "att_1",
        providerId: "daytona",
        sandboxRef: "dt_sb_1",
        status: "released",
        createdAt: 1_700_000_000_000,
        expiresAt: 1_700_000_060_000,
        reapedAt: null,
      },
    ],
    nextAfterSeq: 1,
    ...overrides,
  };
}

export function makeSessionInfo(
  overrides: Partial<SessionInfo> = {},
): SessionInfo {
  return {
    _id: "sess_1",
    _creationTime: 1_700_000_000_000,
    source: "sdk",
    visibility: "private",
    status: "ready",
    policyUsed: "fastest",
    pinnedProvider: null,
    selectedProvider: "instabox",
    isByok: false,
    sandboxRef: "ib_sess_1",
    bootMs: 280,
    costUsd: 0.0004,
    settledCostUsd: null,
    costSettled: false,
    failureClass: null,
    errorMessage: null,
    cancelRequestedAt: null,
    ttlSeconds: 3600,
    ttlDeadlineAt: 1_700_003_600_000,
    createdAt: 1_700_000_000_000,
    readyAt: 1_700_000_000_280,
    closedAt: null,
    ...overrides,
  };
}

export function makeSessionDetail(
  overrides: Partial<SessionDetail> = {},
): SessionDetail {
  return {
    session: makeSessionInfo(overrides.session),
    commands: overrides.commands ?? [],
    logs: overrides.logs ?? [],
    leases: overrides.leases ?? [],
    nextAfterSeq: overrides.nextAfterSeq ?? 0,
    ...(overrides.deduplicated !== undefined
      ? { deduplicated: overrides.deduplicated }
      : {}),
  };
}

export interface MockKubikOverrides {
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
  sessionCreate?: (opts?: SessionCreateOptions) => Promise<SessionDetail>;
  sessionGet?: (
    sessionId: string,
    opts?: { afterSeq?: number; byok?: unknown; signal?: AbortSignal },
  ) => Promise<SessionDetail>;
  sessionList?: (opts?: {
    limit?: number;
    signal?: AbortSignal;
  }) => Promise<SessionInfo[]>;
  sessionClose?: (
    sessionId: string,
    opts?: { byok?: unknown; signal?: AbortSignal },
  ) => Promise<SessionCloseResult>;
  sessionKill?: (
    sessionId: string,
    opts?: { byok?: unknown; signal?: AbortSignal },
  ) => Promise<SessionCloseResult>;
  sessionRenew?: (
    sessionId: string,
    ttlSeconds: number,
    opts?: { signal?: AbortSignal },
  ) => Promise<SessionRenewResult>;
  sessionPreview?: (
    sessionId: string,
    port: number,
    opts?: PreviewUrlOptions,
  ) => Promise<PreviewUrl>;
  sessionExec?: (
    sessionId: string,
    command: string,
    opts?: SessionExecOptions,
  ) => Promise<SessionExecResult>;
  sessionStartCommand?: (
    sessionId: string,
    command: string,
    opts?: SessionStartCommandOptions,
  ) => Promise<SessionCommandHandle>;
  sessionGetCommand?: (
    sessionId: string,
    commandId: string,
    opts?: { afterSeq?: number; signal?: AbortSignal },
  ) => Promise<SessionCommandDetail>;
  sessionWaitCommand?: (
    sessionId: string,
    commandId: string,
    opts?: SessionCommandWaitOptions,
  ) => Promise<SessionCommandDetail>;
  sessionKillCommand?: (
    sessionId: string,
    commandId: string,
    opts?: { signal?: AbortSignal },
  ) => Promise<SessionCommandKillResult>;
  sessionWriteFile?: (
    sessionId: string,
    path: string,
    data: string | Uint8Array | ArrayBuffer | Blob,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ) => Promise<{ ok: boolean; path: string; byteLength: number }>;
  sessionReadFile?: (
    sessionId: string,
    path: string,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ) => Promise<Uint8Array>;
  closeAll?: () => Promise<CloseAllResult>;
}

/** Build a lightweight mocked `KubikClient` for deterministic unit and MCP integration tests. */
function mockProviderName(providerId: string): string {
  return PROVIDER_CATALOG.find((d) => d.id === providerId)?.name ?? providerId;
}

/**
 * Sorted names-only view of an `env` / `secrets` payload, matching what the real
 * server persists and echoes back on a Session or Session Command.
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

/** Canonical `env` + `secrets` signature used to detect idempotency conflicts. */
function sessionEnvSignature(opts?: {
  env?: Record<string, string>;
  secrets?: Record<string, string>;
}): string {
  const sorted = (
    record: Record<string, string> | undefined,
  ): Array<[string, string]> =>
    Object.entries(record ?? {}).sort(([a], [b]) =>
      a < b ? -1 : a > b ? 1 : 0,
    );
  return JSON.stringify([sorted(opts?.env), sorted(opts?.secrets)]);
}

export function makeMockKubikClient(
  overrides: MockKubikOverrides = {},
): KubikClient {
  // Mirrors server replay semantics: the same idempotency key with a different
  // env or secrets payload is a 409 instead of silently reusing the Session.
  const createReplays = new Map<string, string>();
  const commandReplays = new Map<string, string>();

  const assertReplayMatches = (
    replays: Map<string, string>,
    idempotencyKey: string | undefined,
    signature: string,
    scope: string,
  ): void => {
    if (idempotencyKey === undefined) {
      return;
    }
    const seen = replays.get(idempotencyKey);
    if (seen === undefined) {
      replays.set(idempotencyKey, signature);
      return;
    }
    if (seen !== signature) {
      throw new KubikError(
        409,
        "idempotency_conflict",
        `Idempotency key "${idempotencyKey}" was already used with different ${scope}`,
        false,
      );
    }
  };

  const buildSessionHandle = (detail: SessionDetail): SessionHandle => {
    const id = detail.session._id;
    let currentInfo: SessionInfo = { ...detail.session };
    const defaultCommands = new Map<string, SessionCommandInfo>(
      detail.commands.map((cmd) => [cmd._id, { ...cmd }]),
    );
    let cmdSeq = detail.commands.reduce(
      (max, cmd) => Math.max(max, cmd.commandNumber),
      0,
    );

    const handle: SessionHandle = {
      id,
      get info() {
        return currentInfo;
      },
      refresh: async (opts) => {
        const refreshed = overrides.sessionGet
          ? await overrides.sessionGet(id, opts)
          : {
              ...detail,
              session: currentInfo,
              commands: [...defaultCommands.values()].map((cmd) => ({
                ...cmd,
              })),
            };
        currentInfo = { ...refreshed.session };
        return refreshed;
      },
      exec: async (command, opts) => {
        if (overrides.sessionExec) {
          return await overrides.sessionExec(id, command, opts);
        }
        cmdSeq += 1;
        return {
          commandId: `cmd_fg_${cmdSeq}`,
          commandNumber: cmdSeq,
          status: "succeeded",
          exitCode: 0,
          stdout: "exec-ok\n",
          stderr: "",
          durationMs: 12,
          failureClass: null,
          errorMessage: null,
        };
      },
      startCommand: async (command, opts) => {
        assertReplayMatches(
          commandReplays,
          opts?.idempotencyKey,
          sessionEnvSignature(opts),
          "env or secrets",
        );
        if (overrides.sessionStartCommand) {
          return await overrides.sessionStartCommand(id, command, opts);
        }
        cmdSeq += 1;
        const commandId = `cmd_bg_${cmdSeq}`;
        const cmdInfo: SessionCommandInfo = {
          _id: commandId,
          _creationTime: 1_700_000_000_000,
          sessionId: id,
          commandNumber: cmdSeq,
          mode: "detached",
          command,
          runtime: opts?.runtime ?? "bash",
          ...(opts?.cwd ? { cwd: opts.cwd } : {}),
          ...sessionEnvNames(opts?.env, opts?.secrets),
          status: "running",
          remoteCommandRef: `remote_${commandId}`,
          stdoutOffset: 0,
          stderrOffset: 0,
          exitCode: null,
          failureClass: null,
          errorMessage: null,
          cancelRequestedAt: null,
          pollFailures: 0,
          pollIntervalMs: 200,
          startedAt: 1_700_000_000_000,
          completedAt: null,
        };
        defaultCommands.set(commandId, cmdInfo);
        return {
          id: commandId,
          sessionId: id,
          commandNumber: cmdSeq,
          get status() {
            return cmdInfo.status;
          },
          deduplicated: false,
          get: async (getOpts) => await handle.getCommand(commandId, getOpts),
          wait: async (waitOpts) =>
            await handle.waitCommand(commandId, waitOpts),
          kill: async (killOpts) =>
            await handle.killCommand(commandId, killOpts),
        };
      },
      getCommand: async (commandId, opts) => {
        if (overrides.sessionGetCommand) {
          return await overrides.sessionGetCommand(id, commandId, opts);
        }
        const stored = defaultCommands.get(commandId);
        if (stored) {
          return {
            command: { ...stored },
            logs: [],
            nextAfterSeq: 0,
          };
        }
        throw new KubikError(
          404,
          "not_found",
          "Session command not found",
          false,
        );
      },
      waitCommand: async (commandId, opts) => {
        if (overrides.sessionWaitCommand) {
          return await overrides.sessionWaitCommand(id, commandId, opts);
        }
        const stored = defaultCommands.get(commandId);
        if (stored) {
          const isTerminal =
            stored.status === "succeeded" ||
            stored.status === "failed" ||
            stored.status === "killed" ||
            stored.status === "lost";
          if (!isTerminal) {
            stored.status = "succeeded";
            stored.exitCode = 0;
            stored.completedAt = 1_700_000_001_000;
          }
          return {
            command: { ...stored },
            logs: [],
            nextAfterSeq: 0,
          };
        }
        throw new KubikError(
          404,
          "not_found",
          "Session command not found",
          false,
        );
      },
      killCommand: async (commandId, opts) => {
        if (overrides.sessionKillCommand) {
          return await overrides.sessionKillCommand(id, commandId, opts);
        }
        const stored = defaultCommands.get(commandId);
        if (stored) {
          const alreadyTerminal =
            stored.status === "succeeded" ||
            stored.status === "failed" ||
            stored.status === "killed" ||
            stored.status === "lost";
          if (!alreadyTerminal) {
            const now = Date.now();
            stored.cancelRequestedAt = now;
            stored.status = "killed";
            stored.completedAt = now;
          }
          return {
            commandId,
            status: stored.status,
            alreadyTerminal,
          };
        }
        return { commandId, status: "killed", alreadyTerminal: false };
      },
      files: {
        write: async (path, data, opts) => {
          if (overrides.sessionWriteFile) {
            return await overrides.sessionWriteFile(id, path, data, opts);
          }
          const byteLength =
            typeof data === "string"
              ? new TextEncoder().encode(data).byteLength
              : data instanceof ArrayBuffer
                ? data.byteLength
                : data instanceof Uint8Array
                  ? data.byteLength
                  : data.size;
          return { ok: true, path, byteLength };
        },
        read: async (path, opts) => {
          if (overrides.sessionReadFile) {
            return await overrides.sessionReadFile(id, path, opts);
          }
          return new TextEncoder().encode("file-content");
        },
        readText: async (path, opts) => {
          const bytes = await handle.files.read(path, opts);
          return new TextDecoder().decode(bytes);
        },
        uploadArchive: async (dir) => ({
          ok: true,
          path: dir,
          byteLength: 0,
        }),
        downloadArchive: async () => new Uint8Array(0),
      },
      getPreviewUrl: async (port, opts) => {
        const now = Date.now();
        const remainingSeconds = Math.floor(
          (currentInfo.ttlDeadlineAt - now) / 1000,
        );
        if (currentInfo.status !== "ready" || remainingSeconds < 1) {
          throw new KubikError(
            409,
            "conflict",
            "Session must be ready with time remaining",
            false,
          );
        }
        if (parsePreviewPort(port) === null) {
          throw new KubikError(
            400,
            "bad_request",
            "port must be an integer from 1 to 65535",
            false,
          );
        }
        if (overrides.sessionPreview) {
          return await overrides.sessionPreview(id, port, opts);
        }
        const provider = currentInfo.selectedProvider;
        const publicOnly = provider === "boxd" || provider === "luxor";
        if (opts?.access === "signed" && publicOnly) {
          throw new KubikError(
            422,
            "preview_unsupported",
            `Provider "${provider}" supports public previews only`,
            false,
          );
        }
        const access =
          opts?.access === "public" || publicOnly ? "public" : "signed";
        return {
          access,
          port,
          url: `https://${id}.preview.example/${port}${access === "signed" ? "?_token=preview-fixture" : ""}`,
          expiresAt:
            provider === "instabox" || provider === "boxd"
              ? null
              : now +
                clampPreviewTtlSeconds(opts?.ttlSeconds, remainingSeconds) *
                  1000,
        };
      },
      renewTtl: async (ttlSeconds, opts) => {
        const res = overrides.sessionRenew
          ? await overrides.sessionRenew(id, ttlSeconds, opts)
          : {
              sessionId: id,
              ttlSeconds,
              ttlDeadlineAt: 1_700_000_000_000 + ttlSeconds * 1000,
              providerRenewed: true,
            };
        currentInfo = {
          ...currentInfo,
          ttlSeconds: res.ttlSeconds,
          ttlDeadlineAt: res.ttlDeadlineAt,
        };
        return res;
      },
      close: async (opts) => {
        const res = overrides.sessionClose
          ? await overrides.sessionClose(id, opts)
          : {
              sessionId: id,
              status: "closed" as const,
              alreadyTerminal: false,
              costUsd: 0.002,
              settledCostUsd: 0.002,
              costSettled: true,
            };
        currentInfo = {
          ...currentInfo,
          status: res.status,
          costUsd: res.costUsd,
          settledCostUsd: res.settledCostUsd,
          costSettled: res.costSettled,
        };
        return res;
      },
      kill: async (opts) => {
        const res = overrides.sessionKill
          ? await overrides.sessionKill(id, opts)
          : {
              sessionId: id,
              status: "killed" as const,
              alreadyTerminal: false,
              costUsd: 0.002,
              settledCostUsd: null,
              costSettled: false,
            };
        currentInfo = {
          ...currentInfo,
          status: res.status,
          costUsd: res.costUsd,
          settledCostUsd: res.settledCostUsd,
          costSettled: res.costSettled,
        };
        return res;
      },
      [Symbol.asyncDispose]: async () => {},
    };
    return handle;
  };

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
            candidates: [
              {
                providerId: "daytona",
                providerName: "Daytona",
                estimatedCostUsd: 0.0005,
                expectedBootMs: 420,
                expectedTotalMs: 505,
              },
            ],
            reason: "Lowest rolling median boot + exec",
          },
    plan: async (opts) =>
      overrides.plan
        ? await overrides.plan(opts)
        : {
            ok: true,
            reason: "ok",
            message: "Lowest rolling latency",
            kind: opts?.kind ?? "run",
            strategy:
              opts?.kind === "race"
                ? "race"
                : opts?.provider
                  ? "pinned"
                  : (opts?.policy ?? "fastest"),
            placement: {
              providerId: opts?.provider ?? "daytona",
              providerName: opts?.provider
                ? mockProviderName(opts.provider)
                : "Daytona",
              estimatedCostUsd: 0.0005,
              expectedBootMs: 420,
              expectedTotalMs: 505,
              resources: { vcpu: 1, memoryGb: 1 },
            },
            fallbacks: [],
            estimatedCostUsd: 0.0005,
            quickFallbackMs: null,
            walk: [
              {
                providerId: opts?.provider ?? "daytona",
                providerName: opts?.provider
                  ? mockProviderName(opts.provider)
                  : "Daytona",
                verdict: "eligible",
              },
            ],
          },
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
        : {
            race: {
              _id: raceId,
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
            lanes: [],
          },
    sessions: {
      create: async (opts) => {
        assertReplayMatches(
          createReplays,
          opts?.idempotencyKey,
          sessionEnvSignature(opts),
          "env or secrets",
        );
        const detail = overrides.sessionCreate
          ? await overrides.sessionCreate(opts)
          : makeSessionDetail({
              session: makeSessionInfo(
                sessionEnvNames(opts?.env, opts?.secrets),
              ),
            });
        return buildSessionHandle(detail);
      },
      get: async (sessionId, opts) =>
        overrides.sessionGet
          ? await overrides.sessionGet(sessionId, opts)
          : makeSessionDetail({ session: makeSessionInfo({ _id: sessionId }) }),
      attach: async (sessionId, opts?: SessionAttachOptions) => {
        const detail = overrides.sessionGet
          ? await overrides.sessionGet(sessionId, opts)
          : makeSessionDetail({ session: makeSessionInfo({ _id: sessionId }) });
        return buildSessionHandle(detail);
      },
      list: async (opts) =>
        overrides.sessionList
          ? await overrides.sessionList(opts)
          : [makeSessionInfo()],
      close: async (sessionId, opts) =>
        overrides.sessionClose
          ? await overrides.sessionClose(sessionId, opts)
          : {
              sessionId,
              status: "closed",
              alreadyTerminal: false,
              costUsd: 0.002,
              settledCostUsd: 0.002,
              costSettled: true,
            },
      kill: async (sessionId, opts) =>
        overrides.sessionKill
          ? await overrides.sessionKill(sessionId, opts)
          : {
              sessionId,
              status: "killed",
              alreadyTerminal: false,
              costUsd: 0.002,
              settledCostUsd: null,
              costSettled: false,
            },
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
    waitForPendingCleanups: async () => [],
    [Symbol.asyncDispose]: async () => {},
  };
}
