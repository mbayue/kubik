import { describe, expect, it } from "vitest";
import {
  KILL_CONFIRM_GUARD_MS,
  KILL_CONFIRM_MS,
  killButtonLabel,
  killConfirmAnnouncement,
  resolveKillClick,
} from "./killConfirm";

describe("resolveKillClick", () => {
  it("arms on the first click", () => {
    expect(resolveKillClick(null, 1_000)).toBe("arm");
  });

  it("ignores a second click inside the double-click guard", () => {
    expect(KILL_CONFIRM_GUARD_MS).toBe(400);
    expect(resolveKillClick(1_000, 1_000)).toBe("ignore");
    expect(resolveKillClick(1_000, 1_250)).toBe("ignore");
    expect(resolveKillClick(1_000, 1_399)).toBe("ignore");
  });

  it("confirms once the guard has passed", () => {
    expect(resolveKillClick(1_000, 1_400)).toBe("confirm");
    expect(resolveKillClick(1_000, 4_000)).toBe("confirm");
  });

  it("honours a custom guard", () => {
    expect(resolveKillClick(0, 50, 100)).toBe("ignore");
    expect(resolveKillClick(0, 100, 100)).toBe("confirm");
    expect(resolveKillClick(0, 0, 0)).toBe("confirm");
  });
});

describe("killButtonLabel", () => {
  it("walks idle, armed and killing labels", () => {
    expect(killButtonLabel("run", { armed: false, killing: false })).toBe(
      "Kill run",
    );
    expect(killButtonLabel("session", { armed: false, killing: false })).toBe(
      "Kill session",
    );
    expect(
      killButtonLabel("run", { armed: false, killing: false, compact: true }),
    ).toBe("Kill");
    expect(killButtonLabel("run", { armed: true, killing: false })).toBe(
      "Confirm kill",
    );
    expect(killButtonLabel("session", { armed: true, killing: true })).toBe(
      "Killing…",
    );
  });

  it("uses sentence case and no em or en dashes", () => {
    for (const armed of [false, true]) {
      for (const killing of [false, true]) {
        const label = killButtonLabel("run", { armed, killing });
        expect(label).not.toMatch(/[\u2013\u2014]/);
        expect(label.slice(1)).toBe(label.slice(1).toLowerCase());
      }
    }
  });
});

describe("killConfirmAnnouncement", () => {
  it("announces the confirm window only while armed", () => {
    expect(killConfirmAnnouncement("run", false)).toBe("");
    expect(killConfirmAnnouncement("run", true)).toBe(
      "Press Confirm kill within 5 seconds to kill this run.",
    );
    expect(killConfirmAnnouncement("session", true, 3000)).toBe(
      "Press Confirm kill within 3 seconds to kill this session.",
    );
    expect(KILL_CONFIRM_MS).toBe(5000);
  });
});
