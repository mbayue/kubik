// @vitest-environment node
import { describe, expect, it } from "vitest";
import { KubikError, createAbortError } from "@kubik-dev/sdk";
import {
  CLI_ERROR_CODES,
  CliError,
  normalizeCliError,
  toCliError,
} from "./errors.js";
import type { CliIo } from "./output.js";
import { writeError, writeJson, writeJsonl } from "./output.js";

function makeMemoryIo(): {
  io: CliIo;
  stdoutLines: () => string[];
  stderrLines: () => string[];
} {
  let out = "";
  let err = "";
  return {
    io: {
      stdout: { write: (chunk: string) => ((out += chunk), true) },
      stderr: { write: (chunk: string) => ((err += chunk), true) },
      stdin: process.stdin,
      isTTY: false,
      env: {},
    },
    stdoutLines: () => (out ? out.trim().split("\n") : []),
    stderrLines: () => (err ? err.trim().split("\n") : []),
  };
}

describe("CliError and toCliError", () => {
  it("exposes the exact 21 closed codes from the spec", () => {
    expect([...CLI_ERROR_CODES].sort()).toEqual(
      [
        "bad_request",
        "unauthenticated",
        "forbidden",
        "not_found",
        "conflict",
        "payload_too_large",
        "rate_limited",
        "capabilities_unsupported",
        "size_unsupported",
        "image_unsupported",
        "preview_unsupported",
        "no_eligible_provider",
        "provider_setup_error",
        "all_providers_failed",
        "timeout",
        "aborted",
        "no_credentials",
        "untrusted_host",
        "unsupported_in_standalone",
        "network",
        "server_error",
      ].sort(),
    );
    for (const code of CLI_ERROR_CODES) {
      const cliErr = new CliError(code, "message");
      expect(cliErr.httpStatus).toBeNull();
      expect(typeof cliErr.retryable).toBe("boolean");
      expect(cliErr.hint.length).toBeGreaterThan(0);
      const envelope = toCliError(cliErr);
      expect(envelope.ok).toBe(false);
      expect(envelope.error.code).toBe(code);
      expect(envelope.error.httpStatus).toBeNull();
      expect(envelope.error.retryable).toBe(cliErr.retryable);
      expect(envelope.error.hint.length).toBeGreaterThan(0);
    }
  });

  it("preserves CliError fields and redacts secrets in message, hint, and details", async () => {
    const secret = "kbk_super_secret_123";
    const original = new CliError("rate_limited", `Slow down ${secret}`, {
      httpStatus: 429,
      retryable: true,
      hint: `Retry with key ${secret}`,
      details: { apiKey: secret, note: `uses ${secret}`, count: 1 },
    });
    const envelope = toCliError(original, [secret]);
    expect(envelope).toEqual({
      ok: false,
      error: {
        code: "rate_limited",
        message: "Slow down [REDACTED]",
        httpStatus: 429,
        retryable: true,
        hint: "Retry with key [REDACTED]",
        details: { apiKey: "[REDACTED]", note: "uses [REDACTED]", count: 1 },
      },
    });
    await expect(
      Promise.resolve().then(() => {
        throw original;
      }),
    ).rejects.toThrow(CliError);
  });

  it("maps KubikError codes and HTTP statuses to closed codes with actionable hints", () => {
    const cases: Array<[KubikError, string]> = [
      [new KubikError(401, "unauthorized", "bad key"), "unauthenticated"],
      [new KubikError(403, "forbidden", "byok required"), "forbidden"],
      [new KubikError(404, "not_found", "missing"), "not_found"],
      [new KubikError(409, "idempotency_conflict", "mismatch"), "conflict"],
      [new KubikError(413, "payload_too_large", "big"), "payload_too_large"],
      [new KubikError(429, "rate_limited", "limit"), "rate_limited"],
      [
        new KubikError(422, "capabilities_unsupported", "no gpu"),
        "capabilities_unsupported",
      ],
      [new KubikError(422, "size_unsupported", "no size"), "size_unsupported"],
      [
        new KubikError(422, "image_unsupported", "no image"),
        "image_unsupported",
      ],
      [
        new KubikError(400, "preview_unsupported", "no preview"),
        "preview_unsupported",
      ],
      [new KubikError(422, "no_provider", "none"), "no_eligible_provider"],
      [
        new KubikError(500, "provider_setup_error", "bad cfg"),
        "provider_setup_error",
      ],
      [
        new KubikError(502, "all_providers_failed", "all failed"),
        "all_providers_failed",
      ],
      [new KubikError(504, "gateway_timeout", "slow"), "timeout"],
      [new KubikError(503, "http_error", "unavailable", true), "server_error"],
    ];
    for (const [err, expectedCode] of cases) {
      const envelope = toCliError(err);
      expect(envelope.error.code, err.code).toBe(expectedCode);
      expect(envelope.error.httpStatus).toBe(err.status);
      expect(envelope.error.message).not.toContain("kbk_");
      expect(envelope.error.hint.length).toBeGreaterThan(0);
    }

    const rateLimit = toCliError(
      new KubikError(429, "rate_limited", "quota", true, {
        retryAfterMs: 2500,
      }),
    );
    expect(rateLimit.error.retryable).toBe(true);
    expect(rateLimit.error.hint).toContain("3s");
  });

  it("redacts key-like values embedded inside KubikError messages and details", () => {
    const err = new KubikError(
      401,
      "unauthenticated",
      "Rejected credential kbk_live_abcdefghij and dtn_123456789",
      false,
      { token: "tok-secret-value" },
    );
    const envelope = toCliError(err);
    expect(envelope.error.message).not.toContain("kbk_live");
    expect(envelope.error.message).not.toContain("dtn_123456789");
    expect(envelope.error.details?.token).toBe("[REDACTED]");
  });

  it("maps SDK abort errors and DOMException AbortError to non-retryable aborted", () => {
    const sdkAbort = toCliError(createAbortError());
    expect(sdkAbort.error.code).toBe("aborted");
    expect(sdkAbort.error.retryable).toBe(false);
    expect(sdkAbort.error.httpStatus).toBe(499);

    const domAbort = toCliError(
      new DOMException("Aborted by user", "AbortError"),
    );
    expect(domAbort.error.code).toBe("aborted");
    expect(domAbort.error.retryable).toBe(false);
  });

  it("maps fetch/network failures to retryable network errors", () => {
    const fetchError = new TypeError("fetch failed", {
      cause: Object.assign(new Error("connect refused"), {
        code: "ECONNREFUSED",
      }),
    });
    const envelope = toCliError(fetchError);
    expect(envelope.error.code).toBe("network");
    expect(envelope.error.httpStatus).toBeNull();
    expect(envelope.error.retryable).toBe(true);

    const socketError = Object.assign(new Error("socket hang up"), {
      code: "ECONNRESET",
    });
    expect(toCliError(socketError).error.code).toBe("network");
  });

  it("maps unexpected errors and non-Error throws to server_error with redaction", () => {
    expect(
      toCliError(new Error("weird custom secret-value-999 failure"), [
        "secret-value-999",
      ]).error,
    ).toMatchObject({
      code: "server_error",
      message: "weird custom [REDACTED] failure",
      httpStatus: null,
      retryable: false,
    });
    expect(
      toCliError("plain string kbk_abcdefghijk").error.message,
    ).not.toContain("kbk_");
    expect(normalizeCliError("boom")).toBeInstanceOf(CliError);
  });
});

describe("output error and JSON writers", () => {
  it("writeError writes exactly one redacted JSON line to stderr and nothing to stdout", () => {
    const { io, stdoutLines, stderrLines } = makeMemoryIo();
    const secret = "my-private-api-secret";
    const returned = writeError(io, new Error(`failed with ${secret}`), [
      secret,
    ]);
    expect(returned.error.code).toBe("server_error");
    const lines = stderrLines();
    expect(lines).toHaveLength(1);
    expect(stdoutLines()).toEqual([]);
    const parsed = JSON.parse(lines[0]) as Record<string, unknown>;
    expect(parsed.ok).toBe(false);
    expect(lines[0]).not.toContain(secret);
  });

  it("writeError accepts an existing envelope and redacts its fields", () => {
    const { io, stderrLines } = makeMemoryIo();
    const original = toCliError(
      new CliError("conflict", "busy", { httpStatus: 409 }),
    );
    writeError(io, original);
    expect(JSON.parse(stderrLines()[0])).toEqual(original);
  });

  it("writeJson and writeJsonl emit compact redacted JSON terminated by newline", () => {
    const { io, stdoutLines } = makeMemoryIo();
    writeJson(io, { ok: true, token: "secret-token-123" });
    writeJsonl(io, { type: "log", data: "Bearer abcdef123" });
    const lines = stdoutLines();
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0])).toEqual({ ok: true, token: "[REDACTED]" });
    expect(JSON.parse(lines[1])).toEqual({
      type: "log",
      data: "Bearer [REDACTED]",
    });
  });
});
