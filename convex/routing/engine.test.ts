import { describe, expect, it } from "vitest";
import {
  DEFAULT_QUICK_FALLBACK_MS,
  DEFAULT_ROUTING_CHAIN,
  PRICE_TIE_RATIO,
  computeRoutePreview,
  estimateCostForSeconds,
  selectCandidates,
  type RoutingPolicyConfig,
  type RoutingProviderSnapshot,
} from "./engine";

function makeProvider(
  overrides: Partial<RoutingProviderSnapshot> & {
    providerId: RoutingProviderSnapshot["providerId"];
  },
): RoutingProviderSnapshot {
  const defaults: Record<
    RoutingProviderSnapshot["providerId"],
    RoutingProviderSnapshot
  > = {
    daytona: {
      providerId: "daytona",
      name: "Daytona",
      kind: "real",
      status: "healthy",
      hourlyUsd: 0.0666,
      medianBootMs: 900,
      medianExecMs: 350,
      inCooldown: false,
      cooldownUntil: null,
    },
    blaxel: {
      providerId: "blaxel",
      name: "Blaxel",
      kind: "real",
      status: "healthy",
      hourlyUsd: 0.083,
      medianBootMs: 650,
      medianExecMs: 300,
      inCooldown: false,
      cooldownUntil: null,
    },
    instabox: {
      providerId: "instabox",
      name: "InstaBox",
      kind: "real",
      status: "healthy",
      hourlyUsd: 0.034,
      medianBootMs: 920,
      medianExecMs: 210,
      inCooldown: false,
      cooldownUntil: null,
    },
    boxd: {
      providerId: "boxd",
      name: "Boxd",
      kind: "real",
      status: "healthy",
      hourlyUsd: 0.206,
      medianBootMs: 880,
      medianExecMs: 200,
      inCooldown: false,
      cooldownUntil: null,
    },
    luxor: {
      providerId: "luxor",
      name: "Luxor",
      kind: "real",
      status: "healthy",
      hourlyUsd: 0.0666,
      medianBootMs: 3500,
      medianExecMs: 230,
      inCooldown: false,
      cooldownUntil: null,
    },
  };

  return {
    ...defaults[overrides.providerId],
    ...overrides,
  };
}

function makePolicy(
  overrides: Partial<RoutingPolicyConfig> = {},
): RoutingPolicyConfig {
  return {
    strategy: "fastest",
    chain: [...DEFAULT_ROUTING_CHAIN],
    quickFallbackMs: DEFAULT_QUICK_FALLBACK_MS,
    ...overrides,
  };
}

describe("estimateCostForSeconds", () => {
  it("computes 6-decimal USD cost and clamps duration to at least 1 second", () => {
    expect(estimateCostForSeconds(0.072, 10)).toBe(0.0002);
    expect(estimateCostForSeconds(0.072, 0)).toBe(0.00002);
    expect(estimateCostForSeconds(0.072, -5)).toBe(0.00002);
  });
});

describe("selectCandidates - fastest strategy", () => {
  it("ranks eligible providers by expected total latency, breaking ties by cost then providerId", () => {
    const providers = [
      makeProvider({
        providerId: "daytona",
        hourlyUsd: 0.072,
        medianBootMs: 500,
        medianExecMs: 300, // total 800ms
      }),
      makeProvider({
        providerId: "blaxel",
        hourlyUsd: 0.036,
        medianBootMs: 400,
        medianExecMs: 400, // total 800ms, cheaper than daytona
      }),
      makeProvider({
        providerId: "instabox",
        hourlyUsd: 0.036,
        medianBootMs: 400,
        medianExecMs: 400, // total 800ms, same cost as blaxel -> "blaxel" < "instabox"
      }),
      makeProvider({
        providerId: "boxd",
        hourlyUsd: 0.108,
        medianBootMs: 200,
        medianExecMs: 100, // total 300ms -> fastest overall
      }),
    ];

    const candidates = selectCandidates({
      providers,
      policy: makePolicy({ strategy: "fastest" }),
      expectedSeconds: 10,
    });

    expect(candidates.map((c) => c.providerId)).toEqual([
      "boxd",
      "blaxel",
      "instabox",
      "daytona",
    ]);
    expect(candidates[0]).toEqual({
      providerId: "boxd",
      providerName: "Boxd",
      estimatedCostUsd: 0.0003,
      expectedBootMs: 200,
      expectedTotalMs: 300,
    });
  });
});

describe("selectCandidates - cheapest strategy", () => {
  it("breaks ties within the exact 10% PRICE_TIE_RATIO band by fastest rolling median latency", () => {
    expect(PRICE_TIE_RATIO).toBe(0.1);

    // At 3600s, hourlyUsd === estimatedCostUsd directly for clean exact ratios.
    const providers = [
      makeProvider({
        providerId: "instabox",
        hourlyUsd: 1.0, // minCost = 1.00
        medianBootMs: 1200,
        medianExecMs: 400, // 1600ms (slowest)
      }),
      makeProvider({
        providerId: "blaxel",
        hourlyUsd: 1.1, // exactly +10% -> inside tie band
        medianBootMs: 250,
        medianExecMs: 150, // 400ms (fastest inside tie band -> should win)
      }),
      makeProvider({
        providerId: "daytona",
        hourlyUsd: 1.05, // +5% -> inside tie band
        medianBootMs: 500,
        medianExecMs: 300, // 800ms (second inside tie band)
      }),
      makeProvider({
        providerId: "boxd",
        hourlyUsd: 1.2, // +20% -> outside tie band despite being very fast
        medianBootMs: 50,
        medianExecMs: 50, // 100ms
      }),
    ];

    const candidates = selectCandidates({
      providers,
      policy: makePolicy({ strategy: "cheapest" }),
      expectedSeconds: 3600,
    });

    expect(candidates.map((c) => c.providerId)).toEqual([
      "blaxel",
      "daytona",
      "instabox",
      "boxd",
    ]);
  });

  it("picks the cheaper provider when the faster provider exceeds the 10% price gap", () => {
    const providers = [
      makeProvider({
        providerId: "instabox",
        hourlyUsd: 1.0,
        medianBootMs: 1500,
        medianExecMs: 500, // 2000ms
      }),
      makeProvider({
        providerId: "boxd",
        hourlyUsd: 1.11, // +11% -> outside 10% tie band
        medianBootMs: 100,
        medianExecMs: 50, // 150ms
      }),
      makeProvider({
        providerId: "blaxel",
        hourlyUsd: 1.5, // +50% -> outside tie band, sorted by cost asc
        medianBootMs: 50,
        medianExecMs: 50, // 100ms
      }),
    ];

    const candidates = selectCandidates({
      providers,
      policy: makePolicy({ strategy: "cheapest" }),
      expectedSeconds: 3600,
    });

    expect(candidates.map((c) => c.providerId)).toEqual([
      "instabox",
      "boxd",
      "blaxel",
    ]);
  });
});

describe("selectCandidates - failover_chain strategy", () => {
  it("preserves configured order (deduplicated) while skipping unconfigured and cooled-down providers", () => {
    const providers = [
      makeProvider({
        providerId: "daytona",
        status: "unconfigured",
      }),
      makeProvider({
        providerId: "blaxel",
        status: "cooldown",
        inCooldown: true,
        cooldownUntil: 1_700_000_060_000,
      }),
      makeProvider({
        providerId: "instabox",
        status: "degraded",
      }),
      makeProvider({
        providerId: "boxd",
        status: "healthy",
      }),
    ];

    const candidates = selectCandidates({
      providers,
      policy: makePolicy({
        strategy: "failover_chain",
        chain: ["daytona", "boxd", "blaxel", "instabox", "boxd"],
      }),
    });

    expect(candidates.map((c) => c.providerId)).toEqual(["boxd", "instabox"]);
  });

  it("falls through the default chain to luxor after boxd when earlier Providers are unavailable", () => {
    const providers = [
      makeProvider({ providerId: "daytona", status: "unconfigured" }),
      makeProvider({ providerId: "luxor" }),
      makeProvider({
        providerId: "blaxel",
        status: "cooldown",
        inCooldown: true,
        cooldownUntil: 1_700_000_060_000,
      }),
      makeProvider({ providerId: "instabox", status: "unconfigured" }),
      makeProvider({ providerId: "boxd" }),
    ];

    const candidates = selectCandidates({
      providers,
      policy: makePolicy({ strategy: "failover_chain" }),
    });

    expect(candidates.map((c) => c.providerId)).toEqual(["boxd", "luxor"]);
  });
});

describe("selectCandidates - luxor in cost and latency strategies", () => {
  it("routes cheapest to luxor when it undercuts the other configured Providers", () => {
    const providers = [
      makeProvider({ providerId: "boxd" }),
      makeProvider({ providerId: "blaxel" }),
      makeProvider({ providerId: "luxor", hourlyUsd: 0.02 }),
    ];

    const candidates = selectCandidates({
      providers,
      policy: makePolicy({ strategy: "cheapest" }),
      expectedSeconds: 3600,
    });

    expect(candidates[0].providerId).toBe("luxor");
  });

  it("routes fastest to luxor only when its expected latency wins", () => {
    const providers = [
      makeProvider({ providerId: "daytona" }),
      makeProvider({
        providerId: "luxor",
        medianBootMs: 200,
        medianExecMs: 100,
      }),
    ];

    expect(
      selectCandidates({ providers, policy: makePolicy() })[0].providerId,
    ).toBe("luxor");
    expect(
      selectCandidates({
        providers: [
          makeProvider({ providerId: "daytona" }),
          makeProvider({ providerId: "luxor" }),
        ],
        policy: makePolicy(),
      })[0].providerId,
    ).toBe("daytona");
  });
});

describe("selectCandidates - cooldown vs pinned override", () => {
  it("excludes cooled-down providers during automatic routing but allows explicit pinnedProvider probes", () => {
    const providers = [
      makeProvider({
        providerId: "daytona",
        status: "cooldown",
        inCooldown: true,
        cooldownUntil: 1_700_000_060_000,
        medianBootMs: 100,
        medianExecMs: 100,
      }),
      makeProvider({
        providerId: "instabox",
        status: "healthy",
        medianBootMs: 300,
        medianExecMs: 200,
      }),
    ];

    const autoCandidates = selectCandidates({
      providers,
      policy: makePolicy({ strategy: "fastest" }),
    });
    expect(autoCandidates.map((c) => c.providerId)).toEqual(["instabox"]);

    const pinnedCandidates = selectCandidates({
      providers,
      policy: makePolicy({ strategy: "fastest" }),
      pinnedProvider: "daytona",
    });
    expect(pinnedCandidates.map((c) => c.providerId)).toEqual(["daytona"]);
  });

  it("also excludes providers flagged with inCooldown=true even if status is degraded", () => {
    const providers = [
      makeProvider({
        providerId: "blaxel",
        status: "degraded",
        inCooldown: true,
        cooldownUntil: 1_700_000_060_000,
        medianBootMs: 100,
        medianExecMs: 100,
      }),
      makeProvider({
        providerId: "instabox",
        status: "healthy",
      }),
    ];

    const candidates = selectCandidates({
      providers,
      policy: makePolicy({ strategy: "fastest" }),
    });
    expect(candidates.map((c) => c.providerId)).toEqual(["instabox"]);
  });
});

describe("selectCandidates - BYOK and budget cap", () => {
  it("unlocks unconfigured real providers via byokProviders and bypasses budgetExhaustedForReal", () => {
    const providers = [
      makeProvider({
        providerId: "daytona",
        kind: "real",
        status: "unconfigured",
        medianBootMs: 200,
        medianExecMs: 100,
      }),
      makeProvider({
        providerId: "blaxel",
        kind: "real",
        status: "healthy",
        medianBootMs: 150,
        medianExecMs: 100,
      }),
      makeProvider({
        providerId: "instabox",
        kind: "real",
        status: "healthy",
        medianBootMs: 400,
        medianExecMs: 100,
      }),
    ];

    // Without BYOK and with budget exhausted: shared real providers are filtered out cleanly.
    const budgetCapped = selectCandidates({
      providers,
      policy: makePolicy({ strategy: "fastest" }),
      budgetExhaustedForReal: true,
    });
    expect(budgetCapped).toEqual([]);

    // With BYOK for daytona: daytona is unlocked despite unconfigured + budgetExhaustedForReal,
    // while shared-credential providers remain blocked by the budget cap.
    const withByok = selectCandidates({
      providers,
      policy: makePolicy({ strategy: "fastest" }),
      byokProviders: ["daytona"],
      budgetExhaustedForReal: true,
    });
    expect(withByok.map((c) => c.providerId)).toEqual(["daytona"]);

    // Pinned real provider without BYOK is blocked when budget is exhausted, but allowed with BYOK.
    expect(
      selectCandidates({
        providers,
        policy: makePolicy(),
        pinnedProvider: "blaxel",
        budgetExhaustedForReal: true,
      }),
    ).toEqual([]);

    expect(
      selectCandidates({
        providers,
        policy: makePolicy(),
        pinnedProvider: "daytona",
        byokProviders: ["daytona"],
        budgetExhaustedForReal: true,
      }).map((c) => c.providerId),
    ).toEqual(["daytona"]);
  });
});

describe("computeRoutePreview", () => {
  it("returns primary candidate details and quickFallbackMs only for unpinned failover_chain", () => {
    const providers = [
      makeProvider({ providerId: "daytona" }),
      makeProvider({ providerId: "blaxel" }),
      makeProvider({ providerId: "instabox" }),
    ];

    const failoverPreview = computeRoutePreview({
      providers,
      policy: makePolicy({
        strategy: "failover_chain",
        chain: ["blaxel", "daytona", "instabox"],
        quickFallbackMs: 1800,
      }),
      expectedSeconds: 10,
    });

    expect(failoverPreview.providerId).toBe("blaxel");
    expect(failoverPreview.providerName).toBe("Blaxel");
    expect(failoverPreview.strategy).toBe("failover_chain");
    expect(failoverPreview.quickFallbackMs).toBe(1800);
    expect(failoverPreview.expectedBootMs).toBe(650);
    expect(failoverPreview.expectedTotalMs).toBe(950);
    expect(failoverPreview.estimatedCostUsd).toBe(
      estimateCostForSeconds(0.083, 10),
    );
    expect(failoverPreview.candidates.map((c) => c.providerId)).toEqual([
      "blaxel",
      "daytona",
      "instabox",
    ]);
    expect(failoverPreview.reason.length).toBeGreaterThan(0);

    const fastestPreview = computeRoutePreview({
      providers,
      policy: makePolicy({ strategy: "fastest", quickFallbackMs: 1800 }),
    });
    expect(fastestPreview.providerId).toBe("blaxel");
    expect(fastestPreview.strategy).toBe("fastest");
    expect(fastestPreview.quickFallbackMs).toBeNull();

    const pinnedPreview = computeRoutePreview({
      providers,
      policy: makePolicy({ strategy: "failover_chain", quickFallbackMs: 1800 }),
      pinnedProvider: "daytona",
    });
    expect(pinnedPreview.providerId).toBe("daytona");
    expect(pinnedPreview.strategy).toBe("pinned");
    expect(pinnedPreview.quickFallbackMs).toBeNull();
    expect(pinnedPreview.candidates).toHaveLength(1);
    expect(pinnedPreview.reason).toContain("Pinned");
  });

  it("returns empty-candidate preview with clear diagnostic reasons", () => {
    const unconfiguredPinned = computeRoutePreview({
      providers: [
        makeProvider({ providerId: "daytona", status: "unconfigured" }),
      ],
      policy: makePolicy(),
      pinnedProvider: "daytona",
    });
    expect(unconfiguredPinned).toMatchObject({
      providerId: null,
      providerName: null,
      strategy: "pinned",
      estimatedCostUsd: 0,
      expectedBootMs: 0,
      expectedTotalMs: 0,
      quickFallbackMs: null,
      candidates: [],
    });
    expect(unconfiguredPinned.reason.toLowerCase()).toContain("unconfigured");

    const budgetBlocked = computeRoutePreview({
      providers: [makeProvider({ providerId: "daytona", kind: "real" })],
      policy: makePolicy({ strategy: "cheapest" }),
      budgetExhaustedForReal: true,
    });
    expect(budgetBlocked.providerId).toBeNull();
    expect(budgetBlocked.strategy).toBe("cheapest");
    expect(budgetBlocked.reason.toLowerCase()).toContain("budget");

    const allCooldown = computeRoutePreview({
      providers: [
        makeProvider({
          providerId: "instabox",
          status: "cooldown",
          inCooldown: true,
        }),
      ],
      policy: makePolicy({ strategy: "fastest" }),
    });
    expect(allCooldown.providerId).toBeNull();
    expect(allCooldown.reason.toLowerCase()).toContain("cooldown");
  });

  it("ranks instabox cheapest among real providers ($0.034/hr) and unlocks instabox/boxd via BYOK", () => {
    const providers = [
      makeProvider({ providerId: "daytona", status: "healthy" }),
      makeProvider({ providerId: "blaxel", status: "healthy" }),
      makeProvider({ providerId: "instabox", status: "healthy" }),
      makeProvider({ providerId: "boxd", status: "unconfigured" }),
    ];

    const cheapestReal = computeRoutePreview({
      providers,
      policy: makePolicy({ strategy: "cheapest" }),
      expectedSeconds: 3600,
    });
    expect(cheapestReal.providerId).toBe("instabox");

    const boxdByok = computeRoutePreview({
      providers,
      policy: makePolicy(),
      pinnedProvider: "boxd",
      byokProviders: ["boxd"],
      budgetExhaustedForReal: true,
    });
    expect(boxdByok.providerId).toBe("boxd");
  });
});
