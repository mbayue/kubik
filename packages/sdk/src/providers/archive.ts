const encoder = new TextEncoder();
const decoder = new TextDecoder();

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function assertSafeSandboxPath(rawPath: string): string {
  const trimmed = rawPath.trim().replace(/\\/g, "/");
  if (!trimmed || trimmed.includes("\0")) {
    throw new Error("Invalid sandbox path");
  }
  const parts = trimmed
    .split("/")
    .filter((part) => part.length > 0 && part !== ".");
  for (const part of parts) {
    if (part === "..") {
      throw new Error(`Path traversal is not permitted: ${rawPath}`);
    }
  }
  return `/${parts.join("/")}`;
}

export function normalizeArchiveEntryPath(rawPath: string): string {
  const normalized = rawPath.trim().replace(/\\/g, "/");
  if (!normalized || normalized.includes("\0")) {
    throw new Error("Invalid archive entry path");
  }
  if (normalized.startsWith("/")) {
    throw new Error(`Absolute archive entry path is not permitted: ${rawPath}`);
  }
  const parts = normalized
    .split("/")
    .filter((part) => part.length > 0 && part !== ".");
  if (parts.length === 0) {
    throw new Error(`Invalid archive entry path: ${rawPath}`);
  }
  for (const part of parts) {
    if (part === "..") {
      throw new Error(`Archive path traversal is not permitted: ${rawPath}`);
    }
  }
  return parts.join("/");
}

function writeAscii(
  target: Uint8Array,
  offset: number,
  length: number,
  text: string,
): void {
  const bytes = encoder.encode(text);
  const count = Math.min(bytes.length, length);
  for (let i = 0; i < count; i++) {
    target[offset + i] = bytes[i];
  }
}

function writeOctal(
  target: Uint8Array,
  offset: number,
  length: number,
  value: number,
): void {
  const digits = Math.max(0, Math.floor(value)).toString(8);
  const padded = digits.padStart(length - 1, "0");
  writeAscii(target, offset, length - 1, padded.slice(-(length - 1)));
  target[offset + length - 1] = 0;
}

function readAscii(source: Uint8Array, offset: number, length: number): string {
  let end = offset;
  const max = Math.min(source.length, offset + length);
  while (end < max && source[end] !== 0) {
    end += 1;
  }
  return decoder.decode(source.subarray(offset, end));
}

async function gzipBytes(bytes: Uint8Array): Promise<Uint8Array> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const stream = new Blob([copy])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  const compressedBuf = await new Response(stream).arrayBuffer();
  return new Uint8Array(compressedBuf);
}

async function gunzipBytes(
  tarGzBytes: Uint8Array,
  maxOutputBytes: number,
): Promise<Uint8Array> {
  const copy = new Uint8Array(tarGzBytes.byteLength);
  copy.set(tarGzBytes);
  const stream = new Blob([copy])
    .stream()
    .pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      total += value.byteLength;
      if (total > maxOutputBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(
          `Decompressed archive exceeds maximum limit (${maxOutputBytes} bytes)`,
        );
      }
      chunks.push(value);
    }
  }

  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.byteLength;
  }
  return out;
}

/** Builds a POSIX ustar `.tar.gz` archive in memory without native dependencies. */
export async function createTarGz(
  entries: ReadonlyArray<{ path: string; bytes: Uint8Array }>,
): Promise<Uint8Array> {
  const blocks: Uint8Array[] = [];

  for (const entry of entries) {
    const relPath = normalizeArchiveEntryPath(entry.path);
    let prefix = "";
    let name = relPath;

    const nameBytes = encoder.encode(relPath);
    if (nameBytes.length > 100) {
      const splitAt = relPath.lastIndexOf("/");
      if (splitAt <= 0) {
        throw new Error(
          `Archive path exceeds ustar filename limit: ${relPath}`,
        );
      }
      prefix = relPath.slice(0, splitAt);
      name = relPath.slice(splitAt + 1);
      if (
        encoder.encode(name).length > 100 ||
        encoder.encode(prefix).length > 155
      ) {
        throw new Error(`Archive path exceeds ustar prefix limit: ${relPath}`);
      }
    }

    const header = new Uint8Array(512);
    writeAscii(header, 0, 100, name);
    writeOctal(header, 100, 8, 0o644);
    writeOctal(header, 108, 8, 0);
    writeOctal(header, 116, 8, 0);
    writeOctal(header, 124, 12, entry.bytes.byteLength);
    writeOctal(header, 136, 12, Math.floor(Date.now() / 1000));
    for (let i = 148; i < 156; i++) {
      header[i] = 0x20;
    }
    header[156] = "0".charCodeAt(0);
    writeAscii(header, 257, 6, "ustar\0");
    writeAscii(header, 263, 2, "00");
    if (prefix) {
      writeAscii(header, 345, 155, prefix);
    }

    let checksum = 0;
    for (let i = 0; i < 512; i++) {
      checksum += header[i];
    }
    const checksumText = checksum.toString(8).padStart(6, "0");
    writeAscii(header, 148, 6, checksumText);
    header[154] = 0;
    header[155] = 0x20;

    blocks.push(header);

    if (entry.bytes.byteLength > 0) {
      const paddedSize = Math.ceil(entry.bytes.byteLength / 512) * 512;
      const bodyBlock = new Uint8Array(paddedSize);
      bodyBlock.set(entry.bytes);
      blocks.push(bodyBlock);
    }
  }

  // Two 512-byte EOF zero blocks
  blocks.push(new Uint8Array(1024));

  const totalLen = blocks.reduce((sum, block) => sum + block.byteLength, 0);
  const tarBytes = new Uint8Array(totalLen);
  let offset = 0;
  for (const block of blocks) {
    tarBytes.set(block, offset);
    offset += block.byteLength;
  }

  return await gzipBytes(tarBytes);
}

/** Extracts regular file entries from a `.tar.gz` buffer with strict size & path traversal guards. */
export async function extractTarGz(
  tarGzBytes: Uint8Array,
  maxTotalBytes: number,
): Promise<Array<{ path: string; bytes: Uint8Array }>> {
  const tar = await gunzipBytes(tarGzBytes, maxTotalBytes);
  const entries: Array<{ path: string; bytes: Uint8Array }> = [];
  let offset = 0;

  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    offset += 512;

    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = readAscii(header, 0, 100);
    const rawPrefix = readAscii(header, 345, 155);
    const sizeOctal = readAscii(header, 124, 12).trim();
    const size = sizeOctal ? Number.parseInt(sizeOctal, 8) : 0;
    if (!Number.isFinite(size) || size < 0 || offset + size > tar.length) {
      throw new Error("Corrupted tar header size");
    }

    const typeFlagByte = header[156];
    const typeFlag =
      typeFlagByte === 0 ? "0" : String.fromCharCode(typeFlagByte);

    const paddedSize = Math.ceil(size / 512) * 512;
    const payload = tar.slice(offset, offset + size);
    offset += paddedSize;

    // Regular files ("0" or NUL) and plain directories ("5") only;
    // reject symlinks ("2"), hardlinks ("1"), PAX/GNU extended headers, and special nodes.
    const joined = rawPrefix ? `${rawPrefix}/${rawName}` : rawName;
    if (typeFlag === "0") {
      const safeRelPath = normalizeArchiveEntryPath(joined);
      entries.push({ path: safeRelPath, bytes: payload });
    } else if (typeFlag === "5") {
      // GNU/BSD `tar -C dir .` emits a root "." / "./" directory entry; allow
      // that root marker while still validating every other directory path.
      const normalizedDir = joined.trim().replace(/\\/g, "/");
      if (normalizedDir !== "." && normalizedDir !== "./") {
        normalizeArchiveEntryPath(joined);
      }
    } else {
      throw new Error(`Unsupported or unsafe tar entry type "${typeFlag}"`);
    }
  }

  return entries;
}
