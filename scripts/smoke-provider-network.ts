/**
 * Live network smoke for one Provider's SDK adapter, from live source.
 *
 * Usage: bun --env-file=.env.convex scripts/smoke-provider-network.ts <provider>
 *
 * Covers daytona, blaxel, instabox and smolmachines. One sandbox exists at a
 * time (InstaBox's free plan allows one sandbox and three starts a minute),
 * every sandbox is deleted in a finally block, and every line of output is
 * redacted with redactSensitiveText: no key, signed URL or port link is ever
 * printed. Exits 0 on success, 1 on failure, and 2 with a "not configured"
 * line when the Provider's key is missing. Aims to finish within about two
 * minutes.
 */
import { createHash } from "node:crypto";
import type {
  ProviderCredentials,
  ReconcileReport,
  SandboxProviderAdapter,
  SessionSandboxHandle,
  TrackPendingCleanup,
} from "../packages/sdk/src/providers/adapter.ts";
import { createBlaxelAdapter } from "../packages/sdk/src/providers/blaxel.ts";
import { createDaytonaAdapter } from "../packages/sdk/src/providers/daytona.ts";
import { createInstaboxAdapter } from "../packages/sdk/src/providers/instabox.ts";
import { createSmolmachinesAdapter } from "../packages/sdk/src/providers/smolmachines.ts";
import { redactSensitiveText } from "../packages/sdk/src/redaction.ts";

const FILE_BYTES = 6 * 1024 * 1024;
const READ_CAP_BYTES = 7 * 1024 * 1024;
const GUEST_PATH = "/tmp/kubik-smoke-6mib.bin";
const ABORT_AFTER_MS = 300;
const CLEANUP_SETTLE_BUDGET_MS = 60_000;
const EXIT_FAILURE = 1;
const EXIT_NOT_CONFIGURED = 2;

/** Environment variables whose values must never reach the output. */
const SECRET_ENV_KEYS = [
  "DAYTONA_API_KEY",
  "BL_API_KEY",
  "BL_WORKSPACE",
  "INSTABOX_API_KEY",
  "SMOL_CLOUD_TOKEN",
];

interface ProviderPlan {
  id: string;
  /** Builds the adapter from live source. */
  adapter: SandboxProviderAdapter;
  /** The caller credential set built from the environment. */
  creds: ProviderCredentials;
  /** True when the environment carries a complete credential set. */
  configured: boolean;
  /** The variable a missing configuration is reported against. */
  envLabel: string;
}

function envValue(name: string): string {
  return process.env[name]?.trim() ?? "";
}

function planFor(provider: string): ProviderPlan {
  if (provider === "daytona") {
    const key = envValue("DAYTONA_API_KEY");
    return {
      id: provider,
      adapter: createDaytonaAdapter(),
      creds: { daytonaApiKey: key },
      configured: Boolean(key),
      envLabel: "DAYTONA_API_KEY is not set",
    };
  }
  if (provider === "blaxel") {
    const key = envValue("BL_API_KEY");
    const workspace = envValue("BL_WORKSPACE");
    return {
      id: provider,
      adapter: createBlaxelAdapter(),
      creds: { blaxelApiKey: key, blaxelWorkspace: workspace },
      configured: Boolean(key && workspace),
      envLabel: "BL_API_KEY and BL_WORKSPACE are not both set",
    };
  }
  if (provider === "instabox") {
    const key = envValue("INSTABOX_API_KEY");
    return {
      id: provider,
      adapter: createInstaboxAdapter(),
      creds: { instaboxApiKey: key },
      configured: Boolean(key),
      envLabel: "INSTABOX_API_KEY is not set",
    };
  }
  if (provider === "smolmachines") {
    const key = envValue("SMOL_CLOUD_TOKEN");
    return {
      id: provider,
      // Probe machines are named kubik-probe- so they are recognizable.
      adapter: createSmolmachinesAdapter(undefined, undefined, "kubik-probe-"),
      creds: { smolmachinesApiKey: key },
      configured: Boolean(key),
      envLabel: "SMOL_CLOUD_TOKEN is not set",
    };
  }
  throw new Error(
    `unknown provider "${provider}"; expected daytona, blaxel, instabox or smolmachines`,
  );
}

function secrets(): string[] {
  return SECRET_ENV_KEYS.map((name) => envValue(name)).filter(Boolean);
}

/** Every line of output passes through the redactor before it is printed. */
function say(text: string): void {
  console.log(redactSensitiveText(text, secrets()));
}

function errorText(error: unknown): string {
  const raw =
    error instanceof Error ? (error.stack ?? error.message) : String(error);
  return redactSensitiveText(raw, secrets());
}

async function timed<T>(
  fn: () => Promise<T>,
): Promise<{ value: T; ms: number }> {
  const startedAt = Date.now();
  const value = await fn();
  return { value, ms: Date.now() - startedAt };
}

/**
 * The single-sandbox phase: one exec with a non-zero exit and stderr, one
 * 6 MiB random-payload round trip with a SHA-256 comparison.
 */
async function sandboxPhase(
  plan: ProviderPlan,
  handle: SessionSandboxHandle,
): Promise<void> {
  const probe = await timed(() =>
    handle.exec(
      "printf 'smoke-out-marker\\n'; printf 'smoke-err-marker\\n' >&2; exit 7",
      { timeoutSeconds: 30 },
    ),
  );
  say(
    `${plan.id}: stderr and exit probe took ${probe.ms}ms, exit=${probe.value.exitCode}`,
  );
  if (probe.value.exitCode !== 7) {
    throw new Error(
      `${plan.id}: the failing command reported exit ${probe.value.exitCode}, expected 7`,
    );
  }
  if (!probe.value.stderr.includes("smoke-err-marker")) {
    throw new Error(
      `${plan.id}: the command's stderr never reached the result`,
    );
  }
  if (!probe.value.stdout.includes("smoke-out-marker")) {
    throw new Error(
      `${plan.id}: the command's stdout never reached the result`,
    );
  }

  const payload = new Uint8Array(FILE_BYTES);
  crypto.getRandomValues(payload);
  const expectedSha = createHash("sha256").update(payload).digest("hex");

  const write = await timed(() => handle.writeFile(GUEST_PATH, payload));
  say(`${plan.id}: wrote ${FILE_BYTES} bytes in ${write.ms}ms`);

  const read = await timed(() => handle.readFile(GUEST_PATH, READ_CAP_BYTES));
  const actualSha = createHash("sha256").update(read.value).digest("hex");
  say(
    `${plan.id}: read ${read.value.byteLength} bytes in ${read.ms}ms, sha256 match=${actualSha === expectedSha}`,
  );
  if (actualSha !== expectedSha) {
    throw new Error(
      `${plan.id}: the 6 MiB round trip failed the SHA-256 check`,
    );
  }
}

/**
 * The cancelled-create phase: the caller aborts while the create request is
 * in flight, the create rejects, and the tracked cleanup settles with
 * nothing left behind.
 */
async function cancelledCreatePhase(plan: ProviderPlan): Promise<void> {
  const cleanups: Array<{
    report: Promise<ReconcileReport>;
    followUp: Promise<"settled" | "unconfirmed"> | undefined;
  }> = [];
  const track: TrackPendingCleanup = (report, meta) => {
    cleanups.push({ report, followUp: meta?.followUp });
  };
  const controller = new AbortController();
  const abortTimer = setTimeout(() => controller.abort(), ABORT_AFTER_MS);
  let created: SessionSandboxHandle | undefined;
  try {
    created = await plan.adapter.createSessionSandbox!(
      {
        sessionId: `smoke-net-cancel-${Date.now()}`,
        ttlSeconds: 600,
        maxTtlSeconds: 14_400,
        attemptNumber: 1,
        signal: controller.signal,
        trackPendingCleanup: track,
      },
      plan.creds,
    );
  } catch (error) {
    if (!controller.signal.aborted) throw error;
    say(`${plan.id}: the create rejected on the caller abort`);
  } finally {
    clearTimeout(abortTimer);
  }
  if (created) {
    // The provider finished before the abort landed, so the cancellation
    // path was never exercised: delete, and a failed delete fails the run.
    await created.kill();
    throw new Error(
      `${plan.id}: the create settled before the abort fired; nothing is left, but the cancellation was not exercised`,
    );
  }
  if (cleanups.length === 0) {
    throw new Error(`${plan.id}: the aborted create tracked no cleanup report`);
  }
  for (const cleanup of cleanups) {
    const report = await settleWithinBudget(plan, cleanup.report, "report");
    say(
      `${plan.id}: cleanup settled status=${report.status} found=${report.found} deleted=${report.deleted}`,
    );
    if (report.status === "settled") continue;
    if (cleanup.followUp === undefined) {
      throw new Error(
        `${plan.id}: the failed-create cleanup ended ${report.status} with no follow-up, so a sandbox may be left`,
      );
    }
    const outcome = await settleWithinBudget(
      plan,
      cleanup.followUp,
      "follow-up",
    );
    say(`${plan.id}: follow-up settled ${outcome}`);
    if (outcome !== "settled") {
      throw new Error(
        `${plan.id}: the failed-create follow-up ended ${outcome}, so a sandbox may be left`,
      );
    }
  }
}

/** Races one cleanup promise against the settle budget, so a vendor call that never settles cannot wedge the smoke. */
async function settleWithinBudget<T>(
  plan: ProviderPlan,
  pending: Promise<T>,
  label: string,
): Promise<T> {
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  const budget = new Promise<never>((_, reject) => {
    settleTimer = setTimeout(
      () =>
        reject(
          new Error(
            `${plan.id}: the failed-create ${label} did not settle within ${CLEANUP_SETTLE_BUDGET_MS}ms`,
          ),
        ),
      CLEANUP_SETTLE_BUDGET_MS,
    );
  });
  say(
    `${plan.id}: waiting for the failed-create ${label} within ${CLEANUP_SETTLE_BUDGET_MS}ms`,
  );
  try {
    return await Promise.race([pending, budget]);
  } finally {
    clearTimeout(settleTimer);
  }
}

async function main(): Promise<void> {
  const provider = process.argv[2];
  if (!provider) {
    say(
      "usage: bun --env-file=.env.convex scripts/smoke-provider-network.ts <daytona|blaxel|instabox|smolmachines>",
    );
    process.exitCode = EXIT_FAILURE;
    return;
  }
  const plan = planFor(provider);
  if (!plan.configured || !plan.adapter.configured(plan.creds)) {
    say(`[smoke:network] ${plan.id} not configured: ${plan.envLabel}`);
    process.exitCode = EXIT_NOT_CONFIGURED;
    return;
  }

  const startedAt = Date.now();
  let handle: SessionSandboxHandle | undefined;
  let deleteFailed = false;
  try {
    const create = await timed(() =>
      plan.adapter.createSessionSandbox!(
        {
          sessionId: `smoke-net-${Date.now()}`,
          ttlSeconds: 900,
          maxTtlSeconds: 14_400,
          attemptNumber: 1,
        },
        plan.creds,
      ),
    );
    handle = create.value;
    say(`${plan.id}: sandbox created in ${create.ms}ms`);
    await sandboxPhase(plan, handle);
  } finally {
    if (handle) {
      try {
        await handle.kill();
        say(`${plan.id}: sandbox deleted`);
      } catch (error) {
        deleteFailed = true;
        process.exitCode = EXIT_FAILURE;
        say(`${plan.id}: delete failed: ${errorText(error)}`);
      }
    }
  }
  if (deleteFailed) {
    // A sandbox the smoke cannot delete must fail the run before any
    // second sandbox is started.
    throw new Error(
      `${plan.id}: the first sandbox was not deleted, so the cancelled-create phase was skipped`,
    );
  }

  // The cancelled create runs only after the first sandbox is gone, so one
  // sandbox exists at a time.
  await cancelledCreatePhase(plan);
  say(`[smoke:network] ${plan.id} passed in ${Date.now() - startedAt}ms`);
}

main().catch((error: unknown) => {
  say(`[smoke:network] failed: ${errorText(error)}`);
  process.exitCode = EXIT_FAILURE;
});
