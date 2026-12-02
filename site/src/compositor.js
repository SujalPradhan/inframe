// WebGL2 depth-aware compositor for "Step into the video".
//
//   const comp = createCompositor(canvas, { autoResize: true, maxDpr: 2 });
//   comp.render({ scene, camera, mask, params });   // call once per animation frame
//   comp.resize(w, h); comp.dispose();
//
// scene  : HTMLVideoElement of the stacked clip (top half RGB, bottom half depth, near = white)
// camera : HTMLVideoElement (webcam) — or any TexImageSource (img / canvas / ImageBitmap) for tests
// mask   : person mask in CAMERA space (not mirrored), one of
//          - the object returned by segmentation.js  { data: Uint8Array|Float32Array, width, height, version }
//          - ImageData / HTMLCanvasElement / HTMLImageElement / ImageBitmap (alpha channel is used,
//            or red with params.maskChannel = 'r')
//          - a WebGLTexture created on THIS canvas' context (red channel)
//          - null/undefined -> camera is treated as fully opaque if params.maskChannel==='none',
//            otherwise the person is hidden
// params : see DEFAULTS below. All numeric params are clamped to sane ranges.
//
// Per pixel the person is visible iff mask > threshold AND userDepth >= sceneDepth (nearer or
// equal). Both edges are soft: the mask with a colour-guided (joint bilateral) refine + feather,
// the depth test with a smoothstep over `depthSoftness`, and the scene depth is pre-filtered
// (small max + blur) so occlusion boundaries hug the occluder and don't shimmer.
// Realism: per-channel colour/brightness matching of the person to the scene around them
// (GPU-side stats, temporally smoothed), light wrap, distance haze, depth-of-field softness,
// matched grain, and a soft contact shadow that is depth-occluded like the person.
// showDepth: false | true  -> depth map + the user's depth plane as a glowing contour.

export const DEFAULTS = Object.freeze({
  depth: 0.5,        // [0,1]   user's depth on the clip's scale (1 = nearest / white)
  x: 0.5,            // [0,1]   bottom-centre of the user, normalised scene coords (0 = left)
  y: 1.0,            // [0,1.5] bottom of the user (1 = bottom edge of the frame; >1 sinks below)
  scale: 0.6,        // [0.05,2] user height as a fraction of the frame height
  mirror: true,      // mirror the camera horizontally (selfie view)
  opacity: 1,        // [0,1]   global fade of the person (e.g. fade in on start)
  threshold: 0.5,    // [0.05,0.95] mask threshold
  feather: 0.35,     // [0,1]   softness of the mask edge
  colorMatch: 0.5,   // [0,1]   brightness + colour temperature matching towards the scene
  lightWrap: 0.35,   // [0,1]   scene light bleeding over the person's edges
  haze: 0.25,        // [0,1]   atmospheric haze for distant placements
  dof: 0.3,          // [0,1]   softness for distant placements (depth-of-field-ish)
  grain: 0.3,        // [0,1]   film grain on the person to match compressed video
  shadow: 0.5,       // [0,1]   contact shadow strength
  depthSoftness: 0.02, // [0.002,0.15] width of the occlusion transition in depth units
  bottomFade: 0.04,  // [0,0.3] fade at the bottom edge of the camera frame (cut-off torsos)
  showDepth: false,  // debug view: depth map + depth-plane contour
  fit: 'cover',      // 'cover' | 'contain' — how the scene fills the canvas
  maskChannel: 'auto', // 'auto' | 'r' | 'a' | 'none'
});

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

// ---------------------------------------------------------------------------------------------
// Shaders
// ---------------------------------------------------------------------------------------------
const VS = `#version 300 es
in vec2 aPos;
uniform float uFlipY;          // 1 when rendering to the canvas (v = 0 at the top)
out vec2 vUv;
void main() {
  vec2 uv = aPos * 0.5 + 0.5;
  vUv = vec2(uv.x, mix(uv.y, 1.0 - uv.y, uFlipY));
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;

// Scene depth pre-filter: 3x3 max of bilinear (already blurred) taps ~1.5 texels apart.
// Dilates near occluders by ~1-2 px so the person never peeks through an object's anti-aliased
// rim, and removes block noise from the codec.
const FS_DEPTH = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uScene;
uniform vec2 uTexel;     // 1 / scene size (single half)
out vec4 o;
float dAt(vec2 su) {
  su = clamp(su, uTexel, 1.0 - uTexel);
  return texture(uScene, vec2(su.x, 0.5 + su.y * 0.5)).r;
}
void main() {
  float c = dAt(vUv), m = c, s = 0.0;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    float d = dAt(vUv + vec2(float(i), float(j)) * uTexel * 1.5);
    m = max(m, d); s += d;
  }
  o = vec4(mix(s / 9.0, m, 0.7), c, 0.0, 1.0);
}`;

// Mask-weighted camera colour (premultiplied by mask) -> mipmapped to 1x1 = person mean colour.
const FS_PSTATS = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uCam, uMask;
uniform vec4 uMaskSel;
uniform float uThr;
out vec4 o;
void main() {
  float m = smoothstep(uThr - 0.1, uThr + 0.1, dot(texture(uMask, vUv), uMaskSel));
  vec3 c = textureLod(uCam, vUv, 2.0).rgb;
  o = vec4(c * m, m);
}`;

// Scene colour in a region around the placement -> mipmapped to 1x1 = local scene mean.
const FS_SSTATS = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uScene;
uniform vec4 uRect;       // x0, y0, x1, y1 in scene uv
out vec4 o;
void main() {
  vec2 su = mix(uRect.xy, uRect.zw, vUv);
  su = clamp(su, vec2(0.002), vec2(0.998));
  o = vec4(textureLod(uScene, vec2(su.x, su.y * 0.5), 3.0).rgb, 1.0);
}`;

// 4x1 stats target, blended for a temporal EMA:
//  px0 person mean rgb (a = coverage), px1 scene mean rgb, px2 foot span (minx, maxx, hit, 1)
const FS_COMBINE = `#version 300 es
precision highp float;
uniform sampler2D uP, uS, uMask;
uniform float uPLod, uSLod, uThr;
uniform vec4 uMaskSel;
uniform float uAlpha;
out vec4 o;
void main() {
  int px = int(gl_FragCoord.x);
  if (px == 0) {
    vec4 s = textureLod(uP, vec2(0.5), uPLod);
    vec3 c = s.a > 0.002 ? s.rgb / s.a : vec3(0.5);
    o = vec4(c, uAlpha);
  } else if (px == 1) {
    o = vec4(textureLod(uS, vec2(0.5), uSLod).rgb, uAlpha);
  } else if (px == 2) {
    // Where does the body touch the bottom of the frame? (in camera uv, unmirrored)
    float mn = 1.0, mx = 0.0, hit = 0.0;
    for (int r = 0; r < 3; r++) {
      float y = 0.97 - float(r) * 0.04;
      for (int i = 0; i < 32; i++) {
        float x = (float(i) + 0.5) / 32.0;
        if (dot(textureLod(uMask, vec2(x, y), 0.0), uMaskSel) > uThr) { mn = min(mn, x); mx = max(mx, x); hit = 1.0; }
      }
      if (hit > 0.5) break;
    }
    if (hit < 0.5) { mn = 0.42; mx = 0.58; }
    o = vec4(mn, mx, hit, uAlpha);
  } else {
    o = vec4(0.0, 0.0, 0.0, uAlpha);
  }
}`;

const FS_MAIN = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uScene, uDepthF, uCam, uMask, uStats;
uniform vec4 uMaskSel;          // which channel of the mask texture holds confidence
uniform float uMaskNone;        // 1 = no mask, camera fully opaque
uniform vec2 uMaskTexel;
uniform vec4 uFit;              // scene uv = (vUv - 0.5) * uFit.xy + 0.5 ; uFit.z = contain
uniform vec2 uSceneTexel;
uniform float uSceneAspect, uCamAspect;
uniform float uDepth, uX, uY, uScale, uMirror, uOpacity;
uniform float uThr, uFeather, uColorMatch, uWrap, uHaze, uDof, uGrain, uShadow, uSoft, uBottomFade;
uniform float uShowDepth, uHasCam, uHasScene, uTime;
out vec4 o;

float luma(vec3 c) { return dot(c, vec3(0.299, 0.587, 0.114)); }
float hash(vec2 p) { p = fract(p * vec2(443.897, 441.423)); p += dot(p, p.yx + 19.19); return fract((p.x + p.y) * p.x); }
vec3 sceneRGB(vec2 su, float lod) {
  return textureLod(uScene, vec2(su.x, min(su.y * 0.5, 0.5 - uSceneTexel.y)), lod).rgb;
}
float maskAt(vec2 cu) { return dot(textureLod(uMask, cu, 0.0), uMaskSel); }

// Perceptual-ish colormap for the depth debug view (dark indigo -> teal -> warm white).
vec3 depthMap(float d) {
  vec3 a = vec3(0.05, 0.04, 0.12), b = vec3(0.10, 0.35, 0.55), c = vec3(0.35, 0.80, 0.75), e = vec3(1.0, 0.95, 0.85);
  return d < 0.33 ? mix(a, b, d / 0.33) : d < 0.66 ? mix(b, c, (d - 0.33) / 0.33) : mix(c, e, (d - 0.66) / 0.34);
}

void main() {
  vec2 su = (vUv - 0.5) * uFit.xy + 0.5;
  if (uFit.z > 0.5 && (su.x < 0.0 || su.x > 1.0 || su.y < 0.0 || su.y > 1.0)) { o = vec4(0.0, 0.0, 0.0, 1.0); return; }
  su = clamp(su, vec2(0.0), vec2(1.0));

  vec3 scene = uHasScene > 0.5 ? sceneRGB(su, 0.0) : vec3(0.06, 0.06, 0.08);
  vec2 dd = texture(uDepthF, su).rg;      // r = filtered (for occlusion), g = raw (for display)
  float sDepth = uHasScene > 0.5 ? dd.r : 0.0;

  // ---- person billboard geometry (scene uv space) ----
  float ph = uScale;
  float pw = uScale * uCamAspect / uSceneAspect;
  vec2 p = vec2((su.x - uX) / pw + 0.5, (su.y - (uY - ph)) / ph);   // 0..1 inside the billboard
  vec2 cu = vec2(mix(p.x, 1.0 - p.x, uMirror), p.y);                // camera uv

  // derivatives must be taken in uniform control flow (used for the camera's mip selection)
  vec2 cdx = dFdx(cu), cdy = dFdy(cu);

  // occlusion factor for something at the user's depth at this pixel (1 = user in front)
  float occ = smoothstep(-uSoft, uSoft, uDepth - sDepth);

  vec4 stP = texelFetch(uStats, ivec2(0, 0), 0);
  vec4 stS = texelFetch(uStats, ivec2(1, 0), 0);
  vec4 stF = texelFetch(uStats, ivec2(2, 0), 0);

  // ---- contact shadow (on the scene, occluded by nearer scene objects) ----
  vec3 col = scene;
  if (uShadow > 0.0 && uHasCam > 0.5) {
    float fl = mix(stF.x, 1.0 - stF.y, uMirror), fr = mix(stF.y, 1.0 - stF.x, uMirror);
    float fcx = uX + ((fl + fr) * 0.5 - 0.5) * pw;
    float frx = max((fr - fl) * 0.5 * pw, 0.08 * pw) * 1.15 + 0.01;
    float fry = frx * uSceneAspect * 0.16 + 0.004;
    vec2 e = vec2((su.x - fcx) / frx, (su.y - uY) / fry);
    float r2 = dot(e, e);
    if (r2 < 16.0) {
      float sh = exp(-r2 * 1.6) * 0.55 + exp(-r2 * 0.35) * 0.25;
      sh *= uShadow * mix(0.5, 1.0, stF.z) * uOpacity;
      float socc = smoothstep(-uSoft * 2.0, uSoft * 2.0, uDepth + 0.01 - sDepth);
      col *= 1.0 - sh * socc;
    }
  }

  // ---- the person ----
  float alpha = 0.0;
  vec3 pc = vec3(0.0);
  bool inside = uHasCam > 0.5 && p.x > 0.0 && p.x < 1.0 && p.y > 0.0 && p.y < 1.0;
  if (inside) {
    // Depth-of-field-ish softness grows with distance from the viewer (subtle).
    float bias = uDof * pow(1.0 - uDepth, 1.5) * 2.2;
    float k = exp2(bias);
    pc = textureGrad(uCam, cu, cdx * k, cdy * k).rgb;

    float m;
    if (uMaskNone > 0.5) {
      m = 1.0;
    } else {
      // Joint bilateral refine: average the low-res mask around us, weighted by how similar the
      // camera colour there is to ours, so the edge snaps to the real silhouette.
      vec3 c0 = textureLod(uCam, cu, 1.0).rgb;
      float ws = 0.0, ms = 0.0;
      for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
        vec2 o2 = vec2(float(i), float(j)) * uMaskTexel * 1.25;
        vec3 ci = textureLod(uCam, cu + o2, 1.0).rgb;
        vec3 dc = ci - c0;
        float w = exp(-dot(dc, dc) * 28.0) * (i == 0 && j == 0 ? 1.6 : 1.0);
        ms += maskAt(cu + o2) * w; ws += w;
      }
      float mr = ms / ws;
      m = mix(maskAt(cu), mr, 0.75);
    }
    float f = 0.02 + uFeather * 0.22;
    float pa = uMaskNone > 0.5 ? 1.0 : smoothstep(uThr - f, uThr + f, m);
    // Hide the hard cut where the camera frame ends (e.g. at the waist / chest).
    pa *= smoothstep(1.0, 1.0 - max(uBottomFade, 1e-4), p.y);
    // Kill the 1-px rim of the billboard so mask bleed never shows a rectangle edge.
    vec2 rim = smoothstep(vec2(0.0), vec2(0.006), p) * smoothstep(vec2(1.0), vec2(0.994), p);
    pa *= rim.x * rim.y;

    // Colour matching: luminance gain + chroma (temperature) shift towards the local scene.
    float lp = max(luma(stP.rgb), 0.02), ls = max(luma(stS.rgb), 0.02);
    float gain = clamp(pow(ls / lp, 0.55), 0.6, 1.45);
    vec3 tint = clamp((stS.rgb / ls) / max(stP.rgb / lp, vec3(0.05)), vec3(0.75), vec3(1.3));
    vec3 matched = pc * gain * mix(vec3(1.0), tint, 0.45);
    // slight contrast compression so a crisp webcam sits in softer footage
    matched = mix(vec3(luma(matched)), matched, 0.96);
    matched = (matched - 0.5) * 0.94 + 0.5;
    pc = mix(pc, matched, uColorMatch);

    // Light wrap: scene light bleeds onto the person's edges.
    float mb = uMaskNone > 0.5 ? 1.0 : smoothstep(uThr - 0.2, uThr + 0.2, dot(textureLod(uMask, cu, 2.5), uMaskSel));
    float wrap = clamp((1.0 - mb) * 1.6, 0.0, 1.0) * uWrap;
    vec3 sblur = sceneRGB(su, 4.0);
    pc = mix(pc, pc * 0.5 + sblur * 0.7, wrap * 0.75);

    // Atmospheric haze for far placements.
    float hz = uHaze * pow(1.0 - uDepth, 2.0) * 0.6;
    pc = mix(pc, mix(stS.rgb, sblur, 0.5), hz);

    // Grain so the person shares the clip's texture.
    float n = hash(gl_FragCoord.xy + fract(uTime * 13.7) * 117.0) - 0.5;
    pc += n * uGrain * 0.035;

    alpha = pa * occ * uOpacity;
  }

  if (uShowDepth > 0.5) {
    float d = dd.g;
    vec3 dv = depthMap(d);
    // regions nearer than the user (they will occlude) get a warm tint
    dv = mix(dv, dv * vec3(1.25, 0.75, 0.7) + vec3(0.08, 0.0, 0.0), (1.0 - occ) * 0.55);
    // glowing iso-contour where the scene depth equals the user's depth
    float w = clamp(fwidth(sDepth), 1e-4, 0.01);   // capped: no outlines on depth discontinuities
    float iso = abs(sDepth - uDepth);
    float line = 1.0 - smoothstep(w * 0.8, w * 2.2 + 0.003, iso);
    float glow = exp(-iso / 0.012) * 0.3;
    vec3 lc = vec3(0.25, 0.95, 1.0);
    dv = mix(dv, lc, clamp(line + glow, 0.0, 1.0));
    // the user as a tinted silhouette (still depth-tested)
    vec3 pv = mix(vec3(1.0, 0.35, 0.75), pc, 0.25);
    o = vec4(mix(dv, pv, alpha * 0.85), 1.0);
    return;
  }

  o = vec4(mix(col, pc, alpha), 1.0);
}`;

// ---------------------------------------------------------------------------------------------
// GL helpers
// ---------------------------------------------------------------------------------------------
function compile(gl, type, src) {
  const s = gl.createShader(type);
  gl.shaderSource(s, src);
  gl.compileShader(s);
  if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(s);
    gl.deleteShader(s);
    throw new Error('[compositor] shader compile failed: ' + log);
  }
  return s;
}
function program(gl, vs, fsSrc) {
  const p = gl.createProgram();
  const fs = compile(gl, gl.FRAGMENT_SHADER, fsSrc);
  gl.attachShader(p, vs); gl.attachShader(p, fs);
  gl.bindAttribLocation(p, 0, 'aPos');
  gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('[compositor] link failed: ' + gl.getProgramInfoLog(p));
  gl.deleteShader(fs);
  const u = {};
  const n = gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) { const name = gl.getActiveUniform(p, i).name; u[name] = gl.getUniformLocation(p, name); }
  return { p, u };
}
function makeTex(gl, { mip = false, filter = gl.LINEAR } = {}) {
  const t = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, t);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mip ? gl.LINEAR_MIPMAP_LINEAR : filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return t;
}
function makeTarget(gl, w, h, internal, format, type, mip) {
  const tex = makeTex(gl, { mip });
  gl.texImage2D(gl.TEXTURE_2D, 0, internal, w, h, 0, format, type, null);
  if (mip) gl.generateMipmap(gl.TEXTURE_2D);
  const fb = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
  const ok = gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE;
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  return { tex, fb, w, h, ok };
}
function sourceSize(s) {
  if (!s) return [0, 0];
  if (typeof HTMLVideoElement !== 'undefined' && s instanceof HTMLVideoElement) return [s.videoWidth, s.videoHeight];
  if (typeof HTMLImageElement !== 'undefined' && s instanceof HTMLImageElement) return [s.naturalWidth, s.naturalHeight];
  if (typeof VideoFrame !== 'undefined' && s instanceof VideoFrame) return [s.displayWidth, s.displayHeight];
  return [s.width || 0, s.height || 0];
}
function isVideo(s) { return typeof HTMLVideoElement !== 'undefined' && s instanceof HTMLVideoElement; }

// ---------------------------------------------------------------------------------------------
export function createCompositor(canvas, options = {}) {
  const { autoResize = true, maxDpr = 2 } = options;
  const gl = canvas.getContext('webgl2', {
    alpha: false, antialias: false, depth: false, stencil: false,
    premultipliedAlpha: false, preserveDrawingBuffer: !!options.preserveDrawingBuffer,
    powerPreference: 'high-performance', desynchronized: true,
  });
  if (!gl) throw new Error('WebGL2 is not available in this browser');

  let R = null;            // GL resources (rebuilt on context restore)
  let lost = false;
  const st = { sceneKey: null, camKey: null, maskKey: null, sceneW: 960, sceneH: 540, camW: 0, camH: 0,
               maskW: 1, maskH: 1, maskSel: [1, 0, 0, 0], maskExternal: null, hasScene: false, hasCam: false,
               statsInit: false, t0: performance.now(), depthReady: false };

  function init() {
    const floatOK = !!gl.getExtension('EXT_color_buffer_float');
    const vs = compile(gl, gl.VERTEX_SHADER, VS);
    const progs = {
      depth: program(gl, vs, FS_DEPTH), pstats: program(gl, vs, FS_PSTATS), sstats: program(gl, vs, FS_SSTATS),
      combine: program(gl, vs, FS_COMBINE), main: program(gl, vs, FS_MAIN),
    };
    gl.deleteShader(vs);
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    const vbo = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const sceneTex = makeTex(gl, { mip: true });
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 2, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([16, 16, 20, 255, 0, 0, 0, 255]));
    gl.generateMipmap(gl.TEXTURE_2D);
    const camTex = makeTex(gl, { mip: true });
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([0, 0, 0, 255]));
    gl.generateMipmap(gl.TEXTURE_2D);
    const maskTex = makeTex(gl, { mip: true });
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, 1, 1, 0, gl.RED, gl.UNSIGNED_BYTE, new Uint8Array([0]));
    gl.generateMipmap(gl.TEXTURE_2D);

    const hf = floatOK ? [gl.RGBA16F, gl.RGBA, gl.HALF_FLOAT] : [gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE];
    let pstats = makeTarget(gl, 64, 64, ...hf, true);
    let sstats = makeTarget(gl, 32, 32, ...hf, true);
    let stats = makeTarget(gl, 4, 1, ...hf, false);
    if (!pstats.ok || !stats.ok) {          // very old drivers: 8-bit fallback
      pstats = makeTarget(gl, 64, 64, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, true);
      sstats = makeTarget(gl, 32, 32, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, true);
      stats = makeTarget(gl, 4, 1, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, false);
    }
    for (const t of [stats.tex]) { gl.bindTexture(gl.TEXTURE_2D, t); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST); }
    R = { progs, vao, vbo, sceneTex, camTex, maskTex, pstats, sstats, stats, depthT: null };
    Object.assign(st, { sceneKey: null, camKey: null, maskKey: null, statsInit: false, hasScene: false, depthReady: false });
  }

  function ensureDepthTarget(w, h) {
    if (R.depthT && R.depthT.w === w && R.depthT.h === h) return;
    if (R.depthT) { gl.deleteTexture(R.depthT.tex); gl.deleteFramebuffer(R.depthT.fb); }
    R.depthT = makeTarget(gl, w, h, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, false);
  }

  canvas.addEventListener('webglcontextlost', onLost, false);
  canvas.addEventListener('webglcontextrestored', onRestored, false);
  function onLost(e) { e.preventDefault(); lost = true; R = null; }
  function onRestored() { lost = false; init(); }
  init();

  // ---- uploads ----------------------------------------------------------------------------
  function uploadScene(scene) {
    if (!scene) return false;
    if (isVideo(scene) && scene.readyState < 2) return st.hasScene;
    const [w, h2] = sourceSize(scene);
    if (!w || !h2) return st.hasScene;
    const key = isVideo(scene) ? scene.currentTime + ':' + (scene.currentSrc || scene.src)
      : (typeof HTMLImageElement !== 'undefined' && scene instanceof HTMLImageElement) ? (scene.currentSrc || scene.src) : null;
    if (key !== null && key === st.sceneKey && st.hasScene) return true;
    gl.bindTexture(gl.TEXTURE_2D, R.sceneTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, scene);
    gl.generateMipmap(gl.TEXTURE_2D);
    st.sceneKey = key;
    st.sceneW = w; st.sceneH = Math.floor(h2 / 2);
    st.hasScene = true;
    // depth prefilter
    ensureDepthTarget(st.sceneW, st.sceneH);
    gl.bindFramebuffer(gl.FRAMEBUFFER, R.depthT.fb);
    gl.viewport(0, 0, st.sceneW, st.sceneH);
    const P = R.progs.depth;
    gl.useProgram(P.p);
    gl.uniform1f(P.u.uFlipY, 0);
    gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, R.sceneTex);
    gl.uniform1i(P.u.uScene, 0);
    gl.uniform2f(P.u.uTexel, 1 / st.sceneW, 1 / st.sceneH);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    st.depthReady = true;
    return true;
  }

  function uploadCamera(cam) {
    if (!cam) return false;
    if (isVideo(cam) && cam.readyState < 2) return st.hasCam;
    const [w, h] = sourceSize(cam);
    if (!w || !h) return st.hasCam;
    let key = null;
    if (isVideo(cam)) key = cam.currentTime + ':' + w;
    else if (typeof HTMLImageElement !== 'undefined' && cam instanceof HTMLImageElement) key = cam.currentSrc || cam.src;
    if (key !== null && key === st.camKey && st.hasCam) return true;
    gl.bindTexture(gl.TEXTURE_2D, R.camTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, cam);
    gl.generateMipmap(gl.TEXTURE_2D);
    st.camKey = key; st.camW = w; st.camH = h; st.hasCam = true;
    return true;
  }

  let u8 = null;
  function uploadMask(mask, channel) {
    st.maskExternal = null;
    if (!mask) return false;
    if (typeof WebGLTexture !== 'undefined' && mask instanceof WebGLTexture) {
      st.maskExternal = mask; st.maskSel = [1, 0, 0, 0];
      return true;
    }
    gl.bindTexture(gl.TEXTURE_2D, R.maskTex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    if (mask.data && (mask.data instanceof Uint8Array || mask.data instanceof Float32Array) && !(typeof ImageData !== 'undefined' && mask instanceof ImageData)) {
      if (mask.ready === false) return st.maskKey !== null;
      const key = mask.version !== undefined ? mask.version : null;
      if (key !== null && key === st.maskKey && st.maskW === mask.width) return true;
      let data = mask.data;
      if (data instanceof Float32Array) {
        if (!u8 || u8.length !== data.length) u8 = new Uint8Array(data.length);
        for (let i = 0; i < data.length; i++) u8[i] = data[i] * 255 + 0.5;
        data = u8;
      }
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, mask.width, mask.height, 0, gl.RED, gl.UNSIGNED_BYTE, data);
      gl.generateMipmap(gl.TEXTURE_2D);
      st.maskKey = key; st.maskW = mask.width; st.maskH = mask.height;
      st.maskSel = [1, 0, 0, 0];
      return true;
    }
    // ImageData / canvas / image / bitmap
    const [w, h] = sourceSize(mask);
    if (!w || !h) return false;
    const key = (typeof HTMLImageElement !== 'undefined' && mask instanceof HTMLImageElement) ? (mask.currentSrc || mask.src) : null;
    if (!(key !== null && key === st.maskKey)) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, mask);
      gl.generateMipmap(gl.TEXTURE_2D);
      st.maskKey = key; st.maskW = w; st.maskH = h;
    }
    st.maskSel = channel === 'r' ? [1, 0, 0, 0] : [0, 0, 0, 1];
    return true;
  }

  // ---- geometry helpers -------------------------------------------------------------------
  function fitScale(fit) {
    const ca = canvas.width / Math.max(1, canvas.height), sa = st.sceneW / Math.max(1, st.sceneH);
    if (fit === 'contain') return ca > sa ? [ca / sa, 1, 1] : [1, sa / ca, 1];
    return ca > sa ? [1, sa / ca, 0] : [ca / sa, 1, 0];
  }

  function resize(w, h) {
    w = Math.max(1, Math.round(w)); h = Math.max(1, Math.round(h));
    if (canvas.width !== w || canvas.height !== h) { canvas.width = w; canvas.height = h; }
  }
  function autoSize() {
    const dpr = Math.min(window.devicePixelRatio || 1, maxDpr);
    const cw = canvas.clientWidth, ch = canvas.clientHeight;
    if (cw && ch) resize(cw * dpr, ch * dpr);
  }

  let lastFit = 'cover';
  // ---- render -----------------------------------------------------------------------------
  function render({ scene, camera, mask, params = {} } = {}) {
    if (lost || !R || gl.isContextLost()) return;
    if (autoResize) autoSize();
    const P = { ...DEFAULTS, ...params };
    const depth = clamp(num(P.depth, 0.5), 0, 1), x = clamp(num(P.x, 0.5), -0.5, 1.5);
    const y = clamp(num(P.y, 1), 0, 1.5), scale = clamp(num(P.scale, 0.6), 0.02, 2);
    const thr = clamp(num(P.threshold, 0.5), 0.05, 0.95);
    lastFit = P.fit;

    gl.bindVertexArray(R.vao);
    gl.disable(gl.BLEND);
    const hasScene = uploadScene(scene);
    const hasCam = uploadCamera(camera);
    const chan = P.maskChannel === 'auto' ? 'a' : P.maskChannel;
    const maskNone = P.maskChannel === 'none' || (!mask && P.maskChannel === 'none');
    const hasMask = maskNone ? false : uploadMask(mask, chan);
    const showPerson = hasCam && (hasMask || maskNone);
    const maskTex = st.maskExternal || R.maskTex;
    const msel = maskNone ? [0, 0, 0, 0] : st.maskSel;
    if (!R.depthT) ensureDepthTarget(16, 9);

    const camAspect = hasCam ? st.camW / st.camH : 4 / 3;
    const sceneAspect = st.sceneW / st.sceneH;

    // ---- stats passes (person mean, local scene mean, foot span) ----
    if (showPerson) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, R.pstats.fb);
      gl.viewport(0, 0, 64, 64);
      let p = R.progs.pstats; gl.useProgram(p.p);
      gl.uniform1f(p.u.uFlipY, 0);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, R.camTex); gl.uniform1i(p.u.uCam, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, maskTex); gl.uniform1i(p.u.uMask, 1);
      gl.uniform4fv(p.u.uMaskSel, maskNone ? [0, 0, 0, 0] : msel);
      gl.uniform1f(p.u.uThr, maskNone ? 0 : thr);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindTexture(gl.TEXTURE_2D, null);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, R.pstats.tex); gl.generateMipmap(gl.TEXTURE_2D);

      const ph = scale, pw = scale * camAspect / sceneAspect;
      gl.bindFramebuffer(gl.FRAMEBUFFER, R.sstats.fb);
      gl.viewport(0, 0, 32, 32);
      p = R.progs.sstats; gl.useProgram(p.p);
      gl.uniform1f(p.u.uFlipY, 0);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, R.sceneTex); gl.uniform1i(p.u.uScene, 0);
      const cx = x, cy = y - ph * 0.5;
      gl.uniform4f(p.u.uRect, clamp(cx - pw * 1.2, 0, 1), clamp(cy - ph * 0.75, 0, 1), clamp(cx + pw * 1.2, 0, 1), clamp(cy + ph * 0.75, 0, 1));
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.bindTexture(gl.TEXTURE_2D, R.sstats.tex); gl.generateMipmap(gl.TEXTURE_2D);

      gl.bindFramebuffer(gl.FRAMEBUFFER, R.stats.fb);
      gl.viewport(0, 0, 4, 1);
      p = R.progs.combine; gl.useProgram(p.p);
      gl.uniform1f(p.u.uFlipY, 0);
      gl.activeTexture(gl.TEXTURE0); gl.bindTexture(gl.TEXTURE_2D, R.pstats.tex); gl.uniform1i(p.u.uP, 0);
      gl.activeTexture(gl.TEXTURE1); gl.bindTexture(gl.TEXTURE_2D, R.sstats.tex); gl.uniform1i(p.u.uS, 1);
      gl.activeTexture(gl.TEXTURE2); gl.bindTexture(gl.TEXTURE_2D, maskTex); gl.uniform1i(p.u.uMask, 2);
      gl.uniform1f(p.u.uPLod, 6); gl.uniform1f(p.u.uSLod, 5); gl.uniform1f(p.u.uThr, thr);
      gl.uniform4fv(p.u.uMaskSel, maskNone ? [0, 0, 0, 1] : msel);
      const a = st.statsInit ? 0.12 : 1.0;
      gl.uniform1f(p.u.uAlpha, a);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.disable(gl.BLEND);
      st.statsInit = true;
    }

    // ---- main pass ----
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, canvas.width, canvas.height);
    const p = R.progs.main; gl.useProgram(p.p);
    const u = p.u;
    gl.uniform1f(u.uFlipY, 1);
    const bind = (unit, tex, name) => { gl.activeTexture(gl.TEXTURE0 + unit); gl.bindTexture(gl.TEXTURE_2D, tex); gl.uniform1i(u[name], unit); };
    bind(0, R.sceneTex, 'uScene'); bind(1, R.depthT.tex, 'uDepthF'); bind(2, R.camTex, 'uCam');
    bind(3, maskTex, 'uMask'); bind(4, R.stats.tex, 'uStats');
    const fs = fitScale(P.fit);
    gl.uniform4f(u.uFit, fs[0], fs[1], fs[2], 0);
    gl.uniform4fv(u.uMaskSel, msel);
    gl.uniform1f(u.uMaskNone, maskNone ? 1 : 0);
    gl.uniform2f(u.uMaskTexel, 1 / Math.max(1, st.maskW), 1 / Math.max(1, st.maskH));
    gl.uniform2f(u.uSceneTexel, 1 / st.sceneW, 1 / (st.sceneH * 2));
    gl.uniform1f(u.uSceneAspect, sceneAspect);
    gl.uniform1f(u.uCamAspect, camAspect);
    gl.uniform1f(u.uDepth, depth); gl.uniform1f(u.uX, x); gl.uniform1f(u.uY, y); gl.uniform1f(u.uScale, scale);
    gl.uniform1f(u.uMirror, P.mirror === false ? 0 : 1);
    gl.uniform1f(u.uOpacity, clamp(num(P.opacity, 1), 0, 1));
    gl.uniform1f(u.uThr, thr);
    gl.uniform1f(u.uFeather, clamp(num(P.feather, 0.35), 0, 1));
    gl.uniform1f(u.uColorMatch, clamp(num(P.colorMatch, 0.5), 0, 1));
    gl.uniform1f(u.uWrap, clamp(num(P.lightWrap, 0.35), 0, 1));
    gl.uniform1f(u.uHaze, clamp(num(P.haze, 0.25), 0, 1));
    gl.uniform1f(u.uDof, clamp(num(P.dof, 0.3), 0, 1));
    gl.uniform1f(u.uGrain, clamp(num(P.grain, 0.3), 0, 1));
    gl.uniform1f(u.uShadow, clamp(num(P.shadow, 0.5), 0, 1));
    gl.uniform1f(u.uSoft, clamp(num(P.depthSoftness, 0.02), 0.002, 0.15));
    gl.uniform1f(u.uBottomFade, clamp(num(P.bottomFade, 0.04), 0, 0.3));
    gl.uniform1f(u.uShowDepth, P.showDepth ? 1 : 0);
    gl.uniform1f(u.uHasCam, showPerson ? 1 : 0);
    gl.uniform1f(u.uHasScene, hasScene ? 1 : 0);
    gl.uniform1f(u.uTime, (performance.now() - st.t0) / 1000);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
    for (let i = 4; i >= 0; i--) { gl.activeTexture(gl.TEXTURE0 + i); gl.bindTexture(gl.TEXTURE_2D, null); }
  }

  // ---- coordinate helpers for the UI ------------------------------------------------------
  /** CSS-pixel point relative to the canvas -> normalised scene coords {x, y} (may be outside 0..1). */
  function canvasToScene(px, py) {
    const rect = canvas.getBoundingClientRect();
    const u = px / Math.max(1, rect.width), v = py / Math.max(1, rect.height);
    const [fx, fy] = fitScale(lastFit);
    return { x: (u - 0.5) * fx + 0.5, y: (v - 0.5) * fy + 0.5 };
  }
  /** normalised scene coords -> CSS pixels relative to the canvas. */
  function sceneToCanvas(sx, sy) {
    const rect = canvas.getBoundingClientRect();
    const [fx, fy] = fitScale(lastFit);
    return { x: ((sx - 0.5) / fx + 0.5) * rect.width, y: ((sy - 0.5) / fy + 0.5) * rect.height };
  }
  /** Scene depth (0..1, 1 = near) at normalised scene coords, from the last uploaded frame.
   *  Median of a 5x5 neighbourhood. Synchronous GPU readback: call on interaction, not per frame.
   *  Handy to "stand on the floor": depthAt(x, y - 0.01) gives the floor depth under the feet. */
  function depthAt(sx, sy) {
    if (!R || !R.depthT || !st.depthReady) return null;
    const w = R.depthT.w, h = R.depthT.h;
    const px = clamp(Math.round(sx * w) - 2, 0, w - 5), py = clamp(Math.round(sy * h) - 2, 0, h - 5);
    const buf = new Uint8Array(5 * 5 * 4);
    gl.bindFramebuffer(gl.FRAMEBUFFER, R.depthT.fb);
    gl.readPixels(px, py, 5, 5, gl.RGBA, gl.UNSIGNED_BYTE, buf);   // texel rows: row 0 = top of the frame
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    const vals = []; for (let i = 0; i < 25; i++) vals.push(buf[i * 4 + 1]);
    vals.sort((a, b) => a - b);
    return vals[12] / 255;
  }

  function dispose() {
    canvas.removeEventListener('webglcontextlost', onLost);
    canvas.removeEventListener('webglcontextrestored', onRestored);
    if (!R) return;
    for (const t of [R.sceneTex, R.camTex, R.maskTex, R.pstats.tex, R.sstats.tex, R.stats.tex, R.depthT && R.depthT.tex]) if (t) gl.deleteTexture(t);
    for (const f of [R.pstats.fb, R.sstats.fb, R.stats.fb, R.depthT && R.depthT.fb]) if (f) gl.deleteFramebuffer(f);
    for (const k in R.progs) gl.deleteProgram(R.progs[k].p);
    gl.deleteBuffer(R.vbo); gl.deleteVertexArray(R.vao);
    R = null;
  }

  return { render, resize, dispose, canvasToScene, sceneToCanvas, depthAt, gl, canvas, get sceneSize() { return [st.sceneW, st.sceneH]; } };
}
