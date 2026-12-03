// Person segmentation for live camera mode (MediaPipe selfie segmenter, vendored).
//
//   const seg = await createSegmenter();
//   seg.segment(sourceCanvasOrVideo, tsMs)  -> seg.mask {data:Uint8Array, width, height, version, ready}
//
// The caller hands in a small canvas that is ALREADY cropped/mirrored into engine space (top row = top),
// so the returned mask is in engine video space. data = person confidence 0..255.
// A light motion-adaptive EMA removes edge flicker without ghost trails.

const BASE = new URL('../../', import.meta.url);                 // -> site/
const VENDOR = new URL('vendor/mediapipe/', BASE).href;
const MODELS = {
  landscape: new URL('models/selfie_segmenter_landscape.tflite', BASE).href,
  square: new URL('models/selfie_segmenter.tflite', BASE).href,
};

export async function createSegmenter(opts = {}) {
  const { model = 'landscape', delegate = 'GPU', smoothing = 0.5, vision: visionIn, fileset: filesetIn } = opts;
  const vision = visionIn || await import(VENDOR + 'vision_bundle.mjs');
  const fileset = filesetIn || await vision.FilesetResolver.forVisionTasks(VENDOR + 'wasm');
  let seg = null, used = null, lastErr = null;
  for (const d of delegate === 'GPU' ? ['GPU', 'CPU'] : ['CPU']) {
    try {
      seg = await vision.ImageSegmenter.createFromOptions(fileset, {
        baseOptions: { modelAssetPath: MODELS[model] || MODELS.landscape, delegate: d },
        runningMode: 'VIDEO', outputConfidenceMasks: true, outputCategoryMask: false,
      });
      used = d; break;
    } catch (e) { lastErr = e; console.warn(`[segment] ${d} delegate failed`, e); }
  }
  if (!seg) throw lastErr || new Error('segmenter unavailable');

  const mask = { data: new Uint8Array(1), width: 1, height: 1, version: 0, ready: false };
  let lastTs = -1, busy = false, failed = 0;

  function segment(src, tsMs = performance.now()) {
    if (!seg || busy) return mask;
    let ts = Math.round(tsMs);
    if (ts <= lastTs) ts = lastTs + 1;
    lastTs = ts;
    busy = true;
    try {
      seg.segmentForVideo(src, ts, (result) => {
        const m = result.confidenceMasks && result.confidenceMasks[0];
        if (!m) return;
        const f = m.getAsFloat32Array();
        const n = m.width * m.height;
        if (mask.data.length !== n) { mask.data = new Uint8Array(n); mask.width = m.width; mask.height = m.height; mask.ready = false; }
        const d = mask.data;
        if (!mask.ready || smoothing <= 0) for (let i = 0; i < n; i++) d[i] = f[i] * 255 + 0.5;
        else {
          for (let i = 0; i < n; i++) {
            const nv = f[i] * 255, ov = d[i];
            const diff = nv > ov ? nv - ov : ov - nv;
            const k = smoothing * Math.max(0, 1 - diff / 96);
            d[i] = ov * k + nv * (1 - k) + 0.5;
          }
        }
        mask.ready = true; mask.version++;
      });
      failed = 0;
    } catch (e) {
      if (++failed === 1) console.warn('[segment] segmentation failed', e);
    } finally { busy = false; }
    return mask;
  }

  return {
    segment, mask,
    get delegate() { return used; },
    close() { try { seg?.close(); } catch {} seg = null; },
  };
}

export default createSegmenter;
