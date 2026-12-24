import {
  isProviderConfiguredWithEnv,
  PROVIDER_CATALOG,
  PROVIDER_CATALOG_BY_ID,
} from "@kubik-dev/sdk/providers/catalog";
import { resolveProviderCapabilities } from "@kubik-dev/sdk/routing";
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
  if (testOverrideRegistry) {
    return testOverrideRegistry[id].configured(creds);
  }
  return isProviderConfiguredWithEnv(id, creds, env);
}
