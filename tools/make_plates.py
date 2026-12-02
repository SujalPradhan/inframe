#!/usr/bin/env python3
"""Clean plates + camera motion for every clip in site/clips/clips.json.

The clips are stacked RGB-over-depth (960x1080: top half RGB, bottom half depth).
A "clean plate" is the background with everything that moves removed. Our clips are
hand-held / slider shots, so a plain temporal median smears. Instead we:

1. Track the camera: per-frame similarity transform (rotation, scale, translation)
   between consecutive frames with sparse optical flow + RANSAC (movers are outliers),
   chained into a global transform per frame. (OpenCV if available; else translation
   only via phase correlation in numpy; else no motion.)
2. Every KEY_EVERY frames build a key plate: warp the frames of a +-WINDOW window into
   that key frame's coordinates and take the per-pixel median of the valid samples.
3. Write site/clips/<id>/plates/NN.jpg (key plates), plates.json (keys + per-frame
   motion) and plate.jpg (the middle key plate, the single-image fallback), and add
   "plate" and "plates" to the clips.json entry.

plates.json:
  { "fps": 25, "frames": N, "width": 960, "height": 540,
    "keys": [frameIndex, ...], "files": ["plates/00.jpg", ...],   # paths relative to the clip dir
    "motion": [[a, b, c, d, e, f], ...] }   # per frame, 2x3 row-major affine mapping that frame's
                                            # normalised top-left UV (0..1) to the reference
                                            # (frame 0) normalised UV: u' = a*u + b*v + c, v' = d*u + e*v + f

Usage: python3 tools/make_plates.py [--only football,edtech] [--key-every 25] [--window 40]
Needs ffmpeg and numpy (opencv-python-headless recommended; see tools/requirements.txt).
"""
import argparse
import json
import subprocess
import sys
from pathlib import Path

import numpy as np

try:
    import cv2  # type: ignore
except Exception:  # pragma: no cover
    cv2 = None

ROOT = Path(__file__).resolve().parent.parent
SITE = ROOT / "site"
CLIPS_JSON = SITE / "clips" / "clips.json"


def read_rgb_frames(src: Path, w: int, h: int) -> np.ndarray:
    """Decode the top (RGB) half of a stacked clip into an (N, h, w, 3) uint8 array."""
    cmd = ["ffmpeg", "-v", "error", "-i", str(src), "-vf", f"crop={w}:{h}:0:0",
           "-vsync", "0", "-f", "rawvideo", "-pix_fmt", "rgb24", "pipe:1"]
    raw = subprocess.run(cmd, check=True, stdout=subprocess.PIPE).stdout
    n = len(raw) // (w * h * 3)
    if n == 0:
        raise RuntimeError(f"no frames decoded from {src}")
    return np.frombuffer(raw, np.uint8)[: n * w * h * 3].reshape(n, h, w, 3)


def probe_fps(src: Path) -> float:
    out = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
                          "stream=r_frame_rate", "-of", "csv=p=0", str(src)],
                         check=True, stdout=subprocess.PIPE, text=True).stdout.strip()
    num, _, den = out.partition("/")
    return float(num) / float(den or 1)


def write_jpg(img: np.ndarray, dst: Path, quality: int = 3) -> None:
    h, w, _ = img.shape
    dst.parent.mkdir(parents=True, exist_ok=True)
    cmd = ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24",
           "-s", f"{w}x{h}", "-i", "pipe:0", "-q:v", str(quality), str(dst)]
    subprocess.run(cmd, check=True, input=np.ascontiguousarray(img).tobytes())


def to3(a: np.ndarray) -> np.ndarray:
    return np.vstack([a, [0, 0, 1]])


def pairwise_motion(frames: np.ndarray, work_w: int = 480) -> list:
    """3x3 pixel-space transforms P_i mapping frame i -> frame i-1 (P_0 = I)."""
    n, h, w, _ = frames.shape
    s = work_w / w
    eye = np.eye(3)
    out = [eye]
    if cv2 is None:
        # numpy phase correlation, translation only
        prev = None
        for i in range(n):
            g = frames[i, ::2, ::2].mean(axis=2)
            g = (g - g.mean()) * np.hanning(g.shape[0])[:, None] * np.hanning(g.shape[1])[None, :]
            if prev is not None:
                F = np.fft.fft2(g) * np.conj(np.fft.fft2(prev))
                r = np.fft.ifft2(F / (np.abs(F) + 1e-9)).real
                y, x = np.unravel_index(np.argmax(r), r.shape)
                if y > r.shape[0] // 2: y -= r.shape[0]
                if x > r.shape[1] // 2: x -= r.shape[1]
                m = np.eye(3); m[0, 2] = -2 * x; m[1, 2] = -2 * y
                out.append(m)
            prev = g
        return out
    prev = None
    for i in range(n):
        g = cv2.cvtColor(cv2.resize(frames[i], (work_w, int(h * s)), interpolation=cv2.INTER_AREA), cv2.COLOR_RGB2GRAY)
        if prev is not None:
            pts = cv2.goodFeaturesToTrack(prev, maxCorners=600, qualityLevel=0.01, minDistance=8)
            m = None
            if pts is not None and len(pts) >= 12:
                nxt, st, _ = cv2.calcOpticalFlowPyrLK(prev, g, pts, None, winSize=(21, 21), maxLevel=3)
                ok = st.ravel() == 1
                if ok.sum() >= 10:
                    # map points in frame i (nxt) -> frame i-1 (pts)
                    A, inl = cv2.estimateAffinePartial2D(nxt[ok], pts[ok], method=cv2.RANSAC,
                                                         ransacReprojThreshold=1.5, maxIters=4000, confidence=0.995)
                    if A is not None:
                        m = to3(A)
            if m is None:
                m = eye.copy()
            # back to full-res pixel space
            S = np.diag([s, s, 1.0])
            out.append(np.linalg.inv(S) @ m @ S)
        prev = g
    return out


def global_motion(pair: list) -> list:
    """G_i maps frame i pixel coords -> frame 0 pixel coords."""
    G = [np.eye(3)]
    for i in range(1, len(pair)):
        G.append(G[-1] @ pair[i])
    return G


def read_depth_frames(src: Path, w: int, h: int) -> np.ndarray:
    """Decode the bottom (depth, near = white) half into an (N, h, w) uint8 array."""
    cmd = ["ffmpeg", "-v", "error", "-i", str(src), "-vf", f"crop={w}:{h}:0:{h}",
           "-vsync", "0", "-f", "rawvideo", "-pix_fmt", "gray", "pipe:1"]
    raw = subprocess.run(cmd, check=True, stdout=subprocess.PIPE).stdout
    n = len(raw) // (w * h)
    return np.frombuffer(raw, np.uint8)[: n * w * h].reshape(n, h, w)


def window_frames(G: list, c: int, window: int, step: int, max_shift: float, max_scale: float) -> list:
    """Frames within +-window of c whose camera stays close to c's (keeps parallax errors small)."""
    n = len(G)
    Gc_inv = np.linalg.inv(G[c])
    idx = [c]
    for direction in (-1, 1):
        j = c + direction * step
        while 0 <= j < n and abs(j - c) <= window:
            M = Gc_inv @ G[j]
            sc = np.sqrt(abs(np.linalg.det(M[:2, :2])))
            if np.hypot(M[0, 2], M[1, 2]) > max_shift or abs(sc - 1) > max_scale:
                break
            idx.append(j)
            j += direction * step
    return sorted(idx)


def warp(img: np.ndarray, M: np.ndarray, w: int, h: int) -> np.ndarray:
    img = img.astype(np.float32)
    if cv2 is not None:
        return cv2.warpAffine(img, M[:2], (w, h), flags=cv2.INTER_LINEAR,
                              borderMode=cv2.BORDER_CONSTANT, borderValue=(np.nan,) * 4)
    dx, dy = int(round(M[0, 2])), int(round(M[1, 2]))
    out = np.full(img.shape, np.nan, np.float32)
    ys, xs = slice(max(0, dy), min(h, h + dy)), slice(max(0, dx), min(w, w + dx))
    yd, xd = slice(max(0, -dy), min(h, h - dy)), slice(max(0, -dx), min(w, w - dx))
    out[ys, xs] = img[yd, xd]
    return out


def key_plate(frames: np.ndarray, depth: np.ndarray, G: list, c: int, window: int, step: int = 3,
              depth_tol: float = 18.0) -> np.ndarray:
    """Depth-aware temporal median: per pixel, only samples whose depth is within depth_tol of the
    farthest depth seen there count. Background is far, so people standing still for a while are
    still removed as long as they move away at some point in the window."""
    n, h, w, _ = frames.shape
    idx = window_frames(G, c, window, step, max_shift=0.09 * w, max_scale=0.06)
    Gc_inv = np.linalg.inv(G[c])
    stack = np.empty((len(idx), h, w, 4), np.float32)
    for k, j in enumerate(idx):
        rgbd = np.concatenate([frames[j], depth[j][..., None]], axis=2)
        stack[k] = warp(rgbd, Gc_inv @ G[j], w, h)
    out = np.empty((h, w, 3), np.float32)
    rows = 45
    for y in range(0, h, rows):
        band = stack[:, y:y + rows]
        rgb, d = band[..., :3], band[..., 3]
        with np.errstate(all="ignore"):
            far = np.nanmin(d, axis=0)                       # near = white, so min = farthest
            keep = d <= far[None] + depth_tol
            sel = np.where(keep[..., None], rgb, np.nan)
            med = np.nanmedian(sel, axis=0)
        valid = np.isfinite(rgb[..., 0]).sum(axis=0)
        own = frames[c, y:y + rows].astype(np.float32)
        bad = (valid < max(3, len(idx) // 5))[..., None] | ~np.isfinite(med)
        out[y:y + rows] = np.where(bad, own, med)
    return np.clip(out + 0.5, 0, 255).astype(np.uint8)


def uv_affine(G: np.ndarray, w: int, h: int) -> list:
    S = np.diag([w, h, 1.0])
    U = np.linalg.inv(S) @ G @ S
    return [round(float(v), 6) for v in U[:2].ravel()]


def process(clip: dict, key_every: int, window: int) -> None:
    cid = clip["id"]
    src = SITE / clip["src"]
    w, h = int(clip.get("width", 960)), int(clip.get("height", 540))
    frames = read_rgb_frames(src, w, h)
    depth = read_depth_frames(src, w, h)
    n = min(frames.shape[0], depth.shape[0])
    frames, depth = frames[:n], depth[:n]
    fps = probe_fps(src)
    G = global_motion(pairwise_motion(frames))
    keys = list(range(key_every // 2, n, key_every))
    if not keys:
        keys = [n // 2]
    clip_dir = src.parent
    pdir = clip_dir / "plates"
    for old in pdir.glob("*.jpg"):
        old.unlink()
    files = []
    for k, c in enumerate(keys):
        img = key_plate(frames, depth, G, c, window)
        name = f"plates/{k:02d}.jpg"
        write_jpg(img, clip_dir / name, quality=4)
        files.append(name)
    mid = files[len(files) // 2]
    (clip_dir / "plate.jpg").write_bytes((clip_dir / mid).read_bytes())
    meta = {"fps": fps, "frames": n, "width": w, "height": h, "keys": keys, "files": files,
            "motion": [uv_affine(g, w, h) for g in G]}
    (clip_dir / "plates.json").write_text(json.dumps(meta, separators=(",", ":")) + "\n")
    clip["plate"] = f"clips/{cid}/plate.jpg"
    clip["plates"] = f"clips/{cid}/plates.json"
    last = G[-1]
    print(f"{cid}: {n} frames, {len(keys)} key plates, camera drift tx={last[0,2]:.0f}px ty={last[1,2]:.0f}px "
          f"scale={np.sqrt(abs(np.linalg.det(last[:2,:2]))):.3f} ({'opencv' if cv2 else 'numpy'})")


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--only", default="", help="comma separated clip ids")
    ap.add_argument("--key-every", type=int, default=12, help="frames between key plates (default 12)")
    ap.add_argument("--window", type=int, default=75, help="+- frames considered per key plate (default 75; limited by camera motion)")
    args = ap.parse_args()

    clips = json.loads(CLIPS_JSON.read_text())
    only = {s for s in args.only.split(",") if s}
    for clip in clips:
        if clip["id"].startswith("_"):
            continue
        if only and clip["id"] not in only:
            # keep fields for plates computed earlier
            cdir = (SITE / clip["src"]).parent
            if (cdir / "plates.json").exists():
                clip["plates"] = f"clips/{clip['id']}/plates.json"
            if (cdir / "plate.jpg").exists():
                clip["plate"] = f"clips/{clip['id']}/plate.jpg"
            continue
        process(clip, args.key_every, args.window)

    ordered = []
    for clip in clips:  # keep plate fields right after poster
        out = {}
        for k, v in clip.items():
            if k in ("plate", "plates"):
                continue
            out[k] = v
            if k == "poster":
                for f in ("plate", "plates"):
                    if f in clip:
                        out[f] = clip[f]
        for f in ("plate", "plates"):
            if f in clip and f not in out:
                out[f] = clip[f]
        ordered.append(out)
    CLIPS_JSON.write_text(json.dumps(ordered, indent=2, ensure_ascii=False) + "\n")
    return 0


if __name__ == "__main__":
    sys.exit(main())
