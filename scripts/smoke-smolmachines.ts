import { createSmolmachinesAdapter } from "../packages/sdk/src/providers/smolmachines";

async function smoke() {
  const adapter = createSmolmachinesAdapter(
    undefined,
    undefined,
    "kubik-probe-",
  );
  if (!adapter.configured()) {
    console.error("Set SMOL_CLOUD_TOKEN before running this smoke test.");
    process.exitCode = 1;
    return;
  }
  const handle = await adapter.create({
    runId: "smolmachines-smoke",
    attemptNumber: 1,
    timeoutSeconds: 30,
  });
  try {
    const result = await handle.exec(
      "printf 'stdout\\n'; printf 'stderr\\n' >&2",
      { timeoutSeconds: 30 },
    );
    if (
      result.exitCode !== 0 ||
      result.stdout !== "stdout\n" ||
      result.stderr !== "stderr\n"
    ) {
      throw new Error("Unexpected command result");
    }
  } finally {
    await handle.kill();
  }
  console.log("PASS Smol Machines create, exec and delete");
}

await smoke().catch(() => {
  console.error("FAIL Smol Machines create, exec or delete");
  process.exitCode = 1;
});
