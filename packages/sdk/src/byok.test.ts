import { describe, expect, it } from "vitest";
import {
  buildByokHeaders,
  BYOK_CREDENTIAL_KEYS,
  BYOK_HEADER_ENTRIES,
  BYOK_REQUIRES_COMPLETE_PROVIDER_MESSAGE,
  BYOK_SECRET_ENV_KEYS,
  ByokRequestError,
  collectByokSecretValues,
  extractByokFromEnv,
  extractByokHeaders,
  getProviderByokHeaderNames,
  getProviderByokSpec,
  isByokProviderConfigured,
  normalizeByokCredentials,
  PROVIDER_BYOK_SPECS,
  resolveRequestByok,
  validateByokCredentials,
} from "./byok.js";
import { createBlaxelAdapter } from "./providers/blaxel.js";
import { createBoxdAdapter } from "./providers/boxd.js";
import { isProviderConfiguredWithEnv } from "./providers/catalog.js";
import { redactDeep } from "./redaction.js";
import { collectStandaloneSecrets } from "./standalone/state.js";

const MODAL_MESSAGE =
  "Modal BYOK requires both a non-empty token ID and token secret.";
const VERCEL_MESSAGE =
  "Vercel BYOK requires a non-empty token, team ID and project ID together.";
const ARCHIL_MESSAGE =
  "Archil BYOK requires a non-empty API key and region together.";

function headersOf(record: Record<string, string>) {
  return (name: string) => record[name];
}

describe("BYOK table", () => {
  it("keeps keys and headers unique and every key redactable", () => {
    expect(new Set(BYOK_CREDENTIAL_KEYS).size).toBe(18);
    expect(new Set(BYOK_HEADER_ENTRIES.map(([, header]) => header)).size).toBe(
      18,
    );
    for (const key of BYOK_CREDENTIAL_KEYS) {
      expect(redactDeep({ [key]: "plain" }), key).toEqual({
        [key]: "[REDACTED]",
      });
    }
  });

  it("looks specs up by Provider and ignores unknown ids", () => {
    expect(getProviderByokSpec("vercel")?.displayName).toBe("Vercel Sandbox");
    expect(getProviderByokSpec("docker")).toBeUndefined();
    expect(getProviderByokHeaderNames("docker")).toEqual([]);
  });
});

describe("validateByokCredentials", () => {
  it("rejects partial Modal and Vercel sets, Modal first", () => {
    for (const creds of [
      { modalTokenId: "ak" },
      { modalTokenSecret: "as" },
      { modalEnvironment: "" },
      { modalTokenId: "ak", vercelToken: "v" },
    ]) {
      expect(validateByokCredentials(creds)).toEqual({
        ok: false,
        providerId: "modal",
        message: MODAL_MESSAGE,
      });
    }
    expect(
      validateByokCredentials({ vercelToken: "v", vercelTeamId: "t" }),
    ).toEqual({ ok: false, providerId: "vercel", message: VERCEL_MESSAGE });
  });

  it("rejects a partial Archil set in either direction", () => {
    for (const creds of [
      { archilApiKey: "key-0123456789abcdef0123456789" },
      { archilRegion: "aws-us-east-1" },
      { archilApiKey: "key-0123456789abcdef0123456789", archilRegion: "" },
      { archilRegion: " ", luxorApiKey: "lx_key" },
    ]) {
      expect(validateByokCredentials(creds)).toEqual({
        ok: false,
        providerId: "archil",
        message: ARCHIL_MESSAGE,
      });
    }
    expect(
      validateByokCredentials({
        archilApiKey: "key-0123456789abcdef0123456789",
        archilRegion: "aws-us-west-2",
      }),
    ).toEqual({ ok: true, configuredProviders: ["archil"] });
  });

  it("treats partial Blaxel and Boxd sets as unconfigured", () => {
    expect(
      validateByokCredentials({
        blaxelApiKey: "bl",
        boxdRegion: "eu",
        daytonaApiKey: "dtn",
        spritesToken: "  ",
      }),
    ).toEqual({ ok: true, configuredProviders: ["daytona"] });
  });
});

describe("headers", () => {
  it("normalizes and builds only non-empty string fields", () => {
    expect(
      normalizeByokCredentials({ luxorApiKey: " lx ", boxdApiKey: 1, x: "y" }),
    ).toEqual({ luxorApiKey: "lx" });
    expect(buildByokHeaders({ luxorApiKey: " lx ", boxdRegion: " " })).toEqual({
      "X-Kubik-Luxor-Key": "lx",
    });
    expect(buildByokHeaders()).toEqual({});
  });

  it("counts an empty header as partial only where partial sets are rejected", () => {
    expect(
      extractByokHeaders(headersOf({ "X-Kubik-Daytona-Key": "" })),
    ).toEqual({
      credentials: {},
      configuredProviders: [],
      hasAnyHeader: false,
    });
    expect(
      extractByokHeaders(headersOf({ "X-Kubik-Modal-Environment": "" })).error,
    ).toEqual({ providerId: "modal", message: MODAL_MESSAGE });
  });

  it("returns partial sets so forwarding surfaces can pass them on", () => {
    const result = extractByokHeaders(
      headersOf({ "X-Kubik-Vercel-Token": "v" }),
    );
    expect(result.credentials).toEqual({ vercelToken: "v" });
    expect(result.hasAnyHeader).toBe(true);
    expect(result.error?.providerId).toBe("vercel");
  });

  it("builds both Archil headers and rejects a lone region", () => {
    expect(
      buildByokHeaders({
        archilApiKey: " key-0123456789abcdef0123456789 ",
        archilRegion: " aws-eu-west-1 ",
      }),
    ).toEqual({
      "X-Kubik-Archil-Key": "key-0123456789abcdef0123456789",
      "X-Kubik-Archil-Region": "aws-eu-west-1",
    });
    expect(
      extractByokHeaders(
        headersOf({ "X-Kubik-Archil-Region": "aws-us-east-1" }),
      ),
    ).toEqual({
      credentials: { archilRegion: "aws-us-east-1" },
      configuredProviders: [],
      hasAnyHeader: true,
      error: { providerId: "archil", message: ARCHIL_MESSAGE },
    });
  });
});

describe("extractByokFromEnv", () => {
  const ambientEnv = {
    KUBIK_BYOK_DAYTONA_API_KEY: "explicit",
    DAYTONA_API_KEY: "ambient",
    MODAL_TOKEN_ID: "ak",
  };

  it("reads ambient variables only in ambient and standalone modes", () => {
    expect(extractByokFromEnv(ambientEnv, "remote")).toEqual({
      credentials: { daytonaApiKey: "explicit" },
      configuredProviders: ["daytona"],
    });
    expect(extractByokFromEnv(ambientEnv, "ambient").error).toEqual({
      providerId: "modal",
      message:
        "Incomplete Modal Remote BYOK configuration: KUBIK_BYOK_MODAL_TOKEN_ID/MODAL_TOKEN_ID and KUBIK_BYOK_MODAL_TOKEN_SECRET/MODAL_TOKEN_SECRET must be set together.",
      hint: "Set both KUBIK_BYOK_MODAL_TOKEN_ID/MODAL_TOKEN_ID and KUBIK_BYOK_MODAL_TOKEN_SECRET/MODAL_TOKEN_SECRET or unset the partial pair.",
    });
    expect(extractByokFromEnv(ambientEnv, "standalone")).toEqual({
      credentials: { daytonaApiKey: "ambient", modalTokenId: "ak" },
      configuredProviders: ["daytona"],
    });
  });

  it("names the missing variables for an optional field set alone", () => {
    expect(
      extractByokFromEnv({ KUBIK_BYOK_BOXD_REGION: "eu" }, "remote").error,
    ).toEqual({
      providerId: "boxd",
      message:
        "Incomplete Boxd Remote BYOK configuration: KUBIK_BYOK_BOXD_API_KEY is required when Boxd region is set.",
      hint: "Set KUBIK_BYOK_BOXD_API_KEY alongside KUBIK_BYOK_BOXD_REGION.",
    });
    expect(
      extractByokFromEnv({ MODAL_ENVIRONMENT: "dev" }, "ambient").error
        ?.message,
    ).toBe(
      "Incomplete Modal Remote BYOK configuration: KUBIK_BYOK_MODAL_TOKEN_ID (or MODAL_TOKEN_ID) and KUBIK_BYOK_MODAL_TOKEN_SECRET (or MODAL_TOKEN_SECRET) are required when Modal environment is set.",
    );
    expect(
      extractByokFromEnv(
        { KUBIK_BYOK_ARCHIL_KEY: "key-0123456789abcdef01" },
        "remote",
      ).error,
    ).toEqual({
      providerId: "archil",
      message:
        "Incomplete Archil Remote BYOK configuration: KUBIK_BYOK_ARCHIL_KEY and KUBIK_BYOK_ARCHIL_REGION must be set together.",
      hint: "Set both KUBIK_BYOK_ARCHIL_KEY and KUBIK_BYOK_ARCHIL_REGION or unset the partial pair.",
    });
    // Standalone mode never rejects a partial set; it is simply unconfigured.
    expect(
      extractByokFromEnv(
        { ARCHIL_API_KEY: "key-0123456789abcdef01" },
        "standalone",
      ),
    ).toEqual({
      credentials: { archilApiKey: "key-0123456789abcdef01" },
      configuredProviders: [],
    });
  });
});

describe("secrets", () => {
  const creds = {
    modalTokenId: " ak ",
    modalEnvironment: "dev",
    vercelTeamId: "team",
    blaxelWorkspace: "ws",
  };

  it("adds identifiers only when asked", () => {
    expect(collectByokSecretValues(creds)).toEqual(["ak"]);
    expect(
      collectByokSecretValues(creds, { includeIdentifiers: true }),
    ).toEqual(["ws", "ak", "team"]);
    expect(BYOK_SECRET_ENV_KEYS).toContain("KUBIK_BYOK_SPRITES_KEY");
    expect(BYOK_SECRET_ENV_KEYS).toContain("KUBIK_BYOK_ARCHIL_KEY");
    expect(BYOK_SECRET_ENV_KEYS).not.toContain("VERCEL_TEAM_ID");
    expect(BYOK_SECRET_ENV_KEYS).not.toContain("KUBIK_BYOK_ARCHIL_REGION");
  });
});

describe("isByokProviderConfigured", () => {
  const BLAXEL_ENV = { BL_API_KEY: "env-key", BL_WORKSPACE: "env-ws" };
  const MODAL_ENV = {
    MODAL_TOKEN_ID: "env-id",
    MODAL_TOKEN_SECRET: "env-secret",
  };

  it("never mixes caller credentials with environment variables", () => {
    expect(
      isByokProviderConfigured(
        "blaxel",
        { blaxelApiKey: "caller-key" },
        {
          BL_WORKSPACE: "env-ws",
        },
      ),
    ).toBe(false);
    expect(
      isByokProviderConfigured(
        "blaxel",
        { blaxelWorkspace: "caller-ws" },
        {
          BL_API_KEY: "env-key",
        },
      ),
    ).toBe(false);
    expect(
      isByokProviderConfigured(
        "blaxel",
        { blaxelApiKey: "k", blaxelWorkspace: "w" },
        BLAXEL_ENV,
      ),
    ).toBe(true);
    expect(isByokProviderConfigured("blaxel", undefined, BLAXEL_ENV)).toBe(
      true,
    );
    expect(
      isByokProviderConfigured("blaxel", { byokOnly: true }, BLAXEL_ENV),
    ).toBe(false);
  });

  it("rejects an optional-only caller set even when the environment is complete", () => {
    expect(
      isByokProviderConfigured("modal", { modalEnvironment: "dev" }, MODAL_ENV),
    ).toBe(false);
    expect(
      isByokProviderConfigured("modal", { modalTokenId: "id" }, MODAL_ENV),
    ).toBe(false);
    expect(
      isByokProviderConfigured(
        "boxd",
        { boxdRegion: "us" },
        {
          BOXD_API_KEY: "env-key",
        },
      ),
    ).toBe(false);
    expect(
      isByokProviderConfigured("modal", {
        modalTokenId: "id",
        modalTokenSecret: "secret",
      }),
    ).toBe(true);
  });

  it("derives every Provider's completeness rule from the spec table", () => {
    for (const spec of PROVIDER_BYOK_SPECS) {
      const required = spec.fields.filter((field) => field.required);
      // A lone required field only completes a multi-field Provider.
      if (required.length > 1) {
        for (const field of required) {
          expect(
            isByokProviderConfigured(
              spec.providerId,
              { [field.key]: "value" },
              {},
            ),
            `${spec.providerId} caller ${field.key} alone`,
          ).toBe(false);
        }
      }
      const complete = Object.fromEntries(
        spec.fields.map((field) => [field.key, `${field.key}-value`]),
      );
      expect(
        isByokProviderConfigured(spec.providerId, complete, {}),
        `${spec.providerId} complete caller set`,
      ).toBe(true);
      const envComplete = Object.fromEntries(
        spec.fields.map((field) => [
          field.standaloneEnv,
          `${field.key}-env-value`,
        ]),
      );
      expect(
        isByokProviderConfigured(spec.providerId, undefined, envComplete),
        `${spec.providerId} complete environment set`,
      ).toBe(true);
      for (const field of required) {
        const partialEnv = { ...envComplete };
        delete partialEnv[field.standaloneEnv];
        expect(
          isByokProviderConfigured(spec.providerId, undefined, partialEnv),
          `${spec.providerId} environment without ${field.standaloneEnv}`,
        ).toBe(false);
      }
    }
  });
});

describe("isProviderConfiguredWithEnv", () => {
  const BLAXEL_ENV = { BL_API_KEY: "env-key", BL_WORKSPACE: "env-ws" };
  const MODAL_ENV = {
    MODAL_TOKEN_ID: "env-id",
    MODAL_TOKEN_SECRET: "env-secret",
  };

  it("delegates cloud Providers to the spec table and never mixes sources", () => {
    expect(
      isProviderConfiguredWithEnv(
        "blaxel",
        { blaxelApiKey: "caller-key" },
        {
          BL_WORKSPACE: "env-ws",
        },
      ),
    ).toBe(false);
    expect(
      isProviderConfiguredWithEnv(
        "blaxel",
        { blaxelWorkspace: "caller-ws" },
        {
          BL_API_KEY: "env-key",
        },
      ),
    ).toBe(false);
    expect(
      isProviderConfiguredWithEnv(
        "modal",
        { modalEnvironment: "dev" },
        MODAL_ENV,
      ),
    ).toBe(false);
    expect(
      isProviderConfiguredWithEnv(
        "boxd",
        { boxdRegion: "us" },
        {
          BOXD_API_KEY: "env-key",
        },
      ),
    ).toBe(false);
    expect(
      isProviderConfiguredWithEnv(
        "blaxel",
        { blaxelApiKey: "k", blaxelWorkspace: "w" },
        BLAXEL_ENV,
      ),
    ).toBe(true);
    expect(isProviderConfiguredWithEnv("blaxel", undefined, BLAXEL_ENV)).toBe(
      true,
    );
    expect(isProviderConfiguredWithEnv("modal", undefined, MODAL_ENV)).toBe(
      true,
    );
  });

  it("keeps the Docker flag outside the spec table", () => {
    expect(
      isProviderConfiguredWithEnv("docker", { dockerEnabled: true }, {}),
    ).toBe(true);
    expect(
      isProviderConfiguredWithEnv("docker", undefined, {
        KUBIK_DOCKER_ENABLED: "1",
      }),
    ).toBe(true);
    expect(
      isProviderConfiguredWithEnv(
        "docker",
        { byokOnly: true },
        {
          KUBIK_DOCKER_ENABLED: "1",
        },
      ),
    ).toBe(false);
  });
});

describe("adapter.configured", () => {
  const BLAXEL_ENV = { BL_API_KEY: "env-key", BL_WORKSPACE: "env-ws" };
  const BOXD_ENV = { BOXD_API_KEY: "env-key", BOXD_REGION: "env-region" };

  it("matches isProviderConfiguredWithEnv for Blaxel caller sets", () => {
    const adapter = createBlaxelAdapter(undefined, BLAXEL_ENV);
    const partialSets = [
      { blaxelApiKey: "caller-key" },
      { blaxelWorkspace: "caller-ws" },
    ];
    for (const creds of [...partialSets, undefined, { byokOnly: true }]) {
      expect(adapter.configured(creds)).toBe(
        isProviderConfiguredWithEnv("blaxel", creds, BLAXEL_ENV),
      );
    }
    for (const creds of partialSets) {
      expect(adapter.configured(creds), JSON.stringify(creds)).toBe(false);
    }
  });

  it("matches isProviderConfiguredWithEnv for Boxd caller sets", () => {
    const adapter = createBoxdAdapter(undefined, BOXD_ENV);
    const regionOnly = { boxdRegion: "caller-region" };
    expect(adapter.configured(regionOnly)).toBe(false);
    expect(adapter.configured(regionOnly)).toBe(
      isProviderConfiguredWithEnv("boxd", regionOnly, BOXD_ENV),
    );
    expect(
      adapter.configured({ boxdApiKey: "caller-key", boxdRegion: "us" }),
    ).toBe(true);
  });
});

describe("collectStandaloneSecrets", () => {
  const fields = PROVIDER_BYOK_SPECS.flatMap((spec) => spec.fields);

  it("collects every secret and identifier field from credentials and environment", () => {
    // One value configured identically in both sources exercises deduplication.
    const shared = "cred-daytonaApiKey-value";
    const credentials = Object.fromEntries(
      fields.map((field) => [field.key, `cred-${field.key}-value`]),
    );
    const env = Object.fromEntries(
      fields.map((field) => [field.standaloneEnv, `env-${field.key}-value`]),
    );
    env.DAYTONA_API_KEY = shared;
    const secrets = collectStandaloneSecrets(credentials, env);
    for (const field of fields) {
      if (!field.secret && !field.identifier) continue;
      expect(secrets, `credentials ${field.key}`).toContain(
        `cred-${field.key}-value`,
      );
      expect(secrets, `environment ${field.standaloneEnv}`).toContain(
        field.standaloneEnv === "DAYTONA_API_KEY"
          ? shared
          : `env-${field.key}-value`,
      );
    }
    expect(
      secrets.filter((value) => value === shared),
      "value shared by credentials and environment is deduplicated",
    ).toHaveLength(1);
    const optionalFields = fields.filter(
      (field) => !field.secret && !field.identifier,
    );
    expect(optionalFields.map((field) => field.key)).toEqual([
      "boxdRegion",
      "modalEnvironment",
      "archilRegion",
    ]);
    for (const field of optionalFields) {
      expect(secrets, `optional ${field.key}`).not.toContain(
        `cred-${field.key}-value`,
      );
      expect(secrets, `optional ${field.key} environment`).not.toContain(
        `env-${field.key}-value`,
      );
    }
    expect(new Set(secrets).size, "no duplicate secret values").toBe(
      secrets.length,
    );
  });

  it("drops values shorter than four characters", () => {
    expect(collectStandaloneSecrets({ daytonaApiKey: "abc" }, {})).toEqual([]);
    expect(collectStandaloneSecrets({ daytonaApiKey: "abcd" }, {})).toEqual([
      "abcd",
    ]);
  });
});

describe("resolveRequestByok", () => {
  it("returns undefined when no source was supplied", () => {
    expect(resolveRequestByok(undefined)).toBeUndefined();
  });

  it("rejects an object that completes no Provider with the shared message", () => {
    for (const source of [
      {},
      { blaxelApiKey: "" },
      { smolmachinesApiKey: undefined },
    ]) {
      expect(() => resolveRequestByok(source)).toThrow(ByokRequestError);
      expect(() => resolveRequestByok(source)).toThrow(
        BYOK_REQUIRES_COMPLETE_PROVIDER_MESSAGE,
      );
    }
  });

  it("rejects a partial rejectPartial object set with the Provider message", () => {
    expect(() => resolveRequestByok({ modalTokenId: "id" })).toThrow(
      MODAL_MESSAGE,
    );
    expect(() => resolveRequestByok({ vercelToken: "token" })).toThrow(
      ByokRequestError,
    );
    expect(() => resolveRequestByok({ vercelToken: "token" })).toThrow(
      VERCEL_MESSAGE,
    );
  });

  it("returns trimmed byokOnly credentials for a complete object set", () => {
    expect(
      resolveRequestByok({ blaxelApiKey: " key ", blaxelWorkspace: " ws " }),
    ).toEqual({
      credentials: {
        blaxelApiKey: "key",
        blaxelWorkspace: "ws",
        byokOnly: true,
      },
      configuredProviders: ["blaxel"],
    });
  });

  it("keeps an incomplete non-partial object when requireComplete is false", () => {
    expect(
      resolveRequestByok({ blaxelApiKey: "key" }, { requireComplete: false }),
    ).toEqual({
      credentials: { blaxelApiKey: "key", byokOnly: true },
      configuredProviders: [],
    });
    expect(resolveRequestByok({}, { requireComplete: false })).toBeUndefined();
  });

  it("returns undefined when no BYOK header was supplied", () => {
    expect(resolveRequestByok(headersOf({}))).toBeUndefined();
    expect(
      resolveRequestByok(headersOf({ "X-Kubik-Daytona-Key": "" })),
    ).toBeUndefined();
  });

  it("rejects a partial rejectPartial header set with the Provider message", () => {
    expect(() =>
      resolveRequestByok(headersOf({ "X-Kubik-Modal-Token-Id": "id" })),
    ).toThrow(MODAL_MESSAGE);
    expect(() =>
      resolveRequestByok(
        headersOf({ "X-Kubik-Archil-Region": "aws-us-east-1" }),
      ),
    ).toThrow(ARCHIL_MESSAGE);
  });

  it("rejects headers that complete no Provider with the shared message", () => {
    expect(() =>
      resolveRequestByok(headersOf({ "X-Kubik-Blaxel-Key": "key" })),
    ).toThrow(ByokRequestError);
    expect(() =>
      resolveRequestByok(headersOf({ "X-Kubik-Blaxel-Key": "key" })),
    ).toThrow(BYOK_REQUIRES_COMPLETE_PROVIDER_MESSAGE);
  });

  it("keeps incomplete non-partial headers when requireComplete is false", () => {
    expect(
      resolveRequestByok(headersOf({ "X-Kubik-Blaxel-Key": "key" }), {
        requireComplete: false,
      }),
    ).toEqual({
      credentials: { blaxelApiKey: "key", byokOnly: true },
      configuredProviders: [],
    });
  });

  it("resolves complete headers into trimmed byokOnly credentials", () => {
    expect(
      resolveRequestByok(
        headersOf({
          "X-Kubik-Blaxel-Key": " key ",
          "X-Kubik-Blaxel-Workspace": " ws ",
        }),
      ),
    ).toEqual({
      credentials: {
        blaxelApiKey: "key",
        blaxelWorkspace: "ws",
        byokOnly: true,
      },
      configuredProviders: ["blaxel"],
    });
  });

  it("exposes the Provider on ByokRequestError for error mapping", () => {
    const error = new ByokRequestError("message", "modal");
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toBe("message");
    expect(error.providerId).toBe("modal");
    expect(new ByokRequestError("message").providerId).toBeUndefined();
  });
});
