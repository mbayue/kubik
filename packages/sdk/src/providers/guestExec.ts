import {
  assertRemoteByteCountWithinLimit,
  ProviderAdapterError,
  type DetachedPollResult,
  type ProviderId,
} from "./adapter.js";
import {
  assertSafeSandboxPath,
  createTarGz,
  extractTarGz,
  shellQuote,
} from "./archive.js";
import {
  base64ToUint8Array,
  decodeUtf8BoundarySafe,
  uint8ArrayToBase64,
} from "./utf8.js";

/**
 * Shared guest-shell execution module for Provider adapters.
 *
 * Every Provider that drives a POSIX shell inside a remote sandbox runs the
 * same three subsystems, so each lives here once: recording a command in a
 * PID-file process group so it can be killed, running detached jobs whose
 * stdout/stderr/exit land in files under `/tmp`, and moving directories in
 * and out of the guest as sanitized tar.gz archives. The module is a pure
 * script builder plus parser pair per subsystem: no Provider SDK, no network,
 * no filesystem access of its own.
 */

const guestExecEncoder = new TextEncoder();

/** Provider display name for error messages ("boxd" becomes "Boxd"). */
function providerDisplayName(providerId: ProviderId): string {
  const name = String(providerId);
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** Run one guest command through a Provider exec channel. */
export type GuestCommand = (
  command: string,
  opts: { timeoutSeconds: number },
) => Promise<{ exitCode: number; stdout: string; stderr: string }>;

// ---------------------------------------------------------------------------
// Shell fragments shared by the log-slice and detached-job poll scripts.
// ---------------------------------------------------------------------------

/**
 * File size that falls back from GNU stat to wc on BusyBox guests. `file` is
 * an untrusted-free shell word such as `$d/out`, embedded unquoted-variable
 * safe in double quotes.
 */
function busyBoxSafeSizeProbe(file: string): string {
  return `stat -c %s -- "${file}" 2>/dev/null || wc -c < "${file}" | tr -d ' '`;
}

/**
 * Byte slice that falls back from GNU `dd` flags to the POSIX `tail -c` /
 * `head -c` pair, base64-encoded without line breaks. `file` is a shell word
 * such as `$d/out`, kept expandable inside double quotes.
 */
function busyBoxSafeByteSlice(
  file: string,
  offset: number,
  maxBytes: number,
): string {
  return `{ dd iflag=skip_bytes,count_bytes skip=${offset} count=${maxBytes} bs=65536 status=none < "${file}" 2>/dev/null || tail -c +${offset + 1} "${file}" 2>/dev/null | head -c ${maxBytes}; } | base64 2>/dev/null | tr -d '\\r\\n'`;
}

/**
 * Two-line probe for one output stream: total size plus a bounded base64
 * slice starting at `offset`, both empty when the file does not exist.
 */
function boundedStreamProbe(
  varPrefix: "o" | "e",
  file: string,
  offset: number,
  maxBytes: number,
): string[] {
  return [
    `${varPrefix}sz=0; ${varPrefix}b64=""`,
    `if [ -f "${file}" ]; then ${varPrefix}sz=$(${busyBoxSafeSizeProbe(file)}); ${varPrefix}b64=$(${busyBoxSafeByteSlice(file, offset, maxBytes)}); fi`,
  ];
}

/**
 * Decodes one `OUT <size> <base64>` line, failing closed through `fail` on a
 * missing line, a non-numeric or out-of-range size, or an empty slice while
 * unread bytes remain (a probe that silently failed).
 */
function parseStreamSliceLine(
  line: string | undefined,
  prefix: "OUT " | "ERR ",
  offset: number,
  fail: (detail: string) => Error,
): { totalBytes: number; bytes: Uint8Array } {
  if (!line) {
    throw fail(`Missing ${prefix.trim()} line in detached log poll output`);
  }
  const match = new RegExp(`^${prefix.trim()}\\s+(\\d+)\\s*(.*)$`).exec(line);
  if (!match) {
    throw fail(`Invalid byte count in detached log poll ${prefix.trim()} line`);
  }
  const totalBytes = Number.parseInt(match[1], 10);
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
    throw fail(
      `Out-of-range byte count in detached log poll ${prefix.trim()} line`,
    );
  }
  const bytes = match[2].trim()
    ? base64ToUint8Array(match[2].trim())
    : new Uint8Array(0);
  if (totalBytes > offset && bytes.length === 0) {
    throw fail(
      `Detached log slice returned 0 bytes with ${totalBytes - offset} unread bytes on ${prefix.trim()}`,
    );
  }
  return { totalBytes, bytes };
}

// ---------------------------------------------------------------------------
// Process-group lifecycle.
// ---------------------------------------------------------------------------

/** Shared prefix of the remote process-group PID file path. */
const PGID_FILE_PREFIX = "/tmp/.kubik-pgid-";

/** Derives the remote process-group PID file path for a session or exec token. */
export function guestPgidFile(token: string): string {
  const safeToken = token.replace(/[^a-zA-Z0-9_-]/g, "");
  return `${PGID_FILE_PREFIX}${safeToken}`;
}

/**
 * Wraps `command` so the remote POSIX shell records the process-group leader
 * PID into `pgidFile` before running it, removes the file on normal exit, and
 * propagates the command's exact exit code.
 *
 * Both branches record the PID of the very shell that runs the command, so no
 * intermediate child sits between the PID file and the executed command. When
 * `setsid --wait` is available the recorded shell is also a session and process
 * group leader and stays alive until the command finishes; plain `setsid`
 * would fork and exit immediately if called by a process group leader. Only
 * opt in to the BusyBox fallback via `allowPlainSetsid` when the caller
 * guarantees a non-leader child.
 */
export function wrapWithProcessGroup(
  command: string,
  pgidFile: string,
  allowPlainSetsid = false,
): string {
  const file = shellQuote(pgidFile);
  const runner = `sh -c 'echo $$ > "$1"; __kubik_cmd=$2; shift 2; eval "$__kubik_cmd"' _ "$__kubik_pgid_file" ${shellQuote(command)}`;
  const busyboxBranch = allowPlainSetsid
    ? `elif command -v setsid >/dev/null 2>&1; then\n  ( setsid ${runner} ); __kubik_status=$?\n`
    : "";
  return `(
__kubik_pgid_file=${file}
if command -v setsid >/dev/null 2>&1 && setsid --wait true >/dev/null 2>&1; then
  setsid --wait ${runner}
  __kubik_status=$?
${busyboxBranch}else
  ${runner}
  __kubik_status=$?
fi
rm -f "$__kubik_pgid_file"
exit "$__kubik_status"
)`;
}

/**
 * Builds the bounded TERM-then-KILL teardown for a guest process group. The
 * kill targets are written as `-"$pid" "$pid"` because `/bin/sh` is dash on
 * the images Kubik boots, and dash rejects the `-- -PID` form. The file-based
 * form always removes the PID file, and every signal failure is swallowed so a
 * dead sandbox never masks the original timeout error.
 */
export function buildProcessGroupKillCommand(
  pidOrPidFile: { pid: number } | { pidFile: string },
): string {
  if ("pid" in pidOrPidFile) {
    return buildDetachedPidKillCommand(pidOrPidFile.pid);
  }
  const file = shellQuote(pidOrPidFile.pidFile);
  return [
    `pid=$(cat ${file} 2>/dev/null || true)`,
    `case "$pid" in`,
    `  ''|*[!0-9]*) ;;`,
    `  *)`,
    `    kill -TERM -"$pid" "$pid" 2>/dev/null || true`,
    `    sleep 0.2`,
    `    kill -KILL -"$pid" "$pid" 2>/dev/null || true`,
    `    ;;`,
    `esac`,
    `rm -f ${file}`,
  ].join("\n");
}

/**
 * Cancels a setsid-wrapped job. Run under Bash for its NUL-delimited
 * cmdline reader and support for negative group targets with `kill --`.
 * The wrapper passes the PID file as argv[4]. After verifying that leader,
 * keep its PGID and start time so a retry can reach surviving group members.
 */
export function buildDetachedProcessGroupKillCommand(files: {
  pid: string;
  cancelled: string;
  verifiedGroup: string;
}): string {
  const pidFile = shellQuote(files.pid);
  const verifiedGroup = shellQuote(files.verifiedGroup);
  return [
    `umask 077`,
    `: >> ${shellQuote(files.cancelled)} || exit 1`,
    `read -r p started 2>/dev/null < ${verifiedGroup} || { p=$(cat ${pidFile} 2>/dev/null || true); started=; }`,
    `case "$p" in ''|*[!0-9]*) exit 0;; esac`,
    `[ "$p" -gt 1 ] || exit 0`,
    `if [ -z "$started" ]; then`,
    `  mapfile -d '' -t argv 2>/dev/null < /proc/$p/cmdline || exit 0`,
    `  [ "\${argv[4]}" = ${pidFile} ] || exit 0`,
    `fi`,
    `if [ -z "$started" ] || [ -d "/proc/$p" ]; then`,
    `  stat=$(cat /proc/$p/stat 2>/dev/null) || exit 0`,
    `  stat=\${stat##*) }`,
    `  set -- $stat`,
    `  [ "$3" = "$p" ] && [ "$4" = "$p" ] || exit 0`,
    `  if [ -z "$started" ]; then`,
    `    printf '%s %s\\n' "$p" "\${20}" > ${verifiedGroup} || exit 1`,
    `  else`,
    `    [ "\${20}" = "$started" ] || exit 0`,
    `  fi`,
    `fi`,
    `kill -TERM -- -"$p" 2>/dev/null || true`,
    `sleep 1`,
    `if kill -0 -- -"$p" 2>/dev/null; then`,
    `  kill -KILL -- -"$p" 2>/dev/null || true`,
    `else`,
    `  rm -f ${verifiedGroup}`,
    `fi`,
  ].join("\n");
}

// ---------------------------------------------------------------------------
// Bounded detached log slices (token log directories).
// ---------------------------------------------------------------------------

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

/**
 * Builds a POSIX shell probe that reads at most `maxBytes` per stream via
 * `dd`, with the BusyBox/Alpine `tail -c`/`head -c` fallback.
 */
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
    ...boundedStreamProbe("o", "$d/out", outOff, maxSlice),
    ...boundedStreamProbe("e", "$d/err", errOff, maxSlice),
    `echo "OUT $osz $ob64"`,
    `echo "ERR $esz $eb64"`,
  ].join("\n");
}

export function buildDetachedLogCleanupCommand(logDir: string): string {
  const safeDir = assertSafeSandboxPath(logDir);
  return `rm -rf -- ${shellQuote(safeDir)}`;
}

/** Fail-closed error surface for bounded log slice parsing. */
const boundedSliceFail = (detail: string): Error => new Error(detail);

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

  const outParsed = parseStreamSliceLine(
    outLine,
    "OUT ",
    opts.stdoutOffset,
    boundedSliceFail,
  );
  const errParsed = parseStreamSliceLine(
    errLine,
    "ERR ",
    opts.stderrOffset,
    boundedSliceFail,
  );

  return decodeSlicedStreams(outParsed, errParsed, {
    stdoutOffset: opts.stdoutOffset,
    stderrOffset: opts.stderrOffset,
    cmdExited: opts.cmdExited,
  });
}

/**
 * Turns one parsed stdout/stderr slice into chunks, next offsets and the
 * drained flag, holding back UTF-8 sequences split at the slice boundary.
 */
function decodeSlicedStreams(
  outParsed: { totalBytes: number; bytes: Uint8Array },
  errParsed: { totalBytes: number; bytes: Uint8Array },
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

// ---------------------------------------------------------------------------
// File-backed detached jobs (setsid jobs with pid/out/err/exit files).
// ---------------------------------------------------------------------------

/** Root directory that holds one subdirectory per detached guest job. */
export const GUEST_JOBS_DIR = "/tmp/.kubik-jobs";

/**
 * Builds the script that starts `command` as a detached guest job under
 * `setsid`, records the runner's PID in `<jobDir>/pid`, redirects stdout and
 * stderr into `<jobDir>/out` and `<jobDir>/err`, and writes the command's
 * exit code into `<jobDir>/exit` once it finishes. BusyBox guests whose
 * `setsid` lacks `-f` fall back to a backgrounded plain `setsid`. The script
 * returns the job PID on stdout once the `pid` file has appeared.
 */
export function buildFileBackedDetachedStartScript(opts: {
  jobDir: string;
  command: string;
  cwd?: string;
}): string {
  const safeJobDir = assertSafeSandboxPath(opts.jobDir);
  const cmdB64 = uint8ArrayToBase64(guestExecEncoder.encode(opts.command));
  const cdLine = opts.cwd?.trim()
    ? `cd ${shellQuote(assertSafeSandboxPath(opts.cwd))} && `
    : "";

  const innerRunner = [
    `d=$1`,
    `s=`,
    `trap 's=129' HUP; trap 's=130' INT; trap 's=131' QUIT; trap 's=143' TERM`,
    `echo $$ > "$d/pid.tmp" && mv -f -- "$d/pid.tmp" "$d/pid"`,
    `${cdLine}bash "$d/cmd.sh"`,
    `c=$?`,
    `[ -n "$s" ] && c=$s`,
    `echo "$c" > "$d/exit.tmp" && mv -f -- "$d/exit.tmp" "$d/exit"`,
  ].join("\n");
  const runnerB64 = uint8ArrayToBase64(guestExecEncoder.encode(innerRunner));

  return [
    `set -e`,
    `d=${shellQuote(safeJobDir)}`,
    `mkdir -p -- "$d"`,
    `printf %s ${shellQuote(cmdB64)} | base64 -d > "$d/cmd.sh"`,
    `printf %s ${shellQuote(runnerB64)} | base64 -d > "$d/run.sh"`,
    `cat /proc/sys/kernel/random/boot_id > "$d/boot" 2>/dev/null || echo noboot > "$d/boot"`,
    `if setsid -f true >/dev/null 2>&1; then`,
    `  setsid -f bash "$d/run.sh" "$d" < /dev/null > "$d/out" 2> "$d/err"`,
    `else`,
    `  ( setsid bash "$d/run.sh" "$d" < /dev/null > "$d/out" 2> "$d/err" ) &`,
    `fi`,
    `i=0`,
    `while [ ! -s "$d/pid" ]; do i=$((i+1)); if [ "$i" -gt 40 ]; then echo "job failed to start" >&2; exit 1; fi; sleep 0.05; done`,
    `cat -- "$d/pid"`,
  ].join("\n");
}

/**
 * Reads the job PID out of a detached start script result, failing closed with
 * a 500 infra error when the script exited non-zero or printed no usable PID.
 */
export function parseFileBackedDetachedStartPid(
  providerId: ProviderId,
  res: { exitCode: number; stdout: string; stderr: string },
): number {
  if (res.exitCode !== 0) {
    throw new ProviderAdapterError(
      providerId,
      "infra",
      res.stderr ||
        `${providerDisplayName(providerId)} detached job failed to start`,
      500,
    );
  }
  const rawPid = res.stdout.trim();
  if (!/^[0-9]+$/.test(rawPid)) {
    throw new ProviderAdapterError(
      providerId,
      "infra",
      `Invalid ${providerDisplayName(providerId)} detached PID: ${rawPid}`,
      500,
    );
  }
  const pid = Number.parseInt(rawPid, 10);
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new ProviderAdapterError(
      providerId,
      "infra",
      `Invalid ${providerDisplayName(providerId)} detached PID: ${rawPid}`,
      500,
    );
  }
  return pid;
}

/**
 * Builds the BusyBox-safe poll script for one file-backed job. The job's
 * status (`running`, `exited <code>`, or `missing` once the guest rebooted or
 * the directory is gone) is determined and echoed before any log byte is
 * sliced, so an observed exit guarantees the log files already hold every
 * final byte. Each slice uses GNU `dd iflag=skip_bytes,count_bytes` and falls
 * back to the POSIX `tail -c +N | head -c M` pair.
 */
export function buildFileBackedDetachedPollScript(
  jobDir: string,
  stdoutOffset: number,
  stderrOffset: number,
  maxBytes: number,
): string {
  const safeJobDir = assertSafeSandboxPath(jobDir);
  const outOff = Math.max(0, Math.floor(stdoutOffset));
  const errOff = Math.max(0, Math.floor(stderrOffset));
  const maxSlice = Math.max(1, Math.floor(maxBytes));

  return [
    `d=${shellQuote(safeJobDir)}`,
    `if [ ! -d "$d" ]; then echo "STATUS missing"; exit 0; fi`,
    `st="lost"`,
    `if [ -s "$d/exit" ]; then st="exited $(cat -- "$d/exit")";`,
    `elif [ "$(cat -- "$d/boot" 2>/dev/null)" = "$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || echo noboot)" ] && p=$(cat -- "$d/pid" 2>/dev/null) && [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then st="running";`,
    `elif [ -s "$d/exit" ]; then st="exited $(cat -- "$d/exit")";`,
    `fi`,
    ...boundedStreamProbe("o", "$d/out", outOff, maxSlice),
    ...boundedStreamProbe("e", "$d/err", errOff, maxSlice),
    `echo "STATUS $st"`,
    `echo "OUT $osz $ob64"`,
    `echo "ERR $esz $eb64"`,
  ].join("\n");
}

/**
 * Parses a file-backed detached job poll, failing closed with a 502 infra
 * error on any malformed output: a missing STATUS, OUT or ERR line, a
 * non-numeric or out-of-range byte count, or an empty slice while unread
 * bytes remain (which means the probe silently failed). A job whose STATUS is
 * `missing` or `lost` is reported as lost before any OUT or ERR line is
 * required, matching the poll script's early exit.
 */
export function parseFileBackedDetachedPollOutput(
  providerId: ProviderId,
  rawStdout: string,
  opts: { stdoutOffset: number; stderrOffset: number },
): DetachedPollResult {
  const fail = (detail: string): ProviderAdapterError =>
    new ProviderAdapterError(
      providerId,
      "infra",
      `${providerDisplayName(providerId)} detached poll returned malformed output: ${detail}`,
      502,
    );

  const lines = rawStdout.split(/\r?\n/);
  const statusLine = lines.find((line) => line.startsWith("STATUS "));
  if (!statusLine) throw fail("missing STATUS line");
  // The probe exits right after this line when the job directory is gone, so
  // a lost job is reported before any OUT or ERR line is required.
  const statusBody = statusLine.slice("STATUS ".length).trim();
  if (statusBody === "missing" || statusBody === "lost") {
    return {
      status: "lost",
      stdoutChunk: "",
      stderrChunk: "",
      nextStdoutOffset: opts.stdoutOffset,
      nextStderrOffset: opts.stderrOffset,
    };
  }

  const outLine = lines.find((line) => line.startsWith("OUT "));
  const errLine = lines.find((line) => line.startsWith("ERR "));
  if (!outLine) throw fail("missing OUT line");
  if (!errLine) throw fail("missing ERR line");

  const outMatch = /^OUT\s+([0-9]+)\s*(.*)$/.exec(outLine);
  const errMatch = /^ERR\s+([0-9]+)\s*(.*)$/.exec(errLine);
  if (!outMatch) throw fail(`non-numeric OUT line: ${outLine}`);
  if (!errMatch) throw fail(`non-numeric ERR line: ${errLine}`);

  const totalOutBytes = Number.parseInt(outMatch[1], 10);
  const totalErrBytes = Number.parseInt(errMatch[1], 10);
  if (!Number.isSafeInteger(totalOutBytes) || totalOutBytes < 0) {
    throw fail(`out-of-range OUT byte count: ${outMatch[1]}`);
  }
  if (!Number.isSafeInteger(totalErrBytes) || totalErrBytes < 0) {
    throw fail(`out-of-range ERR byte count: ${errMatch[1]}`);
  }

  const outBytes = outMatch[2].trim()
    ? base64ToUint8Array(outMatch[2].trim())
    : new Uint8Array(0);
  const errBytes = errMatch[2].trim()
    ? base64ToUint8Array(errMatch[2].trim())
    : new Uint8Array(0);

  if (totalOutBytes > opts.stdoutOffset && outBytes.length === 0) {
    throw fail(
      `empty OUT slice with ${totalOutBytes - opts.stdoutOffset} unread bytes`,
    );
  }
  if (totalErrBytes > opts.stderrOffset && errBytes.length === 0) {
    throw fail(
      `empty ERR slice with ${totalErrBytes - opts.stderrOffset} unread bytes`,
    );
  }

  let cmdExited = false;
  let exitCode: number | undefined;
  if (statusBody === "running") {
    cmdExited = false;
  } else {
    const exitedMatch = /^exited\s+(-?\d+)$/.exec(statusBody);
    if (!exitedMatch) {
      throw fail(`unrecognized STATUS line: ${statusLine}`);
    }
    cmdExited = true;
    exitCode = Number.parseInt(exitedMatch[1], 10);
  }

  const decoded = decodeSlicedStreams(
    { totalBytes: totalOutBytes, bytes: outBytes },
    { totalBytes: totalErrBytes, bytes: errBytes },
    {
      stdoutOffset: opts.stdoutOffset,
      stderrOffset: opts.stderrOffset,
      cmdExited,
    },
  );

  const fullyDrained =
    cmdExited &&
    decoded.nextStdoutOffset >= totalOutBytes &&
    decoded.nextStderrOffset >= totalErrBytes;

  return {
    status: fullyDrained ? "exited" : "running",
    ...(fullyDrained ? { exitCode: exitCode ?? 0 } : {}),
    stdoutChunk: decoded.stdoutChunk,
    stderrChunk: decoded.stderrChunk,
    nextStdoutOffset: decoded.nextStdoutOffset,
    nextStderrOffset: decoded.nextStderrOffset,
  };
}

/**
 * Reads the job PID out of a `<token>:<pid>` detached command ref, or null
 * when the ref does not carry a usable positive integer PID.
 */
export function parseDetachedRemotePid(
  remoteCommandRef: string,
): number | null {
  const colonIdx = remoteCommandRef.indexOf(":");
  const pidText = colonIdx > 0 ? remoteCommandRef.slice(colonIdx + 1) : "";
  if (!/^\d+$/.test(pidText)) return null;
  const pid = Number.parseInt(pidText, 10);
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  return pid;
}

/**
 * Bounded TERM-then-KILL teardown for a detached job PID. The bare PID is
 * signalled next to the process group because `/bin/sh` is dash on the images
 * Kubik boots, dash rejects the `-- -PID` form, and a job that is not a
 * process group leader is only reachable by its bare PID.
 */
export function buildDetachedPidKillCommand(pid: number): string {
  if (!Number.isSafeInteger(pid) || pid <= 0) {
    throw new Error(`Invalid detached PID for kill: ${pid}`);
  }
  return `kill -TERM -${pid} ${pid} 2>/dev/null || true; sleep 0.2; kill -KILL -${pid} ${pid} 2>/dev/null || true`;
}

// ---------------------------------------------------------------------------
// Remote tar.gz archive transfer.
// ---------------------------------------------------------------------------

/** Cap on the decompressed archive payload accepted from a caller. */
const DEFAULT_MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
/** Cleanup budget for the temporary remote archive file. */
const ARCHIVE_TEMP_CLEANUP_SECONDS = 15;

function archiveTempPath(): string {
  return `/tmp/kubik-arc-${globalThis.crypto.randomUUID()}.tar.gz`;
}

/**
 * Uploads a sanitized tar.gz archive into a guest directory. The archive is
 * re-packed from validated entries (extractTarGz plus createTarGz) so a
 * hostile payload can never smuggle paths or entry types into the guest,
 * written to a temporary file through `writeBytes`, and unpacked with
 * `mkdir -p && tar -xzf`. The temporary file is always removed, including on
 * failure paths.
 */
export async function uploadGuestArchive(opts: {
  providerId: ProviderId;
  dir: string;
  tarGzBytes: Uint8Array;
  /** Cap on the decompressed archive payload. */
  maxArchiveBytes?: number;
  /** Writes the sanitized archive bytes to a guest path. */
  writeBytes: (path: string, bytes: Uint8Array) => Promise<void>;
  /** Runs a guest command, returning its exit code and captured output. */
  exec: GuestCommand;
  /** Exec budget for the unpack command. */
  timeoutSeconds: number;
}): Promise<void> {
  const safeDir = assertSafeSandboxPath(opts.dir);
  const entries = await extractTarGz(
    opts.tarGzBytes,
    opts.maxArchiveBytes ?? DEFAULT_MAX_ARCHIVE_BYTES,
  );
  const sanitizedTarGz = await createTarGz(entries);
  const tmpPath = archiveTempPath();
  try {
    await opts.writeBytes(tmpPath, sanitizedTarGz);
    const unpackRes = await opts.exec(
      `mkdir -p ${shellQuote(safeDir)} && tar -xzf ${shellQuote(tmpPath)} -C ${shellQuote(safeDir)}`,
      { timeoutSeconds: opts.timeoutSeconds },
    );
    if (unpackRes.exitCode !== 0) {
      throw new ProviderAdapterError(
        opts.providerId,
        "setup",
        unpackRes.stderr || `Failed to unpack archive into ${safeDir}`,
        400,
      );
    }
  } finally {
    await opts
      .exec(`rm -f ${shellQuote(tmpPath)}`, {
        timeoutSeconds: ARCHIVE_TEMP_CLEANUP_SECONDS,
      })
      .catch(() => {});
  }
}

/**
 * Packs a guest directory into a tar.gz archive and reads it back. The pack
 * probe's byte count is verified against `maxBytes` before anything is
 * buffered, and the returned bytes are checked again in case the archive grew
 * between the probe and the read. The temporary file is always removed,
 * including on failure paths.
 */
export async function downloadGuestArchive(opts: {
  providerId: ProviderId;
  dir: string;
  maxBytes: number;
  exec: GuestCommand;
  /**
   * Reads the packed archive bytes. `probedBytes` is the size the pack probe
   * reported; `maxBytes` is the enforced limit.
   */
  readBytes: (
    path: string,
    probedBytes: number,
    maxBytes: number,
  ) => Promise<Uint8Array>;
  /** Exec budget for the pack command. */
  timeoutSeconds: number;
}): Promise<Uint8Array> {
  const safeDir = assertSafeSandboxPath(opts.dir);
  const tmpPath = archiveTempPath();
  try {
    const packRes = await opts.exec(
      `tar -czf ${shellQuote(tmpPath)} -C ${shellQuote(safeDir)} . && wc -c < ${shellQuote(tmpPath)}`,
      { timeoutSeconds: opts.timeoutSeconds },
    );
    if (packRes.exitCode !== 0) {
      throw new ProviderAdapterError(
        opts.providerId,
        "setup",
        packRes.stderr || `Failed to pack archive from ${safeDir}`,
        404,
      );
    }
    assertRemoteByteCountWithinLimit(
      packRes.stdout,
      opts.maxBytes,
      opts.providerId,
      "Archive",
    );
    const probedBytes = Number.parseInt(packRes.stdout.trim(), 10);
    const bytes = await opts.readBytes(tmpPath, probedBytes, opts.maxBytes);
    if (bytes.byteLength > opts.maxBytes) {
      throw new ProviderAdapterError(
        opts.providerId,
        "setup",
        `Archive exceeds ${opts.maxBytes} bytes limit`,
        413,
      );
    }
    return bytes;
  } finally {
    await opts
      .exec(`rm -f ${shellQuote(tmpPath)}`, {
        timeoutSeconds: ARCHIVE_TEMP_CLEANUP_SECONDS,
      })
      .catch(() => {});
  }
}
