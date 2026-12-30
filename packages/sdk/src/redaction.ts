/**
 * Shared secret redaction for every Kubik surface.
 *
 * This one pure module owns every redaction rule that used to be hand-copied
 * into the Convex HTTP actions, both Sentry reporters, the MCP server, the CLI,
 * Provider preview errors and the stream redactor. Each rule is built once from
 * the small tables below, so a new Provider prefix, header or credential field
 * is added in exactly one place and takes effect everywhere.
 *
 * `redactSensitiveText` scrubs a complete string in a single pass.
 * `redactStreamText` does the same after stripping ANSI escapes, and
 * `createStreamRedactor` keeps a credential from being split across two
 * `push()` calls by holding back a bounded suffix of the stream.
 *
 * Zero runtime dependencies: only standard JS and Web APIs (`TextEncoder`), so
 * it runs unchanged in Node 20+, Bun, Convex V8, Cloudflare Workers, and
 * browsers.
 */

/** Marker written in place of every scrubbed secret. */
const REDACTED = "[REDACTED]";

/** Smallest explicit secret worth scrubbing; shorter strings match ordinary words. */
const MIN_SECRET_CHARS = 4;

/** Shortest derived variant (an encoded secret) that is still specific enough to match. */
const MIN_DERIVED_VARIANT_CHARS = 8;

/**
 * Provider key prefixes and the body each one needs before it counts as a
 * credential. A body below the minimum is an ordinary identifier (`tk_size`,
 * `vcp_count`) and stays visible. `bl_preview_token` names a preview query
 * parameter rather than a key, so the `bl_` family never claims it.
 * `leftBoundary` widens the characters that must not sit in front of a
 * prefix: `key-` also ends ordinary words (`monkey-`, `ssh-key-`), so a `_`
 * or `-` in front of it means the run is part of a longer identifier.
 */
const KEY_FAMILIES: readonly {
  readonly prefixes: readonly string[];
  readonly separator: string;
  readonly body: string;
  readonly leftBoundary?: string;
}[] = [
  {
    prefixes: ["kbk", "dtn", "bl", "ibk", "bxd"],
    separator: "_",
    body: String.raw`(?!preview_token\b)[A-Za-z0-9._-]{3,}`,
  },
  { prefixes: ["lx", "tk"], separator: "_", body: "[A-Za-z0-9]{20,}" },
  { prefixes: ["ak", "as"], separator: "-", body: "[A-Za-z0-9]{16,}" },
  {
    prefixes: ["vcp", "vci", "vca", "vcr", "vck"],
    separator: "_",
    body: "[A-Za-z0-9_-]{20,}",
  },
  {
    prefixes: ["fm2"],
    separator: "_",
    body: String.raw`[A-Za-z0-9+/=_-]{20,}`,
  },
  // `boat_` also starts ordinary identifiers (boat_registration_number), so
  // only a key-length run counts; observed boat keys are 69 characters.
  { prefixes: ["boat"], separator: "_", body: "[A-Za-z0-9_-]{40,}" },
  // `box_` also starts ordinary identifiers, so only a key-length run counts.
  { prefixes: ["box"], separator: "_", body: "[A-Za-z0-9_-]{40,}" },
  // `smk_` key bodies are at least 32 characters and can be longer, so the
  // open-ended run redacts the whole key and never leaves a visible tail.
  { prefixes: ["smk"], separator: "_", body: "[A-Za-z0-9_-]{32,}" },
  // Archil keys are `key-` and at least 16 base64url characters. A run that
  // long is treated as a key even when it reads as hyphenated words: a key
  // missed here leaks a credential, while an identifier hidden is only text.
  {
    prefixes: ["key"],
    separator: "-",
    body: "[A-Za-z0-9_-]{16,}",
    leftBoundary: "A-Za-z0-9_-",
  },
];

/** Auth schemes whose token is always a credential, with the shape of that token. */
const AUTH_SCHEMES: readonly {
  readonly scheme: string;
  readonly token: string;
}[] = [
  { scheme: "Bearer", token: String.raw`[A-Za-z0-9._~+/=-]+` },
  { scheme: "FlyV1", token: String.raw`\S+` },
];

/** Auth scheme words that may sit between a third-party header name and its value. */
const THIRD_PARTY_AUTH_SCHEMES = [
  "Bearer",
  "Basic",
  "Token",
  "ApiKey",
  "Digest",
];

/**
 * Kubik credential headers, matched as `Name: value` or `Name=value`. The same
 * spellings are also accepted as JSON field names and object keys.
 */
const KUBIK_CREDENTIAL_HEADER_NAMES = [
  "x-[a-z0-9-]*-preview-token",
  "x-kubik-modal-token-id",
  "x-kubik-modal-token-secret",
  "x-kubik-vercel-token",
  "x-kubik-vercel-team-id",
  "x-kubik-vercel-project-id",
  "x-kubik-sprites-key",
  "x-kubik-archil-key",
  "x-kubik-boat-key",
  "x-kubik-smolmachines-key",
];

/** Third-party auth headers that surface in echoed curl commands, logs, and JSON. */
const THIRD_PARTY_AUTH_HEADER_NAMES = [
  "x-api-key",
  "api[-_]?key",
  "x-auth-token",
  "x-access-token",
  "x-secret-key",
  "x-goog-api-key",
  "private-token",
  "proxy-authorization",
  "authorization",
  // Archil's private port token; it has no prefix of its own, so only its container marks it.
  "x-archil-token",
];

/** Cookie headers: the whole value is a session credential. */
const COOKIE_HEADER_NAMES = ["set-cookie", "cookie"];

/** Credential fields of the BYOK payload and the query parameters that carry a signed preview token. */
const CREDENTIAL_FIELD_NAMES = [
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
  "boatApiKey",
  "smolmachinesApiKey",
  "ASCII_TOKEN",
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
];

/** Every JSON field whose string value is treated as a credential. */
const SENSITIVE_FIELD_NAMES = [
  ...CREDENTIAL_FIELD_NAMES,
  ...KUBIK_CREDENTIAL_HEADER_NAMES,
  ...THIRD_PARTY_AUTH_HEADER_NAMES,
  ...COOKIE_HEADER_NAMES,
];

/** Query parameters that carry a signed preview token. */
const PREVIEW_TOKEN_PARAM_NAMES = [
  "bl_preview_token",
  "_modal_connect_token",
  "_token",
  "_port_auth",
];

/** Query parameters that carry a credential in arbitrary URLs. */
const SENSITIVE_PARAM_NAMES = [
  "api[-_]?key",
  "token",
  "secret",
  "authorization",
  "ownerSecret",
];

/** Signed preview host suffixes; the random label in front of one is the bearer token. */
const PREVIEW_HOST_SUFFIXES = [
  String.raw`daytonaproxy\d+\.net`,
  String.raw`instabox\.tech`,
];

/**
 * Key-name fragments that mark a property as secret-bearing wherever they
 * appear. Telemetry payloads accept this loose rule because redacting too much
 * there is always safe.
 */
const SENSITIVE_KEY_FRAGMENTS = [
  "api[-_]?key",
  "token",
  "secret",
  "password",
  "authorization",
  "cookie",
  "credential",
  "byok",
  "blaxel",
  "daytona",
  "instabox",
  "boxd",
  "luxor",
  "sprites[-_]?(?:key|token)",
];

/**
 * One redaction rule. `pattern` is applied to complete text; `tails` let the
 * stream redactor recognise the same secret while it is still arriving in
 * pieces, so no emit cut can ever split a match.
 */
interface RedactionRule {
  /** Global regex whose every match is replaced with `replacement`. */
  readonly pattern: RegExp;
  readonly replacement: string;
  /**
   * Regexes that match a run reaching the end of a buffer which can still grow
   * into a `pattern` match. Group 1, when present, is leading context that is
   * safe to emit before the held run starts.
   */
  readonly tails: readonly RegExp[];
}

/**
 * Turns a quantified atom into the shape that matches the same run while it is
 * still arriving at the end of a buffer: `+`, `{n}` and `{n,}` become `*`.
 */
function openEnded(atom: string): string {
  return atom.replace(/(?:\{\d+,?\}|\+)$/, "*");
}

function authSchemeRule(scheme: string, token: string): RedactionRule {
  return {
    pattern: new RegExp(`${scheme}\\s+${token}`, "gi"),
    replacement: `${scheme} ${REDACTED}`,
    tails: [
      new RegExp(`(^|[^A-Za-z0-9])${scheme}\\s+${openEnded(token)}$`, "i"),
    ],
  };
}

function keyFamilyLead(family: (typeof KEY_FAMILIES)[number]): string {
  return family.leftBoundary ?? "A-Za-z0-9";
}

function keyFamilyPatternSource(family: (typeof KEY_FAMILIES)[number]): string {
  return `(?<![${keyFamilyLead(family)}])(?:${family.prefixes.join("|")})${family.separator}${family.body}`;
}

export interface SecretKeyPattern {
  /** Safe label for CI logs (never includes a matched value). */
  readonly name: string;
  readonly pattern: RegExp;
}

/**
 * Key-prefix credential patterns derived from `KEY_FAMILIES` for repository
 * secret scanning. Shares `keyFamilyPatternSource` with `keyPrefixRule` so the
 * scanner and redactor cannot drift. Only key material (never header names or
 * prose) is matched here.
 */
export const SECRET_KEY_PATTERNS: readonly SecretKeyPattern[] =
  KEY_FAMILIES.map((family) => ({
    name: `provider-key:${family.prefixes.join("|")}`,
    pattern: new RegExp(keyFamilyPatternSource(family), "g"),
  }));

function keyPrefixRule(): RedactionRule {
  const families = KEY_FAMILIES.map(keyFamilyPatternSource);
  return {
    pattern: new RegExp(`(?:${families.join("|")})`, "g"),
    replacement: REDACTED,
    tails: KEY_FAMILIES.map(
      (family) =>
        new RegExp(
          `(^|[^${keyFamilyLead(family)}])(?:${family.prefixes.join("|")})${family.separator}${openEnded(family.body)}$`,
        ),
    ),
  };
}

interface HeaderLineSpec {
  /** Regex fragments for the header names. */
  readonly names: readonly string[];
  /** Character class body that must precede the name; omit to match it anywhere. */
  readonly lead?: string;
  /** Regex between the name and the value. */
  readonly separator: string;
  /** Scheme words allowed between the separator and the value. */
  readonly schemes?: readonly string[];
  /** Quantified character class for the value. */
  readonly value: string;
}

function headerLineRule(spec: HeaderLineSpec): RedactionRule {
  const names = `(?:${spec.names.join("|")})`;
  const scanLead = spec.lead ? `(?:^|[${spec.lead}])` : "";
  const tailLead = spec.lead ? `(^|[${spec.lead}])` : "";
  const schemeList = spec.schemes?.length ? spec.schemes.join("|") : "";
  const scanSchemes = schemeList ? `(?:(?:${schemeList})\\s+)?` : "";
  const tailSchemes = schemeList ? `(?:(?:${schemeList})\\s*)?` : "";
  return {
    pattern: new RegExp(
      `(${scanLead}${names}\\s*${spec.separator}\\s*${scanSchemes})(${spec.value})`,
      "gi",
    ),
    replacement: `$1${REDACTED}`,
    tails: [
      new RegExp(
        `${tailLead}${names}(?:\\s*${spec.separator}\\s*${tailSchemes}${openEnded(spec.value)})?$`,
        "i",
      ),
    ],
  };
}

function queryParamRule(
  names: readonly string[],
  value: string,
  tailLead: string,
): RedactionRule {
  const alternatives = `(?:${names.join("|")})`;
  return {
    pattern: new RegExp(`(${alternatives}=)(${value})`, "gi"),
    replacement: `$1${REDACTED}`,
    tails: [
      new RegExp(`(^|[${tailLead}])${alternatives}=${openEnded(value)}$`, "i"),
    ],
  };
}

/** A JSON string value: either an escape sequence or any character but quote and backslash. */
const JSON_STRING_VALUE = String.raw`(?:\\.|[^"\\])*`;

function jsonStringFieldRule(names: readonly string[]): RedactionRule {
  const alternatives = names.join("|");
  return {
    pattern: new RegExp(
      `("(?:${alternatives})"\\s*:\\s*")(${JSON_STRING_VALUE})(")`,
      "gi",
    ),
    replacement: `$1${REDACTED}$3`,
    tails: [
      new RegExp(
        `(^|[{,\\s])"(?:${alternatives})"\\s*:\\s*"${JSON_STRING_VALUE}$`,
        "i",
      ),
    ],
  };
}

/**
 * Every rule, in the order they are applied. Ordered so a rule never consumes
 * text a later rule needs: schemes and key prefixes first, then the shaped
 * `name: value` and `name=value` forms, then free-form URLs.
 */
const REDACTION_RULES: readonly RedactionRule[] = [
  ...AUTH_SCHEMES.map(({ scheme, token }) => authSchemeRule(scheme, token)),
  keyPrefixRule(),
  headerLineRule({
    names: KUBIK_CREDENTIAL_HEADER_NAMES,
    separator: "[:=]",
    value: String.raw`[^\s,;"'}]+`,
  }),
  headerLineRule({
    names: ["ASCII_TOKEN"],
    // Shell exports and `env` dumps quote the value: `ASCII_TOKEN="..."`.
    separator: String.raw`[:=]\s*["']?`,
    value: String.raw`[^\s,;"'}]+`,
  }),
  {
    pattern:
      /(https:\/\/box-node-[a-z0-9]+\.on\.boat\.dev\/file-transfer\?)[^\s"'<>]+/gi,
    replacement: `$1${REDACTED}`,
    tails: [
      /https:\/\/box-node-[a-z0-9]+\.on\.boat\.dev\/file-transfer\?[^\s"'<>]*$/i,
    ],
  },
  headerLineRule({
    names: THIRD_PARTY_AUTH_HEADER_NAMES,
    lead: String.raw`\s'"({,;`,
    separator: ":",
    schemes: THIRD_PARTY_AUTH_SCHEMES,
    value: "[^\\s,'\"`};)]+",
  }),
  headerLineRule({
    names: COOKIE_HEADER_NAMES,
    lead: String.raw`\s'"({,`,
    separator: ":",
    value: String.raw`[^'"\r\n}]+`,
  }),
  queryParamRule(
    PREVIEW_TOKEN_PARAM_NAMES,
    String.raw`[^&#\s"']+`,
    "^A-Za-z0-9_",
  ),
  {
    pattern: new RegExp(
      String.raw`(\b\d+-)[A-Za-z0-9_-]{8,}(\.(?:${PREVIEW_HOST_SUFFIXES.join("|")})\b)`,
      "gi",
    ),
    replacement: `$1${REDACTED}$2`,
    // The preview host label is capped at 63 chars (RFC 1035) so a long
    // DNS-shaped plain text run cannot pin the whole buffer in the holdback.
    tails: [
      /(^|[^0-9A-Za-z])\d+-[A-Za-z0-9_-]{1,63}(?:\.[A-Za-z0-9.-]{0,40})$/,
      /(^|[^0-9A-Za-z])\d+-[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]{1,40}){1,4}$/,
    ],
  },
  jsonStringFieldRule(SENSITIVE_FIELD_NAMES),
  {
    // The observed link token falls outside base64url, so take any host character.
    pattern: /\bp\d+-[^\s"'<>./\\:@?#]+\.apps\.smolmachines\.com\b/gi,
    replacement: REDACTED,
    tails: [
      /(^|[^A-Za-z0-9])p\d{0,5}(?:-[^\s"'<>./\\:@?#]{0,63}(?:\.[A-Za-z0-9.]*)?)?$/i,
    ],
  },
  queryParamRule(SENSITIVE_PARAM_NAMES, String.raw`[^&\s"']+`, "^A-Za-z0-9"),
  {
    pattern:
      /((?:^|\s)(?:-u(?:\s+|=)?|--user(?:\s+|=))['"]?[A-Za-z0-9._][^:\s'"]*:)([^\s'"]+)/g,
    replacement: `$1${REDACTED}`,
    tails: [
      /(^|\s)(?:-u(?:\s+|=)?|--user(?:\s+|=))(?:['"]?[A-Za-z0-9._][^:\s'"]*(?::[^\s'"]*)?)?$/,
    ],
  },
  {
    pattern: /(https?:\/\/[^/\s:@'"]+:)([^@\s/'"]+)(@)/gi,
    replacement: `$1${REDACTED}$3`,
    tails: [/(https?:\/\/[^/\s:@'"]*(?::[^@\s/'"]*)?)$/i],
  },
];

/** Exact-match, case-insensitive test for the credential field and header names. */
const CREDENTIAL_FIELD_PATTERN = new RegExp(
  `^(?:${SENSITIVE_FIELD_NAMES.join("|")})$`,
  "i",
);

/** Loose test for property names that merely look secret-bearing. */
const SENSITIVE_KEY_FRAGMENT_PATTERN = new RegExp(
  SENSITIVE_KEY_FRAGMENTS.join("|"),
  "i",
);

/**
 * Reports whether a property name could hold a secret, using the strictest
 * rule Kubik applies anywhere: it is a credential field name (`vercelToken`,
 * `X-Kubik-Sprites-Key`) or it contains a secret-bearing fragment (`password`,
 * `cookie`, `credential`, `byok`, `spritesToken`). Telemetry scrubbers use this
 * because redacting too much of an event is always safe.
 */
export function isSensitiveKey(key: string): boolean {
  return (
    SENSITIVE_KEY_FRAGMENT_PATTERN.test(key) ||
    CREDENTIAL_FIELD_PATTERN.test(key)
  );
}

const utf8Encoder = new TextEncoder();

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64FromBytes(bytes: Uint8Array): string {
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
      BASE64_ALPHABET[(chunk >>> 12) & 63];
  } else if (remainder === 2) {
    const chunk = (bytes[index] << 16) | (bytes[index + 1] << 8);
    out +=
      BASE64_ALPHABET[(chunk >>> 18) & 63] +
      BASE64_ALPHABET[(chunk >>> 12) & 63] +
      BASE64_ALPHABET[(chunk >>> 6) & 63];
  }
  return out;
}

/**
 * Base64 cores of `secret` for byte alignments 0, 1 and 2, so an encoded secret
 * is still matchable inside a larger encoded payload. Chars that mix payload
 * bytes outside the secret are dropped from both edges.
 */
function base64CoreVariants(secret: string): string[] {
  const secretBytes = utf8Encoder.encode(secret);
  const cores: string[] = [];
  for (let offset = 0; offset < 3; offset += 1) {
    const padded = new Uint8Array(offset + secretBytes.length);
    padded.set(secretBytes, offset);
    const encoded = base64FromBytes(padded);
    const start = Math.ceil((8 * offset) / 6);
    const end = Math.floor((8 * (offset + secretBytes.length)) / 6);
    const core = encoded.slice(start, Math.min(end, encoded.length));
    if (core.length >= MIN_DERIVED_VARIANT_CHARS) {
      cores.push(core);
    }
  }
  return cores;
}

function encodeUriComponentSafe(value: string): string {
  try {
    return encodeURIComponent(value);
  } catch {
    return value;
  }
}

/**
 * Every spelling of the caller-supplied secrets that text may carry: the
 * trimmed value itself plus, when long enough to be specific, its URI-encoded,
 * JSON-escaped and base64 forms. Longest first, so a longer secret is never
 * cut in half by replacing a shorter one inside it.
 */
function deriveSecretVariants(
  extraSecrets: readonly string[] | undefined,
): string[] {
  if (!extraSecrets || extraSecrets.length === 0) {
    return [];
  }
  const variants = new Set<string>();
  for (const raw of extraSecrets) {
    if (typeof raw !== "string") {
      continue;
    }
    const trimmed = raw.trim();
    if (trimmed.length < MIN_SECRET_CHARS) {
      continue;
    }
    variants.add(trimmed);
    if (trimmed.length < MIN_DERIVED_VARIANT_CHARS) {
      continue;
    }
    variants.add(encodeUriComponentSafe(trimmed));
    variants.add(JSON.stringify(trimmed).slice(1, -1));
    for (const core of base64CoreVariants(trimmed)) {
      variants.add(core);
    }
  }
  return [...variants]
    .filter((variant) => variant.length >= MIN_SECRET_CHARS)
    .sort((a, b) => b.length - a.length);
}

function applyRedactionRules(text: string): string {
  let scrubbed = text;
  for (const rule of REDACTION_RULES) {
    scrubbed = scrubbed.replace(rule.pattern, rule.replacement);
  }
  return scrubbed;
}

interface Scrubber {
  /** Caller-supplied secret spellings, longest first. */
  readonly variants: readonly string[];
  /** Scrubs one piece of text with the explicit secrets and then every rule. */
  readonly redact: (text: string) => string;
}

function createScrubber(extraSecrets?: readonly string[]): Scrubber {
  const variants = deriveSecretVariants(extraSecrets);
  return {
    variants,
    redact(text) {
      let scrubbed = text;
      for (const secret of variants) {
        if (scrubbed.includes(secret)) {
          scrubbed = scrubbed.split(secret).join(REDACTED);
        }
      }
      return applyRedactionRules(scrubbed);
    },
  };
}

/**
 * Redacts API keys, Bearer and Fly tokens, credential headers, fields and
 * query parameters, signed preview hosts, and the caller-supplied secret values
 * from a complete piece of text.
 *
 * `extraSecrets` holds exact values to scrub as well, such as the credentials
 * of the request being reported. Values shorter than four characters are
 * ignored because they would match ordinary words.
 */
export function redactSensitiveText(
  value: string,
  extraSecrets?: readonly string[],
): string {
  return createScrubber(extraSecrets).redact(value);
}

/**
 * Recursively clones a value and redacts secrets inside every string, array
 * and plain object, replacing the value of each credential field (`apiKey`,
 * `vercelTeamId`, `x-kubik-sprites-key`) with the redaction marker.
 *
 * Only the credential field names count here, not every name `isSensitiveKey`
 * accepts: API output has to keep flags and name lists such as `isByok` and
 * `secretNames` readable. Null, undefined and empty-string values are left
 * alone because they hold no secret.
 */
export function redactDeep<T>(value: T, extraSecrets?: readonly string[]): T {
  return redactDeepValue(value, createScrubber(extraSecrets).redact) as T;
}

function redactDeepValue(
  value: unknown,
  redact: (text: string) => string,
): unknown {
  if (typeof value === "string") {
    return redact(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactDeepValue(item, redact));
  }
  if (value !== null && typeof value === "object") {
    const proto = Object.getPrototypeOf(value) as object | null;
    if (proto === Object.prototype || proto === null) {
      const out: Record<string, unknown> = {};
      for (const [key, entry] of Object.entries(value)) {
        out[key] =
          CREDENTIAL_FIELD_PATTERN.test(key) &&
          entry !== null &&
          entry !== undefined &&
          entry !== ""
            ? REDACTED
            : redactDeepValue(entry, redact);
      }
      return out;
    }
  }
  return value;
}

/*
 * Cross-chunk redactor for Provider output streams.
 *
 * Provider stdout and stderr arrive in arbitrary slices, so a credential can
 * straddle two `push()` calls or be broken up by terminal escape codes. The
 * redactor holds back a bounded, unambiguous suffix across calls, strips ANSI
 * escapes statefully, and scrubs with the same rules as `redactSensitiveText`.
 */

/**
 * Regexes only the stream redactor needs. They are built on first use rather
 * than at import, so a bundle that only scrubs complete strings, such as the
 * browser console, never compiles them.
 */
interface StreamPatterns {
  /**
   * Private copies of every rule pattern, rescanned against the holdback so no
   * match is ever cut in half. Copies because `matchAll` and `test` advance
   * `lastIndex`, which the shared rules must never carry between uses.
   */
  readonly scan: readonly RegExp[];
  /** Runs that reach the end of the buffer and can still grow into a match. */
  readonly tails: readonly RegExp[];
}

let streamPatterns: StreamPatterns | undefined;

function getStreamPatterns(): StreamPatterns {
  streamPatterns ??= {
    scan: REDACTION_RULES.map(
      (rule) => new RegExp(rule.pattern.source, rule.pattern.flags),
    ),
    tails: REDACTION_RULES.flatMap((rule) => rule.tails),
  };
  return streamPatterns;
}

const ANSI_SEQUENCE_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/][ -/]*[0-~]|\x1b[@-Z\\^-_0-9<=>]/g;

const ANSI_SEQUENCE_AT_PATTERN = new RegExp(ANSI_SEQUENCE_PATTERN.source, "y");

/** Enough trailing context for every bounded pattern, including preview hostnames. */
const PATTERN_LOOKAHEAD_CHARS = 160;

/** Longest unterminated escape sequence carried into the next chunk. */
const MAX_ANSI_CARRY_CHARS = 1024;

/** Bound on repeated holdback extension so a pathological buffer cannot loop. */
const MAX_CUT_PASSES = 8;

/** Default ceiling for text held between chunks (64 KiB). */
export const DEFAULT_STREAM_REDACTOR_MAX_HOLDBACK_BYTES = 65_536;

/**
 * Characters that can still belong to a token run left unterminated by a
 * fail-closed reset, so text arriving after the reset cannot leak the rest of
 * that run verbatim.
 */
const TOKEN_CONTINUATION_CHARS =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~+/=-";

export interface StreamRedactorOptions {
  /** Caller-supplied secret values to scrub in addition to the Kubik patterns. */
  extraSecrets?: readonly string[];
  /** Ceiling for held text, measured in UTF-8 bytes; exceeding it fails closed. */
  maxHoldbackBytes?: number;
  /** Strip CSI, OSC, and short ESC sequences, including across chunk boundaries. */
  stripAnsi?: boolean;
}

export interface StreamRedactor {
  /** Scrubs an incoming chunk and returns the part that is safe to emit now. */
  push(chunk: string): string;
  /** Scrubs and releases everything still held back, then resets the state. */
  flush(): string;
}

function utf8ByteLength(text: string): number {
  return utf8Encoder.encode(text).length;
}

/**
 * Splits a trailing unterminated escape sequence off `text`. The head still
 * carries complete sequences, so callers can strip them without touching the
 * carried stub.
 */
function splitTrailingAnsiStub(text: string): { head: string; stub: string } {
  let index = text.indexOf("\x1b");
  while (index >= 0) {
    ANSI_SEQUENCE_AT_PATTERN.lastIndex = index;
    const complete = ANSI_SEQUENCE_AT_PATTERN.exec(text);
    if (!complete) {
      const stub = text.slice(index);
      if (stub.length > MAX_ANSI_CARRY_CHARS) {
        return { head: text, stub: "" };
      }
      return { head: text.slice(0, index), stub };
    }
    index = text.indexOf("\x1b", index + complete[0].length);
  }
  return { head: text, stub: "" };
}

/** Removes ANSI CSI, OSC, and short ESC sequences, including a trailing partial one. */
export function stripAnsiSequences(text: string): string {
  if (!text.includes("\x1b")) {
    return text;
  }
  return splitTrailingAnsiStub(text).head.replace(ANSI_SEQUENCE_PATTERN, "");
}

function avoidSplitSurrogatePair(text: string, cut: number): number {
  if (cut <= 0 || cut >= text.length) {
    return cut;
  }
  const before = text.charCodeAt(cut - 1);
  const after = text.charCodeAt(cut);
  const splitsPair =
    before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
  return splitsPair ? cut - 1 : cut;
}

/**
 * Length of the longest proper prefix of `variant` that ends exactly at `end`.
 * A variant sitting entirely before `end` is handled by the occurrence scan, so
 * the result is capped at `variant.length - 1`.
 */
function variantPrefixLengthEndingAt(
  text: string,
  end: number,
  variant: string,
): number {
  const limit = Math.min(variant.length - 1, end);
  for (let length = limit; length >= 1; length -= 1) {
    let matched = true;
    const start = end - length;
    for (let offset = 0; offset < length; offset += 1) {
      if (text.charCodeAt(start + offset) !== variant.charCodeAt(offset)) {
        matched = false;
        break;
      }
    }
    if (matched) {
      return length;
    }
  }
  return 0;
}

/**
 * Pulls `cut` back so no explicit secret variant is split by it: neither a
 * variant occurrence that spans `cut`, nor a proper variant prefix that ends at
 * `cut` and could still be completed by a later chunk.
 */
function pullCutBeforeSecretVariants(
  buffer: string,
  cut: number,
  variants: readonly string[],
): number {
  let next = cut;
  for (const variant of variants) {
    // An occurrence can only span `cut` if it starts within one variant length of it.
    let index = buffer.indexOf(variant, Math.max(0, next - variant.length + 1));
    while (index >= 0 && index < next) {
      if (index + variant.length > next) {
        next = index;
      }
      index = buffer.indexOf(variant, index + 1);
    }
    const prefixLength = variantPrefixLengthEndingAt(buffer, next, variant);
    if (prefixLength > 0) {
      next -= prefixLength;
    }
  }
  return Math.max(next, 0);
}

/** Pulls `cut` back so it never lands inside a match or inside a still-growing run. */
function pullCutBeforeMatch(
  buffer: string,
  cut: number,
  variants: readonly string[],
): number {
  let next = cut;
  const { scan, tails } = getStreamPatterns();
  for (const pattern of scan) {
    for (const match of buffer.matchAll(pattern)) {
      const start = match.index ?? 0;
      if (start >= next) {
        break;
      }
      if (start + match[0].length > next) {
        next = start;
        break;
      }
    }
  }
  for (const pattern of tails) {
    const match = pattern.exec(buffer);
    if (!match) {
      continue;
    }
    const start = (match.index ?? 0) + (match[1] ?? "").length;
    if (start < next) {
      next = start;
    }
  }
  if (variants.length > 0) {
    next = pullCutBeforeSecretVariants(buffer, next, variants);
  }
  return Math.max(next, 0);
}

function resolveEmitCut(
  buffer: string,
  holdbackChars: number,
  variants: readonly string[],
): number {
  let cut = buffer.length - holdbackChars;
  if (cut <= 0) {
    return 0;
  }
  for (let pass = 0; pass < MAX_CUT_PASSES; pass += 1) {
    const pulled = pullCutBeforeMatch(buffer, cut, variants);
    if (pulled === cut) {
      break;
    }
    cut = pulled;
  }
  return avoidSplitSurrogatePair(buffer, cut);
}

/** Reports whether `buffer` ends inside a run that can still grow into a match. */
function hasActiveTail(buffer: string): boolean {
  for (const pattern of getStreamPatterns().tails) {
    if (pattern.test(buffer)) {
      return true;
    }
  }
  return false;
}

/**
 * Reports whether `buffer` ends with a non-empty proper prefix of any explicit
 * secret variant, meaning the next chunk could carry the rest of that secret
 * after a fail-closed reset.
 */
function hasSecretPrefixTail(
  buffer: string,
  variants: readonly string[],
): boolean {
  const end = buffer.length;
  for (const variant of variants) {
    if (variantPrefixLengthEndingAt(buffer, end, variant) > 0) {
      return true;
    }
  }
  return false;
}

/** Reports whether `text` still carries any secret the redactor would scrub. */
function containsSecretMatch(
  text: string,
  variants: readonly string[],
): boolean {
  for (const variant of variants) {
    if (text.includes(variant)) {
      return true;
    }
  }
  for (const pattern of getStreamPatterns().scan) {
    pattern.lastIndex = 0;
    const matched = pattern.test(text);
    pattern.lastIndex = 0;
    if (matched) {
      return true;
    }
  }
  return false;
}

/**
 * Redacts one complete text in a single pass, with no emit cut, so no secret
 * can be split by a buffer boundary.
 *
 * Text with no detectable secret in either its raw or ANSI-stripped form is
 * returned unchanged, which keeps ordinary ANSI colours intact. Text that does
 * carry a secret (including inside OSC/ESC payloads) is scrubbed after escapes
 * are stripped.
 */
export function redactStreamText(
  text: string,
  options: StreamRedactorOptions = {},
): string {
  if (text.length === 0) {
    return "";
  }
  const { variants, redact } = createScrubber(options.extraSecrets);
  const scanned = options.stripAnsi === false ? text : stripAnsiSequences(text);
  const hasSecret =
    containsSecretMatch(scanned, variants) ||
    (scanned !== text && containsSecretMatch(text, variants));
  if (!hasSecret) {
    return text;
  }
  return redact(scanned);
}

/**
 * Creates a stateful redactor for one output stream.
 *
 * `push()` returns the prefix that can no longer be part of a secret, and
 * `flush()` releases the tail. Concatenating every return value reproduces the
 * input exactly when it carries no secrets, modulo stripped ANSI escapes.
 */
export function createStreamRedactor(
  options: StreamRedactorOptions = {},
): StreamRedactor {
  const stripAnsi = options.stripAnsi !== false;
  const requestedCap = options.maxHoldbackBytes;
  const maxHoldbackBytes =
    typeof requestedCap === "number" && Number.isFinite(requestedCap)
      ? Math.max(1, Math.floor(requestedCap))
      : DEFAULT_STREAM_REDACTOR_MAX_HOLDBACK_BYTES;
  const { variants, redact } = createScrubber(options.extraSecrets);
  const longestVariantChars = variants.reduce(
    (longest, variant) => Math.max(longest, variant.length),
    0,
  );
  const holdbackChars = Math.max(
    longestVariantChars,
    Math.min(
      Math.max(longestVariantChars + 8, PATTERN_LOOKAHEAD_CHARS),
      maxHoldbackBytes,
    ),
  );
  const suppressionChars = new Set(Array.from(TOKEN_CONTINUATION_CHARS));
  for (const variant of variants) {
    for (const ch of variant) {
      if (!/\s/.test(ch)) {
        suppressionChars.add(ch);
      }
    }
  }

  let pending = "";
  let ansiCarry = "";
  let suppressingActiveToken = false;

  return {
    push(chunk: string): string {
      if (chunk.length === 0) {
        return "";
      }

      let text = chunk;
      if (stripAnsi) {
        const split = splitTrailingAnsiStub(ansiCarry + chunk);
        ansiCarry = split.stub;
        text = split.head.replace(ANSI_SEQUENCE_PATTERN, "");
      }

      if (suppressingActiveToken) {
        let resumed = 0;
        while (resumed < text.length && suppressionChars.has(text[resumed])) {
          resumed += 1;
        }
        if (resumed >= text.length) {
          return "";
        }
        suppressingActiveToken = false;
        text = text.slice(resumed);
      }

      const buffer = pending + text;
      if (buffer.length === 0) {
        return "";
      }

      const cut = resolveEmitCut(buffer, holdbackChars, variants);
      const held = buffer.slice(cut);
      if (utf8ByteLength(held) > maxHoldbackBytes) {
        // Fail closed: the held run may be a secret in progress, so it is replaced
        // by the marker instead of being emitted raw. A run that can still grow
        // (a token shape or an explicit secret prefix reaching the end of the
        // buffer) stays suppressed until a delimiter arrives, so its remaining
        // tail can never arrive verbatim in a later chunk.
        const suppress =
          hasActiveTail(buffer) || hasSecretPrefixTail(buffer, variants);
        pending = "";
        suppressingActiveToken = suppress;
        return redact(buffer.slice(0, cut)) + REDACTED;
      }

      pending = held;
      return cut === 0 ? "" : redact(buffer.slice(0, cut));
    },

    flush(): string {
      const rest = pending;
      pending = "";
      ansiCarry = "";
      suppressingActiveToken = false;
      return rest.length === 0 ? "" : redact(rest);
    },
  };
}
