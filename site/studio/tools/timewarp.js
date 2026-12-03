// Rewind / Echo — time as a material.
//  * Pinch & paint: the painted region runs DELAYED (reads the history ring). Hand distance (z) / wheel set how
//    far back it reaches; strokes with different delays stack into layered time (4 live layers, tinted rims).
//  * Open palm + roll the wrist like a dial: the whole clip pauses and scrubs with easing, release resumes.
//    (mouse: ctrl or shift + wheel).
//  * Two hands: spread apart = slow motion for the whole clip, together = fast (shift-drag with the mouse).
//  * Echo (param, or swipe up / down): movers leave chromatic ghost trails (only where things differ from the
//    clean plate AND from the live frame).
//  * Palm-hold clears the delayed layers and returns the clip to normal speed.
//  * LIVE CAMERA MODE (Inframe Live): nothing is ever seeked / paused / rate-changed (the video is a MediaStream).
//    Rolling an open palm counter-clockwise = instant replay: the whole frame rewinds through the engine history ring
//    (~3 s) with a subtle tape look; clockwise scrubs toward now. Stop rolling for ~1 s -> it plays forward at normal
//    speed, then fades into live. Painted regions read the history too, with the live hand kept on top (uHands).
import { createPaintMask, drawBrushCursor, brushRadius } from '../engine/brush.js';

const SLOTS = 4;
let MAX_DELAY_S = 1.85;         // set from the history ring size in create()
const MERGE_S = 0.14;           // strokes within this delay share a layer
const CLEAR_S = 0.45;
const GHOSTS = 6;
const SCRUB_S_PER_RAD = 2.4;
const SCRUB_RESUME_S = 0.75;
const REPLAY_HOLD_S = 1.0;       // live: stop rolling this long -> play forward
const REPLAY_PLAY_S = 1.0;       // live: seconds of normal-speed playback before fading to live
const REPLAY_OUT_S = 0.5;        // live: fade back to live

const COMPOSITE_FS = `
#include common
#include history
uniform sampler2D uInput, uMask, uPlate, uHands;
uniform float uLive;
uniform float uRamt, uRago, uRwob;   // live replay: blend, frames ago, wobble 0..1
uniform mat3 uM0, uM1, uM2, uM3;     // current uv -> slot uv (world lock)
uniform vec4 uAgo;                   // frames ago per slot
uniform vec4 uOrder;                 // rank per slot, -1 = empty
uniform vec4 uRim;                   // 0..1 flash per slot
uniform vec4 uHue;
uniform float uFade;
uniform float uEcho, uDecay, uTrail, uTime;
uniform float uCue, uFilm;           // region edge visible while the tool is active; film look on delayed regions
uniform mat3 uE0, uE1, uE2, uE3, uE4, uE5;
uniform mat3 uH0, uH1, uH2, uH3;     // current uv -> uv of the frame ago back (camera compensation)

mat3 emat(int i) { return i == 0 ? uE0 : i == 1 ? uE1 : i == 2 ? uE2 : i == 3 ? uE3 : i == 4 ? uE4 : uE5; }
float cmp(vec3 a, vec3 b) { return length(a - b); }

void main() {
  vec3 live = texture(uInput, vUv).rgb;
  vec3 col = live;
  vec3 plate = texture(uPlate, vUv).rgb;
  // softened references so compression / sub-pixel misalignment does not read as motion
  vec2 px = vec2(3.0 / 960.0, 3.0 / 540.0);
  vec3 pb = (plate + texture(uPlate, vUv + vec2(px.x, 0.0)).rgb + texture(uPlate, vUv - vec2(px.x, 0.0)).rgb
           + texture(uPlate, vUv + vec2(0.0, px.y)).rgb + texture(uPlate, vUv - vec2(0.0, px.y)).rgb) * 0.2;
  vec3 lb = (live + texture(uInput, vUv + vec2(px.x, 0.0)).rgb + texture(uInput, vUv - vec2(px.x, 0.0)).rgb
           + texture(uInput, vUv + vec2(0.0, px.y)).rgb + texture(uInput, vUv - vec2(0.0, px.y)).rgb) * 0.2;

  // ---- live instant replay: the whole frame comes from the history ring, with a gentle tape look
  if (uRamt > 0.002) {
    float w = uRwob;
    float row = floor(vUv.y * 270.0);
    float jit = hash12(vec2(row, floor(uTime * 30.0))) - 0.5;
    float bandY = fract(-uTime * 0.18 * (0.5 + w));
    float band = smoothstep(0.06, 0.0, abs(vUv.y - bandY)) * (0.25 + 0.75 * w);
    vec2 ruv = vUv;
    ruv.x += sin(vUv.y * 38.0 + uTime * 9.0) * 0.0009 * (0.3 + 1.4 * w) + jit * 0.0016 * (0.4 + w) + band * jit * 0.02;
    float ca = 0.0012 + 0.0045 * w;
    vec2 t1 = vec2(1.0 / 480.0, 0.0), t2 = vec2(0.0, 1.0 / 270.0);
    float rr = historyAt(ruv + vec2(ca, 0.0), uRago).r;
    vec3 gc = historyAt(ruv, uRago).rgb;
    float bb = historyAt(ruv - vec2(ca, 0.0), uRago).b;
    // upscale from 480 wide: light unsharp mask so it reads as soft film, not mush
    float bl = (historyAt(ruv + t1, uRago).g + historyAt(ruv - t1, uRago).g
              + historyAt(ruv + t2, uRago).g + historyAt(ruv - t2, uRago).g) * 0.25;
    vec3 rp = vec3(rr, gc.g, bb) + (gc.g - bl) * 0.55;
    rp = mix(rp, vec3(luma(rp)), 0.12);
    rp *= 1.0 - 0.05 * (0.5 + 0.5 * sin(vUv.y * 540.0 * PI)) * (0.6 + w);
    rp += (hash12(floor(vUv * vec2(480.0, 270.0)) + floor(uTime * 24.0) * 3.7) - 0.5) * 0.035;
    rp += band * 0.05;
    rp *= mix(1.0, 0.86, smoothstep(0.35, 1.0, length((vUv - 0.5) * vec2(1.0, 1.2))));
    col = mix(col, clamp(rp, 0.0, 1.0), uRamt);
  }

  // ---- echo: chromatic ghost trails behind movers
  if (uEcho > 0.003) {
    float liveMove = smoothstep(0.16, 0.34, cmp(lb, pb));
    for (int k = GHOSTS_M1; k >= 0; k--) {
      float t01 = float(k + 1) / float(GHOSTS);
      float age = uTrail * t01;
      float w = pow(uDecay, float(k)) * uEcho;
      vec2 uvp = xform(emat(k), vUv);
      float ok = inside01(uvp);
      vec2 o = vec2(0.0035 + 0.011 * t01, 0.0012 + 0.004 * t01);   // lateral chromatic split grows with age
      vec3 tr = historyAt(uvp + o, age).rgb;
      vec3 tg = historyAt(uvp, age).rgb;
      vec3 tb = historyAt(uvp - o, age).rgb;
      // objects only: differs from the clean plate and from the live frame
      float mr = smoothstep(0.2, 0.4, cmp(tr, pb)) * smoothstep(0.16, 0.32, cmp(tr, lb));
      float mg = smoothstep(0.2, 0.4, cmp(tg, pb)) * smoothstep(0.16, 0.32, cmp(tg, lb));
      float mb = smoothstep(0.2, 0.4, cmp(tb, pb)) * smoothstep(0.16, 0.32, cmp(tb, lb));
      vec3 m = vec3(mr, mg, mb) * ok * (1.0 - 0.92 * liveMove) * w;
      vec3 tint = hsv2rgb(vec3(0.52 + 0.42 * t01, 0.65, 1.0));
      vec3 g = vec3(tr.r, tg.g, tb.b);
      g = mix(g, g * tint * 1.5 + tint * 0.12, 0.5);
      col = mix(col, g, clamp(m * 0.85, 0.0, 1.0));
      col += tint * mg * ok * w * 0.16 * (1.0 - liveMove);
    }
  }

  // ---- delayed painted regions, in stroke order
  vec3 rimSum = vec3(0.0);
  for (int rank = 0; rank < 4; rank++) {
    for (int i = 0; i < 4; i++) {
      if (int(uOrder[i] + 0.5) != rank || uOrder[i] < -0.5) continue;
      mat3 M = i == 0 ? uM0 : i == 1 ? uM1 : i == 2 ? uM2 : uM3;
      vec2 mu = xform(M, vUv);
      vec4 mm = texture(uMask, mu);
      float raw = (i == 0 ? mm.r : i == 1 ? mm.g : i == 2 ? mm.b : mm.a) * inside01(mu);
      float m = smoothstep(0.0, 0.6, raw);
      m *= 1.0 - uLive * smoothstep(0.15, 0.6, texture(uHands, vUv).r);   // live: the gesturing hand stays on top
      if (m <= 0.002) continue;
      float ago = uAgo[i];
      mat3 HM = i == 0 ? uH0 : i == 1 ? uH1 : i == 2 ? uH2 : uH3;
      vec2 hu = xform(HM, vUv);
      vec3 d = historyAt(hu, ago).rgb;
      vec3 rc = hsv2rgb(vec3(uHue[i], 0.75, 1.0));
      // delayed areas read as old film: warm faded sepia, lifted blacks, a soft vignette inside the region, grain
      float vin = 0.0;
      for (int k = 0; k < 8; k++) {
        float a = float(k) * 0.7853982;
        vec2 su = xform(M, vUv + vec2(cos(a) * 34.0 / 960.0, sin(a) * 34.0 / 540.0));
        vec4 sm = texture(uMask, su);
        vin += (i == 0 ? sm.r : i == 1 ? sm.g : i == 2 ? sm.b : sm.a) * inside01(su);
      }
      vin = smoothstep(0.25, 1.0, vin / 8.0);
      float dl = luma(d);
      vec3 film = mix(d, vec3(dl) * vec3(1.1, 0.96, 0.76), 0.62);
      film = film * 0.88 + vec3(0.055, 0.045, 0.03);
      film *= mix(0.82, 1.0, vin);
      float gr = hash12(floor(vUv * vec2(960.0, 540.0)) + floor(uTime * 24.0) * 7.13) - 0.5;
      film += gr * 0.07 * (0.4 + dl);
      d = mix(d, film, uFilm);
      float fw = max(fwidth(raw), 1e-4);
      float edgeLine = (1.0 - smoothstep(0.0, 1.5 * fw, abs(raw - 0.45))) * step(0.03, raw);
      float flash = smoothstep(0.01, 0.2, raw) * (1.0 - smoothstep(0.25, 0.6, raw));
      vec3 soft = mix(rc, vec3(1.0), 0.65);
      float ripple = 0.75 + 0.25 * sin(vUv.y * 90.0 - uTime * 3.0 + float(i));
      col = mix(col, d, m);
      col += soft * (edgeLine * uCue * 0.13 + flash * uRim[i] * (0.14 + 0.1 * ripple));
    }
  }
  outColor = vec4(mix(live, col, uFade), 1.0);
}`.replace('GHOSTS_M1', String(GHOSTS - 1)).replace(/GHOSTS\)/g, `${GHOSTS}.0)`);

// time dial / delay arc, drawn in screen px
const DIAL_FS = `
#include common
uniform vec2 uP, uVideo, uResolution;
uniform float uR, uFrac, uTicks, uHue, uAlpha, uHead, uSweep;
void main() {
  vec2 px = vUv * uResolution;
  float k = uResolution.x / uVideo.x;
  vec2 dv = px - uP * uResolution;
  float r = uR * k, d = length(dv);
  float t = fract(atan(dv.x, dv.y) / (2.0 * PI));
  vec3 c = hsv2rgb(vec3(uHue, 0.3, 1.0));
  float ring = smoothstep(2.4 * k, 0.0, abs(d - r)) * 0.95;
  float halo = smoothstep(9.0, 0.0, abs(d - r)) * 0.22;
  // sweep from 12 o'clock to the playhead, brighter toward the head
  float inSweep = step(t, uFrac);
  float sw = smoothstep(5.0 * k, 0.0, abs(d - r)) * inSweep * mix(0.25, 1.0, t / max(uFrac, 1e-3)) * uSweep;
  // ticks
  float ad = abs(fract(t * uTicks + 0.5) - 0.5) / uTicks * 2.0 * PI * r;
  float tick = smoothstep(1.1, 0.2, ad) * step(r - 6.0 * k, d) * step(d, r) * 0.7;
  float big = smoothstep(1.4, 0.3, abs(dv.x)) * step(0.0, dv.y) * step(r - 10.0 * k, d) * step(d, r + 2.0 * k);
  // playhead
  float a = uFrac * 2.0 * PI;
  vec2 hp = vec2(sin(a), cos(a)) * r;
  float hd = length(dv - hp);
  float head = (smoothstep(5.5 * k, 2.0 * k, hd) * 0.95 + smoothstep(16.0 * k, 0.0, hd) * 0.3) * uHead;
  float al = max(max(ring, halo), max(sw, max(tick, big * 0.8)));
  vec3 col = mix(c, vec3(1.0), clamp(head, 0.0, 1.0) * 0.8);
  float A = clamp(max(al, head), 0.0, 1.0) * uAlpha;
  outColor = vec4(col, A);
}`;

// speed gauge + line between the two hands
const GAUGE_FS = `
#include common
uniform vec2 uA, uB, uVideo, uResolution, uC;
uniform float uLine, uLog, uAlpha, uHue;
void main() {
  vec2 px = vUv * uResolution;
  float k = uResolution.x / uVideo.x;
  vec3 c = hsv2rgb(vec3(uHue, 0.5, 1.0));
  float A = 0.0;
  // line between hands
  if (uLine > 0.0) {
    float dl = sdSegment(px, uA * uResolution, uB * uResolution);
    A = max(A, smoothstep(1.6, 0.0, dl) * 0.6 * uLine);
    A = max(A, smoothstep(8.0, 0.0, dl) * 0.12 * uLine);
    float e = min(length(px - uA * uResolution), length(px - uB * uResolution));
    A = max(A, smoothstep(7.0 * k, 3.0 * k, e) * 0.9 * uLine);
  }
  // gauge: log2(rate) from -3..1.6 across 150 video px
  float halfW = 110.0 * k;
  vec2 g = px - uC * uResolution;
  float x01 = (g.x / halfW) * 0.5 + 0.5;
  float lo = -3.0, hi = 1.6;
  float lg = mix(lo, hi, x01);
  float onBar = step(0.0, x01) * step(x01, 1.0);
  float bar = smoothstep(2.0, 0.0, abs(g.y)) * onBar * 0.55;
  float notch = 0.0;
  for (int i = 0; i < 5; i++) {
    float v = float(i) - 3.0;                       // 1/8 ... 2x
    float nx = (v - lo) / (hi - lo);
    float w = (i == 3) ? 2.2 : 1.1;
    notch = max(notch, smoothstep(w, 0.0, abs(g.x - (nx * 2.0 - 1.0) * halfW)) * step(abs(g.y), (i == 3 ? 11.0 : 6.0) * k) * 0.75);
  }
  float mx = ((clamp(uLog, lo, hi) - lo) / (hi - lo) * 2.0 - 1.0) * halfW;
  float md = length(g - vec2(mx, 0.0));
  float mark = smoothstep(8.0 * k, 3.5 * k, md) + smoothstep(22.0 * k, 0.0, md) * 0.3;
  float G = max(max(bar, notch), clamp(mark, 0.0, 1.0)) * uAlpha;
  float A2 = max(A, G);
  outColor = vec4(mix(c, vec3(1.0), clamp(mark, 0.0, 1.0) * 0.7), A2);
}`;

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4.2 12a7.8 7.8 0 1 0 2.5-5.7"/><path d="M3.6 3.9 4.3 8.1l4.2-.7"/><path d="M12 7.6V12l3 1.9"/></svg>';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const ease = (k) => k * k * (3 - 2 * k);
const delayHue = (d) => 0.5 + 0.4 * clamp(d / MAX_DELAY_S, 0, 1);   // cyan -> violet -> magenta

export default {
  id: 'timewarp',
  name: 'Rewind',
  icon: ICON,
  tagline: 'Paint with the past',
  hints: [
    { gesture: 'pinch-drag', text: 'Pinch to paint the past', mouse: 'Drag to paint the past' },
    { gesture: 'roll', text: 'Roll palm to scrub time', mouse: 'Shift-scroll to scrub time' },
    { gesture: 'two-hand', text: 'Spread hands for slow-mo', mouse: 'Shift-drag for slow-mo' },
    { gesture: 'swipe', text: 'Swipe up for echo trails', mouse: 'Use the Echo slider' },
  ],
  create(engine, ctx) {
    MAX_DELAY_S = Math.max(0.5, (engine.history.layers - 3) / ((engine.motion && engine.motion.fps) || 25));
    const W = engine.size.w, H = engine.size.h;
    const params = [
      { id: 'delay', label: 'Delay (s)', min: 0.2, max: MAX_DELAY_S, step: 0.05, value: Math.min(1.5, MAX_DELAY_S) },
      { id: 'size', label: 'Brush', min: 20, max: 260, step: 1, value: 100 },
      { id: 'echo', label: 'Echo trails', min: 0, max: 1, step: 0.01, value: 0 },
      { id: 'trail', label: 'Trail (s)', min: 0.3, max: 1.8, step: 0.05, value: 1.0 },
      { id: 'film', label: 'Film look', min: 0, max: 1, step: 0.01, value: 0.8 },
    ];
    const P = (id) => params.find((p) => p.id === id).value;
    const set = (id, v) => { const p = params.find((x) => x.id === id); p.value = clamp(v, p.min, p.max); };

    let mask = null;
    const slots = Array.from({ length: SLOTS }, (_, i) => ({ i, used: false, delay: 1, rank: -1, rimUntil: 0 }));
    let painting = null, clearing = 0, rankCounter = 0, pulse = 0, lastRadius = 50;
    let ownsRate = false;
    let echoCur = 0, sizeAtTwohand = 100, cue = 0;

    // global time
    const scrub = { on: false, target: 0, cur: 0, lastRoll: 0, wasPaused: false, seeking: false, lastSeek: -1, alpha: 0, hand: { x: 0.5, y: 0.5 } };
    // global rate
    const speed = { target: 1, cur: 1, active: false, a: { x: 0.35, y: 0.5 }, b: { x: 0.65, y: 0.5 }, start: 1, alpha: 0 };

    const now = () => performance.now() / 1000;
    const live = () => engine.source === 'camera';
    // live mode: measured camera frame rate (history layers advance once per decoded frame)
    let fpsEst = 30, lastVidT = 0, lastVidId = -1;
    const fps = () => (live() ? fpsEst : ((engine.motion && engine.motion.fps) || 25));
    const dur = () => engine.duration || 1;
    const maxAgo = () => Math.max(2, Math.min(engine.history.layers - 3, (engine.history.count || 1) - 2));
    // live instant replay. pos / target are absolute frame ids (engine.frameId units); ago = newest - pos
    const rp = { on: false, phase: 'scrub', pos: 0, target: 0, lastRoll: 0, playT: 0, amt: 0, wob: 0, prev: 0, ago: 0, hand: { x: 0.5, y: 0.5 }, outS: REPLAY_OUT_S };
    const smooth01 = (a, b, x) => { const k = clamp((x - a) / (b - a), 0, 1); return k * k * (3 - 2 * k); };

    function ensure() {
      if (mask) return;
      mask = createPaintMask(ctx, { scale: 0.5, feather: 0.55 });
    }

    // ---------- time scrub (runs every frame through engine 'frame' so it works even without an active layer)
    const onSeeked = () => { if (!live()) scrub.seeking = false; };
    engine.video.addEventListener('seeked', onSeeked);

    function startScrub() {
      if (scrub.on) return;
      scrub.on = true;
      scrub.wasPaused = engine.paused;
      scrub.target = scrub.cur = engine.time;
      scrub.lastSeek = -1;
      engine.pause();
    }
    function stopScrub() {
      if (!scrub.on) return;
      scrub.on = false;
      if (!scrub.wasPaused) engine.play();
    }
    const wrapT = (t) => ((t % dur()) + dur()) % dur();

    function rollLive(frames, hand) {            // frames < 0 = back in time
      const newest = engine.frameId;
      if (!rp.on || rp.phase === 'out' || rp.amt < 0.02) {
        const ago = rp.on ? newest - rp.pos : 0;   // keep the picture continuous when interrupting a fade
        rp.pos = rp.target = newest - ago; rp.wob = 0; rp.prev = rp.pos;
      }
      rp.on = true; rp.phase = 'scrub'; rp.outS = REPLAY_OUT_S;
      rp.target = clamp(rp.target + frames, newest - maxAgo(), newest);
      rp.lastRoll = now();
      if (hand) rp.hand = hand;
    }
    function endReplay(fast) { if (rp.on && rp.phase !== 'out') { rp.phase = 'out'; rp.outS = fast ? CLEAR_S : REPLAY_OUT_S; } }
    function updateLive(dt) {
      const t = now(), newest = engine.frameId;
      if (newest !== lastVidId) {
        if (lastVidId >= 0 && t > lastVidT) fpsEst += (clamp((newest - lastVidId) / (t - lastVidT), 8, 60) - fpsEst) * 0.1;
        lastVidId = newest; lastVidT = t;
      }
      if (!rp.on) { rp.amt = 0; return; }
      const lo = newest - maxAgo();
      if (rp.phase === 'scrub') {
        rp.target = clamp(rp.target, lo, newest);
        rp.pos += (rp.target - rp.pos) * (1 - Math.exp(-dt * 10));
        if (t - rp.lastRoll > REPLAY_HOLD_S && Math.abs(rp.target - rp.pos) < 1) { rp.phase = 'play'; rp.playT = 0; }
        else if (rp.target >= newest - 0.5 && newest - rp.pos < 1) rp.phase = 'out';
      } else if (rp.phase === 'play') {
        rp.pos += fpsEst * dt; rp.target = rp.pos; rp.playT += dt;
        if (rp.playT > REPLAY_PLAY_S || rp.pos >= newest) rp.phase = 'out';
      }
      rp.pos = clamp(rp.pos, lo, newest);
      rp.ago = newest - rp.pos;
      const vel = (rp.pos - rp.prev) / Math.max(dt, 1e-3) / fpsEst;   // 1 = normal speed
      rp.prev = rp.pos;
      const tw = clamp(Math.abs(vel - (rp.phase === 'play' ? 1 : 0)) / 3, 0, 1);
      rp.wob += (tw - rp.wob) * (1 - Math.exp(-dt * 8));
      if (rp.phase === 'out') { rp.amt -= dt / rp.outS; if (rp.amt <= 0) { rp.amt = 0; rp.on = false; } }
      else rp.amt += (1 - rp.amt) * (1 - Math.exp(-dt * 14)) + 0.0001;
      rp.amt = clamp(rp.amt, 0, 1);
    }

    function update(dt) {
      const t = now();
      dt = Math.min(dt || 0.016, 0.1);
      if (live()) {
        updateLive(dt);
        echoCur += (P('echo') - echoCur) * (1 - Math.exp(-dt * 6));
        if (Math.abs(echoCur - P('echo')) < 0.002) echoCur = P('echo');
        if (clearing && t - clearing > CLEAR_S) finishClear();
        return;
      }
      // scrub easing
      if (scrub.on) {
        scrub.cur += (scrub.target - scrub.cur) * (1 - Math.exp(-dt * 12));
        if (Math.abs(scrub.target - scrub.cur) < 1e-3) scrub.cur = scrub.target;
        const w = wrapT(scrub.cur);
        if (!scrub.seeking && Math.abs(w - scrub.lastSeek) > 0.012) {
          scrub.lastSeek = w; scrub.seeking = true;
          engine.seek(w);
          setTimeout(() => { scrub.seeking = false; }, 250);   // safety if 'seeked' never fires
        }
        if (t - scrub.lastRoll > SCRUB_RESUME_S && Math.abs(scrub.target - scrub.cur) < 0.05) stopScrub();
      }
      scrub.alpha += ((scrub.on ? 1 : 0) - scrub.alpha) * (1 - Math.exp(-dt * (scrub.on ? 14 : 7)));
      if (scrub.alpha < 0.01 && !scrub.on) scrub.alpha = 0;
      // speed easing (detent at 1x)
      let target = speed.target;
      if (Math.abs(Math.log2(target)) < 0.07) target = 1;
      speed.cur += (target - speed.cur) * (1 - Math.exp(-dt * 8));
      if (Math.abs(speed.cur - 1) < 0.004 && target === 1) speed.cur = 1;
      if (Math.abs(speed.cur - 1) > 0.002) { engine.setRate(speed.cur); ownsRate = true; }
      else if (ownsRate) { engine.setRate(1); ownsRate = false; }
      const showSpeed = speed.active || Math.abs(speed.cur - 1) > 0.02;
      speed.alpha += ((showSpeed ? 1 : 0) - speed.alpha) * (1 - Math.exp(-dt * 6));
      // echo easing
      echoCur += (P('echo') - echoCur) * (1 - Math.exp(-dt * 6));
      if (Math.abs(echoCur - P('echo')) < 0.002) echoCur = P('echo');
      // clear fade
      if (clearing && t - clearing > CLEAR_S) finishClear();
    }
    // which video frame lives in each history layer (so camera compensation stays exact when frames drop / loop / scrub)
    const ringFrame = new Int32Array(engine.history.layers).fill(-1);
    let lastFrameId = -1;
    function trackRing() {
      if (engine.frameId !== lastFrameId) { lastFrameId = engine.frameId; ringFrame[engine.history.head] = engine.motion.frameIndex; }
    }
    function frameAgo(ago) {
      const f = ringFrame[engine.historyLayer(ago)];
      return f >= 0 ? f : Math.max(0, engine.motion.frameIndex - Math.round(ago));
    }
    const offFrame = engine.on('frame', (e) => { trackRing(); update(e.dt); });

    // ---------- strokes
    function pickDelay(ev) {
      const z = ev && ev.source === 'hand' ? (ev.z ?? 0.5) : 0.5;
      const k = ev && ev.source === 'hand' ? 0.4 + 1.2 * z : 1;
      return clamp(P('delay') * k, 0.15, MAX_DELAY_S);
    }

    function startStroke(ev) {
      ensure();
      if (clearing) finishClear();
      const d = pickDelay(ev);
      let s = slots.find((x) => x.used && Math.abs(x.delay - d) < MERGE_S);
      if (!s) {
        s = slots.find((x) => !x.used);
        if (!s) {                                  // recycle the oldest layer
          s = slots.filter((x) => x.used).sort((a, b) => a.rank - b.rank)[0];
          mask.clear(s.i);
        }
        s.used = true; s.delay = d;
      }
      s.rank = rankCounter++;
      s.rimUntil = now() + 1.0;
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
      painting.rimUntil = now() + 0.9;
    }
    function endStroke() {
      if (!painting) return;
      mask.end(painting.i);
      painting.rimUntil = now() + 0.9;
      painting = null;
    }
    function finishClear() {
      clearing = 0;
      mask?.clear(-1);
      slots.forEach((s) => { s.used = false; s.rank = -1; });
      rankCounter = 0;
    }
    function ranks() {
      const used = slots.filter((s) => s.used).sort((a, b) => a.rank - b.rank);
      const out = [-1, -1, -1, -1];
      used.forEach((s, k) => { out[s.i] = k; });
      return out;
    }

    const prog = () => ctx.program(COMPOSITE_FS);
    const IDENT = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);

    const inst = {
      params,
      setParam(id, v) { set(id, v); },
      activate() { const t = now() + 1; slots.forEach((s) => { if (s.used) s.rimUntil = t; }); },
      deactivate() { endStroke(); stopScrub(); speed.active = false; if (rp.phase === 'scrub') { rp.phase = 'play'; rp.playT = 0; } },
      onPointer(ev) {
        if (ev.type === 'down') startStroke(ev);
        else if (ev.type === 'move') paint(ev);
        else if (ev.type === 'up') { if (!ev.cancelled) paint(ev); endStroke(); }
      },
      onGesture(ev) {
        switch (ev.type) {
          case 'palm-hold': inst.reset(); break;
          case 'swipe':
            if (ev.dir === 'up') set('echo', 0.85);
            else if (ev.dir === 'down') set('echo', 0);
            break;
          case 'roll': {
            if (live()) { rollLive(ev.delta * SCRUB_S_PER_RAD * fpsEst, { x: ev.x, y: ev.y }); break; }
            if (!scrub.on) startScrub();
            scrub.target += ev.delta * SCRUB_S_PER_RAD;
            scrub.lastRoll = now();
            scrub.hand = { x: ev.x, y: ev.y };
            break;
          }
          case 'wheel': {
            if (ev.shift || ev.ctrl) {
              if (live()) { rollLive(-ev.delta * 0.35 * fpsEst, { x: ev.x, y: ev.y }); break; }
              if (!scrub.on) startScrub();
              scrub.target += -ev.delta * 0.35;
              scrub.lastRoll = now() + 0.35;
              scrub.hand = { x: ev.x, y: ev.y };
            } else {
              set('delay', P('delay') * Math.pow(1.1, -ev.delta));
            }
            break;
          }
          case 'twohand-start':
            if (live()) break;                      // no playback rate on a live stream
            speed.active = true; speed.start = speed.target;
            speed.a = ev.a; speed.b = ev.b; sizeAtTwohand = P('size');
            break;
          case 'twohand-move':
            if (live()) break;
            speed.a = ev.a; speed.b = ev.b;
            speed.target = clamp(speed.start / Math.max(0.2, ev.scale), 0.125, 3);
            break;
          case 'twohand-end': speed.active = false; break;
        }
      },
      isActiveLayer() { return rp.on || !!mask && (clearing > 0 || slots.some((s) => s.used)) || echoCur > 0.01 || P('echo') > 0.01; },
      render(c) {
        const t = now();
        let fade = 1;
        if (clearing) { fade = Math.max(0, 1 - (t - clearing) / CLEAR_S); fade = ease(fade); }
        cue += ((engine.activeToolId === 'timewarp' ? 1 : 0) - cue) * Math.min(1, c.dt * 6);
        if (cue < 0.002) cue = 0;
        const k = fps();
        const lv = live();
        const fi = lv ? 0 : engine.motion.frameIndex;
        const histMax = engine.history.layers - 3;
        const ago = (d) => Math.min(d * k, histMax);
        const u = {
          uRamt: lv && rp.on ? rp.amt * smooth01(0.4, 6, rp.ago) : 0, uRago: Math.max(0, rp.ago), uRwob: rp.wob,
          uLive: lv ? 1 : 0, uHands: lv ? engine.tex.hands : c.input,
          uInput: c.input, uPlate: engine.tex.plate,
          uMask: mask ? mask.tex : c.input,
          uAgo: slots.map((s) => ago(s.delay)),
          uOrder: mask ? ranks() : [-1, -1, -1, -1],
          uRim: slots.map((s) => (s.used ? ease(clamp((s.rimUntil - t) / 0.9, 0, 1)) : 0)),
          uHue: slots.map((s) => delayHue(s.delay)),
          uFade: fade,
          uCue: cue, uFilm: P('film'),
          uEcho: echoCur, uDecay: 0.8, uTrail: Math.min(P('trail') * k, histMax), uTime: t,
        };
        for (let i = 0; i < SLOTS; i++) {
          u['uM' + i] = mask ? mask.matrix(i) : IDENT;
          const past = lv ? 0 : frameAgo(slots[i].delay * k);
          u['uH' + i] = slots[i].used && !lv ? engine.motion.matrix(fi, past) : IDENT;
        }
        const trailFrames = P('trail') * k;
        for (let g = 0; g < GHOSTS; g++) {
          const past = lv ? 0 : frameAgo(trailFrames * (g + 1) / GHOSTS);
          u['uE' + g] = echoCur > 0.003 && !lv ? engine.motion.matrix(fi, past) : IDENT;
        }
        c.draw(prog(), u);
      },
      overlay(c) {
        const p = engine.input.primary;
        const k = fps();
        // time dial while scrubbing
        if (live() && rp.on && rp.amt > 0.01) {
          const h = rp.hand;
          c.draw(c.program(DIAL_FS), {
            uP: [h.x, 1 - h.y], uVideo: [W, H], uR: 92, uFrac: clamp(1 - rp.ago / maxAgo(), 0.001, 1), uTicks: 6,
            uHue: 0.56, uAlpha: Math.min(1, rp.amt * 1.3), uHead: 1, uSweep: 1,
          }, c.output, { blend: 'alpha' });
        } else if (scrub.alpha > 0.01 && !live()) {
          const h = scrub.hand;
          const frac = wrapT(scrub.cur) / dur();
          c.draw(c.program(DIAL_FS), {
            uP: [h.x, 1 - h.y], uVideo: [W, H], uR: 92, uFrac: frac, uTicks: Math.max(4, Math.round(dur())),
            uHue: 0.56, uAlpha: Math.min(1, scrub.alpha * 1.3), uHead: 1, uSweep: 1,
          }, c.output, { blend: 'alpha' });
        }
        // speed gauge / hand line
        if (speed.alpha > 0.01) {
          const lg = Math.log2(speed.cur);
          c.draw(c.program(GAUGE_FS), {
            uA: [speed.a.x, 1 - speed.a.y], uB: [speed.b.x, 1 - speed.b.y], uC: [0.5, 0.08], uVideo: [W, H],
            uLine: speed.active ? speed.alpha : 0, uLog: lg, uAlpha: speed.alpha, uHue: lg < -0.05 ? 0.58 : lg > 0.05 ? 0.08 : 0.45,
          }, c.output, { blend: 'alpha' });
        }
        if (!p || !p.present || scrub.on || speed.active || (rp.on && rp.amt > 0.05)) return;
        const d = painting ? painting.delay : pickDelay({ source: p.source, z: p.z });
        const hue = delayHue(d);
        const hc = hsv(hue, 0.32, 1);
        const r = painting ? lastRadius : brushRadius({ source: p.source, z: p.z }, P('size'));
        pulse = Math.max(0, pulse - c.dt * 2.2);
        drawBrushCursor(c, p, r, { color: hc, fill: painting ? 0.5 : 0, alpha: 0.85, pulse: pulse > 0 ? 1 - pulse : 0 });
        // delay arc around the brush: how far back this stroke reaches
        c.draw(c.program(DIAL_FS), {
          uP: [p.x, 1 - p.y], uVideo: [W, H], uR: r + 12, uFrac: d / MAX_DELAY_S, uTicks: 4,
          uHue: hue, uAlpha: 0.55, uHead: 1, uSweep: 1,
        }, c.output, { blend: 'alpha' });
      },
      onClip() {
        ringFrame.fill(-1); finishClear();
        rp.on = false; rp.amt = 0; lastVidId = -1;
        scrub.on = false; scrub.alpha = 0; scrub.seeking = false; speed.target = speed.cur = 1; speed.active = false; ownsRate = false;
      },
      reset() {
        endStroke();
        speed.target = 1; speed.active = false;
        endReplay(true);
        if (!live()) stopScrub();
        set('echo', 0);
        if (!clearing && (slots.some((s) => s.used))) clearing = now();
      },
      dispose() { try { engine.video.removeEventListener('seeked', onSeeked); } catch {} offFrame && offFrame(); if (!live()) stopScrub(); if (ownsRate && !live()) engine.setRate(1); },
    };
    return inst;
  },
};

function hsv(h, s, v) {
  const f = (n) => { const k = (n + h * 6) % 6; return v - v * s * Math.max(0, Math.min(k, 4 - k, 1)); };
  return [f(5), f(3), f(1)];
}
