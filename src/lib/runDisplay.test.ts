import { describe, expect, it, vi } from "vitest";
import {
  formatBootDurationSeconds,
  formatSessionSandboxRef,
  getApplyFallbackDisabledReason,
  getRaceProviderDisabledReason,
  submitFormOnModEnter,
} from "./runDisplay";

describe("formatSessionSandboxRef", () => {
  it("returns the sandboxRef when present", () => {
    expect(formatSessionSandboxRef("sbx-123", "ready")).toBe("sbx-123");
    expect(formatSessionSandboxRef("sbx-123", "killed")).toBe("sbx-123");
  });

  it("shows provisioning text for active Sessions without a sandboxRef", () => {
    for (const status of ["queued", "booting", "ready", "closing"] as const) {
      expect(formatSessionSandboxRef(null, status)).toBe(
        "provisioning sandbox…",
      );
    }
  });

  it("shows No sandbox created for terminal Sessions without a sandboxRef", () => {
    for (const status of ["closed", "killed", "failed", "timed_out"] as const) {
      expect(formatSessionSandboxRef(null, status)).toBe("No sandbox created");
    }
  });
});

describe("formatBootDurationSeconds", () => {
  it("rounds milliseconds to one decimal place in seconds", () => {
    expect(formatBootDurationSeconds(1962)).toBe("~2.0 s boot");
    expect(formatBootDurationSeconds(1460)).toBe("~1.5 s boot");
  });
});

describe("getApplyFallbackDisabledReason", () => {
  it("returns No changes when valid and unedited", () => {
    expect(
      getApplyFallbackDisabledReason({
        saving: false,
        isValid: true,
        isEdited: false,
        minMs: 1500,
        maxMs: 30000,
      }),
    ).toBe("No changes");
  });

  it("returns range guidance when invalid", () => {
    expect(
      getApplyFallbackDisabledReason({
        saving: false,
        isValid: false,
        isEdited: true,
        minMs: 1500,
        maxMs: 30000,
      }),
    ).toBe("Enter 1500 to 30000 ms");
  });

  it("returns null when enabled or saving", () => {
    expect(
      getApplyFallbackDisabledReason({
        saving: false,
        isValid: true,
        isEdited: true,
        minMs: 1500,
        maxMs: 30000,
      }),
    ).toBeNull();
    expect(
      getApplyFallbackDisabledReason({
        saving: true,
        isValid: true,
        isEdited: false,
        minMs: 1500,
        maxMs: 30000,
      }),
    ).toBeNull();
  });
});

describe("getRaceProviderDisabledReason", () => {
  it("explains the 4-provider limit for unselected chips", () => {
    expect(
      getRaceProviderDisabledReason({
        isUnconfigured: false,
        isBudgetLocked: false,
        sizeBlockReason: null,
        isSelected: false,
        selectedCount: 4,
      }),
    ).toBe("4 of 4 selected");
  });

  it("keeps selected chips enabled at the limit", () => {
    expect(
      getRaceProviderDisabledReason({
        isUnconfigured: false,
        isBudgetLocked: false,
        sizeBlockReason: null,
        isSelected: true,
        selectedCount: 4,
      }),
    ).toBeNull();
  });

  it("prioritizes unconfigured, budget cap, and size block reasons", () => {
    expect(
      getRaceProviderDisabledReason({
        isUnconfigured: true,
        isBudgetLocked: false,
        sizeBlockReason: null,
        isSelected: false,
        selectedCount: 4,
      }),
    ).toBe("Unconfigured");
    expect(
      getRaceProviderDisabledReason({
        isUnconfigured: false,
        isBudgetLocked: true,
        sizeBlockReason: null,
        isSelected: false,
        selectedCount: 2,
      }),
    ).toBe("Budget cap reached");
    expect(
      getRaceProviderDisabledReason({
        isUnconfigured: false,
        isBudgetLocked: false,
        sizeBlockReason: "no large size",
        isSelected: false,
        selectedCount: 2,
      }),
    ).toBe("no large size");
  });
});

describe("submitFormOnModEnter", () => {
  it("submits on Ctrl+Enter and Cmd+Enter", () => {
    for (const mods of [
      { ctrlKey: true, metaKey: false },
      { ctrlKey: false, metaKey: true },
    ]) {
      const preventDefault = vi.fn();
      const requestSubmit = vi.fn();
      const handled = submitFormOnModEnter({
        ...mods,
        key: "Enter",
        preventDefault,
        currentTarget: {
          form: { requestSubmit } as unknown as HTMLFormElement,
        },
      });
      expect(handled).toBe(true);
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(requestSubmit).toHaveBeenCalledOnce();
    }
  });

  it("ignores plain Enter and non-Enter modified keys", () => {
    const preventDefault = vi.fn();
    const requestSubmit = vi.fn();
    expect(
      submitFormOnModEnter({
        ctrlKey: false,
        metaKey: false,
        key: "Enter",
        preventDefault,
        currentTarget: {
          form: { requestSubmit } as unknown as HTMLFormElement,
        },
      }),
    ).toBe(false);
    expect(
      submitFormOnModEnter({
        ctrlKey: true,
        metaKey: false,
        key: "k",
        preventDefault,
        currentTarget: {
          form: { requestSubmit } as unknown as HTMLFormElement,
        },
      }),
    ).toBe(false);
    expect(preventDefault).not.toHaveBeenCalled();
    expect(requestSubmit).not.toHaveBeenCalled();
  });
});
