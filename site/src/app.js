// UI shell for "Step into the video".
// Wires: clips.json -> gallery -> (camera + segmenter + gestures + compositor) -> stage with HUD.
//
// Integration surface (see docs/ARCHITECTURE.md):
//   const { createCompositor } = await import('./compositor.js');   comp = createCompositor(canvas)
//   const { createSegmenter }  = await import('./segmentation.js'); seg  = await createSegmenter()
//   const { createGestures }   = await import('./gestures.js');     gest = await createGestures()
//   per frame:  mask = seg.segment(camVideo, ts);  comp.render({ scene, camera, mask, params });
//               ev = gest.update(camVideo, ts)  ->  ev.controls (dx, dy, depthDelta, scaleDelta, gesture, ...)

const $ = (s, r = document) => r.querySelector(s);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} },
};

/* ---------------------------------------------------------------- constants */
const LIM = { x: [-0.05, 1.05], y: [0.34, 0.98], scale: [0.12, 1.6] };
const GAIN = { move: 1.5, depth: 0.9, scale: 1.0 };
const WALK = 0.75;        // depth gesture units -> walking distance up/down the frame (y)
const FLOOR_EPS = 0.03;   // user plane sits this much nearer than the floor at their feet
const PERSPECTIVE = 1.0;  // deeper => proportionally smaller, so walking into the scene reads naturally
const PROFILE_N = 14;     // floor-depth samples along the user's column
const DEBUG = new URLSearchParams(location.search).get('debug') === '1';
const FAKE = new URLSearchParams(location.search).get('fakeperson') === '1';
const NOHANDS = new URLSearchParams(location.search).get('nohands') === '1';
const DEFAULT_START = { depth: 0.5, x: 0.5, y: 1.0, scale: 0.6 };
const COMP_PARAMS = { mirror: true, threshold: 0.5, feather: 0.4, colorMatch: 0.6, lightWrap: 0.35, haze: 0.3, dof: 0.3, grain: 0.3, shadow: 0.5, depthSoftness: 0.02, bottomFade: 0.04, fit: 'cover' };
const MAX_REC_MS = 15000;

const HINTS = [
  { id: 'move', title: 'Pinch & drag to walk around', sub: 'You always stand on the floor. Or drag with your mouse', need: 0.22,
    svg: `<svg viewBox="0 0 64 64"><path class="g-trail" d="M14 32h36"/><g class="g-move"><circle class="g-ring g-pinch" cx="32" cy="32" r="8"/><circle class="g-dot" cx="32" cy="32" r="2.6"/></g></svg>` },
  { id: 'depth', title: 'Pinch, then push away to walk in', sub: 'Pull back to come closer. Or scroll, or Up and Down', need: 0.18,
    svg: `<svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="24" fill="none" stroke="rgba(255,255,255,.14)" stroke-width="2"/><circle cx="32" cy="32" r="15" fill="none" stroke="rgba(255,255,255,.14)" stroke-width="2"/><g class="g-depth"><circle class="g-ring" cx="32" cy="32" r="12"/><circle class="g-dot" cx="32" cy="32" r="3"/></g></svg>` },
  { id: 'scale', title: 'Two hands to resize', sub: 'Pinch with both, spread apart. Or Shift + scroll', need: 0.2,
    svg: `<svg viewBox="0 0 64 64"><path class="g-trail" d="M10 32h44"/><g class="g-l"><circle class="g-ring" cx="22" cy="32" r="7"/><circle class="g-dot" cx="22" cy="32" r="2.4"/></g><g class="g-r"><circle class="g-ring" cx="42" cy="32" r="7"/><circle class="g-dot" cx="42" cy="32" r="2.4"/></g></svg>` },
  { id: 'reset', title: 'Open palm to reset', sub: 'Hold for a second. Or press R', need: 1,
    svg: `<svg viewBox="0 0 64 64"><circle cx="32" cy="32" r="16" fill="none" stroke="rgba(255,255,255,.15)" stroke-width="3"/><circle class="g-prog" cx="32" cy="32" r="16" pathLength="100" fill="none" stroke="#fff" stroke-width="3" stroke-linecap="round" transform="rotate(-90 32 32)"/><circle class="g-dot" cx="32" cy="32" r="3"/></svg>` },
];

const ICON = {
  cam: `<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="6.5" width="12.5" height="11" rx="3"/><path d="m15.5 11 5-2.8v7.6l-5-2.8Z"/></svg>`,
  warn: `<svg viewBox="0 0 24 24" fill="none" stroke="#fff" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 8v5m0 3.5h.01"/><path d="M10.3 4.2 2.6 17.5a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0Z"/></svg>`,
  lock: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="5" y="10.5" width="14" height="9.5" rx="2.5"/><path d="M8 10.5V8a4 4 0 0 1 8 0v2.5"/></svg>`,
  hand: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M8 13V6.5a1.5 1.5 0 0 1 3 0V12m0-1V5a1.5 1.5 0 0 1 3 0v6m0-4.5a1.5 1.5 0 0 1 3 0V14c0 4-2 6-5.5 6S6.5 18 5 15.5L3.5 13a1.5 1.5 0 0 1 2.4-1.8L8 13"/></svg>`,
  film: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="4" width="18" height="16" rx="3"/><path d="M3 9h18M3 15h18M8 4v16M16 4v16"/></svg>`,
};

/* ---------------------------------------------------------------- state */
const S = {
  clips: [], idx: 0, mode: 'landing',
  ready: false, starting: false,
  comp: null, seg: null, gest: null, stream: null, lastMask: null,
  cur: { ...DEFAULT_START }, tgt: { ...DEFAULT_START }, vel: { x: 0, y: 0, scale: 0 },
  showDepth: false, snap: false, rec: null, recTimer: 0, recStart: 0,
  size: { w: 16, h: 9 }, drag: null, lastGesture: 'none', frameN: 0,
  coach: store.get('sitv.coach.v1', {}), coachAcc: { move: 0, depth: 0, scale: 0, reset: 0 }, coachIdx: -1, coachLock: false,
  idleT: 0, switching: false,
  prof: null, profT: 0, profWait: 0, floorD: 0.5, startDepth: null, fade: 0, fadeStart: 0, sim: null,
};

const dom = {
  body: document.body, gallery: $('#gallery'), stepIn: $('#stepIn'), notice: $('#notice'),
  landing: $('#landing'), stageScreen: $('#stage-screen'), wrap: $('#stage-wrap'), stage: $('#stage'), hud: $('#hud-canvas'),
  scene: $('#sceneVideo'), cam: $('#camVideo'), overlay: $('#overlay'), sheet: $('#sheet'),
  thumbs: $('#thumbs'), credit: $('#credit'), toast: $('#toast'), status: $('#status'),
  depthDot: $('#depthbar .dot'), depthTrack: $('#depthbar .track'),
  coach: $('#coach'), flash: $('#flash'), fps: null,
  bg: [...document.querySelectorAll('.bg-layer')],
};
const hctx = dom.hud.getContext('2d');

/* ---------------------------------------------------------------- bootstrap */
const hasWebGL2 = (() => { try { return !!document.createElement('canvas').getContext('webgl2'); } catch { return false; } })();

init();

async function init() {
  if (!hasWebGL2) {
    dom.stepIn.disabled = true;
    dom.notice.hidden = false;
    dom.notice.textContent = 'This demo needs WebGL 2, which this browser or device does not provide. Try a recent Chrome, Edge, Safari or Firefox on a laptop.';
    $('#fine').hidden = true;
  }
  try {
    const q = new URLSearchParams(location.search).get('clips');
    const res = await fetch(q || 'clips/clips.json', { cache: 'no-cache' });
    if (!res.ok) throw new Error(res.status);
    S.clips = await res.json();
  } catch (e) {
    console.warn('clips.json not available', e);
    dom.notice.hidden = false;
    dom.notice.textContent = 'The clip library could not be loaded. Please refresh in a moment.';
    dom.stepIn.disabled = true;
  }
  buildGallery(); buildThumbs();
  if (S.clips.length) setBackdrop(S.clips[0]);
  bindLanding(); bindStage();
  requestAnimationFrame(loop);
}

/* ---------------------------------------------------------------- landing */
function buildGallery() {
  dom.gallery.innerHTML = '';
  S.clips.forEach((c, i) => {
    const b = el('button', 'card' + (i === S.idx ? ' sel' : ''));
    b.type = 'button'; b.setAttribute('aria-label', `${c.title}, ${c.genre}`);
    b.innerHTML = `<div class="card-media"><img src="${c.poster}" alt="" loading="lazy" draggable="false"></div><div class="card-meta"><b>${esc(c.title)}</b><span>${esc(c.genre)}</span></div>`;
    let vid = null;
    const media = $('.card-media', b);
    const play = () => {
      if (matchMedia('(hover: none)').matches) return;
      if (!vid) { vid = el('video'); vid.muted = true; vid.loop = true; vid.playsInline = true; vid.preload = 'auto'; vid.src = c.src; media.appendChild(vid); }
      vid.play().then(() => vid.classList.add('on')).catch(() => {});
    };
    const stop = () => { if (vid) { vid.classList.remove('on'); setTimeout(() => { if (!vid.classList.contains('on')) vid.pause(); }, 500); } };
    b.addEventListener('pointerenter', play); b.addEventListener('pointerleave', stop);
    b.addEventListener('focus', play); b.addEventListener('blur', stop);
    b.addEventListener('click', () => selectLanding(i));
    dom.gallery.appendChild(b);
  });
}
function selectLanding(i) {
  S.idx = i;
  [...dom.gallery.children].forEach((n, k) => n.classList.toggle('sel', k === i));
  dom.gallery.children[i]?.scrollIntoView({ block: 'nearest', inline: 'center', behavior: 'smooth' });
  setBackdrop(S.clips[i]);
  updateThumbs();
}
let bgFlip = 0;
function setBackdrop(c) {
  if (!c) return;
  bgFlip ^= 1;
  const [a, b] = [dom.bg[bgFlip], dom.bg[bgFlip ^ 1]];
  a.style.backgroundImage = `url("${c.poster}")`;
  a.classList.add('on'); b.classList.remove('on');
}
function bindLanding() {
  dom.stepIn.addEventListener('click', () => stepIn());
}

/* ---------------------------------------------------------------- overlay sheets */
function showSheet(html) { dom.sheet.innerHTML = html; dom.overlay.hidden = false; dom.sheet.style.animation = 'none'; void dom.sheet.offsetWidth; dom.sheet.style.animation = ''; }
function hideSheet() { dom.overlay.hidden = true; }

function explainer() {
  return new Promise((resolve) => {
    showSheet(`
      <div class="ico">${ICON.cam}</div>
      <h2>Let's turn on your camera</h2>
      <p>Your browser will ask for permission next. You'll appear inside the scene, and your hands steer.</p>
      <ul>
        <li>${ICON.lock}<span>Everything runs on your device. Video is never uploaded or stored.</span></li>
        <li>${ICON.hand}<span>Raise a hand in view. Pinch to grab, open palm to reset.</span></li>
        <li>${ICON.film}<span>No camera? You can still drag, scroll and explore the scene with a mouse.</span></li>
      </ul>
      <div class="acts"><button class="btn-primary" id="ok" type="button"><span>Continue</span></button><button class="btn-ghost" id="no" type="button">Not now</button></div>`);
    $('#ok').onclick = () => resolve(true); $('#no').onclick = () => { hideSheet(); resolve(false); };
    $('#ok').focus();
  });
}

function errorSheet({ title, text, retry = true }) {
  return new Promise((resolve) => {
    showSheet(`<div class="ico warn">${ICON.warn}</div><h2>${title}</h2><p>${text}</p>
      <div class="acts">${retry ? '<button class="btn-primary" id="retry" type="button"><span>Try again</span></button>' : ''}<button class="btn-ghost" id="close" type="button">Back to gallery</button></div>`);
    if (retry) $('#retry').onclick = () => resolve('retry');
    $('#close').onclick = () => { hideSheet(); resolve('close'); };
  });
}

function loadingSheet() {
  showSheet(`<div class="ico">${ICON.film}</div><h2>Getting your stage ready</h2><p>This takes a few seconds the first time.</p>
    <div class="progress"><i id="pbar"></i></div><div class="pstep" id="pstep">Starting</div>`);
  const w = { cam: 0, clip: 0, seg: 0, hands: 0, comp: 0 };
  const weight = { cam: 20, clip: 15, seg: 30, hands: 30, comp: 5 };
  return {
    set(k, v, label) {
      w[k] = v; const total = Object.keys(w).reduce((s, x) => s + w[x] * weight[x], 0);
      $('#pbar').style.width = Math.max(4, total) + '%';
      if (label) $('#pstep').textContent = label;
    },
  };
}

/* ---------------------------------------------------------------- step in */
async function stepIn() {
  if (S.starting || !S.clips.length) return;
  if (S.ready) { enterStage(); return; }
  S.starting = true;
  try {
    if (!(await explainer())) return;
    for (;;) {
      const r = await startAll();
      if (r === 'ok') break;
      if (r === 'close') return;
    }
    hideSheet();
    await enterStage();
  } finally { S.starting = false; }
}

async function startAll() {
  const prog = loadingSheet();
  prog.set('cam', 0, 'Waiting for camera permission');
  // 1. camera
  if (FAKE) { prog.set('cam', 1, 'Simulated camera'); await initFake(); }
  else try {
    S.stream = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: 'user' }, audio: false });
    dom.cam.srcObject = S.stream; await dom.cam.play();
    prog.set('cam', 1, 'Camera ready');
  } catch (e) {
    console.warn('camera', e);
    const name = e && e.name;
    const denied = name === 'NotAllowedError' || name === 'SecurityError';
    const none = name === 'NotFoundError' || name === 'OverconstrainedError';
    return errorSheet({
      title: denied ? 'Camera access is off' : none ? 'No camera found' : 'The camera would not start',
      text: denied ? 'Allow camera access using the icon in your address bar, then try again. Your video stays on this device.'
        : none ? 'Connect a webcam and try again.' : 'Another app may be using it. Close it and try again.',
    });
  }
  // 2. models + clip in parallel
  try {
    const [compMod, segMod] = await Promise.all([import('./compositor.js'), import('./segmentation.js')]);
    const clipP = loadClip(S.clips[S.idx], false).then(() => prog.set('clip', 1));
    prog.set('seg', 0.1, 'Loading person model');
    const segP = segMod.createSegmenter().then((s) => { prog.set('seg', 1, 'Person model ready'); return s; });
    prog.set('hands', 0.1);
    const gestP = (FAKE || NOHANDS ? Promise.resolve(null) : import('./gestures.js').then((m) => m.createGestures()))
      .then((g) => { prog.set('hands', 1, 'Hand tracking ready'); return g; })
      .catch((e) => { console.warn('gestures unavailable', e); prog.set('hands', 1); return null; });
    [S.seg, S.gest] = await Promise.all([segP, gestP, clipP]);
    prog.set('comp', 0.5, 'Setting the stage');
    S.comp = compMod.createCompositor(dom.stage, { autoResize: true, maxDpr: 1.5, preserveDrawingBuffer: false });
    if (DEBUG) initDebug();
    prog.set('comp', 1, 'Ready');
    S.ready = true;
    await sleep(350);
    return 'ok';
  } catch (e) {
    console.error(e);
    stopStream();
    return errorSheet({ title: 'Something did not load', text: 'The models could not be downloaded. Check your connection and try again.' });
  }
}

function stopStream() { S.stream?.getTracks().forEach((t) => t.stop()); S.stream = null; }

/* ---------------------------------------------------------------- stage */
async function enterStage() {
  S.mode = 'stage';
  dom.stageScreen.hidden = false;
  dom.body.classList.remove('is-landing'); dom.body.classList.add('is-stage');
  layout();
  await applyClip(S.idx, { snap: true, load: true });
  dom.scene.play().catch(() => {});
  if (!S.gest) toast('Hand tracking unavailable. Use mouse: drag, scroll, Shift + scroll');
  setStatus();
  poke();
  if (!S.coachStart) { S.coachStart = true; setTimeout(nextCoach, 1500); }
}

function leaveStage() {
  S.mode = 'landing';
  if (S.rec) stopRecording();
  dom.body.classList.remove('is-stage', 'idle'); dom.body.classList.add('is-landing');
  dom.scene.pause();
  setTimeout(() => { if (S.mode === 'landing') dom.stageScreen.hidden = true; }, 650);
  selectLanding(S.idx);
  if (document.fullscreenElement) document.exitFullscreen?.();
}

function loadClip(clip, play = true) {
  return new Promise((resolve, reject) => {
    const v = dom.scene;
    if (v.getAttribute('data-id') === clip.id && v.readyState >= 2) return resolve();
    v.setAttribute('data-id', clip.id);
    const done = () => { v.removeEventListener('loadeddata', done); v.removeEventListener('error', fail); resolve(); };
    const fail = () => { v.removeEventListener('loadeddata', done); v.removeEventListener('error', fail); reject(new Error('clip failed')); };
    v.addEventListener('loadeddata', done); v.addEventListener('error', fail);
    v.src = clip.src; v.load();
    if (play) v.play().catch(() => {});
  });
}

async function applyClip(i, { snap = false, load = false } = {}) {
  if (S.switching) return; S.switching = true;
  const clip = S.clips[i];
  try {
    if (!snap) dom.stage.classList.add('swap');
    if (!snap) await sleep(260);
    S.idx = i;
    if (load || !snap) { try { await loadClip(clip); } catch { toast('That clip could not be loaded'); } }
    const st = { ...DEFAULT_START, ...(clip.start || {}) };
    S.tgt = { ...st }; S.cur = { ...st }; S.vel = { x: 0, y: 0, scale: 0 };
    S.startPlace = st; S.startDepth = null; S.prof = null; S.profWait = 3; S.floorD = st.depth; S.fade = S.fade || 0;
    S.size = { w: clip.width || 16, h: clip.height || 9 };
    layout();
    dom.scene.play().catch(() => {});
    updateThumbs(); renderCredit(clip); setBackdrop(clip);
  } finally {
    S.switching = false;
    requestAnimationFrame(() => dom.stage.classList.remove('swap'));
  }
}

function step(dir) {
  const n = S.clips.length; if (!n) return;
  const i = (S.idx + dir + n) % n;
  if (S.mode === 'stage') applyClip(i); else selectLanding(i);
}

function buildThumbs() {
  dom.thumbs.innerHTML = '';
  S.clips.forEach((c, i) => {
    const b = el('button', 'thumb'); b.type = 'button'; b.setAttribute('aria-label', c.title);
    b.innerHTML = `<img src="${c.poster}" alt="" draggable="false">`;
    b.title = `${c.title} · ${c.genre}`;
    b.addEventListener('click', (e) => { e.stopPropagation(); if (i !== S.idx) applyClip(i); });
    dom.thumbs.appendChild(b);
  });
}
function updateThumbs() { [...dom.thumbs.children].forEach((n, k) => n.classList.toggle('sel', k === S.idx)); }
function renderCredit(c) {
  const cr = c.credit || {};
  dom.credit.innerHTML = `<b>${esc(c.title)}</b> &middot; ${cr.url ? `<a href="${esc(cr.url)}" target="_blank" rel="noopener">${esc(cr.author || 'Source')}</a>` : esc(cr.author || '')}${cr.source ? ` on ${esc(cr.source)}` : ''}`;
}

/* Fit the 16:9 (clip aspect) stage inside the viewport */
function layout() {
  const vw = innerWidth, vh = innerHeight, ar = S.size.w / S.size.h;
  let w = vw, h = vw / ar; if (h > vh) { h = vh; w = vh * ar; }
  const dpr = Math.min(devicePixelRatio || 1, 2);
  // The compositor owns the stage canvas' pixel size (autoResize); we only set its CSS size.
  for (const c of [dom.stage, dom.hud]) { c.style.width = w + 'px'; c.style.height = h + 'px'; }
  dom.hud.width = Math.round(w * dpr); dom.hud.height = Math.round(h * dpr);
  S.rect = { w, h, dpr };
}
addEventListener('resize', () => { if (S.mode === 'stage') layout(); });

/* ---------------------------------------------------------------- main loop */
let lastT = performance.now(), lastGestT = 0;
function loop(t) {
  requestAnimationFrame(loop);
  const dt = Math.min((t - lastT) / 1000, 0.05); lastT = t;
  if (S.mode !== 'stage' || !S.comp || S.switching) return;
  const sv = dom.scene, cv = FAKE ? S.sim?.canvas : dom.cam;
  if (sv.readyState < 2 || !cv) return;
  const camReady = FAKE || cv.readyState >= 2;

  // gestures (throttled to ~30 Hz; update() never double-applies deltas)
  let ctl = null;
  if (S.gest && camReady && t - lastGestT > 30) {
    lastGestT = t;
    try { ctl = S.gest.update(cv, t).controls; } catch (e) { console.warn(e); }
  }
  if (ctl) applyControls(ctl); else drawCursors(null);

  // critically damped springs on where the user stands
  for (const k of ['x', 'y', 'scale']) {
    const st = k === 'scale' ? 0.2 : k === 'y' ? 0.2 : 0.14;
    [S.cur[k], S.vel[k]] = smoothDamp(S.cur[k], S.tgt[k], S.vel[k], st, dt);
  }
  refreshFloor(t);
  // The floor has depth too: the user's plane is kept just nearer than the floor under their feet.
  const fd = floorDepthAt(S.cur.y);
  if (fd != null) S.floorD += (fd - S.floorD) * Math.min(1, dt * 14); // hides profile refresh steps
  if (S.startDepth == null && S.prof) S.startDepth = S.floorD;
  const udepth = clamp(S.floorD + FLOOR_EPS, 0, 1);
  const persp = Math.pow((0.45 + S.floorD) / (0.45 + (S.startDepth ?? S.floorD)), PERSPECTIVE);
  if (S.fade > 0 || (S.lastMask && S.lastMask.ready)) { if (!S.fadeStart) S.fadeStart = t; S.fade = easeOut(clamp((t - S.fadeStart) / 900, 0, 1)); }
  const params = { ...COMP_PARAMS, depth: udepth, x: S.cur.x, y: S.cur.y, scale: S.cur.scale * persp, opacity: S.fade, showDepth: S.showDepth, bottomFade: FAKE ? 0 : COMP_PARAMS.bottomFade };
  updateDepthBar(udepth);

  if (camReady) {
    let mask = null;
    try { mask = S.seg.segment(cv, t); } catch (e) { console.warn(e); }
    if (mask) S.lastMask = mask;
    if (FAKE) drawFake(t);
    if (S.lastMask) {
      try { S.comp.render({ scene: sv, camera: cv, mask: S.lastMask, params }); S.rendered = true; if (S.profWait > 0) S.profWait--; }
      catch (e) { if (!S.renderErr) { S.renderErr = true; console.error(e); toast('Rendering hiccup'); } }
      // toBlob straight after render: the drawing buffer is not preserved between frames
      if (S.snap && S.rendered) { S.snap = false; savePNG(); }
    }
  }
  if (S.rec) updateRecTime();
  if (DEBUG) tickDebug(t);
}

/* Floor contact: sample the scene depth down the user's column so that "depth" and "y" are one thing. */
function refreshFloor(t) {
  if (!S.comp || S.profWait > 0) return;
  const moved = !S.prof || Math.abs(S.cur.x - S.prof.x) > 0.006;
  if (t - S.profT < (moved ? 150 : 700)) return;
  S.profT = t;
  const x = clamp(S.cur.x, 0.02, 0.98), ys = [], ds = [];
  for (let i = 0; i < PROFILE_N; i++) {
    const y = LIM.y[0] + (LIM.y[1] - LIM.y[0]) * (i / (PROFILE_N - 1));
    const d = S.comp.depthAt(x, y - 0.01);
    if (d == null) return;
    ys.push(y); ds.push(d);
  }
  // Keep the floor-like envelope: going up the frame the floor only gets farther, never nearer.
  for (let i = PROFILE_N - 2; i >= 0; i--) ds[i] = Math.min(ds[i], ds[i + 1] - 0.002);
  for (let i = 1; i < PROFILE_N - 1; i++) ds[i] = (ds[i - 1] + 2 * ds[i] + ds[i + 1]) / 4;
  S.prof = { x: S.cur.x, ys, ds };
}
function floorDepthAt(y) {
  const p = S.prof; if (!p) return null;
  const n = p.ys.length, f = clamp((y - p.ys[0]) / (p.ys[n - 1] - p.ys[0]), 0, 1) * (n - 1);
  const i = Math.min(n - 2, Math.floor(f)), k = f - i;
  return p.ds[i] * (1 - k) + p.ds[i + 1] * k;
}
const easeOut = (x) => 1 - Math.pow(1 - x, 3);

/* Simulated camera for headless testing (?fakeperson=1): a person standing in a room. */
async function initFake() {
  const img = new Image(); img.src = 'dev/fake-person.png'; await img.decode();
  const c = document.createElement('canvas'); c.width = 640; c.height = 360;
  S.sim = { canvas: c, ctx: c.getContext('2d'), img }; drawFake(0);
}
function drawFake(t) {
  const { ctx, img } = S.sim;
  const g = ctx.createLinearGradient(0, 0, 640, 360); g.addColorStop(0, '#d9c8b0'); g.addColorStop(1, '#8a7a68');
  ctx.fillStyle = g; ctx.fillRect(0, 0, 640, 360);
  ctx.fillStyle = 'rgba(60,50,40,0.35)'; ctx.fillRect(470, 40, 120, 200);
  ctx.drawImage(img, 235 + Math.sin(t / 900) * 6, 8, 170, 344);
}

/* ?debug=1 */
function initDebug() {
  const d = el('div'); d.id = 'dbg';
  d.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:50;font:11px/1.3 ui-monospace,monospace;color:#fff;background:rgba(0,0,0,.55);padding:4px 7px;border-radius:6px;pointer-events:none';
  document.body.appendChild(d); S.dbg = { d, n: 0, t0: performance.now() };
}
function tickDebug(t) {
  const g = S.dbg; if (!g) return; g.n++;
  if (t - g.t0 > 500) {
    g.d.textContent = `${Math.round(g.n * 1000 / (t - g.t0))} fps  depth ${S.floorD.toFixed(2)}  y ${S.cur.y.toFixed(2)}  ${S.comp.canvas.width}x${S.comp.canvas.height}`;
    g.n = 0; g.t0 = t;
  }
}

function smoothDamp(cur, target, vel, smooth, dt) {
  const omega = 2 / Math.max(smooth, 1e-3), x = omega * dt;
  const e = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  const change = cur - target, temp = (vel + omega * change) * dt;
  return [target + (change + temp) * e, (vel - omega * temp) * e];
}

// dDepth > 0 = come closer (walk toward the camera, down the frame), < 0 = walk deeper into the scene.
function nudge(dx, dy, dDepth, dScale) {
  const t = S.tgt;
  if (dx) t.x = clamp(t.x + dx, ...LIM.x);
  if (dy || dDepth) t.y = clamp(t.y + dy + dDepth * WALK, ...LIM.y);
  if (dScale) t.scale = clamp(t.scale * Math.exp(dScale), ...LIM.scale);
}

function applyControls(c) {
  if (c.gesture === 'reset') { resetPlacement(); coachCredit('reset', 1); }
  else {
    // dx/dy are fractions of the camera frame; the stage maps it 1:1 (mirrored) then GAIN
    nudge(c.dx * GAIN.move, c.dy * GAIN.move, -c.depthDelta * GAIN.depth, c.scaleDelta * GAIN.scale);
    coachCredit('move', Math.hypot(c.dx, c.dy)); coachCredit('depth', Math.abs(c.depthDelta)); coachCredit('scale', Math.abs(c.scaleDelta));
  }
  if (c.gesture !== S.lastGesture) { S.lastGesture = c.gesture; setStatus(c.gesture); }
  if (c.gesture !== 'none') poke(true);
  drawCursors(c);
}

function resetPlacement() { const p = S.startPlace || DEFAULT_START; S.tgt = { x: p.x, y: p.y, scale: p.scale }; toast('Back to the start'); }

const STATUS = { none: ['', 'Looking for your hands'], hand: ['live', 'Hand detected'], pinch: ['grab', 'Moving'], pinch2: ['grab', 'Resizing'], palm: ['live', 'Hold to reset'], reset: ['live', 'Reset'] };
function setStatus(g = 'none') {
  const [cls, label] = S.gest ? (STATUS[g] || STATUS.hand) : ['', 'Mouse mode'];
  dom.status.className = 'glass pill hud-top-right ' + cls;
  dom.status.lastElementChild.textContent = label;
}

function updateDepthBar(d) {
  const h = dom.depthTrack.clientHeight; if (!h) return;
  const y = (1 - clamp(d, 0, 1)) * h;
  dom.depthDot.style.transform = `translateY(${y.toFixed(1)}px)`;
}

/* HUD hand cursors */
function drawCursors(c) {
  const { w, h, dpr } = S.rect || {}; if (!w) return;
  hctx.setTransform(dpr, 0, 0, dpr, 0, 0); hctx.clearRect(0, 0, w, h);
  if (!c || !c.cursors?.length) return;
  const pts = c.cursors.map((k) => ({ ...k, px: k.x * w, py: k.y * h }));
  if (pts.length === 2 && pts[0].pinching && pts[1].pinching) {
    hctx.strokeStyle = 'rgba(255,255,255,.45)'; hctx.lineWidth = 1.5; hctx.setLineDash([2, 7]); hctx.lineCap = 'round';
    hctx.beginPath(); hctx.moveTo(pts[0].px, pts[0].py); hctx.lineTo(pts[1].px, pts[1].py); hctx.stroke(); hctx.setLineDash([]);
  }
  for (const p of pts) {
    const r = p.pinching ? 9 : 22 - 13 * p.pinch;
    if (p.pinching) { const g = hctx.createRadialGradient(p.px, p.py, 0, p.px, p.py, 40); g.addColorStop(0, 'rgba(255,255,255,.35)'); g.addColorStop(1, 'rgba(255,255,255,0)'); hctx.fillStyle = g; hctx.beginPath(); hctx.arc(p.px, p.py, 40, 0, 7); hctx.fill(); }
    hctx.beginPath(); hctx.arc(p.px, p.py, r, 0, Math.PI * 2);
    hctx.strokeStyle = p.pinching ? '#fff' : 'rgba(255,255,255,.7)'; hctx.lineWidth = p.pinching ? 2.5 : 1.75; hctx.stroke();
    hctx.beginPath(); hctx.arc(p.px, p.py, p.pinching ? 3.2 : 2, 0, Math.PI * 2); hctx.fillStyle = '#fff'; hctx.fill();
    if (c.gesture === 'palm' && p.open && c.palmProgress > 0) {
      hctx.beginPath(); hctx.arc(p.px, p.py, 30, -Math.PI / 2, -Math.PI / 2 + c.palmProgress * Math.PI * 2);
      hctx.strokeStyle = '#fff'; hctx.lineWidth = 3; hctx.lineCap = 'round'; hctx.stroke();
    }
  }
}

/* ---------------------------------------------------------------- mouse / keyboard fallbacks */
function bindStage() {
  dom.wrap.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    S.drag = { id: e.pointerId, x: e.clientX, y: e.clientY }; dom.wrap.classList.add('dragging');
    dom.wrap.setPointerCapture(e.pointerId);
  });
  dom.wrap.addEventListener('pointermove', (e) => {
    poke();
    if (!S.drag || S.drag.id !== e.pointerId || !S.rect) return;
    const dx = (e.clientX - S.drag.x) / S.rect.w, dy = (e.clientY - S.drag.y) / S.rect.h;
    S.drag.x = e.clientX; S.drag.y = e.clientY;
    nudge(dx, dy, 0, 0); coachCredit('move', Math.hypot(dx, dy));
  });
  const end = (e) => { if (S.drag && S.drag.id === e.pointerId) { S.drag = null; dom.wrap.classList.remove('dragging'); } };
  dom.wrap.addEventListener('pointerup', end); dom.wrap.addEventListener('pointercancel', end);
  dom.stageScreen.addEventListener('wheel', (e) => {
    e.preventDefault(); poke();
    const d = e.deltaY || e.deltaX; const k = e.deltaMode === 1 ? 33 : 1;
    if (e.shiftKey) { const s = -d * k * 0.0015; nudge(0, 0, 0, s); coachCredit('scale', Math.abs(s)); }
    else { const s = -d * k * 0.0012; nudge(0, 0, s, 0); coachCredit('depth', Math.abs(s)); }
  }, { passive: false });
  dom.stageScreen.addEventListener('pointermove', () => poke());

  $('#back').onclick = leaveStage;
  $('#btnDepth').onclick = toggleDepth; $('#btnSnap').onclick = () => { S.snap = true; };
  $('#btnRec').onclick = toggleRec; $('#btnReset').onclick = () => { resetPlacement(); coachCredit('reset', 1); };
  $('#btnHelp').onclick = () => { S.coach = {}; store.set('sitv.coach.v1', S.coach); S.coachAcc = { move: 0, depth: 0, scale: 0, reset: 0 }; nextCoach(); };
  $('#btnFull').onclick = toggleFull;

  addEventListener('keydown', (e) => {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key;
    if (S.mode === 'landing') {
      if (!dom.overlay.hidden) return;
      if (k === 'ArrowRight') step(1); else if (k === 'ArrowLeft') step(-1); else if (k === 'Enter' && document.activeElement === document.body) stepIn();
      return;
    }
    if (k === 'ArrowRight') step(1); else if (k === 'ArrowLeft') step(-1);
    else if (k === 'ArrowUp') { nudge(0, 0, -0.06, 0); coachCredit('depth', 0.06); e.preventDefault(); }
    else if (k === 'ArrowDown') { nudge(0, 0, 0.06, 0); coachCredit('depth', 0.06); e.preventDefault(); }
    else if (k === 'r' || k === 'R') { resetPlacement(); coachCredit('reset', 1); }
    else if (k === 'd' || k === 'D') toggleDepth();
    else if (k === 's' || k === 'S') S.snap = true;
    else if (k === 'c' || k === 'C') toggleRec();
    else if (k === 'f' || k === 'F') toggleFull();
    else if (k === '?' || k === '/') $('#btnHelp').click();
    else if (k === 'Escape' && !document.fullscreenElement) leaveStage();
    poke();
  });
}

function toggleDepth() { S.showDepth = !S.showDepth; $('#btnDepth').setAttribute('aria-pressed', S.showDepth); toast(S.showDepth ? 'Depth view' : 'Scene view'); }
function toggleFull() { if (document.fullscreenElement) document.exitFullscreen(); else document.documentElement.requestFullscreen?.().catch(() => {}); }

function poke(soft) {
  dom.body.classList.remove('idle');
  clearTimeout(S.idleT);
  S.idleT = setTimeout(() => { if (S.mode === 'stage' && dom.overlay.hidden) dom.body.classList.add('idle'); }, soft ? 2600 : 3200);
}

/* ---------------------------------------------------------------- snapshot & record */
const stamp = () => new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
function download(blob, name) {
  const a = el('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 4000);
}
function savePNG() {
  dom.stage.toBlob((b) => {
    if (!b) return toast('Snapshot failed');
    dom.flash.classList.remove('go'); void dom.flash.offsetWidth; dom.flash.classList.add('go');
    download(b, `step-into-${S.clips[S.idx].id}-${stamp()}.png`); toast('Snapshot saved');
  }, 'image/png');
}
function toggleRec() { S.rec ? stopRecording() : startRecording(); }
function startRecording() {
  if (!window.MediaRecorder || !dom.stage.captureStream) return toast('Recording is not supported in this browser');
  const type = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm', 'video/mp4'].find((t) => MediaRecorder.isTypeSupported(t));
  const chunks = [];
  try {
    const rec = new MediaRecorder(dom.stage.captureStream(30), { mimeType: type, videoBitsPerSecond: 6e6 });
    rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
    rec.onstop = () => { const b = new Blob(chunks, { type: rec.mimeType }); download(b, `step-into-${S.clips[S.idx].id}-${stamp()}.${rec.mimeType.includes('mp4') ? 'mp4' : 'webm'}`); toast('Clip saved'); };
    rec.start(250); S.rec = rec; S.recStart = performance.now();
    S.recTimer = setTimeout(stopRecording, MAX_REC_MS);
    $('#btnRec').classList.add('on'); toast('Recording, up to 15 seconds');
  } catch (e) { console.warn(e); toast('Could not start recording'); }
}
function stopRecording() {
  clearTimeout(S.recTimer);
  if (S.rec && S.rec.state !== 'inactive') S.rec.stop();
  S.rec = null; $('#btnRec').classList.remove('on');
}
function updateRecTime() {
  const s = Math.floor((performance.now() - S.recStart) / 1000);
  $('.rtime', $('#btnRec')).textContent = `0:${String(s).padStart(2, '0')}`;
}

/* ---------------------------------------------------------------- coach marks */
function coachCredit(id, amount) {
  if (S.coachIdx < 0 || S.coachLock) return;
  const h = HINTS[S.coachIdx]; if (!h || h.id !== id || S.coach[id]) return;
  S.coachAcc[id] += amount;
  if (S.coachAcc[id] >= h.need) completeCoach(h);
}
function completeCoach(h) {
  S.coach[h.id] = true; store.set('sitv.coach.v1', S.coach); S.coachLock = true;
  dom.coach.classList.add('done'); renderDots();
  $('.coach-text b', dom.coach).textContent = 'Nice';
  $('.coach-text small', dom.coach).textContent = '';
  setTimeout(() => { dom.coach.classList.remove('on'); setTimeout(() => { S.coachLock = false; nextCoach(); }, 700); }, 900);
}
function nextCoach() {
  if (S.mode !== 'stage') { setTimeout(nextCoach, 1500); return; }
  const i = HINTS.findIndex((h) => !S.coach[h.id]);
  if (i < 0) { S.coachIdx = -1; dom.coach.classList.remove('on'); return; }
  S.coachIdx = i; const h = HINTS[i];
  dom.coach.classList.remove('done');
  $('.coach-icon', dom.coach).innerHTML = h.svg;
  $('.coach-text b', dom.coach).textContent = h.title;
  $('.coach-text small', dom.coach).textContent = S.gest ? h.sub : h.sub.split('. ').pop().replace(/^Or /, 'Use ');
  renderDots();
  requestAnimationFrame(() => dom.coach.classList.add('on'));
}
function renderDots() {
  const d = $('.coach-dots', dom.coach); d.innerHTML = '';
  HINTS.forEach((h, i) => { const n = el('i', S.coach[h.id] ? 'done' : i === S.coachIdx ? 'cur' : ''); d.appendChild(n); });
  // the dots live inside the text column visually
  const t = $('.coach-text', dom.coach); if (d.parentNode !== t) t.appendChild(d);
}

/* ---------------------------------------------------------------- misc */
let toastT = 0;
function toast(msg) { dom.toast.textContent = msg; dom.toast.classList.add('on'); clearTimeout(toastT); toastT = setTimeout(() => dom.toast.classList.remove('on'), 2200); }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
