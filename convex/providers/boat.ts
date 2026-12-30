"use node";

import { createBoatAdapter as createStandaloneBoatAdapter } from "@kubik-dev/sdk/providers/boat";
import { env } from "../_generated/server";

export function createBoatAdapter(fetcher?: typeof fetch) {
  return createStandaloneBoatAdapter(fetcher, env);
}
