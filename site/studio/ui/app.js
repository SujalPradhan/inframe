// Inframe Studio shell: landing → camera explainer → loading → stage.
import { $, clamp, store, sleep } from './kit.js';
import { createStage } from './stage.js';

const q = new URLSearchParams(location.search);
const forceMock = q.has('mock');
const base = new URL('../../', import.meta.url); // site/
const abs = p => new URL(p, base).href;

// ───────── screen transitions
const screens = ['landing', 'permission', 'loading'];
async function show(id) {
  for (const s of screens) {
    const el = $('#' + s); if (s === id) { el.hidden = false; el.classList.remove('leaving'); }
    else if (!el.hidden) { el.classList.add('leaving'); setTimeout(() => { if (el.classList.contains('leaving')) el.hidden = true; }, 450); }
  }
  document.body.dataset.phase = id;
}

// ───────── progress orb
const prog = { v: 0, t: 0 };
function setProgress(t, title, sub) {
  prog.t = Math.max(prog.t, t);
  if (title) $('#loadTitle').textContent = title; if (sub != null) $('#loadSub').textContent = sub;
}
(function loop() {
  prog.v += (prog.t - prog.v) * .08 + (prog.t > prog.v ? .0008 : 0);
  $('#orbProg').style.strokeDashoffset = String(440 * (1 - clamp(prog.v, 0, 1)));
  $('#orbPct').textContent = String(Math.round(prog.v * 100));
  requestAnimationFrame(loop);
})();

// ───────── data
async function getClips() {
  const r = await fetch(abs('clips/clips.json')); const list = await r.json();
  return list.map(c => ({ ...c, src: abs(c.src), poster: abs(c.poster), plate: c.plate ? abs(c.plate) : c.plate, _rel: c }));
}

// ───────── engine loading (real by default, mock on ?mock=1 or if the real one is not available)
async function loadMockModules() { return import('./mock-engine.js'); }
async function bootEngine(canvas, wantHands, notify) {
  if (!forceMock) {
    try {
      notify(.1, 'Loading the engine', 'Compiling shaders');
      const [eng, toolsMod] = await Promise.all([import('../engine/engine.js'), import('../tools/index.js')]);
      const d = toolsMod.default; const list = Array.isArray(d) ? d : (d?.tools || toolsMod.tools || Object.values(toolsMod).filter(x => x && x.id && x.create));
      if (!list.length) throw new Error('no tools registered');
      const engine = await eng.createEngine(canvas, { historyFrames: 48, historyWidth: 480, hands: wantHands });
      notify(.35, 'Engine ready', ''); return { engine, tools: list, mock: false };
    } catch (e) {
      console.warn('[inframe] real engine unavailable, using mock:', e);
      const fresh = canvas.cloneNode(); canvas.replaceWith(fresh); canvas = fresh;
    }
  }
  const m = await loadMockModules();
  notify(.3, 'Loading the engine', 'Demo mode');
  const engine = await m.createMockEngine(canvas, {});
  return { engine, tools: m.mockTools, mock: true };
}

async function startHands(engine, notify) {
  const inp = engine.input; if (!inp) return false;
  if (inp.ready && typeof inp.ready.then === 'function') {            // engine started the camera itself
    notify(.5, 'Waking up the hand tracker', 'Loading the model'); await inp.ready; return true;
  }
  const fn = inp.start || inp.startCamera || inp.enableHands || inp.startHands;
  if (!fn) return !!inp.hands;
  await fn.call(inp, { onProgress: (p, msg) => notify(.35 + .45 * clamp(p, 0, 1), 'Waking up the hand tracker', msg || 'Loading the model') });
  return true;
}

let stageApi = null, wantHands = false, booting = false;
async function boot(hands) {
  if (booting) return; booting = true; wantHands = hands;
  await show('loading'); setProgress(.04, 'Warming up', 'Preparing the stage…');
  $('#stage').hidden = false;
  try {
    const clipsP = getClips();
    let canvas = $('#view');
    const { engine, tools, mock } = await bootEngine(canvas, hands, setProgress);
    const clips = await clipsP;
    let handsOn = false;
    if (hands) {
      try { handsOn = await startHands(engine, setProgress); }
      catch (e) { console.warn('[inframe] camera/hands failed', e); handsOn = false; }
    }
    setProgress(.85, 'Cueing the footage', 'Almost there');
    const last = clips.findIndex(c => c.id === (q.get('clip') || store.get('clip')));
    stageApi = createStage({
      engine, tools, clips, handsMode: handsOn, startClipIndex: Math.max(0, last),
      onEnableHands: async () => {
        try { await startHands(engine, () => {}); stageApi.setHands(true); store.set('mode', 'hands'); stageApi.toast('Hand tracking on'); }
        catch { stageApi.toast('Camera unavailable — staying on mouse'); }
      },
    });
    window.inframe = { engine, tools, stage: stageApi, mock };
    await sleep(500); setProgress(1, 'Ready', ''); await sleep(450);
    store.set('mode', handsOn ? 'hands' : 'mouse'); store.set('seen', store.get('seen', {}));
    store.set('visited', true);
    await show(null);
    $('#loading').hidden = true;
    document.body.dataset.phase = 'stage';
    if (hands && !handsOn) stageApi.toast('Camera unavailable — using mouse');
  } catch (e) {
    console.error(e); $('#loadTitle').textContent = 'Something went wrong'; $('#loadSub').textContent = String(e.message || e);
    booting = false;
  }
}

// ───────── landing
const pv = $('#previewVideo');
pv.src = abs('clips/football/clip.mp4'); pv.play().catch(() => {});
fetch(abs('clips/clips.json')).then(r => r.json()).then(l => { $('#ambient').style.setProperty('--poster', `url("${abs(l[0].poster)}")`); $('#ambient').classList.add('img'); }).catch(() => {});

$('#startBtn').onclick = () => show('permission');
$('#landMouse').onclick = () => boot(false);
$('#allowCam').onclick = () => boot(true);
$('#useMouse').onclick = () => boot(false);

const returning = store.get('visited') && !q.has('landing');
if (q.has('screen')) { const s = q.get('screen'); if (s === 'permission') show('permission'); else if (s === 'loading') { show('loading'); setProgress(.62, 'Waking up the hand tracker', 'Loading the model'); } }
else if (returning) boot(store.get('mode') === 'hands');
else show('landing');
