// @vitest-environment node
/// <reference types="node" />
import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import {
  assertRemoteByteCountWithinLimit,
  assertRemoteRegularFileProbeWithinLimit,
  buildRemoteRegularFileSizeProbeCommand,
  CAPABILITIES,
  type ProviderCredentials,
  type ProviderDescriptor,
  type ProviderId,
  type SandboxProviderAdapter,
  type SessionSandboxHandle,
} from "./adapter.js";
import {
  ADAPTER_METHOD_CAPABILITIES,
  PROVIDER_CATALOG,
  PROVIDER_METADATA_CAPABILITIES,
  validatePreviewAccessContract,
  validateProviderAdapterContract,
} from "./catalog.js";
import { createBlaxelAdapter, type BlaxelFetch } from "./blaxel.js";
import { createBoatAdapter } from "./boat.js";
import { createDockerAdapter } from "./docker.js";
import { createBoxdAdapter, type BoxdClientLike } from "./boxd.js";
import {
  createDaytonaAdapter,
  type DaytonaClientLike,
  type DaytonaSandboxLike,
} from "./daytona.js";
import {
  buildBoundedLogSlicePollCommand,
  parseBoundedLogSliceOutput,
  sanitizeDetachedLogToken,
  wrapDetachedCommandWithLogFiles,
} from "./detachedLogs.js";
import { createInstaboxAdapter } from "./instabox.js";
import {
  createLuxorAdapter,
  type LuxorClientLike,
  type LuxorSessionLike,
} from "./luxor.js";
import {
  createModalAdapter,
  type ModalClientLike,
  type ModalSandboxLike,
} from "./modal.js";
import {
  createVercelAdapter,
  type VercelClientLike,
  type VercelSandboxLike,
  type VercelSessionLike,
} from "./vercel.js";
import {
  createArchilAdapter,
  type ArchilClientLike,
  type ArchilSandboxLike,
} from "./archil.js";
import { createSmolmachinesAdapter } from "./smolmachines.js";
import { createSpritesAdapter, type SpritesFetch } from "./sprites.js";

function catalogDescriptor(id: ProviderId): ProviderDescriptor {
  const descriptor = PROVIDER_CATALOG.find((entry) => entry.id === id);
  if (!descriptor) {
    throw new Error(`No catalog entry for ${id}`);
  }
  return descriptor;
}

/** A complete, conforming Session handle used by the negative tests. */
function makeMockSessionHandle(): SessionSandboxHandle {
  return {
    nativeId: "mock-session",
    exec: async () => ({ exitCode: 0, stdout: "", stderr: "", durationMs: 1 }),
    kill: async () => {},
    startDetached: async () => ({ remoteCommandRef: "mock-cmd" }),
    pollDetached: async () => ({
      status: "exited",
      exitCode: 0,
      stdoutChunk: "",
      stderrChunk: "",
      nextStdoutOffset: 0,
      nextStderrOffset: 0,
    }),
    killDetached: async () => {},
    writeFile: async () => {},
    readFile: async () => new Uint8Array(),
    uploadArchive: async () => {},
    downloadArchive: async () => new Uint8Array(),
    renewTtl: async () => ({ providerRenewed: true }),
    getPreviewUrl: async () => ({
      url: "https://preview.example.test",
      expiresAt: null,
      access: "public",
      port: 8080,
    }),
  };
}

/** Removes methods at runtime to simulate a handle that violates the contract. */
function removeMethods(
  handle: SessionSandboxHandle,
  methods: string[],
): SessionSandboxHandle {
  const record = handle as unknown as Record<string, unknown>;
  for (const method of methods) {
    delete record[method];
  }
  return record as unknown as SessionSandboxHandle;
}

function makeStubAdapter(
  descriptor: ProviderDescriptor,
  options: { sessionCreate?: boolean } = {},
): SandboxProviderAdapter {
  return {
    descriptor,
    configured: () => true,
    create: async () => {
      throw new Error("stub adapter create is not implemented");
    },
    killByRef: async () => {},
    ...(options.sessionCreate
      ? { createSessionSandbox: async () => makeMockSessionHandle() }
      : {}),
  };
}

interface RealAdapterCase {
  id: ProviderId;
  adapter: SandboxProviderAdapter;
  handle: SessionSandboxHandle;
}

async function connectHandle(
  adapter: SandboxProviderAdapter,
  sandboxRef: string,
  creds: ProviderCredentials,
): Promise<SessionSandboxHandle> {
  const connect = adapter.connectSessionSandbox?.bind(adapter);
  if (!connect) {
    throw new Error(
      `Adapter ${adapter.descriptor.id} does not implement connectSessionSandbox`,
    );
  }
  return await connect(sandboxRef, creds);
}

async function buildDaytonaCase(): Promise<RealAdapterCase> {
  const sandbox: DaytonaSandboxLike = {
    id: "dt-contract-session",
    process: {
      executeCommand: async () => ({ exitCode: 0, result: "" }),
    },
    fs: { downloadFile: async () => "" },
    delete: async () => {},
  };
  const client: DaytonaClientLike = {
    create: async () => sandbox,
    get: async () => sandbox,
    list: async function* () {},
  };
  const adapter = createDaytonaAdapter(
    undefined,
    {},
    { clientFactory: async () => client },
  );
  const handle = await connectHandle(adapter, sandbox.id, {
    daytonaApiKey: "dt_contract_test",
  });
  return { id: "daytona", adapter, handle };
}

const BLAXEL_CONTRACT_CREDS = {
  blaxelApiKey: "bl_contract_test",
  blaxelWorkspace: "ws_contract_test",
};
const blaxelEncoder = new TextEncoder();

/**
 * A Blaxel API that boots one sandbox and runs whatever a probe replies to
 * each command. `onProbe` sees every command; `onFileRead` fires when a file
 * is downloaded, which a size probe that fails closed must prevent.
 */
function makeBlaxelProbeFetch(
  onProbe: (
    command: string,
  ) => Promise<{ exitCode: number; stdout: string; stderr?: string }>,
  options: {
    onFileRead?: () => void;
    status?: () => { status: string; exitCode: number | null };
  } = {},
): BlaxelFetch {
  const name = "kubik-contract-1";
  const base = `https://run.blaxel.ai/ws_contract_test/sandboxes/${name}`;
  const record = {
    metadata: { name, url: base },
    spec: { runtime: { image: "blaxel/base-image:latest", memory: 2048 } },
    status: "DEPLOYED",
  };
  return async (input, init) => {
    const url = new URL(input);
    if (url.origin === "https://api.blaxel.ai") {
      if (init.method === "POST" && url.pathname === "/v0/sandboxes") {
        return Response.json(record);
      }
      if (init.method === "GET" && url.pathname === `/v0/sandboxes/${name}`) {
        return Response.json(record);
      }
    }
    const path = url.pathname.slice(
      `/ws_contract_test/sandboxes/${name}`.length,
    );
    const body =
      typeof init.body === "string"
        ? (JSON.parse(init.body) as { command: string })
        : undefined;
    if (init.method === "POST" && path === "/process") {
      const command = body?.command ?? "";
      const probed = await onProbe(command);
      const result = {
        pid: "99",
        name: body && (body as { name?: string }).name,
        status: "completed",
        exitCode: probed.exitCode,
        stdout: probed.stdout,
        stderr: probed.stderr ?? "",
      };
      return Response.json(result);
    }
    if (init.method === "GET" && /^\/process\/[^/]+$/.test(path)) {
      return Response.json(
        options.status?.() ?? { status: "completed", exitCode: 0 },
      );
    }
    if (init.method === "GET" && path.startsWith("/filesystem/")) {
      options.onFileRead?.();
      return new Response(blaxelEncoder.encode("bytes"), { status: 200 });
    }
    return Response.json({ error: "not found" }, { status: 404 });
  };
}

async function buildBlaxelCase(): Promise<RealAdapterCase> {
  const adapter = createBlaxelAdapter(
    makeBlaxelProbeFetch(async () => ({ exitCode: 0, stdout: "" })),
    {},
  );
  const handle = await connectHandle(
    adapter,
    "kubik-contract-1",
    BLAXEL_CONTRACT_CREDS,
  );
  return { id: "blaxel", adapter, handle };
}

async function buildInstaboxCase(): Promise<RealAdapterCase> {
  // InstaBox is a plain `fetch` REST adapter, so the contract case connects
  // through a stubbed machine read and makes no live request.
  const fetch = vi.fn<typeof globalThis.fetch>(async (input) => {
    const url = new URL(
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.href
          : input.url,
    );
    if (url.pathname === "/v1/machines/ib-contract-session") {
      return Response.json({
        id: "ib-contract-session",
        state: "running",
        operationId: null,
      });
    }
    return new Response(
      JSON.stringify({
        error: { code: "not_found", message: "route not found" },
      }),
      { status: 404, headers: { "Content-Type": "application/json" } },
    );
  });
  const adapter = createInstaboxAdapter(fetch, {});
  const handle = await connectHandle(adapter, "ib-contract-session", {
    instaboxApiKey: "ibk_contract_test",
  });
  expect(fetch).toHaveBeenCalledTimes(1);
  return { id: "instabox", adapter, handle };
}

async function buildBoxdCase(): Promise<RealAdapterCase> {
  const client: BoxdClientLike = {
    machines: {
      create: async () => {
        throw new Error("not implemented in mock");
      },
      waitUntilReady: async () => {},
      exec: async () => {
        throw new Error("not implemented in mock");
      },
      delete: async () => {},
    },
    close: async () => {},
  };
  const adapter = createBoxdAdapter(async () => client, {});
  const handle = await connectHandle(adapter, "bxd-contract-session", {
    boxdApiKey: "bxd_contract_test",
  });
  return { id: "boxd", adapter, handle };
}

async function buildLuxorCase(): Promise<RealAdapterCase> {
  const session: LuxorSessionLike = {
    id: "lx-contract-session",
    timeoutAt: new Date("2026-12-26T01:00:00Z"),
    exec: async () => {
      throw new Error("not implemented in mock");
    },
    writeFile: async () => {},
    readFile: async () => {
      throw new Error("not implemented in mock");
    },
    stat: async () => {
      throw new Error("not implemented in mock");
    },
    extend: async () => {},
    refresh: async () => {},
    release: () => {},
    close: async () => {},
  };
  const client: LuxorClientLike = {
    create: async () => {
      throw new Error("not implemented in mock");
    },
    get: async () => session,
    getSessionCost: async () => {
      throw new Error("not implemented in mock");
    },
    close: () => {},
  };
  const adapter = createLuxorAdapter(async () => client, {});
  const handle = await connectHandle(adapter, session.id, {
    luxorApiKey: "lx_contract_test",
  });
  return { id: "luxor", adapter, handle };
}

function makeModalClient(sandbox: ModalSandboxLike): ModalClientLike {
  return {
    apps: { fromName: async () => ({}) },
    images: { fromRegistry: (tag) => tag },
    sandboxes: {
      create: async () => sandbox,
      fromId: async () => sandbox,
    },
  };
}

function makeModalSandbox(
  overrides: Partial<ModalSandboxLike> = {},
): ModalSandboxLike {
  return {
    sandboxId: "sb-contract-session",
    exec: async () => {
      throw new Error("not implemented in mock");
    },
    filesystem: {
      writeBytes: async () => {},
      readBytes: async () => new Uint8Array(),
    },
    createConnectToken: async () => {
      throw new Error("not implemented in mock");
    },
    terminate: async () => {},
    ...overrides,
  };
}

const MODAL_CONTRACT_CREDS = {
  modalTokenId: "ak-contract-test",
  modalTokenSecret: "as-contract-test",
};

async function buildModalCase(): Promise<RealAdapterCase> {
  const client = makeModalClient(makeModalSandbox());
  const adapter = createModalAdapter(() => client, {});
  const handle = await connectHandle(
    adapter,
    "sb-contract-session",
    MODAL_CONTRACT_CREDS,
  );
  return { id: "modal", adapter, handle };
}

function makeVercelSession(
  overrides: Partial<VercelSessionLike> = {},
): VercelSessionLike {
  return {
    status: "running",
    vcpus: 1,
    memory: 2048,
    region: "iad1",
    duration: undefined,
    activeCpuUsageMs: undefined,
    routes: [],
    runCommand: async () => {
      throw new Error("not implemented in mock");
    },
    extendTimeout: async () => {},
    writeFiles: async () => {},
    readFileToBuffer: async () => new Uint8Array(),
    domain: (port) => `https://sb-${port}.vercel.run`,
    ...overrides,
  };
}

function makeVercelSandbox(
  overrides: Partial<VercelSandboxLike> = {},
): VercelSandboxLike {
  const session = makeVercelSession();
  return {
    name: "kubik-session-contract",
    status: "running",
    expiresAt: new Date(Date.now() + 3_600_000),
    totalActiveCpuDurationMs: undefined,
    currentSession: () => session,
    update: async () => {},
    stop: async () => {},
    ...overrides,
  };
}

function makeVercelClient(sandbox: VercelSandboxLike): VercelClientLike {
  return {
    createSandbox: async () => sandbox,
    getSandbox: async () => sandbox,
    createLogSink: (onChunk) => ({ write: (chunk: string) => onChunk(chunk) }),
  };
}

const VERCEL_CONTRACT_CREDS = {
  vercelToken: "vcp_contract_test_token_0123456789",
  vercelTeamId: "team_contract_test",
  vercelProjectId: "prj_contract_test",
};

async function buildVercelCase(): Promise<RealAdapterCase> {
  const client = makeVercelClient(makeVercelSandbox());
  const adapter = createVercelAdapter(() => client, {});
  const handle = await connectHandle(
    adapter,
    "kubik-session-contract",
    VERCEL_CONTRACT_CREDS,
  );
  return { id: "vercel", adapter, handle };
}

const SPRITES_CONTRACT_CREDS = {
  spritesToken: "sprites_contract_test_token_0123456789",
};

/** A Sprites API that answers the connect check and runs whatever a probe replies. */
function makeSpritesProbeFetch(
  onProbe: () => Promise<{ exitCode: number; stdout: string }>,
  onSlice: () => void,
): SpritesFetch {
  return async (input, init) => {
    if (!input.endsWith("/exec")) {
      return new Response(
        JSON.stringify({ name: "kubik-sprites-contract", status: "running" }),
        { status: 200 },
      );
    }
    // The adapter sends an exec as JSON text; a form is not what this probe reads.
    if (typeof init?.body !== "string") {
      throw new Error("expected the exec body as JSON text");
    }
    const body = JSON.parse(init.body) as { command?: string };
    if (body.command?.startsWith("tail -c +")) onSlice();
    const probed = await onProbe();
    const events = [
      { type: "exec_status", status: "running" },
      {
        type: "stdout",
        data: Buffer.from(probed.stdout).toString("base64"),
        encoding: "base64",
      },
      { type: "exec", exit_status: probed.exitCode },
    ];
    return new Response(
      events.map((event) => JSON.stringify(event)).join("\n") + "\n",
      {
        status: 200,
      },
    );
  };
}

async function buildSpritesCase(): Promise<RealAdapterCase> {
  const adapter = createSpritesAdapter(
    makeSpritesProbeFetch(
      async () => ({ exitCode: 0, stdout: "" }),
      () => {},
    ),
    {},
  );
  const handle = await connectHandle(
    adapter,
    "kubik-sprites-contract",
    SPRITES_CONTRACT_CREDS,
  );
  return { id: "sprites", adapter, handle };
}

const ARCHIL_CONTRACT_CREDS = {
  archilApiKey: "key-contract-test-0123456789abcdef",
  archilRegion: "aws-us-east-1",
};

/** An Archil client whose sandbox runs whatever a probe replies. */
function makeArchilProbeSandbox(
  onProbe: () => Promise<{ exitCode: number; stdout: string }>,
): { sandbox: ArchilSandboxLike; downloaded: () => boolean } {
  let downloaded = false;
  const sandbox: ArchilSandboxLike = {
    id: "sb-contract-session",
    name: "kubik-archil-contract",
    status: "running",
    files: {
      uploadFile: async () => {},
      downloadFile: async () => {
        downloaded = true;
      },
    },
    run: async () => ({
      id: "process_contract",
      output: (async function* () {
        const probed = await onProbe();
        yield {
          stream: "stdout" as const,
          offset: 0,
          data: new TextEncoder().encode(probed.stdout),
        };
      })(),
      kill: async () => {},
      disconnect: async () => {},
      wait: async () => {
        const probed = await onProbe();
        return { status: "completed" as const, exitCode: probed.exitCode };
      },
    }),
    setTimeout: async () => sandbox,
    exposePort: async () => "3000-route.prod-aws-us-east-1-green.archil.app",
    unexposePort: async () => {},
    delete: async () => {},
  };
  return { sandbox, downloaded: () => downloaded };
}

function makeArchilClient(sandbox: ArchilSandboxLike): ArchilClientLike {
  return {
    sandboxes: {
      create: async () => sandbox,
      list: async () => [],
      get: async () => sandbox,
    },
  };
}

async function buildArchilCase(): Promise<RealAdapterCase> {
  const { sandbox } = makeArchilProbeSandbox(async () => ({
    exitCode: 0,
    stdout: "",
  }));
  const adapter = createArchilAdapter(
    () => makeArchilClient(sandbox),
    {},
    async () => new Response("{}", { status: 404 }),
  );
  const handle = await connectHandle(
    adapter,
    "sb-contract-session",
    ARCHIL_CONTRACT_CREDS,
  );
  return { id: "archil", adapter, handle };
}

/** One case per real adapter that serves Preview URLs, on contract-safe mocks. */
async function buildRealAdapterCases(): Promise<RealAdapterCase[]> {
  return [
    await buildDaytonaCase(),
    await buildBlaxelCase(),
    await buildInstaboxCase(),
    await buildBoxdCase(),
    await buildLuxorCase(),
    await buildModalCase(),
    await buildVercelCase(),
    await buildSpritesCase(),
    await buildArchilCase(),
  ];
}

describe("capability partition", () => {
  it("splits CAPABILITIES into adapter-method and metadata classes with no overlap and no omission", () => {
    const methodSet = new Set<string>(ADAPTER_METHOD_CAPABILITIES);
    const metadataSet = new Set<string>(PROVIDER_METADATA_CAPABILITIES);
    expect([...methodSet].filter((c) => metadataSet.has(c))).toEqual([]);
    expect([...methodSet].sort()).toEqual([
      "background",
      "custom-image",
      "ports",
    ]);
    expect([...metadataSet].sort()).toEqual([
      "fault-injection",
      "gpu",
      "pause",
    ]);
    const union = new Set([...methodSet, ...metadataSet]);
    expect(union.size).toBe(CAPABILITIES.length);
    for (const capability of CAPABILITIES) {
      expect(union.has(capability), `capability ${capability}`).toBe(true);
    }
  });
});

describe("validateProviderAdapterContract with catalog adapters", () => {
  it("accepts the local Docker adapter with detached commands and no ports", async () => {
    const adapter = createDockerAdapter({}, {});
    const handle = await connectHandle(adapter, "docker-test", {
      dockerEnabled: true,
    });
    expect(typeof handle.getPreviewUrl).toBe("undefined");
    expect(() =>
      validateProviderAdapterContract(adapter, handle),
    ).not.toThrow();
  });

  it("accepts the boat.dev adapter with detached commands and no ports", async () => {
    const adapter = createBoatAdapter(undefined, {});
    const handle = await connectHandle(adapter, "bx_23456789", {
      boatApiKey: "test-key",
    });
    expect(typeof handle.getPreviewUrl).toBe("undefined");
    expect(() =>
      validateProviderAdapterContract(adapter, handle),
    ).not.toThrow();
  });

  it("accepts the Smol Machines adapter with Preview URLs and detached commands", async () => {
    const fetch = vi.fn(async () =>
      Response.json({ id: "machine-1", state: "started" }),
    );
    const adapter = createSmolmachinesAdapter(fetch, {});
    const handle = await connectHandle(adapter, "machine-1", {
      smolmachinesApiKey: "test-key",
    });
    expect(typeof handle.getPreviewUrl).toBe("function");
    // A connect makes no request, so it cannot learn the machine's fixed TTL
    // and reports no hard deadline.
    expect(handle.hardDeadlineAt).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    expect(() =>
      validateProviderAdapterContract(adapter, handle),
    ).not.toThrow();
  });

  it("accepts the nine real adapters with Preview URLs and their Session handles", async () => {
    const cases = await buildRealAdapterCases();
    expect(cases.map((c) => c.id).sort()).toEqual([
      "archil",
      "blaxel",
      "boxd",
      "daytona",
      "instabox",
      "luxor",
      "modal",
      "sprites",
      "vercel",
    ]);
    for (const { id, adapter, handle } of cases) {
      expect(typeof handle.getPreviewUrl, `${id} getPreviewUrl`).toBe(
        "function",
      );
      expect(typeof handle.startDetached, `${id} startDetached`).toBe(
        "function",
      );
      expect(typeof handle.pollDetached, `${id} pollDetached`).toBe("function");
      expect(typeof handle.killDetached, `${id} killDetached`).toBe("function");
      expect(
        () => validateProviderAdapterContract(adapter),
        `${id} adapter alone`,
      ).not.toThrow();
      expect(
        () => validateProviderAdapterContract(adapter, handle),
        `${id} adapter with handle`,
      ).not.toThrow();
    }
  });
});

describe("validateProviderAdapterContract rejections", () => {
  it("throws when the descriptor id is not in the catalog", () => {
    const descriptor = {
      ...catalogDescriptor("daytona"),
      id: "unknown-provider" as ProviderId,
    };
    expect(() =>
      validateProviderAdapterContract(makeStubAdapter(descriptor)),
    ).toThrow(/not present in PROVIDER_CATALOG/);
  });

  it.each([
    ["name", (d: ProviderDescriptor) => ({ ...d, name: "Daytona Impostor" })],
    [
      "imageKind",
      (d: ProviderDescriptor) => ({
        ...d,
        imageKind: "provider-template" as const,
      }),
    ],
    [
      "defaultSize",
      (d: ProviderDescriptor) => ({
        ...d,
        defaultSize: { vcpu: 99, memoryGb: 99 },
      }),
    ],
    [
      "pricing.hourlyUsd",
      (d: ProviderDescriptor) => ({
        ...d,
        pricing: { ...d.pricing, hourlyUsd: 999 },
      }),
    ],
  ])(
    "throws when the descriptor %s diverges from the catalog",
    (_field, mutate) => {
      const descriptor = mutate(catalogDescriptor("daytona"));
      expect(() =>
        validateProviderAdapterContract(makeStubAdapter(descriptor)),
      ).toThrow(/diverges from PROVIDER_CATALOG/);
    },
  );

  it("throws when sizeTable.default diverges from defaultSize and pricing.hourlyUsd", () => {
    const base = catalogDescriptor("daytona");
    const descriptor: ProviderDescriptor = {
      ...base,
      sizeTable: {
        ...base.sizeTable,
        default: { ...base.sizeTable.default, vcpu: 3, memoryGb: 5 },
      },
    };
    expect(() =>
      validateProviderAdapterContract(makeStubAdapter(descriptor)),
    ).toThrow(/sizeTable\.default 3vCPU\/5GB != defaultSize/);
  });

  it("throws when sizeTable.default.hourlyUsd diverges from pricing.hourlyUsd", () => {
    const base = catalogDescriptor("blaxel");
    const descriptor: ProviderDescriptor = {
      ...base,
      sizeTable: {
        ...base.sizeTable,
        default: { ...base.sizeTable.default, hourlyUsd: 0.5 },
      },
      pricing: { ...base.pricing, hourlyUsd: 0.5 },
    };
    expect(() =>
      validateProviderAdapterContract(makeStubAdapter(descriptor)),
    ).toThrow(
      /sizeTable\.default 1vCPU\/2GB\/0\.5USD != catalog 1vCPU\/2GB\/0\.083USD/,
    );
  });

  it("throws when descriptor capabilities diverge from the catalog", () => {
    const base = catalogDescriptor("daytona");
    const descriptor: ProviderDescriptor = {
      ...base,
      capabilities: [...base.capabilities, "fault-injection"],
    };
    expect(() =>
      validateProviderAdapterContract(makeStubAdapter(descriptor)),
    ).toThrow(
      /capabilities \["background", "fault-injection", "pause", "ports"\] != catalog/,
    );
  });

  it("throws when descriptor capabilities drop a catalog capability", () => {
    const base = catalogDescriptor("instabox");
    const descriptor: ProviderDescriptor = {
      ...base,
      capabilities: base.capabilities.filter((c) => c !== "gpu"),
    };
    expect(() =>
      validateProviderAdapterContract(makeStubAdapter(descriptor)),
    ).toThrow(/capabilities \["background", "pause", "ports"\] != catalog/);
  });

  it("throws when the descriptor preview matrix diverges from the catalog", () => {
    const base = catalogDescriptor("daytona");
    const descriptor: ProviderDescriptor = {
      ...base,
      preview: { auto: "public", signed: false, public: true },
    };
    expect(() =>
      validateProviderAdapterContract(makeStubAdapter(descriptor)),
    ).toThrow(
      /preview \{ auto: "public", signed: false, public: true \} != catalog/,
    );
  });

  it("throws when an oci adapter does not implement createSessionSandbox", () => {
    const adapter = makeStubAdapter(catalogDescriptor("daytona"));
    expect(() => validateProviderAdapterContract(adapter)).toThrow(
      /createSessionSandbox/,
    );
  });

  it("throws when custom-image is declared on a provider-template adapter", () => {
    const base = catalogDescriptor("blaxel");
    const descriptor = {
      ...base,
      capabilities: [...base.capabilities, "custom-image" as const],
    };
    expect(() =>
      validateProviderAdapterContract(makeStubAdapter(descriptor)),
    ).toThrow(/custom-image/);
  });

  it("throws when ports is declared but the handle lacks getPreviewUrl", () => {
    const adapter = makeStubAdapter(catalogDescriptor("daytona"), {
      sessionCreate: true,
    });
    const handle = makeMockSessionHandle();
    delete handle.getPreviewUrl;
    expect(() => validateProviderAdapterContract(adapter, handle)).toThrow(
      /declares the "ports" capability but the Session handle does not implement getPreviewUrl/,
    );
  });

  it("throws when the handle implements getPreviewUrl but ports is not declared", () => {
    // boat.dev matches its catalog entry and offers no ports, so the Session
    // handle is the only side out of contract.
    const adapter = makeStubAdapter(catalogDescriptor("boat"), {
      sessionCreate: true,
    });
    expect(() =>
      validateProviderAdapterContract(adapter, makeMockSessionHandle()),
    ).toThrow(
      /does not declare the "ports" capability but the Session handle implements getPreviewUrl/,
    );
  });

  it("throws when background is declared but the detached methods are missing", () => {
    const adapter = makeStubAdapter(catalogDescriptor("daytona"), {
      sessionCreate: true,
    });
    const handle = removeMethods(makeMockSessionHandle(), [
      "startDetached",
      "pollDetached",
      "killDetached",
    ]);
    expect(() => validateProviderAdapterContract(adapter, handle)).toThrow(
      /startDetached, pollDetached, killDetached/,
    );
  });
});

describe("Preview access contract", () => {
  // The catalog holds no violation, and validateProviderAdapterContract
  // reports a descriptor that diverges from its entry before it checks the
  // contract, so each refusal is checked against the contract check itself.
  it("rejects ports without a Preview access matrix", () => {
    const descriptor = { ...catalogDescriptor("daytona"), preview: null };
    expect(() => validatePreviewAccessContract(descriptor)).toThrow(
      /declares the "ports" capability but its preview is null/,
    );
  });

  it("rejects a Preview access matrix without ports", () => {
    const base = catalogDescriptor("daytona");
    const descriptor = {
      ...base,
      capabilities: base.capabilities.filter((c) => c !== "ports"),
    };
    expect(() => validatePreviewAccessContract(descriptor)).toThrow(
      /does not declare the "ports" capability but its preview is \{ auto: "signed", signed: true, public: true \}/,
    );
  });

  it.each([
    ["signed", { auto: "signed", signed: false, public: true }],
    ["public", { auto: "public", signed: true, public: false }],
  ] as const)(
    'rejects "auto" resolving to %s access the Provider does not serve',
    (_access, preview) => {
      const descriptor = { ...catalogDescriptor("daytona"), preview };
      expect(() => validatePreviewAccessContract(descriptor)).toThrow(
        new RegExp(
          `resolves "auto" to "${preview.auto}" access it declares the Provider cannot serve`,
        ),
      );
    },
  );

  it("is enforced on a descriptor that matches its catalog entry", () => {
    // A stub descriptor copies the catalog entry, so bending the shared entry
    // puts the same violation on both sides and only the contract check can
    // see it. The stub is otherwise conforming.
    const entry = catalogDescriptor("daytona");
    const original = entry.preview;
    entry.preview = null;
    try {
      expect(() =>
        validateProviderAdapterContract(
          makeStubAdapter({ ...entry }, { sessionCreate: true }),
          makeMockSessionHandle(),
        ),
      ).toThrow(/declares the "ports" capability but its preview is null/);
    } finally {
      entry.preview = original;
    }
  });

  it("rejects, with preview_unsupported, each access the preview matrix marks unsupported", async () => {
    const smolFetch = vi.fn(async () =>
      Response.json({ id: "machine-1", state: "started" }),
    );
    const smol = createSmolmachinesAdapter(smolFetch, {});
    const cases: RealAdapterCase[] = [
      ...(await buildRealAdapterCases()),
      {
        id: "smolmachines",
        adapter: smol,
        handle: await connectHandle(smol, "machine-1", {
          smolmachinesApiKey: "test-key",
        }),
      },
    ];
    const refused: string[] = [];
    for (const { id, adapter, handle } of cases) {
      const preview = adapter.descriptor.preview;
      if (!preview) continue;
      for (const access of ["signed", "public"] as const) {
        if (preview[access]) continue;
        await expect(
          handle.getPreviewUrl!(3000, { access }),
          `${id} ${access}`,
        ).rejects.toMatchObject({
          status: 422,
          code: "preview_unsupported",
          // Only the access refusal names the Preview URLs. A mock that lacks
          // an SDK API reports that API instead, with the same code.
          message: expect.stringContaining("preview URLs"),
        });
        refused.push(`${id} ${access}`);
      }
    }
    expect(refused).toEqual([
      "boxd signed",
      "luxor signed",
      "modal public",
      "vercel signed",
      "sprites signed",
      "archil signed",
      "smolmachines public",
    ]);
    // Smol Machines refuses before any request.
    expect(smolFetch).not.toHaveBeenCalled();
  });
});

describe("provider boundary isolation", () => {
  it("keeps every non-test provider module free of Convex imports", () => {
    const providersDir = import.meta.dirname;
    const files = fs
      .readdirSync(providersDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isFile() &&
          entry.name.endsWith(".ts") &&
          !entry.name.endsWith(".test.ts"),
      )
      .map((entry) => entry.name);
    expect(files.length).toBeGreaterThan(0);
    const importSpecifier = /(?:\bfrom|\bimport)\s*\(?\s*["']([^"']+)["']/g;
    for (const file of files) {
      const source = fs.readFileSync(path.join(providersDir, file), "utf8");
      for (const match of source.matchAll(importSpecifier)) {
        const specifier = match[1] ?? "";
        const isConvex =
          specifier === "convex" ||
          specifier.startsWith("convex/") ||
          specifier.startsWith("@convex-dev/") ||
          specifier.includes("../convex");
        expect(isConvex, `${file} imports ${specifier}`).toBe(false);
      }
    }
  });
});

describe("remote file regular-file size probe guard", () => {
  it("rejects NONREGULAR probe output with 400 and permits MISSING or within-limit byte counts", () => {
    const cmd = buildRemoteRegularFileSizeProbeCommand("'/tmp/kubik-fifo'");
    expect(cmd).toContain("printf 'MISSING\\n'");
    expect(cmd).toContain("printf 'NONREGULAR\\n'");
    expect(cmd).toContain("wc -c < '/tmp/kubik-fifo'");

    expect(() =>
      assertRemoteByteCountWithinLimit("MISSING\n", 1024, "daytona", "Archive"),
    ).toThrow(/Unable to verify archive size/);
    expect(() =>
      assertRemoteByteCountWithinLimit("", 1024, "daytona", "Archive"),
    ).toThrow(/Unable to verify archive size/);
    expect(() =>
      assertRemoteByteCountWithinLimit("512\n", 1024, "daytona", "Archive"),
    ).not.toThrow();
    expect(() =>
      assertRemoteByteCountWithinLimit("2048\n", 1024, "daytona", "Archive"),
    ).toThrow(/exceeds 1024 bytes limit/);
    expect(() =>
      assertRemoteByteCountWithinLimit(
        "NONREGULAR\n",
        1024,
        "daytona",
        "Remote file",
      ),
    ).toThrow(/not a regular file/);

    expect(() =>
      assertRemoteRegularFileProbeWithinLimit(
        { exitCode: 1, stdout: "" },
        1024,
        "daytona",
      ),
    ).toThrow(/Unable to verify remote file size/);
    expect(() =>
      assertRemoteRegularFileProbeWithinLimit(
        { exitCode: 0, stdout: "" },
        1024,
        "daytona",
      ),
    ).toThrow(/Unable to verify remote file size/);
    expect(() =>
      assertRemoteRegularFileProbeWithinLimit(
        { exitCode: 0, stdout: "MISSING\n" },
        1024,
        "daytona",
      ),
    ).not.toThrow();
  });

  it("aborts Daytona, Blaxel, Boxd, Modal, Vercel, Sprites, and Archil readFile before downloading on NONREGULAR, non-zero exit, empty stdout, or probe throw", async () => {
    const cases: Array<{
      name: string;
      probe: () => Promise<{ exitCode: number; stdout: string }>;
      expectedStatus?: number;
    }> = [
      {
        name: "NONREGULAR",
        probe: async () => ({ exitCode: 0, stdout: "NONREGULAR\n" }),
        expectedStatus: 400,
      },
      {
        name: "non-zero exit",
        probe: async () => ({ exitCode: 1, stdout: "" }),
        expectedStatus: 502,
      },
      {
        name: "empty stdout",
        probe: async () => ({ exitCode: 0, stdout: "" }),
        expectedStatus: 502,
      },
      {
        name: "probe throw",
        probe: async () => {
          throw new Error("probe timed out");
        },
      },
    ];

    for (const testCase of cases) {
      // Daytona
      let daytonaDownloaded = false;
      const daytonaSandbox: DaytonaSandboxLike = {
        id: "dt-probe-fail",
        process: {
          executeCommand: async () => {
            const res = await testCase.probe();
            return { exitCode: res.exitCode, result: res.stdout };
          },
          createSession: async () => {},
          executeSessionCommand: async () => ({ cmdId: "c1" }),
          getSessionCommandLogs: async () => ({ stdout: "", stderr: "" }),
          getSessionCommand: async () => ({ exitCode: 0 }),
          deleteSession: async () => {},
        },
        fs: {
          downloadFile: async () => {
            daytonaDownloaded = true;
            return new Uint8Array([1, 2, 3]);
          },
        },
        delete: async () => {},
      };
      const daytonaAdapter = createDaytonaAdapter(
        undefined,
        {},
        {
          clientFactory: async () => ({
            create: async () => daytonaSandbox,
            get: async () => daytonaSandbox,
            list: async function* () {},
          }),
        },
      );
      const daytonaHandle = await daytonaAdapter.connectSessionSandbox!(
        "dt-probe-fail",
        { daytonaApiKey: "dtn_test" },
      );
      await expect(
        daytonaHandle.readFile("/tmp/fifo", 1024),
        `daytona ${testCase.name}`,
      ).rejects.toMatchObject(
        testCase.expectedStatus
          ? { providerId: "daytona", status: testCase.expectedStatus }
          : { providerId: "daytona" },
      );
      expect(daytonaDownloaded, `daytona ${testCase.name}`).toBe(false);

      // Blaxel
      let blaxelDownloaded = false;
      const blaxelAdapter = createBlaxelAdapter(
        makeBlaxelProbeFetch(
          async (command) =>
            command.includes("wc -c <")
              ? testCase.probe()
              : { exitCode: 0, stdout: "" },
          {
            onFileRead: () => {
              blaxelDownloaded = true;
            },
          },
        ),
        {},
      );
      const blaxelHandle = await blaxelAdapter.connectSessionSandbox!(
        "kubik-contract-1",
        BLAXEL_CONTRACT_CREDS,
      );
      await expect(
        blaxelHandle.readFile("/tmp/fifo", 1024),
        `blaxel ${testCase.name}`,
      ).rejects.toMatchObject(
        testCase.expectedStatus
          ? { providerId: "blaxel", status: testCase.expectedStatus }
          : { providerId: "blaxel" },
      );
      expect(blaxelDownloaded, `blaxel ${testCase.name}`).toBe(false);

      // Boxd
      let boxdDownloaded = false;
      const boxdClient: BoxdClientLike = {
        machines: {
          create: async () => ({ id: "bx-probe-fail" }),
          waitUntilReady: async () => {},
          delete: async () => {},
          exec: async () => {
            const res = await testCase.probe();
            return {
              exitCode: res.exitCode,
              success: res.exitCode === 0,
              stdout: res.stdout,
              stderr: "",
            };
          },
          fs: {
            write: async () => {},
            read: async () => {
              boxdDownloaded = true;
              return new Uint8Array([1, 2, 3]);
            },
          },
        },
      };
      const boxdAdapter = createBoxdAdapter(async () => boxdClient);
      const boxdHandle = await boxdAdapter.connectSessionSandbox!(
        "bx-probe-fail",
        { boxdApiKey: "bxd_test" },
      );
      await expect(
        boxdHandle.readFile("/tmp/fifo", 1024),
        `boxd ${testCase.name}`,
      ).rejects.toMatchObject(
        testCase.expectedStatus
          ? { providerId: "boxd", status: testCase.expectedStatus }
          : { providerId: "boxd" },
      );
      expect(boxdDownloaded, `boxd ${testCase.name}`).toBe(false);

      // Modal
      let modalDownloaded = false;
      const modalSandbox = makeModalSandbox({
        exec: async () => {
          const res = await testCase.probe();
          return {
            stdout: (async function* () {
              yield res.stdout;
            })(),
            stderr: (async function* () {})(),
            wait: async () => res.exitCode,
          };
        },
        filesystem: {
          writeBytes: async () => {},
          readBytes: async () => {
            modalDownloaded = true;
            return new Uint8Array([1, 2, 3]);
          },
        },
      });
      const modalAdapter = createModalAdapter(
        () => makeModalClient(modalSandbox),
        {},
      );
      const modalHandle = await modalAdapter.connectSessionSandbox!(
        "sb-probe-fail",
        MODAL_CONTRACT_CREDS,
      );
      await expect(
        modalHandle.readFile("/tmp/fifo", 1024),
        `modal ${testCase.name}`,
      ).rejects.toMatchObject(
        testCase.expectedStatus
          ? { providerId: "modal", status: testCase.expectedStatus }
          : { providerId: "modal" },
      );
      expect(modalDownloaded, `modal ${testCase.name}`).toBe(false);

      // Vercel Sandbox
      let vercelDownloaded = false;
      const vercelSession = makeVercelSession({
        runCommand: async (params) => {
          const res = await testCase.probe();
          params.stdout?.write(res.stdout);
          return { exitCode: res.exitCode, durationMs: 1 };
        },
        readFileToBuffer: async () => {
          vercelDownloaded = true;
          return new Uint8Array([1, 2, 3]);
        },
      });
      const vercelSandbox = makeVercelSandbox({
        currentSession: () => vercelSession,
      });
      const vercelAdapter = createVercelAdapter(
        () => makeVercelClient(vercelSandbox),
        {},
      );
      const vercelHandle = await vercelAdapter.connectSessionSandbox!(
        "kubik-probe-fail",
        VERCEL_CONTRACT_CREDS,
      );
      await expect(
        vercelHandle.readFile("/tmp/fifo", 1024),
        `vercel ${testCase.name}`,
      ).rejects.toMatchObject(
        testCase.expectedStatus
          ? { providerId: "vercel", status: testCase.expectedStatus }
          : { providerId: "vercel" },
      );
      expect(vercelDownloaded, `vercel ${testCase.name}`).toBe(false);

      // Fly Sprites
      let spritesSliced = false;
      const spritesAdapter = createSpritesAdapter(
        makeSpritesProbeFetch(
          () => testCase.probe(),
          () => {
            spritesSliced = true;
          },
        ),
        {},
      );
      const spritesHandle = await spritesAdapter.connectSessionSandbox!(
        "kubik-probe-fail",
        SPRITES_CONTRACT_CREDS,
      );
      await expect(
        spritesHandle.readFile("/tmp/fifo", 1024),
        `sprites ${testCase.name}`,
      ).rejects.toMatchObject(
        testCase.expectedStatus
          ? { providerId: "sprites", status: testCase.expectedStatus }
          : { providerId: "sprites" },
      );
      expect(spritesSliced, `sprites ${testCase.name}`).toBe(false);

      // Archil
      const archil = makeArchilProbeSandbox(() => testCase.probe());
      const archilAdapter = createArchilAdapter(
        () => makeArchilClient(archil.sandbox),
        {},
      );
      const archilHandle = await archilAdapter.connectSessionSandbox!(
        "sb-contract-session",
        ARCHIL_CONTRACT_CREDS,
      );
      await expect(
        archilHandle.readFile("/tmp/fifo", 1024),
        `archil ${testCase.name}`,
      ).rejects.toMatchObject(
        testCase.expectedStatus
          ? { providerId: "archil", status: testCase.expectedStatus }
          : { providerId: "archil" },
      );
      expect(archil.downloaded(), `archil ${testCase.name}`).toBe(false);
    }
  });
});

describe("bounded detached log slicing (Daytona & Blaxel)", () => {
  it("sanitizes empty tokens safely, wraps commands with file redirection, and decodes split UTF-8 cleanly", () => {
    const emptyFallback = sanitizeDetachedLogToken("///");
    expect(emptyFallback).toMatch(/^[a-zA-Z0-9_-]{4,48}$/);

    const wrapped = wrapDetachedCommandWithLogFiles(
      "echo hi; exit 7",
      "/tmp/.kubik-logs/job-1",
    );
    expect(wrapped).toContain(
      "mkdir -p -- '/tmp/.kubik-logs/job-1' || exit 1;",
    );
    expect(wrapped).toContain(
      "exec >'/tmp/.kubik-logs/job-1'/out 2>'/tmp/.kubik-logs/job-1'/err; echo hi; exit 7",
    );

    const pollCmd = buildBoundedLogSlicePollCommand(
      "/tmp/.kubik-logs/job-1",
      128,
      64,
      262144,
    );
    expect(pollCmd).toContain(
      "dd iflag=skip_bytes,count_bytes skip=128 count=262144",
    );
    expect(pollCmd).toContain("tail -c +129");
    expect(pollCmd).toContain(
      "dd iflag=skip_bytes,count_bytes skip=64 count=262144",
    );
    expect(pollCmd).toContain("tail -c +65");

    // Fails closed on malformed output or 0-byte slice when unread bytes exist
    expect(() =>
      parseBoundedLogSliceOutput("", {
        stdoutOffset: 0,
        stderrOffset: 0,
        cmdExited: true,
      }),
    ).toThrow(/Missing OUT line/);
    expect(() =>
      parseBoundedLogSliceOutput("OUT 100 \nERR 0 \n", {
        stdoutOffset: 0,
        stderrOffset: 0,
        cmdExited: false,
      }),
    ).toThrow(/returned 0 bytes with 100 unread bytes/);

    const full = Buffer.from("hi🚀ok", "utf8");
    const firstSlice = full.subarray(0, 4);
    const res1 = parseBoundedLogSliceOutput(
      `OUT ${full.length} ${firstSlice.toString("base64")}\nERR 0 \n`,
      { stdoutOffset: 0, stderrOffset: 0, cmdExited: false },
    );
    expect(res1.stdoutChunk).toBe("hi");
    expect(res1.nextStdoutOffset).toBe(2);
    expect(res1.fullyDrained).toBe(false);

    const restSlice = full.subarray(res1.nextStdoutOffset);
    const res2 = parseBoundedLogSliceOutput(
      `OUT ${full.length} ${restSlice.toString("base64")}\nERR 0 \n`,
      { stdoutOffset: res1.nextStdoutOffset, stderrOffset: 0, cmdExited: true },
    );
    expect(res2.stdoutChunk).toBe("🚀ok");
    expect(res2.nextStdoutOffset).toBe(full.length);
    expect(res2.fullyDrained).toBe(true);
  });

  it("polls Daytona and Blaxel detached commands via guest dd without invoking getSessionCommandLogs or process.logs", async () => {
    // Daytona
    let daytonaLegacyLogsCalled = false;
    const daytonaSandbox: DaytonaSandboxLike = {
      id: "dt-dd-1",
      process: {
        executeCommand: async (cmd) => {
          if (cmd.includes('echo "OUT $osz $ob64"')) {
            const payload = Buffer.from("bounded-daytona\n", "utf8");
            return {
              exitCode: 0,
              result: `OUT ${payload.length} ${payload.toString("base64")}\nERR 0 \n`,
            };
          }
          return { exitCode: 0, result: "" };
        },
        createSession: async () => {},
        executeSessionCommand: async () => ({ cmdId: "cmd-dd-1" }),
        getSessionCommand: async () => ({ exitCode: 0 }),
        getSessionCommandLogs: async () => {
          daytonaLegacyLogsCalled = true;
          return { stdout: "should-not-be-called", stderr: "" };
        },
        deleteSession: async () => {},
      },
      fs: { downloadFile: async () => new Uint8Array() },
      delete: async () => {},
    };
    const daytonaAdapter = createDaytonaAdapter(
      undefined,
      {},
      {
        clientFactory: async () => ({
          create: async () => daytonaSandbox,
          get: async () => daytonaSandbox,
          list: async function* () {},
        }),
      },
    );
    const dtHandle = await daytonaAdapter.connectSessionSandbox!("dt-dd-1", {
      daytonaApiKey: "dtn_test",
    });
    const dtStart = await dtHandle.startDetached("echo bounded-daytona", {
      cmdId: "c1",
    });
    const dtPoll = await dtHandle.pollDetached(dtStart.remoteCommandRef, {
      stdoutOffset: 0,
      stderrOffset: 0,
      maxBytes: 256 * 1024,
    });
    expect(dtPoll).toMatchObject({
      status: "exited",
      exitCode: 0,
      stdoutChunk: "bounded-daytona\n",
    });
    expect(daytonaLegacyLogsCalled).toBe(false);

    // Blaxel
    let blaxelLegacyLogsCalled = false;
    const blaxelInner = makeBlaxelProbeFetch(async (command) => {
      if (command.includes('echo "OUT $osz $ob64"')) {
        const payload = Buffer.from("bounded-blaxel\n", "utf8");
        return {
          exitCode: 0,
          stdout: `OUT ${payload.length} ${payload.toString("base64")}\nERR 0 \n`,
        };
      }
      return { exitCode: 0, stdout: "" };
    });
    const blaxelFetch: BlaxelFetch = async (input, init) => {
      if (input.includes("/logs")) blaxelLegacyLogsCalled = true;
      return blaxelInner(input, init);
    };
    const blaxelAdapter = createBlaxelAdapter(blaxelFetch, {});
    const blHandle = await blaxelAdapter.connectSessionSandbox!(
      "kubik-contract-1",
      BLAXEL_CONTRACT_CREDS,
    );
    const blStart = await blHandle.startDetached("echo bounded-blaxel", {
      cmdId: "b1",
    });
    const blPoll = await blHandle.pollDetached(blStart.remoteCommandRef, {
      stdoutOffset: 0,
      stderrOffset: 0,
      maxBytes: 256 * 1024,
    });
    expect(blPoll).toMatchObject({
      status: "exited",
      exitCode: 0,
      stdoutChunk: "bounded-blaxel\n",
    });
    expect(blaxelLegacyLogsCalled).toBe(false);
  });

  it("queries status before slicing logs and fails closed (502) without deleting session/logs on probe error", async () => {
    const dtOrder: string[] = [];
    let dtSessionDeleted = false;
    const dtSandbox: DaytonaSandboxLike = {
      id: "dt-seq-1",
      process: {
        executeCommand: async () => {
          dtOrder.push("slice");
          return { exitCode: 1, result: "" };
        },
        createSession: async () => {},
        executeSessionCommand: async () => ({ cmdId: "cmd-seq-1" }),
        getSessionCommand: async () => {
          dtOrder.push("status");
          return { exitCode: 0 };
        },
        deleteSession: async () => {
          dtSessionDeleted = true;
        },
      },
      fs: { downloadFile: async () => new Uint8Array() },
      delete: async () => {},
    };
    const dtAdapter = createDaytonaAdapter(
      undefined,
      {},
      {
        clientFactory: async () => ({
          create: async () => dtSandbox,
          get: async () => dtSandbox,
          list: async function* () {},
        }),
      },
    );
    const dtHandle = await dtAdapter.connectSessionSandbox!("dt-seq-1", {
      daytonaApiKey: "dtn_test",
    });
    const dtStart = await dtHandle.startDetached("echo hi", { cmdId: "s1" });
    await expect(
      dtHandle.pollDetached(dtStart.remoteCommandRef, {
        stdoutOffset: 0,
        stderrOffset: 0,
        maxBytes: 256 * 1024,
      }),
    ).rejects.toMatchObject({ providerId: "daytona", status: 502 });
    expect(dtOrder).toEqual(["status", "slice"]);
    expect(dtSessionDeleted).toBe(false);

    const blOrder: string[] = [];
    let blCleanupCalled = false;
    const blInner = makeBlaxelProbeFetch(
      async (command) => {
        if (command.includes('echo "OUT $osz $ob64"')) {
          blOrder.push("slice");
          return { exitCode: 1, stdout: "" };
        }
        if (command.startsWith("rm -rf")) {
          blCleanupCalled = true;
          return { exitCode: 0, stdout: "" };
        }
        return { exitCode: 0, stdout: "" };
      },
      {
        status: () => {
          blOrder.push("status");
          return { status: "completed", exitCode: 0 };
        },
      },
    );
    const blFetch: BlaxelFetch = async (input, init) =>
      init.method === "DELETE" && input.endsWith("/kill")
        ? Response.json({ error: "kill boom" }, { status: 500 })
        : blInner(input, init);
    const blAdapter = createBlaxelAdapter(blFetch, {});
    const blHandle = await blAdapter.connectSessionSandbox!(
      "kubik-contract-1",
      BLAXEL_CONTRACT_CREDS,
    );
    const blStart = await blHandle.startDetached("echo hi", { cmdId: "s2" });
    await expect(
      blHandle.pollDetached(blStart.remoteCommandRef, {
        stdoutOffset: 0,
        stderrOffset: 0,
        maxBytes: 256 * 1024,
      }),
    ).rejects.toMatchObject({ providerId: "blaxel", status: 502 });
    expect(blOrder).toEqual(["status", "slice"]);
    expect(blCleanupCalled).toBe(false);

    // killDetached still cleans up log dir in finally even when process.kill throws
    await expect(
      blHandle.killDetached(blStart.remoteCommandRef),
    ).rejects.toThrow(/kill boom/);
    expect(blCleanupCalled).toBe(true);
  });
});
