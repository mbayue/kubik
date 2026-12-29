"use node";

import { createSmolmachinesAdapter as createStandaloneSmolmachinesAdapter } from "@kubik-dev/sdk/providers/smolmachines";

export function createSmolmachinesAdapter(fetcher?: typeof fetch) {
  // The hosted deployment only uses the caller's key.
  return createStandaloneSmolmachinesAdapter(fetcher, {});
}
