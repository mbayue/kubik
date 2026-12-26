import {
  assertRemoteByteCountWithinLimit,
  assertRemoteRegularFileProbeWithinLimit,
  buildRemoteRegularFileSizeProbeCommand,
  MAX_SESSION_TRANSFER_BYTES,
  ProviderAdapterError,
  type ExecResult,
  type SessionSandboxHandle,
} from "./adapter.js";
import {
  assertSafeSandboxPath,
  createTarGz,
  extractTarGz,
  shellQuote,
} from "./archive.js";
import {
  buildBoundedLogSlicePollCommand,
  buildDetachedLogCleanupCommand,
  detachedLogDirForToken,
  parseBoundedLogSliceOutput,
  sanitizeDetachedLogToken,
  wrapDetachedCommandWithLogFiles,
} from "./detachedLogs.js";
import { base64ToUint8Array, uint8ArrayToBase64 } from "./utf8.js";

type Guest = (script: string, timeoutSeconds?: number) => Promise<ExecResult>;

function probeFailure() {
  return new ProviderAdapterError(
    "docker",
    "infra",
    "Invalid Docker guest probe",
    502,
  );
}

export function killGroupScript(file: string): string {
  const quoted = shellQuote(file);
  return `i=0
while [ "$i" -lt 10 ]; do
  [ -s ${quoted} ] && break
  i=$((i + 1))
  sleep 0.05
done
pid=$(cat ${quoted} 2>/dev/null || true)
case "$pid" in
  ''|*[!0-9]*) ;;
  *)
    if [ "$pid" -gt 1 ]; then
      kill -TERM -- -"$pid" 2>/dev/null || kill -TERM -"$pid" 2>/dev/null || kill -TERM "$pid" 2>/dev/null || true
      sleep 0.2
      kill -KILL -- -"$pid" 2>/dev/null || kill -KILL -"$pid" 2>/dev/null || kill -KILL "$pid" 2>/dev/null || true
    fi
    ;;
esac
rm -f -- ${quoted}`;
}

function logDir(ref: string) {
  if (!/^[a-zA-Z0-9_-]{4,48}$/.test(ref)) throw probeFailure();
  return detachedLogDirForToken(ref);
}

function assertLimit(count: number, limit = MAX_SESSION_TRANSFER_BYTES) {
  if (
    !Number.isSafeInteger(limit) ||
    limit < 0 ||
    count > Math.min(limit, MAX_SESSION_TRANSFER_BYTES)
  ) {
    throw new ProviderAdapterError(
      "docker",
      "setup",
      "Docker transfer exceeds size limit",
      413,
    );
  }
}

export function dockerGuestOperations(
  guest: Guest,
): Pick<
  SessionSandboxHandle,
  | "startDetached"
  | "pollDetached"
  | "killDetached"
  | "writeFile"
  | "readFile"
  | "uploadArchive"
  | "downloadArchive"
> {
  async function writeFile(path: string, bytes: Uint8Array) {
    assertLimit(bytes.length);
    const safe = assertSafeSandboxPath(path);
    const parent = safe.slice(0, safe.lastIndexOf("/")) || "/";
    const target = shellQuote(safe);
    await guest(
      `umask 077; mkdir -p -- ${shellQuote(parent)} && : > ${target}`,
    );
    // Keep each encoded chunk below Linux's per-argument limit.
    const step = 72 * 1024;
    for (let i = 0; i < bytes.length; i += step) {
      const data = uint8ArrayToBase64(bytes.subarray(i, i + step));
      await guest(`printf %s '${data}' | base64 -d >> ${target}`);
    }
  }

  async function download(quoted: string, limit: number, expected: string) {
    // Bound the actual transfer as well as the probe in case the file grows.
    const script = `head -c ${limit + 1} < ${quoted} | base64`;
    const { stdout } = await guest(
      `bash -o pipefail -c ${shellQuote(script)}`,
      60,
    );
    const bytes = base64ToUint8Array(stdout);
    assertLimit(bytes.length, limit);
    if (
      bytes.length !== Number(expected) ||
      uint8ArrayToBase64(bytes) !== stdout.replace(/\s/g, "")
    )
      throw probeFailure();
    return bytes;
  }

  async function killDetached(ref: string) {
    const dir = logDir(ref);
    try {
      await guest(killGroupScript(`${dir}/pid`), 5);
    } finally {
      await guest(buildDetachedLogCleanupCommand(dir)).catch(() => {});
    }
  }

  return {
    async startDetached(command, opts) {
      const ref = sanitizeDetachedLogToken(opts?.cmdId);
      const dir = logDir(ref);
      const cd = opts?.cwd?.trim()
        ? `cd ${shellQuote(assertSafeSandboxPath(opts.cwd))} && `
        : "";
      const runner = wrapDetachedCommandWithLogFiles(
        `
d=${shellQuote(dir)}
echo $$ > "$d/pid.tmp" && mv "$d/pid.tmp" "$d/pid" || exit 1
${cd}bash -c ${shellQuote(command)}
code=$?
echo "$code" > "$d/exit.tmp" && mv "$d/exit.tmp" "$d/exit"`,
        dir,
      );
      const script = `set -e
d=${shellQuote(dir)}
mkdir -p -- "$d"
setsid sh -c ${shellQuote(runner)} </dev/null >/dev/null 2>&1 &
i=0
until [ -s "$d/pid" ]; do i=$((i+1)); [ "$i" -le 40 ] || exit 1; sleep 0.05; done
cat "$d/pid"`;
      try {
        const { stdout } = await guest(script, 30);
        const pid = Number(stdout.trim());
        if (!Number.isSafeInteger(pid) || pid <= 1) throw probeFailure();
        return { remoteCommandRef: ref, pid };
      } catch (error) {
        await killDetached(ref).catch(() => {});
        throw error;
      }
    },
    async pollDetached(ref, opts) {
      const dir = logDir(ref);
      const { stdoutOffset, stderrOffset, maxBytes } = opts;
      const statusScript = `d=${shellQuote(dir)}
if [ -s "$d/exit" ]; then cat "$d/exit"
elif [ ! -d "$d" ]; then echo lost
elif ! pid=$(cat "$d/pid"); then exit 1
elif kill -0 "$pid" 2>/dev/null; then echo running
elif [ -s "$d/exit" ]; then cat "$d/exit"
else echo lost; fi`;
      try {
        const status = (await guest(statusScript)).stdout.trim();
        if (status === "lost")
          return {
            status,
            stdoutChunk: "",
            stderrChunk: "",
            nextStdoutOffset: stdoutOffset,
            nextStderrOffset: stderrOffset,
          };
        const exited = /^\d{1,3}$/.test(status) && Number(status) <= 255;
        if (!exited && status !== "running") throw probeFailure();
        const slice = await guest(
          buildBoundedLogSlicePollCommand(
            dir,
            stdoutOffset,
            stderrOffset,
            maxBytes,
          ),
        );
        const { fullyDrained, ...logs } = parseBoundedLogSliceOutput(
          slice.stdout,
          { stdoutOffset, stderrOffset, cmdExited: exited },
        );
        return fullyDrained
          ? { ...logs, status: "exited", exitCode: Number(status) }
          : { ...logs, status: "running" };
      } catch {
        throw probeFailure();
      }
    },
    killDetached,
    writeFile,
    async readFile(path, maxBytes) {
      const limit = Math.min(MAX_SESSION_TRANSFER_BYTES, maxBytes);
      assertLimit(0, limit);
      const target = shellQuote(assertSafeSandboxPath(path));
      const probe = await guest(buildRemoteRegularFileSizeProbeCommand(target));
      assertRemoteRegularFileProbeWithinLimit(probe, limit, "docker");
      if (probe.stdout.trim() === "MISSING")
        throw new ProviderAdapterError(
          "docker",
          "command",
          "Remote file not found",
          404,
        );
      return download(target, limit, probe.stdout);
    },
    async uploadArchive(dir, bytes) {
      assertLimit(bytes.length);
      const target = shellQuote(assertSafeSandboxPath(dir));
      const sanitized = await createTarGz(
        await extractTarGz(bytes, 64 * 1024 * 1024),
      );
      const tmp = `/tmp/kubik-${crypto.randomUUID()}.tar.gz`;
      try {
        await writeFile(tmp, sanitized);
        await guest(
          `mkdir -p -- ${target} && tar -xzf ${tmp} -C ${target}`,
          60,
        );
      } finally {
        await guest(`rm -f -- ${tmp}`).catch(() => {});
      }
    },
    async downloadArchive(dir, maxBytes) {
      const limit = Math.min(MAX_SESSION_TRANSFER_BYTES, maxBytes);
      assertLimit(0, limit);
      const source = shellQuote(assertSafeSandboxPath(dir));
      const tmp = `/tmp/kubik-${crypto.randomUUID()}.tar.gz`;
      try {
        const probe = await guest(
          `tar -czf ${tmp} -C ${source} . && wc -c < ${tmp}`,
          60,
        );
        assertRemoteByteCountWithinLimit(
          probe.stdout,
          limit,
          "docker",
          "Archive",
        );
        return await download(tmp, limit, probe.stdout);
      } finally {
        await guest(`rm -f -- ${tmp}`).catch(() => {});
      }
    },
  };
}
