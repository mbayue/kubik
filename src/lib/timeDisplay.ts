const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Short relative label for a past timestamp: "just now", "3 min ago", "2 h ago",
 * then a date ("Dec 21", or "Dec 21, 2024" outside the current year) from one day on.
 * Future timestamps (clock skew) read as "just now".
 */
export function formatRelativeTime(
  atMs: number,
  nowMs: number,
  timeZone?: string,
): string {
  const elapsedMs = nowMs - atMs;
  if (elapsedMs < MINUTE_MS) {
    return "just now";
  }
  if (elapsedMs < HOUR_MS) {
    return `${Math.floor(elapsedMs / MINUTE_MS)} min ago`;
  }
  if (elapsedMs < DAY_MS) {
    return `${Math.floor(elapsedMs / HOUR_MS)} h ago`;
  }
  const yearFormat = new Intl.DateTimeFormat("en-US", {
    year: "numeric",
    timeZone,
  });
  const sameYear = yearFormat.format(atMs) === yearFormat.format(nowMs);
  return new Intl.DateTimeFormat("en-US", {
    month: "short",
    day: "numeric",
    year: sameYear ? undefined : "numeric",
    timeZone,
  }).format(atMs);
}

/** Exact local date and time for hover titles, e.g. "Dec 21, 2025, 3:04:05 PM". */
export function formatExactTime(atMs: number, timeZone?: string): string {
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "medium",
    timeStyle: "medium",
    timeZone,
  }).format(atMs);
}
