"use node";

import {
  ARCHIL_MAX_THROTTLE_WAIT_SECONDS,
  createArchilAdapter as createBaseArchilAdapter,
  type ArchilClientFactory,
  type ArchilClientLike,
  type ArchilFetch,
  type ResolvedArchilCredentials,
} from "@kubik-dev/sdk/providers/archil";
import { env } from "../_generated/server";
import type { SandboxProviderAdapter } from "./adapter";

async function convexArchilClientFactory(
  creds: ResolvedArchilCredentials,
): Promise<ArchilClientLike> {
  // Keep the package literal so Convex bundles the Archil SDK.
  const { Archil } = await import("disk");
  // Every option is explicit: the SDK would otherwise fall back to this
  // deployment's own `ARCHIL_*` variables.
  return new Archil({
    apiKey: creds.apiKey,
    region: creds.region,
    maxThrottleWait: ARCHIL_MAX_THROTTLE_WAIT_SECONDS,
  });
}

export function createArchilAdapter(
  clientFactory: ArchilClientFactory = convexArchilClientFactory,
  fetchImpl?: ArchilFetch,
): SandboxProviderAdapter {
  return createBaseArchilAdapter(clientFactory, env, fetchImpl);
}
