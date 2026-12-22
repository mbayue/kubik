import { describe, expect, it } from "vitest";
import {
  KILL_CONFIRM_MS,
  killButtonLabel,
  killConfirmAnnouncement,
  resolveConfirmClick,
} from "./killConfirm";

describe("resolveConfirmClick", () => {
  it("arms on the first click and confirms on a second click for the same target", () => {
    expect(resolveConfirmClick(null, "run-a")).toBe("arm");
    expect(resolveConfirmClick("run-a", "run-a")).toBe("confirm");
  });

  it("arms again when a different target was armed", () => {
    expect(resolveConfirmClick("run-a", "run-b")).toBe("arm");
    expect(resolveConfirmClick<boolean>(true, true)).toBe("confirm");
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
