// Day / Night — sweep the time of day across the clip: golden hour -> dusk -> blue night -> dawn.
// Depth finds the sky (far + bright + top): it is replaced by a gradient (and stars at night). Depth normals
// give warm low-angle side light at golden hour; at night lamps and windows bloom and shadows go cool blue.
// Gestures: two hands rotate (or pinch-drag horizontally / wheel / wrist roll) to turn the clock.

const DEPTH_GLSL_NOSKY = `
float smoothDepth(vec2 uv) {
  vec2 px = 1.0 / vec2(960.0, 540.0);
  float d = texture(uDepth, uv).r * 0.2;
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.785398;
    d += texture(uDepth, uv + vec2(cos(a), sin(a)) * px * 3.0).r * 0.1;
  }
  return d;
}
float minDepth(vec2 uv) {
  vec2 px = 1.0 / vec2(960.0, 540.0);
  float d = texture(uDepth, uv).r;
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.785398;
    d = min(d, texture(uDepth, uv + vec2(cos(a), sin(a)) * px * 3.5).r);
  }
  return d;
}
`;
const SKY_GLSL = `
// colour test: bright and either low-saturation (overcast, haze), blue, or a soft warm gradient
float skyColour(vec3 c) {
  float lum = luma(c);
  float sat = max(c.r, max(c.g, c.b)) - min(c.r, min(c.g, c.b));
  float bright = smoothstep(0.32, 0.52, max(lum, c.b * 0.9));
  float blueish = smoothstep(0.0, 0.08, c.b - max(c.r * 0.9, c.g * 0.8)) * smoothstep(0.25, 0.45, c.b);
  float lowSat = 1.0 - smoothstep(0.22, 0.5, sat);
  return bright * max(lowSat, blueish);
}
// uSky = top-connected reachability, temporally smoothed (EMA, camera-compensated), half res.
// uSkyCol = premultiplied colour of the confirmed sky (rgb * conf, conf), mipmapped: its coarse mips give
// "is there sky around here" and "what colour is the sky around here".
uniform sampler2D uSkyCol;
// does this clip show sky at all? fraction of the top band that is confirmed sky (no sky -> no replacement,
// so a bright pavement or facade reached through gaps never turns into a violet night sky)
float skyGate() {
  float a = 0.0;
  for (int i = 0; i < 8; i++) a += textureLod(uSkyCol, vec2((float(i) + 0.5) / 8.0, 0.965), 4.0).a;
  return smoothstep(0.10, 0.30, a / 8.0);
}
// sky nearby (0..1): coarse confirmed-sky coverage, a little wider than branch tangles
float skyNear(vec2 uv) {
  return max(smoothstep(0.04, 0.22, textureLod(uSkyCol, uv, 3.0).a), 0.8 * smoothstep(0.05, 0.25, textureLod(uSkyCol, uv, 5.0).a));
}
// final sky matte (0..1, soft). Core: reached x own colour. Edges and the sky seen through branches are
// UNMIXED: alpha = where the pixel's brightness sits between the local branch (darkest neighbour) and the
// local sky colour, so a half-covered twig pixel becomes half new sky instead of a bright speck.
// branchK returns how much to darken the non-sky part (removes the old sky's light from mixed pixels).
float skyResolve(vec2 uv, vec3 c, out float branchK) {
  vec2 px = 1.0 / vec2(960.0, 540.0);
  branchK = 1.0;
  float gate = skyGate();
  if (gate < 0.001) return 0.0;
  float r = texture(uSky, uv).r;
  // sky nearby, or (this clip has sky) anywhere in the upper part: sky glimpsed through a dense canopy is
  // never reached by the flood, but it is far, bright and sky-coloured
  float upper = 1.0 - smoothstep(0.35, 0.62, 1.0 - uv.y);
  float near = max(skyNear(uv), 0.85 * upper);
  float core = r * skyColour(c);
  if (near < 0.001) return core * gate;
  vec4 n3 = textureLod(uSkyCol, uv, 3.0), n5 = textureLod(uSkyCol, uv, 5.0);
  vec4 n7 = textureLod(uSkyCol, vec2(uv.x, 0.8), 7.0);
  vec3 sc = n3.a > 0.03 ? n3.rgb / n3.a : (n5.a > 0.02 ? n5.rgb / n5.a : n7.rgb / max(n7.a, 1e-3));
  float lS = max(luma(sc), 0.05);
  float l = luma(c);
  float lB = l;
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.785398 + 0.4;
    lB = min(lB, luma(texture(uInput, uv + vec2(cos(a), sin(a)) * px * 2.5).rgb));
  }
  lB = min(lB, lS * 0.6);
  float alpha = clamp((l - lB) / max(lS - lB, 0.05), 0.0, 1.0);
  // it must also look like that sky (chroma) and be far away
  vec3 cn = c / max(l, 0.03), sn = sc / lS;
  float hue = 1.0 - smoothstep(0.10, 0.30, length(cn - sn));
  float far = 1.0 - smoothstep(0.20, 0.45, minDepth(uv));   // lenient: the depth of a twig tangle is a blur of tree depth
  float edge = alpha * mix(0.35, 1.0, hue) * far * near;
  float sky = max(core, edge) * gate;
  // the non-sky remainder of a mixed pixel is branch: scale it down to the branch's own brightness
  branchK = mix(1.0, clamp(lB / max(l, 1e-3), 0.0, 1.0), clamp(sky * 1.5, 0.0, 1.0));
  return sky;
}
float skyFinal(vec2 uv, vec3 c) { float k; return skyResolve(uv, c, k); }
// deep sky: well inside a large confirmed sky region (stars only there)
float skyDeep(vec2 uv) {
  vec2 px = 1.0 / vec2(960.0, 540.0);
  float m = texture(uSky, uv).r;
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.785398;
    vec2 d = vec2(cos(a), sin(a));
    m = min(m, texture(uSky, uv + d * px * 18.0).r);
    m = min(m, texture(uSky, uv + d.yx * vec2(1.0, -1.0) * px * 36.0).r);
  }
  return smoothstep(0.85, 0.97, m) * smoothstep(0.3, 0.6, textureLod(uSkyCol, uv, 5.0).a);
}`;
const DEPTH_GLSL = DEPTH_GLSL_NOSKY + SKY_GLSL;

// ---- sky likelihood at half res: far + sky colour + smooth (low texture energy)
const SKYLIKE_FS = `
#include common
uniform sampler2D uInput, uDepth, uSky;
${DEPTH_GLSL}
void main() {
  vec2 px = 3.0 / vec2(960.0, 540.0);
  vec3 c = texture(uInput, vUv).rgb;
  float l = luma(c);
  float lx = luma(texture(uInput, vUv + vec2(px.x, 0.0)).rgb) - luma(texture(uInput, vUv - vec2(px.x, 0.0)).rgb);
  float ly = luma(texture(uInput, vUv + vec2(0.0, px.y)).rgb) - luma(texture(uInput, vUv - vec2(0.0, px.y)).rgb);
  float g = abs(lx) + abs(ly);
  float smooth_ = 1.0 - smoothstep(0.13, 0.40, g);
  float d = minDepth(vUv);
  float far = 1.0 - smoothstep(0.10, 0.26, d);
  float s = far * skyColour(c) * smooth_ * (1.0 - smoothstep(0.40, 0.62, 1.0 - vUv.y));
  outColor = vec4(smoothstep(0.3, 0.7, s), 0.0, 0.0, 1.0);
}`;
// close thin vertical gaps (wires, twigs) so they do not cut off the sky below them
const SKYCLOSE_FS = `
uniform sampler2D uSrc;
uniform vec2 uTexel;
void main() {
  float s = texture(uSrc, vUv).r;
  float a = texture(uSrc, vUv + vec2(0.0, 2.0 * uTexel.y)).r;
  float b = texture(uSrc, vUv - vec2(0.0, 2.0 * uTexel.y)).r;
  float a1 = texture(uSrc, vUv + vec2(0.0, 1.0 * uTexel.y)).r;
  float b1 = texture(uSrc, vUv - vec2(0.0, 1.0 * uTexel.y)).r;
  float u = max(s, max(min(a, b), min(a1, b1)));
  float seed = vUv.y > 1.0 - 1.5 * uTexel.y ? u : 0.0;
  outColor = vec4(seed, u, 0.0, 1.0);
}`;
// flood the reach from the top edge through sky-like pixels: r = reach, g = sky-likeness; a few strided rounds
// let it flow around thin branches and wires while thick trunks and canopies still stop it
const SKYFLOOD_FS = `
uniform sampler2D uSrc;
uniform vec2 uStep;
uniform float uLong;
void main() {
  vec2 me = texture(uSrc, vUv).rg;
  float m = me.x;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    if (i == 0 && j == 0) continue;
    vec2 q = vUv + vec2(float(i), float(j)) * uStep;
    float o = q.y > 1.0 ? 1.0 : (q.x < 0.0 || q.x > 1.0 || q.y < 0.0 ? 0.0 : texture(uSrc, q).r);
    if (o > m && uLong > 0.5) {
      // a long hop must cross mostly sky-like pixels: thin twigs are fine, forests and canopies are not
      vec2 d = vec2(float(i), float(j)) * uStep;
      float path = (texture(uSrc, vUv + d * 0.25).g + texture(uSrc, vUv + d * 0.5).g + texture(uSrc, vUv + d * 0.75).g) / 3.0;
      o *= smoothstep(0.35, 0.6, path);
    }
    m = max(m, o);
  }
  outColor = vec4(me.y * m, me.y, 0.0, 1.0);
}`;

// temporal smoothing of the reach (camera-compensated EMA): branch edges no longer flicker frame to frame
const SKYEMA_FS = `
uniform sampler2D uCur, uPrev;
uniform mat3 uMotInv;   // current GL uv -> previous frame's GL uv
uniform float uK;
void main() {
  float cur = texture(uCur, vUv).r;
  vec3 h = uMotInv * vec3(vUv, 1.0);
  vec2 pv = h.xy / h.z;
  float inside = step(0.0, pv.x) * step(pv.x, 1.0) * step(0.0, pv.y) * step(pv.y, 1.0);
  float prev = mix(cur, texture(uPrev, pv).r, inside);
  outColor = vec4(mix(prev, cur, uK), 0.0, 0.0, 1.0);
}`;
// confirmed sky colour, premultiplied by confidence (mipmapped by the caller)
const SKYCOL_FS = `
#include common
uniform sampler2D uInput, uSky;
${SKY_GLSL.slice(0, SKY_GLSL.indexOf('// uSky = top-connected'))}
void main() {
  vec3 c = texture(uInput, vUv).rgb;
  float s = smoothstep(0.5, 0.9, texture(uSky, vUv).r) * skyColour(c);
  outColor = vec4(c * s, s);
}`;

const BRIGHT_FS = `
#include common
uniform sampler2D uInput, uDepth, uSky;
${DEPTH_GLSL}
void main() {
  vec2 t = 0.5 / vec2(960.0, 540.0);
  vec3 acc = vec3(0.0), raw = vec3(0.0);
  for (int i = 0; i < 4; i++) {
    vec2 o = vec2(i & 1, i >> 1) * 2.0 - 1.0;
    vec3 c = texture(uInput, vUv + o * t).rgb;
    raw += c * 0.25;
    float l = luma(c);
    vec3 e = c * smoothstep(0.58, 0.9, max(l, max(c.r, c.g) * 0.8));
    acc += e;
  }
  acc *= 0.25;
  // no bloom from sky (nor from bright sky between branches)
  float sky = clamp(skyFinal(vUv, raw) * 1.5, 0.0, 1.0);
  outColor = vec4(acc * (1.0 - sky), 1.0);
}`;

const BLUR_FS = `
uniform sampler2D uSrc;
uniform vec2 uDir;      // texel step
void main() {
  vec3 acc = vec3(0.0); float ws = 0.0;
  for (int i = -8; i <= 8; i++) {
    float f = float(i);
    float w = exp(-f * f / 24.0);
    acc += texture(uSrc, vUv + uDir * f * 1.6).rgb * w; ws += w;
  }
  outColor = vec4(acc / ws, 1.0);
}`;

const GRADE_FS = `
#include common
uniform sampler2D uInput, uDepth, uBloomTex, uSky;
uniform float uTime, uAspect, uFade;
uniform float uExp, uSat, uSkyRep, uNight, uSide, uBloom, uStars, uGlow;
uniform vec3 uTint, uShadow, uLift, uSkyTop, uSkyHor, uSideCol;
uniform vec2 uLight;      // light direction on screen (x: -1 left .. 1 right, y: height 0..1)
uniform vec2 uSunPos;     // GL uv
${DEPTH_GLSL}

float stars(vec2 uv, float t) {
  vec2 g = uv * vec2(960.0, 540.0) / 7.0;
  vec2 id = floor(g);
  vec2 f = fract(g) - 0.5;
  float h = hash12(id);
  vec2 j = (hash22(id + 7.3) - 0.5) * 0.6;
  float d = length(f - j);
  float size = 0.10 + 0.16 * hash12(id + 3.1);
  float s = smoothstep(size, 0.0, d) * step(0.91, h);
  float tw = 0.65 + 0.35 * sin(t * (1.5 + 3.0 * hash12(id + 1.7)) + h * 40.0);
  return s * tw * (0.5 + 0.8 * hash12(id + 9.9));
}

void main() {
  vec3 src = texture(uInput, vUv).rgb;
  float lum0 = luma(src);
  float d = smoothDepth(vUv);
  float branchK;
  float sky = skyResolve(vUv, src, branchK);
  float nearSky = clamp(sky * 1.5, 0.0, 1.0);

  // --- global grade (lights stay lit at night so windows and lamps pop; bright sky seen through
  // branches is not a light)
  float hl = smoothstep(0.55, 0.92, lum0) * clamp(uNight * 1.1, 0.0, 1.0) * (1.0 - nearSky);
  vec3 c = src * mix(uExp, 1.0, hl);
  c = mix(vec3(luma(c)), c, uSat);
  c *= mix(uTint, vec3(1.0), hl * 0.6);
  float shadowK = 1.0 - smoothstep(0.05, 0.55, lum0);
  c *= mix(vec3(1.0), uShadow, shadowK);
  c += uLift * shadowK;

  // --- low-angle side light from the depth normals
  vec2 px = 4.0 / vec2(960.0, 540.0);
  float dx = smoothDepth(vUv + vec2(px.x, 0.0)) - smoothDepth(vUv - vec2(px.x, 0.0));
  float dy = smoothDepth(vUv + vec2(0.0, px.y)) - smoothDepth(vUv - vec2(0.0, px.y));
  vec3 n = normalize(vec3(-dx * 16.0, -dy * 16.0, 1.0));
  vec3 L = normalize(vec3(uLight.x * 0.95, uLight.y * 0.35 + 0.05, 0.38));
  float rel = dot(n, L) - L.z;
  float gm = length(vec2(dx, dy));
  float calm = 1.0 - smoothstep(0.014, 0.045, gm);       // no glowing outlines on depth cliffs (people, branches)
  float lit = clamp(rel * 2.6, 0.0, 1.0) * calm;
  float shade = clamp(-rel * 2.2, 0.0, 1.0) * calm;
  float body = 1.0 - sky;
  c += uSideCol * lit * uSide * (0.18 + 0.9 * luma(c)) * body * 0.9;
  c *= 1.0 - shade * uSide * 0.38 * body;
  // warm haze that leans towards the sun
  float sg = exp(-pow(length((vUv - uSunPos) * vec2(uAspect, 1.0)) / 0.55, 2.0));
  c += uSideCol * sg * uGlow * 0.16 * (0.4 + 0.6 * (1.0 - d));

  // --- sky replacement
  if (uSkyRep > 0.001) {
    float h = smoothstep(0.30, 1.0, vUv.y);
    vec3 grad = mix(uSkyHor, uSkyTop, h);
    float sd = length((vUv - uSunPos) * vec2(uAspect, 1.0));
    grad += uSideCol * exp(-sd * 3.2) * uGlow * 0.45;
    float cloud = clamp(lum0 / 0.72, 0.0, 1.6);
    float detail = mix(0.55 + 0.75 * cloud, 0.78 + 0.3 * cloud, uNight);
    vec3 skyCol = grad * detail;
    // stars only deep inside a large, confident sky region (never over roofs, facades or branch tangles)
    float st = 0.0;
    if (uStars > 0.001 && sky > 0.85) st = stars(vUv, uTime) * uStars * smoothstep(0.9, 1.0, sky) * skyDeep(vUv) * (1.0 - 0.6 * smoothstep(0.8, 1.2, cloud));
    skyCol += vec3(0.85, 0.92, 1.0) * st * 2.0;
    c *= mix(1.0, branchK, uSkyRep);
    c = mix(c, skyCol, sky * uSkyRep);
  }

  // --- bloom: lamps and windows glow
  vec3 bl = texture(uBloomTex, vUv).rgb;
  c += bl * uBloom * 1.35 * (1.0 - sky * 0.97);
  c += src * hl * 0.45 * (1.0 - sky);

  // vignette that deepens with night
  float vig = 1.0 - (0.12 + 0.28 * uNight) * smoothstep(0.35, 1.0, length((vUv - 0.5) * vec2(1.15, 1.0)));
  c *= vig;
  c = max(c, 0.0);
  c = c / (1.0 + max(c - 0.95, 0.0) * 0.8);   // soft shoulder
  outColor = vec4(mix(src, clamp(c, 0.0, 1.0), uFade), 1.0);
}`;

const OVERLAY_FS = `
#include common
uniform vec2 uResolution;
uniform float uSunA, uMoonA;     // angle along the arc 0..PI, <0 or >PI = below the horizon
uniform float uAlpha, uTime, uActive;
uniform vec3 uSunCol;
float disc(vec2 p, vec2 c, float r) { return 1.0 - smoothstep(r - 1.0, r + 0.5, length(p - c)); }
void main() {
  vec2 p = vUv * uResolution;
  float k = uResolution.x / 960.0;
  vec2 ctr = vec2(0.5 * uResolution.x, uResolution.y - 58.0 * k);
  float Rx = 118.0 * k, Ry = 40.0 * k;
  vec2 e = (p - ctr) / vec2(Rx, Ry);
  float rr = length(e);
  float pxd = abs(rr - 1.0) * min(Rx, Ry) * 0.8;
  float ang = atan(e.y, -e.x);
  float arcOn = step(0.0, e.y);
  float cur = uSunA >= 0.0 && uSunA <= 3.14159 ? uSunA : uMoonA;
  float passed = 1.0 - smoothstep(cur - 0.02, cur + 0.02, ang);
  float dash = step(0.35, fract(ang * 9.0));
  float arc = smoothstep(1.4, 0.0, pxd) * arcOn * (0.40 + 0.55 * passed) * mix(1.0, dash, 1.0 - passed);
  float hz = smoothstep(1.0, 0.0, abs(p.y - ctr.y)) * step(abs(p.x - ctr.x), Rx * 1.22) * 0.5;
  float shd = max(smoothstep(4.0, 0.0, pxd) * arcOn, smoothstep(3.0, 0.0, abs(p.y - ctr.y)) * step(abs(p.x - ctr.x), Rx * 1.22)) * 0.30;
  vec4 col = vec4(vec3(1.0), max(max(arc, hz), 0.0));
  col = vec4(mix(vec3(0.0), col.rgb, smoothstep(0.0, 0.18, col.a)), max(col.a, shd));
  // sun
  if (uSunA >= -0.05 && uSunA <= 3.19) {
    float a = clamp(uSunA, 0.0, 3.14159);
    vec2 sp = ctr + vec2(-cos(a) * Rx, sin(a) * Ry);
    float vis = smoothstep(-0.05, 0.12, uSunA) * smoothstep(3.19, 3.02, uSunA);
    float dd = length(p - sp);
    float body = disc(p, sp, 6.5 * k);
    float halo = exp(-dd / (11.0 * k)) * 0.5;
    float rays = smoothstep(0.35, 0.0, abs(fract(atan(p.y - sp.y, p.x - sp.x) * 8.0 / 6.2832 + uTime * 0.05) - 0.5) - 0.12)
               * smoothstep(8.0 * k, 9.5 * k, dd) * (1.0 - smoothstep(12.0 * k, 15.0 * k, dd)) * 0.9;
    float sa = max(max(body, halo * 0.6), rays) * vis;
    col = vec4(mix(col.rgb, uSunCol, step(col.a, sa) ), max(col.a, sa));
  }
  // moon (crescent)
  if (uMoonA >= -0.05 && uMoonA <= 3.19) {
    float a = clamp(uMoonA, 0.0, 3.14159);
    vec2 mp = ctr + vec2(-cos(a) * Rx, sin(a) * Ry);
    float vis = smoothstep(-0.05, 0.12, uMoonA) * smoothstep(3.19, 3.02, uMoonA);
    float dd = length(p - mp);
    float crescent = disc(p, mp, 6.0 * k) * (1.0 - disc(p, mp + vec2(3.2, 1.6) * k, 5.2 * k));
    float halo = exp(-dd / (10.0 * k)) * 0.25;
    float ma = max(crescent, halo * 0.6) * vis;
    col = vec4(mix(col.rgb, vec3(0.82, 0.9, 1.0), step(col.a, ma)), max(col.a, ma));
  }
  outColor = vec4(col.rgb, col.a * uAlpha * uActive);
}`;

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 18h18"/><path d="M7 18a5 5 0 0 1 10 0"/><path d="M12 6.500V4.500M5.500 10 4 8.500M18.500 10 20 8.500"/><path d="M19.500 3.500a2.800 2.800 0 0 0 1.800 4.800 3.600 3.600 0 1 1-1.800-4.800z" stroke-width="1.400"/></svg>';

// ---- time-of-day keyframes (t: 0 day, .2 golden hour, .4 dusk, .6 night, .85 dawn, 1 day)
const KEYS = [
  { t: 0.00, exp: 1.00, sat: 1.00, tint: [1, 1, 1], shadow: [1, 1, 1], lift: [0, 0, 0], skyTop: [0.35, 0.55, 0.95], skyHor: [0.75, 0.88, 1.0], skyRep: 0.0, night: 0.0, side: 0.0, sideCol: [1, 0.95, 0.85], bloom: 0.0, stars: 0.0, glow: 0.0 },
  { t: 0.20, exp: 1.03, sat: 1.18, tint: [1.12, 0.90, 0.68], shadow: [0.78, 0.82, 1.0], lift: [0.012, 0.004, 0], skyTop: [0.36, 0.50, 0.82], skyHor: [1.0, 0.70, 0.38], skyRep: 0.72, night: 0.0, side: 1.0, sideCol: [1.0, 0.62, 0.25], bloom: 0.2, stars: 0.0, glow: 1.0 },
  { t: 0.40, exp: 0.72, sat: 1.05, tint: [1.0, 0.62, 0.74], shadow: [0.62, 0.62, 1.10], lift: [0.02, 0.008, 0.03], skyTop: [0.12, 0.12, 0.38], skyHor: [0.98, 0.42, 0.38], skyRep: 1.0, night: 0.35, side: 0.6, sideCol: [1.0, 0.45, 0.42], bloom: 0.55, stars: 0.3, glow: 0.7 },
  { t: 0.60, exp: 0.50, sat: 0.82, tint: [0.62, 0.78, 1.20], shadow: [0.50, 0.72, 1.40], lift: [0.008, 0.02, 0.06], skyTop: [0.005, 0.02, 0.10], skyHor: [0.05, 0.11, 0.28], skyRep: 1.0, night: 1.0, side: 0.35, sideCol: [0.45, 0.6, 1.0], bloom: 1.0, stars: 1.0, glow: 0.0 },
  { t: 0.85, exp: 0.80, sat: 0.95, tint: [1.0, 0.80, 0.86], shadow: [0.70, 0.74, 1.12], lift: [0.012, 0.01, 0.03], skyTop: [0.20, 0.26, 0.52], skyHor: [1.0, 0.62, 0.55], skyRep: 0.95, night: 0.3, side: 0.7, sideCol: [1.0, 0.65, 0.55], bloom: 0.4, stars: 0.2, glow: 0.8 },
  null,
];
KEYS[5] = { ...KEYS[0], t: 1.0 };

const lerp = (a, b, k) => (Array.isArray(a) ? a.map((x, i) => x + (b[i] - x) * k) : a + (b - a) * k);
const ss = (k) => k * k * (3 - 2 * k);
function evalKeys(t) {
  t = ((t % 1) + 1) % 1;
  let i = 0;
  while (i < KEYS.length - 2 && t >= KEYS[i + 1].t) i++;
  const a = KEYS[i], b = KEYS[i + 1];
  const k = ss(Math.max(0, Math.min(1, (t - a.t) / (b.t - a.t))));
  const out = {};
  for (const key of Object.keys(a)) if (key !== 't') out[key] = lerp(a[key], b[key], k);
  return out;
}

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const wrap1 = (x) => ((x % 1) + 1) % 1;

export default {
  id: 'grade',
  name: 'Day / Night',
  icon: ICON,
  tagline: 'Turn the clock',
  hints: [
    { gesture: 'two-hand', text: 'Rotate two hands for time', mouse: 'Shift-drag up or down' },
    { gesture: 'pinch-drag', text: 'Pinch and drag sideways', mouse: 'Drag sideways' },
    { gesture: 'roll', text: 'Roll palm to fine-tune', mouse: 'Scroll to fine-tune' },
    { gesture: 'palm', text: 'Hold palm for daylight', mouse: 'Press Z for daylight' },
  ],
  create(engine, ctx) {
    const W = engine.size.w, H = engine.size.h;
    const params = [
      { id: 'time', label: 'Time of day', min: 0, max: 1, step: 0.005, value: 0.2 },
      { id: 'auto', label: 'Time-lapse', min: 0, max: 1, step: 0.01, value: 0 },
    ];
    const P = (id) => params.find((p) => p.id === id).value;
    const setP = (id, v) => { const p = params.find((q) => q.id === id); p.value = clamp(v, p.min, p.max); };

    let T = null;
    let engaged = false, tCur = 0, tTarget = 0.2, fade = 0, fadeTarget = 1, t0 = 0, x0 = 0, dragging = false, twoStart = 0;
    let uiAlpha = 0, lastTouch = -10, clock = 0;

    function ensure() {
      if (T) return;
      T = {
        a: ctx.target(W / 2, H / 2, { format: 'rgba16f', filter: 'linear' }),
        b: ctx.target(W / 4, H / 4, { format: 'rgba16f', filter: 'linear' }),
        c: ctx.target(W / 4, H / 4, { format: 'rgba16f', filter: 'linear' }),
        sa: ctx.target(W / 2, H / 2, { format: 'rgba16f', filter: 'linear' }),
        sb: ctx.target(W / 2, H / 2, { format: 'rgba16f', filter: 'linear' }),
        ema: [0, 1].map(() => ctx.target(W / 2, H / 2, { format: 'rgba16f', filter: 'linear' })),
        skyCol: ctx.target(W / 2, H / 2, { format: 'rgba16f', mipmap: true }),
        sky: null, skyFid: -1, emaFrame: -1, emaOk: false,
      };
    }
    const touch = () => { lastTouch = clock; };
    function setTarget(v) { tTarget = v; params[0].value = wrap1(v); touch(); }
    const engage = () => {
      if (!engaged) { engaged = true; fadeTarget = 1; if (Math.abs(tTarget - Math.round(tTarget)) < 0.01) tTarget = Math.round(tTarget) + 0.2; }
      fadeTarget = 1;
    };

    const inst = {
      params,
      setParam(id, v) {
        if (id === 'time') { engage(); tTarget = v + Math.round(tTarget - v); touch(); }
      },
      activate() { ensure(); engage(); touch(); },
      deactivate() { dragging = false; },
      onPointer(ev) {
        if (ev.type === 'down') { engage(); dragging = true; x0 = ev.x; t0 = tTarget; touch(); }
        else if (ev.type === 'move' && dragging) setTarget(t0 + (ev.x - x0) * 0.9);
        else if (ev.type === 'up') dragging = false;
      },
      onGesture(ev) {
        if (ev.type === 'palm-hold') inst.reset();
        else if (ev.type === 'twohand-start') { engage(); twoStart = tTarget; }
        else if (ev.type === 'twohand-move') setTarget(twoStart + ev.rotation * 0.3);
        else if (ev.type === 'wheel') { engage(); setTarget(tTarget + ev.delta * 0.012); }
        else if (ev.type === 'roll') { engage(); setTarget(tTarget + ev.delta * 0.18); }
      },
      isActiveLayer() { return engaged; },
      render(c) {
        ensure();
        const dt = Math.min(c.dt || 0.016, 0.1);
        clock += dt;
        const auto = P('auto');
        if (auto > 0.001 && fadeTarget === 1) { tTarget += dt * auto * 0.05; params[0].value = wrap1(tTarget); }
        tCur += (tTarget - tCur) * (1 - Math.exp(-dt * 4.5));
        fade += (fadeTarget - fade) * (1 - Math.exp(-dt * 6));
        uiAlpha += ((clock - lastTouch < 2.5 ? 1 : 0.75) - uiAlpha) * (1 - Math.exp(-dt * 4));
        if (fadeTarget === 0 && fade < 0.01 && Math.abs(tCur - tTarget) < 0.01) { engaged = false; fade = 0; c.copy(c.input, c.output); return; }

        const K = evalKeys(tCur);
        // celestial bodies: sun above the horizon for t in [-0.15, 0.38], moon for [0.38, 0.85]
        const tw = wrap1(tCur);
        const sunPhase = wrap1(tw + 0.15) / 0.53, moonPhase = (tw - 0.38) / 0.47;
        const sunA = sunPhase <= 1.02 ? Math.PI * sunPhase : -1;
        const moonA = moonPhase >= -0.02 && moonPhase <= 1.02 ? Math.PI * moonPhase : -1;
        const bodyA = sunA >= 0 ? sunA : (moonA >= 0 ? moonA : Math.PI);
        const lx = -Math.cos(bodyA), lh = Math.sin(bodyA);
        T.sunA = sunA; T.moonA = moonA;

        // sky reachability: sky-like pixels connected to the top edge (prefix product down each column)
        if (T.skyFid !== c.frameId || !T.sky) {
          T.skyFid = c.frameId;
          const tx = [1 / (W / 2), 1 / (H / 2)];
          c.draw(c.program(SKYLIKE_FS), { uInput: c.input, uDepth: engine.tex.depth, uSky: T.sb.tex }, T.sa);
          c.draw(c.program(SKYCLOSE_FS), { uSrc: T.sa.tex, uTexel: tx }, T.sb);
          let from = T.sb, to = T.sa;
          const scan = c.program(SKYFLOOD_FS);
          const rounds = engine.quality === 'low' ? 3 : 6;   // sky flood passes: halved when the engine is struggling
          for (let round = 0; round < rounds; round++) {
            for (const k of [24, 12, 6, 3, 1]) {
              c.draw(scan, { uSrc: from.tex, uStep: [k * tx[0], k * tx[1]], uLong: k > 2 ? 1 : 0 }, to);
              [from, to] = [to, from];
            }
          }
          // temporal EMA of the reach, following the camera, then the confirmed sky colour (+ mips)
          const mf = engine.motion.frameIndex;
          const cont = T.emaOk && T.emaFrame >= 0 && mf >= T.emaFrame && mf - T.emaFrame < 8;
          const I3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
          c.draw(c.program(SKYEMA_FS), {
            uCur: from.tex, uPrev: T.ema[0].tex, uK: cont ? 0.35 : 1,
            uMotInv: cont && engine.motion.available ? engine.motion.matrix(mf, T.emaFrame) : I3,
          }, T.ema[1]);
          T.ema.reverse();
          T.emaFrame = mf; T.emaOk = true;
          T.sky = T.ema[0];
          c.draw(c.program(SKYCOL_FS), { uInput: c.input, uSky: T.sky.tex }, T.skyCol);
          T.skyCol.mips();
        }

        // bloom chain
        if (K.bloom > 0.01) {
          c.draw(c.program(BRIGHT_FS), { uInput: c.input, uDepth: engine.tex.depth, uSky: T.sky.tex, uSkyCol: T.skyCol.tex }, T.a);
          c.draw(c.program(BLUR_FS), { uSrc: T.a.tex, uDir: [1 / (W / 4), 0] }, T.b);
          c.draw(c.program(BLUR_FS), { uSrc: T.b.tex, uDir: [0, 1 / (H / 4)] }, T.c);
        } else T.c.clear([0, 0, 0, 1]);

        c.draw(c.program(GRADE_FS), {
          uInput: c.input, uDepth: engine.tex.depth, uBloomTex: T.c.tex, uSky: T.sky.tex, uSkyCol: T.skyCol.tex, uTime: c.time, uAspect: c.aspect, uFade: fade,
          uExp: K.exp, uSat: K.sat, uSkyRep: K.skyRep, uNight: K.night, uSide: K.side, uBloom: K.bloom, uStars: K.stars, uGlow: K.glow,
          uTint: K.tint, uShadow: K.shadow, uLift: K.lift, uSkyTop: K.skyTop, uSkyHor: K.skyHor, uSideCol: K.sideCol,
          uLight: [lx, lh], uSunPos: [0.5 + lx * 0.6, 0.22 + lh * 0.5],
        });
        T.sunCol = lerp([1.0, 0.62, 0.22], [1.0, 0.96, 0.8], clamp((Math.sin(sunA < 0 ? 0 : sunA) - 0.2) / 0.6, 0, 1));
      },
      overlay(c) {
        if (!T) return;
        c.draw(c.program(OVERLAY_FS), {
          uSunA: T.sunA ?? -1, uMoonA: T.moonA ?? -1, uAlpha: uiAlpha, uTime: clock, uActive: fade,
          uSunCol: T.sunCol || [1, 0.8, 0.4],
        }, c.output, { blend: 'alpha' });
      },
      reset() { dragging = false; fadeTarget = 0; tTarget = Math.round(tCur); params[0].value = 0; touch(); },
      onClip() { if (T) { T.emaOk = false; T.sky = null; } },
      dispose() {},
    };
    return inst;
  },
};
