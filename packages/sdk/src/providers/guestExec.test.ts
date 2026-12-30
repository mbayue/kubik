// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import { ProviderAdapterError } from "./adapter.js";
import { createTarGz, extractTarGz } from "./archive.js";
import {
  buildBoundedLogSlicePollCommand,
  buildDetachedLogCleanupCommand,
  buildDetachedPidKillCommand,
  buildDetachedProcessGroupKillCommand,
  buildFileBackedDetachedPollScript,
  buildFileBackedDetachedStartScript,
  buildProcessGroupKillCommand,
  detachedLogDirForToken,
  downloadGuestArchive,
  GUEST_JOBS_DIR,
  guestPgidFile,
  parseBoundedLogSliceOutput,
  parseDetachedRemotePid,
  parseFileBackedDetachedPollOutput,
  parseFileBackedDetachedStartPid,
  sanitizeDetachedLogToken,
  uploadGuestArchive,
  wrapDetachedCommandWithLogFiles,
  wrapWithProcessGroup,
} from "./guestExec.js";

const encoder = new TextEncoder();

function b64(text: string): string {
  return Buffer.from(text, "utf8").toString("base64");
}

function bytesOf(text: string): Uint8Array {
  return encoder.encode(text);
}

describe("guest process-group wrapper", () => {
  it("records the PID file, stays BusyBox-off by default and clears positional parameters", () => {
    const wrapped = wrapWithProcessGroup(
      'echo "$@" hi',
      "/tmp/.kubik-pgid-test",
    );
    expect(wrapped).toContain("/tmp/.kubik-pgid-test");
    expect(wrapped).toContain("setsid --wait");
    expect(wrapped).toContain("shift 2; eval");
    expect(wrapped).not.toContain("elif command -v setsid");

    const busybox = wrapWithProcessGroup(
      "echo hi",
      "/tmp/.kubik-pgid-test",
      true,
    );
    expect(busybox).toContain("elif command -v setsid");
    expect(busybox).toContain("( setsid ");
  });

  it("derives the shared PID file path from a token", () => {
    expect(guestPgidFile("kubik-abc_1")).toBe("/tmp/.kubik-pgid-kubik-abc_1");
  });
});

describe("dash-safe process-group kill commands", () => {
  it("signals the PID-based group without the dash-rejected `-- -` form", () => {
    const byFile = buildProcessGroupKillCommand({ pid: 4242 });
    const byHelper = buildDetachedPidKillCommand(4242);
    expect(byFile).toBe(byHelper);
    expect(byFile).toBe(
      "kill -TERM -4242 4242 2>/dev/null || true; sleep 0.2; kill -KILL -4242 4242 2>/dev/null || true",
    );
    expect(byFile).not.toContain("-- -");
  });

  it("reads the PID file, TERM-then-KILLs the group and always removes the file", () => {
    const script = buildProcessGroupKillCommand({
      pidFile: "/tmp/.kubik-pgid-run-1",
    });
    expect(script).toContain(
      `pid=$(cat '/tmp/.kubik-pgid-run-1' 2>/dev/null || true)`,
    );
    expect(script).toContain(`kill -TERM -"$pid" "$pid" 2>/dev/null || true`);
    expect(script).toContain(`kill -KILL -"$pid" "$pid" 2>/dev/null || true`);
    expect(script).toContain(`rm -f '/tmp/.kubik-pgid-run-1'`);
    expect(script).not.toContain("-- -");
  });

  it("parses a detached command ref into its PID or null", () => {
    expect(parseDetachedRemotePid("cmd_abc-123:4242")).toBe(4242);
    expect(parseDetachedRemotePid("cmd:notapid")).toBeNull();
    expect(parseDetachedRemotePid("nocolon")).toBeNull();
    expect(parseDetachedRemotePid(":4242")).toBeNull();
    expect(parseDetachedRemotePid("cmd:0")).toBeNull();
  });
});

it("sends TERM, waits one second and escalates only inside the group liveness guard", () => {
  const script = buildDetachedProcessGroupKillCommand({
    pid: "/tmp/job.pid",
    cancelled: "/tmp/job.cancelled",
    verifiedGroup: "/tmp/job.pgid",
  });
  expect(script).toContain(
    [
      'kill -TERM -- -"$p" 2>/dev/null || true',
      "sleep 1",
      'if kill -0 -- -"$p" 2>/dev/null; then',
      '  kill -KILL -- -"$p" 2>/dev/null || true',
      "else",
    ].join("\n"),
  );
  expect(script.match(/kill -KILL/g)).toHaveLength(1);
  expect(script).toContain("stat=$(cat /proc/$p/stat 2>/dev/null) || exit 0");
});

describe("bounded detached log slices (token log dirs)", () => {
  it("sanitizes tokens and derives a safe log directory", () => {
    const fallback = sanitizeDetachedLogToken("///");
    expect(fallback).toMatch(/^[a-zA-Z0-9_-]{4,48}$/);
    expect(sanitizeDetachedLogToken("job-1/../etc")).toBe("job-1etc");
    expect(detachedLogDirForToken("job-1")).toBe("/tmp/.kubik-logs/job-1");
  });

  it("wraps a command with log file redirection", () => {
    expect(
      wrapDetachedCommandWithLogFiles("echo hi", "/tmp/.kubik-logs/job-1"),
    ).toBe(
      "mkdir -p -- '/tmp/.kubik-logs/job-1' || exit 1; exec >'/tmp/.kubik-logs/job-1'/out 2>'/tmp/.kubik-logs/job-1'/err; echo hi",
    );
    expect(buildDetachedLogCleanupCommand("/tmp/.kubik-logs/job-1")).toBe(
      "rm -rf -- '/tmp/.kubik-logs/job-1'",
    );
  });

  it("pairs GNU dd flags with the BusyBox tail/head fallback in the poll command", () => {
    const pollCmd = buildBoundedLogSlicePollCommand(
      "/tmp/.kubik-logs/job-1",
      128,
      64,
      262144,
    );
    expect(pollCmd).toContain("dd iflag=skip_bytes,count_bytes skip=128");
    expect(pollCmd).toContain("tail -c +129");
    expect(pollCmd).toContain("dd iflag=skip_bytes,count_bytes skip=64");
    expect(pollCmd).toContain("tail -c +65");
    expect(pollCmd).toContain("head -c 262144");
  });

  it("parses slices fail-closed and holds back split UTF-8 sequences", () => {
    expect(() =>
      parseBoundedLogSliceOutput("", {
        stdoutOffset: 0,
        stderrOffset: 0,
        cmdExited: true,
      }),
    ).toThrow(/Missing OUT line/);
    expect(() =>
      parseBoundedLogSliceOutput("OUT 100 \nERR 0 \n", {
        stdoutOffset: 0,
        stderrOffset: 0,
        cmdExited: false,
      }),
    ).toThrow(/returned 0 bytes with 100 unread bytes/);

    const full = "hi\u{1F680}ok";
    const fullBytes = bytesOf(full);
    const first = parseBoundedLogSliceOutput(
      `OUT ${fullBytes.length} ${b64("hi")}\nERR 0 \n`,
      { stdoutOffset: 0, stderrOffset: 0, cmdExited: false },
    );
    expect(first.stdoutChunk).toBe("hi");
    expect(first.nextStdoutOffset).toBe(2);
    expect(first.fullyDrained).toBe(false);

    const rest = fullBytes.subarray(first.nextStdoutOffset);
    const second = parseBoundedLogSliceOutput(
      `OUT ${fullBytes.length} ${Buffer.from(rest).toString("base64")}\nERR 0 \n`,
      {
        stdoutOffset: first.nextStdoutOffset,
        stderrOffset: 0,
        cmdExited: true,
      },
    );
    expect(second.stdoutChunk).toBe("\u{1F680}ok");
    expect(second.nextStdoutOffset).toBe(fullBytes.length);
    expect(second.fullyDrained).toBe(true);
  });
});

describe("file-backed detached jobs", () => {
  it("starts under setsid -f with a BusyBox fallback and captures the job PID", () => {
    const script = buildFileBackedDetachedStartScript({
      jobDir: `${GUEST_JOBS_DIR}/cmd_1`,
      command: "sleep 20; exit 3",
      cwd: "/tmp/app",
    });
    expect(script).toContain("setsid -f bash");
    expect(script).toContain("( setsid bash");
    expect(script).toContain("setsid -f true");
    expect(script).toContain(`${GUEST_JOBS_DIR}/cmd_1`);
    expect(script).toContain('cat -- "$d/pid"');

    // The runner arrives base64-encoded, so decode it and assert the job
    // contract: PID capture, cwd handling, signal-to-exit mapping.
    const runnerB64 = /base64 -d > "\$d\/run\.sh'?\n?/.test(script)
      ? /printf %s '([^']+)' \| base64 -d > "\$d\/run\.sh"/.exec(script)![1]
      : undefined;
    expect(runnerB64).toBeDefined();
    const runner = Buffer.from(runnerB64!, "base64").toString("utf8");
    expect(runner).toContain("trap 's=143' TERM");
    expect(runner).toContain(
      `echo $$ > "$d/pid.tmp" && mv -f -- "$d/pid.tmp" "$d/pid"`,
    );
    expect(runner).toContain(`cd '/tmp/app' && bash "$d/cmd.sh"`);
    expect(runner).toContain(`[ -n "$s" ] && c=$s`);
    expect(runner).toContain(
      `echo "$c" > "$d/exit.tmp" && mv -f -- "$d/exit.tmp" "$d/exit"`,
    );

    expect(() =>
      buildFileBackedDetachedStartScript({
        jobDir: "/tmp/.kubik-jobs/../etc",
        command: "true",
      }),
    ).toThrow(/Path traversal/);
  });

  it("parses the detached start PID fail-closed with provider attribution", () => {
    expect(
      parseFileBackedDetachedStartPid("boxd", {
        exitCode: 0,
        stdout: "4242\n",
        stderr: "",
      }),
    ).toBe(4242);

    let caught: unknown;
    try {
      parseFileBackedDetachedStartPid("boxd", {
        exitCode: 1,
        stdout: "",
        stderr: "job failed to start",
      });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(ProviderAdapterError);
    expect(caught).toMatchObject({
      providerId: "boxd",
      failureClass: "infra",
      status: 500,
      message: "job failed to start",
    });

    expect(() =>
      parseFileBackedDetachedStartPid("sprites", {
        exitCode: 0,
        stdout: "not-a-pid",
        stderr: "",
      }),
    ).toThrow(/Invalid Sprites detached PID/);

    expect(() =>
      parseFileBackedDetachedStartPid("sprites", {
        exitCode: 0,
        stdout: "42junk",
        stderr: "",
      }),
    ).toThrow(/Invalid Sprites detached PID/);

    expect(() =>
      parseFileBackedDetachedStartPid("sprites", {
        exitCode: 0,
        stdout: "42\nextra-line",
        stderr: "",
      }),
    ).toThrow(/Invalid Sprites detached PID/);
  });

  it("checks STATUS before slicing and pairs GNU dd with the BusyBox fallback", () => {
    const script = buildFileBackedDetachedPollScript(
      `${GUEST_JOBS_DIR}/cmd_1`,
      5,
      0,
      1024,
    );
    // The status decision block runs before any log byte is sliced, and the
    // STATUS line is echoed before the OUT and ERR lines.
    const statusDecisionIdx = script.indexOf(`if [ -s "$d/exit" ]`);
    const statusIdx = script.indexOf('echo "STATUS $st"');
    const outIdx = script.indexOf('echo "OUT $osz $ob64"');
    const sliceIdx = script.indexOf("dd iflag=skip_bytes,count_bytes skip=5");
    expect(statusDecisionIdx).toBeGreaterThan(-1);
    expect(statusIdx).toBeGreaterThan(-1);
    expect(sliceIdx).toBeGreaterThan(statusDecisionIdx);
    expect(outIdx).toBeGreaterThan(statusIdx);
    expect(script).toContain('if [ ! -d "$d" ]; then echo "STATUS missing"');
    const killCheckIdx = script.indexOf('kill -0 "$p"');
    const secondExitCheckIdx = script.indexOf(
      'elif [ -s "$d/exit" ]; then st="exited $(cat -- "$d/exit")";',
      killCheckIdx,
    );
    expect(killCheckIdx).toBeGreaterThan(-1);
    expect(secondExitCheckIdx).toBeGreaterThan(killCheckIdx);
    expect(script).toContain("dd iflag=skip_bytes,count_bytes skip=5");
    expect(script).toContain("tail -c +6");
    expect(script).toContain("| head -c 1024");
  });

  it("reports a running job and advances offsets", () => {
    const poll = parseFileBackedDetachedPollOutput(
      "modal",
      `STATUS running\nOUT 2 ${b64("hi")}\nERR 0 \n`,
      { stdoutOffset: 0, stderrOffset: 0 },
    );
    expect(poll).toEqual({
      status: "running",
      stdoutChunk: "hi",
      stderrChunk: "",
      nextStdoutOffset: 2,
      nextStderrOffset: 0,
    });
  });

  it("reports an exited job once both streams are drained, with its exit code", () => {
    const poll = parseFileBackedDetachedPollOutput(
      "vercel",
      `STATUS exited 3\nOUT 3 ${b64("don")}\nERR 0 \n`,
      { stdoutOffset: 0, stderrOffset: 0 },
    );
    expect(poll).toEqual({
      status: "exited",
      exitCode: 3,
      stdoutChunk: "don",
      stderrChunk: "",
      nextStdoutOffset: 3,
      nextStderrOffset: 0,
    });
  });

  it("maps a missing or lost job to lost before requiring OUT or ERR", () => {
    const opts = { stdoutOffset: 7, stderrOffset: 2 };
    expect(
      parseFileBackedDetachedPollOutput("boxd", "STATUS missing\n", opts),
    ).toEqual({
      status: "lost",
      stdoutChunk: "",
      stderrChunk: "",
      nextStdoutOffset: 7,
      nextStderrOffset: 2,
    });
    expect(
      parseFileBackedDetachedPollOutput("boxd", "STATUS lost\n", opts).status,
    ).toBe("lost");
  });

  it("fails closed with a 502 infra error on malformed poll output", () => {
    const parse = (raw: string) =>
      parseFileBackedDetachedPollOutput("modal", raw, {
        stdoutOffset: 0,
        stderrOffset: 0,
      });
    const expectInfra = (raw: string, message: RegExp) => {
      let caught: unknown;
      try {
        parse(raw);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(ProviderAdapterError);
      expect(caught).toMatchObject({
        providerId: "modal",
        failureClass: "infra",
        status: 502,
      });
      expect((caught as Error).message).toMatch(message);
    };

    expectInfra("OUT 0 \nERR 0 \n", /missing STATUS line/);
    expectInfra("STATUS running\nERR 0 \n", /missing OUT line/);
    expectInfra("STATUS running\nOUT 0 \n", /missing ERR line/);
    expectInfra("STATUS running\nOUT x \nERR 0 \n", /non-numeric OUT/);
    expectInfra("STATUS running\nOUT 0 \nERR xyz \n", /non-numeric ERR/);
    expectInfra(
      "STATUS running\nOUT 99999999999999999999999 \nERR 0 \n",
      /out-of-range OUT byte count/,
    );
    expectInfra(
      "STATUS running\nOUT 12 \nERR 0 \n",
      /empty OUT slice with 12 unread bytes/,
    );
    expectInfra(
      "STATUS running\nOUT 0 \nERR 12 \n",
      /empty ERR slice with 12 unread bytes/,
    );
    expectInfra("STATUS bogus\nOUT 0 \nERR 0 \n", /unrecognized STATUS line/);
    expectInfra(
      "STATUS exited 0junk\nOUT 0 \nERR 0 \n",
      /unrecognized STATUS line/,
    );
  });
});

describe("remote tar.gz archive transfer", () => {
  const archive = async () =>
    await createTarGz([
      { path: "nested/a.txt", bytes: bytesOf("archive body") },
    ]);

  type ExecCall = { command: string; opts: { timeoutSeconds: number } };

  function recordingExec(result: {
    exitCode?: number;
    stdout?: string;
    stderr?: string;
  }) {
    const calls: ExecCall[] = [];
    const exec = vi.fn(
      async (command: string, opts: { timeoutSeconds: number }) => {
        calls.push({ command, opts });
        return {
          exitCode: result.exitCode ?? 0,
          stdout: result.stdout ?? "",
          stderr: result.stderr ?? "",
        };
      },
    );
    return { exec, calls };
  }

  it("sanitizes the archive, unpacks it and always removes the temp file on success", async () => {
    const { exec, calls } = recordingExec({});
    const writeBytes = vi.fn(
      async (_path: string, _bytes: Uint8Array): Promise<void> => {},
    );
    await uploadGuestArchive({
      providerId: "modal",
      dir: "/tmp/site",
      tarGzBytes: await archive(),
      writeBytes,
      exec,
      timeoutSeconds: 60,
    });

    const [tmpPath, written] = writeBytes.mock.calls[0];
    expect(tmpPath).toMatch(/^\/tmp\/kubik-arc-[a-f0-9-]+\.tar\.gz$/);
    // The payload is re-packed from validated entries, not passed through.
    expect(await extractTarGz(written, 1024 * 1024)).toEqual(
      await extractTarGz(await archive(), 1024 * 1024),
    );
    expect(calls[0].command).toMatch(
      /^mkdir -p '\/tmp\/site' && tar -xzf '\/tmp\/kubik-arc-/,
    );
    expect(calls[0].command.endsWith(`' -C '/tmp/site'`)).toBe(true);
    expect(calls[0].opts.timeoutSeconds).toBe(60);
    expect(calls.at(-1)!.command).toMatch(/^rm -f '\/tmp\/kubik-arc-/);
    expect(calls.at(-1)!.opts.timeoutSeconds).toBe(15);
  });

  it("fails the unpack as a 400 setup error but still removes the temp file", async () => {
    const { exec, calls } = recordingExec({
      exitCode: 2,
      stderr: "tar: corrupt",
    });
    await expect(
      uploadGuestArchive({
        providerId: "sprites",
        dir: "/tmp/site",
        tarGzBytes: await archive(),
        writeBytes: vi.fn(async () => {}),
        exec,
        timeoutSeconds: 120,
      }),
    ).rejects.toMatchObject({
      providerId: "sprites",
      failureClass: "setup",
      status: 400,
      message: "tar: corrupt",
    });
    expect(calls.at(-1)!.command).toMatch(/^rm -f '\/tmp\/kubik-arc-/);
  });

  it("removes the temp file even when the write itself fails", async () => {
    const { exec, calls } = recordingExec({});
    await expect(
      uploadGuestArchive({
        providerId: "boxd",
        dir: "/tmp/site",
        tarGzBytes: await archive(),
        writeBytes: vi.fn(async () => {
          throw new Error("disk full");
        }),
        exec,
        timeoutSeconds: 60,
      }),
    ).rejects.toThrow(/disk full/);
    expect(calls.at(-1)!.command).toMatch(/^rm -f '\/tmp\/kubik-arc-/);
  });

  it("rejects an unsafe target directory before touching the guest", async () => {
    const exec = vi.fn(async () => ({ exitCode: 0, stdout: "", stderr: "" }));
    await expect(
      uploadGuestArchive({
        providerId: "boxd",
        dir: "/tmp/../etc",
        tarGzBytes: await archive(),
        writeBytes: vi.fn(async () => {}),
        exec,
        timeoutSeconds: 60,
      }),
    ).rejects.toThrow(/Path traversal/);
    expect(exec).not.toHaveBeenCalled();
  });

  it("packs, verifies the probe byte count, reads the bytes and removes the temp file", async () => {
    const packed = await archive();
    const { exec, calls } = recordingExec({
      stdout: `${packed.byteLength}\n`,
    });
    const readBytes = vi.fn(
      async (path: string, probedBytes: number, maxBytes: number) => {
        expect(path).toMatch(/^\/tmp\/kubik-arc-/);
        expect(probedBytes).toBe(packed.byteLength);
        expect(maxBytes).toBe(1024 * 1024);
        return packed;
      },
    );

    const downloaded = await downloadGuestArchive({
      providerId: "vercel",
      dir: "/tmp/site",
      maxBytes: 1024 * 1024,
      exec,
      readBytes,
      timeoutSeconds: 60,
    });

    expect(downloaded).toEqual(packed);
    expect(calls[0].command).toMatch(
      /^tar -czf '\/tmp\/kubik-arc-.*' -C '\/tmp\/site' \. && wc -c < /,
    );
    expect(calls[0].opts.timeoutSeconds).toBe(60);
    expect(readBytes).toHaveBeenCalledTimes(1);
    expect(calls.at(-1)!.command).toMatch(/^rm -f '\/tmp\/kubik-arc-/);
  });

  it("refuses an oversized archive before reading any bytes and still cleans up", async () => {
    const { exec, calls } = recordingExec({ stdout: "2048\n" });
    const readBytes = vi.fn(async () => new Uint8Array());
    await expect(
      downloadGuestArchive({
        providerId: "modal",
        dir: "/tmp/site",
        maxBytes: 1024,
        exec,
        readBytes,
        timeoutSeconds: 60,
      }),
    ).rejects.toMatchObject({
      providerId: "modal",
      failureClass: "setup",
      status: 413,
    });
    expect(readBytes).not.toHaveBeenCalled();
    expect(calls.at(-1)!.command).toMatch(/^rm -f '\/tmp\/kubik-arc-/);
  });

  it("fails a broken pack as a 404 setup error and still cleans up", async () => {
    const { exec, calls } = recordingExec({
      exitCode: 2,
      stderr: "tar: unreadable",
    });
    await expect(
      downloadGuestArchive({
        providerId: "sprites",
        dir: "/tmp/site",
        maxBytes: 1024,
        exec,
        readBytes: vi.fn(async () => new Uint8Array()),
        timeoutSeconds: 120,
      }),
    ).rejects.toMatchObject({
      providerId: "sprites",
      failureClass: "setup",
      status: 404,
      message: "tar: unreadable",
    });
    expect(calls.at(-1)!.command).toMatch(/^rm -f '\/tmp\/kubik-arc-/);
  });

  it("re-checks the returned size when the archive grew after the probe", async () => {
    const { exec, calls } = recordingExec({ stdout: "512\n" });
    await expect(
      downloadGuestArchive({
        providerId: "boxd",
        dir: "/tmp/site",
        maxBytes: 1024,
        exec,
        readBytes: vi.fn(async () => new Uint8Array(2048)),
        timeoutSeconds: 60,
      }),
    ).rejects.toMatchObject({
      providerId: "boxd",
      failureClass: "setup",
      status: 413,
      message: "Archive exceeds 1024 bytes limit",
    });
    expect(calls.at(-1)!.command).toMatch(/^rm -f '\/tmp\/kubik-arc-/);
  });
});
