import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../_generated/server";
import { estimateRunCostUsd, ProviderAdapterError } from "./adapter";
import {
  BOXD_DESCRIPTOR,
  buildBoxdDetachedPollScript,
  buildBoxdDetachedStartScript,
  classifyBoxdError,
  createBoxdAdapter,
  parseBoxdDetachedPollOutput,
  type BoxdClientLike,
  type BoxdExecStreamLike,
} from "./boxd";

const mutableEnv = env as Record<string, string | undefined>;
const ORIGINAL_BOXD_KEY = mutableEnv.BOXD_API_KEY;
const ORIGINAL_BOXD_REGION = mutableEnv.BOXD_REGION;

afterEach(() => {
  if (ORIGINAL_BOXD_KEY === undefined) {
    delete mutableEnv.BOXD_API_KEY;
  } else {
    mutableEnv.BOXD_API_KEY = ORIGINAL_BOXD_KEY;
  }
  if (ORIGINAL_BOXD_REGION === undefined) {
    delete mutableEnv.BOXD_REGION;
  } else {
    mutableEnv.BOXD_REGION = ORIGINAL_BOXD_REGION;
  }
});

describe("Boxd adapter (Phase 2 Ticket 01)", () => {
  it("detects configured status from env or BYOK and isolates byokOnly", () => {
    delete mutableEnv.BOXD_API_KEY;
    const adapter = createBoxdAdapter();

    expect(adapter.configured()).toBe(false);
    expect(adapter.configured({ boxdApiKey: "bxd_user_123" })).toBe(true);

    mutableEnv.BOXD_API_KEY = "bxd_shared_123";
    expect(adapter.configured()).toBe(true);
    expect(adapter.configured({ byokOnly: true })).toBe(false);
    expect(
      adapter.configured({ byokOnly: true, boxdApiKey: "bxd_user_123" }),
    ).toBe(true);
  });

  it("creates isolated machines with deleteAfter, awaits waitUntilReady, and deletes immediately on readiness failure", async () => {
    const deleteMock = vi.fn(async () => {});
    const closeClientMock = vi.fn(async () => {});
    const createMock = vi.fn(async () => ({
      id: "vm_boxd_1",
      name: "kubik-1",
    }));
    const waitMock = vi.fn(async () => {
      throw Object.assign(new Error("readiness timed out"), {
        grpcCode: 4,
      });
    });

    const failingClient: BoxdClientLike = {
      machines: {
        create: createMock,
        waitUntilReady: waitMock,
        exec: vi.fn(),
        delete: deleteMock,
      },
      close: closeClientMock,
    };

    const adapter = createBoxdAdapter(async () => failingClient);

    await expect(
      adapter.create(
        { runId: "run_boxd_fail", attemptNumber: 1, timeoutSeconds: 30 },
        { boxdApiKey: "bxd_test", boxdRegion: "fra" },
      ),
    ).rejects.toMatchObject({
      providerId: "boxd",
      failureClass: "infra",
      status: 408,
    });

    expect(createMock).toHaveBeenCalledWith({
      name: expect.stringMatching(/^kubik-/),
      config: { vcpu: 2, memory: "8G", ssh: false },
      isolated: true,
      deleteAfter: 90,
      labels: { "kubik-run": "run_boxd_fail", "kubik-attempt": "1" },
    });
    expect(waitMock).toHaveBeenCalledWith("vm_boxd_1", { timeout: 30_000 });
    expect(deleteMock).toHaveBeenCalledWith("vm_boxd_1");
    expect(closeClientMock).toHaveBeenCalledTimes(1);
  });

  it("maps each size entry to Boxd config for Run and Session creates", async () => {
    const sizes = [
      {
        vcpu: 1,
        memoryGb: 4,
        hourlyUsd: 0.103,
        probedAt: "2026-12-21",
      },
      {
        vcpu: 2,
        memoryGb: 8,
        hourlyUsd: 0.206,
        probedAt: "2026-12-21",
      },
      {
        vcpu: 4,
        memoryGb: 16,
        hourlyUsd: 0.412,
        probedAt: "2026-12-21",
      },
      {
        vcpu: 8,
        memoryGb: 32,
        hourlyUsd: 0.824,
        probedAt: "2026-12-21",
      },
    ];
    const createCalls: Array<
      Parameters<BoxdClientLike["machines"]["create"]>[0]
    > = [];
    const client: BoxdClientLike = {
      machines: {
        create: vi.fn(async (params) => {
          createCalls.push(params);
          return { id: "vm_boxd_sized" };
        }),
        waitUntilReady: vi.fn(async () => ({})),
        exec: vi.fn(async () => ({
          stdout: "",
          stderr: "",
          exitCode: 0,
          success: true,
        })),
        delete: vi.fn(async () => {}),
      },
      close: vi.fn(async () => {}),
    };
    const adapter = createBoxdAdapter(async () => client);
    const creds = { boxdApiKey: "bxd_test" };

    for (const size of sizes) {
      await adapter.create(
        { runId: "run_sized", attemptNumber: 1, timeoutSeconds: 30, size },
        creds,
      );
      expect(createCalls.at(-1)?.config).toEqual({
        vcpu: size.vcpu,
        memory: `${size.memoryGb}G`,
        ssh: false,
      });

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
      expect(createCalls.at(-1)?.config).toEqual({
        vcpu: size.vcpu,
        memory: `${size.memoryGb}G`,
        ssh: false,
      });
    }

    await adapter.create(
      { runId: "run_default", attemptNumber: 1, timeoutSeconds: 30 },
      creds,
    );
    expect(createCalls.at(-1)?.config).toEqual({
      vcpu: 2,
      memory: "8G",
      ssh: false,
    });
    await adapter.createSessionSandbox!(
      {
        sessionId: "sess_default",
        ttlSeconds: 3600,
        maxTtlSeconds: 14400,
        attemptNumber: 1,
      },
      creds,
    );
    expect(createCalls.at(-1)?.config).toEqual({
      vcpu: 2,
      memory: "8G",
      ssh: false,
    });
  });

  it("classifies a create-time size rejection as infra for Run and Session", async () => {
    const createMock = vi.fn(async () => {
      throw Object.assign(new Error("resource capacity exceeded"), {
        httpStatus: 400,
      });
    });
    const client: BoxdClientLike = {
      machines: {
        create: createMock,
        waitUntilReady: vi.fn(async () => ({})),
        exec: vi.fn(),
        delete: vi.fn(async () => {}),
      },
      close: vi.fn(async () => {}),
    };
    const adapter = createBoxdAdapter(async () => client);
    const size = {
      vcpu: 2,
      memoryGb: 8,
      hourlyUsd: 0.206,
      probedAt: "2026-12-21",
    };
    const creds = { boxdApiKey: "bxd_test" };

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

  it("streams UTF-8-safe separated stdout and stderr via streamExec with closeStdin: true", async () => {
    const rocketBytes = new TextEncoder().encode("🚀 ok\n");
    const splitA = rocketBytes.slice(0, 2);
    const splitB = rocketBytes.slice(2);
    const streamCloseMock = vi.fn();

    const stream: BoxdExecStreamLike = {
      stdout: (async function* () {
        yield splitA;
        yield splitB;
      })(),
      stderr: (async function* () {
        yield new TextEncoder().encode("warn line\n");
      })(),
      wait: vi.fn(async () => 4),
      close: streamCloseMock,
    };

    const streamExecMock = vi.fn(() => stream);
    const deleteMock = vi.fn(async () => {});
    const closeMock = vi.fn(async () => {});

    const client: BoxdClientLike = {
      machines: {
        create: vi.fn(async () => ({ id: "vm_stream_1" })),
        waitUntilReady: vi.fn(async () => ({})),
        exec: vi.fn(),
        streamExec: streamExecMock,
        delete: deleteMock,
      },
      close: closeMock,
    };

    const adapter = createBoxdAdapter(async () => client);
    const handle = await adapter.create(
      { runId: "run_stream_1", attemptNumber: 1, timeoutSeconds: 30 },
      { boxdApiKey: "bxd_test" },
    );

    const out: string[] = [];
    const err: string[] = [];
    const res = await handle.exec("echo rocket && echo warn >&2 && exit 4", {
      timeoutSeconds: 30,
      onStdout: (c) => out.push(c),
      onStderr: (c) => err.push(c),
    });

    expect(streamExecMock).toHaveBeenCalledWith("vm_stream_1", {
      command: "echo rocket && echo warn >&2 && exit 4",
      closeStdin: true,
    });
    expect(res.exitCode).toBe(4);
    expect(res.stdout).toBe("🚀 ok\n");
    expect(res.stderr).toBe("warn line\n");
    expect(out.join("")).toBe("🚀 ok\n");
    expect(err.join("")).toBe("warn line\n");
    expect(streamCloseMock).not.toHaveBeenCalled();

    await handle.kill();
    expect(deleteMock).toHaveBeenCalledWith("vm_stream_1");
    expect(closeMock).toHaveBeenCalledTimes(1);
  });

  it("closes streamExec on timeout and supports unary exec fallback in milliseconds", async () => {
    const streamCloseMock = vi.fn();
    const neverEndingStream: BoxdExecStreamLike = {
      stdout: (async function* () {
        await new Promise(() => {});
        yield new Uint8Array();
      })(),
      stderr: (async function* () {
        yield* [] as Uint8Array[];
      })(),
      wait: () => new Promise<number>(() => {}),
      close: streamCloseMock,
    };

    const unaryExecMock = vi.fn(async () => ({
      stdout: "unary out\n",
      stderr: "unary err\n",
      exitCode: 0,
      success: true,
    }));

    const client: BoxdClientLike = {
      machines: {
        create: vi.fn(async () => ({ id: "vm_fallback_1" })),
        waitUntilReady: vi.fn(async () => ({})),
        exec: unaryExecMock,
        streamExec: () => neverEndingStream,
        delete: vi.fn(async () => {}),
      },
    };

    const adapter = createBoxdAdapter(async () => client);
    const handle = await adapter.create(
      { runId: "run_to", attemptNumber: 1, timeoutSeconds: 30 },
      { boxdApiKey: "bxd_test" },
    );

    await expect(
      handle.exec("sleep 10", { timeoutSeconds: 0.05, onStdout: () => {} }),
    ).rejects.toMatchObject({
      providerId: "boxd",
      failureClass: "command",
      status: 408,
    });
    expect(streamCloseMock).toHaveBeenCalledTimes(1);

    const unaryRes = await handle.exec("echo unary", { timeoutSeconds: 12 });
    expect(unaryExecMock).toHaveBeenCalledWith("vm_fallback_1", {
      command: "echo unary",
      timeout: 12_000,
    });
    expect(unaryRes.stdout).toBe("unary out\n");
    expect(unaryRes.stderr).toBe("unary err\n");
  });

  it("classifies Boxd gRPC and HTTP errors accurately and handles NOT_FOUND idempotently on killByRef", async () => {
    for (const err of [
      Object.assign(new Error("bad creds"), {
        name: "AuthenticationError",
        grpcCode: 16,
      }),
      Object.assign(new Error("denied"), {
        name: "PermissionDeniedError",
        grpcCode: 7,
      }),
      Object.assign(new Error("missing"), {
        name: "NotFoundError",
        grpcCode: 5,
      }),
      Object.assign(new Error("invalid arg"), { grpcCode: 3 }),
      Object.assign(new Error("precondition"), { grpcCode: 9 }),
    ]) {
      expect(classifyBoxdError(err)).toBeInstanceOf(ProviderAdapterError);
      expect(classifyBoxdError(err).failureClass).toBe("setup");
    }

    for (const err of [
      Object.assign(new Error("deadline"), { grpcCode: 4 }),
      Object.assign(new Error("quota"), { grpcCode: 8 }),
      Object.assign(new Error("unavailable"), { grpcCode: 14 }),
      Object.assign(new Error("conn"), { name: "APIConnectionError" }),
      Object.assign(new Error("http 503"), { httpStatus: 503 }),
    ]) {
      expect(classifyBoxdError(err).failureClass).toBe("infra");
    }

    let mode: "not_found" | "unavailable" = "not_found";
    const closeMock = vi.fn(async () => {});
    const adapter = createBoxdAdapter(async () => ({
      machines: {
        create: vi.fn(),
        waitUntilReady: vi.fn(),
        exec: vi.fn(),
        delete: vi.fn(async () => {
          if (mode === "not_found") {
            throw Object.assign(new Error("not found"), {
              name: "NotFoundError",
              grpcCode: 5,
            });
          }
          throw Object.assign(new Error("cluster unavailable"), {
            grpcCode: 14,
          });
        }),
      },
      close: closeMock,
    }));

    await expect(
      adapter.killByRef("vm_missing", { boxdApiKey: "bxd_test" }),
    ).resolves.toBeUndefined();

    mode = "unavailable";
    await expect(
      adapter.killByRef("vm_down", { boxdApiKey: "bxd_test" }),
    ).rejects.toMatchObject({
      providerId: "boxd",
      failureClass: "infra",
      status: 503,
    });
    expect(closeMock).toHaveBeenCalledTimes(2);
  });

  it("exposes conservative active-cpu pricing ($0.206/hr for 2 vCPU / 8 GiB)", () => {
    expect(BOXD_DESCRIPTOR.pricing.billingModel).toBe("active-cpu");
    expect(BOXD_DESCRIPTOR.pricing.hourlyUsd).toBe(0.206);
    expect(estimateRunCostUsd(BOXD_DESCRIPTOR, 3_600_000)).toBe(0.206);
  });

  it("builds Boxd setsid guest wrapper scripts, parses separated stdout/stderr with UTF-8 split safety, renews deleteAfter, and settles costMicro", async () => {
    const startScript = buildBoxdDetachedStartScript(
      "/tmp/.kubik-jobs/cmd_1",
      "echo 'hi' >&2",
      "/workspace",
    );
    expect(startScript).toContain("setsid -f bash");
    expect(startScript).toContain("/tmp/.kubik-jobs/cmd_1");

    const pollScript = buildBoxdDetachedPollScript(
      "/tmp/.kubik-jobs/cmd_1",
      0,
      0,
      256 * 1024,
    );
    expect(pollScript).toContain("STATUS");
    expect(pollScript).toContain("ERR ");
    expect(pollScript).toContain("base64 2>/dev/null | tr -d");
    expect(pollScript).not.toContain("base64 -w0");

    const emojiBytes = new TextEncoder().encode("✨\n");
    const splitPrefix = emojiBytes.slice(0, 2); // Split UTF-8 3-byte char
    const parsedPartial = parseBoxdDetachedPollOutput(
      [
        "STATUS running",
        `OUT ${emojiBytes.length} ${Buffer.from(splitPrefix).toString("base64")}`,
        `ERR 5 ${Buffer.from("warn\n").toString("base64")}`,
      ].join("\n"),
      0,
      0,
    );
    expect(parsedPartial.status).toBe("running");
    expect(parsedPartial.stdoutChunk).toBe("");
    expect(parsedPartial.nextStdoutOffset).toBe(0);
    expect(parsedPartial.stderrChunk).toBe("warn\n");
    expect(parsedPartial.nextStderrOffset).toBe(5);

    const parsedFinal = parseBoxdDetachedPollOutput(
      [
        "STATUS exited 7",
        `OUT ${emojiBytes.length} ${Buffer.from(emojiBytes).toString("base64")}`,
        `ERR 5 `,
      ].join("\n"),
      0,
      5,
    );
    expect(parsedFinal.status).toBe("exited");
    expect(parsedFinal.exitCode).toBe(7);
    expect(parsedFinal.stdoutChunk).toBe("✨\n");
    expect(parsedFinal.stderrChunk).toBe("");

    const setDeleteAfterMock = vi.fn(async () => new Date());
    const closeMock = vi.fn(async () => {});
    const fsWriteMock = vi.fn(async () => ({}));
    const client: BoxdClientLike = {
      machines: {
        create: vi.fn(async () => ({ id: "vm_bx_sess_1" })),
        waitUntilReady: vi.fn(async () => ({})),
        exec: vi.fn(async () => ({
          stdout: "9001\n",
          stderr: "",
          exitCode: 0,
          success: true,
        })),
        setDeleteAfter: setDeleteAfterMock,
        usage: vi.fn(async () => ({
          costMicro: 45_250,
          currency: "usd",
          complete: true,
          seconds: { running: 900 },
        })),
        fs: {
          write: fsWriteMock,
          read: vi.fn(async () => new TextEncoder().encode("boxd file")),
        },
        delete: vi.fn(async () => {}),
      },
      close: closeMock,
    };

    const adapter = createBoxdAdapter(async () => client);
    const handle = await adapter.createSessionSandbox!(
      {
        sessionId: "sess_boxd_1",
        ttlSeconds: 3600,
        maxTtlSeconds: 14400,
        attemptNumber: 1,
      },
      { boxdApiKey: "bxd_test" },
    );
    await handle.writeFile(
      "/workspace/test.txt",
      new TextEncoder().encode("123"),
    );
    expect(fsWriteMock).toHaveBeenCalledTimes(1);

    const renewed = await handle.renewTtl(7200);
    expect(renewed.providerRenewed).toBe(true);
    expect(setDeleteAfterMock).toHaveBeenCalledWith("vm_bx_sess_1", 7320);

    await handle.dispose?.();
    const usage = await adapter.getUsageByRef!("vm_bx_sess_1", {
      boxdApiKey: "bxd_test",
    });
    expect(usage).toEqual({
      costUsd: 0.04525,
      exact: true,
      runningSeconds: 900,
      currency: "usd",
    });
  });

  it("rejects oversized remote files and archives via wc -c pre-check before buffering via machines.fs.read", async () => {
    const fsReadSpy = vi.fn(async () => new Uint8Array([1, 2, 3]));
    const oversizedBytes = String(30 * 1024 * 1024) + "\n";

    const client: BoxdClientLike = {
      machines: {
        create: vi.fn(async () => ({ id: "vm_bx_precheck_1" })),
        waitUntilReady: vi.fn(async () => ({})),
        exec: vi.fn(async () => ({
          stdout: oversizedBytes,
          stderr: "",
          exitCode: 0,
          success: true,
        })),
        fs: {
          write: vi.fn(async () => ({})),
          read: fsReadSpy,
        },
        delete: vi.fn(async () => {}),
      },
      close: vi.fn(async () => {}),
    };

    const adapter = createBoxdAdapter(async () => client);
    const handle = await adapter.createSessionSandbox!(
      {
        sessionId: "sess_boxd_precheck",
        ttlSeconds: 3600,
        maxTtlSeconds: 14400,
        attemptNumber: 1,
      },
      { boxdApiKey: "bxd_test" },
    );

    await expect(
      handle.readFile("/workspace/huge.bin", 25 * 1024 * 1024),
    ).rejects.toMatchObject({
      providerId: "boxd",
      failureClass: "setup",
      status: 413,
    });
    await expect(
      handle.downloadArchive("/workspace/huge-dir", 25 * 1024 * 1024),
    ).rejects.toMatchObject({
      providerId: "boxd",
      failureClass: "setup",
      status: 413,
    });
    expect(fsReadSpy).not.toHaveBeenCalled();
  });
});

describe("Boxd Custom Image Sessions", () => {
  const makeClient = () => {
    const createCalls: Array<
      Parameters<BoxdClientLike["machines"]["create"]>[0]
    > = [];
    const waitMock = vi.fn(
      async (_id: string, _params?: { timeout?: number }) => ({}),
    );
    const client: BoxdClientLike = {
      machines: {
        create: vi.fn(async (params) => {
          createCalls.push(params);
          return { id: "vm_boxd_image" };
        }),
        waitUntilReady: waitMock,
        exec: vi.fn(),
        delete: vi.fn(async () => {}),
      },
      close: vi.fn(async () => {}),
    };
    return { client, createCalls, waitMock };
  };
  const creds = { boxdApiKey: "bxd_test" };
  const spec = {
    sessionId: "sess_image",
    ttlSeconds: 3600,
    maxTtlSeconds: 14400,
    attemptNumber: 1,
  };

  it("passes the image and waits up to 5 minutes for readiness", async () => {
    const { client, createCalls, waitMock } = makeClient();
    const adapter = createBoxdAdapter(async () => client);

    await adapter.createSessionSandbox!(
      { ...spec, image: "oven/bun:1.2.21-debian" },
      creds,
    );

    expect(createCalls.at(-1)?.image).toBe("oven/bun:1.2.21-debian");
    expect(waitMock.mock.calls.at(-1)?.[1]).toMatchObject({ timeout: 300_000 });
  });

  it("uses the remaining create budget as the readiness timeout", async () => {
    const { client, waitMock } = makeClient();
    const adapter = createBoxdAdapter(async () => client);

    await adapter.createSessionSandbox!(
      { ...spec, image: "oven/bun:1.2.21-debian", createTimeoutMs: 120_000 },
      creds,
    );

    expect(waitMock.mock.calls.at(-1)?.[1]).toMatchObject({ timeout: 120_000 });
  });

  it("deletes the machine and skips waitUntilReady when the boot was aborted during create", async () => {
    const { client, waitMock } = makeClient();
    const controller = new AbortController();
    const deleteMock = vi.fn(async () => {});
    const closeMock = vi.fn(async () => {});
    client.machines.delete = deleteMock;
    client.close = closeMock;
    client.machines.create = vi.fn(async () => {
      controller.abort();
      return { id: "vm_boxd_image" };
    });
    const adapter = createBoxdAdapter(async () => client);

    await expect(
      adapter.createSessionSandbox!(
        { ...spec, image: "oven/bun:1.2.21-debian", signal: controller.signal },
        creds,
      ),
    ).rejects.toMatchObject({
      failureClass: "infra",
      status: 499,
      message: "Session boot cancelled on Boxd",
    });

    expect(waitMock).not.toHaveBeenCalled();
    expect(deleteMock).toHaveBeenCalledWith("vm_boxd_image");
    expect(closeMock).toHaveBeenCalled();
  });
  it("omits the image and keeps the 90 s readiness cap when no image is requested", async () => {
    const { client, createCalls, waitMock } = makeClient();
    const adapter = createBoxdAdapter(async () => client);

    await adapter.createSessionSandbox!(spec, creds);

    expect(createCalls.at(-1)).not.toHaveProperty("image");
    expect(waitMock.mock.calls.at(-1)?.[1]).toMatchObject({ timeout: 90_000 });
  });

  it("keeps a bad image error as setup when a size is requested", async () => {
    const { client } = makeClient();
    client.machines.create = vi.fn(async () => {
      throw Object.assign(new Error("image pull failed: no such memory"), {
        httpStatus: 400,
      });
    });
    const adapter = createBoxdAdapter(async () => client);

    await expect(
      adapter.createSessionSandbox!(
        {
          ...spec,
          image: "oven/bun:nope",
          size: {
            vcpu: 2,
            memoryGb: 8,
            hourlyUsd: 0.206,
            probedAt: "2026-12-21",
          },
        },
        creds,
      ),
    ).rejects.toMatchObject({ failureClass: "setup", status: 400 });
  });
});

describe("Boxd preview URLs", () => {
  const creds = { boxdApiKey: "bxd_test" };

  interface ProxyFixture {
    name: string | null;
    machineId: string;
    machineName: string;
    domain: string;
    port: number;
    portMode: "locked" | "auto";
    isDefault: boolean;
    auth: boolean;
    authSetting: "on" | "off" | "inherit";
  }

  const makeHandle = async (initial: ProxyFixture[] = []) => {
    const proxies: ProxyFixture[] = initial.map((proxy) => ({ ...proxy }));
    const list = vi.fn(async () => proxies.map((proxy) => ({ ...proxy })));
    const create = vi.fn(
      async (machine: string, name: string, port: number) => {
        proxies.push({
          name,
          machineId: machine,
          machineName: machine,
          domain: `${name}.vm.boxd.sh`,
          port,
          portMode: "locked",
          isDefault: false,
          auth: false,
          authSetting: "off",
        });
        return {
          name,
          port,
          auth: false,
          authSetting: "off" as const,
        };
      },
    );
    const setPort = vi.fn(
      async (_machine: string, port: number, params?: { name?: string }) => {
        const target = proxies.find((proxy) => proxy.name === params?.name);
        if (target) {
          target.port = port;
          target.portMode = "locked";
        }
      },
    );
    const setAuth = vi.fn(
      async (
        _machine: string,
        auth: "on" | "off" | "inherit",
        params?: { name?: string },
      ) => {
        const target = proxies.find((proxy) => proxy.name === params?.name);
        if (target) {
          target.authSetting = auth;
          target.auth = auth === "on";
        }
      },
    );
    const client: BoxdClientLike = {
      machines: {
        create: vi.fn(async () => ({ id: "vm_boxd_preview" })),
        waitUntilReady: vi.fn(async () => ({})),
        exec: vi.fn(async () => ({
          stdout: "",
          stderr: "",
          exitCode: 0,
          success: true,
        })),
        delete: vi.fn(async () => {}),
        proxies: { create, list, setPort, setAuth },
      },
      close: vi.fn(async () => {}),
    };
    const adapter = createBoxdAdapter(async () => client);
    const handle = await adapter.connectSessionSandbox!(
      "vm_boxd_preview",
      creds,
    );
    return { handle, list, create, setPort, setAuth };
  };

  it.each([false, true])(
    "stops before writing when the first proxy list is aborted (proxy exists: %s)",
    async (existing) => {
      const { handle, list, create, setPort, setAuth } = await makeHandle();
      let completeList!: (proxies: ProxyFixture[]) => void;
      list.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            completeList = resolve;
          }),
      );
      const controller = new AbortController();
      const result = handle.getPreviewUrl!(8787, { signal: controller.signal });
      expect(list).toHaveBeenCalledTimes(1);
      controller.abort();
      completeList(
        existing
          ? [
              {
                name: "kubik-p-8787",
                machineId: "vm_boxd_preview",
                machineName: "vm_boxd_preview",
                domain: "kubik-p-8787.vm.boxd.sh",
                port: 3000,
                portMode: "auto",
                isDefault: false,
                auth: true,
                authSetting: "on",
              },
            ]
          : [],
      );
      await expect(result).rejects.toMatchObject({ name: "AbortError" });
      expect(list).toHaveBeenCalledTimes(1);
      expect(create).not.toHaveBeenCalled();
      expect(setPort).not.toHaveBeenCalled();
      expect(setAuth).not.toHaveBeenCalled();
    },
  );

  it("auto and public create an auth-off named proxy and resolve its domain", async () => {
    const { handle, list, create } = await makeHandle();
    const auto = await handle.getPreviewUrl!(8787);
    expect(list).toHaveBeenCalledTimes(2);
    expect(create).toHaveBeenCalledWith(
      "vm_boxd_preview",
      "kubik-p-8787",
      8787,
      { auth: "off" },
    );
    expect(auto).toEqual({
      url: "https://kubik-p-8787.vm.boxd.sh",
      expiresAt: null,
      access: "public",
      port: 8787,
    });

    await handle.getPreviewUrl!(8787, { access: "public", ttlSeconds: 9999 });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it.each([
    "http://preview.example.test",
    "javascript:void(0)",
    "https://[invalid",
  ])("rejects invalid Preview URL domain %s", async (domain) => {
    const { handle } = await makeHandle([
      {
        name: "kubik-p-8787",
        machineId: "vm_boxd_preview",
        machineName: "vm_boxd_preview",
        domain,
        port: 8787,
        portMode: "locked",
        isDefault: false,
        auth: false,
        authSetting: "off",
      },
    ]);
    await expect(handle.getPreviewUrl!(8787)).rejects.toMatchObject({
      name: "ProviderAdapterError",
      providerId: "boxd",
      status: 502,
      failureClass: "infra",
      message: 'Provider "boxd" did not return a valid HTTPS preview URL',
    });
  });

  it("reuses an existing proxy and updates its port and auth setting", async () => {
    const { handle, create, setPort, setAuth } = await makeHandle([
      {
        name: "kubik-p-8787",
        machineId: "vm_boxd_preview",
        machineName: "vm_boxd_preview",
        domain: "kubik-p-8787.vm.boxd.sh",
        port: 3000,
        portMode: "auto",
        isDefault: false,
        auth: true,
        authSetting: "inherit",
      },
    ]);
    const result = await handle.getPreviewUrl!(8787);
    expect(create).not.toHaveBeenCalled();
    expect(setPort).toHaveBeenCalledWith("vm_boxd_preview", 8787, {
      name: "kubik-p-8787",
    });
    expect(setAuth).toHaveBeenCalledWith("vm_boxd_preview", "off", {
      name: "kubik-p-8787",
    });
    expect(result.url).toBe("https://kubik-p-8787.vm.boxd.sh");
  });

  it("treats an already-existing proxy conflict on create as idempotent", async () => {
    const { handle, create } = await makeHandle();
    const originalCreate = create.getMockImplementation();
    create.mockImplementationOnce(async (machine, name, port) => {
      await originalCreate!(machine, name, port);
      throw Object.assign(new Error("proxy already exists"), { grpcCode: 6 });
    });
    const result = await handle.getPreviewUrl!(8787);
    expect(result.url).toBe("https://kubik-p-8787.vm.boxd.sh");
  });

  it("fails closed for signed access and reports preview_unsupported without proxies", async () => {
    const { handle, create } = await makeHandle();
    await expect(
      handle.getPreviewUrl!(8787, { access: "signed" }),
    ).rejects.toMatchObject({
      providerId: "boxd",
      status: 422,
      code: "preview_unsupported",
    });
    expect(create).not.toHaveBeenCalled();
    await expect(handle.getPreviewUrl!(0)).rejects.toMatchObject({
      providerId: "boxd",
      status: 400,
    });

    const noProxyClient: BoxdClientLike = {
      machines: {
        create: vi.fn(async () => ({ id: "vm_boxd_no_proxy" })),
        waitUntilReady: vi.fn(async () => ({})),
        exec: vi.fn(async () => ({
          stdout: "",
          stderr: "",
          exitCode: 0,
          success: true,
        })),
        delete: vi.fn(async () => {}),
      },
      close: vi.fn(async () => {}),
    };
    const noProxyHandle = await createBoxdAdapter(async () => noProxyClient)
      .connectSessionSandbox!("vm_boxd_no_proxy", creds);
    await expect(noProxyHandle.getPreviewUrl!(8787)).rejects.toMatchObject({
      providerId: "boxd",
      status: 422,
      code: "preview_unsupported",
    });
  });
});
