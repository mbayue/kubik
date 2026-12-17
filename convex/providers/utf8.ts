const utf8Decoder = new TextDecoder("utf-8", { fatal: false });

/**
 * Computes the length of a trailing incomplete multi-byte UTF-8 sequence (0..3 bytes).
 */
export function trailingIncompleteUtf8Bytes(bytes: Uint8Array): number {
  const len = bytes.length;
  if (len === 0) return 0;

  // Walk backwards at most 3 continuation bytes (10xxxxxx = 0x80..0xBF)
  let contCount = 0;
  while (contCount < 3 && contCount < len) {
    const b = bytes[len - 1 - contCount];
    if ((b & 0xc0) === 0x80) {
      contCount += 1;
    } else {
      break;
    }
  }

  // Trailing byte itself is the start of a multi-byte character if contCount === 0
  if (contCount === len) {
    // Only continuation bytes in the buffer (unlikely unless corrupt/tiny read); keep whole
    return 0;
  }

  const leadIndex = len - 1 - contCount;
  const lead = bytes[leadIndex];

  let expectedLength = 1;
  if (lead < 0x80) {
    expectedLength = 1;
  } else if ((lead & 0xe0) === 0xc0) {
    expectedLength = 2;
  } else if ((lead & 0xf0) === 0xe0) {
    expectedLength = 3;
  } else if ((lead & 0xf8) === 0xf0) {
    expectedLength = 4;
  } else {
    // Invalid leading byte; do not stall stream consumption
    return 0;
  }

  const available = contCount + 1;
  if (available < expectedLength) {
    return available;
  }
  return 0;
}

/**
 * Decodes `bytes` as UTF-8 while holding back any trailing split multi-byte rune
 * unless `isFinal` is true. Returns `consumedBytes` so callers advance byte offsets accurately.
 */
export function decodeUtf8BoundarySafe(
  bytes: Uint8Array,
  isFinal = false,
): { text: string; consumedBytes: number } {
  if (bytes.length === 0) {
    return { text: "", consumedBytes: 0 };
  }

  const holdBack = isFinal ? 0 : trailingIncompleteUtf8Bytes(bytes);
  const consumedBytes = bytes.length - holdBack;
  if (consumedBytes <= 0) {
    return { text: "", consumedBytes: 0 };
  }

  const slice =
    consumedBytes === bytes.length ? bytes : bytes.subarray(0, consumedBytes);
  return {
    text: utf8Decoder.decode(slice),
    consumedBytes,
  };
}

export function uint8ArrayToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes).toString("base64");
  }
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const sub = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...sub);
  }
  return globalThis.btoa(binary);
}

export function base64ToUint8Array(base64: string): Uint8Array {
  const cleaned = base64.replace(/\s+/g, "");
  if (!cleaned) return new Uint8Array(0);
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(cleaned, "base64"));
  }
  const binary = globalThis.atob(cleaned);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}
