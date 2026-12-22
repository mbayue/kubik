import { describe, expect, it } from "vitest";
import { isByokDraftDirty } from "./byok";

describe("isByokDraftDirty", () => {
  it("is clean when nothing was typed and nothing is saved", () => {
    expect(isByokDraftDirty({}, {})).toBe(false);
    expect(isByokDraftDirty({ daytonaApiKey: "", boxdRegion: "   " }, {})).toBe(
      false,
    );
  });

  it("is clean when the draft matches the saved keys apart from whitespace", () => {
    const saved = { daytonaApiKey: "dtn_1", blaxelWorkspace: "ws" };
    expect(isByokDraftDirty({ ...saved }, saved)).toBe(false);
    expect(
      isByokDraftDirty(
        { daytonaApiKey: " dtn_1 ", blaxelWorkspace: "ws\n" },
        saved,
      ),
    ).toBe(false);
  });

  it("is dirty when a key was typed, changed or removed", () => {
    expect(isByokDraftDirty({ luxorApiKey: "lx_1" }, {})).toBe(true);
    expect(
      isByokDraftDirty({ daytonaApiKey: "dtn_2" }, { daytonaApiKey: "dtn_1" }),
    ).toBe(true);
    expect(
      isByokDraftDirty({ daytonaApiKey: "" }, { daytonaApiKey: "dtn_1" }),
    ).toBe(true);
  });

  it("checks every BYOK field, including the Blaxel workspace and Boxd region", () => {
    for (const field of [
      "daytonaApiKey",
      "blaxelApiKey",
      "blaxelWorkspace",
      "instaboxApiKey",
      "boxdApiKey",
      "boxdRegion",
      "luxorApiKey",
    ] as const) {
      expect(isByokDraftDirty({ [field]: "x" }, {}), field).toBe(true);
    }
  });
});
