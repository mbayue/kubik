import { describe, expect, it, vi } from "vitest";
import type { Breadcrumb, ErrorEvent } from "@sentry/react";
import {
  captureFrontendException,
  initFrontendSentry,
  isFrontendSentryEnabled,
  scrubSentryBreadcrumb,
  scrubSentryEvent,
  scrubSentryString,
  scrubSentryValue,
} from "./sentry";

describe("Frontend Sentry BYOK & API key scrubbing", () => {
  it("scrubs Smol credentials and signed hosts", () => {
    const key = "smk_" + "a".repeat(32);
    const cleaned = scrubSentryString(
      `${key} X-Kubik-Smolmachines-Key: plain-value https://p8080-secret.apps.smolmachines.com/`,
    );
    expect(cleaned).not.toContain(key);
    expect(cleaned).not.toContain("plain-value");
    expect(cleaned).not.toContain("p8080-secret");
  });

  it("scrubs Modal tokens from raw text and request headers", () => {
    const event: ErrorEvent = {
      type: undefined,
      message:
        'as-needed ak-ABCDEFGHIJKLMNOPQRSTUV as-abcdefghijklmnopqrstuv {"modalTokenId":"raw-id","modalTokenSecret":"raw-secret","x-kubik-modal-token-secret":"raw-header-secret"} X-Kubik-Modal-Token-Id: raw-header-id',
      request: {
        url: "https://preview.w.modal.host/?_modal_connect_token=raw-preview",
        headers: {
          "x-kubik-modal-token-id": "header-id",
          "x-kubik-modal-token-secret": "header-secret",
        },
      },
    };
    const cleaned = scrubSentryEvent(event);
    expect(cleaned.message).toBe(
      'as-needed [REDACTED] [REDACTED] {"modalTokenId":"[REDACTED]","modalTokenSecret":"[REDACTED]","x-kubik-modal-token-secret":"[REDACTED]"} X-Kubik-Modal-Token-Id: [REDACTED]',
    );
    expect(cleaned.request).toMatchObject({
      url: "https://preview.w.modal.host/?_modal_connect_token=[REDACTED]",
      headers: {
        "x-kubik-modal-token-id": "[REDACTED]",
        "x-kubik-modal-token-secret": "[REDACTED]",
      },
    });
  });

  it("scrubs Vercel token prefixes, raw credential fields, and BYOK headers", () => {
    const event: ErrorEvent = {
      type: undefined,
      message:
        'vcp_abcdefghijklmno0123456 {"vercelToken":"raw-token","vercelTeamId":"raw-team","vercelProjectId":"raw-project"} X-Kubik-Vercel-Token: raw-header-token',
      request: {
        url: "https://sb-3000.vercel.run",
        headers: {
          "x-kubik-vercel-token": "header-token",
          "x-kubik-vercel-team-id": "header-team",
          "x-kubik-vercel-project-id": "header-project",
        },
      },
    };
    const cleaned = scrubSentryEvent(event);
    expect(cleaned.message).toBe(
      '[REDACTED] {"vercelToken":"[REDACTED]","vercelTeamId":"[REDACTED]","vercelProjectId":"[REDACTED]"} X-Kubik-Vercel-Token: [REDACTED]',
    );
    expect(cleaned.request).toMatchObject({
      url: "https://sb-3000.vercel.run",
      headers: {
        "x-kubik-vercel-token": "[REDACTED]",
        "x-kubik-vercel-team-id": "[REDACTED]",
        "x-kubik-vercel-project-id": "[REDACTED]",
      },
    });
    expect(
      scrubSentryString("saw caller-token and team_caller", [
        "caller-token",
        "team_caller",
      ]),
    ).toBe("saw [REDACTED] and [REDACTED]");
  });

  it("scrubs Fly tokens, the Sprites credential field, and its BYOK header", () => {
    // The field value has no known prefix, so only the field rule can catch it.
    expect(scrubSentryString('{"spritesToken":"plain-secret-99"}')).toBe(
      '{"spritesToken":"[REDACTED]"}',
    );
    expect(scrubSentryString("saw fm2_abcdefghij0123456789+/= here")).toBe(
      "saw [REDACTED] here",
    );
    expect(
      scrubSentryString(
        "FlyV1 opaque-macaroon X-Kubik-Sprites-Key: plain-header-99",
      ),
    ).toBe("FlyV1 [REDACTED] X-Kubik-Sprites-Key: [REDACTED]");
  });

  it("scrubs Archil keys, the credential field, and its BYOK header", () => {
    // These values have no `key-` prefix, so only the name rules can catch them.
    expect(scrubSentryString('{"archilApiKey":"plain-secret-99"}')).toBe(
      '{"archilApiKey":"[REDACTED]"}',
    );
    expect(scrubSentryString("X-Kubik-Archil-Key: plain-header-99")).toBe(
      "X-Kubik-Archil-Key: [REDACTED]",
    );
    expect(
      scrubSentryString("saw key-abcdefghij0123456789abcdefghij01 here"),
    ).toBe("saw [REDACTED] here");
  });

  it("redacts BYOK keys, provider prefixes, and Bearer headers across Sentry events", () => {
    const customWorkspace = "ws_sensitive_alpha";
    const event = {
      type: undefined,
      message:
        'Failed action with dtn_secret1234, bl_token9876, ibk_secret5555, bxd_secret4444, lx_secret_777, tk_abcdefghij0123456789abcdefghij, kbk_prod1122, Authorization: Bearer header_secret_xyz, and {"daytonaApiKey":"raw-dt","blaxelWorkspace":"ws_sensitive_alpha","instaboxApiKey":"raw-ib","boxdApiKey":"raw-bx","luxorApiKey":"raw-lx"}',
      exception: {
        values: [
          {
            type: "Error",
            value: "Rejected key dtn_secret1234 for ws_sensitive_alpha",
            stacktrace: {
              frames: [
                {
                  filename: "ByokDrawer.tsx",
                  vars: {
                    daytonaApiKey: "dtn_secret1234",
                    providerId: "daytona",
                  },
                },
              ],
            },
          },
        ],
      },
      request: {
        url: "https://kubik.my.id/console?token=abc123&view=runs",
        headers: {
          authorization: "Bearer kbk_prod1122",
          cookie: "session=secretcookie",
          "x-kubik-instabox-key": "ibk_hdr_111",
          "x-boxd-token": "bxd_hdr_222",
          "x-kubik-luxor-key": "lx_hdr_222",
          "x-luxor-token": "tk_hdr_333",
          "content-type": "application/json",
        },
        query_string: "apiKey=secret_q&provider=daytona",
        data: {
          blaxelApiKey: "bl_token9876",
          blaxelWorkspace: customWorkspace,
          luxorApiKey: "lx_secret_777",
          command: "uname -a",
        },
      },
      tags: {
        providerId: "daytona",
        byok: "true",
      },
      extra: {
        route: "/console",
        credentials: {
          daytonaApiKey: "dtn_secret1234",
          luxorApiKey: "lx_secret_777",
        },
      },
      breadcrumbs: [
        {
          category: "http",
          message: "POST /v1/runs with Bearer kbk_prod1122",
          data: {
            authorization: "Bearer kbk_prod1122",
            url: "https://kubik.my.id/api?secret=topsecret",
            status: 401,
          },
        },
      ],
    } as ErrorEvent;

    const cleaned = scrubSentryEvent(event, [
      "dtn_secret1234",
      "bl_token9876",
      "lx_secret_777",
      customWorkspace,
    ]);
    const serialized = JSON.stringify(cleaned);

    expect(serialized).not.toContain("dtn_secret1234");
    expect(serialized).not.toContain("bl_token9876");
    expect(serialized).not.toContain("ibk_secret5555");
    expect(serialized).not.toContain("bxd_secret4444");
    expect(serialized).not.toContain("lx_secret_777");
    expect(serialized).not.toContain("tk_abcdefghij0123456789abcdefghij");
    expect(serialized).not.toContain("ibk_hdr_111");
    expect(serialized).not.toContain("bxd_hdr_222");
    expect(serialized).not.toContain("lx_hdr_222");
    expect(serialized).not.toContain("tk_hdr_333");
    expect(serialized).not.toContain("raw-ib");
    expect(serialized).not.toContain("raw-bx");
    expect(serialized).not.toContain("raw-lx");
    expect(serialized).not.toContain("kbk_prod1122");
    expect(serialized).not.toContain("header_secret_xyz");
    expect(serialized).not.toContain("raw-dt");
    expect(serialized).not.toContain(customWorkspace);
    expect(serialized).not.toContain("secretcookie");
    expect(serialized).not.toContain("abc123");
    expect(serialized).not.toContain("secret_q");
    expect(serialized).not.toContain("topsecret");

    expect(cleaned.tags?.providerId).toBe("daytona");
    expect(cleaned.extra?.route).toBe("/console");
    expect(cleaned.request?.headers?.["content-type"]).toBe("application/json");
    expect(cleaned.breadcrumbs?.[0]?.data?.status).toBe(401);
  });

  it("scrubs preview tokens from URLs, headers and payload objects", () => {
    const raw =
      'https://8787-yp5whgshhzlabiew.daytonaproxy01.net https://8787-agrkpzjoy4l5ri4eycvvcvz2iy.instabox.tech?_token=secret123 GET https://p.example/app?bl_preview_token=preview_secret_1&x=1 X-Daytona-Preview-Token: header_secret_2 X-Blaxel-Preview-Token: header_secret_3 {"_token":"json_secret_4","x-blaxel-preview-token":"json_header_secret_5"}';
    const scrubbed = scrubSentryString(raw);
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

    const value = scrubSentryValue({
      "X-Daytona-Preview-Token": "record_secret_1",
      "X-Blaxel-Preview-Token": "record_secret_2",
      bl_preview_token: "record_secret_3",
      _token: "record_secret_4",
      safe: "visible",
    }) as Record<string, unknown>;
    expect(value).toEqual({
      "X-Daytona-Preview-Token": "[REDACTED]",
      "X-Blaxel-Preview-Token": "[REDACTED]",
      bl_preview_token: "[REDACTED]",
      _token: "[REDACTED]",
      safe: "visible",
    });
  });

  it("scrubs breadcrumbs and handles cyclic objects cleanly", () => {
    const cyclic: Record<string, unknown> = { ok: "yes" };
    cyclic.self = cyclic;

    const crumb: Breadcrumb = {
      message: "Using bl_live_999 for run",
      data: {
        token: "secret_tok",
        nested: cyclic,
      },
    };

    const scrubbed = scrubSentryBreadcrumb(crumb);
    expect(scrubbed.message).toBe("Using [REDACTED] for run");
    expect(scrubbed.data?.token).toBe("[REDACTED]");
    expect(scrubSentryString("Bearer my_live_token")).toBe("Bearer [REDACTED]");
    expect(scrubSentryString('{"ownerSecret":"secret_owner_val_123456"}')).toBe(
      '{"ownerSecret":"[REDACTED]"}',
    );
    expect(scrubSentryString('{"luxorApiKey":"lx_secret_777"}')).toBe(
      '{"luxorApiKey":"[REDACTED]"}',
    );
    expect(
      scrubSentryString(
        "lx_a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v and tk_abcdefghij0123456789abcdefghij",
      ),
    ).toBe("[REDACTED] and [REDACTED]");
    expect(
      scrubSentryString("tk_size and lx_session_1 and const tk_value = 1"),
    ).toBe("tk_size and lx_session_1 and const tk_value = 1");
    expect(
      scrubSentryString("https://kubik.my.id/?ownerSecret=secret_owner_123"),
    ).toBe("https://kubik.my.id/?ownerSecret=[REDACTED]");

    const multiHeader = [
      "curl -H 'x-api-key: client_key_1'",
      "-H 'x-goog-api-key: client_goog_2'",
      "-H 'Private-Token: client_pt_3'",
      "-H 'Cookie: sid=c_tok_4; theme=c_val_5'",
      "-H 'Set-Cookie: auth=c_set_6; HttpOnly'",
      "-uuser:client_basic_7",
      '{"x-api-key":"client_json_8","set-cookie":"client_json_9"}',
      "https://svc:client_url_10@example.com:8443/users/alice@example.com",
    ].join(" ");
    const scrubbedMulti = scrubSentryString(multiHeader);
    for (const secret of [
      "client_key_1",
      "client_goog_2",
      "client_pt_3",
      "c_tok_4",
      "c_val_5",
      "c_set_6",
      "client_basic_7",
      "client_json_8",
      "client_json_9",
      "client_url_10",
    ]) {
      expect(scrubbedMulti).not.toContain(secret);
    }
    expect(scrubbedMulti).toContain(
      "https://svc:[REDACTED]@example.com:8443/users/alice@example.com",
    );
  });

  it("defers Sentry initialization cleanly when VITE_SENTRY_DSN is unset", async () => {
    vi.stubEnv("VITE_SENTRY_DSN", "");
    try {
      expect(isFrontendSentryEnabled()).toBe(false);
      await expect(initFrontendSentry()).resolves.toBe(false);
      expect(() =>
        captureFrontendException(new Error("boom"), { boundary: "root" }),
      ).not.toThrow();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("lazy-loads sentryRuntime once on init and forwards exceptions when VITE_SENTRY_DSN is set", async () => {
    const initSentryClient = vi.fn();
    const captureSentryClientException = vi.fn();
    vi.resetModules();
    vi.stubEnv("VITE_SENTRY_DSN", "https://public@o1.ingest.us.sentry.io/1");
    vi.doMock("@/lib/sentryRuntime", () => ({
      initSentryClient,
      captureSentryClientException,
    }));

    try {
      const lazySentry = await import("./sentry");
      expect(lazySentry.isFrontendSentryEnabled()).toBe(true);

      const results = await Promise.all([
        lazySentry.initFrontendSentry(),
        lazySentry.initFrontendSentry(),
      ]);
      expect(results).toEqual([true, true]);
      expect(initSentryClient).toHaveBeenCalledTimes(1);

      const crash = new Error("ui crash");
      lazySentry.captureFrontendException(crash, { boundary: "root" });
      await vi.waitFor(() => {
        expect(captureSentryClientException).toHaveBeenCalledTimes(1);
      });
      expect(captureSentryClientException).toHaveBeenCalledWith(crash, {
        boundary: "root",
      });
    } finally {
      vi.doUnmock("@/lib/sentryRuntime");
      vi.unstubAllEnvs();
      vi.resetModules();
    }
  });
});
