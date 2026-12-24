import { describe, expect, it } from "vitest";
import {
  assertHttpsPreviewUrl,
  clampPreviewTtlSeconds,
  parsePreviewPort,
  PREVIEW_DEFAULT_TTL_SECONDS,
  PREVIEW_MAX_TTL_SECONDS,
  PREVIEW_MIN_TTL_SECONDS,
  previewUnsupportedError,
  ProviderAdapterError,
} from "./adapter";

describe("Preview URL contract helpers", () => {
  it("preserves the original HTTPS URL string", () => {
    const url = "https://preview.example.test?token=fixture%20value";
    expect(assertHttpsPreviewUrl("daytona", url)).toBe(url);
  });

  it("parses only strict integer ports from 1 to 65535", () => {
    expect(parsePreviewPort(1)).toBe(1);
    expect(parsePreviewPort(8787)).toBe(8787);
    expect(parsePreviewPort(65535)).toBe(65535);

    for (const invalid of [
      0,
      65536,
      80.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "8787",
      null,
      undefined,
      true,
    ]) {
      expect(parsePreviewPort(invalid)).toBeNull();
    }
  });

  it("clamps preview TTLs to 60..3600 seconds and never past the remaining Session TTL", () => {
    expect(PREVIEW_DEFAULT_TTL_SECONDS).toBe(900);
    expect(PREVIEW_MIN_TTL_SECONDS).toBe(60);
    expect(PREVIEW_MAX_TTL_SECONDS).toBe(3600);

    expect(clampPreviewTtlSeconds()).toBe(900);
    expect(clampPreviewTtlSeconds(10)).toBe(60);
    expect(clampPreviewTtlSeconds(9000)).toBe(3600);
    expect(clampPreviewTtlSeconds(300.9)).toBe(300);
    expect(clampPreviewTtlSeconds(Number.NaN)).toBe(900);
    expect(clampPreviewTtlSeconds(900, 120)).toBe(120);
    expect(clampPreviewTtlSeconds(900, 30)).toBe(30);
    expect(clampPreviewTtlSeconds(900, 0)).toBe(900);
    expect(clampPreviewTtlSeconds(900, -50)).toBe(900);
  });

  it("builds 422 preview_unsupported ProviderAdapterError instances", () => {
    const error = previewUnsupportedError(
      "luxor",
      "Luxor preview URLs are public-only",
    );
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error).toMatchObject({
      providerId: "luxor",
      failureClass: "setup",
      status: 422,
      code: "preview_unsupported",
      message: "Luxor preview URLs are public-only",
    });
  });
});
