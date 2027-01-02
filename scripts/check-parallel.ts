/**
 * Runs the same steps as `check:ci` with at most three steps at a time,
 * because four concurrent lanes once made a test time out. The sdk, mcp and
 * cli builds run in order first; then three lanes side by side; then the
 * workers' installs, the api-proxy build, the mcp runtime check and the five
 * package checks, at most three at once, only after the lanes finish: a
 * worker's `npm ci` replaces node_modules while tests, typecheck or lint
 * may still be reading it. A
 * failing step never hides the others: every lane runs to the end, each
 * failing step prints its output, the summary lists every step with its exit
 * code and duration, and the exit code is non-zero when any step failed.
 * scripts/check-parallel.test.ts fails when a step exists in `check:ci` but
 * not here, so the two cannot drift.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface CheckStep {
  /** Matches the step's `bun run <id>` / `npm --prefix ...` command in check:ci. */
  readonly id: string;
  readonly command: string;
  /** Run only after this step id finished; skipped when it failed. */
  readonly after?: string;
}

const bunRun = (id: string): CheckStep => ({ id, command: `bun run ${id}` });
const npmWorker = (
  worker: string,
  script: "ci" | "build" | "verify:runtime",
  after?: string,
): CheckStep => ({
  id: `workers/${worker} ${script}`,
  command:
    script === "ci"
      ? `npm --prefix workers/${worker} ci`
      : `npm --prefix workers/${worker} run ${script}`,
  ...(after === undefined ? {} : { after }),
});

/** Phase 1: the sdk, mcp and cli builds in order, before anything else. */
const BUILDS: readonly CheckStep[] = [
  bunRun("sdk:build"),
  bunRun("mcp:build"),
  bunRun("cli:build"),
];

/** Phase 2: three lanes side by side, each step in order inside its lane. */
const LANES: readonly (readonly CheckStep[])[] = [
  [bunRun("test"), bunRun("build:vite"), bunRun("verify:build")],
  [bunRun("typecheck"), bunRun("typecheck:convex"), bunRun("lint:eslint")],
  [bunRun("scan:secrets"), bunRun("check:em-dash"), bunRun("format:check")],
];

/**
 * Phase 3: the workers' installs and builds and the five package checks, at
 * most three at once, only after the lanes finish, because a worker's
 * `npm ci` replaces node_modules while a lane may still be reading it. Each
 * worker's build waits for its own install.
 */
const AFTER_LANES: readonly CheckStep[] = [
  npmWorker("api-proxy", "ci"),
  npmWorker("api-proxy", "build", "workers/api-proxy ci"),
  npmWorker("mcp", "ci"),
  npmWorker("mcp", "verify:runtime", "workers/mcp ci"),
  bunRun("mcp:smoke"),
  bunRun("sdk:verify"),
  bunRun("mcp:verify"),
  bunRun("cli:smoke"),
  bunRun("cli:verify"),
];

/** The whole plan, exported for the guard tests in check-parallel.test.ts. */
export const PARALLEL_PLAN = {
  builds: BUILDS,
  lanes: LANES,
  afterLanes: AFTER_LANES,
  /** runPool runs phase 3 with at most this many steps at once. */
  poolLimit: 3,
} as const;

/** Every step, in plan order; the guard test compares this with check:ci. */
export const PARALLEL_STEP_IDS: readonly string[] = [
  ...PARALLEL_PLAN.builds,
  ...PARALLEL_PLAN.lanes.flat(),
  ...PARALLEL_PLAN.afterLanes,
].map((step) => step.id);

interface StepResult {
  readonly id: string;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly output: string;
  /** Set when the step never ran because this dependency failed. */
  readonly skippedAfter?: string;
}

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/**
 * Captured output per step is bounded to this many characters, keeping the
 * tail where a failing step's diagnostics live; a notice records what was
 * dropped. Successful steps keep nothing.
 */
export const STEP_OUTPUT_CAP = 128 * 1024;

const truncatedNotice = (dropped: number): string =>
  `[output truncated: ${dropped} earlier character(s) dropped]\n`;

function runStep(step: CheckStep): Promise<StepResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(step.command, { shell: true, cwd: repoRoot });
    let output = "";
    let dropped = 0;
    const collect = (chunk: Buffer): void => {
      output += chunk.toString();
      if (output.length > STEP_OUTPUT_CAP) {
        const kept = output.slice(-STEP_OUTPUT_CAP);
        dropped += output.length - kept.length;
        output = kept;
      }
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", (error) => {
      resolve({
        id: step.id,
        exitCode: null,
        durationMs: Date.now() - started,
        output:
          (dropped > 0 ? truncatedNotice(dropped) : "") +
          output +
          String(error),
      });
    });
    child.on("close", (code) => {
      resolve({
        id: step.id,
        exitCode: code,
        durationMs: Date.now() - started,
        output:
          code === 0
            ? ""
            : (dropped > 0 ? truncatedNotice(dropped) : "") + output,
      });
    });
  });
}

function report(result: StepResult): void {
  const seconds = (result.durationMs / 1000).toFixed(1);
  if (result.skippedAfter !== undefined) {
    console.log(`SKIP  ${result.id} (skipped: ${result.skippedAfter} failed)`);
    return;
  }
  if (result.exitCode === 0) {
    console.log(`PASS  ${result.id} (${seconds}s)`);
    return;
  }
  const code =
    result.exitCode === null ? "could not run" : `exit ${result.exitCode}`;
  console.log(`FAIL  ${result.id} (${seconds}s, ${code})`);
  console.log(`----- ${result.id} output -----`);
  console.log(result.output.trimEnd());
  console.log(`----- end ${result.id} output -----`);
}

/** One summary line for a finished step; skips stay distinct from spawn failures. */
export function summaryLine(result: StepResult): string {
  const seconds = (result.durationMs / 1000).toFixed(1);
  if (result.skippedAfter !== undefined) {
    return `SKIP  ${result.id} (${seconds}s, skipped: ${result.skippedAfter} failed)`;
  }
  const code = result.exitCode === null ? "could not run" : result.exitCode;
  const status = result.exitCode === 0 ? "PASS" : "FAIL";
  return `${status}  ${result.id} (${seconds}s, exit ${code})`;
}

async function runLane(steps: readonly CheckStep[]): Promise<StepResult[]> {
  const results: StepResult[] = [];
  for (const step of steps) {
    const result = await runStep(step);
    results.push(result);
    report(result);
  }
  return results;
}

/**
 * Runs steps with at most `limit` at a time. A step with an `after` dependency
 * waits for it and is skipped, with a synthetic failed result, when the
 * dependency failed; a step whose dependency never runs (or does not exist)
 * never starts, and the summary reports it as never run.
 */
export async function runPool(
  steps: readonly CheckStep[],
  limit: number,
): Promise<StepResult[]> {
  const results: StepResult[] = [];
  const started = new Set<string>();
  const finished = new Set<string>();

  const nextStartable = (): CheckStep | undefined =>
    steps.find(
      (step) =>
        !started.has(step.id) &&
        (step.after === undefined || finished.has(step.after)),
    );

  const worker = async (): Promise<void> => {
    for (;;) {
      const step = nextStartable();
      if (step === undefined) return;
      started.add(step.id);
      const dependency = results.find((result) => result.id === step.after);
      const result =
        step.after !== undefined &&
        dependency !== undefined &&
        dependency.exitCode !== 0
          ? {
              id: step.id,
              exitCode: null,
              durationMs: 0,
              output: `skipped: ${step.after} failed`,
              skippedAfter: step.after,
            }
          : await runStep(step);
      results.push(result);
      finished.add(step.id);
      report(result);
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(limit, steps.length) }, worker),
  );
  return results;
}

async function main(): Promise<number> {
  console.log(
    `check:parallel: ${PARALLEL_STEP_IDS.length} steps, at most three at a time`,
  );
  const results = new Map<string, StepResult>();
  const record = (all: readonly StepResult[]): void => {
    for (const result of all) results.set(result.id, result);
  };

  console.log("phase 1: sdk, mcp and cli builds in order");
  record(await runLane(BUILDS));

  console.log("phase 2: three lanes side by side");
  const lanes = await Promise.all(LANES.map((lane) => runLane(lane)));
  record(lanes.flat());

  console.log("phase 3: workers and package checks, at most three at once");
  record(await runPool(AFTER_LANES, PARALLEL_PLAN.poolLimit));

  console.log("\ncheck:parallel summary:");
  let failed = false;
  for (const id of PARALLEL_STEP_IDS) {
    const result = results.get(id);
    if (!result) {
      console.log(`FAIL  ${id} (never ran)`);
      failed = true;
      continue;
    }
    console.log(summaryLine(result));
    failed ||= result.exitCode !== 0;
  }
  return failed ? 1 : 0;
}

const isDirectEntry =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  process.exitCode = await main();
}
