/**
 * Cross-chunk redactor for Provider output streams.
 *
 * Provider stdout and stderr arrive in arbitrary slices, so a credential can straddle
 * two `push()` calls or be broken up by terminal escape codes. This module holds back
 * a bounded, unambiguous suffix across calls, strips ANSI escapes statefully, and
 * scrubs with the same patterns as `packages/mcp/src/redact.ts`.
 *
 * `redactStreamText` is the single-pass entry point for text that is already complete
 * (a finished `ExecResult`, a stored log line), so no emit cut is needed at all.
 *
 * Zero runtime dependencies: only standard JS and Web APIs (`TextEncoder`), so it runs
 * unchanged in Node, Convex V8, Workers, and browsers.
 */

const SENSITIVE_FIELD_PATTERN =
  /("(?:spritesToken|daytonaApiKey|blaxelApiKey|blaxelWorkspace|instaboxApiKey|boxdApiKey|boxdRegion|luxorApiKey|modalTokenId|modalTokenSecret|modalEnvironment|vercelToken|vercelTeamId|vercelProjectId|ownerSecret|apiKey|authorization|token|secret|mcpAuthToken|bl_preview_token|_modal_connect_token|_token|x-[a-z0-9-]*-preview-token|x-kubik-modal-token-id|x-kubik-modal-token-secret|x-kubik-vercel-token|x-kubik-vercel-team-id|x-kubik-vercel-project-id)"\s*:\s*")((?:\\.|[^"\\])*)(")/gi;

const SENSITIVE_PARAM_PATTERN =
  /((?:api[-_]?key|token|secret|authorization|ownerSecret)=)([^&\s"']+)/gi;

const PREVIEW_TOKEN_HEADER_PATTERN =
  /((?:x-[a-z0-9-]*-preview-token|x-kubik-modal-token-id|x-kubik-modal-token-secret)\s*[:=]\s*)([^\s,;"'}]+)/gi;

const VERCEL_CREDENTIAL_HEADER_PATTERN =
  /((?:x-kubik-vercel-token|x-kubik-vercel-team-id|x-kubik-vercel-project-id)\s*[:=]\s*)([^\s,;"'}]+)/gi;

const SPRITES_CREDENTIAL_HEADER_PATTERN =
  /((?:x-kubik-sprites-key)\s*[:=]\s*)([^\s,;"'}]+)/gi;

const PREVIEW_TOKEN_PARAM_PATTERN =
  /((?:bl_preview_token|_modal_connect_token|_token)=)([^&#\s"']+)/gi;

const PREVIEW_HOST_PATTERN =
  /(\b\d+-)[A-Za-z0-9_-]{8,}(\.(?:daytonaproxy\d+\.net|instabox\.tech)\b)/gi;

const BEARER_PATTERN = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;

/** Fly.io tokens presented with the `FlyV1` scheme. */
const FLY_TOKEN_PATTERN = /FlyV1\s+\S+/gi;

const KEY_PREFIX_PATTERN =
  /(?<![A-Za-z0-9])(?:(?:kbk|dtn|bl|ibk|bxd)_(?!preview_token\b)[A-Za-z0-9._-]{3,}|(?:lx|tk)_[A-Za-z0-9]{20,}|(?:ak|as)-[A-Za-z0-9]{16,}|(?:vcp|vci|vca|vcr|vck)_[A-Za-z0-9_-]{20,}|fm2_[A-Za-z0-9+\u002f=_-]{20,})/g;

/** Marker written in place of every scrubbed secret. */
const REDACTED = "[REDACTED]";

/** Patterns rescanned against the holdback so no match is ever cut in half. */
const MATCH_SCAN_PATTERNS: readonly RegExp[] = [
  BEARER_PATTERN,
  FLY_TOKEN_PATTERN,
  KEY_PREFIX_PATTERN,
  PREVIEW_TOKEN_HEADER_PATTERN,
  VERCEL_CREDENTIAL_HEADER_PATTERN,
  SPRITES_CREDENTIAL_HEADER_PATTERN,
  PREVIEW_TOKEN_PARAM_PATTERN,
  PREVIEW_HOST_PATTERN,
  SENSITIVE_FIELD_PATTERN,
  SENSITIVE_PARAM_PATTERN,
].map((pattern) => new RegExp(pattern.source, pattern.flags));

/**
 * Runs that reach the end of the buffer and can still grow, with the optional
 * one-character context in group 1 so the run start stays outside the emitted prefix.
 * The preview host label is capped at 63 chars (RFC 1035) so a long DNS-shaped plain
 * text run cannot pin the whole buffer inside the holdback window.
 */
const ACTIVE_TAIL_PATTERNS: readonly RegExp[] = [
  /(^|[^A-Za-z0-9])[Bb]earer\s+[A-Za-z0-9._~+/=-]*$/,
  /(^|[^A-Za-z0-9])FlyV1\s+\S*$/,
  /(^|[^A-Za-z0-9])(?:kbk|dtn|bl|ibk|bxd)_(?!preview_token\b)[A-Za-z0-9._-]*$/,
  /(^|[^A-Za-z0-9])(?:(?:lx|tk)_|(?:ak|as)-)[A-Za-z0-9]*$/,
  /(^|[^A-Za-z0-9])(?:vcp|vci|vca|vcr|vck)_[A-Za-z0-9_-]*$/,
  /(^|[^A-Za-z0-9])fm2_[A-Za-z0-9+\u002f=_-]*$/,
  /(^|[^A-Za-z0-9-])(?:x-[a-z0-9-]*-preview-token|x-kubik-modal-token-id|x-kubik-modal-token-secret)(?:\s*[:=]\s*[^\s,;"'}]*)?$/i,
  /(^|[^A-Za-z0-9-])(?:x-kubik-vercel-token|x-kubik-vercel-team-id|x-kubik-vercel-project-id)(?:\s*[:=]\s*[^\s,;"'}]*)?$/i,
  /(^|[^A-Za-z0-9-])(?:x-kubik-sprites-key)(?:\s*[:=]\s*[^\s,;"'}]*)?$/i,
  /(^|[^A-Za-z0-9_])(?:bl_preview_token|_modal_connect_token|_token)=[^&#\s"']*$/,
  /(^|[^0-9A-Za-z])\d+-[A-Za-z0-9_-]{1,63}(?:\.[A-Za-z0-9.-]{0,40})?$/,
  /(^|[^0-9A-Za-z])\d+-[A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]{1,40}){1,4}$/,
  /(^|[{,\s])"(?:spritesToken|daytonaApiKey|blaxelApiKey|blaxelWorkspace|instaboxApiKey|boxdApiKey|boxdRegion|luxorApiKey|modalTokenId|modalTokenSecret|modalEnvironment|vercelToken|vercelTeamId|vercelProjectId|ownerSecret|apiKey|authorization|token|secret|mcpAuthToken|bl_preview_token|_modal_connect_token|_token|x-[a-z0-9-]*-preview-token|x-kubik-modal-token-id|x-kubik-modal-token-secret|x-kubik-vercel-token|x-kubik-vercel-team-id|x-kubik-vercel-project-id)"\s*:\s*"(?:\\.|[^"\\])*$/i,
  /(^|[^A-Za-z0-9])(?:api[-_]?key|token|secret|authorization|ownerSecret)=[^&\s"']*$/i,
];

const ANSI_SEQUENCE_PATTERN =
  // eslint-disable-next-line no-control-regex
  /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[ -/][ -/]*[0-~]|\x1b[@-Z\\^-_0-9<=>]/g;

const ANSI_SEQUENCE_AT_PATTERN = new RegExp(ANSI_SEQUENCE_PATTERN.source, "y");

/** Enough trailing context for every bounded pattern, including preview hostnames. */
const PATTERN_LOOKAHEAD_CHARS = 160;

/** Smallest explicit secret worth scrubbing, identical to the MCP and CLI helpers. */
const MIN_SECRET_CHARS = 4;

/** Shortest derived variant (an encoded secret) that is still specific enough to match. */
const MIN_DERIVED_VARIANT_CHARS = 8;

/** Longest unterminated escape sequence carried into the next chunk. */
const MAX_ANSI_CARRY_CHARS = 1024;

/** Bound on repeated holdback extension so a pathological buffer cannot loop. */
const MAX_CUT_PASSES = 8;

/** Default ceiling for text held between chunks (64 KiB). */
export const DEFAULT_STREAM_REDACTOR_MAX_HOLDBACK_BYTES = 65_536;

/**
 * Characters that can still belong to a token run left unterminated by a fail-closed
 * reset, so text arriving after the reset cannot leak the rest of that run verbatim.
 */
const TOKEN_CONTINUATION_CHARS = new Set(
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789._~+/=-".split(
    "",
  ),
);

const utf8Encoder = new TextEncoder();

const BASE64_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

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
 * Base64 cores of `secret` for byte alignments 0, 1 and 2, so an encoded secret is
 * still matchable inside a larger encoded payload. Chars that mix payload bytes
 * outside the secret are dropped from both edges.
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

/**
 * Splits a trailing unterminated escape sequence off `text`. The head still carries
 * complete sequences, so callers can strip them without touching the carried stub.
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
 * A variant sitting entirely before `end` is handled by the occurrence scan, so the
 * result is capped at `variant.length - 1`.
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
 * Pulls `cut` back so no explicit secret variant is split by it: neither a variant
 * occurrence that spans `cut`, nor a proper variant prefix that ends at `cut` and
 * could still be completed by a later chunk.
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
  for (const pattern of MATCH_SCAN_PATTERNS) {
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
  for (const pattern of ACTIVE_TAIL_PATTERNS) {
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

/** Reports whether `buffer` ends inside a token run that can still grow. */
function hasActiveTokenTail(buffer: string): boolean {
  for (const pattern of ACTIVE_TAIL_PATTERNS) {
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
  for (const pattern of MATCH_SCAN_PATTERNS) {
    pattern.lastIndex = 0;
    const matched = pattern.test(text);
    pattern.lastIndex = 0;
    if (matched) {
      return true;
    }
  }
  return false;
}

function createRedact(variants: readonly string[]): (text: string) => string {
  return (text) => {
    let scrubbed = text;
    for (const secret of variants) {
      if (scrubbed.includes(secret)) {
        scrubbed = scrubbed.split(secret).join(REDACTED);
      }
    }

    scrubbed = scrubbed.replace(BEARER_PATTERN, "Bearer [REDACTED]");
    scrubbed = scrubbed.replace(FLY_TOKEN_PATTERN, "FlyV1 [REDACTED]");
    scrubbed = scrubbed.replace(KEY_PREFIX_PATTERN, REDACTED);
    scrubbed = scrubbed.replace(PREVIEW_TOKEN_HEADER_PATTERN, "$1[REDACTED]");
    scrubbed = scrubbed.replace(
      VERCEL_CREDENTIAL_HEADER_PATTERN,
      "$1[REDACTED]",
    );
    scrubbed = scrubbed.replace(
      SPRITES_CREDENTIAL_HEADER_PATTERN,
      "$1[REDACTED]",
    );
    scrubbed = scrubbed.replace(PREVIEW_TOKEN_PARAM_PATTERN, "$1[REDACTED]");
    scrubbed = scrubbed.replace(PREVIEW_HOST_PATTERN, "$1[REDACTED]$2");
    scrubbed = scrubbed.replace(SENSITIVE_FIELD_PATTERN, "$1[REDACTED]$3");
    scrubbed = scrubbed.replace(SENSITIVE_PARAM_PATTERN, "$1[REDACTED]");

    return scrubbed;
  };
}

/**
 * Redacts one complete text in a single pass, with no emit cut, so no secret can be
 * split by a buffer boundary.
 *
 * Text with no detectable secret in either its raw or ANSI-stripped form is returned
 * unchanged, which keeps ordinary ANSI colours intact. Text that does carry a secret
 * (including inside OSC/ESC payloads) is scrubbed after escapes are stripped.
 */
export function redactStreamText(
  text: string,
  options: StreamRedactorOptions = {},
): string {
  if (text.length === 0) {
    return "";
  }
  const variants = deriveSecretVariants(options.extraSecrets);
  const scanned = options.stripAnsi === false ? text : stripAnsiSequences(text);
  const hasSecret =
    containsSecretMatch(scanned, variants) ||
    (scanned !== text && containsSecretMatch(text, variants));
  if (!hasSecret) {
    return text;
  }
  return createRedact(variants)(scanned);
}

/**
 * Creates a stateful redactor for one output stream.
 *
 * `push()` returns the prefix that can no longer be part of a secret, and `flush()`
 * releases the tail. Concatenating every return value reproduces the input exactly
 * when it carries no secrets, modulo stripped ANSI escapes.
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
  const variants = deriveSecretVariants(options.extraSecrets);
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
  const redact = createRedact(variants);
  let suppressionChars = TOKEN_CONTINUATION_CHARS;
  if (variants.length > 0) {
    const merged = new Set(TOKEN_CONTINUATION_CHARS);
    for (const variant of variants) {
      for (const ch of variant) {
        if (!/\s/.test(ch)) {
          merged.add(ch);
        }
      }
    }
    suppressionChars = merged;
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
        // Fail closed: the held run may be a secret in progress, so it is replaced by
        // the marker instead of being emitted raw. A run that can still grow (a token
        // shape or an explicit secret prefix reaching the end of the buffer) stays
        // suppressed until a delimiter arrives, so its remaining tail can never arrive
        // verbatim in a later chunk.
        const suppress =
          hasActiveTokenTail(buffer) || hasSecretPrefixTail(buffer, variants);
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
