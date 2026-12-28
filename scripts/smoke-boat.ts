import assert from "node:assert/strict";
import { createBoatAdapter } from "../packages/sdk/src/providers/boat.js";
import {
  createTarGz,
  extractTarGz,
} from "../packages/sdk/src/providers/archive.js";

const adapter = createBoatAdapter();
if (!adapter.configured()) throw new Error("BOAT_API_KEY is required");

const size = adapter.descriptor.sizeTable.sizes.small!;
const start = Date.now();
const session = await adapter.createSessionSandbox!({
  sessionId: "boat-smoke-" + crypto.randomUUID(),
  attemptNumber: 1,
  ttlSeconds: 120,
  maxTtlSeconds: 300,
  size,
});
const bootMs = Date.now() - start;
let cleanupJob: string | undefined;

try {
  const result = await session.exec(
    "printf '%s' boat-smoke; printf '%s' boat-stderr >&2",
    {
      timeoutSeconds: 15,
    },
  );
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "boat-smoke");
  assert.equal(result.stderr, "boat-stderr");
  assert.equal(await session.getUsageSummary!(), null);

  const job = await session.startDetached("printf 'A🙂éZ'; sleep 60 & wait", {
    cwd: "/tmp",
  });
  cleanupJob = job.remoteCommandRef;
  const connected = await adapter.connectSessionSandbox!(session.nativeId);
  const cursor = { stdoutOffset: 0, stderrOffset: 0, maxBytes: 6 };
  let text = "";
  for (let i = 0; i < 20 && text !== "A🙂éZ"; i++) {
    const chunk = await connected.pollDetached(job.remoteCommandRef, cursor);
    assert.equal(chunk.status, "running");
    cursor.stdoutOffset = chunk.nextStdoutOffset;
    cursor.stderrOffset = chunk.nextStderrOffset;
    text += chunk.stdoutChunk;
    if (text !== "A🙂éZ")
      await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(text, "A🙂éZ");
  assert.equal(cursor.stdoutOffset, 8);
  await connected.killDetached(job.remoteCommandRef);
  cleanupJob = undefined;

  const cancellation = new AbortController();
  const marker = "/tmp/kubik-smoke-cancel-" + crypto.randomUUID();
  const foreground = session.exec(
    "printf 'started'; sleep 5; touch " + marker,
    {
      timeoutSeconds: 15,
      signal: cancellation.signal,
      onStdout: () => cancellation.abort(),
    },
  );
  await assert.rejects(foreground, { status: 499 });
  await new Promise((resolve) => setTimeout(resolve, 5000));
  assert.equal(
    (await session.exec("test ! -e " + marker, { timeoutSeconds: 15 }))
      .exitCode,
    0,
  );

  const data = new TextEncoder().encode("boat.dev file round-trip");
  await connected.writeFile("/tmp/kubik-boat-smoke/file", data);
  assert.deepEqual(
    await connected.readFile("/tmp/kubik-boat-smoke/file", 64),
    data,
  );
  await assert.rejects(connected.readFile("/tmp/kubik-boat-smoke/file", 2), {
    status: 413,
  });
  const blob = await createTarGz([{ path: "hello.txt", bytes: data }]);
  await connected.uploadArchive("/tmp/kubik-boat-smoke/archive", blob);
  const archive = await connected.downloadArchive(
    "/tmp/kubik-boat-smoke/archive",
    1024,
  );
  assert.deepEqual(await extractTarGz(archive, 64 * 1024), [
    { path: "hello.txt", bytes: data },
  ]);
  assert.equal((await connected.renewTtl(240)).providerRenewed, true);
  console.log(
    JSON.stringify({
      bootMs,
      execMs: result.durationMs,
      detachedBytes: cursor.stdoutOffset,
      cancellation: true,
      fileBytes: data.length,
      archiveBytes: archive.length,
      ttlRenewed: true,
    }),
  );
} finally {
  if (cleanupJob) await session.killDetached(cleanupJob).catch(() => {});
  await session.kill();
}

const usage = await adapter.getUsageByRef!(session.nativeId);
assert.equal(usage?.exact, true);
console.log(JSON.stringify({ deleted: true, settledUsage: usage }));
