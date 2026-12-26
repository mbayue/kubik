import {
  classifyDaytonaError,
  createDaytonaAdapter as createBaseDaytonaAdapter,
  DAYTONA_DESCRIPTOR,
  type DaytonaAdapterOptions,
  type DaytonaClientFactory,
  type DaytonaClientLike,
  type DaytonaFsLike,
  type DaytonaProcessLike,
  type DaytonaSandboxLike,
} from "@kubik-dev/sdk/providers/daytona";
import { env } from "../_generated/server";
import type { SandboxProviderAdapter } from "./adapter";

export {
  classifyDaytonaError,
  DAYTONA_DESCRIPTOR,
  type DaytonaClientFactory,
  type DaytonaClientLike,
  type DaytonaFsLike,
  type DaytonaProcessLike,
  type DaytonaSandboxLike,
};

async function convexDaytonaClientFactory(
  apiKey: string,
  opts?: { isByok?: boolean },
): Promise<DaytonaClientLike> {
  // Keep static package literal so Convex esbuild bundles @daytonaio/sdk.
  const { Daytona } = await import("@daytonaio/sdk");
  if (opts?.isByok) {
    return new Daytona({
      apiKey,
      apiUrl: "https://app.daytona.io/api",
      otelEnabled: false,
    });
  }
  return new Daytona({ apiKey });
}

export function createDaytonaAdapter(
  clientFactory: DaytonaClientFactory = convexDaytonaClientFactory,
  opts?: DaytonaAdapterOptions,
): SandboxProviderAdapter {
  return createBaseDaytonaAdapter(clientFactory, env, opts);
}
