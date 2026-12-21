import {
  isProviderConfiguredWithEnv,
  PROVIDER_CATALOG,
} from "@kubik-dev/sdk/providers/catalog";
import { env } from "../_generated/server";
import type {
  ImageKind,
  ProviderCredentials,
  ProviderId,
  ProviderRegistry,
  ProviderSizeTable,
} from "./adapter";

export { PROVIDER_CATALOG };

const CATALOG_BY_ID = new Map(
  PROVIDER_CATALOG.map((descriptor) => [descriptor.id, descriptor]),
);

/** Replaces stored Provider row prices with the code catalog's prices, size tables, and image kinds. */
export function withCatalogPricing<
  T extends { providerId: ProviderId; hourlyUsd: number },
>(
  rows: T[],
): Array<T & { imageKind?: ImageKind; sizeTable?: ProviderSizeTable }> {
  return rows.map((row) => {
    const descriptor = CATALOG_BY_ID.get(row.providerId);
    return descriptor
      ? {
          ...row,
          hourlyUsd: descriptor.sizeTable.default.hourlyUsd,
          imageKind: descriptor.imageKind,
          sizeTable: descriptor.sizeTable,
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
