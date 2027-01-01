/**
 * Mechanical repository secret scan using the provider key-prefix patterns
 * exported from packages/sdk/src/redaction.ts (SECRET_KEY_PATTERNS).
 *
 * Never prints matched values: findings carry only file, line and pattern name.
 *
 * Every copy of each cached and untracked non-ignored file is scanned: the
 * worktree copy and, for staged files, the index blob. Each copy keeps its own
 * line numbers, and identical findings are reported once.
 *
 * `--pre-push <remote>` scans what a push would upload instead of the
 * worktree: every blob the pushed commits add or modify, so a secret added in
 * one commit and removed in the next is still caught. The destination
 * remote's name scopes what a push may skip to that remote's tracking refs,
 * so commits that remote already published are not rescanned. The
 * `.githooks/pre-push` hook runs it.
 *
 * Local secret env files (.env, .env.local, .env.convex, *.local) are never read.
 * If one is in the git index the scan fails, naming the path, without reading it.
 * Untracked copies of them are skipped silently.
 *
 * Allowlist policy:
 * - INLINE_ALLOW_MARKER (`secret-scan:allow`) skips only its own source line.
 *   Use it for a single fake fixture line, and review every marker like an
 *   eslint-disable.
 * - ALLOWED_LITERAL_VALUES skips only exact string equality with public doc
 *   placeholders and synthetic test fixtures. Nothing else on a line is masked.
 *   Add an exact fixture value here when a line cannot take the marker.
 * - Every other file is scanned.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  SECRET_KEY_PATTERNS,
  type SecretKeyPattern,
} from "../packages/sdk/src/redaction.ts";
import { normalizeRelPath } from "./repo-paths.ts";

export const INLINE_ALLOW_MARKER = "secret-scan:allow";

export const ALLOWED_LITERAL_VALUES: ReadonlySet<string> = new Set([
  // Public documentation placeholders in README and docs strings.
  "bxd_...",
  "dtn_...",
  "ibk_...",
  "kbk_...",
  "kbk_your_api_key",
  "kbk_your_self_hosted_key",
  // Cleanroom smoke constants in scripts/verify-*.ts (non-credential sentinels).
  "dtn_cleanroom",
  "kbk_cleanroom",
  // Redaction rule self-test strings in non-test scripts and identifiers.
  "dtn_abc123def456",
  "key-AbCd1234EfGh5678IjKl9012MnOp",
  "kbk_types",
  "ak-0123456789abcdef",
  "ak-ABCDEFGHIJKLMNOPQRSTUV",
  "ak-ambientModalId123456",
  "ak-ambientTokenId123456",
  "ak-callerExplicitId1234",
  "ak-customModalId123456",
  "ak-modalByokId12345678",
  "ak-onlyTokenId12345678",
  "ak-remoteByokTokenId1234",
  "ak-standaloneTokenId12345",
  "as-abcdefghijklmnopqrstuv",
  "as-ambientModalSecret1234",
  "as-ambientSecret1234567",
  "as-callerExplicitSec1234",
  "as-customModalSec12345",
  "as-fedcba9876543210",
  "as-modalByokSec1234567",
  "as-onlySecret123456789",
  "as-remoteByokSecret123456",
  "as-standaloneSecret123456",
  "bl_12345",
  "bl_ambient_secret",
  "bl_contract_test",
  "bl_key",
  "bl_key_only",
  "bl_late_1",
  "bl_live_999",
  "bl_only_key",
  "bl_race_1",
  "bl_secretkey1",
  "bl_sess_",
  "bl_sess_badcmd",
  "bl_sess_boot",
  "bl_sess_bootfail",
  "bl_sess_cmdidem",
  "bl_sess_detached",
  "bl_sess_exec",
  "bl_sess_idem",
  "bl_sess_invalid",
  "bl_sess_kill",
  "bl_sess_nowrap",
  "bl_sess_optout",
  "bl_sess_plain",
  "bl_sess_pollerr",
  "bl_standalone_1",
  "bl_tok777",
  "bl_token9876",
  "bl_workspace_abcdef123456",
  "boat_AbCd1234EfGh5678IjKl9012MnOp3456QrStUvWx",
  "boat_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8s9T0u1",
  "bxd_1122334455aabb",
  "bxd_abcdef",
  "bxd_byok_xlarge_key",
  "bxd_canary_secret_7766",
  "bxd_contract_test",
  "bxd_explicit_byok",
  "bxd_hdr_222",
  "bxd_key",
  "bxd_secret4444",
  "bxd_shared_123",
  "bxd_test",
  "bxd_tok444",
  "bxd_user_123",
  "dtn_123456789",
  "dtn_abc123",
  "dtn_abc12345",
  "dtn_abc123def",
  "dtn_abc123def456ghi",
  "dtn_abcdef123",
  "dtn_ambient_ignored",
  "dtn_ambient_secret",
  "dtn_ambient_secret_1",
  "dtn_byok_only_key",
  "dtn_byok_pin_key",
  "dtn_byok_secret",
  "dtn_byok_secret_9_secret",
  "dtn_caller_b_secret",
  "dtn_caller_explicit_123",
  "dtn_custom_secret_888",
  "dtn_dummy_123456",
  "dtn_explicit_byok",
  "dtn_explicit_secret_1",
  "dtn_file_secret_888",
  "dtn_fixture-key",
  "dtn_key",
  "dtn_operator_secret",
  "dtn_private_secret",
  "dtn_secret1234",
  "dtn_secret123456",
  "dtn_secret_value_123",
  "dtn_standalone",
  "dtn_standalone_1",
  "dtn_standalone_123",
  "dtn_stream_abc",
  "dtn_super_secret",
  "dtn_super_secret_key_999",
  "dtn_test",
  "dtn_test_123",
  "dtn_test_secret_456",
  "dtn_tok666",
  "fm2_abcdefghij0123456789+/=",
  "fm2_callerSpritesTokenValue1",
  "fm2_deployment_token_0123456789abc",
  "fm2_opaque-macaroon-value1",
  "fm2_remoteSpritesTokenValue1",
  "fm2_spritesByokTokenValue1",
  "fm2_test_token_0123456789abcdef",
  "ibk_9b8c7d6e5f4a",
  "ibk_abcdef",
  "ibk_attach_cmd",
  "ibk_byok",
  "ibk_canary_secret_9988",
  "ibk_contract_test",
  "ibk_explicit_1",
  "ibk_explicit_wins",
  "ibk_hdr_111",
  "ibk_local_only",
  "ibk_optin_1",
  "ibk_owned_1",
  "ibk_owner_a_secret",
  "ibk_secret5555",
  "ibk_secret_header_value_9988",
  "ibk_shared_123",
  "ibk_standalone_1",
  "ibk_test",
  "ibk_tok555",
  "ibk_user_123",
  "kbk_408",
  "kbk_abc123456",
  "kbk_abcdef123",
  "kbk_abcdefghijk",
  "kbk_abort",
  "kbk_abort_sig",
  "kbk_async",
  "kbk_attach_cmd",
  "kbk_bad_ra",
  "kbk_base64_leak_999",
  "kbk_bin_secret_777",
  "kbk_bin_timeout",
  "kbk_byok",
  "kbk_cap",
  "kbk_cleanup",
  "kbk_cmd_404",
  "kbk_cmd_abort",
  "kbk_cmd_drain",
  "kbk_cmd_res",
  "kbk_custom_secret_999",
  "kbk_date",
  "kbk_demo_1",
  "kbk_demo_2",
  "kbk_demo_archil",
  "kbk_demo_archil_ambient",
  "kbk_demo_luxor",
  "kbk_demo_modal",
  "kbk_demo_modal_ambient",
  "kbk_demo_sprites",
  "kbk_demo_sprites_ambient",
  "kbk_demo_vercel",
  "kbk_demo_vercel_ambient",
  "kbk_det",
  "kbk_drain",
  "kbk_env",
  "kbk_err",
  "kbk_exhaust",
  "kbk_external_tenant",
  "kbk_file_secret_999",
  "kbk_files",
  "kbk_floor",
  "kbk_hosted_123",
  "kbk_img",
  "kbk_img_err",
  "kbk_leak_me_999",
  "kbk_leaked_note_secret",
  "kbk_legacy12",
  "kbk_live",
  "kbk_live_987",
  "kbk_live_9f8e7d6c",
  "kbk_live_9f8e7d6c5b4a",
  "kbk_live_abcdef",
  "kbk_live_abcdefghij",
  "kbk_live_abcdefghijklmnop1234",
  "kbk_local",
  "kbk_local_1",
  "kbk_local_123",
  "kbk_mid",
  "kbk_net",
  "kbk_no_opt_in",
  "kbk_only",
  "kbk_op_1",
  "kbk_ops",
  "kbk_perm",
  "kbk_plan",
  "kbk_poll",
  "kbk_poll_abort",
  "kbk_poll_fail",
  "kbk_poll_resilient",
  "kbk_preview",
  "kbk_prod1122",
  "kbk_remote",
  "kbk_remote_123",
  "kbk_remote_boat",
  "kbk_remote_smol",
  "kbk_require",
  "kbk_retry",
  "kbk_saas_123",
  "kbk_safe",
  "kbk_scoped",
  "kbk_secret_123",
  "kbk_secret_abc",
  "kbk_self_123",
  "kbk_selfhost_1",
  "kbk_sess",
  "kbk_sleep_abort",
  "kbk_stalled_bin",
  "kbk_stalled_json",
  "kbk_subpath",
  "kbk_super_secret",
  "kbk_super_secret_123",
  "kbk_tenant_a",
  "kbk_tenant_b",
  "kbk_test",
  "kbk_test_1",
  "kbk_test_123",
  "kbk_test_key",
  "kbk_test_secret_123",
  "kbk_timeout",
  "kbk_valid_key",
  "kbk_vis",
  "kbk_worker_archil",
  "kbk_worker_caller_a",
  "kbk_worker_caller_b",
  "kbk_worker_luxor",
  "kbk_worker_modal",
  "kbk_worker_provider",
  "kbk_worker_vercel",
  "key-0123456789abcdef01",
  "key-0123456789abcdef0123456789",
  "key-abcdefghij0123456789abcdefghij01",
  "key-ambientArchilKey123",
  "key-archilByokTokenValue1",
  "key-archilPlainKeyValue123",
  "key-callerArchilKey12345",
  "key-contract-test-0123456789abcdef",
  "key-deployment0123456789abcdefghij",
  "key-onlyRemoteByKey123",
  "key-partialCallerKey123",
  "key-partialRemoteByKey12",
  "key-remoteArchilKey12345",
  "key-standaloneArchilKey12",
  "key-test0123456789abcdefghijklmnopqr",
  "key-workerArchilKeyValue1",
  "lx_a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8",
  "lx_a1b2c3d4e5f6g7h8i9j0k1l2m3n4o5p6q7r8s9t0u1v",
  "lx_abcdefghij0123456789",
  "lx_abcdefghijklmnopqrst",
  "tk_abcdefghij0123456789",
  "tk_abcdefghij0123456789abcdefghij",
  "tk_abcdefghijklmnopqrst",
  "vca_0123456789012345678901",
  "vca_0123456789abcdefghij",
  "vci_abcdefghij0123456789",
  "vci_abcdefghijklmnopqrstuvwxyz01",
  "vck_0123456789abcdefghij",
  "vcp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123",
  "vcp_abcdefghij0123456789",
  "vcp_abcdefghijklmno0123456",
  "vcp_caller_token_0123456789",
  "vcp_caller_token_0123456789abcd",
  "vcp_contract_test_token_0123456789",
  "vcp_deployment_token_0123456789",
  "vcp_env_token_0123456789abcdef",
  "vcp_sentry_fake_token_0123456789abcdef",
  "vcp_shorttok0123456789abcd",
  "vcp_test_token_0123456789abcdef",
  "vcr_0123456789abcdefghij",
  "vcr_abcdefghijklmnopqrstuvwxyz012",
]);

export interface SecretFinding {
  readonly file: string;
  readonly line: number;
  readonly pattern: string;
}

export interface SecretScanOptions {
  readonly patterns?: readonly SecretKeyPattern[];
  readonly allowedLiteralValues?: ReadonlySet<string>;
  readonly allowMarker?: string;
}

/** One scannable copy of a file: its repo-relative path and its decoded text. */
export type ScanSource = readonly [file: string, text: string];

const GITLINK_MODE = "160000";
const GIT_MAX_BUFFER = 1024 * 1024 * 1024;

/** True for local env files that may hold real secrets and must never be read. */
export function isLocalSecretEnvFile(relPath: string): boolean {
  const base = normalizeRelPath(relPath).split("/").pop() ?? "";
  if (base === ".env" || base === ".env.local" || base === ".env.convex") {
    return true;
  }
  return base.startsWith(".env") && base.endsWith(".local");
}

export function scanTextForSecrets(
  relFile: string,
  text: string,
  options: SecretScanOptions = {},
): SecretFinding[] {
  const file = normalizeRelPath(relFile);
  const allowedLiterals =
    options.allowedLiteralValues ?? ALLOWED_LITERAL_VALUES;
  const allowMarker = options.allowMarker ?? INLINE_ALLOW_MARKER;
  const patterns = options.patterns ?? SECRET_KEY_PATTERNS;
  const compiled = patterns.map((pattern) => {
    const flags = pattern.pattern.flags.includes("g")
      ? pattern.pattern.flags
      : `${pattern.pattern.flags}g`;
    return {
      name: pattern.name,
      regex: new RegExp(pattern.pattern.source, flags),
    };
  });

  const findings: SecretFinding[] = [];
  const lines = text.split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (allowMarker && line.includes(allowMarker)) continue;
    const reportedPatterns = new Set<string>();
    for (const { name, regex } of compiled) {
      for (const match of line.matchAll(regex)) {
        const value = match[0];
        if (allowedLiterals.has(value)) continue;
        if (reportedPatterns.has(name)) continue;
        reportedPatterns.add(name);
        findings.push({ file, line: index + 1, pattern: name });
      }
    }
  }
  return findings;
}

export function scanFilesForSecrets(
  files: Iterable<ScanSource>,
  options: SecretScanOptions = {},
): SecretFinding[] {
  const seen = new Set<string>();
  const findings: SecretFinding[] = [];
  for (const [file, text] of files) {
    if (isLocalSecretEnvFile(file)) continue;
    for (const finding of scanTextForSecrets(file, text, options)) {
      const key = `${finding.file}\0${finding.line}\0${finding.pattern}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push(finding);
    }
  }
  return findings.sort((a, b) =>
    a.file === b.file ? a.line - b.line : a.file.localeCompare(b.file),
  );
}

export function formatSecretFindings(
  findings: readonly SecretFinding[],
): string {
  return findings
    .map((finding) => `${finding.file}:${finding.line} ${finding.pattern}`)
    .join("\n");
}

export function secretScanExitCode(findings: readonly SecretFinding[]): number {
  return findings.length === 0 ? 0 : 1;
}

/**
 * Decodes one file copy as text. UTF-16 LE and BE with a BOM (Windows PowerShell 5
 * writes these) decode as text. Any other copy containing NUL is binary and
 * returns undefined.
 */
export function decodeScannableText(buffer: Buffer): string | undefined {
  const bodyEnd = buffer.length - (buffer.length % 2);
  if (buffer[0] === 0xff && buffer[1] === 0xfe) {
    return buffer.subarray(2, bodyEnd).toString("utf16le");
  }
  if (buffer[0] === 0xfe && buffer[1] === 0xff) {
    const body = Buffer.from(buffer.subarray(2, bodyEnd));
    body.swap16();
    return body.toString("utf16le");
  }
  if (buffer.includes(0)) return undefined;
  return buffer.toString("utf8");
}

/**
 * Reads the staged (index) blob of each path with one `git cat-file --batch`
 * call. A path git cannot produce throws; it is never skipped or replaced by
 * the worktree copy.
 */
function readIndexBlobs(
  cwd: string,
  rels: readonly string[],
): Map<string, Buffer> {
  const blobs = new Map<string, Buffer>();
  if (rels.length === 0) return blobs;
  for (const rel of rels) {
    if (rel.includes("\n")) {
      throw new Error(`Cannot scan staged path with a newline: ${rel}`);
    }
  }
  const output = execFileSync("git", ["cat-file", "--batch"], {
    cwd,
    input: rels.map((rel) => `:${rel}\n`).join(""),
    maxBuffer: GIT_MAX_BUFFER,
  });
  let offset = 0;
  for (const rel of rels) {
    const headerEnd = output.indexOf(0x0a, offset);
    const header =
      headerEnd < 0 ? "" : output.subarray(offset, headerEnd).toString("utf8");
    const match = /^[0-9a-f]+ blob (\d+)$/.exec(header);
    if (!match) {
      throw new Error(
        `git could not read the staged blob for ${rel}; the scan fails closed instead of scanning the worktree copy.`,
      );
    }
    const start = headerEnd + 1;
    const end = start + Number(match[1]);
    blobs.set(rel, output.subarray(start, end));
    offset = end + 1;
  }
  return blobs;
}

/**
 * Collects every scannable copy of cached and untracked non-ignored files: the
 * worktree copy, plus the staged index blob for files staged in the index.
 * Fails closed: a local secret env file in the index, or a staged blob git
 * cannot read, throws instead of being skipped.
 */
export function collectRepoScanFiles(cwd: string): ScanSource[] {
  const gitText = (args: readonly string[]): string =>
    execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
    });

  const cachedModes = new Map<string, string>();
  for (const record of gitText(["ls-files", "--cached", "--stage", "-z"]).split(
    "\0",
  )) {
    if (!record) continue;
    const match = /^(\d{6}) [0-9a-f]+ \d\t([\s\S]+)$/.exec(record);
    if (!match) throw new Error("Unexpected output from git ls-files --stage.");
    cachedModes.set(normalizeRelPath(match[2]), match[1]);
  }
  // Gitlinks (submodules) have no blob and no file content to scan.
  const indexed = [...cachedModes]
    .filter(([, mode]) => mode !== GITLINK_MODE)
    .map(([rel]) => rel);

  const indexedEnvFiles = indexed.filter(isLocalSecretEnvFile);
  if (indexedEnvFiles.length > 0) {
    throw new Error(
      `Local secret env file(s) are in the git index: ${indexedEnvFiles.join(", ")}. ` +
        `Unstage them with "git rm --cached" and rerun the scan. Their content was not read.`,
    );
  }

  const untracked = gitText([
    "ls-files",
    "--others",
    "--exclude-standard",
    "-z",
  ])
    .split("\0")
    .map(normalizeRelPath)
    .filter((rel) => rel.length > 0 && !isLocalSecretEnvFile(rel));

  const indexedSet = new Set(indexed);
  const staged = [
    ...new Set(
      gitText(["diff", "--cached", "--name-only", "--diff-filter=ACMRT", "-z"])
        .split("\0")
        .map(normalizeRelPath)
        .filter((rel) => rel.length > 0 && indexedSet.has(rel)),
    ),
  ];

  const sources: ScanSource[] = [];
  for (const rel of new Set([...indexed, ...untracked])) {
    const abs = path.join(cwd, rel);
    if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) continue;
    const text = decodeScannableText(fs.readFileSync(abs));
    if (text !== undefined) sources.push([rel, text]);
  }
  for (const [rel, blob] of readIndexBlobs(cwd, staged)) {
    const text = decodeScannableText(blob);
    if (text !== undefined) sources.push([rel, text]);
  }
  return sources;
}

export function runSecretScan(cwd = process.cwd()): number {
  let files: ScanSource[];
  try {
    files = collectRepoScanFiles(cwd);
  } catch (error) {
    console.error(
      `Secret scan failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
  const findings = scanFilesForSecrets(files);
  const code = secretScanExitCode(findings);
  if (code !== 0) {
    console.error(
      `Secret scan failed (${findings.length} finding(s); matched values are never printed).`,
    );
    console.error(formatSecretFindings(findings));
    console.error(
      `Use an exact fake fixture value or the ${INLINE_ALLOW_MARKER} marker on one line.`,
    );
  } else {
    console.log(
      `Secret scan OK: ${new Set(files.map(([file]) => file)).size} cached and untracked non-ignored files checked against ${SECRET_KEY_PATTERNS.length} key patterns.`,
    );
  }
  return code;
}

/** One ref line from the pre-push hook: local and remote ref names and tips. */
export interface PushedRef {
  readonly localRef: string;
  readonly localSha: string;
  readonly remoteRef: string;
  readonly remoteSha: string;
}

const NULL_SHA = /^0+$/;

/**
 * Parses the pre-push hook's stdin: one `<local-ref> <local-sha> <remote-ref>
 * <remote-sha>` line per pushed ref. A malformed line throws, because an
 * unparseable push must not pass as scanned.
 */
export function parsePushedRefs(input: string): PushedRef[] {
  const refs: PushedRef[] = [];
  for (const raw of input.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    const sha = "[0-9a-f]{40}(?:[0-9a-f]{24})?";
    const match = new RegExp(`^(\\S+) (${sha}) (\\S+) (${sha})$`).exec(line);
    if (!match) {
      throw new Error(`Unrecognized pre-push ref line: ${line}`);
    }
    refs.push({
      localRef: match[1],
      localSha: match[2],
      remoteRef: match[3],
      remoteSha: match[4],
    });
  }
  return refs;
}

/**
 * The destination remote's tracking refs, used to exclude commits that
 * remote already has when a new branch names no remote tip. The remote name
 * is data: refs are enumerated once and matched by literal prefix, so glob
 * characters in a name never glob other remotes, and a name with no tracking
 * refs of its own (a bare URL target, an unfetched remote) excludes nothing,
 * so everything reachable is scanned.
 */
export function remoteTrackingRefs(cwd: string, remoteName: string): string[] {
  if (!remoteName) return [];
  const output = execFileSync(
    "git",
    ["for-each-ref", "--format=%(refname)", "refs/remotes/"],
    { cwd, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER },
  );
  const prefix = `refs/remotes/${remoteName}/`;
  return output
    .split("\n")
    .filter(Boolean)
    .filter((ref) => ref.startsWith(prefix));
}

/** True when git can read the object a pushed sha names. */
function objectExists(cwd: string, sha: string): boolean {
  try {
    execFileSync("git", ["cat-file", "-e", sha], {
      cwd,
      stdio: ["ignore", "ignore", "ignore"],
      maxBuffer: GIT_MAX_BUFFER,
    });
    return true;
  } catch {
    return false;
  }
}

/** What one pushed ref update carries for the scan. */
export interface PushedRefPlan {
  /** The rev-list selection of commits; null when the tip is not commit-ish. */
  readonly range: readonly string[] | null;
  /** The blob or tree a non-commit tag points at; null otherwise. */
  readonly tagTarget: {
    ref: string;
    sha: string;
    type: "blob" | "tree";
  } | null;
}

/**
 * The blob or tree a tag's tip points at, when it is not commit-ish
 * (annotated tags are peeled). Any other target fails closed.
 */
function tagTargetOf(
  cwd: string,
  ref: PushedRef,
): { ref: string; sha: string; type: "blob" | "tree" } | null {
  const gitText = (args: readonly string[]): string =>
    execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
    });
  try {
    execFileSync(
      "git",
      ["rev-parse", "--verify", "--quiet", `${ref.localSha}^{commit}`],
      {
        cwd,
        encoding: "utf8",
        maxBuffer: GIT_MAX_BUFFER,
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    return null;
  } catch {
    // The tip is not commit-ish; peel tags to the object they name.
  }
  const peeled = gitText(["rev-parse", `${ref.localSha}^{}`]).trim();
  const type = gitText(["cat-file", "-t", peeled]).trim();
  if (type !== "blob" && type !== "tree") {
    throw new Error(
      `The pushed ref ${ref.localRef} points at a ${type}, which the pre-push scan cannot scan; the push is blocked.`,
    );
  }
  return { ref: ref.localRef, sha: peeled, type };
}

/**
 * Plans what one ref update pushes. A deleted remote ref pushes no content
 * (null). A commit tip selects one rev-list range: the local tip, minus the
 * remote tip when this checkout has it (a new branch, and a force push onto
 * an unseen history, name none), minus the destination remote's tracking
 * refs, so commits that remote already published on any branch are not
 * rescanned when another branch merges them in. A tag pointing past a
 * commit carries its blob or tree target instead. A local tip git cannot
 * read throws, because an unscannable push must not pass as scanned.
 */
export function planPushedRef(
  cwd: string,
  ref: PushedRef,
  remoteRefs: readonly string[] = [],
): PushedRefPlan | null {
  if (NULL_SHA.test(ref.localSha)) return null;
  if (!objectExists(cwd, ref.localSha)) {
    throw new Error(
      `git could not read the pushed tip ${ref.localSha}; the scan fails closed instead of skipping it.`,
    );
  }
  const tagTarget = tagTargetOf(cwd, ref);
  if (tagTarget) return { range: null, tagTarget };
  const hasRemoteTip =
    !NULL_SHA.test(ref.remoteSha) && objectExists(cwd, ref.remoteSha);
  return {
    range: [
      ref.localSha,
      ...(hasRemoteTip ? [`^${ref.remoteSha}`] : []),
      ...remoteRefs.map((refName) => `^${refName}`),
    ],
    tagTarget: null,
  };
}

/**
 * Reads object blobs with one `git cat-file --batch` call, keyed by the sha
 * requests. A sha git cannot produce throws; it is never skipped.
 */
function readBlobShas(
  cwd: string,
  shas: readonly string[],
): Map<string, Buffer> {
  const blobs = new Map<string, Buffer>();
  if (shas.length === 0) return blobs;
  const output = execFileSync("git", ["cat-file", "--batch"], {
    cwd,
    input: shas.map((sha) => `${sha}\n`).join(""),
    maxBuffer: GIT_MAX_BUFFER,
  });
  let offset = 0;
  for (const sha of shas) {
    const headerEnd = output.indexOf(0x0a, offset);
    const header =
      headerEnd < 0 ? "" : output.subarray(offset, headerEnd).toString("utf8");
    const match = /^\S+ blob (\d+)$/.exec(header);
    if (!match) {
      throw new Error(
        `git could not read the blob ${sha} from the pushed commits; the scan fails closed instead of skipping it.`,
      );
    }
    const start = headerEnd + 1;
    const end = start + Number(match[1]);
    blobs.set(sha, output.subarray(start, end));
    offset = end + 1;
  }
  return blobs;
}

/**
 * Collects every file copy the pushed ranges introduce: for each plain commit
 * the ranges select, the blobs that commit adds, modifies or re-types, and
 * for each merge commit the content the merge itself introduces, which
 * differs from every parent. A secret added in one commit and removed in the
 * next stays in the first commit's diff, so it is still scanned. Fails
 * closed: a local secret env file a pushed commit adds or modifies, or a
 * blob git cannot read, throws instead of being skipped.
 */
export function collectPushRangeScanFiles(
  cwd: string,
  ranges: readonly (readonly string[])[],
): ScanSource[] {
  if (ranges.length === 0) return [];
  const gitText = (args: readonly string[]): string =>
    execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
    });

  const parentsOf = new Map<string, string[]>();
  for (const rangeArgs of ranges) {
    // Revisions go through stdin: hundreds of tracking refs on the command
    // line exceed what Windows can spawn.
    const listed = execFileSync("git", ["rev-list", "--parents", "--stdin"], {
      cwd,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
      input: rangeArgs.map((revision) => `${revision}\n`).join(""),
    });
    for (const line of listed.split("\n")) {
      if (!line) continue;
      const [sha, ...parents] = line.split(" ");
      parentsOf.set(sha, parents);
    }
  }
  if (parentsOf.size === 0) return [];

  const changed = new Map<string, [blobSha: string, relPath: string]>();
  const envPaths = new Set<string>();
  const record = (relPath: string, mode: string, blobSha: string): void => {
    if (mode === GITLINK_MODE) return;
    if (isLocalSecretEnvFile(relPath)) {
      envPaths.add(relPath);
      return;
    }
    changed.set(`${blobSha}\0${relPath}`, [blobSha, relPath]);
  };

  const linear = [...parentsOf]
    .filter(([, parents]) => parents.length < 2)
    .map(([sha]) => sha);
  if (linear.length > 0) {
    const raw = execFileSync(
      "git",
      [
        "diff-tree",
        "--stdin",
        "-r",
        "--root",
        "--no-commit-id",
        "-z",
        "--diff-filter=AMT",
        "--no-renames",
      ],
      {
        cwd,
        input: linear.map((sha) => `${sha}\n`).join(""),
        encoding: "utf8",
        maxBuffer: GIT_MAX_BUFFER,
      },
    );
    const tokens = raw.split("\0");
    for (let index = 0; index + 1 < tokens.length; index += 2) {
      const header = tokens[index];
      const relPath = normalizeRelPath(tokens[index + 1]);
      const match = /^:(\d{6}) (\d{6}) ([0-9a-f]+) ([0-9a-f]+) ([A-Z])$/.exec(
        header,
      );
      if (!match) throw new Error("Unexpected output from git diff-tree.");
      record(relPath, match[2], match[4]);
    }
  }

  const treeEntries = (
    sha: string,
  ): Map<string, [mode: string, blobSha: string]> => {
    const entries = new Map<string, [mode: string, blobSha: string]>();
    for (const entry of gitText(["ls-tree", "-r", "-z", sha]).split("\0")) {
      if (!entry) continue;
      const match = /^(\d{6}) (\w+) ([0-9a-f]+)\t([\s\S]+)$/.exec(entry);
      if (!match) throw new Error("Unexpected output from git ls-tree.");
      entries.set(normalizeRelPath(match[4]), [match[1], match[3]]);
    }
    return entries;
  };
  for (const [sha, parents] of parentsOf) {
    if (parents.length < 2) continue;
    const own = treeEntries(sha);
    const parentTrees = parents.map((parent) => treeEntries(parent));
    for (const [relPath, [mode, blobSha]] of own) {
      if (parentTrees.every((tree) => tree.get(relPath)?.[1] !== blobSha)) {
        record(relPath, mode, blobSha);
      }
    }
  }

  if (envPaths.size > 0) {
    throw new Error(
      `Local secret env file(s) are added or modified by the pushed commits: ${[...envPaths].join(", ")}. ` +
        `Remove them from the pushed commits and rerun the scan. Their content was not read.`,
    );
  }

  const blobs = readBlobShas(cwd, [
    ...new Set([...changed.values()].map(([sha]) => sha)),
  ]);
  const sources: ScanSource[] = [];
  for (const [blobSha, relPath] of changed.values()) {
    const text = decodeScannableText(blobs.get(blobSha)!);
    if (text !== undefined) sources.push([relPath, text]);
  }
  return sources;
}

/**
 * Collects what a tag pointing past a commit pushes: a blob tag's own
 * content, or every blob under a tree tag, each named by its ref. Fails
 * closed on a local secret env file a tree names, without reading it.
 */
export function collectTagTargetScanFiles(
  cwd: string,
  targets: readonly {
    ref: string;
    sha: string;
    type: "blob" | "tree";
  }[],
): ScanSource[] {
  if (targets.length === 0) return [];
  const gitText = (args: readonly string[]): string =>
    execFileSync("git", [...args], {
      cwd,
      encoding: "utf8",
      maxBuffer: GIT_MAX_BUFFER,
    });

  const entries: [blobSha: string, label: string][] = [];
  const envPaths = new Set<string>();
  for (const { ref, sha, type } of targets) {
    if (type === "blob") {
      entries.push([sha, ref]);
      continue;
    }
    for (const entry of gitText(["ls-tree", "-r", "-z", sha]).split("\0")) {
      if (!entry) continue;
      const match = /^(\d{6}) (\w+) ([0-9a-f]+)\t([\s\S]+)$/.exec(entry);
      if (!match) throw new Error("Unexpected output from git ls-tree.");
      const relPath = normalizeRelPath(match[4]);
      if (match[1] === GITLINK_MODE) continue;
      if (isLocalSecretEnvFile(relPath)) {
        envPaths.add(relPath);
        continue;
      }
      entries.push([match[3], `${ref}/${relPath}`]);
    }
  }
  if (envPaths.size > 0) {
    throw new Error(
      `Local secret env file(s) are reachable from a pushed tag: ${[...envPaths].join(", ")}. Their content was not read.`,
    );
  }
  const blobs = readBlobShas(cwd, [
    ...new Set(entries.map(([blobSha]) => blobSha)),
  ]);
  const sources: ScanSource[] = [];
  for (const [blobSha, label] of entries) {
    const text = decodeScannableText(blobs.get(blobSha)!);
    if (text !== undefined) sources.push([label, text]);
  }
  return sources;
}

export function runPrePushScan(
  cwd = process.cwd(),
  input: string,
  remoteName = "",
): number {
  try {
    const remoteRefs = remoteTrackingRefs(cwd, remoteName);
    const plans = parsePushedRefs(input)
      .map((ref) => planPushedRef(cwd, ref, remoteRefs))
      .filter((plan): plan is PushedRefPlan => plan !== null);
    const ranges = plans.flatMap((plan) => (plan.range ? [plan.range] : []));
    const tagTargets = plans.flatMap((plan) =>
      plan.tagTarget ? [plan.tagTarget] : [],
    );
    if (ranges.length === 0 && tagTargets.length === 0) {
      console.log(
        "Pre-push secret scan: no pushed ref carries new commits; nothing to scan.",
      );
      return 0;
    }
    const files = [
      ...collectPushRangeScanFiles(cwd, ranges),
      ...collectTagTargetScanFiles(cwd, tagTargets),
    ];
    const findings = scanFilesForSecrets(files);
    const code = secretScanExitCode(findings);
    if (code !== 0) {
      console.error(
        `Pre-push secret scan failed (${findings.length} finding(s) in the pushed commits; matched values are never printed).`,
      );
      console.error(formatSecretFindings(findings));
      console.error(
        `Remove the secret from the pushed commits, or use an exact fake fixture value or the ${INLINE_ALLOW_MARKER} marker on one line.`,
      );
    } else {
      console.log(
        `Pre-push secret scan OK: ${new Set(files.map(([file]) => file)).size} file(s) changed by the pushed commits checked against ${SECRET_KEY_PATTERNS.length} key patterns.`,
      );
    }
    return code;
  } catch (error) {
    console.error(
      `Pre-push secret scan failed: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 1;
  }
}

const isDirectEntry =
  Boolean(process.argv[1]) &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectEntry) {
  if (process.argv[2] === "--pre-push") {
    if (process.argv.length > 4) {
      console.error(
        `Unexpected argument(s): ${process.argv.slice(4).join(" ")}. ` +
          `Usage: bun scripts/scan-secrets.ts --pre-push <remote>`,
      );
      process.exitCode = 1;
    } else {
      process.exitCode = runPrePushScan(
        process.cwd(),
        fs.readFileSync(0, "utf8"),
        process.argv[3] ?? "",
      );
    }
  } else if (process.argv.length === 2) {
    process.exitCode = runSecretScan();
  } else {
    console.error(
      `Unknown argument(s): ${process.argv.slice(2).join(" ")}. ` +
        `Usage: bun scripts/scan-secrets.ts [--pre-push <remote>]`,
    );
    process.exitCode = 1;
  }
}
