#!/usr/bin/env bash
# Download, trim and package demo clips from tools/clips_manifest.json.
# Run from the repo root (macOS/Linux). Needs: curl, ffmpeg, ffprobe, python3.
# Idempotent: existing downloads / outputs are reused (FORCE=1 to redo).
# Testing: FETCH_LOCAL_SRC=/path/file.mp4 uses that file for every clip (no network).
set -euo pipefail
cd "$(dirname "$0")/.."
MANIFEST=tools/clips_manifest.json
DL=tools/work/download RAW=tools/work/raw
mkdir -p "$DL" "$RAW"
for c in curl ffmpeg ffprobe python3; do command -v $c >/dev/null || { echo "ERROR: missing $c" >&2; exit 1; }; done
FORCE=${FORCE:-0}
fail() { echo "ERROR: $*" >&2; exit 1; }

# id, mp4_url, backup_mp4_url, trim_start, trim_dur  (tab-separated)
python3 -I - "$MANIFEST" <<'PY' > "$DL/.list.tsv"
import json,sys
for c in json.load(open(sys.argv[1])):
    print("\t".join(str(x) for x in (c["id"],c["mp4_url"],c.get("backup_mp4_url",""),c.get("trim_start",0),c.get("trim_dur",12))))
PY

fetch() { # url dest
  curl -fL --retry 3 --connect-timeout 20 -A "Mozilla/5.0" -o "$2.part" "$1" && \
  ffprobe -v error -show_entries format=duration -of csv=p=0 "$2.part" >/dev/null && mv "$2.part" "$2"
}

while IFS=$'\t' read -r id url backup ts td <&3; do
  src="$DL/$id.mp4"; out="$RAW/$id.mp4"; poster="site/clips/$id/poster.jpg"
  echo "== $id"
  if [ -n "${FETCH_LOCAL_SRC:-}" ]; then
    cp "$FETCH_LOCAL_SRC" "$src"
  elif [ "$FORCE" = 1 ] || [ ! -s "$src" ]; then
    rm -f "$src"
    echo "  downloading $url"
    if ! fetch "$url" "$src"; then
      [ -n "$backup" ] || fail "$id: download failed and no backup"
      echo "  primary failed, trying backup $backup" >&2
      fetch "$backup" "$src" || fail "$id: primary and backup downloads failed"
    fi
  fi
  dur=$(ffprobe -v error -show_entries format=duration -of csv=p=0 "$src") || fail "$id: unreadable source"
  # clamp window to the source length
  read -r ts2 td2 < <(python3 -I -c "
import sys
d,ts,td=map(float,sys.argv[1:4])
if ts+td>d: ts=max(0,d-td)
td=min(td,d-ts)
print('%.2f %.2f'%(ts,td))" "$dur" "$ts" "$td")
  if [ "$FORCE" = 1 ] || [ ! -s "$out" ]; then
    ffmpeg -v error -y -ss "$ts2" -t "$td2" -i "$src" -an \
      -vf "fps=25,scale=960:540:force_original_aspect_ratio=increase,crop=960:540,setsar=1" \
      -c:v libx264 -preset slow -crf 20 -pix_fmt yuv420p -movflags +faststart "$out" || fail "$id: ffmpeg trim failed"
  fi
  mkdir -p "site/clips/$id"
  mid=$(python3 -I -c "import sys;print(float(sys.argv[1])/2)" "$td2")
  ffmpeg -v error -y -ss "$mid" -i "$out" -frames:v 1 -q:v 4 "$poster" || fail "$id: poster failed"
  info=$(ffprobe -v error -select_streams v:0 -show_entries stream=width,height,r_frame_rate,pix_fmt,codec_name -of csv=p=0 "$out")
  [ "$info" = "h264,960,540,yuv420p,25/1" ] || fail "$id: unexpected output format: $info"
  echo "  ok: $out ($td2 s from $ts2 s)"
done 3< "$DL/.list.tsv"

python3 -I - "$MANIFEST" <<'PY'
import json,sys
m=json.load(open(sys.argv[1]))
clips=[{"id":c["id"],"title":c["title"],"genre":c["genre"],
  "src":f"clips/{c['id']}/clip.mp4","poster":f"clips/{c['id']}/poster.jpg",
  "width":960,"height":540,
  "credit":{"author":c["author"],"source":c["source"],"url":c["page_url"],"license":c["license"]},
  "start":c["start"]} for c in m]
json.dump(clips,open("site/clips/clips.json","w"),indent=2,ensure_ascii=False); open("site/clips/clips.json","a").write("\n")
lines=["# Credits\n","Video clips are free stock footage. The Pexels License and the Pixabay Content License allow free use and modification, with no attribution required (given here anyway).\n"]
for c in m:
    lines.append(f"- **{c['title']}** ({c['genre']}) by {c['author']} on {c['source']}: <{c['page_url']}> ({c['license']})")
open("CREDITS.md","w").write("\n".join(lines)+"\n")
print("wrote site/clips/clips.json and CREDITS.md")
PY
echo "Done. Next: run the depth pipeline to create site/clips/<id>/clip.mp4."
