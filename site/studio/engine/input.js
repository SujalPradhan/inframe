// Inframe Studio input: webcam hands (MediaPipe HandLandmarker) + mouse/touch fallback,
// unified into hand states, pointer events and gestures for the active tool.
// See docs/STUDIO.md "Input API".

const VISION = new URL('../../vendor/mediapipe/vision_bundle.mjs', import.meta.url).href;
const WASM = new URL('../../vendor/mediapipe/wasm', import.meta.url).href;
const MODEL = new URL('../../models/hand_landmarker.task', import.meta.url).href;

// tuning
const PINCH_ON = 0.34, PINCH_OFF = 0.52;   // thumb–index distance / palm length, with hysteresis
const LOST_MS = 240;                       // a hand missing longer than this is "not present"
const DETECT_INTERVAL = 1000 / 30;         // ~30 Hz detection
const REACH = 0.12;                        // camera border (each side) that maps outside the canvas: easier to reach edges
const Z_NEAR = 0.30, Z_FAR = 0.11;         // palm size (fraction of camera height) for z = 1 / z = 0
const PALM_HOLD_S = 0.8, FIST_HOLD_S = 0.6;
const SWIPE_SPEED = 1.5;                   // video widths per second
const SWIPE_DIST = 0.22;
const SWIPE_COOLDOWN = 700;
const ARM_HOLD_S = 0.5;                    // arming: pinch held this long while disarmed
const DISARM_FIST_S = 1.0;                 // disarming: one fist held this long (the other hand not a fist)

class OneEuro {
  constructor(minCutoff = 1.4, beta = 0.04, dCutoff = 1.0) { Object.assign(this, { minCutoff, beta, dCutoff, x: null, dx: 0, t: 0 }); }
  static alpha(cutoff, dt) { const tau = 1 / (2 * Math.PI * cutoff); return 1 / (1 + tau / dt); }
  reset() { this.x = null; this.dx = 0; }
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

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const wrapAngle = (a) => { while (a > Math.PI) a -= 2 * Math.PI; while (a < -Math.PI) a += 2 * Math.PI; return a; };

function makeHand(id, source = 'hand') {
  return {
    id, source, present: false, inside: false,
    x: 0.5, y: 0.5, tip: { x: 0.5, y: 0.5 }, z: 0.5,
    pinch: false, pinchStrength: 0, palmOpen: false, fist: false, pointing: false,
    roll: 0, vx: 0, vy: 0, landmarks: [], palmHold: 0, fistHold: 0, lastSeen: 0,
  };
}

export function createInput(engine, opts = {}) {
  const canvas = engine.canvas;
  const hands = [makeHand('L'), makeHand('R')];
  const mouse = makeHand('mouse', 'mouse');
  mouse.z = 0.5;
  const all = [hands[0], hands[1], mouse];
  const filt = {};
  for (const h of hands) {
    filt[h.id] = {
      x: new OneEuro(1.5, 0.06), y: new OneEuro(1.5, 0.06), tx: new OneEuro(1.5, 0.06), ty: new OneEuro(1.5, 0.06),
      z: new OneEuro(0.8, 0.02), ratio: new OneEuro(2.2, 0.05), roll: new OneEuro(1.2, 0.02),
      streak: 0, rollRaw: 0, rollUnwrapped: 0, lastX: 0.5, lastY: 0.5, lastT: 0, swipeHist: [],
      palmT: 0, palmFired: false, fistT: 0, fistFired: false,
    };
  }

  const state = {
    hands: all, primary: mouse, mode: 'mouse', status: 'off', delegate: null, cameraVideo: null,
    detectHz: 0, lastError: null,
    // Arming (live camera mode, so talking with your hands doesn't trigger effects). Off by default.
    //   requireArm: hands do nothing until a pinch is held ARM_HOLD_S (then release and pinch again to act);
    //   one fist held DISARM_FIST_S disarms; autoDisarmMs disarms after that long without a hand action.
    //   pinchConfirmMs: a pinch must last this long before it becomes a pointer 'down'.
    // Mouse/touch are never gated. engine 'arm' event: {armed, reason: 'pinch'|'fist'|'idle'|'api'}.
    requireArm: false, armed: true, pinchConfirmMs: 0, autoDisarmMs: 0,
  };
  let lastActivity = performance.now();
  function setArmed(b, reason = 'api') {
    b = !!b; lastActivity = performance.now();
    if (b === state.armed) return;
    state.armed = b;
    if (!b) cancel();
    engine.emit('arm', { armed: b, reason });
  }

  // ------------------------------------------------------------------ pointer routing
  let owner = null;           // hand currently "down" (pinching) and driving the tool
  let ownerBlocked = new Set(); // hands that must release before they can paint again (after a two-hand gesture)
  let twohand = null;         // {a, b, start} while a two-hand gesture is active
  let lastMouseActivity = -1e9;

  function pointerEvent(type, h, extra) {
    const e = {
      type, x: h.x, y: h.y, z: h.z, hand: h.id, source: h.source, pressure: h.source === 'mouse' ? (h.pinch ? 1 : 0) : h.pinchStrength,
      vx: h.vx, vy: h.vy, inside: h.x >= 0 && h.x <= 1 && h.y >= 0 && h.y <= 1, t: performance.now(), ...extra,
    };
    engine._dispatchPointer(e);
  }
  function gesture(e) { if (e.source === 'hand' && e.type !== 'roll') lastActivity = performance.now(); engine._dispatchGesture({ t: performance.now(), ...e }); }

  function choosePrimary() {
    if (owner) return owner;
    const now = performance.now();
    if (mouse.present && now - lastMouseActivity < 1500) return mouse;
    const ps = hands.filter((h) => h.present);
    if (ps.length === 1) return ps[0];
    if (ps.length === 2) return state.primary && state.primary.present && state.primary.source === 'hand' ? state.primary : hands[1];
    return mouse;
  }

  // ------------------------------------------------------------------ two-hand gesture helpers
  function twoHandGeom(a, b) {
    const ar = engine.size.w / engine.size.h;
    const dx = (b.x - a.x) * ar, dy = b.y - a.y;
    return {
      a: { x: a.x, y: a.y }, b: { x: b.x, y: b.y },
      dist: Math.hypot(dx, dy) / ar,                     // in video widths
      angle: Math.atan2(dy, dx),
      center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    };
  }
  function twohandUpdate(a, b, src) {
    const g = twoHandGeom(a, b);
    if (!twohand) {
      twohand = { start: g, src };
      gesture({ type: 'twohand-start', ...g, scale: 1, rotation: 0, source: src });
    } else {
      gesture({ type: 'twohand-move', ...g, scale: g.dist / Math.max(1e-4, twohand.start.dist), rotation: wrapAngle(g.angle - twohand.start.angle), source: src });
    }
    twohand.last = g;
  }
  function twohandEnd() {
    if (!twohand) return;
    const g = twohand.last || twohand.start;
    gesture({ type: 'twohand-end', ...g, scale: g.dist / Math.max(1e-4, twohand.start.dist), rotation: wrapAngle(g.angle - twohand.start.angle), source: twohand.src });
    twohand = null;
  }

  // ------------------------------------------------------------------ webcam hands
  let landmarker = null, camStream = null, camVideo = null, detectTimer = 0, lastDetect = 0, lastTs = 0;
  let startPromise = null, progressFns = new Set(), lastProgress = [0, ''];
  let detectCount = 0, detectT0 = performance.now(), gpuFailed = false;

  function progress(p, msg) { lastProgress = [p, msg]; for (const f of progressFns) { try { f(p, msg); } catch {} } }

  async function makeLandmarker(vision, fileset, delegate) {
    return vision.HandLandmarker.createFromOptions(fileset, {
      baseOptions: { modelAssetPath: MODEL, delegate },
      runningMode: 'VIDEO', numHands: 2,
      minHandDetectionConfidence: 0.5, minHandPresenceConfidence: 0.5, minTrackingConfidence: 0.5,
    });
  }

  function start({ onProgress, video: extVideo } = {}) {
    if (onProgress) { progressFns.add(onProgress); onProgress(...lastProgress); }
    if (startPromise) return startPromise;
    startPromise = (async () => {
      state.status = 'starting';
      engine.emit('camera', { status: 'starting' });
      try {
        const visionP = import(VISION);
        if (extVideo) {
          // live camera mode: track hands on the engine's own camera video (no second stream)
          camVideo = extVideo; camStream = null;
        } else {
          if (!navigator.mediaDevices?.getUserMedia) throw Object.assign(new Error('Camera API not available'), { name: 'NotSupportedError' });
          progress(0.05, 'Asking for the camera');
          const camP = navigator.mediaDevices.getUserMedia({ video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } }, audio: false });
          camStream = await camP;
          camVideo = document.createElement('video');
          camVideo.muted = true; camVideo.playsInline = true; camVideo.setAttribute('playsinline', '');
          camVideo.srcObject = camStream;
          await camVideo.play().catch(() => {});
        }
        progress(0.3, 'Camera on — loading the hand model');
        state.cameraVideo = camVideo;
        const vision = await visionP;
        progress(0.45, 'Loading the hand model');
        const fileset = await vision.FilesetResolver.forVisionTasks(WASM);
        progress(0.65, 'Warming up the hand tracker');
        try { landmarker = await makeLandmarker(vision, fileset, 'GPU'); state.delegate = 'GPU'; }
        catch (e) { console.warn('[input] GPU delegate failed, using CPU', e); landmarker = await makeLandmarker(vision, fileset, 'CPU'); state.delegate = 'CPU'; }
        state._vision = vision; state._fileset = fileset;
        // warm-up detection so the first real frame is fast (and catches a GPU delegate that cannot run)
        progress(0.9, 'Almost ready');
        await waitForCamFrame();
        detectOnce(true);
        state.status = 'ready';
        state.mode = 'hands';
        progress(1, 'Hands ready');
        engine.emit('camera', { status: 'ready', delegate: state.delegate });
        loop();
        return state;
      } catch (e) {
        state.lastError = e;
        state.status = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError') ? 'denied' : 'error';
        state.mode = 'mouse';
        engine.emit('camera', { status: state.status, error: e });
        stopCamera();
        startPromise = null;
        throw e;
      } finally {
        progressFns.clear();
      }
    })();
    return startPromise;
  }

  function waitForCamFrame() {
    return new Promise((res) => {
      if (camVideo.readyState >= 2 && camVideo.videoWidth) return res();
      const t = setTimeout(res, 3000);
      camVideo.addEventListener('loadeddata', () => { clearTimeout(t); res(); }, { once: true });
    });
  }

  function stopCamera() {
    clearTimeout(detectTimer); detectTimer = 0;
    if (camStream) camStream.getTracks().forEach((t) => t.stop());
    camStream = null;
    if (landmarker) { try { landmarker.close(); } catch {} }
    landmarker = null;
    for (const h of hands) loseHand(h, performance.now());
  }
  function stop() {
    stopCamera();
    state.status = 'off'; state.mode = 'mouse'; startPromise = null;
    engine.emit('camera', { status: 'off' });
  }

  function loop() {
    if (!landmarker) return;
    const now = performance.now();
    const wait = DETECT_INTERVAL - (now - lastDetect);
    if (wait > 1) { detectTimer = setTimeout(loop, wait); return; }
    if (document.hidden) { detectTimer = setTimeout(loop, 250); return; }
    lastDetect = now;
    detectOnce(false);
    detectTimer = setTimeout(loop, Math.max(1, DETECT_INTERVAL - (performance.now() - now)));
  }

  let lastCamTime = -1;
  function detectOnce(warm) {
    if (!landmarker || !camVideo || camVideo.readyState < 2 || !camVideo.videoWidth) return;
    if (!warm && camVideo.currentTime === lastCamTime) return;   // no new camera frame
    lastCamTime = camVideo.currentTime;
    const ts = Math.max(performance.now(), lastTs + 1); lastTs = ts;
    let res;
    try { res = landmarker.detectForVideo(camVideo, ts); }
    catch (e) {
      console.warn('[input] hand detection failed', e);
      if (state.delegate === 'GPU' && !gpuFailed && state._vision) {
        gpuFailed = true;
        const old = landmarker; landmarker = null;
        makeLandmarker(state._vision, state._fileset, 'CPU').then((l) => { try { old.close(); } catch {} landmarker = l; state.delegate = 'CPU'; loop(); }).catch(() => {});
      }
      return;
    }
    detectCount++;
    const el = performance.now() - detectT0;
    if (el > 1000) { state.detectHz = detectCount * 1000 / el; detectCount = 0; detectT0 = performance.now(); }
    if (!warm) ingest(res, ts);
  }

  // camera-normalised (raw, unmirrored) -> video space
  function camToVideo(lx, ly) {
    if (engine.source === 'camera') return engine.cameraToVideo(lx, ly);   // 1:1: the pinch lands on your fingers
    const mx = 1 - lx;
    const nx = (mx - REACH) / (1 - 2 * REACH), ny = (ly - REACH) / (1 - 2 * REACH);
    return engine.canvasToVideo(nx, ny);
  }

  function ingest(res, t) {
    const lms = res.landmarks || [];
    const hd = res.handednesses || res.handedness || [];
    const camAr = camVideo && camVideo.videoWidth ? camVideo.videoWidth / camVideo.videoHeight : 4 / 3;
    // assign detections to slots: prefer handedness, resolve clashes by distance
    const dets = lms.map((lm, i) => {
      const label = hd[i]?.[0]?.categoryName;
      // MediaPipe assumes a mirrored selfie image; our input is unmirrored, so the label is swapped
      const id = label === 'Left' ? 'R' : label === 'Right' ? 'L' : null;
      const [cx, cy] = camToVideo(lm[9].x, lm[9].y);
      return { lm, id, cx, cy, score: hd[i]?.[0]?.score ?? 0.5 };
    });
    if (dets.length === 2 && dets[0].id === dets[1].id) {
      // both claim the same hand: the one further left on screen is L
      const [a, b] = dets[0].cx <= dets[1].cx ? [dets[0], dets[1]] : [dets[1], dets[0]];
      a.id = 'L'; b.id = 'R';
    } else if (dets.length === 1 && !dets[0].id) dets[0].id = 'R';
    const seen = new Set();
    for (const d of dets) {
      const h = hands.find((x) => x.id === d.id);
      if (!h || seen.has(h)) continue;
      seen.add(h);
      updateHand(h, d.lm, t, camAr);
    }
    for (const h of hands) if (!seen.has(h) && h.present && t - h.lastSeen > LOST_MS) loseHand(h, t);
    afterHands(t);
  }

  function updateHand(h, lm, t, camAr) {
    const f = filt[h.id];
    const d2 = (a, b) => Math.hypot((a.x - b.x) * camAr, a.y - b.y);
    const palmLen = d2(lm[0], lm[9]) || 1e-3;
    const palmW = d2(lm[5], lm[17]) || 1e-3;
    const size = Math.sqrt(palmLen * palmW);
    const ratio = d2(lm[4], lm[8]) / palmLen;
    const ext = (tip, pip) => d2(lm[tip], lm[0]) > d2(lm[pip], lm[0]) * 1.12;
    const fingers = [ext(8, 6), ext(12, 10), ext(16, 14), ext(20, 18)];
    const nExt = fingers.filter(Boolean).length;
    const thumbOut = d2(lm[4], lm[17]) > d2(lm[3], lm[17]) * 1.05;

    if (!h.present) { Object.values(f).forEach((x) => x && x.reset && x.reset()); f.swipeHist.length = 0; f.streak = 0; }
    // cursor = pinch point (thumb tip + index tip midpoint), index tip separately
    const [px, py] = camToVideo((lm[4].x + lm[8].x) / 2, (lm[4].y + lm[8].y) / 2);
    const [tx, ty] = camToVideo(lm[8].x, lm[8].y);
    const x = f.x.filter(px, t), y = f.y.filter(py, t);
    h.tip = { x: f.tx.filter(tx, t), y: f.ty.filter(ty, t) };
    const r = f.ratio.filter(ratio, t);
    h.pinchStrength = clamp(1 - (r - 0.25) / (0.95 - 0.25), 0, 1);
    // a fist also brings the thumb tip close to the index, but its index tip is curled in toward the wrist
    const indexCurled = d2(lm[8], lm[0]) < d2(lm[5], lm[0]) * 1.08;
    const want = !indexCurled && (h.pinch ? r < PINCH_OFF : r < PINCH_ON);
    if (want === h.pinch) f.streak = 0; else if (++f.streak >= 2) { h.pinch = want; f.streak = 0; }
    h.palmOpen = nExt >= 4 && thumbOut && r > 0.75 && !h.pinch;
    h.fist = nExt === 0 && !h.pinch && r > 0.15;
    h.pointing = fingers[0] && !fingers[1] && !fingers[2] && !fingers[3] && !h.pinch;
    h.z = clamp(f.z.filter((size - Z_FAR) / (Z_NEAR - Z_FAR), t), 0, 1);
    // roll: wrist -> middle MCP direction on screen (mirrored); 0 = fingers up, + = clockwise
    const rx = -(lm[9].x - lm[0].x) * camAr, ry = lm[9].y - lm[0].y;
    const raw = Math.atan2(rx, -ry);
    if (!h.present) { f.rollRaw = raw; f.rollUnwrapped = raw; }
    f.rollUnwrapped += wrapAngle(raw - f.rollRaw); f.rollRaw = raw;
    const prevRoll = h.roll;
    h.roll = f.roll.filter(f.rollUnwrapped, t);
    // velocity
    const dt = Math.max(1e-3, (t - (f.lastT || t - 33)) / 1000);
    if (h.present) { h.vx = h.vx * 0.5 + ((x - f.lastX) / dt) * 0.5; h.vy = h.vy * 0.5 + ((y - f.lastY) / dt) * 0.5; } else { h.vx = h.vy = 0; }
    f.lastX = x; f.lastY = y; f.lastT = t;
    h.x = x; h.y = y;
    h.inside = x >= 0 && x <= 1 && y >= 0 && y <= 1;
    h.landmarks = lm.map((p) => { const [vx, vy] = camToVideo(p.x, p.y); return { x: vx, y: vy, z: p.z }; });
    const wasPresent = h.present;
    h.present = true; h.lastSeen = t;
    h._rollDelta = wasPresent ? h.roll - prevRoll : 0;
  }

  function loseHand(h, t) {
    if (!h.present) return;
    h.present = false; h.pinch = false; h.palmOpen = false; h.fist = false; h.pointing = false;
    h.pinchStrength = 0; h.vx = h.vy = 0; h.palmHold = 0; h.fistHold = 0;
    const f = filt[h.id]; if (f) { f.palmT = 0; f.palmFired = false; f.fistT = 0; f.fistFired = false; f.swipeHist.length = 0; }
  }

  let lastHandsT = performance.now();
  function afterHands(t) {
    const dt = clamp((t - lastHandsT) / 1000, 0, 0.2); lastHandsT = t;
    const ps = hands.filter((h) => h.present);
    const pinched = ps.filter((h) => h.pinch);

    // release blocks
    for (const h of [...ownerBlocked]) if (!h.pinch || !h.present) ownerBlocked.delete(h);

    // pinch timers + arming
    for (const h of hands) {
      const f = filt[h.id];
      f.pinchT = h.present && h.pinch ? (f.pinchT || 0) + dt : 0;
      h.armHold = state.requireArm && !state.armed ? clamp(f.pinchT / ARM_HOLD_S, 0, 1) : 0;
    }
    if (state.requireArm && !state.armed) {
      for (const h of ps) {
        if (h.armHold >= 1) { ownerBlocked.add(h); setArmed(true, 'pinch'); break; }
      }
    }
    if (state.requireArm && !state.armed) {
      if (owner && owner.source === 'hand') { pointerEvent('up', owner, { cancelled: true }); owner = null; }
      if (twohand && twohand.src === 'hand') twohandEnd();
      state.primary = choosePrimary();
      const p0 = state.primary;
      if (p0 && p0.source === 'hand' && p0.present) pointerEvent('hover', p0, { disarmed: true });
      for (const h of ps) { const f = filt[h.id]; f.palmT = 0; f.fistT = 0; h.palmHold = 0; h.fistHold = 0; f.swipeHist.length = 0; }
      engine.emit('hands', all);
      return;
    }
    if (state.requireArm && state.autoDisarmMs > 0 && !owner && !twohand && t - lastActivity > state.autoDisarmMs) {
      setArmed(false, 'idle');
      engine.emit('hands', all);
      return;
    }
    const confirmed = (h) => (filt[h.id].pinchT || 0) * 1000 >= state.pinchConfirmMs;

    // two-hand
    if (pinched.length === 2 && pinched.every(confirmed)) {
      if (owner && owner.source === 'hand') { pointerEvent('up', owner, { cancelled: true }); owner = null; }
      ownerBlocked.add(hands[0]); ownerBlocked.add(hands[1]);
      twohandUpdate(hands[0], hands[1], 'hand');
    } else if (twohand && twohand.src === 'hand') twohandEnd();

    // single-hand pointer
    if (!twohand || twohand.src !== 'hand') {
      if (owner && owner.source === 'hand') {
        if (!owner.present || !owner.pinch) { pointerEvent('up', owner); owner = null; }
        else { pointerEvent('move', owner); lastActivity = t; }
      }
      if (!owner) {
        const cand = pinched.find((h) => !ownerBlocked.has(h) && confirmed(h));
        if (cand && !(mouse.pinch)) { owner = cand; state.primary = cand; lastActivity = t; pointerEvent('down', cand); }
      }
    }
    state.primary = choosePrimary();
    const p = state.primary;
    if (!owner && !twohand && p && p.source === 'hand' && p.present) pointerEvent('hover', p);

    // per-hand gestures
    for (const h of ps) {
      const f = filt[h.id];
      // palm hold (still, open)
      const still = Math.hypot(h.vx, h.vy) < 0.12;
      f.palmT = h.palmOpen && still ? f.palmT + dt : (h.palmOpen ? Math.max(0, f.palmT - dt * 2) : 0);
      h.palmHold = clamp(f.palmT / PALM_HOLD_S, 0, 1);
      if (f.palmT >= PALM_HOLD_S && !f.palmFired) { f.palmFired = true; gesture({ type: 'palm-hold', hand: h.id, x: h.x, y: h.y, source: 'hand', both: ps.length === 2 && ps.every((q) => q.palmOpen) }); }
      if (!h.palmOpen) f.palmFired = false;
      // fist hold
      f.fistT = h.fist ? f.fistT + dt : 0;
      h.fistHold = clamp(f.fistT / FIST_HOLD_S, 0, 1);
      const bothFists = ps.length === 2 && ps.every((q) => q.fist);
      if (f.fistT >= FIST_HOLD_S && !f.fistFired) { f.fistFired = true; gesture({ type: 'fist-hold', hand: h.id, x: h.x, y: h.y, source: 'hand', both: bothFists }); }
      if (!h.fist) { f.fistFired = false; f.disarmFired = false; }
      if (state.requireArm && !bothFists && f.fistT >= DISARM_FIST_S && !f.disarmFired) { f.disarmFired = true; setArmed(false, 'fist'); }
      // roll while open
      if (h.palmOpen && Math.abs(h._rollDelta || 0) > 0.004) gesture({ type: 'roll', delta: h._rollDelta, angle: h.roll, hand: h.id, x: h.x, y: h.y, source: 'hand' });
      // swipe (open hand, fast)
      if (h.palmOpen || (!h.pinch && !h.fist)) {
        f.swipeHist.push([t, h.x, h.y]);
        while (f.swipeHist.length && t - f.swipeHist[0][0] > 300) f.swipeHist.shift();
        if (f.swipeHist.length >= 3 && t > (f.swipeCool || 0)) {
          const a = f.swipeHist[0], b = f.swipeHist[f.swipeHist.length - 1];
          const ddx = b[1] - a[1], ddy = b[2] - a[2], el = Math.max(0.03, (b[0] - a[0]) / 1000);
          const horiz = Math.abs(ddx) > Math.abs(ddy) * 1.6, vert = Math.abs(ddy) > Math.abs(ddx) * 1.6;
          let dir = null;
          if (horiz && Math.abs(ddx) > SWIPE_DIST && Math.abs(ddx) / el > SWIPE_SPEED) dir = ddx > 0 ? 'right' : 'left';
          else if (vert && Math.abs(ddy) > SWIPE_DIST * 1.2 && Math.abs(ddy) / el > SWIPE_SPEED * 0.9) dir = ddy > 0 ? 'down' : 'up';
          if (dir && h.palmOpen) {
            f.swipeCool = t + SWIPE_COOLDOWN; f.swipeHist.length = 0;
            gesture({ type: 'swipe', dir, hand: h.id, source: 'hand', speed: Math.hypot(ddx, ddy) / el });
          }
        }
      } else f.swipeHist.length = 0;
    }
    engine.emit('hands', all);
  }

  // ------------------------------------------------------------------ mouse / touch
  const touches = new Map(); // pointerId -> {x, y}
  let shiftDrag = null;
  function setMouseFrom(e) {
    const [x, y] = engine.clientToVideo(e.clientX, e.clientY);
    const t = performance.now();
    const dt = Math.max(1e-3, (t - (mouse.lastSeen || t - 16)) / 1000);
    if (mouse.present) { mouse.vx = mouse.vx * 0.6 + ((x - mouse.x) / dt) * 0.4; mouse.vy = mouse.vy * 0.6 + ((y - mouse.y) / dt) * 0.4; }
    mouse.x = x; mouse.y = y; mouse.tip = { x, y }; mouse.lastSeen = t;
    mouse.inside = x >= 0 && x <= 1 && y >= 0 && y <= 1;
    mouse.present = true;
    lastMouseActivity = t;
  }

  function emulateTwoHand(e) {
    // shift-drag: two virtual hands around the press point; horizontal drag = spread, vertical = rotate
    const [x, y] = engine.clientToVideo(e.clientX, e.clientY);
    const dx = x - shiftDrag.x0, dy = y - shiftDrag.y0;
    const r = 0.12 * Math.exp(dx * 3), th = dy * Math.PI;
    const ar = engine.size.w / engine.size.h;
    const cx = shiftDrag.x0, cy = shiftDrag.y0;
    const ox = Math.cos(th) * r, oy = Math.sin(th) * r * ar;
    twohandUpdate({ x: cx - ox, y: cy - oy }, { x: cx + ox, y: cy + oy }, 'mouse');
  }

  function onDown(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    e.preventDefault();
    try { canvas.setPointerCapture(e.pointerId); } catch {}
    if (e.pointerType === 'touch') {
      const [x, y] = engine.clientToVideo(e.clientX, e.clientY);
      touches.set(e.pointerId, { x, y });
      if (touches.size === 2) {
        if (owner === mouse) { pointerEvent('up', mouse, { cancelled: true }); owner = null; mouse.pinch = false; }
        const [a, b] = [...touches.values()];
        twohandUpdate(a, b, 'touch');
        return;
      }
      if (touches.size > 2) return;
    }
    setMouseFrom(e);
    if (e.shiftKey && e.pointerType !== 'touch') {
      shiftDrag = { x0: mouse.x, y0: mouse.y };
      emulateTwoHand(e);
      return;
    }
    if (owner && owner !== mouse) return; // a hand is painting
    mouse.pinch = true; mouse.pinchStrength = 1;
    owner = mouse; state.primary = mouse;
    pointerEvent('down', mouse);
  }
  function onMove(e) {
    if (e.pointerType === 'touch' && touches.has(e.pointerId)) {
      const [x, y] = engine.clientToVideo(e.clientX, e.clientY);
      touches.set(e.pointerId, { x, y });
      if (touches.size >= 2 && twohand) { const [a, b] = [...touches.values()]; twohandUpdate(a, b, 'touch'); return; }
    }
    // coalesced events give smoother strokes on fast drags
    const list = e.isTrusted && e.getCoalescedEvents ? e.getCoalescedEvents() : null;   // synthetic events (showcase) have none
    const evs = list && list.length ? list : [e];
    for (const ce of evs) {
      setMouseFrom(ce);
      if (shiftDrag) { emulateTwoHand(ce); continue; }
      if (owner === mouse) pointerEvent('move', mouse);
    }
    if (!owner && !shiftDrag) { state.primary = mouse; pointerEvent('hover', mouse); }
  }
  function onUp(e) {
    if (e.pointerType === 'touch') {
      touches.delete(e.pointerId);
      if (twohand && twohand.src === 'touch') { if (touches.size < 2) twohandEnd(); return; }
    }
    if (shiftDrag) { shiftDrag = null; twohandEnd(); return; }
    if (owner === mouse) {
      setMouseFrom(e);
      mouse.pinch = false; mouse.pinchStrength = 0;
      owner = null;
      pointerEvent('up', mouse);
    }
    if (e.pointerType === 'touch') mouse.present = false;
  }
  function onLeave(e) {
    if (owner === mouse) return; // captured
    if (e.pointerType !== 'touch') mouse.present = false;
  }
  function onWheel(e) {
    e.preventDefault();
    const unit = e.deltaMode === 1 ? 33 : e.deltaMode === 2 ? 400 : 1;
    // shift+wheel reports deltaX on Windows/Linux: fall back to it so shift-scroll still works
    const raw = e.deltaY || e.deltaX;
    const delta = (raw * unit) / 100;   // +1 per notch, + = scroll down / pinch-out on trackpads
    setMouseFrom(e);
    gesture({ type: 'wheel', delta, x: mouse.x, y: mouse.y, ctrl: e.ctrlKey, shift: e.shiftKey, source: 'mouse' });
  }
  function onKeyShift(e) {
    if (e.key === 'Shift' && e.type === 'keyup' && shiftDrag) { shiftDrag = null; twohandEnd(); }
  }

  if (opts.mouse !== false) {
    canvas.addEventListener('pointerdown', onDown);
    canvas.addEventListener('pointermove', onMove);
    canvas.addEventListener('pointerup', onUp);
    canvas.addEventListener('pointercancel', onUp);
    canvas.addEventListener('pointerleave', onLeave);
    canvas.addEventListener('wheel', onWheel, { passive: false });
    canvas.addEventListener('contextmenu', (e) => e.preventDefault());
    window.addEventListener('keyup', onKeyShift);
  }

  /** Called by the engine every animation frame. */
  function tick() {
    const now = performance.now();
    // hands that vanished without a new detection result (e.g. camera stalled)
    let changed = false;
    for (const h of hands) if (h.present && now - h.lastSeen > LOST_MS * 2) { loseHand(h, now); changed = true; }
    if (changed) afterHands(now);
    if (!owner) state.primary = choosePrimary();
  }

  /** End any in-progress stroke / gesture (e.g. when the active tool changes). */
  function cancel() {
    if (owner) { pointerEvent('up', owner, { cancelled: true }); if (owner === mouse) mouse.pinch = false; else ownerBlocked.add(owner); owner = null; }
    if (twohand) twohandEnd();
    shiftDrag = null;
  }

  function destroy() {
    stop();
    canvas.removeEventListener('pointerdown', onDown);
    canvas.removeEventListener('pointermove', onMove);
    canvas.removeEventListener('pointerup', onUp);
    canvas.removeEventListener('pointercancel', onUp);
    canvas.removeEventListener('pointerleave', onLeave);
    canvas.removeEventListener('wheel', onWheel);
    window.removeEventListener('keyup', onKeyShift);
  }

  Object.assign(state, { start, stop, tick, cancel, destroy, mouse, handsOnly: hands, setArmed });
  // testing / replay hook: feed a HandLandmarker result {landmarks, handednesses} at time t (ms)
  state._ingest = (res, t = performance.now()) => ingest(res, t);
  Object.defineProperty(state, 'pointerDown', { get: () => !!owner, enumerable: true });
  Object.defineProperty(state, 'twohand', { get: () => !!twohand, enumerable: true });
  return state;
}
