// @vitest-environment node
import { spawnSync } from "node:child_process";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

const scriptSource = fs.readFileSync(
  path.join(import.meta.dirname, "enable-git-hooks.mjs"),
  "utf8",
);

// Every git and node subprocess must run isolated from this machine's global
// and system git config, and from config injected through the environment:
// a developer or CI with core.hooksPath set globally would otherwise change
// what the script sees, and so would the tests' own verdicts.
const isolatedEnvDir = fs.mkdtempSync(
  path.join(os.tmpdir(), "kubik-hooks-env-"),
);
const emptyGlobalConfig = path.join(isolatedEnvDir, "gitconfig");
fs.writeFileSync(emptyGlobalConfig, "");

// The directory only needs to outlive the suite, never the machine.
afterAll(() => {
  fs.rmSync(isolatedEnvDir, { recursive: true, force: true });
});

const isolatedGitEnv = (): NodeJS.ProcessEnv => {
  const env = { ...process.env };
  delete env.GIT_CONFIG_COUNT;
  for (const key of Object.keys(env)) {
    if (
      key.startsWith("GIT_CONFIG_KEY_") ||
      key.startsWith("GIT_CONFIG_VALUE_")
    ) {
      delete env[key];
    }
  }
  env.GIT_CONFIG_NOSYSTEM = "1";
  env.GIT_CONFIG_GLOBAL = emptyGlobalConfig;
  return env;
};

const git = (cwd: string, args: readonly string[], input?: string): string =>
  execFileSync("git", [...args], {
    cwd,
    encoding: "utf8",
    input,
    env: isolatedGitEnv(),
  });

function makeRepo(): string {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), "kubik-hooks-"));
  git(temp, ["init", "-q"]);
  return temp;
}

/** Copies the prepare script into a throwaway repository and runs it there. */
function runPrepare(cwd: string): {
  stdout: string;
  stderr: string;
  exit: number;
} {
  fs.mkdirSync(path.join(cwd, "scripts"), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, "scripts", "enable-git-hooks.mjs"),
    scriptSource,
  );
  const result = spawnSync("node", ["scripts/enable-git-hooks.mjs"], {
    cwd,
    encoding: "utf8",
    env: isolatedGitEnv(),
  });
  return {
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    exit: result.status ?? 1,
  };
}

const hooksPath = (cwd: string): string => {
  try {
    return git(cwd, ["config", "--get", "core.hooksPath"]).trim();
  } catch {
    return "";
  }
};

const installOwnHook = (cwd: string): void => {
  fs.mkdirSync(path.join(cwd, ".git", "hooks"), { recursive: true });
  fs.writeFileSync(
    path.join(cwd, ".git", "hooks", "pre-commit"),
    "#!/bin/sh\nexit 0\n",
  );
};

describe("enable-git-hooks", () => {
  it("enables the pre-push scan in a repository with no hooks of its own", () => {
    const temp = makeRepo();
    try {
      const result = runPrepare(temp);
      expect(result.exit).toBe(0);
      expect(hooksPath(temp)).toBe(".githooks");
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("leaves a repository's own active hooks in charge and says how to enable the scan", () => {
    const temp = makeRepo();
    try {
      installOwnHook(temp);
      const result = runPrepare(temp);
      expect(result.exit).toBe(0);
      expect(result.stdout).toContain("pre-commit");
      expect(result.stdout).toContain("git config core.hooksPath .githooks");
      expect(hooksPath(temp)).toBe("");
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("keeps the shared hooks of a linked worktree running", () => {
    const main = makeRepo();
    const work = fs.mkdtempSync(path.join(os.tmpdir(), "kubik-hooks-work-"));
    try {
      git(main, [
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
        "init",
      ]);
      installOwnHook(main);
      git(main, ["worktree", "add", "-q", "--detach", work]);
      const result = runPrepare(work);
      expect(result.exit).toBe(0);
      expect(result.stdout).toContain("pre-commit");
      expect(hooksPath(work)).toBe("");
    } finally {
      fs.rmSync(work, { recursive: true, force: true });
      fs.rmSync(main, { recursive: true, force: true });
    }
  });

  it("reports a core.hooksPath it cannot write and still exits 0", () => {
    const temp = makeRepo();
    try {
      fs.writeFileSync(path.join(temp, ".git", "config.lock"), "");
      const result = runPrepare(temp);
      expect(result.exit).toBe(0);
      expect(result.stderr).toContain("could not set core.hooksPath");
      expect(result.stdout).toContain("git config core.hooksPath .githooks");
      expect(hooksPath(temp)).toBe("");
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("leaves an explicitly empty core.hooksPath alone", () => {
    const temp = makeRepo();
    try {
      git(temp, ["config", "core.hooksPath", ""]);
      const result = runPrepare(temp);
      expect(result.exit).toBe(0);
      expect(result.stdout).toContain("already set");
      expect(result.stdout).toContain("empty");
      // Still present and still empty, not overwritten with .githooks.
      expect(hooksPath(temp)).toBe("");
      expect(() =>
        git(temp, ["config", "--get", "core.hooksPath"]),
      ).not.toThrow();
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("warns and skips when the hooks folder cannot be inspected", () => {
    const temp = makeRepo();
    try {
      fs.rmSync(path.join(temp, ".git", "hooks"), {
        recursive: true,
        force: true,
      });
      fs.writeFileSync(path.join(temp, ".git", "hooks"), "not a directory");
      const result = runPrepare(temp);
      expect(result.exit).toBe(0);
      expect(result.stderr).toContain("could not inspect");
      expect(result.stderr).toContain("git config core.hooksPath .githooks");
      expect(hooksPath(temp)).toBe("");
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("treats a missing hooks folder as no hooks of the repository's own", () => {
    const temp = makeRepo();
    try {
      fs.rmSync(path.join(temp, ".git", "hooks"), {
        recursive: true,
        force: true,
      });
      const result = runPrepare(temp);
      expect(result.exit).toBe(0);
      expect(hooksPath(temp)).toBe(".githooks");
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });

  it("reports a repository it cannot inspect instead of calling it not a repository", () => {
    const temp = makeRepo();
    try {
      fs.appendFileSync(path.join(temp, ".git", "config"), "[broken\n");
      const result = runPrepare(temp);
      expect(result.exit).toBe(0);
      expect(result.stdout).not.toContain("not a git repository");
      expect(result.stderr).not.toBe("");
      expect(hooksPath(temp)).toBe("");
    } finally {
      fs.rmSync(temp, { recursive: true, force: true });
    }
  });
});
