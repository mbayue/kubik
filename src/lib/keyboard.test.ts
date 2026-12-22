import { describe, expect, it, vi } from "vitest";
import { submitFormOnModEnter, type ModEnterKeyEvent } from "./keyboard";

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
