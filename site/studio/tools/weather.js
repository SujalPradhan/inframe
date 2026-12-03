// Weather — your hand controls the sky.
//   open-palm swipe DOWN  = rain         open-palm swipe UP = snow
//   pinch-drag            = paint where fog rolls in (it thickens with scene depth: far = foggier)
//   wave (fast side-to-side) = sweep the fog away      palm-hold = clear all weather with a fade
//   hand height (or wheel) = intensity                  hand position = pushes the wind
//
// Everything is procedural in ONE full-screen shader (no CPU particle loops, no per-particle draw calls):
// every particle lives in a depth layer (nearness z, same convention as the clip depth: 1 = near) and is
// hidden wherever the scene is nearer than that layer, so people / railings / tables occlude the weather and
// near drops fly in front of them. Rain splashes appear where a layer's depth meets a surface that faces up
// (normals from depth). Snow settles on upward-facing surfaces in a persistent, camera-tracked accumulation
// buffer that resets where the scene changes (movers shake it off).
import { createPaintMask, drawBrushCursor, brushRadius } from '../engine/brush.js';

const CLEAR_S = 0.9;
const NL_RAIN = 6, NL_SPLASH = 4, NL_SNOW = 6;

// ---------------------------------------------------------------------------------------------
// surface pass (half-res, once per decoded video frame): r = snow accumulation, g = depth the snow
// settled on, b = up-facing factor (normal.y from depth), a = 1.
const SURF_FS = `
#include common
uniform sampler2D uPrev;
uniform sampler2D uDepth;
uniform mat3 uM;            // current uv -> previous frame uv (camera motion)
uniform float uDt, uSnow, uMelt, uDither, uSeed, uClear;
float Dp(vec2 uv) { return texture(uDepth, uv).r; }
void main() {
  vec2 px = vec2(1.0 / 960.0, 1.0 / 540.0);
  float d = Dp(vUv);
  float s = 0.0, bel = 0.0;
  for (int i = -1; i <= 1; i++) {
    vec2 o = vec2(float(i) * 7.0 * px.x, 0.0);
    float below = Dp(vUv + o + vec2(0.0, -8.0 * px.y));
    float above = Dp(vUv + o + vec2(0.0, 8.0 * px.y));
    s += below - above; bel += below;
  }
  s /= 3.0; bel /= 3.0;
  float up = smoothstep(0.006, 0.035, s) * (1.0 - smoothstep(0.03, 0.10, abs(d - bel))) * smoothstep(0.03, 0.08, d);

  vec2 puv = xform(uM, vUv);
  float ok = inside01(puv);
  vec4 pr = texture(uPrev, puv);
  float acc = pr.r * ok;
  float dd = abs(d - pr.g);
  float keep = ok * (1.0 - smoothstep(0.10, 0.24, dd));
  acc *= keep;
  float nd = keep > 0.5 ? mix(pr.g, d, 0.2) : d;
  float n = 0.55 + 0.45 * vnoise(vUv * vec2(120.0, 68.0) + uSeed);
  acc += uDt * uSnow * 0.06 * up * n;
  acc -= uDt * uMelt * 0.08 * acc;
  acc *= uClear;
  if (uDither > 0.5) acc += (hash12(vUv * 977.0 + uSeed) - 0.5) / 255.0;
  outColor = vec4(clamp(acc, 0.0, 1.0), nd, up, 1.0);
}`;

// fog field (mask space): thickens toward the painted mask ("rolls in"), diffuses outward and drifts with
// the wind so it never looks like a brush stroke, slowly thins where nothing was painted, and thins out
// fast when waved away
const FOG_FS = `
uniform sampler2D uPrev, uMask;
uniform float uUp, uDown, uLeak;
uniform vec2 uTexel, uDrift;
void main() {
  vec2 q = vUv - uDrift;
  vec2 o = uTexel * 3.5;
  float F = texture(uPrev, q).r * 0.4
          + (texture(uPrev, q + vec2(o.x, 0.0)).r + texture(uPrev, q - vec2(o.x, 0.0)).r
          +  texture(uPrev, q + vec2(0.0, o.y)).r + texture(uPrev, q - vec2(0.0, o.y)).r) * 0.15;
  vec2 m = uTexel * 6.0;
  float mk = texture(uMask, vUv).r * 0.4
           + (texture(uMask, vUv + vec2(m.x, 0.0)).r + texture(uMask, vUv - vec2(m.x, 0.0)).r
           +  texture(uMask, vUv + vec2(0.0, m.y)).r + texture(uMask, vUv - vec2(0.0, m.y)).r) * 0.15;
  float tgt = smoothstep(0.0, 0.9, mk);
  F += clamp(tgt - F, -uDown, uUp);
  if (tgt < 0.05) F = max(0.0, F - uLeak);
  outColor = vec4(F, 0.0, 0.0, 1.0);
}`;

// tiny blurred copy of the scene (mipmapped): ambient light for fog tint + particle lighting
const BLUR_FS = `
uniform sampler2D uInput;
void main() {
  vec2 o = vec2(0.006, 0.011);
  vec3 c = texture(uInput, vUv + vec2(-o.x, -o.y)).rgb + texture(uInput, vUv + vec2(o.x, -o.y)).rgb
         + texture(uInput, vUv + vec2(-o.x, o.y)).rgb + texture(uInput, vUv + vec2(o.x, o.y)).rgb;
  outColor = vec4(c * 0.25, 1.0);
}`;

// ---------------------------------------------------------------------------------------------
const WEATHER_FS = `
#include common
uniform sampler2D uInput, uDepth, uSurf, uFog, uBlur, uPerson, uHands;
uniform float uLive;        // camera mode: weather falls in the room behind you, the person is graded less
uniform mat3 uFM;
uniform float uRain, uSnow, uFogG, uWet, uAccK, uFogK;
uniform float uTime, uAspect, uTR, uTS, uWindAcc, uWind;
uniform vec2 uResolution;
uniform int uDebug;

// particle at nearness z is visible where the scene is NOT nearer than it
float vis(float D, float z) { return smoothstep(D - 0.012, D + 0.03, z); }

float rainLayer(vec2 p, float z, float k, float D) {
  float cw = mix(0.011, 0.040, z);
  float ch = cw * 5.5;
  float tilt = uWind * 0.55;
  float spd = mix(0.9, 2.8, z);
  vec2 q = vec2((p.x + (p.y - 0.5) * tilt) / cw, (p.y + uTR * spd + k * 0.37) / ch);
  vec2 id = floor(q), f = fract(q);
  vec3 h = vec3(hash12(id + k * 31.7), hash12(id * 1.37 + 9.1 + k * 7.3), hash12(id.yx + 4.4 + k * 3.1));
  float prob = uRain * mix(0.9, 0.26, z);
  float on = 1.0 - smoothstep(prob * 0.7, prob, h.x);
  if (on < 0.01) return 0.0;
  float cx = 0.5 + (h.y - 0.5) * 0.6;
  float cy = 0.36 + 0.28 * h.z;
  float dx = (f.x - cx) * cw / sqrt(1.0 + tilt * tilt);
  float dy = (f.y - cy) * ch;
  float len = ch * 0.30 * mix(0.7, 1.2, h.z);
  float wid = mix(0.0010, 0.0028, z);
  float a = (1.0 - smoothstep(0.0, wid, abs(dx))) * (1.0 - smoothstep(len * 0.25, len, abs(dy)));
  a *= mix(0.3, 1.0, 1.0 - smoothstep(-len, len, dy));      // bright head, fading tail
  return a * on * (0.6 + 0.4 * h.z) * mix(0.45, 1.0, z) * vis(D, z);
}

float splashLayer(vec2 p, float z, float k, float D) {
  float sw = mix(0.030, 0.10, z);
  vec2 q = p / sw;
  vec2 id = floor(q), f = fract(q);
  vec2 cuv = (id + 0.5) * sw / vec2(uAspect, 1.0);
  if (cuv.x < 0.0 || cuv.x > 1.0 || cuv.y < 0.0 || cuv.y > 1.0) return 0.0;
  float Dc = texture(uDepth, cuv).r;
  float w = max(0.0, 1.0 - abs(Dc - z) / 0.23);
  if (w < 0.01) return 0.0;
  float up = texture(uSurf, cuv).b;
  w *= up;
  if (w < 0.02) return 0.0;
  vec3 h = vec3(hash12(id + k * 17.1), hash12(id * 1.91 + 3.3 + k), hash12(id.yx * 0.77 + 8.8 + k * 2.0));
  float prob = uRain * 0.9;
  float on = 1.0 - smoothstep(prob * 0.7, prob, h.x);
  if (on < 0.01) return 0.0;
  float age = fract(uTime * 1.15 + h.y * 3.1);
  vec2 c = vec2(0.4 + 0.2 * h.z, 0.4 + 0.2 * h.y);
  vec2 d = (f - c) * sw;
  float R = sw * 0.36 * (1.0 - (1.0 - age) * (1.0 - age));
  vec2 de = vec2(d.x, d.y / 0.38);
  float ring = 1.0 - smoothstep(0.0, sw * 0.07 + 0.0009, abs(length(de) - R));
  ring *= 1.0;
  ring *= (1.0 - age) * (1.0 - age) * smoothstep(0.0, 0.07, age);
  float dr = 0.0;
  if (age < 0.6) {
    for (int i = 0; i < 3; i++) {
      float fi = float(i);
      float hx = hash12(id + fi * 5.7 + k) - 0.5;
      float hv = 0.5 + hash12(id + fi * 9.1 + 2.0 + k);
      vec2 pos = vec2(hx * sw * 0.7 * age * 1.6, sw * 0.5 * hv * age * (1.0 - age * 1.6));
      dr += 1.0 - smoothstep(0.0008, 0.0036, length(d - pos));
    }
    dr *= 0.9 * (1.0 - age / 0.6);
  }
  return (ring * 0.8 + dr) * on * w * vis(D, Dc + 0.02) * mix(0.55, 1.0, z);
}

float snowLayer(vec2 p, float z, float k, float D) {
  float sw = mix(0.012, 0.105, z * z);
  float spd = mix(0.05, 0.2, z);
  vec2 q = vec2(p.x - uWindAcc * mix(0.25, 1.0, z) + k * 0.31, p.y + uTS * spd + k * 0.43) / sw;
  vec2 id = floor(q), f = fract(q);
  vec3 h = vec3(hash12(id + k * 13.3), hash12(id * 1.71 + 5.5 + k * 5.0), hash12(id.yx + 1.9 + k * 2.3));
  float prob = clamp(uSnow * mix(0.95, 0.3, z), 0.0, 1.0);
  float on = 1.0 - smoothstep(prob * 0.7, prob, h.x);
  if (on < 0.01) return 0.0;
  float ph = h.z * 6.2831;
  float sway = 0.22 + 0.05 * uWind;
  vec2 c = vec2(0.5 + sway * sin(uTime * (0.7 + h.x) + ph), 0.5 + 0.12 * cos(uTime * (0.9 + h.y) + ph * 1.7));
  float r = mix(0.09, 0.2, h.y);
  float d = length(f - c);
  float soft = mix(0.3, 0.95, z * z);
  float a = 1.0 - smoothstep(r * (1.0 - soft), r, d);
  return a * on * mix(0.45, 0.95, z) * (0.6 + 0.4 * h.z) * vis(D, z);
}

void main() {
  vec2 uv = vUv;
  vec3 col = texture(uInput, uv).rgb;
  float D = texture(uDepth, uv).r;
  vec2 p = uv * vec2(uAspect, 1.0);
  vec4 sf = texture(uSurf, uv);
  float rain = uRain, snow = uSnow;
  float person = 0.0, hand = 0.0;
  if (uLive > 0.5) {
    person = smoothstep(0.2, 0.8, texture(uPerson, uv).r);
    hand = smoothstep(0.1, 0.7, texture(uHands, uv).r);
  }
  float roomK = 1.0 - 0.6 * person;       // mood grade: the room takes it fully, you only a little

  // local ambient (soft taps) -> fog tint + particle lighting
  vec3 lb = textureLod(uBlur, uv, 2.2).rgb;

  // rain: darker, cooler, a little desaturated; wet surfaces catch light
  float g = luma(col);
  col = mix(vec3(g), col, 1.0 - 0.32 * rain * roomK);
  col *= mix(vec3(1.0), vec3(0.60, 0.74, 0.93), rain * 0.9 * roomK);
  col = mix(col, col * vec3(0.92, 0.98, 1.05) + 0.015, snow * 0.7 * roomK);
  float wet = uWet * sf.b;
  col = col * (1.0 - 0.16 * wet) + col * col * wet * 0.5;

  // snow settled on up-facing surfaces (patchy, grows over time)
  float acc = sf.r * uAccK;
  if (acc > 0.01) {
    float n = fbm(p * 38.0);
    float m = smoothstep(n * 0.9 - 0.1, n * 0.9 + 0.12, acc * 1.7);
    vec3 sc = vec3(0.90, 0.94, 1.0) * (0.55 + 0.55 * luma(col));
    col = mix(col, sc, m * 0.6);
  }

  // fog: aerial perspective. Optical thickness grows with distance (far = dense, near things poke out),
  // the density field drifts as layered noise with a little parallax, and the colour is the scene's own ambient.
  float far = 1.0 - D;
  float dist = 0.03 + pow(far, 1.7) * 1.45;
  dist *= 1.0 - 0.96 * smoothstep(0.42, 0.8, D);         // close things stay crisp
  vec2 drift = vec2(uWindAcc * 1.5 + uTime * 0.035, uTime * 0.012) * (0.5 + far);
  vec2 fu = xform(uFM, uv);
  // domain-warped lookup: wispy, drifting edges instead of the brush outline
  vec2 warp = vec2(fbm(p * 3.1 + drift), fbm(p * 3.1 + drift + 5.2)) - 0.5;
  vec2 fw = fu + warp * vec2(0.12, 0.09);
  float F = texture(uFog, fw).r * inside01(fw) * uFogK;
  float dens = uFogG * 0.85 + rain * 0.2;
  if (F > 0.002) {
    float n1 = fbm(p * 2.6 + drift);
    float n2 = fbm(p * 7.0 - drift * 1.7 + 3.1);
    float bil = -0.15 + 1.9 * mix(n1, n2, 0.35) + 0.3 * (far - 0.5);
    dens += pow(F, 1.3) * 2.2 * max(bil, 0.0);
  }
  float fa = 0.0;
  if (dens > 0.002) {
    fa = clamp(1.0 - exp(-dens * dist * 2.4), 0.0, 0.86);
    vec3 amb = textureLod(uBlur, vec2(0.5), 6.0).rgb;           // overall scene ambient
    float al = luma(amb);
    vec3 skyc = mix(vec3(0.74, 0.80, 0.88), amb / max(al, 0.02), 0.45) * (0.30 + 1.05 * al);
    vec3 fc = mix(skyc, lb * 1.15 + 0.06, 0.38 + 0.2 * (1.0 - far));
    fc += 0.05 * (fbm(p * 5.0) - 0.5);
    col = mix(col, col * 0.88 + fc * 0.12, fa * 0.5);     // veil: contrast loss first,
    col = mix(col, fc, fa * fa * 0.55 + fa * 0.45);       // then the fog colour takes over with distance
  }

  // particles
  float lum = clamp(0.35 + 1.5 * luma(lb), 0.0, 1.25);
  vec3 pc = mix(vec3(0.82, 0.89, 1.0), lb * 1.8 + 0.12, 0.3) * lum;
  float rs = 0.0, ss = 0.0, sp = 0.0;
  if (rain > 0.004) {
    for (int i = 0; i < ${NL_RAIN}; i++) {
      float z = mix(0.12, 0.98, (float(i) + 0.5) / ${NL_RAIN}.0);
      float att = exp(-dens * (0.08 + (1.0 - z) * 0.9) * 2.6);
      rs += rainLayer(p, z, float(i), D) * att;
    }
    for (int i = 0; i < ${NL_SPLASH}; i++) {
      float z = mix(0.14, 0.9, (float(i) + 0.5) / ${NL_SPLASH}.0);
      float att = exp(-dens * (0.08 + (1.0 - z) * 0.9) * 2.6);
      sp += splashLayer(p, z, float(i), D) * att;
    }
  }
  if (snow > 0.004) {
    for (int i = 0; i < ${NL_SNOW}; i++) {
      float z = mix(0.10, 0.98, (float(i) + 0.5) / ${NL_SNOW}.0);
      float att = exp(-dens * (0.08 + (1.0 - z) * 0.9) * 2.6);
      ss += snowLayer(p, z, float(i), D) * att;
    }
  }
  float front = 1.0 - 0.55 * person;      // camera: only a few soft drops/flakes in front of you
  float la = clamp(rs * 0.8 + sp * 1.6, 0.0, 1.0) * front * (1.0 - hand);
  ss *= front * (1.0 - hand);
  col = 1.0 - (1.0 - col) * (1.0 - pc * la);
  col = mix(col, vec3(0.95, 0.97, 1.0) * lum, clamp(ss, 0.0, 1.0) * 0.9);
  if (uDebug == 1) col = vec3(sf.r * 3.0, sf.b, sf.g);
  if (uDebug == 2) col = vec3(sp * 2.0, rs, sf.b * 0.4);
  outColor = vec4(col, 1.0);
}`;

// ---------------------------------------------------------------------------------------------
// overlay: intensity ring + weather glyph + wind arrow around the hand
const GAUGE_FS = `
#include common
uniform vec2 uP;            // GL uv of the cursor
uniform vec2 uVideo;
uniform vec2 uResolution;
uniform float uInt, uWind, uRain, uSnow, uAlpha, uTime, uFog, uWave;
float seg(vec2 p, vec2 a, vec2 b, float w) { return 1.0 - smoothstep(w - 0.8, w + 0.8, sdSegment(p, a, b)); }
void main() {
  float k = uResolution.x / uVideo.x;
  vec2 q = (vUv * uResolution - uP * uResolution);   // px from cursor, y up
  float R = 36.0 * k;
  float d = length(q);
  // full faint ring + intensity arc (clockwise from 12 o'clock)
  float ang = atan(q.x, q.y);                          // 0 at top, + clockwise
  float t = fract(ang / 6.2831853);
  float arcOn = step(t, uInt * 0.82 + 0.0001) * step(0.0, uInt);
  float ringD = abs(d - R);
  float ring = (1.0 - smoothstep(1.0, 2.0, ringD)) * 0.28 * step(t, 0.82);
  float arc = (1.0 - smoothstep(1.2, 2.6, ringD)) * arcOn;
  // knob at the end of the arc
  float ka = uInt * 0.82 * 6.2831853;
  vec2 kp = vec2(sin(ka), cos(ka)) * R;
  float knob = 1.0 - smoothstep(3.0 * k, 5.0 * k, length(q - kp));
  // glyph
  float gl = 0.0;
  float s = k;
  float rainW = clamp(uRain, 0.0, 1.0), snowW = clamp(uSnow, 0.0, 1.0);
  for (int i = -1; i <= 1; i++) {
    float fi = float(i);
    float yy = mod(uTime * 18.0 + fi * 7.0, 14.0) - 7.0;
    gl += rainW * seg(q, vec2(fi * 7.0 * s + 1.5 * s, (yy + 4.0) * s), vec2(fi * 7.0 * s - 1.0 * s, (yy - 4.0) * s), 1.2 * s) * (1.0 - abs(yy) / 7.0);
  }
  for (int i = 0; i < 3; i++) {
    float a = float(i) * 1.0471976 + uTime * 0.6;
    vec2 e = vec2(cos(a), sin(a)) * 7.5 * s;
    gl += snowW * seg(q, -e, e, 1.1 * s);
  }
  gl = min(gl, 1.0) * 0.85;
  // wind arrow below the ring
  vec2 wc = vec2(0.0, -(R + 14.0 * k));
  float wl = uWind * 46.0 * k;
  vec2 w1 = wc + vec2(wl, 0.0);
  float wind = seg(q, wc, w1, 1.4 * k) * smoothstep(0.02, 0.12, abs(uWind));
  float sg = sign(uWind);
  float head = max(seg(q, w1, w1 + vec2(-6.0 * k * sg, 5.0 * k), 1.3 * k), seg(q, w1, w1 + vec2(-6.0 * k * sg, -5.0 * k), 1.3 * k)) * smoothstep(0.1, 0.25, abs(uWind));
  float dotc = 1.0 - smoothstep(1.2, 2.6, length(q - wc));
  float wave = uWave * (1.0 - smoothstep(0.0, 3.0, abs(d - R * (1.0 + uWave * 0.6))));
  float a = max(max(ring, arc), max(knob, max(gl, max(max(wind, head), max(dotc * 0.5, wave)))));
  vec3 col = mix(vec3(0.74, 0.85, 1.0), vec3(1.0), arc * 0.5 + knob);
  outColor = vec4(col, a * uAlpha);
}`;

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 15.2a4 4 0 0 1-.4-7.9 5.2 5.2 0 0 1 10 1.2 3.4 3.4 0 0 1 .4 6.7"/><path d="M8.5 18.2l-1 2.3M12.5 17.6l-1 2.3M16.5 18.2l-1 2.3"/></svg>';

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const ease = (cur, tgt, rate, dt) => cur + (tgt - cur) * (1 - Math.exp(-rate * dt));

export default {
  id: 'weather',
  name: 'Weather',
  icon: ICON,
  tagline: 'Summon rain, snow, fog',
  hints: [
    { gesture: 'swipe', text: 'Swipe down rain, up snow', mouse: 'Flick down rain, up snow' },
    { gesture: 'pinch-drag', text: 'Pinch to paint fog', mouse: 'Drag to paint; wiggle clears' },
    { gesture: 'palm', text: 'Hold palm to clear sky', mouse: 'Press Z to clear sky' },
  ],
  create(engine, ctx) {
    const params = [
      { id: 'rain', label: 'Rain', min: 0, max: 1, step: 0.01, value: 0 },
      { id: 'snow', label: 'Snow', min: 0, max: 1, step: 0.01, value: 0 },
      { id: 'fog', label: 'Haze', min: 0, max: 1, step: 0.01, value: 0 },
      { id: 'intensity', label: 'Intensity', min: 0.1, max: 1, step: 0.01, value: 0.45 },
      { id: 'size', label: 'Fog brush', min: 40, max: 320, step: 1, value: 150 },
    ];
    const P = (id) => params.find((p) => p.id === id);
    const now = () => performance.now() / 1000;

    let mask = null, fogT = null, surf = null, blurT = null;
    let rainE = 0, snowE = 0, fogGE = 0, windE = 0, intE = 0.45, wetE = 0, cue = 0;
    let TR = 0, TS = 0, windAcc = 0;
    let accUsed = false, fogAny = false, fogWipeUntil = 0, wipeFlash = 0;
    let painting = false, lastRadius = 70, pulse = 0, sizeAtTwohand = 150;
    let lastRev = -1e9, clearing = 0, started = false, lastSwipe = -1e9, heightLock = 0;
    let lastSurfFrame = -1, lastSurfFrameIdx = 0, lastSurfT = 0, seed = 0;
    const hist = {};            // per-hand velocity + wave tracking

    function ensure() {
      if (mask) return;
      mask = createPaintMask(ctx, { scale: 0.5, feather: 0.8 });
      fogT = [ctx.target(mask.w, mask.h, { format: 'r16f' }), ctx.target(mask.w, mask.h, { format: 'r16f' })];
      blurT = ctx.target(64, 36, { format: 'rgba8', mipmap: true });
      surf = [ctx.target(480, 270, { format: 'rgba16f' }), ctx.target(480, 270, { format: 'rgba16f' })];
    }

    function setWeather(kind) {
      cue = 1; lastSwipe = now(); heightLock = now() + 1.1;
      if (kind === 'rain') { P('rain').value = 1; P('snow').value = 0; }
      else if (kind === 'snow') { P('snow').value = 1; P('rain').value = 0; }
    }

    function wipeFog() {
      ensure();
      mask.clear(0);
      fogWipeUntil = now() + 1.6; wipeFlash = 1;
      P('fog').value = 0;
    }

    function finishClear() {
      clearing = 0;
      P('rain').value = 0; P('snow').value = 0; P('fog').value = 0;
      rainE = snowE = fogGE = wetE = 0;
      accUsed = false; fogAny = false;
      if (mask) {
        mask.clear(-1);
        fogT.forEach((t) => t.clear([0, 0, 0, 0]));
        surf.forEach((t) => t.clear([0, 0, 0, 0]));
      }
    }

    // wave: >= 3 fast direction reversals within ~1 s, mostly horizontal
    function waveFeed(s, free, vx, vy, t) {
      if (free && Math.abs(vx) > 1.25 && Math.abs(vx) > Math.abs(vy) * 1.2) {
        const sg = Math.sign(vx);
        if (sg !== s.sign) { if (s.sign !== 0) { s.revs.push(t); lastRev = t; } s.sign = sg; }
      }
      s.revs = s.revs.filter((x) => t - x < 1.0);
      if (s.revs.length >= 3 && t > fogWipeUntil - 1.0) { s.revs.length = 0; wipeFog(); }
    }

    // mouse: hover motion is sampled from pointer events (not frames) so flicks/waves work at any fps
    const mouseS = { last: null, vx: 0, vy: 0, sign: 0, revs: [], trail: [] };
    function mouseHover(ev) {
      const t = now();
      const s = mouseS;
      if (s.last) {
        const dt = Math.max(0.004, t - s.last[2]);
        s.vx += ((ev.x - s.last[0]) / dt - s.vx) * 0.5; s.vy += ((ev.y - s.last[1]) / dt - s.vy) * 0.5;
      }
      s.last = [ev.x, ev.y, t];
      waveFeed(s, true, s.vx, s.vy, t);
      s.trail.push([t, ev.x, ev.y]);
      while (s.trail.length && t - s.trail[0][0] > 0.45) s.trail.shift();
      if (s.trail.length >= 2 && t - lastSwipe > 0.9) {
        const a = s.trail[0], b = s.trail[s.trail.length - 1];
        const dx = b[1] - a[1], dy = b[2] - a[2], el = Math.max(0.05, b[0] - a[0]);
        if (Math.abs(dy) > 0.18 && Math.abs(dy) > Math.abs(dx) * 2.2 && Math.abs(dy) / el > 1.0) {
          setWeather(dy > 0 ? 'rain' : 'snow'); s.trail.length = 0;
        }
      }
    }

    // ---- per-frame input driven state: wind, intensity (hand height), wave + mouse flicks
    function readHands(dt, t) {
      const inp = engine.input;
      const hands = inp.hands || [];
      for (const h of hands) {
        if (!h || !h.present) { if (hist[h?.id]) hist[h.id].last = null; continue; }
        const s = hist[h.id] || (hist[h.id] = { last: null, vx: 0, vy: 0, sign: 0, revs: [], trail: [] });
        if (s.last && dt > 0) {
          const ivx = (h.x - s.last[0]) / dt, ivy = (h.y - s.last[1]) / dt;
          s.vx += (ivx - s.vx) * 0.5; s.vy += (ivy - s.vy) * 0.5;
        }
        s.last = [h.x, h.y];
        if (h.source === 'hand') {
          const free = !h.pinch && h.palmOpen;
          waveFeed(s, free, h.vx, h.vy, t);
        }
      }
      const p = inp.primary;
      if (p && p.present) {
        // hand position pushes the wind
        const wt = clamp((p.x - 0.5) * 2.4, -1, 1);
        windE = ease(windE, Math.abs(wt) < 0.12 ? 0 : wt, 1.4, dt);
        // hand height = intensity (hands only, open and steady; locked right after a swipe)
        if (p.source === 'hand' && p.palmOpen && !p.pinch && t > heightLock && Math.hypot(p.vx || 0, p.vy || 0) < 0.7) {
          const target = clamp(1.12 - p.y * 1.3, 0.1, 1);
          P('intensity').value = ease(P('intensity').value, target, 1.6, dt);
        }
      } else windE = ease(windE, 0, 0.5, dt);
    }

    const inst = {
      params,
      setParam(id, v) { const p = P(id); if (p) p.value = v; },
      activate() {
        ensure();
        if (!started) { started = true; P('rain').value = 1; cue = 1; }   // a gentle drizzle so the tool is alive at once
      },
      deactivate() { painting = false; mask?.end(0); },
      onPointer(ev) {
        if (ev.source === 'mouse' && (ev.type === 'hover')) mouseHover(ev);
        else if (ev.type === 'down') mouseS.trail.length = 0;
        if (ev.type === 'down') {
          ensure(); if (clearing) finishClear();
          mask.begin(0); painting = true; pulse = 1; fogAny = true; fogWipeUntil = 0;
          mask.stroke(ev.x, ev.y, lastRadius = brushRadius(ev, P('size').value), { channel: 0 });
        } else if (ev.type === 'move' && painting) {
          mask.stroke(ev.x, ev.y, lastRadius = brushRadius(ev, P('size').value), { channel: 0 });
        } else if (ev.type === 'up' && painting) {
          if (!ev.cancelled) mask.stroke(ev.x, ev.y, brushRadius(ev, P('size').value), { channel: 0 });
          painting = false; mask.end(0);
        }
      },
      onGesture(ev) {
        if (ev.type === 'swipe') {
          if (ev.dir === 'down') setWeather('rain'); else if (ev.dir === 'up') setWeather('snow');
        } else if (ev.type === 'palm-hold') inst.reset();
        else if (ev.type === 'wheel') {
          const p = P('intensity');
          p.value = clamp(p.value - ev.delta * 0.06, p.min, p.max);
        } else if (ev.type === 'twohand-start') sizeAtTwohand = P('size').value;
        else if (ev.type === 'twohand-move') { const p = P('size'); p.value = Math.round(clamp(sizeAtTwohand * ev.scale, p.min, p.max)); }
      },
      // waving (or painting fog) must not flip tools: the UI asks ~0.45 s after a left/right swipe
      capturesSwipe() { return painting || now() - lastRev < 0.9; },
      isActiveLayer() {
        return clearing > 0 || P('rain').value > 0.003 || P('snow').value > 0.003 || P('fog').value > 0.003
          || rainE > 0.003 || snowE > 0.003 || accUsed || fogAny;
      },
      render(c) {
        ensure();
        const t = now();
        const dt = clamp(c.dt || 0.016, 0.001, 0.1);
        readHands(dt, t);

        let clearK = 1;
        if (clearing) {
          clearK = clamp(1 - (t - clearing) / CLEAR_S, 0, 1);
          clearK = clearK * clearK * (3 - 2 * clearK);
          if (clearK <= 0) { finishClear(); c.copy(c.input, c.output); return; }
        }
        cue = Math.max(0, cue - dt * 1.6);
        wipeFlash = Math.max(0, wipeFlash - dt * 1.8);
        intE = ease(intE, P('intensity').value, 3, dt);
        const calm = engine.source === 'camera' ? 0.8 : 1;      // live: calmer for an audience
        const amt = (v) => v * calm * clamp(0.12 + 0.95 * intE + 0.35 * cue, 0, 1.15);
        rainE = ease(rainE, amt(P('rain').value), 2.2, dt);
        snowE = ease(snowE, amt(P('snow').value), 2.2, dt);
        fogGE = ease(fogGE, P('fog').value, 1.6, dt);
        if (P('rain').value < 0.003 && rainE < 0.004) rainE = 0;
        if (P('snow').value < 0.003 && snowE < 0.004) snowE = 0;
        wetE = clamp(wetE + (rainE > 0.12 ? 0.18 : -0.05) * dt, 0, 1);

        TR += dt * (0.85 + 0.35 * rainE);
        TS += dt;
        windAcc += windE * dt * 0.22;
        const gust = 0.1 * Math.sin(t * 0.5) + 0.06 * Math.sin(t * 1.3 + 1.0);
        const windNow = clamp(windE + gust * (rainE + snowE > 0 ? 1 : 0), -1.2, 1.2);

        // surface/accumulation pass: only on new video frames, only while weather is around
        if ((rainE > 0.01 || snowE > 0.01 || accUsed) && c.frameId !== lastSurfFrame) {
          const fi = engine.motion.frameIndex;
          const sdt = clamp(t - lastSurfT, 0.01, 0.15);
          const M = lastSurfFrame < 0 ? new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]) : engine.motion.matrix(fi, lastSurfFrameIdx);
          c.draw(c.program(SURF_FS), {
            uPrev: surf[0].tex, uM: M, uDt: sdt, uSnow: snowE * (clearing ? 0 : 1), uMelt: rainE,
            uDither: surf[0].degraded ? 1 : 0, uSeed: (seed = (seed + 1.37) % 100), uClear: clearing ? Math.pow(Math.max(clearK, 0.001), sdt / 0.3) : 1,
          }, surf[1]);
          surf.reverse();
          lastSurfFrame = c.frameId; lastSurfFrameIdx = fi; lastSurfT = t;
          if (snowE > 0.05) accUsed = true;
        }

        // fog field
        if (fogAny) {
          const wiping = t < fogWipeUntil;
          c.draw(c.program(FOG_FS), {
            uPrev: fogT[0].tex, uMask: mask.tex, uUp: dt * 0.45, uDown: wiping ? dt * 1.5 : 0, uLeak: dt * 0.025,
            uTexel: [1 / mask.w, 1 / mask.h], uDrift: [(0.006 + windE * 0.02) * dt, 0.002 * dt],
          }, fogT[1]);
          fogT.reverse();
          if (!wiping && fogWipeUntil && !mask.used(0)) { fogAny = false; fogWipeUntil = 0; fogT.forEach((x) => x.clear([0, 0, 0, 0])); }
        }

        c.draw(c.program(BLUR_FS), { uInput: c.input }, blurT);
        blurT.mips();
        c.draw(c.program(WEATHER_FS), {
          uInput: c.input, uBlur: blurT.tex, uSurf: surf[0].tex, uFog: fogT[0].tex, uFM: mask.matrix(0),
          uRain: rainE * clearK, uSnow: snowE * clearK, uFogG: fogGE * clearK, uWet: wetE * clearK, uAccK: clearK, uFogK: clearK,
          uLive: engine.source === 'camera' ? 1 : 0, uPerson: engine.tex.person || engine.tex.depth, uHands: engine.tex.hands || engine.tex.depth,
          uDepth: engine.tex.depth, uDebug: 0, uTR: TR, uTS: TS, uWindAcc: windAcc, uWind: windNow,
        });
      },
      overlay(c) {
        const p = engine.input.primary;
        if (!p || !p.present) return;
        const r = painting ? lastRadius : brushRadius({ source: p.source, z: p.z }, P('size').value);
        pulse = Math.max(0, pulse - c.dt * 2.2);
        drawBrushCursor(c, p, r, { color: [0.78, 0.88, 1.0], fill: painting ? 1 : 0, alpha: painting ? 0.95 : 0.45, pulse: pulse > 0 ? 1 - pulse : 0 });
        c.draw(c.program(GAUGE_FS), {
          uP: [p.x, 1 - p.y], uVideo: [engine.size.w, engine.size.h], uInt: intE, uWind: windE,
          uRain: P('rain').value, uSnow: P('snow').value, uAlpha: painting ? 0.35 : 0.9, uTime: c.time, uFog: P('fog').value, uWave: wipeFlash,
        }, c.output, { blend: 'alpha' });
      },
      reset() {
        painting = false; mask?.end(0);
        if (inst.isActiveLayer() && !clearing) clearing = now();
      },
      onClip() {
        if (!mask) return;
        mask.clear(-1);
        fogT.forEach((x) => x.clear([0, 0, 0, 0]));
        surf.forEach((x) => x.clear([0, 0, 0, 0]));
        accUsed = false; fogAny = false; lastSurfFrame = -1;
      },
      dispose() {},
    };
    return inst;
  },
};
