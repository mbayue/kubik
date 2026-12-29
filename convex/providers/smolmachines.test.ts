import { describe, expect, it, vi } from "vitest";
import { createSmolmachinesAdapter } from "../../packages/sdk/src/providers/smolmachines";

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
