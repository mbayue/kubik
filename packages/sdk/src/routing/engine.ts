import type { ProviderId, ProviderKind } from "../providers/adapter.js";

export const PRICE_TIE_RATIO = 0.1;
export const DEFAULT_ROUTING_CHAIN: ProviderId[] = [
  "daytona",
  "blaxel",
  "instabox",
  "boxd",
  "luxor",
];
export const DEFAULT_QUICK_FALLBACK_MS = 2000;

export type RoutingStrategy = "fastest" | "cheapest" | "failover_chain";

export interface RoutingProviderSnapshot {
  providerId: ProviderId;
  name: string;
  kind: ProviderKind;
  status: "healthy" | "degraded" | "cooldown" | "unconfigured";
  hourlyUsd: number;
  medianBootMs: number;
  medianExecMs: number;
  inCooldown: boolean;
  cooldownUntil: number | null;
}

export interface RoutingPolicyConfig {
  strategy: RoutingStrategy;
  chain: ProviderId[];
  quickFallbackMs: number;
}

export interface RoutingInput {
  providers: RoutingProviderSnapshot[];
  policy: RoutingPolicyConfig;
  pinnedProvider?: ProviderId | null;
  expectedSeconds?: number;
  byokProviders?: ProviderId[];
  budgetExhaustedForReal?: boolean;
}

export interface CandidateDecision {
  providerId: ProviderId;
  providerName: string;
  estimatedCostUsd: number;
  expectedBootMs: number;
  expectedTotalMs: number;
}

export interface RoutePreviewResult {
  providerId: ProviderId | null;
  providerName: string | null;
  strategy: RoutingStrategy | "pinned";
  estimatedCostUsd: number;
  expectedBootMs: number;
  expectedTotalMs: number;
  quickFallbackMs: number | null;
  candidates: CandidateDecision[];
  reason: string;
}

function compareLex(a: string, b: string): number {
  if (a < b) return -1;
  if (a > b) return 1;
  return 0;
}

function isProviderConfigured(
  provider: RoutingProviderSnapshot,
  byokSet: ReadonlySet<ProviderId>,
): boolean {
  return provider.status !== "unconfigured" || byokSet.has(provider.providerId);
}

function isProviderBudgetAllowed(
  provider: RoutingProviderSnapshot,
  byokSet: ReadonlySet<ProviderId>,
  budgetExhaustedForReal: boolean,
): boolean {
  return !(
    budgetExhaustedForReal &&
    provider.kind === "real" &&
    !byokSet.has(provider.providerId)
  );
}

function isProviderInCooldown(provider: RoutingProviderSnapshot): boolean {
  return provider.inCooldown || provider.status === "cooldown";
}

function toCandidateDecision(
  provider: RoutingProviderSnapshot,
  expectedSeconds: number,
): CandidateDecision {
  return {
    providerId: provider.providerId,
    providerName: provider.name,
    estimatedCostUsd: estimateCostForSeconds(
      provider.hourlyUsd,
      expectedSeconds,
    ),
    expectedBootMs: provider.medianBootMs,
    expectedTotalMs: provider.medianBootMs + provider.medianExecMs,
  };
}

export function estimateCostForSeconds(
  hourlyUsd: number,
  expectedSeconds: number,
): number {
  const seconds = Math.max(1, expectedSeconds);
  return Number(((hourlyUsd / 3600) * seconds).toFixed(6));
}

export function selectCandidates(input: RoutingInput): CandidateDecision[] {
  const byokSet = new Set<ProviderId>(input.byokProviders ?? []);
  const budgetExhaustedForReal = Boolean(input.budgetExhaustedForReal);
  const expectedSeconds = Math.max(1, input.expectedSeconds ?? 5);

  if (input.pinnedProvider) {
    const pinned = input.providers.find(
      (provider) => provider.providerId === input.pinnedProvider,
    );
    if (
      !pinned ||
      !isProviderConfigured(pinned, byokSet) ||
      !isProviderBudgetAllowed(pinned, byokSet, budgetExhaustedForReal)
    ) {
      return [];
    }
    return [toCandidateDecision(pinned, expectedSeconds)];
  }

  const eligibleProviders = input.providers.filter(
    (provider) =>
      isProviderConfigured(provider, byokSet) &&
      isProviderBudgetAllowed(provider, byokSet, budgetExhaustedForReal) &&
      !isProviderInCooldown(provider),
  );

  if (eligibleProviders.length === 0) {
    return [];
  }

  const candidates = eligibleProviders.map((provider) =>
    toCandidateDecision(provider, expectedSeconds),
  );

  switch (input.policy.strategy) {
    case "fastest":
      return [...candidates].sort(
        (a, b) =>
          a.expectedTotalMs - b.expectedTotalMs ||
          a.estimatedCostUsd - b.estimatedCostUsd ||
          compareLex(a.providerId, b.providerId),
      );

    case "cheapest": {
      const minCost = Math.min(
        ...candidates.map((candidate) => candidate.estimatedCostUsd),
      );
      const tieCeiling = minCost * (1 + PRICE_TIE_RATIO) + 1e-9;

      return [...candidates].sort((a, b) => {
        const aInBand = a.estimatedCostUsd <= tieCeiling;
        const bInBand = b.estimatedCostUsd <= tieCeiling;
        if (aInBand !== bInBand) {
          return aInBand ? -1 : 1;
        }
        if (aInBand) {
          return (
            a.expectedTotalMs - b.expectedTotalMs ||
            a.estimatedCostUsd - b.estimatedCostUsd ||
            compareLex(a.providerId, b.providerId)
          );
        }
        return (
          a.estimatedCostUsd - b.estimatedCostUsd ||
          a.expectedTotalMs - b.expectedTotalMs ||
          compareLex(a.providerId, b.providerId)
        );
      });
    }

    case "failover_chain": {
      const byId = new Map<ProviderId, CandidateDecision>();
      for (const candidate of candidates) {
        byId.set(candidate.providerId, candidate);
      }

      const ordered: CandidateDecision[] = [];
      const seen = new Set<ProviderId>();
      for (const providerId of input.policy.chain) {
        if (seen.has(providerId)) continue;
        seen.add(providerId);
        const match = byId.get(providerId);
        if (match) {
          ordered.push(match);
        }
      }
      return ordered;
    }
  }
}

function buildEmptyReason(input: RoutingInput): string {
  const byokSet = new Set<ProviderId>(input.byokProviders ?? []);
  const budgetExhaustedForReal = Boolean(input.budgetExhaustedForReal);

  if (input.pinnedProvider) {
    const pinned = input.providers.find(
      (provider) => provider.providerId === input.pinnedProvider,
    );
    if (!pinned) {
      return `Pinned provider "${input.pinnedProvider}" is unavailable`;
    }
    if (!isProviderConfigured(pinned, byokSet)) {
      return `Pinned provider "${pinned.name}" is unconfigured`;
    }
    if (!isProviderBudgetAllowed(pinned, byokSet, budgetExhaustedForReal)) {
      return `Pinned provider "${pinned.name}" blocked by daily budget cap`;
    }
    return `Pinned provider "${pinned.name}" is unavailable`;
  }

  if (input.providers.length === 0) {
    return "No providers available";
  }

  const configured = input.providers.filter((provider) =>
    isProviderConfigured(provider, byokSet),
  );
  if (configured.length === 0) {
    return "No configured providers available";
  }

  const budgetAllowed = configured.filter((provider) =>
    isProviderBudgetAllowed(provider, byokSet, budgetExhaustedForReal),
  );
  if (budgetAllowed.length === 0) {
    return "Daily real-provider budget reached; provide BYOK keys to continue.";
  }

  const active = budgetAllowed.filter(
    (provider) => !isProviderInCooldown(provider),
  );
  if (active.length === 0) {
    return "All configured providers are currently in cooldown";
  }

  return "No eligible providers match the active failover chain";
}

function buildSelectionReason(strategy: RoutingStrategy | "pinned"): string {
  switch (strategy) {
    case "pinned":
      return "Pinned by operator";
    case "fastest":
      return "Lowest rolling latency";
    case "cheapest":
      return "Lowest cost (within 10% tie band broken by speed)";
    case "failover_chain":
      return "Failover chain primary";
  }
}

export function computeRoutePreview(input: RoutingInput): RoutePreviewResult {
  const strategy: RoutingStrategy | "pinned" = input.pinnedProvider
    ? "pinned"
    : input.policy.strategy;
  const candidates = selectCandidates(input);

  if (candidates.length === 0) {
    return {
      providerId: null,
      providerName: null,
      strategy,
      estimatedCostUsd: 0,
      expectedBootMs: 0,
      expectedTotalMs: 0,
      quickFallbackMs: null,
      candidates: [],
      reason: buildEmptyReason(input),
    };
  }

  const primary = candidates[0];
  const quickFallbackMs =
    !input.pinnedProvider && input.policy.strategy === "failover_chain"
      ? input.policy.quickFallbackMs
      : null;

  return {
    providerId: primary.providerId,
    providerName: primary.providerName,
    strategy,
    estimatedCostUsd: primary.estimatedCostUsd,
    expectedBootMs: primary.expectedBootMs,
    expectedTotalMs: primary.expectedTotalMs,
    quickFallbackMs,
    candidates,
    reason: buildSelectionReason(strategy),
  };
}
