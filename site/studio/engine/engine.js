// Inframe Studio engine: WebGL2 video → textures → tool pass chain → canvas.
// See docs/STUDIO.md for the contract. No dependencies besides gl.js / input.js.
import {
  createProgram, setUniforms, createTarget, applyBlend, textureFromImage,
  createTextureArray, loadImage, mat3, canRenderHalfFloat,
} from './gl.js';
import { createInput } from './input.js';
import { createSegmenter } from './segment.js';

const W = 960, H = 540;

// ---------------------------------------------------------------- internal shaders
const SPLIT_FS = `
uniform sampler2D uStacked;
uniform float uHalfTexel;   // 0.5 / stacked height, keeps the halves from bleeding
uniform int uMode;          // 0 = rgb (top half), 1 = depth (bottom half)
void main() {
  float v = 1.0 - vUv.y;                       // video rows top -> bottom
  if (uMode == 0) {
    vec2 uv = vec2(vUv.x, clamp(v * 0.5, uHalfTexel, 0.5 - uHalfTexel));
    outColor = vec4(texture(uStacked, uv).rgb, 1.0);
  } else {
    vec2 uv = vec2(vUv.x, clamp(0.5 + v * 0.5, 0.5 + uHalfTexel, 1.0 - uHalfTexel));
    vec3 d = texture(uStacked, uv).rgb;
    outColor = vec4(vec3(dot(d, vec3(0.3333))), 1.0);
  }
}`;

const COPY_FS = `
uniform sampler2D uSrc;
void main() { outColor = texture(uSrc, vUv); }`;

// Clean plate from key plates: warp the two neighbouring keys into the current frame and blend.
const PLATE_KEYS_FS = `
#include common
uniform highp sampler2DArray uKeys;
uniform mat3 uM0, uM1;      // current-frame GL uv -> key GL uv
uniform float uL0, uL1, uMix;
uniform sampler2D uFrame;
void main() {
  vec2 a = xform(uM0, vUv), b = xform(uM1, vUv);
  float va = inside01(a), vb = inside01(b);
  vec3 ca = texture(uKeys, vec3(a, uL0)).rgb, cb = texture(uKeys, vec3(b, uL1)).rgb;
  float wa = va * (1.0 - uMix), wb = vb * uMix;
  if (wa + wb < 1e-3) { wa = va; wb = vb; }
  vec3 c = (wa + wb) > 1e-3 ? (ca * wa + cb * wb) / (wa + wb) : texture(uFrame, vUv).rgb;
  outColor = vec4(c, 1.0);
}`;

// Running clean-plate estimate when no plate asset exists: approximate per-pixel temporal median
// (move the estimate a small step toward the frame), faster where the estimate is still empty.
const PLATE_RUNNING_FS = `
uniform sampler2D uPrev;
uniform sampler2D uFrame;
uniform float uStep, uFirst;
void main() {
  vec4 p = texture(uPrev, vUv);
  vec3 f = texture(uFrame, vUv).rgb;
  if (uFirst > 0.5) { outColor = vec4(f, 1.0); return; }
  vec3 d = f - p.rgb;
  vec3 s = sign(d) * min(abs(d), vec3(uStep));
  outColor = vec4(p.rgb + s, 1.0);
}`;

// ---- live camera mode
// camera -> engine frame: cover-crop to 16:9 and (optionally) mirror into selfie space
const CAM_FS = `
uniform sampler2D uCam;
uniform vec4 uCrop;      // x0, y0, w, h of the visible part, camera top-left uv
uniform float uMirror;
void main() {
  float x = uMirror > 0.5 ? 1.0 - vUv.x : vUv.x;
  vec2 c = uCrop.xy + vec2(x, 1.0 - vUv.y) * uCrop.zw;
  outColor = vec4(texture(uCam, c).rgb, 1.0);
}`;

// low-res person confidence -> full-res mask, colour-guided (joint bilateral) so edges follow the image
const PERSON_FS = `
uniform sampler2D uMask;     // R8, row 0 = top, engine space
uniform sampler2D uFrame;
uniform vec2 uMaskTexel;
uniform float uReady;
void main() {
  if (uReady < 0.5) { outColor = vec4(0.0); return; }
  vec2 mu = vec2(vUv.x, 1.0 - vUv.y);
  vec3 c0 = texture(uFrame, vUv).rgb;
  float acc = 0.0, ws = 0.0;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    vec2 o = vec2(float(i), float(j)) * uMaskTexel;
    float m = texture(uMask, mu + o).r;
    vec3 c = texture(uFrame, vUv + vec2(o.x, -o.y)).rgb;
    vec3 dc = c - c0;
    float w = exp(-dot(dc, dc) * 30.0) / (1.0 + float(i * i + j * j));
    acc += m * w; ws += w;
  }
  float m = smoothstep(0.28, 0.72, acc / max(ws, 1e-4));
  outColor = vec4(m, 0.0, 0.0, 1.0);
}`;

// 2-layer stand-in depth: the room far (floor a little nearer toward the bottom), the person near
const DEPTH_LIVE_FS = `
uniform sampler2D uPerson;
void main() {
  float p = texture(uPerson, vUv).r;
  float room = 0.08 + 0.30 * pow(1.0 - vUv.y, 2.0);
  float body = 0.80 + 0.08 * (1.0 - abs(vUv.x - 0.5) * 2.0);
  outColor = vec4(vec3(mix(room, body, p)), 1.0);
}`;

// live background plate: wherever nobody is in the way, follow the camera; alpha = coverage
// (1 = this pixel of the room has been seen without a person in front of it)
const PLATE_LIVE_FS = `
uniform sampler2D uPrev, uFrame, uPerson, uHands;
uniform vec2 uTexel;
uniform float uFirst;
void main() {
  float p = texture(uPerson, vUv).r;
  for (int k = 0; k < 8; k++) {           // dilate: never learn the halo around the person
    float a = float(k) * 0.785398;
    vec2 d = vec2(cos(a), sin(a)) * uTexel;
    p = max(p, texture(uPerson, vUv + d * 12.0).r);
    p = max(p, texture(uPerson, vUv + d * 26.0).r * 0.8);
  }
  p = max(p, texture(uHands, vUv).r);
  float bg = 1.0 - smoothstep(0.04, 0.3, p);
  vec3 f = texture(uFrame, vUv).rgb;
  vec4 prev = texture(uPrev, vUv);
  if (uFirst > 0.5) { outColor = vec4(f, bg); return; }
  float k = bg * mix(1.0, 0.1, step(0.5, prev.a));   // unseen: take it now; seen: ease (exposure drift)
  outColor = vec4(mix(prev.rgb, f, k), max(prev.a, bg));
}`;

// hand mask from landmarks (capsules along the bones), video px space
const HANDS_FS = `
uniform vec2 uPts[42];
uniform float uOn[2];
uniform float uRad[2];
const int BONES[46] = int[46](0,1, 1,2, 2,3, 3,4, 0,5, 5,6, 6,7, 7,8, 9,10, 10,11, 11,12, 13,14, 14,15, 15,16,
  0,17, 17,18, 18,19, 19,20, 5,9, 9,13, 13,17, 0,9, 0,13);
float sdSeg(vec2 p, vec2 a, vec2 b) { vec2 pa = p - a, ba = b - a; float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-6), 0.0, 1.0); return length(pa - ba * h); }
void main() {
  vec2 q = vec2(vUv.x, 1.0 - vUv.y) * vec2(960.0, 540.0);
  float m = 0.0;
  for (int h = 0; h < 2; h++) {
    if (uOn[h] < 0.5) continue;
    float d = 1e9;
    for (int b = 0; b < 23; b++) d = min(d, sdSeg(q, uPts[h * 21 + BONES[b * 2]], uPts[h * 21 + BONES[b * 2 + 1]]));
    m = max(m, 1.0 - smoothstep(uRad[h] * 0.55, uRad[h], d));
  }
  outColor = vec4(m, 0.0, 0.0, 1.0);
}`;

// plate coverage summary (16x9), read back a couple of times per second
const COVER_FS = `
uniform sampler2D uPlate;
void main() {
  vec2 cell = vec2(1.0 / 16.0, 1.0 / 9.0), o = floor(vUv / cell) * cell;
  float s = 0.0;
  for (int j = 0; j < 4; j++) for (int i = 0; i < 4; i++) s += texture(uPlate, o + (vec2(i, j) + 0.5) / 4.0 * cell).a;
  outColor = vec4(s / 16.0, 0.0, 0.0, 1.0);
}`;

const PRESENT_FS = `
uniform sampler2D uSrc;
void main() { outColor = vec4(texture(uSrc, vUv).rgb, 1.0); }`;

// ---------------------------------------------------------------- helpers
function makeEmitter() {
  const map = new Map();
  return {
    on(name, fn) {
      if (!map.has(name)) map.set(name, new Set());
      map.get(name).add(fn);
      return () => map.get(name)?.delete(fn);
    },
    off(name, fn) { map.get(name)?.delete(fn); },
    emit(name, payload) {
      const set = map.get(name);
      if (!set) return;
      for (const fn of [...set]) {
        try { fn(payload); } catch (e) { console.error(`[engine] '${name}' listener failed`, e); }
      }
    },
  };
}

const FLIP = new Float32Array([1, 0, 0, 0, -1, 0, 0, 1, 1]); // GL uv <-> top-left uv (self-inverse)

/**
 * createEngine(canvas, opts)
 * opts: historyFrames=96, historyWidth=480, fit='contain'|'cover', hands=false (start the camera now),
 *       mouse=true (bind pointer events on the canvas), maxDpr=2, background=[r,g,b],
 *       chainOrder=[ids] (pass-chain order; default = add order), quality='auto'|'high'|'low'
 */
export async function createEngine(canvas, opts = {}) {
  const o = {
    historyFrames: 96, historyWidth: 480, fit: 'contain', hands: false, mouse: true, maxDpr: 2,
    background: [0, 0, 0], chainOrder: null, quality: 'auto', fixedBuffer: false, ...opts,
  };
  const gl = canvas.getContext('webgl2', {
    alpha: false, antialias: false, depth: false, stencil: false, premultipliedAlpha: false,
    preserveDrawingBuffer: false, powerPreference: 'high-performance',
  });
  if (!gl) throw new Error('WebGL2 is not available in this browser');
  const halfFloat = canRenderHalfFloat(gl);
  gl.getExtension('OES_texture_float_linear');
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.disable(gl.DEPTH_TEST);

  const ev = makeEmitter();
  const progCache = new Map();
  function program(fragSrc) {
    let p = progCache.get(fragSrc);
    if (!p) { p = createProgram(gl, fragSrc); progCache.set(fragSrc, p); }
    return p;
  }

  // ---- textures & targets
  const stackedTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, stackedTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));

  const frameT = createTarget(gl, W, H, { format: 'rgba8' });
  const depthT = createTarget(gl, W, H, { format: 'r8' });
  let plateA = createTarget(gl, W, H, { format: halfFloat ? 'rgba16f' : 'rgba8' });
  let plateB = createTarget(gl, W, H, { format: halfFloat ? 'rgba16f' : 'rgba8' });
  const chain = [createTarget(gl, W, H), createTarget(gl, W, H)];
  const histW = Math.max(16, Math.round(o.historyWidth));
  const histH = Math.max(9, Math.round(histW * H / W));
  const histN = Math.max(2, Math.round(o.historyFrames));
  const history = createTextureArray(gl, histW, histH, histN);
  const histFbo = gl.createFramebuffer();
  let histHead = histN - 1, histCount = 0;

  // ---- live camera state (source 'camera')
  const personT = createTarget(gl, W, H, { format: 'r8' });
  const handsT = createTarget(gl, W / 2, H / 2, { format: 'r8' });
  const coverT = createTarget(gl, 16, 9, { format: 'rgba8' });
  const maskTex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, maskTex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array([0]));
  const cam = {
    stream: null, ownsStream: false, mirror: true, crop: [0, 0, 1, 1], seg: null, segP: null,
    segCanvas: null, segCtx: null, maskVersion: -1, maskW: 1, maskH: 1, lastSegT: 0, segHz: 30,
    coverage: 0, lastCoverT: 0, handPts: new Float32Array(84), handsOn: false,
  };
  let source = 'clip';
  // clean output stream (no overlays) for virtual cameras
  const out = { canvas: null, ctx: null, stream: null, mirrored: false };

  // ---- plate state
  const plate = {
    mode: 'none',          // 'keys' | 'static' | 'running' | 'none'
    keys: null,            // {tex, layers, keyFrames[], meta}
    staticTex: null,
    runningFirst: true,
    tex: plateA.tex,
  };

  // ---- motion (camera tracking from plates.json)
  const motion = {
    available: false, fps: 25, frames: 0, mats: null, // mats[i]: frame-i top-left uv -> reference uv (mat3)
    frameIndex: 0,
    /** mat3 (GL uv, column-major) mapping a GL uv in frame `from` to the matching GL uv in frame `to`. */
    matrix(from, to) {
      if (!this.available) return mat3.identity();
      const a = this.mats[clampFrame(from)], b = this.mats[clampFrame(to)];
      const m = mat3.mul(mat3.invertAffine(b), a);
      return mat3.mul(FLIP, mat3.mul(m, FLIP));
    },
    /** Map a video-space point (0..1, top-left) from frame `from` into frame `to`. */
    mapPoint(x, y, from, to) {
      if (!this.available) return [x, y];
      const a = this.mats[clampFrame(from)], b = this.mats[clampFrame(to)];
      const [rx, ry] = mat3.apply(a, x, y);
      return mat3.apply(mat3.invertAffine(b), rx, ry);
    },
    /** Uniform scale of frame `from` relative to frame `to` (for brush radii). */
    scale(from, to) {
      if (!this.available) return 1;
      const m = mat3.mul(mat3.invertAffine(this.mats[clampFrame(to)]), this.mats[clampFrame(from)]);
      return Math.sqrt(Math.abs(m[0] * m[4] - m[3] * m[1]));
    },
  };
  function clampFrame(i) { return Math.max(0, Math.min(motion.frames - 1, Math.round(i))); }

  // ---- video
  const video = document.createElement('video');
  video.muted = true; video.loop = true; video.playsInline = true; video.crossOrigin = 'anonymous';
  video.preload = 'auto';
  video.setAttribute('playsinline', '');
  let newFrame = false, mediaTime = 0, rvfcHandle = 0, lastVideoTime = -1;
  const hasRVFC = 'requestVideoFrameCallback' in HTMLVideoElement.prototype;
  function onVideoFrame(now, meta) {
    newFrame = true; mediaTime = meta.mediaTime;
    rvfcHandle = video.requestVideoFrameCallback(onVideoFrame);
  }

  // ---- quality: 'high' | 'low'. 'auto' starts high and drops to low after ~3 s under 30 fps.
  let quality = o.quality === 'low' ? 'low' : 'high';
  let autoQuality = o.quality === 'auto', slowT = 0;

  // ---- canvas sizing / fit
  let dpr = 1, rect = { x: 0, y: 0, w: W, h: H }; // video rect inside the drawing buffer (px, GL origin bottom-left)
  let cssRect = { left: 0, top: 0, width: 1, height: 1 };
  function layout() {
    let r = canvas.getBoundingClientRect();
    // a detached / hidden canvas (e.g. running headless inside a call page) renders at video size
    const headless = r.width < 2 || r.height < 2;
    if (headless) r = { left: 0, top: 0, width: W, height: H };
    cssRect = r;
    dpr = headless ? 1 : Math.min(quality === 'low' ? Math.min(1, o.maxDpr) : o.maxDpr, window.devicePixelRatio || 1);
    let bw = Math.max(1, Math.round(r.width * dpr)), bh = Math.max(1, Math.round(r.height * dpr));
    // fixedBuffer: the drawing buffer is always the video size (CSS may scale it, e.g. a small private preview),
    // so the clean output copy stays full resolution however small the canvas is shown
    if (o.fixedBuffer) { bw = W; bh = H; }
    if (canvas.width !== bw || canvas.height !== bh) { canvas.width = bw; canvas.height = bh; }
    const va = W / H, ca = bw / bh;
    const cover = o.fit === 'cover';
    let w, h;
    if ((ca > va) !== cover) { h = bh; w = h * va; } else { w = bw; h = w / va; }
    rect = { x: (bw - w) / 2, y: (bh - h) / 2, w, h };
  }
  const ro = new ResizeObserver(layout);
  ro.observe(canvas);
  layout();

  /** client (CSS px) -> video space (0..1, top-left). May be outside 0..1 in letterbox bars. */
  function clientToVideo(cx, cy) {
    const r = canvas.getBoundingClientRect();
    return canvasToVideo((cx - r.left) / Math.max(1, r.width), (cy - r.top) / Math.max(1, r.height));
  }
  /** canvas-normalised (0..1, top-left) -> video space */
  function canvasToVideo(nx, ny) {
    const bw = canvas.width, bh = canvas.height;
    const px = nx * bw, py = ny * bh;               // top-left px
    const top = bh - (rect.y + rect.h);             // rect top in top-left px
    return [(px - rect.x) / rect.w, (py - top) / rect.h];
  }
  function videoToCanvas(x, y) {
    const bw = canvas.width, bh = canvas.height;
    const top = bh - (rect.y + rect.h);
    return [(rect.x + x * rect.w) / bw, (top + y * rect.h) / bh];
  }

  // ---- clock
  const t0 = performance.now();
  let lastNow = t0, dt = 1 / 60, fps = 60, fpsAcc = 0, fpsN = 0, fpsT = t0, frameMs = 0;

  // ---- tools
  const tools = [];   // {module, instance, ctx, targets:Set, failed}
  let active = null;

  function makeCtx(owner) {
    const ctx = {
      gl, engine: null, input: null, output: null, time: 0, dt: 0, size: { w: W, h: H },
      frameId: 0, videoTime: 0,
      program,
      draw(prog, uniforms = {}, target = ctx.output, opts2 = {}) { draw(prog, uniforms, target, opts2); },
      target(w, h, topts = {}) {
        const t = createTarget(gl, w, h, { halfFloat, ...topts });
        owner?.targets.add(t);
        return t;
      },
      copy(srcTex, target) { draw(program(COPY_FS), { uSrc: srcTex }, target); },
      clear(target, rgba = [0, 0, 0, 0]) {
        if (target && target.clear) target.clear(rgba);
      },
      toUv(p) { return Array.isArray(p) ? [p[0], 1 - p[1]] : [p.x, 1 - p.y]; },
      /** a uniform-ready pixel aspect: width/height of the output (video is 16:9) */
      aspect: W / H,
    };
    Object.defineProperty(ctx, 'engine', { get: () => engine });
    return ctx;
  }

  // The screen pseudo-target used for overlays (default framebuffer, viewport = video rect).
  const screen = { fbo: null, tex: null, isScreen: true, get w() { return rect.w; }, get h() { return rect.h; } };

  function standardUniforms(prog, target) {
    const w = target ? target.w : W, h = target ? target.h : H;
    return {
      uFrame: frameT.tex, uDepth: depthT.tex, uPlate: plate.tex, uHistory: { array: history.tex },
      uPerson: personT.tex, uHands: handsT.tex, uLive: source === 'camera' ? 1 : 0,
      uInput: currentInput, uTime: (performance.now() - t0) / 1000, uResolution: [w, h], uAspect: w / h,
      uHistoryCount: histCount, uHistoryHead: histHead, uHistorySize: histN, uVideoTime: video.currentTime || 0,
    };
  }

  let currentInput = frameT.tex;
  function draw(prog, uniforms, target, opts2 = {}) {
    if (!target) throw new Error('[engine] draw: no target');
    gl.useProgram(prog.program);
    const isScreen = !!target.isScreen;
    gl.bindFramebuffer(gl.FRAMEBUFFER, isScreen ? null : target.fbo);
    if (isScreen) gl.viewport(Math.round(rect.x), Math.round(rect.y), Math.round(rect.w), Math.round(rect.h));
    else gl.viewport(0, 0, target.w, target.h);
    if (opts2.scissor) {
      gl.enable(gl.SCISSOR_TEST);
      const [sx, sy, sw, sh] = opts2.scissor;
      gl.scissor(Math.floor(sx), Math.floor(sy), Math.ceil(sw), Math.ceil(sh));
    } else gl.disable(gl.SCISSOR_TEST);
    if (opts2.colorMask) gl.colorMask(...opts2.colorMask); else gl.colorMask(true, true, true, true);
    if (opts2.clear) { gl.clearColor(...opts2.clear); gl.clear(gl.COLOR_BUFFER_BIT); }
    applyBlend(gl, opts2.blend ?? (isScreen ? 'alpha' : 'none'));
    // standard uniforms first (units 0..), then the caller's (they win on name clashes)
    const std = standardUniforms(prog, target);
    for (const k in uniforms) if (k in std) delete std[k];
    const unit = setUniforms(gl, prog, std, 0);
    setUniforms(gl, prog, uniforms, unit);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    if (opts2.colorMask) gl.colorMask(true, true, true, true);
    if (opts2.scissor) gl.disable(gl.SCISSOR_TEST);
    gl.disable(gl.BLEND);
  }

  // ---------------------------------------------------------------- frame upload
  function uploadVideoFrame() {
    gl.bindTexture(gl.TEXTURE_2D, stackedTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    const srcImg = source === 'camera' && cam.frame ? cam.frame : video;
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, srcImg);
    } catch (e) { console.warn('[engine] video upload failed', e); return false; }
    if (source === 'camera') {
      draw(program(CAM_FS), { uCam: stackedTex, uCrop: cam.crop, uMirror: cam.mirror ? 1 : 0 }, frameT);
      updateLiveMasks();
    } else {
      const vh = video.videoHeight || 1080;
      const split = program(SPLIT_FS);
      draw(split, { uStacked: stackedTex, uHalfTexel: 0.5 / vh, uMode: 0 }, frameT);
      draw(split, { uStacked: stackedTex, uHalfTexel: 0.5 / vh, uMode: 1 }, depthT);
    }
    // history ring
    histHead = (histHead + 1) % histN;
    histCount = Math.min(histN, histCount + 1);
    gl.bindFramebuffer(gl.FRAMEBUFFER, histFbo);
    gl.framebufferTextureLayer(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, history.tex, 0, histHead);
    gl.viewport(0, 0, histW, histH);
    const cp = program(COPY_FS);
    gl.useProgram(cp.program);
    setUniforms(gl, cp, { uSrc: frameT.tex });
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    engine.frameId++;
    return true;
  }

  // camera mode: person mask (segmentation), stand-in depth, hand mask
  function updateLiveMasks() {
    const now = performance.now();
    const seg = cam.seg;
    if (seg && now - cam.lastSegT >= 1000 / cam.segHz - 4) {
      cam.lastSegT = now;
      // feed the segmenter a small copy that is already cropped + mirrored into engine space
      const sw = 256, sh = 144;
      if (!cam.segCanvas) {
        cam.segCanvas = document.createElement('canvas');
        cam.segCanvas.width = sw; cam.segCanvas.height = sh;
        cam.segCtx = cam.segCanvas.getContext('2d', { alpha: false, willReadFrequently: false });
      }
      const img = cam.frame || video;
      const g = cam.segCtx, vw = cam.frame ? cam.frame.displayWidth : video.videoWidth, vh = cam.frame ? cam.frame.displayHeight : video.videoHeight;
      const [cx, cy, cw, ch] = cam.crop;
      g.setTransform(cam.mirror ? -1 : 1, 0, 0, 1, cam.mirror ? sw : 0, 0);
      try { g.drawImage(img, cx * vw, cy * vh, cw * vw, ch * vh, 0, 0, sw, sh); } catch {}
      g.setTransform(1, 0, 0, 1, 0, 0);
      const m = seg.segment(cam.segCanvas, now);
      if (m.ready && m.version !== cam.maskVersion) {
        cam.maskVersion = m.version;
        gl.bindTexture(gl.TEXTURE_2D, maskTex);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, m.width, m.height, 0, gl.RED, gl.UNSIGNED_BYTE, m.data);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
        cam.maskW = m.width; cam.maskH = m.height;
      }
    }
    const ready = cam.maskVersion >= 0;
    draw(program(PERSON_FS), { uMask: maskTex, uFrame: frameT.tex, uMaskTexel: [1 / cam.maskW, 1 / cam.maskH], uReady: ready ? 1 : 0 }, personT);
    draw(program(DEPTH_LIVE_FS), { uPerson: personT.tex }, depthT);
  }

  // hand mask from the latest landmarks (runs every rendered frame in camera mode)
  function updateHandMask() {
    const hs = input.handsOnly || [];
    const on = [0, 0], rad = [0, 0];
    let any = false;
    for (let i = 0; i < 2; i++) {
      const h = hs[i];
      if (!h || !h.present || !h.landmarks || h.landmarks.length < 21) continue;
      const L = h.landmarks;
      for (let k = 0; k < 21; k++) { cam.handPts[(i * 21 + k) * 2] = L[k].x * W; cam.handPts[(i * 21 + k) * 2 + 1] = L[k].y * H; }
      const palm = Math.hypot((L[9].x - L[0].x) * W, (L[9].y - L[0].y) * H);
      on[i] = 1; rad[i] = Math.max(10, palm * 0.32); any = true;
    }
    if (!any) { if (cam.handsOn) { handsT.clear([0, 0, 0, 1]); cam.handsOn = false; } return; }
    cam.handsOn = true;
    draw(program(HANDS_FS), { uPts: cam.handPts, uOn: on, uRad: rad }, handsT);
  }

  function readCoverage(now) {
    if (now - cam.lastCoverT < 500) return;
    cam.lastCoverT = now;
    draw(program(COVER_FS), { uPlate: plate.tex }, coverT);
    const px = new Uint8Array(16 * 9 * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, coverT.fbo);
    gl.readPixels(0, 0, 16, 9, gl.RGBA, gl.UNSIGNED_BYTE, px);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    let s = 0;
    for (let i = 0; i < 144; i++) s += px[i * 4];
    cam.coverage = s / (144 * 255);
    cam.coverageGrid = px;
  }

  // Background clock: requestAnimationFrame (and video frame callbacks) stop in hidden tabs, which would freeze
  // what the call sees. While hidden, a MediaStreamTrackProcessor on a clone of the camera track drives the
  // engine: every camera frame is uploaded straight from its VideoFrame and the chain + output copy run.
  function startCameraClock(stream) {
    stopCameraClock();
    const track = stream.getVideoTracks()[0];
    if (!track || typeof MediaStreamTrackProcessor === 'undefined') return;
    let t2;
    try { t2 = track.clone(); } catch { return; }
    const reader = new MediaStreamTrackProcessor({ track: t2 }).readable.getReader();
    const clock = { stop: false, track: t2, reader };
    cam.clock = clock;
    (async () => {
      while (!clock.stop) {
        let r;
        try { r = await reader.read(); } catch { break; }
        if (r.done) break;
        const vf = r.value;
        if (!document.hidden || clock.stop || !running) { vf.close(); continue; }
        try {
          cam.frame = vf; newFrame = true;
          frame(performance.now());
        } catch (e) { console.warn('[engine] background frame failed', e); }
        finally { cam.frame = null; vf.close(); }
      }
    })();
  }
  function stopCameraClock() {
    const c = cam.clock;
    if (!c) return;
    c.stop = true; cam.clock = null;
    try { c.reader.cancel(); } catch {}
    try { c.track.stop(); } catch {}
  }

  function cameraToVideo(lx, ly) {
    const [cx, cy, cw, ch] = cam.crop;
    const x = (lx - cx) / cw, y = (ly - cy) / ch;
    return [cam.mirror ? 1 - x : x, y];
  }

  function currentFrameIndex() {
    if (source === 'camera') return engine.frameId;
    const t = hasRVFC && mediaTime ? mediaTime : video.currentTime;
    return Math.max(0, Math.min((motion.frames || 1) - 1, Math.floor(t * motion.fps + 1e-3)));
  }

  function updatePlate() {
    if (plate.mode === 'keys') {
      const k = plate.keys, f = motion.frameIndex;
      const kf = k.keyFrames;
      let i1 = kf.findIndex((x) => x >= f);
      let i0;
      if (i1 < 0) { i0 = i1 = kf.length - 1; } else if (i1 === 0) { i0 = 0; } else { i0 = i1 - 1; }
      const span = kf[i1] - kf[i0];
      const mix = span > 0 ? (f - kf[i0]) / span : 0;
      draw(program(PLATE_KEYS_FS), {
        uKeys: { array: k.tex }, uM0: motion.matrix(f, kf[i0]), uM1: motion.matrix(f, kf[i1]),
        uL0: i0, uL1: i1, uMix: mix, uFrame: frameT.tex,
      }, plateA);
      plate.tex = plateA.tex;
    } else if (plate.mode === 'live') {
      draw(program(PLATE_LIVE_FS), {
        uPrev: plateA.tex, uFrame: frameT.tex, uPerson: personT.tex, uHands: handsT.tex,
        uTexel: [1 / W, 1 / H], uFirst: plate.runningFirst ? 1 : 0,
      }, plateB);
      plate.runningFirst = false;
      [plateA, plateB] = [plateB, plateA];
      plate.tex = plateA.tex;
    } else if (plate.mode === 'running') {
      draw(program(PLATE_RUNNING_FS), { uPrev: plateA.tex, uFrame: frameT.tex, uStep: 2.5 / 255, uFirst: plate.runningFirst ? 1 : 0 }, plateB);
      plate.runningFirst = false;
      [plateA, plateB] = [plateB, plateA];
      plate.tex = plateA.tex;
    }
    engine.tex.plate = plate.tex;
  }

  // ---------------------------------------------------------------- render loop
  let raf = 0, running = true, snapshotWaiters = [], clipReady = false;
  function render(now) {
    raf = requestAnimationFrame(render);
    frame(now);
  }
  function frame(now) {
    const cpu0 = performance.now();
    dt = Math.min(0.1, Math.max(1e-3, (now - lastNow) / 1000)); lastNow = now;
    fpsAcc += dt; fpsN++;
    if (now - fpsT > 500) {
      const span = (now - fpsT) / 1000;
      fps = fpsN / fpsAcc; fpsAcc = 0; fpsN = 0; fpsT = now;
      // performance guard: sustained < 30 fps while visible → quality 'low' (lower DPR, tools may halve work)
      if (autoQuality && quality === 'high' && clipReady && !document.hidden && span < 1.5) {
        slowT = fps < 30 ? slowT + span : Math.max(0, slowT - span);
        if (slowT >= 3) setQuality('low', true);
      }
    }
    if (!running) return;

    input.tick(now);
    if (source === 'camera') updateHandMask();

    if (clipReady) {
      // new video frame?
      let fresh = newFrame;
      if (!hasRVFC && video.currentTime !== lastVideoTime) fresh = true;
      if (fresh && (video.readyState >= 2 || cam.frame)) {
        newFrame = false; lastVideoTime = video.currentTime;
        if (uploadVideoFrame()) {
          motion.frameIndex = currentFrameIndex();
          if (source !== 'camera' || cam.maskVersion >= 0 || !cam.wantSeg) updatePlate();
          if (source === 'camera') readCoverage(now);
        }
      }
    }

    // pass chain
    const time = (now - t0) / 1000;
    let src = frameT.tex, ping = 0;
    for (const t of tools) {
      if (t.failed) continue;
      let on = false;
      try { on = !!t.instance.isActiveLayer?.(); } catch (e) { on = false; }
      if (!on || !t.instance.render) continue;
      const out = chain[ping];
      Object.assign(t.ctx, { input: src, output: out, time, dt, frameId: engine.frameId, videoTime: video.currentTime });
      currentInput = src;
      try {
        t.instance.render(t.ctx);
        src = out.tex; ping ^= 1;
      } catch (e) {
        t.failed = true;
        console.error(`[engine] tool '${t.module.id}' render failed; disabling it`, e);
      }
    }
    engine.output = src;

    // present
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(o.background[0], o.background[1], o.background[2], 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    currentInput = src;
    draw(program(PRESENT_FS), { uSrc: src }, screen, { blend: 'none' });

    // clean output (before any overlay): copy the video rect into the output canvas
    if (out.ctx) {
      const g = out.ctx, bh = canvas.height, top = bh - (rect.y + rect.h);
      const flip = source === 'camera' && cam.mirror !== out.mirrored;
      g.setTransform(flip ? -1 : 1, 0, 0, 1, flip ? W : 0, 0);
      try { g.drawImage(canvas, rect.x, top, rect.w, rect.h, 0, 0, W, H); } catch {}
      g.setTransform(1, 0, 0, 1, 0, 0);
    }

    if (snapshotWaiters.length) {
      const waiters = snapshotWaiters; snapshotWaiters = [];
      takeSnapshot(src).then((b) => waiters.forEach((w) => w.resolve(b)), (e) => waiters.forEach((w) => w.reject(e)));
    }

    // overlay for the active tool
    if (active && active.instance.overlay && !active.failed) {
      Object.assign(active.ctx, { input: src, output: screen, time, dt, frameId: engine.frameId, videoTime: video.currentTime });
      try { active.instance.overlay(active.ctx); } catch (e) { console.error(`[engine] overlay '${active.module.id}' failed`, e); active.instance.overlay = null; }
    }

    frameMs = frameMs * 0.9 + (performance.now() - cpu0) * 0.1;
    engine.stats.fps = fps; engine.stats.frameMs = frameMs;
    ev.emit('frame', { time, dt, fps, frameId: engine.frameId });
  }

  // Snapshot: render the chain output at video resolution into an offscreen 2D canvas (no overlays).
  const snapT = createTarget(gl, W, H);
  async function takeSnapshot(srcTex) {
    draw(program(COPY_FS), { uSrc: srcTex }, snapT);
    const px = new Uint8Array(W * H * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, snapT.fbo);
    gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const c = document.createElement('canvas'); c.width = W; c.height = H;
    const g = c.getContext('2d');
    const img = g.createImageData(W, H);
    const row = W * 4;
    for (let y = 0; y < H; y++) img.data.set(px.subarray((H - 1 - y) * row, (H - y) * row), y * row);
    g.putImageData(img, 0, 0);
    return new Promise((res, rej) => c.toBlob((b) => (b ? res(b) : rej(new Error('snapshot failed'))), 'image/png'));
  }

  function setQuality(q, auto = false) {
    q = q === 'low' ? 'low' : 'high';
    if (!auto) autoQuality = false;
    if (q === quality) return;
    quality = q; slowT = 0;
    layout();
    ev.emit('quality', { quality, auto });
  }

  function sortChain() {
    const order = o.chainOrder;
    if (!order) return;
    const rank = (t) => { const i = order.indexOf(t.module.id); return i < 0 ? 1e3 : i; };
    tools.sort((a, b) => rank(a) - rank(b));
  }

  // ---------------------------------------------------------------- public API
  const engine = {
    gl, canvas, size: { w: W, h: H }, video,
    tex: { frame: frameT.tex, depth: depthT.tex, plate: plate.tex, history: history.tex, person: personT.tex, hands: handsT.tex },
    history: { width: histW, height: histH, layers: histN, get head() { return histHead; }, get count() { return histCount; } },
    motion,
    frameId: 0,
    output: frameT.tex,
    clip: null,
    stats: { fps: 60, frameMs: 0, halfFloat },
    input: null,
    get time() { return video.currentTime || 0; },
    get duration() { return video.duration || 0; },
    get activeTool() { return active ? active.instance : null; },
    get activeToolId() { return active ? active.module.id : null; },
    get tools() { return tools.map((t) => t.instance); },
    get plateMode() { return plate.mode; },
    get fit() { return o.fit; },
    /** 'high' | 'low'. Tools may read it to halve expensive work (e.g. fewer samples, half-res targets). */
    get quality() { return quality; },
    /** set 'high' | 'low' (turns automatic switching off), or 'auto' to re-enable the guard */
    setQuality(q) { if (q === 'auto') { autoQuality = true; return; } setQuality(q); },
    /** pass-chain order by tool id (tools not listed run last, in add order) */
    setChainOrder(ids) { o.chainOrder = ids ? [...ids] : null; sortChain(); },
    get chainOrder() { return tools.map((t) => t.module.id); },
    setFit(f) { o.fit = f === 'cover' ? 'cover' : 'contain'; layout(); },
    /** layer index (float) of the frame `framesAgo` frames before the newest one in the history ring */
    historyLayer(framesAgo = 0) {
      const a = Math.max(0, Math.min(Math.max(0, histCount - 1), Math.round(framesAgo)));
      return ((histHead - a) % histN + histN) % histN;
    },
    clientToVideo, canvasToVideo, videoToCanvas,
    get videoRect() { // CSS px rect of the video inside the canvas element
      const r = canvas.getBoundingClientRect(), bw = canvas.width, bh = canvas.height;
      const top = bh - (rect.y + rect.h);
      return { left: r.left + rect.x / bw * r.width, top: r.top + top / bh * r.height, width: rect.w / bw * r.width, height: rect.h / bh * r.height };
    },

    on: ev.on, off: ev.off, emit: ev.emit,

    // ------------------------------------------------------------ live camera mode
    /** 'clip' | 'camera' */
    get source() { return source; },
    /** 0..1: share of the room the live plate has seen without a person in front of it */
    get plateCoverage() { return cam.coverage; },
    /** 16x9 coverage cells (RGBA8, R = coverage, GL row order: row 0 = bottom) or null */
    get coverageGrid() { return cam.coverageGrid || null; },
    get cameraMirrored() { return cam.mirror; },
    get segmenter() { return cam.seg; },
    /** camera-normalised (raw, 0..1 top-left) -> engine video space (used by input in camera mode) */
    cameraToVideo,

    /**
     * Use the webcam as the video. opts: stream (MediaStream to use instead of opening the camera),
     * deviceId, width=1280, height=720, fps=30, mirror=true (engine space = selfie view),
     * segment=true (person mask via MediaPipe), hands=true (start hand tracking on the same video).
     * Resolves once the first camera frame is on the GPU; segmentation/hands finish loading in the background
     * (engine 'camera' events report progress; `engine.ready` resolves when everything is up).
     */
    async loadCamera(copts = {}) {
      const c = { width: 1280, height: 720, fps: 30, mirror: true, segment: true, hands: true, ...copts };
      clipReady = false;
      if (rvfcHandle && hasRVFC) { try { video.cancelVideoFrameCallback(rvfcHandle); } catch {} }
      let stream = c.stream;
      if (!stream) {
        engine.emit('camera', { status: 'starting' });
        const gum = c.getUserMedia || navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
        try {
          stream = await gum({
            video: { deviceId: c.deviceId ? { exact: c.deviceId } : undefined, width: { ideal: c.width }, height: { ideal: c.height }, frameRate: { ideal: c.fps } },
            audio: false,
          });
        } catch (e) {
          engine.emit('camera', { status: e && (e.name === 'NotAllowedError' || e.name === 'SecurityError') ? 'denied' : 'error', error: e });
          throw e;
        }
      }
      if (cam.stream && cam.ownsStream && cam.stream !== stream) cam.stream.getTracks().forEach((t) => t.stop());
      cam.stream = stream; cam.ownsStream = !c.stream; cam.mirror = !!c.mirror;
      cam.wantSeg = !!c.segment;
      source = 'camera';
      video.loop = false;
      video.removeAttribute('src');
      video.srcObject = stream;
      await new Promise((res) => {
        if (video.readyState >= 2 && video.videoWidth) return res();
        const t = setTimeout(res, 4000);
        video.addEventListener('loadeddata', () => { clearTimeout(t); res(); }, { once: true });
      });
      await video.play().catch(() => {});
      const vw = video.videoWidth || 1280, vh = video.videoHeight || 720, ca = vw / vh, va = W / H;
      cam.crop = ca > va ? [(1 - va / ca) / 2, 0, va / ca, 1] : [0, (1 - ca / va) / 2, 1, ca / va];
      if (hasRVFC) rvfcHandle = video.requestVideoFrameCallback(onVideoFrame);
      if (c.backgroundClock !== false) startCameraClock(stream);
      // reset per-source state
      histCount = 0; histHead = histN - 1;
      motion.available = false; motion.mats = null; motion.frames = 0; motion.fps = 30;
      plate.mode = 'live'; plate.runningFirst = true;
      cam.maskVersion = -1; cam.coverage = 0; cam.coverageGrid = null;
      personT.clear([0, 0, 0, 1]); handsT.clear([0, 0, 0, 1]);
      newFrame = false;
      uploadVideoFrame();
      motion.frameIndex = engine.frameId;
      engine.tex.plate = plate.tex;
      const entry = { id: 'camera', title: 'You', live: true, width: W, height: H };
      engine.clip = entry;
      clipReady = true;
      for (const t of tools) { try { t.instance.onClip?.(entry); } catch (e) { console.warn(e); } }
      ev.emit('clip', entry);
      // background: segmentation + hands (share one vision bundle / fileset)
      const segP = c.segment && !cam.seg ? createSegmenter({ smoothing: 0.5 }).then((s) => { cam.seg = s; ev.emit('camera', { status: 'segmenter', delegate: s.delegate }); return s; })
        .catch((e) => { console.warn('[engine] segmentation unavailable', e); cam.wantSeg = false; ev.emit('camera', { status: 'segmenter-error', error: e }); return null; }) : Promise.resolve(cam.seg);
      const handsP = c.hands ? input.start({ video, onProgress: c.onProgress }).catch((e) => { console.warn('[engine] hands unavailable', e); return null; }) : Promise.resolve(null);
      engine.ready = Promise.all([segP, handsP]).then(() => engine);
      return entry;
    },
    ready: Promise.resolve(null),

    /** Stop the camera (if the engine opened it) and leave camera mode. */
    stopCamera() {
      if (source !== 'camera') return;
      input.stop();
      stopCameraClock();
      if (cam.stream && cam.ownsStream) cam.stream.getTracks().forEach((t) => t.stop());
      cam.stream = null;
      video.srcObject = null;
      source = 'clip'; clipReady = false;
    },

    /**
     * Clean MediaStream of the chain output (no overlays / HUD), 960x540. In camera mode the output is the
     * true camera view (unmirrored, like a normal webcam) unless mirrored: true. Call again to change mirroring.
     */
    outputStream({ fps = 30, mirrored = false } = {}) {
      out.mirrored = !!mirrored;
      if (!out.canvas) {
        out.canvas = document.createElement('canvas');
        out.canvas.width = W; out.canvas.height = H;
        out.ctx = out.canvas.getContext('2d', { alpha: false });
        out.ctx.fillRect(0, 0, W, H);
        out.stream = out.canvas.captureStream(fps);
      }
      return out.stream;
    },
    get outputCanvas() { return out.canvas; },

    async loadClip(entry) {
      if (typeof entry === 'string') entry = { id: entry, src: entry };
      if (source === 'camera') engine.stopCamera();
      source = 'clip'; video.loop = true;
      clipReady = false;
      const base = new URL(entry.src, location.href);
      const resolve = (p) => (p ? new URL(p, location.href).href : null);
      // video
      if (rvfcHandle && hasRVFC) { try { video.cancelVideoFrameCallback(rvfcHandle); } catch {} }
      const ready = new Promise((res, rej) => {
        const ok = () => { cleanup(); res(); };
        const bad = () => { cleanup(); rej(new Error(`could not load video ${entry.src}`)); };
        const cleanup = () => { video.removeEventListener('loadeddata', ok); video.removeEventListener('error', bad); };
        video.addEventListener('loadeddata', ok);
        video.addEventListener('error', bad);
      });
      video.src = base.href;
      video.load();
      // plates in parallel
      const platesP = loadPlates(entry, resolve).catch((e) => { console.warn('[engine] plate load failed', e); return null; });
      await ready;
      video.playbackRate = engine.rate || 1;
      await video.play().catch(() => {});
      if (hasRVFC) rvfcHandle = video.requestVideoFrameCallback(onVideoFrame);
      // reset history
      histCount = 0; histHead = histN - 1;
      await platesP;
      // first frame synchronously so textures are valid immediately
      newFrame = false;
      uploadVideoFrame();
      motion.frameIndex = currentFrameIndex();
      updatePlate();
      engine.clip = entry;
      clipReady = true;
      for (const t of tools) { try { t.instance.onClip?.(entry); } catch (e) { console.warn(e); } }
      ev.emit('clip', entry);
      return entry;
    },

    rate: 1,
    setRate(r) { engine.rate = Math.max(0.0625, Math.min(4, r)); video.playbackRate = engine.rate; },
    pause() { video.pause(); ev.emit('playstate', { paused: true }); },
    play() { const p = video.play(); ev.emit('playstate', { paused: false }); return p?.catch?.(() => {}); },
    get paused() { return video.paused; },
    seek(t) { if (isFinite(t)) video.currentTime = Math.max(0, Math.min((video.duration || 0) - 0.01, t)); },

    addTool(module) {
      if (!module || !module.id || typeof module.create !== 'function') throw new Error('[engine] addTool: invalid tool module');
      if (tools.some((t) => t.module.id === module.id)) return tools.find((t) => t.module.id === module.id).instance;
      const rec = { module, instance: null, ctx: null, targets: new Set(), failed: false };
      rec.ctx = makeCtx(rec);
      rec.instance = module.create(engine, rec.ctx) || {};
      rec.instance.id ??= module.id;
      if (!rec.instance.params && module.params) rec.instance.params = module.params.map((p) => ({ ...p }));
      tools.push(rec);
      sortChain();
      return rec.instance;
    },
    getTool(id) { return tools.find((t) => t.module.id === id)?.instance || null; },
    setActiveTool(id) {
      const next = tools.find((t) => t.module.id === id) || null;
      if (next === active) return active?.instance || null;
      const prev = active;
      if (prev) { input.cancel(); try { prev.instance.deactivate?.(); } catch (e) { console.warn(e); } }
      active = next;
      if (active) { try { active.instance.activate?.(); } catch (e) { console.warn(e); } }
      ev.emit('tool', { id: active ? active.module.id : null, prev: prev ? prev.module.id : null, instance: active?.instance || null });
      return active?.instance || null;
    },
    resetTool(id = engine.activeToolId) {
      const t = tools.find((x) => x.module.id === id);
      if (t) { try { t.instance.reset?.(); } catch (e) { console.warn(e); } t.failed = false; ev.emit('reset', { id }); }
    },
    resetAll() {
      for (const t of tools) { try { t.instance.reset?.(); } catch (e) { console.warn(e); } t.failed = false; }
      ev.emit('reset', { id: null });
    },
    removeTool(id) {
      const i = tools.findIndex((t) => t.module.id === id);
      if (i < 0) return;
      const t = tools[i];
      if (active === t) engine.setActiveTool(null);
      try { t.instance.dispose?.(); } catch (e) { console.warn(e); }
      t.targets.forEach((x) => x.dispose());
      tools.splice(i, 1);
    },

    /** Promise<Blob> PNG of the current output at 960x540, without overlays. */
    snapshot() { return new Promise((resolve, reject) => snapshotWaiters.push({ resolve, reject })); },
    /** MediaStream of the canvas (includes the active tool's overlay). */
    captureStream(fps = 30) { return canvas.captureStream(fps); },

    /** Dispatch helpers used by input.js */
    _dispatchPointer(e) {
      ev.emit('input', e);
      if (active && !active.failed) { try { active.instance.onPointer?.(e); } catch (err) { console.error(`[engine] ${active.module.id}.onPointer`, err); } }
    },
    _dispatchGesture(e) {
      ev.emit('gesture', e);
      if (active && !active.failed) { try { active.instance.onGesture?.(e); } catch (err) { console.error(`[engine] ${active.module.id}.onGesture`, err); } }
    },

    stop() { running = false; },
    start() { running = true; },
    destroy() {
      cancelAnimationFrame(raf); ro.disconnect(); input.destroy();
      for (const t of tools) { try { t.instance.dispose?.(); } catch {} t.targets.forEach((x) => x.dispose()); }
      video.pause(); video.removeAttribute('src'); video.load();
    },
  };

  async function loadPlates(entry, resolve) {
    plate.mode = 'none';
    motion.available = false; motion.mats = null; motion.frames = 0;
    if (plate.keys) { gl.deleteTexture(plate.keys.tex); plate.keys = null; }
    if (entry.plates) {
      try {
        const url = resolve(entry.plates);
        const meta = await (await fetch(url)).json();
        const imgs = await Promise.all(meta.files.map((f) => loadImage(new URL(f, new URL('./', url)).href)));
        const arr = createTextureArray(gl, meta.width, meta.height, imgs.length);
        gl.bindTexture(gl.TEXTURE_2D_ARRAY, arr.tex);
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, true);
        imgs.forEach((img, i) => gl.texSubImage3D(gl.TEXTURE_2D_ARRAY, 0, 0, 0, i, meta.width, meta.height, 1, gl.RGBA, gl.UNSIGNED_BYTE, img));
        gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
        plate.keys = { tex: arr.tex, layers: imgs.length, keyFrames: meta.keys, meta };
        motion.fps = meta.fps || 25;
        motion.frames = meta.frames || meta.motion.length;
        motion.mats = meta.motion.map(mat3.fromAffine);
        motion.available = true;
        plate.mode = 'keys';
        return;
      } catch (e) { console.warn('[engine] plates.json unusable, falling back', e); }
    }
    if (entry.plate) {
      try {
        const img = await loadImage(resolve(entry.plate));
        plate.staticTex = textureFromImage(gl, img, plate.staticTex || undefined);
        draw(program(COPY_FS), { uSrc: plate.staticTex }, plateA);
        plate.tex = plateA.tex;
        plate.mode = 'static';
        return;
      } catch (e) { console.warn('[engine] plate image unusable, computing one on the fly', e); }
    }
    plate.mode = 'running';
    plate.runningFirst = true;
  }

  const input = createInput(engine, { mouse: o.mouse });
  engine.input = input;
  if (o.hands) input.start().catch(() => {});

  canvas.addEventListener('webglcontextlost', (e) => { e.preventDefault(); console.error('[engine] WebGL context lost'); ev.emit('error', { type: 'contextlost' }); });

  raf = requestAnimationFrame(render);
  return engine;
}

export default createEngine;
