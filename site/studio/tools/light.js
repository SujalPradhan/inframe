// Hand Light — your open hand is a real 3D light inside the video.
// The scene sinks into a moody night grade; the hand's x/y place a lamp on the picture and its depth
// (palm size / mouse wheel) sets how far the lamp hovers from the surfaces. Surface normals come from
// the depth map (smoothed derivative-of-gaussian), shading is wrapped diffuse + soft Blinn specular with
// inverse-square falloff, soft height-field shadows, light-shafts and a halo. Things nearer than the lamp
// are lit from behind (rim light). Pinch drops the lamp (6 max, each a different colour), roll the wrist
// to change colour, hold the palm to clear.
const MAXP = 6;            // placed lights
const MAXL = MAXP + 1;     // + the held one
const GMAX = 90;           // gradient encode range (depth units per uv)
const FADE_S = 0.9;        // night grade fade
const NH = 480, NV = 270;  // half-res lighting buffers

// ---------- shaders ----------

// smoothed depth + gradient (derivative-of-gaussian, 5x5)
const NORMAL_FS = `
uniform sampler2D uDepth;
uniform float uStride;
const float GMAX = ${GMAX.toFixed(1)};
float enc(float g) { return sign(g) * sqrt(min(abs(g) / GMAX, 1.0)) * 0.5 + 0.5; }
void main() {
  vec2 tx = vec2(1.0 / 960.0, 1.0 / 540.0) * uStride;
  float sx = 0.0, sy = 0.0, sw = 0.0, sd = 0.0, ix = 0.0, iy = 0.0;
  for (int j = -2; j <= 2; j++) for (int i = -2; i <= 2; i++) {
    float fi = float(i), fj = float(j);
    float w = exp(-(fi * fi + fj * fj) / 2.4);
    float d = texture(uDepth, vUv + vec2(fi, fj) * tx).r;
    sx += fi * w * d; sy += fj * w * d; sd += w * d; sw += w;
    ix += fi * fi * w; iy += fj * fj * w;
  }
  float gu = (sx / ix) / tx.x, gv = (sy / iy) / tx.y;
  outColor = vec4(enc(gu), enc(gv), sd / sw, 1.0);
}`;

const COMMON_LIGHT = `
const float GMAX = ${GMAX.toFixed(1)};
uniform sampler2D uNorm;
uniform int uN;
uniform vec3 uLP[${MAXL}];      // x, y (GL uv), z (depth units, 1 = nearest to the camera)
uniform vec3 uLC[${MAXL}];      // rgb * intensity
uniform float uK, uAspect;
float dec(float e) { float s = (e - 0.5) * 2.0; return sign(s) * s * s * GMAX; }
vec3 normalAt(vec2 uv, out float s) {
  vec4 nm = texture(uNorm, uv);
  s = nm.b;
  vec2 g = vec2(dec(nm.r), dec(nm.g));
  vec2 gw = vec2(g.x / uAspect, g.y) * uK;
  return normalize(vec3(-gw, 1.0));
}
vec3 lightPos(int i) { return vec3(uLP[i].x * uAspect, uLP[i].y, uLP[i].z * uK); }
`;

// irradiance (rgb) + average shadow visibility (a), half-res
const IRR_FS = `
#include common
${COMMON_LIGHT}
uniform float uR0, uBump;
uniform int uShTaps;   // shadow taps: 6 high, 3 low
void main() {
  float s; vec3 n = normalAt(vUv, s);
  vec3 P = vec3(vUv.x * uAspect, vUv.y, s * uK);
  vec3 E = vec3(0.0); float vs = 0.0, vw = 1e-4;
  float jit = hash12(gl_FragCoord.xy);
  for (int i = 0; i < ${MAXL}; i++) {
    if (i >= uN) break;
    vec3 L = lightPos(i);
    vec3 D = L - P;
    float d2 = dot(D, D), dist = sqrt(d2);
    vec3 ld = D / max(dist, 1e-4);
    float atten = 1.0 / (1.0 + d2 / (uR0 * uR0));
    atten *= 1.0 - smoothstep(1.7, 3.8, dist / uR0);
    float nd = mix(ld.z, dot(n, ld), uBump);
    float front = smoothstep(-0.04, 0.12, ld.z);
    float diff = max((nd + 0.25) / 1.25, 0.0) * front;
    // soft height-field shadow
    float vis = 1.0;
    if (diff > 0.001 && atten > 0.004) {
      for (int j = 0; j < 6; j++) {
        if (j >= uShTaps) break;
        float t = 0.06 + 0.9 * (float(j) + jit) / float(uShTaps);
        vec3 q = P + D * t;
        float terr = texture(uNorm, vec2(q.x / uAspect, q.y)).b * uK;
        vis = min(vis, smoothstep(-0.02, 0.05, q.z - terr + 0.025));
      }
    }
    // rim: surface in front of the lamp, edge facing it
    vec2 nxy = n.xy;
    float edge = smoothstep(0.08, 0.7, 1.0 - n.z);
    float facing = max(dot(normalize(nxy + vec2(1e-4)), normalize(D.xy + vec2(1e-4))), 0.0);
    float behind = 1.0 - front;
    float rim = edge * facing * behind * 1.8;
    E += uLC[i] * atten * (diff * vis + rim);
    float w = atten * (diff + 0.02);
    vs += vis * w; vw += w;
  }
  outColor = vec4(E, vs / vw);
}`;

// halo + volumetric shafts, half-res
const HALO_FS = `
#include common
${COMMON_LIGHT}
uniform float uGlow, uTime;
uniform int uShaftTaps;   // 10 high, 5 low
uniform sampler2D uInput;
void main() {
  float s; normalAt(vUv, s);
  // local scene brightness: glow lives in lit/bright areas, dark areas keep their blacks
  vec2 bt = vec2(14.0 / 960.0, 14.0 / 540.0);
  float lb = (luma(texture(uInput, vUv).rgb) * 2.0 + luma(texture(uInput, vUv + bt).rgb) + luma(texture(uInput, vUv - bt).rgb)
            + luma(texture(uInput, vUv + bt * vec2(1.0, -1.0)).rgb) + luma(texture(uInput, vUv - bt * vec2(1.0, -1.0)).rgb)) / 6.0;
  float sceneK = 0.24 + 0.76 * smoothstep(0.02, 0.38, lb);
  float jit = hash12(gl_FragCoord.xy + 7.0);
  vec3 H = vec3(0.0);
  for (int i = 0; i < ${MAXL}; i++) {
    if (i >= uN) break;
    vec2 lu = uLP[i].xy; float zl = uLP[i].z;
    vec2 dv = (lu - vUv) * vec2(uAspect, 1.0);
    float r = length(dv);
    float sz = 0.016 + 0.02 * zl;
    float core = exp(-pow(r / sz, 1.2)) * 1.6;
    float bloom = 1.0 / (1.0 + pow(r / (sz * 4.0), 2.0)) * 0.26;
    float wide = exp(-r / 0.22) * 0.05;
    float occ = smoothstep(zl - 0.03, zl + 0.07, s);        // surface nearer than the lamp hides the glow
    float vis = mix(1.0, 0.18, occ);
    // light shafts: march from the pixel to the lamp, count open samples
    float open = 0.0;
    for (int j = 0; j < 10; j++) {
      if (j >= uShaftTaps) break;
      float t = (float(j) + jit) / float(uShaftTaps);
      vec2 su = mix(vUv, lu, t);
      float sd = texture(uNorm, su).b;
      open += 1.0 - smoothstep(zl - 0.03, zl + 0.07, sd);
    }
    open /= float(uShaftTaps);
    float shaft = pow(open, 2.2) * (1.0 / (1.0 + pow(r / 0.30, 2.0))) * 0.22;
    float mist = 0.85 + 0.3 * vnoise(vUv * vec2(9.0, 5.0) + vec2(uTime * 0.05, 0.0));
    vec3 c = uLC[i];
    float li = max(max(c.r, c.g), c.b) + 1e-3;
    vec3 tint = c / li;
    float amt = ((bloom + wide) * vis + shaft * mist * mix(0.6, 1.0, 1.0 - occ)) * sceneK;
    H += tint * min(li, 2.0) * amt + mix(tint, vec3(1.0), 0.75) * core * min(li, 2.0) * mix(1.0, 0.35, occ) * mix(0.55, 1.0, sceneK);
  }
  outColor = vec4(H * uGlow, 1.0);
}`;

const COMPOSITE_FS = `
#include common
${COMMON_LIGHT}
uniform sampler2D uInput, uIrr, uHalo;
uniform float uDark, uFade, uBright, uR0, uBump, uTime;
void main() {
  vec3 col = texture(uInput, vUv).rgb;
  float L0 = luma(col);
  // ---- night grade
  float dk = uDark * uFade;
  vec3 desat = mix(col, vec3(L0) * vec3(0.72, 0.88, 1.18), 0.45 * dk);
  vec3 amb = mix(vec3(1.0), vec3(0.15, 0.20, 0.34), dk);
  vec3 base = pow(max(desat, 0.0), vec3(1.0 + 0.35 * dk)) * amb;
  vec2 vq = (vUv - 0.5) * vec2(uAspect, 1.0);
  base *= 1.0 - dk * 0.45 * smoothstep(0.25, 1.1, length(vq));
  // ---- lights
  vec4 ir = texture(uIrr, vUv);
  float s; vec3 n = normalAt(vUv, s);
  vec3 P = vec3(vUv.x * uAspect, vUv.y, s * uK);
  vec3 spec = vec3(0.0);
  float gloss = 0.25 + 1.0 * smoothstep(0.15, 0.8, L0);
  for (int i = 0; i < ${MAXL}; i++) {
    if (i >= uN) break;
    vec3 D = lightPos(i) - P;
    float d2 = dot(D, D);
    vec3 ld = D * inversesqrt(max(d2, 1e-6));
    vec3 h = normalize(ld + vec3(0.0, 0.0, 1.0));
    float atten = 1.0 / (1.0 + d2 / (uR0 * uR0));
    atten *= 1.0 - smoothstep(1.7, 3.8, sqrt(d2) / uR0);
    float sp = pow(max(dot(n, h), 0.0), 22.0) * smoothstep(-0.02, 0.15, ld.z);
    spec += uLC[i] * sp * atten;
  }
  spec *= gloss * 0.55 * ir.a * uBright * uBump;
  // light multiplies the surface colour in linear space with a hue-preserving shoulder; halo is gated by surface brightness
  vec3 linC = pow(max(col, 0.0), vec3(2.2));
  vec3 sumL = pow(max(base, 0.0), vec3(2.2)) + linC * ir.rgb * uBright * 2.6 + spec * spec * 0.6;
  float mL = max(max(sumL.r, sumL.g), sumL.b);
  sumL *= (1.0 + mL * 0.18) / (1.0 + mL * 0.55);
  vec3 c = pow(sumL, vec3(1.0 / 2.2));
  vec3 haloC = texture(uHalo, vUv).rgb * (0.12 + 0.88 * smoothstep(0.02, 0.3, L0 + luma(ir.rgb) * 0.15));
  c += haloC * (1.0 - 0.6 * clamp(luma(c), 0.0, 1.0));
  // fade in/out as a whole
  vec3 outc = mix(col, c, smoothstep(0.0, 1.0, uFade));
  outColor = vec4(outc, 1.0);
}`;


// Live camera mode: a warm lamp in your palm. Cheap single full-res pass: room dims, the person (uPerson) gets
// the light with a soft falloff, walls get less, skin gets a gentle specular lift, the hand glows.
const LIVE_FS = `
#include common
uniform sampler2D uInput, uPerson, uHands;
uniform int uN;
uniform vec3 uLP[${MAXL}];
uniform vec3 uLC[${MAXL}];
uniform float uDim, uR, uBright, uAspect;
void main() {
  vec3 col = texture(uInput, vUv).rgb;
  float person = smoothstep(0.15, 0.85, texture(uPerson, vUv).r);
  float hands = texture(uHands, vUv).r;
  vec3 lin = pow(max(col, 0.0), vec3(2.2));
  float L0 = luma(col);
  // ambient: the room sinks, you sink less; slight cool cast so the lamp reads warm
  vec3 amb = pow(mix(vec3(1.0 - uDim), vec3(1.0 - uDim * 0.55), person), vec3(2.2));   // dim in display space
  amb *= mix(vec3(1.0), vec3(0.93, 0.97, 1.06), clamp(uDim * 1.6, 0.0, 1.0));
  vec3 E = vec3(0.0), S = vec3(0.0), G = vec3(0.0);
  for (int i = 0; i < ${MAXL}; i++) {
    if (i >= uN) break;
    vec2 dv = (vUv - uLP[i].xy) * vec2(uAspect, 1.0);
    float d = length(dv);
    float R = uR * (0.7 + 0.6 * uLP[i].z);
    float q = 1.0 + (d * d) / (R * R);
    float a = 1.0 / (q * sqrt(q));
    a *= 1.0 - smoothstep(2.0 * R, 4.5 * R, d);
    vec3 lc = uLC[i];
    E += lc * a * mix(0.30, 1.1, person);
    S += lc * a * a * a * person * 0.16 * (0.5 + L0);          // soft sheen on skin
    float core = exp(-d * d / (R * R * 0.05));
    float bloom = exp(-d / (R * 0.45));
    G += lc * (hands * (core * 0.9 + a * a * 0.4) + core * 0.16 + bloom * 0.05);
  }
  vec3 sum = lin * amb + lin * E * uBright * 1.7 + (S + G) * uBright * 0.55;
  float m = max(max(sum.r, sum.g), sum.b);
  if (m > 0.75) sum *= (0.75 + 0.25 * tanh((m - 0.75) / 0.25)) / m;    // soft shoulder, no clipping
  vec3 c = pow(sum, vec3(1.0 / 2.2));
  c += (hash12(gl_FragCoord.xy + fract(uDim * 7.0) * 31.0) - 0.5) / 255.0;   // dither against banding
  outColor = vec4(c, 1.0);
}`;

const OVERLAY_FS = `
#include common
uniform int uN;
uniform vec3 uMP[${MAXL}];   // x, y (GL uv), radius (video px)
uniform vec4 uMC[${MAXL}];   // rgb, alpha
uniform vec2 uVideo;
uniform float uTick;         // held-light colour phase 0..1
uniform float uPulse;        // drop pulse 0..1
uniform vec2 uResolution;
void main() {
  vec2 px = vUv * uResolution;
  float k = uResolution.x / uVideo.x;
  vec4 acc = vec4(0.0);
  for (int i = 0; i < ${MAXL}; i++) {
    if (i >= uN) break;
    vec2 c = uMP[i].xy * uResolution;
    float r = uMP[i].z * k;
    float d = length(px - c);
    float a = uMC[i].a;
    vec3 col = uMC[i].rgb;
    float ring = smoothstep(1.6, 0.0, abs(d - r));
    float halo = smoothstep(7.0, 0.0, abs(d - r)) * 0.18;
    float dot0 = 1.0 - smoothstep(1.5, 3.4, d);
    float v = max(ring * 0.9, max(halo, dot0 * 0.9));
    if (i == uN - 1) {   // held light: z ring + colour ticks + drop pulse
      float ang = atan(px.y - c.y, px.x - c.x);
      float rt = r * 1.32;
      float tick = 0.0;
      for (int t = 0; t < 12; t++) {
        float ta = float(t) / 12.0 * 6.2831853;
        float da = abs(atan(sin(ang - ta), cos(ang - ta)));
        float on = smoothstep(0.045, 0.0, da) * smoothstep(2.2, 0.0, abs(d - rt)) ;
        float lead = 1.0 - smoothstep(0.0, 0.12, abs(fract(uTick * 12.0 / 12.0 * 1.0) - 0.0));
        tick += on * 0.55;
      }
      float sel = pow(0.5 + 0.5 * cos(ang - uTick * 6.2831853), 6.0);
      float arc = smoothstep(2.4, 0.0, abs(d - rt)) * sel;
      float pr = r * (1.0 + uPulse * 1.6);
      float pulse = smoothstep(2.5, 0.0, abs(d - pr)) * uPulse;
      v = max(v, max(tick * 0.5, max(arc, pulse)));
    }
    acc = max(acc, vec4(col, v * a));
  }
  outColor = vec4(acc.rgb, acc.a);
}`;

// ---------- helpers ----------
const STOPS = [
  [1.0, 0.58, 0.24],   // tungsten amber
  [1.0, 0.80, 0.52],   // warm white
  [0.80, 0.90, 1.0],   // cool white
  [0.32, 0.78, 1.0],   // ice cyan
  [0.52, 0.44, 1.0],   // violet
  [1.0, 0.34, 0.76],   // magenta
  [1.0, 0.40, 0.28],   // coral
];
function colorAt(u) {
  u = ((u % 1) + 1) % 1;
  const f = u * STOPS.length, i = Math.floor(f), t = f - i;
  const s = t * t * (3 - 2 * t);
  const a = STOPS[i % STOPS.length], b = STOPS[(i + 1) % STOPS.length];
  return [a[0] + (b[0] - a[0]) * s, a[1] + (b[1] - a[1]) * s, a[2] + (b[2] - a[2]) * s];
}
const hash1 = (n) => { const s = Math.sin(n * 127.1 + 311.7) * 43758.5453; return s - Math.floor(s); };
function vnoise1(x) {
  const i = Math.floor(x), f = x - i, s = f * f * (3 - 2 * f);
  return hash1(i) * (1 - s) + hash1(i + 1) * s;
}
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const ease = (cur, target, dt, rate) => cur + (target - cur) * (1 - Math.exp(-dt * rate));
const zOf = (z) => clamp(0.05 + 0.8 * z, 0.05, 1.0);   // hand/palm z -> lamp depth (1 = at the camera)

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18h6"/><path d="M10 21h4"/><path d="M12 3a6 6 0 0 0-3.6 10.8c.7.6 1.1 1.4 1.1 2.2h5c0-.8.4-1.6 1.1-2.2A6 6 0 0 0 12 3z"/><path d="M4 8 2.5 7M20 8l1.5-1M12 .8V0"/></svg>';

export default {
  id: 'light',
  name: 'Hand Light',
  icon: ICON,
  tagline: 'Shine a lamp in the dark',
  hints: [
    { gesture: 'palm', text: 'Move open hand to shine', mouse: 'Move mouse to shine' },
    { gesture: 'pinch-drag', text: 'Pinch to drop a light', mouse: 'Click to drop a light' },
    { gesture: 'roll', text: 'Roll wrist for colour', mouse: 'Shift-scroll for colour' },
    { gesture: 'palm', text: 'Hold palm to clear', mouse: 'Press Z to clear' },
  ],
  create(engine, ctx) {
    const params = [
      { id: 'dark', label: 'Darkness', min: 0, max: 1, step: 0.01, value: 0.82 },
      { id: 'bright', label: 'Brightness', min: 0.2, max: 2.5, step: 0.01, value: 1.0 },
      { id: 'reach', label: 'Reach', min: 0.08, max: 0.6, step: 0.01, value: 0.17 },
      { id: 'relief', label: '3D relief', min: 0, max: 1, step: 0.01, value: 0.7 },
      { id: 'glow', label: 'Glow', min: 0, max: 2, step: 0.01, value: 1.0 },
    ];
    const P = (id) => params.find((p) => p.id === id).value;
    const K = 0.55;     // depth -> world height (screen-height units)

    let norm = null, irr = null, halo = null, lastNormFrame = -1;
    let active = false, fade = 0;
    let colorU = 0.06, rollBase = 0, colorBase = 0;
    let mouseZ = 0.5, zOffset = 0, wheelOff = 0;
    const held = { x: 0.5, y: 0.5, z: 0.55, int: 0, tx: 0.5, ty: 0.5 };
    let placed = [];       // {x, y, ref, z, u, born, seed, vis, dying}
    let grab = null, pulse = 0, dropHold = 0;
    const t0 = performance.now();
    const now = () => (performance.now() - t0) / 1000;
    const Lp = new Float32Array(MAXL * 3), Lc = new Float32Array(MAXL * 3);
    const Mp = new Float32Array(MAXL * 3), Mc = new Float32Array(MAXL * 4);

    function ensure() {
      if (norm) return;
      norm = ctx.target(NH, NV, { format: 'rgba16f' });
      irr = ctx.target(NH, NV, { format: 'rgba16f' });
      halo = ctx.target(NH, NV, { format: 'rgba16f' });
      lastNormFrame = -1;
    }

    // current hand state -> held light target (palm centre while open, pinch point while pinching)
    function pointerState() {
      const p = engine.input.primary;
      if (!p || !p.present) return null;
      let x = p.x, y = p.y;
      if (p.source === 'hand' && p.landmarks && p.landmarks.length > 17) {
        const idx = [0, 5, 9, 13, 17];
        let cx = 0, cy = 0;
        for (const i of idx) { cx += p.landmarks[i].x; cy += p.landmarks[i].y; }
        cx /= idx.length; cy /= idx.length;
        const k = clamp((p.pinchStrength - 0.35) / 0.5, 0, 1);
        x = cx + (p.x - cx) * k; y = cy + (p.y - cy) * k;
      }
      const z = p.source === 'hand' ? p.z : mouseZ;
      return { x, y, z: clamp(zOf(z) + zOffset, 0.06, 1.05), open: p.source === 'mouse' || p.palmOpen || p.pinch || p.pinchStrength > 0.2 };
    }

    function lightWorld(l) {
      if (!engine.motion.available) return [l.x, l.y];
      return engine.motion.mapPoint(l.x, l.y, l.ref, engine.motion.frameIndex);
    }

    function drop(x, y, z) {
      const l = { x, y, ref: engine.motion.frameIndex, z, u: colorU, born: now(), seed: Math.random() * 100, vis: 0, dying: false };
      placed.push(l);
      const live = placed.filter((q) => !q.dying);
      if (live.length > MAXP) live[0].dying = true;
      colorU += 0.11 + Math.random() * 0.05;     // next lamp is a slightly different colour
      pulse = 1;
      return l;
    }

    function clearAll() { placed.forEach((l) => { l.dying = true; }); grab = null; }

    const inst = {
      params,
      setParam(id, v) { const p = params.find((x) => x.id === id); if (p) p.value = v; },
      activate() { active = true; },
      deactivate() { active = false; grab = null; },
      onPointer(ev) {
        if (ev.type === 'down') {
          const z = clamp((ev.source === 'hand' ? zOf(ev.z ?? 0.5) : zOf(mouseZ)) + zOffset, 0.06, 1.05);
          // pick up a nearby placed light, otherwise drop a new one
          let best = null, bd = 0.055;
          for (const l of placed) {
            if (l.dying) continue;
            const [lx, ly] = lightWorld(l);
            const d = Math.hypot((lx - ev.x) * 16 / 9, ly - ev.y);
            if (d < bd) { bd = d; best = l; }
          }
          if (best) { grab = best; pulse = 0.6; } else drop(ev.x, ev.y, z);
        } else if (ev.type === 'move' && grab) {
          grab.x = ev.x; grab.y = ev.y; grab.ref = engine.motion.frameIndex;
        } else if (ev.type === 'up') {
          if (grab && !ev.cancelled) {
            grab.x = ev.x; grab.y = ev.y; grab.ref = engine.motion.frameIndex;
            grab.z = clamp((ev.source === 'hand' ? zOf(ev.z ?? 0.5) : zOf(mouseZ)) + zOffset, 0.06, 1.05);
          }
          grab = null;
        }
      },
      onGesture(ev) {
        if (ev.type === 'palm-hold') clearAll();
        else if (ev.type === 'roll') colorU += ev.delta * 0.16;
        else if (ev.type === 'wheel') {
          if (ev.shift) colorU += ev.delta * 0.04;
          else mouseZ = clamp(mouseZ - ev.delta * 0.05, 0.0, 1.0);
        } else if (ev.type === 'twohand-start') colorBase = colorU;
        else if (ev.type === 'twohand-move') colorU = colorBase + (ev.rotation || 0) * 0.16;
      },
      isActiveLayer() { return active || placed.length > 0 || fade > 0.004; },
      render(c) {
        ensure();
        const dt = Math.min(c.dt || 0.016, 0.1);
        const t = now();
        const live = engine.source === 'camera';
        const wantDark = active || placed.some((l) => !l.dying) ? 1 : 0;
        if (!live) {
          fade = ease(fade, wantDark, dt, 1 / (FADE_S * 0.28));
          if (Math.abs(fade - wantDark) < 0.002) fade = wantDark;
        }
        pulse = Math.max(0, pulse - dt * 2.2);

        // held light
        const ps = active ? pointerState() : null;
        if (ps) {
          held.tx = ps.x; held.ty = ps.y;
          if (held.int < 0.02) { held.x = ps.x; held.y = ps.y; held.z = ps.z; }
          held.x = ease(held.x, ps.x, dt, live ? 14 : 22); held.y = ease(held.y, ps.y, dt, live ? 14 : 22);
          held.z = ease(held.z, ps.z, dt, live ? 5 : 8);
        }
        if (live) {
          // lamp swells in over ~0.4 s and fades out over ~0.9 s when the palm leaves; brief tracking drops don't flicker
          const tgt = ps && ps.open ? 1 : ps ? 0.35 : 0;
          held.int = ease(held.int, tgt, dt, tgt > held.int ? 6 : 3.2);
        } else held.int = ease(held.int, ps && ps.open ? 1 : ps ? 0.45 : 0, dt, 7);

        // update placed
        for (const l of placed) l.vis = ease(l.vis, l.dying ? 0 : 1, dt, l.dying ? 7 : 12);
        placed = placed.filter((l) => !(l.dying && l.vis < 0.01));

        // light list
        const list = [];
        const flick = (seed) => {
          const n = (vnoise1(t * 9.0 + seed) - 0.5) * 2, m = (vnoise1(t * 2.3 + seed * 3.1) - 0.5) * 2;
          return 1 + 0.035 * n + 0.02 * m + 0.012 * Math.sin(t * 52 + seed);
        };
        for (const l of placed) {
          if (l.vis < 0.005) continue;
          const [x, y] = lightWorld(l);
          const col = colorAt(l.u);
          const age = t - l.born;
          const flash = 1 + 1.6 * Math.exp(-age * 5.0) * (age < 1.2 ? 1 : 0);
          const g = flick(l.seed) * l.vis * flash;
          list.push({ x, y, z: l.z, c: col, i: g, grabbed: l === grab });
        }
        if (held.int > 0.01) {
          const col = colorAt(colorU);
          list.push({ x: held.x, y: held.y, z: held.z, c: col, i: flick(1.7) * held.int * (1 + 0.5 * pulse), held: true });
        }
        const n = Math.min(list.length, MAXL);
        if (live) {
          const lampOn = Math.max(held.int, ...placed.map((l) => l.vis), 0);
          fade = ease(fade, lampOn, dt, lampOn > fade ? 3 : 2.2);
          if (fade < 0.003 && lampOn === 0) fade = 0;
        }
        for (let i = 0; i < n; i++) {
          const q = list[i];
          Lp[i * 3] = q.x; Lp[i * 3 + 1] = 1 - q.y; Lp[i * 3 + 2] = q.z;
          Lc[i * 3] = q.c[0] * q.i; Lc[i * 3 + 1] = q.c[1] * q.i; Lc[i * 3 + 2] = q.c[2] * q.i;
        }
        inst._list = list; inst._fade = fade;

        if (live) {
          if (n === 0 && fade <= 0) { c.copy(c.input, c.output); return; }
          const lowQ = engine.quality === 'low';
          c.draw(c.program(LIVE_FS), {
            uInput: c.input, uPerson: engine.tex.person, uHands: engine.tex.hands, uN: n, uLP: Lp, uLC: Lc,
            uDim: P('dark') * 0.55 * fade, uR: P('reach') * (lowQ ? 0.95 : 1.0), uBright: P('bright'), uAspect: c.aspect,
          });
          return;
        }
        const relief = P('relief');
        const common = { uN: n, uLP: Lp, uLC: Lc, uK: K, uAspect: c.aspect, uNorm: norm.tex };
        if (c.frameId !== lastNormFrame) {
          lastNormFrame = c.frameId;
          c.draw(c.program(NORMAL_FS), { uStride: 3.0 }, norm);
        }
        c.draw(c.program(IRR_FS), { ...common, uR0: P('reach'), uBump: relief, uShTaps: engine.quality === 'low' ? 3 : 6 }, irr);
        c.draw(c.program(HALO_FS), { ...common, uGlow: P('glow'), uTime: c.time, uInput: c.input, uShaftTaps: engine.quality === 'low' ? 5 : 10 }, halo);
        c.draw(c.program(COMPOSITE_FS), {
          ...common, uInput: c.input, uIrr: irr.tex, uHalo: halo.tex,
          uDark: P('dark'), uFade: fade, uBright: P("bright") * 1.75, uR0: P('reach'), uBump: relief, uTime: c.time,
        });
      },
      overlay(c) {
        const list = inst._list || [];
        const n = Math.min(list.length, MAXL);
        const p = engine.input.primary;
        let k = 0;
        // placed lights: faint markers that brighten when the pointer is near (so you know you can grab them)
        for (const q of list) {
          if (q.held) continue;
          let near = 0;
          if (p && p.present) near = clamp(1 - Math.hypot((q.x - p.x) * 16 / 9, q.y - p.y) / 0.12, 0, 1);
          const a = (q.grabbed ? 1 : 0.22 + 0.7 * near);
          Mp[k * 3] = q.x; Mp[k * 3 + 1] = 1 - q.y; Mp[k * 3 + 2] = 7 + 7 * near;
          const cc = [0.5 + q.c[0] * 0.5, 0.5 + q.c[1] * 0.5, 0.5 + q.c[2] * 0.5];
          Mc[k * 4] = cc[0]; Mc[k * 4 + 1] = cc[1]; Mc[k * 4 + 2] = cc[2]; Mc[k * 4 + 3] = a;
          k++;
        }
        const h = list.find((q) => q.held);
        if (h && active) {
          Mp[k * 3] = h.x; Mp[k * 3 + 1] = 1 - h.y; Mp[k * 3 + 2] = 14 + 26 * h.z;   // ring size shows lamp height
          const cc = [0.55 + h.c[0] * 0.45, 0.55 + h.c[1] * 0.45, 0.55 + h.c[2] * 0.45];
          Mc[k * 4] = cc[0]; Mc[k * 4 + 1] = cc[1]; Mc[k * 4 + 2] = cc[2]; Mc[k * 4 + 3] = 0.9 * clamp(held.int * 1.4, 0, 1);
          k++;
        } else if (k > 0) {
          // keep the held slot (last) well defined: duplicate nothing, mark with a dummy off-screen marker
          Mp[k * 3] = -5; Mp[k * 3 + 1] = -5; Mp[k * 3 + 2] = 1; Mc[k * 4 + 3] = 0; k++;
        }
        if (!k) return;
        c.draw(c.program(OVERLAY_FS), {
          uN: k, uMP: Mp, uMC: Mc, uVideo: [engine.size.w, engine.size.h],
          uTick: ((colorU % 1) + 1) % 1, uPulse: pulse,
        }, c.output, { blend: 'alpha' });
      },
      reset() { clearAll(); },
      dispose() {},
    };
    return inst;
  },
};
