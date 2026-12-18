"use node";

import {
  BOXD_DESCRIPTOR,
  buildBoxdDetachedPollScript,
  buildBoxdDetachedStartScript,
  classifyBoxdError,
  createBoxdAdapter as createBaseBoxdAdapter,
  parseBoxdDetachedPollOutput,
  type BoxdClientFactory,
  type BoxdClientLike,
  type BoxdExecStreamLike,
  type ResolvedBoxdCredentials,
} from "@kubik-dev/sdk/providers/boxd";
import { env } from "../_generated/server";
import type { SandboxProviderAdapter } from "./adapter";

export {
  BOXD_DESCRIPTOR,
  buildBoxdDetachedPollScript,
  buildBoxdDetachedStartScript,
  classifyBoxdError,
  parseBoxdDetachedPollOutput,
  type BoxdClientFactory,
  type BoxdClientLike,
  type BoxdExecStreamLike,
  type ResolvedBoxdCredentials,
};

async function convexBoxdClientFactory(
  creds: ResolvedBoxdCredentials,
): Promise<BoxdClientLike> {
  // Keep static package literal so Convex esbuild bundles @boxd-sh/sdk.
  const { Boxd } = await import("@boxd-sh/sdk");
  return new Boxd({
    apiKey: creds.apiKey,
    ...(creds.region ? { region: creds.region } : {}),
    ...(creds.isByok ? { baseURL: "https://boxd.sh:9443" } : {}),
    maxRetries: 1,
  });
}

export function createBoxdAdapter(
  clientFactory: BoxdClientFactory = convexBoxdClientFactory,
): SandboxProviderAdapter {
  return createBaseBoxdAdapter(clientFactory, env);
}
