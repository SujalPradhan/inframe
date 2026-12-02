// Showcase: a scripted, captioned tour that drives the real tools with synthetic pointer events,
// so the product shows itself off without a camera. Starts from the landing page ("Watch demo",
// ?demo=1) or after ~20 s of no interaction on the stage. Any real input (mouse, key, wheel, touch
// or a hand in front of the camera) stops it and hands the stage back.
import { h, sleep } from './kit.js';

export function createShowcase({ engine, stage, clips, root }) {
  const cap = h('div', { class: 'showcap glass', hidden: '' });
  const cursor = h('div', { class: 'democursor', hidden: '' }, h('i'));
  root.append(cap, cursor);
  const canvas = () => engine.canvas;
  let run = 0, active = false, down = false, last = [0.5, 0.5], onStop = null, savedTool = null;

  const clipIndex = (id) => clips.findIndex((c) => c.id === id);
  const alive = (r) => active && r === run;

  function caption(title, text, step, total) {
    cap.innerHTML = '';
    cap.append(
      h('span', { class: 'sc-live' }, h('i'), 'Showcase'),
      h('b', {}, title), h('span', { class: 'sc-text' }, text),
      h('span', { class: 'sc-step' }, `${step} / ${total}`),
      h('span', { class: 'sc-hint' }, 'Move the mouse or raise a hand to take over'));
    cap.hidden = false; cap.classList.remove('swap'); void cap.offsetWidth; cap.classList.add('swap');
  }

  function client(x, y) {
    const r = engine.videoRect;
    return [r.left + x * r.width, r.top + y * r.height];
  }
  function send(type, x, y) {
    const [cx, cy] = client(x, y);
    last = [x, y];
    cursor.style.transform = `translate(${cx}px, ${cy}px)`;
    cursor.hidden = false;
    canvas().dispatchEvent(new PointerEvent(type, {
      clientX: cx, clientY: cy, pointerId: 1, pointerType: 'mouse', isPrimary: true,
      button: type === 'pointermove' ? -1 : 0, buttons: down ? 1 : 0, bubbles: true, cancelable: true,
    }));
  }
  function wheel(dy, x = last[0], y = last[1], shift = false) {
    const [cx, cy] = client(x, y);
    canvas().dispatchEvent(new WheelEvent('wheel', { clientX: cx, clientY: cy, deltaY: dy, shiftKey: shift, bubbles: true, cancelable: true }));
  }

  // move along a path of [x, y] video points over ms (pressed = drag)
  async function path(r, pts, ms, pressed) {
    if (!alive(r)) return;
    const seg = [];
    let total = 0;
    for (let i = 1; i < pts.length; i++) { const d = Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]); seg.push(d); total += d; }
    if (pressed) { send('pointermove', ...pts[0]); down = true; cursor.classList.add('down'); send('pointerdown', ...pts[0]); }
    const t0 = performance.now();
    const minSteps = Math.max(8, Math.round(ms / 40));   // slow machines: stay smooth, just take longer
    let step = 0;
    while (alive(r)) {
      const k = Math.min(1, (performance.now() - t0) / ms, ++step / minSteps);
      const e = k < 0.5 ? 2 * k * k : 1 - Math.pow(-2 * k + 2, 2) / 2;   // ease in-out
      let want = e * total, i = 0;
      while (i < seg.length - 1 && want > seg[i]) { want -= seg[i]; i++; }
      const f = seg[i] ? Math.min(1, want / seg[i]) : 1;
      const a = pts[i], b = pts[Math.min(i + 1, pts.length - 1)];
      send('pointermove', a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f);
      if (k >= 1) break;
      await sleep(16);
    }
    if (pressed) release();
  }
  function release() {
    if (!down) return;
    down = false; cursor.classList.remove('down');
    send('pointerup', ...last);
  }
  async function glide(r, to, ms = 700) { await path(r, [last, to], ms, false); }
  async function tap(r, p) { await glide(r, p, 600); if (!alive(r)) return; await path(r, [p, [p[0] + 0.002, p[1]]], 160, true); }
  async function wait(r, ms) { const t = performance.now() + ms; while (alive(r) && performance.now() < t) await sleep(50); }
  async function clip(r, id) {
    const i = clipIndex(id);
    if (i < 0 || !alive(r)) return;
    engine.resetAll();
    await wait(r, 500);
    if (alive(r)) await stage.setClip(i);
    await wait(r, 600);
  }
  const tool = (id) => stage.setTool(id, { silent: true });

  const circle = (cx, cy, rx, ry, turns = 1, a0 = -Math.PI / 2, n = 48) =>
    Array.from({ length: n + 1 }, (_, i) => { const a = a0 + (i / n) * turns * Math.PI * 2; return [cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]; });
  const spiral = (cx, cy, r0, r1, turns, n = 90) =>
    Array.from({ length: n + 1 }, (_, i) => { const k = i / n, a = k * turns * Math.PI * 2, r = r0 + (r1 - r0) * k; return [cx + Math.cos(a) * r * 0.5625, cy + Math.sin(a) * r]; });

  // the tour: each scene = [tool, title, caption, async play(r)]
  const scenes = [
    ['city', 'freeze', 'Freeze', 'Paint a stripe and time stops inside it', async (r) => {
      await glide(r, [0.6, 0.12]);
      await path(r, [[0.6, 0.12], [0.66, 0.3], [0.6, 0.5], [0.66, 0.7], [0.61, 0.95]], 2600, true);
      await wait(r, 3200);
    }],
    ['city', 'portal', 'Portal', 'Draw a loop in the air to open a door to another clip', async (r) => {
      await glide(r, [0.78, 0.3]);
      await path(r, circle(0.78, 0.55, 0.11, 0.25, 1.05), 2200, true);
      await wait(r, 3600);
    }],
    ['night', 'erase', 'Vanish', 'Scrub over the crossing and the people disappear', async (r) => {
      await glide(r, [0.36, 0.42]);
      const z = [];
      for (let i = 0; i <= 6; i++) z.push([0.36 + (i % 2) * 0.24, 0.42 + i * 0.05]);
      await path(r, z, 3000, true);
      await wait(r, 3000);
    }],
    ['night', 'light', 'Hand Light', 'Drop lights into the night scene', async (r) => {
      for (const p of [[0.22, 0.62], [0.5, 0.78], [0.76, 0.52]]) { await tap(r, p); await wait(r, 500); }
      await glide(r, [0.45, 0.35], 1400);
      await wait(r, 1800);
    }],
    ['night', 'neon', 'Neon', 'Draw glowing tubes that stick to the walls', async (r) => {
      await glide(r, [0.86, 0.3]);
      await path(r, spiral(0.86, 0.3, 0.015, 0.14, 2.2), 2600, true);
      await wait(r, 300);
      await path(r, [[0.06, 0.25], [0.12, 0.17], [0.2, 0.25], [0.28, 0.17], [0.36, 0.25]], 1500, true);
      await wait(r, 2600);
    }],
    ['night', 'weather', 'Weather', 'Flick down for rain, up for snow', async (r) => {
      await glide(r, [0.5, 0.25]);
      await path(r, [[0.5, 0.25], [0.5, 0.75]], 260, false);
      await wait(r, 3200);
      await path(r, [[0.5, 0.75], [0.5, 0.2]], 260, false);
      await wait(r, 3400);
    }],
  ];

  async function tour(r) {
    savedTool = stage.activeId;
    document.body.classList.add('showcase');
    while (alive(r)) {
      for (let i = 0; i < scenes.length && alive(r); i++) {
        const [clipId, id, title, text, play] = scenes[i];
        if (!engine.getTool(id)) continue;
        if (engine.clip?.id !== clipId) await clip(r, clipId);
        if (!alive(r)) break;
        tool(id);
        caption(title, text, i + 1, scenes.length);
        await wait(r, 700);
        await play(r);
      }
      if (!alive(r)) break;
      caption('15 tools', 'Freeze, vanish, relight, rain, neon, portals, rewind… all with your hands', scenes.length, scenes.length);
      await wait(r, 2600);
      if (alive(r)) { engine.resetAll(); await wait(r, 900); }
    }
  }

  function start() {
    if (active) return;
    active = true; run++;
    tour(run).catch((e) => console.warn('[showcase]', e));
  }
  function stop(reason) {
    if (!active) return;
    active = false; run++;
    release();
    cap.hidden = true; cursor.hidden = true;
    document.body.classList.remove('showcase');
    if (savedTool) stage.setTool(savedTool, { silent: true });
    engine.resetAll();
    onStop?.(reason);
  }
  return { start, stop, bindStage(s) { stage = s; }, get active() { return active; }, set onStop(f) { onStop = f; } };
}
