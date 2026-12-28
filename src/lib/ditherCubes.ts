export type CubeMotion = "none" | "drift" | "deliver";

export interface SceneCubesInput {
  motion: CubeMotion;
  width: number;
  height: number;
  seconds: number;
  /** Progress of the current delivery from 0 to 1, negative when no Run is active. */
  run: number;
  slots: number;
}

const DRIFT = [
  { offset: 0.12, y: 0.36, radius: 46, speed: 1 },
  { offset: 0.38, y: 0.22, radius: 32, speed: 1 },
  { offset: 0.72, y: 0.3, radius: 38, speed: 0.8 },
] as const;

/** Positions of the flying cubes as `x, y, radius, opacity` per slot, in CSS pixels. */
export function sceneCubes({
  motion,
  width,
  height,
  seconds,
  run,
  slots,
}: SceneCubesInput): Float32Array {
  const out = new Float32Array(slots * 4);
  if (motion === "drift") {
    DRIFT.slice(0, slots).forEach((cube, index) => {
      const travel = (cube.offset + (seconds * cube.speed) / 70) % 1;
      out.set(
        [
          travel * (width + 160) - 80,
          cube.y * height + Math.sin(seconds * 0.7 + index * 2) * 7,
          cube.radius,
          1,
        ],
        index * 4,
      );
    });
  } else if (motion === "deliver" && run >= 0 && run <= 1) {
    const eased = run * run * (3 - 2 * run);
    out.set(
      [
        width * (0.06 + 0.7 * eased),
        height * (0.62 - Math.sin(run * Math.PI) * 0.3 - 0.02 * eased),
        30 - 14 * eased,
        run > 0.9 ? (1 - run) * 10 : 1,
      ],
      0,
    );
  }
  return out;
}
