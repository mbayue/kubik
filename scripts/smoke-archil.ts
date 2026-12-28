// Run with: npm run smoke:archil
// (node --env-file=.env.convex --import ./scripts/node-ts-resolve.mjs scripts/smoke-archil.ts)
// The Archil `disk` SDK needs Node 22.19+ and does not load under Bun.
import { Archil } from "disk";
import {
  ProviderAdapterError,
  type SandboxProviderAdapter,
  type SessionSandboxHandle,
} from "../packages/sdk/src/providers/adapter.js";
import { createArchilAdapter } from "../packages/sdk/src/providers/archil.js";
import {
  parseMissingSessionTools,
  REQUIRED_SESSION_TOOLS_CHECK_COMMAND,
} from "../packages/sdk/src/routing/engine.js";

const STEP = "[smoke:archil]";
const SESSION_TTL_SECONDS = 600;
const PREVIEW_PORT = 3000;
const IMAGE = "node:22-bookworm-slim";
/** A public reference that cannot be pulled, so Archil fails the boot after the create. */
const MISSING_IMAGE = "docker.io/library/kubik-nonexistent-image-9999:v0";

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

/** Counts the guest's `sleep` processes from /proc, which every image has. */
const COUNT_SLEEP_COMMAND =
  'for d in /proc/[0-9]*; do c=$(cat "$d/comm" 2>/dev/null) || continue; [ "$c" = sleep ] && echo x; done | wc -l | tr -d " "';

/** Prints only the shape of a preview host, never the route id that embeds the sandbox. */
function describePreviewUrl(url: string): string {
  return new URL(url).host.replace(/^(\d+)-[^.]+\./, `$1-<redacted>.`);
}

function envCredentials(): { apiKey: string; region: string } | null {
  const apiKey = process.env.ARCHIL_API_KEY?.trim();
  const region = process.env.ARCHIL_REGION?.trim();
  return apiKey && region ? { apiKey, region } : null;
}

/**
 * Lists this account's `kubik-` sandboxes through a fresh client. The key is
 * read from the environment and never printed.
 */
async function listKubikSandboxes(): Promise<
  Array<{ id: string; name: string; status: string }>
> {
  const creds = envCredentials();
  if (!creds) {
    throw new Error("ARCHIL_API_KEY and ARCHIL_REGION are not both set");
  }
  const client = new Archil({
    apiKey: creds.apiKey,
    region: creds.region,
    maxThrottleWait: 10,
  });
  const sandboxes = await client.sandboxes.list({ namePrefix: "kubik-" });
  return sandboxes.map((sandbox) => ({
    id: sandbox.id,
    name: sandbox.name,
    status: sandbox.status,
  }));
}

/** Sandboxes that appeared since `baseline` and are still listed. */
async function leakedSince(
  baseline: ReadonlySet<string>,
): Promise<Array<{ id: string; name: string; status: string }>> {
  return (await listKubikSandboxes()).filter(
    (sandbox) => !baseline.has(sandbox.id),
  );
}

/**
 * Waits briefly for deletes to settle, then fails if anything this script
 * created is still listed. Deleting is idempotent, so a straggler is removed
 * once more before the failure is reported.
 */
async function assertNoLeaks(baseline: ReadonlySet<string>): Promise<void> {
  let leaked = await leakedSince(baseline);
  if (leaked.length > 0) {
    const creds = envCredentials();
    if (!creds)
      throw new Error("ARCHIL_API_KEY and ARCHIL_REGION are not both set");
    const client = new Archil({
      apiKey: creds.apiKey,
      region: creds.region,
      maxThrottleWait: 10,
    });
    for (const sandbox of await client.sandboxes.list({
      namePrefix: "kubik-",
    })) {
      if (!baseline.has(sandbox.id)) {
        await sandbox.delete().catch(() => {});
      }
    }
    leaked = await leakedSince(baseline);
  }
  expectOrThrow(
    leaked.length === 0,
    `Leaked sandboxes: ${leaked.map((s) => `${s.name} (${s.status})`).join(", ")}`,
  );
  console.log(
    `${STEP} Leak check: 0 leaked sandboxes (${baseline.size} pre-existing kubik- sandboxes untouched)`,
  );
}

/** Create, exec with stderr, a non-zero exit, close: the path every Run takes. */
async function smokeRun(adapter: SandboxProviderAdapter): Promise<void> {
  console.log(
    `${STEP} Creating a real Archil sandbox for a Run (default size)...`,
  );
  const startedAt = Date.now();
  const handle = await adapter.create({
    runId: `smoke-${Date.now()}`,
    attemptNumber: 1,
    timeoutSeconds: 60,
  });
  const bootMs = Date.now() - startedAt;
  const id = handle.nativeId;
  console.log(`${STEP} Booted a Run sandbox in ${bootMs}ms`);

  try {
    let stderrSeen = "";
    const result = await handle.exec("uname -sr && echo smoke-stderr >&2", {
      timeoutSeconds: 30,
      onStdout: (chunk) => process.stdout.write(`[stdout] ${chunk}`),
      onStderr: (chunk) => {
        stderrSeen += chunk;
      },
    });
    console.log(
      `${STEP} Exec exit=${result.exitCode} duration=${result.durationMs}ms`,
    );
    expectOrThrow(
      result.exitCode === 0 &&
        result.stderr.includes("smoke-stderr") &&
        stderrSeen.includes("smoke-stderr"),
      "Unexpected Archil smoke output",
    );

    // A non-zero exit is `completed` with that exit code, never a failure status.
    const nonZero = await handle.exec(
      "printf 'out\\n'; printf 'err\\n' >&2; exit 3",
      {
        timeoutSeconds: 30,
      },
    );
    expectOrThrow(
      nonZero.exitCode === 3 &&
        nonZero.stdout === "out\n" &&
        nonZero.stderr === "err\n",
      `Non-zero exit mapped wrongly: ${JSON.stringify(nonZero)}`,
    );

    // Bash quoting survives the trip into the guest.
    const quoted = await handle.exec(
      `printf '[%s]\\n' "one two" '$LITERAL' "third#fourth"`,
      { timeoutSeconds: 30 },
    );
    expectOrThrow(
      quoted.exitCode === 0 &&
        quoted.stdout === "[one two]\n[$LITERAL]\n[third#fourth]\n",
      `Quoting was not preserved: ${JSON.stringify(quoted.stdout)}`,
    );

    const warmStartedAt = Date.now();
    await handle.exec("true", { timeoutSeconds: 30 });
    console.log(
      `${STEP} Non-zero exit and bash quoting OK; warm exec ${Date.now() - warmStartedAt}ms`,
    );
  } finally {
    await handle.kill();
    await handle.kill();
    await adapter.killByRef(id);
    console.log(`${STEP} Run sandbox closed (delete is idempotent)`);
  }
}

/**
 * An image that cannot be pulled is accepted with 202 and fails afterwards,
 * which leaves a `failed` sandbox behind. The adapter must sweep it by name.
 */
async function smokeMissingImageSweep(
  adapter: SandboxProviderAdapter,
  baseline: ReadonlySet<string>,
): Promise<void> {
  console.log(
    `${STEP} Creating a Session from an image that does not exist...`,
  );
  const startedAt = Date.now();
  let rejection: ProviderAdapterError | undefined;
  try {
    const handle = await adapter.createSessionSandbox!({
      sessionId: `smoke-missing-${Date.now()}`,
      attemptNumber: 1,
      ttlSeconds: SESSION_TTL_SECONDS,
      maxTtlSeconds: SESSION_TTL_SECONDS,
      image: MISSING_IMAGE,
    });
    await handle.kill().catch(() => {});
  } catch (error) {
    rejection = error as ProviderAdapterError;
  }
  const elapsedMs = Date.now() - startedAt;
  expectOrThrow(
    rejection instanceof ProviderAdapterError &&
      rejection.failureClass === "setup" &&
      (rejection.status ?? 0) >= 400 &&
      (rejection.status ?? 0) < 500,
    `Missing image should be a setup 4xx, got ${describeError(rejection ?? "no error")}`,
  );
  console.log(
    `${STEP} Missing image rejected after ${elapsedMs}ms: ${describeError(rejection)}`,
  );

  let leaked = await leakedSince(baseline);
  for (let attempt = 0; attempt < 10 && leaked.length > 0; attempt += 1) {
    await sleep(1000);
    leaked = await leakedSince(baseline);
  }
  expectOrThrow(
    leaked.length === 0,
    `Failed sandbox was left behind: ${leaked.map((s) => `${s.name} (${s.status})`).join(", ")}`,
  );
  console.log(`${STEP} Create-failure sweep: no failed sandbox left behind`);
}

/** Boots a public OCI image and runs the tool check Sessions run after boot. */
async function smokeImage(adapter: SandboxProviderAdapter): Promise<void> {
  const startedAt = Date.now();
  const handle = await adapter.createSessionSandbox!({
    sessionId: `smoke-image-${Date.now()}`,
    attemptNumber: 1,
    ttlSeconds: SESSION_TTL_SECONDS,
    maxTtlSeconds: SESSION_TTL_SECONDS,
    image: IMAGE,
  });
  try {
    const bootSeconds = (Date.now() - startedAt) / 1000;
    const tools = await handle.exec(REQUIRED_SESSION_TOOLS_CHECK_COMMAND, {
      timeoutSeconds: 30,
    });
    const missing = parseMissingSessionTools(tools.stdout);
    expectOrThrow(
      tools.exitCode === 0 && missing.length === 0,
      `Required tools missing in ${IMAGE}: ${missing.join(", ") || "none"}`,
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
      `${STEP} Image ${IMAGE} booted in ${bootSeconds.toFixed(1)}s; node ${node.stdout.trim()}; tools OK`,
    );
  } finally {
    await handle.kill();
    console.log(`${STEP} Image sandbox closed`);
  }
}

/**
 * Aborting kills the process the caller is watching, and the server's own
 * deadline ends a timed-out command. Both must end in a 408 with nothing left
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
  const leftover = await handle.exec(`${COUNT_SLEEP_COMMAND}`, {
    timeoutSeconds: 15,
  });
  expectOrThrow(
    leftover.stdout.trim() === "0",
    `Guest still runs sleep processes: ${leftover.stdout.trim()}`,
  );
  console.log(`${STEP} No process left running after abort and timeout`);
}

/**
 * A detached job is polled from the handle that started it and from a handle
 * built by a fresh client, with the offsets carried across, then killed.
 */
async function smokeDetachedAcrossClients(
  adapter: SandboxProviderAdapter,
  handle: SessionSandboxHandle,
): Promise<void> {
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

  const reconnected = await adapter.connectSessionSandbox!(handle.nativeId);
  const replay = await reconnected.pollDetached(finished.remoteCommandRef, {
    stdoutOffset: 0,
    stderrOffset: 0,
    maxBytes: 256 * 1024,
  });
  expectOrThrow(
    replay.status === "exited" &&
      replay.exitCode === 3 &&
      replay.stdoutChunk === "detached-done\n",
    `Fresh client could not read the finished job: ${JSON.stringify(replay)}`,
  );

  // A job still writing when the client changes: stdout and stderr offsets
  // carry across independently.
  const ticker = await handle.startDetached(
    'for i in 1 2 3 4 5 6 7 8; do echo "tick $i"; echo "warn $i" >&2; sleep 0.5; done',
  );
  await sleep(1200);
  let out = "";
  let err = "";
  poll = await handle.pollDetached(ticker.remoteCommandRef, {
    stdoutOffset: 0,
    stderrOffset: 0,
    maxBytes: 256 * 1024,
  });
  out += poll.stdoutChunk;
  err += poll.stderrChunk;
  for (let i = 0; i < 40 && poll.status === "running"; i += 1) {
    await sleep(250);
    poll = await reconnected.pollDetached(ticker.remoteCommandRef, {
      stdoutOffset: poll.nextStdoutOffset,
      stderrOffset: poll.nextStderrOffset,
      maxBytes: 256 * 1024,
    });
    out += poll.stdoutChunk;
    err += poll.stderrChunk;
  }
  const expectedOut = [1, 2, 3, 4, 5, 6, 7, 8]
    .map((i) => `tick ${i}\n`)
    .join("");
  const expectedErr = [1, 2, 3, 4, 5, 6, 7, 8]
    .map((i) => `warn ${i}\n`)
    .join("");
  expectOrThrow(
    poll.status === "exited" &&
      poll.exitCode === 0 &&
      out === expectedOut &&
      err === expectedErr,
    `Detached output across clients differed: ${JSON.stringify({ status: poll.status, exitCode: poll.exitCode, out, err })}`,
  );

  const victim = await reconnected.startDetached("sleep 300");
  await sleep(300);
  await reconnected.killDetached(victim.remoteCommandRef);
  await sleep(500);
  const leftover = await reconnected.exec(`${COUNT_SLEEP_COMMAND}`, {
    timeoutSeconds: 15,
  });
  expectOrThrow(
    leftover.stdout.trim() === "0",
    `killDetached left sleep running: ${leftover.stdout.trim()}`,
  );
  console.log(`${STEP} Detached start, poll across a fresh client and kill OK`);
}

/** The Session path: files, archives, a public preview URL and renewal. */
async function smokeSession(adapter: SandboxProviderAdapter): Promise<string> {
  const createStartedAt = Date.now();
  const handle = await adapter.createSessionSandbox!({
    sessionId: `smoke-${Date.now()}`,
    attemptNumber: 1,
    ttlSeconds: SESSION_TTL_SECONDS,
    maxTtlSeconds: SESSION_TTL_SECONDS,
    size: adapter.descriptor.sizeTable.sizes.medium,
  });
  console.log(
    `${STEP} Session sandbox ready in ${Date.now() - createStartedAt}ms`,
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
    await smokeDetachedAcrossClients(adapter, handle);

    // Files: nested directory, binary round trip, size-checked read.
    const payload = patternBytes(256 * 1024);
    const fileStartedAt = Date.now();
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
    let notFound: unknown;
    try {
      await handle.readFile("/tmp/kubik-smoke/does-not-exist.bin", 1024);
    } catch (error) {
      notFound = error;
    }
    expectOrThrow(
      notFound instanceof ProviderAdapterError && notFound.status === 404,
      "Missing file was not reported with 404",
    );
    console.log(
      `${STEP} File write, read, 413 size guard and 404 in ${Date.now() - fileStartedAt}ms`,
    );

    // Archives: pack a guest directory, restore it elsewhere and compare.
    await handle.exec(
      "mkdir -p /tmp/kubik-smoke/pack/sub && printf 'hello\\n' > /tmp/kubik-smoke/pack/a.txt && printf 'nested\\n' > /tmp/kubik-smoke/pack/sub/b.txt",
      { timeoutSeconds: 30 },
    );
    const archive = await handle.downloadArchive(
      "/tmp/kubik-smoke/pack",
      1024 * 1024,
    );
    await handle.uploadArchive("/tmp/kubik-smoke/restored", archive);
    const restored = await handle.exec(
      "cat /tmp/kubik-smoke/restored/a.txt /tmp/kubik-smoke/restored/sub/b.txt; ls -d /tmp/kubik-arc-* 2>/dev/null || true",
      { timeoutSeconds: 30 },
    );
    expectOrThrow(
      restored.stdout === "hello\nnested\n",
      `Archive round trip differed: ${JSON.stringify(restored.stdout)}`,
    );
    console.log(
      `${STEP} Archive round trip OK (${archive.byteLength} bytes, temporary file removed)`,
    );

    // Dynamic port: the caller's own server, reached over a public URL.
    const server = await handle.startDetached(
      `mkdir -p /tmp/www && echo kubik-archil-preview > /tmp/www/index.html && cd /tmp/www && exec python3 -m http.server ${PREVIEW_PORT} --bind 0.0.0.0`,
    );
    const preview = await handle.getPreviewUrl!(PREVIEW_PORT, {
      access: "auto",
    });
    expectOrThrow(
      preview.access === "public" &&
        preview.port === PREVIEW_PORT &&
        preview.expiresAt === null &&
        /^https:\/\/\d+-[a-z0-9-]+\.prod-aws-[a-z0-9-]+-green\.archil\.app\/?$/.test(
          preview.url,
        ),
      `Unexpected preview URL shape ${describePreviewUrl(preview.url)}`,
    );
    let served = "";
    for (
      let attempt = 0;
      attempt < 10 && served !== "kubik-archil-preview";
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
      served === "kubik-archil-preview",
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

    const liveUsage = await handle.getUsageSummary?.();
    console.log(
      `${STEP} Usage while running: ${liveUsage ? `cost=$${liveUsage.costUsd?.toFixed(6)} vcpu=${(liveUsage.vcpuSeconds ?? 0).toFixed(1)}s` : "none accrued yet"}`,
    );
  } finally {
    await handle.kill();
    // Deleting again, by handle and by reference, is a no-op.
    await handle.kill();
    await adapter.killByRef(handle.nativeId);
    console.log(`${STEP} Session sandbox closed (delete is idempotent)`);
  }

  const usage = await adapter.getUsageByRef!(handle.nativeId);
  console.log(
    `${STEP} Usage after close: ${usage ? `cost=$${usage.costUsd?.toFixed(6)} vcpu=${(usage.vcpuSeconds ?? 0).toFixed(1)}s mem=${(usage.memGiBSeconds ?? 0).toFixed(1)} GiB-s exact=${usage.exact}` : "none accrued"}`,
  );
  return handle.nativeId;
}

async function main(): Promise<void> {
  const adapter = createArchilAdapter();
  if (!adapter.configured()) {
    console.log(
      `${STEP} Skipped: ARCHIL_API_KEY and ARCHIL_REGION are not set in environment.`,
    );
    return;
  }

  const baseline = new Set((await listKubikSandboxes()).map((s) => s.id));
  try {
    await smokeRun(adapter);
    await smokeMissingImageSweep(adapter, baseline);
    await smokeImage(adapter);
    await smokeSession(adapter);
  } finally {
    await assertNoLeaks(baseline);
  }
  console.log(`${STEP} OK`);
}

main().catch((error: unknown) => {
  console.error(`${STEP} Failed:`, describeError(error));
  process.exitCode = 1;
});
