#!/usr/bin/env bash
# The pinned Linux toolchain that builds CodeWrench for Windows x64 on our own Linux runners
# (Owner, 2026-11-18: "We have our server. We should be using that!").
#
#   source scripts/windows-cross/env.sh          # this shell
#   bash scripts/windows-cross/env.sh --github   # later steps of a workflow job
#
# Downloads once into $CODEWRENCH_CROSS_CACHE (default ~/.cache/codewrench-windows-cross) and
# checks every archive against the sha256 below. Nothing here needs a Microsoft licence:
#   llvm-mingw  clang, lld and the mingw-w64 UCRT headers and import libraries (Rust, whisper.cpp,
#               FFmpeg). C and C++ runtimes are linked statically, so the outputs import only
#               Windows system DLLs.
#   Wine        runs the Windows programs we build (dictation smoke and benchmark) and the NSIS
#               installer stub electron-builder executes to write the uninstaller.
#   CMake       a pinned release; the runner image has none.
# The Rust target (x86_64-pc-windows-gnullvm) comes from rustup; see the workflow.

cw_cross_main() {
  local cache=${CODEWRENCH_CROSS_CACHE:-$HOME/.cache/codewrench-windows-cross}
  # name|url|sha256
  local pins=(
    "llvm-mingw|https://github.com/mstorsjo/llvm-mingw/releases/download/20261104/llvm-mingw-20261104-ucrt-ubuntu-22.04-x86_64.tar.xz|919380403de87dca3c581c2053230cd298af5e891286628ba0613b7fed370926"
    "wine|https://github.com/Kron4ek/Wine-Builds/releases/download/11.0/wine-11.0-amd64-wow64.tar.xz|39574efa1132c3ca0d5c77dd2eddbe4a49cca0d6cc2c290ff4924493a1c40314"
    "cmake|https://github.com/Kitware/CMake/releases/download/v4.5.0/cmake-4.5.0-linux-x86_64.tar.gz|81f0d5b0960fb6adc8197030ffc827fba937640d51e73e39e0e9e40d88c66f6f"
  )
  mkdir -p "$cache"
  local pin name url sha dir tmp
  for pin in "${pins[@]}"; do
    IFS='|' read -r name url sha <<<"$pin"
    dir="$cache/$name-$sha"
    [ -f "$dir/.complete" ] && continue
    rm -rf "$dir" "$dir.tmp"
    mkdir -p "$dir.tmp"
    tmp="$dir.tmp/archive"
    echo "windows-cross: downloading $name" >&2
    curl -fsSL --retry 3 --retry-delay 3 -o "$tmp" "$url"
    echo "$sha  $tmp" | sha256sum -c --quiet - || { echo "windows-cross: $name checksum mismatch" >&2; return 1; }
    tar -xf "$tmp" -C "$dir.tmp" --strip-components=1
    rm "$tmp"
    printf '%s\n%s\n' "$url" "$sha" > "$dir.tmp/.complete"
    mv "$dir.tmp" "$dir"
  done

  local llvm="$cache/llvm-mingw-${pins[0]##*|}" wine="$cache/wine-${pins[1]##*|}" cmake="$cache/cmake-${pins[2]##*|}"
  CW_CROSS_PATH="$llvm/bin:$wine/bin:$cmake/bin"
  CW_CROSS_ENV=(
    "CODEWRENCH_CROSS_LLVM_MINGW=$llvm"
    "WINEPREFIX=$cache/wine-prefix-v2"
    "WINEDEBUG=-all"
    # No Mono or Gecko install prompts, no desktop menu entries.
    "WINEDLLOVERRIDES=mscoree,mshtml=;winemenubuilder.exe=d"
    "CARGO_TARGET_X86_64_PC_WINDOWS_GNULLVM_LINKER=x86_64-w64-mingw32-clang"
    # Static CRT: without it the Rust helpers import libunwind.dll, which Windows does not have.
    "CARGO_TARGET_X86_64_PC_WINDOWS_GNULLVM_RUSTFLAGS=-C target-feature=+crt-static"
  )

  # Wine needs a desktop even for wineboot and console programs. A virtual display prevents
  # explorer repeatedly spawning on a headless runner. Mark only a fully initialized prefix.
  if [ ! -f "$cache/wine-prefix-v2/.complete" ]; then
    command -v xvfb-run >/dev/null || { echo "windows-cross: install xvfb and xauth" >&2; return 1; }
    mkdir -p "$cache/wine-prefix-v2"
    if ! WINEPREFIX="$cache/wine-prefix-v2" WINEDEBUG=-all WINEDLLOVERRIDES="mscoree,mshtml=;winemenubuilder.exe=d" \
      timeout --kill-after=5 60 xvfb-run -a "$wine/bin/wine" wineboot --init; then
      WINEPREFIX="$cache/wine-prefix-v2" "$wine/bin/wineserver" -k || true
      echo "windows-cross: Wine prefix initialization failed or timed out" >&2
      return 1
    fi
    WINEPREFIX="$cache/wine-prefix-v2" "$wine/bin/wineserver" -k || true
    touch "$cache/wine-prefix-v2/.complete"
  fi
}

if [ "${1:-}" = "--github" ]; then
  set -euo pipefail
  cw_cross_main
  : "${GITHUB_ENV:?--github needs GITHUB_ENV}" "${GITHUB_PATH:?--github needs GITHUB_PATH}"
  tr ':' '\n' <<<"$CW_CROSS_PATH" >> "$GITHUB_PATH"
  printf '%s\n' "${CW_CROSS_ENV[@]}" >> "$GITHUB_ENV"
  echo "windows-cross: toolchain ready ($(PATH="$CW_CROSS_PATH:$PATH" x86_64-w64-mingw32-clang --version | head -1))"
elif [ "${BASH_SOURCE[0]}" != "$0" ]; then
  # Sourced: export into the caller's shell, then restore its own shell options.
  cw_cross_flags=$-
  cw_cross_opts=$(set +o)
  set -euo pipefail
  cw_cross_main
  export PATH="$CW_CROSS_PATH:$PATH"
  for cw_cross_line in "${CW_CROSS_ENV[@]}"; do export "$cw_cross_line"; done
  unset cw_cross_line
  eval "$cw_cross_opts"
  # Command substitution clears errexit; restore it from the caller, not set +o.
  [[ "$cw_cross_flags" != *e* ]] || set -e
  unset cw_cross_opts cw_cross_flags
else
  echo "Usage: source $0, or bash $0 --github" >&2
  exit 2
fi
