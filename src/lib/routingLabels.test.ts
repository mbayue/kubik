import { describe, expect, it } from "vitest";
import {
  formatBootStallFallback,
  formatPolicyLabel,
  formatProviderName,
  formatRunProviderLabel,
  getApplyFallbackDisabledReason,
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
    expect(formatBootStallFallback(2000)).toBe("fail over after 2 s");
    expect(formatBootStallFallback(1500)).toBe("fail over after 1.5 s");
  });
});

describe("getApplyFallbackDisabledReason", () => {
  const base = { saving: false, minMs: 1500, maxMs: 30000 };

  it("returns No changes when valid and unedited", () => {
    expect(
      getApplyFallbackDisabledReason({
        ...base,
        isValid: true,
        isEdited: false,
      }),
    ).toBe("No changes");
  });

  it("returns range guidance when invalid", () => {
    expect(
      getApplyFallbackDisabledReason({
        ...base,
        isValid: false,
        isEdited: true,
      }),
    ).toBe("Enter 1500 to 30000 ms");
  });

  it("returns null when enabled or saving", () => {
    expect(
      getApplyFallbackDisabledReason({
        ...base,
        isValid: true,
        isEdited: true,
      }),
    ).toBeNull();
    expect(
      getApplyFallbackDisabledReason({
        ...base,
        saving: true,
        isValid: true,
        isEdited: false,
      }),
    ).toBeNull();
  });
});
