import anchorageTallUrl from "@/assets/harbor-anchorage-tall.webp";
import anchorageUrl from "@/assets/harbor-anchorage.webp";
import bayTallUrl from "@/assets/harbor-bay-tall.webp";
import bayUrl from "@/assets/harbor-bay.webp";
import lighthouseUrl from "@/assets/harbor-lighthouse.webp";

export type HarborSceneName = "bay" | "strip" | "lighthouse" | "anchorage";

type Point = readonly [number, number];
type Disc = readonly [number, number, number];

interface Picture {
  url: string;
  aspect: number;
}

/** How a picture is cropped, and what is drawn on top of it. All positions are fractions of the picture. */
export interface SceneShot {
  picture: Picture;
  /** Height of the waterline. */
  horizon: number;
  /** Part of the picture kept when the box crops it. */
  focus?: Point;
  /** Fixed top edge of the crop, used instead of the vertical focus. */
  top?: number;
  moon?: Disc;
  sun?: Disc;
  lamp?: Point;
  /** Turning beams, or only a lit lamp. One scene on a page has beams. */
  beams?: boolean;
}

const BAY = { url: bayUrl, aspect: 1600 / 832 };
const BAY_TALL = { url: bayTallUrl, aspect: 1170 / 1404 };
const LIGHTHOUSE = { url: lighthouseUrl, aspect: 1500 / 840 };
const ANCHORAGE = { url: anchorageUrl, aspect: 1600 / 640 };
const ANCHORAGE_TALL = { url: anchorageTallUrl, aspect: 780 / 720 };

export const isPhone = () => window.innerWidth < 700;

/** Phones that show the desktop page are wide in CSS pixels but still tall, so they get the tall picture as well. */
export const isTall = () =>
  isPhone() || window.innerHeight > window.innerWidth * 1.5;

export function pickShot(scene: HarborSceneName): SceneShot {
  switch (scene) {
    case "bay":
      return isTall()
        ? {
            picture: BAY_TALL,
            top: isPhone() ? 0.115 : 0,
            horizon: 0.54,
            moon: [0.555, 0.178, 0.045],
            sun: [0.13, 0.32, 0.06],
            lamp: [0.335, 0.25],
          }
        : {
            picture: BAY,
            // Short, wide windows lose water, not sky, so the town stays below the headline.
            focus: [0.6, 0],
            horizon: 0.405,
            moon: [0.548, 0.1, 0.04],
            sun: [0.262, 0.385, 0.055],
            lamp: [0.33, 0.366],
          };
    case "strip":
      return isPhone()
        ? { picture: BAY_TALL, top: 0.16, horizon: 0.54 }
        : { picture: BAY, top: 0.295, horizon: 0.405 };
    case "lighthouse":
      return {
        picture: LIGHTHOUSE,
        focus: [window.innerWidth < 1024 ? 0.6 : 0.5, 0.1],
        horizon: 0.7,
        lamp: [0.566, 0.198],
        beams: true,
      };
    case "anchorage":
      return isPhone()
        ? {
            picture: ANCHORAGE_TALL,
            focus: [0, 1],
            horizon: 0.605,
            moon: [0.2, 0.32, 0.085],
          }
        : {
            picture: ANCHORAGE,
            focus: [0, 1],
            horizon: 0.59,
            moon: [0.2, 0.33, 0.095],
          };
  }
}

/**
 * Where the boat floats and how large it is, in CSS pixels. `trip` runs from 0
 * (waiting offshore) to 1 (docked), and only the bay uses it.
 */
export function placeBoat(
  scene: HarborSceneName,
  trip: number,
  width: number,
  height: number,
  crop: readonly number[],
): readonly [number, number, number] | null {
  if (scene === "anchorage") {
    return isPhone()
      ? [width * 0.2, height * 0.9, width * 0.115]
      : [width * 0.225, height * 0.885, Math.min(width * 0.05, height * 0.12)];
  }
  if (scene !== "bay") return null;
  const place = (x: number, y: number): Point => [
    ((x - crop[0]) / crop[2]) * width,
    ((y - crop[1]) / crop[3]) * height,
  ];
  const tall = isTall();
  const landscape = window.innerWidth > window.innerHeight;
  let from: Point;
  let to: Point;
  if (tall) {
    from = place(0.8, 0.94);
    to = isPhone() ? place(0.36, 0.865) : place(0.67, 0.855);
  } else if (window.innerWidth < 1100) {
    // The command box covers most of the water, so the boat stays beside it.
    from = [width * (landscape ? 0.67 : 0.79), height * 0.945];
    to = [width * (landscape ? 0.64 : 0.75), height * 0.9];
  } else {
    from = place(0.5, 0.93);
    to = place(0.525, 0.755);
  }
  const eased = trip * trip * (3 - 2 * trip);
  return [
    from[0] + (to[0] - from[0]) * eased,
    Math.min(from[1], height * 0.95) +
      (Math.min(to[1], height * 0.88) - Math.min(from[1], height * 0.95)) *
        eased,
    width * (tall ? 0.155 : 0.052) * (1 - 0.22 * eased),
  ];
}
