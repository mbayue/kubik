// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  explainButtonLabel,
  formatExplanationRequestError,
  isFinishedRunStatus,
  isSingleShellCommand,
  parseExplanationText,
} from "./runExplanation";

describe("parseExplanationText", () => {
  it("splits all three labelled sections when labels are present", () => {
    const parsed = parseExplanationText(
      [
        "Why this Provider: Blaxel was pinned for this Run.",
        "What happened: The command exited 0.",
        "Fix: Nothing to fix.",
      ].join("\n"),
    );
    expect(parsed).toEqual({
      kind: "sections",
      whyProvider: "Blaxel was pinned for this Run.",
      whatHappened: "The command exited 0.",
      fix: "Nothing to fix.",
      fixIsCommand: false,
    });
  });

  it("keeps parsed sections as text streams in", () => {
    const partial = parseExplanationText(
      "Why this Provider: Blaxel was pinned.\nWhat happened: The command printed",
    );
    expect(partial).toEqual({
      kind: "sections",
      whyProvider: "Blaxel was pinned.",
      whatHappened: "The command printed",
      fix: null,
      fixIsCommand: false,
    });

    const partialLabel = parseExplanationText(
      "Why this Provider: Blaxel was pinned.\nWhat hap",
    );
    expect(partialLabel).toEqual({
      kind: "sections",
      whyProvider: "Blaxel was pinned.",
      whatHappened: null,
      fix: null,
      fixIsCommand: false,
    });

    expect(parseExplanationText("Why this Provider:")).toEqual({
      kind: "plain",
      text: "Why this Provider:",
    });
  });

  it("falls back to one text block when labels are missing", () => {
    const plain = "The run succeeded on Blaxel.";
    expect(parseExplanationText(plain)).toEqual({ kind: "plain", text: plain });
    expect(parseExplanationText("")).toEqual({ kind: "plain", text: "" });
  });

  it("marks a single shell command fix as copyable", () => {
    const parsed = parseExplanationText(
      "Why this Provider: Daytona.\nWhat happened: Missing numpy.\nFix: pip install -q numpy && python3 scripts/score.py --input data/runs.csv",
    );
    expect(parsed.kind).toBe("sections");
    if (parsed.kind === "sections") {
      expect(parsed.fix).toBe(
        "pip install -q numpy && python3 scripts/score.py --input data/runs.csv",
      );
      expect(parsed.fixIsCommand).toBe(true);
    }
  });

  it("keeps prose fixes as text", () => {
    const parsed = parseExplanationText(
      "Why this Provider: Daytona.\nWhat happened: Exit 1.\nFix: Switch short commands to the fastest policy.",
    );
    expect(parsed.kind).toBe("sections");
    if (parsed.kind === "sections") {
      expect(parsed.fixIsCommand).toBe(false);
    }
  });
});

describe("isSingleShellCommand", () => {
  it("accepts one-line commands including env assignments and chained commands", () => {
    expect(isSingleShellCommand("npm install")).toBe(true);
    expect(isSingleShellCommand("pip install -q numpy && python3 run.py")).toBe(
      true,
    );
    expect(isSingleShellCommand("FOO=bar npm run build")).toBe(true);
    expect(isSingleShellCommand("./scripts/run.sh --fast")).toBe(true);
  });

  it("rejects prose and multi-line fixes", () => {
    expect(isSingleShellCommand("Nothing to fix.")).toBe(false);
    expect(isSingleShellCommand("Switch to the fastest policy")).toBe(false);
    expect(isSingleShellCommand("npm install\nnpm test")).toBe(false);
    expect(isSingleShellCommand("")).toBe(false);
  });
});

describe("explanation helpers", () => {
  it("labels the explain button from run status and attempts", () => {
    expect(explainButtonLabel("failed", 1)).toBe("Explain this failure");
    expect(explainButtonLabel("succeeded", 2)).toBe("Explain the failover");
    expect(explainButtonLabel("succeeded", 1)).toBe("Explain this run");
    expect(explainButtonLabel("timed_out", 1)).toBe("Explain this run");
  });

  it("only treats finished runs as explainable", () => {
    expect(isFinishedRunStatus("succeeded")).toBe(true);
    expect(isFinishedRunStatus("failed")).toBe(true);
    expect(isFinishedRunStatus("killed")).toBe(true);
    expect(isFinishedRunStatus("timed_out")).toBe(true);
    expect(isFinishedRunStatus("queued")).toBe(false);
    expect(isFinishedRunStatus("booting")).toBe(false);
    expect(isFinishedRunStatus("running")).toBe(false);
  });

  it("maps paused and retry-later guardrail errors", () => {
    expect(
      formatExplanationRequestError({
        data: { code: "budget_exceeded", window: "day" },
      }),
    ).toBe("Explanations paused until tomorrow");
    expect(
      formatExplanationRequestError({
        data: { code: "rate_limited", window: "hour", retryAfterMs: 120_000 },
      }),
    ).toBe("Too many explanations this hour. Try again in 2 minutes.");
    expect(
      formatExplanationRequestError({
        data: { code: "rate_limited", window: "day" },
      }),
    ).toBe("Explanations paused until tomorrow");
  });
});
