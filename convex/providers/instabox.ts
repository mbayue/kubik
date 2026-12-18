"use node";

import {
  buildInstaboxClientFromSdk,
  classifyInstaboxError,
  computeInstaboxUsageUsd,
  createInstaboxAdapter as createBaseInstaboxAdapter,
  INSTABOX_DESCRIPTOR,
  parseInstaboxPollOutput,
  type InstaboxClientFactory,
  type InstaboxClientLike,
  type InstaboxCommandHandleLike,
  type InstaboxCommandResultLike,
  type InstaboxCreateMachinePayload,
  type InstaboxOperationLike,
  type InstaboxSandboxLike,
  type InstaboxSandboxUsageLike,
} from "@kubik-dev/sdk/providers/instabox";
import { env } from "../_generated/server";
import type { SandboxProviderAdapter } from "./adapter";

export {
  classifyInstaboxError,
  computeInstaboxUsageUsd,
  INSTABOX_DESCRIPTOR,
  parseInstaboxPollOutput,
  type InstaboxClientFactory,
  type InstaboxClientLike,
  type InstaboxCommandHandleLike,
  type InstaboxCommandResultLike,
  type InstaboxCreateMachinePayload,
  type InstaboxOperationLike,
  type InstaboxSandboxLike,
  type InstaboxSandboxUsageLike,
};

async function convexInstaboxClientFactory(
  apiKey: string,
  apiUrl: string,
): Promise<InstaboxClientLike> {
  // Keep static package literal so Convex esbuild bundles @insforge/instabox-sdk.
  const { Sandbox } = await import("@insforge/instabox-sdk");
  return buildInstaboxClientFromSdk(Sandbox, apiKey, apiUrl);
}

export function createInstaboxAdapter(
  clientFactory: InstaboxClientFactory = convexInstaboxClientFactory,
): SandboxProviderAdapter {
  return createBaseInstaboxAdapter(clientFactory, env);
}
