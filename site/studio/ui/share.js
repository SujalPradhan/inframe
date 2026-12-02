// Share polish: watermarked snapshots + recordings, a result sheet with preview / Download / Share,
// and a clickable thumbnail toast for snapshots. Only exports are watermarked; the live view is untouched.
import { h } from './kit.js';

function watermark(g, w, hgt) {
  const s = Math.max(10, Math.round(w / 64)), pad = Math.round(s * 1.1);
  g.save(); g.font = `600 ${s}px Inter, system-ui, sans-serif`; g.textBaseline = 'middle'; g.textAlign = 'right';
  const txt = 'Made with Inframe', tw = g.measureText(txt).width, cy = hgt - pad - s * 0.5, x = w - pad;
  g.shadowColor = 'rgba(0,0,0,.45)'; g.shadowBlur = s * 0.6; g.fillStyle = 'rgba(255,255,255,.78)'; g.fillText(txt, x, cy);
  g.shadowBlur = 0; const gr = g.createLinearGradient(x - tw - s * 1.6, 0, x - tw - s * 0.4, 0); gr.addColorStop(0, '#8b8dff'); gr.addColorStop(1, '#ff8ad8');
  g.fillStyle = gr; g.beginPath(); g.arc(x - tw - s * 0.95, cy, s * 0.32, 0, Math.PI * 2); g.fill(); g.restore();
}

export function createShare({ engine, toast, stamp, flash }) {
  const toBlob = (c, type = 'image/png') => new Promise((res, rej) => c.toBlob(b => b ? res(b) : rej(new Error('toBlob failed')), type));
  const download = (blob, name) => { const a = h('a', { href: URL.createObjectURL(blob), download: name }); document.body.append(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 4000); };

  // ───────── snapshot
  async function snapshot() {
    const raw = await engine.snapshot();
    const bmp = await createImageBitmap(raw);
    const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height;
    const g = c.getContext('2d'); g.drawImage(bmp, 0, 0); watermark(g, c.width, c.height); bmp.close?.();
    const blob = await toBlob(c); const url = URL.createObjectURL(blob); const name = `inframe-${stamp()}.png`;
    flash?.();
    const el = h('button', { type: 'button', class: 'toast snaptoast', 'aria-label': 'Download snapshot', onclick: () => { download(blob, name); el.classList.add('out'); setTimeout(() => el.remove(), 350); } },
      h('img', { src: url, alt: '' }), h('span', { class: 'tt' }, h('b', {}, 'Snapshot ready'), h('small', {}, 'Click to download')));
    const box = document.getElementById('toasts'); box.append(el); el.style.pointerEvents = 'auto';
    while (box.children.length > 3) box.firstChild.remove();
    setTimeout(() => { el.classList.add('out'); setTimeout(() => { el.remove(); URL.revokeObjectURL(url); }, 350); }, 6000);
    return blob;
  }

  // ───────── recording (a 2D canvas that mirrors the engine canvas every frame + watermark)
  let rec = null;
  function start({ onStop } = {}) {
    if (rec) return;
    const src = engine.canvas; const c = document.createElement('canvas'); c.width = src.width || 960; c.height = src.height || 540;
    const g = c.getContext('2d'); const copy = () => { if (c.width !== src.width && src.width) { c.width = src.width; c.height = src.height; } g.drawImage(src, 0, 0, c.width, c.height); watermark(g, c.width, c.height); };
    copy();
    const stream = c.captureStream(30); const types = ['video/webm;codecs=vp9', 'video/webm;codecs=vp8', 'video/webm'];
    const mimeType = types.find(t => window.MediaRecorder?.isTypeSupported?.(t));
    const mr = new MediaRecorder(stream, mimeType ? { mimeType, videoBitsPerSecond: 8e6 } : undefined); const chunks = [];
    // 'frame' fires at the end of the engine's render task, while the drawing buffer is still valid
    const off = engine.on?.('frame', copy); let raf = 0; if (!off) { const loop = () => { copy(); raf = requestAnimationFrame(loop); }; loop(); }
    mr.ondataavailable = e => e.data?.size && chunks.push(e.data);
    mr.onstop = () => { off?.(); cancelAnimationFrame(raf); rec = null; stream.getTracks().forEach(t => t.stop()); onStop?.(); if (chunks.length) sheet(new Blob(chunks, { type: 'video/webm' })); };
    mr.start(250); rec = mr;
  }
  const stop = () => rec?.stop();

  // ───────── result sheet
  let sheetEl = null, closeSheet = () => {};
  function sheet(blob) {
    closeSheet(); const url = URL.createObjectURL(blob); const name = `inframe-${stamp()}.webm`;
    const file = new File([blob], name, { type: 'video/webm' });
    const canShare = !!(navigator.canShare && navigator.share && navigator.canShare({ files: [file] }));
    const vid = h('video', { src: url, controls: '', autoplay: '', loop: '', muted: '', playsinline: '' }); vid.muted = true;
    const mb = (blob.size / 1048576).toFixed(1);
    const el = sheetEl = h('div', { class: 'sheet', id: 'resultSheet', role: 'dialog', 'aria-label': 'Your recording' },
      h('div', { class: 'sheet-card glass' },
        h('div', { class: 'sheet-head' }, h('b', {}, 'Your recording'), h('span', {}, `WebM · ${mb} MB`),
          h('button', { type: 'button', class: 'sheet-x', 'aria-label': 'Close', onclick: () => closeSheet() }, '×')),
        h('div', { class: 'sheet-vid' }, vid),
        h('div', { class: 'sheet-actions' },
          canShare ? h('button', { type: 'button', class: 'sbtn ghost', id: 'sheetShare', onclick: () => navigator.share({ files: [file], title: 'Made with Inframe' }).catch(() => {}) }, 'Share') : null,
          h('button', { type: 'button', class: 'sbtn primary', id: 'sheetDl', onclick: () => download(blob, name) }, 'Download'))));
    el.addEventListener('pointerdown', e => { if (e.target === el) closeSheet(); });
    const onKey = e => { if (e.key === 'Escape') { e.stopPropagation(); closeSheet(); } };
    addEventListener('keydown', onKey, true);
    closeSheet = () => { removeEventListener('keydown', onKey, true); el.classList.add('out'); setTimeout(() => { el.remove(); URL.revokeObjectURL(url); }, 280); if (sheetEl === el) sheetEl = null; closeSheet = () => {}; };
    document.getElementById('stage').append(el); vid.play?.().catch(() => {});
  }

  return { snapshot, start, stop, get recording() { return !!rec; }, sheet, download };
}
