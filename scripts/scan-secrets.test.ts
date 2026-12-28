// @vitest-environment node
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { describe, expect, it, vi } from "vitest";
import { redactSensitiveText } from "../packages/sdk/src/redaction.ts";
import {
  ALLOWED_LITERAL_VALUES,
  INLINE_ALLOW_MARKER,
  collectRepoScanFiles,
  formatSecretFindings,
  scanFilesForSecrets,
  scanTextForSecrets,
  secretScanExitCode,
  type ScanSource,
} from "./scan-secrets.ts";

const daytonaKey = () => "dtn_" + "a".repeat(24);
const kubikKey = () => "kbk_" + "b".repeat(24);

const git = (cwd: string, args: readonly string[], input?: string): string =>
  execFileSync("git", [...args], { cwd, encoding: "utf8", input });

function makeRepo(): string {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "kubik-secret-scan-"));
  git(temp, ["init", "-q"]);
  return temp;
}

function commit(cwd: string, message: string): void {
  git(cwd, [
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.invalid",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    message,
  ]);
}

const scannedPaths = (sources: readonly ScanSource[]): Set<string> =>
  new Set(sources.map(([file]) => file));

describe("scan-secrets", () => {
  it("reports file:line and pattern name without the matched value", () => {
    const secret = daytonaKey();
    const text = `const clean = 1;\nexport const leaked = "${secret}";\n`;
    const findings = scanTextForSecrets("src/example.ts", text);

    expect(findings).toHaveLength(1);
    expect(findings[0].file).toBe("src/example.ts");
    expect(findings[0].line).toBe(2);
    expect(findings[0].pattern).toContain("dtn");

    const rendered = formatSecretFindings(findings);
    expect(rendered).toContain(`src/example.ts:2 ${findings[0].pattern}`);
    expect(rendered).not.toContain(secret);
    expect(JSON.stringify(findings)).not.toContain(secret);
    expect(secretScanExitCode(findings)).toBe(1);
    expect(secretScanExitCode([])).toBe(0);
  });

  it("reuses the shared key patterns so every scanned pattern also redacts", () => {
    const probes = [
      daytonaKey(),
      "lx_" + "c".repeat(24),
      "ak-" + "d".repeat(20),
      "vcp_" + "e".repeat(24),
      "fm2_" + "F".repeat(24),
      "boat_" + "g".repeat(45),
      "key-" + "h".repeat(20),
    ];
    for (const key of probes) {
      const findings = scanTextForSecrets("tmp/probe.txt", key);
      expect(findings.length, key.slice(0, 5)).toBeGreaterThan(0);
      expect(redactSensitiveText(key)).not.toContain(key);
    }
  });

  it("supports an inline allow marker on a single line only", () => {
    const text = [
      `const first = "${daytonaKey()}"; // ${INLINE_ALLOW_MARKER}`,
      `const second = "${kubikKey()}";`,
    ].join("\n");
    const findings = scanTextForSecrets("src/example.ts", text);
    expect(findings).toHaveLength(1);
    expect(findings[0].line).toBe(2);
  });

  it("allowlists exact literal placeholders without hiding a different key on the same line", () => {
    const text = "Use kbk_... or kbk_your_api_key, never " + daytonaKey();
    const findings = scanTextForSecrets("README.md", text);
    expect(findings).toHaveLength(1);
    expect(findings[0].pattern).toContain("dtn");

    expect(
      scanTextForSecrets("README.md", kubikKey(), {
        allowedLiteralValues: new Set([kubikKey()]),
      }),
    ).toEqual([]);
    expect(
      scanTextForSecrets("README.md", kubikKey() + "x", {
        allowedLiteralValues: new Set([kubikKey()]),
      }),
    ).toHaveLength(1);
  });

  it("scans former fixture files and reports unrelated key-shaped values", () => {
    const fixturePath = "packages/sdk/src/redaction.test.ts";
    expect(scanTextForSecrets(fixturePath, daytonaKey())).toHaveLength(1);
  });

  it("dedupes repeated findings for the same file, line and pattern", () => {
    const text = `const key = "${daytonaKey()}";`;
    expect(
      scanFilesForSecrets([
        ["a.ts", text],
        ["a.ts", text],
      ]),
    ).toHaveLength(1);
  });

  it("collects untracked non-ignored files", () => {
    const temp = makeRepo();
    try {
      fs.writeFileSync(path.join(temp, "untracked.ts"), "const x = 1;");
      fs.writeFileSync(path.join(temp, ".env.local"), "never read");
      const files = scannedPaths(collectRepoScanFiles(temp));
      expect(files.has("untracked.ts")).toBe(true);
      expect(files.has(".env.local")).toBe(false);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("scans staged index content as well as divergent worktree content", () => {
    const temp = makeRepo();
    try {
      commit(temp, "init");
      const file = path.join(temp, "fixture.test.ts");
      fs.writeFileSync(file, `const key = "${daytonaKey()}";`);
      git(temp, ["add", "fixture.test.ts"]);
      fs.writeFileSync(file, "const clean = true;");
      const findings = scanFilesForSecrets(collectRepoScanFiles(temp));
      expect(findings).toEqual([
        expect.objectContaining({ file: "fixture.test.ts", line: 1 }),
      ]);
      fs.rmSync(file);
      expect(scanFilesForSecrets(collectRepoScanFiles(temp))).toEqual([
        expect.objectContaining({ file: "fixture.test.ts" }),
      ]);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("reports a staged file with identical index and worktree content exactly once, at its real line", () => {
    const temp = makeRepo();
    try {
      commit(temp, "init");
      fs.writeFileSync(
        path.join(temp, "fixture.ts"),
        `const clean = 1;\nconst key = "${daytonaKey()}";\nconst tail = 2;\n`,
      );
      git(temp, ["add", "fixture.ts"]);
      const findings = scanFilesForSecrets(collectRepoScanFiles(temp));
      expect(findings).toEqual([
        expect.objectContaining({ file: "fixture.ts", line: 2 }),
      ]);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("keeps worktree-only findings in a staged file on their own line numbers", () => {
    const temp = makeRepo();
    try {
      commit(temp, "init");
      const file = path.join(temp, "fixture.ts");
      fs.writeFileSync(file, "const clean = 1;\nconst second = 2;\n");
      git(temp, ["add", "fixture.ts"]);
      fs.writeFileSync(
        file,
        `const clean = 1;\nconst second = 2;\nconst key = "${daytonaKey()}";\n`,
      );
      const findings = scanFilesForSecrets(collectRepoScanFiles(temp));
      expect(findings).toEqual([
        expect.objectContaining({ file: "fixture.ts", line: 3 }),
      ]);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("fails closed when a staged blob cannot be read, without falling back to the worktree", () => {
    const temp = makeRepo();
    try {
      commit(temp, "init");
      fs.writeFileSync(
        path.join(temp, "fixture.ts"),
        `const key = "${daytonaKey()}";\n`,
      );
      git(temp, ["add", "fixture.ts"]);
      const blob = git(temp, ["rev-parse", ":fixture.ts"]).trim();
      fs.rmSync(
        path.join(temp, ".git", "objects", blob.slice(0, 2), blob.slice(2)),
      );
      expect(() => collectRepoScanFiles(temp)).toThrow(/fixture\.ts/);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("fails closed when the worktree file is gone and the staged blob is unreadable", () => {
    const temp = makeRepo();
    try {
      commit(temp, "init");
      const file = path.join(temp, "fixture.ts");
      fs.writeFileSync(file, `const key = "${daytonaKey()}";\n`);
      git(temp, ["add", "fixture.ts"]);
      const blob = git(temp, ["rev-parse", ":fixture.ts"]).trim();
      fs.rmSync(
        path.join(temp, ".git", "objects", blob.slice(0, 2), blob.slice(2)),
      );
      fs.rmSync(file);
      expect(() => collectRepoScanFiles(temp)).toThrow(/fixture\.ts/);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("scans a staged text blob even when the worktree copy is binary", () => {
    const temp = makeRepo();
    try {
      commit(temp, "init");
      const file = path.join(temp, "fixture.ts");
      fs.writeFileSync(file, `const key = "${daytonaKey()}";\n`);
      git(temp, ["add", "fixture.ts"]);
      fs.writeFileSync(file, Buffer.from([0x00, 0x01, 0x02, 0x00]));
      const findings = scanFilesForSecrets(collectRepoScanFiles(temp));
      expect(findings).toEqual([
        expect.objectContaining({ file: "fixture.ts", line: 1 }),
      ]);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("decodes UTF-16 LE and BE files with a BOM as text instead of skipping them", () => {
    const temp = makeRepo();
    try {
      const text = `const clean = 1;\nconst key = "${daytonaKey()}";\n`;
      const le = Buffer.concat([
        Buffer.from([0xff, 0xfe]),
        Buffer.from(text, "utf16le"),
      ]);
      const beBody = Buffer.from(text, "utf16le");
      beBody.swap16();
      const be = Buffer.concat([Buffer.from([0xfe, 0xff]), beBody]);
      fs.writeFileSync(path.join(temp, "le.ps1"), le);
      fs.writeFileSync(path.join(temp, "be.ps1"), be);

      const findings = scanFilesForSecrets(collectRepoScanFiles(temp));
      expect(findings).toEqual([
        expect.objectContaining({ file: "be.ps1", line: 2 }),
        expect.objectContaining({ file: "le.ps1", line: 2 }),
      ]);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("still skips a NUL-containing file without a UTF-16 BOM", () => {
    const temp = makeRepo();
    try {
      const body = Buffer.concat([
        Buffer.from([0x89, 0x00, 0x50]),
        Buffer.from(`key="${daytonaKey()}"`),
      ]);
      fs.writeFileSync(path.join(temp, "image.bin"), body);
      expect(scanFilesForSecrets(collectRepoScanFiles(temp))).toEqual([]);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("fails closed without reading a local env file that is in the index", () => {
    const temp = makeRepo();
    try {
      commit(temp, "init");
      fs.writeFileSync(path.join(temp, ".env.local"), "DO_NOT_READ_MARKER");
      git(temp, ["add", "-f", ".env.local"]);
      const readSpy = vi.spyOn(fs, "readFileSync");
      try {
        expect(() => collectRepoScanFiles(temp)).toThrow(/\.env\.local/);
        expect(
          readSpy.mock.calls.some(([target]) =>
            String(target).includes(".env.local"),
          ),
        ).toBe(false);
      } finally {
        readSpy.mockRestore();
      }
      let message = "";
      try {
        collectRepoScanFiles(temp);
      } catch (error) {
        message = String(error);
      }
      expect(message).not.toContain("DO_NOT_READ_MARKER");
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("scans a staged type change (T) from its index blob", () => {
    const temp = makeRepo();
    try {
      commit(temp, "init");
      fs.writeFileSync(path.join(temp, "clean.ts"), "const clean = true;\n");
      git(temp, ["add", "clean.ts"]);
      commit(temp, "add clean");
      const blob = git(
        temp,
        ["hash-object", "-w", "--stdin"],
        `const key = "${daytonaKey()}";\n`,
      ).trim();
      git(temp, ["update-index", "--cacheinfo", `120000,${blob},clean.ts`]);
      const findings = scanFilesForSecrets(collectRepoScanFiles(temp));
      expect(findings).toEqual([
        expect.objectContaining({ file: "clean.ts", line: 1 }),
      ]);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("skips local secret env files when collecting repo files", () => {
    const files = scannedPaths(collectRepoScanFiles(process.cwd()));
    for (const name of [".env", ".env.local", ".env.convex"]) {
      expect(files.has(name), name).toBe(false);
    }
  });

  it("passes on the current tree", () => {
    const findings = scanFilesForSecrets(collectRepoScanFiles(process.cwd()));
    expect(formatSecretFindings(findings)).toBe("");
  });

  it("every allowlist literal matches a key pattern", () => {
    expect(ALLOWED_LITERAL_VALUES.size).toBeGreaterThan(16);
    for (const literal of ALLOWED_LITERAL_VALUES) {
      expect(
        scanTextForSecrets("docs/probe.md", literal, {
          allowedLiteralValues: new Set(),
        }).length,
        `allowlist entry ${literal.length} chars matches no key pattern`,
      ).toBeGreaterThan(0);
    }
  });

  it("flags stale allowlist literals that no scanned file other than the scanner's own files uses", () => {
    const scannerOwn = new Set([
      "scripts/scan-secrets.ts",
      "scripts/scan-secrets.test.ts",
    ]);
    const corpus = collectRepoScanFiles(process.cwd())
      .filter(([file]) => !scannerOwn.has(file))
      .map(([, text]) => text)
      .join("\n");
    const staleIndexes = [...ALLOWED_LITERAL_VALUES].flatMap(
      (literal, index) => (corpus.includes(literal) ? [] : [index]),
    );
    expect(staleIndexes).toEqual([]);
  });
});
