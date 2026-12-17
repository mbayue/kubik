import { env } from "../_generated/server";
import type {
  ProviderCredentials,
  ProviderDescriptor,
  ProviderId,
  ProviderRegistry,
} from "./adapter";

export const PROVIDER_CATALOG: ProviderDescriptor[] = [
  {
    id: "daytona",
    name: "Daytona",
    kind: "real",
    capabilities: ["ports", "pause", "custom-image", "background"],
    pricing: {
      vcpuHourUsd: 0.0504,
      gbHourUsd: 0.0162,
      hourlyUsd: 0.0666,
      billingModel: "allocated",
    },
    defaultSize: { vcpu: 1, memoryGb: 1 },
    baselineBootMs: 1180,
    baselineExecMs: 240,
  },
  {
    id: "blaxel",
    name: "Blaxel",
    kind: "real",
    capabilities: ["ports", "custom-image", "background"],
    pricing: {
      vcpuHourUsd: 0.066,
      gbHourUsd: 0.0085,
      hourlyUsd: 0.083,
      billingModel: "allocated",
    },
    defaultSize: { vcpu: 1, memoryGb: 2 },
    baselineBootMs: 740,
    baselineExecMs: 190,
  },
  {
    id: "instabox",
    name: "InstaBox",
    kind: "real",
    capabilities: ["ports", "pause", "background", "custom-image", "gpu"],
    pricing: {
      vcpuHourUsd: 0.004,
      gbHourUsd: 0.00225,
      hourlyUsd: 0.034,
      billingModel: "allocated",
    },
    defaultSize: { vcpu: 4, memoryGb: 8 },
    baselineBootMs: 920,
    baselineExecMs: 210,
  },
  {
    id: "boxd",
    name: "Boxd",
    kind: "real",
    capabilities: ["ports", "pause", "background", "custom-image"],
    pricing: {
      vcpuHourUsd: 0.047,
      gbHourUsd: 0.014,
      hourlyUsd: 0.206,
      billingModel: "active-cpu",
    },
    defaultSize: { vcpu: 2, memoryGb: 8 },
    baselineBootMs: 880,
    baselineExecMs: 200,
  },
];

let testOverrideRegistry: ProviderRegistry | null = null;

export function setProviderRegistryForTests(registry: ProviderRegistry): void {
  testOverrideRegistry = registry;
}

export function resetProviderRegistryForTests(): void {
  testOverrideRegistry = null;
}

export function getTestOverrideRegistry(): ProviderRegistry | null {
  return testOverrideRegistry;
}

export function isProviderConfigured(
  id: ProviderId,
  creds?: ProviderCredentials,
): boolean {
  if (testOverrideRegistry) {
    return testOverrideRegistry[id].configured(creds);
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
  return Boolean(
    creds?.boxdApiKey?.trim() || (!creds?.byokOnly && env.BOXD_API_KEY?.trim()),
  );
}
