// @vitest-environment node
import { describe, expect, it, vi } from "vitest";
import {
  createCanvasResizeHandler,
  updateCanvasBackingStore,
} from "../lib/harborCanvasResize";

describe("HarborScene resize behavior", () => {
  it("only resizes a changed backing store and redraws in the observer callback", () => {
    let boxSize = { width: 800, height: 400 };
    const widthWrites: number[] = [];
    const heightWrites: number[] = [];
    const canvas = {
      get width() {
        return widthWrites[widthWrites.length - 1] ?? 800;
      },
      set width(value: number) {
        widthWrites.push(value);
      },
      get height() {
        return heightWrites[heightWrites.length - 1] ?? 400;
      },
      set height(value: number) {
        heightWrites.push(value);
      },
    };
    const drawArrays = vi.fn();
    const animationFrames: FrameRequestCallback[] = [];
    let frameRan = false;
    let resizeCallback: (() => void) | undefined;

    class StubResizeObserver {
      constructor(callback: () => void) {
        resizeCallback = callback;
      }
      observe() {}
    }

    const requestAnimationFrame = (callback: FrameRequestCallback) => {
      animationFrames.push(callback);
      return animationFrames.length;
    };
    const resizeObserver = new StubResizeObserver(
      createCanvasResizeHandler({
        layout: () =>
          updateCanvasBackingStore(canvas, boxSize.width, boxSize.height),
        redraw: () => drawArrays(),
        wake: () =>
          requestAnimationFrame(() => {
            frameRan = true;
          }),
      }),
    );
    resizeObserver.observe();

    resizeCallback?.();
    expect(widthWrites).toEqual([]);
    expect(heightWrites).toEqual([]);
    expect(drawArrays).not.toHaveBeenCalled();

    boxSize = { width: 1024, height: 512 };
    resizeCallback?.();

    expect(widthWrites).toEqual([1024]);
    expect(heightWrites).toEqual([512]);
    expect(drawArrays).toHaveBeenCalledTimes(1);
    expect(frameRan).toBe(false);
    expect(animationFrames).toHaveLength(2);
    animationFrames[1](0);
    expect(frameRan).toBe(true);
  });
});
