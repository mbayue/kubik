// Run with: npm run smoke:cancel <provider>
// (node --env-file=.env.convex --import ./scripts/node-ts-resolve.mjs scripts/smoke-cancelled-create.ts <provider>)
// Cancels a create mid-flight for the Providers `smoke:network` does not
// cover: boxd, luxor, modal, vercel, sprites, archil and boat. A pass means a
// sandbox was really made and its delete confirmed: the cleanup settled (or
// its follow-up did) with something found and deleted. A report that says
// nothing was made only moves the probe to the next, longer abort delay, so
// a Provider whose lookup outlasts the early delays still gets a real
// in-flight cancel. Vercel's and Archil's peer SDKs need Node 22.19+ and do
// not load under Bun, so this runs under Node.
import {
  ProviderAdapterError,
  type PendingCleanupMetadata,
  type ReconcileReport,
  type SandboxProviderAdapter,
  type SessionSandboxHandle,
} from "../packages/sdk/src/providers/adapter.js";
import { redactSensitiveText } from "../packages/sdk/src/redaction.js";

const STEP = "[smoke:cancel]";
/** Abort delays that move the cancel across the create's own phases. */
const ABORT_DELAYS_MS = [600, 250, 1500, 3000] as const;
/** Bound for one follow-up or final-report wait: a late delete must settle inside it. */
const FOLLOW_UP_WAIT_MS = 90_000;

type CancelProviderId =
  "boxd" | "luxor" | "modal" | "vercel" | "sprites" | "archil" | "boat";

const secretValues = Object.entries(process.env)
  .filter((entry): entry is [string, string] => {
    const value = entry[1];
    return (
      /KEY|TOKEN|SECRET|PASSWORD/i.test(entry[0]) &&
      value !== undefined &&
      value.length > 7
    );
  })
  .map(([, value]) => value);

/** Prints fixed labels, timings and redacted error text, never a credential. */
const say = (text: unknown): void => {
  console.log(`${STEP} ${redactSensitiveText(String(text), secretValues)}`);
};

function describeError(error: unknown): string {
  if (error instanceof ProviderAdapterError) {
    return `${error.failureClass} ${error.status ?? "no status"}: ${error.message}`;
  }
  return error instanceof Error ? error.message : String(error);
}

process.on("unhandledRejection", (error: unknown) => {
  say(`UNHANDLED REJECTION ${describeError(error)}`);
  process.exitCode = 1;
});

interface CleanupEntry {
  report: Promise<ReconcileReport>;
  meta?: PendingCleanupMetadata;
}

/** One request the counting fetch saw: never a URL, a header or a body. */
interface FetchRecord {
  method: string;
  status: number;
  at: number;
}

const countingFetchFor =
  (records: FetchRecord[]): typeof globalThis.fetch =>
  async (input, init) => {
    const response = await globalThis.fetch(input, init);
    records.push({
      method: (init?.method ?? "GET").toUpperCase(),
      status: response.status,
      at: Date.now(),
    });
    return response;
  };

/** Waits for a late report inside the follow-up bound, never unbounded. */
async function readWithBound<T>(pending: Promise<T>, fallback: T): Promise<T> {
  return await Promise.race([
    pending,
    new Promise<T>((resolve) => {
      setTimeout(() => resolve(fallback), FOLLOW_UP_WAIT_MS).unref();
    }),
  ]);
}

/**
 * Awaits one tracked cleanup and judges it. Returns "tracked" only when a
 * sandbox was really made and its delete confirmed; "made-nothing" when the
 * report proves nothing was created, so the next delay gets a chance.
 */
async function judgeCleanupEntry(
  entry: CleanupEntry,
  abortedAt: number,
): Promise<"tracked" | "made-nothing"> {
  const report = await entry.report;
  // When the bounded report ran out of budget, the uncapped final report on
  // the same registration carries the real outcome.
  const effective =
    report.status === "incomplete" &&
    report.reason === "budget" &&
    entry.meta?.finalReport !== undefined
      ? await readWithBound(entry.meta.finalReport, report)
      : report;
  const followUp =
    entry.meta?.followUp !== undefined
      ? await readWithBound<"settled" | "unconfirmed" | "timed out">(
          entry.meta.followUp,
          "timed out",
        )
      : "none";
  say(
    `cleanup ${effective.status} reason=${effective.reason ?? "-"} found=${effective.found} deleted=${effective.deleted} followUp=${followUp} after ${Date.now() - abortedAt}ms`,
  );
  for (const failure of effective.failures) {
    say(`  failure phase=${failure.phase} ${describeError(failure.error)}`);
  }
  const deleteConfirmed =
    effective.status === "settled" || followUp === "settled";
  if (!deleteConfirmed) {
    // A sandbox may still exist and nobody confirmed its delete.
    process.exitCode = 1;
    return "made-nothing";
  }
  if (effective.found >= 1 && effective.deleted >= 1) return "tracked";
  say("nothing was made under this abort timing");
  return "made-nothing";
}

/**
 * Aborts one session create mid-flight. Returns "tracked" when the tracked
 * cleanup proved a made-and-deleted sandbox, "made-nothing" or "no-report"
 * when the probe should try a later delay, "early" when the create finished
 * before the abort, and "leaked" when a delete was never confirmed.
 */
async function attempt(
  adapter: SandboxProviderAdapter,
  delayMs: number,
  tries: number,
  fetchRecords: FetchRecord[] | undefined,
): Promise<"early" | "no-report" | "tracked" | "made-nothing"> {
  const controller = new AbortController();
  const entries: CleanupEntry[] = [];
  const records = fetchRecords ?? [];
  const recordsBefore = records.length;
  let abortedAt = 0;
  const timer = setTimeout(() => {
    abortedAt = Date.now();
    controller.abort();
  }, delayMs);
  let handle: SessionSandboxHandle | undefined;
  try {
    handle = await adapter.createSessionSandbox!({
      sessionId: `kubik-smoke-cancel-${Date.now()}`,
      ttlSeconds: 300,
      maxTtlSeconds: 600,
      attemptNumber: tries,
      signal: controller.signal,
      trackPendingCleanup: (report, meta) => {
        entries.push({ report, meta });
      },
    });
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    say(
      `abort after ${delayMs}ms: rejected ${Date.now() - abortedAt}ms later, ${describeError(error)}`,
    );
  } finally {
    clearTimeout(timer);
  }
  if (handle) {
    // The create finished before the abort: the sandbox must not survive.
    await handle.kill();
    say(`abort after ${delayMs}ms: create finished first; sandbox deleted`);
    return "early";
  }
  if (fetchRecords !== undefined) {
    // boat.dev finishes its own recovery before it rejects and registers
    // nothing: the pass evidence is a 2xx create POST and a 2xx DELETE after
    // the abort, counted by the fetch wrapper. Only methods, statuses and
    // counts are printed.
    const seen = records.slice(recordsBefore);
    const created = seen.filter(
      (record) =>
        record.method === "POST" && record.status >= 200 && record.status < 300,
    ).length;
    const deletedAfterAbort = seen.filter(
      (record) =>
        record.method === "DELETE" &&
        record.status >= 200 &&
        record.status < 300 &&
        record.at >= abortedAt,
    ).length;
    say(
      `abort after ${delayMs}ms: create POST 2xx=${created}, DELETE 2xx after abort=${deletedAfterAbort}`,
    );
    if (created >= 1 && deletedAfterAbort >= 1) return "tracked";
    return "made-nothing";
  }
  if (entries.length === 0) return "no-report";
  let outcome: "tracked" | "made-nothing" = "made-nothing";
  for (const entry of entries) {
    outcome = await judgeCleanupEntry(entry, abortedAt);
    if (outcome === "tracked") break;
  }
  return outcome;
}

async function main(): Promise<void> {
  const id = process.argv[2] as CancelProviderId | undefined;
  if (id === undefined || !isCancelProvider(id)) {
    console.error(
      `${STEP} Usage: npm run smoke:cancel <boxd|luxor|modal|vercel|sprites|archil|boat>`,
    );
    process.exitCode = 1;
    return;
  }
  const fetchRecords: FetchRecord[] = [];
  const adapter =
    id === "boat"
      ? (
          await import("../packages/sdk/src/providers/boat.js")
        ).createBoatAdapter(countingFetchFor(fetchRecords))
      : await adapterFor(id);
  if (!adapter.configured()) {
    say(`${id} is not configured; set its credentials in the environment`);
    process.exitCode = 2;
    return;
  }

  let outcome: "early" | "no-report" | "tracked" | "made-nothing" = "no-report";
  let tries = 0;
  for (const delay of ABORT_DELAYS_MS) {
    tries += 1;
    outcome = await attempt(
      adapter,
      delay,
      tries,
      id === "boat" ? fetchRecords : undefined,
    );
    if (outcome === "tracked") break;
    say(`try ${tries}: ${outcome}`);
  }
  if (outcome !== "tracked") {
    say(
      "INCONCLUSIVE: no abort timing made and confirmed a sandbox for deletion",
    );
    process.exitCode = 3;
  } else if (process.exitCode === undefined) {
    say("PASS");
  }
}

function isCancelProvider(id: string): id is CancelProviderId {
  return (
    id === "boxd" ||
    id === "luxor" ||
    id === "modal" ||
    id === "vercel" ||
    id === "sprites" ||
    id === "archil" ||
    id === "boat"
  );
}

async function adapterFor(
  id: CancelProviderId,
): Promise<SandboxProviderAdapter> {
  switch (id) {
    case "boxd":
      return (
        await import("../packages/sdk/src/providers/boxd.js")
      ).createBoxdAdapter();
    case "luxor":
      return (
        await import("../packages/sdk/src/providers/luxor.js")
      ).createLuxorAdapter();
    case "modal":
      return (
        await import("../packages/sdk/src/providers/modal.js")
      ).createModalAdapter();
    case "vercel":
      return (
        await import("../packages/sdk/src/providers/vercel.js")
      ).createVercelAdapter();
    case "sprites":
      return (
        await import("../packages/sdk/src/providers/sprites.js")
      ).createSpritesAdapter();
    case "archil":
      return (
        await import("../packages/sdk/src/providers/archil.js")
      ).createArchilAdapter();
    case "boat":
      return (
        await import("../packages/sdk/src/providers/boat.js")
      ).createBoatAdapter();
  }
}

main().catch((error: unknown) => {
  say(`FAILED ${describeError(error)}`);
  process.exitCode = 1;
});
