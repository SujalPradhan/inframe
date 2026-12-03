// Portal — pinch and draw a loop in the air; it snaps open into a swirling portal that shows ANOTHER
// clip playing live. Fitted to your stroke (ellipse from second moments), opens with an iris, has a
// noisy energy rim with sparks, depth-aware occlusion (anything nearer than the surface you drew it
// on passes in front), and a little depth parallax inside that follows your hand.
//
// Gestures: pinch & draw a loop (closes itself when the end meets the start, or on release) |
// pinch inside a portal and drag to move it | two hands spread = resize | open palm + wrist roll
// (mouse: shift+wheel) = next / previous clip | hold an open palm = collapse all. Up to 3 portals.
//
// The tool owns its own HTMLVideoElements (one per clip shown, shared between portals showing the
// same clip, max 3 + one preloaded spare). They are paused/disposed whenever no portal needs them
// and on reset / clip change / dispose.
import { drawBrushCursor } from '../engine/brush.js';

const W = 960, H = 540;
const MAX_PORTALS = 3;
const SLOTS = 4;                    // 3 live + 1 that may still be closing
const OPEN_S = 0.8, CLOSE_S = 0.45;
const CLOSE_DIST = 34;              // px: end meets start
const MIN_LOOP_LEN = 230;           // px of stroke before a loop counts
const MIN_DIM = 54;                 // px bbox side of a valid loop
const HUES = [0.52, 0.80, 0.09];    // cyan, magenta, amber
const LIVE_ORDER = ['nature', 'city', 'night', 'travel', 'music', 'edtech'];
const ROLL_STEP = 0.55;             // rad of wrist roll per clip change

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const easeOutBack = (t) => { const c1 = 1.5, c3 = c1 + 1, x = t - 1; return 1 + c3 * x * x * x + c1 * x * x; };
const smooth = (t) => t * t * (3 - 2 * t);
const now = () => performance.now() / 1000;

// ------------------------------------------------------------------ shaders
const PROBE_FS = `
uniform vec2 uPts[32];
uniform sampler2D uDepth;
void main() {
  int i = int(gl_FragCoord.x);
  vec2 p = uPts[i];
  outColor = vec4(texture(uDepth, p).r, 0.0, 0.0, 1.0);
}`;

const COMPOSITE_FS = `
#include common
uniform sampler2D uInput, uDepth, uPerson, uHands;
uniform float uLive, uFlip;   // live camera mode: portal sits behind the person, hands on top; uFlip mirrors the content so it reads right on the call
uniform sampler2D uV0, uV1, uV2, uV3;
uniform int uCount;
uniform vec2 uC[4];      // centre, GL px
uniform vec2 uR[4];      // radii px
uniform vec2 uRot[4];    // cos, sin of the ellipse angle (GL)
uniform vec4 uS[4];      // iris R, depth threshold, flash, seed
uniform vec4 uT[4];      // open t, hover/grab, video live, zoom
uniform vec2 uK[4];      // content centre (GL uv)
uniform float uHue[4];
uniform vec2 uView;      // viewer offset -1..1 (hand position -> parallax)
uniform float uSwirl, uEnergy, uParallax, uTime;

vec3 vidTap(int i, vec2 g) {
  vec2 uv = vec2(clamp(g.x, 0.002, 0.998), clamp((1.0 - g.y) * 0.5, 0.001, 0.499));
  if (i == 0) return textureLod(uV0, uv, 0.0).rgb;
  if (i == 1) return textureLod(uV1, uv, 0.0).rgb;
  if (i == 2) return textureLod(uV2, uv, 0.0).rgb;
  return textureLod(uV3, uv, 0.0).rgb;
}
float vidDepth(int i, vec2 g) {
  vec2 uv = vec2(clamp(g.x, 0.002, 0.998), 0.5 + clamp((1.0 - g.y) * 0.5, 0.001, 0.499));
  if (i == 0) return textureLod(uV0, uv, 0.0).r;
  if (i == 1) return textureLod(uV1, uv, 0.0).r;
  if (i == 2) return textureLod(uV2, uv, 0.0).r;
  return textureLod(uV3, uv, 0.0).r;
}
vec2 rot2(vec2 v, float a) { float c = cos(a), s = sin(a); return vec2(c * v.x - s * v.y, s * v.x + c * v.y); }

float sparks(vec2 q, float r, float edge, float t, float seed, float N, float speed, float px) {
  float ang = atan(q.y, q.x);
  float u = (ang / (2.0 * PI) + 0.5) * N;
  float cell = floor(u), fu = fract(u);
  float h1 = hash12(vec2(cell, seed)), h2 = hash12(vec2(cell + 11.3, seed * 3.1 + N));
  float life = fract(t * speed * (0.55 + 0.9 * h2) + h1);
  float rr = edge + 0.02 + life * (0.22 + 0.34 * h1);
  float aa = 0.3 + 0.4 * h2 + (life - 0.5) * 0.22 * (h1 - 0.5);
  float dTan = (fu - aa) / N * 2.0 * PI * max(r, 0.2);
  float dist = length(vec2(dTan, r - rr));
  float sr = (1.6 + 2.2 * h2) * px;
  return smoothstep(sr, 0.0, dist) * (1.0 - life) * step(0.35, h1 + 0.35 * h2);
}

void main() {
  vec2 res = vec2(960.0, 540.0);
  vec2 p = vUv * res;
  float sceneD = texture(uDepth, vUv).r;
  bool isLv = uLive > 0.5;

  // 1) gravitational pull of the scene toward each portal rim
  vec2 disp = vec2(0.0);
  for (int i = 0; i < 4; i++) {
    if (i >= uCount) break;
    float R = uS[i].x;
    if (R < 0.01) continue;
    vec2 d = p - uC[i];
    vec2 rs = uRot[i];
    vec2 q = vec2(dot(d, rs), dot(d, vec2(-rs.y, rs.x))) / uR[i];
    float r = length(q);
    if (r > R + 0.8) continue;
    float w = exp(-pow((r - R - 0.10) / 0.24, 2.0));
    float amp = (7.0 + 14.0 * uS[i].z + 9.0 * (1.0 - uT[i].x)) * smoothstep(0.0, 0.25, R) * (isLv ? 0.45 : 1.0);
    disp -= normalize(d + 1e-4) * w * amp / res;
  }
  vec3 col = texture(uInput, vUv + disp).rgb;

  // 2) portals, oldest first
  for (int i = 0; i < 4; i++) {
    if (i >= uCount) break;
    float R = uS[i].x;
    if (R < 0.01) continue;
    float thr = uS[i].y, flash = uS[i].z * (isLv ? 0.5 : 1.0), seed = uS[i].w;
    float open = uT[i].x, hov = uT[i].y, live = uT[i].z, zoom = uT[i].w;
    vec2 rad = uR[i];
    vec2 d = p - uC[i];
    vec2 rs = uRot[i];
    vec2 q = vec2(dot(d, rs), dot(d, vec2(-rs.y, rs.x))) / rad;
    float r = length(q);
    if (r > R + 1.0) continue;

    // depth occlusion: things nearer than the surface the portal was drawn on stay in front
    float vis = isLv ? 1.0 : 1.0 - smoothstep(thr, thr + 0.07, sceneD);

    float px = 1.0 / min(rad.x, rad.y);
    vec2 qd = q / max(r, 1e-3);
    float spin = uTime * 0.55 + seed * 6.0;
    float n1 = fbm(rot2(qd, spin) * 1.7 + vec2(uTime * 0.35, -uTime * 0.22) + seed * 9.0);
    float edge = R * (1.0 + (n1 - 0.5) * (0.10 + 0.10 * uEnergy) + 0.015 * hov);
    float dr = r - edge;
    float ang = atan(q.y, q.x);

    // inside: the other clip, with a swirl that is strongest near the rim, plus depth parallax
    float inside = 1.0 - smoothstep(-0.02, 0.012, dr);
    vec3 rimAdd = vec3(0.0);
    vec3 hcol = hsv2rgb(vec3(uHue[i], 0.62, 1.0));
    vec3 hot = mix(hcol, vec3(1.0), 0.72);

    if (inside > 0.001) {
      float rr = min(r / max(edge, 0.05), 1.0);
      float tw = uSwirl * (0.20 * rr * rr + 0.70 * smoothstep(0.6, 1.0, rr)) * (0.8 + 0.2 * sin(uTime * 0.8 + seed * 5.0));
      tw += (1.0 - open) * 6.0 * (1.0 - 0.5 * rr) + flash * 3.2 * (1.0 - rr);
      vec2 dd = rot2(vec2(d.x * (1.0 - 2.0 * uFlip), d.y), tw);
      vec2 g = uK[i] + dd / res * zoom;
      vec2 par = uView * vec2(0.060, 0.042) * uParallax;
      float d0 = vidDepth(i, g);
      vec2 g2 = g - par * (d0 - 0.30);
      float ca = (0.0008 + 0.0035 * rr * rr) * (1.0 + flash);
      vec3 c;
      c.r = vidTap(i, g2 + vec2(ca, 0.0) * 0.7).r;
      vec3 gb = vidTap(i, g2);
      c.g = gb.g; c.b = vidTap(i, g2 - vec2(ca, 0.0) * 0.7).b;
      // before the video is ready (or while swapping): an energy vortex in the portal colour
      vec2 vq = rot2(q, uTime * 0.9 + r * 3.0);
      float vort = fbm(vq * 2.4 + uTime * 0.25);
      vec3 bg = mix(vec3(0.02, 0.02, 0.05), hcol, 0.15 + 0.7 * pow(vort, 1.6)) * (0.5 + 0.8 * (1.0 - rr));
      c = mix(bg, c, smoothstep(0.0, 1.0, live));
      // depth: slight tint + vignette toward the rim so the portal reads as a hole into somewhere else
      c *= mix(0.62, 1.0, smoothstep(1.0, 0.45, rr));
      c = mix(c, c * (0.85 + 0.5 * hcol), 0.35 * rr);
      c += hcol * pow(rr, 5.0) * 0.30;
      c += hot * flash * 0.45 * (1.0 - rr * 0.6);
      col = mix(col, c, inside * vis);
    }

    // energy rim
    float coreW = 0.032 * (1.0 + (1.0 - open) * 2.5 + 0.6 * hov);
    float core = exp(-pow(dr / coreW, 2.0));
    float halo = exp(-max(dr, 0.0) * 5.0) * (1.0 - smoothstep(-0.05, 0.02, -dr)) ;
    float inner = exp(min(dr, 0.0) * 8.0) * step(dr, 0.0);
    float arms = 0.5 + 0.5 * cos(3.0 * ang + 9.0 * r - uTime * 3.4 + seed * 6.0 + n1 * 5.0);
    float n2 = vnoise(rot2(qd, uTime * 1.3 + seed) * 3.0 + vec2(r * 4.0 - uTime * 1.4, seed));
    float band = smoothstep(-0.30, -0.02, dr) * (1.0 - smoothstep(-0.02, 0.03, dr));
    float streak = band * (0.30 + 0.70 * arms) * (0.45 + 0.9 * n2);
    float spk = sparks(q, r, edge, uTime, seed, 44.0, 0.55, px) + sparks(q, r, edge, uTime + 3.7, seed + 2.0, 27.0, 0.85, px);
    float en = (0.55 + 0.6 * uEnergy) * (isLv ? 0.7 : 1.0);
    float boost = 1.0 + 0.7 * hov + 3.0 * (1.0 - open) + 1.2 * flash;
    rimAdd += hot * core * 1.35 * boost * (0.7 + 0.6 * n1);
    rimAdd += hcol * (halo * 0.75 * (0.6 + 0.8 * n1) + inner * 0.45 + streak * 0.95) * en * (1.0 + 0.5 * hov + flash);
    rimAdd += hot * spk * 2.2 * en * smoothstep(0.0, 0.3, R);
    float fadeIn = smoothstep(0.0, 0.25, R);
    rimAdd *= fadeIn * vis;
    col = 1.0 - (1.0 - col) * (1.0 - clamp(rimAdd, 0.0, 1.0));
  }
  if (isLv) {
    // the window is a hole in the WALL: the person (and the hand doing the drawing) stay in front of it
    vec3 live0 = texture(uInput, vUv).rgb;
    col = mix(col, live0, smoothstep(0.1, 0.9, texture(uPerson, vUv).r));
    col = mix(col, live0, smoothstep(0.1, 0.7, texture(uHands, vUv).r));
  }
  outColor = vec4(col, 1.0);
}`;

const TRAIL_FS = `
uniform vec2 uPts[48];
uniform int uN;
uniform vec3 uColor;
uniform float uAlpha;
uniform vec2 uStart;
uniform float uClose;     // 0..1 how ready the loop is to close
uniform float uTime;
void main() {
  vec2 p = vUv * vec2(960.0, 540.0);
  float best = 1e9, k = 0.0;
  for (int i = 0; i < 47; i++) {
    if (i + 1 >= uN) break;
    vec2 a = uPts[i], b = uPts[i + 1];
    vec2 pa = p - a, ba = b - a;
    float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0);
    float d = length(pa - ba * h);
    if (d < best) { best = d; k = (float(i) + h) / float(max(uN - 1, 1)); }
  }
  float inten = mix(0.18, 1.0, smoothstep(0.0, 1.0, k));
  float core = smoothstep(3.2, 0.6, best) * inten;
  float glow = exp(-best / 7.0) * 0.55 * inten;
  vec3 c = mix(uColor, vec3(1.0), core * 0.7);
  float a = clamp(core + glow, 0.0, 1.0);
  // close hint at the start point
  float ds = length(p - uStart);
  float ring = smoothstep(2.0, 0.0, abs(ds - 30.0 - 3.0 * sin(uTime * 7.0))) * uClose;
  float dot0 = smoothstep(6.0, 1.0, ds) * 0.6;
  float hint = clamp(ring + dot0 * step(0.001, uClose + 0.0), 0.0, 1.0);
  vec3 cc = mix(c, vec3(1.0), 0.4 * hint);
  float aa = max(a * uAlpha, hint * 0.85 * uAlpha);
  outColor = vec4(cc, aa);
}`;

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="12" rx="6.2" ry="9" transform="rotate(18 12 12)"/><path d="M12.2 8.4c2.4-.2 3.4 2.6 1.6 4.1s-4.4.9-4.5-1.4c0-1.7 1.9-2.7 3.3-1.9"/><path d="M3.2 5.2l1.4 1M20.8 18.8l-1.4-1M21 6.2l-1.5.6"/></svg>';

export default {
  id: 'portal',
  name: 'Portal',
  icon: ICON,
  tagline: 'Draw a loop, open a door',
  hints: [
    { gesture: 'pinch-drag', text: 'Pinch and draw a loop', mouse: 'Drag a loop to open' },
    { gesture: 'pinch-drag', text: 'Pinch a portal to move', mouse: 'Drag a portal to move' },
    { gesture: 'two-hand', text: 'Spread hands to resize', mouse: 'Scroll to resize' },
    { gesture: 'roll', text: 'Roll wrist to switch scene', mouse: 'Shift-scroll switches scene' },
    { gesture: 'palm', text: 'Hold palm to close', mouse: 'Press Z to close' },
  ],
  create(engine, ctx) {
    const gl = ctx.gl;
    const params = [
      { id: 'swirl', label: 'Swirl', min: 0, max: 1, step: 0.01, value: 0.6 },
      { id: 'energy', label: 'Energy', min: 0, max: 1, step: 0.01, value: 0.7 },
      { id: 'parallax', label: 'Parallax', min: 0, max: 1, step: 0.01, value: 0.6 },
    ];
    const P = (id) => params.find((p) => p.id === id).value;

    // ---------------------------------------------------------------- clips + videos
    let clips = [];     // [{id, title, src(absolute)}]
    let livePool = [];  // clips offered as destinations in camera mode
    const isLive = () => engine.source === 'camera';
    const pool = () => (isLive() && livePool.length > 1 ? livePool : clips);
    // the Inframe Camera extension ships without clips and points this at the public site
    const clipsBase = new URL(globalThis.INFRAME_CLIPS_BASE || '../../', import.meta.url);
    const clipsP = fetch(new URL('clips/clips.json', clipsBase)).then((r) => r.json()).then((list) => {
      clips = list.filter((c) => c && c.src && !String(c.id).startsWith('_')).map((c) => ({ id: c.id, title: c.title, src: new URL(c.src, clipsBase).href }));
      // live camera mode: calm, good-looking call backgrounds first (the order is also the roll order)
      const rank = (id) => { const i = LIVE_ORDER.indexOf(id); return i < 0 ? 99 : i; };
      livePool = clips.filter((c) => rank(c.id) < 99).sort((a, b) => rank(a.id) - rank(b.id));
    }).catch((e) => console.warn('[portal] clips.json failed', e));

    const vids = new Map();   // clip id -> {id, video, tex, ref, ready, dirty, fade, lastUsed, timer, dead}
    function mainClipId() { return engine.clip?.id ?? null; }

    function makeVideo(clip) {
      const video = document.createElement('video');
      video.muted = true; video.loop = true; video.playsInline = true; video.preload = 'auto';
      video.crossOrigin = 'anonymous';
      video.src = clip.src;
      const tex = gl.createTexture();
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
      const v = { id: clip.id, video, tex, ref: 0, ready: false, dirty: false, fade: 0, lastUsed: now(), timer: 0, dead: false, lastT: -1 };
      if ('requestVideoFrameCallback' in video) {
        const cb = () => { if (v.dead) return; v.dirty = true; video.requestVideoFrameCallback(cb); };
        video.requestVideoFrameCallback(cb);
      }
      video.load();
      return v;
    }
    function killVideo(v) {
      if (v.dead) return;
      v.dead = true;
      clearTimeout(v.timer);
      try { v.video.pause(); v.video.removeAttribute('src'); v.video.load(); } catch {}
      gl.deleteTexture(v.tex);
      vids.delete(v.id);
    }
    function scheduleGc(v, ms) {
      clearTimeout(v.timer);
      v.timer = setTimeout(() => { if (v.ref <= 0) killVideo(v); }, ms);
    }
    function getVid(clipId, ref) {
      const clip = clips.find((c) => c.id === clipId);
      if (!clip) return null;
      let v = vids.get(clipId);
      if (!v) {
        // cap: free idle videos first
        if (vids.size >= SLOTS) for (const o of [...vids.values()]) if (o.ref <= 0 && vids.size >= SLOTS) killVideo(o);
        v = makeVideo(clip);
        vids.set(clipId, v);
      }
      if (ref) { v.ref++; clearTimeout(v.timer); if (!engine.paused) v.video.play?.().catch?.(() => {}); }
      else if (v.ref <= 0) scheduleGc(v, 6000);
      return v;
    }
    function releaseVid(v) {
      if (!v) return;
      v.ref = Math.max(0, v.ref - 1);
      if (v.ref === 0) { try { v.video.pause(); } catch {} scheduleGc(v, 2500); }
    }
    function killAllVideos() { for (const v of [...vids.values()]) killVideo(v); }

    function pickClip(skipPortal) {
      const main = mainClipId();
      const cl = pool();
      const cand = cl.filter((c) => c.id !== main);
      if (!cand.length) return cl[0]?.id ?? null;
      const used = new Set(portals.filter((p) => p !== skipPortal && p.dir > 0).map((p) => p.clipId));
      const mi = cl.findIndex((c) => c.id === main);
      for (let k = 1; k <= cl.length; k++) {
        const c = cl[(mi + k + cl.length) % cl.length];
        if (c.id !== main && !used.has(c.id)) return c.id;
      }
      return cand[0].id;
    }
    function nextClipId(cur, dir) {
      const main = mainClipId();
      const list = pool().filter((c) => c.id !== main);
      if (list.length < 2) return cur;
      const i = list.findIndex((c) => c.id === cur);
      return list[(i + dir + list.length * 4) % list.length].id;
    }

    // ---------------------------------------------------------------- state
    const portals = [];        // {anchor,x,y,tx,ty,rx,ry,trx,try,ang,t,dir,delay,clipId,vid,thr,tthr,flash,hue,seed,hover,grab,born}
    let hueCounter = 0;
    let probe = null;
    let mode = 'idle';         // 'idle' | 'draw' | 'drag' | 'done'
    let stroke = null;         // {pts:[[x,y]...], len}
    let ghost = null;          // fading stroke {pts, t0, dur}
    let grabbed = null, grabOff = [0, 0];
    let last = null;           // most recently touched portal
    let hoverEv = null;
    let rollAcc = 0, rollT = 0, rollCool = 0;
    let twoBase = null;        // {p, rx, ry}
    let view = [0, 0];
    let closeHint = 0;
    const SIZE_MIN = 22;

    const ensure = () => { if (!probe) probe = ctx.target(32, 1, { format: 'rgba8', filter: 'nearest' }); };

    // current-frame geometry of a portal, video px (top-left)
    function geom(p) {
      const f = engine.motion.frameIndex;
      const [x, y] = engine.motion.available ? engine.motion.mapPoint(p.x, p.y, p.anchor, f) : [p.x, p.y];
      const s = engine.motion.available ? engine.motion.scale(p.anchor, f) : 1;
      return { x: x * W, y: y * H, rx: p.rx * s, ry: p.ry * s, s };
    }
    function qOf(p, px, py) {   // px,py in video px
      const g = geom(p);
      const dx = px - g.x, dy = py - g.y, c = Math.cos(p.ang), s = Math.sin(p.ang);
      return Math.hypot((dx * c + dy * s) / g.rx, (-dx * s + dy * c) / g.ry);
    }
    function hit(x, y, margin = 0.12) {
      for (let i = portals.length - 1; i >= 0; i--) {
        const p = portals[i];
        if (p.dir > 0 && qOf(p, x * W, y * H) < p.t * 1.0 + margin) return p;
      }
      return null;
    }
    function nearest(x, y) {
      let best = null, bd = 1e9;
      for (const p of portals) {
        if (p.dir < 0) continue;
        const g = geom(p);
        const d = Math.hypot(x * W - g.x, y * H - g.y) / Math.max(g.rx, g.ry);
        if (d < bd) { bd = d; best = p; }
      }
      return best;
    }

    // ---------------------------------------------------------------- depth probe (single tiny readback on create/move end)
    function sampleDepth(p) {
      if (isLive()) return 0.6;   // person mask handles occlusion in camera mode
      ensure();
      const g = geom(p);
      const pts = [];
      const c = Math.cos(p.ang), s = Math.sin(p.ang);
      const add = (u, v, k) => {   // local (u,v) in radius units
        const x = g.x + (u * g.rx * k) * c - (v * g.ry * k) * s;
        const y = g.y + (u * g.rx * k) * s + (v * g.ry * k) * c;
        pts.push(clamp(x / W, 0.002, 0.998), clamp(1 - y / H, 0.002, 0.998));
      };
      for (let k = 0; k < 16; k++) add(Math.cos(k / 16 * Math.PI * 2), Math.sin(k / 16 * Math.PI * 2), 1.0);
      for (let k = 0; k < 8; k++) add(Math.cos(k / 8 * Math.PI * 2), Math.sin(k / 8 * Math.PI * 2), 0.5);
      add(0, 0, 0);
      const n = pts.length / 2;
      while (pts.length < 64) pts.push(0.5, 0.5);
      ctx.draw(ctx.program(PROBE_FS), { uPts: new Float32Array(pts) }, probe);
      const buf = new Uint8Array(32 * 4);
      try {
        gl.bindFramebuffer(gl.FRAMEBUFFER, probe.fbo);
        gl.readPixels(0, 0, 32, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
        gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      } catch { return 0.6; }
      const d = [];
      for (let i = 0; i < n; i++) d.push(buf[i * 4] / 255);
      d.sort((a, b) => a - b);
      const p75 = d[Math.floor((d.length - 1) * 0.75)];
      return clamp(p75 + 0.035, 0.05, 0.985);
    }

    // ---------------------------------------------------------------- portal lifecycle
    function createPortal(cx, cy, rx, ry, ang) {
      ensure();
      // make room: oldest live portal closes fast
      const live = portals.filter((p) => p.dir > 0);
      if (live.length >= MAX_PORTALS) closePortal(live[0], 0, 1.8);
      const clipId = pickClip(null);
      const p = {
        anchor: engine.motion.frameIndex, x: cx / W, y: cy / H, tx: cx / W, ty: cy / H,
        rx, ry, trx: rx, try: ry, ang, t: 0, dir: 1, delay: 0, speed: 1, clipId, vid: null,
        thr: 0.6, tthr: 0.6, flash: 0.7, hue: HUES[hueCounter++ % HUES.length], seed: Math.random() * 10,
        hover: 0, grab: 0, born: now(),
      };
      p.vid = clipId ? getVid(clipId, true) : null;
      portals.push(p);
      p.thr = p.tthr = sampleDepth(p);
      last = p;
      return p;
    }
    function closePortal(p, delay = 0, speed = 1) {
      if (p.dir < 0) return;
      p.dir = -1; p.delay = delay; p.speed = speed;
      if (grabbed === p) { grabbed = null; mode = 'idle'; }
    }
    function removePortal(p) {
      const i = portals.indexOf(p);
      if (i >= 0) portals.splice(i, 1);
      releaseVid(p.vid); p.vid = null;
      if (last === p) last = null;
      if (grabbed === p) grabbed = null;
      if (twoBase?.p === p) twoBase = null;
      if (!portals.length) killAllVideos();
    }
    function hardClear() {
      for (const p of [...portals]) { releaseVid(p.vid); p.vid = null; }
      portals.length = 0;
      last = null; grabbed = null; twoBase = null; stroke = null; ghost = null; mode = 'idle';
      killAllVideos();
    }
    function cycle(p, dir) {
      if (!p || p.dir < 0 || now() < rollCool) return;
      const nid = nextClipId(p.clipId, dir);
      if (nid === p.clipId) { p.flash = 1; return; }
      releaseVid(p.vid);
      p.clipId = nid;
      p.vid = getVid(nid, true);
      p.flash = 1;
      rollCool = now() + 0.45;
    }

    // ---------------------------------------------------------------- stroke → ellipse
    function fitEllipse(pts) {
      const n = pts.length;
      const seg = []; let L = 0;
      for (let i = 0; i < n; i++) { const a = pts[i], b = pts[(i + 1) % n]; const l = Math.hypot(b[0] - a[0], b[1] - a[1]); seg.push(l); L += l; }
      if (L < 1) return null;
      const N = 72, out = [];
      let si = 0, acc = 0;
      for (let k = 0; k < N; k++) {
        const target = k / N * L;
        while (acc + seg[si] < target && si < n - 1) { acc += seg[si]; si++; }
        const f = seg[si] > 1e-6 ? (target - acc) / seg[si] : 0;
        const a = pts[si], b = pts[(si + 1) % n];
        out.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
      }
      let mx = 0, my = 0;
      for (const q of out) { mx += q[0]; my += q[1]; }
      mx /= N; my /= N;
      let sxx = 0, syy = 0, sxy = 0;
      for (const q of out) { const dx = q[0] - mx, dy = q[1] - my; sxx += dx * dx; syy += dy * dy; sxy += dx * dy; }
      sxx /= N; syy /= N; sxy /= N;
      const tr = (sxx + syy) / 2, df = Math.sqrt(((sxx - syy) / 2) ** 2 + sxy * sxy);
      let a = Math.sqrt(2 * Math.max(tr + df, 1e-3)), b = Math.sqrt(2 * Math.max(tr - df, 1e-3));
      const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy);
      a = clamp(a, 40, 330);
      b = clamp(Math.max(b, 0.4 * a), 28, 270);
      b = Math.min(b, a);
      if (b / a > 0.84) { const m = (a + b) / 2; a = b = m; }
      return { cx: mx, cy: my, rx: a, ry: b, ang };
    }
    function bboxOk(pts) {
      let x0 = 1e9, y0 = 1e9, x1 = -1e9, y1 = -1e9;
      for (const q of pts) { x0 = Math.min(x0, q[0]); x1 = Math.max(x1, q[0]); y0 = Math.min(y0, q[1]); y1 = Math.max(y1, q[1]); }
      const w = x1 - x0, h = y1 - y0;
      return Math.min(w, h) >= MIN_DIM && Math.min(w, h) / Math.max(w, h) > 0.18;
    }
    function tryClose() {
      const pts = stroke.pts, n = pts.length, L = stroke.len;
      if (n < 8 || L[n - 1] < MIN_LOOP_LEN) return false;
      const e = pts[n - 1];
      for (let i = 0; i < n - 6; i++) {
        if (L[n - 1] - L[i] < MIN_LOOP_LEN) break;
        if (Math.hypot(pts[i][0] - e[0], pts[i][1] - e[1]) < CLOSE_DIST) {
          const loop = pts.slice(i);
          if (bboxOk(loop)) return loop;
        }
      }
      return false;
    }
    function finishStroke(loop, fromRelease) {
      const fit = fitEllipse(loop);
      if (fit) {
        createPortal(fit.cx, fit.cy, fit.rx, fit.ry, fit.ang);
        ghost = { pts: stroke.pts.slice(), t0: now(), dur: 0.45 };
      }
      stroke = null; mode = fromRelease ? 'idle' : 'done';
    }
    function pushPoint(x, y) {
      const px = x * W, py = y * H;
      const pts = stroke.pts, L = stroke.len, n = pts.length;
      if (n && Math.hypot(px - pts[n - 1][0], py - pts[n - 1][1]) < 3) return;
      const add = n ? Math.hypot(px - pts[n - 1][0], py - pts[n - 1][1]) : 0;
      pts.push([px, py]); L.push((n ? L[n - 1] : 0) + add);
      if (pts.length > 900) { pts.shift(); L.shift(); }
    }

    // ---------------------------------------------------------------- input
    const inst = {
      params,
      setParam(id, v) { const p = params.find((x) => x.id === id); if (p) p.value = v; },
      activate() { clipsP.then(() => { if (!portals.length) getVid(pickClip(null), false); }); },
      deactivate() {
        if (mode === 'draw') { ghost = stroke && { pts: stroke.pts, t0: now(), dur: 0.3 }; stroke = null; }
        mode = 'idle'; grabbed = null; hoverEv = null;
      },
      onPointer(ev) {
        if (ev.type === 'hover') { hoverEv = ev; return; }
        hoverEv = ev;
        if (ev.type === 'down') {
          const h = hit(ev.x, ev.y, 0.14);
          if (h) {
            grabbed = h; last = h; mode = 'drag';
            const f = engine.motion.frameIndex;
            const [cx, cy] = engine.motion.available ? engine.motion.mapPoint(h.x, h.y, h.anchor, f) : [h.x, h.y];
            grabOff = [cx - ev.x, cy - ev.y];
          } else {
            mode = 'draw';
            stroke = { pts: [], len: [] };
            pushPoint(ev.x, ev.y);
            clipsP.then(() => { if (mode === 'draw') getVid(pickClip(null), false); });   // preload the clip while drawing
          }
        } else if (ev.type === 'move') {
          if (mode === 'drag' && grabbed) {
            const f = engine.motion.frameIndex;
            const nx = ev.x + grabOff[0], ny = ev.y + grabOff[1];
            const [ax, ay] = engine.motion.available ? engine.motion.mapPoint(nx, ny, f, grabbed.anchor) : [nx, ny];
            grabbed.tx = ax; grabbed.ty = ay;
          } else if (mode === 'draw' && stroke) {
            pushPoint(ev.x, ev.y);
            const loop = tryClose();
            if (loop) finishStroke(loop, false);
          }
        } else if (ev.type === 'up') {
          if (mode === 'drag' && grabbed) {
            const g = grabbed; grabbed = null;
            if (g.dir > 0) g.tthr = sampleDepth(g);   // new surface under the portal
          } else if (mode === 'draw' && stroke) {
            if (!ev.cancelled) {
              pushPoint(ev.x, ev.y);
              const len = stroke.len[stroke.len.length - 1] || 0;
              if (stroke.pts.length >= 10 && len >= MIN_LOOP_LEN * 0.8 && bboxOk(stroke.pts)) { finishStroke(stroke.pts, true); return; }
            }
            ghost = { pts: stroke.pts.slice(), t0: now(), dur: 0.5 };
            stroke = null;
          }
          mode = 'idle';
        }
      },
      onGesture(ev) {
        if (ev.type === 'palm-hold') inst.reset();
        else if (ev.type === 'twohand-start') {
          const c = ev.center;
          const p = hit(c.x, c.y, 0.5) || nearest(c.x, c.y) || last;
          twoBase = p && p.dir > 0 ? { p, rx: p.trx, ry: p.try } : null;
          if (twoBase) last = p;
        } else if (ev.type === 'twohand-move') {
          if (twoBase) {
            const s = ev.scale;
            twoBase.p.trx = clamp(twoBase.rx * s, SIZE_MIN, 340);
            twoBase.p.try = clamp(twoBase.ry * s, SIZE_MIN, 300);
          }
        } else if (ev.type === 'twohand-end') twoBase = null;
        else if (ev.type === 'wheel') {
          const hx = ev.x ?? hoverEv?.x ?? 0.5, hy = ev.y ?? hoverEv?.y ?? 0.5;
          const p = hit(hx, hy, 0.3) || nearest(hx, hy) || last;
          if (!p) return;
          if (ev.shift) cycle(p, ev.delta > 0 ? 1 : -1);
          else {
            const k = Math.pow(1.1, -ev.delta);
            p.trx = clamp(p.trx * k, SIZE_MIN, 340); p.try = clamp(p.try * k, SIZE_MIN, 300);
            last = p;
          }
        } else if (ev.type === 'roll') {
          const t = now();
          if (t - rollT > 0.6) rollAcc = 0;
          rollT = t;
          rollAcc += ev.delta;
          if (Math.abs(rollAcc) > ROLL_STEP) {
            const p = nearest(ev.x, ev.y) || last;
            if (p) { cycle(p, rollAcc > 0 ? 1 : -1); last = p; }
            rollAcc = 0;
          }
        }
      },
      onClip() {
        // the scene changed under the portals (and "another clip" may now be this one): drop everything
        hardClear();
      },
      isActiveLayer() { return portals.length > 0; },

      // ---------------------------------------------------------------- render
      render(c) {
        const dt = Math.min(c.dt || 0.016, 0.05);
        const t = now();
        // viewer parallax from the hand (or a gentle idle sway)
        const pr = engine.input.primary;
        let vx = Math.sin(t * 0.37) * 0.25, vy = Math.cos(t * 0.29) * 0.18;
        if (isLive()) { vx = Math.sin(t * 0.45) * 0.55; vy = Math.cos(t * 0.33) * 0.3; }
        else if (pr && pr.present) { vx = (pr.x - 0.5) * 2; vy = -(pr.y - 0.5) * 2; }
        const kv = 1 - Math.exp(-dt * 5);
        view[0] += (vx - view[0]) * kv; view[1] += (vy - view[1]) * kv;

        // animate portals
        for (const p of [...portals]) {
          const kp = 1 - Math.exp(-dt * (p === grabbed ? 22 : 14)), ks = 1 - Math.exp(-dt * 12);
          p.x += (p.tx - p.x) * kp; p.y += (p.ty - p.y) * kp;
          p.rx += (p.trx - p.rx) * ks; p.ry += (p.try - p.ry) * ks;
          p.thr += (p.tthr - p.thr) * (1 - Math.exp(-dt * 6));
          p.flash = Math.max(0, p.flash - dt * 1.9);
          if (p.dir > 0) p.t = Math.min(1, p.t + dt / OPEN_S);
          else if (p.delay > 0) p.delay -= dt;
          else p.t = Math.max(0, p.t - dt / CLOSE_S * p.speed);
          let hv = 0;
          if (pr && pr.present && p.dir > 0 && !stroke) hv = qOf(p, pr.x * W, pr.y * H) < 1.12 ? 1 : 0;
          const g = p === grabbed ? 1 : 0;
          p.grab += (g - p.grab) * (1 - Math.exp(-dt * 12));
          p.hover += (Math.max(hv * 0.6, g) - p.hover) * (1 - Math.exp(-dt * 10));
          if (p.dir < 0 && p.t <= 0 && p.delay <= 0) removePortal(p);
        }
        if (!portals.length) { c.copy(c.input, c.output); return; }

        // videos: play state, uploads
        const wantPlay = !engine.paused;
        for (const v of vids.values()) {
          if (v.ref <= 0 || v.dead) continue;
          const vd = v.video;
          if (wantPlay && vd.paused) vd.play().catch(() => {});
          else if (!wantPlay && !vd.paused) vd.pause();
          if (vd.playbackRate !== (engine.rate || 1)) vd.playbackRate = engine.rate || 1;
          if (!('requestVideoFrameCallback' in vd) && vd.currentTime !== v.lastT) { v.lastT = vd.currentTime; v.dirty = true; }
          if (vd.readyState >= 2 && vd.videoWidth && (v.dirty || !v.ready)) {
            gl.activeTexture(gl.TEXTURE0);
            gl.bindTexture(gl.TEXTURE_2D, v.tex);
            gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
            try { gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, vd); v.ready = true; } catch (e) { /* retry next frame */ }
            v.dirty = false;
          }
          if (v.ready) v.fade = Math.min(1, v.fade + dt * 2.5);
        }

        // uniforms
        const n = Math.min(portals.length, SLOTS);
        const C = new Float32Array(SLOTS * 2), R = new Float32Array(SLOTS * 2), ROT = new Float32Array(SLOTS * 2);
        const S = new Float32Array(SLOTS * 4), T = new Float32Array(SLOTS * 4), K = new Float32Array(SLOTS * 2), HUE = new Float32Array(SLOTS);
        const texs = [];
        for (let i = 0; i < SLOTS; i++) {
          const p = portals[i];
          if (!p) { texs.push(null); continue; }
          const g = geom(p);
          const grow = 1 + 0.035 * p.grab + 0.02 * p.hover;
          const rx = Math.max(g.rx * grow, 4), ry = Math.max(g.ry * grow, 4);
          C[i * 2] = g.x; C[i * 2 + 1] = H - g.y;
          R[i * 2] = rx; R[i * 2 + 1] = ry;
          ROT[i * 2] = Math.cos(-p.ang); ROT[i * 2 + 1] = Math.sin(-p.ang);
          const open = p.dir > 0 ? easeOutBack(p.t) : p.t * p.t * (3 - 2 * p.t) * 1.0;
          S[i * 4] = Math.max(0, open); S[i * 4 + 1] = p.thr; S[i * 4 + 2] = p.flash; S[i * 4 + 3] = p.seed;
          const ext = Math.max(2 * ry / H, 2 * rx / W);
          const F = clamp(ext * 1.1, 0.4, 1.0);
          const live = p.vid && p.vid.ready ? smooth(p.vid.fade) : 0;
          T[i * 4] = smooth(clamp(p.t, 0, 1)); T[i * 4 + 1] = p.hover; T[i * 4 + 2] = live; T[i * 4 + 3] = F / ext;
          K[i * 2] = 0.5 + (g.x / W - 0.5) * 0.25; K[i * 2 + 1] = 0.5 + ((H - g.y) / H - 0.5) * 0.25;
          HUE[i] = p.hue;
          texs.push(p.vid && !p.vid.dead ? p.vid.tex : null);
        }
        const blank = (inst._blank ||= (() => { const t0 = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t0); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255])); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST); return t0; })());
        c.draw(c.program(COMPOSITE_FS), {
          uInput: c.input, uCount: n,
          uC: C, uR: R, uRot: ROT, uS: S, uT: T, uK: K, uHue: HUE,
          uV0: texs[0] || blank, uV1: texs[1] || blank, uV2: texs[2] || blank, uV3: texs[3] || blank,
          uView: view, uLive: isLive() ? 1 : 0, uFlip: isLive() && engine.cameraMirrored ? 1 : 0, uSwirl: P('swirl'), uEnergy: P('energy'), uParallax: P('parallax'),
        });
      },

      overlay(c) {
        const pr = engine.input.primary;
        const tNow = now();
        // stroke trail (and the fading ghost of the last one)
        const trail = (pts, alpha, startPt, closeK) => {
          if (!pts || pts.length < 2) return;
          const m = Math.min(pts.length, 48);
          const arr = new Float32Array(96);
          for (let i = 0; i < m; i++) {
            const q = pts[Math.min(pts.length - 1, Math.round(i * (pts.length - 1) / (m - 1)))];
            arr[i * 2] = q[0]; arr[i * 2 + 1] = H - q[1];
          }
          c.draw(c.program(TRAIL_FS), {
            uPts: arr, uN: m, uColor: [0.55, 0.9, 1.0], uAlpha: alpha, uStart: startPt ? [startPt[0], H - startPt[1]] : [-100, -100], uClose: closeK, uTime: c.time,
          }, c.output, { blend: 'alpha' });
        };
        if (stroke && stroke.pts.length > 1) {
          const L = stroke.len[stroke.len.length - 1];
          const e = stroke.pts[stroke.pts.length - 1], s0 = stroke.pts[0];
          const dEnd = Math.hypot(e[0] - s0[0], e[1] - s0[1]);
          const target = L > MIN_LOOP_LEN * 0.55 ? 1 : 0;
          closeHint += (target - closeHint) * 0.15;
          trail(stroke.pts, 1, s0, closeHint * (dEnd < CLOSE_DIST * 3 ? 1 : 0.55));
        } else closeHint = 0;
        if (ghost) {
          const k = 1 - (tNow - ghost.t0) / ghost.dur;
          if (k <= 0) ghost = null; else trail(ghost.pts, k * k, null, 0);
        }
        if (!pr || !pr.present) return;
        const over = hit(pr.x, pr.y, 0.14);
        let r = 15, color = [0.55, 0.9, 1.0], fill = 0;
        if (mode === 'drag') { r = 20; fill = 0.85; color = [1, 0.95, 0.8]; }
        else if (mode === 'draw') { r = 11; fill = 1; }
        else if (over) { r = 24; fill = 0.18; color = [1, 0.95, 0.8]; }
        drawBrushCursor(c, pr, r, { color, fill, alpha: 0.95, pulse: 0 });
      },

      reset() {
        stroke = null; mode = 'idle'; grabbed = null; twoBase = null;
        let i = 0;
        for (const p of portals) closePortal(p, i++ * 0.08, 1);
        if (!portals.length) killAllVideos();
      },
      dispose() {
        hardClear();
        if (inst._blank) gl.deleteTexture(inst._blank);
        probe = null;
      },
    };
    return inst;
  },
};
