import type { SpritesFetch } from "@kubik-dev/sdk/providers/sprites";
import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../_generated/server";
import type { SandboxCreateSpec, SessionCreateSpec } from "./adapter";
import { getNodeProviderAdapter } from "./nodeRegistry";
import { createSpritesAdapter } from "./sprites";

const TOKEN = "fm2_test_token_0123456789abcdef";
const credentials = { spritesToken: TOKEN, byokOnly: true };

const runSpec: SandboxCreateSpec = {
  runId: "run-sprites",
  attemptNumber: 2,
  timeoutSeconds: 30,
};

const sessionSpec: SessionCreateSpec = {
  sessionId: "session-sprites",
  attemptNumber: 1,
  ttlSeconds: 300,
  maxTtlSeconds: 3600,
};

type FakeCommandResult = {
  exitCode: number;
  stdout?: string;
  stderr?: string;
};

interface FakeRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  authorization: string | undefined;
  json: Record<string, unknown>;
}

function fakeSprites(onExec?: (command: string) => FakeCommandResult | void) {
  const requests: FakeRequest[] = [];
  const usageReports: unknown[] = [];

  const json = (body: unknown) => new Response(JSON.stringify(body));
  const fetchImpl = vi.fn<SpritesFetch>(async (input, init) => {
    const url = new URL(input);
    const request: FakeRequest = {
      method: init?.method ?? "GET",
      path: url.pathname,
      query: url.searchParams,
      authorization: init?.headers?.Authorization,
      json:
        typeof init?.body === "string"
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {},
    };
    requests.push(request);

    if (request.path === "/v1/sprites") {
      return json({ name: request.json.name });
    }
    if (request.path.endsWith("/exec")) {
      const result = onExec?.(String(request.json.command)) ?? { exitCode: 0 };
      const events: unknown[] = [];
      for (const stream of ["stdout", "stderr"] as const) {
        const text = result[stream];
        if (!text) continue;
        // Two events per stream so output is exercised as a stream.
        const middle = Math.ceil(text.length / 2);
        for (const slice of [text.slice(0, middle), text.slice(middle)]) {
          if (slice) {
            events.push({
              type: stream,
              encoding: "base64",
              data: btoa(slice),
            });
          }
        }
      }
      events.push({ type: "exec", exit_status: result.exitCode });
      return new Response(
        events.map((event) => JSON.stringify(event)).join("\n"),
      );
    }
    if (request.path.endsWith("/fs/write")) {
      return json({ size: (init?.body as Uint8Array).byteLength });
    }
    if (request.path.includes("/services/")) return new Response("");
    if (request.path.endsWith("/keep-awake")) return json({});
    if (request.path.startsWith("/v1/usage/"))
      return json(usageReports.shift());
    if (request.method === "DELETE") return new Response(null, { status: 204 });
    if (request.method === "PUT") {
      const settings = request.json.url_settings as {
        services: Record<string, unknown>;
      };
      const service = Object.keys(settings.services)[0];
      const port = Number(service.replace("kubik-", ""));
      return json({
        name: "kubik-sprite",
        services: {
          [service]: {
            exposure: "public",
            public_url: `https://${service}.sprites.app`,
            endpoint: { port },
          },
        },
      });
    }
    return json({ name: "kubik-sprite", status: "running" });
  });

  return {
    adapter: createSpritesAdapter(fetchImpl),
    fetchImpl,
    requests,
    usageReports,
    creates: () => requests.filter((r) => r.path === "/v1/sprites"),
    commands: () =>
      requests
        .filter((r) => r.path.endsWith("/exec"))
        .map((r) => String(r.json.command)),
  };
}

describe("Sprites Convex provider adapter", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("is registered in the Node registry", () => {
    expect(getNodeProviderAdapter("sprites").descriptor).toMatchObject({
      id: "sprites",
      name: "Fly.io Sprites",
      imageKind: "oci",
    });
  });

  it("uses the BYOK token or SPRITES_TOKEN, and byokOnly never falls back to the env token", async () => {
    vi.stubEnv("SPRITES_TOKEN", "fm2_deployment_token_0123456789abc");
    const fake = fakeSprites();
    expect(env.SPRITES_TOKEN).toBe("fm2_deployment_token_0123456789abc");
    expect(fake.adapter.configured()).toBe(true);
    expect(fake.adapter.configured({ byokOnly: true })).toBe(false);
    await expect(
      fake.adapter.create(runSpec, { byokOnly: true }),
    ).rejects.toMatchObject({ failureClass: "setup", status: 401 });
    expect(fake.fetchImpl).not.toHaveBeenCalled();

    await fake.adapter.create(runSpec);
    await fake.adapter.create(runSpec, credentials);
    expect(fake.creates().map((r) => r.authorization)).toEqual([
      "Bearer fm2_deployment_token_0123456789abc",
      `Bearer ${TOKEN}`,
    ]);
  });

  it("creates a Run Sprite, streams exec output, and deletes it", async () => {
    const fake = fakeSprites(() => ({
      exitCode: 7,
      stdout: "line 1\nline 2\n",
      stderr: "warning\n",
    }));
    const handle = await fake.adapter.create(runSpec, credentials);
    expect(handle.nativeId).toMatch(/^kubik-run-nxsprites|^kubik-run-/);
    expect(fake.creates()[0].json.config).toMatchObject({
      max_cpus: 1,
      max_ram_gb: 2,
      ephemeral_disk: true,
    });

    const onStdout = vi.fn();
    const onStderr = vi.fn();
    await expect(
      handle.exec("printf hello; exit 7", {
        timeoutSeconds: 2.1,
        onStdout,
        onStderr,
      }),
    ).resolves.toMatchObject({
      stdout: "line 1\nline 2\n",
      stderr: "warning\n",
      exitCode: 7,
    });
    expect(fake.commands()[0]).toContain("printf hello; exit 7");
    expect(onStdout.mock.calls).toEqual([["line 1\n"], ["line 2\n"]]);
    expect(onStderr.mock.calls.map((call) => call[0]).join("")).toBe(
      "warning\n",
    );

    await handle.kill();
    expect(fake.requests.at(-1)).toMatchObject({
      method: "DELETE",
      path: `/v1/sprites/${handle.nativeId}`,
    });
  });

  it("pins each Sandbox Size on create and boots a pinned OCI image", async () => {
    const fake = fakeSprites();
    const sizes = ["small", "medium", "large", "xlarge"] as const;
    for (const name of sizes) {
      const size = fake.adapter.descriptor.sizeTable.sizes[name]!;
      await fake.adapter.create({ ...runSpec, size }, credentials);
    }
    expect(fake.creates().map((r) => r.json.config)).toMatchObject([
      { max_cpus: 1, max_ram_gb: 2 },
      { max_cpus: 2, max_ram_gb: 4 },
      { max_cpus: 4, max_ram_gb: 8 },
      { max_cpus: 8, max_ram_gb: 16 },
    ]);

    await fake.adapter.createSessionSandbox!(
      { ...sessionSpec, image: "node:22-bookworm-slim" },
      credentials,
    );
    expect(fake.creates().at(-1)!.json.config).toMatchObject({
      image_url: "node:22-bookworm-slim",
      idle_timeout_ms: 3_600_000,
    });

    const before = fake.creates().length;
    await expect(
      fake.adapter.createSessionSandbox!(
        { ...sessionSpec, image: "node:latest" },
        credentials,
      ),
    ).rejects.toMatchObject({ failureClass: "setup", status: 400 });
    expect(fake.creates()).toHaveLength(before);
  });

  it("starts, polls and kills detached commands through the guest job directory", async () => {
    const fake = fakeSprites((command) => {
      if (command.includes('echo "STATUS $st"')) {
        return {
          exitCode: 0,
          stdout: "STATUS exited 7\nOUT 3 aGkK\nERR 5 d2Fybgo=\n",
        };
      }
      if (command.includes("setsid")) return { exitCode: 0, stdout: "4242\n" };
    });
    const session = await fake.adapter.connectSessionSandbox!(
      "kubik-sprite",
      credentials,
    );

    const started = await session.startDetached("printf 'hi\\n'", {
      cmdId: "job-sprites",
      cwd: "/tmp",
    });
    expect(started).toEqual({
      remoteCommandRef: "job-sprites:4242",
      pid: 4242,
    });
    expect(fake.commands()[0]).toContain("/tmp/.kubik-jobs/job-sprites");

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
    });

    await session.killDetached(started.remoteCommandRef);
    expect(fake.commands().at(-1)).toContain("kill -TERM -4242 4242");
  });

  it("writes files through a staging directory and reads them back in full", async () => {
    const fake = fakeSprites((command) => {
      if (command.startsWith("tail -c")) {
        return { exitCode: 0, stdout: btoa("abc") };
      }
      if (command.includes("MISSING")) return { exitCode: 0, stdout: "3\n" };
    });
    const session = await fake.adapter.connectSessionSandbox!(
      "kubik-sprite",
      credentials,
    );

    await session.writeFile("/tmp/a.txt", new TextEncoder().encode("abc"));
    const upload = fake.requests.find((r) => r.path.endsWith("/fs/write"))!;
    expect(upload.query.get("path")).toMatch(
      /^\/tmp\/\.kubik-upload-.*part\.0$/,
    );
    expect(fake.commands().at(-1)).toContain("/tmp/a.txt");

    await expect(session.readFile("/tmp/a.txt", 1024)).resolves.toEqual(
      new TextEncoder().encode("abc"),
    );
  });

  it("publishes public preview URLs and refuses signed access", async () => {
    const fake = fakeSprites();
    const session = await fake.adapter.connectSessionSandbox!(
      "kubik-sprite",
      credentials,
    );

    await expect(
      session.getPreviewUrl!(3000, { access: "signed" }),
    ).rejects.toMatchObject({ status: 422, code: "preview_unsupported" });
    expect(fake.requests.some((r) => r.method === "PUT")).toBe(false);

    await expect(
      session.getPreviewUrl!(3000, { access: "auto" }),
    ).resolves.toEqual({
      url: "https://kubik-3000.sprites.app",
      access: "public",
      port: 3000,
      expiresAt: null,
    });
  });

  it("renews the TTL with a keep-awake lease", async () => {
    const fake = fakeSprites();
    const session = await fake.adapter.connectSessionSandbox!(
      "kubik-sprite",
      credentials,
    );
    await expect(session.renewTtl(600)).resolves.toMatchObject({
      providerRenewed: true,
    });
    expect(fake.requests.at(-1)).toMatchObject({
      path: "/v1/sprites/kubik-sprite/keep-awake",
      json: { duration_ms: 600_000 },
    });
  });

  it("settles usage only from a final report", async () => {
    const fake = fakeSprites();
    const bucket = {
      last_recorded_at: new Date(Date.now() - 600_000).toISOString(),
      cpu_time_sec: 3600,
      reserved_memory_byte_sec: 0,
      hot_storage_byte_sec: 0,
      storage_byte_sec: 0,
      storage_write_requests: 0,
    };
    fake.usageReports.push(
      { partial: true, usage: [bucket] },
      { partial: true, usage: [bucket] },
    );
    await expect(
      fake.adapter.getUsageByRef!("kubik-sprite", credentials),
    ).resolves.toBeNull();

    fake.usageReports.push(
      { partial: true, usage: [bucket] },
      { partial: false, usage: [bucket] },
    );
    await expect(
      fake.adapter.getUsageByRef!("kubik-sprite", credentials),
    ).resolves.toMatchObject({
      costUsd: 0.0385,
      exact: false,
      vcpuSeconds: 3600,
    });
    expect(fake.requests.at(-1)!.query.get("end")).not.toBeNull();
  });

  it("deletes by ref", async () => {
    const fake = fakeSprites();
    await fake.adapter.killByRef("kubik-sprite", credentials);
    expect(fake.requests).toMatchObject([
      { method: "DELETE", path: "/v1/sprites/kubik-sprite" },
    ]);
  });
});
