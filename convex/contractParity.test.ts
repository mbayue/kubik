import type { TestConvex } from "convex-test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { internal } from "./_generated/api";
import type schema from "./schema";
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

type TestT = TestConvex<typeof schema>;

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

function post(
  t: TestT,
  rawKey: string,
  path: string,
  body: unknown,
  extraHeaders: Record<string, string> = {},
) {
  return t.fetch(path, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${rawKey}`,
      "Content-Type": "application/json",
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
}

function hourlyUsd(providerId: ProviderId): number {
  return PROVIDER_CATALOG.find((p) => p.id === providerId)!.sizeTable.default
    .hourlyUsd;
}

/** The six idempotency paths: each submit surface on Convex and Standalone. */
const IDEMPOTENCY_PATHS = [
  { surface: "run", path: "/v1/runs", expectedStatus: 202 },
  { surface: "race", path: "/v1/races", expectedStatus: 202 },
  { surface: "session", path: "/v1/sessions", expectedStatus: 201 },
] as const;

/**
 * Filter fields that must be part of the idempotency identity. `image` is
 * accepted only on Sessions, so the image case is restricted to that surface.
 */
const DEDUPE_FILTERS = [
  {
    label: "size",
    surfaces: ["run", "race", "session"],
    field: { size: "small" },
    changed: { size: "xlarge" },
  },
  {
    label: "image+require",
    surfaces: ["session"],
    field: { image: "oven/bun:1.2.21-debian", require: ["custom-image"] },
    changed: { image: "oven/bun:1.3.0-debian", require: ["custom-image"] },
  },
] as const;

describe("idempotency matrix: equivalent values dedupe, changed values 409", () => {
  beforeEach(() => {
    setProviderRegistryForTests(registryWith(["daytona", "instabox", "luxor"]));
  });

  afterEach(() => {
    resetProviderRegistryForTests();
  });

  const bodyFor = (surface: (typeof IDEMPOTENCY_PATHS)[number]["surface"]) => {
    if (surface === "session") return { ttlSeconds: 600 };
    if (surface === "race") {
      return { command: "echo hi", providers: ["daytona", "instabox"] };
    }
    return { command: "echo hi", wait: false };
  };

  it.each(IDEMPOTENCY_PATHS)(
    "$surface: same require (reordered, duplicated) dedupes, a changed require returns 409",
    async ({ path, surface, expectedStatus }) => {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      const operator = await mintKey(t, "operator");
      const key = `idem-matrix-${surface}`;
      const headers = { "Idempotency-Key": key };
      const base = bodyFor(surface);

      const first = await post(
        t,
        operator,
        path,
        { ...base, require: ["ports"] },
        headers,
      );
      expect(first.status).toBe(expectedStatus);
      const firstBody = await first.json();

      const replay = await post(
        t,
        operator,
        path,
        { ...base, require: ["ports", "ports"] },
        headers,
      );
      expect(replay.status).toBeLessThan(300);
      expect((await replay.json()).deduplicated).toBe(true);
      expect(firstBody.deduplicated).toBe(false);

      const conflict = await post(
        t,
        operator,
        path,
        { ...base, require: ["ports", "background"] },
        headers,
      );
      expect(conflict.status).toBe(409);
      expect((await conflict.json()).error.code).toBe("idempotency_conflict");
    },
  );

  it.each(
    IDEMPOTENCY_PATHS.flatMap((p) =>
      DEDUPE_FILTERS.filter((f) =>
        (f.surfaces as readonly string[]).includes(p.surface),
      ).map((f) => ({ ...p, filter: f })),
    ),
  )(
    "$surface: $filter.label dedupes on equal values and 409s on a changed value",
    async ({ path, surface, expectedStatus, filter }) => {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      const operator = await mintKey(t, "operator");
      const headers = {
        "Idempotency-Key": `idem-dim-${surface}-${filter.label}`,
      };
      const base = bodyFor(surface);

      const first = await post(
        t,
        operator,
        path,
        { ...base, ...filter.field },
        headers,
      );
      expect(first.status).toBe(expectedStatus);

      const replay = await post(
        t,
        operator,
        path,
        { ...base, ...filter.field },
        headers,
      );
      expect(replay.status).toBeLessThan(300);
      expect((await replay.json()).deduplicated).toBe(true);

      const changed = await post(
        t,
        operator,
        path,
        { ...base, ...filter.changed },
        headers,
      );
      expect(changed.status).toBe(409);
      expect((await changed.json()).error.code).toBe("idempotency_conflict");
    },
  );

  it.each(IDEMPOTENCY_PATHS)(
    "$surface: reusing a key without require conflicts with a key that set one",
    async ({ path, surface }) => {
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      const operator = await mintKey(t, "operator");
      const headers = { "Idempotency-Key": `idem-none-${surface}` };
      const base = bodyFor(surface);

      expect(
        (
          await post(
            t,
            operator,
            path,
            { ...base, require: ["ports"] },
            headers,
          )
        ).status,
      ).toBeLessThan(300);
      const withoutRequire = await post(t, operator, path, base, headers);
      expect(withoutRequire.status).toBe(409);
      expect((await withoutRequire.json()).error.code).toBe(
        "idempotency_conflict",
      );
    },
  );
});

describe("shared plan() parity on Convex", () => {
  beforeEach(() => {
    setProviderRegistryForTests(registryWith(["blaxel", "instabox"]));
  });

  afterEach(() => {
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  it("rejects invalid input with 400 bad_request and never echoes the raw value", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const operator = await mintKey(t, "operator");

    for (const body of [
      { kind: "cluster" },
      { provider: "nope" },
      { policy: "random" },
      { size: "giant" },
      { require: ["teleport"] },
      { kind: "race", providers: ["blaxel"] },
      { kind: "race", providers: ["blaxel", "blaxel"] },
      { kind: "race", providers: ["blaxel", "nope"] },
      { kind: "run", image: "oven/bun:1.2.21-debian" },
      { kind: "session", ttlSeconds: 0 },
      { kind: "session", ttlSeconds: "600" },
    ]) {
      const res = await post(t, operator, "/v1/plan", body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect((await res.json()).error.code).toBe("bad_request");
    }

    const echoed = await post(t, operator, "/v1/plan", {
      provider: `kbk_${"x".repeat(200)}`,
    });
    const message: string = (await echoed.json()).error.message;
    expect(message).not.toContain("kbk_");
    expect(message.length).toBeLessThanOrEqual(
      'Invalid provider ""'.length + 64,
    );
  });

  it("returns 422 capabilities_unsupported, not no_eligible_provider, for combined filters across plan, Run and Session", async () => {
    setProviderRegistryForTests(registryWith(["daytona", "instabox", "luxor"]));
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const operator = await mintKey(t, "operator");
    const filters = { size: "xlarge", require: ["gpu"] };

    const plan = await (await post(t, operator, "/v1/plan", filters)).json();
    expect(plan).toMatchObject({
      ok: false,
      reason: "capabilities_unsupported",
    });

    const run = await post(t, operator, "/v1/runs", {
      command: "echo hi",
      wait: false,
      ...filters,
    });
    expect(run.status).toBe(422);
    expect((await run.json()).error.code).toBe("capabilities_unsupported");

    const session = await post(t, operator, "/v1/sessions", {
      ttlSeconds: 600,
      ...filters,
    });
    expect(session.status).toBe(422);
    expect((await session.json()).error.code).toBe("capabilities_unsupported");
  });

  it("honors BYOK on Run and Session plans, skipping other Providers as byok_required", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const demo = await mintKey(t, "demo", ["runs", "sessions:demo"]);
    const byok = { "X-Kubik-Daytona-Key": "dt-contract-parity-key" };

    const session = await (
      await post(t, demo, "/v1/plan", { kind: "session" }, byok)
    ).json();
    expect(session).toMatchObject({
      ok: true,
      placement: { providerId: "daytona" },
    });
    expect(session.walk).toContainEqual(
      expect.objectContaining({
        providerId: "blaxel",
        verdict: "skipped",
        reason: "byok_required",
      }),
    );

    const run = await (
      await post(t, demo, "/v1/plan", { kind: "run" }, byok)
    ).json();
    expect(run).toMatchObject({
      ok: true,
      placement: { providerId: "daytona" },
    });
    expect(run.walk).toContainEqual(
      expect.objectContaining({
        providerId: "blaxel",
        verdict: "skipped",
        reason: "byok_required",
      }),
    );
  });

  it("keeps a pinned Provider in Cooldown eligible and skips it for unpinned Plans", async () => {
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
      await post(t, operator, "/v1/plan", { provider: "blaxel" })
    ).json();
    expect(pinned).toMatchObject({
      ok: true,
      placement: { providerId: "blaxel" },
    });

    const unpinned = await (await post(t, operator, "/v1/plan", {})).json();
    expect(unpinned.walk).toContainEqual(
      expect.objectContaining({
        providerId: "blaxel",
        verdict: "skipped",
        reason: "cooldown",
      }),
    );
  });

  it("estimates Sessions at the 3600s default and 60s minimum, matching sessions.create", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const operator = await mintKey(t, "operator");
    const hourly = hourlyUsd("blaxel");

    const defaults = await (
      await post(t, operator, "/v1/plan", {
        kind: "session",
        provider: "blaxel",
      })
    ).json();
    expect(defaults.estimatedCostUsd).toBeCloseTo(hourly, 5);

    const short = await (
      await post(t, operator, "/v1/plan", {
        kind: "session",
        provider: "blaxel",
        ttlSeconds: 30,
      })
    ).json();
    expect(short.estimatedCostUsd).toBeCloseTo(hourly / 60, 5);
  });
});
