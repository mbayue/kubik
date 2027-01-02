import { afterEach, describe, expect, it, vi } from "vitest";
import { makeFetchMock, jsonRes } from "../testHelpers.js";
import { redactSensitiveText } from "../redaction.js";
import { createTarGz } from "./archive.js";
import type { PendingCleanupMetadata, ReconcileReport } from "./adapter.js";
import { createBoatAdapter } from "./boat.js";

const id = "bx_23456789";
const sandboxPath = "/api/v1/sandboxes/" + id;
const key = "example-boat-byok-key";
const env = { BOAT_API_KEY: "ambient-boat-key" };
const runSpec = { runId: "run-boat", attemptNumber: 1, timeoutSeconds: 10 };

describe("boat.dev adapter", () => {
  // Recovery waits run on faked time in the tests below, so a failed
  // assertion can never leak fake timers into the next test.
  afterEach(() => {
    vi.useRealTimers();
  });
  it("uses the caller's key, privacy flags, and a confirmed delete", async () => {
    const mock = makeFetchMock((req) =>
      req.method === "POST"
        ? jsonRes({ ttlSeconds: 120, sandbox: { id, state: "ready" } }, 202)
        : jsonRes({ ok: true }, 202),
    );
    const adapter = createBoatAdapter(mock.fetchMock, env);
    expect(adapter.configured({ byokOnly: true })).toBe(false);
    const handle = await adapter.create(runSpec, {
      boatApiKey: key,
      byokOnly: true,
    });
    expect(mock.requests[0]).toMatchObject({
      method: "POST",
      redirect: "error",
      headers: { authorization: "Bearer " + key },
      body: {
        type: "default",
        ttlSeconds: 120,
        noEnv: true,
        snapshots: false,
        monitoring: false,
      },
    });
    expect(mock.requests[0]?.headers["idempotency-key"]).toMatch(
      /^[0-9a-f-]{36}$/,
    );
    await handle.kill();
    expect(mock.requests[1]).toMatchObject({
      method: "DELETE",
      url: "https://boat.dev" + sandboxPath,
      headers: { "x-ascii-confirm-delete": id },
    });
  });

  it("classifies a plan size gate as infrastructure without echoing arbitrary error details", async () => {
    const mock = makeFetchMock(() =>
      jsonRes({ code: "machine_class_plan_required", message: key }, 403),
    );
    await expect(
      createBoatAdapter(mock.fetchMock, env).create(runSpec),
    ).rejects.toMatchObject({
      status: 403,
      failureClass: "infra",
      message:
        "boat.dev request failed: HTTP 403 (machine_class_plan_required)",
    });
  });

  it("deletes an accepted create that arrives after cancellation", async () => {
    const controller = new AbortController();
    let resolveCreate!: (value: Response) => void;
    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    let posts = 0;
    const mock = makeFetchMock((req) => {
      if (req.method === "POST") {
        posts += 1;
        if (posts === 1) {
          requestStarted();
          return new Promise<Response>((resolve) => {
            resolveCreate = resolve;
          });
        }
        // The recovery replay: the idempotency key returns the sandbox the
        // first POST lands, so it is deleted by its own id.
        return jsonRes(
          { ttlSeconds: 120, sandbox: { id, state: "provisioning" } },
          202,
        );
      }
      return jsonRes({ ok: true }, 202);
    });
    const pending = createBoatAdapter(mock.fetchMock, env).create({
      ...runSpec,
      signal: controller.signal,
    });
    const cancelled = expect(pending).rejects.toMatchObject({ status: 499 });
    await started;
    controller.abort();
    // The rejection no longer waits for the in-flight POST: the recovery
    // replays the create under the same idempotency key and deletes the
    // sandbox that reply names.
    await cancelled;
    expect(mock.requests[1]).toMatchObject({ method: "POST" });
    // The recovery replays under the first POST's idempotency key, so the
    // server answers with the sandbox the first POST lands.
    expect(mock.requests[0]?.headers["idempotency-key"]).toMatch(
      /^[0-9a-f-]{36}$/,
    );
    expect(mock.requests[1]?.headers["idempotency-key"]).toBe(
      mock.requests[0]?.headers["idempotency-key"],
    );
    expect(mock.requests[2]).toMatchObject({
      method: "DELETE",
      headers: { "x-ascii-confirm-delete": id },
    });
    // The original POST settles late; nothing is left to clean up after it.
    resolveCreate(
      jsonRes({ ttlSeconds: 120, sandbox: { id, state: "provisioning" } }, 202),
    );
    expect(mock.requests).toHaveLength(3);
  });

  it("deletes the sandbox the original POST lands when recovery found nothing", async () => {
    const lateId = "bx_late4821";
    const controller = new AbortController();
    let settleCreate!: (value: Response | PromiseLike<Response>) => void;
    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    let posts = 0;
    const mock = makeFetchMock((req) => {
      if (req.method === "POST") {
        posts += 1;
        if (posts === 1) {
          requestStarted();
          return new Promise<Response>((resolve) => {
            settleCreate = resolve;
          });
        }
        // The recovery replay fails outright, so recovery deletes nothing.
        return jsonRes({ code: "create_refused", message: "no" }, 422);
      }
      if (req.method === "GET") {
        // The name lookup finds no sandbox either.
        return jsonRes({ sandboxes: [] }, 200);
      }
      return jsonRes({ ok: true }, 202);
    });
    const pending = createBoatAdapter(mock.fetchMock, env).create({
      ...runSpec,
      signal: controller.signal,
    });
    const cancelled = expect(pending).rejects.toMatchObject({ status: 499 });
    vi.useFakeTimers();
    await started;
    controller.abort();
    // The original POST lands after the recovery replay and the name lookup
    // have both missed it (their retries take about two seconds). Advancing
    // faked time fires those waits and then the late landing, in order,
    // without spending the two and a half real seconds.
    setTimeout(
      () =>
        settleCreate(
          jsonRes(
            { ttlSeconds: 120, sandbox: { id: lateId, state: "provisioning" } },
            202,
          ),
        ),
      2_500,
    );
    await vi.advanceTimersByTimeAsync(2_500);
    await cancelled;
    // Recovery ran: one replay and the empty name lookup.
    expect(mock.requests[1]).toMatchObject({ method: "POST" });
    expect(mock.requests[2]?.url).toContain("/sandboxes?limit=10&name=");
    // The late reply names a billed sandbox; it is deleted exactly once, by
    // its own ID.
    const deletes = mock.requests.filter((req) => req.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toMatchObject({
      headers: { "x-ascii-confirm-delete": lateId },
    });
  });

  it("deletes nothing and stays quiet when the original POST rejects late and recovery found nothing", async () => {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);
    try {
      const controller = new AbortController();
      let rejectCreate!: (reason?: unknown) => void;
      let requestStarted!: () => void;
      const started = new Promise<void>((resolve) => {
        requestStarted = resolve;
      });
      let posts = 0;
      const mock = makeFetchMock((req) => {
        if (req.method === "POST") {
          posts += 1;
          if (posts === 1) {
            requestStarted();
            return new Promise<Response>((_resolve, reject) => {
              rejectCreate = reject;
            });
          }
          return jsonRes({ code: "create_refused", message: "no" }, 422);
        }
        if (req.method === "GET") {
          return jsonRes({ sandboxes: [] }, 200);
        }
        return jsonRes({ ok: true }, 202);
      });
      const pending = createBoatAdapter(mock.fetchMock, env).create({
        ...runSpec,
        signal: controller.signal,
      });
      const cancelled = expect(pending).rejects.toMatchObject({ status: 499 });
      vi.useFakeTimers();
      await started;
      controller.abort();
      // The original POST rejects after recovery has missed it; the
      // unhandled-rejection judgement must run after that rejection fired.
      const rejected = new Promise<void>((resolve) => {
        setTimeout(() => {
          rejectCreate(new Error("original POST transport died"));
          resolve();
        }, 2_500);
      });
      await vi.advanceTimersByTimeAsync(2_500);
      await cancelled;
      await rejected;
      expect(
        mock.requests.filter((req) => req.method === "DELETE"),
        "a rejected POST must not delete anything",
      ).toEqual([]);
      // The unhandled-rejection judgement needs a real event loop turn, so
      // it waits on the real clock, not the faked one.
      vi.useRealTimers();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });

  it("releases a tracked caller at once and reports the late delete it lands", async () => {
    const lateId = "bx_tracked9001";
    const controller = new AbortController();
    let settleCreate!: (value: Response | PromiseLike<Response>) => void;
    let postResolved = false;
    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    let posts = 0;
    const mock = makeFetchMock((req) => {
      if (req.method === "POST") {
        posts += 1;
        if (posts === 1) {
          requestStarted();
          return new Promise<Response>((resolve) => {
            settleCreate = (value: Response | PromiseLike<Response>) => {
              postResolved = true;
              resolve(value);
            };
          });
        }
        // The recovery replay fails outright, so recovery deletes nothing.
        return jsonRes({ code: "create_refused", message: "no" }, 422);
      }
      if (req.method === "GET") {
        return jsonRes({ sandboxes: [] }, 200);
      }
      return jsonRes({ ok: true }, 202);
    });
    const tracked: Array<{
      report: Promise<ReconcileReport>;
      meta?: PendingCleanupMetadata;
    }> = [];
    const pending = createBoatAdapter(mock.fetchMock, env).create({
      ...runSpec,
      signal: controller.signal,
      trackPendingCleanup: (report, meta) => {
        tracked.push({ report, meta });
      },
    });
    const cancelled = expect(pending).rejects.toMatchObject({ status: 499 });
    vi.useFakeTimers();
    await started;
    controller.abort();
    // The POST stays in flight long past the recovery retries; a tracked
    // caller must be released before it ever settles.
    setTimeout(
      () =>
        settleCreate(
          jsonRes(
            { ttlSeconds: 120, sandbox: { id: lateId, state: "provisioning" } },
            202,
          ),
        ),
      8_000,
    );
    // Two seconds of faked time finish the recovery replay and the name
    // lookup, releasing the caller and registering the late delete while
    // the POST is still stalled.
    await vi.advanceTimersByTimeAsync(2_000);
    await cancelled;
    expect(tracked, "the late delete was never registered").toHaveLength(1);
    expect(postResolved, "the caller waited for the stalled POST").toBe(false);
    // The stalled POST then lands, and its sandbox is deleted.
    await vi.advanceTimersByTimeAsync(6_000);
    const report = await tracked[0].report;
    expect(report).toMatchObject({ status: "settled", found: 1, deleted: 1 });
    const deletes = mock.requests.filter((req) => req.method === "DELETE");
    expect(deletes).toHaveLength(1);
    expect(deletes[0]).toMatchObject({
      headers: { "x-ascii-confirm-delete": lateId },
    });
  });

  it("reports a late POST refusal as settled with nothing found", async () => {
    const controller = new AbortController();
    let settleCreate!: (value: Response | PromiseLike<Response>) => void;
    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    let posts = 0;
    const mock = makeFetchMock((req) => {
      if (req.method === "POST") {
        posts += 1;
        if (posts === 1) {
          requestStarted();
          return new Promise<Response>((resolve) => {
            settleCreate = resolve;
          });
        }
        return jsonRes({ code: "create_refused", message: "no" }, 422);
      }
      if (req.method === "GET") {
        return jsonRes({ sandboxes: [] }, 200);
      }
      return jsonRes({ ok: true }, 202);
    });
    const tracked: Array<{ report: Promise<ReconcileReport> }> = [];
    const pending = createBoatAdapter(mock.fetchMock, env).create({
      ...runSpec,
      signal: controller.signal,
      trackPendingCleanup: (report) => {
        tracked.push({ report });
      },
    });
    const cancelled = expect(pending).rejects.toMatchObject({ status: 499 });
    await started;
    vi.useFakeTimers();
    controller.abort();
    // The late POST is answered with the server's own refusal, which proves
    // nothing was created.
    setTimeout(
      () =>
        settleCreate(jsonRes({ code: "create_refused", message: "no" }, 422)),
      2_500,
    );
    await vi.advanceTimersByTimeAsync(2_500);
    await cancelled;
    expect(tracked, "the late delete was never registered").toHaveLength(1);
    const report = await tracked[0].report;
    expect(report).toMatchObject({ status: "settled", found: 0, deleted: 0 });
    expect(mock.requests.filter((req) => req.method === "DELETE")).toEqual([]);
  });

  it("reports a late reply the server answered with HTTP 499 as incomplete", async () => {
    // nginx's own 499 (client closed request) can reach a client as an HTTP
    // status, and nothing promises boat.dev never sends one; on the main
    // create path it says as little about whether the create landed as a
    // caller abort does, so a late 499 must not read as a clear refusal
    // either.
    const controller = new AbortController();
    let settleCreate!: (value: Response | PromiseLike<Response>) => void;
    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    let posts = 0;
    const mock = makeFetchMock((req) => {
      if (req.method === "POST") {
        posts += 1;
        if (posts === 1) {
          requestStarted();
          return new Promise<Response>((resolve) => {
            settleCreate = resolve;
          });
        }
        return jsonRes({ code: "create_refused", message: "no" }, 422);
      }
      if (req.method === "GET") {
        return jsonRes({ sandboxes: [] }, 200);
      }
      return jsonRes({ ok: true }, 202);
    });
    const tracked: Array<{ report: Promise<ReconcileReport> }> = [];
    const pending = createBoatAdapter(mock.fetchMock, env).create({
      ...runSpec,
      signal: controller.signal,
      trackPendingCleanup: (report) => {
        tracked.push({ report });
      },
    });
    const cancelled = expect(pending).rejects.toMatchObject({ status: 499 });
    await started;
    vi.useFakeTimers();
    controller.abort();
    setTimeout(
      () => settleCreate(jsonRes({ code: "client_closed" }, 499)),
      2_500,
    );
    await vi.advanceTimersByTimeAsync(2_500);
    await cancelled;
    expect(tracked, "the late delete was never registered").toHaveLength(1);
    const report = await tracked[0].report;
    expect(report).toMatchObject({ status: "incomplete", found: 0 });
    expect(mock.requests.filter((req) => req.method === "DELETE")).toEqual([]);
  });

  it("reports a late reply with no usable sandbox ID as incomplete", async () => {
    const controller = new AbortController();
    let settleCreate!: (value: Response | PromiseLike<Response>) => void;
    let requestStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      requestStarted = resolve;
    });
    let posts = 0;
    const mock = makeFetchMock((req) => {
      if (req.method === "POST") {
        posts += 1;
        if (posts === 1) {
          requestStarted();
          return new Promise<Response>((resolve) => {
            settleCreate = resolve;
          });
        }
        return jsonRes({ code: "create_refused", message: "no" }, 422);
      }
      if (req.method === "GET") {
        return jsonRes({ sandboxes: [] }, 200);
      }
      return jsonRes({ ok: true }, 202);
    });
    const tracked: Array<{ report: Promise<ReconcileReport> }> = [];
    const pending = createBoatAdapter(mock.fetchMock, env).create({
      ...runSpec,
      signal: controller.signal,
      trackPendingCleanup: (report) => {
        tracked.push({ report });
      },
    });
    const cancelled = expect(pending).rejects.toMatchObject({ status: 499 });
    await started;
    vi.useFakeTimers();
    controller.abort();
    setTimeout(
      () =>
        settleCreate(
          jsonRes({ ttlSeconds: 120, sandbox: { id: "bad id!" } }, 202),
        ),
      2_500,
    );
    await vi.advanceTimersByTimeAsync(2_500);
    await cancelled;
    expect(tracked, "the late delete was never registered").toHaveLength(1);
    const report = await tracked[0].report;
    expect(report).toMatchObject({ status: "incomplete", found: 0 });
    expect(mock.requests.filter((req) => req.method === "DELETE")).toEqual([]);
  });

  it("recovers a create the server answered with HTTP 499 without reading it as a caller abort", async () => {
    // nginx's own 499 (client closed request) can reach a client as an HTTP
    // status, and nothing promises boat.dev never sends one. The reply says
    // nothing about whether the create landed, so it recovers like an abort
    // would, while the caller sees the server's own error instead of a
    // cancellation the caller never made.
    let posts = 0;
    const mock = makeFetchMock((req) => {
      if (req.method === "POST") {
        posts += 1;
        if (posts === 1) {
          return jsonRes({ code: "client_closed" }, 499);
        }
        // The recovery replay under the same idempotency key: the create
        // landed, so it is deleted by its own id.
        return jsonRes(
          { ttlSeconds: 120, sandbox: { id, state: "provisioning" } },
          202,
        );
      }
      return jsonRes({ ok: true }, 202);
    });
    const pending = createBoatAdapter(mock.fetchMock, env).create(runSpec);
    await expect(pending).rejects.toMatchObject({
      status: 499,
      message: "boat.dev request failed: HTTP 499 (client_closed)",
    });
    expect(mock.requests[1]).toMatchObject({ method: "POST" });
    // The recovery replays under the first POST's idempotency key, so the
    // server answers with the sandbox the first POST lands.
    expect(mock.requests[0]?.headers["idempotency-key"]).toMatch(
      /^[0-9a-f-]{36}$/,
    );
    expect(mock.requests[1]?.headers["idempotency-key"]).toBe(
      mock.requests[0]?.headers["idempotency-key"],
    );
    expect(mock.requests[2]).toMatchObject({
      method: "DELETE",
      headers: { "x-ascii-confirm-delete": id },
    });
  });

  it("keeps native detached offsets byte-exact and drains output before reporting exit", async () => {
    const mock = makeFetchMock((req) => {
      expect(req.url).toContain(sandboxPath + "/commands/123");
      return req.url.includes("stdoutOffset=5")
        ? jsonRes({
            running: false,
            more: false,
            exitCode: 3,
            stdout: "éZ",
            stderr: "",
            stdoutNextOffset: 8,
            stderrNextOffset: 0,
          })
        : jsonRes({
            running: false,
            more: false,
            exitCode: 3,
            stdout: "A🙂éZ",
            stderr: "",
            stdoutNextOffset: 8,
            stderrNextOffset: 0,
          });
    });
    const adapter = createBoatAdapter(mock.fetchMock, env);
    const session = await adapter.connectSessionSandbox!(id);
    expect(
      await session.pollDetached("123", {
        stdoutOffset: 0,
        stderrOffset: 0,
        maxBytes: 6,
      }),
    ).toEqual({
      status: "running",
      stdoutChunk: "A🙂",
      stderrChunk: "",
      nextStdoutOffset: 5,
      nextStderrOffset: 0,
    });
    expect(
      await session.pollDetached("123", {
        stdoutOffset: 5,
        stderrOffset: 0,
        maxBytes: 6,
      }),
    ).toEqual({
      status: "exited",
      exitCode: 3,
      stdoutChunk: "éZ",
      stderrChunk: "",
      nextStdoutOffset: 8,
      nextStderrOffset: 0,
    });
  });

  it("cancels a foreground command through the native process endpoint", async () => {
    const controller = new AbortController();
    const mock = makeFetchMock((req) => {
      if (req.method === "POST") return jsonRes({ processId: 123, pid: 123 });
      if (req.method === "DELETE") return jsonRes({ ok: true });
      controller.abort();
      return jsonRes({});
    });
    const session = await createBoatAdapter(mock.fetchMock, env)
      .connectSessionSandbox!(id);
    await expect(
      session.exec("sleep 10", {
        timeoutSeconds: 15,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ status: 499 });
    expect(mock.requests[2]).toMatchObject({
      method: "DELETE",
      url: "https://boat.dev" + sandboxPath + "/commands/123",
    });
  });

  it("checks sandbox state before trusting a stopped usage meter", async () => {
    const meter = {
      running: false,
      sandboxType: "small",
      seconds: 10,
      dollars: 0.0001,
      billingMultiplier: 0.5,
    };
    const live = makeFetchMock(() =>
      jsonRes({ sandbox: { id, state: "running" } }),
    );
    expect(
      await createBoatAdapter(live.fetchMock, env).getUsageByRef!(id),
    ).toBeNull();
    expect(live.requests).toHaveLength(1);
    const deleted = makeFetchMock((req) =>
      req.url.endsWith("/usage") ? jsonRes(meter) : jsonRes({}, 404),
    );
    expect(
      await createBoatAdapter(deleted.fetchMock, env).getUsageByRef!(id),
    ).toEqual({
      exact: true,
      costUsd: 0.0001,
      runningSeconds: 20,
      vcpuSeconds: 40,
      memGiBSeconds: 80,
    });
  });

  it("refuses signed URLs outside the observed boat.dev transfer service", async () => {
    const guest = guestMock({
      url: "https://on.boat.dev.example.com/file-transfer?token=secret",
    });
    const session = await createBoatAdapter(guest.fetchMock, env)
      .connectSessionSandbox!(id);
    await expect(session.readFile("/tmp/example", 5)).rejects.toThrow(
      "invalid signed file URL",
    );
    // The private staging directory is still removed.
    expect(guest.commands.at(-1)).toContain("rm -rf -- ");
  });

  it("downloads an archive through private staging and a signed URL", async () => {
    const guest = guestMock({ payload: new Uint8Array([1, 2, 3, 4, 5]) });
    const session = await createBoatAdapter(guest.fetchMock, env)
      .connectSessionSandbox!(id);
    expect(
      Array.from(await session.downloadArchive("/home/user/project", 1024)),
    ).toEqual([1, 2, 3, 4, 5]);
    expect(guest.commands.some((command) => command.includes("tar -czf"))).toBe(
      true,
    );
    expect(guest.commands.some((command) => command.includes("mktemp"))).toBe(
      true,
    );
    const download = guest.requests.find((req) =>
      req.url.endsWith("/files/download-url"),
    );
    expect(download?.body).toMatchObject({ ttlSeconds: 150 });
  });

  it("grants a 25 MiB upload a deadline over the slowest measured rate", async () => {
    const guest = guestMock({ payload: new Uint8Array(8) });
    const session = await createBoatAdapter(guest.fetchMock, env)
      .connectSessionSandbox!(id);
    await session.writeFile("/tmp/big", new Uint8Array(25 * 1024 * 1024));
    const upload = guest.requests.find((req) =>
      req.url.endsWith("/files/upload-url"),
    );
    // The 2 MiB signed upload measured in docs/research/boat-sandbox.md
    // took 10,491 ms, about 195 KiB/s (1 sample), so a 25 MiB upload needs
    // about 131 s at that rate. The URL's TTL carries the transfer budget
    // plus 30 s and must clear that need with room.
    expect(upload?.body).toMatchObject({ ttlSeconds: 260 });
  });

  it("uploads an archive through private staging and a signed URL", async () => {
    const guest = guestMock({ payload: new Uint8Array([3, 1, 4, 1, 5]) });
    const session = await createBoatAdapter(guest.fetchMock, env)
      .connectSessionSandbox!(id);
    const blob = await createTarGz([
      {
        path: "hello.txt",
        bytes: new TextEncoder().encode("boat.dev archive"),
      },
    ]);
    await session.uploadArchive("/home/user/project", blob);
    expect(guest.commands.some((command) => command.includes("tar -xzf"))).toBe(
      true,
    );
    const upload = guest.requests.find((req) =>
      req.url.endsWith("/files/upload-url"),
    );
    expect(upload?.body).toMatchObject({
      path: "/tmp/.kubik-boat-AbCdEfGhJk/payload",
      ttlSeconds: 150,
    });
    const put = guest.requests.find(
      (req) => req.method === "PUT" && req.url.startsWith("https://box-node-"),
    );
    expect(put?.rawBody).toBeInstanceOf(Uint8Array);
    expect((put?.rawBody as Uint8Array).byteLength).toBeGreaterThan(0);
    // The guest archive file and the staging directory are both removed.
    expect(guest.commands.some((command) => command.includes("rm -f"))).toBe(
      true,
    );
    expect(
      guest.commands.some((command) => command.includes("rm -rf -- ")),
    ).toBe(true);
  });

  it("kills a detached command that starts after the caller aborts", async () => {
    const controller = new AbortController();
    let resolveStart!: (value: Response) => void;
    let startBegun!: () => void;
    const began = new Promise<void>((resolve) => {
      startBegun = resolve;
    });
    const mock = makeFetchMock((req) => {
      if (req.method === "POST" && req.url.endsWith("/commands")) {
        startBegun();
        return new Promise<Response>((resolve) => {
          resolveStart = resolve;
        });
      }
      return jsonRes({ ok: true });
    });
    const session = await createBoatAdapter(mock.fetchMock, env)
      .connectSessionSandbox!(id);
    const cancelled = expect(
      session.exec("sleep 10", {
        timeoutSeconds: 30,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ status: 499 });
    await began;
    controller.abort();
    resolveStart(jsonRes({ processId: 123, pid: 123 }));
    await cancelled;
    // The kill is detached: it runs once the start reply names the command,
    // after the exec already rejected.
    await vi.waitFor(() => {
      expect(
        mock.requests.find(
          (req) => req.method === "DELETE" && req.url.includes("/commands/123"),
        ),
      ).toMatchObject({ method: "DELETE" });
    });
  });

  it("keeps polling while the provider reports more output pages", async () => {
    let polls = 0;
    const mock = makeFetchMock((req) => {
      expect(req.url).toContain(sandboxPath + "/commands/123");
      polls++;
      return polls === 1
        ? jsonRes({
            running: false,
            more: true,
            exitCode: 0,
            stdout: "part-1",
            stderr: "",
            stdoutNextOffset: 6,
            stderrNextOffset: 0,
          })
        : jsonRes({
            running: false,
            more: false,
            exitCode: 0,
            stdout: "part-2",
            stderr: "",
            stdoutNextOffset: 12,
            stderrNextOffset: 0,
          });
    });
    const session = await createBoatAdapter(mock.fetchMock, env)
      .connectSessionSandbox!(id);
    expect(
      await session.pollDetached("123", {
        stdoutOffset: 0,
        stderrOffset: 0,
        maxBytes: 64,
      }),
    ).toMatchObject({
      status: "running",
      stdoutChunk: "part-1",
      nextStdoutOffset: 6,
    });
    expect(
      await session.pollDetached("123", {
        stdoutOffset: 6,
        stderrOffset: 0,
        maxBytes: 64,
      }),
    ).toMatchObject({
      status: "exited",
      exitCode: 0,
      stdoutChunk: "part-2",
      nextStdoutOffset: 12,
    });
  });

  it("fails a boot that exceeds its create timeout and deletes the sandbox", async () => {
    const mock = makeFetchMock((req) =>
      req.method === "POST"
        ? jsonRes(
            { ttlSeconds: 120, sandbox: { id, state: "provisioning" } },
            202,
          )
        : jsonRes({ sandbox: { id, state: "provisioning" } }),
    );
    await expect(
      createBoatAdapter(mock.fetchMock, env).create({
        ...runSpec,
        createTimeoutMs: 60,
      }),
    ).rejects.toMatchObject({
      status: 504,
      failureClass: "infra",
      message: "boat.dev sandbox boot timed out",
    });
    expect(mock.requests.find((req) => req.method === "DELETE")).toMatchObject({
      headers: { "x-ascii-confirm-delete": id },
    });
  });

  it("repeats a staged download once after the connection drops", async () => {
    const guest = guestMock({
      payload: new Uint8Array([9, 8, 7]),
      dropFirstDownload: true,
    });
    const session = await createBoatAdapter(guest.fetchMock, env)
      .connectSessionSandbox!(id);
    expect(Array.from(await session.readFile("/tmp/example", 16))).toEqual([
      9, 8, 7,
    ]);
    expect(
      guest.requests.filter((req) => req.url.endsWith("/files/download-url")),
    ).toHaveLength(2);
  });

  it("reports a command past its deadline as a command timeout and kills it", async () => {
    const mock = makeFetchMock((req) => {
      if (req.method === "POST") return jsonRes({ processId: 123 });
      if (req.method === "DELETE") return jsonRes({ ok: true });
      return jsonRes({
        running: true,
        more: false,
        stdout: "",
        stderr: "",
        stdoutNextOffset: 0,
        stderrNextOffset: 0,
      });
    });
    const session = await createBoatAdapter(mock.fetchMock, env)
      .connectSessionSandbox!(id);
    vi.useFakeTimers();
    const deadline = expect(
      session.exec("sleep 10", { timeoutSeconds: 1 }),
    ).rejects.toMatchObject({ status: 408, failureClass: "command" });
    // The 250 ms polls and the 1 s deadline all run on faked time.
    await vi.advanceTimersByTimeAsync(1_000);
    await deadline;
    expect(mock.requests.at(-1)).toMatchObject({
      method: "DELETE",
      url: "https://boat.dev" + sandboxPath + "/commands/123",
    });
  });

  it("reports a signal-killed command with a shell exit code", async () => {
    const mock = makeFetchMock(() =>
      jsonRes({
        running: false,
        more: false,
        exitCode: null,
        signal: "SIGKILL",
        stdout: "",
        stderr: "",
        stdoutNextOffset: 0,
        stderrNextOffset: 0,
      }),
    );
    const session = await createBoatAdapter(mock.fetchMock, env)
      .connectSessionSandbox!(id);
    expect(
      await session.pollDetached("123", {
        stdoutOffset: 0,
        stderrOffset: 0,
        maxBytes: 64,
      }),
    ).toMatchObject({ status: "exited", exitCode: 137 });
  });

  it("recovers and deletes a sandbox whose create reply failed server-side", async () => {
    let posts = 0;
    const mock = makeFetchMock((req) => {
      if (req.method === "POST") {
        posts++;
        return posts === 1
          ? jsonRes({ code: "internal_error" }, 503)
          : jsonRes({ ttlSeconds: 120, sandbox: { id, state: "ready" } }, 202);
      }
      return jsonRes({ ok: true }, 202);
    });
    await expect(
      createBoatAdapter(mock.fetchMock, env).create(runSpec),
    ).rejects.toMatchObject({ status: 503, failureClass: "infra" });
    const [first, replay, remove] = mock.requests;
    expect(first?.headers["idempotency-key"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(replay?.headers["idempotency-key"]).toBe(
      first?.headers["idempotency-key"],
    );
    expect(remove).toMatchObject({
      method: "DELETE",
      headers: { "x-ascii-confirm-delete": id },
    });
  });

  it("does not replay a create boat.dev refused", async () => {
    const unauthorized = makeFetchMock(() => jsonRes({}, 401));
    await expect(
      createBoatAdapter(unauthorized.fetchMock, env).create(runSpec),
    ).rejects.toMatchObject({ status: 401, failureClass: "setup" });
    expect(unauthorized.requests).toHaveLength(1);
    const limited = makeFetchMock(() => jsonRes({}, 429));
    await expect(
      createBoatAdapter(limited.fetchMock, env).create(runSpec),
    ).rejects.toMatchObject({ status: 429, failureClass: "infra" });
    expect(limited.requests).toHaveLength(1);
  });

  it("deletes a created sandbox whose ID fails the handle check", async () => {
    const mock = makeFetchMock((req) =>
      req.method === "POST"
        ? jsonRes(
            { ttlSeconds: 120, sandbox: { id: "sbx_ABC", state: "ready" } },
            202,
          )
        : jsonRes({ ok: true }, 202),
    );
    await expect(
      createBoatAdapter(mock.fetchMock, env).create(runSpec),
    ).rejects.toMatchObject({ status: 502, failureClass: "infra" });
    expect(mock.requests.filter((req) => req.method === "POST")).toHaveLength(
      1,
    );
    expect(mock.requests.find((req) => req.method === "DELETE")).toMatchObject({
      url: "https://boat.dev/api/v1/sandboxes/sbx_ABC",
      headers: { "x-ascii-confirm-delete": "sbx_ABC" },
    });
  });

  it("keeps the handle check for connecting and refuses unsafe delete targets", async () => {
    const mock = makeFetchMock(() =>
      jsonRes({ sandbox: { id, state: "ready" } }),
    );
    const adapter = createBoatAdapter(mock.fetchMock, env);
    await expect(
      adapter.connectSessionSandbox!("sbx_ABC"),
    ).rejects.toMatchObject({ status: 400, failureClass: "setup" });
    await expect(adapter.killByRef("../sandboxes/x", {})).rejects.toMatchObject(
      { status: 400, failureClass: "setup" },
    );
    expect(mock.requests).toHaveLength(0);
  });

  it("continues the list fallback past list errors within its deadline", async () => {
    let posts = 0;
    let lists = 0;
    let token = "";
    let name = "";
    const mock = makeFetchMock((req) => {
      if (req.method === "POST") {
        posts++;
        const body = req.body as { name: string; labels: { kubik: string } };
        name = body.name;
        token = body.labels.kubik;
        return posts === 1
          ? Promise.reject(new TypeError("socket hangup"))
          : jsonRes({}, 401);
      }
      if (req.url.includes("/sandboxes?")) {
        lists++;
        return lists === 1
          ? jsonRes({}, 500)
          : jsonRes({
              sandboxes: [{ id, name, labels: { kubik: token } }],
            });
      }
      return jsonRes({ ok: true }, 202);
    });
    await expect(
      createBoatAdapter(mock.fetchMock, env).create(runSpec),
    ).rejects.toMatchObject({ status: 502, failureClass: "infra" });
    expect(lists).toBe(2);
    expect(mock.requests.find((req) => req.method === "DELETE")).toMatchObject({
      headers: { "x-ascii-confirm-delete": id },
    });
  });

  it("does not replay a create boat.dev refused for capacity", async () => {
    const mock = makeFetchMock((req) =>
      req.method === "POST"
        ? jsonRes({ code: "no_ready_machine" }, 503)
        : jsonRes({ ok: true }, 202),
    );
    await expect(
      createBoatAdapter(mock.fetchMock, env).create(runSpec),
    ).rejects.toMatchObject({
      status: 503,
      failureClass: "infra",
      message: "boat.dev request failed: HTTP 503 (no_ready_machine)",
    });
    expect(mock.requests).toHaveLength(1);
  });

  it("keeps the boot failure when cleanup also fails", async () => {
    const mock = makeFetchMock((req) =>
      req.method === "POST"
        ? jsonRes({ ttlSeconds: 120, sandbox: { id, state: "error" } }, 202)
        : jsonRes({}, 503),
    );
    const failed = expect(
      createBoatAdapter(mock.fetchMock, env).create(runSpec),
    ).rejects.toThrow("did not reach a usable state");
    // Cleanup retries the failed delete through two seconds of waits, which
    // run on faked time.
    vi.useFakeTimers();
    await vi.advanceTimersByTimeAsync(2_000);
    await failed;
    expect(mock.requests.filter((req) => req.method === "DELETE")).toHaveLength(
      3,
    );
  });

  it("asks for a native TTL beyond the boot window and the Session deadline", async () => {
    const mock = makeFetchMock((req) =>
      req.method === "POST"
        ? jsonRes({ ttlSeconds: 540, sandbox: { id, state: "ready" } }, 202)
        : jsonRes({ sandbox: { id, ttlSeconds: 717 } }),
    );
    const session = await createBoatAdapter(mock.fetchMock, env)
      .createSessionSandbox!({
      sessionId: "session-boat",
      attemptNumber: 1,
      ttlSeconds: 300,
      maxTtlSeconds: 3600,
    });
    // boat's TTL clock starts at the POST, but Kubik's deadline starts once
    // the sandbox is ready, so the grace also covers the boot window.
    expect(mock.requests[0]?.body).toMatchObject({ ttlSeconds: 540 });
    // A renewal a few seconds under the request is still confirmed.
    expect(await session.renewTtl(600)).toEqual({ providerRenewed: true });
    expect(mock.requests[1]?.body).toEqual({
      ttlSeconds: 720,
      extendOnly: true,
    });
  });

  it("tolerates a granted TTL a few seconds under the request", async () => {
    const create = (granted: number) =>
      makeFetchMock((req) =>
        req.method === "POST"
          ? jsonRes(
              { ttlSeconds: granted, sandbox: { id, state: "ready" } },
              202,
            )
          : jsonRes({ ok: true }, 202),
      );
    const sessionSpec = {
      sessionId: "session-boat",
      attemptNumber: 1,
      ttlSeconds: 300,
      maxTtlSeconds: 3600,
    };
    await expect(
      createBoatAdapter(create(536).fetchMock, env).createSessionSandbox!(
        sessionSpec,
      ),
    ).resolves.toBeTruthy();
    await expect(
      createBoatAdapter(create(300).fetchMock, env).createSessionSandbox!(
        sessionSpec,
      ),
    ).rejects.toMatchObject({ status: 422 });
  });

  it("reports providerRenewed: false when boat confirms a shorter TTL", async () => {
    const mock = makeFetchMock((req) =>
      req.method === "POST"
        ? jsonRes({ ttlSeconds: 540, sandbox: { id, state: "ready" } }, 202)
        : jsonRes({ sandbox: { id, ttlSeconds: 700 } }),
    );
    const session = await createBoatAdapter(mock.fetchMock, env)
      .createSessionSandbox!({
      sessionId: "session-boat",
      attemptNumber: 1,
      ttlSeconds: 300,
      maxTtlSeconds: 3600,
    });
    expect(await session.renewTtl(600)).toEqual({
      providerRenewed: false,
      note: "boat.dev did not confirm the requested sandbox TTL",
    });
  });

  it("scrubs Boat credentials and leaves ordinary identifiers readable", () => {
    const raw =
      "boat_registration_number boat_sdk boat_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0u1 box_a_b0123456789abcdefgh X-Kubik-Boat-Key: arbitrary-value ASCII_TOKEN=abcdef https://box-node-ab12.on.boat.dev/file-transfer?sig=abc&expires=123";
    expect(redactSensitiveText(raw)).toBe(
      "boat_registration_number boat_sdk [REDACTED] box_a_b0123456789abcdefgh X-Kubik-Boat-Key: [REDACTED] ASCII_TOKEN=[REDACTED] https://box-node-ab12.on.boat.dev/file-transfer?[REDACTED]",
    );
  });

  it("scrubs key-length box_ keys, quoted hosting tokens and port cookies", () => {
    const boxKey = "box_" + "a1B2c3D4e5".repeat(5);
    const raw = [
      boxKey,
      "box_office_revenue_total_q3",
      `declare -x ASCII_TOKEN="tok123"`,
      `export ASCII_TOKEN='tok456'`,
      "ASCII_TOKEN: tok789",
      "/?_port_auth=cookie123",
    ].join("\n");
    expect(redactSensitiveText(raw)).toBe(
      [
        "[REDACTED]",
        "box_office_revenue_total_q3",
        `declare -x ASCII_TOKEN="[REDACTED]"`,
        `export ASCII_TOKEN='[REDACTED]'`,
        "ASCII_TOKEN: [REDACTED]",
        "/?_port_auth=[REDACTED]",
      ].join("\n"),
    );
  });
});

/**
 * A sandbox whose guest commands answer by what they run: size probes and
 * `tar` report the payload length, `mktemp` returns a private directory.
 */
function guestMock(transfer: {
  url?: string;
  payload?: Uint8Array;
  dropFirstDownload?: boolean;
}) {
  let dropDownload = transfer.dropFirstDownload ?? false;
  const payload = transfer.payload ?? new Uint8Array();
  const commands: string[] = [];
  const mock = makeFetchMock((req) => {
    if (req.url.endsWith("/commands") && req.method === "POST") {
      commands.push(String((req.body as { command: string }).command));
      return jsonRes({ processId: commands.length });
    }
    const match = /\/commands\/(\d+)/.exec(req.url);
    if (match) {
      const command = commands[Number(match[1]) - 1] ?? "";
      const stdout = command.includes("mktemp")
        ? "/tmp/.kubik-boat-AbCdEfGhJk\n"
        : command.includes("wc -c")
          ? payload.byteLength + "\n"
          : "";
      return jsonRes({
        running: false,
        more: false,
        exitCode: 0,
        stdout,
        stderr: "",
        stdoutNextOffset: new TextEncoder().encode(stdout).byteLength,
        stderrNextOffset: 0,
      });
    }
    if (req.url.endsWith("/files/upload-url"))
      return jsonRes({
        url: "https://box-node-ab12.on.boat.dev/file-transfer?sig=abc",
        method: "PUT",
      });
    if (req.url.endsWith("/files/download-url"))
      return jsonRes({
        url:
          transfer.url ??
          "https://box-node-ab12.on.boat.dev/file-transfer?sig=abc",
        method: "GET",
      });
    if (req.url.startsWith("https://box-node-")) {
      if (req.method === "PUT") return new Response(null, { status: 200 });
      if (dropDownload) {
        dropDownload = false;
        throw new TypeError("socket closed");
      }
      return new Response(new Uint8Array(payload));
    }
    return jsonRes({}, 404);
  });
  return { ...mock, commands };
}
