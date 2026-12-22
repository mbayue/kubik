import type { ProviderId } from "../../packages/sdk/src/providers/adapter";
import { PROVIDER_CATALOG_BY_ID } from "../../packages/sdk/src/providers/catalog";
import type { RoutingStrategy } from "../../packages/sdk/src/routing/engine";
import { formatSeconds } from "./runDisplay";

export type { RoutingStrategy };

/**
 * A Routing Policy strategy, a Race, or a stored `policyUsed` value. Known
 * values autocomplete; any other stored string is still accepted.
 */
export type PolicyLabelInput =
  RoutingStrategy | "race" | "pinned" | `pinned:${string}` | (string & {});

const POLICY_LABELS: Record<RoutingStrategy | "race" | "pinned", string> = {
  fastest: "Fastest",
  cheapest: "Cheapest",
  failover_chain: "Failover chain",
  race: "Race",
  pinned: "Pinned",
};

function isKnownPolicy(value: string): value is keyof typeof POLICY_LABELS {
  return Object.prototype.hasOwnProperty.call(POLICY_LABELS, value);
}

/** Returns the display name for a Provider id, falling back to the raw id. */
export function formatProviderName(providerId: string): string {
  return (
    PROVIDER_CATALOG_BY_ID.get(providerId as ProviderId)?.name ?? providerId
  );
}

/** Provider name for a Run or Session feed row, or "Auto" before routing picks one. */
export function formatRunProviderLabel(
  providerId: string | null | undefined,
): string {
  return providerId ? formatProviderName(providerId) : "Auto";
}

/**
 * Formats a Routing Policy strategy or stored `policyUsed` value into a single
 * consistent UI label (for example `failover_chain` -> "Failover chain",
 * `pinned:blaxel` -> "Pinned to Blaxel").
 */
export function formatPolicyLabel(policyOrStrategy: PolicyLabelInput): string {
  if (isKnownPolicy(policyOrStrategy)) {
    return POLICY_LABELS[policyOrStrategy];
  }
  if (policyOrStrategy.startsWith("pinned:")) {
    const providerId = policyOrStrategy.slice("pinned:".length).trim();
    if (!providerId) {
      return POLICY_LABELS.pinned;
    }
    return `Pinned to ${formatProviderName(providerId)}`;
  }
  return policyOrStrategy;
}

/** Formats the boot-stall failover delay in seconds (for example "fail over after 2 s"). */
export function formatBootStallFallback(ms: number): string {
  return `fail over after ${formatSeconds(ms, { trimZero: true })}`;
}

/** Explain why the Routing Policy fallback Apply button is disabled, or null when enabled. */
export function getApplyFallbackDisabledReason(args: {
  saving: boolean;
  isValid: boolean;
  isEdited: boolean;
  minMs: number;
  maxMs: number;
}): string | null {
  if (args.saving) {
    return null;
  }
  if (!args.isValid) {
    return `Enter ${args.minMs} to ${args.maxMs} ms`;
  }
  if (!args.isEdited) {
    return "No changes";
  }
  return null;
}
