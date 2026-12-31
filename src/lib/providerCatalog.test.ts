// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  findProviderCatalogProblems,
  PROVIDER_CATALOG,
  SANDBOX_SIZE_MINIMUMS,
  SANDBOX_SIZES,
  type ProviderDescriptor,
} from "../../packages/sdk/src/index";

const daytona = PROVIDER_CATALOG.find((provider) => provider.id === "daytona")!;

describe("Provider catalog check", () => {
  it("lists Sandbox Sizes smallest first with their minimums", () => {
    expect(SANDBOX_SIZES).toEqual(["small", "medium", "large", "xlarge"]);
    expect(SANDBOX_SIZE_MINIMUMS).toEqual({
      small: { vcpu: 1, memoryGb: 2 },
      medium: { vcpu: 2, memoryGb: 4 },
      large: { vcpu: 4, memoryGb: 8 },
      xlarge: { vcpu: 8, memoryGb: 16 },
    });
  });

  it.each(PROVIDER_CATALOG.map((provider) => [provider.id, provider] as const))(
    "%s declares a valid size table and image kind",
    (_id, provider) => {
      expect(findProviderCatalogProblems(provider)).toEqual([]);
    },
  );

  it("keeps today's default sizes and prices as each Provider's default entry", () => {
    const defaults = Object.fromEntries(
      PROVIDER_CATALOG.map((provider) => [
        provider.id,
        {
          vcpu: provider.sizeTable.default.vcpu,
          memoryGb: provider.sizeTable.default.memoryGb,
          hourlyUsd: provider.sizeTable.default.hourlyUsd,
        },
      ]),
    );
    expect(defaults).toEqual({
      daytona: { vcpu: 1, memoryGb: 1, hourlyUsd: 0.0666 },
      blaxel: { vcpu: 1, memoryGb: 2, hourlyUsd: 0.083 },
      instabox: { vcpu: 4, memoryGb: 8, hourlyUsd: 0.034 },
      boxd: { vcpu: 2, memoryGb: 8, hourlyUsd: 0.206 },
      docker: { vcpu: 1, memoryGb: 2, hourlyUsd: 0 },
      luxor: { vcpu: 1, memoryGb: 1, hourlyUsd: 0.0666 },
      modal: { vcpu: 1, memoryGb: 1, hourlyUsd: 0.1659 },
      vercel: { vcpu: 1, memoryGb: 2, hourlyUsd: 0.1704 },
      sprites: { vcpu: 1, memoryGb: 2, hourlyUsd: 0.08225 },
      archil: { vcpu: 1, memoryGb: 2, hourlyUsd: 0.095 },
      boat: { vcpu: 4, memoryGb: 8, hourlyUsd: 0.036 },
      smolmachines: { vcpu: 1, memoryGb: 2, hourlyUsd: 0.07 },
    });
    for (const provider of PROVIDER_CATALOG) {
      expect(provider.defaultSize).toEqual({
        vcpu: provider.sizeTable.default.vcpu,
        memoryGb: provider.sizeTable.default.memoryGb,
      });
      expect(provider.pricing.hourlyUsd).toBe(
        provider.sizeTable.default.hourlyUsd,
      );
    }
  });

  it("declares image kinds and no longer claims custom-image", () => {
    const imageKinds = Object.fromEntries(
      PROVIDER_CATALOG.map((provider) => [provider.id, provider.imageKind]),
    );
    expect(imageKinds).toEqual({
      daytona: "oci",
      blaxel: "provider-template",
      instabox: "provider-template",
      boxd: "oci",
      luxor: "provider-template",
      docker: "oci",
      modal: "oci",
      vercel: "provider-template",
      sprites: "oci",
      archil: "oci",
      boat: "none",
      smolmachines: "oci",
    });
    for (const provider of PROVIDER_CATALOG) {
      expect(provider.capabilities as string[]).not.toContain("custom-image");
    }
  });

  it("declares the Preview access matrix each adapter actually serves", () => {
    const matrix = Object.fromEntries(
      PROVIDER_CATALOG.map((provider) => [provider.id, provider.preview]),
    );
    expect(matrix).toEqual({
      daytona: { auto: "signed", signed: true, public: true },
      blaxel: { auto: "signed", signed: true, public: true },
      instabox: { auto: "signed", signed: true, public: true },
      boxd: { auto: "public", signed: false, public: true },
      luxor: { auto: "public", signed: false, public: true },
      modal: { auto: "signed", signed: true, public: false },
      vercel: { auto: "public", signed: false, public: true },
      sprites: { auto: "public", signed: false, public: true },
      archil: { auto: "public", signed: false, public: true },
      boat: null,
      smolmachines: { auto: "signed", signed: true, public: false },
      docker: null,
    });
    for (const provider of PROVIDER_CATALOG) {
      expect(
        provider.capabilities.includes("ports"),
        `${provider.id} ports capability matches its preview matrix`,
      ).toBe(provider.preview !== null);
      if (provider.preview) {
        expect(
          provider.preview.auto === "signed"
            ? provider.preview.signed
            : provider.preview.public,
          `${provider.id} auto access is one it serves`,
        ).toBe(true);
      }
    }
  });

  it("lists each Provider’s supported Sandbox Sizes", () => {
    const expectedSizes = {
      daytona: ["small", "medium", "large"],
      blaxel: ["small", "medium"],
      instabox: ["small", "medium", "large"],
      boxd: ["small", "medium", "large", "xlarge"],
      docker: ["small", "medium", "large", "xlarge"],
      luxor: ["small", "medium", "large", "xlarge"],
      modal: ["small", "medium", "large", "xlarge"],
      // Hobby rejects 8 vCPUs, so the probe has only measured up to `large`.
      vercel: ["small", "medium", "large"],
      sprites: ["small", "medium", "large", "xlarge"],
      archil: ["small", "medium", "large", "xlarge"],
      boat: ["small", "medium", "large"],
      smolmachines: ["small", "medium", "large", "xlarge"],
    };
    for (const provider of PROVIDER_CATALOG) {
      expect(Object.keys(provider.sizeTable.sizes)).toEqual(
        expectedSizes[provider.id],
      );
    }
  });

  it("records the probed Smol Machines full-use prices", () => {
    const provider = PROVIDER_CATALOG.find((p) => p.id === "smolmachines")!;
    expect(provider.capabilities).toEqual(["ports", "pause", "background"]);
    expect(provider.pricing).toMatchObject({
      billingModel: "active-cpu",
      vcpuHourUsd: 0.05,
      gbHourUsd: 0.01,
    });
    expect(
      Object.values(provider.sizeTable.sizes).map((entry) => [
        entry.hourlyUsd,
        entry.probedAt,
      ]),
    ).toEqual([0.07, 0.14, 0.28, 0.56].map((price) => [price, "2026-12-27"]));
  });

  it("accepts zero only for local Providers and rejects negative local prices", () => {
    const docker = PROVIDER_CATALOG.find((p) => p.id === "docker")!;
    const problems = findProviderCatalogProblems({ ...docker, kind: "real" });
    expect(problems).toHaveLength(5);
    expect(problems).toContain("docker: default entry price must be positive");
    expect(
      findProviderCatalogProblems({
        ...docker,
        sizeTable: {
          ...docker.sizeTable,
          default: { ...docker.sizeTable.default, hourlyUsd: -1 },
        },
      }),
    ).toEqual(["docker: default entry price must be nonnegative"]);
  });

  it("reports every problem in a deliberately bad entry", () => {
    const bad = {
      ...daytona,
      imageKind: undefined,
      sizeTable: {
        default: { vcpu: 1, memoryGb: 1, hourlyUsd: 0, probedAt: "yesterday" },
        sizes: {
          large: {
            vcpu: 2,
            memoryGb: 8,
            hourlyUsd: 0.1,
            probedAt: "2026-02-30",
          },
        },
      },
    } as unknown as ProviderDescriptor;

    expect(findProviderCatalogProblems(bad)).toEqual([
      "daytona: image kind is not declared",
      "daytona: default entry price must be positive",
      'daytona: default entry probe date "yesterday" is not a valid ISO date',
      "daytona: large entry gives 2 vCPU / 8 GB, below the 4 vCPU / 8 GB minimum",
      'daytona: large entry probe date "2026-02-30" is not a valid ISO date',
    ]);
  });

  it("reports a missing default entry", () => {
    const bad = {
      ...daytona,
      sizeTable: { sizes: {} },
    } as unknown as ProviderDescriptor;

    expect(findProviderCatalogProblems(bad)).toEqual([
      "daytona: default entry is missing",
    ]);
  });
});
