/** Length cap for one bullet under a changelog's `## Unreleased` heading. */
export const MAX_UNRELEASED_BULLET_CHARS = 400;

/** One unreleased changelog bullet: its wrapped lines counted as a single entry. */
export interface ChangelogBullet {
  /** 1-based line number where the bullet starts. */
  line: number;
  /** The bullet content with the `- ` marker stripped and wrapped lines joined by one space. */
  text: string;
}

/** An unreleased bullet that exceeds the length cap. */
export interface OverlongBullet {
  /** 1-based line number where the bullet starts. */
  line: number;
  /** Length of the joined bullet content. */
  length: number;
}

/**
 * Bullets under the `## Unreleased` heading, up to the next `## ` heading, so
 * `### Added`-style subsections count as unreleased too. A bullet is a `- `
 * line plus its indented continuation lines, joined with one space, so a
 * wrapped bullet is counted whole. Returns null when the changelog has no
 * `## Unreleased` heading, so the caller can fail explicitly instead of
 * silently checking nothing.
 */
export function findUnreleasedBullets(
  changelog: string,
): ChangelogBullet[] | null {
  const lines = changelog.split(/\r?\n/);
  const start = lines.findIndex((line) => /^## Unreleased\b/.test(line));
  if (start === -1) return null;
  const end = lines.findIndex(
    (line, index) => index > start && /^## /.test(line),
  );
  const stop = end === -1 ? lines.length : end;
  const bullets: ChangelogBullet[] = [];
  let i = start + 1;
  while (i < stop) {
    if (!/^- /.test(lines[i])) {
      i += 1;
      continue;
    }
    const parts = [lines[i].replace(/^- /, "")];
    let j = i + 1;
    while (
      j < stop &&
      lines[j].trim() !== "" &&
      !/^- /.test(lines[j]) &&
      !/^#/.test(lines[j])
    ) {
      parts.push(lines[j].trim());
      j += 1;
    }
    bullets.push({ line: i + 1, text: parts.join(" ") });
    i = j;
  }
  return bullets;
}

/**
 * Unreleased bullets longer than `maxChars`. Returns null when the changelog
 * has no `## Unreleased` heading; the caller must treat that as a failure.
 */
export function findOverlongUnreleasedBullets(
  changelog: string,
  maxChars: number = MAX_UNRELEASED_BULLET_CHARS,
): OverlongBullet[] | null {
  const bullets = findUnreleasedBullets(changelog);
  if (bullets === null) return null;
  return bullets
    .filter((bullet) => bullet.text.length > maxChars)
    .map((bullet) => ({ line: bullet.line, length: bullet.text.length }));
}
