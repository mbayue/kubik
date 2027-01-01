// @vitest-environment node
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { PARALLEL_STEP_IDS } from "./check-parallel.ts";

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
  });
});
