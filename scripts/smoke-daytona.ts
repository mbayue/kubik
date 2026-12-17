import { estimateRunCostUsd } from "../convex/providers/adapter";
import { createDaytonaAdapter } from "../convex/providers/daytona";

async function main() {
  const adapter = createDaytonaAdapter();
  if (!adapter.configured()) {
    console.log(
      "[smoke:daytona] Skipped: DAYTONA_API_KEY is not set in environment.",
    );
    return;
  }

  console.log("[smoke:daytona] Creating real Daytona sandbox...");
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
      `[smoke:daytona] Completed (${handle.nativeId}) boot=${bootMs}ms exec=${result.durationMs}ms exit=${result.exitCode} cost=$${costUsd.toFixed(6)}`,
    );
    if (result.exitCode !== 0 || !result.stderr.includes("smoke-stderr")) {
      throw new Error("Unexpected Daytona smoke output");
    }
  } finally {
    await handle.kill();
    console.log(`[smoke:daytona] Deleted ${handle.nativeId}`);
  }
}

main().catch((err) => {
  console.error("[smoke:daytona] Failed:", err);
  process.exitCode = 1;
});
