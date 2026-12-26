// @vitest-environment node
import { describe, expect, it } from "vitest";
import { formatHelp, parseCliArgs, SESSION_SUBCOMMANDS } from "./args.js";
import { CliError } from "./errors.js";

function expectBadRequest(argv: readonly string[]): void {
  expect(() => parseCliArgs(argv)).toThrow(CliError);
  expect(() => parseCliArgs(argv)).toThrow(
    expect.objectContaining({ code: "bad_request", hint: expect.any(String) }),
  );
}

describe("parseCliArgs global flags and dispatch", () => {
  it("accepts global flags at any position before --", () => {
    const before = parseCliArgs([
      "--json",
      "--mode",
      "remote",
      "--base-url",
      "https://api.example.com",
      "status",
    ]);
    expect(before).toMatchObject({
      json: true,
      mode: "remote",
      baseUrl: "https://api.example.com",
      command: "status",
    });

    const middleAndEnd = parseCliArgs([
      "run",
      "echo",
      "--size",
      "small",
      "--json",
      "world",
      "--mode=standalone",
      "--base-url",
      "https://api2.example.com",
    ]);
    expect(middleAndEnd.json).toBe(true);
    expect(middleAndEnd.mode).toBe("standalone");
    expect(middleAndEnd.baseUrl).toBe("https://api2.example.com");
    expect(middleAndEnd.flags.size).toBe("small");
    expect(middleAndEnd.commandText).toBe("echo world");
  });

  it("supports --help/-h, --version/-V, and the help command", () => {
    expect(parseCliArgs(["--version"]).version).toBe(true);
    expect(parseCliArgs(["run", "-V"]).version).toBe(true);
    const help = parseCliArgs(["run", "--help"]);
    expect(help.help).toBe(true);
    expect(help.helpTopic).toBe("run");
    const shortHelp = parseCliArgs(["-h", "session", "exec"]);
    expect(shortHelp.help).toBe(true);
    expect(shortHelp.helpTopic).toBe("session exec");
    const helpCmd = parseCliArgs(["help", "race"]);
    expect(helpCmd.help).toBe(true);
    expect(helpCmd.helpTopic).toBe("race");
    // Help bypasses missing required positional errors.
    expect(parseCliArgs(["run", "--help"]).help).toBe(true);
    expect(parseCliArgs(["session", "--help"]).help).toBe(true);
  });

  it("handles bare invocation as undefined command (help shown by entrypoint)", () => {
    const parsed = parseCliArgs([]);
    expect(parsed.command).toBeUndefined();
    expect(parsed.json).toBe(false);
    expect(parsed.version).toBe(false);
  });

  it("handles -- terminator, run get/kill subcommands, and the get escape", () => {
    expect(parseCliArgs(["run", "get", "run_123"])).toMatchObject({
      command: "run",
      subcommand: "get",
      positionals: ["run_123"],
    });
    expect(parseCliArgs(["run", "kill", "run_123"])).toMatchObject({
      command: "run",
      subcommand: "kill",
      positionals: ["run_123"],
    });

    const escaped = parseCliArgs(["run", "--", "get", "something"]);
    expect(escaped.subcommand).toBe("create");
    expect(escaped.commandText).toBe("get something");

    const afterDash = parseCliArgs([
      "run",
      "--json",
      "--",
      "echo",
      "--json",
      "-n",
    ]);
    expect(afterDash.json).toBe(true);
    expect(afterDash.commandText).toBe("echo --json -n");

    expect(parseCliArgs(["race", "get", "race_1"])).toMatchObject({
      command: "race",
      subcommand: "get",
      positionals: ["race_1"],
    });

    expectBadRequest(["run", "get"]);
    expectBadRequest(["run", "get", "a", "b"]);
    expectBadRequest(["run"]);
    expectBadRequest(["race"]);
  });
});

describe("parseCliArgs flag validation and command surface", () => {
  it("supports repeatable and comma-separated --require and --providers with deduplication", () => {
    const parsed = parseCliArgs([
      "run",
      "--require",
      "ports,gpu",
      "--require",
      "custom-image",
      "--require",
      "gpu",
      "true",
    ]);
    expect(parsed.flags.require).toEqual(["ports", "gpu", "custom-image"]);

    const race = parseCliArgs([
      "race",
      "--providers",
      "daytona,instabox",
      "--providers",
      "daytona,luxor",
      "true",
    ]);
    expect(race.flags.providers).toEqual(["daytona", "instabox", "luxor"]);

    expectBadRequest(["run", "--require", "nonexistent-cap", "true"]);
    expectBadRequest(["run", "--providers", "daytona,unknown", "true"]);
    expectBadRequest(["race", "--providers", "daytona", "true"]);
    expectBadRequest([
      "race",
      "--providers",
      "daytona,blaxel,instabox,boxd,luxor",
      "true",
    ]);
  });

  it("strictly validates enums, positive integers, ports, and missing option values", () => {
    expectBadRequest(["run", "--size", "huge", "true"]);
    expectBadRequest(["run", "--policy", "random", "true"]);
    expectBadRequest(["run", "--runtime", "sh", "true"]);
    expectBadRequest(["run", "--provider", "aws", "true"]);
    expectBadRequest(["run", "--timeout-seconds", "abc", "true"]);
    expectBadRequest(["run", "--timeout-seconds", "1.5", "true"]);
    expectBadRequest(["run", "--timeout-seconds", "0", "true"]);
    expectBadRequest(["run", "--ttl", "-5", "true"]);
    expectBadRequest(["session", "preview", "s1", "--port", "70000"]);
    expectBadRequest(["session", "preview", "s1", "--access", "anyone"]);
    expectBadRequest(["session", "list", "--limit", "0"]);
    expectBadRequest(["session", "list", "--limit", "2.5"]);
    expectBadRequest(["run", "--size"]);
    expectBadRequest(["run", "true", "--mode"]);
    expectBadRequest(["run", "true", "--mode", "cloud"]);
    expectBadRequest(["run", "true", "--visibility", "internal"]);

    const ok = parseCliArgs([
      "plan",
      "session",
      "--size",
      "xlarge",
      "--policy",
      "fastest",
      "--timeout",
      "90",
      "--ttl",
      "3600",
    ]);
    expect(ok.flags).toMatchObject({
      size: "xlarge",
      policy: "fastest",
      timeoutSeconds: 90,
      ttlSeconds: 3600,
    });
  });

  it("rejects unknown commands, unknown flags, and misplaced positionals", async () => {
    expectBadRequest(["deploy"]);
    expectBadRequest(["providers", "--check"]);
    expectBadRequest(["status", "extra"]);
    expectBadRequest(["providers", "extra"]);
    expectBadRequest(["--", "status"]);
    expectBadRequest(["run", "true", "--unknown-flag"]);
    // --check is only valid on status.
    expectBadRequest(["run", "true", "--check"]);

    await expect(
      Promise.resolve().then(() => parseCliArgs(["nope"])),
    ).rejects.toThrow(CliError);
  });

  it("parses status --check and plan <run|race|session>", () => {
    expect(parseCliArgs(["status", "--check"])).toMatchObject({
      command: "status",
      flags: { check: true },
    });
    expect(parseCliArgs(["status"])).toMatchObject({
      command: "status",
      flags: {},
    });

    for (const kind of ["run", "race", "session"] as const) {
      const parsed = parseCliArgs(["plan", kind, "echo", "ok"]);
      expect(parsed.command).toBe("plan");
      expect(parsed.subcommand).toBe(kind);
      expect(parsed.commandText).toBe("echo ok");
    }
    expectBadRequest(["plan"]);
    expectBadRequest(["plan", "bogus"]);
  });

  it("dispatches all session subcommands and session cmd actions strictly", () => {
    for (const sub of SESSION_SUBCOMMANDS) {
      const extraArgs: Record<string, string[]> = {
        get: ["s1"],
        exec: ["s1", "echo", "hi"],
        start: ["s1", "echo", "hi"],
        cmd: ["get", "s1", "c1"],
        preview: ["s1", "8080"],
        read: ["s1", "/tmp/a.txt"],
        write: ["s1", "/tmp/a.txt"],
        renew: ["s1"],
        close: ["s1"],
        kill: ["s1"],
      };
      const argv = ["session", sub, ...(extraArgs[sub] ?? [])];
      const parsed = parseCliArgs(argv);
      expect(parsed.command).toBe("session");
      expect(parsed.subcommand).toBe(sub);
    }

    const exec = parseCliArgs(["session", "exec", "s1", "echo", "hello"]);
    expect(exec.positionals).toEqual(["s1", "echo", "hello"]);
    expect(exec.commandText).toBe("echo hello");

    const cmdWait = parseCliArgs([
      "session",
      "cmd",
      "wait",
      "s1",
      "c1",
      "--wait-timeout-ms",
      "5000",
    ]);
    expect(cmdWait.action).toBe("wait");
    expect(cmdWait.flags.waitTimeoutMs).toBe(5000);

    expect(parseCliArgs(["session", "preview", "s1", "8080"]).flags.port).toBe(
      8080,
    );
    expect(
      parseCliArgs([
        "session",
        "exec",
        "s1",
        "node",
        "app.js",
        "--cwd",
        "/tmp/app",
        "--timeout",
        "120",
      ]).flags,
    ).toMatchObject({ cwd: "/tmp/app", timeoutSeconds: 120 });
    expect(
      parseCliArgs([
        "session",
        "cmd",
        "wait",
        "s1",
        "c1",
        "--wait-timeout",
        "9000",
      ]).flags.waitTimeoutMs,
    ).toBe(9000);
    expect(
      parseCliArgs(["session", "list", "--status", "ready", "--limit", "5"])
        .flags,
    ).toMatchObject({ status: "ready", limit: 5 });
    expect(
      parseCliArgs([
        "session",
        "read",
        "s1",
        "/tmp/out.bin",
        "--out",
        "out.bin",
        "--max-bytes",
        "2048",
      ]).flags,
    ).toMatchObject({ outPath: "out.bin", maxBytes: 2048 });
    expect(
      parseCliArgs(["session", "write", "s1", "/tmp/in.bin", "--in", "in.bin"])
        .flags.inPath,
    ).toBe("in.bin");
    expect(
      parseCliArgs(["session", "create", "--no-wait", "--visibility", "public"])
        .flags,
    ).toMatchObject({ wait: false, visibility: "public" });

    expectBadRequest(["session"]);
    expectBadRequest(["session", "unknown"]);
    expectBadRequest(["session", "cmd"]);
    expectBadRequest(["session", "cmd", "bogus"]);
    expectBadRequest(["session", "get"]);
    expectBadRequest(["session", "get", "a", "b"]);
    expectBadRequest(["session", "create", "unexpected"]);
    expectBadRequest(["session", "exec", "only-session-id"]);
    expectBadRequest(["session", "preview", "s1"]);
    expectBadRequest(["session", "preview", "s1", "0"]);
    expectBadRequest(["session", "cmd", "get", "s1"]);
    expectBadRequest(["session", "cmd", "get", "s1", "c1", "extra"]);
    expectBadRequest(["session", "write", "s1"]);
    expectBadRequest(["session", "write", "s1", "/tmp/a", "inline content"]);
    expectBadRequest(["session", "list", "--status", "bogus"]);
    expectBadRequest(["session", "read", "s1", "/tmp/a", "--max-bytes", "0"]);
    expectBadRequest(["session", "list", "--cursor", "abc"]);
  });
});

describe("formatHelp", () => {
  it("returns root and topic help with zero em dashes", () => {
    const root = formatHelp();
    for (const cmd of [
      "status",
      "providers",
      "plan",
      "run",
      "race",
      "session",
    ]) {
      expect(root).toContain(cmd);
    }
    for (const flag of [
      "--json",
      "--mode",
      "--base-url",
      "--help",
      "--version",
    ]) {
      expect(root).toContain(flag);
    }

    for (const topic of [
      undefined,
      "status",
      "providers",
      "plan",
      "run",
      "race",
      "session",
      "session create",
      "session exec",
      "session cmd",
      "unknown-topic",
    ]) {
      const text = formatHelp(topic);
      expect(text.length).toBeGreaterThan(50);
      expect(text).not.toContain("\u2014");
    }
  });
});
