import type {
  ArchilClientLike,
  ArchilProcessLike,
  ArchilProcessResultLike,
  ArchilRunOptionsLike,
  ArchilSandboxCreateRequestLike,
  ArchilSandboxLike,
  ResolvedArchilCredentials,
} from "@kubik-dev/sdk/providers/archil";
import { ConvexError } from "convex/values";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../_generated/server";
import { assertValidByok } from "../validators";
import type { SandboxCreateSpec, SessionCreateSpec } from "./adapter";
import { createArchilAdapter } from "./archil";

const KEY = "key-test0123456789abcdefghijklmnopqr";
const credentials = {
  archilApiKey: KEY,
  archilRegion: "aws-us-west-2",
  byokOnly: true,
};

const runSpec: SandboxCreateSpec = {
  runId: "run-archil",
  attemptNumber: 2,
  timeoutSeconds: 30,
};

const sessionSpec: SessionCreateSpec = {
  sessionId: "session-archil",
  attemptNumber: 1,
  ttlSeconds: 300,
  maxTtlSeconds: 3600,
};

/** Shaped like the SDK's `ArchilApiError`. */
function apiError(status: number, message: string, code?: string): Error {
  return Object.assign(new Error(message), {
    name: "ArchilApiError",
    status,
    code,
  });
}

interface FakeExec {
  stdout?: string;
  stderr?: string;
  result?: ArchilProcessResultLike;
}

type ExecHandler = (command: string) => FakeExec | undefined;

function fakeProcess(exec: FakeExec | undefined): ArchilProcessLike {
  return {
    id: "process_fake",
    output: (async function* () {
      let offset = 0;
      for (const stream of ["stdout", "stderr"] as const) {
        const data = new TextEncoder().encode(exec?.[stream] ?? "");
        if (data.byteLength === 0) continue;
        yield { stream, offset, data };
        offset += data.byteLength;
      }
    })(),
    kill: vi.fn(async () => {}),
    disconnect: vi.fn(async () => {}),
    wait: vi.fn(
      async () => exec?.result ?? { status: "completed" as const, exitCode: 0 },
    ),
  };
}

function fakeArchil(onExec?: ExecHandler) {
  /** `script` is what the sandbox is asked to run, wherever it travels. */
  const execs: Array<{ script: string; options?: ArchilRunOptionsLike }> = [];
  const creates: ArchilSandboxCreateRequestLike[] = [];
  const sandbox = {
    id: "sbx_fake",
    name: "kubik-archil-test",
    status: "running",
    files: {
      uploadFile: vi.fn(async () => {}),
      downloadFile: vi.fn(async () => {}),
    },
    run: vi.fn(async (command: string, options?: ArchilRunOptionsLike) => {
      // The caller's command travels in the environment; the adapter's own
      // scripts do too, so read whichever carries the text.
      const script = options?.env?.KUBIK_ARCHIL_COMMAND ?? command;
      execs.push({ script, options });
      return fakeProcess(onExec?.(script));
    }),
    setTimeout: vi.fn(async (_seconds: number) => {}),
    exposePort: vi.fn(async (port: number) => `${port}-abc.archil.app`),
    unexposePort: vi.fn(async (_port: number) => {}),
    delete: vi.fn(async () => {}),
  } satisfies ArchilSandboxLike;
  const sandboxes = {
    create: vi.fn(async (request: ArchilSandboxCreateRequestLike) => {
      creates.push(request);
      return sandbox as ArchilSandboxLike;
    }),
    list: vi.fn(async (): Promise<ArchilSandboxLike[]> => []),
    get: vi.fn(async (_id: string): Promise<ArchilSandboxLike> => sandbox),
  };
  const client: ArchilClientLike = { sandboxes };
  const factory = vi.fn(async (_creds: ResolvedArchilCredentials) => client);
  const fetchImpl = vi.fn(async (_url: string, _init?: unknown) =>
    Response.json({
      success: true,
      data: {
        as_of: "2026-12-27T17:10:36Z",
        vcpu_hours: 0.5,
        memory_gib_hours: 1,
        cost: 0.0475,
      },
    }),
  );
  return {
    adapter: createArchilAdapter(factory, fetchImpl),
    sandbox,
    sandboxes,
    factory,
    fetchImpl,
    creates,
    execs,
  };
}

describe("Archil Convex provider adapter", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("creates a self-deleting Run sandbox without mounts and deletes it", async () => {
    const fake = fakeArchil();
    const handle = await fake.adapter.create(runSpec, credentials);

    expect(handle.nativeId).toBe("sbx_fake");
    expect(fake.factory).toHaveBeenCalledWith({
      apiKey: KEY,
      region: "aws-us-west-2",
    });
    expect(fake.creates[0]).toMatchObject({
      vcpuCount: 1,
      memSizeMiB: 2048,
      maxTtlSeconds: 90,
      idleTtlSeconds: 0,
      onTimeout: "delete",
    });
    expect(fake.creates[0]).not.toHaveProperty("mounts");
    expect(fake.creates[0]).not.toHaveProperty("baseImage");
    expect(fake.creates[0].name).toMatch(/^kubik-run-/);

    await handle.kill();
    expect(fake.sandbox.delete).toHaveBeenCalledOnce();
  });

  it("returns a non-zero exit of a completed process with its output", async () => {
    const fake = fakeArchil(() => ({
      stdout: "partial\n",
      stderr: "boom\n",
      result: { status: "completed", exitCode: 3 },
    }));
    const handle = await fake.adapter.create(runSpec, credentials);
    const onStdout = vi.fn();
    const onStderr = vi.fn();

    await expect(
      handle.exec("exit 3", { timeoutSeconds: 10, onStdout, onStderr }),
    ).resolves.toMatchObject({
      exitCode: 3,
      stdout: "partial\n",
      stderr: "boom\n",
    });
    expect(onStdout).toHaveBeenCalledWith("partial\n");
    expect(onStderr).toHaveBeenCalledWith("boom\n");
  });

  it("maps every Sandbox Size to its vCPU count and memory", async () => {
    const fake = fakeArchil();
    for (const name of ["small", "medium", "large", "xlarge"] as const) {
      const size = fake.adapter.descriptor.sizeTable.sizes[name]!;
      await fake.adapter.create({ ...runSpec, size }, credentials);
      await fake.adapter.createSessionSandbox!(
        { ...sessionSpec, size },
        credentials,
      );
    }

    expect(
      fake.creates.map((request) => [request.vcpuCount, request.memSizeMiB]),
    ).toEqual(
      [
        [1, 2048],
        [2, 4096],
        [4, 8192],
        [8, 16384],
      ].flatMap((pair) => [pair, pair]),
    );
  });

  it("boots an OCI image and sweeps what a failed create leaves behind", async () => {
    const fake = fakeArchil();
    const image = "docker.io/library/node:22-bookworm-slim";
    await fake.adapter.createSessionSandbox!(
      { ...sessionSpec, image },
      credentials,
    );
    expect(fake.creates[0]).toMatchObject({
      baseImage: image,
      idleTtlSeconds: 0,
      onTimeout: "delete",
    });

    fake.sandboxes.create.mockImplementationOnce(
      async (request: ArchilSandboxCreateRequestLike) => {
        fake.sandbox.name = request.name;
        throw apiError(
          400,
          "The sandbox has invalid config",
          "sandbox_invalid_config",
        );
      },
    );
    fake.sandboxes.list.mockResolvedValueOnce([fake.sandbox]);
    await expect(
      fake.adapter.createSessionSandbox!(
        { ...sessionSpec, image },
        credentials,
      ),
    ).rejects.toMatchObject({ failureClass: "setup", status: 400 });
    expect(fake.sandboxes.list).toHaveBeenCalledExactlyOnceWith({
      name: expect.stringMatching(/^kubik-session-/),
    });
    expect(fake.sandbox.delete).toHaveBeenCalledOnce();
  });

  it("rejects a partial BYOK pair and never completes it from the deployment env", async () => {
    vi.stubEnv("ARCHIL_API_KEY", "key-deployment0123456789abcdefghij");
    vi.stubEnv("ARCHIL_REGION", "aws-us-east-1");
    const fake = fakeArchil();
    expect(env.ARCHIL_REGION).toBe("aws-us-east-1");
    expect(fake.adapter.configured()).toBe(true);
    expect(fake.adapter.configured({ byokOnly: true })).toBe(false);

    for (const partial of [
      { archilApiKey: KEY },
      { archilRegion: "aws-us-west-2" },
      { archilApiKey: " ", archilRegion: "aws-us-west-2" },
    ]) {
      expect(() => assertValidByok(partial)).toThrow(ConvexError);
      expect(() => assertValidByok(partial)).toThrow("bad_request");
      expect(fake.adapter.configured(partial), JSON.stringify(partial)).toBe(
        false,
      );
      await expect(fake.adapter.create(runSpec, partial)).rejects.toMatchObject(
        { failureClass: "setup", status: 401 },
      );
    }
    expect(fake.factory).not.toHaveBeenCalled();
  });

  it("starts, polls and kills detached commands through the guest job directory", async () => {
    const fake = fakeArchil((script) => {
      if (script.includes("setsid -f")) return { stdout: "4242\n" };
      if (script.includes('echo "STATUS $st"')) {
        return { stdout: "STATUS exited 7\nOUT 3 aGkK\nERR 5 d2Fybgo=\n" };
      }
      return undefined;
    });
    const session = await fake.adapter.connectSessionSandbox!(
      "sbx_fake",
      credentials,
    );

    const started = await session.startDetached("printf 'hi\\n'", {
      cmdId: "job-archil",
      cwd: "/tmp",
    });
    expect(started).toEqual({ remoteCommandRef: "job-archil:4242", pid: 4242 });
    expect(fake.execs[0].script).toContain("/tmp/.kubik-jobs/job-archil");

    await expect(
      session.pollDetached(started.remoteCommandRef, {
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

    await session.killDetached(started.remoteCommandRef);
    expect(fake.execs.at(-1)!.script).toContain("kill -TERM -4242 4242");
    await session.dispose?.();
  });

  it("returns public preview URLs only", async () => {
    const fake = fakeArchil();
    const session = await fake.adapter.connectSessionSandbox!(
      "sbx_fake",
      credentials,
    );

    await expect(
      session.getPreviewUrl!(3000, { access: "signed" }),
    ).rejects.toMatchObject({ status: 422, code: "preview_unsupported" });
    expect(fake.sandbox.exposePort).not.toHaveBeenCalled();

    await expect(
      session.getPreviewUrl!(3000, { access: "auto" }),
    ).resolves.toEqual({
      url: "https://3000-abc.archil.app",
      access: "public",
      port: 3000,
      expiresAt: null,
    });
  });

  it("renews the provider deadline with a margin past the TTL", async () => {
    const fake = fakeArchil();
    const session = await fake.adapter.connectSessionSandbox!(
      "sbx_fake",
      credentials,
    );

    await expect(session.renewTtl(600)).resolves.toEqual({
      providerRenewed: true,
    });
    expect(fake.sandbox.setTimeout).toHaveBeenCalledExactlyOnceWith(660);
  });

  it("settles usage from the region's control plane", async () => {
    const fake = fakeArchil();
    await expect(
      fake.adapter.getUsageByRef!("sbx_fake", credentials),
    ).resolves.toEqual({
      costUsd: 0.0475,
      exact: true,
      vcpuSeconds: 1800,
      memGiBSeconds: 3600,
      currency: "usd",
    });
    expect(fake.fetchImpl.mock.calls[0][0]).toBe(
      "https://control.green.us-west-2.aws.prod.archil.com/api/sandboxes/sbx_fake/usage",
    );

    fake.fetchImpl.mockResolvedValueOnce(new Response(null, { status: 404 }));
    await expect(
      fake.adapter.getUsageByRef!("sbx_fake", credentials),
    ).resolves.toBeNull();
  });

  it("deletes by reference and treats a 404 as already deleted", async () => {
    const fake = fakeArchil();
    await fake.adapter.killByRef("sbx_fake", credentials);
    expect(fake.sandbox.delete).toHaveBeenCalledOnce();

    fake.sandbox.delete.mockRejectedValueOnce(
      apiError(404, "Sandbox not found", "not_found"),
    );
    await expect(
      fake.adapter.killByRef("sbx_fake", credentials),
    ).resolves.toBeUndefined();

    fake.sandboxes.get.mockRejectedValueOnce(
      apiError(404, "Sandbox not found", "not_found"),
    );
    await expect(
      fake.adapter.killByRef("sbx_gone", credentials),
    ).resolves.toBeUndefined();
    expect(fake.sandbox.delete).toHaveBeenCalledTimes(2);
  });
});
