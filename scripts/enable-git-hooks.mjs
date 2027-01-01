// Root "prepare" script: points core.hooksPath at the committed .githooks so
// the pre-push secrets scan runs. Exits 0 without touching anything outside a
// git repository, when the repository root is not this checkout, or when
// core.hooksPath is already set, so installs, npm pack and CI are never broken.
import { execFileSync } from "node:child_process";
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
    stdio: ["ignore", "pipe", "ignore"],
  }).trim();

const samePath = (a, b) => {
  const left = path.resolve(a);
  const right = path.resolve(b);
  return process.platform === "win32"
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
};

let topLevel;
try {
  topLevel = run(["rev-parse", "--show-toplevel"]);
} catch {
  console.log("enable-git-hooks: not a git repository; skipping hook setup.");
  process.exit(0);
}
if (!samePath(topLevel, repoRoot)) {
  console.log(
    "enable-git-hooks: this checkout is inside another repository; skipping hook setup.",
  );
  process.exit(0);
}

let current;
try {
  current = run(["config", "--get", "core.hooksPath"]);
} catch {
  current = "";
}
if (current) {
  console.log(
    `enable-git-hooks: core.hooksPath is already set to "${current}"; leaving it unchanged.`,
  );
  process.exit(0);
}

run(["config", "core.hooksPath", HOOKS_PATH]);
console.log(
  `enable-git-hooks: core.hooksPath set to "${HOOKS_PATH}" so the pre-push secrets scan runs.`,
);
