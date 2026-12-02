#!/usr/bin/env bash
# One-shot: download the 5 clips, precompute depth, pack stacked clips into site/clips/.
# Run from the repo root on a machine with internet (Apple Silicon uses MPS automatically).
set -euo pipefail
cd "$(dirname "$0")/.."
bash tools/fetch_clips.sh
if [ ! -d tools/.venv ]; then python3 -m venv tools/.venv; fi
tools/.venv/bin/pip install -q --upgrade pip
tools/.venv/bin/pip install -q -r tools/requirements.txt
tools/.venv/bin/python tools/depth_pipeline.py --all
ls -lh site/clips/*/clip.mp4
