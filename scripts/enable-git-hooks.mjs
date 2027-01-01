// Root "prepare" script: points core.hooksPath at the committed .githooks so
// the pre-push secrets scan runs. It never breaks an install: it exits 0
// without touching anything outside a git repository, when this checkout sits
// inside another repository, when core.hooksPath is already set, when the
// repository's own hooks are in use (setting hooksPath would silence them),
// or whenever git fails, and every one of those is reported.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const HOOKS_PATH = ".githooks";

const run = (args) =>
  execFileSync("git", args, {
    cwd: repoRoot,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();

const reportGitFailure = (what, error) => {
  const detail = error.stderr ? String(error.stderr).trim() : error.message;
  console.error(
    `enable-git-hooks: could not ${what} (${detail}); the pre-push secrets scan was not enabled.`,
  );
};

const samePath = (a, b) => {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
};

// Repo-ness without running git, so a repository git cannot inspect is
// reported as a git failure instead of "not a git repository".
const hasGitDirectory = (start) => {
  for (let dir = start; ;) {
    if (fs.existsSync(path.join(dir, ".git"))) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
};

let topLevel;
try {
  topLevel = run(["rev-parse", "--show-toplevel"]);
} catch (error) {
  if (hasGitDirectory(repoRoot)) {
    reportGitFailure("read the repository root", error);
  } else {
    console.log("enable-git-hooks: not a git repository; skipping hook setup.");
  }
  process.exit(0);
}
if (!samePath(topLevel, repoRoot)) {
  console.log(
    "enable-git-hooks: this checkout is inside another repository; skipping hook setup.",
  );
  process.exit(0);
}

let current;
let unset;
try {
  current = run(["config", "--get", "core.hooksPath"]);
} catch (error) {
  // Only git's own "key not set" (status 1) means the key is absent;
  // anything else is a failure that must be reported, never guessed past.
  if (error.status !== 1) {
    reportGitFailure("read core.hooksPath", error);
    process.exit(0);
  }
  current = "";
  unset = true;
}
// --get returns an explicitly empty value with status 0: the user pinned
// the default hooks folder on purpose, so it is just as off limits as any
// other value.
if (!unset) {
  console.log(
    `enable-git-hooks: core.hooksPath is already set ${
      current ? `to "${current}"` : "to the empty value"
    }; leaving it unchanged.`,
  );
  process.exit(0);
}

// Setting core.hooksPath silences the repository's own hooks, so leave it
// alone when any are active, including a linked worktree's shared hooks.
let defaultHooksDir;
try {
  defaultHooksDir = path.resolve(
    repoRoot,
    run(["rev-parse", "--git-common-dir"]),
    "hooks",
  );
} catch (error) {
  reportGitFailure("locate the repository's hooks", error);
  process.exit(0);
}
let activeHooks;
try {
  activeHooks = fs
    .readdirSync(defaultHooksDir)
    .filter((name) => !name.endsWith(".sample"));
} catch (error) {
  // A missing hooks folder just means the repository has no hooks of its
  // own. One that cannot be read (or is not a folder) must not crash the
  // install: skip the config change and say how to enable the scan by hand.
  if (error.code !== "ENOENT") {
    console.error(
      `enable-git-hooks: could not inspect the repository's hooks folder (${error.message}); ` +
        `leaving core.hooksPath alone. ` +
        `Enable the pre-push scan by hand with: git config core.hooksPath ${HOOKS_PATH}`,
    );
    process.exit(0);
  }
  activeHooks = [];
}
if (activeHooks.length > 0) {
  console.log(
    `enable-git-hooks: the repository's own hooks are in use (${activeHooks.join(", ")}); ` +
      `leaving core.hooksPath alone so they keep running. ` +
      `Enable the pre-push scan by hand with: git config core.hooksPath ${HOOKS_PATH}`,
  );
  process.exit(0);
}

try {
  run(["config", "core.hooksPath", HOOKS_PATH]);
} catch (error) {
  // A blocked config write (a stale .git/config.lock, a read-only checkout)
  // must not fail the install; the scan just stays off until it is set.
  reportGitFailure("set core.hooksPath", error);
  console.log(
    `Enable the pre-push scan by hand with: git config core.hooksPath ${HOOKS_PATH}`,
  );
  process.exit(0);
}
console.log(
  `enable-git-hooks: core.hooksPath set to "${HOOKS_PATH}" so the pre-push secrets scan runs.`,
);
