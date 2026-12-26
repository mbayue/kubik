// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  collectSyncEnvVars,
  mergeEnvPrecedence,
  parseEnvFile,
  runSelfHostBootstrap,
  scrubBootstrapOutput,
  SELF_HOST_ALLOWED_ENV_KEYS,
  waitForBackendHealth,
} from "./self-host-bootstrap";

describe("self-host-bootstrap", () => {
  it("parses dotenv files, preserves file values over empty shell vars, and filters to allowlisted Convex env keys", () => {
    const parsed = parseEnvFile(`
      # comment
      DAILY_BUDGET_CAP_USD=0
      DAYTONA_API_KEY="dtn_secret_value_123"
      BL_WORKSPACE='ws-alpha'
      CONVEX_SELF_HOSTED_ADMIN_KEY=convex-self-hosted|secret-admin
      UNRELATED_HOST_SECRET=do-not-sync
      EMPTY_VAR=
    `);

    const merged = mergeEnvPrecedence(parsed, {
      DAYTONA_API_KEY: "",
      DAILY_BUDGET_CAP_USD: "10",
    });
    expect(merged.DAYTONA_API_KEY).toBe("dtn_secret_value_123");
    expect(merged.DAILY_BUDGET_CAP_USD).toBe("10");

    const synced = collectSyncEnvVars(merged);
    expect(synced).toEqual([
      ["DAYTONA_API_KEY", "dtn_secret_value_123"],
      ["BL_WORKSPACE", "ws-alpha"],
      ["DAILY_BUDGET_CAP_USD", "10"],
    ]);
    expect(SELF_HOST_ALLOWED_ENV_KEYS).not.toContain(
      "CONVEX_SELF_HOSTED_ADMIN_KEY",
    );
  });

  it("retries backend healthcheck and fails cleanly when unreachable", async () => {
    let calls = 0;
    await waitForBackendHealth("http://127.0.0.1:3210/", {
      maxAttempts: 3,
      delayMs: 1,
      sleepImpl: async () => {},
      fetchImpl: async () => {
        calls += 1;
        return new Response("ok", { status: calls < 2 ? 503 : 200 });
      },
    });
    expect(calls).toBe(2);

    await expect(
      waitForBackendHealth("http://127.0.0.1:3210", {
        maxAttempts: 2,
        delayMs: 1,
        sleepImpl: async () => {},
        fetchImpl: async () => {
          throw new Error("ECONNREFUSED");
        },
      }),
    ).rejects.toThrow(/did not become healthy/);
  });

  it("clears cloud deploy selectors, builds SDK before deploy, syncs secrets via stdin, and scrubs secrets", async () => {
    const events: string[] = [];
    const invocations: Array<{
      args: string[];
      input?: string;
      env: NodeJS.ProcessEnv;
    }> = [];
    const logs: string[] = [];

    const result = await runSelfHostBootstrap({
      envFilePath: "/nonexistent/.env.selfhost",
      env: {
        CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:3210",
        CONVEX_SELF_HOSTED_ADMIN_KEY: "kubik-self-hosted|admin-token-xyz",
        CONVEX_DEPLOYMENT: "prod:bold-caiman-375",
        CONVEX_DEPLOY_KEY: "prod:should-be-cleared",
        CONVEX_DEPLOYMENT_TOKEN: "tok-should-be-cleared",
        DAILY_BUDGET_CAP_USD: "0",
        DAYTONA_API_KEY: "dtn_super_secret_key_999",
      },
      fetchImpl: async () => new Response("1.0.0", { status: 200 }),
      sleepImpl: async () => {},
      buildSdk: () => {
        events.push("buildSdk");
      },
      runConvex: (args, opts) => {
        events.push(args[0]);
        invocations.push({
          args,
          input: opts.input,
          env: opts.env,
        });
      },
      log: (msg) => logs.push(msg),
    });

    expect(result).toEqual({
      selfHostedUrl: "http://127.0.0.1:3210",
      syncedKeys: ["DAYTONA_API_KEY", "DAILY_BUDGET_CAP_USD"],
    });
    expect(events).toEqual(["buildSdk", "env", "env", "deploy", "run"]);

    // Cloud deployment overrides must be explicitly cleared to empty string.
    expect(invocations[0].env.CONVEX_DEPLOYMENT).toBe("");
    expect(invocations[0].env.CONVEX_DEPLOY_KEY).toBe("");
    expect(invocations[0].env.CONVEX_DEPLOYMENT_TOKEN).toBe("");

    // Secret values never appear in argv or log lines.
    expect(invocations[0]).toMatchObject({
      args: ["env", "set", "--force", "DAYTONA_API_KEY"],
      input: "dtn_super_secret_key_999",
    });
    expect(invocations[1]).toMatchObject({
      args: ["env", "set", "--force", "DAILY_BUDGET_CAP_USD"],
      input: "0",
    });
    expect(invocations[2].args).toEqual(["deploy", "-y"]);
    expect(invocations[3].args).toEqual([
      "run",
      "providers:seedProviders",
      "{}",
    ]);
    const joinedLogs = logs.join("\n");
    expect(joinedLogs).not.toContain("dtn_super_secret_key_999");
    expect(joinedLogs).not.toContain("admin-token-xyz");

    expect(
      scrubBootstrapOutput(
        "failed with dtn_super_secret_key_999 and kubik-self-hosted|admin-token-xyz",
        ["dtn_super_secret_key_999", "kubik-self-hosted|admin-token-xyz"],
      ),
    ).toBe("failed with [REDACTED] and [REDACTED]");
  });

  it("refuses to run without CONVEX_SELF_HOSTED_ADMIN_KEY", async () => {
    const runConvex = vi.fn();
    await expect(
      runSelfHostBootstrap({
        envFilePath: "/nonexistent/.env.selfhost",
        env: { CONVEX_SELF_HOSTED_URL: "http://127.0.0.1:3210" },
        runConvex,
      }),
    ).rejects.toThrow(/Missing CONVEX_SELF_HOSTED_ADMIN_KEY/);
    expect(runConvex).not.toHaveBeenCalled();
  });
});
