import type { ProviderId } from "../../packages/sdk/src/providers/adapter";
import { PROVIDER_CATALOG_BY_ID } from "../../packages/sdk/src/providers/catalog";

/** Returns the display name for a Provider id, falling back to the raw id. */
export function formatProviderName(providerId: string): string {
  return (
    PROVIDER_CATALOG_BY_ID.get(providerId as ProviderId)?.name ?? providerId
  );
}

/**
 * Formats a Routing Policy strategy or stored `policyUsed` value into a single
 * consistent UI label (for example `failover_chain` -> "Failover chain",
 * `pinned:blaxel` -> "Pinned to Blaxel").
 */
export function formatPolicyLabel(policyOrStrategy: string): string {
  switch (policyOrStrategy) {
    case "fastest":
      return "Fastest";
    case "cheapest":
      return "Cheapest";
    case "failover_chain":
      return "Failover chain";
    case "race":
      return "Race";
    case "pinned":
      return "Pinned";
    default: {
      if (policyOrStrategy.startsWith("pinned:")) {
        const providerId = policyOrStrategy.slice("pinned:".length).trim();
        if (!providerId) {
          return "Pinned";
        }
        return `Pinned to ${formatProviderName(providerId)}`;
      }
      return policyOrStrategy;
    }
  }
}

/** Formats the boot-stall failover delay in seconds (for example "fail over after 2 s"). */
export function formatBootStallFallback(
  ms: number,
  options?: { capitalize?: boolean },
): string {
  const seconds = ms / 1000;
  const formatted = Number.isInteger(seconds)
    ? String(seconds)
    : seconds.toFixed(1).replace(/\.0$/, "");
  const verb = options?.capitalize ? "Fail" : "fail";
  return `${verb} over after ${formatted} s`;
}
