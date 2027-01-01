// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { expectSameBytes } from "../testHelpers.js";
import {
  ProviderAdapterError,
  type SessionSandboxHandle,
  type SizeTableEntry,
} from "./adapter.js";
import { validateProviderAdapterContract } from "./catalog.js";
import { createTarGz, extractTarGz } from "./archive.js";
import {
  assertSpritesImageRef,
  buildSpriteName,
  buildSpritesDetachedPollScript,
  clampSpritesExecSeconds,
  classifySpritesError,
  createSpritesAdapter,
  isSpritesSandboxGone,
  parseSpritesDetachedPollOutput,
  spritesIdleTimeoutMs,
  spritesKeepAwakeDurationMs,
  spritesSettledUsageEndMs,
  spritesUsageFromResponse,
  SPRITES_API_VERSION,
  SPRITES_DESCRIPTOR,
  SPRITES_FS_WRITE_MAX_BYTES,
  SPRITES_MAX_PREVIEW_PORTS,
  SPRITES_MAX_STREAM_LINE_BYTES,
  type SpritesFetch,
} from "./sprites.js";

const ENV_TOKEN = "sprites_env_token_0123456789";
const BYOK_TOKEN = "sprites_byok_token_0123456789";
const CREDS = { spritesToken: BYOK_TOKEN };

interface FakeResult {
  status?: number;
  body?: unknown;
  text?: string;
  contentType?: string;
}

interface ExecReply {
  stdout?: Uint8Array | string;
  stderr?: Uint8Array | string;
  exitCode?: number;
  /** Raw events sent instead of the ones built from `stdout`, `stderr` and `exitCode`. */
  events?: Array<Record<string, unknown>>;
  /** Keeps the stream open until the request is aborted. */
  hold?: boolean;
  /** Longest stdout run carried by one event. */
  splitBytes?: number;
}

interface CapturedRequest {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: string | Uint8Array | FormData | undefined;
  json: unknown;
  redirect: "error" | "follow" | "manual" | undefined;
  signal: AbortSignal | undefined;
}

interface FakeHandlers {
  create: (body: Record<string, unknown>) => FakeResult | Promise<FakeResult>;
  del: (name: string) => FakeResult | Promise<FakeResult>;
  get: (name: string) => FakeResult;
  update: (name: string, body: Record<string, unknown>) => FakeResult;
  exec: (
    name: string,
    body: Record<string, unknown>,
  ) => ExecReply | Promise<ExecReply>;
  fsWrite: (name: string, path: string, bytes: Uint8Array) => FakeResult;
  keepAwake: (name: string, body: Record<string, unknown>) => FakeResult;
  keepAwakeLease: (name: string) => FakeResult;
  service: (
    name: string,
    service: string,
    body: Record<string, unknown>,
  ) => FakeResult | Promise<FakeResult>;
  usage: (name: string, query: URLSearchParams) => FakeResult;
}

const encoder = new TextEncoder();

function toBytes(value: Uint8Array | string): Uint8Array {
  return typeof value === "string" ? encoder.encode(value) : value;
}

function base64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

function execLines(reply: ExecReply, stream: boolean): string {
  if (reply.events) {
    return reply.events.map((event) => JSON.stringify(event)).join("\n") + "\n";
  }
  const events: Array<Record<string, unknown>> = [
    { type: "exec_status", accepted: "exec", status: "running" },
  ];
  if (stream) {
    for (const [type, output] of [
      ["stdout", reply.stdout ?? ""],
      ["stderr", reply.stderr ?? ""],
    ] as const) {
      const bytes = toBytes(output);
      const step = reply.splitBytes ?? Number.POSITIVE_INFINITY;
      for (let offset = 0; offset < bytes.byteLength; offset += step) {
        events.push({
          type,
          data: base64(bytes.subarray(offset, offset + step)),
          encoding: "base64",
        });
      }
    }
  }
  events.push({
    type: "exec",
    exit_status: reply.exitCode ?? 0,
    stdout: "",
    stderr: "",
    truncated: false,
  });
  return events.map((event) => JSON.stringify(event)).join("\n") + "\n";
}

function toResponse(result: FakeResult): Response {
  const status = result.status ?? 200;
  if (status === 204) return new Response(null, { status });
  return new Response(result.text ?? JSON.stringify(result.body ?? {}), {
    status,
    headers: {
      "content-type": result.contentType ?? "application/json",
    },
  });
}

function makeFakeSpritesApi() {
  const requests: CapturedRequest[] = [];
  const sprites = new Map<string, Record<string, unknown>>();
  const handlers: FakeHandlers = {
    create: (body) => {
      const name = String(body.name);
      sprites.set(name, body);
      return {
        status: 201,
        body: { id: `id-${name}`, name, status: "running" },
      };
    },
    del: (name) => {
      sprites.delete(name);
      return { status: 204 };
    },
    get: (name) => ({ body: { name, status: "running" } }),
    update: (_name, body) => {
      const services = (body.url_settings as Record<string, unknown>)
        .services as Record<string, { auth: string }> | undefined;
      return {
        body: {
          name: _name,
          status: "running",
          url_settings: body.url_settings,
          services: Object.fromEntries(
            Object.keys(services ?? {}).map((service) => [
              service,
              {
                endpoint: {
                  port: Number(service.replace("kubik-", "")),
                  protocol: "http",
                },
                exposure: "public",
                public_url: `https://${service}--sprite--default--org.sprites.app/`,
              },
            ]),
          ),
        },
      };
    },
    exec: () => ({ exitCode: 0 }),
    fsWrite: (_name, path, bytes) => ({
      body: { size: bytes.byteLength, mode: "0644", path },
    }),
    keepAwake: () => ({
      body: {
        auto_idle: true,
        idle_timeout_ms: 600_000,
        keep_awake_until_ms: Date.now() + 3_600_000,
        max_keep_awake_ms: 3_600_000,
      },
    }),
    keepAwakeLease: () => ({ body: {} }),
    service: () => ({
      contentType: "application/x-ndjson",
      text: `${JSON.stringify({ type: "sprite", name: "sprite", status: "running" })}\n`,
    }),
    usage: () => ({ body: { partial: true, usage: [] } }),
  };

  const fetchImpl: SpritesFetch = async (input, init) => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    const bodyText = typeof init?.body === "string" ? init.body : undefined;
    requests.push({
      method,
      path: url.pathname,
      query: url.searchParams,
      headers: init?.headers ?? {},
      body: init?.body,
      json: bodyText === undefined ? undefined : JSON.parse(bodyText),
      redirect: init?.redirect,
      signal: init?.signal,
    });
    const spriteMatch = /^\/v1\/sprites\/([^/]+)(\/.*)?$/.exec(url.pathname);
    const name = spriteMatch ? decodeURIComponent(spriteMatch[1]) : "";
    const rest = spriteMatch?.[2] ?? "";

    if (url.pathname === "/v1/sprites" && method === "POST") {
      return toResponse(
        await handlers.create(
          (bodyText ? JSON.parse(bodyText) : {}) as Record<string, unknown>,
        ),
      );
    }
    if (!spriteMatch) {
      const usageMatch = /^\/v1\/usage\/([^/]+)$/.exec(url.pathname);
      if (usageMatch && method === "GET") {
        return toResponse(
          handlers.usage(decodeURIComponent(usageMatch[1]), url.searchParams),
        );
      }
      throw new Error(`unexpected request ${method} ${url.pathname}`);
    }
    if (rest === "" && method === "DELETE") {
      return toResponse(await handlers.del(name));
    }
    if (rest === "" && method === "GET") {
      return toResponse(handlers.get(name));
    }
    if (rest === "" && method === "PUT") {
      return toResponse(
        handlers.update(
          name,
          (bodyText ? JSON.parse(bodyText) : {}) as Record<string, unknown>,
        ),
      );
    }
    if (rest === "/exec" && method === "POST") {
      const body = (bodyText ? JSON.parse(bodyText) : {}) as Record<
        string,
        unknown
      >;
      const reply = await handlers.exec(name, body);
      const lines = execLines(reply, body.stream !== false);
      if (!reply.hold) {
        return new Response(lines, {
          status: 200,
          headers: { "content-type": "application/x-ndjson" },
        });
      }
      const signal = init?.signal;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode(lines));
          signal?.addEventListener(
            "abort",
            () => {
              controller.error(
                new DOMException("This operation was aborted", "AbortError"),
              );
            },
            { once: true },
          );
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "application/x-ndjson" },
      });
    }
    const bodyJson = (bodyText ? JSON.parse(bodyText) : {}) as Record<
      string,
      unknown
    >;
    if (rest === "/fs/write" && method === "PUT") {
      return toResponse(
        handlers.fsWrite(
          name,
          url.searchParams.get("path") ?? "",
          init?.body as Uint8Array,
        ),
      );
    }
    if (rest === "/keep-awake" && method === "GET") {
      return toResponse(handlers.keepAwakeLease(name));
    }
    if (rest === "/keep-awake" && method === "POST") {
      return toResponse(handlers.keepAwake(name, bodyJson));
    }
    const serviceMatch = /^\/services\/([^/]+)$/.exec(rest);
    if (serviceMatch && method === "PUT") {
      return toResponse(
        await handlers.service(
          name,
          decodeURIComponent(serviceMatch[1]),
          bodyJson,
        ),
      );
    }
    throw new Error(`unexpected request ${method} ${url.pathname}`);
  };

  return { fetchImpl, requests, handlers, sprites };
}

type FakeApi = ReturnType<typeof makeFakeSpritesApi>;

const ENV = { SPRITES_TOKEN: ENV_TOKEN };

function makeAdapter(api: FakeApi) {
  return createSpritesAdapter(api.fetchImpl, ENV);
}

/** Requests of one kind, in order. */
function requestsWhere(
  api: FakeApi,
  test: (request: CapturedRequest) => boolean,
): CapturedRequest[] {
  return api.requests.filter(test);
}

/** True when the request is a sprite update that publishes the service. */
function publishesService(request: CapturedRequest, service: string): boolean {
  if (request.method !== "PUT" || request.path !== "/v1/sprites/sprite-test") {
    return false;
  }
  const urlSettings = (
    request.json as { url_settings?: { services?: Record<string, unknown> } }
  ).url_settings;
  return Object.hasOwn(urlSettings?.services ?? {}, service);
}

const execRequests = (api: FakeApi) =>
  requestsWhere(api, (request) => request.path.endsWith("/exec"));

const execCommands = (api: FakeApi) =>
  execRequests(api).map(
    (request) => (request.json as { command?: string }).command ?? "",
  );

function defer(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

function commandOf(body: Record<string, unknown>): string {
  return typeof body.command === "string" ? body.command : "";
}

type Guest = ReturnType<typeof makeGuest>;

/** Lets the fake's `fs/write` land its bytes in the guest filesystem the exec emulator reads. */
function installFileSystem(
  api: FakeApi,
  files: Map<string, Uint8Array>,
): Guest {
  const write = api.handlers.fsWrite;
  api.handlers.fsWrite = (name, path, bytes) => {
    files.set(path, bytes);
    return write(name, path, bytes);
  };
  return makeGuest(files);
}

/** Answers commands matching `test` with `reply` and leaves the rest to the guest emulator. */
function overrideGuest(
  guest: Guest,
  test: (command: string) => boolean,
  reply: ExecReply,
): FakeHandlers["exec"] {
  return (_name, body) => (test(commandOf(body)) ? reply : guest(_name, body));
}

/**
 * Interprets the guest commands the adapter issues for file transfers against
 * an in-memory filesystem, standing in for the Sprite's shell.
 */
function makeGuest(files: Map<string, Uint8Array>) {
  return (_name: string, body: Record<string, unknown>): ExecReply => {
    const command = commandOf(body);
    const quoted = (marker: string): string | undefined =>
      new RegExp(`(?:^|\\n)${marker}='([^']+)'`, "m").exec(command)?.[1];
    const sizeProbe = /if \[ ! -e '([^']+)' \]/.exec(command);
    if (sizeProbe) {
      const file = files.get(sizeProbe[1]);
      if (!file) return { stdout: "MISSING\n" };
      return { stdout: `${file.byteLength}\n` };
    }
    const slice = /^tail -c \+(\d+) '([^']+)' \| head -c (\d+) \| base64/.exec(
      command,
    );
    if (slice) {
      const file = files.get(slice[2]);
      if (!file) return { exitCode: 1, stderr: "tail: cannot open" };
      const start = Number(slice[1]) - 1;
      const bytes = file.subarray(start, start + Number(slice[3]));
      return { stdout: `${base64(bytes)}\n` };
    }
    const uploadStage = /^mkdir -p -m 700 '([^']+)'$/.exec(command);
    if (uploadStage) return { exitCode: 0 };
    const concatTarget = quoted("t");
    const concatStage = quoted("d");
    if (concatTarget && concatStage && command.includes(`mv -f "$tmp" "$t"`)) {
      const parts = [...files.entries()]
        .filter(([path]) => path.startsWith(`${concatStage}/part.`))
        .sort(([left], [right]) => (left < right ? -1 : 1));
      let total = 0;
      for (const [, bytes] of parts) total += bytes.byteLength;
      const joined = new Uint8Array(total);
      let offset = 0;
      for (const [, bytes] of parts) {
        joined.set(bytes, offset);
        offset += bytes.byteLength;
      }
      files.set(concatTarget, joined);
      for (const [path] of parts) files.delete(path);
      return { exitCode: 0 };
    }
    const remove = /^(?:rm -f|rm -rf) '([^']+)'$/.exec(command);
    if (remove) {
      for (const path of files.keys()) {
        if (path === remove[1] || path.startsWith(`${remove[1]}/`))
          files.delete(path);
      }
      return { exitCode: 0 };
    }
    const pack =
      /^tar -czf '([^']+)' -C '([^']+)' \. && wc -c < '([^']+)'$/.exec(command);
    if (pack) {
      const bytes = files.get(pack[1]);
      if (!bytes) return { exitCode: 2, stderr: "tar: cannot open" };
      return { stdout: `${bytes.byteLength}\n` };
    }
    const unpack =
      /^mkdir -p '([^']+)' && tar -xzf '([^']+)' -C '([^']+)'$/.exec(command);
    if (unpack) {
      files.set(
        `${unpack[1]}/unpacked.bin`,
        files.get(unpack[2]) ?? new Uint8Array(0),
      );
      return { exitCode: 0 };
    }
    const bootId = command.startsWith("cat /proc/sys/kernel/random/boot_id");
    if (bootId) return { stdout: "boot-1\n" };
    if (command.includes('echo "OUT $osz $ob64"')) {
      return { stdout: "STATUS running\nOUT 0 \nERR 0 \n" };
    }
    if (command.includes("setsid -f bash")) return { stdout: "4242\n" };
    return { exitCode: 0 };
  };
}

function bytesOf(text: string): Uint8Array {
  return encoder.encode(text);
}

function patternBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) bytes[index] = index % 251;
  return bytes;
}

async function connectedHandle(api: FakeApi): Promise<SessionSandboxHandle> {
  return await makeAdapter(api).connectSessionSandbox!("sprite-test", CREDS);
}

afterEach(() => {
  vi.useRealTimers();
});

describe("Fly Sprites adapter contract and credentials", () => {
  it("matches its catalog entry and builds a conforming Session handle", async () => {
    const api = makeFakeSpritesApi();
    const adapter = makeAdapter(api);
    const handle = await connectedHandle(api);
    expect(() =>
      validateProviderAdapterContract(adapter, handle),
    ).not.toThrow();
    expect(SPRITES_DESCRIPTOR.imageKind).toBe("oci");
    expect(Object.keys(SPRITES_DESCRIPTOR.sizeTable.sizes)).toEqual([
      "small",
      "medium",
      "large",
      "xlarge",
    ]);
    expect(SPRITES_DESCRIPTOR.pricing).toMatchObject({
      vcpuHourUsd: 0.0385,
      gbHourUsd: 0.021875,
      hourlyUsd: 0.08225,
    });
  });

  it("reads the token from caller credentials first and never from the environment for BYOK-only callers", () => {
    const api = makeFakeSpritesApi();
    const adapter = makeAdapter(api);
    expect(adapter.configured()).toBe(true);
    expect(adapter.configured({ spritesToken: ` ${BYOK_TOKEN} ` })).toBe(true);
    expect(adapter.configured({ byokOnly: true })).toBe(false);
    expect(
      adapter.configured({ byokOnly: true, spritesToken: BYOK_TOKEN }),
    ).toBe(true);
    expect(
      createSpritesAdapter(api.fetchImpl, { SPRITES_TOKEN: "  " }).configured(),
    ).toBe(false);
  });

  it("sends the pinned API version and the caller's own token on every request", async () => {
    const api = makeFakeSpritesApi();
    const handle = await makeAdapter(api).create(
      { runId: "run-headers", attemptNumber: 1, timeoutSeconds: 30 },
      CREDS,
    );
    await handle.exec("true", { timeoutSeconds: 5 });
    await handle.kill();
    expect(api.requests.length).toBeGreaterThan(0);
    for (const request of api.requests) {
      expect(request.headers.Authorization).toBe(`Bearer ${BYOK_TOKEN}`);
      expect(request.headers["Sprites-Api-Version"]).toBe(SPRITES_API_VERSION);
      expect(request.headers.Authorization).not.toContain(ENV_TOKEN);
    }
  });

  it("scrubs the caller's token from an error body that echoes it back", async () => {
    const api = makeFakeSpritesApi();
    api.handlers.get = () => ({
      status: 401,
      body: { error: `token ${BYOK_TOKEN} was rejected` },
    });
    const echoed: unknown = await makeAdapter(api).connectSessionSandbox!(
      "sprite-x",
      CREDS,
    ).catch((caught: unknown) => caught);
    expect(echoed).toMatchObject({
      providerId: "sprites",
      failureClass: "setup",
      status: 401,
      message: "token [REDACTED] was rejected",
    });
    expect(
      `${(echoed as Error).message}\n${(echoed as Error).stack}`,
    ).not.toContain(BYOK_TOKEN);
  });

  it("scrubs the caller's token from the error a connection threw", async () => {
    const thrown = [
      () => new TypeError(`connect failed for ${BYOK_TOKEN}`),
      () =>
        new TypeError("fetch failed", {
          cause: { code: `ECONNREFUSED for ${BYOK_TOKEN}` },
        }),
    ];
    const expected = [
      "Sprites request failed (connect failed for [REDACTED])",
      "Sprites request failed (ECONNREFUSED for [REDACTED])",
    ];
    for (let index = 0; index < thrown.length; index += 1) {
      const failing: SpritesFetch = async () => {
        throw thrown[index]();
      };
      const dropped: unknown = await createSpritesAdapter(failing, ENV)
        .connectSessionSandbox!("sprite-x", CREDS).catch(
        (caught: unknown) => caught,
      );
      expect(dropped).toMatchObject({
        providerId: "sprites",
        failureClass: "infra",
        status: 502,
        message: expected[index],
      });
      expect(
        `${(dropped as Error).message}\n${(dropped as Error).stack}`,
      ).not.toContain(BYOK_TOKEN);
    }
  });

  it("refuses to work without credentials", async () => {
    const adapter = createSpritesAdapter(makeFakeSpritesApi().fetchImpl, {});
    const run = { runId: "run-nocreds", attemptNumber: 1, timeoutSeconds: 30 };
    const session = {
      sessionId: "session-nocreds",
      attemptNumber: 1,
      ttlSeconds: 60,
      maxTtlSeconds: 60,
    };
    for (const call of [
      () => adapter.create(run),
      () => adapter.killByRef("sprite-x"),
      () => adapter.createSessionSandbox!(session),
      () => adapter.connectSessionSandbox!("sprite-x"),
    ]) {
      await expect(call()).rejects.toMatchObject({
        providerId: "sprites",
        failureClass: "setup",
        status: 401,
      });
    }
    expect(await adapter.getUsageByRef!("sprite-x")).toBeNull();
  });
});

describe("Fly Sprites runs", () => {
  it("creates a pinned small Sprite, runs a wrapped command and deletes it", async () => {
    const api = makeFakeSpritesApi();
    api.handlers.exec = () => ({
      stdout: "hello\n",
      stderr: "warn\n",
      exitCode: 3,
    });
    const handle = await makeAdapter(api).create(
      { runId: "jd7abc123456", attemptNumber: 2, timeoutSeconds: 30 },
      CREDS,
    );
    const create = api.requests[0];
    expect(create.method).toBe("POST");
    expect(create.path).toBe("/v1/sprites");
    expect(create.headers["Content-Type"]).toBe("application/json");
    const body = create.json as Record<string, unknown>;
    expect(body.name).toMatch(/^kubik-run-[a-z0-9]{8}-2-[a-z0-9]{8}$/);
    expect(body.name).toBe(handle.nativeId);
    expect(body.labels).toEqual(["kubik-run=jd7abc123456", "kubik-attempt=2"]);
    expect(body.config).toEqual({
      max_cpus: 1,
      max_ram_gb: 2,
      ephemeral_disk: true,
      idle_timeout_ms: 90_000,
    });

    const seen: string[] = [];
    const result = await handle.exec("echo hello", {
      timeoutSeconds: 30,
      onStdout: (chunk) => seen.push(`out:${chunk}`),
      onStderr: (chunk) => seen.push(`err:${chunk}`),
    });
    expect(result).toMatchObject({
      exitCode: 3,
      stdout: "hello\n",
      stderr: "warn\n",
    });
    expect(result.durationMs).toBeGreaterThan(0);
    expect(seen).toEqual(["out:hello\n", "err:warn\n"]);
    const exec = execRequests(api)[0];
    expect(exec.path).toBe(`/v1/sprites/${handle.nativeId}/exec`);
    const execBody = exec.json as Record<string, unknown>;
    expect(execBody).toMatchObject({
      timeout_ms: 30_000,
      output_encoding: "base64",
    });
    expect(execBody).not.toHaveProperty("dir");
    expect(execBody.command).toContain("__kubik_pgid_file");
    expect(execBody.command).toContain("setsid --wait");
    expect(execBody.command).toContain("echo hello");

    await handle.kill();
    await handle.kill();
    const deletes = requestsWhere(
      api,
      (request) => request.method === "DELETE",
    );
    expect(deletes.map((request) => request.path)).toEqual([
      `/v1/sprites/${handle.nativeId}`,
      `/v1/sprites/${handle.nativeId}`,
    ]);
  });

  it("sends nothing when the caller is already aborted before the create", async () => {
    for (const call of [
      (adapter: ReturnType<typeof makeAdapter>, signal: AbortSignal) =>
        adapter.create(
          {
            runId: "run-pre-aborted",
            attemptNumber: 1,
            timeoutSeconds: 30,
            signal,
          },
          CREDS,
        ),
      (adapter: ReturnType<typeof makeAdapter>, signal: AbortSignal) =>
        adapter.createSessionSandbox!(
          {
            sessionId: "session-pre-aborted",
            attemptNumber: 1,
            ttlSeconds: 60,
            maxTtlSeconds: 60,
            signal,
          },
          CREDS,
        ),
    ] as const) {
      const api = makeFakeSpritesApi();
      const adapter = makeAdapter(api);
      const controller = new AbortController();
      controller.abort();
      await expect(call(adapter, controller.signal)).rejects.toMatchObject({
        providerId: "sprites",
        failureClass: "infra",
        status: 499,
        message: "Sandbox boot cancelled on Fly Sprites",
      });
      expect(api.requests, "an already-aborted caller sent a request").toEqual(
        [],
      );
    }
  });

  it("maps each size table entry to the Sprite's own limits", async () => {
    const api = makeFakeSpritesApi();
    const adapter = makeAdapter(api);
    for (const [size, limits] of [
      ["small", [1, 2]],
      ["medium", [2, 4]],
      ["large", [4, 8]],
      ["xlarge", [8, 16]],
    ] as const) {
      const entry: SizeTableEntry = SPRITES_DESCRIPTOR.sizeTable.sizes[size]!;
      const handle = await adapter.create(
        {
          runId: `run-${size}`,
          attemptNumber: 1,
          timeoutSeconds: 30,
          size: entry,
        },
        CREDS,
      );
      const config = (
        api.requests.at(-1)!.json as { config: Record<string, unknown> }
      ).config;
      expect(config.max_cpus).toBe(limits[0]);
      expect(config.max_ram_gb).toBe(limits[1]);
      expect(config.ephemeral_disk).toBe(true);
      await handle.kill();
    }
  });

  it("clamps exec timeouts into the range the API accepts", async () => {
    const api = makeFakeSpritesApi();
    const adapter = makeAdapter(api);
    const handle = await adapter.create(
      { runId: "run-clamp", attemptNumber: 1, timeoutSeconds: 30 },
      CREDS,
    );
    await handle.exec("true", { timeoutSeconds: 5000 });
    await handle.exec("true", { timeoutSeconds: Number.NaN });
    await handle.exec("true", { timeoutSeconds: 0.5 });
    expect(
      execRequests(api).map(
        (request) => (request.json as { timeout_ms: number }).timeout_ms,
      ),
    ).toEqual([600_000, 1000, 1000]);
    expect(clampSpritesExecSeconds(Number.POSITIVE_INFINITY)).toBe(1);
    expect(clampSpritesExecSeconds(-5)).toBe(1);
    expect(clampSpritesExecSeconds(12.2)).toBe(13);
  });

  it("classifies create failures by status and documented code", async () => {
    const cases: Array<{
      reply: FakeResult;
      expected: { failureClass: string; status: number };
    }> = [
      {
        reply: { status: 401, body: { error: "unauthorized" } },
        expected: { failureClass: "setup", status: 401 },
      },
      {
        reply: { status: 403, body: { error: "forbidden" } },
        expected: { failureClass: "setup", status: 403 },
      },
      {
        reply: {
          status: 429,
          body: {
            error: {
              code: "org_limit_exceeded",
              message: "Too many Sprites running.",
            },
          },
        },
        expected: { failureClass: "infra", status: 429 },
      },
      {
        reply: {
          status: 503,
          body: {
            error: { code: "control_plane_unavailable", message: "Try again." },
          },
        },
        expected: { failureClass: "infra", status: 503 },
      },
      {
        reply: {
          status: 400,
          body: {
            error: {
              code: "invalid_image_ref",
              message:
                "Image reference must include an explicit non-latest tag or digest.",
            },
          },
        },
        expected: { failureClass: "setup", status: 400 },
      },
      {
        reply: {
          status: 422,
          body: {
            error: {
              code: "image_auth_failed",
              message: "registry refused access",
            },
          },
        },
        expected: { failureClass: "setup", status: 422 },
      },
      {
        reply: {
          status: 504,
          body: {
            error: {
              code: "image_build_timeout",
              message: "Preparing the image took too long.",
            },
          },
        },
        expected: { failureClass: "infra", status: 504 },
      },
      {
        reply: {
          status: 400,
          body: {
            error: {
              code: "invalid_config",
              message:
                "Invalid config: config.max_cpus must be less than or equal to 16.",
              details: { field: "config.max_cpus" },
            },
          },
        },
        expected: { failureClass: "infra", status: 400 },
      },
      {
        reply: {
          status: 400,
          body: {
            error: {
              code: "invalid_config",
              message:
                "Invalid config: config.idle_timeout_ms must be greater than or equal to 10000.",
              details: { field: "config.idle_timeout_ms" },
            },
          },
        },
        expected: { failureClass: "setup", status: 400 },
      },
      {
        reply: {
          status: 400,
          body: {
            error: {
              code: "invalid_config",
              message: "quota exceeded: vcpus for the plan",
              details: { field: "config.other" },
            },
          },
        },
        expected: { failureClass: "infra", status: 400 },
      },
      {
        reply: {
          status: 409,
          body: {
            error: { code: "name_being_deleted", message: "Still deleting." },
            retryable: true,
          },
        },
        expected: { failureClass: "infra", status: 409 },
      },
      {
        reply: { status: 402, body: { error: "payment required" } },
        expected: { failureClass: "infra", status: 402 },
      },
      {
        reply: { status: 422, body: { errors: ["config is invalid"] } },
        expected: { failureClass: "setup", status: 422 },
      },
      {
        reply: {
          status: 400,
          text: "<html>bad gateway</html>",
          contentType: "text/html",
        },
        expected: { failureClass: "setup", status: 400 },
      },
    ];
    for (const { reply, expected } of cases) {
      const api = makeFakeSpritesApi();
      api.handlers.create = () => reply;
      await expect(
        makeAdapter(api).create(
          {
            runId: "run-fail",
            attemptNumber: 1,
            timeoutSeconds: 30,
            size: SPRITES_DESCRIPTOR.sizeTable.sizes.medium,
          },
          CREDS,
        ),
      ).rejects.toMatchObject({ providerId: "sprites", ...expected });
    }
  });

  it("deletes the Sprite after any create failure that may have provisioned it", async () => {
    const failures: Array<{
      reply: () => FakeResult;
      expected: Record<string, unknown>;
    }> = [
      {
        reply: () => {
          throw new TypeError("fetch failed", {
            cause: { code: "ECONNRESET" },
          });
        },
        expected: {
          status: 502,
          message: "Sprites request failed (ECONNRESET)",
        },
      },
      {
        reply: () => ({ status: 500, body: { error: "internal" } }),
        expected: { status: 500 },
      },
      {
        reply: () => ({ status: 408, body: { error: "request timeout" } }),
        expected: { status: 408 },
      },
      {
        reply: () => ({ text: "not json" }),
        expected: { status: 502 },
      },
      {
        reply: () => ({ body: { error: "boot failed" } }),
        expected: { status: 502, message: "boot failed" },
      },
    ];
    for (const { reply, expected } of failures) {
      const api = makeFakeSpritesApi();
      api.handlers.create = reply;
      await expect(
        makeAdapter(api).create(
          { runId: "run-net", attemptNumber: 1, timeoutSeconds: 30 },
          CREDS,
        ),
      ).rejects.toMatchObject({
        providerId: "sprites",
        failureClass: "infra",
        ...expected,
      });
      const name = (api.requests[0].json as { name: string }).name;
      expect(
        requestsWhere(api, (request) => request.method === "DELETE").map(
          (request) => request.path,
        ),
      ).toEqual([`/v1/sprites/${name}`]);
    }
  });

  it("deletes nothing when the API refuses the create", async () => {
    for (const status of [400, 401, 409, 422, 429]) {
      const api = makeFakeSpritesApi();
      api.handlers.create = () => ({ status, body: { error: "refused" } });
      await expect(
        makeAdapter(api).create(
          { runId: "run-refused", attemptNumber: 1, timeoutSeconds: 30 },
          CREDS,
        ),
      ).rejects.toMatchObject({ providerId: "sprites" });
      expect(
        requestsWhere(api, (request) => request.method === "DELETE"),
      ).toEqual([]);
    }
  });

  it("deletes the Sprite when a timed-out create never answers", async () => {
    const api = makeFakeSpritesApi();
    api.handlers.create = () => new Promise<FakeResult>(() => {});
    await expect(
      makeAdapter(api).createSessionSandbox!(
        {
          sessionId: "session-hung",
          attemptNumber: 1,
          ttlSeconds: 60,
          maxTtlSeconds: 60,
          createTimeoutMs: 20,
          trackPendingCleanup: () => {},
        },
        CREDS,
      ),
    ).rejects.toMatchObject({ failureClass: "infra", status: 504 });
    const name = (api.requests[0].json as { name: string }).name;
    expect(api.requests.at(-1)).toMatchObject({
      method: "DELETE",
      path: `/v1/sprites/${name}`,
    });
  });

  it("classifies every documented image and create error on Runs and Sessions", async () => {
    const codes: Array<[string, number, "setup" | "infra", number]> = [
      ["invalid_image_ref", 400, "setup", 400],
      ["invalid_registry_auth", 400, "setup", 400],
      ["image_auth_failed", 422, "setup", 422],
      ["image_not_found", 404, "setup", 404],
      ["image_unsupported", 422, "setup", 422],
      ["image_pull_size_exceeded", 422, "setup", 422],
      ["max_disk_gb_smaller_than_image", 400, "setup", 400],
      ["system_init_failed", 500, "setup", 400],
      ["image_build_timeout", 504, "infra", 504],
      ["image_publish_failed", 500, "infra", 502],
      ["rate_limited", 429, "infra", 429],
      ["org_limit_exceeded", 429, "infra", 429],
      ["sprite_creation_rate_limited", 429, "infra", 429],
      ["concurrent_sprite_limit_exceeded", 429, "infra", 429],
      ["sprite_spend_limit_reached", 403, "infra", 403],
      ["name_being_deleted", 409, "infra", 409],
      ["already_exists", 409, "infra", 409],
    ];
    for (const [code, httpStatus, failureClass, status] of codes) {
      // Once as a status code, plus each documented HTTP-200 error payload shape.
      for (const reply of [
        { status: httpStatus, body: { error: { code, message: "refused" } } },
        { status: 200, body: { code, error: "refused" } },
        {
          status: 200,
          body: { type: "error", error: { code, message: "refused" } },
        },
        { status: 200, body: { error: { code, message: "refused" } } },
      ]) {
        const api = makeFakeSpritesApi();
        api.handlers.create = () => reply;
        const adapter = makeAdapter(api);
        const expected = {
          providerId: "sprites",
          failureClass,
          // Without an HTTP status a setup failure is reported as a 400.
          status:
            reply.status === 200 && failureClass === "setup" ? 400 : status,
        };
        await expect(
          adapter.create(
            { runId: "run-matrix", attemptNumber: 1, timeoutSeconds: 30 },
            CREDS,
          ),
        ).rejects.toMatchObject(expected);
        await expect(
          adapter.createSessionSandbox!(
            {
              sessionId: "session-matrix",
              attemptNumber: 1,
              ttlSeconds: 60,
              maxTtlSeconds: 60,
              image: "node:22-bookworm-slim",
              size: SPRITES_DESCRIPTOR.sizeTable.sizes.medium,
            },
            CREDS,
          ),
        ).rejects.toMatchObject(expected);
      }
    }
  });

  it("rejects an error payload answered with 200 instead of a Sprite record", async () => {
    for (const body of [
      { error: "sprite unavailable" },
      { error: { code: "sprite_unavailable", message: "sprite unavailable" } },
      {
        type: "error",
        error: { code: "sprite_unavailable", message: "sprite unavailable" },
      },
    ]) {
      const api = makeFakeSpritesApi();
      api.handlers.get = () => ({ body });
      await expect(
        makeAdapter(api).connectSessionSandbox!("sprite-x", CREDS),
      ).rejects.toMatchObject({
        failureClass: "infra",
        status: 502,
        message: "sprite unavailable",
      });
    }

    const ndjsonApi = makeFakeSpritesApi();
    ndjsonApi.handlers.create = () => ({
      status: 200,
      text: [
        JSON.stringify({ type: "info", message: "pulling image" }),
        JSON.stringify({
          type: "error",
          error: { code: "image_not_found", message: "image missing" },
        }),
      ].join("\n"),
    });
    await expect(
      makeAdapter(ndjsonApi).create(
        { runId: "run-ndjson", attemptNumber: 1, timeoutSeconds: 30 },
        CREDS,
      ),
    ).rejects.toMatchObject({
      providerId: "sprites",
      failureClass: "setup",
      status: 400,
      message: "image missing",
    });
  });

  it("deletes a Sprite that finishes creating after the deadline or an abort", async () => {
    for (const cancel of ["deadline", "abort"] as const) {
      const api = makeFakeSpritesApi();
      const gate = defer();
      api.handlers.create = async (body) => {
        await gate.promise;
        return { status: 201, body: { name: body.name, status: "running" } };
      };
      const controller = new AbortController();
      const pending = makeAdapter(api).create(
        {
          runId: "run-late",
          attemptNumber: 1,
          timeoutSeconds: 30,
          ...(cancel === "deadline" ? { createTimeoutMs: 20 } : {}),
          ...(cancel === "abort" ? { signal: controller.signal } : {}),
          trackPendingCleanup: () => {},
        },
        CREDS,
      );
      const expected =
        cancel === "deadline"
          ? { status: 504, message: "Fly Sprites create exceeded 20ms" }
          : { status: 499, message: "Sandbox boot cancelled on Fly Sprites" };
      if (cancel === "abort") {
        await sleep(10);
        controller.abort();
      }
      await expect(pending).rejects.toMatchObject({
        providerId: "sprites",
        failureClass: "infra",
        ...expected,
      });
      const deletes = () =>
        requestsWhere(api, (request) => request.method === "DELETE");
      // One delete at once, and another when the late answer arrives.
      expect(deletes()).toHaveLength(1);
      gate.resolve();
      await sleep(30);
      expect(deletes()).toHaveLength(2);
      expect(
        api.sprites.has(
          String((api.requests[0].json as { name: string }).name),
        ),
      ).toBe(false);
    }
  });

  it("kills by reference and treats an already deleted Sprite as success", async () => {
    const api = makeFakeSpritesApi();
    const adapter = makeAdapter(api);
    await adapter.killByRef("sprite-gone", CREDS);
    expect(api.requests[0]).toMatchObject({
      method: "DELETE",
      path: "/v1/sprites/sprite-gone",
    });

    api.handlers.del = () => ({ status: 503, body: { error: "unavailable" } });
    await expect(adapter.killByRef("sprite-503", CREDS)).rejects.toMatchObject({
      failureClass: "infra",
      status: 503,
    });
    const retries = requestsWhere(
      api,
      (request) => request.path === "/v1/sprites/sprite-503",
    );
    expect(retries).toHaveLength(2);

    api.handlers.del = () => ({ status: 403, body: { error: "forbidden" } });
    await expect(adapter.killByRef("sprite-403", CREDS)).rejects.toMatchObject({
      failureClass: "setup",
      status: 403,
    });
    expect(
      requestsWhere(
        api,
        (request) => request.path === "/v1/sprites/sprite-403",
      ),
    ).toHaveLength(1);
  });
});

describe("Fly Sprites exec streaming, abort and timeout", () => {
  it("decodes base64 output split across events without breaking multi-byte characters", async () => {
    const api = makeFakeSpritesApi();
    api.handlers.exec = () => ({ stdout: "a🚀b\n", splitBytes: 1 });
    const handle = await connectedHandle(api);
    const chunks: string[] = [];
    const result = await handle.exec("printf", {
      timeoutSeconds: 5,
      onStdout: (chunk) => chunks.push(chunk),
    });
    expect(result.stdout).toBe("a🚀b\n");
    expect(result.exitCode).toBe(0);
    expect(chunks.join("")).toBe("a🚀b\n");
  });

  it("turns a server-side exec_timeout into a 408 command error and kills the process group", async () => {
    const api = makeFakeSpritesApi();
    api.handlers.exec = (_name, body) =>
      body.stream === false
        ? { exitCode: 0 }
        : {
            events: [
              { type: "exec_status", status: "running" },
              {
                type: "stdout",
                data: base64(bytesOf("started\n")),
                encoding: "base64",
              },
              {
                type: "error",
                error: {
                  code: "exec_timeout",
                  message: "Command timed out after 1000 ms.",
                },
              },
            ],
          };
    const handle = await connectedHandle(api);
    await expect(
      handle.exec("sleep 9", { timeoutSeconds: 1 }),
    ).rejects.toMatchObject({
      providerId: "sprites",
      failureClass: "command",
      status: 408,
    });
    const kill = execCommands(api).at(-1)!;
    expect(kill).toContain('kill -TERM -"$pid" "$pid" 2>/dev/null || true');
    expect(kill).toContain('kill -KILL -"$pid" "$pid" 2>/dev/null || true');
    expect(kill).not.toContain("-- -");
  });

  it("fails closed on a malformed stream", async () => {
    const handle = await connectedHandle(makeFakeSpritesApi());
    expect(handle.nativeId).toBe("sprite-test");

    const streamCases: ExecReply[] = [
      { events: [{ type: "exec_status", status: "running" }] },
      { events: [{ type: "stdout", data: "aGk=", encoding: "text" }] },
    ];
    for (const reply of streamCases) {
      const api = makeFakeSpritesApi();
      api.handlers.exec = () => reply;
      const session = await connectedHandle(api);
      await expect(
        session.exec("hi", { timeoutSeconds: 5 }),
      ).rejects.toMatchObject({
        failureClass: "infra",
        status: 502,
      });
    }

    // Only the exec route answers with a body that is not JSON.
    const notJson = createSpritesAdapter(
      async (input) =>
        input.endsWith("/exec")
          ? new Response("not-json\n", { status: 200 })
          : new Response(
              JSON.stringify({ name: "sprite-x", status: "running" }),
            ),
      ENV,
    );
    await expect(
      (await notJson.connectSessionSandbox!("sprite-x", CREDS)).exec("hi", {
        timeoutSeconds: 5,
      }),
    ).rejects.toMatchObject({ failureClass: "infra", status: 502 });
  });

  it("classifies a rejected exec request as a gone Sprite or a provider failure", async () => {
    const gone = createSpritesAdapter(
      async (input) =>
        input.endsWith("/exec")
          ? new Response(
              JSON.stringify({
                error: { code: "not_found", message: "Sprite not found." },
              }),
              { status: 404 },
            )
          : new Response(
              JSON.stringify({ name: "sprite-x", status: "running" }),
            ),
      ENV,
    );
    const error: unknown = await (
      await gone.connectSessionSandbox!("sprite-x", CREDS)
    )
      .exec("hi", { timeoutSeconds: 5 })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ProviderAdapterError);
    expect(error).toMatchObject({ failureClass: "infra", status: 404 });
    expect(isSpritesSandboxGone(error)).toBe(true);
  });

  it("rejects promptly on caller abort, stops forwarding output and kills the process group", async () => {
    const api = makeFakeSpritesApi();
    api.handlers.exec = (_name, body) =>
      body.stream === false ? { exitCode: 0 } : { stdout: "first", hold: true };
    const handle = await connectedHandle(api);
    const controller = new AbortController();
    const seen: string[] = [];
    const firstChunk = defer();
    const pending = handle.exec("sleep 40", {
      timeoutSeconds: 60,
      signal: controller.signal,
      onStdout: (chunk) => {
        seen.push(chunk);
        firstChunk.resolve();
      },
    });
    await firstChunk.promise;
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      failureClass: "command",
      status: 408,
      message: "Sprites command was aborted",
    });
    expect(seen).toEqual(["first"]);
    expect(
      execCommands(api).some((command) => command.includes("kill -TERM")),
    ).toBe(true);
  });

  it("refuses a command whose signal is already aborted without a request", async () => {
    const api = makeFakeSpritesApi();
    const handle = await connectedHandle(api);
    const controller = new AbortController();
    controller.abort();
    await expect(
      handle.exec("true", { timeoutSeconds: 5, signal: controller.signal }),
    ).rejects.toMatchObject({ failureClass: "command", status: 408 });
    expect(execRequests(api)).toEqual([]);
  });

  it("stops at its own backstop when the server never ends the stream", async () => {
    vi.useFakeTimers();
    const api = makeFakeSpritesApi();
    api.handlers.exec = (_name, body) =>
      body.stream === false ? { exitCode: 0 } : { stdout: "x", hold: true };
    const handle = await connectedHandle(api);
    const pending = handle.exec("sleep 100", { timeoutSeconds: 1 });
    const outcome = pending.then(
      () => "resolved",
      (error: ProviderAdapterError) => error,
    );
    await vi.advanceTimersByTimeAsync(5_900);
    expect(await Promise.race([outcome, Promise.resolve("pending")])).toBe(
      "pending",
    );
    await vi.advanceTimersByTimeAsync(200);
    const error = await outcome;
    expect(error).toMatchObject({ failureClass: "command", status: 408 });
    expect(error).not.toBe("resolved");
    expect(
      execCommands(api).some((command) => command.includes("kill -TERM")),
    ).toBe(true);
  });

  it("rejects an exec stream line that passes the byte cap and cancels the reader", async () => {
    let cancelled = false;
    const adapter = createSpritesAdapter(async (input) => {
      if (input.endsWith("/exec")) {
        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            // One NDJSON line past the cap, still missing its newline.
            controller.enqueue(
              new Uint8Array(SPRITES_MAX_STREAM_LINE_BYTES + 1),
            );
          },
          cancel() {
            cancelled = true;
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "application/x-ndjson" },
        });
      }
      return new Response(
        JSON.stringify({ name: "sprite-x", status: "running" }),
      );
    }, ENV);
    const handle = await adapter.connectSessionSandbox!("sprite-x", CREDS);
    await expect(
      handle.exec("hi", { timeoutSeconds: 5 }),
    ).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(cancelled).toBe(true);
  });

  it("drains a total output past the cap when every line stays small", async () => {
    // One event line of 64 KiB, sent over and over: the wire total crosses
    // the 16 MiB cap while no single unfinished line ever does.
    const line = encoder.encode(
      `{"type":"stdout","data":"${"e".repeat(64 * 1024)}","encoding":"base64"}\n`,
    );
    const done = encoder.encode(
      `{"type":"exec","exit_status":0,"stdout":"","stderr":""}\n`,
    );
    let sent = 0;
    let wireBytes = 0;
    const adapter = createSpritesAdapter(async (input) => {
      if (input.endsWith("/exec")) {
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (sent < 300) {
              controller.enqueue(line);
              wireBytes += line.byteLength;
              sent += 1;
            } else if (sent === 300) {
              controller.enqueue(done);
              sent += 1;
            } else {
              controller.close();
            }
          },
        });
        return new Response(stream, {
          status: 200,
          headers: { "content-type": "application/x-ndjson" },
        });
      }
      return new Response(
        JSON.stringify({ name: "sprite-x", status: "running" }),
      );
    }, ENV);
    const handle = await adapter.connectSessionSandbox!("sprite-x", CREDS);
    const result = await handle.exec("emit", { timeoutSeconds: 30 });
    expect(result.exitCode).toBe(0);
    expect(wireBytes).toBeGreaterThan(SPRITES_MAX_STREAM_LINE_BYTES);
    expect(result.stdout.length).toBeGreaterThan(0);
  });
});

describe("Fly Sprites sessions and detached commands", () => {
  it("creates a Session pinned to its TTL and boots a Custom Image when one is given", async () => {
    const api = makeFakeSpritesApi();
    const adapter = makeAdapter(api);
    const plain = await adapter.createSessionSandbox!(
      {
        sessionId: "session-plain",
        attemptNumber: 1,
        ttlSeconds: 5,
        maxTtlSeconds: 5,
      },
      CREDS,
    );
    expect(plain.nativeId).toMatch(/^kubik-session-[a-z0-9]{8}-1-[a-z0-9]{8}$/);
    const plainBody = api.requests[0].json as {
      labels: string[];
      config: Record<string, unknown>;
    };
    expect(plainBody.labels).toEqual([
      "kubik-session=session-plain",
      "kubik-attempt=1",
    ]);
    expect(plainBody.config.idle_timeout_ms).toBe(10_000);
    expect(plainBody.config).not.toHaveProperty("image_url");

    const image = await adapter.createSessionSandbox!(
      {
        sessionId: "session-image",
        attemptNumber: 1,
        ttlSeconds: 60,
        maxTtlSeconds: 90_000,
        image: "node:22-bookworm-slim",
        size: SPRITES_DESCRIPTOR.sizeTable.sizes.large,
      },
      CREDS,
    );
    const imageBody = requestsWhere(
      api,
      (request) => request.method === "POST" && request.path === "/v1/sprites",
    )[1].json as {
      config: Record<string, unknown>;
    };
    expect(imageBody.config).toEqual({
      max_cpus: 4,
      max_ram_gb: 8,
      ephemeral_disk: true,
      idle_timeout_ms: 86_400_000,
      image_url: "node:22-bookworm-slim",
    });
    expect(image.nativeId).not.toBe(plain.nativeId);
    expect(spritesIdleTimeoutMs(5)).toBe(10_000);
    expect(spritesIdleTimeoutMs(Number.NaN)).toBe(10_000);
  });

  it("refuses an image without a pinned tag or digest before sending anything", async () => {
    const api = makeFakeSpritesApi();
    const adapter = makeAdapter(api);
    for (const image of [
      "node",
      "node:latest",
      "https://ghcr.io/x:y",
      "a b:1",
      "",
    ]) {
      await expect(
        adapter.createSessionSandbox!(
          {
            sessionId: "session-bad-image",
            attemptNumber: 1,
            ttlSeconds: 60,
            maxTtlSeconds: 60,
            image,
          },
          CREDS,
        ),
      ).rejects.toMatchObject({ failureClass: "setup", status: 400 });
    }
    expect(api.requests).toEqual([]);
    expect(assertSpritesImageRef("ghcr.io/a/b:1.4")).toBe("ghcr.io/a/b:1.4");
    expect(assertSpritesImageRef("ubuntu@sha256:" + "a".repeat(64))).toContain(
      "@sha256:",
    );
    expect(
      assertSpritesImageRef("repo:tag@sha256:" + "b".repeat(64)),
    ).toContain(":tag@");
    expect(() => assertSpritesImageRef("x@sha256:short")).toThrow(
      ProviderAdapterError,
    );
  });

  it("connects to a running Sprite and refuses one that is gone or being deleted", async () => {
    const api = makeFakeSpritesApi();
    const adapter = makeAdapter(api);
    const handle = await adapter.connectSessionSandbox!("sprite-live", CREDS);
    expect(handle.nativeId).toBe("sprite-live");
    expect(api.requests[0]).toMatchObject({
      method: "GET",
      path: "/v1/sprites/sprite-live",
    });

    api.handlers.get = () => ({
      status: 404,
      body: { error: "sprite not found" },
    });
    const missing: unknown = await adapter.connectSessionSandbox!(
      "sprite-gone",
      CREDS,
    ).catch((caught: unknown) => caught);
    expect(isSpritesSandboxGone(missing)).toBe(true);

    api.handlers.get = () => ({
      body: { name: "sprite-x", status: "deleting" },
    });
    await expect(
      adapter.connectSessionSandbox!("sprite-deleting", CREDS),
    ).rejects.toMatchObject({
      failureClass: "infra",
      status: 404,
    });
  });

  it("holds the Sprite awake before starting a detached job, then polls and kills it", async () => {
    const api = makeFakeSpritesApi();
    const files = new Map<string, Uint8Array>();
    const guest = installFileSystem(api, files);
    api.handlers.exec = guest;
    const handle = await connectedHandle(api);
    const started = await handle.startDetached("echo hi", {
      cmdId: "cmd/../odd id",
    });
    expect(started).toEqual({
      remoteCommandRef: "cmdoddid:4242",
      pid: 4242,
    });
    expect(api.requests[1]).toMatchObject({
      method: "POST",
      path: "/v1/sprites/sprite-test/keep-awake",
      json: { duration_ms: 3_600_000 },
    });
    expect(execCommands(api)[0]).toContain("setsid -f bash");

    files.set("/tmp/.kubik-jobs/cmdoddid/out", bytesOf("detached-done\n"));
    files.set("/tmp/.kubik-jobs/cmdoddid/err", new Uint8Array(0));
    api.handlers.exec = overrideGuest(
      guest,
      (command) => command.includes('echo "OUT $osz $ob64"'),
      { stdout: "STATUS running\nOUT 14 ZGV0YWNoZWQtZG9uZQo=\nERR 0 \n" },
    );
    const poll = await handle.pollDetached(started.remoteCommandRef, {
      stdoutOffset: 0,
      stderrOffset: 0,
      maxBytes: 4096,
    });
    expect(poll).toMatchObject({
      status: "running",
      stdoutChunk: "detached-done\n",
    });
    expect(poll.nextStdoutOffset).toBe(14);

    expect(
      await handle.pollDetached("bad ref", {
        stdoutOffset: 3,
        stderrOffset: 4,
        maxBytes: 10,
      }),
    ).toEqual({
      status: "lost",
      stdoutChunk: "",
      stderrChunk: "",
      nextStdoutOffset: 3,
      nextStderrOffset: 4,
    });

    api.handlers.exec = overrideGuest(
      guest,
      (command) => command.includes('echo "OUT $osz $ob64"'),
      { stdout: "STATUS exited 3\nOUT 2 aGk=\nERR 0 \n" },
    );
    expect(
      await handle.pollDetached(started.remoteCommandRef, {
        stdoutOffset: 0,
        stderrOffset: 0,
        maxBytes: 4096,
      }),
    ).toMatchObject({ status: "exited", exitCode: 3, stdoutChunk: "hi" });

    const before = execRequests(api).length;
    await handle.killDetached(started.remoteCommandRef);
    expect(execCommands(api).at(-1)).toBe(
      "kill -TERM -4242 4242 2>/dev/null || true; sleep 0.2; kill -KILL -4242 4242 2>/dev/null || true",
    );
    await handle.killDetached("token:notapid");
    expect(execRequests(api)).toHaveLength(before + 1);
  });

  it("fails closed on a malformed or failed detached poll and reports a lost job", async () => {
    const api = makeFakeSpritesApi();
    const handle = await connectedHandle(api);
    const ref = "cmd-lost:10";
    const poll = () =>
      handle
        .pollDetached(ref, { stdoutOffset: 0, stderrOffset: 0, maxBytes: 1024 })
        .then(
          (result) => result,
          (error: ProviderAdapterError) => error,
        );
    api.handlers.exec = () => ({ stdout: "STATUS missing\n" });
    expect(await poll()).toMatchObject({ status: "lost" });

    api.handlers.exec = () => ({ stdout: "STATUS running\nOUT 5 \nERR 0 \n" });
    expect(await poll()).toMatchObject({
      failureClass: "infra",
      status: 502,
    });

    api.handlers.exec = () => ({
      stdout: "",
      exitCode: 1,
      stderr: "probe boom",
    });
    expect(await poll()).toMatchObject({
      failureClass: "infra",
      status: 502,
      message: "probe boom",
    });

    expect(() =>
      parseSpritesDetachedPollOutput("OUT 1 \nERR 0 \n", 0, 0),
    ).toThrow(/missing STATUS/);
    expect(() =>
      parseSpritesDetachedPollOutput("STATUS running\nOUT 1 \n", 0, 0),
    ).toThrow(/missing ERR/);
    expect(() =>
      parseSpritesDetachedPollOutput("STATUS running\nOUT x \nERR 0 \n", 0, 0),
    ).toThrow(/non-numeric OUT/);
    expect(() =>
      parseSpritesDetachedPollOutput("STATUS running\nOUT 12 \nERR 0 \n", 0, 0),
    ).toThrow(/empty OUT slice with 12 unread bytes/);
    expect(
      buildSpritesDetachedPollScript("/tmp/.kubik-jobs/a", 0, 0, 10),
    ).toContain("tail -c +1");
  });

  it("rejects a detached start when the Sprite is gone or the job fails to start", async () => {
    const api = makeFakeSpritesApi();
    api.handlers.keepAwake = () => ({
      status: 404,
      body: { error: { code: "not_found", message: "Sprite not found." } },
    });
    const handle = await connectedHandle(api);
    const gone: unknown = await handle
      .startDetached("echo hi")
      .catch((caught: unknown) => caught);
    expect(isSpritesSandboxGone(gone)).toBe(true);

    api.handlers.keepAwake = () => ({ body: {} });
    api.handlers.exec = () => ({ exitCode: 1, stderr: "setsid: not found" });
    await expect(handle.startDetached("echo hi")).rejects.toMatchObject({
      failureClass: "infra",
      status: 500,
      message: "setsid: not found",
    });
    api.handlers.exec = () => ({ stdout: "not-a-pid" });
    await expect(handle.startDetached("echo hi")).rejects.toMatchObject({
      failureClass: "infra",
      status: 500,
      message: /Invalid Sprites detached PID/,
    });
  });
});

describe("Fly Sprites files and archives", () => {
  function fsWrites(api: FakeApi): CapturedRequest[] {
    return requestsWhere(api, (request) => request.path.endsWith("/fs/write"));
  }

  it("stages a file in a user-owned directory and concatenates it as the default user", async () => {
    const api = makeFakeSpritesApi();
    const files = new Map<string, Uint8Array>();
    api.handlers.exec = installFileSystem(api, files);
    const handle = await connectedHandle(api);
    const payload = patternBytes(300_000);
    await handle.writeFile("/tmp/proj nested/app/bin.dat", payload);

    const commands = execCommands(api);
    expect(commands[0]).toMatch(
      /^mkdir -p -m 700 '\/tmp\/\.kubik-upload-[a-f0-9-]+'$/,
    );
    expect(commands[1]).toContain(`t='/tmp/proj nested/app/bin.dat'`);
    expect(commands[1]).toContain('mv -f "$tmp" "$t"');
    expect(commands[1]).toContain('rm -rf "$d"');
    expect(commands[1]).toContain(`[ "$n" = '300000' ]`);
    expect(files.get("/tmp/proj nested/app/bin.dat")).toEqual(payload);

    const write = fsWrites(api)[0];
    expect(write.method).toBe("PUT");
    expect(write.headers["Content-Type"]).toBe("application/octet-stream");
    expect(write.query.get("mkdirParents")).toBe("true");
    expect(write.query.get("path")).toMatch(
      /^\/tmp\/\.kubik-upload-[a-f0-9-]+\/part\.0$/,
    );
    expect(write.body).toEqual(payload);
    expect(
      [...files.keys()].filter((path) => path.includes(".kubik-upload")),
    ).toEqual([]);
  });

  it("splits a file larger than the 16 MiB write limit into verified chunks", async () => {
    const api = makeFakeSpritesApi();
    const files = new Map<string, Uint8Array>();
    api.handlers.exec = installFileSystem(api, files);
    const handle = await connectedHandle(api);
    const payload = patternBytes(20 * 1024 * 1024 + 17);
    await handle.writeFile("/tmp/big.bin", payload);
    const writes = fsWrites(api);
    expect(
      writes.map((request) => (request.body as Uint8Array).byteLength),
    ).toEqual([
      SPRITES_FS_WRITE_MAX_BYTES,
      20 * 1024 * 1024 + 17 - SPRITES_FS_WRITE_MAX_BYTES,
    ]);
    expect(writes[0].query.get("path")).toMatch(/part\.0$/);
    expect(writes[1].query.get("path")).toMatch(/part\.1$/);
    expect(execCommands(api).at(-1)).toContain(
      `[ "$n" = '${SPRITES_FS_WRITE_MAX_BYTES}' ]`,
    );
    expectSameBytes(files.get("/tmp/big.bin"), payload);

    await handle.writeFile("/tmp/empty.txt", new Uint8Array(0));
    expect(fsWrites(api)).toHaveLength(2);
    expect(files.get("/tmp/empty.txt")?.byteLength).toBe(0);
  });

  it("cleans the staging directory and classifies a failed write", async () => {
    const api = makeFakeSpritesApi();
    const files = new Map<string, Uint8Array>();
    api.handlers.exec = installFileSystem(api, files);
    const handle = await connectedHandle(api);

    api.handlers.fsWrite = () => ({
      status: 413,
      body: { error: { code: "file_too_large", message: "File too large." } },
    });
    await expect(
      handle.writeFile("/tmp/a.txt", bytesOf("abc")),
    ).rejects.toMatchObject({
      failureClass: "setup",
      status: 413,
    });
    expect(execCommands(api).at(-1)).toMatch(/^rm -rf '\/tmp\/\.kubik-upload-/);

    api.handlers.fsWrite = (_name, path, bytes) => ({
      body: { size: bytes.byteLength - 1, mode: "0644", path },
    });
    await expect(
      handle.writeFile("/tmp/b.txt", bytesOf("abcd")),
    ).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
    });

    api.handlers.fsWrite = (_name, path, bytes) => ({
      body: { size: bytes.byteLength, mode: "0644", path },
    });
    const guest = installFileSystem(api, files);
    api.handlers.exec = overrideGuest(
      guest,
      (command) => command.includes(`mv -f "$tmp" "$t"`),
      {
        exitCode: 1,
        stderr: "mkdir: cannot create directory '/proc/x': Permission denied",
      },
    );
    await expect(
      handle.writeFile("/proc/x/y.txt", bytesOf("abc")),
    ).rejects.toMatchObject({
      failureClass: "setup",
      status: 400,
      message: expect.stringContaining("/proc/x"),
    });
    api.handlers.exec = overrideGuest(
      guest,
      (command) => command.startsWith("mkdir -p -m 700 "),
      { exitCode: 1, stderr: "mkdir: denied" },
    );
    await expect(
      handle.writeFile("/tmp/c.txt", bytesOf("abc")),
    ).rejects.toMatchObject({
      failureClass: "setup",
      status: 400,
      message: "mkdir: denied",
    });
  });

  it("reads a file in verified slices after a fail-closed size probe", async () => {
    const api = makeFakeSpritesApi();
    const files = new Map<string, Uint8Array>();
    const payload = patternBytes(5 * 1024 * 1024 + 3);
    files.set("/tmp/data/blob.bin", payload);
    api.handlers.exec = installFileSystem(api, files);
    const handle = await connectedHandle(api);
    const readBack = await handle.readFile(
      "/tmp/data/blob.bin",
      payload.byteLength,
    );
    expect(readBack).toEqual(payload);
    const slices = execCommands(api).filter((command) =>
      command.startsWith("tail -c +"),
    );
    expect(slices).toEqual([
      expect.stringMatching(
        /^tail -c \+1 '\/tmp\/data\/blob\.bin' \| head -c 4194304 \| base64 \| tr -d '\\n'$/,
      ),
      expect.stringMatching(
        /^tail -c \+4194305 '\/tmp\/data\/blob\.bin' \| head -c 1048579 \| base64/,
      ),
    ]);

    files.set("/tmp/data/empty.bin", new Uint8Array(0));
    expect(await handle.readFile("/tmp/data/empty.bin", 10)).toEqual(
      new Uint8Array(0),
    );

    await expect(
      handle.readFile("/tmp/data/missing.bin", 10),
    ).rejects.toMatchObject({
      failureClass: "setup",
      status: 404,
    });
    await expect(
      handle.readFile("/tmp/data/blob.bin", 1024),
    ).rejects.toMatchObject({
      failureClass: "setup",
      status: 413,
    });

    const probe = installFileSystem(api, files);
    const nonRegular = (reply: ExecReply) =>
      overrideGuest(
        probe,
        (command) => command.startsWith("if [ ! -e "),
        reply,
      );
    api.handlers.exec = nonRegular({ stdout: "NONREGULAR\n" });
    await expect(handle.readFile("/tmp/fifo", 10)).rejects.toMatchObject({
      failureClass: "command",
      status: 400,
    });
    for (const reply of [{ exitCode: 1 }, { stdout: "" }]) {
      api.handlers.exec = nonRegular(reply);
      await expect(handle.readFile("/tmp/fifo", 10)).rejects.toMatchObject({
        failureClass: "infra",
        status: 502,
      });
    }
    api.handlers.exec = overrideGuest(
      probe,
      (command) => command.startsWith("tail -c +"),
      { stdout: "aGk=\n" },
    );
    await expect(
      handle.readFile("/tmp/data/blob.bin", payload.byteLength),
    ).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
    });
  });

  it("uploads and downloads archives through staged temp files that are always removed", async () => {
    const api = makeFakeSpritesApi();
    const files = new Map<string, Uint8Array>();
    const guest = installFileSystem(api, files);
    const archive = await createTarGz([
      { path: "nested/a.txt", bytes: bytesOf("archive body") },
    ]);
    api.handlers.exec = (name, body) => {
      const pack = /^tar -czf '([^']+)' -C/.exec(commandOf(body));
      if (pack) files.set(pack[1], archive);
      return guest(name, body);
    };
    const handle = await connectedHandle(api);

    await handle.uploadArchive("/tmp/site", archive);
    const unpack = execCommands(api).find((command) =>
      command.startsWith("mkdir -p '/tmp/site' && tar -xzf"),
    );
    expect(unpack).toMatch(
      /\/tmp\/kubik-arc-[a-f0-9-]+\.tar\.gz' -C '\/tmp\/site'$/,
    );
    // The adapter re-packs the archive with a fresh mtime, so compare what is
    // in it rather than the gzip bytes.
    expect(
      await extractTarGz(files.get("/tmp/site/unpacked.bin")!, 1024 * 1024),
    ).toEqual(await extractTarGz(archive, 1024 * 1024));
    expect(execCommands(api).at(-1)).toMatch(/^rm -f '\/tmp\/kubik-arc-/);

    const download = await handle.downloadArchive("/tmp/site", 1024 * 1024);
    expect(download).toEqual(archive);
    expect(execCommands(api).at(-1)).toMatch(/^rm -f '\/tmp\/kubik-arc-/);
    await expect(handle.downloadArchive("/tmp/site", 16)).rejects.toMatchObject(
      {
        failureClass: "setup",
        status: 413,
      },
    );

    api.handlers.exec = overrideGuest(
      guest,
      (command) => command.includes("&& tar -xzf"),
      { exitCode: 2, stderr: "tar: corrupt" },
    );
    await expect(
      handle.uploadArchive("/tmp/site", archive),
    ).rejects.toMatchObject({
      failureClass: "setup",
      status: 400,
      message: "tar: corrupt",
    });
    api.handlers.exec = overrideGuest(
      guest,
      (command) => command.startsWith("tar -czf"),
      { exitCode: 2, stderr: "tar: unreadable" },
    );
    await expect(
      handle.downloadArchive("/tmp/site", 1024),
    ).rejects.toMatchObject({
      failureClass: "setup",
      status: 404,
    });
  });
});

describe("Fly Sprites preview URLs", () => {
  it("registers an endpoint-only service, publishes it in a separate request and returns the URL", async () => {
    const api = makeFakeSpritesApi();
    const handle = await connectedHandle(api);
    const preview = await handle.getPreviewUrl!(3000, { access: "auto" });
    expect(preview).toEqual({
      url: "https://kubik-3000--sprite--default--org.sprites.app/",
      access: "public",
      port: 3000,
      expiresAt: null,
    });
    const service = requestsWhere(api, (request) =>
      request.path.endsWith("/services/kubik-3000"),
    )[0];
    expect(service.method).toBe("PUT");
    expect(service.json).toEqual({
      endpoint: { port: 3000, protocol: "http" },
    });
    const publish = requestsWhere(
      api,
      (request) =>
        request.method === "PUT" && request.path === "/v1/sprites/sprite-test",
    )[0];
    expect(publish.json).toEqual({
      url_settings: { services: { "kubik-3000": { auth: "public" } } },
    });
    expect(api.requests.indexOf(service)).toBeLessThan(
      api.requests.indexOf(publish),
    );
    expect((await handle.getPreviewUrl!(3000, { access: "public" })).url).toBe(
      preview.url,
    );
    expect((await handle.getPreviewUrl!(8080)).url).toBe(
      "https://kubik-8080--sprite--default--org.sprites.app/",
    );
  });

  it("refuses signed access, invalid ports and more ports than a Sprite can hold", async () => {
    const api = makeFakeSpritesApi();
    const handle = await connectedHandle(api);
    await expect(
      handle.getPreviewUrl!(3000, { access: "signed" }),
    ).rejects.toMatchObject({
      providerId: "sprites",
      failureClass: "setup",
      status: 422,
      code: "preview_unsupported",
    });
    for (const port of [0, 65536, 8.5]) {
      await expect(handle.getPreviewUrl!(port)).rejects.toMatchObject({
        failureClass: "setup",
        status: 400,
      });
    }
    expect(requestsWhere(api, (request) => request.method === "PUT")).toEqual(
      [],
    );

    for (let port = 3000; port < 3000 + SPRITES_MAX_PREVIEW_PORTS; port += 1) {
      await handle.getPreviewUrl!(port);
    }
    const registrations = requestsWhere(api, (request) =>
      request.path.includes("/services/"),
    ).length;
    await expect(handle.getPreviewUrl!(4000)).rejects.toMatchObject({
      failureClass: "setup",
      status: 422,
      message: new RegExp(`at most ${SPRITES_MAX_PREVIEW_PORTS} preview ports`),
    });
    expect(
      requestsWhere(api, (request) => request.path.includes("/services/"))
        .length,
    ).toBe(registrations);
  });

  it("fails when the Sprite is gone, the service is rejected, or the URL is not public HTTPS", async () => {
    const api = makeFakeSpritesApi();
    let handle = await connectedHandle(api);

    api.handlers.service = () => ({
      status: 404,
      body: { error: { code: "not_found", message: "Sprite not found." } },
    });
    const gone: unknown = await handle.getPreviewUrl!(3000).catch(
      (caught: unknown) => caught,
    );
    expect(isSpritesSandboxGone(gone)).toBe(true);

    api.handlers.service = () => ({
      contentType: "application/x-ndjson",
      text: `${JSON.stringify({ type: "error", error: { code: "service_conflict", message: "Port already routed." } })}\n`,
    });
    await expect(handle.getPreviewUrl!(3000)).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
      message: "Port already routed.",
    });

    handle = await connectedHandle(api);
    api.handlers.update = () => ({
      body: {
        services: {
          "kubik-3000": { endpoint: { port: 3000 }, exposure: "authenticated" },
        },
      },
    });
    await expect(handle.getPreviewUrl!(3000)).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
    });

    api.handlers.update = () => ({
      body: {
        services: {
          "kubik-3000": {
            endpoint: { port: 3000 },
            exposure: "public",
            public_url: "http://kubik-3000--sprite--default--org.sprites.app/",
          },
        },
      },
    });
    await expect(handle.getPreviewUrl!(3000)).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
    });

    api.handlers.update = () => ({
      body: {
        services: {
          "kubik-3000": {
            endpoint: { port: 4000 },
            exposure: "public",
            public_url: "https://kubik-3000--sprite--default--org.sprites.app/",
          },
        },
      },
    });
    await expect(handle.getPreviewUrl!(3000)).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
      message: /different port/,
    });

    const controller = new AbortController();
    controller.abort();
    await expect(
      handle.getPreviewUrl!(3000, { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("Fly Sprites preview queue", () => {
  const serviceReply = () => ({
    contentType: "application/x-ndjson",
    text: `${JSON.stringify({ type: "sprite", name: "sprite", status: "running" })}
`,
  });

  it("keeps the queue chained to the underlying request when a call aborts", async () => {
    const api = makeFakeSpritesApi();
    const handle = await connectedHandle(api);
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let servicePuts = 0;
    api.handlers.service = () => {
      servicePuts += 1;
      if (servicePuts === 1) {
        return new Promise((resolve) => {
          void gate.then(() => resolve(serviceReply()));
        });
      }
      return serviceReply();
    };
    const controller = new AbortController();
    const first = handle.getPreviewUrl!(3000, {
      signal: controller.signal,
    }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(servicePuts).toBe(1));
    const second = handle.getPreviewUrl!(8080).catch((error: unknown) => error);
    controller.abort();
    await expect(first).resolves.toMatchObject({ name: "AbortError" });
    // The first call stopped waiting, but its service request still holds
    // the queue: the second call must not start under it.
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(servicePuts, "the queue started the second call early").toBe(1);
    releaseFirst();
    await vi.waitFor(() => expect(servicePuts).toBe(2));
    await expect(second).resolves.toMatchObject({ port: 8080 });
  });

  it("rejects a queued call promptly when its caller aborts", async () => {
    const api = makeFakeSpritesApi();
    const handle = await connectedHandle(api);
    let releaseFirst!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    let servicePuts = 0;
    api.handlers.service = () => {
      servicePuts += 1;
      return new Promise((resolve) => {
        void gate.then(() => resolve(serviceReply()));
      });
    };
    const first = handle.getPreviewUrl!(3000).catch((error: unknown) => error);
    await vi.waitFor(() => expect(servicePuts).toBe(1));
    const controller = new AbortController();
    const second = handle.getPreviewUrl!(8080, {
      signal: controller.signal,
    }).catch((error: unknown) => error);
    controller.abort();
    // The queued call must reject now, not when its turn finally arrives.
    const outcome = await Promise.race([
      second.then(() => "settled" as const),
      new Promise<"pending">((resolve) =>
        setTimeout(() => resolve("pending"), 50),
      ),
    ]);
    expect(outcome, "the queued aborted call is still waiting").toBe("settled");
    await expect(second).resolves.toMatchObject({ name: "AbortError" });
    expect(servicePuts).toBe(1);
    releaseFirst();
    await expect(first).resolves.toMatchObject({ port: 3000 });
  });

  it("sends no request at all for a call aborted while queued, and the next call still works", async () => {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);
    try {
      const api = makeFakeSpritesApi();
      const handle = await connectedHandle(api);
      let releaseFirst!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let servicePuts = 0;
      api.handlers.service = () => {
        servicePuts += 1;
        if (servicePuts === 1) {
          return new Promise((resolve) => {
            void gate.then(() => resolve(serviceReply()));
          });
        }
        return serviceReply();
      };
      const first = handle.getPreviewUrl!(3000).catch(
        (error: unknown) => error,
      );
      await vi.waitFor(() => expect(servicePuts).toBe(1));
      const controller = new AbortController();
      const second = handle.getPreviewUrl!(8080, {
        signal: controller.signal,
      }).catch((error: unknown) => error);
      const third = handle.getPreviewUrl!(9090).catch(
        (error: unknown) => error,
      );
      controller.abort();
      await expect(second).resolves.toMatchObject({ name: "AbortError" });
      releaseFirst();
      await expect(first).resolves.toMatchObject({ port: 3000 });
      // The call queued behind the abandoned turn still works, and starts
      // only once the running request settled.
      await expect(third).resolves.toMatchObject({ port: 9090 });
      const forAbortedPort = requestsWhere(
        api,
        (request) =>
          request.path.includes("kubik-8080") ||
          publishesService(request, "kubik-8080"),
      );
      expect(
        forAbortedPort,
        "the call aborted while queued sent a request",
      ).toEqual([]);
      expect(servicePuts).toBe(2);
      // The abandoned turn's rejection is observed, never unhandled.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });

  it("never publishes a port when the caller aborts during the service request", async () => {
    const unhandled: unknown[] = [];
    const onUnhandledRejection = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandledRejection);
    try {
      const api = makeFakeSpritesApi();
      const handle = await connectedHandle(api);
      let releaseFirst!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
      });
      let servicePuts = 0;
      api.handlers.service = () => {
        servicePuts += 1;
        if (servicePuts === 1) {
          return new Promise((resolve) => {
            void gate.then(() => resolve(serviceReply()));
          });
        }
        return serviceReply();
      };
      const controller = new AbortController();
      const first = handle.getPreviewUrl!(3000, {
        signal: controller.signal,
      }).catch((error: unknown) => error);
      await vi.waitFor(() => expect(servicePuts).toBe(1));
      controller.abort();
      await expect(first).resolves.toMatchObject({ name: "AbortError" });
      const second = handle.getPreviewUrl!(8080).catch(
        (error: unknown) => error,
      );
      releaseFirst();
      // The service request that already started runs to completion and
      // holds the queue, but no public url_settings request may follow it.
      await expect(second).resolves.toMatchObject({ port: 8080 });
      expect(
        requestsWhere(api, (request) =>
          publishesService(request, "kubik-3000"),
        ),
        "the call aborted during its service request published the port",
      ).toEqual([]);
      expect(servicePuts).toBe(2);
      // The abandoned turn's rejection is observed, never unhandled.
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandledRejection);
    }
  });
});

describe("Fly Sprites keep-awake and usage", () => {
  it("renews the keep-awake lease for the Session TTL within the API's bounds", async () => {
    const api = makeFakeSpritesApi();
    const handle = await connectedHandle(api);
    for (const [ttlSeconds, durationMs] of [
      [30, 60_000],
      [120, 120_000],
      [3600, 3_600_000],
      [Number.NaN, 60_000],
    ] as const) {
      const renewed = await handle.renewTtl(ttlSeconds);
      expect(renewed.providerRenewed).toBe(true);
      expect(renewed.note).toBe(
        `Fly Sprites keep-awake renewed for ${durationMs / 1000}s`,
      );
      expect(api.requests.at(-1)).toMatchObject({
        method: "POST",
        path: "/v1/sprites/sprite-test/keep-awake",
        json: { duration_ms: durationMs },
      });
    }
    expect(spritesKeepAwakeDurationMs(1)).toBe(60_000);
    expect(spritesKeepAwakeDurationMs(61.2)).toBe(62_000);

    api.handlers.keepAwake = () => ({
      status: 404,
      body: { error: { code: "not_found", message: "Sprite not found." } },
    });
    const gone: unknown = await handle
      .renewTtl(60)
      .catch((caught: unknown) => caught);
    expect(isSpritesSandboxGone(gone)).toBe(true);
    api.handlers.keepAwake = () => ({
      status: 400,
      body: {
        error: { code: "invalid_keep_awake_duration", message: "Too long." },
      },
    });
    await expect(handle.renewTtl(60)).rejects.toMatchObject({
      failureClass: "setup",
      status: 400,
    });
  });

  it("reports a TTL past one lease as not renewed, holding the longest lease", async () => {
    const api = makeFakeSpritesApi();
    const handle = await connectedHandle(api);
    expect(await handle.renewTtl(7200)).toEqual({
      providerRenewed: false,
      note: "Fly Sprites keep-awake renewed for 3600s; one lease is capped at 3600s, short of the requested 7200s",
    });
    expect(api.requests.at(-1)).toMatchObject({
      method: "POST",
      json: { duration_ms: 3_600_000 },
    });
  });

  it("never shortens an active keep-awake lease", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const api = makeFakeSpritesApi();
    const handle = await connectedHandle(api);
    const leased = () =>
      (api.requests.at(-1)!.json as { duration_ms: number }).duration_ms;
    for (const [remainingMs, expectedMs] of [
      [1_800_000, 1_800_000],
      [30_000, 120_000],
      [-5_000, 120_000],
      [9_000_000, 3_600_000],
    ]) {
      api.handlers.keepAwakeLease = () => ({
        body: { keep_awake_until_ms: Date.now() + remainingMs },
      });
      await handle.renewTtl(120);
      expect(leased()).toBe(expectedMs);
      expect(api.requests.at(-2)).toMatchObject({
        method: "GET",
        path: "/v1/sprites/sprite-test/keep-awake",
      });
    }
    // An unreadable lease does not stop the renewal.
    api.handlers.keepAwakeLease = () => ({
      status: 503,
      body: { error: "unavailable" },
    });
    await handle.renewTtl(120);
    expect(leased()).toBe(120_000);
  });

  it("computes list-price cost from a final usage report and waits while it is partial", () => {
    const gibSecond = 1024 ** 3;
    const report = {
      partial: false,
      usage: [
        {
          cpu_time_sec: 3600,
          reserved_memory_byte_sec: 2 * gibSecond * 3600,
          hot_storage_byte_sec: gibSecond * 3600,
          storage_byte_sec: gibSecond * 3600,
          storage_write_requests: 1000,
        },
      ],
    };
    expect(spritesUsageFromResponse(report)).toEqual({
      costUsd: Number(
        (0.0385 + 0.04375 + 0.000683 + 0.000027 + 0.005).toFixed(6),
      ),
      exact: false,
      vcpuSeconds: 3600,
      memGiBSeconds: 7200,
      currency: "usd",
    });
    expect(spritesUsageFromResponse({ ...report, partial: true })).toBeNull();
    expect(spritesUsageFromResponse({ ...report, usage: [] })).toBeNull();
    expect(spritesUsageFromResponse({ usage: [] })).toBeNull();
    expect(spritesUsageFromResponse("not a report")).toBeNull();
    expect(
      spritesUsageFromResponse({
        partial: false,
        usage: [{ cpu_time_sec: "many" }],
      }),
    ).toBeNull();
  });

  it("finds the minute that closes the last recorded usage", () => {
    expect(
      spritesSettledUsageEndMs({
        usage: [
          { last_recorded_at: "2026-12-28T10:15:39.123Z" },
          { last_recorded_at: null },
        ],
      }),
    ).toBe(Date.parse("2026-12-28T10:16:00.000Z"));
    expect(
      spritesSettledUsageEndMs({
        usage: [{ last_recorded_at: "2026-12-28T10:15:00Z" }],
      }),
    ).toBe(Date.parse("2026-12-28T10:16:00.000Z"));
    expect(
      spritesSettledUsageEndMs({ usage: [{ last_recorded_at: null }] }),
    ).toBeNull();
    expect(spritesSettledUsageEndMs({ usage: [] })).toBeNull();
    expect(spritesSettledUsageEndMs({})).toBeNull();
  });

  it("waits out the publication delay before settling a partial report", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const api = makeFakeSpritesApi();
    const adapter = makeAdapter(api);
    const recordedAgo = (ms: number) => ({
      last_recorded_at: new Date(Date.now() - ms).toISOString(),
      cpu_time_sec: 3600,
      reserved_memory_byte_sec: 0,
      hot_storage_byte_sec: 0,
      storage_byte_sec: 0,
      storage_write_requests: 0,
    });
    for (const [ageMs, settled] of [
      [90_000, false],
      [299_000, false],
      [301_000, true],
    ] as const) {
      const bucket = recordedAgo(ageMs);
      api.requests.length = 0;
      api.handlers.usage = (_name, query) => ({
        body: { partial: !query.has("end"), usage: [bucket] },
      });
      const usage = await adapter.getUsageByRef!("sprite-delay", CREDS);
      if (settled) expect(usage).toMatchObject({ costUsd: 0.0385 });
      else expect(usage).toBeNull();
      expect(api.requests).toHaveLength(settled ? 2 : 1);
    }
    // A report that is already final needs no second query.
    api.requests.length = 0;
    api.handlers.usage = () => ({
      body: { partial: false, usage: [recordedAgo(90_000)] },
    });
    expect(await adapter.getUsageByRef!("sprite-final", CREDS)).toMatchObject({
      costUsd: 0.0385,
    });
    expect(api.requests).toHaveLength(1);
  });

  it("reads usage over a window that ends after the last recorded minute", async () => {
    const api = makeFakeSpritesApi();
    const adapter = makeAdapter(api);
    // Usage recorded 39 s into a minute that ended about ten minutes ago.
    const minuteStart = Math.floor((Date.now() - 600_000) / 60_000) * 60_000;
    const recordedAt = new Date(minuteStart + 39_000).toISOString();
    const settledEnd = new Date(minuteStart + 60_000).toISOString();
    const live = {
      partial: true,
      usage: [{ last_recorded_at: recordedAt, cpu_time_sec: 0 }],
    };
    const finalReport = {
      partial: false,
      usage: [
        {
          last_recorded_at: recordedAt,
          cpu_time_sec: 24.73,
          reserved_memory_byte_sec: 0,
          hot_storage_byte_sec: 0,
          storage_byte_sec: 0,
          storage_write_requests: 0,
        },
      ],
    };
    const queries: string[] = [];
    const answering =
      (reply: (query: URLSearchParams) => unknown): FakeHandlers["usage"] =>
      (_name, query) => {
        queries.push(query.toString());
        return { body: reply(query) };
      };
    api.handlers.usage = answering((query) =>
      query.has("end") ? finalReport : live,
    );
    const usage = await adapter.getUsageByRef!("sprite-done", CREDS);
    expect(usage).toMatchObject({
      costUsd: Number(((24.73 / 3600) * 0.0385).toFixed(6)),
      vcpuSeconds: 24.73,
    });
    expect(queries).toHaveLength(2);
    expect(queries[0]).not.toContain("end=");
    expect(queries[0]).toMatch(/^start=\d{4}-\d{2}-\d{2}T/);
    expect(queries[1]).toBe(
      `start=${queries[0].slice("start=".length)}&end=${encodeURIComponent(settledEnd)}`,
    );

    // Nothing recorded yet: one request, no settlement.
    queries.length = 0;
    api.handlers.usage = answering(() => ({ partial: true, usage: [] }));
    expect(await adapter.getUsageByRef!("sprite-new", CREDS)).toBeNull();
    expect(queries).toHaveLength(1);

    // The minute holding the last usage is still open.
    api.handlers.usage = answering(() => ({
      partial: true,
      usage: [{ last_recorded_at: new Date().toISOString() }],
    }));
    expect(await adapter.getUsageByRef!("sprite-open", CREDS)).toBeNull();
    expect(queries).toHaveLength(2);

    // Still partial once the window is closed, or the API fails.
    api.handlers.usage = answering((query) =>
      query.has("end") ? { ...finalReport, partial: true } : live,
    );
    expect(await adapter.getUsageByRef!("sprite-partial", CREDS)).toBeNull();
    api.handlers.usage = () => ({
      status: 503,
      body: { error: "unavailable" },
    });
    expect(await adapter.getUsageByRef!("sprite-error", CREDS)).toBeNull();
  });
});

describe("Fly Sprites names and error classification", () => {
  it("builds lowercase DNS-safe names the API accepts", () => {
    for (const ownerId of ["jd7ABC123456", "", "---", "run with spaces", "x"]) {
      const name = buildSpriteName("session", ownerId, 3);
      expect(name).toMatch(/^[a-z0-9][a-z0-9_-]{2,63}$/);
      expect(name).not.toContain("--");
      expect(name.length).toBeLessThanOrEqual(64);
    }
    expect(buildSpriteName("run", "jd7abc123456", 1)).toMatch(
      /^kubik-run-bc123456-1-[a-f0-9]{8}$/,
    );
  });

  it("classifies request failures and preserves errors that are already classified", () => {
    expect(classifySpritesError(new TypeError("fetch failed"))).toMatchObject({
      providerId: "sprites",
      failureClass: "infra",
      status: 502,
      message: "Sprites request failed (fetch failed)",
    });
    expect(classifySpritesError("boom")).toMatchObject({
      failureClass: "infra",
      status: 502,
    });
    expect(classifySpritesError(new RangeError("x"))).toMatchObject({
      failureClass: "infra",
      status: 502,
    });
    const passthrough = new ProviderAdapterError(
      "sprites",
      "command",
      "keep me",
      408,
    );
    expect(classifySpritesError(passthrough)).toBe(passthrough);
    expect(() =>
      classifySpritesError(new DOMException("x", "AbortError")),
    ).toThrow(DOMException);
    expect(
      isSpritesSandboxGone(
        new ProviderAdapterError("sprites", "setup", "x", 404),
      ),
    ).toBe(false);
    expect(
      isSpritesSandboxGone(
        new ProviderAdapterError("vercel", "infra", "x", 404),
      ),
    ).toBe(false);
  });

  it("reads field-scoped validation errors and a non-JSON error body", async () => {
    const api = makeFakeSpritesApi();
    const adapter = makeAdapter(api);
    api.handlers.del = () => ({
      status: 400,
      body: { errors: { name: ["must not contain --"] } },
    });
    const fieldError: unknown = await adapter
      .killByRef("sprite-x", CREDS)
      .catch((caught: unknown) => caught);
    expect(fieldError).toMatchObject({
      failureClass: "setup",
      status: 400,
      message: "must not contain --",
    });
    api.handlers.del = () => ({
      status: 502,
      text: "<html>bad gateway</html>",
    });
    await expect(adapter.killByRef("sprite-x", CREDS)).rejects.toMatchObject({
      failureClass: "infra",
      status: 502,
      message: "Sprites API HTTP 502",
    });
  });

  it("sets redirect: 'error' on every REST and streaming exec fetch so credentials never cross redirects", async () => {
    const api = makeFakeSpritesApi();
    const adapter = makeAdapter(api);

    const handle = await adapter.create(
      {
        runId: "run-redirect",
        runtime: "bash",
        timeoutSeconds: 30,
        attemptNumber: 1,
      },
      CREDS,
    );
    await handle.exec("echo hi", { timeoutSeconds: 5 });
    await adapter.getUsageByRef!(handle.nativeId, CREDS);
    await handle.kill();

    expect(api.requests.length).toBeGreaterThanOrEqual(4);
    expect(api.requests.some((req) => req.path.endsWith("/exec"))).toBe(true);
    expect(api.requests.some((req) => req.path.startsWith("/v1/usage/"))).toBe(
      true,
    );
    for (const req of api.requests) {
      expect(req.redirect).toBe("error");
    }
  });
});
