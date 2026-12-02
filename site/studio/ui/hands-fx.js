// Hand cursors drawn on an overlay canvas: ring that contracts to a dot on pinch, palm glow when open.
import { lerp, clamp } from './kit.js';

const COL = { L: [139, 141, 255], R: [255, 138, 216] };

export function createHandsFx(canvas, engine) {
  const g = canvas.getContext('2d');
  const st = {}; // per-hand visual state
  let w = 0, h = 0, dpr = 1;
  function fit() {
    const r = canvas.getBoundingClientRect(); dpr = Math.min(2, window.devicePixelRatio || 1);
    w = Math.max(1, Math.round(r.width * dpr)); h = Math.max(1, Math.round(r.height * dpr));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  }
  new ResizeObserver(fit).observe(canvas); fit();
  let enabled = true, last = performance.now();

  function frame(now) {
    requestAnimationFrame(frame);
    const dt = Math.min(.05, (now - last) / 1000); last = now;
    g.clearRect(0, 0, w, h);
    if (!enabled) return;
    const hands = engine.input?.hands || [];
    const k = 1 - Math.exp(-dt * 22);
    for (const hd of hands) {
      const id = hd.id || 'L'; if (hd.source === 'mouse') continue;
      const s = st[id] ||= { x: hd.x, y: hd.y, a: 0, pinch: 0, open: 0, fist: 0, trail: [], pulse: 0 };
      const present = !!hd.present;
      s.a = lerp(s.a, present ? 1 : 0, 1 - Math.exp(-dt * (present ? 14 : 7)));
      if (present) { s.x = lerp(s.x, hd.x, k); s.y = lerp(s.y, hd.y, k); }
      s.pinch = lerp(s.pinch, hd.pinch ? 1 : clamp((hd.pinchStrength || 0) * .7, 0, .7), 1 - Math.exp(-dt * 18));
      s.open = lerp(s.open, hd.palmOpen && !hd.pinch ? 1 : 0, 1 - Math.exp(-dt * 9));
      s.fist = lerp(s.fist, hd.fist ? 1 : 0, 1 - Math.exp(-dt * 12));
      if (hd.pinch && !s.wasPinch) s.pulse = 1; s.wasPinch = hd.pinch; s.pulse = Math.max(0, s.pulse - dt * 2.4);
      if (s.a < .01) { s.trail.length = 0; continue; }
      const px = s.x * w, py = s.y * h, u = dpr * (.8 + (hd.z ?? .5) * .5);
      const [r, gg, b] = COL[id] || COL.L; const rgb = (a) => `rgba(${r},${gg},${b},${a})`;
      // trail while pinched
      if (hd.pinch) { s.trail.push([px, py]); if (s.trail.length > 14) s.trail.shift(); } else if (s.trail.length) s.trail.shift();
      if (s.trail.length > 1) {
        for (let i = 1; i < s.trail.length; i++) { g.strokeStyle = `rgba(255,255,255,${(i / s.trail.length) * .5 * s.a})`; g.lineWidth = (i / s.trail.length) * 5 * u; g.lineCap = 'round'; g.beginPath(); g.moveTo(...s.trail[i - 1]); g.lineTo(...s.trail[i]); g.stroke(); }
      }
      // palm glow
      if (s.open > .02) {
        const R = 86 * u; const gr = g.createRadialGradient(px, py, 0, px, py, R);
        gr.addColorStop(0, rgb(.34 * s.open * s.a)); gr.addColorStop(.5, rgb(.12 * s.open * s.a)); gr.addColorStop(1, rgb(0));
        g.fillStyle = gr; g.beginPath(); g.arc(px, py, R, 0, 7); g.fill();
      }
      // ring that contracts into a dot
      const ringR = Math.max(1, lerp(26, 5.5, Math.min(1, Math.max(0, s.pinch))) * u * (1 + Math.max(0, s.pulse) * .5));
      g.save(); g.globalAlpha = s.a;
      g.shadowColor = rgb(.9); g.shadowBlur = (10 + s.pinch * 16) * dpr;
      g.lineWidth = lerp(2, 3, s.pinch) * dpr; g.strokeStyle = 'rgba(255,255,255,.95)';
      if (s.fist > .5) { g.setLineDash([4 * dpr, 4 * dpr]); }
      g.beginPath(); g.arc(px, py, ringR, 0, 7); g.stroke(); g.setLineDash([]);
      if (s.pinch > .15 || s.fist > .5) { g.fillStyle = `rgba(255,255,255,${Math.max(s.pinch, s.fist)})`; g.beginPath(); g.arc(px, py, (s.fist > .5 ? 9 : 4.4) * u, 0, 7); g.fill(); }
      else { g.fillStyle = 'rgba(255,255,255,.9)'; g.beginPath(); g.arc(px, py, 2.4 * u, 0, 7); g.fill(); }
      if (s.pulse > .01) { g.shadowBlur = 0; g.strokeStyle = rgb(s.pulse * .8); g.lineWidth = 2 * dpr; g.beginPath(); g.arc(px, py, (14 + (1 - s.pulse) * 38) * u, 0, 7); g.stroke(); }
      // open palm held still = "clear this tool": show the hold filling up so it is never a surprise
      const ph = clamp(((hd.palmHold || 0) - .25) / .75, 0, 1);
      if (ph > 0 && hd.palmOpen) { g.shadowBlur = 0; g.lineWidth = 3 * dpr; g.strokeStyle = 'rgba(255,255,255,.18)'; g.beginPath(); g.arc(px, py, 40 * u, 0, 7); g.stroke(); g.strokeStyle = 'rgba(255,255,255,.95)'; g.beginPath(); g.arc(px, py, 40 * u, -Math.PI / 2, -Math.PI / 2 + ph * Math.PI * 2); g.stroke(); }
      if (hd.pointing) { g.shadowBlur = 0; g.strokeStyle = 'rgba(255,255,255,.75)'; g.lineWidth = 1.5 * dpr; for (let a = 0; a < 4; a++) { const an = a * Math.PI / 2 + Math.PI / 4; g.beginPath(); g.moveTo(px + Math.cos(an) * ringR * 1.3, py + Math.sin(an) * ringR * 1.3); g.lineTo(px + Math.cos(an) * (ringR * 1.3 + 7 * dpr), py + Math.sin(an) * (ringR * 1.3 + 7 * dpr)); g.stroke(); } }
      g.restore();
    }
  }
  requestAnimationFrame(frame);
  return { setEnabled(v) { enabled = v; } };
}
