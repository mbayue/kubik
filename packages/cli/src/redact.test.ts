// @vitest-environment node
import { describe, expect, it } from "vitest";
import { redactDeep, redactSensitiveText } from "./redact.js";

describe("cli redaction parity", () => {
  it("redacts Bearer tokens and known Provider/API key prefixes", () => {
    const text = [
      "Authorization: Bearer abc.def.ghi-123",
      "key=kbk_live_abcdef",
      "daytona=dtn_abcdef123",
      "blaxel=bl_secretkey1",
      "instabox=ibk_abcdef",
      "boxd=bxd_abcdef",
      "luxor=lx_abcdefghijklmnopqrst",
      "tk=tk_abcdefghijklmnopqrst",
      "modalId=ak-0123456789abcdef",
      "modalSec=as-fedcba9876543210",
    ].join(" ");
    const scrubbed = redactSensitiveText(text);
    expect(scrubbed).toContain("Bearer [REDACTED]");
    expect(scrubbed).not.toContain("abc.def.ghi-123");
    for (const prefix of [
      "kbk_",
      "dtn_",
      "bl_",
      "ibk_",
      "bxd_",
      "lx_",
      "tk_",
      "ak-",
      "as-",
    ]) {
      expect(scrubbed).not.toContain(prefix);
    }
    expect(scrubbed).toContain("[REDACTED]");
    expect(redactSensitiveText("ak-short and as-tiny")).toBe(
      "ak-short and as-tiny",
    );
  });

  it("does not treat bl_preview_token as a bare key prefix and redacts preview params, headers, and hosts", () => {
    const text =
      "https://3000-abcdefghijk.daytonaproxy01.net/?bl_preview_token=tok_123456&_modal_connect_token=modal_tok_789&_token=secret999 " +
      "x-daytona-preview-token: header-token-xyz " +
      "x-kubik-modal-token-id: raw-modal-id " +
      "x-kubik-modal-token-secret=raw-modal-sec " +
      "https://3000-zzzzzzzzzz.instabox.tech/x";
    const scrubbed = redactSensitiveText(text);
    expect(scrubbed).not.toContain("tok_123456");
    expect(scrubbed).not.toContain("modal_tok_789");
    expect(scrubbed).not.toContain("raw-modal-id");
    expect(scrubbed).not.toContain("raw-modal-sec");
    expect(scrubbed).not.toContain("secret999");
    expect(scrubbed).not.toContain("header-token-xyz");
    expect(scrubbed).not.toContain("abcdefghijk");
    expect(scrubbed).not.toContain("zzzzzzzzzz");
    expect(scrubbed).toContain("bl_preview_token=[REDACTED]");
    expect(scrubbed).toContain("_modal_connect_token=[REDACTED]");
    expect(scrubbed).toContain("_token=[REDACTED]");
    expect(scrubbed).toContain("x-daytona-preview-token: [REDACTED]");
    expect(scrubbed).toContain("x-kubik-modal-token-id: [REDACTED]");
    expect(scrubbed).toContain("x-kubik-modal-token-secret=[REDACTED]");
    expect(scrubbed).toContain("3000-[REDACTED].daytonaproxy01.net");
    expect(scrubbed).toContain("3000-[REDACTED].instabox.tech");
  });

  it("redacts sensitive JSON fields and URL/query parameters", () => {
    const input =
      '{"apiKey":"my-secret-key","modalTokenId":"plain-id","modalTokenSecret":"plain-sec","modalEnvironment":"prod","nested":{"ownerSecret":"own-secret"}} api_key=abc123&token=xyz789';
    const scrubbed = redactSensitiveText(input);
    expect(scrubbed).toBe(
      '{"apiKey":"[REDACTED]","modalTokenId":"[REDACTED]","modalTokenSecret":"[REDACTED]","modalEnvironment":"[REDACTED]","nested":{"ownerSecret":"[REDACTED]"}} api_key=[REDACTED]&token=[REDACTED]',
    );
  });

  it("redacts Vercel token prefixes, prefix-less credential fields and BYOK headers", () => {
    const prefixes = ["vcp", "vci", "vca", "vcr", "vck"].map(
      (prefix) => `${prefix}_abcdefghij0123456789`,
    );
    expect(redactSensitiveText(prefixes.join(" "))).toBe(
      prefixes.map(() => "[REDACTED]").join(" "),
    );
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
        "x-kubik-vercel-token": "plain_header_token",
      }),
    ).toEqual({
      vercelToken: "[REDACTED]",
      vercelTeamId: "[REDACTED]",
      vercelProjectId: "[REDACTED]",
      "x-kubik-vercel-token": "[REDACTED]",
    });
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

  it("redacts extraSecrets (length >= 4), ignores short ones, and replaces longest matches first", () => {
    const scrubbed = redactSensitiveText("prefix-abc123-suffix abc abcd", [
      "abc",
      "abcd",
      "abc123",
      "abc123",
    ]);
    expect(scrubbed).toBe("prefix-[REDACTED]-suffix abc [REDACTED]");
  });

  it("redactDeep recursively scrubs strings, redacts sensitive object keys, and leaves original untouched", () => {
    const original = {
      apiKey: "top-secret",
      daytonaApiKey: "dtn_abc12345",
      blaxelWorkspace: "my-workspace",
      modalTokenId: "plain-modal-id",
      modalTokenSecret: "plain-modal-secret",
      modalEnvironment: "staging",
      _modal_connect_token: "modal-connect-tok",
      token: null,
      secret: "",
      nested: [
        {
          authorization: "Bearer abcdef",
          safe: "value-with-kbk_abcdef123 inside",
        },
        "plain secret value",
      ],
    };
    const clone = redactDeep(original, ["plain secret value"]);
    expect(clone).toEqual({
      apiKey: "[REDACTED]",
      daytonaApiKey: "[REDACTED]",
      blaxelWorkspace: "[REDACTED]",
      modalTokenId: "[REDACTED]",
      modalTokenSecret: "[REDACTED]",
      modalEnvironment: "[REDACTED]",
      _modal_connect_token: "[REDACTED]",
      token: null,
      secret: "",
      nested: [
        {
          authorization: "[REDACTED]",
          safe: "value-with-[REDACTED] inside",
        },
        "[REDACTED]",
      ],
    });
    expect(original.apiKey).toBe("top-secret");
    expect((original.nested[0] as { safe: string }).safe).toContain(
      "kbk_abcdef123",
    );
  });

  it("leaves non-plain object instances and primitives untouched", () => {
    const date = new Date("2026-01-01T00:00:00.000Z");
    const result = redactDeep({ when: date, count: 3 });
    expect(result.when).toBe(date);
    expect(result.count).toBe(3);
  });
});
