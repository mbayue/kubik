import { ProviderAdapterError, type ProviderId } from "./adapter.js";

/** Environment variables consulted by provider adapters for fallback credentials. */
export interface ProviderEnv {
  DAYTONA_API_KEY?: string;
  BL_API_KEY?: string;
  BL_WORKSPACE?: string;
  BL_REGION?: string;
  INSTABOX_API_KEY?: string;
  BOXD_API_KEY?: string;
  BOXD_REGION?: string;
  LUXOR_API_KEY?: string;
}

/** Reads `process.env` dynamically without referencing Node-only global types. */
export function getDefaultProcessEnv(): ProviderEnv {
  return (
    (globalThis as { process?: { env?: ProviderEnv } }).process?.env ?? {}
  );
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
