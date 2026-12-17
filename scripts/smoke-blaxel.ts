import { estimateRunCostUsd } from "../convex/providers/adapter";
import { createBlaxelAdapter } from "../convex/providers/blaxel";

async function main() {
  const adapter = createBlaxelAdapter();
  if (!adapter.configured()) {
    console.log(
      "[smoke:blaxel] Skipped: BL_API_KEY and BL_WORKSPACE are not both set in environment.",
    );
    return;
  }

  console.log("[smoke:blaxel] Creating real Blaxel sandbox...");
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
      `[smoke:blaxel] Completed (${handle.nativeId}) boot=${bootMs}ms exec=${result.durationMs}ms exit=${result.exitCode} cost=$${costUsd.toFixed(6)}`,
    );
    if (result.exitCode !== 0 || !result.stderr.includes("smoke-stderr")) {
      throw new Error("Unexpected Blaxel smoke output");
    }
  } finally {
    await handle.kill();
    console.log(`[smoke:blaxel] Deleted ${handle.nativeId}`);
  }
}

main().catch((err) => {
  console.error("[smoke:blaxel] Failed:", err);
  process.exitCode = 1;
});
