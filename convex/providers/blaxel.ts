"use node";

import {
  BLAXEL_DESCRIPTOR,
  classifyBlaxelError,
  computeBlaxelMemoryGb,
  createBlaxelAdapter as createStandaloneBlaxelAdapter,
  type BlaxelFetch,
} from "@kubik-dev/sdk/providers/blaxel";
import { env } from "../_generated/server";
import type { SandboxProviderAdapter } from "./adapter";

export { BLAXEL_DESCRIPTOR, classifyBlaxelError, computeBlaxelMemoryGb };
export type { BlaxelFetch };

/** Blaxel is a plain `fetch` REST adapter, so there is no Provider SDK to bundle. */
export function createBlaxelAdapter(
  fetcher?: BlaxelFetch,
): SandboxProviderAdapter {
  return createStandaloneBlaxelAdapter(fetcher, env);
}
