import { describe, expect, it } from "vitest";
import {
  buildByokHeaders,
  BYOK_CREDENTIAL_KEYS,
  BYOK_HEADER_ENTRIES,
  BYOK_SECRET_ENV_KEYS,
  collectByokSecretValues,
  extractByokFromEnv,
  extractByokHeaders,
  getProviderByokHeaderNames,
  getProviderByokSpec,
  normalizeByokCredentials,
  validateByokCredentials,
} from "./byok.js";
import { redactDeep } from "./redaction.js";

const MODAL_MESSAGE =
  "Modal BYOK requires both a non-empty token ID and token secret.";
const VERCEL_MESSAGE =
  "Vercel BYOK requires a non-empty token, team ID and project ID together.";

function headersOf(record: Record<string, string>) {
  return (name: string) => record[name];
}

describe("BYOK table", () => {
  it("keeps keys and headers unique and every key redactable", () => {
    expect(new Set(BYOK_CREDENTIAL_KEYS).size).toBe(14);
    expect(new Set(BYOK_HEADER_ENTRIES.map(([, header]) => header)).size).toBe(
      14,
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
    expect(BYOK_SECRET_ENV_KEYS).not.toContain("VERCEL_TEAM_ID");
  });
});
