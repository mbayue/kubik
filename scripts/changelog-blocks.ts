/** Length cap for one text block under a changelog's `## Unreleased` heading. */
export const MAX_UNRELEASED_BLOCK_CHARS = 400;

/** One unreleased changelog text block: a bullet with its wrapped and nested lines, or a prose paragraph. */
export interface ChangelogBlock {
  /** 1-based line number where the block starts. */
  line: number;
  /** The block content with list markers stripped and wrapped lines joined by one space. */
  text: string;
}

/** An unreleased text block that exceeds the length cap. */
export interface OverlongBlock {
  /** 1-based line number where the block starts. */
  line: number;
  /** Length of the joined block content. */
  length: number;
}

/** Any list marker (`- `, `* ` or `+ `) with its indentation. */
const LIST_MARKER = /^\s*[-*+] /;

/**
 * Text blocks under the `## Unreleased` heading, up to the next `## `
 * heading, so `### Added`-style subsections count as unreleased too.
 * Every block of text is measured: `- `, `* ` and `+ ` bullets at any
 * indentation and prose paragraphs. A nested item belongs to its parent
 * block unless a blank line separates it, and wrapped lines join with one
 * space, so every block is counted whole. Returns null when the changelog
 * has no `## Unreleased` heading, so the caller can fail explicitly instead
 * of silently checking nothing.
 */
export function findUnreleasedBlocks(
  changelog: string,
): ChangelogBlock[] | null {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((line) => /^## Unreleased\b/.test(line));
  if (start === -1) return null;
  const end = lines.findIndex(
    (line, index) => index > start && /^## /.test(line),
  );
  const stop = end === -1 ? lines.length : end;
  const blocks: ChangelogBlock[] = [];
  let i = start + 1;
  while (i < stop) {
    const line = lines[i];
    if (line.trim() === "" || /^#/.test(line)) {
      i += 1;
      continue;
    }
    const blockLine = i + 1;
    const isListBlock = LIST_MARKER.test(line);
    const firstLineText = isListBlock
      ? line.replace(LIST_MARKER, "")
      : line.trim();
    const parts = [firstLineText];
    i += 1;
    while (i < stop) {
      const next = lines[i];
      if (next.trim() === "" || /^#/.test(next)) break;
      // A column-0 list marker starts a sibling bullet, not a continuation.
      if (isListBlock && /^[-*+] /.test(next)) break;
      // A paragraph ends where a list starts.
      if (!isListBlock && LIST_MARKER.test(next)) break;
      parts.push(
        LIST_MARKER.test(next) ? next.replace(LIST_MARKER, "") : next.trim(),
      );
      i += 1;
    }
    blocks.push({ line: blockLine, text: parts.join(" ") });
  }
  return blocks;
}

/**
 * Unreleased text blocks longer than `maxChars`. Returns null when the
 * changelog has no `## Unreleased` heading; the caller must treat that as
 * a failure.
 */
export function findOverlongUnreleasedBlocks(
  changelog: string,
  maxChars: number = MAX_UNRELEASED_BLOCK_CHARS,
): OverlongBlock[] | null {
  const blocks = findUnreleasedBlocks(changelog);
  if (blocks === null) return null;
  return blocks
    .filter((block) => block.text.length > maxChars)
    .map((block) => ({ line: block.line, length: block.text.length }));
}
