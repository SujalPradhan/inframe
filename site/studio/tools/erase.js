// Vanish — pinch and scrub over anything that moves to make it disappear.
// The painted area shows the clean plate (background with movers removed), colour-matched to the
// live frame around the patch so it never looks pasted. Areas dissolve away in a burst of embers
// instead of a hard swap. Plates come from tools/make_plates.py (depth-aware temporal median per
// key frame, warped to the current frame by the engine), so even people who linger get removed.
import { createPaintMask, drawBrushCursor, brushRadius } from '../engine/brush.js';
import { createTextureArray, loadImage } from '../engine/gl.js';

const DISSOLVE_S = 0.6;
const CLEAR_S = 0.5;
const STATS_W = 256, STATS_H = 144;

// progress (r) rises toward the mask coverage, in mask space
const PROGRESS_FS = `
uniform sampler2D uPrev;
uniform sampler2D uMask;
uniform float uStep;
void main() {
  float cov = texture(uMask, vUv).r;
  float p = texture(uPrev, vUv).r;
  outColor = vec4(min(cov, p + uStep), 0.0, 0.0, 1.0);
}`;


// ---- clean plate: pick, per pixel, the most background-like of 5 neighbouring key plates.
// A pixel that is a mover in one key (a person standing around for a moment) is an outlier among
// the five, so the medoid skips it; candidates that merely repeat the live frame are penalised so a
// person who lingers in several keys is still replaced by a key where they are gone.
const CLEAN_FS = `
#include common
uniform highp sampler2DArray uKeys;
uniform mat3 uK0, uK1, uK2, uK3, uK4;
uniform vec4 uL;          // layers 0..3
uniform float uL4;
uniform sampler2D uInput, uPlate;
mat3 km(int i) { return i == 0 ? uK0 : i == 1 ? uK1 : i == 2 ? uK2 : i == 3 ? uK3 : uK4; }
void main() {
  vec3 live = texture(uInput, vUv).rgb;
  vec3 c[5]; float ok[5];
  vec3 fallback = texture(uPlate, vUv).rgb;
  for (int i = 0; i < 5; i++) {
    float layer = i == 0 ? uL.x : i == 1 ? uL.y : i == 2 ? uL.z : i == 3 ? uL.w : uL4;
    vec2 u = xform(km(i), vUv);
    ok[i] = inside01(u);
    c[i] = ok[i] > 0.5 ? texture(uKeys, vec3(u, layer)).rgb : fallback;
  }
  float best = 1e9; vec3 pick = fallback;
  for (int i = 0; i < 5; i++) {
    float s = 0.0;
    for (int j = 0; j < 5; j++) s += length(c[i] - c[j]);
    s -= 1.4 * min(length(c[i] - live), 0.5);
    s += (1.0 - ok[i]) * 4.0;
    if (s < best) { best = s; pick = c[i]; }
  }
  outColor = vec4(pick, 1.0);
}`;

// where the live frame differs from the clean plate (half res, soft)
const DIFF_FS = `
#include common
uniform sampler2D uInput, uClean;
uniform vec2 uPx;
void main() {
  vec3 a = vec3(0.0), b = vec3(0.0);
  for (int i = 0; i < 5; i++) {
    vec2 o = i == 0 ? vec2(0.0) : i == 1 ? vec2(1.5, 0.0) : i == 2 ? vec2(-1.5, 0.0) : i == 3 ? vec2(0.0, 1.5) : vec2(0.0, -1.5);
    a += texture(uInput, vUv + o * uPx).rgb; b += texture(uClean, vUv + o * uPx).rgb;
  }
  a *= 0.2; b *= 0.2;
  float d = length(a - b);
  // tolerate a global brightness drift: compare also after matching luma
  float la = luma(a), lb = luma(b);
  float d2 = length(a - b * (la + 0.02) / (lb + 0.02));
  d = mix(d, min(d, d2 * 1.3), 0.6);
  outColor = vec4(smoothstep(0.075, 0.19, d), 0.0, 0.0, 1.0);
}`;

// region grow: the erase spreads from finished brush paint through everything that differs from
// the plate, so the whole mover (edges, shadows, limbs poking out of the brush) goes with it.
const REACH_FS = `
#include common
uniform sampler2D uPrev, uDiff, uMask, uProg;
uniform mat3 uMM;
uniform vec2 uPx;
uniform float uGrow;      // 0 = no spread
void main() {
  vec2 mu = xform(uMM, vUv);
  float ok = inside01(mu);
  float c = texture(uMask, mu).r * ok;
  float p = texture(uProg, mu).r * ok;
  float seed = smoothstep(0.3, 0.65, c) * smoothstep(0.55, 0.97, p / max(c, 1e-3));
  float d = texture(uDiff, vUv).r;
  float n = texture(uPrev, vUv).r;
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.7853982;
    vec2 dir = vec2(cos(a), sin(a));
    n = max(n, texture(uPrev, vUv + dir * 1.6 * uPx).r);
    n = max(n, texture(uPrev, vUv + dir * 3.4 * uPx).r * 0.98);
  }
  // spread stays within a band around the painted area so passing traffic can't drag it across the frame
  float near = smoothstep(0.2, 0.5, c);
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.7853982 + 0.3927;
    vec2 dir = vec2(cos(a), sin(a)) * uPx;
    for (int j = 1; j <= 3; j++) {
      vec2 su = xform(uMM, vUv + dir * float(j) * 24.0);
      near = max(near, smoothstep(0.2, 0.5, texture(uMask, su).r * inside01(su)) * mix(1.0, 0.5, float(j == 3)));
    }
  }
  near = smoothstep(0.4, 0.9, near);
  float r = max(seed, d * n * uGrow * near);
  outColor = vec4(r, 0.0, 0.0, 1.0);
}`;

// soften + dilate the grown region into the final erase alpha
const FINAL_FS = `
#include common
uniform sampler2D uReach;
uniform vec2 uPx;
void main() {
  float s = texture(uReach, vUv).r * 2.0, w = 2.0;
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.7853982;
    vec2 dir = vec2(cos(a), sin(a));
    s += texture(uReach, vUv + dir * 2.0 * uPx).r * 1.2;
    s += texture(uReach, vUv + dir * 4.2 * uPx).r * 0.7;
    w += 1.9;
  }
  float b = s / w;
  outColor = vec4(smoothstep(0.05, 0.5, b), 0.0, 0.0, 1.0);
}`;

// weighted statistics outside the erased area (for colour matching + fill), mipmapped afterwards
const STATS_A_FS = `
#include common
uniform sampler2D uMask; uniform mat3 uMM;
uniform sampler2D uInput, uEff;
void main() {
  vec2 mu = xform(uMM, vUv);
  float m = max(texture(uMask, mu).r * inside01(mu), texture(uEff, vUv).r);
  float w = 1.0 - smoothstep(0.0, 0.35, m);
  outColor = vec4(texture(uInput, vUv).rgb * w, w);
}`;
const STATS_B_FS = `
#include common
uniform sampler2D uMask; uniform mat3 uMM;
uniform sampler2D uClean, uEff, uDepth;   // uDepth auto-bound
void main() {
  vec2 mu = xform(uMM, vUv);
  float m = max(texture(uMask, mu).r * inside01(mu), texture(uEff, vUv).r);
  float w = 1.0 - smoothstep(0.0, 0.35, m);
  outColor = vec4(texture(uClean, vUv).rgb * w, texture(uDepth, vUv).r * w);
}`;

const COMPOSITE_FS = `
#include common
uniform sampler2D uInput;
uniform sampler2D uMask;       // r = coverage (mask space)
uniform sampler2D uProg;       // r = dissolve progress (mask space)
uniform mat3 uMM;              // current uv -> mask uv
uniform sampler2D uStatA;      // (frame*w, w)   mipmapped
uniform sampler2D uStatB;      // (plate*w, depth*w)
uniform float uFade;
uniform float uTime;
uniform float uMaxLod;
uniform int uDebug;
uniform sampler2D uClean, uEff;
uniform vec2 uRes;

// pull-push: normalised convolution over the mip chain, finest level that has enough support wins.
// A = (frame*w, w), B = (plate*w, depth*w) share the weight w = A.a
void pullPush(vec2 uv, out vec3 frameMean, out vec4 plateDepthMean, out float support) {
  vec3 fa = vec3(0.0); vec4 fb = vec4(0.0); float wsum = 0.0;
  for (int i = 1; i <= 7; i++) {
    float lod = min(float(i), uMaxLod);
    vec4 a = textureLod(uStatA, uv, lod);
    vec4 b = textureLod(uStatB, uv, lod);
    float inv = 1.0 / max(a.a, 1e-4);
    float w = clamp(a.a * 1.6, 0.0, 1.0) * (1.0 - wsum);
    fa += a.rgb * inv * w; fb += b * inv * w;
    wsum += w;
  }
  float n = 1.0 / max(wsum, 1e-4);
  frameMean = fa * n; plateDepthMean = fb * n; support = wsum;
}

float front(vec2 uvm) {
  float p = texture(uProg, uvm).r;
  float cov = texture(uMask, uvm).r;
  float n = fbm(uvm * vec2(16.0, 9.0) * 1.6);
  float th = 0.08 + n * 0.8;
  float reveal = smoothstep(th - 0.05, th + 0.05, p / max(cov, 1e-3) * 0.98);
  return (1.0 - abs(reveal * 2.0 - 1.0)) * step(0.02, cov) * step(p, cov - 0.01);
}

void main() {
  vec3 live = texture(uInput, vUv).rgb;
  vec2 uvm = xform(uMM, vUv);
  float ok = inside01(uvm);
  float cov = texture(uMask, uvm).r * ok;
  float p = texture(uProg, uvm).r * ok;

  // embers drifting up from the dissolve front (computed even just outside the mask)
  float embers = 0.0;
  for (int k = 0; k < 3; k++) {
    float fk = float(k);
    float rise = fract(uTime * (0.55 + 0.17 * fk) + fk * 0.37);
    vec2 off = vec2(sin(uTime * 2.0 + fk * 2.1 + vUv.y * 30.0) * 0.004, -rise * 0.045);
    vec2 su = xform(uMM, vUv + off);
    float f = front(su) * inside01(su);
    vec2 cell = floor(vUv * vec2(320.0, 180.0) + vec2(fk * 17.0, floor(uTime * 9.0 + fk)));
    float g = step(0.93, hash12(cell));
    embers += f * g * (1.0 - rise);
  }

  float eff = texture(uEff, vUv).r;
  if (uDebug == 6) { outColor = vec4(eff, cov, texture(uProg, uvm).r, 1.0); return; }
  if (cov < 0.002 && eff < 0.002 && embers < 0.001) { outColor = vec4(live, 1.0); return; }

  // colour-matched plate
  vec3 Af; vec4 B; float sup;
  pullPush(vUv, Af, B, sup);            // live frame / plate+depth around the hole
  vec4 A = vec4(Af, 1.0);
  vec2 px = 1.0 / uRes;
  vec3 plate = texture(uClean, vUv).rgb;
  // light unsharp on the plate: key plates are soft after warping
  vec3 pbl = (texture(uClean, vUv + vec2(px.x, 0.0)).rgb + texture(uClean, vUv - vec2(px.x, 0.0)).rgb
            + texture(uClean, vUv + vec2(0.0, px.y)).rgb + texture(uClean, vUv - vec2(0.0, px.y)).rgb) * 0.25;
  plate = clamp(plate + (plate - pbl) * 0.55, 0.0, 1.0);
  float known = smoothstep(0.05, 0.35, sup);   // enough unerased surroundings to trust the stats
  vec3 gain = mix(vec3(1.0), clamp((A.rgb + 0.02) / (B.rgb + 0.02), vec3(0.7), vec3(1.45)), known);
  vec3 matched = plate * gain;
  // film grain so the patch is not softer / cleaner than the footage around it
  float gn = hash12(floor(vUv * uRes) + fract(uTime * 7.31) * 113.0) + hash12(floor(vUv * uRes * 1.0) * 1.7 + fract(uTime * 3.7) * 71.0) - 1.0;
  matched += gn * 0.026 * (0.5 + luma(matched));

  vec3 bg = matched;

  // noise dissolve
  float n = fbm(uvm * vec2(16.0, 9.0) * 1.6);
  float th = 0.08 + n * 0.8;
  float reveal = smoothstep(th - 0.05, th + 0.05, p / max(cov, 1e-3) * 0.98);
  float m = max(smoothstep(0.0, 0.6, cov) * reveal, eff);   // solid interior, feathered rim; spilled-over mover pixels follow
  float edge = (1.0 - abs(reveal * 2.0 - 1.0)) * step(0.02, cov) * step(p, cov - 0.01);

  vec3 col = mix(live, bg, m);
  if (uDebug == 1) col = A.rgb; else if (uDebug == 2) col = B.rgb; else if (uDebug == 3) col = vec3(known);
  else if (uDebug == 4) col = matched; else if (uDebug == 5) col = plate; else if (uDebug == 6) col = vec3(eff); else if (uDebug == 7) col = texture(uClean, vUv).rgb;
  vec3 hot = vec3(1.0, 0.78, 0.45);
  col += hot * edge * 0.9 + vec3(1.0, 0.9, 0.7) * min(embers, 1.0) * 0.9;
  if (uDebug >= 5) { col = uDebug == 7 ? texture(uClean, vUv).rgb : uDebug == 6 ? vec3(eff) : col; outColor = vec4(col, 1.0); return; }
  outColor = vec4(mix(live, col, uFade), 1.0);
}`;


// ---------------------------------------------------------------------------------------------
// LIVE CAMERA MODE: the painted area (dilated generously) is a region of the frame; any PERSON
// pixel inside it is replaced by the room (live plate where it was seen clean, a pull-push fill
// from the clean surroundings elsewhere), so a vanished arm stays vanished while it moves.
// ---------------------------------------------------------------------------------------------
const REGION_FS = `
uniform sampler2D uMask;
uniform vec2 uPx;
void main() {
  float v = texture(uMask, vUv).r;
  for (int k = 0; k < 4; k++) {
    float r = k == 0 ? 5.0 : k == 1 ? 12.0 : k == 2 ? 21.0 : 31.0;
    float w = k == 0 ? 1.0 : k == 1 ? 0.97 : k == 2 ? 0.8 : 0.5;
    for (int i = 0; i < 8; i++) {
      float a = float(i) * 0.7853982 + float(k) * 0.3;
      v = max(v, texture(uMask, vUv + vec2(cos(a), sin(a)) * r * uPx).r * w);
    }
  }
  outColor = vec4(smoothstep(0.1, 0.55, v), 0.0, 0.0, 1.0);
}`;

// how much of the person lies inside the region: 48x27 cells, r = person in region, g = person
const RATIO_FS = `
uniform sampler2D uRegion, uPerson;
void main() {
  float a = 0.0, b = 0.0;
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) {
    vec2 u = vUv + (vec2(float(i), float(j)) - 1.5) * vec2(1.0 / 48.0 / 4.0, 1.0 / 27.0 / 4.0);
    float p = step(0.5, texture(uPerson, u).r);
    a += p * step(0.4, texture(uRegion, u).r); b += p;
  }
  outColor = vec4(a / 16.0, b / 16.0, 0.0, 1.0);
}`;

// room statistics outside the person: A = (live*w, w), B = (plate*w, w)
const LSTATS_FS = `
uniform sampler2D uPerson, uHands, uInput, uPlate;
uniform float uWhich;
void main() {
  float p = max(texture(uPerson, vUv).r, texture(uHands, vUv).r);
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.7853982;
    vec2 d = vec2(cos(a) * 0.5625, sin(a));
    p = max(p, texture(uPerson, vUv + d * 0.012).r);
    p = max(p, texture(uPerson, vUv + d * 0.028).r);
  }
  vec4 pl = texture(uPlate, vUv);
  float w = smoothstep(0.5, 0.9, pl.a) * (1.0 - smoothstep(0.05, 0.3, p));
  vec3 c = uWhich < 0.5 ? texture(uInput, vUv).rgb : pl.rgb;
  outColor = vec4(c * w, w);
}`;

const LIVE_FS = `
#include common
uniform sampler2D uInput, uRegion, uProg, uStatA, uStatB, uPerson, uHands, uPlate;
uniform float uFade, uTime, uMaxLod, uWhole, uWholeOn, uHandKeep;
uniform vec2 uRes;

void pullPush(vec2 uv, out vec3 la, out vec3 pa, out float support) {
  vec3 fa = vec3(0.0), fb = vec3(0.0); float wsum = 0.0;
  for (int i = 1; i <= 7; i++) {
    float lod = min(float(i), uMaxLod);
    vec4 a = textureLod(uStatA, uv, lod);
    vec4 b = textureLod(uStatB, uv, lod);
    float inv = 1.0 / max(a.a, 1e-4);
    float w = clamp(a.a * 1.6, 0.0, 1.0) * (1.0 - wsum);
    fa += a.rgb * inv * w; fb += b.rgb * inv * w;
    wsum += w;
  }
  float n = 1.0 / max(wsum, 1e-4);
  la = fa * n; pa = fb * n; support = wsum;
}

float personAt(vec2 uv) {
  float p = texture(uPerson, uv).r;
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.7853982;
    vec2 d = vec2(cos(a) * 0.5625, sin(a));
    p = max(p, texture(uPerson, uv + d * 0.006).r);
    p = max(p, texture(uPerson, uv + d * 0.014).r * 0.9);
  }
  return smoothstep(0.12, 0.5, p);
}

float ratio(vec2 uv) {
  float cov = max(texture(uRegion, uv).r, uWholeOn);
  float p = texture(uProg, uv).r;
  return max(p / max(cov, 1e-3) * 0.98, uWhole);
}
float front(vec2 uv) {
  float cov = max(texture(uRegion, uv).r, uWholeOn);
  float n = fbm(uv * vec2(16.0, 9.0) * 1.6);
  float th = 0.08 + n * 0.8;
  float r = ratio(uv);
  return (1.0 - abs(smoothstep(th - 0.05, th + 0.05, r) * 2.0 - 1.0)) * step(0.02, cov) * step(r, 0.985);
}

void main() {
  vec3 live = texture(uInput, vUv).rgb;
  float cov = max(texture(uRegion, vUv).r, uWholeOn);
  float embers = 0.0;
  for (int k = 0; k < 3; k++) {
    float fk = float(k);
    float rise = fract(uTime * (0.55 + 0.17 * fk) + fk * 0.37);
    vec2 su = vUv + vec2(sin(uTime * 2.0 + fk * 2.1 + vUv.y * 30.0) * 0.004, -rise * 0.045);
    float f = front(su) * texture(uPerson, su).r;
    vec2 cell = floor(vUv * vec2(320.0, 180.0) + vec2(fk * 17.0, floor(uTime * 9.0 + fk)));
    embers += f * step(0.93, hash12(cell)) * (1.0 - rise);
  }
  if (cov < 0.002 && embers < 0.001) { outColor = vec4(live, 1.0); return; }

  vec3 la, pa; float sup;
  pullPush(vUv, la, pa, sup);
  float known = smoothstep(0.05, 0.35, sup);
  vec4 pl = texture(uPlate, vUv);
  vec3 gain = mix(vec3(1.0), clamp((la + 0.02) / (pa + 0.02), vec3(0.7), vec3(1.45)), known);
  float seen = smoothstep(0.35, 0.85, pl.a);
  // never-seen room: smooth colour from the clean surroundings (pull-push) + real texture borrowed from
  // the nearest clean patch of the live room (fences, floors repeat), as detail around its own local mean
  vec3 fill = la;
  vec3 det = vec3(0.0); float got = 0.0;
  for (int i = 0; i < 12; i++) {
    float fi = float(i);
    float mag = 0.12 + 0.085 * floor(fi * 0.5);
    float sgn = mod(fi, 2.0) < 0.5 ? 1.0 : -1.0;
    vec2 cu = vUv + vec2(sgn * mag, 0.0);
    vec4 a = textureLod(uStatA, cu, 1.0);
    float ok = inside01(cu) * step(0.8, a.a) * (1.0 - got);
    vec4 a3 = textureLod(uStatA, cu, 2.0);
    vec3 d = clamp(texture(uInput, cu).rgb - a3.rgb / max(a3.a, 1e-3), vec3(-0.055), vec3(0.055));
    det += d * ok; got += ok;
  }
  fill += det;
  vec3 bg = mix(fill, pl.rgb * gain, seen);
  float gn = hash12(floor(vUv * uRes) + fract(uTime * 7.31) * 113.0) + hash12(floor(vUv * uRes) * 1.7 + fract(uTime * 3.7) * 71.0) - 1.0;
  bg += gn * 0.026 * (0.5 + luma(bg));

  float n = fbm(vUv * vec2(16.0, 9.0) * 1.6);
  float th = 0.08 + n * 0.8;
  float r = ratio(vUv);
  float reveal = smoothstep(th - 0.05, th + 0.05, r);
  float pd = personAt(vUv);
  float hand = texture(uHands, vUv).r * uHandKeep;
  float m = pd * smoothstep(0.0, 0.6, cov) * reveal * (1.0 - hand);
  float edge = (1.0 - abs(reveal * 2.0 - 1.0)) * step(0.02, cov) * step(r, 0.985) * pd;
  vec3 col = mix(live, bg, m);
  col += vec3(1.0, 0.78, 0.45) * edge * 0.9 + vec3(1.0, 0.9, 0.7) * min(embers, 1.0) * 0.9;
  outColor = vec4(mix(live, col, uFade), 1.0);
}`;

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 20h12"/><path d="M5.2 14.2 13.2 5a2 2 0 0 1 3 0l3 3.4a2 2 0 0 1 0 2.6L13 18.5H8.5z"/><path d="M9.5 9.8l5.6 5.4"/></svg>';

export default {
  id: 'erase',
  name: 'Vanish',
  icon: ICON,
  tagline: 'Rub out anything moving',
  hints: [
    { gesture: 'pinch-drag', text: 'Pinch and scrub movers', mouse: 'Drag over movers' },
    { gesture: 'palm', text: 'Hold palm to restore', mouse: 'Press Z to restore' },
  ],
  create(engine, ctx) {
    const params = [
      { id: 'size', label: 'Brush', min: 20, max: 260, step: 1, value: 80 },
      // camera mode only: vanish the whole person mask (empty-chair gag). Painting over >40% of you does it too.
      { id: 'whole', label: 'Whole me', type: 'toggle', min: 0, max: 1, step: 1, value: 0, live: true },
    ];
    const P = (id) => params.find((p) => p.id === id).value;
    let mask = null, prog = null, statA = null, statB = null, used = false;
    let clean = null, diff = null, reach = null, eff = null, keys = null, keysFor = null;
    let region = null, ratioT = null, lstatA = null, lstatB = null, wholeAmt = 0, autoWhole = false, lastRatio = -1e9, handKeep = 0;
    const ratioBuf = new Uint8Array(48 * 27 * 4);
    let painting = false, lastPaint = -1e9, clearing = 0, lastRadius = 40, sizeAtTwohand = 80, pulse = 0;
    const now = () => performance.now() / 1000;

    function ensure() {
      if (mask) return;
      mask = createPaintMask(ctx, { scale: 0.5, feather: 0.6 });
      prog = [ctx.target(mask.w, mask.h, { format: 'r8' }), ctx.target(mask.w, mask.h, { format: 'r8' })];
      statA = ctx.target(STATS_W, STATS_H, { format: 'rgba16f', mipmap: true });
      statB = ctx.target(STATS_W, STATS_H, { format: 'rgba16f', mipmap: true });
      clean = ctx.target(engine.size.w, engine.size.h, { format: 'rgba8' });
      diff = ctx.target(mask.w, mask.h, { format: 'r8' });
      reach = [ctx.target(mask.w, mask.h, { format: 'r8' }), ctx.target(mask.w, mask.h, { format: 'r8' })];
      eff = ctx.target(mask.w, mask.h, { format: 'r8' });
      loadKeys();
    }

    function ensureLive() {
      if (!region) {
        region = ctx.target(mask.w, mask.h, { format: 'r8' });
        ratioT = ctx.target(48, 27, { format: 'rgba8' });
        lstatA = ctx.target(STATS_W, STATS_H, { format: 'rgba16f', mipmap: true });
        lstatB = ctx.target(STATS_W, STATS_H, { format: 'rgba16f', mipmap: true });
      }
    }

    function renderLive(c) {
      ensureLive();
      const t = now();
      let fade = 1;
      if (clearing) {
        fade = Math.max(0, 1 - (t - clearing) / CLEAR_S);
        fade = fade * fade * (3 - 2 * fade);
        if (fade <= 0) { finishClear(); c.copy(c.input, c.output); return; }
      }
      const px = [1 / mask.w, 1 / mask.h];
      c.draw(c.program(REGION_FS), { uMask: mask.tex, uPx: px }, region);
      if (t - lastPaint < DISSOLVE_S + 0.2) {
        c.draw(c.program(PROGRESS_FS), { uPrev: prog[0].tex, uMask: region.tex, uStep: c.dt / DISSOLVE_S }, prog[1]);
        prog.reverse();
      }
      // painted over most of you? then it is all of you
      if (!autoWhole && used && t - lastPaint < 2.5 && t - lastRatio > 0.25) {
        lastRatio = t;
        c.draw(c.program(RATIO_FS), { uRegion: region.tex }, ratioT);
        const gl = ctx.gl;
        gl.bindFramebuffer(gl.FRAMEBUFFER, ratioT.fbo);
        gl.readPixels(0, 0, 48, 27, gl.RGBA, gl.UNSIGNED_BYTE, ratioBuf);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
        let a = 0, b = 0;
        for (let i = 0; i < ratioBuf.length; i += 4) { a += ratioBuf[i]; b += ratioBuf[i + 1]; }
        if (b > 0.012 * 48 * 27 * 255 && a / b > 0.4 && !painting) autoWhole = true;
      }
      const wholeOn = P('whole') > 0.5 || autoWhole;
      wholeAmt = Math.max(0, Math.min(1, wholeAmt + (wholeOn ? 1 : -1) * c.dt / 1.1));
      handKeep += ((painting || t - lastPaint < 0.3 ? 1 : 0) - handKeep) * Math.min(1, c.dt * 10);
      const un = { uPerson: engine.tex.person, uHands: engine.tex.hands, uPlate: engine.tex.plate, uInput: c.input };
      c.draw(c.program(LSTATS_FS), { ...un, uWhich: 0 }, lstatA);
      c.draw(c.program(LSTATS_FS), { ...un, uWhich: 1 }, lstatB);
      lstatA.mips(); lstatB.mips();
      c.draw(c.program(LIVE_FS), {
        uInput: c.input, uRegion: region.tex, uProg: prog[0].tex, uStatA: lstatA.tex, uStatB: lstatB.tex,
        uFade: fade, uWhole: wholeAmt, uWholeOn: wholeOn || wholeAmt > 0 ? 1 : 0, uHandKeep: handKeep,
        uRes: [engine.size.w, engine.size.h], uMaxLod: Math.floor(Math.log2(STATS_W)),
      });
    }

    // key plates, loaded here so the tool can choose between them (the engine only exposes their blend)
    async function loadKeys() {
      const entry = engine.clip;
      const url = entry && entry.plates && new URL(entry.plates, location.href).href;
      if (!url || keysFor === url) return;
      keysFor = url; keys = null;
      try {
        const meta = await (await fetch(url)).json();
        const imgs = await Promise.all(meta.files.map((f) => loadImage(new URL(f, new URL('./', url)).href)));
        if (keysFor !== url) return;
        const gl = ctx.gl;
        const arr = createTextureArray(gl, meta.width, meta.height, imgs.length);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, arr.tex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        imgs.forEach((img, i) => gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, meta.width, meta.height, 1, gl.RGBA, gl.UNSIGNED_BYTE, img));
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        keys = { tex: arr.tex, frames: meta.keys, n: imgs.length };
      } catch (e) { console.warn('[erase] key plates unavailable, using the blended plate', e); }
    }

    // choose 5 neighbouring keys around the current frame and run the medoid pass into `clean`
    function buildClean(c) {
      if (!keys || keys.n < 5 || !engine.motion.available) return c.engine.tex.plate;
      const f = engine.motion.frameIndex, kf = keys.frames;
      let near = 0, bd = 1e9;
      kf.forEach((k, i) => { const d = Math.abs(k - f); if (d < bd) { bd = d; near = i; } });
      const start = Math.max(0, Math.min(keys.n - 5, near - 2));
      const u = { uKeys: { array: keys.tex }, uInput: c.input, uPlate: c.engine.tex.plate, uL: [start, start + 1, start + 2, start + 3], uL4: start + 4 };
      for (let i = 0; i < 5; i++) u['uK' + i] = engine.motion.matrix(f, kf[start + i]);
      c.draw(c.program(CLEAN_FS), u, clean);
      return clean.tex;
    }

    function paint(ev) {
      const r = brushRadius(ev, P('size'));
      lastRadius = r;
      mask.stroke(ev.x, ev.y, r, { channel: 0 });
      lastPaint = now();
      used = true;
    }

    function finishClear() {
      clearing = 0; used = false; autoWhole = false; wholeAmt = 0;
      if (params[1].value) params[1].value = 0;
      mask?.clear(-1);
      prog?.forEach((t) => t.clear([0, 0, 0, 0]));
      reach?.forEach((t) => t.clear([0, 0, 0, 0]));
      eff?.clear([0, 0, 0, 0]);
    }

    const inst = {
      params,
      setParam(id, v) {
        const p = params.find((x) => x.id === id); if (!p) return; p.value = v;
        if (id === 'whole' && v > 0.5 && engine.source === 'camera') { ensure(); used = true; clearing = 0; }
      },
      onClip() { keys = null; keysFor = null; if (mask) loadKeys(); finishClear(); },
      activate() {}, deactivate() { painting = false; mask?.end(0); },
      onPointer(ev) {
        if (ev.type === 'down') {
          ensure();
          if (clearing) finishClear();
          mask.begin(0); painting = true; pulse = 1; paint(ev);
        } else if (ev.type === 'move' && painting) paint(ev);
        else if (ev.type === 'up' && painting) { if (!ev.cancelled) paint(ev); painting = false; mask.end(0); }
      },
      onGesture(ev) {
        const p = params[0];
        if (ev.type === 'palm-hold') inst.reset();
        else if (ev.type === 'wheel') p.value = Math.round(Math.max(p.min, Math.min(p.max, p.value * Math.pow(1.12, -ev.delta))));
        else if (ev.type === 'twohand-start') sizeAtTwohand = p.value;
        else if (ev.type === 'twohand-move') p.value = Math.round(Math.max(p.min, Math.min(p.max, sizeAtTwohand * ev.scale)));
      },
      isActiveLayer() { return used || wholeAmt > 0; },
      render(c) {
        if (engine.source === 'camera') { ensure(); return renderLive(c); }
        const t = now();
        let fade = 1;
        if (clearing) {
          fade = Math.max(0, 1 - (t - clearing) / CLEAR_S);
          fade = fade * fade * (3 - 2 * fade);
          if (fade <= 0) { finishClear(); c.copy(c.input, c.output); return; }
        }
        // advance the dissolve only while something is still animating
        if (t - lastPaint < DISSOLVE_S + 0.2) {
          c.draw(c.program(PROGRESS_FS), { uPrev: prog[0].tex, uMask: mask.tex, uStep: c.dt / DISSOLVE_S }, prog[1]);
          prog.reverse();
        }
        const mm = mask.matrix(0);
        const cleanTex = buildClean(c);
        const px = [1 / mask.w, 1 / mask.h];
        c.draw(c.program(DIFF_FS), { uInput: c.input, uClean: cleanTex, uPx: px }, diff);
        for (let k = 0, kn = engine.quality === 'low' ? 1 : 2; k < kn; k++) {
          c.draw(c.program(REACH_FS), { uPrev: reach[0].tex, uDiff: diff.tex, uMask: mask.tex, uProg: prog[0].tex, uMM: mm, uPx: px, uGrow: 1 }, reach[1]);
          reach.reverse();
        }
        c.draw(c.program(FINAL_FS), { uReach: reach[0].tex, uPx: px }, eff);
        c.draw(c.program(STATS_A_FS), { uMask: mask.tex, uMM: mm, uInput: c.input, uEff: eff.tex }, statA);
        c.draw(c.program(STATS_B_FS), { uMask: mask.tex, uMM: mm, uClean: cleanTex, uEff: eff.tex }, statB);
        statA.mips(); statB.mips();
        c.draw(c.program(COMPOSITE_FS), {
          uInput: c.input, uMask: mask.tex, uProg: prog[0].tex, uMM: mm, uClean: cleanTex, uEff: eff.tex, uRes: [engine.size.w, engine.size.h],
          uStatA: statA.tex, uStatB: statB.tex, uFade: fade, uDebug: 0, uMaxLod: Math.floor(Math.log2(STATS_W)),
        });
      },
      overlay(c) {
        const p = engine.input.primary;
        if (!p || !p.present) return;
        const r = painting ? lastRadius : brushRadius({ source: p.source, z: p.z }, P('size'));
        pulse = Math.max(0, pulse - c.dt * 2.2);
        drawBrushCursor(c, p, r, { color: [1.0, 0.8, 0.55], fill: painting ? 1 : 0, alpha: 0.95, pulse: pulse > 0 ? 1 - pulse : 0 });
      },
      reset() {
        painting = false;
        if (used && !clearing) clearing = now();
      },
      dispose() {},
    };
    return inst;
  },
};
