// Depth X-ray — your hand height scans through the depth of the scene (top of the frame = far, bottom =
// near). Pixels inside the slab keep their colour and glow at the slab's edges; everything else drops to a
// dark cyan scan with animated topographic contour lines. Pinch locks the slab (a colour splash ripples out
// from your fingers); lock up to four. Two hands spread = thicker slab. Open palm held = clear the locks.

const COMPOSITE_FS = `
#include common
uniform sampler2D uInput, uDepth;
uniform float uTime, uFade, uAspect;
uniform vec4 uLive;          // centre, half thickness, strength, _
uniform vec4 uLock[4];       // centre, half thickness, strength, birth time
uniform vec2 uLockP[4];      // splash origin (GL uv)
uniform float uOutside;      // how strongly the outside goes dark/mono (0..1)

float FW;   // screen-space depth gradient: keeps edge glow a constant number of pixels wide
float slabIn(float c, float h, float d) { float w = FW * 0.8 + 0.004; return 1.0 - smoothstep(h - w, h + w, abs(d - c)); }
float slabEdge(float c, float h, float d) { float x = (abs(d - c) - h) / (FW * 2.2 + 0.003); return exp(-x * x); }

void main() {
  vec3 col = texture(uInput, vUv).rgb;
  vec2 px = 1.0 / vec2(960.0, 540.0);
  // edge-aware smoothed depth: bilateral over two rings. d = light smoothing (drives the slab),
  // dC = heavy smoothing (drives the contour lines), rough = high-frequency depth noise around the pixel
  float d0 = texture(uDepth, vUv).r;
  float d = d0, ws = 1.0, dC = d0, wc = 1.0, rough = 0.0, busy = 0.0;
  float l0 = luma(col);
  for (int i = 0; i < 12; i++) {
    float a = float(i) * 0.5235988 + 0.2;
    vec2 dir = vec2(cos(a), sin(a));
    float x1 = texture(uDepth, vUv + dir * px * 3.2).r;
    float x2 = texture(uDepth, vUv + dir * px * 9.0).r;
    float x3 = texture(uDepth, vUv + dir * px * 17.0).r;
    float w1 = exp(-pow((x1 - d0) / 0.07, 2.0));
    float w2 = exp(-pow((x2 - d0) / 0.09, 2.0));
    float w3 = exp(-pow((x3 - d0) / 0.09, 2.0)) * 0.8;
    float x4 = texture(uDepth, vUv + dir * px * 30.0).r;
    float x5 = texture(uDepth, vUv + dir * px * 48.0).r;
    float w4 = exp(-pow((x4 - d0) / 0.08, 2.0)) * 0.7;
    float w5 = exp(-pow((x5 - d0) / 0.08, 2.0)) * 0.6;
    d += x1 * w1; ws += w1;
    dC += x1 * w1 + x2 * w2 + x3 * w3 + x4 * w4 + x5 * w5; wc += w1 + w2 + w3 + w4 + w5;
    rough += abs(x1 - x2) + abs(x2 - x3) * 0.6;
    busy += abs(luma(texture(uInput, vUv + dir * px * 2.5).rgb) - l0) + abs(luma(texture(uInput, vUv + dir * px * 7.0).rgb) - l0) * 0.5;
  }
  d /= ws; dC /= wc; rough /= 12.0;
  busy /= 12.0;
  float calm = (1.0 - smoothstep(0.022, 0.07, rough)) * (1.0 - 0.9 * smoothstep(0.09, 0.17, busy));   // noisy depth or fine texture (foliage, branches): no contours there
  FW = min(fwidth(d), 0.05);
  float inside = 0.0, edge = 0.0;
  inside = slabIn(uLive.x, uLive.y, d) * uLive.z;
  edge = slabEdge(uLive.x, uLive.y, d) * uLive.z;
  float ripple = 0.0;
  for (int i = 0; i < 4; i++) {
    float st = uLock[i].z;
    if (st < 0.001) continue;
    float age = uTime - uLock[i].w;
    float r = age * 1.5;                                     // splash radius (in widths of the frame)
    float dist = length((vUv - uLockP[i]) * vec2(uAspect, 1.0)) / uAspect;
    float reveal = 1.0 - smoothstep(r - 0.04, r + 0.02, dist);
    float ring = exp(-pow((dist - r) / 0.025, 2.0)) * (1.0 - smoothstep(0.0, 1.4, age));
    float si = slabIn(uLock[i].x, uLock[i].y, d);
    inside = max(inside, si * reveal * st);
    edge = max(edge, slabEdge(uLock[i].x, uLock[i].y, d) * reveal * st * 0.75);
    ripple = max(ripple, ring * si * 0.0 + ring * 0.6 * st);
  }

  // x-ray look for everything outside
  float l = luma(col);
  vec3 cyan = vec3(0.30, 0.86, 1.0);
  vec3 xr = vec3(l) * vec3(0.30, 0.42, 0.50) + cyan * 0.025;
  float x = dC * 18.0 - uTime * 0.3;                       // fewer, calmer contour lines
  float fw = max(fwidth(x), 1e-3);
  float fl = abs(fract(x - 0.5) - 0.5);
  float line = smoothstep(fw * 1.3, 0.0, fl) * (1.0 - smoothstep(0.25, 0.7, fw)) * calm;
  float x5 = dC * 18.0 / 5.0 - uTime * 0.06;
  float fw5 = max(fwidth(x5), 1e-3);
  float major = smoothstep(fw5 * 1.5, 0.0, abs(fract(x5 - 0.5) - 0.5)) * (1.0 - smoothstep(0.1, 0.25, fw5)) * calm;
  float sweepD = fract(uTime * 0.16);                       // scanning sweep: near -> far
  sweepD = 1.0 - sweepD;
  float sw = exp(-pow((d - sweepD) / 0.035, 2.0));
  float scan = 0.5 + 0.5 * sin(vUv.y * 540.0 * 3.14159);   // faint scanlines
  xr *= 0.9 + 0.1 * scan;
  xr += cyan * line * (0.20 + 0.9 * sw) + vec3(0.8, 1.0, 1.0) * major * 0.32 + cyan * sw * 0.07;
  float vig = 1.0 - 0.45 * smoothstep(0.3, 1.0, length((vUv - 0.5) * vec2(1.25, 1.0)));
  xr *= vig;

  vec3 amber = vec3(1.0, 0.72, 0.28);
  vec3 outc = mix(xr, col, inside);
  // glow where the slab begins/ends: on both sides, hotter on the colour side
  outc += amber * edge * (0.55 + 0.2 * sin(uTime * 6.0)) * (0.35 + 0.65 * inside);
  outc += vec3(1.0, 0.9, 0.7) * ripple * (0.35 + 0.65 * inside);
  outc = mix(outc, outc + (col - outc) * 0.0, 0.0);
  outc = mix(col, outc, uOutside);
  outColor = vec4(mix(col, outc, uFade), 1.0);
}`;

const OVERLAY_FS = `
#include common
uniform vec2 uResolution;
uniform vec2 uP;              // pointer (GL uv)
uniform float uCy;            // slab centre, GL y
uniform float uBand;          // half band height in GL y
uniform float uLiveA, uDown, uPulse, uTime, uFade;
uniform vec2 uLockY[4];       // y range of locked slabs (GL y)
uniform float uLockA[4];
void main() {
  vec2 px = vUv * uResolution;
  vec4 acc = vec4(0.0);
  vec3 amber = vec3(1.0, 0.76, 0.34);
  // live band across the frame, with crisp dashed edges
  float yc = uCy * uResolution.y, hb = uBand * uResolution.y;
  float dy = abs(px.y - yc);
  float dash = step(0.5, fract(px.x / 14.0 - uTime * 0.8));
  float edgeL = smoothstep(1.4, 0.0, abs(dy - hb)) * mix(0.35, 0.8, dash);
  float fillB = step(dy, hb) * 0.045;
  float mid = smoothstep(1.2, 0.0, dy) * 0.22;
  float fadeX = 1.0 - 0.6 * abs(vUv.x - 0.5) * 2.0;
  float a = (edgeL + fillB + mid) * uLiveA * (0.5 + 0.5 * fadeX);
  acc = vec4(amber, a);
  // pointer reticle
  float dp = length(px - uP * uResolution);
  float r0 = 13.0 + 3.0 * uDown;
  float ring = smoothstep(1.6, 0.0, abs(dp - r0)) * 0.9;
  float ping = smoothstep(2.0, 0.0, abs(dp - (r0 + (1.0 - uPulse) * 60.0))) * uPulse;
  float dot0 = 1.0 - smoothstep(1.5, 2.8, dp);
  float fill = (1.0 - smoothstep(r0 - 1.0, r0, dp)) * uDown * 0.25;
  float ra = max(max(ring, dot0), max(ping * 0.9, fill)) * uLiveA;
  acc = vec4(mix(acc.rgb, vec3(1.0, 0.92, 0.75), step(acc.a, ra)), max(acc.a, ra));
  // depth gauge on the right edge
  float gx = uResolution.x - 20.0;
  float gy0 = 0.08 * uResolution.y, gy1 = 0.92 * uResolution.y;
  if (px.y > gy0 - 4.0 && px.y < gy1 + 4.0) {
    float track = smoothstep(1.0, 0.0, abs(px.x - gx)) * 0.3;
    float tick = step(abs(fract((px.y - gy0) / (gy1 - gy0) * 10.0 + 0.5) - 0.5), 0.012) * step(abs(px.x - gx), 5.0) * 0.35;
    float band = step(abs(px.x - gx), 3.5) * step(abs(px.y - yc), hb + 1.0) * 0.95 * uLiveA;
    float lk = 0.0;
    for (int i = 0; i < 4; i++) {
      float y0 = uLockY[i].x * uResolution.y, y1 = uLockY[i].y * uResolution.y;
      lk = max(lk, step(abs(px.x - gx - 8.0), 2.0) * step(px.y, max(y0, y1)) * step(min(y0, y1), px.y) * uLockA[i] * 0.9);
    }
    float ga = max(max(track, tick), max(band, lk));
    vec3 gc = mix(vec3(1.0), amber, step(max(track, tick), band));
    acc = vec4(mix(acc.rgb, gc, step(acc.a, ga)), max(acc.a, ga));
  }
  outColor = vec4(acc.rgb, acc.a * uFade);
}`;

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.500 12 4l9 4.500-9 4.500z"/><path d="M3 12.500l9 4.500 9-4.500" opacity=".75"/><path d="M3 16.500l9 4.500 9-4.500" opacity=".5"/></svg>';

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const toDepth = (y) => clamp((y - 0.08) / 0.84, 0, 1);       // top = far (0), bottom = near (1)
const toY = (d) => 0.08 + 0.84 * d;                           // video y (top-left origin)

export default {
  id: 'slice',
  name: 'Depth X-ray',
  icon: ICON,
  tagline: 'Scan the scene by depth',
  hints: [
    { gesture: 'point', text: 'Move hand up and down', mouse: 'Move mouse up and down' },
    { gesture: 'pinch-drag', text: 'Pinch to lock colour', mouse: 'Click to lock colour' },
    { gesture: 'two-hand', text: 'Spread hands to thicken', mouse: 'Scroll to thicken' },
    { gesture: 'palm', text: 'Hold palm to unlock', mouse: 'Press Z to unlock' },
  ],
  create(engine, ctx) {
    const params = [{ id: 'thickness', label: 'Thickness', min: 0.03, max: 0.7, step: 0.005, value: 0.16 }];
    const P = () => params[0].value;
    const setThick = (v) => { params[0].value = clamp(v, params[0].min, params[0].max); };

    const NL = 4;
    const locks = [];                         // {c, h, born, p:[u,v], s}
    let live = 0, liveTarget = 0, outside = 0;
    let cDepth = 0.5, cTarget = 0.5, thick = P();
    let down = false, pulse = 0, startThick = P(), px = 0.5, py = 0.5, present = false;
    let fade = 1, clearing = false, t = 0, idleT = 0;

    const inst = {
      params,
      setParam(id, v) { if (id === 'thickness') setThick(v); },
      activate() { liveTarget = 1; },
      deactivate() { liveTarget = 0; down = false; },
      onPointer(ev) {
        if (ev.type === 'down') {
          if (clearing) { locks.length = 0; clearing = false; fade = 1; }
          down = true; pulse = 1;
          if (locks.length >= NL) locks.shift();
          locks.push({ c: cDepth, h: thick / 2, born: t, p: [ev.x, 1 - ev.y], s: 1 });
        } else if (ev.type === 'up') down = false;
      },
      onGesture(ev) {
        if (ev.type === 'palm-hold') inst.reset();
        else if (ev.type === 'wheel') setThick(P() * Math.pow(1.12, -ev.delta));
        else if (ev.type === 'twohand-start') startThick = P();
        else if (ev.type === 'twohand-move') setThick(startThick * ev.scale);
      },
      isActiveLayer() { return liveTarget > 0 || live > 0.01 || locks.length > 0; },
      render(c) {
        const dt = Math.min(c.dt || 0.016, 0.1);
        t += dt;
        live += (liveTarget - live) * (1 - Math.exp(-dt * 7));
        outside += ((liveTarget > 0 || locks.length ? 1 : 0) - outside) * (1 - Math.exp(-dt * 6));
        if (clearing) {
          fade -= dt * 2.2;
          if (fade <= 0) { locks.length = 0; clearing = false; fade = 1; }
        }
        const p = engine.input.primary;
        present = !!(p && p.present);
        if (present) {
          px = p.x; py = p.y;
          cTarget = toDepth(py);
          idleT = 0;
        } else {
          idleT += dt;
          if (idleT > 0.8) cTarget = 0.5 + 0.4 * Math.sin(t * 0.55);   // idle: scan by itself
        }
        cDepth += (cTarget - cDepth) * (1 - Math.exp(-dt * 14));
        thick += (P() - thick) * (1 - Math.exp(-dt * 12));
        pulse = Math.max(0, pulse - dt * 2.0);

        const u = {
          uInput: c.input, uDepth: engine.tex.depth, uTime: t, uFade: 1, uAspect: c.aspect,
          uLive: [cDepth, thick / 2, live, 0], uOutside: clamp(outside, 0, 1),
        };
        const lk = [], lp = [];
        for (let i = 0; i < NL; i++) {
          const l = locks[i];
          if (l) { lk.push(l.c, l.h, l.s * (clearing ? Math.max(0, fade) : 1), l.born); lp.push(l.p[0], l.p[1]); }
          else { lk.push(0, 0, 0, 0); lp.push(0, 0); }
        }
        u.uLock = new Float32Array(lk); u.uLockP = new Float32Array(lp);
        u.uFade = 1;
        c.draw(c.program(COMPOSITE_FS), u);
      },
      overlay(c) {
        const lockY = [], lockA = [];
        for (let i = 0; i < NL; i++) {
          const l = locks[i];
          if (l) { lockY.push(1 - toY(clamp(l.c - l.h, 0, 1)), 1 - toY(clamp(l.c + l.h, 0, 1))); lockA.push(clearing ? Math.max(0, fade) : 1); }
          else { lockY.push(0, 0); lockA.push(0); }
        }
        c.draw(c.program(OVERLAY_FS), {
          uP: [px, 1 - py], uCy: 1 - toY(cDepth), uBand: 0.84 * (thick / 2), uLiveA: present || engine.input.primary?.source === 'mouse' ? Math.min(1, live * 1.2) : live * 0.7,
          uDown: down ? 1 : 0, uPulse: pulse, uTime: t, uFade: 1,
          uLockY: new Float32Array(lockY), uLockA: new Float32Array(lockA),
        }, c.output, { blend: 'alpha' });
      },
      reset() { if (locks.length && !clearing) { clearing = true; fade = 1; } down = false; },
      dispose() {},
    };
    return inst;
  },
};
