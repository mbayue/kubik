import { MODAL_DESCRIPTOR } from "@kubik-dev/sdk/providers/modal";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../_generated/server";
import type { SandboxCreateSpec, SessionCreateSpec } from "./adapter";
import { createModalAdapter } from "./modal";

const credentials = {
  modalTokenId: "caller-id",
  modalTokenSecret: "caller-secret",
  byokOnly: true,
};

const runSpec: SandboxCreateSpec = {
  runId: "run-modal",
  attemptNumber: 2,
  timeoutSeconds: 30,
};

const sessionSpec: SessionCreateSpec = {
  sessionId: "session-modal",
  attemptNumber: 1,
  ttlSeconds: 300,
  maxTtlSeconds: 3600,
};

async function* chunks(...values: string[]) {
  yield* values;
}

function processResult(stdout = "", stderr = "", exitCode = 0) {
  return {
    stdout: chunks(stdout),
    stderr: chunks(stderr),
    wait: async () => exitCode,
  };
}

function fakeModal() {
  const sandbox = {
    sandboxId: "sb-kubik",
    exec: vi.fn(async () => processResult()),
    filesystem: {
      writeBytes: vi.fn(async () => {}),
      readBytes: vi.fn(async () => new Uint8Array()),
    },
    createConnectToken: vi.fn(async () => ({
      url: "https://preview.w.modal.host/?existing=1",
      token: "preview.token+1",
    })),
    terminate: vi.fn(async () => {}),
    detach: vi.fn(),
  };
  const client = {
    apps: { fromName: vi.fn(async () => ({ appId: "ap-kubik" })) },
    images: { fromRegistry: vi.fn((image: string) => ({ image })) },
    sandboxes: {
      create: vi.fn(async () => sandbox),
      fromId: vi.fn(async () => sandbox),
    },
    close: vi.fn(),
  };
  const factory = vi.fn(async () => client);
  return { adapter: createModalAdapter(factory), client, sandbox, factory };
}

describe("Modal Convex provider adapter", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("creates a Run, streams stdout and stderr, and terminates its sandbox", async () => {
    const { adapter, client, sandbox, factory } = fakeModal();
    sandbox.exec.mockResolvedValueOnce({
      stdout: chunks("line 1\n", "line 2\n"),
      stderr: chunks("warning\n"),
      wait: async () => 7,
    });
    const handle = await adapter.create(
      { ...runSpec, runtime: "node" },
      { ...credentials, modalEnvironment: " workspace-dev " },
    );

    expect(handle.nativeId).toBe("sb-kubik");
    expect(factory).toHaveBeenCalledWith({
      tokenId: "caller-id",
      tokenSecret: "caller-secret",
      environment: "workspace-dev",
      isByok: true,
    });
    expect(client.apps.fromName).toHaveBeenCalledWith("kubik-sandboxes", {
      createIfMissing: true,
    });
    expect(client.images.fromRegistry).toHaveBeenCalledWith("node:22-slim");
    expect(client.sandboxes.create).toHaveBeenCalledWith(
      { appId: "ap-kubik" },
      { image: "node:22-slim" },
      {
        cpu: 1,
        cpuLimit: 1,
        memoryMiB: 1024,
        memoryLimitMiB: 1024,
        timeoutMs: 90_000,
        tags: { "kubik-run": "run-modal", "kubik-attempt": "2" },
      },
    );

    const onStdout = vi.fn();
    const onStderr = vi.fn();
    const command = "printf hello; exit 7";
    await expect(
      handle.exec(command, { timeoutSeconds: 2.1, onStdout, onStderr }),
    ).resolves.toMatchObject({
      stdout: "line 1\nline 2\n",
      stderr: "warning\n",
      exitCode: 7,
    });
    expect(sandbox.exec).toHaveBeenCalledWith(
      [
        "sh",
        "-c",
        expect.stringContaining("exec bash"),
        "sh",
        expect.stringContaining(command),
      ],
      { timeoutMs: 3000 },
    );
    expect(onStdout.mock.calls).toEqual([["line 1\n"], ["line 2\n"]]);
    expect(onStderr).toHaveBeenCalledExactlyOnceWith("warning\n");
    await handle.kill();
    expect(sandbox.terminate).toHaveBeenCalledOnce();
    expect(client.close).toHaveBeenCalledOnce();
  });

  it.each([
    ["small", 1, 2048],
    ["medium", 2, 4096],
    ["large", 4, 8192],
    ["xlarge", 8, 16384],
  ] as const)(
    "maps %s to Modal CPU and memory limits",
    async (name, cpu, memoryMiB) => {
      const { adapter, client } = fakeModal();
      const size = MODAL_DESCRIPTOR.sizeTable.sizes[name]!;
      const run = await adapter.create({ ...runSpec, size }, credentials);
      const session = await adapter.createSessionSandbox!(
        { ...sessionSpec, size, image: "node:22-bookworm-slim" },
        credentials,
      );

      const limits = {
        cpu,
        cpuLimit: cpu,
        memoryMiB,
        memoryLimitMiB: memoryMiB,
      };
      expect(client.sandboxes.create).toHaveBeenNthCalledWith(
        1,
        { appId: "ap-kubik" },
        { image: "debian:bookworm-slim" },
        expect.objectContaining(limits),
      );
      expect(client.sandboxes.create).toHaveBeenNthCalledWith(
        2,
        { appId: "ap-kubik" },
        { image: "node:22-bookworm-slim" },
        {
          ...limits,
          timeoutMs: 3_600_000,
          tags: { "kubik-session": "session-modal", "kubik-attempt": "1" },
        },
      );
      await run.kill();
      await session.kill();
    },
  );

  it("classifies a rejected size as infrastructure failure for Runs and Sessions", async () => {
    const { adapter, client } = fakeModal();
    const error = Object.assign(new Error("Requested CPU exceeds capacity"), {
      code: 3,
    });
    client.sandboxes.create.mockRejectedValue(error);
    const size = MODAL_DESCRIPTOR.sizeTable.sizes.xlarge!;
    const expected = {
      providerId: "modal",
      failureClass: "infra",
      status: 400,
    };

    await expect(
      adapter.create({ ...runSpec, size }, credentials),
    ).rejects.toMatchObject(expected);
    await expect(
      adapter.createSessionSandbox!({ ...sessionSpec, size }, credentials),
    ).rejects.toMatchObject(expected);
    expect(client.close).toHaveBeenCalledTimes(2);
  });

  it("classifies a bad image as setup failure even with a requested size", async () => {
    const { adapter, client } = fakeModal();
    client.sandboxes.create.mockRejectedValueOnce(
      new Error("Image build for im-fake failed with the exception:\n"),
    );
    await expect(
      adapter.createSessionSandbox!(
        {
          ...sessionSpec,
          size: MODAL_DESCRIPTOR.sizeTable.sizes.small,
          image: "invalid/image:missing",
        },
        credentials,
      ),
    ).rejects.toMatchObject({
      providerId: "modal",
      failureClass: "setup",
      status: 422,
    });
    expect(client.close).toHaveBeenCalledOnce();
  });

  it("rejects partial Modal BYOK even when deployment credentials exist", async () => {
    vi.stubEnv("MODAL_TOKEN_ID", "deployment-id");
    vi.stubEnv("MODAL_TOKEN_SECRET", "deployment-secret");
    vi.stubEnv("MODAL_ENVIRONMENT", "deployment-env");
    const { adapter, factory } = fakeModal();
    expect(env.MODAL_TOKEN_ID).toBe("deployment-id");
    expect(adapter.configured()).toBe(true);
    expect(adapter.configured({ byokOnly: true })).toBe(false);
    expect(adapter.configured(credentials)).toBe(true);
    for (const partial of [
      { modalTokenId: "caller-id" },
      { modalTokenSecret: "caller-secret" },
    ]) {
      expect(adapter.configured(partial)).toBe(false);
      await expect(adapter.create(runSpec, partial)).rejects.toMatchObject({
        failureClass: "setup",
        status: 401,
      });
    }
    expect(factory).not.toHaveBeenCalled();
    const session = await adapter.createSessionSandbox!(
      sessionSpec,
      credentials,
    );
    expect(factory).toHaveBeenCalledWith({
      tokenId: "caller-id",
      tokenSecret: "caller-secret",
      environment: undefined,
      isByok: true,
    });
    await session.dispose?.();
  });

  it("starts, polls, and stops detached commands", async () => {
    const { adapter, sandbox } = fakeModal();
    sandbox.exec
      .mockResolvedValueOnce(processResult("4242\n"))
      .mockResolvedValueOnce(
        processResult("STATUS exited 7\nOUT 3 aGkK\nERR 5 d2Fybgo=\n"),
      );
    const session = await adapter.connectSessionSandbox!(
      "sb-kubik",
      credentials,
    );
    const command = await session.startDetached("printf 'hi\\n'", {
      cmdId: "job-modal",
      cwd: "/tmp",
    });
    expect(command).toEqual({ remoteCommandRef: "job-modal:4242", pid: 4242 });
    await expect(
      session.pollDetached(command.remoteCommandRef, {
        stdoutOffset: 0,
        stderrOffset: 0,
        maxBytes: 4096,
      }),
    ).resolves.toMatchObject({
      status: "exited",
      exitCode: 7,
      stdoutChunk: "hi\n",
      stderrChunk: "warn\n",
      nextStdoutOffset: 3,
      nextStderrOffset: 5,
    });
    await session.killDetached(command.remoteCommandRef);
    expect(sandbox.exec).toHaveBeenNthCalledWith(
      1,
      expect.arrayContaining([expect.stringContaining("setsid -f")]),
      { timeoutMs: 30_000 },
    );
    expect(sandbox.exec).toHaveBeenNthCalledWith(
      3,
      expect.arrayContaining([
        expect.stringContaining("kill -TERM -4242 4242"),
      ]),
      { timeoutMs: 15_000 },
    );
    await session.dispose?.();
  });

  it("returns a signed preview URL and rejects public access without a token request", async () => {
    const { adapter, sandbox } = fakeModal();
    const session = await adapter.connectSessionSandbox!(
      "sb-kubik",
      credentials,
    );
    await expect(
      session.getPreviewUrl!(3000, { access: "public" }),
    ).rejects.toMatchObject({
      failureClass: "setup",
      status: 422,
    });
    expect(sandbox.createConnectToken).not.toHaveBeenCalled();

    const preview = await session.getPreviewUrl!(3000, { access: "auto" });
    expect(sandbox.createConnectToken).toHaveBeenCalledExactlyOnceWith({
      port: 3000,
    });
    expect(preview).toEqual({
      url: "https://preview.w.modal.host/?existing=1&_modal_connect_token=preview.token%2B1",
      access: "signed",
      port: 3000,
      expiresAt: null,
    });
    await session.dispose?.();
  });

  it("leaves the fixed provider timeout in place when renewing Kubik TTL", async () => {
    const { adapter, client, sandbox } = fakeModal();
    const session = await adapter.connectSessionSandbox!(
      "sb-kubik",
      credentials,
    );
    await expect(session.renewTtl(600)).resolves.toMatchObject({
      providerRenewed: false,
      note: expect.stringContaining("fixed at creation"),
    });
    expect(client.sandboxes.create).not.toHaveBeenCalled();
    expect(sandbox.terminate).not.toHaveBeenCalled();
    await session.dispose?.();
  });

  it("kills by reference and treats an already-gone sandbox as released", async () => {
    const { adapter, client, sandbox } = fakeModal();
    await adapter.killByRef("sb-kubik", credentials);
    expect(client.sandboxes.fromId).toHaveBeenCalledWith("sb-kubik");
    expect(sandbox.terminate).toHaveBeenCalledOnce();
    expect(sandbox.detach).toHaveBeenCalledOnce();

    client.sandboxes.fromId.mockRejectedValueOnce(
      Object.assign(new Error("NOT_FOUND"), { code: 5 }),
    );
    await expect(
      adapter.killByRef("sb-gone", credentials),
    ).resolves.toBeUndefined();
    expect(client.close).toHaveBeenCalledTimes(2);
  });
});
