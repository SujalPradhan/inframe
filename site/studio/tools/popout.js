// Pop Out — grab a subject and pull it out of the video. The clip shrinks into a tilted gallery frame
// while the subject (still moving, live) lifts off the picture, grows with perspective, casts a soft
// shadow and breaks over the frame border: the classic out-of-bounds illusion, done live. The hole it
// leaves is filled from the clean plate. Let go and it springs back into the picture.
//
// Selection is all on the GPU (no readbacks): a depth band around the seed's depth (minus the ground,
// detected as a steady depth ramp in y, and slightly eroded so thin stands/cables do not bridge to
// neighbours) is flood-filled from the seed at 320x180 with a jump-flood style max propagation that is
// line-of-sight checked. The seed lives in a 1x1 texture and follows the subject every new video frame;
// while tracking, growth is limited to the neighbourhood of the last selection, so a walking person stays
// popped without suddenly annexing the floor. The hole is filled from the clean plate where the plate
// shows real background, else from a pull-push fill of the surroundings.
import { drawBrushCursor } from '../engine/brush.js';

const LW = 320, LH = 180;          // selection grid
const RW = 960, RH = 540;          // refined subject mask (full-res, guided by the frame)
const FW = 256, FH = 144;          // fill statistics (pull-push)
const STEPS = [64, 32, 16, 8, 4, 2, 1, 32, 16, 8, 4, 2, 1, 8, 4, 2, 1, 1];
const STEPS_LOW = [64, 16, 4, 1, 32, 8, 2, 1, 4, 1];   // engine.quality === 'low': fewer flood-fill passes

// seed: (u, v, depth, -) in GL uv. mode 0 = set from a point, 1 = track the selection's centroid
const SEED_FS = `
#include common
uniform sampler2D uPrevSeed, uStats, uMask, uDepth;
uniform int uMode;
uniform vec2 uPoint;
uniform float uMaxLod;
uniform vec2 uGridTexel;
uniform mat3 uMot;     // camera motion since the last run: old GL uv -> current GL uv
float depthAt(vec2 p) {
  vec2 t = vec2(3.0 / 960.0, 3.0 / 540.0);
  return (textureLod(uDepth, p, 0.0).r * 2.0 + textureLod(uDepth, p + vec2(t.x, 0.0), 0.0).r + textureLod(uDepth, p - vec2(t.x, 0.0), 0.0).r +
          textureLod(uDepth, p + vec2(0.0, t.y), 0.0).r + textureLod(uDepth, p - vec2(0.0, t.y), 0.0).r) / 6.0;
}
void main() {
  if (uMode == 0) { outColor = vec4(uPoint, depthAt(uPoint), 0.0); return; }
  vec4 prev = texelFetch(uPrevSeed, ivec2(0), 0);
  vec4 st = textureLod(uStats, vec2(0.5), uMaxLod);
  if (st.a < 2e-4) { outColor = prev; return; }
  vec2 c = st.xy / st.a;
  vec2 xy = prev.xy;
  bool found = true;
  if (textureLod(uMask, xy, 0.0).r > 0.6) {
    // still on the subject: drift gently toward its middle, only through the subject
    vec2 n = mix(xy, c, 0.08);
    if (textureLod(uMask, n, 0.0).r > 0.6) xy = n;
  } else {
    found = false;
    // the subject moved off the seed: look along the line to the centroid, then around
    bool found = false;
    for (int i = 0; i <= 8; i++) {
      vec2 q = mix(prev.xy, c, float(i) / 8.0);
      if (textureLod(uMask, q, 0.0).r > 0.6) { xy = q; found = true; break; }
    }
    for (int r = 1; r <= 4 && !found; r++) {
      for (int k = 0; k < 8; k++) {
        float a = float(k) * 0.785398;
        vec2 q = prev.xy + vec2(cos(a), sin(a)) * float(r * 3) * uGridTexel;
        if (textureLod(uMask, q, 0.0).r > 0.6) { xy = q; found = true; break; }
      }
    }
  }
  // the search ran in last run's frame: follow the camera into this one
  xy = clamp(xform(uMot, xy), vec2(0.0), vec2(1.0));
  // follow the subject's depth slowly, ignoring samples that are clearly off the subject
  float dn = depthAt(xy);
  float z = mix(prev.z, dn, 0.12 * (1.0 - smoothstep(0.04, 0.09, abs(dn - prev.z))));
  // w = 1: lost the subject this run (the flood then keeps last run's selection instead of collapsing)
  outColor = vec4(xy, z, found ? 0.0 : 1.0);
}`;

// selection prep at 192x108: r = allowed, g = in band, b = depth.
// "allowed" = inside the depth band AND locally upright: the ground at a subject's feet has the same depth
// but changes depth along y; people/objects standing up do not. One-sided test so head tops/feet survive.
const PREP_FS = `
uniform sampler2D uDepth, uSeed;
uniform float uBandFar, uBandNear;
float dAt(vec2 p) { return texture(uDepth, p).r; }
void main() {
  vec4 s = texelFetch(uSeed, ivec2(0), 0);
  vec2 t = vec2(1.0 / 960.0, 1.0 / 540.0);
  float d = (dAt(vUv + t * vec2(-1.2, -1.2)) + dAt(vUv + t * vec2(1.2, -1.2)) +
             dAt(vUv + t * vec2(-1.2, 1.2)) + dAt(vUv + t * vec2(1.2, 1.2))) * 0.25;
  float band = smoothstep(s.z - uBandFar - 0.015, s.z - uBandFar + 0.015, d) *
               (1.0 - smoothstep(s.z + uBandNear, s.z + uBandNear + 0.06, d));
  // ground = a long, steady ramp in y (farther above, nearer below); a leaning body or a chin is not
  // (evaluated a little inside the frame near the top/bottom edges so the ramp test has room)
  vec2 c = vec2(vUv.x, clamp(vUv.y, 41.0 * t.y, 1.0 - 41.0 * t.y));
  float dc = dAt(c);
  float u1 = dAt(c + vec2(0.0, 20.0 * t.y)), u2 = dAt(c + vec2(0.0, 40.0 * t.y));
  float d1 = dAt(c - vec2(0.0, 20.0 * t.y)), d2 = dAt(c - vec2(0.0, 40.0 * t.y));
  vec4 st = vec4(u1 - u2, dc - u1, d1 - dc, d2 - d1);
  float lo = min(min(st.x, st.y), min(st.z, st.w)), hi = max(max(st.x, st.y), max(st.z, st.w));
  float ground = smoothstep(0.004, 0.012, lo) * (1.0 - smoothstep(2.2, 3.5, hi / max(lo, 1e-4)));
  // depth clips at 1 right in front of the camera, so a near floor goes flat there: count a saturated
  // pixel as ground when the floor ramp continues just above it
  if (d > 0.97) {
    float a1 = dAt(c + vec2(0.0, 60.0 * t.y)), a2 = dAt(c + vec2(0.0, 90.0 * t.y));
    ground = max(ground, smoothstep(0.012, 0.03, min(u2 - a1, a1 - a2)));
  }
  outColor = vec4(band * (1.0 - ground), band, d, 1.0);
}`;

// erode the allowed region a little so thin bridges (mic stands, cables, a touching hand) do not connect
// subjects; the refine pass grows the result back inside the un-eroded region. a = un-eroded allowed
const ERODE_FS = `
uniform sampler2D uPrep, uPrevMask;
uniform mat3 uMotInv;    // current GL uv -> last run's GL uv
uniform vec2 uTexel;
uniform float uLimit;    // 1 while tracking: only grow near last frame's selection (no sudden annexing)
uniform float uReach;    // how far (grid texels) the subject may have moved since the last run
void main() {
  vec4 p = texture(uPrep, vUv);
  vec3 h = uMotInv * vec3(vUv, 1.0);
  vec2 pv = h.xy / h.z;
  float e = p.r, near = textureLod(uPrevMask, pv, 0.0).r;
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.785398;
    vec2 d = vec2(cos(a), sin(a)) * uTexel;
    e = min(e, texture(uPrep, vUv + d * 1.8).r);
    near = max(near, max(textureLod(uPrevMask, pv + d * uReach * 0.5, 0.0).r, textureLod(uPrevMask, pv + d * uReach, 0.0).r));
  }
  e *= mix(1.0, smoothstep(0.2, 0.5, near), uLimit);
  outColor = vec4(e, p.g, p.b, p.r);
}`;

const FLOOD_FS = `
#include common
uniform sampler2D uPrev, uAllowed, uSeed;
uniform float uStep;
uniform vec2 uTexel;
uniform int uInit;
uniform mat3 uMotInv;
// every lookup uses an explicit LOD: uPrev is a mipmapped ping-pong target whose mips are stale, and
// implicit derivatives inside this divergent loop are undefined on real GPUs (they would read an old
// selection's mip = ghost fragments that never die)
float allowed(vec2 p) { return textureLod(uAllowed, p, 0.0).r * inside01(p); }
void main() {
  vec4 s = texelFetch(uSeed, ivec2(0), 0);
  vec2 dd = (vUv - s.xy) / uTexel;
  float disk = (1.0 - smoothstep(1.5, 2.5, length(dd))) * smoothstep(0.3, 0.6, textureLod(uAllowed, vUv, 0.0).g);
  float a = allowed(vUv);
  // start from the seed only: whatever is not connected to it this frame is dropped at once. If the seed
  // lost the subject this run, keep last run's selection (camera-compensated) so it does not blink out
  if (uInit == 1) {
    float keep = 0.0;
    if (s.w > 0.5) keep = textureLod(uPrev, xform(uMotInv, vUv), 0.0).r * smoothstep(0.2, 0.6, a);
    outColor = vec4(max(disk, keep), 0.0, 0.0, 1.0);
    return;
  }
  float best = textureLod(uPrev, vUv, 0.0).r;
  for (int i = 0; i < 8; i++) {
    float ang = float(i) * 0.785398;
    vec2 o = vec2(cos(ang), sin(ang)) * uStep * uTexel;
    float n = textureLod(uPrev, vUv + o, 0.0).r * inside01(vUv + o);
    if (n <= best) continue;
    float los = 1.0;
    if (uStep > 1.5) los = min(allowed(vUv + o * 0.5), los);
    if (uStep > 3.5) los = min(min(allowed(vUv + o * 0.25), allowed(vUv + o * 0.75)), los);
    if (uStep > 9.5) los = min(min(allowed(vUv + o * 0.125), allowed(vUv + o * 0.375)), min(min(allowed(vUv + o * 0.625), allowed(vUv + o * 0.875)), los));
    best = max(best, n * smoothstep(0.25, 0.6, los));
  }
  outColor = vec4(max(best * smoothstep(0.35, 0.6, a), disk), 0.0, 0.0, 1.0);
}`;

const STATS_FS = `
uniform sampler2D uMask, uAllowed;
void main() {
  float m = smoothstep(0.4, 0.7, texture(uMask, vUv).r);
  outColor = vec4(vUv * m, texture(uAllowed, vUv).b * m, m);
}`;

const FILL_FS = `
uniform sampler2D uSubj, uInput;
void main() {
  float m = textureLod(uSubj, vUv, 1.5).r;
  float w = 1.0 - smoothstep(0.03, 0.25, m);
  outColor = vec4(texture(uInput, vUv).rgb * w, w);
}`;

// shared GLSL: the subject's full-res soft mask (low-res flood x crisp full-res depth band)
const REFINE_FS = `
uniform sampler2D uMask, uDepth, uSeed, uPrepE;
uniform float uBandFar;
uniform vec2 uTexel;     // selection grid texel
void main() {
  vec4 s = texelFetch(uSeed, ivec2(0), 0);
  float lo = textureLod(uMask, vUv, 0.0).r;
  for (int i = 0; i < 8; i++) {
    float a = float(i) * 0.785398;
    lo = max(lo, textureLod(uMask, vUv + vec2(cos(a), sin(a)) * uTexel * 2.0, 0.0).r);
  }
  lo *= smoothstep(0.3, 0.6, texture(uPrepE, vUv).a);
  float d = texture(uDepth, vUv).r;
  float band = smoothstep(s.z - uBandFar - 0.05, s.z - uBandFar - 0.025, d);
  // full-res, still stair-stepped (the flood grid is 3x coarser): the guided pass below snaps it to the frame
  outColor = vec4(smoothstep(0.4, 0.6, lo * band), 0.0, 0.0, 1.0);
}`;

// edge-aware (joint bilateral / guided) cleanup of the raw mask using the full-res frame + depth: pixels
// only borrow mask values from neighbours that look alike (colour AND depth), so the cut-out boundary
// follows the real image edge instead of the coarse selection grid. Then a ~1px feather.
const GUIDE_FS = `
uniform sampler2D uRaw, uInput, uDepth;
void main() {
  vec2 t = vec2(1.0 / 960.0, 1.0 / 540.0);
  vec3 c0 = texture(uInput, vUv).rgb;
  float d0 = texture(uDepth, vUv).r;
  float m0 = texture(uRaw, vUv).r;
  float acc = 0.0, ws = 0.0, accU = 0.0;
  for (int j = -3; j <= 3; j++) for (int i = -3; i <= 3; i++) {
    vec2 o = vec2(float(i), float(j)) * 1.9 * t;
    vec3 c = texture(uInput, vUv + o).rgb;
    float d = texture(uDepth, vUv + o).r;
    vec3 dc = c - c0;
    float sp = exp(-float(i * i + j * j) * 0.07);
    float w = sp * exp(-dot(dc, dc) * 38.0) * exp(-(d - d0) * (d - d0) * 260.0);
    float m = texture(uRaw, vUv + o).r;
    acc += w * m; ws += w; accU += sp * m;
  }
  float f = acc / max(ws, 1e-4);
  float u = accU / 17.0;                                   // plain blur: fallback where the guide is unreliable
  f = mix(f, u, 0.18);
  // sharpen to a crisp rim with ~1px of feather
  float a = smoothstep(0.38, 0.62, mix(f, m0, 0.15));
  outColor = vec4(a, 0.0, 0.0, 1.0);
}`;

// shared GLSL: the subject's soft mask
const SUBJECT_GLSL = `
uniform sampler2D uSubj;
float subjMask(vec2 p) { return textureLod(uSubj, p, 0.0).r * inside01(p); }
`;

const COMPOSITE_FS = `
#include common
uniform sampler2D uInput, uPlate, uSeed, uFill;
${SUBJECT_GLSL}
uniform mat3 uHinv;          // screen uv -> picture uv
uniform float uLift;         // 0..~1.3 (spring)
uniform float uFrameA;       // frame appearance 0..1
uniform float uScale;        // subject scale
uniform vec2 uOff;           // subject screen offset (uv)
uniform float uBorder;       // border width, picture-height units
uniform float uBandFar;
uniform float uAspect;
uniform float uTime;
uniform float uMaxLod;
uniform sampler2D uStats;
uniform float uStatLod;

vec2 toPic(vec2 q) { vec3 h = uHinv * vec3(q, 1.0); return h.xy / h.z; }

vec3 pullPush(vec2 uv) {
  vec3 acc = vec3(0.0); float wsum = 0.0;
  for (int i = 1; i <= 7; i++) {
    vec4 a = textureLod(uFill, uv, min(float(i), uMaxLod));
    float w = clamp(a.a * 1.6, 0.0, 1.0) * (1.0 - wsum);
    acc += a.rgb / max(a.a, 1e-4) * w; wsum += w;
  }
  return acc / max(wsum, 1e-4);
}

// signed distance outside the picture rect, in picture-height units (negative inside)
float outside(vec2 pu) {
  vec2 d = max(-pu, pu - 1.0) * vec2(uAspect, 1.0);
  return max(d.x, d.y);
}

void main() {
  vec4 s = texelFetch(uSeed, ivec2(0), 0);
  vec2 q = vUv;
  vec2 pu = toPic(q);
  float o = outside(pu);
  // grabbed the far background (a huge selection)? then only the picture tilts, nothing lifts out
  float small = 1.0 - smoothstep(0.25, 0.4, textureLod(uStats, vec2(0.5), uStatLod).a);
  float holeAmt = smoothstep(0.0, 0.18, uLift) * smoothstep(0.0, 0.3, uFrameA) * small;

  // ---- backdrop: deep charcoal with a soft ambilight from the clip
  vec2 cq = (q - 0.5) * vec2(uAspect, 1.0);
  vec3 col = mix(vec3(0.075, 0.08, 0.1), vec3(0.025, 0.027, 0.035), smoothstep(0.2, 1.1, length(cq)));
  vec4 amb = textureLod(uFill, clamp(pu, 0.0, 1.0), 5.0);
  col += (amb.rgb / max(amb.a, 1e-3)) * 0.22 * (1.0 - smoothstep(0.0, 0.35, o)) * uFrameA;
  // frame drop shadow on the backdrop (light from the top-left)
  float os = outside(toPic(q + vec2(-0.012, 0.018) * uFrameA));
  col *= 1.0 - 0.55 * (1.0 - smoothstep(uBorder - 0.01, uBorder + 0.07, os)) * step(uBorder, o) * uFrameA;

  // ---- frame border: white gallery mat with a bevel
  if (o > 0.0 && o < uBorder) {
    float t = o / max(uBorder, 1e-4);
    vec2 side = pu - 0.5;
    float lit = (abs(side.x) * uAspect > abs(side.y)) ? (side.x < 0.0 ? 1.0 : 0.86) : (side.y > 0.0 ? 1.04 : 0.8);
    vec3 paper = vec3(0.95, 0.94, 0.91) * lit;
    paper *= 0.97 + 0.03 * vnoise(pu * vec2(500.0, 280.0));
    paper *= mix(0.72, 1.0, smoothstep(0.0, 0.14, t));           // inner bevel
    paper *= mix(1.0, 0.86, smoothstep(0.86, 1.0, t));           // outer edge
    col = paper;
  }

  // ---- the picture (with the hole filled while the subject is out)
  if (o <= 0.0) {
    vec3 live = texture(uInput, pu).rgb;
    float mh = subjMask(pu);
    float mhb = smoothstep(0.1, 0.5, textureLod(uSubj, pu, 1.5).r);
    float hm = max(mh, mhb * 0.9) * holeAmt;
    if (hm > 0.001) {
      // the plate where it shows something else than the frame (a real background), else a smooth fill
      vec3 plate = texture(uPlate, pu).rgb;
      // trust the plate only where it differs over a whole patch, not along thin edges the subject leaves in it
      float dsum = 0.0;
      for (int k = 0; k < 9; k++) {
        vec2 o9 = vec2(float(k % 3) - 1.0, float(k / 3) - 1.0) * vec2(6.0 / 960.0, 6.0 / 540.0);
        dsum += length(texture(uPlate, pu + o9).rgb - texture(uInput, pu + o9).rgb);
      }
      float pw = smoothstep(0.1, 0.22, dsum / 9.0) * smoothstep(0.06, 0.16, length(plate - texture(uInput, pu).rgb));
      vec3 fill = mix(pullPush(pu), plate, pw);
      // a little cut-out shading: the hole's upper-left lip throws a shadow into it
      float lip = smoothstep(0.2, 0.8, textureLod(uSubj, pu + vec2(0.006, -0.01), 2.0).r);
      fill *= 1.0 - 0.28 * (1.0 - lip) * mhb;
      live = mix(live, fill, hm);
    }
    // inner shadow from the border onto the picture
    float edge = smoothstep(-0.03, 0.0, o);
    col = live * (1.0 - 0.35 * edge * uFrameA);
  }

  // ---- subject: same plane, scaled around its anchor and pulled toward the viewer
  vec2 A = s.xy;                                // picture uv of the anchor
  vec2 pq = toPic(q - uOff);
  vec2 sp = A + (pq - A) / uScale;
  // cast shadow (down-right, softer and farther as it lifts): a wide, light blur so it reads as a shadow,
  // not as a dark copy of the legs
  vec2 sh = vec2(0.018, -0.028) * uLift;
  vec2 spS = A + (toPic(q - uOff - sh) - A) / uScale;
  float lod = 3.2 + 1.6 * clamp(uLift, 0.0, 1.0);
  vec2 bt = vec2(0.012 / uAspect, 0.012) * (0.6 + uLift);
  float shadow = (textureLod(uSubj, spS, lod).r * 2.0 + textureLod(uSubj, spS + vec2(bt.x, 0.0), lod).r + textureLod(uSubj, spS - vec2(bt.x, 0.0), lod).r
                + textureLod(uSubj, spS + vec2(0.0, bt.y), lod).r + textureLod(uSubj, spS - vec2(0.0, bt.y), lod).r) / 6.0;
  shadow = smoothstep(0.02, 0.5, shadow) * inside01(spS);
  col *= 1.0 - 0.38 * shadow * smoothstep(0.0, 0.25, uLift) * small;

  float m = subjMask(sp) * smoothstep(0.0, 0.25, uFrameA + uLift) * small;
  if (m > 0.001) {
    vec3 sc = texture(uInput, sp).rgb;
    // pop: a touch brighter and crisper, rim light on the top-left silhouette
    sc = mix(sc, (sc - 0.5) * 1.06 + 0.52, 0.6 * smoothstep(0.0, 0.5, uLift));
    float rim = smoothstep(0.15, 0.75, m) * (1.0 - smoothstep(0.2, 0.6, subjMask(sp + vec2(0.004, -0.007))));
    sc += vec3(1.0, 0.97, 0.9) * rim * 0.12 * smoothstep(0.0, 0.5, uLift);
    col = mix(col, sc, m);
  }
  outColor = vec4(col, 1.0);
}`;

// overlay preview: glowing outline of what a grab would lift, with marching dashes
const PREVIEW_FS = `
#include common
uniform sampler2D uSeed;
${SUBJECT_GLSL}
uniform float uBandFar;
uniform float uTime;
uniform float uAlpha;
uniform vec2 uResolution;
uniform sampler2D uStats;
uniform float uStatLod;
void main() {
  float m = subjMask(vUv);
  // hovering the far background selects half the frame: keep that hint faint
  float area = textureLod(uStats, vec2(0.5), uStatLod).a;
  float big = 1.0 - 0.75 * smoothstep(0.18, 0.35, area);
  float e = clamp(fwidth(m) * 1.4, 0.0, 1.0);
  float edge = smoothstep(0.05, 0.4, e);
  vec2 px = vUv * uResolution;
  float dash = 0.55 + 0.45 * step(0.5, fract((px.x + px.y) / 14.0 - uTime * 1.2));
  vec3 c = mix(vec3(0.55, 0.9, 1.0), vec3(1.0, 0.75, 0.95), 0.5 + 0.5 * sin(uTime * 2.0 + vUv.y * 6.0));
  float a = max(edge * dash, m * 0.13);
  outColor = vec4(mix(c, vec3(1.0), edge * 0.3), a * uAlpha * big);
}`;

const ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 9.5V20.5h11"/><path d="M3.5 9.5h4M14.5 20.5v-4"/><path d="M8 4h12.5v12.5H8z" stroke-dasharray="2.2 2.4"/><path d="M5 19l7.5-7.5M12.5 11.5H8.6M12.5 11.5v3.9"/></svg>';

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

// ---- homography helpers (column-major mat3, GL uv)
function squareToQuad(q) {
  const [[x0, y0], [x1, y1], [x2, y2], [x3, y3]] = q; // (0,0) (1,0) (1,1) (0,1)
  const dx1 = x1 - x2, dx2 = x3 - x2, dy1 = y1 - y2, dy2 = y3 - y2;
  const sx = x0 - x1 + x2 - x3, sy = y0 - y1 + y2 - y3;
  let g = 0, h = 0;
  if (Math.abs(sx) > 1e-9 || Math.abs(sy) > 1e-9) {
    const den = dx1 * dy2 - dx2 * dy1;
    g = (sx * dy2 - dx2 * sy) / den; h = (dx1 * sy - sx * dy1) / den;
  }
  const a = x1 - x0 + g * x1, b = x3 - x0 + h * x3, d = y1 - y0 + g * y1, e = y3 - y0 + h * y3;
  return new Float32Array([a, d, g, b, e, h, x0, y0, 1]);
}
function invert3(m) {
  const [a, b, c, d, e, f, g, h, i] = m; // column-major: col0 = a b c
  const A = e * i - f * h, B = -(d * i - f * g), C = d * h - e * g;
  const det = a * A + b * B + c * C || 1e-9;
  return new Float32Array([
    A / det, -(b * i - c * h) / det, (b * f - c * e) / det,
    B / det, (a * i - c * g) / det, -(a * f - c * d) / det,
    C / det, -(a * h - b * g) / det, (a * e - b * d) / det,
  ]);
}
function applyH(m, x, y) {
  const X = m[0] * x + m[3] * y + m[6], Y = m[1] * x + m[4] * y + m[7], W = m[2] * x + m[5] * y + m[8];
  return [X / W, Y / W];
}

export default {
  id: 'popout',
  name: 'Pop Out',
  icon: ICON,
  tagline: 'Pull people off the screen',
  hints: [
    { gesture: 'pinch-drag', text: 'Pinch and pull toward you', mouse: 'Drag out; scroll to pull' },
    { gesture: 'two-hand', text: 'Spread hands to enlarge', mouse: 'Shift-drag to enlarge' },
    { gesture: 'palm', text: 'Hold palm to drop back', mouse: 'Press Z to drop back' },
  ],
  create(engine, ctx) {
    const W = engine.size.w, H = engine.size.h, AR = W / H;
    const params = [
      { id: 'pull', label: 'Pull', min: 10, max: 100, step: 1, value: 60 },
      { id: 'band', label: 'Selection', min: 2, max: 30, step: 1, value: 11 },
      { id: 'tilt', label: 'Frame tilt', min: 0, max: 100, step: 1, value: 50 },
      { id: 'hold', label: 'Hold on release (s, max = stay)', min: 0, max: 3, step: 0.1, value: 1 },
    ];
    const P = (id) => params.find((p) => p.id === id).value;
    const now = () => performance.now() / 1000;

    let T = null;
    function ensure() {
      if (T) return;
      T = {
        seed: [ctx.target(1, 1, { format: 'rgba16f', filter: 'nearest' }), ctx.target(1, 1, { format: 'rgba16f', filter: 'nearest' })],
        prep: ctx.target(LW, LH, { format: 'rgba8' }),
        prepE: ctx.target(LW, LH, { format: 'rgba8' }),
        flood: [ctx.target(LW, LH, { format: 'r8', mipmap: true }), ctx.target(LW, LH, { format: 'r8', mipmap: true })],
        stats: ctx.target(LW, LH, { format: 'rgba16f', mipmap: true }),
        subjRaw: ctx.target(RW, RH, { format: 'r8' }),
        subj: ctx.target(RW, RH, { format: 'r8', mipmap: true }),
        fill: ctx.target(FW, FH, { format: 'rgba16f', mipmap: true }),
      };
      T.mask = T.flood[0];
      T.flood.forEach((f) => f.mips());   // make both mip-complete once
    }

    // state
    let grab = null;            // {source, x0, y0, z0}
    let pendingSeed = null;     // [u, v] GL picture uv to (re)seed on the next selection run
    let hover = null;
    const sp = { lift: 0, vl: 0, a: 0, va: 0, ox: 0, oy: 0, vox: 0, voy: 0, sc: 1, vsc: 0 };
    const tg = { lift: 0, a: 0, ox: 0, oy: 0, sc: 1 };
    let extraScale = 1, scaleAtTwohand = 1, releasedAt = -1e9, pulse = 0, wheelPull = 0, holdLeft = 0, holdTg = null;
    let Hm = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]), Hinv = Hm;
    let lastSelFrame = -1, lastPt = null;

    const bandFar = () => P('band') / 100;

    const I3 = new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1]);
    let lastMotionFrame = -1;
    function selection(c, mode, point) {
      ensure();
      // camera motion since the last run (clips with a moving camera), so the seed and the "stay near the
      // last selection" limit follow the picture
      const mf = engine.motion.frameIndex;
      const useMot = mode === 1 && engine.motion.available && lastMotionFrame >= 0 && mf >= lastMotionFrame && mf - lastMotionFrame < 30;
      const mot = useMot ? engine.motion.matrix(lastMotionFrame, mf) : I3;
      const motInv = useMot ? engine.motion.matrix(mf, lastMotionFrame) : I3;
      lastMotionFrame = mf;
      // 1) seed
      c.draw(c.program(SEED_FS), {
        uPrevSeed: T.seed[0].tex, uStats: T.stats.tex, uMask: T.mask.tex, uMode: mode, uPoint: point || [0.5, 0.5],
        uMaxLod: Math.floor(Math.log2(Math.max(LW, LH))), uGridTexel: [1 / LW, 1 / LH], uMot: mot,
      }, T.seed[1]);
      T.seed.reverse();
      // 2) allowed region (lastSelFrame: video frames since the previous run widen the tracking reach)
      c.draw(c.program(PREP_FS), { uSeed: T.seed[0].tex, uBandFar: bandFar(), uBandNear: 0.3 }, T.prep);
      c.draw(c.program(ERODE_FS), { uPrep: T.prep.tex, uPrevMask: T.mask.tex, uMotInv: motInv, uLimit: mode === 1 ? 1 : 0, uReach: clamp(3 + 2.5 * Math.max(0, engine.frameId - lastSelFrame), 3, 12), uTexel: [1 / LW, 1 / LH] }, T.prepE);
      // 3) flood fill from the seed
      const prog = c.program(FLOOD_FS);
      // init from the seed disk only, so the result is exactly one connected component
      let a = T.mask, b = T.flood[0] === T.mask ? T.flood[1] : T.flood[0];
      c.draw(prog, { uPrev: a.tex, uAllowed: T.prepE.tex, uSeed: T.seed[0].tex, uStep: 1, uTexel: [1 / LW, 1 / LH], uInit: 1, uMotInv: motInv }, b);
      [a, b] = [b, a];
      for (const st of (engine.quality === 'low' ? STEPS_LOW : STEPS)) {
        c.draw(prog, { uPrev: a.tex, uAllowed: T.prepE.tex, uSeed: T.seed[0].tex, uStep: st, uTexel: [1 / LW, 1 / LH], uInit: 0, uMotInv: I3 }, b);
        [a, b] = [b, a];
      }
      T.mask = a;
      a.mips();
      // 4) centroid / depth stats for tracking next frame
      c.draw(c.program(STATS_FS), { uMask: T.mask.tex, uAllowed: T.prepE.tex }, T.stats);
      T.stats.mips();
      // 5) smooth full-ish res subject mask (crisp where depth has an edge)
      c.draw(c.program(REFINE_FS), { uMask: T.mask.tex, uPrepE: T.prepE.tex, uSeed: T.seed[0].tex, uBandFar: bandFar(), uTexel: [1 / LW, 1 / LH] }, T.subjRaw);
      c.draw(c.program(GUIDE_FS), { uRaw: T.subjRaw.tex, uInput: c.input, uDepth: engine.tex.depth }, T.subj);
      T.subj.mips();
      lastSelFrame = engine.frameId;
    }

    function updateFrame(dt) {
      // picture quad: shrinks, tilts back, yaws a little with the hand
      const a = clamp(sp.a, 0, 1.2);
      const ease = a * a * (3 - 2 * a);
      const tilt = (P('tilt') / 100) * 0.42 * ease;
      const yaw = clamp(sp.ox * 1.4, -0.35, 0.35) * ease * (P('tilt') / 100);
      const scl = 1 - 0.24 * ease;
      const Dc = 2.4;
      const cy = -0.035 * ease;
      const corners = [[-1, -1], [1, -1], [1, 1], [-1, 1]].map(([sx, sy]) => {
        let x = sx * AR * 0.5 * scl, y = sy * 0.5 * scl, z = 0;
        // pitch: top edge leans away
        const y1 = y * Math.cos(tilt), z1 = y * Math.sin(tilt);
        const x2 = x * Math.cos(yaw), z2 = z1 + x * Math.sin(yaw);
        const k = Dc / (Dc + z2);
        return [0.5 + (x2 * k) / AR, 0.5 + y1 * k + cy];
      });
      Hm = squareToQuad(corners);
      Hinv = invert3(Hm);
    }

    function spring(dt) {
      const steps = Math.ceil(dt / (1 / 120)), h = dt / steps;
      const kL = grab ? 90 : 120, cL = 2 * Math.sqrt(kL) * (grab ? 0.75 : 0.42); // bouncy return
      const kA = 40, cA = 2 * Math.sqrt(kA) * 0.95;
      const kO = 110, cO = 2 * Math.sqrt(kO) * 0.8;
      for (let i = 0; i < steps; i++) {
        sp.vl += ((tg.lift - sp.lift) * kL - sp.vl * cL) * h; sp.lift += sp.vl * h;
        sp.va += ((tg.a - sp.a) * kA - sp.va * cA) * h; sp.a += sp.va * h;
        sp.vox += ((tg.ox - sp.ox) * kO - sp.vox * cO) * h; sp.ox += sp.vox * h;
        sp.voy += ((tg.oy - sp.oy) * kO - sp.voy * cO) * h; sp.oy += sp.voy * h;
        sp.vsc += ((tg.sc - sp.sc) * kO - sp.vsc * cO) * h; sp.sc += sp.vsc * h;
      }
      if (sp.lift < -0.08) { sp.lift = -0.08; sp.vl = Math.max(0, sp.vl); }
    }

    function targets(t) {
      const h = engine.input.primary;
      if (grab) {
        const base = 0.25 + 0.75 * (P('pull') / 100);
        let lift;
        if (grab.source === 'hand' && h && h.present) lift = base * 0.7 + (h.z - grab.z0) * 4.0;
        else lift = base + wheelPull;
        tg.lift = clamp(lift, 0.25, 1.4);
        tg.a = 1;
        if (h && h.present) {
          tg.ox = (h.x - grab.x0) * 0.9;
          tg.oy = -(h.y - grab.y0) * 0.9;
        }
        tg.sc = (1 + 0.8 * tg.lift) * extraScale;
      } else if (holdTg && holdLeft > 0) {
        // sticky: stay popped after letting go (for 'hold' seconds of rendered time, or until the next grab /
        // palm when the slider is at its max), then spring back
        Object.assign(tg, holdTg);
      } else {
        holdTg = null; extraScale = 1;
        tg.lift = 0; tg.ox = 0; tg.oy = 0; tg.sc = 1;
        // the frame folds away just after the subject lands
        tg.a = t - releasedAt < 0.35 || sp.lift > 0.12 ? 1 : 0;
      }
    }

    function release(cancelled) {
      if (!grab) return;
      const hold = P('hold');
      // hold whatever is popped right now (the spring state, so a quick click-and-release still sticks)
      const lift = Math.max(tg.lift, sp.lift);
      holdTg = !cancelled && hold > 0.01 && lift > 0.12 ? { lift: Math.max(lift, 0.3), a: 1, ox: tg.ox, oy: tg.oy, sc: tg.sc } : null;
      holdLeft = hold >= 2.95 ? Infinity : hold;
      grab = null; releasedAt = now(); extraScale = holdTg ? extraScale : 1;
    }

    const live = () => grab || Math.abs(sp.lift) > 0.004 || Math.abs(sp.vl) > 0.01 || sp.a > 0.004 || Math.abs(sp.va) > 0.01;

    const inst = {
      params,
      setParam(id, v) { const p = params.find((x) => x.id === id); if (p) p.value = v; },
      activate() { ensure(); },
      deactivate() { release(true); holdTg = null; hover = null; },
      onPointer(ev) {
        hover = ev;
        if (ev.type === 'down') {
          ensure();
          // map the screen point into the picture if the frame is (still) up
          const [u, v] = applyH(Hinv, ev.x, 1 - ev.y);
          const keep = grab === null && live() && T.mask && sp.a > 0.3;
          pendingSeed = keep ? null : [clamp(u, 0, 1), clamp(v, 0, 1)];
          grab = { source: ev.source, x0: ev.x, y0: ev.y, z0: ev.z };
          wheelPull = 0; pulse = 1;
        } else if (ev.type === 'up') release(!!ev.cancelled);
      },
      onGesture(ev) {
        if (ev.type === 'palm-hold') inst.reset();
        else if (ev.type === 'wheel') {
          if (grab) wheelPull = clamp(wheelPull - ev.delta * 0.08, -0.6, 0.8);
          else { const p = params[1]; p.value = Math.round(clamp(p.value - ev.delta, p.min, p.max)); }
        } else if (ev.type === 'twohand-start') scaleAtTwohand = extraScale;
        else if (ev.type === 'twohand-move') extraScale = clamp(scaleAtTwohand * ev.scale, 0.7, 2.2);
      },
      isActiveLayer() { return !!T && live(); },
      render(c) {
        const t = now();
        if (!grab && holdLeft > 0) holdLeft -= Math.min(c.dt, 0.1);
        targets(t);
        spring(c.dt);
        updateFrame(c.dt);
        if (pendingSeed) { selection(c, 0, pendingSeed); pendingSeed = null; }
        else if (engine.frameId !== lastSelFrame) selection(c, 1);   // only when the video advanced
        c.draw(c.program(FILL_FS), { uSubj: T.subj.tex, uInput: c.input }, T.fill);
        T.fill.mips();
        c.draw(c.program(COMPOSITE_FS), {
          uInput: c.input, uSeed: T.seed[0].tex, uFill: T.fill.tex, uSubj: T.subj.tex,
          uHinv: Hinv, uLift: sp.lift, uFrameA: clamp(sp.a, 0, 1), uScale: Math.max(0.5, sp.sc),
          uOff: [sp.ox, sp.oy], uBorder: 0.05 * clamp(sp.a, 0, 1), uBandFar: bandFar(), uAspect: AR,
          uMaxLod: Math.floor(Math.log2(FW)), uStats: T.stats.tex, uStatLod: Math.floor(Math.log2(Math.max(LW, LH))),
        });
      },
      overlay(c) {
        const p = engine.input.primary;
        if (!p || !p.present) return;
        pulse = Math.max(0, pulse - c.dt * 2.2);
        if (!live() && p.inside) {
          // live preview of what a grab would lift
          ensure();
          const pt = [p.x, 1 - p.y];
          if (engine.frameId !== lastSelFrame || !lastPt || Math.hypot(pt[0] - lastPt[0], pt[1] - lastPt[1]) > 0.003) selection(c, 0, pt);
          lastPt = pt;
          c.draw(c.program(PREVIEW_FS), { uSubj: T.subj.tex, uAlpha: 0.9, uStats: T.stats.tex, uStatLod: Math.floor(Math.log2(Math.max(LW, LH))) }, c.output, { blend: 'alpha' });
          drawBrushCursor(c, p, 7, { color: [0.7, 0.92, 1.0], fill: 0, alpha: 0.9, pulse: 0 });
        } else {
          const r = 10 + 14 * clamp(sp.lift, 0, 1.4);
          drawBrushCursor(c, p, r, { color: [1.0, 0.8, 0.95], fill: grab ? 1 : 0, alpha: grab ? 0.9 : 0.5, pulse: pulse > 0 ? 1 - pulse : 0 });
        }
      },
      reset() { release(true); holdTg = null; holdLeft = 0; },
      dispose() {},
    };
    return inst;
  },
};
