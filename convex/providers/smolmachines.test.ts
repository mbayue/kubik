import { describe, expect, it, vi } from "vitest";
import { createTarGz } from "../../packages/sdk/src/providers/archive";
import { createSmolmachinesAdapter } from "../../packages/sdk/src/providers/smolmachines";
import { createStreamRedactor } from "../../packages/sdk/src/providers/streamRedactor";

const key = "fake-smol-key";
const credentials = { smolmachinesApiKey: key };
const spec = { runId: "run", attemptNumber: 1, timeoutSeconds: 30 };
const origin = "https://api.smolmachines.com";
const noContent = () => new Response(null, { status: 204 });
const problem = (status: number, detail: string, code = "test_error") =>
  Response.json({ code, detail, retryable: true }, { status });
const machine = () => Response.json({ id: "machine-1", ready: true });

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

function requestBody(body?: RequestInit["body"]): string {
  if (typeof body !== "string") throw new Error("Expected a JSON request body");
  return body;
}

function fixture() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const env = {
    SMOL_CLOUD_TOKEN: key,
    get SMOL_CLOUD_URL(): string {
      throw new Error("The provider must never read an alternate API origin");
    },
  };
  const adapter = createSmolmachinesAdapter(fetch, env);
  return { fetch, adapter };
}

describe("Smol Machines Run adapter", () => {
  it("uses the local token only when allowed and builds a ready, sized Run", async () => {
    const { adapter, fetch } = fixture();
    expect(adapter.configured()).toBe(true);
    expect(adapter.configured({ byokOnly: true })).toBe(false);
    fetch.mockImplementation(async () => machine());
    for (const [size, cpus] of [
      [undefined, 1],
      ["small", 1],
      ["medium", 2],
      ["large", 4],
      ["xlarge", 8],
    ] as const) {
      await adapter.create(
        {
          ...spec,
          size: size ? adapter.descriptor.sizeTable?.sizes[size] : undefined,
        },
        credentials,
      );
      const [url, init] = fetch.mock.lastCall!;
      expect(requestUrl(url)).toBe(origin + "/v1/machines");
      expect(init?.redirect).toBe("error");
      expect(new Headers(init?.headers).get("Authorization")).toBe(
        "Bearer " + key,
      );
      expect(requestBody(init?.body)).not.toContain(key);
      expect(JSON.parse(requestBody(init?.body))).toMatchObject({
        name: expect.stringMatching(/^kubik-/),
        labels: { "kubik-create": expect.any(String), "smol.recovery": "off" },
        source: {
          type: "image",
          arch: "amd64",
          reference:
            "docker.io/library/node:22-bookworm-slim@sha256:c88745c2d38bc82ba20d2bdfdb18423b1d2b8968dbcfc6dbae140044ed14b31e",
        },
        resources: { cpus, memoryMb: cpus * 2048 },
        command: ["sh", "-c", expect.stringContaining("sleep")],
        start: true,
        waitReady: true,
        ephemeral: true,
        autoStopSeconds: 0,
        network: { mode: "open" },
        ttlSeconds: 90,
      });
    }
    const names = fetch.mock.calls.map(
      ([, init]) => JSON.parse(requestBody(init?.body)).name,
    );
    expect(new Set(names).size).toBe(names.length);
  });

  it.each([
    [400, "bad request", "setup"],
    [401, "bad key", "setup"],
    [402, "out of credit", "infra"],
    [404, "missing", "setup"],

    [422, "registry pull refused", "setup"],
    [422, "invalid labels", "setup"],
    [422, "concurrency limit reached", "infra"],
    [422, "requested size exceeds your plan", "infra"],
    [422, "no ready amd64 node", "infra"],
  ])("classifies %s %s as %s", async (status, detail, failureClass) => {
    const { adapter, fetch } = fixture();
    fetch.mockResolvedValueOnce(problem(status, detail));
    await expect(adapter.create(spec, credentials)).rejects.toMatchObject({
      status,
      failureClass,
      message: expect.stringContaining(detail),
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("retries a failed network GET and classifies exhausted HTTP failures", async () => {
    const { adapter, fetch } = fixture();
    fetch
      .mockRejectedValueOnce(new Error("network failure"))
      .mockResolvedValueOnce(
        Response.json({ id: "machine-1", state: "stopped" }),
      )
      .mockResolvedValueOnce(
        Response.json({
          usage: { totalUptimeSeconds: 1, cpuHours: 0, memoryGbHours: 0 },
          cost: { totalMicros: 1 },
        }),
      );
    await expect(
      adapter.getUsageByRef!("machine-1", credentials),
    ).resolves.toMatchObject({ costUsd: 0.000001 });
    expect(fetch).toHaveBeenCalledTimes(3);
    for (const status of [429, 500, 503]) {
      fetch.mockImplementation(
        async () =>
          new Response(JSON.stringify({ detail: "failure" }), {
            status,
            headers: { "Retry-After": "0" },
          }),
      );
      await expect(
        adapter.getUsageByRef!("machine-1", credentials),
      ).rejects.toMatchObject({ status, failureClass: "infra" });
    }
  });

  it("refuses redirects even if the transport returns one", async () => {
    const { adapter, fetch } = fixture();
    fetch.mockResolvedValueOnce(
      new Response(null, {
        status: 307,
        headers: { Location: "https://elsewhere.invalid" },
      }),
    );
    await expect(
      adapter.getUsageByRef!("machine-1", credentials),
    ).rejects.toMatchObject({ status: 307 });
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(requestUrl(fetch.mock.calls[0][0])).toContain(origin);
  });

  it("waits for Retry-After before retrying a rate-limited request", async () => {
    const { adapter, fetch } = fixture();
    const requestTimes: number[] = [];
    fetch.mockImplementation(async () => {
      requestTimes.push(performance.now());
      return requestTimes.length === 1
        ? new Response(null, { status: 429, headers: { "Retry-After": "1" } })
        : noContent();
    });
    await adapter.killByRef("machine-1");
    expect(requestTimes).toHaveLength(2);
    expect(requestTimes[1] - requestTimes[0]).toBeGreaterThanOrEqual(995);
  });

  it("retries 429 on create, but retries transient 5xx only on idempotent requests", async () => {
    const { adapter, fetch } = fixture();
    fetch
      .mockResolvedValueOnce(
        new Response(null, { status: 429, headers: { "Retry-After": "0" } }),
      )
      .mockResolvedValueOnce(machine())
      .mockResolvedValueOnce(problem(502, "bad gateway"))
      .mockResolvedValueOnce(noContent());
    const handle = await adapter.create(spec, credentials);
    await handle.kill();
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual([
      "POST",
      "POST",
      "DELETE",
      "DELETE",
    ]);
    expect(fetch.mock.calls[0][1]?.body).toBe(fetch.mock.calls[1][1]?.body);
    fetch.mockResolvedValueOnce(
      problem(503, "interrupted", "machine_interrupted"),
    );
    await expect(
      adapter.killByRef("machine-1", credentials),
    ).rejects.toMatchObject({ status: 503 });
    expect(fetch).toHaveBeenCalledTimes(5);
  });

  it.each(["409", "timeout", "abort", "503"] as const)(
    "reconciles an ambiguous %s create by exact name",
    async (mode) => {
      const { adapter, fetch } = fixture();
      const controller = new AbortController();
      let name = "";
      fetch.mockImplementation(async (url, init) => {
        const path = new URL(requestUrl(url));
        if (init?.method === "POST") {
          name = JSON.parse(requestBody(init.body)).name;
          if (mode === "409") return problem(409, "name conflict");
          if (mode === "503") return problem(503, "unavailable");
          if (mode === "abort") controller.abort();
          return new Promise((_resolve, reject) => {
            if (init.signal?.aborted) reject(new Error("Fetch aborted"));
            else
              init.signal?.addEventListener(
                "abort",
                () => reject(new Error("Fetch aborted")),
                { once: true },
              );
          });
        }
        if (init?.method === "GET") {
          expect(path.searchParams.get("name")).toBe(name);
          return Response.json([
            { id: "foreign", name: name + "-similar" },
            { id: "owned", name },
          ]);
        }
        expect(path.pathname).toBe("/v1/machines/owned");
        return noContent();
      });
      const track =
        vi.fn<
          NonNullable<
            Parameters<typeof adapter.create>[0]["trackPendingCleanup"]
          >
        >();
      await expect(
        adapter.create(
          {
            ...spec,
            signal: controller.signal,
            trackPendingCleanup: track,
            createTimeoutMs: mode === "timeout" ? 10 : 1000,
          },
          credentials,
        ),
      ).rejects.toMatchObject({
        status: mode === "409" ? 409 : mode === "503" ? 503 : 408,
      });
      expect(track).toHaveBeenCalledOnce();
      const [report, metadata] = track.mock.calls[0];
      expect(metadata).toMatchObject({
        provider: "smolmachines",
        target: name,
      });
      await expect(report).resolves.toMatchObject({
        status: "settled",
        deleted: 1,
        foreign: 1,
      });
      expect(
        fetch.mock.calls.filter(([, init]) => init?.method === "POST"),
      ).toHaveLength(1);
    },
  );

  it("retries a failed network poll without restarting the command", async () => {
    const { adapter, fetch } = fixture();
    fetch
      .mockResolvedValueOnce(machine())
      .mockResolvedValueOnce(
        Response.json({ done: false, next: 0, output: [] }),
      )
      .mockRejectedValueOnce(new Error("network failure"))
      .mockResolvedValueOnce(
        Response.json({ done: true, next: 0, output: [], exitCode: 0 }),
      )
      .mockResolvedValueOnce(noContent());
    const handle = await adapter.create(spec, credentials);
    await expect(
      handle.exec("true", { timeoutSeconds: 30 }),
    ).resolves.toMatchObject({ exitCode: 0 });
    expect(fetch.mock.calls.map(([, init]) => init?.method)).toEqual([
      "POST",
      "POST",
      "GET",
      "GET",
      "DELETE",
    ]);
    expect(requestUrl(fetch.mock.calls[2][0])).toBe(
      requestUrl(fetch.mock.calls[3][0]),
    );
  });

  it("drains output with a shared cursor and preserves stream boundaries and timeout exit", async () => {
    const { adapter, fetch } = fixture();
    fetch
      .mockResolvedValueOnce(machine())
      .mockResolvedValueOnce(
        Response.json({
          done: false,
          next: 1,
          output: [{ stream: "stdout", data: "4g==" }],
        }),
      )
      .mockResolvedValueOnce(
        Response.json({
          done: true,
          exitCode: 124,
          next: 5,
          output: [
            { stream: "stderr", data: "IQ==" },
            { stream: "stdout", data: "gqwK" },
          ],
        }),
      )
      .mockResolvedValueOnce(noContent());
    const handle = await adapter.create(spec, credentials);
    const onStdout = vi.fn();
    const onStderr = vi.fn();
    await expect(
      handle.exec("sleep 50", { timeoutSeconds: 30, onStdout, onStderr }),
    ).resolves.toMatchObject({
      exitCode: 124,
      timedOut: true,
      stdout: "€\n",
      stderr: "!",
    });
    const body = JSON.parse(requestBody(fetch.mock.calls[1][1]?.body));
    expect(body).toMatchObject({
      command: ["bash", "-lc", "sleep 50"],
      timeoutSeconds: 30,
    });
    expect(
      new URL(requestUrl(fetch.mock.calls[2][0])).searchParams.get("after"),
    ).toBe("1");
    expect(requestUrl(fetch.mock.calls[3][0])).toBe(
      origin + "/v1/machines/machine-1/execs/" + body.execId,
    );
    expect(fetch.mock.calls[3][1]?.method).toBe("DELETE");
    expect(onStdout).toHaveBeenCalledWith("€\n");
    expect(onStderr).toHaveBeenCalledWith("!");
  });

  it.each(["abort", "kill"] as const)(
    "deletes an in-flight exec on %s",
    async (method) => {
      const { adapter, fetch } = fixture();
      const controller = new AbortController();
      let started!: () => void;
      const beginning = new Promise<void>((resolve) => {
        started = resolve;
      });
      fetch
        .mockResolvedValueOnce(machine())
        .mockImplementation(async (_url, init) => {
          if (init?.method === "DELETE") return noContent();
          started();
          return new Promise((_resolve, reject) =>
            init?.signal?.addEventListener(
              "abort",
              () => reject(new Error("Fetch aborted")),
              { once: true },
            ),
          );
        });
      const handle = await adapter.create(spec, credentials);
      const exec = expect(
        handle.exec("sleep 30", {
          timeoutSeconds: 30,
          signal: controller.signal,
        }),
      ).rejects.toThrow();
      await beginning;
      if (method === "abort") controller.abort();
      else await handle.kill();
      await exec;
      const deleted = fetch.mock.calls
        .filter(([, init]) => init?.method === "DELETE")
        .map(([url]) => requestUrl(url));
      expect(deleted.filter((url) => url.includes("/execs/"))).toHaveLength(1);
      expect(deleted.some((url) => url.endsWith("?includeUsage=true"))).toBe(
        method === "kill",
      );
    },
  );

  it("falls back to SSE only for a 501 and preserves its exit result", async () => {
    const { adapter, fetch } = fixture();
    fetch
      .mockResolvedValueOnce(machine())
      .mockResolvedValueOnce(problem(501, "unsupported"))
      .mockResolvedValueOnce(
        new Response(
          'event: stdout\r\ndata: hello\r\n\r\nevent: stderr\ndata: error\n\nevent: exit\ndata: {"exitCode":7}\n\n',
        ),
      );
    const handle = await adapter.create(spec);
    await expect(
      handle.exec("exit 7", { timeoutSeconds: 30 }),
    ).resolves.toMatchObject({
      stdout: "hello",
      stderr: "error",
      exitCode: 7,
    });
    expect(requestUrl(fetch.mock.calls[2][0])).toBe(
      origin + "/v1/machines/machine-1/exec/stream",
    );
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  it("uses settled delete usage, falls back to GET after 404 and ignores zero usage", async () => {
    const { adapter, fetch } = fixture();
    const usage = {
      usage: {
        totalUptimeSeconds: 28,
        cpuHours: 1 / 60,
        memoryGbHours: 1 / 120,
      },
      cost: { totalMicros: 851 },
    };
    fetch
      .mockResolvedValueOnce(Response.json(usage))
      .mockResolvedValueOnce(problem(404, "already deleted"))
      .mockResolvedValueOnce(problem(404, "gone"))
      .mockResolvedValueOnce(Response.json(usage))
      .mockResolvedValueOnce(problem(404, "gone"))
      .mockResolvedValueOnce(
        Response.json({
          usage: { totalUptimeSeconds: 0 },
          cost: { totalMicros: 0 },
        }),
      );
    await adapter.killByRef("vm/1", credentials);
    const expected = {
      costUsd: 0.000851,
      exact: true,
      vcpuSeconds: 60,
      memGiBSeconds: 30,
      runningSeconds: 28,
      currency: "usd",
    };
    await expect(adapter.getUsageByRef!("vm/1", credentials)).resolves.toEqual(
      expected,
    );
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(requestUrl(fetch.mock.calls[0][0])).toBe(
      origin + "/v1/machines/vm%2F1?includeUsage=true",
    );
    await adapter.killByRef("vm-2", credentials);
    await expect(adapter.getUsageByRef!("vm-2", credentials)).resolves.toEqual(
      expected,
    );
    await expect(
      adapter.getUsageByRef!("vm-3", credentials),
    ).resolves.toBeNull();
    expect(requestUrl(fetch.mock.calls[3][0])).toBe(
      origin + "/v1/machines/vm-2/usage",
    );
  });
});

const MIB = 1024 * 1024;
const sessionSpec = {
  sessionId: "session",
  ttlSeconds: 600,
  maxTtlSeconds: 14_400,
  attemptNumber: 1,
};
const finished = (stdout = "", exitCode = 0) =>
  Response.json({
    done: true,
    exitCode,
    next: stdout.length,
    output: stdout ? [{ stream: "stdout", data: btoa(stdout) }] : [],
  });

/** Routes requests by shape; `shell` answers each exec by its script. */
function sessionFixture(
  options: {
    state?: string;
    shell?: (script: string) => Response;
    file?: () => Response | Promise<Response>;
    transport?: "resumable" | "sse";
    cleanup?: () => Response | Promise<Response>;
    preflight?: (signal: AbortSignal) => Response | Promise<Response>;
  } = {},
) {
  const { adapter, fetch } = fixture();
  const commands: Array<{ command: string[]; cwd?: string }> = [];
  fetch.mockImplementation(async (input, init) => {
    const url = new URL(requestUrl(input));
    const method = init?.method ?? "GET";
    if (url.pathname === "/v1/machines" && method === "POST") return machine();
    if (url.pathname.includes("/files/"))
      return method === "PUT"
        ? noContent()
        : (options.file?.() ?? new Response("data"));
    if (url.pathname.endsWith("/exec")) {
      commands.push(JSON.parse(requestBody(init?.body)));
      return options.cleanup?.() ?? Response.json({ exitCode: 0 });
    }
    if (url.pathname.endsWith("/execs") && options.transport === "sse")
      return problem(501, "unsupported");
    if (
      url.pathname.endsWith("/execs") ||
      url.pathname.endsWith("/exec/stream")
    ) {
      const body = JSON.parse(requestBody(init?.body));
      commands.push(body);
      return options.shell?.(body.command[2]) ?? finished();
    }
    if (method === "DELETE") return noContent();
    if (options.preflight) return options.preflight(init!.signal!);
    return Response.json({
      id: "machine-1",
      state: options.state ?? "started",
    });
  });
  const requests = () =>
    fetch.mock.calls.map(([input, init]) => ({
      method: init?.method ?? "GET",
      url: requestUrl(input),
      headers: new Headers(init?.headers),
      body: init?.body,
    }));
  const open = (
    trackPendingCleanup?: Parameters<
      NonNullable<typeof adapter.createSessionSandbox>
    >[0]["trackPendingCleanup"],
  ) =>
    adapter.createSessionSandbox!(
      { ...sessionSpec, trackPendingCleanup },
      credentials,
    );
  return { adapter, fetch, commands, requests, open };
}

describe("Smol Machines Session adapter", () => {
  it("creates with the maximum Session lifetime through the Run create path", async () => {
    const { open, requests } = sessionFixture();
    const handle = await open();
    expect(handle.nativeId).toBe("machine-1");
    expect(JSON.parse(requestBody(requests()[0].body))).toMatchObject({
      name: expect.stringMatching(/^kubik-/),
      ttlSeconds: 14_400,
      ephemeral: true,
      autoStopSeconds: 0,
      resources: { cpus: 1, memoryMb: 2048 },
    });
    await handle.kill();
    expect(requests().at(-1)).toMatchObject({
      method: "DELETE",
      url: origin + "/v1/machines/machine-1?includeUsage=true",
    });
  });

  it("recovers an ambiguous Session create by exact name", async () => {
    const { adapter, fetch } = fixture();
    let name = "";
    fetch.mockImplementation(async (_url, init) => {
      if (init?.method === "POST") {
        name = JSON.parse(requestBody(init.body)).name;
        return problem(409, "name conflict");
      }
      if (init?.method === "DELETE") return noContent();
      return Response.json([{ id: "owned", name }]);
    });
    await expect(
      adapter.createSessionSandbox!(sessionSpec, credentials),
    ).rejects.toMatchObject({ status: 409 });
    expect(requestUrl(fetch.mock.lastCall![0])).toBe(
      origin + "/v1/machines/owned",
    );
  });

  it("rejects a Custom Image without creating a machine", async () => {
    const { adapter, fetch } = fixture();
    await expect(
      adapter.createSessionSandbox!(
        { ...sessionSpec, image: "alpine:3.22" },
        credentials,
      ),
    ).rejects.toMatchObject({ status: 501, failureClass: "setup" });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("runs resumable execs with a cwd and reports exit 124 as a timeout", async () => {
    const { open, commands, requests } = sessionFixture({
      shell: (script) =>
        script.includes("slow") ? finished("", 124) : finished("ok"),
    });
    const handle = await open();
    await expect(
      handle.exec("pwd", { cwd: "/work", timeoutSeconds: 30 }),
    ).resolves.toMatchObject({ stdout: "ok", exitCode: 0 });
    expect(commands[0]).toMatchObject({
      command: ["sh", "-c", expect.stringContaining("setsid --wait")],
      cwd: "/work",
    });
    expect(requests().at(-1)).toMatchObject({
      method: "DELETE",
      url: expect.stringContaining("/machines/machine-1/execs/"),
    });
    await expect(
      handle.exec("slow", { timeoutSeconds: 1 }),
    ).rejects.toMatchObject({ status: 408, failureClass: "command" });
  });

  it.each(["resumable", "sse"] as const)(
    "stops the process group and tracks pending cleanup on %s abort",
    async (transport) => {
      const controller = new AbortController();
      let completeCleanup!: (response: Response) => void;
      const track = vi.fn();
      const { open, commands, requests } = sessionFixture({
        transport,
        shell: () => {
          if (transport === "resumable") {
            controller.abort();
            return Response.json({ done: false, next: 0, output: [] });
          }
          return new Response(
            new ReadableStream({
              pull() {
                controller.abort();
              },
            }),
          );
        },
        cleanup: () =>
          new Promise((resolve) => {
            completeCleanup = resolve;
          }),
      });
      const handle = await open(track);
      await expect(
        handle.exec("sleep 30", {
          timeoutSeconds: 30,
          signal: controller.signal,
        }),
      ).rejects.toMatchObject({ status: 408 });
      expect(track).toHaveBeenCalledTimes(1);
      await vi.waitFor(() => expect(completeCleanup).toBeTypeOf("function"));
      const pgidFile = commands[0].command[2].match(
        /\/tmp\/\.kubik-exec-[\w-]+\.pid/,
      )?.[0];
      expect(pgidFile).toBeDefined();
      const cleanup = commands[1].command[2];
      expect(cleanup).toContain(pgidFile);
      expect(cleanup).toContain("kill -TERM");
      expect(cleanup).toContain("kill -KILL");
      expect(requests().filter((r) => r.method === "DELETE")).toHaveLength(0);
      completeCleanup(Response.json({ exitCode: 0 }));
      await expect(track.mock.calls[0][0]).resolves.toMatchObject({
        status: "settled",
      });
      expect(requests().filter((r) => r.method === "DELETE")).toHaveLength(
        transport === "resumable" ? 1 : 0,
      );
    },
  );

  it.each(["resumable", "sse"] as const)(
    "stops the process group on %s timeout",
    async (transport) => {
      const { open, commands, requests } = sessionFixture({
        transport,
        shell: () =>
          transport === "resumable"
            ? finished("", 124)
            : new Response('event: exit\ndata: {"exitCode":124}\n\n'),
      });
      const handle = await open();
      await expect(
        handle.exec("sleep 30", { timeoutSeconds: 1 }),
      ).rejects.toMatchObject({ status: 408, failureClass: "command" });
      expect(commands[1].command[2]).toContain("kill -TERM");
      expect(commands[1].command[2]).toContain("kill -KILL");
      expect(requests().filter((r) => r.method === "DELETE")).toHaveLength(
        transport === "resumable" ? 1 : 0,
      );
    },
  );

  it("passes caller abort to the exec state check", async () => {
    const controller = new AbortController();
    const { open, commands } = sessionFixture({
      preflight: (signal) =>
        new Promise((_, reject) => {
          signal.addEventListener(
            "abort",
            () => reject(new Error("Preflight aborted")),
            {
              once: true,
            },
          );
          controller.abort();
        }),
    });
    const handle = await open();
    await expect(
      handle.exec("true", { timeoutSeconds: 30, signal: controller.signal }),
    ).rejects.toMatchObject({ status: 408 });
    expect(commands).toHaveLength(0);
  });

  it("stops state-check retries when the Session closes", async () => {
    vi.useFakeTimers();
    try {
      const preflight = vi.fn(() => problem(503, "unavailable"));
      const { open, commands } = sessionFixture({ preflight });
      const handle = await open();
      const checked = expect(
        handle.exec("true", { timeoutSeconds: 30 }),
      ).rejects.toMatchObject({ status: 408 });
      await vi.advanceTimersByTimeAsync(1);
      expect(preflight).toHaveBeenCalledTimes(1);
      await handle.kill();
      await vi.advanceTimersByTimeAsync(1_000);
      await checked;
      expect(preflight).toHaveBeenCalledTimes(1);
      expect(commands).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it("never touches a stopped machine, and renews without any request", async () => {
    const { adapter, requests } = sessionFixture({ state: "stopped" });
    const handle = await adapter.connectSessionSandbox!(
      "machine-1",
      credentials,
    );
    await expect(handle.renewTtl(600)).resolves.toEqual({
      providerRenewed: false,
      note: expect.stringContaining("was not extended"),
    });
    expect(requests()).toHaveLength(0);
    for (const operation of [
      () => handle.exec("true", { timeoutSeconds: 30 }),
      () => handle.writeFile("a", new Uint8Array(1)),
      () => handle.readFile("a", 10),
      () => handle.downloadArchive("work", 10),
    ]) {
      await expect(operation()).rejects.toMatchObject({ status: 409 });
    }
    for (const request of requests()) {
      expect(request.method).toBe("GET");
      expect(request.url).toBe(origin + "/v1/machines/machine-1");
    }
  });

  it("writes and reads files with encoded segments and Content-Length", async () => {
    const { open, requests } = sessionFixture({
      shell: () => finished("4\n"),
    });
    const handle = await open();
    await handle.writeFile("/tmp/a b/c#?%.txt", new Uint8Array(3));
    const put = requests().at(-1)!;
    expect(put.method).toBe("PUT");
    expect(put.url).toBe(
      origin + "/v1/machines/machine-1/files/tmp/a%20b/c%23%3F%25.txt",
    );
    expect(put.headers.get("Content-Length")).toBe("3");
    await expect(handle.readFile("tmp/out", 100)).resolves.toEqual(
      new TextEncoder().encode("data"),
    );
    expect(requests().at(-1)!.url).toBe(
      origin + "/v1/machines/machine-1/files/tmp/out",
    );
    await expect(handle.writeFile("../x", new Uint8Array(1))).rejects.toThrow();
  });

  it("reports a missing file as a 404 setup error from GET", async () => {
    const file = vi.fn(() => problem(404, "file not found"));
    const { open } = sessionFixture({
      shell: () => finished("MISSING\n"),
      file,
    });
    const handle = await open();
    await expect(handle.readFile("missing", 10)).rejects.toMatchObject({
      status: 404,
      failureClass: "setup",
    });
    expect(file).toHaveBeenCalledTimes(1);
  });

  it("cancels a headerless file download that exceeds the byte limit", async () => {
    const cancel = vi.fn();
    const { open } = sessionFixture({
      shell: () => finished("4\n"),
      file: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array(4));
              controller.enqueue(new Uint8Array(7));
            },
            cancel,
          }),
        ),
    });
    const handle = await open();
    await expect(handle.readFile("growing", 10)).rejects.toMatchObject({
      status: 413,
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it("cancels a stalled body when the transfer deadline expires", async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const { open } = sessionFixture({
        shell: () => finished("4\n"),
        file: () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(2));
              },
              cancel,
            }),
          ),
      });
      const handle = await open();
      const download = expect(
        handle.readFile("stalled", 10),
      ).rejects.toMatchObject({ status: 408 });
      await vi.advanceTimersByTimeAsync(30_000);
      expect(cancel).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      await download;
      expect(cancel).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("enforces the 25 MiB file cap before transfer", async () => {
    const { open, requests } = sessionFixture({
      shell: () => finished(`${25 * MIB + 1}\n`),
    });
    const handle = await open();
    await expect(
      handle.writeFile("big", new Uint8Array(25 * MIB + 1)),
    ).rejects.toMatchObject({ status: 413 });
    await expect(handle.readFile("big", 100 * MIB)).rejects.toMatchObject({
      status: 413,
    });
    expect(requests().some((r) => r.url.includes("/files/"))).toBe(false);
  });

  it("uploads an archive and extracts it over exec", async () => {
    const { open, commands, requests } = sessionFixture();
    const handle = await open();
    await handle.uploadArchive(
      "/work",
      await createTarGz([{ path: "a.txt", bytes: new Uint8Array([1]) }]),
    );
    const puts = () => requests().filter((r) => r.method === "PUT");
    expect(puts()).toHaveLength(1);
    const [put] = puts();
    expect(put.url).toContain("/files/tmp/kubik-arc-");
    expect(put.headers.get("Content-Length")).toBe(
      String((put.body as Uint8Array).byteLength),
    );
    expect(commands[0].command[2]).toContain("tar -xzf");
    await expect(
      handle.uploadArchive("/work", new Uint8Array(64 * MIB + 1)),
    ).rejects.toMatchObject({ status: 413 });
    expect(puts()).toHaveLength(1);
  });

  it("probes the archive size and enforces 64 MiB before download", async () => {
    const { open, commands, requests } = sessionFixture({
      shell: (script) =>
        finished(script.includes("tar -czf") ? `${64 * MIB + 1}\n` : ""),
    });
    const handle = await open();
    await expect(
      handle.downloadArchive("/work", 100 * MIB),
    ).rejects.toMatchObject({ status: 413 });
    expect(commands[0].command[2]).toContain("wc -c");
    expect(requests().some((r) => r.url.includes("/files/"))).toBe(false);
  });

  it("scales the transfer deadline so 64 MiB outlives 60 seconds", async () => {
    vi.useFakeTimers();
    try {
      let delayMs = 100_000;
      const { open, fetch } = sessionFixture({
        shell: (script) =>
          finished(script.includes("tar -czf") ? `${64 * MIB}\n` : ""),
        file: () =>
          new Promise((resolve) => {
            setTimeout(() => resolve(new Response("archive")), delayMs);
          }),
      });
      const handle = await open();
      const download = handle.downloadArchive("/work", 64 * MIB);
      await vi.advanceTimersByTimeAsync(delayMs);
      await expect(download).resolves.toHaveLength(7);
      const signal = () =>
        fetch.mock.calls.findLast(([input]) =>
          requestUrl(input).includes("/files/"),
        )![1]!.signal!;
      // 30 s + 64 * 1.5 s.
      delayMs = 200_000;
      const late = expect(
        handle.downloadArchive("/work", 64 * MIB),
      ).rejects.toMatchObject({ status: 408 });
      await vi.advanceTimersByTimeAsync(125_999);
      expect(signal().aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal().aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(delayMs);
      await late;
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Smol Machines preview URLs", () => {
  it("redacts a link split across stream chunks", () => {
    const token = "Ab1_-~!*=+".repeat(5);
    const redactor = createStreamRedactor();
    const text = `see https://p3000-${token}.apps.smolmachines.com/ now`;
    const output =
      [...text].map((chunk) => redactor.push(chunk)).join("") +
      redactor.flush();
    expect(output).toBe("see https://[REDACTED]/ now");
  });
  const linkHost = "p3000-AbC123_secret-token.apps.smolmachines.com";
  const linkUrl = `https://${linkHost}`;
  const expiresAt = new Date(Date.now() + 3_600_000).toISOString();
  const linkResponse = (port = 3000) =>
    Response.json({ urls: { [port]: linkUrl }, expiresAt });

  /** A Session whose machine publishes `ports`; `put` and `link` override replies. */
  async function previewSession(
    options: {
      ports?: number[];
      state?: string;
      put?: () => Response;
      link?: () => Response;
    } = {},
  ) {
    const { adapter, fetch } = fixture();
    let ports = (options.ports ?? []).map((port) => ({ port, hostPort: 4000 }));
    fetch.mockImplementation(async (input, init) => {
      const path = new URL(requestUrl(input)).pathname;
      const method = init?.method ?? "GET";
      if (path.endsWith("/port-links"))
        return (
          options.link?.() ??
          linkResponse(JSON.parse(requestBody(init?.body)).port)
        );
      if (path.endsWith("/ports")) {
        const refused = options.put?.();
        if (refused) return refused;
        ports = JSON.parse(requestBody(init?.body)).ports;
        return Response.json({ id: "machine-1" });
      }
      if (method !== "GET") return noContent();
      return Response.json({
        id: "machine-1",
        state: options.state ?? "started",
        ports,
      });
    });
    const handle = await adapter.connectSessionSandbox!(
      "machine-1",
      credentials,
    );
    const calls = (suffix: string) =>
      fetch.mock.calls
        .filter(([input]) => requestUrl(input).endsWith(suffix))
        .map(([, init]) => JSON.parse(requestBody(init?.body)));
    return { handle, fetch, calls, ports: () => ports.map((p) => p.port) };
  }

  it("merges the port into the published list and returns the native expiry", async () => {
    const { handle, calls } = await previewSession({ ports: [8080] });
    await expect(handle.getPreviewUrl!(3000)).resolves.toEqual({
      url: linkUrl,
      expiresAt: Date.parse(expiresAt),
      access: "signed",
      port: 3000,
    });
    expect(calls("/ports")).toEqual([
      { ports: [{ port: 8080 }, { port: 3000 }] },
    ]);
    expect(calls("/port-links")).toEqual([{ ttlSeconds: 900, port: 3000 }]);
    await expect(
      handle.getPreviewUrl!(3000, { access: "auto" }),
    ).resolves.toMatchObject({ access: "signed" });
    expect(calls("/ports")).toHaveLength(1);
  });

  it("keeps every port when previews of one machine overlap", async () => {
    const { handle, ports } = await previewSession();
    await Promise.all([
      handle.getPreviewUrl!(3000),
      handle.getPreviewUrl!(3001),
    ]);
    expect(ports()).toEqual([3000, 3001]);
  });

  it("re-reads the list when another writer changed it", async () => {
    let refusals = 1;
    const { handle, calls } = await previewSession({
      put: () => (refusals-- > 0 ? problem(409, "ports changed") : undefined!),
    });
    await handle.getPreviewUrl!(3000);
    expect(calls("/ports")).toHaveLength(2);
  });

  it("gives up when the port list keeps changing", async () => {
    const { handle, calls } = await previewSession({
      put: () => problem(409, "ports changed"),
    });
    await expect(handle.getPreviewUrl!(3000)).rejects.toMatchObject({
      status: 409,
    });
    expect(calls("/ports")).toHaveLength(3);
    expect(calls("/port-links")).toHaveLength(0);
  });

  it("stops waiting behind another port update when the caller aborts", async () => {
    const { handle, fetch, calls, ports } = await previewSession();
    const reply = fetch.getMockImplementation()!;
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    fetch.mockImplementation(async (input, init) => {
      if (init?.method === "PUT") await gate;
      return reply(input, init);
    });
    const first = handle.getPreviewUrl!(3000);
    const controller = new AbortController();
    const second = handle.getPreviewUrl!(3001, { signal: controller.signal });
    controller.abort();
    // Rejects while the first update is still blocked on its PUT.
    await expect(second).rejects.toMatchObject({ name: "AbortError" });
    // A third update still queues behind the first.
    const third = handle.getPreviewUrl!(3002);
    release();
    await Promise.all([first, third]);
    expect(ports()).toEqual([3000, 3002]);
    expect(calls("/ports")).toHaveLength(2);
  });

  it("publishes at most 16 ports and keeps the ones already published", async () => {
    const full = Array.from({ length: 16 }, (_, index) => 3000 + index);
    const { handle, calls } = await previewSession({ ports: full });
    await expect(handle.getPreviewUrl!(9000)).rejects.toMatchObject({
      status: 422,
      code: "preview_unsupported",
      message: expect.stringContaining("at most 16 ports"),
    });
    await expect(handle.getPreviewUrl!(3000)).resolves.toMatchObject({
      port: 3000,
    });
    expect(calls("/ports")).toHaveLength(0);
  });

  it.each([
    [1, 60],
    [60, 60],
    [1200, 1200],
    [9000, 3600],
  ])("clamps a %i s TTL to %i s", async (ttlSeconds, sent) => {
    const { handle, calls } = await previewSession();
    await handle.getPreviewUrl!(3000, { ttlSeconds });
    expect(calls("/port-links")[0].ttlSeconds).toBe(sent);
  });

  it("limits the TTL to the Session lifetime and refuses less than the API minimum", async () => {
    const { handle, calls, fetch } = await previewSession();
    await handle.getPreviewUrl!(3000, {
      sessionExpiresAt: Date.now() + 120_500,
    });
    expect(calls("/port-links").map((body) => body.ttlSeconds)).toEqual([120]);
    fetch.mockClear();
    for (const left of [10_500, 0]) {
      await expect(
        handle.getPreviewUrl!(3000, { sessionExpiresAt: Date.now() + left }),
      ).rejects.toMatchObject({ status: 409, code: "session_expired" });
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("refuses explicit public access and bad ports without a request", async () => {
    const { handle, fetch } = await previewSession();
    await expect(
      handle.getPreviewUrl!(3000, { access: "public" }),
    ).rejects.toMatchObject({
      status: 422,
      code: "preview_unsupported",
      failureClass: "setup",
    });
    await expect(handle.getPreviewUrl!(0)).rejects.toMatchObject({
      status: 400,
    });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("leaves a stopped machine alone", async () => {
    const { handle, fetch } = await previewSession({ state: "stopped" });
    await expect(handle.getPreviewUrl!(3000)).rejects.toMatchObject({
      status: 409,
    });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("rejects with AbortError when the caller aborts", async () => {
    const controller = new AbortController();
    const { handle } = await previewSession({
      link: () => {
        controller.abort();
        return linkResponse();
      },
    });
    await expect(
      handle.getPreviewUrl!(3000, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });

  it("never sends a request, or the key, to a preview host", async () => {
    const { handle, fetch } = await previewSession();
    await handle.getPreviewUrl!(3000);
    for (const [input, init] of fetch.mock.calls) {
      const url = new URL(requestUrl(input));
      const authorized = new Headers(init?.headers).has("Authorization");
      expect(url.hostname.endsWith(".apps.smolmachines.com")).toBe(false);
      expect(url.pathname).not.toContain("/connect");
      expect(authorized && url.origin !== origin).toBe(false);
      expect(init?.redirect).toBe("error");
    }
  });

  it.each([
    ["an API error quoting the link", () => problem(500, `failed ${linkUrl}`)],
    ["a truncated body", () => new Response(`{"urls":{"3000":"${linkUrl}`)],
    ["a missing expiry", () => Response.json({ urls: { 3000: linkUrl } })],
    [
      "a non-HTTPS link",
      () => Response.json({ urls: { 3000: `http://${linkHost}` }, expiresAt }),
    ],
    [
      "a past expiry",
      () =>
        Response.json({
          urls: { 3000: linkUrl },
          expiresAt: new Date(Date.now() - 1000).toISOString(),
        }),
    ],
    ["a missing link", () => Response.json({ urls: {}, expiresAt })],
  ])("keeps the link out of errors and logs on %s", async (_name, link) => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map(
      (method) => vi.spyOn(console, method).mockImplementation(() => {}),
    );
    try {
      const { handle } = await previewSession({ link });
      const error = await handle.getPreviewUrl!(3000).then(
        () => {
          throw new Error("Expected the preview to fail");
        },
        (caught: unknown) => caught as Error,
      );
      expect(error.name).toBe("ProviderAdapterError");
      if (_name === "a past expiry")
        expect(error).toMatchObject({ status: 502 });
      expect(`${error.message}\n${error.stack}`).not.toContain("secret-token");
      for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  });
});
