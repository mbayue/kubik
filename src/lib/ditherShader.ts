/** Longest edge, in CSS pixels, of one halftone dot or one ASCII glyph cell. */
export const DOT_CELL = 4;
export const GLYPH_CELL = { width: 6, height: 9 } as const;

/** Glyphs from darkest to brightest cell. */
export const GLYPH_RAMP = " .:;-=+xoX08S#@";

export const VERTEX_SHADER = `#version 300 es
void main() {
  vec2 p = vec2(gl_VertexID % 2, gl_VertexID / 2) * 4.0 - 1.0;
  gl_Position = vec4(p, 0.0, 1.0);
}`;

/**
 * Scene textures are packed: the top two thirds hold brightness, the bottom
 * third holds a sky mask (left half) and, on the right, depth for the day
 * picture or a water mask for the night one.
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
uniform float uNight;    // 1 draws the moonlit picture in glyphs, 0 the day in dots
uniform float uQuiet;   // clears the sky behind text on the left
uniform float uPulse;    // depth of the light wave, negative when idle
uniform vec3 uPointer;   // x, y in CSS pixels, strength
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

// Brightness of the day picture at a point, before it becomes dots or glyphs.
float brightness(vec2 p) {
  vec2 uv = clamp(sceneUv(p), 0.002, 0.998);
  float lum = texture(uScene, vec2(uv.x, uv.y * 0.6667)).r;
  float sky = texture(uScene, vec2(min(uv.x, 0.995) * 0.5, 0.6667 + uv.y * 0.3333)).r;
  float depth = texture(uScene, vec2(0.5 + max(uv.x, 0.005) * 0.5, 0.6667 + uv.y * 0.3333)).r;

  vec2 q = vec2(p.x * 0.0032 - uTime * 0.035, p.y * 0.011);
  float drift = smoothstep(0.5, 0.86, clouds(q + clouds(q * 1.7) * 0.8));
  float air = max(0.0, lum - 0.13) * 0.9 + drift * 0.42 * smoothstep(0.0, 0.5, uv.y);
  float clear = mix(1.0, smoothstep(0.42, 0.72, p.x / uSize.x + (p.y / uSize.y - 0.5) * 0.35), uQuiet);
  air *= clear;

  float gust = smoothstep(0.62, 0.9, noise(vec2(p.x * 0.012 - uTime * 0.55, p.y * 0.05)));
  float land = lum + gust * 0.13 * (1.0 - depth);
  float wave = uPulse < 0.0 ? 0.0 : exp(-pow((depth - uPulse) * 9.0, 2.0));
  land += wave * 0.55;
  float v = mix(land, air, smoothstep(0.4, 0.6, sky));

  return clamp(v, 0.0, 1.0);
}

// Brightness of the night picture: clouds pass the moon and the water moves.
float moonlight(vec2 p) {
  vec2 uv = clamp(sceneUv(p), 0.002, 0.998);
  float sky = texture(uScene, vec2(min(uv.x, 0.995) * 0.5, 0.6667 + uv.y * 0.3333)).r;
  float water = texture(uScene, vec2(0.5 + max(uv.x, 0.005) * 0.5, 0.6667 + uv.y * 0.3333)).r;
  float ripple = noise(vec2(p.x * 0.014 + uTime * 0.12, p.y * 0.21 - uTime * 0.8)) - 0.5;
  uv.x = clamp(uv.x + ripple * 0.016 * water * uv.y, 0.002, 0.998);
  float v = texture(uScene, vec2(uv.x, uv.y * 0.6667)).r;
  float haze = clouds(vec2(p.x * 0.0036 - uTime * 0.03, p.y * 0.012));
  v *= mix(1.0, 0.66 + 0.68 * haze, sky);
  float wave = uPulse < 0.0 ? 0.0 : exp(-pow((1.05 - uv.y - uPulse * 0.7) * 14.0, 2.0));
  v += wave * 0.4 * (1.0 - sky) * (0.35 + v);
  v *= 1.0 + 0.75 * uPointer.z * smoothstep(230.0, 0.0, distance(p, uPointer.xy));
  return clamp(v, 0.0, 1.0);
}

vec3 moonColor(float v) {
  vec3 c = mix(uGround, uDeep, smoothstep(0.02, 0.3, v));
  c = mix(c, uMid, smoothstep(0.22, 0.66, v));
  return mix(c, uLight, smoothstep(0.6, 0.98, v));
}

const vec2 GLYPH = vec2(${GLYPH_CELL.width.toFixed(1)}, ${GLYPH_CELL.height.toFixed(1)});
vec2 glyphCenter(vec2 p) {
  return (floor(p / GLYPH) + 0.5) * GLYPH;
}

float dots(vec2 p, vec2 jitter, float size, out float v) {
  float s = ${DOT_CELL.toFixed(1)};
  vec2 cell = floor(p / s);
  v = brightness((cell + 0.5) * s);
  float r = sqrt(v) * 0.735 * s * size;
  float edge = 0.75 / uScale;
  return smoothstep(r + edge, r - edge, length(p - (cell + 0.5) * s - jitter)) * step(0.02, v);
}

float glyph(vec2 p, float v) {
  vec2 s = GLYPH;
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

  if (uNight > 0.5) {
    // Glyphs brighten a soft copy of the picture, so shadows keep their detail.
    float v = moonlight(glyphCenter(p)) * shown;
    vec3 under = moonColor(moonlight(p) * shown) * 0.62;
    vec3 over = moonColor(min(1.0, v * 1.22 + 0.05));
    color = vec4(mix(max(under, uGround * 0.9), over, glyph(p, v) * smoothstep(0.03, 0.12, v)), 1.0);
    return;
  }

  // Glyphs show through around the pointer.
  float lens = uPointer.z * smoothstep(150.0, 60.0, distance(p, uPointer.xy));
  float v, ink;
  vec3 back = uGround;
  if (lens + (grain - 0.5) * 0.7 > 0.5) {
    v = brightness(glyphCenter(p)) * shown;
    ink = glyph(p, v);
    back = mix(uGround, uDeep, 0.85);
  } else {
    ink = dots(p, jitter, shown, v);
  }
  color = vec4(mix(back, mix(uMid, uLight, smoothstep(0.12, 0.5, v)), ink), 1.0);
}`;
