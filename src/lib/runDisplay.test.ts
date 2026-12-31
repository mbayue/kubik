import { describe, expect, it } from "vitest";
import {
  formatBootDurationSeconds,
  formatFailureClassLabel,
  formatProviderStatusLabel,
  formatSeconds,
  formatSessionLeaseLabel,
  formatSessionSandboxRef,
  formatSessionCostLabel,
  formatSessionCostTitle,
  formatSessionTtlLabel,
  getPreviewAccessHint,
  getProviderPreviewAccess,
  getRaceProviderDisabledReason,
  isSignedOnlyPreviewProvider,
  MAX_RACE_PROVIDERS,
} from "./runDisplay";

describe("formatSessionTtlLabel", () => {
  it("shows minutes like the Sessions feed", () => {
    expect(formatSessionTtlLabel(120)).toBe("TTL\u00a02m");
    expect(formatSessionTtlLabel(3600)).toBe("TTL\u00a060m");
  });

  it("rounds TTLs that are not whole minutes", () => {
    expect(formatSessionTtlLabel(90)).toBe("TTL\u00a02m");
  });

  it("shows seconds for TTLs under a minute", () => {
    expect(formatSessionTtlLabel(45)).toBe("TTL\u00a045s");
  });
});

describe("formatSessionCostLabel", () => {
  it("marks an unsettled cost as approximate", () => {
    expect(formatSessionCostLabel(0.000293, false, "en-US")).toBe(
      "Cost:\u00a0~$0.000293",
    );
  });

  it("shows a settled cost without the marker", () => {
    expect(formatSessionCostLabel(0.000293, true, "en-US")).toBe(
      "Cost:\u00a0$0.000293",
    );
  });
});

describe("formatSessionCostTitle", () => {
  it("explains estimated and settled costs", () => {
    expect(formatSessionCostTitle(false)).toBe(
      "Estimated from Kubik's price table",
    );
    expect(formatSessionCostTitle(true)).toBe(
      "Settled from the Provider's usage report",
    );
  });
});

describe("formatSessionSandboxRef", () => {
  it("returns the sandboxRef when present", () => {
    expect(formatSessionSandboxRef("sbx-123", "ready")).toBe("sbx-123");
    expect(formatSessionSandboxRef("sbx-123", "killed")).toBe("sbx-123");
  });

  it("shows provisioning text for active Sessions without a sandboxRef", () => {
    for (const status of ["queued", "booting", "ready", "closing"] as const) {
      expect(formatSessionSandboxRef(null, status)).toBe(
        "provisioning sandbox…",
      );
    }
  });

  it("shows No sandbox created for terminal Sessions without a sandboxRef", () => {
    for (const status of ["closed", "killed", "failed", "timed_out"] as const) {
      expect(formatSessionSandboxRef(null, status)).toBe("No sandbox created");
    }
  });
});

describe("formatSessionLeaseLabel", () => {
  it("returns the lease status when a lease exists", () => {
    expect(formatSessionLeaseLabel("active", "ready")).toBe("active");
    expect(formatSessionLeaseLabel("released", "closed")).toBe("released");
  });

  it("shows pending for open Sessions without a lease", () => {
    for (const status of ["queued", "booting", "ready", "closing"] as const) {
      expect(formatSessionLeaseLabel(undefined, status)).toBe("pending");
    }
  });

  it("shows none for ended Sessions without a lease", () => {
    for (const status of ["closed", "killed", "failed", "timed_out"] as const) {
      expect(formatSessionLeaseLabel(undefined, status)).toBe("none");
    }
  });
});

describe("formatBootDurationSeconds", () => {
  it("rounds milliseconds to one decimal place in seconds", () => {
    expect(formatBootDurationSeconds(1962, "en-US")).toBe("~2.0\u00a0s boot");
    expect(formatBootDurationSeconds(1460, "en-US")).toBe("~1.5\u00a0s boot");
  });
});

describe("formatSeconds", () => {
  it("keeps one decimal by default and trims a whole-second .0 on request", () => {
    expect(formatSeconds(1962, { locale: "en-US" })).toBe("2.0\u00a0s");
    expect(formatSeconds(2000, { trimZero: true, locale: "en-US" })).toBe(
      "2\u00a0s",
    );
    expect(formatSeconds(1500, { trimZero: true, locale: "en-US" })).toBe(
      "1.5\u00a0s",
    );
  });
});

describe("formatFailureClassLabel", () => {
  it("maps every failure class to plain wording", () => {
    expect(formatFailureClassLabel("command")).toBe("Command failed");
    expect(formatFailureClassLabel("setup")).toBe("Setup failed");
    expect(formatFailureClassLabel("infra")).toBe("Provider failure");
  });
});

describe("formatProviderStatusLabel", () => {
  it("maps every Provider status to a readable label", () => {
    expect(formatProviderStatusLabel("healthy")).toBe("Healthy");
    expect(formatProviderStatusLabel("degraded")).toBe("Degraded");
    expect(formatProviderStatusLabel("cooldown")).toBe("Cooldown");
    expect(formatProviderStatusLabel("unconfigured")).toBe("Unconfigured");
  });
});

describe("getRaceProviderDisabledReason", () => {
  it("explains the 4-provider limit for unselected chips", () => {
    expect(MAX_RACE_PROVIDERS).toBe(4);
    expect(
      getRaceProviderDisabledReason({
        isUnconfigured: false,
        isBudgetLocked: false,
        sizeBlockReason: null,
        isSelected: false,
        selectedCount: 4,
      }),
    ).toBe("4 of 4 selected");
  });

  it("keeps selected chips enabled at the limit", () => {
    expect(
      getRaceProviderDisabledReason({
        isUnconfigured: false,
        isBudgetLocked: false,
        sizeBlockReason: null,
        isSelected: true,
        selectedCount: 4,
      }),
    ).toBeNull();
  });

  it("prioritizes unconfigured, budget cap, and size block reasons", () => {
    expect(
      getRaceProviderDisabledReason({
        isUnconfigured: true,
        isBudgetLocked: false,
        sizeBlockReason: null,
        isSelected: false,
        selectedCount: 4,
      }),
    ).toBe("Unconfigured");
    expect(
      getRaceProviderDisabledReason({
        isUnconfigured: false,
        isBudgetLocked: true,
        sizeBlockReason: null,
        isSelected: false,
        selectedCount: 2,
      }),
    ).toBe("Budget cap reached");
    expect(
      getRaceProviderDisabledReason({
        isUnconfigured: false,
        isBudgetLocked: false,
        sizeBlockReason: "no large size",
        isSelected: false,
        selectedCount: 2,
      }),
    ).toBe("no large size");
  });
});

describe("isSignedOnlyPreviewProvider", () => {
  it("flags catalog Providers that serve no public Preview URLs", () => {
    expect(isSignedOnlyPreviewProvider("modal")).toBe(true);
    expect(isSignedOnlyPreviewProvider("smolmachines")).toBe(true);
    for (const provider of [
      "daytona",
      "blaxel",
      "instabox",
      "boxd",
      "luxor",
      "vercel",
      "sprites",
      "archil",
      "boat",
    ] as const) {
      expect(isSignedOnlyPreviewProvider(provider), provider).toBe(false);
    }
  });
});

describe("getProviderPreviewAccess", () => {
  it("reads each Provider's access matrix from the catalog", () => {
    expect(getProviderPreviewAccess("daytona")).toEqual({
      auto: "signed",
      signed: true,
      public: true,
    });
    expect(getProviderPreviewAccess("boxd")).toEqual({
      auto: "public",
      signed: false,
      public: true,
    });
    expect(getProviderPreviewAccess("boat")).toBeNull();
  });
});

describe("getPreviewAccessHint", () => {
  it("explains the access a Provider cannot serve and what auto resolves to", () => {
    expect(getPreviewAccessHint("modal", "auto")).toBe(
      "Modal Preview URLs use signed access.",
    );
    expect(getPreviewAccessHint("smolmachines", "public")).toBe(
      "Smol Machines Preview URLs use signed access.",
    );
    expect(getPreviewAccessHint("boxd", "auto")).toBe(
      "Auto uses public access on Boxd.",
    );
    expect(getPreviewAccessHint("vercel", "signed")).toBe(
      "Vercel Sandbox Preview URLs are public only.",
    );
    expect(getPreviewAccessHint("luxor", "signed")).toBe(
      "Luxor Preview URLs are public only.",
    );
  });

  it("stays quiet when the requested access needs no explanation", () => {
    expect(getPreviewAccessHint("daytona", "signed")).toBeNull();
    expect(getPreviewAccessHint("blaxel", "auto")).toBeNull();
    expect(getPreviewAccessHint("instabox", "public")).toBeNull();
    expect(getPreviewAccessHint("boat", "auto")).toBeNull();
  });
});
