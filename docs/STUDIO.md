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
- `plate.jpg` — 960x540 clean plate (temporal median of the RGB half = background with movers removed).
- `clips.json` — list; fields id, title, genre, src, poster, plate, width, height, credit{author,source,url,license}.

## Files and ownership
- `site/index.html`, `site/styles.css`, `site/studio/ui/*.js` — shell, dock, HUD, onboarding (UI owner)
- `site/studio/engine/engine.js` — WebGL2 engine, textures, frame history, pass chain (engine owner)
- `site/studio/engine/input.js` — hands + mouse → unified pointer/hand state (engine owner)
- `site/studio/engine/gl.js` — small GL helpers (programs, targets, fullscreen quad) (engine owner)
- `site/studio/tools/<id>.js` — one module per tool (one owner per tool)
- `site/studio/tools/index.js` — registry: ordered list of tool modules (orchestrator / integration)
- Reuse vendored MediaPipe: `site/vendor/mediapipe/vision_bundle.mjs`, `wasm/`, `site/models/hand_landmarker.task`.
  CDNs are blocked in the dev container, so everything stays vendored. Google Fonts are fine.
- Old "step in" code in `site/src/` is legacy; don't build on it (gestures.js may be mined for ideas).

## Engine API (engine.js)
```js
const engine = await createEngine(canvas, { historyFrames: 48, historyWidth: 480 });
await engine.loadClip(clipEntry);          // loads video + plate; resolves when first frame ready
engine.gl                                  // WebGL2RenderingContext
engine.size                                // {w:960, h:540} video-space pixel size of output
engine.tex.frame   // current RGB frame (sampler2D, full res, linear)
engine.tex.depth   // current depth (sampler2D, R channel, 1 = near)
engine.tex.plate   // clean plate RGB
engine.tex.history // sampler2DArray RGBA8, historyFrames layers at historyWidth; engine.historyLayer(framesAgo) -> layer index (float uniform)
engine.video       // HTMLVideoElement; engine.time, engine.duration, engine.setRate(r), engine.pause(), engine.play(), engine.seek(t)
engine.frameId     // increments when a new video frame was uploaded
engine.input       // see Input API
engine.addTool(toolModule) -> instance; engine.setActiveTool(id); engine.activeTool
engine.resetTool(id); engine.resetAll();
engine.on('frame'|'tool'|'clip'|'hands', fn)
engine.snapshot() -> Promise<Blob>; engine.captureStream(fps)
```
Render order each animation frame: upload new video frame (+ push to history ring), then run the
**pass chain**: `color = tex.frame` → for each tool instance with `instance.isActiveLayer()` true
(state exists, e.g. painted regions), in registry order, call `instance.render(ctx)` which reads
`ctx.input` (texture of the chain so far) and draws into `ctx.output` (ping-pong FBO) → present to
canvas → overlay pass for the active tool (`instance.overlay?.(ctx)`, e.g. brush cursor, drawn last,
not recorded? — overlays ARE drawn into the canvas but tools keep them subtle).

`ctx` (pass context) provides:
```js
ctx.gl, ctx.engine, ctx.input /*texture*/, ctx.output /*target*/, ctx.time, ctx.dt, ctx.size
ctx.program(fragSrc) -> prog            // cached; fragment shader gets: in vec2 vUv; uniforms you set; `out vec4 outColor`
ctx.draw(prog, uniforms, target = ctx.output)  // uniforms: {uName: number|[..]|texture|{tex, unit}|{array: texArray}}
ctx.target(w, h, {format:'rgba8'|'r8'|'rgba16f', filter:'linear'}) -> {tex, fbo, w, h}  // tool-owned persistent targets
ctx.copy(srcTex, target)
```
Standard uniforms auto-bound if declared: `uFrame, uDepth, uPlate, uHistory (sampler2DArray),
uInput, uTime, uResolution (vec2 output px), uAspect, uHistoryCount`.
UV convention: vUv (0,0) bottom-left in GL; tools get pointer coords in **video space 0..1 with
(0,0) top-left**; helper `ctx.toUv(p) -> [x, 1-y]`.

## Input API (input.js)
Hands come from the webcam (mirrored so moving your right hand right moves right on screen).
Mouse/trackpad/touch is a full fallback so every tool works without a camera.
```js
engine.input.hands  // [{ id:'L'|'R', present, x, y /*index-tip, video space*/, pinch /*bool*/, pinchStrength 0..1,
                    //    palmOpen /*bool*/, fist, z /*0 far..1 near, from palm size, smoothed*/, roll /*radians*/,
                    //    pointing /*index only extended*/, landmarks /*21 pts video space*/, vx, vy /*velocity*/ }]
engine.input.primary   // the hand currently driving the tool (or the mouse pseudo-hand)
// event stream delivered to the ACTIVE tool's handlers (and engine 'input' event):
tool.onPointer(ev)  // ev = {type:'hover'|'down'|'move'|'up', x, y, z, hand, pressure, source:'hand'|'mouse'}
                    //   down/up = pinch start/end (mouse: button), move while pinched
tool.onGesture(ev)  // ev = {type:'twohand-start'|'twohand-move'|'twohand-end', a:{x,y}, b:{x,y}, dist, angle, center}
                    //      {type:'palm-hold'} (open palm held 0.8 s)  {type:'swipe', dir:'left'|'right'|'up'|'down'}
                    //      {type:'roll', delta} wrist rotation while hand open {type:'wheel', delta} (mouse)
```
Global gestures handled by the UI, not tools: open-palm **swipe left/right** = previous/next tool;
**both palms open held 1 s** = reset all; fist held = pause/play. Keyboard: 1–9 tools, Z undo (reset
active tool), Space play/pause, R reset all, ←/→ clips, S snapshot, C record.
One-euro filtering + hysteresis on pinch; coordinates jitter-free.

## Tool module contract (site/studio/tools/<id>.js)
```js
export default {
  id: 'freeze', name: 'Freeze', icon: '<svg ...>' /*24x24 stroke icon, currentColor*/,
  tagline: 'Pinch and paint to stop time',
  hints: [{ gesture: 'pinch-drag', text: 'Pinch & paint to freeze' }, { gesture: 'palm', text: 'Open palm to clear' }],
  create(engine, ctx) {            // ctx = pass context factory, see above
    return {
      activate() {}, deactivate() {},
      onPointer(ev) {}, onGesture(ev) {},
      isActiveLayer() { return hasState; },   // true → render() runs every frame even when not the active tool
      render(ctx) {},                // MUST write ctx.output (copy input if nothing to do)
      overlay(ctx) {},               // optional cursor/brush preview, only while active
      reset() {}, dispose() {},
      params: [{ id:'size', label:'Brush', min, max, value }]  // optional, UI shows a tiny slider
    };
  }
};
```
Rules: tools never touch the DOM except via engine events; no per-frame GPU→CPU readbacks (a single
throttled readPixels on pointer down is OK); 60 fps target on a laptop iGPU at 960x540; soft edges
everywhere (no hard aliasing); every interaction eased.

## Tool roster (each has a GitHub issue)
freeze (Time Brush), erase (Vanish), clone (Clone), light (Hand Light), parallax (Look Around),
focus (Focus Pull), timewarp (Rewind/Echo), slice (Depth X-ray / colour splash), weather (Rain/Snow/Fog),
neon (Neon Graffiti on surfaces), portal (Portal to another clip), liquify (Touch the water),
popout (Pull it out of the frame), lens (Magnifier), grade (Day ↔ Night).
