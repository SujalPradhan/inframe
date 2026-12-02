// Liquify — "Touch the water". The video becomes a liquid surface. Sweeping a hand over it drags a
// wake through a real 2D wave simulation (height + velocity in a half-res RGBA16F ping-pong), a pinch
// tap drops a ripple, and everything settles back over a few seconds. Palm-hold calms the water.
// The surface refracts the chain input with slight chromatic dispersion and catches specular glints.

const SIM_W = 480, SIM_H = 270;          // half of 960x540
const STEP_HZ = 180;                      // wave solver steps per second (3 per frame at 60 fps)
const MAX_STEPS = 6;
const C2 = 0.42;                          // (c dt / dx)^2 < 0.5 for stability

const SIM_FS = `
#include common
uniform sampler2D uPrev;
uniform vec2 uTexel;
uniform float uDamp;      // per-step velocity damping
uniform float uCalm;      // 0..1
uniform float uC2;
// hand wake capsule (video px, GL y-up), applied on the first sub-step of a frame
uniform vec4 uSeg;        // a.xy, b.xy
uniform vec4 uWake;       // sigma px, dent amount, bow amount, active
uniform vec2 uDir;        // unit direction of motion
// up to two ripples: x, y, sigma px, amount
uniform vec4 uRip0, uRip1;
void main() {
  vec4 s = texture(uPrev, vUv);
  float h = s.r, v = s.g;
  float l = texture(uPrev, vUv - vec2(uTexel.x, 0.0)).r;
  float r = texture(uPrev, vUv + vec2(uTexel.x, 0.0)).r;
  float d = texture(uPrev, vUv - vec2(0.0, uTexel.y)).r;
  float u = texture(uPrev, vUv + vec2(0.0, uTexel.y)).r;
  float lap = l + r + d + u - 4.0 * h;
  v += lap * uC2;
  v *= uDamp;
  h += v;
  h += lap * 0.012;                          // viscosity: kills the 2-texel checkerboard mode that read as sparkle noise
  // slow leak so the surface always returns to flat; calming drains it quickly
  h *= 0.9993 - 0.02 * uCalm;
  v *= 1.0 - 0.03 * uCalm;
  // soft absorbing border (no hard reflections from the frame edge)
  vec2 e = min(vUv, 1.0 - vUv);
  float edge = 1.0 - smoothstep(0.0, 0.07, min(e.x, e.y));
  v *= 1.0 - 0.06 * edge;
  // dead zone: below visibility the surface snaps to exactly flat, so a calm pool is pixel-identical to the input
  if (abs(h) < 4e-5 && abs(v) < 4e-5) { h = 0.0; v = 0.0; }
  vec2 p = vUv * vec2(960.0, 540.0);
  if (uWake.w > 0.5) {
    vec2 a = uSeg.xy, b = uSeg.zw;
    vec2 ba = b - a;
    float t = clamp(dot(p - a, ba) / max(dot(ba, ba), 1e-3), 0.0, 1.0);
    vec2 c = a + ba * t;
    vec2 q = p - c;
    float g = exp(-dot(q, q) / (2.0 * uWake.x * uWake.x));
    // finger dents the surface; water piles up ahead of it and trails a trough behind
    float bow = dot(q, uDir) / uWake.x;
    v += g * (-uWake.y + uWake.z * bow);
  }
  for (int i = 0; i < 2; i++) {
    vec4 rp = i == 0 ? uRip0 : uRip1;
    if (rp.w != 0.0) {
      vec2 q = p - rp.xy;
      float g = exp(-dot(q, q) / (2.0 * rp.z * rp.z));
      h += -rp.w * g;                        // a drop: dent that rebounds into rings
      v += rp.w * 0.32 * g * (1.0 - dot(q, q) / (rp.z * rp.z));
    }
  }
  outColor = vec4(clamp(h, -2.0, 2.0), clamp(v, -1.0, 1.0), 0.0, 1.0);
}`;

const SURF_FS = `
#include common
uniform sampler2D uInput;
uniform sampler2D uSim;
uniform vec2 uTexel;
uniform float uRefr;
uniform float uDisp;
uniform float uTime;
uniform float uAspect;
uniform float uFade;
float H(vec2 uv) { return texture(uSim, uv).r; }
void main() {
  vec2 uv = vUv;
  // smooth surface gradient (1 and 3 texel stencils blended; per sim texel units)
  vec2 t1 = uTexel, t3 = uTexel * 3.0;
  float hc = H(uv);
  vec2 g1 = vec2(H(uv + vec2(t1.x, 0.0)) - H(uv - vec2(t1.x, 0.0)), H(uv + vec2(0.0, t1.y)) - H(uv - vec2(0.0, t1.y))) * 0.5;
  vec2 g3 = vec2(H(uv + vec2(t3.x, 0.0)) - H(uv - vec2(t3.x, 0.0)), H(uv + vec2(0.0, t3.y)) - H(uv - vec2(0.0, t3.y))) / 6.0;
  vec2 g = mix(g1, g3, 0.85);
  // curvature (focusing) from a wide Laplacian: where the surface is a convex crest light converges
  float lap = (H(uv + vec2(t3.x, 0.0)) + H(uv - vec2(t3.x, 0.0)) + H(uv + vec2(0.0, t3.y)) + H(uv - vec2(0.0, t3.y)) - 4.0 * hc) / 9.0;
  // amplitude gate: nothing at all (not refraction, not light) unless the wave is meaningfully there
  float mag = length(g);
  float gate = smoothstep(1.2e-5, 9e-5, mag) * uFade;
  g *= gate;
  vec2 off = -g * uRefr * vec2(1.0, uAspect);
  float om = length(off);
  // soft saturation: faint outgoing rings get lots of gain, the violent centre doesn't tear the image apart
  off *= 0.012 * tanh(om / 0.012) / max(om, 1e-6);
  // chromatic dispersion: red bends least, blue most
  vec3 col = vec3(texture(uInput, uv + off * (1.0 - uDisp)).r, texture(uInput, uv + off).g, texture(uInput, uv + off * (1.0 + uDisp)).b);
  // soft shading from the slope along a light direction: lit faces brighten, shadowed faces darken
  vec2 Ld = normalize(vec2(-0.55, 0.75));
  float shade = tanh(dot(g, Ld) * 900.0) * 0.28;
  col *= 1.0 + shade;
  col += vec3(0.85, 0.93, 1.0) * max(shade, 0.0) * 0.18;
  // caustics: bright focused ridges (scaled by local brightness plus a little absolute light so dark water still glints)
  float caus = smoothstep(0.0, 1.0, clamp(-lap * 500.0 * gate, 0.0, 1.0));
  float trough = clamp(lap * 700.0 * gate, 0.0, 1.0);
  col += min(col * caus * 0.55 + vec3(0.9, 0.97, 1.0) * caus * 0.04, vec3(0.3));
  col *= 1.0 - trough * 0.22;
  // broad sun glint, only on steep faces of real waves (smooth normal, no near-zero-slope sparkle)
  vec3 n = normalize(vec3(-g * 55.0, 1.0));
  vec3 Hv = normalize(normalize(vec3(-0.45, 0.65, 0.62)) + vec3(0.0, 0.0, 1.0));
  float nh = max(dot(n, Hv), 0.0);
  float steep = smoothstep(0.015, 0.06, length(g) * 55.0);
  float spec = (pow(nh, 60.0) * 0.3 + pow(nh, 18.0) * 0.04) * steep;
  col += vec3(1.0, 0.98, 0.94) * min(spec * gate, 0.3);
  // cool tint on steep slopes, like deeper water
  col = mix(col, col * vec3(0.9, 1.02, 1.1) + vec3(0.01, 0.03, 0.05), clamp(length(g) * 220.0, 0.0, 1.0) * 0.3);
  outColor = vec4(clamp(col, 0.0, 1.0), 1.0);
}`;

const CURSOR_FS = `
#include common
uniform vec2 uP;          // GL uv
uniform float uR;         // video px
uniform vec2 uVideo;
uniform float uSpeed;     // 0..1
uniform float uPinch;     // 0..1
uniform float uCalm;      // 0..1
uniform float uRing;      // 0..1 expanding drop ring (1 = just dropped)
uniform float uTime;
uniform vec2 uResolution;
void main() {
  float k = uResolution.x / uVideo.x;
  vec2 px = vUv * uResolution;
  vec2 c = uP * uResolution;
  float d = length(px - c) / k;      // video px
  float R = uR;
  vec3 col = vec3(0.72, 0.92, 1.0);
  float a = 0.0;
  // three concentric rings that breathe and spread with speed
  for (int i = 0; i < 3; i++) {
    float f = float(i);
    float rr = R * (0.25 + f * 0.32) * (1.0 + uSpeed * 0.22 * (f + 1.0) * 0.5) + sin(uTime * 2.4 - f * 1.3) * 1.5;
    float w = 1.1 / k + 0.25;
    float ring = smoothstep(w + 1.2, 0.0, abs(d - rr) * k);
    a += ring * (0.55 - f * 0.15) * (0.7 + uSpeed * 0.3);
  }
  // pinch: solid dimple in the middle
  a += (1.0 - smoothstep(0.0, R * 0.28, d)) * (0.1 + 0.2 * uPinch) * (0.4 + uPinch);
  // expanding drop ring
  if (uRing > 0.0) {
    float rr = R * (0.3 + (1.0 - uRing) * 2.0);
    a += smoothstep(2.5, 0.0, abs(d - rr) * k) * uRing * 0.9;
  }
  // calm: shrinking circle with a gentle fill
  if (uCalm > 0.0) {
    float rr = R * (1.35 - 0.9 * uCalm);
    a += smoothstep(1.8, 0.0, abs(d - rr) * k) * 0.8 * uCalm;
    a += (1.0 - smoothstep(rr - 2.0, rr, d)) * 0.08 * uCalm;
  }
  float tip = 1.0 - smoothstep(0.0, 3.0, d * k - 1.5);
  a = clamp(a, 0.0, 1.0) * 0.85 + tip * 0.6;
  outColor = vec4(col, clamp(a, 0.0, 1.0));
}`;

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3.2c3 3.8 5.2 6.4 5.2 9.3a5.2 5.2 0 0 1-10.4 0c0-2.9 2.2-5.5 5.2-9.3z"/><path d="M3 20.2c1.3-1 2.4-1 3.7 0s2.4 1 3.7 0 2.4-1 3.7 0 2.4 1 3.7 0"/></svg>';

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

export default {
  id: 'liquify',
  name: 'Liquify',
  icon: ICON,
  tagline: 'Stir the water',
  hints: [
    { gesture: 'palm', text: 'Sweep open hand to stir', mouse: 'Move mouse to stir' },
    { gesture: 'pinch-drag', text: 'Pinch to drop ripples', mouse: 'Click to drop ripples' },
    { gesture: 'palm', text: 'Hold palm to calm', mouse: 'Press Z to calm' },
  ],
  create(engine, ctx) {
    const W = engine.size.w, H = engine.size.h;
    const params = [
      { id: 'force', label: 'Force', min: 0.2, max: 2.5, step: 0.05, value: 1 },
      { id: 'size', label: 'Touch size', min: 16, max: 140, step: 1, value: 52 },
      { id: 'settle', label: 'Settle (s)', min: 1.5, max: 10, step: 0.1, value: 6 },
      { id: 'refract', label: 'Refraction', min: 0.3, max: 2, step: 0.05, value: 1 },
    ];
    const P = (id) => params.find((p) => p.id === id).value;

    let sim = null;           // [a, b] ping-pong
    let activeUntil = 0;
    let prevPos = null;       // last hand pos in video px (y down)
    let speedSm = 0, dirSm = [1, 0];
    let ripples = [];         // queued {x, y, sigma, amount} (video px, y up)
    let pressed = null, dripT = 0, lastRing = 0, ringPos = null;
    let calm = 0, calmEv = 0, fade = 0;
    let lastT = 0, acc = 0;
    let usable = true;

    const now = () => performance.now() / 1000;
    const decayPerSec = () => Math.pow(0.012, 1 / P('settle')) ; // fraction left per second -> 1.2% after "settle"

    function ensure() {
      if (sim) return;
      sim = [
        ctx.target(SIM_W, SIM_H, { format: 'rgba16f', filter: 'linear', wrap: 'clamp' }),
        ctx.target(SIM_W, SIM_H, { format: 'rgba16f', filter: 'linear', wrap: 'clamp' }),
      ];
      sim.forEach((t) => t.clear([0, 0, 0, 1]));
      usable = engine.stats?.halfFloat !== false;
    }

    function poke(seconds) { activeUntil = Math.max(activeUntil, now() + seconds); }

    function drop(x, y, strength = 1) {
      ensure();
      const sigma = Math.max(10, P('size') * 0.35);
      ripples.push({ x: x * W, y: (1 - y) * H, sigma, amount: 0.03 * strength * P('force') });
      if (ripples.length > 4) ripples.shift();
      lastRing = 1; ringPos = { x, y };
      poke(P('settle') + 2);
    }

    const inst = {
      params,
      setParam(id, v) { const p = params.find((x) => x.id === id); if (p) p.value = v; },
      activate() { ensure(); },
      deactivate() { pressed = null; prevPos = null; },
      onPointer(ev) {
        ensure();
        if ((ev.type === 'hover' || ev.type === 'move') && Math.hypot(ev.vx || 0, ev.vy || 0) > 0.04) poke(P('settle') + 1.5);
        if (ev.type === 'down') { pressed = { x: ev.x, y: ev.y }; dripT = 0; drop(ev.x, ev.y, 1.3); }
        else if (ev.type === 'move' && pressed) { pressed.x = ev.x; pressed.y = ev.y; }
        else if (ev.type === 'up') {
          if (pressed && !ev.cancelled) pressed = null;
          pressed = null;
        }
      },
      onGesture(ev) {
        if (ev.type === 'palm-hold') calmEv = now() + 1.2;
        else if (ev.type === 'wheel') {
          const p = params[1];
          p.value = Math.round(clamp(p.value * Math.pow(1.12, -ev.delta), p.min, p.max));
        } else if (ev.type === 'twohand-start') { inst._sz = P('size'); }
        else if (ev.type === 'twohand-move') {
          const p = params[1];
          p.value = Math.round(clamp((inst._sz || 52) * ev.scale, p.min, p.max));
        }
      },
      isActiveLayer() { return !!sim && usable && now() < activeUntil; },
      render(c) {
        ensure();
        const t = now();
        if (!usable || t >= activeUntil) {
          if (sim && t >= activeUntil && fade > 0) { sim.forEach((s) => s.clear([0, 0, 0, 1])); fade = 0; }
          c.copy(c.input, c.output);
          return;
        }
        if (lastT && t - lastT > 0.2) { prevPos = null; speedSm = 0; }   // resumed after idle: no stale wake segment
        const dt = lastT ? Math.min(0.05, t - lastT) : 1 / 60;
        lastT = t;

        // --- hand motion -> wake
        const p = engine.input.primary;
        let wakeOn = 0, seg = [0, 0, 0, 0], dir = dirSm, amtSpeed = 0;
        if (p && p.present && p.inside !== false) {
          const cur = [p.x * W, p.y * H];
          if (prevPos && dt > 0) {
            const dx = cur[0] - prevPos[0], dy = cur[1] - prevPos[1];
            const dist = Math.hypot(dx, dy);
            const spd = dist / W / dt;                     // video widths per second
            const k = 1 - Math.exp(-dt * 14);
            speedSm += (spd - speedSm) * k;
            if (dist > 0.4) { dirSm = [dirSm[0] + (dx / dist - dirSm[0]) * 0.5, dirSm[1] + (-dy / dist - dirSm[1]) * 0.5]; const n = Math.hypot(dirSm[0], dirSm[1]) || 1; dirSm = [dirSm[0] / n, dirSm[1] / n]; }
            const gate = p.source === 'hand' ? (p.palmOpen ? 1 : 0.65) : 1;
            amtSpeed = clamp(speedSm, 0, 3.2) * gate;
            if (dist > 0.22 * W) { speedSm = 0; amtSpeed = 0; }          // tracking jump / teleport: no wake
            else if (dist > 0.25 && amtSpeed > 0.015) {
              wakeOn = 1;
              seg = [prevPos[0], H - prevPos[1], cur[0], H - cur[1]];
              dir = dirSm;
            }
          }
          prevPos = cur;
          calmEv = calmEv;
        } else { prevPos = null; speedSm *= 0.9; }

        // held pinch keeps dripping gentle rings
        if (pressed) {
          dripT += dt;
          const wait = 0.5 - 0.2 * clamp(speedSm, 0, 1);
          if (dripT > wait) { dripT = 0; drop(pressed.x, pressed.y, 0.7); }
        }

        // calm: palm held still (hand) or palm-hold event
        let calmTarget = 0;
        for (const h of engine.input.hands) if (h && h.present && h.source === 'hand') calmTarget = Math.max(calmTarget, h.palmHold || 0);
        if (t < calmEv) calmTarget = 1;
        calm += (calmTarget - calm) * (1 - Math.exp(-dt * (calmTarget > calm ? 5 : 8)));
        if (calm < 0.003) calm = 0;

        if (wakeOn || amtSpeed > 0.05) poke(P('settle') + 1.5);
        if (calm > 0.05) poke(1.2);

        // --- solver
        const perStepDamp = Math.pow(decayPerSec(), 1 / STEP_HZ) ;
        // decayPerSec is for amplitude; the wave equation damps v, which carries both
        const damp = clamp(perStepDamp * 0.5 + 0.5, 0.97, 0.9995);
        const rip0 = ripples[0], rip1 = ripples[1];
        acc += dt * STEP_HZ;
        let steps = Math.min(MAX_STEPS, Math.floor(acc));
        acc -= Math.floor(acc);
        if (steps < 1 && (wakeOn || ripples.length)) steps = 1;
        const wakeSigma = Math.max(6, P('size') * 0.3);
        const F = P('force');
        const sp = clamp(amtSpeed, 0, 1.4);
        for (let i = 0; i < steps; i++) {
          const first = i === 0;
          const u = {
            uPrev: sim[0].tex, uTexel: [1 / SIM_W, 1 / SIM_H], uDamp: damp, uCalm: calm, uC2: C2,
            uSeg: seg, uWake: [wakeSigma, first && wakeOn ? 0.0004 * F * sp : 0, first && wakeOn ? 0.0009 * F * sp : 0, first && wakeOn ? 1 : 0],
            uDir: dir,
            uRip0: first && rip0 ? [rip0.x, rip0.y, rip0.sigma, rip0.amount] : [0, 0, 1, 0],
            uRip1: first && rip1 ? [rip1.x, rip1.y, rip1.sigma, rip1.amount] : [0, 0, 1, 0],
          };
          c.draw(c.program(SIM_FS), u, sim[1]);
          sim.reverse();
          if (first) ripples.length = 0;
        }
        if (steps === 0 && ripples.length) { /* apply next frame */ }

        // fade the effect in/out near the end of its life so the cutoff is invisible
        const left = activeUntil - t;
        fade = clamp(left / 1.0, 0, 1);
        c.draw(c.program(SURF_FS), {
          uInput: c.input, uSim: sim[0].tex, uTexel: [1 / SIM_W, 1 / SIM_H],
          uRefr: 40 * P('refract'), uDisp: 0.02, uFade: fade,
        });
      },
      overlay(c) {
        const p = engine.input.primary;
        if (!p || !p.present) return;
        lastRing = Math.max(0, lastRing - c.dt * 1.8);
        const R = P('size') * (1.0 + 0.25 * calm);
        c.draw(c.program(CURSOR_FS), {
          uP: [p.x, 1 - p.y], uR: R, uVideo: [W, H],
          uSpeed: clamp(speedSm / 1.5, 0, 1), uPinch: pressed ? 1 : 0, uCalm: calm, uRing: lastRing,
          uTime: c.time,
        }, c.output, { blend: 'alpha' });
      },
      reset() {
        // calm everything now; the sim drains in under a second
        calmEv = now() + 1.4;
        ripples.length = 0;
        activeUntil = Math.min(activeUntil, now() + 1.4);
        pressed = null;
      },
      dispose() {},
    };
    return inst;
  },
};
