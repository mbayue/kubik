// Run with: npm run smoke:vercel
// (node --env-file=.env.convex --import ./scripts/node-ts-resolve.mjs scripts/smoke-vercel.ts)
// @vercel/sandbox needs Node 22.19+ and does not load under Bun.
import {
  ProviderAdapterError,
  type SandboxProviderAdapter,
  type SessionSandboxHandle,
} from "../packages/sdk/src/providers/adapter.js";
import { createVercelAdapter } from "../packages/sdk/src/providers/vercel.js";
import {
  parseMissingSessionTools,
  REQUIRED_SESSION_TOOLS_CHECK_COMMAND,
} from "../packages/sdk/src/routing/engine.js";

const STEP = "[smoke:vercel]";
const SESSION_TTL_SECONDS = 300;

function describeError(error: unknown): string {
  if (error instanceof ProviderAdapterError) {
    return `${error.failureClass} ${error.status ?? "no status"}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

function expectOrThrow(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

/** Create, exec with stderr, close: the same path as the other smoke scripts. */
async function smokeRun(adapter: SandboxProviderAdapter): Promise<void> {
  console.log(`${STEP} Creating real Vercel sandbox (default size)...`);
  const startedAt = Date.now();
  const handle = await adapter.create({
    runId: `smoke-${Date.now()}`,
    attemptNumber: 1,
    timeoutSeconds: 30,
  });
  const bootMs = Date.now() - startedAt;
  console.log(`${STEP} Booted ${handle.nativeId} in ${bootMs}ms`);

  try {
    const result = await handle.exec("uname -sr && echo smoke-stderr >&2", {
      timeoutSeconds: 30,
      onStdout: (chunk) => process.stdout.write(`[stdout] ${chunk}`),
      onStderr: (chunk) => process.stderr.write(`[stderr] ${chunk}`),
    });
    console.log(
      `${STEP} Exec exit=${result.exitCode} duration=${result.durationMs}ms`,
    );
    expectOrThrow(
      result.exitCode === 0 && result.stderr.includes("smoke-stderr"),
      "Unexpected Vercel smoke output",
    );
  } finally {
    await handle.kill();
    console.log(`${STEP} Closed ${handle.nativeId}`);
  }
}

/**
 * A timed-out command leaves a background child holding stdout. The adapter
 * must settle on its own deadline and kill that child instead of waiting.
 */
async function smokeOrphanTimeout(handle: SessionSandboxHandle): Promise<void> {
  const startedAt = Date.now();
  let timeout: ProviderAdapterError | undefined;
  try {
    await handle.exec("sleep 40 & echo orphan-started; sleep 40", {
      timeoutSeconds: 1,
    });
  } catch (error) {
    timeout = error as ProviderAdapterError;
  }
  const elapsedMs = Date.now() - startedAt;
  expectOrThrow(
    timeout?.failureClass === "command" && timeout.status === 408,
    `Expected a 408 command timeout, got ${describeError(timeout ?? "no error")}`,
  );
  console.log(
    `${STEP} Orphaned stdout handled: 408 after ${elapsedMs}ms (backstop is ~6s)`,
  );
  expectOrThrow(elapsedMs < 15_000, "Timeout waited for the orphaned child");

  // The guest process group kill must have reached the background sleep.
  await new Promise((resolve) => setTimeout(resolve, 500));
  const leftover = await handle.exec("pgrep -c -x sleep || true", {
    timeoutSeconds: 15,
  });
  expectOrThrow(
    leftover.stdout.trim() === "0",
    `Guest still runs sleep processes: ${leftover.stdout.trim()}`,
  );
}

/** Two busy loops on a 2 vCPU sandbox show whether the CPU meter is aggregate. */
async function smokeSession(adapter: SandboxProviderAdapter): Promise<void> {
  const session = { ttlSeconds: SESSION_TTL_SECONDS };
  let guestBusySeconds = 0;
  const createStartedAt = Date.now();
  const handle = await adapter.createSessionSandbox!({
    sessionId: `smoke-${Date.now()}`,
    attemptNumber: 1,
    ttlSeconds: SESSION_TTL_SECONDS,
    maxTtlSeconds: SESSION_TTL_SECONDS,
    size: adapter.descriptor.sizeTable.sizes.medium,
  });
  console.log(
    `${STEP} Session ${handle.nativeId} ready in ${Date.now() - createStartedAt}ms`,
  );

  try {
    const tools = await handle.exec(REQUIRED_SESSION_TOOLS_CHECK_COMMAND, {
      timeoutSeconds: 30,
    });
    const missing = parseMissingSessionTools(tools.stdout);
    expectOrThrow(
      tools.exitCode === 0 && missing.length === 0,
      `Required tools missing: ${missing.join(", ") || "none"} (exit ${tools.exitCode})`,
    );
    const osRelease = await handle.exec(
      "cat /etc/os-release | head -n 2; nproc; awk '/^MemTotal:/ { print $2 }' /proc/meminfo",
      { timeoutSeconds: 30 },
    );
    console.log(
      `${STEP} Tools OK; ${osRelease.stdout.trim().replace(/\r?\n/g, " | ")}`,
    );

    await smokeOrphanTimeout(handle);

    // Detached job: start, poll to completion, then kill a second one.
    const finished = await handle.startDetached("echo detached-done; exit 3");
    let poll = await handle.pollDetached(finished.remoteCommandRef, {
      stdoutOffset: 0,
      stderrOffset: 0,
      maxBytes: 256 * 1024,
    });
    for (let i = 0; i < 20 && poll.status === "running"; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 250));
      poll = await handle.pollDetached(finished.remoteCommandRef, {
        stdoutOffset: poll.nextStdoutOffset,
        stderrOffset: poll.nextStderrOffset,
        maxBytes: 256 * 1024,
      });
    }
    expectOrThrow(
      poll.status === "exited" &&
        poll.exitCode === 3 &&
        poll.stdoutChunk.includes("detached-done"),
      `Detached poll returned ${JSON.stringify(poll)}`,
    );
    const killed = await handle.startDetached("sleep 300");
    await handle.killDetached(killed.remoteCommandRef);
    console.log(`${STEP} Detached start, poll and kill OK`);

    // Files: nested directory, binary round trip, size-checked read.
    const payload = new Uint8Array(64 * 1024);
    for (let i = 0; i < payload.length; i += 1) payload[i] = i % 251;
    await handle.writeFile("/tmp/kubik-smoke/nested/blob.bin", payload);
    const readBack = await handle.readFile(
      "/tmp/kubik-smoke/nested/blob.bin",
      payload.length,
    );
    expectOrThrow(
      readBack.byteLength === payload.length &&
        readBack.every((byte, index) => byte === payload[index]),
      "File round trip changed the bytes",
    );
    let tooLarge: unknown;
    try {
      await handle.readFile("/tmp/kubik-smoke/nested/blob.bin", 1024);
    } catch (error) {
      tooLarge = error;
    }
    expectOrThrow(
      tooLarge instanceof ProviderAdapterError && tooLarge.status === 413,
      "Oversized read was not refused with 413",
    );
    console.log(`${STEP} File write, read and 413 size guard OK`);

    // Dynamic port: registered on the running session, public URL, no signing.
    const preview = await handle.getPreviewUrl!(8080, { access: "auto" });
    expectOrThrow(
      preview.access === "public" &&
        preview.port === 8080 &&
        /^https:\/\/[a-z0-9.-]+\.vercel\.run$/.test(preview.url),
      `Unexpected preview URL ${preview.url}`,
    );
    const again = await handle.getPreviewUrl!(8080, { access: "public" });
    expectOrThrow(
      again.url === preview.url,
      "Preview URL changed on re-request",
    );
    let signed: unknown;
    try {
      await handle.getPreviewUrl!(8080, { access: "signed" });
    } catch (error) {
      signed = error;
    }
    expectOrThrow(
      signed instanceof ProviderAdapterError && signed.status === 422,
      "Signed access was not refused with 422",
    );
    console.log(`${STEP} Preview ${preview.url}`);

    const renewed = await handle.renewTtl(session.ttlSeconds);
    expectOrThrow(renewed.providerRenewed, "Provider TTL was not renewed");
    console.log(`${STEP} renewTtl: ${renewed.note ?? "renewed"}`);

    // Burn CPU on both vCPUs and read the guest's own CPU counter, so the
    // stopped-session meter can be checked against it.
    const burnSeconds = 3;
    const burner = `end=$(( $(date +%s%N) / 1000000 + ${burnSeconds * 1000} )); while [ "$(date +%s%N)" -lt "$((end * 1000000))" ]; do :; done`;
    const burn = await handle.exec(
      `s0=$(awk '/^cpu / { print $2+$3+$4+$6+$7+$8+$9 }' /proc/stat); ` +
        `${burner} & ${burner} & wait; ` +
        `s1=$(awk '/^cpu / { print $2+$3+$4+$6+$7+$8+$9 }' /proc/stat); echo $((s1 - s0))`,
      { timeoutSeconds: 60 },
    );
    expectOrThrow(
      burn.exitCode === 0,
      `CPU burn failed: ${burn.stderr.trim()}`,
    );
    guestBusySeconds = Number.parseInt(burn.stdout.trim(), 10) / 100;
  } finally {
    await handle.kill();
    console.log(`${STEP} Session closed ${handle.nativeId}`);
  }

  const usage = await adapter.getUsageByRef!(handle.nativeId);
  expectOrThrow(usage !== null, "Usage meters were not readable after stop");
  const activeCpuSeconds = usage.vcpuSeconds ?? 0;
  console.log(
    `${STEP} Usage: activeCpu=${activeCpuSeconds.toFixed(2)}s running=${(usage.runningSeconds ?? 0).toFixed(2)}s cost=$${usage.costUsd?.toFixed(6)} exact=${usage.exact}`,
  );
  // Two burners on two vCPUs for burnSeconds use about 2 x burnSeconds of CPU
  // time. A meter below the guest's own count would bill per active wall-clock
  // second instead of per vCPU-hour.
  console.log(
    `${STEP} CPU meter: guest used ${guestBusySeconds.toFixed(2)}s of CPU during the burn; meter covers the whole session`,
  );
  expectOrThrow(
    activeCpuSeconds >= guestBusySeconds * 0.9,
    `Active CPU meter ${activeCpuSeconds.toFixed(2)}s is below the guest's CPU time ${guestBusySeconds.toFixed(2)}s`,
  );
}

/**
 * A session longer than the plan allows must be refused at create time and
 * classified as `infra`, so routing fails over instead of failing the request.
 */
async function smokePlanLimit(adapter: SandboxProviderAdapter): Promise<void> {
  let rejection: ProviderAdapterError | undefined;
  let handle: SessionSandboxHandle | undefined;
  try {
    handle = await adapter.createSessionSandbox!({
      sessionId: `smoke-plan-${Date.now()}`,
      attemptNumber: 1,
      ttlSeconds: 3600,
      maxTtlSeconds: 3600,
    });
  } catch (error) {
    rejection = error as ProviderAdapterError;
  }
  if (handle) {
    await handle.kill().catch(() => {});
    console.log(`${STEP} Plan limit: a 1h session is allowed on this team`);
    return;
  }
  expectOrThrow(
    rejection?.failureClass === "infra",
    `1h session rejection should fail over, got ${describeError(rejection ?? "no error")}`,
  );
  console.log(`${STEP} Plan limit: ${describeError(rejection)}`);
}

async function main(): Promise<void> {
  const adapter = createVercelAdapter();
  if (!adapter.configured()) {
    console.log(
      `${STEP} Skipped: VERCEL_TOKEN, VERCEL_TEAM_ID and VERCEL_PROJECT_ID are not set in environment.`,
    );
    return;
  }

  await smokeRun(adapter);
  await smokeSession(adapter);
  await smokePlanLimit(adapter);
  console.log(`${STEP} OK`);
}

main().catch((err: unknown) => {
  console.error(`${STEP} Failed:`, describeError(err));
  process.exitCode = 1;
});
