// Person segmentation for "Step into the video".
//
//   const seg = await createSegmenter();                 // loads vendored MediaPipe + selfie model
//   const mask = seg.segment(videoEl, performance.now()); // -> stable mask object (see below)
//   comp.render({ ..., camera: videoEl, mask });
//
// The returned mask object is REUSED between calls (no per-frame allocation):
//   { data: Uint8Array, width, height, version, ready }
//   data   = person confidence 0..255, row 0 = top of the camera image, NOT mirrored
//   version increments every time new data is written (the compositor only re-uploads on change)
//   ready  = false until the first successful segmentation
//
// Implementation notes
// - MediaPipe tasks-vision is vendored under site/vendor/mediapipe (pinned 1.2.3, no CDN needed).
// - The camera frame is first drawn into a small canvas (default 320 px wide): the selfie models
//   run at 256x256 / 256x144 anyway, and a small input means the confidence mask MediaPipe hands
//   back is small too, so the GPU->CPU readback and the R8 texture upload are tiny (~60 KB).
//   The compositor then does a joint-bilateral (colour-guided) upsample against the full-res
//   camera, so edges are crisp despite the low-res mask.
// - GPU delegate first, CPU (XNNPACK) fallback.
// - Light temporal smoothing that follows motion (strong where the mask is stable, weak where
//   it changes a lot) removes edge flicker without ghost trails.

const BASE = new URL('../', import.meta.url);                 // -> site/
const VENDOR = new URL('vendor/mediapipe/', BASE).href;
const MODELS = {
  square: new URL('models/selfie_segmenter.tflite', BASE).href,
  landscape: new URL('models/selfie_segmenter_landscape.tflite', BASE).href,
};

/**
 * @param {object} [opts]
 * @param {'auto'|'square'|'landscape'} [opts.model='auto']  auto = landscape model for wide cameras
 * @param {'GPU'|'CPU'} [opts.delegate='GPU']                 falls back to CPU automatically
 * @param {number} [opts.inputWidth=320]                      width the camera is downscaled to
 * @param {number} [opts.smoothing=0.55]                      0 = none, 0.9 = heavy temporal smoothing
 */
export async function createSegmenter(opts = {}) {
  const { model = 'auto', delegate = 'GPU', inputWidth = 320, smoothing = 0.55 } = opts;
  const { FilesetResolver, ImageSegmenter } = await import(VENDOR + 'vision_bundle.mjs');
  const fileset = await FilesetResolver.forVisionTasks(VENDOR + 'wasm');

  const work = document.createElement('canvas');
  const wctx = work.getContext('2d', { alpha: false, desynchronized: true, willReadFrequently: false });

  let seg = null, kind = null, usedDelegate = null;
  async function build(which) {
    const tries = delegate === 'GPU' ? ['GPU', 'CPU'] : ['CPU'];
    let lastErr;
    for (const d of tries) {
      try {
        const s = await ImageSegmenter.createFromOptions(fileset, {
          baseOptions: { modelAssetPath: MODELS[which], delegate: d },
          runningMode: 'VIDEO',
          outputConfidenceMasks: true,
          outputCategoryMask: false,
        });
        if (seg) seg.close();
        seg = s; kind = which; usedDelegate = d;
        return;
      } catch (e) { lastErr = e; console.warn(`[segmentation] ${d} delegate failed`, e); }
    }
    throw lastErr;
  }
  await build(model === 'auto' ? 'landscape' : model);

  const out = { data: new Uint8Array(4), width: 1, height: 1, version: 0, ready: false };
  let lastTs = -1;
  let rebuilding = false;

  function segment(video, timestampMs = performance.now()) {
    const vw = video.videoWidth || video.width, vh = video.videoHeight || video.height;
    if (!seg || !vw || !vh || rebuilding) return out;
    if (video.readyState !== undefined && video.readyState < 2) return out;

    // Pick the model that fits the camera aspect (only once we know it).
    if (model === 'auto') {
      const want = vw / vh > 1.2 ? 'landscape' : 'square';
      if (want !== kind) {
        rebuilding = true;
        build(want).finally(() => { rebuilding = false; });
        return out;
      }
    }

    const w = Math.min(inputWidth, vw), h = Math.max(1, Math.round(w * vh / vw));
    if (work.width !== w || work.height !== h) { work.width = w; work.height = h; }
    wctx.drawImage(video, 0, 0, w, h);

    // MediaPipe requires strictly increasing timestamps.
    let ts = Math.round(timestampMs);
    if (ts <= lastTs) ts = lastTs + 1;
    lastTs = ts;

    seg.segmentForVideo(work, ts, (result) => {
      const m = result.confidenceMasks && result.confidenceMasks[0];
      if (!m) return;
      const f = m.getAsFloat32Array();
      const n = m.width * m.height;
      if (out.data.length !== n) {
        out.data = new Uint8Array(n);
        out.width = m.width; out.height = m.height; out.ready = false;
      }
      const d = out.data;
      if (!out.ready || smoothing <= 0) {
        for (let i = 0; i < n; i++) d[i] = f[i] * 255 + 0.5;
      } else {
        // Motion-adaptive EMA: keep `smoothing` of the old value when the change is small,
        // follow the new value almost fully when it changes by a lot (fast movement).
        for (let i = 0; i < n; i++) {
          const nv = f[i] * 255, ov = d[i];
          const diff = nv > ov ? nv - ov : ov - nv;
          const k = smoothing * Math.max(0, 1 - diff / 96);
          d[i] = ov * k + nv * (1 - k) + 0.5;
        }
      }
      out.ready = true;
      out.version++;
    });
    return out;
  }

  return {
    segment,
    get delegate() { return usedDelegate; },
    get model() { return kind; },
    mask: out,
    close() { if (seg) seg.close(); seg = null; },
  };
}
