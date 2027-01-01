/**
 * Runs the same steps as `check:ci` with at most three steps at a time,
 * because four concurrent lanes once made a test time out. The sdk, mcp and
 * cli builds run in order first; then three lanes side by side; then the five
 * package checks, at most three at once. A failing step never hides the
 * others: every lane runs to the end, each failing step prints its output,
 * the summary lists every step with its exit code and duration, and the exit
 * code is non-zero when any step failed. scripts/check-parallel.test.ts fails
 * when a step exists in `check:ci` but not here, so the two cannot drift.
 */
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

export interface CheckStep {
  /** Matches the step's `bun run <id>` / `npm --prefix ...` command in check:ci. */
  readonly id: string;
  readonly command: string;
}

const bunRun = (id: string): CheckStep => ({ id, command: `bun run ${id}` });
const npmWorker = (worker: string, action: "ci" | "build"): CheckStep => ({
  id: `workers/${worker} ${action}`,
  command:
    action === "ci"
      ? `npm --prefix workers/${worker} ci`
      : `npm --prefix workers/${worker} run build`,
});

/** Phase 1: the sdk, mcp and cli builds in order, before anything else. */
const BUILDS: readonly CheckStep[] = [
  bunRun("sdk:build"),
  bunRun("mcp:build"),
  bunRun("cli:build"),
];

/** Phase 2: three lanes side by side, each step in order inside its lane. */
const LANES: readonly (readonly CheckStep[])[] = [
  [
    bunRun("test"),
    bunRun("build:vite"),
    bunRun("verify:build"),
    npmWorker("api-proxy", "ci"),
    npmWorker("api-proxy", "build"),
  ],
  [bunRun("typecheck"), bunRun("typecheck:convex"), bunRun("lint:eslint")],
  [
    bunRun("scan:secrets"),
    bunRun("check:em-dash"),
    bunRun("format:check"),
    npmWorker("mcp", "ci"),
    npmWorker("mcp", "build"),
  ],
];

/** Phase 3: the five package checks, at most three at once. */
const PACKAGE_CHECKS: readonly CheckStep[] = [
  bunRun("mcp:smoke"),
  bunRun("sdk:verify"),
  bunRun("mcp:verify"),
  bunRun("cli:smoke"),
  bunRun("cli:verify"),
];

/** Every step, in plan order; the guard test compares this with check:ci. */
export const PARALLEL_STEP_IDS: readonly string[] = [
  ...BUILDS,
  ...LANES.flat(),
  ...PACKAGE_CHECKS,
].map((step) => step.id);

interface StepResult {
  readonly id: string;
  readonly exitCode: number | null;
  readonly durationMs: number;
  readonly output: string;
}

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

function runStep(step: CheckStep): Promise<StepResult> {
  const started = Date.now();
  return new Promise((resolve) => {
    const child = spawn(step.command, { shell: true, cwd: repoRoot });
    let output = "";
    const collect = (chunk: Buffer): void => {
      output += chunk.toString();
    };
    child.stdout.on("data", collect);
    child.stderr.on("data", collect);
    child.on("error", (error) => {
      resolve({
        id: step.id,
        exitCode: null,
        durationMs: Date.now() - started,
        output: output + String(error),
      });
    });
    child.on("close", (code) => {
      resolve({
        id: step.id,
        exitCode: code,
        durationMs: Date.now() - started,
        output,
      });
    });
  });
}

function report(result: StepResult): void {
  const seconds = (result.durationMs / 1000).toFixed(1);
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

async function runLane(steps: readonly CheckStep[]): Promise<StepResult[]> {
  const results: StepResult[] = [];
  for (const step of steps) {
    const result = await runStep(step);
    results.push(result);
    report(result);
  }
  return results;
}

async function runPool(
  steps: readonly CheckStep[],
  limit: number,
): Promise<StepResult[]> {
  const results: StepResult[] = [];
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < steps.length) {
      const step = steps[next];
      next += 1;
      const result = await runStep(step);
      results.push(result);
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

  console.log("phase 3: five package checks, at most three at once");
  record(await runPool(PACKAGE_CHECKS, 3));

  console.log("\ncheck:parallel summary:");
  let failed = false;
  for (const id of PARALLEL_STEP_IDS) {
    const result = results.get(id);
    if (!result) {
      console.log(`FAIL  ${id} (never ran)`);
      failed = true;
      continue;
    }
    const seconds = (result.durationMs / 1000).toFixed(1);
    const code = result.exitCode === null ? "could not run" : result.exitCode;
    const status = result.exitCode === 0 ? "PASS" : "FAIL";
    console.log(`${status}  ${id} (${seconds}s, exit ${code})`);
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
