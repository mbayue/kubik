import { useRef, type MouseEvent } from "react";
import { OctagonXIcon } from "lucide-react";
import {
  KILL_CONFIRM_MS,
  killButtonLabel,
  killConfirmAnnouncement,
  resolveKillClick,
  type KillTargetKind,
} from "@/lib/killConfirm";
import { useConfirmWindow } from "@/lib/useConfirmWindow";

/** Dark terminal header styles, where `.core-btn-secondary` does not fit. */
const TERMINAL_CLASSES = {
  base: "inline-flex min-h-11 items-center gap-1 rounded-[6px] border px-2.5 text-[12px] font-semibold transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-white disabled:cursor-not-allowed disabled:opacity-50 sm:min-h-7",
  idle: "border-[var(--terminal-err)] text-[var(--terminal-err)] hover:bg-[var(--terminal-err)]/15",
  armed:
    "border-[var(--terminal-err)] bg-[var(--terminal-err)] text-[var(--terminal-bg)]",
} as const;

export interface KillButtonProps {
  kind: KillTargetKind;
  killing: boolean;
  onKill: () => void;
  /**
   * Control that takes focus when the confirm closes and the Kill button is
   * disabled or gone (for example the selected feed row or the command input).
   */
  getFallbackFocus: () => HTMLElement | null;
  /**
   * "paper" is a small danger `.core-btn-secondary`; "terminal" fits the dark
   * terminal header.
   */
  tone?: "paper" | "terminal";
  /** Extra layout classes such as `ml-auto shrink-0`. */
  className?: string;
  /** Show "Kill" instead of "Kill run" while idle. */
  compact?: boolean;
}

/**
 * Two-step Kill control: the first click arms it ("Confirm kill"), a second
 * click within 5 seconds kills. A click within 400 ms of arming is ignored,
 * so a double-click does not kill. It resets after the timeout or on blur.
 * Give it a `key` per Run or Session so an armed state never carries over.
 */
export function KillButton({
  kind,
  killing,
  onKill,
  getFallbackFocus,
  tone = "paper",
  className = "",
  compact = false,
}: KillButtonProps) {
  const confirm = useConfirmWindow<"kill">({
    resetMs: KILL_CONFIRM_MS,
    getFallbackFocus,
  });
  const armedAtRef = useRef<number | null>(null);
  const armed = confirm.isArmed("kill") && !killing;
  const paper = tone === "paper";

  function handleClick(event: MouseEvent<HTMLButtonElement>) {
    const armedAt = confirm.pending !== null ? armedAtRef.current : null;
    const action = resolveKillClick(armedAt, event.timeStamp);
    if (action === "ignore") return;
    if (action === "arm") {
      armedAtRef.current = event.timeStamp;
      confirm.arm("kill");
      return;
    }
    armedAtRef.current = null;
    confirm.cancel();
    onKill();
  }

  return (
    <>
      <button
        ref={(element) => {
          confirm.registerTrigger("kill", element);
        }}
        type="button"
        disabled={killing}
        onClick={handleClick}
        onBlur={() => {
          if (confirm.pending !== null) confirm.cancel();
        }}
        data-size={paper ? "sm" : undefined}
        data-tone={paper ? "danger" : undefined}
        data-state={armed ? "armed" : undefined}
        className={
          paper
            ? `core-btn-secondary ${className}`
            : `${TERMINAL_CLASSES.base} ${
                armed ? TERMINAL_CLASSES.armed : TERMINAL_CLASSES.idle
              } ${className}`
        }
      >
        <OctagonXIcon
          className={paper ? "h-3.5 w-3.5" : "h-3 w-3"}
          aria-hidden="true"
        />
        <span>{killButtonLabel(kind, { armed, killing, compact })}</span>
      </button>
      <span role="status" className="sr-only">
        {killConfirmAnnouncement(kind, armed)}
      </span>
    </>
  );
}
