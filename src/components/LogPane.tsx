import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { Doc } from "../../convex/_generated/dataModel";
import {
  LOG_WINDOW_SIZE,
  anchoredScrollTop,
  formatEarlierChunksLabel,
  isNearBottom,
  nextFrozenStart,
  windowLogs,
} from "@/lib/logWindow";
import { logStreamColor } from "@/lib/runDisplay";

export interface LogPaneEntry {
  _id: string;
  stream: Doc<"runLogs">["stream"];
  text: string;
}

export interface LogPaneProps {
  logs: ReadonlyArray<LogPaneEntry>;
  ariaLabel: string;
  /** Sizing and padding classes for the scroll container. */
  className: string;
  /** Shown instead of rows while there are no chunks (waiting, loading, missing). */
  empty: ReactNode;
  /** Gap between the `[stream]` tag and the chunk text. */
  rowGapClassName?: string;
}

/**
 * Terminal log pane shared by Mission Control, the Race lanes and the landing
 * page. Renders the newest chunks with a "Show earlier" button above them and
 * stays pinned to the bottom while the reader has not scrolled up. While they
 * are scrolled up the window stops sliding, so new output never moves the
 * text in view. Give it a `key` per Run or Session so the expanded state
 * resets on selection.
 */
export function LogPane({
  logs,
  ariaLabel,
  className,
  empty,
  rowGapClassName = "gap-3",
}: LogPaneProps) {
  const [expanded, setExpanded] = useState(false);
  const [frozenStart, setFrozenStart] = useState<number | null>(null);
  const paneRef = useRef<HTMLDivElement | null>(null);
  const followTailRef = useRef(true);
  const anchorRef = useRef<{ scrollTop: number; scrollHeight: number } | null>(
    null,
  );
  const { visible, hiddenCount } = windowLogs(
    logs,
    expanded,
    LOG_WINDOW_SIZE,
    frozenStart,
  );
  const lastId = visible.length > 0 ? visible[visible.length - 1]._id : null;

  useLayoutEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const anchor = anchorRef.current;
    if (anchor) {
      anchorRef.current = null;
      pane.scrollTop = anchoredScrollTop(anchor, pane.scrollHeight);
      return;
    }
    if (followTailRef.current) {
      pane.scrollTop = pane.scrollHeight;
    }
  }, [lastId, visible.length]);

  function handleShowEarlier() {
    const pane = paneRef.current;
    if (pane) {
      anchorRef.current = {
        scrollTop: pane.scrollTop,
        scrollHeight: pane.scrollHeight,
      };
      pane.focus({ preventScroll: true });
    }
    setExpanded(true);
  }

  return (
    <div
      ref={paneRef}
      role="log"
      aria-live="off"
      aria-label={ariaLabel}
      tabIndex={0}
      onScroll={(event) => {
        const nearBottom = isNearBottom(event.currentTarget);
        followTailRef.current = nearBottom;
        const next = nextFrozenStart(frozenStart, nearBottom, hiddenCount);
        if (next !== frozenStart) setFrozenStart(next);
      }}
      className={className}
    >
      {logs.length === 0 ? (
        empty
      ) : (
        <>
          {hiddenCount > 0 && (
            <button
              type="button"
              className="core-term-btn mb-2"
              onClick={handleShowEarlier}
            >
              {formatEarlierChunksLabel(hiddenCount)}
            </button>
          )}
          {visible.map((entry) => (
            <div
              key={entry._id}
              className={`flex ${rowGapClassName} py-0.5 break-words`}
              style={{ color: logStreamColor(entry.stream) }}
            >
              <span
                className="shrink-0"
                style={{ color: "var(--terminal-muted)" }}
              >
                [{entry.stream}]
              </span>
              <span className="min-w-0 flex-1 whitespace-pre-wrap break-words">
                {entry.text}
              </span>
            </div>
          ))}
        </>
      )}
    </div>
  );
}
