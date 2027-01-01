// Run with: npm run smoke:cancel <provider>
// (node --env-file=.env.convex --import ./scripts/node-ts-resolve.mjs scripts/smoke-cancelled-create.ts <provider>)
// Cancels a create mid-flight for the Providers `smoke:network` does not
// cover: boxd, luxor, modal, vercel, sprites, archil and boat. A pass means a
// sandbox was really made and its delete confirmed: a tracked cleanup
// settled (or its follow-up did) with something found and deleted, or the
// counting fetch saw the confirming requests (a 2xx DELETE after the abort
// for Sprites, whose API answers a missing name with 404; plus a 2xx create
// POST for boat.dev). A report that says nothing was made only moves the
// probe to the next, longer abort delay, so a Provider whose lookup
// outlasts the early delays still gets a real in-flight cancel; a delete
// nobody confirmed fails the run even when another entry passed. Vercel's
// and Archil's peer SDKs need Node 22.19+ and do not load under Bun, so
// this runs under Node.
import {
  ProviderAdapterError,
  type PendingCleanupMetadata,
  type ReconcileReport,
  type SandboxProviderAdapter,
  type SessionSandboxHandle,
} from "../packages/sdk/src/providers/adapter.js";
import { redactSensitiveText } from "../packages/sdk/src/redaction.js";

const STEP = "[smoke:cancel]";
/** Abort delays that move the cancel across the create's own phases, each retry longer than the last. */
const ABORT_DELAYS_MS = [250, 600, 1500, 3000] as const;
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

/**
 * One request the counting fetch saw: never a URL, a header or a body. Each
 * attempt owns its records alone, so a late request from one attempt can
 * never count for the next.
 */
interface FetchRecord {
  method: string;
  status: number;
  at: number;
}

/** The records and abort time of the attempt in flight. */
interface AttemptEvidence {
  records: FetchRecord[];
  abortedAt: number;
}

let activeEvidence: AttemptEvidence | undefined;

const countingFetchFor = (): typeof globalThis.fetch => async (input, init) => {
  // A request belongs to the attempt that started it, not to whichever
  // attempt is running when its reply lands.
  const evidence = activeEvidence;
  const response = await globalThis.fetch(input, init);
  evidence?.records.push({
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

/** How the counting fetch proves a made-and-deleted sandbox, when it can. */
type EvidenceRule = "boat" | "sprites" | "none";
type AttemptOutcome =
  "early" | "no-report" | "tracked" | "made-nothing" | "limit";

/**
 * Aborts one session create mid-flight. Returns "tracked" when a tracked
 * cleanup or the request evidence proved a made-and-deleted sandbox,
 * "made-nothing" or "no-report" when the probe should try a later delay,
 * "early" when the create finished before the abort, and "limit" when the
 * Provider's plan limit refused the create outright.
 */
async function attempt(
  adapter: SandboxProviderAdapter,
  delayMs: number,
  tries: number,
  evidenceRule: EvidenceRule,
): Promise<AttemptOutcome> {
  const controller = new AbortController();
  const entries: CleanupEntry[] = [];
  const evidence: AttemptEvidence = { records: [], abortedAt: 0 };
  activeEvidence = evidence;
  const timer = setTimeout(() => {
    evidence.abortedAt = Date.now();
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
    if (
      !controller.signal.aborted &&
      error instanceof ProviderAdapterError &&
      error.status === 402
    ) {
      // A plan limit refused the create outright: nothing can be proven
      // either way, which is inconclusive, not a failure.
      say(
        `abort after ${delayMs}ms: the Provider refused the create with a plan limit, ${describeError(error)}`,
      );
      return "limit";
    }
    if (!controller.signal.aborted) throw error;
    say(
      `abort after ${delayMs}ms: rejected ${Date.now() - evidence.abortedAt}ms later, ${describeError(error)}`,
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
  // Every registered cleanup is waited for before judging, so a late delete
  // has its bounded window; a delete nobody confirmed in any entry fails
  // the run even when another entry proved its own delete.
  let tracked = false;
  for (const entry of entries) {
    if ((await judgeCleanupEntry(entry, evidence.abortedAt)) === "tracked") {
      tracked = true;
    }
  }
  if (evidenceRule !== "none") {
    // The REST adapters can prove a made-and-deleted sandbox their report
    // never names: boat.dev finishes its own recovery before it rejects
    // and registers the late delete, and Sprites' live API answers the
    // immediate delete by name with 2xx and then the still-running create
    // with a refusal, leaving the report settled with nothing found. Only
    // methods, statuses and counts are printed; for Sprites a 2xx DELETE
    // after the abort is the proof, because a missing name answers 404.
    const created = evidence.records.filter(
      (record) =>
        record.method === "POST" && record.status >= 200 && record.status < 300,
    ).length;
    const deletedAfterAbort = evidence.records.filter(
      (record) =>
        record.method === "DELETE" &&
        record.status >= 200 &&
        record.status < 300 &&
        record.at >= evidence.abortedAt,
    ).length;
    say(
      `abort after ${delayMs}ms: create POST 2xx=${created}, DELETE 2xx after abort=${deletedAfterAbort}`,
    );
    if (
      evidenceRule === "boat"
        ? created >= 1 && deletedAfterAbort >= 1
        : deletedAfterAbort >= 1
    ) {
      tracked = true;
    }
  }
  if (tracked) return "tracked";
  if (entries.length === 0 && evidenceRule === "none") return "no-report";
  return "made-nothing";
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
  const evidenceRule: EvidenceRule =
    id === "boat" ? "boat" : id === "sprites" ? "sprites" : "none";
  const adapter =
    id === "boat"
      ? (
          await import("../packages/sdk/src/providers/boat.js")
        ).createBoatAdapter(countingFetchFor())
      : id === "sprites"
        ? (
            await import("../packages/sdk/src/providers/sprites.js")
          ).createSpritesAdapter(countingFetchFor())
        : await adapterFor(id);
  if (!adapter.configured()) {
    say(`${id} is not configured; set its credentials in the environment`);
    process.exitCode = 2;
    return;
  }

  let outcome: AttemptOutcome = "no-report";
  let tries = 0;
  for (const delay of ABORT_DELAYS_MS) {
    tries += 1;
    outcome = await attempt(adapter, delay, tries, evidenceRule);
    if (outcome === "tracked" || outcome === "limit") break;
    say(`try ${tries}: ${outcome}`);
  }
  if (outcome === "limit") {
    say(
      "INCONCLUSIVE: the Provider's plan limit refused the create; free a slot or raise the limit and run again",
    );
    if (process.exitCode === undefined) process.exitCode = 3;
  } else if (outcome !== "tracked") {
    say(
      "INCONCLUSIVE: no abort timing made and confirmed a sandbox for deletion",
    );
    if (process.exitCode === undefined) process.exitCode = 3;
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
