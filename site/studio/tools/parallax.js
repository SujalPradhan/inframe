// Look Around — the flat clip becomes a 2.5D window. Move your hand (or mouse) and the virtual camera
// moves with it: near things slide against far things using the clip's depth, so you can peek around
// people and corners. Pinch and push/pull (or scroll) to dolly in and out. Let go and it springs home.
//
// Rendering is one screen-space pass (plus a prep pass, only when the video frame changes): for every
// output pixel we march the camera ray through the depth "height field" from near to far
// (parallax-occlusion style), then bisect the crossing so the hit is sub-step exact (no stair-stepped
// silhouettes), so near surfaces correctly occlude far ones. The prep is full res and half-float: the
// 8-bit depth is smoothed into 16 bits so gentle slopes do not terrace, and every lookup in the march
// uses an explicit LOD (implicit derivatives in a divergent loop are undefined on real GPUs). Where the march hits a depth cliff the source gets stretched; we
// detect that from the screen-space Jacobian of the lookup and fill those disocclusions from the clean
// plate (engine.tex.plate), sampled through a "background depth" (near objects eroded away).
import { brushRadius } from '../engine/brush.js';

const PREP_W = 960, PREP_H = 540;

// r = smoothed depth (16-bit, so the 8-bit source's terraces become ramps), g = background depth (near
// objects eroded: min over a wide ring), mipmapped
const PREP_FS = `
uniform sampler2D uDepth;
uniform vec2 uTexel;          // full-res texel
void main() {
  vec2 t = uTexel;
  // bilinear taps between texels: a ~3x3 tent, enough to turn 8-bit steps into slopes without rounding cliffs
  float d = (texture(uDepth, vUv + t * vec2(-0.5, -0.5)).r + texture(uDepth, vUv + t * vec2(0.5, -0.5)).r +
             texture(uDepth, vUv + t * vec2(-0.5, 0.5)).r + texture(uDepth, vUv + t * vec2(0.5, 0.5)).r) * 0.25;
  float g = d;
  for (int i = 0; i < 10; i++) {
    float a = float(i) * 0.6283185 + 0.3;
    vec2 dir = vec2(cos(a), sin(a));
    g = min(g, texture(uDepth, vUv + dir * t * 9.0).r);
    g = min(g, texture(uDepth, vUv + dir.yx * vec2(1.0, -1.0) * t * 20.0).r);
    g = min(g, texture(uDepth, vUv + dir * t * 34.0).r);
  }
  outColor = vec4(d, g, 0.0, 1.0);
}`;

const VIEW_FS = `
#include common
uniform sampler2D uInput;
uniform sampler2D uPlate;
uniform sampler2D uPrep;
uniform vec2 uOff;         // camera offset (GL, height units, already * strength)
uniform float uPivot;      // depth that stays put
uniform float uDolly;      // + = dolly in (near grows faster than far)
uniform float uZoom;       // overscan so no edges show
uniform int uSteps;
uniform float uAspect;
uniform float uEngage;     // 0..1 for the window sheen / vignette
uniform float uFade;
uniform float uTime;

vec2 inv(vec2 q, float z) {
  vec2 a = vec2(uAspect, 1.0);
  float S = uZoom * (1.0 + uDolly * (z - uPivot));
  vec2 pp = ((q - 0.5) * a + uOff * (z - uPivot)) / S;
  return pp / a + 0.5;
}
float D(vec2 p) { return textureLod(uPrep, p, 0.0).r; }

void main() {
  // march from the nearest layer to the farthest: first layer the surface reaches is what we see
  float zPrev = 1.0;
  float hPrev = 1.0 - D(inv(vUv, 1.0));
  float zHit = 1.0;
  if (hPrev > 0.0) {
    float dz = 1.0 / float(uSteps);
    zHit = 0.0;
    float zA = -1.0, zB = 0.0;
    for (int i = 1; i <= 64; i++) {
      if (i > uSteps) break;
      float z = 1.0 - float(i) * dz;
      float h = z - D(inv(vUv, z));
      if (h <= 0.0) { zA = zPrev; zB = z; break; }
      zPrev = z; hPrev = h;
    }
    if (zA >= 0.0) {
      // binary search of the crossing inside the step (above: zA, below: zB), then a final secant
      for (int k = 0; k < 6; k++) {
        float zm = 0.5 * (zA + zB);
        if (zm - D(inv(vUv, zm)) > 0.0) zA = zm; else zB = zm;
      }
      float ha = zA - D(inv(vUv, zA)), hb = zB - D(inv(vUv, zB));
      zHit = mix(zA, zB, clamp(ha / max(ha - hb, 1e-6), 0.0, 1.0));
    }
  }
  vec2 p = inv(vUv, zHit);
  vec3 col = textureLod(uInput, clamp(p, 0.0, 1.0), 0.0).rgb;

  // disocclusion: analytic area ratio of the forward map q(p) = p*S(D) - off*(D - pivot) at the hit.
  // Ratio >> 1 means one source pixel is smeared over many output pixels (a depth cliff opening up).
  vec2 a = vec2(uAspect, 1.0);
  // gradients from mip 1 (2x2 averaged): one noisy depth texel on a thin trunk no longer flips the hole test
  vec2 e = vec2(3.0 / 960.0, 3.0 / 540.0);
  float gx1 = textureLod(uPrep, p + vec2(e.x, 0.0), 1.0).r, gx0 = textureLod(uPrep, p - vec2(e.x, 0.0), 1.0).r;
  float gy1 = textureLod(uPrep, p + vec2(0.0, e.y), 1.0).r, gy0 = textureLod(uPrep, p - vec2(0.0, e.y), 1.0).r;
  vec2 g = vec2(gx1 - gx0, gy1 - gy0) / (2.0 * e * a);
  float S = uZoom * (1.0 + uDolly * (zHit - uPivot));
  vec2 pp = (p - 0.5) * a;
  float ratio = 1.0 + dot(pp * uZoom * uDolly - uOff, g) / S;
  // edge-stretch detector: a steep depth cliff under the hit that the camera shift is opening up also counts,
  // even when the analytic ratio is only mildly > 1 (the thin smeared fringes next to people)
  float cliff = max(abs(gx1 - gx0), abs(gy1 - gy0));
  float hole = max(smoothstep(1.15, 2.1, ratio), smoothstep(0.035, 0.11, cliff) * smoothstep(1.02, 1.4, ratio));
  hole = hole * hole * (3.0 - 2.0 * hole);
  if (hole > 0.001) {
    // background depth (near things eroded), fixed-point solve for where the far surface lands
    float zb = textureLod(uPrep, vUv, 2.0).g;
    vec2 pb = vUv;
    for (int k = 0; k < 3; k++) { pb = inv(vUv, zb); zb = textureLod(uPrep, clamp(pb, 0.0, 1.0), 2.0).g; }
    pb = clamp(inv(vUv, zb), 0.0, 1.0);
    // if the live frame shows background there, use it (exact match); otherwise the clean plate
    float occ = smoothstep(0.05, 0.14, textureLod(uPrep, pb, 1.0).r - zb);
    vec3 fill = mix(textureLod(uInput, pb, 0.0).rgb, textureLod(uPlate, pb, 0.0).rgb, occ);
    col = mix(col, fill, hole);
  }

  // depth of field + atmospheric haze sell the 3D: things away from the pivot soften a touch, the far gets a faint veil
  float dofK = uEngage * smoothstep(0.12, 0.55, abs(zHit - uPivot)) * clamp(length(uOff) * 22.0 + abs(uDolly) * 2.0, 0.0, 1.0);
  if (dofK > 0.01) {
    vec2 rr = vec2(1.0 / uAspect, 1.0) * (0.0016 + 0.0034 * dofK);
    vec3 b = vec3(0.0);
    for (int i = 0; i < 6; i++) {
      float a = float(i) * 1.0471976 + 0.5;
      b += texture(uInput, clamp(p + vec2(cos(a), sin(a)) * rr, 0.0, 1.0)).rgb;
    }
    col = mix(col, b / 6.0, dofK * 0.8 * (1.0 - hole));
  }
  float farK = uEngage * smoothstep(uPivot, 0.0, zHit) * clamp(length(uOff) * 22.0, 0.0, 1.0);
  col = mix(col, col * 0.92 + vec3(0.07, 0.08, 0.1), farK * 0.45);

  // window glass: faint sheen that drifts against the camera, soft vignette while engaged
  vec2 c = (vUv - 0.5) * vec2(uAspect, 1.0);
  float band = dot(c, normalize(vec2(0.8, 1.0))) + dot(uOff, vec2(1.6, 1.2)) * 2.0;
  float sheen = smoothstep(0.16, 0.0, abs(band - 0.15)) * 0.045 + smoothstep(0.05, 0.0, abs(band - 0.33)) * 0.03;
  float vig = smoothstep(0.55, 1.05, length(c * vec2(0.9, 1.25)));
  col = col * (1.0 - 0.22 * vig * uEngage) + vec3(0.85, 0.95, 1.0) * sheen * uEngage;
  vec3 live = texture(uInput, vUv).rgb;
  outColor = vec4(mix(live, col, uFade), 1.0);
}`;

// overlay: a small gimbal around the cursor; the dot shows where the camera is looking from,
// the outer arc shows the dolly while you hold the pinch
const CURSOR_FS = `
uniform vec2 uP;          // GL uv
uniform vec2 uDot;        // camera offset in px (screen)
uniform float uR;         // ring radius in screen px
uniform float uDolly;     // -1..1
uniform float uHold;      // 0..1 pinch held
uniform float uAlpha;
uniform vec2 uResolution;
void main() {
  vec2 px = vUv * uResolution, c = uP * uResolution;
  vec2 d = px - c;
  float r = length(d);
  float ring = smoothstep(1.6, 0.2, abs(r - uR)) * 0.75;
  float halo = smoothstep(7.0, 0.0, abs(r - uR)) * 0.18;
  // crosshair ticks
  float ticks = 0.0;
  vec2 ad = abs(d);
  ticks += step(ad.y, 0.8) * step(uR + 3.0, ad.x) * step(ad.x, uR + 8.0);
  ticks += step(ad.x, 0.8) * step(uR + 3.0, ad.y) * step(ad.y, uR + 8.0);
  float dotv = smoothstep(5.0, 3.0, length(px - c - uDot));
  float line = smoothstep(1.2, 0.0, abs(dot(d, normalize(vec2(-uDot.y, uDot.x) + 1e-5)))) * step(dot(d, uDot), dot(uDot, uDot)) * step(0.0, dot(d, uDot)) * 0.45;
  float dr = uR * (1.0 + 0.6 * uDolly) + 10.0;
  float dolly = smoothstep(1.8, 0.0, abs(r - dr)) * uHold * 0.85;
  float a = max(max(ring, halo), max(max(dotv, line), max(ticks * 0.6, dolly)));
  vec3 col = mix(vec3(0.75, 0.92, 1.0), vec3(1.0), dotv);
  outColor = vec4(col, a * uAlpha);
}`;

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7.5 12 3l8 4.5v9L12 21l-8-4.5z"/><path d="M4 7.5 12 12l8-4.5M12 12v9"/><circle cx="12" cy="12" r="0.6" fill="currentColor"/></svg>';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export default {
  id: 'parallax',
  name: 'Look Around',
  icon: ICON,
  tagline: 'Peek around inside',
  hints: [
    { gesture: 'point', text: 'Move hand to look', mouse: 'Move mouse to look' },
    { gesture: 'pinch-drag', text: 'Pinch and push to dolly', mouse: 'Scroll to dolly' },
    { gesture: 'palm', text: 'Hold palm to recentre', mouse: 'Press Z to recentre' },
  ],
  create(engine, ctx) {
    const params = [
      { id: 'depth', label: 'Depth', min: 0, max: 100, step: 1, value: 80 },
      { id: 'pivot', label: 'Pivot', min: 0, max: 100, step: 1, value: 45 },
      { id: 'idle', label: 'Idle drift', min: 0, max: 100, step: 1, value: 45 },
    ];
    const P = (id) => params.find((p) => p.id === id).value;
    let prep = null, prepFid = -1;
    const now = () => performance.now() / 1000;

    // camera state (springs)
    const cam = { x: 0, y: 0, vx: 0, vy: 0, d: 0, vd: 0, e: 0 };
    let tgt = { x: 0, y: 0, d: 0 };
    let active = false, grab = null, wheelDolly = 0, lastInput = -1e9, parked = null, pulse = 0;
    let idleT = 0;

    function ensure() {
      if (prep) return;
      prep = ctx.target(PREP_W, PREP_H, { format: 'rgba16f', mipmap: true });
    }

    function handOffset(h) {
      // hand position -> camera offset in -1..1 (a little beyond the frame still counts)
      return [clamp((h.x - 0.5) * 2.2, -1.25, 1.25), clamp((h.y - 0.5) * 2.2, -1.25, 1.25)];
    }

    function updateTargets(t, dt) {
      const h = engine.input.primary;
      const present = active && h && h.present;
      if (present) {
        if (parked) {
          // after a palm-hold the camera stays home until the hand clearly moves
          if (Math.hypot(h.x - parked.x, h.y - parked.y) > 0.08) parked = null;
        }
        if (!parked) {
          const [ox, oy] = handOffset(h);
          tgt.x = ox; tgt.y = oy;
          lastInput = t;
        } else { tgt.x = 0; tgt.y = 0; }
        if (grab) {
          if (grab.source === 'hand') tgt.d = clamp(grab.d0 + (h.z - grab.z0) * 3.2, -0.45, 1.0);
          else tgt.d = clamp(grab.d0 + wheelDolly - grab.w0, -0.45, 1.0);
        } else tgt.d = h.source === 'mouse' ? wheelDolly : 0;
      } else {
        // nobody driving: home, then (while this tool is active) a slow drift that shows the depth
        const idle = active ? P('idle') / 100 : 0;
        const k = clamp((t - lastInput - 1.2) / 1.5, 0, 1) * idle;
        idleT += dt * k;
        tgt.x = Math.sin(idleT * 0.9) * 0.55 * k;
        tgt.y = Math.sin(idleT * 0.63 + 1.1) * 0.28 * k;
        tgt.d = grab ? tgt.d : 0;
        if (!h || !h.present) wheelDolly *= Math.exp(-dt * 1.5);
      }
    }

    function spring(dt) {
      const k = 70, c = 2 * Math.sqrt(k) * 0.82; // a touch under-damped: gentle overshoot on release
      const steps = Math.ceil(dt / (1 / 120));
      const h = dt / steps;
      for (let i = 0; i < steps; i++) {
        cam.vx += ((tgt.x - cam.x) * k - cam.vx * c) * h; cam.x += cam.vx * h;
        cam.vy += ((tgt.y - cam.y) * k - cam.vy * c) * h; cam.y += cam.vy * h;
        cam.vd += ((tgt.d - cam.d) * k * 0.7 - cam.vd * c * 0.85) * h; cam.d += cam.vd * h;
      }
      const moving = Math.abs(cam.x) + Math.abs(cam.y) + Math.abs(cam.d) > 0.002;
      cam.e += ((active || moving ? 1 : 0) - cam.e) * (1 - Math.exp(-dt * 4));
    }

    const isHome = () => Math.abs(cam.x) + Math.abs(cam.y) + Math.abs(cam.d) + Math.abs(cam.vx) + Math.abs(cam.vy) + Math.abs(cam.vd) < 0.003;

    const inst = {
      params,
      setParam(id, v) { const p = params.find((x) => x.id === id); if (p) p.value = v; },
      activate() { active = true; ensure(); lastInput = now(); },
      deactivate() { active = false; grab = null; parked = null; },
      onPointer(ev) {
        if (ev.type === 'down') {
          grab = { source: ev.source, z0: ev.z, d0: cam.d, w0: wheelDolly };
          parked = null; pulse = 1;
        } else if (ev.type === 'up') {
          grab = null; // dolly springs home (mouse keeps its wheel dolly)
        }
      },
      onGesture(ev) {
        if (ev.type === 'palm-hold') {
          parked = { x: ev.x, y: ev.y }; grab = null; wheelDolly = 0; pulse = 1;
        } else if (ev.type === 'wheel') {
          wheelDolly = clamp(wheelDolly - ev.delta * 0.08, -0.45, 1.0);
          lastInput = now();
        } else if (ev.type === 'twohand-move') {
          tgt.d = clamp((ev.scale - 1) * 0.8, -0.45, 1.0);
        }
      },
      isActiveLayer() { return active || !isHome(); },
      render(c) {
        ensure();
        const t = now(), dt = c.dt;
        updateTargets(t, dt);
        spring(dt);
        if (isHome() && cam.e < 0.01) { c.copy(c.input, c.output); return; }
        if (prepFid !== engine.frameId) {   // depth only changes with the video frame
          prepFid = engine.frameId;
          c.draw(c.program(PREP_FS), { uDepth: engine.tex.depth, uTexel: [1 / c.size.w, 1 / c.size.h] }, prep);
          prep.mips();
        }
        const amt = 0.085 * (P('depth') / 60) * 1.12;
        const off = [cam.x * amt, -cam.y * amt];
        const pivot = clamp(P('pivot') / 100, 0, 1);
        const dolly = cam.d * 0.6;
        // overscan so the frame edges never show: worst-case shift at the edges, both depth extremes
        const shift = Math.hypot(off[0], off[1]) * Math.max(pivot, 1 - pivot);
        // dolly in shrinks what is behind the pivot, dolly out shrinks what is in front of it
        const zoomD = 1 / Math.max(0.35, 1 - (dolly > 0 ? dolly * pivot : -dolly * (1 - pivot)));
        const zoom = (1 + shift * 2.1 + 0.004) * zoomD;
        const shiftPx = (Math.hypot(off[0], off[1]) + Math.abs(dolly) * 0.9) * 540;
        const low = engine.quality === 'low';   // the bisection makes the hit exact, so the linear march can be coarse
        const steps = clamp(Math.ceil(shiftPx / (low ? 3.0 : 2.0)), low ? 4 : 6, low ? 24 : 40);
        c.draw(c.program(VIEW_FS), {
          uInput: c.input, uPrep: prep.tex, uOff: off, uPivot: pivot, uDolly: dolly, uZoom: zoom,
          uSteps: steps, uAspect: c.size.w / c.size.h, uEngage: cam.e, uFade: 1,
        });
      },
      overlay(c) {
        const h = engine.input.primary;
        if (!h || !h.present) return;
        pulse = Math.max(0, pulse - c.dt * 2.5);
        const k = c.output.w / c.size.w; // screen px per video px
        const r = (grab ? 20 : 16) * k * (h.source === 'hand' ? brushRadius({ source: 'hand', z: h.z }, 2) : 1);
        c.draw(c.program(CURSOR_FS), {
          uP: [h.x, 1 - h.y], uDot: [cam.x * r * 0.9, -cam.y * r * 0.9], uR: r * (1 + pulse * 0.4),
          uDolly: clamp(cam.d, -1, 1), uHold: grab ? 1 : clamp(Math.abs(cam.d) * 3, 0, 1) * 0.5,
          uAlpha: parked ? 0.45 : 0.9,
        }, c.output, { blend: 'alpha' });
      },
      reset() { grab = null; wheelDolly = 0; parked = active ? { x: engine.input.primary?.x ?? 0.5, y: engine.input.primary?.y ?? 0.5 } : null; lastInput = now(); },
      onClip() { lastInput = now(); prepFid = -1; },
      dispose() {},
    };
    return inst;
  },
};
