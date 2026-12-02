// Onboarding: gesture detection for "did the user do it?", tool coach card, first-run intro.
// The coach card lives in the bottom-left corner (out of the painting area), dims while you paint and
// fades shortly after the first gesture it asked for is done.
import { h, glyph, store } from './kit.js';

const CANON = { 'pinch-drag': 'pinch-drag', pinch: 'pinch-drag', drag: 'pinch-drag', click: 'pinch-drag', paint: 'pinch-drag', palm: 'palm', hold: 'palm', 'palm-hold': 'palm', 'two-hand': 'two-hand', twohand: 'two-hand', swipe: 'swipe', roll: 'roll', point: 'point', tap: 'point', fist: 'fist' };
export const canon = g => CANON[g] || g;

// Mouse wording per tool, matched to the tool's hints by position AND gesture (a tool can also put
// `mouse: '...'` on a hint itself, which wins). If a tool's hints change, unmatched rows fall back to
// the generic line below, so nothing is ever wrong — just less specific.
const MOUSE = {
  freeze: [['pinch-drag', 'Drag to paint a freeze'], ['palm', 'Press Z to thaw']],
  erase: [['pinch-drag', 'Drag over anything moving'], ['palm', 'Press Z to bring it all back']],
  clone: [['pinch-drag', 'Drag something to pull a live copy out'], ['two-hand', 'Scroll to change the pick-up size'], ['palm', 'Press Z to clear the copies']],
  focus: [['point', 'Hover over something to rack focus onto it'], ['pinch-drag', 'Click to lock focus; scroll for more blur'], ['two-hand', 'Shift-drag sideways for more blur']],
  grade: [['two-hand', 'Shift-drag up or down to turn the clock'], ['pinch-drag', 'Or drag sideways'], ['roll', 'Scroll to fine-tune'], ['palm', 'Press Z to go back to day']],
  lens: [['pinch-drag', 'Drag to hold the loupe; let go and it fades'], ['two-hand', 'Scroll to zoom 1.5x to 6x'], ['palm', 'Click again to recall it at the cursor']],
  light: [['palm', 'Move the mouse to shine the lamp; scroll to lift it'], ['pinch-drag', 'Click to drop a light (up to 6); drag one to move it'], ['roll', 'Shift-scroll to change the colour'], ['palm', 'Press Z to clear the lights']],
  liquify: [['palm', 'Move the mouse quickly to stir the water'], ['pinch-drag', 'Click to drop a ripple; hold to keep dripping'], ['palm', 'Press Z to calm the water']],
  neon: [['pinch-drag', 'Drag to draw neon on the walls'], ['roll', 'Every new stroke gets a new colour'], ['two-hand', 'Shift-drag to sweep-erase'], ['palm', 'Press Z to power it all down']],
  parallax: [['point', 'Move the mouse to look around'], ['pinch-drag', 'Scroll to dolly in and out'], ['palm', 'Press Z to park the view']],
  popout: [['pinch-drag', 'Drag someone out; scroll to pull closer'], ['two-hand', 'Shift-drag to make it bigger'], ['palm', 'Press Z to drop it back']],
  portal: [['pinch-drag', 'Drag a loop to open a portal'], ['pinch-drag', 'Drag inside a portal to move it'], ['two-hand', 'Scroll over a portal to resize it'], ['roll', 'Shift-scroll to change what it shows'], ['palm', 'Press Z to close the portals']],
  slice: [['point', 'Move the mouse up and down to scan far to near'], ['pinch-drag', 'Click to lock the slab in colour'], ['two-hand', 'Scroll to thicken the slab'], ['palm', 'Press Z to clear the locks']],
  timewarp: [['pinch-drag', 'Drag to paint a replay of the past; scroll = how far back'], ['roll', 'Shift-scroll to scrub time'], ['two-hand', 'Shift-drag sideways for slow-mo or fast'], ['swipe', 'Turn up Echo trails in the panel; Z clears']],
  weather: [['swipe', 'Flick the mouse down for rain, up for snow'], ['pinch-drag', 'Drag to paint fog; wiggle fast to blow it away'], ['palm', 'Scroll for more or less; Z clears the sky']],
};
// Generic mouse equivalents, used only when neither of the above has a line.
const MOUSE_GENERIC = { 'pinch-drag': 'Click and drag', point: 'Move the mouse', 'two-hand': 'Scroll or shift-drag', roll: 'Scroll', palm: 'Press Z to clear', swipe: 'Flick the mouse', fist: 'Space to pause' };

export function hintText(tool, i, hands) {
  const hn = tool.hints[i];
  if (hands) return hn.text;
  const m = MOUSE[tool.id]?.[i];
  return hn.mouse || (m && canon(m[0]) === canon(hn.gesture) ? m[1] : `${MOUSE_GENERIC[canon(hn.gesture)] || 'Mouse'} · ${hn.text}`);
}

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
      hold('point', present.some(x => x.pointing || (x.palmOpen && Math.hypot(x.vx || 0, x.vy || 0) > .3)), .4);
      hold('fist', present.some(x => x.fist), .4);
      hold('two-hand', present.length >= 2, .6);
      for (const x of present) { roll0[x.id] ??= x.roll; if (Math.abs((x.roll || 0) - roll0[x.id]) > .55) mark('roll'); if (!x.palmOpen) roll0[x.id] = x.roll; }
    },
  };
}

export function createCoach(el, { watch, isHands }) {
  let timer = 0, off = null, cur = null, fadeAt = 0;
  const clear = () => { clearTimeout(timer); clearTimeout(fadeAt); off?.(); off = null; };
  function hide(immediate) {
    clear(); if (!cur) return; cur = null;
    if (immediate) { el.hidden = true; return; }
    el.classList.add('out'); setTimeout(() => { if (!cur) { el.hidden = true; } }, 650);
  }
  function open(cls) { clear(); el.className = 'coach glass ' + (cls || ''); el.innerHTML = ''; el.hidden = false; el.style.animation = 'none'; void el.offsetWidth; el.style.animation = ''; cur = {}; }

  function showTool(tool) {
    const hands = isHands();
    const seen = store.get('seen', {}); const key = tool.id + (hands ? '' : ':m'); const n = seen[key] || 0; seen[key] = n + 1; store.set('seen', seen);
    const hints = tool.hints || [];
    if (n >= 2 || !hints.length) { // brief reminder only
      open('mini');
      el.append(h('span', { html: tool.icon || '' }), h('b', {}, tool.name), h('span', {}, hints.length ? hintText(tool, 0, hands) : (tool.tagline || '')));
      timer = setTimeout(() => hide(), 3200); return;
    }
    open();
    const rows = hints.map((hn, i) => {
      const g = canon(hn.gesture);
      return h('div', { class: 'hint', 'data-g': g }, h('span', { html: glyph(g) }), h('span', {}, hintText(tool, i, hands)), h('span', { class: 'tick' }, '✓'));
    });
    el.append(
      h('div', { class: 'coach-head' }, h('span', { html: tool.icon || '' }), h('div', { class: 'tl' }, h('b', {}, tool.name), h('span', {}, tool.tagline || ''))),
      ...rows,
      h('button', { class: 'skip', 'aria-label': 'Dismiss', onclick: () => hide() }, '×'));
    watch.reset();
    const check = () => {
      let all = true, any = false;
      rows.forEach(r => { const ok = watch.done.has(r.dataset.g); r.classList.toggle('done', ok); all &&= ok; any ||= ok; });
      return { all, any };
    };
    off = watch.onMark(() => {
      const { all, any } = check();
      clearTimeout(fadeAt);
      // the first thing you actually did is the lesson: fade soon after it
      if (all) fadeAt = setTimeout(() => hide(), 900); else if (any) fadeAt = setTimeout(() => hide(), 2600);
    });
    timer = setTimeout(() => hide(), 14000);
  }

  function showIntro(onDone) {
    open('intro');
    const hands = isHands();
    const item = (g, b, t) => h('div', {}, h('span', { html: glyph(g) }), h('b', {}, b), h('span', {}, t));
    el.append(
      h('div', { class: 'coach-head' }, h('div', { class: 'tl' }, h('b', {}, hands ? 'Four gestures to know' : 'Mouse controls'), h('span', {}, hands ? 'They work in every tool.' : 'Every tool works without a camera.'))),
      hands
        ? h('div', { class: 'intro-row' },
          item('swipe', 'Swipe', 'Next / previous tool'), item('palm', 'Palm', 'Hold still to clear the tool'),
          item('two-hand', 'Both palms', 'Hold to reset all'), item('fist', 'Fist', 'Hold to pause'))
        : h('div', { class: 'intro-row' },
          item('pinch-drag', 'Drag', 'Acts like a pinch'), item('roll', 'Scroll', 'Size, zoom or dial'),
          item('two-hand', 'Shift-drag', 'Two-hand gestures'), item('palm', 'Z', 'Clear the tool')),
      h('button', { class: 'skip', 'aria-label': 'Dismiss', onclick: () => { hide(); onDone?.(); } }, '×'));
    timer = setTimeout(() => { hide(); onDone?.(); }, 9000);
    return () => { hide(); };
  }
  return { showTool, showIntro, hide, get open() { return !!cur; } };
}
