import { useEffect, useRef } from "react";
import duneUrl from "@/assets/scene-dunes.webp";
import horizonUrl from "@/assets/scene-horizon.webp";
import relayUrl from "@/assets/scene-relay.webp";
import buriedUrl from "@/assets/scene-buried.webp";
import {
  FRAGMENT_SHADER,
  GLYPH_CELL,
  GLYPH_RAMP,
  MAX_CUBES,
  VERTEX_SHADER,
} from "@/lib/ditherShader";
import { sceneCubes, type CubeMotion } from "@/lib/ditherCubes";

const SCENES = {
  dunes: { url: duneUrl, aspect: 1920 / 1000 },
  horizon: { url: horizonUrl, aspect: 2000 / 700 },
  relay: { url: relayUrl, aspect: 1400 / 820 },
  buried: { url: buriedUrl, aspect: 1280 / 640 },
} as const;

export interface DitherSceneProps {
  scene: keyof typeof SCENES;
  /** Part of the picture kept when the box crops it, from 0 to 1 on each axis. */
  focus?: readonly [number, number];
  /** Cubes in the sky: drifting past, or one flying to the gate during a Run. */
  cubes?: CubeMotion;
  /** Sends light waves across the ground while a Run is active. */
  active?: boolean;
  /** Draws once and then only follows the pointer, for screens people work in. */
  calm?: boolean;
  /** Clears the left side of the sky for text set on top of it. */
  quiet?: boolean;
  className?: string;
}

const REVEAL_MS = 1700;

/** Calm scenes that already assembled once, so moving between pages does not replay them. */
const assembled = new Set<string>();
const FRAME_MS = 1000 / 30;

function buildGlyphAtlas(scale: number): HTMLCanvasElement {
  const canvas = document.createElement("canvas");
  const width = Math.ceil(GLYPH_CELL.width * scale);
  const height = Math.ceil(GLYPH_CELL.height * scale);
  canvas.width = width * GLYPH_RAMP.length;
  canvas.height = height;
  const context = canvas.getContext("2d");
  if (!context) return canvas;
  context.fillStyle = "#fff";
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.font = `600 ${Math.round(height * 0.98)}px "Geist Mono Variable", Consolas, monospace`;
  [...GLYPH_RAMP].forEach((glyph, index) => {
    context.fillText(glyph, (index + 0.5) * width, height * 0.54);
  });
  return canvas;
}

function compile(
  gl: WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader | null {
  const shader = gl.createShader(type);
  if (!shader) return null;
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  return shader;
}

function readColor(style: CSSStyleDeclaration, name: string): number[] {
  const hex = style.getPropertyValue(name).trim().replace("#", "");
  return [0, 2, 4].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);
}

/**
 * A rendered desert of cube buildings, redrawn live as halftone dots in the
 * light theme and ASCII glyphs in the dark one. Decorative, so it is hidden
 * from assistive technology; without WebGL 2 the flat scene color stays.
 */
export function DitherScene({
  scene,
  focus = [0.5, 0.5],
  cubes = "none",
  active = false,
  calm = false,
  quiet = false,
  className = "",
}: DitherSceneProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const activeRef = useRef(active);
  const wakeRef = useRef<() => void>(() => {});
  const [focusX, focusY] = focus;

  useEffect(() => {
    activeRef.current = active;
    wakeRef.current();
  }, [active]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const box = canvas?.parentElement;
    if (!canvas || !box) return;
    const gl = canvas.getContext("webgl2", {
      antialias: false,
      powerPreference: "low-power",
    });
    if (!gl) return;

    const program = gl.createProgram();
    const vertex = compile(gl, gl.VERTEX_SHADER, VERTEX_SHADER);
    const fragment = compile(gl, gl.FRAGMENT_SHADER, FRAGMENT_SHADER);
    if (!vertex || !fragment) return;
    gl.attachShader(program, vertex);
    gl.attachShader(program, fragment);
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) return;
    gl.useProgram(program);
    const uniform = (name: string) => gl.getUniformLocation(program, name);
    const at = {
      size: uniform("uSize"),
      scale: uniform("uScale"),
      time: uniform("uTime"),
      reveal: uniform("uReveal"),
      night: uniform("uNight"),
      pulse: uniform("uPulse"),
      pointer: uniform("uPointer"),
      cubes: uniform("uCubes"),
    };
    gl.uniform1i(uniform("uScene"), 0);
    gl.uniform1i(uniform("uGlyphs"), 1);
    gl.uniform1f(uniform("uAspect"), SCENES[scene].aspect);
    gl.uniform2f(uniform("uFocus"), focusX, focusY);
    gl.uniform1f(uniform("uQuiet"), quiet ? 1 : 0);

    const texture = (unit: number, source: TexImageSource) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        source,
      );
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    };

    const reducedMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    ).matches;
    const pointer = { x: 0, y: 0, strength: 0, target: 0 };
    let ready = false;
    let disposed = false;
    let visible = false;
    let frame = 0;
    let lastDraw = 0;
    let startedAt = 0;
    let pulseStart = 0;

    const applyTheme = () => {
      const style = getComputedStyle(canvas);
      gl.uniform1f(
        at.night,
        document.documentElement.classList.contains("dark") ? 1 : 0,
      );
      gl.uniform3fv(uniform("uGround"), readColor(style, "--scene-ground"));
      gl.uniform3fv(uniform("uDeep"), readColor(style, "--scene-deep"));
      gl.uniform3fv(uniform("uMid"), readColor(style, "--scene-mid"));
      gl.uniform3fv(uniform("uLight"), readColor(style, "--scene-light"));
    };

    const resize = () => {
      const scale = Math.min(window.devicePixelRatio || 1, 2);
      const width = box.clientWidth;
      const height = box.clientHeight;
      canvas.width = Math.round(width * scale);
      canvas.height = Math.round(height * scale);
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.uniform2f(at.size, width, height);
      gl.uniform1f(at.scale, scale);
    };

    const draw = (now: number) => {
      const width = box.clientWidth;
      const height = box.clientHeight;
      if (!width || !height) return;
      if (!startedAt) {
        startedAt = calm && assembled.has(scene) ? now - REVEAL_MS : now;
        assembled.add(scene);
      }
      const reveal = reducedMotion
        ? 1
        : Math.min(1, (now - startedAt) / REVEAL_MS);
      pointer.strength += (pointer.target - pointer.strength) * 0.18;
      if (activeRef.current && !pulseStart) pulseStart = now;
      const pulse = pulseStart ? (now - pulseStart) / 1500 : -1;
      if (pulse > 1.2) pulseStart = activeRef.current ? now : 0;

      gl.uniform1f(at.time, calm || reducedMotion ? 0 : now / 1000);
      gl.uniform1f(at.reveal, 1 - (1 - reveal) ** 2);
      gl.uniform1f(at.pulse, reducedMotion ? -1 : pulse);
      gl.uniform3f(at.pointer, pointer.x, pointer.y, pointer.strength);
      gl.uniform4fv(
        at.cubes,
        sceneCubes({
          motion: cubes,
          width,
          height,
          seconds: reducedMotion ? 0 : (now - startedAt) / 1000,
          run: pulseStart && activeRef.current ? pulse % 1 : -1,
          slots: MAX_CUBES,
        }),
      );
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };

    const settled = (now: number) =>
      (reducedMotion || (calm && now - startedAt > REVEAL_MS + 100)) &&
      Math.abs(pointer.target - pointer.strength) < 0.02 &&
      !(activeRef.current && !reducedMotion) &&
      !pulseStart;

    const tick = (now: number) => {
      frame = 0;
      if (disposed || !ready || !visible || document.hidden) return;
      if (now - lastDraw >= FRAME_MS - 2) {
        lastDraw = now;
        draw(now);
        if (startedAt && settled(now)) return;
      }
      frame = requestAnimationFrame(tick);
    };
    const wake = () => {
      if (!frame && !disposed) frame = requestAnimationFrame(tick);
    };
    wakeRef.current = wake;

    applyTheme();
    resize();

    const image = new Image();
    image.crossOrigin = "anonymous";
    image.onload = () => {
      if (disposed) return;
      texture(0, image);
      const scale = Math.min(window.devicePixelRatio || 1, 2);
      const addGlyphs = () => {
        if (disposed) return;
        texture(1, buildGlyphAtlas(scale));
        ready = true;
        wake();
      };
      document.fonts
        .load('600 12px "Geist Mono Variable"')
        .then(addGlyphs, addGlyphs);
    };
    image.src = SCENES[scene].url;

    const resizeObserver = new ResizeObserver(() => {
      resize();
      if (ready) draw(performance.now());
      wake();
    });
    resizeObserver.observe(box);
    const viewObserver = new IntersectionObserver(
      ([entry]) => {
        visible = entry?.isIntersecting ?? false;
        if (visible) wake();
      },
      { rootMargin: "40px" },
    );
    viewObserver.observe(box);
    const themeObserver = new MutationObserver(() => {
      applyTheme();
      if (!reducedMotion) startedAt = performance.now() - REVEAL_MS * 0.12;
      wake();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });

    // Listens on the parent section, because text and controls sit on top of the canvas.
    const host = box.parentElement ?? box;
    const onMove = (event: PointerEvent) => {
      if (event.pointerType !== "mouse") return;
      const rect = canvas.getBoundingClientRect();
      pointer.x = event.clientX - rect.left;
      pointer.y = event.clientY - rect.top;
      pointer.target = 1;
      wake();
    };
    const onLeave = () => {
      pointer.target = 0;
      wake();
    };
    if (!reducedMotion) {
      host.addEventListener("pointermove", onMove);
      host.addEventListener("pointerleave", onLeave);
    }
    document.addEventListener("visibilitychange", wake);

    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      viewObserver.disconnect();
      themeObserver.disconnect();
      host.removeEventListener("pointermove", onMove);
      host.removeEventListener("pointerleave", onLeave);
      document.removeEventListener("visibilitychange", wake);
      gl.deleteProgram(program);
    };
  }, [scene, focusX, focusY, cubes, calm, quiet]);

  return (
    <div aria-hidden="true" className={`dither-scene ${className}`}>
      <canvas ref={canvasRef} />
    </div>
  );
}
