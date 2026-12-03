// Neon Graffiti — pinch and draw glowing neon tubes that stick onto the scene.
// Each stroke samples the scene depth under it while you draw (in the stamp shader, no readback),
// is world-locked with engine.motion, and is occluded when something nearer than the stroke
// passes in front of it. Look: white-hot core, coloured tube, bloom, and light spilling onto the
// video surfaces that sit at about the same depth as the tube (additive, depth-proximity weighted).
// Finished strokes sputter into life (power-up flicker); a palm-hold powers everything down.
// Two hands (or shift-drag) sweep an eraser line across the strokes.
//
// Layers (all in the world-locked reference frame of the first stroke):
//   main tube (rgba8: colour, profile) + main depth (r8)   finished strokes
//   live tube + live depth                                the stroke being drawn / powering up
//   comb (rgba16f): emissive radiance, a = depth*weight    -> blur chain (1/4, 1/8) for glow + bloom
import { drawBrushCursor, brushRadius } from '../engine/brush.js';

const POWER_UP_S = 0.9;
const POWER_DOWN_S = 0.85;
const HUES = [0.93, 0.5, 0.29, 0.07, 0.76, 0.15];   // hot pink, cyan, lime, orange, violet, yellow
const TWO_PI = Math.PI * 2;

const GEOM = `
uniform vec2 uA, uB; uniform float uRA, uRB; uniform vec2 uVideo;
float tube(out float h) {
  vec2 p = vUv * uVideo, a = uA * uVideo, b = uB * uVideo;
  vec2 ba = b - a;
  h = clamp(dot(p - a, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
  float d = length(p - a - ba * h);
  float r = max(mix(uRA, uRB, h), 0.25);
  return 1.0 - smoothstep(0.1, 1.0, d / r);
}`;

const STAMP_COL_FS = `
${GEOM}
uniform vec3 uColA, uColB;
void main() {
  float h; float prof = tube(h);
  outColor = prof > 0.0 ? vec4(mix(uColA, uColB, h), prof) : vec4(0.0);
}`;

const STAMP_DEPTH_FS = `
${GEOM}
uniform sampler2D uDepth;
uniform vec2 uCa, uCb;          // depth sample centres, current-frame GL uv
uniform float uLive;            // camera mode: channel holds stroke life (1 = fresh) instead of depth
float avgDepth(vec2 c) {
  float s = texture(uDepth, c).r * 2.0;
  for (int i = 0; i < 8; i++) {
    float an = float(i) * 0.7853982;
    s += texture(uDepth, c + vec2(cos(an), sin(an)) * vec2(0.0075, 0.0133)).r;
  }
  return s / 10.0;
}
void main() {
  float h; float prof = tube(h);
  float d = uLive > 0.5 ? 1.0 : mix(avgDepth(uCa), avgDepth(uCb), h);
  outColor = vec4(prof > 0.05 ? d : 0.0, 0.0, 0.0, 1.0);
}`;

const ERASE_FS = `
#include common
uniform vec2 uA, uB; uniform float uR; uniform vec2 uVideo;
void main() {
  float d = sdSegment(vUv * uVideo, uA * uVideo, uB * uVideo);
  float k = 1.0 - smoothstep(uR * 0.55, uR, d);
  outColor = vec4(1.0 - k);
}`;

const DECAY_FS = `
uniform sampler2D uSrc; uniform float uStep;
void main() { float v = texture(uSrc, vUv).r; outColor = vec4(v > 0.0 ? max(v - uStep, 0.0) : 0.0, 0.0, 0.0, 1.0); }`;

const COPY_FS = `
uniform sampler2D uSrc;
void main() { outColor = texture(uSrc, vUv); }`;

// tubes -> emissive radiance. a = stroke depth * brightness weight (premultiplied so blur keeps depth)
const COMBINE_FS = `
uniform sampler2D uTubeM, uDepM, uTubeL, uDepL;
uniform float uFM, uFL, uLive;
vec3 emit(vec4 t) {
  float body = smoothstep(0.0, 0.5, t.a);
  float core = smoothstep(0.8, 1.0, t.a) * 0.85;
  return mix(t.rgb * 1.35, vec3(1.0, 0.96, 0.92) * 1.25, core) * body;
}
void main() {
  float dm = texture(uDepM, vUv).r, dl = texture(uDepL, vUv).r;
  float lifeM = uLive > 0.5 ? smoothstep(0.0, 0.6, dm) : 1.0;
  vec3 m = emit(texture(uTubeM, vUv)) * uFM * lifeM;
  vec3 l = emit(texture(uTubeL, vUv)) * uFL;
  if (uLive > 0.5) { dm = 0.5; dl = 0.5; }
  float wm = max(m.r, max(m.g, m.b)), wl = max(l.r, max(l.g, l.b));
  vec3 e = max(m, l);
  outColor = vec4(e, (dm * wm + dl * wl) / max(wm + wl, 1e-4) * max(e.r, max(e.g, e.b)));
}`;

const DOWN_FS = `
uniform sampler2D uSrc; uniform vec2 uTexel;
void main() {
  vec4 s = texture(uSrc, vUv + uTexel * vec2(-1.0, -1.0)) + texture(uSrc, vUv + uTexel * vec2(1.0, -1.0))
         + texture(uSrc, vUv + uTexel * vec2(-1.0, 1.0)) + texture(uSrc, vUv + uTexel * vec2(1.0, 1.0));
  outColor = s * 0.25;
}`;

const BLUR_FS = `
uniform sampler2D uSrc; uniform vec2 uStep;
void main() {
  vec4 s = texture(uSrc, vUv) * 0.2270270;
  s += (texture(uSrc, vUv + uStep * 1.3846) + texture(uSrc, vUv - uStep * 1.3846)) * 0.3162162;
  s += (texture(uSrc, vUv + uStep * 3.2308) + texture(uSrc, vUv - uStep * 3.2308)) * 0.0702703;
  outColor = s;
}`;

const COMPOSITE_FS = `
#include common
uniform sampler2D uInput, uDepth, uPerson, uHands;
uniform float uLive, uBreath;
uniform sampler2D uComb, uGlowT, uBloomT;
uniform mat3 uM;               // current uv -> stroke reference uv
uniform float uTime, uGlow, uSpill, uDim, uHum;
float weight(vec3 c) { return max(c.r, max(c.g, c.b)); }
float curDepth(vec2 uv, float k) {
  vec2 e = vec2(0.0035, 0.0062) * k;
  return (texture(uDepth, uv).r * 2.0 + texture(uDepth, uv + vec2(e.x, 0.0)).r + texture(uDepth, uv - vec2(e.x, 0.0)).r
        + texture(uDepth, uv + vec2(0.0, e.y)).r + texture(uDepth, uv - vec2(0.0, e.y)).r) / 6.0;
}
void main() {
  vec3 base = texture(uInput, vUv).rgb;
  vec2 ru = xform(uM, vUv);
  float ok = inside01(ru);
  vec4 c = texture(uComb, ru) * ok;
  vec4 g = texture(uGlowT, ru) * ok;
  vec4 b = texture(uBloomT, ru) * ok;
  float dc = curDepth(vUv, 1.0);
  float dcW = curDepth(vUv, 3.5);   // wider, calmer depth for the light spill
  float dsC = c.a / max(weight(c.rgb), 1e-3);
  float dsG = g.a / max(weight(g.rgb), 1e-3);
  float dsB = b.a / max(weight(b.rgb), 1e-3);

  // sharp tube: hidden when the scene in front of it is nearer than where it was drawn
  float vis = 1.0 - smoothstep(0.05, 0.13, dc - dsC);
  float visG = 1.0 - smoothstep(0.04, 0.2, dc - dsG);
  // light spill: surfaces about as deep as the tube catch its light
  float dG = dcW - dsG;
  float proxG = exp(-pow(dG / (dG > 0.0 ? 0.28 : 0.15), 2.0));
  float dB = dcW - dsB;
  float proxB = exp(-pow(dB / (dB > 0.0 ? 0.4 : 0.25), 2.0));
  float lum = luma(base);

  if (uLive > 0.5) {
    // Air neon: the light hangs in the room in front of you. No depth occlusion; the glow lights you and the
    // room softly, and the live hand stays on top of the tubes.
    float person = texture(uPerson, vUv).r;
    float hand = smoothstep(0.1, 0.7, texture(uHands, vUv).r);
    float lum2 = luma(base);
    vec3 lit = base * (1.0 - 0.5 * uDim * (1.0 - 0.6 * person));
    float rim = mix(0.5, 1.0, person);
    lit += g.rgb * (0.12 + 0.9 * lum2) * rim * uSpill * 0.9;
    lit += b.rgb * (0.10 + 0.8 * lum2) * rim * uSpill * 0.6;
    lit += g.rgb * uGlow * 0.8 + b.rgb * uGlow * 0.5;      // air bloom
    lit += c.rgb * uHum * uBreath * (0.7 + 0.3 * uGlow);
    vec3 hl = max(lit - 0.8, 0.0);
    lit = min(lit, vec3(0.8)) + 0.2 * (1.0 - exp(-hl * 3.5));
    outColor = vec4(mix(lit, base, hand), 1.0);
    return;
  }
  vec3 col = base * (1.0 - 0.62 * uDim);
  col += g.rgb * proxG * (0.25 + 1.5 * lum) * uSpill * 1.3;
  col += b.rgb * proxB * (0.2 + 1.2 * lum) * uSpill * 0.7;
  col += g.rgb * mix(0.3, 1.0, visG) * uGlow * 0.75;        // air bloom
  col += b.rgb * mix(0.4, 1.0, visG) * uGlow * 0.5;
  col += c.rgb * vis * uHum * (0.7 + 0.3 * uGlow);
  vec3 hi = max(col - 0.8, 0.0);
  col = min(col, vec3(0.8)) + 0.2 * (1.0 - exp(-hi * 3.5));
  outColor = vec4(col, 1.0);
}`;

const LINE_FS = `
#include common
uniform vec2 uA, uB; uniform float uTime, uAlpha; uniform vec2 uResolution;
void main() {
  vec2 px = vUv * uResolution, a = uA * uResolution, b = uB * uResolution;
  float d = sdSegment(px, a, b);
  vec2 ba = b - a;
  float s = dot(px - a, ba) / max(length(ba), 1.0);
  float dash = 0.55 + 0.45 * step(0.5, fract(s / 16.0 - uTime * 2.5));
  float core = smoothstep(1.6, 0.0, d) * dash;
  float halo = smoothstep(14.0, 0.0, d) * 0.28;
  vec3 c = mix(vec3(1.0, 0.25, 0.55), vec3(1.0), core);
  outColor = vec4(c, max(core * 0.95, halo) * uAlpha);
}`;

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 16c2-8 4.5-9 6.5-4.5S15 17 17 9.5"/><path d="M19.5 4.5v2M18.5 5.5h2M20 12.5v1.6M19.2 13.3h1.6" stroke-width="1.4"/></svg>';

function hsv(h, s, v) {
  h = ((h % 1) + 1) % 1;
  const i = Math.floor(h * 6), f = h * 6 - i, p = v * (1 - s), q = v * (1 - f * s), t = v * (1 - (1 - f) * s);
  return [[v, t, p], [q, v, p], [p, v, t], [p, q, v], [t, p, v], [v, p, q]][i % 6];
}
const rnd = (i) => { const x = Math.sin(i * 127.1 + 311.7) * 43758.5453; return x - Math.floor(x); };
const ss = (a, b, x) => { const t = Math.max(0, Math.min(1, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

function powerUp(t) {
  const u = t / POWER_UP_S;
  if (u >= 1) return 1;
  if (u > 0.8) return 1 + 0.3 * (1 - (u - 0.8) / 0.2);
  const i = Math.floor(t * 24);
  const pOn = 0.15 + 0.85 * u * u;
  return rnd(i) < pOn ? 1 : 0.06 + 0.25 * rnd(i * 7 + 3);
}
function powerDown(t) {
  const u = t / POWER_DOWN_S;
  if (u >= 1) return 0;
  const i = Math.floor(t * 22);
  return rnd(i + 91) < Math.pow(1 - u, 1.4) ? 1 - 0.5 * u : 0.04 * (1 - u);
}

export default {
  id: 'neon',
  name: 'Neon',
  icon: ICON,
  tagline: 'Draw glowing neon',
  hints: [
    { gesture: 'pinch-drag', text: 'Pinch and draw neon', mouse: 'Drag to draw neon' },
    { gesture: 'roll', text: 'Roll wrist to shift colour', mouse: 'Each stroke changes colour' },
    { gesture: 'two-hand', text: 'Pinch both hands to erase', mouse: 'Shift-drag to erase' },
    { gesture: 'palm', text: 'Hold palm to power down', mouse: 'Press Z to power down' },
  ],
  create(engine, ctx) {
    const W = engine.size.w, H = engine.size.h;
    const params = [
      { id: 'size', label: 'Tube', min: 4, max: 40, step: 1, value: 14 },
      { id: 'glow', label: 'Glow', min: 0.2, max: 2, step: 0.05, value: 1 },
      { id: 'spill', label: 'Light spill', min: 0, max: 2, step: 0.05, value: 1 },
      { id: 'dim', label: 'Moodiness', min: 0, max: 1, step: 0.05, value: 0.5 },
      { id: 'fade', label: 'Fade (live)', min: 0, max: 1, step: 1, value: 0 },
      { id: 'fadeS', label: 'Fade after (s)', min: 4, max: 60, step: 1, value: 20 },
    ];
    const P = (id) => params.find((p) => p.id === id).value;
    const now = () => performance.now() / 1000;

    let T = null;            // targets, lazily
    let used = false, ref = 0, dirty = true;
    let stroke = null;       // current stroke while pinching
    let live = null;         // {end: time|null} stroke layer pending merge
    let clearing = 0;
    let dim = 0, hueIdx = 0, hueShift = 0, pulse = 0, lastR = 7;
    let eraseLine = null, lastDecay = 0;
    const isLive = () => engine.source === 'camera';

    function ensure() {
      if (T) return;
      const o = { filter: 'linear', wrap: 'clamp' };
      T = {
        tubeM: ctx.target(W, H, { format: 'rgba8', ...o }), depM: ctx.target(W, H, { format: 'r8', ...o }),
        tubeL: ctx.target(W, H, { format: 'rgba8', ...o }), depL: ctx.target(W, H, { format: 'r8', ...o }),
        tmp: ctx.target(W, H, { format: 'r8', ...o }),
        comb: ctx.target(W, H, { format: 'rgba16f', ...o }),
        qa: ctx.target(W / 4, H / 4, { format: 'rgba16f', ...o }), qb: ctx.target(W / 4, H / 4, { format: 'rgba16f', ...o }),
        ea: ctx.target(W / 8, H / 8, { format: 'rgba16f', ...o }), eb: ctx.target(W / 8, H / 8, { format: 'rgba16f', ...o }),
      };
      for (const k of Object.keys(T)) T[k].clear([0, 0, 0, 0]);
    }

    function mergeLive() {
      if (!live) return;
      ctx.draw(ctx.program(COPY_FS), { uSrc: T.tubeL.tex }, T.tubeM, { blend: 'max' });
      ctx.draw(ctx.program(COPY_FS), { uSrc: T.depL.tex }, T.depM, { blend: 'max' });
      T.tubeL.clear([0, 0, 0, 0]); T.depL.clear([0, 0, 0, 0]);
      live = null; dirty = true;
    }
    function finishClear() {
      clearing = 0; used = false; live = null; stroke = null;
      if (T) for (const k of Object.keys(T)) T[k].clear([0, 0, 0, 0]);
      dirty = true;
    }

    // ---- stroke geometry -------------------------------------------------------------------
    const toRef = (x, y) => {
      const m = engine.motion;
      const [rx, ry] = m.available ? m.mapPoint(x, y, m.frameIndex, ref) : [x, y];
      return [rx * W, ry * H];
    };

    function stamp(a, b, rA, rB, hA, hB, ca, cb) {
      // a, b: ref px; ca, cb: current-frame GL uv for the depth samples
      const pad = Math.max(rA, rB) + 3;
      const x0 = Math.max(0, Math.floor(Math.min(a[0], b[0]) - pad)), x1 = Math.min(W, Math.ceil(Math.max(a[0], b[0]) + pad));
      const gy0 = H - Math.max(a[1], b[1]) - pad, gy1 = H - Math.min(a[1], b[1]) + pad;
      const y0 = Math.max(0, Math.floor(gy0)), y1 = Math.min(H, Math.ceil(gy1));
      if (x1 <= x0 || y1 <= y0) return;
      const sc = [x0, y0, x1 - x0, y1 - y0];
      const g = {
        uA: [a[0] / W, 1 - a[1] / H], uB: [b[0] / W, 1 - b[1] / H], uRA: rA, uRB: rB, uVideo: [W, H],
      };
      ctx.draw(ctx.program(STAMP_COL_FS), { ...g, uColA: hsv(hA, 1.0, 1), uColB: hsv(hB, 1.0, 1) }, T.tubeL, { blend: 'max', scissor: sc });
      ctx.draw(ctx.program(STAMP_DEPTH_FS), { ...g, uDepth: engine.tex.depth, uCa: ca, uCb: cb, uLive: isLive() ? 1 : 0 }, T.depL, { blend: 'max', scissor: sc });
      dirty = true;
    }

    const taper = (len) => 0.3 + 0.7 * ss(0, 34, len);

    // emit the Catmull-Rom piece between c[1] and c[2]
    function emit(c) {
      const [p0, p1, p2, p3] = c;
      const dist = Math.hypot(p2.x - p1.x, p2.y - p1.y);
      const n = Math.max(1, Math.min(24, Math.ceil(dist / 3)));
      const at = (t) => {
        const t2 = t * t, t3 = t2 * t;
        const f = (k) => 0.5 * ((2 * p1[k]) + (-p0[k] + p2[k]) * t + (2 * p0[k] - 5 * p1[k] + 4 * p2[k] - p3[k]) * t2 + (-p0[k] + 3 * p1[k] - 3 * p2[k] + p3[k]) * t3);
        return [f('x'), f('y')];
      };
      const lerp = (a, b, t) => a + (b - a) * t;
      let prev = [p1.x, p1.y], prevLen = p1.len;
      for (let i = 1; i <= n; i++) {
        const t = i / n, t0 = (i - 1) / n;
        const q = i === n ? [p2.x, p2.y] : at(t);
        const len = lerp(p1.len, p2.len, t);
        stamp(prev, q, lerp(p1.r, p2.r, t0) * taper(prevLen), lerp(p1.r, p2.r, t) * taper(len), lerp(p1.h, p2.h, t0), lerp(p1.h, p2.h, t),
          [lerp(p1.cu[0], p2.cu[0], t0), lerp(p1.cu[1], p2.cu[1], t0)], [lerp(p1.cu[0], p2.cu[0], t), lerp(p1.cu[1], p2.cu[1], t)]);
        prev = q; prevLen = len;
      }
    }

    function addPoint(ev, final) {
      const s = stroke;
      let [x, y] = toRef(ev.x, ev.y);
      if (isLive() && !final && s.sm) { x = s.sm[0] + (x - s.sm[0]) * 0.55; y = s.sm[1] + (y - s.sm[1]) * 0.55; }
      s.sm = [x, y];
      const last = s.pts[s.pts.length - 1];
      if (!final && last && Math.hypot(x - last.x, y - last.y) < 2.5) return;
      const hand = engine.input.primary;
      const rawR = brushRadius(ev, P('size')) * engine.motion.scale(engine.motion.frameIndex, ref);
      s.rS = s.rS == null ? rawR : s.rS + (rawR - s.rS) * 0.22;
      lastR = s.rS;
      s.len += last ? Math.hypot(x - last.x, y - last.y) : 0;
      let h = s.hue;
      if (s.roll0 != null && hand && hand.source === 'hand') h += ((hand.roll - s.roll0) / TWO_PI) * 1.2;
      const pt = { x, y, r: s.rS, h, len: s.len, cu: [ev.x, 1 - ev.y] };
      if (!last) { s.pts.push(pt); s.c = [pt, pt]; return; }
      s.pts.push(pt);
      s.c.push(pt);
      if (s.c.length >= 4) { emit(s.c.slice(-4)); s.c = s.c.slice(-3); }
    }

    function startStroke(ev) {
      ensure();
      if (clearing) finishClear();
      mergeLive();
      if (!used) { used = true; ref = engine.motion.frameIndex; }
      live = { end: null };
      const hand = engine.input.primary;
      stroke = {
        pts: [], c: [], len: 0, rS: null,
        hue: HUES[((hueIdx % HUES.length) + HUES.length) % HUES.length] + hueShift,
        roll0: ev.source === 'hand' && hand && hand.source === 'hand' ? hand.roll : null,
      };
      pulse = 1;
      addPoint(ev, false);
    }

    function endStroke(ev) {
      const s = stroke;
      if (!s) return;
      if (ev) addPoint(ev, true);
      if (s.pts.length) {
        const lastP = s.pts[s.pts.length - 1];
        s.c.push(lastP);
        if (s.c.length >= 4) { emit(s.c.slice(-4)); s.c = s.c.slice(-3); }
        s.c.push(lastP);
        if (s.c.length >= 4) emit(s.c.slice(-4));
        // tapered tail along the final direction, or a dot for a tap
        const q = s.pts.length > 3 ? s.pts[s.pts.length - 4] : null;
        const dx = q ? lastP.x - q.x : 0, dy = q ? lastP.y - q.y : 0, dl = Math.hypot(dx, dy);
        if (s.len < 4) stamp([lastP.x, lastP.y], [lastP.x, lastP.y], lastP.r, lastP.r, lastP.h, lastP.h, lastP.cu, lastP.cu);
        else if (dl > 0.5) {
          const L = Math.min(22, 8 + lastP.r * 1.6);
          stamp([lastP.x, lastP.y], [lastP.x + dx / dl * L, lastP.y + dy / dl * L], lastP.r * taper(s.len), lastP.r * 0.12, lastP.h, lastP.h, lastP.cu, lastP.cu);
        }
      }
      stroke = null;
      hueIdx++; hueShift = 0;
      if (live) live.end = now();
    }

    function eraseSweep(a, b) {
      if (!used || !T || clearing) return;
      const pa = toRef(a.x, a.y), pb = toRef(b.x, b.y);
      const u = {
        uA: [pa[0] / W, 1 - pa[1] / H], uB: [pb[0] / W, 1 - pb[1] / H],
        uR: 16 * engine.motion.scale(engine.motion.frameIndex, ref), uVideo: [W, H],
      };
      const prog = ctx.program(ERASE_FS);
      for (const t of [T.tubeM, T.depM, T.tubeL, T.depL]) ctx.draw(prog, u, t, { blend: 'min' });
      dirty = true;
    }

    // ---- glow chain ---------------------------------------------------------------------------
    function buildGlow(fM, fL, live) {
      ctx.draw(ctx.program(COMBINE_FS), { uTubeM: T.tubeM.tex, uDepM: T.depM.tex, uTubeL: T.tubeL.tex, uDepL: T.depL.tex, uFM: fM, uFL: fL, uLive: live ? 1 : 0 }, T.comb);
      const down = ctx.program(DOWN_FS), blur = ctx.program(BLUR_FS);
      ctx.draw(down, { uSrc: T.comb.tex, uTexel: [1 / W, 1 / H] }, T.qa);
      ctx.draw(blur, { uSrc: T.qa.tex, uStep: [1.6 / (W / 4), 0] }, T.qb);
      ctx.draw(blur, { uSrc: T.qb.tex, uStep: [0, 1.6 / (H / 4)] }, T.qa);
      if (engine.quality === 'low') return;     // bloom reuses the 1/4 blur
      ctx.draw(down, { uSrc: T.qa.tex, uTexel: [4 / W, 4 / H] }, T.ea);
      ctx.draw(blur, { uSrc: T.ea.tex, uStep: [2.2 / (W / 8), 0] }, T.eb);
      ctx.draw(blur, { uSrc: T.eb.tex, uStep: [0, 2.2 / (H / 8)] }, T.ea);
    }

    const inst = {
      params,
      setParam(id, v) { const p = params.find((x) => x.id === id); if (p) p.value = v; },
      activate() {},
      deactivate() { endStroke(null); eraseLine = null; },
      onPointer(ev) {
        if (ev.type === 'down') startStroke(ev);
        else if (ev.type === 'move') { if (stroke) addPoint(ev, false); }
        else if (ev.type === 'up') endStroke(ev.cancelled ? null : ev);
      },
      onGesture(ev) {
        if (ev.type === 'palm-hold') inst.reset();
        else if (ev.type === 'wheel') {
          const p = params[0];
          p.value = Math.round(Math.max(p.min, Math.min(p.max, p.value * Math.pow(1.12, -ev.delta))));
        } else if (ev.type === 'roll') hueShift += (ev.delta || 0) / TWO_PI * 1.2;
        else if (ev.type === 'swipe' && (ev.dir === 'up' || ev.dir === 'down')) { hueIdx += ev.dir === 'up' ? 1 : -1; pulse = 1; }
        else if (ev.type === 'twohand-start') { endStroke(null); eraseLine = { a: ev.a, b: ev.b }; eraseSweep(ev.a, ev.b); }
        else if (ev.type === 'twohand-move') { eraseLine = { a: ev.a, b: ev.b }; eraseSweep(ev.a, ev.b); }
        else if (ev.type === 'twohand-end') eraseLine = null;
      },
      isActiveLayer() { return used; },
      render(c) {
        if (!T || !used) { c.copy(c.input, c.output); return; }
        const t = now();
        const lv = isLive();
        let fM = 1, fL = 1;
        if (clearing) {
          const e = t - clearing;
          if (e >= POWER_DOWN_S) { finishClear(); c.copy(c.input, c.output); return; }
          fM = fL = lv ? Math.pow(1 - e / POWER_DOWN_S, 1.6) : powerDown(e); dirty = true;
        } else if (live) {
          if (live.end == null) fL = lv ? 1 : 0.94 + 0.06 * Math.sin(t * 90);
          else {
            const e = t - live.end;
            if (e >= (lv ? 0.3 : POWER_UP_S)) mergeLive();
            else fL = lv ? 1 : powerUp(e);
          }
          dirty = true;
        }
        if (lv && P('fade') >= 0.5 && !clearing && t - lastDecay > 0.2) {
          const step = Math.max((t - lastDecay) / P('fadeS'), 1 / 255);
          lastDecay = t;
          ctx.draw(ctx.program(DECAY_FS), { uSrc: T.depM.tex, uStep: step }, T.tmp);
          ctx.copy(T.tmp.tex, T.depM);
          dirty = true;
        }
        if (dirty) { buildGlow(fM, fL, lv); dirty = false; }
        dim += ((clearing ? fM : 1) * P('dim') - dim) * Math.min(1, c.dt * 4);
        const hum = 1 - 0.03 * (0.5 + 0.5 * Math.sin(t * 61 + Math.sin(t * 7.3) * 4));
        const breath = lv ? 1 + 0.05 * Math.sin(t * 1.7) : 1;
        c.draw(c.program(COMPOSITE_FS), {
          uInput: c.input, uDepth: engine.tex.depth, uPerson: engine.tex.person || engine.tex.depth, uHands: engine.tex.hands || engine.tex.depth,
          uLive: lv ? 1 : 0, uBreath: breath, uBloomT: engine.quality === 'low' ? T.qa.tex : T.ea.tex, uComb: T.comb.tex, uGlowT: T.qa.tex,
          uM: engine.motion.matrix(engine.motion.frameIndex, ref),
          uGlow: P('glow'), uSpill: P('spill'), uDim: dim, uHum: hum,
        });
      },
      overlay(c) {
        if (eraseLine) {
          c.draw(c.program(LINE_FS), { uA: [eraseLine.a.x, 1 - eraseLine.a.y], uB: [eraseLine.b.x, 1 - eraseLine.b.y], uAlpha: 1 }, c.output, { blend: 'alpha' });
          return;
        }
        const p = engine.input.primary;
        if (!p || !p.present) return;
        const hue = HUES[((hueIdx % HUES.length) + HUES.length) % HUES.length] + hueShift;
        const rr = stroke ? lastR : brushRadius({ source: p.source, z: p.z }, P('size'));
        pulse = Math.max(0, pulse - c.dt * 2.5);
        drawBrushCursor(c, p, Math.max(rr + 5, 10), { color: hsv(hue, 0.6, 1), fill: stroke ? 1 : 0, alpha: 0.95, pulse: pulse > 0 ? 1 - pulse : 0 });
      },
      reset() {
        endStroke(null);
        if (used && !clearing) clearing = now();
      },
      onClip() {},
      dispose() {},
    };
    return inst;
  },
};
