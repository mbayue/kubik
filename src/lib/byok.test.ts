import { describe, expect, it } from "vitest";
import { PROVIDER_CATALOG } from "../../packages/sdk/src/providers/catalog";
import { PROVIDER_BYOK_SPECS } from "../../packages/sdk/src/byok";
import {
  BYOK_FIELDS,
  getActiveByokProviders,
  getMissingByokDraftFields,
  type SessionByokCredentials,
  isByokDraftDirty,
  writeSessionByok,
} from "./byok";

describe("BYOK_FIELDS", () => {
  it("lists each BYOK field once, and every cloud Provider has a BYOK spec that unlocks from its required fields", () => {
    expect(new Set(BYOK_FIELDS).size).toBe(BYOK_FIELDS.length);

    const cloudProviderIds = PROVIDER_CATALOG.filter(
      (p) => p.kind === "real",
    ).map((p) => p.id);
    expect(PROVIDER_BYOK_SPECS.map((s) => s.providerId).sort()).toEqual(
      [...cloudProviderIds].sort(),
    );

    for (const spec of PROVIDER_BYOK_SPECS) {
      expect(spec.fields.some((f) => f.required && f.secret)).toBe(true);

      const credentials: SessionByokCredentials = Object.fromEntries(
        spec.fields
          .filter((field) => field.required)
          .map((field) => [field.key, "fixture-value"]),
      );
      expect(getActiveByokProviders(credentials)).toEqual([spec.providerId]);

      const requiredFields = spec.fields.filter((field) => field.required);
      if (requiredFields.length >= 2) {
        const partial = { ...credentials };
        delete partial[requiredFields[0].key];
        expect(getActiveByokProviders(partial)).toEqual([]);
      }
    }
  });
});

describe("getMissingByokDraftFields", () => {
  it("returns all missing required fields across partial groups", () => {
    expect(
      getMissingByokDraftFields({
        blaxelApiKey: "fixture-value",
        modalEnvironment: "dev",
        vercelTeamId: "fixture-value",
        vercelProjectId: " ",
        archilRegion: "aws-us-east-1",
      }),
    ).toEqual({
      blaxel: ["blaxelWorkspace"],
      modal: ["modalTokenId", "modalTokenSecret"],
      vercel: ["vercelToken", "vercelProjectId"],
      archil: ["archilApiKey"],
    });
  });

  it("accepts empty and complete groups without requiring optional fields", () => {
    expect(getMissingByokDraftFields({ blaxelWorkspace: " " })).toEqual({});
    expect(
      getMissingByokDraftFields({
        blaxelApiKey: "fixture-value",
        blaxelWorkspace: "fixture-value",
        modalTokenId: "fixture-value",
        modalTokenSecret: "fixture-value",
        vercelToken: "fixture-value",
        vercelTeamId: "fixture-value",
        vercelProjectId: "fixture-value",
        archilApiKey: "fixture-value",
        archilRegion: "aws-us-east-1",
        boxdRegion: "fra",
      }),
    ).toEqual({});
  });
});

describe("Modal BYOK", () => {
  it("stores trimmed Modal credentials and unlocks Modal with both tokens", () => {
    const creds = {
      modalTokenId: " caller-id ",
      modalTokenSecret: " caller-secret ",
      modalEnvironment: " dev ",
    };
    expect(writeSessionByok(creds)).toEqual({
      modalTokenId: "caller-id",
      modalTokenSecret: "caller-secret",
      modalEnvironment: "dev",
    });
    expect(getActiveByokProviders(creds)).toEqual(["modal"]);
    expect(
      getActiveByokProviders({ ...creds, modalEnvironment: undefined }),
    ).toEqual(["modal"]);
  });

  it("discards incomplete Modal credentials and leaves other Provider keys usable", () => {
    const creds = {
      modalTokenId: "caller-id",
      modalTokenSecret: " ",
      modalEnvironment: "dev",
      daytonaApiKey: "daytona-key",
    };
    expect(writeSessionByok(creds)).toEqual({ daytonaApiKey: "daytona-key" });
    expect(getActiveByokProviders(creds)).toEqual(["daytona"]);
  });
});

describe("Vercel BYOK", () => {
  it("stores trimmed Vercel credentials and unlocks Vercel with the whole triple", () => {
    const creds = {
      vercelToken: " vcp_caller_token_0123456789 ",
      vercelTeamId: " team_caller ",
      vercelProjectId: " prj_caller ",
    };
    expect(writeSessionByok(creds)).toEqual({
      vercelToken: "vcp_caller_token_0123456789",
      vercelTeamId: "team_caller",
      vercelProjectId: "prj_caller",
    });
    expect(getActiveByokProviders(creds)).toEqual(["vercel"]);
  });

  it("discards a partial Vercel triple and leaves other Provider keys usable", () => {
    const creds = {
      vercelToken: "vcp_caller_token_0123456789",
      vercelTeamId: "team_caller",
      luxorApiKey: "luxor-key",
    };
    expect(writeSessionByok(creds)).toEqual({ luxorApiKey: "luxor-key" });
    expect(getActiveByokProviders(creds)).toEqual(["luxor"]);
  });
});

describe("Sprites BYOK", () => {
  it("stores the trimmed token and unlocks Sprites with it alone", () => {
    const creds = { spritesToken: " sprites-token " };
    expect(writeSessionByok(creds)).toEqual({ spritesToken: "sprites-token" });
    expect(getActiveByokProviders(creds)).toEqual(["sprites"]);
    expect(getActiveByokProviders({ spritesToken: "  " })).toEqual([]);
  });
});

describe("Smol Machines BYOK", () => {
  it("stores the trimmed key and unlocks Smol Machines with it alone", () => {
    const creds = { smolmachinesApiKey: " smk_test_key " };
    expect(writeSessionByok(creds)).toEqual({
      smolmachinesApiKey: "smk_test_key",
    });
    expect(getActiveByokProviders(creds)).toEqual(["smolmachines"]);
    expect(getActiveByokProviders({ smolmachinesApiKey: "  " })).toEqual([]);
  });
});

describe("Archil BYOK", () => {
  it("stores the trimmed pair and unlocks Archil with both fields", () => {
    const creds = {
      archilApiKey: " archil-key ",
      archilRegion: " aws-us-east-1 ",
    };
    expect(writeSessionByok(creds)).toEqual({
      archilApiKey: "archil-key",
      archilRegion: "aws-us-east-1",
    });
    expect(getActiveByokProviders(creds)).toEqual(["archil"]);
  });

  it("discards a partial Archil pair and leaves other Provider keys usable", () => {
    for (const partial of [
      { archilApiKey: "archil-key" },
      { archilRegion: "aws-us-east-1" },
    ]) {
      const creds = { ...partial, luxorApiKey: "luxor-key" };
      expect(writeSessionByok(creds)).toEqual({ luxorApiKey: "luxor-key" });
      expect(getActiveByokProviders(creds)).toEqual(["luxor"]);
    }
  });
});

describe("isByokDraftDirty", () => {
  it("is clean when nothing was typed and nothing is saved", () => {
    expect(isByokDraftDirty({}, {})).toBe(false);
    expect(isByokDraftDirty({ daytonaApiKey: "", boxdRegion: "   " }, {})).toBe(
      false,
    );
  });

  it("is clean when the draft matches the saved keys apart from whitespace", () => {
    const saved = { daytonaApiKey: "dtn_1", blaxelWorkspace: "ws" };
    expect(isByokDraftDirty({ ...saved }, saved)).toBe(false);
    expect(
      isByokDraftDirty(
        { daytonaApiKey: " dtn_1 ", blaxelWorkspace: "ws\n" },
        saved,
      ),
    ).toBe(false);
  });

  it("is dirty when a key was typed, changed or removed", () => {
    expect(isByokDraftDirty({ luxorApiKey: "lx_1" }, {})).toBe(true);
    expect(
      isByokDraftDirty({ daytonaApiKey: "dtn_2" }, { daytonaApiKey: "dtn_1" }),
    ).toBe(true);
    expect(
      isByokDraftDirty({ daytonaApiKey: "" }, { daytonaApiKey: "dtn_1" }),
    ).toBe(true);
  });

  it("checks every BYOK field, including the Blaxel workspace and Boxd region", () => {
    for (const field of BYOK_FIELDS) {
      expect(isByokDraftDirty({ [field]: "x" }, {}), field).toBe(true);
    }
  });
});
