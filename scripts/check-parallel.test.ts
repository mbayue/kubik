// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  PARALLEL_PLAN,
  PARALLEL_STEP_IDS,
  runPool,
  STEP_OUTPUT_CAP,
  summaryLine,
  type CheckStep,
} from "./check-parallel.ts";

/**
 * `bun run check:ci` and `bun run check:parallel` must cover the same steps,
 * so adding a step to one and not the other fails here.
 */
describe("check-parallel step parity", () => {
  const rootPackage = JSON.parse(fs.readFileSync("package.json", "utf8"));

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

  it("never runs more than three steps at once", async () => {
    expect(PARALLEL_PLAN.lanes).toHaveLength(3);
    expect(
      PARALLEL_PLAN.poolLimit,
      "phase 3 must run at the limit the plan declares",
    ).toBe(3);
    // Runtime proof, not just plan shape: run six steps that each hold for
    // half a second and count how many actually overlap. The folder name
    // keeps an apostrophe on every machine, and its path travels base64
    // encoded, because a raw apostrophe breaks the shell-quoted node -e
    // script the same way it breaks on a user path like O'Brien.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "kubik-pool-cap-it's-"));
    try {
      const eventsPath = path.join(dir, "events.log");
      fs.writeFileSync(eventsPath, "");
      const encodedEvents = Buffer.from(
        eventsPath.replace(/\\/g, "/"),
        "utf8",
      ).toString("base64");
      const hold = (id: string): string =>
        `node -e "const fs=require('fs');const p=Buffer.from('${encodedEvents}','base64').toString('utf8');fs.appendFileSync(p,'${id} start\\n');setTimeout(()=>fs.appendFileSync(p,'${id} end\\n'),500)"`;
      const steps: CheckStep[] = ["a", "b", "c", "d", "e", "f"].map((id) => ({
        id,
        command: hold(id),
      }));
      await runPool(steps, PARALLEL_PLAN.poolLimit);
      let running = 0;
      let peak = 0;
      for (const line of fs.readFileSync(eventsPath, "utf8").split("\n")) {
        if (!line) continue;
        running += line.endsWith("start") ? 1 : -1;
        peak = Math.max(peak, running);
      }
      expect(peak, "steps running at once").toBeLessThanOrEqual(3);
      expect(peak, "the run must show real overlap").toBeGreaterThanOrEqual(2);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("waits for a step's dependency and skips it when that failed", async () => {
    const printed: string[] = [];
    const logSpy = vi
      .spyOn(console, "log")
      .mockImplementation((...args: unknown[]) => {
        printed.push(args.join(" "));
      });
    let results: Awaited<ReturnType<typeof runPool>> = [];
    try {
      results = await runPool(
        [
          { id: "slow", command: `node -e "setTimeout(() => {}, 700)"` },
          { id: "after-slow", after: "slow", command: `node -e ""` },
          { id: "fast", command: `node -e ""` },
          { id: "fails", command: `node -e "process.exit(3)"` },
          { id: "after-fails", after: "fails", command: `node -e ""` },
        ],
        3,
      );
    } finally {
      logSpy.mockRestore();
    }
    const order = results.map((result) => result.id);
    expect(order.indexOf("after-slow")).toBeGreaterThan(order.indexOf("slow"));
    expect(order).toContain("fast");
    expect(order).toContain("slow");
    const skipped = results.find((result) => result.id === "after-fails");
    expect(skipped?.exitCode).toBe(null);
    expect(skipped?.output).toContain("skipped");
    expect(skipped?.skippedAfter, "the skip names its failed dependency").toBe(
      "fails",
    );
    expect(
      printed.some(
        (line) =>
          /^SKIP\s+after-fails/.test(line) && line.includes("fails failed"),
      ),
      "the immediate report prints a SKIP line, not could-not-run",
    ).toBe(true);
    expect(results.find((result) => result.id === "fails")?.exitCode).toBe(3);
  });

  it("tells skips and could-not-run steps apart in the summary", () => {
    expect(
      summaryLine({ id: "ok", exitCode: 0, durationMs: 1234, output: "" }),
    ).toBe("PASS  ok (1.2s, exit 0)");
    expect(
      summaryLine({ id: "bad", exitCode: 3, durationMs: 999, output: "boom" }),
    ).toBe("FAIL  bad (1.0s, exit 3)");
    expect(
      summaryLine({
        id: "after",
        exitCode: null,
        durationMs: 0,
        output: "skipped: bad failed",
        skippedAfter: "bad",
      }),
    ).toBe("SKIP  after (0.0s, skipped: bad failed)");
    expect(
      summaryLine({
        id: "broken",
        exitCode: null,
        durationMs: 5,
        output: "spawn error",
      }),
    ).toBe("FAIL  broken (0.0s, exit could not run)");
  });

  it("bounds captured output, dropping success noise and keeping failure tails", async () => {
    expect(
      STEP_OUTPUT_CAP,
      "the cap must be a declared constant",
    ).toBeGreaterThan(0);
    const bigWrite =
      "node -e \"const c='x'.repeat(65536);for(let i=0;i<5;i++)console.log(c);console.log('TAIL-MARK')\"";
    const results = await runPool(
      [
        { id: "big-ok", command: bigWrite },
        { id: "big-fail", command: `${bigWrite} && node -e "process.exit(1)"` },
      ],
      2,
    );
    const ok = results.find((result) => result.id === "big-ok");
    const fail = results.find((result) => result.id === "big-fail");
    expect(ok?.exitCode).toBe(0);
    expect(ok?.output, "successful output is discarded").toBe("");
    expect(fail?.exitCode).toBe(1);
    expect(fail?.output.length).toBeLessThanOrEqual(STEP_OUTPUT_CAP + 1000);
    expect(fail?.output).toContain("output truncated");
    expect(fail?.output, "the tail carries the diagnostics").toContain(
      "TAIL-MARK",
    );
  });
});
