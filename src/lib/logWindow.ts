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
 * 500-chunk Run does not render 500 rows by default.
 */
export function windowLogs<T>(
  logs: ReadonlyArray<T>,
  expanded: boolean,
  size: number = LOG_WINDOW_SIZE,
): LogWindow<T> {
  const limit = Math.max(0, Math.floor(size));
  if (expanded || logs.length <= limit) {
    return { visible: logs, hiddenCount: 0 };
  }
  return {
    visible: logs.slice(logs.length - limit),
    hiddenCount: logs.length - limit,
  };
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
