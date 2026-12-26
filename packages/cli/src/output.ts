import type { CliEnvMap } from "./config.js";
import { MAX_SESSION_TRANSFER_BYTES } from "./constants.js";
import {
  CliError,
  isCliErrorEnvelope,
  toCliError,
  type CliErrorEnvelope,
} from "./errors.js";
import { redactDeep, redactSensitiveText } from "./redact.js";

/** Minimal writable stream surface required by `CliIo`. */
export interface CliWritable {
  write(chunk: string): unknown;
}

/** Process signals the CLI handles during active waits. */
export type CliSignal = "SIGINT" | "SIGTERM";

/**
 * Injectable signal source so unit tests can trigger cancellation deterministically
 * without sending real OS signals. `register` returns an unregister function.
 */
export interface CliSignalRegistrar {
  register(handler: (signal: CliSignal) => void): () => void;
}

/** Injectable I/O boundary so every command is unit-testable without touching process stdio. */
export interface CliIo {
  stdout: CliWritable;
  stderr: CliWritable;
  stdin: NodeJS.ReadableStream;
  /** True when stdout is an interactive terminal. */
  isTTY: boolean;
  env: CliEnvMap;
  signals?: CliSignalRegistrar;
  /**
   * True when stdin is an interactive terminal, which means a command that reads
   * piped content would block on a human. Defaults to reading stdin as content.
   */
  stdinIsTTY?: boolean;
  /**
   * Reads all piped stdin as bytes, bounded by the caller's cap. Injectable so
   * tests never touch `process.stdin`; defaults to `readStreamBytes(process.stdin)`.
   */
  readStdin?: () => Promise<Uint8Array>;
}

/** Concatenate byte chunks into one `Uint8Array`. */
function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

function toBytes(chunk: unknown): Uint8Array {
  if (typeof chunk === "string") {
    return new TextEncoder().encode(chunk);
  }
  if (chunk instanceof Uint8Array) {
    return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  }
  if (chunk instanceof ArrayBuffer) {
    return new Uint8Array(chunk);
  }
  return new TextEncoder().encode(String(chunk));
}

/**
 * Read a readable stream into memory, stopping once `maxBytes` have arrived so a
 * huge pipe never buffers unbounded. Callers compare the result length against
 * their own cap to detect an overflow (read one byte past the cap to see it).
 */
export function readStreamBytes(
  stream: NodeJS.ReadableStream,
  maxBytes: number,
): Promise<Uint8Array> {
  const limit = Math.max(1, Math.floor(maxBytes));
  return new Promise((resolve, reject) => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    let settled = false;

    const cleanup = (): void => {
      stream.removeListener("data", onData);
      stream.removeListener("end", onEnd);
      stream.removeListener("error", onError);
    };
    const settle = (run: () => void): void => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      run();
    };
    const onData = (chunk: unknown): void => {
      const bytes = toBytes(chunk);
      chunks.push(bytes);
      total += bytes.byteLength;
      if (total >= limit) {
        settle(() => resolve(concatBytes(chunks)));
        stream.pause();
      }
    };
    const onEnd = (): void => {
      settle(() => resolve(concatBytes(chunks)));
    };
    const onError = (error: unknown): void => {
      settle(() =>
        reject(error instanceof Error ? error : new Error(String(error))),
      );
    };

    stream.on("data", onData);
    stream.on("end", onEnd);
    stream.on("error", onError);
  });
}

/** Default `CliSignalRegistrar` backed by Node process signal events. */
export function createProcessSignalRegistrar(): CliSignalRegistrar {
  return {
    register(handler) {
      const onSigint = () => handler("SIGINT");
      const onSigterm = () => handler("SIGTERM");
      process.on("SIGINT", onSigint);
      process.on("SIGTERM", onSigterm);
      return () => {
        process.off("SIGINT", onSigint);
        process.off("SIGTERM", onSigterm);
      };
    },
  };
}

/** Create the default `CliIo` backed by the current Node process streams and environment. */
export function createDefaultCliIo(): CliIo {
  return {
    stdout: process.stdout,
    stderr: process.stderr,
    stdin: process.stdin,
    isTTY: Boolean(process.stdout.isTTY),
    stdinIsTTY: Boolean(process.stdin.isTTY),
    env: process.env,
    signals: createProcessSignalRegistrar(),
    readStdin: () =>
      readStreamBytes(process.stdin, MAX_SESSION_TRANSFER_BYTES + 1),
  };
}

function stringifyLine(value: unknown): string {
  return `${JSON.stringify(value) ?? "null"}\n`;
}

/** Write one redacted JSON document followed by a newline to `io.stdout`. */
export function writeJson(
  io: CliIo,
  value: unknown,
  knownSecrets?: readonly string[],
): void {
  io.stdout.write(stringifyLine(redactDeep(value, knownSecrets)));
}

/** Write one redacted JSON Lines record to `io.stdout`. */
export function writeJsonl(
  io: CliIo,
  value: unknown,
  knownSecrets?: readonly string[],
): void {
  io.stdout.write(stringifyLine(redactDeep(value, knownSecrets)));
}

/**
 * Write one JSON document to `io.stdout` without redaction. Reserved for
 * successful `kubik session preview` output, where the signed Preview URL must
 * stay usable; every error path still redacts tokens.
 */
export function writeJsonVerbatim(io: CliIo, value: unknown): void {
  io.stdout.write(stringifyLine(value));
}

/**
 * Write one redacted closed error envelope to `io.stderr` as a single JSON line.
 * Returns the envelope so callers can reuse its exit code or fields.
 */
export function writeError(
  io: CliIo,
  errorOrEnvelope: unknown,
  knownSecrets?: readonly string[],
): CliErrorEnvelope {
  const envelope: CliErrorEnvelope = isCliErrorEnvelope(errorOrEnvelope)
    ? toCliError(
        new CliError(
          errorOrEnvelope.error.code,
          errorOrEnvelope.error.message,
          {
            httpStatus: errorOrEnvelope.error.httpStatus,
            retryable: errorOrEnvelope.error.retryable,
            hint: errorOrEnvelope.error.hint,
            ...(errorOrEnvelope.error.details !== undefined
              ? { details: errorOrEnvelope.error.details }
              : {}),
          },
        ),
        knownSecrets,
      )
    : toCliError(errorOrEnvelope, knownSecrets);

  io.stderr.write(stringifyLine(envelope));
  return envelope;
}

/** Render a closed error envelope as compact human-readable stderr lines (redacted). */
export function formatCliErrorForHuman(
  envelope: CliErrorEnvelope,
  knownSecrets?: readonly string[],
): string {
  const { code, message, hint } = envelope.error;
  const lines = [
    `kubik: error ${redactSensitiveText(code, knownSecrets)}: ${redactSensitiveText(message, knownSecrets)}`,
  ];
  if (hint) {
    lines.push(`hint: ${redactSensitiveText(hint, knownSecrets)}`);
  }
  return `${lines.join("\n")}\n`;
}

type CellValue = string | number | boolean | bigint | null | undefined;
type TableCell = CellValue | Record<string, unknown> | readonly unknown[];

function formatCell(value: unknown): string {
  if (value === null || value === undefined) {
    return "-";
  }
  if (typeof value === "string") {
    return value.replace(/\r?\n/g, " ");
  }
  if (
    typeof value === "number" ||
    typeof value === "boolean" ||
    typeof value === "bigint"
  ) {
    return String(value);
  }
  return JSON.stringify(value) ?? "-";
}

export function formatTable(
  headers: readonly string[],
  rows: ReadonlyArray<ReadonlyArray<TableCell>>,
  knownSecrets?: readonly string[],
): string;
export function formatTable(
  rows: ReadonlyArray<Record<string, unknown>>,
  headers?: readonly string[],
  knownSecrets?: readonly string[],
): string;
export function formatTable(
  first: readonly string[] | ReadonlyArray<Record<string, unknown>>,
  second?: ReadonlyArray<ReadonlyArray<unknown>> | readonly string[],
  third?: readonly string[],
): string {
  let headers: string[];
  let rawRows: unknown[][];
  let knownSecrets: readonly string[] | undefined;

  if (Array.isArray(first) && first.every((item) => typeof item === "string")) {
    headers = [...first];
    rawRows = (
      (second as ReadonlyArray<ReadonlyArray<unknown>> | undefined) ?? []
    ).map((row) => [...row]);
    knownSecrets = third;
  } else {
    const objectRows = first as ReadonlyArray<Record<string, unknown>>;
    const explicitHeaders = second as readonly string[] | undefined;
    headers = explicitHeaders
      ? [...explicitHeaders]
      : objectRows.length > 0
        ? Object.keys(objectRows[0])
        : [];
    rawRows = objectRows.map((row) => headers.map((h) => row[h]));
    knownSecrets = third;
  }

  if (headers.length === 0) {
    return "";
  }

  const textRows = rawRows.map((row) =>
    headers.map((_, index) =>
      redactSensitiveText(formatCell(row[index]), knownSecrets),
    ),
  );
  const headerCells = headers.map((h) => redactSensitiveText(h, knownSecrets));
  const widths = headerCells.map((h, col) =>
    Math.max(h.length, ...textRows.map((row) => (row[col] ?? "").length)),
  );

  const renderRow = (cells: readonly string[]): string =>
    cells
      .map((cell, col) => cell.padEnd(widths[col] ?? 0))
      .join("  ")
      .trimEnd();

  return [renderRow(headerCells), ...textRows.map(renderRow)].join("\n") + "\n";
}

/** Render aligned `key: value` lines for human output (never emits em dashes). */
export function formatKeyValue(
  entries: Record<string, unknown> | ReadonlyArray<readonly [string, unknown]>,
  knownSecrets?: readonly string[],
): string {
  const pairs: Array<[string, string]> = Array.isArray(entries)
    ? entries.map(([k, v]) => [
        k,
        redactSensitiveText(formatCell(v), knownSecrets),
      ])
    : Object.entries(entries as Record<string, unknown>).map(([k, v]) => [
        k,
        redactSensitiveText(formatCell(v), knownSecrets),
      ]);

  if (pairs.length === 0) {
    return "";
  }
  const keyWidth = Math.max(...pairs.map(([k]) => k.length));
  return pairs.map(([k, v]) => `${k.padEnd(keyWidth)}: ${v}`).join("\n") + "\n";
}

/** Format a millisecond duration compactly (for example `842ms`, `1.24s`, `2m 5s`). */
export function formatDurationMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms) || ms < 0) {
    return "-";
  }
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  if (ms < 60_000) {
    const seconds = (ms / 1000).toFixed(2).replace(/\.?0+$/, "");
    return `${seconds}s`;
  }
  const totalSeconds = Math.round(ms / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m ${seconds}s`;
}

/** Format a USD cost or hourly price with enough precision for micro-costs. */
export function formatUsd(amount: number | null | undefined): string {
  if (
    amount === null ||
    amount === undefined ||
    !Number.isFinite(amount) ||
    amount < 0
  ) {
    return "-";
  }
  if (amount === 0) {
    return "$0.00";
  }
  if (amount < 0.01) {
    return `$${amount.toFixed(6)}`;
  }
  if (amount < 1) {
    return `$${amount.toFixed(4)}`;
  }
  return `$${amount.toFixed(2)}`;
}

/** Format an epoch-millisecond timestamp as ISO 8601, or `-` when unset. */
export function formatEpochMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined || !Number.isFinite(ms)) {
    return "-";
  }
  return new Date(ms).toISOString();
}
