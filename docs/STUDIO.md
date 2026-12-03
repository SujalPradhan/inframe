# Inframe Studio — gestures that edit the video itself

Pivot (2026-12-02, from Sujal): compositing yourself into a clip is "just me in a screen" and not fun.
Inframe is now a **playground where your hands edit what is inside a video**: pinch to freeze a
region in time, erase moving things, clone, relight with your palm, look around inside a flat clip,
rewind one region, summon weather, paint neon onto walls, open portals... The user is NOT shown in
the video. The webcam is only a controller (MediaPipe HandLandmarker). It must be really fun, sleek
and intuitive, and run in real time in the browser (static site, GitHub Pages, no build step).

## Assets per clip (site/clips/<id>/)
- `clip.mp4` — 960x1080 stacked: top 960x540 RGB, bottom 960x540 depth (near = white). 25 fps, ~12 s, loops.
- `poster.jpg` — 960x540.
- `plate.jpg` — 960x540 clean plate (single image fallback: the middle key plate).
- `plates.json` + `plates/NN.jpg` — key clean plates every 12 frames plus per-frame camera motion.
  Made by `tools/make_plates.py` (camera tracking with optical flow + RANSAC similarity transforms;
  each key plate is a *depth-aware* temporal median: per pixel only samples near the farthest depth seen
  count, so people who linger are removed too). The engine warps the two nearest key plates into the
  current frame, so `tex.plate` follows the camera. Re-run after adding clips:
  `python3 -m venv tools/.venv && tools/.venv/bin/pip install numpy opencv-python-headless && tools/.venv/bin/python tools/make_plates.py [--only id,id]`.
- `clips.json` — list; fields id, title, genre, src, poster, plate, plates, width, height, credit{author,source,url,license}.
  The UI passes entries with absolute URLs; relative URLs resolve against the page.

## Files and ownership
- `site/index.html`, `site/styles.css`, `site/studio/ui/*.js` — shell, dock, HUD, onboarding (UI owner)
- `site/studio/engine/engine.js` — WebGL2 engine, textures, plates, motion, history, pass chain (engine owner)
- `site/studio/engine/input.js` — hands + mouse/touch → unified hand state, pointer events, gestures (engine owner)
- `site/studio/engine/gl.js` — GL helpers (programs + uniform reflection, targets, blend modes, GLSL includes, mat3)
- `site/studio/engine/brush.js` — shared brush helpers: world-locked paint masks, brush cursor, brush radius
- `site/studio/dev.html` — bare engine harness (`?mouse=1` skips the camera, `?clip=id`, `?tool=id`, `?paused`); `window.engine`
- `site/studio/tools/<id>.js` — one module per tool (one owner per tool). `freeze.js` and `erase.js` are the reference tools.
- `site/studio/tools/index.js` — registry (static imports). Exports `DOCK_ORDER` / `dock` (what people see, keys 1-9, 0, -, =, Q, W, E) and
  `CHAIN_ORDER` / `chain` (render order: geometry → time edits → portal → looks & lights → weather/neon → lens). A new tool
  must be added to both lists.
- `site/studio/ui/showcase.js` — the scripted demo (synthetic pointer events + captions); `ui/landing.js` — landing tool strip
- Reuse vendored MediaPipe: `site/vendor/mediapipe/vision_bundle.mjs`, `wasm/`, `site/models/hand_landmarker.task`.
  CDNs are blocked in the dev container, so everything stays vendored. Google Fonts are fine.
- Old "step in" code in `site/src/` is legacy; don't build on it.
- Never give a DOM element `id="dbg"` (MediaPipe's wasm calls `window.dbg`).

## Engine API (engine.js)
```js
import { createEngine } from './engine/engine.js';
const engine = await createEngine(canvas, { historyFrames: 96, historyWidth: 480, chainOrder: CHAIN_ORDER, quality: 'auto',
  fit: 'contain' /*|'cover'*/, hands: false /*true = start the camera right away*/, mouse: true });
await engine.loadClip(clipEntry);          // video + plates; resolves when the first frame is on the GPU
engine.gl, engine.canvas
engine.size        // {w:960, h:540} video-space pixel size of every engine texture / chain target
engine.tex.frame   // current RGB frame (sampler2D, 960x540, linear, upright in GL uv)
engine.tex.depth   // current depth (sampler2D R8, 1 = near)
engine.tex.plate   // clean plate for the CURRENT frame (key plates warped by camera motion; static plate.jpg
                   // fallback; else a running per-pixel median estimate). Re-read engine.tex.plate each frame.
engine.tex.history // sampler2DArray RGBA8 ring, historyFrames layers at historyWidth x (historyWidth*9/16)
engine.historyLayer(framesAgo) -> layer index (0 = newest); engine.history {width,height,layers,head,count}
engine.motion      // camera tracking: {available, fps, frames, frameIndex /*current video frame*/,
                   //   matrix(fromFrame, toFrame) -> mat3 (Float32Array(9), column-major, GL uv -> GL uv),
                   //   mapPoint(x, y, fromFrame, toFrame) -> [x, y] (video space), scale(from, to)}
                   // identity when the clip has no plates.json
engine.video       // HTMLVideoElement (muted, loop). engine.time, engine.duration, engine.paused,
                   // engine.setRate(r), engine.pause(), engine.play(), engine.seek(t)
engine.frameId     // increments when a new video frame was uploaded
engine.output      // texture of the last pass-chain result
engine.stats       // {fps, frameMs (CPU per frame), halfFloat}
engine.quality     // 'high' | 'low'. Performance guard: with quality 'auto' (default) the engine switches to 'low' after
                   // ~3 s under 30 fps: canvas DPR drops to 1 and a 'quality' event {quality, auto} fires (the UI toasts).
                   // Tools SHOULD read engine.quality each frame and halve expensive work when 'low' (fewer taps,
                   // half-res targets, skip optional passes). engine.setQuality('high'|'low'|'auto'); ?quality=low in the URL.
engine.setChainOrder(ids); engine.chainOrder   // pass-chain order by tool id (unlisted tools run last)
engine.plateMode   // 'keys' | 'static' | 'running'
engine.input       // see Input API
engine.addTool(module) -> instance; engine.getTool(id); engine.tools; engine.removeTool(id)
engine.setActiveTool(id); engine.activeTool /*instance*/; engine.activeToolId
engine.resetTool(id = active); engine.resetAll();
engine.on(name, fn) -> off(); engine.off(name, fn)
  // 'frame' {time, dt, fps, frameId} every rendered frame      'tool' {id, prev, instance}
  // 'clip' entry                                              'hands' hands[] after every hand update
  // 'input' pointer events (below)                             'gesture' gesture events (below)
  // 'camera' {status:'starting'|'ready'|'denied'|'error'|'off', delegate?, error?}
  // 'reset' {id|null}   'playstate' {paused}   'error' {type}
engine.snapshot() -> Promise<Blob> (PNG 960x540 of the chain output, no overlays)
engine.captureStream(fps) -> MediaStream of the canvas (includes the active tool's overlay)
engine.clientToVideo(clientX, clientY) -> [x, y]; engine.videoToCanvas(x, y); engine.videoRect (CSS px); engine.setFit(f)
```
The canvas drawing buffer follows its CSS size × devicePixelRatio (max 2); the 960x540 output is
letterboxed (`contain`) or cropped (`cover`) into it. Pointer/touch events are bound on that canvas.

Render order each animation frame: input tick → if a new video frame arrived (requestVideoFrameCallback):
upload the stacked video once, split into frame/depth, push a 480-wide copy into the history ring,
update the plate → **pass chain**: `color = tex.frame` → for each tool instance whose `isActiveLayer()` is
true, in CHAIN order, `instance.render(ctx)` reads `ctx.input` (texture of the chain so far) and MUST
draw `ctx.output` (a 960x540 RGBA8 ping-pong target) → present to the canvas → `overlay(ctx)` of the
ACTIVE tool only, drawn straight onto the canvas (ctx.output = screen, viewport = the video rect, alpha
blending on, `uResolution` = on-screen px) → `'frame'` event. A tool whose render throws is disabled
(logged once) until it is reset; overlays that throw are dropped.

`ctx` (per-tool pass context, also passed to `create(engine, ctx)`):
```js
ctx.gl, ctx.engine, ctx.input /*texture*/, ctx.output /*target*/, ctx.time /*s since start*/, ctx.dt,
ctx.size /*{w:960,h:540}*/, ctx.frameId, ctx.videoTime, ctx.aspect /*16/9*/
ctx.program(fragSrc) -> prog          // cached by source. The preamble (#version 300 es, precision, `in vec2 vUv;`,
                                      // `out vec4 outColor;`) is added for you. `#include common` / `#include history` add helpers.
ctx.draw(prog, uniforms, target = ctx.output, opts)
  // uniforms: {uName: number | bool | [..] | Float32Array (mat3/mat4) | texture | target | {tex, unit} | {array: texArray}}
  // opts: {blend: 'none'|'alpha'|'premult'|'add'|'screen'|'max'|'min'|'multiply', clear: [r,g,b,a],
  //        scissor: [x, y, w, h] (target px, GL origin), colorMask: [r,g,b,a]}
  // default blend: 'none' for targets, 'alpha' for the screen (overlay)
ctx.target(w, h, {format: 'rgba8'|'r8'|'rg8'|'rgba16f'|'r16f', filter: 'linear'|'nearest', wrap: 'clamp'|'repeat'|'mirror', mipmap})
  -> {tex, fbo, w, h, clear(rgba), resize(w, h), mips(), dispose()}   // tool-owned, freed with the tool; 16f falls back to 8-bit if not renderable
ctx.copy(srcTex, target); ctx.clear(target, rgba); ctx.toUv(p) -> [x, 1 - y]
```
**Standard uniforms** are auto-bound when the shader DECLARES them (declare them yourself; unused ones cost
nothing): `sampler2D uFrame, uDepth, uPlate, uInput; float uTime, uAspect, uVideoTime; vec2 uResolution
(output px); sampler2DArray uHistory; float uHistoryHead, uHistoryCount, uHistorySize`. Values you pass in
`uniforms` win over standard ones. `uInput` = the chain input of the pass being rendered.

**GLSL includes** (gl.js): `#include common` → `PI, luma, hash12, hash22, vnoise, fbm, sdSegment, rgb2hsv,
hsv2rgb, xform(mat3, uv), inside01(uv)`. `#include history` → declares `uHistory, uHistoryHead,
uHistoryCount, uHistorySize` and `vec4 historyAt(vec2 uv, float framesAgo)` (fractional frames blend;
0 = newest; clamped to the frames available). Do not also declare those uniforms yourself.

**Conventions.** Shader uv: `vUv` (0,0) bottom-left, every engine texture is upright in it. Tools get
pointer coords in **video space 0..1, (0,0) top-left** → `ctx.toUv(p)` = `[x, 1-y]`. Sizes in params are
in video px (960x540 space). Aspect-correct distances: `(uv - c) * vec2(uAspect, 1.0)` or work in
`vUv * vec2(960, 540)`.

**Persistent paint masks** (`brush.js`, see freeze/erase): `const mask = createPaintMask(ctx, {scale: 0.5,
feather: 0.6})` = RGBA8 target with 4 independent channels. `mask.begin(ch)` on pointer down,
`mask.stroke(x, y, radiusPx, {channel, strength, erase})` on down/move (draws a soft capsule from the previous
point with MAX blending — no ping-pong needed; `erase: true` uses MIN), `mask.end(ch)` on up,
`mask.clear(ch | -1)`. Each channel is **world-locked**: stored in the coordinates of the video frame its
first stroke started on, so in the shader sample it with `vec2 mu = xform(uMaskM, vUv);
float m = texture(uMask, mu).r * inside01(mu);` passing `uMaskM: mask.matrix(ch)`. Tip: composite with
`smoothstep(0.0, 0.6, m)` so overlapping passes have a solid interior. `brushRadius(ev, diameter)` = radius
in video px (hands: closer = bigger); `drawBrushCursor(ctx, p, radiusPx, {color, fill, alpha, pulse})` in
`overlay()`. Your own feedback effects (read previous state, write new) need two targets you swap
(`ctx.draw(prog, {uPrev: a.tex}, b); [a, b] = [b, a]`): never sample the target you are drawing into.

**History.** `#include history` then `historyAt(vUv, framesAgo)`; or bind `{array: engine.tex.history}`
and use `engine.historyLayer(n)`. The ring only advances when a new video frame is decoded (paused = frozen;
slower `setRate` = more history per second). It is 480 wide: fine for ghosts/echo, soft for full-frame use.

**Camera motion.** `engine.motion.matrix(engine.motion.frameIndex, f)` maps current GL uv to frame `f`'s
uv: use it to keep anything you anchor at frame `f` stuck to the scene (freeze snapshots do this).

## Input API (input.js)
Hands come from the webcam (mirrored, so moving your right hand right moves right on screen). The central
76% of the camera view maps to the canvas so edges are easy to reach. Mouse/trackpad/touch is a full
fallback, so every tool works without a camera.
```js
await engine.input.start({ onProgress(p0to1, msg) {} })  // camera + HandLandmarker (GPU, CPU fallback); idempotent.
                                                         // Rejects (camera denied/unavailable) → stays in mouse mode.
engine.input.stop(); engine.input.status  // 'off'|'starting'|'ready'|'denied'|'error'
engine.input.mode     // 'hands' | 'mouse';  engine.input.delegate 'GPU'|'CPU';  engine.input.detectHz;  engine.input.cameraVideo
engine.input.hands    // [L, R, mouse]: { id:'L'|'R'|'mouse', source:'hand'|'mouse', present, inside,
                      //   x, y   /* cursor = pinch point (midpoint of thumb & index tips), video space, one-euro filtered */,
                      //   tip:{x,y} /* index fingertip */, pinch /*bool, hysteresis*/, pinchStrength 0..1,
                      //   palmOpen, fist, pointing, z /*0 far..1 near, palm size, smoothed; mouse: 0.5*/,
                      //   roll /*radians, unwrapped, 0 = fingers up, + clockwise*/, vx, vy /*video units/s*/,
                      //   landmarks /*21 x {x,y,z} video space*/, palmHold 0..1, fistHold 0..1 }
engine.input.primary  // the hand (or mouse pseudo-hand) currently driving the tool
engine.input.pointerDown, engine.input.twohand   // bools
engine.input.cancel() // end the current stroke/gesture (engine calls it on tool switch)
```
Events go to the ACTIVE tool's handlers and to `engine.on('input' | 'gesture')`:
```js
tool.onPointer(ev)  // {type:'hover'|'down'|'move'|'up', x, y, z, hand:'L'|'R'|'mouse', source:'hand'|'mouse',
                    //  pressure, vx, vy, inside, t, cancelled?}
                    //  down/up = pinch start/end (mouse: left button, touch: one finger). 'up' with cancelled:true
                    //  when a second hand joins (two-hand gesture) or the tool is switched.
tool.onGesture(ev)  // {type:'twohand-start'|'twohand-move'|'twohand-end', a:{x,y}, b:{x,y}, dist /*video widths*/,
                    //    angle, center:{x,y}, scale /*dist/startDist*/, rotation /*angle - startAngle*/, source}
                    //  {type:'palm-hold', hand, x, y, both}   open palm held still 0.8 s
                    //  {type:'fist-hold', hand, x, y}         fist held 0.6 s
                    //  {type:'swipe', dir:'left'|'right'|'up'|'down', hand, speed}   fast open-palm flick
                    //  {type:'roll', delta, angle, hand, x, y}  wrist rotation while the palm is open
                    //  {type:'wheel', delta /*+1 per notch, + = down*/, x, y, ctrl, shift}  (mouse)
```
Two hands pinching = two-hand gesture (the painting hand gets `up {cancelled}` and must re-pinch).
Mouse emulation: left-drag = pinch; wheel = wheel; **shift-drag** = two-hand around the press point
(horizontal = spread/scale, vertical = rotate); two-finger touch = real two-hand gesture.
Global gestures are handled by the UI (it reads `engine.input.hands` / the 'gesture' event), not tools:
open-palm swipe left/right = previous/next tool; both palms open held 1 s = reset all; fist held = pause/play.
Keyboard: 1–9, 0, -, =, Q, W, E tools (dock order), [ ] cycle, Z clear the active tool, Space play/pause, R reset all, ←/→ clips,
S snapshot, C record, D showcase, F fullscreen, H help.
Tools may use swipe up/down, roll, palm-hold and wheel freely. A tool that needs fast left/right hand motion can
declare `capturesSwipe: true` on its instance (global left/right swipes are ignored while it is active) or a method
`capturesSwipe({dir}) -> bool`, which the UI calls ~0.45 s after the swipe and skips the tool switch if it returns
true (e.g. Weather: return true when a "wave" reversal happened in the last second).
The UI draws a filling ring around an open palm as `palmHold` grows, so "hold palm = clear this tool" is visible.

## Tool module contract (site/studio/tools/<id>.js)
```js
export default {
  id: 'freeze', name: 'Freeze', icon: '<svg viewBox="0 0 24 24" ...>' /*24x24 stroke icon, currentColor*/,
  tagline: 'Pinch and paint to stop time',
  hints: [{ gesture: 'pinch-drag'|'palm'|'point'|'fist'|'two-hand'|'roll'|'swipe', text: 'Pinch & paint to freeze',
            mouse: 'Drag to paint a freeze' /*optional: mouse wording; else ui/coach.js MOUSE table, else generic*/ }],
  create(engine, ctx) {            // ctx = this tool's pass context (allocate targets here or lazily)
    const params = [{ id: 'size', label: 'Brush', min: 20, max: 260, step: 1, value: 90 }];
    return {
      params,                        // UI shows a slider per param, writes param.value and calls setParam
      setParam(id, v) {},            // read params[i].value live; setParam is a notification
      activate() {}, deactivate() {},
      onPointer(ev) {}, onGesture(ev) {},
      isActiveLayer() { return hasState; },   // true → render() runs every frame even when not active.
                                              // The UI polls it (~180 ms) for the layer chips: keep it cheap.
      render(ctx) {},                // MUST write ctx.output (ctx.copy(ctx.input, ctx.output) if nothing to do)
      overlay(ctx) {},               // optional cursor/brush preview, only while active, drawn on the screen
      reset() {}, dispose() {},      // reset: animate out if you like, then isActiveLayer() → false
      onClip(entry) {},              // optional: a new clip was loaded
    };
  }
};
```
Rules: tools never touch the DOM; no per-frame GPU→CPU readbacks (a single throttled readPixels on pointer
down is OK); 60 fps target on a laptop iGPU at 960x540 (keep work proportional to what is painted:
scissor, low-res masks); soft edges everywhere; every interaction eased. `palm-hold` = clear/reset your
tool (with a short fade) is the shared convention; `wheel` and `twohand-move.scale` = brush size.

## Tool roster (each has a GitHub issue)
freeze (Time Brush), erase (Vanish), clone (Clone), light (Hand Light), parallax (Look Around),
focus (Focus Pull), timewarp (Rewind/Echo), slice (Depth X-ray / colour splash), weather (Rain/Snow/Fog),
neon (Neon Graffiti on surfaces), portal (Portal to another clip), liquify (Touch the water),
popout (Pull it out of the frame), lens (Magnifier), grade (Day ↔ Night).

## UX conventions (polish pass)
- Hint wording: imperative, gesture first, under ~50 characters: "Pinch & paint to freeze", "Hold an open palm to …".
  Mouse wording mirrors it: drag = pinch, scroll = brush size / zoom / dial, shift-drag = two-hand, shift-scroll =
  secondary dial (colour, scrub), Z = what palm-hold does.
- Open palm held still (`palm-hold`) clears or resets the active tool, always with a short fade. Both palms = reset all.
- The coach card sits bottom-left, dims while a stroke is in progress and fades ~2.5 s after the first gesture it
  asked for. After two visits a tool only gets a one-line reminder.
- Default clip is Rush Hour (static camera). Tools with a favourite clip get a "Try on …" chip in the params panel
  (`SUGGEST` in ui/stage.js). Clip switches hold the last frame crisp and crossfade; neighbours are prefetched.
- Showcase: `?demo=1`, the landing "Watch demo" button, `D`, or 20 s without input on the stage. It drives the real
  tools with synthetic PointerEvents (isTrusted = false); any trusted pointer/key/wheel/touch or a hand in view stops
  it and resets the stage. Scenes live in `scenes` in ui/showcase.js.
- `?debug=1` shows fps, CPU ms, quality, hand detection rate and how many layers are in the chain.
- Sound (`ui/sound.js`): fully synthesized WebAudio, no files. Inferred from engine events only ('tool' tick, 'input' down/up press/lift,
  'gesture' palm-hold whoosh, 'reset'); per-tool signatures (freeze shimmer, vanish dissolve, neon hum+buzz, portal whoosh, light tink, liquify drip,
  rewind swoosh, rain bed while the weather layer is up) keyed off `engine.activeToolId`. The AudioContext is created after the first trusted
  gesture; everything is rate-limited and quiet. Mute: speaker button in the actions bar or `M`, persisted as `inframe.muted`. The showcase is
  audible only when unmuted. `stage.sound.stats` counts nodes/sounds (for tests).
- Share (`ui/share.js`): `S` = flash + thumbnail toast (click to download PNG); `C` records a 2D canvas mirroring the engine canvas each frame,
  then opens a result sheet (preview, Download, Share where `navigator.canShare({files})`). Exports (and only exports) carry a small
  "Made with Inframe" watermark.

## Live camera mode (Inframe Live, v0.7+)
Epic #28. The webcam is the video **and** the controller: tools edit you and your room, and the clean output goes
to a video call (Chrome extension "Inframe Camera", or the `/live` page's output window + OBS Virtual Camera).
```js
await engine.loadCamera({ stream /*optional MediaStream*/, deviceId, width: 1280, height: 720, fps: 30,
                          mirror: true /*engine space = selfie view*/, segment: true, hands: true, onProgress });
await engine.ready;        // segmentation + hand tracking loaded (loadCamera resolves at the first frame)
engine.source              // 'clip' | 'camera'
engine.clip                // {id: 'camera', title: 'You', live: true}  (tools get onClip(entry) too)
engine.tex.person          // R8 960x540, 1 = person (MediaPipe selfie segmenter ~30 Hz, colour-guided upsample)
engine.tex.hands           // R8 480x270, 1 = a tracked hand (capsules along the landmarks, slightly dilated)
engine.tex.depth           // camera mode: stand-in depth = person ~0.85 (near), room 0.08..0.38 (floor nearer at the bottom)
engine.tex.plate           // camera mode: live background plate. rgb = the room behind you, learned wherever nobody is in
                           // front of it; ALPHA = coverage (1 = seen clean, 0 = never seen: still shows whatever was there first)
engine.plateMode           // 'live'
engine.plateCoverage       // 0..1 share of the room seen clean (updated ~2x/s); engine.coverageGrid = 16x9 cells
engine.outputStream({ fps: 30, mirrored: false })   // clean MediaStream (no overlays), 960x540; unmirrored = normal webcam
engine.outputCanvas        // its 2D canvas (e.g. to show in a popup)
engine.stopCamera()        // loadClip() also leaves camera mode
engine.cameraMirrored, engine.cameraToVideo(lx, ly)
```
Standard uniforms add `sampler2D uPerson, uHands; float uLive` (1 in camera mode). No camera motion (`engine.motion.available`
is false, matrices are identity); `engine.duration` is Infinity, `engine.motion.frameIndex` counts frames.
Hands map 1:1 to the frame in camera mode (no REACH margin): the pinch point lands on your fingers in the image.

**Tool rules in camera mode** (check `engine.source === 'camera'` or `uLive`):
- **Keep the gesturing hand on top**: anything that freezes, erases, clones or covers pixels must let the live frame show
  through where `uHands` is set (`mix(effect, live, texture(uHands, vUv).r)`), so the audience sees the hand do it.
- People are the subject now: `uPerson` is the layer split (effects that belong "in the room" go behind the person:
  `mix(roomEffect, input, person)`).
- The output goes to other people: no flashing, keep it tasteful at 960x540, 30 fps on a laptop iGPU.
- Text drawn in the air reads mirrored to the people on the call (the output is the true camera view). Prefer shapes.

**Arming** (input): `engine.input.requireArm = true` makes hands do nothing until a pinch is held 0.5 s (release, then
pinch again to act). One fist held 1 s disarms; `autoDisarmMs` disarms after inactivity; `pinchConfirmMs` delays pinch-down
so a quick accidental pinch does nothing. `engine.input.armed`, `engine.input.setArmed(b)`, `hand.armHold` 0..1 (HUD ring),
engine event `'arm'` {armed, reason}. Mouse is never gated. `fist-hold` gesture now carries `both: true` when both hands are fists.

Harness: `studio/dev.html?live=1[&arm][&confirm=200][&view=person|plate|coverage|hands|depth]`. Cloud testing feeds a
fake camera: `chromium --use-fake-device-for-media-stream --use-fake-ui-for-media-stream --use-file-for-fake-video-capture=cam.y4m`
(make one from a clip: `ffmpeg -i site/clips/music/clip.mp4 -t 6 -vf "crop=960:540:0:0,scale=640:360,fps=30" -pix_fmt yuv420p cam.y4m`).
Synthetic hands: `engine.input._ingest({landmarks: [[21 x {x,y,z}]], handednesses: [[{categoryName:'Left', score:1}]]})`
(camera-normalised, unmirrored coords).
