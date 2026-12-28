/** Pure geometry for the route map: one non-crossing line per Provider row. */

export type RouteMapMode = "diagonal" | "stacked";

export interface RouteMapInput {
  /** Width of the line drawing in pixels. */
  width: number;
  rowCount: number;
  rowHeight: number;
  mode: RouteMapMode;
}

/** Distance between parallel lines where they leave the prompt together. */
export const LINE_GAP = 7;
const STACKED_GAP = 3;
/** Keeps 45 degree runs as far apart as the parallel horizontal ones. */
const TURN_STEP = LINE_GAP * (Math.SQRT2 - 1);
const LEAD_IN = 26;

export function rowCenter(index: number, rowHeight: number): number {
  return index * rowHeight + rowHeight / 2;
}

/** Narrowest drawing that still fits 45 degree lines for this many rows. */
export function minDiagonalWidth(rowCount: number, rowHeight: number): number {
  return (rowCount * rowHeight) / 2 + LEAD_IN + rowCount * TURN_STEP;
}

/** SVG path per row, from the shared entry point to that row's tile. */
export function buildRoutePaths({
  width,
  rowCount,
  rowHeight,
  mode,
}: RouteMapInput): string[] {
  const middle = (rowCount * rowHeight) / 2;
  return Array.from({ length: rowCount }, (_, index) => {
    const y = rowCenter(index, rowHeight);
    if (mode === "stacked") {
      // Lines drop from above. The lowest row takes the leftmost track, so no line crosses another.
      const x = 6 + (rowCount - 1 - index) * STACKED_GAP;
      return `M${x} 0V${y - 8}L${x + 8} ${y}H${width}`;
    }
    const entry = middle + (index - (rowCount - 1) / 2) * LINE_GAP;
    const rise = y - entry;
    // Outer lines turn first, inner lines later, so they fan out without crossing.
    const order = rise < 0 ? index : rowCount - 1 - index;
    const turn = LEAD_IN + order * TURN_STEP;
    return `M0 ${entry}H${turn}L${turn + Math.abs(rise)} ${y}H${width}`;
  });
}
