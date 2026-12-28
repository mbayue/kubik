"use node";

import {
  createSpritesAdapter as createBaseSpritesAdapter,
  type SpritesFetch,
} from "@kubik-dev/sdk/providers/sprites";
import { env } from "../_generated/server";
import type { SandboxProviderAdapter } from "./adapter";

/** Sprites is a plain `fetch` REST adapter, so there is no Provider SDK to bundle. */
export function createSpritesAdapter(
  fetchImpl?: SpritesFetch,
): SandboxProviderAdapter {
  return createBaseSpritesAdapter(fetchImpl, env);
}
