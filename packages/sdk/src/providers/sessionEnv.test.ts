import { describe, expect, it } from "vitest";
import { KubikError } from "../errors.js";
import type { SessionSandboxHandle } from "./adapter.js";
import {
  MAX_SESSION_ENV_BYTES,
  MAX_SESSION_ENV_VARS,
  SESSION_ENV_DIR,
  SESSION_ENV_FILE,
  SESSION_SECRET_NAMES_FILE,
  cleanupDetachedCommandSecrets,
  detachedCommandSecretsFile,
  hashSessionEnvPayload,
  parsePosixEnvExports,
  parseSessionEnvPayload,
  posixSingleQuote,
  recoverSessionSecrets,
  renderPosixEnvExports,
  scrubKubikError,
  wrapCommandWithEnv,
  writeDetachedCommandSecretsToSandbox,
  writeSessionEnvToSandbox,
  type ValidatedEnvPayload,
} from "./sessionEnv.js";

const RESERVED_NAMES = [
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "LD_DEBUG",
  "BASH_ENV",
  "ENV",
  "IFS",
  "SHELLOPTS",
  "BASHOPTS",
  "PROMPT_COMMAND",
  "CDPATH",
  "GLOBIGNORE",
  "FPATH",
  "ZDOTDIR",
  "__proto__",
  "constructor",
  "prototype",
];

function expectInvalid(env: unknown, secrets: unknown): string {
  const result = parseSessionEnvPayload(env, secrets);
  expect(result.ok).toBe(false);
  if (result.ok) {
    throw new Error("expected invalid payload");
  }
  return result.message;
}

describe("parseSessionEnvPayload", () => {
  it("accepts undefined and empty inputs", () => {
    for (const [env, secrets] of [
      [undefined, undefined],
      [{}, {}],
      [undefined, {}],
      [{}, undefined],
    ] as const) {
      const result = parseSessionEnvPayload(env, secrets);
      expect(result.ok).toBe(true);
      if (!result.ok) continue;
      expect(result.value.envNames).toEqual([]);
      expect(result.value.secretNames).toEqual([]);
      expect(result.value.totalBytes).toBe(0);
      expect(result.value.env).toBeUndefined();
      expect(result.value.secrets).toBeUndefined();
    }
  });

  it("accepts valid names and sorts envNames and secretNames", () => {
    const result = parseSessionEnvPayload(
      { ZETA: "1", _alpha: "2", Beta_2: "3" },
      { TOKEN: "secret-value" },
    );
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.envNames).toEqual(["Beta_2", "ZETA", "_alpha"]);
    expect(result.value.secretNames).toEqual(["TOKEN"]);
    expect(result.value.env).toEqual({ ZETA: "1", _alpha: "2", Beta_2: "3" });
    expect(result.value.secrets).toEqual({ TOKEN: "secret-value" });
    expect(result.value.totalBytes).toBe(
      "ZETA".length +
        1 +
        "_alpha".length +
        1 +
        "Beta_2".length +
        1 +
        "TOKEN".length +
        "secret-value".length,
    );
  });

  it.each([
    "1STARTS_WITH_DIGIT",
    "HAS-DASH",
    "HAS DOT",
    "has space",
    "",
    "UPPER(lower)",
    "Unicode_é",
  ])("rejects invalid variable name %j", (name) => {
    const message = expectInvalid({ [name]: "x" }, undefined);
    expect(message).toContain("name");
  });

  it.each(RESERVED_NAMES)("rejects reserved name %s", (name) => {
    const message = expectInvalid({ [name]: "x" }, undefined);
    expect(message).toContain(name);
    expect(message).toContain("reserved");
  });

  it.each(["DYLD_INSERT_LIBRARIES", "DYLD_", "KUBIK_API_KEY", "KUBIK_"])(
    "rejects reserved prefix name %s",
    (name) => {
      const message = expectInvalid(undefined, { [name]: "x" });
      expect(message).toContain(name);
      expect(message).toContain("reserved");
    },
  );

  it("accepts names that merely contain reserved substrings", () => {
    const result = parseSessionEnvPayload(
      { MY_LD_PRELOAD: "ok", ENVIRONMENT: "ok", KUBIK: "ok" },
      undefined,
    );
    expect(result.ok).toBe(true);
  });

  it("rejects non-object inputs", () => {
    for (const bad of [null, 42, "string", ["a"], true]) {
      expect(expectInvalid(bad, undefined)).toContain("plain object");
      expect(expectInvalid(undefined, bad)).toContain("plain object");
    }
  });

  it("rejects __proto__ from JSON.parse without polluting Object.prototype", () => {
    const parsed: unknown = JSON.parse('{"__proto__":"x"}');
    const message = expectInvalid(parsed, undefined);
    expect(message).toContain("__proto__");
    expect(message).toContain("reserved");
    // The rejected assignment never mutated the global prototype.
    expect(({} as Record<string, unknown>).x).toBeUndefined();
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype).not.toHaveProperty("x");
  });

  it("rejects class instances that are not plain objects", () => {
    for (const bad of [new Date(), new Map(), new RegExp("x"), /x/]) {
      const message = expectInvalid(bad, undefined);
      expect(message).toContain("plain object");
      expect(expectInvalid(undefined, bad)).toContain("plain object");
    }
  });

  it("accepts Object.create(null) payloads and builds null-safe records", () => {
    const nullProto = Object.create(null);
    nullProto.KEY = "value";
    const result = parseSessionEnvPayload(nullProto, undefined);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.env).toEqual({ KEY: "value" });
    expect(Object.getPrototypeOf(result.value.env)).toBe(Object.prototype);
  });

  it("rejects non-string values without echoing them", () => {
    const message = expectInvalid({ KEY: 12345 }, undefined);
    expect(message).toContain("KEY");
    expect(message).not.toContain("12345");
  });

  it("rejects NUL bytes in values without echoing the value", () => {
    const secretValue = "super-secret\0value";
    const message = expectInvalid(undefined, { API_KEY: secretValue });
    expect(message).toContain("API_KEY");
    expect(message).toContain("NUL");
    expect(message).not.toContain("super-secret");
  });

  it("rejects keys present in both env and secrets, naming only the key", () => {
    const message = expectInvalid(
      { SHARED: "plain-value" },
      { SHARED: "top-secret-value" },
    );
    expect(message).toContain("SHARED");
    expect(message).toContain("both");
    expect(message).not.toContain("plain-value");
    expect(message).not.toContain("top-secret-value");
  });

  it("enforces the combined variable count cap", () => {
    const env: Record<string, string> = {};
    for (let i = 0; i < MAX_SESSION_ENV_VARS; i += 1) {
      env[`VAR_${i}`] = "x";
    }
    const atCap = parseSessionEnvPayload(env, undefined);
    expect(atCap.ok).toBe(true);

    const message = expectInvalid(env, { EXTRA: "x" });
    expect(message).toContain(String(MAX_SESSION_ENV_VARS + 1));
    expect(message).toContain(String(MAX_SESSION_ENV_VARS));
  });

  it("enforces the combined UTF-8 byte cap", () => {
    const bigValue = "é".repeat(40_000); // 80,000 bytes in UTF-8
    const message = expectInvalid(undefined, { BIG: bigValue });
    expect(message).toContain("bytes");
    expect(message).not.toContain(bigValue);

    const exactFit = "a".repeat(MAX_SESSION_ENV_BYTES - "KEY".length);
    const okResult = parseSessionEnvPayload({ KEY: exactFit }, undefined);
    expect(okResult.ok).toBe(true);
    if (!okResult.ok) return;
    expect(okResult.value.totalBytes).toBe(MAX_SESSION_ENV_BYTES);

    const oneOver = parseSessionEnvPayload({ KEY: exactFit + "a" }, undefined);
    expect(oneOver.ok).toBe(false);
  });

  it("never includes secret values in any error message", () => {
    const secretValue = "sk-live-9f8e7d6c5b4a";
    const attempts: Array<[unknown, unknown]> = [
      [{ "BAD-NAME": secretValue }, undefined],
      [{ KEY: secretValue }, { KEY: secretValue }],
      [undefined, { LD_PRELOAD: secretValue }],
      [undefined, { KEY: 42 }],
      [undefined, { KEY: `nul\0${secretValue}` }],
    ];
    for (const [env, secrets] of attempts) {
      const message = expectInvalid(env, secrets);
      expect(message).not.toContain(secretValue);
    }
  });
});

describe("hashSessionEnvPayload", () => {
  it("returns undefined when both records are empty", async () => {
    await expect(
      hashSessionEnvPayload({ env: undefined, secrets: undefined }),
    ).resolves.toBeUndefined();
    await expect(
      hashSessionEnvPayload({ env: {}, secrets: {} }),
    ).resolves.toBeUndefined();
  });

  it("is invariant to key order", async () => {
    const a = await hashSessionEnvPayload({
      env: { B: "2", A: "1" },
      secrets: { Y: "s2", X: "s1" },
    });
    const b = await hashSessionEnvPayload({
      env: { A: "1", B: "2" },
      secrets: { X: "s1", Y: "s2" },
    });
    expect(a).toBe(b);
    expect(a).toMatch(/^[0-9a-f]{64}$/);
  });

  it("changes when any name or value changes", async () => {
    const base = await hashSessionEnvPayload({ env: { A: "1" } });
    const changedValue = await hashSessionEnvPayload({ env: { A: "2" } });
    const changedName = await hashSessionEnvPayload({ env: { B: "1" } });
    const movedToSecrets = await hashSessionEnvPayload({
      secrets: { A: "1" },
    });
    expect(base).not.toBe(changedValue);
    expect(base).not.toBe(changedName);
    expect(base).not.toBe(movedToSecrets);
  });
});

describe("posixSingleQuote and renderPosixEnvExports", () => {
  it("wraps values in single quotes", () => {
    expect(posixSingleQuote("hello")).toBe("'hello'");
    expect(posixSingleQuote("")).toBe("''");
  });

  it("escapes embedded single quotes as '\\''", () => {
    expect(posixSingleQuote("a'b")).toBe("'a'\\''b'");
    expect(posixSingleQuote("'")).toBe("''\\'''");
  });

  it("renders export lines sorted by key with trailing newlines", () => {
    expect(renderPosixEnvExports({ B: "2", A: "1" })).toBe(
      "export A='1'\nexport B='2'\n",
    );
    expect(renderPosixEnvExports({})).toBe("");
  });
});

describe("parsePosixEnvExports", () => {
  it("round-trips tricky values through renderPosixEnvExports", () => {
    const cases: Record<string, string> = {
      SIMPLE: "hello world",
      QUOTE: "a'b",
      ONLY_QUOTE: "'",
      TRAILING_QUOTE: "a'",
      LEADING_QUOTE: "'a",
      MULTILINE: "line1\nline2\nline3",
      PEM: "-----BEGIN RSA PRIVATE KEY-----\nMIIEow==\n-----END RSA PRIVATE KEY-----",
      DOLLAR: "$(rm -rf /) `whoami` $HOME ${USER}",
      BACKSLASH_QUOTE: "a\\'b",
      EMPTY: "",
      UNICODE: "héllo wörld ✓ 日本語",
      SPACES: "  padded  ",
      NEWLINE_END: "ends with newline\n",
      CRLF: "a\r\nb",
      DOUBLE_QUOTE: 'say "hi"',
    };
    const script = renderPosixEnvExports(cases);
    expect(parsePosixEnvExports(script)).toEqual(cases);
  });

  it("parses multiple entries and ignores blank lines", () => {
    const script = "\n\nexport A='1'\n\nexport B='two'\n\n";
    expect(parsePosixEnvExports(script)).toEqual({ A: "1", B: "two" });
  });

  it("returns an empty record for empty or garbage input", () => {
    expect(parsePosixEnvExports("")).toEqual({});
    expect(parsePosixEnvExports("not an export\n")).toEqual({});
    expect(parsePosixEnvExports("export BROKEN\n")).toEqual({});
  });

  it("stops gracefully at malformed entries", () => {
    const script = "export A='1'\nexport 1BAD='x'\nexport B='2'\n";
    expect(parsePosixEnvExports(script)).toEqual({ A: "1" });
  });
});

describe("wrapCommandWithEnv", () => {
  it("returns the command unchanged when there is nothing to prepend", () => {
    expect(wrapCommandWithEnv("echo hi", {})).toBe("echo hi");
    expect(wrapCommandWithEnv("echo hi", { env: {}, secrets: {} })).toBe(
      "echo hi",
    );
    expect(wrapCommandWithEnv("echo hi", { loadSessionEnv: false })).toBe(
      "echo hi",
    );
  });

  it("prepends only the session env load when loadSessionEnv is set", () => {
    expect(wrapCommandWithEnv("echo hi", { loadSessionEnv: true })).toBe(
      `[ -r '${SESSION_ENV_FILE}' ] && . '${SESSION_ENV_FILE}'\necho hi`,
    );
  });

  it("applies per-command env before secrets, each sorted", () => {
    const wrapped = wrapCommandWithEnv("echo hi", {
      env: { Z: "1", A: "2" },
      secrets: { TOKEN: "s3cr3t" },
    });
    expect(wrapped).toBe(
      "export A='2'\nexport Z='1'\nexport TOKEN='s3cr3t'\necho hi",
    );
  });

  it("combines session load with per-command exports", () => {
    const wrapped = wrapCommandWithEnv("echo hi", {
      loadSessionEnv: true,
      secrets: { KEY: "v" },
    });
    expect(wrapped).toBe(
      `[ -r '${SESSION_ENV_FILE}' ] && . '${SESSION_ENV_FILE}'\nexport KEY='v'\necho hi`,
    );
  });

  it("preserves multiline commands verbatim at the end", () => {
    const command = "line1\nline2\nline3";
    const wrapped = wrapCommandWithEnv(command, {
      env: { A: "1" },
    });
    expect(wrapped.endsWith(command)).toBe(true);
    expect(wrapped).toBe("export A='1'\nline1\nline2\nline3");
  });

  it("escapes single quotes in per-command values", () => {
    const wrapped = wrapCommandWithEnv("echo hi", {
      secrets: { KEY: "it's" },
    });
    expect(wrapped).toBe("export KEY='it'\\''s'\necho hi");
  });
});

describe("detachedCommandSecretsFile", () => {
  it("keeps safe command ids unchanged", () => {
    expect(detachedCommandSecretsFile("cmd_1_abc123")).toBe(
      `${SESSION_ENV_DIR}/cmd-cmd_1_abc123.secrets.json`,
    );
  });

  it("sanitizes unsafe characters to underscores", () => {
    expect(detachedCommandSecretsFile("../../etc/passwd")).toBe(
      `${SESSION_ENV_DIR}/cmd-______etc_passwd.secrets.json`,
    );
    expect(detachedCommandSecretsFile("a/b\\c:d")).toBe(
      `${SESSION_ENV_DIR}/cmd-a_b_c_d.secrets.json`,
    );
  });
});

interface RecordedGuestCall {
  kind: "exec" | "writeFile" | "readFile";
  command?: string;
  path?: string;
  bytes?: Uint8Array;
  maxBytes?: number;
}

function makeMockGuestHandle(options: {
  files?: Record<string, string>;
  execError?: Error;
  readError?: Error;
  /** Exit codes per exec call index; missing entries default to 0. */
  execExitCodes?: number[];
}): {
  handle: SessionSandboxHandle;
  calls: RecordedGuestCall[];
} {
  const calls: RecordedGuestCall[] = [];
  const files = new Map<string, Uint8Array>();
  for (const [path, content] of Object.entries(options.files ?? {})) {
    files.set(path, new TextEncoder().encode(content));
  }
  let execIndex = 0;
  const handle: SessionSandboxHandle = {
    nativeId: "mock_guest",
    async exec(command) {
      calls.push({ kind: "exec", command });
      if (options.execError) {
        throw options.execError;
      }
      const exitCode = options.execExitCodes?.[execIndex] ?? 0;
      execIndex += 1;
      return { exitCode, stdout: "", stderr: "", durationMs: 1 };
    },
    async kill() {},
    async startDetached() {
      return { remoteCommandRef: "ref" };
    },
    async pollDetached() {
      return {
        status: "exited",
        exitCode: 0,
        stdoutChunk: "",
        stderrChunk: "",
        nextStdoutOffset: 0,
        nextStderrOffset: 0,
      };
    },
    async killDetached() {},
    async writeFile(path, bytes) {
      calls.push({ kind: "writeFile", path, bytes });
      files.set(path, bytes);
    },
    async readFile(path, maxBytes) {
      calls.push({ kind: "readFile", path, maxBytes });
      if (options.readError) {
        throw options.readError;
      }
      const bytes = files.get(path);
      if (!bytes) {
        throw new Error(`missing file: ${path}`);
      }
      // Real adapters refuse files larger than the requested cap.
      if (bytes.byteLength > maxBytes) {
        throw new Error(`file exceeds max bytes (${maxBytes})`);
      }
      return bytes;
    },
    async uploadArchive() {},
    async downloadArchive() {
      return new Uint8Array(0);
    },
    async renewTtl() {
      return { providerRenewed: true };
    },
  };
  return { handle, calls };
}

function validatedPayload(
  env: Record<string, string> | undefined,
  secrets: Record<string, string> | undefined,
): ValidatedEnvPayload {
  const result = parseSessionEnvPayload(env, secrets);
  if (!result.ok) {
    throw new Error(`unexpected invalid payload: ${result.message}`);
  }
  return result.value;
}

describe("writeSessionEnvToSandbox", () => {
  it("is a no-op when the payload has no variables", async () => {
    const { handle, calls } = makeMockGuestHandle({});
    await writeSessionEnvToSandbox(
      handle,
      validatedPayload(undefined, undefined),
    );
    expect(calls).toEqual([]);
  });

  it("creates the 0700 directory, writes env.sh, and chmods 600", async () => {
    const { handle, calls } = makeMockGuestHandle({});
    await writeSessionEnvToSandbox(
      handle,
      validatedPayload({ A: "1" }, { TOKEN: "s3cr3t" }),
    );

    const execCommands = calls
      .filter((c) => c.kind === "exec")
      .map((c) => c.command);
    expect(execCommands[0]).toBe(
      `mkdir -p '${SESSION_ENV_DIR}' && chmod 700 '${SESSION_ENV_DIR}'`,
    );
    expect(execCommands[1]).toBe(
      `chmod 700 '${SESSION_ENV_DIR}' && chmod 600 '${SESSION_ENV_FILE}' '${SESSION_SECRET_NAMES_FILE}'`,
    );

    const writes = calls.filter((c) => c.kind === "writeFile");
    expect(writes.map((c) => c.path)).toEqual([
      SESSION_ENV_FILE,
      SESSION_SECRET_NAMES_FILE,
    ]);
    const envScript = new TextDecoder().decode(writes[0].bytes);
    expect(envScript).toBe("export A='1'\nexport TOKEN='s3cr3t'\n");
    const namesFile = new TextDecoder().decode(writes[1].bytes);
    expect(JSON.parse(namesFile)).toEqual(["TOKEN"]);
  });

  it("re-applies chmod 700 to the directory after writeFile", async () => {
    const { handle, calls } = makeMockGuestHandle({});
    await writeSessionEnvToSandbox(
      handle,
      validatedPayload({ A: "1" }, { TOKEN: "s3cr3t" }),
    );
    // The final permission command must run after the file writes so
    // adapters that create parent folders with 0755 cannot leave the
    // directory world-readable.
    const lastWriteIndex = calls.map((c) => c.kind).lastIndexOf("writeFile");
    const finalExecIndex = calls.map((c) => c.kind).lastIndexOf("exec");
    expect(finalExecIndex).toBeGreaterThan(lastWriteIndex);
    expect(calls[finalExecIndex].command).toContain(
      `chmod 700 '${SESSION_ENV_DIR}'`,
    );
  });

  it("fails loudly when the mkdir or chmod exec exits non-zero", async () => {
    const secret = "s3cr3t";
    const mkdirFails = makeMockGuestHandle({ execExitCodes: [1] });
    const mkdirError = await writeSessionEnvToSandbox(
      mkdirFails.handle,
      validatedPayload({ A: "1" }, { TOKEN: secret }),
    ).catch((error: unknown) => error);
    expect(mkdirError).toBeInstanceOf(Error);
    expect((mkdirError as Error).message).toMatch(
      /session env directory.*exit code 1/,
    );
    expect((mkdirError as Error).message).not.toContain(secret);

    const chmodFails = makeMockGuestHandle({ execExitCodes: [0, 2] });
    const chmodError = await writeSessionEnvToSandbox(
      chmodFails.handle,
      validatedPayload({ A: "1" }, { TOKEN: secret }),
    ).catch((error: unknown) => error);
    expect(chmodError).toBeInstanceOf(Error);
    expect((chmodError as Error).message).toMatch(
      /file permissions.*exit code 2/,
    );
    expect((chmodError as Error).message).not.toContain(secret);
  });

  it("skips secret-names.json when there are no secrets", async () => {
    const { handle, calls } = makeMockGuestHandle({});
    await writeSessionEnvToSandbox(
      handle,
      validatedPayload({ A: "1" }, undefined),
    );
    const writes = calls.filter((c) => c.kind === "writeFile");
    expect(writes.map((c) => c.path)).toEqual([SESSION_ENV_FILE]);
    const execCommands = calls
      .filter((c) => c.kind === "exec")
      .map((c) => c.command);
    expect(execCommands[1]).toBe(
      `chmod 700 '${SESSION_ENV_DIR}' && chmod 600 '${SESSION_ENV_FILE}'`,
    );
  });
});

describe("writeDetachedCommandSecretsToSandbox and cleanupDetachedCommandSecrets", () => {
  it("writes the per-command secrets file with 0700 dir and 0600 file", async () => {
    const { handle, calls } = makeMockGuestHandle({});
    await writeDetachedCommandSecretsToSandbox(handle, "cmd_1", {
      TOKEN: "s3cr3t",
    });
    const execCommands = calls
      .filter((c) => c.kind === "exec")
      .map((c) => c.command);
    expect(execCommands).toEqual([
      `mkdir -p '${SESSION_ENV_DIR}' && chmod 700 '${SESSION_ENV_DIR}'`,
      `chmod 700 '${SESSION_ENV_DIR}' && chmod 600 '${SESSION_ENV_DIR}/cmd-cmd_1.secrets.json'`,
    ]);
    const write = calls.find((c) => c.kind === "writeFile");
    expect(write?.path).toBe(`${SESSION_ENV_DIR}/cmd-cmd_1.secrets.json`);
    expect(JSON.parse(new TextDecoder().decode(write?.bytes))).toEqual({
      TOKEN: "s3cr3t",
    });
  });

  it("re-applies chmod 700 to the directory after writeFile", async () => {
    const { handle, calls } = makeMockGuestHandle({});
    await writeDetachedCommandSecretsToSandbox(handle, "cmd_1", {
      TOKEN: "s3cr3t",
    });
    const lastWriteIndex = calls.map((c) => c.kind).lastIndexOf("writeFile");
    const finalExecIndex = calls.map((c) => c.kind).lastIndexOf("exec");
    expect(finalExecIndex).toBeGreaterThan(lastWriteIndex);
    expect(calls[finalExecIndex].command).toBe(
      `chmod 700 '${SESSION_ENV_DIR}' && chmod 600 '${SESSION_ENV_DIR}/cmd-cmd_1.secrets.json'`,
    );
  });

  it("fails loudly when the mkdir or chmod exec exits non-zero", async () => {
    const secret = "s3cr3t";
    const mkdirFails = makeMockGuestHandle({ execExitCodes: [1] });
    const mkdirError = await writeDetachedCommandSecretsToSandbox(
      mkdirFails.handle,
      "cmd_1",
      { TOKEN: secret },
    ).catch((error: unknown) => error);
    expect(mkdirError).toBeInstanceOf(Error);
    expect((mkdirError as Error).message).toMatch(
      /session env directory.*exit code 1/,
    );
    expect((mkdirError as Error).message).not.toContain(secret);

    const chmodFails = makeMockGuestHandle({ execExitCodes: [0, 3] });
    const chmodError = await writeDetachedCommandSecretsToSandbox(
      chmodFails.handle,
      "cmd_1",
      { TOKEN: secret },
    ).catch((error: unknown) => error);
    expect(chmodError).toBeInstanceOf(Error);
    expect((chmodError as Error).message).toMatch(
      /file permissions.*exit code 3/,
    );
    expect((chmodError as Error).message).not.toContain(secret);
  });

  it("is a no-op for empty secrets", async () => {
    const { handle, calls } = makeMockGuestHandle({});
    await writeDetachedCommandSecretsToSandbox(handle, "cmd_1", {});
    expect(calls).toEqual([]);
  });

  it("removes the secrets file best-effort and swallows errors", async () => {
    const { handle, calls } = makeMockGuestHandle({});
    await cleanupDetachedCommandSecrets(handle, "cmd_1");
    expect(calls[0].command).toBe(
      `rm -f '${SESSION_ENV_DIR}/cmd-cmd_1.secrets.json'`,
    );

    const failing = makeMockGuestHandle({
      execError: new Error("guest unreachable"),
    });
    await expect(
      cleanupDetachedCommandSecrets(failing.handle, "cmd_1"),
    ).resolves.toBeUndefined();
  });
});

describe("recoverSessionSecrets", () => {
  it("recovers session secret values from the guest files", async () => {
    const { handle } = makeMockGuestHandle({
      files: {
        [SESSION_SECRET_NAMES_FILE]: JSON.stringify(["TOKEN", "API_KEY"]),
        [SESSION_ENV_FILE]: renderPosixEnvExports({
          TOKEN: "s3cr3t-token",
          API_KEY: "k3y-value",
          PUBLIC: "not-secret",
        }),
      },
    });
    const recovered = await recoverSessionSecrets(handle);
    expect(recovered.sort()).toEqual(["k3y-value", "s3cr3t-token"]);
  });

  it("recovers per-command secrets when requested", async () => {
    const { handle } = makeMockGuestHandle({
      files: {
        [SESSION_SECRET_NAMES_FILE]: JSON.stringify(["TOKEN"]),
        [SESSION_ENV_FILE]: renderPosixEnvExports({ TOKEN: "s3cr3t" }),
        [`${SESSION_ENV_DIR}/cmd-cmd_9.secrets.json`]: JSON.stringify({
          CMD_SECRET: "cmd-s3cr3t",
        }),
      },
    });
    const recovered = await recoverSessionSecrets(handle, {
      commandId: "cmd_9",
      readCommandSecrets: true,
    });
    expect(recovered.sort()).toEqual(["cmd-s3cr3t", "s3cr3t"]);
  });

  it("does not read the command file without the opt-in flag", async () => {
    const { handle, calls } = makeMockGuestHandle({
      files: {
        [SESSION_SECRET_NAMES_FILE]: JSON.stringify(["TOKEN"]),
        [SESSION_ENV_FILE]: renderPosixEnvExports({ TOKEN: "s3cr3t" }),
      },
    });
    const recovered = await recoverSessionSecrets(handle, {
      commandId: "cmd_9",
    });
    expect(recovered).toEqual(["s3cr3t"]);
    expect(
      calls.filter((c) => c.kind === "readFile").map((c) => c.path),
    ).not.toContain(`${SESSION_ENV_DIR}/cmd-cmd_9.secrets.json`);
  });

  it("deduplicates values and skips empty ones", async () => {
    const { handle } = makeMockGuestHandle({
      files: {
        [SESSION_SECRET_NAMES_FILE]: JSON.stringify(["A", "B", "C"]),
        [SESSION_ENV_FILE]: renderPosixEnvExports({
          A: "same",
          B: "same",
          C: "",
        }),
      },
    });
    expect(await recoverSessionSecrets(handle)).toEqual(["same"]);
  });

  it("returns [] gracefully when files are missing or unreadable", async () => {
    const missing = makeMockGuestHandle({});
    await expect(recoverSessionSecrets(missing.handle)).resolves.toEqual([]);

    const unreadable = makeMockGuestHandle({
      readError: new Error("permission denied"),
    });
    await expect(recoverSessionSecrets(unreadable.handle)).resolves.toEqual([]);

    const garbage = makeMockGuestHandle({
      files: {
        [SESSION_SECRET_NAMES_FILE]: "not json",
        [SESSION_ENV_FILE]: "garbage",
      },
    });
    await expect(recoverSessionSecrets(garbage.handle)).resolves.toEqual([]);
  });

  it("caps readFile at seven times the maximum payload bytes", async () => {
    const { handle, calls } = makeMockGuestHandle({
      files: {
        [SESSION_SECRET_NAMES_FILE]: JSON.stringify(["A"]),
        [SESSION_ENV_FILE]: renderPosixEnvExports({ A: "v" }),
      },
    });
    await recoverSessionSecrets(handle);
    for (const call of calls.filter((c) => c.kind === "readFile")) {
      expect(call.maxBytes).toBe(MAX_SESSION_ENV_BYTES * 7);
    }
  });

  it("recovers a legal ~60 KiB secret of quotes and control chars without hitting the read cap", async () => {
    // 60,000 payload bytes: single quotes expand to '\'' (4x) in env.sh and
    // control characters expand to \u00xx (6x) in the per-command JSON file.
    const secretValue = "'".repeat(30_000) + "\u0001".repeat(30_000);
    const payload = validatedPayload(undefined, { BIG_SECRET: secretValue });
    expect(payload.totalBytes).toBeLessThanOrEqual(MAX_SESSION_ENV_BYTES);

    const { handle, calls } = makeMockGuestHandle({});
    await writeSessionEnvToSandbox(handle, payload);
    const envWrite = calls.find(
      (c) => c.kind === "writeFile" && c.path === SESSION_ENV_FILE,
    );
    // The rendered env.sh exceeds the old 2x cap but fits the 7x cap.
    expect(envWrite?.bytes?.byteLength).toBeGreaterThan(
      MAX_SESSION_ENV_BYTES * 2,
    );
    expect(envWrite?.bytes?.byteLength).toBeLessThanOrEqual(
      MAX_SESSION_ENV_BYTES * 7,
    );
    expect(await recoverSessionSecrets(handle)).toEqual([secretValue]);

    // The per-command JSON path expands control characters to 6x bytes.
    const detached = makeMockGuestHandle({});
    await writeDetachedCommandSecretsToSandbox(detached.handle, "cmd_big", {
      BIG_SECRET: secretValue,
    });
    const cmdWrite = detached.calls.find(
      (c) => c.kind === "writeFile" && c.path?.endsWith(".secrets.json"),
    );
    expect(cmdWrite?.bytes?.byteLength).toBeGreaterThan(
      MAX_SESSION_ENV_BYTES * 2,
    );
    expect(cmdWrite?.bytes?.byteLength).toBeLessThanOrEqual(
      MAX_SESSION_ENV_BYTES * 7,
    );
    expect(
      await recoverSessionSecrets(detached.handle, {
        commandId: "cmd_big",
        readCommandSecrets: true,
      }),
    ).toEqual([secretValue]);
  });
});

describe("scrubKubikError", () => {
  const secret = "top-secret-value-909090";

  it("returns the same instance when there is nothing to scrub", () => {
    const error = new KubikError(
      502,
      "provider_infra_error",
      "plain failure",
      true,
    );
    expect(scrubKubikError(error, [])).toBe(error);
    expect(scrubKubikError(error, [secret])).toBe(error);
  });

  it("scrubs secret values from the message", () => {
    const error = new KubikError(
      503,
      "provider_infra_error",
      `guest exploded while ${secret} was set`,
      true,
    );
    const scrubbed = scrubKubikError(error, [secret]);
    expect(scrubbed).not.toBe(error);
    expect(scrubbed.message).not.toContain(secret);
    expect(scrubbed.message).toContain("[REDACTED]");
    expect(scrubbed.status).toBe(503);
    expect(scrubbed.code).toBe("provider_infra_error");
    expect(scrubbed.retryable).toBe(true);
  });

  it("recursively scrubs secret values inside details", () => {
    const error = new KubikError(
      500,
      "internal_error",
      "clean message",
      false,
      {
        retryAfterMs: 250,
        nested: { token: `bearer ${secret}` },
        list: [`leaked ${secret}`, "untouched"],
        deep: { deeper: { value: secret } },
        count: 7,
      },
    );
    const scrubbed = scrubKubikError(error, [secret]);
    expect(scrubbed).not.toBe(error);
    expect(scrubbed.details).toBeDefined();
    const details = scrubbed.details as Record<string, unknown>;
    expect(details.retryAfterMs).toBe(250);
    expect(details.count).toBe(7);
    expect(JSON.stringify(details.nested)).not.toContain(secret);
    expect(JSON.stringify(details.list)).not.toContain(secret);
    expect(JSON.stringify(details.deep)).not.toContain(secret);
    expect((details.list as unknown[]).includes("untouched")).toBe(true);
    // The original error details were not mutated.
    expect(JSON.stringify(error.details)).toContain(secret);
  });

  it("keeps the original details instance when no string changed", () => {
    const details = { note: "nothing secret here", retryAfterMs: 100 };
    const error = new KubikError(
      429,
      "rate_limited",
      "slow down",
      true,
      details,
    );
    const scrubbed = scrubKubikError(error, [secret]);
    // Message unchanged and details unchanged: same instance returned.
    expect(scrubbed).toBe(error);
  });

  it("handles cyclic details without overflowing the call stack", () => {
    const details: Record<string, unknown> = { leak: `val=${secret}` };
    details.self = details;
    const error = new KubikError(500, "internal_error", "boom", false, details);
    const scrubbed = scrubKubikError(error, [secret]);
    const scrubbedDetails = scrubbed.details as Record<string, unknown>;
    expect(scrubbedDetails.leak).toBe("val=[REDACTED]");
    expect(scrubbedDetails.self).toBe("[Circular]");
  });
});
