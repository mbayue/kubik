import {
  BLAXEL_DESCRIPTOR,
  classifyBlaxelError,
  computeBlaxelMemoryGb,
  createBlaxelAdapter as createBaseBlaxelAdapter,
  type BlaxelPreviewLike,
  type BlaxelPreviewsLike,
  type BlaxelPreviewTokenLike,
  type BlaxelProcessResponseLike,
  type BlaxelSandboxLike,
  type BlaxelSdkFactory,
  type BlaxelSdkLike,
} from "@kubik-dev/sdk/providers/blaxel";
import { env } from "../_generated/server";
import type { SandboxProviderAdapter } from "./adapter";

export {
  BLAXEL_DESCRIPTOR,
  classifyBlaxelError,
  computeBlaxelMemoryGb,
  type BlaxelPreviewLike,
  type BlaxelPreviewsLike,
  type BlaxelPreviewTokenLike,
  type BlaxelProcessResponseLike,
  type BlaxelSandboxLike,
  type BlaxelSdkFactory,
  type BlaxelSdkLike,
};

async function convexBlaxelSdkFactory(): Promise<BlaxelSdkLike> {
  // Keep static package literal so Convex esbuild bundles @blaxel/core.
  const core = await import("@blaxel/core");
  return {
    initialize: (config) => core.initialize(config),
    clearCredentials: () => {
      (core.settings as { credentials?: unknown }).credentials = null;
    },
    SandboxInstance:
      core.SandboxInstance as unknown as BlaxelSdkLike["SandboxInstance"],
  };
}

export function createBlaxelAdapter(
  sdkFactory: BlaxelSdkFactory = convexBlaxelSdkFactory,
): SandboxProviderAdapter {
  return createBaseBlaxelAdapter(sdkFactory, env);
}
