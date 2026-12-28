import { gunzipSync } from "node:zlib";
import {
  createKubikClient,
  type ProviderId,
} from "../packages/sdk/src/index.ts";
import { createTarGz } from "../packages/sdk/src/providers/archive.ts";

async function timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  const value = await fn();
  console.log(`[smoke:sessions] ${label} took ${Date.now() - startedAt}ms`);
  return value;
}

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
  const session = await timed("Create", () =>
    kubik.sessions.create({
      provider,
      ttlSeconds: 300,
      byok: {
        daytonaApiKey: process.env.DAYTONA_API_KEY,
        blaxelApiKey: process.env.BL_API_KEY,
        blaxelWorkspace: process.env.BL_WORKSPACE,
        instaboxApiKey: process.env.INSTABOX_API_KEY,
        boxdApiKey: process.env.BOXD_API_KEY,
        boxdRegion: process.env.BOXD_REGION,
        luxorApiKey: process.env.LUXOR_API_KEY,
        modalTokenId: process.env.MODAL_TOKEN_ID,
        modalTokenSecret: process.env.MODAL_TOKEN_SECRET,
        modalEnvironment: process.env.MODAL_ENVIRONMENT,
        vercelToken: process.env.VERCEL_TOKEN,
        vercelTeamId: process.env.VERCEL_TEAM_ID,
        vercelProjectId: process.env.VERCEL_PROJECT_ID,
        spritesToken: process.env.SPRITES_TOKEN,
        archilApiKey: process.env.ARCHIL_API_KEY,
        archilRegion: process.env.ARCHIL_REGION,
        boatApiKey: process.env.BOAT_API_KEY,
      },
    }),
  );

  try {
    console.log(
      `[smoke:sessions] Ready session=${session.id} provider=${session.info.selectedProvider} ref=${session.info.sandboxRef}`,
    );

    await timed("File round trip", async () => {
      await session.files.write(
        "/tmp/kubik-smoke.txt",
        "kubik-session-smoke-ok\n",
      );
      const roundTrip = await session.files.readText("/tmp/kubik-smoke.txt");
      if (roundTrip.trim() !== "kubik-session-smoke-ok") {
        throw new Error(`Unexpected file content read back: ${roundTrip}`);
      }
    });

    const execRes = await timed("Foreground exec with cwd", async () => {
      await session.exec("mkdir -p /tmp/kubik-smoke-cwd");
      return await session.exec("pwd && cat ../kubik-smoke.txt", {
        cwd: "/tmp/kubik-smoke-cwd",
      });
    });
    console.log(
      `[smoke:sessions] Foreground exec exit=${execRes.exitCode} stdout=${JSON.stringify(execRes.stdout.trim())}`,
    );
    if (
      execRes.exitCode !== 0 ||
      execRes.stdout.trim() !== "/tmp/kubik-smoke-cwd\nkubik-session-smoke-ok"
    ) {
      throw new Error("Foreground exec did not run in the requested cwd");
    }

    await timed("Archive round trip", async () => {
      const tarGz = await createTarGz([
        {
          path: "nested/hello.txt",
          bytes: new TextEncoder().encode("archive-smoke-ok\n"),
        },
      ]);
      await session.files.uploadArchive("/tmp/kubik-smoke-arc", tarGz);
      const downloaded = await session.files.downloadArchive(
        "/tmp/kubik-smoke-arc",
      );
      // GNU tar emits a "./" entry that extractTarGz rejects, so inspect the raw tar instead.
      const tar = new TextDecoder().decode(gunzipSync(downloaded));
      if (
        !tar.includes("nested/hello.txt") ||
        !tar.includes("archive-smoke-ok\n")
      ) {
        throw new Error("Archive round trip lost nested/hello.txt");
      }
    });

    const cmd = await session.startCommand(
      "echo 'detached smoke step'; echo 'detached smoke stderr' >&2; sleep 2; exit 3",
    );
    const finished = await timed("Detached command", () =>
      cmd.wait({
        onStdout: (chunk) => process.stdout.write(`[stdout] ${chunk}`),
        onStderr: (chunk) => process.stderr.write(`[stderr] ${chunk}`),
        timeoutMs: 60_000,
      }),
    );
    console.log(
      `[smoke:sessions] Detached command #${cmd.commandNumber} status=${finished.command.status} exit=${finished.command.exitCode}`,
    );
    if (finished.command.exitCode !== 3) {
      throw new Error("Detached command did not report its real exit code");
    }

    const renewed = await timed("Renew TTL", () => session.renewTtl(600));
    console.log(
      `[smoke:sessions] Renewed ttl=${renewed.ttlSeconds}s providerRenewed=${renewed.providerRenewed}${renewed.note ? ` note=${JSON.stringify(renewed.note)}` : ""}`,
    );
  } finally {
    const closed = await timed("Close", () => session.close()).catch(
      (error: unknown) => {
        const status = (error as { status?: number }).status;
        if (status === 404 || status === 409) return null;
        throw error;
      },
    );
    if (closed) {
      console.log(
        `[smoke:sessions] Closed status=${closed.status} costUsd=${closed.costUsd} settledCostUsd=${closed.settledCostUsd} costSettled=${closed.costSettled}`,
      );
    } else {
      console.log(
        "[smoke:sessions] Close skipped: session already closed or missing",
      );
    }
  }
}

main().catch((err) => {
  console.error("[smoke:sessions] Failed:", err);
  process.exitCode = 1;
});
