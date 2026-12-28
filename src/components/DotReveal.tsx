import { useEffect, useRef } from "react";

const CELL = 7;
const DURATION_MS = 1300;

/**
 * Covers its parent with a dot pattern that dissolves the first time the
 * parent scrolls into view. Skipped when reduced motion is on.
 */
export function DotReveal() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    const box = canvas?.parentElement;
    const context = canvas?.getContext("2d");
    if (!canvas || !box || !context) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;

    let frame = 0;
    const scale = Math.min(window.devicePixelRatio || 1, 2);
    const width = box.clientWidth;
    const height = box.clientHeight;
    canvas.width = width * scale;
    canvas.height = height * scale;
    context.scale(scale, scale);
    const style = getComputedStyle(canvas);
    const ground = style.getPropertyValue("--core-surface");
    const ink = style.getPropertyValue("--core-accent");

    const paint = (progress: number) => {
      context.clearRect(0, 0, width, height);
      for (let y = 0; y * CELL < height; y++) {
        for (let x = 0; x * CELL < width; x++) {
          const px = (x + 0.5) * CELL;
          const py = (y + 0.5) * CELL;
          const wave = Math.sin(Math.hypot(px - width / 2, py - height) / 15);
          const grain =
            Math.abs(Math.sin(x * 12.9898 + y * 78.233) * 43758.5) % 1;
          const left =
            1 - (progress * 1.7 - (px / width) * 0.4 - grain * 0.3) / 1;
          if (left <= 0) continue;
          const cover = Math.min(1, left * 2.4);
          context.globalAlpha = cover;
          context.fillStyle = ground;
          context.fillRect(x * CELL, y * CELL, CELL + 0.5, CELL + 0.5);
          context.fillStyle = ink;
          context.beginPath();
          context.arc(px, py, (1.1 + (wave + 1) * 1.1) * cover, 0, Math.PI * 2);
          context.fill();
        }
      }
    };

    paint(0);
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        observer.disconnect();
        const startedAt = performance.now();
        const tick = (now: number) => {
          const progress = (now - startedAt) / DURATION_MS;
          if (progress >= 1) {
            context.clearRect(0, 0, width, height);
            return;
          }
          paint(progress);
          frame = requestAnimationFrame(tick);
        };
        frame = requestAnimationFrame(tick);
      },
      { threshold: 0.15 },
    );
    observer.observe(box);
    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
    };
  }, []);

  return (
    <canvas
      ref={canvasRef}
      aria-hidden="true"
      className="pointer-events-none absolute inset-0 z-10 h-full w-full"
    />
  );
}
