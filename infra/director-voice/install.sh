#!/usr/bin/env bash
# Install, check or undo the Director's Phonon voice and its fast listening.
# Run as root from a copy only root can write; README.md shows how to make one.
#   install.sh install MODEL_DIR             MODEL_DIR holds model/ and voices/ as listed in model.sha256
#   install.sh undo                          put the original gateway back, or none if there was none, and remove Phonon
#   install.sh check-listening MODEL_DIR     run the listening service alone, hear one clip, remove it again
#   install.sh install-listening MODEL_DIR   MODEL_DIR holds the files listed in listening.sha256
#   install.sh undo-listening                remove the listening service; the gateway sends audio to Whisper
#   install.sh undo-listening --gateway      also put back the gateway from before listening, with its voices
set -euo pipefail
umask 022
here=$(cd "$(dirname "$0")" && pwd)
opt=/opt/cw-voice
units=/etc/systemd/system
run=/run
original=$opt/before-phonon
# Exists exactly as long as the gateway that can listen is in place.
speech_only=$opt/before-listening

# What a failure, Ctrl-C or a dropped session has to put right.
previous= incoming= kept= swapped=no new_worker=

finish() {
  local status=$?
  trap - EXIT
  trap '' INT TERM HUP PIPE
  set +e
  if [ "$status" != 0 ]; then
    if [ $swapped = yes ]; then
      echo "The new gateway failed; putting the previous one back." >&2
      gateway_from "$previous" || echo "The previous gateway is not healthy either." >&2
    fi
    [ -z "$kept" ] || rm -rf "${kept:?}"
    if [ -n "$new_worker" ]; then
      echo "Removing $new_worker." >&2
      drop "$new_worker"
    fi
  fi
  [ -z "$previous" ] || rm -rf "${previous:?}"
  [ -z "$incoming" ] || rm -rf "${incoming:?}"
  exit "$status"
}
trap finish EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

only_root_writes_here() {
  [ "$(stat -c '%u %a' "$here")" = "$EUID 700" ] &&
    [ -z "$(find "$here" \( -type l -o ! -user "$EUID" \) -print -quit)" ] && return 0
  echo "Run this from a folder with mode 700 where root owns every file and nothing is a link. See README.md." >&2
  return 1
}
healthy() {
  for _ in $(seq 1 40); do
    curl -fsS -m 2 -o /dev/null http://127.0.0.1:8881/health && return 0
    sleep 0.25
  done
  echo "The gateway does not answer well on http://127.0.0.1:8881/health." >&2
  return 1
}
# Restarting the gateway cuts whatever is being said, so wait for ten quiet seconds.
wait_for_quiet() {
  local quiet=0
  for _ in $(seq 1 300); do
    if [ -n "$(ss -Htn state established '( sport = :8881 )')" ]; then quiet=0; else quiet=$((quiet + 1)); fi
    [ "$quiet" -ge 10 ] && return 0
    sleep 1
  done
  echo "A call has been using the voice for five minutes. The gateway was not touched; try later." >&2
  return 1
}
gateway_from() {
  if [ -e "$1/none" ]; then
    echo "There was no gateway before, so it is removed." >&2
    drop cw-voice-route.service
    rm -f "${opt:?}/gateway.mjs"
    return 0
  fi
  install -m 644 "$1/gateway.mjs" "$opt/gateway.mjs"
  install -m 644 "$1/cw-voice-route.service" "$units/cw-voice-route.service"
  systemctl daemon-reload
  systemctl restart cw-voice-route.service
  healthy
}
drop() {
  systemctl disable --now "$1" 2>/dev/null || true
  rm -f "${units:?}/$1"
  systemctl daemon-reload
}
# What runs right now is what a failure goes back to. The first copy stays at $1 for undo.
keep_previous() {
  previous=$(mktemp -d "$opt/previous.XXXXXX")
  if [ -e "$opt/gateway.mjs" ] || [ -e "$units/cw-voice-route.service" ]; then
    cp -p "$opt/gateway.mjs" "$units/cw-voice-route.service" "$previous/"
  else
    touch "$previous/none"
  fi
  if [ ! -d "$1" ]; then
    kept=$1
    cp -rp "$previous" "$1"
    chmod 755 "$1"
  fi
}
swap_gateway() {
  swapped=yes
  gateway_from "$here"
  # One that was here before starts with the computer, or not, as its owner chose.
  [ ! -e "$previous/none" ] || systemctl enable -q cw-voice-route.service
}
# install_files FOLDER REQUIREMENTS MODEL_DIR CHECKSUMS CODE...
install_files() {
  local to=$opt/$1 needs=$2 models=$3 sums=$4 file
  shift 4
  # Others may change MODEL_DIR at any moment, so only what already sits in root's own folder is checked.
  incoming=$(mktemp -d "$opt/incoming.XXXXXX")
  while read -r _ file; do
    mkdir -p "$incoming/$(dirname "$file")"
    cp -P --no-preserve=all "$models/$file" "$incoming/$file"
    if [ -L "$incoming/$file" ]; then echo "$models/$file is a link." >&2; return 1; fi
  done < "$here/$sums"
  (cd "$incoming" && sha256sum --quiet -c "$here/$sums")

  install -d -m 755 "$to"
  [ -x "$to/venv/bin/pip" ] || python3 -m venv "$to/venv"
  "$to/venv/bin/pip" install -q --no-deps --only-binary=:all: --require-hashes -r "$here/$needs"
  while read -r _ file; do
    install -d -m 755 "$(dirname "$to/$file")"
    chmod 644 "$incoming/$file"
    mv -f "$incoming/$file" "$to/$file"
  done < "$here/$sums"
  (cd "$here" && install -m 644 "$@" "$to/")
}
# start_worker UNIT SOCKET
start_worker() {
  install -m 644 "$here/$1" "$units/"
  systemctl daemon-reload
  systemctl enable -q "$1"
  systemctl restart "$1"
  for _ in $(seq 1 60); do
    curl -fsS -m 2 -o /dev/null --unix-socket "$2" http://worker/health 2>/dev/null && return 0
    sleep 0.5
  done
  echo "$1 never became ready:" >&2
  journalctl -u "$1" -n 20 --no-pager >&2 || true
  return 1
}
speaks_phonon() {
  curl -fsS -m 10 -D - -o /dev/null -H 'Content-Type: application/json' \
    -d '{"model":"phonon","voice":"zoey","input":"Ready."}' http://127.0.0.1:8881/v1/audio/speech |
    grep -qi '^x-voice-model: phonon'
}
# hears_words CURL_OPTIONS... URL
hears_words() {
  local answer
  for _ in 1 2 3; do
    answer=$(curl -fsS -m 25 -D - -F "file=@$opt/listening/check.wav;type=audio/wav" -F language=en \
      "$@/v1/audio/transcriptions") || continue
    grep -qi 'old portrait' <<< "$answer" || continue
    # Through the gateway, Whisper hearing it proves nothing.
    [ $# -gt 1 ] || grep -qi '^x-listening-model: parakeet' <<< "$answer" || continue
    return 0
  done
  echo "It did not hear the words in check.wav through ${*: -1}." >&2
  return 1
}
scores_turn_end() {
  head -c 64000 /dev/zero | curl -fsS -m 5 -H 'Content-Type: application/octet-stream' --data-binary @- \
    "$@/v1/turn-end" | grep -q '"probability"'
}
# The worker on its own, inside its real sandbox, before any call depends on it.
start_listening() {
  local socket=$run/cw-listening/worker.sock
  install_files listening requirements-listening.txt "$1" listening.sha256 \
    listening_worker.py listening_audio.py turn_end.py whose_voice.py
  # From here a failure removes the worker. Before it, one that is already running stays as it was.
  new_worker=cw-listening-worker.service
  start_worker $new_worker "$socket"
  hears_words --unix-socket "$socket" http://worker
  scores_turn_end --unix-socket "$socket" http://worker
}

only_root_writes_here
case "${1:-}" in
  install)
    models=$(realpath "$2")
    [ -d "$opt" ] || install -d -m 755 "$opt"
    keep_previous "$original"

    [ -f "$units/cw-phonon-worker.service" ] || new_worker=cw-phonon-worker.service
    install_files phonon requirements.txt "$models" model.sha256 phonon_worker.py phonon_text.py \
      phonon_finish.py
    [ -n "$new_worker" ] || wait_for_quiet
    start_worker cw-phonon-worker.service "$run/cw-phonon/worker.sock"
    wait_for_quiet
    swap_gateway
    speaks_phonon
    echo "Installed. Undo with: $0 undo"
    ;;
  undo)
    [ -d "$original" ]
    wait_for_quiet
    if [ -d "$speech_only" ]; then
      if [ -e "$original/none" ]; then
        echo "Phonon is the only voice the gateway has. Run undo-listening --gateway first." >&2
        exit 1
      fi
      drop cw-phonon-worker.service
      echo "Phonon is removed and Kokoro speaks. The gateway stays, because the app may listen through it."
      exit 0
    fi
    gateway_from "$original"
    drop cw-phonon-worker.service
    if [ -e "$original/none" ]; then
      rm -r "$original"
      echo "The gateway and Phonon are removed. Phonon's files stay in $opt/phonon."
      exit 0
    fi
    echo "The original gateway is back and Phonon is removed. Its files stay in $opt/phonon."
    ;;
  check-listening)
    if [ -f "$units/cw-listening-worker.service" ]; then
      echo "Listening is already installed. Undo it first, or run install-listening, which makes this check too." >&2
      exit 1
    fi
    [ -d "$opt" ] || install -d -m 755 "$opt"
    start_listening "$(realpath "$2")"
    drop cw-listening-worker.service
    echo "The listening service works in its sandbox and is removed again. The gateway was not touched."
    ;;
  install-listening)
    models=$(realpath "$2")
    if [ ! -e "$opt/gateway.mjs" ]; then echo "There is no gateway to listen through yet. Run install first." >&2; exit 1; fi
    keep_previous "$speech_only"
    # From here a failure removes the worker, installed before or not: Whisper hears calls, never a doubtful worker.
    start_listening "$models"
    wait_for_quiet
    swap_gateway
    hears_words http://127.0.0.1:8881
    scores_turn_end http://127.0.0.1:8881
    if systemctl is-active -q cw-phonon-worker.service; then speaks_phonon; fi
    echo "Installed. Undo with: $0 undo-listening"
    ;;
  undo-listening)
    if [ "${2:-}" = --gateway ]; then
      if [ ! -d "$speech_only" ]; then echo "The gateway from before listening is already in place." >&2; exit 1; fi
      wait_for_quiet
      gateway_from "$speech_only"
      rm -r "$speech_only"
      drop cw-listening-worker.service
      echo "The gateway from before listening is back, with its voices. It cannot listen."
      exit 0
    fi
    [ -f "$units/cw-listening-worker.service" ]
    # The gateway sends everything to Whisper once the worker is gone, and no one is cut off.
    drop cw-listening-worker.service
    healthy
    echo "Listening is removed and Whisper hears calls. Its files stay in $opt/listening."
    ;;
  *) sed -n '2,10p' "$0"; exit 2 ;;
esac
