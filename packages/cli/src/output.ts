import type { CliEnvMap } from "./config.js";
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
  isTTY: boolean;
  env: CliEnvMap;
  signals?: CliSignalRegistrar;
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
    env: process.env,
    signals: createProcessSignalRegistrar(),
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
