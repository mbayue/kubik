"use node";

import {
  createDockerAdapter as createBaseDockerAdapter,
  type DockerTransport,
} from "@kubik-dev/sdk/providers/docker";
import { env } from "../_generated/server";
import type { SandboxProviderAdapter } from "./adapter";

export type { DockerTransport };

export function createDockerAdapter(
  transport?: DockerTransport,
): SandboxProviderAdapter {
  return createBaseDockerAdapter({ transport }, env);
}
