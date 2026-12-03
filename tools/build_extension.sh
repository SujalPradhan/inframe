#!/usr/bin/env bash
# Assemble the Inframe Camera Chrome extension: extension/ sources + the site's engine, tools, MediaPipe and models.
# Output: dist/inframe-camera/ (load unpacked in chrome://extensions) and dist/inframe-camera-<version>.zip
set -euo pipefail
cd "$(dirname "$0")/.."
OUT=dist/inframe-camera
rm -rf "$OUT" && mkdir -p "$OUT/app"
cp -r extension/manifest.json extension/src extension/runtime extension/popup extension/icons "$OUT/"
cp -r site/studio site/vendor site/models "$OUT/app/"
rm -f "$OUT/app/studio/dev.html"
rm -f "$OUT/app/vendor/mediapipe/wasm/vision_wasm_nosimd_internal."*   # every Chrome with WebGL2 has wasm SIMD
# portal needs other clips to open doors to
if [ -d site/clips ]; then mkdir -p "$OUT/app/clips" && cp -r site/clips/* "$OUT/app/clips/"; fi
VER=$(python3 -c "import json;print(json.load(open('extension/manifest.json'))['version'])")
(cd dist && rm -f "inframe-camera-$VER.zip" && zip -qr "inframe-camera-$VER.zip" inframe-camera)
echo "built $OUT and dist/inframe-camera-$VER.zip"
