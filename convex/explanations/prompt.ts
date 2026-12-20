import type { Doc } from "../_generated/dataModel";
import type { ProviderId } from "../providers/adapter";
import { redactBackendText } from "../providers/sentry";

export const STDERR_TAIL_BYTES = 2 * 1024;
export const STDOUT_TAIL_BYTES = 1024;
export const COMMAND_MAX_BYTES = 2 * 1024;
/**
 * Extra log bytes read past each tail before redaction, so a key that straddles
 * the cut is still matched whole and only redacted text is ever cut.
 */
const REDACTION_MARGIN_BYTES = 512;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

export const EXPLANATION_SYSTEM_PROMPT = [
  "You explain one finished Kubik Run. Kubik routes a command to one of several sandbox Providers using a Routing Policy and fails over to the next Provider in the route chain on infra errors.",
  "Answer in plain text with exactly these three labelled lines and nothing else:",
  "Why this Provider: why the policy and route chain led to the Provider(s) that ran it, using the prices and boot baselines.",
  "What happened: what each Attempt did and how the Run ended, citing exit codes, failure classes and errors.",
  "Fix: one concrete next step. If it is a single shell command, write only the command. If nothing needs fixing, say so.",
  "Failure classes: infra = Provider problem, Kubik fails over; setup = auth or spec mistake, no failover; command = the command itself failed, never re-run on another Provider.",
  "hourlyUsd and bootBaselineMs are today's prices and boot baselines, not a snapshot from when the Run was routed; if you cite one, call it current.",
  "Write for a developer in plain words: say hourly price, boot baseline, exit code and failure class, never the JSON field names.",
  "Mention only facts that are present; fields with no value are left out, so never say something was null, missing or empty. For a successful single Attempt, keep What happened to one sentence.",
  "Use only the data given. Keep each line under 60 words.",
].join("\n");

export type ExplanationLogLine = Pick<Doc<"runLogs">, "stream" | "text">;

export type ExplanationPromptInput = {
  run: Pick<Doc<"runs">, "command" | "status" | "policyUsed">;
  routeChain: ProviderId[];
  attempts: Array<
    Pick<
      Doc<"attempts">,
      | "attemptNumber"
      | "providerId"
      | "status"
      | "bootMs"
      | "execMs"
      | "costUsd"
      | "exitCode"
      | "failureClass"
      | "errorMessage"
    >
  >;
  candidates: Array<
    Pick<Doc<"providers">, "providerId" | "hourlyUsd" | "medianBootMs">
  >;
  /** Newest first within each stream, as read from `runLogs` by descending `seq`. */
  logsNewestFirst: ExplanationLogLine[];
};

function byteLength(text: string): number {
  return encoder.encode(text).length;
}

/** Last `maxBytes` bytes of `text`, never splitting a UTF-8 character. */
export function tailUtf8(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;
  let start = bytes.length - maxBytes;
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1;
  return decoder.decode(bytes.subarray(start));
}

/** First `maxBytes` bytes of `text`, never splitting a UTF-8 character. */
export function headUtf8(text: string, maxBytes: number): string {
  const bytes = encoder.encode(text);
  if (bytes.length <= maxBytes) return text;
  let end = maxBytes;
  while (end > 0 && (bytes[end] & 0xc0) === 0x80) end -= 1;
  return decoder.decode(bytes.subarray(0, end));
}

/** Log lines read per stream to build its tail (newest first). */
export const MAX_TAIL_LOG_LINES = 600;

function streamTail(
  logsNewestFirst: ExplanationLogLine[],
  stream: "stdout" | "stderr",
  maxBytes: number,
): string {
  const picked: string[] = [];
  let bytes = 0;
  for (const line of logsNewestFirst) {
    if (line.stream !== stream) continue;
    picked.push(line.text);
    bytes += byteLength(line.text) + 1;
    if (bytes >= maxBytes + REDACTION_MARGIN_BYTES) break;
  }
  const joined = picked.reverse().join("\n");
  return tailUtf8(redactBackendText(joined), maxBytes);
}

const QUEUED_CHAIN_PATTERN = /\(([a-z]+(?: -> [a-z]+)*)\)/;

/**
 * The route chain Kubik planned, read from the Run's first system log line
 * ("Queued via <policy> (a -> b -> c)"). Falls back to the Attempts' Providers.
 */
export function parseRouteChain(
  firstSystemLog: string | null,
  attemptProviders: ProviderId[],
  knownProviders: ReadonlySet<string>,
): ProviderId[] {
  const match = firstSystemLog
    ? QUEUED_CHAIN_PATTERN.exec(firstSystemLog)
    : null;
  const fromLog = match
    ? match[1]
        .split(" -> ")
        .filter((id): id is ProviderId => knownProviders.has(id))
    : [];
  if (fromLog.length > 0) return fromLog;
  return [...new Set(attemptProviders)];
}

/** Drops null and undefined values so the model never reports an absent field as "null". */
function withoutEmpty<T extends Record<string, unknown>>(
  record: T,
): Partial<T> {
  return Object.fromEntries(
    Object.entries(record).filter(
      ([, value]) => value !== null && value !== undefined,
    ),
  ) as Partial<T>;
}

/** The exact, redacted payload sent to Nebius (ADR 0008). Nothing else leaves Kubik. */
export function buildExplanationPayload(input: ExplanationPromptInput) {
  const redact = (text: string) => redactBackendText(text);
  return {
    command: headUtf8(redact(input.run.command), COMMAND_MAX_BYTES),
    runStatus: input.run.status,
    policyUsed: input.run.policyUsed,
    routeChain: input.routeChain,
    attempts: input.attempts.map((attempt) =>
      withoutEmpty({
        attemptNumber: attempt.attemptNumber,
        provider: attempt.providerId,
        status: attempt.status,
        bootMs: attempt.bootMs,
        execMs: attempt.execMs,
        costUsd: attempt.costUsd,
        exitCode: attempt.exitCode,
        failureClass: attempt.failureClass,
        errorMessage:
          attempt.errorMessage === null ? null : redact(attempt.errorMessage),
      }),
    ),
    candidateProviders: input.candidates.map((candidate) => ({
      provider: candidate.providerId,
      hourlyUsd: candidate.hourlyUsd,
      bootBaselineMs: candidate.medianBootMs,
    })),
    stderrTail: streamTail(input.logsNewestFirst, "stderr", STDERR_TAIL_BYTES),
    stdoutTail: streamTail(input.logsNewestFirst, "stdout", STDOUT_TAIL_BYTES),
  };
}

export function buildExplanationMessages(input: ExplanationPromptInput): {
  system: string;
  user: string;
} {
  return {
    system: EXPLANATION_SYSTEM_PROMPT,
    user: `Run data (JSON):\n${JSON.stringify(buildExplanationPayload(input), null, 2)}`,
  };
}
