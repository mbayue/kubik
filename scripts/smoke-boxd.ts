import { estimateRunCostUsd } from "../convex/providers/adapter";
import { createBoxdAdapter } from "../convex/providers/boxd";

async function main() {
  const adapter = createBoxdAdapter();
  if (!adapter.configured()) {
    console.log(
      "[smoke:boxd] Skipped: BOXD_API_KEY is not set in environment.",
    );
    return;
  }

  console.log("[smoke:boxd] Creating real Boxd sandbox...");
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
      `[smoke:boxd] Completed (${handle.nativeId}) boot=${bootMs}ms exec=${result.durationMs}ms exit=${result.exitCode} cost=$${costUsd.toFixed(6)}`,
    );
    if (result.exitCode !== 0 || !result.stderr.includes("smoke-stderr")) {
      throw new Error("Unexpected Boxd smoke output");
    }
  } finally {
    await handle.kill();
    console.log(`[smoke:boxd] Deleted ${handle.nativeId}`);
  }
}

main().catch((err) => {
  console.error("[smoke:boxd] Failed:", err);
  process.exitCode = 1;
});
