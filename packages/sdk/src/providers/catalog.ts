import {
  CAPABILITIES,
  SANDBOX_SIZE_MINIMUMS,
  SANDBOX_SIZES,
  type ImageKind,
  type ProviderCredentials,
  type ProviderDescriptor,
  type ProviderId,
  type ProviderPreviewAccess,
  type SandboxProviderAdapter,
  type SandboxSize,
  type SessionSandboxHandle,
  type SizeTableEntry,
} from "./adapter.js";
import {
  getDefaultProcessEnv,
  isTruthyEnvFlag,
  type ProviderEnv,
} from "./env.js";

/** Date the current default sizes and prices were last verified against each Provider. */
const DEFAULT_ENTRY_PROBED_AT = "2026-12-20";

/**
 * Capabilities backed by concrete adapter methods, checked against a live
 * Session handle by `validateProviderAdapterContract`.
 */
export const ADAPTER_METHOD_CAPABILITIES = [
  "ports",
  "background",
  "custom-image",
] as const;

/** Capabilities that only describe Provider metadata, with no adapter method. */
export const PROVIDER_METADATA_CAPABILITIES = [
  "pause",
  "gpu",
  "fault-injection",
] as const;

/**
 * Module-load guard: the two capability classes must partition `CAPABILITIES`
 * with no overlap and no omission, so a future capability cannot silently
 * escape contract validation.
 */
function assertCapabilityPartition(): void {
  const methodSet = new Set<string>(ADAPTER_METHOD_CAPABILITIES);
  const metadataSet = new Set<string>(PROVIDER_METADATA_CAPABILITIES);
  for (const capability of ADAPTER_METHOD_CAPABILITIES) {
    if (metadataSet.has(capability)) {
      throw new Error(
        `Capability "${capability}" is declared in both ADAPTER_METHOD_CAPABILITIES and PROVIDER_METADATA_CAPABILITIES`,
      );
    }
  }
  for (const capability of CAPABILITIES) {
    if (!methodSet.has(capability) && !metadataSet.has(capability)) {
      throw new Error(
        `Capability "${capability}" is missing from ADAPTER_METHOD_CAPABILITIES and PROVIDER_METADATA_CAPABILITIES`,
      );
    }
  }
  for (const capability of [
    ...ADAPTER_METHOD_CAPABILITIES,
    ...PROVIDER_METADATA_CAPABILITIES,
  ]) {
    if (!(CAPABILITIES as readonly string[]).includes(capability)) {
      throw new Error(`Capability "${capability}" is not part of CAPABILITIES`);
    }
  }
}

assertCapabilityPartition();

type ProviderDescriptorInput = Omit<
  ProviderDescriptor,
  "pricing" | "defaultSize"
> & {
  pricing: Omit<ProviderDescriptor["pricing"], "hourlyUsd">;
};

/** Derives `pricing.hourlyUsd` and `defaultSize` from the size table's default entry. */
function defineProvider(input: ProviderDescriptorInput): ProviderDescriptor {
  const { vcpu, memoryGb, hourlyUsd } = input.sizeTable.default;
  return {
    ...input,
    pricing: { ...input.pricing, hourlyUsd },
    defaultSize: { vcpu, memoryGb },
  };
}

// Docker limits are assigned locally. This date tracks verification of the
// Engine create payload, independent of the operator's host capacity.
function dockerSize(size: SandboxSize): SizeTableEntry {
  return {
    ...SANDBOX_SIZE_MINIMUMS[size],
    hourlyUsd: 0,
    probedAt: "2026-12-26",
  };
}

export const DOCKER_PROVIDER_DESCRIPTOR = defineProvider({
  id: "docker",
  name: "Docker",
  kind: "local",
  capabilities: ["background"],
  imageKind: "oci",
  preview: null,
  sizeTable: {
    default: dockerSize("small"),
    sizes: {
      small: dockerSize("small"),
      medium: dockerSize("medium"),
      large: dockerSize("large"),
      xlarge: dockerSize("xlarge"),
    },
  },
  pricing: { vcpuHourUsd: 0, gbHourUsd: 0, billingModel: "allocated" },
  baselineBootMs: 350,
  baselineExecMs: 120,
});

export const PROVIDER_CATALOG: ProviderDescriptor[] = [
  defineProvider({
    id: "daytona",
    name: "Daytona",
    kind: "real",
    capabilities: ["ports", "pause", "background"],
    imageKind: "oci",
    // `auto` signs with `getSignedPreviewUrl`; public access flips the whole
    // sandbox public with `setPublic(true)`, not just the preview port.
    preview: { auto: "signed", signed: true, public: true },
    sizeTable: {
      default: {
        vcpu: 1,
        memoryGb: 1,
        hourlyUsd: 0.0666,
        probedAt: DEFAULT_ENTRY_PROBED_AT,
      },
      sizes: {
        small: {
          vcpu: 2,
          memoryGb: 4,
          hourlyUsd: 0.1656,
          probedAt: "2026-12-21",
        },
        medium: {
          vcpu: 2,
          memoryGb: 4,
          hourlyUsd: 0.1656,
          probedAt: "2026-12-21",
        },
        large: {
          vcpu: 4,
          memoryGb: 8,
          hourlyUsd: 0.3312,
          probedAt: "2026-12-21",
        },
      },
    },
    pricing: {
      vcpuHourUsd: 0.0504,
      gbHourUsd: 0.0162,
      billingModel: "allocated",
    },
    baselineBootMs: 1180,
    baselineExecMs: 240,
  }),
  defineProvider({
    id: "blaxel",
    name: "Blaxel",
    kind: "real",
    capabilities: ["ports", "background"],
    imageKind: "provider-template",
    // `auto` publishes a private preview and adds a token; a public preview
    // is a preview resource with `public: true` and no token.
    preview: { auto: "signed", signed: true, public: true },
    sizeTable: {
      default: {
        vcpu: 1,
        memoryGb: 2,
        hourlyUsd: 0.083,
        probedAt: DEFAULT_ENTRY_PROBED_AT,
      },
      sizes: {
        small: {
          vcpu: 1,
          memoryGb: 2,
          hourlyUsd: 0.0828,
          probedAt: "2026-12-21",
        },
        medium: {
          vcpu: 2,
          memoryGb: 4,
          hourlyUsd: 0.1656,
          probedAt: "2026-12-21",
        },
      },
    },
    pricing: {
      vcpuHourUsd: 0.066,
      gbHourUsd: 0.0085,
      billingModel: "allocated",
    },
    baselineBootMs: 740,
    baselineExecMs: 190,
  }),
  defineProvider({
    id: "instabox",
    name: "InstaBox",
    kind: "real",
    capabilities: ["ports", "pause", "background", "gpu"],
    imageKind: "provider-template",
    // `auto` publishes the port privately with a rotating token; public
    // access publishes without one.
    preview: { auto: "signed", signed: true, public: true },
    sizeTable: {
      default: {
        vcpu: 4,
        memoryGb: 8,
        hourlyUsd: 0.034,
        probedAt: DEFAULT_ENTRY_PROBED_AT,
      },
      sizes: {
        small: {
          vcpu: 4,
          memoryGb: 8,
          hourlyUsd: 0.034,
          probedAt: "2026-12-21",
        },
        medium: {
          vcpu: 4,
          memoryGb: 8,
          hourlyUsd: 0.034,
          probedAt: "2026-12-21",
        },
        large: {
          vcpu: 4,
          memoryGb: 8,
          hourlyUsd: 0.034,
          probedAt: "2026-12-21",
        },
      },
    },
    pricing: {
      vcpuHourUsd: 0.004,
      gbHourUsd: 0.00225,
      billingModel: "allocated",
    },
    baselineBootMs: 920,
    baselineExecMs: 210,
  }),
  defineProvider({
    id: "boxd",
    name: "Boxd",
    kind: "real",
    capabilities: ["ports", "pause", "background"],
    imageKind: "oci",
    // Boxd proxies are public-only and served with `auth: "off"`.
    preview: { auto: "public", signed: false, public: true },
    sizeTable: {
      default: {
        vcpu: 2,
        memoryGb: 8,
        hourlyUsd: 0.206,
        probedAt: DEFAULT_ENTRY_PROBED_AT,
      },
      sizes: {
        small: {
          vcpu: 1,
          memoryGb: 4,
          hourlyUsd: 0.103,
          probedAt: "2026-12-21",
        },
        medium: {
          vcpu: 2,
          memoryGb: 8,
          hourlyUsd: 0.206,
          probedAt: "2026-12-21",
        },
        large: {
          vcpu: 4,
          memoryGb: 16,
          hourlyUsd: 0.412,
          probedAt: "2026-12-21",
        },
        xlarge: {
          vcpu: 8,
          memoryGb: 32,
          hourlyUsd: 0.824,
          probedAt: "2026-12-21",
        },
      },
    },
    pricing: {
      vcpuHourUsd: 0.047,
      gbHourUsd: 0.014,
      billingModel: "active-cpu",
    },
    baselineBootMs: 880,
    baselineExecMs: 200,
  }),
  defineProvider({
    id: "luxor",
    name: "Luxor",
    kind: "real",
    capabilities: ["ports", "pause", "background"],
    imageKind: "provider-template",
    // Luxor's exposed ports are public-only, with no token to add.
    preview: { auto: "public", signed: false, public: true },
    sizeTable: {
      default: {
        vcpu: 1,
        memoryGb: 1,
        hourlyUsd: 0.0666,
        probedAt: DEFAULT_ENTRY_PROBED_AT,
      },
      sizes: {
        small: {
          vcpu: 1,
          memoryGb: 2,
          hourlyUsd: 0.0828,
          probedAt: "2026-12-21",
        },
        medium: {
          vcpu: 2,
          memoryGb: 4,
          hourlyUsd: 0.1656,
          probedAt: "2026-12-21",
        },
        large: {
          vcpu: 4,
          memoryGb: 8,
          hourlyUsd: 0.3312,
          probedAt: "2026-12-21",
        },
        xlarge: {
          vcpu: 8,
          memoryGb: 16,
          hourlyUsd: 0.6624,
          probedAt: "2026-12-21",
        },
      },
    },
    pricing: {
      vcpuHourUsd: 0.0504,
      gbHourUsd: 0.0162,
      billingModel: "allocated",
    },
    baselineBootMs: 3500,
    baselineExecMs: 230,
  }),
  // `vcpu` is the physical core limit Modal bills; the guest reports at least
  // 2 logical CPUs (one physical core is 2 vCPUs).
  defineProvider({
    id: "modal",
    name: "Modal",
    kind: "real",
    capabilities: ["ports", "background", "gpu"],
    imageKind: "oci",
    // `auto` and `signed` mint a connect token; Modal serves no public URL.
    preview: { auto: "signed", signed: true, public: false },
    sizeTable: {
      default: {
        vcpu: 1,
        memoryGb: 1,
        hourlyUsd: 0.1659,
        probedAt: "2026-12-27",
      },
      sizes: {
        small: {
          vcpu: 1,
          memoryGb: 2,
          hourlyUsd: 0.1899,
          probedAt: "2026-12-27",
        },
        medium: {
          vcpu: 2,
          memoryGb: 4,
          hourlyUsd: 0.3799,
          probedAt: "2026-12-27",
        },
        large: {
          vcpu: 4,
          memoryGb: 8,
          hourlyUsd: 0.7597,
          probedAt: "2026-12-27",
        },
        xlarge: {
          vcpu: 8,
          memoryGb: 16,
          hourlyUsd: 1.5195,
          probedAt: "2026-12-27",
        },
      },
    },
    pricing: {
      vcpuHourUsd: 0.141912,
      gbHourUsd: 0.024012,
      billingModel: "allocated",
    },
    baselineBootMs: 1800,
    baselineExecMs: 400,
  }),
  // RAM is fixed at 2 GB per vCPU and the adapter always passes
  // `resources.vcpus`, so the default entry is the 1 vCPU step. The probe
  // measured `small` to `large`; Hobby rejects 8 vCPUs, so `xlarge` is omitted.
  defineProvider({
    id: "vercel",
    name: "Vercel Sandbox",
    kind: "real",
    capabilities: ["ports", "background"],
    imageKind: "provider-template",
    // The Sandbox domain is public-only; Vercel adds no access token.
    preview: { auto: "public", signed: false, public: true },
    sizeTable: {
      default: {
        vcpu: 1,
        memoryGb: 2,
        hourlyUsd: 0.1704,
        probedAt: "2026-12-27",
      },
      sizes: {
        small: {
          vcpu: 1,
          memoryGb: 2,
          hourlyUsd: 0.1704,
          probedAt: "2026-12-27",
        },
        medium: {
          vcpu: 2,
          memoryGb: 4,
          hourlyUsd: 0.3408,
          probedAt: "2026-12-27",
        },
        large: {
          vcpu: 4,
          memoryGb: 8,
          hourlyUsd: 0.6816,
          probedAt: "2026-12-27",
        },
      },
    },
    pricing: {
      vcpuHourUsd: 0.128,
      gbHourUsd: 0.0212,
      billingModel: "active-cpu",
    },
    baselineBootMs: 480,
    baselineExecMs: 340,
  }),
  // CPU bills on time used and memory on what the VM holds (up to 16 GiB),
  // so each entry is the full-use worst case at list price.
  defineProvider({
    id: "sprites",
    name: "Fly.io Sprites",
    kind: "real",
    capabilities: ["ports", "background"],
    imageKind: "oci",
    // Sprites registers the port with `auth: "public"` and serves no tokens.
    preview: { auto: "public", signed: false, public: true },
    sizeTable: {
      default: {
        vcpu: 1,
        memoryGb: 2,
        hourlyUsd: 0.08225,
        probedAt: "2026-12-28",
      },
      sizes: {
        small: {
          vcpu: 1,
          memoryGb: 2,
          hourlyUsd: 0.08225,
          probedAt: "2026-12-28",
        },
        medium: {
          vcpu: 2,
          memoryGb: 4,
          hourlyUsd: 0.1645,
          probedAt: "2026-12-28",
        },
        large: {
          vcpu: 4,
          memoryGb: 8,
          hourlyUsd: 0.329,
          probedAt: "2026-12-28",
        },
        xlarge: {
          vcpu: 8,
          memoryGb: 16,
          hourlyUsd: 0.658,
          probedAt: "2026-12-28",
        },
      },
    },
    pricing: {
      vcpuHourUsd: 0.0385,
      gbHourUsd: 0.021875,
      billingModel: "active-cpu",
    },
    baselineBootMs: 3300,
    baselineExecMs: 500,
  }),
  // Every size maps 1:1 onto Archil's vCPU and memory counts. Compute bills
  // on what is allocated every minute the sandbox runs, so each entry is the
  // full-session price at list rates; the root disk's storage is billed on
  // top and cannot be attributed to one sandbox.
  defineProvider({
    id: "archil",
    name: "Archil",
    kind: "real",
    capabilities: ["ports", "pause", "background"],
    imageKind: "oci",
    // Archil exposes ports on a public TLS hostname and serves no tokens.
    preview: { auto: "public", signed: false, public: true },
    sizeTable: {
      default: {
        vcpu: 1,
        memoryGb: 2,
        hourlyUsd: 0.095,
        probedAt: "2026-12-28",
      },
      sizes: {
        small: {
          vcpu: 1,
          memoryGb: 2,
          hourlyUsd: 0.095,
          probedAt: "2026-12-28",
        },
        medium: {
          vcpu: 2,
          memoryGb: 4,
          hourlyUsd: 0.19,
          probedAt: "2026-12-28",
        },
        large: {
          vcpu: 4,
          memoryGb: 8,
          hourlyUsd: 0.38,
          probedAt: "2026-12-28",
        },
        xlarge: {
          vcpu: 8,
          memoryGb: 16,
          hourlyUsd: 0.76,
          probedAt: "2026-12-28",
        },
      },
    },
    pricing: {
      vcpuHourUsd: 0.055,
      gbHourUsd: 0.02,
      billingModel: "allocated",
    },
    baselineBootMs: 1063,
    baselineExecMs: 235,
  }),
  defineProvider({
    id: "boat",
    name: "boat.dev",
    kind: "real",
    capabilities: ["background"],
    imageKind: "none",
    preview: null,
    sizeTable: {
      default: {
        vcpu: 4,
        memoryGb: 8,
        hourlyUsd: 0.036,
        probedAt: "2026-12-28",
      },
      sizes: {
        small: {
          vcpu: 2,
          memoryGb: 4,
          hourlyUsd: 0.018,
          probedAt: "2026-12-28",
        },
        medium: {
          vcpu: 2,
          memoryGb: 4,
          hourlyUsd: 0.018,
          probedAt: "2026-12-28",
        },
        large: {
          vcpu: 4,
          memoryGb: 8,
          hourlyUsd: 0.036,
          probedAt: "2026-12-28",
        },
      },
    },
    pricing: {
      vcpuHourUsd: 0.0045,
      gbHourUsd: 0.00225,
      billingModel: "allocated",
    },
    baselineBootMs: 1983,
    baselineExecMs: 1337,
  }),
  defineProvider({
    id: "smolmachines",
    name: "Smol Machines",
    kind: "real",
    capabilities: ["ports", "pause", "background"],
    // Set only after the live image probe printed PASS for the pinned image.
    imageKind: "oci",
    // `auto` and `signed` issue an expiring port link; public ingress exists
    // but Kubik only links, and never opens, machine ports.
    preview: { auto: "signed", signed: true, public: false },
    sizeTable: {
      default: {
        vcpu: 1,
        memoryGb: 2,
        hourlyUsd: 0.07,
        probedAt: "2026-12-27",
      },
      sizes: {
        small: {
          vcpu: 1,
          memoryGb: 2,
          hourlyUsd: 0.07,
          probedAt: "2026-12-27",
        },
        medium: {
          vcpu: 2,
          memoryGb: 4,
          hourlyUsd: 0.14,
          probedAt: "2026-12-27",
        },
        large: {
          vcpu: 4,
          memoryGb: 8,
          hourlyUsd: 0.28,
          probedAt: "2026-12-27",
        },
        xlarge: {
          vcpu: 8,
          memoryGb: 16,
          hourlyUsd: 0.56,
          probedAt: "2026-12-27",
        },
      },
    },
    pricing: { vcpuHourUsd: 0.05, gbHourUsd: 0.01, billingModel: "active-cpu" },
    baselineBootMs: 1596,
    baselineExecMs: 325,
  }),
  DOCKER_PROVIDER_DESCRIPTOR,
];

/** The catalog keyed by Provider id. */
export const PROVIDER_CATALOG_BY_ID: ReadonlyMap<
  ProviderId,
  ProviderDescriptor
> = new Map(PROVIDER_CATALOG.map((descriptor) => [descriptor.id, descriptor]));

const DETACHED_METHODS = [
  "startDetached",
  "pollDetached",
  "killDetached",
] as const;

/** Stable, quoted rendering of a capability list for divergence messages. */
function formatCapabilities(capabilities: readonly string[]): string {
  return `[${[...capabilities]
    .sort()
    .map((capability) => `"${capability}"`)
    .join(", ")}]`;
}

/** Stable rendering of a preview access matrix for invariant messages. */
function formatPreview(preview: ProviderPreviewAccess | null): string {
  if (preview === null) return "null";
  return `{ auto: "${preview.auto}", signed: ${preview.signed}, public: ${preview.public} }`;
}

function previewsEqual(
  a: ProviderPreviewAccess | null,
  b: ProviderPreviewAccess | null,
): boolean {
  if (a === null || b === null) return a === b;
  return a.auto === b.auto && a.signed === b.signed && a.public === b.public;
}

/**
 * Checks a descriptor's Preview access matrix against its capabilities: the
 * matrix exists if and only if the Provider declares `"ports"`, and the mode
 * `auto` resolves to is one the Provider serves. Throws a descriptive `Error`
 * on the first violation.
 */
export function validatePreviewAccessContract(
  descriptor: ProviderDescriptor,
): void {
  const { id, preview } = descriptor;
  const ports = descriptor.capabilities.includes("ports");
  if (ports !== (preview !== null)) {
    throw new Error(
      `Provider adapter "${id}" ${ports ? "declares" : "does not declare"} the "ports" capability but its preview is ${formatPreview(preview)}`,
    );
  }
  if (
    preview !== null &&
    (preview.auto === "signed" ? !preview.signed : !preview.public)
  ) {
    throw new Error(
      `Provider adapter "${id}" preview resolves "auto" to "${preview.auto}" access it declares the Provider cannot serve`,
    );
  }
}

/**
 * Validates that a Provider adapter honors its catalog entry and that every
 * declared adapter-method capability is backed by real methods on the adapter
 * and, when supplied, on a sample Session handle. Throws a descriptive `Error`
 * on the first divergence found; returns silently when the contract holds.
 */
export function validateProviderAdapterContract(
  adapter: SandboxProviderAdapter,
  sampleSessionHandle?: SessionSandboxHandle,
): void {
  const descriptor = adapter.descriptor;
  const catalogEntry = PROVIDER_CATALOG_BY_ID.get(descriptor.id);
  if (!catalogEntry) {
    throw new Error(
      `Provider adapter descriptor id "${descriptor.id}" is not present in PROVIDER_CATALOG`,
    );
  }

  const divergences: string[] = [];
  if (descriptor.name !== catalogEntry.name) {
    divergences.push(
      `name "${descriptor.name}" != catalog "${catalogEntry.name}"`,
    );
  }
  if (descriptor.kind !== catalogEntry.kind) {
    divergences.push(
      `kind "${descriptor.kind}" != catalog "${catalogEntry.kind}"`,
    );
  }
  if (descriptor.imageKind !== catalogEntry.imageKind) {
    divergences.push(
      `imageKind "${descriptor.imageKind}" != catalog "${catalogEntry.imageKind}"`,
    );
  }
  if (
    descriptor.defaultSize.vcpu !== catalogEntry.defaultSize.vcpu ||
    descriptor.defaultSize.memoryGb !== catalogEntry.defaultSize.memoryGb
  ) {
    divergences.push(
      `defaultSize ${descriptor.defaultSize.vcpu}vCPU/${descriptor.defaultSize.memoryGb}GB != catalog ${catalogEntry.defaultSize.vcpu}vCPU/${catalogEntry.defaultSize.memoryGb}GB`,
    );
  }
  if (descriptor.pricing.hourlyUsd !== catalogEntry.pricing.hourlyUsd) {
    divergences.push(
      `pricing.hourlyUsd ${descriptor.pricing.hourlyUsd} != catalog ${catalogEntry.pricing.hourlyUsd}`,
    );
  }

  // The size table's default entry is the single source both derived fields and
  // the catalog entry are built from, so a hand-built descriptor must agree with
  // all three or the reported default size and price would be misleading.
  const adapterDefault = descriptor.sizeTable?.default;
  if (!adapterDefault) {
    divergences.push("sizeTable.default is missing");
  } else {
    if (
      adapterDefault.vcpu !== descriptor.defaultSize.vcpu ||
      adapterDefault.memoryGb !== descriptor.defaultSize.memoryGb
    ) {
      divergences.push(
        `sizeTable.default ${adapterDefault.vcpu}vCPU/${adapterDefault.memoryGb}GB != defaultSize ${descriptor.defaultSize.vcpu}vCPU/${descriptor.defaultSize.memoryGb}GB`,
      );
    }
    if (adapterDefault.hourlyUsd !== descriptor.pricing.hourlyUsd) {
      divergences.push(
        `sizeTable.default.hourlyUsd ${adapterDefault.hourlyUsd} != pricing.hourlyUsd ${descriptor.pricing.hourlyUsd}`,
      );
    }
    const catalogDefault = catalogEntry.sizeTable.default;
    if (
      adapterDefault.vcpu !== catalogDefault.vcpu ||
      adapterDefault.memoryGb !== catalogDefault.memoryGb ||
      adapterDefault.hourlyUsd !== catalogDefault.hourlyUsd
    ) {
      divergences.push(
        `sizeTable.default ${adapterDefault.vcpu}vCPU/${adapterDefault.memoryGb}GB/${adapterDefault.hourlyUsd}USD != catalog ${catalogDefault.vcpu}vCPU/${catalogDefault.memoryGb}GB/${catalogDefault.hourlyUsd}USD`,
      );
    }
  }

  const adapterCapabilities: readonly string[] = descriptor.capabilities;
  const catalogCapabilities: readonly string[] = catalogEntry.capabilities;
  const adapterCapabilitySet = new Set(adapterCapabilities);
  const catalogCapabilitySet = new Set(catalogCapabilities);
  if (
    adapterCapabilitySet.size !== catalogCapabilitySet.size ||
    [...adapterCapabilitySet].some(
      (capability) => !catalogCapabilitySet.has(capability),
    )
  ) {
    divergences.push(
      `capabilities ${formatCapabilities(adapterCapabilities)} != catalog ${formatCapabilities(catalogCapabilities)}`,
    );
  }
  if (!previewsEqual(descriptor.preview, catalogEntry.preview)) {
    divergences.push(
      `preview ${formatPreview(descriptor.preview)} != catalog ${formatPreview(catalogEntry.preview)}`,
    );
  }

  if (divergences.length > 0) {
    throw new Error(
      `Provider adapter "${descriptor.id}" descriptor diverges from PROVIDER_CATALOG: ${divergences.join("; ")}`,
    );
  }

  const capabilities = new Set<string>(descriptor.capabilities);

  // The descriptor's preview and capabilities equal the catalog entry's by
  // here, so one check on the descriptor covers both.
  validatePreviewAccessContract(descriptor);

  if (
    descriptor.imageKind === "oci" &&
    typeof adapter.createSessionSandbox !== "function"
  ) {
    throw new Error(
      `Provider adapter "${descriptor.id}" has imageKind "oci" but does not implement createSessionSandbox`,
    );
  }
  if (capabilities.has("custom-image") && descriptor.imageKind !== "oci") {
    throw new Error(
      `Provider adapter "${descriptor.id}" declares the "custom-image" capability but its imageKind is "${descriptor.imageKind}" (custom images require "oci")`,
    );
  }

  if (!sampleSessionHandle) {
    return;
  }
  if (capabilities.has("ports")) {
    if (typeof sampleSessionHandle.getPreviewUrl !== "function") {
      throw new Error(
        `Provider adapter "${descriptor.id}" declares the "ports" capability but the Session handle does not implement getPreviewUrl`,
      );
    }
  } else if (sampleSessionHandle.getPreviewUrl !== undefined) {
    throw new Error(
      `Provider adapter "${descriptor.id}" does not declare the "ports" capability but the Session handle implements getPreviewUrl`,
    );
  }
  if (capabilities.has("background")) {
    const missing = DETACHED_METHODS.filter(
      (method) => typeof sampleSessionHandle[method] !== "function",
    );
    if (missing.length > 0) {
      throw new Error(
        `Provider adapter "${descriptor.id}" declares the "background" capability but the Session handle is missing: ${missing.join(", ")}`,
      );
    }
  }
}

const IMAGE_KINDS: readonly ImageKind[] = ["oci", "provider-template", "none"];

function isIsoDate(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

function findEntryProblems(
  { id, kind }: ProviderDescriptor,
  label: string,
  entry: SizeTableEntry,
): string[] {
  const problems: string[] = [];
  if (!(entry.vcpu > 0) || !(entry.memoryGb > 0)) {
    problems.push(`${id}: ${label} entry must give positive vCPU and memory`);
  }
  if (
    !Number.isFinite(entry.hourlyUsd) ||
    (kind === "local" ? entry.hourlyUsd < 0 : entry.hourlyUsd <= 0)
  ) {
    problems.push(
      `${id}: ${label} entry price must be ${kind === "local" ? "nonnegative" : "positive"}`,
    );
  }
  if (!isIsoDate(entry.probedAt)) {
    problems.push(
      `${id}: ${label} entry probe date "${entry.probedAt}" is not a valid ISO date`,
    );
  }
  return problems;
}

/**
 * Lists what is wrong with a Provider's catalog declaration: a missing default
 * entry, an entry below its Sandbox Size minimum, an invalid price, an
 * invalid probe date, or an undeclared image kind. Empty means valid.
 */
export function findProviderCatalogProblems(
  descriptor: ProviderDescriptor,
): string[] {
  const id = descriptor.id;
  const problems: string[] = [];
  if (!IMAGE_KINDS.includes(descriptor.imageKind)) {
    problems.push(`${id}: image kind is not declared`);
  }

  const table = descriptor.sizeTable as
    Partial<ProviderDescriptor["sizeTable"]> | undefined;
  if (!table?.default) {
    problems.push(`${id}: default entry is missing`);
  } else {
    problems.push(...findEntryProblems(descriptor, "default", table.default));
  }

  const sizes = table?.sizes ?? {};
  for (const key of Object.keys(sizes)) {
    if (!SANDBOX_SIZES.includes(key as SandboxSize)) {
      problems.push(`${id}: unknown Sandbox Size "${key}"`);
    }
  }
  for (const size of SANDBOX_SIZES) {
    const entry = sizes[size];
    if (!entry) continue;
    const minimum = SANDBOX_SIZE_MINIMUMS[size];
    if (entry.vcpu < minimum.vcpu || entry.memoryGb < minimum.memoryGb) {
      problems.push(
        `${id}: ${size} entry gives ${entry.vcpu} vCPU / ${entry.memoryGb} GB, below the ${minimum.vcpu} vCPU / ${minimum.memoryGb} GB minimum`,
      );
    }
    problems.push(...findEntryProblems(descriptor, size, entry));
  }
  return problems;
}

/** Checks whether a provider has credentials via explicit input or environment fallback. */
export function isProviderConfiguredWithEnv(
  id: ProviderId,
  creds?: ProviderCredentials,
  env: ProviderEnv = getDefaultProcessEnv(),
): boolean {
  if (id === "docker") {
    return (
      creds?.dockerEnabled === true ||
      (!creds?.byokOnly && isTruthyEnvFlag(env.KUBIK_DOCKER_ENABLED))
    );
  }
  if (id === "daytona") {
    return Boolean(
      creds?.daytonaApiKey?.trim() ||
      (!creds?.byokOnly && env.DAYTONA_API_KEY?.trim()),
    );
  }
  if (id === "blaxel") {
    const apiKey =
      creds?.blaxelApiKey?.trim() ||
      (!creds?.byokOnly ? env.BL_API_KEY?.trim() : undefined);
    const workspace =
      creds?.blaxelWorkspace?.trim() ||
      (!creds?.byokOnly ? env.BL_WORKSPACE?.trim() : undefined);
    return Boolean(apiKey && workspace);
  }
  if (id === "instabox") {
    return Boolean(
      creds?.instaboxApiKey?.trim() ||
      (!creds?.byokOnly && env.INSTABOX_API_KEY?.trim()),
    );
  }
  if (id === "luxor") {
    return Boolean(
      creds?.luxorApiKey?.trim() ||
      (!creds?.byokOnly && env.LUXOR_API_KEY?.trim()),
    );
  }
  if (id === "modal") {
    const tokenId = creds?.modalTokenId?.trim();
    const tokenSecret = creds?.modalTokenSecret?.trim();
    const environment = creds?.modalEnvironment?.trim();
    // A BYOK pair is used whole or not at all, never completed from env.
    if (tokenId || tokenSecret) return Boolean(tokenId && tokenSecret);
    // An environment without a BYOK pair must not attach to operator tokens.
    if (environment) return false;
    return Boolean(
      !creds?.byokOnly &&
      env.MODAL_TOKEN_ID?.trim() &&
      env.MODAL_TOKEN_SECRET?.trim(),
    );
  }
  if (id === "vercel") {
    const token = creds?.vercelToken?.trim();
    const teamId = creds?.vercelTeamId?.trim();
    const projectId = creds?.vercelProjectId?.trim();
    // The SDK needs all three fields per call and would otherwise fill the
    // missing ones from the operator's environment, so a partial set is
    // never completed from env.
    if (token || teamId || projectId) {
      return Boolean(token && teamId && projectId);
    }
    return Boolean(
      !creds?.byokOnly &&
      env.VERCEL_TOKEN?.trim() &&
      env.VERCEL_TEAM_ID?.trim() &&
      env.VERCEL_PROJECT_ID?.trim(),
    );
  }
  if (id === "sprites") {
    return Boolean(
      creds?.spritesToken?.trim() ||
      (!creds?.byokOnly && env.SPRITES_TOKEN?.trim()),
    );
  }
  if (id === "smolmachines") {
    return Boolean(
      creds?.smolmachinesApiKey?.trim() ||
      (!creds?.byokOnly && env.SMOL_CLOUD_TOKEN?.trim()),
    );
  }
  if (id === "boat") {
    return Boolean(
      creds?.boatApiKey?.trim() ||
      (!creds?.byokOnly && env.BOAT_API_KEY?.trim()),
    );
  }
  if (id === "archil") {
    const apiKey = creds?.archilApiKey?.trim();
    const region = creds?.archilRegion?.trim();
    // A key is bound to its region and the SDK would fill a missing one from
    // the operator's environment, so a partial set is never completed.
    if (apiKey || region) return Boolean(apiKey && region);
    return Boolean(
      !creds?.byokOnly &&
      env.ARCHIL_API_KEY?.trim() &&
      env.ARCHIL_REGION?.trim(),
    );
  }
  return Boolean(
    creds?.boxdApiKey?.trim() || (!creds?.byokOnly && env.BOXD_API_KEY?.trim()),
  );
}
