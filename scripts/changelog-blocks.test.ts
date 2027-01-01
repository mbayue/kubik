// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  findOverlongUnreleasedBlocks,
  findUnreleasedBlocks,
  MAX_UNRELEASED_BLOCK_CHARS,
} from "./changelog-blocks";

function blockText(length: number): string {
  return "a".repeat(length);
}

describe("findUnreleasedBlocks", () => {
  it("collects bullets between the Unreleased heading and the next released section", () => {
    const blocks = findUnreleasedBlocks(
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
    expect(blocks?.map((block) => block.text)).toEqual([
      "First entry.",
      "Second entry.",
      "Third entry.",
    ]);
    expect(blocks?.[0].line).toBe(5);
  });

  it("counts a wrapped multi-line bullet as one whole block", () => {
    const blocks = findUnreleasedBlocks(
      [
        "## Unreleased",
        "",
        "- first half of the entry",
        "  second half of the entry",
        "- next entry.",
      ].join("\n"),
    );
    expect(blocks).toEqual([
      {
        line: 3,
        text: "first half of the entry second half of the entry",
      },
      { line: 5, text: "next entry." },
    ]);
  });

  it("measures * and + bullets like - bullets", () => {
    const blocks = findUnreleasedBlocks(
      ["## Unreleased", "", "* Star entry.", "+ Plus entry."].join("\n"),
    );
    expect(blocks?.map((block) => block.text)).toEqual([
      "Star entry.",
      "Plus entry.",
    ]);
  });

  it("counts a nested item after a blank line as its own entry", () => {
    const blocks = findUnreleasedBlocks(
      [
        "## Unreleased",
        "",
        "- Parent entry.",
        "",
        "  - Nested entry after the blank line.",
      ].join("\n"),
    );
    expect(blocks).toEqual([
      { line: 3, text: "Parent entry." },
      { line: 5, text: "Nested entry after the blank line." },
    ]);
  });

  it("counts a nested item without a blank line as part of its parent", () => {
    const blocks = findUnreleasedBlocks(
      [
        "## Unreleased",
        "",
        "- Parent entry.",
        "  - Nested entry without a blank line.",
      ].join("\n"),
    );
    expect(blocks).toEqual([
      {
        line: 3,
        text: "Parent entry. Nested entry without a blank line.",
      },
    ]);
  });

  it("measures prose paragraphs under the heading, wrapped lines whole", () => {
    const blocks = findUnreleasedBlocks(
      [
        "## Unreleased",
        "",
        "A prose paragraph that release notes",
        "wrap across two lines.",
      ].join("\n"),
    );
    expect(blocks).toEqual([
      {
        line: 3,
        text: "A prose paragraph that release notes wrap across two lines.",
      },
    ]);
  });

  it("returns null when the changelog has no Unreleased heading", () => {
    expect(findUnreleasedBlocks("# Changelog\n\n## 1.0.0\n")).toBeNull();
  });
});

describe("findOverlongUnreleasedBlocks", () => {
  it("flags a 401-character bullet and accepts a 400-character one", () => {
    const changelog = [
      "## Unreleased",
      "",
      `- ${blockText(MAX_UNRELEASED_BLOCK_CHARS + 1)}`,
      `- ${blockText(MAX_UNRELEASED_BLOCK_CHARS)}`,
    ].join("\n");
    expect(findOverlongUnreleasedBlocks(changelog)).toEqual([
      { line: 3, length: MAX_UNRELEASED_BLOCK_CHARS + 1 },
    ]);
  });

  it("counts a wrapped multi-line bullet whole, not per line", () => {
    const changelog = [
      "## Unreleased",
      "",
      `- ${blockText(300)}`,
      `  ${blockText(300)}`,
    ].join("\n");
    expect(findOverlongUnreleasedBlocks(changelog)).toEqual([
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
      `- ${blockText(MAX_UNRELEASED_BLOCK_CHARS + 100)}`,
    ].join("\n");
    expect(findOverlongUnreleasedBlocks(changelog)).toEqual([]);
  });

  it("returns null for a missing Unreleased heading so the caller fails explicitly", () => {
    expect(findOverlongUnreleasedBlocks("## 1.0.0\n")).toBeNull();
  });

  it("flags an overlong * or + bullet", () => {
    const changelog = [
      "## Unreleased",
      "",
      `* ${blockText(MAX_UNRELEASED_BLOCK_CHARS + 1)}`,
      `+ ${blockText(MAX_UNRELEASED_BLOCK_CHARS + 2)}`,
    ].join("\n");
    expect(findOverlongUnreleasedBlocks(changelog)).toEqual([
      { line: 3, length: MAX_UNRELEASED_BLOCK_CHARS + 1 },
      { line: 4, length: MAX_UNRELEASED_BLOCK_CHARS + 2 },
    ]);
  });

  it("flags an overlong nested item that a blank line separated", () => {
    const changelog = [
      "## Unreleased",
      "",
      "- Parent entry.",
      "",
      `  - ${blockText(MAX_UNRELEASED_BLOCK_CHARS + 5)}`,
    ].join("\n");
    expect(findOverlongUnreleasedBlocks(changelog)).toEqual([
      { line: 5, length: MAX_UNRELEASED_BLOCK_CHARS + 5 },
    ]);
  });

  it("flags a parent whose unseparated nested lines push it over the cap", () => {
    const changelog = [
      "## Unreleased",
      "",
      `- ${blockText(300)}`,
      `  - ${blockText(300)}`,
    ].join("\n");
    expect(findOverlongUnreleasedBlocks(changelog)).toEqual([
      { line: 3, length: 601 },
    ]);
  });

  it("flags an overlong prose paragraph", () => {
    const changelog = [
      "## Unreleased",
      "",
      blockText(MAX_UNRELEASED_BLOCK_CHARS + 1),
    ].join("\n");
    expect(findOverlongUnreleasedBlocks(changelog)).toEqual([
      { line: 3, length: MAX_UNRELEASED_BLOCK_CHARS + 1 },
    ]);
  });
});
