import { describe, expect, it } from "vitest";
import {
  DEFAULT_QUICK_FALLBACK_MS,
  DEFAULT_ROUTING_CHAIN,
  PRICE_TIE_RATIO,
  VALID_CAPABILITIES,
  buildSizeUnsupportedDetails,
  computePlan,
  computeRoutePreview,
  estimateCostForSeconds,
  findCapabilitiesUnsupported,
  findImageUnsupported,
  findSizeUnsupported,
  isProviderImageSupported,
  isValidCustomImageRef,
  parseCustomImageRef,
  parseRequiredCapabilities,
  providerMissingCapabilities,
  isProviderCapabilitiesSupported,
  REQUIRED_SESSION_TOOLS,
  IMAGE_SESSION_CREATE_DEADLINE_MS,
  requiresByokOnWebsite,
  sameImage,
  sameRequire,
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
    docker: {
      providerId: "docker",
      name: "Docker",
      kind: "local",
      status: "healthy",
      hourlyUsd: 0,
      medianBootMs: 350,
      medianExecMs: 120,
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
    modal: {
      providerId: "modal",
      name: "Modal",
      kind: "real",
      status: "healthy",
      hourlyUsd: 0.1659,
      medianBootMs: 2315,
      medianExecMs: 2301,
      inCooldown: false,
      cooldownUntil: null,
    },
    vercel: {
      providerId: "vercel",
      name: "Vercel Sandbox",
      kind: "real",
      status: "healthy",
      hourlyUsd: 0.1704,
      medianBootMs: 480,
      medianExecMs: 340,
      inCooldown: false,
      cooldownUntil: null,
    },
    sprites: {
      providerId: "sprites",
      name: "Fly.io Sprites",
      kind: "real",
      status: "healthy",
      hourlyUsd: 0.08225,
      medianBootMs: 3300,
      medianExecMs: 500,
      inCooldown: false,
      cooldownUntil: null,
    },
    archil: {
      providerId: "archil",
      name: "Archil",
      kind: "real",
      status: "healthy",
      hourlyUsd: 0.095,
      medianBootMs: 1063,
      medianExecMs: 235,
      inCooldown: false,
      cooldownUntil: null,
    },
    smolmachines: {
      providerId: "smolmachines",
      name: "Smol Machines",
      kind: "real",
      status: "unconfigured",
      hourlyUsd: 0.07,
      medianBootMs: 1596,
      medianExecMs: 325,
      inCooldown: false,
      cooldownUntil: null,
    },
    boat: {
      providerId: "boat",
      name: "boat.dev",
      kind: "real",
      status: "unconfigured",
      hourlyUsd: 0.036,
      medianBootMs: 2765,
      medianExecMs: 1337,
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
      resources: { vcpu: 2, memoryGb: 8 },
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

  it("keeps Boxd, Luxor and Modal in default chain order when earlier Providers are unavailable", () => {
    const providers = [
      makeProvider({ providerId: "daytona", status: "unconfigured" }),
      makeProvider({ providerId: "modal" }),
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

    expect(candidates.map((c) => c.providerId)).toEqual([
      "boxd",
      "luxor",
      "modal",
    ]);
  });
});

describe("local container routing", () => {
  const providers = [
    makeProvider({ providerId: "daytona" }),
    makeProvider({ providerId: "docker" }),
  ];
  const policy = makePolicy({ strategy: "cheapest" });
  it("keeps cloud fallbacks unless the budget is exhausted and skips Docker for ports", () => {
    expect(
      selectCandidates({ providers, policy }).map((c) => c.providerId),
    ).toEqual(["docker", "daytona"]);
    expect(
      selectCandidates({ providers, policy, budgetExhaustedForReal: true }).map(
        (c) => c.providerId,
      ),
    ).toEqual(["docker"]);
    expect(
      selectCandidates({ providers, policy, require: ["ports"] }).map(
        (c) => c.providerId,
      ),
    ).toEqual(["daytona"]);
  });
  it("never places a BYOK-only Session on a local container", () => {
    const plan = computePlan({
      kind: "session",
      providers,
      policy,
      byokOnly: true,
      byokProviders: ["daytona"],
    });
    expect(plan.placement?.providerId).toBe("daytona");
    expect(plan.fallbacks).toEqual([]);
    expect(plan.walk).toContainEqual(
      expect.objectContaining({
        providerId: "docker",
        reason: "byok_required",
      }),
    );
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

describe("Sandbox Size filtering, pricing, resources, and empty reasons", () => {
  it("filters out providers without an entry for the requested size across every policy and for pins", () => {
    const providers = [
      makeProvider({
        providerId: "blaxel",
        medianBootMs: 100,
        medianExecMs: 50, // fastest overall, but does not support large or xlarge
      }),
      makeProvider({
        providerId: "daytona",
        medianBootMs: 400,
        medianExecMs: 100, // supports up to large (4/8)
      }),
      makeProvider({
        providerId: "instabox",
        medianBootMs: 500,
        medianExecMs: 100, // supports up to large (4/8)
      }),
      makeProvider({
        providerId: "boxd",
        medianBootMs: 300,
        medianExecMs: 100, // supports up to xlarge (8/32)
      }),
      makeProvider({
        providerId: "luxor",
        medianBootMs: 900,
        medianExecMs: 100, // supports up to xlarge (8/16)
      }),
    ];

    // fastest: blaxel dropped for large; boxd wins (400ms total)
    const fastestLarge = selectCandidates({
      providers,
      policy: makePolicy({ strategy: "fastest" }),
      size: "large",
      expectedSeconds: 3600,
    });
    expect(fastestLarge.map((c) => c.providerId)).toEqual([
      "boxd",
      "daytona",
      "instabox",
      "luxor",
    ]);
    expect(fastestLarge[0].resources).toEqual({ vcpu: 4, memoryGb: 16 });
    expect(fastestLarge[0].estimatedCostUsd).toBe(0.412);

    // cheapest: at xlarge, only boxd ($0.824) and luxor ($0.6624) fit -> luxor wins
    const cheapestXlarge = selectCandidates({
      providers,
      policy: makePolicy({ strategy: "cheapest" }),
      size: "xlarge",
      expectedSeconds: 3600,
    });
    expect(cheapestXlarge.map((c) => c.providerId)).toEqual(["luxor", "boxd"]);
    expect(cheapestXlarge[0].estimatedCostUsd).toBe(0.6624);
    expect(cheapestXlarge[0].resources).toEqual({ vcpu: 8, memoryGb: 16 });
    expect(cheapestXlarge[1].estimatedCostUsd).toBe(0.824);
    expect(cheapestXlarge[1].resources).toEqual({ vcpu: 8, memoryGb: 32 });

    // failover_chain: skips blaxel (unsupported for large) while preserving chain order
    const chainLarge = selectCandidates({
      providers,
      policy: makePolicy({
        strategy: "failover_chain",
        chain: ["blaxel", "daytona", "boxd", "instabox", "luxor"],
      }),
      size: "large",
    });
    expect(chainLarge.map((c) => c.providerId)).toEqual([
      "daytona",
      "boxd",
      "instabox",
      "luxor",
    ]);

    // pinned provider without entry is filtered out
    expect(
      selectCandidates({
        providers,
        policy: makePolicy(),
        pinnedProvider: "blaxel",
        size: "large",
      }),
    ).toEqual([]);
    expect(
      selectCandidates({
        providers,
        policy: makePolicy(),
        pinnedProvider: "daytona",
        size: "xlarge",
      }),
    ).toEqual([]);

    // pinned provider with entry returns its sized cost and resources
    const pinnedSmall = selectCandidates({
      providers,
      policy: makePolicy(),
      pinnedProvider: "daytona",
      size: "small",
      expectedSeconds: 3600,
    });
    expect(pinnedSmall).toEqual([
      {
        providerId: "daytona",
        providerName: "Daytona",
        estimatedCostUsd: 0.1656,
        expectedBootMs: 400,
        expectedTotalMs: 500,
        resources: { vcpu: 2, memoryGb: 4 },
      },
    ]);
  });

  it("prices cheapest at the requested size entry rather than the default entry", () => {
    const providers = [
      makeProvider({
        providerId: "daytona",
        medianBootMs: 300,
        medianExecMs: 100, // default $0.0666, small $0.1656 (2/4)
      }),
      makeProvider({
        providerId: "blaxel",
        medianBootMs: 500,
        medianExecMs: 100, // default $0.083, small $0.0828 (1/2)
      }),
    ];

    // Without size: daytona ($0.0666) is cheaper than blaxel ($0.083)
    const defaultPreview = computeRoutePreview({
      providers,
      policy: makePolicy({ strategy: "cheapest" }),
      expectedSeconds: 3600,
    });
    expect(defaultPreview.providerId).toBe("daytona");
    expect(defaultPreview.size).toBeUndefined();
    expect(defaultPreview.resources).toEqual({ vcpu: 1, memoryGb: 1 });
    expect(defaultPreview.estimatedCostUsd).toBe(0.0666);

    // At small: blaxel ($0.0828) is cheaper than daytona ($0.1656)
    const smallPreview = computeRoutePreview({
      providers,
      policy: makePolicy({ strategy: "cheapest" }),
      size: "small",
      expectedSeconds: 3600,
    });
    expect(smallPreview.providerId).toBe("blaxel");
    expect(smallPreview.size).toBe("small");
    expect(smallPreview.resources).toEqual({ vcpu: 1, memoryGb: 2 });
    expect(smallPreview.estimatedCostUsd).toBe(0.0828);
  });

  it("produces clear empty reasons for unsupported sizes and builds configured-provider details", () => {
    const providers = [
      makeProvider({ providerId: "blaxel", status: "healthy" }),
      makeProvider({ providerId: "instabox", status: "healthy" }),
      makeProvider({ providerId: "boxd", status: "unconfigured" }),
    ];

    const unpinnedXlarge = computeRoutePreview({
      providers,
      policy: makePolicy({ strategy: "fastest" }),
      size: "xlarge",
    });
    expect(unpinnedXlarge.providerId).toBeNull();
    expect(unpinnedXlarge.size).toBe("xlarge");
    expect(unpinnedXlarge.resources).toBeNull();
    expect(unpinnedXlarge.reason).toContain('size "xlarge"');

    const pinnedBlaxelLarge = computeRoutePreview({
      providers,
      policy: makePolicy({ strategy: "fastest" }),
      pinnedProvider: "blaxel",
      size: "large",
    });
    expect(pinnedBlaxelLarge.providerId).toBeNull();
    expect(pinnedBlaxelLarge.size).toBe("large");
    expect(pinnedBlaxelLarge.resources).toBeNull();
    expect(pinnedBlaxelLarge.reason).toContain("Blaxel");
    expect(pinnedBlaxelLarge.reason).toContain('size "large"');

    // When a size-supporting provider is configured but in cooldown, report cooldown
    const cooldownXlarge = computeRoutePreview({
      providers: [
        makeProvider({ providerId: "blaxel", status: "healthy" }),
        makeProvider({
          providerId: "boxd",
          status: "cooldown",
          inCooldown: true,
        }),
      ],
      policy: makePolicy({ strategy: "fastest" }),
      size: "xlarge",
    });
    expect(cooldownXlarge.providerId).toBeNull();
    expect(cooldownXlarge.reason.toLowerCase()).toContain("cooldown");
    expect(cooldownXlarge.reason).toContain('size "xlarge"');

    // buildSizeUnsupportedDetails lists every configured provider and excludes unconfigured
    expect(buildSizeUnsupportedDetails(providers, "xlarge")).toEqual({
      size: "xlarge",
      providers: [
        { id: "blaxel", sizes: ["small", "medium"] },
        { id: "instabox", sizes: ["small", "medium", "large"] },
      ],
    });
    expect(buildSizeUnsupportedDetails(providers, "xlarge", ["boxd"])).toEqual({
      size: "xlarge",
      providers: [
        { id: "blaxel", sizes: ["small", "medium"] },
        { id: "instabox", sizes: ["small", "medium", "large"] },
        { id: "boxd", sizes: ["small", "medium", "large", "xlarge"] },
      ],
    });

    // findSizeUnsupported: pinned Provider, Race lanes, then the whole pool
    expect(findSizeUnsupported({ pool: providers })).toBeNull();
    expect(findSizeUnsupported({ pool: providers, size: "large" })).toBeNull();
    const pinned = findSizeUnsupported({
      pool: providers,
      size: "large",
      pinned: "blaxel",
    });
    expect(pinned?.message).toMatch(
      /^Pinned provider ".+" does not support size "large"$/,
    );
    expect(pinned?.details).toEqual(
      buildSizeUnsupportedDetails(providers, "large"),
    );
    expect(
      findSizeUnsupported({
        pool: providers,
        size: "large",
        pinned: ["instabox", "blaxel"],
      })?.message,
    ).toMatch(/^Provider ".+" does not support size "large"$/);
    expect(findSizeUnsupported({ pool: providers, size: "xlarge" })).toEqual({
      message: 'No configured providers support size "xlarge"',
      details: buildSizeUnsupportedDetails(providers, "xlarge"),
    });
    expect(
      findSizeUnsupported({
        pool: providers,
        size: "xlarge",
        byokProviders: ["boxd"],
      }),
    ).toBeNull();

    expect(requiresByokOnWebsite(undefined)).toBe(false);
    expect(requiresByokOnWebsite("large")).toBe(false);
    expect(requiresByokOnWebsite("xlarge")).toBe(true);
  });
});

describe("Custom Image references", () => {
  const digest = `@sha256:${"a".repeat(64)}`;

  it.each([
    "oven/bun:1.2.21-debian",
    "ghcr.io/org/app:v1.2.3",
    "registry.example.com:5000/repo:1.0",
    `ubuntu@sha256:${"0123456789abcdef".repeat(4)}`,
    `oven/bun:1.2.21${digest}`,
    `registry.example.com:5000/repo${digest}`,
    `oven/bun:latest${digest}`,
    `ubuntu:LATEST${digest}`,
  ])("accepts %s", (ref) => {
    expect(parseCustomImageRef(ref)).toEqual({ ok: true, image: ref });
    expect(isValidCustomImageRef(ref)).toBe(true);
  });

  it.each([
    "",
    "ubuntu",
    "oven/bun",
    "ghcr.io/org/app",
    "registry.example.com:5000/repo",
    "oven/bun:latest",
    "ubuntu:latest",
    "ubuntu:LATEST",
    "ubuntu:",
    "ubuntu :22.04",
    "ubuntu:22.04\n",
    "https://docker.io/library/ubuntu:22.04",
    "user:pass@docker.io/library/ubuntu:22.04",
    "ubuntu@sha256:abc",
    `ubuntu@sha512:${"a".repeat(64)}`,
    `${"a".repeat(513)}:1.0`,
  ])("rejects %j", (ref) => {
    expect(parseCustomImageRef(ref).ok).toBe(false);
    expect(isValidCustomImageRef(ref)).toBe(false);
  });

  it("rejects non-string values", () => {
    expect(parseCustomImageRef(undefined).ok).toBe(false);
    expect(parseCustomImageRef(42).ok).toBe(false);
  });

  it("treats a missing image as equal to no image", () => {
    expect(sameImage(undefined, null)).toBe(true);
    expect(sameImage("a:1", "a:1")).toBe(true);
    expect(sameImage("a:1", "a:2")).toBe(false);
    expect(sameImage("a:1", undefined)).toBe(false);
  });

  it("exports the required tools and create deadline", () => {
    expect(REQUIRED_SESSION_TOOLS).toEqual([
      "bash",
      "setsid",
      "tar",
      "base64",
      "stat",
      "dd",
    ]);
    expect(IMAGE_SESSION_CREATE_DEADLINE_MS).toBe(300_000);
  });
});

describe("image filtering and empty reasons", () => {
  const image = "oven/bun:1.2.21-debian";

  it("keeps only oci Providers for an image request", () => {
    const providers = [
      makeProvider({ providerId: "daytona" }),
      makeProvider({ providerId: "instabox" }),
      makeProvider({ providerId: "luxor" }),
      makeProvider({ providerId: "boxd" }),
    ];
    const ids = selectCandidates({
      providers,
      policy: makePolicy({ strategy: "fastest" }),
      image,
    }).map((candidate) => candidate.providerId);
    expect(ids.sort()).toEqual(["boxd", "daytona"]);
  });

  it("uses the snapshot imageKind over the catalog", () => {
    const providers = [
      makeProvider({ providerId: "daytona", imageKind: "none" }),
      makeProvider({ providerId: "luxor", imageKind: "oci" }),
    ];
    expect(isProviderImageSupported(providers[0], image)).toBe(false);
    expect(isProviderImageSupported(providers[1], image)).toBe(true);
    expect(isProviderImageSupported(providers[0])).toBe(true);
    expect(
      selectCandidates({
        providers,
        policy: makePolicy({ strategy: "fastest" }),
        image,
      }).map((candidate) => candidate.providerId),
    ).toEqual(["luxor"]);
  });

  it("combines image and size filters", () => {
    const providers = [
      makeProvider({ providerId: "daytona" }),
      makeProvider({ providerId: "blaxel" }),
      makeProvider({ providerId: "boxd" }),
      makeProvider({ providerId: "instabox" }),
    ];
    const ids = selectCandidates({
      providers,
      policy: makePolicy({ strategy: "fastest" }),
      image,
      size: "xlarge",
    }).map((candidate) => candidate.providerId);
    // Only Boxd offers xlarge among the Providers that also take images.
    expect(ids).toEqual(["boxd"]);
    expect(
      selectCandidates({
        providers,
        policy: makePolicy({ strategy: "fastest" }),
        image,
        size: "large",
      })
        .map((candidate) => candidate.providerId)
        .sort(),
    ).toEqual(["boxd", "daytona"]);
    expect(
      computeRoutePreview({
        providers: [
          makeProvider({ providerId: "daytona" }),
          makeProvider({ providerId: "luxor" }),
        ],
        policy: makePolicy(),
        image,
        size: "xlarge",
      }).reason,
    ).toBe(
      'No configured providers support both size "xlarge" and custom images',
    );
  });

  it("returns no candidates for a pinned non-oci Provider", () => {
    expect(
      selectCandidates({
        providers: [makeProvider({ providerId: "luxor" })],
        policy: makePolicy(),
        pinnedProvider: "luxor",
        image,
      }),
    ).toEqual([]);
  });

  it("explains an empty image result", () => {
    const providers = [makeProvider({ providerId: "luxor" })];
    expect(
      computeRoutePreview({ providers, policy: makePolicy(), image }).reason,
    ).toBe("No configured providers support custom images");
    expect(
      computeRoutePreview({
        providers,
        policy: makePolicy(),
        pinnedProvider: "luxor",
        image,
      }).reason,
    ).toBe('Pinned provider "Luxor" does not support custom images');
  });

  it("findImageUnsupported lists the oci Providers", () => {
    const providers = [
      makeProvider({ providerId: "daytona" }),
      makeProvider({ providerId: "luxor" }),
      makeProvider({ providerId: "boxd", status: "unconfigured" }),
    ];
    expect(findImageUnsupported({ pool: providers })).toBeNull();
    expect(findImageUnsupported({ pool: providers, image })).toBeNull();

    const luxorOnly = [providers[1]];
    expect(
      findImageUnsupported({
        pool: luxorOnly,
        image,
        detailsPool: providers,
      }),
    ).toEqual({
      message: "No configured providers support custom images",
      details: { image, providers: ["daytona", "boxd"] },
    });
    expect(
      findImageUnsupported({
        pool: providers,
        image,
        pinned: "luxor",
        detailsPool: providers,
      })?.message,
    ).toBe('Pinned provider "Luxor" does not support custom images');
  });
});

describe("capability filtering (require)", () => {
  const providers = [
    makeProvider({ providerId: "daytona" }),
    makeProvider({ providerId: "blaxel" }),
    makeProvider({ providerId: "instabox" }),
    makeProvider({ providerId: "luxor" }),
  ];

  it("exports the capability list and validates `require` input", () => {
    expect([...VALID_CAPABILITIES]).toEqual([
      "ports",
      "pause",
      "background",
      "gpu",
      "fault-injection",
      "custom-image",
    ]);
    expect(parseRequiredCapabilities(undefined)).toEqual({
      ok: true,
      value: [],
    });
    expect(parseRequiredCapabilities(["gpu", "gpu", "pause"])).toEqual({
      ok: true,
      value: ["gpu", "pause"],
    });
    expect(parseRequiredCapabilities("gpu")).toMatchObject({ ok: false });
    expect(parseRequiredCapabilities(["teleport"])).toMatchObject({
      ok: false,
      message: expect.stringContaining('Invalid capability "teleport"'),
    });
    expect(parseRequiredCapabilities([42])).toMatchObject({ ok: false });
  });

  it("matches capabilities from the Provider list and derives custom-image from the oci image kind", () => {
    const daytona = providers[0];
    const blaxel = providers[1];
    expect(providerMissingCapabilities(daytona, ["pause", "gpu"])).toEqual([
      "gpu",
    ]);
    expect(isProviderCapabilitiesSupported(daytona, ["custom-image"])).toBe(
      true,
    );
    expect(isProviderCapabilitiesSupported(blaxel, ["custom-image"])).toBe(
      false,
    );
    expect(
      isProviderCapabilitiesSupported(
        { ...blaxel, capabilities: ["custom-image"] },
        ["custom-image"],
      ),
    ).toBe(true);
    expect(isProviderCapabilitiesSupported(blaxel, [])).toBe(true);
    expect(isProviderCapabilitiesSupported(blaxel, undefined)).toBe(true);
  });

  it("skips Providers that miss a required capability and keeps order for the rest", () => {
    const candidates = selectCandidates({
      providers,
      policy: makePolicy({ strategy: "fastest" }),
      require: ["pause"],
    });
    expect(candidates.map((c) => c.providerId).sort()).toEqual([
      "daytona",
      "instabox",
      "luxor",
    ]);

    expect(
      selectCandidates({
        providers,
        policy: makePolicy(),
        require: ["gpu"],
      }).map((c) => c.providerId),
    ).toEqual(["instabox"]);

    expect(
      selectCandidates({
        providers,
        policy: makePolicy(),
        pinnedProvider: "blaxel",
        require: ["gpu"],
      }),
    ).toEqual([]);
  });

  it("reports structured capabilities_unsupported details and empty reasons", () => {
    expect(findCapabilitiesUnsupported({ pool: providers })).toBeNull();
    expect(
      findCapabilitiesUnsupported({ pool: providers, require: ["gpu"] }),
    ).toBeNull();

    const noGpu = providers.filter((p) => p.providerId !== "instabox");
    const found = findCapabilitiesUnsupported({
      pool: noGpu,
      require: ["gpu"],
    });
    expect(found?.message).toBe(
      "No configured providers support required capabilities: gpu",
    );
    expect(found?.details.require).toEqual(["gpu"]);
    expect(found?.details.providers).toContainEqual({
      id: "daytona",
      capabilities: ["ports", "pause", "background", "custom-image"],
    });

    expect(
      findCapabilitiesUnsupported({
        pool: providers,
        require: ["gpu"],
        pinned: "daytona",
      })?.message,
    ).toBe(
      'Pinned provider "Daytona" does not support required capabilities: gpu',
    );
    expect(
      findCapabilitiesUnsupported({
        pool: providers,
        require: ["pause"],
        pinned: ["daytona", "blaxel"],
      })?.message,
    ).toBe('Provider "Blaxel" does not support required capabilities: pause');

    const preview = computeRoutePreview({
      providers: noGpu,
      policy: makePolicy(),
      require: ["gpu"],
    });
    expect(preview.providerId).toBeNull();
    expect(preview.reason).toBe(
      "No configured providers support required capabilities: gpu",
    );
  });
});

describe("computePlan", () => {
  const providers = [
    makeProvider({ providerId: "daytona" }),
    makeProvider({ providerId: "blaxel" }),
    makeProvider({ providerId: "instabox" }),
    makeProvider({ providerId: "luxor", status: "unconfigured" }),
  ];

  it("places a Run, lists fallbacks, and walks every Provider with a verdict", () => {
    const plan = computePlan({
      kind: "run",
      providers,
      policy: makePolicy({ strategy: "fastest" }),
      expectedSeconds: 10,
    });
    expect(plan.ok).toBe(true);
    expect(plan.reason).toBe("ok");
    expect(plan.kind).toBe("run");
    expect(plan.strategy).toBe("fastest");
    expect(plan.placement?.providerId).toBe("blaxel");
    expect(plan.fallbacks.map((c) => c.providerId)).toEqual([
      "instabox",
      "daytona",
    ]);
    expect(plan.estimatedCostUsd).toBe(plan.placement?.estimatedCostUsd);
    expect(plan.walk).toEqual([
      expect.objectContaining({ providerId: "daytona", verdict: "eligible" }),
      expect.objectContaining({ providerId: "blaxel", verdict: "eligible" }),
      expect.objectContaining({ providerId: "instabox", verdict: "eligible" }),
      expect.objectContaining({
        providerId: "luxor",
        verdict: "skipped",
        reason: "unconfigured",
      }),
    ]);
  });

  it("returns capabilities_unsupported with per-Provider skip details instead of throwing", () => {
    const plan = computePlan({
      kind: "run",
      providers,
      policy: makePolicy(),
      require: ["gpu", "pause"],
    });
    expect(plan.ok).toBe(true);
    expect(plan.placement?.providerId).toBe("instabox");
    expect(plan.fallbacks).toEqual([]);
    expect(plan.walk.find((e) => e.providerId === "blaxel")).toMatchObject({
      verdict: "skipped",
      reason: "capabilities_unsupported",
      details: { missing: ["gpu", "pause"] },
    });

    const none = computePlan({
      kind: "run",
      providers: providers.filter((p) => p.providerId !== "instabox"),
      policy: makePolicy(),
      require: ["gpu"],
    });
    expect(none).toMatchObject({
      ok: false,
      reason: "capabilities_unsupported",
      placement: null,
      fallbacks: [],
      estimatedCostUsd: 0,
      message: "No configured providers support required capabilities: gpu",
      details: { require: ["gpu"] },
    });
    expect(none.walk.every((e) => e.verdict === "skipped")).toBe(true);
  });

  it("reports pinned Provider failures with the same reason a submit would return", () => {
    const plan = computePlan({
      kind: "run",
      providers,
      policy: makePolicy(),
      pinnedProvider: "daytona",
      require: ["gpu"],
    });
    expect(plan).toMatchObject({
      ok: false,
      reason: "capabilities_unsupported",
      strategy: "pinned",
      message: 'Provider "Daytona" does not support required capabilities: gpu',
    });
    expect(plan.walk.find((e) => e.providerId === "blaxel")).toMatchObject({
      reason: "not_pinned",
    });

    expect(
      computePlan({
        kind: "run",
        providers,
        policy: makePolicy(),
        pinnedProvider: "luxor",
      }),
    ).toMatchObject({ ok: false, reason: "no_provider" });
  });

  it("covers size, image, budget and cooldown outcomes", () => {
    expect(
      computePlan({
        kind: "run",
        providers,
        policy: makePolicy(),
        size: "xlarge",
      }),
    ).toMatchObject({
      ok: false,
      reason: "size_unsupported",
      details: { size: "xlarge" },
    });

    const imagePlan = computePlan({
      kind: "session",
      providers,
      policy: makePolicy(),
      image: "oven/bun:1.2.21-debian",
    });
    expect(imagePlan.ok).toBe(true);
    expect(imagePlan.placement?.providerId).toBe("daytona");
    expect(imagePlan.walk.find((e) => e.providerId === "blaxel")).toMatchObject(
      {
        reason: "image_unsupported",
      },
    );

    expect(
      computePlan({
        kind: "session",
        providers: providers.filter((p) => p.providerId === "blaxel"),
        policy: makePolicy(),
        image: "oven/bun:1.2.21-debian",
      }),
    ).toMatchObject({ ok: false, reason: "image_unsupported" });

    expect(
      computePlan({
        kind: "run",
        providers,
        policy: makePolicy(),
        budgetExhaustedForReal: true,
      }),
    ).toMatchObject({ ok: false, reason: "budget_exceeded" });

    const cooling = providers.map((p) =>
      p.status === "unconfigured"
        ? p
        : { ...p, inCooldown: true, cooldownUntil: 5_000 },
    );
    expect(
      computePlan({ kind: "run", providers: cooling, policy: makePolicy() }),
    ).toMatchObject({ ok: false, reason: "all_in_cooldown" });
  });

  it("flags a Session TTL above the maximum as ttl_unsupported", () => {
    const plan = computePlan({
      kind: "session",
      providers,
      policy: makePolicy(),
      ttlSeconds: 90_000,
      maxTtlSeconds: 14_400,
    });
    expect(plan).toMatchObject({
      ok: false,
      reason: "ttl_unsupported",
      details: { ttlSeconds: 90_000, maxTtlSeconds: 14_400 },
    });
    expect(
      computePlan({
        kind: "session",
        providers,
        policy: makePolicy(),
        ttlSeconds: 3_600,
        maxTtlSeconds: 14_400,
      }).ok,
    ).toBe(true);
  });

  it("plans a Race across its lanes and fails when any lane cannot run", () => {
    const ok = computePlan({
      kind: "race",
      providers,
      policy: makePolicy(),
      raceProviders: ["daytona", "blaxel"],
      require: ["background"],
    });
    expect(ok.ok).toBe(true);
    expect(ok.strategy).toBe("race");
    expect(ok.placement).not.toBeNull();
    expect(1 + ok.fallbacks.length).toBe(2);
    expect(ok.walk.find((e) => e.providerId === "instabox")).toMatchObject({
      reason: "not_in_race",
    });

    expect(
      computePlan({
        kind: "race",
        providers,
        policy: makePolicy(),
        raceProviders: ["daytona", "blaxel"],
        require: ["pause"],
      }),
    ).toMatchObject({
      ok: false,
      reason: "capabilities_unsupported",
      message:
        'Provider "Blaxel" does not support required capabilities: pause',
    });
    expect(
      computePlan({
        kind: "race",
        providers,
        policy: makePolicy(),
        raceProviders: ["daytona"],
      }),
    ).toMatchObject({ ok: false, reason: "no_provider" });
  });
});

describe("sameRequire", () => {
  it("compares capability sets, treating undefined and empty as equal", () => {
    expect(sameRequire(undefined, [])).toBe(true);
    expect(sameRequire([], undefined)).toBe(true);
    expect(sameRequire(["gpu", "ports"], ["ports", "gpu", "gpu"])).toBe(true);
    expect(sameRequire(["gpu"], ["ports"])).toBe(false);
    expect(sameRequire(["gpu"], undefined)).toBe(false);
    expect(sameRequire(["gpu"], ["gpu", "ports"])).toBe(false);
  });
});

describe("computePlan submit parity", () => {
  const coolBlaxel = { inCooldown: true, cooldownUntil: 9_000 };
  const providers = [
    makeProvider({ providerId: "daytona" }),
    makeProvider({ providerId: "blaxel", ...coolBlaxel }),
    makeProvider({ providerId: "instabox" }),
  ];

  it("keeps a pinned Provider in Cooldown eligible with the cooldown facts", () => {
    const plan = computePlan({
      kind: "run",
      providers,
      policy: makePolicy(),
      pinnedProvider: "blaxel",
    });
    expect(plan).toMatchObject({
      ok: true,
      placement: { providerId: "blaxel" },
    });
    expect(plan.walk.find((e) => e.providerId === "blaxel")).toEqual({
      providerId: "blaxel",
      providerName: "Blaxel",
      verdict: "eligible",
      details: { inCooldown: true, cooldownUntil: 9_000 },
    });
    expect(
      computePlan({ kind: "run", providers, policy: makePolicy() }).walk.find(
        (e) => e.providerId === "blaxel",
      ),
    ).toMatchObject({ verdict: "skipped", reason: "cooldown" });
  });

  it("keeps Race lanes in Cooldown eligible and de-duplicates lanes", () => {
    const race = computePlan({
      kind: "race",
      providers,
      policy: makePolicy(),
      raceProviders: ["blaxel", "daytona", "blaxel"],
    });
    expect(race).toMatchObject({ ok: true, strategy: "race" });
    expect(1 + race.fallbacks.length).toBe(2);
    expect(race.walk.find((e) => e.providerId === "blaxel")).toMatchObject({
      verdict: "eligible",
    });
    expect(
      computePlan({
        kind: "race",
        providers,
        policy: makePolicy(),
        raceProviders: ["blaxel", "blaxel"],
      }),
    ).toMatchObject({ ok: false, reason: "no_provider" });
  });

  it("estimates a Session at 3600s by default and clamps a TTL below 60s", () => {
    const daytona = [makeProvider({ providerId: "daytona" })];
    const base = {
      kind: "session" as const,
      providers: daytona,
      policy: makePolicy(),
      maxTtlSeconds: 14_400,
    };
    expect(computePlan(base).estimatedCostUsd).toBeCloseTo(0.0666, 6);
    expect(
      computePlan({ ...base, ttlSeconds: 30 }).estimatedCostUsd,
    ).toBeCloseTo(0.0666 / 60, 6);
    expect(
      computePlan({ ...base, ttlSeconds: 7_200 }).estimatedCostUsd,
    ).toBeCloseTo(0.0666 * 2, 6);
  });

  it("skips Providers outside the BYOK set as byok_required and asks for BYOK when none is supplied", () => {
    const byok = computePlan({
      kind: "session",
      providers,
      policy: makePolicy(),
      byokOnly: true,
      byokProviders: ["instabox"],
    });
    expect(byok).toMatchObject({
      ok: true,
      placement: { providerId: "instabox" },
    });
    expect(byok.walk.find((e) => e.providerId === "daytona")).toMatchObject({
      verdict: "skipped",
      reason: "byok_required",
    });

    const pinnedOutside = computePlan({
      kind: "session",
      providers,
      policy: makePolicy(),
      pinnedProvider: "daytona",
      byokOnly: true,
      byokProviders: ["instabox"],
    });
    expect(pinnedOutside).toMatchObject({
      ok: false,
      reason: "byok_required",
    });

    const none = computePlan({
      kind: "session",
      providers,
      policy: makePolicy(),
      byokOnly: true,
      byokProviders: [],
    });
    expect(none).toMatchObject({ ok: false, reason: "byok_required" });
    expect(none.message).toContain("X-Kubik-");
    expect(none.walk.every((e) => e.reason === "byok_required")).toBe(true);
  });

  it("reports combined size and capability filters as capabilities_unsupported over the scoped pool", () => {
    const pool = [
      makeProvider({ providerId: "instabox" }),
      makeProvider({ providerId: "luxor" }),
    ];
    const plan = computePlan({
      kind: "run",
      providers: pool,
      policy: makePolicy(),
      size: "xlarge",
      require: ["gpu"],
    });
    expect(plan).toMatchObject({
      ok: false,
      reason: "capabilities_unsupported",
    });
    expect(plan.details?.providers).toHaveLength(2);

    const scoped = computePlan({
      kind: "session",
      providers: pool,
      policy: makePolicy(),
      byokOnly: true,
      byokProviders: ["instabox"],
      require: ["fault-injection"],
    });
    expect(scoped.details?.providers).toEqual([
      expect.objectContaining({ id: "instabox" }),
    ]);
  });
});
