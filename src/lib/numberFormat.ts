/** Non-breaking space that keeps a number and its unit on one line. */
export const NBSP = "\u00a0";

/**
 * Format a USD amount with a fixed number of fraction digits in the visitor's
 * locale (for example 0.000293 -> "$0.000293", or 0.0666 at 4 digits ->
 * "$0.0666"). Pass `locale` to pin the output in tests.
 */
export function formatUsd(
  amountUsd: number,
  fractionDigits = 6,
  locale?: string,
): string {
  return new Intl.NumberFormat(locale, {
    style: "currency",
    currency: "USD",
    minimumFractionDigits: fractionDigits,
    maximumFractionDigits: fractionDigits,
  }).format(amountUsd);
}

/** Format an hourly USD price at 4 fraction digits, for example "$0.0666/hr". */
export function formatHourlyUsd(hourlyUsd: number, locale?: string): string {
  return `${formatUsd(hourlyUsd, 4, locale)}/hr`;
}

/** Format a plain number with locale digit grouping, for example 5000 -> "5,000". */
export function formatNumber(value: number, locale?: string): string {
  return new Intl.NumberFormat(locale).format(value);
}

/** Format milliseconds with grouping and a non-breaking space, for example "5,000 ms". */
export function formatMs(ms: number, locale?: string): string {
  return `${formatNumber(Math.round(ms), locale)}${NBSP}ms`;
}

/**
 * Format milliseconds as seconds with one decimal (for example 1962 -> "2.0 s").
 * With `trimZero`, whole seconds drop the ".0" (2000 -> "2 s"). The number and
 * unit are joined by a non-breaking space.
 */
export function formatSeconds(
  ms: number,
  options?: { trimZero?: boolean; locale?: string },
): string {
  const value = new Intl.NumberFormat(options?.locale, {
    minimumFractionDigits: options?.trimZero ? 0 : 1,
    maximumFractionDigits: 1,
  }).format(ms / 1000);
  return `${value}${NBSP}s`;
}
