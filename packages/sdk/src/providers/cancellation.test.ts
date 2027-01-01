// @vitest-environment node
/**
 * Shared cancellation contract for every Provider adapter.
 *
 * For each public adapter operation that takes a caller signal (Run and
 * Session create, exec, and preview), the caller's signal is aborted while
 * each request of that operation is in flight in turn, including follow-up
 * requests after the main one (a non-streaming Daytona exec reads its
 * stderr back over a second request, the case an earlier regression
 * missed). Every attempt asserts the same three rules:
 *
 * 1. The operation rejects promptly, without waiting for the held request.
 * 2. No output callback fires after the abort.
 * 3. Requests the adapter starts after the abort (cleanup) never reuse the
 *    already-aborted caller signal.
 *
 * Where a raced Provider call keeps running after the abort, the case also
 * checks that whatever it lands late is still cleaned up: a sandbox is
 * deleted or stopped, a session closed, an exposed port unexposed.
 *
 * Fake transports honour the signal: a held request rejects with the abort
 * reason the moment its signal aborts and never answers late, exactly like
 * a real fetch. A request the adapter never handed the caller's signal
 * stays pending forever, the way a real one nobody can cancel does, unless
 * the case asks for it to land after the abort so late cleanup is observed.
 *
 * Operations and providers this table cannot cover are recorded as explicit
 * exceptions below, never skipped silently, and the completeness test fails
 * when a catalog Provider has neither cases nor an exception.
 */
import { describe, expect, it, vi } from "vitest";
import {
  type AdapterPreviewUrlOptions,
  type ProviderCredentials,
  type ProviderId,
  type PendingCleanupMetadata,
  type SessionSandboxHandle,
  type SandboxProviderAdapter,
  type SandboxCreateSpec,
  type SessionCreateSpec,
  ProviderAdapterError,
} from "./adapter.js";
import { raceCreateWithDeadline } from "./deadline.js";
import type { ReconcileReport } from "./failedCreateReconciliation.js";
import { PROVIDER_CATALOG } from "./catalog.js";
import { createArchilAdapter } from "./archil.js";
import type {
  ArchilClientLike,
  ArchilProcessLike,
  ArchilRunOptionsLike,
  ArchilSandboxLike,
} from "./archil.js";
import { createBlaxelAdapter } from "./blaxel.js";
import { createBoatAdapter } from "./boat.js";
import { createDaytonaAdapter } from "./daytona.js";
import { createDockerAdapter, type DockerTransport } from "./docker.js";
import { createInstaboxAdapter } from "./instabox.js";
import { createModalAdapter } from "./modal.js";
import type { ModalSandboxLike } from "./modal.js";
import { createSmolmachinesAdapter } from "./smolmachines.js";
import { createSpritesAdapter, type SpritesFetch } from "./sprites.js";
import { createLuxorAdapter } from "./luxor.js";
import type {
  LuxorClientLike,
  LuxorExecOptionsLike,
  LuxorSessionLike,
} from "./luxor.js";
import { createBoxdAdapter } from "./boxd.js";
import type { BoxdClientLike } from "./boxd.js";
import { createVercelAdapter } from "./vercel.js";
import type { VercelClientLike, VercelSandboxLike } from "./vercel.js";

/** One transport call, as the shared runner sees it. */
interface RecordedCall {
  label: string;
  signal?: AbortSignal;
  /** True when the call entered the transport after the caller aborted. */
  afterAbort: boolean;
}

/** Output delivered through the callbacks an exec was given. */
interface Outputs {
  stdout: string[];
  stderr: string[];
}

/** One abort attempt against a fresh world. */
interface World {
  /** The operation under way, already started with the caller's signal. */
  pending: Promise<unknown>;
  /** Every transport call so far, newest last. */
  calls: () => RecordedCall[];
}

interface CancellationCase {
  /** Full case name: "<provider> <op> during <request>". */
  name: string;
  provider: ProviderId;
  /**
   * Builds a fresh world and starts the operation with `signal`, wiring the
   * output callbacks where the operation has them. Resolves once the request
   * this case aborts during is in flight.
   */
  run: (signal: AbortSignal, outputs: Outputs) => Promise<World>;
  /** Asserts the rejection is the provider's own abort error. */
  expect: (error: unknown) => void;
  /**
   * Case-specific checks that run after the shared rules, once detached
   * late cleanup has had time to settle (for example that a sandbox which
   * lands after the abort is still deleted).
   */
  after?: (world: World) => void | Promise<void>;
}

/**
 * An operation or provider this table cannot cover, with the reason. The
 * completeness test fails when a catalog Provider has neither cases nor an
 * exception row.
 */
interface CancellationException {
  provider: ProviderId | "*";
  op: string;
  reason: string;
}

const ABORT_PROMPTNESS_MS = 5_000;

/**
 * A fetch whose requests can be held and that honours every signal. With
 * `landAfterAbort`, a held request the adapter never handed a signal resolves
 * shortly after the caller aborts, the way a real vendor call nobody can
 * cancel still lands; without it, such a request never answers.
 */
function gatedFetch(
  caller: AbortSignal,
  opts: {
    target: (url: string, method: string, body: unknown) => boolean;
    reply: (url: string, method: string, body: unknown) => Response;
    landAfterAbort?: boolean;
  },
) {
  const calls: RecordedCall[] = [];
  let held = false;
  let markHeld!: () => void;
  const inFlight = new Promise<void>((resolve) => {
    markHeld = resolve;
  });
  const fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = init?.body;
    const signal = init?.signal as AbortSignal | undefined;
    calls.push({
      label: `${method} ${url}`,
      signal,
      afterAbort: caller.aborted,
    });
    if (!held && opts.target(url, method, body)) {
      held = true;
      markHeld();
      // A held request rejects with the abort reason the moment its signal
      // aborts, and never answers after that.
      if (signal) {
        return await new Promise<Response>((_, reject) => {
          const onAbort = () =>
            reject(
              new DOMException("This operation was aborted", "AbortError"),
            );
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (!opts.landAfterAbort) {
        return await new Promise<Response>(() => {});
      }
      return await new Promise<Response>((resolve) => {
        caller.addEventListener(
          "abort",
          () => {
            setTimeout(() => {
              void Promise.resolve(opts.reply(url, method, body)).then(
                resolve,
                () => resolve(new Response(null, { status: 500 })),
              );
            }, 0);
          },
          { once: true },
        );
      });
    }
    return opts.reply(url, method, body);
  };
  return { fetch, calls, inFlight };
}

/**
 * A gate around one injectable client method. The call is recorded, held
 * when it is the target, and rejected with the abort reason when the call
 * carries a signal and that signal aborts. A call without a signal stays
 * pending unless `landAfterAbort` is set, in which case it resolves with
 * its implementation's result shortly after the caller aborts, the way a
 * real vendor call nobody can cancel still lands; late cleanup can then be
 * observed. Only the adapter's own abort race can end the operation before
 * that.
 */
function gatedClient(
  caller: AbortSignal,
  target: string,
  landAfterAbort = false,
) {
  const calls: RecordedCall[] = [];
  let held = false;
  let markHeld!: () => void;
  const inFlight = new Promise<void>((resolve) => {
    markHeld = resolve;
  });
  const call = async <T>(
    label: string,
    signal: AbortSignal | undefined,
    impl: () => Promise<T>,
  ): Promise<T> => {
    calls.push({ label, signal, afterAbort: caller.aborted });
    if (!held && label === target) {
      held = true;
      markHeld();
      if (signal) {
        return await new Promise<T>((_, reject) => {
          const onAbort = () =>
            reject(
              new DOMException("This operation was aborted", "AbortError"),
            );
          if (signal.aborted) {
            onAbort();
            return;
          }
          signal.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (!landAfterAbort) {
        return await new Promise<T>(() => {});
      }
      return await new Promise<T>((resolve) => {
        caller.addEventListener(
          "abort",
          () => {
            setTimeout(() => {
              void Promise.resolve(impl()).then(
                (value) => resolve(value),
                () => resolve(undefined as T),
              );
            }, 0);
          },
          { once: true },
        );
      });
    }
    return await impl();
  };
  return { call, calls, inFlight };
}

/** Captures the operation's rejection, or fails when it never arrives. */
async function rejectionOf(
  pending: Promise<unknown>,
  name: string,
): Promise<unknown> {
  const captured = pending.then(
    () => {
      throw new Error(`${name}: resolved although the caller aborted`);
    },
    (error) => error,
  );
  let timer: ReturnType<typeof setTimeout> | undefined;
  const prompt = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      reject(
        new Error(
          `${name}: did not reject within ${ABORT_PROMPTNESS_MS}ms of the abort`,
        ),
      );
    }, ABORT_PROMPTNESS_MS);
  });
  try {
    return await Promise.race([captured, prompt]);
  } finally {
    clearTimeout(timer);
  }
}

/** Lets detached cleanup work run before the caller checks it. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 25));
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
}

/** Runs one abort attempt and asserts the three shared rules. */
async function runCase(testCase: CancellationCase): Promise<void> {
  const controller = new AbortController();
  const outputs: Outputs = { stdout: [], stderr: [] };
  const world = await testCase.run(controller.signal, outputs);
  const callbacksAtAbort = outputs.stdout.length + outputs.stderr.length;
  controller.abort();
  const error = await rejectionOf(world.pending, testCase.name);
  testCase.expect(error);
  await settle();
  const callbacksAfter = outputs.stdout.length + outputs.stderr.length;
  expect(
    callbacksAfter,
    `${testCase.name}: an output callback fired after the abort`,
  ).toBe(callbacksAtAbort);
  for (const call of world.calls().filter((entry) => entry.afterAbort)) {
    expect(
      call.signal === controller.signal || Boolean(call.signal?.aborted),
      `${testCase.name}: ${call.label} reused the aborted caller signal`,
    ).toBe(false);
  }
  if (testCase.after) await testCase.after(world);
}

/** The raw abort a Preview URL request surfaces to its caller. */
function expectPreviewAbort(error: unknown): void {
  expect(error).toBeInstanceOf(Error);
  expect((error as Error).name).toBe("AbortError");
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function expectStatus(error: unknown, status: number | undefined): void {
  expect(error).toBeInstanceOf(Error);
  const actual = (error as { status?: unknown }).status;
  if (status === undefined) {
    expect(actual, "an aborted command carries no status here").toBeUndefined();
  } else {
    expect(actual).toBe(status);
  }
}

/**
 * The operations the adapter interface itself gives no caller signal. The
 * standalone Session layer pre-checks the signal and races the adapter
 * call, so the adapter can never honour a mid-request abort for these.
 */
const NO_SIGNAL_OPERATIONS: string[] = [
  "file write",
  "file read",
  "archive upload",
  "archive download",
  "detached start",
  "detached poll",
  "detached kill",
  "TTL renewal",
];

const EXCEPTIONS: CancellationException[] = [
  ...NO_SIGNAL_OPERATIONS.map((op): CancellationException => ({
    provider: "*",
    op,
    reason:
      "the adapter interface carries no caller signal for this operation; the standalone Session layer pre-checks the signal and races the adapter call instead",
  })),
  {
    provider: "boat",
    op: "preview",
    reason:
      "unsupported: the boat.dev adapter implements no Preview URL and its descriptor declares no preview access, so the Session layer refuses before any request is made",
  },
  {
    provider: "docker",
    op: "preview",
    reason:
      "unsupported: local Docker publishes no preview URL, so the adapter reports preview_unsupported without a request",
  },
];

// ---------------------------------------------------------------------------
// Daytona
// ---------------------------------------------------------------------------

const DAYTONA_CONTROL = "https://app.daytona.io/api";
const DAYTONA_TOOLBOX = "https://toolbox-proxy.app.daytona.io/sbx-123";

function daytonaSandboxDto(overrides: Record<string, unknown> = {}) {
  return {
    id: "sbx-123",
    name: "kubik-sandbox",
    state: "started",
    labels: { "kubik-create": "nonce-1" },
    cpu: 2,
    memory: 4,
    toolboxProxyUrl: "https://toolbox-proxy.app.daytona.io",
    ...overrides,
  };
}

function daytonaWorld(
  caller: AbortSignal,
  opts: {
    target: (url: string, method: string, body: unknown) => boolean;
    createReplyState?: string;
  },
) {
  const pendingState = opts.createReplyState;
  const gate = gatedFetch(caller, {
    target: opts.target,
    reply: (url, method) => {
      if (url === `${DAYTONA_CONTROL}/sandbox` && method === "POST") {
        return json(
          pendingState
            ? daytonaSandboxDto({ state: pendingState })
            : daytonaSandboxDto(),
        );
      }
      if (url === `${DAYTONA_CONTROL}/sandbox/sbx-123` && method === "GET") {
        return json(daytonaSandboxDto());
      }
      if (url.startsWith(`${DAYTONA_CONTROL}/sandbox?`)) {
        return json({ items: [], nextCursor: null });
      }
      if (
        url.startsWith(`${DAYTONA_CONTROL}/sandbox/`) &&
        method === "DELETE"
      ) {
        return new Response(null, { status: 200 });
      }
      if (url === `${DAYTONA_TOOLBOX}/process/session` && method === "POST") {
        return json({});
      }
      if (url.endsWith("/exec") && method === "POST") {
        return json({ cmdId: "cmd-stream" });
      }
      if (url.endsWith("/command/cmd-stream") && method === "GET") {
        return json({ id: "cmd-stream", exitCode: 0 });
      }
      if (url.endsWith("/command/cmd-stream/logs") && method === "GET") {
        return json({ output: "", stdout: "partial", stderr: "warn" });
      }
      if (url.includes("/process/session/") && method === "DELETE") {
        return new Response(null, { status: 200 });
      }
      if (url === `${DAYTONA_TOOLBOX}/process/execute` && method === "POST") {
        return json({ exitCode: 0, result: "done" });
      }
      if (url === `${DAYTONA_TOOLBOX}/files/bulk-download`) {
        const head =
          "--DTBOUNDARY\r\n" +
          'Content-Disposition: form-data; name="file"\r\n' +
          "Content-Type: application/octet-stream\r\n\r\n";
        const tail = "\r\n--DTBOUNDARY--\r\n";
        return new Response(head + "stderr bytes" + tail, {
          status: 200,
          headers: {
            "content-type": "multipart/form-data; boundary=DTBOUNDARY",
          },
        });
      }
      if (url.includes("/ports/3000/signed-preview-url")) {
        return json({ url: "https://preview.example.test/" });
      }
      return json({}, 404);
    },
  });
  const adapter = createDaytonaAdapter(gate.fetch, {});
  return { adapter, gate };
}

async function daytonaSessionHandle(
  adapter: SandboxProviderAdapter,
): Promise<SessionSandboxHandle> {
  const handle = await adapter.connectSessionSandbox!("sbx-123", {
    daytonaApiKey: "daytona-test-key",
  });
  return handle;
}

const daytonaCases: CancellationCase[] = [
  {
    name: "daytona create during the create POST",
    provider: "daytona",
    async run(signal) {
      const { adapter, gate } = daytonaWorld(signal, {
        target: (url, method) =>
          url === `${DAYTONA_CONTROL}/sandbox` && method === "POST",
      });
      const pending = adapter.createSessionSandbox!(
        {
          sessionId: "sess-daytona",
          ttlSeconds: 3600,
          maxTtlSeconds: 14400,
          attemptNumber: 1,
          signal,
        },
        { daytonaApiKey: "daytona-test-key" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
  },
  {
    name: "daytona create during the readiness poll that follows a pending create",
    provider: "daytona",
    async run(signal) {
      const { adapter, gate } = daytonaWorld(signal, {
        createReplyState: "pending",
        target: (url, method) =>
          url === `${DAYTONA_CONTROL}/sandbox/sbx-123` && method === "GET",
      });
      const pending = adapter.createSessionSandbox!(
        {
          sessionId: "sess-daytona",
          ttlSeconds: 3600,
          maxTtlSeconds: 14400,
          attemptNumber: 1,
          signal,
        },
        { daytonaApiKey: "daytona-test-key" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
  },
  {
    name: "daytona non-streaming exec during the command POST",
    provider: "daytona",
    async run(signal) {
      const { adapter, gate } = daytonaWorld(signal, {
        target: (url, method) =>
          url === `${DAYTONA_TOOLBOX}/process/execute` && method === "POST",
      });
      const handle = await daytonaSessionHandle(adapter);
      // No output callbacks: the exec stays on the fallback path, whose
      // stderr is read back over a second request.
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toBe("Daytona command aborted");
    },
  },
  {
    name: "daytona non-streaming exec during the stderr read that follows the command",
    provider: "daytona",
    async run(signal) {
      const { adapter, gate } = daytonaWorld(signal, {
        target: (url) => url === `${DAYTONA_TOOLBOX}/files/bulk-download`,
      });
      const handle = await daytonaSessionHandle(adapter);
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toBe("Daytona command aborted");
    },
  },
  {
    name: "daytona streaming exec during the session create",
    provider: "daytona",
    async run(signal, outputs) {
      const { adapter, gate } = daytonaWorld(signal, {
        target: (url) => url === `${DAYTONA_TOOLBOX}/process/session`,
      });
      const handle = await daytonaSessionHandle(adapter);
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toBe("Daytona command aborted");
    },
  },
  {
    name: "daytona streaming exec during the session command POST",
    provider: "daytona",
    async run(signal, outputs) {
      const { adapter, gate } = daytonaWorld(signal, {
        target: (url, method) => url.endsWith("/exec") && method === "POST",
      });
      const handle = await daytonaSessionHandle(adapter);
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toBe("Daytona command aborted");
    },
  },
  {
    name: "daytona streaming exec during the logs follow",
    provider: "daytona",
    async run(signal, outputs) {
      const { adapter, gate } = daytonaWorld(signal, {
        target: (url) => url.endsWith("/command/cmd-stream/logs"),
      });
      const handle = await daytonaSessionHandle(adapter);
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toBe("Daytona command aborted");
    },
  },
  {
    name: "daytona streaming exec during the final command status read",
    provider: "daytona",
    async run(signal, outputs) {
      const { adapter, gate } = daytonaWorld(signal, {
        target: (url, method) =>
          url.endsWith("/command/cmd-stream") && method === "GET",
      });
      const handle = await daytonaSessionHandle(adapter);
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toBe("Daytona command aborted");
    },
  },
  {
    name: "daytona preview during the signed preview request",
    provider: "daytona",
    async run(signal) {
      const { adapter, gate } = daytonaWorld(signal, {
        target: (url) => url.includes("/ports/3000/signed-preview-url"),
      });
      const handle = await daytonaSessionHandle(adapter);
      const pending = (
        handle as {
          getPreviewUrl(
            port: number,
            opts?: AdapterPreviewUrlOptions,
          ): Promise<unknown>;
        }
      ).getPreviewUrl(3000, { signal });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      // The transport maps the abort to its own request-aborted error.
      expectStatus(error, 499);
    },
  },
];

// ---------------------------------------------------------------------------
// Blaxel
// ---------------------------------------------------------------------------

const BLAXEL_CONTROL = "https://api.blaxel.ai";
const BLAXEL_DATA = "https://run.blaxel.ai";

function blaxelSandboxRecord() {
  return {
    metadata: {
      name: "kubik-sandbox",
      url: BLAXEL_DATA,
      labels: { "kubik-create": "nonce-1" },
    },
    spec: { timeout: "3600s" },
    status: { deployment: { status: "deployed" } },
  };
}

function blaxelWorld(
  caller: AbortSignal,
  opts: { target: (url: string, method: string) => boolean },
) {
  const gate = gatedFetch(caller, {
    target: opts.target,
    reply: (url, method) => {
      if (url === `${BLAXEL_CONTROL}/v0/sandboxes` && method === "POST") {
        return json(blaxelSandboxRecord());
      }
      if (url.includes("/previews/") && url.includes("/tokens")) {
        return json({
          metadata: { name: "token-1" },
          spec: {
            token: "preview-token",
            expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
          },
        });
      }
      if (url.includes("/previews") && method === "POST") {
        return json({
          metadata: { name: "kubik-p-3000" },
          spec: {
            port: 3000,
            public: false,
            url: "https://kubik-p-3000--kubik-sandbox--ws-test.blaxel.app/",
          },
        });
      }
      if (
        url.startsWith(`${BLAXEL_CONTROL}/v0/sandboxes/`) &&
        !url.includes("/previews") &&
        method === "GET"
      ) {
        return json(blaxelSandboxRecord());
      }
      if (url === `${BLAXEL_DATA}/process` && method === "POST") {
        return new Response(
          JSON.stringify({
            type: "result",
            data: JSON.stringify({
              pid: "92",
              name: "kubik-exec-12345678",
              status: "completed",
              exitCode: 0,
              stdout: "done",
              stderr: "",
            }),
          }) + "\n",
          {
            status: 200,
            headers: { "content-type": "application/x-ndjson" },
          },
        );
      }
      if (url.includes("/process/") && url.endsWith("/wait")) {
        return json({
          pid: "92",
          name: "kubik-exec-12345678",
          status: "completed",
          exitCode: 0,
          stdout: "done",
          stderr: "",
        });
      }
      if (url.includes("/process/") && method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/kill")) {
        return new Response(null, { status: 204 });
      }
      return json({}, 404);
    },
  });
  const adapter = createBlaxelAdapter(gate.fetch, {
    BL_API_KEY: "blaxel-test-key",
    BL_WORKSPACE: "ws-test",
  });
  return { adapter, gate };
}

async function blaxelHandle(
  adapter: SandboxProviderAdapter,
): Promise<SessionSandboxHandle> {
  return await adapter.connectSessionSandbox!("kubik-sandbox", {
    blaxelApiKey: "blaxel-test-key",
    blaxelWorkspace: "ws-test",
  });
}

const blaxelCases: CancellationCase[] = [
  {
    name: "blaxel create during the create POST",
    provider: "blaxel",
    async run(signal) {
      const { adapter, gate } = blaxelWorld(signal, {
        target: (url, method) =>
          url === `${BLAXEL_CONTROL}/v0/sandboxes` && method === "POST",
      });
      const pending = adapter.createSessionSandbox!(
        {
          sessionId: "sess-blaxel",
          ttlSeconds: 3600,
          maxTtlSeconds: 14400,
          attemptNumber: 1,
          signal,
        },
        { blaxelApiKey: "blaxel-test-key", blaxelWorkspace: "ws-test" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
  },
  {
    name: "blaxel exec during the process POST",
    provider: "blaxel",
    async run(signal, outputs) {
      const { adapter, gate } = blaxelWorld(signal, {
        target: (url, method) =>
          url === `${BLAXEL_DATA}/process` && method === "POST",
      });
      const handle = await blaxelHandle(adapter);
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    // An aborted Blaxel exec carries status 20; that mapping is accepted and
    // pinned here, not changed.
    expect: (error) => expectStatus(error, 20),
  },
  {
    name: "blaxel exec during the wait that follows a running process",
    provider: "blaxel",
    async run(signal, outputs) {
      const gate = gatedFetch(signal, {
        target: (url) => url.includes("/wait"),
        reply: (url, method) => {
          if (
            url.startsWith(`${BLAXEL_CONTROL}/v0/sandboxes/`) &&
            method === "GET"
          ) {
            return json(blaxelSandboxRecord());
          }
          if (url === `${BLAXEL_DATA}/process` && method === "POST") {
            // The process is reported running, so the exec waits for it.
            return new Response(
              JSON.stringify({
                type: "result",
                data: JSON.stringify({
                  pid: "92",
                  name: "kubik-exec-12345678",
                  status: "running",
                }),
              }) + "\n",
              {
                status: 200,
                headers: { "content-type": "application/x-ndjson" },
              },
            );
          }
          if (url.includes("/wait")) {
            return json({
              pid: "92",
              name: "kubik-exec-12345678",
              status: "completed",
              exitCode: 0,
              stdout: "done",
              stderr: "",
            });
          }
          if (url.includes("/process/") && method === "DELETE") {
            return new Response(null, { status: 204 });
          }
          if (url.endsWith("/kill")) {
            return new Response(null, { status: 204 });
          }
          return json({}, 404);
        },
      });
      const adapter = createBlaxelAdapter(gate.fetch, {
        BL_API_KEY: "blaxel-test-key",
        BL_WORKSPACE: "ws-test",
      });
      const handle = await (
        adapter as SandboxProviderAdapter & {
          connectSessionSandbox(
            ref: string,
            creds?: ProviderCredentials,
          ): Promise<SessionSandboxHandle>;
        }
      ).connectSessionSandbox("kubik-sandbox", {
        blaxelApiKey: "blaxel-test-key",
        blaxelWorkspace: "ws-test",
      });
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => expectStatus(error, 20),
  },
  {
    name: "blaxel preview during the preview create",
    provider: "blaxel",
    async run(signal) {
      const { adapter, gate } = blaxelWorld(signal, {
        target: (url) => url.includes("/previews"),
      });
      const handle = await blaxelHandle(adapter);
      const pending = handle.getPreviewUrl!(3000, { signal });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expect((error as Error).name).toBe("AbortError");
    },
  },
  {
    name: "blaxel preview during the token mint that follows",
    provider: "blaxel",
    async run(signal) {
      const { adapter, gate } = blaxelWorld(signal, {
        target: (url) => url.endsWith("/tokens"),
      });
      const handle = await blaxelHandle(adapter);
      const pending = handle.getPreviewUrl!(3000, {
        signal,
        access: "signed",
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expect((error as Error).name).toBe("AbortError");
    },
  },
];

// ---------------------------------------------------------------------------
// InstaBox
// ---------------------------------------------------------------------------

const INSTABOX_API = "https://api.instabox.sh";
const INSTABOX_OP = { id: "op_1", machineId: "m_1", state: "succeeded" };
const INSTABOX_MACHINE = { id: "m_1", state: "running", operationId: null };

function instaboxWorld(
  caller: AbortSignal,
  opts: { target: (url: string, method: string) => boolean },
) {
  const gate = gatedFetch(caller, {
    target: opts.target,
    reply: (url, method) => {
      if (url === `${INSTABOX_API}/v1/machines` && method === "POST") {
        return json(INSTABOX_OP, 202);
      }
      if (url === `${INSTABOX_API}/v1/operations/op_1` && method === "GET") {
        return json(INSTABOX_OP);
      }
      if (url === `${INSTABOX_API}/v1/operations/op_delete`) {
        return json({ ...INSTABOX_OP, id: "op_delete" });
      }
      if (url === `${INSTABOX_API}/v1/machines/m_1` && method === "GET") {
        return json(INSTABOX_MACHINE);
      }
      if (url === `${INSTABOX_API}/v1/machines/m_1` && method === "DELETE") {
        return json({ ...INSTABOX_OP, id: "op_delete" }, 202);
      }
      if (
        url === `${INSTABOX_API}/v1/machines/m_1/ports` &&
        method === "POST"
      ) {
        return json({
          url: "https://preview.example.test",
          token: "preview-token",
        });
      }
      if (url.endsWith("/exec") && method === "POST") {
        return json({ exitCode: 0, stdout: "done", stderr: "" });
      }
      return json({}, 404);
    },
  });
  const adapter = createInstaboxAdapter(gate.fetch, {});
  return { adapter, gate };
}

const instaboxCases: CancellationCase[] = [
  {
    name: "instabox create during the create POST",
    provider: "instabox",
    async run(signal) {
      const { adapter, gate } = instaboxWorld(signal, {
        target: (url, method) =>
          url === `${INSTABOX_API}/v1/machines` && method === "POST",
      });
      const pending = adapter.create(
        {
          runId: "run-instabox",
          attemptNumber: 1,
          timeoutSeconds: 30,
          signal,
        },
        { instaboxApiKey: "instabox-test-key" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
  },
  {
    name: "instabox create during the operation poll that follows",
    provider: "instabox",
    async run(signal) {
      const gate = gatedFetch(signal, {
        target: (url) => url.includes("/v1/operations/"),
        reply: (url, method) => {
          if (url === `${INSTABOX_API}/v1/machines` && method === "POST") {
            // The create is accepted; its operation starts out pending, so
            // the adapter must poll it.
            return json({ ...INSTABOX_OP, state: "pending" }, 202);
          }
          if (url.includes("/v1/operations/")) {
            return json(INSTABOX_OP);
          }
          if (url === `${INSTABOX_API}/v1/machines/m_1` && method === "GET") {
            return json(INSTABOX_MACHINE);
          }
          if (
            url === `${INSTABOX_API}/v1/machines/m_1` &&
            method === "DELETE"
          ) {
            return json({ ...INSTABOX_OP, id: "op_delete" }, 202);
          }
          return json({}, 404);
        },
      });
      const adapter = createInstaboxAdapter(gate.fetch, {});
      const pending = adapter.create(
        {
          runId: "run-instabox",
          attemptNumber: 1,
          timeoutSeconds: 30,
          signal,
        },
        { instaboxApiKey: "instabox-test-key" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
  },
  {
    name: "instabox exec during the exec POST",
    provider: "instabox",
    async run(signal, outputs) {
      const { adapter, gate } = instaboxWorld(signal, {
        target: (url, method) => url.endsWith("/exec") && method === "POST",
      });
      const handle = await adapter.create(
        {
          runId: "run-instabox",
          attemptNumber: 1,
          timeoutSeconds: 30,
        },
        { instaboxApiKey: "instabox-test-key" },
      );
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    // An aborted InstaBox exec carries no status; that mapping is accepted
    // and pinned here, not changed.
    expect: (error) => expectStatus(error, undefined),
  },
  {
    name: "instabox preview during the port publish request",
    provider: "instabox",
    async run(signal) {
      const { adapter, gate } = instaboxWorld(signal, {
        target: (url, method) =>
          url === `${INSTABOX_API}/v1/machines/m_1/ports` && method === "POST",
      });
      const handle = await adapter.connectSessionSandbox!("m_1", {
        instaboxApiKey: "instabox-test-key",
      });
      const pending = handle.getPreviewUrl!(3000, { signal });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: expectPreviewAbort,
  },
];

// ---------------------------------------------------------------------------
// Smol Machines
// ---------------------------------------------------------------------------

const SMOL_API = "https://api.smolmachines.com";

function smolWorld(
  caller: AbortSignal,
  opts: { target: (url: string, method: string) => boolean },
) {
  const machine = () => ({
    id: "mach_1",
    name: "kubik-1",
    ready: true,
    state: "started",
  });
  const gate = gatedFetch(caller, {
    target: opts.target,
    reply: (url, method) => {
      if (url === `${SMOL_API}/v1/machines` && method === "POST") {
        return json(machine());
      }
      if (url.startsWith(`${SMOL_API}/v1/machines?`)) {
        // The failed-create lookup finds nothing: the held POST never landed.
        return json([]);
      }
      if (
        url.startsWith(`${SMOL_API}/v1/machines/`) &&
        !url.includes("/execs") &&
        !url.includes("/exec") &&
        method === "GET"
      ) {
        return json(machine());
      }
      if (url.endsWith("/execs") && method === "POST") {
        // The command starts; its output is read back over the poll below.
        return json({ done: false, next: 0, output: [] });
      }
      if (url.includes("/execs/") && method === "GET") {
        return json({
          done: true,
          next: 4,
          output: [
            {
              stream: "stdout",
              data: Buffer.from("done").toString("base64"),
            },
          ],
          exitCode: 0,
        });
      }
      if (url.endsWith("/exec") && method === "POST") {
        return json({ exitCode: 0 });
      }
      if (url.endsWith("/ports") && method === "PUT") {
        return json({ updated: true });
      }
      if (url.endsWith("/port-links") && method === "POST") {
        return json({
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
          urls: { "3000": "https://link.example.test" },
        });
      }
      if (url.startsWith(`${SMOL_API}/v1/machines/`) && method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      return json({}, 404);
    },
  });
  const adapter = createSmolmachinesAdapter(gate.fetch, {});
  return { adapter, gate };
}

async function smolHandle(
  adapter: SandboxProviderAdapter,
): Promise<SessionSandboxHandle> {
  return await adapter.connectSessionSandbox!("mach_1", {
    smolmachinesApiKey: "smol-test-key",
  });
}

const smolmachinesCases: CancellationCase[] = [
  {
    name: "smolmachines create during the machine create POST",
    provider: "smolmachines",
    async run(signal) {
      const { adapter, gate } = smolWorld(signal, {
        target: (url, method) =>
          url === `${SMOL_API}/v1/machines` && method === "POST",
      });
      const pending = adapter.createSessionSandbox!(
        {
          sessionId: "sess-smol",
          ttlSeconds: 3600,
          maxTtlSeconds: 14400,
          attemptNumber: 1,
          signal,
          // The Session layer always tracks cleanups, which detaches the
          // failed-create reconciliation instead of awaiting its retries.
          trackPendingCleanup: () => {},
        },
        { smolmachinesApiKey: "smol-test-key" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => expectStatus(error, 408),
  },
  {
    name: "smolmachines exec during the machine readiness read",
    provider: "smolmachines",
    async run(signal, outputs) {
      const { adapter, gate } = smolWorld(signal, {
        target: (url, method) =>
          url.startsWith(`${SMOL_API}/v1/machines/`) &&
          !url.includes("/exec") &&
          method === "GET",
      });
      const handle = await smolHandle(adapter);
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => expectStatus(error, 408),
  },
  {
    name: "smolmachines exec during the exec start POST",
    provider: "smolmachines",
    async run(signal, outputs) {
      const { adapter, gate } = smolWorld(signal, {
        target: (url, method) => url.endsWith("/execs") && method === "POST",
      });
      const handle = await smolHandle(adapter);
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => expectStatus(error, 408),
  },
  {
    name: "smolmachines exec during the output poll that follows",
    provider: "smolmachines",
    async run(signal, outputs) {
      const { adapter, gate } = smolWorld(signal, {
        target: (url, method) => url.includes("/execs/") && method === "GET",
      });
      const handle = await smolHandle(adapter);
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => expectStatus(error, 408),
  },
  {
    name: "smolmachines preview during the machine read",
    provider: "smolmachines",
    async run(signal) {
      const { adapter, gate } = smolWorld(signal, {
        target: (url, method) =>
          url.startsWith(`${SMOL_API}/v1/machines/`) &&
          !url.includes("/exec") &&
          !url.includes("/ports") &&
          !url.includes("/port-links") &&
          method === "GET",
      });
      const handle = await smolHandle(adapter);
      const pending = handle.getPreviewUrl!(3000, {
        signal,
        ttlSeconds: 300,
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: expectPreviewAbort,
  },
  {
    name: "smolmachines preview during the ports update",
    provider: "smolmachines",
    async run(signal) {
      const { adapter, gate } = smolWorld(signal, {
        target: (url, method) => url.endsWith("/ports") && method === "PUT",
      });
      const handle = await smolHandle(adapter);
      const pending = handle.getPreviewUrl!(3000, {
        signal,
        ttlSeconds: 300,
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: expectPreviewAbort,
  },
  {
    name: "smolmachines preview during the port link request",
    provider: "smolmachines",
    async run(signal) {
      const { adapter, gate } = smolWorld(signal, {
        target: (url, method) =>
          url.endsWith("/port-links") && method === "POST",
      });
      const handle = await smolHandle(adapter);
      const pending = handle.getPreviewUrl!(3000, {
        signal,
        ttlSeconds: 300,
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: expectPreviewAbort,
  },
];

// ---------------------------------------------------------------------------
// boat.dev
// ---------------------------------------------------------------------------

const BOAT_API = "https://boat.dev";
const BOAT_ID = "bx_23456789";

function boatWorld(
  caller: AbortSignal,
  opts: { target: (url: string, method: string) => boolean },
) {
  const gate = gatedFetch(caller, {
    target: opts.target,
    reply: (url, method) => {
      if (url === `${BOAT_API}/api/v1/sandboxes` && method === "POST") {
        return json(
          {
            ttlSeconds: 120,
            sandbox: { id: BOAT_ID, state: "provisioning", name: "kubik-1" },
          },
          202,
        );
      }
      if (
        url === `${BOAT_API}/api/v1/sandboxes/${BOAT_ID}` &&
        method === "GET"
      ) {
        return json({
          sandbox: { id: BOAT_ID, state: "ready", name: "kubik-1" },
        });
      }
      if (url.includes("/commands") && method === "POST") {
        return json({ processId: 123, pid: 123 });
      }
      if (url.includes("/commands/123") && method === "GET") {
        return json({
          running: false,
          more: false,
          exitCode: 0,
          stdout: "done",
          stderr: "",
          stdoutNextOffset: 4,
          stderrNextOffset: 0,
        });
      }
      if (url.includes("/commands/123") && method === "DELETE") {
        return json({ ok: true }, 202);
      }
      if (
        url === `${BOAT_API}/api/v1/sandboxes/${BOAT_ID}` &&
        method === "DELETE"
      ) {
        return json({ ok: true }, 202);
      }
      return json({}, 404);
    },
  });
  const adapter = createBoatAdapter(gate.fetch, {});
  return { adapter, gate };
}

const boatCases: CancellationCase[] = [
  {
    name: "boat create during the create POST",
    provider: "boat",
    async run(signal) {
      const { adapter, gate } = boatWorld(signal, {
        target: (url, method) =>
          url === `${BOAT_API}/api/v1/sandboxes` && method === "POST",
      });
      const pending = adapter.create(
        {
          runId: "run-boat",
          attemptNumber: 1,
          timeoutSeconds: 30,
          signal,
        },
        { boatApiKey: "boat-test-key" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => expectStatus(error, 499),
  },
  {
    name: "boat create during the state poll that follows a provisioning reply",
    provider: "boat",
    async run(signal) {
      const { adapter, gate } = boatWorld(signal, {
        target: (url, method) =>
          url === `${BOAT_API}/api/v1/sandboxes/${BOAT_ID}` && method === "GET",
      });
      const pending = adapter.create(
        {
          runId: "run-boat",
          attemptNumber: 1,
          timeoutSeconds: 30,
          signal,
        },
        { boatApiKey: "boat-test-key" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => expectStatus(error, 499),
  },
  {
    name: "boat exec during the command start POST",
    provider: "boat",
    async run(signal, outputs) {
      const { adapter, gate } = boatWorld(signal, {
        target: (url, method) => url.includes("/commands") && method === "POST",
      });
      const handle = await adapter.connectSessionSandbox!(BOAT_ID, {
        boatApiKey: "boat-test-key",
      });
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => expectStatus(error, 499),
  },
  {
    name: "boat exec during the command poll that follows",
    provider: "boat",
    async run(signal, outputs) {
      const { adapter, gate } = boatWorld(signal, {
        target: (url, method) =>
          url.includes("/commands/123") && method === "GET",
      });
      const handle = await adapter.connectSessionSandbox!(BOAT_ID, {
        boatApiKey: "boat-test-key",
      });
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => expectStatus(error, 499),
  },
];

// ---------------------------------------------------------------------------
// Local Docker
// ---------------------------------------------------------------------------

function dockerWorld(
  caller: AbortSignal,
  opts: { target: (label: string) => boolean },
) {
  const calls: RecordedCall[] = [];
  let held = false;
  let markHeld!: () => void;
  const inFlight = new Promise<void>((resolve) => {
    markHeld = resolve;
  });
  const encoder = new TextEncoder();
  /** The Engine returns each reply as a byte stream, and the adapter reads it. */
  const stream = (value: unknown) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(JSON.stringify(value)));
        controller.close();
      },
    });
  const transport: DockerTransport = {
    async request(request: {
      method: string;
      path: string;
      body?: unknown;
      signal: AbortSignal;
    }): Promise<{ status: number; body: ReadableStream<Uint8Array> }> {
      const label = `${request.method} ${request.path}`;
      calls.push({
        label,
        signal: request.signal,
        afterAbort: caller.aborted,
      });
      if (!held && opts.target(label)) {
        held = true;
        markHeld();
        return await new Promise<never>((_, reject) => {
          const onAbort = () =>
            reject(
              new DOMException("This operation was aborted", "AbortError"),
            );
          if (request.signal.aborted) {
            onAbort();
            return;
          }
          request.signal.addEventListener("abort", onAbort, { once: true });
        });
      }
      if (request.path === "/containers/create") {
        return { status: 201, body: stream({ Id: "ctr_1" }) };
      }
      if (
        request.path.startsWith("/images/") &&
        request.path.endsWith("/json")
      ) {
        // The image is present, so the create never pulls it.
        return { status: 200, body: stream({ Id: "sha256:1" }) };
      }
      if (request.path === "/images/create") {
        return { status: 200, body: stream({}) };
      }
      if (request.path === "/containers/ctr_1/start") {
        return { status: 204, body: stream({}) };
      }
      if (request.path === "/containers/ctr_1/json") {
        return {
          status: 200,
          body: stream({ State: { Running: true }, NetworkSettings: {} }),
        };
      }
      if (request.path === "/containers/ctr_1/exec") {
        return { status: 201, body: stream({ Id: "exec_1" }) };
      }
      if (request.path === "/exec/exec_1/start") {
        return { status: 200, body: stream({}) };
      }
      if (request.path === "/exec/exec_1/json") {
        return { status: 200, body: stream({ ExitCode: 0 }) };
      }
      if (
        request.path.startsWith("/containers/ctr_1") &&
        request.method === "DELETE"
      ) {
        return { status: 204, body: stream({}) };
      }
      return { status: 404, body: stream({}) };
    },
  };
  const adapter = createDockerAdapter(
    { transport },
    { KUBIK_DOCKER_ENABLED: "1" },
  );
  return { adapter, calls, inFlight };
}

const dockerCases: CancellationCase[] = [
  {
    name: "docker create during the container create request",
    provider: "docker",
    async run(signal) {
      const { adapter, calls, inFlight } = dockerWorld(signal, {
        target: (label) => label === "POST /containers/create",
      });
      const pending = adapter.createSessionSandbox!(
        {
          sessionId: "sess-docker",
          ttlSeconds: 3600,
          maxTtlSeconds: 14400,
          attemptNumber: 1,
          signal,
        },
        { dockerEnabled: true, dockerHost: "tcp://127.0.0.1:1" },
      );
      await inFlight;
      return { pending, calls: () => calls };
    },
    expect: (error) => expectStatus(error, 499),
  },
  {
    name: "docker exec during the exec create request",
    provider: "docker",
    async run(signal, outputs) {
      const { adapter, calls, inFlight } = dockerWorld(signal, {
        target: (label) => label === "POST /containers/ctr_1/exec",
      });
      const handle = await adapter.createSessionSandbox!(
        {
          sessionId: "sess-docker",
          ttlSeconds: 3600,
          maxTtlSeconds: 14400,
          attemptNumber: 1,
        },
        { dockerEnabled: true, dockerHost: "tcp://127.0.0.1:1" },
      );
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await inFlight;
      return { pending, calls: () => calls };
    },
    expect: (error) => expectStatus(error, 408),
  },
  {
    name: "docker exec during the exec start request",
    provider: "docker",
    async run(signal, outputs) {
      const { adapter, calls, inFlight } = dockerWorld(signal, {
        target: (label) => label === "POST /exec/exec_1/start",
      });
      const handle = await adapter.createSessionSandbox!(
        {
          sessionId: "sess-docker",
          ttlSeconds: 3600,
          maxTtlSeconds: 14400,
          attemptNumber: 1,
        },
        { dockerEnabled: true, dockerHost: "tcp://127.0.0.1:1" },
      );
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await inFlight;
      return { pending, calls: () => calls };
    },
    expect: (error) => expectStatus(error, 408),
  },
];

// ---------------------------------------------------------------------------
// Archil
// ---------------------------------------------------------------------------

function archilWorld(caller: AbortSignal, opts: { target: string }) {
  const gate = gatedClient(caller, opts.target);
  const process = (_script: string): ArchilProcessLike => ({
    id: "proc_1",
    output: (async function* () {
      yield {
        stream: "stdout" as const,
        offset: 0,
        data: new TextEncoder().encode("partial\n"),
      };
    })(),
    kill: () => gate.call("process.kill", undefined, async () => {}),
    disconnect: () =>
      gate.call("process.disconnect", undefined, async () => {}),
    wait: () =>
      gate.call("process.wait", undefined, async () => ({
        status: "completed" as const,
        exitCode: 0,
      })),
  });
  const sandbox = (): ArchilSandboxLike => ({
    id: "sbx-archil",
    name: "kubik-1",
    status: "running",
    files: {
      uploadFile: async () => {},
      downloadFile: async () => {},
    },
    run: (command: string, options: ArchilRunOptionsLike) =>
      gate.call<ArchilProcessLike>("sandbox.run", undefined, async () =>
        process(options.env?.KUBIK_ARCHIL_COMMAND ?? command),
      ),
    setTimeout: async () => sandbox(),
    exposePort: async () => "3000-sandboxroute.archil.app",
    unexposePort: async () => {},
    delete: () => gate.call<void>("sandbox.delete", undefined, async () => {}),
  });
  const client: ArchilClientLike = {
    sandboxes: {
      create: async () => sandbox(),
      list: async () => [sandbox()],
      get: async () => sandbox(),
    },
  };
  const adapter = createArchilAdapter(
    async () => client,
    {},
    async () => json({}),
  );
  return { adapter, gate, sandbox };
}

/** A world whose only interesting call is the preview port exposure. */
function archilPreviewWorld(caller: AbortSignal, landAfterAbort: boolean) {
  const gate = gatedClient(caller, "sandbox.exposePort", landAfterAbort);
  const sandbox = (): ArchilSandboxLike => ({
    id: "sbx-archil",
    name: "kubik-1",
    status: "running",
    files: {
      uploadFile: async () => {},
      downloadFile: async () => {},
    },
    run: (_command: string, _options: ArchilRunOptionsLike) => {
      throw new Error("no exec in the preview world");
    },
    setTimeout: async () => sandbox(),
    exposePort: () =>
      gate.call("sandbox.exposePort", undefined, async () =>
        String("3000-sandboxroute.archil.app"),
      ),
    unexposePort: () =>
      gate.call("sandbox.unexposePort", undefined, async () => {}),
    delete: () => gate.call("sandbox.delete", undefined, async () => {}),
  });
  const client: ArchilClientLike = {
    sandboxes: {
      create: async () => sandbox(),
      list: async () => [sandbox()],
      get: async () => sandbox(),
    },
  };
  const adapter = createArchilAdapter(
    async () => client,
    {},
    async () => json({}),
  );
  return { adapter, gate };
}

const archilCases: CancellationCase[] = [
  {
    name: "archil create during the sandbox create call",
    provider: "archil",
    async run(signal) {
      const gate = gatedClient(signal, "sandbox.create");
      const client: ArchilClientLike = {
        sandboxes: {
          create: () =>
            gate.call<never>("sandbox.create", undefined, async () => {
              throw new Error("unreachable");
            }),
          list: async () => [],
          get: async () => {
            throw new Error("no such sandbox");
          },
        },
      };
      const adapter = createArchilAdapter(
        async () => client,
        {},
        async () => json({}),
      );
      const pending = adapter.createSessionSandbox!(
        {
          sessionId: "sess-archil",
          ttlSeconds: 3600,
          maxTtlSeconds: 14400,
          attemptNumber: 1,
          signal,
          trackPendingCleanup: () => {},
        },
        { archilApiKey: "archil-test-key", archilRegion: "aws-us-east-1" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
  },
  {
    name: "archil exec during the run call",
    provider: "archil",
    async run(signal, outputs) {
      const { adapter, gate, sandbox } = archilWorld(signal, {
        target: "sandbox.run",
      });
      const handle = await adapter.connectSessionSandbox!("sbx-archil", {
        archilApiKey: "archil-test-key",
        archilRegion: "aws-us-east-1",
      });
      void sandbox;
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 408);
      expect((error as Error).message).toContain("aborted");
    },
  },
  {
    name: "archil preview during the exposePort call",
    provider: "archil",
    async run(signal) {
      const { adapter, gate } = archilPreviewWorld(signal, false);
      const handle = await adapter.connectSessionSandbox!("sbx-archil", {
        archilApiKey: "archil-test-key",
        archilRegion: "aws-us-east-1",
      });
      const pending = handle.getPreviewUrl!(3000, { signal });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: expectPreviewAbort,
  },
  {
    name: "archil preview unexposes a port that lands after the abort",
    provider: "archil",
    async run(signal) {
      const { adapter, gate } = archilPreviewWorld(signal, true);
      const handle = await adapter.connectSessionSandbox!("sbx-archil", {
        archilApiKey: "archil-test-key",
        archilRegion: "aws-us-east-1",
      });
      const pending = handle.getPreviewUrl!(3000, { signal });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: expectPreviewAbort,
    // A port that lands after the abort must not stay exposed.
    after: (world) => {
      expect(
        world.calls().some((call) => call.label === "sandbox.unexposePort"),
        "archil: a late exposed port was not unexposed",
      ).toBe(true);
    },
  },
];

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------

function modalWorld(
  caller: AbortSignal,
  opts: { target: string; landAfterAbort?: boolean },
) {
  const gate = gatedClient(caller, opts.target, opts.landAfterAbort ?? false);
  const process = () => ({
    stdout: (async function* () {
      yield "partial\n";
    })(),
    stderr: (async function* () {})(),
    wait: () =>
      gate.call("process.wait", undefined, async () => ({
        status: "completed" as const,
        exitCode: 0,
      })),
  });
  const sandbox = (): ModalSandboxLike => ({
    sandboxId: "sp-1",
    exec: (_command: string[]) =>
      gate.call("sandbox.exec", undefined, async () => process()) as never,
    filesystem: {
      writeBytes: async () => {},
      readBytes: async () => new Uint8Array(),
    },
    createConnectToken: () =>
      gate.call("sandbox.createConnectToken", undefined, async () => ({
        url: "https://modal.example.test/",
        token: "token",
      })),
    terminate: () => gate.call("sandbox.terminate", undefined, async () => {}),
  });
  const client = {
    apps: {
      fromName: () =>
        gate.call("apps.fromName", undefined, async () => ({})) as never,
    },
    images: { fromRegistry: () => ({}) },
    sandboxes: {
      create: () =>
        gate.call("sandboxes.create", undefined, async () =>
          sandbox(),
        ) as never,
      fromId: async () => sandbox(),
    },
  };
  const adapter = createModalAdapter(async () => client, {});
  return { adapter, gate };
}

const modalCases: CancellationCase[] = [
  {
    name: "modal exec during the exec call",
    provider: "modal",
    async run(signal, outputs) {
      const { adapter, gate } = modalWorld(signal, {
        target: "sandbox.exec",
      });
      const handle = await adapter.connectSessionSandbox!("sp-1", {
        modalTokenId: "id",
        modalTokenSecret: "secret",
      });
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 408);
      expect((error as Error).message).toContain("aborted");
    },
  },
  {
    name: "modal create during the app lookup call",
    provider: "modal",
    async run(signal) {
      const { adapter, gate } = modalWorld(signal, {
        target: "apps.fromName",
      });
      const pending = adapter.create(
        {
          runId: "run-modal",
          attemptNumber: 1,
          timeoutSeconds: 30,
          signal,
          trackPendingCleanup: () => {},
        },
        { modalTokenId: "id", modalTokenSecret: "secret" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
  },
  {
    name: "modal create during the sandbox create call",
    provider: "modal",
    async run(signal) {
      const { adapter, gate } = modalWorld(signal, {
        target: "sandboxes.create",
      });
      const pending = adapter.create(
        {
          runId: "run-modal",
          attemptNumber: 1,
          timeoutSeconds: 30,
          signal,
          trackPendingCleanup: () => {},
        },
        { modalTokenId: "id", modalTokenSecret: "secret" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
  },
  {
    name: "modal create terminates a sandbox that lands after the abort",
    provider: "modal",
    async run(signal) {
      const { adapter, gate } = modalWorld(signal, {
        target: "sandboxes.create",
        landAfterAbort: true,
      });
      const pending = adapter.create(
        {
          runId: "run-modal",
          attemptNumber: 1,
          timeoutSeconds: 30,
          signal,
          trackPendingCleanup: () => {},
        },
        { modalTokenId: "id", modalTokenSecret: "secret" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
    // The whole create chain keeps running after the abort; a sandbox that
    // lands late is still terminated.
    after: (world) => {
      expect(
        world.calls().some((call) => call.label === "sandbox.terminate"),
        "modal: a late sandbox was not terminated",
      ).toBe(true);
    },
  },
  {
    name: "modal preview during the connect token call",
    provider: "modal",
    async run(signal) {
      const { adapter, gate } = modalWorld(signal, {
        target: "sandbox.createConnectToken",
      });
      const handle = await adapter.connectSessionSandbox!("sp-1", {
        modalTokenId: "id",
        modalTokenSecret: "secret",
      });
      const pending = handle.getPreviewUrl!(3000, { signal });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: expectPreviewAbort,
  },
];

// ---------------------------------------------------------------------------
// Vercel
// ---------------------------------------------------------------------------

function vercelWorld(
  caller: AbortSignal,
  opts: { target: string; landAfterAbort?: boolean },
) {
  const gate = gatedClient(caller, opts.target, opts.landAfterAbort ?? false);
  const sandbox = (): VercelSandboxLike => ({
    name: "sandbox-1",
    status: "running",
    expiresAt: new Date(Date.now() + 3_600_000),
    totalActiveCpuDurationMs: 0,
    currentSession: () => ({
      status: "running",
      vcpus: 2,
      memory: 1024,
      region: "us-east-1",
      duration: 0,
      activeCpuUsageMs: 0,
      routes: [],
      runCommand: () =>
        gate.call("session.runCommand", undefined, async () => ({
          exitCode: 0,
          stdout: "done\n",
          stderr: "",
        })),
      extendTimeout: async () => {},
      writeFiles: async () => {},
      readFileToBuffer: async () => null,
      domain: () => "sandbox-1.vercel.app",
    }),
    update: (_params, updateOpts) =>
      gate.call<void>("sandbox.update", updateOpts?.signal, async () => {}),
    stop: () => gate.call("sandbox.stop", undefined, async () => 0),
  });
  const client: VercelClientLike = {
    createSandbox: () =>
      gate.call("createSandbox", undefined, async () => sandbox()),
    getSandbox: async () => sandbox(),
    createLogSink: () => ({}) as never,
  };
  const adapter = createVercelAdapter(async () => client, {});
  return { adapter, gate };
}

const vercelCases: CancellationCase[] = [
  {
    name: "vercel exec during the runCommand call",
    provider: "vercel",
    async run(signal, outputs) {
      const { adapter, gate } = vercelWorld(signal, {
        target: "session.runCommand",
      });
      const handle = await adapter.connectSessionSandbox!("sandbox-1", {
        vercelToken: "token",
        vercelTeamId: "team",
        vercelProjectId: "proj",
      });
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 408);
      expect((error as Error).message).toContain("aborted");
    },
  },
  {
    name: "vercel create during the createSandbox call",
    provider: "vercel",
    async run(signal) {
      const { adapter, gate } = vercelWorld(signal, {
        target: "createSandbox",
      });
      const pending = adapter.create(
        {
          runId: "run-vercel",
          attemptNumber: 1,
          timeoutSeconds: 30,
          signal,
          trackPendingCleanup: () => {},
        },
        {
          vercelToken: "token",
          vercelTeamId: "team",
          vercelProjectId: "proj",
        },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
  },
  {
    name: "vercel create stops a sandbox that lands after the abort",
    provider: "vercel",
    async run(signal) {
      const { adapter, gate } = vercelWorld(signal, {
        target: "createSandbox",
        landAfterAbort: true,
      });
      const pending = adapter.create(
        {
          runId: "run-vercel",
          attemptNumber: 1,
          timeoutSeconds: 30,
          signal,
          trackPendingCleanup: () => {},
        },
        {
          vercelToken: "token",
          vercelTeamId: "team",
          vercelProjectId: "proj",
        },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
    // The create keeps running after the abort; a sandbox that lands late is
    // still stopped.
    after: (world) => {
      expect(
        world.calls().some((call) => call.label === "sandbox.stop"),
        "vercel: a late sandbox was not stopped",
      ).toBe(true);
    },
  },
  {
    name: "vercel preview during the port update call",
    provider: "vercel",
    async run(signal) {
      const { adapter, gate } = vercelWorld(signal, {
        target: "sandbox.update",
      });
      const handle = await adapter.connectSessionSandbox!("sandbox-1", {
        vercelToken: "token",
        vercelTeamId: "team",
        vercelProjectId: "proj",
      });
      const pending = handle.getPreviewUrl!(3000, { signal });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: expectPreviewAbort,
  },
];

// ---------------------------------------------------------------------------
// Sprites
// ---------------------------------------------------------------------------

const SPRITES_API = "https://api.sprites.dev";

function spritesWorld(
  caller: AbortSignal,
  opts: {
    target: (url: string, method: string) => boolean;
    landAfterAbort?: boolean;
  },
) {
  const gate = gatedFetch(caller, {
    target: opts.target,
    landAfterAbort: opts.landAfterAbort,
    reply: (url, method, body) => {
      const parsed = JSON.parse(
        typeof body === "string" ? body : "{}",
      ) as Record<string, unknown>;
      if (url === `${SPRITES_API}/v1/sprites` && method === "POST") {
        return json(
          { id: "id-sprite-1", name: String(parsed.name), status: "running" },
          201,
        );
      }
      if (url === `${SPRITES_API}/v1/sprites/sprite-1` && method === "GET") {
        return json({ name: "sprite-1", status: "running" });
      }
      if (url === `${SPRITES_API}/v1/sprites/sprite-1` && method === "PUT") {
        return json({
          name: "sprite-1",
          status: "running",
          services: {
            "kubik-3000": {
              endpoint: { port: 3000, protocol: "http" },
              exposure: "public",
              public_url: "https://kubik-3000.example.test/",
            },
          },
        });
      }
      if (url === `${SPRITES_API}/v1/sprites/sprite-1` && method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith("/exec") && method === "POST") {
        return new Response(
          `${JSON.stringify({
            type: "exec_status",
            accepted: "exec",
            status: "running",
          })}\n${JSON.stringify({
            type: "exec",
            exit_status: 0,
            stdout: "",
            stderr: "",
            truncated: false,
          })}\n`,
          { status: 200, headers: { "content-type": "application/x-ndjson" } },
        );
      }
      if (url.includes("/services/kubik-3000") && method === "PUT") {
        return new Response(
          `${JSON.stringify({
            type: "sprite",
            name: "sprite-1",
            status: "running",
          })}\n`,
          { status: 200, headers: { "content-type": "application/x-ndjson" } },
        );
      }
      return json({}, 404);
    },
  });
  const adapter = createSpritesAdapter(gate.fetch, {
    SPRITES_TOKEN: "sprites-test-token",
  });
  return { adapter, gate };
}

const spritesCases: CancellationCase[] = [
  {
    name: "sprites create during the create POST",
    provider: "sprites",
    async run(signal) {
      const { adapter, gate } = spritesWorld(signal, {
        target: (url, method) =>
          url === `${SPRITES_API}/v1/sprites` && method === "POST",
        landAfterAbort: true,
      });
      const pending = adapter.create(
        {
          runId: "run-sprites",
          attemptNumber: 1,
          timeoutSeconds: 30,
          signal,
          trackPendingCleanup: () => {},
        },
        { spritesToken: "sprites-test-token" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
    // The create keeps running after the abort; a Sprite that lands late is
    // still deleted by name.
    after: (world) => {
      expect(
        world
          .calls()
          .some((call) =>
            call.label.startsWith(`DELETE ${SPRITES_API}/v1/sprites/`),
          ),
        "sprites: a late Sprite was not deleted",
      ).toBe(true);
    },
  },
  {
    name: "sprites exec during the exec POST",
    provider: "sprites",
    async run(signal, outputs) {
      const { adapter, gate } = spritesWorld(signal, {
        target: (url, method) =>
          url === `${SPRITES_API}/v1/sprites/sprite-1/exec` &&
          method === "POST",
      });
      const handle = await adapter.connectSessionSandbox!("sprite-1", {
        spritesToken: "sprites-test-token",
      });
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 408);
      expect((error as Error).message).toContain("aborted");
    },
  },
  {
    name: "sprites preview during the service registration request",
    provider: "sprites",
    async run(signal) {
      const { adapter, gate } = spritesWorld(signal, {
        target: (url, method) =>
          url.includes("/services/kubik-3000") && method === "PUT",
      });
      const handle = await adapter.connectSessionSandbox!("sprite-1", {
        spritesToken: "sprites-test-token",
      });
      const pending = handle.getPreviewUrl!(3000, { signal });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: expectPreviewAbort,
  },
  {
    name: "sprites preview during the public access request",
    provider: "sprites",
    async run(signal) {
      const { adapter, gate } = spritesWorld(signal, {
        target: (url, method) =>
          url === `${SPRITES_API}/v1/sprites/sprite-1` && method === "PUT",
      });
      const handle = await adapter.connectSessionSandbox!("sprite-1", {
        spritesToken: "sprites-test-token",
      });
      const pending = handle.getPreviewUrl!(3000, { signal });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: expectPreviewAbort,
  },
];

// ---------------------------------------------------------------------------
// Luxor
// ---------------------------------------------------------------------------

function luxorWorld(
  caller: AbortSignal,
  opts: { target: string; landAfterAbort?: boolean },
) {
  const gate = gatedClient(caller, opts.target, opts.landAfterAbort ?? false);
  const session = (): LuxorSessionLike => ({
    id: "lux-1",
    timeoutAt: new Date(Date.now() + 3_600_000),
    exec: (_command: string, options?: LuxorExecOptionsLike) =>
      gate.call("session.exec", options?.signal, async () => ({
        status: "completed",
        exitCode: 0,
        stdout: new Uint8Array(),
        stderr: new Uint8Array(),
        durationMs: 1,
      })),
    exposePort: (port: number) =>
      gate.call("session.exposePort", undefined, async () => ({
        port,
        previewUrl: "https://preview.example.test",
      })),
    writeFile: async () => {},
    readFile: async () => new Uint8Array(),
    stat: async () => ({ size: 0 }),
    extend: async () => {},
    refresh: async () => {},
    release: () => {},
    close: () => gate.call("session.close", undefined, async () => {}),
  });
  const client: LuxorClientLike = {
    create: () => gate.call("client.create", undefined, async () => session()),
    get: async () => session(),
    getSessionCost: async () => ({ status: "FINAL", billedRunningSeconds: 0 }),
    close: () => {},
  };
  const adapter = createLuxorAdapter(async () => client, {});
  return { adapter, gate };
}

const luxorCases: CancellationCase[] = [
  {
    name: "luxor create during the session create call",
    provider: "luxor",
    async run(signal) {
      const { adapter, gate } = luxorWorld(signal, {
        target: "client.create",
      });
      const pending = adapter.create(
        {
          runId: "run-luxor",
          attemptNumber: 1,
          timeoutSeconds: 30,
          signal,
          trackPendingCleanup: () => {},
        },
        { luxorApiKey: "luxor-test-key" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
  },
  {
    name: "luxor create closes a session that lands after the abort",
    provider: "luxor",
    async run(signal) {
      const { adapter, gate } = luxorWorld(signal, {
        target: "client.create",
        landAfterAbort: true,
      });
      const pending = adapter.create(
        {
          runId: "run-luxor",
          attemptNumber: 1,
          timeoutSeconds: 30,
          signal,
          trackPendingCleanup: () => {},
        },
        { luxorApiKey: "luxor-test-key" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
    // The create keeps running after the abort; a session that lands late is
    // still closed.
    after: (world) => {
      expect(
        world.calls().some((call) => call.label === "session.close"),
        "luxor: a late session was not closed",
      ).toBe(true);
    },
  },
  {
    name: "luxor session create during the session create call",
    provider: "luxor",
    async run(signal) {
      const { adapter, gate } = luxorWorld(signal, {
        target: "client.create",
      });
      const pending = adapter.createSessionSandbox!(
        {
          sessionId: "sess-luxor",
          ttlSeconds: 3600,
          maxTtlSeconds: 14400,
          attemptNumber: 1,
          signal,
          trackPendingCleanup: () => {},
        },
        { luxorApiKey: "luxor-test-key" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
  },
  {
    name: "luxor exec during the command call",
    provider: "luxor",
    async run(signal, outputs) {
      const { adapter, gate } = luxorWorld(signal, {
        target: "session.exec",
      });
      const handle = await adapter.connectSessionSandbox!("lux-1", {
        luxorApiKey: "luxor-test-key",
      });
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 408);
      expect((error as Error).message).toContain("aborted");
    },
  },
  {
    name: "luxor preview during the exposePort call",
    provider: "luxor",
    async run(signal) {
      const { adapter, gate } = luxorWorld(signal, {
        target: "session.exposePort",
      });
      const handle = await adapter.connectSessionSandbox!("lux-1", {
        luxorApiKey: "luxor-test-key",
      });
      const pending = handle.getPreviewUrl!(3000, { signal });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: expectPreviewAbort,
  },
];

// ---------------------------------------------------------------------------
// Boxd
// ---------------------------------------------------------------------------

function boxdWorld(
  caller: AbortSignal,
  opts: { target: string; landAfterAbort?: boolean; streamExec?: boolean },
) {
  const gate = gatedClient(caller, opts.target, opts.landAfterAbort ?? false);
  const machine = () => ({ id: "mach-1", name: "kubik-1" });
  const emptyStream = (): AsyncIterable<Uint8Array> =>
    (async function* () {})();
  let proxyCreated = false;
  const proxy = () => ({
    name: "kubik-p-3000",
    machineId: "mach-1",
    machineName: "kubik-1",
    domain: "proxy.example.test",
    port: 3000,
    portMode: "locked" as const,
    isDefault: false,
    auth: false,
    authSetting: "off" as const,
  });
  const client: BoxdClientLike = {
    machines: {
      create: () =>
        gate.call("machines.create", undefined, async () => machine()),
      waitUntilReady: () =>
        gate.call("machines.waitUntilReady", undefined, async () => ({})),
      exec: () =>
        gate.call("machines.exec", undefined, async () => ({
          stdout: "",
          stderr: "",
          exitCode: 0,
          success: true,
        })),
      ...(opts.streamExec === false
        ? {}
        : {
            streamExec: () => ({
              stdout: emptyStream(),
              stderr: emptyStream(),
              wait: () => gate.call("stream.wait", undefined, async () => 0),
              close: () => {},
            }),
          }),
      proxies: {
        list: () =>
          gate.call(
            proxyCreated ? "proxies.confirm-list" : "proxies.list",
            undefined,
            async () => (proxyCreated ? [proxy()] : []),
          ),
        create: () =>
          gate.call("proxies.create", undefined, async () => {
            proxyCreated = true;
            return {
              name: "kubik-p-3000",
              port: 3000,
              auth: false,
              authSetting: "off" as const,
            };
          }),
        setPort: () => gate.call("proxies.setPort", undefined, async () => {}),
        setAuth: () =>
          gate.call("proxies.setAuth", undefined, async () => ({})),
      },
      delete: () => gate.call("machines.delete", undefined, async () => {}),
    },
    close: async () => {},
  };
  const adapter = createBoxdAdapter(async () => client, {});
  return { adapter, gate };
}

const boxdCases: CancellationCase[] = [
  {
    name: "boxd create during the machine create call",
    provider: "boxd",
    async run(signal) {
      const { adapter, gate } = boxdWorld(signal, {
        target: "machines.create",
      });
      const pending = adapter.create(
        {
          runId: "run-boxd",
          attemptNumber: 1,
          timeoutSeconds: 30,
          signal,
          trackPendingCleanup: () => {},
        },
        { boxdApiKey: "boxd-test-key" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
  },
  {
    name: "boxd create deletes a machine that lands after the abort",
    provider: "boxd",
    async run(signal) {
      const { adapter, gate } = boxdWorld(signal, {
        target: "machines.create",
        landAfterAbort: true,
      });
      const pending = adapter.create(
        {
          runId: "run-boxd",
          attemptNumber: 1,
          timeoutSeconds: 30,
          signal,
          trackPendingCleanup: () => {},
        },
        { boxdApiKey: "boxd-test-key" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
    // The create keeps running after the abort; a machine that lands late is
    // still deleted.
    after: (world) => {
      expect(
        world.calls().some((call) => call.label === "machines.delete"),
        "boxd: a late machine was not deleted",
      ).toBe(true);
    },
  },
  {
    name: "boxd create during the readiness wait",
    provider: "boxd",
    async run(signal) {
      const { adapter, gate } = boxdWorld(signal, {
        target: "machines.waitUntilReady",
      });
      const pending = adapter.create(
        {
          runId: "run-boxd",
          attemptNumber: 1,
          timeoutSeconds: 30,
          signal,
          trackPendingCleanup: () => {},
        },
        { boxdApiKey: "boxd-test-key" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
    // The machine exists when the wait is aborted, so it is deleted on the
    // way out.
    after: (world) => {
      expect(
        world.calls().some((call) => call.label === "machines.delete"),
        "boxd: the aborted boot's machine was not deleted",
      ).toBe(true);
    },
  },
  {
    name: "boxd session create during the machine create call",
    provider: "boxd",
    async run(signal) {
      const { adapter, gate } = boxdWorld(signal, {
        target: "machines.create",
      });
      const pending = adapter.createSessionSandbox!(
        {
          sessionId: "sess-boxd",
          ttlSeconds: 3600,
          maxTtlSeconds: 14400,
          attemptNumber: 1,
          signal,
          trackPendingCleanup: () => {},
        },
        { boxdApiKey: "boxd-test-key" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
  },
  {
    name: "boxd session create deletes a machine that lands after the abort",
    provider: "boxd",
    async run(signal) {
      const { adapter, gate } = boxdWorld(signal, {
        target: "machines.create",
        landAfterAbort: true,
      });
      const pending = adapter.createSessionSandbox!(
        {
          sessionId: "sess-boxd",
          ttlSeconds: 3600,
          maxTtlSeconds: 14400,
          attemptNumber: 1,
          signal,
          trackPendingCleanup: () => {},
        },
        { boxdApiKey: "boxd-test-key" },
      );
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 499);
      expect((error as Error).message).toContain("cancelled");
    },
    after: (world) => {
      expect(
        world.calls().some((call) => call.label === "machines.delete"),
        "boxd: a late machine was not deleted",
      ).toBe(true);
    },
  },
  {
    name: "boxd exec during the streamed command",
    provider: "boxd",
    async run(signal, outputs) {
      const { adapter, gate } = boxdWorld(signal, {
        target: "stream.wait",
      });
      const handle = await adapter.connectSessionSandbox!("mach-1", {
        boxdApiKey: "boxd-test-key",
      });
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 408);
      expect((error as Error).message).toContain("aborted");
    },
  },
  {
    name: "boxd exec during the unary command call",
    provider: "boxd",
    async run(signal, outputs) {
      const { adapter, gate } = boxdWorld(signal, {
        target: "machines.exec",
        streamExec: false,
      });
      const handle = await adapter.connectSessionSandbox!("mach-1", {
        boxdApiKey: "boxd-test-key",
      });
      const pending = handle.exec("sleep 30", {
        timeoutSeconds: 30,
        signal,
        onStdout: (chunk) => outputs.stdout.push(chunk),
        onStderr: (chunk) => outputs.stderr.push(chunk),
      });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: (error) => {
      expectStatus(error, 408);
      expect((error as Error).message).toContain("aborted");
    },
  },
  {
    name: "boxd preview during the proxy list call",
    provider: "boxd",
    async run(signal) {
      const { adapter, gate } = boxdWorld(signal, {
        target: "proxies.list",
      });
      const handle = await adapter.connectSessionSandbox!("mach-1", {
        boxdApiKey: "boxd-test-key",
      });
      const pending = handle.getPreviewUrl!(3000, { signal });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: expectPreviewAbort,
  },
  {
    name: "boxd preview during the proxy create call",
    provider: "boxd",
    async run(signal) {
      const { adapter, gate } = boxdWorld(signal, {
        target: "proxies.create",
      });
      const handle = await adapter.connectSessionSandbox!("mach-1", {
        boxdApiKey: "boxd-test-key",
      });
      const pending = handle.getPreviewUrl!(3000, { signal });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: expectPreviewAbort,
  },
  {
    name: "boxd preview during the confirmation list call",
    provider: "boxd",
    async run(signal) {
      const { adapter, gate } = boxdWorld(signal, {
        target: "proxies.confirm-list",
      });
      const handle = await adapter.connectSessionSandbox!("mach-1", {
        boxdApiKey: "boxd-test-key",
      });
      const pending = handle.getPreviewUrl!(3000, { signal });
      await gate.inFlight;
      return { pending, calls: () => gate.calls };
    },
    expect: expectPreviewAbort,
  },
];

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

const CASES: CancellationCase[] = [
  ...daytonaCases,
  ...blaxelCases,
  ...instaboxCases,
  ...smolmachinesCases,
  ...boatCases,
  ...dockerCases,
  ...archilCases,
  ...modalCases,
  ...vercelCases,
  ...spritesCases,
  ...luxorCases,
  ...boxdCases,
];

describe("Provider cancellation contract", () => {
  it("covers every catalog Provider with cases or an explicit exception", () => {
    const covered = new Set(CASES.map((entry) => entry.provider));
    const excepted = new Set(
      EXCEPTIONS.filter((row) => row.provider !== "*").map(
        (row) => row.provider,
      ),
    );
    const missing = PROVIDER_CATALOG.filter(
      (provider) => !covered.has(provider.id) && !excepted.has(provider.id),
    ).map((provider) => provider.id);
    expect(
      missing,
      "providers with neither cancellation cases nor an explicit exception",
    ).toEqual([]);
  });

  it("keeps the exception table free of operations the cases already cover", () => {
    const covered = new Set(
      CASES.map((entry) => `${entry.provider}:${entry.name.split(" ")[1]}`),
    );
    for (const row of EXCEPTIONS) {
      if (row.provider === "*") continue;
      expect(
        covered.has(`${row.provider}:${row.op}`),
        `exception row for ${row.provider} ${row.op} shadows real cases`,
      ).toBe(false);
    }
  });

  it.each(CASES.map((entry) => [entry.name, entry] as const))(
    "%s",
    async (_name, entry) => {
      await runCase(entry);
    },
    10_000,
  );

  it("records every operation without an adapter-level signal as an exception", () => {
    // The blanket rows must exist so a future adapter interface change that
    // adds a signal to one of these operations fails here until the table
    // grows real cases for it.
    const blanket = EXCEPTIONS.filter((row) => row.provider === "*").map(
      (row) => row.op,
    );
    expect(blanket).toEqual(NO_SIGNAL_OPERATIONS);
  });
});

// ---------------------------------------------------------------------------
// Late-create cleanup tracking through raceCreateWithDeadline
// ---------------------------------------------------------------------------

/**
 * A vendor call the test controls: it reports itself in flight the moment
 * the adapter invokes it, and the test decides when it lands or fails.
 */
interface Gate<T> {
  call(): Promise<T>;
  inFlight: Promise<void>;
  /** How many times the gated call was invoked, read directly. */
  calls(): number;
  land(value: T): void;
  fail(error: unknown): void;
}

function gatedCall<T>(): Gate<T> {
  let land!: (value: T) => void;
  let fail!: (error: unknown) => void;
  const promise = new Promise<T>((resolve, reject) => {
    land = resolve;
    fail = reject;
  });
  let mark!: () => void;
  const inFlight = new Promise<void>((resolve) => {
    mark = resolve;
  });
  let invoked = 0;
  return {
    call: () => {
      invoked += 1;
      mark();
      return promise;
    },
    inFlight,
    calls: () => invoked,
    land: (value) => {
      land(value);
    },
    fail: (error) => {
      fail(error);
    },
  };
}

/** Lets a promise that settled too early show up before the assertion. */
async function drain(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

/** Observes one promise, so an ordering assertion can see its settlement. */
function settleFlag(promise: Promise<unknown>): {
  done: () => boolean;
  waited: Promise<void>;
} {
  let done = false;
  const waited = promise.then(
    () => {
      done = true;
    },
    () => {
      done = true;
    },
  );
  return { done: () => done, waited };
}

/** One tracked cleanup, as the tracker hook receives it. */
interface TrackedCleanup {
  report: Promise<ReconcileReport>;
  meta: PendingCleanupMetadata | undefined;
}

/**
 * Runs one create through the same race the hosted Run and Session callers
 * use, so the cleanup promise `onTimeoutKill` receives behaves exactly as
 * the Convex actions see it.
 */
function startRacedCreate(
  providerId: ProviderId,
  providerName: string,
  adapter: SandboxProviderAdapter,
  kind: "run" | "session",
  spec: SandboxCreateSpec | SessionCreateSpec,
  creds: ProviderCredentials,
  cancelSignal: AbortSignal,
  onTimeoutKill: (promise: Promise<void>) => void,
): Promise<unknown> {
  return raceCreateWithDeadline({
    providerId,
    providerName,
    spec,
    quickFallbackMs: null,
    timeoutLabel: kind === "run" ? "Sandbox boot" : "Session boot",
    cancelSignal,
    create: (specWithSignal) =>
      kind === "run"
        ? adapter.create(specWithSignal as SandboxCreateSpec, creds)
        : adapter.createSessionSandbox!(
            specWithSignal as SessionCreateSpec,
            creds,
          ),
    onTimeoutKill,
  });
}

/** A world with one held create call and one held removal call. */
interface LateCreateWorld {
  adapter: SandboxProviderAdapter;
  creds: ProviderCredentials;
  create: Gate<unknown>;
  remove: Gate<unknown>;
  resource: () => unknown;
  removals: () => number;
  closes: () => number;
}

function boxdLateCreateWorld(opts: { holdReadiness?: boolean } = {}) {
  const create = gatedCall<{ id: string; name?: string }>();
  const readiness = gatedCall<Record<string, never>>();
  const remove = gatedCall<void>();
  let removals = 0;
  let closes = 0;
  const client: BoxdClientLike = {
    machines: {
      create: () => create.call(),
      waitUntilReady: () =>
        opts.holdReadiness
          ? readiness.call()
          : Promise.resolve({} as Record<string, never>),
      exec: async () => ({
        stdout: "",
        stderr: "",
        exitCode: 0,
        success: true,
      }),
      delete: () => {
        removals += 1;
        return remove.call();
      },
    },
    close: async () => {
      closes += 1;
    },
  };
  const world: LateCreateWorld = {
    adapter: createBoxdAdapter(async () => client, {}),
    creds: { boxdApiKey: "boxd-test-key" },
    create,
    remove,
    resource: () => ({ id: "mach-1" }),
    removals: () => removals,
    closes: () => closes,
  };
  return { world, readiness };
}

function luxorLateCreateWorld() {
  const create = gatedCall<LuxorSessionLike>();
  const remove = gatedCall<void>();
  let removals = 0;
  let closes = 0;
  const session = (): LuxorSessionLike => ({
    id: "lux-1",
    timeoutAt: new Date(Date.now() + 3_600_000),
    exec: async () => ({
      status: "completed",
      exitCode: 0,
      stdout: new Uint8Array(),
      stderr: new Uint8Array(),
      durationMs: 1,
    }),
    exposePort: async () => ({
      port: 3000,
      previewUrl: "https://preview.example.test",
    }),
    writeFile: async () => {},
    readFile: async () => new Uint8Array(),
    stat: async () => ({ size: 0 }),
    extend: async () => {},
    refresh: async () => {},
    release: () => {},
    close: () => {
      removals += 1;
      return remove.call();
    },
  });
  const client: LuxorClientLike = {
    create: () => create.call(),
    get: async () => session(),
    getSessionCost: async () => ({ status: "FINAL", billedRunningSeconds: 0 }),
    close: () => {
      closes += 1;
    },
  };
  const world: LateCreateWorld = {
    adapter: createLuxorAdapter(async () => client, {}),
    creds: { luxorApiKey: "luxor-test-key" },
    create,
    remove,
    resource: session,
    removals: () => removals,
    closes: () => closes,
  };
  return { world };
}

function modalLateCreateWorld() {
  const create = gatedCall<ModalSandboxLike>();
  const remove = gatedCall<void>();
  let removals = 0;
  let closes = 0;
  const sandbox = (): ModalSandboxLike => ({
    sandboxId: "sp-1",
    exec: async () => {
      throw new Error("no exec in the cleanup world");
    },
    filesystem: {
      writeBytes: async () => {},
      readBytes: async () => new Uint8Array(),
    },
    createConnectToken: async () => ({
      url: "https://modal.example.test/",
      token: "token",
    }),
    terminate: () => {
      removals += 1;
      return remove.call();
    },
  });
  const client = {
    apps: { fromName: async () => ({}) },
    images: { fromRegistry: () => ({}) },
    sandboxes: {
      create: () => create.call(),
      fromId: async () => sandbox(),
    },
    close: () => {
      closes += 1;
    },
  };
  const world: LateCreateWorld = {
    adapter: createModalAdapter(async () => client, {}),
    creds: { modalTokenId: "id", modalTokenSecret: "secret" },
    create,
    remove,
    resource: sandbox,
    removals: () => removals,
    closes: () => closes,
  };
  return { world };
}

function vercelLateCreateWorld() {
  const create = gatedCall<VercelSandboxLike>();
  const remove = gatedCall<unknown>();
  let removals = 0;
  const sandbox = (): VercelSandboxLike => ({
    name: "sandbox-1",
    status: "running",
    expiresAt: new Date(Date.now() + 3_600_000),
    totalActiveCpuDurationMs: 0,
    currentSession: () => ({
      status: "running",
      vcpus: 2,
      memory: 1024,
      region: "us-east-1",
      duration: 0,
      activeCpuUsageMs: 0,
      routes: [],
      runCommand: async () => ({ exitCode: 0, stdout: "", stderr: "" }),
      extendTimeout: async () => {},
      writeFiles: async () => {},
      readFileToBuffer: async () => null,
      domain: () => "sandbox-1.vercel.app",
    }),
    update: async () => {},
    stop: () => {
      removals += 1;
      return remove.call();
    },
  });
  const client: VercelClientLike = {
    createSandbox: () => create.call(),
    getSandbox: async () => sandbox(),
    createLogSink: () => ({}) as never,
  };
  const world: LateCreateWorld = {
    adapter: createVercelAdapter(async () => client, {}),
    creds: {
      vercelToken: "token",
      vercelTeamId: "team",
      vercelProjectId: "proj",
    },
    create,
    remove,
    resource: sandbox,
    removals: () => removals,
    closes: () => 0,
  };
  return { world };
}

const RUN_SPEC: SandboxCreateSpec = {
  runId: "run-cleanup",
  attemptNumber: 1,
  timeoutSeconds: 30,
};
const SESSION_SPEC: SessionCreateSpec = {
  sessionId: "sess-cleanup",
  ttlSeconds: 3600,
  maxTtlSeconds: 14400,
  attemptNumber: 1,
};

/**
 * Aborts a raced create without a tracker and asserts the cleanup promise
 * given to `onTimeoutKill` stays pending until the late removal settles,
 * while the caller's rejection stays prompt.
 */
async function expectCoveredLateCreate(
  world: LateCreateWorld,
  providerId: ProviderId,
  providerName: string,
  kind: "run" | "session",
): Promise<void> {
  const controller = new AbortController();
  const kills: Array<Promise<void>> = [];
  const pending = startRacedCreate(
    providerId,
    providerName,
    world.adapter,
    kind,
    kind === "run" ? RUN_SPEC : SESSION_SPEC,
    world.creds,
    controller.signal,
    (kill) => kills.push(kill),
  );
  await world.create.inFlight;
  controller.abort();
  const error = await rejectionOf(pending, `${providerId} ${kind}`);
  expect(error).toMatchObject({ status: 499 });
  expect(kills).toHaveLength(1);
  const covered = settleFlag(kills[0]);
  await drain();
  expect(
    covered.done(),
    `${providerId} ${kind}: the cleanup settled before the late delete`,
  ).toBe(false);
  world.create.land(world.resource());
  await world.remove.inFlight;
  await drain();
  expect(
    covered.done(),
    `${providerId} ${kind}: the cleanup settled while the delete was in flight`,
  ).toBe(false);
  world.remove.land(undefined);
  await covered.waited;
  expect(world.removals()).toBe(1);
}

describe("Provider late-create cleanup tracking", () => {
  it("boxd keeps the raced cleanup pending through the late delete (run)", async () => {
    await expectCoveredLateCreate(
      boxdLateCreateWorld().world,
      "boxd",
      "Boxd",
      "run",
    );
  });

  it("boxd keeps the raced cleanup pending through the late delete (session)", async () => {
    await expectCoveredLateCreate(
      boxdLateCreateWorld().world,
      "boxd",
      "Boxd",
      "session",
    );
  });

  it("boxd keeps the raced cleanup pending through a readiness-wait delete", async () => {
    const { world, readiness } = boxdLateCreateWorld({ holdReadiness: true });
    const controller = new AbortController();
    const kills: Array<Promise<void>> = [];
    const pending = startRacedCreate(
      "boxd",
      "Boxd",
      world.adapter,
      "run",
      RUN_SPEC,
      world.creds,
      controller.signal,
      (kill) => kills.push(kill),
    );
    world.create.land(world.resource());
    await readiness.inFlight;
    controller.abort();
    const error = await rejectionOf(pending, "boxd readiness");
    expect(error).toMatchObject({ status: 499 });
    const covered = settleFlag(kills[0]);
    await world.remove.inFlight;
    await drain();
    expect(
      covered.done(),
      "boxd: the readiness cleanup settled while the delete was in flight",
    ).toBe(false);
    world.remove.land(undefined);
    await covered.waited;
    expect(world.removals()).toBe(1);
  });

  it("luxor keeps the raced cleanup pending through the late delete (run)", async () => {
    await expectCoveredLateCreate(
      luxorLateCreateWorld().world,
      "luxor",
      "Luxor",
      "run",
    );
  });

  it("luxor keeps the raced cleanup pending through the late delete (session)", async () => {
    await expectCoveredLateCreate(
      luxorLateCreateWorld().world,
      "luxor",
      "Luxor",
      "session",
    );
  });

  it("modal keeps the raced cleanup pending through the late delete (run)", async () => {
    await expectCoveredLateCreate(
      modalLateCreateWorld().world,
      "modal",
      "Modal",
      "run",
    );
  });

  it("modal keeps the raced cleanup pending through the late delete (session)", async () => {
    await expectCoveredLateCreate(
      modalLateCreateWorld().world,
      "modal",
      "Modal",
      "session",
    );
  });

  it("vercel keeps the raced cleanup pending through the late delete (run)", async () => {
    await expectCoveredLateCreate(
      vercelLateCreateWorld().world,
      "vercel",
      "Vercel",
      "run",
    );
  });

  it("vercel keeps the raced cleanup pending through the late delete (session)", async () => {
    await expectCoveredLateCreate(
      vercelLateCreateWorld().world,
      "vercel",
      "Vercel",
      "session",
    );
  });

  it.each([
    ["boxd", () => boxdLateCreateWorld().world],
    ["luxor", () => luxorLateCreateWorld().world],
    ["modal", () => modalLateCreateWorld().world],
    ["vercel", () => vercelLateCreateWorld().world],
  ] as const)(
    "%s registers the late delete with a tracker and reports it settled",
    async (providerId, makeWorld) => {
      const world = makeWorld();
      const tracked: TrackedCleanup[] = [];
      const controller = new AbortController();
      const kills: Array<Promise<void>> = [];
      const pending = startRacedCreate(
        providerId,
        providerId,
        world.adapter,
        "run",
        {
          ...RUN_SPEC,
          trackPendingCleanup: (report, meta) => {
            tracked.push({ report, meta });
          },
        },
        world.creds,
        controller.signal,
        (kill) => kills.push(kill),
      );
      await world.create.inFlight;
      controller.abort();
      // The tracked branch releases the caller at once.
      await rejectionOf(pending, `${providerId} tracked`);
      expect(tracked).toHaveLength(1);
      expect(tracked[0].meta?.provider).toBe(providerId);
      const reported = settleFlag(tracked[0].report);
      await drain();
      expect(
        reported.done(),
        `${providerId}: the report settled before the delete`,
      ).toBe(false);
      world.create.land(world.resource());
      await world.remove.inFlight;
      await drain();
      expect(
        reported.done(),
        `${providerId}: the report settled while the delete was in flight`,
      ).toBe(false);
      world.remove.land(undefined);
      const report = await tracked[0].report;
      expect(report).toMatchObject({
        status: "settled",
        found: 1,
        deleted: 1,
      });
      expect(world.removals()).toBe(1);
    },
  );

  it.each([
    ["boxd", () => boxdLateCreateWorld().world],
    ["luxor", () => luxorLateCreateWorld().world],
    ["modal", () => modalLateCreateWorld().world],
    ["vercel", () => vercelLateCreateWorld().world],
  ] as const)(
    "%s reports a failed late delete as incomplete with a tracker",
    async (providerId, makeWorld) => {
      const world = makeWorld();
      const tracked: TrackedCleanup[] = [];
      const controller = new AbortController();
      const pending = startRacedCreate(
        providerId,
        providerId,
        world.adapter,
        "run",
        {
          ...RUN_SPEC,
          trackPendingCleanup: (report, meta) => {
            tracked.push({ report, meta });
          },
        },
        world.creds,
        controller.signal,
        () => {},
      );
      await world.create.inFlight;
      controller.abort();
      await rejectionOf(pending, `${providerId} failed delete`);
      expect(tracked).toHaveLength(1);
      world.create.land(world.resource());
      await world.remove.inFlight;
      world.remove.fail(new Error("delete refused"));
      const report = await tracked[0].report;
      expect(report).toMatchObject({
        status: "incomplete",
        reason: "failed",
        found: 1,
        deleted: 0,
      });
      expect(report.failures[0]?.phase).toBe("delete");
    },
  );

  it.each([
    ["InvalidArgumentError", "invalid argument"],
    ["CapacityUnavailableError", "no capacity available"],
    ["QuotaExceededError", "quota exceeded"],
    ["SessionTerminatedError", "session terminated"],
    ["SessionExpiredError", "session expired"],
    ["SessionNotFoundError", "session not found"],
  ] as const)(
    "luxor settles with nothing found for a clear refusal (%s)",
    async (errorName, message) => {
      const world = luxorLateCreateWorld().world;
      const tracked: TrackedCleanup[] = [];
      const controller = new AbortController();
      const kills: Array<Promise<void>> = [];
      const pending = startRacedCreate(
        "luxor",
        "luxor",
        world.adapter,
        "run",
        {
          ...RUN_SPEC,
          trackPendingCleanup: (report, meta) => {
            tracked.push({ report, meta });
          },
        },
        world.creds,
        controller.signal,
        (kill) => kills.push(kill),
      );
      await world.create.inFlight;
      controller.abort();
      await rejectionOf(pending, "luxor refusal");
      expect(tracked).toHaveLength(1);
      world.create.fail(Object.assign(new Error(message), { name: errorName }));
      const report = await tracked[0].report;
      expect(report).toMatchObject({
        status: "settled",
        found: 0,
        deleted: 0,
      });
      expect(world.removals()).toBe(0);
      // The raced create settles too, so nothing is left hanging.
      await kills[0];
    },
  );

  it("luxor reports a late network error as incomplete", async () => {
    const world = luxorLateCreateWorld().world;
    const tracked: TrackedCleanup[] = [];
    const controller = new AbortController();
    const kills: Array<Promise<void>> = [];
    const pending = startRacedCreate(
      "luxor",
      "luxor",
      world.adapter,
      "run",
      {
        ...RUN_SPEC,
        trackPendingCleanup: (report, meta) => {
          tracked.push({ report, meta });
        },
      },
      world.creds,
      controller.signal,
      (kill) => kills.push(kill),
    );
    await world.create.inFlight;
    controller.abort();
    await rejectionOf(pending, "luxor network error");
    expect(tracked).toHaveLength(1);
    world.create.fail(
      Object.assign(new Error("connect unavailable"), {
        name: "UnavailableError",
      }),
    );
    const report = await tracked[0].report;
    expect(report).toMatchObject({
      status: "incomplete",
      reason: "failed",
      found: 0,
      deleted: 0,
    });
    expect(report.failures[0]?.phase).toBe("late");
    expect(world.removals()).toBe(0);
    await kills[0];
  });
});

describe("Provider late-create cleanup budget", () => {
  const lateWorlds = [
    ["boxd", () => boxdLateCreateWorld().world, "mach-1"],
    ["luxor", () => luxorLateCreateWorld().world, "lux-1"],
    ["modal", () => modalLateCreateWorld().world, "sp-1"],
    ["vercel", () => vercelLateCreateWorld().world, "sandbox-1"],
  ] as const;

  /** Flushes microtasks without real timers while fake timers are active. */
  async function microdrain(): Promise<void> {
    for (let i = 0; i < 20; i += 1) await Promise.resolve();
  }

  function beginTrackedRacedCreate(
    world: LateCreateWorld,
    providerId: ProviderId,
  ) {
    const controller = new AbortController();
    const tracked: TrackedCleanup[] = [];
    const kills: Array<Promise<void>> = [];
    const pending = startRacedCreate(
      providerId,
      providerId,
      world.adapter,
      "run",
      {
        ...RUN_SPEC,
        trackPendingCleanup: (report, meta) => {
          tracked.push({ report, meta });
        },
      },
      world.creds,
      controller.signal,
      (kill) => kills.push(kill),
    );
    return { controller, tracked, kills, pending };
  }

  it.each(lateWorlds)(
    "%s bounds the no-tracker wait when the create never settles",
    async (providerId, makeWorld) => {
      const world = makeWorld();
      const controller = new AbortController();
      const kills: Array<Promise<void>> = [];
      const pending = startRacedCreate(
        providerId,
        providerId,
        world.adapter,
        "run",
        RUN_SPEC,
        world.creds,
        controller.signal,
        (kill) => kills.push(kill),
      );
      await world.create.inFlight;
      vi.useFakeTimers();
      try {
        controller.abort();
        await rejectionOf(pending, `${providerId} never settles`);
        expect(kills).toHaveLength(1);
        const covered = settleFlag(kills[0]);
        await microdrain();
        expect(covered.done(), "settled before the budget").toBe(false);
        vi.advanceTimersByTime(60_000);
        await microdrain();
        expect(
          covered.done(),
          `${providerId}: the cleanup did not settle within the budget`,
        ).toBe(true);
        await covered.waited;
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(lateWorlds)(
    "%s settles the tracked report at the budget when the create never settles",
    async (providerId, makeWorld) => {
      const world = makeWorld();
      const { controller, tracked, pending } = beginTrackedRacedCreate(
        world,
        providerId,
      );
      await world.create.inFlight;
      vi.useFakeTimers();
      try {
        controller.abort();
        await rejectionOf(pending, `${providerId} never settles`);
        expect(tracked).toHaveLength(1);
        const reportFlag = settleFlag(tracked[0].report);
        await microdrain();
        expect(reportFlag.done(), "settled before the budget").toBe(false);
        vi.advanceTimersByTime(60_000);
        await microdrain();
        expect(
          reportFlag.done(),
          `${providerId}: the tracked report did not settle at the budget`,
        ).toBe(true);
        const report = await tracked[0].report;
        expect(report).toMatchObject({
          status: "incomplete",
          reason: "budget",
        });
        expect(tracked).toHaveLength(1);
        expect(tracked[0].meta?.followUp).toBeDefined();
        const followUpFlag = settleFlag(tracked[0].meta!.followUp!);
        await microdrain();
        expect(
          followUpFlag.done(),
          "the follow-up settled although the create never landed",
        ).toBe(false);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(lateWorlds)(
    "%s still deletes a create that lands after the budget and settles the follow-up",
    async (providerId, makeWorld) => {
      const world = makeWorld();
      const { controller, tracked, pending } = beginTrackedRacedCreate(
        world,
        providerId,
      );
      await world.create.inFlight;
      vi.useFakeTimers();
      try {
        controller.abort();
        await rejectionOf(pending, `${providerId} lands after the budget`);
        vi.advanceTimersByTime(60_000);
        await microdrain();
        const budgeted = await tracked[0].report;
        expect(budgeted).toMatchObject({
          status: "incomplete",
          reason: "budget",
        });
        world.create.land(world.resource());
        await world.remove.inFlight;
        world.remove.land(undefined);
        await microdrain();
        expect(
          tracked.length,
          `${providerId}: the after-budget outcome was registered a second time`,
        ).toBe(1);
        const final = await tracked[0].meta!.finalReport!;
        expect(final).toMatchObject({
          status: "settled",
          found: 1,
          deleted: 1,
        });
        expect(await tracked[0].meta!.followUp).toBe("settled");
        expect(world.removals()).toBe(1);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each(lateWorlds)(
    "%s reports an unconfirmed follow-up when a delete fails after the budget",
    async (providerId, makeWorld, nativeId) => {
      const world = makeWorld();
      const { controller, tracked, pending } = beginTrackedRacedCreate(
        world,
        providerId,
      );
      await world.create.inFlight;
      vi.useFakeTimers();
      try {
        controller.abort();
        await rejectionOf(pending, `${providerId} failed late delete`);
        vi.advanceTimersByTime(60_000);
        await microdrain();
        world.create.land(world.resource());
        await world.remove.inFlight;
        world.remove.fail(new Error("vendor delete failed"));
        // Luxor retries a failed close with short delays; flush them.
        await vi.advanceTimersByTimeAsync(5_000);
        expect(
          tracked.length,
          `${providerId}: the failed late delete was registered a second time`,
        ).toBe(1);
        const final = await tracked[0].meta!.finalReport!;
        expect(final).toMatchObject({
          status: "incomplete",
          reason: "failed",
          found: 1,
          deleted: 0,
        });
        expect(final.failures[0]).toMatchObject({
          phase: "delete",
          target: nativeId,
        });
        expect(await tracked[0].meta!.followUp).toBe("unconfirmed");
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it.each([
    ["boxd", () => boxdLateCreateWorld().world],
    ["luxor", () => luxorLateCreateWorld().world],
    ["modal", () => modalLateCreateWorld().world],
    ["vercel", () => vercelLateCreateWorld().world],
  ] as const)(
    "%s reports a create that fails unclearly after the abort as incomplete",
    async (providerId, makeWorld) => {
      const world = makeWorld();
      const { controller, tracked, kills, pending } = beginTrackedRacedCreate(
        world,
        providerId,
      );
      await world.create.inFlight;
      controller.abort();
      await rejectionOf(pending, `${providerId} unclear failure`);
      world.create.fail(new Error("vendor create failed"));
      const report = await tracked[0].report;
      expect(report).toMatchObject({
        status: "incomplete",
        reason: "failed",
        found: 0,
        deleted: 0,
      });
      expect(report.failures[0]?.phase).toBe("late");
      expect(world.removals()).toBe(0);
      // The raced create settles too, so nothing is left hanging.
      await kills[0];
    },
  );

  it.each(lateWorlds)(
    "%s settles with nothing found when the late create was clearly refused",
    async (providerId, makeWorld) => {
      const world = makeWorld();
      const { controller, tracked, pending } = beginTrackedRacedCreate(
        world,
        providerId,
      );
      await world.create.inFlight;
      controller.abort();
      await rejectionOf(pending, `${providerId} refused`);
      world.create.fail(
        new ProviderAdapterError(
          providerId,
          "setup",
          "vendor refused the create",
          401,
        ),
      );
      const report = await tracked[0].report;
      expect(report).toMatchObject({
        status: "settled",
        found: 0,
        deleted: 0,
      });
      expect(world.removals()).toBe(0);
      await tracked[0].meta?.followUp;
    },
  );
});

describe("Sprites late-create cleanup tracking", () => {
  function spritesLateCreateWorld() {
    const create = gatedCall<{ id: string; name: string }>();
    const remove = gatedCall<void>();
    let removals = 0;
    let createdName = "";
    let refuseCreate = false;
    const fetchImpl: SpritesFetch = async (input, init) => {
      const url = input;
      const method = (init?.method ?? "GET").toUpperCase();
      if (url === `${SPRITES_API}/v1/sprites` && method === "POST") {
        const parsed = JSON.parse(
          typeof init?.body === "string" ? init.body : "{}",
        ) as Record<string, unknown>;
        createdName = String(parsed.name);
        await create.call();
        if (refuseCreate) return json({}, 422);
        return json(
          { id: "sprite-late-1", name: createdName, status: "running" },
          201,
        );
      }
      if (method === "DELETE") {
        removals += 1;
        await remove.call();
        return new Response(null, { status: 204 });
      }
      return json({}, 404);
    };
    const world: LateCreateWorld = {
      adapter: createSpritesAdapter(fetchImpl, {
        SPRITES_TOKEN: "sprites-test-token",
      }),
      creds: { spritesToken: "sprites-test-token" },
      create,
      remove,
      resource: () => ({ id: "sprite-late-1", name: "sprite-late-1" }),
      removals: () => removals,
      closes: () => 0,
    };
    return {
      world,
      createdName: () => createdName,
      refuseCreate: () => {
        refuseCreate = true;
      },
    };
  }

  async function expectSpritesCoveredLateCreate(
    world: LateCreateWorld,
    kind: "run" | "session",
  ): Promise<void> {
    const controller = new AbortController();
    const kills: Array<Promise<void>> = [];
    const pending = startRacedCreate(
      "sprites",
      "Fly Sprites",
      world.adapter,
      kind,
      kind === "run" ? RUN_SPEC : SESSION_SPEC,
      world.creds,
      controller.signal,
      (kill) => kills.push(kill),
    );
    await world.create.inFlight;
    controller.abort();
    const error = await rejectionOf(pending, `sprites ${kind}`);
    expect(error).toMatchObject({ status: 499 });
    expect(kills).toHaveLength(1);
    const covered = settleFlag(kills[0]);
    await drain();
    expect(
      covered.done(),
      "sprites: the cleanup settled before the deletes",
    ).toBe(false);
    world.create.land(world.resource());
    await drain();
    expect(
      covered.done(),
      "sprites: the cleanup settled while the deletes were in flight",
    ).toBe(false);
    world.remove.land(undefined);
    await covered.waited;
    // The name is deleted right away and again once the create settles.
    expect(world.removals()).toBe(2);
  }

  it("sprites keeps the raced cleanup pending through both deletes (run)", async () => {
    const { world } = spritesLateCreateWorld();
    await expectSpritesCoveredLateCreate(world, "run");
  });

  it("sprites keeps the raced cleanup pending through both deletes (session)", async () => {
    const { world } = spritesLateCreateWorld();
    await expectSpritesCoveredLateCreate(world, "session");
  });

  it("sprites registers the cleanup with a tracker", async () => {
    const { world } = spritesLateCreateWorld();
    const tracked: TrackedCleanup[] = [];
    const controller = new AbortController();
    const pending = startRacedCreate(
      "sprites",
      "Fly Sprites",
      world.adapter,
      "run",
      {
        ...RUN_SPEC,
        trackPendingCleanup: (report, meta) => {
          tracked.push({ report, meta });
        },
      },
      world.creds,
      controller.signal,
      () => {},
    );
    await world.create.inFlight;
    controller.abort();
    await rejectionOf(pending, "sprites tracked");
    expect(tracked).toHaveLength(1);
    world.create.land(world.resource());
    world.remove.land(undefined);
    const report = await tracked[0].report;
    expect(report).toMatchObject({
      status: "settled",
      found: 1,
      deleted: 1,
    });
    expect(await tracked[0].meta?.followUp).toBe("settled");
    expect(world.removals()).toBe(2);
  });

  it("sprites reports a failed late delete as incomplete with a tracker", async () => {
    const { world, createdName } = spritesLateCreateWorld();
    const tracked: TrackedCleanup[] = [];
    const controller = new AbortController();
    const pending = startRacedCreate(
      "sprites",
      "Fly Sprites",
      world.adapter,
      "run",
      {
        ...RUN_SPEC,
        trackPendingCleanup: (report, meta) => {
          tracked.push({ report, meta });
        },
      },
      world.creds,
      controller.signal,
      () => {},
    );
    await world.create.inFlight;
    controller.abort();
    await rejectionOf(pending, "sprites failed delete");
    expect(tracked).toHaveLength(1);
    world.create.land(world.resource());
    world.remove.fail(new Error("vendor delete failed"));
    const report = await tracked[0].report;
    expect(report).toMatchObject({
      status: "incomplete",
      reason: "failed",
      found: 1,
      deleted: 0,
    });
    expect(report.failures[0]).toMatchObject({
      phase: "delete",
      target: createdName(),
    });
    expect(await tracked[0].meta?.followUp).toBe("unconfirmed");
  });

  it("sprites settles with nothing found when a late create was refused", async () => {
    const { world, refuseCreate } = spritesLateCreateWorld();
    const tracked: TrackedCleanup[] = [];
    const controller = new AbortController();
    const pending = startRacedCreate(
      "sprites",
      "Fly Sprites",
      world.adapter,
      "run",
      {
        ...RUN_SPEC,
        trackPendingCleanup: (report, meta) => {
          tracked.push({ report, meta });
        },
      },
      world.creds,
      controller.signal,
      () => {},
    );
    await world.create.inFlight;
    controller.abort();
    await rejectionOf(pending, "sprites refused");
    expect(tracked).toHaveLength(1);
    // The API answers the create with a 422 refusal: nothing was made.
    refuseCreate();
    world.create.land(world.resource());
    world.remove.land(undefined);
    const report = await tracked[0].report;
    expect(report).toMatchObject({
      status: "settled",
      found: 0,
      deleted: 0,
    });
    // Only the immediate just-in-case delete ran; nothing was created.
    expect(world.removals()).toBe(1);
    await tracked[0].meta?.followUp;
  });
});

describe("Archil late-create cleanup tracking", () => {
  function archilLateCreateWorld() {
    const create = gatedCall<ArchilSandboxLike>();
    const remove = gatedCall<void>();
    let removals = 0;
    let requestedName = "kubik-archil-late";
    const sandbox = (): ArchilSandboxLike => ({
      id: "sbx-archil-late",
      name: requestedName,
      status: "running",
      files: {
        uploadFile: async () => {},
        downloadFile: async () => {},
      },
      run: async () => {
        throw new Error("no run in the cleanup world");
      },
      setTimeout: async () => sandbox(),
      exposePort: async () => "3000-sandboxroute.archil.app",
      unexposePort: async () => {},
      delete: () => {
        removals += 1;
        return remove.call();
      },
    });
    const client: ArchilClientLike = {
      sandboxes: {
        create: (request) => {
          requestedName = request.name;
          return create.call();
        },
        list: async () => [],
        get: async () => sandbox(),
      },
    };
    const world: LateCreateWorld = {
      adapter: createArchilAdapter(
        async () => client,
        {},
        async () => json({}),
      ),
      creds: {
        archilApiKey: "archil-test-key",
        archilRegion: "aws-us-east-1",
      },
      create,
      remove,
      resource: sandbox,
      removals: () => removals,
      closes: () => 0,
    };
    return { world };
  }

  it("archil keeps the raced cleanup pending through the late delete (run)", async () => {
    await expectCoveredLateCreate(
      archilLateCreateWorld().world,
      "archil",
      "Archil",
      "run",
    );
  });

  it("archil keeps the raced cleanup pending through the late delete (session)", async () => {
    await expectCoveredLateCreate(
      archilLateCreateWorld().world,
      "archil",
      "Archil",
      "session",
    );
  });

  it("archil registers the cleanup with a tracker", async () => {
    const { world } = archilLateCreateWorld();
    const tracked: TrackedCleanup[] = [];
    const controller = new AbortController();
    const pending = startRacedCreate(
      "archil",
      "Archil",
      world.adapter,
      "run",
      {
        ...RUN_SPEC,
        trackPendingCleanup: (report, meta) => {
          tracked.push({ report, meta });
        },
      },
      world.creds,
      controller.signal,
      () => {},
    );
    await world.create.inFlight;
    controller.abort();
    await rejectionOf(pending, "archil tracked");
    expect(tracked).toHaveLength(1);
    world.create.land(world.resource());
    world.remove.land(undefined);
    const report = await tracked[0].report;
    expect(report).toMatchObject({
      status: "settled",
      found: 1,
      deleted: 1,
    });
    expect(await tracked[0].meta?.followUp).toBe("settled");
    expect(world.removals()).toBe(1);
  });

  it("archil reports a failed late delete as incomplete with a tracker", async () => {
    const { world } = archilLateCreateWorld();
    const tracked: TrackedCleanup[] = [];
    const controller = new AbortController();
    const pending = startRacedCreate(
      "archil",
      "Archil",
      world.adapter,
      "run",
      {
        ...RUN_SPEC,
        trackPendingCleanup: (report, meta) => {
          tracked.push({ report, meta });
        },
      },
      world.creds,
      controller.signal,
      () => {},
    );
    await world.create.inFlight;
    controller.abort();
    await rejectionOf(pending, "archil failed delete");
    expect(tracked).toHaveLength(1);
    world.create.land(world.resource());
    world.remove.fail(new Error("vendor delete failed"));
    const report = await tracked[0].report;
    expect(report).toMatchObject({
      status: "incomplete",
      reason: "failed",
      found: 1,
      deleted: 0,
    });
    expect(report.failures[0]).toMatchObject({
      phase: "delete",
      target: "sbx-archil-late",
    });
    expect(await tracked[0].meta?.followUp).toBe("unconfirmed");
  });

  it("archil reports a delete that fails after the budget through the final report", async () => {
    const { world } = archilLateCreateWorld();
    const tracked: TrackedCleanup[] = [];
    const controller = new AbortController();
    const pending = startRacedCreate(
      "archil",
      "Archil",
      world.adapter,
      "run",
      {
        ...RUN_SPEC,
        trackPendingCleanup: (report, meta) => {
          tracked.push({ report, meta });
        },
      },
      world.creds,
      controller.signal,
      () => {},
    );
    await world.create.inFlight;
    vi.useFakeTimers();
    try {
      controller.abort();
      await rejectionOf(pending, "archil after-budget delete");
      // The budget report settles while the create is still pending.
      await vi.advanceTimersByTimeAsync(60_000);
      await expect(tracked[0].report).resolves.toMatchObject({
        status: "incomplete",
        reason: "budget",
      });
      // The create lands late; its delete fails.
      world.create.land(world.resource());
      await world.remove.inFlight;
      world.remove.fail(new Error("vendor delete failed"));
      await vi.advanceTimersByTimeAsync(0);
      const final = await tracked[0].meta!.finalReport!;
      expect(final).toMatchObject({
        status: "incomplete",
        reason: "failed",
        found: 1,
        deleted: 0,
      });
      expect(final.failures[0]).toMatchObject({
        phase: "delete",
        target: "sbx-archil-late",
      });
      expect(await tracked[0].meta!.followUp).toBe("unconfirmed");
      expect(world.removals()).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("archil settles a late create failure through its lookup", async () => {
    const { world } = archilLateCreateWorld();
    const tracked: TrackedCleanup[] = [];
    const controller = new AbortController();
    const pending = startRacedCreate(
      "archil",
      "Archil",
      world.adapter,
      "run",
      {
        ...RUN_SPEC,
        trackPendingCleanup: (report, meta) => {
          tracked.push({ report, meta });
        },
      },
      world.creds,
      controller.signal,
      () => {},
    );
    await world.create.inFlight;
    controller.abort();
    await rejectionOf(pending, "archil late failure");
    expect(tracked).toHaveLength(1);
    world.create.fail(new Error("vendor create failed"));
    const report = await tracked[0].report;
    expect(report).toMatchObject({
      status: "settled",
      found: 0,
      deleted: 0,
    });
    expect(world.removals()).toBe(0);
    await tracked[0].meta?.followUp;
  });
});

describe("Already-aborted create signals", () => {
  it.each([
    ["luxor", () => luxorLateCreateWorld().world],
    ["boxd", () => boxdLateCreateWorld().world],
  ] as const)(
    "%s closes the client and sends nothing when the caller is already aborted",
    async (providerId, makeWorld) => {
      const world = makeWorld();
      const controller = new AbortController();
      controller.abort();
      const outcome = world.adapter
        .create({ ...RUN_SPEC, signal: controller.signal }, world.creds)
        .catch((error: unknown) => error);
      const error = (await outcome) as ProviderAdapterError;
      // The outcome settled first, so nothing that would still reach the
      // create can hide behind the wait: flush the queued work, then read
      // the gate's own invocation count.
      await drain();
      expect(
        world.create.calls(),
        `${providerId}: the create request was sent`,
      ).toBe(0);
      expect(error.status).toBe(499);
      expect(world.closes()).toBe(1);
      expect(world.removals()).toBe(0);
    },
  );

  it.each([
    ["boxd session", () => boxdLateCreateWorld().world],
    ["luxor session", () => luxorLateCreateWorld().world],
  ] as const)(
    "%s closes the client and sends nothing on an already-aborted session create",
    async (label, makeWorld) => {
      const world = makeWorld();
      const controller = new AbortController();
      controller.abort();
      const outcome = world.adapter.createSessionSandbox!(
        { ...SESSION_SPEC, signal: controller.signal },
        world.creds,
      ).catch((error: unknown) => error);
      const error = (await outcome) as ProviderAdapterError;
      await drain();
      expect(
        world.create.calls(),
        `${label}: the create request was sent`,
      ).toBe(0);
      expect(error.status).toBe(499);
      expect(world.closes()).toBe(1);
      expect(world.removals()).toBe(0);
    },
  );

  it.each([
    ["vercel", () => vercelLateCreateWorld().world],
    ["modal", () => modalLateCreateWorld().world],
  ] as const)(
    "%s sends nothing when the caller is already aborted",
    async (providerId, makeWorld) => {
      const world = makeWorld();
      const controller = new AbortController();
      controller.abort();
      const outcome = world.adapter
        .create({ ...RUN_SPEC, signal: controller.signal }, world.creds)
        .catch((error: unknown) => error);
      const error = (await outcome) as ProviderAdapterError;
      await drain();
      expect(
        world.create.calls(),
        `${providerId}: the create request was sent`,
      ).toBe(0);
      expect(error.status).toBe(499);
      expect(world.removals()).toBe(0);
      if (providerId === "modal") {
        expect(world.closes()).toBe(1);
      }
    },
  );
});
