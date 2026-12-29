import {
  isProviderConfiguredWithEnv,
  PROVIDER_CATALOG,
  PROVIDER_CATALOG_BY_ID,
} from "@kubik-dev/sdk/providers/catalog";
import {
  resolveProviderCapabilities,
  type RoutingProviderSnapshot,
} from "@kubik-dev/sdk/routing";
import { env } from "../_generated/server";
import type {
  Capability,
  ImageKind,
  ProviderCredentials,
  ProviderId,
  ProviderRegistry,
  ProviderSizeTable,
} from "./adapter";

export { PROVIDER_CATALOG };

export function isVisibleProvider(
  provider: Pick<RoutingProviderSnapshot, "kind" | "status">,
) {
  return provider.kind !== "local" || provider.status !== "unconfigured";
}

/** Replaces stored Provider row prices with the code catalog's prices, size tables, image kinds, and capabilities. */
export function withCatalogDescriptor<
  T extends { providerId: ProviderId; hourlyUsd: number },
>(
  rows: T[],
): Array<
  T & {
    imageKind?: ImageKind;
    sizeTable?: ProviderSizeTable;
    capabilities?: Capability[];
  }
> {
  return rows.map((row) => {
    const descriptor = PROVIDER_CATALOG_BY_ID.get(row.providerId);
    return descriptor
      ? {
          ...row,
          hourlyUsd: descriptor.sizeTable.default.hourlyUsd,
          imageKind: descriptor.imageKind,
          sizeTable: descriptor.sizeTable,
          capabilities: resolveProviderCapabilities({
            providerId: row.providerId,
            imageKind: descriptor.imageKind,
            capabilities: descriptor.capabilities,
          }),
        }
      : row;
  });
}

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
  // Standalone Docker settings are never caller credentials on Convex.
  if (id === "docker") {
    if (creds?.byokOnly) return false;
    creds = undefined;
  }
  if (testOverrideRegistry) {
    return testOverrideRegistry[id].configured(creds);
  }
  const hostedByokOnly = id === "boat" || id === "smolmachines";
  return isProviderConfiguredWithEnv(id, creds, hostedByokOnly ? {} : env);
}
