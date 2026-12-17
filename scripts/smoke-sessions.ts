import {
  createKubikClient,
  type ProviderId,
} from "../packages/sdk/src/index.ts";

async function main() {
  const baseUrl = process.env.KUBIK_HTTP_URL?.trim();
  const apiKey = process.env.KUBIK_API_KEY?.trim();

  if (!baseUrl || !apiKey) {
    console.log(
      "[smoke:sessions] Skipped: set KUBIK_HTTP_URL and KUBIK_API_KEY to run live session smoke.",
    );
    return;
  }

  const provider =
    (process.env.KUBIK_SMOKE_PROVIDER?.trim() as ProviderId | undefined) ??
    "instabox";

  const kubik = createKubikClient({
    baseUrl,
    apiKey,
  });

  console.log(`[smoke:sessions] Creating ${provider} session...`);
  await using session = await kubik.sessions.create({
    provider,
    ttlSeconds: 300,
    byok: {
      daytonaApiKey: process.env.DAYTONA_API_KEY,
      blaxelApiKey: process.env.BL_API_KEY,
      blaxelWorkspace: process.env.BL_WORKSPACE,
      instaboxApiKey: process.env.INSTABOX_API_KEY,
      boxdApiKey: process.env.BOXD_API_KEY,
      boxdRegion: process.env.BOXD_REGION,
    },
  });

  console.log(
    `[smoke:sessions] Ready session=${session.id} provider=${session.info.selectedProvider} ref=${session.info.sandboxRef}`,
  );

  await session.files.write(
    "/tmp/kubik-smoke.txt",
    "kubik-session-smoke-ok\n",
  );
  const roundTrip = await session.files.readText("/tmp/kubik-smoke.txt");
  if (roundTrip.trim() !== "kubik-session-smoke-ok") {
    throw new Error(`Unexpected file content read back: ${roundTrip}`);
  }

  const execRes = await session.exec("cat /tmp/kubik-smoke.txt");
  console.log(
    `[smoke:sessions] Foreground exec exit=${execRes.exitCode} stdout=${execRes.stdout.trim()}`,
  );

  const cmd = await session.startCommand("echo 'detached smoke step' && exit 0");
  const finished = await cmd.wait({
    onStdout: (chunk) => process.stdout.write(`[stdout] ${chunk}`),
    onStderr: (chunk) => process.stderr.write(`[stderr] ${chunk}`),
    timeoutMs: 60_000,
  });

  console.log(
    `[smoke:sessions] Detached command #${cmd.commandNumber} status=${finished.command.status} exit=${finished.command.exitCode}`,
  );
}

main().catch((err) => {
  console.error("[smoke:sessions] Failed:", err);
  process.exitCode = 1;
});
