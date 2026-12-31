import type { ByokStandaloneEnvKey } from "../byok.js";
import { ProviderAdapterError, type ProviderId } from "./adapter.js";

/**
 * Environment variables consulted by provider adapters for fallback
 * credentials. Every cloud BYOK variable is derived from the spec table in
 * `byok.ts`; the rest are Provider or Docker settings the table does not own.
 */
export type ProviderEnv = Partial<Record<ByokStandaloneEnvKey, string>> & {
  BL_REGION?: string;
  KUBIK_DOCKER_ENABLED?: string;
  DOCKER_HOST?: string;
  KUBIK_DOCKER_IMAGE?: string;
};

export function isTruthyEnvFlag(value?: string): boolean {
  return /^(1|true)$/i.test(value?.trim() ?? "");
}

/** Reads `process.env` dynamically without referencing Node-only global types. */
export function getDefaultProcessEnv(): ProviderEnv {
  return (globalThis as { process?: { env?: ProviderEnv } }).process?.env ?? {};
}

/** Dynamically loads an optional provider SDK at call time so bundlers skip uninstalled peers. */
export async function importOptionalPackage<T>(
  packageName: string,
  providerId: ProviderId,
  providerName: string,
): Promise<T> {
  try {
    const spec: string = packageName;
    return (await import(spec)) as T;
  } catch (error) {
    const detail = error instanceof Error ? ` (${error.message})` : "";
    throw new ProviderAdapterError(
      providerId,
      "setup",
      `Provider "${providerName}" requires optional package "${packageName}". Install it with: npm install ${packageName}${detail}`,
      500,
    );
  }
}
