// Inframe Live: first-call gesture coach. A ~30 s interactive tutorial that runs in the private preview
// (DOM only, never part of the output stream). Each step advances when the engine reports the gesture.
// Keyboard / mouse equivalents also count, so nobody gets stuck. Completion: localStorage inframe.live.coached.
import { h, store } from '../studio/ui/kit.js';

const G = (inner) => `<svg viewBox="0 0 64 64" aria-hidden="true">${inner}</svg>`;
const HAND = '<path class="hd" d="M24 52c-4-4-9-11-10-16-.6-3 2-4 4-2l4 5V18c0-3 4-3 4 0v14V13c0-3 4-3 4 0v19V15c0-3 4-3 4 0v18V21c0-3 4-3 4 0v22c0 7-3 11-7 12z"/>';
const GLYPH = {
  raise: G(`<g class="g-raise">${HAND}</g><circle class="pulse" cx="32" cy="32" r="10"/>`),
  pinch: G('<circle class="pulse" cx="32" cy="32" r="8"/><circle class="dot a" cx="18" cy="38" r="4.5"/><circle class="dot b" cx="46" cy="26" r="4.5"/><circle class="hold" cx="32" cy="32" r="16" pathLength="1"/>'),
  swipe: G(`<g class="g-swipe">${HAND}</g><path class="trail" d="M10 56h44M46 50l8 6-8 6" />`),
  draw: G('<path class="ink" d="M10 44c8-22 14 6 22-12s14 8 22-10" pathLength="1"/><circle class="tip" cx="10" cy="44" r="4"/>'),
  palm: G(`<g class="g-still">${HAND}</g><circle class="hold" cx="32" cy="32" r="26" pathLength="1"/>`),
  fist: G('<rect class="fistb" x="19" y="22" width="26" height="24" rx="9"/><path class="fistl" d="M26 22v8M32 22v8M38 22v8"/><circle class="hold" cx="32" cy="32" r="26" pathLength="1"/>'),
  ready: G('<circle class="okc" cx="32" cy="32" r="22"/><path class="okp" d="M21 33l8 8 14-17" pathLength="1"/>'),
};

const STEPS = [
  { id: 'raise', glyph: 'raise', text: 'Raise a hand', sub: 'Show it to the camera. Mouse: click the picture.', tip: 'Make sure your hand is in frame and well lit.' },
  { id: 'arm', glyph: 'pinch', text: 'Pinch and hold to start', sub: 'Touch thumb to finger for half a second. Or press A.', tip: 'Keep the pinch steady until the ring fills.' },
  { id: 'swipe', glyph: 'swipe', text: 'Swipe an open palm to switch effects', sub: 'Quick sweep, fingers spread. Or press 1 to 9.', tip: 'Open your hand fully and sweep quickly across.' },
  { id: 'draw', glyph: 'draw', text: 'Pinch and draw', sub: 'Air neon is on. Pinch, move, let go. Mouse: drag on the picture.', tip: 'Pinch, move your hand, then open your fingers to finish.' },
  { id: 'clear', glyph: 'palm', text: 'Hold your palm still to clear it', sub: 'Open hand, hold still. Or press Z.', tip: 'Spread your fingers and keep still for a moment.' },
  { id: 'stop', glyph: 'fist', text: 'Hold a fist to stop. That is it.', sub: 'Close your hand for one second. Or press A.', tip: 'Make a firm fist and hold it for a full second.' },
];
const TIP_MS = 8000, DONE_MS = 700;

export function createCoach({ engine, setTool, getTool, toolIds, host, focusEls = [] }) {
  const card = h('div', { class: 'coach glass', role: 'status', 'aria-live': 'polite', hidden: '' });
  const glyph = h('div', { class: 'cg' });
  const title = h('div', { class: 'ct' }), sub = h('div', { class: 'cs' }), tip = h('div', { class: 'ctip' });
  const dots = h('div', { class: 'cd' }, ...STEPS.map(() => h('i')));
  const skip = h('button', { class: 'cskip', type: 'button' }, 'Skip');
  const done = h('button', { class: 'cgo', type: 'button', hidden: '' }, 'Got it');
  card.append(glyph, h('div', { class: 'cb' }, title, sub, tip, h('div', { class: 'cf' }, dots, skip, done)));
  host.append(card);

  let idx = -1, running = false, offs = [], timers = [], poll = 0, st = null, advancing = false;
  const T = (fn, ms) => { const id = setTimeout(fn, ms); timers.push(id); return id; };
  const on = (n, fn) => { offs.push(engine.on(n, fn)); };

  function swap(html, cls) {
    glyph.className = 'cg ' + cls; glyph.innerHTML = html;
  }
  function render(i) {
    const s = STEPS[i];
    card.classList.remove('ready', 'ok'); card.classList.add('swap');
    swap(GLYPH[s.glyph], s.glyph);
    title.textContent = s.text; sub.textContent = s.sub; tip.textContent = ''; tip.classList.remove('on');
    [...dots.children].forEach((d, k) => { d.className = k < i ? 'done' : k === i ? 'cur' : ''; });
    requestAnimationFrame(() => card.classList.remove('swap'));
    skip.hidden = false; done.hidden = true; dots.hidden = false;
  }

  function begin(i) {
    idx = i; advancing = false;
    st = { moves: 0, down: false };
    timers.forEach(clearTimeout); timers = [];
    if (i >= STEPS.length) return ready();
    render(i);
    const id = STEPS[i].id;
    if (id === 'draw' && toolIds.includes('neon')) setTool('neon');
    if (id === 'arm' && engine.input.armed) engine.input.setArmed(false, 'api');
    T(() => { if (running && idx === i && !advancing) { tip.textContent = STEPS[i].tip; tip.classList.add('on'); } }, TIP_MS);
  }
  function pass() {
    if (advancing || !running) return;
    advancing = true; card.classList.add('ok');
    [...dots.children][idx]?.classList.add('done');
    const n = idx + 1;
    T(() => running && begin(n), DONE_MS);
  }

  function ready() {
    swap(GLYPH.ready, 'ready'); card.classList.add('ready');
    title.textContent = "You're ready";
    sub.textContent = 'Click Output window to send this to a call, or Use in Meet for the steps.';
    tip.textContent = ''; tip.classList.remove('on');
    skip.hidden = true; dots.hidden = true; done.hidden = false;
    focusEls.forEach((e) => e && e.classList.add('coach-spot'));
    store.set('live.coached', true);
    T(finish, 12000);
  }

  function finish() {
    if (!running) return;
    running = false; idx = -1;
    store.set('live.coached', true);
    offs.forEach((f) => f()); offs = []; clearInterval(poll);
    timers.forEach(clearTimeout); timers = [];
    focusEls.forEach((e) => e && e.classList.remove('coach-spot'));
    card.classList.add('leaving');
    setTimeout(() => { if (!running) { card.hidden = true; card.classList.remove('leaving', 'ready', 'ok'); } }, 500);
  }

  function start() {
    if (running) return;
    running = true; card.hidden = false; card.classList.remove('leaving');
    // listeners
    on('arm', (e) => {
      const id = STEPS[idx]?.id;
      if (id === 'arm' && e.armed) pass();
      else if (id === 'stop' && !e.armed) pass();
    });
    on('gesture', (e) => {
      const id = STEPS[idx]?.id;
      if (!e) return;
      if (id === 'swipe' && e.type === 'swipe' && (e.dir === 'left' || e.dir === 'right') && engine.input.armed) st.swiped = true;
      if (id === 'clear' && e.type === 'palm-hold' && !e.both) pass();
    });
    on('tool', (e) => { if (STEPS[idx]?.id === 'swipe' && e?.id && e.prev && e.id !== e.prev) pass(); });
    on('reset', () => { if (STEPS[idx]?.id === 'clear') pass(); });
    on('input', (e) => {
      if (STEPS[idx]?.id !== 'draw' || engine.activeToolId !== 'neon') return;
      if (e.type === 'down') { st.down = true; st.moves = 0; }
      else if (e.type === 'move' && st.down) st.moves++;
      else if (e.type === 'up' && st.down) { if (st.moves >= 3 && !e.cancelled) pass(); st.down = false; }
    });
    // the first mouse click on the picture counts as "raise a hand" for mouse users
    const stage = host.querySelector('#stage') || host;
    const click = () => { if (STEPS[idx]?.id === 'raise') pass(); };
    stage.addEventListener('pointerdown', click); offs.push(() => stage.removeEventListener('pointerdown', click));
    // polling: hand present, and a nudge if hands switched off mid-tutorial
    poll = setInterval(() => {
      const id = STEPS[idx]?.id; if (!id) return;
      if (id === 'raise') { for (const hd of engine.input.handsOnly || []) if (hd.present) { pass(); break; } }
      if (id === 'swipe' && st.swiped) pass();
      const off = !engine.input.armed && ['swipe', 'draw', 'clear'].includes(id);
      if (off && !advancing) { sub.textContent = 'Hands switched off. Pinch and hold to wake them.'; sub.dataset.off = '1'; }
      else if (sub.dataset.off) { delete sub.dataset.off; sub.textContent = STEPS[idx].sub; }
    }, 90);
    begin(0);
  }

  skip.onclick = finish; done.onclick = finish;
  addEventListener('keydown', (e) => { if (running && e.key === 'Escape' && !card.hidden) finish(); });
  return { start, finish, get running() { return running; }, get step() { return idx; } };
}
