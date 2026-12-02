// Small shared helpers: UI icons, animated gesture glyphs, DOM utils.
export const $ = (s, r = document) => r.querySelector(s);
export const $$ = (s, r = document) => [...r.querySelectorAll(s)];
export const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
export const lerp = (a, b, t) => a + (b - a) * t;
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const store = {
  get(k, d = null) { try { const v = localStorage.getItem('inframe.' + k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem('inframe.' + k, JSON.stringify(v)); } catch {} },
};

const s = (p) => `<svg viewBox="0 0 24 24">${p}</svg>`;
export const ICONS = {
  play: s('<path d="M7 5.5v13a.8.8 0 0 0 1.2.7l10.500-6.500a.8.8 0 0 0 0-1.400L8.200 4.800A.8.8 0 0 0 7 5.500z" fill="currentColor"/>'),
  pause: s('<rect x="6.500" y="5" width="3.600" height="14" rx="1.200" fill="currentColor"/><rect x="13.900" y="5" width="3.600" height="14" rx="1.200" fill="currentColor"/>'),
  snap: s('<path d="M4 8.500A2.500 2.500 0 0 1 6.500 6h1.300l1.100-1.600A1.500 1.500 0 0 1 10.100 4h3.800c.5 0 1 .2 1.200.6L16.200 6h1.300A2.500 2.500 0 0 1 20 8.500v8a2.500 2.500 0 0 1-2.500 2.500h-11A2.500 2.500 0 0 1 4 16.500z"/><circle cx="12" cy="12.500" r="3.200"/>'),
  rec: s('<circle cx="12" cy="12" r="7.500"/><circle cx="12" cy="12" r="3.200" fill="currentColor"/>'),
  stop: s('<rect x="6.500" y="6.500" width="11" height="11" rx="2.500" fill="currentColor"/>'),
  reset: s('<path d="M4 12a8 8 0 1 0 2.500-5.800M4 4.500v4h4"/>'),
  fs: s('<path d="M4 9V5.500A1.500 1.500 0 0 1 5.500 4H9M15 4h3.500A1.500 1.500 0 0 1 20 5.500V9M20 15v3.500a1.500 1.500 0 0 1-1.500 1.500H15M9 20H5.500A1.500 1.500 0 0 1 4 18.500V15"/>'),
  sound: s('<path d="M4 9.500v5h3.500l4.500 3.800V5.700L7.500 9.500z"/><path d="M15.500 9a4 4 0 0 1 0 6M18 6.500a7.500 7.500 0 0 1 0 11"/>'),
  mute: s('<path d="M4 9.500v5h3.500l4.500 3.800V5.700L7.500 9.500z"/><path d="M16 9.500l5 5M21 9.500l-5 5"/>'),
  check: s('<path d="M5 12.500l4.500 4.500L19 7.500"/>'),
};

// Animated gesture glyphs (46x46, CSS-animated in styles.css)
const G = {
  'pinch-drag': `<div class="glyph g-pinch"><svg viewBox="0 0 46 46"><path class="r trail" d="M16 33h8" opacity="0"/><circle class="d t" cx="21" cy="23" r="4.200"/><circle class="d i" cx="25" cy="23" r="4.200"/></svg></div>`,
  palm: `<div class="glyph g-palm"><svg viewBox="0 0 46 46"><circle class="r ring" cx="23" cy="23" r="19"/><circle class="r ring b" cx="23" cy="23" r="19"/><g class="r"><path d="M15 27V16M19.500 25V12M24 25V11M28.500 25V13M32 28v-7"/><path d="M15 27c0 6 3 9 8 9s9-3 9-8"/></g></svg></div>`,
  'two-hand': `<div class="glyph g-two"><svg viewBox="0 0 46 46"><g class="a"><circle class="r" cx="14" cy="23" r="6"/><circle class="d" cx="14" cy="23" r="2"/></g><g class="b"><circle class="r" cx="32" cy="23" r="6"/><circle class="d" cx="32" cy="23" r="2"/></g><path class="r" d="M21 23h4" opacity=".4"/></svg></div>`,
  swipe: `<div class="glyph g-swipe"><svg viewBox="0 0 46 46"><g class="hand"><g class="r"><path d="M17 26V17M21 25V14M25 25V15M29 26v-7"/><path d="M17 26c0 5 2.500 7.500 6 7.500s6-2.500 6-6"/></g></g><path class="r" d="M10 38h26M32 35l4 3-4 3" opacity=".5"/></svg></div>`,
  roll: `<div class="glyph g-roll"><svg viewBox="0 0 46 46"><g class="arc"><path class="r" d="M12 27a12 12 0 0 1 22 0"/><circle class="d" cx="23" cy="14" r="3.200"/></g><path class="r" d="M23 25v9" opacity=".5"/></svg></div>`,
  point: `<div class="glyph g-point"><svg viewBox="0 0 46 46"><circle class="r ping" cx="23" cy="13" r="9"/><g class="pt"><path class="r" d="M23 15v14"/><circle class="d" cx="23" cy="14" r="3.200"/><path class="r" d="M17 30c0 5 3 8 6 8s6-3 6-8"/></g></svg></div>`,
  fist: `<div class="glyph g-fist"><svg viewBox="0 0 46 46"><rect class="d fist" x="14" y="14" width="18" height="18" rx="6"/></svg></div>`,
};
G.twohand = G['two-hand']; G.pinch = G['pinch-drag']; G.drag = G['pinch-drag']; G.hold = G.palm; G['palm-hold'] = G.palm; G.tap = G.point; G.click = G['pinch-drag'];
export const glyph = (name) => G[name] || G.palm;
export const hasGlyph = (name) => !!G[name];

export function h(tag, attrs = {}, ...kids) {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') e.className = v; else if (k === 'html') e.innerHTML = v;
    else if (k.startsWith('on')) e.addEventListener(k.slice(2), v); else if (v !== false && v != null) e.setAttribute(k, v);
  }
  for (const k of kids.flat()) if (k != null) e.append(k.nodeType ? k : document.createTextNode(k));
  return e;
}
