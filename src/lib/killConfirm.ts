/** What a Kill button stops. */
export type KillTargetKind = "run" | "session";

/** How long a first click on Kill stays armed before it resets. */
export const KILL_CONFIRM_MS = 5000;

/**
 * Clicks this soon after arming are ignored, so a fast double-click arms the
 * button instead of arming and confirming in one go.
 */
export const KILL_CONFIRM_GUARD_MS = 400;

/**
 * What a click on Kill should do. `armedAt` is when the button was armed, or
 * null while it is idle.
 */
export function resolveKillClick(
  armedAt: number | null,
  now: number,
  guardMs: number = KILL_CONFIRM_GUARD_MS,
): "arm" | "ignore" | "confirm" {
  if (armedAt === null) return "arm";
  return now - armedAt < guardMs ? "ignore" : "confirm";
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
