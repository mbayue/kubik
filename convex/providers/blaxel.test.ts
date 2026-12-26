import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../_generated/server";
import { estimateRunCostUsd } from "./adapter";
import {
  BLAXEL_DESCRIPTOR,
  classifyBlaxelError,
  computeBlaxelMemoryGb,
  createBlaxelAdapter,
  type BlaxelSandboxLike,
  type BlaxelPreviewLike,
  type BlaxelSdkLike,
} from "./blaxel";

const mutableEnv = env as Record<string, string | undefined>;
const ORIGINAL_BL_KEY = mutableEnv.BL_API_KEY;
const ORIGINAL_BL_WORKSPACE = mutableEnv.BL_WORKSPACE;

afterEach(() => {
  if (ORIGINAL_BL_KEY === undefined) {
    delete mutableEnv.BL_API_KEY;
  } else {
    mutableEnv.BL_API_KEY = ORIGINAL_BL_KEY;
  }

  if (ORIGINAL_BL_WORKSPACE === undefined) {
    delete mutableEnv.BL_WORKSPACE;
  } else {
    mutableEnv.BL_WORKSPACE = ORIGINAL_BL_WORKSPACE;
  }
});

describe("Blaxel adapter (Ticket 06)", () => {
  it("requires both BL_API_KEY and BL_WORKSPACE to be configured", () => {
    delete mutableEnv.BL_API_KEY;
    delete mutableEnv.BL_WORKSPACE;
    const adapter = createBlaxelAdapter();

    expect(adapter.configured()).toBe(false);
    expect(adapter.configured({ blaxelApiKey: "bl_only_key" })).toBe(false);
    expect(adapter.configured({ blaxelWorkspace: "ws-only" })).toBe(false);
    expect(
      adapter.configured({
        blaxelApiKey: "bl_user",
        blaxelWorkspace: "ws-user",
      }),
    ).toBe(true);

    mutableEnv.BL_API_KEY = "bl_env";
    expect(adapter.configured()).toBe(false);
    mutableEnv.BL_WORKSPACE = "ws_env";
    expect(adapter.configured()).toBe(true);
  });

  it("creates microVMs with memory = max(memoryGb, vcpu * 2), ttl 5m, and process logging disabled", async () => {
    const createMock = vi.fn(
      async (config: {
        name?: string;
        memory?: number;
        ttl?: string;
        envs?: Array<{ name: string; value: string }>;
      }) => ({
        metadata: { name: config.name ?? "kubik-bx-1" },
        process: {
          exec: vi.fn(async () => ({
            status: "completed",
            exitCode: 0,
            stdout: "ok\n",
            stderr: "",
          })),
          wait: vi.fn(),
        },
        delete: vi.fn(async () => ({})),
      }),
    );

    const listSpy = vi.fn(async () => []);

    const mockSdk: BlaxelSdkLike = {
      initialize: vi.fn(),
      SandboxInstance: {
        create: createMock,
        delete: vi.fn(async () => ({})),
        list: listSpy,
      },
    };

    const adapter = createBlaxelAdapter(async () => mockSdk);
    const handle = await adapter.create(
      { runId: "run_12345678", attemptNumber: 1, timeoutSeconds: 30 },
      { blaxelApiKey: "bl_test", blaxelWorkspace: "ws-test" },
    );

    expect(computeBlaxelMemoryGb(1, 2)).toBe(2);
    expect(computeBlaxelMemoryGb(2, 2)).toBe(4);
    expect(createMock).toHaveBeenCalledTimes(1);
    const createArg = createMock.mock.calls[0][0];
    expect(createArg.memory).toBe(2048);
    expect(createArg.ttl).toBe("5m");
    expect(createArg.envs).toContainEqual({
      name: "SANDBOX_DISABLE_PROCESS_LOGGING",
      value: "true",
    });
    expect(handle.nativeId).toMatch(/^kubik-/);
    expect(listSpy).not.toHaveBeenCalled();
  });

  it("maps each size entry to Blaxel memory for Run and Session creates", async () => {
    const sizes = [
      {
        vcpu: 1,
        memoryGb: 2,
        hourlyUsd: 0.0828,
        probedAt: "2026-12-21",
      },
      {
        vcpu: 2,
        memoryGb: 4,
        hourlyUsd: 0.1656,
        probedAt: "2026-12-21",
      },
    ];
    const fakeSandbox = {
      metadata: { name: "kubik-bx-sized" },
      process: {
        exec: vi.fn(async () => ({ status: "completed", exitCode: 0 })),
        wait: vi.fn(),
      },
      delete: vi.fn(async () => ({})),
    };
    const createMock = vi.fn(
      async (
        _config: Parameters<BlaxelSdkLike["SandboxInstance"]["create"]>[0],
      ) => fakeSandbox,
    );
    const mockSdk: BlaxelSdkLike = {
      initialize: vi.fn(),
      SandboxInstance: {
        create: createMock,
        delete: vi.fn(async () => ({})),
      },
    };
    const adapter = createBlaxelAdapter(async () => mockSdk);
    const creds = { blaxelApiKey: "bl_test", blaxelWorkspace: "ws-test" };

    for (const size of sizes) {
      await adapter.create(
        { runId: "run_sized", attemptNumber: 1, timeoutSeconds: 30, size },
        creds,
      );
      expect(createMock.mock.calls.at(-1)?.[0].memory).toBe(
        size.memoryGb * 1024,
      );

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
      expect(createMock.mock.calls.at(-1)?.[0].memory).toBe(
        size.memoryGb * 1024,
      );
    }

    await adapter.create(
      { runId: "run_default", attemptNumber: 1, timeoutSeconds: 30 },
      creds,
    );
    expect(createMock.mock.calls.at(-1)?.[0].memory).toBe(2048);
    await adapter.createSessionSandbox!(
      {
        sessionId: "sess_default",
        ttlSeconds: 3600,
        maxTtlSeconds: 14400,
        attemptNumber: 1,
      },
      creds,
    );
    expect(createMock.mock.calls.at(-1)?.[0].memory).toBe(2048);
  });

  it("classifies a create-time size rejection as infra for Run and Session", async () => {
    const createMock = vi.fn(async () => {
      throw Object.assign(new Error("requested resource capacity exceeded"), {
        status: 400,
      });
    });
    const mockSdk: BlaxelSdkLike = {
      initialize: vi.fn(),
      SandboxInstance: {
        create: createMock,
        delete: vi.fn(async () => ({})),
      },
    };
    const adapter = createBlaxelAdapter(async () => mockSdk);
    const size = {
      vcpu: 2,
      memoryGb: 4,
      hourlyUsd: 0.1656,
      probedAt: "2026-12-21",
    };
    const creds = { blaxelApiKey: "bl_test", blaxelWorkspace: "ws-test" };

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
          size,
        },
        creds,
      ),
    ).rejects.toMatchObject({ failureClass: "infra", status: 400 });
  });

  const sizedCreateError = async (message: string, status: number) => {
    const mockSdk: BlaxelSdkLike = {
      initialize: vi.fn(),
      SandboxInstance: {
        create: vi.fn(async () => {
          throw Object.assign(new Error(message), { status });
        }),
        delete: vi.fn(async () => ({})),
      },
    };
    const adapter = createBlaxelAdapter(async () => mockSdk);
    const size = {
      vcpu: 2,
      memoryGb: 4,
      hourlyUsd: 0.1656,
      probedAt: "2026-12-21",
    };
    return adapter
      .create(
        { runId: "run_sized_err", attemptNumber: 1, timeoutSeconds: 30, size },
        { blaxelApiKey: "bl_test", blaxelWorkspace: "ws-test" },
      )
      .then(
        () => null,
        (error: unknown) => error,
      );
  };

  it("keeps sized permission, not-found and spec setup errors classified as setup", async () => {
    for (const [message, status] of [
      ["Insufficient permissions", 403],
      ["Insufficient permissions for this workspace", 400],
      ["Resource not found", 404],
      ["Resource quota policy not found", 404],
      ["invalid sandbox spec: unknown field ports", 400],
    ] as const) {
      await expect(sizedCreateError(message, status)).resolves.toMatchObject({
        failureClass: "setup",
        status,
      });
    }
  });

  it("classifies Blaxel quota rejections of a size as infra", async () => {
    const quotaMessage =
      "Quota exceeded: requested memory 8192 MB exceeds the workspace limit; limit is 4096 MB (HTTP 429 QUOTA_EXCEEDED)";
    await expect(sizedCreateError(quotaMessage, 429)).resolves.toMatchObject({
      failureClass: "infra",
      status: 429,
    });
    await expect(sizedCreateError(quotaMessage, 400)).resolves.toMatchObject({
      failureClass: "infra",
      status: 400,
    });
    await expect(
      sizedCreateError("QUOTA_EXCEEDED", 400),
    ).resolves.toMatchObject({ failureClass: "infra", status: 400 });
  });

  it("streams onStdout/onStderr chunks and preserves non-zero exit codes as normal results", async () => {
    const mockSdk: BlaxelSdkLike = {
      initialize: vi.fn(),
      SandboxInstance: {
        create: vi.fn(async () => ({
          metadata: { name: "kubik-stream-box" },
          process: {
            exec: vi.fn(async (req) => {
              req.onStdout?.("blaxel stdout line\n");
              req.onStderr?.("blaxel stderr line\n");
              return {
                status: "failed",
                exitCode: 7,
                stdout: "blaxel stdout line\n",
                stderr: "blaxel stderr line\n",
              };
            }),
            wait: vi.fn(),
          },
          delete: vi.fn(async () => ({})),
        })),
        delete: vi.fn(async () => ({})),
      },
    };

    const adapter = createBlaxelAdapter(async () => mockSdk);
    const handle = await adapter.create(
      { runId: "run_stream", attemptNumber: 1, timeoutSeconds: 30 },
      { blaxelApiKey: "bl_test", blaxelWorkspace: "ws-test" },
    );

    const out: string[] = [];
    const err: string[] = [];
    const res = await handle.exec("echo out && echo err >&2 && exit 7", {
      timeoutSeconds: 30,
      onStdout: (c) => out.push(c),
      onStderr: (c) => err.push(c),
    });

    expect(res.exitCode).toBe(7);
    expect(out).toEqual(["blaxel stdout line\n"]);
    expect(err).toEqual(["blaxel stderr line\n"]);
  });

  it("classifies 422 timeout as infra, 422 validation and 401/403 as setup, and 429/5xx as infra", () => {
    expect(
      classifyBlaxelError({
        status: 422,
        error: "process timed out after 30 seconds",
      }),
    ).toMatchObject({
      providerId: "blaxel",
      failureClass: "infra",
      status: 422,
    });

    expect(
      classifyBlaxelError({
        status: 422,
        error: "ttl 1m is too short: minimum is 5m",
      }),
    ).toMatchObject({
      providerId: "blaxel",
      failureClass: "setup",
      status: 422,
    });

    for (const status of [400, 401, 403, 404]) {
      expect(
        classifyBlaxelError(Object.assign(new Error("auth err"), { status }))
          .failureClass,
      ).toBe("setup");
    }

    for (const status of [402, 429, 500, 503]) {
      expect(
        classifyBlaxelError(Object.assign(new Error("infra err"), { status }))
          .failureClass,
      ).toBe("infra");
    }
  });

  it("enforces exact-reference delete without ever calling list(), handles 404 idempotently, and rethrows 503", async () => {
    let mode: "ok" | "404" | "503" = "ok";
    const listSpy = vi.fn(async () => []);
    const deleteSpy = vi.fn(async (_name: string) => {
      if (mode === "404") {
        throw Object.assign(new Error("Sandbox not found"), { status: 404 });
      }
      if (mode === "503") {
        throw Object.assign(new Error("Service unavailable"), { status: 503 });
      }
      return {};
    });

    const mockSdk: BlaxelSdkLike = {
      initialize: vi.fn(),
      SandboxInstance: {
        create: vi.fn(),
        delete: deleteSpy,
        list: listSpy,
      },
    };

    const adapter = createBlaxelAdapter(async () => mockSdk);

    await adapter.killByRef("kubik-exact-ref-1", {
      blaxelApiKey: "bl_test",
      blaxelWorkspace: "ws-test",
    });
    expect(deleteSpy).toHaveBeenCalledWith("kubik-exact-ref-1");
    expect(listSpy).not.toHaveBeenCalled();

    mode = "404";
    await expect(
      adapter.killByRef("kubik-gone-ref", {
        blaxelApiKey: "bl_test",
        blaxelWorkspace: "ws-test",
      }),
    ).resolves.toBeUndefined();

    mode = "503";
    await expect(
      adapter.killByRef("kubik-flaky-ref", {
        blaxelApiKey: "bl_test",
        blaxelWorkspace: "ws-test",
      }),
    ).rejects.toMatchObject({
      providerId: "blaxel",
      failureClass: "infra",
      status: 503,
    });
    expect(listSpy).not.toHaveBeenCalled();
  });

  it("isolates concurrent BYOK credentials from shared deployment env and restores default settings", async () => {
    mutableEnv.BL_API_KEY = "bl_shared_key";
    mutableEnv.BL_WORKSPACE = "ws_shared";

    let currentConfig = { apiKey: "bl_shared_key", workspace: "ws_shared" };
    const seenHeadersDuringCreate: Array<{
      apiKey?: string;
      workspace?: string;
      runId?: string;
    }> = [];

    const mockSdk: BlaxelSdkLike = {
      initialize: (cfg) => {
        currentConfig = {
          apiKey: cfg.apiKey ?? "",
          workspace: cfg.workspace ?? "",
        };
      },
      SandboxInstance: {
        create: async (cfg) => {
          const snapshot = { ...currentConfig };
          await new Promise((r) => setTimeout(r, 15));
          // Verify global state was NOT overwritten mid-flight!
          expect(currentConfig).toEqual(snapshot);
          seenHeadersDuringCreate.push({
            apiKey: currentConfig.apiKey,
            workspace: currentConfig.workspace,
            runId: cfg.labels?.["kubik-run"],
          });
          return {
            metadata: { name: cfg.name ?? "bx-box" },
            process: {
              exec: async () => ({
                status: "completed",
                exitCode: 0,
                stdout: "ok\n",
                stderr: "",
              }),
              wait: async () => ({}),
            },
            delete: async () => ({}),
          };
        },
        delete: async () => ({}),
      },
    };

    const adapter = createBlaxelAdapter(async () => mockSdk);

    await Promise.all([
      adapter.create({
        runId: "shared-1",
        attemptNumber: 1,
        timeoutSeconds: 30,
      }),
      adapter.create(
        { runId: "byok-1", attemptNumber: 1, timeoutSeconds: 30 },
        { blaxelApiKey: "bl_user_key", blaxelWorkspace: "ws_user" },
      ),
      adapter.create({
        runId: "shared-2",
        attemptNumber: 1,
        timeoutSeconds: 30,
      }),
    ]);

    const byRun = new Map(seenHeadersDuringCreate.map((x) => [x.runId, x]));
    expect(byRun.get("shared-1")?.apiKey).toBe("bl_shared_key");
    expect(byRun.get("shared-2")?.apiKey).toBe("bl_shared_key");
    expect(byRun.get("byok-1")?.apiKey).toBe("bl_user_key");
    expect(byRun.get("byok-1")?.workspace).toBe("ws_user");
    // Shared deployment credentials are restored after BYOK finishes.
    expect(currentConfig).toEqual({
      apiKey: "bl_shared_key",
      workspace: "ws_shared",
    });
  });

  it("calculates Blaxel memory scaling ($0.083/hr for 2 GB)", () => {
    expect(BLAXEL_DESCRIPTOR.pricing.hourlyUsd).toBe(0.083);
    expect(estimateRunCostUsd(BLAXEL_DESCRIPTOR, 3_600_000)).toBe(0.083);
  });

  it("supports Session create/connect, keepAlive detached process polling, fs binary I/O, and live updateTtl renewal", async () => {
    const updateTtlMock = vi.fn(async () => ({}));
    const writeBinaryMock = vi.fn(async () => ({ message: "ok" }));
    const killProcessMock = vi.fn(async () => ({}));
    let procDone = false;

    const logsMock = vi.fn(async (_id: string, type?: string) => {
      if (type === "stderr") return procDone ? "err1\n" : "";
      return procDone ? "out1\nout2\n" : "out1\n";
    });
    const fakeSandbox = {
      metadata: { name: "kubik-bx-sess-1" },
      process: {
        exec: vi.fn(async (req: { name?: string; command?: string }) => {
          const cmd = req.command ?? "";
          if (cmd.includes("wc -c") && cmd.includes("NONREGULAR")) {
            return {
              name: req.name,
              exitCode: 0,
              stdout: "12\n",
              stderr: "",
              status: "completed",
            };
          }
          if (cmd.includes('echo "OUT $osz $ob64"')) {
            const outAll = Buffer.from(
              procDone ? "out1\nout2\n" : "out1\n",
              "utf8",
            );
            const errAll = Buffer.from(procDone ? "err1\n" : "", "utf8");
            const skipMatch = [...cmd.matchAll(/skip=(\d+)/g)].map((m) =>
              Number(m[1]),
            );
            const outSkip = skipMatch[0] ?? 0;
            const errSkip = skipMatch[1] ?? 0;
            const outSlice = outAll.subarray(outSkip).toString("base64");
            const errSlice = errAll.subarray(errSkip).toString("base64");
            return {
              name: req.name,
              exitCode: 0,
              stdout: `OUT ${outAll.length} ${outSlice}\nERR ${errAll.length} ${errSlice}\n`,
              stderr: "",
              status: "completed",
            };
          }
          return {
            name: req.name,
            pid: "4242",
            status: "running",
          };
        }),
        wait: vi.fn(),
        get: vi.fn(async () => ({
          status: procDone ? "completed" : "running",
          exitCode: procDone ? 0 : null,
        })),
        logs: logsMock,
        kill: killProcessMock,
      },
      fs: {
        writeBinary: writeBinaryMock,
        readBinary: vi.fn(async () => new Blob(["blaxel bytes"])),
      },
      delete: vi.fn(async () => ({})),
    };

    const mockSdk: BlaxelSdkLike = {
      initialize: vi.fn(),
      SandboxInstance: {
        create: vi.fn(async () => fakeSandbox),
        get: vi.fn(async () => fakeSandbox),
        updateTtl: updateTtlMock,
        delete: vi.fn(async () => ({})),
      },
    };

    const adapter = createBlaxelAdapter(async () => mockSdk);
    const created = await adapter.createSessionSandbox!(
      {
        sessionId: "sess_bx_1",
        ttlSeconds: 3600,
        maxTtlSeconds: 14400,
        attemptNumber: 1,
      },
      { blaxelApiKey: "bl_key", blaxelWorkspace: "ws_1" },
    );
    expect(created.nativeId).toBe("kubik-bx-sess-1");

    const connected = await adapter.connectSessionSandbox!("kubik-bx-sess-1", {
      blaxelApiKey: "bl_key",
      blaxelWorkspace: "ws_1",
    });

    await connected.writeFile("/app/bin.dat", new Uint8Array([1, 2, 3]));
    expect(writeBinaryMock).toHaveBeenCalledWith(
      "/app/bin.dat",
      new Uint8Array([1, 2, 3]),
    );
    const read = await connected.readFile("/app/bin.dat", 1024);
    expect(new TextDecoder().decode(read)).toBe("blaxel bytes");

    const detached = await connected.startDetached("npm run dev", {
      cmdId: "dev1",
    });
    const poll1 = await connected.pollDetached(detached.remoteCommandRef, {
      stdoutOffset: 0,
      stderrOffset: 0,
      maxBytes: 256 * 1024,
    });
    expect(poll1.status).toBe("running");
    expect(poll1.stdoutChunk).toBe("out1\n");

    procDone = true;
    const poll2 = await connected.pollDetached(detached.remoteCommandRef, {
      stdoutOffset: poll1.nextStdoutOffset,
      stderrOffset: poll1.nextStderrOffset,
      maxBytes: 256 * 1024,
    });
    expect(poll2.status).toBe("exited");
    expect(poll2.exitCode).toBe(0);
    expect(poll2.stdoutChunk).toBe("out2\n");
    expect(poll2.stderrChunk).toBe("err1\n");

    expect(logsMock).not.toHaveBeenCalled();
    await connected.killDetached(detached.remoteCommandRef);
    expect(killProcessMock).toHaveBeenCalledWith(
      detached.remoteCommandRef.split("::")[0],
    );

    const renewed = await connected.renewTtl(3600, Date.now() - 600_000);
    expect(renewed.providerRenewed).toBe(true);
    expect(updateTtlMock).toHaveBeenCalledWith(
      "kubik-bx-sess-1",
      expect.stringMatching(/^\d+s$/),
    );
  });
});

describe("Blaxel Custom Image Sessions", () => {
  const makeSdk = () => {
    const fakeSandbox = {
      metadata: { name: "kubik-bx-image" },
      process: {
        exec: vi.fn(async () => ({ status: "completed", exitCode: 0 })),
        wait: vi.fn(),
      },
      delete: vi.fn(async () => ({})),
    };
    const createMock = vi.fn(
      async (
        _config: Parameters<BlaxelSdkLike["SandboxInstance"]["create"]>[0],
      ) => fakeSandbox,
    );
    const sdk: BlaxelSdkLike = {
      initialize: vi.fn(),
      SandboxInstance: {
        create: createMock,
        delete: vi.fn(async () => ({})),
      },
    };
    return { createMock, sdk };
  };
  const creds = { blaxelApiKey: "bl_test", blaxelWorkspace: "ws-test" };
  const spec = {
    sessionId: "sess_image",
    ttlSeconds: 3600,
    maxTtlSeconds: 14400,
    attemptNumber: 1,
  };

  it("passes the requested image to SandboxInstance.create", async () => {
    const { createMock, sdk } = makeSdk();
    const adapter = createBlaxelAdapter(async () => sdk);

    await adapter.createSessionSandbox!(
      { ...spec, image: "oven/bun:1.2.21-debian" },
      creds,
    );

    expect(createMock.mock.calls.at(-1)?.[0].image).toBe(
      "oven/bun:1.2.21-debian",
    );
  });

  it("keeps the base image when no image is requested", async () => {
    const { createMock, sdk } = makeSdk();
    const adapter = createBlaxelAdapter(async () => sdk);

    await adapter.createSessionSandbox!(spec, creds);

    expect(createMock.mock.calls.at(-1)?.[0].image).toBe(
      "blaxel/base-image:latest",
    );
  });

  it("keeps a bad image error as setup when a size is requested", async () => {
    const sdk: BlaxelSdkLike = {
      initialize: vi.fn(),
      SandboxInstance: {
        create: vi.fn(async () => {
          throw Object.assign(
            new Error("image manifest not found (memory 4096)"),
            { status: 400 },
          );
        }),
        delete: vi.fn(async () => ({})),
      },
    };
    const adapter = createBlaxelAdapter(async () => sdk);

    await expect(
      adapter.createSessionSandbox!(
        {
          ...spec,
          image: "oven/bun:nope",
          size: {
            vcpu: 2,
            memoryGb: 4,
            hourlyUsd: 0.1656,
            probedAt: "2026-12-21",
          },
        },
        creds,
      ),
    ).rejects.toMatchObject({ failureClass: "setup", status: 400 });
  });
});

describe("Blaxel preview URLs", () => {
  const creds = { blaxelApiKey: "bl_key", blaxelWorkspace: "ws_1" };

  const makeHandle = async (
    expiry: Date | string | number = "2026-12-24T12:15:00.000Z",
  ) => {
    const tokenCreate = vi.fn(async (_expiresAt: Date) => ({
      value: "bl_preview_token_value",
      expiresAt: expiry,
    }));
    const signedPreview: BlaxelPreviewLike = {
      url: "https://kubik-p-8787.bl.run/app",
      tokens: { create: tokenCreate },
    };
    const publicPreview: BlaxelPreviewLike = {
      url: "https://kubik-pub-8787.bl.run/app",
      tokens: {
        create: vi.fn(async () => {
          throw new Error("public previews have no tokens");
        }),
      },
    };
    const createIfNotExists = vi.fn(async (preview: { public?: boolean }) =>
      preview.public ? publicPreview : signedPreview,
    );
    const fakeSandbox = {
      metadata: { name: "kubik-bx-preview-1" },
      process: {
        exec: vi.fn(async () => ({ status: "completed", exitCode: 0 })),
        wait: vi.fn(),
      },
      previews: { createIfNotExists },
      delete: vi.fn(async () => ({})),
    } satisfies BlaxelSandboxLike;
    const sdk: BlaxelSdkLike = {
      initialize: vi.fn(),
      SandboxInstance: {
        create: vi.fn(async () => fakeSandbox),
        get: vi.fn(async () => fakeSandbox),
        delete: vi.fn(async () => ({})),
      },
    };
    const adapter = createBlaxelAdapter(async () => sdk);
    const handle = await adapter.connectSessionSandbox!(
      "kubik-bx-preview-1",
      creds,
    );
    return { handle, createIfNotExists, tokenCreate };
  };

  it.each([
    { access: "signed", spec: { port: 8787, public: true } },
    { access: "signed", spec: { port: 3000, public: false } },
    { access: "public", spec: { port: 3000, public: true } },
    { access: "public", spec: { port: 8787, public: false } },
  ] as const)(
    "rejects a reused $access preview with spec $spec",
    async ({ access, spec }) => {
      const { handle, createIfNotExists, tokenCreate } = await makeHandle();
      createIfNotExists.mockResolvedValueOnce({
        url: "https://kubik-p-8787.bl.run/app",
        spec,
        tokens: { create: tokenCreate },
      });
      await expect(
        handle.getPreviewUrl!(8787, { access }),
      ).rejects.toMatchObject({
        code: "preview_unsupported",
        status: 422,
      });
      expect(tokenCreate).not.toHaveBeenCalled();
    },
  );

  it("auto and signed create a private named preview and append bl_preview_token with the exact expiry", async () => {
    const { handle, createIfNotExists, tokenCreate } = await makeHandle();
    const before = Date.now();
    const result = await handle.getPreviewUrl!(8787);
    expect(createIfNotExists).toHaveBeenCalledWith({
      port: 8787,
      name: "kubik-p-8787",
      public: false,
    });
    const requestedExpiry = tokenCreate.mock.calls[0]?.[0];
    expect(requestedExpiry).toBeInstanceOf(Date);
    expect(requestedExpiry.getTime()).toBeGreaterThanOrEqual(before + 900_000);
    expect(requestedExpiry.getTime()).toBeLessThanOrEqual(Date.now() + 900_000);
    expect(result).toEqual({
      url: "https://kubik-p-8787.bl.run/app?bl_preview_token=bl_preview_token_value",
      expiresAt: new Date("2026-12-24T12:15:00.000Z").getTime(),
      access: "signed",
      port: 8787,
    });

    await handle.getPreviewUrl!(8787, { access: "signed", ttlSeconds: 5 });
    expect(tokenCreate.mock.calls[1]?.[0].getTime()).toBeGreaterThanOrEqual(
      before + 60_000,
    );
    await handle.getPreviewUrl!(8787, { access: "signed", ttlSeconds: 9000 });
    expect(tokenCreate.mock.calls[2]?.[0].getTime()).toBeGreaterThanOrEqual(
      before + 3_600_000,
    );
  });

  it("parses the ISO 8601 expiry returned by Blaxel preview tokens", async () => {
    const { handle } = await makeHandle("2026-12-24T12:15:00.000Z");
    const result = await handle.getPreviewUrl!(8787);

    expect(result.expiresAt).toBe(Date.parse("2026-12-24T12:15:00.000Z"));
  });

  it.each([422, 501])(
    "maps upstream HTTP %i preview policy refusals to preview_unsupported",
    async (status) => {
      const createIfNotExists = vi.fn(async () => {
        throw Object.assign(new Error("Preview policy refused"), { status });
      });
      const fakeSandbox = {
        metadata: { name: "kubik-bx-policy" },
        process: {
          exec: vi.fn(async () => ({ status: "completed", exitCode: 0 })),
          wait: vi.fn(),
        },
        previews: { createIfNotExists },
        delete: vi.fn(async () => ({})),
      } satisfies BlaxelSandboxLike;
      const sdk: BlaxelSdkLike = {
        initialize: vi.fn(),
        SandboxInstance: {
          create: vi.fn(async () => fakeSandbox),
          get: vi.fn(async () => fakeSandbox),
          delete: vi.fn(async () => ({})),
        },
      };
      const handle = await createBlaxelAdapter(async () => sdk)
        .connectSessionSandbox!("kubik-bx-policy", creds);

      await expect(handle.getPreviewUrl!(8787)).rejects.toMatchObject({
        status: 422,
        code: "preview_unsupported",
      });
    },
  );

  it("checks Session expiry before creating a Blaxel preview", async () => {
    const { handle, createIfNotExists } = await makeHandle();

    await expect(
      handle.getPreviewUrl!(8787, { sessionExpiresAt: Date.now() - 1 }),
    ).rejects.toMatchObject({ status: 409, code: "session_expired" });
    expect(createIfNotExists).not.toHaveBeenCalled();
  });

  it("public creates a distinct public preview with no expiry", async () => {
    const { handle, createIfNotExists, tokenCreate } = await makeHandle();
    const result = await handle.getPreviewUrl!(8787, {
      access: "public",
      ttlSeconds: 9000,
    });
    expect(createIfNotExists).toHaveBeenCalledWith({
      port: 8787,
      name: "kubik-pub-8787",
      public: true,
    });
    expect(tokenCreate).not.toHaveBeenCalled();
    expect(result).toEqual({
      url: "https://kubik-pub-8787.bl.run/app",
      expiresAt: null,
      access: "public",
      port: 8787,
    });
  });

  it("reports preview_unsupported when the SDK preview API is unavailable", async () => {
    const fakeSandbox: BlaxelSandboxLike = {
      metadata: { name: "kubik-bx-no-preview" },
      process: {
        exec: vi.fn(async () => ({ status: "completed", exitCode: 0 })),
        wait: vi.fn(),
      },
      delete: vi.fn(async () => ({})),
    };
    const sdk: BlaxelSdkLike = {
      initialize: vi.fn(),
      SandboxInstance: {
        create: vi.fn(async () => fakeSandbox),
        get: vi.fn(async () => fakeSandbox),
        delete: vi.fn(async () => ({})),
      },
    };
    const handle = await createBlaxelAdapter(async () => sdk)
      .connectSessionSandbox!("kubik-bx-no-preview", creds);
    await expect(handle.getPreviewUrl!(8787)).rejects.toMatchObject({
      providerId: "blaxel",
      status: 422,
      code: "preview_unsupported",
    });
    await expect(handle.getPreviewUrl!(70000)).rejects.toMatchObject({
      providerId: "blaxel",
      status: 400,
    });
  });
});
