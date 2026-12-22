/** What a Kill button stops. */
export type KillTargetKind = "run" | "session";

/** How long a first click on Kill stays armed before it resets. */
export const KILL_CONFIRM_MS = 5000;

/** What a click on a two-step confirm button should do. */
export function resolveConfirmClick<T>(
  pending: T | null,
  target: T,
): "arm" | "confirm" {
  return pending !== null && pending === target ? "confirm" : "arm";
}

/**
 * Kill button label: "Kill run" (or "Kill" in compact rows), then "Confirm
 * kill" after the first click, then "Killing…" while the request runs.
 */
export function killButtonLabel(
  kind: KillTargetKind,
  state: { armed: boolean; killing: boolean; compact?: boolean },
): string {
  if (state.killing) return "Killing…";
  if (state.armed) return "Confirm kill";
  if (state.compact) return "Kill";
  return kind === "run" ? "Kill run" : "Kill session";
}

/** Screen reader text for the armed state, empty while idle. */
export function killConfirmAnnouncement(
  kind: KillTargetKind,
  armed: boolean,
  resetMs: number = KILL_CONFIRM_MS,
): string {
  if (!armed) return "";
  const seconds = Math.max(1, Math.round(resetMs / 1000));
  return `Press Confirm kill within ${seconds} seconds to kill this ${kind}.`;
}
