// Stage controller: dock, clips, layers, actions, global gestures, hand chip, coaching.
import { $, $$, h, ICONS, clamp, store, glyph } from './kit.js';
import { createHandsFx } from './hands-fx.js';
import { createCoach, createWatch } from './coach.js';

export function createStage({ engine, tools, clips, handsMode, onEnableHands, startClipIndex = 0 }) {
  const mods = tools; // ordered module list
  const insts = new Map(); // id -> instance
  const byId = new Map(mods.map(m => [m.id, m]));
  let activeId = null, clipIdx = -1, hands = !!handsMode, destroyed = false;

  const dockTrack = $('#dockTrack'), dockInd = $('#dockInd'), dock = $('#dock'), view = $('#view');
  const watch = createWatch();
  const coach = createCoach($('#coach'), { watch, isHands: () => hands });
  const fx = createHandsFx($('#handsfx'), engine);
  document.body.dataset.input = hands ? 'hands' : 'mouse';

  // ───────── tools / dock
  for (const m of mods) { try { insts.set(m.id, engine.addTool(m)); } catch (e) { console.warn('tool failed', m.id, e); } }
  const btns = new Map();
  mods.forEach((m, i) => {
    const b = h('button', { class: 'tool', type: 'button', 'data-id': m.id, 'aria-label': m.name, onclick: () => setTool(m.id) },
      h('span', { html: m.icon || '' }), i < 9 ? h('kbd', {}, String(i + 1)) : null);
    b.addEventListener('pointerenter', () => tip(b, m, i)); b.addEventListener('pointerleave', hideTip); b.addEventListener('focus', () => tip(b, m, i)); b.addEventListener('blur', hideTip);
    dockTrack.append(b); btns.set(m.id, b);
  });
  const tipEl = h('div', { class: 'tip' }); document.body.append(tipEl);
  function tip(b, m, i) { const r = b.getBoundingClientRect(); tipEl.innerHTML = ''; tipEl.append(m.name, i < 9 ? h('small', {}, String(i + 1)) : ''); tipEl.style.left = (r.left + r.width / 2) + 'px'; tipEl.style.top = (r.top - 40) + 'px'; tipEl.classList.add('on'); }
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
    const first = activeId === null; const prev = activeId; activeId = id;
    engine.setActiveTool(id);
    btns.forEach((b, k) => b.classList.toggle('on', k === id));
    placeInd(!first); store.set('tool', id);
    const b = btns.get(id); b.animate([{ transform: 'scale(.82)' }, { transform: 'scale(1.12)' }, { transform: 'scale(1)' }], { duration: 480, easing: 'cubic-bezier(.34,1.56,.64,1)' });
    buildParams(); hideTip();
    if (!first && !opts.silent) coach.showTool(byId.get(id));
    if (opts.dir) cue(opts.dir);
    void prev;
  }
  const order = () => mods.map(m => m.id);
  function step(d, dir) { const o = order(); const i = o.indexOf(activeId); setTool(o[(i + d + o.length) % o.length], { dir: dir || (d > 0 ? 'right' : 'left') }); }
  function cue(dir) { const e = $(dir === 'left' ? '#swipeL' : '#swipeR'); e.classList.remove('go'); void e.offsetWidth; e.classList.add('go'); }

  // ───────── params popover
  function buildParams() {
    const el = $('#params'); const inst = insts.get(activeId); const ps = inst?.params || byId.get(activeId)?.params;
    el.innerHTML = ''; if (!ps || !ps.length) { el.hidden = true; return; }
    el.hidden = false; el.style.animation = 'none'; void el.offsetWidth; el.style.animation = '';
    for (const p of ps) {
      const input = h('input', { type: 'range', min: p.min, max: p.max, step: p.step ?? (p.max - p.min > 20 ? 1 : .01), value: p.value });
      const paint = () => input.style.setProperty('--p', ((input.value - p.min) / (p.max - p.min) * 100) + '%'); paint();
      input.addEventListener('input', () => { p.value = +input.value; paint(); inst?.setParam?.(p.id, p.value); inst?.onParam?.(p.id, p.value); });
      el.append(h('label', { class: 'param' }, p.label || p.id, input));
    }
  }

  // ───────── layers
  const layersEl = $('#layers'); const chips = new Map();
  function pollLayers() {
    for (const m of mods) {
      const inst = insts.get(m.id); let on = false; try { on = !!inst?.isActiveLayer?.(); } catch {}
      btns.get(m.id)?.classList.toggle('layer-on', on);
      if (on && !chips.has(m.id)) {
        const c = h('div', { class: 'layer' }, h('span', { html: m.icon || '' }), m.name,
          h('button', { type: 'button', 'aria-label': 'Reset ' + m.name, onclick: () => { engine.resetTool(m.id); toast(m.name + ' cleared'); } }, '×'));
        layersEl.append(c); chips.set(m.id, c);
      } else if (!on && chips.has(m.id)) {
        const c = chips.get(m.id); chips.delete(m.id); c.classList.add('out'); setTimeout(() => c.remove(), 300);
      }
    }
  }
  setInterval(pollLayers, 180);

  // ───────── clips
  const clipsEl = $('#clips'), ambient = $('#ambient');
  clips.forEach((c, i) => clipsEl.append(h('button', { class: 'clip', type: 'button', role: 'tab', 'aria-label': c.title, onclick: () => setClip(i) }, h('img', { src: c.poster, alt: '', draggable: 'false' }), h('span', {}, c.title))));
  let loadingClip = false;
  async function setClip(i) {
    i = (i + clips.length) % clips.length; if (i === clipIdx || loadingClip) return;
    loadingClip = true; const c = clips[i]; const vb = $('#viewbox');
    vb.animate([{ filter: 'blur(0px)', opacity: 1 }, { filter: 'blur(12px)', opacity: .3 }], { duration: 220, fill: 'forwards', easing: 'ease-out' });
    try { await engine.loadClip(c); clipIdx = i; store.set('clip', c.id); } catch (e) { console.warn(e); toast('Could not load that clip'); }
    vb.getAnimations().forEach(a => a.cancel()); vb.animate([{ filter: 'blur(12px)', opacity: .3 }, { filter: 'blur(0px)', opacity: 1 }], { duration: 500, easing: 'cubic-bezier(.22,1,.36,1)' });
    $$('.clip', clipsEl).forEach((e, k) => e.classList.toggle('on', k === clipIdx));
    $('#clipTitle').textContent = c.title; $('#clipCredit').textContent = c.genre || '';
    const cr = c.credit; const cel = $('#credit'); cel.innerHTML = '';
    if (cr) cel.append('Footage: ', h('a', { href: cr.url, target: '_blank', rel: 'noopener' }, `${cr.author} / ${cr.source}`), ` · ${cr.license}`);
    ambient.style.setProperty('--poster', `url("${c.poster}")`); ambient.classList.add('img');
    loadingClip = false; syncPlay();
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
  playBtn.onclick = togglePlay; $('#snapBtn').onclick = snapshot; recBtn.onclick = toggleRecord; $('#resetBtn').onclick = resetAll;
  $('#fsBtn').onclick = toggleFs;
  function toggleFs() { document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen?.().catch(() => {}); }
  engine.video.addEventListener('play', syncPlay); engine.video.addEventListener('pause', syncPlay);

  // ───────── help
  const helpEl = $('#help');
  $$('.glyph[data-g]', helpEl).forEach(g => { g.outerHTML = glyph(g.dataset.g); });
  const openHelp = (v = helpEl.hidden) => { helpEl.hidden = !v; };
  $('#helpBtn').onclick = () => openHelp(); $('#helpClose').onclick = () => openHelp(false);
  helpEl.addEventListener('pointerdown', e => { if (e.target === helpEl) openHelp(false); });

  // ───────── keys
  addEventListener('keydown', e => {
    if (e.target.matches?.('input[type=text],textarea') || e.metaKey || e.ctrlKey || e.altKey) return;
    const k = e.key;
    if (/^[1-9]$/.test(k)) { const m = mods[+k - 1]; if (m) setTool(m.id); }
    else if (k === ' ') { e.preventDefault(); togglePlay(); }
    else if (k === 'z' || k === 'Z') { engine.resetTool(activeId); toast(byId.get(activeId).name + ' cleared'); }
    else if (k === 'r' || k === 'R') resetAll();
    else if (k === 'ArrowRight') setClip(clipIdx + 1); else if (k === 'ArrowLeft') setClip(clipIdx - 1);
    else if (k === ']') step(1); else if (k === '[') step(-1);
    else if (k === 's' || k === 'S') snapshot(); else if (k === 'c' || k === 'C') toggleRecord();
    else if (k === 'f' || k === 'F') toggleFs();
    else if (k === 'h' || k === 'H' || k === '?') openHelp();
    else if (k === 'Escape') { if (!helpEl.hidden) openHelp(false); else coach.hide(); }
  });

  // ───────── hands: chip, nudge, global gestures
  const chip = $('#handChip'), chipText = $('#handChipText'), nudge = $('#nudge');
  chip.onclick = () => { if (!hands) onEnableHands?.(); };
  let noHandT = 0, nudged = false, nudgeEl = nudge; const swipe = {}; let swipeCool = 0;
  let bothT = 0, fistT = 0, fistLatched = false, bothLatched = false;
  const ring = $('#holdRing'), ringProg = $('#holdProg'), ringLabel = $('#holdLabel');
  function setRing(p, label) { ring.classList.toggle('on', p > .02); if (label) ringLabel.textContent = label; ringProg.style.strokeDashoffset = String(214 * (1 - clamp(p, 0, 1))); }
  function onSwipe(dir) { if (performance.now() < swipeCool) return; swipeCool = performance.now() + 900; watch.mark('swipe'); step(dir === 'right' ? 1 : -1, dir); }
  const offs = [];
  for (const n of ['input', 'gesture']) { try { offs.push(engine.on(n, ev => { if (ev && ev.type === 'swipe' && (ev.dir === 'left' || ev.dir === 'right')) onSwipe(ev.dir); })); } catch {} }

  let last = performance.now();
  function tick(now) {
    if (destroyed) return; requestAnimationFrame(tick);
    const dt = Math.min(.1, (now - last) / 1000); last = now;
    const hs = (engine.input?.hands || []).filter(x => x.present && x.source !== 'mouse');
    watch.update(engine.input?.hands || [], dt);
    // chip
    if (hands) {
      const n = hs.length; chip.dataset.s = n ? 'ok' : 'search';
      const txt = n === 0 ? 'Looking for hands' : n === 1 ? '1 hand' : '2 hands'; if (chipText.textContent !== txt) chipText.textContent = txt;
      noHandT = n ? 0 : noHandT + dt;
      if (noHandT > 4.5 && !nudged) { nudged = true; nudge.hidden = false; nudge.classList.remove('out'); }
      if (n && nudged) { nudged = false; nudge.classList.add('out'); setTimeout(() => nudge.classList.contains('out') && (nudge.hidden = true), 420); }
      if (noHandT > 18 && !nudged) noHandT = 3; // gently re-nudge
    } else { chip.dataset.s = 'mouse'; if (chipText.textContent !== 'Mouse mode') chipText.textContent = 'Mouse mode'; }
    if (!hands) { if (!document.body.dataset.input || document.body.dataset.input !== 'mouse') document.body.dataset.input = 'mouse'; return; }
    // both palms hold → reset all
    const both = hs.length >= 2 && hs.every(x => x.palmOpen && !x.pinch);
    bothT = both ? bothT + dt : 0;
    if (!both) bothLatched = false;
    // fist hold → pause
    const fist = hs.length === 1 && hs[0].fist; fistT = fist ? fistT + dt : 0; if (!fist) fistLatched = false;
    if (both && !bothLatched) { setRing(bothT / 1, 'Hold to reset'); if (bothT >= 1) { bothLatched = true; setRing(0); resetAll(); } }
    else if (fist && !fistLatched && fistT > .15) { setRing(fistT / .8, engine.video.paused ? 'Hold to play' : 'Hold to pause'); if (fistT >= .8) { fistLatched = true; setRing(0); togglePlay(); } }
    else setRing(0);
    // swipe (open palm, fast horizontal motion)
    for (const x of hs) {
      const s = swipe[x.id] ||= { hist: [] };
      if (x.palmOpen && !x.pinch && !both) { s.hist.push([now, x.x, x.y]); while (s.hist.length && now - s.hist[0][0] > 320) s.hist.shift();
        if (s.hist.length > 3) { const a = s.hist[0], b = s.hist[s.hist.length - 1]; const dx = b[1] - a[1], dy = b[2] - a[2]; if (Math.abs(dx) > .3 && Math.abs(dy) < Math.abs(dx) * .55) { onSwipe(dx > 0 ? 'right' : 'left'); s.hist.length = 0; } } }
      else s.hist.length = 0;
    }
  }
  requestAnimationFrame(tick);
  engine.on('hands', () => {});

  // ───────── boot
  const startTool = store.get('tool'); setTool(byId.has(startTool) ? startTool : mods[0].id, { silent: true });
  const ready = setClip(startClipIndex);
  addEventListener('resize', () => placeInd(false));
  document.fonts?.ready.then(() => placeInd(false));
  ready.then(() => { placeInd(false); syncPlay(); });
  if (!store.get('intro')) { setTimeout(() => { coach.showIntro(() => setTimeout(() => coach.showTool(byId.get(activeId)), 600)); store.set('intro', true); }, 900); }
  else setTimeout(() => coach.showTool(byId.get(activeId)), 700);

  return {
    setTool, toast, setHands(v) { hands = v; document.body.dataset.input = v ? 'hands' : 'mouse'; noHandT = 0; },
    destroy() { destroyed = true; offs.forEach(o => o?.()); },
    get activeId() { return activeId; }, setClip, step,
  };
}
