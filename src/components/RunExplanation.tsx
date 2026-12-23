import { useEffect, useRef, useState } from "react";
import { CheckIcon, CopyIcon, RouteIcon } from "lucide-react";
import { useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../convex/_generated/api";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import { Skeleton } from "@/components/ui/skeleton";
import { NBSP, formatMs, formatNumber } from "@/lib/numberFormat";
import {
  explainButtonLabel,
  formatExplanationRequestError,
  isFinishedRunStatus,
  isSingleShellCommand,
  needsExplanationAttention,
  parseExplanationText,
  type ParsedExplanationText,
} from "@/lib/runExplanation";
import { useCopyFeedback } from "@/lib/useCopyFeedback";

type RunExplanationRecord = NonNullable<
  FunctionReturnType<typeof api.explanations.getRunExplanation>
>;

interface RunExplanationButtonProps {
  runId: Id<"runs">;
  runStatus: Doc<"runs">["status"];
  attemptCount: number;
  ownerSecret: string;
  /** `isRunExplanationEnabled`, queried once by the parent. */
  enabled: boolean | undefined;
}

interface RunExplanationCardProps {
  runId: Id<"runs">;
  ownerSecret: string;
  /** `isRunExplanationEnabled`, queried once by the parent; gates "Try again". */
  enabled: boolean | undefined;
  compact?: boolean;
}

interface RunExplanationProps extends Omit<
  RunExplanationButtonProps,
  "enabled"
> {
  compact?: boolean;
  className?: string;
}

function explanationSectionId(runId: Id<"runs">): string {
  return `run-explanation-${runId}`;
}

/** Run whose explanation section should take focus once it mounts. */
let pendingFocusRunId: Id<"runs"> | null = null;

/**
 * Moves focus to the explanation section after a request, since the Explain
 * button unmounts once an answer exists. If the section has not rendered yet,
 * it takes focus when it mounts.
 */
function focusExplanationSection(runId: Id<"runs">): void {
  const section = document.getElementById(explanationSectionId(runId));
  if (section) {
    pendingFocusRunId = null;
    section.focus();
  } else {
    pendingFocusRunId = runId;
  }
}

/**
 * Request (or retry) a Run Explanation, then move focus to its section. The
 * pending flag and error belong to `runId`, so they do not leak to another
 * Run when the selection changes.
 */
function useRequestExplanation(runId: Id<"runs">, ownerSecret: string) {
  const requestExplanation = useMutation(
    api.explanations.requestRunExplanation,
  );
  const [pendingRunId, setPendingRunId] = useState<Id<"runs"> | null>(null);
  const [errorState, setErrorState] = useState<{
    runId: Id<"runs">;
    message: string;
  } | null>(null);

  async function request() {
    setPendingRunId(runId);
    setErrorState(null);
    try {
      await requestExplanation({ runId, ownerSecret });
      focusExplanationSection(runId);
    } catch (error) {
      setErrorState({ runId, message: formatExplanationRequestError(error) });
    } finally {
      setPendingRunId(null);
    }
  }

  return {
    request,
    pending: pendingRunId === runId,
    error: errorState?.runId === runId ? errorState.message : null,
  };
}

/** Explain control shown only for finished Runs without a saved answer. */
export function RunExplanationButton({
  runId,
  runStatus,
  attemptCount,
  ownerSecret,
  enabled,
}: RunExplanationButtonProps) {
  const explanation = useQuery(api.explanations.getRunExplanation, {
    runId,
    ownerSecret,
  });
  const {
    request,
    pending: requesting,
    error: errorMessage,
  } = useRequestExplanation(runId, ownerSecret);

  // A failed explanation shows its own "Try again" button in the card.
  const visible =
    enabled === true && isFinishedRunStatus(runStatus) && explanation === null;

  if (!visible) {
    return null;
  }

  const needsAttention = needsExplanationAttention(runStatus, attemptCount);

  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        className="core-btn-secondary"
        data-size="sm"
        data-tone={needsAttention ? "attention" : undefined}
        disabled={requesting}
        aria-busy={requesting}
        onClick={() => {
          void request();
        }}
      >
        <RouteIcon className="h-3.5 w-3.5" aria-hidden="true" />
        {explainButtonLabel(runStatus, attemptCount)}
      </button>
      {errorMessage && (
        <span role="alert" className="text-[12px] text-[var(--status-err)]">
          {errorMessage}
        </span>
      )}
    </div>
  );
}

/** Saved or streaming Run Explanation card for a finished Run. */
export function RunExplanationCard({
  runId,
  ownerSecret,
  enabled,
  compact = false,
}: RunExplanationCardProps) {
  const explanation = useQuery(api.explanations.getRunExplanation, {
    runId,
    ownerSecret,
  });
  if (!explanation) {
    return null;
  }
  return (
    <ExplanationCardContent
      key={explanation._id}
      explanation={explanation}
      compact={compact}
      ownerSecret={ownerSecret}
      retryEnabled={enabled === true}
    />
  );
}

/** Button plus card stacked together, used by the landing page Quick Run result. */
export function RunExplanation({
  compact = false,
  className,
  ...buttonProps
}: RunExplanationProps) {
  const enabled = useQuery(api.explanations.isRunExplanationEnabled, {});
  return (
    <div
      className={`flex min-w-0 flex-col gap-2 empty:hidden ${className ?? ""}`}
    >
      <RunExplanationButton {...buttonProps} enabled={enabled} />
      <RunExplanationCard
        runId={buttonProps.runId}
        ownerSecret={buttonProps.ownerSecret}
        enabled={enabled}
        compact={compact}
      />
    </div>
  );
}

function ExplanationCardContent({
  explanation,
  compact,
  ownerSecret,
  retryEnabled,
}: {
  explanation: RunExplanationRecord;
  compact: boolean;
  ownerSecret: string;
  retryEnabled: boolean;
}) {
  const streaming = explanation.status === "streaming";
  const failed = explanation.status === "failed";
  const done = explanation.status === "done";
  const waiting = streaming && explanation.text.trim().length === 0;
  const parsed = parseExplanationText(explanation.text);
  const sectionRef = useRef<HTMLElement>(null);
  const runId = explanation.runId;
  const {
    request: retry,
    pending: retrying,
    error: retryError,
  } = useRequestExplanation(runId, ownerSecret);

  // Announce "ready" once when this view sees streaming turn into done, never
  // for an answer that was already saved when it opened.
  const [seenStatus, setSeenStatus] = useState(explanation.status);
  const [announceReady, setAnnounceReady] = useState(false);
  if (seenStatus !== explanation.status) {
    setSeenStatus(explanation.status);
    setAnnounceReady(seenStatus === "streaming" && done);
  }

  useEffect(() => {
    if (pendingFocusRunId === runId) {
      pendingFocusRunId = null;
      sectionRef.current?.focus();
    }
  }, [runId]);
  const badge =
    done &&
    explanation.model.length > 0 &&
    explanation.ttftMs !== null &&
    explanation.tokensPerSecond !== null &&
    explanation.completionTokens !== null
      ? {
          model: explanation.model,
          ttftMs: explanation.ttftMs,
          tokensPerSecond: explanation.tokensPerSecond,
          completionTokens: explanation.completionTokens,
        }
      : null;

  return (
    <section
      ref={sectionRef}
      id={explanationSectionId(runId)}
      tabIndex={-1}
      aria-label="Run explanation"
      aria-busy={streaming}
      className={`core-expand flex min-w-0 flex-col gap-3 border-t border-[var(--core-line)] ${
        compact ? "pt-3" : "pt-4"
      }`}
    >
      <p role="status" className="sr-only">
        {announceReady ? "Explanation ready" : ""}
      </p>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-[11px] font-semibold tracking-[0.08em] text-[var(--core-mute)] uppercase">
          Why this route
        </span>
        {streaming && (
          <StreamingElapsed
            label={waiting ? "Waiting for first token…" : "Streaming…"}
            startedAt={explanation.startedAt}
            active={streaming}
          />
        )}
        {badge && <NebiusBadge {...badge} compact={compact} />}
      </div>

      {failed ? (
        <div className="flex flex-wrap items-center gap-2">
          <p
            role="alert"
            className="text-[13px] leading-relaxed text-[var(--status-err)]"
          >
            Explanation failed.
          </p>
          {retryEnabled && (
            <button
              type="button"
              className="core-btn-secondary"
              data-size="sm"
              disabled={retrying}
              aria-busy={retrying}
              onClick={() => {
                void retry();
              }}
            >
              <RouteIcon className="h-3.5 w-3.5" aria-hidden="true" />
              {retrying ? "Retrying…" : "Try again"}
            </button>
          )}
          {retryError && (
            <span role="alert" className="text-[12px] text-[var(--status-err)]">
              {retryError}
            </span>
          )}
        </div>
      ) : waiting ? (
        <AnswerSkeleton lines={compact ? 2 : 3} />
      ) : (
        <ExplanationBody parsed={parsed} compact={compact} />
      )}

      {done && (
        <div className="core-fade-in flex flex-col gap-1 border-t border-[var(--core-line)] pt-2 text-[12px] leading-relaxed text-[var(--core-mute)]">
          <span>
            Written by an AI model on Nebius Token Factory. Check the logs
            before acting on it.
          </span>
          <span>
            Saved for this run. Anyone who opens it sees the same answer.
          </span>
        </div>
      )}
    </section>
  );
}

/** Time since the explanation request started, counted from the saved `startedAt`. */
function StreamingElapsed({
  label,
  startedAt,
  active,
}: {
  label: string;
  startedAt: number;
  active: boolean;
}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!active) return;
    const timer = window.setInterval(() => {
      setNow(Date.now());
    }, 250);
    return () => window.clearInterval(timer);
  }, [active]);

  // Clamped because the browser clock may run slightly behind the server's.
  const elapsedMs = Math.max(0, Math.round(now - startedAt));

  return (
    <>
      <span
        aria-hidden="true"
        className="tabular-nums font-mono text-[11px] text-[var(--core-mute)]"
      >
        {label} · {formatMs(elapsedMs)}
      </span>
      <span className="sr-only">{label}</span>
    </>
  );
}

function ExplanationBody({
  parsed,
  compact,
}: {
  parsed: ParsedExplanationText;
  compact: boolean;
}) {
  if (parsed.kind === "plain") {
    return (
      <p className="text-[13px] leading-relaxed break-words whitespace-pre-wrap text-[var(--core-mute)]">
        {parsed.text}
      </p>
    );
  }

  return (
    <div className="flex min-w-0 flex-col gap-3">
      {(parsed.whyProvider || parsed.whatHappened) && (
        <div
          className={
            compact
              ? "grid grid-cols-1 gap-3"
              : "grid grid-cols-1 gap-3 sm:grid-cols-2"
          }
        >
          {parsed.whyProvider && (
            <div className="flex min-w-0 flex-col gap-1">
              <span className="text-[12px] font-semibold text-[var(--core-fg)]">
                Why this Provider
              </span>
              <p className="text-[13px] leading-relaxed break-words whitespace-pre-wrap text-[var(--core-mute)]">
                {parsed.whyProvider}
              </p>
            </div>
          )}
          {parsed.whatHappened && (
            <div className="flex min-w-0 flex-col gap-1">
              <span className="text-[12px] font-semibold text-[var(--core-fg)]">
                What happened
              </span>
              <p className="text-[13px] leading-relaxed break-words whitespace-pre-wrap text-[var(--core-mute)]">
                {parsed.whatHappened}
              </p>
            </div>
          )}
        </div>
      )}
      {parsed.fix && <FixBlock fix={parsed.fix} />}
    </div>
  );
}

function FixBlock({ fix }: { fix: string }) {
  const isCommand = isSingleShellCommand(fix);
  const { copiedKey, copyError, copy } = useCopyFeedback<"fix">({
    errorMessage: "Clipboard access unavailable. Copy the command manually.",
  });
  const copied = copiedKey === "fix";

  return (
    <div className="flex min-w-0 flex-col gap-1.5">
      <span className="text-[12px] font-semibold text-[var(--core-fg)]">
        Fix
      </span>
      {isCommand ? (
        <>
          <div className="flex min-w-0 items-center gap-2 rounded-[6px] border border-[var(--core-line)] bg-[var(--core-paper)] px-3.5 py-1.5">
            <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto font-mono text-[13px] text-[var(--core-fg)]">
              <span
                className="font-bold text-[var(--core-accent)]"
                aria-hidden="true"
              >
                $
              </span>
              <span className="whitespace-nowrap">{fix}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                void copy("fix", fix);
              }}
              aria-label={copied ? "Copied fix command" : "Copy fix command"}
              className="core-chip-btn shrink-0"
            >
              {copied ? (
                <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <CopyIcon className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{copied ? "Copied" : "Copy"}</span>
            </button>
          </div>
          <p className="text-[12px] text-[var(--core-mute)]">
            Suggested from the logs. Check it before running.
          </p>
          {copyError && (
            <span role="alert" className="text-[12px] text-[var(--status-err)]">
              {copyError}
            </span>
          )}
        </>
      ) : (
        <p className="text-[13px] leading-relaxed break-words whitespace-pre-wrap text-[var(--core-mute)]">
          {fix}
        </p>
      )}
    </div>
  );
}

function AnswerSkeleton({ lines = 3 }: { lines?: number }) {
  return (
    <div className="flex flex-col gap-2" aria-hidden="true">
      {Array.from({ length: lines }, (_, index) => (
        <Skeleton
          key={index}
          className={`h-3 rounded-[3px] ${
            index === lines - 1 ? "w-3/5" : "w-full"
          }`}
        />
      ))}
    </div>
  );
}

function NebiusBadge({
  model,
  ttftMs,
  tokensPerSecond,
  completionTokens,
  compact,
}: {
  model: string;
  ttftMs: number;
  tokensPerSecond: number;
  completionTokens: number;
  compact: boolean;
}) {
  const shortModel = model.split("/").pop() ?? model;
  return (
    <span
      className="tabular-nums inline-flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 font-mono text-[11px] text-[var(--core-mute)]"
      title={`Nebius Token Factory · ${model}`}
    >
      <span className="font-semibold text-[var(--core-accent)]">Nebius</span>
      <span aria-hidden="true">·</span>
      <span className="break-all">{compact ? shortModel : model}</span>
      <span aria-hidden="true">·</span>
      <span>{formatMs(ttftMs)} first token</span>
      <span aria-hidden="true">·</span>
      <span>
        {formatNumber(tokensPerSecond)}
        {NBSP}tok/s
      </span>
      <span aria-hidden="true">·</span>
      <span>
        {formatNumber(completionTokens)}
        {NBSP}tokens
      </span>
    </span>
  );
}
