// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  redactPreviewErrorText,
  type ProviderAdapterError,
  type SizeTableEntry,
} from "./adapter.js";
import { isProviderConfiguredWithEnv } from "./catalog.js";
import {
  assertVercelAccessToken,
  classifyVercelError,
  createVercelAdapter,
  VERCEL_API_BASE_URL,
  VERCEL_DESCRIPTOR,
  VERCEL_MAX_PORTS,
  VERCEL_REGION,
  vercelUsageFromSandbox,
  type ResolvedVercelCredentials,
  type VercelByteStreamLike,
  type VercelClientLike,
  type VercelFileWriteLike,
  type VercelRouteLike,
  type VercelRunCommandParamsLike,
  type VercelSandboxCreateParamsLike,
  type VercelSandboxGetParamsLike,
  type VercelSandboxLike,
  type VercelSessionLike,
  type VercelSessionStatus,
} from "./vercel.js";

afterEach(() => {
  vi.useRealTimers();
  vi.doUnmock("@vercel/sandbox");
});

const TOKEN = "vcp_test_token_0123456789abcdef";
const BYOK = {
  vercelToken: TOKEN,
  vercelTeamId: "team_test",
  vercelProjectId: "prj_test",
};
const ENV = {
  VERCEL_TOKEN: "vcp_env_token_0123456789abcdef",
  VERCEL_TEAM_ID: "team_env",
  VERCEL_PROJECT_ID: "prj_env",
};
/** Shaped like the OIDC token `vercel env pull` writes: three dot-separated parts. */
const OIDC_JWT =
  "eyJhbGciOiJIUzI1NiJ9.eyJvd25lcl9pZCI6InRlYW0iLCJwcm9qZWN0X2lkIjoicHJqIn0.c2lnbmF0dXJl";
const OIDC_REJECTED = {
  providerId: "vercel",
  failureClass: "setup",
  status: 401,
  message:
    "Vercel OIDC JWT tokens are not supported; provide a Vercel access token",
};
const SESSION_SPEC = {
  sessionId: "s",
  ttlSeconds: 300,
  maxTtlSeconds: 300,
  attemptNumber: 1,
};

/** A stand-in for the Node `Readable` that `readFile` returns. */
function byteStream(chunks: Uint8Array[]) {
  let served = 0;
  const stream = {
    async *[Symbol.asyncIterator]() {
      for (const chunk of chunks) {
        served += 1;
        yield chunk;
      }
    },
    destroy: vi.fn(),
  } satisfies VercelByteStreamLike;
  return { stream, served: () => served };
}

/** Shaped like the SDK's `APIError`: `name` stays "Error" and the status lives on `response`. */
function apiError(status: number, message: string, code?: string): Error {
  const error = new Error(message) as Error & {
    response: { status: number };
    json?: { error?: { code?: string } };
  };
  error.response = { status };
  error.json = { error: { code } };
  return error;
}

type FakeCommandResult = {
  exitCode: number;
  durationMs?: number;
  stdout?: string;
  stderr?: string;
};

type ExecHandler = (
  params: VercelRunCommandParamsLike,
) => FakeCommandResult | Promise<FakeCommandResult>;

interface FakeSandboxState {
  status: VercelSessionStatus;
  expiresAt: number;
  region: string;
  activeCpuUsageMs: number | undefined;
  sandboxTotalActiveCpuMs: number | undefined;
  duration: number | undefined;
  hasNoSession: boolean;
}

function fakeSandbox(onExec?: ExecHandler) {
  const execs: VercelRunCommandParamsLike[] = [];
  const writes: VercelFileWriteLike[] = [];
  const extended: number[] = [];
  const routeHolder: { routes: VercelRouteLike[] } = { routes: [] };
  const state: FakeSandboxState = {
    status: "running",
    expiresAt: Date.now() + 3_600_000,
    region: "iad1",
    activeCpuUsageMs: undefined,
    sandboxTotalActiveCpuMs: undefined,
    duration: undefined,
    hasNoSession: false,
  };
  let stopCalls = 0;

  const session = {
    get status() {
      return state.status;
    },
    vcpus: 2,
    memory: 4096,
    get region() {
      return state.region;
    },
    get duration() {
      return state.duration;
    },
    get activeCpuUsageMs() {
      return state.activeCpuUsageMs;
    },
    get routes() {
      return routeHolder.routes;
    },
    runCommand: vi.fn(async (params: VercelRunCommandParamsLike) => {
      execs.push(params);
      const result = await onExec?.(params);
      if (!result) return { exitCode: 0 };
      // Deliver output in two slices so the sinks are exercised as streams.
      for (const [sink, text] of [
        [params.stdout, result.stdout],
        [params.stderr, result.stderr],
      ] as const) {
        const middle = Math.ceil((text ?? "").length / 2);
        for (const slice of [text?.slice(0, middle), text?.slice(middle)]) {
          if (slice) sink?.write(slice);
        }
      }
      return { exitCode: result.exitCode, durationMs: result.durationMs };
    }),
    extendTimeout: vi.fn(async (durationMs: number) => {
      extended.push(durationMs);
      state.expiresAt += durationMs;
    }),
    writeFiles: vi.fn(async (files: VercelFileWriteLike[]) => {
      writes.push(...files);
    }),
    readFile: vi.fn(
      async (
        _file: { path: string },
        _opts?: { signal?: AbortSignal },
      ): Promise<VercelByteStreamLike | null> =>
        byteStream([new Uint8Array([1, 2, 3])]).stream,
    ),
    readFileToBuffer: vi.fn(
      async (): Promise<Uint8Array | null> => new Uint8Array([1, 2, 3]),
    ),
    domain: (port: number) => {
      const route = routeHolder.routes.find((entry) => entry.port === port);
      if (!route) throw new Error(`No route for port ${port}`);
      return `https://${route.subdomain}.vercel.run`;
    },
  } satisfies VercelSessionLike;

  const sandbox = {
    name: "kubik-session-test",
    get status() {
      return state.status;
    },
    get expiresAt() {
      return new Date(state.expiresAt);
    },
    get totalActiveCpuDurationMs() {
      return state.sandboxTotalActiveCpuMs;
    },
    currentSession: () => {
      if (state.hasNoSession) {
        throw new Error(
          "No active session. Run a command or call resume first.",
        );
      }
      return session;
    },
    update: vi.fn(async (params: { ports?: number[] }) => {
      if (!params.ports) return;
      routeHolder.routes = params.ports.map((port) => ({
        port,
        subdomain: `sb-${port}`,
      }));
    }),
    stop: vi.fn(async () => {
      stopCalls += 1;
      if (stopCalls > 1) throw new Error("No active session to stop.");
      state.status = "stopped";
      state.activeCpuUsageMs = 1500;
      state.duration = 90_000;
      return {};
    }),
  } satisfies VercelSandboxLike;

  return {
    sandbox,
    session,
    state,
    execs,
    writes,
    extended,
    routes: routeHolder,
  };
}

function fakeClient(
  sandbox: VercelSandboxLike,
  overrides: {
    create?: () => Promise<VercelSandboxLike>;
    get?: () => Promise<VercelSandboxLike>;
  } = {},
) {
  const creates: VercelSandboxCreateParamsLike[] = [];
  const gets: VercelSandboxGetParamsLike[] = [];
  const client: VercelClientLike = {
    createSandbox: vi.fn(async (params: VercelSandboxCreateParamsLike) => {
      creates.push(params);
      return overrides.create ? await overrides.create() : sandbox;
    }),
    getSandbox: vi.fn(async (params: VercelSandboxGetParamsLike) => {
      gets.push(params);
      return overrides.get ? await overrides.get() : sandbox;
    }),
    createLogSink: (onChunk: (chunk: string) => void) => ({
      write: (chunk: string) => {
        onChunk(chunk);
      },
    }),
  };
  return { client, creates, gets };
}

function setup(onExec?: ExecHandler, env: Partial<typeof ENV> = {}) {
  const fake = fakeSandbox(onExec);
  const { client, creates, gets } = fakeClient(fake.sandbox);
  const factory = vi.fn((_creds: ResolvedVercelCredentials) => client);
  const adapter = createVercelAdapter(factory, env);
  return { ...fake, client, creates, gets, factory, adapter };
}

async function sessionHandle(onExec?: ExecHandler) {
  const fake = setup(onExec);
  const handle = await fake.adapter.connectSessionSandbox!(
    "kubik-session-test",
    BYOK,
  );
  return { ...fake, handle };
}

/** The last shell script of an exec, which is where the adapter's commands land. */
function scriptOf(params: VercelRunCommandParamsLike): string {
  return params.args?.[params.args.length - 1] ?? "";
}

describe("Vercel credentials", () => {
  it("needs all three fields and never completes a partial set from env", async () => {
    const factory = vi.fn();
    const adapter = createVercelAdapter(factory, ENV);
    expect(adapter.configured()).toBe(true);
    expect(adapter.configured({ byokOnly: true })).toBe(false);
    expect(adapter.configured(BYOK)).toBe(true);
    for (const partial of [
      { vercelToken: TOKEN },
      { vercelTeamId: "team_test" },
      { vercelProjectId: "prj_test" },
      { vercelToken: TOKEN, vercelTeamId: "team_test" },
      { vercelToken: TOKEN, vercelProjectId: "prj_test" },
      { vercelTeamId: "team_test", vercelProjectId: "prj_test" },
      { vercelToken: " ", vercelTeamId: "team_test", vercelProjectId: " " },
    ]) {
      expect(adapter.configured(partial), JSON.stringify(partial)).toBe(false);
      expect(
        isProviderConfiguredWithEnv("vercel", partial, ENV),
        JSON.stringify(partial),
      ).toBe(false);
      await expect(
        adapter.create(
          { runId: "r", attemptNumber: 1, timeoutSeconds: 10 },
          partial,
        ),
      ).rejects.toMatchObject({ status: 401, failureClass: "setup" });
      await expect(
        adapter.killByRef("kubik-session-test", partial),
      ).rejects.toMatchObject({ status: 401 });
      await expect(
        adapter.createSessionSandbox!(SESSION_SPEC, partial),
      ).rejects.toMatchObject({ status: 401 });
      await expect(
        adapter.connectSessionSandbox!("kubik-session-test", partial),
      ).rejects.toMatchObject({ status: 401 });
      expect(
        await adapter.getUsageByRef!("kubik-session-test", partial),
      ).toBeNull();
    }
    expect(factory).not.toHaveBeenCalled();

    expect(
      createVercelAdapter(factory, { VERCEL_TOKEN: "vcp" }).configured(),
    ).toBe(false);
    expect(
      createVercelAdapter(factory, {
        ...ENV,
        VERCEL_PROJECT_ID: "",
      }).configured(),
    ).toBe(false);
    expect(isProviderConfiguredWithEnv("vercel", undefined, ENV)).toBe(true);
    expect(isProviderConfiguredWithEnv("vercel", BYOK, {})).toBe(true);
    expect(isProviderConfiguredWithEnv("vercel", { byokOnly: true }, ENV)).toBe(
      false,
    );
  });

  it("passes the caller's or the operator's fields whole, never mixed", async () => {
    const { factory, adapter } = setup(undefined, ENV);
    await adapter.killByRef("kubik-session-test", BYOK);
    await adapter.killByRef("kubik-session-test");
    await adapter.killByRef("kubik-session-test", {
      ...BYOK,
      vercelTeamId: "team_mine",
    });
    expect(factory.mock.calls.map(([creds]) => creds)).toEqual([
      { token: TOKEN, teamId: "team_test", projectId: "prj_test" },
      { token: ENV.VERCEL_TOKEN, teamId: "team_env", projectId: "prj_env" },
      { token: TOKEN, teamId: "team_mine", projectId: "prj_test" },
    ]);
  });

  it("refuses an OIDC token from the caller with a setup error and never builds a client", async () => {
    const factory = vi.fn();
    const adapter = createVercelAdapter(factory, ENV);
    const oidcByok = { ...BYOK, vercelToken: OIDC_JWT };
    expect(adapter.configured(oidcByok)).toBe(false);
    await expect(
      adapter.create(
        { runId: "r", attemptNumber: 1, timeoutSeconds: 10 },
        oidcByok,
      ),
    ).rejects.toMatchObject(OIDC_REJECTED);
    await expect(
      adapter.killByRef("kubik-session-test", oidcByok),
    ).rejects.toMatchObject(OIDC_REJECTED);
    await expect(
      adapter.createSessionSandbox!(SESSION_SPEC, oidcByok),
    ).rejects.toMatchObject(OIDC_REJECTED);
    await expect(
      adapter.connectSessionSandbox!("kubik-session-test", oidcByok),
    ).rejects.toMatchObject(OIDC_REJECTED);
    expect(
      await adapter.getUsageByRef!("kubik-session-test", oidcByok),
    ).toBeNull();
    expect(factory).not.toHaveBeenCalled();
    // A caller's access token still wins over an operator's OIDC token.
    expect(adapter.configured(BYOK)).toBe(true);
  });

  it("refuses an OIDC token from the operator's environment the same way", async () => {
    const factory = vi.fn();
    const adapter = createVercelAdapter(factory, {
      ...ENV,
      VERCEL_TOKEN: OIDC_JWT,
    });
    expect(adapter.configured()).toBe(false);
    await expect(
      adapter.create({ runId: "r", attemptNumber: 1, timeoutSeconds: 10 }),
    ).rejects.toMatchObject(OIDC_REJECTED);
    await expect(adapter.killByRef("kubik-session-test")).rejects.toMatchObject(
      OIDC_REJECTED,
    );
    expect(await adapter.getUsageByRef!("kubik-session-test")).toBeNull();
    expect(factory).not.toHaveBeenCalled();
  });

  it("tells OIDC tokens from access tokens by the SDK's own three-part rule", () => {
    const creds = { token: TOKEN, teamId: "team_test", projectId: "prj_test" };
    expect(() => assertVercelAccessToken(creds)).not.toThrow();
    expect(() => assertVercelAccessToken(null)).not.toThrow();
    // Only a JWT has the SDK refresh it through `@vercel/oidc`; a token with
    // another number of dots is sent as the access token it is.
    for (const token of [OIDC_JWT, `a.b.${"c".repeat(40)}`]) {
      expect(() => assertVercelAccessToken({ ...creds, token })).toThrow(
        OIDC_REJECTED.message,
      );
    }
    for (const token of ["vcp_two.parts", "a.b.c.d"]) {
      expect(() => assertVercelAccessToken({ ...creds, token })).not.toThrow();
    }
  });

  describe("default client factory", () => {
    it("pins the API origin and sends all three fields on every SDK call", async () => {
      const { sandbox } = fakeSandbox();
      const create = vi.fn(
        async (_params: VercelSandboxCreateParamsLike) => sandbox,
      );
      const get = vi.fn(async (_params: VercelSandboxGetParamsLike) => sandbox);
      vi.doMock("@vercel/sandbox", () => ({ Sandbox: { create, get } }));
      const adapter = createVercelAdapter(undefined, ENV);

      await adapter.create({
        runId: "r",
        attemptNumber: 1,
        timeoutSeconds: 10,
      });
      await adapter.connectSessionSandbox!("kubik-session-test");

      expect(create).toHaveBeenCalledTimes(1);
      expect(create.mock.calls[0][0]).toMatchObject({
        token: ENV.VERCEL_TOKEN,
        teamId: ENV.VERCEL_TEAM_ID,
        projectId: ENV.VERCEL_PROJECT_ID,
        baseUrl: VERCEL_API_BASE_URL,
        persistent: false,
        ports: [],
        region: VERCEL_REGION,
        resources: { vcpus: 1 },
      });
      expect(get).toHaveBeenCalledWith({
        name: "kubik-session-test",
        resume: false,
        token: ENV.VERCEL_TOKEN,
        teamId: ENV.VERCEL_TEAM_ID,
        projectId: ENV.VERCEL_PROJECT_ID,
        baseUrl: VERCEL_API_BASE_URL,
      });
    });

    it("stops an OIDC token before the SDK, which would refresh it, is loaded", async () => {
      const sandbox = fakeSandbox().sandbox;
      const create = vi.fn(async () => sandbox);
      const get = vi.fn(async () => sandbox);
      vi.doMock("@vercel/sandbox", () => ({ Sandbox: { create, get } }));
      const adapter = createVercelAdapter(undefined, {
        ...ENV,
        VERCEL_TOKEN: OIDC_JWT,
      });

      await expect(
        adapter.create({ runId: "r", attemptNumber: 1, timeoutSeconds: 10 }),
      ).rejects.toMatchObject(OIDC_REJECTED);
      await expect(
        adapter.connectSessionSandbox!("kubik-session-test"),
      ).rejects.toMatchObject(OIDC_REJECTED);

      expect(create).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    });

    it("streams SDK output through the sink it hands to the SDK", async () => {
      const { sandbox, session } = fakeSandbox();
      vi.doMock("@vercel/sandbox", () => ({
        Sandbox: { create: async () => sandbox, get: async () => sandbox },
      }));
      const adapter = createVercelAdapter(undefined, ENV);
      const handle = await adapter.connectSessionSandbox!("kubik-session-test");
      session.runCommand.mockImplementationOnce(async (params) => {
        params.stdout?.write("out");
        params.stderr?.write("err");
        return { exitCode: 0 };
      });

      const result = await handle.exec("true", { timeoutSeconds: 5 });

      expect(result).toMatchObject({
        exitCode: 0,
        stdout: "out",
        stderr: "err",
      });
    });
  });
});

describe("Vercel create arguments", () => {
  it("maps every size to resources.vcpus with no snapshots, ports or signing", async () => {
    const { adapter, creates } = setup();
    const entries: Array<SizeTableEntry | undefined> = [undefined];
    for (const size of ["small", "medium", "large", "xlarge"] as const) {
      const entry = VERCEL_DESCRIPTOR.sizeTable.sizes[size];
      if (entry) entries.push(entry);
    }
    for (const size of entries) {
      await adapter.create(
        { runId: "run-1", attemptNumber: 2, timeoutSeconds: 30, size },
        BYOK,
      );
    }

    expect(creates.map((c) => c.resources.vcpus)).toEqual([1, 1, 2, 4]);
    for (const params of creates) {
      expect(params).toMatchObject({
        ports: [],
        persistent: false,
        region: "iad1",
        timeout: 90_000,
        tags: { "kubik-run": "run-1", "kubik-attempt": "2" },
      });
      expect(params.image).toBeUndefined();
      expect(params.name).toMatch(/^kubik-run-runx1-2-[a-z0-9]{1,8}$/);
      expect(params.name.length).toBeLessThanOrEqual(48);
    }
    expect(VERCEL_DESCRIPTOR.sizeTable.sizes.xlarge).toBeUndefined();
  });

  it("clamps lifetimes to one minute and 24 hours with a margin past the deadline", async () => {
    const { adapter, creates } = setup();
    await adapter.create(
      { runId: "r", attemptNumber: 1, timeoutSeconds: 0.2 },
      BYOK,
    );
    await adapter.create(
      { runId: "r", attemptNumber: 1, timeoutSeconds: 200_000 },
      BYOK,
    );
    await adapter.create(
      { runId: "r", attemptNumber: 1, timeoutSeconds: Number.NaN },
      BYOK,
    );
    await adapter.createSessionSandbox!(SESSION_SPEC, BYOK);
    await adapter.createSessionSandbox!(
      { ...SESSION_SPEC, ttlSeconds: 86_400 },
      BYOK,
    );
    await adapter.createSessionSandbox!(
      { ...SESSION_SPEC, ttlSeconds: Number.POSITIVE_INFINITY },
      BYOK,
    );

    expect(creates.map((c) => c.timeout)).toEqual([
      61_000, 86_400_000, 61_000, 360_000, 86_400_000, 120_000,
    ]);
    expect(creates[3].tags).toEqual({
      "kubik-session": "s",
      "kubik-attempt": "1",
    });
    expect(creates[3].name).toMatch(/^kubik-session-s-1-[a-z0-9]{1,8}$/);
  });

  it("keeps a TTL that fits the 45-minute Hobby maximum inside it", async () => {
    const { adapter, creates } = setup();
    for (const ttlSeconds of [2_639, 2_640, 2_650, 2_700, 2_701]) {
      await adapter.createSessionSandbox!(
        { ...SESSION_SPEC, ttlSeconds },
        BYOK,
      );
    }

    // The 60-second margin is kept while it fits and trimmed once it would
    // cross 2,700 seconds, which a Hobby team rejects.
    expect(creates.map((c) => c.timeout)).toEqual([
      2_699_000, 2_700_000, 2_700_000, 2_700_000, 2_761_000,
    ]);
  });

  it("passes a Custom Image through as a VCR reference", async () => {
    const { adapter, creates } = setup();
    await adapter.createSessionSandbox!(
      { ...SESSION_SPEC, image: "my-team/my-repo:v1" },
      BYOK,
    );
    expect(creates[0].image).toBe("my-team/my-repo:v1");
  });
});

describe("Vercel create failures", () => {
  async function createRejecting(
    error: Error,
    spec: typeof SESSION_SPEC & { size?: SizeTableEntry } = SESSION_SPEC,
  ) {
    const { sandbox } = fakeSandbox();
    const { client } = fakeClient(sandbox, {
      create: async () => {
        throw error;
      },
    });
    const adapter = createVercelAdapter(() => client, {});
    const result = adapter.createSessionSandbox!(spec, BYOK);
    await result.catch(() => {});
    return result;
  }

  it.each([
    [
      apiError(
        400,
        "Status code 400 is not ok: `resources.vcpus` should be <= 4",
      ),
      "infra",
      400,
    ],
    [
      apiError(
        400,
        "Status code 400 is not ok: `timeout` exceeds the plan limit",
      ),
      "infra",
      400,
    ],
    [apiError(402, "Status code 402 is not ok: quota exhausted"), "infra", 402],
    [apiError(429, "Status code 429 is not ok: rate limited"), "infra", 429],
    [apiError(503, "Status code 503 is not ok: unavailable"), "infra", 503],
    [apiError(401, "Status code 401 is not ok: unauthorized"), "setup", 401],
    [apiError(403, "Status code 403 is not ok: forbidden"), "setup", 403],
    [
      apiError(404, "Status code 404 is not ok: project not found"),
      "setup",
      404,
    ],
    [apiError(422, "Status code 422 is not ok: bad image"), "setup", 422],
    [new Error("fetch failed"), "infra", undefined],
  ])("classifies %s", async (error, failureClass, status) => {
    await expect(createRejecting(error)).rejects.toMatchObject({
      providerId: "vercel",
      failureClass,
      status,
    });
  });

  it("reclassifies a size rejection the API reports with another 4xx", async () => {
    await expect(
      createRejecting(
        apiError(
          409,
          "Status code 409 is not ok: resources exhausted for 4 vcpus",
        ),
        { ...SESSION_SPEC, size: VERCEL_DESCRIPTOR.sizeTable.sizes.large },
      ),
    ).rejects.toMatchObject({ failureClass: "infra" });
  });

  it("reclassifies a size rejection on the Run path too, so the Run fails over", async () => {
    const { sandbox } = fakeSandbox();
    const size = VERCEL_DESCRIPTOR.sizeTable.sizes.large;
    let rejection: Error = apiError(
      409,
      "Status code 409 is not ok: resources exhausted for 4 vcpus",
    );
    const { client } = fakeClient(sandbox, {
      create: async () => {
        throw rejection;
      },
    });
    const adapter = createVercelAdapter(() => client, {});
    const spec = {
      runId: "run-1",
      attemptNumber: 1,
      timeoutSeconds: 30,
      size,
    };

    await expect(adapter.create(spec, BYOK)).rejects.toMatchObject({
      providerId: "vercel",
      failureClass: "infra",
      status: 409,
    });

    // The same status without size wording is not a size rejection.
    rejection = apiError(409, "Status code 409 is not ok: name already exists");
    await expect(adapter.create(spec, BYOK)).rejects.toMatchObject({
      failureClass: "setup",
      status: 409,
    });
  });

  it("enforces createTimeoutMs and stops a sandbox that arrives late", async () => {
    const { sandbox } = fakeSandbox();
    let resolveCreate!: (value: VercelSandboxLike) => void;
    const { client } = fakeClient(sandbox, {
      create: () =>
        new Promise<VercelSandboxLike>((resolve) => {
          resolveCreate = resolve;
        }),
    });
    const adapter = createVercelAdapter(() => client, {});

    await expect(
      adapter.createSessionSandbox!(
        {
          ...SESSION_SPEC,
          createTimeoutMs: 10,
          trackPendingCleanup: () => {},
        },
        BYOK,
      ),
    ).rejects.toMatchObject({ failureClass: "infra", status: 504 });
    expect(sandbox.stop).not.toHaveBeenCalled();

    resolveCreate(sandbox);
    await vi.waitFor(() => expect(sandbox.stop).toHaveBeenCalledTimes(1));
  });

  it("sends nothing when the boot was already cancelled", async () => {
    const { adapter, sandbox, creates } = setup();
    await expect(
      adapter.createSessionSandbox!(
        { ...SESSION_SPEC, signal: AbortSignal.abort() },
        BYOK,
      ),
    ).rejects.toMatchObject({ status: 499, failureClass: "infra" });
    expect(creates).toHaveLength(0);
    expect(sandbox.stop).not.toHaveBeenCalled();
  });
});

describe("Vercel exec", () => {
  it("runs the command under bash with a whole-second timeout and the cwd", async () => {
    const { handle, execs } = await sessionHandle(() => ({
      exitCode: 7,
      stdout: "ab",
      stderr: "e",
    }));
    const stdout: string[] = [];
    const stderr: string[] = [];

    const result = await handle.exec('echo "$HOME"', {
      timeoutSeconds: 1.2,
      cwd: "/tmp/work",
      onStdout: (chunk) => stdout.push(chunk),
      onStderr: (chunk) => stderr.push(chunk),
    });

    expect(result).toMatchObject({ exitCode: 7, stdout: "ab", stderr: "e" });
    expect(stdout).toEqual(["a", "b"]);
    expect(stderr).toEqual(["e"]);
    expect(execs[0].cmd).toBe("sh");
    expect(execs[0].args?.slice(0, 3)).toEqual([
      "-c",
      'if command -v bash >/dev/null 2>&1; then exec bash -c "$1"; else eval "$1"; fi',
      "sh",
    ]);
    // User commands are wrapped in a PID-file process group for the abort kill
    // and re-exec'd under bash inside it.
    const script = scriptOf(execs[0]);
    expect(script).toContain("__kubik_pgid_file");
    expect(script).toContain(`exec bash -c '\\''echo "$HOME"'`);
    expect(script).toContain(`else eval '\\''echo "$HOME"'`);
    expect(execs[0]).toMatchObject({ cwd: "/tmp/work", timeoutMs: 2000 });
    expect(execs[0].signal).toBeInstanceOf(AbortSignal);
  });

  it("maps the SDK's SIGKILL on timeout to a 408 command failure", async () => {
    vi.useFakeTimers();
    const { handle, execs } = await sessionHandle(() => {
      vi.advanceTimersByTime(2000);
      return { exitCode: 137 };
    });
    await expect(
      handle.exec("sleep 9", { timeoutSeconds: 1 }),
    ).rejects.toMatchObject({ failureClass: "command", status: 408 });
    // The timed-out process group is cleaned up and no timer is left behind.
    expect(execs.some((entry) => scriptOf(entry).includes("kill -TERM"))).toBe(
      true,
    );
    await vi.advanceTimersByTimeAsync(5_000);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("clamps a huge timeout to 24 hours instead of overflowing into an immediate 408", async () => {
    vi.useFakeTimers();
    const { handle, execs } = await sessionHandle(
      () => new Promise<FakeCommandResult>(() => {}),
    );
    const outcome = vi.fn();
    const pending = handle.exec("sleep 1000", { timeoutSeconds: 1e9 }).then(
      () => outcome("resolved"),
      (error: ProviderAdapterError) => outcome(error.message, error.status),
    );

    // The SDK is asked for a whole day, which a sandbox can serve, not 30 years.
    expect(execs[0].timeoutMs).toBe(86_400_000);
    // A timer given 1e12 ms fires at once; a clamped one keeps waiting.
    await vi.advanceTimersByTimeAsync(3_600_000);
    expect(outcome).not.toHaveBeenCalled();
    expect(execs[0].signal?.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(86_405_000 - 3_600_000);
    expect(outcome).not.toHaveBeenCalled();
    expect(execs[0].signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(3_000);
    await pending;
    expect(outcome).toHaveBeenCalledWith(
      "Vercel command timed out after 86400s",
      408,
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
    ["0", 0],
    ["-5", -5],
  ])(
    "always passes a finite positive timeoutMs for %s timeoutSeconds",
    async (_label, timeoutSeconds) => {
      const { handle, execs } = await sessionHandle(() => ({ exitCode: 0 }));
      await handle.exec("true", { timeoutSeconds });
      const timeoutMs = execs[0].timeoutMs;
      expect(timeoutMs).toBeDefined();
      expect(Number.isFinite(timeoutMs)).toBe(true);
      expect(timeoutMs!).toBeGreaterThan(0);
    },
  );

  it("refuses a command on an already aborted signal without a request", async () => {
    const { handle, execs } = await sessionHandle();
    await expect(
      handle.exec("true", { timeoutSeconds: 1, signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ status: 408 });
    expect(execs).toHaveLength(0);
  });
});

describe("Vercel exec hardening", () => {
  it("stops waiting when the caller aborts and kills the guest process group", async () => {
    // The command never answers; the guest kill does, once it has run.
    const { handle, execs } = await sessionHandle((params) =>
      scriptOf(params).includes("kill -TERM")
        ? { exitCode: 0 }
        : new Promise<FakeCommandResult>(() => {}),
    );
    const controller = new AbortController();
    const pending = handle.exec("sleep 9", {
      timeoutSeconds: 30,
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 408 });

    // The caller was told only once the guest kill had run.
    expect(execs).toHaveLength(2);
    const killParams = execs[1];
    const killScript = scriptOf(killParams);
    expect(killScript).toContain("kill -KILL");
    expect(killScript).toContain("rm -f");
    expect(killScript).toContain("/tmp/.kubik-pgid-");
    expect(killParams.timeoutMs).toBe(3000);
    // The SDK request for the aborted command was cancelled.
    expect(execs[0].signal?.aborted).toBe(true);
  });

  it("tells the caller an abort only after the guest process group is signalled", async () => {
    let finishKill!: () => void;
    const { handle, execs } = await sessionHandle((params) =>
      scriptOf(params).includes("kill -TERM")
        ? new Promise<FakeCommandResult>((resolve) => {
            finishKill = () => resolve({ exitCode: 0 });
          })
        : new Promise<FakeCommandResult>(() => {}),
    );
    const controller = new AbortController();
    const outcome = vi.fn();
    const pending = handle
      .exec("sleep 9", { timeoutSeconds: 30, signal: controller.signal })
      .then(
        () => outcome("resolved"),
        (error: ProviderAdapterError) => outcome(error.status),
      );
    controller.abort();
    await vi.waitFor(() => expect(execs).toHaveLength(2));
    // The kill request is in flight, so the caller is still waiting on it.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(outcome).not.toHaveBeenCalled();

    finishKill();
    await pending;
    expect(outcome).toHaveBeenCalledWith(408);
  });

  it("waits for a guest kill that never answers for at most its 3-second budget", async () => {
    vi.useFakeTimers();
    const { handle } = await sessionHandle(
      () => new Promise<FakeCommandResult>(() => {}),
    );
    const controller = new AbortController();
    const outcome = vi.fn();
    const pending = handle
      .exec("sleep 9", { timeoutSeconds: 30, signal: controller.signal })
      .then(
        () => outcome("resolved"),
        (error: ProviderAdapterError) => outcome(error.status),
      );
    controller.abort();
    await vi.advanceTimersByTimeAsync(2_999);
    expect(outcome).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    await pending;
    expect(outcome).toHaveBeenCalledWith(408);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("stops forwarding stdout and stderr after the caller aborts", async () => {
    let lateOutput!: () => void;
    const { handle } = await sessionHandle((params) =>
      scriptOf(params).includes("kill -TERM")
        ? { exitCode: 0 }
        : new Promise<FakeCommandResult>((resolve) => {
            lateOutput = () => {
              params.stdout?.write("late-out");
              params.stderr?.write("late-err");
              resolve({ exitCode: 0 });
            };
          }),
    );
    const controller = new AbortController();
    const stdout: string[] = [];
    const stderr: string[] = [];
    const pending = handle.exec("sleep 9", {
      timeoutSeconds: 30,
      signal: controller.signal,
      onStdout: (chunk) => stdout.push(chunk),
      onStderr: (chunk) => stderr.push(chunk),
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 408 });

    // The late output must not reach the caller's callbacks or leak rejections.
    lateOutput();
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stdout).toEqual([]);
    expect(stderr).toEqual([]);
  });

  it("kills the guest process group via PID file when aborted mid-exec", async () => {
    const { handle, execs } = await sessionHandle((params) => {
      if (scriptOf(params).includes("kill -TERM")) return { exitCode: 0 };
      return { exitCode: 0, stdout: "partial" };
    });
    const controller = new AbortController();
    const pending = handle.exec("sleep 9", {
      timeoutSeconds: 30,
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 408 });
    await vi.waitFor(() => {
      expect(
        execs.some((entry) => scriptOf(entry).includes("kill -TERM")),
      ).toBe(true);
    });
  });

  it("settles on its backstop when an orphaned child keeps the stream open", async () => {
    vi.useFakeTimers();
    const { handle, execs } = await sessionHandle(
      () => new Promise<FakeCommandResult>(() => {}),
    );
    const outcome = vi.fn();
    const pending = handle
      .exec("sleep 40 & sleep 40", { timeoutSeconds: 1 })
      .then(
        () => outcome("resolved"),
        (error: ProviderAdapterError) => outcome(error.message, error.status),
      );
    await vi.advanceTimersByTimeAsync(5_999);
    // One millisecond before the grace period ends the command is still
    // waiting on the SDK.
    expect(execs[0].signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    // The backstop cancelled the SDK request and sent the guest kill, which
    // never answers here, so the caller keeps waiting on it.
    expect(execs[0].signal?.aborted).toBe(true);
    expect(
      execs.filter((entry) => scriptOf(entry).includes("kill -TERM")),
    ).toHaveLength(1);
    expect(outcome).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(3_000);
    await pending;
    expect(outcome).toHaveBeenCalledWith(
      "Vercel command timed out after 1s",
      408,
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("leaves no timer or request running after a normal exec or an abort", async () => {
    vi.useFakeTimers();
    const { handle, execs } = await sessionHandle(() => ({ exitCode: 0 }));
    await handle.exec("true", { timeoutSeconds: 30 });
    expect(vi.getTimerCount()).toBe(0);

    const controller = new AbortController();
    const execsBeforeAbort = execs.length;
    const pending = handle.exec("sleep 9", {
      timeoutSeconds: 30,
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 408 });
    await vi.advanceTimersByTimeAsync(60_000);
    // Only the command and its best-effort kill; no backstop fires later.
    expect(execs.length).toBe(execsBeforeAbort + 2);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("Vercel lifecycle", () => {
  it("stops the sandbox on kill and treats a second stop as done", async () => {
    const { handle, sandbox } = await sessionHandle();
    await handle.kill();
    await handle.kill();
    expect(sandbox.stop).toHaveBeenCalledTimes(2);
  });

  it("reports other stop failures", async () => {
    const { sandbox } = fakeSandbox();
    sandbox.stop.mockRejectedValueOnce(
      apiError(503, "Status code 503 is not ok: unavailable"),
    );
    const { client } = fakeClient(sandbox);
    const adapter = createVercelAdapter(() => client, {});
    const handle = await adapter.connectSessionSandbox!(
      "kubik-session-test",
      BYOK,
    );
    await expect(handle.kill()).rejects.toMatchObject({
      failureClass: "infra",
      status: 503,
    });
  });

  it("treats killByRef of an unknown or stopped sandbox as already killed", async () => {
    const { sandbox } = fakeSandbox();
    const { client, gets } = fakeClient(sandbox, {
      get: async () => {
        throw apiError(404, "Status code 404 is not ok: sandbox not found");
      },
    });
    const adapter = createVercelAdapter(() => client, {});
    await expect(
      adapter.killByRef("kubik-gone", BYOK),
    ).resolves.toBeUndefined();
    expect(gets).toEqual([{ name: "kubik-gone", resume: false }]);
    expect(sandbox.stop).not.toHaveBeenCalled();

    const stopped = fakeSandbox();
    stopped.state.status = "stopped";
    const stoppedClient = fakeClient(stopped.sandbox);
    const stoppedAdapter = createVercelAdapter(() => stoppedClient.client, {});
    await expect(
      stoppedAdapter.killByRef("kubik-session-test", BYOK),
    ).resolves.toBeUndefined();
    expect(stopped.sandbox.stop).toHaveBeenCalledTimes(1);
  });

  it("refuses to connect to a stopped session instead of resuming it", async () => {
    const { sandbox, state } = fakeSandbox();
    state.status = "stopped";
    state.activeCpuUsageMs = 1500;
    state.duration = 90_000;
    const { client, gets } = fakeClient(sandbox);
    const adapter = createVercelAdapter(() => client, {});
    await expect(
      adapter.connectSessionSandbox!("kubik-session-test", BYOK),
    ).rejects.toMatchObject({ failureClass: "infra", status: 404 });
    expect(gets[0].resume).toBe(false);
  });

  it("does nothing on dispose", async () => {
    const { handle, sandbox } = await sessionHandle();
    await handle.dispose!();
    expect(sandbox.stop).not.toHaveBeenCalled();
  });
});

describe("Vercel detached commands", () => {
  it("starts, polls and kills a job through the guest job directory", async () => {
    const { handle, execs } = await sessionHandle((params) => {
      if (scriptOf(params).includes("setsid -f")) {
        return { exitCode: 0, stdout: "42\n" };
      }
      if (scriptOf(params).includes('echo "STATUS $st"')) {
        return { exitCode: 0, stdout: "STATUS exited 3\nOUT 0 \nERR 0 \n" };
      }
      return { exitCode: 0 };
    });

    const started = await handle.startDetached("sleep 1", { cmdId: "job1" });
    expect(started).toEqual({ remoteCommandRef: "job1:42", pid: 42 });
    expect(scriptOf(execs[0])).toContain("/tmp/.kubik-jobs/job1");
    await expect(
      handle.pollDetached(started.remoteCommandRef, {
        stdoutOffset: 0,
        stderrOffset: 0,
        maxBytes: 1024,
      }),
    ).resolves.toMatchObject({ status: "exited", exitCode: 3 });
    await handle.killDetached(started.remoteCommandRef);
    expect(scriptOf(execs.at(-1)!)).toContain("kill -TERM -42 42");
  });

  it("fails a detached start that does not return a PID", async () => {
    const { handle } = await sessionHandle(() => ({
      exitCode: 1,
      stderr: "no setsid",
    }));
    await expect(handle.startDetached("sleep 1")).rejects.toMatchObject({
      failureClass: "infra",
      status: 500,
      message: "no setsid",
    });
  });

  it("reports lost and ignores a kill once the sandbox is gone", async () => {
    const { handle } = await sessionHandle(() => {
      throw apiError(410, "Status code 410 is not ok: sandbox stopped");
    });
    await expect(
      handle.pollDetached("job1:42", {
        stdoutOffset: 5,
        stderrOffset: 6,
        maxBytes: 1024,
      }),
    ).resolves.toMatchObject({
      status: "lost",
      nextStdoutOffset: 5,
      nextStderrOffset: 6,
    });
    await expect(handle.killDetached("job1:42")).resolves.toBeUndefined();
    await expect(
      handle.exec("true", { timeoutSeconds: 1 }),
    ).rejects.toMatchObject({ failureClass: "infra", status: 404 });
  });

  it("generates a BusyBox and uutils-safe poll script with a tail/head fallback", async () => {
    const { handle, execs } = await sessionHandle((params) =>
      scriptOf(params).includes("STATUS")
        ? { exitCode: 0, stdout: "STATUS running\nOUT 0 \nERR 0 \n" }
        : { exitCode: 0 },
    );
    await handle.pollDetached("job1:42", {
      stdoutOffset: 0,
      stderrOffset: 0,
      maxBytes: 1024,
    });
    const pollScript = scriptOf(execs[0]);
    expect(pollScript).toContain("dd iflag=skip_bytes,count_bytes");
    expect(pollScript).toContain("tail -c +");
    expect(pollScript).toContain("head -c 1024");
  });

  it("fails closed with 502 infra on a non-zero probe exit", async () => {
    const { handle } = await sessionHandle(() => ({
      exitCode: 1,
      stdout: "STATUS running\nOUT 0 \nERR 0 \n",
      stderr: "probe failed",
    }));
    await expect(
      handle.pollDetached("job1:42", {
        stdoutOffset: 0,
        stderrOffset: 0,
        maxBytes: 1024,
      }),
    ).rejects.toMatchObject({
      providerId: "vercel",
      failureClass: "infra",
      status: 502,
      message: "probe failed",
    });
  });

  it.each([
    ["missing STATUS", "OUT 0 \nERR 0 \n"],
    ["missing OUT", "STATUS running\nERR 0 \n"],
    ["missing ERR", "STATUS running\nOUT 0 \n"],
    ["non-numeric OUT count", "STATUS running\nOUT abc \nERR 0 \n"],
    ["non-numeric ERR count", "STATUS running\nOUT 0 \nERR xyz \n"],
    ["empty slice with unread bytes", "STATUS running\nOUT 100 \nERR 0 \n"],
  ])("fails closed with 502 infra on %s", async (_label, stdout) => {
    const { handle } = await sessionHandle(() => ({ exitCode: 0, stdout }));
    await expect(
      handle.pollDetached("job1:42", {
        stdoutOffset: 0,
        stderrOffset: 0,
        maxBytes: 1024,
      }),
    ).rejects.toMatchObject({
      providerId: "vercel",
      failureClass: "infra",
      status: 502,
    });
  });

  it.each(["missing", "lost"])(
    "reports a job the probe marks %s as lost without OUT or ERR lines",
    async (marker) => {
      const { handle } = await sessionHandle(() => ({
        exitCode: 0,
        stdout: `STATUS ${marker}\n`,
      }));
      // The probe exits after the STATUS line when the job directory is gone.
      await expect(
        handle.pollDetached("job1:42", {
          stdoutOffset: 5,
          stderrOffset: 6,
          maxBytes: 1024,
        }),
      ).resolves.toEqual({
        status: "lost",
        stdoutChunk: "",
        stderrChunk: "",
        nextStdoutOffset: 5,
        nextStderrOffset: 6,
      });
    },
  );
});

describe("Vercel files", () => {
  /** Answers the adapter's size probe with `size` bytes and nothing else. */
  const sizeProbe = (size: number) => (params: VercelRunCommandParamsLike) =>
    scriptOf(params).includes("wc -c")
      ? { exitCode: 0, stdout: `${size}\n` }
      : { exitCode: 0 };

  it("writes through the session file API and streams a size-checked file", async () => {
    const { handle, session, execs } = await sessionHandle(sizeProbe(3));
    const bytes = new Uint8Array([9]);
    await handle.writeFile("/tmp/kubik/a", bytes);
    expect(session.writeFiles).toHaveBeenCalledWith([
      { path: "/tmp/kubik/a", content: bytes },
    ]);
    expect(execs).toHaveLength(0);

    // The streamed chunks are joined into the file's bytes.
    session.readFile.mockResolvedValueOnce(
      byteStream([new Uint8Array([1, 2]), new Uint8Array([3])]).stream,
    );
    await expect(handle.readFile("/tmp/kubik/a", 3)).resolves.toEqual(
      new Uint8Array([1, 2, 3]),
    );
    expect(scriptOf(execs[0])).toContain("wc -c < '/tmp/kubik/a'");
    expect(session.readFile).toHaveBeenCalledWith(
      { path: "/tmp/kubik/a" },
      { signal: expect.any(AbortSignal) },
    );
    expect(session.readFileToBuffer).not.toHaveBeenCalled();
  });

  it("reads an empty file and one exactly at the byte limit", async () => {
    const { handle, session } = await sessionHandle(sizeProbe(3));
    session.readFile.mockResolvedValueOnce(byteStream([]).stream);
    await expect(handle.readFile("/tmp/kubik/a", 3)).resolves.toHaveLength(0);

    session.readFile.mockResolvedValueOnce(
      byteStream([new Uint8Array(2), new Uint8Array(1)]).stream,
    );
    await expect(handle.readFile("/tmp/kubik/a", 3)).resolves.toHaveLength(3);
  });

  it("cuts the stream off at the byte limit instead of buffering a file that grew", async () => {
    // The probe counts 3 bytes; the file holds 6 by the time it is read.
    const { handle, session } = await sessionHandle(sizeProbe(3));
    const grown = byteStream([
      new Uint8Array(2),
      new Uint8Array(2),
      new Uint8Array(2),
    ]);
    session.readFile.mockResolvedValueOnce(grown.stream);

    await expect(handle.readFile("/tmp/kubik/a", 3)).rejects.toMatchObject({
      failureClass: "setup",
      status: 413,
      message: "Remote file exceeds 3 bytes limit",
    });
    // Reading stopped at the chunk that crossed the limit: the last chunk
    // was never pulled, and the response behind it was released.
    expect(grown.served()).toBe(2);
    expect(grown.stream.destroy).toHaveBeenCalledTimes(1);
    expect(session.readFile.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(session.readFileToBuffer).not.toHaveBeenCalled();
  });

  it("maps a failure part-way through the stream to an infra error", async () => {
    const { handle, session } = await sessionHandle(sizeProbe(3));
    const failing = {
      async *[Symbol.asyncIterator]() {
        yield new Uint8Array(1);
        throw apiError(502, "Status code 502 is not ok: upstream closed");
      },
    } satisfies VercelByteStreamLike;
    session.readFile.mockResolvedValueOnce(failing);

    await expect(handle.readFile("/tmp/kubik/a", 3)).rejects.toMatchObject({
      providerId: "vercel",
      failureClass: "infra",
      status: 502,
    });
  });

  it("falls back to a whole-file read, still size-checked, when the SDK cannot stream", async () => {
    const { handle, session } = await sessionHandle(sizeProbe(3));
    const withoutStream = session as Partial<typeof session>;
    delete withoutStream.readFile;

    session.readFileToBuffer.mockResolvedValueOnce(new Uint8Array([9, 8, 7]));
    await expect(handle.readFile("/tmp/kubik/a", 3)).resolves.toEqual(
      new Uint8Array([9, 8, 7]),
    );
    session.readFileToBuffer.mockResolvedValueOnce(new Uint8Array(4));
    await expect(handle.readFile("/tmp/kubik/a", 3)).rejects.toMatchObject({
      status: 413,
    });
  });

  it("maps a missing file to 404 without downloading", async () => {
    const { handle, session } = await sessionHandle(() => ({
      exitCode: 0,
      stdout: "MISSING\n",
    }));
    session.readFile.mockResolvedValueOnce(null);
    await expect(handle.readFile("/tmp/kubik/none", 10)).rejects.toMatchObject({
      failureClass: "setup",
      status: 404,
    });
  });

  it("refuses an oversized archive before downloading and removes the temp file", async () => {
    const { handle, execs, session } = await sessionHandle((params) =>
      scriptOf(params).startsWith("tar -czf")
        ? { exitCode: 0, stdout: "2048\n" }
        : { exitCode: 0 },
    );
    await expect(handle.downloadArchive("/tmp/d", 1024)).rejects.toMatchObject({
      status: 413,
    });
    expect(session.readFile).not.toHaveBeenCalled();
    expect(session.readFileToBuffer).not.toHaveBeenCalled();
    expect(scriptOf(execs.at(-1)!)).toMatch(/^rm -f /);
  });

  it("cuts an archive off at the byte limit when it grows after the pack probe", async () => {
    const { handle, execs, session } = await sessionHandle((params) =>
      scriptOf(params).startsWith("tar -czf")
        ? { exitCode: 0, stdout: "1024\n" }
        : { exitCode: 0 },
    );
    const grown = byteStream([
      new Uint8Array(600),
      new Uint8Array(600),
      new Uint8Array(600),
    ]);
    session.readFile.mockResolvedValueOnce(grown.stream);

    await expect(handle.downloadArchive("/tmp/d", 1024)).rejects.toMatchObject({
      failureClass: "setup",
      status: 413,
      message: "Archive exceeds 1024 bytes limit",
    });
    expect(grown.served()).toBe(2);
    expect(grown.stream.destroy).toHaveBeenCalledTimes(1);
    expect(scriptOf(execs.at(-1)!)).toMatch(/^rm -f /);
  });
});

describe("Vercel preview URLs", () => {
  it("registers a port on the running session and returns the public URL", async () => {
    const { handle, sandbox, routes } = await sessionHandle();
    await expect(
      handle.getPreviewUrl!(3000, { access: "auto" }),
    ).resolves.toEqual({
      url: "https://sb-3000.vercel.run",
      access: "public",
      port: 3000,
      expiresAt: null,
    });
    expect(sandbox.update).toHaveBeenCalledWith({ ports: [3000] }, undefined);

    // A second port keeps the first registered; the same port makes no call.
    await handle.getPreviewUrl!(8080, { access: "public" });
    expect(sandbox.update).toHaveBeenLastCalledWith(
      { ports: [3000, 8080] },
      undefined,
    );
    await handle.getPreviewUrl!(3000);
    expect(sandbox.update).toHaveBeenCalledTimes(2);
    expect(routes.routes.map((route) => route.port)).toEqual([3000, 8080]);
  });

  it("merges two ports requested at once instead of dropping one", async () => {
    const { handle, sandbox, routes } = await sessionHandle();
    // Like the real SDK, an update takes effect after a round trip, so two
    // requests made together would otherwise both start from the same list.
    sandbox.update.mockImplementation(async (params: { ports?: number[] }) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      if (!params.ports) return;
      routes.routes = params.ports.map((port) => ({
        port,
        subdomain: `sb-${port}`,
      }));
    });

    const [first, second] = await Promise.all([
      handle.getPreviewUrl!(3000, { access: "public" }),
      handle.getPreviewUrl!(8080, { access: "public" }),
    ]);

    expect([first.port, second.port]).toEqual([3000, 8080]);
    expect(sandbox.update).toHaveBeenNthCalledWith(
      1,
      { ports: [3000] },
      undefined,
    );
    expect(sandbox.update).toHaveBeenNthCalledWith(
      2,
      { ports: [3000, 8080] },
      undefined,
    );
    expect(routes.routes.map((route) => route.port)).toEqual([3000, 8080]);
  });

  it("keeps later port requests moving after an earlier one fails", async () => {
    const { handle, sandbox } = await sessionHandle();
    sandbox.update.mockRejectedValueOnce(
      apiError(503, "Status code 503 is not ok: unavailable"),
    );

    const [first, second] = await Promise.allSettled([
      handle.getPreviewUrl!(3000),
      handle.getPreviewUrl!(8080),
    ]);

    expect(first).toMatchObject({
      status: "rejected",
      reason: { failureClass: "infra", status: 503 },
    });
    expect(second).toMatchObject({ status: "fulfilled" });
    expect(sandbox.update.mock.calls.map(([params]) => params.ports)).toEqual([
      [3000],
      [8080],
    ]);
  });

  it("refuses signed access, bad ports and aborted requests", async () => {
    const { handle, sandbox } = await sessionHandle();
    await expect(
      handle.getPreviewUrl!(3000, { access: "signed" }),
    ).rejects.toMatchObject({ status: 422, code: "preview_unsupported" });
    await expect(handle.getPreviewUrl!(70_000)).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      handle.getPreviewUrl!(3000, { signal: AbortSignal.abort() }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(sandbox.update).not.toHaveBeenCalled();
  });

  it("refuses a port past the 15-port limit without dropping earlier ports", async () => {
    const { handle, sandbox, routes } = await sessionHandle();
    routes.routes = Array.from({ length: VERCEL_MAX_PORTS }, (_, index) => ({
      port: 3000 + index,
      subdomain: `sb-${index}`,
    }));
    await expect(handle.getPreviewUrl!(8080)).rejects.toMatchObject({
      failureClass: "setup",
      status: 422,
      message: expect.stringContaining(`${VERCEL_MAX_PORTS} ports`),
    });
    expect(sandbox.update).not.toHaveBeenCalled();
  });

  it("rejects a non-HTTPS route URL", async () => {
    const { handle, session } = await sessionHandle();
    session.domain = () => "http://sb-3000.vercel.run";
    await expect(handle.getPreviewUrl!(3000)).rejects.toMatchObject({
      status: 502,
    });
  });

  it("keeps Vercel tokens out of preview error text", () => {
    const text = redactPreviewErrorText(
      'X-Kubik-Vercel-Token: vcp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123 {"vercelToken":"raw-secret","vercelProjectId":"prj_raw"}',
    );
    expect(text).not.toContain("vcp_ABCD");
    expect(text).not.toContain("raw-secret");
    expect(text).not.toContain("prj_raw");
  });
});

describe("Vercel renewTtl", () => {
  it("extends the provider deadline only by the part the TTL still needs", async () => {
    const { handle, state, extended } = await sessionHandle();
    state.expiresAt = Date.now() + 120_000;
    const result = await handle.renewTtl(600);
    expect(extended).toHaveLength(1);
    // 600 s of TTL plus a 60 s margin, less the 120 s already granted.
    expect(extended[0]).toBeGreaterThanOrEqual(539_000);
    expect(extended[0]).toBeLessThanOrEqual(541_000);
    expect(result).toEqual({
      providerRenewed: true,
      note: `Vercel Sandbox deadline extended by ${Math.round(extended[0] / 1000)}s`,
    });
    expect(state.expiresAt).toBeGreaterThan(Date.now() + 600_000);
  });

  it("reports renewed when the provider deadline already covers the TTL", async () => {
    const { handle, extended } = await sessionHandle();
    await expect(handle.renewTtl(60)).resolves.toEqual({
      providerRenewed: true,
      note: "Vercel Sandbox deadline already covers the TTL",
    });
    expect(extended).toEqual([]);
  });

  it("refuses to renew a stopped session", async () => {
    const { handle, state } = await sessionHandle();
    state.status = "stopped";
    await expect(handle.renewTtl(600)).rejects.toMatchObject({
      failureClass: "infra",
      status: 404,
    });
  });

  it("trims the margin so a deadline that fits the Hobby maximum stays inside it", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const { handle, state, extended } = await sessionHandle();
    // Created 10 minutes ago for 34 minutes 50 seconds, which put the
    // provider deadline 10 seconds inside the 45-minute Hobby maximum.
    const createdAt = Date.now() - 600_500;
    state.expiresAt = createdAt + 2_690_000;

    const result = await handle.renewTtl(2_090, createdAt);

    expect(extended).toEqual([10_000]);
    // 10 minutes elapsed plus 34 minutes 30 seconds asked leaves room for
    // only 10 seconds of the 60-second margin.
    expect(state.expiresAt).toBe(createdAt + 2_700_000);
    expect(result).toEqual({
      providerRenewed: true,
      note: "Vercel Sandbox deadline extended by 10s",
    });

    // A request that is past the maximum from the session's start cannot be
    // served by Hobby either way, so it keeps the margin for plans that can.
    state.expiresAt = createdAt + 2_690_000;
    await handle.renewTtl(2_100, createdAt);
    expect(extended[1]).toBe(71_000);
  });

  it("caps a 45-minute request at 45 minutes when the session's start is unknown", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const { handle, state, extended } = await sessionHandle();
    state.expiresAt = Date.now() + 120_000;

    await handle.renewTtl(2_700);
    // 45 minutes from now, not the 46 the margin would ask for.
    expect(extended).toEqual([2_580_000]);
    expect(state.expiresAt).toBe(Date.now() + 2_700_000);

    // Past 45 minutes the margin is kept as before.
    state.expiresAt = Date.now() + 120_000;
    await handle.renewTtl(2_701);
    expect(extended[1]).toBe(2_641_000);
  });
});

describe("Vercel usage", () => {
  it("returns null until the session has stopped and its meters are populated", () => {
    const running = fakeSandbox();
    expect(vercelUsageFromSandbox(running.sandbox)).toBeNull();

    const stopping = fakeSandbox();
    stopping.state.status = "stopping";
    expect(vercelUsageFromSandbox(stopping.sandbox)).toBeNull();

    const stopped = fakeSandbox();
    stopped.state.status = "stopped";
    expect(vercelUsageFromSandbox(stopped.sandbox)).toBeNull();

    stopped.state.activeCpuUsageMs = 0;
    stopped.state.duration = 0;
    // A session shorter than a minute still bills one minute of memory.
    expect(vercelUsageFromSandbox(stopped.sandbox)).toMatchObject({
      costUsd: Number(((4 / 60) * 0.0212).toFixed(6)),
      exact: false,
      vcpuSeconds: 0,
    });

    stopped.state.hasNoSession = true;
    expect(vercelUsageFromSandbox(stopped.sandbox)).toBeNull();
  });

  it("bills active CPU plus whole minutes of memory at list price", () => {
    const fake = fakeSandbox();
    fake.state.status = "stopped";
    fake.state.activeCpuUsageMs = 1_800_000;
    fake.state.duration = 61_000;
    // 0.5 vCPU-hours * $0.128 + 4 GiB * 2 billed minutes / 60 * $0.0212
    expect(vercelUsageFromSandbox(fake.sandbox)).toEqual({
      costUsd: Number((0.064 + (4 * 2 * 0.0212) / 60).toFixed(6)),
      exact: false,
      vcpuSeconds: 1800,
      // Memory is reported as it is billed, in whole minutes: 61 seconds
      // of running time is 2 minutes of memory.
      memGiBSeconds: 4 * 120,
      runningSeconds: 61,
      currency: "USD",
    });
  });

  it("never bills a stopped session whose meters Vercel has not filled in", () => {
    const stopped = fakeSandbox();
    stopped.state.status = "stopped";
    stopped.state.duration = 90_000;
    // The sandbox total reads 0 until the meters are populated.
    stopped.state.sandboxTotalActiveCpuMs = 0;
    expect(vercelUsageFromSandbox(stopped.sandbox)).toBeNull();

    stopped.state.sandboxTotalActiveCpuMs = undefined;
    expect(vercelUsageFromSandbox(stopped.sandbox)).toBeNull();

    // Once the sandbox total holds a reading it stands in for the session's.
    stopped.state.sandboxTotalActiveCpuMs = 3_600_000;
    expect(vercelUsageFromSandbox(stopped.sandbox)?.vcpuSeconds).toBe(3600);

    // An explicit 0 on the session itself is a reading, and is billed.
    stopped.state.activeCpuUsageMs = 0;
    expect(vercelUsageFromSandbox(stopped.sandbox)?.vcpuSeconds).toBe(0);
  });

  it("reads getUsageByRef as null, not a zero-cost session, until the meters arrive", async () => {
    const { sandbox, state } = fakeSandbox();
    state.status = "stopped";
    state.duration = 90_000;
    state.sandboxTotalActiveCpuMs = 0;
    const { client } = fakeClient(sandbox);
    const adapter = createVercelAdapter(() => client, ENV);

    expect(await adapter.getUsageByRef!("kubik-session-test")).toBeNull();

    state.activeCpuUsageMs = 1_500;
    expect(await adapter.getUsageByRef!("kubik-session-test")).toMatchObject({
      vcpuSeconds: 1.5,
      memGiBSeconds: 4 * 120,
    });
  });

  it("falls back to the sandbox total and to regional pricing", () => {
    const fake = fakeSandbox();
    fake.state.status = "stopped";
    fake.state.region = "fra1";
    fake.state.duration = 30_000;
    fake.state.sandboxTotalActiveCpuMs = 3_600_000;
    // 1 vCPU-hour at fra1's $0.184 plus one billed minute of 4 GiB at $0.0304
    expect(vercelUsageFromSandbox(fake.sandbox)?.costUsd).toBe(
      Number((0.184 + (4 / 60) * 0.0304).toFixed(6)),
    );
  });

  it("reads the meters through getUsageByRef with resume disabled", async () => {
    const { sandbox, state } = fakeSandbox();
    state.status = "stopped";
    state.activeCpuUsageMs = 1000;
    state.duration = 2000;
    const { client, gets } = fakeClient(sandbox);
    const adapter = createVercelAdapter(() => client, ENV);

    expect(await adapter.getUsageByRef!("kubik-session-test")).toMatchObject({
      costUsd: expect.any(Number),
      exact: false,
      vcpuSeconds: 1,
      runningSeconds: 2,
    });
    expect(gets).toEqual([{ name: "kubik-session-test", resume: false }]);
  });

  it("returns null when the sandbox or the credentials are gone", async () => {
    const { sandbox } = fakeSandbox();
    const { client } = fakeClient(sandbox, {
      get: async () => {
        throw apiError(404, "Status code 404 is not ok: sandbox not found");
      },
    });
    const adapter = createVercelAdapter(() => client, ENV);
    expect(await adapter.getUsageByRef!("kubik-gone")).toBeNull();
    expect(
      await adapter.getUsageByRef!("kubik-gone", { byokOnly: true }),
    ).toBeNull();
  });
});

describe("classifyVercelError", () => {
  it.each([
    [
      apiError(401, "Status code 401 is not ok: unauthorized"),
      {},
      "setup",
      401,
    ],
    [apiError(403, "Status code 403 is not ok: forbidden"), {}, "setup", 403],
    [
      apiError(
        400,
        "Status code 400 is not ok: `resources.vcpus` should be <= 4",
      ),
      {},
      "infra",
      400,
    ],
    [apiError(402, "Status code 402 is not ok: quota"), {}, "infra", 402],
    [apiError(429, "Status code 429 is not ok: rate limit"), {}, "infra", 429],
    [apiError(500, "Status code 500 is not ok: boom"), {}, "infra", 500],
    [apiError(408, "Status code 408 is not ok: timeout"), {}, "infra", 408],
    [apiError(422, "Status code 422 is not ok: bad request"), {}, "setup", 422],
    [apiError(404, "Status code 404 is not ok: no project"), {}, "setup", 404],
    [
      apiError(404, "Status code 404 is not ok: no sandbox"),
      { runtime: true },
      "infra",
      404,
    ],
    [
      apiError(410, "Status code 410 is not ok: sandbox stopped"),
      {},
      "infra",
      404,
    ],
    [
      apiError(422, "Status code 422 is not ok: stopping", "sandbox_stopping"),
      {},
      "infra",
      404,
    ],
    [
      new Error("No active session. Run a command or call resume first."),
      {},
      "infra",
      404,
    ],
    [
      Object.assign(new Error("stream ended early"), { name: "StreamError" }),
      {},
      "infra",
      502,
    ],
    [new Error("socket hang up"), {}, "infra", undefined],
  ])("classifies %s", (error, opts, failureClass, status) => {
    expect(classifyVercelError(error, opts)).toMatchObject({
      providerId: "vercel",
      failureClass,
      status,
    });
  });

  it("never relies on the error name, which the SDK leaves as Error", () => {
    const error = apiError(
      400,
      "Status code 400 is not ok: `resources.vcpus` should be <= 4",
    );
    expect(error.name).toBe("Error");
    expect(classifyVercelError(error)).toMatchObject({ failureClass: "infra" });
  });

  it("rethrows an abort and passes an adapter error through", () => {
    const abort = new DOMException("x", "AbortError");
    expect(() => classifyVercelError(abort)).toThrow(abort);
    const adapterError = classifyVercelError(new Error("x"));
    expect(classifyVercelError(adapterError)).toBe(adapterError);
  });
});
