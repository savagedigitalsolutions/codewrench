#!/usr/bin/env bash
# Builds codewrench-host-control. macOS only (needs swiftc from the Xcode command line tools).
# Usage: build.sh [--arch arm64|x64|universal] [--output <path>] [--test]
# Default output: native/host-control-mac/build/codewrench-host-control, where a dev run looks for it.
# --test also builds and runs the protocol tests against native/host-control-protocol/fixtures.json.
set -euo pipefail

if [[ "$(uname -s)" != "Darwin" ]]; then
  echo "[host-control-mac] skipped: the Mac control helper can only be built on macOS." >&2
  exit 0
fi

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
arch="$(uname -m)"
[[ "$arch" == "x86_64" ]] && arch="x64"
output="$here/build/codewrench-host-control"
test=false
while [[ $# -gt 0 ]]; do
  case "$1" in
    --arch) arch="$2"; shift 2 ;;
    --output) output="$2"; shift 2 ;;
    --test) test=true; shift ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

# The rules without platform calls, which the tests compile without the rest.
rules=(Protocol HandsProtocol ElementFacts Handles ElementListing ElementActions Stopping LettingGo Clicking Typing TypedText Assistance UnicodeInput)
helper=("${rules[@]}" Output Apps Editor Accessibility Hands Windows Browser Launching Capture Input OwnerInput main)
rules=("${rules[@]/#/$here/}"); rules=("${rules[@]/%/.swift}")
helper=("${helper[@]/#/$here/}"); helper=("${helper[@]/%/.swift}")

mkdir -p "$(dirname "$output")"
compile() { # <swift target arch> <output>
  # macOS 12.3 for ScreenCaptureKit; screenshots themselves check for macOS 14 at run time.
  swiftc -O -swift-version 5 -target "$1-apple-macos12.3" "${helper[@]}" -o "$2" \
    -Xlinker -sectcreate -Xlinker __TEXT -Xlinker __info_plist -Xlinker "$here/Info.plist"
}

if [[ "$test" == true ]]; then
  tests="$(mktemp -d)"
  swiftc -swift-version 5 -parse-as-library "${rules[@]}" "$here"/tests/*Tests.swift -o "$tests/protocol-tests"
  "$tests/protocol-tests" "$here/../host-control-protocol/fixtures.json"
  rm -rf "$tests"
fi

case "$arch" in
  arm64) compile arm64 "$output" ;;
  x64) compile x86_64 "$output" ;;
  universal)
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    compile arm64 "$tmp/arm64"
    compile x86_64 "$tmp/x64"
    lipo -create "$tmp/arm64" "$tmp/x64" -output "$output"
    ;;
  *) echo "unknown arch: $arch" >&2; exit 2 ;;
esac
chmod 755 "$output"
echo "[host-control-mac] built $output"
