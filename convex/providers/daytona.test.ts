import { wrapWithProcessGroup } from "@kubik-dev/sdk/providers/daytona";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../_generated/server";
import { estimateRunCostUsd, ProviderAdapterError } from "./adapter";
import {
  classifyDaytonaError,
  createDaytonaAdapter,
  DAYTONA_DESCRIPTOR,
  type DaytonaClientLike,
  type DaytonaSandboxLike,
} from "./daytona";

const mutableEnv = env as Record<string, string | undefined>;
const ORIGINAL_DAYTONA_KEY = mutableEnv.DAYTONA_API_KEY;

afterEach(() => {
  if (ORIGINAL_DAYTONA_KEY === undefined) {
    delete mutableEnv.DAYTONA_API_KEY;
  } else {
    mutableEnv.DAYTONA_API_KEY = ORIGINAL_DAYTONA_KEY;
  }
});

describe("Daytona adapter (Ticket 05)", () => {
  it("detects configured status from env var or BYOK credentials without mutating env", () => {
    delete mutableEnv.DAYTONA_API_KEY;
    const adapter = createDaytonaAdapter();

    expect(adapter.configured()).toBe(false);
    expect(adapter.configured({ daytonaApiKey: "dt_user_key" })).toBe(true);

    mutableEnv.DAYTONA_API_KEY = "dt_shared_key";
    expect(adapter.configured()).toBe(true);
  });

  it("sets kubik-create tag + autoStop/autoDelete safety nets and cleans up orphans when create throws mid-boot", async () => {
    let createdTag = "";
    const orphanDeleted = vi.fn(async () => {});
    const createMock = vi.fn(
      async (params?: {
        labels?: Record<string, string>;
        autoStopInterval?: number;
        autoDeleteInterval?: number;
        ttlMinutes?: number;
        ephemeral?: boolean;
      }) => {
        expect(params?.autoStopInterval).toBe(1);
        expect(params?.autoDeleteInterval).toBe(1);
        expect(params?.ttlMinutes).toBe(1);
        expect(params?.ephemeral).toBe(true);
        createdTag = params?.labels?.["kubik-create"] ?? "";
        expect(createdTag.length).toBeGreaterThan(10);
        const err = Object.assign(new Error("Boot failed mid-provision"), {
          statusCode: 503,
        });
        throw err;
      },
    );

    const listMock = vi.fn(function (query?: {
      labels?: Record<string, string>;
    }) {
      expect(query?.labels?.["kubik-create"]).toBe(createdTag);
      async function* iter(): AsyncGenerator<DaytonaSandboxLike> {
        yield {
          id: "sbx-orphan-1",
          labels: { "kubik-create": createdTag },
          process: {
            executeCommand: async () => ({ exitCode: 0, result: "" }),
          },
          fs: { downloadFile: async () => "" },
          delete: orphanDeleted,
        };
      }
      return iter();
    });

    const mockClient: DaytonaClientLike = {
      create: createMock,
      get: vi.fn(),
      list: listMock,
    };

    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => mockClient,
    });

    let thrown: unknown;
    try {
      await adapter.create(
        { runId: "run_abc123", attemptNumber: 1, timeoutSeconds: 30 },
        { daytonaApiKey: "dt_byok" },
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ProviderAdapterError);
    expect((thrown as ProviderAdapterError).failureClass).toBe("infra");
    expect((thrown as ProviderAdapterError).status).toBe(503);
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(orphanDeleted).toHaveBeenCalledTimes(1);
  });

  it("selects the smallest covering snapshot for Run and Session creates", async () => {
    const sizes = [
      {
        entry: {
          vcpu: 2,
          memoryGb: 4,
          hourlyUsd: 0.1656,
          probedAt: "2026-12-21",
        },
        snapshot: "daytona-medium",
      },
      {
        entry: {
          vcpu: 2,
          memoryGb: 4,
          hourlyUsd: 0.1656,
          probedAt: "2026-12-21",
        },
        snapshot: "daytona-medium",
      },
      {
        entry: {
          vcpu: 4,
          memoryGb: 8,
          hourlyUsd: 0.3312,
          probedAt: "2026-12-21",
        },
        snapshot: "daytona-large",
      },
    ];
    const sandbox: DaytonaSandboxLike = {
      id: "dt-sized",
      process: {
        executeCommand: async () => ({ exitCode: 0, result: "" }),
      },
      fs: { downloadFile: async () => "" },
      delete: async () => {},
    };
    const createMock = vi.fn(async (_params?: unknown) => sandbox);
    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => ({
        create: createMock,
        get: vi.fn(),
        list: async function* () {},
      }),
    });
    const creds = { daytonaApiKey: "dt_test" };

    for (const { entry: size, snapshot } of sizes) {
      await adapter.create(
        { runId: "run_sized", attemptNumber: 1, timeoutSeconds: 30, size },
        creds,
      );
      expect(createMock.mock.calls.at(-1)?.[0]).toMatchObject({
        snapshot,
      });
      expect(createMock.mock.calls.at(-1)?.[0]).not.toHaveProperty("resources");

      await adapter.createSessionSandbox!(
        {
          sessionId: "sess_sized",
          ttlSeconds: 3600,
          maxTtlSeconds: 14400,
          attemptNumber: 1,
          size,
        },
        creds,
      );
      expect(createMock.mock.calls.at(-1)?.[0]).toMatchObject({
        snapshot,
      });
      expect(createMock.mock.calls.at(-1)?.[0]).not.toHaveProperty("resources");
    }

    await adapter.create(
      { runId: "run_default", attemptNumber: 1, timeoutSeconds: 30 },
      creds,
    );
    expect(createMock.mock.calls.at(-1)?.[0]).not.toHaveProperty("snapshot");
    await adapter.createSessionSandbox!(
      {
        sessionId: "sess_default",
        ttlSeconds: 3600,
        maxTtlSeconds: 14400,
        attemptNumber: 1,
      },
      creds,
    );
    expect(createMock.mock.calls.at(-1)?.[0]).not.toHaveProperty("snapshot");
  });

  it("refuses a size no snapshot covers as infra without creating a sandbox", async () => {
    const createMock = vi.fn();
    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => ({
        create: createMock,
        get: vi.fn(),
        list: async function* () {},
      }),
    });
    const size = {
      vcpu: 8,
      memoryGb: 16,
      hourlyUsd: 0.6624,
      probedAt: "2026-12-21",
    };
    const creds = { daytonaApiKey: "dt_test" };
    const refusal = { failureClass: "infra", status: 400 };

    await expect(
      adapter.create(
        { runId: "run_uncovered", attemptNumber: 1, timeoutSeconds: 30, size },
        creds,
      ),
    ).rejects.toMatchObject(refusal);
    await expect(
      adapter.createSessionSandbox!(
        {
          sessionId: "sess_uncovered",
          ttlSeconds: 3600,
          maxTtlSeconds: 14400,
          attemptNumber: 1,
          size,
        },
        creds,
      ),
    ).rejects.toMatchObject(refusal);
    expect(createMock).not.toHaveBeenCalled();
  });

  it("classifies a create-time size rejection as infra for Run and Session", async () => {
    const createMock = vi.fn(async () => {
      throw Object.assign(new Error("requested size is not offered"), {
        statusCode: 400,
      });
    });
    const client: DaytonaClientLike = {
      create: createMock,
      get: vi.fn(),
      list: async function* () {},
    };
    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => client,
    });
    const size = {
      vcpu: 2,
      memoryGb: 4,
      hourlyUsd: 0.1668,
      probedAt: "2026-12-21",
    };
    const creds = { daytonaApiKey: "dt_test" };

    await expect(
      adapter.create(
        { runId: "run_rejected", attemptNumber: 1, timeoutSeconds: 30, size },
        creds,
      ),
    ).rejects.toMatchObject({ failureClass: "infra", status: 400 });
    await expect(
      adapter.createSessionSandbox!(
        {
          sessionId: "sess_rejected",
          ttlSeconds: 3600,
          maxTtlSeconds: 14400,
          attemptNumber: 1,
          ...{ size },
        },
        creds,
      ),
    ).rejects.toMatchObject({ failureClass: "infra", status: 400 });
  });

  it("keeps a size-shaped 401 create error classified as setup", async () => {
    const size = {
      vcpu: 1,
      memoryGb: 2,
      hourlyUsd: 0.0834,
      probedAt: "2026-12-21",
    };
    const client: DaytonaClientLike = {
      create: vi.fn(async () => {
        throw Object.assign(new Error("size is not allowed"), {
          statusCode: 401,
        });
      }),
      get: vi.fn(),
      list: async function* () {},
    };
    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => client,
    });
    await expect(
      adapter.create(
        {
          runId: "run_auth_rejected",
          attemptNumber: 1,
          timeoutSeconds: 30,
          size,
        },
        { daytonaApiKey: "dt_test" },
      ),
    ).rejects.toMatchObject({ failureClass: "setup", status: 401 });
  });

  it("captures separated stdout and stderr via session streaming, preserves non-zero exit codes, and kills cleanly", async () => {
    const deleteSessionMock = vi.fn(async () => {});
    const sandboxDeleteMock = vi.fn(async () => {});

    const fakeSandbox: DaytonaSandboxLike = {
      id: "dt-sbx-stream-1",
      process: {
        executeCommand: vi.fn(),
        createSession: vi.fn(async () => {}),
        executeSessionCommand: vi.fn(async () => ({ cmdId: "cmd-1" })),
        getSessionCommandLogs: vi.fn(
          async (_session, _cmdId, onStdout, onStderr) => {
            onStdout("Linux daytona\n");
            onStderr("warning line\n");
          },
        ),
        getSessionCommand: vi.fn(async () => ({ exitCode: 2 })),
        deleteSession: deleteSessionMock,
      },
      fs: {
        downloadFile: vi.fn(async () => ""),
      },
      delete: sandboxDeleteMock,
    };

    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => ({
        create: async () => fakeSandbox,
        get: async () => fakeSandbox,
        list: async function* () {},
      }),
    });

    const handle = await adapter.create(
      { runId: "run_1", attemptNumber: 1, timeoutSeconds: 30 },
      { daytonaApiKey: "dt_test" },
    );

    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const res = await handle.exec("echo hi && echo warn >&2 && exit 2", {
      timeoutSeconds: 30,
      onStdout: (c) => stdoutChunks.push(c),
      onStderr: (c) => stderrChunks.push(c),
    });

    expect(res.exitCode).toBe(2);
    expect(res.stdout).toBe("Linux daytona\n");
    expect(res.stderr).toBe("warning line\n");
    expect(stdoutChunks).toEqual(["Linux daytona\n"]);
    expect(stderrChunks).toEqual(["warning line\n"]);
    expect(deleteSessionMock).toHaveBeenCalledTimes(1);

    await handle.kill();
    expect(sandboxDeleteMock).toHaveBeenCalledTimes(1);
  });

  it("separates stderr via temp-file download fallback when streaming callbacks are omitted", async () => {
    const execCmdMock = vi.fn(async (cmd: string) => {
      if (cmd.startsWith("rm -f")) {
        return { exitCode: 0, result: "" };
      }
      return { exitCode: 0, result: "hello stdout\n" };
    });

    const fakeSandbox: DaytonaSandboxLike = {
      id: "dt-sbx-fallback-1",
      process: {
        executeCommand: execCmdMock,
      },
      fs: {
        downloadFile: vi.fn(async () =>
          new TextEncoder().encode("captured stderr\n"),
        ),
      },
      delete: vi.fn(async () => {}),
    };

    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => ({
        create: async () => fakeSandbox,
        get: async () => fakeSandbox,
        list: async function* () {},
      }),
    });

    const handle = await adapter.create(
      { runId: "run_2", attemptNumber: 1, timeoutSeconds: 30 },
      { daytonaApiKey: "dt_test" },
    );

    const res = await handle.exec("echo hello && echo err >&2", {
      timeoutSeconds: 30,
    });
    expect(res.exitCode).toBe(0);
    expect(res.stdout).toBe("hello stdout\n");
    expect(res.stderr).toBe("captured stderr\n");
    expect(execCmdMock.mock.calls[0][0]).toContain("/tmp/kubik-stderr-");
  });

  it("classifies 408 timeout, 429, 402, and 5xx as infra, while 400/401/403/404/422 are setup", () => {
    const timeoutErr = Object.assign(new Error("Command execution timeout"), {
      name: "DaytonaProcessExecutionTimeoutError",
      statusCode: 408,
    });
    expect(classifyDaytonaError(timeoutErr)).toMatchObject({
      providerId: "daytona",
      failureClass: "infra",
      status: 408,
    });

    for (const status of [402, 429, 500, 503]) {
      expect(
        classifyDaytonaError(
          Object.assign(new Error("boom"), { statusCode: status }),
        ).failureClass,
      ).toBe("infra");
    }

    for (const status of [400, 401, 403, 404, 422]) {
      expect(
        classifyDaytonaError(
          Object.assign(new Error("bad"), { statusCode: status }),
        ).failureClass,
      ).toBe("setup");
    }
  });

  it("treats killByRef 404 as idempotent success and rethrows transient 503 as infra", async () => {
    let mode: "404" | "503" = "404";
    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => ({
        create: vi.fn(),
        list: async function* () {},
        get: async () => {
          if (mode === "404") {
            throw Object.assign(new Error("Not found"), { statusCode: 404 });
          }
          throw Object.assign(new Error("Upstream unavailable"), {
            statusCode: 503,
          });
        },
      }),
    });

    await expect(
      adapter.killByRef("missing-ref", { daytonaApiKey: "dt_test" }),
    ).resolves.toBeUndefined();

    mode = "503";
    await expect(
      adapter.killByRef("transient-ref", { daytonaApiKey: "dt_test" }),
    ).rejects.toMatchObject({
      providerId: "daytona",
      failureClass: "infra",
      status: 503,
    });
  });

  it("calculates Daytona default snapshot pricing accurately ($0.0666/hr with 1s min)", () => {
    expect(DAYTONA_DESCRIPTOR.pricing.hourlyUsd).toBe(0.0666);
    expect(estimateRunCostUsd(DAYTONA_DESCRIPTOR, 100)).toBe(0.000019);
    expect(estimateRunCostUsd(DAYTONA_DESCRIPTOR, 3_600_000)).toBe(0.0666);
  });

  it("supports Session create/connect, detached poll with UTF-8 split safety, file I/O, and live setTtl renewal", async () => {
    const deleteSessionMock = vi.fn(async () => {});
    const setTtlMock = vi.fn(async () => {});
    const refreshActivityMock = vi.fn(async () => {});
    const uploadFileMock = vi.fn(async () => {});
    const createFolderMock = vi.fn(async () => {});
    const executeSessionCommandMock = vi.fn(
      async (
        _sessionId: string,
        _req: { command: string; runAsync?: boolean },
        _timeout?: number,
      ) => ({ cmdId: "dt-cmd-9" }),
    );

    let cmdDone = false;
    const getSessionCommandLogsMock = vi.fn(async () => ({
      stdout: cmdDone ? "step1 🚀\nstep2 ok\n" : "step1 🚀",
      stderr: cmdDone ? "warn\n" : "",
    }));
    const fakeSandbox: DaytonaSandboxLike = {
      id: "dt-sess-1",
      process: {
        executeCommand: vi.fn(async (cmd: string) => {
          if (cmd.includes("wc -c") && cmd.includes("NONREGULAR")) {
            return { exitCode: 0, result: "10\n" };
          }
          if (cmd.includes('echo "OUT $osz $ob64"')) {
            const outAll = Buffer.from(
              cmdDone ? "step1 🚀\nstep2 ok\n" : "step1 🚀",
              "utf8",
            );
            const errAll = Buffer.from(cmdDone ? "warn\n" : "", "utf8");
            const skipMatch = [...cmd.matchAll(/skip=(\d+)/g)].map((m) =>
              Number(m[1]),
            );
            const outSkip = skipMatch[0] ?? 0;
            const errSkip = skipMatch[1] ?? 0;
            const outSlice = outAll.subarray(outSkip).toString("base64");
            const errSlice = errAll.subarray(errSkip).toString("base64");
            return {
              exitCode: 0,
              result: `OUT ${outAll.length} ${outSlice}\nERR ${errAll.length} ${errSlice}\n`,
            };
          }
          return { exitCode: 0, result: "" };
        }),
        createSession: vi.fn(async () => {}),
        executeSessionCommand: executeSessionCommandMock,
        getSessionCommand: vi.fn(async () => (cmdDone ? { exitCode: 0 } : {})),
        getSessionCommandLogs: getSessionCommandLogsMock,
        deleteSession: deleteSessionMock,
      },
      fs: {
        uploadFile: uploadFileMock,
        downloadFile: vi.fn(async () => new TextEncoder().encode("hello file")),
        createFolder: createFolderMock,
      },
      setTtl: setTtlMock,
      refreshActivity: refreshActivityMock,
      delete: vi.fn(async () => {}),
    };

    const createMock = vi.fn(async () => fakeSandbox);
    const getMock = vi.fn(async () => fakeSandbox);

    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => ({
        create: createMock,
        get: getMock,
        list: async function* () {},
      }),
    });

    const sessionHandle = await adapter.createSessionSandbox!(
      {
        sessionId: "sess_dt_1",
        ttlSeconds: 3600,
        maxTtlSeconds: 14400,
        attemptNumber: 1,
      },
      { daytonaApiKey: "dt_test" },
    );
    expect(sessionHandle.nativeId).toBe("dt-sess-1");
    expect(createMock).toHaveBeenCalledWith(
      expect.objectContaining({
        ttlMinutes: 60,
        ephemeral: true,
        autoStopInterval: 0,
      }),
    );

    const connected = await adapter.connectSessionSandbox!("dt-sess-1", {
      daytonaApiKey: "dt_test",
    });
    expect(getMock).toHaveBeenCalledWith("dt-sess-1");

    await connected.writeFile(
      "/workspace/app.txt",
      new TextEncoder().encode("abc"),
    );
    expect(uploadFileMock).toHaveBeenCalledTimes(1);
    const readBytes = await connected.readFile("/workspace/app.txt", 1024);
    expect(new TextDecoder().decode(readBytes)).toBe("hello file");

    const started = await connected.startDetached("echo step1", {
      cmdId: "c1",
    });
    const detachedCall = executeSessionCommandMock.mock.calls.at(-1)!;
    expect(detachedCall[2]).toBe(0);
    expect(detachedCall[1].runAsync).toBe(true);
    expect(detachedCall[1].command).toContain("echo step1");
    expect(detachedCall[1].command).toContain("setsid");
    expect(detachedCall[1].command).toContain("/tmp/.kubik-pgid-kubik-c1-");

    await connected.startDetached("echo 'bg' && exit 0", {
      cmdId: "c2",
      cwd: "/tmp/work",
    });
    const cwdCall = executeSessionCommandMock.mock.calls.at(-1)!;
    expect(cwdCall[2]).toBe(0);
    expect(cwdCall[1].runAsync).toBe(true);
    // The cwd wrapper is shell quoted inside the process-group wrapper, so the
    // recorded command carries the escaped form of its single quotes.
    expect(cwdCall[1].command).toContain("cd ");
    expect(cwdCall[1].command).toContain("/tmp/work");
    expect(cwdCall[1].command).toContain("bg");
    expect(cwdCall[1].command).toContain("/tmp/.kubik-pgid-kubik-c2-");

    const poll1 = await connected.pollDetached(started.remoteCommandRef, {
      stdoutOffset: 0,
      stderrOffset: 0,
      maxBytes: 256 * 1024,
    });
    expect(poll1.status).toBe("running");
    expect(poll1.stdoutChunk).toBe("step1 🚀");
    expect(deleteSessionMock).not.toHaveBeenCalled();

    cmdDone = true;
    const poll2 = await connected.pollDetached(started.remoteCommandRef, {
      stdoutOffset: poll1.nextStdoutOffset,
      stderrOffset: poll1.nextStderrOffset,
      maxBytes: 256 * 1024,
    });
    expect(poll2.status).toBe("exited");
    expect(poll2.exitCode).toBe(0);
    expect(poll2.stdoutChunk).toBe("\nstep2 ok\n");
    expect(poll2.stderrChunk).toBe("warn\n");
    expect(deleteSessionMock).toHaveBeenCalledTimes(1);

    const renewed = await connected.renewTtl(7200);
    expect(renewed.providerRenewed).toBe(true);
    expect(refreshActivityMock).toHaveBeenCalledTimes(1);
    expect(setTtlMock).toHaveBeenCalledWith(120);
  });
});

describe("Daytona Custom Image Sessions", () => {
  const sandbox: DaytonaSandboxLike = {
    id: "dt-image",
    process: {
      executeCommand: async () => ({ exitCode: 0, result: "" }),
    },
    fs: { downloadFile: async () => "" },
    delete: async () => {},
  };
  const image = "oven/bun:1.2.21-debian";
  const creds = { daytonaApiKey: "dt_test" };
  const spec = {
    sessionId: "sess_image",
    ttlSeconds: 3600,
    maxTtlSeconds: 14400,
    attemptNumber: 1,
    image,
  };

  it("passes the image with resources and a 300 s timeout, and omits snapshot", async () => {
    const createMock = vi.fn(
      async (_params?: unknown, _options?: { timeout?: number }) => sandbox,
    );
    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => ({
        create: createMock,
        get: vi.fn(),
        list: async function* () {},
      }),
    });

    await adapter.createSessionSandbox!(
      {
        ...spec,
        size: {
          vcpu: 2,
          memoryGb: 4,
          hourlyUsd: 0.1656,
          probedAt: "2026-12-21",
        },
      },
      creds,
    );

    const [params, options] = createMock.mock.calls.at(-1)!;
    expect(params).toMatchObject({
      image,
      resources: { cpu: 2, memory: 4 },
      autoStopInterval: 0,
      autoDeleteInterval: 1,
      ttlMinutes: 60,
      ephemeral: true,
    });
    expect(params).not.toHaveProperty("snapshot");
    expect(options).toEqual({ timeout: 305 });
  });

  it("passes the image without resources or snapshot when no size is requested", async () => {
    const createMock = vi.fn(
      async (_params?: unknown, _options?: { timeout?: number }) => sandbox,
    );
    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => ({
        create: createMock,
        get: vi.fn(),
        list: async function* () {},
      }),
    });

    await adapter.createSessionSandbox!(spec, creds);

    const [params, options] = createMock.mock.calls.at(-1)!;
    expect(params).toMatchObject({ image });
    expect(params).not.toHaveProperty("snapshot");
    expect(params).not.toHaveProperty("resources");
    expect(options).toEqual({ timeout: 305 });
  });

  it("derives the SDK create timeout from the remaining budget plus a 5 s buffer", async () => {
    const createMock = vi.fn(
      async (_params?: unknown, _options?: { timeout?: number }) => sandbox,
    );
    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => ({
        create: createMock,
        get: vi.fn(),
        list: async function* () {},
      }),
    });

    await adapter.createSessionSandbox!(
      { ...spec, createTimeoutMs: 120_500 },
      creds,
    );

    expect(createMock.mock.calls.at(-1)![1]).toEqual({ timeout: 126 });
  });
  it("keeps the snapshot create unchanged when no image is requested", async () => {
    const createMock = vi.fn(
      async (_params?: unknown, _options?: { timeout?: number }) => sandbox,
    );
    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => ({
        create: createMock,
        get: vi.fn(),
        list: async function* () {},
      }),
    });

    await adapter.createSessionSandbox!({ ...spec, image: undefined }, creds);

    const [params, options] = createMock.mock.calls.at(-1)!;
    expect(params).not.toHaveProperty("image");
    expect(options).toBeUndefined();
  });

  it("keeps a bad image create error as setup and a capacity error as infra", async () => {
    const size = {
      vcpu: 2,
      memoryGb: 4,
      hourlyUsd: 0.1656,
      probedAt: "2026-12-21",
    };
    const failing = (message: string, statusCode: number) =>
      createDaytonaAdapter(undefined, {
        clientFactory: async () => ({
          create: vi.fn(async () => {
            throw Object.assign(new Error(message), { statusCode });
          }),
          get: vi.fn(),
          list: async function* () {},
        }),
      });

    await expect(
      failing("Failed to pull image: manifest unknown (memory)", 400)
        .createSessionSandbox!({ ...spec, size }, creds),
    ).rejects.toMatchObject({ failureClass: "setup", status: 400 });
    await expect(
      failing("no capacity available for this size", 503).createSessionSandbox!(
        { ...spec, size },
        creds,
      ),
    ).rejects.toMatchObject({ failureClass: "infra", status: 503 });
  });
});

describe("Daytona preview URLs", () => {
  const makeHandle = async (overrides: Partial<DaytonaSandboxLike> = {}) => {
    const signed = vi.fn(async (_port: number, _ttlSeconds?: number) => ({
      url: "https://8787-dt.daytona.work/?token=signed_preview_token",
      token: "signed_preview_token",
    }));
    const setPublic = vi.fn(async (_isPublic: boolean) => {});
    const getPreviewLink = vi.fn(async (_port: number) => ({
      url: "https://8787-dt.daytona.work/",
      token: "link_preview_token",
    }));
    const sandbox: DaytonaSandboxLike = {
      id: "dt-preview-1",
      process: { executeCommand: async () => ({ exitCode: 0, result: "" }) },
      fs: { downloadFile: async () => "" },
      delete: async () => {},
      getSignedPreviewUrl: signed,
      setPublic,
      getPreviewLink,
      ...overrides,
    };
    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => ({
        create: vi.fn(async () => sandbox),
        get: vi.fn(async () => sandbox),
        list: async function* () {},
      }),
    });
    const handle = await adapter.connectSessionSandbox!("dt-preview-1", {
      daytonaApiKey: "dt_test",
    });
    return { handle, signed, setPublic, getPreviewLink };
  };
  it("auto and signed return a signed preview URL with the clamped TTL", async () => {
    const { handle, signed, setPublic, getPreviewLink } = await makeHandle();
    const before = Date.now();
    const auto = await handle.getPreviewUrl!(8787);
    expect(signed).toHaveBeenLastCalledWith(8787, 900, undefined);
    expect(auto).toMatchObject({
      url: "https://8787-dt.daytona.work/?token=signed_preview_token",
      access: "signed",
      port: 8787,
    });
    expect(auto.expiresAt).not.toBeNull();
    expect(auto.expiresAt!).toBeGreaterThanOrEqual(before + 900_000);
    expect(auto.expiresAt!).toBeLessThanOrEqual(Date.now() + 900_000);

    await handle.getPreviewUrl!(8787, { access: "signed", ttlSeconds: 10 });
    expect(signed).toHaveBeenLastCalledWith(8787, 60, undefined);
    await handle.getPreviewUrl!(8787, { access: "signed", ttlSeconds: 9000 });
    expect(signed).toHaveBeenLastCalledWith(8787, 3600, undefined);
    expect(setPublic).not.toHaveBeenCalled();
    expect(getPreviewLink).not.toHaveBeenCalled();
  });
  it("checks Session expiry before enabling public Daytona previews", async () => {
    const { handle, setPublic, getPreviewLink } = await makeHandle();

    await expect(
      handle.getPreviewUrl!(8787, {
        access: "public",
        sessionExpiresAt: Date.now() - 1,
      }),
    ).rejects.toMatchObject({ status: 409, code: "session_expired" });
    expect(setPublic).not.toHaveBeenCalled();
    expect(getPreviewLink).not.toHaveBeenCalled();
  });

  it.each([422, 501])(
    "maps upstream HTTP %i preview policy refusals to preview_unsupported",
    async (status) => {
      const refuse = async () => {
        throw Object.assign(new Error("Preview policy refused"), { status });
      };
      const { handle } = await makeHandle({
        getSignedPreviewUrl: refuse,
        setPublic: refuse,
      });
      for (const access of ["signed", "public"] as const) {
        await expect(
          handle.getPreviewUrl!(8787, { access }),
        ).rejects.toMatchObject({
          status: 422,
          code: "preview_unsupported",
        });
      }
    },
  );
  it("caps native TTL below 60 seconds as the Session approaches expiry", async () => {
    const { handle, signed } = await makeHandle();
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      const sessionExpiresAt = Date.now() + 30_500;
      const result = await handle.getPreviewUrl!(8787, {
        ttlSeconds: 60,
        sessionExpiresAt,
      });
      expect(signed).toHaveBeenCalledWith(8787, 30, undefined);
      expect(result.expiresAt).toBe(sessionExpiresAt - 500);
      clock.mockReturnValue(sessionExpiresAt);
      await expect(
        handle.getPreviewUrl!(8787, { sessionExpiresAt }),
      ).rejects.toMatchObject({ code: "session_expired" });
      expect(signed).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  it("public makes the sandbox public and returns the unsigned preview link", async () => {
    const { handle, signed, setPublic, getPreviewLink } = await makeHandle();
    const result = await handle.getPreviewUrl!(8787, { access: "public" });
    expect(setPublic).toHaveBeenCalledWith(true, undefined);
    expect(getPreviewLink).toHaveBeenCalledWith(8787, undefined);
    expect(signed).not.toHaveBeenCalled();
    expect(result).toEqual({
      url: "https://8787-dt.daytona.work/",
      expiresAt: null,
      access: "public",
      port: 8787,
    });
  });

  it("reports preview_unsupported when the SDK preview API is unavailable", async () => {
    const { handle } = await makeHandle({
      getSignedPreviewUrl: undefined,
      setPublic: undefined,
      getPreviewLink: undefined,
    });
    await expect(handle.getPreviewUrl!(8787)).rejects.toMatchObject({
      providerId: "daytona",
      status: 422,
      code: "preview_unsupported",
    });
    await expect(
      handle.getPreviewUrl!(8787, { access: "public" }),
    ).rejects.toMatchObject({
      providerId: "daytona",
      status: 422,
      code: "preview_unsupported",
    });
    await expect(handle.getPreviewUrl!(0)).rejects.toMatchObject({
      providerId: "daytona",
      status: 400,
    });
  });
});

describe("Daytona process-group kill and orphan recovery (Ticket 02)", () => {
  it("kills the remote process group with TERM/KILL before deleteSession when execViaSession times out", async () => {
    vi.useFakeTimers();
    try {
      const remoteCalls: string[] = [];
      const executeCommandMock = vi.fn(
        async (
          _command: string,
          _cwd?: string,
          _env?: Record<string, string>,
          timeout?: number,
        ) => {
          remoteCalls.push("kill-group");
          expect(timeout).toBe(5);
          return { exitCode: 0, result: "" };
        },
      );
      const deleteSessionMock = vi.fn(async () => {
        remoteCalls.push("deleteSession");
      });
      const executeSessionCommandMock = vi.fn(
        async (
          _sessionId: string,
          _req: { command: string; runAsync?: boolean },
        ) => ({ cmdId: "cmd-timeout-1" }),
      );

      const fakeSandbox: DaytonaSandboxLike = {
        id: "dt-sbx-timeout-1",
        process: {
          executeCommand: executeCommandMock,
          createSession: vi.fn(async () => {}),
          executeSessionCommand: executeSessionCommandMock,
          // A hung command: the logs promise never settles, so the exec races the timeout.
          getSessionCommandLogs: vi.fn(() => new Promise<void>(() => {})),
          getSessionCommand: vi.fn(async () => ({ exitCode: 0 })),
          deleteSession: deleteSessionMock,
        },
        fs: { downloadFile: vi.fn(async () => "") },
        delete: vi.fn(async () => {}),
      };

      const adapter = createDaytonaAdapter(undefined, {
        clientFactory: async () => ({
          create: async () => fakeSandbox,
          get: async () => fakeSandbox,
          list: async function* () {},
        }),
      });

      const handle = await adapter.create(
        { runId: "run_timeout", attemptNumber: 1, timeoutSeconds: 30 },
        { daytonaApiKey: "dt_test" },
      );

      const execPromise = handle.exec("sleep 999", {
        timeoutSeconds: 1,
        onStdout: () => {},
      });
      // Attach the rejection expectation before advancing timers so the
      // timeout rejection is never reported as unhandled.
      const rejection = expect(execPromise).rejects.toMatchObject({
        providerId: "daytona",
        failureClass: "command",
        status: 408,
      });
      await vi.advanceTimersByTimeAsync(1_000);
      await rejection;

      expect(remoteCalls).toEqual(["kill-group", "deleteSession"]);
      const killScript = String(executeCommandMock.mock.calls[0][0]);
      // The kill targets are the dash-safe form /bin/sh (dash) accepts.
      expect(killScript).toContain('kill -TERM -"$pid" "$pid"');
      expect(killScript).toContain('kill -KILL -"$pid" "$pid"');
      expect(killScript).toContain("rm -f '/tmp/.kubik-pgid-kubik-");

      const wrappedCommand = executeSessionCommandMock.mock.calls[0][1];
      expect(wrappedCommand.runAsync).toBe(true);
      expect(wrappedCommand.command).toContain("sleep 999");
      expect(wrappedCommand.command).toContain("setsid");
      expect(wrappedCommand.command).toContain("shift 2; eval");
      expect(wrappedCommand.command).toContain("/tmp/.kubik-pgid-kubik-");
      expect(deleteSessionMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("kills the process group before deleteSession when the logs promise rejects", async () => {
    const remoteCalls: string[] = [];
    const executeCommandMock = vi.fn(
      async (
        _command: string,
        _cwd?: string,
        _env?: Record<string, string>,
        timeout?: number,
      ) => {
        remoteCalls.push("kill-group");
        expect(timeout).toBe(5);
        return { exitCode: 0, result: "" };
      },
    );
    const deleteSessionMock = vi.fn(async () => {
      remoteCalls.push("deleteSession");
    });
    const getSessionCommandMock = vi.fn(async () => ({ exitCode: 0 }));

    const fakeSandbox: DaytonaSandboxLike = {
      id: "dt-sbx-reject-1",
      process: {
        executeCommand: executeCommandMock,
        createSession: vi.fn(async () => {}),
        executeSessionCommand: vi.fn(async () => ({ cmdId: "cmd-reject-1" })),
        // The SDK drops the streaming connection while the command still runs.
        getSessionCommandLogs: vi.fn(async () => {
          throw Object.assign(new Error("connection reset by peer"), {
            statusCode: 503,
          });
        }),
        getSessionCommand: getSessionCommandMock,
        deleteSession: deleteSessionMock,
      },
      fs: { downloadFile: vi.fn(async () => "") },
      delete: vi.fn(async () => {}),
    };

    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => ({
        create: async () => fakeSandbox,
        get: async () => fakeSandbox,
        list: async function* () {},
      }),
    });

    const handle = await adapter.create(
      { runId: "run_reject", attemptNumber: 1, timeoutSeconds: 30 },
      { daytonaApiKey: "dt_test" },
    );

    await expect(
      handle.exec("long-job", { timeoutSeconds: 30, onStdout: () => {} }),
    ).rejects.toMatchObject({
      providerId: "daytona",
      failureClass: "infra",
      status: 503,
    });

    expect(remoteCalls).toEqual(["kill-group", "deleteSession"]);
    expect(executeCommandMock).toHaveBeenCalledTimes(1);
    expect(getSessionCommandMock).not.toHaveBeenCalled();
    expect(deleteSessionMock).toHaveBeenCalledTimes(1);
  });

  it("retries orphan cleanup when the first delete throws and the second succeeds", async () => {
    const sleepMock = vi.fn(async (_ms: number) => {});
    const orphanDeleted = vi.fn(async () => {
      if (orphanDeleted.mock.calls.length === 1) {
        throw Object.assign(new Error("delete failed"), { statusCode: 503 });
      }
    });
    let createdTag = "";
    const createMock = vi.fn(
      async (params?: { labels?: Record<string, string> }) => {
        createdTag = params?.labels?.["kubik-create"] ?? "";
        throw Object.assign(new Error("Upstream provisioning unavailable"), {
          statusCode: 504,
        });
      },
    );
    const listMock = vi.fn(function (query?: {
      labels?: Record<string, string>;
    }) {
      expect(query?.labels?.["kubik-create"]).toBe(createdTag);
      const orphan: DaytonaSandboxLike = {
        id: "sbx-retry-orphan-1",
        labels: { "kubik-create": createdTag },
        process: {
          executeCommand: async () => ({ exitCode: 0, result: "" }),
        },
        fs: { downloadFile: async () => "" },
        delete: orphanDeleted,
      };
      async function* iter(): AsyncGenerator<DaytonaSandboxLike> {
        yield orphan;
      }
      return iter();
    });

    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => ({
        create: createMock,
        get: vi.fn(),
        list: listMock,
      }),
      sleep: sleepMock,
    });

    let thrown: unknown;
    try {
      await adapter.create(
        { runId: "run_delete_retry", attemptNumber: 1, timeoutSeconds: 30 },
        { daytonaApiKey: "dt_byok" },
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ProviderAdapterError);
    expect((thrown as ProviderAdapterError).status).toBe(504);
    expect(listMock).toHaveBeenCalledTimes(2);
    expect(orphanDeleted).toHaveBeenCalledTimes(2);
    expect(sleepMock).toHaveBeenCalledTimes(1);
  });

  it("kills the detached process group before deleting the Daytona session", async () => {
    const remoteCalls: string[] = [];
    const executeCommandMock = vi.fn(
      async (
        _command: string,
        _cwd?: string,
        _env?: Record<string, string>,
        timeout?: number,
      ) => {
        remoteCalls.push("kill-group");
        expect(timeout).toBe(5);
        return { exitCode: 0, result: "" };
      },
    );
    const deleteSessionMock = vi.fn(async () => {
      remoteCalls.push("deleteSession");
    });

    const fakeSandbox: DaytonaSandboxLike = {
      id: "dt-sbx-detach-1",
      process: {
        executeCommand: executeCommandMock,
        createSession: vi.fn(async () => {}),
        executeSessionCommand: vi.fn(
          async (
            _sessionId: string,
            _req: { command: string; runAsync?: boolean },
          ) => ({ cmdId: "cmd-detach-1" }),
        ),
        deleteSession: deleteSessionMock,
      },
      fs: { downloadFile: vi.fn(async () => "") },
      delete: vi.fn(async () => {}),
    };

    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => ({
        create: async () => fakeSandbox,
        get: async () => fakeSandbox,
        list: async function* () {},
      }),
    });

    const handle = await adapter.createSessionSandbox!(
      {
        sessionId: "sess_dt_kill",
        ttlSeconds: 3600,
        maxTtlSeconds: 14400,
        attemptNumber: 1,
      },
      { daytonaApiKey: "dt_test" },
    );

    const started = await handle.startDetached("long-job", { cmdId: "d1" });
    const daytonaSessId = started.remoteCommandRef.split("::")[0];

    await handle.killDetached(started.remoteCommandRef);

    expect(remoteCalls).toEqual(["kill-group", "deleteSession"]);
    const killScript = String(executeCommandMock.mock.calls[0][0]);
    expect(killScript).toContain('kill -TERM -"$pid" "$pid"');
    expect(killScript).toContain('kill -KILL -"$pid" "$pid"');
    expect(killScript).toContain(`/tmp/.kubik-pgid-${daytonaSessId}`);
    expect(deleteSessionMock).toHaveBeenCalledWith(daytonaSessId);
  });

  it("retries orphan cleanup across Daytona list-index lag and deletes the orphan on the second attempt", async () => {
    const sleepMock = vi.fn(async (_ms: number) => {});
    const orphanDeleted = vi.fn(async () => {});
    let createdTag = "";
    const createMock = vi.fn(
      async (params?: { labels?: Record<string, string> }) => {
        createdTag = params?.labels?.["kubik-create"] ?? "";
        throw Object.assign(new Error("Upstream provisioning unavailable"), {
          statusCode: 504,
        });
      },
    );

    const listMock = vi.fn(function (query?: {
      labels?: Record<string, string>;
    }) {
      expect(query?.labels?.["kubik-create"]).toBe(createdTag);
      const attempt = listMock.mock.calls.length;
      async function* iter(): AsyncGenerator<DaytonaSandboxLike> {
        // The list index lags behind the failed create on the first check.
        if (attempt >= 2) {
          yield {
            id: "sbx-lag-orphan-1",
            labels: { "kubik-create": createdTag },
            process: {
              executeCommand: async () => ({ exitCode: 0, result: "" }),
            },
            fs: { downloadFile: async () => "" },
            delete: orphanDeleted,
          };
        }
      }
      return iter();
    });

    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => ({
        create: createMock,
        get: vi.fn(),
        list: listMock,
      }),
      sleep: sleepMock,
    });

    let thrown: unknown;
    try {
      await adapter.create(
        { runId: "run_lag", attemptNumber: 1, timeoutSeconds: 30 },
        { daytonaApiKey: "dt_byok" },
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(ProviderAdapterError);
    expect((thrown as ProviderAdapterError).failureClass).toBe("infra");
    expect((thrown as ProviderAdapterError).status).toBe(504);
    expect(listMock).toHaveBeenCalledTimes(2);
    expect(orphanDeleted).toHaveBeenCalledTimes(1);
    expect(sleepMock).toHaveBeenCalledTimes(1);
    expect(sleepMock).toHaveBeenCalledWith(500);
  });

  it("performs at most one orphan check with no retry delay on 401 setup failures", async () => {
    const sleepMock = vi.fn(async (_ms: number) => {});
    const listMock = vi.fn(function (query?: {
      labels?: Record<string, string>;
    }) {
      expect(query?.labels?.["kubik-create"]).toBeTruthy();
      async function* iter(): AsyncGenerator<DaytonaSandboxLike> {}
      return iter();
    });

    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => ({
        create: vi.fn(async () => {
          throw Object.assign(new Error("Invalid API key"), {
            statusCode: 401,
          });
        }),
        get: vi.fn(),
        list: listMock,
      }),
      sleep: sleepMock,
    });

    let thrown: unknown;
    try {
      await adapter.create(
        { runId: "run_auth", attemptNumber: 1, timeoutSeconds: 30 },
        { daytonaApiKey: "dt_byok" },
      );
    } catch (error) {
      thrown = error;
    }

    expect((thrown as ProviderAdapterError).failureClass).toBe("setup");
    expect((thrown as ProviderAdapterError).status).toBe(401);
    expect(listMock).toHaveBeenCalledTimes(1);
    expect(sleepMock).not.toHaveBeenCalled();
  });

  it.each([
    { path: "create", hang: "lookup" },
    { path: "createSessionSandbox", hang: "delete" },
  ] as const)(
    "caps failed-$path recovery at 60 s when $hang hangs and rethrows the original create error",
    async ({ path, hang }) => {
      vi.useFakeTimers();
      try {
        let rejectHung!: (reason: unknown) => void;
        const hung = new Promise<never>((_resolve, reject) => {
          rejectHung = reject;
        });
        let createdTag = "";
        const createMock = vi.fn(
          async (params?: { labels?: Record<string, string> }) => {
            createdTag = params?.labels?.["kubik-create"] ?? "";
            throw Object.assign(new Error("Boot failed mid-provision"), {
              statusCode: 503,
            });
          },
        );
        const orphanDeleted = vi.fn(() => hung);
        const listMock = vi.fn(function (query?: {
          labels?: Record<string, string>;
        }) {
          expect(query?.labels?.["kubik-create"]).toBe(createdTag);
          if (hang === "lookup") {
            return {
              [Symbol.asyncIterator]: () => ({ next: () => hung }),
            };
          }
          async function* iter(): AsyncGenerator<DaytonaSandboxLike> {
            yield {
              id: "sbx-hung-delete-1",
              labels: { "kubik-create": createdTag },
              process: {
                executeCommand: async () => ({ exitCode: 0, result: "" }),
              },
              fs: { downloadFile: async () => "" },
              delete: orphanDeleted,
            };
          }
          return iter();
        });

        const adapter = createDaytonaAdapter(undefined, {
          clientFactory: async () => ({
            create: createMock,
            get: vi.fn(),
            list: listMock,
          }),
        });

        let settled = false;
        const pending =
          path === "create"
            ? adapter.create(
                {
                  runId: "run_cap",
                  attemptNumber: 1,
                  timeoutSeconds: 30,
                },
                { daytonaApiKey: "dt_byok" },
              )
            : adapter.createSessionSandbox!(
                {
                  sessionId: "sess_cap",
                  ttlSeconds: 3600,
                  maxTtlSeconds: 14400,
                  attemptNumber: 1,
                },
                { daytonaApiKey: "dt_byok" },
              );
        const observed = pending.then(
          () => {
            settled = true;
          },
          (error: unknown) => {
            settled = true;
            throw error;
          },
        );
        observed.catch(() => {});

        await vi.advanceTimersByTimeAsync(59_999);
        expect(settled).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        expect(settled).toBe(true);
        await expect(observed).rejects.toMatchObject({
          providerId: "daytona",
          failureClass: "infra",
          status: 503,
          message: "Boot failed mid-provision",
        });
        expect(listMock).toHaveBeenCalledTimes(1);
        if (hang === "delete") {
          expect(orphanDeleted).toHaveBeenCalledTimes(1);
        }
        expect(vi.getTimerCount()).toBe(0);

        rejectHung(new Error("late rejection after 60 s cap"));
        await vi.advanceTimersByTimeAsync(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("deletes only tag-matching sandboxes and retries across 404 delete errors with 500 ms and 1,000 ms delays", async () => {
    const sleepMock = vi.fn(async (_ms: number) => {});
    const foreignDeleted = vi.fn(async () => {});
    const ownedDeleted = vi.fn(async () => {
      if (ownedDeleted.mock.calls.length < 3) {
        throw Object.assign(new Error("Sandbox not found"), {
          statusCode: 404,
        });
      }
    });
    let createdTag = "";
    const createMock = vi.fn(
      async (params?: { labels?: Record<string, string> }) => {
        createdTag = params?.labels?.["kubik-create"] ?? "";
        throw Object.assign(new Error("Upstream provisioning unavailable"), {
          statusCode: 504,
        });
      },
    );
    const listMock = vi.fn(function (query?: {
      labels?: Record<string, string>;
    }) {
      expect(query?.labels?.["kubik-create"]).toBe(createdTag);
      const foreign = {
        id: "sbx-foreign-1",
        labels: { "kubik-create": "foreign-attempt-tag" },
        process: {
          executeCommand: async () => ({ exitCode: 0, result: "" }),
        },
        fs: { downloadFile: async () => "" },
        delete: foreignDeleted,
      };
      const unlabeled: DaytonaSandboxLike = {
        id: "sbx-unlabeled-1",
        labels: {},
        process: {
          executeCommand: async () => ({ exitCode: 0, result: "" }),
        },
        fs: { downloadFile: async () => "" },
        delete: foreignDeleted,
      };
      const missingLabels: DaytonaSandboxLike = {
        id: "sbx-missing-labels-1",
        process: {
          executeCommand: async () => ({ exitCode: 0, result: "" }),
        },
        fs: { downloadFile: async () => "" },
        delete: foreignDeleted,
      };
      const owned: DaytonaSandboxLike = {
        id: "sbx-owned-1",
        labels: { "kubik-create": createdTag },
        process: {
          executeCommand: async () => ({ exitCode: 0, result: "" }),
        },
        fs: { downloadFile: async () => "" },
        delete: ownedDeleted,
      };
      async function* iter(): AsyncGenerator<DaytonaSandboxLike> {
        yield foreign;
        yield unlabeled;
        yield missingLabels;
        yield owned;
      }
      return iter();
    });

    const adapter = createDaytonaAdapter(undefined, {
      clientFactory: async () => ({
        create: createMock,
        get: vi.fn(),
        list: listMock,
      }),
      sleep: sleepMock,
    });

    await expect(
      adapter.create(
        { runId: "run_404_retry", attemptNumber: 1, timeoutSeconds: 30 },
        { daytonaApiKey: "dt_byok" },
      ),
    ).rejects.toMatchObject({
      providerId: "daytona",
      failureClass: "infra",
      status: 504,
    });

    expect(foreignDeleted).not.toHaveBeenCalled();
    expect(ownedDeleted).toHaveBeenCalledTimes(3);
    expect(listMock).toHaveBeenCalledTimes(3);
    expect(sleepMock.mock.calls).toEqual([[500], [1_000]]);
  });

  it("clears positional parameters in wrapWithProcessGroup before evaluating the user command", () => {
    const wrapped = wrapWithProcessGroup(
      'echo "[$#:$1:$2]"',
      "/tmp/.kubik-pgid-test",
    );
    const shiftMatches = wrapped.match(
      /sh -c 'echo \$\$ > "\$1"; __kubik_cmd=\$2; shift 2; eval "\$__kubik_cmd"'/g,
    );
    expect(shiftMatches).toHaveLength(2);
    expect(wrapped).toContain("/tmp/.kubik-pgid-test");
    expect(wrapped).toContain('echo "[$#:$1:$2]"');
  });
  it("makes zero fetch calls for a byokOnly caller when only the shared env key exists", async () => {
    mutableEnv.DAYTONA_API_KEY = "dt_shared_key";
    const fetcher = vi.fn(
      async (): Promise<Response> =>
        new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
    );
    const adapter = createDaytonaAdapter(fetcher);
    const creds = { byokOnly: true };

    expect(adapter.configured(creds)).toBe(false);
    await expect(
      adapter.create(
        { runId: "run_byok_rest", attemptNumber: 1, timeoutSeconds: 30 },
        creds,
      ),
    ).rejects.toMatchObject({ failureClass: "setup", status: 401 });
    await expect(adapter.killByRef("sbx-1", creds)).rejects.toMatchObject({
      status: 401,
    });
    await expect(
      adapter.createSessionSandbox!(
        {
          sessionId: "sess_byok_rest",
          ttlSeconds: 3600,
          maxTtlSeconds: 14400,
          attemptNumber: 1,
        },
        creds,
      ),
    ).rejects.toMatchObject({ status: 401 });
    await expect(
      adapter.connectSessionSandbox!("sbx-1", creds),
    ).rejects.toMatchObject({ status: 401 });
    expect(fetcher).not.toHaveBeenCalled();

    // A caller-supplied key still drives the pure REST transport.
    expect(
      adapter.configured({ byokOnly: true, daytonaApiKey: "dt_user_key" }),
    ).toBe(true);
  });
});
