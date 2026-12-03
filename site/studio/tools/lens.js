// Lens — a glass loupe you hold in the air. Pinch to pick it up at your hand, spread two hands (or
// scroll) to change the zoom from 1.5x to 3x, let go and it fades; pinch again and it comes back right
// at your hand. It magnifies the CURRENT pass-chain input (so it also magnifies whatever the tools
// before it did) with contrast-adaptive sharpening, an optional "Enhance" (stronger sharpening + contrast), refracting glass edge
// with a touch of dispersion, vignette, specular glints and a soft drop shadow. A tiny ring beside the
// glass reads out the depth of whatever is under the centre of the lens.

const LENS_FS = `
#include common
uniform sampler2D uInput;
uniform sampler2D uDepth;
uniform vec2 uC;          // lens centre, video px, GL y-up
uniform float uR;         // current radius, video px
uniform float uAlpha;     // 0..1
uniform float uZoom;
uniform float uEnh;       // enhance strength after the sweep
uniform float uEnhPrev;   // enhance strength ahead of the sweep line
uniform float uScan;      // 0..1 sweep progress (1 = finished)
uniform vec2 uVel;        // lens velocity, video px per second (y-up)
uniform float uMode;      // 0 = write the full frame (video res), 1 = overlay on screen at canvas res
uniform vec2 uSrcSize;    // source texture size in px
uniform float uLive;      // 1 in camera mode (Inframe Live)
uniform float uLow;       // 1 when engine.quality is 'low'
uniform sampler2D uHands; // camera mode: 1 = a tracked hand
const vec2 SZ = vec2(960.0, 540.0);
vec3 tap(vec2 q) { return texture(uInput, q / SZ).rgb; }
// Catmull-Rom bicubic through 9 bilinear fetches: crisp magnification instead of blocky or mushy bilinear
vec3 cubic(vec2 q) {
  vec2 tp = q;                                   // q is in source px
  vec2 pos = floor(tp - 0.5) + 0.5;
  vec2 f = tp - pos;
  vec2 w0 = f * (-0.5 + f * (1.0 - 0.5 * f));
  vec2 w1 = 1.0 + f * f * (-2.5 + 1.5 * f);
  vec2 w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  vec2 w3 = f * f * (-0.5 + 0.5 * f);
  vec2 w12 = w1 + w2;
  vec2 o12 = w2 / max(w12, vec2(1e-4));
  vec2 t0 = pos - 1.0, t3 = pos + 2.0, t12 = pos + o12;
  vec3 r = vec3(0.0);
  r += tap(vec2(t0.x, t0.y)) * (w0.x * w0.y);
  r += tap(vec2(t12.x, t0.y)) * (w12.x * w0.y);
  r += tap(vec2(t3.x, t0.y)) * (w3.x * w0.y);
  r += tap(vec2(t0.x, t12.y)) * (w0.x * w12.y);
  r += tap(vec2(t12.x, t12.y)) * (w12.x * w12.y);
  r += tap(vec2(t3.x, t12.y)) * (w3.x * w12.y);
  r += tap(vec2(t0.x, t3.y)) * (w0.x * w3.y);
  r += tap(vec2(t12.x, t3.y)) * (w12.x * w3.y);
  r += tap(vec2(t3.x, t3.y)) * (w3.x * w3.y);
  return clamp(r, 0.0, 1.0);
}
float dep(vec2 q) { return texture(uDepth, q / SZ).r; }
float hmask(vec2 q) {
  vec2 e = 5.0 / SZ, u = q / SZ;
  return (texture(uHands, u).r * 2.0 + texture(uHands, u + vec2(e.x, 0.0)).r + texture(uHands, u - vec2(e.x, 0.0)).r
        + texture(uHands, u + vec2(0.0, e.y)).r + texture(uHands, u - vec2(0.0, e.y)).r) / 6.0;
}
vec3 blur5(vec2 q) {
  vec2 e = vec2(3.0);
  return (tap(q) * 2.0 + tap(q + vec2(e.x, 0.0)) + tap(q - vec2(e.x, 0.0)) + tap(q + vec2(0.0, e.y)) + tap(q - vec2(0.0, e.y))) / 6.0;
}
void main() {
  vec2 px = vUv * SZ;
  float pxs = SZ.x / uSrcSize.x;                  // video px per output px (1 at video res, < 1 on screen)
  float aa = max(pxs, 0.3);
  vec3 src = texture(uInput, vUv).rgb;
  vec3 col = src;
  float R = max(uR, 1.0);
  vec2 d = px - uC;
  float dist = length(d);
  if (uMode > 0.5 && dist > R * 1.6) discard;
  float rr = dist / R;
  vec2 nd = d / max(dist, 1e-3);

  // soft drop shadow, cast down and slightly right
  vec2 sc = uC + vec2(6.0, -16.0) * (R / 130.0);
  float sd = length(px - sc) / R;
  float shadow = (1.0 - smoothstep(0.78, 1.32, sd)) * 0.5 * uAlpha;
  float tight = (1.0 - smoothstep(0.96, 1.08, length(px - uC - vec2(1.0, -3.0)) / R)) * 0.25 * uAlpha;
  float hOn = uLive > 0.5 ? texture(uHands, vUv).r : 0.0;     // the real hand stays on top of the glass
  col *= 1.0 - clamp(shadow + tight, 0.0, 0.7) * (1.0 - hOn);

  if (rr < 1.05) {
    // flat magnification across the whole interior (what you see is exactly zoom x what is under it),
    // with only a thin refracting bevel at the rim
    float rim = pow(smoothstep(0.88, 1.0, rr), 1.4);
    float k = mix(1.0 / uZoom, mix(1.0 / uZoom, 1.0, 0.4), rim);
    float scan = clamp(uScan, 0.0, 1.0);
    vec2 sdir = normalize(vec2(1.0, 0.35));
    float sl = dot(d / R, sdir);
    float sx = mix(-1.25, 1.25, scan);
    float mk = scan >= 1.0 ? 1.0 : 1.0 - smoothstep(-0.05, 0.05, sl - sx);   // 1 behind the sweep line
    float enh = mix(uEnhPrev, uEnh, mk);

    vec2 q = uC + d * k;                          // video px, y-up (same space as vUv * SZ)
    // depth-aware chromatic edge: stronger at the bevel and over near objects / depth discontinuities
    float dc = dep(q);
    float dg = abs(dep(q + vec2(2.5, 0.0)) - dep(q - vec2(2.5, 0.0))) + abs(dep(q + vec2(0.0, 2.5)) - dep(q - vec2(0.0, 2.5)));
    float ca = (0.002 + 0.012 * rim) * (0.6 + 0.9 * dc) + min(dg, 0.3) * 0.05 * enh;
    if (uLive > 0.5) ca = 0.0012 + 0.006 * rim;      // stand-in depth means nothing on a webcam; keep the fringe clean
    if (uLow > 0.5) ca = 0.0;

    vec2 qw = q;

    vec3 c = cubic(qw);
    if (ca > 0.012) {
      vec2 dr = d * k * ca, db = -d * k * ca;
      c = vec3(cubic(qw - dr).r, c.g, cubic(qw - db).b);
    }
    // contrast-adaptive sharpening (CAS-style) on the bicubic result, in SOURCE pixels: sharpens real
    // edges without ringing or amplifying compression blocks
    vec3 n1, n2, n3, n4;
    if (uLow > 0.5) { n1 = tap(qw + vec2(1.0, 0.0)); n2 = tap(qw - vec2(1.0, 0.0)); n3 = tap(qw + vec2(0.0, 1.0)); n4 = tap(qw - vec2(0.0, 1.0)); }
    else { n1 = cubic(qw + vec2(1.0, 0.0)); n2 = cubic(qw - vec2(1.0, 0.0)); n3 = cubic(qw + vec2(0.0, 1.0)); n4 = cubic(qw - vec2(0.0, 1.0)); }
    vec3 mn = min(c, min(min(n1, n2), min(n3, n4)));
    vec3 mx = max(c, max(max(n1, n2), max(n3, n4)));
    vec3 amp = sqrt(clamp(min(mn, 2.0 - mx) / max(mx, vec3(1e-4)), 0.0, 1.0));
    vec3 w = -amp * (uLive > 0.5 ? mix(0.15, 0.225, enh) : mix(0.11, 0.2, enh));   // webcams are soft: sharpen a little more (stay under 0.25)
    vec3 lc = (c + (n1 + n2 + n3 + n4) * w) / (1.0 + 4.0 * w);
    lc = clamp(lc, 0.0, 1.0);
    if (uLive > 0.5) {
      // do not magnify the hand holding the loupe: where the magnified sample lands on the hand mask, fall back
      // to a softer, much weaker zoom (a blurred, near 1x view) instead of a giant finger
      float hm = hmask(q);
      float k2 = mix(k, 1.0, 0.65);
      vec2 q2 = uC + d * k2;
      float hm2 = hmask(q2);
      vec3 cf = blur5(q2);
      float hw = smoothstep(0.1, 0.65, max(hm, hm2 * 0.8));
      lc = mix(lc, cf, hw);
    }
    // enhance: slight contrast + vibrance
    lc = (lc - 0.5) * (1.0 + 0.06 * enh) + 0.5;
    float l = luma(lc);
    lc = mix(vec3(l), lc, 1.0 + 0.1 * enh);
    // glass tint + vignette
    lc *= vec3(0.99, 1.0, 1.01);
    lc *= 1.02 - 0.22 * smoothstep(0.62, 1.0, rr) - 0.16 * smoothstep(0.9, 1.0, rr);
    // bevel / rim lighting
    vec2 Ld = normalize(vec2(-0.55, 0.83));
    float ld = dot(nd, Ld);
    float band = smoothstep(0.9, 0.985, rr);
    lc += vec3(1.0, 0.98, 0.95) * band * pow(max(ld, 0.0), 2.5) * 0.5;
    lc += vec3(0.6, 0.8, 1.0) * band * pow(max(-ld, 0.0), 3.0) * 0.16;
    lc *= 1.0 - band * 0.18 * (1.0 - max(ld, 0.0));
    lc += vec3(0.8, 0.9, 1.0) * smoothstep(0.55, 1.0, rr) * 0.03;
    // specular highlights: crescent along the top-left rim + a small window blob that lags the motion
    float arc = pow(max(ld, 0.0), 7.0) * (1.0 - smoothstep(0.0, 0.05, abs(rr - 0.875)));
    lc += vec3(1.0) * arc * 0.5;
    vec2 hb = uC + vec2(-0.42, 0.44) * R - uVel * 0.012;
    vec2 hq = (px - hb) / R;
    hq = vec2(hq.x * 1.0 + hq.y * 0.45, hq.y * 1.9);
    lc += vec3(1.0) * (1.0 - smoothstep(0.0, 0.1, length(hq))) * 0.22;
    vec2 hb2 = uC + vec2(0.36, -0.5) * R;
    lc += vec3(1.0) * (1.0 - smoothstep(0.0, 0.05, length((px - hb2) / R * vec2(1.0, 2.2)))) * 0.1;
    // enhance sweep: a bright scanning line with a faint trailing wash
    if (scan < 1.0) {
      float dl = sl - sx;
      float line = exp(-dl * dl / 0.0018);
      float wash = exp(-max(-dl, 0.0) * 5.0) * step(dl, 0.0) * 0.12;
      float fade = sin(scan * 3.14159);
      lc += vec3(0.55, 0.9, 1.0) * (line * 0.9 + wash) * fade;
    }
    // thin outline
    float edgePx = abs(dist - R);
    lc = mix(lc, vec3(0.04, 0.05, 0.07), (1.0 - smoothstep(0.0, 1.4 * aa, edgePx - 0.3)) * 0.55);
    lc += vec3(1.0) * (1.0 - smoothstep(0.0, 1.1 * aa, abs(dist - R + 2.2))) * 0.3 * (0.4 + 0.6 * max(ld, 0.0));
    if (uLive > 0.5) {
      // clean glass rim, readable at 960x540: a bright bevel band with a dark outer keyline and a soft halo
      float rw = 5.0;
      float inBand = smoothstep(R - rw - aa, R - rw + aa, dist) * (1.0 - smoothstep(R - aa, R, dist));
      float lit = 0.55 + 0.45 * ld;
      vec3 glass = mix(vec3(0.62, 0.72, 0.8), vec3(1.0), clamp(lit, 0.0, 1.0));
      lc = mix(lc, glass, inBand * 0.72);
      lc = mix(lc, vec3(0.03, 0.04, 0.06), (1.0 - smoothstep(0.0, 1.6 * aa, abs(dist - R + 0.9))) * 0.75);
      lc += vec3(1.0) * (1.0 - smoothstep(0.0, 1.2 * aa, abs(dist - R + rw))) * 0.28;
      // the real hand on top of the rim (the audience sees the hand hold the loupe)
      lc = mix(lc, src, hOn * smoothstep(0.7, 0.9, rr));
    }
    float cover = 1.0 - smoothstep(R - aa, R + aa * 0.6, dist);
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
  tagline: 'Hold up a glass loupe',
  hints: [
    { gesture: 'pinch-drag', text: 'Pinch to hold the loupe', mouse: 'Hold click for loupe' },
    { gesture: 'two-hand', text: 'Spread hands to zoom', mouse: 'Scroll to zoom' },
    { gesture: 'palm', text: 'Hold palm to dismiss', mouse: 'Press Z to dismiss' },
  ],
  create(engine, ctx) {
    const W = engine.size.w, H = engine.size.h;
    const params = [
      { id: 'zoom', label: 'Zoom', min: 1.5, max: 3, step: 0.05, value: 2 },
      { id: 'size', label: 'Size', min: 70, max: 230, step: 1, value: 128 },
      { id: 'enhance', label: 'Enhance', min: 0, max: 1, step: 1, value: 1 },
    ];
    const P = (id) => params.find((p) => p.id === id).value;
    const now = () => performance.now() / 1000;

    let held = false, twohand = false, wheelUntil = 0;
    let alpha = 0, appear = 0;
    let pos = [0.5, 0.5], target = [0.5, 0.5], vel = [0, 0];
    let zoomSm = P('zoom'), zoomAtStart = 2;
    let scan = 1, enhPrev = 1, savedIn = null, savedOut = null, savedFrame = -1, lastVel = [0, 0];
    let savedU = null;
    let pinUntil = 0, pinSpan = 1;   // camera mode: the loupe stays where you left it for a few seconds
    const live = () => engine.source === 'camera';
    const PIN_HOLD = 4.0, PIN_FADE = 1.2;
    const pin = () => { if (live()) { pinSpan = PIN_HOLD + PIN_FADE; pinUntil = now() + pinSpan; } };
    let lastT = 0, pulse = 0, gauge = 0.5, gaugeKnown = false;
    let depthT = null;   // 1x1 float target holding the depth under the lens, read back never; used by the overlay shader

    const inst = {
      params,
      setParam(id, v) {
        const p = params.find((x) => x.id === id);
        if (!p) return;
        if (id === 'enhance' && v !== p.value) { enhPrev = p.value; scan = 0; }
        p.value = v;
      },
      activate() {},
      deactivate() { held = false; twohand = false; },
      onPointer(ev) {
        if (ev.type === 'down') {
          if (alpha < 0.05) { pos = [ev.x, ev.y]; vel = [0, 0]; enhPrev = 0; scan = 0; }   // recall right at the hand, with an enhance sweep
          target = [ev.x, ev.y];
          held = true; pulse = 1;
        } else if (ev.type === 'move' && held) target = [ev.x, ev.y];
        else if (ev.type === 'up') {
          if (!ev.cancelled) { if (held) pin(); held = false; }
          else if (!twohand) { if (held) pin(); held = false; }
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
          twohand = false; held = false; pin();
        } else if (ev.type === 'wheel') {
          const p = params[0];
          p.value = clamp(p.value * Math.pow(1.1, -ev.delta), p.min, p.max);
          const h = engine.input.primary;
          if (alpha < 0.05 && h) { pos = [h.x, h.y]; target = [h.x, h.y]; vel = [0, 0]; }
          wheelUntil = now() + 1.6;
        } else if (ev.type === 'palm-hold') { held = false; wheelUntil = 0; pinUntil = 0; }
      },
      isActiveLayer() { return alpha > 0.004 || held || twohand || now() < wheelUntil || now() < pinUntil; },
      render(c) {
        const t = now();
        const dt = lastT ? Math.min(0.05, t - lastT) : 1 / 60;
        lastT = t;
        const pinLeft = live() ? pinUntil - t : 0;
        if (held || twohand) pinUntil = 0;
        const pinned = !(held || twohand) && pinLeft > 0 && t >= wheelUntil;
        const want = held || twohand || t < wheelUntil || pinLeft > 0;
        // pinned: full strength for a few seconds, then ease out over ~1 s
        const aT = pinned ? clamp(pinLeft / PIN_FADE, 0, 1) : (want ? 1 : 0);
        alpha += (aT - alpha) * (1 - Math.exp(-dt * (want ? (pinned ? 9 : 16) : 5.5)));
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
        scan = Math.min(1, scan + dt / 0.85);
        const s = 0.72 + 0.28 * ease(clamp(appear, 0, 1));
        const lensU = {
          uC: [pos[0] * W, (1 - pos[1]) * H], uR: P('size') * s, uAlpha: ease(clamp(alpha, 0, 1)),
          uZoom: zoomSm, uEnh: P('enhance'), uEnhPrev: enhPrev, uScan: scan, uVel: vel, uMode: 0, uSrcSize: [W, H],
          uLive: live() ? 1 : 0, uLow: engine.quality === 'low' ? 1 : 0,
        };
        c.draw(c.program(LENS_FS), { uInput: c.input, ...lensU });
        savedIn = c.input; savedOut = c.output.tex; savedFrame = c.frameId; savedU = lensU;
      },
      overlay(c) {
        pulse = Math.max(0, pulse - c.dt * 2.5);
        const R = P('size');
        const a = ease(clamp(alpha, 0, 1));
        if (alpha > 0.01 && savedU && savedIn && c.input === savedOut && c.size) {
          // redraw the glass at full canvas resolution on top of the video-res pass: bicubic detail stays
          // crisp on hi-dpi screens instead of being bilinear-stretched from 960x540
          c.draw(c.program(LENS_FS), { uInput: savedIn, ...savedU, uMode: 1, uSrcSize: [c.output.w, c.output.h] }, c.output, { blend: 'none' });
        }
        if (alpha > 0.01 && !live()) {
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
      reset() { held = false; twohand = false; wheelUntil = 0; pinUntil = 0; },
      dispose() {},
    };
    return inst;
  },
};
