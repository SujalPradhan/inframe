// Freeze — the Time Brush. Pinch and paint: the painted area stops at the moment you started the
// stroke. Every stroke keeps its own moment (4 live slots; older strokes are baked into one layer).
// Frozen regions are world-locked when the clip has camera tracking, and get a short icy shimmer
// along their edges so you can see what you froze.
import { createPaintMask, drawBrushCursor, brushRadius } from '../engine/brush.js';

const SLOTS = 4;
const GLOW_S = 1.1;      // edge glow fade time
const CLEAR_S = 0.45;    // fade-out on clear

const COMPOSITE_FS = `
#include common
uniform sampler2D uInput;
uniform sampler2D uMask;            // rgba: one channel per slot
uniform sampler2D uSnap0, uSnap1, uSnap2, uSnap3;
uniform mat3 uM0, uM1, uM2, uM3;    // current uv -> slot uv
uniform vec4 uOrder;                // composite order rank per slot (0 oldest), -1 = empty
uniform vec4 uGlow;                 // 0..1 edge glow per slot
uniform sampler2D uBaked;           // rgb frozen colour, a coverage
uniform mat3 uMB;
uniform float uHasBaked;
uniform float uFade;                // global 1 -> 0 while clearing
uniform float uTime;
uniform float uCue;                 // 0..1: freeze tool is active -> show what is frozen
uniform sampler2D uPlate;
uniform vec2 uVid;
uniform sampler2D uHands;
uniform float uLive;
uniform sampler2D uFrameSnap;       // whole-frame freeze snapshot (camera mode)
uniform float uFrameMix;            // 0..1 whole-frame freeze amount

float chan(vec4 v, int i) { return i == 0 ? v.r : i == 1 ? v.g : i == 2 ? v.b : v.a; }

vec4 slot(int i, out float glow, out float line) {
  mat3 M = i == 0 ? uM0 : i == 1 ? uM1 : i == 2 ? uM2 : uM3;
  vec2 uv = xform(M, vUv);
  float ok = inside01(uv);
  float raw = chan(texture(uMask, uv), i) * ok;
  float rawBase = raw;
  vec3 c = i == 0 ? texture(uSnap0, uv).rgb : i == 1 ? texture(uSnap1, uv).rgb : i == 2 ? texture(uSnap2, uv).rgb : texture(uSnap3, uv).rgb;
  // A mover (pedestrian) that straddles the rim would show twice: the frozen half inside and the
  // live half outside. Grow the region over frozen-snapshot pixels that differ from the clean plate
  // and sit right next to the region, so the whole figure is frozen together.
  if (raw < 0.98 && uLive < 0.5) {   // clip mode only: in camera mode the person always differs from the plate
    float dil = 0.0;
    for (int a = 0; a < 8; a++) {
      float an = float(a) * 0.7853982;
      vec2 d = vec2(cos(an), sin(an)) / uVid;
      dil = max(dil, chan(texture(uMask, uv + d * 9.0), i) * 0.98);
      dil = max(dil, chan(texture(uMask, uv + d * 20.0), i) * 0.9);
      dil = max(dil, chan(texture(uMask, uv + d * 34.0), i) * 0.8);
    }
    if (dil > 0.2) {
      vec3 sa = vec3(0.0), pa = vec3(0.0);
      for (int k = 0; k < 5; k++) {
        vec2 o = (k == 0 ? vec2(0.0) : k == 1 ? vec2(3.0, 0.0) : k == 2 ? vec2(-3.0, 0.0) : k == 3 ? vec2(0.0, 3.0) : vec2(0.0, -3.0)) / uVid;
        sa += (i == 0 ? texture(uSnap0, uv + o).rgb : i == 1 ? texture(uSnap1, uv + o).rgb : i == 2 ? texture(uSnap2, uv + o).rgb : texture(uSnap3, uv + o).rgb);
        pa += texture(uPlate, vUv + o).rgb;
      }
      float mv = smoothstep(0.08, 0.2, length(sa - pa) * 0.2);
      raw = max(raw, smoothstep(0.2, 0.8, dil) * mv * 0.95 * ok);
    }
  }
  float m = smoothstep(0.0, 0.8, raw);          // solid interior (no seams between passes), very soft rim
  float g = i == 0 ? uGlow.x : i == 1 ? uGlow.y : i == 2 ? uGlow.z : uGlow.w;
  // edge band of the soft mask
  float edge = smoothstep(0.01, 0.2, raw) * (1.0 - smoothstep(0.25, 0.55, raw));
  glow = edge * g;
  // thin constant-width contour at the 0.5 level, for the lasting "this is frozen" cue
  float fw = max(fwidth(rawBase), 1e-4);
  float mn = 1.0;
  for (int a = 0; a < 4; a++) {
    vec2 d = (a == 0 ? vec2(7.0, 0.0) : a == 1 ? vec2(-7.0, 0.0) : a == 2 ? vec2(0.0, 7.0) : vec2(0.0, -7.0)) / uVid;
    mn = min(mn, chan(texture(uMask, uv + d), i));
  }
  // only the outer rim, not the valleys between overlapping strokes
  line = (1.0 - smoothstep(0.0, 1.6 * fw, abs(rawBase - 0.42))) * step(0.04, rawBase) * ok * (1.0 - smoothstep(0.2, 0.45, mn)) * (1.0 - smoothstep(0.15, 0.4, raw - rawBase));
  return vec4(c, m);
}

void main() {
  vec3 live = texture(uInput, vUv).rgb;
  vec3 col = live;
  float cover = 0.0;
  if (uHasBaked > 0.5) {
    vec2 ub = xform(uMB, vUv);
    vec4 b = texture(uBaked, ub) * inside01(ub);
    col = mix(col, b.rgb, b.a);
    cover = b.a;
  }
  float glowSum = 0.0, tint = 0.0, lineSum = 0.0, inside = 0.0;
  float lns[4] = float[4](0.0, 0.0, 0.0, 0.0), cvs[4] = float[4](0.0, 0.0, 0.0, 0.0);
  if (uHasBaked > 0.5) {
    vec2 ub = xform(uMB, vUv);
    float a = texture(uBaked, ub).a * inside01(ub);
    inside = a;
  }
  for (int rank = 0; rank < 4; rank++) {
    for (int i = 0; i < 4; i++) {
      if (int(uOrder[i] + 0.5) != rank || uOrder[i] < -0.5) continue;
      float g, ln;
      vec4 s = slot(i, g, ln);
      lns[i] = ln; cvs[i] = s.a; inside = max(inside, s.a);
      col = mix(col, s.rgb, s.a);
      cover = max(cover, s.a);
      glowSum += g;
      float gi = i == 0 ? uGlow.x : i == 1 ? uGlow.y : i == 2 ? uGlow.z : uGlow.w;
      tint = max(tint, s.a * gi);
    }
  }
  // a stroke's rim that lies inside another stroke is not an outline of the frozen area
  for (int i = 0; i < 4; i++) {
    float other = 0.0;
    for (int j = 0; j < 4; j++) if (j != i) other = max(other, cvs[j]);
    lineSum = max(lineSum, lns[i] * (1.0 - smoothstep(0.35, 0.85, other)));
  }
  if (uHasBaked > 0.5) { vec2 ub = xform(uMB, vUv); float a = texture(uBaked, ub).a * inside01(ub); float fwb = max(fwidth(a), 1e-4); float bl = (1.0 - smoothstep(0.0, 1.6 * fwb, abs(a - 0.42))) * step(0.04, a); float oc = 0.0; for (int j = 0; j < 4; j++) oc = max(oc, cvs[j]); lineSum = max(lineSum, bl * (1.0 - smoothstep(0.35, 0.85, oc))); }
  // frosty tint inside freshly frozen regions, shimmering edge
  vec3 ice = vec3(0.62, 0.86, 1.0);
  float l = luma(col);
  col = mix(col, mix(vec3(l), col, 0.75) * vec3(0.94, 1.0, 1.08), 0.35 * tint);
  float n = vnoise(vUv * vec2(160.0, 90.0) + vec2(uTime * 3.0, -uTime * 2.0));
  float sparkle = smoothstep(0.72, 0.95, vnoise(vUv * vec2(420.0, 236.0) + uTime * 6.0));
  float shimmer = clamp(glowSum, 0.0, 1.0) * (0.55 + 0.45 * n);
  col += ice * shimmer * 0.55 + vec3(1.0) * sparkle * clamp(glowSum, 0.0, 1.0) * 0.6;
  // lasting cue while the Freeze tool is active: a thin, slowly crawling frost line + a cool breath inside
  float crawl = 0.55 + 0.45 * sin(vnoise(vUv * vec2(34.0, 19.0)) * 9.0 - uTime * 1.6);
  float tw = smoothstep(0.55, 0.95, vnoise(vUv * vec2(300.0, 170.0) + uTime * 2.2));
  col = mix(col, col * vec3(0.93, 0.99, 1.07) + vec3(0.0, 0.01, 0.025), 0.5 * uCue * inside);
  col += ice * clamp(lineSum, 0.0, 1.0) * uCue * (0.3 * crawl + 0.25 * tw);
  vec3 res = mix(live, col, uFade);
  // camera mode: the live hand always shows through the frozen paint, so the call sees the hand doing it
  res = mix(res, live, texture(uHands, vUv).r * uLive);
  // whole-frame freeze: everything still, the hand does NOT show through
  res = mix(res, texture(uFrameSnap, vUv).rgb, uFrameMix);
  outColor = vec4(res, 1.0);
}`;

// bake slot i into the baked layer (baked coords), ping-pong
const BAKE_FS = `
#include common
uniform sampler2D uPrev;
uniform sampler2D uMask;
uniform sampler2D uSnap;
uniform vec4 uChan;
uniform mat3 uM;        // baked uv -> slot uv
void main() {
  vec4 p = texture(uPrev, vUv);
  vec2 uv = xform(uM, vUv);
  float m = smoothstep(0.0, 0.6, dot(texture(uMask, uv), uChan) * inside01(uv));
  vec3 c = texture(uSnap, uv).rgb;
  float a = m + p.a * (1.0 - m);
  vec3 rgb = a > 1e-4 ? (c * m + p.rgb * p.a * (1.0 - m)) / a : vec3(0.0);
  outColor = vec4(rgb, a);
}`;

const FRAME_FADE_S = 0.3;   // whole-frame unfreeze crossfade

const BADGE_FS = `
#include common
uniform float uA;
uniform vec2 uVid;
void main() {
  vec2 p = vUv * uVid;
  vec2 q = min(p, uVid - p);                 // distance to the nearest edge
  float edge = 1.0 - smoothstep(2.0, 5.0, min(q.x, q.y));
  vec2 c = vec2(uVid.x - 26.0, uVid.y - 26.0);   // small two-bar pause badge, bottom right
  vec2 d = abs(p - c);
  float bar = step(d.y, 9.0) * step(abs(d.x - 5.0), 2.2);
  float disc = 1.0 - smoothstep(14.0, 16.0, length(p - c));
  vec3 ice = vec3(0.62, 0.86, 1.0);
  float a = (edge * 0.35 + disc * 0.35 + bar * 0.6) * uA;
  outColor = vec4(ice, a);
}`;

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2.5v19M3.8 7.25l16.4 9.5M3.8 16.75l16.4-9.5"/><path d="M9.5 4.5 12 6.8l2.5-2.3M9.5 19.5 12 17.2l2.5 2.3M4.6 10.3l3.2 1-1 3.3M19.4 13.7l-3.2-1 1-3.3"/></svg>';

export default {
  id: 'freeze',
  name: 'Freeze',
  icon: ICON,
  tagline: 'Paint to stop time',
  hints: [
    { gesture: 'pinch-drag', text: 'Pinch and paint to freeze', mouse: 'Drag to paint a freeze' },
    { gesture: 'palm', text: 'Hold palm to thaw', mouse: 'Press Z to thaw' },
  ],
  create(engine, ctx) {
    const W = engine.size.w, H = engine.size.h;
    const params = [{ id: 'size', label: 'Brush', min: 20, max: 260, step: 1, value: 90 }];
    const P = (id) => params.find((p) => p.id === id).value;

    let mask = null, snaps = null, baked = null, bakedFrame = 0, hasBaked = false;
    const slots = Array.from({ length: SLOTS }, (_, i) => ({ i, used: false, frame: 0, rank: -1, born: 0, glowUntil: 0 }));
    let painting = null, clearing = 0, rankCounter = 0, pulse = 0, hover = null, lastRadius = 45;
    let sizeAtTwohand = 90, cue = 0;
    // whole-frame freeze (camera mode "be right back")
    let frameOn = false, framePending = false, frameMix = 0, frameSnap = null;
    const paintActive = () => !!mask && (hasBaked || slots.some((s) => s.used));

    function ensure() {
      if (mask) return;
      mask = createPaintMask(ctx, { scale: 0.5, feather: 0.7 });
      snaps = slots.map(() => ctx.target(W, H, { format: 'rgba8' }));
      baked = [ctx.target(W, H, { format: 'rgba8' }), ctx.target(W, H, { format: 'rgba8' })];
      frameSnap = ctx.target(W, H, { format: 'rgba8' });
    }

    const now = () => performance.now() / 1000;

    function bakeOldest() {
      const live = slots.filter((s) => s.used).sort((a, b) => a.rank - b.rank);
      const s = live[0];
      if (!s) return null;
      if (!hasBaked) { bakedFrame = s.frame; baked[0].clear([0, 0, 0, 0]); }
      ctx.draw(ctx.program(BAKE_FS), {
        uPrev: baked[0].tex, uMask: mask.tex, uSnap: snaps[s.i].tex,
        uChan: [0, 1, 2, 3].map((k) => (k === s.i ? 1 : 0)),
        uM: engine.motion.matrix(bakedFrame, s.frame),
      }, baked[1]);
      baked.reverse();
      hasBaked = true;
      mask.clear(s.i);
      s.used = false; s.rank = -1;
      return s;
    }

    function startStroke(ev) {
      ensure();
      if (clearing) finishClear();
      let s = slots.find((x) => !x.used) || bakeOldest();
      s.used = true;
      s.frame = engine.motion.frameIndex;
      s.rank = rankCounter++;
      s.born = now();
      ctx.copy(engine.tex.frame, snaps[s.i]);   // the moment you started painting
      mask.begin(s.i);
      painting = s;
      pulse = 1;
      paint(ev);
    }

    function paint(ev) {
      if (!painting) return;
      const r = brushRadius(ev, P('size'));
      lastRadius = r;
      mask.stroke(ev.x, ev.y, r, { channel: painting.i, strength: 1 });
      painting.glowUntil = now() + GLOW_S;
    }

    function endStroke() {
      if (!painting) return;
      mask.end(painting.i);
      painting.glowUntil = now() + GLOW_S;
      painting = null;
    }

    function finishClear() {
      clearing = 0;
      mask?.clear(-1);
      baked?.forEach((b) => b.clear([0, 0, 0, 0]));
      hasBaked = false;
      slots.forEach((s) => { s.used = false; s.rank = -1; });
      rankCounter = 0;
    }

    function ranks() {
      // compact ranks of used slots into 0..3 order
      const used = slots.filter((s) => s.used).sort((a, b) => a.rank - b.rank);
      const out = [-1, -1, -1, -1];
      used.forEach((s, k) => { out[s.i] = k; });
      return out;
    }

    const inst = {
      params,
      setParam(id, v) { const p = params.find((x) => x.id === id); if (p) p.value = v; },
      activate() {
        // show what is frozen when you come back to the tool
        const t = now() + GLOW_S;
        slots.forEach((s) => { if (s.used) s.glowUntil = t; });
      },
      deactivate() { endStroke(); hover = null; },
      /** Freeze/unfreeze the whole frame (snapshot of the chain input). Unfreezing crossfades in ~300 ms. */
      toggleFrame() {
        if (frameOn) { frameOn = false; framePending = false; }
        else { ensure(); frameOn = true; framePending = true; }
        return frameOn;
      },
      get frameFrozen() { return frameOn; },
      onPointer(ev) {
        hover = ev;
        if (ev.type === 'down') startStroke(ev);
        else if (ev.type === 'move') paint(ev);
        else if (ev.type === 'up') { if (!ev.cancelled) paint(ev); endStroke(); }
      },
      onGesture(ev) {
        if (ev.type === 'palm-hold') inst.reset();
        else if (ev.type === 'wheel') {
          const p = params[0];
          p.value = Math.round(Math.max(p.min, Math.min(p.max, p.value * Math.pow(1.12, -ev.delta))));
        } else if (ev.type === 'twohand-start') sizeAtTwohand = P('size');
        else if (ev.type === 'twohand-move') {
          const p = params[0];
          p.value = Math.round(Math.max(p.min, Math.min(p.max, sizeAtTwohand * ev.scale)));
        }
      },
      isActiveLayer() { return frameOn || frameMix > 0 || paintActive(); },
      render(c) {
        const t = now();
        let fade = 1;
        if (clearing) {
          fade = Math.max(0, 1 - (t - clearing) / CLEAR_S);
          fade = fade * fade * (3 - 2 * fade);
          if (fade <= 0) { fade = 0; finishClear(); }
        }
        ensure();
        if (framePending) { c.copy(c.input, frameSnap); framePending = false; frameMix = 1; }
        else if (frameOn) frameMix = 1;
        else if (frameMix > 0) { frameMix = Math.max(0, frameMix - c.dt / FRAME_FADE_S); }
        const fm = frameMix * frameMix * (3 - 2 * frameMix);
        cue += ((engine.activeToolId === 'freeze' ? 1 : 0) - cue) * Math.min(1, c.dt * 6);
        if (cue < 0.002) cue = 0;
        const glow = slots.map((s) => {
          if (!s.used) return 0;
          const k = Math.max(0, Math.min(1, (s.glowUntil - t) / GLOW_S));
          return k * k * (3 - 2 * k);
        });
        const u = {
          uInput: c.input, uMask: mask.tex,
          uSnap0: snaps[0].tex, uSnap1: snaps[1].tex, uSnap2: snaps[2].tex, uSnap3: snaps[3].tex,
          uM0: mask.matrix(0), uM1: mask.matrix(1), uM2: mask.matrix(2), uM3: mask.matrix(3),
          uOrder: ranks(), uGlow: glow,
          uBaked: baked[0].tex, uMB: engine.motion.matrix(engine.motion.frameIndex, bakedFrame), uHasBaked: hasBaked ? 1 : 0,
          uFade: fade, uCue: cue, uVid: [W, H], uFrameSnap: frameSnap.tex, uFrameMix: fm,
        };
        c.draw(c.program(COMPOSITE_FS), u);
      },
      overlay(c) {
        // private preview only: a faint frame + pause badge while the whole frame is frozen
        const ba = Math.max(frameOn ? 1 : 0, frameMix);
        if (ba > 0.01) c.draw(c.program(BADGE_FS), { uA: ba * (0.8 + 0.2 * Math.sin(now() * 3)), uVid: [W, H] }, c.output, { blend: 'alpha' });
        const p = engine.input.primary;
        if (!p || !p.present) return;
        const r = painting ? lastRadius : brushRadius({ source: p.source, z: p.z }, P('size'));
        pulse = Math.max(0, pulse - c.dt * 2.2);
        drawBrushCursor(c, p, r, { color: [0.62, 0.86, 1.0], fill: painting ? 1 : 0, alpha: 0.95, pulse: pulse > 0 ? 1 - pulse : 0 });
      },
      reset() {
        endStroke();
        frameOn = false; framePending = false;     // frame freeze eases out too
        if (paintActive() && !clearing) clearing = now();
      },
      dispose() { /* targets are owned by ctx and freed by the engine */ },
    };
    return inst;
  },
};
