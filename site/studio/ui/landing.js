// Landing page tool strip: one looping card per tool, each a poster with a tiny CSS impression of
// what the tool does, its name and the gesture that drives it.
import { h } from './kit.js';

const POSTER = {
  freeze: 'city', erase: 'night', clone: 'travel', popout: 'music', light: 'night', grade: 'city',
  weather: 'nature', neon: 'night', portal: 'city', timewarp: 'city', parallax: 'nature', focus: 'travel',
  slice: 'night', liquify: 'nature', lens: 'ad',
};
const GESTURE = {
  freeze: 'Pinch & paint', erase: 'Pinch & scrub', clone: 'Pinch & drag', popout: 'Pinch & pull',
  light: 'Open palm', grade: 'Two-hand twist', weather: 'Swipe down / up', neon: 'Pinch & draw',
  portal: 'Draw a loop', timewarp: 'Pinch & paint', parallax: 'Move your hand', focus: 'Point',
  slice: 'Raise / lower hand', liquify: 'Sweep your palm', lens: 'Pinch & hold',
};

export function buildToolStrip(el, tools, abs) {
  const card = (m, i) => {
    const img = abs(`clips/${POSTER[m.id] || 'city'}/poster.jpg`);
    const img2 = abs(`clips/${m.id === 'portal' ? 'nature' : 'night'}/poster.jpg`);
    return h('figure', { class: `tcard fx-${m.id}`, style: `--img:url("${img}");--img2:url("${img2}");--d:${(i * -0.37).toFixed(2)}s` },
      h('div', { class: 'tc-pic' }, h('img', { src: img, alt: '', loading: 'lazy', draggable: 'false' }), h('i', { class: 'fx a' }), h('i', { class: 'fx b' }),
        m.id === 'neon' ? h('span', { class: 'fx-svg', html: '<svg viewBox="0 0 160 90" preserveAspectRatio="none"><path d="M18 62c14-30 30-30 40-8s26 22 36-6 30-26 48 4"/></svg>' }) : null),
      h('figcaption', {}, h('span', { class: 'tc-ic', html: m.icon || '' }), h('b', {}, m.name), h('small', {}, GESTURE[m.id] || m.tagline || '')));
  };
  const row = tools.map(card);
  // duplicated for a seamless marquee
  el.append(h('div', { class: 'strip-track' }, ...row, ...tools.map((m, i) => { const c = card(m, i); c.setAttribute('aria-hidden', 'true'); return c; })));
}
