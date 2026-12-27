"use node";

import {
  assertVercelAccessToken,
  createVercelAdapter as createBaseVercelAdapter,
  VERCEL_API_BASE_URL,
  type ResolvedVercelCredentials,
  type VercelClientFactory,
  type VercelClientLike,
  type VercelSandboxCreateParamsLike,
  type VercelSandboxGetParamsLike,
  type VercelSandboxLike,
} from "@kubik-dev/sdk/providers/vercel";
import { env } from "../_generated/server";
import type { SandboxProviderAdapter } from "./adapter";

async function convexVercelClientFactory(
  creds: ResolvedVercelCredentials,
): Promise<VercelClientLike> {
  // Refuse an OIDC token before the SDK is loaded, so it can never refresh
  // one from this deployment's own `VERCEL_OIDC_TOKEN`.
  assertVercelAccessToken(creds);
  // Keep the package literal so Convex bundles the Vercel SDK.
  const { Sandbox } = await import("@vercel/sandbox");
  const { Writable } = await import("node:stream");
  const auth = {
    token: creds.token,
    teamId: creds.teamId,
    projectId: creds.projectId,
    // Pinned so `VERCEL_SANDBOX_API_URL` can never redirect a caller's token.
    baseUrl: VERCEL_API_BASE_URL,
  };
  const createSandbox = async (
    params: VercelSandboxCreateParamsLike,
  ): Promise<VercelSandboxLike> => await Sandbox.create({ ...params, ...auth });
  const getSandbox = async (
    params: VercelSandboxGetParamsLike,
  ): Promise<VercelSandboxLike> => await Sandbox.get({ ...params, ...auth });
  return {
    createSandbox,
    getSandbox,
    createLogSink: (onChunk) =>
      new Writable({
        // Keep the SDK's strings intact instead of re-encoding them as buffers.
        decodeStrings: false,
        write(chunk, _encoding, callback) {
          onChunk(
            typeof chunk === "string"
              ? chunk
              : new TextDecoder().decode(chunk as Uint8Array),
          );
          callback();
        },
      }),
  };
}

export function createVercelAdapter(
  clientFactory: VercelClientFactory = convexVercelClientFactory,
): SandboxProviderAdapter {
  return createBaseVercelAdapter(clientFactory, env);
}
