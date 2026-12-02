// Canvas2D stand-in for the WebGL engine. Same surface as the contract so the UI can be
// developed and demoed (and used as a safety-net fallback) without the real engine.
const ic = (p) => `<svg viewBox="0 0 24 24">${p}</svg>`;
const FX = {
  freeze: { name: 'Freeze', tag: 'Pinch and paint to stop time', icon: ic('<path d="M12 3v18M4.200 7.500l15.600 9M4.200 16.500l15.600-9M9.500 4.500L12 6.500l2.500-2M9.500 19.500L12 17.500l2.500 2"/>'), hints: [{ gesture: 'pinch-drag', text: 'Pinch & paint to freeze' }, { gesture: 'palm', text: 'Open palm to clear' }], params: [{ id: 'size', label: 'Brush', min: 20, max: 160, value: 70 }] },
  erase: { name: 'Vanish', tag: 'Rub out anything that moves', icon: ic('<path d="M7 20h11M5.200 14.200l8-9.200a2 2 0 0 1 3 0l3 3.400a2 2 0 0 1 0 2.600L13 18.500H8.500z"/>'), hints: [{ gesture: 'pinch-drag', text: 'Pinch & scrub over a mover' }], params: [{ id: 'size', label: 'Brush', min: 20, max: 160, value: 80 }] },
  clone: { name: 'Clone', tag: 'Duplicate anything, anywhere', icon: ic('<rect x="8" y="8" width="12" height="12" rx="3"/><path d="M16 8V6a2 2 0 0 0-2-2H6a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h2"/>'), hints: [{ gesture: 'pinch-drag', text: 'Pinch to grab, release to drop' }, { gesture: 'two-hand', text: 'Two hands to scale' }] },
  light: { name: 'Hand Light', tag: 'Your palm is the sun', icon: ic('<circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.600 5.600L7 7M17 17l1.400 1.400M5.600 18.400L7 17M17 7l1.400-1.400"/>'), hints: [{ gesture: 'palm', text: 'Hold your palm up to light' }, { gesture: 'roll', text: 'Roll your wrist for warmth' }], params: [{ id: 'power', label: 'Power', min: 0, max: 100, value: 60 }] },
  parallax: { name: 'Look Around', tag: 'Peek behind the picture', icon: ic('<path d="M12 3l8 4.500v9L12 21l-8-4.500v-9z"/><path d="M12 12l8-4.500M12 12v9M12 12L4 7.500"/>'), hints: [{ gesture: 'point', text: 'Move your hand to tilt the camera' }] },
  focus: { name: 'Focus Pull', tag: 'Rack focus with a pinch', icon: ic('<circle cx="12" cy="12" r="8.500"/><circle cx="12" cy="12" r="3"/><path d="M12 3.500v3M12 17.500v3"/>'), hints: [{ gesture: 'pinch-drag', text: 'Pinch a subject to focus on it' }] },
  timewarp: { name: 'Rewind', tag: 'Send a region back in time', icon: ic('<path d="M11 6.500L4 12l7 5.500zM20 6.500L13 12l7 5.500z"/>'), hints: [{ gesture: 'pinch-drag', text: 'Pinch & paint to rewind' }, { gesture: 'roll', text: 'Roll to scrub time' }] },
  slice: { name: 'X-ray', tag: 'Slice the scene by depth', icon: ic('<path d="M12 3l9 5-9 5-9-5z"/><path d="M3 12.500l9 5 9-5M3 17l9 5 9-5"/>'), hints: [{ gesture: 'palm', text: 'Move your palm through depth' }] },
  weather: { name: 'Weather', tag: 'Summon rain, snow or fog', icon: ic('<path d="M7 15.500a4.500 4.500 0 1 1 1.200-8.800A5.500 5.500 0 0 1 18.800 8 3.800 3.800 0 0 1 18 15.500zM8 18.500l-1 2M12 18.500l-1 2M16 18.500l-1 2"/>'), hints: [{ gesture: 'swipe', text: 'Swipe up to start the storm' }], params: [{ id: 'amount', label: 'Amount', min: 0, max: 100, value: 55 }] },
  neon: { name: 'Neon', tag: 'Spray light onto the walls', icon: ic('<path d="M4 20l4.500-1L19 8.500a2.100 2.100 0 0 0-3-3L5.500 16z"/><path d="M14 7l3 3"/>'), hints: [{ gesture: 'pinch-drag', text: 'Pinch & draw in light' }, { gesture: 'palm', text: 'Open palm to clear' }] },
  portal: { name: 'Portal', tag: 'Open a door to another clip', icon: ic('<ellipse cx="12" cy="12" rx="5" ry="8.500"/><ellipse cx="12" cy="12" rx="1.800" ry="4.200"/>'), hints: [{ gesture: 'two-hand', text: 'Pull both hands apart to open' }] },
  liquify: { name: 'Ripple', tag: 'Touch the water', icon: ic('<path d="M3 9c3-3 6 3 9 0s6 3 9 0M3 15c3-3 6 3 9 0s6 3 9 0"/>'), hints: [{ gesture: 'point', text: 'Poke the picture' }] },
  popout: { name: 'Pop Out', tag: 'Pull it out of the frame', icon: ic('<rect x="5" y="7" width="14" height="12" rx="2.500"/><path d="M12 14V3M8.500 6.500L12 3l3.500 3.500"/>'), hints: [{ gesture: 'pinch-drag', text: 'Pinch & pull toward you' }] },
  lens: { name: 'Lens', tag: 'A magnifier you hold', icon: ic('<circle cx="10.500" cy="10.500" r="6.500"/><path d="M15.500 15.500L21 21"/>'), hints: [{ gesture: 'point', text: 'Point to move the lens' }, { gesture: 'two-hand', text: 'Two hands to resize' }] },
  grade: { name: 'Day / Night', tag: 'Turn the clock', icon: ic('<path d="M20 14.500A8.500 8.500 0 1 1 9.500 4 6.800 6.800 0 0 0 20 14.500z"/>'), hints: [{ gesture: 'roll', text: 'Roll your wrist to turn time' }] },
};

function mockTool(id) {
  const f = FX[id];
  return {
    id, name: f.name, icon: f.icon, tagline: f.tag, hints: f.hints, mock: true,
    create(engine) {
      const params = (f.params || []).map(p => ({ ...p }));
      const pts = []; let down = false, last = null, snap = null, mask = null, mg = null, used = false, px = .5, py = .5, t0 = 0;
      const size = () => (params.find(p => p.id === 'size')?.value ?? 80);
      const hue = { freeze: 200, erase: 30, clone: 280, light: 45, neon: 320, grade: 230, weather: 210 }[id] ?? 260;
      if (id === 'freeze' || id === 'erase' || id === 'timewarp') { mask = document.createElement('canvas'); mask.width = 960; mask.height = 540; mg = mask.getContext('2d'); }
      return {
        params, activate() { t0 = performance.now(); }, deactivate() { down = false; },
        onPointer(ev) {
          px = ev.x; py = ev.y;
          if (ev.type === 'down') { down = true; last = null; used = true; if (mg) { snap = document.createElement('canvas'); snap.width = 960; snap.height = 540; snap.getContext('2d').drawImage(engine.canvas, 0, 0); } }
          if (ev.type === 'up') down = false;
          if (down && (ev.type === 'move' || ev.type === 'down')) {
            const p = { x: ev.x * 960, y: ev.y * 540, t: performance.now() };
            if (mg) { mg.save(); mg.beginPath(); mg.arc(p.x, p.y, size() / 2, 0, 7); mg.clip(); mg.globalAlpha = 1; mg.drawImage(id === 'erase' ? blur(snap) : snap, 0, 0); mg.restore(); }
            else pts.push(p);
            if (pts.length > 400) pts.shift();
          }
          if (!down && ev.type === 'hover' && ['light', 'weather', 'lens', 'parallax', 'liquify', 'grade', 'slice', 'focus'].includes(id)) used = true;
        },
        onGesture(ev) { if (ev.type === 'palm-hold') this.reset(); },
        isActiveLayer() { return used; },
        render2d(g) {
          const now = performance.now();
          if (mask) g.drawImage(mask, 0, 0);
          else if (id === 'light') { const gr = g.createRadialGradient(px * 960, py * 540, 0, px * 960, py * 540, 340); const a = (params[0].value / 100) * .75; gr.addColorStop(0, `rgba(255,214,150,${a})`); gr.addColorStop(1, 'rgba(255,170,80,0)'); g.save(); g.globalCompositeOperation = 'screen'; g.fillStyle = gr; g.fillRect(0, 0, 960, 540); g.fillStyle = 'rgba(0,0,10,.35)'; g.globalCompositeOperation = 'multiply'; g.fillRect(0, 0, 960, 540); g.restore(); }
          else if (id === 'grade') { g.save(); g.globalCompositeOperation = 'multiply'; g.fillStyle = `rgba(${40 + px * 200},${60 + px * 160},${150 + px * 90},1)`; g.fillRect(0, 0, 960, 540); g.restore(); }
          else if (id === 'weather') { g.save(); g.strokeStyle = 'rgba(200,225,255,.55)'; g.lineWidth = 1.2; const n = params[0].value * 3; g.beginPath(); for (let i = 0; i < n; i++) { const x = (i * 97.3 + now * .1 * (1 + i % 3 * .1)) % 1000 - 20, y = (i * 53.7 + now * (.7 + (i % 5) * .15)) % 560; g.moveTo(x, y); g.lineTo(x - 4, y + 16); } g.stroke(); g.fillStyle = 'rgba(40,60,90,.2)'; g.fillRect(0, 0, 960, 540); g.restore(); }
          else if (id === 'lens' || id === 'focus') { const x = px * 960, y = py * 540; g.save(); g.beginPath(); g.arc(x, y, 90, 0, 7); g.clip(); g.drawImage(engine.canvas, x - 45, y - 45, 90, 90, x - 90, y - 90, 180, 180); g.restore(); g.strokeStyle = 'rgba(255,255,255,.6)'; g.lineWidth = 2; g.beginPath(); g.arc(x, y, 90, 0, 7); g.stroke(); }
          else if (id === 'slice') { g.save(); g.globalCompositeOperation = 'saturation'; g.fillStyle = '#888'; g.fillRect(0, 0, 960, 540); g.restore(); }
          else { for (const p of pts) { const age = (now - p.t) / 1000; if (age > 3) continue; g.save(); g.globalAlpha = Math.max(0, 1 - age / 3); g.shadowColor = `hsl(${hue},100%,60%)`; g.shadowBlur = 24; g.fillStyle = `hsl(${hue},100%,${id === 'neon' ? 70 : 60}%)`; g.beginPath(); g.arc(p.x, p.y, id === 'neon' ? 6 : 10 + age * 30, 0, 7); g.fill(); g.restore(); } }
        },
        overlay2d(g) { const x = px * 960, y = py * 540; g.save(); g.strokeStyle = 'rgba(255,255,255,.55)'; g.lineWidth = 1.5; g.beginPath(); g.arc(x, y, (mask ? size() : 40) / 2, 0, 7); g.stroke(); g.restore(); },
        reset() { pts.length = 0; used = false; if (mg) mg.clearRect(0, 0, 960, 540); },
        dispose() {},
      };
    },
  };
}
let bc, bg; function blur(src) { bc ||= Object.assign(document.createElement('canvas'), { width: 960, height: 540 }); bg ||= bc.getContext('2d'); bg.filter = 'blur(18px)'; bg.drawImage(src, 0, 0); bg.filter = 'none'; return bc; }

export const mockTools = Object.keys(FX).map(mockTool);

export async function createMockEngine(canvas, opts = {}) {
  const g = canvas.getContext('2d');
  canvas.width = 960; canvas.height = 540;
  const listeners = {};
  const emit = (n, ...a) => (listeners[n] || []).forEach(f => f(...a));
  const hand = (id) => ({ id, present: false, x: .5, y: .5, pinch: false, pinchStrength: 0, palmOpen: false, fist: false, z: .5, roll: 0, pointing: false, landmarks: [], vx: 0, vy: 0, source: 'hand' });
  const input = { hands: [hand('L'), hand('R')], primary: { x: .5, y: .5, pinch: false, source: 'mouse' }, mode: 'mouse' };
  const video = document.createElement('video'); video.muted = true; video.loop = true; video.playsInline = true; video.crossOrigin = 'anonymous';
  const tools = new Map(); let active = null, clip = null, raf = 0, lastT = 0, frameId = 0;
  const engine = {
    isMock: true, canvas, gl: null, size: { w: 960, h: 540 }, tex: {}, video, input, frameId: 0,
    get time() { return video.currentTime; }, get duration() { return video.duration || 12; },
    get activeTool() { return active ? active.instance : null; }, get activeToolId() { return active?.id || null; },
    on(n, f) { (listeners[n] ||= []).push(f); return () => { listeners[n] = listeners[n].filter(x => x !== f); }; },
    async loadClip(c) { clip = c; video.src = c.src; video.load(); await new Promise((res, rej) => { video.onloadeddata = res; video.onerror = () => rej(new Error('clip failed')); }); try { await video.play(); } catch {} emit('clip', c); },
    addTool(m) { const instance = m.create(engine, () => ({})); tools.set(m.id, { id: m.id, module: m, instance }); return instance; },
    setActiveTool(id) { if (!tools.has(id)) return; active?.instance.deactivate?.(); active = tools.get(id); active.instance.activate?.(); emit('tool', id); },
    resetTool(id) { tools.get(id)?.instance.reset?.(); }, resetAll() { tools.forEach(t => t.instance.reset?.()); emit('reset'); },
    setRate(r) { video.playbackRate = r; }, pause() { video.pause(); }, play() { return video.play(); }, seek(t) { video.currentTime = t; },
    snapshot() { return new Promise(r => canvas.toBlob(r, 'image/png')); },
    captureStream(fps = 30) { return canvas.captureStream(fps); },
    input_start: null,
  };
  // hand tracking is simulated only with ?fakehands=1
  input.start = async ({ onProgress } = {}) => { for (let i = 1; i <= 5; i++) { onProgress?.(i / 5, 'Waking up the hand tracker'); await new Promise(r => setTimeout(r, 160)); } input.mode = 'hands'; return true; };
  const q = new URLSearchParams(location.search); const fake = q.has('fakehands');
  // mouse → pointer events
  let mdown = false;
  const pos = (e) => { const r = canvas.getBoundingClientRect(); return { x: (e.clientX - r.left) / r.width, y: (e.clientY - r.top) / r.height }; };
  const send = (type, e) => { const p = pos(e); input.primary = { ...p, pinch: mdown, source: 'mouse' }; active?.instance.onPointer?.({ type, ...p, z: .5, hand: null, pressure: mdown ? 1 : 0, source: 'mouse' }); };
  canvas.addEventListener('pointerdown', e => { mdown = true; canvas.setPointerCapture?.(e.pointerId); send('down', e); });
  canvas.addEventListener('pointermove', e => send(mdown ? 'move' : 'hover', e));
  canvas.addEventListener('pointerup', e => { mdown = false; send('up', e); });
  canvas.addEventListener('wheel', e => { active?.instance.onGesture?.({ type: 'wheel', delta: e.deltaY }); }, { passive: true });
  let fakeDown = false;
  function simulate(t) {
    const L = input.hands[0], R = input.hands[1]; const s = t / 1000;
    const cyc = (s % 9);
    L.present = cyc > .6; L.x = .5 + Math.cos(s * .8) * .26; L.y = .5 + Math.sin(s * 1.3) * .2; L.vx = -Math.sin(s * .8) * .2; L.vy = 0;
    const pin = cyc > 2 && cyc < 5; L.pinch = pin; L.pinchStrength = pin ? 1 : cyc > 1.5 && cyc < 2 ? (cyc - 1.5) * 2 : 0; L.palmOpen = L.present && !pin; L.roll = Math.sin(s) * .7;
    R.present = cyc > 6.5; R.x = .22 + Math.sin(s * .6) * .06; R.y = .35; R.palmOpen = R.present; R.pinch = false; R.pinchStrength = 0;
    const ev = (type) => active?.instance.onPointer?.({ type, x: L.x, y: L.y, z: .5, hand: L, pressure: 1, source: 'hand' });
    if (L.present) { if (pin && !fakeDown) { fakeDown = true; ev('down'); } else if (pin) ev('move'); else if (fakeDown) { fakeDown = false; ev('up'); } else ev('hover'); }
    input.primary = L.present ? { ...L } : input.primary;
  }
  const bgc = document.createElement('canvas'); void bgc;
  function frame(t) {
    raf = requestAnimationFrame(frame);
    if (fake) simulate(t);
    if (video.readyState >= 2) { g.drawImage(video, 0, 0, 960, 540, 0, 0, 960, 540); if (!video.paused) { frameId++; engine.frameId = frameId; } }
    tools.forEach(t => { if (t.instance.isActiveLayer?.()) t.instance.render2d?.(g); });
    active?.instance.overlay2d?.(g);
    emit('frame', (t - lastT) / 1000); lastT = t;
  }
  raf = requestAnimationFrame(frame);
  engine.dispose = () => cancelAnimationFrame(raf);
  return engine;
}
