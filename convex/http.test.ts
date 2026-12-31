import { ConvexError } from "convex/values";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BYOK_REQUIRES_COMPLETE_PROVIDER_MESSAGE } from "@kubik-dev/sdk/byok";
import { api, internal } from "./_generated/api";
import { env } from "./_generated/server";
import { getSessionMaxTtlSeconds, getUtcDayKey } from "./guardrails";
import {
  ProviderAdapterError,
  type ProviderCredentials,
  type ProviderRegistry,
} from "./providers/adapter";
import {
  createLuxorAdapter,
  type ResolvedLuxorCredentials,
} from "./providers/luxor";
import {
  resetProviderRegistryForTests,
  setProviderRegistryForTests,
} from "./providers/registry";
import {
  createKubikConvexTest,
  createMockProviderAdapter,
  createMockProviderRegistry,
} from "./test.setup";

function createHttpTestRegistry(
  overrides?: Partial<ProviderRegistry>,
): ProviderRegistry {
  return createMockProviderRegistry({
    configured: ["blaxel", "instabox"],
    adapters: overrides,
  });
}

const TEST_OWNER_SECRET = "http-test-owner-secret-1234";
const realSetTimeout = globalThis.setTimeout;
const mutableEnv = env as Record<string, string | undefined>;
const ORIGINAL_LUXOR_API_KEY = mutableEnv.LUXOR_API_KEY;

describe("Ticket 08: HTTP API (/v1/*) and API Key Auth", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setProviderRegistryForTests(createHttpTestRegistry());
  });

  afterEach(() => {
    if (ORIGINAL_LUXOR_API_KEY === undefined) {
      delete mutableEnv.LUXOR_API_KEY;
    } else {
      mutableEnv.LUXOR_API_KEY = ORIGINAL_LUXOR_API_KEY;
    }
    vi.unstubAllEnvs();
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  it("keeps the hosted fleet cloud-only and exposes local pricing after opt-in", async () => {
    resetProviderRegistryForTests();
    vi.stubEnv("KUBIK_DOCKER_ENABLED", undefined);
    const t = createKubikConvexTest();
    const { rawKey } = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "docker-fleet",
    });
    const headers = { Authorization: `Bearer ${rawKey}` };
    const fleet = async () => {
      await t.mutation(internal.providers.seedProviders, {});
      const response = await t.fetch("/v1/providers", { headers });
      expect(response.status).toBe(200);
      return (await response.json()).providers;
    };
    const hosted = await fleet();
    expect(hosted).toHaveLength(11);
    expect(hosted.every((p: { kind: string }) => p.kind === "real")).toBe(true);
    vi.stubEnv("KUBIK_DOCKER_ENABLED", "1");
    const local = await fleet();
    expect(local).toHaveLength(12);
    expect(local).toContainEqual(
      expect.objectContaining({
        providerId: "docker",
        kind: "local",
        status: "healthy",
        hourlyUsd: 0,
        imageKind: "oci",
      }),
    );
    const preflight = await t.fetch("/v1/sessions", { method: "OPTIONS" });
    expect(
      preflight.headers.get("Access-Control-Allow-Headers")?.toLowerCase(),
    ).not.toContain("docker");
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain(
      "X-Kubik-Smolmachines-Key",
    );
  });

  it("issues kbk_ API keys once, never exposes keyHash in listApiKeys, handles CORS preflight, and rejects missing/revoked keys with 401", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const created = await t.mutation(api.apiKeys.createApiKey, {
      name: "ci-agent",
      ownerSecret: TEST_OWNER_SECRET,
    });
    expect(created.rawKey.startsWith("kbk_")).toBe(true);
    expect(created.prefix).toBe(created.rawKey.slice(0, 12));

    const listed = await t.query(api.apiKeys.listApiKeys, {
      ownerSecret: TEST_OWNER_SECRET,
    });
    expect(listed).toHaveLength(1);
    expect("keyHash" in listed[0]).toBe(false);
    expect(JSON.stringify(listed[0])).not.toContain(created.rawKey);

    const preflight = await t.fetch("/v1/runs", { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("*");

    const missingAuth = await t.fetch("/v1/providers", { method: "GET" });
    expect(missingAuth.status).toBe(401);
    const missingBody = await missingAuth.json();
    expect(missingBody.error.code).toBe("unauthorized");

    const okResp = await t.fetch("/v1/providers", {
      method: "GET",
      headers: { Authorization: `Bearer ${created.rawKey}` },
    });
    expect(okResp.status).toBe(200);
    const okBody = await okResp.json();
    expect(okBody.providers).toHaveLength(11);
    const daytonaProvider = okBody.providers.find(
      (item: { providerId: string }) => item.providerId === "daytona",
    );
    expect(daytonaProvider).toMatchObject({
      imageKind: "oci",
      sizeTable: {
        default: { vcpu: 1, memoryGb: 1, hourlyUsd: 0.0666 },
        sizes: {
          small: { vcpu: 2, memoryGb: 4, hourlyUsd: 0.1656 },
          medium: { vcpu: 2, memoryGb: 4, hourlyUsd: 0.1656 },
          large: { vcpu: 4, memoryGb: 8, hourlyUsd: 0.3312 },
        },
      },
    });

    // Revoking immediately rejects subsequent requests.
    await t.mutation(api.apiKeys.revokeApiKey, {
      apiKeyId: created.apiKeyId,
      ownerSecret: TEST_OWNER_SECRET,
    });
    const afterRevoke = await t.fetch("/v1/providers", {
      method: "GET",
      headers: { Authorization: `Bearer ${created.rawKey}` },
    });
    expect(afterRevoke.status).toBe(401);
  });

  it("supports POST /v1/route-preview, Idempotency-Key deduplication on POST /v1/runs, incremental ?afterSeq=, and idempotent kill", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(api.apiKeys.createApiKey, {
      name: "sdk-runner",
      ownerSecret: TEST_OWNER_SECRET,
    });
    const authHeader = { Authorization: `Bearer ${rawKey}` };

    const previewRes = await t.fetch("/v1/route-preview", {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ policy: "cheapest", expectedSeconds: 10 }),
    });
    expect(previewRes.status).toBe(200);
    const previewJson = await previewRes.json();
    expect(previewJson.providerId).toBe("instabox");

    // Submit with wait: false + Idempotency-Key twice -> must create only ONE run
    const runReqInit = {
      method: "POST",
      headers: {
        ...authHeader,
        "Content-Type": "application/json",
        "Idempotency-Key": "idem-run-abc",
      },
      body: JSON.stringify({
        command: "uname -a",
        runtime: "bash",
        wait: false,
      }),
    };
    const res1 = await t.fetch("/v1/runs", runReqInit);
    expect(res1.status).toBe(202);
    const body1 = await res1.json();
    expect(body1.deduplicated).toBe(false);

    const res2 = await t.fetch("/v1/runs", runReqInit);
    expect(res2.status).toBe(202);
    const body2 = await res2.json();
    expect(body2.deduplicated).toBe(true);
    expect(body2.runId).toBe(body1.runId);

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const recentRuns = await t.query(api.runs.listRuns, {
      limit: 10,
      ownerSecret: TEST_OWNER_SECRET,
    });
    expect(recentRuns).toHaveLength(1);
    expect(recentRuns[0].source).toBe("sdk");

    // Full log fetch then incremental afterSeq cursor fetch
    const detailFull = await t.fetch(`/v1/runs/${body1.runId}`, {
      method: "GET",
      headers: authHeader,
    });
    expect(detailFull.status).toBe(200);
    const fullJson = await detailFull.json();
    expect(fullJson.run.status).toBe("succeeded");
    expect(fullJson.logs.length).toBeGreaterThan(2);

    const detailIncremental = await t.fetch(
      `/v1/runs/${body1.runId}?afterSeq=${fullJson.nextAfterSeq}`,
      { method: "GET", headers: authHeader },
    );
    expect(detailIncremental.status).toBe(200);
    const incJson = await detailIncremental.json();
    expect(incJson.logs).toHaveLength(0);
    expect(incJson.nextAfterSeq).toBe(fullJson.nextAfterSeq);

    // Idempotent kill on already terminal run
    const killResp = await t.fetch(`/v1/runs/${body1.runId}/kill`, {
      method: "POST",
      headers: authHeader,
    });
    expect(killResp.status).toBe(200);
    const killJson = await killResp.json();
    expect(killJson.alreadyTerminal).toBe(true);
    expect(killJson.status).toBe("succeeded");

    // Not found returns clean 404 envelope
    const notFound = await t.fetch("/v1/runs/not_a_real_id", {
      method: "GET",
      headers: authHeader,
    });
    expect(notFound.status).toBe(404);
    expect((await notFound.json()).error.code).toBe("not_found");
  });

  it("validates Race sizes and allows API-key Races above the website limit", async () => {
    setProviderRegistryForTests(
      createMockProviderRegistry({ configured: ["boxd", "luxor", "instabox"] }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(api.apiKeys.createApiKey, {
      name: "sized-race-client",
      ownerSecret: TEST_OWNER_SECRET,
    });
    const headers = {
      Authorization: `Bearer ${rawKey}`,
      "Content-Type": "application/json",
    };
    const submit = (size: string, providers: string[]) =>
      t.fetch("/v1/races", {
        method: "POST",
        headers,
        body: JSON.stringify({ command: "uname -a", size, providers }),
      });

    const invalid = await submit("giant", ["boxd", "luxor"]);
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error.code).toBe("bad_request");

    const unsupported = await submit("xlarge", ["boxd", "instabox"]);
    expect(unsupported.status).toBe(422);
    expect((await unsupported.json()).error).toMatchObject({
      code: "size_unsupported",
      details: {
        size: "xlarge",
        providers: [
          { id: "boxd", sizes: ["small", "medium", "large", "xlarge"] },
          { id: "instabox", sizes: ["small", "medium", "large"] },
          { id: "luxor", sizes: ["small", "medium", "large", "xlarge"] },
        ],
      },
    });

    const accepted = await submit("xlarge", ["boxd", "luxor"]);
    expect(accepted.status).toBe(202);
    const { raceId } = await accepted.json();
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    const response = await t.fetch(`/v1/races/${raceId}`, { headers });
    expect(response.status).toBe(200);
    const detail = await response.json();
    expect(detail.race.size).toBe("xlarge");
    expect(detail.lanes.map((lane: { run: unknown }) => lane.run)).toEqual([
      expect.objectContaining({
        size: "xlarge",
        resources: { vcpu: 8, memoryGb: 32 },
      }),
      expect.objectContaining({
        size: "xlarge",
        resources: { vcpu: 8, memoryGb: 16 },
      }),
    ]);
  });

  it("supports POST /v1/races with Idempotency-Key deduplication, GET /v1/races/:id, and uniform error envelopes", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(api.apiKeys.createApiKey, {
      name: "race-client",
      ownerSecret: TEST_OWNER_SECRET,
    });
    const authHeader = { Authorization: `Bearer ${rawKey}` };

    const raceReq = {
      method: "POST",
      headers: {
        ...authHeader,
        "Content-Type": "application/json",
        "Idempotency-Key": "idem-race-1",
      },
      body: JSON.stringify({
        command: "uname -a",
        runtime: "bash",
        providers: ["blaxel", "instabox"],
      }),
    };

    const r1 = await t.fetch("/v1/races", raceReq);
    expect(r1.status).toBe(202);
    const r1Body = await r1.json();
    expect(r1Body.deduplicated).toBe(false);

    const r2 = await t.fetch("/v1/races", raceReq);
    expect(r2.status).toBe(202);
    const r2Body = await r2.json();
    expect(r2Body.deduplicated).toBe(true);
    expect(r2Body.raceId).toBe(r1Body.raceId);

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const raceDetailRes = await t.fetch(`/v1/races/${r1Body.raceId}`, {
      method: "GET",
      headers: authHeader,
    });
    expect(raceDetailRes.status).toBe(200);
    const raceDetail = await raceDetailRes.json();
    expect(raceDetail.status).toBe("completed");
    expect(raceDetail.lanes).toHaveLength(2);
    expect(raceDetail.cheapestProviderId).toBe("instabox");

    // Uniform 400 error on empty command
    const badReq = await t.fetch("/v1/runs", {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ command: "   " }),
    });
    expect(badReq.status).toBe(400);
    expect((await badReq.json()).error.code).toBe("bad_request");

    // Uniform 429 error when pinned real provider hits tripped daily budget
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["daytona", "blaxel", "instabox"],
      }),
    );
    await t.mutation(internal.providers.seedProviders, {});
    await t.mutation(internal.guardrails.internalRecordSpend, {
      costUsd: 2.05,
      dayKey: getUtcDayKey(Date.now()),
    });

    const budgetResp = await t.fetch("/v1/runs", {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ command: "uname -a", provider: "daytona" }),
    });
    expect(budgetResp.status).toBe(429);
    const budgetJson = await budgetResp.json();
    expect(budgetJson.error.code).toBe("budget_exceeded");
    expect(budgetJson.error.retryable).toBe(false);
    expect(budgetJson.error.details.retryAfterMs).toBeGreaterThan(0);

    // Malformed percent encoding returns clean 400 JSON with CORS headers instead of 500
    const badEscapeRun = await t.fetch("/v1/runs/%E0%A4%A", {
      method: "GET",
      headers: authHeader,
    });
    expect(badEscapeRun.status).toBe(400);
    expect(badEscapeRun.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect((await badEscapeRun.json()).error.code).toBe("bad_request");

    // Accepts instabox and boxd as valid ProviderIds in /v1/route-preview
    const instaboxPreview = await t.fetch("/v1/route-preview", {
      method: "POST",
      headers: { ...authHeader, "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "instabox" }),
    });
    expect(instaboxPreview.status).toBe(200);
    expect((await instaboxPreview.json()).strategy).toBe("pinned");
  });

  it("creates a BYOK Session pinned to Smol Machines", async () => {
    let receivedCreds: ProviderCredentials | undefined;
    const registry = createMockProviderRegistry({
      mockOptions: {
        smolmachines: {
          configured: true,
          onCreateCreds: (creds) => {
            receivedCreds = creds;
          },
        },
      },
    });
    const createSmol = registry.smolmachines.createSessionSandbox!.bind(
      registry.smolmachines,
    );
    const start = Date.now();
    const maxTtl = getSessionMaxTtlSeconds();
    registry.smolmachines.createSessionSandbox = async (spec, creds) => {
      expect(spec.maxTtlSeconds).toBe(maxTtl);
      // The machine TTL starts before Kubik marks the Session ready.
      vi.setSystemTime(start + 4_000);
      const handle = await createSmol(spec, creds);
      // The adapter reports the machine's fixed lifetime, anchored to the
      // pre-request clock, as the Session's hard deadline.
      return { ...handle, hardDeadlineAt: start + maxTtl * 1000 };
    };
    const connectSmol = registry.smolmachines.connectSessionSandbox!.bind(
      registry.smolmachines,
    );
    registry.smolmachines.connectSessionSandbox = async (ref, creds) => ({
      ...(await connectSmol(ref, creds)),
      renewTtl: async () => ({ providerRenewed: false }),
    });
    setProviderRegistryForTests(registry);
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "smol-session",
      scopes: ["sessions"],
    });
    const headers = {
      Authorization: `Bearer ${rawKey}`,
      "Content-Type": "application/json",
      "X-Kubik-Smolmachines-Key": "caller-key",
    };
    const response = await t.fetch("/v1/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "smolmachines", ttlSeconds: maxTtl }),
    });
    expect(response.status).toBe(201);
    const created = await response.json();
    const deadline = start + maxTtl * 1000;
    expect(created).toMatchObject({
      session: {
        selectedProvider: "smolmachines",
        status: "ready",
        ttlDeadlineAt: deadline,
      },
    });
    expect(receivedCreds).toMatchObject({ smolmachinesApiKey: "caller-key" });

    const renew = () =>
      t.fetch(`/v1/sessions/${created.session._id}/renew`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ttlSeconds: 600 }),
      });
    vi.setSystemTime(deadline - 5_000);
    const renewed = await renew();
    expect(renewed.status).toBe(200);
    expect(await renewed.json()).toMatchObject({
      ttlDeadlineAt: deadline,
      ttlSeconds: 5,
      providerRenewed: false,
    });
    vi.setSystemTime(deadline);
    expect((await renew()).status).toBe(409);
  });

  it.each(["ports", "background"] as const)(
    "places a hosted Session that requires %s on Smol Machines",
    async (capability) => {
      setProviderRegistryForTests(
        createMockProviderRegistry({
          mockOptions: {
            smolmachines: { configured: true },
            daytona: { configured: true },
          },
        }),
      );
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      await t.run(async (ctx) => {
        const policy = await ctx.db.query("routingPolicies").first();
        await ctx.db.patch("routingPolicies", policy!._id, {
          strategy: "failover_chain",
          chain: ["smolmachines", "daytona"],
        });
      });
      const { rawKey } = await t.mutation(
        internal.apiKeys.internalCreateApiKey,
        { name: "smol-capabilities", scopes: ["sessions"] },
      );
      const plan = await t.fetch("/v1/plan", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawKey}`,
          "Content-Type": "application/json",
          "X-Kubik-Smolmachines-Key": "caller-key",
        },
        body: JSON.stringify({ kind: "session", require: [capability] }),
      });
      expect(await plan.json()).toMatchObject({
        ok: true,
        placement: { providerId: "smolmachines" },
      });
    },
  );

  it("reads X-Kubik-Luxor-Key into session-only credentials and adds luxor to the BYOK provider list", async () => {
    let receivedCreds: ProviderCredentials | undefined;
    setProviderRegistryForTests(
      createMockProviderRegistry({
        mockOptions: {
          luxor: {
            configured: (creds) => Boolean(creds?.luxorApiKey),
            onCreateCreds: (creds) => {
              receivedCreds = creds;
            },
          },
        },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(api.apiKeys.createApiKey, {
      name: "luxor-byok-client",
      ownerSecret: TEST_OWNER_SECRET,
    });

    const preflight = await t.fetch("/v1/sessions", { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain(
      "X-Kubik-Luxor-Key",
    );

    const res = await t.fetch("/v1/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rawKey}`,
        "Content-Type": "application/json",
        "X-Kubik-Luxor-Key": "lx_hdr_123",
      },
      body: JSON.stringify({ provider: "luxor", ttlSeconds: 300 }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.session.isByok).toBe(true);
    expect(body.session.selectedProvider).toBe("luxor");
    expect(body.session.status).toBe("ready");
    expect(receivedCreds).toMatchObject({
      luxorApiKey: "lx_hdr_123",
      byokOnly: true,
    });
    expect(receivedCreds?.daytonaApiKey).toBeUndefined();
    expect(JSON.stringify(body)).not.toContain("lx_hdr_123");
  });

  it("routes a Session to Modal with both BYOK headers and passes the optional environment", async () => {
    const onCreateCreds = vi.fn();
    setProviderRegistryForTests(
      createMockProviderRegistry({
        mockOptions: {
          modal: {
            configured: (creds) =>
              Boolean(creds?.modalTokenId && creds.modalTokenSecret),
            onCreateCreds,
          },
        },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(api.apiKeys.createApiKey, {
      name: "modal-byok-client",
      ownerSecret: TEST_OWNER_SECRET,
    });

    const options = await t.fetch("/v1/sessions", { method: "OPTIONS" });
    expect(options.status).toBe(204);
    expect(
      options.headers.get("Access-Control-Allow-Headers")?.split(", "),
    ).toEqual(
      expect.arrayContaining([
        "X-Kubik-Modal-Token-Id",
        "X-Kubik-Modal-Token-Secret",
        "X-Kubik-Modal-Environment",
      ]),
    );
    const headers = {
      Authorization: `Bearer ${rawKey}`,
      "Content-Type": "application/json",
      "X-Kubik-Modal-Token-Id": "caller-id",
      "X-Kubik-Modal-Token-Secret": "caller-secret",
      "X-Kubik-Modal-Environment": "dev",
    };

    const plan = await t.fetch("/v1/plan", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "session", provider: "modal" }),
    });
    expect(plan.status).toBe(200);
    expect(await plan.json()).toMatchObject({
      ok: true,
      placement: { providerId: "modal" },
    });

    const res = await t.fetch("/v1/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "modal", ttlSeconds: 300 }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.session).toMatchObject({
      isByok: true,
      selectedProvider: "modal",
      status: "ready",
    });
    expect(onCreateCreds).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        modalTokenId: "caller-id",
        modalTokenSecret: "caller-secret",
        modalEnvironment: "dev",
        byokOnly: true,
      }),
    );
    expect(JSON.stringify(body)).not.toMatch(/caller-id|caller-secret/);
  });

  it("rejects incomplete Modal BYOK with 400 before using any Provider credentials", async () => {
    const onCreateCreds = vi.fn();
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["modal", "daytona"],
        mockOptions: { modal: { onCreateCreds }, daytona: { onCreateCreds } },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "partial-modal-client",
      scopes: ["runs", "sessions"],
    });
    const partialHeaders: Record<string, string>[] = [
      { "X-Kubik-Modal-Token-Id": "caller-id" },
      {
        "X-Kubik-Modal-Token-Secret": "caller-secret",
        "X-Kubik-Modal-Token-Id": " ",
      },
      { "X-Kubik-Modal-Environment": "dev" },
    ];

    for (const path of ["/v1/sessions", "/v1/plan", "/v1/runs", "/v1/races"]) {
      for (const partial of partialHeaders) {
        const res = await t.fetch(path, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${rawKey}`,
            "Content-Type": "application/json",
            "X-Kubik-Daytona-Key": "other-byok-key",
            ...partial,
          },
          body: JSON.stringify({
            kind: "session",
            provider: "modal",
            providers: ["modal", "daytona"],
            command: "true",
          }),
        });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({
          error: {
            code: "bad_request",
            message: expect.stringContaining("Modal BYOK requires both"),
          },
        });
      }
    }
    expect(onCreateCreds).not.toHaveBeenCalled();
  });

  it("routes a Session to Vercel with all three BYOK headers", async () => {
    const onCreateCreds = vi.fn();
    setProviderRegistryForTests(
      createMockProviderRegistry({
        mockOptions: {
          vercel: {
            configured: (creds) =>
              Boolean(
                creds?.vercelToken &&
                creds.vercelTeamId &&
                creds.vercelProjectId,
              ),
            onCreateCreds,
          },
        },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(api.apiKeys.createApiKey, {
      name: "vercel-byok-client",
      ownerSecret: TEST_OWNER_SECRET,
    });

    const options = await t.fetch("/v1/sessions", { method: "OPTIONS" });
    expect(options.status).toBe(204);
    expect(
      options.headers.get("Access-Control-Allow-Headers")?.split(", "),
    ).toEqual(
      expect.arrayContaining([
        "X-Kubik-Vercel-Token",
        "X-Kubik-Vercel-Team-Id",
        "X-Kubik-Vercel-Project-Id",
      ]),
    );
    const headers = {
      Authorization: `Bearer ${rawKey}`,
      "Content-Type": "application/json",
      "X-Kubik-Vercel-Token": "vcp_caller_token_0123456789abcd",
      "X-Kubik-Vercel-Team-Id": "team_caller",
      "X-Kubik-Vercel-Project-Id": "prj_caller",
    };

    const plan = await t.fetch("/v1/plan", {
      method: "POST",
      headers,
      body: JSON.stringify({ kind: "session", provider: "vercel" }),
    });
    expect(plan.status).toBe(200);
    expect(await plan.json()).toMatchObject({
      ok: true,
      placement: { providerId: "vercel" },
    });

    const res = await t.fetch("/v1/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "vercel", ttlSeconds: 300 }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.session).toMatchObject({
      isByok: true,
      selectedProvider: "vercel",
      status: "ready",
    });
    expect(onCreateCreds).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        vercelToken: "vcp_caller_token_0123456789abcd",
        vercelTeamId: "team_caller",
        vercelProjectId: "prj_caller",
        byokOnly: true,
      }),
    );
    expect(JSON.stringify(body)).not.toMatch(
      /vcp_caller_token_0123456789abcd|team_caller|prj_caller/,
    );
  });

  it("routes a Session to Fly Sprites with the single BYOK header", async () => {
    const onCreateCreds = vi.fn();
    setProviderRegistryForTests(
      createMockProviderRegistry({
        mockOptions: {
          sprites: {
            configured: (creds) => Boolean(creds?.spritesToken),
            onCreateCreds,
          },
        },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(api.apiKeys.createApiKey, {
      name: "sprites-byok-client",
      ownerSecret: TEST_OWNER_SECRET,
    });

    const options = await t.fetch("/v1/sessions", { method: "OPTIONS" });
    expect(
      options.headers.get("Access-Control-Allow-Headers")?.split(", "),
    ).toContain("X-Kubik-Sprites-Key");

    const res = await t.fetch("/v1/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rawKey}`,
        "Content-Type": "application/json",
        "X-Kubik-Sprites-Key": " plain-sprites-token-99 ",
      },
      body: JSON.stringify({ provider: "sprites", ttlSeconds: 300 }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.session).toMatchObject({
      isByok: true,
      selectedProvider: "sprites",
      status: "ready",
    });
    expect(onCreateCreds).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        spritesToken: "plain-sprites-token-99",
        byokOnly: true,
      }),
    );
    expect(JSON.stringify(body)).not.toContain("plain-sprites-token-99");
  });

  it("scrubs caller BYOK values from a thrown Session idempotency conflict", async () => {
    const byokKey = "plain-caller-value-778812";
    const onCreateCreds = vi.fn();
    setProviderRegistryForTests(
      createMockProviderRegistry({
        mockOptions: {
          sprites: {
            configured: (creds) => Boolean(creds?.spritesToken),
            onCreateCreds,
          },
        },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "session-conflict-redaction",
      scopes: ["sessions"],
    });
    const post = (body: object) =>
      t.fetch("/v1/sessions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawKey}`,
          "Content-Type": "application/json",
          "X-Kubik-Sprites-Key": byokKey,
          "Idempotency-Key": byokKey,
        },
        body: JSON.stringify(body),
      });
    const created = await post({ provider: "sprites" });
    expect(created.status).toBe(201);

    const conflict = await post({ provider: "sprites", size: "small" });
    expect(conflict.status).toBe(409);
    const text = await conflict.text();
    expect(text).not.toContain(byokKey);
    expect(JSON.parse(text)).toMatchObject({
      error: {
        code: "idempotency_conflict",
        message: expect.stringContaining('Idempotency key "[REDACTED]"'),
      },
    });
    expect(onCreateCreds).toHaveBeenCalledTimes(1);
  });

  it("scrubs caller BYOK values from thrown errors on GET, PUT, and POST /v1/sessions/*", async () => {
    const byokKey = "plain-caller-session-889911";
    const baseSprites = createMockProviderAdapter("sprites", {
      configured: (creds) => Boolean(creds?.spritesToken),
    }).adapter;
    const leakingError = () =>
      new ConvexError({
        code: "bad_request",
        message: `provider echoed ${byokKey}`,
      });
    setProviderRegistryForTests(
      createMockProviderRegistry({
        adapters: {
          sprites: {
            ...baseSprites,
            async connectSessionSandbox(sandboxRef, creds) {
              const handle = await baseSprites.connectSessionSandbox!(
                sandboxRef,
                creds,
              );
              return {
                ...handle,
                async readFile() {
                  throw leakingError();
                },
                async writeFile() {
                  throw leakingError();
                },
              };
            },
          },
        },
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "session-get-put-redaction",
      scopes: ["sessions"],
    });
    const headers = {
      Authorization: `Bearer ${rawKey}`,
      "X-Kubik-Sprites-Key": byokKey,
    };

    const created = await t.fetch("/v1/sessions", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "sprites" }),
    });
    expect(created.status).toBe(201);
    const createdBody = (await created.json()) as {
      session: { _id: string };
    };
    const sessionId = createdBody.session._id;

    const getRes = await t.fetch(
      `/v1/sessions/${sessionId}/files?path=/tmp/test.txt`,
      { method: "GET", headers },
    );
    expect(getRes.status).toBe(400);
    const getText = await getRes.text();
    expect(getText).not.toContain(byokKey);
    expect(JSON.parse(getText)).toMatchObject({
      error: {
        code: "bad_request",
        message: "provider echoed [REDACTED]",
      },
    });

    const putRes = await t.fetch(
      `/v1/sessions/${sessionId}/files?path=/tmp/test.txt`,
      { method: "PUT", headers, body: "hello" },
    );
    expect(putRes.status).toBe(400);
    const putText = await putRes.text();
    expect(putText).not.toContain(byokKey);
    expect(JSON.parse(putText)).toMatchObject({
      error: {
        code: "bad_request",
        message: "provider echoed [REDACTED]",
      },
    });

    const cmdHeaders = {
      ...headers,
      "Content-Type": "application/json",
      "Idempotency-Key": byokKey,
    };
    const firstCmd = await t.fetch(`/v1/sessions/${sessionId}/commands`, {
      method: "POST",
      headers: cmdHeaders,
      body: JSON.stringify({ command: "echo one" }),
    });
    expect(firstCmd.status).toBe(202);

    const postRes = await t.fetch(`/v1/sessions/${sessionId}/commands`, {
      method: "POST",
      headers: cmdHeaders,
      body: JSON.stringify({
        command: "echo two",
        secrets: { APP_SECRET: "caller-env-secret-99" },
      }),
    });
    expect(postRes.status).toBe(409);
    const postText = await postRes.text();
    expect(postText).not.toContain(byokKey);
    expect(JSON.parse(postText)).toMatchObject({
      error: {
        code: "idempotency_conflict",
        message: expect.stringContaining("[REDACTED]"),
      },
    });
  });

  it("uses the request's boat.dev key and rejects a shared Boat Session when no shared key is configured", async () => {
    const onCreateCreds = vi.fn();
    setProviderRegistryForTests(
      createMockProviderRegistry({
        mockOptions: {
          boat: {
            configured: (creds) => Boolean(creds?.boatApiKey),
            onCreateCreds,
          },
        },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "boat-byok-client",
      scopes: ["sessions"],
    });
    const headers = {
      Authorization: `Bearer ${rawKey}`,
      "Content-Type": "application/json",
    };
    const body = JSON.stringify({ provider: "boat", ttlSeconds: 300 });
    const options = await t.fetch("/v1/sessions", { method: "OPTIONS" });
    expect(options.headers.get("Access-Control-Allow-Headers")).toContain(
      "X-Kubik-Boat-Key",
    );
    const shared = await t.fetch("/v1/sessions", {
      method: "POST",
      headers,
      body,
    });
    expect(shared.status).toBe(422);
    expect(onCreateCreds).not.toHaveBeenCalled();

    const result = await t.fetch("/v1/sessions", {
      method: "POST",
      headers: { ...headers, "X-Kubik-Boat-Key": " plain-boat-test-key " },
      body,
    });
    expect(result.status).toBe(201);
    const payload = await result.json();
    expect(payload.session).toMatchObject({
      isByok: true,
      selectedProvider: "boat",
      status: "ready",
    });
    expect(onCreateCreds).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        boatApiKey: "plain-boat-test-key",
        byokOnly: true,
      }),
    );
    expect(JSON.stringify(payload)).not.toContain("plain-boat-test-key");
  });

  it("routes a Session to Archil with the key and region BYOK headers", async () => {
    const onCreateCreds = vi.fn();
    setProviderRegistryForTests(
      createMockProviderRegistry({
        mockOptions: {
          archil: {
            configured: (creds) =>
              Boolean(creds?.archilApiKey && creds.archilRegion),
            onCreateCreds,
          },
        },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(api.apiKeys.createApiKey, {
      name: "archil-byok-client",
      ownerSecret: TEST_OWNER_SECRET,
    });

    const options = await t.fetch("/v1/sessions", { method: "OPTIONS" });
    expect(
      options.headers.get("Access-Control-Allow-Headers")?.split(", "),
    ).toEqual(
      expect.arrayContaining(["X-Kubik-Archil-Key", "X-Kubik-Archil-Region"]),
    );

    const res = await t.fetch("/v1/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rawKey}`,
        "Content-Type": "application/json",
        "X-Kubik-Archil-Key": " plain-archil-key-99 ",
        "X-Kubik-Archil-Region": "aws-us-west-2",
      },
      body: JSON.stringify({ provider: "archil", ttlSeconds: 300 }),
    });
    expect(res.status).toBe(201);
    const body = await res.json();
    expect(body.session).toMatchObject({
      isByok: true,
      selectedProvider: "archil",
      status: "ready",
    });
    expect(onCreateCreds).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        archilApiKey: "plain-archil-key-99",
        archilRegion: "aws-us-west-2",
        byokOnly: true,
      }),
    );
    expect(JSON.stringify(body)).not.toContain("plain-archil-key-99");
  });

  it("rejects incomplete Archil BYOK with 400 before using any Provider credentials", async () => {
    const onCreateCreds = vi.fn();
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["archil", "daytona"],
        mockOptions: { archil: { onCreateCreds }, daytona: { onCreateCreds } },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "partial-archil-client",
      scopes: ["runs", "sessions"],
    });
    const partialHeaders: Record<string, string>[] = [
      { "X-Kubik-Archil-Key": "key-abcdefghij0123456789abcdefghij01" },
      { "X-Kubik-Archil-Region": "aws-us-east-1" },
      {
        "X-Kubik-Archil-Key": " ",
        "X-Kubik-Archil-Region": "aws-us-east-1",
      },
    ];

    for (const path of ["/v1/sessions", "/v1/plan", "/v1/runs", "/v1/races"]) {
      for (const partial of partialHeaders) {
        const res = await t.fetch(path, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${rawKey}`,
            "Content-Type": "application/json",
            "X-Kubik-Daytona-Key": "other-byok-key",
            ...partial,
          },
          body: JSON.stringify({
            kind: "session",
            provider: "archil",
            providers: ["archil", "daytona"],
            command: "true",
          }),
        });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({
          error: {
            code: "bad_request",
            message: expect.stringContaining("Archil BYOK requires"),
          },
        });
      }
    }
    expect(onCreateCreds).not.toHaveBeenCalled();
  });

  it("rejects incomplete Vercel BYOK with 400 before using any Provider credentials", async () => {
    const onCreateCreds = vi.fn();
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["vercel", "daytona"],
        mockOptions: { vercel: { onCreateCreds }, daytona: { onCreateCreds } },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "partial-vercel-client",
      scopes: ["runs", "sessions"],
    });
    const partialHeaders: Record<string, string>[] = [
      { "X-Kubik-Vercel-Token": "vcp_caller_token_0123456789abcd" },
      {
        "X-Kubik-Vercel-Token": " ",
        "X-Kubik-Vercel-Team-Id": "team_caller",
      },
      { "X-Kubik-Vercel-Project-Id": "prj_caller" },
      {
        "X-Kubik-Vercel-Token": "vcp_caller_token_0123456789abcd",
        "X-Kubik-Vercel-Team-Id": "team_caller",
      },
    ];

    for (const path of ["/v1/sessions", "/v1/plan", "/v1/runs", "/v1/races"]) {
      for (const partial of partialHeaders) {
        const res = await t.fetch(path, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${rawKey}`,
            "Content-Type": "application/json",
            "X-Kubik-Daytona-Key": "other-byok-key",
            ...partial,
          },
          body: JSON.stringify({
            kind: "session",
            provider: "vercel",
            providers: ["vercel", "daytona"],
            command: "true",
          }),
        });
        expect(res.status).toBe(400);
        expect(await res.json()).toMatchObject({
          error: {
            code: "bad_request",
            message: expect.stringContaining("Vercel BYOK requires"),
          },
        });
      }
    }
    expect(onCreateCreds).not.toHaveBeenCalled();
  });

  it.each([
    [
      '{"modalTokenId":"raw-id","modalTokenSecret":"raw-secret"}',
      /raw-id|raw-secret/,
    ],
    [
      "X-Kubik-Modal-Token-Id: raw-id X-Kubik-Modal-Token-Secret: raw-secret",
      /raw-id|raw-secret/,
    ],
    [
      "ak-ABCDEFGHIJKLMNOPQRSTUV as-abcdefghijklmnopqrstuv as-needed",
      /ABCDEFGHIJKLMNOPQRSTUV|abcdefghijklmnopqrstuv/,
    ],
    [
      "https://p.example/?_modal_connect_token=raw-preview-token",
      /raw-preview-token/,
    ],
    ['{"vercelToken":"vercel-plain-token-99"}', /vercel-plain-token-99/],
    ['{"spritesToken":"plain-secret-99"}', /plain-secret-99/],
    ['{"smolmachinesApiKey":"plain-smol-secret"}', /plain-smol-secret/],
    ["X-Kubik-Smolmachines-Key: plain-smol-header", /plain-smol-header/],
    ["smk_" + "a".repeat(32), new RegExp("smk_" + "a".repeat(32))],
    ["https://p8080-secret.apps.smolmachines.com/", /p8080-secret/],
    // No `key-` prefix, so only the field and header rules can catch these.
    ['{"archilApiKey":"plain-secret-99"}', /plain-secret-99/],
    ["X-Kubik-Archil-Key: plain-header-99", /plain-header-99/],
    ["key-abcdefghij0123456789abcdefghij01", /abcdefghij0123456789/],
    ["fm2_abcdefghij0123456789+/=", /abcdefghij0123456789/],
    ["FlyV1 opaque-fly-macaroon-99", /opaque-fly-macaroon-99/],
    ["X-Kubik-Sprites-Key: plain-header-99", /plain-header-99/],
    [
      "X-Kubik-Vercel-Token: vcp_shorttok0123456789abcd",
      /shorttok0123456789abcd/,
    ],
  ])(
    "scrubs BYOK credentials from rejected HTTP input %s",
    async (provider, secret) => {
      const t = createKubikConvexTest();
      const { rawKey } = await t.mutation(api.apiKeys.createApiKey, {
        name: "modal-redaction-client",
        ownerSecret: TEST_OWNER_SECRET,
      });
      const res = await t.fetch("/v1/route-preview", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ provider }),
      });
      expect(res.status).toBe(400);
      const { error } = await res.json();
      expect(error.message).not.toMatch(secret);
      expect(error.message).toContain("[REDACTED]");
      if (provider.includes("as-needed"))
        expect(error.message).toContain("as-needed");
    },
  );

  it("returns a clear setup error for a malformed X-Kubik-Luxor-Key and redacts luxor keys from HTTP error payloads", async () => {
    mutableEnv.LUXOR_API_KEY = "lx_shared_env_key";
    const factoryCalls: ResolvedLuxorCredentials[] = [];
    const luxorAdapter = createLuxorAdapter((creds) => {
      factoryCalls.push(creds);
      const err = new Error(
        `InvalidAuthTokenError from Luxor for {"luxorApiKey":"${creds.apiKey}"} and lx_a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v tk_abcdefghij0123456789abcdefghij tk_size lx_session_1`,
      );
      err.name = "InvalidAuthTokenError";
      throw err;
    });
    setProviderRegistryForTests(
      createMockProviderRegistry({
        adapters: { luxor: luxorAdapter },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(api.apiKeys.createApiKey, {
      name: "luxor-bad-key-client",
      ownerSecret: TEST_OWNER_SECRET,
    });

    const res = await t.fetch("/v1/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rawKey}`,
        "Content-Type": "application/json",
        "X-Kubik-Luxor-Key": "bogus-key",
      },
      body: JSON.stringify({ provider: "luxor", ttlSeconds: 300 }),
    });
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body.error.code).toBe("provider_setup_error");
    expect(body.error.message).toContain("InvalidAuthTokenError");
    expect(JSON.stringify(body)).not.toContain("bogus-key");
    expect(JSON.stringify(body)).not.toContain("lx_shared_env_key");
    expect(JSON.stringify(body)).not.toContain(
      "lx_a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v",
    );
    expect(JSON.stringify(body)).not.toContain(
      "tk_abcdefghij0123456789abcdefghij",
    );
    expect(JSON.stringify(body)).toContain("[REDACTED]");
    expect(body.error.message).toContain("tk_size");
    expect(body.error.message).toContain("lx_session_1");
    expect(factoryCalls).toEqual([{ apiKey: "bogus-key", isByok: true }]);
  });

  it("redacts the shared Nebius key by exact value from HTTP error payloads", async () => {
    const nebiusKey = "nebius-http-fake-key-778899aabbcc";
    const originalNebiusKey = mutableEnv.NEBIUS_API_KEY;
    mutableEnv.NEBIUS_API_KEY = nebiusKey;
    try {
      const luxorAdapter = createLuxorAdapter(() => {
        const err = new Error(`Upstream echoed ${nebiusKey} back`);
        err.name = "InvalidAuthTokenError";
        throw err;
      });
      setProviderRegistryForTests(
        createMockProviderRegistry({ adapters: { luxor: luxorAdapter } }),
      );
      const t = createKubikConvexTest();
      await t.mutation(internal.providers.seedProviders, {});
      const { rawKey } = await t.mutation(api.apiKeys.createApiKey, {
        name: "nebius-redaction-client",
        ownerSecret: TEST_OWNER_SECRET,
      });

      const res = await t.fetch("/v1/sessions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawKey}`,
          "Content-Type": "application/json",
          "X-Kubik-Luxor-Key": "bogus-key",
        },
        body: JSON.stringify({ provider: "luxor", ttlSeconds: 300 }),
      });
      const body = await res.json();
      expect(body.error.message).toContain("Upstream echoed [REDACTED] back");
      expect(JSON.stringify(body)).not.toContain(nebiusKey);
    } finally {
      if (originalNebiusKey === undefined) {
        delete mutableEnv.NEBIUS_API_KEY;
      } else {
        mutableEnv.NEBIUS_API_KEY = originalNebiusKey;
      }
    }
  });

  it("supports sized Runs and Route Preview over HTTP, validates unknown sizes, returns 422 size_unsupported and 409 idempotency_conflict, and allows xlarge for API keys", async () => {
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["blaxel", "instabox"],
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(api.apiKeys.createApiKey, {
      name: "sized-http-client",
      ownerSecret: TEST_OWNER_SECRET,
    });
    const authHeaders = {
      Authorization: `Bearer ${rawKey}`,
      "Content-Type": "application/json",
    };

    // 400 on unknown size for both /v1/route-preview and /v1/runs
    const badPreviewSize = await t.fetch("/v1/route-preview", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ size: "giant" }),
    });
    expect(badPreviewSize.status).toBe(400);
    expect((await badPreviewSize.json()).error.code).toBe("bad_request");

    const badRunSize = await t.fetch("/v1/runs", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ command: "uname -a", size: "mega", wait: false }),
    });
    expect(badRunSize.status).toBe(400);
    expect((await badRunSize.json()).error.code).toBe("bad_request");

    // Route Preview with size filters out blaxel and returns instabox's large resources & price
    const largePreviewRes = await t.fetch("/v1/route-preview", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        size: "large",
        policy: "fastest",
        expectedSeconds: 3600,
      }),
    });
    expect(largePreviewRes.status).toBe(200);
    const largePreview = await largePreviewRes.json();
    expect(largePreview.providerId).toBe("instabox");
    expect(largePreview.size).toBe("large");
    expect(largePreview.resources).toEqual({ vcpu: 4, memoryGb: 8 });
    expect(largePreview.estimatedCostUsd).toBe(0.034);
    expect(largePreview.candidates).toEqual([
      expect.objectContaining({
        providerId: "instabox",
        resources: { vcpu: 4, memoryGb: 8 },
      }),
    ]);

    // 422 size_unsupported (unpinned) when no configured provider supports xlarge
    const unpinnedUnsupported = await t.fetch("/v1/runs", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        command: "uname -a",
        size: "xlarge",
        wait: false,
      }),
    });
    expect(unpinnedUnsupported.status).toBe(422);
    const unpinnedBody = await unpinnedUnsupported.json();
    expect(unpinnedBody.error).toMatchObject({
      code: "size_unsupported",
      retryable: false,
      details: {
        size: "xlarge",
        providers: [
          { id: "blaxel", sizes: ["small", "medium"] },
          { id: "instabox", sizes: ["small", "medium", "large"] },
        ],
      },
    });

    // 422 size_unsupported (pinned) when pinned provider doesn't support large
    const pinnedUnsupported = await t.fetch("/v1/runs", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        command: "uname -a",
        provider: "blaxel",
        size: "large",
        wait: false,
      }),
    });
    expect(pinnedUnsupported.status).toBe(422);
    const pinnedBody = await pinnedUnsupported.json();
    expect(pinnedBody.error).toMatchObject({
      code: "size_unsupported",
      retryable: false,
      details: {
        size: "large",
        providers: [
          { id: "blaxel", sizes: ["small", "medium"] },
          { id: "instabox", sizes: ["small", "medium", "large"] },
        ],
      },
    });

    // Sized Run accepted, stored, and returned with size & resources + idempotency conflict check
    const idemHeaders = {
      ...authHeaders,
      "Idempotency-Key": "idem-sized-run-1",
    };
    const createLarge = await t.fetch("/v1/runs", {
      method: "POST",
      headers: idemHeaders,
      body: JSON.stringify({
        command: "uname -a",
        size: "large",
        wait: false,
      }),
    });
    expect(createLarge.status).toBe(202);
    const createdLarge = await createLarge.json();
    expect(createdLarge.deduplicated).toBe(false);

    // Same key + same size deduplicates
    const retrySameSize = await t.fetch("/v1/runs", {
      method: "POST",
      headers: idemHeaders,
      body: JSON.stringify({
        command: "uname -a",
        size: "large",
        wait: false,
      }),
    });
    expect(retrySameSize.status).toBe(202);
    const retrySameBody = await retrySameSize.json();
    expect(retrySameBody.deduplicated).toBe(true);
    expect(retrySameBody.runId).toBe(createdLarge.runId);

    // Same key + different size returns 409 idempotency_conflict
    const conflictDifferentSize = await t.fetch("/v1/runs", {
      method: "POST",
      headers: idemHeaders,
      body: JSON.stringify({
        command: "uname -a",
        size: "small",
        wait: false,
      }),
    });
    expect(conflictDifferentSize.status).toBe(409);
    expect((await conflictDifferentSize.json()).error.code).toBe(
      "idempotency_conflict",
    );

    // Same key + omitted size when stored run had size returns 409 idempotency_conflict
    const conflictOmittedSize = await t.fetch("/v1/runs", {
      method: "POST",
      headers: idemHeaders,
      body: JSON.stringify({
        command: "uname -a",
        wait: false,
      }),
    });
    expect(conflictOmittedSize.status).toBe(409);
    expect((await conflictOmittedSize.json()).error.code).toBe(
      "idempotency_conflict",
    );

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const detailRes = await t.fetch(`/v1/runs/${createdLarge.runId}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${rawKey}` },
    });
    expect(detailRes.status).toBe(200);
    const detail = await detailRes.json();
    expect(detail.run.status).toBe("succeeded");
    expect(detail.run.size).toBe("large");
    expect(detail.run.resources).toEqual({ vcpu: 4, memoryGb: 8 });
    expect(detail.attempts[0].resources).toEqual({ vcpu: 4, memoryGb: 8 });

    // Unsized idempotent run + retry with size -> 409 idempotency_conflict
    const unsizedIdemHeaders = {
      ...authHeaders,
      "Idempotency-Key": "idem-unsized-run-1",
    };
    const createUnsized = await t.fetch("/v1/runs", {
      method: "POST",
      headers: unsizedIdemHeaders,
      body: JSON.stringify({ command: "uname -a", wait: false }),
    });
    expect(createUnsized.status).toBe(202);
    const conflictAddedSize = await t.fetch("/v1/runs", {
      method: "POST",
      headers: unsizedIdemHeaders,
      body: JSON.stringify({ command: "uname -a", size: "small", wait: false }),
    });
    expect(conflictAddedSize.status).toBe(409);
    expect((await conflictAddedSize.json()).error.code).toBe(
      "idempotency_conflict",
    );
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    // API-key Runs and Route Preview accept xlarge (no size_requires_byok)
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["boxd", "luxor"],
      }),
    );
    await t.mutation(internal.providers.seedProviders, {});

    const xlargePreviewRes = await t.fetch("/v1/route-preview", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        size: "xlarge",
        policy: "cheapest",
        expectedSeconds: 3600,
      }),
    });
    expect(xlargePreviewRes.status).toBe(200);
    const xlargePreview = await xlargePreviewRes.json();
    expect(xlargePreview.providerId).toBe("luxor");
    expect(xlargePreview.size).toBe("xlarge");
    expect(xlargePreview.resources).toEqual({ vcpu: 8, memoryGb: 16 });
    expect(xlargePreview.estimatedCostUsd).toBe(0.6624);

    const xlargeRunRes = await t.fetch("/v1/runs", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        command: "uname -a",
        policy: "cheapest",
        size: "xlarge",
        wait: false,
      }),
    });
    expect(xlargeRunRes.status).toBe(202);
    const xlargeCreated = await xlargeRunRes.json();
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const xlargeDetailRes = await t.fetch(`/v1/runs/${xlargeCreated.runId}`, {
      method: "GET",
      headers: { Authorization: `Bearer ${rawKey}` },
    });
    expect(xlargeDetailRes.status).toBe(200);
    const xlargeDetail = await xlargeDetailRes.json();
    expect(xlargeDetail.run.status).toBe("succeeded");
    expect(xlargeDetail.run.selectedProvider).toBe("luxor");
    expect(xlargeDetail.run.size).toBe("xlarge");
    expect(xlargeDetail.run.resources).toEqual({ vcpu: 8, memoryGb: 16 });
    expect(xlargeDetail.attempts[0].resources).toEqual({
      vcpu: 8,
      memoryGb: 16,
    });
  });

  it("supports POST /v1/plan and `require` on Runs and Races: validation, structured 422 capabilities_unsupported, and an unchanged Route Preview", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(api.apiKeys.createApiKey, {
      name: "plan-http-client",
      ownerSecret: TEST_OWNER_SECRET,
    });
    const authHeaders = {
      Authorization: `Bearer ${rawKey}`,
      "Content-Type": "application/json",
    };
    const post = (
      path: string,
      body: unknown,
      headers: Record<string, string> = authHeaders,
    ) =>
      t.fetch(path, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
      });

    const preflight = await t.fetch("/v1/plan", { method: "OPTIONS" });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Origin")).toBe("*");

    const unauth = await t.fetch("/v1/plan", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    expect(unauth.status).toBe(401);

    // Placeable plan: instabox is the only configured Provider with a gpu.
    const gpuPlanRes = await post("/v1/plan", { require: ["gpu"] });
    expect(gpuPlanRes.status).toBe(200);
    const gpuPlan = await gpuPlanRes.json();
    expect(gpuPlan).toMatchObject({
      ok: true,
      reason: "ok",
      kind: "run",
      placement: { providerId: "instabox" },
      fallbacks: [],
    });
    expect(gpuPlan.walk).toContainEqual(
      expect.objectContaining({
        providerId: "blaxel",
        verdict: "skipped",
        reason: "capabilities_unsupported",
      }),
    );
    expect(gpuPlan.walk).toContainEqual(
      expect.objectContaining({
        providerId: "daytona",
        verdict: "skipped",
        reason: "unconfigured",
      }),
    );

    // Unplaceable plans return 200 with ok:false and structured details.
    const noPausePlanRes = await post("/v1/plan", {
      provider: "blaxel",
      require: ["pause"],
    });
    expect(noPausePlanRes.status).toBe(200);
    expect(await noPausePlanRes.json()).toMatchObject({
      ok: false,
      reason: "capabilities_unsupported",
      strategy: "pinned",
      placement: null,
      details: { require: ["pause"] },
    });

    const sizePlan = await (await post("/v1/plan", { size: "xlarge" })).json();
    expect(sizePlan).toMatchObject({ ok: false, reason: "size_unsupported" });

    const racePlan = await (
      await post("/v1/plan", {
        kind: "race",
        providers: ["blaxel", "instabox"],
        require: ["background"],
      })
    ).json();
    expect(racePlan).toMatchObject({ ok: true, strategy: "race" });

    // An operator sessions-scoped key plans against the shared fleet.
    const operator = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "plan-operator",
    });
    const ttlPlan = await (
      await post(
        "/v1/plan",
        { kind: "session", ttlSeconds: 86_000 },
        {
          Authorization: `Bearer ${operator.rawKey}`,
          "Content-Type": "application/json",
        },
      )
    ).json();
    expect(ttlPlan).toMatchObject({ ok: false, reason: "ttl_unsupported" });

    // Malformed input is a 400.
    for (const bad of [
      { kind: "cluster" },
      { require: ["teleport"] },
      { require: "gpu" },
      { provider: "nope" },
      { policy: "random" },
      { size: "giant" },
      { kind: "race", providers: "blaxel" },
      { kind: "race", providers: ["blaxel"] },
      { kind: "race", providers: ["blaxel", "blaxel"] },
      {
        kind: "race",
        providers: ["blaxel", "instabox", "daytona", "boxd", "luxor"],
      },
      { ttlSeconds: 0 },
      { kind: "run", image: "oven/bun:1.2.21-debian" },
      { kind: "session", ttlSeconds: -1 },
    ]) {
      const res = await post("/v1/plan", bad);
      expect(res.status, JSON.stringify(bad)).toBe(400);
      expect((await res.json()).error.code).toBe("bad_request");
    }

    // BYOK headers shape Run and Session plans the same way.
    const byokHeaders = {
      ...authHeaders,
      "X-Kubik-Daytona-Key": "dt-plan-test-key",
    };
    const runUsesByok = await (
      await post("/v1/plan", { provider: "daytona" }, byokHeaders)
    ).json();
    expect(runUsesByok).toMatchObject({
      ok: true,
      kind: "run",
      placement: { providerId: "daytona" },
    });
    const sessionUsesByok = await (
      await post(
        "/v1/plan",
        { kind: "session", provider: "daytona", require: ["custom-image"] },
        byokHeaders,
      )
    ).json();
    expect(sessionUsesByok).toMatchObject({
      ok: true,
      placement: { providerId: "daytona" },
    });
    for (const kind of ["run", "session"]) {
      const incompleteByok = await post(
        "/v1/plan",
        { kind },
        { ...authHeaders, "X-Kubik-Blaxel-Key": "bl-only" },
      );
      expect(incompleteByok.status, kind).toBe(400);
      expect(await incompleteByok.json()).toMatchObject({
        error: {
          code: "bad_request",
          message: BYOK_REQUIRES_COMPLETE_PROVIDER_MESSAGE,
        },
      });
    }

    // Route Preview stays backwards compatible: same shape, ignores `require`.
    const preview = await (
      await post("/v1/route-preview", { policy: "fastest" })
    ).json();
    expect(Object.keys(preview).sort()).toEqual(
      [
        "candidates",
        "estimatedCostUsd",
        "expectedBootMs",
        "expectedTotalMs",
        "providerId",
        "providerName",
        "quickFallbackMs",
        "reason",
        "resources",
        "strategy",
      ].sort(),
    );

    // Runs: 400 on invalid `require`, 422 capabilities_unsupported otherwise.
    for (const bad of [["teleport"], "gpu", [7]]) {
      const res = await post("/v1/runs", {
        command: "echo hi",
        require: bad,
        wait: false,
      });
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe("bad_request");
    }
    const unsupportedRun = await post("/v1/runs", {
      command: "echo hi",
      provider: "blaxel",
      require: ["gpu"],
      wait: false,
    });
    expect(unsupportedRun.status).toBe(422);
    const unsupportedBody = await unsupportedRun.json();
    expect(unsupportedBody.error).toMatchObject({
      code: "capabilities_unsupported",
      retryable: false,
      details: { require: ["gpu"] },
    });
    expect(unsupportedBody.error.details.providers).toContainEqual({
      id: "blaxel",
      capabilities: ["ports", "background"],
    });
    const unpinnedUnsupported = await post("/v1/runs", {
      command: "echo hi",
      require: ["fault-injection"],
      wait: false,
    });
    expect(unpinnedUnsupported.status).toBe(422);
    expect((await unpinnedUnsupported.json()).error.code).toBe(
      "capabilities_unsupported",
    );

    const acceptedRun = await post("/v1/runs", {
      command: "echo hi",
      require: ["gpu"],
      wait: false,
    });
    expect(acceptedRun.status).toBe(202);
    const acceptedRunId = (await acceptedRun.json()).runId;
    const acceptedRunRow = await t.run(async (ctx) => {
      const id = ctx.db.normalizeId("runs", acceptedRunId);
      return id ? await ctx.db.get("runs", id) : null;
    });
    expect(acceptedRunRow?.selectedProvider).toBe("instabox");

    // Races: every lane must offer the capabilities.
    const badRace = await post("/v1/races", {
      command: "echo hi",
      providers: ["blaxel", "instabox"],
      require: ["teleport"],
    });
    expect(badRace.status).toBe(400);
    const unsupportedRace = await post("/v1/races", {
      command: "echo hi",
      providers: ["blaxel", "instabox"],
      require: ["gpu"],
    });
    expect(unsupportedRace.status).toBe(422);
    expect((await unsupportedRace.json()).error).toMatchObject({
      code: "capabilities_unsupported",
      details: { require: ["gpu"] },
    });
    const acceptedRace = await post("/v1/races", {
      command: "echo hi",
      providers: ["blaxel", "instabox"],
      require: ["ports"],
    });
    expect(acceptedRace.status).toBe(202);
  });
});

describe("Ticket 05c: stateless BYOK Runs and Run plans over HTTP", () => {
  const SMOL_KEY = "caller-owned-value-778899";
  let receivedCreds: Array<ProviderCredentials | undefined> = [];
  let sharedCreates = 0;

  /** Blaxel and InstaBox are on shared keys; Smol Machines needs the caller's key. */
  function byokRegistry(createError?: () => Error): ProviderRegistry {
    const onSharedCreate = () => {
      sharedCreates += 1;
    };
    return createMockProviderRegistry({
      mockOptions: {
        blaxel: { configured: true, onCreateSpec: onSharedCreate },
        instabox: { configured: true, onCreateSpec: onSharedCreate },
        smolmachines: {
          configured: (creds) => Boolean(creds?.smolmachinesApiKey),
          onCreateCreds: (creds) => {
            receivedCreds.push(creds);
            if (createError) throw createError();
          },
        },
      },
    });
  }

  async function setup() {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "byok-runs",
      scopes: ["runs"],
    });
    const post = (
      path: string,
      body: Record<string, unknown>,
      headers: Record<string, string> = {
        "X-Kubik-Smolmachines-Key": SMOL_KEY,
      },
    ) =>
      t.fetch(path, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawKey}`,
          "Content-Type": "application/json",
          ...headers,
        },
        body: JSON.stringify(body),
      });
    return { t, rawKey, post };
  }

  type Setup = Awaited<ReturnType<typeof setup>>;

  /** Every scheduled job and every row a Run can write. */
  async function readPersisted(t: Setup["t"]) {
    return await t.run(async (ctx) => ({
      scheduled: await ctx.db.system.query("_scheduled_functions").collect(),
      runs: await ctx.db.query("runs").collect(),
      attempts: await ctx.db.query("attempts").collect(),
      runLogs: await ctx.db.query("runLogs").collect(),
      leases: await ctx.db.query("sandboxLeases").collect(),
      idempotency: await ctx.db.query("idempotencyRecords").collect(),
      providers: await ctx.db.query("providers").collect(),
      budget: await ctx.db.query("budgetLedger").collect(),
    }));
  }

  beforeEach(() => {
    vi.useFakeTimers();
    receivedCreds = [];
    sharedCreates = 0;
    setProviderRegistryForTests(byokRegistry());
  });

  afterEach(() => {
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  it.each([
    ["pinned", { provider: "smolmachines" }],
    ["unpinned", {}],
  ])(
    "executes a %s BYOK Run in the request and persists no credential",
    async (_label, routing) => {
      const { t, post } = await setup();
      const res = await post(
        "/v1/runs",
        { command: `echo ${SMOL_KEY}`, ...routing },
        { "X-Kubik-Smolmachines-Key": SMOL_KEY, "Idempotency-Key": "byok-1" },
      );
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body).toMatchObject({
        deduplicated: false,
        run: {
          status: "succeeded",
          selectedProvider: "smolmachines",
          isByok: true,
        },
      });
      expect(body.attempts).toHaveLength(1);
      expect(receivedCreds).toEqual([
        { smolmachinesApiKey: SMOL_KEY, byokOnly: true },
      ]);
      expect(sharedCreates).toBe(0);

      const persisted = await readPersisted(t);
      expect(persisted.runs).toHaveLength(1);
      expect(
        persisted.scheduled.filter((job) => job.name.includes("executeRun")),
      ).toEqual([]);
      expect(JSON.stringify(persisted.scheduled)).not.toContain(SMOL_KEY);
      expect(JSON.stringify(persisted.runLogs)).not.toContain(SMOL_KEY);
      // The command is the caller's own text; every other row must be clean too.
      const { runs, ...rest } = persisted;
      expect(JSON.stringify(rest)).not.toContain(SMOL_KEY);
      const { command, ...runRow } = runs[0];
      expect(command).toContain("echo");
      expect(JSON.stringify(runRow)).not.toContain(SMOL_KEY);
      expect(persisted.budget).toEqual([]);
    },
  );

  it("rejects wait: false, incomplete and partial BYOK sets with 400 and creates nothing", async () => {
    const { t, post } = await setup();
    const noWait = await post("/v1/runs", { command: "echo hi", wait: false });
    expect(noWait.status).toBe(400);
    const { error } = await noWait.json();
    expect(error).toMatchObject({ code: "bad_request", retryable: false });
    expect(error.message).toContain("wait: true");
    expect(error.message).toContain("never persists BYOK credentials");

    const incomplete = await post(
      "/v1/runs",
      { command: "echo hi" },
      { "X-Kubik-Blaxel-Key": "bl-only" },
    );
    expect(incomplete.status).toBe(400);
    expect(await incomplete.json()).toMatchObject({
      error: {
        code: "bad_request",
        retryable: false,
        message: BYOK_REQUIRES_COMPLETE_PROVIDER_MESSAGE,
      },
    });
    const partial = await post(
      "/v1/runs",
      { command: "echo hi" },
      { "X-Kubik-Modal-Token-Id": "modal-id-leak-check-123456" },
    );
    expect(partial.status).toBe(400);
    const partialBody = await partial.text();
    expect(partialBody).not.toContain("modal-id-leak-check-123456");
    expect(JSON.parse(partialBody)).toMatchObject({
      error: {
        code: "bad_request",
        retryable: false,
        message:
          "Modal BYOK requires both a non-empty token ID and token secret.",
      },
    });

    const persisted = await readPersisted(t);
    expect(persisted.runs).toEqual([]);
    expect(persisted.scheduled).toEqual([]);
    expect(receivedCreds).toEqual([]);
    expect(sharedCreates).toBe(0);
  });

  it("deduplicates BYOK retries without executing again and rejects a changed BYOK mode with 409", async () => {
    const { t, post } = await setup();
    const byok = { "X-Kubik-Smolmachines-Key": SMOL_KEY };
    const submit = (key: string, headers: Record<string, string>, body = {}) =>
      post(
        "/v1/runs",
        { command: "echo hi", ...body },
        { ...headers, "Idempotency-Key": key },
      );

    const first = await (await submit("retry-1", byok)).json();
    const retry = await submit("retry-1", byok);
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({
      deduplicated: true,
      run: { _id: first.run._id, status: "succeeded" },
    });
    expect(receivedCreds).toHaveLength(1);

    const sharedRetry = await submit("retry-1", {});
    expect(sharedRetry.status).toBe(409);
    expect((await sharedRetry.json()).error.code).toBe("idempotency_conflict");

    const shared = await submit("retry-2", {}, { wait: false });
    expect(shared.status).toBe(202);
    const sharedBody = await shared.json();
    expect(Object.keys(sharedBody).sort()).toEqual([
      "deduplicated",
      "runId",
      "status",
    ]);
    const byokRetry = await submit("retry-2", byok);
    expect(byokRetry.status).toBe(409);
    expect((await byokRetry.json()).error.code).toBe("idempotency_conflict");
    expect(receivedCreds).toHaveLength(1);
    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  it("answers a retry of a BYOK Run that is still executing with its current detail", async () => {
    const { t, post } = await setup();
    const key = await t.run(
      async (ctx) => await ctx.db.query("apiKeys").first(),
    );
    const planned = await t.mutation(internal.runs.internalSubmitSdkRun, {
      apiKeyId: key!._id,
      ownerId: key!.ownerId!,
      idempotencyKey: "in-flight",
      command: "echo hi",
      runtime: "bash",
      isByok: true,
      byokProviders: ["smolmachines"],
    });
    expect(planned).toMatchObject({
      deduplicated: false,
      byokPlan: { candidateProviders: ["smolmachines"] },
    });

    const pending = post(
      "/v1/runs",
      { command: "echo hi" },
      { "X-Kubik-Smolmachines-Key": SMOL_KEY, "Idempotency-Key": "in-flight" },
    );
    // Request hashing needs real event loop turns between fake clock steps.
    let settled = false;
    void pending.finally(() => {
      settled = true;
    });
    while (!settled) {
      await new Promise((resolve) => realSetTimeout(resolve, 0));
      await vi.advanceTimersByTimeAsync(5_000);
    }
    const res = await pending;
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({
      deduplicated: true,
      run: { _id: planned.runId, status: "queued" },
    });
    expect(receivedCreds).toEqual([]);
  });

  it("redacts the caller's key from a failed Run and from error responses", async () => {
    setProviderRegistryForTests(
      byokRegistry(
        () =>
          new ProviderAdapterError(
            "smolmachines",
            "infra",
            `upstream rejected ${SMOL_KEY}`,
            503,
          ),
      ),
    );
    const { t, post } = await setup();
    const res = await post(
      "/v1/runs",
      { command: "echo hi" },
      { "X-Kubik-Smolmachines-Key": SMOL_KEY, "Idempotency-Key": SMOL_KEY },
    );
    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(SMOL_KEY);
    const body = JSON.parse(text);
    // Failover never leaves the caller's Providers for a shared key.
    expect(body.run).toMatchObject({ status: "failed", failureClass: "infra" });
    expect(body.run.errorMessage).toContain("[REDACTED]");
    expect(body.attempts).toHaveLength(1);
    expect(sharedCreates).toBe(0);

    // The conflict message echoes the Idempotency-Key, here the secret itself.
    const conflict = await post(
      "/v1/runs",
      { command: "echo hi", size: "small" },
      { "X-Kubik-Smolmachines-Key": SMOL_KEY, "Idempotency-Key": SMOL_KEY },
    );
    expect(conflict.status).toBe(409);
    const conflictText = await conflict.text();
    expect(conflictText).toContain("[REDACTED]");
    expect(conflictText).not.toContain(SMOL_KEY);

    // BYOK failures leave shared health alone.
    const { providers } = await readPersisted(t);
    expect(
      providers.find((p) => p.providerId === "smolmachines"),
    ).toMatchObject({ consecutiveInfraFailures: 0, cooldownUntil: null });
  });

  it("returns 403 when the pinned Provider is outside the caller's key set", async () => {
    const { t, post } = await setup();
    const res = await post("/v1/runs", {
      command: "echo hi",
      provider: "blaxel",
    });
    expect(res.status).toBe(403);
    expect((await res.json()).error.code).toBe("forbidden");
    expect((await readPersisted(t)).runs).toEqual([]);
    expect(sharedCreates).toBe(0);

    const plan = await (
      await post("/v1/plan", { kind: "run", provider: "blaxel" })
    ).json();
    expect(plan).toMatchObject({ ok: false, reason: "byok_required" });
    expect(plan.message).not.toContain("sessions scope");
  });

  it("unlocks xlarge and bypasses the shared daily budget, matching the Run plan", async () => {
    const { t, post } = await setup();
    const request = { command: "uname -a", size: "xlarge" };

    const shared = await post("/v1/runs", request, {});
    expect(shared.status).toBe(422);
    expect((await shared.json()).error.code).toBe("size_unsupported");
    await t.mutation(internal.guardrails.internalRecordSpend, {
      costUsd: 2.05,
      dayKey: getUtcDayKey(Date.now()),
    });
    const overBudget = await post(
      "/v1/runs",
      { command: "uname -a", provider: "blaxel" },
      {},
    );
    expect(overBudget.status).toBe(429);

    const plan = await (
      await post("/v1/plan", { kind: "run", size: "xlarge" })
    ).json();
    expect(plan).toMatchObject({
      ok: true,
      placement: {
        providerId: "smolmachines",
        resources: { vcpu: 8, memoryGb: 16 },
      },
      fallbacks: [],
    });

    const byok = await post("/v1/runs", request);
    expect(byok.status).toBe(200);
    expect(await byok.json()).toMatchObject({
      run: {
        status: "succeeded",
        selectedProvider: "smolmachines",
        size: "xlarge",
        resources: { vcpu: 8, memoryGb: 16 },
      },
    });
  });

  it("plans Runs on the caller's Providers only, and leaves shared and Race plans unchanged", async () => {
    const { post } = await setup();
    const byokPlan = await (await post("/v1/plan", { kind: "run" })).json();
    expect(byokPlan).toMatchObject({
      ok: true,
      kind: "run",
      placement: { providerId: "smolmachines" },
      fallbacks: [],
    });
    for (const providerId of ["blaxel", "instabox"]) {
      expect(byokPlan.walk).toContainEqual(
        expect.objectContaining({
          providerId,
          verdict: "skipped",
          reason: "byok_required",
        }),
      );
    }

    const sharedPlan = await (
      await post("/v1/plan", { kind: "run" }, {})
    ).json();
    expect(sharedPlan.ok).toBe(true);
    expect(["blaxel", "instabox"]).toContain(sharedPlan.placement.providerId);
    expect(sharedPlan.walk).not.toContainEqual(
      expect.objectContaining({ reason: "byok_required" }),
    );

    const racePlan = await (
      await post("/v1/plan", {
        kind: "race",
        providers: ["blaxel", "instabox"],
      })
    ).json();
    expect(racePlan).toMatchObject({ ok: true, strategy: "race" });
  });
});
