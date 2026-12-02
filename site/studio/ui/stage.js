// Stage controller: dock, clips, layers, actions, global gestures, hand chip, coaching, showcase.
import { $, $$, h, ICONS, clamp, store, glyph } from './kit.js';
import { createHandsFx } from './hands-fx.js';
import { createCoach, createWatch } from './coach.js';
import { createShowcase } from './showcase.js';

// Keyboard: 1-9, then 0, -, = for tools 10-12, then Q W E for tools 13-15 (R is reset all); [ ] cycle through all of them.
export const TOOL_KEYS = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '-', '=', 'Q', 'W', 'E'];
// Clip a tool looks best on (shown as a subtle "Try on …" chip when you are on another clip).
const SUGGEST = { light: 'night', neon: 'night', weather: 'nature', grade: 'city', erase: 'city', freeze: 'city', portal: 'city', slice: 'night', focus: 'travel', liquify: 'nature' };

export function createStage({ engine, tools, chain, clips, handsMode, onEnableHands, startClipIndex = 0, debug = false, demo = false }) {
  const mods = tools; // dock order
  const insts = new Map(); // id -> instance
  const byId = new Map(mods.map(m => [m.id, m]));
  let activeId = null, clipIdx = -1, hands = !!handsMode, destroyed = false, showcase = null;

  const dockTrack = $('#dockTrack'), dockInd = $('#dockInd'), dock = $('#dock');
  const watch = createWatch();
  const coach = createCoach($('#coach'), { watch, isHands: () => hands });
  createHandsFx($('#handsfx'), engine);
  document.body.dataset.input = hands ? 'hands' : 'mouse';

  // ───────── tools / dock (engine gets them in pass-chain order, the dock shows dock order)
  for (const m of (chain && chain.length ? chain : mods)) { try { insts.set(m.id, engine.addTool(m)); } catch (e) { console.warn('tool failed', m.id, e); } }
  const btns = new Map();
  mods.forEach((m, i) => {
    const b = h('button', { class: 'tool', type: 'button', 'data-id': m.id, 'aria-label': m.name, onclick: () => setTool(m.id) },
      h('span', { html: m.icon || '' }), TOOL_KEYS[i] ? h('kbd', {}, TOOL_KEYS[i]) : null);
    b.addEventListener('pointerenter', () => tip(b, m, i)); b.addEventListener('pointerleave', hideTip); b.addEventListener('focus', () => tip(b, m, i)); b.addEventListener('blur', hideTip);
    dockTrack.append(b); btns.set(m.id, b);
  });
  const tipEl = h('div', { class: 'tip' }); document.body.append(tipEl);
  function tip(b, m, i) {
    const r = b.getBoundingClientRect(); tipEl.innerHTML = '';
    tipEl.append(h('b', {}, m.name), TOOL_KEYS[i] ? h('small', {}, TOOL_KEYS[i]) : '', m.tagline ? h('span', {}, m.tagline) : '');
    tipEl.style.left = clamp(r.left + r.width / 2, 120, innerWidth - 120) + 'px'; tipEl.style.top = (r.top - 50) + 'px'; tipEl.classList.add('on');
  }
  function hideTip() { tipEl.classList.remove('on'); }

  function placeInd(animate = true) {
    const b = btns.get(activeId); if (!b) return;
    if (!animate) dockInd.style.transition = 'none';
    dockInd.style.transform = `translateX(${b.offsetLeft + 6}px)`;
    if (!animate) { void dockInd.offsetWidth; dockInd.style.transition = ''; }
    const l = b.offsetLeft - dock.clientWidth / 2 + 29; if (dock.scrollWidth > dock.clientWidth) dock.scrollTo({ left: l, behavior: animate ? 'smooth' : 'auto' });
  }
  function setTool(id, opts = {}) {
    if (!byId.has(id)) return;
    const first = activeId === null; const prev = activeId; if (prev === id) return;
    // Passing through a tool must not leave it on: "live" tools (focus, look around, x-ray…) engage as soon as
    // they are active. If you leave one you never pinched, scrolled or two-handed — and it had no edits before
    // you came — it is cleared on the way out.
    if (prev && !visit.touched && !visit.hadLayer) { try { if (insts.get(prev)?.isActiveLayer?.()) engine.resetTool(prev); } catch {} }
    let had = false; try { had = !!insts.get(id)?.isActiveLayer?.(); } catch {}
    visit = { touched: false, hadLayer: had };
    activeId = id;
    engine.setActiveTool(id);
    btns.forEach((b, k) => b.classList.toggle('on', k === id));
    placeInd(!first); if (!opts.silent || first) store.set('tool', id);
    const b = btns.get(id); b.animate([{ transform: 'scale(.82)' }, { transform: 'scale(1.12)' }, { transform: 'scale(1)' }], { duration: 480, easing: 'cubic-bezier(.34,1.56,.64,1)' });
    buildParams(); hideTip(); syncSuggest();
    if (!first && !opts.silent) coach.showTool(byId.get(id));
    if (opts.dir) cue(opts.dir);
  }
  const order = () => mods.map(m => m.id);
  function step(d, dir) { const o = order(); const i = o.indexOf(activeId); setTool(o[(i + d + o.length) % o.length], { dir: dir || (d > 0 ? 'right' : 'left') }); }
  function cue(dir) { const e = $(dir === 'left' ? '#swipeL' : '#swipeR'); e.classList.remove('go'); void e.offsetWidth; e.classList.add('go'); }

  let visit = { touched: false, hadLayer: false };
  const touch = () => { visit.touched = true; };
  engine.on('input', ev => { if (ev && ev.type === 'down') touch(); });
  engine.on('gesture', ev => { if (ev && /^(wheel|twohand-start|roll|swipe)$/.test(ev.type)) touch(); });
  // the hand "hovering" tools are used by pointing / holding an open hand: count a few seconds of that too
  let handUse = 0;
  engine.on('hands', hs => { if (hs?.some(x => x.present && x.source === 'hand' && (x.pointing || x.palmOpen))) { if (++handUse > 45) touch(); } else handUse = Math.max(0, handUse - 1); });

  // ───────── params popover (+ "try on <clip>" suggestion)
  const suggestEl = h('button', { class: 'suggest', type: 'button', hidden: '' });
  let paramCount = 0;
  function syncSuggest() {
    const want = SUGGEST[activeId]; const i = clips.findIndex(c => c.id === want);
    const off = i < 0 || i === clipIdx || !!showcase?.active;
    $('#params').hidden = off && !paramCount;
    if (off) { suggestEl.hidden = true; return; }
    suggestEl.hidden = false; suggestEl.innerHTML = '';
    suggestEl.append(h('img', { src: clips[i].poster, alt: '' }), 'Try on ', h('b', {}, clips[i].title));
    suggestEl.onclick = () => setClip(i); suggestEl.onpointerenter = () => prefetch(i);
  }
  function buildParams() {
    const el = $('#params'); const inst = insts.get(activeId); const ps = inst?.params || byId.get(activeId)?.params;
    el.innerHTML = '';
    el.hidden = false; el.style.animation = 'none'; void el.offsetWidth; el.style.animation = '';
    for (const p of ps || []) {
      const input = h('input', { type: 'range', min: p.min, max: p.max, step: p.step ?? (p.max - p.min > 20 ? 1 : .01), value: p.value, 'aria-label': p.label || p.id });
      const paint = () => input.style.setProperty('--p', ((input.value - p.min) / (p.max - p.min) * 100) + '%'); paint();
      input.addEventListener('input', () => { touch(); p.value = +input.value; paint(); inst?.setParam?.(p.id, p.value); inst?.onParam?.(p.id, p.value); });
      input._sync = () => { if (document.activeElement !== input && +input.value !== +p.value) { input.value = p.value; paint(); } };
      el.append(h('label', { class: 'param' }, p.label || p.id, input));
    }
    const n = paramCount = ps?.length || 0; el.style.setProperty('--cols', String(Math.max(1, n <= 3 ? n : Math.ceil(n / 2)))); el.style.setProperty('--cols2', String(Math.max(1, Math.min(2, n))));
    el.append(suggestEl);
    if (!ps?.length) el.classList.add('only-suggest'); else el.classList.remove('only-suggest');
  }
  // tools change their own params from gestures (wheel, two hands): keep the sliders honest
  setInterval(() => $$('#params input[type=range]').forEach(i => i._sync?.()), 250);

  // ───────── layers
  const layersEl = $('#layers'); const chips = new Map();
  function pollLayers() {
    for (const m of mods) {
      const inst = insts.get(m.id); let on = false; try { on = !!inst?.isActiveLayer?.(); } catch {}
      btns.get(m.id)?.classList.toggle('layer-on', on);
      if (on && !chips.has(m.id)) {
        const c = h('div', { class: 'layer' }, h('span', { html: m.icon || '' }), m.name,
          h('button', { type: 'button', 'aria-label': 'Clear ' + m.name, onclick: () => { engine.resetTool(m.id); toast(m.name + ' cleared'); } }, '×'));
        layersEl.append(c); chips.set(m.id, c);
      } else if (!on && chips.has(m.id)) {
        const c = chips.get(m.id); chips.delete(m.id); c.classList.add('out'); setTimeout(() => c.remove(), 300);
      }
    }
  }
  setInterval(pollLayers, 180);

  // ───────── clips
  const clipsEl = $('#clips'), ambient = $('#ambient');
  clips.forEach((c, i) => clipsEl.append(h('button', { class: 'clip', type: 'button', role: 'tab', 'aria-label': c.title, title: c.title, onclick: () => setClip(i) }, h('img', { src: c.poster, alt: '', draggable: 'false' }), h('span', {}, c.title))));
  let loadingClip = null;
  // loading card: while a clip streams in, its poster fades in over the old frame with a thin progress shimmer
  const loadPoster = h('img', { alt: '', draggable: 'false' });
  const loadTitle = h('b', {});
  const loadEl = h('div', { class: 'cliploading', 'aria-live': 'polite' }, loadPoster, h('div', { class: 'cl-card glass' }, loadTitle, h('i', { class: 'cl-bar' })));
  $('#viewbox').append(loadEl);
  // prefetch: warm the HTTP cache for a clip (video + key plates) so switching is near-instant
  const fetched = new Set();
  function prefetch(i) {
    const c = clips[(i + clips.length) % clips.length]; if (!c || fetched.has(c.id)) return; fetched.add(c.id);
    fetch(c.src, { priority: 'low' }).then(r => r.blob()).catch(() => {});
    if (c.plates) {
      const base = new URL('./', new URL(c.plates, location.href));
      fetch(c.plates).then(r => r.json()).then(m => (m.files || []).forEach(f => { const im = new Image(); im.src = new URL(f, base).href; })).catch(() => {});
    }
  }
  // idle warm-up: once the stage is up, fetch every other clip one at a time (never while one is loading, a tab is hidden, or on
  // data-saver / slow links) so the first switch to each clip is near-instant
  async function warmAll() {
    const conn = navigator.connection; if (conn?.saveData || /(^|-)2g$/.test(conn?.effectiveType || '')) return;
    const idle = () => new Promise(r => (window.requestIdleCallback ? requestIdleCallback(() => r(), { timeout: 3000 }) : setTimeout(r, 400)));
    for (let n = 1; n < clips.length && !destroyed; n++) {
      const c = clips[(Math.max(0, clipIdx) + n) % clips.length]; if (fetched.has(c.id)) continue;
      while ((document.hidden || loadingClip) && !destroyed) await new Promise(r => setTimeout(r, 1000));
      await idle(); fetched.add(c.id);
      try {
        const r = await fetch(c.src, { priority: 'low' }); await r.blob();
        if (c.plates) { const base = new URL('./', new URL(c.plates, location.href)); const m = await (await fetch(c.plates, { priority: 'low' })).json(); (m.files || []).forEach(f => { const im = new Image(); im.src = new URL(f, base).href; }); }
      } catch {}
      await new Promise(r => setTimeout(r, 400));
    }
  }
  $$('.clip', clipsEl).forEach((e, k) => e.addEventListener('pointerenter', () => prefetch(k), { once: true }));
  // hold the last frame crisp on a 2D canvas while the next clip loads, then crossfade
  const view = $('#view');
  const xf = h('canvas', { class: 'xfade', 'aria-hidden': 'true' }); $('#viewbox').append(xf);
  function holdFrame() {
    return new Promise(res => {
      const off = engine.on('frame', () => {
        off();
        try {
          const r = view.getBoundingClientRect(); const d = Math.min(2, devicePixelRatio || 1);
          xf.width = Math.round(r.width * d); xf.height = Math.round(r.height * d);
          xf.getContext('2d').drawImage(view, 0, 0, xf.width, xf.height);   // same task as the GL frame: buffer still valid
          xf.classList.toggle('fade', false); xf.classList.toggle('on', true);
        } catch {}
        res();
      });
      setTimeout(res, 200);
    });
  }
  // soft reset: freeze the current picture, clear every edit underneath, then dissolve to the clean clip
  async function softReset() {
    if (loadingClip) return;
    await holdFrame(); engine.resetAll();
    await new Promise(r => { const off = engine.on('frame', () => { off(); r(); }); setTimeout(r, 120); });
    xf.classList.toggle('fade', true); setTimeout(() => { xf.classList.toggle('on', false); xf.classList.toggle('fade', false); }, 700);
  }
  async function setClip(i, opts = {}) {
    i = (i + clips.length) % clips.length; if (i === clipIdx) return;
    if (loadingClip) { await loadingClip; if (i === clipIdx) return; }
    const c = clips[i]; const first = clipIdx < 0;
    let done; loadingClip = new Promise(r => (done = r));
    const thumb = $$('.clip', clipsEl)[i]; thumb?.classList.toggle('loading', true);
    if (!first) {
      await holdFrame(); if (opts.reset) engine.resetAll();
      loadPoster.src = c.poster; loadTitle.textContent = `Loading ${c.title}…`;
      loadEl.classList.remove('out'); void loadEl.offsetWidth; loadEl.classList.add('on');
      $$('.clip', clipsEl).forEach((e, k) => e.classList.toggle('on', k === i));
    }
    fetched.add(c.id);   // the video element fetches it now; do not download it twice
    try { await engine.loadClip(c); clipIdx = i; if (!showcase?.active) store.set('clip', c.id); } catch (e) { console.warn(e); toast('Could not load that clip'); }
    // wait for one frame of the new clip, then reveal it
    await new Promise(r => { const off = engine.on('frame', () => { off(); r(); }); setTimeout(r, 150); });
    xf.classList.toggle('on', false);   // hidden beneath the loading card; the card now dissolves into the live clip
    loadEl.classList.add('out'); loadEl.classList.remove('on'); setTimeout(() => loadEl.classList.remove('out'), 700);
    thumb?.classList.toggle('loading', false);
    $$('.clip', clipsEl).forEach((e, k) => e.classList.toggle('on', k === clipIdx));
    const cur = clips[clipIdx] || c;
    $('#clipTitle').textContent = cur.title; $('#clipCredit').textContent = cur.genre || '';
    if (!first) $('#clipInfo').animate([{ opacity: .2, transform: 'translateY(4px)' }, { opacity: 1, transform: 'none' }], { duration: 380, easing: 'cubic-bezier(.22,1,.36,1)' });
    const cr = cur.credit; const cel = $('#credit'); cel.innerHTML = '';
    if (cr) cel.append('Footage: ', h('a', { href: cr.url, target: '_blank', rel: 'noopener' }, `${cr.author} / ${cr.source}`), ` · ${cr.license}`);
    ambient.style.setProperty('--poster', `url("${cur.poster}")`); ambient.classList.add('img');
    loadingClip = null; done(); syncPlay(); syncSuggest();
    if (first) setTimeout(warmAll, 2500);
    // then quietly warm the neighbours and this tool's favourite clip
    setTimeout(() => { prefetch(clipIdx + 1); prefetch(clipIdx - 1); const sg = clips.findIndex(x => x.id === SUGGEST[activeId]); if (sg >= 0) prefetch(sg); }, 2500);
  }

  // ───────── toasts
  const toastsEl = $('#toasts');
  function toast(msg, thumb) {
    const t = h('div', { class: 'toast' }, thumb ? h('img', { src: thumb, alt: '' }) : h('span', { html: ICONS.check }), msg);
    toastsEl.append(t); while (toastsEl.children.length > 3) toastsEl.firstChild.remove();
    setTimeout(() => { t.classList.add('out'); setTimeout(() => t.remove(), 350); }, 2600);
  }

  // ───────── actions
  const playBtn = $('#playBtn'), recBtn = $('#recBtn');
  $('#snapBtn').innerHTML = ICONS.snap; recBtn.innerHTML = ICONS.rec; $('#resetBtn').innerHTML = ICONS.reset; $('#fsBtn').innerHTML = ICONS.fs;
  function syncPlay() { const p = engine.video.paused; playBtn.innerHTML = p ? ICONS.play : ICONS.pause; $('#pauseBadge').classList.toggle('on', p); }
  function togglePlay() { engine.video.paused ? engine.play() : engine.pause(); setTimeout(syncPlay, 30); }
  const dl = (blob, name) => { const a = h('a', { href: URL.createObjectURL(blob), download: name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); };
  const stamp = () => (clips[clipIdx]?.id || 'clip') + '-' + new Date().toISOString().slice(11, 19).replace(/:/g, '');
  async function snapshot() {
    try { const blob = await engine.snapshot(); $('#flash').classList.remove('go'); void $('#flash').offsetWidth; $('#flash').classList.add('go'); const u = URL.createObjectURL(blob); dl(blob, `inframe-${stamp()}.png`); toast('Snapshot saved', u); setTimeout(() => URL.revokeObjectURL(u), 5000); } catch (e) { toast('Snapshot failed'); console.warn(e); }
  }
  let rec = null, recTimer = 0, recStart = 0;
  function toggleRecord() {
    if (rec) { rec.stop(); return; }
    try {
      const stream = engine.captureStream(30); const types = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
      const mimeType = types.find(t => window.MediaRecorder?.isTypeSupported?.(t));
      const mr = new MediaRecorder(stream, mimeType ? { mimeType, videoBitsPerSecond: 8e6 } : undefined); const chunks = [];
      mr.ondataavailable = e => e.data?.size && chunks.push(e.data);
      mr.onstop = () => { clearInterval(recTimer); $('#recPill').hidden = true; recBtn.classList.remove('rec'); recBtn.innerHTML = ICONS.rec; rec = null; const blob = new Blob(chunks, { type: 'video/webm' }); dl(blob, `inframe-${stamp()}.webm`); toast('Recording saved'); };
      mr.start(250); rec = mr; recStart = performance.now();
      $('#recPill').hidden = false; recBtn.classList.add('rec'); recBtn.innerHTML = ICONS.stop;
      recTimer = setInterval(() => { const s = Math.floor((performance.now() - recStart) / 1000); $('#recTime').textContent = String(Math.floor(s / 60)).padStart(2, '0') + ':' + String(s % 60).padStart(2, '0'); }, 250); $('#recTime').textContent = '00:00';
    } catch (e) { console.warn(e); toast('Recording is not supported here'); }
  }
  function resetAll() { engine.resetAll(); toast('Everything reset'); }
  function clearTool() { engine.resetTool(activeId); watch.mark('palm'); toast(byId.get(activeId).name + ' cleared'); }
  playBtn.onclick = togglePlay; $('#snapBtn').onclick = snapshot; recBtn.onclick = toggleRecord; $('#resetBtn').onclick = resetAll;
  $('#fsBtn').onclick = toggleFs;
  function toggleFs() { document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.().catch(() => {}); }
  engine.video.addEventListener('play', syncPlay); engine.video.addEventListener('pause', syncPlay);

  // ───────── help
  const helpEl = $('#help');
  $$('.glyph[data-g]', helpEl).forEach(g => { g.outerHTML = glyph(g.dataset.g); });
  const toolList = $('#helpTools');
  if (toolList) {
    toolList.innerHTML = '';
    mods.forEach((m, i) => toolList.append(h('button', { type: 'button', class: 'ht', onclick: () => { setTool(m.id); openHelp(false); } },
      h('kbd', {}, TOOL_KEYS[i] || '·'), h('span', { html: m.icon || '' }), h('b', {}, m.name), h('small', {}, m.tagline || ''))));
  }
  const openHelp = (v = helpEl.hidden) => { helpEl.hidden = !v; };
  $('#helpBtn').onclick = () => openHelp(); $('#helpClose').onclick = () => openHelp(false);
  helpEl.addEventListener('pointerdown', e => { if (e.target === helpEl) openHelp(false); });

  // ───────── keys
  addEventListener('keydown', e => {
    if (e.target.matches?.('input[type=text],textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key; const ti = TOOL_KEYS.indexOf(k.length === 1 ? k.toUpperCase() : k);
    if (ti >= 0) { const m = mods[ti]; if (m) setTool(m.id); }
    else if (k === ' ') { e.preventDefault(); togglePlay(); }
    else if (k === 'z' || k === 'Z') clearTool();
    else if (k === 'r' || k === 'R') resetAll();
    else if (k === 'ArrowRight') setClip(clipIdx + 1); else if (k === 'ArrowLeft') setClip(clipIdx - 1);
    else if (k === ']') step(1); else if (k === '[') step(-1);
    else if (k === 's' || k === 'S') snapshot(); else if (k === 'c' || k === 'C') toggleRecord();
    else if (k === 'f' || k === 'F') toggleFs();
    else if (k === 'd' || k === 'D') { if (showcase) showcase.active ? showcase.stop('key') : showcase.start(); }
    else if (k === 'h' || k === 'H' || k === '?') openHelp();
    else if (k === 'Escape') { if (!helpEl.hidden) openHelp(false); else coach.hide(); }
  });

  // ───────── mouse ticks the coach too (drag = pinch, wheel/shift-drag = two-hand/roll, hover = point)
  let hoverDist = 0, lastHover = null;
  engine.on('input', ev => {
    if (!ev || ev.source !== 'mouse') return;
    if (ev.type === 'move') watch.mark('pinch-drag');
    if (ev.type === 'up' && !ev.cancelled) watch.mark('pinch-drag');
    if (ev.type === 'hover') {
      if (lastHover) hoverDist += Math.hypot(ev.x - lastHover[0], ev.y - lastHover[1]);
      lastHover = [ev.x, ev.y];
      if (hoverDist > .25) { watch.mark('point'); hoverDist = 0; }
      if (Math.abs(ev.vy || 0) > 1.5) watch.mark('swipe');
    }
  });
  engine.on('gesture', ev => {
    if (!ev || ev.source === 'hand') return;
    if (ev.type === 'wheel') { watch.mark('roll'); watch.mark('two-hand'); }
    if (ev.type === 'twohand-move') watch.mark('two-hand');
  });

  // ───────── hands: chip, nudge, global gestures
  const chip = $('#handChip'), chipText = $('#handChipText'), nudge = $('#nudge'), coachEl = $('#coach');
  chip.onclick = () => { if (!hands) onEnableHands?.(); };
  let noHandT = 0, nudged = false; const swipe = {}; let swipeCool = 0, pendingSwipe = 0;
  let bothT = 0, fistT = 0, fistLatched = false, bothLatched = false;
  const ring = $('#holdRing'), ringProg = $('#holdProg'), ringLabel = $('#holdLabel');
  function setRing(p, label) { ring.classList.toggle('on', p > .02); if (label) ringLabel.textContent = label; ringProg.style.strokeDashoffset = String(214 * (1 - clamp(p, 0, 1))); }
  function onSwipe(dir) {
    if (performance.now() < swipeCool || showcase?.active) return;
    swipeCool = performance.now() + 900;
    // a tool can keep left/right swipes for itself (capturesSwipe: true), or be asked a moment later
    // (capturesSwipe(): e.g. Weather's "wave" is fast back-and-forth, not a swipe)
    const inst = insts.get(activeId); const cap = inst?.capturesSwipe;
    if (cap === true) return;
    if (typeof cap === 'function') {
      clearTimeout(pendingSwipe);
      pendingSwipe = setTimeout(() => { let keep = false; try { keep = !!cap.call(inst, { dir }); } catch {} if (!keep) { watch.mark('swipe'); step(dir === 'right' ? 1 : -1, dir); } }, 450);
      return;
    }
    watch.mark('swipe'); step(dir === 'right' ? 1 : -1, dir);
  }
  const offs = [];
  offs.push(engine.on('gesture', ev => { if (ev && ev.type === 'swipe' && ev.source === 'hand' && (ev.dir === 'left' || ev.dir === 'right')) onSwipe(ev.dir); }));

  // ───────── debug HUD (?debug=1): fps, CPU ms, quality, hand detection rate
  const perfEl = debug ? h('div', { class: 'perf glass' }) : null;
  if (perfEl) document.body.append(perfEl);
  let perfT = 0;
  engine.on?.('quality', ({ quality, auto }) => { if (auto) toast(quality === 'low' ? 'Running slow — switched to light mode' : 'Back to full quality'); });

  // ───────── showcase (scripted demo): idle 20 s on the stage, ?demo=1, the landing button or D
  showcase = engine.getTool && !engine.isMock ? createShowcase({ engine, stage: null, clips, root: document.body }) : null;
  let lastReal = performance.now(), handSeenT = 0;
  const real = (e) => {
    if (!e.isTrusted) return;
    if (e.type === 'pointermove') { const d = Math.hypot(e.movementX || 0, e.movementY || 0); if (d < 3) return; }
    lastReal = performance.now();
    if (showcase?.active) showcase.stop('input');
  };
  for (const t of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart']) addEventListener(t, real, { capture: true, passive: true });
  if (showcase) showcase.onStop = (why) => { lastReal = performance.now(); if (why !== 'key') toast('Your turn'); syncSuggest(); };

  let last = performance.now();
  function tick(now) {
    if (destroyed) return; requestAnimationFrame(tick);
    const dt = Math.min(.1, (now - last) / 1000); last = now;
    const hs = (engine.input?.hands || []).filter(x => x.present && x.source !== 'mouse');
    watch.update(engine.input?.hands || [], dt);
    // coach steps out of the way while you paint
    coachEl.classList.toggle('dim', !!engine.input?.pointerDown || !!engine.input?.twohand);
    if (perfEl && now - perfT > 400) {
      perfT = now; const s = engine.stats || {};
      perfEl.textContent = `${Math.round(s.fps || 0)} fps · ${(s.frameMs || 0).toFixed(1)} ms · ${engine.quality || 'high'}${engine.input?.detectHz ? ` · hands ${Math.round(engine.input.detectHz)} Hz` : ''} · chain ${(engine.tools || []).filter(t => { try { return t.isActiveLayer?.(); } catch { return false; } }).length}`;
      perfEl.classList.toggle('slow', (s.fps || 60) < 30);
    }
    // showcase: idle → start; a hand in view → stop
    if (showcase) {
      handSeenT = hs.length ? handSeenT + dt : 0;
      if (handSeenT > .3) { lastReal = now; if (showcase.active) showcase.stop('hand'); }
      if (!showcase.active && now - lastReal > 20000 && helpEl.hidden && !document.hidden && document.body.dataset.phase === 'stage' && !rec) showcase.start();
    }
    // chip
    if (hands) {
      const n = hs.length; chip.dataset.s = n ? 'ok' : 'search';
      const txt = n === 0 ? 'Looking for hands' : n === 1 ? '1 hand' : '2 hands'; if (chipText.textContent !== txt) chipText.textContent = txt;
      noHandT = n ? 0 : noHandT + dt;
      if (noHandT > 4.5 && !nudged && !showcase?.active) { nudged = true; nudge.hidden = false; nudge.classList.remove('out'); }
      if ((n || showcase?.active) && nudged) { nudged = false; nudge.classList.add('out'); setTimeout(() => nudge.classList.contains('out') && (nudge.hidden = true), 420); }
      if (noHandT > 18 && !nudged) noHandT = 3; // gently re-nudge
    } else { chip.dataset.s = 'mouse'; if (chipText.textContent !== 'Mouse mode') chipText.textContent = 'Mouse mode'; }
    if (!hands) { if (document.body.dataset.input !== 'mouse') document.body.dataset.input = 'mouse'; return; }
    // both palms hold → reset all
    const both = hs.length >= 2 && hs.every(x => x.palmOpen && !x.pinch);
    bothT = both ? bothT + dt : 0;
    if (!both) bothLatched = false;
    // fist hold → pause
    const fist = hs.length === 1 && hs[0].fist; fistT = fist ? fistT + dt : 0; if (!fist) fistLatched = false;
    if (both && !bothLatched) { setRing(bothT / 1, 'Hold to reset all'); if (bothT >= 1) { bothLatched = true; setRing(0); resetAll(); } }
    else if (fist && !fistLatched && fistT > .15) { setRing(fistT / .8, engine.video.paused ? 'Hold to play' : 'Hold to pause'); if (fistT >= .8) { fistLatched = true; setRing(0); togglePlay(); } }
    else setRing(0);
    // swipe (open palm, fast horizontal motion) — complements the engine's own swipe gesture
    for (const x of hs) {
      const s = swipe[x.id] ||= { hist: [] };
      if (x.palmOpen && !x.pinch && !both) { s.hist.push([now, x.x, x.y]); while (s.hist.length && now - s.hist[0][0] > 320) s.hist.shift();
        if (s.hist.length > 3) { const a = s.hist[0], b = s.hist[s.hist.length - 1]; const dx = b[1] - a[1], dy = b[2] - a[2]; if (Math.abs(dx) > .3 && Math.abs(dy) < Math.abs(dx) * .55) { onSwipe(dx > 0 ? 'right' : 'left'); s.hist.length = 0; } } }
      else s.hist.length = 0;
    }
  }
  requestAnimationFrame(tick);

  // ───────── boot
  const startTool = store.get('tool'); setTool(byId.has(startTool) ? startTool : mods[0].id, { silent: true });
  const ready = setClip(startClipIndex);
  addEventListener('resize', () => placeInd(false));
  document.fonts?.ready.then(() => placeInd(false));
  ready.then(() => { placeInd(false); syncPlay(); if (demo && showcase) setTimeout(() => showcase.start(), 600); });
  if (!demo) {
    if (!store.get(hands ? 'intro' : 'introMouse')) { setTimeout(() => { coach.showIntro(() => setTimeout(() => coach.showTool(byId.get(activeId)), 500)); store.set(hands ? 'intro' : 'introMouse', true); }, 900); }
    else setTimeout(() => coach.showTool(byId.get(activeId)), 700);
  }

  const api = {
    setTool, toast, setHands(v) { hands = v; document.body.dataset.input = v ? 'hands' : 'mouse'; noHandT = 0; },
    destroy() { destroyed = true; offs.forEach(o => o?.()); },
    get activeId() { return activeId; }, setClip, step, showcase, softReset, prefetch,
  };
  if (showcase) showcase.bindStage?.(api);
  return api;
}
