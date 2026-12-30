"use node";

import { createSmolmachinesAdapter as createStandaloneSmolmachinesAdapter } from "@kubik-dev/sdk/providers/smolmachines";
import { env } from "../_generated/server";

export function createSmolmachinesAdapter(fetcher?: typeof fetch) {
  return createStandaloneSmolmachinesAdapter(fetcher, env);
}
