// @vitest-environment node
import { describe, expect, it } from "vitest";
import { DEFAULT_ROUTING_CHAIN } from "@kubik-dev/sdk";
import {
  collectKnownSecrets,
  createCliClient,
  isLoopbackHost,
  resolveCliConfig,
  REMOTE_BYOK_ENV_VARS,
} from "./config.js";
import { DEFAULT_KUBIK_HTTP_URL, PROVIDER_IDS } from "./constants.js";
import { CliError } from "./errors.js";
import { redactSensitiveText } from "./redact.js";
import {
  formatDurationMs,
  formatKeyValue,
  formatTable,
  formatUsd,
  type CliIo,
} from "./output.js";

describe("resolveCliConfig", () => {
  it.each(["1", "true", " TrUe "])(
    "routes with Docker alone when enabled by %s",
    async (flag) => {
      const config = resolveCliConfig({ KUBIK_DOCKER_ENABLED: flag });
      expect(config.mode).toBe("standalone");
      expect(
        await createCliClient(config).plan({
          kind: "session",
          provider: "docker",
        }),
      ).toMatchObject({
        ok: true,
        placement: { providerId: "docker" },
        estimatedCostUsd: 0,
      });
    },
  );

  it("uses Docker overrides and routing chain only in Standalone mode", () => {
    const env = {
      KUBIK_DOCKER_ENABLED: "1",
      DOCKER_HOST: " unix:///tmp/test.sock ",
      KUBIK_DOCKER_IMAGE: " node:22-slim ",
      KUBIK_ROUTING_CHAIN: "docker,daytona",
    };
    const config = resolveCliConfig(env);
    expect(config.standalonePolicy?.chain).toEqual(["docker", "daytona"]);
    expect(config.providerEnv).toEqual({
      KUBIK_DOCKER_ENABLED: "1",
      DOCKER_HOST: "unix:///tmp/test.sock",
      KUBIK_DOCKER_IMAGE: "node:22-slim",
    });
    const remote = resolveCliConfig({
      ...env,
      KUBIK_API_KEY: "kbk_remote",
      KUBIK_REMOTE_BYOK: "true",
    });
    expect(remote.mode).toBe("remote");
    expect(remote.providerEnv).toEqual({});
    expect(remote.remoteByok).toBeUndefined();
  });

  it.each([undefined, "0", "false", "yes"])(
    "ignores Docker overrides without opt-in (%s)",
    (flag) => {
      const env = {
        KUBIK_DOCKER_ENABLED: flag,
        DOCKER_HOST: "tcp://localhost:2375",
        KUBIK_DOCKER_IMAGE: "node:22-slim",
      };
      expect(() => resolveCliConfig(env)).toThrow(
        expect.objectContaining({ code: "no_credentials" }),
      );
      const config = resolveCliConfig({
        ...env,
        DAYTONA_API_KEY: "dtn_standalone",
      });
      expect(config.providerEnv).toEqual({ DAYTONA_API_KEY: "dtn_standalone" });
    },
  );

  it("auto-detects Remote mode from KUBIK_API_KEY or base URL and defaults to Hosted Kubik", () => {
    const byKey = resolveCliConfig({ KUBIK_API_KEY: "kbk_hosted_123" });
    expect(byKey.mode).toBe("remote");
    expect(byKey.baseUrl).toBe(DEFAULT_KUBIK_HTTP_URL);
    expect(byKey.apiKey).toBe("kbk_hosted_123");

    const selfHosted = resolveCliConfig({
      KUBIK_BASE_URL: "https://kubik.example.internal/api/",
      KUBIK_HTTP_URL: "https://ignored.example.com",
      KUBIK_API_KEY: "kbk_selfhost_1",
    });
    expect(selfHosted.baseUrl).toBe("https://kubik.example.internal/api");

    const httpUrl = resolveCliConfig({
      KUBIK_HTTP_URL: "http://127.0.0.1:8787/",
      KUBIK_API_KEY: "kbk_local_1",
    });
    expect(httpUrl.baseUrl).toBe("http://127.0.0.1:8787");
  });

  it("auto-detects Standalone mode from complete cloud Provider credentials", async () => {
    expect(resolveCliConfig({ DAYTONA_API_KEY: "dtn_standalone_1" }).mode).toBe(
      "standalone",
    );
    expect(
      resolveCliConfig({ INSTABOX_API_KEY: "ibk_standalone_1" }).mode,
    ).toBe("standalone");
    expect(resolveCliConfig({ BOXD_API_KEY: "boxd_standalone_1" }).mode).toBe(
      "standalone",
    );
    expect(resolveCliConfig({ LUXOR_API_KEY: "lx_standalone_1" }).mode).toBe(
      "standalone",
    );
    expect(
      resolveCliConfig({
        BL_API_KEY: "bl_standalone_1",
        BL_WORKSPACE: "my-ws",
      }).mode,
    ).toBe("standalone");
    expect(
      resolveCliConfig({
        MODAL_TOKEN_ID: "ak-standaloneTokenId12345",
        MODAL_TOKEN_SECRET: "as-standaloneSecret123456",
        MODAL_ENVIRONMENT: "staging",
      }).mode,
    ).toBe("standalone");
    expect(
      resolveCliConfig({
        ARCHIL_API_KEY: "key-standaloneArchilKey12",
        ARCHIL_REGION: "aws-us-east-1",
      }).mode,
    ).toBe("standalone");

    // BL_API_KEY without BL_WORKSPACE is not a complete Standalone credential.
    await expect(
      Promise.resolve().then(() =>
        resolveCliConfig({ BL_API_KEY: "bl_standalone_1" }),
      ),
    ).rejects.toMatchObject({ name: "CliError", code: "no_credentials" });

    // Partial Modal token pairs are not complete Standalone credentials.
    await expect(
      Promise.resolve().then(() =>
        resolveCliConfig({ MODAL_TOKEN_ID: "ak-standaloneTokenId12345" }),
      ),
    ).rejects.toMatchObject({ name: "CliError", code: "no_credentials" });
    await expect(
      Promise.resolve().then(() =>
        resolveCliConfig({ MODAL_TOKEN_SECRET: "as-standaloneSecret123456" }),
      ),
    ).rejects.toMatchObject({ name: "CliError", code: "no_credentials" });

    // Partial Archil key/region pairs are not complete Standalone credentials.
    await expect(
      Promise.resolve().then(() =>
        resolveCliConfig({ ARCHIL_API_KEY: "key-standaloneArchilKey12" }),
      ),
    ).rejects.toMatchObject({ name: "CliError", code: "no_credentials" });
    await expect(
      Promise.resolve().then(() =>
        resolveCliConfig({ ARCHIL_REGION: "aws-us-east-1" }),
      ),
    ).rejects.toMatchObject({ name: "CliError", code: "no_credentials" });
  });

  const vercelEnv = {
    VERCEL_TOKEN: "standalone-vercel-token",
    VERCEL_TEAM_ID: "team_standalone",
    VERCEL_PROJECT_ID: "prj_standalone",
  };
  const vercelParts = [
    ["TOKEN", "partial-vercel-token"],
    ["TEAM_ID", "team_partial"],
    ["PROJECT_ID", "prj_partial"],
  ] as const;
  const vercelPartials = [
    [vercelParts[0]],
    [vercelParts[1]],
    [vercelParts[2]],
    [vercelParts[0], vercelParts[1]],
    [vercelParts[0], vercelParts[2]],
    [vercelParts[1], vercelParts[2]],
  ].map((parts) => ({ names: parts.map(([name]) => name).join("+"), parts }));

  it("resolves Vercel Standalone, routing chain and explicit or ambient Remote BYOK", () => {
    const standalone = resolveCliConfig({
      ...vercelEnv,
      KUBIK_ROUTING_CHAIN: "vercel,daytona",
    });
    expect(standalone.mode).toBe("standalone");
    expect(standalone.providerEnv).toEqual(vercelEnv);
    expect(standalone.standalonePolicy?.chain).toEqual(["vercel", "daytona"]);
    expect(standalone.knownSecrets).toEqual(["standalone-vercel-token"]);

    const explicit = resolveCliConfig({
      KUBIK_API_KEY: "kbk_remote_123",
      KUBIK_BYOK_VERCEL_TOKEN: "remote-vercel-token",
      KUBIK_BYOK_VERCEL_TEAM_ID: "team_remote",
      KUBIK_BYOK_VERCEL_PROJECT_ID: "prj_remote",
    });
    expect(explicit.remoteByok).toEqual({
      vercelToken: "remote-vercel-token",
      vercelTeamId: "team_remote",
      vercelProjectId: "prj_remote",
    });
    expect(explicit.knownSecrets).toContain("remote-vercel-token");
    expect(explicit.knownSecrets).not.toContain("team_remote");

    const ambient = resolveCliConfig({
      KUBIK_API_KEY: "kbk_remote_123",
      KUBIK_REMOTE_BYOK: "true",
      ...vercelEnv,
    });
    expect(ambient.remoteByok).toEqual({
      vercelToken: "standalone-vercel-token",
      vercelTeamId: "team_standalone",
      vercelProjectId: "prj_standalone",
    });
    expect(
      resolveCliConfig({ KUBIK_API_KEY: "kbk_remote_123", ...vercelEnv })
        .remoteByok,
    ).toBeUndefined();
  });

  it.each(vercelPartials)(
    "rejects a partial Vercel Remote BYOK triple with bad_request ($names)",
    ({ parts }) => {
      const explicit = Object.fromEntries(
        parts.map(([name, value]) => [`KUBIK_BYOK_VERCEL_${name}`, value]),
      );
      const ambient = Object.fromEntries(
        parts.map(([name, value]) => [`VERCEL_${name}`, value]),
      );
      const cases = [
        explicit,
        // Without the opt-in, ambient values never complete an explicit partial set.
        { ...vercelEnv, ...explicit },
        { KUBIK_REMOTE_BYOK: "true", ...ambient },
      ];
      for (const env of cases) {
        expect(() =>
          resolveCliConfig({ KUBIK_API_KEY: "kbk_1", ...env }),
        ).toThrow(
          expect.objectContaining({
            code: "bad_request",
            message: expect.stringContaining("Incomplete Vercel Remote BYOK"),
          }),
        );
      }
    },
  );

  it.each(vercelPartials)(
    "does not treat a partial Vercel triple as Standalone credentials ($names)",
    async ({ parts }) => {
      const ambient = Object.fromEntries(
        parts.map(([name, value]) => [`VERCEL_${name}`, value]),
      );
      expect(() => resolveCliConfig(ambient)).toThrow(
        expect.objectContaining({
          code: "no_credentials",
        }),
      );
      const config = resolveCliConfig({
        DAYTONA_API_KEY: "dtn_standalone_1",
        ...ambient,
      });
      expect(await createCliClient(config).providers()).toContainEqual(
        expect.objectContaining({
          providerId: "vercel",
          status: "unconfigured",
        }),
      );
    },
  );

  it("resolves Sprites Standalone, routing chain and explicit or ambient Remote BYOK", () => {
    const spritesEnv = { SPRITES_TOKEN: "standalone-sprites-token" };
    const standalone = resolveCliConfig({
      ...spritesEnv,
      KUBIK_ROUTING_CHAIN: "sprites,daytona",
    });
    expect(standalone.mode).toBe("standalone");
    expect(standalone.providerEnv).toEqual(spritesEnv);
    expect(standalone.standalonePolicy?.chain).toEqual(["sprites", "daytona"]);
    expect(standalone.knownSecrets).toEqual(["standalone-sprites-token"]);

    const explicit = resolveCliConfig({
      KUBIK_API_KEY: "kbk_remote_123",
      KUBIK_BYOK_SPRITES_KEY: "fm2_remoteSpritesTokenValue1",
    });
    expect(explicit.remoteByok).toEqual({
      spritesToken: "fm2_remoteSpritesTokenValue1",
    });
    expect(explicit.knownSecrets).toContain("fm2_remoteSpritesTokenValue1");

    const ambient = resolveCliConfig({
      KUBIK_API_KEY: "kbk_remote_123",
      KUBIK_REMOTE_BYOK: "true",
      ...spritesEnv,
    });
    expect(ambient.remoteByok).toEqual({
      spritesToken: "standalone-sprites-token",
    });
    expect(
      resolveCliConfig({ KUBIK_API_KEY: "kbk_remote_123", ...spritesEnv })
        .remoteByok,
    ).toBeUndefined();
  });

  it("accepts boat.dev Standalone and explicit Remote BYOK credentials", () => {
    const standalone = resolveCliConfig({
      BOAT_API_KEY: "standalone-boat-key",
      KUBIK_ROUTING_CHAIN: "boat,daytona",
    });
    expect(standalone.mode).toBe("standalone");
    expect(standalone.providerEnv).toEqual({
      BOAT_API_KEY: "standalone-boat-key",
    });
    expect(standalone.standalonePolicy?.chain).toEqual(["boat", "daytona"]);

    const remoteEnv = {
      KUBIK_API_KEY: "kbk_remote_123",
      BOAT_API_KEY: "standalone-boat-key",
    };
    expect(resolveCliConfig(remoteEnv).remoteByok).toBeUndefined();
    const remote = resolveCliConfig({
      ...remoteEnv,
      KUBIK_BYOK_BOAT_API_KEY: "remote-boat-key",
    });
    expect(remote.remoteByok).toEqual({ boatApiKey: "remote-boat-key" });
    expect(remote.knownSecrets).toContain("remote-boat-key");
  });

  it("resolves Archil Standalone, routing chain and explicit or ambient Remote BYOK", () => {
    const archilEnv = {
      ARCHIL_API_KEY: "key-standaloneArchilKey12",
      ARCHIL_REGION: "aws-us-east-1",
    };
    const standalone = resolveCliConfig({
      ...archilEnv,
      KUBIK_ROUTING_CHAIN: "archil,daytona",
    });
    expect(standalone.mode).toBe("standalone");
    expect(standalone.providerEnv).toEqual(archilEnv);
    expect(standalone.standalonePolicy?.chain).toEqual(["archil", "daytona"]);
    expect(standalone.knownSecrets).toEqual(["key-standaloneArchilKey12"]);

    const explicit = resolveCliConfig({
      KUBIK_API_KEY: "kbk_remote_123",
      KUBIK_BYOK_ARCHIL_KEY: "key-remoteArchilKey12345",
      KUBIK_BYOK_ARCHIL_REGION: "aws-us-west-2",
    });
    expect(explicit.remoteByok).toEqual({
      archilApiKey: "key-remoteArchilKey12345",
      archilRegion: "aws-us-west-2",
    });
    expect(explicit.knownSecrets).toContain("key-remoteArchilKey12345");
    expect(explicit.knownSecrets).not.toContain("aws-us-west-2");

    const ambient = resolveCliConfig({
      KUBIK_API_KEY: "kbk_remote_123",
      KUBIK_REMOTE_BYOK: "true",
      ...archilEnv,
    });
    expect(ambient.remoteByok).toEqual({
      archilApiKey: "key-standaloneArchilKey12",
      archilRegion: "aws-us-east-1",
    });
    expect(
      resolveCliConfig({ KUBIK_API_KEY: "kbk_remote_123", ...archilEnv })
        .remoteByok,
    ).toBeUndefined();
  });

  it("rejects a partial Archil Remote BYOK pair without completing it from ambient values", () => {
    const partials = [
      { KUBIK_BYOK_ARCHIL_KEY: "key-partialRemoteByKey12" },
      { KUBIK_BYOK_ARCHIL_REGION: "aws-eu-west-1" },
    ];
    for (const remote of partials) {
      const cases = [
        remote,
        // Without the opt-in, ambient values never complete an explicit partial set.
        {
          ARCHIL_API_KEY: "key-ambientArchilKey123",
          ARCHIL_REGION: "aws-us-east-1",
          ...remote,
        },
      ];
      for (const env of cases) {
        expect(() =>
          resolveCliConfig({ KUBIK_API_KEY: "kbk_1", ...env }),
        ).toThrow(
          expect.objectContaining({
            code: "bad_request",
            message: expect.stringContaining("Incomplete Archil Remote BYOK"),
          }),
        );
      }
    }

    // Ambient-only partial sets are rejected under the opt-in as well.
    expect(() =>
      resolveCliConfig({
        KUBIK_API_KEY: "kbk_1",
        KUBIK_REMOTE_BYOK: "true",
        ARCHIL_API_KEY: "key-ambientArchilKey123",
      }),
    ).toThrow(/Incomplete Archil Remote BYOK/);
    expect(() =>
      resolveCliConfig({
        KUBIK_API_KEY: "kbk_1",
        KUBIK_REMOTE_BYOK: "true",
        ARCHIL_REGION: "aws-us-east-1",
      }),
    ).toThrow(/Incomplete Archil Remote BYOK/);
  });

  it.each([
    { names: "key only", env: { ARCHIL_API_KEY: "key-standaloneArchilKey12" } },
    { names: "region only", env: { ARCHIL_REGION: "aws-us-east-1" } },
  ])(
    "does not treat a partial Archil pair as Standalone credentials ($names)",
    async ({ env }) => {
      expect(() => resolveCliConfig(env)).toThrow(
        expect.objectContaining({
          code: "no_credentials",
        }),
      );
      const config = resolveCliConfig({
        DAYTONA_API_KEY: "dtn_standalone_1",
        ...env,
      });
      expect(await createCliClient(config).providers()).toContainEqual(
        expect.objectContaining({
          providerId: "archil",
          status: "unconfigured",
        }),
      );
    },
  );

  it("throws no_credentials with a clear hint when neither Remote nor Standalone credentials exist", async () => {
    await expect(
      Promise.resolve().then(() => resolveCliConfig({})),
    ).rejects.toMatchObject({
      name: "CliError",
      code: "no_credentials",
    });
    await expect(
      Promise.resolve().then(() => resolveCliConfig({})),
    ).rejects.toThrow(CliError);
    await expect(
      Promise.resolve().then(() => resolveCliConfig({ KUBIK_MODE: "remote" })),
    ).rejects.toThrow(/KUBIK_API_KEY/);
    await expect(
      Promise.resolve().then(() =>
        resolveCliConfig({ KUBIK_MODE: "standalone" }),
      ),
    ).rejects.toThrow(/Standalone/);
    await expect(
      Promise.resolve().then(() => resolveCliConfig({})),
    ).rejects.toMatchObject({
      hint: expect.stringContaining("KUBIK_API_KEY"),
    });
  });

  it("honors explicit KUBIK_MODE and CLI overrides over env", () => {
    const viaFlag = resolveCliConfig(
      {
        KUBIK_API_KEY: "kbk_remote_123",
        DAYTONA_API_KEY: "dtn_standalone_123",
      },
      { mode: "standalone" },
    );
    expect(viaFlag.mode).toBe("standalone");

    const viaEnv = resolveCliConfig({
      KUBIK_API_KEY: "kbk_remote_123",
      KUBIK_MODE: "remote",
    });
    expect(viaEnv.mode).toBe("remote");

    const overrideBaseUrl = resolveCliConfig(
      { KUBIK_API_KEY: "kbk_1" },
      { baseUrl: "https://override.example.com/v1/" },
    );
    expect(overrideBaseUrl.baseUrl).toBe("https://override.example.com/v1");

    expect(() =>
      resolveCliConfig({ KUBIK_MODE: "invalid", KUBIK_API_KEY: "kbk_1" }),
    ).toThrow(/KUBIK_MODE/);
    expect(() =>
      resolveCliConfig(
        { KUBIK_API_KEY: "kbk_1" },
        { baseUrl: "http://non-loopback.example.com" },
      ),
    ).toThrow(/https/);
  });

  it("enforces strict HTTPS and rejects userinfo, query strings, and fragments with untrusted_host", async () => {
    const badUrls = [
      "http://remote.example.com",
      "ftp://remote.example.com",
      "https://user:pass@remote.example.com",
      "https://remote.example.com?api_key=secret",
      "https://remote.example.com#fragment",
      "not-a-url",
    ];
    for (const url of badUrls) {
      await expect(
        Promise.resolve().then(() =>
          resolveCliConfig({
            KUBIK_API_KEY: "kbk_valid_key",
            KUBIK_BASE_URL: url,
          }),
        ),
      ).rejects.toMatchObject({
        name: "CliError",
        code: "untrusted_host",
      });
      // Never leak embedded credentials in the error message.
      expect(() =>
        resolveCliConfig({
          KUBIK_API_KEY: "kbk_valid_key",
          KUBIK_BASE_URL: url,
        }),
      ).toThrow(/^((?!user:pass).)*$/s);
    }

    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("LOCALHOST")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("10.0.0.1")).toBe(false);
    expect(
      resolveCliConfig({
        KUBIK_API_KEY: "kbk_local",
        KUBIK_BASE_URL: "http://localhost:8787",
      }).baseUrl,
    ).toBe("http://localhost:8787");
    expect(
      resolveCliConfig({
        KUBIK_API_KEY: "kbk_local",
        KUBIK_BASE_URL: "http://[::1]:8787",
      }).baseUrl,
    ).toBe("http://[::1]:8787");
  });

  it("requires explicit KUBIK_BYOK_* or KUBIK_REMOTE_BYOK=true before using ambient Provider keys in Remote mode", () => {
    const withoutOptIn = resolveCliConfig({
      KUBIK_API_KEY: "kbk_remote_123",
      DAYTONA_API_KEY: "dtn_ambient_secret_1",
    });
    expect(withoutOptIn.remoteByok).toBeUndefined();

    const explicit = resolveCliConfig({
      KUBIK_API_KEY: "kbk_remote_123",
      DAYTONA_API_KEY: "dtn_ambient_secret_1",
      KUBIK_BYOK_DAYTONA_API_KEY: "dtn_explicit_secret_1",
    });
    expect(explicit.remoteByok).toEqual({
      daytonaApiKey: "dtn_explicit_secret_1",
    });

    const ambientOptIn = resolveCliConfig({
      KUBIK_API_KEY: "kbk_remote_123",
      DAYTONA_API_KEY: "dtn_ambient_secret_1",
      MODAL_TOKEN_ID: "ak-ambientModalId123456",
      MODAL_TOKEN_SECRET: "as-ambientModalSecret1234",
      MODAL_ENVIRONMENT: "dev",
      KUBIK_REMOTE_BYOK: "true",
    });
    expect(ambientOptIn.remoteByok).toEqual({
      daytonaApiKey: "dtn_ambient_secret_1",
      modalTokenId: "ak-ambientModalId123456",
      modalTokenSecret: "as-ambientModalSecret1234",
      modalEnvironment: "dev",
    });
    expect(ambientOptIn.knownSecrets).toContain("ak-ambientModalId123456");
    expect(ambientOptIn.knownSecrets).toContain("as-ambientModalSecret1234");
    expect(ambientOptIn.knownSecrets).not.toContain("dev");

    expect(
      REMOTE_BYOK_ENV_VARS.every((key) => key.startsWith("KUBIK_BYOK_")),
    ).toBe(true);
  });

  it("rejects incomplete Remote BYOK pairs and invalid boolean flags with bad_request", () => {
    const cases = [
      { KUBIK_API_KEY: "kbk_1", KUBIK_BYOK_BL_API_KEY: "bl_12345" },
      {
        KUBIK_API_KEY: "kbk_1",
        KUBIK_BYOK_BL_WORKSPACE: "ws",
      },
      {
        KUBIK_API_KEY: "kbk_1",
        KUBIK_BYOK_BOXD_REGION: "us-east-1",
      },
      {
        KUBIK_API_KEY: "kbk_1",
        KUBIK_BYOK_MODAL_TOKEN_ID: "ak-onlyTokenId12345678",
      },
      {
        KUBIK_API_KEY: "kbk_1",
        KUBIK_BYOK_MODAL_TOKEN_SECRET: "as-onlySecret123456789",
      },
      {
        KUBIK_API_KEY: "kbk_1",
        KUBIK_BYOK_MODAL_ENVIRONMENT: "staging",
      },
      {
        KUBIK_API_KEY: "kbk_1",
        KUBIK_BYOK_MODAL_TOKEN_ID: "ak-onlyTokenId12345678",
        KUBIK_BYOK_MODAL_ENVIRONMENT: "staging",
      },
      { KUBIK_API_KEY: "kbk_1", KUBIK_REMOTE_BYOK: "maybe" },
    ];
    for (const env of cases) {
      expect(() => resolveCliConfig(env)).toThrow(CliError);
      expect(() => resolveCliConfig(env)).toThrow(/KUBIK/);
    }
  });

  it("parses Standalone routing policy, chain, quickFallbackMs, and defaultTimeoutSeconds", async () => {
    const config = resolveCliConfig({
      DAYTONA_API_KEY: "dtn_1",
      INSTABOX_API_KEY: "ibk_1",
      KUBIK_ROUTING_POLICY: "cheapest",
      KUBIK_ROUTING_CHAIN: "instabox, daytona,instabox",
      KUBIK_QUICK_FALLBACK_MS: "2500",
      KUBIK_DEFAULT_TIMEOUT_SECONDS: "120",
    });
    expect(config.standalonePolicy).toEqual({
      strategy: "cheapest",
      chain: ["instabox", "daytona"],
      quickFallbackMs: 2500,
    });
    expect(config.defaultTimeoutSeconds).toBe(120);

    const badEnvs = [
      { KUBIK_ROUTING_POLICY: "random" },
      { KUBIK_ROUTING_CHAIN: "unknown-provider" },
      { KUBIK_ROUTING_CHAIN: ",,," },
      { KUBIK_QUICK_FALLBACK_MS: "0" },
      { KUBIK_QUICK_FALLBACK_MS: "2.5" },
      { KUBIK_DEFAULT_TIMEOUT_SECONDS: "-10" },
      { KUBIK_DEFAULT_TIMEOUT_SECONDS: "abc" },
    ];
    for (const bad of badEnvs) {
      await expect(
        Promise.resolve().then(() =>
          resolveCliConfig({ DAYTONA_API_KEY: "dtn_1", ...bad }),
        ),
      ).rejects.toMatchObject({ name: "CliError", code: "bad_request" });
    }
  });

  it("tracks knownSecrets so redaction strips configured credentials from outputs", () => {
    const env = {
      KUBIK_API_KEY: "kbk_custom_secret_999",
      DAYTONA_API_KEY: "dtn_custom_secret_888",
      KUBIK_BYOK_LUXOR_API_KEY: "luxor-custom-secret-777",
      KUBIK_BYOK_MODAL_TOKEN_ID: "ak-customModalId123456",
      KUBIK_BYOK_MODAL_TOKEN_SECRET: "as-customModalSec12345",
    };
    const config = resolveCliConfig(env);
    expect(config.knownSecrets).toEqual(
      expect.arrayContaining(Object.values(env)),
    );
    expect(collectKnownSecrets(env).sort()).toEqual(
      [...config.knownSecrets].sort(),
    );
    const redacted = redactSensitiveText(
      "key=kbk_custom_secret_999 and dtn_custom_secret_888",
      config.knownSecrets,
    );
    expect(redacted).toBe("key=[REDACTED] and [REDACTED]");
  });
});

describe("createCliClient and human formatters", () => {
  it("instantiates Remote and Standalone Kubik clients from resolved config", () => {
    const remoteClient = createCliClient(
      resolveCliConfig({ KUBIK_API_KEY: "kbk_test_123" }),
    );
    expect(remoteClient).toBeDefined();

    const standaloneClient = createCliClient(
      resolveCliConfig({
        DAYTONA_API_KEY: "dtn_test_123",
        KUBIK_ROUTING_POLICY: "fastest",
      }),
    );
    expect(standaloneClient).toBeDefined();
  });

  it("rejects a hand-built Remote config without an apiKey with no_credentials", async () => {
    await expect(
      Promise.resolve().then(() =>
        createCliClient({
          mode: "remote",
          baseUrl: DEFAULT_KUBIK_HTTP_URL,
          providerEnv: {},
          knownSecrets: [],
        }),
      ),
    ).rejects.toThrow(CliError);
  });

  it("formats tables, key-value pairs, durations, and USD amounts without em dashes", () => {
    const table = formatTable(
      ["Provider", "Boot"],
      [
        ["daytona", 812],
        ["blaxel", null],
      ],
    );
    expect(table).toContain("Provider");
    expect(table).toContain("blaxel");
    expect(table).toContain("-");
    expect(table).not.toContain("\u2014");

    const objectTable = formatTable([
      { id: "daytona", ok: true },
      { id: "luxor", ok: false },
    ]);
    expect(objectTable).toMatch(/id\s+ok/);
    expect(objectTable).toContain("daytona");

    expect(
      formatKeyValue({ Mode: "remote", URL: "https://api.kubik.my.id" }),
    ).toContain("Mode: remote");
    expect(formatDurationMs(842)).toBe("842ms");
    expect(formatDurationMs(1240)).toBe("1.24s");
    expect(formatDurationMs(65_000)).toBe("1m 5s");
    expect(formatDurationMs(null)).toBe("-");
    expect(formatUsd(0.5)).toBe("$0.5000");
    expect(formatUsd(0.000012)).toBe("$0.000012");
    expect(formatUsd(1.5)).toBe("$1.50");
  });

  it("supports a custom CliIo without touching process.stdout", () => {
    let captured = "";
    const io: CliIo = {
      stdout: { write: (chunk: string) => ((captured += chunk), true) },
      stderr: { write: (chunk: string) => ((captured += chunk), true) },
      stdin: process.stdin,
      isTTY: false,
      env: { KUBIK_API_KEY: "kbk_1" },
    };
    io.stdout.write(formatTable(["k"], [["v"]]));
    expect(captured).toBe("k\nv\n");
  });
});

describe("PROVIDER_IDS", () => {
  it("derives from the SDK default routing chain with docker last", () => {
    expect(DEFAULT_ROUTING_CHAIN.at(-1)).toBe("docker");
    expect([...PROVIDER_IDS]).toEqual(DEFAULT_ROUTING_CHAIN);
  });
});
