// Focus Pull — point at anything to rack focus onto it. Depth-aware bokeh (gather blur with a hexagonal
// kernel, sized by |depth - focusDepth| x aperture), foreground-bleed guarded. The focus depth is looked
// up and eased entirely on the GPU: a 1x1 render target samples the depth under the hand and eases to it,
// and every later pass reads that texel (no readbacks). Param "miniature" = tilt-shift with juicy colours.

// half-res colour + depth (half float). A texel on a silhouette does not average the two sides: it keeps
// the MOST out-of-focus layer (the in-focus side is drawn from the full-res frame anyway), so the blur
// never smears in-focus colours into the bokeh around them and its depth is never a mid value.
const DOWN_FS = `
uniform sampler2D uInput, uDepth;
__COC__
void main() {
  float f = texelFetch(uFocus, ivec2(0), 0).r;
  vec2 t = 0.5 / vec2(960.0, 540.0);
  vec3 cs[4]; float ds[4];
  float best = -1.0, dRef = 0.0;
  for (int i = 0; i < 4; i++) {
    vec2 o = vec2(i & 1, i >> 1) * 2.0 - 1.0;
    vec2 uv = vUv + o * t;
    cs[i] = textureLod(uInput, uv, 0.0).rgb;
    ds[i] = textureLod(uDepth, uv, 0.0).r;
    float k = cocAt(ds[i], uv, f);
    if (k > best + 0.05) { best = k; dRef = ds[i]; }
  }
  vec3 c = vec3(0.0); float d = 0.0, n = 0.0;
  for (int i = 0; i < 4; i++) {
    float w = 1.0 - step(0.04, abs(ds[i] - dRef));
    c += cs[i] * w; d += ds[i] * w; n += w;
  }
  outColor = vec4(c / n, d / n);
}`;

// 1x1: sample the depth under the pointer (medoid of 9 taps = robust at edges) and ease towards it
const LOOKUP_FS = `
uniform sampler2D uDepth, uPrev;
uniform vec2 uP;
uniform float uRate, uActive;
void main() {
  float prev = texture(uPrev, vec2(0.5)).r;
  vec2 px = 1.0 / vec2(960.0, 540.0);
  // 5x5-ish window (13 taps: centre + 2 rings), sorted; take the 62nd percentile (depth: 1 = near) so a thin
  // branch / wire under a fingertip still registers instead of being outvoted by the sky behind it
  float s[13];
  s[0] = texture(uDepth, uP).r;
  for (int i = 0; i < 6; i++) {
    float a = float(i) * 1.0471976;
    vec2 dir = vec2(cos(a), sin(a));
    s[i + 1] = texture(uDepth, uP + dir * px * 3.5).r;
    s[i + 7] = texture(uDepth, uP + dir.yx * vec2(1.0, -1.0) * px * 8.0).r;
  }
  for (int i = 1; i < 13; i++) {
    float v = s[i]; int j = i - 1;
    while (j >= 0 && s[j] > v) { s[j + 1] = s[j]; j--; }
    s[j + 1] = v;
  }
  float best = mix(s[7], s[8], 0.4);
  float t = uActive > 0.5 ? best : prev;
  float d = t - prev;
  float st = d * uRate;
  if (abs(d) > 1e-4) st = sign(d) * min(abs(d), max(abs(st), 1.0 / 255.0));  // never stall in 8-bit
  outColor = vec4(prev + st, 0.0, 0.0, 1.0);
}`;

const COC_GLSL = `
uniform sampler2D uFocus;
uniform float uAp, uMini, uFy;
float cocAt(float d, vec2 uv, float f) {
  float cd = max(abs(d - f) - 0.025, 0.0) * 22.0;
  float ct = max(abs(uv.y - uFy) - 0.09, 0.0) * 34.0;
  return uAp * mix(cd, ct, uMini);
}`;

const DOWN_SRC = DOWN_FS.replace('__COC__', COC_GLSL);

const BLUR_FS = `
#include common
uniform sampler2D uSrc;
uniform float uR, uHex;
uniform int uN;   // taps: 40 high, 24 low
${COC_GLSL}
const int N = 40;
void main() {
  float f = texture(uFocus, vec2(0.5)).r;
  vec2 texel = 1.0 / vec2(480.0, 270.0);
  vec4 c0 = texture(uSrc, vUv);
  float coc0 = min(cocAt(c0.a, vUv, f), uR);
  float w0 = 1.0 / (1.0 + coc0 * coc0 * 0.08);
  vec3 acc = c0.rgb * w0; float wsum = w0, cnt = 0.0;
  // a 2x2 rotation pattern instead of per-pixel noise: the depth-aware 2x2 upsample averages it away
  // (per-pixel random rotation left a speckle at 8 bits, worst on the edge of the in-focus subject)
  ivec2 ip = ivec2(gl_FragCoord.xy) & 1;
  float ang0 = float(ip.x + 2 * ip.y) * 0.3926991;
  for (int i = 0; i < N; i++) {
    if (i >= uN) break;
    float r = sqrt((float(i) + 0.5) / float(uN));
    float a = float(i) * 2.39996323 + ang0;
    float hexA = mod(a, PI / 3.0) - PI / 6.0;
    float shape = mix(1.0, 0.8660254 / cos(hexA), uHex);
    vec2 o = vec2(cos(a), sin(a)) * r * uR * shape;
    float dist = length(o);
    vec2 uv = vUv + o * texel;
    vec4 s = texture(uSrc, uv);
    float cs = min(cocAt(s.a, uv, f), uR);
    // taps BEHIND the centre only count as far as the centre itself is blurred (no halo of
    // out-of-focus background over an in-focus foreground)
    if (s.a < c0.a - 0.03) cs = min(cs, coc0 + 0.5);
    float inc = clamp((cs - dist) * 0.8 + 0.5, 0.0, 1.0);
    float w = inc / (1.0 + cs * cs * 0.08);
    w *= 1.0 + 3.0 * smoothstep(0.78, 1.0, luma(s.rgb)) * step(1.5, cs);   // bokeh highlights
    acc += s.rgb * w; wsum += w;
    // near-field: only out-of-focus things IN FRONT of the centre may spill over it
    cnt += inc * step(c0.a + 0.03, s.a) * step(1.0, cs);
  }
  float a = max(smoothstep(0.35, 1.6, coc0), smoothstep(0.6, 5.0, cnt));
  outColor = vec4(acc / wsum, a);
}`;

const COMPOSITE_FS = `
#include common
uniform sampler2D uInput, uBlur, uHalf, uDepth;
uniform float uFade, uTime;
uniform float uPeak;      // 0..1 focus-peaking flash after a rack
${COC_GLSL}
void main() {
  vec3 sharp = texture(uInput, vUv).rgb;
  // depth-aware (joint bilateral) upsample of the half-res blur: only half-res texels at this pixel's own
  // depth contribute, so the in-focus subject never picks up the background's bokeh (and vice versa)
  float d = texture(uDepth, vUv).r;
  vec2 hp = vUv * vec2(480.0, 270.0) - 0.5;
  vec2 f0 = floor(hp), fr = hp - f0;
  vec4 b = vec4(0.0); float ws = 0.0;
  for (int j = 0; j < 2; j++) for (int i = 0; i < 2; i++) {
    ivec2 q = clamp(ivec2(f0) + ivec2(i, j), ivec2(0), ivec2(479, 269));
    float bw = (i == 0 ? 1.0 - fr.x : fr.x) * (j == 0 ? 1.0 - fr.y : fr.y);
    float dd = texelFetch(uHalf, q, 0).a - d;
    float w = bw * (exp(-dd * dd * 1800.0) + 1e-3);
    b += texelFetch(uBlur, q, 0) * w; ws += w;
  }
  b /= ws;
  float f = texelFetch(uFocus, ivec2(0), 0).r;
  // blend: this pixel's own (full-res) circle of confusion, or a nearer blurred object spilling over it
  float a = max(smoothstep(0.35, 1.6, cocAt(d, vUv, f)), smoothstep(0.0, 0.75, b.a));
  vec3 col = mix(sharp, b.rgb, a);
  if (uMini > 0.001) {
    float l = luma(col);
    vec3 m = mix(vec3(l), col, 1.0 + 0.55 * uMini);               // saturated "toy" colours
    m = (m - 0.5) * (1.0 + 0.1 * uMini) + 0.5 + 0.02 * uMini;
    float vig = 1.0 - 0.22 * uMini * smoothstep(0.35, 0.95, length((vUv - 0.5) * vec2(1.2, 1.0)) * 1.2);
    col = mix(col, clamp(m, 0.0, 1.0) * vig, 1.0);
  }
  // soft peaking: a brief glint on crisp, in-focus edges while the lens is hunting
  if (uPeak > 0.01) {
    vec2 px = 1.0 / vec2(960.0, 540.0);
    float e = abs(luma(texture(uInput, vUv + vec2(px.x, 0.0)).rgb) - luma(texture(uInput, vUv - vec2(px.x, 0.0)).rgb))
            + abs(luma(texture(uInput, vUv + vec2(0.0, px.y)).rgb) - luma(texture(uInput, vUv - vec2(0.0, px.y)).rgb));
    col += vec3(1.0, 0.95, 0.5) * smoothstep(0.12, 0.35, e) * (1.0 - a) * uPeak * 0.5;
  }
  outColor = vec4(mix(sharp, col, uFade), 1.0);
}`;

// AF reticle + depth gauge, drawn on the screen (vUv = video rect)
const OVERLAY_FS = `
#include common
uniform sampler2D uDepth, uFocus;
uniform vec2 uP;
uniform float uPresent, uSnap, uDown, uAp, uMini, uPhase, uFade;
uniform vec2 uVideo, uResolution;
float box(vec2 q, float s, float w, float arm) {
  float m = max(q.x, q.y);
  float edge = smoothstep(w + 0.9, w - 0.2, abs(m - s));
  return edge * smoothstep(s - arm - 1.0, s - arm + 0.5, min(q.x, q.y));
}
void main() {
  vec2 px = vUv * uResolution;
  float k = uResolution.x / uVideo.x;
  float f = texture(uFocus, vec2(0.5)).r;
  vec4 col = vec4(0.0);
  vec3 white = vec3(1.0), lock = vec3(0.72, 1.0, 0.42);
  if (uPresent > 0.5) {
    float dp = texture(uDepth, uP).r;
    float err = abs(dp - f);
    float lk = 1.0 - smoothstep(0.012, 0.07, err);
    float breathe = 0.5 + 0.5 * sin(uPhase * 5.0);
    float s = (34.0 + 10.0 * (1.0 - lk) * (0.4 + 0.6 * breathe) + 26.0 * uSnap * uSnap) * k;
    if (uMini > 0.5) s = 34.0 * k;
    vec2 c = uP * uResolution;
    vec2 q = abs(px - c);
    float w = 1.3;
    float br = box(q, s, w, s * 0.42);
    if (uMini > 0.5) {  // tilt-shift: bracket + the focus band
      float bandH = 0.09 * uResolution.y;
      float line = smoothstep(1.4, 0.0, abs(abs(px.y - c.y) - bandH)) * (0.18 + 0.12 * breathe);
      br = max(br, line * smoothstep(0.0, 0.1, 1.0 - abs(vUv.x - 0.5) * 1.6));
    }
    float cross = max(smoothstep(1.1, 0.0, abs(q.x)) * step(q.y, 6.0 * k) * step(2.5 * k, q.y),
                      smoothstep(1.1, 0.0, abs(q.y)) * step(q.x, 6.0 * k) * step(2.5 * k, q.x));
    float dot0 = (1.0 - smoothstep(1.0, 2.2, length(px - c))) * lk;
    float ring = smoothstep(2.0, 0.0, abs(length(px - c) - (1.0 - uSnap) * 70.0 * k)) * uSnap * 0.8;
    vec3 rc = mix(white, lock, lk);
    float a = max(max(br * (0.55 + 0.4 * lk), cross * 0.8), max(dot0, ring));
    col = vec4(rc, a);
    float shadow = smoothstep(4.0, 0.0, abs(max(q.x, q.y) - s)) * 0.25 * br;
    col.a = max(col.a, shadow * 0.0);
  }
  // depth gauge (right edge): far at the top, near at the bottom
  float gx = uResolution.x - 22.0;
  float y0 = 0.22 * uResolution.y, y1 = 0.78 * uResolution.y;
  float yy = (px.y - y0) / (y1 - y0);                  // 0 = near (bottom) .. 1 = far (top)
  if (yy > -0.02 && yy < 1.02) {
    float line = smoothstep(1.0, 0.0, abs(px.x - gx)) * 0.35;
    float tick = step(abs(fract(yy * 10.0 + 0.5) - 0.5), 0.02 * 10.0 / 10.0) * smoothstep(7.0, 0.0, gx - px.x) * step(px.x, gx) * 0.25;
    float fy = y0 + (1.0 - (1.0 - f)) * 0.0;
    float my = y0 + f * (y1 - y0);
    float dofHalf = (0.025 + 1.6 / (22.0 * max(uAp, 0.05))) * (y1 - y0);
    float zone = smoothstep(2.0, 0.0, abs(px.x - gx - 5.0) - 2.5) * step(abs(px.y - my), dofHalf) * 0.45;
    float mk = (1.0 - smoothstep(3.0, 4.5, length(vec2(px.x - gx, px.y - my) * vec2(1.0, 1.0)))) * 1.0;
    float a = max(max(line, tick), max(zone, mk));
    vec3 gc = mix(white, lock, max(zone * 2.0, mk));
    col = vec4(mix(col.rgb, gc, step(col.a, a)), max(col.a, a * 0.9));
  }
  outColor = vec4(col.rgb, col.a * uFade);
}`;

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8V5.5A1.5 1.5 0 0 1 5.500 4H8M16 4h2.500A1.500 1.500 0 0 1 20 5.500V8M20 16v2.500a1.500 1.500 0 0 1-1.500 1.500H16M8 20H5.500A1.500 1.500 0 0 1 4 18.500V16"/><circle cx="12" cy="12" r="3.200"/><path d="M12 8.200V7M12 17v-1.200M8.200 12H7M17 12h-1.200" stroke-width="1.400"/></svg>';

const clamp = (x, a, b) => Math.max(a, Math.min(b, x));

export default {
  id: 'focus',
  name: 'Focus Pull',
  icon: ICON,
  tagline: 'Point to pull focus',
  hints: [
    { gesture: 'point', text: 'Point to focus', mouse: 'Hover to focus' },
    { gesture: 'pinch-drag', text: 'Pinch to lock focus', mouse: 'Click to lock focus' },
    { gesture: 'two-hand', text: 'Spread hands for blur', mouse: 'Scroll for more blur' },
  ],
  create(engine, ctx) {
    const W = engine.size.w, H = engine.size.h;
    const params = [
      { id: 'aperture', label: 'Aperture', min: 0.05, max: 1.5, step: 0.01, value: 0.7 },
      { id: 'miniature', label: 'Miniature', min: 0, max: 1, step: 1, value: 0 },
    ];
    const P = (id) => params.find((p) => p.id === id).value;
    const setP = (id, v) => { const p = params.find((q) => q.id === id); p.value = clamp(v, p.min, p.max); };

    let T = null;          // lazily allocated targets
    let engaged = false, fade = 0, fadeTarget = 1;
    let tx = 0.5, ty = 0.5, px = 0.5, py = 0.5, havePointer = false;
    let fy = 0.5, mini = 0, snap = 0, peak = 0, phase = 0;
    let apStart = 0.7, zStart = 0.5, down = false, lastDown = false, pointerPresent = false;

    function ensure() {
      if (T) return;
      T = {
        half: ctx.target(W / 2, H / 2, { format: 'rgba16f', filter: 'linear' }),
        blur: ctx.target(W / 2, H / 2, { format: 'rgba16f', filter: 'linear' }),
        f: [ctx.target(1, 1, { format: 'r16f', filter: 'nearest' }), ctx.target(1, 1, { format: 'r16f', filter: 'nearest' })],
      };
      T.f.forEach((t) => t.clear([0.5, 0, 0, 1]));
    }

    const inst = {
      params,
      setParam(id, v) { setP(id, v); },
      activate() { ensure(); engaged = true; fadeTarget = 1; },
      deactivate() { down = false; },
      onPointer(ev) {
        if (ev.x != null && ev.y != null) { tx = ev.x; ty = ev.y; havePointer = true; if (!engaged) { engaged = true; fadeTarget = 1; } }
        if (ev.type === 'down') { if (!engaged) { engaged = true; fadeTarget = 1; } down = true; apStart = P('aperture'); zStart = ev.z ?? 0.5; snap = 1; peak = 1; }
        else if (ev.type === 'up') down = false;
        else if (ev.type === 'move' && down && ev.source === 'hand') {
          setP('aperture', apStart * Math.exp(3.2 * ((ev.z ?? 0.5) - zStart)));
        }
      },
      onGesture(ev) {
        if (ev.type === 'palm-hold') inst.reset();
        else if (ev.type === 'wheel') setP('aperture', P('aperture') * Math.pow(1.1, -ev.delta));
        else if (ev.type === 'twohand-start') apStart = P('aperture');
        else if (ev.type === 'twohand-move') setP('aperture', apStart * ev.scale);
      },
      isActiveLayer() { return engaged; },
      render(c) {
        ensure();
        const dt = Math.min(c.dt || 0.016, 0.1);
        phase += dt;
        fade += (fadeTarget - fade) * (1 - Math.exp(-dt * 6));
        if (fadeTarget === 0 && fade < 0.01) { engaged = false; fade = 0; c.copy(c.input, c.output); return; }
        if (fadeTarget === 1 && fade > 0.995) fade = 1;

        // pointer -> focus target
        const p = engine.input.primary;
        pointerPresent = !!(p && p.present);
        if (pointerPresent) { tx = clamp(p.x, 0, 1); ty = clamp(p.y, 0, 1); havePointer = true; }
        const dn = engine.input.pointerDown;
        const kPos = 1 - Math.exp(-dt * 22);
        px += (tx - px) * kPos; py += (ty - py) * kPos;
        const rate = 1 - Math.exp(-dt * (dn ? 14 : 5.5));
        mini += (P('miniature') - mini) * (1 - Math.exp(-dt * 6));
        fy += ((1 - ty) - fy) * (1 - Math.exp(-dt * (dn ? 14 : 6)));
        snap = Math.max(0, snap - dt * 2.4);
        peak = Math.max(0, peak - dt * 0.9);
        lastDown = dn;

        // 1) eased focus depth (1x1)
        c.draw(c.program(LOOKUP_FS), {
          uDepth: engine.tex.depth, uPrev: T.f[0].tex, uP: [px, 1 - py],
          uRate: rate, uActive: havePointer || true ? 1 : 0,
        }, T.f[1]);
        T.f.reverse();

        // 2) half-res colour + depth, 3) gather blur, 4) composite
        const ap = P('aperture');
        const R = Math.min(11, 0.6 * 22 * ap * 1.0 + 1.5);
        const shared = { uFocus: T.f[0].tex, uAp: ap, uMini: mini, uFy: fy };
        c.draw(c.program(DOWN_SRC), { ...shared, uInput: c.input, uDepth: engine.tex.depth }, T.half);
        c.draw(c.program(BLUR_FS), { ...shared, uSrc: T.half.tex, uR: R, uHex: 0.85, uN: engine.quality === 'low' ? 24 : 40 }, T.blur);
        c.draw(c.program(COMPOSITE_FS), {
          ...shared, uInput: c.input, uBlur: T.blur.tex, uHalf: T.half.tex, uDepth: engine.tex.depth, uFade: fade, uPeak: peak,
        });
      },
      overlay(c) {
        if (!T) return;
        c.draw(c.program(OVERLAY_FS), {
          uDepth: engine.tex.depth, uFocus: T.f[0].tex, uP: [px, 1 - py], uPresent: pointerPresent ? 1 : 0,
          uSnap: snap, uDown: down ? 1 : 0, uAp: P('aperture'), uMini: mini > 0.5 ? 1 : 0,
          uPhase: phase, uVideo: [W, H], uFade: fade,
        }, c.output, { blend: 'alpha' });
      },
      reset() { fadeTarget = 0; down = false; },
      dispose() {},
    };
    return inst;
  },
};
