import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { api, internal } from "./_generated/api";
import { resolveOwnerId } from "./ownership";
import type { ProviderRegistry } from "./providers/adapter";
import {
  resetProviderRegistryForTests,
  setProviderRegistryForTests,
} from "./providers/registry";
import {
  createKubikConvexTest,
  createMockProviderRegistry,
} from "./test.setup";

const SECRET_A = "workspace-owner-secret-alpha-0001";
const SECRET_B = "workspace-owner-secret-bravo-0002";

function createOwnershipTestRegistry(): ProviderRegistry {
  return createMockProviderRegistry({
    configured: ["blaxel", "instabox"],
    mockOptions: {
      daytona: {
        configured: (creds) => Boolean(creds?.daytonaApiKey),
        emittedStdoutLine: "dt-ok\n",
      },
      instabox: {
        configured: (creds) => Boolean(creds?.instaboxApiKey) || true,
      },
    },
  });
}

describe("Mode B+ Ownership, Visibility & Sandbox Isolation", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    setProviderRegistryForTests(createOwnershipTestRegistry());
  });

  afterEach(() => {
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  it("prioritizes ctx.auth.getUserIdentity over ownerSecret for future account upgrade", async () => {
    const anon = await resolveOwnerId({}, SECRET_A);
    expect(anon).toMatch(/^anon:[0-9a-f]{64}$/);
    expect(await resolveOwnerId({}, "short")).toBeNull();

    const user = await resolveOwnerId(
      {
        auth: {
          getUserIdentity: async () => ({
            subject: "user_12345",
            tokenIdentifier: "https://auth.example|user_12345",
          }),
        },
      },
      SECRET_A,
    );
    expect(user).toBe("user:https://auth.example|user_12345");

    const otherIssuerUser = await resolveOwnerId(
      {
        auth: {
          getUserIdentity: async () => ({
            subject: "user_12345",
            tokenIdentifier: "https://other-issuer.example|user_12345",
          }),
        },
      },
      SECRET_A,
    );
    expect(otherIssuerUser).toBe(
      "user:https://other-issuer.example|user_12345",
    );
    expect(otherIssuerUser).not.toBe(user);
  });

  it("isolates API keys per workspace owner, hides operator keys, and blocks cross-owner revocation", async () => {
    const t = createKubikConvexTest();

    const keyA = await t.mutation(api.apiKeys.createApiKey, {
      name: "alpha-key",
      ownerSecret: SECRET_A,
    });
    const keyB = await t.mutation(api.apiKeys.createApiKey, {
      name: "bravo-key",
      ownerSecret: SECRET_B,
    });
    const opsKey = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "ops-cli",
    });

    const listA = await t.query(api.apiKeys.listApiKeys, {
      ownerSecret: SECRET_A,
    });
    const listB = await t.query(api.apiKeys.listApiKeys, {
      ownerSecret: SECRET_B,
    });
    const listEmpty = await t.query(api.apiKeys.listApiKeys, {});

    expect(listA.map((k) => k.name)).toEqual(["alpha-key"]);
    expect(listB.map((k) => k.name)).toEqual(["bravo-key"]);
    expect(listEmpty).toEqual([]);
    expect("ownerId" in listA[0]).toBe(false);

    // User B cannot revoke User A's key or the operator CLI key
    await expect(
      t.mutation(api.apiKeys.revokeApiKey, {
        apiKeyId: keyA.apiKeyId,
        ownerSecret: SECRET_B,
      }),
    ).rejects.toThrow(/owner/i);

    await expect(
      t.mutation(api.apiKeys.revokeApiKey, {
        apiKeyId: opsKey.apiKeyId,
        ownerSecret: SECRET_B,
      }),
    ).rejects.toThrow(/owner/i);

    // User A revokes own key; operator revokes via internalRevokeApiKey
    await t.mutation(api.apiKeys.revokeApiKey, {
      apiKeyId: keyA.apiKeyId,
      ownerSecret: SECRET_A,
    });
    await t.mutation(internal.apiKeys.internalRevokeApiKey, {
      apiKeyId: opsKey.apiKeyId,
    });

    const listAAfter = await t.query(api.apiKeys.listApiKeys, {
      ownerSecret: SECRET_A,
    });
    expect(listAAfter[0].revokedAt).not.toBeNull();
    expect(
      (await t.query(api.apiKeys.listApiKeys, { ownerSecret: SECRET_B }))[0]
        .revokedAt,
    ).toBeNull();
    expect(keyB.name).toBe("bravo-key");
  });

  it("shows public UI demos read-only to strangers while locking Kill to owner only", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const runId = await t.mutation(api.runs.submitRun, {
      command: "echo public-demo",
      runtime: "bash",
      providerId: "blaxel",
      ownerSecret: SECRET_A,
    });
    const sessionId = await t.mutation(api.sessions.launchDemoSession, {
      ownerSecret: SECRET_A,
    });

    // Public feed shows both to User B as read-only (`isOwner: false`) without internal fields
    const [runsB, sessionsB] = await Promise.all([
      t.query(api.runs.listRuns, { limit: 10, ownerSecret: SECRET_B }),
      t.query(api.sessions.listSessions, { limit: 10, ownerSecret: SECRET_B }),
    ]);

    expect(runsB).toHaveLength(1);
    expect(runsB[0].visibility).toBe("public");
    expect(runsB[0].isOwner).toBe(false);
    expect("ownerId" in runsB[0]).toBe(false);
    expect("apiKeyId" in runsB[0]).toBe(false);

    expect(sessionsB).toHaveLength(1);
    expect(sessionsB[0].visibility).toBe("public");
    expect(sessionsB[0].isOwner).toBe(false);
    expect("ownerId" in sessionsB[0]).toBe(false);

    const detailB = await t.query(api.sessions.getSessionDetail, {
      sessionId,
      ownerSecret: SECRET_B,
    });
    expect(detailB?.session.isOwner).toBe(false);

    // User B cannot kill User A's active run or demo session
    await expect(
      t.mutation(api.runs.killRun, { runId, ownerSecret: SECRET_B }),
    ).rejects.toThrow(/owner/i);
    await expect(
      t.mutation(api.sessions.killSession, {
        sessionId,
        ownerSecret: SECRET_B,
      }),
    ).rejects.toThrow(/owner/i);

    // User A owns them and can kill them cleanly
    const detailA = await t.query(api.sessions.getSessionDetail, {
      sessionId,
      ownerSecret: SECRET_A,
    });
    expect(detailA?.session.isOwner).toBe(true);

    const killedRun = await t.mutation(api.runs.killRun, {
      runId,
      ownerSecret: SECRET_A,
    });
    expect(killedRun.status).toBe("killed");

    const killedSession = await t.mutation(api.sessions.killSession, {
      sessionId,
      ownerSecret: SECRET_A,
    });
    expect(killedSession.status).toBe("killed");

    await t.finishAllScheduledFunctions(vi.runAllTimers);
  });

  it("hides private BYOK/SDK/operator sandboxes from other users and blocks cross-key HTTP access with 403", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    // Private BYOK run from User A
    const byokRunId = await t.action(api.byok.executeRunWithByok, {
      command: "echo private-byok",
      runtime: "bash",
      providerId: "daytona",
      ownerSecret: SECRET_A,
      credentials: { daytonaApiKey: "dtn_private_secret" },
    });

    // Two keys with full scopes (Key A owned by User A, Key B owned by User B)
    const keyA = await t.mutation(api.apiKeys.createApiKey, {
      name: "sdk-a",
      ownerSecret: SECRET_A,
    });
    const keyB = await t.mutation(api.apiKeys.createApiKey, {
      name: "sdk-b",
      ownerSecret: SECRET_B,
    });
    const opsKey = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "ops-private",
    });

    const authA = {
      Authorization: `Bearer ${keyA.rawKey}`,
      "Content-Type": "application/json",
    };
    const authB = {
      Authorization: `Bearer ${keyB.rawKey}`,
      "Content-Type": "application/json",
    };
    const authOps = {
      Authorization: `Bearer ${opsKey.rawKey}`,
      "Content-Type": "application/json",
    };

    // Private SDK run, race, session + command under Key A
    const sdkRunRes = await t.fetch("/v1/runs", {
      method: "POST",
      headers: authA,
      body: JSON.stringify({
        command: "echo secret-sdk",
        runtime: "bash",
        wait: false,
      }),
    });
    expect(sdkRunRes.status).toBe(202);
    const { runId: sdkRunId } = (await sdkRunRes.json()) as { runId: string };

    const sdkRaceRes = await t.fetch("/v1/races", {
      method: "POST",
      headers: authA,
      body: JSON.stringify({
        command: "echo private-race",
        runtime: "bash",
        providers: ["blaxel", "instabox"],
      }),
    });
    expect(sdkRaceRes.status).toBe(202);
    const { raceId: sdkRaceId } = (await sdkRaceRes.json()) as {
      raceId: string;
    };

    const byokHeadersA = {
      ...authA,
      "X-Kubik-Instabox-Key": "ibk_owner_a_secret",
    };
    const sdkSessionRes = await t.fetch("/v1/sessions", {
      method: "POST",
      headers: byokHeadersA,
      body: JSON.stringify({ provider: "instabox", ttlSeconds: 300 }),
    });
    expect(sdkSessionRes.status).toBe(201);
    const sdkSessionBody = (await sdkSessionRes.json()) as {
      session: { _id: string; visibility: string };
    };
    const sdkSessionId = sdkSessionBody.session._id;
    expect(sdkSessionBody.session.visibility).toBe("private");
    expect("ownerId" in sdkSessionBody.session).toBe(false);
    expect("apiKeyId" in sdkSessionBody.session).toBe(false);

    const cmdRes = await t.fetch(`/v1/sessions/${sdkSessionId}/commands`, {
      method: "POST",
      headers: byokHeadersA,
      body: JSON.stringify({ command: "echo det", runtime: "bash" }),
    });
    expect(cmdRes.status).toBe(202);
    const { commandId } = (await cmdRes.json()) as { commandId: string };

    // Operator creates a session via CLI key (ownerId: "operator", private)
    const opsSessRes = await t.fetch("/v1/sessions", {
      method: "POST",
      headers: authOps,
      body: JSON.stringify({ provider: "blaxel", ttlSeconds: 300 }),
    });
    expect(opsSessRes.status).toBe(201);
    const opsSessionId = (
      (await opsSessRes.json()) as { session: { _id: string } }
    ).session._id;

    await t.finishAllScheduledFunctions(vi.runAllTimers);

    // Dashboard isolation: User B cannot see ANY private runs, races, or sessions (User A or operator)
    const [runsForB, racesForB, sessionsForB] = await Promise.all([
      t.query(api.runs.listRuns, { limit: 25, ownerSecret: SECRET_B }),
      t.query(api.races.listRaces, { limit: 25, ownerSecret: SECRET_B }),
      t.query(api.sessions.listSessions, { limit: 25, ownerSecret: SECRET_B }),
    ]);
    expect(runsForB).toEqual([]);
    expect(racesForB).toEqual([]);
    expect(sessionsForB).toEqual([]);
    expect(
      await t.query(api.runs.getRunDetail, {
        runId: byokRunId,
        ownerSecret: SECRET_B,
      }),
    ).toBeNull();
    expect(
      await t.query(api.sessions.getSessionDetail, {
        sessionId: sdkSessionId as never,
        ownerSecret: SECRET_B,
      }),
    ).toBeNull();
    expect(
      await t.query(api.sessions.getSessionDetail, {
        sessionId: opsSessionId as never,
        ownerSecret: SECRET_A,
      }),
    ).toBeNull();

    // Dashboard ownership: User A sees their own private BYOK + SDK runs, race, and SDK session
    const [runsForA, sessionsForA] = await Promise.all([
      t.query(api.runs.listRuns, { limit: 25, ownerSecret: SECRET_A }),
      t.query(api.sessions.listSessions, { limit: 25, ownerSecret: SECRET_A }),
    ]);
    expect(runsForA.some((r) => r._id === byokRunId && r.isOwner)).toBe(true);
    expect(
      runsForA.some(
        (r) =>
          String(r._id) === sdkRunId && r.visibility === "private" && r.isOwner,
      ),
    ).toBe(true);
    expect(sessionsForA.map((s) => String(s._id))).toEqual([sdkSessionId]);
    expect(sessionsForA[0].isOwner).toBe(true);

    // HTTP cross-key ownership checks -> Key B gets 403 on ALL of Key A's endpoints
    const forbiddenChecks = await Promise.all([
      t.fetch(`/v1/runs/${sdkRunId}`, { method: "GET", headers: authB }),
      t.fetch(`/v1/runs/${sdkRunId}/kill`, { method: "POST", headers: authB }),
      t.fetch(`/v1/races/${sdkRaceId}`, { method: "GET", headers: authB }),
      t.fetch(`/v1/sessions/${sdkSessionId}`, {
        method: "GET",
        headers: authB,
      }),
      t.fetch(`/v1/sessions/${sdkSessionId}/commands/${commandId}`, {
        method: "GET",
        headers: authB,
      }),
      t.fetch(`/v1/sessions/${sdkSessionId}/exec`, {
        method: "POST",
        headers: authB,
        body: JSON.stringify({ command: "id", runtime: "bash" }),
      }),
      t.fetch(`/v1/sessions/${sdkSessionId}/commands`, {
        method: "POST",
        headers: authB,
        body: JSON.stringify({ command: "id", runtime: "bash" }),
      }),
      t.fetch(`/v1/sessions/${sdkSessionId}/files?path=/workspace/a`, {
        method: "PUT",
        headers: authB,
        body: "hijack",
      }),
      t.fetch(`/v1/sessions/${sdkSessionId}/files?path=/workspace/a`, {
        method: "GET",
        headers: authB,
      }),
      t.fetch(`/v1/sessions/${sdkSessionId}/renew`, {
        method: "POST",
        headers: authB,
        body: JSON.stringify({ ttlSeconds: 600 }),
      }),
      t.fetch(`/v1/sessions/${sdkSessionId}/close`, {
        method: "POST",
        headers: authB,
      }),
      t.fetch(`/v1/sessions/${sdkSessionId}/kill`, {
        method: "POST",
        headers: authB,
      }),
    ]);

    for (const resp of forbiddenChecks) {
      expect(resp.status).toBe(403);
      const body = (await resp.json()) as { error: { code: string } };
      expect(body.error.code).toBe("forbidden");
    }

    // Operator key (Key B with same scopes as Ops or different key) still cannot access Key A's session
    const opsAccessKeyA = await t.fetch(`/v1/sessions/${sdkSessionId}`, {
      method: "GET",
      headers: authOps,
    });
    expect(opsAccessKeyA.status).toBe(403);

    // Scoped GET /v1/sessions lists only caller key's sessions
    const listHttpA = await t.fetch("/v1/sessions", {
      method: "GET",
      headers: authA,
    });
    const listHttpB = await t.fetch("/v1/sessions", {
      method: "GET",
      headers: authB,
    });
    expect(listHttpA.status).toBe(200);
    expect(listHttpB.status).toBe(200);
    const jsonHttpA = (await listHttpA.json()) as {
      sessions: Array<{ _id: string }>;
    };
    const jsonHttpB = (await listHttpB.json()) as {
      sessions: Array<{ _id: string }>;
    };
    expect(jsonHttpA.sessions.map((s) => s._id)).toEqual([sdkSessionId]);
    expect(jsonHttpB.sessions).toEqual([]);

    // Neither A nor B can kill operator session from UI, only internalKillSession works
    await expect(
      t.mutation(api.sessions.killSession, {
        sessionId: opsSessionId as never,
        ownerSecret: SECRET_A,
      }),
    ).rejects.toThrow(/owner/i);
    await t.mutation(internal.sessions.internalKillSession, {
      sessionId: opsSessionId as never,
    });
  });

  it("supports opt-in public visibility on HTTP runs/sessions and isolates workspace routing policies", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const keyA = await t.mutation(api.apiKeys.createApiKey, {
      name: "demo-showcase",
      ownerSecret: SECRET_A,
    });
    const authA = {
      Authorization: `Bearer ${keyA.rawKey}`,
      "Content-Type": "application/json",
    };

    const byokHeadersA = {
      ...authA,
      "X-Kubik-Daytona-Key": "dt_public_demo_key",
    };
    const badVis = await t.fetch("/v1/sessions", {
      method: "POST",
      headers: byokHeadersA,
      body: JSON.stringify({ provider: "daytona", visibility: "secret" }),
    });
    expect(badVis.status).toBe(400);

    const publicSessionRes = await t.fetch("/v1/sessions", {
      method: "POST",
      headers: byokHeadersA,
      body: JSON.stringify({
        provider: "daytona",
        ttlSeconds: 300,
        visibility: "public",
      }),
    });
    expect(publicSessionRes.status).toBe(201);
    const publicSessionId = (
      (await publicSessionRes.json()) as { session: { _id: string } }
    ).session._id;

    // Stranger User B sees opt-in public SDK session as read-only
    const sessionsB = await t.query(api.sessions.listSessions, {
      limit: 10,
      ownerSecret: SECRET_B,
    });
    expect(sessionsB).toHaveLength(1);
    expect(String(sessionsB[0]._id)).toBe(publicSessionId);
    expect(sessionsB[0].visibility).toBe("public");
    expect(sessionsB[0].isOwner).toBe(false);

    // Per-workspace routing policy isolation
    await t.mutation(api.routing.updateRoutingPolicy, {
      strategy: "cheapest",
      chain: ["instabox", "blaxel"],
      quickFallbackMs: 2500,
      ownerSecret: SECRET_A,
    });
    await t.mutation(api.routing.updateRoutingPolicy, {
      strategy: "fastest",
      chain: ["blaxel", "instabox"],
      quickFallbackMs: 3000,
      ownerSecret: SECRET_B,
    });

    const [policyA, policyB, previewA, previewB] = await Promise.all([
      t.query(api.routing.getRoutingPolicy, { ownerSecret: SECRET_A }),
      t.query(api.routing.getRoutingPolicy, { ownerSecret: SECRET_B }),
      t.query(api.routing.getRoutePreview, { ownerSecret: SECRET_A }),
      t.query(api.routing.getRoutePreview, { ownerSecret: SECRET_B }),
    ]);

    expect(policyA.strategy).toBe("cheapest");
    expect(policyB.strategy).toBe("fastest");
    expect(previewA.providerId).toBe("instabox");
    expect(previewB.providerId).toBe("blaxel");

    // Race policy promotion only affects caller's workspace
    const raceId = await t.mutation(api.races.submitRace, {
      command: "echo policy-race",
      runtime: "bash",
      providerIds: ["blaxel", "instabox"],
      ownerSecret: SECRET_B,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    await t.mutation(api.races.promoteRacePolicy, {
      raceId,
      strategy: "cheapest",
      ownerSecret: SECRET_B,
    });
    const policyBAfter = await t.query(api.routing.getRoutingPolicy, {
      ownerSecret: SECRET_B,
    });
    const policyAAfter = await t.query(api.routing.getRoutingPolicy, {
      ownerSecret: SECRET_A,
    });
    expect(policyBAfter.strategy).toBe("cheapest");
    expect(policyAAfter.quickFallbackMs).toBe(2500);
  });

  it("enforces requireOwnerId on write mutations, isolates providerFaults per workspace, and scopes 25-key cap per owner", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    // 1. Write-side routing/fault/cooldown/demo mutations require valid ownerSecret
    await expect(
      t.mutation(api.routing.updateRoutingPolicy, {
        strategy: "fastest",
        chain: ["blaxel", "instabox"],
        quickFallbackMs: 2000,
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "bad_request" }),
    });

    await expect(
      t.mutation(api.providers.toggleProviderFault, {
        providerId: "blaxel",
        faultMode: "forceBootError",
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "bad_request" }),
    });

    expect("resetProviderCooldown" in api.providers).toBe(false);

    await expect(
      t.mutation(api.sessions.launchDemoSession, {
        ownerSecret: "too-short",
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "bad_request" }),
    });

    const raceId = await t.mutation(api.races.submitRace, {
      command: "echo hi",
      runtime: "bash",
      providerIds: ["blaxel", "instabox"],
      ownerSecret: SECRET_A,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);
    await expect(
      t.mutation(api.races.promoteRacePolicy, {
        raceId,
        strategy: "cheapest",
      }),
    ).rejects.toMatchObject({
      data: expect.objectContaining({ code: "bad_request" }),
    });

    // 2. Per-workspace providerFaults isolation (SECRET_A fault never leaks to SECRET_B)
    await t.mutation(api.providers.toggleProviderFault, {
      providerId: "blaxel",
      faultMode: "forceBootError",
      ownerSecret: SECRET_A,
    });
    const listA = await t.query(api.providers.listProviders, {
      ownerSecret: SECRET_A,
    });
    const listB = await t.query(api.providers.listProviders, {
      ownerSecret: SECRET_B,
    });
    expect(listA.find((p) => p.providerId === "blaxel")?.faultMode).toBe(
      "forceBootError",
    );
    expect(listB.find((p) => p.providerId === "blaxel")?.faultMode).toBe(
      "none",
    );

    const runBId = await t.mutation(api.runs.submitRun, {
      command: "echo ok",
      runtime: "bash",
      providerId: "blaxel",
      ownerSecret: SECRET_B,
    });
    const runAId = await t.mutation(api.runs.submitRun, {
      command: "echo failover",
      runtime: "bash",
      ownerSecret: SECRET_A,
    });
    await t.finishAllScheduledFunctions(vi.runAllTimers);

    const detailB = await t.query(api.runs.getRunDetail, {
      runId: runBId,
      ownerSecret: SECRET_B,
    });
    const detailA = await t.query(api.runs.getRunDetail, {
      runId: runAId,
      ownerSecret: SECRET_A,
    });
    expect(detailB?.run.status).toBe("succeeded");
    expect(detailB?.run.selectedProvider).toBe("blaxel");
    expect(detailA?.run.status).toBe("succeeded");
    expect(detailA?.run.selectedProvider).toBe("instabox");
    expect(detailA?.attempts[0]?.providerId).toBe("blaxel");
    expect(detailA?.attempts[0]?.failureClass).toBe("infra");

    // 3. Per-owner 25-key cap never blocks another workspace
    const ownerIdA = (await resolveOwnerId({}, SECRET_A))!;
    await t.run(async (ctx) => {
      for (let i = 0; i < 25; i++) {
        await ctx.db.insert("apiKeys", {
          name: `key-a-${i}`,
          prefix: `kbk_a_${i}`,
          keyHash: `hash_a_${i}`,
          ownerId: ownerIdA,
          scopes: ["runs", "sessions:demo"],
          createdAt: 1_700_000_000_000 + i,
          lastUsedAt: null,
          revokedAt: null,
        });
      }
    });

    await expect(
      t.mutation(api.apiKeys.createApiKey, {
        name: "overflow-a",
        ownerSecret: SECRET_A,
      }),
    ).rejects.toThrow(/25/);

    const createdB = await t.mutation(api.apiKeys.createApiKey, {
      name: "first-b",
      ownerSecret: SECRET_B,
    });
    expect(createdB.rawKey.startsWith("kbk_")).toBe(true);
  });
});
