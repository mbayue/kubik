import { assertSafeSandboxPath, shellQuote } from "./archive.js";
import { base64ToUint8Array, decodeUtf8BoundarySafe } from "./utf8.js";

const DETACHED_LOG_ROOT = "/tmp/.kubik-logs";

/** Sanitizes a detached log token and guarantees a non-empty collision-safe identifier. */
export function sanitizeDetachedLogToken(rawToken?: string): string {
  const cleaned = (rawToken ?? "").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 48);
  if (cleaned.length >= 4) return cleaned;
  const fallback = globalThis.crypto
    .randomUUID()
    .replace(/-/g, "")
    .slice(0, 12);
  return cleaned ? `${cleaned}-${fallback}` : fallback;
}

export function detachedLogDirForToken(token: string): string {
  const safeToken = sanitizeDetachedLogToken(token);
  return assertSafeSandboxPath(`${DETACHED_LOG_ROOT}/${safeToken}`);
}

/**
 * Redirects a detached command's stdout and stderr into guest log files so
 * poll ticks can slice bounded windows via `dd` instead of fetching full logs.
 */
export function wrapDetachedCommandWithLogFiles(
  command: string,
  logDir: string,
): string {
  const safeDir = assertSafeSandboxPath(logDir);
  const quoted = shellQuote(safeDir);
  return `mkdir -p -- ${quoted} || exit 1; exec >${quoted}/out 2>${quoted}/err; ${command}`;
}

/** Builds a POSIX shell probe that reads at most `maxBytes` per stream via `dd` (with BusyBox/Alpine `tail`/`head` fallback). */
export function buildBoundedLogSlicePollCommand(
  logDir: string,
  stdoutOffset: number,
  stderrOffset: number,
  maxBytes: number,
): string {
  const safeDir = assertSafeSandboxPath(logDir);
  const outOff = Math.max(0, Math.floor(stdoutOffset));
  const errOff = Math.max(0, Math.floor(stderrOffset));
  const maxSlice = Math.max(1, Math.floor(maxBytes));

  return [
    `d=${shellQuote(safeDir)}`,
    `osz=0; ob64=""`,
    `if [ -f "$d/out" ]; then osz=$(stat -c %s -- "$d/out" 2>/dev/null || wc -c < "$d/out" | tr -d ' '); ob64=$({ dd iflag=skip_bytes,count_bytes skip=${outOff} count=${maxSlice} bs=65536 status=none < "$d/out" 2>/dev/null || tail -c +${outOff + 1} "$d/out" 2>/dev/null | head -c ${maxSlice}; } | base64 2>/dev/null | tr -d '\\r\\n'); fi`,
    `esz=0; eb64=""`,
    `if [ -f "$d/err" ]; then esz=$(stat -c %s -- "$d/err" 2>/dev/null || wc -c < "$d/err" | tr -d ' '); eb64=$({ dd iflag=skip_bytes,count_bytes skip=${errOff} count=${maxSlice} bs=65536 status=none < "$d/err" 2>/dev/null || tail -c +${errOff + 1} "$d/err" 2>/dev/null | head -c ${maxSlice}; } | base64 2>/dev/null | tr -d '\\r\\n'); fi`,
    `echo "OUT $osz $ob64"`,
    `echo "ERR $esz $eb64"`,
  ].join("\n");
}

export function buildDetachedLogCleanupCommand(logDir: string): string {
  const safeDir = assertSafeSandboxPath(logDir);
  return `rm -rf -- ${shellQuote(safeDir)}`;
}

function parseStreamLine(
  line: string | undefined,
  prefix: "OUT " | "ERR ",
  offset: number,
): { totalBytes: number; bytes: Uint8Array } {
  if (!line) {
    throw new Error(
      `Missing ${prefix.trim()} line in detached log poll output`,
    );
  }
  const body = line.slice(prefix.length).trim();
  const firstSpace = body.indexOf(" ");
  const sizeStr = firstSpace === -1 ? body : body.slice(0, firstSpace);
  const b64 = firstSpace === -1 ? "" : body.slice(firstSpace + 1).trim();
  if (!/^\d+$/.test(sizeStr)) {
    throw new Error(
      `Invalid byte count in detached log poll ${prefix.trim()} line`,
    );
  }
  const totalBytes = Number.parseInt(sizeStr, 10);
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
    throw new Error(
      `Out-of-range byte count in detached log poll ${prefix.trim()} line`,
    );
  }
  const bytes = b64 ? base64ToUint8Array(b64) : new Uint8Array(0);
  if (totalBytes > offset && bytes.length === 0) {
    throw new Error(
      `Detached log slice returned 0 bytes with ${totalBytes - offset} unread bytes on ${prefix.trim()}`,
    );
  }
  return { totalBytes, bytes };
}

export function parseBoundedLogSliceOutput(
  rawStdout: string,
  opts: {
    stdoutOffset: number;
    stderrOffset: number;
    cmdExited: boolean;
  },
): {
  stdoutChunk: string;
  stderrChunk: string;
  nextStdoutOffset: number;
  nextStderrOffset: number;
  fullyDrained: boolean;
} {
  const lines = rawStdout.split(/\r?\n/);
  const outLine = lines.find((line) => line.startsWith("OUT "));
  const errLine = lines.find((line) => line.startsWith("ERR "));

  const outParsed = parseStreamLine(outLine, "OUT ", opts.stdoutOffset);
  const errParsed = parseStreamLine(errLine, "ERR ", opts.stderrOffset);

  const hasMoreOut =
    opts.stdoutOffset + outParsed.bytes.length < outParsed.totalBytes;
  const hasMoreErr =
    opts.stderrOffset + errParsed.bytes.length < errParsed.totalBytes;

  const outDecoded = decodeUtf8BoundarySafe(
    outParsed.bytes,
    opts.cmdExited && !hasMoreOut,
  );
  const errDecoded = decodeUtf8BoundarySafe(
    errParsed.bytes,
    opts.cmdExited && !hasMoreErr,
  );

  const nextStdoutOffset = opts.stdoutOffset + outDecoded.consumedBytes;
  const nextStderrOffset = opts.stderrOffset + errDecoded.consumedBytes;
  const fullyDrained =
    opts.cmdExited &&
    nextStdoutOffset >= outParsed.totalBytes &&
    nextStderrOffset >= errParsed.totalBytes;

  return {
    stdoutChunk: outDecoded.text,
    stderrChunk: errDecoded.text,
    nextStdoutOffset,
    nextStderrOffset,
    fullyDrained,
  };
}
