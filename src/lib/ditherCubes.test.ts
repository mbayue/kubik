import { describe, expect, it } from "vitest";
import { sceneCubes } from "./ditherCubes";

const box = { width: 1000, height: 500, slots: 4 };

describe("sceneCubes", () => {
  it("shows no cube without a Run to deliver", () => {
    const cubes = sceneCubes({
      ...box,
      motion: "deliver",
      seconds: 3,
      run: -1,
    });
    expect([...cubes].every((value) => value === 0)).toBe(true);
  });

  it("flies a delivery left to right and fades it at the gate", () => {
    const at = (run: number) =>
      sceneCubes({ ...box, motion: "deliver", seconds: 0, run });
    expect(at(0.8)[0]).toBeGreaterThan(at(0.2)[0] ?? 0);
    expect(at(0.5)[3]).toBe(1);
    expect(at(1)[3]).toBe(0);
  });

  it("keeps drifting cubes wrapping across the sky", () => {
    for (const seconds of [0, 45, 500]) {
      const cubes = sceneCubes({ ...box, motion: "drift", seconds, run: -1 });
      expect(cubes[0]).toBeGreaterThanOrEqual(-80);
      expect(cubes[0]).toBeLessThanOrEqual(1080);
    }
  });
});
