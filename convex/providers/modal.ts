"use node";

import {
  createModalAdapter as createBaseModalAdapter,
  type ModalClientFactory,
  type ModalClientLike,
  type ResolvedModalCredentials,
} from "@kubik-dev/sdk/providers/modal";
import { env } from "../_generated/server";
import type { SandboxProviderAdapter } from "./adapter";

async function convexModalClientFactory(
  creds: ResolvedModalCredentials,
): Promise<ModalClientLike> {
  // Keep the package literal so Convex bundles the Modal SDK.
  const { ModalClient } = await import("modal");
  const client = new ModalClient({
    tokenId: creds.tokenId,
    tokenSecret: creds.tokenSecret,
    environment: creds.environment,
  });
  // A BYOK client without an explicit environment uses its workspace default,
  // never the operator's MODAL_ENVIRONMENT inherited by the SDK profile.
  if (creds.isByok && !creds.environment && client.profile) {
    client.profile.environment = undefined;
  }
  return client;
}

export function createModalAdapter(
  clientFactory: ModalClientFactory = convexModalClientFactory,
): SandboxProviderAdapter {
  return createBaseModalAdapter(clientFactory, env);
}
