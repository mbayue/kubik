import { describe, expect, it } from "vitest";
import { PROVIDER_CATALOG_BY_ID } from "../../packages/sdk/src/providers/catalog";
import { getProviderLine, PROVIDER_LINES } from "./providerLines";

function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((start) => {
    const channel = parseInt(hex.slice(start, start + 2), 16) / 255;
    return channel <= 0.04045
      ? channel / 12.92
      : ((channel + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrast(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
}

describe("providerLines", () => {
  it("gives every catalog Provider its own code and color", () => {
    const ids = [...PROVIDER_CATALOG_BY_ID.keys()];
    expect(Object.keys(PROVIDER_LINES).sort()).toEqual([...ids].sort());
    const lines = Object.values(PROVIDER_LINES);
    expect(new Set(lines.map((line) => line.code)).size).toBe(lines.length);
    expect(new Set(lines.map((line) => line.color)).size).toBe(lines.length);
  });

  it("keeps white tile text at 4.5:1 and lines visible on the dark board", () => {
    for (const [id, line] of Object.entries(PROVIDER_LINES)) {
      expect(contrast(line.color, "#ffffff"), id).toBeGreaterThanOrEqual(4.5);
      expect(contrast(line.color, "#212427"), id).toBeGreaterThanOrEqual(2.5);
    }
  });

  it("falls back to a neutral line before a Provider is picked", () => {
    expect(getProviderLine(null).code).toBe("?");
  });
});
