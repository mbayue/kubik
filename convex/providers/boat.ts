"use node";

import { createBoatAdapter as createStandaloneBoatAdapter } from "@kubik-dev/sdk/providers/boat";

// Hosted Boat requests must supply the caller's key.
export function createBoatAdapter() {
  return createStandaloneBoatAdapter(undefined, {});
}
