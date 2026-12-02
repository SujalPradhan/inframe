// Small WebGL2 helpers shared by the engine and the tools.
// No dependencies. Everything here is synchronous and allocation-light.

export const VERT = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  // one fullscreen triangle, vUv (0,0) bottom-left .. (1,1) top-right
  vec2 p = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  vUv = p;
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}`;

// Opt-in GLSL snippets: write `#include common` / `#include history` in a fragment shader.
export const INCLUDES = {
  common: `
#ifndef INC_COMMON
#define INC_COMMON
const float PI = 3.14159265359;
float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * 0.1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }
vec2 hash22(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973)); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.xx + p3.yz) * p3.zy); }
float vnoise(vec2 p) {
  vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash12(i), hash12(i + vec2(1, 0)), u.x), mix(hash12(i + vec2(0, 1)), hash12(i + vec2(1, 1)), u.x), u.y);
}
float fbm(vec2 p) { float a = 0.5, s = 0.0; for (int i = 0; i < 5; i++) { s += a * vnoise(p); p = p * 2.03 + 17.1; a *= 0.5; } return s; }
// distance from p to segment ab, in the same units as the inputs
float sdSegment(vec2 p, vec2 a, vec2 b) { vec2 pa = p - a, ba = b - a; float h = clamp(dot(pa, ba) / max(dot(ba, ba), 1e-8), 0.0, 1.0); return length(pa - ba * h); }
vec3 rgb2hsv(vec3 c) { vec4 K = vec4(0.0, -1.0 / 3.0, 2.0 / 3.0, -1.0); vec4 p = mix(vec4(c.bg, K.wz), vec4(c.gb, K.xy), step(c.b, c.g)); vec4 q = mix(vec4(p.xyw, c.r), vec4(c.r, p.yzx), step(p.x, c.r)); float d = q.x - min(q.w, q.y); float e = 1.0e-10; return vec3(abs(q.z + (q.w - q.y) / (6.0 * d + e)), d / (q.x + e), q.x); }
vec3 hsv2rgb(vec3 c) { vec3 p = abs(fract(c.xxx + vec3(0.0, 2.0 / 3.0, 1.0 / 3.0)) * 6.0 - 3.0); return c.z * mix(vec3(1.0), clamp(p - 1.0, 0.0, 1.0), c.y); }
// apply a mat3 (as returned by engine.motion.matrix) to a GL uv
vec2 xform(mat3 m, vec2 uv) { return (m * vec3(uv, 1.0)).xy; }
float inside01(vec2 uv) { return step(0.0, uv.x) * step(uv.x, 1.0) * step(0.0, uv.y) * step(uv.y, 1.0); }
#endif
`,
  history: `
#ifndef INC_HISTORY
#define INC_HISTORY
uniform highp sampler2DArray uHistory;
uniform float uHistoryHead;   // layer index of the newest frame
uniform float uHistoryCount;  // number of valid layers (<= uHistorySize)
uniform float uHistorySize;   // total layers in the ring
// framesAgo: 0 = newest frame in the ring; fractional values blend neighbouring frames
vec4 historyAt(vec2 uv, float framesAgo) {
  float f = clamp(framesAgo, 0.0, max(uHistoryCount - 1.0, 0.0));
  float i0 = floor(f), t = f - i0;
  float l0 = mod(uHistoryHead - i0 + uHistorySize, uHistorySize);
  float l1 = mod(uHistoryHead - min(i0 + 1.0, max(uHistoryCount - 1.0, 0.0)) + uHistorySize, uHistorySize);
  return mix(texture(uHistory, vec3(uv, l0)), texture(uHistory, vec3(uv, l1)), t);
}
#endif
`,
};

export const FRAG_PREAMBLE = `#version 300 es
precision highp float;
precision highp int;
precision highp sampler2DArray;
in vec2 vUv;
out vec4 outColor;
`;

/** Expand `#include name` lines and add the standard preamble unless the source has its own #version. */
export function expandFragment(src) {
  let body = src.replace(/^[ \t]*#include[ \t]+<?(\w+)>?[ \t]*$/gm, (m, name) => {
    if (!INCLUDES[name]) throw new Error(`[gl] unknown #include ${name}`);
    return INCLUDES[name];
  });
  if (/^\s*#version/.test(body)) return body.trim();
  return FRAG_PREAMBLE + body;
}

function compile(gl, type, src) {
  const sh = gl.createShader(type);
  gl.shaderSource(sh, src);
  gl.compileShader(sh);
  if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) {
    const log = gl.getShaderInfoLog(sh) || '';
    const numbered = src.split('\n').map((l, i) => `${String(i + 1).padStart(4)}: ${l}`).join('\n');
    gl.deleteShader(sh);
    throw new Error(`[gl] shader compile failed:\n${log}\n${numbered}`);
  }
  return sh;
}

/**
 * Link a program and reflect its uniforms.
 * Returns { program, uniforms: Map(name -> {loc, type, size}) }.
 */
export function createProgram(gl, fragSrc, vertSrc = VERT) {
  const vs = compile(gl, gl.VERTEX_SHADER, vertSrc);
  const fs = compile(gl, gl.FRAGMENT_SHADER, expandFragment(fragSrc));
  const program = gl.createProgram();
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`[gl] program link failed: ${log}`);
  }
  const uniforms = new Map();
  const n = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS);
  for (let i = 0; i < n; i++) {
    const info = gl.getActiveUniform(program, i);
    const name = info.name.replace(/\[0\]$/, '');
    uniforms.set(name, { loc: gl.getUniformLocation(program, info.name), type: info.type, size: info.size });
  }
  return { program, uniforms };
}

const SAMPLER_TYPES = (gl) => ({
  [gl.SAMPLER_2D]: gl.TEXTURE_2D,
  [gl.SAMPLER_2D_ARRAY]: gl.TEXTURE_2D_ARRAY,
  [gl.SAMPLER_3D]: gl.TEXTURE_3D,
  [gl.INT_SAMPLER_2D]: gl.TEXTURE_2D,
  [gl.UNSIGNED_INT_SAMPLER_2D]: gl.TEXTURE_2D,
});

/**
 * Set uniforms on the currently bound program.
 * value forms: number | boolean | number[] | Float32Array | WebGLTexture | {tex} (a target) |
 *              {tex, unit} | {array: WebGLTexture} (sampler2DArray)
 * Unknown / inactive names are ignored (so auto-bound uniforms are free when unused).
 */
export function setUniforms(gl, prog, values, unitStart = 0) {
  const samplerTargets = prog._samplerTargets || (prog._samplerTargets = SAMPLER_TYPES(gl));
  let unit = unitStart;
  for (const name in values) {
    const u = prog.uniforms.get(name);
    if (!u) continue;
    let v = values[name];
    if (v == null) continue;
    const texTarget = samplerTargets[u.type];
    if (texTarget !== undefined) {
      let tex = v, want = unit++;
      if (v.array) tex = v.array;
      else if (v.tex) { tex = v.tex; if (typeof v.unit === 'number') want = v.unit; }
      gl.activeTexture(gl.TEXTURE0 + want);
      gl.bindTexture(texTarget, tex);
      gl.uniform1i(u.loc, want);
      continue;
    }
    if (typeof v === 'boolean') v = v ? 1 : 0;
    switch (u.type) {
      case gl.FLOAT: u.size > 1 ? gl.uniform1fv(u.loc, v) : gl.uniform1f(u.loc, typeof v === 'number' ? v : v[0]); break;
      case gl.FLOAT_VEC2: gl.uniform2fv(u.loc, v); break;
      case gl.FLOAT_VEC3: gl.uniform3fv(u.loc, v); break;
      case gl.FLOAT_VEC4: gl.uniform4fv(u.loc, v); break;
      case gl.INT: case gl.BOOL: u.size > 1 ? gl.uniform1iv(u.loc, v) : gl.uniform1i(u.loc, typeof v === 'number' ? v : v[0]); break;
      case gl.INT_VEC2: case gl.BOOL_VEC2: gl.uniform2iv(u.loc, v); break;
      case gl.INT_VEC3: case gl.BOOL_VEC3: gl.uniform3iv(u.loc, v); break;
      case gl.INT_VEC4: case gl.BOOL_VEC4: gl.uniform4iv(u.loc, v); break;
      case gl.FLOAT_MAT2: gl.uniformMatrix2fv(u.loc, false, v); break;
      case gl.FLOAT_MAT3: gl.uniformMatrix3fv(u.loc, false, v); break;
      case gl.FLOAT_MAT4: gl.uniformMatrix4fv(u.loc, false, v); break;
      default: break;
    }
  }
  return unit;
}

const FORMATS = (gl, halfFloat) => ({
  rgba8: { internal: gl.RGBA8, format: gl.RGBA, type: gl.UNSIGNED_BYTE },
  r8: { internal: gl.R8, format: gl.RED, type: gl.UNSIGNED_BYTE },
  rg8: { internal: gl.RG8, format: gl.RG, type: gl.UNSIGNED_BYTE },
  rgba16f: halfFloat
    ? { internal: gl.RGBA16F, format: gl.RGBA, type: gl.HALF_FLOAT }
    : { internal: gl.RGBA8, format: gl.RGBA, type: gl.UNSIGNED_BYTE, degraded: true },
  r16f: halfFloat
    ? { internal: gl.R16F, format: gl.RED, type: gl.HALF_FLOAT }
    : { internal: gl.R8, format: gl.RED, type: gl.UNSIGNED_BYTE, degraded: true },
});

export function canRenderHalfFloat(gl) {
  return !!(gl.getExtension('EXT_color_buffer_float') || gl.getExtension('EXT_color_buffer_half_float'));
}

export function createTexture(gl, { w = 1, h = 1, format = 'rgba8', filter = 'linear', wrap = 'clamp', mipmap = false, halfFloat = true } = {}) {
  const f = FORMATS(gl, halfFloat)[format] || FORMATS(gl, halfFloat).rgba8;
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texImage2D(gl.TEXTURE_2D, 0, f.internal, w, h, 0, f.format, f.type, null);
  const fl = filter === 'nearest' ? gl.NEAREST : gl.LINEAR;
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mipmap ? gl.LINEAR_MIPMAP_LINEAR : fl);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, fl);
  const wr = wrap === 'repeat' ? gl.REPEAT : wrap === 'mirror' ? gl.MIRRORED_REPEAT : gl.CLAMP_TO_EDGE;
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wr);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wr);
  return { tex, f };
}

/**
 * Render target: { tex, fbo, w, h, format, resize(w, h), clear(rgba), dispose() }.
 * opts.format: 'rgba8' (default) | 'r8' | 'rg8' | 'rgba16f' | 'r16f' (16f falls back to 8-bit when not renderable)
 * opts.mipmap: allocate a mip chain (call gl.generateMipmap yourself after drawing, or target.mips())
 */
export function createTarget(gl, w, h, opts = {}) {
  const halfFloat = opts.halfFloat ?? canRenderHalfFloat(gl);
  const t = { w, h, format: opts.format || 'rgba8', tex: null, fbo: gl.createFramebuffer() };
  const alloc = () => {
    if (t.tex) gl.deleteTexture(t.tex);
    const { tex, f } = createTexture(gl, { ...opts, w: t.w, h: t.h, halfFloat });
    t.tex = tex;
    t.degraded = !!f.degraded;
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const st = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (st !== gl.FRAMEBUFFER_COMPLETE) console.warn('[gl] framebuffer incomplete', st.toString(16), t.format);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  };
  alloc();
  t.resize = (nw, nh) => { if (nw === t.w && nh === t.h) return t; t.w = nw; t.h = nh; alloc(); return t; };
  t.clear = (rgba = [0, 0, 0, 0]) => {
    gl.bindFramebuffer(gl.FRAMEBUFFER, t.fbo);
    gl.disable(gl.SCISSOR_TEST);
    gl.colorMask(true, true, true, true);
    gl.clearColor(rgba[0], rgba[1], rgba[2], rgba[3]);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return t;
  };
  t.mips = () => { gl.bindTexture(gl.TEXTURE_2D, t.tex); gl.generateMipmap(gl.TEXTURE_2D); return t; };
  t.dispose = () => { gl.deleteTexture(t.tex); gl.deleteFramebuffer(t.fbo); t.tex = t.fbo = null; };
  return t;
}

/** Apply a blend mode name. 'none' | 'alpha' | 'premult' | 'add' | 'screen' | 'max' | 'min' | 'multiply' */
export function applyBlend(gl, mode) {
  if (!mode || mode === 'none') { gl.disable(gl.BLEND); return; }
  gl.enable(gl.BLEND);
  switch (mode) {
    case 'alpha': gl.blendEquation(gl.FUNC_ADD); gl.blendFuncSeparate(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA, gl.ONE, gl.ONE_MINUS_SRC_ALPHA); break;
    case 'premult': gl.blendEquation(gl.FUNC_ADD); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA); break;
    case 'add': gl.blendEquation(gl.FUNC_ADD); gl.blendFunc(gl.ONE, gl.ONE); break;
    case 'screen': gl.blendEquation(gl.FUNC_ADD); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_COLOR); break;
    case 'max': gl.blendEquation(gl.MAX); gl.blendFunc(gl.ONE, gl.ONE); break;
    case 'min': gl.blendEquation(gl.MIN); gl.blendFunc(gl.ONE, gl.ONE); break;
    case 'multiply': gl.blendEquation(gl.FUNC_ADD); gl.blendFunc(gl.DST_COLOR, gl.ZERO); break;
    default: gl.disable(gl.BLEND);
  }
}

/** Upload an image/bitmap into a new (or given) TEXTURE_2D, flipped so GL uv (0,0) is the bottom-left. */
export function textureFromImage(gl, img, tex = gl.createTexture(), { flipY = true, mipmap = false } = {}) {
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, flipY);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, img);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, mipmap ? gl.LINEAR_MIPMAP_LINEAR : gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  if (mipmap) gl.generateMipmap(gl.TEXTURE_2D);
  return tex;
}

export function createTextureArray(gl, w, h, layers, { filter = 'linear' } = {}) {
  const tex = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D_ARRAY, tex);
  gl.texStorage3D(gl.TEXTURE_2D_ARRAY, 1, gl.RGBA8, w, h, layers);
  const fl = filter === 'nearest' ? gl.NEAREST : gl.LINEAR;
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MIN_FILTER, fl);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_MAG_FILTER, fl);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D_ARRAY, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return { tex, w, h, layers };
}

function loadImageOnce(url) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'async';
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error(`[gl] failed to load ${url}`));
    img.src = url;
  });
}

// Retries transient network failures (e.g. a reset connection) with backoff before giving up,
// so one flaky request doesn't disable a clip's plates.
export async function loadImage(url, retries = 3) {
  for (let i = 0; ; i++) {
    try { return await loadImageOnce(i ? url + (url.includes('?') ? '&' : '?') + 'r=' + i : url); }
    catch (e) { if (i >= retries) throw e; await new Promise((r) => setTimeout(r, 300 * 2 ** i)); }
  }
}

// ---- tiny mat3 helpers (column-major Float32Array(9), as GLSL mat3 expects) ----
export const mat3 = {
  identity: () => new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]),
  // from a 2x3 row-major affine [a, b, c, d, e, f] (x' = a x + b y + c, y' = d x + e y + f)
  fromAffine: ([a, b, c, d, e, f]) => new Float32Array([a, d, 0, b, e, 0, c, f, 1]),
  mul(A, B) { // A * B
    const o = new Float32Array(9);
    for (let c = 0; c < 3; c++) for (let r = 0; r < 3; r++) {
      o[c * 3 + r] = A[r] * B[c * 3] + A[3 + r] * B[c * 3 + 1] + A[6 + r] * B[c * 3 + 2];
    }
    return o;
  },
  invertAffine(M) {
    const a = M[0], b = M[3], c = M[6], d = M[1], e = M[4], f = M[7];
    const det = a * e - b * d || 1e-9;
    const ia = e / det, ib = -b / det, id = -d / det, ie = a / det;
    return new Float32Array([ia, id, 0, ib, ie, 0, -(ia * c + ib * f), -(id * c + ie * f), 1]);
  },
  apply(M, x, y) { return [M[0] * x + M[3] * y + M[6], M[1] * x + M[4] * y + M[7]]; },
};
