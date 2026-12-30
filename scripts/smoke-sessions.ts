import { setTimeout as delay } from "node:timers/promises";
import { gunzipSync } from "node:zlib";
import {
  createKubikClient,
  type ProviderId,
} from "../packages/sdk/src/index.ts";
import { createTarGz } from "../packages/sdk/src/providers/archive.ts";
import { createSmolmachinesAdapter } from "../packages/sdk/src/providers/smolmachines.ts";
import { redactSensitiveText } from "../packages/sdk/src/redaction.ts";

const SMOL_API_ORIGIN = "https://api.smolmachines.com";
const SMOL_REQUEST_TIMEOUT_MS = 30_000;

async function timed<T>(label: string, fn: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  const value = await fn();
  console.log(`[smoke:sessions] ${label} took ${Date.now() - startedAt}ms`);
  return value;
}

function collectEnvSecrets(): string[] {
  const keys = [
    "KUBIK_API_KEY",
    "DAYTONA_API_KEY",
    "BL_API_KEY",
    "INSTABOX_API_KEY",
    "BOXD_API_KEY",
    "LUXOR_API_KEY",
    "MODAL_TOKEN_ID",
    "MODAL_TOKEN_SECRET",
    "VERCEL_TOKEN",
    "SPRITES_TOKEN",
    "ARCHIL_API_KEY",
    "BOAT_API_KEY",
    "SMOL_CLOUD_TOKEN",
  ];
  return keys
    .map((key) => process.env[key]?.trim())
    .filter((value): value is string => Boolean(value));
}

function redactErrorText(error: unknown): string {
  const raw =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  return redactSensitiveText(raw, collectEnvSecrets());
}

function toError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function assertSignedHttpsPreview(
  preview: {
    url: string;
    access: string;
    port: number;
    expiresAt: number | null;
  },
  expectedPort: number,
): void {
  if (preview.access !== "signed") {
    throw new Error(`Expected signed preview access, got ${preview.access}`);
  }
  if (preview.port !== expectedPort) {
    throw new Error(
      `Expected preview port ${expectedPort}, got ${preview.port}`,
    );
  }
  if (!URL.canParse(preview.url)) {
    throw new Error("Preview URL is not a valid URL");
  }
  const protocol = new URL(preview.url).protocol;
  if (protocol !== "https:") {
    throw new Error(`Expected https: preview URL, got ${protocol}`);
  }
  if (preview.expiresAt === null || preview.expiresAt <= Date.now()) {
    throw new Error("Expected a future expiresAt on signed Smol preview URL");
  }
}

interface SmolMachinePortsPayload {
  ports?: Array<{ port: number }>;
}

async function smolFetch(
  token: string,
  path: string,
  init: { method?: "GET" | "PUT"; body?: object } = {},
): Promise<Response> {
  return await fetch(`${SMOL_API_ORIGIN}${path}`, {
    method: init.method ?? "GET",
    redirect: "error",
    signal: AbortSignal.timeout(SMOL_REQUEST_TIMEOUT_MS),
    headers: {
      Authorization: `Bearer ${token}`,
      ...(init.body ? { "Content-Type": "application/json" } : {}),
    },
    ...(init.body ? { body: JSON.stringify(init.body) } : {}),
  });
}

async function readSmolMachinePorts(
  token: string,
  machinePath: string,
): Promise<number[]> {
  const res = await smolFetch(token, machinePath);
  if (!res.ok) {
    const body = redactSensitiveText(await res.text(), [token]);
    throw new Error(
      `Smol GET ${machinePath} failed with HTTP ${res.status}: ${body}`,
    );
  }
  const data = (await res.json()) as SmolMachinePortsPayload;
  return (data.ports ?? [])
    .map((entry) => entry.port)
    .filter((port) => Number.isInteger(port))
    .sort((a, b) => a - b);
}

/**
 * Checks whether a stale GET-then-PUT on `/v1/machines/{id}/ports` overwrites
 * another writer's concurrently added port or is rejected by the API.
 * Logs one concise redacted line for Q9 tracking without printing credentials.
 */
async function checkSmolPortsConcurrency(
  token: string,
  machineId: string,
): Promise<void> {
  const machinePath = `/v1/machines/${encodeURIComponent(machineId)}`;
  const initialPorts = await readSmolMachinePorts(token, machinePath);
  let candidate = 4101;
  while (initialPorts.includes(candidate)) candidate += 1;
  const portA = candidate;
  candidate += 1;
  while (initialPorts.includes(candidate)) candidate += 1;
  const portB = candidate;

  const putPorts = async (ports: number[]): Promise<Response> =>
    await smolFetch(token, `${machinePath}/ports`, {
      method: "PUT",
      body: { ports: ports.map((port) => ({ port })) },
    });

  // 1. Open/publish port A.
  const putA = await putPorts([...initialPorts, portA]);
  if (!putA.ok) {
    const body = redactSensitiveText(await putA.text(), [token]);
    throw new Error(`Smol PUT port A failed with HTTP ${putA.status}: ${body}`);
  }

  // 2. Stale reader captures the ports list before port B is published.
  const stalePorts = await readSmolMachinePorts(token, machinePath);
  if (!stalePorts.includes(portA) || stalePorts.includes(portB)) {
    throw new Error(
      `Unexpected ports after publishing port A: ${JSON.stringify(stalePorts)}`,
    );
  }

  // 3. Another writer publishes port B.
  const putB = await putPorts([...stalePorts, portB]);
  if (!putB.ok) {
    const body = redactSensitiveText(await putB.text(), [token]);
    throw new Error(`Smol PUT port B failed with HTTP ${putB.status}: ${body}`);
  }
  const portsAfterB = await readSmolMachinePorts(token, machinePath);
  if (!portsAfterB.includes(portA) || !portsAfterB.includes(portB)) {
    throw new Error(
      `Expected both port A and port B before stale PUT, got ${JSON.stringify(portsAfterB)}`,
    );
  }

  // 4. Stale writer PUTs the stale list from before port B was added.
  const stalePut = await putPorts(stalePorts);
  const stalePutBody = await stalePut.text().catch(() => "");
  const stalePutStatus = stalePut.status;
  const staleWriteSucceeded = stalePutStatus >= 200 && stalePutStatus < 300;
  // Only 409/412/422 counts as a stale-write rejection; any other non-2xx
  // response (400/401/403/404/429/5xx) is an auth, rate-limit, or server
  // failure and must fail the probe instead of reading as "rejected".
  const staleWriteRejected = [409, 412, 422].includes(stalePutStatus);
  if (!staleWriteSucceeded && !staleWriteRejected) {
    throw new Error(
      `Smol stale PUT failed with HTTP ${stalePutStatus}: ${redactSensitiveText(stalePutBody, [token])}`,
    );
  }

  // 5. Inspect whether port B disappeared or survived.
  const finalPorts = await readSmolMachinePorts(token, machinePath);
  const portBStillPresent = finalPorts.includes(portB);
  const outcome = staleWriteSucceeded
    ? portBStillPresent
      ? "preserved"
      : "overwritten"
    : portBStillPresent
      ? "rejected"
      : "rejected_but_missing";

  console.log(
    `[smoke:sessions] smolmachines ports concurrency check: date=${new Date().toISOString().slice(0, 10)} outcome=${outcome} stalePutStatus=${stalePutStatus} portA=${portA} portB=${portB} portBStillPresent=${portBStillPresent} finalPorts=${JSON.stringify(finalPorts)}`,
  );
}

/**
 * Direct Smol Machines Session smoke using `kubik-probe-` machine naming so
 * maintainers can validate Session create, exec, file transfer, detached
 * start/poll/kill, signed preview URLs, and stale ports PUT behavior live.
 */
async function runSmolmachinesDirectSmoke(token: string): Promise<void> {
  const adapter = createSmolmachinesAdapter(
    globalThis.fetch,
    { SMOL_CLOUD_TOKEN: token },
    "kubik-probe-",
  );
  if (!adapter.createSessionSandbox) {
    throw new Error("Smol Machines adapter does not implement Sessions");
  }

  console.log("[smoke:sessions] Creating direct smolmachines session...");
  const sessionExpiresAt = Date.now() + 300_000;
  const handle = await timed("Smol direct create", () =>
    adapter.createSessionSandbox!(
      {
        sessionId: "smoke-sessions-smolmachines",
        ttlSeconds: 300,
        maxTtlSeconds: 300,
        attemptNumber: 1,
      },
      { smolmachinesApiKey: token, byokOnly: true },
    ),
  );

  let primaryError: unknown;
  let killError: Error | undefined;
  try {
    console.log(
      `[smoke:sessions] Direct smolmachines ready ref=${handle.nativeId}`,
    );

    const execRes = await timed("Smol foreground exec", async () => {
      await handle.exec("mkdir -p /tmp/kubik-smoke-cwd", {
        timeoutSeconds: 30,
      });
      return await handle.exec("pwd && printf 'smol-exec-ok\\n'", {
        cwd: "/tmp/kubik-smoke-cwd",
        timeoutSeconds: 30,
      });
    });
    if (
      execRes.exitCode !== 0 ||
      execRes.stdout.trim() !== "/tmp/kubik-smoke-cwd\nsmol-exec-ok"
    ) {
      throw new Error(
        `Unexpected Smol foreground exec result: exit=${execRes.exitCode}`,
      );
    }

    await timed("Smol file round trip", async () => {
      const payload = new TextEncoder().encode("kubik-smol-smoke-ok\n");
      await handle.writeFile("/tmp/kubik-smol-smoke.txt", payload);
      const readBack = await handle.readFile("/tmp/kubik-smol-smoke.txt", 1024);
      const text = new TextDecoder().decode(readBack);
      if (text !== "kubik-smol-smoke-ok\n") {
        throw new Error(
          `Unexpected Smol file content: ${JSON.stringify(text)}`,
        );
      }
    });

    await timed("Smol detached start/poll/kill", async () => {
      if (
        !handle.startDetached ||
        !handle.pollDetached ||
        !handle.killDetached
      ) {
        throw new Error("Smol handle does not implement detached commands");
      }
      const { remoteCommandRef } = await handle.startDetached(
        "printf 'smol-detached-ready\\n'; printf 'smol-detached-err\\n' >&2; sleep 60",
      );
      let stdoutOffset = 0;
      let stderrOffset = 0;
      let stdout = "";
      let stderr = "";
      let sawRunning = false;
      const startDeadline = Date.now() + 15_000;
      while (Date.now() < startDeadline) {
        const poll = await handle.pollDetached(remoteCommandRef, {
          stdoutOffset,
          stderrOffset,
          maxBytes: 65_536,
        });
        stdout += poll.stdoutChunk;
        stderr += poll.stderrChunk;
        stdoutOffset = poll.nextStdoutOffset;
        stderrOffset = poll.nextStderrOffset;
        if (poll.status === "lost") {
          throw new Error("Smol detached command was reported lost");
        }
        if (stdout.includes("smol-detached-ready")) {
          sawRunning = poll.status === "running";
          break;
        }
        await delay(500);
      }
      if (!stdout.includes("smol-detached-ready") || !sawRunning) {
        throw new Error("Smol detached command did not reach running state");
      }

      await handle.killDetached(remoteCommandRef);
      let finalStatus: string = "running";
      let finalExit: number | undefined;
      const killDeadline = Date.now() + 15_000;
      while (Date.now() < killDeadline) {
        const poll = await handle.pollDetached(remoteCommandRef, {
          stdoutOffset,
          stderrOffset,
          maxBytes: 65_536,
        });
        stdout += poll.stdoutChunk;
        stderr += poll.stderrChunk;
        stdoutOffset = poll.nextStdoutOffset;
        stderrOffset = poll.nextStderrOffset;
        finalStatus = poll.status;
        finalExit = poll.exitCode;
        if (poll.status === "exited") break;
        if (poll.status === "lost") {
          throw new Error("Smol detached command became lost after kill");
        }
        await delay(500);
      }
      if (finalStatus !== "exited") {
        throw new Error(
          `Smol detached command did not exit after kill (status=${finalStatus})`,
        );
      }
      // The adapter reports a killed detached command as exit code 143
      // (SIGTERM), so any other exit code breaks the kill contract.
      if (finalExit !== 143) {
        throw new Error(
          `Smol detached command did not report exit code 143 after kill (got ${finalExit ?? "none"})`,
        );
      }
      console.log(
        `[smoke:sessions] smolmachines detached kill: status=${finalStatus} exit=${finalExit ?? "none"} sawStderr=${stderr.includes("smol-detached-err")}`,
      );
    });

    await timed("Smol signed preview URL", async () => {
      if (!handle.getPreviewUrl) {
        throw new Error("Smol handle does not implement getPreviewUrl");
      }
      const preview = await handle.getPreviewUrl(3000, {
        access: "signed",
        ttlSeconds: 120,
        sessionExpiresAt,
      });
      assertSignedHttpsPreview(preview, 3000);
      console.log(
        `[smoke:sessions] smolmachines preview check: protocol=https: access=${preview.access} port=${preview.port} hasFutureExpiry=true`,
      );
    });

    await timed("Smol ports concurrency check", () =>
      checkSmolPortsConcurrency(token, handle.nativeId),
    );
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      await timed("Smol direct kill", () => handle.kill());
    } catch (error) {
      if (primaryError === undefined) {
        // Deferred so the throw stays out of the finally block; it rethrows
        // right after the try statement, on the only path that reaches it.
        killError = toError(error);
      } else {
        console.error(
          "[smoke:sessions] Smol direct kill failed (primary error preserved):",
          redactErrorText(error),
        );
      }
    }
  }
  if (killError !== undefined) {
    throw killError;
  }

  const usage = await adapter
    .getUsageByRef?.(handle.nativeId, {
      smolmachinesApiKey: token,
      byokOnly: true,
    })
    .catch(() => null);
  console.log(
    `[smoke:sessions] Direct smolmachines closed costUsd=${usage?.costUsd ?? "null"} exact=${usage?.exact ?? "null"}`,
  );
}

async function runRemoteSessionSmoke(
  baseUrl: string,
  apiKey: string,
  provider: ProviderId,
  smolToken?: string,
): Promise<void> {
  const kubik = createKubikClient({
    baseUrl,
    apiKey,
  });
  const envSecrets = collectEnvSecrets();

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
        smolmachinesApiKey: smolToken,
      },
    }),
  );

  let primaryError: unknown;
  let closeError: Error | undefined;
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
    const execStdout = redactSensitiveText(execRes.stdout.trim(), envSecrets);
    console.log(
      `[smoke:sessions] Foreground exec exit=${execRes.exitCode} stdout=${JSON.stringify(execStdout)}`,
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
        onStdout: (chunk) =>
          process.stdout.write(
            `[stdout] ${redactSensitiveText(chunk, envSecrets)}`,
          ),
        onStderr: (chunk) =>
          process.stderr.write(
            `[stderr] ${redactSensitiveText(chunk, envSecrets)}`,
          ),
        timeoutMs: 60_000,
      }),
    );
    console.log(
      `[smoke:sessions] Detached command #${cmd.commandNumber} status=${finished.command.status} exit=${finished.command.exitCode}`,
    );
    if (finished.command.exitCode !== 3) {
      throw new Error("Detached command did not report its real exit code");
    }

    if (provider === "smolmachines") {
      await timed("Smol detached kill", async () => {
        const longCmd = await session.startCommand(
          "printf 'kill-check-ready\\n'; sleep 60",
        );
        const deadline = Date.now() + 20_000;
        let sawOutput = false;
        while (Date.now() < deadline) {
          const detail = await longCmd.get();
          if (
            detail.logs.some((log) => log.text.includes("kill-check-ready"))
          ) {
            sawOutput = true;
            break;
          }
          await delay(1000);
        }
        if (!sawOutput) {
          throw new Error("Detached kill check command did not emit output");
        }
        await longCmd.kill();
        const killed = await longCmd.wait({ timeoutMs: 30_000 });
        console.log(
          `[smoke:sessions] Detached kill command #${longCmd.commandNumber} status=${killed.command.status} exit=${killed.command.exitCode}`,
        );
      });

      await timed("Smol signed preview URL", async () => {
        const preview = await session.getPreviewUrl(3000, {
          access: "signed",
          ttlSeconds: 120,
        });
        assertSignedHttpsPreview(preview, 3000);
        console.log(
          `[smoke:sessions] smolmachines preview check: protocol=https: access=${preview.access} port=${preview.port} hasFutureExpiry=true`,
        );
      });

      // No ports concurrency check here: hosted Kubik assigns `kubik-<uuid>` machine names and tears them down in `finally`.
    }

    const renewed = await timed("Renew TTL", () => session.renewTtl(600));
    console.log(
      `[smoke:sessions] Renewed ttl=${renewed.ttlSeconds}s providerRenewed=${renewed.providerRenewed}${renewed.note ? ` note=${JSON.stringify(renewed.note)}` : ""}`,
    );
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      const closed = await timed("Close", () => session.close());
      console.log(
        `[smoke:sessions] Closed status=${closed.status} costUsd=${closed.costUsd} settledCostUsd=${closed.settledCostUsd} costSettled=${closed.costSettled}`,
      );
    } catch (error) {
      if (primaryError !== undefined) {
        console.error(
          "[smoke:sessions] Close failed (primary error preserved):",
          redactErrorText(error),
        );
      } else {
        const status = (error as { status?: number }).status;
        if (status === 404) {
          console.log(
            "[smoke:sessions] Close skipped: session already closed or missing",
          );
        } else if (status === 409) {
          // A 409 counts as already closed only when the session itself
          // reports a terminal status; any other 409 is a real failure.
          const detail = await session.refresh();
          const sessionStatus = detail.session.status;
          if (sessionStatus === "closed" || sessionStatus === "killed") {
            console.log(
              "[smoke:sessions] Close skipped: session already closed or missing",
            );
          } else {
            // Deferred so the rethrow stays out of the finally block.
            closeError = toError(error);
          }
        } else {
          closeError = toError(error);
        }
      }
    }
  }
  if (closeError !== undefined) {
    throw closeError;
  }
}

async function main() {
  const baseUrl = process.env.KUBIK_HTTP_URL?.trim();
  const apiKey = process.env.KUBIK_API_KEY?.trim();
  const smolToken = process.env.SMOL_CLOUD_TOKEN?.trim();
  const explicitProvider = process.env.KUBIK_SMOKE_PROVIDER?.trim() as
    ProviderId | undefined;

  const hasRemote = Boolean(baseUrl && apiKey);
  if (!hasRemote && !smolToken) {
    console.log(
      "[smoke:sessions] Skipped: set KUBIK_HTTP_URL and KUBIK_API_KEY (or SMOL_CLOUD_TOKEN for direct Smol Machines smoke).",
    );
    return;
  }

  if (hasRemote) {
    const provider = explicitProvider ?? "instabox";
    await runRemoteSessionSmoke(baseUrl!, apiKey!, provider, smolToken);
    if (smolToken) {
      if (explicitProvider === undefined) {
        await runSmolmachinesDirectSmoke(smolToken);
      } else if (explicitProvider !== "smolmachines") {
        console.log(
          `[smoke:sessions] Direct smolmachines probe skipped: KUBIK_SMOKE_PROVIDER=${explicitProvider} was explicitly requested.`,
        );
      }
    }
    return;
  }

  if (explicitProvider && explicitProvider !== "smolmachines") {
    console.log(
      `[smoke:sessions] Skipped: KUBIK_SMOKE_PROVIDER=${explicitProvider} requires KUBIK_HTTP_URL and KUBIK_API_KEY.`,
    );
    return;
  }

  await runSmolmachinesDirectSmoke(smolToken!);
}

main().catch((err: unknown) => {
  console.error("[smoke:sessions] Failed:", redactErrorText(err));
  process.exitCode = 1;
});
