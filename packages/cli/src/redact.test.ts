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
    ]) {
      expect(scrubbed).not.toContain(prefix);
    }
    expect(scrubbed).toContain("[REDACTED]");
  });

  it("does not treat bl_preview_token as a bare key prefix and redacts preview params, headers, and hosts", () => {
    const text =
      "https://3000-abcdefghijk.daytonaproxy01.net/?bl_preview_token=tok_123456&_token=secret999 " +
      "x-daytona-preview-token: header-token-xyz " +
      "https://3000-zzzzzzzzzz.instabox.tech/x";
    const scrubbed = redactSensitiveText(text);
    expect(scrubbed).not.toContain("tok_123456");
    expect(scrubbed).not.toContain("secret999");
    expect(scrubbed).not.toContain("header-token-xyz");
    expect(scrubbed).not.toContain("abcdefghijk");
    expect(scrubbed).not.toContain("zzzzzzzzzz");
    expect(scrubbed).toContain("bl_preview_token=[REDACTED]");
    expect(scrubbed).toContain("_token=[REDACTED]");
    expect(scrubbed).toContain("x-daytona-preview-token: [REDACTED]");
    expect(scrubbed).toContain("3000-[REDACTED].daytonaproxy01.net");
    expect(scrubbed).toContain("3000-[REDACTED].instabox.tech");
  });

  it("redacts sensitive JSON fields and URL/query parameters", () => {
    const input =
      '{"apiKey":"my-secret-key","nested":{"ownerSecret":"own-secret"}} api_key=abc123&token=xyz789';
    const scrubbed = redactSensitiveText(input);
    expect(scrubbed).toBe(
      '{"apiKey":"[REDACTED]","nested":{"ownerSecret":"[REDACTED]"}} api_key=[REDACTED]&token=[REDACTED]',
    );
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
