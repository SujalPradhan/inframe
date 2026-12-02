// Hand gestures -> high level controls.
// MediaPipe tasks-vision HandLandmarker (VIDEO mode, 2 hands, GPU with CPU fallback).
//
// const g = await createGestures();
// const ev = g.update(videoEl, timestampMs);
//   ev = { hands: [landmarks[21] ...],            // raw MediaPipe normalised landmarks (camera space, NOT mirrored)
//          controls: {
//            dx, dy,        // pinch-drag translation since last detection, in MIRRORED camera-frame units
//                           // (+x = right on screen, +y = down on screen). Multiply by your own gain.
//            depthDelta,    // + = push away = DEEPER (farther), - = pull closer. Log-ratio of palm size, gain applied.
//            scaleDelta,    // two-hand pinch: ln(distNow / distPrev). + = hands apart = bigger.
//            pinching,      // true while at least one hand is in the pinch (grab) state
//            gesture,       // 'none' | 'hand' | 'pinch' | 'pinch2' | 'palm' | 'reset' ('reset' is true for one update)
//            palmProgress,  // 0..1 progress of the hold-open-palm reset
//            cursors        // [{ id, x, y, pinch, pinching, open }] mirrored normalised coords for HUD drawing
//          } }
// Deltas are non-zero only on updates that carried a new detection; they are never applied twice.

// MediaPipe tasks-vision 0.10.14 is vendored (CDNs are not reachable from every network).
const VISION = new URL('../vendor/mediapipe/vision_bundle.mjs', import.meta.url).href;
const WASM = new URL('../vendor/mediapipe/wasm', import.meta.url).href;
const MODEL = new URL('../models/hand_landmarker.task', import.meta.url).href;

const PINCH_ON = 0.32, PINCH_OFF = 0.52;   // thumb-index distance / hand size, with hysteresis
const DEPTH_GAIN = 2.4;
const SCALE_GAIN = 1.0;
const PALM_HOLD_MS = 1000;
const LOST_MS = 220;

class OneEuro {
  constructor(minCutoff = 1.4, beta = 0.04, dCutoff = 1.0) {
    Object.assign(this, { minCutoff, beta, dCutoff, x: null, dx: 0, t: null });
  }
  static alpha(cutoff, dt) { const tau = 1 / (2 * Math.PI * cutoff); return 1 / (1 + tau / dt); }
  reset() { this.x = null; this.t = null; this.dx = 0; }
  filter(v, t) {
    if (this.x == null) { this.x = v; this.t = t; return v; }
    const dt = Math.max((t - this.t) / 1000, 1e-3);
    const d = (v - this.x) / dt;
    this.dx += OneEuro.alpha(this.dCutoff, dt) * (d - this.dx);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx);
    this.x += OneEuro.alpha(cutoff, dt) * (v - this.x);
    this.t = t;
    return this.x;
  }
}

const dist = (a, b, ar) => Math.hypot((a.x - b.x) * ar, a.y - b.y);

function makeSlot(id) {
  return {
    id, active: false, lastSeen: 0, pos: { x: 0.5, y: 0.5 },
    fx: new OneEuro(1.6, 0.05), fy: new OneEuro(1.6, 0.05),
    fs: new OneEuro(0.9, 0.02), fp: new OneEuro(2.0, 0.05),
    pinching: false, streak: 0, mid: null, size: null, open: false, ratio: 1,
  };
}

export async function createGestures({ numHands = 2, onStatus } = {}) {
  const { HandLandmarker, FilesetResolver } = await import(VISION);
  const fileset = await FilesetResolver.forVisionTasks(WASM);
  const make = (delegate) => HandLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: MODEL, delegate },
    runningMode: 'VIDEO', numHands,
    minHandDetectionConfidence: 0.5, minHandPresenceConfidence: 0.5, minTrackingConfidence: 0.5,
  });
  let landmarker, delegate = 'GPU', fallingBack = false;
  try { landmarker = await make('GPU'); }
  catch (e) { console.warn('[gestures] GPU delegate failed, using CPU', e); delegate = 'CPU'; landmarker = await make('CPU'); }
  onStatus?.(delegate);

  const slots = [makeSlot(0), makeSlot(1)];
  let lastVideoTime = -1, lastTs = 0, lastPinch2 = null;
  let palmSince = 0, palmGap = 0, armed = true, palmFree = 0, lastDetectT = 0;
  let cache = { hands: [], controls: idle() };

  function idle(extra = {}) {
    return { dx: 0, dy: 0, depthDelta: 0, scaleDelta: 0, pinching: false, gesture: 'none', palmProgress: 0, cursors: [], ...extra };
  }

  function analyse(lm, ar) {
    const S = dist(lm[0], lm[9], ar), W = dist(lm[5], lm[17], ar);
    const size = Math.sqrt(S * W) || 1e-3;
    const ratio = dist(lm[4], lm[8], ar) / (S || 1e-3);
    const ext = [[8, 6], [12, 10], [16, 14], [20, 18]].filter(([t, p]) => dist(lm[t], lm[0], ar) > dist(lm[p], lm[0], ar) * 1.12).length;
    const thumbOut = dist(lm[4], lm[17], ar) > dist(lm[3], lm[17], ar) * 1.05;
    const open = ext >= 4 && thumbOut && ratio > 0.8;
    const mid = { x: 1 - (lm[4].x + lm[8].x) / 2, y: (lm[4].y + lm[8].y) / 2 };
    const palm = { x: 1 - (lm[0].x + lm[9].x) / 2, y: (lm[0].y + lm[9].y) / 2 };
    return { size, ratio, open, mid, palm };
  }

  function update(video, ts) {
    if (!video || video.readyState < 2 || !video.videoWidth) return cache;
    // Skip frames we have already analysed so deltas are never applied twice.
    if (video.currentTime === lastVideoTime) {
      return { hands: cache.hands, controls: { ...cache.controls, dx: 0, dy: 0, depthDelta: 0, scaleDelta: 0, gesture: cache.controls.gesture === 'reset' ? 'hand' : cache.controls.gesture } };
    }
    lastVideoTime = video.currentTime;
    const t = Math.max(ts, lastTs + 1); lastTs = t;
    let res;
    try { res = landmarker.detectForVideo(video, t); }
    catch (e) {
      console.warn('[gestures] detect failed', e);
      // A GPU delegate that loads but cannot run (software GL, odd drivers): fall back to CPU once.
      if (delegate === 'GPU' && !fallingBack) {
        fallingBack = true;
        make('CPU').then((l) => { try { landmarker.close(); } catch {} landmarker = l; delegate = 'CPU'; onStatus?.(delegate); }).catch(() => {});
      }
      return cache;
    }
    const ar = video.videoWidth / video.videoHeight;
    const lms = res.landmarks || [];

    // Associate detections with persistent slots (nearest previous position).
    const used = new Set(); const seen = [];
    const dets = lms.map((lm) => ({ lm, c: { x: 1 - lm[9].x, y: lm[9].y } }));
    for (const d of dets) {
      let best = null, bd = 1e9;
      for (const s of slots) {
        if (used.has(s)) continue;
        const dd = s.active ? Math.hypot(s.pos.x - d.c.x, s.pos.y - d.c.y) : 0.6;
        if (dd < bd) { bd = dd; best = s; }
      }
      if (!best) continue;
      used.add(best); best.det = d; seen.push(best);
    }
    for (const s of slots) {
      if (!used.has(s) && s.active && t - s.lastSeen > LOST_MS) {
        s.active = false; s.pinching = false; s.streak = 0; s.mid = null; s.size = null;
        [s.fx, s.fy, s.fs, s.fp].forEach((f) => f.reset());
      }
    }

    const cursors = [];
    for (const s of seen) {
      const a = analyse(s.det.lm, ar);
      if (!s.active) { s.active = true; [s.fx, s.fy, s.fs, s.fp].forEach((f) => f.reset()); }
      s.lastSeen = t; s.pos = { x: 1 - s.det.lm[9].x, y: s.det.lm[9].y };
      s.cur = {
        x: s.fx.filter(a.mid.x, t), y: s.fy.filter(a.mid.y, t),
        size: s.fs.filter(a.size, t), ratio: s.fp.filter(a.ratio, t), open: a.open,
      };
      // Pinch hysteresis with a 2-frame debounce.
      const want = s.pinching ? s.cur.ratio < PINCH_OFF : s.cur.ratio < PINCH_ON;
      if (want === s.pinching) s.streak = 0;
      else if (++s.streak >= 2) { s.pinching = want; s.streak = 0; s.mid = null; s.size = null; lastPinch2 = null; }
      s.open = s.cur.open && !s.pinching;
      cursors.push({ id: s.id, x: s.cur.x, y: s.cur.y, pinch: Math.max(0, Math.min(1, 1 - (s.cur.ratio - PINCH_ON) / (0.9 - PINCH_ON))), pinching: s.pinching, open: s.open });
    }
    const act = slots.filter((s) => s.active && t - s.lastSeen <= LOST_MS && s.cur);
    const pinchers = act.filter((s) => s.pinching);

    let dx = 0, dy = 0, depthDelta = 0, scaleDelta = 0, gesture = act.length ? 'hand' : 'none';
    const dz = (v, z) => (Math.abs(v) < z ? 0 : v - Math.sign(v) * z);

    if (pinchers.length >= 2) {
      const [a, b] = pinchers;
      const d = Math.hypot((a.cur.x - b.cur.x) * ar, a.cur.y - b.cur.y);
      if (lastPinch2) scaleDelta = dz(Math.log(d / lastPinch2) * SCALE_GAIN, 0.002);
      lastPinch2 = d; gesture = 'pinch2';
      pinchers.forEach((s) => { s.mid = null; s.size = null; });
    } else if (pinchers.length === 1) {
      const s = pinchers[0]; lastPinch2 = null; gesture = 'pinch';
      if (s.mid) {
        dx = dz(s.cur.x - s.mid.x, 0.0008); dy = dz(s.cur.y - s.mid.y, 0.0008);
        depthDelta = dz(-Math.log(s.cur.size / s.size) * DEPTH_GAIN, 0.002);
      }
      s.mid = { x: s.cur.x, y: s.cur.y }; s.size = s.cur.size;
    } else lastPinch2 = null;

    // Open palm held -> reset
    let palmProgress = 0;
    const palmNow = act.length > 0 && act.every((s) => s.open) && pinchers.length === 0;
    if (palmNow) {
      palmGap = 0; palmFree = 0;
      if (!palmSince) palmSince = t;
      if (armed) {
        palmProgress = Math.min(1, (t - palmSince) / PALM_HOLD_MS);
        if (gesture === 'hand') gesture = 'palm';
        if (palmProgress >= 1) { gesture = 'reset'; armed = false; palmSince = 0; palmProgress = 0; }
      }
    } else {
      if (palmSince && !palmGap) palmGap = t;
      if (palmSince && t - palmGap > 200) { palmSince = 0; palmGap = 0; }
      if (!palmNow && !armed) { if (!palmFree) palmFree = t; if (t - palmFree > 500) { armed = true; palmFree = 0; } }
    }

    cache = {
      hands: lms,
      controls: { dx, dy, depthDelta, scaleDelta, pinching: pinchers.length > 0, gesture, palmProgress, cursors },
    };
    lastDetectT = t;
    return cache;
  }

  return { update, delegate, close() { try { landmarker.close(); } catch {} } };
}
