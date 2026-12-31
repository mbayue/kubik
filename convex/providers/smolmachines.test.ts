import { afterEach, describe, expect, it, vi } from "vitest";
import { env } from "../_generated/server";
import type { SandboxCreateSpec, SessionCreateSpec } from "./adapter";
import { getNodeProviderAdapter } from "./nodeRegistry";
import { isProviderConfigured } from "./registry";
import { createSmolmachinesAdapter } from "./smolmachines";

const credentials = { smolmachinesApiKey: "caller-test-value", byokOnly: true };
const runSpec: SandboxCreateSpec = {
  runId: "run-smolmachines",
  attemptNumber: 1,
  timeoutSeconds: 30,
};
const sessionSpec: SessionCreateSpec = {
  sessionId: "session-smolmachines",
  attemptNumber: 1,
  ttlSeconds: 300,
  maxTtlSeconds: 3600,
};

/** Answers the create with a ready machine and records each Authorization header. */
function stubSmolmachinesFetch() {
  const authorizations: Array<string | undefined> = [];
  const fetchMock = vi.fn(async (_input: unknown, init?: RequestInit) => {
    authorizations.push(
      (init?.headers as Record<string, string> | undefined)?.Authorization,
    );
    return Response.json({ id: "machine-1", ready: true });
  });
  vi.stubGlobal("fetch", fetchMock);
  return { authorizations, fetchMock };
}

describe("hosted Smol Machines credentials", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("is registered in the Node registry", () => {
    expect(getNodeProviderAdapter("smolmachines").descriptor.id).toBe(
      "smolmachines",
    );
  });

  it("configures the deployment token for shared requests and isolates strict BYOK", () => {
    vi.stubEnv("SMOL_CLOUD_TOKEN", "ambient-test-value");
    const adapter = createSmolmachinesAdapter();
    expect(env.SMOL_CLOUD_TOKEN).toBe("ambient-test-value");
    expect(adapter.configured()).toBe(true);
    expect(isProviderConfigured("smolmachines")).toBe(true);
    expect(adapter.configured({ byokOnly: true })).toBe(false);
    expect(isProviderConfigured("smolmachines", { byokOnly: true })).toBe(
      false,
    );
    expect(adapter.configured(credentials)).toBe(true);
    expect(isProviderConfigured("smolmachines", credentials)).toBe(true);
  });

  it("uses the caller key or SMOL_CLOUD_TOKEN, and byokOnly never falls back to the env token", async () => {
    vi.stubEnv("SMOL_CLOUD_TOKEN", "ambient-test-value");
    const { authorizations, fetchMock } = stubSmolmachinesFetch();
    const adapter = createSmolmachinesAdapter();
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
});
