# Step into the video

Walk into a film clip with your webcam. You are cut out of your camera feed and placed *inside* the scene with real depth occlusion: pass behind a goalpost, in front of a crowd, and steer with a pinch. Everything runs in your browser. Nothing is uploaded.

**Live demo:** https://sujalpradhan.github.io/step-into-the-video/

## How it works

```
 webcam ──► MediaPipe selfie segmenter ──► person mask ─┐
   │                                                     ▼
   └──► MediaPipe hand landmarker ──► gestures      WebGL2 compositor ──► canvas
                      │                                  ▲
                      ▼                                  │
        position / depth / size  ──► "stand on the floor"│
                                                         │
 clip.mp4 = [ RGB frame ]  (top half)   ─────────────────┤
            [ depth map ]  (bottom half, near = white) ──┘
```

- Each clip is one H.264 mp4 with the RGB frame stacked above a precomputed depth map, so colour and depth are always in sync.
- Per pixel the person is visible only if the mask says so **and** the user is nearer than the scene at that pixel.
- The floor has depth too, so the app samples the scene depth along your column and keeps you standing on it. Pushing away walks you up the frame, deeper and smaller; pulling closer walks you down and bigger.
- The compositor also matches colour and brightness to the scene, adds light wrap, haze, depth-of-field, grain and a contact shadow.

## Controls

| Gesture | Action |
|---|---|
| Pinch and drag | Walk around the floor |
| Pinch, then push away / pull closer | Walk deeper into the scene / come closer |
| Pinch with both hands, spread apart | Resize yourself |
| Hold an open palm for one second | Reset position |

Keyboard and mouse fallbacks:

| Input | Action |
|---|---|
| Drag | Walk around |
| Scroll, Up / Down arrows | Come closer / walk deeper |
| Shift + scroll | Resize |
| Left / Right arrows | Previous / next clip |
| R | Reset position |
| D | Depth view |
| S | Snapshot (PNG) |
| C | Record up to 15 s |
| F | Full screen |
| ? | Show gesture hints |
| Esc | Back to the gallery |

Add `?debug=1` to the URL for an FPS readout.

## Run locally

```sh
cd site
python3 -m http.server 8000
# open http://localhost:8000
```

Camera access needs `localhost` or HTTPS. No build step.

Developer pages: `site/dev/compositor-test.html` (compositor with a simulated person) and `?fakeperson=1` (the full app with a simulated camera and mouse controls). The `_synthetic` clip has exact depth for testing; `?clips=dev/clips-test.json` points the gallery at it.

## Regenerate the clips

On a machine with internet (Apple Silicon works fine):

```sh
python3 -m venv tools/.venv && . tools/.venv/bin/activate
pip install -r tools/requirements.txt
tools/fetch_clips.sh              # download the source footage into tools/work/raw/
python3 tools/depth_pipeline.py --all   # estimate depth and pack site/clips/<id>/clip.mp4
```

See `docs/ARCHITECTURE.md` for the clip format and module contracts.

## Credits

Clip authors and licenses are listed in [CREDITS.md](CREDITS.md). Person segmentation and hand tracking use [MediaPipe](https://github.com/google-ai-edge/mediapipe) (Apache 2.0), vendored under `site/vendor/mediapipe`.

## License

Code is MIT, see [LICENSE](LICENSE). The video clips keep their original licenses (see CREDITS.md).
