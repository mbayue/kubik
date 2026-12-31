// @vitest-environment node
import { describe, expect, it } from "vitest";
import { DEFAULT_ROUTING_CHAIN } from "@kubik-dev/sdk";
import {
  createConfiguredKubikClient,
  isLoopbackHost,
  resolveMcpConfig,
} from "./config.js";
import { DEFAULT_KUBIK_HTTP_URL, PROVIDER_IDS } from "./constants.js";
import { redactDeep, redactSensitiveText } from "./redact.js";

describe("kubik-mcp config & redaction", () => {
  it.each(["1", "true", " TRUE "])(
    "routes with Docker alone when enabled by %s",
    async (flag) => {
      const config = resolveMcpConfig({ KUBIK_DOCKER_ENABLED: flag });
      expect(config.mode).toBe("standalone");
      const client = createConfiguredKubikClient(config)!;
      expect(await client.plan({ kind: "run" })).toMatchObject({
        ok: true,
        placement: { providerId: "docker" },
        estimatedCostUsd: 0,
      });
    },
  );

  it("keeps Docker overrides local to opted-in Standalone clients", () => {
    const env = {
      TRANSPORT: "http",
      KUBIK_DOCKER_ENABLED: "1",
      DOCKER_HOST: " unix:///tmp/test.sock ",
      KUBIK_DOCKER_IMAGE: " node:22-slim ",
      KUBIK_ROUTING_CHAIN: "docker,daytona",
    };
    const config = resolveMcpConfig(env);
    expect(config.mode).toBe("standalone");
    expect(config.standalonePolicy?.chain).toEqual(["docker", "daytona"]);
    expect(config.providerEnv).toEqual({
      KUBIK_DOCKER_ENABLED: "1",
      DOCKER_HOST: "unix:///tmp/test.sock",
      KUBIK_DOCKER_IMAGE: "node:22-slim",
    });
    const remote = resolveMcpConfig({
      ...env,
      KUBIK_API_KEY: "kbk_remote",
      KUBIK_REMOTE_BYOK: "true",
    });
    expect(remote.mode).toBe("remote");
    expect(remote.providerEnv).toBeUndefined();
    expect(remote.remoteByok).toBeUndefined();
  });

  it.each([undefined, "0", "false", "yes"])(
    "ignores Docker overrides without opt-in (%s)",
    async (flag) => {
      const env = {
        KUBIK_DOCKER_ENABLED: flag,
        DOCKER_HOST: "tcp://localhost:2375",
        KUBIK_DOCKER_IMAGE: "node:22-slim",
      };
      expect(resolveMcpConfig({ ...env, TRANSPORT: "http" }).mode).toBe(
        "remote",
      );
      const client = createConfiguredKubikClient(resolveMcpConfig(env))!;
      expect(await client.providers()).toContainEqual(
        expect.objectContaining({
          providerId: "docker",
          kind: "local",
          status: "unconfigured",
        }),
      );
    },
  );

  it("resolves Hosted Kubik, Self-Hosted, HTTP multi-tenant, and Standalone modes cleanly", () => {
    // 1. Hosted Kubik auto-detected from KUBIK_API_KEY
    const saas = resolveMcpConfig({ KUBIK_API_KEY: "kbk_saas_123" });
    expect(saas.mode).toBe("remote");
    expect(saas.transport).toBe("stdio");
    expect(saas.baseUrl).toBe(DEFAULT_KUBIK_HTTP_URL);
    expect(saas.apiKey).toBe("kbk_saas_123");
    expect(saas.closeOnExit).toBe(false);

    // 2. Self-Hosted precedence: KUBIK_BASE_URL > KUBIK_HTTP_URL
    const selfHosted = resolveMcpConfig({
      KUBIK_API_KEY: "kbk_self_123",
      KUBIK_BASE_URL: "https://sandbox.acme.internal/api/",
      KUBIK_HTTP_URL: "https://ignored.example",
    });
    expect(selfHosted.mode).toBe("remote");
    expect(selfHosted.baseUrl).toBe("https://sandbox.acme.internal/api");

    // Loopback http:// allowed for local self-hosted dev
    const localSelfHosted = resolveMcpConfig({
      KUBIK_API_KEY: "kbk_local_123",
      KUBIK_HTTP_URL: "http://127.0.0.1:8787",
    });
    expect(localSelfHosted.baseUrl).toBe("http://127.0.0.1:8787");

    // 3. Standalone auto-detected when no KUBIK_API_KEY
    const standalone = resolveMcpConfig({
      DAYTONA_API_KEY: "dtn_standalone_1",
      BL_WORKSPACE: "kubik",
      KUBIK_ROUTING_POLICY: "cheapest",
      KUBIK_ROUTING_CHAIN: "instabox,daytona,instabox",
      KUBIK_QUICK_FALLBACK_MS: "2500",
    });
    expect(standalone.mode).toBe("standalone");
    expect(standalone.closeOnExit).toBe(true);
    expect(standalone.standalonePolicy).toEqual({
      strategy: "cheapest",
      chain: ["instabox", "daytona"],
      quickFallbackMs: 2500,
    });
    expect(
      redactSensitiveText("kubik_list_providers", standalone.knownSecrets),
    ).toBe("kubik_list_providers");

    // 4. Multi-tenant HTTP remote defaults to remote without server KUBIK_API_KEY when no provider env is present
    const multiTenantHttp = resolveMcpConfig({
      TRANSPORT: "http",
      HOST: "0.0.0.0",
      ALLOWED_HOSTS: "mcp.kubik.my.id, localhost",
      ALLOWED_ORIGINS: "app.kubik.my.id, localhost",
    });
    expect(multiTenantHttp.mode).toBe("remote");
    expect(multiTenantHttp.transport).toBe("http");
    expect(multiTenantHttp.apiKey).toBeUndefined();
    expect(multiTenantHttp.allowedHosts).toEqual([
      "mcp.kubik.my.id",
      "localhost",
    ]);
    expect(multiTenantHttp.allowedOrigins).toEqual([
      "app.kubik.my.id",
      "localhost",
    ]);
  });

  it("parses luxor in KUBIK_ROUTING_CHAIN and resolves Luxor Standalone and Remote BYOK config", () => {
    const luxorChain = resolveMcpConfig({
      KUBIK_MODE: "standalone",
      KUBIK_ROUTING_CHAIN: "luxor,daytona",
    });
    expect(luxorChain.standalonePolicy).toEqual({
      chain: ["luxor", "daytona"],
    });

    const standalone = resolveMcpConfig({ LUXOR_API_KEY: "lx_standalone_1" });
    expect(standalone.mode).toBe("standalone");
    expect(standalone.knownSecrets).toContain("lx_standalone_1");

    const remoteByok = resolveMcpConfig({
      KUBIK_API_KEY: "kbk_demo_luxor",
      KUBIK_BYOK_LUXOR_API_KEY: "lx_remote_byok",
    });
    expect(remoteByok.remoteByok).toEqual({ luxorApiKey: "lx_remote_byok" });
  });

  it("parses modal in KUBIK_ROUTING_CHAIN and resolves Modal Standalone and Remote BYOK config", () => {
    const modalChain = resolveMcpConfig({
      KUBIK_MODE: "standalone",
      KUBIK_ROUTING_CHAIN: "modal,daytona",
    });
    expect(modalChain.standalonePolicy).toEqual({
      chain: ["modal", "daytona"],
    });

    const standalone = resolveMcpConfig({
      MODAL_TOKEN_ID: "ak-standaloneTokenId12345",
      MODAL_TOKEN_SECRET: "as-standaloneSecret123456",
      MODAL_ENVIRONMENT: "staging",
    });
    expect(standalone.mode).toBe("standalone");
    expect(standalone.providerEnv).toEqual({
      MODAL_TOKEN_ID: "ak-standaloneTokenId12345",
      MODAL_TOKEN_SECRET: "as-standaloneSecret123456",
      MODAL_ENVIRONMENT: "staging",
    });
    expect(standalone.knownSecrets).toContain("ak-standaloneTokenId12345");
    expect(standalone.knownSecrets).toContain("as-standaloneSecret123456");
    expect(standalone.knownSecrets).not.toContain("staging");

    const remoteByok = resolveMcpConfig({
      KUBIK_API_KEY: "kbk_demo_modal",
      KUBIK_BYOK_MODAL_TOKEN_ID: "ak-remoteByokTokenId1234",
      KUBIK_BYOK_MODAL_TOKEN_SECRET: "as-remoteByokSecret123456",
      KUBIK_BYOK_MODAL_ENVIRONMENT: "prod",
    });
    expect(remoteByok.remoteByok).toEqual({
      modalTokenId: "ak-remoteByokTokenId1234",
      modalTokenSecret: "as-remoteByokSecret123456",
      modalEnvironment: "prod",
    });
    expect(remoteByok.knownSecrets).toContain("ak-remoteByokTokenId1234");
    expect(remoteByok.knownSecrets).toContain("as-remoteByokSecret123456");
    expect(remoteByok.knownSecrets).not.toContain("prod");

    const remoteAmbient = resolveMcpConfig({
      KUBIK_API_KEY: "kbk_demo_modal_ambient",
      KUBIK_REMOTE_BYOK: "true",
      MODAL_TOKEN_ID: "ak-ambientTokenId123456",
      MODAL_TOKEN_SECRET: "as-ambientSecret1234567",
      MODAL_ENVIRONMENT: "dev",
    });
    expect(remoteAmbient.remoteByok).toEqual({
      modalTokenId: "ak-ambientTokenId123456",
      modalTokenSecret: "as-ambientSecret1234567",
      modalEnvironment: "dev",
    });
  });

  it("parses vercel in KUBIK_ROUTING_CHAIN and resolves Vercel Standalone and Remote BYOK config", () => {
    const vercelChain = resolveMcpConfig({
      KUBIK_MODE: "standalone",
      KUBIK_ROUTING_CHAIN: "vercel,daytona",
    });
    expect(vercelChain.standalonePolicy).toEqual({
      chain: ["vercel", "daytona"],
    });

    const vercelEnv = {
      VERCEL_TOKEN: "standalone-vercel-token",
      VERCEL_TEAM_ID: "team_standalone",
      VERCEL_PROJECT_ID: "prj_standalone",
    };
    const standalone = resolveMcpConfig(vercelEnv);
    expect(standalone.mode).toBe("standalone");
    expect(standalone.providerEnv).toEqual(vercelEnv);
    expect(standalone.knownSecrets).toEqual(["standalone-vercel-token"]);

    const remoteByok = resolveMcpConfig({
      KUBIK_API_KEY: "kbk_demo_vercel",
      KUBIK_BYOK_VERCEL_TOKEN: "remote-vercel-token",
      KUBIK_BYOK_VERCEL_TEAM_ID: "team_remote",
      KUBIK_BYOK_VERCEL_PROJECT_ID: "prj_remote",
    });
    expect(remoteByok.remoteByok).toEqual({
      vercelToken: "remote-vercel-token",
      vercelTeamId: "team_remote",
      vercelProjectId: "prj_remote",
    });
    expect(remoteByok.knownSecrets).toContain("remote-vercel-token");
    expect(remoteByok.knownSecrets).not.toContain("team_remote");
    expect(remoteByok.knownSecrets).not.toContain("prj_remote");

    const remoteAmbient = resolveMcpConfig({
      KUBIK_API_KEY: "kbk_demo_vercel_ambient",
      KUBIK_REMOTE_BYOK: "true",
      ...vercelEnv,
    });
    expect(remoteAmbient.remoteByok).toEqual({
      vercelToken: "standalone-vercel-token",
      vercelTeamId: "team_standalone",
      vercelProjectId: "prj_standalone",
    });
    expect(remoteAmbient.knownSecrets).toContain("standalone-vercel-token");
    expect(
      resolveMcpConfig({ KUBIK_API_KEY: "kbk_no_opt_in", ...vercelEnv })
        .remoteByok,
    ).toBeUndefined();
  });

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

  it.each(vercelPartials)(
    "rejects a partial Vercel Remote BYOK triple ($names)",
    ({ parts }) => {
      const explicit = Object.fromEntries(
        parts.map(([name, value]) => [`KUBIK_BYOK_VERCEL_${name}`, value]),
      );
      expect(() =>
        resolveMcpConfig({ KUBIK_API_KEY: "kbk_1", ...explicit }),
      ).toThrow(/Incomplete Vercel Remote BYOK/);

      // Without the opt-in, ambient values never complete an explicit partial set.
      expect(() =>
        resolveMcpConfig({
          KUBIK_API_KEY: "kbk_1",
          VERCEL_TOKEN: "ambient-vercel-token",
          VERCEL_TEAM_ID: "team_ambient",
          VERCEL_PROJECT_ID: "prj_ambient",
          ...explicit,
        }),
      ).toThrow(/Incomplete Vercel Remote BYOK/);

      const ambient = Object.fromEntries(
        parts.map(([name, value]) => [`VERCEL_${name}`, value]),
      );
      expect(() =>
        resolveMcpConfig({
          KUBIK_API_KEY: "kbk_1",
          KUBIK_REMOTE_BYOK: "true",
          ...ambient,
        }),
      ).toThrow(/Incomplete Vercel Remote BYOK/);
    },
  );

  it.each(vercelPartials)(
    "leaves Vercel unconfigured in Standalone mode for a partial triple ($names)",
    async ({ parts }) => {
      const ambient = Object.fromEntries(
        parts.map(([name, value]) => [`VERCEL_${name}`, value]),
      );
      const config = resolveMcpConfig({
        DAYTONA_API_KEY: "dtn_standalone_1",
        ...ambient,
      });
      expect(
        await createConfiguredKubikClient(config)!.providers(),
      ).toContainEqual(
        expect.objectContaining({
          providerId: "vercel",
          status: "unconfigured",
        }),
      );
    },
  );

  it("redacts Vercel token prefixes, prefix-less credential fields and BYOK headers", () => {
    const prefixes = ["vcp", "vci", "vca", "vcr", "vck"].map(
      (prefix) => `${prefix}_abcdefghij0123456789`,
    );
    const scrubbedPrefixes = redactSensitiveText(prefixes.join(" "));
    expect(scrubbedPrefixes).toBe(prefixes.map(() => "[REDACTED]").join(" "));
    expect(redactSensitiveText("vcp_count vci_note vca_1 vck_")).toBe(
      "vcp_count vci_note vca_1 vck_",
    );

    expect(
      redactSensitiveText(
        'X-Kubik-Vercel-Token: plain-header-token x-kubik-vercel-team-id=plain-header-team X-Kubik-Vercel-Project-Id: plain-header-project {"vercelToken":"raw-token","vercelTeamId":"raw-team","vercelProjectId":"raw-project","x-kubik-vercel-token":"raw-json-header"}',
      ),
    ).toBe(
      'X-Kubik-Vercel-Token: [REDACTED] x-kubik-vercel-team-id=[REDACTED] X-Kubik-Vercel-Project-Id: [REDACTED] {"vercelToken":"[REDACTED]","vercelTeamId":"[REDACTED]","vercelProjectId":"[REDACTED]","x-kubik-vercel-token":"[REDACTED]"}',
    );

    expect(
      redactDeep({
        vercelToken: "plain_token",
        vercelTeamId: "plain_team",
        vercelProjectId: "plain_project",
        "X-Kubik-Vercel-Token": "plain_header_token",
        "X-Kubik-Vercel-Team-Id": "plain_header_team",
        "X-Kubik-Vercel-Project-Id": "plain_header_project",
        safe: "visible",
      }),
    ).toEqual({
      vercelToken: "[REDACTED]",
      vercelTeamId: "[REDACTED]",
      vercelProjectId: "[REDACTED]",
      "X-Kubik-Vercel-Token": "[REDACTED]",
      "X-Kubik-Vercel-Team-Id": "[REDACTED]",
      "X-Kubik-Vercel-Project-Id": "[REDACTED]",
      safe: "visible",
    });
  });

  it("parses sprites in KUBIK_ROUTING_CHAIN and resolves Sprites Standalone and Remote BYOK config", () => {
    const spritesChain = resolveMcpConfig({
      KUBIK_MODE: "standalone",
      KUBIK_ROUTING_CHAIN: "sprites,daytona",
    });
    expect(spritesChain.standalonePolicy).toEqual({
      chain: ["sprites", "daytona"],
    });

    const spritesEnv = { SPRITES_TOKEN: "standalone-sprites-token" };
    const standalone = resolveMcpConfig(spritesEnv);
    expect(standalone.mode).toBe("standalone");
    expect(standalone.providerEnv).toEqual(spritesEnv);
    expect(standalone.knownSecrets).toEqual(["standalone-sprites-token"]);

    const remoteByok = resolveMcpConfig({
      KUBIK_API_KEY: "kbk_demo_sprites",
      KUBIK_BYOK_SPRITES_KEY: "fm2_remoteSpritesTokenValue1",
    });
    expect(remoteByok.remoteByok).toEqual({
      spritesToken: "fm2_remoteSpritesTokenValue1",
    });
    expect(remoteByok.knownSecrets).toContain("fm2_remoteSpritesTokenValue1");

    const remoteAmbient = resolveMcpConfig({
      KUBIK_API_KEY: "kbk_demo_sprites_ambient",
      KUBIK_REMOTE_BYOK: "true",
      ...spritesEnv,
    });
    expect(remoteAmbient.remoteByok).toEqual({
      spritesToken: "standalone-sprites-token",
    });
    expect(remoteAmbient.knownSecrets).toContain("standalone-sprites-token");
    expect(
      resolveMcpConfig({ KUBIK_API_KEY: "kbk_no_opt_in", ...spritesEnv })
        .remoteByok,
    ).toBeUndefined();
  });

  it("redacts Fly Sprites token prefixes, prefix-less credential fields and BYOK headers", () => {
    const macaroon = `fm2_${"A".repeat(12)}+/${"b".repeat(12)}=${"c".repeat(3)}`;
    expect(redactSensitiveText(`bare ${macaroon}`)).toBe("bare [REDACTED]");
    expect(redactSensitiveText(`FlyV1 ${macaroon}`)).toBe("FlyV1 [REDACTED]");
    expect(redactSensitiveText("fm2_short fm2_abcdefghijklmnopqrs fm2_")).toBe(
      "fm2_short fm2_abcdefghijklmnopqrs fm2_",
    );
    expect(
      redactSensitiveText(
        'X-Kubik-Sprites-Key: plain-header x-kubik-sprites-key=plain-query {"spritesToken":"raw-secret"}',
      ),
    ).toBe(
      'X-Kubik-Sprites-Key: [REDACTED] x-kubik-sprites-key=[REDACTED] {"spritesToken":"[REDACTED]"}',
    );
    expect(
      redactDeep({
        spritesToken: "plain_token",
        "x-kubik-sprites-key": "plain_header",
        "X-Kubik-Sprites-Key": "plain_header_token",
        safe: "visible",
      }),
    ).toEqual({
      spritesToken: "[REDACTED]",
      "x-kubik-sprites-key": "[REDACTED]",
      "X-Kubik-Sprites-Key": "[REDACTED]",
      safe: "visible",
    });
  });

  it("accepts boat.dev Standalone and explicit Remote BYOK credentials", () => {
    const boatEnv = { BOAT_API_KEY: "standalone-boat-key" };
    const standalone = resolveMcpConfig({
      ...boatEnv,
      KUBIK_ROUTING_CHAIN: "boat,daytona",
    });
    expect(standalone.mode).toBe("standalone");
    expect(standalone.providerEnv).toEqual(boatEnv);
    expect(standalone.standalonePolicy?.chain).toEqual(["boat", "daytona"]);

    const remoteEnv = { ...boatEnv, KUBIK_API_KEY: "kbk_remote_boat" };
    expect(resolveMcpConfig(remoteEnv).remoteByok).toBeUndefined();
    const remote = resolveMcpConfig({
      ...remoteEnv,
      KUBIK_BYOK_BOAT_API_KEY: "remote-boat-key",
    });
    expect(remote.remoteByok).toEqual({ boatApiKey: "remote-boat-key" });
    expect(remote.knownSecrets).toContain("remote-boat-key");
  });

  it("accepts Smol Machines Standalone and explicit Remote BYOK credentials", () => {
    const smolEnv = { SMOL_CLOUD_TOKEN: "standalone-smol-token" };
    const standalone = resolveMcpConfig({
      ...smolEnv,
      KUBIK_ROUTING_CHAIN: "smolmachines,daytona",
    });
    expect(standalone.mode).toBe("standalone");
    expect(standalone.providerEnv).toEqual(smolEnv);
    expect(standalone.standalonePolicy?.chain).toEqual([
      "smolmachines",
      "daytona",
    ]);
    expect(standalone.knownSecrets).toEqual(["standalone-smol-token"]);

    const remoteEnv = { ...smolEnv, KUBIK_API_KEY: "kbk_remote_smol" };
    expect(resolveMcpConfig(remoteEnv).remoteByok).toBeUndefined();
    const remote = resolveMcpConfig({
      ...remoteEnv,
      KUBIK_BYOK_SMOLMACHINES_API_KEY: "remote-smol-key",
    });
    expect(remote.remoteByok).toEqual({
      smolmachinesApiKey: "remote-smol-key",
    });
    expect(remote.knownSecrets).toContain("remote-smol-key");
  });

  it("parses archil in KUBIK_ROUTING_CHAIN and resolves Archil Standalone and Remote BYOK config", () => {
    const archilChain = resolveMcpConfig({
      KUBIK_MODE: "standalone",
      KUBIK_ROUTING_CHAIN: "archil,daytona",
    });
    expect(archilChain.standalonePolicy).toEqual({
      chain: ["archil", "daytona"],
    });

    const archilEnv = {
      ARCHIL_API_KEY: "key-standaloneArchilKey12",
      ARCHIL_REGION: "aws-us-east-1",
    };
    const standalone = resolveMcpConfig(archilEnv);
    expect(standalone.mode).toBe("standalone");
    expect(standalone.providerEnv).toEqual(archilEnv);
    expect(standalone.knownSecrets).toEqual(["key-standaloneArchilKey12"]);

    const remoteByok = resolveMcpConfig({
      KUBIK_API_KEY: "kbk_demo_archil",
      KUBIK_BYOK_ARCHIL_KEY: "key-remoteArchilKey12345",
      KUBIK_BYOK_ARCHIL_REGION: "aws-us-west-2",
    });
    expect(remoteByok.remoteByok).toEqual({
      archilApiKey: "key-remoteArchilKey12345",
      archilRegion: "aws-us-west-2",
    });
    expect(remoteByok.knownSecrets).toContain("key-remoteArchilKey12345");
    expect(remoteByok.knownSecrets).not.toContain("aws-us-west-2");

    const remoteAmbient = resolveMcpConfig({
      KUBIK_API_KEY: "kbk_demo_archil_ambient",
      KUBIK_REMOTE_BYOK: "true",
      ...archilEnv,
    });
    expect(remoteAmbient.remoteByok).toEqual({
      archilApiKey: "key-standaloneArchilKey12",
      archilRegion: "aws-us-east-1",
    });
    expect(
      resolveMcpConfig({ KUBIK_API_KEY: "kbk_no_opt_in", ...archilEnv })
        .remoteByok,
    ).toBeUndefined();
  });

  it("rejects a partial Archil Remote BYOK pair without completing it from ambient values", () => {
    expect(() =>
      resolveMcpConfig({
        KUBIK_API_KEY: "kbk_1",
        KUBIK_BYOK_ARCHIL_KEY: "key-onlyRemoteByKey123",
      }),
    ).toThrow(/Incomplete Archil Remote BYOK/);

    expect(() =>
      resolveMcpConfig({
        KUBIK_API_KEY: "kbk_1",
        KUBIK_BYOK_ARCHIL_REGION: "aws-us-east-1",
      }),
    ).toThrow(/Incomplete Archil Remote BYOK/);

    // Without the opt-in, ambient values never complete an explicit partial set.
    expect(() =>
      resolveMcpConfig({
        KUBIK_API_KEY: "kbk_1",
        ARCHIL_API_KEY: "key-ambientArchilKey123",
        ARCHIL_REGION: "aws-us-east-1",
        KUBIK_BYOK_ARCHIL_KEY: "key-onlyRemoteByKey123",
      }),
    ).toThrow(/Incomplete Archil Remote BYOK/);

    // An ambient-only partial set is rejected under the opt-in as well.
    expect(() =>
      resolveMcpConfig({
        KUBIK_API_KEY: "kbk_1",
        KUBIK_REMOTE_BYOK: "true",
        ARCHIL_API_KEY: "key-ambientArchilKey123",
      }),
    ).toThrow(/Incomplete Archil Remote BYOK/);
    expect(() =>
      resolveMcpConfig({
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
    "leaves Archil unconfigured in Standalone mode for a partial pair ($names)",
    async ({ env }) => {
      const config = resolveMcpConfig({
        DAYTONA_API_KEY: "dtn_standalone_1",
        ...env,
      });
      expect(
        await createConfiguredKubikClient(config)!.providers(),
      ).toContainEqual(
        expect.objectContaining({
          providerId: "archil",
          status: "unconfigured",
        }),
      );
    },
  );

  it("redacts Archil key prefixes, prefix-less credential fields and BYOK headers", () => {
    const key = "key-archilPlainKeyValue123";
    expect(redactSensitiveText(`bare ${key}`)).toBe("bare [REDACTED]");
    expect(redactSensitiveText(`Bearer ${key}`)).toBe("Bearer [REDACTED]");
    expect(redactSensitiveText("key-short key-abcdefghijklmno")).toBe(
      "key-short key-abcdefghijklmno",
    );
    expect(
      redactSensitiveText(
        'X-Kubik-Archil-Key: plain-header x-kubik-archil-key=plain-query X-Archil-Token: plain-port-token {"archilApiKey":"raw-secret","archilRegion":"aws-us-east-1","x-kubik-archil-key":"raw-json-header"}',
      ),
    ).toBe(
      'X-Kubik-Archil-Key: [REDACTED] x-kubik-archil-key=[REDACTED] X-Archil-Token: [REDACTED] {"archilApiKey":"[REDACTED]","archilRegion":"[REDACTED]","x-kubik-archil-key":"[REDACTED]"}',
    );
    expect(
      redactDeep({
        archilApiKey: "plain_key",
        archilRegion: "aws-us-east-1",
        "x-kubik-archil-key": "plain_header",
        "X-Kubik-Archil-Key": "plain_header_token",
        safe: "visible",
      }),
    ).toEqual({
      archilApiKey: "[REDACTED]",
      archilRegion: "[REDACTED]",
      "x-kubik-archil-key": "[REDACTED]",
      "X-Kubik-Archil-Key": "[REDACTED]",
      safe: "visible",
    });
  });

  it("isolates ambient provider keys from Remote BYOK unless KUBIK_REMOTE_BYOK=true or KUBIK_BYOK_* is set", () => {
    const remoteAmbientIgnored = resolveMcpConfig({
      KUBIK_API_KEY: "kbk_op_1",
      DAYTONA_API_KEY: "dtn_ambient_secret",
      BL_API_KEY: "bl_ambient_secret",
      BL_WORKSPACE: "ws_ambient",
    });
    expect(remoteAmbientIgnored.remoteByok).toBeUndefined();

    const remoteExplicitByok = resolveMcpConfig({
      KUBIK_API_KEY: "kbk_demo_1",
      DAYTONA_API_KEY: "dtn_ambient_ignored",
      KUBIK_BYOK_DAYTONA_API_KEY: "dtn_explicit_byok",
      KUBIK_BYOK_BOXD_API_KEY: "bxd_explicit_byok",
      KUBIK_BYOK_BOXD_REGION: "us-east",
      KUBIK_CLOSE_ON_EXIT: "true",
    });
    expect(remoteExplicitByok.remoteByok).toEqual({
      daytonaApiKey: "dtn_explicit_byok",
      boxdApiKey: "bxd_explicit_byok",
      boxdRegion: "us-east",
    });
    expect(remoteExplicitByok.closeOnExit).toBe(true);

    const remoteOptInAmbient = resolveMcpConfig({
      KUBIK_API_KEY: "kbk_demo_2",
      KUBIK_REMOTE_BYOK: "true",
      INSTABOX_API_KEY: "ibk_optin_1",
      KUBIK_BYOK_INSTABOX_API_KEY: "ibk_explicit_wins",
    });
    expect(remoteOptInAmbient.remoteByok).toEqual({
      instaboxApiKey: "ibk_explicit_wins",
    });
  });

  it("fails closed on unsafe HTTP or invalid configurations", () => {
    expect(isLoopbackHost("127.0.0.1")).toBe(true);
    expect(isLoopbackHost("localhost")).toBe(true);
    expect(isLoopbackHost("::1")).toBe(true);
    expect(isLoopbackHost("[::1]")).toBe(true);
    expect(isLoopbackHost("0.0.0.0")).toBe(false);

    expect(() => resolveMcpConfig({ KUBIK_MODE: "remote" })).toThrow(
      /KUBIK_API_KEY is required/,
    );

    expect(() =>
      resolveMcpConfig({
        KUBIK_API_KEY: "kbk_1",
        KUBIK_BASE_URL: "http://insecure.example.com",
      }),
    ).toThrow(/https:\/\//);

    expect(() =>
      resolveMcpConfig({
        TRANSPORT: "http",
        HOST: "0.0.0.0",
      }),
    ).toThrow(/ALLOWED_HOSTS is required/);

    expect(() =>
      resolveMcpConfig({
        TRANSPORT: "http",
        HOST: "0.0.0.0",
        ALLOWED_HOSTS: "mcp.example.com",
        KUBIK_MODE: "standalone",
      }),
    ).toThrow(/MCP_AUTH_TOKEN is required/);

    expect(() =>
      resolveMcpConfig({
        TRANSPORT: "http",
        MCP_AUTH_TOKEN: "shared_mcp_secret",
        KUBIK_MODE: "remote",
      }),
    ).toThrow(/KUBIK_API_KEY is required when MCP_AUTH_TOKEN/);

    expect(() =>
      resolveMcpConfig({
        KUBIK_API_KEY: "kbk_1",
        KUBIK_BASE_URL: "http://insecure.example.com?token=q_secret",
      }),
    ).toThrow(/query string/i);

    let embeddedErr: unknown;
    try {
      resolveMcpConfig({
        KUBIK_API_KEY: "kbk_1",
        KUBIK_BASE_URL: "https://user:super_secret_pw@kubik.example",
      });
    } catch (err) {
      embeddedErr = err;
    }
    expect(embeddedErr).toBeInstanceOf(Error);
    expect((embeddedErr as Error).message).toMatch(/username or password/i);
    expect((embeddedErr as Error).message).not.toContain("super_secret_pw");

    expect(() =>
      resolveMcpConfig({
        KUBIK_API_KEY: "kbk_1",
        KUBIK_BYOK_BL_API_KEY: "bl_key_only",
      }),
    ).toThrow(/Incomplete Blaxel Remote BYOK/);

    expect(() =>
      resolveMcpConfig({
        KUBIK_API_KEY: "kbk_1",
        KUBIK_BYOK_BOXD_REGION: "us-east",
      }),
    ).toThrow(/Incomplete Boxd Remote BYOK/);

    expect(() =>
      resolveMcpConfig({
        KUBIK_API_KEY: "kbk_1",
        KUBIK_BYOK_MODAL_TOKEN_ID: "ak-onlyTokenId12345678",
      }),
    ).toThrow(/Incomplete Modal Remote BYOK/);

    expect(() =>
      resolveMcpConfig({
        KUBIK_API_KEY: "kbk_1",
        KUBIK_BYOK_MODAL_TOKEN_SECRET: "as-onlySecret123456789",
      }),
    ).toThrow(/Incomplete Modal Remote BYOK/);

    expect(() =>
      resolveMcpConfig({
        KUBIK_API_KEY: "kbk_1",
        KUBIK_BYOK_MODAL_ENVIRONMENT: "staging",
      }),
    ).toThrow(/Incomplete Modal Remote BYOK/);

    expect(() =>
      resolveMcpConfig({
        KUBIK_API_KEY: "kbk_1",
        KUBIK_BYOK_MODAL_TOKEN_ID: "ak-onlyTokenId12345678",
        KUBIK_BYOK_MODAL_ENVIRONMENT: "staging",
      }),
    ).toThrow(/Incomplete Modal Remote BYOK/);

    expect(() =>
      resolveMcpConfig({ KUBIK_ROUTING_CHAIN: "daytona,unknown_provider" }),
    ).toThrow(/Invalid Provider/);
  });

  it("redacts API keys, short/long Bearer headers, JSON/object secret fields, and extra runtime secrets", () => {
    const raw =
      'Auth failed with Authorization: Bearer secret_token_xyz, short Bearer ab, key kbk_live_987, dtn_abc123, lx_a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v, tk_abcdefghij0123456789abcdefghij, {"daytonaApiKey":"custom-raw-val","luxorApiKey":"plainluxorsecret123"}, ?apiKey=query_secret_1';
    const scrubbed = redactSensitiveText(raw, ["custom-raw-val"]);
    expect(scrubbed).not.toContain("secret_token_xyz");
    expect(scrubbed).not.toContain("Bearer ab");
    expect(scrubbed).not.toContain("kbk_live_987");
    expect(scrubbed).not.toContain("dtn_abc123");
    expect(scrubbed).not.toContain(
      "lx_a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v",
    );
    expect(scrubbed).not.toContain("tk_abcdefghij0123456789abcdefghij");
    expect(scrubbed).not.toContain("plainluxorsecret123");
    expect(scrubbed).not.toContain("custom-raw-val");
    expect(scrubbed).not.toContain("query_secret_1");
    expect(scrubbed).toContain("Bearer [REDACTED]");
    expect(scrubbed).toContain("[REDACTED]");

    // Ordinary identifiers and short values with lx_/tk_ prefixes are not credential-shaped and stay visible.
    const benign = redactSensitiveText(
      "tk_size and lx_session_1 and const tk_value = 1",
    );
    expect(benign).toBe("tk_size and lx_session_1 and const tk_value = 1");

    const objScrubbed = redactDeep({
      ok: true,
      apiKey: "unprefixed_raw_secret",
      nested: {
        token: "tok_val",
        blaxelWorkspace: "my-ws",
        luxorApiKey: "lx_obj_secret",
        safe: "public",
      },
    });
    expect(objScrubbed).toEqual({
      ok: true,
      apiKey: "[REDACTED]",
      nested: {
        token: "[REDACTED]",
        blaxelWorkspace: "[REDACTED]",
        luxorApiKey: "[REDACTED]",
        safe: "public",
      },
    });
  });

  it("redacts preview tokens in URLs, headers and deep objects", () => {
    const raw =
      'https://8787-yp5whgshhzlabiew.daytonaproxy01.net https://8787-agrkpzjoy4l5ri4eycvvcvz2iy.instabox.tech?_token=secret123 GET https://p.example/app?bl_preview_token=preview_secret_1&x=1 X-Daytona-Preview-Token: header_secret_2 X-Blaxel-Preview-Token: header_secret_3 {"_token":"json_secret_4","x-blaxel-preview-token":"json_header_secret_5"}';
    const scrubbed = redactSensitiveText(raw);
    expect(scrubbed).not.toContain("preview_secret_1");
    expect(scrubbed).not.toContain("header_secret_2");
    expect(scrubbed).not.toContain("header_secret_3");
    expect(scrubbed).not.toContain("json_secret_4");
    expect(scrubbed).not.toContain("json_header_secret_5");
    expect(scrubbed).toContain("bl_preview_token=[REDACTED]");
    expect(scrubbed).toContain("https://8787-[REDACTED].daytonaproxy01.net");
    expect(scrubbed).toContain(
      "https://8787-[REDACTED].instabox.tech?_token=[REDACTED]",
    );
    expect(scrubbed).not.toMatch(
      /yp5whgshhzlabiew|agrkpzjoy4l5ri4eycvvcvz2iy|secret123/,
    );
    expect(scrubbed).toContain("X-Daytona-Preview-Token: [REDACTED]");
    expect(scrubbed).toContain('"_token":"[REDACTED]"');
    expect(scrubbed).toContain('"x-blaxel-preview-token":"[REDACTED]"');

    const modalRaw =
      'ak-0123456789abcdef as-fedcba9876543210 https://modal.example/?_modal_connect_token=connect_tok_xyz X-Kubik-Modal-Token-Id: plain-id-no-prefix X-Kubik-Modal-Token-Secret=plain-sec-no-prefix {"modalTokenId":"raw-modal-id","modalTokenSecret":"raw-modal-sec","modalEnvironment":"modal-env"}';
    const modalScrubbed = redactSensitiveText(modalRaw);
    expect(modalScrubbed).not.toContain("ak-0123456789abcdef");
    expect(modalScrubbed).not.toContain("as-fedcba9876543210");
    expect(modalScrubbed).not.toContain("connect_tok_xyz");
    expect(modalScrubbed).not.toContain("plain-id-no-prefix");
    expect(modalScrubbed).not.toContain("plain-sec-no-prefix");
    expect(modalScrubbed).not.toContain("raw-modal-id");
    expect(modalScrubbed).not.toContain("raw-modal-sec");
    expect(modalScrubbed).not.toContain("modal-env");
    expect(modalScrubbed).toContain("_modal_connect_token=[REDACTED]");
    expect(modalScrubbed).toContain("X-Kubik-Modal-Token-Id: [REDACTED]");
    expect(modalScrubbed).toContain("X-Kubik-Modal-Token-Secret=[REDACTED]");
    expect(modalScrubbed).toContain('"modalTokenId":"[REDACTED]"');
    expect(modalScrubbed).toContain('"modalTokenSecret":"[REDACTED]"');
    expect(modalScrubbed).toContain('"modalEnvironment":"[REDACTED]"');
    expect(redactSensitiveText("ak-short and as-tiny")).toBe(
      "ak-short and as-tiny",
    );

    const deep = redactDeep({
      "X-Daytona-Preview-Token": "record_secret_1",
      "X-Blaxel-Preview-Token": "record_secret_2",
      "X-Kubik-Modal-Token-Id": "modal_header_id",
      "X-Kubik-Modal-Token-Secret": "modal_header_secret",
      modalTokenId: "plain_modal_id",
      modalTokenSecret: "plain_modal_secret",
      modalEnvironment: "staging",
      _modal_connect_token: "modal_connect_secret",
      bl_preview_token: "record_secret_3",
      _token: "record_secret_4",
      safe: "visible",
      nested: { url: "https://p.example/app?_token=nested_secret_5" },
    }) as Record<string, unknown>;
    expect(deep).toEqual({
      "X-Daytona-Preview-Token": "[REDACTED]",
      "X-Blaxel-Preview-Token": "[REDACTED]",
      "X-Kubik-Modal-Token-Id": "[REDACTED]",
      "X-Kubik-Modal-Token-Secret": "[REDACTED]",
      modalTokenId: "[REDACTED]",
      modalTokenSecret: "[REDACTED]",
      modalEnvironment: "[REDACTED]",
      _modal_connect_token: "[REDACTED]",
      bl_preview_token: "[REDACTED]",
      _token: "[REDACTED]",
      safe: "visible",
      nested: { url: "https://p.example/app?_token=[REDACTED]" },
    });
  });
});

describe("PROVIDER_IDS", () => {
  it("derives from the SDK default routing chain with docker last", () => {
    expect(DEFAULT_ROUTING_CHAIN.at(-1)).toBe("docker");
    expect([...PROVIDER_IDS]).toEqual(DEFAULT_ROUTING_CHAIN);
  });
});
