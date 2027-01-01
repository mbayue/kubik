// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { createTarGz } from "./archive.js";
import {
  ProviderAdapterError,
  reclassifySizeRejection,
  type SandboxProviderAdapter,
  type SessionSandboxHandle,
  type SizeTableEntry,
} from "./adapter.js";
import { isProviderConfiguredWithEnv, PROVIDER_CATALOG } from "./catalog.js";
import {
  ARCHIL_CONTROL_BASE_URLS,
  ARCHIL_DESCRIPTOR,
  ARCHIL_FILE_TRANSFER_TIMEOUT_MS,
  ARCHIL_MAX_THROTTLE_WAIT_SECONDS,
  ARCHIL_MAX_TTL_SECONDS,
  ARCHIL_MIN_TTL_SECONDS,
  ARCHIL_SANDBOX_REGIONS,
  archilUsageFromResponse,
  buildArchilCreateRequest,
  buildArchilSandboxName,
  clampArchilTtlSeconds,
  classifyArchilError,
  createArchilAdapter,
  isArchilSandboxGone,
  isArchilSandboxRegion,
  PREVIEW_CLOSE_WAIT_MS,
  type ArchilClientLike,
  type ArchilFetch,
  type ArchilRunOptionsLike,
  type ArchilSandboxCreateRequestLike,
  type ArchilSandboxLike,
} from "./archil.js";

afterEach(() => {
  vi.useRealTimers();
  vi.doUnmock("disk");
});

const ENV = {
  ARCHIL_API_KEY: "key_env_test_0123456789abcdef0123456789",
  ARCHIL_REGION: "aws-us-east-1",
};
const BYOK = {
  archilApiKey: "key_byok_test_0123456789abcdef012345",
  archilRegion: "aws-us-west-2",
};
const CREDS = {
  archilApiKey: ENV.ARCHIL_API_KEY,
  archilRegion: "aws-us-east-1",
};
const SESSION_SPEC = {
  sessionId: "sess_test",
  ttlSeconds: 300,
  maxTtlSeconds: 300,
  attemptNumber: 1,
};
const encoder = new TextEncoder();

/** Shaped like the SDK's `ArchilApiError`: `name`, HTTP `status` and a machine-readable `code`. */
function archilApiError(
  status: number,
  code: string | undefined,
  message: string,
): Error {
  return Object.assign(new Error(message), {
    name: "ArchilApiError",
    status,
    code,
  });
}

function fileTransferError(operation: string, cause: unknown): Error {
  return Object.assign(
    new Error(
      `Sandbox file ${operation} failed for /tmp/x: ${cause instanceof Error ? cause.message : String(cause)}`,
    ),
    {
      name: "SandboxFileTransferError",
      status: 500,
      code: "SANDBOX_FILE_TRANSFER_FAILED",
      cause,
    },
  );
}

interface FakeProcessScript {
  status: "completed" | "failed" | "cancelled" | "timed_out";
  exitCode?: number;
  exitReason?: string;
  chunks: Array<{ stream: "stdout" | "stderr"; data: string | Uint8Array }>;
  /** Output that never ends, for the backstop timer. */
  neverEnds?: boolean;
}

function fakeProcess(script: FakeProcessScript) {
  const output = (async function* () {
    for (const chunk of script.chunks) {
      yield {
        stream: chunk.stream,
        offset: 0,
        data:
          typeof chunk.data === "string"
            ? encoder.encode(chunk.data)
            : chunk.data,
      };
    }
    if (script.neverEnds) {
      await new Promise<never>(() => {});
    }
  })();
  return {
    id: "process_0123456789abcdef0123456789abcdef",
    output,
    kill: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    wait: vi.fn(async () => ({
      status: script.status,
      exitCode: script.exitCode,
      exitReason: script.exitReason,
    })),
  };
}

type RunHandler = (
  script: string,
  options: ArchilRunOptionsLike,
) => FakeProcessScript | Promise<FakeProcessScript>;

interface FakeRun {
  /** The wrapper the adapter sends, which hands `script` to bash. */
  command: string;
  /** The guest script the caller asked for. */
  script: string;
  options: ArchilRunOptionsLike;
}

function makeFakeSandbox(
  onRun?: RunHandler,
  overrides: Partial<{
    name: string;
    status: string;
    exitReason: string;
    hostname: string;
  }> = {},
) {
  const runs: FakeRun[] = [];
  const state = {
    name: overrides.name ?? "kubik-session-test",
    status: overrides.status ?? "running",
    exitReason: overrides.exitReason,
    hostname:
      overrides.hostname ??
      "3000-sandboxroute.prod-aws-us-east-1-green.archil.app",
    deleteStatus: 200 as number,
  };
  const uploadFile = vi.fn(async (_bytes: Uint8Array, _path: string) => {});
  const downloadFile = vi.fn(
    async (_path: string, _write: (chunk: Uint8Array) => void) => {},
  );
  const run = vi.fn(async (command: string, options: ArchilRunOptionsLike) => {
    const script = options.env?.KUBIK_ARCHIL_COMMAND ?? command;
    runs.push({ command, script, options });
    const result = await onRun?.(script, options);
    return fakeProcess(
      result ?? { status: "completed", exitCode: 0, chunks: [] },
    );
  });
  const remove = vi.fn(async () => {
    if (state.deleteStatus !== 200) {
      throw archilApiError(
        state.deleteStatus,
        state.deleteStatus === 404 ? "not_found" : undefined,
        state.deleteStatus === 404 ? "Sandbox not found" : "Internal error",
      );
    }
    state.status = "deleted";
  });
  const setTimeout = vi.fn(async () => sandbox);
  const exposePort = vi.fn(async () => state.hostname);
  const disconnect = vi.fn(async () => {});
  const unexposePort = vi.fn(async (_port: number) => {});
  const sandbox: ArchilSandboxLike = {
    id: "sb_test_0123456789abcdef",
    get name() {
      return state.name;
    },
    get status() {
      return state.status;
    },
    get exitReason() {
      return state.exitReason;
    },
    files: { uploadFile, downloadFile },
    processes: { disconnect },
    run,
    setTimeout,
    exposePort,
    unexposePort,
    delete: remove,
  };
  return {
    sandbox,
    runs,
    state,
    uploadFile,
    downloadFile,
    run,
    remove,
    setTimeout,
    exposePort,
    unexposePort,
    disconnect,
  };
}

function makeFakeArchil(
  onCreate?: (
    request: ArchilSandboxCreateRequestLike,
  ) => Promise<ArchilSandboxLike> | ArchilSandboxLike,
) {
  const defaultSandbox = makeFakeSandbox().sandbox;
  const created: ArchilSandboxCreateRequestLike[] = [];
  const listed: Array<{ name?: string; namePrefix?: string }> = [];
  const state = {
    /** Sandboxes `list()` and `get()` answer with. */
    listing: [] as ArchilSandboxLike[],
    getStatus: 200 as number,
  };
  const create = vi.fn(async (request: ArchilSandboxCreateRequestLike) => {
    created.push(request);
    return (await onCreate?.(request)) ?? defaultSandbox;
  });
  const list = vi.fn(
    async (options?: { name?: string; namePrefix?: string }) => {
      listed.push(options ?? {});
      return state.listing;
    },
  );
  const get = vi.fn(async (id: string) => {
    if (state.getStatus === 404) {
      throw archilApiError(404, "not_found", "Sandbox not found");
    }
    const found = state.listing.find((entry) => entry.id === id);
    if (!found) throw archilApiError(404, "not_found", "Sandbox not found");
    return found;
  });
  const client: ArchilClientLike = {
    sandboxes: { create, list, get },
  };
  return { client, created, listed, state, create, list, get };
}

function makeFetch(responses: Array<{ status: number; body: unknown }>) {
  const calls: Array<{
    url: string;
    headers: Record<string, string> | undefined;
    redirect: "error" | "follow" | "manual" | undefined;
  }> = [];
  const fetchImpl: ArchilFetch = async (input, init) => {
    calls.push({
      url: input,
      headers: init?.headers,
      redirect: init?.redirect,
    });
    const next = responses.shift();
    return new Response(JSON.stringify(next?.body ?? { success: false }), {
      status: next?.status ?? 404,
    });
  };
  return { fetchImpl, calls };
}

async function connectHandle(
  sandbox: ArchilSandboxLike,
  fetchImpl?: ArchilFetch,
): Promise<SessionSandboxHandle> {
  const api = makeFakeArchil(() => sandbox);
  api.state.listing = [sandbox];
  const adapter: SandboxProviderAdapter = createArchilAdapter(
    () => api.client,
    ENV,
    fetchImpl,
  );
  return await adapter.connectSessionSandbox!(sandbox.id, CREDS);
}

describe("Archil descriptor and regions", () => {
  it("matches the catalog entry", () => {
    const catalog = PROVIDER_CATALOG.find((entry) => entry.id === "archil")!;
    expect(ARCHIL_DESCRIPTOR).toBe(catalog);
    expect(catalog).toMatchObject({
      kind: "real",
      imageKind: "oci",
      capabilities: ["ports", "pause", "background"],
      defaultSize: { vcpu: 1, memoryGb: 2 },
      pricing: {
        vcpuHourUsd: 0.055,
        gbHourUsd: 0.02,
        billingModel: "allocated",
        hourlyUsd: 0.095,
      },
    });
    expect(Object.keys(catalog.sizeTable.sizes)).toEqual([
      "small",
      "medium",
      "large",
      "xlarge",
    ]);
    expect(catalog.id).toBe("archil");
  });

  it("accepts only the regions that run sandboxes and pins a control plane for each", () => {
    expect(ARCHIL_SANDBOX_REGIONS).toEqual([
      "aws-us-east-1",
      "aws-us-west-2",
      "aws-eu-west-1",
    ]);
    for (const region of ARCHIL_SANDBOX_REGIONS) {
      expect(isArchilSandboxRegion(region)).toBe(true);
      expect(ARCHIL_CONTROL_BASE_URLS[region]).toMatch(
        /^https:\/\/control\.green\.[a-z0-9-]+\.aws\.prod\.archil\.com$/,
      );
    }
    expect(isArchilSandboxRegion("gcp-us-central1")).toBe(false);
    expect(isArchilSandboxRegion("aws-us-east-2")).toBe(false);
  });

  it("clamps TTLs to the bounds Archil accepts", () => {
    expect(clampArchilTtlSeconds(1)).toBe(ARCHIL_MIN_TTL_SECONDS);
    expect(clampArchilTtlSeconds(59.5)).toBe(60);
    expect(clampArchilTtlSeconds(3600.2)).toBe(3601);
    expect(clampArchilTtlSeconds(ARCHIL_MAX_TTL_SECONDS + 1)).toBe(
      ARCHIL_MAX_TTL_SECONDS,
    );
    expect(clampArchilTtlSeconds(Number.NaN)).toBe(ARCHIL_MIN_TTL_SECONDS);
  });
});

describe("Archil credentials", () => {
  it("is configured only when the key and its region are both present", () => {
    expect(createArchilAdapter(undefined, ENV).configured()).toBe(true);
    expect(
      createArchilAdapter(undefined, {
        ARCHIL_API_KEY: ENV.ARCHIL_API_KEY,
      }).configured(),
    ).toBe(false);
    expect(
      createArchilAdapter(undefined, {
        ARCHIL_REGION: ENV.ARCHIL_REGION,
      }).configured(),
    ).toBe(false);
    expect(createArchilAdapter(undefined, {}).configured()).toBe(false);
    expect(isProviderConfiguredWithEnv("archil", undefined, ENV)).toBe(true);
    expect(
      isProviderConfiguredWithEnv("archil", undefined, {
        ARCHIL_API_KEY: ENV.ARCHIL_API_KEY,
      }),
    ).toBe(false);
  });

  it("uses caller credentials on their own and never completes a partial set from the environment", () => {
    const adapter = createArchilAdapter(undefined, ENV);
    expect(adapter.configured(BYOK)).toBe(true);
    expect(adapter.configured({ archilApiKey: BYOK.archilApiKey })).toBe(false);
    expect(adapter.configured({ archilRegion: BYOK.archilRegion })).toBe(false);
    expect(adapter.configured({ byokOnly: true, ...BYOK })).toBe(true);
    expect(adapter.configured({ byokOnly: true })).toBe(false);
    expect(
      isProviderConfiguredWithEnv("archil", { archilApiKey: "k" }, ENV),
    ).toBe(false);
    expect(isProviderConfiguredWithEnv("archil", { byokOnly: true }, ENV)).toBe(
      false,
    );
  });

  it("treats a key for a region that runs no sandboxes as unconfigured", () => {
    const adapter = createArchilAdapter(undefined, {
      ARCHIL_API_KEY: "k",
      ARCHIL_REGION: "gcp-us-central1",
    });
    expect(adapter.configured()).toBe(false);
    expect(
      adapter.configured({
        archilApiKey: "k",
        archilRegion: "gcp-us-central1",
      }),
    ).toBe(false);
  });

  it("refuses to create without a complete pair or with an unsupported region", async () => {
    const api = makeFakeArchil();
    const missing = createArchilAdapter(() => api.client, {});
    await expect(
      missing.create({ runId: "r", attemptNumber: 1, timeoutSeconds: 10 }),
    ).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "setup",
      status: 401,
    });
    const partial = createArchilAdapter(() => api.client, ENV);
    await expect(
      partial.killByRef("sb_x", { archilApiKey: "k" }),
    ).rejects.toMatchObject({ providerId: "archil", failureClass: "setup" });

    const unsupported = createArchilAdapter(() => api.client, {
      ARCHIL_API_KEY: "k",
      ARCHIL_REGION: "aws-us-east-2",
    });
    await expect(
      unsupported.createSessionSandbox!(SESSION_SPEC),
    ).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "setup",
      status: 400,
      message: expect.stringContaining("aws-us-east-2"),
    });
    expect(api.create).not.toHaveBeenCalled();
  });
});

describe("Archil default client factory", () => {
  it("constructs the SDK client with the key, region and throttle wait passed explicitly", async () => {
    const fake = makeFakeSandbox();
    const api = makeFakeArchil(() => fake.sandbox);
    api.state.listing = [fake.sandbox];
    const construct = vi.fn((_options: Record<string, unknown>) => api.client);
    vi.doMock("disk", () => ({
      // The constructor records its options and hands back the fake client.
      Archil: function Archil(options: Record<string, unknown>) {
        construct(options);
        return api.client;
      },
    }));
    const adapter = createArchilAdapter(undefined, ENV);

    await adapter.create({ runId: "r", attemptNumber: 1, timeoutSeconds: 10 });
    await adapter.connectSessionSandbox!("sb_test_0123456789abcdef", BYOK);
    await adapter.killByRef("sb_test_0123456789abcdef");

    expect(construct).toHaveBeenCalledTimes(3);
    for (const [index, call] of construct.mock.calls.entries()) {
      // Exactly three options: no base URL, timeout or other field is set.
      // The connect call carried the caller's BYOK pair, the others the env pair.
      expect(call[0]).toEqual({
        apiKey: index === 1 ? BYOK.archilApiKey : ENV.ARCHIL_API_KEY,
        region: index === 1 ? BYOK.archilRegion : ENV.ARCHIL_REGION,
        maxThrottleWait: ARCHIL_MAX_THROTTLE_WAIT_SECONDS,
      });
    }
  });

  it("reports a missing optional package as a setup error", async () => {
    vi.doMock("disk", () => {
      throw new Error("Cannot find package 'disk'");
    });
    const adapter = createArchilAdapter(undefined, ENV);
    await expect(
      adapter.create({ runId: "r", attemptNumber: 1, timeoutSeconds: 10 }),
    ).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "setup",
      message: expect.stringContaining("Install it with: npm install disk"),
    });
  });
});

describe("Archil create request", () => {
  const size = (entry: SizeTableEntry) => entry;

  it("names, sizes and labels the sandbox and always disables idle expiry with delete on timeout", () => {
    const request = buildArchilCreateRequest(
      "run",
      "run_abc12345",
      2,
      size({ vcpu: 2, memoryGb: 4, hourlyUsd: 0.19, probedAt: "2026-12-28" }),
      90,
    );
    expect(request).toMatchObject({
      vcpuCount: 2,
      memSizeMiB: 4096,
      maxTtlSeconds: 90,
      idleTtlSeconds: 0,
      onTimeout: "delete",
      labels: { "kubik-run": "run_abc12345", "kubik-attempt": "2" },
    });
    // The owner id is reduced to its last 8 lowercase alphanumeric characters.
    expect(request.name).toMatch(/^kubik-run-abc12345-2-[a-f0-9]{8}$/);
    expect(request.name.length).toBeLessThanOrEqual(63);
    expect(request).not.toHaveProperty("mounts");
    expect(request).not.toHaveProperty("baseImage");

    const session = buildArchilCreateRequest(
      "session",
      "sess_xyz",
      1,
      size({ vcpu: 1, memoryGb: 2, hourlyUsd: 0.095, probedAt: "2026-12-28" }),
      ARCHIL_MAX_TTL_SECONDS + 500,
      "node:22-bookworm-slim",
    );
    expect(session).toMatchObject({
      vcpuCount: 1,
      memSizeMiB: 2048,
      maxTtlSeconds: ARCHIL_MAX_TTL_SECONDS,
      baseImage: "node:22-bookworm-slim",
      labels: { "kubik-session": "sess_xyz", "kubik-attempt": "1" },
    });
    expect(session.name).toMatch(/^kubik-session-sessxxyz-1-[a-f0-9]{8}$/);
  });

  it("builds names Archil accepts and sanitizes labels", () => {
    for (const owner of ["x", "UPPER-CASE/ID_1234567890", "jd7", ""]) {
      const name = buildArchilSandboxName("session", owner, 3);
      expect(name).toMatch(/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/);
      expect(name.length).toBeLessThanOrEqual(63);
      expect(name.startsWith("kubik-")).toBe(true);
    }
    const request = buildArchilCreateRequest(
      "run",
      "run:with spaces/and-dashes",
      -1,
      size({ vcpu: 1, memoryGb: 2, hourlyUsd: 0, probedAt: "2026-12-28" }),
      60,
    );
    expect(request.labels["kubik-attempt"]).toBe("0");
    expect(request.labels["kubik-run"]).toMatch(/^[A-Za-z0-9._-]{1,63}$/);
  });

  it("creates a Run with its timeout plus a margin and returns a handle", async () => {
    const fake = makeFakeSandbox();
    const api = makeFakeArchil(() => fake.sandbox);
    const adapter = createArchilAdapter(() => api.client, ENV);
    const handle = await adapter.create({
      runId: "run_abc12345",
      attemptNumber: 1,
      timeoutSeconds: 30,
      size: ARCHIL_DESCRIPTOR.sizeTable.sizes.medium,
    });

    expect(api.created[0]).toMatchObject({
      vcpuCount: 2,
      memSizeMiB: 4096,
      maxTtlSeconds: 90,
      idleTtlSeconds: 0,
      onTimeout: "delete",
    });
    expect(handle.nativeId).toBe("sb_test_0123456789abcdef");
    await handle.exec("echo hi", { timeoutSeconds: 5 });
    expect(fake.runs[0]).toMatchObject({ options: { timeoutSeconds: 5 } });
    await handle.kill();
    expect(fake.remove).toHaveBeenCalledTimes(1);
  });

  it("creates a Session with its TTL plus a margin and boots the image when one is given", async () => {
    const fake = makeFakeSandbox();
    const api = makeFakeArchil(() => fake.sandbox);
    const adapter = createArchilAdapter(() => api.client, ENV);
    await adapter.createSessionSandbox!({
      ...SESSION_SPEC,
      image: "node:22-bookworm-slim",
      size: ARCHIL_DESCRIPTOR.sizeTable.sizes.large,
    });
    expect(api.created[0]).toMatchObject({
      vcpuCount: 4,
      memSizeMiB: 8192,
      maxTtlSeconds: 360,
      baseImage: "node:22-bookworm-slim",
    });
    await adapter.createSessionSandbox!(SESSION_SPEC);
    expect(api.created[1]).not.toHaveProperty("baseImage");
    expect(api.created[1].maxTtlSeconds).toBe(360);
  });
});

describe("Archil create failures never leak a sandbox", () => {
  it("sweeps by name when the create fails after Archil accepted it", async () => {
    const leftover = makeFakeSandbox(undefined, { status: "failed" });
    const api = makeFakeArchil(async (request) => {
      leftover.state.name = request.name;
      throw archilApiError(
        400,
        "sandbox_invalid_config",
        "The sandbox has invalid config",
      );
    });
    api.state.listing = [leftover.sandbox];
    const adapter = createArchilAdapter(() => api.client, ENV);

    await expect(
      adapter.createSessionSandbox!({ ...SESSION_SPEC, image: "missing:v1" }),
    ).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "setup",
      status: 400,
    });
    expect(api.listed).toEqual([{ name: api.created[0].name }]);
    expect(leftover.remove).toHaveBeenCalledTimes(1);
  });

  it("leaves the sandbox under a conflicting name alone and fails over", async () => {
    const other = makeFakeSandbox();
    const api = makeFakeArchil(async () => {
      throw archilApiError(
        409,
        "sandbox_name_conflict",
        "A sandbox with this name already exists",
      );
    });
    api.state.listing = [other.sandbox];
    const adapter = createArchilAdapter(() => api.client, ENV);

    await expect(
      adapter.create({ runId: "r", attemptNumber: 1, timeoutSeconds: 10 }),
    ).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "infra",
      status: 409,
    });
    expect(api.list).not.toHaveBeenCalled();
    expect(other.remove).not.toHaveBeenCalled();
  });

  it("deletes a sandbox that comes back failed instead of handing it to the caller", async () => {
    const failed = makeFakeSandbox(undefined, {
      status: "failed",
      exitReason: "user initialization failed",
    });
    const adapter = createArchilAdapter(
      () => makeFakeArchil(() => failed.sandbox).client,
      ENV,
    );
    await expect(
      adapter.createSessionSandbox!(SESSION_SPEC),
    ).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "setup",
      status: 400,
      message: expect.stringContaining("user initialization failed"),
    });
    expect(failed.remove).toHaveBeenCalledTimes(1);

    const hostFailed = makeFakeSandbox(undefined, {
      status: "failed",
      exitReason: "host error",
    });
    const other = createArchilAdapter(
      () => makeFakeArchil(() => hostFailed.sandbox).client,
      ENV,
    );
    await expect(
      other.createSessionSandbox!(SESSION_SPEC),
    ).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "infra",
      status: 502,
    });
    expect(hostFailed.remove).toHaveBeenCalledTimes(1);
  });

  it("enforces the create deadline and deletes a sandbox that lands late", async () => {
    vi.useFakeTimers();
    const late = makeFakeSandbox();
    let resolveCreate!: (sandbox: ArchilSandboxLike) => void;
    const api = makeFakeArchil((request) => {
      late.state.name = request.name;
      return new Promise<ArchilSandboxLike>((resolve) => {
        resolveCreate = resolve;
      });
    });
    const adapter = createArchilAdapter(() => api.client, ENV);
    const pending = adapter.createSessionSandbox!({
      ...SESSION_SPEC,
      image: "node:22-bookworm-slim",
      createTimeoutMs: 1000,
      trackPendingCleanup: () => {},
    });
    const rejection = expect(pending).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "infra",
      status: 504,
      message: expect.stringContaining("1000ms"),
    });
    await vi.advanceTimersByTimeAsync(1000);
    await rejection;
    // Nothing is swept by name while the create may still report a conflict.
    expect(api.listed).toEqual([]);

    resolveCreate(late.sandbox);
    await vi.advanceTimersByTimeAsync(0);
    expect(late.remove).toHaveBeenCalledTimes(1);
  });

  it("cancels a boot on the caller's signal and deletes what lands late", async () => {
    const api = makeFakeArchil();
    const adapter = createArchilAdapter(() => api.client, ENV);
    const alreadyAborted = new AbortController();
    alreadyAborted.abort();
    // Nothing is sent for a signal that is already aborted.
    await expect(
      adapter.create({
        runId: "r",
        attemptNumber: 1,
        timeoutSeconds: 10,
        signal: alreadyAborted.signal,
      }),
    ).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "infra",
      status: 499,
    });
    expect(api.create).not.toHaveBeenCalled();

    const late = makeFakeSandbox();
    let resolveCreate!: (sandbox: ArchilSandboxLike) => void;
    const hanging = makeFakeArchil((request) => {
      late.state.name = request.name;
      return new Promise<ArchilSandboxLike>((resolve) => {
        resolveCreate = resolve;
      });
    });
    const second = createArchilAdapter(() => hanging.client, ENV);
    const inFlight = new AbortController();
    const pending = second.create({
      runId: "r",
      attemptNumber: 2,
      timeoutSeconds: 10,
      signal: inFlight.signal,
      trackPendingCleanup: () => {},
    });
    await vi.waitFor(() => expect(hanging.create).toHaveBeenCalledTimes(1));
    inFlight.abort();
    await expect(pending).rejects.toMatchObject({ status: 499 });
    expect(hanging.listed).toEqual([]);
    resolveCreate(late.sandbox);
    await vi.waitFor(() => expect(late.remove).toHaveBeenCalledTimes(1));
  });

  it.each(["deadline", "abort"] as const)(
    "never deletes by name for a conflict reported after the %s",
    async (cause) => {
      vi.useFakeTimers();
      const other = makeFakeSandbox();
      let rejectCreate!: (error: Error) => void;
      const api = makeFakeArchil(
        () =>
          new Promise<ArchilSandboxLike>((_, reject) => {
            rejectCreate = reject;
          }),
      );
      api.state.listing = [other.sandbox];
      const controller = new AbortController();
      const adapter = createArchilAdapter(() => api.client, ENV);
      const rejection = expect(
        adapter.createSessionSandbox!({
          ...SESSION_SPEC,
          createTimeoutMs: 1000,
          signal: controller.signal,
          trackPendingCleanup: () => {},
        }),
      ).rejects.toMatchObject({ status: cause === "abort" ? 499 : 504 });
      await vi.advanceTimersByTimeAsync(0);
      if (cause === "abort") controller.abort();
      await vi.advanceTimersByTimeAsync(1000);
      await rejection;

      rejectCreate(
        archilApiError(409, "sandbox_name_conflict", "name already exists"),
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(api.list).not.toHaveBeenCalled();
      expect(other.remove).not.toHaveBeenCalled();
    },
  );

  it("sweeps by name when the create fails after the deadline", async () => {
    vi.useFakeTimers();
    const leftover = makeFakeSandbox();
    let rejectCreate!: (error: Error) => void;
    const api = makeFakeArchil((request) => {
      leftover.state.name = request.name;
      return new Promise<ArchilSandboxLike>((_, reject) => {
        rejectCreate = reject;
      });
    });
    api.state.listing = [leftover.sandbox];
    const adapter = createArchilAdapter(() => api.client, ENV);
    const rejection = expect(
      adapter.createSessionSandbox!({
        ...SESSION_SPEC,
        createTimeoutMs: 1000,
        trackPendingCleanup: () => {},
      }),
    ).rejects.toMatchObject({ status: 504 });
    await vi.advanceTimersByTimeAsync(1000);
    await rejection;

    rejectCreate(archilApiError(500, undefined, "boom"));
    await vi.advanceTimersByTimeAsync(0);
    expect(api.listed).toEqual([{ name: api.created[0].name }]);
    expect(leftover.remove).toHaveBeenCalledTimes(1);
  });

  it("reports at the 60 s cap and deletes a later create exactly once", async () => {
    vi.useFakeTimers();
    const late = makeFakeSandbox();
    let resolveCreate!: (sandbox: ArchilSandboxLike) => void;
    const api = makeFakeArchil((request) => {
      late.state.name = request.name;
      return new Promise<ArchilSandboxLike>((resolve) => {
        resolveCreate = resolve;
      });
    });
    const adapter = createArchilAdapter(() => api.client, ENV);
    const reports: Promise<unknown>[] = [];
    const rejection = expect(
      adapter.createSessionSandbox!({
        ...SESSION_SPEC,
        createTimeoutMs: 1000,
        trackPendingCleanup: (report) => reports.push(report),
      }),
    ).rejects.toMatchObject({ status: 504 });
    await vi.advanceTimersByTimeAsync(1000);
    await rejection;

    expect(reports).toHaveLength(1);
    let settled = false;
    void reports[0].then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(59_999);
    expect(settled).toBe(false);
    expect(api.list).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toBe(true);
    await expect(reports[0]).resolves.toMatchObject({
      status: "incomplete",
      reason: "budget",
      found: 0,
      deleted: 0,
      foreign: 0,
      lookupAttempts: 0,
      failures: [{ phase: "late" }],
    });
    expect(api.list).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    resolveCreate(late.sandbox);
    await vi.advanceTimersByTimeAsync(0);
    expect(late.remove).toHaveBeenCalledOnce();
    expect(api.list).not.toHaveBeenCalled();
  });

  it("awaits sequential deletes before rethrowing the original create error", async () => {
    const first = makeFakeSandbox(undefined, { status: "failed" });
    const second = makeFakeSandbox(undefined, { status: "failed" });
    let releaseFirstDelete!: () => void;
    first.remove.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseFirstDelete = resolve;
        }),
    );
    const api = makeFakeArchil(async (request) => {
      first.state.name = request.name;
      second.state.name = request.name;
      throw archilApiError(500, undefined, "create failed");
    });
    api.state.listing = [
      first.sandbox,
      {
        ...second.sandbox,
        id: "second",
        get name() {
          return second.state.name;
        },
      },
    ];
    const adapter = createArchilAdapter(() => api.client, ENV);
    const reports: Promise<unknown>[] = [];

    const controller = new AbortController();
    let rejected = false;
    const pending = adapter
      .create({
        runId: "r",
        attemptNumber: 1,
        timeoutSeconds: 10,
        signal: controller.signal,
        trackPendingCleanup: (report) => reports.push(report),
      })
      .catch((error: unknown) => {
        rejected = true;
        throw error;
      });

    await vi.waitFor(() => expect(first.remove).toHaveBeenCalledTimes(1));
    expect(second.remove).not.toHaveBeenCalled();
    expect(rejected).toBe(false);

    controller.abort();
    releaseFirstDelete();
    await expect(pending).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "infra",
      status: 500,
      message: "create failed",
    });
    expect(second.remove).toHaveBeenCalledTimes(1);
    expect(api.list).toHaveBeenCalledOnce();
    expect(reports).toHaveLength(1);
    await expect(reports[0]).resolves.toEqual({
      status: "settled",
      found: 2,
      deleted: 2,
      foreign: 0,
      lookupAttempts: 1,
      failures: [],
    });
  });

  it("leaves a listed sandbox with a different name untouched and reports it as foreign", async () => {
    const foreign = makeFakeSandbox(undefined, { status: "failed" });
    const api = makeFakeArchil(async (request) => {
      foreign.state.name = `${request.name}-other`;
      throw archilApiError(500, undefined, "create failed");
    });
    api.state.listing = [foreign.sandbox];
    const adapter = createArchilAdapter(() => api.client, ENV);
    const reports: Promise<unknown>[] = [];

    await expect(
      adapter.create({
        runId: "r",
        attemptNumber: 1,
        timeoutSeconds: 10,
        trackPendingCleanup: (report) => reports.push(report),
      }),
    ).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "infra",
      status: 500,
      message: "create failed",
    });
    expect(foreign.remove).not.toHaveBeenCalled();
    expect(reports).toHaveLength(1);
    await expect(reports[0]).resolves.toEqual({
      status: "settled",
      found: 0,
      deleted: 0,
      foreign: 1,
      lookupAttempts: 1,
      failures: [],
    });
  });

  it("classifies a size Archil refuses as infra so the next Provider is tried", async () => {
    const api = makeFakeArchil(async () => {
      throw archilApiError(
        400,
        "bad_request",
        "vcpu_count must be between 1 and 32",
      );
    });
    const adapter = createArchilAdapter(() => api.client, ENV);
    await expect(
      adapter.create({
        runId: "r",
        attemptNumber: 1,
        timeoutSeconds: 10,
        size: ARCHIL_DESCRIPTOR.sizeTable.sizes.xlarge,
      }),
    ).rejects.toMatchObject({ failureClass: "infra", status: 400 });
    await expect(
      adapter.create({ runId: "r", attemptNumber: 1, timeoutSeconds: 10 }),
    ).rejects.toMatchObject({ failureClass: "infra", status: 400 });
    // Any other 400 is the caller's mistake and does not fail over.
    const invalid = makeFakeArchil(async () => {
      throw archilApiError(
        400,
        "sandbox_invalid_config",
        "The sandbox has invalid config",
      );
    });
    const invalidAdapter = createArchilAdapter(() => invalid.client, ENV);
    await expect(
      invalidAdapter.createSessionSandbox!({
        ...SESSION_SPEC,
        image: "bad:v1",
      }),
    ).rejects.toMatchObject({ failureClass: "setup", status: 400 });
    const image = new ProviderAdapterError(
      "archil",
      "setup",
      "image pull failed",
      400,
    );
    expect(
      reclassifySizeRejection(
        "archil",
        image,
        ARCHIL_DESCRIPTOR.sizeTable.sizes.small,
        "bad:v1",
      ),
    ).toBe(image);
  });

  it("classifies plan ceilings and capacity as infra and auth as setup", async () => {
    const cases: Array<[Error, FailureClassLike, number]> = [
      [
        archilApiError(403, "concurrent_sandbox_limit_reached", "Too many"),
        "infra",
        403,
      ],
      [
        archilApiError(403, "allowance_insufficient", "Allowance"),
        "infra",
        403,
      ],
      [archilApiError(503, "no_capacity", "No capacity"), "infra", 503],
      [archilApiError(429, undefined, "Too many requests"), "infra", 429],
      [archilApiError(401, undefined, "Unauthorized"), "setup", 401],
      [archilApiError(403, "forbidden", "Forbidden"), "setup", 403],
    ];
    for (const [error, failureClass, status] of cases) {
      const api = makeFakeArchil(async () => {
        throw error;
      });
      const adapter = createArchilAdapter(() => api.client, ENV);
      await expect(
        adapter.create({ runId: "r", attemptNumber: 1, timeoutSeconds: 10 }),
      ).rejects.toMatchObject({ providerId: "archil", failureClass, status });
      // Nothing was created, so the sweep finds nothing and harms nothing.
      expect(api.list).toHaveBeenCalledTimes(1);
    }
  });
});

type FailureClassLike = "command" | "setup" | "infra";

describe("classifyArchilError", () => {
  it("maps statuses and codes to failure classes by context", () => {
    const classify = (error: unknown, context?: "create" | "runtime") =>
      classifyArchilError(error, { context });

    expect(
      classify(archilApiError(0, undefined, "connect ECONNREFUSED")),
    ).toMatchObject({
      failureClass: "infra",
      status: 502,
    });
    expect(
      classify(new Error("Process connection closed before exit")),
    ).toMatchObject({
      failureClass: "infra",
      status: 502,
    });
    expect(classify("boom")).toMatchObject({
      failureClass: "infra",
      status: 502,
    });
    expect(
      classify(archilApiError(404, "not_found", "Sandbox not found"), "create"),
    ).toMatchObject({
      failureClass: "setup",
      status: 404,
    });
    expect(
      classify(
        archilApiError(404, "not_found", "Sandbox not found"),
        "runtime",
      ),
    ).toMatchObject({
      failureClass: "infra",
      status: 404,
    });
    expect(
      classify(archilApiError(400, "sandbox_invalid_config", "invalid")),
    ).toMatchObject({
      failureClass: "setup",
      status: 400,
    });
    expect(
      classify(archilApiError(422, undefined, "unprocessable")),
    ).toMatchObject({
      failureClass: "setup",
      status: 422,
    });
    expect(classify(archilApiError(408, undefined, "timeout"))).toMatchObject({
      failureClass: "infra",
      status: 408,
    });
    expect(classify(archilApiError(500, undefined, "boom"))).toMatchObject({
      failureClass: "infra",
      status: 500,
    });
    expect(
      classify(archilApiError(409, "other_conflict", "conflict"), "create"),
    ).toMatchObject({
      failureClass: "setup",
      status: 409,
    });
    // On a live sandbox a 409 is a state transition, which a later call outlives.
    expect(
      classify(
        archilApiError(409, "other_conflict", "transitioning"),
        "runtime",
      ),
    ).toMatchObject({ failureClass: "infra", status: 409 });
    expect(
      classify(
        archilApiError(409, "sandbox_name_conflict", "name exists"),
        "create",
      ),
    ).toMatchObject({ failureClass: "infra", status: 409 });
  });

  it("keeps adapter errors and preview aborts as they are", () => {
    const own = new ProviderAdapterError(
      "archil",
      "command",
      "exit 3",
      null as unknown as number,
    );
    expect(classifyArchilError(own)).toBe(own);
    const abort = new DOMException("Preview URL request aborted", "AbortError");
    expect(() => classifyArchilError(abort)).toThrow(abort);
  });

  it("unwraps the SDK's file transfer error", () => {
    const apiCause = fileTransferError(
      "upload",
      archilApiError(404, "not_found", "gone"),
    );
    expect(classifyArchilError(apiCause, { context: "runtime" })).toMatchObject(
      {
        failureClass: "infra",
        status: 404,
      },
    );
    const guestCause = fileTransferError(
      "download",
      new Error("cat: No such file"),
    );
    expect(
      classifyArchilError(guestCause, { context: "runtime" }),
    ).toMatchObject({
      failureClass: "infra",
      status: 502,
      message: expect.stringContaining("No such file"),
    });
  });
});

describe("Archil exec", () => {
  it("hands the command to bash through the environment and maps a non-zero exit to the exit code", async () => {
    const fake = makeFakeSandbox(() => ({
      status: "completed",
      exitCode: 3,
      chunks: [
        { stream: "stdout", data: "out" },
        { stream: "stderr", data: "warn-1" },
        { stream: "stdout", data: encoder.encode("put\n") },
      ],
    }));
    const handle = await connectHandle(fake.sandbox);
    const onStdout = vi.fn();
    const onStderr = vi.fn();

    const result = await handle.exec("echo '$LITERAL' \"two words\"", {
      timeoutSeconds: 12.2,
      cwd: "/tmp/work",
      onStdout,
      onStderr,
    });

    expect(result).toEqual({
      exitCode: 3,
      stdout: "output\n",
      stderr: "warn-1",
      durationMs: expect.any(Number),
    });
    expect(onStdout.mock.calls).toEqual([["out"], ["put\n"]]);
    expect(onStderr.mock.calls).toEqual([["warn-1"]]);
    const [{ command, options }] = fake.runs;
    expect(options).toEqual({
      env: { KUBIK_ARCHIL_COMMAND: "echo '$LITERAL' \"two words\"" },
      timeoutSeconds: 13,
      collectOutput: false,
      cwd: "/tmp/work",
    });
    expect(command).toContain('exec bash -c "$KUBIK_ARCHIL_COMMAND"');
    expect(command).toContain('else eval "$KUBIK_ARCHIL_COMMAND"');
    expect(command).toContain("/tmp/.kubik-pgid-");
  });

  it("splits UTF-8 sequences across chunks on the right stream", async () => {
    const rocket = encoder.encode("x🚀y");
    const fake = makeFakeSandbox(() => ({
      status: "completed",
      exitCode: 0,
      chunks: [
        { stream: "stdout", data: rocket.subarray(0, 4) },
        { stream: "stderr", data: encoder.encode("e") },
        { stream: "stdout", data: rocket.subarray(4) },
        { stream: "stderr", data: encoder.encode("rr") },
      ],
    }));
    const handle = await connectHandle(fake.sandbox);
    const result = await handle.exec("true", { timeoutSeconds: 5 });
    expect(result).toMatchObject({
      exitCode: 0,
      stdout: "x🚀y",
      stderr: "err",
    });
  });

  it("maps the server's deadline to a 408 and kills the guest process group", async () => {
    const scripts: FakeProcessScript[] = [
      {
        status: "timed_out",
        exitReason: "process timed out",
        chunks: [{ stream: "stdout", data: "started\n" }],
      },
      { status: "cancelled", chunks: [] },
    ];
    const fake = makeFakeSandbox(() => scripts.shift()!);
    const handle = await connectHandle(fake.sandbox);

    await expect(
      handle.exec("sleep 40 & sleep 40", { timeoutSeconds: 1 }),
    ).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "command",
      status: 408,
      message: expect.stringContaining("1s"),
    });
    expect(fake.runs).toHaveLength(2);
    expect(fake.runs[1].script).toContain("kill -TERM");
    expect(fake.runs[1].script).toContain("kill -KILL");
    expect(fake.runs[1].options.timeoutSeconds).toBe(3);
  });

  it("stops forwarding output, kills the process and answers 408 on abort", async () => {
    const late = vi.fn();
    const fake = makeFakeSandbox(() => ({
      status: "cancelled",
      exitReason: "process killed",
      chunks: [{ stream: "stdout", data: "first\n" }],
    }));
    const handle = await connectHandle(fake.sandbox);
    const controller = new AbortController();
    let sawOutput!: () => void;
    const firstOutput = new Promise<void>((resolve) => {
      sawOutput = resolve;
    });

    const pending = handle
      .exec("sleep 60 & wait", {
        timeoutSeconds: 60,
        signal: controller.signal,
        onStdout: (chunk) => {
          sawOutput();
          late(chunk);
        },
      })
      .catch((error: ProviderAdapterError) => error);
    await vi.waitFor(() => expect(fake.runs).toHaveLength(1));
    await firstOutput;
    controller.abort();

    const aborted = await pending;
    expect(aborted).toMatchObject({
      failureClass: "command",
      status: 408,
      message: expect.stringContaining("aborted"),
    });
    // Only the chunk that arrived before the abort reached the caller.
    expect(late).toHaveBeenCalledTimes(1);
    await vi.waitFor(() =>
      expect(fake.runs.some((run) => run.script.includes("kill -TERM"))).toBe(
        true,
      ),
    );
  });

  it("drops the process socket after a command that completed", async () => {
    const process = fakeProcess({
      status: "completed",
      exitCode: 0,
      chunks: [],
    });
    process.disconnect.mockRejectedValue(new Error("already closed"));
    const fake = makeFakeSandbox();
    vi.mocked(fake.run).mockImplementation(async () => process);
    const handle = await connectHandle(fake.sandbox);

    await expect(
      handle.exec("true", { timeoutSeconds: 5 }),
    ).resolves.toMatchObject({ exitCode: 0 });
    await vi.waitFor(() => expect(process.disconnect).toHaveBeenCalled());
  });

  it("kills the process and its group when the start resolves after an abort", async () => {
    const process = fakeProcess({ status: "cancelled", chunks: [] });
    const fake = makeFakeSandbox();
    const scripts: string[] = [];
    let resolveStart!: (value: typeof process) => void;
    vi.mocked(fake.run).mockImplementation(async (command: string) => {
      scripts.push(command);
      if (command.includes("kill -TERM")) {
        return fakeProcess({ status: "completed", exitCode: 0, chunks: [] });
      }
      return await new Promise<typeof process>((resolve) => {
        resolveStart = resolve;
      });
    });
    const handle = await connectHandle(fake.sandbox);
    const controller = new AbortController();
    const pending = handle
      .exec("sleep 60 & wait", {
        timeoutSeconds: 60,
        signal: controller.signal,
      })
      .catch((error: ProviderAdapterError) => error);
    await vi.waitFor(() => expect(scripts).toHaveLength(1));
    controller.abort();
    expect(await pending).toMatchObject({ status: 408 });
    const killsBeforeStart = scripts.length - 1;

    resolveStart(process);
    await vi.waitFor(() => expect(process.disconnect).toHaveBeenCalled());
    expect(process.kill).toHaveBeenCalledTimes(1);
    expect(scripts).toHaveLength(2 + killsBeforeStart);
    expect(scripts.at(-1)).toContain("kill -TERM");
  });

  it("reports an externally cancelled command as a killed exit, not an outage", async () => {
    const fake = makeFakeSandbox((script) =>
      script === "sleep 60"
        ? {
            status: "cancelled",
            exitReason: "signal",
            chunks: [{ stream: "stdout", data: "partial\n" }],
          }
        : { status: "completed", exitCode: 0, chunks: [] },
    );
    const handle = await connectHandle(fake.sandbox);

    await expect(
      handle.exec("sleep 60", { timeoutSeconds: 60 }),
    ).resolves.toMatchObject({
      exitCode: 137,
      stdout: "partial\n",
      stderr: expect.stringContaining("cancelled"),
    });
    expect(fake.runs.at(-1)?.script).toContain("kill -TERM");
  });

  it("fires the backstop when neither the process nor the server's deadline ends the command", async () => {
    vi.useFakeTimers();
    const process = fakeProcess({
      status: "completed",
      exitCode: 0,
      chunks: [{ stream: "stdout", data: "partial\n" }],
      neverEnds: true,
    });
    const fake = makeFakeSandbox();
    vi.mocked(fake.run).mockImplementation(async (command: string) =>
      command.includes("kill -TERM")
        ? fakeProcess({ status: "cancelled", chunks: [] })
        : process,
    );
    const handle = await connectHandle(fake.sandbox);
    const onStdout = vi.fn();

    const pending = handle
      .exec("sleep 100", { timeoutSeconds: 2, onStdout })
      .catch((error: ProviderAdapterError) => error);
    let settled = false;
    void pending.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await vi.advanceTimersByTimeAsync(6999);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toMatchObject({
      failureClass: "command",
      status: 408,
    });
    expect(process.kill).toHaveBeenCalledTimes(1);
    expect(process.disconnect).toHaveBeenCalled();
    expect(onStdout).toHaveBeenCalledTimes(1);
  });

  it("refuses an exec that is already aborted and reports process-level failures", async () => {
    const fake = makeFakeSandbox();
    const handle = await connectHandle(fake.sandbox);
    const controller = new AbortController();
    controller.abort();
    await expect(
      handle.exec("true", { timeoutSeconds: 5, signal: controller.signal }),
    ).rejects.toMatchObject({ failureClass: "command", status: 408 });
    expect(fake.runs).toHaveLength(0);

    const failed = makeFakeSandbox(() => ({
      status: "failed",
      exitReason: "chdir failed",
      chunks: [],
    }));
    const failedHandle = await connectHandle(failed.sandbox);
    await expect(
      failedHandle.exec("true", { timeoutSeconds: 5 }),
    ).rejects.toMatchObject({
      failureClass: "setup",
      status: 400,
      message: expect.stringContaining("chdir failed"),
    });

    const noCode = makeFakeSandbox(() => ({
      status: "completed",
      exitReason: "signal: killed",
      chunks: [],
    }));
    const noCodeHandle = await connectHandle(noCode.sandbox);
    await expect(
      noCodeHandle.exec("true", { timeoutSeconds: 5 }),
    ).resolves.toMatchObject({
      exitCode: 1,
      stderr: "signal: killed",
    });
  });

  it("reports a sandbox that is gone as infra 404", async () => {
    const fake = makeFakeSandbox();
    vi.mocked(fake.run).mockImplementation(async () => {
      throw archilApiError(404, "not_found", "Sandbox not found");
    });
    const handle = await connectHandle(fake.sandbox);
    const error = await handle
      .exec("true", { timeoutSeconds: 5 })
      .catch((e: unknown) => e);
    expect(isArchilSandboxGone(error)).toBe(true);
  });
});

describe("Archil detached commands", () => {
  it("starts a job, polls it with separate stream offsets and kills it by PID", async () => {
    const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");
    const outputs: string[] = [
      "123\n",
      `STATUS running\nOUT 4 ${b64("out\n")}\nERR 0 \n`,
      `STATUS exited 3\nOUT 9 ${b64("more\n")}\nERR 5 ${b64("warn\n")}\n`,
    ];
    const fake = makeFakeSandbox(() => ({
      status: "completed",
      exitCode: 0,
      chunks: [{ stream: "stdout", data: outputs.shift() ?? "" }],
    }));
    const handle = await connectHandle(fake.sandbox);

    const started = await handle.startDetached(
      "echo out; echo warn >&2; exit 3",
      {
        cmdId: "cmd-1",
      },
    );
    expect(started).toEqual({ remoteCommandRef: "cmd-1:123", pid: 123 });
    expect(fake.runs[0].script).toContain("/tmp/.kubik-jobs/cmd-1");

    expect(
      await handle.pollDetached(started.remoteCommandRef, {
        stdoutOffset: 0,
        stderrOffset: 0,
        maxBytes: 4096,
      }),
    ).toEqual({
      status: "running",
      stdoutChunk: "out\n",
      stderrChunk: "",
      nextStdoutOffset: 4,
      nextStderrOffset: 0,
    });
    expect(
      await handle.pollDetached(started.remoteCommandRef, {
        stdoutOffset: 4,
        stderrOffset: 0,
        maxBytes: 4096,
      }),
    ).toEqual({
      status: "exited",
      exitCode: 3,
      stdoutChunk: "more\n",
      stderrChunk: "warn\n",
      nextStdoutOffset: 9,
      nextStderrOffset: 5,
    });

    await handle.killDetached(started.remoteCommandRef);
    expect(fake.runs.at(-1)?.script).toBe(
      "kill -TERM -123 123 2>/dev/null || true; sleep 0.2; kill -KILL -123 123 2>/dev/null || true",
    );
    await handle.killDetached("not-a-pid");
    expect(
      await handle.pollDetached("bad ref", {
        stdoutOffset: 0,
        stderrOffset: 0,
        maxBytes: 4096,
      }),
    ).toMatchObject({ status: "lost" });
  });

  it("fails closed on a malformed poll and reports a lost job", async () => {
    const outputs = [
      "garbage\n",
      "STATUS missing\n",
      "STATUS lost\nOUT 0 \nERR 0 \n",
    ];
    const fake = makeFakeSandbox(() => ({
      status: "completed",
      exitCode: 0,
      chunks: [{ stream: "stdout", data: outputs.shift() ?? "" }],
    }));
    const handle = await connectHandle(fake.sandbox);
    const opts = { stdoutOffset: 0, stderrOffset: 0, maxBytes: 4096 };
    await expect(handle.pollDetached("cmd-1:1", opts)).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "infra",
      status: 502,
    });
    expect(await handle.pollDetached("cmd-1:1", opts)).toMatchObject({
      status: "lost",
    });
    expect(await handle.pollDetached("cmd-1:1", opts)).toMatchObject({
      status: "lost",
    });
  });

  it("refuses a job that did not start", async () => {
    const fake = makeFakeSandbox(() => ({
      status: "completed",
      exitCode: 1,
      chunks: [{ stream: "stderr", data: "job failed to start" }],
    }));
    const handle = await connectHandle(fake.sandbox);
    await expect(handle.startDetached("true")).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "infra",
      status: 500,
      message: "job failed to start",
    });
  });
});

describe("Archil files and archives", () => {
  it("writes through the SDK's upload and reads a probe-checked file", async () => {
    const payload = encoder.encode("hello");
    const fake = makeFakeSandbox((command) =>
      command.includes("wc -c")
        ? {
            status: "completed",
            exitCode: 0,
            chunks: [{ stream: "stdout", data: "5\n" }],
          }
        : { status: "completed", exitCode: 0, chunks: [] },
    );
    fake.downloadFile.mockImplementationOnce(async (_path, write) => {
      write(encoder.encode("hel"));
      write(encoder.encode("lo"));
    });
    const handle = await connectHandle(fake.sandbox);

    await handle.writeFile("/tmp/dir/blob.bin", payload);
    const [, staged] = fake.uploadFile.mock.calls[0];
    expect(staged).toMatch(/^\/tmp\/dir\/\.kubik-upload-[0-9a-f-]+$/);
    expect(fake.runs[0].script).toContain(
      `mv -f '${staged}' '/tmp/dir/blob.bin'`,
    );
    expect(await handle.readFile("/tmp/dir/blob.bin", 1024)).toEqual(payload);
    expect(fake.downloadFile).toHaveBeenCalledWith(
      "/tmp/dir/blob.bin",
      expect.any(Function),
    );
    expect(fake.runs[1].script).toContain("wc -c < '/tmp/dir/blob.bin'");
    // Internal probes run without the PID-file process-group wrapper.
    expect(fake.runs[0].command).not.toContain(".kubik-pgid-");
    await expect(handle.writeFile("../escape", payload)).rejects.toThrow();
    expect(fake.uploadFile).toHaveBeenCalledTimes(1);
  });

  it("refuses a missing, non-regular or oversized file before downloading it", async () => {
    const probes = ["MISSING\n", "NONREGULAR\n", "", "2048\n"];
    const fake = makeFakeSandbox((command) =>
      command.includes("wc -c")
        ? {
            status: "completed",
            exitCode: 0,
            chunks: [{ stream: "stdout", data: probes.shift() ?? "" }],
          }
        : { status: "completed", exitCode: 0, chunks: [] },
    );
    const handle = await connectHandle(fake.sandbox);
    const read = () =>
      handle.readFile("/tmp/x", 1024).catch((error: unknown) => error);

    expect(await read()).toMatchObject({
      providerId: "archil",
      failureClass: "setup",
      status: 404,
    });
    expect(await read()).toMatchObject({
      providerId: "archil",
      failureClass: "command",
      status: 400,
    });
    expect(await read()).toMatchObject({
      providerId: "archil",
      failureClass: "infra",
      status: 502,
    });
    expect(await read()).toMatchObject({
      providerId: "archil",
      failureClass: "setup",
      status: 413,
    });
    expect(fake.downloadFile).not.toHaveBeenCalled();
  });

  it("cuts a download off as soon as it crosses the limit", async () => {
    const fake = makeFakeSandbox((command) =>
      command.includes("wc -c")
        ? {
            status: "completed",
            exitCode: 0,
            chunks: [{ stream: "stdout", data: "10\n" }],
          }
        : { status: "completed", exitCode: 0, chunks: [] },
    );
    fake.downloadFile.mockImplementationOnce(async (_path, write) => {
      write(encoder.encode("12345"));
      write(encoder.encode("67890"));
      write(encoder.encode("extra"));
    });
    const handle = await connectHandle(fake.sandbox);
    await expect(handle.readFile("/tmp/x", 12)).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "setup",
      status: 413,
      message: "Remote file exceeds 12 bytes limit",
    });
  });

  it("round-trips an archive through a sanitized tar.gz and always removes the temporary file", async () => {
    const fake = makeFakeSandbox(() => ({
      status: "completed",
      exitCode: 0,
      chunks: [{ stream: "stdout", data: "10\n" }],
    }));
    const archiveBytes = await createTarGz([
      { path: "a.txt", bytes: encoder.encode("hello\n") },
      { path: "sub/b.txt", bytes: encoder.encode("nested\n") },
    ]);
    fake.downloadFile.mockImplementationOnce(async (_path, write) => {
      write(archiveBytes);
    });
    const handle = await connectHandle(fake.sandbox);

    await handle.uploadArchive("/tmp/app", archiveBytes);
    expect(fake.uploadFile).toHaveBeenCalledWith(
      expect.any(Uint8Array),
      expect.stringMatching(/^\/tmp\/\.kubik-upload-/),
    );
    expect(
      fake.runs.find((run) => run.script.includes("mv -f"))?.script,
    ).toMatch(/'\/tmp\/kubik-arc-.*\.tar\.gz'$/);
    const unpack = fake.runs.find((run) => run.script.includes("tar -xzf"));
    expect(unpack?.script).toContain("mkdir -p '/tmp/app' && tar -xzf");
    expect(fake.runs.at(-1)?.script).toMatch(/^rm -f '\/tmp\/kubik-arc-/);
    expect(fake.runs.at(-1)?.options.timeoutSeconds).toBe(15);

    fake.runs.length = 0;
    const downloaded = await handle.downloadArchive("/tmp/app", 1024 * 1024);
    expect(downloaded).toBe(archiveBytes);
    expect(
      fake.runs.find((run) => run.script.includes("tar -czf"))?.script,
    ).toContain("wc -c <");
    expect(fake.runs.at(-1)?.script).toMatch(/^rm -f '\/tmp\/kubik-arc-/);
  });

  it("refuses an archive past the cap and still removes the temporary file", async () => {
    const fake = makeFakeSandbox(() => ({
      status: "completed",
      exitCode: 0,
      chunks: [{ stream: "stdout", data: `${64 * 1024 * 1024 + 1}\n` }],
    }));
    const handle = await connectHandle(fake.sandbox);
    await expect(
      handle.downloadArchive("/tmp/app", 1024),
    ).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "setup",
      status: 413,
    });
    expect(fake.downloadFile).not.toHaveBeenCalled();
    expect(fake.runs.at(-1)?.script).toMatch(/^rm -f '\/tmp\/kubik-arc-/);
  });

  it("never moves a late upload over the destination after the deadline", async () => {
    vi.useFakeTimers();
    const fake = makeFakeSandbox();
    let finishUpload!: () => void;
    fake.uploadFile.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishUpload = resolve;
        }),
    );
    const handle = await connectHandle(fake.sandbox);
    const rejection = expect(
      handle.writeFile("/tmp/blob.bin", encoder.encode("hello")),
    ).rejects.toMatchObject({ failureClass: "infra", status: 504 });
    await vi.advanceTimersByTimeAsync(ARCHIL_FILE_TRANSFER_TIMEOUT_MS);
    await rejection;
    expect(fake.runs).toHaveLength(0);

    finishUpload();
    await vi.advanceTimersByTimeAsync(0);
    const [, staged] = fake.uploadFile.mock.calls[0];
    expect(fake.runs.map((run) => run.script)).toEqual([`rm -f '${staged}'`]);
  });

  it("removes the staging file when the rename is refused", async () => {
    const fake = makeFakeSandbox((script) =>
      script.includes("mv -f")
        ? {
            status: "completed",
            exitCode: 1,
            chunks: [{ stream: "stderr", data: "target is a directory" }],
          }
        : { status: "completed", exitCode: 0, chunks: [] },
    );
    const handle = await connectHandle(fake.sandbox);
    await expect(
      handle.writeFile("/tmp/dir", encoder.encode("x")),
    ).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
      message: expect.stringContaining("target is a directory"),
    });
    expect(fake.runs.at(-1)?.script).toMatch(/^rm -f '\/tmp\/\.kubik-upload-/);
  });

  it("repeats a transfer once when the process socket dropped underneath it", async () => {
    const fake = makeFakeSandbox();
    fake.uploadFile
      .mockRejectedValueOnce(
        fileTransferError(
          "upload",
          new Error("connection_closed: Process connection failed"),
        ),
      )
      .mockResolvedValueOnce(undefined);
    const handle = await connectHandle(fake.sandbox);
    await handle.writeFile("/tmp/blob.bin", encoder.encode("hello"));
    expect(fake.uploadFile).toHaveBeenCalledTimes(2);
    // Both attempts stage to the same file, renamed once.
    expect(fake.uploadFile.mock.calls[1][1]).toBe(
      fake.uploadFile.mock.calls[0][1],
    );
    expect(
      fake.runs.filter((run) => run.script.includes("mv -f")),
    ).toHaveLength(1);

    const probe = makeFakeSandbox((script) =>
      script.includes("wc -c")
        ? {
            status: "completed",
            exitCode: 0,
            chunks: [{ stream: "stdout", data: "5\n" }],
          }
        : { status: "completed", exitCode: 0, chunks: [] },
    );
    const probeDownload = probe.downloadFile;
    probeDownload
      .mockImplementationOnce(async (_path, write) => {
        void write(encoder.encode("hel"));
        throw fileTransferError(
          "download",
          new Error("Process connection closed before exit"),
        );
      })
      .mockImplementationOnce(async (_path, write) => {
        void write(encoder.encode("hello"));
      });
    const probeHandle = await connectHandle(probe.sandbox);
    // The repeated download starts from empty state: no slice is stacked twice.
    expect(await probeHandle.readFile("/tmp/blob.bin", 1024)).toEqual(
      encoder.encode("hello"),
    );
    expect(probeDownload).toHaveBeenCalledTimes(2);
  });

  it("never repeats a transfer the guest refused or one that crossed the limit", async () => {
    const fake = makeFakeSandbox();
    fake.uploadFile.mockRejectedValue(
      fileTransferError("upload", new Error("mkdir: Permission denied")),
    );
    const handle = await connectHandle(fake.sandbox);
    await expect(
      handle.writeFile("/tmp/nope", encoder.encode("x")),
    ).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "infra",
      status: 502,
      message: expect.stringContaining("Permission denied"),
    });
    expect(fake.uploadFile).toHaveBeenCalledTimes(1);

    const limit = makeFakeSandbox((script) =>
      script.includes("wc -c")
        ? {
            status: "completed",
            exitCode: 0,
            chunks: [{ stream: "stdout", data: "10\n" }],
          }
        : { status: "completed", exitCode: 0, chunks: [] },
    );
    limit.downloadFile.mockImplementation(async (_path, write) => {
      write(encoder.encode("1234567890"));
      write(encoder.encode("xyz"));
    });
    const limitHandle = await connectHandle(limit.sandbox);
    await expect(limitHandle.readFile("/tmp/x", 12)).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "setup",
      status: 413,
    });
    expect(limit.downloadFile).toHaveBeenCalledTimes(1);
  });
});

describe("Archil preview URLs", () => {
  it("exposes the port publicly over HTTPS with no expiry and refuses signed access", async () => {
    const fake = makeFakeSandbox(undefined, {
      hostname: "3000-sandboxroute.prod-aws-us-east-1-green.archil.app",
    });
    const handle = await connectHandle(fake.sandbox);

    expect(await handle.getPreviewUrl!(3000, { access: "auto" })).toEqual({
      url: "https://3000-sandboxroute.prod-aws-us-east-1-green.archil.app",
      access: "public",
      port: 3000,
      expiresAt: null,
    });
    expect(fake.exposePort).toHaveBeenCalledWith(3000);
    await expect(
      handle.getPreviewUrl!(3000, { access: "signed" }),
    ).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "setup",
      status: 422,
      code: "preview_unsupported",
    });
    await expect(handle.getPreviewUrl!(0)).rejects.toMatchObject({
      status: 400,
    });
    await expect(handle.getPreviewUrl!(70000)).rejects.toMatchObject({
      status: 400,
    });
    expect(fake.exposePort).toHaveBeenCalledTimes(1);
  });

  it("unexposes a landing whose URL failed validation", async () => {
    const fake = makeFakeSandbox();
    const handle = await connectHandle(fake.sandbox);
    fake.exposePort.mockImplementation(async () => "http://insecure.example");
    await expect(handle.getPreviewUrl!(3000)).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
    });
    expect(
      fake.unexposePort,
      "a landing whose URL failed validation stayed public",
    ).toHaveBeenCalledWith(3000);
  });

  it("unexposes an abandoned landing a sibling's invalid URL leaves behind", async () => {
    const fake = makeFakeSandbox();
    const handle = await connectHandle(fake.sandbox);
    let releaseA!: () => void;
    const exposeA = new Promise<string>((resolve) => {
      releaseA = () => resolve(fake.state.hostname);
    });
    let releaseB!: () => void;
    const gateB = new Promise<void>((resolve) => {
      releaseB = resolve;
    });
    const exposes = [
      // The aborted call's exposure lands late.
      () => exposeA,
      // The sibling's own exposure lands with a URL that fails validation.
      () => gateB.then(() => "http://insecure.example"),
    ] as Array<() => Promise<string>>;
    fake.exposePort.mockImplementation(() => exposes.shift()!());

    const controller = new AbortController();
    const aborted = handle.getPreviewUrl!(3000, {
      signal: controller.signal,
    }).catch((error: unknown) => error);
    const sibling = handle.getPreviewUrl!(3000).catch(
      (error: unknown) => error,
    );
    controller.abort();
    await expect(aborted).resolves.toMatchObject({ name: "AbortError" });
    // The aborted call's landing is recorded while the sibling still waits.
    releaseA();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fake.unexposePort).not.toHaveBeenCalled();
    // The sibling's own landing then fails validation as the last holder,
    // so the port it leaves behind must be closed, not left public.
    releaseB();
    await expect(sibling).resolves.toMatchObject({
      failureClass: "infra",
      status: 502,
    });
    expect(
      fake.unexposePort,
      "the abandoned landing stayed public behind a failed validation",
    ).toHaveBeenCalledWith(3000);
  });

  it("keeps an abandoned landing public for a sibling whose URL is valid", async () => {
    const fake = makeFakeSandbox();
    const handle = await connectHandle(fake.sandbox);
    let releaseA!: () => void;
    const exposeA = new Promise<string>((resolve) => {
      releaseA = () => resolve(fake.state.hostname);
    });
    const exposes = [
      // The aborted call's exposure lands late.
      () => exposeA,
      // The sibling's exposure lands with a valid URL.
      () => Promise.resolve(fake.state.hostname),
      // A later call fails while the sibling still holds the port.
      () => Promise.reject(new Error("archil expose failed")),
    ] as Array<() => Promise<string>>;
    fake.exposePort.mockImplementation(() => exposes.shift()!());

    const controller = new AbortController();
    const aborted = handle.getPreviewUrl!(3000, {
      signal: controller.signal,
    }).catch((error: unknown) => error);
    const sibling = handle.getPreviewUrl!(3000).catch(
      (error: unknown) => error,
    );
    controller.abort();
    await expect(aborted).resolves.toMatchObject({ name: "AbortError" });
    releaseA();
    await expect(sibling).resolves.toMatchObject({ access: "public" });
    // A later failure behind the live sibling must not close the port.
    const later = handle.getPreviewUrl!(3000).catch((error: unknown) => error);
    await expect(later).resolves.toMatchObject({ failureClass: "infra" });
    expect(fake.unexposePort).not.toHaveBeenCalled();
  });

  it("keeps a scheme the SDK already includes and rejects one that is not HTTPS", async () => {
    const https = makeFakeSandbox(undefined, {
      hostname: "https://3000-sandboxroute.prod-aws-us-east-1-green.archil.app",
    });
    const httpsHandle = await connectHandle(https.sandbox);
    expect((await httpsHandle.getPreviewUrl!(3000)).url).toBe(
      "https://3000-sandboxroute.prod-aws-us-east-1-green.archil.app",
    );

    const http = makeFakeSandbox(undefined, {
      hostname: "http://insecure.example",
    });
    const httpHandle = await connectHandle(http.sandbox);
    await expect(httpHandle.getPreviewUrl!(3000)).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "infra",
      status: 502,
    });
  });

  it("passes a caller's abort through", async () => {
    const fake = makeFakeSandbox();
    const handle = await connectHandle(fake.sandbox);
    const controller = new AbortController();
    controller.abort();
    await expect(
      handle.getPreviewUrl!(3000, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fake.exposePort).not.toHaveBeenCalled();
  });

  it("keeps the port exposed while a sibling on the same handle still waits", async () => {
    const fake = makeFakeSandbox();
    const handle = await connectHandle(fake.sandbox);
    const resolvers: Array<() => void> = [];
    fake.exposePort.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolvers.push(() => resolve(fake.state.hostname));
        }),
    );
    const controller = new AbortController();
    const aborted = handle.getPreviewUrl!(3000, {
      signal: controller.signal,
    }).catch((error: unknown) => error);
    const sibling = handle.getPreviewUrl!(3000).catch(
      (error: unknown) => error,
    );
    await vi.waitFor(() => expect(resolvers).toHaveLength(2));
    controller.abort();
    await expect(aborted).resolves.toMatchObject({ name: "AbortError" });
    // The aborted call's port lands late; its sibling still waits on it.
    resolvers[0]();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fake.unexposePort).not.toHaveBeenCalled();
    resolvers[1]();
    await expect(sibling).resolves.toMatchObject({ access: "public" });
    expect(fake.unexposePort).not.toHaveBeenCalled();
  });

  it("keeps the port exposed for a sibling that already holds its URL", async () => {
    const fake = makeFakeSandbox();
    const handle = await connectHandle(fake.sandbox);
    // The first call returns a URL and keeps holding the port.
    await expect(handle.getPreviewUrl!(3000)).resolves.toMatchObject({
      access: "public",
    });
    const controller = new AbortController();
    let resolveExpose!: () => void;
    fake.exposePort.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveExpose = () => resolve(fake.state.hostname);
        }),
    );
    const aborted = handle.getPreviewUrl!(3000, {
      signal: controller.signal,
    }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(resolveExpose).toBeDefined());
    controller.abort();
    await expect(aborted).resolves.toMatchObject({ name: "AbortError" });
    resolveExpose();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fake.unexposePort).not.toHaveBeenCalled();
  });

  it("closes the port again when the caller aborts while it is opening", async () => {
    const fake = makeFakeSandbox();
    const controller = new AbortController();
    fake.exposePort.mockImplementationOnce(async () => {
      controller.abort();
      return fake.state.hostname;
    });
    fake.unexposePort.mockRejectedValueOnce(new Error("gone"));
    const handle = await connectHandle(fake.sandbox);

    await expect(
      handle.getPreviewUrl!(3000, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(fake.unexposePort).toHaveBeenCalledWith(3000);
  });

  it("closes an abandoned landing when the last sibling leaves without success", async () => {
    const fake = makeFakeSandbox();
    const handle = await connectHandle(fake.sandbox);
    // The aborted call's exposure lands while its sibling still waits on
    // the same port; the sibling's own exposure then fails.
    let resolveA!: () => void;
    const exposeA = new Promise<string>((resolve) => {
      resolveA = () => resolve(fake.state.hostname);
    });
    let rejectB!: (reason?: unknown) => void;
    const exposeB = new Promise<string>((_resolve, reject) => {
      rejectB = reject;
    });
    const landings = [exposeA, exposeB];
    fake.exposePort.mockImplementation(() => landings.shift()!);

    const controller = new AbortController();
    const aborted = handle.getPreviewUrl!(3000, {
      signal: controller.signal,
    }).catch((error: unknown) => error);
    const sibling = handle.getPreviewUrl!(3000).catch(
      (error: unknown) => error,
    );
    controller.abort();
    await expect(aborted).resolves.toMatchObject({ name: "AbortError" });

    // The aborted call's exposure lands late: the port is now public while
    // only the still-waiting sibling wants it, so nothing unexposes yet.
    resolveA();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fake.unexposePort).not.toHaveBeenCalled();

    // The sibling's exposure fails and it was the last holder: the landing
    // nobody wanted must not stay public.
    rejectB(new Error("archil expose failed"));
    await expect(sibling).resolves.toMatchObject({
      failureClass: "infra",
    });
    expect(fake.unexposePort).toHaveBeenCalledWith(3000);
    expect(fake.unexposePort).toHaveBeenCalledTimes(1);
  });

  it("keeps an abandoned landing public when a later sibling succeeds", async () => {
    const fake = makeFakeSandbox();
    const handle = await connectHandle(fake.sandbox);
    let resolveA!: () => void;
    const exposeA = new Promise<string>((resolve) => {
      resolveA = () => resolve(fake.state.hostname);
    });
    let resolveB!: () => void;
    const exposeB = new Promise<string>((resolve) => {
      resolveB = () => resolve(fake.state.hostname);
    });
    const landings = [exposeA, exposeB];
    fake.exposePort.mockImplementation(() => landings.shift()!);

    const controller = new AbortController();
    const aborted = handle.getPreviewUrl!(3000, {
      signal: controller.signal,
    }).catch((error: unknown) => error);
    const sibling = handle.getPreviewUrl!(3000).catch(
      (error: unknown) => error,
    );
    controller.abort();
    await expect(aborted).resolves.toMatchObject({ name: "AbortError" });

    // The aborted call's exposure lands while the sibling still waits.
    resolveA();
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fake.unexposePort).not.toHaveBeenCalled();

    // The sibling succeeds and keeps its hold, so the port stays public.
    resolveB();
    await expect(sibling).resolves.toMatchObject({ access: "public" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(fake.unexposePort).not.toHaveBeenCalled();
  });

  it("waits for a pending unexpose before exposing the same port again", async () => {
    const fake = makeFakeSandbox();
    const handle = await connectHandle(fake.sandbox);
    // The server-side port state the fake maintains.
    let exposed = false;
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let rejectB!: (reason?: unknown) => void;
    const gateB = new Promise<void>((_resolve, reject) => {
      rejectB = reject;
    });
    let releaseUnexpose!: () => void;
    const unexposeGate = new Promise<void>((resolve) => {
      releaseUnexpose = resolve;
    });
    const exposes = [
      // The aborted call's exposure lands late.
      () =>
        gateA.then(() => {
          exposed = true;
          return fake.state.hostname;
        }),
      // The sibling's exposure fails, so it starts an unexpose that settles
      // slowly.
      () =>
        gateB.then(() => {
          exposed = true;
          return Promise.reject(new Error("archil expose failed"));
        }),
      // The third call's exposure lands at once.
      async () => {
        exposed = true;
        return fake.state.hostname;
      },
    ] as Array<() => Promise<string>>;
    fake.exposePort.mockImplementation(() => exposes.shift()!());
    fake.unexposePort.mockImplementation(async () => {
      await unexposeGate;
      exposed = false;
    });

    const controller = new AbortController();
    const aborted = handle.getPreviewUrl!(3000, {
      signal: controller.signal,
    }).catch((error: unknown) => error);
    const sibling = handle.getPreviewUrl!(3000).catch(
      (error: unknown) => error,
    );
    controller.abort();
    await expect(aborted).resolves.toMatchObject({ name: "AbortError" });
    // The aborted call's exposure lands while the sibling still waits.
    releaseA();
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The sibling's exposure fails: it was the last holder, so its unexpose
    // starts and holds the port closed only once it settles.
    rejectB(new Error("archil expose failed"));
    await expect(sibling).resolves.toMatchObject({ failureClass: "infra" });
    await vi.waitFor(() => expect(fake.unexposePort).toHaveBeenCalledTimes(1));

    // A third call exposes the same port while the unexpose is still in
    // flight: its expose must wait for the close, so the URL it returns is
    // not unexposed underneath it.
    const third = handle.getPreviewUrl!(3000).catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(
      fake.exposePort,
      "the third call exposed before the unexpose settled",
    ).toHaveBeenCalledTimes(2);
    releaseUnexpose();
    await expect(third).resolves.toMatchObject({ access: "public" });
    expect(exposed, "the third call's URL was unexposed away").toBe(true);
  });

  it("rejects a caller that aborts while waiting for a pending unexpose and never exposes", async () => {
    const fake = makeFakeSandbox();
    const handle = await connectHandle(fake.sandbox);
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
      releaseA = resolve;
    });
    let releaseUnexpose!: () => void;
    const unexposeGate = new Promise<void>((resolve) => {
      releaseUnexpose = resolve;
    });
    const exposes = [
      // The aborted call's exposure lands late.
      () => gateA.then(() => fake.state.hostname),
      // The sibling's exposure fails, starting the slow unexpose.
      () => Promise.reject(new Error("archil expose failed")),
    ] as Array<() => Promise<string>>;
    fake.exposePort.mockImplementation(() => exposes.shift()!());
    fake.unexposePort.mockImplementation(async () => {
      await unexposeGate;
    });

    const controller = new AbortController();
    const aborted = handle.getPreviewUrl!(3000, {
      signal: controller.signal,
    }).catch((error: unknown) => error);
    const sibling = handle.getPreviewUrl!(3000).catch(
      (error: unknown) => error,
    );
    controller.abort();
    await expect(aborted).resolves.toMatchObject({ name: "AbortError" });
    // The aborted call's exposure lands while the sibling still waits, and
    // the sibling's failure then starts a slow unexpose.
    releaseA();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(sibling).resolves.toMatchObject({ failureClass: "infra" });
    await vi.waitFor(() => expect(fake.unexposePort).toHaveBeenCalledTimes(1));

    // The third call waits for the pending unexpose; its caller aborts
    // during that wait, so it must reject at once and never expose.
    const thirdController = new AbortController();
    const third = handle.getPreviewUrl!(3000, {
      signal: thirdController.signal,
    }).catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 20));
    thirdController.abort();
    await expect(third).resolves.toMatchObject({ name: "AbortError" });
    expect(
      fake.exposePort,
      "an aborted waiting call exposed the port",
    ).toHaveBeenCalledTimes(2);
    releaseUnexpose();
  });

  it("bounds an expose's wait for a stalled close and keeps the close registered", async () => {
    vi.useFakeTimers();
    try {
      const fake = makeFakeSandbox();
      const handle = await connectHandle(fake.sandbox);
      let releaseUnexpose!: () => void;
      const unexposeGate = new Promise<void>((resolve) => {
        releaseUnexpose = resolve;
      });
      const controller = new AbortController();
      const exposes = [
        // The first call's exposure lands; the abort is noticed after it.
        async () => {
          controller.abort();
          return fake.state.hostname;
        },
        // The sibling's exposure fails, starting the stalled close.
        () => Promise.reject(new Error("archil expose failed")),
        // The fourth call's exposure succeeds once the close settles.
        async () => fake.state.hostname,
      ] as Array<() => Promise<string>>;
      fake.exposePort.mockImplementation(() => exposes.shift()!());
      fake.unexposePort.mockImplementation(() => unexposeGate);

      const aborted = handle.getPreviewUrl!(3000, {
        signal: controller.signal,
      }).catch((error: unknown) => error);
      const sibling = handle.getPreviewUrl!(3000).catch(
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(0);
      await expect(aborted).resolves.toMatchObject({ name: "AbortError" });
      await expect(sibling).resolves.toMatchObject({ failureClass: "infra" });
      expect(fake.unexposePort).toHaveBeenCalledTimes(1);

      // A third call without a signal waits for the stalled close; the wait
      // is bounded, so the caller sees a 504 instead of hanging, and the
      // port is never exposed behind the close.
      const third = handle.getPreviewUrl!(3000).catch(
        (error: unknown) => error,
      );
      let thirdOutcome: unknown = "pending";
      void third.then(
        (value) => {
          thirdOutcome = value;
        },
        (error: unknown) => {
          thirdOutcome = error;
        },
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(
        fake.exposePort,
        "the waiting call exposed before the close settled",
      ).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(PREVIEW_CLOSE_WAIT_MS);
      expect(
        thirdOutcome,
        "the stalled close hung a signal-less caller",
      ).toMatchObject({ failureClass: "infra", status: 504 });
      expect(fake.exposePort).toHaveBeenCalledTimes(2);

      // The stalled close stays registered: the next expose still waits for
      // it, and runs once the close finally settles.
      const fourth = handle.getPreviewUrl!(3000).catch(
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(
        fake.exposePort,
        "the stalled close was forgotten after the bound",
      ).toHaveBeenCalledTimes(2);
      releaseUnexpose();
      await expect(fourth).resolves.toMatchObject({ access: "public" });
      expect(fake.exposePort).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it("starts the close and rejects at once when the abort is noticed after the landing", async () => {
    vi.useFakeTimers();
    try {
      const fake = makeFakeSandbox();
      const handle = await connectHandle(fake.sandbox);
      let releaseUnexpose!: () => void;
      const unexposeGate = new Promise<void>((resolve) => {
        releaseUnexpose = resolve;
      });
      const controller = new AbortController();
      fake.exposePort.mockImplementation(async () => {
        controller.abort();
        return fake.state.hostname;
      });
      fake.unexposePort.mockImplementation(() => unexposeGate);

      let settled: unknown = "pending";
      const outcome = handle.getPreviewUrl!(3000, {
        signal: controller.signal,
      }).catch((error: unknown) => {
        settled = error;
        return error;
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(
        settled,
        "the caller waited for the close to finish",
      ).toMatchObject({ name: "AbortError" });
      await expect(outcome).resolves.toMatchObject({ name: "AbortError" });
      expect(fake.unexposePort).toHaveBeenCalledTimes(1);
      releaseUnexpose();
    } finally {
      vi.useRealTimers();
    }
  });

  it("retries a transient preview port close failure and clears the record", async () => {
    vi.useFakeTimers();
    try {
      const fake = makeFakeSandbox();
      const handle = await connectHandle(fake.sandbox);
      const controller = new AbortController();
      // The call's own exposure lands while its caller is already gone, so
      // the handle is the last holder and closes the port.
      fake.exposePort.mockImplementation(async () => {
        controller.abort();
        return fake.state.hostname;
      });
      fake.unexposePort
        .mockImplementationOnce(() =>
          Promise.reject(new Error("transient close failure")),
        )
        .mockImplementation(async () => {});
      const outcome = handle.getPreviewUrl!(3000, {
        signal: controller.signal,
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      await expect(outcome).resolves.toMatchObject({ name: "AbortError" });
      expect(fake.unexposePort).toHaveBeenCalledTimes(1);
      // The first attempt failed; the close retries after a short wait.
      await vi.advanceTimersByTimeAsync(500);
      expect(
        fake.unexposePort,
        "the transient close failure was not retried",
      ).toHaveBeenCalledTimes(2);
      // A successful close clears the port's record: a later last holder
      // that gives up without landing must not close the port a second
      // time on the strength of the old record.
      fake.exposePort.mockImplementationOnce(
        () => new Promise<string>(() => {}),
      );
      const laterController = new AbortController();
      const later = handle.getPreviewUrl!(3000, {
        signal: laterController.signal,
      }).catch((error: unknown) => error);
      laterController.abort();
      await vi.advanceTimersByTimeAsync(0);
      await expect(later).resolves.toMatchObject({ name: "AbortError" });
      expect(
        fake.unexposePort,
        "a cleared record closed the port again",
      ).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("records a preview port whose every close attempt failed for the next last holder", async () => {
    vi.useFakeTimers();
    try {
      const fake = makeFakeSandbox();
      const handle = await connectHandle(fake.sandbox);
      const controller = new AbortController();
      fake.exposePort.mockImplementation(async () => {
        controller.abort();
        return fake.state.hostname;
      });
      let attempts = 0;
      fake.unexposePort.mockImplementation(() => {
        attempts += 1;
        if (attempts < 4) return Promise.reject(new Error("close failed"));
        return Promise.resolve();
      });
      const outcome = handle.getPreviewUrl!(3000, {
        signal: controller.signal,
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      await expect(outcome).resolves.toMatchObject({ name: "AbortError" });
      // Every attempt of the first close fails, spread over its waits.
      await vi.advanceTimersByTimeAsync(500 + 1500);
      expect(fake.unexposePort).toHaveBeenCalledTimes(3);
      // The failed close left the port recorded, so a later call that
      // gives up without landing as the last holder closes it again, and
      // this time an attempt succeeds.
      fake.exposePort.mockImplementationOnce(
        () => new Promise<string>(() => {}),
      );
      const laterController = new AbortController();
      const later = handle.getPreviewUrl!(3000, {
        signal: laterController.signal,
      }).catch((error: unknown) => error);
      laterController.abort();
      await vi.advanceTimersByTimeAsync(0);
      await expect(later).resolves.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(0);
      expect(
        fake.unexposePort,
        "the recorded port was not closed by the next last holder",
      ).toHaveBeenCalledTimes(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("treats an already-gone sandbox as a closed preview port", async () => {
    vi.useFakeTimers();
    try {
      const fake = makeFakeSandbox();
      const handle = await connectHandle(fake.sandbox);
      const controller = new AbortController();
      fake.exposePort.mockImplementation(async () => {
        controller.abort();
        return fake.state.hostname;
      });
      const gone = Object.assign(new Error("sandbox is gone"), {
        status: 404,
      });
      fake.unexposePort.mockImplementationOnce(() => Promise.reject(gone));
      const outcome = handle.getPreviewUrl!(3000, {
        signal: controller.signal,
      }).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(0);
      await expect(outcome).resolves.toMatchObject({ name: "AbortError" });
      expect(fake.unexposePort).toHaveBeenCalledTimes(1);
      // The sandbox is gone, so the port cannot be public: the close is
      // done at once, with no retries and no record left behind.
      await vi.advanceTimersByTimeAsync(500 + 1500);
      expect(fake.unexposePort).toHaveBeenCalledTimes(1);
      fake.exposePort.mockImplementationOnce(
        () => new Promise<string>(() => {}),
      );
      const laterController = new AbortController();
      const later = handle.getPreviewUrl!(3000, {
        signal: laterController.signal,
      }).catch((error: unknown) => error);
      laterController.abort();
      await vi.advanceTimersByTimeAsync(0);
      await expect(later).resolves.toMatchObject({ name: "AbortError" });
      expect(
        fake.unexposePort,
        "a closed port was closed again",
      ).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Archil TTL renewal", () => {
  it("moves the provider's deadline past the TTL it is asked for", async () => {
    const fake = makeFakeSandbox();
    const handle = await connectHandle(fake.sandbox);

    expect(await handle.renewTtl(300)).toEqual({ providerRenewed: true });
    expect(fake.setTimeout).toHaveBeenCalledWith(360);
    expect(await handle.renewTtl(ARCHIL_MAX_TTL_SECONDS)).toEqual({
      providerRenewed: true,
    });
    expect(fake.setTimeout).toHaveBeenLastCalledWith(ARCHIL_MAX_TTL_SECONDS);
    expect(await handle.renewTtl(ARCHIL_MAX_TTL_SECONDS + 1)).toMatchObject({
      providerRenewed: false,
      note: expect.stringContaining(`${ARCHIL_MAX_TTL_SECONDS}s`),
    });
    expect(fake.setTimeout).toHaveBeenLastCalledWith(ARCHIL_MAX_TTL_SECONDS);
    expect(await handle.renewTtl(Number.NaN)).toEqual({
      providerRenewed: true,
    });
    expect(fake.setTimeout).toHaveBeenLastCalledWith(61);
  });

  it("reports a plan ceiling as not renewed and rethrows other failures", async () => {
    const fake = makeFakeSandbox();
    const handle = await connectHandle(fake.sandbox);
    vi.mocked(fake.setTimeout).mockImplementation(async () => {
      throw archilApiError(403, "sandbox_ttl_limit_exceeded", "Plan limit");
    });
    expect(await handle.renewTtl(3600)).toMatchObject({
      providerRenewed: false,
      note: expect.stringContaining("Plan limit"),
    });
    vi.mocked(fake.setTimeout).mockImplementation(async () => {
      throw archilApiError(409, undefined, "transitioning");
    });
    await expect(handle.renewTtl(3600)).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "infra",
      status: 409,
    });
  });
});

describe("Archil usage", () => {
  it("settles from the per-sandbox endpoint and answers null when nothing accrued", () => {
    const body = {
      success: true,
      data: {
        sandbox_id: "sb",
        as_of: "2026-12-27T17:10:36Z",
        vcpu_hours: 0.033333,
        memory_gib_hours: 0.066667,
        rates: { vcpu_hour: 0.055, memory_gib_hour: 0.02 },
        cost: 0.003167,
      },
    };
    expect(archilUsageFromResponse(body)).toEqual({
      costUsd: 0.003167,
      exact: true,
      vcpuSeconds: 119.9988,
      memGiBSeconds: 240.0012,
      currency: "usd",
    });
    expect(archilUsageFromResponse(body.data)).toEqual(
      archilUsageFromResponse(body),
    );
    for (const empty of [
      { success: true, data: { vcpu_hours: 0, memory_gib_hours: 0, cost: 0 } },
      { success: false, error: "Sandbox not found", code: "not_found" },
      {
        success: true,
        data: { vcpu_hours: "x", memory_gib_hours: 1, cost: 1 },
      },
      { success: true, data: { vcpu_hours: -1, memory_gib_hours: 1, cost: 1 } },
      null,
      "nope",
    ]) {
      expect(archilUsageFromResponse(empty)).toBeNull();
    }
  });

  it("answers null for a zero-priced plan and for an unreadable as_of", () => {
    const data = {
      as_of: "2026-12-27T17:10:36Z",
      vcpu_hours: 1,
      memory_gib_hours: 2,
      rates: { vcpu_hour: 0, memory_gib_hour: 0 },
      cost: 0,
    };
    expect(archilUsageFromResponse({ success: true, data })).toBeNull();
    const priced = { ...data, rates: { vcpu_hour: 0, memory_gib_hour: 0.02 } };
    expect(archilUsageFromResponse(priced)).not.toBeNull();
    expect(
      archilUsageFromResponse({ ...priced, as_of: 1_798_391_436 }),
    ).not.toBeNull();
    for (const asOf of [undefined, null, "", "soon", 0, Number.NaN]) {
      expect(archilUsageFromResponse({ ...priced, as_of: asOf })).toBeNull();
    }
  });

  it("reads usage from the region's pinned control plane with the key as a bearer token", async () => {
    const body = {
      success: true,
      data: {
        as_of: "2026-12-27T17:10:36Z",
        vcpu_hours: 0.016667,
        memory_gib_hours: 0.033333,
        cost: 0.001583,
      },
    };
    const { fetchImpl, calls } = makeFetch([{ status: 200, body }]);
    const adapter = createArchilAdapter(
      () => makeFakeArchil().client,
      ENV,
      fetchImpl,
    );

    expect(await adapter.getUsageByRef!("sb_test", CREDS)).toMatchObject({
      costUsd: 0.001583,
      vcpuSeconds: 60.0012,
    });
    expect(calls[0]).toEqual({
      url: `${ARCHIL_CONTROL_BASE_URLS["aws-us-east-1"]}/api/sandboxes/sb_test/usage`,
      headers: { Authorization: `Bearer ${ENV.ARCHIL_API_KEY}` },
      redirect: "error",
    });

    await adapter.getUsageByRef!("sb/west", BYOK);
    expect(calls[1].url).toBe(
      `${ARCHIL_CONTROL_BASE_URLS["aws-us-west-2"]}/api/sandboxes/sb%2Fwest/usage`,
    );
    expect(calls[1].headers).toEqual({
      Authorization: `Bearer ${BYOK.archilApiKey}`,
    });
    expect(calls[1].redirect).toBe("error");

    expect(
      await adapter.getUsageByRef!("sb_x", { archilApiKey: "partial" }),
    ).toBeNull();
    expect(await adapter.getUsageByRef!("sb_x", { byokOnly: true })).toBeNull();
    expect(calls).toHaveLength(2);
  });

  it("answers null for a sandbox that accrued nothing or while pricing is unavailable", async () => {
    const { fetchImpl } = makeFetch([
      { status: 404, body: { success: false, code: "not_found" } },
      { status: 503, body: { success: false, code: "pricing_unavailable" } },
      { status: 200, body: "not json" },
    ]);
    const adapter = createArchilAdapter(
      () => makeFakeArchil().client,
      ENV,
      fetchImpl,
    );
    expect(await adapter.getUsageByRef!("sb_a", CREDS)).toBeNull();
    expect(await adapter.getUsageByRef!("sb_b", CREDS)).toBeNull();
    expect(await adapter.getUsageByRef!("sb_c", CREDS)).toBeNull();
  });

  it("reads usage on the handle while the sandbox still exists", async () => {
    const body = {
      success: true,
      data: {
        as_of: "2026-12-27T17:10:36Z",
        vcpu_hours: 1,
        memory_gib_hours: 2,
        cost: 0.1,
      },
    };
    const { fetchImpl, calls } = makeFetch([{ status: 200, body }]);
    const handle = await connectHandle(makeFakeSandbox().sandbox, fetchImpl);
    expect(await handle.getUsageSummary!()).toMatchObject({
      costUsd: 0.1,
      exact: true,
    });
    expect(calls[0].url).toBe(
      `${ARCHIL_CONTROL_BASE_URLS["aws-us-east-1"]}/api/sandboxes/sb_test_0123456789abcdef/usage`,
    );
  });
});

describe("Archil teardown", () => {
  it("deletes the sandbox on kill and treats one already gone as deleted", async () => {
    const fake = makeFakeSandbox();
    const handle = await connectHandle(fake.sandbox);
    await handle.kill();
    await handle.kill();
    expect(fake.remove).toHaveBeenCalledTimes(2);

    await handle.dispose?.();
    expect(fake.disconnect).toHaveBeenCalledTimes(1);

    const api = makeFakeArchil(() => fake.sandbox);
    api.state.getStatus = 404;
    const adapter = createArchilAdapter(() => api.client, ENV);
    await adapter.killByRef("sb_test_0123456789abcdef", CREDS);
    expect(adapter.descriptor.id).toBe("archil");
  });

  it("kills by reference and surfaces a delete that failed for another reason", async () => {
    const fake = makeFakeSandbox();
    const api = makeFakeArchil(() => fake.sandbox);
    api.state.listing = [fake.sandbox];
    const adapter = createArchilAdapter(() => api.client, ENV);
    await adapter.killByRef(fake.sandbox.id, CREDS);
    expect(fake.remove).toHaveBeenCalledTimes(1);

    fake.state.deleteStatus = 500;
    await expect(
      adapter.killByRef(fake.sandbox.id, CREDS),
    ).rejects.toMatchObject({
      providerId: "archil",
      failureClass: "infra",
      status: 500,
    });
  });

  it("connects only to a running or paused sandbox", async () => {
    const connectTo = (sandbox: ArchilSandboxLike) => {
      const api = makeFakeArchil(() => sandbox);
      api.state.listing = [sandbox];
      return createArchilAdapter(() => api.client, ENV).connectSessionSandbox!(
        sandbox.id,
        CREDS,
      );
    };

    const running = makeFakeSandbox().sandbox;
    await expect(connectTo(running)).resolves.toMatchObject({
      nativeId: running.id,
    });

    const paused = makeFakeSandbox(undefined, { status: "paused" }).sandbox;
    await expect(connectTo(paused)).resolves.toMatchObject({
      nativeId: paused.id,
    });

    for (const status of ["stopped", "failed", "pending", "deleting"]) {
      const unusable = makeFakeSandbox(undefined, { status }).sandbox;
      await expect(connectTo(unusable)).rejects.toMatchObject({
        providerId: "archil",
        failureClass: "infra",
        status: 404,
        message: expect.stringContaining(status),
      });
    }
  });
});
