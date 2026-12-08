#!/usr/bin/env bash
# Builds the portable Windows x64 dictation bundle (whisper.cpp and an LGPL-only FFmpeg) on Linux
# with the pinned llvm-mingw toolchain, so no Windows machine is needed.
#
#   bash scripts/windows-dictation/cross-build.sh <output-dir>
#
# Then smoke.sh and benchmark.py run the result under Wine. The bundle keeps the complete
# corresponding sources, this recipe and its evidence in <output-dir>/source (LGPL relinking).
# Sets CODEWRENCH_DICTATION_DIR for later workflow steps when GITHUB_ENV is set.
set -euo pipefail

[ $# -eq 1 ] || { echo "Usage: $0 <output-dir>" >&2; exit 2; }
here=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
repo=$(cd "$here/../.." && pwd -P)
mkdir -p "$1/source"
out=$(cd "$1" && pwd -P)
work=${RUNNER_TEMP:-${TMPDIR:-/tmp}}/dictation-source-build
jobs=${CODEWRENCH_CROSS_JOBS:-$(nproc)}
# shellcheck source=../windows-cross/env.sh
if [ -f "$here/windows-cross-env.sh" ]; then
  source "$here/windows-cross-env.sh"
else
  source "$repo/scripts/windows-cross/env.sh"
fi

pin() { python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]][sys.argv[3]])' "$here/sources.json" "$1" "$2"; }

rm -rf "$work"
mkdir -p "$work"
archives=${CODEWRENCH_CROSS_CACHE:-$HOME/.cache/codewrench-windows-cross}/sources
mkdir -p "$archives"
for name in whisper ffmpeg; do
  file=$(pin "$name" file)
  sha=$(pin "$name" sha256)
  archive="$archives/$sha-$file"
  if ! echo "$sha  $archive" | sha256sum -c --quiet - 2>/dev/null; then
    curl -fsSL --retry 3 --retry-delay 3 --connect-timeout 20 --max-time 1800 \
      -o "$archive.tmp" "$(pin "$name" url)"
    echo "$sha  $archive.tmp" | sha256sum -c --quiet - ||
      { echo "Checksum mismatch: $file" >&2; exit 1; }
    mv "$archive.tmp" "$archive"
  fi
  cp "$archive" "$out/source/$file"
  tar -xf "$out/source/$file" -C "$work"
done
whisper="$work/whisper.cpp-1.8.3"
ffmpeg="$work/ffmpeg-8.0.1"

# The recipe travels with the bundle.
cp "$here"/* "$out/source/"
if [ ! -f "$here/windows-cross-env.sh" ]; then
  cp "$repo/scripts/windows-cross/env.sh" "$out/source/windows-cross-env.sh"
fi

# Upstream dispatch uses CPUID but misses OS AVX-state support and searches CWD; one example
# file also misses an include that newer libc++ no longer pulls in.
git -C "$whisper" apply --check "$here/whisper-runtime.patch"
git -C "$whisper" apply "$here/whisper-runtime.patch"

# Static libc++ and unwinder in every binary: the bundle imports only Windows system DLLs.
static="-static-libstdc++ -static-libgcc"
cmake -S "$whisper" -B "$work/whisper-build" -G "Unix Makefiles" -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_SYSTEM_NAME=Windows -DCMAKE_SYSTEM_PROCESSOR=AMD64 \
  -DCMAKE_C_COMPILER=x86_64-w64-mingw32-clang -DCMAKE_CXX_COMPILER=x86_64-w64-mingw32-clang++ \
  -DCMAKE_RC_COMPILER=x86_64-w64-mingw32-windres \
  -DCMAKE_USER_MAKE_RULES_OVERRIDE="$here/mingw-overrides.cmake" \
  -DCMAKE_EXE_LINKER_FLAGS="$static" -DCMAKE_SHARED_LINKER_FLAGS="$static" -DCMAKE_MODULE_LINKER_FLAGS="$static" \
  -DBUILD_SHARED_LIBS=ON -DGGML_BACKEND_DL=ON -DGGML_CPU_ALL_VARIANTS=ON -DGGML_NATIVE=OFF -DGGML_OPENMP=OFF -DGGML_LLAMAFILE=ON \
  -DGGML_SSE42=OFF -DGGML_BMI2=OFF -DGGML_AVX=OFF -DGGML_AVX2=OFF -DGGML_AVX512=OFF -DGGML_FMA=OFF -DGGML_F16C=OFF \
  -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF -DWHISPER_SDL2=OFF
cmake --build "$work/whisper-build" --target whisper-cli --parallel "$jobs"
cp "$work/whisper-build/bin/whisper-cli.exe" "$work/whisper-build/bin/"*.dll "$out/"
for dll in whisper.dll ggml.dll ggml-base.dll ggml-cpu-x64.dll ggml-cpu-haswell.dll; do
  test -f "$out/$dll" || { echo "Missing runtime backend: $dll" >&2; exit 1; }
done
cp "$work/whisper-build/CMakeCache.txt" "$out/source/whisper-CMakeCache.txt"

(
  cd "$ffmpeg"
  ./configure --enable-cross-compile --cross-prefix=x86_64-w64-mingw32- --target-os=mingw32 --arch=x86_64 \
    --cc=x86_64-w64-mingw32-clang --cxx=x86_64-w64-mingw32-clang++ \
    --disable-autodetect --disable-everything --disable-network --disable-gpl --disable-nonfree \
    --disable-shared --enable-static --disable-doc --disable-debug --disable-x86asm \
    --disable-ffplay --disable-ffprobe --enable-ffmpeg \
    --enable-protocol=file,pipe --enable-demuxer=matroska,wav \
    --enable-decoder=opus,pcm_s16le,pcm_s24le,pcm_s32le,pcm_f32le,pcm_f64le \
    --enable-muxer=wav --enable-encoder=pcm_s16le --enable-filter=aresample,aformat,anull \
    --extra-ldflags=-static
  make -j"$jobs" ffmpeg.exe
)
cp "$ffmpeg/ffmpeg.exe" "$out/"
cp "$ffmpeg/ffbuild/config.mak" "$ffmpeg/config.h" "$out/source/"

cp "$whisper/LICENSE" "$out/source/whisper-LICENSE.txt"
cp "$ffmpeg/COPYING.LGPLv2.1" "$out/source/FFmpeg-LGPL-2.1.txt"
cp "$CODEWRENCH_CROSS_LLVM_MINGW/LICENSE.TXT" "$out/source/llvm-mingw-LICENSE.txt"
x86_64-w64-mingw32-clang --version > "$out/source/compiler-version.txt"
{
  echo "Built on $(uname -sm) with:"
  for complete in "$CODEWRENCH_CROSS_LLVM_MINGW/.complete" "$(dirname "$(command -v cmake)")/../.complete"; do
    paste -sd' ' "$complete"
  done
} > "$out/source/toolchain.txt"

# Reject dependencies on build-machine runtimes (libc++, libunwind, winpthread, MSVC, OpenMP).
# Only Windows OS DLLs and the shipped Whisper libraries may be imported.
for exe in "$out/ffmpeg.exe" "$out/whisper-cli.exe" "$out/"*.dll; do
  llvm-objdump -p "$exe" > "$out/source/$(basename "$exe").imports.txt"
  while read -r dll; do
    case "${dll,,}" in
      kernel32.dll|advapi32.dll|bcrypt.dll|msvcrt.dll|ucrtbase.dll|ntdll.dll|ole32.dll|shell32.dll|user32.dll|ws2_32.dll|secur32.dll|api-ms-win-*.dll) ;;
      whisper.dll|ggml.dll|ggml-base.dll)
        test -f "$out/${dll,,}" || { echo "Missing bundled DLL: $dll" >&2; exit 1; } ;;
      *) echo "Unexpected DLL dependency in $exe: $dll" >&2; exit 1 ;;
    esac
  done < <(sed -n 's/.*DLL Name: //p' "$out/source/$(basename "$exe").imports.txt" | tr -d '\r')
done

cat > "$out/NOTICE.txt" <<'EOF'
This distribution includes whisper.cpp v1.8.3 (MIT) and FFmpeg 8.0.1
(LGPL version 2.1 or later), built without GPL or nonfree components.
Copyright belongs to the respective upstream contributors; see the bundled
source archives and licenses. No speech model is included. The bundled ggml
tinyBLAS kernels are MIT-licensed Copyright 2024 Mozilla Foundation; their
notice is in the source archive (ggml/src/ggml-cpu/llamafile/sgemm.cpp).
The C and C++ runtime parts linked into the programs come from llvm-mingw
(LLVM: Apache 2.0 with LLVM Exceptions, see source/llvm-mingw-LICENSE.txt;
mingw-w64 runtime: public domain and permissive licenses).

Complete corresponding sources, build scripts, configuration and provenance
are in source/. To rebuild or modify the tools, run cross-build.sh on Linux
x86_64 with curl, git, make, python3, xvfb, xauth and Wine runtime libraries
(FreeType, Fontconfig and X11); windows-cross-env.sh downloads the
pinned llvm-mingw cross compiler, CMake and Wine (toolchain.txt lists them
with their checksums). smoke.sh downloads a test-only model outside the bundle
and runs the programs under Wine. This is a source-rebuild recipe, not a
guarantee of bit-identical compiler output. Static FFmpeg has no external
codec libraries; its full source permits rebuilding/relinking.
The executables are independent command-line programs. Users may replace them
with compatible modified builds; reverse engineering to debug modifications
to LGPL components is permitted. FFmpeg: https://ffmpeg.org/
EOF

if [ -n "${GITHUB_ENV:-}" ]; then echo "CODEWRENCH_DICTATION_DIR=$out" >> "$GITHUB_ENV"; fi
echo "Windows dictation bundle: $out"
