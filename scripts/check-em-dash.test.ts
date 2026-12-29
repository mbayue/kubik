// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import {
  EM_DASH,
  EM_DASH_EXCLUDED_PATHS,
  collectEmDashFiles,
  formatEmDashFindings,
  isInEmDashScope,
  scanTextForEmDashes,
  scanRepoFilesForEmDashes,
} from "./check-em-dash.ts";

describe("check-em-dash", () => {
  it("finds em dashes with line numbers and ignores hyphens and en dashes", () => {
    const clean = "Use a hyphen - or en dash \u2013 for ranges.";
    expect(scanTextForEmDashes("docs/guide.md", clean)).toEqual([]);

    const dirty = `first line\nsecond ${EM_DASH} line ${EM_DASH}\n`;
    const findings = scanTextForEmDashes("src/lib/docs/guide.ts", dirty);
    expect(findings).toEqual([
      { file: "src/lib/docs/guide.ts", line: 2, count: 2 },
    ]);
    expect(formatEmDashFindings(findings)).toBe(
      "src/lib/docs/guide.ts:2 em dash",
    );
  });

  it("covers docs, src/lib/docs, README and generated public docs", () => {
    for (const file of [
      "README.md",
      "src/components/example.tsx",
      "workers/mcp/src/index.ts",
      "packages/mcp/src/index.ts",
      "packages/sdk/CHANGELOG.md",
      "packages/mcp/package.json",
      "scripts/generate-agent-docs.ts",
      "README.md",
      "packages/mcp/CHANGELOG.md",
    ]) {
      expect(isInEmDashScope(file), file).toBe(true);
      expect(scanRepoFilesForEmDashes([[file, `bad ${EM_DASH}`]])).toHaveLength(
        1,
      );
    }
    expect(isInEmDashScope("docs/research/untracked-example.txt")).toBe(false);
  });

  it("collects untracked in-scope files and skips ignored files", () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "kubik-em-dash-"));
    try {
      execFileSync("git", ["init", "-q"], { cwd: temp });
      fs.mkdirSync(path.join(temp, "src"));
      fs.writeFileSync(path.join(temp, "src", "new.ts"), `bad ${EM_DASH}`);
      fs.writeFileSync(path.join(temp, ".gitignore"), "ignored.ts\n");
      fs.writeFileSync(path.join(temp, "ignored.ts"), `bad ${EM_DASH}`);
      const files = collectEmDashFiles(temp);
      expect(files.has("src/new.ts")).toBe(true);
      expect(files.has("ignored.ts")).toBe(false);
      expect(scanRepoFilesForEmDashes(files)).toEqual([
        { file: "src/new.ts", line: 1, count: 1 },
      ]);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("supports an explicit path exclusion list with reasons", () => {
    const excluded = { "src/quoted-copy.ts": "verbatim external quotation" };
    expect(
      scanRepoFilesForEmDashes(
        [["src/quoted-copy.ts", `quoted ${EM_DASH} text`]],
        { excludedPaths: excluded },
      ),
    ).toEqual([]);
    expect(
      scanRepoFilesForEmDashes([["src/quoted-copy.ts", `quoted ${EM_DASH}`]]),
    ).toHaveLength(1);
  });

  it("fails on deliberately bad temporary input via injected file maps", () => {
    const findings = scanRepoFilesForEmDashes([
      ["README.md", "clean"],
      ["src/bad.ts", `bad ${EM_DASH}`],
    ]);
    expect(findings).toEqual([{ file: "src/bad.ts", line: 1, count: 1 }]);
  });

  it("passes on the current cached and untracked tree and keeps exclusions documented", () => {
    const files = collectEmDashFiles(process.cwd());
    expect(files.size).toBeGreaterThan(0);
    expect(formatEmDashFindings(scanRepoFilesForEmDashes(files))).toBe("");

    for (const [file, reason] of Object.entries(EM_DASH_EXCLUDED_PATHS)) {
      expect(isInEmDashScope(file), file).toBe(true);
      expect(reason.trim().length, file).toBeGreaterThan(0);
    }
  });
});
