import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "./_generated/api";
import { env } from "./_generated/server";
import { getUtcDayKey } from "./guardrails";
import type {
  ProviderCredentials,
  ProviderRegistry,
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
    resetProviderRegistryForTests();
    vi.useRealTimers();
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
    expect(okBody.providers).toHaveLength(5);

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
    expect(res.status).toBe(502);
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
});
