import { describe, expect, it } from "vitest";
import { buildRoutePaths, minDiagonalWidth } from "./routeMapGeometry";

type Point = [number, number];

function points(path: string): Point[] {
  const out: Point[] = [];
  let x = 0;
  let y = 0;
  for (const [, op, args] of path.matchAll(/([MLHV])([^MLHV]*)/g)) {
    const nums = args.trim().split(/\s+/).map(Number);
    if (op === "H") x = nums[0];
    else if (op === "V") y = nums[0];
    else [x, y] = nums;
    out.push([x, y]);
  }
  return out;
}

function crosses(a: Point, b: Point, c: Point, d: Point): boolean {
  const side = (p: Point, q: Point, r: Point) =>
    (q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]);
  return (
    side(a, b, c) * side(a, b, d) < -1e-6 &&
    side(c, d, a) * side(c, d, b) < -1e-6
  );
}

describe("routeMapGeometry", () => {
  for (const mode of ["diagonal", "stacked"] as const) {
    it(`draws ${mode} lines that never cross and end at the tiles`, () => {
      for (const rowCount of [1, 2, 7, 11]) {
        const width =
          mode === "diagonal" ? minDiagonalWidth(rowCount, 54) + 20 : 48;
        const lines = buildRoutePaths({
          width,
          rowCount,
          rowHeight: 54,
          mode,
        }).map(points);
        expect(lines).toHaveLength(rowCount);
        lines.forEach((line, i) => {
          expect(line[line.length - 1]).toEqual([width, i * 54 + 27]);
          for (const other of lines.slice(i + 1)) {
            for (let s = 1; s < line.length; s++) {
              for (let t = 1; t < other.length; t++) {
                expect(
                  crosses(line[s - 1], line[s], other[t - 1], other[t]),
                ).toBe(false);
              }
            }
          }
        });
      }
    });
  }
});
