// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  findOverlongUnreleasedBullets,
  findUnreleasedBullets,
  MAX_UNRELEASED_BULLET_CHARS,
} from "./changelog-bullets";

function bulletText(length: number): string {
  return "a".repeat(length);
}

describe("findUnreleasedBullets", () => {
  it("collects bullets between the Unreleased heading and the next released section", () => {
    const bullets = findUnreleasedBullets(
      [
        "# Changelog",
        "",
        "## Unreleased",
        "",
        "- First entry.",
        "- Second entry.",
        "",
        "### Added",
        "",
        "- Third entry.",
        "",
        "## 1.0.0 - 2026-01-01",
        "",
        "- Released entry.",
      ].join("\n"),
    );
    expect(bullets?.map((bullet) => bullet.text)).toEqual([
      "First entry.",
      "Second entry.",
      "Third entry.",
    ]);
    expect(bullets?.[0].line).toBe(5);
  });

  it("counts a wrapped multi-line bullet as one whole bullet", () => {
    const bullets = findUnreleasedBullets(
      [
        "## Unreleased",
        "",
        "- first half of the entry",
        "  second half of the entry",
        "- next entry.",
      ].join("\n"),
    );
    expect(bullets).toEqual([
      {
        line: 3,
        text: "first half of the entry second half of the entry",
      },
      { line: 5, text: "next entry." },
    ]);
  });

  it("returns null when the changelog has no Unreleased heading", () => {
    expect(findUnreleasedBullets("# Changelog\n\n## 1.0.0\n")).toBeNull();
  });
});

describe("findOverlongUnreleasedBullets", () => {
  it("flags a 401-character bullet and accepts a 400-character one", () => {
    const changelog = [
      "## Unreleased",
      "",
      `- ${bulletText(MAX_UNRELEASED_BULLET_CHARS + 1)}`,
      `- ${bulletText(MAX_UNRELEASED_BULLET_CHARS)}`,
    ].join("\n");
    expect(findOverlongUnreleasedBullets(changelog)).toEqual([
      { line: 3, length: MAX_UNRELEASED_BULLET_CHARS + 1 },
    ]);
  });

  it("counts a wrapped multi-line bullet whole, not per line", () => {
    const changelog = [
      "## Unreleased",
      "",
      `- ${bulletText(300)}`,
      `  ${bulletText(300)}`,
    ].join("\n");
    expect(findOverlongUnreleasedBullets(changelog)).toEqual([
      { line: 3, length: 601 },
    ]);
  });

  it("ignores released sections even when their bullets are long", () => {
    const changelog = [
      "## Unreleased",
      "",
      "- Short unreleased entry.",
      "",
      "## 1.0.0 - 2026-01-01",
      "",
      `- ${bulletText(MAX_UNRELEASED_BULLET_CHARS + 100)}`,
    ].join("\n");
    expect(findOverlongUnreleasedBullets(changelog)).toEqual([]);
  });

  it("returns null for a missing Unreleased heading so the caller fails explicitly", () => {
    expect(findOverlongUnreleasedBullets("## 1.0.0\n")).toBeNull();
  });
});
