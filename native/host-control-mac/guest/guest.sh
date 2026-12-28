#!/bin/bash
# A macOS virtual machine for testing the Mac helper, on a Mac somebody else is using. It runs
# without a window, sound, clipboard or shared folders, exists only while a job runs, and keeps
# every file in one folder.
#
#   guest.sh check            may the guest run now? (power, memory, disk); exit 75 = not now
#   guest.sh pull [minutes]   install the VM tool and download the guest image; run again to
#                             resume; exit 75 = more to download
#   guest.sh test <source> <out> [arguments for desktop-test.mjs]
#                             start a fresh copy, build <source>'s helper in it, test, delete it;
#                             exit 75 = no image yet, or the power ran short;
#                             exit 74 = the files did not reach the guest, so nothing was tested
#   guest.sh collect <out>    copy out what a test that was cut off has written so far
#   guest.sh stop             stop and delete any test copy a killed job left behind
#   guest.sh status           what is installed and how much disk it uses
#   guest.sh remove           stop everything and delete the folder
#
# CW_GUEST_HOME (required) is that folder. CW_GUEST_YIELD, when set, is a command that succeeds
# while something more important waits for this Mac; downloads stop for it.
set -uo pipefail

TART_VERSION=2.43.0
TART_SHA256=5816bc7d7c292bea1255a0f6a394d3765b07fe776ed899cf8e8de4459a2c1411
# macOS 27 "Golden Gate" with compiler tools, Node and the guest agent, uploaded 2026-12-15.
IMAGE=ghcr.io/cirruslabs/macos-golden-gate-base@sha256:c0d35e8553bbf76548ee27eaf7399b87520ce9774c21d1872cfac3c41dee79f6
# 34 GB arrives compressed and unpacks to 41 GB; a test copy adds what the guest writes.
IMAGE_GB=41
COPY_GB=15
KEEP_FREE_GB=80
# How long the screens may take to come out: at a normal end, and when the test was cut off.
SCREENS_S=90
SCREENS_CUT_OFF_S=20
# The files for the guest: the size of one part, and how long one part and joining them may take.
PART_BYTES=2097152
PART_S=30
JOIN_S=60
# How long the guest may take to say if its desktop is up, for one question and for all of them.
ASK_S=30
DESKTOP_S=600
VM=codewrench-desktop-test
NOT_NOW=75
# The workflow has its own line for this one.
NOT_COPIED=74

HOME_DIR=${CW_GUEST_HOME:?set CW_GUEST_HOME to the folder that holds the guest}
case "$HOME_DIR" in
  /*/_codewrench-guest) ;;
  *) echo "CW_GUEST_HOME must be a full path ending in /_codewrench-guest" >&2; exit 2 ;;
esac
export TART_HOME="$HOME_DIR/tart"
# Never delete other images to make room; the disk check below refuses instead.
export TART_NO_AUTO_PRUNE=1
TART="$HOME_DIR/tool/tart.app/Contents/MacOS/tart"

say() { echo "$(date '+%H:%M:%S') $*"; }
free_gb() { df -k "$(dirname "$HOME_DIR")" | awk 'NR==2 { print int($4 * 1024 / 1e9) }'; }
have_image() { [ -f "$HOME_DIR/image-ready" ] && [ "$(cat "$HOME_DIR/image-ready")" = "$IMAGE" ]; }

# Asked before a start, and again while a download or a test runs.
power() {
  local source charge
  source=$(pmset -g batt)
  charge=$(grep -oE '[0-9]+%' <<< "$source" | head -1 | tr -d %)
  if grep -q "Battery Power" <<< "$source" && [ "${charge:-0}" -lt 50 ]; then
    say "Not now: on battery at ${charge:-unknown}%."
    return $NOT_NOW
  fi
  # A weak charger does not keep up with a test.
  if [ "${charge:-100}" -lt 20 ]; then
    say "Not now: charging, but only at $charge%."
    return $NOT_NOW
  fi
}

check() {
  local memory need=$COPY_GB free
  power || return
  memory=$(memory_pressure -Q | grep -oE '[0-9]+%' | tr -d %)
  if [ "${memory:-0}" -lt 40 ]; then
    say "Not now: ${memory:-unknown}% of memory is free and the guest needs a quarter of it."
    return $NOT_NOW
  fi
  have_image || need=$((IMAGE_GB + COPY_GB))
  free=$(free_gb)
  if [ $((free - need)) -lt $KEEP_FREE_GB ]; then
    say "Not enough disk: $free GB free, $need GB needed, $KEEP_FREE_GB GB must stay free."
    return 1
  fi
  say "Ready: $free GB free, ${memory}% of memory free."
}

install_tool() {
  local archive="$HOME_DIR/tart-$TART_VERSION.tar.gz"
  mkdir -p "$HOME_DIR/tool" "$TART_HOME"
  # Keep 41 GB of replaceable data out of the owner's backups.
  tmutil addexclusion "$HOME_DIR" 2>/dev/null || true
  [ "$(cat "$HOME_DIR/tool/version" 2>/dev/null)" = "$TART_VERSION" ] && return 0
  curl -fsSL --retry 3 --max-time 300 -o "$archive" \
    "https://github.com/openai/tart/releases/download/$TART_VERSION/tart.tar.gz" || return 1
  if ! echo "$TART_SHA256  $archive" | shasum -a 256 -c - >/dev/null; then
    say "The Tart download does not match its pinned checksum."
    rm -f "$archive"
    return 1
  fi
  tar -xzf "$archive" -C "$HOME_DIR/tool" && rm -f "$archive" || return 1
  codesign --verify --strict "$HOME_DIR/tool/tart.app" || return 1
  echo "$TART_VERSION" > "$HOME_DIR/tool/version"
  say "Installed Tart $TART_VERSION"
}

# Only SIGKILL keeps a partial download: Tart answers an interrupt by deleting it.
halt() { kill -KILL "$1"; wait "$1" 2>/dev/null; }

pull() {
  local minutes=${1:-20} deadline pid beat=0
  if have_image; then say "The guest image is already here."; return 0; fi
  install_tool || return 1
  deadline=$((SECONDS + minutes * 60))
  "$TART" pull "$IMAGE" --concurrency 4 > "$HOME_DIR/pull.log" 2>&1 &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    sleep 10
    beat=$((beat + 1))
    [ $((beat % 3)) -eq 0 ] || continue
    say "$(du -sk "$TART_HOME" | awk '{ printf "%.1f", $1 * 1024 / 1e9 }') GB on disk"
    if [ -n "${CW_GUEST_YIELD:-}" ] && $CW_GUEST_YIELD; then
      say "Stopping: a release is waiting for this Mac."
    elif [ "$SECONDS" -ge "$deadline" ]; then
      say "Stopping: $minutes minutes are up."
    elif ! power; then
      say "Stopping: the MacBook is short of power."
    elif [ "$(free_gb)" -lt $KEEP_FREE_GB ]; then
      say "Stopping: less than $KEEP_FREE_GB GB of disk is free."
      halt "$pid"
      return 1
    else
      continue
    fi
    halt "$pid"
    return $NOT_NOW
  done
  if ! wait "$pid"; then
    say "The download failed:"
    tail -c 1500 "$HOME_DIR/pull.log"
    return 1
  fi
  echo "$IMAGE" > "$HOME_DIR/image-ready"
  say "The guest image is ready."
}

# Most Tart commands delete partial downloads as they start, so ask only once the image is whole.
exists() { have_image && "$TART" list --source local --quiet 2>/dev/null | grep -qx "$VM"; }

stop() {
  [ -x "$TART" ] && have_image || return 0
  # Not knowing whether a copy is there is not the same as having none.
  "$TART" list --source local --quiet >/dev/null 2>&1 || { say "Tart cannot list its copies."; return 1; }
  exists || return 0
  "$TART" stop "$VM" --timeout 10 2>/dev/null
  "$TART" delete "$VM" && say "The test copy is stopped and deleted."
}

# within <seconds> <input file> <program> [arguments]: fails when the program does, or when it has not
# ended in time. macOS has no `timeout`.
within() {
  local seconds=$1 ticks=$(($1 * 5)) input=$2
  shift 2
  "$@" < "$input" &
  WAITING=$!
  while kill -0 "$WAITING" 2>/dev/null; do
    if [ "$ticks" -le 0 ]; then
      halt "$WAITING"
      WAITING=
      say "No answer from the guest in $seconds seconds." >&2
      return 1
    fi
    ticks=$((ticks - 1))
    sleep 0.2
  done
  set -- "$WAITING"
  WAITING=
  wait "$1"
}

# Leaves nothing of the copy on this Mac, however it ended.
end_copy() {
  [ -z "${WAITING:-}" ] || halt "$WAITING"
  [ -z "${COPY:-}" ] || rm -rf "$COPY"
  WAITING=
  COPY=
}

# copy_in <source>: puts <source>/native in the guest's ~/codewrench. It goes in parts, because Tart
# drops a connection that carries much more (https://github.com/openai/tart/issues/1492). One part may
# be sent a second time: a part is only written there, and nothing is unpacked before the checksum of
# all of them is right.
copy_in() {
  local source=$1 began=$SECONDS retries=1 count=0 part sum
  COPY=$(mktemp -d "${RUNNER_TEMP:-${TMPDIR:-/tmp}}/guest-copy.XXXXXX") || return 1
  tar -C "$source" -cf "$COPY/all.tar" native || return 1
  sum=$(shasum -a 256 < "$COPY/all.tar") || return 1
  split -b "$PART_BYTES" "$COPY/all.tar" "$COPY/part." || return 1
  for part in "$COPY"/part.*; do
    count=$((count + 1))
    until within "$PART_S" "$part" "$TART" exec -i "$VM" /bin/bash -c '
      cd ~ && mkdir -p codewrench-parts && rm -f "codewrench-parts/$1" &&
        cat > "codewrench-parts/$1" && [ $(wc -c < "codewrench-parts/$1") -eq $2 ]
    ' part "${part##*/}" "$(($(wc -c < "$part")))"; do
      say "Part $count did not arrive."
      [ "$retries" -gt 0 ] || return 1
      retries=$((retries - 1))
      say "Sending it once more."
    done
  done
  within "$JOIN_S" /dev/null "$TART" exec "$VM" /bin/bash -c '
    cd ~ && cat codewrench-parts/part.* > codewrench.tar && rm -rf codewrench-parts || exit 1
    sum=$(shasum -a 256 < codewrench.tar)
    [ "${sum%% *}" = "$1" ] || { echo "The files in the guest are not the ones that were sent." >&2; exit 1; }
    rm -rf codewrench && mkdir codewrench && tar -C codewrench -xf codewrench.tar && rm -f codewrench.tar
  ' join "${sum%% *}" || return 1
  say "The files are in the guest: $count parts in $((SECONDS - began)) seconds."
}

# copy_out <seconds> <MB> <file> <command in the guest>: the command's output becomes <file>. What is
# there already stays unless the whole answer came in time and fits. macOS has no `timeout`.
copy_out() {
  local ticks=$(($1 * 5)) most=$2 file=$3 part=$3.$$.part pid
  (ulimit -f $((most * 1024)); exec "$TART" exec "$VM" /bin/bash -lc "$4") > "$part" 2>/dev/null &
  pid=$!
  while kill -0 "$pid" 2>/dev/null; do
    ticks=$((ticks - 1))
    [ -z "${CUT_OFF:-}" ] || [ "$ticks" -le $((SCREENS_CUT_OFF_S * 5)) ] || ticks=$((SCREENS_CUT_OFF_S * 5))
    if [ "$ticks" -lt 0 ]; then
      kill -9 "$pid" 2>/dev/null
      break
    fi
    sleep 0.2
  done
  if wait "$pid" 2>/dev/null && [ -s "$part" ]; then mv -f "$part" "$file"; else rm -f "$part"; fi
}

collect_report() {
  copy_out 5 2 "$1/report.json" 'cat ~/desktop-test/report.json'
  copy_out 5 2 "$1/summary.md" 'cat ~/desktop-test/summary.md'
}

# The report first: a cancelled job has only some seconds. The screens are those of a throwaway
# guest that holds nobody's data. Asks Tart only once the image is whole, as `stop` does.
collect() {
  [ -x "$TART" ] && have_image || return 0
  collect_report "$1"
  copy_out "$2" 64 "$1/screens.tar" 'cd ~/desktop-test && tar -cf - screens | head -c 60000000'
}

# Ends a test however it ended. A signal must not leave the guest running; at a normal end it only
# shortens the copying.
finish_test() {
  if [ $? -eq 130 ]; then
    trap '' INT TERM
    collect "$RESULTS" "$SCREENS_CUT_OFF_S"
  else
    trap 'CUT_OFF=1' INT TERM
    collect "$RESULTS" "$SCREENS_S"
    trap '' INT TERM
  fi
  stop
}

test_helper() {
  local source=$1 out=$2 tries=0 beat=0 began run_pid test_pid
  shift 2
  have_image || { say "The guest image is not here yet; run: guest.sh pull"; return $NOT_NOW; }
  mkdir -p "$out"
  stop
  trap 'end_copy; stop' EXIT
  trap 'exit 130' INT TERM
  "$TART" clone "$IMAGE" "$VM" || return 1
  # Pixels, not points: one screen unit is one pixel, as the helper's coordinates expect.
  "$TART" set "$VM" --cpu 4 --memory 8192 --display 1600x1000px || return 1
  # Everything that could reach the owner's desktop is off, including the shared clipboard.
  "$TART" run "$VM" --no-graphics --no-audio --no-clipboard --no-usb-accessories \
    > "$out/guest.log" 2>&1 &
  run_pid=$!
  say "The guest is starting."
  began=$SECONDS
  until within "$ASK_S" /dev/null "$TART" exec "$VM" /bin/bash -lc \
    'pgrep -xq Dock && [ "$(launchctl managername)" = Aqua ]' 2>/dev/null; do
    tries=$((tries + 1))
    if ! kill -0 "$run_pid" 2>/dev/null || [ "$tries" -gt 60 ] ||
      [ $((SECONDS - began)) -gt "$DESKTOP_S" ]; then
      say "The guest did not reach its desktop:"
      tail -c 1500 "$out/guest.log"
      return 1
    fi
    sleep 3
  done
  say "The guest's desktop is up."
  if ! copy_in "$source"; then
    say "The files could not be copied into the guest. No scenario was run."
    return $NOT_COPIED
  fi
  end_copy
  "$TART" exec "$VM" /bin/bash -lc \
    'export CW_TEST_COMMIT=$1; shift; exec ~/codewrench/native/host-control-mac/guest/inside.sh "$@"' \
    inside "${CW_TEST_COMMIT:-}" "$@" &
  test_pid=$!
  RESULTS=$out
  trap finish_test EXIT
  # Twice a minute the report so far comes out, because a killed job copies nothing, and the power
  # is checked. Leaving stops and deletes the guest, and a test cut short gives no result.
  while kill -0 "$test_pid" 2>/dev/null; do
    sleep 2
    beat=$((beat + 1))
    [ $((beat % 15)) -eq 0 ] || continue
    collect_report "$out"
    power && continue
    say "Stopping the test: the MacBook is short of power."
    return $NOT_NOW
  done
  wait "$test_pid"
}

status() {
  echo "Folder: $HOME_DIR"
  [ -d "$HOME_DIR" ] || { echo "Nothing is installed."; return 0; }
  echo "Tart: $(cat "$HOME_DIR/tool/version" 2>/dev/null || echo none)"
  if have_image; then echo "Image: ready"; else echo "Image: not complete"; fi
  echo "Disk used: $(du -sk "$HOME_DIR" | awk '{ printf "%.1f", $1 * 1024 / 1e9 }') GB"
  echo "Disk free: $(free_gb) GB"
  if [ -x "$TART" ] && exists; then echo "Test copy: present"; else echo "Test copy: none"; fi
}

case "${1:-}" in
  check) check ;;
  pull) shift; pull "$@" ;;
  test) shift; [ $# -ge 2 ] || { echo "usage: guest.sh test <source> <out>" >&2; exit 2; }; test_helper "$@" ;;
  collect) [ -n "${2:-}" ] || { echo "usage: guest.sh collect <out>" >&2; exit 2; }; collect "$2" "$SCREENS_CUT_OFF_S" ;;
  stop) stop ;;
  status) status ;;
  remove) stop; rm -rf "$HOME_DIR"; say "Removed $HOME_DIR" ;;
  *) sed -n '2,19p' "$0"; exit 2 ;;
esac
