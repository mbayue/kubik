import { estimateRunCostUsd } from "../packages/sdk/src/providers/adapter.js";
import { createModalAdapter } from "../packages/sdk/src/providers/modal.js";

async function main() {
  const adapter = createModalAdapter();
  if (!adapter.configured()) {
    console.log(
      "[smoke:modal] Skipped: MODAL_TOKEN_ID and MODAL_TOKEN_SECRET are not set in environment.",
    );
    return;
  }

  console.log("[smoke:modal] Creating real Modal sandbox...");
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
      `[smoke:modal] Completed (${handle.nativeId}) boot=${bootMs}ms exec=${result.durationMs}ms exit=${result.exitCode} cost=$${costUsd.toFixed(6)}`,
    );
    if (result.exitCode !== 0 || !result.stderr.includes("smoke-stderr")) {
      throw new Error("Unexpected Modal smoke output");
    }
  } finally {
    await handle.kill();
    console.log(`[smoke:modal] Closed ${handle.nativeId}`);
  }
}

main().catch((err) => {
  console.error("[smoke:modal] Failed:", err);
  process.exitCode = 1;
});
