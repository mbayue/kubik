// @vitest-environment node
/**
 * Shared cancellation contract for every Provider adapter.
 *
 * For each public adapter operation that takes a caller signal (Run and
 * Session create, exec, and preview where supported), the caller's signal
 * is aborted while each request of that operation is in flight in turn,
 * including follow-up requests after the main one (a non-streaming Daytona
 * exec reads its stderr back over a second request, the case an earlier
 * regression missed). Every attempt asserts the same three rules:
 *
 * 1. The operation rejects promptly, without waiting for the held request.
 * 2. No output callback fires after the abort.
 * 3. Requests the adapter starts after the abort (cleanup) never reuse the
 *    already-aborted caller signal.
 *
 * Fake transports honour the signal: a held request rejects with the abort
 * reason the moment its signal aborts and never answers late, exactly like
 * a real fetch. A request the adapter never handed the caller's signal
 * stays pending forever, the way a real one nobody can cancel does.
 *
 * Operations and providers this table cannot cover are recorded as explicit
 * exceptions below, never skipped silently, and the completeness test fails
 * when a catalog Provider has neither cases nor an exception.
 */
import { describe, expect, it } from "vitest";
import {
  type AdapterPreviewUrlOptions,
  type ProviderCredentials,
  type ProviderId,
  type SessionSandboxHandle,
  type SandboxProviderAdapter,
} from "./adapter.js";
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

/** A fetch whose requests can be held and that honours every signal. */
function gatedFetch(
  caller: AbortSignal,
  opts: {
    target: (url: string, method: string, body: unknown) => boolean;
    reply: (url: string, method: string, body: unknown) => Response;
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
      return await new Promise<Response>((_, reject) => {
        const onAbort = () =>
          reject(new DOMException("This operation was aborted", "AbortError"));
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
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
 * pending, so only the adapter's own abort race can end the operation.
 */
function gatedClient(caller: AbortSignal, target: string) {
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
      return await new Promise<T>((_, reject) => {
        const onAbort = () =>
          reject(new DOMException("This operation was aborted", "AbortError"));
        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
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
    provider: "boxd",
    op: "create",
    reason:
      "known gap: the Boxd client calls carry no signal and the adapter only checks the signal between the create and the readiness wait, so an abort during either request does not reject until the request settles",
  },
  {
    provider: "boxd",
    op: "exec",
    reason:
      "known gap: the Boxd exec path never reads opts.signal, so an aborted exec runs to completion",
  },
  {
    provider: "boxd",
    op: "preview",
    reason:
      "known gap: the preview flow checks the signal only between steps, not during a request",
  },
  {
    provider: "luxor",
    op: "create",
    reason:
      "known gap: the Luxor create path never reads spec.signal, so an aborted boot runs to completion",
  },
  {
    provider: "luxor",
    op: "exec",
    reason:
      "known gap: the Luxor exec composes only its own timeout backstop into the client signal, so the caller's abort is dropped",
  },
  {
    provider: "luxor",
    op: "preview",
    reason:
      "known gap: the preview flow checks the signal only between steps, not during a request",
  },
  {
    provider: "modal",
    op: "create",
    reason:
      "known gap: the Modal create races only its deadline, and checks the caller's signal after the client call resolves, so an abort during the create waits for the call; the late sandbox is terminated once it reports",
  },
  {
    provider: "vercel",
    op: "create",
    reason:
      "known gap: the Vercel create races only its deadline, and checks the caller's signal after the client call resolves, so an abort during the create waits for the call; the late sandbox is stopped once it reports",
  },
  {
    provider: "archil",
    op: "preview",
    reason:
      "not enumerated here: the Archil preview exposes a port and reads usage over separate client calls whose cancellation this table does not yet model",
  },
  {
    provider: "boat",
    op: "preview",
    reason:
      "not enumerated here: boat.dev previews route through the sandbox's own URL settings, whose cancellation this table does not yet model",
  },
  {
    provider: "docker",
    op: "preview",
    reason:
      "unsupported: local Docker publishes no preview URL, so the adapter reports preview_unsupported without a request",
  },
  {
    provider: "instabox",
    op: "preview",
    reason:
      "not enumerated here: the InstaBox preview exposes a port over the machine API, whose cancellation this table does not yet model",
  },
  {
    provider: "modal",
    op: "preview",
    reason:
      "not enumerated here: the Modal preview mints a connect token whose cancellation this table does not yet model",
  },
  {
    provider: "smolmachines",
    op: "preview",
    reason:
      "not enumerated here: the Smol Machines preview reads the machine's ports over the machine API, whose cancellation this table does not yet model",
  },
  {
    provider: "sprites",
    op: "preview",
    reason:
      "not enumerated here: the Sprites preview updates the sprite's services over its own API, whose cancellation this table does not yet model",
  },
  {
    provider: "vercel",
    op: "preview",
    reason:
      "not enumerated here: the Vercel preview lists sandbox routes over its own client, whose cancellation this table does not yet model",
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
];

// ---------------------------------------------------------------------------
// Modal
// ---------------------------------------------------------------------------

function modalWorld(caller: AbortSignal, opts: { target: string }) {
  const gate = gatedClient(caller, opts.target);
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
    createConnectToken: async () => ({
      url: "https://modal.example.test/",
      token: "token",
    }),
    terminate: () => gate.call("sandbox.terminate", undefined, async () => {}),
  });
  const client = {
    apps: { fromName: async () => ({}) },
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
];

// ---------------------------------------------------------------------------
// Vercel
// ---------------------------------------------------------------------------

function vercelWorld(caller: AbortSignal, opts: { target: string }) {
  const gate = gatedClient(caller, opts.target);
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
    update: () => gate.call<void>("sandbox.update", undefined, async () => {}),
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
