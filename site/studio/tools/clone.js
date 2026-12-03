// Clone — pinch a person or object and drag: a LIVE copy of it peels off your hand and keeps
// moving with the video; release to place it. Up to 8 clones form a crowd.
//
// How it works (all on the GPU, one throttled readback on pinch-down):
//  - pinch-down samples depth around the point and builds a soft matte from "pixels near that depth
//    that differ from the clean plate" (the moving foreground thing), limited to a resizable radius.
//    If nothing moves there (a bench, a car) it falls back to the depth band alone.
//  - a tiny tracker (16x1 float texture, updated on every new video frame) follows the centroid of
//    that matte, so the clone repeats whatever the original does, from wherever you put it.
//  - each clone's window of the current frame is cut out into an atlas tile with a soft matte. The
//    raw matte ("in the depth band AND (differs from the plate OR sticks out of the ground)") is then
//    flood-filled from the tracked centre at half res, so only ONE connected component (the thing you
//    grabbed) survives: stray fragments (a moving mic stand, someone else's jacket) are dropped. If the
//    flood finds nothing (seed in a gap), the raw matte is used as a fallback;
//    the composite pass pastes the tiles with perspective scale (depth at the destination vs the
//    source, coarse ground-depth map read once on pinch-down), a soft contact shadow, and
//    occlusion by scene pixels nearer than the clone.
//  - palm-hold dissolves every clone into dust.
const MAXC = 8;
const TS = 320;                    // atlas tile size
const ATLAS_W = TS * 4, ATLAS_H = TS * 2;
const ROW_H = 108;
const WINDOW = 2.6;                // patch window = WINDOW * radius (video px)
const POOF_S = 0.9;

const COMMON = `
const vec2 VID = vec2(960.0, 540.0);
const float TILE = 320.0;
uniform sampler2D uFrame, uDepth, uPlate;
// depth values are small and compressed (people ~0.15, trees ~0.04, near ground ~1): compare in log space
float dBand(float d, float d0) { return 1.0 - smoothstep(0.38, 0.80, abs(log((d + 0.03) / (d0 + 0.03)))); }
// how far a pixel sticks out of the ground/background at its own image row (uRow = farthest depth per row)
uniform sampler2D uRow;
float stick(vec2 uv, float d) {
  float g = texture(uRow, vec2(0.5, uv.y)).r;
  return smoothstep(0.10, 0.28, log((d + 0.03) / (g + 0.03)));
}
float difAt(vec2 uv) { return length(texture(uFrame, uv).rgb - texture(uPlate, uv).rgb); }
float difStep(float d) { return smoothstep(0.035, 0.10, d); }
// how much a pixel looks like "the moving thing at depth d0" (mode 1: depth band only)
float difBlur(vec2 uv) {
  vec2 px = 2.5 / VID;
  vec3 a = texture(uFrame, uv).rgb + texture(uFrame, uv + vec2(px.x, 0.0)).rgb + texture(uFrame, uv - vec2(px.x, 0.0)).rgb
         + texture(uFrame, uv + vec2(0.0, px.y)).rgb + texture(uFrame, uv - vec2(0.0, px.y)).rgb;
  vec3 b = texture(uPlate, uv).rgb + texture(uPlate, uv + vec2(px.x, 0.0)).rgb + texture(uPlate, uv - vec2(px.x, 0.0)).rgb
         + texture(uPlate, uv + vec2(0.0, px.y)).rgb + texture(uPlate, uv - vec2(0.0, px.y)).rgb;
  return length(a - b) / 5.0;
}
float fgMask(vec2 uv, float d0, float mode) {
  float d = texture(uDepth, uv).r;
  float dm = dBand(d, d0);
  if (dm <= 0.0) return 0.0;
  float df = difStep(difBlur(uv));
  // moving things (they differ from the clean plate) count fully; static things only in 'static' mode
  return dm * max(stick(uv, d), 0.9 * df) * mix(0.3 + 0.7 * df, 1.0, mode);
}
`;

// ---- tracker: per clone 2 texels: A=(cx,cy,d0,cov) B=(sx,sy,mode,0); centre in the pickup frame's GL uv
const UPDATE_FS = `
#include common
${COMMON}
uniform sampler2D uPrev;
uniform mat3 uMinv[8];       // pickup frame uv -> current frame uv
uniform vec4 uPar[8];        // R px, active, init (0 none, 1 fresh, 2 recentre), 0
uniform vec2 uInit[8];
void main() {
  int x = int(gl_FragCoord.x);
  int i = x >> 2;
  int which = x & 3;
  vec4 A = texelFetch(uPrev, ivec2(4 * i, 0), 0);
  vec4 B = texelFetch(uPrev, ivec2(4 * i + 1, 0), 0);
  vec4 E = texelFetch(uPrev, ivec2(4 * i + 2, 0), 0);
  vec4 X = texelFetch(uPrev, ivec2(4 * i + 3, 0), 0);
  vec4 par = uPar[i];
  if (par.y < 0.5) { outColor = which == 0 ? A : (which == 1 ? B : (which == 2 ? E : X)); return; }
  float R = par.x;
  vec2 c = A.xy; float d0 = A.z; float mode = B.z;
  bool fresh = par.z > 0.5 && par.z < 1.5;
  if (par.z > 0.5) c = uInit[i];
  if (fresh) {
    float s = 0.0;
    for (int dy = -2; dy <= 2; dy++) for (int dx = -2; dx <= 2; dx++)
      s += texture(uDepth, c + vec2(float(dx), float(dy)) * 3.0 / VID).r;
    d0 = s / 25.0; mode = 0.0;
  }
  mat3 Mi = uMinv[i];
  float sw = 0.0, sm = 0.0, mx = 0.0, my = 0.0, mxx = 0.0, myy = 0.0, md = 0.0, bot = 9999.0;
  for (int j = 0; j < 12; j++) {
    for (int k = 0; k < 12; k++) {
      vec2 o = (vec2(float(k), float(j)) + 0.5) / 6.0 - 1.0;
      float w = 1.0 - smoothstep(0.6, 1.0, length(o));
      if (w <= 0.0) continue;
      vec2 off = vec2(o.x, o.y * 1.25) * R;     // a little taller than wide: people are
      vec2 uv = xform(Mi, c + off / VID);
      float m = fgMask(uv, d0, fresh ? 0.0 : mode) * inside01(uv) * w;
      sw += w; sm += m;
      mx += m * off.x; my += m * off.y; mxx += m * off.x * off.x; myy += m * off.y * off.y;
      md += m * texture(uDepth, uv).r;
      if (m > 0.45 * w) bot = min(bot, off.y);
    }
  }
  float cov = sm / max(sw, 1e-3);
  float sx = B.x, sy = B.y, bw = B.w;
  if (bot < 9000.0) bw = fresh ? bot : mix(B.w, bot, 0.35);
  else if (fresh) bw = -0.8 * R;
  if (fresh) {
    mode = cov < 0.035 ? 1.0 : 0.0;
    sx = 0.28 * R; sy = 0.3 * R;
  }
  if (mode < 0.5 && sm > 0.9) {
    vec2 mean = vec2(mx, my) / sm;
    float k = fresh ? 0.0 : 0.55;
    c += mean / VID * k;
    float vx = sqrt(max(mxx / sm - mean.x * mean.x, 0.0)), vy = sqrt(max(myy / sm - mean.y * mean.y, 0.0));
    float ks = fresh ? 1.0 : 0.3;
    sx = mix(sx, vx, ks); sy = mix(sy, vy, ks);
    d0 = mix(d0, md / sm, fresh ? 0.0 : 0.08);
  }
  c = clamp(c, vec2(-0.3), vec2(1.3));
  float covS = fresh ? cov : mix(A.w, cov, 0.5);
  // extent of the blob (top / bottom of the person, and sideways for wide things like cars) from three
  // parallel lines, walking out from the centre
  float topE = 0.0, botE = 0.0, sideE = 0.0;
  for (int dir = 0; dir < 4; dir++) {
    float ext = 0.0; int gap = 0;
    float sg = (dir == 0 || dir == 2) ? 1.0 : -1.0;
    for (int st = 0; st < 90; st++) {
      float dist = float(st) * 5.0;
      if (dist > 2.3 * R) break;
      float t = 0.0;
      for (int cx = -1; cx <= 1; cx++) {
        vec2 o = dir < 2 ? vec2(float(cx) * 0.2 * R, sg * dist) : vec2(sg * dist, float(cx) * 0.25 * R);
        vec2 uv = xform(Mi, c + o / VID);
        float d = texture(uDepth, uv).r;
        float dm = dBand(d, d0);
        float df = difStep(difAt(uv));
        float mm = dm * max(stick(uv, d) * mix(0.55 + 0.45 * df, 1.0, mode), 0.9 * df) * inside01(uv);
        t = max(t, mm);
      }
      if (t > 0.4) { ext = dist; gap = 0; } else if (++gap > 7) break;
    }
    if (dir == 0) topE = ext; else if (dir == 1) botE = ext; else sideE = max(sideE, ext);
  }
  topE = clamp(topE + 0.08 * R + 6.0, 0.45 * R, 2.3 * R);
  botE = clamp(botE + 0.08 * R + 6.0, 0.45 * R, 2.3 * R);
  sideE = clamp(sideE + 0.08 * R + 6.0, 0.45 * R, 2.3 * R);
  if (fresh) { E = vec4(0.0, 0.0, topE, botE); X = vec4(sideE, 0.0, 0.0, 0.0); }
  else { E.z = mix(E.z, topE, 0.3); E.w = mix(E.w, botE, 0.3); X.x = mix(X.x, sideE, 0.3); }
  E.x = max(max(E.z + E.w, 2.0 * X.x), 1.2 * R) * 1.06;     // square window side (px)
  E.y = 0.5 * (E.z - E.w);                  // window centre offset above the tracked centre
  if (which == 1) { bw = -E.w; outColor = vec4(sx, sy, mode, bw); }
  else if (which == 2) outColor = E;
  else if (which == 3) outColor = X;
  else outColor = vec4(c, d0, covS);
}`;

// ---- patch: the clone's window of the current frame, premultiplied, with a soft matte
const PATCH_FS = `
#include common
${COMMON}
uniform sampler2D uState;
uniform mat3 uMi;
uniform float uIdx, uR;
uniform vec2 uTile;
float fgSoft(vec2 uv, float d0, float mode) {
  vec2 px = 1.0 / VID;
  float d = texture(uDepth, uv).r;
  d = (d * 2.0 + texture(uDepth, uv + vec2(2.0, 0.0) * px).r + texture(uDepth, uv - vec2(2.0, 0.0) * px).r
     + texture(uDepth, uv + vec2(0.0, 2.0) * px).r + texture(uDepth, uv - vec2(0.0, 2.0) * px).r) / 6.0;
  float dm = dBand(d, d0);
  if (dm <= 0.0) return 0.0;
  float st = stick(uv, d);
  if (mode > 0.5) return dm * max(st, 0.9);
  float c0 = difStep(difAt(uv)) * 2.0;
  for (int k = 0; k < 6; k++) {
    float a = float(k) * 1.0472;
    c0 += difStep(difAt(uv + vec2(cos(a), sin(a)) * 3.0 * px));
  }
  c0 /= 8.0;
  float dfS = smoothstep(0.3, 0.7, c0);
  float dfFill = dfS;
  // pixels that look static: look further around for changed pixels (fills the inside of a dark shirt)
  if (dfS < 0.9) {
    float l = 0.0;
    for (int k = 0; k < 8; k++) {
      float a = float(k) * 0.7854 + 0.3;
      l += difStep(difAt(uv + vec2(cos(a), sin(a)) * 11.0 * px));
    }
    l /= 8.0;
    float f = smoothstep(0.2, 0.5, l);
    if (f < 0.9) {
      float l2 = 0.0;
      for (int k = 0; k < 8; k++) {
        float a = float(k) * 0.7854 + 0.6;
        l2 += difStep(difAt(uv + vec2(cos(a), sin(a)) * 24.0 * px));
      }
      f = max(f, smoothstep(0.2, 0.5, l2 / 8.0));
    }
    dfFill = max(dfS, f);
  }
  // difference-from-plate OR sticking out of the ground: a seated/still subject barely differs from the
  // plate, so its static parts count too; the connectivity pass below removes what is not attached
  float base = max(dfS, st * (0.55 + 0.45 * dfFill));
  return smoothstep(0.3, 0.6, dm * base);
}
void main() {
  vec2 pu = (gl_FragCoord.xy - uTile) / TILE;
  int i = int(uIdx + 0.5);
  vec4 A = texelFetch(uState, ivec2(4 * i, 0), 0);
  vec4 B = texelFetch(uState, ivec2(4 * i + 1, 0), 0);
  vec4 E = texelFetch(uState, ivec2(4 * i + 2, 0), 0);
  vec2 off = (pu - 0.5) * E.x + vec2(0.0, E.y);
  vec2 uv = xform(uMi, A.xy + off / VID);
  float edge = smoothstep(0.0, 0.07, min(min(pu.x, 1.0 - pu.x), min(pu.y, 1.0 - pu.y)));
  float m = fgSoft(uv, A.z, B.z) * edge * inside01(uv);
  outColor = vec4(texture(uFrame, uv).rgb, m);
}`;

// ---- connectivity: max-propagation flood from the tracked centre at half res (jump steps with a
// line-of-sight check, never across tiles). r = connected to the seed (1) or not (0).
const CONN_FS = `
uniform sampler2D uPrev, uSrc, uState;
uniform float uStep;
uniform int uInit;
const vec2 HALF = vec2(${ATLAS_W / 2}.0, ${ATLAS_H / 2}.0);
const float HT = ${TS / 2}.0;
// half-res sample of the raw matte (bilinear = 2x2 average, so 1px wires get weak and do not bridge)
float allowedAt(vec2 p) { return smoothstep(0.35, 0.65, textureLod(uSrc, p / HALF, 0.0).a); }
void main() {
  vec2 p = gl_FragCoord.xy;
  vec2 tile = floor(p / HT);
  vec2 lo = tile * HT, hi = lo + HT;
  float a = allowedAt(p);
  if (uInit == 1) {
    int i = int(tile.x + tile.y * 4.0);
    vec4 E = texelFetch(uState, ivec2(4 * i + 2, 0), 0);
    vec2 sp = lo + vec2(0.5, 0.5 - E.y / max(E.x, 1.0)) * HT;
    float dist = length(p - sp) / HT;
    outColor = vec4((1.0 - smoothstep(0.07, 0.12, dist)) * step(0.5, a), 0.0, 0.0, 1.0);
    return;
  }
  float best = texelFetch(uPrev, ivec2(p), 0).r;
  for (int k = 0; k < 8; k++) {
    ivec2 d = ivec2(k < 3 ? -1 : (k < 5 ? 0 : 1), k == 0 || k == 3 || k == 5 ? -1 : (k == 1 || k == 6 ? 0 : 1));
    if (d == ivec2(0)) continue;
    vec2 q = p + vec2(d) * uStep;
    if (q.x < lo.x || q.y < lo.y || q.x > hi.x || q.y > hi.y) continue;
    float n = texelFetch(uPrev, ivec2(q), 0).r;
    if (n <= best) continue;
    vec2 o = q - p;
    float los = 1.0;
    if (uStep > 1.5) los = min(los, allowedAt(p + o * 0.5));
    if (uStep > 3.5) los = min(los, min(allowedAt(p + o * 0.25), allowedAt(p + o * 0.75)));
    if (uStep > 9.5) los = min(los, min(min(allowedAt(p + o * 0.125), allowedAt(p + o * 0.375)), min(allowedAt(p + o * 0.625), allowedAt(p + o * 0.875))));
    best = max(best, n * smoothstep(0.25, 0.6, los));
  }
  outColor = vec4(best * smoothstep(0.3, 0.6, a), 0.0, 0.0, 1.0);
}`;
const CONN_STEPS = [32, 16, 8, 4, 2, 1, 16, 8, 4, 2, 1, 4, 2, 1];

// ---- matte clean-up: erode (kills specks and plate-difference halos), keep only the part connected to
// the seed, then dilate + tiny blur, and take the colour only from the eroded interior so the old
// background never bleeds into the edge
const ERODE_FS = `
uniform sampler2D uSrc, uConn;
const vec2 ATLAS = vec2(${ATLAS_W}.0, ${ATLAS_H}.0);
void main() {
  vec2 uv = gl_FragCoord.xy / ATLAS;
  vec4 c = texture(uSrc, uv);
  float m = c.a;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
    if (i == 0 && j == 0) continue;
    m = min(m, texture(uSrc, (gl_FragCoord.xy + vec2(float(i), float(j)) * 2.3) / ATLAS).a);
  }
  // connected component (half res, grown by ~1 half-res texel so the edge is not nibbled)
  vec2 h = 1.0 / (ATLAS * 0.5);
  float cn = textureLod(uConn, uv, 0.0).r;
  cn = max(cn, max(max(textureLod(uConn, uv + vec2(h.x, 0.0), 0.0).r, textureLod(uConn, uv - vec2(h.x, 0.0), 0.0).r),
                   max(textureLod(uConn, uv + vec2(0.0, h.y), 0.0).r, textureLod(uConn, uv - vec2(0.0, h.y), 0.0).r)));
  cn = smoothstep(0.3, 0.7, cn);
  // fallback: the flood found nothing in this tile (seed fell in a gap) -> keep the raw matte.
  // mip 5 of the half-res connectivity = 32x32 blocks, a tile is exactly 5x5 of them
  ivec2 t0 = ivec2(floor(gl_FragCoord.xy / ${TS}.0)) * 5;
  float any = 0.0;
  for (int j = 0; j < 3; j++) for (int i = 0; i < 3; i++) any = max(any, texelFetch(uConn, t0 + ivec2(i * 2, j * 2), 5).r);
  for (int j = 0; j < 2; j++) for (int i = 0; i < 2; i++) any = max(any, texelFetch(uConn, t0 + ivec2(i * 2 + 1, j * 2 + 1), 5).r);
  cn = mix(1.0, cn, smoothstep(0.0005, 0.004, any));
  outColor = vec4(c.rgb, m * cn);
}`;
const DILATE_FS = `
uniform sampler2D uSrc;
const vec2 ATLAS = vec2(${ATLAS_W}.0, ${ATLAS_H}.0);
float dil(vec2 p) {
  float m = 0.0;
  for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++)
    m = max(m, texture(uSrc, (p + vec2(float(i), float(j)) * 2.3) / ATLAS).a);
  return m;
}
void main() {
  vec2 p = gl_FragCoord.xy;
  float a = (dil(p) * 2.0 + dil(p + vec2(1.0, 0.0)) + dil(p - vec2(1.0, 0.0)) + dil(p + vec2(0.0, 1.0)) + dil(p - vec2(0.0, 1.0))) / 6.0;
  a = smoothstep(0.2, 0.8, a);
  vec3 s = vec3(0.0); float ws = 0.0;
  for (int j = -2; j <= 2; j++) for (int i = -2; i <= 2; i++) {
    vec4 t = texture(uSrc, (p + vec2(float(i), float(j)) * 1.8) / ATLAS);
    float w = t.a * t.a;
    s += t.rgb * w; ws += w;
  }
  vec4 c0 = texture(uSrc, p / ATLAS);
  vec3 rgb = ws > 0.02 ? mix(s / ws, c0.rgb, smoothstep(0.35, 0.85, c0.a)) : c0.rgb;
  outColor = vec4(rgb * a, a);
}`;

// ---- farthest depth along each image row (the ground / background profile)
const ROW_FS = `
uniform sampler2D uDepth;
void main() {
  float mn = 1.0;
  for (int i = 0; i < 40; i++) mn = min(mn, texture(uDepth, vec2((float(i) + 0.5) / 40.0, vUv.y)).r);
  outColor = vec4(mn, 0.0, 0.0, 1.0);
}`;

// ---- composite
const COMPOSITE_FS = `
#include common
${COMMON}
uniform sampler2D uInput, uAtlas, uState, uHands;
uniform float uLive;
uniform mat3 uMinv[8];
uniform vec4 uC0[8];   // dest anchor (GL uv), scale, appear
uniform vec4 uC1[8];   // flip, depth ratio, lift, poof
uniform vec4 uC2[8];   // pickup point now (GL uv), radius px, landing puff 1..0
uniform float uOrd[8];
uniform float uN;
uniform float uTime;
const vec2 ATLAS = vec2(${ATLAS_W}.0, ${ATLAS_H}.0);
void main() {
  vec2 uv = vUv;
  vec3 col = texture(uInput, uv).rgb;
  for (int k = 0; k < 8; k++) {
    if (float(k) >= uN) break;
    int i = int(uOrd[k] + 0.5);
    vec4 c0 = uC0[i], c1 = uC1[i], c2 = uC2[i];
    float appear = c0.w;
    if (appear <= 0.002) continue;
    float lift = c1.z, poof = c1.w, R = c2.z;
    float s = c0.z * (1.0 + 0.05 * lift);
    vec4 A = texelFetch(uState, ivec2(4 * i, 0), 0);
    vec4 B = texelFetch(uState, ivec2(4 * i + 1, 0), 0);
    vec4 E = texelFetch(uState, ivec2(4 * i + 2, 0), 0);
    vec2 cCur = xform(uMinv[i], A.xy);
    vec2 centerDest = c0.xy + (cCur - c2.xy) * s;
    float present = smoothstep(0.008, 0.05, A.w);

    // contact shadow under the feet
    float cut = smoothstep(0.7, 0.92, -B.w / (1.25 * R));
    vec2 feet = centerDest + vec2(0.0, B.w * s / VID.y);
    feet += vec2(lift * 9.0, -lift * 7.0) / VID;
    vec2 pxp = (uv - feet) * VID;
    float rx = max(1.5 * B.x, 0.2 * R) * s * (1.0 + 0.3 * lift);
    float ry = rx * 0.28;
    vec2 q = pxp / vec2(rx, ry);
    float e = dot(q, q);
    float sh = exp(-e * 1.3) * 0.62 + exp(-e * 7.0) * 0.5;
    col *= 1.0 - clamp(sh * 0.62 * appear * present * (1.0 - 0.4 * lift) * (1.0 - poof) * (1.0 - 0.7 * cut), 0.0, 0.85);

    // little dust ring where it lands
    float land = c2.w;
    if (land > 0.0) {
      float t = 1.0 - land;
      vec2 q2 = pxp / (vec2(rx, ry * 1.5) * (1.0 + 1.6 * t));
      float rr = length(q2);
      float puffs = 0.55 + 0.45 * vnoise(pxp * 0.13 + vec2(float(i) * 7.0, 0.0));
      float ringv = smoothstep(0.32, 0.0, abs(rr - 1.0)) * land * land * puffs;
      col = mix(col, vec3(0.86, 0.82, 0.74), clamp(ringv * 0.55 * appear * present, 0.0, 0.6));
    }

    // body
    vec2 base = centerDest + vec2(0.0, lift * 16.0 / VID.y);
    vec2 rel = (uv - base) * VID / s;
    rel.x *= c1.x;
    float S = E.x;
    vec2 pu = 0.5 + (rel - vec2(0.0, E.y)) / S;
    if (pu.x < 0.015 || pu.x > 0.985 || pu.y < 0.015 || pu.y > 0.985) continue;
    vec2 tile = vec2(mod(float(i), 4.0), floor(float(i) / 4.0)) * TILE;
    vec2 tuv = (tile + pu * TILE) / ATLAS;
    vec4 pc = texture(uAtlas, tuv);
    float a = pc.a;
    float glow = 0.0;
    float hl = max(lift, land * land * smoothstep(0.0, 0.08, 1.0 - land));
    if (hl > 0.02) {
      vec2 o = vec2((3.5 + 5.0 * land) / S);
      float mx = max(max(texture(uAtlas, tuv + vec2(o.x, 0.0) * TILE / ATLAS).a, texture(uAtlas, tuv - vec2(o.x, 0.0) * TILE / ATLAS).a),
                     max(texture(uAtlas, tuv + vec2(0.0, o.y) * TILE / ATLAS).a, texture(uAtlas, tuv - vec2(0.0, o.y) * TILE / ATLAS).a));
      glow = clamp(mx - a, 0.0, 1.0) * hl;
    }
    // dissolve into dust
    float dust = 0.0;
    float keep = 1.0;
    if (poof > 0.0) {
      float n = fbm(pu * 7.0 + float(i) * 3.1);
      keep = 1.0 - smoothstep(n - 0.1, n + 0.1, poof * 1.3 - 0.15);
      vec2 pd = 0.5 + (pu - 0.5) / (1.0 + 0.45 * poof) + vec2(0.0, -0.12 * poof);
      vec2 td = (tile + pd * TILE) / ATLAS;
      float da = (texture(uAtlas, td).a + texture(uAtlas, td + vec2(0.05, 0.0) * TILE / ATLAS).a
                + texture(uAtlas, td - vec2(0.05, 0.0) * TILE / ATLAS).a + texture(uAtlas, td + vec2(0.0, 0.05) * TILE / ATLAS).a
                + texture(uAtlas, td - vec2(0.0, 0.05) * TILE / ATLAS).a) * 0.2;
      float n2 = smoothstep(0.3, 0.7, fbm(pd * 10.0 + vec2(float(i) * 5.0, uTime * 0.6)));
      dust = da * n2 * sin(3.14159 * clamp(poof * 1.05, 0.0, 1.0));
      a *= keep;
    }
    if (a < 0.002 && glow < 0.002 && dust < 0.002) continue;
    // occlusion by nearer scene pixels (fades while the clone is held in your hand)
    float cloneD = (A.z + 0.03) * c1.y * (1.0 + 0.3 * lift);
    vec2 dp = vec2(2.0) / VID;
    float sd = (texture(uDepth, uv).r * 2.0 + texture(uDepth, uv + vec2(dp.x, 0.0)).r + texture(uDepth, uv - vec2(dp.x, 0.0)).r
              + texture(uDepth, uv + vec2(0.0, dp.y)).r + texture(uDepth, uv - vec2(0.0, dp.y)).r) / 6.0;
    float occ = smoothstep(0.2, 0.5, log((sd + 0.03) / cloneD)) * (1.0 - lift);
    float aa = a * appear * (1.0 - occ) * smoothstep(0.015, 0.06, A.w);
    vec3 rgb = pc.rgb / max(pc.a, 1e-3);
    // match the light of the destination: compare the clean plate around the feet there and at the source
    {
      vec2 srcF = cCur + vec2(0.0, B.w) / VID;
      vec2 dstF = centerDest + vec2(0.0, B.w * s) / VID;
      vec3 ls = vec3(0.0), ld = vec3(0.0);
      for (int q = 0; q < 6; q++) {
        vec2 o = vec2(float(q % 3) - 1.0, (q < 3) ? 0.1 : 0.45) * R * 0.8 / VID;
        ls += texture(uPlate, srcF + o).rgb;
        ld += texture(uPlate, dstF + o * s).rgb;
      }
      vec3 gain = pow(clamp((ld + 0.24) / (ls + 0.24), vec3(0.55), vec3(1.6)), vec3(0.8));
      rgb *= mix(vec3(1.0), gain, clamp(1.0 - lift, 0.0, 1.0));
    }
    col = mix(col, rgb, clamp(aa, 0.0, 1.0));
    col += vec3(0.45, 0.82, 1.0) * glow * 0.7 * appear;
    vec3 dustCol = vec3(0.88, 0.84, 0.78) * (0.65 + 0.35 * luma(col) * 1.5);
    col = mix(col, dustCol, clamp(dust * 0.85, 0.0, 1.0));
  }
  col = mix(col, texture(uInput, uv).rgb, texture(uHands, uv).r * uLive);
  outColor = vec4(col, 1.0);
}`;

// ---- overlay: hover silhouette of what you would pick up; tether + rings while a clone is held
const OVERLAY_FS = `
#include common
${COMMON}
uniform vec2 uResolution;
uniform vec2 uCur, uSrc;       // GL uv
uniform float uR, uScale, uHeld, uAlpha, uTime, uPulse, uMirror, uSil;
float ring(float d, float r, float w) { return smoothstep(w + 1.0, 0.0, abs(d - r)); }
void main() {
  vec2 px = vUv * uResolution;
  float k = uResolution.x / 960.0;
  vec2 cur = uCur * uResolution;
  float r = uR * k;
  float d = length(px - cur);
  vec3 tint = vec3(0.55, 0.9, 1.0);
  float a = 0.0; vec3 col = tint;
  if (uHeld < 0.5) {
    // silhouette of what would be picked
    float inside = 1.0 - smoothstep(r * 0.78, r, d);
    if (inside > 0.0) {
      float d0 = 0.0;
      for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) d0 += texture(uDepth, uCur + vec2(float(i), float(j)) * 4.0 / VID).r;
      d0 /= 9.0;
      vec2 e = vec2(2.2) / uResolution;
      float m = fgMask(vUv, d0, 0.0);
      float mn = min(min(fgMask(vUv + vec2(e.x, 0.0), d0, 0.0), fgMask(vUv - vec2(e.x, 0.0), d0, 0.0)),
                     min(fgMask(vUv + vec2(0.0, e.y), d0, 0.0), fgMask(vUv - vec2(0.0, e.y), d0, 0.0)));
      float rim = clamp(m - mn, 0.0, 1.0);
      float sweep = 0.75 + 0.25 * sin(uTime * 4.0 - d * 0.05);
      a = max(a, (m * 0.2 + rim * 0.75 * sweep) * inside * uSil);
    }
    float dash = step(0.5, fract(atan(px.y - cur.y, px.x - cur.x) * 6.0 / 3.14159 * 2.0 + uTime * 0.4));
    a = max(a, ring(d, r, 1.2) * mix(0.55, 0.9, dash));
    a = max(a, smoothstep(5.0, 0.0, abs(d - r)) * 0.12);
    a = max(a, (1.0 - smoothstep(1.2, 2.8, d)) * 0.8);
    float pr = r * (1.0 + uPulse * 0.7);
    a = max(a, ring(d, pr, 1.5) * (1.0 - uPulse) * step(0.001, uPulse) * 0.8);
  } else {
    vec2 src = uSrc * uResolution;
    float ds = length(px - src);
    float rs = r;
    float rd = r * uScale;
    // dashed ring where it came from, a ring around the clone in your hand
    float ang = atan(px.y - src.y, px.x - src.x);
    float dash = step(0.5, fract(ang * 5.0 / 3.14159 + uTime * 0.3));
    a = max(a, ring(ds, rs, 1.1) * 0.5 * dash);
    a = max(a, (1.0 - smoothstep(2.0, 4.5, ds)) * 0.55);
    a = max(a, ring(d, rd, 1.3) * 0.7);
    a = max(a, smoothstep(6.0, 0.0, abs(d - rd)) * 0.12);
    // tether
    float dl = sdSegment(px, src, cur);
    float len = length(cur - src);
    float t = clamp(dot(px - src, cur - src) / max(dot(cur - src, cur - src), 1.0), 0.0, 1.0);
    float td = step(0.5, fract(t * len / 14.0 - uTime * 1.5));
    a = max(a, smoothstep(1.4, 0.0, dl) * 0.55 * td * smoothstep(8.0, 60.0, len));
    if (uMirror > 0.5) {
      vec2 c2 = cur + vec2(rd * 0.0, 0.0);
      a = max(a, ring(length(px - c2), rd * 0.82, 1.0) * 0.35);
    }
  }
  outColor = vec4(col, a * uAlpha);
}`;


// ---- LIVE camera mode: "clone me". We keep our own ring of (colour, person-mask) tiles, because the engine's
// history ring only has colour. A clone is you, ~0.4 s ago, shifted sideways, drawn behind the real you.
const LIVE_N = 2;
const RING_TW = 640, RING_TH = 360, RING_COLS = 5, RING_ROWS = 3, RING_SLOTS = RING_COLS * RING_ROWS;
const RING_W = RING_TW * RING_COLS, RING_H = RING_TH * RING_ROWS;
const RING_WRITE_FS = `
uniform sampler2D uFrame, uPerson;
uniform vec2 uOrigin;
void main() {
  vec2 uv = (gl_FragCoord.xy - uOrigin) / vec2(${RING_TW}.0, ${RING_TH}.0);
  outColor = vec4(texture(uFrame, uv).rgb, texture(uPerson, uv).r);
}`;
const PICK_FS = `
uniform sampler2D uPerson;
uniform vec2 uAt;
void main() {
  float m = 0.0;
  for (int j = -3; j <= 3; j++) for (int i = -3; i <= 3; i++) m += texture(uPerson, uAt + vec2(float(i), float(j)) * 3.0 / vec2(960.0, 540.0)).r;
  outColor = vec4(m / 49.0, 0.0, 0.0, 1.0);
}`;
const LIVE_FS = `
#include common
uniform sampler2D uInput, uRing, uPerson, uHands;
uniform float uLive, uLow;
uniform vec4 uA[${LIVE_N}];      // offset (GL uv), alpha, entrance 1..0
uniform vec4 uS[${LIVE_N}];      // origin px of slot A, slot B
uniform float uT[${LIVE_N}];     // blend A -> B
const vec2 RING = vec2(${RING_W}.0, ${RING_H}.0);
const vec2 TS = vec2(${RING_TW}.0, ${RING_TH}.0);
vec4 slot(vec2 o, vec2 s) {
  return texture(uRing, (o + clamp(s * TS, vec2(0.5), TS - 0.5)) / RING);
}
vec4 lagged(vec2 oa, vec2 ob, float t, vec2 s) {
  return mix(slot(oa, s), slot(ob, s), t);
}
void main() {
  vec3 col = texture(uInput, vUv).rgb;
  float real = smoothstep(0.25, 0.7, texture(uPerson, vUv).r);
  for (int k = 0; k < ${LIVE_N}; k++) {
    vec4 A = uA[k];
    if (A.z <= 0.003) continue;
    vec2 s = vUv - A.xy;
    float ins = inside01(s);
    if (ins <= 0.0) continue;
    vec4 c = lagged(uS[k].xy, uS[k].zw, uT[k], s);
    // soften + slightly shrink the matte so the old background never rims the copy
    vec2 e = 1.6 / TS;
    float m = c.a * 2.0;
    float w = 2.0;
    vec2 d1 = vec2(e.x, 0.0), d2 = vec2(0.0, e.y);
    m += lagged(uS[k].xy, uS[k].zw, uT[k], s + d1).a + lagged(uS[k].xy, uS[k].zw, uT[k], s - d1).a;
    m += lagged(uS[k].xy, uS[k].zw, uT[k], s + d2).a + lagged(uS[k].xy, uS[k].zw, uT[k], s - d2).a;
    w += 4.0;
    if (uLow < 0.5) {
      vec2 d3 = e * 2.2;
      m += lagged(uS[k].xy, uS[k].zw, uT[k], s + d3).a + lagged(uS[k].xy, uS[k].zw, uT[k], s - d3).a;
      m += lagged(uS[k].xy, uS[k].zw, uT[k], s + vec2(d3.x, -d3.y)).a + lagged(uS[k].xy, uS[k].zw, uT[k], s - vec2(d3.x, -d3.y)).a;
      w += 4.0;
    }
    m /= w;
    float a = smoothstep(0.3, 0.72, m) * ins * A.z;
    vec3 rgb = c.rgb;
    // entrance: a faint cool shimmer that settles, then it is just another you
    float en = A.w;
    rgb = mix(rgb, rgb * vec3(0.9, 1.05, 1.2) + 0.1 * en, en * 0.6);
    col = mix(col, rgb, a * (1.0 - real));
  }
  // the hand doing the gesture stays the real, live one
  col = mix(col, texture(uInput, vUv).rgb, texture(uHands, vUv).r * uLive);
  outColor = vec4(col, 1.0);
}`;

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="8.5" cy="6.8" r="2.6"/><path d="M3.5 19v-3.4a5 5 0 0 1 10 0V19"/><path d="M15.2 5.2a2.3 2.3 0 1 1 0 4.4" stroke-dasharray="2.2 2.2"/><path d="M16.5 12.2a4.5 4.5 0 0 1 4 4.4V19" stroke-dasharray="2.2 2.2"/></svg>';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export default {
  id: 'clone',
  name: 'Clone',
  icon: ICON,
  tagline: 'Pull a live copy anywhere',
  hints: [
    { gesture: 'pinch-drag', text: 'Pinch and drag a copy', mouse: 'Drag to pull a copy' },
    { gesture: 'two-hand', text: 'Spread hands to resize', mouse: 'Scroll to resize' },
    { gesture: 'palm', text: 'Hold palm to clear', mouse: 'Press Z to clear' },
  ],
  create(engine, ctx) {
    const W = engine.size.w, H = engine.size.h;
    const gl = ctx.gl;
    const params = [
      { id: 'size', label: 'Pick-up size', min: 60, max: 460, step: 1, value: 300 },
      { id: 'mirror', label: 'Mirror copies (0/1)', min: 0, max: 1, step: 1, value: 0 },
    ];
    const P = (id) => params.find((p) => p.id === id).value;
    const now = () => performance.now() / 1000;

    let atlas = null, scrA = null, scrB = null, state = null, rowT = null, rowFid = -1, conn = null;
    const rowBuf = new Uint8Array(ROW_H * 4);
    let haveMap = false;
    const clones = Array.from({ length: MAXC }, (_, i) => ({ i, used: false }));
    let held = null, hover = null, pulse = 0, sizeAtTwo = 300;
    let lastFid = -1, lastFrame = 0, lastR = 0, needAll = false;

    // ---- live camera mode state
    let ring = null, liveT = null, pickT = null;
    const ringTs = new Float64Array(RING_SLOTS);
    let ringHead = -1, ringCount = 0, ringFid = -1;
    const live = Array.from({ length: LIVE_N }, (_, i) => ({ i, used: false }));
    let lheld = null;
    const isLive = () => engine.source === 'camera' && !!engine.tex.person;
    const liveUsed = () => live.some((l) => l.used);

    function pushRing(c) {
      if (!isLive()) return;
      if (!ring) {
        ring = c.target(RING_W, RING_H, { format: 'rgba8' });
        liveT = c.target(W, H, { format: 'rgba8' });
        pickT = c.target(1, 1, { format: 'rgba8', filter: 'nearest' });
      }
      if (c.frameId === ringFid) return;
      ringFid = c.frameId;
      ringHead = (ringHead + 1) % RING_SLOTS;
      ringCount = Math.min(ringCount + 1, RING_SLOTS);
      ringTs[ringHead] = now();
      const ox = (ringHead % RING_COLS) * RING_TW, oy = Math.floor(ringHead / RING_COLS) * RING_TH;
      c.draw(c.program(RING_WRITE_FS), { uFrame: engine.tex.frame, uPerson: engine.tex.person, uOrigin: [ox, oy] },
        ring, { scissor: [ox, oy, RING_TW, RING_TH], blend: 'none' });
    }
    // is there a person under the pinch? (one 1x1 readback on pinch-down)
    function onPerson(c, x, y) {
      pushRing(c);
      c.draw(c.program(PICK_FS), { uPerson: engine.tex.person, uAt: [x, 1 - y] }, pickT);
      const b = new Uint8Array(4);
      gl.bindFramebuffer(gl.FRAMEBUFFER, pickT.fbo);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, b);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      return b[0] / 255 > 0.45;
    }
    function startLive(ev) {
      let s = live.find((l) => !l.used);
      if (!s) s = live.filter((l) => l !== lheld).sort((a, b) => a.born - b.born)[0];
      Object.assign(s, { used: true, born: now(), p0: { x: ev.x, y: ev.y }, off: { x: 0, y: 0 }, target: { x: 0, y: 0 },
        appear: 0, fade: 1, dying: false, held: true, moved: false, lagS: 0.38 + 0.14 * s.i });
      lheld = s;
    }
    function releaseLive() {
      const l = lheld; lheld = null;
      if (!l) return;
      l.held = false;
      if (!l.moved) l.dying = true;
    }
    function killLive() {
      lheld = null;
      let n = 0;
      for (const l of live) if (l.used && !l.dying) { l.held = false; l.dying = true; l.delay = n++ * 0.12; }
    }
    function simulateLive(dt) {
      for (const l of live) {
        if (!l.used) continue;
        if (l.held) {
          const k = 1 - Math.exp(-dt * 9);          // easy, slightly slow: it steps out of you
          l.off.x += (l.target.x - l.off.x) * k;
          l.off.y += (l.target.y - l.off.y) * k;
        }
        const dist = Math.abs(l.off.x) * W;
        const want = l.dying ? 0 : 1;
        if (l.dying && l.delay > 0) { l.delay -= dt; continue; }
        const sp = l.dying ? 1 / 0.7 : 1 / 0.5;
        const target = want * clamp((dist - 10) / 70, 0, 1);
        l.appear += clamp(target - l.appear, -sp * dt, sp * dt);
        if (l.dying && l.appear <= 0.002) l.used = false;
      }
    }
    const _ua = new Float32Array(LIVE_N * 4), _us = new Float32Array(LIVE_N * 4), _ut = new Float32Array(LIVE_N);
    function renderLive(c, target, input) {
      const t = now();
      for (const l of live) {
        const k = l.i * 4;
        if (!l.used || ringCount === 0) { _ua[k + 2] = 0; continue; }
        // newest slot that is at least lagS old (A), and the next newer one (B)
        const want = t - l.lagS;
        let a = ringHead, found = false;
        for (let n = 0; n < ringCount; n++) {
          const idx = (ringHead - n + RING_SLOTS) % RING_SLOTS;
          a = idx;
          if (ringTs[idx] <= want) { found = true; break; }
        }
        let b = a, f = 0;
        if (found && a !== ringHead) {
          b = (a + 1) % RING_SLOTS;
          f = clamp((want - ringTs[a]) / Math.max(ringTs[b] - ringTs[a], 1e-3), 0, 1);
        }
        const e = l.appear * l.appear * (3 - 2 * l.appear);
        _ua[k] = l.off.x; _ua[k + 1] = -l.off.y; _ua[k + 2] = e; _ua[k + 3] = 1 - e;
        _us[k] = (a % RING_COLS) * RING_TW; _us[k + 1] = Math.floor(a / RING_COLS) * RING_TH;
        _us[k + 2] = (b % RING_COLS) * RING_TW; _us[k + 3] = Math.floor(b / RING_COLS) * RING_TH;
        _ut[l.i] = f;
      }
      c.draw(c.program(LIVE_FS), {
        uInput: input, uRing: ring.tex, uPerson: engine.tex.person, uHands: engine.tex.hands,
        uA: _ua, uS: _us, uT: _ut, uLow: engine.quality === 'low' ? 1 : 0,
      }, target);
    }

    function ensure() {
      if (atlas) return;
      atlas = ctx.target(ATLAS_W, ATLAS_H, { format: 'rgba8' });
      scrA = ctx.target(ATLAS_W, ATLAS_H, { format: 'rgba8' });
      scrB = ctx.target(ATLAS_W, ATLAS_H, { format: 'rgba8' });
      state = [0, 1].map(() => ctx.target(MAXC * 4, 1, { format: 'rgba16f', filter: 'nearest' }));
      rowT = ctx.target(1, ROW_H, { format: 'rgba8' });
      conn = [0, 1].map(() => ctx.target(ATLAS_W / 2, ATLAS_H / 2, { format: 'r8', mipmap: true }));
      conn.forEach((t) => { t.clear([0, 0, 0, 1]); t.mips(); });
    }
    function refreshRow() {
      if (rowFid === engine.frameId) return;
      rowFid = engine.frameId;
      ctx.draw(ctx.program(ROW_FS), { uDepth: engine.tex.depth }, rowT);
    }

        // ---- ground-depth profile per image row (one tiny readback per pinch-down), for perspective
    function readMap() {
      rowFid = -1; refreshRow();
      gl.bindFramebuffer(gl.FRAMEBUFFER, rowT.fbo);
      gl.readPixels(0, 0, 1, ROW_H, gl.RGBA, gl.UNSIGNED_BYTE, rowBuf);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      haveMap = true;
    }
    // farthest depth in the row at y (top-left video space 0..1), linear
    function mapAt(y) {
      if (!haveMap) return 0.1;
      const f = clamp((1 - clamp(y, 0, 1)) * ROW_H - 0.5, 0, ROW_H - 1.001);
      const i = Math.floor(f), t = f - i;
      return (rowBuf[i * 4] * (1 - t) + rowBuf[(i + 1) * 4] * t) / 255;
    }

    function targetScale(cl) {
      const gd = mapAt(cl.dest.y + 0.25 * cl.R / H);
      const sd = (gd + 0.03) / (cl.gSrc + 0.03);
      const sy = Math.exp(0.5 * (cl.dest.y - cl.p0.y));
      cl.gd = gd;
      return clamp(Math.pow(clamp(sd, 0.25, 4), 0.65) * Math.pow(sy, 0.5) * cl.user, 0.28, 2.0);
    }

    function pickSlot() {
      let s = clones.find((c) => !c.used);
      if (!s) { s = clones.filter((c) => c !== held).sort((a, b) => a.born - b.born)[0]; }
      return s;
    }

    function startClone(ev) {
      ensure();
      refreshRow();
      const cl = pickSlot();
      readMap();
      Object.assign(cl, {
        used: true, born: now(), p0: { x: ev.x, y: ev.y }, f0: engine.motion.frameIndex,
        R: P('size') / 2, dest: { x: ev.x, y: ev.y }, destFrame: engine.motion.frameIndex,
        scale: 1, user: 1, lift: 0, liftV: 0, appear: 1, poof: 0, poofDelay: 0, poofSpeed: 1,
        flip: P('mirror') >= 0.5 ? -1 : 1, moved: false, held: true, init: 1, land: 0,
        target: { x: ev.x, y: ev.y }, gd: 0, dying: false, sTarget: 1,
      });
      cl.gSrc = mapAt(ev.y + 0.25 * cl.R / H);
      cl.gd = cl.gSrc;
      held = cl; pulse = 1; needAll = true;
    }

    function release(ev) {
      const cl = held; held = null;
      if (!cl) return;
      cl.held = false;
      cl.land = 1;
      if (!cl.moved) { cl.dying = true; cl.poofSpeed = 4; cl.land = 0; }   // a tap: no copy
    }

    function killAll() {
      held = null;
      let n = 0;
      for (const cl of clones) if (cl.used && !cl.dying) { cl.held = false; cl.dying = true; cl.poofSpeed = 1; cl.poofDelay = n++ * 0.07; }
    }

    // ---- per-frame simulation of the CPU side
    function simulate(dt) {
      for (const cl of clones) {
        if (!cl.used) continue;
        if (cl.held) {
          const k = 1 - Math.exp(-dt * 24);
          cl.dest.x += (cl.target.x - cl.dest.x) * k;
          cl.dest.y += (cl.target.y - cl.dest.y) * k;
          cl.destFrame = engine.motion.frameIndex;
          cl.liftV += (1 - cl.lift) * 320 * dt - cl.liftV * 18 * dt;
          cl.lift += cl.liftV * dt;
        } else {
          cl.liftV += (0 - cl.lift) * 380 * dt - cl.liftV * 17 * dt;
          cl.lift += cl.liftV * dt;
          if (Math.abs(cl.lift) < 0.002 && Math.abs(cl.liftV) < 0.02) { cl.lift = 0; cl.liftV = 0; }
        }
        if (cl.held || Math.abs(cl.scale - cl.sTarget) > 1e-3) {
          cl.sTarget = targetScale(cl);
          cl.scale += (cl.sTarget - cl.scale) * (1 - Math.exp(-dt * (cl.held ? 14 : 10)));
        }
        if (cl.land > 0) cl.land = Math.max(0, cl.land - dt / 0.75);
        if (cl.dying) {
          if (cl.poofDelay > 0) cl.poofDelay -= dt;
          else cl.poof += dt / POOF_S * cl.poofSpeed;
          if (cl.poof >= 1) { cl.used = false; cl.dying = false; }
        }
      }
    }

    const inst = {
      params,
      setParam(id, v) { const p = params.find((x) => x.id === id); if (p) p.value = v; },
      activate() {},
      deactivate() { if (held) release(null); releaseLive(); hover = null; },
      onPointer(ev) {
        if (ev.type === 'hover') hover = ev;
        else if (ev.type === 'down') {
          hover = ev;
          if (isLive() && onPerson(ctx, ev.x, ev.y)) startLive(ev); else startClone(ev);
        } else if (ev.type === 'move') {
          hover = ev;
          if (lheld) {
            lheld.target.x = ev.x - lheld.p0.x; lheld.target.y = clamp((ev.y - lheld.p0.y) * 0.4, -0.12, 0.12);
            if (Math.abs(ev.x - lheld.p0.x) * W > 14) lheld.moved = true;
          }
          if (held) {
            held.target.x = ev.x; held.target.y = ev.y;
            if (Math.hypot((ev.x - held.p0.x) * W, (ev.y - held.p0.y) * H) > 14) held.moved = true;
          }
        } else if (ev.type === 'up') {
          if (lheld) { if (!ev.cancelled) { lheld.target.x = ev.x - lheld.p0.x; lheld.target.y = clamp((ev.y - lheld.p0.y) * 0.4, -0.12, 0.12); } releaseLive(); }
          if (held && !ev.cancelled) { held.target.x = ev.x; held.target.y = ev.y; }
          release(ev);
        }
      },
      onGesture(ev) {
        const p = params[0];
        if (ev.type === 'palm-hold') inst.reset();
        else if (ev.type === 'wheel') {
          if (held) held.user = clamp(held.user * Math.pow(1.1, -ev.delta), 0.4, 2.6);
          else p.value = Math.round(clamp(p.value * Math.pow(1.12, -ev.delta), p.min, p.max));
        } else if (ev.type === 'twohand-start') sizeAtTwo = p.value;
        else if (ev.type === 'twohand-move') p.value = Math.round(clamp(sizeAtTwo * ev.scale, p.min, p.max));
      },
      isActiveLayer() { return clones.some((c) => c.used) || liveUsed(); },
      render(c) {
        const clipOn = clones.some((x) => x.used);
        let src = c.input;
        if (liveUsed()) {
          if (!isLive()) { for (const l of live) l.used = false; lheld = null; }
          else {
            pushRing(c);
            simulateLive(Math.min(c.dt, 0.05));
            if (liveUsed() && ring) {
              renderLive(c, clipOn ? liveT : c.output, c.input);
              if (!clipOn) return;
              src = liveT.tex;
            }
          }
        }
        if (!clipOn) { c.copy(c.input, c.output); return; }
        ensure();
        refreshRow();
        const cur = engine.motion.frameIndex;
        if (cur < lastFrame - 3) {
          // the clip looped: put the trackers back on their pickup points
          for (const cl of clones) if (cl.used && !cl.init) cl.init = 2;
        }
        lastFrame = cur;
        simulate(Math.min(c.dt, 0.05));

        const newFrame = c.frameId !== lastFid;
        lastFid = c.frameId;
        const used = clones.filter((x) => x.used);
        const anyInit = used.some((x) => x.init);
        const Rsum = used.reduce((s, x) => s + x.R, 0);

        const minv = new Float32Array(MAXC * 9);
        const par = new Float32Array(MAXC * 4), init = new Float32Array(MAXC * 2);
        const c0 = new Float32Array(MAXC * 4), c1 = new Float32Array(MAXC * 4), c2 = new Float32Array(MAXC * 4);
        const mats = [];
        for (const cl of clones) {
          const m = cl.used ? engine.motion.matrix(cl.f0, cur) : engine.motion.matrix(cur, cur);
          mats[cl.i] = m; minv.set(m, cl.i * 9);
          if (!cl.used) continue;
          par[cl.i * 4] = cl.R; par[cl.i * 4 + 1] = 1; par[cl.i * 4 + 2] = cl.init;
          init[cl.i * 2] = cl.p0.x; init[cl.i * 2 + 1] = 1 - cl.p0.y;
          const dn = engine.motion.mapPoint(cl.dest.x, cl.dest.y, cl.destFrame, cur);
          const pn = engine.motion.mapPoint(cl.p0.x, cl.p0.y, cl.f0, cur);
          cl.destNow = dn;
          const pk = cl.i * 4;
          c0[pk] = dn[0]; c0[pk + 1] = 1 - dn[1]; c0[pk + 2] = cl.scale; c0[pk + 3] = cl.appear;
          c1[pk] = cl.flip; c1[pk + 1] = (cl.gd + 0.03) / (cl.gSrc + 0.03); c1[pk + 2] = Math.max(cl.lift, 0); c1[pk + 3] = clamp(cl.poof, 0, 1);
          c2[pk] = pn[0]; c2[pk + 1] = 1 - pn[1]; c2[pk + 2] = cl.R; c2[pk + 3] = Math.max(0, cl.land || 0);
        }

        if (newFrame || anyInit || needAll || Rsum !== lastR) {
          c.draw(c.program(UPDATE_FS), {
            uPrev: state[0].tex, uMinv: minv, uPar: par, uInit: init,
            uFrame: engine.tex.frame, uDepth: engine.tex.depth, uPlate: engine.tex.plate, uRow: rowT.tex,
          }, state[1]);
          state.reverse();
          const pp = c.program(PATCH_FS), erodeP = c.program(ERODE_FS), dilateP = c.program(DILATE_FS), connP = c.program(CONN_FS);
          for (const cl of used) {
            const tx = (cl.i % 4) * TS, ty = Math.floor(cl.i / 4) * TS;
            c.draw(pp, {
              uState: state[0].tex, uMi: mats[cl.i], uIdx: cl.i, uR: cl.R, uTile: [tx, ty],
              uFrame: engine.tex.frame, uDepth: engine.tex.depth, uPlate: engine.tex.plate, uRow: rowT.tex,
            }, scrA, { scissor: [tx, ty, TS, TS] });
          }
          // one connected component per tile (all tiles at once, half res)
          let ca = conn[0], cb = conn[1];
          c.draw(connP, { uPrev: cb.tex, uSrc: scrA.tex, uState: state[0].tex, uStep: 1, uInit: 1 }, ca);
          for (const st of CONN_STEPS) {
            c.draw(connP, { uPrev: ca.tex, uSrc: scrA.tex, uState: state[0].tex, uStep: st, uInit: 0 }, cb);
            [ca, cb] = [cb, ca];
          }
          ca.mips();
          for (const cl of used) {
            const tx = (cl.i % 4) * TS, ty = Math.floor(cl.i / 4) * TS;
            const sc = { scissor: [tx, ty, TS, TS] };
            c.draw(erodeP, { uSrc: scrA.tex, uConn: ca.tex }, scrB, sc);
            c.draw(dilateP, { uSrc: scrB.tex }, atlas, sc);
            cl.init = 0;
          }
          needAll = false; lastR = Rsum;
        }

        const order = used.slice().sort((a, b) => a.destNow[1] - b.destNow[1]);   // far (top of frame) first
        const ord = new Float32Array(MAXC);
        order.forEach((cl, k) => { ord[k] = cl.i; });
        c.draw(c.program(COMPOSITE_FS), {
          uInput: src, uHands: engine.tex.hands, uAtlas: atlas.tex, uState: state[0].tex, uDepth: engine.tex.depth, uPlate: engine.tex.plate,
          uMinv: minv, uC0: c0, uC1: c1, uC2: c2, uOrd: ord, uN: order.length, uTime: c.time,
        });
      },
      overlay(c) {
        pushRing(c);
        const p = engine.input.primary;
        if (!p || !p.present) return;
        ensure();
        refreshRow();
        pulse = Math.max(0, pulse - c.dt * 2.5);
        const cl = held;
        if (lheld) {
          const l = lheld;
          const uni = { uFrame: engine.tex.frame, uDepth: engine.tex.depth, uPlate: engine.tex.plate, uRow: rowT.tex, uTime: c.time, uAlpha: 0.7,
            uPulse: 0, uMirror: 0, uHeld: 1, uCur: [l.p0.x + l.target.x, 1 - (l.p0.y + l.target.y / 0.4)], uSrc: [l.p0.x, 1 - l.p0.y], uR: 26, uScale: 1 };
          c.draw(c.program(OVERLAY_FS), uni, c.output, { blend: 'alpha' });
          return;
        }
        const uni = {
          uFrame: engine.tex.frame, uDepth: engine.tex.depth, uPlate: engine.tex.plate, uRow: rowT.tex,
          uTime: c.time, uAlpha: 0.95, uPulse: pulse > 0 ? 1 - pulse : 0, uMirror: P('mirror') >= 0.5 ? 1 : 0,
        };
        if (cl && cl.held) {
          const dn = cl.destNow || [cl.dest.x, cl.dest.y];
          const pn = engine.motion.mapPoint(cl.p0.x, cl.p0.y, cl.f0, engine.motion.frameIndex);
          Object.assign(uni, { uHeld: 1, uCur: [dn[0], 1 - dn[1]], uSrc: [pn[0], 1 - pn[1]], uR: cl.R, uScale: cl.scale });
        } else {
          let over = false;
          for (const o of clones) if (o.used && o.destNow && Math.hypot((o.destNow[0] - p.x) * W, (o.destNow[1] - p.y) * H) < 0.4 * o.R * o.scale) over = true;
          Object.assign(uni, { uSil: over ? 0.12 : 1, uHeld: 0, uCur: [p.x, 1 - p.y], uSrc: [p.x, 1 - p.y], uR: P('size') / 2, uScale: 1 });
        }
        c.draw(c.program(OVERLAY_FS), uni, c.output, { blend: 'alpha' });
      },
      reset() { killAll(); killLive(); },
      onClip() { for (const cl of clones) { cl.used = false; cl.dying = false; } held = null; haveMap = false; for (const l of live) l.used = false; lheld = null; ringCount = 0; ringHead = -1; },
      dispose() {},
    };
    return inst;
  },
};
