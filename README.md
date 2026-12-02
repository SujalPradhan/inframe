# Inframe Studio

_Reach into the video._

Inframe is a playground where **your hands edit what is inside a video**. Pinch the air to freeze a stripe of
a busy street in time, scrub people out of a crossing, drop lamps into a night scene, draw neon onto the
walls, open a portal to another clip. Your webcam is only a controller: MediaPipe tracks your hand
landmarks on your device, you never appear in the video, and nothing is uploaded. No camera? Every tool
works with a mouse or touch, and a built-in showcase plays the highlights on its own.

**Live:** https://sujalpradhan.github.io/inframe/ (Watch demo: https://sujalpradhan.github.io/inframe/?demo=1)

## The 15 tools

| # | Tool | Hands | Mouse |
|---|---|---|---|
| 1 | **Freeze** (time brush) | Pinch & paint: time stops inside the stroke | Drag to paint |
| 2 | **Vanish** | Pinch & scrub over anything that moves | Drag over it |
| 3 | **Clone** | Pinch something & drag a live copy out | Drag |
| 4 | **Pop Out** | Pinch someone & pull them toward you, out of the frame | Drag, scroll to pull |
| 5 | **Hand Light** | Open palm = a lamp; pinch to drop up to 6 lights; roll your wrist for colour | Move / click; shift-scroll colour |
| 6 | **Day / Night** | Twist two pinched hands to turn the clock | Drag sideways or scroll |
| 7 | **Weather** | Open-palm swipe down = rain, up = snow; pinch-drag fog; wave it away | Flick down / up; drag fog |
| 8 | **Neon** | Pinch & draw glowing tubes that stick to the walls; roll for colour | Drag |
| 9 | **Portal** | Draw a loop in the air: a door to another clip opens; roll to change it | Drag a loop; shift-scroll |
| 0 | **Rewind** | Pinch & paint a region that replays the past; roll an open palm to scrub; two hands = slow-mo | Drag; shift-scroll scrubs |
| - | **Look Around** | Move your hand to peek around inside the flat clip (2.5D) | Move the mouse; scroll dollies |
| = | **Focus Pull** | Point at something to rack focus onto it | Hover; click to lock |
| | **Depth X-ray** | Raise / lower your hand to scan the scene far to near; pinch to lock a slab | Move up / down; click |
| | **Liquify** | Sweep your palm through the water; pinch to drip ripples | Move fast; click |
| | **Lens** | Pinch to hold a glass loupe; spread two hands to zoom 1.5x to 6x | Drag; scroll to zoom |

Everywhere: **hold an open palm still** to clear the current tool, **swipe an open palm left / right** to
switch tools, **hold both palms open** to reset everything, **hold a fist** to pause. Tools stack: freeze a
stripe, then relight it, rain on it and draw neon over it.

Keys: `1`–`9`, `0`, `-`, `=`, `Q`, `W`, `E` pick tools, `[` `]` cycle, `Z` clears the tool, `R` resets all, `Space`
play / pause, `←` `→` clips, `S` snapshot (PNG), `C` record (WebM), `D` showcase, `F` fullscreen, `H` help.
Add `?debug=1` for an fps / quality readout.

## How it works

```
 webcam ─► MediaPipe HandLandmarker (on device) ─► hands: pinch, palm, fist, roll, two-hand, swipe ─┐
                                                                                                      ▼
 clip.mp4 = [ RGB frame ]  (top half)  ─► WebGL2 engine ─► frame, depth, clean plate, 96-frame ─► tool pass chain ─► canvas
            [ depth map ]  (bottom half)                   history ring, camera motion            (15 shader passes)
```

- Each clip is one H.264 mp4 with the colour frame stacked above a precomputed depth map, plus key clean
  plates (people removed) and per-frame camera motion, so edits stay stuck to the scene.
- Every tool is a small module with a GLSL pass. Active tools run every frame in a fixed chain: geometry
  first (look around, pop out, liquify), then time edits (rewind, freeze, vanish, clone), portals, optical
  looks and lights (focus, x-ray, light, day / night, weather, neon), and the lens last.
- A performance guard drops to a lighter mode (lower canvas resolution, `engine.quality = 'low'` for tools)
  if the frame rate stays under 30 fps for 3 seconds.
- Static site, no build step, runs entirely in the browser.

Developer docs: [docs/STUDIO.md](docs/STUDIO.md) (engine, input and tool contracts).

## Run locally

```sh
cd site
python3 -m http.server 8000
# open http://localhost:8000      (?landing=1 shows the landing page again, ?demo=1 starts the showcase)
```

Camera access needs `localhost` or HTTPS. `site/studio/dev.html?mouse=1&tool=freeze` is a bare engine harness.

## Clips

Clips are prepared offline (`tools/depth_pipeline.py` for colour + depth, `tools/make_plates.py` for clean
plates and camera motion); see docs/STUDIO.md.

## Credits

Footage from Pexels (authors and licences in [CREDITS.md](CREDITS.md) and in the app). Hand tracking uses
[MediaPipe](https://github.com/google-ai-edge/mediapipe) (Apache 2.0), vendored under `site/vendor/mediapipe`.
Fonts: Inter and Instrument Serif (Google Fonts).

## License

Code is MIT, see [LICENSE](LICENSE). The video clips keep their original licenses (see CREDITS.md).
