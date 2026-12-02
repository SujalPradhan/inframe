#!/usr/bin/env python3
"""Offline depth pipeline for "Step into the video".

    python tools/depth_pipeline.py <id> [<id> ...]            # reads tools/work/raw/<id>.mp4
    python tools/depth_pipeline.py --all                       # every tools/work/raw/*.mp4
    python tools/depth_pipeline.py football --fake-depth       # no model: validates packing only

For every clip it writes site/clips/<id>/clip.mp4 in the stacked format of docs/ARCHITECTURE.md:
top half RGB (W x H), bottom half depth (W x H, grey, near = white, far = black), H.264 yuv420p,
+faststart, no audio. It also writes site/clips/<id>/poster.jpg if there is none yet.

Depth: Depth Anything V2 Small (HF transformers, "depth-anything/Depth-Anything-V2-Small-hf").
The model predicts relative inverse depth (disparity, bigger = nearer), which is exactly the
"near = white" convention. Device: mps > cuda > cpu (override with --device).

Temporal stability (monocular depth flickers frame to frame, mostly as a per-frame scale/shift):
  1. per-frame affine alignment (scale + shift, robust IRLS) of each frame to a running reference,
  2. ONE global normalisation per clip from robust percentiles over all frames,
  3. edge-preserving temporal smoothing: forward + backward EMA whose weight drops where the
     depth changes a lot (moving objects keep sharp, static background stops shimmering),
  4. colour-guided upsampling (guided filter on the RGB frame) so depth edges hug object edges.
Encoding spends more bits on the depth half via an x264 ROI (addroi) and steps the CRF up until
the file fits the size budget (default 8 MB).
"""
from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
from pathlib import Path

import numpy as np

try:
    import cv2
except ImportError:  # pragma: no cover
    sys.exit("opencv-python-headless is required: pip install -r tools/requirements.txt")

ROOT = Path(__file__).resolve().parent.parent
RAW = ROOT / "tools" / "work" / "raw"
OUT = ROOT / "site" / "clips"
MODEL_ID = "depth-anything/Depth-Anything-V2-Small-hf"


def log(*a):
    print(*a, flush=True)


# --------------------------------------------------------------------------------------------
# Video IO (ffmpeg pipes)
# --------------------------------------------------------------------------------------------
def probe_fps(path: Path) -> float:
    out = subprocess.check_output([
        "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries",
        "stream=avg_frame_rate,r_frame_rate", "-of", "json", str(path)])
    s = json.loads(out)["streams"][0]
    for key in ("avg_frame_rate", "r_frame_rate"):
        num, _, den = s.get(key, "0/1").partition("/")
        if float(den or 1) and float(num) > 0:
            return float(num) / float(den or 1)
    return 25.0


def read_frames(path: Path, w: int, h: int, max_seconds: float, fps: float | None) -> tuple[np.ndarray, float]:
    src_fps = probe_fps(path)
    out_fps = fps or src_fps
    vf = f"scale={w}:{h}:force_original_aspect_ratio=increase:flags=lanczos,crop={w}:{h}"
    if fps:
        vf = f"fps={fps}," + vf
    cmd = ["ffmpeg", "-v", "error", "-i", str(path)]
    if max_seconds > 0:
        cmd += ["-t", f"{max_seconds}"]
    cmd += ["-vf", vf, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]
    raw = subprocess.run(cmd, check=True, stdout=subprocess.PIPE).stdout
    n = len(raw) // (w * h * 3)
    if n == 0:
        raise RuntimeError(f"no frames decoded from {path}")
    return np.frombuffer(raw, np.uint8)[: n * w * h * 3].reshape(n, h, w, 3), out_fps


def encode_stacked(rgb: np.ndarray, depth: np.ndarray, fps: float, dst: Path, crf: int,
                   preset: str) -> int:
    """Pipe stacked frames into x264. The depth half gets a negative quant offset (ROI)."""
    n, h, w, _ = rgb.shape
    tmp = dst.with_suffix(".tmp.mp4")
    # addroi: qoffset in [-1, 1]; negative = better quality. Depth gradients are smooth and cheap,
    # so making them near-lossless costs few bytes; the RGB half takes the base CRF.
    vf = f"addroi=x=0:y={h}:w={w}:h={h}:qoffset=-0.35"
    cmd = ["ffmpeg", "-v", "error", "-y", "-f", "rawvideo", "-pix_fmt", "rgb24",
           "-s", f"{w}x{2 * h}", "-r", f"{fps:.6g}", "-i", "-",
           "-vf", vf, "-c:v", "libx264", "-preset", preset, "-crf", str(crf),
           "-pix_fmt", "yuv420p", "-profile:v", "high", "-g", str(int(round(fps * 2))),
           "-x264-params", "aq-mode=3:deblock=-1,-1",
           "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
           "-movflags", "+faststart", "-an", str(tmp)]
    p = subprocess.Popen(cmd, stdin=subprocess.PIPE)
    frame = np.empty((2 * h, w, 3), np.uint8)
    try:
        for i in range(n):
            frame[:h] = rgb[i]
            frame[h:] = depth[i][..., None]
            p.stdin.write(frame.tobytes())
    finally:
        p.stdin.close()
    if p.wait() != 0:
        raise RuntimeError("ffmpeg encode failed")
    tmp.replace(dst)
    return dst.stat().st_size


# --------------------------------------------------------------------------------------------
# Depth model
# --------------------------------------------------------------------------------------------
class DepthModel:
    def __init__(self, device: str | None, threads: int, half: bool):
        import torch
        from transformers import AutoModelForDepthEstimation

        if threads:
            torch.set_num_threads(threads)
        if device is None:
            if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
                device = "mps"
            elif torch.cuda.is_available():
                device = "cuda"
            else:
                device = "cpu"
        self.torch = torch
        self.device = device
        self.dtype = torch.float16 if (half and device != "cpu") else torch.float32
        self.model = AutoModelForDepthEstimation.from_pretrained(MODEL_ID).to(device, self.dtype).eval()
        self.mean = np.array([0.485, 0.456, 0.406], np.float32)
        self.std = np.array([0.229, 0.224, 0.225], np.float32)
        log(f"  model on {device} ({self.dtype}), torch threads={torch.get_num_threads()}")

    def __call__(self, frames: np.ndarray, iw: int, ih: int) -> np.ndarray:
        x = np.stack([cv2.resize(f, (iw, ih), interpolation=cv2.INTER_AREA) for f in frames])
        x = (x.astype(np.float32) / 255.0 - self.mean) / self.std
        t = self.torch.from_numpy(x.transpose(0, 3, 1, 2).copy()).to(self.device, self.dtype)
        with self.torch.inference_mode():
            d = self.model(pixel_values=t).predicted_depth
        if d.dim() == 4:
            d = d[:, 0]
        return d.float().cpu().numpy()


def fake_depth(frames: np.ndarray, iw: int, ih: int) -> np.ndarray:
    """Plausible stand-in for testing the pipeline without the model: a floor-like vertical
    gradient (bottom = near) plus a little local structure from the image, with random per-frame
    scale/shift jitter so the temporal stabilisation code path is exercised."""
    out = []
    ramp = np.linspace(0.15, 1.0, ih, dtype=np.float32)[:, None]
    rng = np.random.default_rng(0)
    for f in frames:
        g = cv2.cvtColor(cv2.resize(f, (iw, ih), interpolation=cv2.INTER_AREA), cv2.COLOR_RGB2GRAY)
        g = cv2.GaussianBlur(g.astype(np.float32) / 255.0, (0, 0), 3)
        d = ramp * 6.0 + g * 2.0
        out.append(d * rng.uniform(0.9, 1.1) + rng.uniform(-0.3, 0.3))
    return np.stack(out).astype(np.float32)


# --------------------------------------------------------------------------------------------
# Temporal stabilisation
# --------------------------------------------------------------------------------------------
def align_affine(src: np.ndarray, ref: np.ndarray, iters: int = 3) -> tuple[float, float]:
    """Robust least squares for (s, t) minimising |s*src + t - ref| (IRLS, Huber-ish weights)."""
    a = src[::2, ::2].ravel().astype(np.float64)
    b = ref[::2, ::2].ravel().astype(np.float64)
    wgt = np.ones_like(a)
    s, t = 1.0, 0.0
    for _ in range(iters):
        sw = wgt.sum()
        ma, mb = (wgt * a).sum() / sw, (wgt * b).sum() / sw
        va = (wgt * (a - ma) ** 2).sum()
        if va < 1e-12:
            break
        s = (wgt * (a - ma) * (b - mb)).sum() / va
        t = mb - s * ma
        r = np.abs(s * a + t - b)
        scale = np.median(r) * 1.4826 + 1e-6
        wgt = 1.0 / np.maximum(1.0, r / (1.5 * scale))  # moving objects get down-weighted
    return float(s), float(t)


def stabilise_scale(raw: np.ndarray) -> np.ndarray:
    """Remove per-frame scale/shift flicker by aligning each frame to a slow running reference."""
    out = np.empty_like(raw)
    out[0] = raw[0]
    ref = raw[0].copy()
    for i in range(1, len(raw)):
        s, t = align_affine(raw[i], ref)
        s = float(np.clip(s, 0.5, 2.0))
        out[i] = raw[i] * s + t
        ref = 0.8 * ref + 0.2 * out[i]
    return out


def temporal_smooth(d: np.ndarray, strength: float, sigma: float) -> np.ndarray:
    """Forward + backward edge-preserving EMA (zero lag on average, no ghosting on movers)."""
    if strength <= 0:
        return d

    def run(seq):
        res = np.empty_like(seq)
        acc = seq[0].copy()
        res[0] = acc
        for i in range(1, len(seq)):
            diff = np.abs(seq[i] - acc)
            k = strength * np.exp(-(diff / sigma) ** 2)  # keep history only where it agrees
            acc = acc * k + seq[i] * (1.0 - k)
            res[i] = acc
        return res

    fwd = run(d)
    bwd = run(d[::-1])[::-1]
    return 0.5 * (fwd + bwd)


def guided_filter(guide: np.ndarray, src: np.ndarray, r: int, eps: float) -> np.ndarray:
    """He et al. guided filter (grey guide). guide/src float32 in [0,1], same size."""
    ksz = (2 * r + 1, 2 * r + 1)
    box = lambda x: cv2.boxFilter(x, -1, ksz, borderType=cv2.BORDER_REFLECT)
    mI, mp = box(guide), box(src)
    cov = box(guide * src) - mI * mp
    var = box(guide * guide) - mI * mI
    a = cov / (var + eps)
    b = mp - a * mI
    return box(a) * guide + box(b)


# --------------------------------------------------------------------------------------------
# Main per-clip routine
# --------------------------------------------------------------------------------------------
def process(cid: str, args, model) -> dict:
    src = Path(args.input) if args.input else RAW / f"{cid}.mp4"
    if not src.exists():
        raise FileNotFoundError(src)
    dst_dir = OUT / cid
    dst_dir.mkdir(parents=True, exist_ok=True)
    t0 = time.perf_counter()
    W, H = args.width, args.height
    frames, fps = read_frames(src, W, H, args.max_seconds, args.fps)
    n = len(frames)
    t_read = time.perf_counter() - t0
    log(f"[{cid}] {n} frames {W}x{H} @ {fps:.3g} fps (decode {t_read:.1f}s)")

    # Inference resolution: multiples of 14 (ViT patch), keep aspect.
    iw = max(14, int(round(args.infer_width / 14)) * 14)
    ih = max(14, int(round(iw * H / W / 14)) * 14)
    t1 = time.perf_counter()
    raw = np.empty((n, ih, iw), np.float32)
    for i in range(0, n, args.batch):
        batch = frames[i:i + args.batch]
        d = fake_depth(batch, iw, ih) if model is None else model(batch, iw, ih)
        if d.shape[1:] != (ih, iw):
            d = np.stack([cv2.resize(x, (iw, ih), interpolation=cv2.INTER_LINEAR) for x in d])
        raw[i:i + len(batch)] = d
        if (i // args.batch) % 10 == 0:
            done = i + len(batch)
            el = time.perf_counter() - t1
            log(f"  depth {done}/{n}  {el / done * 1000:.0f} ms/frame")
    t_inf = time.perf_counter() - t1

    t2 = time.perf_counter()
    d = stabilise_scale(raw)
    sample = d[:, ::4, ::4]
    lo, hi = np.percentile(sample, [args.lo_pct, args.hi_pct])
    d = np.clip((d - lo) / max(hi - lo, 1e-6), 0.0, 1.0)
    if args.gamma != 1.0:
        d = d ** args.gamma
    d = temporal_smooth(d, args.temporal, args.temporal_sigma)

    depth8 = np.empty((n, H, W), np.uint8)
    for i in range(n):
        up = cv2.resize(d[i], (W, H), interpolation=cv2.INTER_CUBIC)
        g = cv2.cvtColor(frames[i], cv2.COLOR_RGB2GRAY).astype(np.float32) / 255.0
        up = guided_filter(g, up, r=args.guided_radius, eps=args.guided_eps)
        depth8[i] = np.clip(up * 255.0 + 0.5, 0, 255).astype(np.uint8)
    t_post = time.perf_counter() - t2

    t3 = time.perf_counter()
    dst = dst_dir / "clip.mp4"
    crf = args.crf
    while True:
        size = encode_stacked(frames, depth8, fps, dst, crf, args.preset)
        if size <= args.max_mb * 1e6 or crf >= 30:
            break
        log(f"  {size / 1e6:.2f} MB > {args.max_mb} MB at crf {crf}; retrying")
        crf += 2
    t_enc = time.perf_counter() - t3

    poster = dst_dir / "poster.jpg"
    if not poster.exists() or args.poster:
        mid = frames[n // 2]
        cv2.imwrite(str(poster), cv2.cvtColor(mid, cv2.COLOR_RGB2BGR), [cv2.IMWRITE_JPEG_QUALITY, 84])
    if args.preview:
        cv2.imwrite(str(dst_dir / "depth_preview.jpg"),
                    np.vstack([cv2.cvtColor(frames[n // 2], cv2.COLOR_RGB2BGR),
                               cv2.cvtColor(depth8[n // 2], cv2.COLOR_GRAY2BGR)]))

    total = time.perf_counter() - t0
    stats = dict(id=cid, frames=n, fps=round(fps, 3), infer=f"{iw}x{ih}", crf=crf,
                 size_mb=round(size / 1e6, 2), decode_s=round(t_read, 1), depth_s=round(t_inf, 1),
                 ms_per_frame=round(t_inf / n * 1000), post_s=round(t_post, 1),
                 encode_s=round(t_enc, 1), total_s=round(total, 1),
                 norm=[round(float(lo), 4), round(float(hi), 4)], fake=model is None)
    log(f"[{cid}] done: {json.dumps(stats)}")
    return stats


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("ids", nargs="*", help="clip ids (tools/work/raw/<id>.mp4)")
    ap.add_argument("--all", action="store_true", help="process every tools/work/raw/*.mp4")
    ap.add_argument("--input", help="explicit input file (single id only)")
    ap.add_argument("--width", type=int, default=960)
    ap.add_argument("--height", type=int, default=540)
    ap.add_argument("--fps", type=float, default=None, help="resample to this fps (default: keep)")
    ap.add_argument("--max-seconds", type=float, default=15.0)
    ap.add_argument("--infer-width", type=int, default=518, help="model input width (x14)")
    ap.add_argument("--batch", type=int, default=4)
    ap.add_argument("--threads", type=int, default=os.cpu_count() or 4)
    ap.add_argument("--device", choices=["mps", "cuda", "cpu"], default=None)
    ap.add_argument("--half", action="store_true", help="fp16 on mps/cuda")
    ap.add_argument("--fake-depth", action="store_true", help="skip the model (pipeline test)")
    ap.add_argument("--lo-pct", type=float, default=2.0)
    ap.add_argument("--hi-pct", type=float, default=98.5)
    ap.add_argument("--gamma", type=float, default=1.0, help="<1 spreads the far range")
    ap.add_argument("--temporal", type=float, default=0.75, help="EMA keep factor 0..0.95")
    ap.add_argument("--temporal-sigma", type=float, default=0.06, help="depth change that breaks the EMA")
    ap.add_argument("--guided-radius", type=int, default=6)
    ap.add_argument("--guided-eps", type=float, default=2e-3)
    ap.add_argument("--crf", type=int, default=20)
    ap.add_argument("--preset", default="slow")
    ap.add_argument("--max-mb", type=float, default=8.0)
    ap.add_argument("--poster", action="store_true", help="overwrite an existing poster.jpg")
    ap.add_argument("--preview", action="store_true", help="also write depth_preview.jpg")
    args = ap.parse_args()

    ids = list(args.ids)
    if args.all:
        ids += sorted(p.stem for p in RAW.glob("*.mp4") if p.stem not in ids)
    if not ids:
        ap.error("no clip ids given")
    if args.input and len(ids) != 1:
        ap.error("--input needs exactly one id")
    if not shutil.which("ffmpeg"):
        sys.exit("ffmpeg not found on PATH")

    model = None if args.fake_depth else DepthModel(args.device, args.threads, args.half)
    results = []
    for cid in ids:
        try:
            results.append(process(cid, args, model))
        except Exception as e:  # keep going with the other clips
            log(f"[{cid}] FAILED: {e}")
    log("\nsummary:")
    for r in results:
        log(f"  {r['id']:<10} {r['frames']:>4} fr  depth {r['depth_s']:>6}s ({r['ms_per_frame']} ms/fr)"
            f"  total {r['total_s']:>6}s  {r['size_mb']} MB  crf {r['crf']}")
    if len(results) < len(ids):
        sys.exit(1)


if __name__ == "__main__":
    main()
