import { describe, expect, it } from "vitest";
import {
  LOG_WINDOW_SIZE,
  anchoredScrollTop,
  formatEarlierChunksLabel,
  isNearBottom,
  nextFrozenStart,
  windowLogs,
} from "./logWindow";

const makeLogs = (count: number) =>
  Array.from({ length: count }, (_, index) => ({ id: index }));

describe("windowLogs", () => {
  it("renders every chunk when the log fits in the window", () => {
    const logs = makeLogs(LOG_WINDOW_SIZE);
    const result = windowLogs(logs, false);
    expect(result.visible).toBe(logs);
    expect(result.hiddenCount).toBe(0);
  });

  it("keeps only the newest chunks and counts the hidden ones", () => {
    const logs = makeLogs(500);
    const result = windowLogs(logs, false);
    expect(result.visible).toHaveLength(LOG_WINDOW_SIZE);
    expect(result.visible[0]).toEqual({ id: 300 });
    expect(result.visible[result.visible.length - 1]).toEqual({ id: 499 });
    expect(result.hiddenCount).toBe(300);
  });

  it("shows everything once expanded", () => {
    const logs = makeLogs(500);
    const result = windowLogs(logs, true);
    expect(result.visible).toHaveLength(500);
    expect(result.hiddenCount).toBe(0);
  });

  it("honours a custom window size and handles an empty log", () => {
    expect(windowLogs(makeLogs(5), false, 2)).toEqual({
      visible: [{ id: 3 }, { id: 4 }],
      hiddenCount: 3,
    });
    expect(windowLogs([], false)).toEqual({ visible: [], hiddenCount: 0 });
  });
});

describe("windowLogs while the reader is scrolled up", () => {
  it("keeps the frozen start as new chunks arrive", () => {
    const before = windowLogs(makeLogs(250), false, LOG_WINDOW_SIZE, null);
    expect(before.hiddenCount).toBe(50);
    const after = windowLogs(
      makeLogs(260),
      false,
      LOG_WINDOW_SIZE,
      before.hiddenCount,
    );
    expect(after.hiddenCount).toBe(50);
    expect(after.visible[0]).toEqual({ id: 50 });
    expect(after.visible).toHaveLength(210);
  });

  it("does not start hiding chunks that were in view when the log fit", () => {
    const after = windowLogs(makeLogs(240), false, LOG_WINDOW_SIZE, 0);
    expect(after.hiddenCount).toBe(0);
    expect(after.visible).toHaveLength(240);
  });

  it("never hides more than the unfrozen window would", () => {
    expect(windowLogs(makeLogs(250), false, LOG_WINDOW_SIZE, 120)).toEqual(
      windowLogs(makeLogs(250), false, LOG_WINDOW_SIZE, null),
    );
  });
});

describe("nextFrozenStart", () => {
  it("freezes the current start when the reader leaves the bottom", () => {
    expect(nextFrozenStart(null, false, 40)).toBe(40);
  });

  it("keeps an existing freeze while the reader stays scrolled up", () => {
    expect(nextFrozenStart(40, false, 60)).toBe(40);
  });

  it("releases the freeze back at the tail", () => {
    expect(nextFrozenStart(40, true, 60)).toBeNull();
    expect(nextFrozenStart(null, true, 0)).toBeNull();
  });
});

describe("formatEarlierChunksLabel", () => {
  it("uses the singular for one chunk and groups large counts", () => {
    expect(formatEarlierChunksLabel(1, "en-US")).toBe("Show 1 earlier chunk");
    expect(formatEarlierChunksLabel(300, "en-US")).toBe(
      "Show 300 earlier chunks",
    );
    expect(formatEarlierChunksLabel(1200, "en-US")).toBe(
      "Show 1,200 earlier chunks",
    );
  });
});

describe("isNearBottom", () => {
  it("treats the bottom and a small gap as following the tail", () => {
    expect(
      isNearBottom({ scrollTop: 600, scrollHeight: 1000, clientHeight: 400 }),
    ).toBe(true);
    expect(
      isNearBottom({ scrollTop: 580, scrollHeight: 1000, clientHeight: 400 }),
    ).toBe(true);
  });

  it("stops following once the reader scrolled up", () => {
    expect(
      isNearBottom({ scrollTop: 300, scrollHeight: 1000, clientHeight: 400 }),
    ).toBe(false);
  });

  it("counts a pane without overflow as at the bottom", () => {
    expect(
      isNearBottom({ scrollTop: 0, scrollHeight: 200, clientHeight: 400 }),
    ).toBe(true);
  });
});

describe("anchoredScrollTop", () => {
  it("shifts scrollTop by the height added above the visible chunks", () => {
    expect(anchoredScrollTop({ scrollTop: 0, scrollHeight: 1000 }, 2500)).toBe(
      1500,
    );
    expect(
      anchoredScrollTop({ scrollTop: 120, scrollHeight: 1000 }, 1000),
    ).toBe(120);
  });
});
