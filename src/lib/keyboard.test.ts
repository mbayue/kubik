import { describe, expect, it, vi } from "vitest";
import {
  canReturnFocus,
  getRovingIndex,
  resolveByokOpener,
  submitFormOnModEnter,
  type FocusReturnCandidate,
  type ModEnterKeyEvent,
} from "./keyboard";

function keyEvent(overrides: Partial<ModEnterKeyEvent> = {}) {
  const preventDefault = vi.fn();
  const requestSubmit = vi.fn();
  const event: ModEnterKeyEvent = {
    key: "Enter",
    metaKey: false,
    ctrlKey: true,
    shiftKey: false,
    altKey: false,
    repeat: false,
    keyCode: 13,
    nativeEvent: { isComposing: false },
    preventDefault,
    currentTarget: { form: { requestSubmit } as unknown as HTMLFormElement },
    ...overrides,
  };
  return { event, preventDefault, requestSubmit };
}

describe("submitFormOnModEnter", () => {
  it("submits on Ctrl+Enter and Cmd+Enter", () => {
    for (const mods of [
      { ctrlKey: true, metaKey: false },
      { ctrlKey: false, metaKey: true },
    ]) {
      const { event, preventDefault, requestSubmit } = keyEvent(mods);
      expect(submitFormOnModEnter(event)).toBe(true);
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(requestSubmit).toHaveBeenCalledOnce();
    }
  });

  it("ignores plain Enter and modified non-Enter keys", () => {
    for (const overrides of [
      { ctrlKey: false },
      { key: "k" },
    ] satisfies Partial<ModEnterKeyEvent>[]) {
      const { event, preventDefault, requestSubmit } = keyEvent(overrides);
      expect(submitFormOnModEnter(event)).toBe(false);
      expect(preventDefault).not.toHaveBeenCalled();
      expect(requestSubmit).not.toHaveBeenCalled();
    }
  });

  it("ignores IME composition", () => {
    for (const overrides of [
      { nativeEvent: { isComposing: true } },
      { keyCode: 229 },
    ] satisfies Partial<ModEnterKeyEvent>[]) {
      const { event, preventDefault, requestSubmit } = keyEvent(overrides);
      expect(submitFormOnModEnter(event)).toBe(false);
      expect(preventDefault).not.toHaveBeenCalled();
      expect(requestSubmit).not.toHaveBeenCalled();
    }
  });

  it("ignores Shift, Alt and auto-repeat", () => {
    for (const overrides of [
      { shiftKey: true },
      { altKey: true },
      { repeat: true },
    ] satisfies Partial<ModEnterKeyEvent>[]) {
      const { event, preventDefault, requestSubmit } = keyEvent(overrides);
      expect(submitFormOnModEnter(event)).toBe(false);
      expect(preventDefault).not.toHaveBeenCalled();
      expect(requestSubmit).not.toHaveBeenCalled();
    }
  });

  it("does nothing harmful when the input has no form", () => {
    const { event, preventDefault } = keyEvent({
      currentTarget: { form: null },
    });
    expect(submitFormOnModEnter(event)).toBe(true);
    expect(preventDefault).toHaveBeenCalledOnce();
  });
});

describe("getRovingIndex", () => {
  it("moves forward and back with the arrow keys, wrapping at the ends", () => {
    expect(getRovingIndex("ArrowRight", 0, 3)).toBe(1);
    expect(getRovingIndex("ArrowDown", 2, 3)).toBe(0);
    expect(getRovingIndex("ArrowLeft", 0, 3)).toBe(2);
    expect(getRovingIndex("ArrowUp", 2, 3)).toBe(1);
  });

  it("jumps to the first and last option with Home and End", () => {
    expect(getRovingIndex("Home", 2, 3)).toBe(0);
    expect(getRovingIndex("End", 0, 3)).toBe(2);
  });

  it("ignores other keys and empty groups", () => {
    expect(getRovingIndex("Enter", 1, 3)).toBeNull();
    expect(getRovingIndex(" ", 1, 3)).toBeNull();
    expect(getRovingIndex("ArrowRight", 0, 0)).toBeNull();
  });
});

describe("canReturnFocus", () => {
  function candidate(
    overrides: Partial<FocusReturnCandidate> = {},
  ): FocusReturnCandidate {
    return {
      connected: true,
      visible: true,
      tabIndex: 0,
      disabled: false,
      ariaDisabled: false,
      ...overrides,
    };
  }

  it("accepts a connected, visible, enabled opener", () => {
    expect(canReturnFocus(candidate())).toBe(true);
    expect(canReturnFocus(candidate({ tabIndex: 2 }))).toBe(true);
  });

  it("rejects an opener that left the document, such as a closed menu item", () => {
    expect(canReturnFocus(candidate({ connected: false }))).toBe(false);
  });

  it("rejects a hidden opener, such as one inside a closed menu", () => {
    expect(canReturnFocus(candidate({ visible: false }))).toBe(false);
  });

  it("rejects a disabled, aria-disabled or programmatic-only opener", () => {
    expect(canReturnFocus(candidate({ disabled: true }))).toBe(false);
    expect(canReturnFocus(candidate({ ariaDisabled: true }))).toBe(false);
    expect(canReturnFocus(candidate({ tabIndex: -1 }))).toBe(false);
  });

  it("rejects a missing snapshot", () => {
    expect(canReturnFocus(null)).toBe(false);
  });
});

describe("resolveByokOpener", () => {
  const button = { tagName: "BUTTON" } as HTMLElement;
  const main = { tagName: "MAIN" } as HTMLElement;

  it("prefers the control the current click named over a focused page container", () => {
    expect(resolveByokOpener({ clicked: button, activeElement: main })).toBe(
      button,
    );
  });

  it("falls back to the active element when no click is in progress", () => {
    expect(resolveByokOpener({ clicked: null, activeElement: button })).toBe(
      button,
    );
  });

  it("names no opener when neither source has a control", () => {
    expect(
      resolveByokOpener({ clicked: null, activeElement: null }),
    ).toBeNull();
  });
});
