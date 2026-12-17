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

function sat(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function mix(a: number, b: number, t: number): number {
  return a + (b - a) * t;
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

function freeze(c: CanvasRenderingContext2D): () => void {
  const copy = document.createElement("canvas");
  copy.width = c.canvas.width;
  copy.height = c.canvas.height;
  const copyCtx = copy.getContext("2d");
  if (copyCtx) {
    copyCtx.drawImage(c.canvas, 0, 0);
  }
  return () => {
    c.save();
    c.resetTransform();
    c.clearRect(0, 0, copy.width, copy.height);
    c.drawImage(copy, 0, 0);
    c.restore();
  };
}

function dither(
  c: CanvasRenderingContext2D,
  colors: readonly Rgb[],
  size: number,
  amount: number,
  grain: number,
): void {
  const { width: w, height: h } = c.canvas;
  if (w <= 0 || h <= 0) return;

  const frame = c.getImageData(0, 0, w, h);
  const pixels = frame.data;
  const rand = rng(514);
  const lut = Array.from({ length: 256 }, (_, i) => {
    const t = (i / 255) * (colors.length - 1);
    const n = Math.min(Math.floor(t), colors.length - 2);
    return colors[n].map((v, k) => mix(v, colors[n + 1][k], t - n));
  });

  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const a = pixels[i] / 255;
      const u = (((x + y * 0.33) / size) % 1) - 0.5;
      const v = (((y - x * 0.33 + w * 2) / size) % 1) - 0.5;
      const t = sat(
        a +
          (a >= (u * u + v * v) * 2.85 ? 1 - a : -a) *
            amount *
            Math.min(1, 5 * (1 - a)) +
          (rand() - 0.5) * grain * Math.min(1, 7 * (1 - a)),
      );
      const col = lut[Math.round(t * 255)];
      pixels[i] = col[0];
      pixels[i + 1] = col[1];
      pixels[i + 2] = col[2];
    }
  }

  c.putImageData(frame, 0, 0);
}

function drawCore(
  c: CanvasRenderingContext2D,
  w: number,
  h: number,
  dpr: number,
  active: CoreActiveLayer,
  theme: KubikTheme,
): (t: number) => void {
  const size = Math.min(w, h);
  const s = size / 600;
  const x0 = (w - size) / 2;
  const y0 = (h - size) / 2;
  const palette = CORE_PALETTES[theme];

  c.save();
  c.translate(x0, y0);
  c.scale(s, s);

  const rand = rng(357);
  c.fillStyle = "#fff";
  c.fillRect(-800, -800, 2400, 2400);

  for (let i = 0; i < 7200; i++) {
    const x = rand() * 540 + 30;
    const y = rand() * 520 + 28;
    const r = Math.hypot((x - 298) * 0.88, y - 290);
    if (r > 285 || rand() > 0.12 + (260 - r) / 240) continue;
    c.fillStyle = rand() > 0.8 ? "#777" : "#bbb";
    const a = rand() * 2.8;
    c.fillRect(x, y, a, a);
  }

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

    for (let k = 0; k < 1600; k++) {
      const x = rand() * 408 + 96;
      const yy = y + Math.abs(300 - x) * 0.505 + rand() * 45 - 100;
      const b = rand() * 1.8;
      c.fillStyle = rand() < 0.5 ? "#fff5" : "#0003";
      c.fillRect(x, yy, b, b);
    }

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
  dither(c, palette.ditherColors, Math.max(2.8, 4.2 * s) * dpr, 0.62, 0.055);
  const restore = freeze(c);

  return (t: number) => {
    restore();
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

    const paint = () => {
      if (disposed) return;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      if (w <= 0 || h <= 0) return;

      const dpr = Math.min(window.devicePixelRatio || 1, 2, 2200 / w);
      const fontsLoaded =
        typeof document === "undefined" ||
        !document.fonts ||
        document.fonts.status === "loaded";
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

      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;

      lastPaintRef.current = {
        w,
        h,
        dpr,
        activeLayer,
        theme,
        fontsLoaded,
      };
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      perFrameRef.current = drawCore(ctx, w, h, dpr, activeLayer, theme);
      perFrameRef.current(phaseRef.current);
    };

    paint();

    const observer = new ResizeObserver(() => {
      paint();
    });
    observer.observe(container);

    if (
      typeof document !== "undefined" &&
      document.fonts &&
      document.fonts.status !== "loaded"
    ) {
      void document.fonts.ready.then(() => {
        paint();
      });
    }

    return () => {
      disposed = true;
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
