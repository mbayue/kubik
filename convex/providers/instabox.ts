"use node";

import {
  createInstaboxAdapter as createStandaloneInstaboxAdapter,
  classifyInstaboxError,
  computeInstaboxUsageUsd,
  INSTABOX_DESCRIPTOR,
  parseInstaboxPollOutput,
} from "@kubik-dev/sdk/providers/instabox";
import { env } from "../_generated/server";

export {
  classifyInstaboxError,
  computeInstaboxUsageUsd,
  INSTABOX_DESCRIPTOR,
  parseInstaboxPollOutput,
};

/** InstaBox is a plain `fetch` REST adapter, so there is no Provider SDK to bundle. */
export function createInstaboxAdapter(fetcher?: typeof fetch) {
  return createStandaloneInstaboxAdapter(fetcher, env);
}
