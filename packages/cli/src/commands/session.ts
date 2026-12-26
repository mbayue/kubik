import { readFile, stat, writeFile } from "node:fs/promises";
import {
  createStreamRedactor,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  isAbortError,
  parsePreviewPort,
  type PreviewUrl,
  type SessionAttachOptions,
  type SessionCommandDetail,
  type SessionCommandInfo,
  type SessionCommandWaitOptions,
  type SessionDetail,
  type SessionHandle,
  type SessionInfo,
  type SessionLogEntry,
} from "@kubik-dev/sdk";
import type { SessionSubcommand } from "../args.js";
import { MAX_SESSION_TRANSFER_BYTES } from "../constants.js";
import { CliError } from "../errors.js";
import {
  formatDurationMs,
  formatEpochMs,
  formatKeyValue,
  formatTable,
  formatUsd,
  readStreamBytes,
  writeJson,
  writeJsonVerbatim,
  writeJsonl,
  type CliIo,
} from "../output.js";
import { redactSensitiveText } from "../redact.js";
import type { CliCommandContext } from "./context.js";
import {
  createInterruptState,
  exitCodeForSignal,
  pollUntilDeadline,
  writeInterruptedError,
} from "./shared.js";

/**
 * Every `kubik session` subcommand is a multi-process attach operation: Standalone
 * Sessions live inside the process that created them, so a fresh CLI process could
 * never see them.
 */
export function requireSessionRemoteMode(ctx: CliCommandContext): void {
  if (ctx.config.mode === "standalone") {
    throw new CliError(
      "unsupported_in_standalone",
      "Session subcommands require Remote mode because Standalone sessions live in-process.",
      {
        hint: "Set KUBIK_API_KEY (or use @kubik-dev/sdk/standalone in a script) for stateful Sessions.",
      },
    );
  }
}

function attachOptions(ctx: CliCommandContext): SessionAttachOptions {
  return ctx.config.remoteByok ? { byok: ctx.config.remoteByok } : {};
}

async function attachSession(
  ctx: CliCommandContext,
  sessionId: string,
): Promise<SessionHandle> {
  return await ctx.client.sessions.attach(sessionId, attachOptions(ctx));
}

function requireSessionId(ctx: CliCommandContext): string {
  const sessionId = ctx.parsed.positionals[0];
  if (!sessionId) {
    throw new CliError("bad_request", "Missing Session ID.", {
      hint: "List Sessions with `kubik session list`, then pass the ID.",
    });
  }
  return sessionId;
}

function requireSessionCommandIds(ctx: CliCommandContext): {
  sessionId: string;
  commandId: string;
} {
  const [sessionId, commandId] = ctx.parsed.positionals;
  if (!sessionId || !commandId) {
    throw new CliError(
      "bad_request",
      "Missing Session or Session Command ID.",
      {
        hint: "Usage: `kubik session cmd <get|wait|kill> <sessionId> <commandId>`.",
      },
    );
  }
  return { sessionId, commandId };
}

function requireCommandText(ctx: CliCommandContext): string {
  const commandText = ctx.parsed.commandText ?? "";
  if (!commandText.trim()) {
    throw new CliError("bad_request", "Missing command to run.", {
      hint: `Usage: \`kubik session ${ctx.parsed.subcommand ?? "exec"} <sessionId> <command...>\`.`,
    });
  }
  return commandText;
}

/** Render a Session Command footer for stderr, keeping stdout as pure output. */
function formatSessionCommandFooter(
  sessionId: string,
  command: SessionCommandInfo,
): string {
  const parts = [
    `session ${sessionId}`,
    `command ${command._id}`,
    command.status,
    `exit=${command.exitCode ?? "-"}`,
  ];
  if (command.mode === "detached") {
    parts.push("mode=detached");
  }
  if (command.failureClass) {
    parts.push(`failure=${command.failureClass}`);
  }
  return parts.join(" ");
}

/** Write a Session log entry to the matching stdout/stderr stream. */
function writeSessionLogEntry(
  ctx: CliCommandContext,
  entry: SessionLogEntry,
): void {
  if (entry.stream === "stdout") {
    ctx.io.stdout.write(entry.text);
  } else {
    ctx.io.stderr.write(entry.text);
  }
}

/**
 * Poll a freshly created Session until it reports `ready` or leaves the boot
 * phase. Uses the shared `pollUntilDeadline` helper so transient refresh errors
 * are tolerated and `signal` aborts the wait immediately (SIGINT during boot).
 */
async function waitForSessionReady(
  ctx: CliCommandContext,
  handle: SessionHandle,
  waitTimeoutMs: number,
  signal?: AbortSignal,
): Promise<SessionInfo> {
  const pollIntervalMs = ctx.deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  let info = handle.info;
  if (info.status !== "queued" && info.status !== "booting") {
    return info;
  }
  return await pollUntilDeadline<SessionInfo>({
    signal,
    waitTimeoutMs,
    pollIntervalMs,
    poll: async (pollSignal) => {
      const detail = await handle.refresh({ signal: pollSignal });
      info = detail.session;
      return detail.session;
    },
    isDone: (session) =>
      session.status !== "queued" && session.status !== "booting",
    timeoutError: () =>
      new CliError(
        "timeout",
        `Timed out after ${waitTimeoutMs}ms waiting for session ${handle.id} to become ready (status: ${info.status}).`,
        {
          hint: "Increase --wait-timeout-ms, or inspect it later with `kubik session get <sessionId>`.",
          details: { sessionId: handle.id, waitTimeoutMs, status: info.status },
        },
      ),
  });
}

/**
 * `kubik session create`: creates a Session and prints its identity, placement, and TTL.
 * `POST /v1/sessions` already blocks until the sandbox boots, so `--no-wait` only
 * skips the extra readiness poll (relevant for idempotent replays of a booting Session).
 */
async function sessionCreate(ctx: CliCommandContext): Promise<number> {
  const { io, config, client, parsed, json, deps } = ctx;
  const knownSecrets = config.knownSecrets;
  const flags = parsed.flags;

  const handle = await client.sessions.create({
    ...(flags.provider !== undefined ? { provider: flags.provider } : {}),
    ...(flags.policy !== undefined ? { policy: flags.policy } : {}),
    ...(flags.size !== undefined ? { size: flags.size } : {}),
    ...(flags.image !== undefined ? { image: flags.image } : {}),
    ...(flags.require !== undefined ? { require: flags.require } : {}),
    ...(flags.ttlSeconds !== undefined ? { ttlSeconds: flags.ttlSeconds } : {}),
    ...(flags.visibility !== undefined ? { visibility: flags.visibility } : {}),
    ...(flags.idempotencyKey !== undefined
      ? { idempotencyKey: flags.idempotencyKey }
      : {}),
    ...(config.remoteByok ? { byok: config.remoteByok } : {}),
  });

  const waitTimeoutMs =
    flags.waitTimeoutMs ?? deps.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;

  const controller = new AbortController();
  const interrupt = createInterruptState();
  const unregister = io.signals?.register((signal) => {
    if (interrupt.signal !== null) {
      return;
    }
    interrupt.signal = signal;
    controller.abort();
  });

  let session: SessionInfo;
  try {
    session =
      flags.wait === false
        ? handle.info
        : await waitForSessionReady(
            ctx,
            handle,
            waitTimeoutMs,
            controller.signal,
          );
  } catch (error) {
    const signal = interrupt.signal;
    if (signal !== null && (isAbortError(error) || controller.signal.aborted)) {
      writeInterruptedError(
        ctx,
        `Interrupted by ${signal} while waiting for session ${handle.id} to become ready.`,
        `The Session keeps booting server-side. Inspect it with \`kubik session get ${handle.id}\` or close it with \`kubik session close ${handle.id}\`.`,
      );
      return exitCodeForSignal(signal);
    }
    throw error;
  } finally {
    unregister?.();
  }

  if (json) {
    writeJson(io, { ok: true, session }, knownSecrets);
    return 0;
  }

  io.stdout.write(
    formatKeyValue(
      [
        ["sessionId", session._id],
        ["status", session.status],
        ["provider", session.selectedProvider ?? "-"],
        ["policy", session.policyUsed],
        ["size", session.size ?? "-"],
        ["image", session.image ?? "-"],
        ["require", session.require?.length ? session.require.join(",") : "-"],
        ["ttlSeconds", session.ttlSeconds],
        ["expiresAt", formatEpochMs(session.ttlDeadlineAt)],
      ],
      knownSecrets,
    ),
  );
  return 0;
}

/** `kubik session list`: renders a Session table, filtered client side by `--status`. */
async function sessionList(ctx: CliCommandContext): Promise<number> {
  const { io, config, parsed, json, client } = ctx;
  const knownSecrets = config.knownSecrets;
  const flags = parsed.flags;

  const sessions = await client.sessions.list({
    ...(flags.limit !== undefined ? { limit: flags.limit } : {}),
  });
  const filtered =
    flags.status !== undefined
      ? sessions.filter((session) => session.status === flags.status)
      : sessions;

  if (json) {
    writeJson(io, { ok: true, sessions: filtered }, knownSecrets);
    return 0;
  }

  if (filtered.length === 0) {
    io.stdout.write(
      flags.status !== undefined
        ? `No Sessions with status "${flags.status}" found.\n`
        : "No Sessions found.\n",
    );
    return 0;
  }

  io.stdout.write(
    formatTable(
      [
        "Session ID",
        "Status",
        "Provider",
        "Size",
        "TTL s",
        "Expires",
        "Cost USD",
      ],
      filtered.map((session) => [
        session._id,
        session.status,
        session.selectedProvider ?? "-",
        session.size ?? "-",
        session.ttlSeconds,
        formatEpochMs(session.ttlDeadlineAt),
        formatUsd(session.costUsd),
      ]),
      knownSecrets,
    ),
  );
  return 0;
}

/** `kubik session get`: prints Session detail plus Session Commands and active leases. */
async function sessionGet(ctx: CliCommandContext): Promise<number> {
  const { io, config, client, json } = ctx;
  const knownSecrets = config.knownSecrets;
  const sessionId = requireSessionId(ctx);
  const detail: SessionDetail = await client.sessions.get(sessionId);
  const session = detail.session;

  if (json) {
    writeJson(io, { ok: true, session: detail }, knownSecrets);
    return 0;
  }

  io.stdout.write(
    formatKeyValue(
      [
        ["sessionId", session._id],
        ["status", session.status],
        ["provider", session.selectedProvider ?? "-"],
        ["pinnedProvider", session.pinnedProvider ?? "-"],
        ["policy", session.policyUsed],
        ["isByok", session.isByok],
        ["visibility", session.visibility ?? "-"],
        ["size", session.size ?? "-"],
        ["image", session.image ?? "-"],
        ["require", session.require?.length ? session.require.join(",") : "-"],
        [
          "resources",
          session.resources
            ? `${session.resources.vcpu} vCPU, ${session.resources.memoryGb} GB`
            : "-",
        ],
        ["ttlSeconds", session.ttlSeconds],
        ["expiresAt", formatEpochMs(session.ttlDeadlineAt)],
        ["createdAt", formatEpochMs(session.createdAt)],
        ["readyAt", formatEpochMs(session.readyAt)],
        ["closedAt", formatEpochMs(session.closedAt)],
        ["bootMs", formatDurationMs(session.bootMs)],
        ["costUsd", formatUsd(session.costUsd)],
        ["settledCostUsd", formatUsd(session.settledCostUsd)],
        ["costSettled", session.costSettled],
        ["failureClass", session.failureClass],
        ["error", session.errorMessage],
      ],
      knownSecrets,
    ),
  );

  if (detail.commands.length > 0) {
    io.stdout.write(
      formatTable(
        ["Command ID", "Number", "Mode", "Status", "Exit", "Cwd", "Command"],
        detail.commands.map((command) => [
          command._id,
          command.commandNumber,
          command.mode,
          command.status,
          command.exitCode,
          command.cwd ?? "-",
          command.command,
        ]),
        knownSecrets,
      ),
    );
  }

  const activeLeases = detail.leases.filter(
    (lease) => lease.status === "active",
  );
  if (activeLeases.length > 0) {
    io.stdout.write(
      formatTable(
        ["Lease ID", "Provider", "Status", "Expires"],
        activeLeases.map((lease) => [
          lease._id,
          lease.providerId,
          lease.status,
          formatEpochMs(lease.expiresAt),
        ]),
        knownSecrets,
      ),
    );
  }
  return 0;
}

/**
 * `kubik session exec`: runs a bounded foreground Session Command, streams its
 * output, and exits with the command exit code so shell pipelines see failures.
 */
async function sessionExec(ctx: CliCommandContext): Promise<number> {
  const { io, config, parsed, json } = ctx;
  const knownSecrets = config.knownSecrets;
  const flags = parsed.flags;
  const sessionId = requireSessionId(ctx);
  const commandText = requireCommandText(ctx);
  const timeoutSeconds = flags.timeoutSeconds ?? config.defaultTimeoutSeconds;

  const handle = await attachSession(ctx, sessionId);
  const result = await handle.exec(commandText, {
    ...(flags.cwd !== undefined ? { cwd: flags.cwd } : {}),
    ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
  });

  const exitCode = result.exitCode ?? (result.status === "succeeded" ? 0 : 1);

  if (json) {
    // `ok` reports that the API call succeeded; `result.exitCode` and
    // `result.status` carry the guest command outcome so a non-zero exit is not
    // mistaken for a CLI or transport failure.
    writeJson(io, { ok: true, result }, knownSecrets);
    return exitCode;
  }

  if (result.stdout) {
    io.stdout.write(result.stdout);
  }
  if (result.stderr) {
    io.stderr.write(result.stderr);
  }
  const footer = [
    `session ${sessionId}`,
    `command ${result.commandId}`,
    result.status,
    `exit=${result.exitCode ?? "-"}`,
    `duration=${formatDurationMs(result.durationMs)}`,
  ];
  if (result.failureClass) {
    footer.push(`failure=${result.failureClass}`);
  }
  io.stderr.write(`${redactSensitiveText(footer.join(" "), knownSecrets)}\n`);
  return exitCode;
}

/** `kubik session start`: starts a detached Session Command and prints its handle. */
async function sessionStart(ctx: CliCommandContext): Promise<number> {
  const { io, config, parsed, json } = ctx;
  const knownSecrets = config.knownSecrets;
  const flags = parsed.flags;
  const sessionId = requireSessionId(ctx);
  const commandText = requireCommandText(ctx);

  if (flags.timeoutSeconds !== undefined) {
    throw new CliError(
      "bad_request",
      "Detached Session Commands do not accept --timeout-seconds.",
      {
        hint: "Bound the wait with `kubik session cmd wait <sessionId> <commandId> --wait-timeout-ms <n>`, or time out inside the command.",
      },
    );
  }

  const handle = await attachSession(ctx, sessionId);
  const started = await handle.startCommand(commandText, {
    ...(flags.cwd !== undefined ? { cwd: flags.cwd } : {}),
    ...(flags.idempotencyKey !== undefined
      ? { idempotencyKey: flags.idempotencyKey }
      : {}),
  });
  const command = {
    commandId: started.id,
    commandNumber: started.commandNumber,
    status: started.status,
    deduplicated: started.deduplicated,
  };

  if (json) {
    writeJson(io, { ok: true, command }, knownSecrets);
    return 0;
  }
  io.stdout.write(
    formatKeyValue(
      [
        ["sessionId", sessionId],
        ["commandId", command.commandId],
        ["commandNumber", command.commandNumber],
        ["status", command.status],
        ["deduplicated", command.deduplicated],
      ],
      knownSecrets,
    ),
  );
  return 0;
}

/** `kubik session cmd get`: prints a detached Session Command and its logs. */
async function sessionCmdGet(ctx: CliCommandContext): Promise<number> {
  const { io, config, json } = ctx;
  const knownSecrets = config.knownSecrets;
  const { sessionId, commandId } = requireSessionCommandIds(ctx);
  const handle = await attachSession(ctx, sessionId);
  const detail: SessionCommandDetail = await handle.getCommand(commandId);

  if (json) {
    writeJson(io, { ok: true, command: detail }, knownSecrets);
    return 0;
  }

  const command = detail.command;
  io.stdout.write(
    formatKeyValue(
      [
        ["sessionId", sessionId],
        ["commandId", command._id],
        ["commandNumber", command.commandNumber],
        ["mode", command.mode],
        ["status", command.status],
        ["command", command.command],
        ["runtime", command.runtime],
        ["cwd", command.cwd ?? "-"],
        ["exitCode", command.exitCode],
        ["startedAt", formatEpochMs(command.startedAt)],
        ["completedAt", formatEpochMs(command.completedAt)],
        ["failureClass", command.failureClass],
        ["error", command.errorMessage],
      ],
      knownSecrets,
    ),
  );
  for (const entry of detail.logs) {
    if (entry.stream === "stdout" || entry.stream === "stderr") {
      writeSessionLogEntry(ctx, entry);
    }
  }
  return 0;
}

/**
 * `kubik session cmd wait`: streams a detached Session Command until it finishes.
 * Interrupting only stops the wait, matching `SessionCommandHandle.wait({ signal })`:
 * the detached command keeps running until `cmd kill` cancels it.
 */
async function sessionCmdWait(ctx: CliCommandContext): Promise<number> {
  const { io, config, parsed, json, deps } = ctx;
  const knownSecrets = config.knownSecrets;
  const flags = parsed.flags;
  const { sessionId, commandId } = requireSessionCommandIds(ctx);
  const waitTimeoutMs =
    flags.waitTimeoutMs ??
    deps.waitTimeoutMs ??
    DEFAULT_SESSION_WAIT_TIMEOUT_MS;
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;

  const handle = await attachSession(ctx, sessionId);
  const controller = new AbortController();
  const interrupt = createInterruptState();

  // Cross-chunk redaction per stream, so a secret split across consecutive
  // chunks (or ANSI-obfuscated) never reaches the terminal or JSONL records.
  const stdoutRedactor = createStreamRedactor({
    extraSecrets: knownSecrets,
  });
  const stderrRedactor = createStreamRedactor({
    extraSecrets: knownSecrets,
  });
  let activeStream: "stdout" | "stderr" | null = null;

  const emitLog = (stream: "stdout" | "stderr", chunk: string): void => {
    if (json) {
      writeJsonl(io, { type: "log", commandId, stream, chunk }, knownSecrets);
      return;
    }
    if (stream === "stdout") {
      io.stdout.write(chunk);
    } else {
      io.stderr.write(chunk);
    }
  };

  /** Releases one stream's held-back tail before another stream takes over. */
  const flushStream = (stream: "stdout" | "stderr"): void => {
    const redactor = stream === "stdout" ? stdoutRedactor : stderrRedactor;
    const tail = redactor.flush();
    if (tail !== "") {
      emitLog(stream, tail);
    }
  };

  const onChunk = (stream: "stdout" | "stderr", rawChunk: string): void => {
    // Switching streams flushes the previous one, so JSONL chunk order matches the
    // observed interleaving. Same-stream chunks are never flushed between each
    // other, which keeps a secret split across them redactable.
    if (activeStream !== stream) {
      if (activeStream !== null) {
        flushStream(activeStream);
      }
      activeStream = stream;
    }
    const redactor = stream === "stdout" ? stdoutRedactor : stderrRedactor;
    const chunk = redactor.push(rawChunk);
    if (chunk === "") {
      return;
    }
    emitLog(stream, chunk);
  };

  /** Emits each redactor's held-back tail before the summary or error report. */
  const flushWaitStreams = (): void => {
    activeStream = null;
    flushStream("stdout");
    flushStream("stderr");
  };

  const unregister = io.signals?.register((signal) => {
    if (interrupt.signal !== null) {
      return;
    }
    interrupt.signal = signal;
    controller.abort();
  });

  const waitOptions: SessionCommandWaitOptions = {
    timeoutMs: waitTimeoutMs,
    pollIntervalMs,
    onStdout: (chunk) => onChunk("stdout", chunk),
    onStderr: (chunk) => onChunk("stderr", chunk),
    signal: controller.signal,
  };

  let detail: SessionCommandDetail;
  try {
    detail = await handle.waitCommand(commandId, waitOptions);
  } catch (error) {
    // Release both redactor tails first so streamed output is not lost and
    // no output ordering puts chunks after the error report.
    flushWaitStreams();
    const signal = interrupt.signal;
    if (signal !== null && (isAbortError(error) || controller.signal.aborted)) {
      writeInterruptedError(
        ctx,
        `Interrupted by ${signal}; stopped waiting for command ${commandId}.`,
        `The detached command keeps running. Inspect it with \`kubik session cmd get ${sessionId} ${commandId}\` or cancel it with \`kubik session cmd kill ${sessionId} ${commandId}\`.`,
      );
      return exitCodeForSignal(signal);
    }
    throw error;
  } finally {
    unregister?.();
  }

  // Flush both stream redactors so their held-back tails print before the
  // final summary/footer.
  flushWaitStreams();
  const command = detail.command;
  const ok = command.status === "succeeded";
  const exitCode = command.exitCode ?? (ok ? 0 : 1);
  const durationMs =
    command.completedAt !== null
      ? command.completedAt - command.startedAt
      : null;

  if (json) {
    writeJsonl(
      io,
      {
        type: "summary",
        ok,
        sessionId,
        commandId,
        commandNumber: command.commandNumber,
        status: command.status,
        exitCode,
        durationMs,
        failureClass: command.failureClass,
        errorMessage: command.errorMessage,
      },
      knownSecrets,
    );
  } else {
    const footer = formatSessionCommandFooter(sessionId, command);
    io.stderr.write(
      `${redactSensitiveText(
        durationMs !== null
          ? `${footer} duration=${formatDurationMs(durationMs)}`
          : footer,
        knownSecrets,
      )}\n`,
    );
  }
  return exitCode;
}

/** `kubik session cmd kill`: cancels a detached Session Command. */
async function sessionCmdKill(ctx: CliCommandContext): Promise<number> {
  const { io, config, json } = ctx;
  const knownSecrets = config.knownSecrets;
  const { sessionId, commandId } = requireSessionCommandIds(ctx);
  const handle = await attachSession(ctx, sessionId);
  const result = await handle.killCommand(commandId);

  if (json) {
    writeJson(io, { ok: true, kill: result }, knownSecrets);
    return 0;
  }
  io.stdout.write(
    formatKeyValue(
      [
        ["sessionId", sessionId],
        ["commandId", result.commandId],
        ["status", result.status],
        ["alreadyTerminal", result.alreadyTerminal],
      ],
      knownSecrets,
    ),
  );
  return 0;
}

function sessionCmd(ctx: CliCommandContext): Promise<number> {
  switch (ctx.parsed.action) {
    case "get":
      return sessionCmdGet(ctx);
    case "wait":
      return sessionCmdWait(ctx);
    case "kill":
      return sessionCmdKill(ctx);
    default:
      throw new CliError("bad_request", "Missing session cmd action.", {
        hint: "Usage: `kubik session cmd <get|wait|kill> <sessionId> <commandId>`.",
      });
  }
}

/**
 * `kubik session preview`: prints an HTTPS Preview URL. The success payload is the
 * one place the CLI never redacts, because a signed URL is unusable once scrubbed;
 * every error path still redacts tokens.
 */
async function sessionPreview(ctx: CliCommandContext): Promise<number> {
  const { io, parsed, json } = ctx;
  const flags = parsed.flags;
  const sessionId = requireSessionId(ctx);

  const port = flags.port !== undefined ? parsePreviewPort(flags.port) : null;
  if (port === null) {
    throw new CliError(
      "bad_request",
      "A Preview port between 1 and 65535 is required.",
      {
        hint: "Pass it positionally, for example `kubik session preview <sessionId> 8080`, or with --port 8080.",
      },
    );
  }

  const handle = await attachSession(ctx, sessionId);
  const preview: PreviewUrl = await handle.getPreviewUrl(port, {
    ...(flags.access !== undefined ? { access: flags.access } : {}),
    ...(flags.ttlSeconds !== undefined ? { ttlSeconds: flags.ttlSeconds } : {}),
  });

  if (json) {
    writeJsonVerbatim(io, { ok: true, preview });
    return 0;
  }

  io.stdout.write(
    [
      `url: ${preview.url}`,
      `access: ${preview.access}`,
      `port: ${preview.port}`,
      `expiresAt: ${formatEpochMs(preview.expiresAt)}`,
      "",
    ].join("\n"),
  );
  return 0;
}

function isUtf8Text(bytes: Uint8Array): boolean {
  if (bytes.includes(0)) {
    return false;
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

/** `kubik session read`: reads Session file bytes to stdout, a local file, or JSON. */
async function sessionRead(ctx: CliCommandContext): Promise<number> {
  const { io, config, parsed, json } = ctx;
  const knownSecrets = config.knownSecrets;
  const flags = parsed.flags;
  const [sessionId, remotePath] = parsed.positionals;
  if (!sessionId || !remotePath) {
    throw new CliError("bad_request", "Missing Session ID or remote path.", {
      hint: "Usage: `kubik session read <sessionId> <path>`.",
    });
  }

  const handle = await attachSession(ctx, sessionId);
  const bytes = await handle.files.read(remotePath);

  if (flags.maxBytes !== undefined && bytes.byteLength > flags.maxBytes) {
    throw new CliError(
      "payload_too_large",
      `File ${remotePath} is ${bytes.byteLength} bytes, which exceeds --max-bytes ${flags.maxBytes}.`,
      {
        hint: "Raise --max-bytes, or read a smaller file or range.",
        details: {
          path: remotePath,
          bytes: bytes.byteLength,
          maxBytes: flags.maxBytes,
        },
      },
    );
  }

  if (flags.outPath !== undefined) {
    await writeFile(flags.outPath, bytes);
    if (json) {
      writeJson(
        io,
        {
          ok: true,
          path: remotePath,
          outPath: flags.outPath,
          bytes: bytes.byteLength,
        },
        knownSecrets,
      );
      return 0;
    }
    io.stdout.write(
      formatKeyValue(
        [
          ["sessionId", sessionId],
          ["path", remotePath],
          ["outPath", flags.outPath],
          ["bytes", bytes.byteLength],
        ],
        knownSecrets,
      ),
    );
    return 0;
  }

  if (json) {
    const text = isUtf8Text(bytes) ? new TextDecoder().decode(bytes) : null;
    writeJson(
      io,
      {
        ok: true,
        path: remotePath,
        bytes: bytes.byteLength,
        encoding: text === null ? "base64" : "utf8",
        content: text === null ? Buffer.from(bytes).toString("base64") : text,
      },
      knownSecrets,
    );
    return 0;
  }

  io.stdout.write(new TextDecoder().decode(bytes));
  return 0;
}

async function readLocalFile(path: string): Promise<Uint8Array> {
  let size: number;
  try {
    const info = await stat(path);
    if (!info.isFile()) {
      throw new CliError(
        "bad_request",
        `--in path "${path}" is not a regular file.`,
        { hint: "Pass a readable file path, or pipe content on stdin." },
      );
    }
    size = info.size;
  } catch (error) {
    if (error instanceof CliError) {
      throw error;
    }
    throw new CliError(
      "bad_request",
      `Cannot read --in file "${path}": ${error instanceof Error ? error.message : String(error)}`,
      { hint: "Verify the local path exists and is readable." },
    );
  }

  if (size > MAX_SESSION_TRANSFER_BYTES) {
    throw new CliError(
      "payload_too_large",
      `File "${path}" is ${size} bytes, above the ${MAX_SESSION_TRANSFER_BYTES} byte Session file limit.`,
      { hint: "Split the upload or compress it first." },
    );
  }

  try {
    const bytes = await readFile(path);
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  } catch (error) {
    throw new CliError(
      "bad_request",
      `Cannot read --in file "${path}": ${error instanceof Error ? error.message : String(error)}`,
      { hint: "Verify the local path exists and is readable." },
    );
  }
}

async function readStdinBytes(io: CliIo): Promise<Uint8Array> {
  if (io.readStdin) {
    return await io.readStdin();
  }
  return await readStreamBytes(io.stdin, MAX_SESSION_TRANSFER_BYTES + 1);
}

/** `kubik session write`: uploads bytes from `--in` or stdin, capped before upload. */
async function sessionWrite(ctx: CliCommandContext): Promise<number> {
  const { io, config, parsed, json } = ctx;
  const knownSecrets = config.knownSecrets;
  const flags = parsed.flags;
  const [sessionId, remotePath] = parsed.positionals;
  if (!sessionId || !remotePath) {
    throw new CliError("bad_request", "Missing Session ID or remote path.", {
      hint: "Usage: `kubik session write <sessionId> <path> --in <localPath>`.",
    });
  }

  let bytes: Uint8Array;
  if (flags.inPath !== undefined) {
    bytes = await readLocalFile(flags.inPath);
  } else if ((io.stdinIsTTY ?? io.isTTY) === true) {
    throw new CliError(
      "bad_request",
      "No input bytes were provided for `kubik session write`.",
      {
        hint: "Pass --in <localPath>, or pipe content: `cat file | kubik session write <sessionId> <path>`.",
      },
    );
  } else {
    bytes = await readStdinBytes(io);
  }

  if (bytes.byteLength > MAX_SESSION_TRANSFER_BYTES) {
    throw new CliError(
      "payload_too_large",
      `Input is ${bytes.byteLength} bytes, above the ${MAX_SESSION_TRANSFER_BYTES} byte Session file limit.`,
      {
        hint: "Split the upload or compress it first. The limit matches the server-side file cap.",
        details: {
          bytes: bytes.byteLength,
          maxBytes: MAX_SESSION_TRANSFER_BYTES,
        },
      },
    );
  }

  const handle = await attachSession(ctx, sessionId);
  const upload = await handle.files.write(remotePath, bytes);

  if (json) {
    writeJson(io, { ok: true, upload }, knownSecrets);
    return 0;
  }
  io.stdout.write(
    formatKeyValue(
      [
        ["sessionId", sessionId],
        ["path", upload.path],
        ["bytes", upload.byteLength],
        ["ok", upload.ok],
      ],
      knownSecrets,
    ),
  );
  return 0;
}

/** `kubik session renew`: extends a Session TTL, which requires an explicit `--ttl`. */
async function sessionRenew(ctx: CliCommandContext): Promise<number> {
  const { io, config, parsed, json } = ctx;
  const knownSecrets = config.knownSecrets;
  const sessionId = requireSessionId(ctx);
  const ttlSeconds = parsed.flags.ttlSeconds;

  if (ttlSeconds === undefined) {
    throw new CliError(
      "bad_request",
      "`kubik session renew` requires --ttl <seconds>.",
      {
        hint: "Pass a positive integer TTL in seconds, for example `--ttl 7200`.",
      },
    );
  }

  const handle = await attachSession(ctx, sessionId);
  const renewed = await handle.renewTtl(ttlSeconds);

  if (json) {
    writeJson(io, { ok: true, renew: renewed }, knownSecrets);
    return 0;
  }
  io.stdout.write(
    formatKeyValue(
      [
        ["sessionId", renewed.sessionId],
        ["ttlSeconds", renewed.ttlSeconds],
        ["expiresAt", formatEpochMs(renewed.ttlDeadlineAt)],
        ["providerRenewed", renewed.providerRenewed],
        ["note", renewed.note ?? "-"],
      ],
      knownSecrets,
    ),
  );
  return 0;
}

/** `kubik session close` and `kubik session kill`: release or destroy the Session. */
async function sessionTerminate(
  ctx: CliCommandContext,
  action: "close" | "kill",
): Promise<number> {
  const { io, config, json } = ctx;
  const knownSecrets = config.knownSecrets;
  const sessionId = requireSessionId(ctx);
  const handle = await attachSession(ctx, sessionId);
  const result =
    action === "close" ? await handle.close() : await handle.kill();

  if (json) {
    writeJson(
      io,
      action === "close"
        ? { ok: true, close: result }
        : { ok: true, kill: result },
      knownSecrets,
    );
    return 0;
  }
  io.stdout.write(
    formatKeyValue(
      [
        ["sessionId", result.sessionId],
        ["status", result.status],
        ["alreadyTerminal", result.alreadyTerminal],
        ["costUsd", formatUsd(result.costUsd)],
        ["settledCostUsd", formatUsd(result.settledCostUsd)],
        ["costSettled", result.costSettled],
      ],
      knownSecrets,
    ),
  );
  return 0;
}

/** `kubik session <subcommand>`: stateful Session lifecycle, commands, preview, and files. */
export async function sessionCommand(ctx: CliCommandContext): Promise<number> {
  requireSessionRemoteMode(ctx);

  // Sessions deliberately outlive this process, so `runCli` must never run
  // `client.closeAll()` afterwards: the SDK tracks created Sessions and would
  // close the very Session the caller just asked for.
  ctx.detached = true;

  const subcommand = ctx.parsed.subcommand as SessionSubcommand | undefined;
  switch (subcommand) {
    case "create":
      return await sessionCreate(ctx);
    case "list":
      return await sessionList(ctx);
    case "get":
      return await sessionGet(ctx);
    case "exec":
      return await sessionExec(ctx);
    case "start":
      return await sessionStart(ctx);
    case "cmd":
      return await sessionCmd(ctx);
    case "preview":
      return await sessionPreview(ctx);
    case "read":
      return await sessionRead(ctx);
    case "write":
      return await sessionWrite(ctx);
    case "renew":
      return await sessionRenew(ctx);
    case "close":
      return await sessionTerminate(ctx, "close");
    case "kill":
      return await sessionTerminate(ctx, "kill");
    default:
      throw new CliError("bad_request", "Missing Session subcommand.", {
        hint: "Run `kubik session --help` for the available subcommands.",
      });
  }
}
