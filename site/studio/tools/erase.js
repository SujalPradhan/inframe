// Vanish — pinch and scrub over anything that moves to make it disappear.
// The painted area shows the clean plate (background with movers removed), colour-matched to the
// live frame around the patch so it never looks pasted. Areas dissolve away in a burst of embers
// instead of a hard swap. Plates come from tools/make_plates.py (depth-aware temporal median per
// key frame, warped to the current frame by the engine), so even people who linger get removed.
import { createPaintMask, drawBrushCursor, brushRadius } from '../engine/brush.js';

const DISSOLVE_S = 0.75;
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

// weighted statistics outside the erased area (for colour matching + fill), mipmapped afterwards
const STATS_A_FS = `
#include common
uniform sampler2D uMask; uniform mat3 uMM;
uniform sampler2D uInput;
void main() {
  vec2 mu = xform(uMM, vUv);
  float m = texture(uMask, mu).r * inside01(mu);
  float w = 1.0 - smoothstep(0.0, 0.35, m);
  outColor = vec4(texture(uInput, vUv).rgb * w, w);
}`;
const STATS_B_FS = `
#include common
uniform sampler2D uMask; uniform mat3 uMM;
uniform sampler2D uPlate, uDepth;   // auto-bound
void main() {
  vec2 mu = xform(uMM, vUv);
  float m = texture(uMask, mu).r * inside01(mu);
  float w = 1.0 - smoothstep(0.0, 0.35, m);
  outColor = vec4(texture(uPlate, vUv).rgb * w, texture(uDepth, vUv).r * w);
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
uniform sampler2D uPlate, uDepth;   // auto-bound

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

  if (cov < 0.002 && embers < 0.001) { outColor = vec4(live, 1.0); return; }

  // colour-matched plate
  vec3 Af; vec4 B; float sup;
  pullPush(vUv, Af, B, sup);            // live frame / plate+depth around the hole
  vec4 A = vec4(Af, 1.0);
  vec3 plate = texture(uPlate, vUv).rgb;
  float known = smoothstep(0.05, 0.35, sup);   // enough unerased surroundings to trust the stats
  vec3 gain = mix(vec3(1.0), clamp((A.rgb + 0.02) / (B.rgb + 0.02), vec3(0.55), vec3(1.8)), known);
  vec3 matched = plate * gain;

  vec3 bg = matched;

  // noise dissolve
  float n = fbm(uvm * vec2(16.0, 9.0) * 1.6);
  float th = 0.08 + n * 0.8;
  float reveal = smoothstep(th - 0.05, th + 0.05, p / max(cov, 1e-3) * 0.98);
  float m = smoothstep(0.0, 0.6, cov) * reveal;   // solid interior, feathered rim
  float edge = (1.0 - abs(reveal * 2.0 - 1.0)) * step(0.02, cov) * step(p, cov - 0.01);

  vec3 col = mix(live, bg, m);
  if (uDebug == 1) col = A.rgb; else if (uDebug == 2) col = B.rgb; else if (uDebug == 3) col = vec3(known);
  else if (uDebug == 4) col = matched;
  vec3 hot = vec3(1.0, 0.78, 0.45);
  col += hot * edge * 0.9 + vec3(1.0, 0.9, 0.7) * min(embers, 1.0) * 0.9;
  outColor = vec4(mix(live, col, uFade), 1.0);
}`;

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M7 20h12"/><path d="M5.2 14.2 13.2 5a2 2 0 0 1 3 0l3 3.4a2 2 0 0 1 0 2.6L13 18.5H8.5z"/><path d="M9.5 9.8l5.6 5.4"/></svg>';

export default {
  id: 'erase',
  name: 'Vanish',
  icon: ICON,
  tagline: 'Rub out anything that moves',
  hints: [
    { gesture: 'pinch-drag', text: 'Pinch & scrub over a mover' },
    { gesture: 'palm', text: 'Hold an open palm to bring it back' },
  ],
  create(engine, ctx) {
    const params = [{ id: 'size', label: 'Brush', min: 20, max: 260, step: 1, value: 80 }];
    const P = (id) => params.find((p) => p.id === id).value;
    let mask = null, prog = null, statA = null, statB = null, used = false;
    let painting = false, lastPaint = -1e9, clearing = 0, lastRadius = 40, sizeAtTwohand = 80, pulse = 0;
    const now = () => performance.now() / 1000;

    function ensure() {
      if (mask) return;
      mask = createPaintMask(ctx, { scale: 0.5, feather: 0.6 });
      prog = [ctx.target(mask.w, mask.h, { format: 'r8' }), ctx.target(mask.w, mask.h, { format: 'r8' })];
      statA = ctx.target(STATS_W, STATS_H, { format: 'rgba16f', mipmap: true });
      statB = ctx.target(STATS_W, STATS_H, { format: 'rgba16f', mipmap: true });
    }

    function paint(ev) {
      const r = brushRadius(ev, P('size'));
      lastRadius = r;
      mask.stroke(ev.x, ev.y, r, { channel: 0 });
      lastPaint = now();
      used = true;
    }

    function finishClear() {
      clearing = 0; used = false;
      mask?.clear(-1);
      prog?.forEach((t) => t.clear([0, 0, 0, 0]));
    }

    const inst = {
      params,
      setParam(id, v) { const p = params.find((x) => x.id === id); if (p) p.value = v; },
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
      isActiveLayer() { return used; },
      get _debug() { return { mask, prog, statA, statB }; },
      render(c) {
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
        c.draw(c.program(STATS_A_FS), { uMask: mask.tex, uMM: mm, uInput: c.input }, statA);
        c.draw(c.program(STATS_B_FS), { uMask: mask.tex, uMM: mm }, statB);
        statA.mips(); statB.mips();
        c.draw(c.program(COMPOSITE_FS), {
          uInput: c.input, uMask: mask.tex, uProg: prog[0].tex, uMM: mm,
          uStatA: statA.tex, uStatB: statB.tex, uFade: fade, uDebug: globalThis.__eraseDebug | 0, uMaxLod: Math.floor(Math.log2(STATS_W)),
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
