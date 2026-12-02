// Lens — a glass loupe you hold in the air. Pinch to pick it up at your hand, spread two hands (or
// scroll) to change the zoom from 1.5x to 6x, let go and it fades; pinch again and it comes back right
// at your hand. It magnifies the CURRENT pass-chain input (so it also magnifies whatever the tools
// before it did) with sharpening, an optional "Enhance" (unsharp mask + contrast), refracting glass edge
// with a touch of dispersion, vignette, specular glints and a soft drop shadow. A tiny ring beside the
// glass reads out the depth of whatever is under the centre of the lens.

const LENS_FS = `
#include common
uniform sampler2D uInput;
uniform vec2 uC;          // lens centre, video px, GL y-up
uniform float uR;         // current radius, video px
uniform float uAlpha;     // 0..1
uniform float uZoom;
uniform float uEnhance;   // 0..1
uniform vec2 uVel;        // lens velocity, video px per second (y-up)
uniform float uTime;
vec3 tap(vec2 q) { return texture(uInput, q / vec2(960.0, 540.0)).rgb; }
void main() {
  vec2 px = vUv * vec2(960.0, 540.0);
  vec3 src = texture(uInput, vUv).rgb;
  vec3 col = src;
  float R = max(uR, 1.0);
  vec2 d = px - uC;
  float dist = length(d);
  float rr = dist / R;
  vec2 nd = d / max(dist, 1e-3);

  // soft drop shadow, cast down and slightly right
  vec2 sc = uC + vec2(6.0, -16.0) * (R / 130.0);
  float sd = length(px - sc) / R;
  float shadow = (1.0 - smoothstep(0.78, 1.32, sd)) * 0.5 * uAlpha;
  float tight = (1.0 - smoothstep(0.96, 1.08, length(px - uC - vec2(1.0, -3.0)) / R)) * 0.25 * uAlpha;
  col *= 1.0 - clamp(shadow + tight, 0.0, 0.7);

  if (rr < 1.05) {
    // glass: magnified in the middle, relaxing back to 1x at the rim like a thick dome
    float rim = pow(smoothstep(0.7, 1.0, rr), 1.7);
    float k = mix(1.0 / uZoom, 1.0, rim);
    float ca = 0.01 + 0.04 * rim;                      // dispersion grows toward the edge
    vec2 q = uC + d * k;
    vec2 qr = uC + d * k * (1.0 - ca);
    vec2 qb = uC + d * k * (1.0 + ca);
    // sharpening works on the magnified footprint
    float rad = 1.1;
    vec2 e1 = vec2(rad, 0.0), e2 = vec2(0.0, rad);
    vec3 c = vec3(tap(qr).r, tap(q).g, tap(qb).b);
    vec3 blur = 0.25 * (tap(q + e1) + tap(q - e1) + tap(q + e2) + tap(q - e2));
    vec3 blur2 = 0.25 * (tap(q + e1 + e2) + tap(q - e1 - e2) + tap(q + e1 - e2) + tap(q - e1 + e2));
    blur = 0.6 * blur + 0.4 * blur2;
    float amt = 0.55 + 1.15 * uEnhance;
    vec3 lc = c + (c - blur) * amt;
    lc = clamp(lc, 0.0, 1.0);
    // enhance: slight contrast + vibrance
    float cn = 1.0 + 0.16 * uEnhance;
    lc = (lc - 0.5) * cn + 0.5 + 0.015 * uEnhance;
    float l = luma(lc);
    lc = mix(vec3(l), lc, 1.0 + 0.12 * uEnhance);
    // glass tint + vignette
    lc *= vec3(0.985, 1.0, 1.015);
    lc *= 1.03 - 0.34 * smoothstep(0.5, 1.0, rr) - 0.18 * smoothstep(0.88, 1.0, rr);
    // bevel / rim lighting
    vec2 Ld = normalize(vec2(-0.55, 0.83));
    float ld = dot(nd, Ld);
    float band = smoothstep(0.9, 0.985, rr);
    lc += vec3(1.0, 0.98, 0.95) * band * pow(max(ld, 0.0), 2.5) * 0.5;
    lc += vec3(0.6, 0.8, 1.0) * band * pow(max(-ld, 0.0), 3.0) * 0.16;
    lc *= 1.0 - band * 0.18 * (1.0 - max(ld, 0.0));
    // inner glow where the dome catches the sky
    lc += vec3(0.8, 0.9, 1.0) * smoothstep(0.55, 1.0, rr) * 0.035;
    // specular highlights: crescent along the top-left rim + a small window blob that lags the motion
    float arc = pow(max(ld, 0.0), 7.0) * (1.0 - smoothstep(0.0, 0.05, abs(rr - 0.875)));
    lc += vec3(1.0) * arc * 0.55;
    vec2 hb = uC + vec2(-0.42, 0.44) * R - uVel * 0.012;
    vec2 hq = (px - hb) / R;
    hq = vec2(hq.x * 1.0 + hq.y * 0.45, hq.y * 1.9);
    lc += vec3(1.0) * (1.0 - smoothstep(0.0, 0.1, length(hq))) * 0.32;
    vec2 hb2 = uC + vec2(0.36, -0.5) * R;
    lc += vec3(1.0) * (1.0 - smoothstep(0.0, 0.05, length((px - hb2) / R * vec2(1.0, 2.2)))) * 0.14;
    // thin outline
    float edgePx = abs(dist - R);
    lc = mix(lc, vec3(0.04, 0.05, 0.07), (1.0 - smoothstep(0.0, 1.6, edgePx - 0.4)) * 0.55);
    lc += vec3(1.0) * (1.0 - smoothstep(0.0, 1.2, abs(dist - R + 2.2))) * 0.3 * (0.4 + 0.6 * max(ld, 0.0));
    float cover = 1.0 - smoothstep(R - 1.2, R + 0.8, dist);
    col = mix(col, lc, cover * uAlpha);
  }
  outColor = vec4(col, 1.0);
}`;

const GAUGE_FS = `
#include common
uniform sampler2D uDepth;
uniform vec2 uC;          // lens centre, GL uv
uniform float uR;         // video px
uniform float uAlpha;
uniform vec2 uVideo;
uniform vec2 uResolution;
uniform float uTime;
uniform float uMode;      // 0 = gauge, 1 = recall hint ring
uniform float uPulse;
float depthAt(vec2 p) {
  float s = 0.0;
  for (int i = 0; i < 9; i++) {
    vec2 o = vec2(float(i % 3) - 1.0, float(i / 3) - 1.0) * 0.006;
    s += texture(uDepth, p + o).r;
  }
  return s / 9.0;
}
void main() {
  float uGauge = uMode > 0.5 ? 0.0 : depthAt(uC);
  float k = uResolution.x / uVideo.x;
  vec2 px = vUv * uResolution;
  vec2 c = uC * uResolution;
  float R = uR * k;
  if (uMode > 0.5) {
    // faint dashed ring: "pinch here to hold the loupe"
    vec2 d = px - c;
    float dist = length(d);
    float ang = atan(d.y, d.x);
    float dash = smoothstep(0.35, 0.55, sin(ang * 14.0 + uTime * 0.8) * 0.5 + 0.5);
    float breathe = 1.0 + 0.04 * sin(uTime * 2.2);
    float ring = smoothstep(1.8, 0.0, abs(dist - R * breathe));
    float a = ring * dash * 0.55 * uAlpha;
    a += smoothstep(2.2, 0.0, abs(dist - R * breathe * 1.0)) * uPulse * 0.8;
    a += (1.0 - smoothstep(0.0, 3.5, dist - 1.5)) * 0.5 * uAlpha;
    outColor = vec4(vec3(0.82, 0.93, 1.0), clamp(a, 0.0, 1.0));
    return;
  }
  // depth gauge: a small ring badge at the lower-right of the rim
  float ba = -0.72;
  vec2 bc = c + vec2(cos(ba), sin(ba)) * (R + 17.0 * k);
  vec2 d = px - bc;
  float dist = length(d);
  float gr = 12.0 * k;
  float w = 1.7 * k;
  float ang = atan(d.x, d.y);                   // 0 at top, clockwise positive
  float t = (ang < 0.0 ? ang + 6.28318 : ang) / 6.28318;
  float track = smoothstep(w + 0.8, w - 0.6, abs(dist - gr));
  float fill = track * step(t, uGauge);
  vec3 near = vec3(1.0, 0.62, 0.35), far = vec3(0.45, 0.82, 1.0);
  vec3 tint = mix(far, near, uGauge);
  float back = 1.0 - smoothstep(gr + 3.0 * k, gr + 5.0 * k, dist);
  float tick = smoothstep(1.2 * k, 0.0, abs(dist - gr - 4.2 * k)) * step(0.5, fract(t * 12.0 + 0.04) * 0.0 + step(fract(t * 12.0), 0.07));
  float dot0 = 1.0 - smoothstep(0.0, 1.8 * k, dist - 1.6 * k);
  vec3 col = vec3(0.04, 0.06, 0.09);
  float a = back * 0.5;
  col = mix(col, vec3(1.0), track * 0.22);
  col = mix(col, tint, fill);
  col = mix(col, tint, dot0);
  a = max(a, max(track * 0.35, max(fill, dot0)));
  a = max(a, tick * 0.25);
  outColor = vec4(col, a * uAlpha);
}`;

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="10.2" cy="10.2" r="6.4"/><path d="M15 15l5.6 5.6"/><path d="M7.6 8.6a3.2 3.2 0 0 1 2.2-1.6"/></svg>';

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));
const ease = (t) => t * t * (3 - 2 * t);

export default {
  id: 'lens',
  name: 'Lens',
  icon: ICON,
  tagline: 'A glass loupe that follows your hand',
  hints: [
    { gesture: 'pinch-drag', text: 'Pinch to hold the loupe, let go and it fades' },
    { gesture: 'two-hand', text: 'Spread two hands (or scroll) to zoom 1.5x to 6x' },
    { gesture: 'palm', text: 'Pinch again to recall it right at your hand' },
  ],
  create(engine, ctx) {
    const W = engine.size.w, H = engine.size.h;
    const params = [
      { id: 'zoom', label: 'Zoom', min: 1.5, max: 6, step: 0.05, value: 2.6 },
      { id: 'size', label: 'Size', min: 70, max: 230, step: 1, value: 128 },
      { id: 'enhance', label: 'Enhance', min: 0, max: 1, step: 1, value: 1 },
    ];
    const P = (id) => params.find((p) => p.id === id).value;
    const now = () => performance.now() / 1000;

    let held = false, twohand = false, wheelUntil = 0;
    let alpha = 0, appear = 0;
    let pos = [0.5, 0.5], target = [0.5, 0.5], vel = [0, 0];
    let zoomSm = P('zoom'), enhSm = P('enhance'), zoomAtStart = 2.6;
    let lastT = 0, pulse = 0, gauge = 0.5, gaugeKnown = false;
    let depthT = null;   // 1x1 float target holding the depth under the lens, read back never; used by the overlay shader

    const inst = {
      params,
      setParam(id, v) { const p = params.find((x) => x.id === id); if (p) p.value = v; },
      activate() {},
      deactivate() { held = false; twohand = false; },
      onPointer(ev) {
        if (ev.type === 'down') {
          if (alpha < 0.05) { pos = [ev.x, ev.y]; vel = [0, 0]; }   // recall right at the hand
          target = [ev.x, ev.y];
          held = true; pulse = 1;
        } else if (ev.type === 'move' && held) target = [ev.x, ev.y];
        else if (ev.type === 'up') {
          if (!ev.cancelled) held = false;
          else if (!twohand) held = false;
        }
      },
      onGesture(ev) {
        if (ev.type === 'twohand-start') {
          zoomAtStart = P('zoom'); twohand = true; held = true;
          if (alpha < 0.05) { pos = [ev.center.x, ev.center.y]; vel = [0, 0]; pulse = 1; }
          target = [ev.center.x, ev.center.y];
        } else if (ev.type === 'twohand-move') {
          params[0].value = clamp(zoomAtStart * ev.scale, params[0].min, params[0].max);
          target = [ev.center.x, ev.center.y];
        } else if (ev.type === 'twohand-end') {
          twohand = false; held = false;
        } else if (ev.type === 'wheel') {
          const p = params[0];
          p.value = clamp(p.value * Math.pow(1.1, -ev.delta), p.min, p.max);
          const h = engine.input.primary;
          if (alpha < 0.05 && h) { pos = [h.x, h.y]; target = [h.x, h.y]; vel = [0, 0]; }
          wheelUntil = now() + 1.6;
        } else if (ev.type === 'palm-hold') { held = false; wheelUntil = 0; }
      },
      isActiveLayer() { return alpha > 0.004 || held || twohand || now() < wheelUntil; },
      render(c) {
        const t = now();
        const dt = lastT ? Math.min(0.05, t - lastT) : 1 / 60;
        lastT = t;
        const want = held || twohand || t < wheelUntil;
        alpha += ((want ? 1 : 0) - alpha) * (1 - Math.exp(-dt * (want ? 16 : 5.5)));
        if (!want && alpha < 0.004) alpha = 0;
        appear += ((want ? 1 : 0) - appear) * (1 - Math.exp(-dt * (want ? 11 : 4)));
        const hnd = engine.input.primary;
        if (held && !twohand && hnd && hnd.present) target = [hnd.x, hnd.y];
        else if (!held && t < wheelUntil && hnd && hnd.present) target = [hnd.x, hnd.y];
        const k = 1 - Math.exp(-dt * 20);
        const nx = pos[0] + (target[0] - pos[0]) * k, ny = pos[1] + (target[1] - pos[1]) * k;
        const vx = (nx - pos[0]) * W / dt, vy = -(ny - pos[1]) * H / dt;
        vel = [vel[0] + (vx - vel[0]) * 0.25, vel[1] + (vy - vel[1]) * 0.25];
        pos = [nx, ny];
        zoomSm += (P('zoom') - zoomSm) * (1 - Math.exp(-dt * 12));
        enhSm += (P('enhance') - enhSm) * (1 - Math.exp(-dt * 10));
        const s = 0.72 + 0.28 * ease(clamp(appear, 0, 1)) + 0.04 * Math.sin(clamp(appear, 0, 1) * Math.PI) * 0;
        c.draw(c.program(LENS_FS), {
          uInput: c.input, uC: [pos[0] * W, (1 - pos[1]) * H], uR: P('size') * s, uAlpha: ease(clamp(alpha, 0, 1)),
          uZoom: zoomSm, uEnhance: enhSm, uVel: vel, uTime: c.time,
        });
      },
      overlay(c) {
        pulse = Math.max(0, pulse - c.dt * 2.5);
        const R = P('size');
        const a = ease(clamp(alpha, 0, 1));
        if (alpha > 0.01) {
          // depth under the lens centre: sampled on the GPU in the gauge shader, so smooth it on the CPU
          // with a coarse estimate of motion only (the shader reads the real texture)
          c.draw(c.program(GAUGE_FS), {
            uC: [pos[0], 1 - pos[1]], uR: R * (0.72 + 0.28 * ease(clamp(appear, 0, 1))), uAlpha: a,
            uVideo: [W, H], uTime: c.time, uMode: 0, uPulse: 0,
          }, c.output, { blend: 'alpha' });
        }
        const h = engine.input.primary;
        if (h && h.present && alpha < 0.6) {
          c.draw(c.program(GAUGE_FS), {
            uC: [h.x, 1 - h.y], uR: R * 0.55, uAlpha: 1 - clamp(alpha / 0.6, 0, 1),
            uVideo: [W, H], uTime: c.time, uMode: 1, uPulse: pulse,
          }, c.output, { blend: 'alpha' });
        }
      },
      reset() { held = false; twohand = false; wheelUntil = 0; },
      dispose() {},
    };
    return inst;
  },
};
