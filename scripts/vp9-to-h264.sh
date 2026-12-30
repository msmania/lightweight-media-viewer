#!/usr/bin/env bash
# Usage: vp9-to-h264.sh DIR [REMOTE:BUCKET/FOLDER]
#
# Converts the VP9 videos in DIR to H.264, into DIR-h264. With a destination, it
# then makes thumbnails and uploads what the bucket does not have yet: the
# converted videos, the originals that are not VP9, and the thumbnails.
# DIR is never changed. Safe to stop and run again. Needs ffmpeg and rclone.
set -euo pipefail
export LC_ALL=C.UTF-8

usage="Usage: $0 DIR [REMOTE:BUCKET/FOLDER]"
src=$(realpath -- "${1:?$usage}")
dest=${2:-}
out=$src-h264
die() { echo "$*" >&2; exit 1; }
[[ -d $src ]] || die "Not a folder: $src"
for tool in ffmpeg ffprobe ${dest:+rclone}; do
  command -v "$tool" >/dev/null || die "$tool is not installed, or not in PATH"
done
if [[ -n $dest ]]; then
  [[ $dest =~ ^([^:/]+:[^/]+)(/(.*[^/]))?/*$ ]] || die "The destination must look like r2:my-bucket/videos"
  bucket=${BASH_REMATCH[1]}
  folder=${BASH_REMATCH[3]:+${BASH_REMATCH[3]}/}
fi

mkdir -p -- "$out"
keep=$(mktemp)
tmp=
trap 'rm -f -- "$keep" ${tmp:+"$tmp"}' EXIT
trap 'exit 130' INT TERM

# Fills `info` with what ffprobe knows about a video; empty when it is unreadable.
declare -A info
probe() {
  local name value
  info=()
  while IFS='=' read -r name value; do
    # Skips the blank lines and number tables among the details.
    if [[ $name =~ ^[A-Za-z_:.]+$ ]]; then info[$name]=${value%$'\r'}; fi
  done < <(
    # Everything, not chosen entries: their names differ between ffprobe versions.
    # The whole file's duration and date come last, so they replace the track's.
    ffprobe -v error -select_streams v:0 -of default=nw=1 -show_streams -show_format "$1" </dev/null || true)
}
# The filters that turn HDR into ordinary colors, or nothing for other videos.
to_sdr() {
  [[ ${info[color_transfer]:-} =~ ^(smpte2084|arib-std-b67)$ ]] || return 0
  echo 'zscale=t=linear:npl=203,format=gbrpf32le,zscale=p=bt709,tonemap=mobius:desat=0,zscale=t=bt709:m=bt709:r=tv,'
}
videos() {
  find "$1" -name .viewer -prune -o -type f \( -iname '*.mov' -o -iname '*.mp4' -o -iname '*.m4v' \) -print0 | sort -z
}

new=0 old=0 other=0 failed=0
fail() { echo "FAILED, $1" >&2; failed=$((failed + 1)); }

while IFS= read -r -d '' f; do
  rel=${f#"$src"/}
  target=$out/$rel.mp4
  if [[ -s $target ]]; then old=$((old + 1)); continue; fi
  probe "$f"
  if [[ -z ${info[codec_name]:-} ]]; then fail "unreadable: $rel"; continue; fi
  if [[ ${info[codec_name]} != vp9 ]]; then
    other=$((other + 1))
    printf '%s\n' "$rel" >>"$keep"
    continue
  fi
  echo "Converting $rel"
  mkdir -p -- "$(dirname -- "$target")"
  tmp=$target.partial
  before=${info[duration]:-0}
  if ! ffmpeg -v error -nostdin -y -i "$f" -map 0:v:0 -map '0:a:0?' -map_metadata 0 \
    -vf "$(to_sdr)format=yuv420p" -c:v libx264 -crf 21 -c:a aac -b:a 160k -movflags +faststart -f mp4 "$tmp"; then
    fail "could not convert: $rel"
  # A damaged video can end early without an error.
  elif probe "$tmp"; ! awk -v a="$before" -v b="${info[duration]:-0}" 'BEGIN { exit !(b > 0 && (a - b) ^ 2 < 1) }'; then
    fail "the converted video is shorter: $rel"
  else
    touch -r "$f" -- "$tmp"
    mv -- "$tmp" "$target"
    new=$((new + 1))
  fi
  rm -f -- "$tmp"
  tmp=
done < <(videos "$src")
echo "Converted $new, already done $old, not VP9 $other, failed $failed"
if [[ -z $dest ]]; then exit $((failed > 0)); fi

# --- Thumbnails, in the layout that the viewer reads (see src/media.ts).

entries=()
index=$out/.viewer/index/$(date -u +%Y-%m-%dT%H-%M-%SZ)-$$.json
mkdir -p -- "$out/.viewer/index"
# An earlier version of this script could write entries without details. Forgetting
# them makes those thumbnails again, and the viewer prefers the newer entry.
grep -rlZF -- '"width":0,' "$out/.viewer/index" | xargs -0r rm -f -- || true

thumbnail() { # video file, its path below DIR or DIR-h264
  local key=$folder$2 size thumb quoted entry width height taken
  size=$(stat -c %s -- "$1")
  thumb=$out/.viewer/thumb/$key.jpg
  quoted=${key//\\/\\\\}
  quoted=\"${quoted//\"/\\\"}\"
  entry="$quoted:{\"size\":$size,"
  if [[ -s $thumb ]] && grep -rqF -- "$entry" "$out/.viewer/index"; then return; fi

  probe "$1"
  if [[ -z ${info[width]:-} ]]; then fail "unreadable: $2"; return; fi
  width=${info[width]} height=${info[height]}
  if [[ ${info[rotation]:-0} =~ ^-?(90|270)$ ]]; then width=${info[height]} height=${info[width]}; fi
  # The date with its time zone if there is one, or else the file's own.
  taken=${info[TAG:com.apple.quicktime.creationdate]:-${info[TAG:creation_time]:-}}
  if [[ $taken =~ ^(199|2[0-9]{2})[0-9]- ]]; then
    taken=$(sed -E 's/\.[0-9]+//; s/([+-][0-9]{2})([0-9]{2})$/\1:\2/' <<<"$taken")
  else
    taken=$(date -u -r "$1" +%Y-%m-%dT%H:%M:%SZ)
  fi

  echo "Thumbnail $2"
  mkdir -p -- "$(dirname -- "$thumb")"
  tmp=$thumb.partial
  if ffmpeg -v error -nostdin -y -ss "$(awk -v d="${info[duration]:-0}" 'BEGIN { print d < 2 ? d / 2 : 1 }')" -i "$1" \
    -map 0:v:0 -frames:v 1 -update 1 -vf "scale=-2:'min(360,ih)',$(to_sdr)format=yuvj420p" -q:v 4 -f mjpeg "$tmp" && [[ -s $tmp ]]; then
    entries+=("$entry\"taken\":\"$taken\",\"width\":$width,\"height\":$height,\"duration\":$(printf %.0f "${info[duration]:-0}")}")
    # Before the thumbnail, so that stopping here only repeats this one.
    (IFS=,; printf '{%s}\n' "${entries[*]}") >"$index.partial"
    mv -- "$index.partial" "$index"
    mv -- "$tmp" "$thumb"
  else
    fail "no thumbnail: $2"
    rm -f -- "$tmp"
  fi
  tmp=
}
while IFS= read -r -d '' f; do thumbnail "$f" "${f#"$out"/}"; done < <(videos "$out")
while IFS= read -r rel; do thumbnail "$src/$rel" "$rel"; done <"$keep"
echo "Made ${#entries[@]} thumbnails"

# --- Upload. The videos go first, so a thumbnail never lacks its video.

upload() { rclone copy "$@" --s3-no-check-bucket --progress; }
upload "$out" "$dest" --ignore-existing --include '*.mp4'
if [[ -s $keep ]]; then upload "$src" "$dest" --ignore-existing --files-from-raw "$keep"; fi
upload "$out/.viewer" "$bucket/.viewer" --size-only --exclude '*.partial'
exit $((failed > 0))
