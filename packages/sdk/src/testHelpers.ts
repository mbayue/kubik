import { expect } from "vitest";
import {
  KubikError,
  PROVIDER_CATALOG,
  type ProviderInfo,
  type RunDetail,
  type RunLogEntry,
  type RunStatus,
  type SessionCommandInfo,
  type SessionInfo,
  type SessionLogEntry,
} from "./index.js";

export interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  rawBody?: string | Uint8Array;
  redirect?: RequestRedirect;
  signal?: AbortSignal | null;
}

export function jsonRes(
  body: unknown,
  status = 200,
  statusText = "",
): Response {
  return new Response(JSON.stringify(body), {
    status,
    statusText,
    headers: { "Content-Type": "application/json" },
  });
}

export function makeFetchMock(
  handler: (req: RecordedRequest) => Response | Promise<Response>,
) {
  const requests: RecordedRequest[] = [];
  const fetchMock: typeof globalThis.fetch = async (input, init) => {
    const url =
      typeof input === "string"
        ? input
        : input instanceof URL
          ? input.toString()
          : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });

    let body: unknown;
    let rawBody: string | Uint8Array | undefined;
    if (typeof init?.body === "string") {
      rawBody = init.body;
      if (headers["content-type"]?.includes("application/json")) {
        body = JSON.parse(init.body) as unknown;
      } else {
        body = init.body;
      }
    } else if (init?.body instanceof Blob) {
      rawBody = new Uint8Array(await init.body.arrayBuffer());
      body = rawBody;
    } else if (init?.body instanceof Uint8Array) {
      rawBody = init.body;
      body = rawBody;
    }

    const recorded: RecordedRequest = {
      url,
      method,
      headers,
      body,
      rawBody,
      redirect: init?.redirect,
      ...(init?.signal ? { signal: init.signal } : {}),
    };
    requests.push(recorded);
    return await handler(recorded);
  };
  return { fetchMock, requests };
}

export function makeProvider(id: ProviderInfo["providerId"]): ProviderInfo {
  const descriptor = PROVIDER_CATALOG.find((item) => item.id === id)!;
  return {
    _id: `prov_${id}`,
    _creationTime: 1_700_000_000_000,
    providerId: id,
    name: descriptor.name,
    kind: descriptor.kind,
    status: "healthy",
    billingModel: descriptor.pricing.billingModel,
    hourlyUsd: descriptor.sizeTable.default.hourlyUsd,
    vcpuHourUsd: descriptor.pricing.vcpuHourUsd,
    gbHourUsd: descriptor.pricing.gbHourUsd,
    defaultVcpu: descriptor.sizeTable.default.vcpu,
    defaultMemoryGb: descriptor.sizeTable.default.memoryGb,
    medianBootMs: 120,
    medianExecMs: 80,
    activeLeases: 0,
    consecutiveInfraFailures: 0,
    inCooldown: false,
    cooldownUntil: null,
    faultMode: "none",
    capabilities: [...descriptor.capabilities],
    imageKind: descriptor.imageKind,
    sizeTable: descriptor.sizeTable,
  };
}

export function makeLog(
  seq: number,
  stream: RunLogEntry["stream"],
  text: string,
): RunLogEntry {
  return {
    _id: `log_${seq}`,
    _creationTime: 1_700_000_000_000 + seq,
    runId: "run_123",
    attemptId: stream === "system" ? null : "att_1",
    seq,
    stream,
    text,
    ts: 1_700_000_000_000 + seq,
  };
}

export function makeRunDetail(
  status: RunStatus,
  logs: RunLogEntry[],
  nextAfterSeq: number,
): RunDetail {
  return {
    run: {
      _id: "run_123",
      _creationTime: 1_700_000_000_000,
      source: "sdk",
      command: "echo hello",
      runtime: "bash",
      policyUsed: "fastest",
      pinnedProvider: null,
      selectedProvider: "blaxel",
      raceId: null,
      isByok: false,
      status,
      bootMs: 50,
      execMs: 20,
      costUsd: 0.00001,
      exitCode: status === "succeeded" ? 0 : null,
      failureClass: null,
      errorMessage: null,
      cancelRequestedAt: null,
      ttlDeadlineAt: 1_700_000_030_000,
      createdAt: 1_700_000_000_000,
      completedAt: status === "succeeded" ? 1_700_000_000_100 : null,
    },
    attempts: [
      {
        _id: "att_1",
        _creationTime: 1_700_000_000_000,
        runId: "run_123",
        attemptNumber: 1,
        providerId: "blaxel",
        status: status === "queued" ? "booting" : status,
        bootMs: 50,
        execMs: 20,
        costUsd: 0.00001,
        exitCode: status === "succeeded" ? 0 : null,
        failureClass: null,
        errorMessage: null,
        sandboxRef: "blaxel-abc",
        startedAt: 1_700_000_000_000,
        completedAt: status === "succeeded" ? 1_700_000_000_100 : null,
      },
    ],
    logs,
    leases: [],
    nextAfterSeq,
  };
}

export function makeSessionInfo(
  overrides: Partial<SessionInfo> = {},
): SessionInfo {
  const provider = overrides.selectedProvider ?? "blaxel";
  return {
    _id: "sess_1",
    _creationTime: 1_700_000_000_000,
    source: "sdk",
    status: "ready",
    policyUsed: `pinned:${provider}`,
    pinnedProvider: provider,
    selectedProvider: provider,
    isByok: false,
    sandboxRef: `${provider}-ref`,
    bootMs: 25,
    costUsd: 0,
    settledCostUsd: null,
    costSettled: false,
    failureClass: null,
    errorMessage: null,
    cancelRequestedAt: null,
    ttlSeconds: 3600,
    ttlDeadlineAt: 1_700_003_600_000,
    createdAt: 1_700_000_000_000,
    readyAt: 1_700_000_000_025,
    closedAt: null,
    ...overrides,
  };
}

export function makeSessionCommandInfo(
  overrides: Partial<SessionCommandInfo> = {},
): SessionCommandInfo {
  return {
    _id: "cmd_1",
    _creationTime: 1_700_000_000_000,
    sessionId: "sess_1",
    commandNumber: 1,
    mode: "detached",
    command: "echo ok",
    runtime: "bash",
    status: "running",
    remoteCommandRef: "job:1",
    stdoutOffset: 0,
    stderrOffset: 0,
    exitCode: null,
    failureClass: null,
    errorMessage: null,
    cancelRequestedAt: null,
    pollFailures: 0,
    pollIntervalMs: 2000,
    startedAt: 1_700_000_000_000,
    completedAt: null,
    ...overrides,
  };
}

export function makeSessionLog(
  seq: number,
  stream: SessionLogEntry["stream"],
  text: string,
  overrides: Partial<SessionLogEntry> = {},
): SessionLogEntry {
  return {
    _id: `sl_${seq}`,
    _creationTime: 1_700_000_000_000 + seq,
    sessionId: "sess_1",
    commandId: "cmd_1",
    seq,
    stream,
    text,
    ts: 1_700_000_000_000 + seq,
    ...overrides,
  };
}

export async function captureKubikError(
  fn: () => Promise<unknown>,
): Promise<KubikError> {
  try {
    await fn();
  } catch (err) {
    expect(err).toBeInstanceOf(KubikError);
    return err as KubikError;
  }
  throw new Error("Expected KubikError to be thrown");
}

/**
 * Asserts two byte buffers hold identical content. `toEqual` on two
 * multi-MiB `Uint8Array`s walks vitest's structural equality and costs
 * seconds per comparison; this checks every byte in tens of milliseconds.
 */
export function expectSameBytes(
  actual: Uint8Array | undefined,
  expected: Uint8Array,
): void {
  expect(actual).toBeInstanceOf(Uint8Array);
  if (actual === undefined) return;
  expect(actual.byteLength).toBe(expected.byteLength);
  for (let index = 0; index < expected.byteLength; index += 1) {
    if (actual[index] !== expected[index]) {
      throw new Error(
        `buffers differ at byte ${index}: ${actual[index]} != ${expected[index]}`,
      );
    }
  }
}
