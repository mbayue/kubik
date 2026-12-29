import { describe, expect, it } from "vitest";
import { fastestTotalMs, laneProgress, wakeShare } from "./raceLanes";

const run = (
  status: "queued" | "booting" | "running" | "succeeded" | "failed",
  bootMs = 0,
  execMs = 0,
) => ({ status, bootMs, execMs });

describe("raceLanes", () => {
  it("puts the fastest Run at the finish and slower ones behind it", () => {
    const quick = run("succeeded", 300, 200);
    const slow = run("succeeded", 600, 400);
    const fastest = fastestTotalMs([slow, quick, run("failed", 10, 10)]);
    expect(fastest).toBe(500);
    expect(laneProgress(quick, fastest)).toBe(1);
    expect(laneProgress(slow, fastest)).toBe(0.5);
  });

  it("never moves a boat backwards as its Run advances", () => {
    const steps = [
      laneProgress(run("queued"), 0),
      laneProgress(run("booting", 100), 0),
      laneProgress(run("running", 900, 100), 0),
      laneProgress(run("succeeded", 9000, 1000), 500),
    ];
    expect([...steps].sort((a, b) => a - b)).toEqual(steps);
  });

  it("draws the wake as long as the command took on the way sailed", () => {
    expect(wakeShare(run("succeeded", 300, 200), 1)).toBeCloseTo(0.4);
    expect(wakeShare(run("succeeded", 600, 400), 0.5)).toBeCloseTo(0.2);
    expect(wakeShare(run("queued"), 0)).toBe(0);
  });
});
