import {
  SANDBOX_SIZES,
  type ProviderId,
  type ProviderKind,
  type ProviderSizeTable,
  type SandboxResources,
  type SandboxSize,
  type SizeTableEntry,
} from "../providers/adapter.js";
import { PROVIDER_CATALOG_BY_ID } from "../providers/catalog.js";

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
  sizeTable?: ProviderSizeTable;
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
  size?: SandboxSize;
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
  resources: SandboxResources;
}

export interface RoutePreviewResult {
  providerId: ProviderId | null;
  providerName: string | null;
  strategy: RoutingStrategy | "pinned";
  size?: SandboxSize;
  resources: SandboxResources | null;
  estimatedCostUsd: number;
  expectedBootMs: number;
  expectedTotalMs: number;
  quickFallbackMs: number | null;
  candidates: CandidateDecision[];
  reason: string;
}

export type ProviderSupportedSizes = {
  id: ProviderId;
  sizes: SandboxSize[];
};

export type SizeUnsupportedDetails = {
  size: SandboxSize;
  providers: ProviderSupportedSizes[];
};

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

/** Largest Sandbox Size website visitors can request on shared keys. */
export const SHARED_KEY_MAX_SIZE: SandboxSize = "large";

/** Whether a website request at this size may route only to the visitor's BYOK Providers. */
export function requiresByokOnWebsite(size?: SandboxSize): boolean {
  return (
    size !== undefined &&
    SANDBOX_SIZES.indexOf(size) > SANDBOX_SIZES.indexOf(SHARED_KEY_MAX_SIZE)
  );
}

/** Whether two requests ask for the same size; a missing size equals no size. */
export function sameSize(
  a?: SandboxSize | null,
  b?: SandboxSize | null,
): boolean {
  return (a ?? undefined) === (b ?? undefined);
}

export function toResources(
  entry: Pick<SizeTableEntry, "vcpu" | "memoryGb">,
): SandboxResources {
  return { vcpu: entry.vcpu, memoryGb: entry.memoryGb };
}

export function getSupportedSizes(table: ProviderSizeTable): SandboxSize[] {
  return SANDBOX_SIZES.filter((size) => Boolean(table.sizes[size]));
}

function providerSizeTable(
  provider: Pick<RoutingProviderSnapshot, "providerId" | "sizeTable">,
): ProviderSizeTable | undefined {
  return (
    provider.sizeTable ??
    PROVIDER_CATALOG_BY_ID.get(provider.providerId)?.sizeTable
  );
}

export function resolveProviderSizeEntry(
  provider: Pick<RoutingProviderSnapshot, "providerId" | "sizeTable">,
  size?: SandboxSize,
): SizeTableEntry | null {
  const table = providerSizeTable(provider);
  if (!table) {
    return null;
  }
  return size !== undefined ? (table.sizes[size] ?? null) : table.default;
}

export function isProviderSizeSupported(
  provider: Pick<RoutingProviderSnapshot, "providerId" | "sizeTable">,
  size?: SandboxSize,
): boolean {
  if (size === undefined) {
    return true;
  }
  return resolveProviderSizeEntry(provider, size) !== null;
}

export function buildSizeUnsupportedDetails(
  providers: RoutingProviderSnapshot[],
  size: SandboxSize,
  byokProviders?: ProviderId[],
): SizeUnsupportedDetails {
  const byokSet = new Set<ProviderId>(byokProviders ?? []);
  const configured = providers.filter((provider) =>
    isProviderConfigured(provider, byokSet),
  );
  return {
    size,
    providers: configured.map((provider) => {
      const table = providerSizeTable(provider);
      return {
        id: provider.providerId,
        sizes: table ? getSupportedSizes(table) : [],
      };
    }),
  };
}

export interface SizeUnsupportedCheck {
  /** Providers the request may route to. */
  pool: RoutingProviderSnapshot[];
  size?: SandboxSize;
  byokProviders?: ProviderId[];
  /** The pinned Provider, or every lane of a Race. */
  pinned?: ProviderId | readonly ProviderId[] | null;
  budgetExhaustedForReal?: boolean;
  /** Providers listed in the details; defaults to `pool`. */
  detailsPool?: RoutingProviderSnapshot[];
}

export interface SizeUnsupported {
  message: string;
  details: SizeUnsupportedDetails;
}

/**
 * Finds why a sized request can't be served: a pinned Provider or Race lane
 * without an entry for the size, or no configured Provider in the pool with
 * one. Returns null when the size isn't the problem. Callers wrap the result
 * in their own `size_unsupported` error.
 */
export function findSizeUnsupported(
  check: SizeUnsupportedCheck,
): SizeUnsupported | null {
  const { pool, size } = check;
  if (size === undefined) {
    return null;
  }
  const byokSet = new Set<ProviderId>(check.byokProviders ?? []);
  const withDetails = (message: string): SizeUnsupported => ({
    message,
    details: buildSizeUnsupportedDetails(
      check.detailsPool ?? pool,
      size,
      check.byokProviders,
    ),
  });

  const pinnedIds =
    typeof check.pinned === "string" ? [check.pinned] : (check.pinned ?? []);
  const subject =
    typeof check.pinned === "string" ? "Pinned provider" : "Provider";
  for (const providerId of pinnedIds) {
    const target = pool.find((provider) => provider.providerId === providerId);
    if (
      target &&
      isProviderConfigured(target, byokSet) &&
      !isProviderSizeSupported(target, size)
    ) {
      return withDetails(
        `${subject} "${target.name}" does not support size "${size}"`,
      );
    }
  }

  const budgetExhaustedForReal = Boolean(check.budgetExhaustedForReal);
  const usable = pool.filter(
    (provider) =>
      isProviderConfigured(provider, byokSet) &&
      isProviderBudgetAllowed(provider, byokSet, budgetExhaustedForReal),
  );
  if (
    usable.length > 0 &&
    !usable.some((provider) => isProviderSizeSupported(provider, size))
  ) {
    return withDetails(`No configured providers support size "${size}"`);
  }
  return null;
}

function toCandidateDecision(
  provider: RoutingProviderSnapshot,
  expectedSeconds: number,
  size?: SandboxSize,
): CandidateDecision {
  const entry = resolveProviderSizeEntry(provider, size);
  const hourlyUsd =
    size !== undefined && entry ? entry.hourlyUsd : provider.hourlyUsd;
  const resources: SandboxResources = entry
    ? toResources(entry)
    : { vcpu: 1, memoryGb: 1 };
  return {
    providerId: provider.providerId,
    providerName: provider.name,
    estimatedCostUsd: estimateCostForSeconds(hourlyUsd, expectedSeconds),
    expectedBootMs: provider.medianBootMs,
    expectedTotalMs: provider.medianBootMs + provider.medianExecMs,
    resources,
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
      !isProviderBudgetAllowed(pinned, byokSet, budgetExhaustedForReal) ||
      !isProviderSizeSupported(pinned, input.size)
    ) {
      return [];
    }
    return [toCandidateDecision(pinned, expectedSeconds, input.size)];
  }

  const eligibleProviders = input.providers.filter(
    (provider) =>
      isProviderConfigured(provider, byokSet) &&
      isProviderBudgetAllowed(provider, byokSet, budgetExhaustedForReal) &&
      isProviderSizeSupported(provider, input.size) &&
      !isProviderInCooldown(provider),
  );

  if (eligibleProviders.length === 0) {
    return [];
  }

  const candidates = eligibleProviders.map((provider) =>
    toCandidateDecision(provider, expectedSeconds, input.size),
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
    if (input.size && !isProviderSizeSupported(pinned, input.size)) {
      return `Pinned provider "${pinned.name}" does not support size "${input.size}"`;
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

  const sizeMatched = input.size
    ? budgetAllowed.filter((provider) =>
        isProviderSizeSupported(provider, input.size),
      )
    : budgetAllowed;
  if (input.size && sizeMatched.length === 0) {
    return `No configured providers support size "${input.size}"`;
  }

  const active = sizeMatched.filter(
    (provider) => !isProviderInCooldown(provider),
  );
  if (active.length === 0) {
    return input.size
      ? `All configured providers supporting size "${input.size}" are currently in cooldown`
      : "All configured providers are currently in cooldown";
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
  const sizeField = input.size ? { size: input.size } : {};

  if (candidates.length === 0) {
    return {
      providerId: null,
      providerName: null,
      strategy,
      ...sizeField,
      resources: null,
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
    ...sizeField,
    resources: primary.resources,
    estimatedCostUsd: primary.estimatedCostUsd,
    expectedBootMs: primary.expectedBootMs,
    expectedTotalMs: primary.expectedTotalMs,
    quickFallbackMs,
    candidates,
    reason: buildSelectionReason(strategy),
  };
}
