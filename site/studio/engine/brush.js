// Shared brush helpers for tools: persistent, world-locked paint masks and a soft brush cursor.
//
//   import { createPaintMask, drawBrushCursor, brushRadius } from '../engine/brush.js';
//   const mask = createPaintMask(ctx, { scale: 0.5 });     // RGBA8, one independent mask per channel
//   onPointer(ev): if (ev.type === 'down') mask.begin(0);   // channel 0, locks it to the current video frame
//                  mask.stroke(ev.x, ev.y, radiusPx, { channel: 0 });   // capsule from the last point
//                  if (ev.type === 'up') mask.end(0);
//   render(ctx):   ctx.draw(prog, { uMask: mask.tex, uMaskM: mask.matrix(0) })
//                  // GLSL: float m = texture(uMask, xform(uMaskM, vUv)).r * inside01(xform(uMaskM, vUv));
//
// "World lock": when the clip has camera tracking (engine.motion.available) a channel is stored in the
// coordinates of the video frame it was started on; mask.matrix(c) maps the current frame's GL uv into
// those coordinates, so painted regions stick to the scene while the camera moves.

const STAMP_FS = `
#include common
uniform vec2 uA, uB;        // GL uv
uniform float uR;           // radius, video px (960x540 space)
uniform float uFeather;     // 0..1 of the radius
uniform float uStrength;
uniform vec4 uChan;
uniform vec2 uVideo;        // 960, 540
void main() {
  vec2 p = vUv * uVideo;
  float d = sdSegment(p, uA * uVideo, uB * uVideo);
  float a = 1.0 - smoothstep(uR * (1.0 - uFeather), uR, d);
  outColor = uChan * (a * uStrength);
}`;

const ERASE_FS = `
#include common
uniform vec2 uA, uB; uniform float uR, uFeather, uStrength; uniform vec4 uChan; uniform vec2 uVideo;
void main() {
  vec2 p = vUv * uVideo;
  float d = sdSegment(p, uA * uVideo, uB * uVideo);
  float a = 1.0 - smoothstep(uR * (1.0 - uFeather), uR, d);
  // min-blend: write 1 everywhere except the brush on the selected channel
  outColor = vec4(1.0) - uChan * (a * uStrength);
}`;

const CURSOR_FS = `
#include common
uniform vec2 uP;          // GL uv
uniform float uR;         // radius, video px
uniform vec2 uVideo;
uniform vec3 uColor;
uniform float uFill;      // 0..1 inner fill
uniform float uAlpha;
uniform float uPulse;     // 0..1 expanding ring
uniform vec2 uResolution; // auto-bound: output px
void main() {
  vec2 px = vUv * uResolution;
  vec2 c = uP * uResolution;
  float k = uResolution.x / uVideo.x;          // screen px per video px
  float r = uR * k;
  float d = length(px - c);
  float w = 1.25;
  float ring = smoothstep(w + 1.0, 0.0, abs(d - r));
  float halo = smoothstep(w + 6.0, 0.0, abs(d - r)) * 0.25;
  float fill = (1.0 - smoothstep(r - 1.5, r, d)) * uFill * 0.16;
  float dot0 = (1.0 - smoothstep(1.2, 2.6, d)) * 0.8;
  float pr = r * (1.0 + uPulse * 0.8);
  float pulse = smoothstep(2.0, 0.0, abs(d - pr)) * (1.0 - uPulse) * step(0.001, uPulse);
  float a = max(max(ring * 0.9, halo), max(fill, max(dot0, pulse * 0.8)));
  outColor = vec4(mix(vec3(1.0), uColor, 0.55 + 0.45 * fill / 0.16), a * uAlpha);
}`;

const CHANNELS = [[1, 0, 0, 0], [0, 1, 0, 0], [0, 0, 1, 0], [0, 0, 0, 1]];

/** Brush radius in video px from a pointer event and a diameter param (hands: closer = bigger). */
export function brushRadius(ev, diameter) {
  const z = ev && ev.source === 'hand' ? (ev.z ?? 0.5) : 0.5;
  const k = ev && ev.source === 'hand' ? 0.55 + 1.0 * z : 1.0;
  return (diameter / 2) * k;
}

/**
 * Persistent paint mask (4 independent channels).
 * opts: scale (fraction of 960x540, default 0.5), feather (0..1, default 0.6), worldLock (default true)
 */
export function createPaintMask(ctx, opts = {}) {
  const engine = ctx.engine;
  const W = engine.size.w, H = engine.size.h;
  const scale = opts.scale ?? 0.5;
  const mw = Math.round(W * scale), mh = Math.round(H * scale);
  const target = ctx.target(mw, mh, { format: 'rgba8' });
  const worldLock = opts.worldLock ?? true;
  const feather = opts.feather ?? 0.6;
  const ch = [0, 1, 2, 3].map(() => ({ ref: 0, last: null, used: false }));
  const stampProg = ctx.program(STAMP_FS);
  const eraseProg = ctx.program(ERASE_FS);

  const mask = {
    target, w: mw, h: mh, channels: ch,
    get tex() { return target.tex; },
    /** start painting a stroke on channel c; lock the channel to the current frame if it is empty */
    begin(c = 0) {
      if (!ch[c].used) ch[c].ref = engine.motion.frameIndex;
      ch[c].last = null;
    },
    end(c = 0) { ch[c].last = null; },
    /** current-frame video point -> the channel's stored coordinates (video space, top-left) */
    toChannel(x, y, c = 0) {
      if (!worldLock || !engine.motion.available) return [x, y];
      return engine.motion.mapPoint(x, y, engine.motion.frameIndex, ch[c].ref);
    },
    /** paint a capsule from the previous point of this stroke to (x, y); radius in video px */
    stroke(x, y, radius, { channel = 0, strength = 1, erase = false, feather: f = feather } = {}) {
      const c = ch[channel];
      const [cx, cy] = mask.toChannel(x, y, channel);
      const s = worldLock && engine.motion.available ? engine.motion.scale(engine.motion.frameIndex, c.ref) : 1;
      const r = radius * s;
      const a = c.last || [cx, cy];
      c.last = [cx, cy];
      c.used = true;
      // scissor to the capsule bounds (mask px, GL origin)
      const pad = r + 2;
      const x0 = (Math.min(a[0], cx) * W - pad) * scale, x1 = (Math.max(a[0], cx) * W + pad) * scale;
      const y0 = ((1 - Math.max(a[1], cy)) * H - pad) * scale, y1 = ((1 - Math.min(a[1], cy)) * H + pad) * scale;
      const sc = [Math.max(0, x0), Math.max(0, y0), Math.min(mw, x1) - Math.max(0, x0), Math.min(mh, y1) - Math.max(0, y0)];
      if (sc[2] <= 0 || sc[3] <= 0) return;
      ctx.draw(erase ? eraseProg : stampProg, {
        uA: [a[0], 1 - a[1]], uB: [cx, 1 - cy], uR: r, uFeather: f, uStrength: strength,
        uChan: CHANNELS[channel], uVideo: [W, H],
      }, target, { blend: erase ? 'min' : 'max', scissor: sc });
    },
    /** clear one channel (or all with c = -1) */
    clear(c = -1) {
      if (c < 0) { target.clear([0, 0, 0, 0]); ch.forEach((x) => { x.used = false; x.last = null; }); return; }
      ch[c].used = false; ch[c].last = null;
      const gl = ctx.gl;
      gl.bindFramebuffer(gl.FRAMEBUFFER, target.fbo);
      gl.disable(gl.SCISSOR_TEST);
      gl.colorMask(c === 0, c === 1, c === 2, c === 3);
      gl.clearColor(0, 0, 0, 0);
      gl.clear(gl.COLOR_BUFFER_BIT);
      gl.colorMask(true, true, true, true);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    },
    /** mat3 for GLSL: current frame GL uv -> channel GL uv (identity without tracking) */
    matrix(c = 0) {
      if (!worldLock) return IDENTITY;
      return engine.motion.matrix(engine.motion.frameIndex, ch[c].ref);
    },
    used(c = 0) { return ch[c].used; },
    dispose() { target.dispose(); },
  };
  return mask;
}

const IDENTITY = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);

/**
 * Draw a soft brush ring on the screen overlay (call from tool.overlay(ctx)).
 * p: {x, y} video space; radius: video px; color: [r,g,b] 0..1; fill: 0..1; alpha: 0..1; pulse: 0..1
 */
export function drawBrushCursor(ctx, p, radius, { color = [1, 1, 1], fill = 0, alpha = 1, pulse = 0 } = {}) {
  if (!p) return;
  ctx.draw(ctx.program(CURSOR_FS), {
    uP: [p.x, 1 - p.y], uR: radius, uVideo: [ctx.engine.size.w, ctx.engine.size.h], uColor: color,
    uFill: fill, uAlpha: alpha, uPulse: pulse,
  }, ctx.output, { blend: 'alpha' });
}
