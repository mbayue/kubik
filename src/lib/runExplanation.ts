import type { Doc } from "../../convex/_generated/dataModel";

export type RunExplanationSectionKey = "whyProvider" | "whatHappened" | "fix";

export interface ExplanationSections {
  kind: "sections";
  whyProvider: string | null;
  whatHappened: string | null;
  fix: string | null;
  fixIsCommand: boolean;
}

export interface ExplanationPlainText {
  kind: "plain";
  text: string;
}

export type ParsedExplanationText = ExplanationSections | ExplanationPlainText;

const LABEL_LINE_PATTERN =
  /^\s*(?:\*\*)?(why this provider|what happened|fix)\s*(?:\*\*)?\s*:\s*(?:\*\*)?\s*(.*)$/i;

const LABEL_KEYS: Record<string, RunExplanationSectionKey> = {
  "why this provider": "whyProvider",
  "what happened": "whatHappened",
  fix: "fix",
};

const CANONICAL_LABELS = ["why this provider", "what happened", "fix"];

function normalizePartialLabel(line: string): string {
  return line
    .trim()
    .replace(/^\*\*/, "")
    .replace(/\*\*$/, "")
    .replace(/:$/, "")
    .trim()
    .toLowerCase();
}

/** True when the last streamed line is an unfinished section label such as "What hap". */
function isPartialLabelLine(line: string): boolean {
  const candidate = normalizePartialLabel(line);
  if (candidate.length === 0) return false;
  return CANONICAL_LABELS.some(
    (label) => candidate.length <= label.length && label.startsWith(candidate),
  );
}

export function isSingleShellCommand(value: string): boolean {
  const text = value.trim();
  if (text.length === 0) return false;
  if (/[\r\n]/.test(text)) return false;
  if (/[.?!:]$/.test(text)) return false;

  const envAssignment = /^[A-Za-z_][A-Za-z0-9_]*=/.test(text);
  // Prose fixes start with a capital letter; env assignments are the common exception.
  if (/^[A-Z]/.test(text) && !envAssignment) return false;

  const firstToken = text.split(/\s+/)[0] ?? "";
  return (
    envAssignment ||
    /^[a-z][a-z0-9._-]*$/.test(firstToken) ||
    /^[./~]/.test(firstToken) ||
    /^[A-Za-z]:[\\/]/.test(firstToken)
  );
}

/**
 * Split streamed Nebius text into the three labelled sections, or keep it as one
 * block when the labels are missing or not yet recognizable.
 */
export function parseExplanationText(raw: string): ParsedExplanationText {
  const text = raw.replace(/\r\n?/g, "\n");
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return { kind: "plain", text: "" };
  }

  const lines = text.split("\n");
  const sections: Record<RunExplanationSectionKey, string[] | null> = {
    whyProvider: null,
    whatHappened: null,
    fix: null,
  };
  const preamble: string[] = [];
  let current: RunExplanationSectionKey | null = null;
  let sawLabel = false;

  lines.forEach((line, index) => {
    const match = LABEL_LINE_PATTERN.exec(line);
    if (match) {
      const key = LABEL_KEYS[match[1].toLowerCase()];
      if (key) {
        sawLabel = true;
        current = key;
        sections[key] ??= [];
        const rest = match[2] ?? "";
        if (rest.length > 0) {
          sections[key].push(rest);
        }
        return;
      }
    }

    const isLastLine = index === lines.length - 1;
    if (current !== null && isLastLine && isPartialLabelLine(line)) {
      return;
    }

    const activeSection = current;
    if (activeSection === null) {
      preamble.push(line);
    } else {
      (sections[activeSection] ??= []).push(line);
    }
  });

  if (!sawLabel || preamble.join("\n").trim().length > 0) {
    return { kind: "plain", text: trimmed };
  }

  const clean = (parts: string[] | null): string | null => {
    if (parts === null) return null;
    const value = parts.join("\n").trim();
    return value.length > 0 ? value : null;
  };

  const whyProvider = clean(sections.whyProvider);
  const whatHappened = clean(sections.whatHappened);
  const fix = clean(sections.fix);

  if (whyProvider === null && whatHappened === null && fix === null) {
    return { kind: "plain", text: trimmed };
  }

  return {
    kind: "sections",
    whyProvider,
    whatHappened,
    fix,
    fixIsCommand: fix !== null && isSingleShellCommand(fix),
  };
}

export function explainButtonLabel(
  runStatus: Doc<"runs">["status"],
  attemptCount: number,
): string {
  if (runStatus === "failed") return "Explain this failure";
  if (attemptCount > 1) return "Explain the failover";
  return "Explain this run";
}

export function isFinishedRunStatus(runStatus: Doc<"runs">["status"]): boolean {
  return (
    runStatus === "succeeded" ||
    runStatus === "failed" ||
    runStatus === "killed" ||
    runStatus === "timed_out"
  );
}

export function needsExplanationAttention(
  runStatus: Doc<"runs">["status"],
  attemptCount: number,
): boolean {
  return runStatus === "failed" || attemptCount > 1;
}

export function formatExplanationRequestError(error: unknown): string {
  const data =
    typeof error === "object" && error !== null && "data" in error
      ? (error as { data?: unknown }).data
      : null;

  if (data !== null && typeof data === "object") {
    const { code, message, retryAfterMs, window } = data as Record<
      string,
      unknown
    >;
    if (code === "budget_exceeded") {
      return "Explanations paused until tomorrow";
    }
    if (code === "rate_limited") {
      if (window === "day") return "Explanations paused until tomorrow";
      if (
        typeof retryAfterMs === "number" &&
        Number.isFinite(retryAfterMs) &&
        retryAfterMs > 0
      ) {
        if (retryAfterMs >= 60_000) {
          const minutes = Math.ceil(retryAfterMs / 60_000);
          return `Too many explanations this hour. Try again in ${minutes} minute${minutes === 1 ? "" : "s"}.`;
        }
        const seconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
        return `Too many explanations this hour. Try again in ${seconds} second${seconds === 1 ? "" : "s"}.`;
      }
      return "Too many explanations this hour. Try again later.";
    }
    if (typeof message === "string" && message.trim().length > 0) {
      return message;
    }
  }

  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return "Could not request an explanation. Try again.";
}
