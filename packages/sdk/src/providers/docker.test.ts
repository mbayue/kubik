// @vitest-environment node
import { createServer } from "node:http";
import { once } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  computeRoutePreview,
  DEFAULT_ROUTING_CHAIN,
} from "../routing/engine.js";
import { makeProvider } from "../testHelpers.js";
import {
  MAX_SESSION_TRANSFER_BYTES,
  ProviderAdapterError,
  SANDBOX_SIZES,
  SANDBOX_SIZE_MINIMUMS,
} from "./adapter.js";
import { createTarGz } from "./archive.js";
import { isProviderConfiguredWithEnv } from "./catalog.js";
import {
  createDockerAdapter,
  demuxDockerStream,
  parseDockerHost,
  DOCKER_PROVIDER_DESCRIPTOR,
  type DockerTransport,
} from "./docker.js";

type Request = Parameters<DockerTransport["request"]>[0];
const run = { runId: "run1", attemptNumber: 1, timeoutSeconds: 20 };
const session = {
  sessionId: "sess1",
  attemptNumber: 1,
  ttlSeconds: 3600,
  maxTtlSeconds: 7200,
};
const enabled = { dockerEnabled: true };
const poll = { stdoutOffset: 1, stderrOffset: 0, maxBytes: 4 };
function response(status = 200, text = "") {
  return { status, body: Buffer.from(text) };
}
function frame(stream: number, input: string | Uint8Array) {
  const data = Buffer.from(input);
  const header = Buffer.alloc(8);
  header[0] = stream;
  header.writeUInt32BE(data.length, 4);
  return Buffer.concat([header, data]);
}

type Result = { out?: string; err?: string; code?: number };
function engine(scriptResult: (script: string) => Result = () => ({})) {
  const calls: Request[] = [];
  const scripts: string[] = [];
  let result: Result = {};
  const transport: DockerTransport = {
    async request(req) {
      calls.push(req);
      if (req.path.startsWith("/images/")) return response(200, "{}");
      if (req.path === "/containers/create")
        return response(201, '{"Id":"box"}');
      if (req.path === "/containers/box/start") return response(204);
      if (req.path === "/containers/box/exec") {
        const script = (req.body as { Cmd: string[] }).Cmd[2];
        scripts.push(script);
        result = scriptResult(script);
        return response(201, '{"Id":"exec1"}');
      }
      if (req.path === "/exec/exec1/start")
        return {
          status: 200,
          body: [frame(1, result.out ?? ""), frame(2, result.err ?? "")],
        };
      if (req.path === "/exec/exec1/json")
        return response(
          200,
          JSON.stringify({ ExitCode: result.code ?? 0, Running: false }),
        );
      if (req.method === "DELETE") return response(404);
      throw Error("Unexpected Docker request");
    },
  };
  const adapter = createDockerAdapter({ transport, networkMode: "none" }, {});
  return {
    calls,
    scripts,
    adapter,
    transport,
    connect: () => adapter.connectSessionSandbox!("box", enabled),
  };
}

describe("Docker configuration and routing", () => {
  it("uses platform sockets and explicit endpoints", () => {
    expect(parseDockerHost(undefined, "linux")).toEqual({
      socketPath: "/var/run/docker.sock",
    });
    expect(parseDockerHost(undefined, "win32")).toEqual({
      socketPath: "\\\\.\\pipe\\docker_engine",
    });
    expect(parseDockerHost("npipe:////./pipe/other")).toEqual({
      socketPath: "\\\\.\\pipe\\other",
    });
    expect(parseDockerHost("unix:///tmp/docker.sock")).toEqual({
      socketPath: "/tmp/docker.sock",
    });
    expect(parseDockerHost("tcp://localhost:2376")).toEqual({
      protocol: "http:",
      hostname: "localhost",
      port: 2376,
    });
    expect(parseDockerHost("http://[::1]")).toEqual({
      protocol: "http:",
      hostname: "::1",
      port: 80,
    });
    expect(parseDockerHost("https://engine")).toEqual({
      protocol: "https:",
      hostname: "engine",
      port: 443,
    });
    expect(() => parseDockerHost("ssh://engine")).toThrow(ProviderAdapterError);
  });

  it("requires explicit opt-in including with byokOnly", async () => {
    for (const flag of [undefined, "false", "yes", "0", "1", " TRUE "]) {
      const env = { KUBIK_DOCKER_ENABLED: flag, DOCKER_HOST: "http://engine" };
      expect(isProviderConfiguredWithEnv("docker", undefined, env)).toBe(
        flag === "1" || flag === " TRUE ",
      );
      expect(
        isProviderConfiguredWithEnv("docker", { byokOnly: true }, env),
      ).toBe(false);
      expect(
        isProviderConfiguredWithEnv(
          "docker",
          { ...enabled, byokOnly: true },
          env,
        ),
      ).toBe(true);
    }
    const { adapter, calls } = engine();
    await expect(
      adapter.create(run, { dockerHost: "http://engine" }),
    ).rejects.toMatchObject({ failureClass: "setup" });
    expect(calls).toHaveLength(0);
  });

  it("prefers free Docker over faster paid Providers and keeps it eligible when the cloud budget is spent", () => {
    const providers = [
      makeProvider("daytona"),
      { ...makeProvider("docker"), medianBootMs: 30000 },
    ];
    const policy = {
      strategy: "cheapest" as const,
      chain: DEFAULT_ROUTING_CHAIN,
      quickFallbackMs: 2000,
    };
    const preview = computeRoutePreview({ providers, policy });
    expect(preview).toMatchObject({
      providerId: "docker",
      estimatedCostUsd: 0,
    });
    expect(preview.candidates.map((p) => p.providerId)).toEqual([
      "docker",
      "daytona",
    ]);
    expect(
      computeRoutePreview({ providers, policy, budgetExhaustedForReal: true })
        .candidates,
    ).toEqual([preview.candidates[0]]);
    expect(
      computeRoutePreview({
        providers,
        policy: { ...policy, strategy: "failover_chain" },
      }).providerId,
    ).toBe("daytona");
    expect(DEFAULT_ROUTING_CHAIN.at(-1)).toBe("docker");
  });

  it("uses the lazy Node HTTP transport for an explicitly configured host", async () => {
    const paths: string[] = [];
    const server = createServer((req, res) => {
      paths.push(req.url!);
      req.resume();
      if (req.url === "/containers/create") res.end('{"Id":"box"}');
      else if (req.url === "/containers/box/exec") res.end('{"Id":"job"}');
      else if (req.url === "/exec/job/start") res.end(frame(1, "ok"));
      else if (req.url === "/exec/job/json") res.end('{"ExitCode":0}');
      else res.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string")
        throw Error("Expected TCP port");
      const adapter = createDockerAdapter(
        {},
        {
          KUBIK_DOCKER_ENABLED: "1",
          DOCKER_HOST: `tcp://127.0.0.1:${address.port}`,
          KUBIK_DOCKER_IMAGE: "custom:1",
        },
      );
      const handle = await adapter.create(run);
      expect(await handle.exec("true", { timeoutSeconds: 3 })).toMatchObject({
        stdout: "ok",
        exitCode: 0,
      });
      await handle.kill();
      expect(paths[0]).toBe("/images/custom%3A1/json");
      expect(paths.at(-1)).toBe("/containers/box?force=true&v=true");
    } finally {
      server.close();
    }
  });
});

describe("Docker Engine", () => {
  it("demultiplexes split headers, empty frames and interleaved split UTF-8", async () => {
    const rune = Buffer.from("🐋");
    const bytes = Buffer.concat([
      frame(1, rune.subarray(0, 2)),
      frame(2, "err"),
      frame(2, ""),
      frame(1, rune.subarray(2)),
      frame(1, "!"),
    ]);
    const stdout: string[] = [];
    const stderr: string[] = [];
    const result = await demuxDockerStream(
      Array.from(bytes, (b) => Uint8Array.of(b)),
      { onStdout: (s) => stdout.push(s), onStderr: (s) => stderr.push(s) },
    );
    expect(result).toEqual({ stdout: "🐋!", stderr: "err" });
    expect(stdout.join("")).toBe(result.stdout);
    expect(stderr.join("")).toBe(result.stderr);
    await expect(
      demuxDockerStream(bytes.subarray(0, -1)),
    ).rejects.toMatchObject({ status: 502 });
    await expect(demuxDockerStream(frame(3, "error"))).rejects.toMatchObject({
      status: 502,
    });
  });

  it.each([undefined, ...SANDBOX_SIZES])(
    "maps %s to hardened limits and an isolated workspace",
    async (size) => {
      const { adapter, calls } = engine();
      const entry = size
        ? DOCKER_PROVIDER_DESCRIPTOR.sizeTable.sizes[size]
        : undefined;
      const { vcpu, memoryGb } = SANDBOX_SIZE_MINIMUMS[size ?? "small"];
      const handle = await adapter.createSessionSandbox!(
        { ...session, size: entry },
        enabled,
      );
      expect(calls[1]).toMatchObject({
        path: "/containers/create",
        method: "POST",
        body: {
          WorkingDir: "/workspace",
          Image: "debian:bookworm-slim",
          Entrypoint: [""],
          Labels: {
            "kubik.managed": "true",
            "kubik.create-nonce": expect.any(String),
            "kubik.session-id": "sess1",
          },
          Cmd: [
            "sh",
            "-c",
            "mkdir -p /workspace && while :; do sleep 3600; done",
          ],
          HostConfig: {
            Binds: [],
            NetworkMode: "none",
            CapDrop: ["ALL"],
            SecurityOpt: ["no-new-privileges:true"],
            PidsLimit: 256,
            NanoCpus: vcpu * 1e9,
            Memory: memoryGb * 2 ** 30,
            MemorySwap: memoryGb * 2 ** 30,
          },
        },
      });
      expect(await handle.getUsageSummary!()).toEqual({
        costUsd: 0,
        exact: true,
      });
      expect(await handle.renewTtl(600)).toMatchObject({
        providerRenewed: false,
      });
      await handle.kill();
      await adapter.killByRef(handle.nativeId, enabled);
      expect(calls.slice(-2).map((c) => [c.method, c.path])).toEqual(
        Array(2).fill(["DELETE", "/containers/box?force=true&v=true"]),
      );
    },
  );

  it("pulls a missing pinned image and honors the runtime and explicit image overrides", async () => {
    const { transport, calls } = engine();
    const request = vi.fn(async (req: Request) =>
      req.method === "GET" ? response(404) : transport.request(req),
    );
    const adapter = createDockerAdapter(
      { transport: { request }, defaultImage: "override:1" },
      {},
    );
    await adapter.createSessionSandbox!(
      { ...session, image: "library/node:22" },
      enabled,
    );
    expect(request.mock.calls[1][0]).toMatchObject({
      path: "/images/create?fromImage=library%2Fnode%3A22",
      method: "POST",
    });
    expect(calls[1].body).toMatchObject({ Image: "library/node:22" });
    await adapter.create(run, enabled);
    expect(calls.at(-2)?.body).toMatchObject({
      Image: "override:1",
      Labels: { "kubik.run-id": "run1" },
    });
    await createDockerAdapter({ transport }, {}).create(
      { ...run, runtime: "python" },
      enabled,
    );
    expect(calls.at(-2)?.body).toMatchObject({ Image: "python:3.12-slim" });
  });

  it.each([
    [400, "invalid reference", "setup"],
    [404, "missing", "setup"],
    [422, "not pullable", "setup"],
    [500, "daemon internal error", "infra"],
    [503, "unavailable", "infra"],
    [429, "rate limit", "infra"],
    [400, "not enough memory", "infra"],
    [
      200,
      '{"status":"pulling"}\n{"errorDetail":{"message":"manifest unknown"}}\n',
      "setup",
    ],
    [200, '{"error":"no space left on device"}', "infra"],
    [200, '{"error":"dial tcp: network is unreachable"}', "infra"],
  ] as const)(
    "classifies pull %s %s as %s",
    async (status, text, failureClass) => {
      const adapter = createDockerAdapter(
        {
          transport: {
            request: async (req) =>
              req.method === "GET" ? response(404) : response(status, text),
          },
        },
        {},
      );
      await expect(adapter.create(run, enabled)).rejects.toMatchObject({
        providerId: "docker",
        failureClass,
      });
    },
  );

  it.each(["abort", "timeout"])(
    "bounds a stalled pull body on %s",
    async (mode) => {
      const ac = new AbortController();
      let pullSignal: AbortSignal | undefined;
      const adapter = createDockerAdapter(
        {
          transport: {
            async request(req) {
              if (req.method === "GET") return response(404);
              pullSignal = req.signal;
              return {
                status: 200,
                body: (async function* () {
                  yield Buffer.from('{"status":"pulling"}\n');
                  if (mode === "abort") ac.abort();
                  await new Promise(() => {});
                })(),
              };
            },
          },
        },
        {},
      );
      await expect(
        adapter.createSessionSandbox!(
          { ...session, signal: ac.signal, createTimeoutMs: 50 },
          enabled,
        ),
      ).rejects.toMatchObject({
        failureClass: "infra",
        status: mode === "abort" ? 499 : 504,
      });
      expect(pullSignal?.aborted).toBe(true);
    },
  );

  it.each(["abort", "timeout", "error"])(
    "recovers only the matching create nonce after %s",
    async (mode) => {
      const ac = new AbortController();
      const deleted: string[] = [];
      let nonce = "";
      let query = "";
      const adapter = createDockerAdapter(
        {
          transport: {
            async request(req) {
              if (req.path.startsWith("/images/")) return response();
              if (req.path === "/containers/create") {
                nonce = (req.body as { Labels: Record<string, string> }).Labels[
                  "kubik.create-nonce"
                ];
                if (mode === "error") return response(503);
                if (mode === "abort") ac.abort();
                return new Promise<never>(() => {});
              }
              if (req.method === "DELETE") {
                deleted.push(req.path);
                return response(204);
              }
              query = decodeURIComponent(req.path);
              return response(
                200,
                JSON.stringify([
                  { Id: "orphan", Labels: { "kubik.create-nonce": nonce } },
                  { Id: "other", Labels: {} },
                ]),
              );
            },
          },
        },
        {},
      );
      await expect(
        adapter.create(
          { ...run, signal: ac.signal, createTimeoutMs: 40 },
          enabled,
        ),
      ).rejects.toMatchObject({ failureClass: "infra" });
      await vi.waitFor(() =>
        expect(deleted).toEqual(["/containers/orphan?force=true&v=true"]),
      );
      expect(query).toContain(`kubik.create-nonce=${nonce}`);
    },
  );
});

describe("Docker Session commands and transfers", () => {
  it("streams stdout/stderr and returns the inspected exit code with cwd", async () => {
    const { connect, calls, scripts } = engine(() => ({
      out: "hi",
      err: "oops",
      code: 7,
    }));
    const handle = await connect();
    const onStdout = vi.fn(),
      onStderr = vi.fn();
    expect(
      await handle.exec("exit 7", {
        timeoutSeconds: 2,
        cwd: "/tmp/path",
        onStdout,
        onStderr,
      }),
    ).toMatchObject({ exitCode: 7, stdout: "hi", stderr: "oops" });
    expect(calls[0].body).toMatchObject({
      WorkingDir: "/tmp/path",
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
    });
    expect(calls[1].body).toEqual({ Detach: false, Tty: false });
    expect(scripts[0]).toContain("setsid --wait");
    expect(scripts[0]).toContain("elif command -v setsid >/dev/null 2>&1;");
    expect(scripts[0]).toContain("( setsid sh -c");
    expect(scripts[0]).toContain("else\n  sh -c");
    expect(scripts[0]).toContain("if command -v bash >/dev/null 2>&1;");
    expect(onStdout).toHaveBeenCalledWith("hi");
    expect(onStderr).toHaveBeenCalledWith("oops");
  });

  it.each(["abort", "timeout"])(
    "kills the process group before returning 408 on %s",
    async (mode) => {
      const ac = new AbortController();
      const { connect, transport, scripts, calls } = engine();
      const send = transport.request.bind(transport);
      transport.request = async (req) => {
        if (req.path.endsWith("/start") && scripts.length === 1) {
          if (mode === "abort") ac.abort();
          return new Promise<never>(() => {});
        }
        return send(req);
      };
      const handle = await connect();
      await expect(
        handle.exec("sleep 90", { timeoutSeconds: 0.04, signal: ac.signal }),
      ).rejects.toMatchObject({ failureClass: "command", status: 408 });
      expect(scripts[1]).toContain(
        scripts[0].match(/\/tmp\/\.kubik-pgid-[\w-]+/)![0],
      );
      expect(scripts[1]).toMatch(/kill -TERM[\s\S]*kill -KILL/);
      expect(calls.at(-1)?.path).toBe("/exec/exec1/json");
    },
  );

  it("reads status first, drains bounded slices, and cleans up even on kill failure", async () => {
    const { connect, scripts } = engine((script) => {
      if (script.includes("setsid")) return { out: "42\n" };
      if (script.includes("kill -0")) return { out: "7\n" };
      if (script.includes("iflag=")) return { out: "OUT 5 YWJjZA==\nERR 0 \n" };
      if (script.includes("kill -TERM")) return { code: 1 };
      return {};
    });
    const handle = await connect();
    const { remoteCommandRef, pid } = await handle.startDetached("echo hello", {
      cmdId: "job1",
      cwd: "/tmp/a",
    });
    expect(pid).toBe(42);
    expect(scripts[0]).toContain('echo $$ > "$d/pid.tmp"');
    expect(scripts[0]).toContain("/tmp/a");
    expect(await handle.pollDetached(remoteCommandRef, poll)).toMatchObject({
      status: "exited",
      exitCode: 7,
      stdoutChunk: "abcd",
      nextStdoutOffset: 5,
    });
    expect(scripts[1]).toContain("kill -0");
    expect(scripts[2]).toContain("iflag=skip_bytes,count_bytes skip=1 count=4");
    expect(scripts[2]).toContain("tail -c +2");
    await expect(handle.killDetached(remoteCommandRef)).rejects.toMatchObject({
      status: 502,
    });
    expect(scripts[3]).toContain("kill -KILL");
    expect(scripts[4]).toContain("rm -rf -- '/tmp/.kubik-logs/job1'");
  });

  it.each(["status", "slice", "malformed"])(
    "fails closed on %s probe failures",
    async (mode) => {
      const { connect, scripts } = engine((script) =>
        script.includes("kill -0")
          ? { out: "running", code: mode === "status" ? 1 : 0 }
          : {
              out: mode === "malformed" ? "" : "OUT 0 \nERR 0 \n",
              code: mode === "slice" ? 1 : 0,
            },
      );
      const handle = await connect();
      await expect(handle.pollDetached("job1", poll)).rejects.toMatchObject({
        status: 502,
      });
      expect(scripts).toHaveLength(mode === "status" ? 1 : 2);
    },
  );

  it.each(["file", "archive"])(
    "rejects nonzero, malformed or oversized %s probes without downloading",
    async (kind) => {
      for (const [code, out, status] of [
        [1, "1", 502],
        [0, "", 502],
        [0, "100", 413],
      ] as const) {
        const { connect, scripts } = engine((script) =>
          script.includes("wc -c") ? { code, out } : {},
        );
        const handle = await connect();
        const result =
          kind === "file"
            ? handle.readFile("/tmp/file", 10)
            : handle.downloadArchive("/tmp/dir", 10);
        await expect(result).rejects.toMatchObject({ status });
        expect(scripts.some((s) => s.includes("head -c"))).toBe(false);
        if (kind === "archive") expect(scripts.at(-1)).toContain("rm -f");
      }
    },
  );

  it("limits uploads, checks commands, and rechecks bytes after a successful probe", async () => {
    const { connect, scripts } = engine((script) => {
      if (script.includes("wc -c")) return { out: "2" };
      if (script.includes("head -c")) return { out: "AP8=" };
      if (script.includes("fail")) return { code: 1 };
      return {};
    });
    const handle = await connect();
    const bytes = Uint8Array.of(0, 255);
    const huge = new Uint8Array(MAX_SESSION_TRANSFER_BYTES + 1);
    await expect(handle.writeFile("/tmp/test", huge)).rejects.toMatchObject({
      status: 413,
    });
    await expect(handle.uploadArchive("/tmp/test", huge)).rejects.toMatchObject(
      { status: 413 },
    );
    expect(scripts).toHaveLength(0);
    await handle.writeFile("/tmp/test", bytes);
    expect(scripts.at(-1)).toContain("AP8=");
    expect(await handle.readFile("/tmp/test", 2)).toEqual(bytes);
    expect(await handle.downloadArchive("/tmp/test", 2)).toEqual(bytes);
    await handle.uploadArchive(
      "/tmp/test",
      await createTarGz([{ path: "test", bytes }]),
    );
    expect(scripts.at(-2)).toContain("tar -xzf");
    await expect(handle.writeFile("/tmp/fail", bytes)).rejects.toMatchObject({
      status: 502,
    });
    const growing = await engine((script) => ({
      out: script.includes("wc -c") ? "1" : "AP8=",
    })).connect();
    await expect(growing.readFile("/tmp/test", 1)).rejects.toMatchObject({
      status: 413,
    });
  });

  it("validates unix socket paths, upgrades tcp TLS, caps demux bytes, classifies pull errors, and preserves original errors on cleanup failure", async () => {
    expect(() => parseDockerHost("unix:///")).toThrow(/Invalid Docker host/);
    expect(() => parseDockerHost("unix:///var/run/a\nb.sock")).toThrow(
      /Invalid Docker host/,
    );
    expect(parseDockerHost("tcp://127.0.0.1", "linux", true)).toEqual({
      protocol: "https:",
      hostname: "127.0.0.1",
      port: 2376,
    });

    await expect(
      demuxDockerStream(frame(1, "1234567890"), { maxBytes: 5 }),
    ).rejects.toMatchObject({
      failureClass: "infra",
      message: "Oversized Docker stream output",
    });

    // Image named with "cpu" failing with manifest unknown must stay setup, not infra.
    const cpuImageAdapter = createDockerAdapter(
      {
        transport: {
          async request(req) {
            if (req.path.startsWith("/images/") && req.method === "GET") {
              return response(404, "no such image");
            }
            if (req.path.startsWith("/images/create")) {
              return response(
                200,
                '{"status":"Pulling"}\n{"errorDetail":{"message":"manifest unknown: org/cpu-app:bad"}}\n',
              );
            }
            return response(500, "unexpected");
          },
        },
      },
      { KUBIK_DOCKER_ENABLED: "1" },
    );
    await expect(
      cpuImageAdapter.createSessionSandbox!({
        sessionId: "sess-cpu-img",
        ttlSeconds: 600,
        maxTtlSeconds: 3600,
        attemptNumber: 1,
        image: "org/cpu-app:bad",
      }),
    ).rejects.toMatchObject({ failureClass: "setup", status: 422 });

    // Docker Hub HTTP-200 JSON pull stream rate limit must classify as infra.
    const rateLimitedAdapter = createDockerAdapter(
      {
        transport: {
          async request(req) {
            if (req.path.startsWith("/images/") && req.method === "GET") {
              return response(404, "no such image");
            }
            return response(
              200,
              '{"error":"toomanyrequests: You have reached your pull rate limit"}\n',
            );
          },
        },
      },
      { KUBIK_DOCKER_ENABLED: "1" },
    );
    await expect(
      rateLimitedAdapter.create({
        runId: "run-rl",
        attemptNumber: 1,
        timeoutSeconds: 30,
      }),
    ).rejects.toMatchObject({ failureClass: "infra" });

    // Cleanup failure in finally must not mask original 413 error.
    const masked = await engine((script) => {
      if (script.includes("wc -c")) return { out: "100" };
      if (script.includes("rm -f")) return { code: 1 };
      return {};
    }).connect();
    await expect(masked.downloadArchive("/tmp/dir", 10)).rejects.toMatchObject({
      status: 413,
    });
  });
});
