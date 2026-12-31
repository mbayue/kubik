import { describe, expect, it } from "vitest";
import { BYOK_HTTP_HEADERS } from "./byok.js";
import {
  createStreamRedactor,
  DEFAULT_STREAM_REDACTOR_MAX_HOLDBACK_BYTES,
  isSensitiveKey,
  redactDeep,
  redactSensitiveText,
  redactStreamText,
  type StreamRedactorOptions,
} from "./redaction.js";

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

const encoder = new TextEncoder();

function base64(bytes: Uint8Array): string {
  let out = "";
  let index = 0;
  for (; index + 2 < bytes.length; index += 3) {
    const chunk =
      (bytes[index] << 16) | (bytes[index + 1] << 8) | bytes[index + 2];
    out +=
      BASE64_ALPHABET[(chunk >>> 18) & 63] +
      BASE64_ALPHABET[(chunk >>> 12) & 63] +
      BASE64_ALPHABET[(chunk >>> 6) & 63] +
      BASE64_ALPHABET[chunk & 63];
  }
  const remainder = bytes.length - index;
  if (remainder === 1) {
    const chunk = bytes[index] << 16;
    out +=
      BASE64_ALPHABET[(chunk >>> 18) & 63] +
      BASE64_ALPHABET[(chunk >>> 12) & 63] +
      "==";
  } else if (remainder === 2) {
    const chunk = (bytes[index] << 16) | (bytes[index + 1] << 8);
    out +=
      BASE64_ALPHABET[(chunk >>> 18) & 63] +
      BASE64_ALPHABET[(chunk >>> 12) & 63] +
      BASE64_ALPHABET[(chunk >>> 6) & 63] +
      "=";
  }
  return out;
}

function base64Payload(value: string, offset: number): string {
  const valueBytes = encoder.encode(value);
  const payload = new Uint8Array(offset + valueBytes.length);
  payload.set(valueBytes, offset);
  return base64(payload);
}

function stream(chunks: readonly string[], options?: StreamRedactorOptions) {
  const redactor = createStreamRedactor(options);
  let out = "";
  for (const chunk of chunks) {
    out += redactor.push(chunk);
  }
  return out + redactor.flush();
}

function everyTwoWaySplit(text: string): string[][] {
  const splits: string[][] = [];
  for (let cut = 1; cut < text.length; cut += 1) {
    splits.push([text.slice(0, cut), text.slice(cut)]);
  }
  return splits;
}

function everyThreeWaySplit(text: string, stride: number): string[][] {
  const splits: string[][] = [];
  for (let left = 1; left < text.length; left += stride) {
    for (let right = left + 1; right < text.length; right += stride) {
      splits.push([
        text.slice(0, left),
        text.slice(left, right),
        text.slice(right),
      ]);
    }
  }
  return splits;
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = state;
    value = Math.imul(value ^ (value >>> 15), value | 1);
    value ^= value + Math.imul(value ^ (value >>> 7), value | 61);
    return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
  };
}

/** One credential-shaped sample and one too-short lookalike per key family. */
const KEY_SAMPLES: readonly {
  label: string;
  secret: string;
  lookalike: string;
}[] = [
  { label: "kbk_", secret: "kbk_live_9f8e7d6c", lookalike: "kbk_ab" },
  { label: "dtn_", secret: "dtn_abc123def456", lookalike: "dtn_ab" },
  {
    label: "bl_",
    secret: "bl_workspace_abcdef123456",
    lookalike: "bl_ws",
  },
  { label: "ibk_", secret: "ibk_9b8c7d6e5f4a", lookalike: "ibk_9b" },
  { label: "bxd_", secret: "bxd_1122334455aabb", lookalike: "bxd_11" },
  {
    label: "lx_",
    secret: "lx_abcdefghij0123456789",
    lookalike: "lx_abcdefghij01234567",
  },
  {
    label: "tk_",
    secret: "tk_abcdefghij0123456789",
    lookalike: "tk_value",
  },
  {
    label: "ak-",
    secret: "ak-0123456789abcdef",
    lookalike: "ak-0123456789abcde",
  },
  {
    label: "as-",
    secret: "as-fedcba9876543210",
    lookalike: "as-fedcba987654321",
  },
  {
    label: "vcp_",
    secret: "vcp_abcdefghij0123456789",
    lookalike: "vcp_count",
  },
  {
    label: "vci_",
    secret: "vci_abcdefghij0123456789",
    lookalike: "vci_note",
  },
  {
    label: "vca_",
    secret: "vca_0123456789abcdefghij",
    lookalike: "vca_1",
  },
  {
    label: "vcr_",
    secret: "vcr_0123456789abcdefghij",
    lookalike: "vcr_",
  },
  {
    label: "vck_",
    secret: "vck_0123456789abcdefghij",
    lookalike: "vck_ab",
  },
  {
    label: "fm2_",
    secret: `fm2_${"A".repeat(12)}+/${"b".repeat(8)}`,
    lookalike: "fm2_abcdefghijklmnopqrs",
  },
  {
    label: "key-",
    secret: "key-AbCd1234EfGh5678IjKl9012MnOp",
    lookalike: "key-AbCd1234EfGh567",
  },
];

const KUBIK_CREDENTIAL_HEADERS = [
  "x-daytona-preview-token",
  "x-blaxel-preview-token",
  "x-instabox-preview-token",
  "x-boxd-preview-token",
  "x-luxor-preview-token",
  "x-kubik-modal-token-id",
  "x-kubik-modal-token-secret",
  "x-kubik-vercel-token",
  "x-kubik-vercel-team-id",
  "x-kubik-vercel-project-id",
  "x-kubik-sprites-key",
  "x-kubik-archil-key",
];

const JSON_SENSITIVE_FIELDS = [
  "spritesToken",
  "daytonaApiKey",
  "blaxelApiKey",
  "blaxelWorkspace",
  "instaboxApiKey",
  "boxdApiKey",
  "boxdRegion",
  "luxorApiKey",
  "modalTokenId",
  "modalTokenSecret",
  "modalEnvironment",
  "vercelToken",
  "vercelTeamId",
  "vercelProjectId",
  "archilApiKey",
  "archilRegion",
  "ownerSecret",
  "apiKey",
  "authorization",
  "token",
  "secret",
  "mcpAuthToken",
  "bl_preview_token",
  "_modal_connect_token",
  "_token",
  "x-daytona-preview-token",
  "x-kubik-modal-token-id",
  "x-kubik-modal-token-secret",
  "x-kubik-vercel-token",
  "x-kubik-vercel-team-id",
  "x-kubik-vercel-project-id",
  "x-kubik-sprites-key",
  "x-kubik-archil-key",
  "x-api-key",
  "api-key",
  "x-auth-token",
  "x-access-token",
  "x-secret-key",
  "x-goog-api-key",
  "private-token",
  "proxy-authorization",
  "set-cookie",
  "cookie",
];

describe("redactSensitiveText key prefixes", () => {
  it.each(KEY_SAMPLES)(
    "scrubs a $label credential wherever it sits",
    ({ secret }) => {
      expect(redactSensitiveText(`export KEY=${secret}`)).toBe(
        "export KEY=[REDACTED]",
      );
      expect(redactSensitiveText(`saw ${secret} in a log line`)).toBe(
        "saw [REDACTED] in a log line",
      );
      expect(redactSensitiveText(`failed for ${secret}, retrying`)).toBe(
        "failed for [REDACTED], retrying",
      );
      expect(redactSensitiveText(secret)).toBe("[REDACTED]");
    },
  );

  it.each(KEY_SAMPLES)(
    "leaves a $label value that is too short to be a credential",
    ({ lookalike }) => {
      expect(redactSensitiveText(lookalike)).toBe(lookalike);
    },
  );

  it("only scrubs a key prefix that starts its own token", () => {
    expect(redactSensitiveText("prefixkbk_live_9f8e7d6c")).toBe(
      "prefixkbk_live_9f8e7d6c",
    );
    expect(redactSensitiveText("[kbk_live_9f8e7d6c]")).toBe("[[REDACTED]]");
    expect(redactSensitiveText("KBK_LIVE_9F8E7D6C")).toBe("KBK_LIVE_9F8E7D6C");
  });

  it("treats bl_preview_token as a preview parameter rather than a key prefix", () => {
    expect(redactSensitiveText("bl_preview_token")).toBe("bl_preview_token");
    expect(
      redactSensitiveText(
        "https://3000-abcdefghijk.daytonaproxy01.net/?bl_preview_token=tok_123456",
      ),
    ).toBe(
      "https://3000-[REDACTED].daytonaproxy01.net/?bl_preview_token=[REDACTED]",
    );
  });

  it("scrubs the whole body of a longer smk_ key and leaves short non-keys alone", () => {
    const longKey = `smk_${"Az09_-".repeat(6)}abcd`;
    expect(redactSensitiveText(`export SMOL_CLOUD_TOKEN=${longKey}`)).toBe(
      "export SMOL_CLOUD_TOKEN=[REDACTED]",
    );
    expect(redactSensitiveText(`saw ${longKey} in a log line`)).toBe(
      "saw [REDACTED] in a log line",
    );
    expect(redactSensitiveText(longKey)).toBe("[REDACTED]");
    // A body below the key-length minimum is an ordinary identifier.
    expect(redactSensitiveText("smk_test")).toBe("smk_test");
    expect(redactSensitiveText(`smk_${"a".repeat(31)}`)).toBe(
      `smk_${"a".repeat(31)}`,
    );
  });

  it("scrubs an Archil key only when key- starts its own token", () => {
    const key = "key-AbCd1234EfGh5678IjKl9012MnOp";
    expect(redactSensitiveText(`Authorization: Bearer ${key}`)).toBe(
      "Authorization: Bearer [REDACTED]",
    );
    expect(
      redactSensitiveText(`ARCHIL_API_KEY=${key} ARCHIL_REGION=aws-us-east-1`),
    ).toBe("ARCHIL_API_KEY=[REDACTED] ARCHIL_REGION=aws-us-east-1");
    // A `_` or `-` in front means the prefix is the end of a longer identifier.
    expect(redactSensitiveText(`monkey-${key}`)).toBe(`monkey-${key}`);
    expect(redactSensitiveText(`ssh-${key}`)).toBe(`ssh-${key}`);
    expect(redactSensitiveText(`_${key}`)).toBe(`_${key}`);
    expect(redactSensitiveText(`prefix${key}`)).toBe(`prefix${key}`);
    expect(redactSensitiveText(`[${key}]`)).toBe("[[REDACTED]]");
  });

  it("leaves ordinary words and identifiers that contain key- alone", () => {
    for (const text of [
      "the key-value pair",
      "key-based access",
      "ssh-key rotation",
      "api-key",
      "keyboard and keychain",
      "key: value",
      "KEY-AbCd1234EfGh5678IjKl9012MnOp",
      "monkey-business",
      "key-AbCd1234EfGh567",
      "public-key-infrastructure",
    ]) {
      expect(redactSensitiveText(text), text).toBe(text);
    }
  });
});

describe("redactSensitiveText auth schemes", () => {
  it("scrubs Bearer tokens of every length and spells the scheme canonically", () => {
    expect(redactSensitiveText("Authorization: Bearer abc.def.ghi-123")).toBe(
      "Authorization: Bearer [REDACTED]",
    );
    expect(redactSensitiveText("short Bearer ab")).toBe(
      "short Bearer [REDACTED]",
    );
    expect(redactSensitiveText("bearer lowercase-tok")).toBe(
      "Bearer [REDACTED]",
    );
    expect(redactSensitiveText("BEARER uppercase-tok")).toBe(
      "Bearer [REDACTED]",
    );
    expect(redactSensitiveText("BearerTagger stays")).toBe(
      "BearerTagger stays",
    );
  });

  it("scrubs Fly.io tokens presented with the FlyV1 scheme", () => {
    expect(redactSensitiveText("FlyV1 opaque-macaroon-value")).toBe(
      "FlyV1 [REDACTED]",
    );
    expect(redactSensitiveText("FlyV1 fm2_a+b/c=d-e")).toBe("FlyV1 [REDACTED]");
    expect(redactSensitiveText("FlyV1Token stays")).toBe("FlyV1Token stays");
  });
});

describe("redactSensitiveText credential headers", () => {
  it.each(KUBIK_CREDENTIAL_HEADERS)(
    "scrubs the value of %s with either separator and any casing",
    (name) => {
      const value = "plain-value-without-a-prefix";
      expect(redactSensitiveText(`${name}: ${value}`)).toBe(
        `${name}: [REDACTED]`,
      );
      // The value runs to the next whitespace, quote, comma, semicolon or brace.
      expect(redactSensitiveText(`${name}=${value} tail=kept`)).toBe(
        `${name}=[REDACTED] tail=kept`,
      );
      expect(redactSensitiveText(`${name.toUpperCase()} :  ${value}`)).toBe(
        `${name.toUpperCase()} :  [REDACTED]`,
      );
    },
  );

  it.each(BYOK_HTTP_HEADERS)(
    "scrubs the value of the spec table BYOK header %s",
    (header) => {
      const scrubbed = redactSensitiveText(`${header}: secret-value-12345`);
      expect(scrubbed).not.toContain("secret-value-12345");
      expect(scrubbed).toContain("[REDACTED]");
    },
  );

  it.each([
    "x-api-key",
    "X-Auth-Token",
    "x-goog-api-key",
    "Private-Token",
    "proxy-authorization",
    "authorization",
    "X-Archil-Token",
  ])("scrubs the third-party auth header %s", (name) => {
    expect(redactSensitiveText(`curl -H '${name}: opaque-value-01'`)).toBe(
      `curl -H '${name}: [REDACTED]'`,
    );
  });

  it("scrubs a scheme word in front of a third-party auth header value", () => {
    expect(
      redactSensitiveText(
        `-H "Authorization: Basic dXNlcjpzZWNyZXQtMDM=" -H "Authorization: Bearer opaque-bearer-04" -H 'api_key: plain-key-05'`,
      ),
    ).toBe(
      `-H "Authorization: Basic [REDACTED]" -H "Authorization: Bearer [REDACTED]" -H 'api_key: [REDACTED]'`,
    );
  });

  it("requires a boundary in front of a third-party header name", () => {
    expect(redactSensitiveText("not-an-api-key: value")).toBe(
      "not-an-api-key: value",
    );
    expect(redactSensitiveText("myx-api-key: value")).toBe(
      "myx-api-key: value",
    );
  });

  it.each(["Cookie", "Set-Cookie", "cookie"])(
    "scrubs the whole value of the %s header",
    (name) => {
      expect(
        redactSensitiveText(
          `-H '${name}: sid=session_opaque_10; theme=secret_cookie_14'`,
        ),
      ).toBe(`-H '${name}: [REDACTED]'`);
    },
  );

  it("scrubs curl basic-auth flags with every supported spelling", () => {
    expect(
      redactSensitiveText(
        "-u alice:opaque-basic-05 -ualice2:opaque-attached-11 --user=bob:opaque-basic-06",
      ),
    ).toBe("-u alice:[REDACTED] -ualice2:[REDACTED] --user=bob:[REDACTED]");
    expect(redactSensitiveText("-U uppercase:kept")).toBe("-U uppercase:kept");
  });

  it("scrubs URL userinfo and leaves host:port and email-like paths alone", () => {
    expect(
      redactSensitiveText(
        "https://carol:opaque-url-07@api.example.com:8443/v1/items",
      ),
    ).toBe("https://carol:[REDACTED]@api.example.com:8443/v1/items");
    expect(
      redactSensitiveText(
        "https://public.example.com:8443/users/alice@example.com",
      ),
    ).toBe("https://public.example.com:8443/users/alice@example.com");
    expect(
      redactSensitiveText("http://user%3Aname:p%40ss@host.example/path"),
    ).toBe("http://user%3Aname:[REDACTED]@host.example/path");
  });
});

describe("redactSensitiveText JSON fields", () => {
  it.each(JSON_SENSITIVE_FIELDS)(
    "scrubs the prefix-less value of the %s field",
    (field) => {
      expect(redactSensitiveText(`{"${field}":"plain-value-1234567890"}`)).toBe(
        `{"${field}":"[REDACTED]"}`,
      );
      expect(
        redactSensitiveText(`{ "nested" : { "${field}" : "plain value" } }`),
      ).toBe(`{ "nested" : { "${field}" : "[REDACTED]" } }`);
      expect(
        redactSensitiveText(`{"${field.toUpperCase()}":"UPPERCASE-VALUE"}`),
      ).toBe(`{"${field.toUpperCase()}":"[REDACTED]"}`);
    },
  );

  it("scrubs an escaped value up to its real closing quote", () => {
    expect(redactSensitiveText(`{"token":"a\\"b\\\\c","safe":"visible"}`)).toBe(
      `{"token":"[REDACTED]","safe":"visible"}`,
    );
    expect(redactSensitiveText(`{"token":"","safe":"visible"}`)).toBe(
      `{"token":"[REDACTED]","safe":"visible"}`,
    );
  });

  it("leaves fields that merely end in a sensitive name", () => {
    const text =
      '{"secretNames":["DB_PASSWORD"],"isByok":true,"safe":"value with spaces"}';
    expect(redactSensitiveText(text)).toBe(text);
  });
});

describe("redactSensitiveText query parameters and preview hosts", () => {
  it.each(["bl_preview_token", "_modal_connect_token", "_token"])(
    "scrubs the %s preview parameter up to the next delimiter",
    (name) => {
      expect(
        redactSensitiveText(
          `https://p.example/app?${name}=preview_secret_1&x=1#${name}`,
        ),
      ).toBe(`https://p.example/app?${name}=[REDACTED]&x=1#${name}`);
    },
  );

  it.each([
    "api_key",
    "apiKey",
    "api-key",
    "token",
    "secret",
    "authorization",
    "ownerSecret",
  ])("scrubs the %s parameter", (name) => {
    expect(
      redactSensitiveText(`https://kubik.my.id/?${name}=query_secret_1`),
    ).toBe(`https://kubik.my.id/?${name}=[REDACTED]`);
  });

  it.each([
    {
      raw: "8787-crimson-falcon-42.daytonaproxy01.net",
      masked: "8787-[REDACTED].daytonaproxy01.net",
    },
    {
      raw: "4321-instaboxsecretvalue.instabox.tech",
      masked: "4321-[REDACTED].instabox.tech",
    },
  ])("masks the token label of the preview host $raw", ({ raw, masked }) => {
    expect(redactSensitiveText(`https://${raw}/x`)).toBe(`https://${masked}/x`);
  });

  it("masks a Smol Machines port link whose token is not base64url", () => {
    expect(
      redactSensitiveText(
        "https://p3000-Ab1_-~!*=+$,;()x.apps.smolmachines.com/app",
      ),
    ).toBe("https://[REDACTED]/app");
  });

  it("leaves hosts that only resemble a Smol Machines port link alone", () => {
    const text =
      "https://p123-token.apps.example.com/ and https://p3000-token.apps.smolmachines.community/";
    expect(redactSensitiveText(text)).toBe(text);
  });

  it("leaves hostnames without a token label alone", () => {
    const text = "https://api.daytona.io/ and https://instabox.tech/pricing";
    expect(redactSensitiveText(text)).toBe(text);
  });
});

describe("redactSensitiveText explicit secrets", () => {
  it("scrubs exact values, trims them, ignores short ones and replaces the longest first", () => {
    expect(
      redactSensitiveText("prefix-abc123-suffix abc abcd", [
        "abc",
        " abcd ",
        "abc123",
        "abc123",
      ]),
    ).toBe("prefix-[REDACTED]-suffix abc [REDACTED]");
    expect(redactSensitiveText("team_callerExplicit", ["callerExplicit"])).toBe(
      "team_[REDACTED]",
    );
  });

  it("tolerates non-string entries", () => {
    expect(
      redactSensitiveText("value plain-secret-value", [
        undefined,
        42,
        null,
        "plain-secret-value",
      ] as unknown as readonly string[]),
    ).toBe("value [REDACTED]");
  });

  it("scrubs the URI-encoded, JSON-escaped and base64 spellings of a secret", () => {
    const awkward = 'pw "x" /y+z:@ w!';
    expect(
      redactSensitiveText(`encoded=${encodeURIComponent(awkward)} done`, [
        awkward,
      ]),
    ).toBe("encoded=[REDACTED] done");
    expect(
      redactSensitiveText(
        `{"note":"${JSON.stringify(awkward).slice(1, -1)}"}`,
        [awkward],
      ),
    ).toBe('{"note":"[REDACTED]"}');
    for (const offset of [0, 1, 2]) {
      const payload = base64Payload(awkward, offset);
      expect(
        redactSensitiveText(`payload ${payload} end`, [awkward]),
        `alignment ${offset}`,
      ).not.toContain(payload.slice(4, 12));
    }
  });

  it("returns text without any secret byte for byte", () => {
    const text =
      'kubectl get pods -A && echo "uid=1000(user) status=200" | jq .tokenCount';
    expect(redactSensitiveText(text)).toBe(text);
    expect(redactSensitiveText(text, ["kubectl"])).toBe(
      text.replace("kubectl", "[REDACTED]"),
    );
    expect(redactSensitiveText("")).toBe("");
  });
});

describe("isSensitiveKey", () => {
  it.each([
    "password",
    "userPassword",
    "cookie",
    "Set-Cookie",
    "credentials",
    "byok",
    "remoteByok",
    "isByok",
    "blaxelWorkspace",
    "daytona",
    "sprites-key",
    "sprites_token",
    "SPRITESTOKEN",
    "x-daytona-preview-token",
    "api_key",
    "APIKEY",
  ])("flags the secret-bearing name %s", (key) => {
    expect(isSensitiveKey(key)).toBe(true);
  });

  it.each([
    "vercelTeamId",
    "vercelProjectId",
    "modalEnvironment",
    "X-Kubik-Vercel-Team-Id",
    "x-kubik-vercel-project-id",
    "x-kubik-sprites-key",
    "archilApiKey",
    "X-Kubik-Archil-Key",
    "McpAuthToken",
  ])(
    "flags the credential field %s even though no fragment matches it",
    (key) => {
      expect(isSensitiveKey(key)).toBe(true);
    },
  );

  it.each([
    "providerId",
    "runId",
    "safe",
    "attemptNumber",
    "route",
    "selectedProvider",
    "content-type",
    "status",
    "key",
  ])("leaves the ordinary name %s alone", (key) => {
    expect(isSensitiveKey(key)).toBe(false);
  });
});

describe("redactDeep", () => {
  it("redacts credential fields with prefix-less values, at any depth", () => {
    const original = {
      apiKey: "top-secret",
      daytonaApiKey: "dtn_abc12345",
      blaxelWorkspace: "my-workspace",
      modalEnvironment: "staging",
      "X-Kubik-Sprites-Key": "plain_header_token",
      nested: [
        { authorization: "Bearer abcdef", attemptNumber: 1 },
        "plain secret value",
      ],
      numericToken: 123456,
      token: 123456,
    };
    const clone = redactDeep(original, ["plain secret value"]);
    expect(clone).toEqual({
      apiKey: "[REDACTED]",
      daytonaApiKey: "[REDACTED]",
      blaxelWorkspace: "[REDACTED]",
      modalEnvironment: "[REDACTED]",
      "X-Kubik-Sprites-Key": "[REDACTED]",
      nested: [{ authorization: "[REDACTED]", attemptNumber: 1 }, "[REDACTED]"],
      numericToken: 123456,
      token: "[REDACTED]",
    });
    expect(original.apiKey).toBe("top-secret");
    expect(original.nested[1]).toBe("plain secret value");
  });

  it("keeps API flags and name lists readable that isSensitiveKey would flag", () => {
    const session = {
      sessionId: "sess_1",
      isByok: true,
      byok: true,
      secretNames: ["DB_PASSWORD"],
      status: "running",
      credentialsConfigured: true,
    };
    expect(isSensitiveKey("isByok")).toBe(true);
    expect(isSensitiveKey("secretNames")).toBe(true);
    expect(redactDeep(session)).toEqual(session);
    expect(redactDeep({ isByok: false, secretNames: [] })).toEqual({
      isByok: false,
      secretNames: [],
    });
  });

  it("leaves null, undefined and empty credential values untouched", () => {
    const value = { token: null, secret: "", authorization: undefined };
    expect(redactDeep(value)).toEqual(value);
  });

  it("scrubs secrets inside strings, arrays and nested plain objects", () => {
    const secret = "workspace-Q7X2mZ9pLk4T";
    expect(
      redactDeep(
        {
          list: ["value-with-kbk_abcdef123 inside", 7, true, null],
          url: "https://p.example/app?_token=nested_secret_5",
          inner: { note: `saw ${secret}` },
        },
        [secret],
      ),
    ).toEqual({
      list: ["value-with-[REDACTED] inside", 7, true, null],
      url: "https://p.example/app?_token=[REDACTED]",
      inner: { note: "saw [REDACTED]" },
    });
  });

  it("returns primitives and non-plain object instances as they are", () => {
    const date = new Date("2026-01-01T00:00:00.000Z");
    const map = new Map([["token", "x"]]);
    expect(redactDeep({ when: date, count: 3, map })).toEqual({
      when: date,
      count: 3,
      map,
    });
    expect(redactDeep("Bearer abc123")).toBe("Bearer [REDACTED]");
    expect(redactDeep(42)).toBe(42);
    expect(redactDeep(null)).toBeNull();
    expect(redactDeep(undefined)).toBeUndefined();
  });

  it("redacts a credential field of an object with a null prototype", () => {
    const nullProto = Object.create(null);
    nullProto.token = "plain";
    expect(redactDeep(nullProto)).toEqual({ token: "[REDACTED]" });
  });
});

describe("streaming across chunk boundaries", () => {
  const COMPOSITE = [
    "Authorization: Bearer abc123def456ghi789jkl",
    "FlyV1 fm2_opaque-macaroon-value1",
    "KUBIK_KEY=kbk_live_9f8e7d6c",
    "x-daytona-preview-token: header-token-xyz",
    "X-Kubik-Sprites-Key: plain-header",
    "https://3000-abcdefghijk.daytonaproxy01.net/?bl_preview_token=tok_123456",
    '{"modalTokenSecret":"raw-secret","vercelTeamId":"team_raw"}',
    "curl -H 'x-api-key: opaque-header-secret-01'",
    "-H 'Cookie: sid=session_opaque_10; theme=secret_cookie_14'",
    "-u alice:opaque-basic-05",
    "https://carol:opaque-url-07@api.example.com:8443/v1/items",
    "ARCHIL_API_KEY=key-AbCd1234EfGh5678IjKl9012MnOp",
    '{"archilApiKey":"plain-secret-99","archilRegion":"aws-us-east-1"}',
    "X-Kubik-Archil-Key: plain-archil-header",
    "-H 'X-Archil-Token: archilporttoken012345'",
    "leave monkey-key-AbCd1234EfGh5678IjKl9012MnOp alone",
  ].join("\n");

  it("scrubs every shape with the same result as the single pass", () => {
    const expected = redactSensitiveText(COMPOSITE);
    expect(expected).not.toMatch(
      /abc123def456|opaque-|raw-secret|team_raw|tok_123456|header-token-xyz|plain-header|abcdefghijk|alice:opaque|secret-99|archilporttoken|plain-archil-header/,
    );
    expect(expected).toContain("monkey-key-AbCd1234EfGh5678IjKl9012MnOp");
    // Every BYOK field name is redactable, the region included, like Boxd's.
    expect(expected).toContain(
      '{"archilApiKey":"[REDACTED]","archilRegion":"[REDACTED]"}',
    );
    expect(redactStreamText(COMPOSITE)).toBe(expected);
    for (const parts of everyTwoWaySplit(COMPOSITE)) {
      expect(stream(parts)).toBe(expected);
    }
    for (const parts of everyThreeWaySplit(COMPOSITE, 37)) {
      expect(stream(parts)).toBe(expected);
    }
  });

  it("scrubs every shape across seeded random chunkings", () => {
    const expected = redactSensitiveText(COMPOSITE);
    for (let caseIndex = 0; caseIndex < 300; caseIndex += 1) {
      const random = mulberry32(0x5eed0000 + caseIndex);
      const cuts = new Set<number>();
      const cutCount = 1 + Math.floor(random() * 7);
      for (let index = 0; index < cutCount; index += 1) {
        cuts.add(1 + Math.floor(random() * (COMPOSITE.length - 1)));
      }
      const points = [0, ...[...cuts].sort((a, b) => a - b), COMPOSITE.length];
      const chunks = points
        .slice(1)
        .map((point, index) => COMPOSITE.slice(points[index], point));
      expect(stream(chunks), `case ${caseIndex}`).toBe(expected);
    }
  });

  it("moves the emit cut through a long line without leaking any shape", () => {
    const line = `${"log line ".repeat(60)}\n${COMPOSITE}\n${"trailer line".repeat(12)}`;
    const expected = redactSensitiveText(line);
    const start = line.indexOf(COMPOSITE);
    const end = start + COMPOSITE.length;
    for (let cut = start - 2; cut <= end + 2; cut += 7) {
      expect(stream([line.slice(0, cut), line.slice(cut)]), `cut ${cut}`).toBe(
        expected,
      );
    }
  });

  it("fails closed on an oversized header value and never leaks its tail", () => {
    const redactor = createStreamRedactor();
    const value = "A".repeat(78_000);
    let out = redactor.push(`x-api-key: ${value.slice(0, 40_000)}`);
    out += redactor.push(value.slice(40_000, 66_000));
    out += redactor.push(`${value.slice(66_000)}\nplain tail\n`);
    out += redactor.flush();
    expect(out).toBe("[REDACTED]\nplain tail\n");
  });

  it("publishes the documented holdback ceiling", () => {
    expect(DEFAULT_STREAM_REDACTOR_MAX_HOLDBACK_BYTES).toBe(65_536);
  });

  it("scrubs an explicit secret split across chunks at any padding", () => {
    const secret = "workspace-Q7X2mZ9pLk4T";
    for (let offset = 0; offset <= 100; offset += 5) {
      const text = `${"p".repeat(offset)}k=${secret}tail\n`;
      const start = text.indexOf(secret);
      for (const cut of [start - 1, start, start + 5, start + 12]) {
        const out = stream([text.slice(0, cut), text.slice(cut)], {
          extraSecrets: [secret],
        });
        expect(out, `offset ${offset} cut ${cut}`).not.toContain(secret);
        expect(out, `offset ${offset} cut ${cut}`).toContain("[REDACTED]");
      }
    }
  });
});

describe("redactStreamText and ANSI escapes", () => {
  it("keeps ANSI colours when the text carries no secret", () => {
    const text = "plain \x1b[31mred\x1b[0m text";
    expect(redactStreamText(text)).toBe(text);
  });

  it("redacts a header value broken up by colour codes", () => {
    expect(redactStreamText("x-api-key: ab\x1b[0mcd-ef12-3456 tail")).toBe(
      "x-api-key: [REDACTED] tail",
    );
  });

  it("keeps escapes in place when stripAnsi is disabled", () => {
    expect(
      redactStreamText("a\x1b[31mb K=dtn_abc123def", { stripAnsi: false }),
    ).toBe("a\x1b[31mb K=[REDACTED]");
  });
});
