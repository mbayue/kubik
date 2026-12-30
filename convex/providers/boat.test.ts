import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../_generated/server";
import type { SandboxCreateSpec, SessionCreateSpec } from "./adapter";
import { createBoatAdapter } from "./boat";
import { isProviderConfigured } from "./registry";

const credentials = { boatApiKey: "caller-test-value", byokOnly: true };
const runSpec: SandboxCreateSpec = {
  runId: "run-boat",
  attemptNumber: 1,
  timeoutSeconds: 30,
};
const sessionSpec: SessionCreateSpec = {
  sessionId: "session-boat",
  attemptNumber: 1,
  ttlSeconds: 300,
  maxTtlSeconds: 3600,
};

/** Records each create body and answers with a ready sandbox. */
function stubBoatFetch() {
  const creates: Array<Record<string, unknown>> = [];
  const authorizations: Array<string | undefined> = [];
  const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
    const body = JSON.parse(
      typeof init?.body === "string" ? init.body : "{}",
    ) as Record<string, unknown>;
    creates.push(body);
    authorizations.push(
      (init?.headers as Record<string, string> | undefined)?.authorization,
    );
    return new Response(
      JSON.stringify({
        ttlSeconds: body.ttlSeconds,
        sandbox: { id: "bx_23456789", state: "ready" },
      }),
      { status: 202, headers: { "content-type": "application/json" } },
    );
  });
  vi.stubGlobal("fetch", fetchMock);
  return { authorizations, creates, fetchMock };
}

describe("hosted boat.dev credentials", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("configures the deployment key for shared requests and isolates strict BYOK", () => {
    vi.stubEnv("BOAT_API_KEY", "ambient-test-value");
    const adapter = createBoatAdapter();
    expect(adapter.configured()).toBe(true);
    expect(isProviderConfigured("boat")).toBe(true);
    expect(adapter.configured({ byokOnly: true })).toBe(false);
    expect(isProviderConfigured("boat", { byokOnly: true })).toBe(false);
    expect(adapter.configured(credentials)).toBe(true);
    expect(isProviderConfigured("boat", credentials)).toBe(true);
  });

  it("uses the caller key or BOAT_API_KEY, and byokOnly never falls back to the env key", async () => {
    vi.stubEnv("BOAT_API_KEY", "ambient-test-value");
    const { authorizations, fetchMock } = stubBoatFetch();
    const adapter = createBoatAdapter();
    expect(env.BOAT_API_KEY).toBe("ambient-test-value");
    expect(adapter.configured()).toBe(true);
    expect(adapter.configured({ byokOnly: true })).toBe(false);
    await expect(
      adapter.create(runSpec, { byokOnly: true }),
    ).rejects.toMatchObject({ failureClass: "setup", status: 401 });
    await expect(
      adapter.createSessionSandbox!(sessionSpec, { byokOnly: true }),
    ).rejects.toMatchObject({ failureClass: "setup", status: 401 });
    expect(fetchMock).not.toHaveBeenCalled();

    await adapter.create(runSpec);
    await adapter.create(runSpec, credentials);
    expect(authorizations).toEqual([
      "Bearer ambient-test-value",
      "Bearer caller-test-value",
    ]);
  });

  it("maps every offered Sandbox Size to a boat machine type", async () => {
    const { creates } = stubBoatFetch();
    const adapter = createBoatAdapter();
    const sizes = adapter.descriptor.sizeTable.sizes;
    expect(Object.keys(sizes).sort()).toEqual(["large", "medium", "small"]);
    for (const name of ["small", "medium", "large"] as const) {
      const size = sizes[name]!;
      await adapter.create({ ...runSpec, size }, credentials);
      await adapter.createSessionSandbox!(
        { ...sessionSpec, size },
        credentials,
      );
    }
    await adapter.create(runSpec, credentials);
    expect(creates.map((body) => body.type)).toEqual([
      "small",
      "small",
      "small",
      "small",
      "default",
      "default",
      "default",
    ]);
    expect(creates.every((body) => body.noEnv === true)).toBe(true);
  });

  it("rejects xlarge and custom images before calling boat.dev", async () => {
    const { fetchMock } = stubBoatFetch();
    const adapter = createBoatAdapter();
    await expect(
      adapter.create(
        {
          ...runSpec,
          size: {
            vcpu: 8,
            memoryGb: 16,
            hourlyUsd: 0.072,
            probedAt: "2026-12-28",
          },
        },
        credentials,
      ),
    ).rejects.toMatchObject({ status: 422 });
    await expect(
      adapter.createSessionSandbox!(
        { ...sessionSpec, image: "node:22" },
        credentials,
      ),
    ).rejects.toMatchObject({ status: 400 });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
