import {
  createAbortError,
  createStreamRedactor,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  isAbortError,
  type KubikClient,
  type RunDetail,
  type RunInfo,
  type RunLogEntry,
  type RunOptions,
  type RunStatus,
  type RunSubmitted,
  type StreamRedactor,
} from "@kubik-dev/sdk";
import { BYOK_RUN_REQUIRES_WAIT_MESSAGE } from "@kubik-dev/sdk/byok";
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
  pollUntilDeadline,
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

/**
 * Log page size at which a terminal Run may still hold undrained trailing log
 * entries, mirroring the SDK `TERMINAL_DRAIN_PAGE_SIZE` in polling.ts.
 */
const LOG_DRAIN_PAGE_SIZE = 500;
/** Maximum extra log pages drained after a terminal status before giving up. */
const MAX_LOG_DRAIN_PAGES = 20;
/** Upper bound for awaiting the best-effort kill after a signal interrupt. */
const KILL_AWAIT_TIMEOUT_MS = 5_000;

interface WaitForRunOptions {
  signal?: AbortSignal;
  waitTimeoutMs: number;
  pollIntervalMs: number;
  onLog?: (entry: RunLogEntry) => void;
  onFirstDetail?: (detail: RunDetail) => void;
}

/**
 * Polls `client.getRun` with incremental `afterSeq` cursors until the Run reaches a
 * terminal status, streaming each new log entry exactly once. Uses the shared
 * `pollUntilDeadline` helper for transient-error tolerance and signal handling,
 * then drains trailing log pages so Runs emitting more than one page of logs
 * never lose trailing entries. Mirrors the SDK `pollUntilTerminal` cursor
 * semantics without submitting a second Run.
 */
async function waitForRunDetail(
  client: KubikClient,
  runId: string,
  opts: WaitForRunOptions,
): Promise<RunDetail> {
  const seenSeqs = new Set<number>();
  const accumulatedLogs: RunLogEntry[] = [];
  let cursor = 0;
  let firstDetail = true;

  const ingestLogs = (entries: RunLogEntry[]): void => {
    const ordered = [...entries].sort((a, b) => a.seq - b.seq);
    for (const entry of ordered) {
      if (seenSeqs.has(entry.seq)) {
        continue;
      }
      seenSeqs.add(entry.seq);
      accumulatedLogs.push(entry);
      opts.onLog?.(entry);
    }
  };

  const terminal = await pollUntilDeadline<RunDetail>({
    signal: opts.signal,
    waitTimeoutMs: opts.waitTimeoutMs,
    pollIntervalMs: opts.pollIntervalMs,
    poll: async (signal) => {
      const detail = await client.getRun(runId, {
        afterSeq: cursor,
        signal,
      });
      if (firstDetail) {
        firstDetail = false;
        opts.onFirstDetail?.(detail);
      }
      ingestLogs(detail.logs);
      if (typeof detail.nextAfterSeq === "number") {
        cursor = detail.nextAfterSeq;
      }
      return detail;
    },
    isDone: (detail) => isTerminalRunStatus(detail.run.status),
    timeoutError: () =>
      new CliError(
        "timeout",
        `Timed out after ${opts.waitTimeoutMs}ms waiting for run ${runId} to reach a terminal status.`,
        {
          hint: "Increase --wait-timeout-ms, or submit with --no-wait and poll with `kubik run get <runId>` (Remote mode).",
          details: { runId, waitTimeoutMs: opts.waitTimeoutMs },
        },
      ),
  });

  // Drain trailing log pages: a terminal Run whose last page still holds a full
  // page of entries may have more logs beyond the cursor. Keep fetching while
  // pages stay full and the cursor strictly advances, bounded to avoid an
  // infinite loop on a misbehaving server.
  let detail = terminal;
  for (let drain = 0; drain < MAX_LOG_DRAIN_PAGES; drain += 1) {
    if (detail.logs.length < LOG_DRAIN_PAGE_SIZE) {
      break;
    }
    if (opts.signal?.aborted) {
      throw createAbortError();
    }
    const prevCursor = cursor;
    const nextPage = await client.getRun(runId, {
      afterSeq: cursor,
      signal: opts.signal,
    });
    ingestLogs(nextPage.logs);
    if (typeof nextPage.nextAfterSeq === "number") {
      cursor = nextPage.nextAfterSeq;
    }
    detail = nextPage;
    if (cursor <= prevCursor) {
      break;
    }
  }

  return { ...detail, logs: accumulatedLogs };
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

  const byok = config.remoteByok;
  if (byok && flags.wait === false) {
    throw new CliError("bad_request", BYOK_RUN_REQUIRES_WAIT_MESSAGE, {
      hint: "Drop --no-wait, or unset KUBIK_BYOK_* and KUBIK_REMOTE_BYOK to submit on shared keys.",
    });
  }
  // A BYOK Run executes inside its own request, so there is no Run to follow
  // until `client.run` returns the finished detail below.
  const submitted: RunSubmitted | null = byok
    ? null
    : await client.run({ ...buildRunOptions(ctx), wait: false });

  if (submitted && flags.wait === false) {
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
  let killPromise: Promise<unknown> | null = null;
  let maxEmittedSeq = 0;

  /**
   * Cross-chunk redaction per stream: a secret split across consecutive log
   * chunks (even when another stream or a system log arrives in between) never
   * reaches the terminal or JSONL records. Neither stream is flushed mid-run,
   * and emitted JSONL `seq` values are clamped to stay monotonically
   * non-decreasing.
   */
  const makeLogStreamSink = (stream: "stdout" | "stderr") => {
    const redactor: StreamRedactor = createStreamRedactor({
      extraSecrets: knownSecrets,
    });
    let heldSeq: number | null = null;
    let lastSeq: number | null = null;

    const emit = (chunk: string, rawSeq: number | null): void => {
      if (json) {
        const seq = rawSeq === null ? null : Math.max(rawSeq, maxEmittedSeq);
        if (seq !== null) {
          maxEmittedSeq = seq;
        }
        writeJsonl(
          io,
          {
            type: "log",
            ...(seq === null ? {} : { seq }),
            stream,
            chunk,
          },
          knownSecrets,
        );
        return;
      }
      if (stream === "stdout") {
        io.stdout.write(chunk);
      } else {
        io.stderr.write(chunk);
      }
    };

    return {
      earliestHeldSeq(): number | null {
        return heldSeq ?? lastSeq;
      },
      push(entry: RunLogEntry): void {
        lastSeq = entry.seq;
        const chunk = redactor.push(entry.text);
        if (chunk === "") {
          heldSeq ??= entry.seq;
          return;
        }
        emit(chunk, heldSeq ?? entry.seq);
        heldSeq = null;
      },
      flush(): void {
        const tail = redactor.flush();
        if (tail === "") {
          heldSeq = null;
          return;
        }
        emit(tail, heldSeq ?? lastSeq);
        heldSeq = null;
      },
    };
  };

  const stdoutSink = makeLogStreamSink("stdout");
  const stderrSink = makeLogStreamSink("stderr");

  const flushLogStreams = (): void => {
    const stdoutSeq = stdoutSink.earliestHeldSeq() ?? Number.POSITIVE_INFINITY;
    const stderrSeq = stderrSink.earliestHeldSeq() ?? Number.POSITIVE_INFINITY;
    if (stderrSeq < stdoutSeq) {
      stderrSink.flush();
      stdoutSink.flush();
      return;
    }
    stdoutSink.flush();
    stderrSink.flush();
  };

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
        runId: submitted?.runId ?? detail.run._id,
        status: detail.run.status,
        providerId: detail.run.selectedProvider,
        deduplicated: submitted?.deduplicated ?? detail.deduplicated ?? false,
      },
      knownSecrets,
    );
  };

  const onLog = (entry: RunLogEntry): void => {
    if (entry.stream === "stdout") {
      stdoutSink.push(entry);
      return;
    }
    if (entry.stream === "stderr") {
      stderrSink.push(entry);
      return;
    }
    // System logs are not part of the streamed output; keep them redacted line by line.
    const text = redactSensitiveText(entry.text, knownSecrets);
    if (json) {
      const seq = Math.max(entry.seq, maxEmittedSeq);
      maxEmittedSeq = seq;
      writeJsonl(
        io,
        {
          type: "log",
          seq,
          stream: entry.stream,
          chunk: text,
        },
        knownSecrets,
      );
      return;
    }
    io.stderr.write(text);
  };

  const unregister = io.signals?.register((signal) => {
    if (interrupt.signal !== null) {
      return;
    }
    interrupt.signal = signal;
    controller.abort();
    // Best-effort kill of the Run started by this CLI invocation only. The
    // promise is awaited (bounded) in the catch path below so the kill never
    // races the cli.ts closeAll() teardown.
    // A BYOK Run has no ID to kill yet; aborting its request is all we can do.
    if (submitted) {
      killPromise = client.kill(submitted.runId).catch(() => {});
    }
  });

  let detail: RunDetail;
  try {
    if (submitted) {
      detail = await waitForRunDetail(client, submitted.runId, {
        signal: controller.signal,
        waitTimeoutMs,
        pollIntervalMs,
        onLog,
        onFirstDetail: emitStarted,
      });
    } else {
      // Without an explicit ceiling the SDK allows for boot plus the command.
      const explicitWaitMs = flags.waitTimeoutMs ?? deps.waitTimeoutMs;
      detail = await client.run({
        ...buildRunOptions(ctx),
        byok,
        wait: true,
        ...(explicitWaitMs !== undefined
          ? { waitTimeoutMs: explicitWaitMs }
          : {}),
        signal: controller.signal,
      });
      emitStarted(detail);
      for (const entry of detail.logs) {
        onLog(entry);
      }
    }
  } catch (error) {
    // Release both redactor tails first so no already-streamed output is lost
    // and no output ordering puts chunks after the error report.
    flushLogStreams();
    const signal = interrupt.signal;
    if (signal !== null && (isAbortError(error) || controller.signal.aborted)) {
      if (killPromise !== null) {
        // Await the best-effort kill (bounded) before returning so it never
        // races the cli.ts closeAll() teardown that runs after this command.
        const pendingKill: Promise<unknown> = killPromise;
        await Promise.race([
          pendingKill,
          sleepWithSignal(KILL_AWAIT_TIMEOUT_MS).catch(() => {}),
        ]);
      }
      if (submitted) {
        writeInterruptedError(
          ctx,
          `Interrupted by ${signal}; best-effort kill requested for run ${submitted.runId}.`,
        );
      } else {
        writeInterruptedError(
          ctx,
          `Interrupted by ${signal} before the BYOK Run returned.`,
          "The request was cancelled, but the sandbox may keep running until the command timeout. Its Run ID is not known yet, so it could not be killed.",
        );
      }
      return exitCodeForSignal(signal);
    }
    throw error;
  } finally {
    unregister?.();
  }

  // Flush both stream redactors so their held-back tails print before the
  // final summary/footer.
  flushLogStreams();
  const run = detail.run;
  const runId = submitted?.runId ?? run._id;
  const ok = run.status === "succeeded";
  if (json) {
    writeJsonl(
      io,
      {
        type: "summary",
        ok,
        runId,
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
      `${redactSensitiveText(formatRunFooter(runId, run), knownSecrets)}\n`,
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
