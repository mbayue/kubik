import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../_generated/server";
import { estimateRunCostUsd, ProviderAdapterError } from "./adapter";
import {
  classifyInstaboxError,
  computeInstaboxUsageUsd,
  createInstaboxAdapter,
  INSTABOX_DESCRIPTOR,
  parseInstaboxPollOutput,
  type InstaboxClientLike,
  type InstaboxCreateMachinePayload,
  type InstaboxSandboxLike,
} from "./instabox";

const mutableEnv = env as Record<string, string | undefined>;
const ORIGINAL_INSTABOX_KEY = mutableEnv.INSTABOX_API_KEY;

afterEach(() => {
  if (ORIGINAL_INSTABOX_KEY === undefined) {
    delete mutableEnv.INSTABOX_API_KEY;
  } else {
    mutableEnv.INSTABOX_API_KEY = ORIGINAL_INSTABOX_KEY;
  }
});

describe("InstaBox adapter (Phase 2 Ticket 01)", () => {
  it("detects configured status from env or BYOK credentials and isolates byokOnly", () => {
    delete mutableEnv.INSTABOX_API_KEY;
    const adapter = createInstaboxAdapter();

    expect(adapter.configured()).toBe(false);
    expect(adapter.configured({ instaboxApiKey: "ibk_user_123" })).toBe(true);

    mutableEnv.INSTABOX_API_KEY = "ibk_shared_123";
    expect(adapter.configured()).toBe(true);
    expect(adapter.configured({ byokOnly: true })).toBe(false);
    expect(
      adapter.configured({ byokOnly: true, instaboxApiKey: "ibk_user_123" }),
    ).toBe(true);
  });

  it("creates hardened machines (vault: false, secrets: [], envSecrets: [], deleteAfterSeconds) without disallowed spec/retired options", async () => {
    let capturedPayload: InstaboxCreateMachinePayload | undefined;
    const sandboxKill = vi.fn(async () => true);

    const fakeSandbox: InstaboxSandboxLike = {
      sandboxId: "m_instabox_1",
      commands: {
        run: vi.fn(async (_cmd, opts) => {
          opts?.onStdout?.("hello instabox\n");
          opts?.onStderr?.("stderr notice\n");
          return {
            stdout: "hello instabox\n",
            stderr: "stderr notice\n",
            exitCode: 0,
            timedOut: false,
          };
        }),
      },
      kill: sandboxKill,
    };

    const mockClient: InstaboxClientLike = {
      createMachine: vi.fn(async (payload) => {
        capturedPayload = payload;
        return {
          id: "op_1",
          machineId: "m_instabox_1",
          state: "running" as const,
        };
      }),
      getOperation: vi.fn(async () => ({
        id: "op_1",
        machineId: "m_instabox_1",
        state: "succeeded" as const,
      })),
      connectSandbox: vi.fn(async () => fakeSandbox),
      createSandboxFallback: vi.fn(),
      killById: vi.fn(async () => true),
    };

    const adapter = createInstaboxAdapter(async () => mockClient);
    const handle = await adapter.create(
      { runId: "run_instabox_1", attemptNumber: 1, timeoutSeconds: 45 },
      { instaboxApiKey: "ibk_byok" },
    );

    expect(handle.nativeId).toBe("m_instabox_1");
    expect(capturedPayload).toBeDefined();
    expect(capturedPayload?.vault).toBe(false);
    expect(capturedPayload?.secrets).toEqual([]);
    expect(capturedPayload?.envSecrets).toEqual([]);
    expect(capturedPayload?.deleteAfterSeconds).toBe(105);
    expect(capturedPayload?.archiveSeconds).toBe(105);
    expect(capturedPayload?.templateId).toBe("agent-browser");

    const raw = capturedPayload as unknown as Record<string, unknown>;
    expect(raw.vcpus).toBeUndefined();
    expect(raw.memMiB).toBeUndefined();
    expect(raw.diskGiB).toBeUndefined();
    expect(raw.rootDiskGiB).toBeUndefined();
    expect(raw.timeoutMs).toBeUndefined();
    expect(raw.onTimeout).toBeUndefined();

    const out: string[] = [];
    const err: string[] = [];
    const res = await handle.exec("echo hello && echo stderr >&2", {
      timeoutSeconds: 30,
      onStdout: (c) => out.push(c),
      onStderr: (c) => err.push(c),
    });

    expect(res.exitCode).toBe(0);
    expect(out).toEqual(["hello instabox\n"]);
    expect(err).toEqual(["stderr notice\n"]);

    await handle.kill();
    expect(sandboxKill).toHaveBeenCalledTimes(1);
  });

  it("keeps InstaBox's fixed resources when Run or Session receives a size entry", async () => {
    const sizes = [
      {
        vcpu: 4,
        memoryGb: 8,
        hourlyUsd: 0.034,
        probedAt: "2026-12-21",
      },
      {
        vcpu: 4,
        memoryGb: 8,
        hourlyUsd: 0.034,
        probedAt: "2026-12-21",
      },
      {
        vcpu: 4,
        memoryGb: 8,
        hourlyUsd: 0.034,
        probedAt: "2026-12-21",
      },
    ];
    const sandbox: InstaboxSandboxLike = {
      sandboxId: "m_instabox_sized",
      commands: {
        run: vi.fn(async () => ({
          stdout: "",
          stderr: "",
          exitCode: 0,
          timedOut: false,
        })),
      },
      kill: vi.fn(async () => true),
    };
    const createMachineMock = vi.fn(
      async (_payload: InstaboxCreateMachinePayload) => ({
        id: "op_sized",
        machineId: "m_instabox_sized",
        state: "succeeded" as const,
      }),
    );
    const client: InstaboxClientLike = {
      createMachine: createMachineMock,
      getOperation: vi.fn(async () => ({
        id: "op_sized",
        machineId: "m_instabox_sized",
        state: "succeeded" as const,
      })),
      connectSandbox: vi.fn(async () => sandbox),
      createSandboxFallback: vi.fn(),
      killById: vi.fn(async () => true),
    };
    const adapter = createInstaboxAdapter(async () => client);
    const creds = { instaboxApiKey: "ibk_test" };

    for (const size of sizes) {
      await adapter.create(
        { runId: "run_sized", attemptNumber: 1, timeoutSeconds: 30, size },
        creds,
      );
      expect(createMachineMock.mock.calls.at(-1)?.[0]).not.toHaveProperty(
        "size",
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
      expect(createMachineMock.mock.calls.at(-1)?.[0]).not.toHaveProperty(
        "size",
      );
    }

    await adapter.create(
      { runId: "run_default", attemptNumber: 1, timeoutSeconds: 30 },
      creds,
    );
    expect(createMachineMock.mock.calls.at(-1)?.[0]).not.toHaveProperty("size");
    await adapter.createSessionSandbox!(
      {
        sessionId: "sess_default",
        ttlSeconds: 3600,
        maxTtlSeconds: 14400,
        attemptNumber: 1,
      },
      creds,
    );
    expect(createMachineMock.mock.calls.at(-1)?.[0]).not.toHaveProperty("size");
  });

  it("keeps create errors unchanged with a size, since InstaBox sends no size", async () => {
    const createMachineMock = vi.fn(async () => {
      throw Object.assign(
        new Error("size is not allowed by the current plan"),
        {
          status: 400,
          code: "spec_not_allowed",
        },
      );
    });
    const client: InstaboxClientLike = {
      createMachine: createMachineMock,
      getOperation: vi.fn(),
      connectSandbox: vi.fn(),
      createSandboxFallback: vi.fn(),
      killById: vi.fn(async () => true),
    };
    const adapter = createInstaboxAdapter(async () => client);
    const size = {
      vcpu: 4,
      memoryGb: 8,
      hourlyUsd: 0.034,
      probedAt: "2026-12-21",
    };
    const creds = { instaboxApiKey: "ibk_test" };

    await expect(
      adapter.create(
        { runId: "run_rejected", attemptNumber: 1, timeoutSeconds: 30, size },
        creds,
      ),
    ).rejects.toMatchObject({ failureClass: "setup", status: 400 });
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
    ).rejects.toMatchObject({ failureClass: "setup", status: 400 });
  });

  it("falls back to Sandbox.create on 400 unknown_field and cleans up partial VM if connect fails", async () => {
    const killById = vi.fn(async () => true);
    const fallbackMock = vi.fn(async () => ({
      sandboxId: "m_fallback_1",
      commands: {
        run: vi.fn(),
      },
      kill: vi.fn(async () => true),
    }));

    const mockClient: InstaboxClientLike = {
      createMachine: vi.fn(async () => {
        throw Object.assign(new Error("unknown_field deleteAfterSeconds"), {
          status: 400,
          code: "unknown_field",
        });
      }),
      getOperation: vi.fn(),
      connectSandbox: vi.fn(),
      createSandboxFallback: fallbackMock,
      killById,
    };

    const adapter = createInstaboxAdapter(async () => mockClient);
    const handle = await adapter.create(
      { runId: "run_fb", attemptNumber: 2, timeoutSeconds: 30 },
      { instaboxApiKey: "ibk_test" },
    );

    expect(handle.nativeId).toBe("m_fallback_1");
    expect(fallbackMock).toHaveBeenCalledWith("agent-browser", {
      name: expect.stringMatching(/^kubik-/),
      vault: false,
      archiveMs: 90_000,
      metadata: { "kubik-run": "run_fb", "kubik-attempt": "2" },
    });

    const failingClient: InstaboxClientLike = {
      createMachine: vi.fn(async () => ({
        id: "op_fail",
        machineId: "m_partial_1",
        state: "succeeded" as const,
      })),
      getOperation: vi.fn(),
      connectSandbox: vi.fn(async () => {
        throw Object.assign(new Error("Gateway unavailable"), { status: 503 });
      }),
      createSandboxFallback: vi.fn(),
      killById,
    };

    const failingAdapter = createInstaboxAdapter(async () => failingClient);
    await expect(
      failingAdapter.create(
        { runId: "run_partial", attemptNumber: 1, timeoutSeconds: 30 },
        { instaboxApiKey: "ibk_test" },
      ),
    ).rejects.toMatchObject({
      providerId: "instabox",
      failureClass: "infra",
      status: 503,
    });
    expect(killById).toHaveBeenCalledWith("m_partial_1");
  });

  it("maps non-timed-out CommandExitError to normal ExecResult and timedOut CommandExitError to infra", async () => {
    let shouldTimeOut = false;
    const mockClient: InstaboxClientLike = {
      createMachine: vi.fn(async () => ({
        id: "op_cmd",
        machineId: "m_cmd",
        state: "succeeded" as const,
      })),
      getOperation: vi.fn(),
      connectSandbox: vi.fn(async () => ({
        sandboxId: "m_cmd",
        commands: {
          run: vi.fn(async () => {
            throw Object.assign(new Error("command exited"), {
              name: "CommandExitError",
              exitCode: shouldTimeOut ? 124 : 3,
              stdout: "partial out\n",
              stderr: "script failure\n",
              timedOut: shouldTimeOut,
            });
          }),
        },
        kill: vi.fn(async () => true),
      })),
      createSandboxFallback: vi.fn(),
      killById: vi.fn(async () => true),
    };

    const adapter = createInstaboxAdapter(async () => mockClient);
    const handle = await adapter.create(
      { runId: "run_cmd", attemptNumber: 1, timeoutSeconds: 30 },
      { instaboxApiKey: "ibk_test" },
    );

    const normalFail = await handle.exec("exit 3", { timeoutSeconds: 30 });
    expect(normalFail.exitCode).toBe(3);
    expect(normalFail.stdout).toBe("partial out\n");
    expect(normalFail.stderr).toBe("script failure\n");

    shouldTimeOut = true;
    await expect(
      handle.exec("sleep 99", { timeoutSeconds: 30 }),
    ).rejects.toMatchObject({
      providerId: "instabox",
      failureClass: "command",
      status: 408,
    });
  });

  it("classifies InstaBox setup vs infra errors and treats killByRef 404/false as idempotent", async () => {
    for (const err of [
      Object.assign(new Error("spec blocked"), {
        name: "InstaboxQuotaError",
        status: 400,
        code: "spec_not_allowed",
      }),
      Object.assign(new Error("template blocked"), {
        name: "InstaboxQuotaError",
        status: 403,
        code: "template_not_allowed",
      }),
      Object.assign(new Error("retired"), {
        name: "InstaboxError",
        status: 0,
        code: "retired_option",
      }),
      Object.assign(new Error("bad auth"), {
        name: "InstaboxAuthError",
        status: 401,
        code: "invalid_api_key",
      }),
    ]) {
      expect(classifyInstaboxError(err)).toBeInstanceOf(ProviderAdapterError);
      expect(classifyInstaboxError(err).failureClass).toBe("setup");
    }

    for (const err of [
      Object.assign(new Error("credits"), {
        name: "InstaboxQuotaError",
        status: 402,
        code: "credit_exhausted",
      }),
      Object.assign(new Error("rate limit"), {
        name: "InstaboxQuotaError",
        status: 429,
        code: "rate_limited",
      }),
      Object.assign(new Error("timeout"), {
        name: "InstaboxTimeoutError",
        status: 408,
        code: "operation_timeout",
      }),
      Object.assign(new Error("upstream"), {
        name: "InstaboxError",
        status: 503,
      }),
    ]) {
      expect(classifyInstaboxError(err).failureClass).toBe("infra");
    }

    let mode: "false" | "404" | "503" = "false";
    const adapter = createInstaboxAdapter(async () => ({
      createMachine: vi.fn(),
      getOperation: vi.fn(),
      connectSandbox: vi.fn(),
      createSandboxFallback: vi.fn(),
      killById: vi.fn(async () => {
        if (mode === "false") return false;
        if (mode === "404") {
          throw Object.assign(new Error("not found"), {
            status: 404,
            code: "not_found",
          });
        }
        throw Object.assign(new Error("upstream error"), { status: 503 });
      }),
    }));

    await expect(
      adapter.killByRef("m_absent", { instaboxApiKey: "ibk_test" }),
    ).resolves.toBeUndefined();

    mode = "404";
    await expect(
      adapter.killByRef("m_gone", { instaboxApiKey: "ibk_test" }),
    ).resolves.toBeUndefined();

    mode = "503";
    await expect(
      adapter.killByRef("m_flaky", { instaboxApiKey: "ibk_test" }),
    ).rejects.toMatchObject({
      providerId: "instabox",
      failureClass: "infra",
      status: 503,
    });
  });

  it("calculates verified InstaBox 4 vCPU / 8 GiB hourly pricing ($0.034/hr)", () => {
    expect(INSTABOX_DESCRIPTOR.pricing.hourlyUsd).toBe(0.034);
    expect(estimateRunCostUsd(INSTABOX_DESCRIPTOR, 3_600_000)).toBe(0.034);
  });

  it("handles UTF-8 split safety in InstaBox detached job polling, renews activity-leases, and settles exact getUsage USD", async () => {
    const rocket = new TextEncoder().encode("🚀 done\n");
    const splitSlice = rocket.slice(0, 2); // Partial 4-byte emoji
    const b64Part1 = Buffer.from(splitSlice).toString("base64");

    const tick1 = parseInstaboxPollOutput(
      `STATUS running\nOUT ${rocket.length} ${b64Part1}`,
      0,
      0,
    );
    expect(tick1.status).toBe("running");
    expect(tick1.stdoutChunk).toBe("");
    expect(tick1.nextStdoutOffset).toBe(0);

    const tick2 = parseInstaboxPollOutput(
      `STATUS exited 0\nOUT ${rocket.length} ${Buffer.from(rocket).toString("base64")}`,
      0,
      0,
    );
    expect(tick2.status).toBe("exited");
    expect(tick2.exitCode).toBe(0);
    expect(tick2.stdoutChunk).toBe("🚀 done\n");

    expect(
      computeInstaboxUsageUsd({
        runningSeconds: 3600,
        vcpuSeconds: 14400,
        memGiBSeconds: 28800,
      }),
    ).toBe(0.034);

    const putLeaseMock = vi.fn(async () => true);
    const getUsageMock = vi.fn(async () => ({
      runningSeconds: 1800,
      vcpuSeconds: 7200,
      memGiBSeconds: 14400,
    }));
    const filesWriteMock = vi.fn(async () => ({ path: "/app/a.txt" }));

    const mockClient: InstaboxClientLike = {
      createMachine: vi.fn(async () => ({
        id: "op_sess_1",
        machineId: "m_ib_sess_1",
        state: "succeeded" as const,
      })),
      getOperation: vi.fn(),
      connectSandbox: vi.fn(async () => ({
        sandboxId: "m_ib_sess_1",
        commands: {
          run: vi.fn(async (_cmd, opts) => {
            if (opts?.background) {
              return { jobId: "job1234", pid: 889 };
            }
            return { stdout: "", stderr: "", exitCode: 0, timedOut: false };
          }),
        },
        files: {
          write: filesWriteMock,
          read: vi.fn(async () => new Uint8Array([65, 66])),
        },
        kill: vi.fn(async () => true),
      })),
      createSandboxFallback: vi.fn(),
      killById: vi.fn(async () => true),
      putActivityLease: putLeaseMock,
      getUsage: getUsageMock,
    };

    const adapter = createInstaboxAdapter(async () => mockClient);
    const handle = await adapter.createSessionSandbox!(
      {
        sessionId: "sess_ib_1",
        ttlSeconds: 3600,
        maxTtlSeconds: 14400,
        attemptNumber: 1,
      },
      { instaboxApiKey: "ibk_test" },
    );
    expect(putLeaseMock).toHaveBeenCalledWith(
      "m_ib_sess_1",
      "kubik-session",
      3600,
    );

    const detached = await handle.startDetached("echo hi");
    expect(detached.remoteCommandRef).toBe("job1234:889");

    const renewed = await handle.renewTtl(1800);
    expect(renewed.providerRenewed).toBe(true);
    expect(putLeaseMock).toHaveBeenLastCalledWith(
      "m_ib_sess_1",
      "kubik-session",
      1800,
    );

    const usage = await adapter.getUsageByRef!("m_ib_sess_1", {
      instaboxApiKey: "ibk_test",
    });
    expect(usage).toMatchObject({
      costUsd: 0.017,
      exact: true,
      runningSeconds: 1800,
    });
  });
});

describe("InstaBox preview URLs", () => {
  const creds = { instaboxApiKey: "ibk_test" };

  const makeHandle = async (ports?: InstaboxSandboxLike["ports"]) => {
    const sandbox: InstaboxSandboxLike = {
      sandboxId: "m_ib_preview",
      ...(ports ? { ports } : {}),
      commands: {
        run: vi.fn(async () => ({
          stdout: "",
          stderr: "",
          exitCode: 0,
          timedOut: false,
        })),
      },
      kill: vi.fn(async () => true),
    };
    const client: InstaboxClientLike = {
      createMachine: vi.fn(),
      getOperation: vi.fn(),
      connectSandbox: vi.fn(async () => sandbox),
      createSandboxFallback: vi.fn(),
      killById: vi.fn(async () => true),
    };
    const adapter = createInstaboxAdapter(async () => client);
    return {
      handle: await adapter.connectSessionSandbox!("m_ib_preview", creds),
    };
  };

  const makePublish = () =>
    vi.fn(async (port: number, opts?: { access?: "public" | "private" }) =>
      opts?.access === "private"
        ? {
            port,
            url: `https://${port}-m.instabox.tech`,
            access: "private" as const,
            token: "ibp_secret_token",
            tokenUrl: `https://${port}-m.instabox.tech?_token=ibp_secret_token`,
          }
        : {
            port,
            url: `https://${port}-m.instabox.tech`,
            access: "public" as const,
          },
    );

  it("auto and signed publish a private port and embed the token for headerless access", async () => {
    const publish = makePublish();
    const { handle } = await makeHandle({ publish });
    const auto = await handle.getPreviewUrl!(8787);
    expect(publish).toHaveBeenLastCalledWith(8787, {
      access: "private",
      rotateToken: true,
    });
    expect(auto).toEqual({
      url: "https://8787-m.instabox.tech/?_token=ibp_secret_token",
      expiresAt: null,
      access: "signed",
      port: 8787,
    });

    const signed = await handle.getPreviewUrl!(8787, {
      access: "signed",
      ttlSeconds: 9999,
    });
    expect(signed).toEqual(auto);
    expect(publish).toHaveBeenCalledTimes(2);
  });

  it("public publishes a public port with no token and no expiry", async () => {
    const publish = makePublish();
    const { handle } = await makeHandle({ publish });
    const result = await handle.getPreviewUrl!(8787, {
      access: "public",
      ttlSeconds: 10,
    });
    expect(publish).toHaveBeenCalledWith(8787, { access: "public" });
    expect(result).toEqual({
      url: "https://8787-m.instabox.tech",
      expiresAt: null,
      access: "public",
      port: 8787,
    });
  });

  it("uses the returned tokenUrl when the token value is absent", async () => {
    const publish = vi.fn(async (port: number) => ({
      port,
      url: `https://${port}-m.instabox.tech`,
      access: "private" as const,
      tokenUrl: `https://${port}-m.instabox.tech?_token=server_token`,
    }));
    const { handle } = await makeHandle({ publish });
    const result = await handle.getPreviewUrl!(8787);
    expect(result.url).toBe("https://8787-m.instabox.tech?_token=server_token");
    expect(result.access).toBe("signed");
  });

  it.each([
    { url: "relative/path", token: "preview-fixture" },
    { url: "http://preview.example.test", token: "preview-fixture" },
    {
      url: "https://preview.example.test",
      tokenUrl: "javascript:void(0)",
    },
  ])("rejects invalid signed preview response %#", async (response) => {
    const publish = vi.fn(async (port: number) => ({
      port,
      access: "private" as const,
      ...response,
    }));
    const { handle } = await makeHandle({ publish });
    await expect(handle.getPreviewUrl!(8787)).rejects.toMatchObject({
      name: "ProviderAdapterError",
      providerId: "instabox",
      status: 502,
      failureClass: "infra",
      message: 'Provider "instabox" did not return a valid HTTPS preview URL',
    });
  });

  it("rejects privileged and reserved ports with preview_unsupported", async () => {
    const publish = makePublish();
    const { handle } = await makeHandle({ publish });
    for (const port of [80, 1023, 5901, 6768]) {
      await expect(handle.getPreviewUrl!(port)).rejects.toMatchObject({
        providerId: "instabox",
        status: 422,
        code: "preview_unsupported",
      });
    }
    expect(publish).not.toHaveBeenCalled();
    await expect(handle.getPreviewUrl!(0)).rejects.toMatchObject({
      providerId: "instabox",
      status: 400,
    });
  });

  it("reports preview_unsupported when the SDK ports API is unavailable", async () => {
    const { handle } = await makeHandle();
    await expect(handle.getPreviewUrl!(8787)).rejects.toMatchObject({
      providerId: "instabox",
      status: 422,
      code: "preview_unsupported",
    });
  });
});
