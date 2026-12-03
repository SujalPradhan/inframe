// Inframe Camera runtime: runs in the call page (page world), loaded from the extension on demand by
// src/inject.js the first time the call picks "Inframe Camera". Owns the Inframe Live engine, the real
// webcam, the tracks handed to the call, and a small private control panel (shadow DOM). Nothing in the
// panel reaches the call: the call only gets engine.outputStream() (clean, unmirrored, 960x540).
import { createEngine } from '../app/studio/engine/engine.js';
import { chain as CHAIN, CHAIN_ORDER } from '../app/studio/tools/index.js';

const ID = 'inframe-camera', GROUP = 'inframe-camera-group', LABEL = 'Inframe Camera';
// effects offered in the call, in order (tool id -> friendly name)
const LIVE = [
  ['light', 'Palm light'], ['neon', 'Air neon'], ['freeze', 'Freeze'],
  ['clone', 'Clone me'], ['portal', 'Wall portal'], ['erase', 'Vanish'],
  ['weather', 'Weather'], ['timewarp', 'Instant replay'], ['lens', 'Show and zoom'],
];
const store = {
  get(k, d) { try { const v = localStorage.getItem('inframe.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('inframe.' + k, JSON.stringify(v)); } catch {} },
};

// portal clips are not bundled (they would triple the download); stream them from the public site
globalThis.INFRAME_CLIPS_BASE ??= 'https://sujalpradhan.github.io/inframe/';

export async function createRuntime({ getUserMedia, enumerateDevices }) {
  const ui = createPanel();
  const engine = await createEngine(ui.canvas, {
    chainOrder: CHAIN_ORDER, fixedBuffer: true, mouse: true, hands: false, quality: 'auto', historyFrames: 96,
  });
  window.inframeEngine = engine;
  const enabledIds = new Set(LIVE.map(([id]) => id));
  for (const m of CHAIN) if (enabledIds.has(m.id)) engine.addTool(m);
  const effects = LIVE.filter(([id]) => engine.getTool(id));
  engine.setActiveTool(store.get('tool', effects[0][0]));
  Object.assign(engine.input, { requireArm: true, armed: false, pinchConfirmMs: 150, autoDisarmMs: 45000 });
  engine.stop();
  ui.bind(engine, effects);

  let camStream = null, consumers = 0, idleTimer = 0, mirrored = store.get('mirrorOutput', false);

  async function openCamera(videoConstraints = {}) {
    const want = { ...videoConstraints };
    for (const k of ['deviceId', 'groupId', 'aspectRatio', 'resizeMode', 'width', 'height', 'frameRate']) delete want[k];
    const saved = store.get('realCamera', null);
    Object.assign(want, { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } });
    if (saved) want.deviceId = { ideal: saved };
    const s = await getUserMedia({ video: want, audio: false });
    const old = camStream;
    camStream = s;
    engine.start();
    await engine.loadCamera({ stream: s });
    if (old) old.getTracks().forEach((t) => t.stop());
    ui.setCameras(await enumerateDevices(), s.getVideoTracks()[0]?.getSettings().deviceId);
  }

  function release() {
    consumers = Math.max(0, consumers - 1);
    if (consumers > 0) return;
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      if (consumers > 0) return;
      engine.stopCamera();
      camStream?.getTracks().forEach((t) => t.stop());
      camStream = null;
      engine.stop();
      ui.show(false);
    }, 1500);
  }

  function decorate(t) {
    consumers++;
    let stopped = false;
    const stop = t.stop.bind(t), clone = t.clone.bind(t), gs = t.getSettings.bind(t);
    const gc = t.getCapabilities ? t.getCapabilities.bind(t) : () => ({});
    Object.defineProperty(t, 'label', { value: LABEL, configurable: true });
    t.stop = () => { if (!stopped) { stopped = true; release(); } stop(); };
    t.clone = () => decorate(clone());
    t.getSettings = () => ({ ...gs(), deviceId: ID, groupId: GROUP, width: 960, height: 540, frameRate: 30 });
    t.getCapabilities = () => ({ ...gc(), deviceId: ID, groupId: GROUP });
    t.applyConstraints = async () => {};   // the canvas track has a fixed size; accept and ignore
    t.addEventListener('ended', () => { if (!stopped) { stopped = true; release(); } });
    return t;
  }

  async function acquire(videoConstraints) {
    clearTimeout(idleTimer);
    if (!camStream || camStream.getVideoTracks()[0]?.readyState !== 'live') await openCamera(videoConstraints);
    const base = engine.outputStream({ fps: 30, mirrored }).getVideoTracks()[0];
    ui.show(true);
    return decorate(base.clone());
  }

  ui.onCamera = async (deviceId) => { store.set('realCamera', deviceId); if (camStream) await openCamera(); };
  ui.onMirror = (m) => { mirrored = m; store.set('mirrorOutput', m); engine.outputStream({ fps: 30, mirrored }); };
  ui.mirrored = mirrored;

  // global gestures (only fire while armed): swipe = next/prev effect, both palms = reset, both fists = freeze frame
  engine.on('gesture', (e) => {
    if (e.source !== 'hand') return;
    if (e.type === 'swipe' && (e.dir === 'left' || e.dir === 'right')) {
      const t = engine.activeTool;
      const ok = typeof t?.capturesSwipe === 'function' ? !t.capturesSwipe({ dir: e.dir }) : !t?.capturesSwipe;
      if (!ok) return;
      const i = effects.findIndex(([id]) => id === engine.activeToolId);
      const n = effects[(i + (e.dir === 'right' ? 1 : -1) + effects.length) % effects.length][0];
      engine.setActiveTool(n);
    } else if (e.type === 'palm-hold' && e.both) engine.resetAll();
    else if (e.type === 'fist-hold' && e.both) engine.getTool('freeze')?.toggleFrame?.();
  });
  engine.on('tool', ({ id }) => id && store.set('tool', id));

  return { acquire, engine };
}

// ---------------------------------------------------------------- private control panel (shadow DOM)
const CSS = `
:host { all: initial; }
.panel { position: fixed; left: 16px; bottom: 88px; z-index: 2147483646; font: 500 12px/1.3 system-ui, -apple-system, "Segoe UI", sans-serif;
  color: #ececf1; background: rgba(18, 19, 26, .82); backdrop-filter: blur(14px) saturate(1.3); -webkit-backdrop-filter: blur(14px) saturate(1.3);
  border: 1px solid rgba(255,255,255,.09); border-radius: 16px; box-shadow: 0 10px 40px rgba(0,0,0,.45); padding: 8px; width: 272px;
  opacity: 0; transform: translateY(8px) scale(.98); transition: opacity .25s, transform .35s cubic-bezier(.22,1,.36,1); pointer-events: none; user-select: none; }
.panel.on { opacity: 1; transform: none; pointer-events: auto; }
.panel.min { width: auto; }
.panel.min .body { display: none; }
.top { display: flex; align-items: center; gap: 8px; cursor: grab; padding: 2px 2px 6px; }
.top:active { cursor: grabbing; }
.brand { font-weight: 650; letter-spacing: .01em; }
.state { display: flex; align-items: center; gap: 6px; margin-left: auto; padding: 3px 8px 3px 4px; border-radius: 99px; background: rgba(255,255,255,.06); cursor: pointer; }
.ring { width: 14px; height: 14px; border-radius: 50%; background: conic-gradient(#8b8dff var(--p, 0%), rgba(255,255,255,.14) 0); display: grid; place-items: center; }
.ring::after { content: ""; width: 8px; height: 8px; border-radius: 50%; background: #20212b; }
.armed .ring { background: #7cf0b5; box-shadow: 0 0 10px #7cf0b5aa; }
.armed .ring::after { background: #7cf0b5; }
.btn { appearance: none; border: 0; background: rgba(255,255,255,.06); color: inherit; border-radius: 8px; width: 24px; height: 24px; display: grid; place-items: center; cursor: pointer; font: inherit; }
.btn:hover { background: rgba(255,255,255,.12); }
.preview { position: relative; border-radius: 10px; overflow: hidden; background: #000; aspect-ratio: 16 / 9; }
canvas { display: block; width: 100%; height: 100%; }
.hint { position: absolute; left: 8px; right: 8px; bottom: 6px; font-size: 11px; color: #fff; text-shadow: 0 1px 6px #000; opacity: .9; }
.dock { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px; margin-top: 6px; }
.fx { appearance: none; border: 1px solid transparent; background: rgba(255,255,255,.05); color: #d7d8e0; border-radius: 10px; padding: 6px 4px;
  display: flex; flex-direction: column; align-items: center; gap: 3px; cursor: pointer; font: inherit; font-size: 11px; position: relative; transition: background .2s, border-color .2s; }
.fx svg { width: 18px; height: 18px; }
.fx:hover { background: rgba(255,255,255,.1); }
.fx.on { border-color: #8b8dff; background: rgba(139,141,255,.16); color: #fff; }
.fx.layer::after { content: ""; position: absolute; top: 5px; right: 6px; width: 5px; height: 5px; border-radius: 50%; background: #ff8ad8; }
.row { display: flex; align-items: center; gap: 6px; margin-top: 6px; color: #a9abb8; font-size: 11px; }
select { flex: 1; min-width: 0; background: rgba(255,255,255,.06); color: #ececf1; border: 1px solid rgba(255,255,255,.1); border-radius: 7px; padding: 3px 4px; font: inherit; }
label { display: flex; align-items: center; gap: 5px; cursor: pointer; }
.tips { margin-top: 6px; padding: 5px 8px; border-radius: 8px; background: rgba(139,141,255,.1); color: #c9caf5; font-size: 11px; display: flex; gap: 6px; align-items: center; min-height: 28px; }
.tips b { flex: none; width: 5px; height: 5px; border-radius: 50%; background: #8b8dff; box-shadow: 0 0 6px #8b8dff; }
.tips span { transition: opacity .25s, transform .25s; display: block; }
.tips.out span { opacity: 0; transform: translateY(3px); }
.tips.gone { display: none; }
.note { margin-top: 6px; color: #8d8fa0; font-size: 10.5px; }
.badge { position: absolute; top: 6px; left: 6px; padding: 2px 7px; border-radius: 99px; background: rgba(120,190,255,.9); color: #081018; font-size: 10px; font-weight: 700; display: none; }
.badge.on { display: block; }
`;

// One compact rotating tip for the first few uses. A "use" = armed, then an effect actually touched (pointer down).
// Stored in the page's localStorage as inframe.ext.tips = {uses}; the line disappears after 3 uses.
const TIPS = [
  'Pinch and hold for half a second to start.',
  'Swipe an open palm left or right to switch effects.',
  'Hold your palm still to clear this effect.',
  'Hold a fist for a second to stop.',
  'Both palms: reset all. Both fists: freeze the frame.',
];
function coachTips(engine, el) {
  const span = el.querySelector('span');
  let t = store.get('ext.tips', null);
  let uses = Math.max(0, +(t && t.uses) || 0);
  if (uses >= 3) { el.classList.add('gone'); return; }
  let i = 0, armedUsed = false;
  const show = () => {
    el.classList.add('out');
    setTimeout(() => { span.textContent = TIPS[i++ % TIPS.length]; el.classList.remove('out'); }, 250);
  };
  span.textContent = TIPS[i++];
  const timer = setInterval(show, 4000);
  engine.on('arm', (e) => { if (e.armed) armedUsed = false; });
  engine.on('input', (e) => {
    if (e.type !== 'down' || e.source !== 'hand' || !engine.input.armed || armedUsed) return;
    armedUsed = true; uses++; store.set('ext.tips', { uses });
    if (uses >= 3) { clearInterval(timer); el.classList.add('gone'); }
  });
}

function createPanel() {
  const host = document.createElement('div');
  host.setAttribute('data-inframe', 'panel');
  const root = host.attachShadow({ mode: 'open' });
  root.innerHTML = `<style>${CSS}</style>
  <div class="panel">
    <div class="top"><span class="brand">Inframe</span>
      <span class="state" title="Pinch and hold to start · hold a fist to stop"><span class="ring"></span><span class="stxt">Pinch &amp; hold</span></span>
      <button class="btn min-btn" title="Minimise">–</button></div>
    <div class="body">
      <div class="preview"><canvas></canvas><span class="badge">Frame frozen</span><div class="hint"></div></div>
      <div class="dock"></div>
      <div class="row"><select class="cam" title="Real camera"></select><label><input type="checkbox" class="mirror"> Mirror</label></div>
      <div class="tips"><b></b><span></span></div>
      <div class="note">Only you see this panel.</div>
    </div>
  </div>`;
  const $ = (s) => root.querySelector(s);
  const panel = $('.panel'), canvas = $('canvas');
  const mount = () => (document.body || document.documentElement).appendChild(host);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', mount, { once: true }); else mount();

  // drag
  let drag = null;
  $('.top').addEventListener('pointerdown', (e) => {
    if (e.target.closest('.btn, .state')) return;
    const r = panel.getBoundingClientRect();
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top };
    $('.top').setPointerCapture(e.pointerId);
  });
  $('.top').addEventListener('pointermove', (e) => {
    if (!drag) return;
    const x = Math.max(4, Math.min(innerWidth - 60, e.clientX - drag.dx)), y = Math.max(4, Math.min(innerHeight - 40, e.clientY - drag.dy));
    Object.assign(panel.style, { left: x + 'px', top: y + 'px', bottom: 'auto' });
  });
  $('.top').addEventListener('pointerup', () => { drag = null; });
  $('.min-btn').onclick = () => { panel.classList.toggle('min'); $('.min-btn').textContent = panel.classList.contains('min') ? '+' : '–'; };

  const api = {
    canvas, onCamera: null, onMirror: null, mirrored: false,
    show(on) { panel.classList.toggle('on', !!on); },
    setCameras(list, current) {
      const sel = $('.cam');
      sel.innerHTML = '';
      for (const d of list) if (d.kind === 'videoinput' && d.deviceId !== ID) sel.append(new Option(d.label || 'Camera', d.deviceId, false, d.deviceId === current));
    },
    bind(engine, effects) {
      const dock = $('.dock');
      const btns = new Map();
      for (const [id, name] of effects) {
        const t = engine.getTool(id);
        const mod = CHAIN.find((m) => m.id === id);
        const b = document.createElement('button');
        b.className = 'fx'; b.title = mod?.tagline || name;
        b.innerHTML = (mod?.icon || '') + `<span>${name}</span>`;
        b.onclick = () => engine.setActiveTool(id);
        dock.append(b); btns.set(id, { b, t, mod });
      }
      const hint = $('.hint');
      const sync = () => {
        for (const [id, { b, t }] of btns) {
          b.classList.toggle('on', engine.activeToolId === id);
          let on = false; try { on = !!t.isActiveLayer?.(); } catch {}
          b.classList.toggle('layer', on);
        }
        const mod = btns.get(engine.activeToolId)?.mod;
        hint.textContent = engine.input.armed ? (mod?.hints?.[0]?.text || '') : 'Pinch and hold to start';
        $('.badge').classList.toggle('on', !!engine.getTool('freeze')?.frameFrozen);
      };
      engine.on('tool', sync);
      setInterval(sync, 250);
      const st = $('.state'), stxt = $('.stxt'), ring = $('.ring');
      const paintArm = () => {
        const a = engine.input.armed;
        st.classList.toggle('armed', a);
        stxt.textContent = a ? 'Hands on' : 'Pinch & hold';
        if (!a) {
          const p = Math.max(0, ...engine.input.handsOnly.map((h) => h.armHold || 0));
          ring.style.setProperty('--p', Math.round(p * 100) + '%');
        }
      };
      engine.on('hands', paintArm);
      engine.on('arm', paintArm);
      st.onclick = () => engine.input.setArmed(!engine.input.armed);
      paintArm(); sync();
      $('.cam').onchange = (e) => api.onCamera?.(e.target.value);
      const mir = $('.mirror');
      mir.checked = api.mirrored;
      mir.onchange = () => api.onMirror?.(mir.checked);
      queueMicrotask(() => { mir.checked = api.mirrored; });
      coachTips(engine, $('.tips'));
    },
  };
  return api;
}
