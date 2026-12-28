// Run with: npm run smoke:sprites
// (node --env-file=.env.convex --import ./scripts/node-ts-resolve.mjs scripts/smoke-sprites.ts)
// Fly Sprites is reached with plain fetch, so the script also runs under Bun.
// Add --wait-usage to also wait about 6.5 minutes for the Sprite usage report
// to settle after the Session closes.
import {
  ProviderAdapterError,
  type SandboxProviderAdapter,
  type SessionSandboxHandle,
} from "../packages/sdk/src/providers/adapter.js";
import {
  createSpritesAdapter,
  SPRITES_API_BASE_URL,
  SPRITES_API_VERSION,
  SPRITES_FS_WRITE_MAX_BYTES,
} from "../packages/sdk/src/providers/sprites.js";
import {
  parseMissingSessionTools,
  REQUIRED_SESSION_TOOLS_CHECK_COMMAND,
} from "../packages/sdk/src/routing/engine.js";

const STEP = "[smoke:sprites]";
const SESSION_TTL_SECONDS = 600;
const PREVIEW_PORT = 3000;

/** Names of every Sprite this script creates, for the leak check at the end. */
const created: string[] = [];

function describeError(error: unknown): string {
  if (error instanceof ProviderAdapterError) {
    return `${error.failureClass} ${error.status ?? "no status"}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

function expectOrThrow(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function patternBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) bytes[index] = index % 251;
  return bytes;
}

/** Prints only the shape of a Sprites URL, never the host that embeds the Sprite name. */
function describePreviewUrl(url: string): string {
  const [service, sprite, group, org] = new URL(url).host.split("--");
  return `${service}--<sprite:${sprite.length} chars>--${group}--<org:${org.split(".")[0].length} chars>.sprites.app`;
}

/** Create, exec with stderr, close: the same path as the other smoke scripts. */
async function smokeRun(adapter: SandboxProviderAdapter): Promise<void> {
  console.log(`${STEP} Creating a real Fly Sprite for a Run (default size)...`);
  const startedAt = Date.now();
  const handle = await adapter.create({
    runId: `smoke-${Date.now()}`,
    attemptNumber: 1,
    timeoutSeconds: 30,
  });
  created.push(handle.nativeId);
  const bootMs = Date.now() - startedAt;
  console.log(`${STEP} Booted a Run Sprite in ${bootMs}ms`);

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
      "Unexpected Fly Sprites smoke output",
    );
  } finally {
    await handle.kill();
    console.log(`${STEP} Run Sprite closed`);
  }
}

/**
 * Aborting the stream does not stop the remote command, and a timed-out
 * command leaves a background child. Both must end in a 408 with nothing left
 * running in the guest.
 */
async function smokeAbortAndTimeoutKills(
  handle: SessionSandboxHandle,
): Promise<void> {
  const controller = new AbortController();
  let sawOutput: (() => void) | undefined;
  const firstOutput = new Promise<void>((resolve) => {
    sawOutput = resolve;
  });
  const abortStartedAt = Date.now();
  // The command only ends when the caller aborts, so wait for its first
  // output and abort then.
  const pending = handle
    .exec("echo abort-started; sleep 60 & wait", {
      timeoutSeconds: 60,
      signal: controller.signal,
      onStdout: () => sawOutput?.(),
    })
    .then(
      () => undefined,
      (error: ProviderAdapterError) => error,
    );
  await firstOutput;
  controller.abort();
  const aborted = await pending;
  expectOrThrow(
    aborted instanceof ProviderAdapterError &&
      aborted.failureClass === "command" &&
      aborted.status === 408,
    `Expected a 408 command abort, got ${describeError(aborted ?? "no error")}`,
  );
  console.log(
    `${STEP} Abort settled with 408 after ${Date.now() - abortStartedAt}ms`,
  );

  const timeoutStartedAt = Date.now();
  let timeout: ProviderAdapterError | undefined;
  try {
    await handle.exec("echo orphan-started; sleep 40 & sleep 40", {
      timeoutSeconds: 1,
    });
  } catch (error) {
    timeout = error as ProviderAdapterError;
  }
  expectOrThrow(
    timeout instanceof ProviderAdapterError &&
      timeout.failureClass === "command" &&
      timeout.status === 408,
    `Expected a 408 command timeout, got ${describeError(timeout ?? "no error")}`,
  );
  console.log(
    `${STEP} Timeout settled with 408 after ${Date.now() - timeoutStartedAt}ms`,
  );

  // The guest process-group kill must have reached every background sleep.
  await sleep(500);
  const leftover = await handle.exec("pgrep -c -x sleep || true", {
    timeoutSeconds: 15,
  });
  expectOrThrow(
    leftover.stdout.trim() === "0",
    `Guest still runs sleep processes: ${leftover.stdout.trim()}`,
  );
  console.log(`${STEP} No process left running after abort and timeout`);
}

/** The Session path: tools, detached jobs, files, a public preview URL and renewal. */
async function smokeSession(adapter: SandboxProviderAdapter): Promise<string> {
  const createStartedAt = Date.now();
  const handle = await adapter.createSessionSandbox!({
    sessionId: `smoke-${Date.now()}`,
    attemptNumber: 1,
    ttlSeconds: SESSION_TTL_SECONDS,
    maxTtlSeconds: SESSION_TTL_SECONDS,
    size: adapter.descriptor.sizeTable.sizes.medium,
  });
  created.push(handle.nativeId);
  console.log(
    `${STEP} Session Sprite ready in ${Date.now() - createStartedAt}ms`,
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
    const info = await handle.exec(
      "id -un; . /etc/os-release && echo \"$PRETTY_NAME\"; nproc; awk '/^MemTotal:/{print $2}' /proc/meminfo",
      { timeoutSeconds: 30 },
    );
    console.log(
      `${STEP} Tools OK; ${info.stdout.trim().replace(/\r?\n/g, " | ")}`,
    );

    await smokeAbortAndTimeoutKills(handle);

    // Detached job: the Sprite is held awake, the job is polled to completion
    // and a second job is killed.
    const finished = await handle.startDetached("echo detached-done; exit 3");
    let poll = await handle.pollDetached(finished.remoteCommandRef, {
      stdoutOffset: 0,
      stderrOffset: 0,
      maxBytes: 256 * 1024,
    });
    for (let i = 0; i < 20 && poll.status === "running"; i += 1) {
      await sleep(250);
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
    const payload = patternBytes(64 * 1024);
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
    const user = (
      await handle.exec("id -un", { timeoutSeconds: 15 })
    ).stdout.trim();
    const owner = await handle.exec(
      "stat -c '%U:%G %a' /tmp/kubik-smoke/nested /tmp/kubik-smoke/nested/blob.bin; touch /tmp/kubik-smoke/nested/writable && echo user-can-create",
      { timeoutSeconds: 15 },
    );
    const ownerFields = owner.stdout.trim().split(/\s+/);
    expectOrThrow(
      ownerFields[0] === `${user}:${user}` &&
        ownerFields[2] === `${user}:${user}` &&
        owner.stdout.includes("user-can-create"),
      `Uploaded files are not owned by ${user}: ${owner.stdout.trim()}`,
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
    console.log(
      `${STEP} File write, read and 413 size guard OK (owned by ${user})`,
    );

    // A file past the 16 MiB single-write limit is staged in chunks.
    const bigLength = SPRITES_FS_WRITE_MAX_BYTES + 4 * 1024 * 1024 + 17;
    const big = patternBytes(bigLength);
    const bigStartedAt = Date.now();
    await handle.writeFile("/tmp/kubik-smoke/big.bin", big);
    const bigBack = await handle.readFile(
      "/tmp/kubik-smoke/big.bin",
      bigLength,
    );
    const sizeOnDisk = await handle.exec("wc -c < /tmp/kubik-smoke/big.bin", {
      timeoutSeconds: 15,
    });
    expectOrThrow(
      bigBack.byteLength === bigLength &&
        bigBack.every((byte, index) => byte === big[index]) &&
        sizeOnDisk.stdout.trim() === String(bigLength),
      `Large file round trip failed (${bigBack.byteLength} of ${bigLength} bytes)`,
    );
    const leftovers = await handle.exec(
      "ls -d /tmp/.kubik-upload-* 2>/dev/null || true",
      { timeoutSeconds: 15 },
    );
    expectOrThrow(
      leftovers.stdout.trim() === "",
      "Staging directories were left behind",
    );
    console.log(
      `${STEP} ${bigLength} byte file written in chunks and read back in ${Date.now() - bigStartedAt}ms`,
    );

    // Dynamic port: the caller's own server, reached over a public URL.
    const server = await handle.startDetached(
      `mkdir -p /tmp/www && echo kubik-sprites-preview > /tmp/www/index.html && cd /tmp/www && exec python3 -m http.server ${PREVIEW_PORT} --bind 0.0.0.0`,
    );
    const preview = await handle.getPreviewUrl!(PREVIEW_PORT, {
      access: "auto",
    });
    expectOrThrow(
      preview.access === "public" &&
        preview.port === PREVIEW_PORT &&
        preview.expiresAt === null &&
        /^https:\/\/kubik-3000--[a-z0-9-]+--default--[a-z0-9-]+\.sprites\.app\/?$/.test(
          preview.url,
        ),
      `Unexpected preview URL shape ${describePreviewUrl(preview.url)}`,
    );
    let served = "";
    for (
      let attempt = 0;
      attempt < 10 && served !== "kubik-sprites-preview";
      attempt += 1
    ) {
      await sleep(1000);
      try {
        const response = await fetch(preview.url, { redirect: "manual" });
        served =
          response.status === 200
            ? (await response.text()).trim()
            : `HTTP ${response.status}`;
      } catch {
        served = "connection failed";
      }
    }
    expectOrThrow(
      served === "kubik-sprites-preview",
      `Preview answered ${served}`,
    );
    const again = await handle.getPreviewUrl!(PREVIEW_PORT, {
      access: "public",
    });
    expectOrThrow(
      again.url === preview.url,
      "Preview URL changed on re-request",
    );
    let signed: unknown;
    try {
      await handle.getPreviewUrl!(PREVIEW_PORT, { access: "signed" });
    } catch (error) {
      signed = error;
    }
    expectOrThrow(
      signed instanceof ProviderAdapterError && signed.status === 422,
      "Signed access was not refused with 422",
    );
    console.log(
      `${STEP} Preview ${describePreviewUrl(preview.url)} answered anonymously over HTTPS`,
    );
    await handle.killDetached(server.remoteCommandRef);

    const renewed = await handle.renewTtl(SESSION_TTL_SECONDS);
    expectOrThrow(renewed.providerRenewed, "Provider TTL was not renewed");
    console.log(`${STEP} renewTtl: ${renewed.note ?? "renewed"}`);
  } finally {
    await handle.kill();
    // Deleting again, by handle and by reference, is a no-op.
    await handle.kill();
    await adapter.killByRef(handle.nativeId);
    console.log(`${STEP} Session Sprite closed (delete is idempotent)`);
  }

  // The usage report stays partial for about five minutes after close, so the
  // delayed resettle reads it later.
  const usage = await adapter.getUsageByRef!(handle.nativeId);
  expectOrThrow(
    usage === null,
    `Usage settled immediately after close: ${JSON.stringify(usage)}`,
  );
  console.log(
    `${STEP} Usage is not settled right after close (resettles later)`,
  );
  return handle.nativeId;
}

/** Boots a public OCI image and runs the tool check Sessions run after boot. */
async function smokeImage(adapter: SandboxProviderAdapter): Promise<void> {
  const image = "node:22-bookworm-slim";
  const startedAt = Date.now();
  const handle = await adapter.createSessionSandbox!({
    sessionId: `smoke-image-${Date.now()}`,
    attemptNumber: 1,
    ttlSeconds: SESSION_TTL_SECONDS,
    maxTtlSeconds: SESSION_TTL_SECONDS,
    image,
  });
  created.push(handle.nativeId);
  try {
    const bootSeconds = (Date.now() - startedAt) / 1000;
    const tools = await handle.exec(REQUIRED_SESSION_TOOLS_CHECK_COMMAND, {
      timeoutSeconds: 30,
    });
    const missing = parseMissingSessionTools(tools.stdout);
    expectOrThrow(
      tools.exitCode === 0 && missing.length === 0,
      `Required tools missing in ${image}: ${missing.join(", ") || "none"}`,
    );
    const node = await handle.exec("node --version", { timeoutSeconds: 30 });
    expectOrThrow(
      node.exitCode === 0 && /^v22\./.test(node.stdout.trim()),
      `Unexpected node version: ${node.stdout.trim()}`,
    );
    await handle.writeFile(
      "/tmp/kubik-smoke/hello.js",
      new TextEncoder().encode('console.log("kubik-oci")\n'),
    );
    const run = await handle.exec("node /tmp/kubik-smoke/hello.js", {
      timeoutSeconds: 30,
    });
    expectOrThrow(
      run.stdout.trim() === "kubik-oci",
      `Custom image run failed: ${run.stderr}`,
    );
    console.log(
      `${STEP} Image ${image} booted in ${bootSeconds.toFixed(1)}s; node ${node.stdout.trim()}; tools OK`,
    );
  } finally {
    await handle.kill();
    console.log(`${STEP} Image Sprite closed`);
  }
}

/** Reads the organization's Sprites directly and fails if any smoke Sprite is left. */
async function assertNoLeaks(): Promise<void> {
  const token = (process.env.SPRITES_TOKEN ?? "").trim();
  for (let attempt = 0; attempt < 15; attempt += 1) {
    const response = await fetch(`${SPRITES_API_BASE_URL}/v1/sprites`, {
      headers: {
        Authorization: `Bearer ${token}`,
        "Sprites-Api-Version": SPRITES_API_VERSION,
      },
    });
    const listed = (await response.json()) as {
      sprites?: Array<{ name: string; status?: string }>;
    };
    const leaked = (listed.sprites ?? []).filter((sprite) =>
      created.includes(sprite.name),
    );
    if (leaked.length === 0) {
      console.log(
        `${STEP} Leak check: 0 leaked Sprites (${created.length} created, ${(listed.sprites ?? []).length} remain in the organization)`,
      );
      return;
    }
    if (attempt === 14) {
      throw new Error(
        `Leaked Sprites: ${leaked.map((sprite) => `${sprite.name} (${sprite.status})`).join(", ")}`,
      );
    }
    await sleep(2000);
  }
}

async function main(): Promise<void> {
  const adapter = createSpritesAdapter();
  if (!adapter.configured()) {
    console.log(`${STEP} Skipped: SPRITES_TOKEN is not set in environment.`);
    return;
  }

  let sessionName: string | undefined;
  try {
    await smokeRun(adapter);
    await smokeImage(adapter);
    sessionName = await smokeSession(adapter);
  } finally {
    await assertNoLeaks();
  }

  if (process.argv.includes("--wait-usage") && sessionName) {
    console.log(
      `${STEP} Waiting 6.5 minutes for the usage report to settle...`,
    );
    await sleep(390_000);
    const usage = await adapter.getUsageByRef!(sessionName);
    expectOrThrow(usage !== null, "Usage did not settle after 6.5 minutes");
    console.log(
      `${STEP} Settled usage: cpu=${(usage.vcpuSeconds ?? 0).toFixed(2)}s mem=${(usage.memGiBSeconds ?? 0).toFixed(2)} GiB-s cost=$${usage.costUsd?.toFixed(6)} exact=${usage.exact}`,
    );
  }
  console.log(`${STEP} OK`);
}

main().catch((error: unknown) => {
  console.error(`${STEP} Failed:`, describeError(error));
  process.exitCode = 1;
});
