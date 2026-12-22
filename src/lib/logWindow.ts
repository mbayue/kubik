import { formatNumber } from "./numberFormat";

/** How many of the newest log chunks a terminal pane renders before "Show earlier". */
export const LOG_WINDOW_SIZE = 200;

/** Distance in px from the bottom that still counts as "following the tail". */
export const LOG_STICK_THRESHOLD_PX = 24;

export interface LogWindow<T> {
  /** Chunks to render, oldest first. */
  visible: ReadonlyArray<T>;
  /** Older chunks left out of `visible`. */
  hiddenCount: number;
}

/**
 * Keep only the newest `size` log chunks unless the pane was expanded, so a
 * 500-chunk Run does not render 500 rows by default. `frozenStart` holds the
 * first rendered chunk in place while the reader is scrolled up, so new
 * output does not slide the window and shift the text they are reading.
 */
export function windowLogs<T>(
  logs: ReadonlyArray<T>,
  expanded: boolean,
  size: number = LOG_WINDOW_SIZE,
  frozenStart: number | null = null,
): LogWindow<T> {
  const limit = Math.max(0, Math.floor(size));
  if (expanded || logs.length <= limit) {
    return { visible: logs, hiddenCount: 0 };
  }
  const start = Math.min(
    logs.length - limit,
    frozenStart === null ? Infinity : Math.max(0, frozenStart),
  );
  return {
    visible: start === 0 ? logs : logs.slice(start),
    hiddenCount: start,
  };
}

/**
 * Window start to hold after a scroll: freeze the current start once the
 * reader leaves the bottom, release it when they return to the tail.
 */
export function nextFrozenStart(
  frozenStart: number | null,
  nearBottom: boolean,
  currentStart: number,
): number | null {
  if (nearBottom) return null;
  return frozenStart ?? currentStart;
}

/** Label for the button that reveals older chunks, for example "Show 300 earlier chunks". */
export function formatEarlierChunksLabel(
  count: number,
  locale?: string,
): string {
  const noun = count === 1 ? "chunk" : "chunks";
  return `Show ${formatNumber(count, locale)} earlier ${noun}`;
}

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

/** True when the pane is scrolled to (or within `threshold` px of) its bottom. */
export function isNearBottom(
  metrics: ScrollMetrics,
  threshold: number = LOG_STICK_THRESHOLD_PX,
): boolean {
  return (
    metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= threshold
  );
}

/**
 * scrollTop that keeps the same chunks in view after older chunks were added
 * above them.
 */
export function anchoredScrollTop(
  previous: Pick<ScrollMetrics, "scrollTop" | "scrollHeight">,
  nextScrollHeight: number,
): number {
  return Math.max(
    0,
    previous.scrollTop + (nextScrollHeight - previous.scrollHeight),
  );
}
