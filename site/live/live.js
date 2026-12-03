// Inframe Live: control room. Private mirrored preview + HUD; the clean output goes to the call.
import { createEngine } from '../studio/engine/engine.js';
import { dock as ALL_TOOLS, chain as ALL_CHAIN, CHAIN_ORDER } from '../studio/tools/index.js';
import { createHandsFx } from '../studio/ui/hands-fx.js';
import { $, $$, h, clamp, store } from '../studio/ui/kit.js';
import { createCoach } from './coach.js';

// Live roster. Extend later with 'clone', 'portal', 'erase', 'weather', 'timewarp', 'lens'.
const LIVE_ORDER = ['light', 'neon', 'freeze', 'clone', 'portal', 'erase', 'weather', 'timewarp', 'lens'];
const LIVE_NAMES = { light: 'Palm light', neon: 'Air neon', freeze: 'Freeze', clone: 'Clone me', portal: 'Wall portal', erase: 'Vanish', weather: 'Weather', timewarp: 'Instant replay', lens: 'Show and zoom' };
const ROOM_TOOLS = ['erase', 'portal']; // need the room behind you
const Q = new URLSearchParams(location.search);
const DEBUG = Q.has('debug');

const mods = LIVE_ORDER.map((id) => ALL_TOOLS.find((m) => m.id === id)).filter(Boolean);
const chain = ALL_CHAIN.filter((m) => LIVE_ORDER.includes(m.id));
const insts = new Map();
let engine = null, activeId = null, started = false;
let coach = null;
let outWin = null, mirrorOut = !!store.get('live.mirror', false);

const nice = (m) => LIVE_NAMES[m.id] || m.name;
const canvas = $('#view');

// ───────────────────────── start flow
const startActions = $('#startActions'), progress = $('#progress'), denied = $('#denied');
function setProgress(p, msg) {
  progress.hidden = false; startActions.hidden = true; denied.hidden = true;
  $('#progressBar').style.width = Math.round(clamp(p, 0, 1) * 100) + '%';
  if (msg) $('#progressText').textContent = msg;
}
function showDenied(e) {
  progress.hidden = true; startActions.hidden = true; denied.hidden = false;
  const blocked = e && (e.name === 'NotAllowedError' || e.name === 'SecurityError');
  $('#deniedTitle').textContent = blocked ? 'Camera is blocked' : 'No camera found';
  $('#deniedText').textContent = blocked
    ? "Allow camera access for this site (the camera icon in your browser's address bar), then try again."
    : 'Plug in or enable a webcam, close other apps that use it, then try again.';
}

async function start() {
  setProgress(.04, 'Starting camera');
  try {
    if (!engine) {
      engine = await createEngine(canvas, { chainOrder: CHAIN_ORDER, fit: 'contain', quality: 'auto' });
      window.engine = engine;
      for (const m of chain) { try { insts.set(m.id, engine.addTool(m)); } catch (e) { console.warn('tool failed', m.id, e); } }
      engine.input.requireArm = true; engine.input.armed = false;
      engine.input.pinchConfirmMs = 150; engine.input.autoDisarmMs = 45000;
      wireEngine();
    }
    await engine.loadCamera({ deviceId: store.get('live.cam') || undefined, onProgress: (p, msg) => setProgress(.1 + p * .85, msg || 'Loading hand tracking') });
  } catch (e) {
    console.info('camera failed', e?.name || e);
    showDenied(e); return;
  }
  setProgress(.97, 'Loading models');
  enter();
  engine.ready.then(() => { document.body.dataset.models = '1'; }).catch(() => {});
  initCoach();
}

// first-call gesture tutorial (private preview only, DOM only)
function initCoach() {
  if (!coach) coach = createCoach({ engine, setTool: (id) => setTool(id), toolIds: mods.map((m) => m.id), host: $('#stage'), focusEls: [$('#outBtn'), $('#helpBtn')] });
  let seen = false; try { seen = !!store.get('live.coached', false); } catch {}
  if (!seen && !Q.has('nocoach')) setTimeout(() => coach.start(), 1400);
}
function replayCoach() { settings.hidden = true; help.hidden = true; if (coach) coach.start(); }

function enter() {
  started = true;
  $('#app').hidden = false; document.body.dataset.phase = 'app';
  setTimeout(() => { $('#start').hidden = true; }, 700);
  setTool(store.get('live.tool') && mods.some((m) => m.id === store.get('live.tool')) ? store.get('live.tool') : mods[0].id, { silent: true });
  buildDevices();
  requestAnimationFrame(() => placeInd(false));
}

$('#startBtn').onclick = start;
$('#retryBtn').onclick = start;

// ───────────────────────── engine wiring, HUD
function wireEngine() {
  createHandsFx($('#handsfx'), engine);
  buildDock();
  engine.on('arm', onArm);
  engine.on('gesture', onGesture);
  engine.on('camera', (c) => {
    if (c.status === 'segmenter') setProgress(.97, 'Ready');
    if (c.status === 'denied') showDenied(c.error);
  });
  setInterval(pollLayers, 200);
  setInterval(pollSlow, 250);
  requestAnimationFrame(rafHud);
}

// dock
const dockEl = $('#dock'), btns = new Map();
function buildDock() {
  mods.forEach((m, i) => {
    const b = h('button', { class: 'tool', type: 'button', 'data-id': m.id, 'aria-label': nice(m), title: nice(m), onclick: () => setTool(m.id) },
      h('span', { html: m.icon || '' }), h('span', { class: 'n' }, nice(m)), h('kbd', {}, String(i + 1)), h('i', { class: 'dot' }));
    dockEl.append(b); btns.set(m.id, b);
  });
  $('#keyN').textContent = String(mods.length);
}
function placeInd(animate = true) {
  const b = btns.get(activeId), ind = $('#dockInd'); if (!b) return;
  if (!animate) ind.style.transition = 'none';
  ind.style.transform = `translateX(${b.offsetLeft}px)`;
  if (!animate) { void ind.offsetWidth; ind.style.transition = ''; }
}
addEventListener('resize', () => placeInd(false));

function setTool(id, opts = {}) {
  if (!mods.some((m) => m.id === id) || id === activeId) return;
  activeId = id; engine.setActiveTool(id);
  btns.forEach((b, k) => b.classList.toggle('on', k === id));
  placeInd(!opts.silent); store.set('live.tool', id);
  const b = btns.get(id);
  if (!opts.silent) b.animate([{ transform: 'scale(.86)' }, { transform: 'scale(1.1)' }, { transform: 'scale(1)' }], { duration: 450, easing: 'cubic-bezier(.34,1.56,.64,1)' });
  startHints();
}
const step = (d) => { const i = mods.findIndex((m) => m.id === activeId); setTool(mods[(i + d + mods.length) % mods.length].id); };

function pollLayers() {
  for (const m of mods) {
    let on = false; try { on = !!insts.get(m.id)?.isActiveLayer?.(); } catch {}
    btns.get(m.id)?.classList.toggle('layer-on', on);
  }
}

// one-line hint, rotates through the tool's hints
let hintTimer = 0, hintIdx = 0;
function startHints() {
  clearInterval(hintTimer); hintIdx = 0; showHint();
  const m = mods.find((x) => x.id === activeId);
  if ((m?.hints?.length || 0) > 1) hintTimer = setInterval(() => { hintIdx++; showHint(); }, 4200);
}
function showHint() {
  const m = mods.find((x) => x.id === activeId); const hs = m?.hints || []; const el = $('#hint');
  const txt = hs.length ? hs[hintIdx % hs.length].text : (m?.tagline || '');
  el.classList.add('out'); setTimeout(() => { el.textContent = txt; el.classList.remove('out'); }, 180);
}

// arm pill
const pill = $('#pill'), pillText = $('#pillText'), ringFill = $('#ringFill');
let idleUntil = 0, toastT = 0;
function onArm({ armed, reason }) {
  document.body.dataset.armed = armed ? '1' : '0';
  if (armed) { idleUntil = 0; toast('Hands on'); }
  else if (reason === 'idle') { idleUntil = performance.now() + 4000; toast('Hands off after a pause'); }
  else if (reason === 'fist') toast('Hands off');
}
function toast(t) {
  const el = $('#toast'); el.textContent = t; el.classList.add('on');
  clearTimeout(toastT); toastT = setTimeout(() => el.classList.remove('on'), 1800);
}
document.body.dataset.armed = '0';

function rafHud() {
  requestAnimationFrame(rafHud);
  const inp = engine.input, armed = !!inp.armed;
  let hold = 0; for (const hd of inp.hands || []) if (hd.source === 'hand' && hd.present) hold = Math.max(hold, hd.armHold || 0);
  const idle = !armed && performance.now() < idleUntil;
  const st = armed ? 'on' : idle ? 'idle' : 'off';
  if (pill.dataset.state !== st) {
    pill.dataset.state = st;
    pillText.textContent = armed ? 'Hands on' : idle ? 'Hands off. Pinch and hold to resume' : 'Pinch and hold to start';
  }
  ringFill.style.strokeDashoffset = armed ? 0 : String(1 - hold);
}

// global gestures
function onGesture(ev) {
  if (!ev || !engine.input.armed) return;
  if (ev.type === 'swipe') {
    if (ev.dir === 'right') step(1); else if (ev.dir === 'left') step(-1);
  } else if (ev.type === 'palm-hold' && ev.both) {
    engine.resetAll(); toast('Everything cleared');
  } else if (ev.type === 'fist-hold' && ev.both) {
    const f = engine.getTool('freeze'); if (f?.toggleFrame) f.toggleFrame();
  }
}

// slow polling: frozen badge, room capture, debug
function pollSlow() {
  const fr = engine.getTool('freeze'); $('#frozenBadge').hidden = !fr?.frameFrozen;
  const cov = engine.plateCoverage || 0;
  $('#covBar').style.width = Math.round(cov * 100) + '%'; $('#covPct').textContent = Math.round(cov * 100) + '%';
  const needs = ROOM_TOOLS.some((id) => id === activeId || (() => { try { return !!engine.getTool(id)?.isActiveLayer?.(); } catch { return false; } })());
  $('#roomBadge').hidden = !(needs && cov < .9);
  if (DEBUG) {
    const i = engine.input;
    $('#debugReadout').hidden = false;
    $('#debugReadout').textContent = `${engine.stats.fps.toFixed(0)} fps  ${engine.stats.frameMs.toFixed(1)} ms cpu  quality ${engine.quality}\nhands ${(i.detectHz || 0).toFixed(0)} Hz (${i.delegate || 'off'})  seg ${engine.segmenter?.delegate || 'off'}  plate ${Math.round(cov * 100)}%`;
  }
}

// ───────────────────────── output window
window.inframeOutput = {
  stream: () => engine.outputStream({ fps: 30, mirrored: mirrorOut }),
  closed: () => { outWin = null; $('#outBtn').classList.remove('on'); },
};
function openOutput() {
  if (!started) return;
  if (outWin && !outWin.closed) { outWin.focus(); return; }
  engine.outputStream({ fps: 30, mirrored: mirrorOut });
  outWin = window.open('output.html', 'inframe-output', 'popup=yes,width=960,height=540');
  if (!outWin) { toast('Allow pop-ups to open the output window'); return; }
  toast('Output window opened');
}
$('#outBtn').onclick = openOutput;

// ───────────────────────── sheets, settings
const settings = $('#settings'), help = $('#help');
function toggle(el, other) { other.hidden = true; el.hidden = !el.hidden; }
$('#setBtn').onclick = () => toggle(settings, help);
$('#helpBtn').onclick = () => toggle(help, settings);
addEventListener('pointerdown', (e) => { if (!e.target.closest('.sheet, #setBtn, #helpBtn')) { settings.hidden = true; help.hidden = true; } });
$('#coachBtn').onclick = replayCoach; $('#coachBtn2').onclick = replayCoach;
$('#resetBtn').onclick = () => { engine.resetAll(); toast('Everything cleared'); };
const mirrorChk = $('#mirrorChk'); mirrorChk.checked = mirrorOut;
mirrorChk.onchange = () => { mirrorOut = mirrorChk.checked; store.set('live.mirror', mirrorOut); if (engine) engine.outputStream({ fps: 30, mirrored: mirrorOut }); };

async function buildDevices() {
  const sel = $('#camSel');
  try {
    const devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'videoinput');
    const cur = engine.input?.cameraVideo?.srcObject?.getVideoTracks?.()[0]?.getSettings?.().deviceId;
    sel.innerHTML = '';
    devs.forEach((d, i) => sel.append(h('option', { value: d.deviceId, ...(d.deviceId === cur ? { selected: '' } : {}) }, d.label || 'Camera ' + (i + 1))));
    sel.disabled = devs.length < 2;
  } catch { sel.disabled = true; }
}
$('#camSel').onchange = async (e) => {
  const id = e.target.value; store.set('live.cam', id);
  toast('Switching camera');
  try { await engine.loadCamera({ deviceId: id }); } catch (err) { toast('Could not open that camera'); }
};
navigator.mediaDevices?.addEventListener?.('devicechange', () => { if (started) buildDevices(); });

// ───────────────────────── keys
addEventListener('keydown', (e) => {
  if (!started || e.metaKey || e.ctrlKey || e.altKey || /^(SELECT|INPUT)$/.test(e.target.tagName)) return;
  const k = e.key.toLowerCase();
  if (k === 'a') { engine.input.setArmed(!engine.input.armed); }
  else if (k === 'o') openOutput();
  else if (k === 'h') toggle(help, settings);
  else if (k === 'escape') { settings.hidden = true; help.hidden = true; }
  else if (k === 'z') engine.resetTool();
  else if (/^[1-9]$/.test(k) && mods[+k - 1]) setTool(mods[+k - 1].id);
});
