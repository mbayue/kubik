import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "./_generated/api";
import { getUtcDayKey } from "./guardrails";
import type { ProviderId, ProviderRegistry } from "./providers/adapter";
import {
  PROVIDER_CATALOG,
  resetProviderRegistryForTests,
  setProviderRegistryForTests,
} from "./providers/registry";
import {
  createKubikConvexTest,
  createMockProviderRegistry,
} from "./test.setup";

type TestT = ReturnType<typeof createKubikConvexTest>;

function registryWith(configured: ProviderId[]): ProviderRegistry {
  return createMockProviderRegistry({ configured });
}

async function mintKey(
  t: TestT,
  name: string,
  scopes?: Array<"runs" | "sessions" | "sessions:demo">,
): Promise<string> {
  const { rawKey } = await t.mutation(internal.apiKeys.internalCreateApiKey, {
    name,
    ...(scopes ? { scopes } : {}),
  });
  return rawKey;
}

function request(
  t: TestT,
  rawKey: string,
  method: "GET" | "POST",
  path: string,
  body?: unknown,
  extraHeaders: Record<string, string> = {},
) {
  return t.fetch(path, {
    method,
    headers: {
      Authorization: `Bearer ${rawKey}`,
      "Content-Type": "application/json",
      ...extraHeaders,
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

function hourlyUsd(providerId: ProviderId): number {
  return PROVIDER_CATALOG.find((p) => p.id === providerId)!.sizeTable.default
    .hourlyUsd;
}

describe("POST /v1/plan parity with real submits", () => {
  beforeEach(() => {
    setProviderRegistryForTests(registryWith(["blaxel", "instabox"]));
  });

  afterEach(() => {
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  it("follows Session key scopes and BYOK, skipping other Providers as byok_required", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const runsOnly = await mintKey(t, "runs-only", ["runs"]);
    const demo = await mintKey(t, "demo", ["runs", "sessions:demo"]);

    const forbidden = await request(t, runsOnly, "POST", "/v1/plan", {
      kind: "session",
    });
    expect(forbidden.status).toBe(403);
    expect((await forbidden.json()).error.code).toBe("forbidden");
    const runPlan = await request(t, runsOnly, "POST", "/v1/plan", {});
    expect(runPlan.status).toBe(200);

    const noByok = await request(t, demo, "POST", "/v1/plan", {
      kind: "session",
    });
    expect(noByok.status).toBe(200);
    const noByokBody = await noByok.json();
    expect(noByokBody).toMatchObject({
      ok: false,
      reason: "byok_required",
      placement: null,
    });
    expect(noByokBody.message).toContain("X-Kubik-");
    expect(noByokBody.message).toContain("sessions scope");

    const byokHeaders = { "X-Kubik-Daytona-Key": "dt-plan-parity-key" };
    const withByok = await (
      await request(
        t,
        demo,
        "POST",
        "/v1/plan",
        { kind: "session" },
        byokHeaders,
      )
    ).json();
    expect(withByok).toMatchObject({
      ok: true,
      placement: { providerId: "daytona" },
    });
    for (const providerId of ["blaxel", "instabox"]) {
      expect(withByok.walk).toContainEqual(
        expect.objectContaining({
          providerId,
          verdict: "skipped",
          reason: "byok_required",
        }),
      );
    }
    expect(withByok.walk).toContainEqual(
      expect.objectContaining({ providerId: "daytona", verdict: "eligible" }),
    );

    const pinnedOutside = await (
      await request(
        t,
        demo,
        "POST",
        "/v1/plan",
        { kind: "session", provider: "blaxel" },
        byokHeaders,
      )
    ).json();
    expect(pinnedOutside).toMatchObject({
      ok: false,
      reason: "byok_required",
      strategy: "pinned",
    });
  });

  it("estimates Sessions like POST /v1/sessions: 3600s by default, 60s minimum", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const operator = await mintKey(t, "operator");

    const defaultPlan = await (
      await request(t, operator, "POST", "/v1/plan", {
        kind: "session",
        provider: "blaxel",
      })
    ).json();
    expect(defaultPlan.ok).toBe(true);
    expect(defaultPlan.estimatedCostUsd).toBeCloseTo(hourlyUsd("blaxel"), 5);

    const shortPlan = await (
      await request(t, operator, "POST", "/v1/plan", {
        kind: "session",
        provider: "blaxel",
        ttlSeconds: 30,
      })
    ).json();
    expect(shortPlan.estimatedCostUsd).toBeCloseTo(hourlyUsd("blaxel") / 60, 5);
  });

  it("reports the Session daily budget for shared Sessions but not BYOK Sessions or Runs", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const operator = await mintKey(t, "operator");
    const demo = await mintKey(t, "demo", ["runs", "sessions:demo"]);
    await t.run(async (ctx) => {
      await ctx.db.insert("sessionBudgetLedger", {
        dayKey: getUtcDayKey(Date.now()),
        spentUsd: 9,
        capUsd: 5,
        realSessionsCount: 1,
        tripped: true,
        updatedAt: Date.now(),
      });
    });

    const shared = await (
      await request(t, operator, "POST", "/v1/plan", { kind: "session" })
    ).json();
    expect(shared).toMatchObject({ ok: false, reason: "budget_exceeded" });

    const byok = await (
      await request(
        t,
        demo,
        "POST",
        "/v1/plan",
        { kind: "session" },
        { "X-Kubik-Daytona-Key": "dt-plan-parity-key" },
      )
    ).json();
    expect(byok).toMatchObject({ ok: true });

    const run = await (
      await request(t, operator, "POST", "/v1/plan", { kind: "run" })
    ).json();
    expect(run).toMatchObject({ ok: true });
  });

  it("keeps a pinned Provider and Race lanes eligible in Cooldown, and skips it otherwise", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const operator = await mintKey(t, "operator");
    await t.run(async (ctx) => {
      const row = await ctx.db
        .query("providers")
        .withIndex("by_providerId", (q) => q.eq("providerId", "blaxel"))
        .first();
      await ctx.db.patch("providers", row!._id, {
        inCooldown: true,
        cooldownUntil: Date.now() + 60_000,
      });
    });

    const pinned = await (
      await request(t, operator, "POST", "/v1/plan", { provider: "blaxel" })
    ).json();
    expect(pinned).toMatchObject({
      ok: true,
      placement: { providerId: "blaxel" },
    });
    expect(pinned.walk).toContainEqual(
      expect.objectContaining({
        providerId: "blaxel",
        verdict: "eligible",
        details: expect.objectContaining({ inCooldown: true }),
      }),
    );

    const unpinned = await (
      await request(t, operator, "POST", "/v1/plan", {})
    ).json();
    expect(unpinned).toMatchObject({
      ok: true,
      placement: { providerId: "instabox" },
    });
    expect(unpinned.walk).toContainEqual(
      expect.objectContaining({
        providerId: "blaxel",
        verdict: "skipped",
        reason: "cooldown",
      }),
    );

    const race = await (
      await request(t, operator, "POST", "/v1/plan", {
        kind: "race",
        providers: ["blaxel", "instabox"],
      })
    ).json();
    expect(race).toMatchObject({ ok: true, strategy: "race" });
    expect(race.walk).toContainEqual(
      expect.objectContaining({ providerId: "blaxel", verdict: "eligible" }),
    );
  });

  it("scrubs and caps rejected values echoed in 400 messages", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const operator = await mintKey(t, "operator");

    const longValue = `kbk_${"a".repeat(40)}${"b".repeat(200)}`;
    const res = await request(t, operator, "POST", "/v1/plan", {
      provider: longValue,
    });
    expect(res.status).toBe(400);
    const message: string = (await res.json()).error.message;
    expect(message).not.toContain("kbk_");
    expect(message).toContain("[REDACTED]");

    const noisy = await request(t, operator, "POST", "/v1/plan", {
      provider: `x${"\u0007".repeat(5)}${"y".repeat(300)}`,
    });
    const noisyMessage: string = (await noisy.json()).error.message;
    expect(noisyMessage).not.toContain("\u0007");
    expect(noisyMessage.length).toBeLessThanOrEqual(
      'Invalid provider ""'.length + 64,
    );
  });
});

describe("GET /v1/providers capabilities", () => {
  beforeEach(() => {
    setProviderRegistryForTests(registryWith(["daytona", "boxd", "blaxel"]));
  });

  afterEach(() => {
    resetProviderRegistryForTests();
  });

  it("advertises custom-image for oci Providers only", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const operator = await mintKey(t, "operator");
    const body = await (
      await request(t, operator, "GET", "/v1/providers")
    ).json();
    const capabilitiesOf = (id: string): string[] =>
      body.providers.find((p: { providerId: string }) => p.providerId === id)
        .capabilities;
    expect(capabilitiesOf("daytona")).toEqual([
      "ports",
      "pause",
      "background",
      "custom-image",
    ]);
    expect(capabilitiesOf("boxd")).toContain("custom-image");
    expect(capabilitiesOf("blaxel")).not.toContain("custom-image");
    expect(capabilitiesOf("instabox")).not.toContain("custom-image");
  });
});

describe("idempotency_conflict when `require` differs", () => {
  beforeEach(() => {
    setProviderRegistryForTests(registryWith(["blaxel", "instabox"]));
  });

  afterEach(() => {
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  it("returns 409 for Runs, Races and Sessions, and treats an empty require as none", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const operator = await mintKey(t, "operator");
    const withKey = (key: string) => ({ "Idempotency-Key": key });

    const run = (body: Record<string, unknown>) =>
      request(
        t,
        operator,
        "POST",
        "/v1/runs",
        { command: "echo hi", wait: false, ...body },
        withKey("run-require"),
      );
    expect((await run({ require: ["ports"] })).status).toBe(202);
    const sameRun = await run({ require: ["ports", "ports"] });
    expect((await sameRun.json()).deduplicated).toBe(true);
    const conflictRun = await run({ require: ["ports", "background"] });
    expect(conflictRun.status).toBe(409);
    expect((await conflictRun.json()).error.code).toBe("idempotency_conflict");
    const noRequireRun = await run({});
    expect(noRequireRun.status).toBe(409);

    const race = (body: Record<string, unknown>) =>
      request(
        t,
        operator,
        "POST",
        "/v1/races",
        {
          command: "echo hi",
          providers: ["blaxel", "instabox"],
          ...body,
        },
        withKey("race-require"),
      );
    expect((await race({})).status).toBe(202);
    expect((await race({ require: [] })).status).toBe(202);
    const conflictRace = await race({ require: ["ports"] });
    expect(conflictRace.status).toBe(409);
    expect((await conflictRace.json()).error.code).toBe("idempotency_conflict");

    const session = (body: Record<string, unknown>) =>
      request(
        t,
        operator,
        "POST",
        "/v1/sessions",
        { ttlSeconds: 600, ...body },
        withKey("session-require"),
      );
    expect((await session({ require: ["gpu"] })).status).toBe(201);
    const conflictSession = await session({ require: ["ports"] });
    expect(conflictSession.status).toBe(409);
    expect((await conflictSession.json()).error.code).toBe(
      "idempotency_conflict",
    );
  });
});

describe("combined size, image and capability filters", () => {
  afterEach(() => {
    resetProviderRegistryForTests();
  });

  it("returns 422 capabilities_unsupported for { size: xlarge, require: [gpu] } like the Plan", async () => {
    setProviderRegistryForTests(registryWith(["daytona", "instabox", "luxor"]));
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const operator = await mintKey(t, "operator");
    const body = { size: "xlarge", require: ["gpu"] };

    const plan = await (
      await request(t, operator, "POST", "/v1/plan", body)
    ).json();
    expect(plan).toMatchObject({
      ok: false,
      reason: "capabilities_unsupported",
    });

    const run = await request(t, operator, "POST", "/v1/runs", {
      command: "echo hi",
      wait: false,
      ...body,
    });
    expect(run.status).toBe(422);
    expect((await run.json()).error.code).toBe("capabilities_unsupported");

    const session = await request(t, operator, "POST", "/v1/sessions", {
      ttlSeconds: 600,
      ...body,
    });
    expect(session.status).toBe(422);
    expect((await session.json()).error.code).toBe("capabilities_unsupported");
  });

  it("returns 422 capabilities_unsupported for { image, require: [gpu] } like the Plan", async () => {
    setProviderRegistryForTests(registryWith(["daytona", "instabox"]));
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const operator = await mintKey(t, "operator");
    const body = {
      kind: "session",
      image: "oven/bun:1.2.21-debian",
      require: ["gpu"],
    };

    const plan = await (
      await request(t, operator, "POST", "/v1/plan", body)
    ).json();
    expect(plan).toMatchObject({
      ok: false,
      reason: "capabilities_unsupported",
    });

    const session = await request(t, operator, "POST", "/v1/sessions", {
      ttlSeconds: 600,
      image: body.image,
      require: body.require,
    });
    expect(session.status).toBe(422);
    expect((await session.json()).error.code).toBe("capabilities_unsupported");
  });
});
