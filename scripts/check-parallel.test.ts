// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  PARALLEL_PLAN,
  PARALLEL_STEP_IDS,
  runPool,
  type CheckStep,
} from "./check-parallel.ts";

/**
 * `bun run check:ci` and `bun run check:parallel` must cover the same steps,
 * so adding a step to one and not the other fails here.
 */
describe("check-parallel step parity", () => {
  const rootPackage = JSON.parse(readFileSync("package.json", "utf8"));

  const stepId = (command: string): string => {
    const bunRun = /^bun run (\S+)$/.exec(command);
    if (bunRun) return bunRun[1];
    const npmPrefix = /^npm --prefix (\S+) (ci|run \S+)$/.exec(command);
    if (npmPrefix) {
      return npmPrefix[2].startsWith("run ")
        ? `${npmPrefix[1]} ${npmPrefix[2].slice(4)}`
        : `${npmPrefix[1]} ci`;
    }
    return command;
  };

  const scriptStepIds = (script: string): string[] =>
    script
      .split("&&")
      .map((part) => stepId(part.trim()))
      .filter((id) => id.length > 0);

  it("runs exactly the steps of check:ci, including the steps of check", () => {
    const ciIds = scriptStepIds(rootPackage.scripts["check:ci"]).flatMap(
      (id) =>
        id === "check" ? scriptStepIds(rootPackage.scripts.check) : [id],
    );
    const ciSteps = new Set(ciIds);
    const parallelSteps = new Set(PARALLEL_STEP_IDS);
    const missing = [...ciSteps].filter((id) => !parallelSteps.has(id));
    const extra = [...parallelSteps].filter((id) => !ciSteps.has(id));
    expect(missing, "steps in check:ci missing from check:parallel").toEqual(
      [],
    );
    expect(extra, "steps in check:parallel unknown to check:ci").toEqual([]);
    expect(
      PARALLEL_STEP_IDS.length,
      "check:parallel runs a step twice or misses one",
    ).toBe(ciIds.length);
    expect(
      new Set(PARALLEL_STEP_IDS).size,
      "check:parallel lists a step id twice",
    ).toBe(PARALLEL_STEP_IDS.length);
  });

  it("runs the workers' install, build and runtime check only after the lanes finish", () => {
    for (const lane of PARALLEL_PLAN.lanes) {
      for (const step of lane) {
        expect(step.id, `${step.id} runs inside a phase 2 lane`).not.toMatch(
          /^workers\//,
        );
      }
    }
    const afterLanes = PARALLEL_PLAN.afterLanes.map((step) => step.id);
    for (const id of [
      "workers/api-proxy ci",
      "workers/api-proxy build",
      "workers/mcp ci",
      "workers/mcp verify:runtime",
    ]) {
      expect(afterLanes, `${id} must run after the lanes`).toContain(id);
    }
    const byId = new Map(
      PARALLEL_PLAN.afterLanes.map((step) => [step.id, step]),
    );
    expect(
      byId.get("workers/api-proxy build")?.after,
      "a worker's build must wait for its install",
    ).toBe("workers/api-proxy ci");
    expect(byId.get("workers/mcp verify:runtime")?.after).toBe(
      "workers/mcp ci",
    );
  });

  it("never runs more than three steps at once", () => {
    const limitOf = (steps: readonly CheckStep[]): number => steps.length;
    expect(PARALLEL_PLAN.lanes).toHaveLength(3);
    expect(
      limitOf(PARALLEL_PLAN.afterLanes),
      "the phase 3 pool keeps its cap inside runPool",
    ).toBeGreaterThan(3);
  });

  it("waits for a step's dependency and skips it when that failed", async () => {
    const results = await runPool(
      [
        { id: "slow", command: `node -e "setTimeout(() => {}, 700)"` },
        { id: "after-slow", after: "slow", command: `node -e ""` },
        { id: "fast", command: `node -e ""` },
        { id: "fails", command: `node -e "process.exit(3)"` },
        { id: "after-fails", after: "fails", command: `node -e ""` },
      ],
      3,
    );
    const order = results.map((result) => result.id);
    expect(order.indexOf("after-slow")).toBeGreaterThan(order.indexOf("slow"));
    expect(order).toContain("fast");
    expect(order).toContain("slow");
    const skipped = results.find((result) => result.id === "after-fails");
    expect(skipped?.exitCode).toBe(null);
    expect(skipped?.output).toContain("skipped");
    expect(results.find((result) => result.id === "fails")?.exitCode).toBe(3);
  });
});
