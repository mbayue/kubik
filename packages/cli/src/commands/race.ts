import {
  createAbortError,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
  isAbortError,
  type KubikClient,
  type RaceDetail,
  type RaceOptions,
} from "@kubik-dev/sdk";
import { CliError } from "../errors.js";
import {
  formatDurationMs,
  formatKeyValue,
  formatTable,
  formatUsd,
  writeJson,
} from "../output.js";
import type { CliCommandContext } from "./context.js";
import {
  createInterruptState,
  exitCodeForSignal,
  requireRemoteMode,
  sleepWithSignal,
  writeInterruptedError,
} from "./shared.js";

interface WaitForRaceOptions {
  signal?: AbortSignal;
  waitTimeoutMs: number;
  pollIntervalMs: number;
}

/** Polls `client.getRace` until the Race leaves the `running` status. */
async function waitForRaceDetail(
  client: KubikClient,
  raceId: string,
  opts: WaitForRaceOptions,
): Promise<RaceDetail> {
  const deadline = Date.now() + opts.waitTimeoutMs;
  for (;;) {
    if (opts.signal?.aborted) {
      throw createAbortError();
    }
    const detail = await client.getRace(raceId, { signal: opts.signal });
    if (detail.status !== "running") {
      return detail;
    }
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new CliError(
        "timeout",
        `Timed out after ${opts.waitTimeoutMs}ms waiting for race ${raceId} to complete.`,
        {
          hint: "Increase --wait-timeout-ms, or submit with --no-wait and poll with `kubik race get <raceId>` (Remote mode).",
          details: { raceId, waitTimeoutMs: opts.waitTimeoutMs },
        },
      );
    }
    await sleepWithSignal(
      Math.min(opts.pollIntervalMs, remainingMs),
      opts.signal,
    );
  }
}

/** Human rendering of a Race detail: summary, lane table, and Fastest/Cheapest winners. */
function formatRaceHuman(
  detail: RaceDetail,
  knownSecrets: readonly string[],
): string {
  const race = detail.race;
  let out = formatKeyValue(
    [
      ["raceId", race._id],
      ["status", detail.status],
      ["command", race.command],
      ["providers", race.providerIds.join(", ")],
      ["completed", `${detail.completedCount}/${detail.totalCount}`],
      ["fastest", detail.fastestProviderId ?? "-"],
      ["cheapest", detail.cheapestProviderId ?? "-"],
    ],
    knownSecrets,
  );
  if (detail.lanes.length > 0) {
    out += formatTable(
      ["Provider", "Run ID", "Status", "Boot", "Exec", "Exit", "Cost"],
      detail.lanes.map((lane) => [
        lane.run.selectedProvider ?? "-",
        lane.run._id,
        lane.run.status,
        formatDurationMs(lane.run.bootMs),
        formatDurationMs(lane.run.execMs),
        lane.run.exitCode,
        formatUsd(lane.run.costUsd),
      ]),
      knownSecrets,
    );
  }
  return out;
}

function buildRaceOptions(ctx: CliCommandContext): RaceOptions {
  const flags = ctx.parsed.flags;
  const timeoutSeconds =
    flags.timeoutSeconds ?? ctx.config.defaultTimeoutSeconds;
  return {
    command: ctx.parsed.commandText ?? ctx.parsed.positionals.join(" "),
    providers: flags.providers ?? [],
    ...(flags.runtime !== undefined ? { runtime: flags.runtime } : {}),
    ...(flags.size !== undefined ? { size: flags.size } : {}),
    ...(flags.require !== undefined ? { require: flags.require } : {}),
    ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
    ...(flags.visibility !== undefined ? { visibility: flags.visibility } : {}),
    ...(flags.idempotencyKey !== undefined
      ? { idempotencyKey: flags.idempotencyKey }
      : {}),
  };
}

async function raceGet(
  ctx: CliCommandContext,
  raceId: string,
): Promise<number> {
  requireRemoteMode(ctx, "race get");
  const { io, config, client, json } = ctx;
  const knownSecrets = config.knownSecrets;
  const detail = await client.getRace(raceId);

  if (json) {
    writeJson(io, { ok: true, race: detail }, knownSecrets);
  } else {
    io.stdout.write(formatRaceHuman(detail, knownSecrets));
  }
  return 0;
}

async function raceCreate(ctx: CliCommandContext): Promise<number> {
  const { io, config, client, parsed, json, deps } = ctx;
  const knownSecrets = config.knownSecrets;
  const flags = parsed.flags;

  const providers = flags.providers;
  if (!providers || providers.length < 2 || providers.length > 4) {
    throw new CliError(
      "bad_request",
      "kubik race requires --providers with 2 to 4 distinct Provider IDs.",
      {
        hint: "Example: kubik race --providers daytona,instabox -- uname -a",
      },
    );
  }

  const created = await client.race(buildRaceOptions(ctx));

  if (flags.wait === false) {
    // --no-wait: never call client.closeAll() here; in Standalone mode it would
    // kill the just-submitted Race lanes because client state is in-process.
    ctx.detached = true;
    if (json) {
      writeJson(io, { ok: true, race: created }, knownSecrets);
    } else {
      io.stdout.write(
        formatKeyValue(
          [
            ["raceId", created.raceId],
            ["runs", created.runIds.length],
            ["deduplicated", created.deduplicated],
          ],
          knownSecrets,
        ),
      );
    }
    return 0;
  }

  const waitTimeoutMs =
    flags.waitTimeoutMs ?? deps.waitTimeoutMs ?? DEFAULT_WAIT_TIMEOUT_MS;
  const pollIntervalMs = deps.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
  const controller = new AbortController();
  const interrupt = createInterruptState();

  const unregister = io.signals?.register((signal) => {
    if (interrupt.signal !== null) {
      return;
    }
    interrupt.signal = signal;
    controller.abort();
  });

  let detail: RaceDetail;
  try {
    detail = await waitForRaceDetail(client, created.raceId, {
      signal: controller.signal,
      waitTimeoutMs,
      pollIntervalMs,
    });
  } catch (error) {
    const signal = interrupt.signal;
    if (signal !== null && (isAbortError(error) || controller.signal.aborted)) {
      writeInterruptedError(
        ctx,
        `Interrupted by ${signal} while waiting for race ${created.raceId}; lanes keep running server-side.`,
      );
      return exitCodeForSignal(signal);
    }
    throw error;
  } finally {
    unregister?.();
  }

  if (json) {
    writeJson(io, { ok: true, race: detail }, knownSecrets);
  } else {
    io.stdout.write(formatRaceHuman(detail, knownSecrets));
  }
  return detail.status === "completed" ? 0 : 1;
}

/** `kubik race <command>` and `kubik race get <raceId>`. */
export async function raceCommand(ctx: CliCommandContext): Promise<number> {
  if (ctx.parsed.subcommand === "get") {
    return await raceGet(ctx, ctx.parsed.positionals[0]);
  }
  return await raceCreate(ctx);
}
