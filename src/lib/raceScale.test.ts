import { describe, expect, it } from "vitest";
import { buildTimeTicks } from "./raceScale";

describe("buildTimeTicks", () => {
  it("uses round steps that stay inside the axis", () => {
    expect(buildTimeTicks(1220)).toEqual([0, 500, 1000]);
    expect(buildTimeTicks(1000)).toEqual([0, 200, 400, 600, 800, 1000]);
    expect(buildTimeTicks(48)).toEqual([0, 10, 20, 30, 40]);
  });

  it("returns only zero before any lane has a time", () => {
    expect(buildTimeTicks(0)).toEqual([0]);
  });
});
