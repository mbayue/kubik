import { describe, expect, it } from "vitest";
import {
  formatHourlyUsd,
  formatMs,
  formatNumber,
  formatSeconds,
  formatUsd,
  NBSP,
} from "./numberFormat";

describe("formatUsd", () => {
  it("keeps six fraction digits by default", () => {
    expect(formatUsd(0.000293, undefined, "en-US")).toBe("$0.000293");
    expect(formatUsd(0, undefined, "en-US")).toBe("$0.000000");
  });

  it("uses the requested fraction digits and groups thousands", () => {
    expect(formatUsd(0.0666, 4, "en-US")).toBe("$0.0666");
    expect(formatUsd(5, 2, "en-US")).toBe("$5.00");
    expect(formatUsd(1234.5, 2, "en-US")).toBe("$1,234.50");
  });

  it("follows the given locale", () => {
    expect(formatUsd(0.0666, 4, "de-DE")).toBe(`0,0666${NBSP}$`);
  });
});

describe("formatHourlyUsd", () => {
  it("shows four fraction digits per hour", () => {
    expect(formatHourlyUsd(0.0666, "en-US")).toBe("$0.0666/hr");
  });
});

describe("formatNumber and formatMs", () => {
  it("groups digits and joins ms with a non-breaking space", () => {
    expect(formatNumber(5000, "en-US")).toBe("5,000");
    expect(formatMs(50, "en-US")).toBe("50\u00a0ms");
    expect(formatMs(5000, "en-US")).toBe("5,000\u00a0ms");
    expect(formatMs(1234.6, "en-US")).toBe("1,235\u00a0ms");
  });
});

describe("formatSeconds", () => {
  it("keeps one decimal by default", () => {
    expect(formatSeconds(1962, { locale: "en-US" })).toBe("2.0\u00a0s");
    expect(formatSeconds(1460, { locale: "en-US" })).toBe("1.5\u00a0s");
  });

  it("drops a whole-second .0 with trimZero", () => {
    expect(formatSeconds(2000, { trimZero: true, locale: "en-US" })).toBe(
      "2\u00a0s",
    );
    expect(formatSeconds(1500, { trimZero: true, locale: "en-US" })).toBe(
      "1.5\u00a0s",
    );
  });

  it("uses the locale decimal separator", () => {
    expect(formatSeconds(1500, { locale: "de-DE" })).toBe("1,5\u00a0s");
  });
});
