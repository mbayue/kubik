import {
  type ResolvedVercelCredentials,
  type VercelRouteLike,
  type VercelRunCommandParamsLike,
  type VercelSandboxCreateParamsLike,
  type VercelSandboxGetParamsLike,
  type VercelSandboxLike,
  type VercelSessionLike,
  type VercelSessionStatus,
} from "@kubik-dev/sdk/providers/vercel";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../_generated/server";
import type { SandboxCreateSpec, SessionCreateSpec } from "./adapter";
import { createVercelAdapter } from "./vercel";

const TOKEN = "vcp_test_token_0123456789abcdef";
/** Shaped like the OIDC token `vercel env pull` writes: three dot-separated parts. */
const OIDC_JWT =
  "eyJhbGciOiJIUzI1NiJ9.eyJvd25lcl9pZCI6InRlYW0iLCJwcm9qZWN0X2lkIjoicHJqIn0.c2lnbmF0dXJl";
const credentials = {
  vercelToken: TOKEN,
  vercelTeamId: "team_test",
  vercelProjectId: "prj_test",
  byokOnly: true,
};

const runSpec: SandboxCreateSpec = {
  runId: "run-vercel",
  attemptNumber: 2,
  timeoutSeconds: 30,
};

const sessionSpec: SessionCreateSpec = {
  sessionId: "session-vercel",
  attemptNumber: 1,
  ttlSeconds: 300,
  maxTtlSeconds: 3600,
};

/** Shaped like the SDK's `APIError`: `name` stays "Error" and the status lives on `response`. */
function apiError(status: number, message: string): Error {
  const error = new Error(message) as Error & {
    response: { status: number };
    json?: { error?: { code?: string } };
  };
  error.response = { status };
  error.json = { error: {} };
  return error;
}

type FakeCommandResult = {
  exitCode: number;
  stdout?: string;
  stderr?: string;
};

type ExecHandler = (
  params: VercelRunCommandParamsLike,
) => FakeCommandResult | Promise<FakeCommandResult>;

function fakeVercel(onExec?: ExecHandler) {
  const execs: VercelRunCommandParamsLike[] = [];
  const updates: Array<{ ports?: number[] }> = [];
  const extended: number[] = [];
  const routeHolder: { routes: VercelRouteLike[] } = { routes: [] };
  const state = {
    status: "running" as VercelSessionStatus,
    expiresAt: Date.now() + 3_600_000,
    activeCpuUsageMs: undefined as number | undefined,
    duration: undefined as number | undefined,
    sandboxTotalActiveCpuMs: undefined as number | undefined,
  };
  let stopCalls = 0;

  const session = {
    get status() {
      return state.status;
    },
    vcpus: 2,
    memory: 4096,
    region: "iad1",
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
      return { exitCode: result.exitCode };
    }),
    extendTimeout: vi.fn(async (durationMs: number) => {
      extended.push(durationMs);
      state.expiresAt += durationMs;
    }),
    writeFiles: vi.fn(async () => {}),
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
    name: "kubik-vercel-test",
    get status() {
      return state.status;
    },
    get expiresAt() {
      return new Date(state.expiresAt);
    },
    get totalActiveCpuDurationMs() {
      return state.sandboxTotalActiveCpuMs;
    },
    currentSession: () => session,
    update: vi.fn(async (params: { ports?: number[] }) => {
      updates.push(params);
      if (!params.ports) return;
      routeHolder.routes = params.ports.map((port) => ({
        port,
        subdomain: `sb-${port}`,
      }));
    }),
    stop: vi.fn(async () => {
      stopCalls += 1;
      if (stopCalls > 1) {
        throw new Error(
          "No active session. Run a command or call resume first.",
        );
      }
      state.status = "stopped";
      state.activeCpuUsageMs = 1500;
      state.duration = 90_000;
      return {};
    }),
  } satisfies VercelSandboxLike;

  const creates: VercelSandboxCreateParamsLike[] = [];
  const gets: VercelSandboxGetParamsLike[] = [];
  const client = {
    createSandbox: vi.fn(async (params: VercelSandboxCreateParamsLike) => {
      creates.push(params);
      return sandbox;
    }),
    getSandbox: vi.fn(async (params: VercelSandboxGetParamsLike) => {
      gets.push(params);
      return sandbox;
    }),
    createLogSink: (onChunk: (chunk: string) => void) => ({
      write: (chunk: string) => {
        onChunk(chunk);
      },
    }),
  };
  const factory = vi.fn(async (_creds: ResolvedVercelCredentials) => client);
  return {
    adapter: createVercelAdapter(factory),
    client,
    sandbox,
    session,
    factory,
    creates,
    gets,
    execs,
    updates,
    extended,
    state,
    routes: routeHolder,
  };
}

/** The last shell script of an exec, which is where the adapter's commands land. */
function scriptOf(params: VercelRunCommandParamsLike): string {
  return params.args?.[params.args.length - 1] ?? "";
}

describe("Vercel Convex provider adapter", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("creates a non-persistent Run sandbox, streams exec output, and stops it", async () => {
    const fake = fakeVercel(() => ({
      exitCode: 7,
      stdout: "line 1\nline 2\n",
      stderr: "warning\n",
    }));
    const handle = await fake.adapter.create(runSpec, credentials);

    expect(handle.nativeId).toBe("kubik-vercel-test");
    expect(fake.factory).toHaveBeenCalledWith({
      token: TOKEN,
      teamId: "team_test",
      projectId: "prj_test",
    });
    expect(fake.creates[0]).toMatchObject({
      ports: [],
      persistent: false,
      region: "iad1",
      timeout: 90_000,
      resources: { vcpus: 1 },
      tags: { "kubik-run": "run-vercel", "kubik-attempt": "2" },
    });
    expect(fake.creates[0].name).toMatch(
      /^kubik-run-nxvercel-2-[a-z0-9]{1,8}$/,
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
    expect(fake.execs[0]).toMatchObject({ cmd: "sh", timeoutMs: 3000 });
    expect(scriptOf(fake.execs[0])).toContain(command);
    expect(onStdout.mock.calls).toEqual([["line 1\n"], ["line 2\n"]]);
    // The fake splits output in two slices, so stderr arrives as two chunks.
    expect(onStderr.mock.calls.map((call) => call[0]).join("")).toBe(
      "warning\n",
    );

    await handle.kill();
    expect(fake.sandbox.stop).toHaveBeenCalledOnce();
  });

  it("maps small, medium and large to resources.vcpus on Runs and Sessions", async () => {
    const fake = fakeVercel();
    const sizes = ["small", "medium", "large"] as const;
    for (const name of sizes) {
      const size = fake.adapter.descriptor.sizeTable.sizes[name]!;
      await fake.adapter.create({ ...runSpec, size }, credentials);
      await fake.adapter.createSessionSandbox!(
        { ...sessionSpec, size },
        credentials,
      );
    }

    expect(fake.creates.map((params) => params.resources.vcpus)).toEqual([
      1, 1, 2, 2, 4, 4,
    ]);
    for (const params of fake.creates) {
      expect(params).toMatchObject({
        ports: [],
        persistent: false,
        region: "iad1",
      });
      expect(params.image).toBeUndefined();
    }
    const sessionCreate = fake.creates.at(-1)!;
    expect(sessionCreate).toMatchObject({
      timeout: 360_000,
      tags: { "kubik-session": "session-vercel", "kubik-attempt": "1" },
    });
    expect(sessionCreate.name).toMatch(
      /^kubik-session-nxvercel-1-[a-z0-9]{1,8}$/,
    );
    // Hobby rejects 8 vCPUs, so the catalog offers no xlarge step.
    expect(fake.adapter.descriptor.sizeTable.sizes.xlarge).toBeUndefined();
  });

  it("classifies size and Hobby plan rejections as infrastructure failure", async () => {
    const fake = fakeVercel();
    const size = fake.adapter.descriptor.sizeTable.sizes.large!;
    fake.client.createSandbox
      .mockRejectedValueOnce(
        apiError(
          400,
          "Status code 400 is not ok: `resources.vcpus` should be <= 4",
        ),
      )
      .mockRejectedValueOnce(
        apiError(
          400,
          "Status code 400 is not ok: `timeout` restricted to <= 45m on Hobby plans",
        ),
      );
    const expected = {
      providerId: "vercel",
      failureClass: "infra",
      status: 400,
    };

    await expect(
      fake.adapter.create({ ...runSpec, size }, credentials),
    ).rejects.toMatchObject(expected);
    await expect(
      fake.adapter.createSessionSandbox!({ ...sessionSpec, size }, credentials),
    ).rejects.toMatchObject(expected);
  });

  it("requires the whole Vercel triple and never completes a partial set from the deployment env", async () => {
    vi.stubEnv("VERCEL_TOKEN", "vcp_deployment_token_0123456789");
    vi.stubEnv("VERCEL_TEAM_ID", "team_deployment");
    vi.stubEnv("VERCEL_PROJECT_ID", "prj_deployment");
    const fake = fakeVercel();
    expect(env.VERCEL_TOKEN).toBe("vcp_deployment_token_0123456789");
    expect(fake.adapter.configured()).toBe(true);
    expect(fake.adapter.configured({ byokOnly: true })).toBe(false);
    expect(fake.adapter.configured(credentials)).toBe(true);
    for (const partial of [
      { vercelToken: TOKEN },
      { vercelToken: TOKEN, vercelTeamId: "team_test" },
      { vercelTeamId: "team_test", vercelProjectId: "prj_test" },
      {
        vercelToken: " ",
        vercelTeamId: "team_test",
        vercelProjectId: "prj_test",
      },
    ]) {
      expect(fake.adapter.configured(partial), JSON.stringify(partial)).toBe(
        false,
      );
      await expect(fake.adapter.create(runSpec, partial)).rejects.toMatchObject(
        { failureClass: "setup", status: 401 },
      );
    }
    expect(fake.factory).not.toHaveBeenCalled();

    const session = await fake.adapter.createSessionSandbox!(
      sessionSpec,
      credentials,
    );
    expect(fake.factory).toHaveBeenCalledWith({
      token: TOKEN,
      teamId: "team_test",
      projectId: "prj_test",
    });
    await session.dispose?.();
  });

  it("refuses an OIDC token from BYOK or the deployment env before any client is built", async () => {
    vi.stubEnv("VERCEL_TOKEN", OIDC_JWT);
    vi.stubEnv("VERCEL_TEAM_ID", "team_deployment");
    vi.stubEnv("VERCEL_PROJECT_ID", "prj_deployment");
    const fake = fakeVercel();
    const rejected = {
      providerId: "vercel",
      failureClass: "setup",
      status: 401,
      message:
        "Vercel OIDC JWT tokens are not supported; provide a Vercel access token",
    };

    // The SDK would refresh an OIDC token from this deployment's own
    // `VERCEL_OIDC_TOKEN`, so the operator's token is refused as configured.
    expect(fake.adapter.configured()).toBe(false);
    await expect(fake.adapter.create(runSpec)).rejects.toMatchObject(rejected);
    await expect(
      fake.adapter.createSessionSandbox!(sessionSpec),
    ).rejects.toMatchObject(rejected);

    const oidcByok = { ...credentials, vercelToken: OIDC_JWT };
    expect(fake.adapter.configured(oidcByok)).toBe(false);
    await expect(fake.adapter.create(runSpec, oidcByok)).rejects.toMatchObject(
      rejected,
    );
    await expect(
      fake.adapter.connectSessionSandbox!("kubik-vercel-test", oidcByok),
    ).rejects.toMatchObject(rejected);
    expect(
      await fake.adapter.getUsageByRef!("kubik-vercel-test", oidcByok),
    ).toBeNull();

    // A caller's access token is still accepted over the operator's OIDC one.
    expect(fake.adapter.configured(credentials)).toBe(true);
    expect(fake.factory).not.toHaveBeenCalled();
    expect(fake.creates).toHaveLength(0);
  });

  it("keeps a TTL that fits the 45-minute Hobby maximum inside it", async () => {
    const fake = fakeVercel();
    await fake.adapter.createSessionSandbox!(
      { ...sessionSpec, ttlSeconds: 2700 },
      credentials,
    );
    // 45 minutes asked for; the 60-second margin would make it 46, which
    // a Hobby team rejects.
    expect(fake.creates[0].timeout).toBe(2_700_000);
  });

  it("starts, polls and kills detached commands through the guest job directory", async () => {
    const fake = fakeVercel((params) => {
      if (scriptOf(params).includes("setsid -f")) {
        return { exitCode: 0, stdout: "4242\n" };
      }
      if (scriptOf(params).includes('echo "STATUS $st"')) {
        return {
          exitCode: 0,
          stdout: "STATUS exited 7\nOUT 3 aGkK\nERR 5 d2Fybgo=\n",
        };
      }
      return { exitCode: 0 };
    });
    const session = await fake.adapter.connectSessionSandbox!(
      "kubik-vercel-test",
      credentials,
    );
    expect(fake.gets).toEqual([{ name: "kubik-vercel-test", resume: false }]);

    const started = await session.startDetached("printf 'hi\\n'", {
      cmdId: "job-vercel",
      cwd: "/tmp",
    });
    expect(started).toEqual({ remoteCommandRef: "job-vercel:4242", pid: 4242 });
    expect(scriptOf(fake.execs[0])).toContain("/tmp/.kubik-jobs/job-vercel");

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
    expect(scriptOf(fake.execs.at(-1)!)).toContain("kill -TERM -4242 4242");
    await session.dispose?.();
  });

  it("registers ports on the running session and only returns public preview URLs", async () => {
    const fake = fakeVercel();
    const session = await fake.adapter.connectSessionSandbox!(
      "kubik-vercel-test",
      credentials,
    );

    await expect(
      session.getPreviewUrl!(3000, { access: "signed" }),
    ).rejects.toMatchObject({ status: 422, code: "preview_unsupported" });
    expect(fake.sandbox.update).not.toHaveBeenCalled();

    await expect(
      session.getPreviewUrl!(3000, { access: "auto" }),
    ).resolves.toEqual({
      url: "https://sb-3000.vercel.run",
      access: "public",
      port: 3000,
      expiresAt: null,
    });
    expect(fake.sandbox.update).toHaveBeenCalledWith(
      { ports: [3000] },
      undefined,
    );

    // A second port keeps the first registered; the same port makes no call.
    await session.getPreviewUrl!(8080, { access: "public" });
    expect(fake.sandbox.update).toHaveBeenLastCalledWith(
      { ports: [3000, 8080] },
      undefined,
    );
    await session.getPreviewUrl!(3000);
    expect(fake.sandbox.update).toHaveBeenCalledTimes(2);
    expect(fake.routes.routes.map((route) => route.port)).toEqual([3000, 8080]);
    await session.dispose?.();
  });

  it("extends the provider deadline only by the part the TTL still needs", async () => {
    const fake = fakeVercel();
    const session = await fake.adapter.connectSessionSandbox!(
      "kubik-vercel-test",
      credentials,
    );
    fake.state.expiresAt = Date.now() + 120_000;

    const result = await session.renewTtl(600);
    expect(fake.extended).toHaveLength(1);
    // 600 s of TTL plus a 60 s margin, less the 120 s already granted.
    expect(fake.extended[0]).toBeGreaterThanOrEqual(539_000);
    expect(fake.extended[0]).toBeLessThanOrEqual(541_000);
    expect(result).toEqual({
      providerRenewed: true,
      note: `Vercel Sandbox deadline extended by ${Math.round(fake.extended[0] / 1000)}s`,
    });
    await session.dispose?.();
  });

  it("settles active-CPU usage once the session has stopped", async () => {
    const fake = fakeVercel();
    await expect(
      fake.adapter.getUsageByRef!("kubik-vercel-test", credentials),
    ).resolves.toBeNull();

    fake.state.status = "stopped";
    fake.state.activeCpuUsageMs = 1500;
    fake.state.duration = 90_000;
    // 1.5 vCPU-seconds * $0.128/hr plus 4 GiB billed for 2 whole minutes.
    await expect(
      fake.adapter.getUsageByRef!("kubik-vercel-test", credentials),
    ).resolves.toEqual({
      costUsd: Number(
        (
          (1500 / 3_600_000) * 0.128 +
          ((4096 / 1024) * 2 * 0.0212) / 60
        ).toFixed(6),
      ),
      exact: false,
      vcpuSeconds: 1.5,
      // Memory is reported as it is billed, in whole minutes: 90 seconds of
      // running time is 2 minutes of memory.
      memGiBSeconds: 4 * 120,
      runningSeconds: 90,
      currency: "USD",
    });
    expect(fake.gets.at(-1)).toEqual({
      name: "kubik-vercel-test",
      resume: false,
    });
  });

  it("reads usage as null, not a zero-cost Session, until the meters arrive", async () => {
    const fake = fakeVercel();
    fake.state.status = "stopped";
    fake.state.duration = 90_000;
    // The sandbox total reads 0 until Vercel has filled in the meters.
    fake.state.sandboxTotalActiveCpuMs = 0;

    await expect(
      fake.adapter.getUsageByRef!("kubik-vercel-test", credentials),
    ).resolves.toBeNull();

    fake.state.activeCpuUsageMs = 1500;
    await expect(
      fake.adapter.getUsageByRef!("kubik-vercel-test", credentials),
    ).resolves.toMatchObject({ vcpuSeconds: 1.5, memGiBSeconds: 480 });
  });

  it("stops the sandbox on kill and treats a second stop or an unknown sandbox as done", async () => {
    const fake = fakeVercel();
    const session = await fake.adapter.connectSessionSandbox!(
      "kubik-vercel-test",
      credentials,
    );
    await session.kill();
    await expect(session.kill()).resolves.toBeUndefined();
    expect(fake.sandbox.stop).toHaveBeenCalledTimes(2);

    const gone = fakeVercel();
    gone.client.getSandbox.mockRejectedValueOnce(
      apiError(404, "Status code 404 is not ok: sandbox not found"),
    );
    await expect(
      gone.adapter.killByRef("kubik-gone", credentials),
    ).resolves.toBeUndefined();
    expect(gone.client.getSandbox).toHaveBeenCalledExactlyOnceWith({
      name: "kubik-gone",
      resume: false,
    });
    expect(gone.sandbox.stop).not.toHaveBeenCalled();
  });
});
