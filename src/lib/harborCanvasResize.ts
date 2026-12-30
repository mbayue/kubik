export interface CanvasBackingStore {
  width: number;
  height: number;
}

export function updateCanvasBackingStore(
  canvas: CanvasBackingStore,
  width: number,
  height: number,
): boolean {
  if (canvas.width === width && canvas.height === height) return false;
  canvas.width = width;
  canvas.height = height;
  return true;
}

export function createCanvasResizeHandler(options: {
  layout: () => boolean;
  redraw: () => void;
  wake: () => void;
}): () => void {
  return () => {
    if (options.layout()) options.redraw();
    options.wake();
  };
}
