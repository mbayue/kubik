import {
  SANDBOX_SIZE_MINIMUMS,
  SANDBOX_SIZES,
  type ImageKind,
  type ProviderCredentials,
  type ProviderDescriptor,
  type ProviderId,
  type SandboxSize,
  type SizeTableEntry,
} from "./adapter.js";
import { getDefaultProcessEnv, type ProviderEnv } from "./env.js";

/** Date the current default sizes and prices were last verified against each Provider. */
const DEFAULT_ENTRY_PROBED_AT = "2026-12-20";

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

export const PROVIDER_CATALOG: ProviderDescriptor[] = [
  defineProvider({
    id: "daytona",
    name: "Daytona",
    kind: "real",
    capabilities: ["ports", "pause", "background"],
    imageKind: "oci",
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
];

/** The catalog keyed by Provider id. */
export const PROVIDER_CATALOG_BY_ID: ReadonlyMap<
  ProviderId,
  ProviderDescriptor
> = new Map(PROVIDER_CATALOG.map((descriptor) => [descriptor.id, descriptor]));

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
  id: ProviderId,
  label: string,
  entry: SizeTableEntry,
): string[] {
  const problems: string[] = [];
  if (!(entry.vcpu > 0) || !(entry.memoryGb > 0)) {
    problems.push(`${id}: ${label} entry must give positive vCPU and memory`);
  }
  if (!(entry.hourlyUsd > 0)) {
    problems.push(`${id}: ${label} entry price must be positive`);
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
 * entry, an entry below its Sandbox Size minimum, a non-positive price, an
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
    problems.push(...findEntryProblems(id, "default", table.default));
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
    problems.push(...findEntryProblems(id, size, entry));
  }
  return problems;
}

/** Checks whether a provider has credentials via explicit input or environment fallback. */
export function isProviderConfiguredWithEnv(
  id: ProviderId,
  creds?: ProviderCredentials,
  env: ProviderEnv = getDefaultProcessEnv(),
): boolean {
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
  return Boolean(
    creds?.boxdApiKey?.trim() || (!creds?.byokOnly && env.BOXD_API_KEY?.trim()),
  );
}
