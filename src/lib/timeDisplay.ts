const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/**
 * Short relative label for a past timestamp in the visitor's locale: "now",
 * "3 min. ago", "2 hr. ago" (en-US), then a date ("Dec 21", or "Dec 21, 2024"
 * outside the current year) from one day on. Future timestamps (clock skew)
 * read as "now". Pass `locale` to pin the output in tests.
 */
export function formatRelativeTime(
  atMs: number,
  nowMs: number,
  timeZone?: string,
  locale?: string,
): string {
  const elapsedMs = nowMs - atMs;
  const relative = new Intl.RelativeTimeFormat(locale, {
    style: "short",
    numeric: "auto",
  });
  if (elapsedMs < MINUTE_MS) {
    return relative.format(0, "second");
  }
  if (elapsedMs < HOUR_MS) {
    return relative.format(-Math.floor(elapsedMs / MINUTE_MS), "minute");
  }
  if (elapsedMs < DAY_MS) {
    return relative.format(-Math.floor(elapsedMs / HOUR_MS), "hour");
  }
  const yearFormat = new Intl.DateTimeFormat(locale, {
    year: "numeric",
    timeZone,
  });
  const sameYear = yearFormat.format(atMs) === yearFormat.format(nowMs);
  return new Intl.DateTimeFormat(locale, {
    month: "short",
    day: "numeric",
    year: sameYear ? undefined : "numeric",
    timeZone,
  }).format(atMs);
}

/** Exact local date and time for hover titles, e.g. "Dec 21, 2025, 3:04:05 PM". */
export function formatExactTime(
  atMs: number,
  timeZone?: string,
  locale?: string,
): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "medium",
    timeZone,
  }).format(atMs);
}
