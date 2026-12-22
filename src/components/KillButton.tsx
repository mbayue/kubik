import { OctagonXIcon } from "lucide-react";
import {
  KILL_CONFIRM_MS,
  killButtonLabel,
  killConfirmAnnouncement,
  resolveConfirmClick,
  type KillTargetKind,
} from "@/lib/killConfirm";
import { useConfirmWindow } from "@/lib/useConfirmWindow";

const TONE_CLASSES = {
  paper: {
    idle: "border-[var(--status-err)] bg-[var(--core-paper)] text-[var(--status-err)] hover:bg-[var(--status-err)] hover:text-[var(--core-paper)]",
    armed:
      "border-[var(--status-err)] bg-[var(--status-err)] text-[var(--core-paper)]",
  },
  terminal: {
    idle: "border-[var(--terminal-err)] text-[var(--terminal-err)] hover:bg-[var(--terminal-err)]/15",
    armed:
      "border-[var(--terminal-err)] bg-[var(--terminal-err)] text-[var(--terminal-bg)]",
  },
} as const;

export interface KillButtonProps {
  kind: KillTargetKind;
  killing: boolean;
  onKill: () => void;
  /** Layout and size classes; colors come from `tone`. */
  className: string;
  tone?: keyof typeof TONE_CLASSES;
  iconClassName?: string;
  /** Show "Kill" instead of "Kill run" while idle. */
  compact?: boolean;
}

/**
 * Two-step Kill control: the first click arms it ("Confirm kill"), a second
 * click within 5 seconds kills. It resets after the timeout or on blur. Give
 * it a `key` per Run or Session so an armed state never carries over.
 */
export function KillButton({
  kind,
  killing,
  onKill,
  className,
  tone = "paper",
  iconClassName = "h-3.5 w-3.5",
  compact = false,
}: KillButtonProps) {
  const confirm = useConfirmWindow<true>({
    resetMs: KILL_CONFIRM_MS,
    restoreFocus: false,
  });
  const armed = confirm.isArmed(true) && !killing;
  const toneClasses = TONE_CLASSES[tone];

  return (
    <>
      <button
        type="button"
        disabled={killing}
        onClick={() => {
          if (resolveConfirmClick(confirm.pending, true) === "confirm") {
            confirm.cancel();
            onKill();
          } else {
            confirm.arm(true);
          }
        }}
        onBlur={() => {
          if (confirm.pending !== null) confirm.cancel();
        }}
        className={`${className} transition-colors ${
          armed ? toneClasses.armed : toneClasses.idle
        }`}
      >
        <OctagonXIcon className={iconClassName} aria-hidden="true" />
        <span>{killButtonLabel(kind, { armed, killing, compact })}</span>
      </button>
      <span role="status" className="sr-only">
        {killConfirmAnnouncement(kind, armed)}
      </span>
    </>
  );
}
