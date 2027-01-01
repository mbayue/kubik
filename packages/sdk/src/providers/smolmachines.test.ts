// @vitest-environment node
import { spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { verifyImageSessionTools } from "../routing/engine.js";
import { createTarGz, shellQuote } from "./archive.js";
import { createSmolmachinesAdapter } from "./smolmachines.js";
import { SMOL_MAX_STREAM_EVENT_BYTES } from "./smolmachines.js";
import { createStreamRedactor } from "./streamRedactor.js";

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

  it("rejects an SSE line that passes the event byte cap and cancels the reader", async () => {
    let cancelled = false;
    const { adapter, fetch } = fixture();
    fetch
      .mockResolvedValueOnce(machine())
      .mockResolvedValueOnce(problem(501, "unsupported"))
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              // One data line past the cap, still missing its newline.
              controller.enqueue(
                new Uint8Array(SMOL_MAX_STREAM_EVENT_BYTES + 1),
              );
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200 },
        ),
      );
    const handle = await adapter.create(spec, credentials);
    await expect(
      handle.exec("emit", { timeoutSeconds: 30 }),
    ).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(cancelled).toBe(true);
  });

  it("rejects an SSE event whose data lines together pass the event byte cap", async () => {
    const { adapter, fetch } = fixture();
    const utf8 = new TextEncoder();
    // Each data line stays small; the event never reaches its blank line.
    const line = utf8.encode(`data: ${"e".repeat(64 * 1024)}\n`);
    let sent = 0;
    fetch
      .mockResolvedValueOnce(machine())
      .mockResolvedValueOnce(problem(501, "unsupported"))
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent < 300) {
                controller.enqueue(line);
                sent += 1;
              } else {
                controller.close();
              }
            },
          }),
          { status: 200 },
        ),
      );
    const handle = await adapter.create(spec, credentials);
    await expect(
      handle.exec("emit", { timeoutSeconds: 30 }),
    ).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
    });
  });

  it("counts the newline each SSE data line ends with against the event byte cap", async () => {
    const { adapter, fetch } = fixture();
    const utf8 = new TextEncoder();
    // Many short lines, no blank line: the payload bytes alone stay under
    // the cap, and only the newline each line ends with pushes the event
    // past it.
    const line = utf8.encode(`data: ${"e".repeat(249)}\n`);
    const lines = 65_600;
    const body = new Uint8Array(line.byteLength * lines);
    for (let i = 0; i < lines; i += 1) {
      body.set(line, i * line.byteLength);
    }
    fetch
      .mockResolvedValueOnce(machine())
      .mockResolvedValueOnce(problem(501, "unsupported"))
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(body);
              controller.close();
            },
          }),
          { status: 200 },
        ),
      );
    const handle = await adapter.create(spec, credentials);
    await expect(
      handle.exec("emit", { timeoutSeconds: 30 }),
    ).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
      message: expect.stringContaining(
        `Exec event stream exceeded the ${SMOL_MAX_STREAM_EVENT_BYTES} byte limit`,
      ),
    });
  });

  it("drains a total output past the cap when every SSE event stays small", async () => {
    const { adapter, fetch } = fixture();
    const utf8 = new TextEncoder();
    // Complete events of 64 KiB, each closed by its blank line: the total
    // crosses the cap while no unfinished event ever does.
    const event = utf8.encode(
      `event: stdout\ndata: ${"e".repeat(64 * 1024)}\n\n`,
    );
    const exit = utf8.encode(`event: exit\ndata: {"exitCode":0}\n\n`);
    let sent = 0;
    fetch
      .mockResolvedValueOnce(machine())
      .mockResolvedValueOnce(problem(501, "unsupported"))
      .mockResolvedValueOnce(
        new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              if (sent < 300) {
                controller.enqueue(event);
                sent += 1;
              } else if (sent === 300) {
                controller.enqueue(exit);
                sent += 1;
              } else {
                controller.close();
              }
            },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(noContent());
    const handle = await adapter.create(spec, credentials);
    const result = await handle.exec("emit", { timeoutSeconds: 30 });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.length).toBeGreaterThan(SMOL_MAX_STREAM_EVENT_BYTES);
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

  it("scopes settled usage to the same caller key and skips unusable summaries", async () => {
    const { adapter, fetch } = fixture();
    const usage = {
      usage: {
        totalUptimeSeconds: 28,
        cpuHours: 1 / 60,
        memoryGbHours: 1 / 120,
      },
      cost: { totalMicros: 851 },
    };
    const expected = {
      costUsd: 0.000851,
      exact: true,
      vcpuSeconds: 60,
      memGiBSeconds: 30,
      runningSeconds: 28,
      currency: "usd",
    };
    const otherCredentials = { smolmachinesApiKey: "fake-other-smol-key" };
    fetch
      .mockResolvedValueOnce(Response.json(usage))
      .mockResolvedValueOnce(Response.json(usage))
      .mockResolvedValueOnce(Response.json({ id: "vm-2", state: "stopped" }))
      .mockResolvedValueOnce(Response.json(usage));
    await adapter.killByRef("vm-1", credentials);
    await adapter.killByRef("vm-2", credentials);
    // The same caller reads its settled usage with no further request.
    await expect(adapter.getUsageByRef!("vm-1", credentials)).resolves.toEqual(
      expected,
    );
    expect(fetch).toHaveBeenCalledTimes(2);
    // A different caller never reuses another caller's settled usage.
    await expect(
      adapter.getUsageByRef!("vm-2", otherCredentials),
    ).resolves.toEqual(expected);
    expect(fetch).toHaveBeenCalledTimes(4);
    expect(requestUrl(fetch.mock.calls[2][0])).toBe(
      origin + "/v1/machines/vm-2",
    );
    expect(
      new Headers(fetch.mock.calls[2][1]?.headers).get("Authorization"),
    ).toBe("Bearer fake-other-smol-key");

    // A delete whose usage never settles stores nothing, so the next read
    // goes live; omitted per-resource fields record zero instead of NaN.
    fetch
      .mockResolvedValueOnce(
        Response.json({
          usage: { totalUptimeSeconds: 0 },
          cost: { totalMicros: 0 },
        }),
      )
      .mockResolvedValueOnce(Response.json({ id: "vm-3", state: "stopped" }))
      .mockResolvedValueOnce(
        Response.json({
          usage: { totalUptimeSeconds: 5 },
          cost: { totalMicros: 100 },
        }),
      );
    await adapter.killByRef("vm-3", credentials);
    await expect(adapter.getUsageByRef!("vm-3", credentials)).resolves.toEqual({
      costUsd: 0.0001,
      exact: true,
      vcpuSeconds: 0,
      memGiBSeconds: 0,
      runningSeconds: 5,
      currency: "usd",
    });
    expect(requestUrl(fetch.mock.calls[6][0])).toBe(
      origin + "/v1/machines/vm-3/usage",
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
    job?: (url: URL, init?: RequestInit) => Response;
    shell?: (script: string, command: string[]) => Response | Promise<Response>;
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
    if (url.pathname.includes("/jobs")) return options.job!(url, init);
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
      return options.shell?.(body.command[2], body.command) ?? finished();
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

  it("never needs the any() method of AbortSignal and detaches every listener from a shared caller signal", async () => {
    const holder = AbortSignal as unknown as { any?: unknown };
    const any =
      typeof holder.any === "function"
        ? vi.spyOn(AbortSignal, "any").mockImplementation(() => {
            throw new Error("The any() method of AbortSignal needs Node 20.3");
          })
        : undefined;
    const controller = new AbortController();
    const add = vi.spyOn(controller.signal, "addEventListener");
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    try {
      const { open } = sessionFixture();
      const handle = await open();
      for (let command = 0; command < 3; command += 1) {
        await expect(
          handle.exec("true", {
            timeoutSeconds: 30,
            signal: controller.signal,
          }),
        ).resolves.toMatchObject({ exitCode: 0 });
      }
      // A long-lived Session shares one caller signal across many commands,
      // so every listener the commands attach to it is detached again.
      const listeners = (calls: Array<unknown[]>) =>
        calls
          .filter(([type]) => type === "abort")
          .map(([, listener]) => listener);
      const attached = listeners(add.mock.calls);
      const detached = listeners(remove.mock.calls);
      expect(attached.length).toBeGreaterThan(0);
      expect(detached).toHaveLength(attached.length);
      expect(new Set(detached)).toEqual(new Set(attached));
    } finally {
      any?.mockRestore();
    }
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

  it("reports the machine's fixed lifetime as the Session hard deadline", async () => {
    const startMs = Date.parse("2026-12-26T00:00:00.000Z");
    vi.useFakeTimers();
    vi.setSystemTime(startMs);
    try {
      const { adapter, fetch } = fixture();
      // Any request other than the create fails the test.
      fetch.mockImplementation(async (input, init) => {
        expect(init?.method).toBe("POST");
        expect(new URL(requestUrl(input)).pathname).toBe("/v1/machines");
        return Response.json({
          id: "machine-1",
          ready: true,
          createdAt: new Date(startMs + 1_000).toISOString(),
          ttlSeconds: 14_400,
        });
      });
      const created = await adapter.createSessionSandbox!(
        sessionSpec,
        credentials,
      );
      // The machine response's createdAt + ttlSeconds pins the deadline.
      expect(created.hardDeadlineAt).toBe(startMs + 1_000 + 14_400_000);
      expect(fetch).toHaveBeenCalledTimes(1);
      fetch.mockClear();
      const connected = await adapter.connectSessionSandbox!(
        "machine-1",
        credentials,
      );
      // A connect makes no request, so it cannot read the machine's own
      // expiresAt and reports no deadline.
      expect(connected.hardDeadlineAt).toBeUndefined();
      expect(fetch).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ["no deadline fields", (_startMs: number) => machine()],
    [
      "a non-finite TTL",
      (startMs: number) =>
        // 1e999 overflows to Infinity once parsed.
        new Response(
          `{"id":"machine-1","ready":true,"createdAt":"${new Date(startMs + 1_000).toISOString()}","ttlSeconds":1e999}`,
          { headers: { "Content-Type": "application/json" } },
        ),
    ],
  ] as const)(
    "falls back to the pre-request clock when the machine reports %s",
    async (_field, reply) => {
      const startMs = Date.parse("2026-12-26T00:00:00.000Z");
      vi.useFakeTimers();
      vi.setSystemTime(startMs);
      try {
        const { adapter, fetch } = fixture();
        fetch.mockImplementation(async () => reply(startMs));
        const created = await adapter.createSessionSandbox!(
          sessionSpec,
          credentials,
        );
        // Nothing usable on the machine pins the deadline: the create request
        // left no later than startMs, so the deadline is a conservative lower
        // bound.
        expect(created.hardDeadlineAt).toBe(startMs + 14_400_000);
        fetch.mockClear();
        const connected = await adapter.connectSessionSandbox!(
          "machine-1",
          credentials,
        );
        expect(connected.hardDeadlineAt).toBeUndefined();
        expect(fetch).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    },
  );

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
      await vi.advanceTimersByTimeAsync(60_000);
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
        fetch.mock.calls
          .filter(([input]) => requestUrl(input).includes("/files/"))
          .at(-1)![1]!.signal!;
      // 60 s + 64 * 7.5 s.
      delayMs = 600_000;
      const late = expect(
        handle.downloadArchive("/work", 64 * MIB),
      ).rejects.toMatchObject({ status: 408 });
      await vi.advanceTimersByTimeAsync(539_999);
      expect(signal().aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal().aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(delayMs);
      await late;
    } finally {
      vi.useRealTimers();
    }
  });

  it("gives a 25 MiB read a deadline with margin over the slowest measured transfer", async () => {
    vi.useFakeTimers();
    try {
      // The body arrives at 200 s, past the 67.5 s the previous constants
      // gave the 25 MiB session cap. The concurrent five-provider run on
      // 2027-01-01 (docs/research/provider-request-timings.md) read 6 MiB
      // in 23,883 ms (1 sample), which puts 25 MiB at about 100 s, and the
      // deadline must clear twice that rate with room.
      const { open } = sessionFixture({
        shell: () => finished(`${25 * MIB}\n`),
        file: () =>
          new Promise((resolve) => {
            setTimeout(() => resolve(new Response("payload")), 200_000);
          }),
      });
      const handle = await open();
      const read = handle.readFile("slow", 25 * MIB);
      await vi.advanceTimersByTimeAsync(200_000);
      await expect(read).resolves.toHaveLength(7);

      // The upper edge: a transfer that never finishes is still pending
      // just before the 247.5 s deadline and is aborted at it.
      const { open: openStalled } = sessionFixture({
        shell: () =>
          finished(`${25 * MIB}
`),
        file: () =>
          new Response(
            new ReadableStream({
              start(controller) {
                controller.enqueue(new Uint8Array(2));
              },
            }),
          ),
      });
      const stalledHandle = await openStalled();
      const stalled = stalledHandle.readFile("stalled", 25 * MIB);
      let settled = false;
      void stalled.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await vi.advanceTimersByTimeAsync(247_400);
      expect(settled, "the read settled before its deadline").toBe(false);
      await vi.advanceTimersByTimeAsync(100);
      await expect(stalled).rejects.toMatchObject({ status: 408 });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("Smol Machines Custom Image Sessions", () => {
  const image = "node:22.11.0-bookworm";
  const imageSpec = { ...sessionSpec, image };

  // The lookup returns the machine the create named, so reconciliation deletes
  // it at once instead of polling an empty listing.
  function imageFixture(
    reply: (signal?: AbortSignal) => Response | Promise<Response>,
  ) {
    const { adapter, fetch } = fixture();
    let name = "";
    fetch.mockImplementation(async (input, init) => {
      const url = new URL(requestUrl(input));
      if (init?.method === "POST") {
        name = JSON.parse(requestBody(init.body)).name;
        return reply(init.signal ?? undefined);
      }
      if (init?.method === "GET" && url.pathname === "/v1/machines")
        return Response.json([{ id: "owned", name }]);
      return noContent();
    });
    return { adapter, fetch };
  }

  it("boots the requested image pinned to amd64 and the default image otherwise", async () => {
    const { adapter, fetch } = imageFixture(machine);
    await adapter.createSessionSandbox!(imageSpec, credentials);
    await adapter.createSessionSandbox!(sessionSpec, credentials);
    expect(JSON.parse(requestBody(fetch.mock.calls[0][1]?.body))).toMatchObject(
      {
        source: { type: "image", reference: image, arch: "amd64" },
        command: ["sh", "-c", expect.stringContaining("sleep")],
        ttlSeconds: 14_400,
        start: true,
        waitReady: true,
        ephemeral: true,
        autoStopSeconds: 0,
        network: { mode: "open" },
      },
    );
    expect(
      JSON.parse(requestBody(fetch.mock.calls[1][1]?.body)).source,
    ).toEqual({
      type: "image",
      arch: "amd64",
      reference: expect.stringContaining("node:22-bookworm-slim@sha256:"),
    });
  });

  it("honours createTimeoutMs: a create that never answers is cut off and its machine deleted", async () => {
    const { adapter, fetch } = imageFixture(
      (signal) =>
        new Promise<Response>((_, reject) =>
          signal?.addEventListener("abort", () => reject(new Error("aborted"))),
        ),
    );
    await expect(
      adapter.createSessionSandbox!(
        { ...imageSpec, createTimeoutMs: 50 },
        credentials,
      ),
    ).rejects.toMatchObject({ status: 408, failureClass: "infra" });
    expect(fetch.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual([
      "POST",
      "GET",
      "DELETE",
    ]);
  });

  it("fails a create the caller aborted in flight, and deletes the machine", async () => {
    const controller = new AbortController();
    const { adapter, fetch } = imageFixture(() => {
      controller.abort();
      return machine();
    });
    await expect(
      adapter.createSessionSandbox!(
        { ...imageSpec, signal: controller.signal },
        credentials,
      ),
    ).rejects.toMatchObject({ status: 408 });
    expect(fetch.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual([
      "POST",
      "GET",
      "DELETE",
    ]);
  });

  it("does not create a Custom Image once the caller has already aborted", async () => {
    const { adapter, fetch } = imageFixture(machine);
    await expect(
      adapter.createSessionSandbox!(
        { ...imageSpec, signal: AbortSignal.abort() },
        credentials,
      ),
    ).rejects.toMatchObject({ status: 408 });
    expect(fetch).not.toHaveBeenCalled();
  });

  // A registry refusal, a schema 422, a 400 or a 404 is setup and never fails
  // over. Quota, capacity and 5xx are infra and fail over to the next oci Provider.
  it.each([
    [400, "bad reference", "setup", 1],
    [404, "image not found", "setup", 1],
    [422, "manifest unknown: registry refused the pull", "setup", 1],
    [422, "source.reference is not a valid OCI reference", "setup", 1],
    [422, "concurrency limit reached: 4 running", "infra", 1],
    [402, "out of credit", "infra", 1],
    [503, "temporarily unavailable", "infra", 3],
  ])(
    "classifies a %s %s Custom Image create as %s",
    async (status, detail, failureClass, requests) => {
      const { adapter, fetch } = imageFixture(() => problem(status, detail));
      await expect(
        adapter.createSessionSandbox!(imageSpec, credentials),
      ).rejects.toMatchObject({
        status,
        failureClass,
        message: expect.stringContaining(detail),
      });
      // Reconciliation runs only for ambiguous failures: 408, 409 and 5xx.
      expect(fetch).toHaveBeenCalledTimes(requests);
    },
  );

  it("fails as setup when the image lacks a required tool, and tears the machine down", async () => {
    const { open, requests } = sessionFixture({
      shell: (script) =>
        script.includes("command -v")
          ? finished("setsid\ndd\n")
          : finished("ok"),
    });
    const handle = await open();
    await expect(
      verifyImageSessionTools({ handle, providerId: "smolmachines" }),
    ).rejects.toMatchObject({
      failureClass: "setup",
      status: 422,
      message: expect.stringContaining("setsid, dd"),
    });
    expect(requests().at(-1)).toMatchObject({
      method: "DELETE",
      url: origin + "/v1/machines/machine-1?includeUsage=true",
    });
  });

  it("accepts an image that has every required tool", async () => {
    const { open } = sessionFixture({
      shell: (script) =>
        script.includes("command -v") ? finished("") : finished("ok"),
    });
    const handle = await open();
    await expect(
      verifyImageSessionTools({ handle, providerId: "smolmachines" }),
    ).resolves.toBeUndefined();
  });

  it("tears the machine down and fails over as infra when the tool check hits a transient error", async () => {
    const { open, requests } = sessionFixture({
      shell: (script) =>
        script.includes("command -v")
          ? problem(500, "node restarting")
          : finished("ok"),
    });
    const handle = await open();
    await expect(
      verifyImageSessionTools({ handle, providerId: "smolmachines" }),
    ).rejects.toMatchObject({ failureClass: "infra" });
    expect(requests().at(-1)).toMatchObject({
      method: "DELETE",
      url: origin + "/v1/machines/machine-1?includeUsage=true",
    });
  });
});

function jobOutput(
  url: URL,
  {
    dataB64,
    data = "",
    eof = true,
    offset,
    nextOffset,
    size,
  }: {
    dataB64?: string;
    data?: string;
    eof?: boolean;
    offset?: number;
    nextOffset?: number;
    size?: number;
  } = {},
) {
  const start = offset ?? Number(url.searchParams.get("offset"));
  const next = nextOffset ?? start + (dataB64 ? atob(dataB64).length : 0);
  return Response.json({
    stream: url.searchParams.get("stream"),
    offset: start,
    nextOffset: next,
    data,
    ...(dataB64 === undefined ? {} : { dataB64 }),
    eof,
    size: size ?? next,
  });
}

const pollFromStart = { stdoutOffset: 0, stderrOffset: 0, maxBytes: 100 };

function spawnGuestCommand([command, ...args]: string[]) {
  const child = spawn(command, args, {
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 8_000,
    killSignal: "SIGKILL",
  });
  let stdout = "";
  child.stdout.setEncoding("utf8").on("data", (data: string) => {
    stdout += data;
  });
  const done = new Promise<{ code: number | null; stdout: string }>(
    (resolve, reject) => {
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stdout }));
    },
  );
  return { child, done };
}

function liveGroupMembers(group: number): number[] {
  return readdirSync("/proc")
    .filter((name) => /^\d+$/.test(name))
    .map(Number)
    .filter((pid) => {
      try {
        const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
        const [state, , pgid] = stat
          .slice(stat.lastIndexOf(") ") + 2)
          .split(" ");
        // A zombie cannot run or be signalled. Its parent is responsible for reaping.
        return state !== "Z" && Number(pgid) === group;
      } catch (error) {
        if (
          (error as NodeJS.ErrnoException).code === "ENOENT" ||
          (error as NodeJS.ErrnoException).code === "ESRCH"
        )
          return false;
        throw error;
      }
    });
}

async function linuxDetachedFixture(command: string) {
  let jobCommand: string[] = [];
  const f = sessionFixture({
    job: (_url, init) => {
      if (init?.method !== "POST") return Response.json({ state: "running" });
      jobCommand = JSON.parse(requestBody(init.body)).command;
      return Response.json({ id: "job" }, { status: 202 });
    },
    shell: async (_script, command) => {
      const { code, stdout } = await spawnGuestCommand(command).done;
      return finished(stdout, code ?? 1);
    },
  });
  const handle = await f.open();
  const { remoteCommandRef: ref } = await handle.startDetached(command);
  const prefix = `/tmp/.kubik-smol-${ref.split(":")[0]}`;
  return {
    start: () => spawnGuestCommand(jobCommand),
    kill: () => handle.killDetached(ref),
    pidFile: prefix + ".pid",
    cancelledFile: prefix + ".cancelled",
    clean: () =>
      Promise.all(
        [".pid", ".cancelled", ".pgid"].map((ext) =>
          rm(prefix + ext, { force: true }),
        ),
      ),
  };
}

async function expectLinuxTreeKilled(ignoreTerm: boolean) {
  const dir = await mkdtemp("/tmp/kubik-smol-test-");
  const ready = dir + "/ready";
  const term = dir + "/term";
  const trap = ignoreTerm
    ? "trap '' TERM"
    : `trap 'echo TERM > "${term}"; exit 0' TERM`;
  const child = `${trap}; echo "$BASHPID" > "${ready}"; while :; do sleep .05; done`;
  const f = await linuxDetachedFixture(`bash -c ${shellQuote(child)} & wait`);
  const job = f.start();
  let pgid: number | undefined;
  try {
    await vi.waitFor(() => expect(existsSync(ready)).toBe(true));
    pgid = Number(readFileSync(f.pidFile, "utf8"));
    const childPid = Number(readFileSync(ready, "utf8"));
    expect(liveGroupMembers(pgid)).toEqual(
      expect.arrayContaining([pgid, childPid]),
    );
    await f.kill();
    await vi.waitFor(() => expect(liveGroupMembers(pgid!)).toEqual([]));
    expect(existsSync(term)).toBe(!ignoreTerm);
    await job.done;
  } finally {
    if (pgid && liveGroupMembers(pgid).length) process.kill(-pgid, "SIGKILL");
    job.child.kill("SIGKILL");
    await job.done;
    await f.clean();
    await rm(dir, { recursive: true, force: true });
  }
}

describe("Smol Machines detached commands under Linux", () => {
  it.runIf(process.platform === "linux")(
    "stops a TERM-respecting process tree",
    () => expectLinuxTreeKilled(false),
  );

  it.runIf(process.platform === "linux")(
    "escalates to KILL for a TERM-ignoring descendant",
    () => expectLinuxTreeKilled(true),
  );

  it.runIf(process.platform === "linux")(
    "cancels before the job writes a PID",
    async () => {
      const f = await linuxDetachedFixture("echo unexpected");
      try {
        expect(existsSync(f.pidFile)).toBe(false);
        await f.kill();
        expect(existsSync(f.cancelledFile)).toBe(true);
        expect(await f.start().done).toEqual({ code: 143, stdout: "" });
      } finally {
        await f.clean();
      }
    },
  );

  it.runIf(process.platform === "linux")(
    "leaves an unrelated process group alone",
    async () => {
      const f = await linuxDetachedFixture("echo unexpected");
      const unrelated = spawnGuestCommand([
        "setsid",
        "bash",
        "-c",
        "echo ready; exec sleep 6",
      ]);
      try {
        const pid = unrelated.child.pid!;
        await vi.waitFor(() => expect(liveGroupMembers(pid)).toContain(pid));
        await writeFile(f.pidFile, String(pid));
        await f.kill();
        expect(liveGroupMembers(pid)).toContain(pid);
        expect(existsSync(f.cancelledFile)).toBe(true);
      } finally {
        unrelated.child.kill("SIGKILL");
        await unrelated.done;
        await f.clean();
      }
    },
  );
});

describe("Smol Machines detached Session Commands", () => {
  it("starts a native job and polls each stream by offset with explicit gaps", async () => {
    const f = sessionFixture({
      job: (url, init) => {
        if (init?.method === "POST")
          return Response.json({ id: "job-1" }, { status: 202 });
        if (!url.pathname.endsWith("/output"))
          return Response.json({ state: "running" });
        return url.searchParams.get("stream") === "stdout"
          ? jobOutput(url, {
              data: "hello",
              dataB64: btoa("hello"),
              offset: 10,
              eof: false,
            })
          : jobOutput(url, { data: "err", dataB64: btoa("err"), eof: false });
      },
    });
    const h = await f.open();
    const { remoteCommandRef } = await h.startDetached("echo hello", {
      cwd: "/tmp",
    });
    const result = await h.pollDetached(remoteCommandRef, {
      stdoutOffset: 3,
      stderrOffset: 7,
      maxBytes: 100,
    });
    expect(result).toMatchObject({
      status: "running",
      stdoutChunk: "[Smol Machines output gap: bytes 3 to 10 lost]\nhello",
      stderrChunk: "err",
      nextStdoutOffset: 15,
      nextStderrOffset: 10,
    });
    const requests = f.requests().filter((r) => r.url.includes("/jobs"));
    expect(JSON.parse(requestBody(requests[0].body))).toMatchObject({
      cwd: "/tmp",
      command: ["sh", "-c", expect.stringContaining("setsid --wait")],
    });
    const outputs = requests.filter((r) => r.url.includes("/output"));
    expect(
      outputs.map((r) => new URL(r.url).searchParams.get("offset")),
    ).toEqual(["3", "7"]);
    expect(outputs.every((r) => !new URL(r.url).searchParams.has("wait"))).toBe(
      true,
    );
  });

  async function expectCancelledExit(code: number) {
    let cancelled = false;
    const f = sessionFixture({
      job: (url, init) =>
        init?.method === "POST"
          ? Response.json({ id: "job" }, { status: 202 })
          : url.pathname.endsWith("/output")
            ? jobOutput(url)
            : Response.json(
                cancelled
                  ? { state: "exited", exitCode: code }
                  : { state: "running" },
              ),
      shell: (script) => {
        if (script.includes("kill -TERM")) {
          cancelled = true;
          expect(script).toContain("/proc/$p/cmdline");
          expect(script).toContain("sleep 1");
          expect(script).toContain("kill -KILL");
          return finished();
        }
        return finished(cancelled ? "cancelled" : "");
      },
    });
    const h = await f.open();
    const { remoteCommandRef } = await h.startDetached("sleep 5");
    await h.killDetached(remoteCommandRef);
    for (let poll = 0; poll < 2; poll++) {
      expect(
        await h.pollDetached(remoteCommandRef, pollFromStart),
      ).toMatchObject({ status: "exited", exitCode: 143 });
    }
    expect(f.commands).toHaveLength(2);
  }

  it("records a TERM-only cancellation", () => expectCancelledExit(15));
  it("records a cancellation with KILL escalation", () =>
    expectCancelledExit(9));

  it.each([15, 9])(
    "preserves an ordinary exit %s without a cancellation record",
    async (code) => {
      const f = sessionFixture({
        job: (url, init) =>
          init?.method === "POST"
            ? Response.json({ id: "job" }, { status: 202 })
            : url.pathname.endsWith("/output")
              ? jobOutput(url)
              : Response.json({ state: "exited", exitCode: code }),
        shell: () => finished(),
      });
      const h = await f.open();
      const { remoteCommandRef } = await h.startDetached(`exit ${code}`);
      expect(
        await h.pollDetached(remoteCommandRef, {
          stdoutOffset: 0,
          stderrOffset: 0,
          maxBytes: 100,
        }),
      ).toMatchObject({ status: "exited", exitCode: code });
    },
  );

  it("keeps a successful exit when kill arrives after the job exits", async () => {
    const f = sessionFixture({
      job: (url, init) =>
        init?.method === "POST"
          ? Response.json({ id: "job" }, { status: 202 })
          : url.pathname.endsWith("/output")
            ? jobOutput(url)
            : Response.json({ state: "exited", exitCode: 0 }),
    });
    const h = await f.open();
    const { remoteCommandRef } = await h.startDetached("exit 0");
    await h.killDetached(remoteCommandRef);
    expect(f.commands).toHaveLength(0);
    expect(await h.pollDetached(remoteCommandRef, pollFromStart)).toEqual({
      status: "exited",
      exitCode: 0,
      stdoutChunk: "",
      stderrChunk: "",
      nextStdoutOffset: 0,
      nextStderrOffset: 0,
    });
  });

  it.each([
    ["missing data with an advancing offset", { nextOffset: 4 }],
    ["an offset behind the request", { offset: 1 }],
    ["a non-integer offset", { offset: 2.5 }],
    ["an unsafe offset", { offset: Number.MAX_SAFE_INTEGER + 1 }],
  ] as const)("rejects %s", async (_, output) => {
    const f = sessionFixture({
      job: (url, init) =>
        init?.method === "POST"
          ? Response.json({ id: "job" }, { status: 202 })
          : url.pathname.endsWith("/output")
            ? jobOutput(url, output)
            : Response.json({ state: "running" }),
    });
    const h = await f.open();
    const { remoteCommandRef } = await h.startDetached("sleep 5");
    await expect(
      h.pollDetached(remoteCommandRef, {
        ...pollFromStart,
        stdoutOffset: 2,
        stderrOffset: 2,
      }),
    ).rejects.toThrow("Invalid detached job output");
  });

  it("reports an exited job as running until both streams drain and re-reads partial UTF-8", async () => {
    let drained = false;
    const f = sessionFixture({
      job: (url, init) => {
        if (init?.method === "POST")
          return Response.json({ id: "job" }, { status: 202 });
        if (!url.pathname.endsWith("/output"))
          return Response.json({ state: "exited", exitCode: 0 });
        if (url.searchParams.get("stream") === "stdout") return jobOutput(url);
        if (drained) {
          expect(url.searchParams.get("offset")).toBe("1");
          return jobOutput(url, { data: "€", dataB64: "4oKs" });
        }
        return jobOutput(url, { dataB64: "YeKC", eof: false, size: 4 });
      },
    });
    const h = await f.open();
    const { remoteCommandRef } = await h.startDetached("printf 'a€' >&2");
    const partial = await h.pollDetached(remoteCommandRef, pollFromStart);
    expect(partial).toMatchObject({
      status: "running",
      stderrChunk: "a",
      nextStderrOffset: 1,
    });
    expect(partial).not.toHaveProperty("exitCode");
    expect(f.commands).toHaveLength(0);
    drained = true;
    expect(
      await h.pollDetached(remoteCommandRef, {
        ...pollFromStart,
        stderrOffset: partial.nextStderrOffset,
      }),
    ).toMatchObject({
      status: "exited",
      exitCode: 0,
      stderrChunk: "€",
      nextStderrOffset: 4,
    });
  });

  it.each(["stopped", "404"])(
    "reports a %s machine as lost without requesting the job",
    async (state) => {
      let started = true;
      const f = sessionFixture({
        preflight: () =>
          started
            ? Response.json({ state: "started" })
            : state === "404"
              ? problem(404, "missing machine")
              : Response.json({ state }),
        job: () => Response.json({ id: "job" }, { status: 202 }),
      });
      const h = await f.open();
      const { remoteCommandRef } = await h.startDetached("sleep 5");
      started = false;
      expect(
        await h.pollDetached(remoteCommandRef, {
          stdoutOffset: 2,
          stderrOffset: 4,
          maxBytes: 100,
        }),
      ).toEqual({
        status: "lost",
        stdoutChunk: "",
        stderrChunk: "",
        nextStdoutOffset: 2,
        nextStderrOffset: 4,
      });
      expect(
        f
          .requests()
          .filter((r) => r.url.includes("/jobs"))
          .map((r) => r.method),
      ).toEqual(["POST"]);
    },
  );

  it("reports a lost job without reading output", async () => {
    const f = sessionFixture({
      job: (_url, init) =>
        init?.method === "POST"
          ? Response.json({ id: "job" }, { status: 202 })
          : Response.json({ state: "lost" }),
    });
    const h = await f.open();
    const { remoteCommandRef } = await h.startDetached("sleep 5");
    expect(
      await h.pollDetached(remoteCommandRef, {
        stdoutOffset: 2,
        stderrOffset: 4,
        maxBytes: 100,
      }),
    ).toMatchObject({
      status: "lost",
      nextStdoutOffset: 2,
      nextStderrOffset: 4,
    });
    expect(f.requests().some((r) => r.url.includes("/output"))).toBe(false);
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
    // Only the refused preview's state check: the connect made no request.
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
