import { describe, expect, it } from "vitest";
import {
  formatBootStallFallback,
  formatPolicyLabel,
  formatProviderName,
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
  });
});

describe("formatProviderName", () => {
  it("resolves known Provider IDs to display names and preserves unknown IDs", () => {
    expect(formatProviderName("instabox")).toBe("InstaBox");
    expect(formatProviderName("daytona")).toBe("Daytona");
    expect(formatProviderName("unknown")).toBe("unknown");
  });
});

describe("formatBootStallFallback", () => {
  it("formats whole and fractional second delays with shared wording", () => {
    expect(formatBootStallFallback(2000)).toBe("fail over after 2 s");
    expect(formatBootStallFallback(1500)).toBe("fail over after 1.5 s");
    expect(formatBootStallFallback(2000, { capitalize: true })).toBe(
      "Fail over after 2 s",
    );
  });
});
