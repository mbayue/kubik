import { afterEach, describe, expect, it, vi } from "vitest";
import { createDockerAdapter, type DockerTransport } from "./docker";
import { isProviderConfigured } from "./registry";

const spec = { runId: "test-run", attemptNumber: 1, timeoutSeconds: 30 };

describe("Convex Docker adapter", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("requires operator opt-in even with a host and refuses BYOK", async () => {
    vi.stubEnv("KUBIK_DOCKER_ENABLED", undefined);
    vi.stubEnv("DOCKER_HOST", "tcp://localhost:2375");
    const request = vi.fn<DockerTransport["request"]>();
    const adapter = createDockerAdapter({ request });
    expect(isProviderConfigured("docker")).toBe(false);
    await expect(adapter.create(spec)).rejects.toMatchObject({
      failureClass: "setup",
      status: 403,
    });
    vi.stubEnv("KUBIK_DOCKER_ENABLED", "TRUE");
    expect(isProviderConfigured("docker")).toBe(true);
    expect(isProviderConfigured("docker", { byokOnly: true })).toBe(false);
    await expect(
      adapter.create(spec, { byokOnly: true }),
    ).rejects.toMatchObject({ status: 403 });
    expect(request).not.toHaveBeenCalled();
  });

  it("uses the operator image, splits Docker streams and removes the container at zero cost", async () => {
    vi.stubEnv("KUBIK_DOCKER_ENABLED", "1");
    vi.stubEnv("KUBIK_DOCKER_IMAGE", "example:1");
    const encode = (text: string) => new TextEncoder().encode(text);
    const frame = (stream: 1 | 2, text: string) => {
      const bytes = encode(text);
      const header = new Uint8Array(8);
      header[0] = stream;
      new DataView(header.buffer).setUint32(4, bytes.length);
      return new Uint8Array([...header, ...bytes]);
    };
    const request = vi.fn<DockerTransport["request"]>(async ({ path }) => {
      switch (path) {
        case "/images/example%3A1/json":
        case "/containers/box/start":
        case "/containers/box?force=true&v=true":
          return { status: 200, body: encode("") };
        case "/containers/create":
          return { status: 201, body: encode('{"Id":"box"}') };
        case "/containers/box/exec":
          return { status: 201, body: encode('{"Id":"cmd"}') };
        case "/exec/cmd/start":
          return {
            status: 200,
            body: [frame(1, "out"), frame(2, "err")],
          };
        case "/exec/cmd/json":
          return { status: 200, body: encode('{"ExitCode":0}') };
        default:
          throw new Error("Unexpected Docker request");
      }
    });
    const adapter = createDockerAdapter({ request });
    const handle = await adapter.create(spec);
    expect(request).toHaveBeenCalledWith(
      expect.objectContaining({
        path: "/containers/create",
        body: expect.objectContaining({ Image: "example:1" }),
      }),
    );
    await expect(
      handle.exec("echo out; echo err >&2", { timeoutSeconds: 5 }),
    ).resolves.toMatchObject({
      stdout: "out",
      stderr: "err",
      exitCode: 0,
    });
    await handle.kill();
    expect(request).toHaveBeenLastCalledWith(
      expect.objectContaining({
        method: "DELETE",
        path: "/containers/box?force=true&v=true",
      }),
    );
    await expect(adapter.getUsageByRef!(handle.nativeId)).resolves.toEqual({
      costUsd: 0,
      exact: true,
    });
  });
});
