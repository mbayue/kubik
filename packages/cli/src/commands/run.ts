import {
  createAbortError,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  isAbortError,
  type KubikClient,
  type RunDetail,
  type RunInfo,
  type RunLogEntry,
  type RunOptions,
  type RunStatus,
} from "@kubik-dev/sdk";
import { CliError } from "../errors.js";
import {
  formatDurationMs,
  formatKeyValue,
  formatTable,
  formatUsd,
  writeJson,
  writeJsonl,
} from "../output.js";
import { redactSensitiveText } from "../redact.js";
import type { CliCommandContext } from "./context.js";
import {
  createInterruptState,
  exitCodeForSignal,
  requireRemoteMode,
  sleepWithSignal,
  writeInterruptedError,
} from "./shared.js";

const TERMINAL_RUN_STATUSES: ReadonlySet<RunStatus> = new Set<RunStatus>([
  "succeeded",
  "failed",
  "killed",
  "timed_out",
]);

function isTerminalRunStatus(status: RunStatus): boolean {
  return TERMINAL_RUN_STATUSES.has(status);
}

interface WaitForRunOptions {
  signal?: AbortSignal;
  waitTimeoutMs: number;
  pollIntervalMs: number;
  onLog?: (entry: RunLogEntry) => void;
  onFirstDetail?: (detail: RunDetail) => void;
}

/**
 * Polls `client.getRun` with incremental `afterSeq` cursors until the Run reaches a
 * terminal status, streaming each new log entry exactly once. Mirrors the SDK
 * `pollUntilTerminal` cursor semantics without submitting a second Run.
 */
async function waitForRunDetail(
  client: KubikClient,
  runId: string,
  opts: WaitForRunOptions,
): Promise<RunDetail> {
  const deadline = Date.now() + opts.waitTimeoutMs;
  const seenSeqs = new Set<number>();
  const accumulatedLogs: RunLogEntry[] = [];
  let cursor = 0;
  let firstDetail = true;

  for (;;) {
    if (opts.signal?.aborted) {
      throw createAbortError();
    }
    const detail = await client.getRun(runId, {
      afterSeq: cursor,
      signal: opts.signal,
    });
    if (firstDetail) {
      firstDetail = false;
      opts.onFirstDetail?.(detail);
    }
    const ordered = [...detail.logs].sort((a, b) => a.seq - b.seq);
    for (const entry of ordered) {
      if (seenSeqs.has(entry.seq)) {
        continue;
      }
      seenSeqs.add(entry.seq);
      accumulatedLogs.push(entry);
      opts.onLog?.(entry);
    }
    if (typeof detail.nextAfterSeq === "number") {
      cursor = detail.nextAfterSeq;
    }
    if (isTerminalRunStatus(detail.run.status)) {
      return { ...detail, logs: accumulatedLogs };
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new CliError(
        "timeout",
        `Timed out after ${opts.waitTimeoutMs}ms waiting for run ${runId} to reach a terminal status.`,
        {
          hint: "Increase --wait-timeout-ms, or submit with --no-wait and poll with `kubik run get <runId>` (Remote mode).",
          details: { runId, waitTimeoutMs: opts.waitTimeoutMs },
        },
      );
    }
    await sleepWithSignal(
      Math.min(opts.pollIntervalMs, remainingMs),
      opts.signal,
    );
  }
}

/** Compact one-line Run footer for human mode (written to stderr, keeping stdout pure). */
function formatRunFooter(runId: string, run: RunInfo): string {
  const parts = [
    `run ${runId}`,
    run.status,
    `provider=${run.selectedProvider ?? "-"}`,
    `exit=${run.exitCode ?? "-"}`,
    `boot=${formatDurationMs(run.bootMs)}`,
    `exec=${formatDurationMs(run.execMs)}`,
    `total=${formatDurationMs(run.bootMs + run.execMs)}`,
    `cost=${formatUsd(run.costUsd)}`,
  ];
  if (run.failureClass) {
    parts.push(`failure=${run.failureClass}`);
  }
  return parts.join(" ");
}

function buildRunOptions(ctx: CliCommandContext): RunOptions {
  const flags = ctx.parsed.flags;
  const timeoutSeconds =
    flags.timeoutSeconds ?? ctx.config.defaultTimeoutSeconds;
  return {
    command: ctx.parsed.commandText ?? ctx.parsed.positionals.join(" "),
    ...(flags.runtime !== undefined ? { runtime: flags.runtime } : {}),
    ...(flags.provider !== undefined ? { provider: flags.provider } : {}),
    ...(flags.policy !== undefined ? { policy: flags.policy } : {}),
    ...(flags.size !== undefined ? { size: flags.size } : {}),
    ...(flags.require !== undefined ? { require: flags.require } : {}),
    ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
    ...(flags.visibility !== undefined ? { visibility: flags.visibility } : {}),
    ...(flags.idempotencyKey !== undefined
      ? { idempotencyKey: flags.idempotencyKey }
      : {}),
  };
}

async function runGet(ctx: CliCommandContext, runId: string): Promise<number> {
  requireRemoteMode(ctx, "run get");
  const { io, config, client, json } = ctx;
  const knownSecrets = config.knownSecrets;
  const detail = await client.getRun(runId);
  const run = detail.run;

  if (json) {
    writeJson(io, { ok: true, run: detail }, knownSecrets);
    return 0;
  }

  io.stdout.write(
    formatKeyValue(
      [
        ["runId", run._id],
        ["status", run.status],
        ["command", run.command],
        ["runtime", run.runtime],
        ["provider", run.selectedProvider ?? "-"],
        ["policy", run.policyUsed],
        ["exitCode", run.exitCode],
        ["bootMs", formatDurationMs(run.bootMs)],
        ["execMs", formatDurationMs(run.execMs)],
        ["costUsd", formatUsd(run.costUsd)],
        ["failureClass", run.failureClass],
        ["error", run.errorMessage],
      ],
      knownSecrets,
    ),
  );
  if (detail.attempts.length > 0) {
    io.stdout.write(
      formatTable(
        ["Attempt", "Provider", "Status", "Boot", "Exec", "Exit", "Cost"],
        detail.attempts.map((a) => [
          a.attemptNumber,
          a.providerId,
          a.status,
          formatDurationMs(a.bootMs),
          formatDurationMs(a.execMs),
          a.exitCode,
          formatUsd(a.costUsd),
        ]),
        knownSecrets,
      ),
    );
  }
  for (const entry of detail.logs) {
    if (entry.stream === "stdout") {
      io.stdout.write(entry.text);
    } else {
      io.stderr.write(entry.text);
    }
  }
  return 0;
}

async function runKill(ctx: CliCommandContext, runId: string): Promise<number> {
  requireRemoteMode(ctx, "run kill");
  const { io, config, client, json } = ctx;
  const knownSecrets = config.knownSecrets;
  const result = await client.kill(runId);

  if (json) {
    writeJson(io, { ok: true, kill: result }, knownSecrets);
    return 0;
  }
  io.stdout.write(
    formatKeyValue(
      [
        ["runId", result.runId],
        ["status", result.status],
        ["alreadyTerminal", result.alreadyTerminal],
      ],
      knownSecrets,
    ),
  );
  return 0;
}

async function runCreate(ctx: CliCommandContext): Promise<number> {
  const { io, config, client, parsed, json, deps } = ctx;
  const knownSecrets = config.knownSecrets;
  const flags = parsed.flags;

  const submitted = await client.run({ ...buildRunOptions(ctx), wait: false });

  if (flags.wait === false) {
    // --no-wait: never call client.closeAll() here; in Standalone mode it would
    // kill the just-submitted Run because client state is in-process.
    ctx.detached = true;
    if (json) {
      writeJson(io, { ok: true, run: submitted }, knownSecrets);
    } else {
      io.stdout.write(
        formatKeyValue(
          [
            ["runId", submitted.runId],
            ["status", submitted.status],
            ["deduplicated", submitted.deduplicated],
          ],
          knownSecrets,
        ),
      );
    }
    return 0;
  }

  const waitTimeoutMs =
    flags.waitTimeoutMs ?? deps.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const controller = new AbortController();
  const interrupt = createInterruptState();
  let startedEmitted = false;

  const emitStarted = (detail: RunDetail): void => {
    if (startedEmitted) {
      return;
    }
    startedEmitted = true;
    if (!json) {
      return;
    }
    writeJsonl(
      io,
      {
        type: "started",
        runId: submitted.runId,
        status: detail.run.status,
        providerId: detail.run.selectedProvider,
        deduplicated: submitted.deduplicated,
      },
      knownSecrets,
    );
  };

  const onLog = (entry: RunLogEntry): void => {
    if (json) {
      writeJsonl(
        io,
        {
          type: "log",
          seq: entry.seq,
          stream: entry.stream,
          chunk: entry.text,
        },
        knownSecrets,
      );
    } else if (entry.stream === "stdout") {
      io.stdout.write(entry.text);
    } else {
      io.stderr.write(entry.text);
    }
  };

  const unregister = io.signals?.register((signal) => {
    if (interrupt.signal !== null) {
      return;
    }
    interrupt.signal = signal;
    controller.abort();
    // Best-effort kill of the Run started by this CLI invocation only.
    void client.kill(submitted.runId).catch(() => {});
  });

  let detail: RunDetail;
  try {
    detail = await waitForRunDetail(client, submitted.runId, {
      signal: controller.signal,
      waitTimeoutMs,
      pollIntervalMs,
      onLog,
      onFirstDetail: emitStarted,
    });
  } catch (error) {
    const signal = interrupt.signal;
    if (signal !== null && (isAbortError(error) || controller.signal.aborted)) {
      writeInterruptedError(
        ctx,
        `Interrupted by ${signal}; best-effort kill requested for run ${submitted.runId}.`,
      );
      return exitCodeForSignal(signal);
    }
    throw error;
  } finally {
    unregister?.();
  }

  const run = detail.run;
  const ok = run.status === "succeeded";
  if (json) {
    writeJsonl(
      io,
      {
        type: "summary",
        ok,
        runId: submitted.runId,
        status: run.status,
        providerId: run.selectedProvider,
        exitCode: run.exitCode,
        bootMs: run.bootMs,
        execMs: run.execMs,
        totalMs: run.bootMs + run.execMs,
        estimatedCostUsd: run.costUsd,
        failureClass: run.failureClass,
      },
      knownSecrets,
    );
  } else {
    io.stderr.write(
      `${redactSensitiveText(formatRunFooter(submitted.runId, run), knownSecrets)}\n`,
    );
  }

  if (ok) {
    return run.exitCode ?? 0;
  }
  return 1;
}

/** `kubik run <command>`, `kubik run get <runId>`, and `kubik run kill <runId>`. */
export async function runCommand(ctx: CliCommandContext): Promise<number> {
  const subcommand = ctx.parsed.subcommand;
  if (subcommand === "get") {
    return await runGet(ctx, ctx.parsed.positionals[0]);
  }
  if (subcommand === "kill") {
    return await runKill(ctx, ctx.parsed.positionals[0]);
  }
  return await runCreate(ctx);
}
