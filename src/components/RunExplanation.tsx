import { useEffect, useState } from "react";
import { CheckIcon, CopyIcon, RouteIcon } from "lucide-react";
import { useMutation, useQuery } from "convex/react";
import type { FunctionReturnType } from "convex/server";
import { api } from "../../convex/_generated/api";
import type { Doc, Id } from "../../convex/_generated/dataModel";
import { Skeleton } from "@/components/ui/skeleton";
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
}

interface RunExplanationCardProps {
  runId: Id<"runs">;
  ownerSecret: string;
  compact?: boolean;
}

interface RunExplanationProps extends RunExplanationButtonProps {
  compact?: boolean;
  className?: string;
}

/** Explain control shown only for finished Runs without a saved answer. */
export function RunExplanationButton({
  runId,
  runStatus,
  attemptCount,
  ownerSecret,
}: RunExplanationButtonProps) {
  const enabled = useQuery(api.explanations.isRunExplanationEnabled, {});
  const explanation = useQuery(api.explanations.getRunExplanation, {
    runId,
    ownerSecret,
  });
  const requestExplanation = useMutation(
    api.explanations.requestRunExplanation,
  );
  const [requesting, setRequesting] = useState(false);
  const [errorState, setErrorState] = useState<{
    runId: Id<"runs">;
    message: string;
  } | null>(null);

  const answerExists =
    explanation !== undefined &&
    explanation !== null &&
    explanation.status !== "failed";
  const visible =
    enabled === true &&
    isFinishedRunStatus(runStatus) &&
    explanation !== undefined &&
    !answerExists;

  if (!visible) {
    return null;
  }

  const errorMessage = errorState?.runId === runId ? errorState.message : null;
  const needsAttention = needsExplanationAttention(runStatus, attemptCount);

  async function handleRequest() {
    setRequesting(true);
    setErrorState(null);
    try {
      await requestExplanation({ runId, ownerSecret });
    } catch (error) {
      setErrorState({
        runId,
        message: formatExplanationRequestError(error),
      });
    } finally {
      setRequesting(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      <button
        type="button"
        className="core-btn-secondary inline-flex min-h-11 items-center gap-1.5 px-3 font-mono text-[12px] sm:min-h-8"
        style={
          needsAttention
            ? {
                borderColor: "var(--core-segment-active-border)",
                background: "var(--core-segment-active-bg)",
                color: "var(--core-accent)",
              }
            : undefined
        }
        disabled={requesting}
        aria-busy={requesting}
        onClick={() => {
          void handleRequest();
        }}
      >
        <RouteIcon className="h-3.5 w-3.5" aria-hidden="true" />
        {explainButtonLabel(runStatus, attemptCount)}
      </button>
      {errorMessage && (
        <span
          role="alert"
          className="font-mono text-[11px] text-[var(--status-err)]"
        >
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
    />
  );
}

/** Button plus card stacked together, used by the landing page Quick Run result. */
export function RunExplanation({
  compact = false,
  className,
  ...buttonProps
}: RunExplanationProps) {
  return (
    <div
      className={`flex min-w-0 flex-col gap-2 empty:hidden ${className ?? ""}`}
    >
      <RunExplanationButton {...buttonProps} />
      <RunExplanationCard
        runId={buttonProps.runId}
        ownerSecret={buttonProps.ownerSecret}
        compact={compact}
      />
    </div>
  );
}

function ExplanationCardContent({
  explanation,
  compact,
}: {
  explanation: RunExplanationRecord;
  compact: boolean;
}) {
  const streaming = explanation.status === "streaming";
  const failed = explanation.status === "failed";
  const done = explanation.status === "done";
  const waiting = streaming && explanation.text.trim().length === 0;
  const parsed = parseExplanationText(explanation.text);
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
      aria-label="Run explanation"
      aria-busy={streaming}
      className={`core-expand flex min-w-0 flex-col gap-3 rounded-[6px] border border-[var(--core-line)] bg-[var(--core-paper)] ${
        compact ? "px-3 py-2.5" : "px-3.5 py-3"
      }`}
    >
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <span className="font-mono text-[11px] font-semibold tracking-[0.08em] text-[var(--core-mute)] uppercase">
          Why this route
        </span>
        {streaming && (
          <StreamingElapsed
            label={waiting ? "Waiting for first token" : "Streaming"}
          />
        )}
        {badge && <NebiusBadge {...badge} compact={compact} />}
      </div>

      {failed ? (
        <p
          role="alert"
          className="text-[13px] leading-relaxed text-[var(--status-err)]"
        >
          Explanation failed, try again
        </p>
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

function StreamingElapsed({ label }: { label: string }) {
  const [elapsedMs, setElapsedMs] = useState(0);

  useEffect(() => {
    const startedAt = performance.now();
    const timer = window.setInterval(() => {
      setElapsedMs(Math.max(0, Math.round(performance.now() - startedAt)));
    }, 50);
    return () => window.clearInterval(timer);
  }, []);

  return (
    <>
      <span
        aria-hidden="true"
        className="tabular-nums font-mono text-[11px] text-[var(--core-mute)]"
      >
        {label} · {elapsedMs} ms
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
          <div className="flex min-w-0 items-center gap-2 rounded-[6px] border border-[var(--core-line)] bg-[var(--core-paper)] px-3 py-1.5">
            <div className="flex min-w-0 flex-1 items-center gap-2 overflow-x-auto font-mono text-[12px] text-[var(--core-fg)]">
              <span className="font-bold text-[var(--core-accent)]">$</span>
              <span className="whitespace-nowrap">{fix}</span>
            </div>
            <button
              type="button"
              onClick={() => {
                void copy("fix", fix);
              }}
              aria-label={copied ? "Copied fix command" : "Copy fix command"}
              className="core-chip-btn min-h-11 shrink-0 px-2.5 font-mono text-[11px] sm:min-h-8"
            >
              {copied ? (
                <CheckIcon className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <CopyIcon className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{copied ? "Copied" : "Copy"}</span>
            </button>
          </div>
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
      <span>{Math.round(ttftMs)} ms first token</span>
      <span aria-hidden="true">·</span>
      <span>{tokensPerSecond} tok/s</span>
      <span aria-hidden="true">·</span>
      <span>{completionTokens} tokens</span>
    </span>
  );
}
