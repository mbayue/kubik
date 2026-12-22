import { describe, expect, it } from "vitest";
import { formatExactTime, formatRelativeTime } from "./timeDisplay";

const NOW = Date.UTC(2025, 11, 21, 15, 0, 0);
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

function relative(atMs: number, timeZone = "UTC"): string {
  return formatRelativeTime(atMs, NOW, timeZone, "en-US");
}

describe("formatRelativeTime", () => {
  it("shows now under a minute", () => {
    expect(relative(NOW)).toBe("now");
    expect(relative(NOW - 59_999)).toBe("now");
  });

  it("treats future timestamps as now", () => {
    expect(relative(NOW + 5 * MINUTE)).toBe("now");
  });

  it("shows whole minutes from one minute up to an hour", () => {
    expect(relative(NOW - MINUTE)).toBe("1 min. ago");
    expect(relative(NOW - 3 * MINUTE - 30_000)).toBe("3 min. ago");
    expect(relative(NOW - HOUR + 1)).toBe("59 min. ago");
  });

  it("shows whole hours from one hour up to a day", () => {
    expect(relative(NOW - HOUR)).toBe("1 hr. ago");
    expect(relative(NOW - 2 * HOUR - 59 * MINUTE)).toBe("2 hr. ago");
    expect(relative(NOW - 24 * HOUR + 1)).toBe("23 hr. ago");
  });

  it("shows a short date from one day on", () => {
    expect(relative(NOW - 24 * HOUR)).toBe("Dec 20");
    expect(relative(Date.UTC(2025, 0, 2, 9))).toBe("Jan 2");
  });

  it("adds the year for dates in another year", () => {
    expect(relative(Date.UTC(2024, 11, 21, 9))).toBe("Dec 21, 2024");
  });

  it("uses the given time zone for the date", () => {
    const at = Date.UTC(2025, 11, 19, 23, 30);
    expect(relative(at, "UTC")).toBe("Dec 19");
    expect(relative(at, "Asia/Jakarta")).toBe("Dec 20");
  });

  it("follows the given locale", () => {
    expect(formatRelativeTime(NOW - 3 * MINUTE, NOW, "UTC", "de-DE")).toBe(
      "vor 3 Min.",
    );
    expect(formatRelativeTime(NOW - 2 * 24 * HOUR, NOW, "UTC", "de-DE")).toBe(
      "19. Dez.",
    );
  });
});

describe("formatExactTime", () => {
  it("formats the full date and time", () => {
    expect(
      formatExactTime(Date.UTC(2025, 11, 21, 15, 4, 5), "UTC", "en-US"),
    ).toMatch(/^Dec 21, 2025,? 3:04:05\sPM$/);
  });
});
