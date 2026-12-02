// Onboarding: gesture detection for "did the user do it?", tool coach card, first-run intro.
import { h, glyph, store } from './kit.js';

const CANON = { 'pinch-drag': 'pinch-drag', pinch: 'pinch-drag', drag: 'pinch-drag', click: 'pinch-drag', paint: 'pinch-drag', palm: 'palm', hold: 'palm', 'palm-hold': 'palm', 'two-hand': 'two-hand', twohand: 'two-hand', swipe: 'swipe', roll: 'roll', point: 'point', tap: 'point', fist: 'fist' };
export const canon = g => CANON[g] || g;

// Watches input and records which gestures the person has performed since reset().
export function createWatch() {
  const done = new Set(); const t = {}; let roll0 = {};
  const listeners = new Set();
  const mark = (g) => { g = canon(g); if (!done.has(g)) { done.add(g); listeners.forEach(f => f(g)); } };
  return {
    done, mark, onMark: f => (listeners.add(f), () => listeners.delete(f)),
    reset() { done.clear(); roll0 = {}; for (const k in t) t[k] = 0; },
    update(hands, dt) {
      const hold = (k, c, need) => { t[k] = c ? (t[k] || 0) + dt : 0; if (t[k] > need) mark(k); };
      const present = hands.filter(x => x.present && x.source !== 'mouse');
      hold('pinch-drag', present.some(x => x.pinch), .25);
      hold('palm', present.some(x => x.palmOpen && !x.pinch), .5);
      hold('point', present.some(x => x.pointing), .4);
      hold('fist', present.some(x => x.fist), .4);
      hold('two-hand', present.length >= 2, .6);
      for (const x of present) { roll0[x.id] ??= x.roll; if (Math.abs((x.roll || 0) - roll0[x.id]) > .55) mark('roll'); if (!x.palmOpen) roll0[x.id] = x.roll; }
    },
  };
}

export function createCoach(el, { watch, isHands }) {
  let timer = 0, off = null, cur = null;
  const clear = () => { clearTimeout(timer); off?.(); off = null; };
  function hide(immediate) {
    clear(); if (!cur) return; const c = cur; cur = null;
    if (immediate) { el.hidden = true; return; }
    el.classList.add('out'); setTimeout(() => { if (!cur) { el.hidden = true; } }, 650);
  }
  function open(cls) { clear(); el.className = 'coach glass ' + (cls || ''); el.innerHTML = ''; el.hidden = false; el.style.animation = 'none'; void el.offsetWidth; el.style.animation = ''; cur = {}; }

  function showTool(tool) {
    const seen = store.get('seen', {}); const n = seen[tool.id] || 0; seen[tool.id] = n + 1; store.set('seen', seen);
    const hints = tool.hints || [];
    if (n >= 2 || !hints.length) { // brief reminder only
      open('mini');
      el.append(h('span', { html: tool.icon || '' }), h('b', {}, tool.name), h('span', {}, '· ' + (tool.tagline || '')));
      timer = setTimeout(() => hide(), 2600); return;
    }
    open();
    const rows = hints.map(hn => {
      const g = canon(hn.gesture);
      const row = h('div', { class: 'hint', 'data-g': g }, h('span', { html: glyph(g) }), h('span', {}, hn.text), h('span', { class: 'tick' }, '✓'));
      return row;
    });
    el.append(
      h('div', { class: 'coach-head' }, h('span', { html: tool.icon || '' }), h('div', { class: 'tl' }, h('b', {}, tool.name), h('span', {}, tool.tagline || ''))),
      ...rows,
      h('button', { class: 'skip', 'aria-label': 'Dismiss', onclick: () => hide() }, '×'));
    if (!isHands()) el.append(h('div', { class: 'fine', style: 'margin-top:10px' }, 'Mouse mode: click-drag acts as a pinch.'));
    watch.reset();
    const check = () => {
      let all = true, any = false;
      rows.forEach(r => { const ok = watch.done.has(r.dataset.g); r.classList.toggle('done', ok); all &&= ok; any ||= ok; });
      return { all, any };
    };
    let fadeAt = 0;
    off = watch.onMark(() => {
      const { all, any } = check();
      clearTimeout(fadeAt);
      if (all) fadeAt = setTimeout(() => hide(), 1500); else if (any) fadeAt = setTimeout(() => hide(), 7000);
    });
    timer = setTimeout(() => hide(), 16000);
  }

  function showIntro(onDone) {
    open('intro');
    const item = (g, b, t) => h('div', {}, h('span', { html: glyph(g) }), h('b', {}, b), h('span', {}, t));
    el.append(
      h('div', { class: 'coach-head' }, h('div', { class: 'tl' }, h('b', {}, 'Three gestures to know'), h('span', {}, 'They work from any tool.'))),
      h('div', { class: 'intro-row' },
        item('swipe', 'Swipe', 'Switch tool'), item('two-hand', 'Both palms', 'Hold to reset all'), item('fist', 'Fist', 'Hold to pause')),
      h('button', { class: 'skip', 'aria-label': 'Dismiss', onclick: () => { hide(); onDone?.(); } }, '×'));
    timer = setTimeout(() => { hide(); onDone?.(); }, 13000);
    return () => { hide(); };
  }
  return { showTool, showIntro, hide };
}
