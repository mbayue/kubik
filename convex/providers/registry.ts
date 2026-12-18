import {
  isProviderConfiguredWithEnv,
  PROVIDER_CATALOG,
} from "@kubik-dev/sdk/providers/catalog";
import { env } from "../_generated/server";
import type {
  ProviderCredentials,
  ProviderId,
  ProviderRegistry,
} from "./adapter";

export { PROVIDER_CATALOG };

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
