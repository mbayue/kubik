// Run with: npm run smoke:cancel <provider>
// (node --env-file=.env.convex --import ./scripts/node-ts-resolve.mjs scripts/smoke-cancelled-create.ts <provider>)
// Cancels a create mid-flight for the Providers `smoke:network` does not
// cover: boxd, luxor, modal, vercel, sprites, archil and boat. The caller
// must be rejected promptly, the tracked late cleanup must settle or confirm,
// and a create that finished first must leave no sandbox behind. Vercel's
// and Archil's peer SDKs need Node 22.19+ and do not load under Bun, so this
// runs under Node.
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
const ABORT_DELAYS_MS = [600, 250, 1500] as const;
/** Bound for one follow-up wait: a late delete must settle inside it. */
const FOLLOW_UP_WAIT_MS = 90_000;

type CancelProviderId =
  "boxd" | "luxor" | "modal" | "vercel" | "sprites" | "archil" | "boat";

const ADAPTER_FACTORIES: Record<
  CancelProviderId,
  () => Promise<SandboxProviderAdapter>
> = {
  boxd: async () =>
    (await import("../packages/sdk/src/providers/boxd.js")).createBoxdAdapter(),
  luxor: async () =>
    (
      await import("../packages/sdk/src/providers/luxor.js")
    ).createLuxorAdapter(),
  modal: async () =>
    (
      await import("../packages/sdk/src/providers/modal.js")
    ).createModalAdapter(),
  vercel: async () =>
    (
      await import("../packages/sdk/src/providers/vercel.js")
    ).createVercelAdapter(),
  sprites: async () =>
    (
      await import("../packages/sdk/src/providers/sprites.js")
    ).createSpritesAdapter(),
  archil: async () =>
    (
      await import("../packages/sdk/src/providers/archil.js")
    ).createArchilAdapter(),
  boat: async () =>
    (await import("../packages/sdk/src/providers/boat.js")).createBoatAdapter(),
};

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

/** Returns "tracked" when the in-flight cancel path really ran. */
async function attempt(
  adapter: SandboxProviderAdapter,
  delayMs: number,
  tries: number,
): Promise<"early" | "untracked" | "tracked"> {
  const controller = new AbortController();
  const entries: CleanupEntry[] = [];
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
  if (entries.length === 0) return "untracked";
  for (const entry of entries) {
    const report = await entry.report;
    const followUp = entry.meta?.followUp
      ? await Promise.race([
          entry.meta.followUp,
          new Promise<"still pending">((resolve) => {
            setTimeout(
              () => resolve("still pending"),
              FOLLOW_UP_WAIT_MS,
            ).unref();
          }),
        ])
      : "none";
    say(
      `cleanup ${report.status} reason=${report.reason ?? "-"} found=${report.found} deleted=${report.deleted} followUp=${followUp} after ${Date.now() - abortedAt}ms`,
    );
    for (const failure of report.failures) {
      say(`  failure phase=${failure.phase} ${describeError(failure.error)}`);
    }
    if (report.status !== "settled" && followUp !== "settled") {
      process.exitCode = 1;
    }
  }
  return "tracked";
}

async function main(): Promise<void> {
  const id = process.argv[2] as CancelProviderId | undefined;
  if (id === undefined || !(id in ADAPTER_FACTORIES)) {
    console.error(
      `${STEP} Usage: npm run smoke:cancel <boxd|luxor|modal|vercel|sprites|archil|boat>`,
    );
    process.exitCode = 1;
    return;
  }
  const adapter = await ADAPTER_FACTORIES[id]();
  if (!adapter.configured()) {
    say(`${id} is not configured; set its credentials in the environment`);
    process.exitCode = 2;
    return;
  }

  let outcome: "early" | "untracked" | "tracked" = "untracked";
  let tries = 0;
  for (const delay of ABORT_DELAYS_MS) {
    tries += 1;
    outcome = await attempt(adapter, delay, tries);
    if (outcome === "tracked") break;
    say(`try ${tries}: ${outcome}`);
  }
  if (outcome !== "tracked") {
    say("INCONCLUSIVE: the in-flight cancel path never ran");
    process.exitCode = 3;
  } else if (process.exitCode === undefined) {
    say("PASS");
  }
}

main().catch((error: unknown) => {
  say(`FAILED ${describeError(error)}`);
  process.exitCode = 1;
});
