#!/usr/bin/env bash
# Checks a built Windows dictation bundle under Wine: FFmpeg is LGPL-only and converts the
# WebM/Opus that Chromium records, and whisper-cli transcribes the JFK sample with the tiny
# model, both through the CPU dispatcher and with only the baseline x64 backend.
#
#   bash scripts/windows-dictation/smoke.sh <bundle-dir>
#
# Writes <bundle-dir>/source/smoke-passed.txt and the two whisper logs on success.
set -euo pipefail

[ $# -eq 1 ] || { echo "Usage: $0 <bundle-dir>" >&2; exit 2; }
if [ -z "${DISPLAY:-}" ]; then
  exec xvfb-run -a bash "$0" "$@"
fi
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
repo=$(cd "$here/../.." && pwd -P)
dir=$(cd "$1" && pwd -P)
# shellcheck source=../windows-cross/env.sh
if [ -f "$here/windows-cross-env.sh" ]; then
  source "$here/windows-cross-env.sh"
else
  source "$repo/scripts/windows-cross/env.sh"
fi
work=${RUNNER_TEMP:-${TMPDIR:-/tmp}}/dictation-smoke
rm -rf "$work"
mkdir -p "$work"

pin() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]][sys.argv[3]])' "$dir/source/sources.json" "$1" "$2"; }

# Models are test inputs, never part of the bundle; keep a verified copy between runs.
models=${CODEWRENCH_CROSS_CACHE:-$HOME/.cache/codewrench-windows-cross}/models
mkdir -p "$models"
model="$models/$(pin smokeModel sha256).bin"
if ! echo "$(pin smokeModel sha256)  $model" | sha256sum -c --quiet - 2>/dev/null; then
  curl -fsSL --retry 3 --retry-delay 3 -o "$model.tmp" "$(pin smokeModel url)"
  echo "$(pin smokeModel sha256)  $model.tmp" | sha256sum -c --quiet - || { echo 'Smoke model checksum mismatch' >&2; exit 1; }
  mv "$model.tmp" "$model"
fi

# jfk.wav comes from the checksum-verified whisper.cpp archive inside the bundle.
tar -xzf "$dir/source/$(pin whisper file)" -C "$work" --strip-components=2 whisper.cpp-1.8.3/samples/jfk.wav
# Synthetic 440 Hz tone, generated with FFmpeg/libopus. Exercises the same WebM/Opus input
# format as Chromium MediaRecorder, independently of speech.
base64 -d "$dir/source/opus-tone.webm.b64" > "$work/tone.webm"

# Wine builds the Windows PATH from its own registry, not the Unix PATH, so DLLs resolve only
# from the program's directory and Windows itself, as on a clean Windows machine.
win() { timeout --kill-after=10 120 wine "$@"; }

# -hide_banner: the banner goes to stderr and the license to stdout, and merged they can
# interleave mid-sentence. FFmpeg wraps the LGPL 2.1 license name across two lines.
license=$(win "$dir/ffmpeg.exe" -hide_banner -L 2>&1 | tr -d '\r' | tr '\n' ' ')
grep -Eq 'GNU Lesser General Public +License' <<<"$license" || { echo "FFmpeg is not LGPL: $license" >&2; exit 1; }
win "$dir/ffmpeg.exe" -nostdin -y -i "Z:$work/tone.webm" -ar 16000 -ac 1 -c:a pcm_s16le "Z:$work/tone.wav"
[ "$(stat -c %s "$work/tone.wav")" -ge 1000 ] || { echo 'WebM/Opus conversion produced no audio' >&2; exit 1; }
win "$dir/ffmpeg.exe" -nostdin -y -i "Z:$work/jfk.wav" -ar 16000 -ac 1 -c:a pcm_s16le "Z:$work/converted.wav"

for mode in dispatch baseline; do
  bin=$dir
  if [ "$mode" = baseline ]; then
    # No optimized variants: exercise the non-AVX fallback on the same machine.
    bin="$work/baseline"
    mkdir -p "$bin"
    for file in whisper-cli.exe whisper.dll ggml.dll ggml-base.dll ggml-cpu-x64.dll; do cp "$dir/$file" "$bin/"; done
  fi
  rm -f "$work/transcript.txt"
  if ! win "$bin/whisper-cli.exe" -m "Z:$model" -f "Z:$work/converted.wav" -l en -otxt -of "Z:$work/transcript" \
      > "$work/$mode.stdout.txt" 2> "$work/$mode.stderr.txt"; then
    tail -20 "$work/$mode.stderr.txt" >&2
    echo "$mode tiny-model smoke failed or timed out" >&2
    exit 1
  fi
  grep -q 'ask not what your country' "$work/transcript.txt" ||
    { echo "$mode unexpected transcript: $(cat "$work/transcript.txt")" >&2; exit 1; }
  grep 'load_backend' "$work/$mode.stderr.txt" || true
  cp "$work/$mode.stderr.txt" "$dir/source/"
done
wineserver -k 2>/dev/null || true

echo "Conversion and tiny.en transcription passed under Wine $(wine --version) with only the bundle and Windows DLLs." \
  > "$dir/source/smoke-passed.txt"
cat "$dir/source/smoke-passed.txt"
