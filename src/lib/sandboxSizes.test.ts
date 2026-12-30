import { describe, expect, it } from "vitest";
import { PROVIDER_CATALOG } from "../../packages/sdk/src/providers/catalog";
import {
  buildRunSizeItems,
  buildSharedSizeItems,
  describePreviewSize,
  formatProviderSizeDetails,
  formatProviderSizeRange,
  formatSubmitError,
  raceLaneSizeBlockReason,
  resolveSizeChoice,
  sizeArgs,
} from "./sandboxSizes";

describe("Size select options", () => {
  it("offers xlarge without keys when local containers are enabled", () => {
    expect(buildRunSizeItems(false, true)).toContainEqual({
      value: "xlarge",
      disabled: false,
      label: "xlarge (8\u00a0vCPU / 16\u00a0GB)",
    });
  });

  it("disables xlarge with a needs BYOK hint when no BYOK keys are set", () => {
    const items = buildRunSizeItems(false);
    expect(items.map((item) => item.value)).toEqual([
      "default",
      "small",
      "medium",
      "large",
      "xlarge",
    ]);
    expect(
      items.filter((item) => item.disabled).map((item) => item.value),
    ).toEqual(["xlarge"]);
    const xlarge = items.find((item) => item.value === "xlarge");
    expect(xlarge?.label).toBe("xlarge (8\u00a0vCPU / 16\u00a0GB), needs BYOK");
    expect(items[0]).toEqual({
      label: "Default size",
      value: "default",
      disabled: false,
    });
    expect(items[1]?.label).toBe("small (1\u00a0vCPU / 2\u00a0GB)");
  });

  it("enables xlarge without the hint when BYOK keys are set", () => {
    const items = buildRunSizeItems(true);
    expect(items.every((item) => !item.disabled)).toBe(true);
    expect(items.find((item) => item.value === "xlarge")?.label).toBe(
      "xlarge (8\u00a0vCPU / 16\u00a0GB)",
    );
  });

  it("caps Race and demo Session options at large", () => {
    expect(buildSharedSizeItems().map((item) => item.value)).toEqual([
      "default",
      "small",
      "medium",
      "large",
    ]);
  });

  it("falls back to default when the chosen size is disabled", () => {
    expect(resolveSizeChoice("xlarge", buildRunSizeItems(false))).toBe(
      "default",
    );
    expect(resolveSizeChoice("xlarge", buildRunSizeItems(true))).toBe("xlarge");
    expect(resolveSizeChoice("medium", buildRunSizeItems(false))).toBe(
      "medium",
    );
  });

  it("sends no size for Default", () => {
    expect(sizeArgs("default")).toEqual({});
    expect("size" in sizeArgs("default")).toBe(false);
    expect(sizeArgs("large")).toEqual({ size: "large" });
  });
});

describe("Race lanes by size", () => {
  it("keeps every cloud Provider enabled at the default size", () => {
    const cloudProviders = PROVIDER_CATALOG.filter((p) => p.kind === "real");
    expect(cloudProviders.length).toBeGreaterThan(0);
    for (const { id } of cloudProviders) {
      expect(raceLaneSizeBlockReason(id, undefined)).toBeNull();
    }
  });

  it("disables Providers without an entry for the chosen size, with the reason", () => {
    expect(raceLaneSizeBlockReason("blaxel", "large")).toBe("no large size");
    expect(raceLaneSizeBlockReason("daytona", "large")).toBeNull();
    expect(raceLaneSizeBlockReason("blaxel", "medium")).toBeNull();
    expect(raceLaneSizeBlockReason("daytona", "xlarge")).toBe("no xlarge size");
    expect(raceLaneSizeBlockReason("boxd", "xlarge")).toBeNull();
    expect(raceLaneSizeBlockReason("modal", "xlarge")).toBeNull();
    // Hobby caps Vercel at 4 vCPUs, so xlarge stays unsupported there.
    expect(raceLaneSizeBlockReason("vercel", "xlarge")).toBe("no xlarge size");
    expect(raceLaneSizeBlockReason("vercel", "large")).toBeNull();
    expect(raceLaneSizeBlockReason("sprites", "xlarge")).toBeNull();
    expect(raceLaneSizeBlockReason("archil", "xlarge")).toBeNull();
  });
});

describe("Provider size ranges", () => {
  it("shows the named Sandbox Size range per Provider", () => {
    expect(formatProviderSizeRange("luxor")).toBe("Sizes: small to xlarge");
    expect(formatProviderSizeRange("boxd")).toBe("Sizes: small to xlarge");
    expect(formatProviderSizeRange("daytona")).toBe("Sizes: small to large");
    expect(formatProviderSizeRange("blaxel")).toBe("Sizes: small to medium");
    expect(formatProviderSizeRange("instabox")).toBe("Sizes: small to large");
    expect(formatProviderSizeRange("vercel")).toBe("Sizes: small to large");
    expect(formatProviderSizeRange("sprites")).toBe("Sizes: small to xlarge");
    expect(formatProviderSizeRange("archil")).toBe("Sizes: small to xlarge");
  });

  it("puts exact vCPU/GB ranges in tooltip details without en dashes", () => {
    expect(formatProviderSizeDetails("luxor")).toBe(
      "Sizes: 1/2 to 8/16\u00a0vCPU/GB. Default: 1\u00a0vCPU / 1\u00a0GB.",
    );
    expect(formatProviderSizeDetails("boxd")).toBe(
      "Sizes: 1/4 to 8/32\u00a0vCPU/GB. Default: 2\u00a0vCPU / 8\u00a0GB.",
    );
    expect(formatProviderSizeDetails("daytona")).toBe(
      "Sizes: 2/4 to 4/8\u00a0vCPU/GB. Default: 1\u00a0vCPU / 1\u00a0GB.",
    );
    expect(formatProviderSizeDetails("blaxel")).toBe(
      "Sizes: 1/2 to 2/4\u00a0vCPU/GB. Default: 1\u00a0vCPU / 2\u00a0GB.",
    );
    expect(formatProviderSizeDetails("instabox")).toBe(
      "Sizes: 4/8\u00a0vCPU/GB. Default: 4\u00a0vCPU / 8\u00a0GB.",
    );
  });
});

describe("Route Preview size", () => {
  it("shows the size given and the hourly price at that size", () => {
    expect(
      describePreviewSize(
        {
          providerId: "boxd",
          size: "large",
          resources: { vcpu: 4, memoryGb: 16 },
        },
        "en-US",
      ),
    ).toBe("large · 4\u00a0vCPU / 16\u00a0GB · $0.4120/hr");
  });

  it("uses the default entry price when no size is chosen", () => {
    expect(
      describePreviewSize(
        {
          providerId: "daytona",
          resources: { vcpu: 1, memoryGb: 1 },
        },
        "en-US",
      ),
    ).toBe("1\u00a0vCPU / 1\u00a0GB · $0.0666/hr");
  });

  it("returns null without a route", () => {
    expect(
      describePreviewSize({ providerId: null, size: "large", resources: null }),
    ).toBeNull();
  });
});

describe("Size error messages", () => {
  it("explains size_unsupported with the sizes each Provider offers", () => {
    const error = Object.assign(new Error("[CONVEX] Server Error"), {
      data: {
        code: "size_unsupported",
        message: 'No configured providers support size "xlarge"',
        details: {
          size: "xlarge",
          providers: [
            { id: "daytona", sizes: ["small", "medium", "large"] },
            { id: "blaxel", sizes: [] },
          ],
        },
      },
    });
    expect(formatSubmitError(error, "Failed to submit run.")).toBe(
      "The xlarge size isn't available here. Sizes by Provider: Daytona: small, medium, large; Blaxel: default only. Pick another size or Provider.",
    );
  });

  it("explains size_unsupported when no Provider is configured", () => {
    const error = {
      data: {
        code: "size_unsupported",
        details: { size: "large", providers: [] },
      },
    };
    expect(formatSubmitError(error, "Failed")).toBe(
      "No configured Provider offers the large size. Pick another size.",
    );
  });

  it("explains size_requires_byok and names the Providers that offer xlarge", () => {
    const error = {
      data: {
        code: "size_requires_byok",
        message:
          'Sandbox size "xlarge" requires BYOK credentials on the website',
      },
    };
    expect(formatSubmitError(error, "Failed")).toBe(
      "The xlarge size needs your own Provider keys on the website. Add BYOK keys for Boxd, Luxor, Modal, Fly.io Sprites, Archil or Smol Machines, or pick large or smaller.",
    );
  });

  it("falls back to the structured message, then the error message", () => {
    expect(
      formatSubmitError(
        { data: { code: "rate_limited", message: "Too many runs" } },
        "Failed",
      ),
    ).toBe("Too many runs");
    expect(formatSubmitError(new Error("boom"), "Failed")).toBe("boom");
    expect(formatSubmitError("nope", "Failed")).toBe("Failed");
  });
});
