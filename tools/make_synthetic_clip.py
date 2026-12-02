#!/usr/bin/env python3
"""Synthesise a stacked RGB-over-depth test clip with EXACT depth (no model needed).

    python tools/make_synthetic_clip.py            # -> site/clips/_synthetic/clip.mp4 (+ poster.jpg)

Scene: a dusk sky, a perspective floor grid (depth ramps from far at the horizon to near at the
bottom), pillars standing on the floor at known depths, and objects that move across the frame
at fixed depths (one near, one far) plus one that travels towards / away from the camera. Depth
uses the clip convention: near = white (1.0), far = black (0.0). Floor depth at screen row y is
(y - horizon) / (H - horizon), so an object standing on row y_b has depth floor(y_b).
"""
from __future__ import annotations

import argparse
import math
import sys
from pathlib import Path

import cv2
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parent))
from depth_pipeline import encode_stacked  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
W, H = 960, 540
HORIZON = int(H * 0.42)


def floor_depth(y: float) -> float:
    return float(np.clip((y - HORIZON) / (H - HORIZON), 0.0, 1.0))


def base_row(depth: float) -> float:
    return HORIZON + depth * (H - HORIZON)


def background() -> tuple[np.ndarray, np.ndarray]:
    yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
    rgb = np.zeros((H, W, 3), np.float32)
    # Sky: deep indigo -> warm peach at the horizon.
    t = np.clip(yy / HORIZON, 0, 1)[..., None]
    top, hor = np.array([24, 26, 58], np.float32), np.array([250, 170, 120], np.float32)
    rgb[:] = top * (1 - t ** 1.6) + hor * t ** 1.6
    # Sun glow.
    d = np.hypot(xx - W * 0.68, (yy - HORIZON * 0.92) * 1.6)
    rgb += (np.exp(-(d / 160) ** 2) * 90)[..., None] * np.array([1.0, 0.75, 0.45])
    # Floor with perspective grid.
    fl = yy >= HORIZON
    z = 1.0 / np.maximum((yy - HORIZON) / (H - HORIZON), 1e-3)          # pseudo distance
    gx = (xx - W / 2) * z / W * 6.0
    gz = z * 2.0
    line = np.minimum(np.abs(gx - np.round(gx)), np.abs(gz - np.round(gz)))
    aa = np.clip(1.0 - line / (0.02 * z + 0.02), 0, 1)
    shade = np.clip((yy - HORIZON) / (H - HORIZON), 0, 1)
    floor = np.array([38, 40, 52], np.float32) * (0.6 + 0.6 * shade[..., None])
    floor += (aa * (1 - shade * 0.3))[..., None] * np.array([90, 120, 170], np.float32) * 0.55
    fog = np.exp(-shade * 6)[..., None]
    floor = floor * (1 - fog) + hor * 0.55 * fog
    rgb[fl] = floor[fl]
    depth = np.zeros((H, W), np.float32)
    depth[fl] = np.clip((yy[fl] - HORIZON) / (H - HORIZON), 0, 1)
    return rgb, depth


def draw_box(rgb, depth, zbuf, cx, d, w_world, h_world, color, round_top=False):
    """Draw an upright box standing on the floor at depth d (painter + z test)."""
    yb = base_row(d)
    s = 0.15 + 0.85 * d                                  # perspective size factor
    w, h = w_world * s, h_world * s
    x0, x1 = int(cx - w / 2), int(cx + w / 2)
    y0, y1 = int(yb - h), int(yb)
    x0c, x1c, y0c, y1c = max(x0, 0), min(x1, W), max(y0, 0), min(y1, H)
    if x1c <= x0c or y1c <= y0c:
        return
    yy, xx = np.mgrid[y0c:y1c, x0c:x1c].astype(np.float32)
    m = np.ones_like(xx, bool)
    if round_top:
        r = w / 2
        cy = y0 + r
        m = ~((yy < cy) & (np.hypot(xx - cx, yy - cy) > r))
    m &= zbuf[y0c:y1c, x0c:x1c] <= d
    u = (xx - x0) / max(w, 1)
    light = 0.55 + 0.55 * np.clip(1 - np.abs(u - 0.32) * 1.6, 0, 1)     # cylinder-ish shading
    rim = np.clip((u - 0.9) * 10, 0, 1) * 0.4
    col = np.array(color, np.float32) * light[..., None] + rim[..., None] * np.array([255, 200, 160])
    fog = (1 - d) ** 3 * 0.55
    col = col * (1 - fog) + np.array([250, 170, 120]) * fog
    sub = rgb[y0c:y1c, x0c:x1c]
    sub[m] = col[m]
    depth[y0c:y1c, x0c:x1c][m] = d
    zbuf[y0c:y1c, x0c:x1c][m] = d
    # Contact shadow on the floor.
    return


def render(nframes: int, fps: float):
    bg_rgb, bg_depth = background()
    pillars = [(150, 0.35, 70, 330, (90, 110, 160)), (820, 0.55, 80, 360, (150, 100, 140)),
               (480, 0.18, 60, 300, (110, 130, 120)), (650, 0.82, 90, 420, (70, 80, 110))]
    for k in range(nframes):
        t = k / fps
        T = nframes / fps
        ph = 2 * math.pi * t / T                          # one full cycle per clip -> loops
        rgb, depth = bg_rgb.copy(), bg_depth.copy()
        zbuf = depth.copy()
        objs = list(pillars)
        # Near runner (depth 0.72) sweeping left-right, far runner (0.28) the other way,
        # and a "comet" that walks from far to near and back.
        objs.append((W / 2 + math.sin(ph) * W * 0.55, 0.72, 120, 170, (235, 120, 70), True))
        objs.append((W / 2 - math.sin(ph) * W * 0.5, 0.28, 120, 170, (90, 200, 190), True))
        objs.append((W * 0.3 + math.cos(ph) * 60, 0.5 + 0.42 * math.sin(ph), 70, 260, (240, 210, 90), True))
        for o in sorted(objs, key=lambda o: o[1]):
            cx, d, w, h, c = o[:5]
            # soft contact shadow first
            yb = base_row(d)
            s = 0.15 + 0.85 * d
            sh = np.zeros((H, W), np.float32)
            cv2.ellipse(sh, (int(cx), int(yb)), (int(w * s * 0.8), int(8 * s + 2)), 0, 0, 360, 1.0, -1)
            sh = cv2.GaussianBlur(sh, (0, 0), 6) * (depth <= d + 1e-3)
            rgb *= (1 - 0.45 * sh)[..., None]
            draw_box(rgb, depth, zbuf, cx, d, w, h, c, round_top=len(o) > 5)
        yield np.clip(rgb, 0, 255).astype(np.uint8), np.clip(depth * 255 + 0.5, 0, 255).astype(np.uint8)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--seconds", type=float, default=10)
    ap.add_argument("--fps", type=float, default=25)
    a = ap.parse_args()
    n = int(a.seconds * a.fps)
    rgbs, depths = zip(*render(n, a.fps))
    rgb, depth = np.stack(rgbs), np.stack(depths)
    dst = ROOT / "site" / "clips" / "_synthetic"
    dst.mkdir(parents=True, exist_ok=True)
    size = encode_stacked(rgb, depth, a.fps, dst / "clip.mp4", crf=20, preset="medium")
    cv2.imwrite(str(dst / "poster.jpg"), cv2.cvtColor(rgb[n // 4], cv2.COLOR_RGB2BGR),
                [cv2.IMWRITE_JPEG_QUALITY, 84])
    print(f"wrote {dst / 'clip.mp4'} ({size / 1e6:.2f} MB, {n} frames)")

if __name__ == "__main__":
    main()
