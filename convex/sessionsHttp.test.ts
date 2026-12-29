import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConvexError } from "convex/values";
import {
  detachedCommandSecretsFile,
  SESSION_ENV_FILE,
  SESSION_SECRET_NAMES_FILE,
} from "@kubik-dev/sdk/providers/sessionEnv";
import { api, internal } from "./_generated/api";
import {
  MAX_SESSION_TRANSFER_BYTES,
  recordRealSessionSpend,
} from "./guardrails";
import type {
  ProviderRegistry,
  SandboxProviderAdapter,
  SessionSandboxHandle,
} from "./providers/adapter";
import {
  previewUnsupportedError,
  ProviderAdapterError,
} from "./providers/adapter";
import type { Id } from "./_generated/dataModel";
import { createTarGz, extractTarGz } from "./providers/archive";
import {
  resetProviderRegistryForTests,
  setProviderRegistryForTests,
} from "./providers/registry";
import {
  createKubikConvexTest,
  createMockProviderAdapter,
  createMockProviderRegistry,
} from "./test.setup";

async function insertPreviewSession(
  t: ReturnType<typeof createKubikConvexTest>,
  args: {
    apiKeyId: Id<"apiKeys">;
    isByok?: boolean;
    status?: "ready" | "booting";
    provider?: "boxd" | "daytona";
  },
) {
  const now = Date.now();
  return await t.run((ctx) =>
    ctx.db.insert("sessions", {
      source: "sdk",
      ownerId: "operator",
      apiKeyId: args.apiKeyId,
      visibility: "private",
      status: args.status ?? "ready",
      policyUsed: "pinned",
      pinnedProvider: args.provider ?? "boxd",
      selectedProvider: args.provider ?? "boxd",
      isByok: args.isByok ?? false,
      sandboxRef: "preview-session-ref",
      bootMs: 1,
      costUsd: 0,
      settledCostUsd: null,
      costSettled: false,
      failureClass: null,
      errorMessage: null,
      cancelRequestedAt: null,
      ttlSeconds: 3600,
      ttlDeadlineAt: now + 3_600_000,
      createdAt: now,
      readyAt: now,
      closedAt: null,
    }),
  );
}

function createHttpTestRegistry(
  overrides: Partial<ProviderRegistry> = {},
): ProviderRegistry {
  return createMockProviderRegistry({
    configured: ["blaxel", "instabox"],
    adapters: overrides,
  });
}

describe("Sessions HTTP API & Ephemeral Storage Relay (Ticket 05)", () => {
  beforeEach(() => {
    setProviderRegistryForTests(createHttpTestRegistry());
  });

  afterEach(() => {
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  it("settles Docker Sessions at exact zero and never routes a BYOK Session to the daemon", async () => {
    const docker = createMockProviderAdapter("docker", {
      usageSummary: { costUsd: 0, exact: true },
    });
    setProviderRegistryForTests(
      createHttpTestRegistry({ docker: docker.adapter }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "docker-operator",
    });
    const headers = {
      Authorization: `Bearer ${rawKey}`,
      "Content-Type": "application/json",
    };
    const byok = { ...headers, "X-Kubik-Daytona-Key": "test-daytona" };
    const plan = await t.fetch("/v1/plan", {
      method: "POST",
      headers: byok,
      body: JSON.stringify({ kind: "session", policy: "cheapest" }),
    });
    expect(plan.status).toBe(200);
    expect(await plan.json()).toMatchObject({
      placement: { providerId: "daytona" },
      fallbacks: [],
    });
    const post = (h: HeadersInit) =>
      t.fetch("/v1/sessions", {
        method: "POST",
        headers: h,
        body: JSON.stringify({ provider: "docker", ttlSeconds: 3600 }),
      });
    const denied = await post(byok);
    expect(denied.status).toBe(403);
    expect(docker.sessionCreateCalls).toBe(0);
    await t.run((ctx) =>
      recordRealSessionSpend(ctx, { costUsd: 5, now: Date.now() }),
    );
    const created = await post(headers);
    expect(created.status).toBe(201);
    const { session } = await created.json();
    expect(session).toMatchObject({
      selectedProvider: "docker",
      status: "ready",
      isByok: false,
    });
    const closed = await t.fetch(`/v1/sessions/${session._id}/close`, {
      method: "POST",
      headers,
    });
    expect(closed.status).toBe(200);
    expect(await closed.json()).toMatchObject({
      costSettled: true,
      settledCostUsd: 0,
    });
    expect(
      await t.run((ctx) => ctx.db.query("sessionBudgetLedger").first()),
    ).toMatchObject({ spentUsd: 5, realSessionsCount: 1 });
  });

  it("creates sized Sessions, returns resources, and checks size on idempotent retries", async () => {
    const boxd = createMockProviderAdapter("boxd");
    const create = vi.spyOn(boxd.adapter, "createSessionSandbox");
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["boxd", "blaxel"],
        adapters: { boxd: boxd.adapter },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "sized-session-client",
    });
    const post = (provider: string, size?: string) =>
      t.fetch("/v1/sessions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawKey}`,
          "Content-Type": "application/json",
          "Idempotency-Key": "sized-session",
        },
        body: JSON.stringify({ provider, size, ttlSeconds: 600 }),
      });

    const invalid = await post("boxd", "giant");
    expect(invalid.status).toBe(400);
    expect((await invalid.json()).error.code).toBe("bad_request");
    const unsupported = await post("blaxel", "large");
    expect(unsupported.status).toBe(422);
    expect((await unsupported.json()).error).toMatchObject({
      code: "size_unsupported",
      details: {
        size: "large",
        providers: expect.arrayContaining([
          { id: "blaxel", sizes: ["small", "medium"] },
        ]),
      },
    });

    const accepted = await post("boxd", "xlarge");
    expect(accepted.status).toBe(201);
    const { session } = await accepted.json();
    expect(session).toMatchObject({
      size: "xlarge",
      resources: { vcpu: 8, memoryGb: 32 },
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({
        size: expect.objectContaining({ vcpu: 8, memoryGb: 32 }),
      }),
      undefined,
    );

    const retry = await post("boxd", "xlarge");
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({
      deduplicated: true,
      session: {
        _id: session._id,
        size: "xlarge",
        resources: session.resources,
      },
    });
    for (const size of ["large", undefined]) {
      const conflict = await post("boxd", size);
      expect(conflict.status).toBe(409);
      expect((await conflict.json()).error.code).toBe("idempotency_conflict");
    }
    expect(boxd.sessionCreateCalls).toBe(1);
  });

  it("accepts Custom Images on Sessions: validation, scope refusal, image_unsupported, idempotency and response", async () => {
    const daytona = createMockProviderAdapter("daytona");
    const create = vi.spyOn(daytona.adapter, "createSessionSandbox");
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["daytona", "blaxel", "instabox"],
        adapters: { daytona: daytona.adapter },
      }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "image-session-client",
    });
    const image = "oven/bun:1.2.21-debian";
    const post = (
      body: Record<string, unknown>,
      headers: Record<string, string> = {},
      key = rawKey,
    ) =>
      t.fetch("/v1/sessions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          ...headers,
        },
        body: JSON.stringify({ ttlSeconds: 600, ...body }),
      });

    for (const bad of [
      "ubuntu",
      "oven/bun",
      "ubuntu:latest",
      "ubuntu:LATEST",
      "",
      42,
      "https://docker.io/library/ubuntu:22.04",
    ]) {
      const res = await post({ image: bad });
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe("bad_request");
    }
    expect(daytona.sessionCreateCalls).toBe(0);

    const unsupported = await post({ image, provider: "instabox" });
    expect(unsupported.status).toBe(422);
    expect((await unsupported.json()).error).toMatchObject({
      code: "image_unsupported",
      retryable: false,
      details: {
        image,
        providers: [
          "archil",
          "boxd",
          "daytona",
          "modal",
          "smolmachines",
          "sprites",
        ],
      },
    });

    const blaxelPinned = await post({ image, provider: "blaxel" });
    expect(blaxelPinned.status).toBe(422);
    expect((await blaxelPinned.json()).error).toMatchObject({
      code: "image_unsupported",
      details: {
        image,
        providers: [
          "archil",
          "boxd",
          "daytona",
          "modal",
          "smolmachines",
          "sprites",
        ],
      },
    });

    const accepted = await post(
      { image, provider: "daytona" },
      { "Idempotency-Key": "image-session" },
    );
    expect(accepted.status).toBe(201);
    const { session } = await accepted.json();
    expect(session).toMatchObject({
      image,
      selectedProvider: "daytona",
      status: "ready",
    });
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ image }),
      undefined,
    );

    const retry = await post(
      { image, provider: "daytona" },
      { "Idempotency-Key": "image-session" },
    );
    expect(retry.status).toBe(200);
    expect(await retry.json()).toMatchObject({
      deduplicated: true,
      session: { _id: session._id, image },
    });
    for (const other of ["oven/bun:1.2.20-debian", undefined]) {
      const conflict = await post(
        { image: other, provider: "daytona" },
        { "Idempotency-Key": "image-session" },
      );
      expect(conflict.status).toBe(409);
      expect((await conflict.json()).error.code).toBe("idempotency_conflict");
    }
    expect(daytona.sessionCreateCalls).toBe(1);

    // A demo-scoped key needs BYOK for an image; with BYOK it is accepted.
    const demo = await t.mutation(api.apiKeys.createApiKey, {
      name: "image-demo",
      ownerSecret: "sessions-http-image-owner-secret",
    });
    const refused = await post({ image, provider: "daytona" }, {}, demo.rawKey);
    expect(refused.status).toBe(403);
    expect((await refused.json()).error.code).toBe("forbidden");
    const byok = await post(
      { image, provider: "daytona" },
      { "X-Kubik-Daytona-Key": "dt-request-test-key" },
      demo.rawKey,
    );
    expect(byok.status).toBe(201);
    expect((await byok.json()).session).toMatchObject({ image, isByok: true });
  });

  it("returns 422 image_unsupported listing every oci Provider for a BYOK caller with only an instabox key", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "image-byok-instabox",
    });
    const image = "oven/bun:1.2.21-debian";
    const res = await t.fetch("/v1/sessions", {
      method: "POST",
      headers: {
        Authorization: `Bearer ${rawKey}`,
        "Content-Type": "application/json",
        "X-Kubik-Instabox-Key": "instabox-request-test-key",
      },
      body: JSON.stringify({ image, ttlSeconds: 600 }),
    });

    expect(res.status).toBe(422);
    const { error } = await res.json();
    expect(error).toMatchObject({
      code: "image_unsupported",
      details: { image },
    });
    expect([...error.details.providers].sort()).toEqual([
      "archil",
      "boxd",
      "daytona",
      "modal",
      "smolmachines",
      "sprites",
    ]);
  });

  it("enforces the worst-case daily budget when renewing a shared-key image Session", async () => {
    vi.useFakeTimers();
    const boxd = createMockProviderAdapter("boxd");
    const connect = vi.spyOn(boxd.adapter, "connectSessionSandbox");
    setProviderRegistryForTests(createHttpTestRegistry({ boxd: boxd.adapter }));
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "image-session-renewal",
    });
    const headers = {
      Authorization: `Bearer ${rawKey}`,
      "Content-Type": "application/json",
    };
    const original = await t.fetch("/v1/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider: "boxd",
        size: "large",
        image: "oven/bun:1.2.21-debian",
        ttlSeconds: 600,
      }),
    });
    expect(original.status).toBe(201);
    const { session } = await original.json();
    expect(session.image).toBe("oven/bun:1.2.21-debian");
    await t.run((ctx) =>
      recordRealSessionSpend(ctx, { costUsd: 4.9, now: Date.now() }),
    );
    const renew = (ttlSeconds: number) =>
      t.fetch(`/v1/sessions/${session._id}/renew`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ttlSeconds }),
      });

    expect((await renew(1200)).status).toBe(200);
    const rejected = await renew(2400);
    expect(rejected.status).toBe(429);
    expect((await rejected.json()).error).toMatchObject({
      code: "budget_exceeded",
      details: { retryAfterMs: expect.any(Number) },
    });
    expect(connect).toHaveBeenCalledTimes(1);
  });
  it("checks only the added TTL at the actual size price before provider renewal and exempts BYOK", async () => {
    vi.useFakeTimers();
    const boxd = createMockProviderAdapter("boxd");
    const connect = vi.spyOn(boxd.adapter, "connectSessionSandbox");
    setProviderRegistryForTests(createHttpTestRegistry({ boxd: boxd.adapter }));
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "sized-session-renewal",
    });
    const sharedHeaders = {
      Authorization: `Bearer ${rawKey}`,
      "Content-Type": "application/json",
    };
    const byokHeaders = {
      ...sharedHeaders,
      "X-Kubik-Boxd-Key": "boxd-request-test-key",
    };
    const create = (headers: Record<string, string>, ttlSeconds: number) =>
      t.fetch("/v1/sessions", {
        method: "POST",
        headers,
        body: JSON.stringify({ provider: "boxd", size: "large", ttlSeconds }),
      });
    const renew = (id: string, ttlSeconds: number, headers = sharedHeaders) =>
      t.fetch(`/v1/sessions/${id}/renew`, {
        method: "POST",
        headers,
        body: JSON.stringify({ ttlSeconds }),
      });

    const original = await create(sharedHeaders, 600);
    expect(original.status).toBe(201);
    const { session } = await original.json();
    await t.run((ctx) =>
      recordRealSessionSpend(ctx, { costUsd: 4.9, now: Date.now() }),
    );

    // The 600 added seconds cost $0.069. The full 1200s would cost $0.137.
    const accepted = await renew(session._id, 1200);
    expect(accepted.status).toBe(200);
    expect((await accepted.json()).ttlSeconds).toBe(1200);

    // The next 1200s cost $0.137 at large, or $0.069 at the default size.
    const rejected = await renew(session._id, 2400);
    expect(rejected.status).toBe(429);
    expect((await rejected.json()).error).toMatchObject({
      code: "budget_exceeded",
      details: { retryAfterMs: expect.any(Number) },
    });
    expect(connect).toHaveBeenCalledTimes(1);
    const detail = await t.fetch(`/v1/sessions/${session._id}`, {
      headers: sharedHeaders,
    });
    expect((await detail.json()).session.ttlSeconds).toBe(1200);

    const shared = await create(sharedHeaders, 3600);
    expect(shared.status).toBe(429);
    expect((await shared.json()).error.code).toBe("budget_exceeded");
    expect(boxd.sessionCreateCalls).toBe(1);
    const byok = await create(byokHeaders, 3600);
    expect(byok.status).toBe(201);
    const { session: ownSession } = await byok.json();
    expect(ownSession.isByok).toBe(true);
    expect((await renew(ownSession._id, 7200, byokHeaders)).status).toBe(200);
  });

  it("handles CORS preflight (including PUT + X-Kubik-*), enforces scopes (sessions:demo vs sessions), and supports stateless BYOK without DB persistence", async () => {
    const byokSecret = "ibk_secret_header_value_9988";
    const remoteFiles = new Map<string, Uint8Array>();
    let failWriteOnce = false;
    let pollStep = 0;
    let capturedMaxTtlSeconds: number | undefined;

    const createByokHandle = (
      ref: string,
      passedKey?: string,
    ): SessionSandboxHandle => ({
      nativeId: ref,
      async exec(cmd) {
        return {
          exitCode: 0,
          stdout: `ran ${cmd} using ${passedKey ?? "none"}\n`,
          stderr: "",
          durationMs: 4,
        };
      },
      async startDetached() {
        return { remoteCommandRef: "byok-job:55" };
      },
      async pollDetached(_ref, opts) {
        pollStep += 1;
        if (pollStep === 1) {
          return {
            status: "running",
            stdoutChunk: "byok chunk 1\n",
            stderrChunk: "",
            nextStdoutOffset: opts.stdoutOffset + 13,
            nextStderrOffset: opts.stderrOffset,
          };
        }
        return {
          status: "exited",
          exitCode: 0,
          stdoutChunk: "byok done\n",
          stderrChunk: "",
          nextStdoutOffset: opts.stdoutOffset + 10,
          nextStderrOffset: opts.stderrOffset,
        };
      },
      async killDetached() {},
      async writeFile(path, bytes) {
        if (failWriteOnce) {
          failWriteOnce = false;
          throw new Error(`Upload failed with key ${passedKey ?? "none"}`);
        }
        remoteFiles.set(path, bytes);
      },
      async readFile(path) {
        const found = remoteFiles.get(path);
        if (!found) throw Object.assign(new Error("Missing"), { status: 404 });
        return found;
      },
      async uploadArchive() {},
      async downloadArchive() {
        return new Uint8Array(0);
      },
      async renewTtl() {
        return { providerRenewed: true };
      },
      async kill() {},
    });

    setProviderRegistryForTests(
      createHttpTestRegistry({
        instabox: {
          descriptor: createHttpTestRegistry().instabox.descriptor,
          // Deployment key present, so sessions:demo MUST be blocked unless BYOK supplied!
          configured: () => true,
          create: vi.fn(),
          killByRef: vi.fn(async () => {}),
          createSessionSandbox: async (spec, creds) => {
            capturedMaxTtlSeconds = spec.maxTtlSeconds;
            expect(creds?.instaboxApiKey).toBe(byokSecret);
            return createByokHandle(
              `ib-byok-${spec.sessionId}`,
              creds?.instaboxApiKey,
            );
          },
          connectSessionSandbox: async (ref, creds) =>
            createByokHandle(ref, creds?.instaboxApiKey),
          getUsageByRef: async () => ({
            costUsd: 0.0085,
            exact: true,
          }),
        },
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    // CORS preflight checks
    const preflight = await t.fetch("/v1/sessions/sess_1/files", {
      method: "OPTIONS",
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Methods")).toContain(
      "PUT",
    );
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain(
      "X-Kubik-Instabox-Key",
    );
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain(
      "X-Kubik-Boxd-Key",
    );

    // Public self-serve key gets ["runs", "sessions:demo"]
    const pubKey = await t.mutation(api.apiKeys.createApiKey, {
      name: "public-demo",
      ownerSecret: "sessions-http-test-owner-secret",
    });
    const pubAuth = { Authorization: `Bearer ${pubKey.rawKey}` };

    // 1. Deployment real session denied with 403 for sessions:demo key
    const deniedReal = await t.fetch("/v1/sessions", {
      method: "POST",
      headers: { ...pubAuth, "Content-Type": "application/json" },
      body: JSON.stringify({ provider: "instabox", ttlSeconds: 600 }),
    });
    expect(deniedReal.status).toBe(403);
    const deniedBody = await deniedReal.json();
    expect(deniedBody.error.code).toBe("forbidden");

    // 2. Auto-routed WITHOUT BYOK under sessions:demo is also rejected with 403
    const deniedAuto = await t.fetch("/v1/sessions", {
      method: "POST",
      headers: {
        ...pubAuth,
        "Content-Type": "application/json",
        "Idempotency-Key": "demo-idem-1",
      },
      body: JSON.stringify({ ttlSeconds: 600 }),
    });
    expect(deniedAuto.status).toBe(403);
    expect((await deniedAuto.json()).error.code).toBe("forbidden");

    // 3. Real session WITH stateless X-Kubik-Instabox-Key succeeds under sessions:demo
    const byokHeaders = {
      ...pubAuth,
      "Content-Type": "application/json",
      "X-Kubik-Instabox-Key": byokSecret,
    };
    const byokCreate = await t.fetch("/v1/sessions", {
      method: "POST",
      headers: byokHeaders,
      body: JSON.stringify({ provider: "instabox", ttlSeconds: 3600 }),
    });
    expect(byokCreate.status).toBe(201);
    expect(capturedMaxTtlSeconds).toBeGreaterThanOrEqual(14400);
    const byokDetail = await byokCreate.json();
    const byokSessionId = byokDetail.session._id as string;
    expect(byokDetail.session.isByok).toBe(true);

    // Foreground exec scrubs BYOK secret cleanly
    const byokExec = await t.fetch(`/v1/sessions/${byokSessionId}/exec`, {
      method: "POST",
      headers: byokHeaders,
      body: JSON.stringify({ command: "echo hi" }),
    });
    expect(byokExec.status).toBe(200);
    const byokExecJson = await byokExec.json();
    expect(byokExecJson.stdout).toContain("[REDACTED]");
    expect(byokExecJson.stdout).not.toContain(byokSecret);

    // File upload success -> cleans _storage in finally!
    const putOk = await t.fetch(
      `/v1/sessions/${byokSessionId}/files?path=${encodeURIComponent("/workspace/ok.txt")}`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${pubKey.rawKey}`,
          "X-Kubik-Instabox-Key": byokSecret,
        },
        body: "stateless-content",
      },
    );
    expect(putOk.status).toBe(200);

    // File upload failure -> STILL cleans _storage in finally!
    failWriteOnce = true;
    const putFail = await t.fetch(
      `/v1/sessions/${byokSessionId}/files?path=${encodeURIComponent("/workspace/fail.txt")}`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${pubKey.rawKey}`,
          "X-Kubik-Instabox-Key": byokSecret,
        },
        body: "will-fail",
      },
    );
    expect(putFail.status).toBe(500);
    const failText = await putFail.text();
    expect(failText).not.toContain(byokSecret);

    // File download -> streams back & cleans _storage in finally!
    const getOk = await t.fetch(
      `/v1/sessions/${byokSessionId}/files?path=${encodeURIComponent("/workspace/ok.txt")}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${pubKey.rawKey}`,
          "X-Kubik-Instabox-Key": byokSecret,
        },
      },
    );
    expect(getOk.status).toBe(200);
    expect(await getOk.text()).toBe("stateless-content");

    // Detached command on BYOK session polls cleanly via GET .../commands/:cmdId with BYOK header
    const byokCmdStart = await t.fetch(
      `/v1/sessions/${byokSessionId}/commands`,
      {
        method: "POST",
        headers: byokHeaders,
        body: JSON.stringify({ command: "npm run dev" }),
      },
    );
    expect(byokCmdStart.status).toBe(202);
    const byokCmdJson = await byokCmdStart.json();

    const poll1 = await t.fetch(
      `/v1/sessions/${byokSessionId}/commands/${byokCmdJson.commandId}?afterSeq=0`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${pubKey.rawKey}`,
          "X-Kubik-Instabox-Key": byokSecret,
        },
      },
    );
    expect(poll1.status).toBe(200);
    const p1 = await poll1.json();
    expect(p1.command.status).toBe("running");

    const poll2 = await t.fetch(
      `/v1/sessions/${byokSessionId}/commands/${byokCmdJson.commandId}?afterSeq=${p1.nextAfterSeq}`,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${pubKey.rawKey}`,
          "X-Kubik-Instabox-Key": byokSecret,
        },
      },
    );
    expect(poll2.status).toBe(200);
    const p2 = await poll2.json();
    expect(p2.command.status).toBe("succeeded");

    // Calling mutating endpoint on BYOK real session WITHOUT BYOK header rejects 403
    const missingByokHeaderClose = await t.fetch(
      `/v1/sessions/${byokSessionId}/close`,
      {
        method: "POST",
        headers: pubAuth,
      },
    );
    expect(missingByokHeaderClose.status).toBe(403);

    // Close BYOK session with header -> settles cleanly
    const byokClose = await t.fetch(`/v1/sessions/${byokSessionId}/close`, {
      method: "POST",
      headers: byokHeaders,
    });
    expect(byokClose.status).toBe(200);

    // Audit entire database + storage + scheduled functions -> ZERO secret leakage, ZERO orphaned storage blobs!
    const snapshot = await t.run(async (ctx) => {
      const [sessions, sessionCommands, sessionLogs, scheduled, storageFiles] =
        await Promise.all([
          ctx.db.query("sessions").collect(),
          ctx.db.query("sessionCommands").collect(),
          ctx.db.query("sessionLogs").collect(),
          ctx.db.system.query("_scheduled_functions").collect(),
          ctx.db.system.query("_storage").collect(),
        ]);
      return {
        serialized: JSON.stringify({
          sessions,
          sessionCommands,
          sessionLogs,
          scheduled,
        }),
        storageCount: storageFiles.length,
      };
    });
    expect(snapshot.serialized).not.toContain(byokSecret);
    expect(snapshot.storageCount).toBe(0);
  });

  it("supports file/archive relay, Idempotency-Key deduplication, >25 MiB 413 rejection, 429 5th command cap, and operator key real session settlement", async () => {
    setProviderRegistryForTests(
      createMockProviderRegistry({
        configured: ["blaxel", "instabox"],
        mockOptions: {
          instabox: {
            usageSummary: { costUsd: 0.042, exact: true },
          },
        },
      }),
    );

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const opKey = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "ops-ci",
    });
    const opAuth = {
      Authorization: `Bearer ${opKey.rawKey}`,
      "Content-Type": "application/json",
    };

    // Idempotency-Key deduplication on POST /v1/sessions
    const createInit = {
      method: "POST",
      headers: { ...opAuth, "Idempotency-Key": "sess-idem-abc" },
      body: JSON.stringify({ provider: "instabox", ttlSeconds: 1800 }),
    };
    const r1 = await t.fetch("/v1/sessions", createInit);
    expect(r1.status).toBe(201);
    const j1 = await r1.json();
    expect(j1.deduplicated).toBe(false);

    const r2 = await t.fetch("/v1/sessions", createInit);
    expect(r2.status).toBe(200);
    const j2 = await r2.json();
    expect(j2.deduplicated).toBe(true);
    expect(j2.session._id).toBe(j1.session._id);

    const sessionId = j1.session._id as string;

    // GET /v1/sessions list
    const listRes = await t.fetch("/v1/sessions?limit=10", {
      method: "GET",
      headers: { Authorization: `Bearer ${opKey.rawKey}` },
    });
    expect(listRes.status).toBe(200);
    const listJson = await listRes.json();
    expect(
      listJson.sessions.some((s: { _id: string }) => s._id === sessionId),
    ).toBe(true);

    // >25 MiB rejected cleanly with 413 payload_too_large via Content-Length
    const tooLarge = await t.fetch(
      `/v1/sessions/${sessionId}/files?path=/workspace/huge.bin`,
      {
        method: "PUT",
        headers: {
          Authorization: `Bearer ${opKey.rawKey}`,
          "Content-Length": String(MAX_SESSION_TRANSFER_BYTES + 1),
        },
        body: "tiny",
      },
    );
    expect(tooLarge.status).toBe(413);
    const tooLargeJson = await tooLarge.json();
    expect(tooLargeJson.error.code).toBe("payload_too_large");

    // Archive upload & download round-trip via ephemeral Convex File Storage
    const tgz = await createTarGz([
      {
        path: "package.json",
        bytes: new TextEncoder().encode('{"name":"demo"}'),
      },
      {
        path: "sub/main.ts",
        bytes: new TextEncoder().encode("console.log(1)"),
      },
    ]);
    const arcBody = new Uint8Array(tgz.byteLength);
    arcBody.set(tgz);
    const putArc = await t.fetch(
      `/v1/sessions/${sessionId}/archive?dir=${encodeURIComponent("/workspace/proj")}`,
      {
        method: "PUT",
        headers: { Authorization: `Bearer ${opKey.rawKey}` },
        body: new Blob([arcBody]),
      },
    );
    expect(putArc.status).toBe(200);

    // Verify exec sees unpacked archive file on the provider handle!
    const execCat = await t.fetch(`/v1/sessions/${sessionId}/exec`, {
      method: "POST",
      headers: opAuth,
      body: JSON.stringify({ command: "cat /workspace/proj/package.json" }),
    });
    expect(execCat.status).toBe(200);
    const catJson = await execCat.json();
    expect(catJson.stdout).toBe('{"name":"demo"}');

    const getArc = await t.fetch(
      `/v1/sessions/${sessionId}/archive?dir=${encodeURIComponent("/workspace/proj")}`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${opKey.rawKey}` },
      },
    );
    expect(getArc.status).toBe(200);
    expect(getArc.headers.get("Cache-Control")).toBe("no-store");
    expect(getArc.headers.get("X-Content-Type-Options")).toBe("nosniff");
    const downloadedArchive = new Uint8Array(await getArc.arrayBuffer());
    const unpacked = await extractTarGz(downloadedArchive, 1024 * 1024);
    expect(unpacked.map((u) => u.path).sort()).toEqual([
      "package.json",
      "sub/main.ts",
    ]);

    // 4-command concurrency cap over HTTP (`429 concurrency_limit`) + Idempotency-Key
    for (let i = 0; i < 4; i++) {
      const cmdRes = await t.fetch(`/v1/sessions/${sessionId}/commands`, {
        method: "POST",
        headers: { ...opAuth, "Idempotency-Key": `cmd-idem-${i}` },
        body: JSON.stringify({ command: `echo worker ${i}` }),
      });
      expect(cmdRes.status).toBe(202);
    }

    // Duplicate idempotent command succeeds without exceeding 4 cap
    const dupCmd = await t.fetch(`/v1/sessions/${sessionId}/commands`, {
      method: "POST",
      headers: { ...opAuth, "Idempotency-Key": "cmd-idem-0" },
      body: JSON.stringify({ command: "echo worker 0" }),
    });
    expect(dupCmd.status).toBe(200);

    // 5th distinct command hits 429 concurrency_limit
    const fifthCmd = await t.fetch(`/v1/sessions/${sessionId}/commands`, {
      method: "POST",
      headers: opAuth,
      body: JSON.stringify({ command: "echo overflow" }),
    });
    expect(fifthCmd.status).toBe(429);
    const fifthJson = await fifthCmd.json();
    expect(fifthJson.error.code).toBe("concurrency_limit");

    // Renew TTL over HTTP
    const renewRes = await t.fetch(`/v1/sessions/${sessionId}/renew`, {
      method: "POST",
      headers: opAuth,
      body: JSON.stringify({ ttlSeconds: 7200 }),
    });
    expect(renewRes.status).toBe(200);
    const renewJson = await renewRes.json();
    expect(renewJson.ttlSeconds).toBe(7200);

    // Incremental ?afterSeq= on GET /v1/sessions/:id
    const detail1 = await t.fetch(`/v1/sessions/${sessionId}?afterSeq=0`, {
      method: "GET",
      headers: { Authorization: `Bearer ${opKey.rawKey}` },
    });
    expect(detail1.status).toBe(200);
    const d1 = await detail1.json();
    expect(d1.logs.length).toBeGreaterThan(0);

    const detail2 = await t.fetch(
      `/v1/sessions/${sessionId}?afterSeq=${d1.nextAfterSeq}`,
      {
        method: "GET",
        headers: { Authorization: `Bearer ${opKey.rawKey}` },
      },
    );
    expect(detail2.status).toBe(200);
    const d2 = await detail2.json();
    expect(d2.logs).toHaveLength(0);

    // Idempotent kill
    const kill1 = await t.fetch(`/v1/sessions/${sessionId}/kill`, {
      method: "POST",
      headers: { Authorization: `Bearer ${opKey.rawKey}` },
    });
    expect(kill1.status).toBe(200);
    const k1 = await kill1.json();
    expect(k1.alreadyTerminal).toBe(false);
    expect(k1.status).toBe("killed");

    const kill2 = await t.fetch(`/v1/sessions/${sessionId}/kill`, {
      method: "POST",
      headers: { Authorization: `Bearer ${opKey.rawKey}` },
    });
    expect(kill2.status).toBe(200);
    const k2 = await kill2.json();
    expect(k2.alreadyTerminal).toBe(true);

    // Closed/killed session returns 409 conflict on upload/exec
    const execClosed = await t.fetch(`/v1/sessions/${sessionId}/exec`, {
      method: "POST",
      headers: opAuth,
      body: JSON.stringify({ command: "echo after-kill" }),
    });
    expect(execClosed.status).toBe(409);

    // Operator key real session creation + close exact settlement
    const realCreate = await t.fetch("/v1/sessions", {
      method: "POST",
      headers: opAuth,
      body: JSON.stringify({ provider: "instabox", ttlSeconds: 3600 }),
    });
    expect(realCreate.status).toBe(201);
    const realJson = await realCreate.json();

    const realClose = await t.fetch(
      `/v1/sessions/${realJson.session._id}/close`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${opKey.rawKey}` },
      },
    );
    expect(realClose.status).toBe(200);
    const realClosedJson = await realClose.json();
    expect(realClosedJson.settledCostUsd).toBe(0.042);
    expect(realClosedJson.costSettled).toBe(true);

    const remaining = await t.run(async (ctx) => {
      const [storageRows, relayRows] = await Promise.all([
        ctx.db.system.query("_storage").collect(),
        ctx.db.query("stagedRelayBlobs").collect(),
      ]);
      return { storageRows, relayRows };
    });
    expect(remaining.storageRows).toHaveLength(0);
    expect(remaining.relayRows).toHaveLength(0);
  });

  it("cancels oversized streaming PUT bodies omitting Content-Length at >25 MiB and reaps expired relay blobs", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});

    const opKey = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "ops-stream-guard",
    });
    const opAuth = {
      Authorization: `Bearer ${opKey.rawKey}`,
      "Content-Type": "application/json",
    };

    const createRes = await t.fetch("/v1/sessions", {
      method: "POST",
      headers: opAuth,
      body: JSON.stringify({ provider: "instabox", ttlSeconds: 3600 }),
    });
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    const sessionId = created.session._id as string;

    // 32 MiB stream omitting Content-Length must abort immediately after crossing 25 MiB
    const chunkSize = 1024 * 1024;
    let chunksYielded = 0;
    let streamCancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksYielded >= 32) {
          controller.close();
          return;
        }
        chunksYielded += 1;
        controller.enqueue(new Uint8Array(chunkSize));
      },
      cancel() {
        streamCancelled = true;
      },
    });

    const streamPut = await t.fetch(
      `/v1/sessions/${sessionId}/files?path=/workspace/huge.bin`,
      {
        method: "PUT",
        headers: { Authorization: `Bearer ${opKey.rawKey}` },
        body: stream,
        duplex: "half",
      } as RequestInit,
    );
    expect(streamPut.status).toBe(413);
    expect(streamCancelled).toBe(true);
    expect(chunksYielded).toBeLessThanOrEqual(27);
    expect(chunksYielded).toBeLessThan(32);

    // Expired stagedRelayBlobs are reaped along with their _storage entry by internalSweepExpiredRelayBlobs
    const orphanId = await t.run(async (ctx) => {
      const sid = await ctx.storage.store(new Blob(["stale relay data"]));
      await ctx.db.insert("stagedRelayBlobs", {
        storageId: sid,
        createdAt: Date.now() - 600_000,
        expiresAt: Date.now() - 1_000,
      });
      return sid;
    });

    const swept = await t.mutation(
      internal.sessions.internalSweepExpiredRelayBlobs,
      {},
    );
    expect(swept).toBe(1);

    const postSweep = await t.run(async (ctx) => ({
      storage: await ctx.db.system.get("_storage", orphanId),
      relays: await ctx.db.query("stagedRelayBlobs").collect(),
    }));
    expect(postSweep.storage).toBeNull();
    expect(postSweep.relays).toHaveLength(0);
  });

  it("limits preview requests per API key before connecting to the Provider", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-12-24T12:00:15.000Z");
    vi.setSystemTime(now);

    const boxd = createMockProviderAdapter("boxd");
    const connectSandbox = boxd.adapter.connectSessionSandbox!.bind(
      boxd.adapter,
    );
    const getPreviewUrl = vi.fn(async (port: number) => ({
      url: "https://preview.example.test",
      expiresAt: null,
      access: "public" as const,
      port,
    }));
    const connect = vi.fn(async (ref: string) => ({
      ...(await connectSandbox(ref)),
      getPreviewUrl,
    }));
    boxd.adapter.connectSessionSandbox = connect;
    setProviderRegistryForTests(createHttpTestRegistry({ boxd: boxd.adapter }));

    const t = createKubikConvexTest();
    const firstKey = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "first-preview-caller",
    });
    const otherKey = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "other-preview-caller",
    });
    const firstSession = await insertPreviewSession(t, firstKey);
    const secondSession = await insertPreviewSession(t, firstKey);
    const otherSession = await insertPreviewSession(t, otherKey);
    const request = (sessionId: Id<"sessions">, key: string) =>
      t.fetch(`/v1/sessions/${sessionId}/preview`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ port: 8787 }),
      });

    for (let i = 0; i < 20; i++) {
      expect((await request(firstSession, firstKey.rawKey)).status).toBe(200);
    }
    const limited = await request(secondSession, firstKey.rawKey);
    expect(limited.status).toBe(429);
    const limitedBody = await limited.json();
    expect(limitedBody).toMatchObject({
      error: {
        code: "rate_limited",
        message: "Preview URL rate limit exceeded. Try again shortly.",
        retryable: true,
        details: { retryAfterMs: expect.any(Number) },
      },
    });
    expect(limitedBody.error.details.retryAfterMs).toBeGreaterThan(44_000);
    expect(limitedBody.error.details.retryAfterMs).toBeLessThanOrEqual(45_000);
    expect(connect).toHaveBeenCalledTimes(20);
    expect(getPreviewUrl).toHaveBeenCalledTimes(20);
    expect((await request(otherSession, otherKey.rawKey)).status).toBe(200);

    vi.setSystemTime(now + 45_000);
    expect((await request(secondSession, firstKey.rawKey)).status).toBe(200);
  });

  it.each([
    [502, 502, "provider_infra_error", true],
    [503, 503, "provider_infra_error", true],
    [undefined, 503, "provider_infra_error", true],
    [503.5, 503, "provider_infra_error", true],
    [404, 404, "not_found", false],
  ] as const)(
    "maps upstream preview error status %s to HTTP %s",
    async (upstreamStatus, status, code, retryable) => {
      const daytona = createMockProviderAdapter("daytona");
      const connect = daytona.adapter.connectSessionSandbox!.bind(
        daytona.adapter,
      );
      daytona.adapter.connectSessionSandbox = async (ref, credentials) => {
        const handle = await connect(ref, credentials);
        handle.getPreviewUrl = async () => {
          throw new ProviderAdapterError(
            "daytona",
            "infra",
            "Provider failed for https://8787-yp5whgshhzlabiew.daytonaproxy01.net",
            upstreamStatus,
          );
        };
        return handle;
      };
      setProviderRegistryForTests(
        createHttpTestRegistry({ daytona: daytona.adapter }),
      );
      const t = createKubikConvexTest();
      const key = await t.mutation(internal.apiKeys.internalCreateApiKey, {
        name: "preview-owner",
      });
      const sessionId = await insertPreviewSession(t, {
        apiKeyId: key.apiKeyId,
        provider: "daytona",
      });
      const response = await t.fetch(`/v1/sessions/${sessionId}/preview`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key.rawKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ port: 8787 }),
      });
      expect(response.status).toBe(status);
      expect((await response.json()).error).toEqual({
        code,
        message:
          "Provider failed for https://8787-[REDACTED].daytonaproxy01.net",
        retryable,
      });
    },
  );

  it("returns ephemeral preview URLs over HTTP with owner, BYOK, validation, TTL and error enforcement", async () => {
    vi.useFakeTimers();
    const now = Date.parse("2026-12-24T12:00:00.000Z");
    vi.setSystemTime(now);

    const boxd = createMockProviderAdapter("boxd");
    const previewCall = vi.fn(async (port: number) => ({
      url: `https://preview.example.test:${port}/?_token=preview-token-fixture-42`,
      expiresAt: null,
      access: "signed" as const,
      port,
    }));
    const dispose = vi.fn(async () => {});
    const credentialsSeen: Array<{ boxdApiKey?: string }> = [];
    boxd.adapter.connectSessionSandbox = async (ref, credentials) => {
      credentialsSeen.push({ boxdApiKey: credentials?.boxdApiKey });
      const handle = await createMockProviderAdapter("boxd").adapter
        .connectSessionSandbox!(ref, credentials);
      handle.getPreviewUrl = previewCall;
      handle.dispose = dispose;
      return handle;
    };
    setProviderRegistryForTests(createHttpTestRegistry({ boxd: boxd.adapter }));

    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const firstKey = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "preview-owner",
    });
    const otherKey = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "preview-other",
    });
    const sharedSessionId = await insertPreviewSession(t, {
      apiKeyId: firstKey.apiKeyId,
    });
    const byokSessionId = await insertPreviewSession(t, {
      apiKeyId: firstKey.apiKeyId,
      isByok: true,
    });
    const bootingSessionId = await insertPreviewSession(t, {
      apiKeyId: firstKey.apiKeyId,
      status: "booting",
    });
    await t.run(async (ctx) => {
      await ctx.db.patch("sessions", sharedSessionId, {
        ttlDeadlineAt: now + 90_000,
      });
    });
    await t.run(async (ctx) => {
      await ctx.db.patch("sessions", byokSessionId, {
        ttlDeadlineAt: now + 7_200_000,
      });
    });

    const request = (
      sessionId: string,
      body: unknown,
      key = firstKey.rawKey,
      extraHeaders: Record<string, string> = {},
    ) =>
      t.fetch(`/v1/sessions/${sessionId}/preview`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
          ...extraHeaders,
        },
        body: JSON.stringify(body),
      });

    const preview = await request(sharedSessionId, {
      port: 8787,
      ttlSeconds: 3600,
    });
    expect(preview.status).toBe(200);
    expect(preview.headers.get("Cache-Control")).toBe("no-store");
    const previewBody = await preview.json();
    expect(previewBody).toEqual({
      url: "https://preview.example.test:8787/?_token=preview-token-fixture-42",
      expiresAt: null,
      access: "signed",
      port: 8787,
    });
    expect(previewCall).toHaveBeenLastCalledWith(
      8787,
      expect.objectContaining({ ttlSeconds: 90 }),
    );
    expect(dispose).toHaveBeenCalledTimes(1);

    const crossKey = await request(
      sharedSessionId,
      { port: 8787 },
      otherKey.rawKey,
    );
    expect(crossKey.status).toBe(403);
    expect((await crossKey.json()).error.code).toBe("forbidden");

    const unknownSession = await request("not-a-session-id", { port: 8787 });
    expect(unknownSession.status).toBe(404);
    expect((await unknownSession.json()).error.code).toBe("not_found");

    const nonReady = await request(bootingSessionId, { port: 8787 });
    expect(nonReady.status).toBe(409);
    expect((await nonReady.json()).error.code).toBe("conflict");

    const unauthenticated = await t.fetch(
      `/v1/sessions/${sharedSessionId}/preview`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ port: 8787 }),
      },
    );
    expect(unauthenticated.status).toBe(401);
    expect((await unauthenticated.json()).error.code).toBe("unauthorized");

    const missingByok = await request(byokSessionId, { port: 8787 });
    expect(missingByok.status).toBe(403);
    expect((await missingByok.json()).error.code).toBe("forbidden");
    const byok = await request(byokSessionId, { port: 8787 }, firstKey.rawKey, {
      "X-Kubik-Boxd-Key": "fixture-boxd-byok-key",
    });
    expect(byok.status).toBe(200);
    expect(credentialsSeen.at(-1)?.boxdApiKey).toBe("fixture-boxd-byok-key");
    expect(previewCall).toHaveBeenLastCalledWith(
      8787,
      expect.objectContaining({ ttlSeconds: 900 }),
    );

    const maxTtl = await request(
      byokSessionId,
      { port: 8787, ttlSeconds: 9000 },
      firstKey.rawKey,
      { "X-Kubik-Boxd-Key": "fixture-boxd-byok-key" },
    );
    expect(maxTtl.status).toBe(200);
    expect(previewCall).toHaveBeenLastCalledWith(
      8787,
      expect.objectContaining({ ttlSeconds: 3600 }),
    );

    const minTtl = await request(sharedSessionId, {
      port: 8787,
      ttlSeconds: 10,
    });
    expect(minTtl.status).toBe(200);
    expect(previewCall).toHaveBeenLastCalledWith(
      8787,
      expect.objectContaining({ ttlSeconds: 60 }),
    );

    for (const body of [
      { port: 0 },
      { port: 1.5 },
      { port: 65536 },
      { port: "8787" },
      { port: 8787, access: "invalid" },
      { port: 8787, access: "" },
      { port: 8787, access: null },
      { port: 8787, ttlSeconds: 0 },
      { port: 8787, ttlSeconds: -2 },
      { port: 8787, ttlSeconds: null },
    ]) {
      const invalid = await request(sharedSessionId, body);
      expect(invalid.status).toBe(400);
      expect((await invalid.json()).error.code).toBe("bad_request");
    }

    const nonFiniteTtl = await t.fetch(
      `/v1/sessions/${sharedSessionId}/preview`,
      {
        method: "POST",
        headers: {
          Authorization: `Bearer ${firstKey.rawKey}`,
          "Content-Type": "application/json",
        },
        body: '{"port":8787,"ttlSeconds":1e400}',
      },
    );
    expect(nonFiniteTtl.status).toBe(400);
    expect((await nonFiniteTtl.json()).error.code).toBe("bad_request");

    const preflight = await t.fetch(`/v1/sessions/${sharedSessionId}/preview`, {
      method: "OPTIONS",
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("Access-Control-Allow-Methods")).toContain(
      "POST",
    );
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain(
      "Authorization",
    );
    expect(preflight.headers.get("Access-Control-Allow-Headers")).toContain(
      "X-Kubik-Boxd-Key",
    );

    const snapshot = await t.run(async (ctx) => ({
      sessions: await ctx.db.query("sessions").collect(),
      sessionLogs: await ctx.db.query("sessionLogs").collect(),
    }));
    const serialized = JSON.stringify(snapshot);
    expect(serialized).not.toContain("preview.example.test");
    expect(serialized).not.toContain("preview-token-fixture-42");
    expect(serialized).not.toContain("fixture-boxd-byok-key");

    boxd.adapter.connectSessionSandbox = async (ref, credentials) => {
      const handle = await createMockProviderAdapter("boxd").adapter
        .connectSessionSandbox!(ref, credentials);
      handle.getPreviewUrl = vi.fn(async () => {
        const unsupported = previewUnsupportedError(
          "boxd",
          "Preview failed for fixture-boxd-byok-key with bl_preview_token=fixture-preview-token-99",
        );
        Object.assign(unsupported, {
          details: {
            providerId: "boxd",
            access: "signed",
            url: "https://preview.example.test/?_token=fixture-preview-token-99",
          },
        });
        throw unsupported;
      });
      handle.dispose = dispose;
      return handle;
    };
    const unsupported = await request(
      byokSessionId,
      { port: 8787, access: "signed" },
      firstKey.rawKey,
      { "X-Kubik-Boxd-Key": "fixture-boxd-byok-key" },
    );
    expect(unsupported.status).toBe(422);
    const unsupportedBody = await unsupported.json();
    expect(unsupportedBody.error).toMatchObject({
      code: "preview_unsupported",
      details: { providerId: "boxd", access: "signed" },
    });
    expect(unsupportedBody.error.message).not.toContain(
      "fixture-boxd-byok-key",
    );
    expect(unsupportedBody.error.message).not.toContain(
      "fixture-preview-token-99",
    );
    expect(unsupportedBody.error.details.url).toContain("_token=[REDACTED]");
    expect(dispose).toHaveBeenCalledTimes(5);

    vi.setSystemTime(now + 90_000);
    const expired = await request(sharedSessionId, { port: 8787 });
    expect(expired.status).toBe(409);
    expect((await expired.json()).error.code).toBe("conflict");
    expect(dispose).toHaveBeenCalledTimes(5);
  });

  it("validates `require` on Sessions, returns 422 capabilities_unsupported with structured details, and routes only to qualifying Providers", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const { rawKey } = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name: "require-session-client",
    });
    const post = (body: Record<string, unknown>) =>
      t.fetch("/v1/sessions", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${rawKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ ttlSeconds: 600, ...body }),
      });

    for (const bad of [["teleport"], "gpu", [1]]) {
      const res = await post({ require: bad });
      expect(res.status).toBe(400);
      expect((await res.json()).error.code).toBe("bad_request");
    }

    const unsupported = await post({ require: ["fault-injection"] });
    expect(unsupported.status).toBe(422);
    const unsupportedBody = await unsupported.json();
    expect(unsupportedBody.error).toMatchObject({
      code: "capabilities_unsupported",
      retryable: false,
      details: { require: ["fault-injection"] },
    });
    expect(unsupportedBody.error.details.providers).toContainEqual({
      id: "instabox",
      capabilities: ["ports", "pause", "background", "gpu"],
    });

    const pinnedUnsupported = await post({
      provider: "blaxel",
      require: ["pause"],
    });
    expect(pinnedUnsupported.status).toBe(422);
    expect((await pinnedUnsupported.json()).error).toMatchObject({
      code: "capabilities_unsupported",
      details: { require: ["pause"] },
    });

    const accepted = await post({ require: ["gpu"] });
    expect(accepted.status).toBe(201);
    expect((await accepted.json()).session).toMatchObject({
      selectedProvider: "instabox",
      status: "ready",
    });
  });
});

describe("Session env and secrets zero-persistence (ADR-0012)", () => {
  beforeEach(() => {
    setProviderRegistryForTests(createHttpTestRegistry());
  });

  afterEach(() => {
    resetProviderRegistryForTests();
    vi.useRealTimers();
  });

  type KubikHttpTest = ReturnType<typeof createKubikConvexTest>;

  /** Serialized sessions, commands, logs, idempotency records and scheduled functions. */
  async function dumpPersistence(t: KubikHttpTest): Promise<string> {
    return await t.run(async (ctx) => {
      const [sessions, sessionCommands, sessionLogs, idempotency, scheduled] =
        await Promise.all([
          ctx.db.query("sessions").collect(),
          ctx.db.query("sessionCommands").collect(),
          ctx.db.query("sessionLogs").collect(),
          ctx.db.query("idempotencyRecords").collect(),
          ctx.db.system.query("_scheduled_functions").collect(),
        ]);
      return JSON.stringify({
        sessions,
        sessionCommands,
        sessionLogs,
        idempotency,
        scheduled,
      });
    });
  }

  async function createOperatorHeaders(t: KubikHttpTest, name: string) {
    const { rawKey } = await t.mutation(internal.apiKeys.internalCreateApiKey, {
      name,
    });
    return {
      Authorization: `Bearer ${rawKey}`,
      "Content-Type": "application/json",
    };
  }

  it("validates env and secrets on create, exec and commands with 400 and zero value leakage", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const headers = await createOperatorHeaders(t, "env-validation");

    const secretValue = "sk_validation_secret_canary_4242";
    const badCreatePayloads = [
      { env: { "2LEADING_DIGIT": "x" } },
      { env: { LD_PRELOAD: "evil.so" } },
      { env: { DYLD_INSERT_LIBRARIES: "evil.dylib" } },
      { env: { KUBIK_INTERNAL: "x" } },
      { secrets: { BASH_ENV: "/tmp/evil" } },
      { env: { SHARED_KEY: "a" }, secrets: { SHARED_KEY: secretValue } },
      { env: { NOT_A_STRING: 42 } },
      { env: { NULL_BYTE: "a\u0000b" } },
      {
        env: Object.fromEntries(
          Array.from({ length: 65 }, (_, i) => [`TOO_MANY_${i}`, "x"]),
        ),
      },
      { env: { TOO_BIG: "x".repeat(70_000) } },
      { env: "not-an-object" },
    ];
    for (const payload of badCreatePayloads) {
      const res = await t.fetch("/v1/sessions", {
        method: "POST",
        headers,
        body: JSON.stringify({ provider: "instabox", ...payload }),
      });
      expect(res.status).toBe(400);
      const text = await res.text();
      expect(text).not.toContain(secretValue);
      expect(JSON.parse(text).error.code).toBe("bad_request");
    }

    // A valid session boots cleanly once the payload is well formed.
    const created = await t.fetch("/v1/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider: "instabox",
        ttlSeconds: 600,
        env: { APP_FLAG: "on" },
        secrets: { SESSION_TOKEN: secretValue },
      }),
    });
    expect(created.status).toBe(201);
    const { session } = await created.json();
    const sessionId = session._id;

    const badCommandPayloads = [
      { env: { LD_LIBRARY_PATH: "/evil" } },
      { secrets: { "bad name": secretValue } },
      { env: { OVERLAP: "1" }, secrets: { OVERLAP: secretValue } },
    ];
    for (const endpoint of ["exec", "commands"] as const) {
      for (const payload of badCommandPayloads) {
        const res = await t.fetch(`/v1/sessions/${sessionId}/${endpoint}`, {
          method: "POST",
          headers,
          body: JSON.stringify({ command: "echo hi", ...payload }),
        });
        expect(res.status).toBe(400);
        const text = await res.text();
        expect(text).not.toContain(secretValue);
        expect(JSON.parse(text).error.code).toBe("bad_request");
      }
    }

    // Rejected exec/commands never created a Session Command row.
    const commands = await t.run(async (ctx) =>
      ctx.db.query("sessionCommands").collect(),
    );
    expect(commands).toHaveLength(0);
  });

  it("boots a Session with env and secrets, persists names only, and keeps envHash internal", async () => {
    const instabox = createMockProviderAdapter("instabox", {
      configured: true,
    });
    setProviderRegistryForTests(
      createHttpTestRegistry({ instabox: instabox.adapter }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const headers = await createOperatorHeaders(t, "env-boot");

    const sessionSecret = "st_live_boot_canary_884422";
    const created = await t.fetch("/v1/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider: "instabox",
        ttlSeconds: 600,
        env: { APP_FLAG: "on", VERBOSE: "true" },
        secrets: { SESSION_TOKEN: sessionSecret },
      }),
    });
    expect(created.status).toBe(201);
    const createdText = await created.text();
    const createdBody = JSON.parse(createdText);
    expect(createdBody.session.envNames).toEqual(["APP_FLAG", "VERBOSE"]);
    expect(createdBody.session.secretNames).toEqual(["SESSION_TOKEN"]);
    expect(createdText).not.toContain("envHash");
    expect(createdText).not.toContain(sessionSecret);

    // Guest layout (ADR-0012): env.sh holds every export, secret-names.json
    // lists only the secret names, both inside the 0700 /tmp/.kubik directory.
    const decoder = new TextDecoder();
    const files = instabox.getFiles(createdBody.session.sandboxRef);
    expect(files).toBeDefined();
    const envSh = decoder.decode(files!.get(SESSION_ENV_FILE));
    expect(envSh).toBe(
      "export APP_FLAG='on'\nexport SESSION_TOKEN='st_live_boot_canary_884422'\nexport VERBOSE='true'\n",
    );
    expect(
      JSON.parse(decoder.decode(files!.get(SESSION_SECRET_NAMES_FILE))),
    ).toEqual(["SESSION_TOKEN"]);

    // Convex persists names plus the internal envHash, never values.
    const sessionRow = await t.run(async (ctx) => {
      const rows = await ctx.db.query("sessions").collect();
      return rows[0];
    });
    expect(sessionRow).toMatchObject({
      envNames: ["APP_FLAG", "VERBOSE"],
      secretNames: ["SESSION_TOKEN"],
      envHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    expect(await dumpPersistence(t)).not.toContain(sessionSecret);

    // Detail and list responses strip envHash everywhere.
    const detail = await t.fetch(`/v1/sessions/${createdBody.session._id}`, {
      headers,
    });
    expect(detail.status).toBe(200);
    expect(await detail.text()).not.toContain("envHash");
    const list = await t.fetch("/v1/sessions?limit=5", {
      headers: { Authorization: headers.Authorization },
    });
    expect(list.status).toBe(200);
    expect(await list.text()).not.toContain("envHash");
  });

  it("rejects Idempotency-Key replays with different env or secrets on create and detached commands", async () => {
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const headers = await createOperatorHeaders(t, "env-idempotency");

    const create = (payload: Record<string, unknown>) =>
      t.fetch("/v1/sessions", {
        method: "POST",
        headers: { ...headers, "Idempotency-Key": "env-create-idem" },
        body: JSON.stringify({
          provider: "instabox",
          ttlSeconds: 600,
          ...payload,
        }),
      });

    const first = await create({
      env: { REGION: "eu" },
      secrets: { TOKEN_A: "sk_idem_canary_aaa_111" },
    });
    expect(first.status).toBe(201);
    const { session } = await first.json();

    const replaySame = await create({
      env: { REGION: "eu" },
      secrets: { TOKEN_A: "sk_idem_canary_aaa_111" },
    });
    expect(replaySame.status).toBe(200);
    expect((await replaySame.json()).deduplicated).toBe(true);

    const differentSecrets = await create({
      env: { REGION: "eu" },
      secrets: { TOKEN_A: "sk_idem_canary_bbb_222" },
    });
    expect(differentSecrets.status).toBe(409);
    const conflictText = await differentSecrets.text();
    expect(JSON.parse(conflictText).error.code).toBe("idempotency_conflict");
    expect(conflictText).not.toContain("sk_idem_canary_bbb_222");

    const differentEnv = await create({
      env: { REGION: "us" },
      secrets: { TOKEN_A: "sk_idem_canary_aaa_111" },
    });
    expect(differentEnv.status).toBe(409);

    const noEnvAtAll = await create({});
    expect(noEnvAtAll.status).toBe(409);

    // Detached command replay: same secrets deduplicate, different secrets 409.
    const startCommand = (secrets: Record<string, string>) =>
      t.fetch(`/v1/sessions/${session._id}/commands`, {
        method: "POST",
        headers: { ...headers, "Idempotency-Key": "env-cmd-idem" },
        body: JSON.stringify({ command: "echo bg", secrets }),
      });
    const started = await startCommand({ CMD_TOKEN: "sk_cmd_canary_ccc_333" });
    expect(started.status).toBe(202);
    const replayCmd = await startCommand({
      CMD_TOKEN: "sk_cmd_canary_ccc_333",
    });
    expect(replayCmd.status).toBe(200);
    expect((await replayCmd.json()).deduplicated).toBe(true);
    const conflictCmd = await startCommand({
      CMD_TOKEN: "sk_cmd_canary_ddd_444",
    });
    expect(conflictCmd.status).toBe(409);
    const conflictCmdText = await conflictCmd.text();
    expect(JSON.parse(conflictCmdText).error.code).toBe("idempotency_conflict");
    expect(conflictCmdText).not.toContain("sk_cmd_canary_ddd_444");

    // Replays created no new rows and leaked no values.
    const dump = await dumpPersistence(t);
    expect(dump).not.toContain("sk_cmd_canary_ddd_444");
    expect(dump).not.toContain("sk_idem_canary_bbb_222");
  });

  it("scrubs per-command secrets from foreground exec output, responses, and stored logs", async () => {
    const instabox = createMockProviderAdapter("instabox", {
      configured: true,
    });
    setProviderRegistryForTests(
      createHttpTestRegistry({ instabox: instabox.adapter }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const headers = await createOperatorHeaders(t, "env-exec");

    const created = await t.fetch("/v1/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "instabox", ttlSeconds: 600 }),
    });
    expect(created.status).toBe(201);
    const { session } = await created.json();

    const cmdSecret = "sk_exec_canary_eee_555";
    const execRes = await t.fetch(`/v1/sessions/${session._id}/exec`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        command: "echo run-with-secrets",
        env: { CMD_FLAG: "on" },
        secrets: { CMD_TOKEN: cmdSecret },
      }),
    });
    expect(execRes.status).toBe(200);
    const execText = await execRes.text();
    const execJson = JSON.parse(execText);
    expect(execJson.status).toBe("succeeded");
    // The mock echoes the wrapper it received; the secret value is scrubbed.
    expect(execJson.stdout).toContain("export CMD_TOKEN='[REDACTED]'");
    expect(execText).not.toContain(cmdSecret);

    const cmdDetail = await t.fetch(
      `/v1/sessions/${session._id}/commands/${execJson.commandId}`,
      { headers },
    );
    expect(cmdDetail.status).toBe(200);
    const cmdDetailText = await cmdDetail.text();
    const cmdDetailJson = JSON.parse(cmdDetailText);
    expect(cmdDetailJson.command.envNames).toEqual(["CMD_FLAG"]);
    expect(cmdDetailJson.command.secretNames).toEqual(["CMD_TOKEN"]);
    expect(cmdDetailText).not.toContain("envHash");
    expect(cmdDetailText).not.toContain(cmdSecret);

    expect(await dumpPersistence(t)).not.toContain(cmdSecret);
  });

  it("recovers session secrets from the guest for foreground exec redaction", async () => {
    const sessionSecret = "st_live_recovery_canary_661100";
    const instabox = createMockProviderAdapter("instabox", {
      configured: true,
      emittedStdoutLine: `token=${sessionSecret} boom\n`,
    });
    setProviderRegistryForTests(
      createHttpTestRegistry({ instabox: instabox.adapter }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const headers = await createOperatorHeaders(t, "env-recovery");

    const created = await t.fetch("/v1/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider: "instabox",
        ttlSeconds: 600,
        secrets: { SESSION_TOKEN: sessionSecret },
      }),
    });
    expect(created.status).toBe(201);
    const { session } = await created.json();

    // A fresh action call reconnects and must recover the session secret from
    // the guest env files before redacting (ADR-0012).
    const execRes = await t.fetch(`/v1/sessions/${session._id}/exec`, {
      method: "POST",
      headers,
      body: JSON.stringify({ command: "printenv SESSION_TOKEN" }),
    });
    expect(execRes.status).toBe(200);
    const execText = await execRes.text();
    expect(execText).toContain("[REDACTED]");
    expect(execText).not.toContain(sessionSecret);
    expect(await dumpPersistence(t)).not.toContain(sessionSecret);
  });

  it("writes detached command secrets to the guest, redacts scheduled poll chunks, and cleans up on exit", async () => {
    vi.useFakeTimers();
    const instabox = createMockProviderAdapter("instabox", {
      configured: true,
    });
    setProviderRegistryForTests(
      createHttpTestRegistry({ instabox: instabox.adapter }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const headers = await createOperatorHeaders(t, "env-detached");

    const created = await t.fetch("/v1/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "instabox", ttlSeconds: 600 }),
    });
    expect(created.status).toBe(201);
    const { session } = await created.json();

    const cmdSecret = "sk_detach_canary_fff_666";
    const start = await t.fetch(`/v1/sessions/${session._id}/commands`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        command: "echo bg-with-secrets",
        secrets: { BG_TOKEN: cmdSecret },
      }),
    });
    expect(start.status).toBe(202);
    const started = await start.json();

    const secretsPath = detachedCommandSecretsFile(started.commandId);
    const filesWhileRunning = instabox.getFiles(session.sandboxRef);
    expect(filesWhileRunning?.has(secretsPath)).toBe(true);

    // Step the scheduler poll by poll so the lease reaper never races the
    // detached polling cycle (the mock exits on the second tick).
    await vi.advanceTimersByTimeAsync(2_100);
    await t.finishInProgressScheduledFunctions();
    await vi.advanceTimersByTimeAsync(2_100);
    await t.finishInProgressScheduledFunctions();

    const cmdDetail = await t.fetch(
      `/v1/sessions/${session._id}/commands/${started.commandId}`,
      { headers },
    );
    const cmdDetailText = await cmdDetail.text();
    const cmdDetailJson = JSON.parse(cmdDetailText);
    expect(cmdDetailJson.command.status).toBe("succeeded");
    expect(cmdDetailJson.command.secretNames).toEqual(["BG_TOKEN"]);
    expect(cmdDetailText).not.toContain("envHash");
    expect(cmdDetailText).not.toContain(cmdSecret);

    // Terminal status removed the per-command guest secrets file.
    expect(instabox.getFiles(session.sandboxRef)?.has(secretsPath)).toBe(false);

    // Scheduled poll chunks echoed the wrapped command; stored slices scrub it.
    const logs = await t.run(async (ctx) =>
      ctx.db.query("sessionLogs").collect(),
    );
    const logsText = JSON.stringify(logs);
    expect(logsText).not.toContain(cmdSecret);
    expect(logs.some((entry) => entry.text.includes("[REDACTED]"))).toBe(true);

    expect(await dumpPersistence(t)).not.toContain(cmdSecret);
  });

  it("recovers session secrets on every scheduled poll tick for detached output redaction", async () => {
    vi.useFakeTimers();
    const sessionSecret = "st_live_poll_canary_778899";
    const base = createMockProviderAdapter("instabox", { configured: true });
    const adapter: SandboxProviderAdapter = {
      ...base.adapter,
      async connectSessionSandbox(ref, creds) {
        const handle = await base.adapter.connectSessionSandbox!(ref, creds);
        return {
          ...handle,
          async pollDetached(remoteCommandRef, pollOpts) {
            const polled = await handle.pollDetached(
              remoteCommandRef,
              pollOpts,
            );
            return {
              ...polled,
              stdoutChunk: `${polled.stdoutChunk}leak=${sessionSecret}\n`,
            };
          },
        };
      },
    };
    setProviderRegistryForTests(createHttpTestRegistry({ instabox: adapter }));
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const headers = await createOperatorHeaders(t, "env-poll-recovery");

    const created = await t.fetch("/v1/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({
        provider: "instabox",
        ttlSeconds: 600,
        secrets: { SESSION_TOKEN: sessionSecret },
      }),
    });
    expect(created.status).toBe(201);
    const { session } = await created.json();

    const start = await t.fetch(`/v1/sessions/${session._id}/commands`, {
      method: "POST",
      headers,
      body: JSON.stringify({ command: "echo bg-no-secrets" }),
    });
    expect(start.status).toBe(202);

    // Two stepwise ticks: each scheduled poll reconnects, recovers the
    // session secret from the guest files, and redacts its chunk in memory.
    await vi.advanceTimersByTimeAsync(2_100);
    await t.finishInProgressScheduledFunctions();
    await vi.advanceTimersByTimeAsync(2_100);
    await t.finishInProgressScheduledFunctions();

    const logs = await t.run(async (ctx) =>
      ctx.db.query("sessionLogs").collect(),
    );
    const logsText = JSON.stringify(logs);
    expect(logsText).not.toContain(sessionSecret);
    expect(logs.some((entry) => entry.text.includes("[REDACTED]"))).toBe(true);
    expect(await dumpPersistence(t)).not.toContain(sessionSecret);
  });

  it("removes detached command secrets from the guest when the command is killed", async () => {
    const instabox = createMockProviderAdapter("instabox", {
      configured: true,
    });
    setProviderRegistryForTests(
      createHttpTestRegistry({ instabox: instabox.adapter }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const headers = await createOperatorHeaders(t, "env-kill");

    const created = await t.fetch("/v1/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "instabox", ttlSeconds: 600 }),
    });
    expect(created.status).toBe(201);
    const { session } = await created.json();

    const cmdSecret = "sk_kill_canary_ggg_777";
    const start = await t.fetch(`/v1/sessions/${session._id}/commands`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        command: "echo bg-killed",
        secrets: { KILL_TOKEN: cmdSecret },
      }),
    });
    expect(start.status).toBe(202);
    const started = await start.json();
    const secretsPath = detachedCommandSecretsFile(started.commandId);
    expect(instabox.getFiles(session.sandboxRef)?.has(secretsPath)).toBe(true);

    const kill = await t.fetch(
      `/v1/sessions/${session._id}/commands/${started.commandId}/kill`,
      { method: "POST", headers },
    );
    expect(kill.status).toBe(200);
    expect((await kill.json()).status).toBe("killed");
    expect(instabox.getFiles(session.sandboxRef)?.has(secretsPath)).toBe(false);
    expect(await dumpPersistence(t)).not.toContain(cmdSecret);
  });

  it("scrubs request secret values from any HTTP error body", async () => {
    const secretValue = "sk_http_scrub_canary_777333";
    const bootable = createMockProviderAdapter("instabox", {
      configured: true,
    });
    setProviderRegistryForTests(
      createHttpTestRegistry({ instabox: bootable.adapter }),
    );
    const t = createKubikConvexTest();
    await t.mutation(internal.providers.seedProviders, {});
    const headers = await createOperatorHeaders(t, "env-error-scrub");

    const created = await t.fetch("/v1/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ provider: "instabox", ttlSeconds: 600 }),
    });
    expect(created.status).toBe(201);
    const { session } = await created.json();
    const sessionId = session._id;

    // Swap in an adapter whose connect throws a ConvexError echoing the
    // request secret. The runner passes ConvexError through unscrubbed, so
    // only the HTTP boundary can keep the value out of the error body.
    const throwing: SandboxProviderAdapter = {
      ...bootable.adapter,
      async connectSessionSandbox() {
        throw new ConvexError({
          code: "internal_error",
          message: `session handshake failed for ${secretValue}`,
        });
      },
    };
    setProviderRegistryForTests(createHttpTestRegistry({ instabox: throwing }));

    for (const endpoint of ["exec", "commands"] as const) {
      const res = await t.fetch(`/v1/sessions/${sessionId}/${endpoint}`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          command: "echo hi",
          secrets: { CMD_TOKEN: secretValue },
        }),
      });
      expect(res.status).toBe(500);
      const text = await res.text();
      expect(text).not.toContain(secretValue);
      const body = JSON.parse(text);
      expect(body.error.code).toBe("internal_error");
      expect(body.error.message).not.toContain(secretValue);
    }

    // Nothing about the failed requests persisted the secret either.
    expect(await dumpPersistence(t)).not.toContain(secretValue);
  });
});
