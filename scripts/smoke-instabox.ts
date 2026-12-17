import { estimateRunCostUsd } from "../convex/providers/adapter";
import { createInstaboxAdapter } from "../convex/providers/instabox";

async function main() {
  const adapter = createInstaboxAdapter();
  if (!adapter.configured()) {
    console.log(
      "[smoke:instabox] Skipped: INSTABOX_API_KEY is not set in environment.",
    );
    return;
  }

  console.log("[smoke:instabox] Creating real InstaBox sandbox...");
  const t0 = Date.now();
  const handle = await adapter.create({
    runId: `smoke-${Date.now()}`,
    attemptNumber: 1,
    timeoutSeconds: 30,
  });
  const bootMs = Date.now() - t0;

  try {
    const result = await handle.exec("uname -a && echo smoke-stderr >&2", {
      timeoutSeconds: 30,
      onStdout: (chunk) => process.stdout.write(`[stdout] ${chunk}`),
      onStderr: (chunk) => process.stderr.write(`[stderr] ${chunk}`),
    });

    const costUsd = estimateRunCostUsd(
      adapter.descriptor,
      bootMs + result.durationMs,
    );
    console.log(
      `[smoke:instabox] Completed (${handle.nativeId}) boot=${bootMs}ms exec=${result.durationMs}ms exit=${result.exitCode} cost=$${costUsd.toFixed(6)}`,
    );
    if (result.exitCode !== 0 || !result.stderr.includes("smoke-stderr")) {
      throw new Error("Unexpected InstaBox smoke output");
    }
  } finally {
    await handle.kill();
    console.log(`[smoke:instabox] Deleted ${handle.nativeId}`);
  }
}

main().catch((err) => {
  console.error("[smoke:instabox] Failed:", err);
  process.exitCode = 1;
});
