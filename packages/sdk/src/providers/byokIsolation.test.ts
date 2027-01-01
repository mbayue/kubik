// @vitest-environment node
/**
 * Shared own-key isolation contract for every Provider adapter.
 *
 * With every server environment variable of a Provider set to a distinctive
 * sentinel (keys and settings alike: regions, workspaces, teams, projects),
 * a caller passing their own credentials with `byokOnly: true` must never
 * leak a sentinel into a request URL, header or body, nor into the options a
 * vendor client factory receives. A `byokOnly` caller without credentials
 * must cause zero requests. The provider and variable lists derive from
 * `PROVIDER_BYOK_SPECS`, so a new Provider fails this table until it is
 * covered.
 */
import { describe, expect, it } from "vitest";
import { PROVIDER_BYOK_SPECS } from "../byok.js";
import {
  type ProviderCredentials,
  type ProviderId,
  type SandboxProviderAdapter,
} from "./adapter.js";
import { PROVIDER_CATALOG } from "./catalog.js";
import { createArchilAdapter } from "./archil.js";
import type { ArchilClientLike } from "./archil.js";
import { createBlaxelAdapter } from "./blaxel.js";
import { createBoatAdapter } from "./boat.js";
import { createBoxdAdapter } from "./boxd.js";
import { createDaytonaAdapter } from "./daytona.js";
import { createDockerAdapter, type DockerTransport } from "./docker.js";
import { createInstaboxAdapter } from "./instabox.js";
import { createLuxorAdapter } from "./luxor.js";
import { createModalAdapter } from "./modal.js";
import { createSmolmachinesAdapter } from "./smolmachines.js";
import { createSpritesAdapter } from "./sprites.js";
import { createVercelAdapter } from "./vercel.js";
import type { VercelClientLike } from "./vercel.js";

/** One request as the sentinel scan sees it. */
interface RecordedRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

/** The world one provider case runs against. */
interface IsolationWorld {
  adapter: SandboxProviderAdapter;
  requests: () => RecordedRequest[];
  /** Credentials and options the vendor client factory received. */
  clientOptions: () => unknown[];
}

interface ByokCase {
  provider: ProviderId;
  /** The caller's complete own credential set, without `byokOnly`. */
  ownCreds: ProviderCredentials;
  /**
   * Server env vars beyond the spec fields this provider reads (settings
   * such as a deployment region or the local Docker flags).
   */
  extraEnv?: string[];
  /** Builds the adapter over a recording transport, on the given env. */
  world: (env: Record<string, string>) => IsolationWorld;
}

const RUN_SPEC = {
  runId: "run-byok",
  attemptNumber: 1,
  timeoutSeconds: 30,
};

/** A fetch that records every request and serves one fixed happy world. */
function recordingFetch(reply: (url: string, method: string) => Response) {
  const requests: RecordedRequest[] = [];
  const fetch = async (input: unknown, init?: RequestInit) => {
    const url = typeof input === "string" ? input : String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
    let body = "";
    if (typeof init?.body === "string") body = init.body;
    else if (init?.body instanceof Uint8Array)
      body = new TextDecoder().decode(init.body);
    else if (init?.body instanceof FormData) body = "form-data";
    requests.push({ url, headers, body });
    return reply(url, method);
  };
  return { fetch, requests };
}

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/** Scans one world for any server sentinel leaking into a request. */
function expectNoSentinelInRequests(
  world: IsolationWorld,
  sentinels: string[],
  label: string,
): void {
  for (const request of world.requests()) {
    for (const sentinel of sentinels) {
      expect(
        request.url.includes(sentinel),
        `${label}: a request URL carries the server sentinel ${sentinel}`,
      ).toBe(false);
      expect(
        Object.values(request.headers).some((value) =>
          value.includes(sentinel),
        ),
        `${label}: a request header carries the server sentinel ${sentinel}`,
      ).toBe(false);
      expect(
        request.body.includes(sentinel),
        `${label}: a request body carries the server sentinel ${sentinel}`,
      ).toBe(false);
    }
  }
}

/** Scans the options vendor client factories received for a sentinel. */
function expectNoSentinelInClientOptions(
  world: IsolationWorld,
  sentinels: string[],
  label: string,
): void {
  for (const options of world.clientOptions()) {
    const text = JSON.stringify(options) ?? "undefined";
    for (const sentinel of sentinels) {
      expect(
        text.includes(sentinel),
        `${label}: a vendor client option carries the server sentinel ${sentinel}`,
      ).toBe(false);
    }
  }
}

// ---------------------------------------------------------------------------
// Provider worlds: one happy-path Run create over a recording transport,
// built on the sentinel environment the case hands in.
// ---------------------------------------------------------------------------

const DAYTONA_CONTROL = "https://app.daytona.io/api";
const BLAXEL_CONTROL = "https://api.blaxel.ai";
const INSTABOX_API = "https://api.instabox.sh";
const SMOL_API = "https://api.smolmachines.com";
const BOAT_API = "https://boat.dev";
const SPRITES_API = "https://api.sprites.dev";

const daytonaWorld = (env: Record<string, string>): IsolationWorld => {
  const { fetch, requests } = recordingFetch((url, method) => {
    if (url === `${DAYTONA_CONTROL}/sandbox` && method === "POST") {
      return json({
        id: "sbx-123",
        name: "kubik-sandbox",
        state: "started",
        labels: {},
        cpu: 2,
        memory: 4,
        toolboxProxyUrl: "https://toolbox-proxy.app.daytona.io",
      });
    }
    if (url.startsWith(`${DAYTONA_CONTROL}/sandbox?`)) {
      return json({ items: [], nextCursor: null });
    }
    return json({}, 404);
  });
  return {
    adapter: createDaytonaAdapter(fetch, env),
    requests: () => requests,
    clientOptions: () => [],
  };
};

const blaxelWorld = (env: Record<string, string>): IsolationWorld => {
  const { fetch, requests } = recordingFetch((url, method) => {
    if (url === `${BLAXEL_CONTROL}/v0/sandboxes` && method === "POST") {
      return json({
        metadata: {
          name: "kubik-sandbox",
          url: "https://run.blaxel.ai",
          labels: { "kubik-create": "nonce-1" },
        },
        spec: { timeout: "3600s" },
        status: { deployment: { status: "deployed" } },
      });
    }
    return json({}, 404);
  });
  return {
    adapter: createBlaxelAdapter(fetch, env),
    requests: () => requests,
    clientOptions: () => [],
  };
};

const instaboxWorld = (env: Record<string, string>): IsolationWorld => {
  const op = { id: "op_1", machineId: "m_1", state: "succeeded" };
  const { fetch, requests } = recordingFetch((url, method) => {
    if (url === `${INSTABOX_API}/v1/machines` && method === "POST") {
      return json(op, 202);
    }
    if (url === `${INSTABOX_API}/v1/operations/op_1`) {
      return json(op);
    }
    if (url === `${INSTABOX_API}/v1/machines/m_1` && method === "GET") {
      return json({ id: "m_1", state: "running", operationId: null });
    }
    return json({}, 404);
  });
  return {
    adapter: createInstaboxAdapter(fetch, env),
    requests: () => requests,
    clientOptions: () => [],
  };
};

const smolWorld = (env: Record<string, string>): IsolationWorld => {
  const { fetch, requests } = recordingFetch((url, method) => {
    if (url === `${SMOL_API}/v1/machines` && method === "POST") {
      return json({
        id: "mach_1",
        name: "kubik-1",
        ready: true,
        state: "started",
      });
    }
    if (url.startsWith(`${SMOL_API}/v1/machines?`)) {
      return json([]);
    }
    return json({}, 404);
  });
  return {
    adapter: createSmolmachinesAdapter(fetch, env),
    requests: () => requests,
    clientOptions: () => [],
  };
};

const boatWorld = (env: Record<string, string>): IsolationWorld => {
  const { fetch, requests } = recordingFetch((url, method) => {
    if (url === `${BOAT_API}/api/v1/sandboxes` && method === "POST") {
      return json(
        {
          ttlSeconds: 120,
          sandbox: {
            id: "bx_23456789",
            state: "ready",
            name: "kubik-1",
          },
        },
        202,
      );
    }
    return json({}, 404);
  });
  return {
    adapter: createBoatAdapter(fetch, env),
    requests: () => requests,
    clientOptions: () => [],
  };
};

const spritesWorld = (env: Record<string, string>): IsolationWorld => {
  const { fetch, requests } = recordingFetch((url, method) => {
    if (url === `${SPRITES_API}/v1/sprites` && method === "POST") {
      return json(
        { id: "id-kubik-1", name: "kubik-1", status: "running" },
        201,
      );
    }
    if (url.startsWith(`${SPRITES_API}/v1/sprites/`) && method === "GET") {
      return json({ id: "id-kubik-1", name: "kubik-1", status: "running" });
    }
    return json({}, 404);
  });
  return {
    adapter: createSpritesAdapter(fetch, env),
    requests: () => requests,
    clientOptions: () => [],
  };
};

const archilWorld = (env: Record<string, string>): IsolationWorld => {
  const clientOptions: unknown[] = [];
  const sandbox = {
    id: "sbx-archil",
    name: "kubik-1",
    status: "running",
    files: {
      uploadFile: async () => {},
      downloadFile: async () => {},
    },
    run: async () => ({
      id: "proc_1",
      output: (async function* () {})(),
      kill: async () => {},
      disconnect: async () => {},
      wait: async () => ({ status: "completed" as const, exitCode: 0 }),
    }),
    setTimeout: async () => sandbox,
    exposePort: async () => "3000-sandboxroute.archil.app",
    unexposePort: async () => {},
    delete: async () => {},
  };
  const client: ArchilClientLike = {
    sandboxes: {
      create: async () => sandbox,
      list: async () => [],
      get: async () => sandbox,
    },
  };
  return {
    adapter: createArchilAdapter(
      (creds) => {
        clientOptions.push(creds);
        return client;
      },
      env,
      async () => json({}),
    ),
    requests: () => [],
    clientOptions: () => clientOptions,
  };
};

const boxdWorld = (env: Record<string, string>): IsolationWorld => {
  const clientOptions: unknown[] = [];
  const client = {
    machines: {
      create: async () => ({ id: "m_1", name: "kubik-1" }),
      waitUntilReady: async () => ({}),
      exec: async () => ({ stdout: "", stderr: "", exitCode: 0 }),
      delete: async () => {},
    },
    close: async () => {},
  };
  return {
    adapter: createBoxdAdapter(
      ((creds: unknown) => {
        clientOptions.push(creds);
        return client;
      }) as never,
      env,
    ),
    requests: () => [],
    clientOptions: () => clientOptions,
  };
};

const luxorWorld = (env: Record<string, string>): IsolationWorld => {
  const clientOptions: unknown[] = [];
  const session = {
    id: "luxor-1",
    exec: async () => ({
      status: "completed",
      exitCode: 0,
      stdout: new Uint8Array(),
      stderr: new Uint8Array(),
    }),
    close: async () => {},
  };
  const client = {
    create: async () => session,
    get: async () => session,
    close: async () => {},
  };
  return {
    adapter: createLuxorAdapter(
      ((creds: unknown) => {
        clientOptions.push(creds);
        return client;
      }) as never,
      env,
    ),
    requests: () => [],
    clientOptions: () => clientOptions,
  };
};

const modalWorld = (env: Record<string, string>): IsolationWorld => {
  const clientOptions: unknown[] = [];
  const sandbox = {
    sandboxId: "sp-1",
    exec: async () => ({
      stdout: (async function* () {})(),
      stderr: (async function* () {})(),
      wait: async () => 0,
    }),
    filesystem: {
      writeBytes: async () => {},
      readBytes: async () => new Uint8Array(),
    },
    createConnectToken: async () => ({
      url: "https://modal.example.test/",
      token: "token",
    }),
    terminate: async () => {},
    detach: () => {},
  };
  const client = {
    apps: { fromName: async () => ({}) },
    images: { fromRegistry: () => ({}) },
    sandboxes: {
      create: async () => sandbox,
      fromId: async () => sandbox,
    },
    close: () => {},
  };
  return {
    adapter: createModalAdapter((creds) => {
      clientOptions.push(creds);
      return client;
    }, env),
    requests: () => [],
    clientOptions: () => clientOptions,
  };
};

const vercelWorld = (env: Record<string, string>): IsolationWorld => {
  const clientOptions: unknown[] = [];
  const sandbox = {
    name: "sandbox-1",
    status: "running" as const,
    expiresAt: new Date(Date.now() + 3_600_000),
    totalActiveCpuDurationMs: 0,
    currentSession: () => ({
      status: "running" as const,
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
    stop: async () => 0,
  };
  const client: VercelClientLike = {
    createSandbox: async () => sandbox,
    getSandbox: async () => sandbox,
    createLogSink: (() => ({})) as never,
  };
  return {
    adapter: createVercelAdapter((creds) => {
      clientOptions.push(creds);
      return client;
    }, env),
    requests: () => [],
    clientOptions: () => clientOptions,
  };
};

const dockerWorld = (env: Record<string, string>): IsolationWorld => {
  const encoder = new TextEncoder();
  const stream = (value: unknown) =>
    new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(JSON.stringify(value)));
        controller.close();
      },
    });
  const requests: RecordedRequest[] = [];
  const transport: DockerTransport = {
    async request(request: {
      method: string;
      path: string;
      body?: unknown;
    }): Promise<{ status: number; body: ReadableStream<Uint8Array> }> {
      requests.push({
        url: request.path,
        headers: {},
        body: JSON.stringify(request.body ?? {}),
      });
      if (request.path === "/containers/create") {
        return { status: 201, body: stream({ Id: "ctr_1" }) };
      }
      if (
        request.path.startsWith("/images/") &&
        request.path.endsWith("/json")
      ) {
        return { status: 200, body: stream({ Id: "sha256:1" }) };
      }
      if (request.path === "/containers/ctr_1/start") {
        return { status: 204, body: stream({}) };
      }
      return { status: 404, body: stream({}) };
    },
  };
  return {
    adapter: createDockerAdapter({ transport }, env),
    requests: () => requests,
    clientOptions: () => [],
  };
};

// ---------------------------------------------------------------------------
// The table
// ---------------------------------------------------------------------------

const CASES: ByokCase[] = [
  {
    provider: "daytona",
    ownCreds: { daytonaApiKey: "own-daytona-key" },
    world: daytonaWorld,
  },
  {
    provider: "blaxel",
    ownCreds: {
      blaxelApiKey: "own-blaxel-key",
      blaxelWorkspace: "own-workspace",
    },
    // The deployment region is a server setting, not a BYOK field.
    extraEnv: ["BL_REGION"],
    world: blaxelWorld,
  },
  {
    provider: "instabox",
    ownCreds: { instaboxApiKey: "own-instabox-key" },
    world: instaboxWorld,
  },
  {
    provider: "boxd",
    ownCreds: { boxdApiKey: "own-boxd-key" },
    world: boxdWorld,
  },
  {
    provider: "luxor",
    ownCreds: { luxorApiKey: "own-luxor-key" },
    world: luxorWorld,
  },
  {
    provider: "modal",
    ownCreds: {
      modalTokenId: "own-modal-id",
      modalTokenSecret: "own-modal-secret",
    },
    world: modalWorld,
  },
  {
    provider: "vercel",
    ownCreds: {
      vercelToken: "own-vercel-token",
      vercelTeamId: "own-team",
      vercelProjectId: "own-project",
    },
    world: vercelWorld,
  },
  {
    provider: "sprites",
    ownCreds: { spritesToken: "own-sprites-token" },
    world: spritesWorld,
  },
  {
    provider: "archil",
    ownCreds: {
      archilApiKey: "own-archil-key",
      archilRegion: "aws-us-east-1",
    },
    world: archilWorld,
  },
  {
    provider: "boat",
    ownCreds: { boatApiKey: "own-boat-key" },
    world: boatWorld,
  },
  {
    provider: "smolmachines",
    ownCreds: { smolmachinesApiKey: "own-smol-key" },
    world: smolWorld,
  },
  {
    provider: "docker",
    ownCreds: {
      dockerEnabled: true,
      dockerHost: "tcp://own-docker-host:2375",
      dockerDefaultImage: "own-image:1",
    },
    extraEnv: ["KUBIK_DOCKER_ENABLED", "DOCKER_HOST", "KUBIK_DOCKER_IMAGE"],
    world: dockerWorld,
  },
];

/** The server environment of one provider: every sentinel variable. */
function sentinelEnvFor(provider: ProviderId): Record<string, string> {
  const spec = PROVIDER_BYOK_SPECS.find(
    (entry) => entry.providerId === provider,
  );
  const vars: string[] = [];
  if (spec) {
    vars.push(...spec.fields.map((field) => field.standaloneEnv));
  }
  const entry = CASES.find((item) => item.provider === provider);
  if (entry?.extraEnv) vars.push(...entry.extraEnv);
  const env: Record<string, string> = {};
  for (const name of vars) env[name] = `sentinel-${name.toLowerCase()}-value`;
  return env;
}

describe("Provider own-key isolation contract", () => {
  it("covers every BYOK spec Provider, so a new Provider fails until added", () => {
    const covered = new Set(CASES.map((entry) => entry.provider));
    const missing = PROVIDER_BYOK_SPECS.filter(
      (spec) => !covered.has(spec.providerId),
    ).map((spec) => spec.providerId);
    expect(
      missing,
      "spec Providers missing from the own-key isolation table",
    ).toEqual([]);
  });

  it("derives every provider's sentinel environment from the spec fields", () => {
    // Every spec field's environment variable must appear in that provider's
    // sentinel set, so an adapter reading a spec variable off the server
    // environment cannot pass unnoticed.
    for (const spec of PROVIDER_BYOK_SPECS) {
      const env = sentinelEnvFor(spec.providerId);
      for (const field of spec.fields) {
        expect(env[field.standaloneEnv]).toBeDefined();
      }
    }
  });

  it("covers every catalog Provider with a case", () => {
    const covered = new Set(CASES.map((entry) => entry.provider));
    const missing = PROVIDER_CATALOG.filter(
      (provider) => !covered.has(provider.id),
    ).map((provider) => provider.id);
    expect(missing).toEqual([]);
  });

  it.each(CASES.map((entry) => [entry.provider, entry] as const))(
    "%s keeps every server sentinel off an own-key create",
    async (provider, entry) => {
      const env = sentinelEnvFor(provider);
      const sentinels = Object.values(env);
      expect(sentinels.length).toBeGreaterThan(0);
      const world = entry.world(env);
      const handle = await world.adapter.create(RUN_SPEC, {
        ...entry.ownCreds,
        byokOnly: true,
      });
      expect(handle.nativeId).toBeTruthy();
      expectNoSentinelInRequests(world, sentinels, provider);
      expectNoSentinelInClientOptions(world, sentinels, provider);
    },
    10_000,
  );

  it.each(CASES.map((entry) => [entry.provider, entry] as const))(
    "%s makes zero requests when byokOnly is set without caller credentials",
    async (provider, entry) => {
      const env = sentinelEnvFor(provider);
      const world = entry.world(env);
      await expect(
        world.adapter.create(RUN_SPEC, { byokOnly: true }),
      ).rejects.toMatchObject({ failureClass: "setup" });
      expect(world.requests()).toEqual([]);
      expect(world.clientOptions()).toEqual([]);
    },
    10_000,
  );
});
