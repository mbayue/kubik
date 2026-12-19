import { useEffect, useRef } from "react";
import type { KubikTheme } from "@/lib/theme";

type Point = readonly [number, number];
type Rgb = readonly [number, number, number];

export type CoreActiveLayer = 0 | 1 | 2;

export interface CoreSculptureCanvasProps {
  activeLayer: CoreActiveLayer;
  isRunning: boolean;
  runPulseKey: number;
  theme: KubikTheme;
}

interface CoreCanvasPalette {
  paper: string;
  ink: string;
  sweepHighlight: string;
  ditherColors: readonly Rgb[];
}

const CORE_PALETTES: Record<KubikTheme, CoreCanvasPalette> = {
  light: {
    paper: "#f7f7f2",
    ink: "#183ee3",
    sweepHighlight: "#ffffff",
    ditherColors: [
      [17, 50, 212],
      [41, 73, 232],
      [131, 155, 255],
      [247, 247, 242],
    ],
  },
  dark: {
    paper: "#0d1017",
    ink: "#7c9bff",
    sweepHighlight: "#f3f4ef",
    ditherColors: [
      [224, 234, 255],
      [108, 142, 255],
      [40, 62, 146],
      [13, 16, 23],
    ],
  },
};

function rng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function drawBatchedDots(
  c: CanvasRenderingContext2D,
  dots: readonly number[],
  color: string,
): void {
  if (dots.length === 0) return;
  c.fillStyle = color;
  c.beginPath();
  for (let i = 0; i < dots.length; i += 3) {
    const size = dots[i + 2];
    c.rect(dots[i], dots[i + 1], size, size);
  }
  c.fill();
}

function path(
  c: CanvasRenderingContext2D,
  coords: readonly Point[],
  fill: string | CanvasGradient | null,
  stroke: string | null,
  width = 1,
): void {
  c.beginPath();
  coords.forEach(([x, y], i) => {
    if (i === 0) {
      c.moveTo(x, y);
    } else {
      c.lineTo(x, y);
    }
  });
  if (fill) {
    c.closePath();
    c.fillStyle = fill;
    c.fill();
  }
  if (stroke) {
    c.lineWidth = width;
    c.strokeStyle = stroke;
    c.stroke();
  }
}

function circle(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  r: number,
  col: string,
): void {
  c.fillStyle = col;
  c.beginPath();
  c.arc(x, y, r, 0, Math.PI * 2);
  c.fill();
}

function grad(
  c: CanvasRenderingContext2D,
  x: number,
  y: number,
  a: number,
  b: number,
  ...colors: string[]
): CanvasGradient {
  const g = c.createLinearGradient(x, y, a, b);
  colors.forEach((col, i) => {
    g.addColorStop(i / (colors.length - 1), col);
  });
  return g;
}

interface DitherLut {
  lutR: Uint8Array;
  lutG: Uint8Array;
  lutB: Uint8Array;
}

function createDitherLut(colors: readonly Rgb[]): DitherLut {
  const maxStop = colors.length - 1;
  const maxIdx = colors.length - 2;
  const lutR = new Uint8Array(256);
  const lutG = new Uint8Array(256);
  const lutB = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    const t = (i / 255) * maxStop;
    const n = t < maxIdx ? t | 0 : maxIdx;
    const f = t - n;
    const c0 = colors[n];
    const c1 = colors[n + 1];
    lutR[i] = Math.round(mix(c0[0], c1[0], f));
    lutG[i] = Math.round(mix(c0[1], c1[1], f));
    lutB[i] = Math.round(mix(c0[2], c1[2], f));
  }
  return { lutR, lutG, lutB };
}

function ditherRowRange(
  pixels: Uint8ClampedArray,
  w: number,
  startY: number,
  endY: number,
  size: number,
  amount: number,
  grain: number,
  lut: DitherLut,
  seedInput: number,
): number {
  const { lutR, lutG, lutB } = lut;
  const paperR = lutR[255];
  const paperG = lutG[255];
  const paperB = lutB[255];
  const invSize = 1 / size;
  const inv255 = 1 / 255;
  const w2 = w * 2;
  let seed = seedInput >>> 0;

  for (let y = startY; y < endY; y++) {
    const y033 = y * 0.33;
    const yPlusW2 = y + w2;
    let i = y * w * 4;
    for (let x = 0; x < w; x++, i += 4) {
      const rVal = pixels[i];
      if (rVal === 255) {
        pixels[i] = paperR;
        pixels[i + 1] = paperG;
        pixels[i + 2] = paperB;
        continue;
      }
      const a = rVal * inv255;
      const oneMinusA = 1 - a;
      const uRaw = (x + y033) * invSize;
      const u = uRaw - Math.floor(uRaw) - 0.5;
      const vRaw = (yPlusW2 - x * 0.33) * invSize;
      const v = vRaw - Math.floor(vRaw) - 0.5;
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      const randVal = seed / 4294967296;
      const ramp5 = oneMinusA * 5 < 1 ? oneMinusA * 5 : 1;
      const ramp7 = oneMinusA * 7 < 1 ? oneMinusA * 7 : 1;
      let t =
        a +
        (a >= (u * u + v * v) * 2.85 ? oneMinusA : -a) * amount * ramp5 +
        (randVal - 0.5) * grain * ramp7;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const idx = (t * 255 + 0.5) | 0;
      pixels[i] = lutR[idx];
      pixels[i + 1] = lutG[idx];
      pixels[i + 2] = lutB[idx];
    }
  }

  return seed;
}

function drawCoreVectors(
  c: CanvasRenderingContext2D,
  w: number,
  h: number,
  active: CoreActiveLayer,
): { size: number; s: number; x0: number; y0: number } {
  const size = Math.min(w, h);
  const s = size / 600;
  const x0 = (w - size) / 2;
  const y0 = (h - size) / 2;

  c.save();
  c.translate(x0, y0);
  c.scale(s, s);

  const rand = rng(357);
  c.fillStyle = "#fff";
  c.fillRect(-800, -800, 2400, 2400);

  const lightDots: number[] = [];
  const darkDots: number[] = [];
  for (let i = 0; i < 7200; i++) {
    const x = rand() * 540 + 30;
    const y = rand() * 520 + 28;
    const r = Math.hypot((x - 298) * 0.88, y - 290);
    if (r > 285 || rand() > 0.12 + (260 - r) / 240) continue;
    const isDark = rand() > 0.8;
    const a = rand() * 2.8;
    const target = isDark ? darkDots : lightDots;
    target.push(x, y, a);
  }
  drawBatchedDots(c, lightDots, "#bbb");
  drawBatchedDots(c, darkDots, "#777");

  c.save();
  c.translate(300, 464);
  c.scale(1, 0.34);
  const shadow = c.createRadialGradient(0, 0, 1, 0, 0, 252);
  shadow.addColorStop(0, "#858585");
  shadow.addColorStop(1, "#fff0");
  c.fillStyle = shadow;
  c.fillRect(-260, -260, 520, 520);
  c.restore();

  c.setLineDash([4, 5]);
  for (const x of [97, 300, 503]) {
    path(
      c,
      [
        [x, 35],
        [x, 536],
      ],
      null,
      "#979797",
      1,
    );
  }
  for (const y of [187, 387]) {
    for (const sign of [-1, 1]) {
      path(
        c,
        [
          [22, y + sign * 139],
          [578, y - sign * 139],
        ],
        null,
        "#999",
        1,
      );
    }
  }
  c.setLineDash([]);

  for (let layer = 2; layer >= 0; layer--) {
    const y = 162 + layer * 104;
    const depth = 53;
    const top: Point = [300, y - 103];
    const left: Point = [97, y];
    const front: Point = [300, y + 103];
    const right: Point = [503, y];
    const low = ([x, b]: Point): Point => [x, b + depth];
    const isActive = layer === active;

    path(
      c,
      [left, front, low(front), low(left)],
      grad(
        c,
        97,
        y,
        300,
        y + 60,
        ...(isActive ? ["#222", "#000"] : ["#bebebe", "#515151"]),
      ),
      "#181818",
      1,
    );
    path(
      c,
      [front, right, low(right), low(front)],
      grad(
        c,
        300,
        y + 104,
        503,
        y,
        ...(isActive ? ["#000", "#242424"] : ["#191919", "#888"]),
      ),
      "#141414",
      1,
    );
    path(
      c,
      [top, right, front, left],
      grad(
        c,
        130,
        y - 55,
        480,
        y + 90,
        ...(isActive
          ? ["#090909", "#484848", "#171717"]
          : ["#fafafa", "#d7d7d7", "#f7f7f7"]),
      ),
      "#222",
      1.1,
    );

    for (let k = 1; k < 16; k++) {
      const u = k / 16;
      for (const dir of [-1, 1]) {
        path(
          c,
          [
            [300 + dir * 203 * u, y - 103 + u * 103],
            [300 - dir * 203 * (1 - u), y + u * 103],
          ],
          null,
          isActive ? "#ffffff27" : "#0002",
          0.72,
        );
      }
    }

    path(c, [left, front, right], null, "#fff", 1.3);

    for (let i = 0; i < 31; i++) {
      const x = 481 - i * 3.6;
      const b = y + ((503 - x) * 103) / 203;
      path(
        c,
        [
          [x, b + 15],
          [x, b + 37],
        ],
        null,
        "#eee",
        1.3,
      );
    }

    for (let k = 0; k < 3; k++) {
      circle(
        c,
        120 + k * 11,
        y + 38 + k * 5.6,
        2.65,
        k === layer ? "#fff" : "#222",
      );
    }

    const lightGrain: number[] = [];
    const darkGrain: number[] = [];
    for (let k = 0; k < 1600; k++) {
      const x = rand() * 408 + 96;
      const yy = y + Math.abs(300 - x) * 0.505 + rand() * 45 - 100;
      const b = rand() * 1.8;
      const target = rand() < 0.5 ? lightGrain : darkGrain;
      target.push(x, yy, b);
    }
    drawBatchedDots(c, lightGrain, "#fff5");
    drawBatchedDots(c, darkGrain, "#0003");

    if (layer === 0) {
      c.save();
      c.transform(1, 0.505, -1, 0.505, 300, y);
      c.fillStyle = isActive ? "white" : "#111";
      c.font = '850 91px "Geist Variable", Geist, sans-serif';
      c.textAlign = "center";
      c.fillText("K", 0, 33);
      c.restore();
    }
  }

  c.restore();
  return { size, s, x0, y0 };
}

function createOverlayRenderer(
  c: CanvasRenderingContext2D,
  workCanvas: HTMLCanvasElement,
  s: number,
  x0: number,
  y0: number,
  active: CoreActiveLayer,
  theme: KubikTheme,
): (t: number) => void {
  const palette = CORE_PALETTES[theme];

  return (t: number) => {
    c.save();
    c.resetTransform();
    c.clearRect(0, 0, workCanvas.width, workCanvas.height);
    c.drawImage(workCanvas, 0, 0);
    c.restore();

    c.save();
    c.translate(x0, y0);
    c.scale(s, s);

    const yy = 162 + active * 104;
    for (let k = 0; k < 2; k++) {
      const start = k ? 503 : 97;
      const end = k ? 582 : 18;
      const sign = k ? 1 : -1;
      const pts: Point[] = [
        [start, yy + 22],
        [start + sign * 36, yy + 4],
        [end, yy + 4],
      ];
      path(c, pts, null, palette.ink, 1.35);
      circle(c, end, yy + 4, 4.5, palette.ink);
      circle(c, start, yy + 22, 5, palette.paper);
      circle(c, start, yy + 22, 3, palette.ink);
    }

    if (t > 0 && t < 1) {
      const y = 162 + 208 * t;
      c.globalAlpha = Math.sin(Math.PI * t);
      path(
        c,
        [
          [97, y],
          [300, y + 103],
          [503, y],
        ],
        null,
        palette.sweepHighlight,
        5,
      );
      path(
        c,
        [
          [97, y + 5],
          [300, y + 108],
          [503, y + 5],
        ],
        null,
        palette.ink,
        2,
      );
    }

    c.restore();
  };
}

/**
 * Faithful React port of the Core isometric halftone dither sculpture renderer.
 */
export function CoreSculptureCanvas({
  activeLayer,
  isRunning,
  runPulseKey,
  theme,
}: CoreSculptureCanvasProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const perFrameRef = useRef<((t: number) => void) | null>(null);
  const lastPaintRef = useRef<{
    w: number;
    h: number;
    dpr: number;
    activeLayer: CoreActiveLayer;
    theme: KubikTheme;
    fontsLoaded: boolean;
  } | null>(null);
  const phaseRef = useRef(0);
  const isRunningRef = useRef(isRunning);

  useEffect(() => {
    isRunningRef.current = isRunning;
  }, [isRunning]);

  useEffect(() => {
    const container = containerRef.current;
    const canvas = canvasRef.current;
    if (!container || !canvas) return;

    let disposed = false;
    let rafId = 0;
    let jobId = 0;
    let inFlightKey: string | null = null;
    let fontTimerId: number | null = null;

    const cancelActiveJob = () => {
      jobId += 1;
      inFlightKey = null;
      if (rafId !== 0) {
        window.cancelAnimationFrame(rafId);
        rafId = 0;
      }
    };

    const startPaint = () => {
      if (disposed) return;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (w <= 0 || h <= 0) return;

      const maxDim = Math.max(w, h);
      const dpr = Math.min(window.devicePixelRatio || 1, 1.5, 800 / maxDim);
      const fontsLoaded =
        typeof document === "undefined" ||
        !document.fonts ||
        document.fonts.status === "loaded";
      const key = `${w}x${h}@${dpr}:${activeLayer}:${theme}:${fontsLoaded}`;
      const prev = lastPaintRef.current;
      if (
        perFrameRef.current !== null &&
        prev !== null &&
        prev.w === w &&
        prev.h === h &&
        prev.dpr === dpr &&
        prev.activeLayer === activeLayer &&
        prev.theme === theme &&
        prev.fontsLoaded === fontsLoaded
      ) {
        return;
      }
      if (inFlightKey === key) {
        return;
      }

      cancelActiveJob();
      const myJobId = jobId;
      inFlightKey = key;

      rafId = window.requestAnimationFrame(() => {
        rafId = 0;
        if (disposed || myJobId !== jobId) return;

        const physW = Math.round(w * dpr);
        const physH = Math.round(h * dpr);
        if (physW <= 0 || physH <= 0) {
          inFlightKey = null;
          return;
        }

        const workCanvas = document.createElement("canvas");
        workCanvas.width = physW;
        workCanvas.height = physH;
        const workCtx = workCanvas.getContext("2d", {
          willReadFrequently: true,
        });
        if (!workCtx) {
          inFlightKey = null;
          return;
        }

        workCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
        const { s, x0, y0 } = drawCoreVectors(workCtx, w, h, activeLayer);
        const ditherSize = Math.max(2.8, 4.2 * s) * dpr;
        const lut = createDitherLut(CORE_PALETTES[theme].ditherColors);

        rafId = window.requestAnimationFrame(() => {
          rafId = 0;
          if (disposed || myJobId !== jobId) return;

          const frame = workCtx.getImageData(0, 0, physW, physH);
          const pixels = frame.data;
          let y = 0;
          let seed = 514 >>> 0;
          const batchRows = 32;

          const runSlice = () => {
            rafId = 0;
            if (disposed || myJobId !== jobId) return;

            const sliceStart = performance.now();
            let batches = 0;
            while (
              y < physH &&
              (batches === 0 || performance.now() - sliceStart < 6)
            ) {
              const endY = Math.min(physH, y + batchRows);
              seed = ditherRowRange(
                pixels,
                physW,
                y,
                endY,
                ditherSize,
                0.62,
                0.055,
                lut,
                seed,
              );
              y = endY;
              batches += 1;
            }

            if (y < physH) {
              rafId = window.requestAnimationFrame(runSlice);
              return;
            }

            workCtx.putImageData(frame, 0, 0);
            const visibleCtx = canvas.getContext("2d", {
              willReadFrequently: true,
            });
            inFlightKey = null;
            if (!visibleCtx) return;

            canvas.width = physW;
            canvas.height = physH;
            visibleCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
            lastPaintRef.current = {
              w,
              h,
              dpr,
              activeLayer,
              theme,
              fontsLoaded,
            };
            perFrameRef.current = createOverlayRenderer(
              visibleCtx,
              workCanvas,
              s,
              x0,
              y0,
              activeLayer,
              theme,
            );
            perFrameRef.current(phaseRef.current);
          };

          runSlice();
        });
      });
    };

    const waitingForFonts =
      typeof document !== "undefined" &&
      document.fonts &&
      document.fonts.status !== "loaded";
    let initialScheduled = false;

    if (waitingForFonts) {
      fontTimerId = window.setTimeout(() => {
        fontTimerId = null;
        initialScheduled = true;
        startPaint();
      }, 200);
      void document.fonts.ready.then(() => {
        if (disposed) return;
        if (fontTimerId !== null) {
          window.clearTimeout(fontTimerId);
          fontTimerId = null;
        }
        if (!initialScheduled || lastPaintRef.current?.fontsLoaded !== true) {
          initialScheduled = true;
          startPaint();
        }
      });
    } else {
      initialScheduled = true;
      startPaint();
    }

    const observer = new ResizeObserver(() => {
      if (initialScheduled || !waitingForFonts) {
        startPaint();
      }
    });
    observer.observe(container);

    return () => {
      disposed = true;
      cancelActiveJob();
      if (fontTimerId !== null) {
        window.clearTimeout(fontTimerId);
      }
      observer.disconnect();
      perFrameRef.current = null;
    };
  }, [activeLayer, theme]);

  useEffect(() => {
    if (!isRunning && runPulseKey === 0) {
      phaseRef.current = 0;
      perFrameRef.current?.(0);
      return;
    }

    const media =
      typeof window !== "undefined" && window.matchMedia
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;

    if (media?.matches) {
      phaseRef.current = 0;
      perFrameRef.current?.(0);
      return;
    }

    let rafId = 0;
    const start = performance.now();
    const durationMs = 1450;

    const tick = (now: number) => {
      if (media?.matches) {
        phaseRef.current = 0;
        perFrameRef.current?.(0);
        return;
      }

      const elapsed = now - start;
      if (elapsed < durationMs) {
        phaseRef.current = elapsed / durationMs;
        perFrameRef.current?.(phaseRef.current);
        rafId = window.requestAnimationFrame(tick);
      } else if (isRunningRef.current) {
        phaseRef.current = (elapsed % durationMs) / durationMs;
        perFrameRef.current?.(phaseRef.current);
        rafId = window.requestAnimationFrame(tick);
      } else {
        phaseRef.current = 0;
        perFrameRef.current?.(0);
      }
    };

    rafId = window.requestAnimationFrame(tick);

    const handleMotionChange = () => {
      if (media?.matches) {
        window.cancelAnimationFrame(rafId);
        phaseRef.current = 0;
        perFrameRef.current?.(0);
      }
    };
    media?.addEventListener?.("change", handleMotionChange);

    return () => {
      window.cancelAnimationFrame(rafId);
      media?.removeEventListener?.("change", handleMotionChange);
    };
  }, [isRunning, runPulseKey]);

  return (
    <div ref={containerRef} className="core-art" aria-hidden="true">
      <canvas ref={canvasRef} />
    </div>
  );
}
