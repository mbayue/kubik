import { createDockerAdapter } from "../convex/providers/docker";

async function main() {
  const adapter = createDockerAdapter();
  if (!adapter.configured()) {
    console.log("[smoke:docker] Skipped. Set KUBIK_DOCKER_ENABLED=1 to run.");
    return;
  }

  console.log("[smoke:docker] Creating a local container on the host kernel.");
  const handle = await adapter.create({
    runId: `smoke-${Date.now()}`,
    attemptNumber: 1,
    timeoutSeconds: 30,
  });
  try {
    const result = await handle.exec(
      "echo smoke-stdout; echo smoke-stderr >&2",
      {
        timeoutSeconds: 30,
        onStdout: (chunk) => process.stdout.write(`[stdout] ${chunk}`),
        onStderr: (chunk) => process.stderr.write(`[stderr] ${chunk}`),
      },
    );
    if (
      result.exitCode !== 0 ||
      result.stdout.trim() !== "smoke-stdout" ||
      result.stderr.trim() !== "smoke-stderr"
    ) {
      throw new Error("Unexpected Docker smoke output");
    }
  } finally {
    await handle.kill();
    console.log("[smoke:docker] Deleted the container.");
  }
}

main().catch((error) => {
  console.error("[smoke:docker] Failed", error);
  process.exitCode = 1;
});
