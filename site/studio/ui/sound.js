// Tiny synthesized UI sound layer (WebAudio, no files). Infers everything from engine events:
// 'tool' (tick), 'input' down/up (press/lift + per-tool signature), 'gesture' (palm-hold whoosh), 'reset'.
// The AudioContext is only created after the first user gesture (autoplay policy). Volume is kept low and
// every sound is rate-limited. Mute state persists in localStorage ('inframe.muted').
import { store } from './kit.js';

export function createSound(engine) {
  let ctx = null, master = null, muted = !!store.get('muted', false), unlocked = false, seenTool = false;
  const stats = { nodes: 0, sounds: 0, byName: {} };
  const last = {}; const listeners = new Set();
  const gate = (k, ms) => { const t = performance.now(); if (t - (last[k] || -1e9) < ms) return false; last[k] = t; return true; };

  function ensure() {
    if (!unlocked) return null;
    if (!ctx) {
      const AC = window.AudioContext || window.webkitAudioContext; if (!AC) return null;
      try {
        ctx = new AC();
        const comp = ctx.createDynamicsCompressor(); comp.threshold.value = -22; comp.ratio.value = 4;
        master = ctx.createGain(); master.gain.value = muted ? 0 : 0.5; master.connect(comp); comp.connect(ctx.destination);
        stats.nodes += 2;
      } catch { ctx = null; return null; }
    }
    if (ctx.state === 'suspended') ctx.resume().catch(() => {});
    return ctx;
  }
  const node = (n) => { stats.nodes++; return n; };
  let noiseBuf = null;
  function noise() {
    if (!noiseBuf) { noiseBuf = ctx.createBuffer(1, ctx.sampleRate * 2, ctx.sampleRate); const d = noiseBuf.getChannelData(0); for (let i = 0; i < d.length; i++) d[i] = Math.random() * 2 - 1; }
    const s = node(ctx.createBufferSource()); s.buffer = noiseBuf; s.loop = true; return s;
  }
  const fall = (g, t, peak, a, d) => { g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(Math.max(peak, 0.0002), t + a); g.gain.exponentialRampToValueAtTime(0.0001, t + a + d); };
  // a sine/triangle blip with optional pitch glide
  function tone(f, dur, { type = 'sine', gain = 0.1, attack = 0.004, delay = 0, to = null, out = null } = {}) {
    const t = ctx.currentTime + delay; const o = node(ctx.createOscillator()), g = node(ctx.createGain());
    o.type = type; o.frequency.setValueAtTime(f, t); if (to) o.frequency.exponentialRampToValueAtTime(to, t + dur);
    fall(g, t, gain, attack, dur); o.connect(g); g.connect(out || master); o.start(t); o.stop(t + attack + dur + 0.05);
  }
  // filtered noise burst with a cutoff sweep
  function hiss(dur, { f0 = 2000, f1 = f0, q = 0.7, type = 'bandpass', gain = 0.08, attack = 0.01, delay = 0, shape = null } = {}) {
    const t = ctx.currentTime + delay; const s = noise(), fl = node(ctx.createBiquadFilter()), g = node(ctx.createGain());
    fl.type = type; fl.Q.value = q; fl.frequency.setValueAtTime(f0, t); fl.frequency.exponentialRampToValueAtTime(f1, t + dur);
    if (shape === 'swell') { g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(gain, t + dur * 0.8); g.gain.exponentialRampToValueAtTime(0.0001, t + dur); }
    else fall(g, t, gain, attack, dur);
    s.connect(fl); fl.connect(g); g.connect(master); s.start(t, Math.random()); s.stop(t + dur + attack + 0.05);
  }

  const SOUNDS = {
    tick() { tone(1900, 0.05, { type: 'triangle', gain: 0.05 }); tone(1100, 0.07, { gain: 0.04, delay: 0.004 }); },
    press(z = 0.5) { tone(300 + z * 160, 0.09, { type: 'triangle', gain: 0.07, to: 220 + z * 100 }); hiss(0.03, { f0: 3500, gain: 0.02 }); },
    lift(z = 0.5) { tone(520 + z * 200, 0.08, { type: 'sine', gain: 0.045, to: 760 + z * 200 }); },
    whoosh() { hiss(0.55, { f0: 400, f1: 3200, q: 0.9, gain: 0.1, shape: 'swell' }); tone(180, 0.5, { gain: 0.03, to: 90 }); },
    softpop() { tone(420, 0.1, { gain: 0.05, to: 300 }); },
    // per-tool signatures
    freeze() { [2637, 3136, 3951, 4699].forEach((f, i) => tone(f, 0.55 - i * 0.06, { gain: 0.022, attack: 0.01, delay: i * 0.045 })); hiss(0.25, { f0: 7000, type: 'highpass', gain: 0.012 }); },
    vanish() { hiss(0.5, { f0: 3800, f1: 600, q: 1.2, gain: 0.06, attack: 0.04 }); tone(700, 0.4, { gain: 0.02, to: 260 }); },
    neonOn() { tone(55, 0.5, { type: 'sawtooth', gain: 0.03 }); tone(110, 0.45, { type: 'square', gain: 0.012 }); hiss(0.18, { f0: 5000, f1: 2500, q: 2, gain: 0.05 }); },
    portal() { hiss(0.9, { f0: 120, f1: 900, q: 1.5, type: 'lowpass', gain: 0.12, shape: 'swell' }); tone(70, 0.9, { gain: 0.07, to: 160, attack: 0.3 }); },
    tink() { tone(1760, 0.5, { gain: 0.06 }); tone(2637, 0.35, { gain: 0.025, delay: 0.002 }); tone(880, 0.6, { gain: 0.03, delay: 0.01 }); },
    drip() { tone(1250, 0.12, { gain: 0.08, to: 480 }); tone(2400, 0.04, { gain: 0.02 }); },
    rewind() { hiss(0.45, { f0: 5200, f1: 700, q: 0.8, gain: 0.07, attack: 0.02 }); tone(900, 0.45, { type: 'sawtooth', gain: 0.012, to: 180 }); },
  };
  function play(name, ...a) {
    if (muted || !ensure() || !SOUNDS[name]) return;
    stats.sounds++; stats.byName[name] = (stats.byName[name] || 0) + 1;
    try { SOUNDS[name](...a); } catch (e) { console.warn('[sound]', e); }
  }

  // continuous beds: neon hum while painting, rain hiss while weather is active
  const beds = {};
  function bed(name, on, make) {
    if (!ctx) return; const b = beds[name];
    if (on && !muted) {
      if (b) return; const g = node(ctx.createGain()); g.gain.setValueAtTime(0.0001, ctx.currentTime); g.connect(master);
      const parts = make(g); beds[name] = { g, parts };
      g.gain.exponentialRampToValueAtTime(parts.level, ctx.currentTime + 0.4);
    } else if (b) {
      b.g.gain.cancelScheduledValues(ctx.currentTime); b.g.gain.setTargetAtTime(0.0001, ctx.currentTime, 0.12);
      const stop = b.parts.stop; setTimeout(() => { try { stop(); b.g.disconnect(); } catch {} }, 700); delete beds[name];
    }
  }
  const rainBed = (g) => { const s = noise(), f = node(ctx.createBiquadFilter()); f.type = 'bandpass'; f.frequency.value = 5200; f.Q.value = 0.4; s.connect(f); f.connect(g); s.start(); return { level: 0.04, stop: () => s.stop() }; };
  const humBed = (g) => { const o = node(ctx.createOscillator()), o2 = node(ctx.createOscillator()), lg = node(ctx.createGain()); o.type = 'sawtooth'; o.frequency.value = 60; o2.type = 'square'; o2.frequency.value = 120.7; lg.gain.value = 0.35; o.connect(g); o2.connect(lg); lg.connect(g); o.start(); o2.start(); return { level: 0.016, stop: () => { o.stop(); o2.stop(); } }; };

  const tid = () => engine.activeToolId || null;
  function onInput(e) {
    if (!e) return; const id = tid();
    if (e.type === 'down') {
      if (gate('down', 70)) play('press', e.z ?? 0.5);
      if (id === 'freeze' && gate('sig', 250)) play('freeze');
      else if (id === 'erase' && gate('sig', 250)) play('vanish');
      else if (id === 'neon') { bed('hum', true, humBed); if (gate('sig', 250)) play('neonOn'); }
      else if (id === 'portal' && gate('sig', 600)) play('portal');
      else if (id === 'liquify' && gate('sig', 120)) play('drip');
      else if (id === 'timewarp' && gate('sig', 400)) play('rewind');
    } else if (e.type === 'up') {
      bed('hum', false);
      if (!e.cancelled && gate('up', 70)) play('lift', e.z ?? 0.5);
      if (id === 'light' && !e.cancelled && gate('sig', 200)) play('tink');
    }
  }
  const offs = [];
  const on = (n, f) => { const o = engine.on?.(n, f); if (o) offs.push(o); };
  on('tool', (e) => { const id = typeof e === 'string' ? e : e?.id; if (!seenTool) { seenTool = true; return; } if (id && gate('tick', 60)) play('tick'); });
  on('input', onInput);
  on('gesture', (e) => {
    if (!e) return;
    if (e.type === 'palm-hold' && gate('whoosh', 700)) play('whoosh');
    else if (e.type === 'fist-hold' && gate('pop', 400)) play('softpop');
    else if (e.type === 'swipe' && gate('swipe', 300)) play('tick');
  });
  on('reset', (e) => { if (e?.id == null && gate('whoosh', 700)) play('whoosh'); });
  // weather bed (rain hiss) while the weather layer is up
  const poll = setInterval(() => {
    let w = false; try { w = !muted && !!ctx && !!engine.getTool?.('weather')?.instance?.isActiveLayer?.(); } catch {}
    bed('rain', w, rainBed);
  }, 300);

  // unlock on the first real user gesture
  function unlock() { if (unlocked) return; unlocked = true; ensure(); for (const t of ['pointerdown', 'keydown', 'touchstart']) removeEventListener(t, gestureL, true); }
  const gestureL = (e) => { if (e.isTrusted) unlock(); };
  for (const t of ['pointerdown', 'keydown', 'touchstart']) addEventListener(t, gestureL, { capture: true, passive: true });

  function setMuted(v) {
    muted = !!v; store.set('muted', muted);
    if (master) master.gain.setTargetAtTime(muted ? 0 : 0.5, ctx.currentTime, 0.03);
    if (muted) { bed('hum', false); bed('rain', false); } else if (unlocked) { ensure(); setTimeout(() => play('tick'), 30); }
    listeners.forEach(f => f(muted));
  }
  return {
    get muted() { return muted; }, setMuted, toggle() { setMuted(!muted); return muted; }, play, stats,
    onChange(f) { listeners.add(f); }, destroy() { clearInterval(poll); offs.forEach(o => o()); },
  };
}
