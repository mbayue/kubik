import { afterEach, describe, expect, it } from "vitest";
import { env } from "../_generated/server";
import {
  collectServerSecrets,
  parseSentryDsn,
  redactBackendRecord,
  redactBackendText,
  reportBackendError,
} from "./sentry";

const mutableEnv = env as Record<string, string | undefined>;
const ORIGINAL_SENTRY_DSN = mutableEnv.SENTRY_DSN;
const ORIGINAL_SENTRY_ENV = mutableEnv.SENTRY_ENVIRONMENT;

afterEach(() => {
  mutableEnv.SENTRY_DSN = ORIGINAL_SENTRY_DSN;
  mutableEnv.SENTRY_ENVIRONMENT = ORIGINAL_SENTRY_ENV;
});

describe("Backend redacted Sentry reporter", () => {
  it("scrubs Smol credentials and signed hosts", () => {
    const key = "smk_" + "a".repeat(32);
    const raw = `${key} X-Kubik-Smolmachines-Key: plain-value https://p8080-secret.apps.smolmachines.com/`;
    const result = redactBackendText(raw);
    expect(result).not.toContain(key);
    expect(result).not.toContain("plain-value");
    expect(result).not.toContain("p8080-secret");
  });

  it("scrubs Smol port links from messages and event data", () => {
    // Includes characters outside base64url, as the live token did.
    const token = "Ab1_-~!*=+".repeat(5);
    const url = `https://p3000-${token}.apps.smolmachines.com/path`;
    expect(redactBackendText(`preview ${url} failed`)).not.toContain(token);
    expect(
      JSON.stringify(
        redactBackendRecord({ error: url, details: { links: [url] } }),
      ),
    ).not.toContain(token);
  });

  it("scrubs Modal token prefixes, raw token fields, headers, and signed preview URLs", () => {
    const raw =
      'as-needed ak-ABCDEFGHIJKLMNOPQRSTUV as-abcdefghijklmnopqrstuv {"modalTokenId":"raw-id","modalTokenSecret":"raw-secret","x-kubik-modal-token-id":"raw-header-id"} X-Kubik-Modal-Token-Secret: raw-header-secret https://preview.w.modal.host/?_modal_connect_token=raw-preview';
    expect(redactBackendText(raw)).toBe(
      'as-needed [REDACTED] [REDACTED] {"modalTokenId":"[REDACTED]","modalTokenSecret":"[REDACTED]","x-kubik-modal-token-id":"[REDACTED]"} X-Kubik-Modal-Token-Secret: [REDACTED] https://preview.w.modal.host/?_modal_connect_token=[REDACTED]',
    );
    expect(
      redactBackendText("saw caller-id and caller-secret", {
        modalTokenId: "caller-id",
        modalTokenSecret: "caller-secret",
      }),
    ).toBe("saw [REDACTED] and [REDACTED]");
  });

  it("scrubs Vercel token prefixes, raw credential fields, and BYOK headers", () => {
    const raw =
      'vcp_abcdefghijklmno0123456 {"vercelToken":"raw-token","vercelTeamId":"raw-team","vercelProjectId":"raw-project"} X-Kubik-Vercel-Token: raw-header-token';
    expect(redactBackendText(raw)).toBe(
      '[REDACTED] {"vercelToken":"[REDACTED]","vercelTeamId":"[REDACTED]","vercelProjectId":"[REDACTED]"} X-Kubik-Vercel-Token: [REDACTED]',
    );
    expect(
      redactBackendText("saw caller-token and team_caller", {
        vercelToken: "caller-token",
        vercelTeamId: "team_caller",
      }),
    ).toBe("saw [REDACTED] and [REDACTED]");
  });

  it("scrubs Fly tokens, the Sprites credential field, and its BYOK header", () => {
    // The field value has no known prefix, so only the field rule can catch it.
    expect(redactBackendText('{"spritesToken":"plain-secret-99"}')).toBe(
      '{"spritesToken":"[REDACTED]"}',
    );
    expect(redactBackendText("saw fm2_abcdefghij0123456789+/= here")).toBe(
      "saw [REDACTED] here",
    );
    expect(
      redactBackendText(
        "FlyV1 opaque-macaroon X-Kubik-Sprites-Key: plain-header-99",
      ),
    ).toBe("FlyV1 [REDACTED] X-Kubik-Sprites-Key: [REDACTED]");
    expect(
      redactBackendText("saw caller-sprites-token", {
        spritesToken: "caller-sprites-token",
      }),
    ).toBe("saw [REDACTED]");
  });

  it("redacts the shared SPRITES_TOKEN by exact value", () => {
    const original = mutableEnv.SPRITES_TOKEN;
    mutableEnv.SPRITES_TOKEN = "shared-sprites-fake-0123456789";
    try {
      expect(collectServerSecrets()).toContain(
        "shared-sprites-fake-0123456789",
      );
      expect(redactBackendText("saw shared-sprites-fake-0123456789")).toBe(
        "saw [REDACTED]",
      );
    } finally {
      mutableEnv.SPRITES_TOKEN = original;
    }
  });

  it("scrubs Archil keys, the credential field, and its BYOK header", () => {
    // These values have no `key-` prefix, so only the name rules can catch them.
    expect(redactBackendText('{"archilApiKey":"plain-secret-99"}')).toBe(
      '{"archilApiKey":"[REDACTED]"}',
    );
    expect(redactBackendText("X-Kubik-Archil-Key: plain-header-99")).toBe(
      "X-Kubik-Archil-Key: [REDACTED]",
    );
    expect(
      redactBackendText("saw key-abcdefghij0123456789abcdefghij01 here"),
    ).toBe("saw [REDACTED] here");
    expect(
      redactBackendText("saw caller-archil-key", {
        archilApiKey: "caller-archil-key",
      }),
    ).toBe("saw [REDACTED]");
  });

  it("redacts the shared ARCHIL_API_KEY by exact value but not the region", () => {
    const originals = [mutableEnv.ARCHIL_API_KEY, mutableEnv.ARCHIL_REGION];
    mutableEnv.ARCHIL_API_KEY = "shared-archil-fake-0123456789";
    mutableEnv.ARCHIL_REGION = "aws-us-east-1";
    try {
      expect(collectServerSecrets()).toContain("shared-archil-fake-0123456789");
      expect(collectServerSecrets()).not.toContain("aws-us-east-1");
      expect(redactBackendText("saw shared-archil-fake-0123456789")).toBe(
        "saw [REDACTED]",
      );
    } finally {
      [mutableEnv.ARCHIL_API_KEY, mutableEnv.ARCHIL_REGION] = originals;
    }
  });

  it.each([
    "MODAL_TOKEN_ID",
    "MODAL_TOKEN_SECRET",
    "BOAT_API_KEY",
    "SMOL_CLOUD_TOKEN",
  ] as const)("redacts shared %s by exact value", (name) => {
    const original = mutableEnv[name];
    // This value has no recognized credential prefix.
    const key = "shared-fake-value-0123456789";
    mutableEnv[name] = key;
    try {
      expect(collectServerSecrets()).toContain(key);
      expect(redactBackendText(`saw ${key}`)).toBe("saw [REDACTED]");
    } finally {
      if (original === undefined) delete mutableEnv[name];
      else mutableEnv[name] = original;
    }
  });

  it("parses standard and path-prefixed Sentry DSNs and rejects invalid input", () => {
    expect(
      parseSentryDsn("https://abc123@o100.ingest.us.sentry.io/42"),
    ).toEqual({
      envelopeUrl: "https://o100.ingest.us.sentry.io/api/42/envelope/",
      publicKey: "abc123",
    });

    expect(
      parseSentryDsn("https://key99@sentry.example.com/subpath/9001"),
    ).toEqual({
      envelopeUrl: "https://sentry.example.com/subpath/api/9001/envelope/",
      publicKey: "key99",
    });

    expect(parseSentryDsn("")).toBeNull();
    expect(parseSentryDsn("not-a-url")).toBeNull();
    expect(parseSentryDsn("https://missing-key.sentry.io/42")).toBeNull();
  });

  it("returns false with zero network requests when SENTRY_DSN is unset", async () => {
    mutableEnv.SENTRY_DSN = undefined;
    let called = 0;

    const sent = await reportBackendError({
      error: new Error("Infra 503 outage"),
      message: "Infra 503 outage",
      tags: { component: "executor", providerId: "daytona" },
      fetchImpl: async () => {
        called += 1;
        return new Response("", { status: 200 });
      },
    });

    expect(sent).toBe(false);
    expect(called).toBe(0);
  });

  it("scrubs BYOK credentials, Bearer tokens, and keys from the Sentry envelope payload", async () => {
    mutableEnv.SENTRY_DSN = "https://pubkey123@o555.ingest.sentry.io/777";
    mutableEnv.SENTRY_ENVIRONMENT = "staging";

    const calls: Array<{
      url: string;
      headers: Record<string, string>;
      body: string;
    }> = [];

    const secretCreds = {
      daytonaApiKey: "custom_daytona_secret_999",
      blaxelApiKey: "custom_blaxel_secret_888",
      blaxelWorkspace: "secret-team-ws",
      instaboxApiKey: "custom_instabox_secret_777",
      boxdApiKey: "custom_boxd_secret_666",
      boxdRegion: "fra",
      luxorApiKey: "custom_luxor_secret_555",
      byokOnly: true,
    };

    const err = new Error(
      "Daytona boot failed with key custom_daytona_secret_999, custom_instabox_secret_777, custom_boxd_secret_666, custom_luxor_secret_555, lx_a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v, tk_abcdefghij0123456789abcdefghij, and Bearer kbk_secret_abc on secret-team-ws",
    );

    const sent = await reportBackendError({
      error: err,
      message:
        'Provider failed: bl_tok777 ibk_tok555 bxd_tok444 custom_blaxel_secret_888 dtn_tok666 {"luxorApiKey":"lx_secret_777"} tk_abcdefghij0123456789abcdefghij',
      level: "error",
      tags: {
        component: "executor",
        providerId: "daytona",
        failureClass: "infra",
        byok: "true",
      },
      extra: {
        runId: "run_123",
        daytonaApiKey: "custom_daytona_secret_999",
        luxorApiKey: "custom_luxor_secret_555",
        nested: {
          authorization: "Bearer secret_header_token",
          attemptNumber: 1,
        },
      },
      credentials: secretCreds,
      fetchImpl: async (input, init) => {
        const url =
          typeof input === "string"
            ? input
            : input instanceof URL
              ? input.toString()
              : input.url;
        const body = typeof init?.body === "string" ? init.body : "";
        calls.push({
          url,
          headers: (init?.headers ?? {}) as Record<string, string>,
          body,
        });
        return new Response(JSON.stringify({ id: "evt1" }), { status: 200 });
      },
    });

    expect(sent).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe(
      "https://o555.ingest.sentry.io/api/777/envelope/",
    );
    expect(calls[0].headers["X-Sentry-Auth"]).toContain("sentry_key=pubkey123");

    const lines = calls[0].body.split("\n");
    expect(lines).toHaveLength(3);
    const payload = JSON.parse(lines[2]) as {
      environment: string;
      level: string;
      message: string;
      tags: Record<string, string>;
      extra: {
        runId: string;
        daytonaApiKey: string;
        luxorApiKey: string;
        nested: { authorization: string; attemptNumber: number };
      };
      exception: { values: Array<{ value: string }> };
    };

    expect(payload.environment).toBe("staging");
    expect(payload.level).toBe("error");
    expect(payload.tags.providerId).toBe("daytona");
    expect(payload.tags.byok).toBe("true");
    expect(payload.extra.runId).toBe("run_123");
    expect(payload.extra.daytonaApiKey).toBe("[REDACTED]");
    expect(payload.extra.luxorApiKey).toBe("[REDACTED]");
    expect(payload.extra.nested.authorization).toBe("[REDACTED]");
    expect(payload.extra.nested.attemptNumber).toBe(1);

    const rawBody = calls[0].body;
    expect(rawBody).not.toContain("custom_daytona_secret_999");
    expect(rawBody).not.toContain("custom_blaxel_secret_888");
    expect(rawBody).not.toContain("custom_instabox_secret_777");
    expect(rawBody).not.toContain("custom_boxd_secret_666");
    expect(rawBody).not.toContain("custom_luxor_secret_555");
    expect(rawBody).not.toContain("secret-team-ws");
    expect(rawBody).not.toContain("kbk_secret_abc");
    expect(rawBody).not.toContain("bl_tok777");
    expect(rawBody).not.toContain("ibk_tok555");
    expect(rawBody).not.toContain("bxd_tok444");
    expect(rawBody).not.toContain("dtn_tok666");
    expect(rawBody).not.toContain(
      "lx_a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v",
    );
    expect(rawBody).not.toContain("tk_abcdefghij0123456789abcdefghij");
    expect(rawBody).not.toContain("secret_header_token");
  });

  it("never throws when Sentry ingestion returns 500 or rejects", async () => {
    const serverFail = await reportBackendError({
      error: new Error("timeout"),
      message: "timeout",
      tags: { component: "killSandbox" },
      dsn: "https://pub@ingest.sentry.io/1",
      fetchImpl: async () => new Response("err", { status: 500 }),
    });
    expect(serverFail).toBe(false);

    const networkFail = await reportBackendError({
      error: "raw",
      message: "network error",
      tags: { component: "killSandbox" },
      dsn: "https://pub@ingest.sentry.io/1",
      fetchImpl: async () => {
        throw new Error("ECONNRESET");
      },
    });
    expect(networkFail).toBe(false);

    expect(redactBackendText('{"apiKey":"raw_key"}')).toBe(
      '{"apiKey":"[REDACTED]"}',
    );
    expect(redactBackendText('{"luxorApiKey":"lx_secret_777"}')).toBe(
      '{"luxorApiKey":"[REDACTED]"}',
    );
    expect(
      redactBackendText(
        "lx_a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v and tk_abcdefghij0123456789abcdefghij",
      ),
    ).toBe("[REDACTED] and [REDACTED]");
    expect(
      redactBackendText("tk_size and lx_session_1 and const tk_value = 1"),
    ).toBe("tk_size and lx_session_1 and const tk_value = 1");
    expect(
      redactBackendRecord({
        blaxelWorkspace: "my-ws",
        luxorApiKey: "lx_record_secret",
        safeCount: 2,
      }),
    ).toEqual({
      blaxelWorkspace: "[REDACTED]",
      luxorApiKey: "[REDACTED]",
      safeCount: 2,
    });
  });

  it("scrubs preview tokens from query strings, headers, JSON and records", () => {
    const raw =
      'https://8787-yp5whgshhzlabiew.daytonaproxy01.net https://8787-agrkpzjoy4l5ri4eycvvcvz2iy.instabox.tech?_token=secret123 GET https://p.example/app?bl_preview_token=preview_secret_1&x=1 X-Daytona-Preview-Token: header_secret_2 X-Blaxel-Preview-Token: header_secret_3 {"_token":"json_secret_4","x-blaxel-preview-token":"json_header_secret_5"}';
    const scrubbed = redactBackendText(raw);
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

    expect(
      redactBackendRecord({
        "X-Daytona-Preview-Token": "record_secret_1",
        "X-Blaxel-Preview-Token": "record_secret_2",
        bl_preview_token: "record_secret_3",
        _token: "record_secret_4",
        safe: "visible",
      }),
    ).toEqual({
      "X-Daytona-Preview-Token": "[REDACTED]",
      "X-Blaxel-Preview-Token": "[REDACTED]",
      bl_preview_token: "[REDACTED]",
      _token: "[REDACTED]",
      safe: "visible",
    });
  });

  it("redacts the shared Nebius key by exact value from text and Sentry envelopes", async () => {
    const nebiusKey = "nebius-sentry-fake-key-445566ddeeff";
    const originalNebiusKey = mutableEnv.NEBIUS_API_KEY;
    mutableEnv.NEBIUS_API_KEY = nebiusKey;
    try {
      expect(redactBackendText(`Nebius call with ${nebiusKey} failed`)).toBe(
        "Nebius call with [REDACTED] failed",
      );

      mutableEnv.SENTRY_DSN = "https://pubkey123@o555.ingest.sentry.io/777";
      let body = "";
      const sent = await reportBackendError({
        error: new Error(`fetch failed for key ${nebiusKey}`),
        message: `Run Explanation failed with ${nebiusKey}`,
        tags: { component: "runExplanation" },
        extra: { detail: `echo ${nebiusKey}` },
        fetchImpl: async (_input, init) => {
          body = typeof init?.body === "string" ? init.body : "";
          return new Response("", { status: 200 });
        },
      });
      expect(sent).toBe(true);
      expect(body).toContain("[REDACTED]");
      expect(body).not.toContain(nebiusKey);
    } finally {
      if (originalNebiusKey === undefined) {
        delete mutableEnv.NEBIUS_API_KEY;
      } else {
        mutableEnv.NEBIUS_API_KEY = originalNebiusKey;
      }
    }
  });

  it("redacts the shared Vercel token, team and project by exact value", () => {
    const names = [
      "VERCEL_TOKEN",
      "VERCEL_TEAM_ID",
      "VERCEL_PROJECT_ID",
    ] as const;
    const originals = names.map((name) => mutableEnv[name]);
    mutableEnv.VERCEL_TOKEN = "vcp_sentry_fake_token_0123456789abcdef";
    mutableEnv.VERCEL_TEAM_ID = "team_sentry_fake_0123456789";
    mutableEnv.VERCEL_PROJECT_ID = "prj_sentry_fake_0123456789";
    try {
      expect(collectServerSecrets()).toEqual(
        expect.arrayContaining([
          "vcp_sentry_fake_token_0123456789abcdef",
          "team_sentry_fake_0123456789",
          "prj_sentry_fake_0123456789",
        ]),
      );

      // Team and project IDs have no prefix a pattern could catch.
      const text =
        "Vercel rejected prj_sentry_fake_0123456789 for team_sentry_fake_0123456789";
      const scrubbed = "Vercel rejected [REDACTED] for [REDACTED]";
      expect(redactBackendText(text)).toBe(scrubbed);
      expect(redactBackendRecord({ detail: text })).toEqual({
        detail: scrubbed,
      });
    } finally {
      names.forEach((name, index) => {
        mutableEnv[name] = originals[index];
      });
    }
  });

  it("redacts non-Bearer credential headers, JSON header keys, curl basic-auth flags, and URL userinfo without mangling host:port", () => {
    const raw = [
      "curl -H 'x-api-key: opaque-header-secret-01'",
      "-H 'X-Auth-Token: opaque-auth-token-02'",
      "-H 'x-goog-api-key: opaque-goog-key-08'",
      "-H 'Private-Token: opaque-gitlab-tok-09'",
      "-H 'Cookie: sid=session_opaque_10; theme=secret_cookie_14'",
      "-H 'Set-Cookie: auth=set_cookie_15; HttpOnly; Path=/'",
      '-H "Authorization: Basic dXNlcjpzZWNyZXQtMDM="',
      '-H "Authorization: Bearer opaque-bearer-04"',
      "-u alice:opaque-basic-05",
      "-ualice2:opaque-attached-11",
      "--user=bob:opaque-basic-06",
      '{"x-api-key":"opaque-json-key-12","private-token":"opaque-json-pt-13","set-cookie":"json_set_cookie_16"}',
      "https://carol:opaque-url-07@api.example.com:8443/v1/items",
      "https://public.example.com:8443/users/alice@example.com",
    ].join(" ");

    const scrubbed = redactBackendText(raw);
    expect(scrubbed).not.toContain("opaque-header-secret-01");
    expect(scrubbed).not.toContain("opaque-auth-token-02");
    expect(scrubbed).not.toContain("opaque-goog-key-08");
    expect(scrubbed).not.toContain("opaque-gitlab-tok-09");
    expect(scrubbed).not.toContain("session_opaque_10");
    expect(scrubbed).not.toContain("secret_cookie_14");
    expect(scrubbed).not.toContain("set_cookie_15");
    expect(scrubbed).not.toContain("json_set_cookie_16");
    expect(scrubbed).not.toContain("dXNlcjpzZWNyZXQtMDM=");
    expect(scrubbed).not.toContain("opaque-bearer-04");
    expect(scrubbed).not.toContain("opaque-basic-05");
    expect(scrubbed).not.toContain("opaque-attached-11");
    expect(scrubbed).not.toContain("opaque-basic-06");
    expect(scrubbed).not.toContain("opaque-json-key-12");
    expect(scrubbed).not.toContain("opaque-json-pt-13");
    expect(scrubbed).not.toContain("opaque-url-07");

    expect(scrubbed).toContain("'x-api-key: [REDACTED]'");
    expect(scrubbed).toContain("'X-Auth-Token: [REDACTED]'");
    expect(scrubbed).toContain("'x-goog-api-key: [REDACTED]'");
    expect(scrubbed).toContain("'Private-Token: [REDACTED]'");
    expect(scrubbed).toContain("'Cookie: [REDACTED]'");
    expect(scrubbed).toContain("'Set-Cookie: [REDACTED]'");
    expect(scrubbed).toContain('"Authorization: Basic [REDACTED]"');
    expect(scrubbed).toContain('"Authorization: Bearer [REDACTED]"');
    expect(scrubbed).toContain("-u alice:[REDACTED]");
    expect(scrubbed).toContain("-ualice2:[REDACTED]");
    expect(scrubbed).toContain("--user=bob:[REDACTED]");
    expect(scrubbed).toContain(
      '{"x-api-key":"[REDACTED]","private-token":"[REDACTED]","set-cookie":"[REDACTED]"}',
    );
    expect(scrubbed).toContain(
      "https://carol:[REDACTED]@api.example.com:8443/v1/items",
    );
    expect(scrubbed).toContain(
      "https://public.example.com:8443/users/alice@example.com",
    );
  });
});
