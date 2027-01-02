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
  collectPushRangeScanFiles,
  collectRepoScanFiles,
  formatSecretFindings,
  parsePushedRefs,
  planPushedRef,
  remoteTrackingRefs,
  runPrePushScan,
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

describe("pre-push range scan", () => {
  const ZERO_SHA = "0".repeat(40);

  const addCommit = (
    cwd: string,
    rel: string,
    text: string,
    message: string,
  ): void => {
    fs.writeFileSync(path.join(cwd, rel), text);
    git(cwd, ["add", rel]);
    commit(cwd, message);
  };

  const shaOf = (cwd: string, ref: string): string =>
    git(cwd, ["rev-parse", ref]).trim();

  const pushLine = (localSha: string, remoteSha: string): string =>
    `refs/heads/feat ${localSha} refs/heads/feat ${remoteSha}\n`;

  const rangesFor = (
    cwd: string,
    input: string,
    remoteName = "",
  ): (readonly string[])[] =>
    parsePushedRefs(input).flatMap((ref) => {
      const plan = planPushedRef(cwd, ref, remoteTrackingRefs(cwd, remoteName));
      return plan?.range ? [plan.range] : [];
    });

  const silence = (): void => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  };

  it("blocks a finding in an intermediate commit that a later commit removes", () => {
    const temp = makeRepo();
    try {
      addCommit(temp, "base.ts", "const base = 1;\n", "base");
      const base = shaOf(temp, "HEAD");
      addCommit(temp, "leaked.ts", `const key = "${daytonaKey()}";\n`, "leak");
      addCommit(temp, "leaked.ts", "const clean = 2;\n", "clean up");
      const head = shaOf(temp, "HEAD");
      const input = pushLine(head, base);
      expect(rangesFor(temp, input)).toEqual([[head, `^${base}`]]);
      const findings = scanFilesForSecrets(
        collectPushRangeScanFiles(temp, rangesFor(temp, input)),
      );
      expect(findings).toEqual([
        expect.objectContaining({ file: "leaked.ts", line: 1 }),
      ]);
      silence();
      expect(runPrePushScan(temp, input)).toBe(1);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it("passes a clean pushed range and a clean new branch", () => {
    const temp = makeRepo();
    try {
      addCommit(temp, "base.ts", "const base = 1;\n", "base");
      const base = shaOf(temp, "HEAD");
      addCommit(temp, "next.ts", "const next = 2;\n", "next");
      const head = shaOf(temp, "HEAD");
      silence();
      expect(runPrePushScan(temp, pushLine(head, base))).toBe(0);
      expect(runPrePushScan(temp, pushLine(head, ZERO_SHA))).toBe(0);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it("scopes a new branch to the destination remote's tracking refs", () => {
    const temp = makeRepo();
    try {
      addCommit(
        temp,
        "on-remote.ts",
        `const key = "${daytonaKey()}";\n`,
        "already pushed",
      );
      git(temp, [
        "update-ref",
        "refs/remotes/origin/main",
        shaOf(temp, "HEAD"),
      ]);
      addCommit(
        temp,
        "new-branch.ts",
        `const key = "${kubikKey()}";\n`,
        "new commit",
      );
      const head = shaOf(temp, "HEAD");
      const input = pushLine(head, ZERO_SHA);
      expect(rangesFor(temp, input, "origin")).toEqual([
        [head, "^refs/remotes/origin/main"],
      ]);
      const findings = scanFilesForSecrets(
        collectPushRangeScanFiles(temp, rangesFor(temp, input, "origin")),
      );
      expect(findings).toEqual([
        expect.objectContaining({ file: "new-branch.ts", line: 1 }),
      ]);
      silence();
      expect(runPrePushScan(temp, input, "origin")).toBe(1);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it("scans a new branch whose commits another remote already tracks", () => {
    const temp = makeRepo();
    try {
      addCommit(temp, "base.ts", "const base = 1;\n", "base");
      git(temp, ["update-ref", "refs/remotes/other/main", shaOf(temp, "HEAD")]);
      addCommit(temp, "leaked.ts", `const key = "${daytonaKey()}";\n`, "leak");
      const head = shaOf(temp, "HEAD");
      // The origin remote tracks the leaked commit, but the push targets the
      // other remote, which has never seen it.
      git(temp, ["update-ref", "refs/remotes/origin/main", head]);
      const input = pushLine(head, ZERO_SHA);
      silence();
      expect(runPrePushScan(temp, input, "origin")).toBe(0);
      expect(runPrePushScan(temp, input, "other")).toBe(1);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it("treats the remote name as data, including glob characters", () => {
    const temp = makeRepo();
    try {
      addCommit(temp, "base.ts", "const base = 1;\n", "base");
      addCommit(temp, "leaked.ts", `const key = "${daytonaKey()}";\n`, "leak");
      const head = shaOf(temp, "HEAD");
      git(temp, ["update-ref", "refs/remotes/origin/main", head]);
      const input = pushLine(head, ZERO_SHA);
      // A destination with no tracking refs of its own scans everything, and
      // a glob-shaped name must not swallow origin's refs.
      expect(rangesFor(temp, input, "or*")).toEqual([[head]]);
      silence();
      expect(runPrePushScan(temp, input, "or*")).toBe(1);
      expect(runPrePushScan(temp, input, "origin")).toBe(0);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it("lets an update push skip commits the remote already has on another branch", () => {
    const temp = makeRepo();
    try {
      addCommit(temp, "base.ts", "const base = 1;\n", "base");
      const base = shaOf(temp, "HEAD");
      git(temp, ["checkout", "-q", "-b", "feat", base]);
      addCommit(temp, "feat.ts", "const feat = 2;\n", "feat");
      const featTip = shaOf(temp, "HEAD");
      git(temp, ["update-ref", "refs/remotes/origin/feat", featTip]);
      // main moves ahead with a finding that origin has already published.
      git(temp, ["checkout", "-q", base]);
      addCommit(
        temp,
        "published.ts",
        `const key = "${daytonaKey()}";\n`,
        "published leak",
      );
      const published = shaOf(temp, "HEAD");
      git(temp, ["update-ref", "refs/remotes/origin/main", published]);
      // The branch merges published main and adds one clean commit.
      git(temp, ["checkout", "-q", "feat"]);
      git(temp, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "merge",
        "-q",
        "--no-edit",
        published,
      ]);
      addCommit(temp, "clean.ts", "const clean = 3;\n", "clean");
      const head = shaOf(temp, "HEAD");
      const input = pushLine(head, featTip);
      silence();
      // The already published finding is not rescanned for this branch.
      expect(runPrePushScan(temp, input, "origin")).toBe(0);
      expect(rangesFor(temp, input, "origin")).toEqual([
        [
          head,
          `^${featTip}`,
          "^refs/remotes/origin/feat",
          "^refs/remotes/origin/main",
        ],
      ]);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it("keeps scanning with many of the remote's tracking refs", () => {
    const temp = makeRepo();
    try {
      addCommit(temp, "base.ts", "const base = 1;\n", "base");
      const base = shaOf(temp, "HEAD");
      // Hundreds of long tracking refs once overflowed the command line.
      const refCount = 600;
      const creates = Array.from({ length: refCount }, (_, index) => {
        const name = `refs/remotes/origin/renovate-long-branch-name-for-the-command-line-${index}`;
        return `create ${name} ${base}\n`;
      });
      git(temp, ["update-ref", "--stdin"], creates.join(""));
      addCommit(temp, "clean.ts", "const clean = 2;\n", "clean");
      const head = shaOf(temp, "HEAD");
      const input = pushLine(head, ZERO_SHA);
      silence();
      expect(runPrePushScan(temp, input, "origin")).toBe(0);
      addCommit(temp, "leaked.ts", `const key = "${daytonaKey()}";\n`, "leak");
      const leaked = shaOf(temp, "HEAD");
      expect(runPrePushScan(temp, pushLine(leaked, ZERO_SHA), "origin")).toBe(
        1,
      );
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it("skips a deleted remote ref, which pushes no content", () => {
    const temp = makeRepo();
    try {
      addCommit(temp, "base.ts", "const base = 1;\n", "base");
      const sha = shaOf(temp, "HEAD");
      expect(
        planPushedRef(temp, {
          localRef: "refs/heads/gone",
          localSha: ZERO_SHA,
          remoteRef: "refs/heads/gone",
          remoteSha: sha,
        }),
      ).toBeNull();
      silence();
      expect(
        runPrePushScan(
          temp,
          `refs/heads/gone ${ZERO_SHA} refs/heads/gone ${sha}\n`,
        ),
      ).toBe(0);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it("passes a force push whose remote tip this checkout never fetched", () => {
    const temp = makeRepo();
    try {
      addCommit(temp, "base.ts", "const base = 1;\n", "base");
      addCommit(temp, "next.ts", "const next = 2;\n", "next");
      const head = shaOf(temp, "HEAD");
      const neverFetched = "e".repeat(40);
      // The remote tip names an object the checkout does not have, which is
      // what a force push onto an unseen history looks like locally.
      expect(rangesFor(temp, pushLine(head, neverFetched))).toEqual([[head]]);
      silence();
      expect(runPrePushScan(temp, pushLine(head, neverFetched))).toBe(0);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it("scans a force push's commits when the remote tip is missing locally", () => {
    const temp = makeRepo();
    try {
      addCommit(temp, "base.ts", "const base = 1;\n", "base");
      git(temp, [
        "update-ref",
        "refs/remotes/origin/main",
        shaOf(temp, "HEAD"),
      ]);
      addCommit(temp, "leaked.ts", `const key = "${daytonaKey()}";\n`, "leak");
      const head = shaOf(temp, "HEAD");
      const neverFetched = "e".repeat(40);
      const ranges = rangesFor(temp, pushLine(head, neverFetched), "origin");
      expect(ranges).toEqual([[head, "^refs/remotes/origin/main"]]);
      const findings = scanFilesForSecrets(
        collectPushRangeScanFiles(temp, ranges),
      );
      expect(findings).toEqual([
        expect.objectContaining({ file: "leaked.ts", line: 1 }),
      ]);
      silence();
      expect(runPrePushScan(temp, pushLine(head, neverFetched), "origin")).toBe(
        1,
      );
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it("blocks the push when the scanner itself fails", () => {
    const temp = makeRepo();
    try {
      addCommit(temp, "base.ts", "const base = 1;\n", "base");
      const head = shaOf(temp, "HEAD");
      silence();
      const unreadable = "f".repeat(40);
      expect(runPrePushScan(temp, pushLine(unreadable, head))).toBe(1);
      const malformed = `refs/heads/feat not-a-sha refs/heads/feat ${"2".repeat(40)}\n`;
      expect(() => rangesFor(temp, malformed)).toThrow(
        /Unrecognized pre-push ref line/,
      );
      expect(runPrePushScan(temp, malformed)).toBe(1);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it("scans content a merge commit itself introduces", () => {
    const temp = makeRepo();
    try {
      addCommit(temp, "base.ts", "const base = 1;\n", "base");
      const base = shaOf(temp, "HEAD");
      git(temp, ["checkout", "-q", "-b", "one"]);
      addCommit(temp, "one.ts", "const one = 2;\n", "one");
      git(temp, ["checkout", "-q", "-b", "side", base]);
      addCommit(temp, "side.ts", "const side = 3;\n", "side");
      git(temp, ["checkout", "-q", "one"]);
      // The merge resolves cleanly and also adds a file no parent has, which
      // only the merge commit's own diff can reveal. The scoped identity
      // matters: git merge wants a committer even with --no-commit, and CI
      // has no global identity to inherit.
      git(temp, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "merge",
        "--no-commit",
        "--no-ff",
        "side",
      ]);
      fs.writeFileSync(
        path.join(temp, "merged-only.ts"),
        `const key = "${daytonaKey()}";\n`,
      );
      git(temp, ["add", "merged-only.ts"]);
      commit(temp, "merge side and add merged-only");
      const head = shaOf(temp, "HEAD");
      const input = pushLine(head, base);
      const findings = scanFilesForSecrets(
        collectPushRangeScanFiles(temp, rangesFor(temp, input)),
      );
      expect(findings).toEqual([
        expect.objectContaining({ file: "merged-only.ts", line: 1 }),
      ]);
      silence();
      expect(runPrePushScan(temp, input)).toBe(1);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it("scans a type change that turns a regular file into a symlink", () => {
    const temp = makeRepo();
    try {
      addCommit(temp, "base.ts", "const base = 1;\n", "base");
      const base = shaOf(temp, "HEAD");
      addCommit(temp, "link.ts", "regular content\n", "regular");
      const target = git(
        temp,
        ["hash-object", "-w", "--stdin"],
        `${daytonaKey()}\n`,
      ).trim();
      git(temp, ["update-index", "--cacheinfo", `120000,${target},link.ts`]);
      commit(temp, "turn link into a symlink");
      const head = shaOf(temp, "HEAD");
      const input = pushLine(head, base);
      const findings = scanFilesForSecrets(
        collectPushRangeScanFiles(temp, rangesFor(temp, input)),
      );
      expect(findings).toEqual([
        expect.objectContaining({ file: "link.ts", line: 1 }),
      ]);
      silence();
      expect(runPrePushScan(temp, input)).toBe(1);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it("scans a tag that points directly at a blob", () => {
    const temp = makeRepo();
    try {
      addCommit(temp, "base.ts", "const base = 1;\n", "base");
      const clean = git(
        temp,
        ["hash-object", "-w", "--stdin"],
        "clean content\n",
      ).trim();
      git(temp, ["tag", "cleanblob", clean]);
      const leaked = git(
        temp,
        ["hash-object", "-w", "--stdin"],
        `const key = "${daytonaKey()}";\n`,
      ).trim();
      git(temp, ["tag", "leakedblob", leaked]);
      silence();
      expect(
        runPrePushScan(
          temp,
          `refs/tags/cleanblob ${clean} refs/tags/cleanblob ${ZERO_SHA}\n`,
        ),
      ).toBe(0);
      expect(
        runPrePushScan(
          temp,
          `refs/tags/leakedblob ${leaked} refs/tags/leakedblob ${ZERO_SHA}\n`,
        ),
      ).toBe(1);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it("scans every file under a tag that points at a tree", () => {
    const temp = makeRepo();
    try {
      addCommit(temp, "clean.ts", "const clean = 1;\n", "clean");
      const cleanTree = shaOf(temp, "HEAD^{tree}");
      addCommit(temp, "leaked.ts", `const key = "${daytonaKey()}";\n`, "leak");
      const leakedTree = shaOf(temp, "HEAD^{tree}");
      git(temp, ["tag", "cleantree", cleanTree]);
      git(temp, ["tag", "leakedtree", leakedTree]);
      silence();
      expect(
        runPrePushScan(
          temp,
          `refs/tags/cleantree ${cleanTree} refs/tags/cleantree ${ZERO_SHA}\n`,
        ),
      ).toBe(0);
      expect(
        runPrePushScan(
          temp,
          `refs/tags/leakedtree ${leakedTree} refs/tags/leakedtree ${ZERO_SHA}\n`,
        ),
      ).toBe(1);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it("keeps scanning annotated tags on commits", () => {
    const temp = makeRepo();
    try {
      addCommit(temp, "base.ts", "const base = 1;\n", "base");
      const base = shaOf(temp, "HEAD");
      git(temp, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "tag",
        "-a",
        "-m",
        "clean tag",
        "clean",
        base,
      ]);
      addCommit(temp, "leaked.ts", `const key = "${daytonaKey()}";\n`, "leak");
      const head = shaOf(temp, "HEAD");
      git(temp, [
        "-c",
        "user.name=Test",
        "-c",
        "user.email=test@example.invalid",
        "tag",
        "-a",
        "-m",
        "leaked tag",
        "leaked",
        head,
      ]);
      const cleanTag = shaOf(temp, "refs/tags/clean");
      const leakedTag = shaOf(temp, "refs/tags/leaked");
      silence();
      expect(
        runPrePushScan(
          temp,
          `refs/tags/clean ${cleanTag} refs/tags/clean ${ZERO_SHA}\n`,
        ),
      ).toBe(0);
      expect(
        runPrePushScan(
          temp,
          `refs/tags/leaked ${leakedTag} refs/tags/leaked ${ZERO_SHA}\n`,
        ),
      ).toBe(1);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it("scans every ref of a multi-ref push", () => {
    const temp = makeRepo();
    try {
      addCommit(temp, "base.ts", "const base = 1;\n", "base");
      const base = shaOf(temp, "HEAD");
      addCommit(temp, "a.ts", `const key = "${daytonaKey()}";\n`, "a leak");
      const a = shaOf(temp, "HEAD");
      git(temp, ["checkout", "-q", "-b", "other", base]);
      addCommit(temp, "b.ts", `const key = "${kubikKey()}";\n`, "b leak");
      const b = shaOf(temp, "HEAD");
      const input =
        `refs/heads/main ${a} refs/heads/main ${base}\n` +
        `refs/heads/other ${b} refs/heads/other ${base}\n`;
      const findings = scanFilesForSecrets(
        collectPushRangeScanFiles(temp, rangesFor(temp, input)),
      );
      expect(findings.map((finding) => finding.file).sort()).toEqual([
        "a.ts",
        "b.ts",
      ]);
      silence();
      expect(runPrePushScan(temp, input)).toBe(1);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it("fails closed without reading a local env file the pushed commits add", () => {
    const temp = makeRepo();
    try {
      addCommit(temp, "base.ts", "const base = 1;\n", "base");
      const base = shaOf(temp, "HEAD");
      const secret = daytonaKey();
      fs.writeFileSync(path.join(temp, ".env.local"), `KEY=${secret}\n`);
      git(temp, ["add", "-f", ".env.local"]);
      commit(temp, "add env");
      const head = shaOf(temp, "HEAD");
      const input = pushLine(head, base);
      let message = "";
      try {
        collectPushRangeScanFiles(temp, rangesFor(temp, input));
      } catch (error) {
        message = String(error);
      }
      expect(message).toContain(".env.local");
      expect(message).not.toContain(secret);
      silence();
      expect(runPrePushScan(temp, input)).toBe(1);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
      vi.restoreAllMocks();
    }
  });

  it("runs the scanner under bun without loading any env file", () => {
    const temp = fs.mkdtempSync(path.join(os.tmpdir(), "kubik-hook-env-"));
    try {
      // The hook's bun run must load no .env: the scanner promises never to
      // read them. Bun only keeps that promise with --no-env-file.
      fs.writeFileSync(
        path.join(temp, "package.json"),
        '{"name":"kubik-hook-env-probe"}\n',
      );
      fs.writeFileSync(
        path.join(temp, ".env"),
        "KUBIK_HOOK_ENV_PROBE=loaded\n",
      );
      fs.writeFileSync(
        path.join(temp, "probe.ts"),
        'console.log(process.env.KUBIK_HOOK_ENV_PROBE ?? "absent");\n',
      );
      const runBun = (args: readonly string[]): string =>
        execFileSync("bun", [...args], { cwd: temp, encoding: "utf8" }).trim();
      expect(runBun(["probe.ts"])).toBe("loaded");
      expect(runBun(["--no-env-file", "probe.ts"])).toBe("absent");
      const hook = fs.readFileSync(
        path.join(import.meta.dirname, "..", ".githooks", "pre-push"),
        "utf8",
      );
      expect(hook).toMatch(/bun --no-env-file scripts\/scan-secrets\.ts/);
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});
