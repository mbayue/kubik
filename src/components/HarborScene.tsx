import { useEffect, useRef } from "react";
import noiseUrl from "@/assets/blue-noise.png";
import {
  isPhone,
  isTall,
  pickShot,
  placeBoat,
  type HarborSceneName,
  type SceneShot,
} from "@/lib/harborScenes";
import { FRAGMENT_SHADER, VERTEX_SHADER } from "@/lib/harborShader";
import {
  createCanvasResizeHandler,
  updateCanvasBackingStore,
} from "@/lib/harborCanvasResize";

export interface HarborSceneProps {
  scene: HarborSceneName;
  /** Sails the boat to the quay while a Run is active, and back out after. */
  active?: boolean;
  /** Draws once and then stops, for screens people work in. */
  calm?: boolean;
  className?: string;
}

type Rgb = readonly number[];

const REVEAL_MS = 1900;
const SAIL_MS = 2100;
const RETURN_MS = 3000;
const HOUR_MS = 900;
const FRAME_MS = 1000 / 30;

const toRgb = (hex: string): Rgb =>
  [1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16) / 255);

/** Light, dark and flag color at day, dusk and night. Matches the tokens in `index.css`. */
const PALETTE = [
  ["#fcf4e2", "#1c3aa9", "#e2402b"],
  ["#ffdcc0", "#43258f", "#e2402b"],
  ["#f9e9c0", "#0b1540", "#ff7a5c"],
].map((colors) => colors.map(toRgb));

function mixPalette(hour: number, slot: number): number[] {
  const from = Math.min(1, Math.floor(hour));
  return PALETTE[from][slot].map(
    (value, index) =>
      value + (PALETTE[from + 1][slot][index] - value) * (hour - from),
  );
}

/** Calm scenes that already printed once, so moving between pages does not replay them. */
const printed = new Set<HarborSceneName>();

function loadImage(
  url: string,
  highPriority = false,
): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    if (highPriority) image.fetchPriority = "high";
    image.crossOrigin = "anonymous";
    image.onload = () => resolve(image);
    image.onerror = reject;
    image.src = url;
  });
}

function buildProgram(gl: WebGL2RenderingContext): WebGLProgram | null {
  const program = gl.createProgram();
  if (!program) return null;
  const shaders: WebGLShader[] = [];
  for (const [type, source] of [
    [gl.VERTEX_SHADER, VERTEX_SHADER],
    [gl.FRAGMENT_SHADER, FRAGMENT_SHADER],
  ] as const) {
    const shader = gl.createShader(type);
    if (!shader) {
      for (const created of shaders) gl.deleteShader(created);
      gl.deleteProgram(program);
      return null;
    }
    shaders.push(shader);
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    gl.attachShader(program, shader);
  }
  gl.linkProgram(program);
  for (const shader of shaders) {
    gl.detachShader(program, shader);
    gl.deleteShader(shader);
  }
  if (gl.getProgramParameter(program, gl.LINK_STATUS)) return program;
  gl.deleteProgram(program);
  return null;
}

/**
 * A seaside town of cube houses, drawn live as dots. The hour of the nearest
 * themed ancestor (`--hour`) sets day, dusk or night. Decorative, so it is
 * hidden from assistive technology; without WebGL 2 the flat page color stays.
 */
export function HarborScene({
  scene,
  active = false,
  calm = false,
  className = "",
}: HarborSceneProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const activeRef = useRef(active);
  const wakeRef = useRef<() => void>(() => {});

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
    const program = buildProgram(gl);
    if (!program) return;
    gl.useProgram(program);

    const locations = new Map<string, WebGLUniformLocation | null>();
    const set = (name: string, ...values: number[]) => {
      if (!locations.has(name)) {
        locations.set(name, gl.getUniformLocation(program, name));
      }
      const at = locations.get(name) ?? null;
      if (values.length === 1) gl.uniform1f(at, values[0]);
      else if (values.length === 2) gl.uniform2fv(at, values);
      else if (values.length === 3) gl.uniform3fv(at, values);
      else gl.uniform4fv(at, values);
    };
    const textures = new Map<number, WebGLTexture>();
    const upload = (unit: number, name: string, image: TexImageSource) => {
      const noise = unit === 1;
      const filter = noise ? gl.NEAREST : gl.LINEAR;
      const wrap = noise ? gl.REPEAT : gl.CLAMP_TO_EDGE;
      const texture = gl.createTexture();
      if (!texture) return false;
      const previous = textures.get(unit);
      if (previous) gl.deleteTexture(previous);
      textures.set(unit, texture);
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.NONE);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        image,
      );
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
      gl.uniform1i(gl.getUniformLocation(program, name), unit);
      return true;
    };

    const motionPreference = window.matchMedia(
      "(prefers-reduced-motion: reduce)",
    );
    let reducedMotion = motionPreference.matches;
    const readHour = () =>
      Number(getComputedStyle(canvas).getPropertyValue("--hour")) || 0;

    let shot: SceneShot | null = null;
    let crop: readonly number[] = [0, 0, 1, 1];
    let layoutWidth = 0;
    let layoutHeight = 0;
    let ready = false;
    let disposed = false;
    let visible = false;
    let frame = 0;
    let lastDraw = 0;
    let startedAt = 0;
    let trip = 0;
    let hour = readHour();
    let hourFrom = hour;
    let hourTo = hour;
    let hourAt = 0;

    const loadPicture = async (next: SceneShot) => {
      ready = false;
      const [picture, noise] = await Promise.all([
        loadImage(next.picture.url, scene === "bay"),
        loadImage(noiseUrl),
      ]);
      if (disposed || shot?.picture !== next.picture) return;
      ready = upload(0, "uTones", picture) && upload(1, "uNoise", noise);
      wake();
    };

    const layout = () => {
      const width = box.clientWidth;
      const height = box.clientHeight;
      layoutWidth = width;
      layoutHeight = height;
      if (!width || !height) return false;
      const next = pickShot(scene);
      if (next.picture !== shot?.picture)
        void loadPicture(next).catch(() => {});
      shot = next;

      const zoom = box.currentCSSZoom ?? 1;
      const scale = Math.max(
        1,
        Math.min((window.devicePixelRatio || 1) * zoom, 3),
      );
      const pixelWidth = Math.round(width * scale);
      const pixelHeight = Math.round(height * scale);
      // Text set over the sky keeps the light beams and haze away from it.
      const text = box.parentElement?.querySelector("[data-scene-text]");
      const wide = window.innerWidth >= (scene === "lighthouse" ? 1024 : 700);
      let quiet = [0, 0, 0, 0];
      if (text && wide) {
        const inner = text.getBoundingClientRect();
        const outer = canvas.getBoundingClientRect();
        // The lighthouse text fills the left side, so its whole column stays dark.
        const column = scene === "lighthouse";
        quiet = [
          column ? 0 : inner.left - outer.left,
          column ? 0 : inner.top - outer.top,
          inner.right - outer.left,
          column ? height : inner.bottom - outer.top,
        ];
      }

      // Assigning a canvas size clears it, even to the same value, so only resize on a real change.
      const resized = updateCanvasBackingStore(canvas, pixelWidth, pixelHeight);
      if (resized) {
        gl.viewport(0, 0, canvas.width, canvas.height);
      }

      const { aspect } = next.picture;
      const focus = next.focus ?? [0.5, 1];
      let cropWidth = 1;
      let cropHeight = (aspect * height) / width;
      if (cropHeight > 1) {
        cropHeight = 1;
        cropWidth = width / height / aspect;
      }
      crop = [
        (1 - cropWidth) * focus[0],
        next.top === undefined
          ? (1 - cropHeight) * focus[1]
          : Math.min(1 - cropHeight, next.top),
        cropWidth,
        cropHeight,
      ];
      set("uSize", width, height);
      set("uScale", scale);
      set("uCrop", ...crop);
      set("uAspect", aspect);
      set("uHorizon", next.horizon);
      set("uUnit", Math.max(0.5, height / cropHeight / 800));
      set("uBigDots", (scene === "strip" ? isPhone() : isTall()) ? 1 : 0);
      set("uMoon", ...(next.moon ?? [0, 0, 0]), 0);
      set("uSun", ...(next.sun ?? [0, 0, 0]), 0);
      set("uLampMode", next.lamp ? (next.beams ? 1 : 2) : 0);
      set("uLamp", ...(next.lamp ?? [0, 0]));

      set("uQuiet", ...quiet);
      return resized;
    };

    const draw = (now: number, elapsed: number) => {
      if (!layoutWidth || !layoutHeight) return;
      if (!startedAt) {
        startedAt =
          reducedMotion || (calm && printed.has(scene)) ? now - REVEAL_MS : now;
        printed.add(scene);
      }
      if (hour !== hourTo) {
        const step = Math.min(1, (now - hourAt) / HOUR_MS);
        hour = hourFrom + (hourTo - hourFrom) * step * step * (3 - 2 * step);
      }
      const sailing = activeRef.current && !reducedMotion;
      trip = reducedMotion
        ? activeRef.current
          ? 1
          : 0
        : sailing
          ? Math.min(1, trip + elapsed / SAIL_MS)
          : Math.max(0, trip - elapsed / RETURN_MS);

      const revealing = now - startedAt < REVEAL_MS;
      set(
        "uTime",
        !calm && !reducedMotion && (revealing || sailing || trip > 0)
          ? now / 1000
          : 4,
      );
      set("uHour", hour);
      set(
        "uReveal",
        reducedMotion ? 1 : Math.min(1, (now - startedAt) / REVEAL_MS),
      );
      set("uLight", ...mixPalette(hour, 0));
      set("uDark", ...mixPalette(hour, 1));
      set("uFlag", ...mixPalette(hour, 2));
      const boat = placeBoat(scene, trip, layoutWidth, layoutHeight, crop);
      set("uBoat", ...(boat ?? [0, 0, 1]), boat ? 1 : 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    };

    const tick = (now: number) => {
      frame = 0;
      if (disposed || !ready || !visible || document.hidden) return;
      if (now - lastDraw >= FRAME_MS - 2) {
        draw(now, Math.min(100, now - lastDraw));
        lastDraw = now;
        const moving =
          !reducedMotion &&
          (activeRef.current ||
            trip > 0 ||
            now - startedAt < REVEAL_MS ||
            hour !== hourTo);
        if (!moving) return;
      }
      frame = requestAnimationFrame(tick);
    };
    const wake = () => {
      if (!frame && !disposed) frame = requestAnimationFrame(tick);
    };
    wakeRef.current = wake;
    const onMotionChange = () => {
      reducedMotion = motionPreference.matches;
      if (reducedMotion) {
        cancelAnimationFrame(frame);
        frame = 0;
        if (startedAt)
          startedAt = Math.min(startedAt, performance.now() - REVEAL_MS);
        hour = hourTo;
        trip = activeRef.current ? 1 : 0;
        if (ready && visible && !document.hidden) draw(performance.now(), 0);
      } else {
        wake();
      }
    };
    motionPreference.addEventListener("change", onMotionChange);

    layout();

    const resizeObserver = new ResizeObserver(
      createCanvasResizeHandler({
        layout,
        redraw: () => {
          // A resize clears the canvas; redraw before this frame paints so the page
          // background never flashes through while a panel opens or closes.
          if (ready && visible && !document.hidden) {
            const now = performance.now();
            draw(now, Math.min(100, now - lastDraw));
            lastDraw = now;
          }
        },
        wake,
      }),
    );
    resizeObserver.observe(box);
    const viewObserver = new IntersectionObserver(
      ([entry]) => {
        visible = entry?.isIntersecting ?? false;
        if (visible) wake();
      },
      { rootMargin: "80px" },
    );
    viewObserver.observe(box);
    const themeObserver = new MutationObserver(() => {
      const next = readHour();
      if (next === hourTo) return;
      hourFrom = hour;
      hourTo = next;
      hourAt = performance.now();
      if (reducedMotion || !visible) hour = next;
      wake();
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    document.addEventListener("visibilitychange", wake);

    return () => {
      disposed = true;
      cancelAnimationFrame(frame);
      resizeObserver.disconnect();
      viewObserver.disconnect();
      themeObserver.disconnect();
      document.removeEventListener("visibilitychange", wake);
      motionPreference.removeEventListener("change", onMotionChange);
      for (const texture of textures.values()) gl.deleteTexture(texture);
      gl.deleteProgram(program);
    };
  }, [scene, calm]);

  return (
    <div aria-hidden="true" className={`harbor-scene ${className}`}>
      <canvas ref={canvasRef} />
    </div>
  );
}
