import { describe, expect, it } from "vitest";
import { redactPreviewErrorText } from "./adapter.js";
import {
  createStreamRedactor,
  DEFAULT_STREAM_REDACTOR_MAX_HOLDBACK_BYTES,
  redactStreamText,
  stripAnsiSequences,
  type StreamRedactorOptions,
} from "./streamRedactor.js";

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

/** The chars of `base64(secret)` that survive for a given byte alignment. */
function encodedCores(secret: string): string[] {
  const bytes = encoder.encode(secret);
  const cores: string[] = [];
  for (let offset = 0; offset < 3; offset += 1) {
    const padded = new Uint8Array(offset + bytes.length);
    padded.set(bytes, offset);
    const encoded = base64(padded);
    const start = Math.ceil((8 * offset) / 6);
    const end = Math.floor((8 * (offset + bytes.length)) / 6);
    cores.push(encoded.slice(start, Math.min(end, encoded.length)));
  }
  return cores;
}

function base64Payload(secret: string, offset: number): string {
  const bytes = encoder.encode(secret);
  const payload = new Uint8Array(offset + bytes.length);
  payload.set(bytes, offset);
  return base64(payload);
}

function stream(
  chunks: readonly string[],
  options?: StreamRedactorOptions,
): string {
  const redactor = createStreamRedactor(options);
  let out = "";
  for (const chunk of chunks) {
    out += redactor.push(chunk);
  }
  return out + redactor.flush();
}

function slices(text: string, cuts: readonly number[]): string[] {
  const inner = [...new Set(cuts)]
    .filter((cut) => cut > 0 && cut < text.length)
    .sort((a, b) => a - b);
  const points = [0, ...inner, text.length];
  const chunks: string[] = [];
  for (let index = 1; index < points.length; index += 1) {
    chunks.push(text.slice(points[index - 1], points[index]));
  }
  return chunks;
}

function everyTwoWaySplit(text: string): string[][] {
  const splits: string[][] = [];
  for (let cut = 1; cut < text.length; cut += 1) {
    splits.push([text.slice(0, cut), text.slice(cut)]);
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

const PLAIN_TEXT = [
  "$ kubectl get pods -A",
  "default    web-0   Running",
  "",
  "  ⚡ 日本語テキストと絵文字 🚀🎉",
  "\ttab\tand  double  spaces  ",
  "trailing spaces   ",
  "uid=1000(user) gid=1000(user)",
].join("\n");

it("scrubs Modal credentials and signed previews across chunk boundaries", () => {
  const raw =
    'as-needed ak-ABCDEFGHIJKLMNOPQRSTUV as-abcdefghijklmnopqrstuv X-Kubik-Modal-Token-Id: raw-header {"modalTokenSecret":"raw-secret"} https://preview.w.modal.host/?_modal_connect_token=preview.jwt';
  const expected =
    'as-needed [REDACTED] [REDACTED] X-Kubik-Modal-Token-Id: [REDACTED] {"modalTokenSecret":"[REDACTED]"} https://preview.w.modal.host/?_modal_connect_token=[REDACTED]';
  expect(redactStreamText(raw)).toBe(expected);
  for (const parts of everyTwoWaySplit(raw)) {
    expect(stream(parts)).toBe(expected);
  }
});

it("scrubs Vercel credentials and every token prefix across chunk boundaries", () => {
  const raw =
    'vcp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123 vci_abcdefghijklmnopqrstuvwxyz01 vca_0123456789012345678901 vcr_abcdefghijklmnopqrstuvwxyz012 vck_0123456789abcdefghij X-Kubik-Vercel-Token: raw-header {"vercelToken":"raw-secret","vercelTeamId":"team_raw","vercelProjectId":"prj_raw"}';
  const expected =
    '[REDACTED] [REDACTED] [REDACTED] [REDACTED] [REDACTED] X-Kubik-Vercel-Token: [REDACTED] {"vercelToken":"[REDACTED]","vercelTeamId":"[REDACTED]","vercelProjectId":"[REDACTED]"}';
  expect(redactStreamText(raw)).toBe(expected);
  for (const parts of everyTwoWaySplit(raw)) {
    expect(stream(parts)).toBe(expected);
  }
});

it("leaves short Vercel-prefixed identifiers that cannot be credentials alone", () => {
  const plain = "vcp_count vci_note vca_1 vck_";
  expect(redactStreamText(plain)).toBe(plain);
  expect(stream(everyTwoWaySplit(plain)[3])).toBe(plain);
  expect(redactPreviewErrorText(plain)).toBe(plain);
});

it("scrubs Fly Sprites tokens and credentials across chunk boundaries", () => {
  const macaroon = `fm2_${"A".repeat(12)}+/${"b".repeat(12)}=${"c".repeat(3)}`;
  const raw = `bare ${macaroon} Authorization: Bearer ${macaroon} FlyV1 ${macaroon} X-Kubik-Sprites-Key: raw-header x-kubik-sprites-key=raw-query {"spritesToken":"raw-secret"}`;
  const expected =
    'bare [REDACTED] Authorization: Bearer [REDACTED] FlyV1 [REDACTED] X-Kubik-Sprites-Key: [REDACTED] x-kubik-sprites-key=[REDACTED] {"spritesToken":"[REDACTED]"}';
  expect(redactStreamText(raw)).toBe(expected);
  for (const parts of everyTwoWaySplit(raw)) {
    expect(stream(parts)).toBe(expected);
  }
  expect(redactPreviewErrorText(raw)).toBe(expected);
});

it("leaves short fm2_ identifiers that cannot be credentials alone", () => {
  const plain = "fm2_short fm2_abcdefghijklmnopqrs fm2_ token fm2_a";
  expect(redactStreamText(plain)).toBe(plain);
  expect(stream(everyTwoWaySplit(plain)[3])).toBe(plain);
  expect(redactPreviewErrorText(plain)).toBe(plain);
});

describe("stripAnsiSequences", () => {
  it("removes CSI sequences anywhere in the text", () => {
    expect(stripAnsiSequences("\x1b[31mred\x1b[0m plain")).toBe("red plain");
    expect(stripAnsiSequences("a\x1b[1;32mb\x1b[?25lc")).toBe("abc");
  });

  it("removes OSC sequences terminated by BEL or ST", () => {
    expect(stripAnsiSequences("\x1b]0;title\x07ok")).toBe("ok");
    expect(stripAnsiSequences("\x1b]8;;https://kubik.my.id\x1b\\link")).toBe(
      "link",
    );
  });

  it("removes two byte ESC sequences", () => {
    expect(stripAnsiSequences("\x1bM\x1b7up\x1b8")).toBe("up");
  });

  it("drops a trailing escape that never received its final byte", () => {
    expect(stripAnsiSequences("abc\x1b[3")).toBe("abc");
    expect(stripAnsiSequences("abc\x1b")).toBe("abc");
    expect(stripAnsiSequences("abc\x1b]0;title")).toBe("abc");
  });

  it("leaves text without escapes byte identical", () => {
    expect(stripAnsiSequences(PLAIN_TEXT)).toBe(PLAIN_TEXT);
  });
});

describe("createStreamRedactor", () => {
  it("returns nothing for empty pushes and repeated flushes", () => {
    const redactor = createStreamRedactor();
    expect(redactor.push("")).toBe("");
    expect(redactor.push("")).toBe("");
    expect(redactor.flush()).toBe("");
    expect(redactor.flush()).toBe("");
  });

  it("streams plain text back unchanged across every two way split", () => {
    for (const chunks of everyTwoWaySplit(PLAIN_TEXT)) {
      expect(stream(chunks)).toBe(PLAIN_TEXT);
    }
  });

  it("streams plain text back unchanged one UTF-16 unit at a time", () => {
    const chunks = Array.from({ length: PLAIN_TEXT.length }, (_, index) =>
      PLAIN_TEXT.slice(index, index + 1),
    );
    expect(stream(chunks)).toBe(PLAIN_TEXT);
  });

  it("streams plain text back unchanged across seeded random chunking", () => {
    for (let caseIndex = 0; caseIndex < 200; caseIndex += 1) {
      const random = mulberry32(0x5eed + caseIndex);
      const cuts: number[] = [];
      const cutCount = 1 + Math.floor(random() * 8);
      for (let index = 0; index < cutCount; index += 1) {
        cuts.push(1 + Math.floor(random() * (PLAIN_TEXT.length - 1)));
      }
      expect(stream(slices(PLAIN_TEXT, cuts)), `case ${caseIndex}`).toBe(
        PLAIN_TEXT,
      );
    }
  });

  it("strips escapes without changing the text they decorate", () => {
    expect(stream(["plain \x1b[31mred\x1b[0m text"])).toBe("plain red text");
  });

  it("strips a CSI sequence split in the middle of its parameters", () => {
    expect(stream(["start\x1b[3", "1msecret", "\x1b[0mend"])).toBe(
      "startsecretend",
    );
  });

  it("strips an OSC title whose terminator arrives in a later chunk", () => {
    expect(stream(["\x1b]0;ti", "tle\x07done"])).toBe("done");
    expect(stream(["\x1b]8;;https://kubik.my.id\x1b", "\\link"])).toBe("link");
  });

  it("keeps escapes in place when stripAnsi is disabled", () => {
    expect(stream(["a\x1b[31mb"], { stripAnsi: false })).toBe("a\x1b[31mb");
    expect(stream(["K=dtn_abc123def\n"], { stripAnsi: false })).toContain(
      "[REDACTED]",
    );
  });

  it("publishes the documented holdback ceiling", () => {
    expect(DEFAULT_STREAM_REDACTOR_MAX_HOLDBACK_BYTES).toBe(65_536);
  });
});

describe("createStreamRedactor explicit secrets", () => {
  const secret = "s3cr3t-value-0123456789abc";

  it("scrubs a secret split across two chunks", () => {
    const text = `key=${secret} done\n`;
    for (const chunks of everyTwoWaySplit(text)) {
      const out = stream(chunks, { extraSecrets: [secret] });
      expect(out).not.toContain(secret);
      expect(out).toContain("[REDACTED]");
    }
  });

  it("scrubs a secret split across three chunks", () => {
    const text = `prefix key=${secret} suffix\n`;
    const start = text.indexOf(secret);
    for (const left of [1, 5, 12, 24, 31]) {
      for (const right of [2, 9, 17, 28, 35]) {
        const chunks = slices(text, [start + left, start + right]);
        const out = stream(chunks, { extraSecrets: [secret] });
        expect(out).not.toContain(secret);
      }
    }
  });

  it("scrubs a secret streamed one character at a time", () => {
    const text = `token ${secret} tail`;
    const chunks = Array.from(text);
    const out = stream(chunks, { extraSecrets: [secret] });
    expect(out).not.toContain(secret);
    expect(out).toBe(text.split(secret).join("[REDACTED]"));
  });

  it("scrubs a secret longer than the fixed holdback window", () => {
    const longSecret = `kubik-${"9f8e7d6c".repeat(40)}`;
    expect(longSecret.length).toBeGreaterThan(300);
    const text = `${"log line ".repeat(60)}\nkey=${longSecret}\ntrailer\n`;
    const start = text.indexOf(longSecret);
    for (const cut of [
      start - 1,
      start,
      start + 1,
      start + 40,
      start + 200,
      start + 319,
    ]) {
      const out = stream(slices(text, [cut]), { extraSecrets: [longSecret] });
      expect(out, `cut ${cut}`).not.toContain(longSecret);
    }
  });

  it("scrubs URI encoded, JSON escaped and base64 encoded variants", () => {
    const awkward = 'pw "x" /y+z:@ w!';
    const uri = encodeURIComponent(awkward);
    const json = JSON.stringify(awkward).slice(1, -1);
    const uriOut = stream([`encoded=${uri} done`], { extraSecrets: [awkward] });
    expect(uriOut).not.toContain(uri);
    expect(uriOut).toContain("[REDACTED]");
    const jsonOut = stream([`{"note":"${json}"}`], { extraSecrets: [awkward] });
    expect(jsonOut).not.toContain(json);
    expect(jsonOut).toContain("[REDACTED]");
  });

  it("scrubs base64 payloads at every byte alignment", () => {
    const encodedSecret = "kubik-base64-secret-0123456789";
    const cores = encodedCores(encodedSecret);
    expect(cores.every((core) => core.length >= 16)).toBe(true);
    for (const offset of [0, 1, 2]) {
      const payload = base64Payload(encodedSecret, offset);
      const text = `payload ${payload} end`;
      for (const chunks of everyTwoWaySplit(text)) {
        const out = stream(chunks, { extraSecrets: [encodedSecret] });
        expect(out, `offset ${offset}`).not.toContain(cores[offset]);
        expect(out).toContain("[REDACTED]");
      }
    }
  });

  it("ignores extra secrets shorter than four characters", () => {
    expect(stream(["value=xy end"], { extraSecrets: ["xy"] })).toBe(
      "value=xy end",
    );
  });

  it("scrubs several secrets at once", () => {
    const out = stream(["a first-secret-111 b other-secret-222 c"], {
      extraSecrets: ["first-secret-111", "other-secret-222"],
    });
    expect(out).not.toContain("first-secret-111");
    expect(out).not.toContain("other-secret-222");
  });
});

describe("createStreamRedactor provider patterns", () => {
  const cases: readonly { label: string; text: string; forbidden: string }[] = [
    {
      label: "kbk_ API key",
      text: "export KUBIK_KEY=kbk_live_9f8e7d6c5b4a\n",
      forbidden: "kbk_live_9f8e7d6c5b4a",
    },
    {
      label: "dtn_ API key",
      text: "daytona key dtn_abc123def456ghi\n",
      forbidden: "dtn_abc123def456ghi",
    },
    {
      label: "bl_ API key",
      text: "blaxel key bl_workspace_abcdef123456\n",
      forbidden: "bl_workspace_abcdef123456",
    },
    {
      label: "ibk_ API key",
      text: "instabox key ibk_9b8c7d6e5f4a\n",
      forbidden: "ibk_9b8c7d6e5f4a",
    },
    {
      label: "bxd_ API key",
      text: "boxd key bxd_1122334455aabb\n",
      forbidden: "bxd_1122334455aabb",
    },
    {
      label: "lx_ API key",
      text: "luxor key lx_abcdefghij0123456789\n",
      forbidden: "lx_abcdefghij0123456789",
    },
    {
      label: "tk_ API key",
      text: "toolkit key tk_abcdefghij0123456789\n",
      forbidden: "tk_abcdefghij0123456789",
    },
    {
      label: "Bearer token",
      text: "Authorization: Bearer abc123def456ghi789jkl\n",
      forbidden: "abc123def456ghi789jkl",
    },
    {
      label: "preview token header",
      text: "x-daytona-preview-token: tok_s3cret_value_1234\n",
      forbidden: "tok_s3cret_value_1234",
    },
    {
      label: "bl_preview_token param",
      text: "https://preview.local/?bl_preview_token=tok_s3cret_1234\n",
      forbidden: "tok_s3cret_1234",
    },
    {
      label: "_token param",
      text: "https://preview.local/?_token=abcdef123456\n",
      forbidden: "abcdef123456",
    },
    {
      label: "Daytona preview host",
      text: "https://8787-crimson-falcon-42.daytonaproxy01.net/\n",
      forbidden: "crimson-falcon-42",
    },
    {
      label: "InstaBox preview host",
      text: "https://4321-instaboxsecretvalue.instabox.tech/\n",
      forbidden: "instaboxsecretvalue",
    },
    {
      label: "JSON daytonaApiKey",
      text: '{"daytonaApiKey":"plain-value-abcdef"}\n',
      forbidden: "plain-value-abcdef",
    },
    {
      label: "JSON apiKey with spacing",
      text: '{"apiKey": "value-with-1234567890"}\n',
      forbidden: "value-with-1234567890",
    },
  ];

  for (const { label, text, forbidden } of cases) {
    it(`scrubs a ${label} split across every boundary`, () => {
      for (const chunks of everyTwoWaySplit(text)) {
        const out = stream(chunks);
        expect(out, label).not.toContain(forbidden);
        expect(out, label).toContain("[REDACTED]");
      }
    });

    it(`scrubs a ${label} that sits inside a long emitted line`, () => {
      const padded = `${"log line ".repeat(60)}\n${text}${"\ntrailer line".repeat(12)}\n`;
      const start = padded.indexOf(forbidden);
      const end = start + forbidden.length;
      const cuts: number[] = [];
      for (let cut = start - 2; cut <= end + 2; cut += 1) {
        cuts.push(cut);
      }
      for (const left of cuts) {
        for (const right of [left + 1, left + 7, end + 1]) {
          const out = stream(slices(padded, [left, right]));
          expect(out, `${label} cut ${left}/${right}`).not.toContain(forbidden);
        }
      }
    });
  }

  it("scrubs a Bearer token that is longer than the holdback window", () => {
    const token = "A".repeat(320);
    const text = `${"noise ".repeat(80)}\nBearer ${token}\nend\n`;
    const out = stream(slices(text, [400, 420, 700, 731]));
    expect(out).not.toContain(token.slice(0, 40));
    expect(out).toContain("Bearer [REDACTED]");
  });

  it("scrubs a preview host token that is longer than the holdback window", () => {
    const label = "crimson-falcon-with-a-very-long-name".repeat(6);
    const text = `${"noise ".repeat(80)}\nhttps://8787-${label}.daytonaproxy02.net/x\n`;
    const out = stream(slices(text, [400, 500, 610, 720]));
    expect(out).not.toContain(label.slice(0, 32));
    expect(out).toContain(".daytonaproxy02.net");
  });

  it("scrubs a JSON value that is longer than the holdback window", () => {
    const value = "plain-json-value-".repeat(24);
    const text = `${"noise ".repeat(80)}\n{"daytonaApiKey": "${value}"}\n`;
    const out = stream(slices(text, [400, 480, 560, 640]));
    expect(out).not.toContain(value.slice(0, 24));
    expect(out).toContain("[REDACTED]");
  });
});

describe("createStreamRedactor ANSI interleaved secrets", () => {
  it("scrubs a key prefix broken up by colour codes", () => {
    const text = "\x1b[31mdtn_\x1b[0msecret123456";
    for (const chunks of everyTwoWaySplit(text)) {
      const out = stream(chunks);
      expect(out).not.toContain("dtn_secret123456");
      expect(out).not.toContain("secret123456");
    }
  });

  it("scrubs a key prefix split inside a colour code", () => {
    const out = stream(["lead dtn_\x1b[3", "1msecret123456 tail"]);
    expect(out).not.toContain("dtn_secret123456");
    expect(out).not.toContain("secret123456");
  });

  it("scrubs a Bearer token decorated with cursor codes", () => {
    const out = stream(["A: \x1b[1mBearer\x1b[0m abc123def456ghi\n"]);
    expect(out).not.toContain("abc123def456ghi");
  });

  it("scrubs an explicit secret split by an OSC title", () => {
    const secret = "ansi-split-secret-9876";
    const text = `k=ansi-split-\x1b]0;title\x07secret-9876 end`;
    const out = stream([text], { extraSecrets: [secret] });
    expect(out).not.toContain(secret);
  });
});

describe("createStreamRedactor non-prefixed extra secrets", () => {
  const SECRET = "workspace-Q7X2mZ9pLk4T";

  /**
   * Pads the secret so a single push puts the emit cut at a different offset inside
   * it for every `offset`, which is what a prefix-only pattern scan would miss.
   */
  function paddedText(offset: number, obfuscate: boolean): string {
    const body = obfuscate
      ? `${SECRET.slice(0, 6)}\x1b[31m${SECRET.slice(6, 14)}\x1b[0m${SECRET.slice(14)}`
      : SECRET;
    return `${"p".repeat(offset)}${body}${"t".repeat(139 + (offset % 23))}\n`;
  }

  it("never splits the secret on a single push at any padding offset", () => {
    for (let offset = 0; offset <= 100; offset += 1) {
      for (const obfuscate of [false, true]) {
        const out = stream([paddedText(offset, obfuscate)], {
          extraSecrets: [SECRET],
        });
        expect(out, `offset ${offset} ansi ${obfuscate}`).not.toContain(SECRET);
        expect(out, `offset ${offset} ansi ${obfuscate}`).toContain(
          "[REDACTED]",
        );
      }
    }
  });

  it("never splits the secret across streamed chunks at any padding offset", () => {
    for (let offset = 0; offset <= 100; offset += 1) {
      for (const obfuscate of [false, true]) {
        const text = paddedText(offset, obfuscate);
        const start = text.indexOf(SECRET.slice(0, 8));
        for (const cut of [start - 1, start, start + 5, start + 12]) {
          const out = stream(slices(text, [cut, cut + 1]), {
            extraSecrets: [SECRET],
          });
          expect(out, `offset ${offset} cut ${cut}`).not.toContain(SECRET);
        }
      }
    }
  });

  it("keeps the flushed secret out of the output when the buffer ends mid secret", () => {
    const redactor = createStreamRedactor({ extraSecrets: [SECRET] });
    let out = redactor.push(`${"p".repeat(200)}${SECRET.slice(0, 9)}`);
    out += redactor.push(SECRET.slice(9));
    out += redactor.flush();
    expect(out).not.toContain(SECRET);
    expect(out).toContain("[REDACTED]");
  });

  it("fail closes a secret when the caller cap is smaller than the secret", () => {
    const capped = "workspace-1234567890abcd";
    expect(capped).toHaveLength(24);
    const out = stream([`value ${capped} tail`], {
      extraSecrets: [capped],
      maxHoldbackBytes: 8,
    });
    expect(out).not.toContain(capped);
    // The window never shrinks below the secret length, so no suffix char leaks.
    expect(out).not.toContain(capped.slice(1));
    expect(out).toContain("[REDACTED]");
  });
});

describe("createStreamRedactor oversized token runs", () => {
  it("fails closed on a 78 KB token run and never leaks the remaining tail", () => {
    const key = `kbk_${"A".repeat(78_000)}`;
    const redactor = createStreamRedactor();
    let out = redactor.push(`KUBIK_KEY=${key.slice(0, 40_000)}`);
    out += redactor.push(key.slice(40_000, 66_000));
    out += redactor.push(`${key.slice(66_000)}\nplain tail\n`);
    out += redactor.flush();

    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain("A".repeat(16));
    expect(out).toBe("KUBIK_KEY=[REDACTED]\nplain tail\n");
  });

  it("does not hold back a long DNS shaped plain text run", () => {
    const text = `12-${"b".repeat(70_000)}`;
    const out = stream([text]);
    expect(out).toBe(text);
    expect(out).not.toContain("[REDACTED]");
  });
});

describe("redactStreamText", () => {
  it("keeps ANSI colours when the text carries no secret", () => {
    const text = "plain \x1b[31mred\x1b[0m text";
    expect(redactStreamText(text)).toBe(text);
  });

  it("redacts a secret hidden behind escape codes", () => {
    const out = redactStreamText("\x1b[31mdtn_\x1b[0msecret123456 tail");
    expect(out).not.toContain("dtn_secret123456");
    expect(out).not.toContain("secret123456");
    expect(out).toContain("[REDACTED]");
  });

  it("scrubs explicit secrets and returns secret free text byte identical", () => {
    const secret = "workspace-Q7X2mZ9pLk4T";
    expect(redactStreamText(`k=${secret}`, { extraSecrets: [secret] })).toBe(
      "k=[REDACTED]",
    );
    expect(redactStreamText(PLAIN_TEXT)).toBe(PLAIN_TEXT);
    expect(redactStreamText("")).toBe("");
  });

  it("scrubs secrets buried inside OSC payloads and trailing ESC stubs", () => {
    const oscTitle = "\x1b]0;kbk_abc123456\x07";
    const oscHyperlink = "\x1b]8;;https://x/?token=kbk_abc123456\x07";
    const oscExtra = "ok \x1b]0;workspace-Q7X2mZ9pLk4T\x07done";
    const oscUnterminated = "ok \x1b]0;workspace-Q7X2mZ9pLk4T";

    expect(redactStreamText(oscTitle)).not.toContain("kbk_abc123456");
    expect(redactStreamText(oscHyperlink)).not.toContain("kbk_abc123456");
    const extraOut = redactStreamText(oscExtra, {
      extraSecrets: ["workspace-Q7X2mZ9pLk4T"],
    });
    expect(extraOut).toBe("ok done");
    expect(extraOut).not.toContain("workspace-Q7X2mZ9pLk4T");

    const stubOut = redactStreamText(oscUnterminated, {
      extraSecrets: ["workspace-Q7X2mZ9pLk4T"],
    });
    expect(stubOut).toBe("ok ");
    expect(stubOut).not.toContain("workspace-Q7X2mZ9pLk4T");

    // Ordinary SGR colour text without any secret still passes through untouched.
    const colored = "\x1b[32mhello\x1b[0m";
    expect(
      redactStreamText(colored, { extraSecrets: ["workspace-Q7X2mZ9pLk4T"] }),
    ).toBe(colored);
  });
});

describe("createStreamRedactor fail closed holdback", () => {
  it("replaces an oversized trailing run with the redaction marker", () => {
    const token = "B".repeat(400);
    const out = stream([`Bearer ${token}`], { maxHoldbackBytes: 128 });
    expect(out).toBe("[REDACTED]");
  });

  it("drops the held run but keeps the safe prefix", () => {
    const token = "C".repeat(400);
    const out = stream([`safe line\nx \x1b[0mBearer ${token}`], {
      maxHoldbackBytes: 128,
    });
    expect(out).toContain("safe line");
    expect(out).not.toContain(token.slice(0, 32));
    expect(out.endsWith("[REDACTED]")).toBe(true);
  });

  it("keeps streaming normally after a fail closed reset", () => {
    const redactor = createStreamRedactor({ maxHoldbackBytes: 128 });
    expect(redactor.push(`Bearer ${"D".repeat(400)}`)).toBe("[REDACTED]");
    // The dropped run may still be growing, so leading token characters in the next
    // chunk belong to it and are swallowed until a delimiter proves the run ended.
    expect(redactor.push("plain tail\n")).toBe("");
    expect(redactor.flush()).toBe(" tail\n");
  });

  it("keeps short plain output intact under a small ceiling", () => {
    const text = "tiny log line\n".repeat(3);
    expect(stream(slices(text, [7, 20]), { maxHoldbackBytes: 32 })).toBe(text);
  });

  it("suppresses the trailing suffix of a split extraSecret after a fail-closed reset", () => {
    const secret = "workspace-Q7X2mZ9pLk4T";
    const redactor = createStreamRedactor({
      extraSecrets: [secret],
      maxHoldbackBytes: 16,
    });
    let out = redactor.push(`${"A".repeat(100)}workspace-Q7X2`);
    out += redactor.push("mZ9pLk4T\nplain tail\n");
    out += redactor.flush();

    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain("workspace-Q7X2");
    expect(out).not.toContain("mZ9pLk4T");
    expect(out).toContain("\nplain tail\n");
  });

  it("suppresses split extraSecrets containing punctuation after a fail-closed reset", () => {
    const secret = "my:secret$value99";
    const redactor = createStreamRedactor({
      extraSecrets: [secret],
      maxHoldbackBytes: 12,
    });
    let out = redactor.push(`${"A".repeat(80)}my:sec`);
    out += redactor.push("ret$value99 next\n");
    out += redactor.flush();

    expect(out).toContain("[REDACTED]");
    expect(out).not.toContain("my:sec");
    expect(out).not.toContain("ret$value99");
    expect(out).not.toContain("$value99");
    expect(out).toContain(" next\n");
  });
});

describe("createStreamRedactor deterministic fuzz", () => {
  const CASE_COUNT = 2_000;
  const PLAIN_ALPHABET = 'abcXYZ019+-_/.:@$!?*()[]{}<>~ "\\';
  const TOKEN_ALPHABET = "abcdefghij0123456789ABCDEF._-";
  const STRICT_ALPHABET = "abcdefghij0123456789ABCDEF";
  const KEY_KINDS = ["kbk_", "dtn_", "bl_", "ibk_", "bxd_", "lx_", "tk_", ""];
  const ANSI_SAMPLES = [
    "\x1b[31m",
    "\x1b[0m",
    "\x1b[1;32m",
    "\x1b]0;title\x07",
    "\x1b[?25l",
    "\x1bM",
  ];
  const FILLERS = [
    "ok ",
    "line one\n",
    "  ",
    "...",
    "err: ",
    "$ ",
    "done\n",
    ":: ",
  ];

  it("never leaks a secret across 2,000 seeded cases", () => {
    const failures: string[] = [];
    const started = performance.now();

    for (let caseIndex = 0; caseIndex < CASE_COUNT; caseIndex += 1) {
      const random = mulberry32(0x9e3779b9 ^ caseIndex);
      const pick = (items: readonly string[]): string =>
        items[Math.floor(random() * items.length)];
      const int = (max: number): number => Math.floor(random() * max);

      const kind = pick(KEY_KINDS);
      const alphabet =
        kind === ""
          ? PLAIN_ALPHABET
          : kind === "lx_" || kind === "tk_"
            ? STRICT_ALPHABET
            : TOKEN_ALPHABET;
      const bodyLength = 21 + int(10);
      let body = "";
      for (let index = 0; index < bodyLength; index += 1) {
        body += alphabet[int(alphabet.length)];
      }
      const secret = kind + body;

      const encoding = pick([
        "raw",
        "uri",
        "json",
        "base64-0",
        "base64-1",
        "base64-2",
      ]);
      let payload = secret;
      if (encoding === "uri") {
        payload = encodeURIComponent(secret);
      } else if (encoding === "json") {
        payload = JSON.stringify(secret).slice(1, -1);
      } else if (encoding.startsWith("base64-")) {
        payload = base64Payload(secret, Number(encoding.slice(7)));
      }

      let text = "";
      for (let index = 0; index < int(3); index += 1) {
        text += pick(FILLERS);
      }
      if (random() < 0.4) {
        text += pick(ANSI_SAMPLES);
      }
      if (random() < 0.4 && payload.length > 4) {
        const cut = 1 + int(payload.length - 2);
        payload =
          payload.slice(0, cut) + pick(ANSI_SAMPLES) + payload.slice(cut);
      }
      text += payload;
      if (random() < 0.3) {
        text += pick(ANSI_SAMPLES);
      }
      for (let index = 0; index < int(3); index += 1) {
        text += pick(FILLERS);
      }

      const cuts = new Set<number>();
      const cutCount = 1 + int(6);
      for (let index = 0; index < cutCount; index += 1) {
        cuts.add(1 + int(Math.max(1, text.length - 1)));
      }
      const chunks = slices(
        text,
        [...cuts].sort((a, b) => a - b),
      );
      const needsExplicitSecret = kind === "" || encoding !== "raw";
      const out = stream(
        chunks,
        needsExplicitSecret ? { extraSecrets: [secret] } : undefined,
      );

      if (!out.includes("[REDACTED]")) {
        failures.push(
          `case ${caseIndex}: no redaction marker for ${kind}/${encoding}`,
        );
        continue;
      }
      const forbidden = new Set<string>([
        secret,
        encodeURIComponent(secret),
        JSON.stringify(secret).slice(1, -1),
        ...encodedCores(secret),
      ]);
      const stripped = stripAnsiSequences(chunks.join(""));
      if (
        ![...forbidden].some(
          (needle) => needle.length >= 8 && stripped.includes(needle),
        )
      ) {
        failures.push(
          `case ${caseIndex}: fixture never carried the secret (${kind}/${encoding})`,
        );
        continue;
      }
      for (const needle of forbidden) {
        if (needle.length >= 8 && out.includes(needle)) {
          failures.push(
            `case ${caseIndex}: leaked ${JSON.stringify(needle)} (${kind}/${encoding})`,
          );
          break;
        }
      }
      if (failures.length > 5) {
        break;
      }
    }

    const elapsedMs = performance.now() - started;
    expect(failures).toEqual([]);
    expect(elapsedMs).toBeLessThan(2_000);
  });

  it("never leaks a non-prefixed extra secret across 2,000 seeded cases", () => {
    const failures: string[] = [];
    const started = performance.now();
    const SECRET_ALPHABET =
      "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_.";

    for (let caseIndex = 0; caseIndex < CASE_COUNT; caseIndex += 1) {
      const random = mulberry32(0xc0ffee ^ caseIndex);
      const pick = (items: readonly string[]): string =>
        items[Math.floor(random() * items.length)];
      const int = (max: number): number => Math.floor(random() * max);

      let body = "";
      const bodyLength = 20 + int(11);
      for (let index = 0; index < bodyLength; index += 1) {
        body += SECRET_ALPHABET[int(SECRET_ALPHABET.length)];
      }
      const secret = `owner-${body}`;

      const encoding = pick([
        "raw",
        "uri",
        "json",
        "base64-0",
        "base64-1",
        "base64-2",
      ]);
      let payload = secret;
      if (encoding === "uri") {
        payload = encodeURIComponent(secret);
      } else if (encoding === "json") {
        payload = JSON.stringify(secret).slice(1, -1);
      } else if (encoding.startsWith("base64-")) {
        payload = base64Payload(secret, Number(encoding.slice(7)));
      }

      let text = "";
      for (let index = 0; index < int(3); index += 1) {
        text += pick(FILLERS);
      }
      if (random() < 0.4) {
        text += pick(ANSI_SAMPLES);
      }
      if (random() < 0.5 && payload.length > 4) {
        const cut = 1 + int(payload.length - 2);
        payload =
          payload.slice(0, cut) + pick(ANSI_SAMPLES) + payload.slice(cut);
      }
      text += payload;
      for (let index = 0; index < int(3); index += 1) {
        text += pick(FILLERS);
      }

      const cuts = new Set<number>();
      const cutCount = 1 + int(6);
      for (let index = 0; index < cutCount; index += 1) {
        cuts.add(1 + int(Math.max(1, text.length - 1)));
      }
      const chunks = slices(
        text,
        [...cuts].sort((a, b) => a - b),
      );
      const out = stream(chunks, { extraSecrets: [secret] });

      if (!out.includes("[REDACTED]")) {
        failures.push(`case ${caseIndex}: no redaction marker (${encoding})`);
        continue;
      }
      const forbidden = new Set<string>([
        secret,
        encodeURIComponent(secret),
        JSON.stringify(secret).slice(1, -1),
        ...encodedCores(secret),
      ]);
      for (const needle of forbidden) {
        if (needle.length >= 8 && out.includes(needle)) {
          failures.push(
            `case ${caseIndex}: leaked ${JSON.stringify(needle)} (${encoding})`,
          );
          break;
        }
      }
      if (failures.length > 5) {
        break;
      }
    }

    const elapsedMs = performance.now() - started;
    expect(failures).toEqual([]);
    expect(elapsedMs).toBeLessThan(2_000);
  });
});
