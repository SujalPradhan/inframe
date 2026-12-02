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
  async function path(r, pts, ms, pressed, keep = false) {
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
    if (pressed && !keep) release();
  }
  function release() {
    if (!down) return;
    down = false; cursor.classList.remove('down');
    send('pointerup', ...last);
  }
  async function glide(r, to, ms = 700) { await path(r, [last, to], ms, false); }
  async function tap(r, p) { await glide(r, p, 420); if (!alive(r)) return; await path(r, [p, [p[0] + 0.002, p[1]]], 160, true); }
  async function wait(r, ms) { const t = performance.now() + ms; while (alive(r) && performance.now() < t) await sleep(50); }
  // change clip (with the stage's loading card + soft crossfade) or, on the same clip, soft-reset every edit
  async function scene_clip(r, id) {
    const i = clipIndex(id);
    if (i < 0 || !alive(r)) return;
    if (engine.clip?.id !== id) await stage.setClip(i, { reset: true });
    else await stage.softReset();
    await wait(r, 250);
  }
  async function handoff(r) {
    release();
    cap.hidden = true; cursor.hidden = true;
    if (engine.activeToolId) { engine.setActiveTool(null); engine.resetAll(); await wait(r, 550); }
  }
  // drive a tool and make sure the dock + engine really are on it before the caption goes up
  async function drive(r, id) {
    for (let k = 0; k < 6 && alive(r); k++) {
      stage.setTool(id, { silent: true });
      if (stage.activeId === id && engine.activeToolId === id) return true;
      await wait(r, 120);
    }
    return stage.activeId === id;
  }

  const circle = (cx, cy, rx, ry, turns = 1, a0 = -Math.PI / 2, n = 48) =>
    Array.from({ length: n + 1 }, (_, i) => { const a = a0 + (i / n) * turns * Math.PI * 2; return [cx + Math.cos(a) * rx, cy + Math.sin(a) * ry]; });
  const spiral = (cx, cy, r0, r1, turns, n = 90) =>
    Array.from({ length: n + 1 }, (_, i) => { const k = i / n, a = k * turns * Math.PI * 2, r = r0 + (r1 - r0) * k; return [cx + Math.cos(a) * r * 0.5625, cy + Math.sin(a) * r]; });

  // the tour: [clip, tool, title, caption, play]. Each scene starts clean (soft reset), shows its effect within ~2 s and lasts ~6-8 s.
  const scenes = [
    ['city', 'portal', 'Portal', 'Draw a loop in the air to open a door to another clip', async (r) => {
      await glide(r, [0.78, 0.3], 450);
      await path(r, circle(0.78, 0.55, 0.11, 0.25, 1.05), 1700, true);
      await wait(r, 2600);
      await glide(r, [0.78, 0.55], 400);
      wheel(120, 0.78, 0.55, true);   // shift + wheel flips the portal to the next clip
      await wait(r, 1700);
    }],
    ['city', 'freeze', 'Freeze', 'Paint a stripe and time stops inside it', async (r) => {
      await glide(r, [0.6, 0.12], 450);
      await path(r, [[0.6, 0.12], [0.66, 0.3], [0.6, 0.5], [0.66, 0.7], [0.61, 0.88]], 1700, true);
      await wait(r, 4600);
    }],
    ['night', 'erase', 'Vanish', 'Scrub over the crossing and the people disappear', async (r) => {
      await glide(r, [0.16, 0.47], 450);
      const z = [];
      for (let i = 0; i <= 9; i++) z.push([0.16 + i * 0.052, i % 2 ? 0.74 : 0.47]);
      await path(r, z, 2600, true);
      await wait(r, 3600);
    }],
    ['night', 'neon', 'Neon', 'Draw glowing tubes that stick to the walls', async (r) => {
      await glide(r, [0.86, 0.3], 450);
      await path(r, spiral(0.86, 0.3, 0.015, 0.14, 2.2), 1700, true);
      await wait(r, 200);
      await path(r, [[0.06, 0.25], [0.12, 0.17], [0.2, 0.25], [0.28, 0.17], [0.36, 0.25]], 1200, true);
      await wait(r, 3200);
    }],
    ['night', 'weather', 'Weather', 'Flick down for rain, up for snow', async (r) => {
      await glide(r, [0.5, 0.25], 400);
      await path(r, [[0.5, 0.25], [0.5, 0.75]], 260, false);
      await wait(r, 3000);
      await path(r, [[0.5, 0.75], [0.5, 0.2]], 260, false);
      await wait(r, 3000);
    }],
    ['ad', 'light', 'Hand Light', 'Your hand is a lamp: drop colored lights into the scene', async (r) => {
      for (const p of [[0.3, 0.55], [0.55, 0.64], [0.78, 0.5]]) { await tap(r, p); await wait(r, 350); }
      await glide(r, [0.5, 0.4], 1500);
      await wait(r, 1600);
    }],
    ['football', 'clone', 'Clone', 'Pinch a player and drag: a live copy keeps playing', async (r) => {
      await glide(r, [0.62, 0.42], 450);
      await path(r, [[0.62, 0.42], [0.5, 0.45], [0.38, 0.47]], 1400, true);
      await wait(r, 400);
      await glide(r, [0.62, 0.42], 500);
      await path(r, [[0.62, 0.42], [0.74, 0.4], [0.86, 0.42]], 1400, true);
      await wait(r, 3000);
    }],
    ['nature', 'grade', 'Day / Night', 'Turn the clock on the whole scene', async (r) => {
      await glide(r, [0.15, 0.4], 450);
      await path(r, [[0.15, 0.4], [0.88, 0.4]], 3800, true);
      await wait(r, 2200);
    }],
    ['music', 'popout', 'Pop Out', 'Grab someone and pull them out of the frame', async (r) => {
      await glide(r, [0.5, 0.3], 450);
      await path(r, [[0.5, 0.3], [0.5, 0.3]], 300, true, true);
      await path(r, [[0.5, 0.3], [0.55, 0.25], [0.62, 0.2]], 1300, false);
      await wait(r, 4200);
      release();
      await wait(r, 800);
    }],
    ['music', 'parallax', 'Look Around', 'Move your hand and peek around inside the flat clip', async (r) => {
      await glide(r, [0.5, 0.5], 450);
      await path(r, circle(0.5, 0.5, 0.34, 0.34, 1.5, 0), 4800);
      await wait(r, 1600);
    }],
  ];

  async function tour(r) {
    savedTool = stage.activeId;
    document.body.classList.add('showcase');
    while (alive(r)) {
      for (let i = 0; i < scenes.length && alive(r); i++) {
        const [clipId, id, title, text, play] = scenes[i];
        if (!engine.getTool(id)) continue;
        const nx = scenes[(i + 1) % scenes.length][0];
        await handoff(r);
        await scene_clip(r, clipId);
        if (!alive(r)) break;
        if (!(await drive(r, id))) continue;
        caption(title, text, i + 1, scenes.length);
        if (nx !== clipId) stage.prefetch?.(clipIndex(nx));   // warm the next clip while this one plays
        await play(r);
        release();
      }
      if (!alive(r)) break;
      caption('15 tools', 'Freeze, vanish, relight, rain, neon, portals, rewind… all with your hands', scenes.length, scenes.length);
      await wait(r, 2400);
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
    if (stage.activeId && engine.activeToolId !== stage.activeId) engine.setActiveTool(stage.activeId);
    engine.resetAll();
    onStop?.(reason);
  }
  return { start, stop, bindStage(s) { stage = s; }, get active() { return active; }, set onStop(f) { onStop = f; } };
}
