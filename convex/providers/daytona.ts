"use node";

import {
  classifyDaytonaError,
  createDaytonaAdapter as createStandaloneDaytonaAdapter,
  DAYTONA_DESCRIPTOR,
  type DaytonaAdapterOptions,
  type DaytonaClientFactory,
  type DaytonaClientLike,
  type DaytonaFetch,
  type DaytonaFsLike,
  type DaytonaProcessLike,
  type DaytonaSandboxLike,
} from "@kubik-dev/sdk/providers/daytona";
import { env } from "../_generated/server";
import type { SandboxProviderAdapter } from "./adapter";

export {
  classifyDaytonaError,
  DAYTONA_DESCRIPTOR,
  type DaytonaAdapterOptions,
  type DaytonaClientFactory,
  type DaytonaClientLike,
  type DaytonaFetch,
  type DaytonaFsLike,
  type DaytonaProcessLike,
  type DaytonaSandboxLike,
};

/** Daytona talks pure REST, so there is no Provider SDK to bundle. */
export function createDaytonaAdapter(
  fetcher?: DaytonaFetch,
  opts?: DaytonaAdapterOptions,
): SandboxProviderAdapter {
  return createStandaloneDaytonaAdapter(fetcher, env, opts);
}
