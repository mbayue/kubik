"use node";

import {
  buildLuxorClientOptions,
  classifyLuxorError,
  createLuxorAdapter as createBaseLuxorAdapter,
  LUXOR_DESCRIPTOR,
  type LuxorClientFactory,
  type LuxorClientLike,
  type LuxorCreateOptionsLike,
  type LuxorExecOptionsLike,
  type LuxorExecResultLike,
  type LuxorFileOptionsLike,
  type LuxorSessionCostLike,
  type LuxorSessionLike,
  type ResolvedLuxorCredentials,
} from "@kubik-dev/sdk/providers/luxor";
import { env } from "../_generated/server";
import type { SandboxProviderAdapter } from "./adapter";

export {
  buildLuxorClientOptions,
  classifyLuxorError,
  LUXOR_DESCRIPTOR,
  type LuxorClientFactory,
  type LuxorClientLike,
  type LuxorCreateOptionsLike,
  type LuxorExecOptionsLike,
  type LuxorExecResultLike,
  type LuxorFileOptionsLike,
  type LuxorSessionCostLike,
  type LuxorSessionLike,
  type ResolvedLuxorCredentials,
};

async function convexLuxorClientFactory(
  creds: ResolvedLuxorCredentials,
): Promise<LuxorClientLike> {
  // Keep static package literal so Convex esbuild bundles @luxorai/sandbox.
  const { LuxorSandbox } = await import("@luxorai/sandbox");
  return new LuxorSandbox(buildLuxorClientOptions(creds));
}

export function createLuxorAdapter(
  clientFactory: LuxorClientFactory = convexLuxorClientFactory,
): SandboxProviderAdapter {
  return createBaseLuxorAdapter(clientFactory, env);
}
