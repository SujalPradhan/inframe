# Step into the video — architecture & contracts

Goal: the user's webcam feed is segmented and composited INTO a pre-recorded clip with correct depth
occlusion. Objects in the clip pass in front of / behind the user. Hand gestures move the user
deeper/shallower, left/right, bigger/smaller. Runs fully in the browser (static site, GitHub Pages).
The end product must feel sleek and intuitive (polished UI, smooth motion, zero setup friction).

## Repo layout
- `site/` — the deployed static site (no build step; plain ES modules, CDN imports pinned to exact versions).
  - `site/index.html`, `site/styles.css`
  - `site/src/app.js` — UI shell, state, clip gallery, render loop wiring        (owner: UI agent)
  - `site/src/gestures.js` — MediaPipe HandLandmarker → high-level controls      (owner: UI agent)
  - `site/src/segmentation.js` — MediaPipe person segmentation → mask           (owner: compositor agent)
  - `site/src/compositor.js` — WebGL2 depth-aware compositing                     (owner: compositor agent)
  - `site/clips/clips.json` + `site/clips/<id>/clip.mp4` + `site/clips/<id>/poster.jpg`
- `tools/` — offline Python pipeline (download clips, precompute depth, pack videos)
- `CREDITS.md` — clip credits and licenses

## Clip format (the key contract)
`site/clips/<id>/clip.mp4` is ONE H.264 mp4 (yuv420p, faststart, no audio OR AAC audio ok), frames
stacked vertically: top half = RGB scene (W x H), bottom half = depth map (W x H, grayscale,
**near = white (255), far = black (0)**, per-clip normalised, temporally smoothed). W x H around
960x540 (landscape 16:9), 10–15 s, 24–30 fps, loopable. One video = perfect RGB/depth sync.
Raw source clips (before depth) live in `tools/work/raw/<id>.mp4` (gitignored).

`site/clips/clips.json`:
```json
[{ "id": "football", "title": "Matchday", "genre": "Sport",
   "src": "clips/football/clip.mp4", "poster": "clips/football/poster.jpg",
   "width": 960, "height": 540,
   "credit": { "author": "...", "source": "Pexels", "url": "...", "license": "Pexels License" },
   "start": { "depth": 0.5, "x": 0.5, "y": 1.0, "scale": 0.6 } }]
```
`start` = default placement of the user: depth in [0,1] same scale as the depth map (1 = nearest),
x/y = normalised position of the user's feet/bottom-centre in the frame, scale = user height as
fraction of frame height.

## Compositor API (site/src/compositor.js)
```js
const comp = createCompositor(canvas);          // WebGL2
comp.render({
  scene: HTMLVideoElement,                      // the stacked clip video
  camera: HTMLVideoElement,                     // webcam
  mask: WebGLTexture | ImageData | canvas,      // person mask from segmentation.js (camera space)
  params: { depth, x, y, scale, mirror: true, feather, colorMatch, shadow, showDepth }
});
comp.resize(w, h); comp.dispose();
```
Per pixel: person visible iff mask > threshold AND userDepth >= sceneDepth(pixel) (user nearer
than the scene there). Soft edges (feather), light colour/brightness matching of the person to
the scene, optional soft contact shadow, depth-map debug view.

## Segmentation API (site/src/segmentation.js)
`const seg = await createSegmenter(); const mask = seg.segment(videoEl, timestampMs);`
MediaPipe tasks-vision ImageSegmenter (selfie segmenter, GPU delegate, fallback CPU).

## Gestures API (site/src/gestures.js)
`const g = await createGestures(); const ev = g.update(videoEl, timestampMs);`
returns `{ hands: [...landmarks], controls: { depthDelta, dx, dy, scaleDelta, pinching, gesture } }`.
Pinch-and-drag moves you around, pinch + push/pull (hand size change) or a "dial" moves you
deeper/shallower, two-hand pinch scales. Smooth with one-euro filter.
