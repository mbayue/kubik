import { describe, expect, it } from "vitest";
import {
  formatBootStallFallback,
  formatPolicyLabel,
  formatProviderName,
  formatRunProviderLabel,
  getFallbackHint,
} from "./routingLabels";

describe("formatPolicyLabel", () => {
  it("maps every Routing Policy strategy and race value to its canonical label", () => {
    expect(formatPolicyLabel("fastest")).toBe("Fastest");
    expect(formatPolicyLabel("cheapest")).toBe("Cheapest");
    expect(formatPolicyLabel("failover_chain")).toBe("Failover chain");
    expect(formatPolicyLabel("race")).toBe("Race");
    expect(formatPolicyLabel("pinned")).toBe("Pinned");
  });

  it("formats pinned:<providerId> using the catalog Provider name", () => {
    expect(formatPolicyLabel("pinned:daytona")).toBe("Pinned to Daytona");
    expect(formatPolicyLabel("pinned:blaxel")).toBe("Pinned to Blaxel");
    expect(formatPolicyLabel("pinned:instabox")).toBe("Pinned to InstaBox");
    expect(formatPolicyLabel("pinned:boxd")).toBe("Pinned to Boxd");
    expect(formatPolicyLabel("pinned:luxor")).toBe("Pinned to Luxor");
  });

  it("handles unknown pinned providers, bare pinned prefix, and unknown values safely", () => {
    expect(formatPolicyLabel("pinned:custom-cloud")).toBe(
      "Pinned to custom-cloud",
    );
    expect(formatPolicyLabel("pinned:")).toBe("Pinned");
    expect(formatPolicyLabel("custom_policy")).toBe("custom_policy");
    expect(formatPolicyLabel("toString")).toBe("toString");
  });
});

describe("formatProviderName", () => {
  it("resolves known Provider IDs to display names and preserves unknown IDs", () => {
    expect(formatProviderName("instabox")).toBe("InstaBox");
    expect(formatProviderName("daytona")).toBe("Daytona");
    expect(formatProviderName("unknown")).toBe("unknown");
  });
});

describe("formatRunProviderLabel", () => {
  it("shows the Provider name, or Auto before routing picks one", () => {
    expect(formatRunProviderLabel("blaxel")).toBe("Blaxel");
    expect(formatRunProviderLabel(null)).toBe("Auto");
    expect(formatRunProviderLabel(undefined)).toBe("Auto");
  });
});

describe("formatBootStallFallback", () => {
  it("formats whole and fractional second delays with shared wording", () => {
    expect(formatBootStallFallback(2000, "en-US")).toBe(
      "fail over after 2\u00a0s",
    );
    expect(formatBootStallFallback(1500, "en-US")).toBe(
      "fail over after 1.5\u00a0s",
    );
  });
});

describe("getFallbackHint", () => {
  const base = {
    saving: false,
    minMs: 1500,
    maxMs: 30000,
    locale: "en-US",
  };

  it("returns No changes when valid and unedited", () => {
    expect(
      getFallbackHint({
        ...base,
        isValid: true,
        isEdited: false,
        showRangeError: false,
      }),
    ).toEqual({ message: "No changes", tone: "muted" });
  });

  it("shows the grouped range error only after an apply attempt", () => {
    expect(
      getFallbackHint({
        ...base,
        isValid: false,
        isEdited: true,
        showRangeError: false,
      }),
    ).toBeNull();
    expect(
      getFallbackHint({
        ...base,
        isValid: false,
        isEdited: true,
        showRangeError: true,
      }),
    ).toEqual({ message: "Enter 1,500 to 30,000\u00a0ms", tone: "error" });
  });

  it("returns null when ready to apply or saving", () => {
    expect(
      getFallbackHint({
        ...base,
        isValid: true,
        isEdited: true,
        showRangeError: false,
      }),
    ).toBeNull();
    expect(
      getFallbackHint({
        ...base,
        saving: true,
        isValid: false,
        isEdited: true,
        showRangeError: true,
      }),
    ).toBeNull();
  });
});
