/**
 * Mechanical em-dash check for operator-facing docs and generated public docs.
 *
 * Rule source: DESIGN.md (Copywriting: no em dashes in UI copy or <title>) and
 * src/lib/repoGuardrails.test.ts (zero em dashes in frontend and worker source,
 * MCP source, changelogs, package manifests and the named root files).
 *
 * Scans every cached (tracked, including staged) and untracked non-ignored
 * file that is in scope (em-dash-scope.ts). Ignored files are skipped. If an
 * in-scope file legitimately needs an em dash (for example a verbatim external
 * quotation), add its exact path to EM_DASH_EXCLUDED_PATHS below with a reason.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isInEmDashScope } from "./em-dash-scope.ts";
import { normalizeRelPath } from "./repo-paths.ts";

export const EM_DASH = "\u2014";

/** Exact repo-relative path -> reason a file is exempt from the em-dash ban. */
export const EM_DASH_EXCLUDED_PATHS: Readonly<Record<string, string>> = {
  // Example: "docs/example.md": "verbatim external quotation".
};

export interface EmDashFinding {
  readonly file: string;
  readonly line: number;
  readonly count: number;
}

export interface EmDashScanOptions {
  readonly excludedPaths?: Readonly<Record<string, string>>;
}

export { isInEmDashScope } from "./em-dash-scope.ts";

export function scanTextForEmDashes(
  relFile: string,
  text: string,
): EmDashFinding[] {
  const file = normalizeRelPath(relFile);
  const findings: EmDashFinding[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const count = lines[index].split(EM_DASH).length - 1;
    if (count > 0) findings.push({ file, line: index + 1, count });
  }
  return findings;
}

export function scanRepoFilesForEmDashes(
  files: Iterable<readonly [string, string]>,
  options: EmDashScanOptions = {},
): EmDashFinding[] {
  const excluded = options.excludedPaths ?? EM_DASH_EXCLUDED_PATHS;
  const findings: EmDashFinding[] = [];
  for (const [relFile, text] of files) {
    const file = normalizeRelPath(relFile);
    if (!isInEmDashScope(file)) continue;
    if (Object.hasOwn(excluded, file)) continue;
    findings.push(...scanTextForEmDashes(file, text));
  }
  return findings.sort((a, b) =>
    a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file),
  );
}

export function formatEmDashFindings(
  findings: readonly EmDashFinding[],
): string {
  return findings
    .map((finding) => `${finding.file}:${finding.line} em dash`)
    .join("\n");
}

/** Collects tracked and untracked non-ignored files in scope. */
export function collectEmDashFiles(cwd: string): Map<string, string> {
  const output = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard", "-z"],
    {
      cwd,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const files = new Map<string, string>();
  for (const raw of output.split("\0")) {
    if (!raw) continue;
    const file = normalizeRelPath(raw);
    if (!isInEmDashScope(file)) continue;
    const abs = path.join(cwd, file);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const buffer = fs.readFileSync(abs);
    if (buffer.includes(0)) continue;
    files.set(file, buffer.toString("utf8"));
  }
  return files;
}

export function runEmDashCheck(cwd = process.cwd()): number {
  const files = collectEmDashFiles(cwd);
  const findings = scanRepoFilesForEmDashes(files);
  if (findings.length > 0) {
    console.error(`Em-dash check failed (${findings.length} line(s)):`);
    console.error(formatEmDashFindings(findings));
    console.error(
      "Replace the em dash with punctuation, or add an explicit reason to EM_DASH_EXCLUDED_PATHS in scripts/check-em-dash.ts.",
    );
    return 1;
  }
  console.log(
    `Em-dash check OK: ${files.size} tracked and untracked files checked.`,
  );
  return 0;
}

const isDirectEntry =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  process.exitCode = runEmDashCheck();
}
