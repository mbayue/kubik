/** Longest edge, in CSS pixels, of one halftone dot or one ASCII glyph cell. */
export const DOT_CELL = 4;
export const GLYPH_CELL = { width: 7, height: 11 } as const;

/** Glyphs from darkest to brightest cell. */
export const GLYPH_RAMP = " .:-=+coxKB#";

/** Most cubes a scene can fly at once. */
export const MAX_CUBES = 4;

export const VERTEX_SHADER = `#version 300 es
void main() {
  vec2 p = vec2(gl_VertexID % 2, gl_VertexID / 2) * 4.0 - 1.0;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

/**
 * Scene textures are packed: the top two thirds hold brightness, the bottom
 * third holds a sky mask (left half) and depth (right half).
 */
export const FRAGMENT_SHADER = `#version 300 es
precision highp float;
out vec4 color;
uniform sampler2D uScene;
uniform sampler2D uGlyphs;
uniform vec2 uSize;      // CSS pixels
uniform float uScale;    // device pixels per CSS pixel
uniform float uAspect;   // scene width / height
uniform vec2 uFocus;     // part of the scene kept when it is cropped
uniform float uTime;
uniform float uReveal;   // 0..1, cells fly in from the left
uniform float uNight;    // 1 draws glyphs, 0 draws dots
uniform float uQuiet;   // clears the sky behind text on the left
uniform float uPulse;    // depth of the light wave, negative when idle
uniform vec3 uPointer;   // x, y in CSS pixels, strength
uniform vec4 uCubes[${MAX_CUBES}]; // x, y, radius in CSS pixels, opacity
uniform vec3 uGround;
uniform vec3 uDeep;
uniform vec3 uMid;
uniform vec3 uLight;

float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1, 0)), f.x),
             mix(hash(i + vec2(0, 1)), hash(i + vec2(1, 1)), f.x), f.y);
}
float clouds(vec2 p) {
  return noise(p) * 0.55 + noise(p * 2.1 + 7.0) * 0.3 + noise(p * 4.3 + 3.0) * 0.15;
}

vec2 sceneUv(vec2 p) {
  float box = uSize.x / uSize.y;
  vec2 fit = box > uAspect ? vec2(1.0, uAspect / box) : vec2(box / uAspect, 1.0);
  return (1.0 - fit) * uFocus + p / uSize * fit;
}

// Brightness of the picture at a point, before it becomes dots or glyphs.
float brightness(vec2 p, vec2 cell) {
  vec2 uv = clamp(sceneUv(p), 0.002, 0.998);
  float lum = texture(uScene, vec2(uv.x, uv.y * 0.6667)).r;
  float sky = texture(uScene, vec2(min(uv.x, 0.995) * 0.5, 0.6667 + uv.y * 0.3333)).r;
  float depth = texture(uScene, vec2(0.5 + max(uv.x, 0.005) * 0.5, 0.6667 + uv.y * 0.3333)).r;

  vec2 q = vec2(p.x * 0.0032 - uTime * 0.035, p.y * 0.011);
  float drift = smoothstep(0.5, 0.86, clouds(q + clouds(q * 1.7) * 0.8));
  float air = max(0.0, lum - 0.13) * 0.9 + drift * 0.42 * smoothstep(0.0, 0.5, uv.y);
  float clear = mix(1.0, smoothstep(0.42, 0.72, p.x / uSize.x + (p.y / uSize.y - 0.5) * 0.35), uQuiet);
  air *= clear;
  float star = step(0.9965, hash(cell)) * clear * (0.3 + 0.16 * sin(uTime * 1.4 + hash(cell + 3.0) * 40.0));
  air = mix(air, air * 0.6 + star * (1.0 - drift), uNight);

  float gust = smoothstep(0.62, 0.9, noise(vec2(p.x * 0.012 - uTime * 0.55, p.y * 0.05)));
  float land = lum + gust * 0.13 * (1.0 - depth);
  float wave = uPulse < 0.0 ? 0.0 : exp(-pow((depth - uPulse) * 9.0, 2.0));
  land += wave * 0.55;
  float v = mix(land, air, smoothstep(0.4, 0.6, sky));

  for (int i = 0; i < ${MAX_CUBES}; i++) {
    vec4 c = uCubes[i];
    if (c.w <= 0.0) continue;
    vec2 k = vec2(p.x - c.x, c.y - p.y) / c.z;
    float ax = abs(k.x);
    if (max(ax * 1.1547, ax * 0.57735 + abs(k.y)) < 1.0) {
      float face = k.y > ax * 0.57735 ? 1.0 : (k.x < 0.0 ? 0.62 : 0.16);
      float seam = min(abs(k.y - ax * 0.57735), k.y < ax * 0.57735 ? ax : 1.0);
      v = mix(v, face * smoothstep(0.02, 0.09, seam), c.w);
    }
  }
  return clamp(v, 0.0, 1.0);
}

float dots(vec2 p, vec2 jitter, float size, out float v) {
  float s = ${DOT_CELL.toFixed(1)};
  vec2 cell = floor(p / s);
  v = brightness((cell + 0.5) * s, cell);
  float r = sqrt(v) * 0.735 * s * size;
  float edge = 0.75 / uScale;
  return smoothstep(r + edge, r - edge, length(p - (cell + 0.5) * s - jitter)) * step(0.02, v);
}

float glyphs(vec2 p, float size, out float v) {
  vec2 s = vec2(${GLYPH_CELL.width.toFixed(1)}, ${GLYPH_CELL.height.toFixed(1)});
  vec2 cell = floor(p / s);
  v = brightness((cell + 0.5) * s, cell) * size;
  float n = ${GLYPH_RAMP.length.toFixed(1)};
  float index = min(floor(v * n), n - 1.0);
  vec2 inside = clamp(fract(p / s), 0.02, 0.98);
  return texture(uGlyphs, vec2((index + inside.x) / n, inside.y)).r;
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, uSize.y * uScale - gl_FragCoord.y) / uScale;
  vec2 cell = floor(p / ${DOT_CELL.toFixed(1)});
  float grain = hash(cell + 11.0);

  // The picture assembles from the left; cells at the front are loose.
  float front = uReveal * 1.5 - p.x / uSize.x - (grain - 0.5) * 0.34;
  float shown = smoothstep(0.0, 0.05, front);
  float loose = 1.0 - smoothstep(0.02, 0.3, front);
  vec2 jitter = loose * (vec2(grain, hash(cell + 5.0)) - 0.5) * 5.0;

  // The other rendering shows through around the pointer.
  float lens = uPointer.z * smoothstep(150.0, 60.0, distance(p, uPointer.xy));
  float night = abs(uNight - step(0.5, lens + (grain - 0.5) * 0.7));

  float v;
  float ink = night > 0.5 ? glyphs(p, shown, v) : dots(p, jitter, shown, v);
  vec3 back = mix(uGround, uDeep, night > 0.5 && uNight < 0.5 ? 0.85 : 0.0);
  color = vec4(mix(back, mix(uMid, uLight, smoothstep(0.12, 0.5, v)), ink), 1.0);
}`;
