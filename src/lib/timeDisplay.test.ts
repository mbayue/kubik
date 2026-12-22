import { describe, expect, it } from "vitest";
import { formatExactTime, formatRelativeTime } from "./timeDisplay";

const NOW = Date.UTC(2025, 11, 21, 15, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe("formatRelativeTime", () => {
  it("shows just now under a minute", () => {
    expect(formatRelativeTime(NOW, NOW, "UTC")).toBe("just now");
    expect(formatRelativeTime(NOW - 59_999, NOW, "UTC")).toBe("just now");
  });

  it("treats future timestamps as just now", () => {
    expect(formatRelativeTime(NOW + 5 * MINUTE, NOW, "UTC")).toBe("just now");
  });

  it("shows whole minutes from one minute up to an hour", () => {
    expect(formatRelativeTime(NOW - MINUTE, NOW, "UTC")).toBe("1 min ago");
    expect(formatRelativeTime(NOW - 3 * MINUTE - 30_000, NOW, "UTC")).toBe(
      "3 min ago",
    );
    expect(formatRelativeTime(NOW - HOUR + 1, NOW, "UTC")).toBe("59 min ago");
  });

  it("shows whole hours from one hour up to a day", () => {
    expect(formatRelativeTime(NOW - HOUR, NOW, "UTC")).toBe("1 h ago");
    expect(formatRelativeTime(NOW - 2 * HOUR - 59 * MINUTE, NOW, "UTC")).toBe(
      "2 h ago",
    );
    expect(formatRelativeTime(NOW - 24 * HOUR + 1, NOW, "UTC")).toBe(
      "23 h ago",
    );
  });

  it("shows a short date from one day on", () => {
    expect(formatRelativeTime(NOW - 24 * HOUR, NOW, "UTC")).toBe("Dec 20");
    expect(formatRelativeTime(Date.UTC(2025, 0, 2, 9), NOW, "UTC")).toBe(
      "Jan 2",
    );
  });

  it("adds the year for dates in another year", () => {
    expect(formatRelativeTime(Date.UTC(2024, 11, 21, 9), NOW, "UTC")).toBe(
      "Dec 21, 2024",
    );
  });

  it("uses the given time zone for the date", () => {
    const at = Date.UTC(2025, 11, 19, 23, 30);
    expect(formatRelativeTime(at, NOW, "UTC")).toBe("Dec 19");
    expect(formatRelativeTime(at, NOW, "Asia/Jakarta")).toBe("Dec 20");
  });
});

describe("formatExactTime", () => {
  it("formats the full date and time", () => {
    expect(formatExactTime(Date.UTC(2025, 11, 21, 15, 4, 5), "UTC")).toMatch(
      /^Dec 21, 2025,? 3:04:05\sPM$/,
    );
  });
});
