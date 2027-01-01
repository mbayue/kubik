import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createKubikClient,
  isAbortError,
  KubikError,
  PROVIDER_CATALOG,
  ProviderAdapterError,
  type PreviewUrl,
  type PreviewUrlOptions,
  type DetachedPollOptions,
  type DetachedPollResult,
  type ExecOptions,
  type ExecResult,
  type ProviderCredentials,
  type ProviderId,
  type ProviderRegistry,
  type RaceCreated,
  type RunSubmitted,
  type SandboxCreateSpec,
  type SandboxHandle,
  type SandboxProviderAdapter,
  type SandboxSize,
  type SessionCreateSpec,
  type SessionHandle,
  type SessionSandboxHandle,
  type SizeTableEntry,
} from "./index.js";
import {
  createArchilAdapter,
  type ArchilClientLike,
  type ArchilSandboxLike,
} from "./providers/archil.js";
import {
  createDaytonaAdapter,
  type DaytonaClientLike,
  type DaytonaSandboxLike,
} from "./providers/daytona.js";
import { importOptionalPackage } from "./providers/env.js";
import { parseInstaboxPollOutput } from "./providers/instabox.js";
import { createRemoteKubikClient } from "./remote.js";
import {
  createStandaloneClient,
  DEFAULT_POLL_INTERVAL_MS,
  DEFAULT_REQUEST_TIMEOUT_MS,
  DEFAULT_SESSION_WAIT_TIMEOUT_MS,
  DEFAULT_WAIT_TIMEOUT_MS,
} from "./standalone/index.js";
import { createStandaloneRunsOperations } from "./standalone/runs.js";
import { createStandaloneState } from "./standalone/state.js";
import { captureKubikError, jsonRes, makeFetchMock } from "./testHelpers.js";

interface MockAdapterHooks {
  configured?: boolean | ((creds?: ProviderCredentials) => boolean);
  create?: (
    spec: SandboxCreateSpec,
    creds?: ProviderCredentials,
  ) => Promise<SandboxHandle>;
  exec?: (command: string, opts: ExecOptions) => Promise<ExecResult>;
  createSessionSandbox?: (
    spec: SessionCreateSpec,
    creds?: ProviderCredentials,
  ) => Promise<SessionSandboxHandle>;
}

function makeMockRegistry(
  hooks: Partial<Record<ProviderId, MockAdapterHooks>> = {},
) {
  const createCalls: Array<{ providerId: ProviderId; runId: string }> = [];
  const killCalls: string[] = [];

  function makeAdapter(id: ProviderId): SandboxProviderAdapter {
    const descriptor = PROVIDER_CATALOG.find((p) => p.id === id)!;
    const h = hooks[id];
    return {
      descriptor,
      configured(creds) {
        if (typeof h?.configured === "function") return h.configured(creds);
        if (typeof h?.configured === "boolean") return h.configured;
        return Boolean(h);
      },
      async create(spec, creds) {
        createCalls.push({ providerId: id, runId: spec.runId });
        if (h?.create) {
          return await h.create(spec, creds);
        }
        const nativeId = `${id}_${spec.runId}_${spec.attemptNumber}`;
        return {
          nativeId,
          async exec(command, opts) {
            if (h?.exec) return await h.exec(command, opts);
            opts.onStdout?.(`out:${id}:${command}\n`);
            return {
              exitCode: 0,
              stdout: `out:${id}:${command}\n`,
              stderr: "",
              durationMs: 12,
            };
          },
          async kill() {
            killCalls.push(nativeId);
          },
        };
      },
      async killByRef(ref) {
        killCalls.push(ref);
      },
      createSessionSandbox: h?.createSessionSandbox,
    };
  }

  const adapters: ProviderRegistry = {
    daytona: makeAdapter("daytona"),
    blaxel: makeAdapter("blaxel"),
    instabox: makeAdapter("instabox"),
    boxd: makeAdapter("boxd"),
    luxor: makeAdapter("luxor"),
    docker: makeAdapter("docker"),
    modal: makeAdapter("modal"),
    vercel: makeAdapter("vercel"),
    sprites: makeAdapter("sprites"),
    archil: makeAdapter("archil"),
    boat: makeAdapter("boat"),
    smolmachines: makeAdapter("smolmachines"),
  };

  return { adapters, createCalls, killCalls };
}

function makeNoopSessionSandbox(): SessionSandboxHandle {
  return {
    nativeId: "noop_session_sandbox",
    async exec() {
      return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
    },
    async startDetached() {
      return { remoteCommandRef: "job:noop", pid: 1 };
    },
    async pollDetached(_ref, opts) {
      return {
        status: "exited",
        exitCode: 0,
        stdoutChunk: "",
        stderrChunk: "",
        nextStdoutOffset: opts.stdoutOffset,
        nextStderrOffset: opts.stderrOffset,
      };
    },
    async killDetached() {},
    async writeFile() {},
    async readFile() {
      return new Uint8Array(0);
    },
    async uploadArchive() {},
    async downloadArchive() {
      return new Uint8Array(0);
    },
    async renewTtl() {
      return { providerRenewed: true };
    },
    async kill() {},
  };
}
describe("@kubik-dev/sdk standalone unified mode", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("validates standalone preview input before reaching the Provider", async () => {
    const getPreviewUrl = vi.fn();
    const { adapters } = makeMockRegistry({
      blaxel: {
        createSessionSandbox: async () => ({
          ...makeNoopSessionSandbox(),
          getPreviewUrl,
        }),
      },
    });
    const kubik = createKubikClient({ adapters });
    const session = await kubik.sessions.create({ provider: "blaxel" });
    try {
      const invalid: Array<[number, PreviewUrlOptions?]> = [
        [0],
        [65536],
        [8.5],
        ["8787" as unknown as number],
        [8787, { access: "" as PreviewUrlOptions["access"] }],
        [8787, { access: "private" as PreviewUrlOptions["access"] }],
        [8787, { ttlSeconds: 0 }],
        [8787, { ttlSeconds: -1 }],
        [8787, { ttlSeconds: Infinity }],
        [8787, { ttlSeconds: NaN }],
      ];
      for (const [port, opts] of invalid) {
        const result = session.getPreviewUrl(port, opts);
        await expect(result).rejects.toThrow(KubikError);
        await expect(result).rejects.toMatchObject({
          status: 400,
          code: "bad_request",
        });
      }
      expect(getPreviewUrl).not.toHaveBeenCalled();
    } finally {
      await session.close();
    }
  });

  it("clamps standalone preview TTLs and rejects expired or closed Sessions", async () => {
    vi.useFakeTimers();
    const now = Date.now();
    const preview = {
      url: "https://preview.example/",
      access: "public" as const,
      port: 8787,
      expiresAt: null,
    };
    const getPreviewUrl = vi.fn().mockResolvedValue(preview);
    const { adapters } = makeMockRegistry({
      blaxel: {
        createSessionSandbox: async () => ({
          ...makeNoopSessionSandbox(),
          getPreviewUrl,
        }),
      },
    });
    const kubik = createKubikClient({ adapters });
    const session = await kubik.sessions.create({
      provider: "blaxel",
      ttlSeconds: 7200,
    });
    const deadline = session.info.ttlDeadlineAt;
    try {
      await expect(session.getPreviewUrl(8787)).resolves.toEqual(preview);
      expect(getPreviewUrl).toHaveBeenLastCalledWith(8787, {
        access: "auto",
        ttlSeconds: 900,
        sessionExpiresAt: deadline,
      });
      await session.getPreviewUrl(8787, { access: "public", ttlSeconds: 1 });
      expect(getPreviewUrl).toHaveBeenLastCalledWith(8787, {
        access: "public",
        ttlSeconds: 60,
        sessionExpiresAt: deadline,
      });
      await session.getPreviewUrl(8787, { ttlSeconds: 9999 });
      expect(getPreviewUrl).toHaveBeenLastCalledWith(
        8787,
        expect.objectContaining({ ttlSeconds: 3600 }),
      );
      vi.setSystemTime(deadline - 37_500);
      await session.getPreviewUrl(8787);
      expect(getPreviewUrl).toHaveBeenLastCalledWith(
        8787,
        expect.objectContaining({ ttlSeconds: 37 }),
      );
      vi.setSystemTime(deadline - 500);
      await expect(session.getPreviewUrl(8787)).rejects.toMatchObject({
        status: 409,
        code: "conflict",
      });
      vi.setSystemTime(deadline + 1000);
      await expect(session.getPreviewUrl(8787)).rejects.toMatchObject({
        status: 409,
        code: "conflict",
      });
    } finally {
      vi.setSystemTime(now);
      await session.close();
    }
    await expect(session.getPreviewUrl(8787)).rejects.toMatchObject({
      status: 409,
      code: "conflict",
      message: 'Session is "closed", must be "ready"',
    });
    expect(getPreviewUrl).toHaveBeenCalledTimes(4);
  });

  it("passes an AbortSignal to the provider preview request and stops waiting when aborted", async () => {
    let resolvePreview!: (preview: PreviewUrl) => void;
    const previewResult = new Promise<PreviewUrl>((resolve) => {
      resolvePreview = resolve;
    });
    const getPreviewUrl = vi.fn(() => previewResult);
    const { adapters } = makeMockRegistry({
      blaxel: {
        createSessionSandbox: async () => ({
          ...makeNoopSessionSandbox(),
          getPreviewUrl,
        }),
      },
    });
    const session = await createKubikClient({ adapters }).sessions.create({
      provider: "blaxel",
    });
    const controller = new AbortController();
    try {
      const pending = session.getPreviewUrl(8787, {
        signal: controller.signal,
      });
      expect(getPreviewUrl).toHaveBeenCalledWith(
        8787,
        expect.objectContaining({ signal: controller.signal }),
      );
      controller.abort();
      await expect(pending).rejects.toMatchObject({
        status: 499,
        code: "aborted",
      });
      await expect(
        session.getPreviewUrl(8787, { signal: controller.signal }),
      ).rejects.toMatchObject({ status: 499, code: "aborted" });
      expect(getPreviewUrl).toHaveBeenCalledTimes(1);
    } finally {
      resolvePreview({
        url: "https://preview.example/",
        access: "public",
        port: 8787,
        expiresAt: null,
      });
      await session.close();
    }
  });

  it.each([
    { status: 503, code: "provider_infra_error", retryable: true },
    { status: 422, code: "preview_unsupported", retryable: false },
  ])(
    "scrubs credentials from standalone $code preview errors",
    async ({ status, code, retryable }) => {
      const sandbox = makeNoopSessionSandbox();
      sandbox.getPreviewUrl = async () => {
        throw new ProviderAdapterError(
          "daytona",
          retryable ? "infra" : "setup",
          "https://8787-yp5whgshhzlabiew.daytonaproxy01.net " +
            "https://8787-agrkpzjoy4l5ri4eycvvcvz2iy.instabox.tech?_token=secret123 " +
            "bl_preview_token=fixture-query X-Daytona-Preview-Token: fixture-header " +
            'Bearer fixture-bearer dtn_fixture-key {"x-blaxel-preview-token":"fixture-json"}',
          status,
          retryable ? undefined : "preview_unsupported",
        );
      };
      const { adapters } = makeMockRegistry({
        daytona: { createSessionSandbox: async () => sandbox },
      });
      const session = await createKubikClient({ adapters }).sessions.create({
        provider: "daytona",
      });
      try {
        const result = session.getPreviewUrl(8787);
        await expect(result).rejects.toThrow(KubikError);
        await expect(result).rejects.toMatchObject({
          status,
          code,
          retryable,
          message:
            "https://8787-[REDACTED].daytonaproxy01.net " +
            "https://8787-[REDACTED].instabox.tech?_token=[REDACTED] " +
            "bl_preview_token=[REDACTED] X-Daytona-Preview-Token: [REDACTED] " +
            'Bearer [REDACTED] [REDACTED] {"x-blaxel-preview-token":"[REDACTED]"}',
        });
      } finally {
        await session.close();
      }
    },
  );

  it.each([false, true])(
    "maps unsupported standalone previews to 422 (adapter method present: %s)",
    async (supportsPreview) => {
      const sandbox = makeNoopSessionSandbox();
      if (supportsPreview) {
        sandbox.getPreviewUrl = async () => {
          throw new ProviderAdapterError(
            "boxd",
            "setup",
            "Boxd supports public previews only",
            422,
            "preview_unsupported",
          );
        };
      }
      const { adapters } = makeMockRegistry({
        boxd: { createSessionSandbox: async () => sandbox },
      });
      const kubik = createKubikClient({ adapters });
      const session = await kubik.sessions.create({ provider: "boxd" });
      try {
        const result = session.getPreviewUrl(8787, { access: "signed" });
        await expect(result).rejects.toThrow(KubikError);
        await expect(result).rejects.toMatchObject({
          status: 422,
          code: "preview_unsupported",
          retryable: false,
        });
      } finally {
        await session.close();
      }
    },
  );

  it("enters standalone mode when baseUrl/apiKey are omitted and still validates partial remote options", async () => {
    const standalone = createKubikClient({ env: {} });
    const providers = await standalone.providers();
    expect(providers).toHaveLength(12);
    expect(providers.map((p) => p.providerId)).toContain("luxor");
    expect(providers.map((p) => p.providerId)).toContain("modal");
    expect(providers.map((p) => p.providerId)).toContain("vercel");
    expect(providers.map((p) => p.providerId)).toContain("sprites");
    expect(providers.map((p) => p.providerId)).toContain("archil");
    expect(providers.map((p) => p.providerId)).toContain("boat");
    expect(providers.every((p) => p.status === "unconfigured")).toBe(true);

    const preview = await standalone.routePreview();
    expect(preview.providerId).toBeNull();
    expect(preview.reason).toBe("No configured providers available");

    const zeroArgs = createKubikClient();
    expect(await zeroArgs.providers()).toHaveLength(12);

    // Passing only baseUrl or only apiKey still routes through remote validation.
    expect(() =>
      createKubikClient({
        baseUrl: "https://kubik.example",
      } as unknown as Parameters<typeof createKubikClient>[0]),
    ).toThrow("KubikClientOptions.apiKey must be a non-empty string");

    expect(() =>
      createKubikClient({
        apiKey: "kbk_only",
      } as unknown as Parameters<typeof createKubikClient>[0]),
    ).toThrow("KubikClientOptions.baseUrl must be a non-empty string");
  });

  it("requires explicit Docker opt-in and never unlocks it through Session BYOK", async () => {
    const env = { DOCKER_HOST: "tcp://127.0.0.1:2375" };
    expect(
      (await createKubikClient({ env }).routePreview()).providerId,
    ).toBeNull();
    for (const options of [
      { docker: true },
      { docker: { networkMode: "none" } },
      { env: { KUBIK_DOCKER_ENABLED: "TrUe" } },
    ]) {
      const client = createKubikClient({ env, ...options });
      expect(await client.routePreview({ size: "xlarge" })).toMatchObject({
        providerId: "docker",
        estimatedCostUsd: 0,
        resources: { vcpu: 8, memoryGb: 16 },
      });
      expect(
        await client.plan({ kind: "session", require: ["ports"] }),
      ).toMatchObject({ ok: false, reason: "capabilities_unsupported" });
      expect(
        (
          await client.plan({
            kind: "session",
            byok: { daytonaApiKey: "test" },
          })
        ).placement?.providerId,
      ).toBe("daytona");
    }
  });

  it("fails over to cloud on Docker connection refusal and cools down repeated failures", async () => {
    const { adapters } = makeMockRegistry({ daytona: { configured: true } });
    const request = vi.fn(async () => {
      throw Object.assign(new Error("connect ECONNREFUSED"), {
        code: "ECONNREFUSED",
      });
    });
    const client = createKubikClient({
      env: {},
      docker: { transport: { request } },
      adapters: { daytona: adapters.daytona },
      policy: { strategy: "cheapest" },
    });
    for (let i = 0; i < 2; i++) {
      const result = await client.run({ command: "true", runtime: "node" });
      expect(
        result.attempts.map((a) => [a.providerId, a.failureClass]),
      ).toEqual([
        ["docker", "infra"],
        ["daytona", null],
      ]);
      expect(result.run.status).toBe("succeeded");
    }
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({ path: "/images/node%3A22-slim/json" }),
    );
    expect((await client.routePreview()).providerId).toBe("daytona");
    expect(
      (await client.providers()).find((p) => p.providerId === "docker")
        ?.inCooldown,
    ).toBe(true);
  });

  it("does not replay a Docker command on a cloud Provider after losing its exec stream", async () => {
    const { adapters, createCalls } = makeMockRegistry({
      docker: {
        exec: async () => {
          throw new ProviderAdapterError(
            "docker",
            "infra",
            "Connection lost",
            502,
          );
        },
      },
      daytona: { configured: true },
    });
    const client = createKubikClient({
      env: {},
      adapters,
      policy: { strategy: "cheapest" },
    });
    const result = await client.run({ command: "echo side-effect" });
    expect(result.run.status).toBe("failed");
    expect(result.run.failureClass).toBe("infra");
    expect(createCalls.map((call) => call.providerId)).toEqual(["docker"]);
  });

  it("ranks configured providers by fastest, cheapest (10% tie band), failover_chain, and pinned provider", async () => {
    const { adapters } = makeMockRegistry({
      daytona: { configured: true },
      blaxel: { configured: true },
      instabox: { configured: true },
      boxd: { configured: false },
    });

    const kubik = createKubikClient({
      adapters,
      policy: {
        strategy: "fastest",
        chain: ["instabox", "daytona", "blaxel"],
        quickFallbackMs: 250,
      },
    });

    const fastest = await kubik.routePreview();
    expect(fastest.providerId).toBe("blaxel"); // 740 + 190 = 930ms baseline

    const cheapest = await kubik.routePreview({ policy: "cheapest" });
    expect(cheapest.providerId).toBe("instabox"); // $0.034/hr lowest

    const chain = await kubik.routePreview({ policy: "failover_chain" });
    expect(chain.providerId).toBe("instabox");
    expect(chain.quickFallbackMs).toBe(250);
    expect(chain.candidates.map((c) => c.providerId)).toEqual([
      "instabox",
      "daytona",
      "blaxel",
    ]);

    const pinned = await kubik.routePreview({ provider: "daytona" });
    expect(pinned.providerId).toBe("daytona");
    expect(pinned.strategy).toBe("pinned");
  });

  it("enforces `require` in standalone with 400 on invalid capabilities and 422 capabilities_unsupported for runs, races and sessions", async () => {
    const { adapters, createCalls } = makeMockRegistry({
      blaxel: { configured: true },
      instabox: { configured: true },
    });
    const kubik = createKubikClient({ adapters });

    for (const bad of [["teleport"], "gpu", [3]]) {
      const input = bad as unknown as Array<"gpu">;
      for (const call of [
        () => kubik.run({ command: "echo 1", require: input, wait: false }),
        () =>
          kubik.race({
            command: "echo 1",
            providers: ["blaxel", "instabox"],
            require: input,
          }),
        () => kubik.sessions.create({ require: input }),
        () => kubik.plan({ require: input }),
      ]) {
        const error = await captureKubikError(call);
        expect(error.status).toBe(400);
        expect(error.code).toBe("bad_request");
      }
    }
    expect(createCalls).toHaveLength(0);

    const unsupportedRun = await captureKubikError(() =>
      kubik.run({ command: "echo 1", provider: "blaxel", require: ["gpu"] }),
    );
    expect(unsupportedRun.status).toBe(422);
    expect(unsupportedRun.code).toBe("capabilities_unsupported");
    expect(unsupportedRun.details).toMatchObject({ require: ["gpu"] });
    expect(
      (unsupportedRun.details as { providers: unknown[] }).providers,
    ).toContainEqual({ id: "blaxel", capabilities: ["ports", "background"] });

    const unpinned = await captureKubikError(() =>
      kubik.run({ command: "echo 1", require: ["fault-injection"] }),
    );
    expect(unpinned.status).toBe(422);
    expect(unpinned.code).toBe("capabilities_unsupported");

    const unsupportedRace = await captureKubikError(() =>
      kubik.race({
        command: "echo 1",
        providers: ["blaxel", "instabox"],
        require: ["gpu"],
      }),
    );
    expect(unsupportedRace.status).toBe(422);
    expect(unsupportedRace.code).toBe("capabilities_unsupported");

    const unsupportedSession = await captureKubikError(() =>
      kubik.sessions.create({ provider: "blaxel", require: ["pause"] }),
    );
    expect(unsupportedSession.status).toBe(422);
    expect(unsupportedSession.code).toBe("capabilities_unsupported");
    expect(createCalls).toHaveLength(0);

    const detail = await kubik.run({ command: "echo gpu", require: ["gpu"] });
    expect(detail.run.selectedProvider).toBe("instabox");
    expect(detail.run.status).toBe("succeeded");
  });

  it("returns typed plans in standalone mode for runs, races and sessions without creating sandboxes", async () => {
    const { adapters, createCalls } = makeMockRegistry({
      blaxel: { configured: true },
      instabox: { configured: true },
    });
    const kubik = createKubikClient({ adapters });

    const gpu = await kubik.plan({ require: ["gpu"] });
    expect(gpu).toMatchObject({
      ok: true,
      reason: "ok",
      kind: "run",
      placement: { providerId: "instabox" },
    });
    expect(gpu.walk.find((e) => e.providerId === "blaxel")).toMatchObject({
      verdict: "skipped",
      reason: "capabilities_unsupported",
      details: { missing: ["gpu"] },
    });
    expect(gpu.walk.find((e) => e.providerId === "daytona")).toMatchObject({
      verdict: "skipped",
      reason: "unconfigured",
    });

    const none = await kubik.plan({ provider: "blaxel", require: ["pause"] });
    expect(none).toMatchObject({
      ok: false,
      reason: "capabilities_unsupported",
      placement: null,
      strategy: "pinned",
    });

    expect(
      await kubik.plan({
        kind: "race",
        providers: ["blaxel", "instabox"],
        require: ["background"],
      }),
    ).toMatchObject({ ok: true, strategy: "race" });
    expect(
      await kubik.plan({ kind: "session", ttlSeconds: 90_000 }),
    ).toMatchObject({ ok: false, reason: "ttl_unsupported" });
    expect(await kubik.plan({ size: "xlarge" })).toMatchObject({
      ok: false,
      reason: "size_unsupported",
    });
    const sizeError = await captureKubikError(() =>
      kubik.plan({ size: "giant" as SandboxSize }),
    );
    expect(sizeError.status).toBe(400);
    expect(createCalls).toHaveLength(0);
  });
  it("validates plan() input with the same 400 bad_request rules as POST /v1/plan", async () => {
    const { adapters } = makeMockRegistry({
      blaxel: { configured: true },
      instabox: { configured: true },
    });
    const kubik = createKubikClient({ adapters });
    const bad = (opts: Record<string, unknown>) =>
      captureKubikError(() => kubik.plan(opts));

    for (const opts of [
      { kind: "cluster" },
      { provider: "nope" },
      { policy: "random" },
      { size: "giant" },
      { require: ["teleport"] },
      { kind: "race" },
      { kind: "race", providers: "blaxel" },
      { kind: "race", providers: ["blaxel"] },
      { kind: "race", providers: ["blaxel", "blaxel"] },
      {
        kind: "race",
        providers: ["blaxel", "instabox", "daytona", "boxd", "luxor"],
      },
      { kind: "race", providers: ["blaxel", "nope"] },
      { kind: "run", image: "oven/bun:1.2.21-debian" },
      { kind: "session", image: "oven/bun:latest" },
      { kind: "session", ttlSeconds: 0 },
      { kind: "session", ttlSeconds: -5 },
      { kind: "session", ttlSeconds: Number.NaN },
      { kind: "session", ttlSeconds: "600" },
    ]) {
      const error = await bad(opts);
      expect(error.status, JSON.stringify(opts)).toBe(400);
      expect(error.code).toBe("bad_request");
    }

    const echoed = await bad({ provider: `kbk_${"x".repeat(200)}` });
    expect(echoed.message.length).toBeLessThanOrEqual(
      'Invalid provider ""'.length + 64,
    );

    expect(
      await kubik.plan({ provider: null, policy: undefined }),
    ).toMatchObject({ ok: true, kind: "run" });
  });

  it("honors opts.byok for Run and Session plans, skipping other Providers as byok_required", async () => {
    const { adapters } = makeMockRegistry({
      instabox: { configured: true },
      daytona: { configured: (creds) => Boolean(creds?.daytonaApiKey) },
    });
    const kubik = createKubikClient({ adapters });

    const shared = await kubik.plan({ kind: "session" });
    expect(shared).toMatchObject({
      ok: true,
      placement: { providerId: "instabox" },
    });

    const byok = await kubik.plan({
      kind: "session",
      byok: { daytonaApiKey: "dt-standalone-plan-key" },
    });
    expect(byok).toMatchObject({
      ok: true,
      placement: { providerId: "daytona" },
    });
    expect(byok.walk.find((e) => e.providerId === "instabox")).toMatchObject({
      verdict: "skipped",
      reason: "byok_required",
    });

    expect(
      await kubik.plan({
        kind: "session",
        provider: "instabox",
        byok: { daytonaApiKey: "dt-standalone-plan-key" },
      }),
    ).toMatchObject({ ok: false, reason: "byok_required" });

    for (const kind of ["run", "session"] as const) {
      for (const byok of [
        { blaxelApiKey: "bl-only" },
        { daytonaApiKey: "dt-key", modalTokenId: "ak-only" },
      ]) {
        const incomplete = await captureKubikError(() =>
          kubik.plan({ kind, byok }),
        );
        expect(incomplete.status).toBe(400);
        expect(incomplete.code).toBe("bad_request");
      }
    }

    const runPlan = await kubik.plan({
      kind: "run",
      byok: { daytonaApiKey: "dt-standalone-plan-key" },
    });
    expect(runPlan).toMatchObject({
      ok: true,
      placement: { providerId: "daytona" },
      fallbacks: [],
    });
    expect(runPlan.walk.find((e) => e.providerId === "instabox")).toMatchObject(
      { verdict: "skipped", reason: "byok_required" },
    );

    // Races always use the client's own credentials.
    expect(
      await kubik.plan({
        kind: "race",
        providers: ["instabox", "daytona"],
        byok: { daytonaApiKey: "dt-standalone-plan-key" },
      }),
    ).toMatchObject({ ok: false, reason: "no_provider" });
  });

  it.each([
    { label: "an empty object", byok: {} },
    { label: "an empty key", byok: { smolmachinesApiKey: "" } },
    { label: "an undefined key", byok: { smolmachinesApiKey: undefined } },
    { label: "a partial set", byok: { blaxelApiKey: "bl-only" } },
  ])(
    "rejects $label for Runs and Run Plans before routing",
    async ({ byok }) => {
      const configured = vi.fn((creds?: ProviderCredentials) =>
        Boolean(creds?.smolmachinesApiKey),
      );
      const { adapters, createCalls } = makeMockRegistry({
        smolmachines: { configured },
      });
      const kubik = createKubikClient({
        adapters,
        credentials: { smolmachinesApiKey: "client-supplied-test-key" },
      });
      configured.mockClear();

      for (const wait of [true, false]) {
        const error = await captureKubikError(() =>
          kubik.run({ command: "echo hi", wait, byok }),
        );
        expect(error).toMatchObject({ status: 400, code: "bad_request" });
        expect(error.message).toContain(wait ? "complete set" : "wait: true");
      }
      await expect(kubik.plan({ kind: "run", byok })).rejects.toMatchObject({
        status: 400,
        code: "bad_request",
      });
      expect(configured).not.toHaveBeenCalled();
      expect(createCalls).toHaveLength(0);
    },
  );

  it("run({ byok }) uses only the caller's Providers and credentials, like POST /v1/runs", async () => {
    const callerKey = "plain-caller-value-4411";
    const received: Array<ProviderCredentials | undefined> = [];
    let failing = true;
    const { adapters, createCalls } = makeMockRegistry({
      instabox: { configured: (creds) => !creds?.byokOnly },
      daytona: {
        configured: (creds) => Boolean(creds?.daytonaApiKey?.trim()),
        create: async (_spec, creds) => {
          received.push(creds);
          if (failing) {
            throw new ProviderAdapterError(
              "daytona",
              "infra",
              `rejected ${creds?.daytonaApiKey}`,
              503,
            );
          }
          return {
            nativeId: "dt-byok-run",
            async exec(_command, opts) {
              opts.onStdout?.(`key ${creds?.daytonaApiKey}\n`);
              return { exitCode: 0, stdout: "", stderr: "", durationMs: 5 };
            },
            async kill() {},
          };
        },
      },
    });
    const kubik = createKubikClient({ adapters });
    const byok = { daytonaApiKey: ` ${callerKey} ` };

    // Infra failures neither fail over to InstaBox nor start a Cooldown.
    for (let i = 0; i < 2; i++) {
      const failed = await kubik.run({ command: "echo hi", byok });
      expect(failed.run).toMatchObject({ status: "failed", isByok: true });
      expect(failed.attempts).toHaveLength(1);
      expect(JSON.stringify(failed)).not.toContain(callerKey);
      expect(failed.run.errorMessage).toContain("[REDACTED]");
    }
    const daytona = (await kubik.providers()).find(
      (p) => p.providerId === "daytona",
    )!;
    expect(daytona).toMatchObject({
      inCooldown: false,
      consecutiveInfraFailures: 0,
    });

    failing = false;
    const stdout: string[] = [];
    const ok = await kubik.run({
      command: "echo hi",
      byok,
      idempotencyKey: "byok-run",
      onStdout: (chunk) => stdout.push(chunk),
    });
    expect(ok.run).toMatchObject({
      status: "succeeded",
      selectedProvider: "daytona",
      isByok: true,
    });
    expect(stdout.join("")).toContain("[REDACTED]");
    expect(JSON.stringify(ok)).not.toContain(callerKey);
    expect(received).toEqual(
      Array.from({ length: 3 }, () => ({
        daytonaApiKey: callerKey,
        byokOnly: true,
      })),
    );
    expect(createCalls.every((call) => call.providerId === "daytona")).toBe(
      true,
    );

    // A retry returns the same Run; another BYOK mode conflicts.
    const retry = await kubik.run({
      command: "echo hi",
      byok,
      idempotencyKey: "byok-run",
    });
    expect(retry.run._id).toBe(ok.run._id);
    expect(received).toHaveLength(3);
    const failures = [
      [{ idempotencyKey: "byok-run" }, 409, "idempotency_conflict"],
      [{ byok, wait: false }, 400, "bad_request"],
      [{ byok: { blaxelApiKey: "bl-only" } }, 400, "bad_request"],
      [{ byok: { daytonaApiKey: "   " } }, 400, "bad_request"],
      [{ byok, provider: "instabox" }, 403, "forbidden"],
    ] as const;
    for (const [opts, status, code] of failures) {
      const error = await captureKubikError(() =>
        kubik.run({ command: "echo hi", ...opts }),
      );
      expect(error, JSON.stringify(opts)).toMatchObject({ status, code });
    }

    // Without opts.byok the client's own credentials still apply.
    const shared = await kubik.run({ command: "echo hi" });
    expect(shared.run).toMatchObject({
      selectedProvider: "instabox",
      isByok: false,
    });
  });

  it("plans Sessions at 3600s by default and a 60s minimum, like sessions.create", async () => {
    const { adapters } = makeMockRegistry({ blaxel: { configured: true } });
    const kubik = createKubikClient({ adapters });
    const hourly = PROVIDER_CATALOG.find((p) => p.id === "blaxel")!.sizeTable
      .default.hourlyUsd;

    const defaultPlan = await kubik.plan({ kind: "session" });
    expect(defaultPlan.estimatedCostUsd).toBeCloseTo(hourly, 5);
    const shortPlan = await kubik.plan({ kind: "session", ttlSeconds: 30 });
    expect(shortPlan.estimatedCostUsd).toBeCloseTo(hourly / 60, 5);
    expect(
      await kubik.plan({ kind: "session", ttlSeconds: 86_400 }),
    ).toMatchObject({ ok: true });
    expect(
      await kubik.plan({ kind: "session", ttlSeconds: 86_401 }),
    ).toMatchObject({ ok: false, reason: "ttl_unsupported" });
  });

  it("lists custom-image for oci Providers in providers() and plan routing snapshots", async () => {
    const { adapters } = makeMockRegistry({
      daytona: { configured: true },
      boxd: { configured: true },
      blaxel: { configured: true },
    });
    const kubik = createKubikClient({ adapters });
    const providers = await kubik.providers();
    const capabilitiesOf = (id: string) =>
      providers.find((p) => p.providerId === id)!.capabilities;
    expect(capabilitiesOf("daytona")).toContain("custom-image");
    expect(capabilitiesOf("boxd")).toContain("custom-image");
    expect(capabilitiesOf("blaxel")).not.toContain("custom-image");
    expect(capabilitiesOf("instabox")).not.toContain("custom-image");
    expect(capabilitiesOf("smolmachines")).toEqual([
      "ports",
      "pause",
      "background",
      "custom-image",
    ]);

    const plan = await kubik.plan({
      kind: "session",
      require: ["custom-image"],
    });
    expect(plan).toMatchObject({ ok: true });
    expect(["daytona", "boxd"]).toContain(plan.placement?.providerId);
  });

  it("routes Smol Machines for Runs and Sessions", async () => {
    const { adapters } = makeMockRegistry({
      smolmachines: {
        configured: true,
        createSessionSandbox: async () => makeNoopSessionSandbox(),
      },
    });
    const kubik = createKubikClient({
      adapters,
      policy: { strategy: "failover_chain", chain: ["smolmachines"] },
    });
    const run = await kubik.run({ command: "printf hello" });
    expect(run).toMatchObject({ run: { selectedProvider: "smolmachines" } });
    expect(await kubik.plan({ kind: "session" })).toMatchObject({
      ok: true,
      placement: { providerId: "smolmachines" },
    });
    expect(
      await kubik.plan({ kind: "session", require: ["background"] }),
    ).toMatchObject({ ok: true, placement: { providerId: "smolmachines" } });
    const session = await kubik.sessions.create({
      provider: "smolmachines",
      require: ["background"],
    });
    try {
      expect(session.info.selectedProvider).toBe("smolmachines");
    } finally {
      await session.close();
    }
  });

  it.each(["ports", "background"] as const)(
    "places a standalone Session that requires %s on Smol Machines",
    async (capability) => {
      const { adapters } = makeMockRegistry({
        smolmachines: {
          configured: true,
          createSessionSandbox: async () => makeNoopSessionSandbox(),
        },
        daytona: { configured: true },
      });
      const client = createKubikClient({
        adapters,
        policy: {
          strategy: "failover_chain",
          chain: ["smolmachines", "daytona"],
        },
      });
      const require = [capability];
      expect(await client.plan({ kind: "session", require })).toMatchObject({
        ok: true,
        placement: { providerId: "smolmachines" },
      });
      const session = await client.sessions.create({ require });
      try {
        expect(session.info.selectedProvider).toBe("smolmachines");
      } finally {
        await session.close();
      }
    },
  );

  it.each(["smolmachines", "modal"] as const)(
    "clamps standalone %s Sessions to the handle's hardDeadlineAt",
    async (providerId) => {
      const start = Date.now();
      let machineDeadline = 0;
      const renewTtl = vi.fn(async (_ttl: number) => ({
        providerRenewed: false,
      }));
      const { adapters } = makeMockRegistry({
        [providerId]: {
          configured: true,
          createSessionSandbox: async (spec: SessionCreateSpec) => {
            machineDeadline = Date.now() + spec.maxTtlSeconds * 1000;
            return {
              ...makeNoopSessionSandbox(),
              hardDeadlineAt: machineDeadline,
              renewTtl,
            };
          },
        },
      });
      const client = createKubikClient({ adapters });
      vi.useFakeTimers();
      vi.setSystemTime(start);
      try {
        const session = await client.sessions.create({
          provider: providerId,
          ttlSeconds: 86_400,
        });
        try {
          vi.setSystemTime(machineDeadline - 5_000);
          await expect(session.renewTtl(600)).resolves.toMatchObject({
            ttlSeconds: 5,
            ttlDeadlineAt: machineDeadline,
            providerRenewed: false,
          });
          expect(renewTtl).toHaveBeenCalledWith(5, start);
          vi.setSystemTime(machineDeadline);
          await expect(session.renewTtl(600)).rejects.toMatchObject({
            code: "conflict",
          });
        } finally {
          await session.close();
        }
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("returns 409 idempotency_conflict when require differs on Runs, Races and Sessions", async () => {
    const { adapters } = makeMockRegistry({
      blaxel: {
        configured: true,
        createSessionSandbox: async () => makeNoopSessionSandbox(),
      },
      instabox: { configured: true },
    });
    const kubik = createKubikClient({ adapters });

    await kubik.run({
      command: "echo 1",
      idempotencyKey: "run-require",
      require: ["ports"],
      wait: false,
    });
    const sameRun = await kubik.run({
      command: "echo 1",
      idempotencyKey: "run-require",
      require: ["ports", "ports"],
      wait: false,
    });
    expect(sameRun.deduplicated).toBe(true);
    const conflictingRun = await captureKubikError(() =>
      kubik.run({
        command: "echo 1",
        idempotencyKey: "run-require",
        require: ["ports", "background"],
        wait: false,
      }),
    );
    expect(conflictingRun.status).toBe(409);
    expect(conflictingRun.code).toBe("idempotency_conflict");

    await kubik.race({
      command: "echo 1",
      providers: ["blaxel", "instabox"],
      idempotencyKey: "race-require",
    });
    const emptyRequire = await kubik.race({
      command: "echo 1",
      providers: ["blaxel", "instabox"],
      idempotencyKey: "race-require",
      require: [],
    });
    expect(emptyRequire.deduplicated).toBe(true);
    const conflictingRace = await captureKubikError(() =>
      kubik.race({
        command: "echo 1",
        providers: ["blaxel", "instabox"],
        idempotencyKey: "race-require",
        require: ["ports"],
      }),
    );
    expect(conflictingRace.status).toBe(409);
    expect(conflictingRace.code).toBe("idempotency_conflict");

    const session = await kubik.sessions.create({
      provider: "blaxel",
      idempotencyKey: "session-require",
      require: ["ports"],
    });
    expect(session.info.require).toEqual(["ports"]);
    const conflictingSession = await captureKubikError(() =>
      kubik.sessions.create({
        provider: "blaxel",
        idempotencyKey: "session-require",
        require: ["background"],
      }),
    );
    expect(conflictingSession.status).toBe(409);
    expect(conflictingSession.code).toBe("idempotency_conflict");
    await session.close();
  });

  it.each([
    { surface: "run" as const, idempotencyKey: "matrix-run" },
    { surface: "race" as const, idempotencyKey: "matrix-race" },
    { surface: "session" as const, idempotencyKey: "matrix-session" },
  ])(
    "standalone $surface: same require dedupes (reordered, duplicated), changed require returns 409",
    async ({ surface, idempotencyKey }) => {
      const { adapters } = makeMockRegistry({
        blaxel: {
          configured: true,
          createSessionSandbox: async () => makeNoopSessionSandbox(),
        },
        instabox: { configured: true },
      });
      const kubik = createKubikClient({ adapters });
      const submit = (require: Array<"ports" | "background">) => {
        if (surface === "run") {
          return kubik.run({
            command: "echo 1",
            idempotencyKey,
            require,
            wait: false,
          });
        }
        if (surface === "race") {
          return kubik.race({
            command: "echo 1",
            providers: ["blaxel", "instabox"],
            idempotencyKey,
            require,
          });
        }
        return kubik.sessions.create({
          provider: "blaxel",
          idempotencyKey,
          require,
        });
      };

      const first = await submit(["ports"]);
      const replay = await submit(["ports", "ports"]);
      if (surface === "session") {
        expect((replay as SessionHandle).id).toBe((first as SessionHandle).id);
        await (first as SessionHandle).close();
      } else if (surface === "race") {
        expect((replay as RaceCreated).raceId).toBe(
          (first as RaceCreated).raceId,
        );
        expect((replay as RaceCreated).deduplicated).toBe(true);
      } else {
        expect((replay as RunSubmitted).runId).toBe(
          (first as RunSubmitted).runId,
        );
        expect((replay as RunSubmitted).deduplicated).toBe(true);
      }
      await expect(submit(["ports", "background"])).rejects.toMatchObject({
        status: 409,
        code: "idempotency_conflict",
      });
    },
  );

  it("skips a Provider in Cooldown for unpinned standalone Plans but allows pinning it", async () => {
    vi.useFakeTimers();
    try {
      const { adapters } = makeMockRegistry({
        daytona: {
          configured: true,
          create: async () => {
            throw new ProviderAdapterError("daytona", "infra", "failure", 503);
          },
        },
        blaxel: { configured: true },
      });
      const kubik = createKubikClient({
        adapters,
        policy: { strategy: "failover_chain", chain: ["daytona", "blaxel"] },
      });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const run = await kubik.run({ command: `fail ${attempt}` });
        expect(run.attempts[0]).toMatchObject({
          providerId: "daytona",
          failureClass: "infra",
        });
      }

      const cooled = await kubik.plan();
      expect(cooled.walk).toContainEqual(
        expect.objectContaining({
          providerId: "daytona",
          verdict: "skipped",
          reason: "cooldown",
        }),
      );
      await expect(kubik.plan({ provider: "daytona" })).resolves.toMatchObject({
        ok: true,
        placement: { providerId: "daytona" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("shares plan() validation, combined filters and BYOK rules with POST /v1/plan", async () => {
    const { adapters } = makeMockRegistry({
      daytona: { configured: (creds) => Boolean(creds?.daytonaApiKey) },
      instabox: { configured: true },
      luxor: { configured: true },
      blaxel: { configured: true },
    });
    const kubik = createKubikClient({ adapters });

    for (const opts of [
      { kind: "cluster" },
      { provider: "nope" },
      { size: "giant" },
      { require: ["teleport"] },
      { kind: "race", providers: ["blaxel"] },
      { kind: "run", image: "oven/bun:1.2.21-debian" },
      { kind: "session", ttlSeconds: 0 },
    ]) {
      await expect(
        kubik.plan(opts as Parameters<typeof kubik.plan>[0]),
      ).rejects.toMatchObject({ status: 400, code: "bad_request" });
    }

    await expect(
      kubik.plan({ size: "xlarge", require: ["gpu"] }),
    ).resolves.toMatchObject({
      ok: false,
      reason: "capabilities_unsupported",
    });

    await expect(
      kubik.plan({
        kind: "session",
        byok: { daytonaApiKey: "dt-parity-key" },
      }),
    ).resolves.toMatchObject({
      ok: true,
      placement: { providerId: "daytona" },
    });
    const runWithByok = await kubik.plan({
      kind: "run",
      byok: { daytonaApiKey: "dt-parity-key" },
    });
    expect(runWithByok).toMatchObject({
      ok: true,
      placement: { providerId: "daytona" },
    });
    expect(runWithByok.walk).toContainEqual(
      expect.objectContaining({
        providerId: "blaxel",
        reason: "byok_required",
      }),
    );

    const blaxelHourly = PROVIDER_CATALOG.find((p) => p.id === "blaxel")!
      .sizeTable.default.hourlyUsd;
    const session = await kubik.plan({ kind: "session", provider: "blaxel" });
    expect(session.estimatedCostUsd).toBeCloseTo(blaxelHourly, 5);
    const shortSession = await kubik.plan({
      kind: "session",
      provider: "blaxel",
      ttlSeconds: 30,
    });
    expect(shortSession.estimatedCostUsd).toBeCloseTo(blaxelHourly / 60, 5);
  });

  it("returns 422 capabilities_unsupported (not no_eligible_provider) for combined size, image and capability filters", async () => {
    const { adapters } = makeMockRegistry({
      daytona: { configured: true },
      instabox: { configured: true },
      luxor: { configured: true },
    });
    const kubik = createKubikClient({ adapters });

    const plan = await kubik.plan({ size: "xlarge", require: ["gpu"] });
    expect(plan).toMatchObject({
      ok: false,
      reason: "capabilities_unsupported",
    });
    const run = await captureKubikError(() =>
      kubik.run({
        command: "echo 1",
        size: "xlarge",
        require: ["gpu"],
        wait: false,
      }),
    );
    expect(run.status).toBe(422);
    expect(run.code).toBe("capabilities_unsupported");

    const image = "oven/bun:1.2.21-debian";
    const imagePlan = await kubik.plan({
      kind: "session",
      image,
      require: ["gpu"],
    });
    expect(imagePlan).toMatchObject({
      ok: false,
      reason: "capabilities_unsupported",
    });
    const session = await captureKubikError(() =>
      kubik.sessions.create({ image, require: ["gpu"] }),
    );
    expect(session.status).toBe(422);
    expect(session.code).toBe("capabilities_unsupported");
  });
  it("executes runs synchronously and asynchronously, streams chunks, deduplicates by idempotencyKey, filters afterSeq, and kills active runs", async () => {
    let releaseSlowExec!: () => void;
    const { adapters, createCalls, killCalls } = makeMockRegistry({
      blaxel: {
        configured: true,
        exec: async (_command, opts) => {
          opts.onStdout?.("chunk-1\n");
          opts.onStderr?.("warn-1\n");
          opts.onStdout?.("chunk-2\n");
          return {
            exitCode: 0,
            stdout: "chunk-1\nchunk-2\n",
            stderr: "warn-1\n",
            durationMs: 18,
          };
        },
      },
      daytona: {
        configured: true,
        exec: async () => {
          await new Promise<void>((resolve) => {
            releaseSlowExec = resolve;
          });
          return { exitCode: 0, stdout: "", stderr: "", durationMs: 50 };
        },
      },
    });

    const kubik = createKubikClient({
      adapters,
      policy: { strategy: "fastest" },
    });

    const out: string[] = [];
    const err: string[] = [];
    const done = await kubik.run({
      command: "echo hi",
      idempotencyKey: "run-idem-1",
      onStdout: (c) => out.push(c),
      onStderr: (c) => err.push(c),
    });

    expect(done.run.status).toBe("succeeded");
    expect(done.run.selectedProvider).toBe("blaxel");
    expect(done.run.costUsd).toBeGreaterThan(0);
    expect(done.leases[0].status).toBe("released");
    // Stream redaction holds short chunks back, so both stdout chunks flush
    // as one merged chunk before completion; plain output stays intact.
    expect(out).toEqual(["chunk-1\nchunk-2\n"]);
    expect(err).toEqual(["warn-1\n"]);
    expect(killCalls).toContain(done.leases[0].sandboxRef);

    // Idempotent replay returns existing run without booting again
    const replay = await kubik.run({
      command: "echo hi",
      wait: false,
      idempotencyKey: "run-idem-1",
    });
    expect(replay.runId).toBe(done.run._id);
    expect(replay.deduplicated).toBe(true);
    expect(createCalls).toHaveLength(1);

    // Cursor filtering via getRun(..., { afterSeq })
    const fullDetail = await kubik.getRun(done.run._id);
    const deltaDetail = await kubik.getRun(done.run._id, { afterSeq: 2 });
    expect(deltaDetail.logs.length).toBeLessThan(fullDetail.logs.length);
    expect(deltaDetail.logs.every((l) => l.seq > 2)).toBe(true);

    // wait: false + kill()
    const asyncRun = await kubik.run({
      command: "sleep 30",
      provider: "daytona",
      wait: false,
    });
    expect(asyncRun.status).toBe("queued");

    // Yield one tick so create() resolves and activeHandle attaches
    await new Promise((resolve) => setTimeout(resolve, 10));
    const killed = await kubik.kill(asyncRun.runId);
    expect(killed.status).toBe("killed");
    expect(killed.alreadyTerminal).toBe(false);
    releaseSlowExec?.();
  });

  it("redacts a secret split across consecutive stdout chunks in standalone runs while plain output survives intact", async () => {
    const byokSecret = "zq_NoPrefixSecret31";
    const { adapters } = makeMockRegistry({
      daytona: {
        configured: true,
        exec: async (_command, opts) => {
          opts.onStdout?.(`leaking ${byokSecret.slice(0, 10)}`);
          opts.onStdout?.(`${byokSecret.slice(10)} in clear text\n`);
          opts.onStderr?.(`warn ${byokSecret}\n`);
          return {
            exitCode: 0,
            stdout: `leaking ${byokSecret} in clear text\n`,
            stderr: "",
            durationMs: 5,
          };
        },
      },
    });

    const kubik = createKubikClient({
      adapters,
      credentials: { daytonaApiKey: byokSecret },
      policy: { strategy: "fastest" },
    });

    const out: string[] = [];
    const err: string[] = [];
    const detail = await kubik.run({
      command: "echo leak",
      onStdout: (c) => out.push(c),
      onStderr: (c) => err.push(c),
    });

    expect(detail.run.status).toBe("succeeded");
    const stdoutText = out.join("");
    expect(stdoutText).not.toContain(byokSecret);
    expect(stdoutText).not.toContain(byokSecret.slice(0, 10));
    expect(stdoutText).toBe("leaking [REDACTED] in clear text\n");
    expect(err.join("")).toBe("warn [REDACTED]\n");

    const logText = detail.logs
      .filter((l) => l.stream === "stdout")
      .map((l) => l.text)
      .join("");
    expect(logText).not.toContain(byokSecret);
    expect(logText).toContain("[REDACTED]");
    expect(logText).toContain("in clear text");
  });

  it("enforces failover on infra errors, puts repeat-failing providers in 60s cooldown, and stops immediately on setup or command errors", async () => {
    vi.useFakeTimers();
    try {
      let daytonaAttempts = 0;
      let lateKillResolved = false;

      const { adapters, createCalls } = makeMockRegistry({
        daytona: {
          configured: true,
          create: async (spec) => {
            daytonaAttempts += 1;
            if (daytonaAttempts <= 2) {
              throw new ProviderAdapterError(
                "daytona",
                "infra",
                "503 upstream",
                503,
              );
            }
            // Slow boot to trigger quickFallbackMs stall hedge
            await new Promise((resolve) => setTimeout(resolve, 200));
            return {
              nativeId: `late_${spec.runId}`,
              async exec() {
                return { exitCode: 0, stdout: "ok", stderr: "", durationMs: 5 };
              },
              async kill() {
                lateKillResolved = true;
              },
            };
          },
        },
        blaxel: {
          configured: true,
          exec: async (command) => {
            if (command === "exit 42") {
              return {
                exitCode: 42,
                stdout: "",
                stderr: "boom",
                durationMs: 5,
              };
            }
            return {
              exitCode: 0,
              stdout: "fallback-ok",
              stderr: "",
              durationMs: 5,
            };
          },
        },
        instabox: {
          configured: true,
          create: async () => {
            throw new ProviderAdapterError(
              "instabox",
              "setup",
              "bad api key",
              401,
            );
          },
        },
      });

      const kubik = createKubikClient({
        adapters,
        policy: {
          strategy: "failover_chain",
          chain: ["daytona", "blaxel"],
          quickFallbackMs: 25,
        },
      });

      // 1st infra failure fails over from daytona -> blaxel
      const r1 = await kubik.run({ command: "echo 1" });
      expect(r1.run.status).toBe("succeeded");
      expect(r1.attempts.map((a) => [a.providerId, a.status])).toEqual([
        ["daytona", "failed"],
        ["blaxel", "succeeded"],
      ]);

      // 2nd infra failure puts daytona in 60s cooldown
      const r2 = await kubik.run({ command: "echo 2" });
      expect(r2.run.status).toBe("succeeded");
      const providersAfterTwoFailures = await kubik.providers();
      const daytonaInfo = providersAfterTwoFailures.find(
        (p) => p.providerId === "daytona",
      )!;
      expect(daytonaInfo.inCooldown).toBe(true);
      expect(daytonaInfo.status).toBe("cooldown");

      const previewDuringCooldown = await kubik.routePreview();
      expect(previewDuringCooldown.providerId).toBe("blaxel");

      // Advance past 60s cooldown so daytona is eligible again, then trigger quickFallbackMs stall
      await vi.advanceTimersByTimeAsync(61_000);
      const stallRunPromise = kubik.run({ command: "echo stall" });
      await vi.advanceTimersByTimeAsync(250);
      const stallRun = await stallRunPromise;
      expect(stallRun.run.status).toBe("succeeded");
      expect(stallRun.run.selectedProvider).toBe("blaxel");
      expect(lateKillResolved).toBe(true);

      // Setup error fails immediately with no failover
      const setupFail = await kubik.run({
        command: "echo setup",
        provider: "instabox",
      });
      expect(setupFail.run.status).toBe("failed");
      expect(setupFail.run.failureClass).toBe("setup");
      expect(setupFail.attempts).toHaveLength(1);

      // Command non-zero exit never retries on another provider (fastest ranks blaxel #1, daytona #2)
      const prevCallCount = createCalls.length;
      const cmdFail = await kubik.run({
        command: "exit 42",
        policy: "fastest",
      });
      expect(cmdFail.run.status).toBe("failed");
      expect(cmdFail.run.failureClass).toBe("command");
      expect(cmdFail.run.exitCode).toBe(42);
      expect(cmdFail.attempts).toHaveLength(1);
      expect(createCalls.length).toBe(prevCallCount + 1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("races 2+ providers in parallel and computes fastest/cheapest winners", async () => {
    const { adapters } = makeMockRegistry({
      blaxel: {
        configured: true,
        exec: async () => ({
          exitCode: 0,
          stdout: "blaxel",
          stderr: "",
          durationMs: 10,
        }),
      },
      instabox: {
        configured: true,
        exec: async () => {
          await new Promise((resolve) => setTimeout(resolve, 25));
          return {
            exitCode: 0,
            stdout: "instabox",
            stderr: "",
            durationMs: 30,
          };
        },
      },
    });

    const kubik = createKubikClient({ adapters });

    const invalidRace = await captureKubikError(() =>
      kubik.race({ command: "echo 1", providers: ["blaxel"] }),
    );
    expect(invalidRace.status).toBe(400);

    const created = await kubik.race({
      command: "uname -s",
      providers: ["blaxel", "instabox"],
      idempotencyKey: "standalone-race-1",
    });
    expect(created.runIds).toHaveLength(2);

    // Wait for both lanes to finish
    await new Promise((resolve) => setTimeout(resolve, 60));
    const detail = await kubik.getRace(created.raceId);
    expect(detail.status).toBe("completed");
    expect(detail.fastestProviderId).toBe("blaxel");
    expect(detail.cheapestProviderId).toBe("instabox");
    expect(detail.lanes).toHaveLength(2);
  });

  it("supports standalone sessions lifecycle: boot failover, await using settlement, exec, detached streaming/429, files/archives, renewTtl", async () => {
    const storedFiles = new Map<string, Uint8Array>();
    let pollStep = 0;

    const makeMockSessionHandle = (nativeId: string): SessionSandboxHandle => ({
      nativeId,
      async exec(command) {
        return {
          exitCode: 0,
          stdout: `exec:${command}`,
          stderr: "",
          durationMs: 8,
        };
      },
      async startDetached(command) {
        return { remoteCommandRef: `job:${command}`, pid: 101 };
      },
      async pollDetached(
        _ref: string,
        opts: DetachedPollOptions,
      ): Promise<DetachedPollResult> {
        pollStep += 1;
        if (pollStep === 1) {
          return {
            status: "running",
            stdoutChunk: "step-1\n",
            stderrChunk: "",
            nextStdoutOffset: opts.stdoutOffset + 7,
            nextStderrOffset: opts.stderrOffset,
          };
        }
        return {
          status: "exited",
          exitCode: 0,
          stdoutChunk: "step-2\n",
          stderrChunk: "warn-step\n",
          nextStdoutOffset: opts.stdoutOffset + 7,
          nextStderrOffset: opts.stderrOffset + 10,
        };
      },
      async killDetached() {},
      async writeFile(path, bytes) {
        storedFiles.set(path, bytes);
      },
      async readFile(path) {
        return storedFiles.get(path) ?? new Uint8Array(0);
      },
      async uploadArchive(dir, bytes) {
        storedFiles.set(`archive:${dir}`, bytes);
      },
      async downloadArchive(dir) {
        return storedFiles.get(`archive:${dir}`) ?? new Uint8Array([1, 2]);
      },
      async renewTtl(ttlSeconds) {
        return { providerRenewed: true, note: `renewed:${ttlSeconds}` };
      },
      async getUsageSummary() {
        return { costUsd: 0.012345, exact: true, currency: "usd" };
      },
      async kill() {},
    });

    const { adapters } = makeMockRegistry({
      daytona: {
        configured: true,
        createSessionSandbox: async () => {
          throw new ProviderAdapterError(
            "daytona",
            "infra",
            "boot timeout",
            504,
          );
        },
      },
      instabox: {
        configured: true,
        createSessionSandbox: async (spec) =>
          makeMockSessionHandle(`ib_${spec.sessionId}`),
      },
    });

    const kubik = createKubikClient({
      adapters,
      policy: { strategy: "failover_chain", chain: ["daytona", "instabox"] },
      pollIntervalMs: 1,
    });

    let capturedSessionId = "";
    {
      await using session = await kubik.sessions.create({
        ttlSeconds: 300,
      });
      capturedSessionId = session.id;
      expect(session.info.selectedProvider).toBe("instabox");

      await session.files.write("/tmp/demo.txt", "standalone-ok");
      expect(await session.files.readText("/tmp/demo.txt")).toBe(
        "standalone-ok",
      );

      await session.files.uploadArchive("/tmp/app", new Uint8Array([9, 8]));
      expect(
        Array.from(await session.files.downloadArchive("/tmp/app")),
      ).toEqual([9, 8]);

      const traversalErr = await captureKubikError(() =>
        session.files.write("/tmp/../escape", "bad"),
      );
      expect(traversalErr.status).toBe(400);

      const tooBigErr = await captureKubikError(() =>
        session.files.write("/tmp/huge.bin", new Uint8Array(26 * 1024 * 1024)),
      );
      expect(tooBigErr.status).toBe(413);
      expect(tooBigErr.code).toBe("payload_too_large");

      const fg = await session.exec("echo hi", { cwd: "/tmp" });
      expect(fg.stdout).toBe("exec:echo hi");

      const renewed = await session.renewTtl(600);
      expect(renewed.providerRenewed).toBe(true);
      expect(renewed.ttlSeconds).toBe(600);

      const cmd = await session.startCommand("long-job");
      const outChunks: string[] = [];
      const errChunks: string[] = [];
      const finished = await cmd.wait({
        onStdout: (c) => outChunks.push(c),
        onStderr: (c) => errChunks.push(c),
      });
      expect(finished.command.status).toBe("succeeded");
      expect(outChunks).toEqual(["step-1\n", "step-2\n"]);
      expect(errChunks).toEqual(["warn-step\n"]);

      // Enforce 4-command concurrency limit
      const runningCmds = await Promise.all([
        session.startCommand("bg-1"),
        session.startCommand("bg-2"),
        session.startCommand("bg-3"),
        session.startCommand("bg-4"),
      ]);
      const capErr = await captureKubikError(() =>
        session.startCommand("bg-5"),
      );
      expect(capErr.status).toBe(429);
      expect(capErr.code).toBe("concurrency_limit");
      await runningCmds[0].kill();
    }

    const detailAfterDispose = await kubik.sessions.get(capturedSessionId);
    expect(detailAfterDispose.session.status).toBe("closed");
    expect(detailAfterDispose.session.costSettled).toBe(true);
    expect(detailAfterDispose.session.settledCostUsd).toBe(0.012345);
    expect(await kubik.sessions.list({ limit: 1 })).toHaveLength(1);
  });

  it("reports clear setup error when an optional provider SDK package is missing", async () => {
    const err = await (async () => {
      try {
        await importOptionalPackage(
          "@kubik-nonexistent/missing-pkg-xyz",
          "daytona",
          "Daytona",
        );
      } catch (caught) {
        return caught;
      }
      throw new Error("Expected ProviderAdapterError");
    })();

    expect(err).toBeInstanceOf(ProviderAdapterError);
    const adapterErr = err as ProviderAdapterError;
    expect(adapterErr.providerId).toBe("daytona");
    expect(adapterErr.failureClass).toBe("setup");
    expect(adapterErr.message).toContain(
      "npm install @kubik-nonexistent/missing-pkg-xyz",
    );
  });

  it("terminates active cmd.wait() promises cleanly when session closes, kills, or TTL expires", async () => {
    vi.useFakeTimers();
    const { adapters } = makeMockRegistry({
      daytona: {
        configured: true,
        createSessionSandbox: async (spec) => ({
          nativeId: `dt-${spec.sessionId}`,
          async exec() {
            return { exitCode: 0, stdout: "", stderr: "", durationMs: 5 };
          },
          async startDetached(command) {
            return { remoteCommandRef: `ref-${command}` };
          },
          async pollDetached(_ref, opts) {
            return {
              status: "running",
              stdoutChunk: "",
              stderrChunk: "",
              nextStdoutOffset: opts.stdoutOffset,
              nextStderrOffset: opts.stderrOffset,
            };
          },
          async killDetached() {},
          async writeFile() {},
          async readFile() {
            return new Uint8Array(0);
          },
          async uploadArchive() {},
          async downloadArchive() {
            return new Uint8Array(0);
          },
          async renewTtl() {
            return { providerRenewed: false };
          },
          async kill() {},
        }),
      },
    });

    const kubik = createKubikClient({
      adapters,
      pollIntervalMs: 10,
      policy: { strategy: "fastest" },
    });

    // 1. Close terminates in-flight detached wait
    const s1 = await kubik.sessions.create({ ttlSeconds: 60 });
    const c1 = await s1.startCommand("tail -f /dev/null");
    const waitClose = c1.wait({ timeoutMs: 60_000 });
    await vi.advanceTimersByTimeAsync(25);
    await s1.close();
    await vi.advanceTimersByTimeAsync(25);
    const closedDetail = await waitClose;
    expect(closedDetail.command.status).toBe("killed");

    // 2. TTL expiry transitions in-flight detached wait to timed_out
    const s2 = await kubik.sessions.create({ ttlSeconds: 60 });
    const c2 = await s2.startCommand("sleep 999");
    const waitTtl = c2.wait({ timeoutMs: 120_000 });
    await vi.advanceTimersByTimeAsync(60_050);
    const timedOutDetail = await waitTtl;
    expect(timedOutDetail.command.status).toBe("timed_out");
    expect(timedOutDetail.command.errorMessage).toBe(
      "Parent session TTL expired",
    );
  });

  it("keeps medianExecMs isolated from session bootMs and isolates per-session opts.byok", async () => {
    const receivedCreds: Array<ProviderCredentials | undefined> = [];
    let daytonaCalls = 0;

    const { adapters } = makeMockRegistry({
      instabox: {
        configured: (creds) => !creds?.byokOnly,
        createSessionSandbox: async () => {
          throw new Error(
            "Should not route to ambient instabox during daytona opts.byok",
          );
        },
      },
      daytona: {
        configured: (creds) => Boolean(creds?.daytonaApiKey?.trim()),
        createSessionSandbox: async (spec, creds) => {
          receivedCreds.push(creds);
          daytonaCalls += 1;
          if (daytonaCalls <= 2) {
            throw new ProviderAdapterError(
              "daytona",
              "infra",
              "transient 503",
              503,
            );
          }
          return {
            nativeId: `dt-${spec.sessionId}`,
            async exec() {
              return { exitCode: 0, stdout: "", stderr: "", durationMs: 5 };
            },
            async startDetached() {
              return { remoteCommandRef: "r1" };
            },
            async pollDetached(_r, opts) {
              return {
                status: "exited",
                exitCode: 0,
                stdoutChunk: "",
                stderrChunk: "",
                nextStdoutOffset: opts.stdoutOffset,
                nextStderrOffset: opts.stderrOffset,
              };
            },
            async killDetached() {},
            async writeFile() {},
            async readFile() {
              return new Uint8Array(0);
            },
            async uploadArchive() {},
            async downloadArchive() {
              return new Uint8Array(0);
            },
            async renewTtl() {
              return { providerRenewed: false };
            },
            async kill() {},
          };
        },
      },
    });

    const kubik = createKubikClient({
      adapters,
      policy: { strategy: "cheapest" },
    });

    // Rejects mismatched pinned provider under opts.byok
    const forbidden = await captureKubikError(() =>
      kubik.sessions.create({
        provider: "instabox",
        byok: { daytonaApiKey: "dt_user_1" },
      }),
    );
    expect(forbidden.status).toBe(403);

    // 2 transient infra failures with opts.byok must NOT put Daytona into cooldown
    for (let i = 0; i < 2; i++) {
      const err = await captureKubikError(() =>
        kubik.sessions.create({
          policy: "cheapest",
          byok: { daytonaApiKey: "dt_user_1" },
        }),
      );
      expect(err.status).toBe(503);
    }

    const providersAfterByokErrors = await kubik.providers();
    const daytonaBefore = providersAfterByokErrors.find(
      (p) => p.providerId === "daytona",
    )!;
    expect(daytonaBefore.inCooldown).toBe(false);

    // Third call succeeds on Daytona (isolated from cheaper ambient instabox) and preserves baselineExecMs (240ms)
    const session = await kubik.sessions.create({
      policy: "cheapest",
      byok: { daytonaApiKey: "dt_user_1" },
    });
    expect(session.info.selectedProvider).toBe("daytona");
    expect(session.info.isByok).toBe(true);
    expect(receivedCreds.every((c) => c?.byokOnly === true)).toBe(true);

    const providersAfterSuccess = await kubik.providers();
    const daytonaAfter = providersAfterSuccess.find(
      (p) => p.providerId === "daytona",
    )!;
    expect(daytonaAfter.medianExecMs).toBe(240);

    // Returning defensive copy of info
    const snapshot = session.info as unknown as { status: string };
    snapshot.status = "failed";
    expect(session.info.status).toBe("ready");

    await session.close();
  });

  it("aborts in-flight boot on kill(runId) without double-kill and prevents exec completion race", async () => {
    let bootSignalAborted = false;
    let releaseBoot!: (handle: SandboxHandle) => void;
    let killCount = 0;

    let releaseExec!: (res: ExecResult) => void;
    let execKillCount = 0;

    let phase: "bootKill" | "execRace" = "bootKill";
    const { adapters } = makeMockRegistry({
      blaxel: {
        configured: true,
        create: async (spec) => {
          if (phase === "bootKill") {
            spec.signal?.addEventListener(
              "abort",
              () => {
                bootSignalAborted = true;
              },
              { once: true },
            );
            return await new Promise<SandboxHandle>((resolve) => {
              releaseBoot = resolve;
            });
          }
          return {
            nativeId: "bl_race_1",
            async exec() {
              return await new Promise<ExecResult>((resolve) => {
                releaseExec = resolve;
              });
            },
            async closeWithUsage() {
              return { costUsd: 0.0123, exact: true, currency: "USD" };
            },
            async kill() {
              execKillCount += 1;
            },
          };
        },
      },
    });

    const kubik = createKubikClient({
      adapters,
      policy: { strategy: "fastest" },
    });

    // Case A: kill during boot
    const subA = await kubik.run({ command: "echo a", wait: false });
    await Promise.resolve();
    const killedA = await kubik.kill(subA.runId);
    expect(killedA.status).toBe("killed");
    expect(bootSignalAborted).toBe(true);

    releaseBoot({
      nativeId: "bl_late_1",
      async exec() {
        return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
      },
      async kill() {
        killCount += 1;
      },
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(killCount).toBe(1);

    // Case B: kill racing with handle.exec resolution
    phase = "execRace";
    const subB = await kubik.run({ command: "echo b", wait: false });
    await new Promise((r) => setTimeout(r, 15));
    await kubik.kill(subB.runId);
    releaseExec({ exitCode: 0, stdout: "late", stderr: "", durationMs: 10 });
    await new Promise((r) => setTimeout(r, 15));

    const detailB = await kubik.getRun(subB.runId);
    expect(detailB.run.status).toBe("killed");
    expect(detailB.attempts[0].costUsd).toBe(0.0123);
    expect(execKillCount).toBe(1);
    expect(detailB.leases[0].status).toBe("killed");
    expect(detailB.logs.some((l) => l.text === "Lease killed")).toBe(true);
    expect(detailB.logs.some((l) => l.text === "Lease released")).toBe(false);
  });

  it("constructs light remote and standalone clients directly via dedicated entrypoints", async () => {
    const { fetchMock, requests } = makeFetchMock(() =>
      jsonRes({ providers: [] }),
    );
    const remote = createRemoteKubikClient({
      baseUrl: "https://kubik.example.com",
      apiKey: "kbk_subpath",
      fetch: fetchMock,
    });
    expect(await remote.providers()).toEqual([]);
    expect(requests[0].url).toBe("https://kubik.example.com/v1/providers");

    const standalone = createStandaloneClient({ env: {} });
    const list = await standalone.providers();
    expect(list).toHaveLength(12);
    expect(list.every((p) => p.status === "unconfigured")).toBe(true);
    expect(DEFAULT_REQUEST_TIMEOUT_MS).toBe(30_000);
    expect(DEFAULT_POLL_INTERVAL_MS).toBe(200);
    expect(DEFAULT_WAIT_TIMEOUT_MS).toBe(90_000);
    expect(DEFAULT_SESSION_WAIT_TIMEOUT_MS).toBe(14_400_000);
  });

  it("isolates byokOnly mergeCredentials, rejects whitespace opts.byok, and keeps cooldown intact on BYOK success", async () => {
    const { adapters } = makeMockRegistry({
      daytona: {
        configured: (creds) => Boolean(creds?.daytonaApiKey?.trim()),
        create: async () => {
          throw new ProviderAdapterError(
            "daytona",
            "infra",
            "shared outage",
            503,
          );
        },
        createSessionSandbox: async (spec) => ({
          nativeId: `dt-byok-${spec.sessionId}`,
          async exec() {
            return { exitCode: 0, stdout: "", stderr: "", durationMs: 5 };
          },
          async startDetached() {
            return { remoteCommandRef: "r1" };
          },
          async pollDetached(_r, opts) {
            return {
              status: "exited",
              exitCode: 0,
              stdoutChunk: "",
              stderrChunk: "",
              nextStdoutOffset: opts.stdoutOffset,
              nextStderrOffset: opts.stderrOffset,
            };
          },
          async killDetached() {},
          async writeFile() {},
          async readFile() {
            return new Uint8Array(0);
          },
          async uploadArchive() {},
          async downloadArchive() {
            return new Uint8Array(0);
          },
          async renewTtl() {
            return { providerRenewed: false };
          },
          async kill() {},
        }),
      },
      blaxel: {
        configured: (creds) =>
          Boolean(
            creds?.blaxelApiKey?.trim() && creds?.blaxelWorkspace?.trim(),
          ),
      },
    });

    const kubik = createKubikClient({
      adapters,
      credentials: {
        daytonaApiKey: "shared_dt",
        blaxelApiKey: "shared_bl",
        blaxelWorkspace: "shared_ws",
      },
      policy: { strategy: "fastest" },
    });

    // Whitespace-only opts.byok fails closed rather than falling back to shared credentials
    const wsErr = await captureKubikError(() =>
      kubik.sessions.create({ byok: { daytonaApiKey: "   " } }),
    );
    expect(wsErr.status).toBe(503);

    // Trigger 2 shared Daytona infra failures -> enters cooldown
    for (let i = 0; i < 2; i++) {
      const failedRun = await kubik.run({
        command: "echo fail",
        provider: "daytona",
      });
      expect(failedRun.run.status).toBe("failed");
      expect(failedRun.run.failureClass).toBe("infra");
    }
    const cooledBefore = (await kubik.providers()).find(
      (p) => p.providerId === "daytona",
    )!;
    expect(cooledBefore.inCooldown).toBe(true);

    // Successful BYOK session MUST NOT clear shared Daytona cooldown
    const byokSess = await kubik.sessions.create({
      provider: "daytona",
      byok: { daytonaApiKey: "user_dt_key" },
    });
    expect(byokSess.info.selectedProvider).toBe("daytona");
    await byokSess.close();

    const cooledAfter = (await kubik.providers()).find(
      (p) => p.providerId === "daytona",
    )!;
    expect(cooledAfter.inCooldown).toBe(true);
    expect(cooledAfter.consecutiveInfraFailures).toBe(2);

    // mergeCredentials with byokOnly: true must never leak client blaxel credentials
    const directState = createStandaloneState({
      adapters,
      policy: {
        strategy: "fastest",
        chain: ["daytona", "blaxel"],
        quickFallbackMs: 2000,
      },
      credentials: { blaxelApiKey: "shared_bl", blaxelWorkspace: "shared_ws" },
    });
    const byokProviders = directState.listProviders({
      daytonaApiKey: "only_dt",
      byokOnly: true,
    });
    expect(byokProviders.find((p) => p.providerId === "daytona")?.status).toBe(
      "healthy",
    );
    expect(byokProviders.find((p) => p.providerId === "blaxel")?.status).toBe(
      "unconfigured",
    );
  });

  it("handles startCommand close race, ignores late pollDetached on terminal commands, preserves race lanes on pruneRuns, and settles kill lease cleanly", async () => {
    let releaseStartDetached!: (res: { remoteCommandRef: string }) => void;
    let releasePoll!: (res: DetachedPollResult) => void;
    const killedDetachedRefs: string[] = [];

    let releaseKillRunExec!: (res: ExecResult) => void;

    const { adapters } = makeMockRegistry({
      daytona: {
        configured: true,
        create: async (spec) => ({
          nativeId: `dt-run-${spec.runId}`,
          async exec(command) {
            if (command === "hang-for-kill") {
              return await new Promise<ExecResult>((resolve) => {
                releaseKillRunExec = resolve;
              });
            }
            return { exitCode: 0, stdout: "ok", stderr: "", durationMs: 5 };
          },
          async kill() {},
        }),
        createSessionSandbox: async (spec) => ({
          nativeId: `dt-sess-${spec.sessionId}`,
          async exec() {
            return { exitCode: 0, stdout: "", stderr: "", durationMs: 5 };
          },
          async startDetached(command) {
            if (command === "race-close") {
              return await new Promise<{ remoteCommandRef: string }>(
                (resolve) => {
                  releaseStartDetached = resolve;
                },
              );
            }
            return { remoteCommandRef: `ref-${command}` };
          },
          async pollDetached() {
            return await new Promise<DetachedPollResult>((resolve) => {
              releasePoll = resolve;
            });
          },
          async killDetached(ref) {
            killedDetachedRefs.push(ref);
          },
          async writeFile() {},
          async readFile() {
            return new Uint8Array(0);
          },
          async uploadArchive() {},
          async downloadArchive() {
            return new Uint8Array(0);
          },
          async renewTtl() {
            return { providerRenewed: false };
          },
          async kill() {},
        }),
      },
      blaxel: { configured: true },
    });

    const kubik = createKubikClient({
      adapters,
      policy: { strategy: "fastest" },
    });

    // 1. startCommand() racing with session.close()
    const sess1 = await kubik.sessions.create({ provider: "daytona" });
    const pendingStart = sess1.startCommand("race-close");
    await Promise.resolve();
    const closePromise = sess1.close();
    releaseStartDetached({ remoteCommandRef: "orphan-cmd-ref" });
    const startErr = await captureKubikError(() => pendingStart);
    expect(startErr.status).toBe(409);
    await closePromise;
    expect(killedDetachedRefs).toContain("orphan-cmd-ref");

    // 2. Late pollDetached() resolving after kill() must not overwrite "killed"
    const sess2 = await kubik.sessions.create({ provider: "daytona" });
    const cmd2 = await sess2.startCommand("late-poll");
    const pollPromise = cmd2.get();
    await Promise.resolve();
    await cmd2.kill();
    releasePoll({
      status: "exited",
      exitCode: 0,
      stdoutChunk: "late",
      stderrChunk: "",
      nextStdoutOffset: 4,
      nextStderrOffset: 0,
    });
    const polledAfterKill = await pollPromise;
    expect(polledAfterKill.command.status).toBe("killed");
    await sess2.close();

    // 3. kill(runId) resolves awaited run() with killed lease & log and single lease decrement
    const runPromise = kubik.run({
      command: "hang-for-kill",
      provider: "daytona",
    });
    await new Promise((r) => setTimeout(r, 15));
    const listProvBeforeKill = await kubik.providers();
    expect(
      listProvBeforeKill.find((p) => p.providerId === "daytona")?.activeLeases,
    ).toBe(1);
    const activeDetailId = (await kubik.providers()).find(
      (p) => p.providerId === "daytona",
    )!.activeLeases;
    expect(activeDetailId).toBe(1);

    // Trigger a quick helper run? Better: use startRun + await wait? Wait - grab runId via state or kill via async run!
    releaseKillRunExec({ exitCode: 0, stdout: "", stderr: "", durationMs: 1 });
    await runPromise;

    const subKill = await kubik.run({
      command: "hang-for-kill",
      provider: "daytona",
      wait: false,
    });
    await new Promise((r) => setTimeout(r, 15));
    const killedRes = await kubik.kill(subKill.runId);
    expect(killedRes.status).toBe("killed");
    const afterKillDetail = await kubik.getRun(subKill.runId);
    expect(afterKillDetail.leases[0].status).toBe("killed");
    expect(afterKillDetail.logs.some((l) => l.text === "Lease killed")).toBe(
      true,
    );
    releaseKillRunExec({ exitCode: 0, stdout: "", stderr: "", durationMs: 1 });
    await new Promise((r) => setTimeout(r, 15));
    expect(
      (await kubik.providers()).find((p) => p.providerId === "daytona")
        ?.activeLeases,
    ).toBe(0);

    // 4. pruneRuns preserves race child runs referenced by state.races
    const boundedState = createStandaloneState({
      adapters,
      policy: {
        strategy: "fastest",
        chain: ["blaxel", "daytona"],
        quickFallbackMs: 2000,
      },
    });
    const ops = createStandaloneRunsOperations(
      boundedState,
      DEFAULT_WAIT_TIMEOUT_MS,
    );
    const race = await ops.race({
      command: "echo r",
      providers: ["blaxel", "daytona"],
    });
    await new Promise((r) => setTimeout(r, 25));
    await ops.run({ command: "echo extra-1" });
    await ops.run({ command: "echo extra-2" });
    boundedState.pruneRuns(2);
    const raceDetail = await ops.getRace(race.raceId);
    expect(raceDetail.lanes).toHaveLength(2);
  });

  it("recovers standalone cmd.wait() from transient pollDetached infra failure, handles AbortSignal on sessions/runs cleanly, and tears down via closeAll() / await using", async () => {
    let pollAttempts = 0;
    let bootKilledCount = 0;
    let runKilledCount = 0;
    let sessionKilledCount = 0;
    let releaseSlowRun!: (res: ExecResult) => void;
    let releaseMidBoot!: (handle: SessionSandboxHandle) => void;
    let bootCall = 0;

    const { adapters } = makeMockRegistry({
      blaxel: {
        configured: true,
        create: async (spec) => ({
          nativeId: `bl-run-${spec.runId}`,
          async exec() {
            return await new Promise<ExecResult>((resolve) => {
              releaseSlowRun = resolve;
            });
          },
          async kill() {
            runKilledCount += 1;
          },
        }),
        createSessionSandbox: async (spec) => {
          bootCall += 1;
          if (bootCall === 1) {
            return {
              nativeId: `bl-sess-poll-${spec.sessionId}`,
              async exec() {
                return { exitCode: 0, stdout: "", stderr: "", durationMs: 5 };
              },
              async startDetached() {
                return { remoteCommandRef: "cmd-ref-1" };
              },
              async pollDetached(_ref, opts) {
                pollAttempts += 1;
                if (pollAttempts === 1) {
                  throw new ProviderAdapterError(
                    "blaxel",
                    "infra",
                    "transient poll 503",
                    503,
                  );
                }
                return {
                  status: "exited",
                  exitCode: 0,
                  stdoutChunk: "recovered-output\n",
                  stderrChunk: "",
                  nextStdoutOffset: opts.stdoutOffset + 17,
                  nextStderrOffset: opts.stderrOffset,
                };
              },
              async killDetached() {},
              async writeFile() {},
              async readFile() {
                return new Uint8Array(0);
              },
              async uploadArchive() {},
              async downloadArchive() {
                return new Uint8Array(0);
              },
              async renewTtl() {
                return { providerRenewed: false };
              },
              async kill() {
                sessionKilledCount += 1;
              },
            };
          }
          if (bootCall === 2) {
            // Slow boot killed via sessions.create({ signal })
            return await new Promise<SessionSandboxHandle>((resolve) => {
              releaseMidBoot = resolve;
            });
          }
          return {
            nativeId: `bl-sess-live-${spec.sessionId}`,
            async exec() {
              return { exitCode: 0, stdout: "", stderr: "", durationMs: 5 };
            },
            async startDetached() {
              return { remoteCommandRef: "cmd-ref-live" };
            },
            async pollDetached(_r, opts) {
              return {
                status: "running",
                stdoutChunk: "",
                stderrChunk: "",
                nextStdoutOffset: opts.stdoutOffset,
                nextStderrOffset: opts.stderrOffset,
              };
            },
            async killDetached() {},
            async writeFile() {},
            async readFile() {
              return new Uint8Array(0);
            },
            async uploadArchive() {},
            async downloadArchive() {
              return new Uint8Array(0);
            },
            async renewTtl() {
              return { providerRenewed: false };
            },
            async kill() {
              sessionKilledCount += 1;
            },
          };
        },
      },
      daytona: {
        configured: true,
        createSessionSandbox: async () => {
          throw new Error("AbortSignal must skip failover to Daytona");
        },
      },
    });

    const kubik = createKubikClient({
      adapters,
      policy: { strategy: "failover_chain", chain: ["blaxel", "daytona"] },
      pollIntervalMs: 1,
    });

    // 1. Transient pollDetached failure recovers without losing stdout
    const sess1 = await kubik.sessions.create();
    const cmd1 = await sess1.startCommand("echo ok");
    const chunks: string[] = [];
    const done1 = await cmd1.wait({
      onStdout: (c) => chunks.push(c),
      timeoutMs: 2_000,
    });
    expect(done1.command.status).toBe("succeeded");
    expect(chunks).toEqual(["recovered-output\n"]);
    expect(pollAttempts).toBe(2);
    await sess1.close();

    // 2. sessions.create({ signal }) rejects immediately BEFORE late create resolves, skips failover & cooldown, and still kills late sandbox
    const bootAc = new AbortController();
    const bootPromise = kubik.sessions.create({ signal: bootAc.signal });
    await Promise.resolve();
    bootAc.abort();
    const bootAbortErr = await captureKubikError(() => bootPromise);
    expect(isAbortError(bootAbortErr)).toBe(true);
    expect(bootKilledCount).toBe(0);
    releaseMidBoot({
      nativeId: "late-boot-sandbox",
      async exec() {
        return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
      },
      async startDetached() {
        return { remoteCommandRef: "r" };
      },
      async pollDetached(_r, opts) {
        return {
          status: "exited",
          exitCode: 0,
          stdoutChunk: "",
          stderrChunk: "",
          nextStdoutOffset: opts.stdoutOffset,
          nextStderrOffset: opts.stderrOffset,
        };
      },
      async killDetached() {},
      async writeFile() {},
      async readFile() {
        return new Uint8Array(0);
      },
      async uploadArchive() {},
      async downloadArchive() {
        return new Uint8Array(0);
      },
      async renewTtl() {
        return { providerRenewed: false };
      },
      async kill() {
        bootKilledCount += 1;
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(bootKilledCount).toBe(1);
    const blaxelAfterBootAbort = (await kubik.providers()).find(
      (p) => p.providerId === "blaxel",
    )!;
    expect(blaxelAfterBootAbort.consecutiveInfraFailures).toBe(0);
    expect(blaxelAfterBootAbort.inCooldown).toBe(false);

    // 3. run({ signal }) aborts awaited run cleanly and immediate closeAll() awaits in-flight kill & restores activeLeases=0
    let delayedRunKills = 0;
    const { adapters: delayedKillAdapters } = makeMockRegistry({
      blaxel: {
        configured: true,
        create: async (spec) => ({
          nativeId: `bl-delayed-${spec.runId}`,
          async exec() {
            return await new Promise<ExecResult>((resolve) => {
              releaseSlowRun = resolve;
            });
          },
          async kill() {
            await new Promise((r) => setTimeout(r, 15));
            delayedRunKills += 1;
          },
        }),
      },
    });
    const delayedClient = createKubikClient({
      adapters: delayedKillAdapters,
      policy: { strategy: "fastest" },
    });
    const runAc = new AbortController();
    const runPromise = delayedClient.run({
      command: "sleep 30",
      provider: "blaxel",
      signal: runAc.signal,
    });
    await new Promise((r) => setTimeout(r, 10));
    runAc.abort();
    const runAbortErr = await captureKubikError(() => runPromise);
    expect(isAbortError(runAbortErr)).toBe(true);
    const immediateClose = await delayedClient.closeAll();
    expect(immediateClose.killedRuns).toBe(1);
    expect(delayedRunKills).toBe(1);
    expect(
      (await delayedClient.providers()).find((p) => p.providerId === "blaxel")
        ?.activeLeases,
    ).toBe(0);
    releaseSlowRun?.({ exitCode: 0, stdout: "", stderr: "", durationMs: 10 });

    // 4. await using standalone client + closeAll() kills active run and closes active session
    {
      await using scoped = createKubikClient({
        adapters,
        policy: { strategy: "fastest" },
      });
      await scoped.sessions.create({ provider: "blaxel" });
      await scoped.run({ command: "hang", provider: "blaxel", wait: false });
      await new Promise((r) => setTimeout(r, 10));
      const closeRes = await scoped.closeAll();
      expect(closeRes.closedSessions).toBe(1);
      expect(closeRes.killedRuns).toBe(1);
      expect(closeRes.errors).toEqual([]);
      releaseSlowRun?.({ exitCode: 0, stdout: "", stderr: "", durationMs: 1 });
    }
    expect(runKilledCount).toBe(1);
    expect(sessionKilledCount).toBe(2);
    expect(
      (await kubik.providers()).find((p) => p.providerId === "blaxel")
        ?.activeLeases,
    ).toBe(0);

    // 5. closeAll() aborts mid-boot sessions immediately and still cleans up late sandbox
    bootCall = 1; // Next createSessionSandbox call hits bootCall === 2 (slow boot waiting on releaseMidBoot)
    const midBootClient = createKubikClient({
      adapters,
      policy: { strategy: "fastest" },
    });
    const midBootPromise = midBootClient.sessions.create({
      provider: "blaxel",
    });
    await Promise.resolve();
    const midBootClose = await midBootClient.closeAll();
    expect(midBootClose).toEqual({
      closedSessions: 0,
      killedRuns: 0,
      errors: [],
      unconfirmedCleanups: 0,
      pendingCleanups: [],
    });
    const midBootErr = await captureKubikError(() => midBootPromise);
    expect(isAbortError(midBootErr)).toBe(true);
    releaseMidBoot({
      nativeId: "late-closeall-sandbox",
      async exec() {
        return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
      },
      async startDetached() {
        return { remoteCommandRef: "r2" };
      },
      async pollDetached(_r, opts) {
        return {
          status: "exited",
          exitCode: 0,
          stdoutChunk: "",
          stderrChunk: "",
          nextStdoutOffset: opts.stdoutOffset,
          nextStderrOffset: opts.stderrOffset,
        };
      },
      async killDetached() {},
      async writeFile() {},
      async readFile() {
        return new Uint8Array(0);
      },
      async uploadArchive() {},
      async downloadArchive() {
        return new Uint8Array(0);
      },
      async renewTtl() {
        return { providerRenewed: false };
      },
      async kill() {
        bootKilledCount += 1;
      },
    });
    await new Promise((r) => setTimeout(r, 10));
    expect(bootKilledCount).toBe(2);

    // 6. startCommand({ signal }) kills orphaned remoteCommandRef on post-startDetached abort + files.read timeoutMs honors 504 timeout
    let releaseDetached!: (res: { remoteCommandRef: string }) => void;
    const killedOrphanCmds: string[] = [];
    const { adapters: edgeAdapters } = makeMockRegistry({
      blaxel: {
        configured: true,
        createSessionSandbox: async (spec) => ({
          nativeId: `bl-edge-${spec.sessionId}`,
          async exec() {
            return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
          },
          async startDetached() {
            return await new Promise<{ remoteCommandRef: string }>(
              (resolve) => {
                releaseDetached = resolve;
              },
            );
          },
          async pollDetached(_r, opts) {
            return {
              status: "exited",
              exitCode: 0,
              stdoutChunk: "",
              stderrChunk: "",
              nextStdoutOffset: opts.stdoutOffset,
              nextStderrOffset: opts.stderrOffset,
            };
          },
          async killDetached(ref) {
            killedOrphanCmds.push(ref);
          },
          async writeFile() {},
          async readFile() {
            return await new Promise<Uint8Array>(() => {});
          },
          async uploadArchive() {},
          async downloadArchive() {
            return new Uint8Array(0);
          },
          async renewTtl() {
            return { providerRenewed: false };
          },
          async kill() {},
        }),
      },
    });

    const edgeClient = createKubikClient({
      adapters: edgeAdapters,
      policy: { strategy: "fastest" },
    });
    const edgeSession = await edgeClient.sessions.create();
    const cmdAc = new AbortController();
    const pendingCmd = edgeSession.startCommand("orphan-cmd", {
      signal: cmdAc.signal,
    });
    await Promise.resolve();
    cmdAc.abort();
    releaseDetached({ remoteCommandRef: "orphan-cmd-ref-1" });
    const cmdAbortErr = await captureKubikError(() => pendingCmd);
    expect(isAbortError(cmdAbortErr)).toBe(true);
    expect(killedOrphanCmds).toEqual(["orphan-cmd-ref-1"]);

    const fileTimeoutErr = await captureKubikError(() =>
      edgeSession.files.read("/tmp/hung.bin", { timeoutMs: 15 }),
    );
    expect(fileTimeoutErr.status).toBe(504);
    expect(fileTimeoutErr.code).toBe("timeout");
    expect(fileTimeoutErr.retryable).toBe(true);
    await edgeSession.close();
  });

  it("supports getCommand, waitCommand, and killCommand on standalone SessionHandle after sessions.attach()", async () => {
    let pollStep = 0;
    const killedRefs: string[] = [];

    const { adapters } = makeMockRegistry({
      daytona: {
        configured: true,
        createSessionSandbox: async (spec) => ({
          nativeId: `dt-attach-cmd-${spec.sessionId}`,
          async exec() {
            return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
          },
          async startDetached(command) {
            return { remoteCommandRef: `ref-${command}` };
          },
          async pollDetached(ref, opts) {
            if (ref === "ref-long-task") {
              pollStep += 1;
              if (pollStep === 1) {
                return {
                  status: "running",
                  stdoutChunk: "chunk-a\n",
                  stderrChunk: "",
                  nextStdoutOffset: opts.stdoutOffset + 8,
                  nextStderrOffset: opts.stderrOffset,
                };
              }
              return {
                status: "exited",
                exitCode: 0,
                stdoutChunk: "",
                stderrChunk: "warn-b\n",
                nextStdoutOffset: opts.stdoutOffset,
                nextStderrOffset: opts.stderrOffset + 7,
              };
            }
            return {
              status: "running",
              stdoutChunk: "",
              stderrChunk: "",
              nextStdoutOffset: opts.stdoutOffset,
              nextStderrOffset: opts.stderrOffset,
            };
          },
          async killDetached(ref) {
            killedRefs.push(ref);
          },
          async writeFile() {},
          async readFile() {
            return new Uint8Array(0);
          },
          async uploadArchive() {},
          async downloadArchive() {
            return new Uint8Array(0);
          },
          async renewTtl() {
            return { providerRenewed: false };
          },
          async kill() {},
        }),
      },
    });

    const kubik = createKubikClient({
      adapters,
      policy: { strategy: "fastest" },
      pollIntervalMs: 1,
    });

    const sess = await kubik.sessions.create({ provider: "daytona" });
    const started1 = await sess.startCommand("long-task", {
      idempotencyKey: "idem-long-1",
    });
    expect(started1.status).toBe("running");
    expect(started1.deduplicated).toBe(false);
    const started2 = await sess.startCommand("kill-target");

    const attached = await kubik.sessions.attach(sess.id);

    const snap = await attached.getCommand(started1.id);
    expect(snap.command.status).toBe("running");
    expect(snap.logs.map((l) => l.text)).toEqual(["chunk-a\n"]);

    const out: string[] = [];
    const errOut: string[] = [];
    const waited = await attached.waitCommand(started1.id, {
      onStdout: (c) => out.push(c),
      onStderr: (c) => errOut.push(c),
      timeoutMs: 2_000,
    });
    expect(waited.command.status).toBe("succeeded");
    expect(out).toEqual(["chunk-a\n"]);
    expect(errOut).toEqual(["warn-b\n"]);

    const dedup1 = await sess.startCommand("long-task", {
      idempotencyKey: "idem-long-1",
    });
    expect(dedup1.id).toBe(started1.id);
    expect(dedup1.status).toBe("succeeded");
    expect(dedup1.deduplicated).toBe(true);

    const afterSeqSnap = await attached.getCommand(started1.id, {
      afterSeq: snap.nextAfterSeq,
    });
    expect(afterSeqSnap.logs.map((l) => l.text)).toEqual(["warn-b\n"]);

    const killed = await attached.killCommand(started2.id);
    expect(killed).toEqual({
      commandId: started2.id,
      status: "killed",
      alreadyTerminal: false,
    });
    expect(killedRefs).toEqual(["ref-kill-target"]);

    const missingErr = await captureKubikError(() =>
      attached.getCommand("cmd_nonexistent"),
    );
    expect(missingErr.status).toBe(404);
    expect(missingErr.code).toBe("not_found");

    const ac = new AbortController();
    ac.abort();
    const abortedGet = await captureKubikError(() =>
      attached.getCommand("cmd_nonexistent", { signal: ac.signal }),
    );
    expect(isAbortError(abortedGet)).toBe(true);
    const abortedWait = await captureKubikError(() =>
      attached.waitCommand(started1.id, { signal: ac.signal }),
    );
    expect(isAbortError(abortedWait)).toBe(true);
    const abortedKill = await captureKubikError(() =>
      attached.killCommand(started2.id, { signal: ac.signal }),
    );
    expect(isAbortError(abortedKill)).toBe(true);

    await sess.close();
  });

  it("cancels in-flight standalone getCommand() when signal aborts during pollDetached", async () => {
    let releasePoll!: () => void;
    const pollGate = new Promise<void>((resolve) => {
      releasePoll = resolve;
    });
    let notifyPollStarted!: () => void;
    const pollStarted = new Promise<void>((resolve) => {
      notifyPollStarted = resolve;
    });

    const { adapters } = makeMockRegistry({
      daytona: {
        configured: true,
        createSessionSandbox: async (spec) => ({
          nativeId: `dt-abort-${spec.sessionId}`,
          async exec() {
            return { exitCode: 0, stdout: "", stderr: "", durationMs: 1 };
          },
          async startDetached() {
            return { remoteCommandRef: "detached_abort_1" };
          },
          async pollDetached() {
            notifyPollStarted();
            await pollGate;
            return {
              status: "running",
              stdoutChunk: "",
              stderrChunk: "",
              nextStdoutOffset: 0,
              nextStderrOffset: 0,
            };
          },
          async killDetached() {},
          async writeFile() {},
          async readFile() {
            return new Uint8Array(0);
          },
          async uploadArchive() {},
          async downloadArchive() {
            return new Uint8Array(0);
          },
          async renewTtl() {
            return { providerRenewed: false };
          },
          async kill() {},
        }),
      },
    });

    const kubik = createKubikClient({
      adapters,
      policy: { strategy: "fastest" },
      pollIntervalMs: 1,
    });
    const sess = await kubik.sessions.create({ provider: "daytona" });
    const started = await sess.startCommand("sleep 60");

    const controller = new AbortController();
    const pendingGet = sess.getCommand(started.id, {
      signal: controller.signal,
    });
    await pollStarted;
    controller.abort();

    const err = await captureKubikError(() => pendingGet);
    expect(isAbortError(err)).toBe(true);

    releasePoll();
    await sess.close();
  });

  it("supports Sandbox Size filtering, per-size pricing, resources, size_unsupported, and idempotency_conflict across Standalone runs, races, sessions, and providers()", async () => {
    const seenRunSizes: Array<{
      providerId: ProviderId;
      size: SizeTableEntry | undefined;
    }> = [];
    const seenSessionSizes: Array<{
      providerId: ProviderId;
      size: SizeTableEntry | undefined;
    }> = [];

    const makeSizedSessionHandle = (
      nativeId: string,
    ): SessionSandboxHandle => ({
      nativeId,
      async exec() {
        return { exitCode: 0, stdout: "ok\n", stderr: "", durationMs: 5 };
      },
      async startDetached() {
        return { remoteCommandRef: "ref_1" };
      },
      async pollDetached() {
        return {
          status: "exited",
          exitCode: 0,
          stdoutChunk: "",
          stderrChunk: "",
          nextStdoutOffset: 0,
          nextStderrOffset: 0,
        };
      },
      async killDetached() {},
      async writeFile() {},
      async readFile() {
        return new Uint8Array(0);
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

    const { adapters, createCalls } = makeMockRegistry({
      blaxel: {
        configured: true,
        create: async (spec) => {
          seenRunSizes.push({ providerId: "blaxel", size: spec.size });
          return {
            nativeId: `bl_${spec.runId}`,
            async exec() {
              return {
                exitCode: 0,
                stdout: "blaxel\n",
                stderr: "",
                durationMs: 3_600_000,
              };
            },
            async kill() {},
          };
        },
        createSessionSandbox: async (spec) => {
          seenSessionSizes.push({ providerId: "blaxel", size: spec.size });
          return makeSizedSessionHandle(`bl_sess_${spec.sessionId}`);
        },
      },
      daytona: {
        configured: true,
        create: async (spec) => {
          seenRunSizes.push({ providerId: "daytona", size: spec.size });
          return {
            nativeId: `dt_${spec.runId}`,
            async exec() {
              return {
                exitCode: 0,
                stdout: "daytona\n",
                stderr: "",
                durationMs: 3_600_000,
              };
            },
            async kill() {},
          };
        },
        createSessionSandbox: async (spec) => {
          seenSessionSizes.push({ providerId: "daytona", size: spec.size });
          return makeSizedSessionHandle(`dt_sess_${spec.sessionId}`);
        },
      },
      boxd: {
        configured: true,
        create: async (spec) => {
          seenRunSizes.push({ providerId: "boxd", size: spec.size });
          if (spec.size?.vcpu === 4) {
            throw new ProviderAdapterError(
              "boxd",
              "infra",
              "capacity exceeded for 4 vCPU class",
              503,
            );
          }
          return {
            nativeId: `bx_${spec.runId}`,
            async exec() {
              return {
                exitCode: 0,
                stdout: "boxd\n",
                stderr: "",
                durationMs: 10,
              };
            },
            async kill() {},
          };
        },
      },
    });

    const kubik = createKubikClient({
      adapters,
      policy: { strategy: "fastest" },
    });

    // 1. providers() exposes sizeTable and imageKind from catalog
    const providers = await kubik.providers();
    const boxdInfo = providers.find((p) => p.providerId === "boxd")!;
    const instaboxInfo = providers.find((p) => p.providerId === "instabox")!;
    expect(boxdInfo.imageKind).toBe("oci");
    expect(boxdInfo.sizeTable.sizes.xlarge).toMatchObject({
      vcpu: 8,
      memoryGb: 32,
      hourlyUsd: 0.824,
    });
    expect(instaboxInfo.imageKind).toBe("provider-template");
    expect(instaboxInfo.sizeTable.sizes.xlarge).toBeUndefined();

    // 2. routePreview({ size }) filters non-fitting Blaxel and prices at size entry
    const fastestLarge = await kubik.routePreview({ size: "large" });
    expect(fastestLarge.size).toBe("large");
    expect(fastestLarge.providerId).toBe("boxd");
    expect(fastestLarge.resources).toEqual({ vcpu: 4, memoryGb: 16 });
    expect(fastestLarge.candidates.map((c) => c.providerId)).toEqual([
      "boxd",
      "daytona",
    ]);

    const cheapestLarge = await kubik.routePreview({
      size: "large",
      policy: "cheapest",
      expectedSeconds: 3600,
    });
    expect(cheapestLarge.providerId).toBe("daytona");
    expect(cheapestLarge.estimatedCostUsd).toBe(0.3312);
    expect(cheapestLarge.resources).toEqual({ vcpu: 4, memoryGb: 8 });

    // 3. No-size Run passes spec.size = undefined, records default resources, and bills default rate
    const defaultRun = await kubik.run({
      command: "echo default",
      provider: "daytona",
    });
    expect(seenRunSizes[0]).toEqual({ providerId: "daytona", size: undefined });
    expect(defaultRun.run.size).toBeUndefined();
    expect(defaultRun.run.resources).toEqual({ vcpu: 1, memoryGb: 1 });
    expect(defaultRun.attempts[0].size).toBeUndefined();
    expect(defaultRun.attempts[0].resources).toEqual({ vcpu: 1, memoryGb: 1 });
    expect(defaultRun.run.costUsd).toBeCloseTo(0.0666, 3);

    // 4. Sized Run fails over only across fitting candidates (boxd infra -> skips blaxel -> daytona) and bills size rate
    const sizedRun = await kubik.run({
      command: "echo large",
      size: "large",
      idempotencyKey: "run-sz-idem",
    });
    expect(sizedRun.run.status).toBe("succeeded");
    expect(sizedRun.run.selectedProvider).toBe("daytona");
    expect(sizedRun.run.size).toBe("large");
    expect(sizedRun.run.resources).toEqual({ vcpu: 4, memoryGb: 8 });
    expect(sizedRun.attempts.map((a) => [a.providerId, a.status])).toEqual([
      ["boxd", "failed"],
      ["daytona", "succeeded"],
    ]);
    expect(sizedRun.attempts[0].resources).toEqual({ vcpu: 4, memoryGb: 16 });
    expect(sizedRun.attempts[1].size).toBe("large");
    expect(sizedRun.attempts[1].resources).toEqual({ vcpu: 4, memoryGb: 8 });
    expect(sizedRun.run.costUsd).toBeCloseTo(0.3312, 3);
    expect(seenRunSizes[2]).toEqual({
      providerId: "daytona",
      size: PROVIDER_CATALOG.find((p) => p.id === "daytona")!.sizeTable.sizes
        .large,
    });

    // Idempotency conflict when retrying same key with different size
    const runIdemConflict = await captureKubikError(() =>
      kubik.run({
        command: "echo large",
        size: "small",
        idempotencyKey: "run-sz-idem",
        wait: false,
      }),
    );
    expect(runIdemConflict.status).toBe(409);
    expect(runIdemConflict.code).toBe("idempotency_conflict");
    const runWithoutSizeConflict = await captureKubikError(() =>
      kubik.run({
        command: "echo large",
        idempotencyKey: "run-sz-idem",
        wait: false,
      }),
    );
    expect(runWithoutSizeConflict.status).toBe(409);
    expect(runWithoutSizeConflict.code).toBe("idempotency_conflict");

    // Invalid size string rejected with 400 bad_request
    const badSizeErr = await captureKubikError(() =>
      kubik.run({
        command: "echo bad",
        size: "giant" as SandboxSize,
        wait: false,
      }),
    );
    expect(badSizeErr.status).toBe(400);
    expect(badSizeErr.code).toBe("bad_request");

    // Pinned provider that lacks size throws 422 size_unsupported with configured provider details
    const pinnedUnsupported = await captureKubikError(() =>
      kubik.run({
        command: "echo nope",
        provider: "blaxel",
        size: "large",
      }),
    );
    expect(pinnedUnsupported.status).toBe(422);
    expect(pinnedUnsupported.code).toBe("size_unsupported");
    expect(pinnedUnsupported.retryable).toBe(false);
    expect(pinnedUnsupported.details).toEqual({
      size: "large",
      providers: [
        { id: "daytona", sizes: ["small", "medium", "large"] },
        { id: "blaxel", sizes: ["small", "medium"] },
        { id: "boxd", sizes: ["small", "medium", "large", "xlarge"] },
      ],
    });

    // Unpinned when no configured provider supports xlarge -> 422 size_unsupported
    const noXlargeRegistry = makeMockRegistry({
      daytona: { configured: true },
      blaxel: { configured: true },
    });
    const noXlargeClient = createKubikClient({
      adapters: noXlargeRegistry.adapters,
    });
    const unpinnedUnsupported = await captureKubikError(() =>
      noXlargeClient.run({ command: "echo xlarge", size: "xlarge" }),
    );
    expect(unpinnedUnsupported.status).toBe(422);
    expect(unpinnedUnsupported.code).toBe("size_unsupported");
    expect(unpinnedUnsupported.details).toEqual({
      size: "xlarge",
      providers: [
        { id: "daytona", sizes: ["small", "medium", "large"] },
        { id: "blaxel", sizes: ["small", "medium"] },
      ],
    });

    // 5. Race refuses before creating any lane if any lane lacks size, and records per-lane resources when accepted
    const callsBeforeRefusedRace = createCalls.length;
    const refusedRace = await captureKubikError(() =>
      kubik.race({
        command: "uname -a",
        providers: ["boxd", "blaxel"],
        size: "large",
      }),
    );
    expect(refusedRace.status).toBe(422);
    expect(refusedRace.code).toBe("size_unsupported");
    // Details list every configured Provider, not only the Race lanes
    expect(refusedRace.details).toEqual({
      size: "large",
      providers: [
        { id: "daytona", sizes: ["small", "medium", "large"] },
        { id: "blaxel", sizes: ["small", "medium"] },
        { id: "boxd", sizes: ["small", "medium", "large", "xlarge"] },
      ],
    });
    expect(createCalls.length).toBe(callsBeforeRefusedRace);

    const raceRegistry = makeMockRegistry({
      boxd: { configured: true },
      luxor: { configured: true },
    });
    const raceClient = createKubikClient({ adapters: raceRegistry.adapters });
    const acceptedRace = await raceClient.race({
      command: "uname -a",
      providers: ["boxd", "luxor"],
      size: "xlarge",
      idempotencyKey: "race-sz-idem",
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const raceDetail = await raceClient.getRace(acceptedRace.raceId);
    expect(raceDetail.race.size).toBe("xlarge");
    // Same key + same size deduplicates; a different or omitted size is a 409
    const raceRetry = await raceClient.race({
      command: "uname -a",
      providers: ["boxd", "luxor"],
      size: "xlarge",
      idempotencyKey: "race-sz-idem",
    });
    expect(raceRetry).toMatchObject({
      raceId: acceptedRace.raceId,
      deduplicated: true,
    });
    for (const size of ["large", undefined] as const) {
      const raceIdemConflict = await captureKubikError(() =>
        raceClient.race({
          command: "uname -a",
          providers: ["boxd", "luxor"],
          size,
          idempotencyKey: "race-sz-idem",
        }),
      );
      expect(raceIdemConflict.status).toBe(409);
      expect(raceIdemConflict.code).toBe("idempotency_conflict");
    }
    const raceSmallConflict = await captureKubikError(() =>
      raceClient.race({
        command: "uname -a",
        providers: ["boxd", "luxor"],
        size: "small",
        idempotencyKey: "race-sz-idem",
      }),
    );
    expect(raceSmallConflict.status).toBe(409);
    expect(raceSmallConflict.code).toBe("idempotency_conflict");
    expect(
      raceDetail.lanes.map((lane) => [
        lane.run.selectedProvider,
        lane.run.size,
        lane.run.resources,
      ]),
    ).toEqual([
      ["boxd", "xlarge", { vcpu: 8, memoryGb: 32 }],
      ["luxor", "xlarge", { vcpu: 8, memoryGb: 16 }],
    ]);

    // 6. Sessions filter by size, pass spec.size, settle fallback cost at size price, and enforce errors
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-22T00:00:00.000Z"));
      const sess = await kubik.sessions.create({
        size: "large",
        policy: "cheapest",
        idempotencyKey: "sess-sz-idem",
      });
      expect(sess.info.selectedProvider).toBe("daytona");
      expect(sess.info.size).toBe("large");
      expect(sess.info.resources).toEqual({ vcpu: 4, memoryGb: 8 });
      expect(seenSessionSizes).toEqual([
        {
          providerId: "daytona",
          size: PROVIDER_CATALOG.find((p) => p.id === "daytona")!.sizeTable
            .sizes.large,
        },
      ]);

      const sessIdemConflict = await captureKubikError(() =>
        kubik.sessions.create({
          size: "small",
          idempotencyKey: "sess-sz-idem",
        }),
      );
      expect(sessIdemConflict.status).toBe(409);
      expect(sessIdemConflict.code).toBe("idempotency_conflict");

      const sessWithoutSizeConflict = await captureKubikError(() =>
        kubik.sessions.create({ idempotencyKey: "sess-sz-idem" }),
      );
      expect(sessWithoutSizeConflict.status).toBe(409);
      expect(sessWithoutSizeConflict.code).toBe("idempotency_conflict");

      const sessPinnedUnsupported = await captureKubikError(() =>
        kubik.sessions.create({
          provider: "blaxel",
          size: "large",
        }),
      );
      expect(sessPinnedUnsupported.status).toBe(422);
      expect(sessPinnedUnsupported.code).toBe("size_unsupported");

      const sessUnpinnedUnsupported = await captureKubikError(() =>
        noXlargeClient.sessions.create({ size: "xlarge" }),
      );
      expect(sessUnpinnedUnsupported.status).toBe(422);
      expect(sessUnpinnedUnsupported.code).toBe("size_unsupported");
      expect(sessUnpinnedUnsupported.details).toEqual({
        size: "xlarge",
        providers: [
          { id: "daytona", sizes: ["small", "medium", "large"] },
          { id: "blaxel", sizes: ["small", "medium"] },
        ],
      });

      vi.setSystemTime(new Date("2026-12-22T01:00:00.000Z"));
      const closed = await sess.close();
      expect(closed.costUsd).toBeCloseTo(0.3312, 3);
      expect(closed.settledCostUsd).toBeCloseTo(0.3312, 3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("settles the exact cost from a provider whose usage only reads after teardown", async () => {
    const handle = makeNoopSessionSandbox();
    let killed = false;
    handle.getUsageSummary = async () =>
      killed ? { costUsd: 0.0042, exact: true } : null;
    handle.kill = async () => {
      killed = true;
    };
    const { adapters } = makeMockRegistry({
      instabox: {
        configured: true,
        createSessionSandbox: async () => handle,
      },
    });
    const kubik = createKubikClient({ adapters, pollIntervalMs: 1 });
    const session = await kubik.sessions.create({ ttlSeconds: 300 });
    const closed = await session.close();
    expect(closed.costSettled).toBe(true);
    expect(closed.settledCostUsd).toBe(0.0042);
    expect(closed.costUsd).toBe(0.0042);
  });

  describe("Custom Image Sessions", () => {
    const IMAGE = "node:22.11.0-bookworm";

    function makeImageHandle(
      nativeId: string,
      opts: {
        checkStdout?: string;
        checkExitCode?: number;
        checkError?: Error;
        onKill?: () => void;
        onExec?: (command: string) => void;
      } = {},
    ): SessionSandboxHandle {
      return {
        nativeId,
        async exec(command) {
          opts.onExec?.(command);
          if (opts.checkError) {
            throw opts.checkError;
          }
          return {
            exitCode: opts.checkExitCode ?? 0,
            stdout: opts.checkStdout ?? "",
            stderr: "",
            durationMs: 3,
          };
        },
        async startDetached() {
          return { remoteCommandRef: "ref_img" };
        },
        async pollDetached() {
          return {
            status: "exited",
            exitCode: 0,
            stdoutChunk: "",
            stderrChunk: "",
            nextStdoutOffset: 0,
            nextStderrOffset: 0,
          };
        },
        async killDetached() {},
        async writeFile() {},
        async readFile() {
          return new Uint8Array(0);
        },
        async uploadArchive() {},
        async downloadArchive() {
          return new Uint8Array(0);
        },
        async renewTtl() {
          return { providerRenewed: true };
        },
        async kill() {
          opts.onKill?.();
        },
      };
    }

    it("validates the image reference with 400 bad_request", async () => {
      const { adapters } = makeMockRegistry({
        daytona: {
          configured: true,
          createSessionSandbox: async (spec) =>
            makeImageHandle(`dt_${spec.sessionId}`),
        },
      });
      const kubik = createKubikClient({ adapters });

      for (const image of [
        "node",
        "node:latest",
        "node:22@bad",
        "https://example.com/node:22",
        "",
      ]) {
        const err = await captureKubikError(() =>
          kubik.sessions.create({ image }),
        );
        expect(err.status).toBe(400);
        expect(err.code).toBe("bad_request");
      }
    });

    it("routes only to oci Providers, stores image on the Session, and passes it to the adapter", async () => {
      const seen: Array<{ providerId: ProviderId; image?: string }> = [];
      const { adapters } = makeMockRegistry({
        instabox: {
          configured: true,
          createSessionSandbox: async (spec) => {
            seen.push({ providerId: "instabox", image: spec.image });
            return makeImageHandle(`ib_${spec.sessionId}`);
          },
        },
        daytona: {
          configured: true,
          createSessionSandbox: async (spec) => {
            seen.push({ providerId: "daytona", image: spec.image });
            return makeImageHandle(`dt_${spec.sessionId}`);
          },
        },
      });
      const kubik = createKubikClient({
        adapters,
        policy: { strategy: "failover_chain", chain: ["instabox", "daytona"] },
      });

      const session = await kubik.sessions.create({ image: IMAGE });
      expect(session.info.selectedProvider).toBe("daytona");
      expect(session.info.image).toBe(IMAGE);
      expect(seen).toEqual([{ providerId: "daytona", image: IMAGE }]);
      await session.close();

      const plain = await kubik.sessions.create();
      expect(plain.info.image).toBeUndefined();
      await plain.close();
    });

    it("combines size and image filters", async () => {
      const seen: ProviderId[] = [];
      const { adapters } = makeMockRegistry({
        blaxel: {
          configured: true,
          createSessionSandbox: async (spec) => {
            seen.push("blaxel");
            return makeImageHandle(`bl_${spec.sessionId}`);
          },
        },
        boxd: {
          configured: true,
          createSessionSandbox: async (spec) => {
            seen.push("boxd");
            return makeImageHandle(`bx_${spec.sessionId}`);
          },
        },
        instabox: {
          configured: true,
          createSessionSandbox: async (spec) => {
            seen.push("instabox");
            return makeImageHandle(`ib_${spec.sessionId}`);
          },
        },
      });
      const kubik = createKubikClient({ adapters });

      // xlarge fits only boxd among oci Providers (instabox lacks image support).
      const session = await kubik.sessions.create({
        image: IMAGE,
        size: "xlarge",
      });
      expect(session.info.selectedProvider).toBe("boxd");
      expect(session.info.size).toBe("xlarge");
      expect(seen).toEqual(["boxd"]);
      await session.close();
    });

    it("returns 422 image_unsupported with all oci Providers in details", async () => {
      const { adapters } = makeMockRegistry({
        instabox: { configured: true },
        luxor: { configured: true },
        daytona: { configured: false },
      });
      const kubik = createKubikClient({ adapters });
      const unpinned = await captureKubikError(() =>
        kubik.sessions.create({ image: IMAGE }),
      );
      expect(unpinned.status).toBe(422);
      expect(unpinned.code).toBe("image_unsupported");
      expect(unpinned.retryable).toBe(false);
      expect(unpinned.details).toEqual({
        image: IMAGE,
        providers: [
          "daytona",
          "boxd",
          "modal",
          "sprites",
          "archil",
          "smolmachines",
          "docker",
        ],
      });

      const imagePlan = await kubik.plan({ kind: "session", image: IMAGE });
      expect(imagePlan).toMatchObject({
        ok: false,
        reason: "image_unsupported",
      });

      const full = makeMockRegistry({
        daytona: { configured: true },
        blaxel: { configured: true },
        boxd: { configured: true },
        instabox: { configured: true },
      });
      const fullClient = createKubikClient({ adapters: full.adapters });
      const pinned = await captureKubikError(() =>
        fullClient.sessions.create({ provider: "instabox", image: IMAGE }),
      );
      expect(pinned.status).toBe(422);
      expect(pinned.code).toBe("image_unsupported");
      expect(pinned.details).toEqual({
        image: IMAGE,
        providers: [
          "daytona",
          "boxd",
          "modal",
          "sprites",
          "archil",
          "smolmachines",
          "docker",
        ],
      });
    });

    it("returns 409 idempotency_conflict when the same key is reused with a different image", async () => {
      const { adapters } = makeMockRegistry({
        daytona: {
          configured: true,
          createSessionSandbox: async (spec) =>
            makeImageHandle(`dt_${spec.sessionId}`),
        },
      });
      const kubik = createKubikClient({ adapters });
      const first = await kubik.sessions.create({
        image: IMAGE,
        idempotencyKey: "img-idem",
      });
      const same = await kubik.sessions.create({
        image: IMAGE,
        idempotencyKey: "img-idem",
      });
      expect(same.id).toBe(first.id);

      for (const image of ["node:20.18.0-bookworm", undefined]) {
        const err = await captureKubikError(() =>
          kubik.sessions.create({ image, idempotencyKey: "img-idem" }),
        );
        expect(err.status).toBe(409);
        expect(err.code).toBe("idempotency_conflict");
      }
      await first.close();
    });

    it("gives the next candidate only the remaining create budget, with no quick fallback", async () => {
      vi.useFakeTimers();
      const boxdSpecs: Array<number | undefined> = [];
      const { adapters } = makeMockRegistry({
        daytona: {
          configured: true,
          createSessionSandbox: async () =>
            await new Promise<SessionSandboxHandle>((_resolve, reject) => {
              setTimeout(
                () =>
                  reject(
                    new ProviderAdapterError(
                      "daytona",
                      "infra",
                      "image pull capacity exhausted",
                      503,
                    ),
                  ),
                120_000,
              );
            }),
        },
        boxd: {
          configured: true,
          createSessionSandbox: async (spec) => {
            boxdSpecs.push(spec.createTimeoutMs);
            return makeImageHandle(`bx_${spec.sessionId}`);
          },
        },
      });
      const kubik = createKubikClient({
        adapters,
        policy: {
          strategy: "failover_chain",
          chain: ["daytona", "boxd"],
          quickFallbackMs: 1000,
        },
      });

      const pending = kubik.sessions.create({ image: IMAGE });
      // Without an image the 1s quick fallback would already have failed over.
      await vi.advanceTimersByTimeAsync(119_000);
      expect(boxdSpecs).toEqual([]);
      await vi.advanceTimersByTimeAsync(1_000);
      const session = await pending;
      expect(boxdSpecs).toEqual([180_000]);
      expect(session.info.selectedProvider).toBe("boxd");
      await session.close();
    });

    it("stops failing over once the shared 5 minute create budget is spent", async () => {
      vi.useFakeTimers();
      let boxdCalls = 0;
      const { adapters } = makeMockRegistry({
        daytona: {
          configured: true,
          createSessionSandbox: async (spec) =>
            await new Promise<SessionSandboxHandle>((_resolve, reject) => {
              spec.signal?.addEventListener(
                "abort",
                () => reject(new Error("aborted")),
                { once: true },
              );
            }),
        },
        boxd: {
          configured: true,
          createSessionSandbox: async (spec) => {
            boxdCalls += 1;
            return makeImageHandle(`bx_${spec.sessionId}`);
          },
        },
      });
      const kubik = createKubikClient({
        adapters,
        policy: {
          strategy: "failover_chain",
          chain: ["daytona", "boxd"],
          quickFallbackMs: 1000,
        },
      });

      const failure = captureKubikError(() =>
        kubik.sessions.create({ image: IMAGE }),
      );
      await vi.advanceTimersByTimeAsync(299_000);
      expect(boxdCalls).toBe(0);
      await vi.advanceTimersByTimeAsync(1_000);
      const err = await failure;
      expect(boxdCalls).toBe(0);
      expect(err.message).toContain("create deadline (300000ms)");
      const daytona = (await kubik.providers()).find(
        (p) => p.providerId === "daytona",
      )!;
      expect(daytona.consecutiveInfraFailures).toBe(1);
    });

    it("tears down the sandbox and fails over when the tool check hits a transient infra error", async () => {
      let daytonaKilled = 0;
      let boxdCalls = 0;
      const { adapters } = makeMockRegistry({
        daytona: {
          configured: true,
          createSessionSandbox: async (spec) =>
            makeImageHandle(`dt_${spec.sessionId}`, {
              checkError: new ProviderAdapterError(
                "daytona",
                "infra",
                "Daytona command timed out after 30s",
                504,
              ),
              onKill: () => {
                daytonaKilled += 1;
              },
            }),
        },
        boxd: {
          configured: true,
          createSessionSandbox: async (spec) => {
            boxdCalls += 1;
            return makeImageHandle(`bx_${spec.sessionId}`);
          },
        },
      });
      const kubik = createKubikClient({
        adapters,
        policy: { strategy: "failover_chain", chain: ["daytona", "boxd"] },
      });

      const session = await kubik.sessions.create({ image: IMAGE });
      expect(session.info.selectedProvider).toBe("boxd");
      expect(daytonaKilled).toBe(1);
      expect(boxdCalls).toBe(1);
      await session.close();
    });

    it("fails an unknown image as setup without failing over", async () => {
      let boxdCalls = 0;
      const { adapters } = makeMockRegistry({
        daytona: {
          configured: true,
          createSessionSandbox: async () => {
            throw new ProviderAdapterError(
              "daytona",
              "setup",
              "Image node:22.11.0-bookworm not found",
              404,
            );
          },
        },
        boxd: {
          configured: true,
          createSessionSandbox: async (spec) => {
            boxdCalls += 1;
            return makeImageHandle(`bx_${spec.sessionId}`);
          },
        },
      });
      const kubik = createKubikClient({
        adapters,
        policy: { strategy: "failover_chain", chain: ["daytona", "boxd"] },
      });

      const err = await captureKubikError(() =>
        kubik.sessions.create({ image: IMAGE }),
      );
      expect(err.code).not.toBe("provider_infra_error");
      expect(err.status).toBe(404);
      expect(boxdCalls).toBe(0);
    });
    it("names the create deadline in the timeout error when every Provider times out", async () => {
      vi.useFakeTimers();
      const { adapters } = makeMockRegistry({
        daytona: {
          configured: true,
          createSessionSandbox: async (spec) =>
            await new Promise<SessionSandboxHandle>((_resolve, reject) => {
              spec.signal?.addEventListener(
                "abort",
                () => reject(new Error("aborted")),
                { once: true },
              );
            }),
        },
      });
      const kubik = createKubikClient({ adapters });
      const failure = captureKubikError(() =>
        kubik.sessions.create({ image: IMAGE }),
      );
      await vi.advanceTimersByTimeAsync(300_000);
      const err = await failure;
      expect(err.message).toContain("create deadline (300000ms)");
      expect(err.message).not.toContain("quickFallbackMs");
    });

    it("fails as setup with teardown and no failover when a required tool is missing", async () => {
      let daytonaKilled = 0;
      let boxdCalls = 0;
      let checkCommand = "";
      const { adapters } = makeMockRegistry({
        daytona: {
          configured: true,
          createSessionSandbox: async (spec) =>
            makeImageHandle(`dt_${spec.sessionId}`, {
              checkStdout: "setsid\ndd\n",
              onKill: () => {
                daytonaKilled += 1;
              },
              onExec: (command) => {
                checkCommand = command;
              },
            }),
        },
        boxd: {
          configured: true,
          createSessionSandbox: async (spec) => {
            boxdCalls += 1;
            return makeImageHandle(`bx_${spec.sessionId}`);
          },
        },
      });
      const kubik = createKubikClient({
        adapters,
        policy: { strategy: "failover_chain", chain: ["daytona", "boxd"] },
      });

      const err = await captureKubikError(() =>
        kubik.sessions.create({ image: IMAGE }),
      );
      expect(err.code).toBe("provider_setup_error");
      expect(err.status).toBe(422);
      expect(err.message).toContain("setsid, dd");
      expect(checkCommand).toContain("command -v");
      expect(daytonaKilled).toBe(1);
      expect(boxdCalls).toBe(0);
    });

    it("skips the tool check for plain Sessions and still fails over on infra errors with an image", async () => {
      const execCommands: string[] = [];
      const { adapters } = makeMockRegistry({
        daytona: {
          configured: true,
          createSessionSandbox: async () => {
            throw new ProviderAdapterError(
              "daytona",
              "infra",
              "image pull failed",
              503,
            );
          },
        },
        boxd: {
          configured: true,
          createSessionSandbox: async (spec) =>
            makeImageHandle(`bx_${spec.sessionId}`, {
              onExec: (command) => execCommands.push(command),
            }),
        },
      });
      const kubik = createKubikClient({
        adapters,
        policy: { strategy: "failover_chain", chain: ["daytona", "boxd"] },
      });

      const plain = await kubik.sessions.create();
      expect(execCommands).toEqual([]);
      await plain.close();

      const withImage = await kubik.sessions.create({ image: IMAGE });
      expect(withImage.info.selectedProvider).toBe("boxd");
      expect(execCommands).toHaveLength(1);
      await withImage.close();
    });
  });
});

describe("@kubik-dev/sdk standalone session env and secrets", () => {
  interface GuestExecResult {
    stdout?: string;
    stderr?: string;
    exitCode?: number;
  }

  interface GuestPollStep {
    status: "running" | "exited" | "lost";
    exitCode?: number;
    stdoutChunk?: string;
    stderrChunk?: string;
    /** When set, pollDetached throws this error instead of returning. */
    error?: Error;
  }

  function makeGuestSessionHandle(
    nativeId: string,
    opts: {
      onExec?: (command: string) => GuestExecResult | Error | undefined;
      pollScript?: GuestPollStep[];
    } = {},
  ) {
    const decoder = new TextDecoder();
    const files = new Map<string, Uint8Array>();
    const execCommands: string[] = [];
    const writtenFiles: Array<{ path: string; content: string }> = [];
    const readPaths: string[] = [];
    const detachedCommands: string[] = [];
    let killCount = 0;
    let killDetachedCount = 0;
    let pollIndex = 0;

    const handle: SessionSandboxHandle = {
      nativeId,
      async exec(command) {
        execCommands.push(command);
        const result = opts.onExec?.(command);
        if (result instanceof Error) {
          throw result;
        }
        return {
          exitCode: result?.exitCode ?? 0,
          stdout: result?.stdout ?? "",
          stderr: result?.stderr ?? "",
          durationMs: 1,
        };
      },
      async kill() {
        killCount += 1;
      },
      async startDetached(command) {
        detachedCommands.push(command);
        return { remoteCommandRef: `ref:${nativeId}` };
      },
      async pollDetached(_ref, pollOpts) {
        const step: GuestPollStep = opts.pollScript?.[pollIndex] ?? {
          status: "exited",
          exitCode: 0,
        };
        pollIndex += 1;
        if (step.error) {
          throw step.error;
        }
        const stdoutChunk = step.stdoutChunk ?? "";
        const stderrChunk = step.stderrChunk ?? "";
        return {
          status: step.status,
          exitCode: step.exitCode,
          stdoutChunk,
          stderrChunk,
          nextStdoutOffset: pollOpts.stdoutOffset + stdoutChunk.length,
          nextStderrOffset: pollOpts.stderrOffset + stderrChunk.length,
        };
      },
      async killDetached() {
        killDetachedCount += 1;
      },
      async writeFile(path, bytes) {
        files.set(path, bytes);
        writtenFiles.push({ path, content: decoder.decode(bytes) });
      },
      async readFile(path) {
        readPaths.push(path);
        const bytes = files.get(path);
        if (!bytes) {
          throw new Error(`missing guest file: ${path}`);
        }
        return bytes;
      },
      async uploadArchive() {},
      async downloadArchive() {
        return new Uint8Array(0);
      },
      async renewTtl() {
        return { providerRenewed: true };
      },
    };

    return {
      handle,
      execCommands,
      writtenFiles,
      readPaths,
      detachedCommands,
      get killCount() {
        return killCount;
      },
      get killDetachedCount() {
        return killDetachedCount;
      },
    };
  }

  function makeEnvClient(guest: ReturnType<typeof makeGuestSessionHandle>) {
    const { adapters } = makeMockRegistry({
      blaxel: {
        configured: true,
        createSessionSandbox: async () => guest.handle,
      },
    });
    return createKubikClient({ adapters, env: {}, pollIntervalMs: 1 });
  }

  it("rejects invalid env and secrets with 400 bad_request before booting", async () => {
    const guest = makeGuestSessionHandle("bl_sess_invalid");
    const kubik = makeEnvClient(guest);

    const createErr = await captureKubikError(() =>
      kubik.sessions.create({ secrets: { LD_PRELOAD: "evil.so" } }),
    );
    expect(createErr.status).toBe(400);
    expect(createErr.code).toBe("bad_request");
    expect(createErr.message).toContain("LD_PRELOAD");
    expect(createErr.message).not.toContain("evil.so");

    const overlapErr = await captureKubikError(() =>
      kubik.sessions.create({
        env: { SHARED: "plain" },
        secrets: { SHARED: "hidden-value" },
      }),
    );
    expect(overlapErr.status).toBe(400);
    expect(overlapErr.message).not.toContain("hidden-value");
    expect(guest.execCommands).toEqual([]);
  });

  it("writes 0700 directory and 0600 env files at boot, and stores only names on SessionInfo", async () => {
    const guest = makeGuestSessionHandle("bl_sess_boot");
    const kubik = makeEnvClient(guest);

    const session = await kubik.sessions.create({
      env: { PUBLIC_VAR: "visible-value" },
      secrets: { API_TOKEN: "super-secret-value" },
    });

    expect(guest.execCommands[0]).toBe(
      "mkdir -p '/tmp/.kubik' && chmod 700 '/tmp/.kubik'",
    );
    expect(guest.writtenFiles.map((f) => f.path)).toEqual([
      "/tmp/.kubik/env.sh",
      "/tmp/.kubik/secret-names.json",
    ]);
    expect(guest.writtenFiles[0].content).toBe(
      "export API_TOKEN='super-secret-value'\nexport PUBLIC_VAR='visible-value'\n",
    );
    expect(JSON.parse(guest.writtenFiles[1].content)).toEqual(["API_TOKEN"]);
    expect(guest.execCommands[1]).toBe(
      "chmod 700 '/tmp/.kubik' && chmod 600 '/tmp/.kubik/env.sh' '/tmp/.kubik/secret-names.json'",
    );

    expect(session.info.envNames).toEqual(["PUBLIC_VAR"]);
    expect(session.info.secretNames).toEqual(["API_TOKEN"]);
    const serialized = JSON.stringify(session.info);
    expect(serialized).not.toContain("super-secret-value");
    expect(serialized).not.toContain("visible-value");

    const detail = await session.refresh();
    const serializedDetail = JSON.stringify(detail);
    expect(serializedDetail).not.toContain("super-secret-value");
    expect(serializedDetail).not.toContain("visible-value");
    await session.close();
  });

  it("does not touch the guest when no env or secrets are provided", async () => {
    const guest = makeGuestSessionHandle("bl_sess_plain");
    const kubik = makeEnvClient(guest);
    const session = await kubik.sessions.create();
    expect(guest.execCommands).toEqual([]);
    expect(guest.writtenFiles).toEqual([]);
    expect(session.info.envNames).toBeUndefined();
    expect(session.info.secretNames).toBeUndefined();
    await session.close();
  });

  it("tears down the sandbox and scrubs secrets when the boot env write fails", async () => {
    const guest = makeGuestSessionHandle("bl_sess_bootfail", {
      onExec: (command) =>
        command.includes("mkdir")
          ? new Error("disk failure while writing super-secret-value")
          : undefined,
    });
    const kubik = makeEnvClient(guest);

    const err = await captureKubikError(() =>
      kubik.sessions.create({ secrets: { API_TOKEN: "super-secret-value" } }),
    );
    expect(err.message).not.toContain("super-secret-value");
    expect(err.message).toContain("[REDACTED]");
    expect(guest.killCount).toBe(1);
  });

  it("enforces 409 idempotency_conflict when a session idempotencyKey replays with different env or secrets", async () => {
    const guest = makeGuestSessionHandle("bl_sess_idem");
    const kubik = makeEnvClient(guest);

    const first = await kubik.sessions.create({
      idempotencyKey: "session-key-1",
      env: { A: "1", B: "2" },
      secrets: { TOKEN: "value-1" },
    });

    // Key order does not matter: the hash is computed over sorted entries.
    const replay = await kubik.sessions.create({
      idempotencyKey: "session-key-1",
      env: { B: "2", A: "1" },
      secrets: { TOKEN: "value-1" },
    });
    expect(replay.id).toBe(first.id);

    const changedEnv = await captureKubikError(() =>
      kubik.sessions.create({
        idempotencyKey: "session-key-1",
        env: { A: "1", B: "changed" },
        secrets: { TOKEN: "value-1" },
      }),
    );
    expect(changedEnv.status).toBe(409);
    expect(changedEnv.code).toBe("idempotency_conflict");
    expect(changedEnv.message).not.toContain("value-1");

    const changedSecrets = await captureKubikError(() =>
      kubik.sessions.create({
        idempotencyKey: "session-key-1",
        env: { A: "1", B: "2" },
        secrets: { TOKEN: "value-2" },
      }),
    );
    expect(changedSecrets.status).toBe(409);
    expect(changedSecrets.code).toBe("idempotency_conflict");

    const droppedEnv = await captureKubikError(() =>
      kubik.sessions.create({ idempotencyKey: "session-key-1" }),
    );
    expect(droppedEnv.status).toBe(409);
    expect(droppedEnv.code).toBe("idempotency_conflict");
    await first.close();
  });

  it("wraps exec commands, recovers session secrets from the guest, and redacts session and per-command secrets", async () => {
    const guest = makeGuestSessionHandle("bl_sess_exec", {
      onExec: (command) => {
        if (command.includes("mkdir") || command.includes("chmod")) {
          return undefined;
        }
        return {
          stdout: "leaked session-secret-value and cmd-secret-value here",
        };
      },
    });
    const kubik = makeEnvClient(guest);
    const session = await kubik.sessions.create({
      env: { PUBLIC_VAR: "visible" },
      secrets: { SESSION_SECRET: "session-secret-value" },
    });

    const result = await session.exec("echo hi", {
      secrets: { CMD_SECRET: "cmd-secret-value" },
    });

    // The guest received the session load line plus per-command exports.
    const execCommand = guest.execCommands.find(
      (c) => !c.includes("mkdir") && !c.includes("chmod"),
    )!;
    expect(execCommand).toBe(
      "[ -r '/tmp/.kubik/env.sh' ] && . '/tmp/.kubik/env.sh'\n" +
        "export CMD_SECRET='cmd-secret-value'\n" +
        "echo hi",
    );

    // Both the recovered session secret and the per-command secret are scrubbed.
    expect(result.stdout).not.toContain("session-secret-value");
    expect(result.stdout).not.toContain("cmd-secret-value");
    expect(result.stdout).toContain("[REDACTED]");

    // Stored command records carry names only, never values.
    const detail = await session.refresh();
    const cmdInfo = detail.commands.find((c) => c._id === result.commandId)!;
    expect(cmdInfo.secretNames).toEqual(["CMD_SECRET"]);
    expect(cmdInfo.envNames).toBeUndefined();
    expect(cmdInfo.command).toBe("echo hi");
    const serialized = JSON.stringify(detail);
    expect(serialized).not.toContain("session-secret-value");
    expect(serialized).not.toContain("cmd-secret-value");
    await session.close();
  });

  it("rejects invalid per-command env on exec and startCommand with 400 bad_request", async () => {
    const guest = makeGuestSessionHandle("bl_sess_badcmd");
    const kubik = makeEnvClient(guest);
    const session = await kubik.sessions.create();

    const execErr = await captureKubikError(() =>
      session.exec("echo hi", { env: { "BAD-NAME": "x" } }),
    );
    expect(execErr.status).toBe(400);
    expect(execErr.code).toBe("bad_request");

    const cmdErr = await captureKubikError(() =>
      session.startCommand("echo hi", {
        secrets: { "ALSO-BAD": "secret-value-x" },
      }),
    );
    expect(cmdErr.status).toBe(400);
    expect(cmdErr.message).not.toContain("secret-value-x");
    expect(guest.detachedCommands).toEqual([]);
    await session.close();
  });

  it("leaves the command unwrapped when the session has no env", async () => {
    const guest = makeGuestSessionHandle("bl_sess_nowrap", {
      onExec: () => ({ stdout: "ok" }),
    });
    const kubik = makeEnvClient(guest);
    const session = await kubik.sessions.create();
    await session.exec("echo raw");
    expect(guest.execCommands).toEqual(["echo raw"]);
    await session.close();
  });

  it("skips guest secret recovery when recoverSecrets is false", async () => {
    const guest = makeGuestSessionHandle("bl_sess_optout", {
      onExec: (command) => {
        if (command.includes("mkdir") || command.includes("chmod")) {
          return undefined;
        }
        return {
          stdout: "session-secret-value and cmd-secret-value",
        };
      },
    });
    const kubik = makeEnvClient(guest);
    const session = await kubik.sessions.create({
      secrets: { SESSION_SECRET: "session-secret-value" },
    });

    const result = await session.exec("echo hi", {
      secrets: { CMD_SECRET: "cmd-secret-value" },
      recoverSecrets: false,
    });

    // No guest env files were read for recovery.
    expect(guest.readPaths).not.toContain("/tmp/.kubik/secret-names.json");
    expect(guest.readPaths).not.toContain("/tmp/.kubik/env.sh");
    // Per-command secrets are still scrubbed from memory.
    expect(result.stdout).not.toContain("cmd-secret-value");
    // Session secrets are not recovered, so they pass through (opted out).
    expect(result.stdout).toContain("session-secret-value");
    await session.close();
  });

  it("redacts detached command output across chunk boundaries and cleans up the secrets file on exit", async () => {
    const guest = makeGuestSessionHandle("bl_sess_detached", {
      pollScript: [
        {
          status: "running",
          stdoutChunk: "partial cmd-se",
        },
        {
          status: "exited",
          exitCode: 0,
          stdoutChunk: "cret-value and session-secret-value done",
        },
      ],
    });
    const kubik = makeEnvClient(guest);
    const session = await kubik.sessions.create({
      secrets: { SESSION_SECRET: "session-secret-value" },
    });

    const cmd = await session.startCommand("run job", {
      secrets: { CMD_SECRET: "cmd-secret-value" },
    });

    // Per-command secrets were persisted for poll-time recovery before start.
    const cmdSecretsPath = `/tmp/.kubik/cmd-${cmd.id}.secrets.json`;
    const secretsWrite = guest.writtenFiles.find(
      (f) => f.path === cmdSecretsPath,
    );
    expect(secretsWrite).toBeDefined();
    expect(JSON.parse(secretsWrite!.content)).toEqual({
      CMD_SECRET: "cmd-secret-value",
    });
    expect(guest.execCommands).toContain(
      `chmod 700 '/tmp/.kubik' && chmod 600 '${cmdSecretsPath}'`,
    );

    // The detached command received the session load line plus exports.
    expect(guest.detachedCommands[0]).toBe(
      "[ -r '/tmp/.kubik/env.sh' ] && . '/tmp/.kubik/env.sh'\n" +
        "export CMD_SECRET='cmd-secret-value'\n" +
        "run job",
    );

    const detail = await cmd.wait();
    expect(detail.command.status).toBe("succeeded");
    const logText = detail.logs.map((l) => l.text).join("");
    expect(logText).not.toContain("cmd-secret-value");
    expect(logText).not.toContain("session-secret-value");
    expect(logText).toContain("[REDACTED]");
    expect(logText).toContain("partial");
    expect(logText).toContain("done");

    // The per-command secrets file was removed on terminal status.
    expect(guest.execCommands).toContain(`rm -f '${cmdSecretsPath}'`);

    // Stored command record carries names only.
    expect(detail.command.secretNames).toEqual(["CMD_SECRET"]);
    expect(JSON.stringify(detail)).not.toContain("cmd-secret-value");
    await session.close();
  });

  it("scrubs detached poll errors with the recovered secrets and flushes held-back tails", async () => {
    const cmdSecret = "cmd-secret-value";
    const sessionSecret = "session-secret-value";
    const guest = makeGuestSessionHandle("bl_sess_pollerr", {
      pollScript: [
        // Shorter than the redactor lookahead, so the whole chunk is held back.
        { status: "running", stdoutChunk: "worker output before failure" },
        {
          status: "running",
          error: new Error(
            `poll broke while ${cmdSecret} and ${sessionSecret} were live`,
          ),
        },
        { status: "exited", exitCode: 0, stdoutChunk: "final line" },
      ],
    });
    const kubik = makeEnvClient(guest);
    const session = await kubik.sessions.create({
      secrets: { SESSION_SECRET: sessionSecret },
    });

    const cmd = await session.startCommand("run job", {
      secrets: { CMD_SECRET: cmdSecret },
    });

    // First poll succeeds; the short chunk is entirely held back.
    const first = await cmd.get();
    expect(first.command.status).toBe("running");
    expect(first.logs).toEqual([]);

    // Second poll throws: the error must be scrubbed of both secret values.
    const pollErr = await captureKubikError(() => cmd.get());
    expect(pollErr.code).toBe("internal_error");
    expect(pollErr.message).not.toContain(cmdSecret);
    expect(pollErr.message).not.toContain(sessionSecret);
    expect(pollErr.message).toContain("[REDACTED]");

    // The held-back tail was flushed into the logs on the error, not lost,
    // and the redactor keeps scrubbing later chunks.
    const final = await cmd.get();
    expect(final.command.status).toBe("succeeded");
    const logText = final.logs.map((l) => l.text).join("");
    expect(logText).toContain("worker output before failure");
    expect(logText).toContain("final line");
    expect(logText).not.toContain(cmdSecret);
    expect(logText).not.toContain(sessionSecret);
    await session.close();
  });

  it("completes a detached InstaBox command whose poll reply was unreadable once", async () => {
    // The real fail-closed error the adapter throws on a reply with no
    // STATUS line at all.
    const unreadablePoll = (() => {
      try {
        parseInstaboxPollOutput("mangled server noise", 0, 0);
      } catch (error) {
        return error as Error;
      }
      throw new Error("expected the unreadable poll reply to fail closed");
    })();
    expect(unreadablePoll).toBeInstanceOf(ProviderAdapterError);
    expect((unreadablePoll as ProviderAdapterError).status).toBe(502);

    const guest = makeGuestSessionHandle("ib_sess_unreadable", {
      pollScript: [
        {
          status: "running",
          stdoutChunk: "worker output before the bad reply",
        },
        { status: "running", error: unreadablePoll },
        { status: "exited", exitCode: 0, stdoutChunk: "final line" },
      ],
    });
    const { adapters } = makeMockRegistry({
      instabox: {
        configured: true,
        createSessionSandbox: async () => guest.handle,
      },
    });
    const kubik = createKubikClient({ adapters, env: {}, pollIntervalMs: 1 });
    const session = await kubik.sessions.create({ provider: "instabox" });

    const cmd = await session.startCommand("run job");

    // The first poll reports progress.
    const first = await cmd.get();
    expect(first.command.status).toBe("running");

    // The unreadable reply surfaces as the retryable provider infra error
    // instead of a lost command.
    const pollErr = await captureKubikError(() => cmd.get());
    expect(pollErr.code).toBe("provider_infra_error");
    expect(pollErr.status).toBe(502);
    expect(cmd.status).not.toBe("lost");

    // The next poll succeeds and the command completes with all of its
    // output, none of it lost to the unreadable reply.
    const final = await cmd.get();
    expect(final.command.status).toBe("succeeded");
    const logText = final.logs.map((l) => l.text).join("");
    expect(logText).toContain("worker output before the bad reply");
    expect(logText).toContain("final line");
    await session.close();
  });

  it("cleans up the detached secrets file on kill", async () => {
    const guest = makeGuestSessionHandle("bl_sess_kill", {
      pollScript: [{ status: "running", stdoutChunk: "still running" }],
    });
    const kubik = makeEnvClient(guest);
    const session = await kubik.sessions.create({
      secrets: { SESSION_SECRET: "session-secret-value" },
    });

    const cmd = await session.startCommand("long job", {
      secrets: { CMD_SECRET: "cmd-secret-value" },
    });
    const cmdSecretsPath = `/tmp/.kubik/cmd-${cmd.id}.secrets.json`;
    expect(guest.writtenFiles.some((f) => f.path === cmdSecretsPath)).toBe(
      true,
    );

    const killResult = await cmd.kill();
    expect(killResult.status).toBe("killed");
    expect(guest.killDetachedCount).toBe(1);
    expect(guest.execCommands).toContain(`rm -f '${cmdSecretsPath}'`);
    await session.close();
  });

  it("enforces 409 idempotency_conflict when a command idempotencyKey replays with different secrets", async () => {
    const guest = makeGuestSessionHandle("bl_sess_cmdidem", {
      pollScript: [{ status: "exited", exitCode: 0 }],
    });
    const kubik = makeEnvClient(guest);
    const session = await kubik.sessions.create();

    const first = await session.startCommand("job", {
      idempotencyKey: "cmd-key-1",
      secrets: { TOKEN: "value-1" },
    });
    const replay = await session.startCommand("job", {
      idempotencyKey: "cmd-key-1",
      secrets: { TOKEN: "value-1" },
    });
    expect(replay.deduplicated).toBe(true);
    expect(replay.id).toBe(first.id);

    const conflict = await captureKubikError(() =>
      session.startCommand("job", {
        idempotencyKey: "cmd-key-1",
        secrets: { TOKEN: "value-2" },
      }),
    );
    expect(conflict.status).toBe(409);
    expect(conflict.code).toBe("idempotency_conflict");
    expect(conflict.message).not.toContain("value-1");
    expect(conflict.message).not.toContain("value-2");
    await session.close();
  });
});

describe("standalone pending-cleanup tracking", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function makeFakeArchilSandbox(name: string, onDelete: () => Promise<void>) {
    const sandbox: ArchilSandboxLike = {
      id: `sb_${name}`,
      name,
      status: "running",
      files: {
        uploadFile: async () => {},
        downloadFile: async () => {},
      },
      run: async () => {
        throw new Error("not used");
      },
      setTimeout: async () => sandbox,
      exposePort: async () => "3000-route.prod-aws-us-east-1-green.archil.app",
      unexposePort: async () => {},
      delete: onDelete,
    };
    return sandbox;
  }

  function makeArchilPendingClient(opts: {
    secret?: string;
    onLateCreate: (
      name: string,
      resolve: (sb: ArchilSandboxLike) => void,
      reject: (err: Error) => void,
    ) => void;
    onList?: (name?: string) => Promise<ArchilSandboxLike[]>;
  }) {
    let deleteCount = 0;
    const archilClient: ArchilClientLike = {
      sandboxes: {
        create: (req) =>
          new Promise<ArchilSandboxLike>((resolve, reject) => {
            opts.onLateCreate(req.name, resolve, reject);
          }),
        list: async (query) =>
          opts.onList ? await opts.onList(query?.name) : [],
        get: async () => {
          throw new Error("not used");
        },
      },
    };
    const env = {
      ARCHIL_API_KEY: opts.secret ?? "key-archiltest0123456789abcdef0123456789", // secret-scan:allow
      ARCHIL_REGION: "aws-us-east-1",
    };
    const adapter = createArchilAdapter(
      () => archilClient,
      env,
      async () => new Response(null, { status: 404 }),
    );
    const client = createStandaloneClient({
      adapters: { archil: adapter },
      env,
      policy: { strategy: "fastest", chain: ["archil"] },
    });
    return {
      client,
      env,
      incrementDelete: () => {
        deleteCount += 1;
      },
      getDeleteCount: () => deleteCount,
    };
  }

  it("awaits a detached Archil recovery that finishes in time and reports 0 unconfirmed", async () => {
    vi.useFakeTimers();
    let resolveCreate!: (sb: ArchilSandboxLike) => void;
    let releaseDelete!: () => void;
    let createdName = "";
    const harness = makeArchilPendingClient({
      onLateCreate: (name, resolve) => {
        createdName = name;
        resolveCreate = resolve;
      },
    });

    const createPromise = harness.client.sessions.create({
      provider: "archil",
    });
    await vi.advanceTimersByTimeAsync(0);

    let closeSettled = false;
    const closePromise = harness.client.closeAll().then((res) => {
      closeSettled = true;
      return res;
    });

    await expect(createPromise).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(closeSettled).toBe(false);

    resolveCreate(
      makeFakeArchilSandbox(
        createdName,
        () =>
          new Promise<void>((resolve) => {
            harness.incrementDelete();
            releaseDelete = resolve;
          }),
      ),
    );
    await vi.advanceTimersByTimeAsync(0);
    expect(harness.getDeleteCount()).toBe(1);
    expect(closeSettled).toBe(false);

    releaseDelete();
    await expect(closePromise).resolves.toEqual({
      closedSessions: 0,
      killedRuns: 0,
      errors: [],
      unconfirmedCleanups: 0,
      pendingCleanups: [],
    });
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops closeAll at its wait bound and counts a hanging Archil recovery as unconfirmed", async () => {
    vi.useFakeTimers();
    let resolveCreate!: (sb: ArchilSandboxLike) => void;
    let createdName = "";
    const harness = makeArchilPendingClient({
      onLateCreate: (name, resolve) => {
        createdName = name;
        resolveCreate = resolve;
      },
    });

    const createPromise = harness.client.sessions.create({
      provider: "archil",
    });
    await vi.advanceTimersByTimeAsync(0);

    let closeSettled = false;
    const closePromise = harness.client.closeAll().then((res) => {
      closeSettled = true;
      return res;
    });
    await expect(createPromise).rejects.toThrow();

    await vi.advanceTimersByTimeAsync(29_999);
    expect(closeSettled).toBe(false);

    await vi.advanceTimersByTimeAsync(1);
    expect(closeSettled).toBe(true);
    await expect(closePromise).resolves.toEqual({
      closedSessions: 0,
      killedRuns: 0,
      errors: [],
      unconfirmedCleanups: 1,
      pendingCleanups: [
        { provider: "archil", target: createdName, status: "pending" },
      ],
    });

    // Cleanup timer after test ends.
    resolveCreate(makeFakeArchilSandbox(createdName, async () => {}));
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("bounds a hanging Session close and pending cleanup with the same deadline", async () => {
    vi.useFakeTimers();
    let createdFirst = false;
    const teardown = vi.fn(() => new Promise<void>(() => {}));
    const harness = makeArchilPendingClient({
      onLateCreate: (name, resolve) => {
        if (createdFirst) return;
        createdFirst = true;
        resolve(makeFakeArchilSandbox(name, teardown));
      },
    });
    const ready = await harness.client.sessions.create({ provider: "archil" });
    const pending = harness.client.sessions.create({ provider: "archil" });
    const rejection = expect(pending).rejects.toThrow();
    await vi.advanceTimersByTimeAsync(0);

    let result: Awaited<ReturnType<typeof harness.client.closeAll>> | undefined;
    const close = harness.client.closeAll();
    const concurrent = harness.client.closeAll();
    void close.then((value) => {
      result = value;
    });
    await rejection;
    await vi.advanceTimersByTimeAsync(29_999);
    expect(result).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    expect(result).toMatchObject({
      closedSessions: 0,
      errors: [
        {
          kind: "session",
          id: ready.id,
          message: expect.stringMatching(/timed out/i),
        },
      ],
      unconfirmedCleanups: 1,
    });
    expect(concurrent).toBe(close);
    expect(teardown).toHaveBeenCalledOnce();
  });

  it("counts recovery registered during Session teardown in the final snapshot", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    let releaseClose!: () => void;
    let created = false;
    const harness = makeArchilPendingClient({
      onLateCreate: (name, resolve, reject) => {
        if (created) {
          reject(new Error("create failed during teardown"));
          return;
        }
        created = true;
        resolve(
          makeFakeArchilSandbox(
            name,
            () =>
              new Promise<void>((done) => {
                releaseClose = done;
              }),
          ),
        );
      },
      onList: async () => {
        throw new Error("lookup failed");
      },
    });
    await harness.client.sessions.create({ provider: "archil" });
    const close = harness.client.closeAll();
    await vi.advanceTimersByTimeAsync(0);

    await expect(
      harness.client.sessions.create({ provider: "archil" }),
    ).rejects.toThrow("create failed during teardown");
    releaseClose();
    await expect(close).resolves.toMatchObject({
      closedSessions: 1,
      errors: [],
      unconfirmedCleanups: 1,
    });
  });

  it("counts an incomplete Archil recovery and redacts a Session-only BYOK value", async () => {
    vi.useFakeTimers();
    const secret = "synthetic-session-only-marker";
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    let rejectCreate!: (err: Error) => void;
    const harness = makeArchilPendingClient({
      onLateCreate: (_name, _resolve, reject) => {
        rejectCreate = reject;
      },
      onList: async () => {
        throw new Error(`list failed with ${secret}`);
      },
    });

    const createPromise = harness.client.sessions.create({
      provider: "archil",
      byok: {
        archilApiKey: "archil-test-key",
        archilRegion: "aws-us-east-1",
        daytonaApiKey: secret,
      },
    });
    await vi.advanceTimersByTimeAsync(0);

    const closePromise = harness.client.closeAll();
    await expect(createPromise).rejects.toThrow();

    rejectCreate(new Error(`late failure with ${secret}`));
    await expect(closePromise).resolves.toEqual({
      closedSessions: 0,
      killedRuns: 0,
      errors: [],
      unconfirmedCleanups: 1,
      pendingCleanups: [
        {
          provider: "archil",
          target: expect.stringMatching(/^kubik-session-/),
          status: "incomplete",
        },
      ],
    });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    const logged = warnSpy.mock.calls[0].map(String).join(" ");
    expect(logged).not.toContain(secret);
    expect(logged).toContain("[REDACTED]");
  });

  it("awaits pending cleanups through await using and isolates trackers per client", async () => {
    vi.useFakeTimers();
    let resolveCreate!: (sb: ArchilSandboxLike) => void;
    let createdName = "";
    const harnessA = makeArchilPendingClient({
      onLateCreate: (name, resolve) => {
        createdName = name;
        resolveCreate = resolve;
      },
    });
    const clientB = createStandaloneClient({ env: {} });

    let disposed = false;
    const scope = (async () => {
      await using scoped = harnessA.client;
      const createPromise = scoped.sessions.create({ provider: "archil" });
      await vi.advanceTimersByTimeAsync(0);
      // Observe the rejection from disposal cancelling the in-flight create.
      void createPromise.catch(() => {});
    })().then(() => {
      disposed = true;
    });

    await vi.advanceTimersByTimeAsync(0);
    // Sibling clientB has no tracked cleanups and closes immediately.
    await expect(clientB.closeAll()).resolves.toEqual({
      closedSessions: 0,
      killedRuns: 0,
      errors: [],
      unconfirmedCleanups: 0,
      pendingCleanups: [],
    });
    expect(disposed).toBe(false);

    resolveCreate(
      makeFakeArchilSandbox(createdName, async () => {
        harnessA.incrementDelete();
      }),
    );
    await vi.advanceTimersByTimeAsync(0);
    await scope;
    expect(disposed).toBe(true);
    expect(harnessA.getDeleteCount()).toBe(1);
  });

  it("waitForPendingCleanups observes a detached late Archil delete past the 60 s reconcile cap and ends early once deleted", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let resolveCreate!: (sb: ArchilSandboxLike) => void;
      let releaseDelete!: () => void;
      let createdName = "";
      const harness = makeArchilPendingClient({
        onLateCreate: (name, resolve) => {
          createdName = name;
          resolveCreate = resolve;
        },
      });

      const createPromise = harness.client.sessions.create({
        provider: "archil",
      });
      await vi.advanceTimersByTimeAsync(0);

      const closePromise = harness.client.closeAll();
      await expect(createPromise).rejects.toThrow();

      await vi.advanceTimersByTimeAsync(30_000);
      await expect(closePromise).resolves.toEqual({
        closedSessions: 0,
        killedRuns: 0,
        errors: [],
        unconfirmedCleanups: 1,
        pendingCleanups: [
          { provider: "archil", target: createdName, status: "pending" },
        ],
      });

      let waitResult: unknown;
      const waitPromise = harness.client
        .waitForPendingCleanups({ timeoutMs: 120_000 })
        .then((res) => {
          waitResult = res;
          return res;
        });

      // Pass the 60 s reconcile cap (30 s already elapsed during closeAll).
      await vi.advanceTimersByTimeAsync(45_000);
      expect(waitResult).toBeUndefined();

      // Late create finally answers at t = 75 s; delete completes at t = 76 s.
      resolveCreate(
        makeFakeArchilSandbox(
          createdName,
          () =>
            new Promise<void>((resolve) => {
              harness.incrementDelete();
              releaseDelete = resolve;
            }),
        ),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(harness.getDeleteCount()).toBe(1);
      expect(waitResult).toBeUndefined();

      releaseDelete();
      await expect(waitPromise).resolves.toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("waitForPendingCleanups returns still-pending targets on timeout or abort", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let createdName = "";
      const harness = makeArchilPendingClient({
        onLateCreate: (name) => {
          createdName = name;
        },
      });

      const createPromise = harness.client.sessions.create({
        provider: "archil",
      });
      await vi.advanceTimersByTimeAsync(0);

      const closePromise = harness.client.closeAll();
      await expect(createPromise).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(30_000);
      await closePromise;

      const controller = new AbortController();
      const abortedWait = harness.client.waitForPendingCleanups({
        timeoutMs: 120_000,
        signal: controller.signal,
      });
      await vi.advanceTimersByTimeAsync(5_000);
      controller.abort();
      await expect(abortedWait).resolves.toEqual([
        { provider: "archil", target: createdName, status: "pending" },
      ]);

      let timedOut = false;
      const timedWait = harness.client
        .waitForPendingCleanups({ timeoutMs: 120_000 })
        .then((res) => {
          timedOut = true;
          return res;
        });
      await vi.advanceTimersByTimeAsync(119_999);
      expect(timedOut).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      await expect(timedWait).resolves.toEqual([
        { provider: "archil", target: createdName, status: "pending" },
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("waitForPendingCleanups returns incomplete early when a late Archil delete fails past 60 s", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let resolveCreate!: (sb: ArchilSandboxLike) => void;
      let createdName = "";
      const harness = makeArchilPendingClient({
        onLateCreate: (name, resolve) => {
          createdName = name;
          resolveCreate = resolve;
        },
      });

      const createPromise = harness.client.sessions.create({
        provider: "archil",
      });
      await vi.advanceTimersByTimeAsync(0);

      const closePromise = harness.client.closeAll();
      await expect(createPromise).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(30_000);
      await closePromise;

      const waitPromise = harness.client.waitForPendingCleanups({
        timeoutMs: 120_000,
      });
      await vi.advanceTimersByTimeAsync(45_000);

      resolveCreate(
        makeFakeArchilSandbox(createdName, async () => {
          throw Object.assign(new Error("delete failed"), { status: 500 });
        }),
      );
      await expect(waitPromise).resolves.toEqual([
        {
          provider: "archil",
          // The final report carries the delete failure's native id target,
          // composed with the registration's session name.
          target: `sb_${createdName} (${createdName})`,
          status: "incomplete",
        },
      ]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("waitForPendingCleanups settles early when a late Archil create fails with name conflict past 60 s", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let rejectCreate!: (err: Error) => void;
      const harness = makeArchilPendingClient({
        onLateCreate: (_name, _resolve, reject) => {
          rejectCreate = reject;
        },
      });

      const createPromise = harness.client.sessions.create({
        provider: "archil",
      });
      await vi.advanceTimersByTimeAsync(0);

      const closePromise = harness.client.closeAll();
      await expect(createPromise).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(30_000);
      await closePromise;

      const waitPromise = harness.client.waitForPendingCleanups({
        timeoutMs: 120_000,
      });
      await vi.advanceTimersByTimeAsync(45_000);

      rejectCreate(
        Object.assign(new Error("name conflict"), {
          status: 409,
          code: "sandbox_name_conflict",
        }),
      );
      await expect(waitPromise).resolves.toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  function makeDaytonaPendingClient(opts: {
    onCreate: (
      labels: Record<string, string> | undefined,
      resolve: (sb: DaytonaSandboxLike) => void,
      reject: (err: Error) => void,
    ) => void;
  }) {
    const env = {
      DAYTONA_API_KEY: "dtn_test_daytona_key_123456", // secret-scan:allow
    };
    const daytonaClient: DaytonaClientLike = {
      create: (params) =>
        new Promise<DaytonaSandboxLike>((resolve, reject) => {
          opts.onCreate(params?.labels, resolve, reject);
        }),
      get: async () => {
        throw Object.assign(new Error("not found"), { statusCode: 404 });
      },
      list: () => ({
        [Symbol.asyncIterator]: () => ({
          next: async () => ({ done: true, value: undefined }),
        }),
      }),
    };
    const adapter = createDaytonaAdapter(undefined, env, {
      clientFactory: async () => daytonaClient,
    });
    return createStandaloneClient({
      adapters: { daytona: adapter },
      env,
      policy: { strategy: "fastest", chain: ["daytona"] },
    });
  }

  function makeFakeDaytonaSandbox(
    id: string,
    labels: Record<string, string> | undefined,
    onDelete: () => Promise<void>,
  ): DaytonaSandboxLike {
    return {
      id,
      labels,
      process: {
        executeCommand: async () => ({ exitCode: 0, result: "" }),
      },
      fs: {
        downloadFile: async () => "",
      },
      delete: onDelete,
    };
  }

  it("waitForPendingCleanups observes a detached late Daytona delete past 60 s and resolves [] when settled", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let resolveCreate!: (sb: DaytonaSandboxLike) => void;
      let createdLabels: Record<string, string> | undefined;
      let deleted = 0;
      const client = makeDaytonaPendingClient({
        onCreate: (labels, resolve) => {
          createdLabels = labels;
          resolveCreate = resolve;
        },
      });

      const createPromise = client.sessions.create({ provider: "daytona" });
      await vi.advanceTimersByTimeAsync(0);

      const closePromise = client.closeAll();
      await expect(createPromise).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(30_000);
      await expect(closePromise).resolves.toMatchObject({
        unconfirmedCleanups: 1,
        pendingCleanups: [
          {
            provider: "daytona",
            target: `kubik-create=${createdLabels?.["kubik-create"]}`,
            status: "pending",
          },
        ],
      });

      let waitDone = false;
      const waitPromise = client
        .waitForPendingCleanups({ timeoutMs: 120_000 })
        .then((res) => {
          waitDone = true;
          return res;
        });

      await vi.advanceTimersByTimeAsync(45_000);
      expect(waitDone).toBe(false);
      expect(warnSpy).not.toHaveBeenCalled();

      resolveCreate(
        makeFakeDaytonaSandbox("daytona-late-1", createdLabels, async () => {
          deleted += 1;
        }),
      );
      await expect(waitPromise).resolves.toEqual([]);
      expect(deleted).toBe(1);
      expect(warnSpy).not.toHaveBeenCalled();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("waitForPendingCleanups returns the Daytona delete failure target as incomplete when a late delete fails past 60 s", async () => {
    vi.useFakeTimers();
    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      let resolveCreate!: (sb: DaytonaSandboxLike) => void;
      let createdLabels: Record<string, string> | undefined;
      const client = makeDaytonaPendingClient({
        onCreate: (labels, resolve) => {
          createdLabels = labels;
          resolveCreate = resolve;
        },
      });

      const createPromise = client.sessions.create({ provider: "daytona" });
      await vi.advanceTimersByTimeAsync(0);

      const closePromise = client.closeAll();
      await expect(createPromise).rejects.toThrow();
      await vi.advanceTimersByTimeAsync(30_000);
      await closePromise;

      const waitPromise = client.waitForPendingCleanups({
        timeoutMs: 120_000,
      });
      await vi.advanceTimersByTimeAsync(45_000);
      expect(warnSpy).not.toHaveBeenCalled();

      resolveCreate(
        makeFakeDaytonaSandbox("daytona-late-2", createdLabels, async () => {
          throw Object.assign(new Error("delete failed"), { statusCode: 500 });
        }),
      );
      await expect(waitPromise).resolves.toEqual([
        {
          provider: "daytona",
          // The final report carries the delete failure's native id target,
          // composed with the registration's kubik-create label target.
          target: `daytona-late-2 (kubik-create=${createdLabels?.["kubik-create"]})`,
          status: "incomplete",
        },
      ]);
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      warnSpy.mockRestore();
    }
  });
});
