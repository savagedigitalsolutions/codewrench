#!/bin/bash
# Runs inside the guest: builds the helper and the oracle, then runs the desktop test.
# Arguments go to desktop-test.mjs. Exit 1 = scenarios or the hands probe failed, 3 = the test could
# not run.
set -uo pipefail
# Everything below deletes, changes settings or types on the screen, so never on a real Mac.
if [ "$(/usr/sbin/sysctl -n kern.hv_vmm_present 2>/dev/null)" != 1 ]; then
  echo "Refusing to run outside a virtual machine. Use guest.sh." >&2
  exit 3
fi
cd "$(dirname "$0")/.." || exit 3
out="$HOME/desktop-test"
rm -rf "$out" && mkdir -p "$out/screens"

echo "macOS $(sw_vers -productVersion), $(swiftc --version 2>/dev/null | head -1), node $(node --version)"
./build.sh --test || { echo "The helper did not build."; exit 3; }
swiftc -O tests/desktop-oracle.swift -o "$out/oracle" || { echo "The oracle did not build."; exit 3; }
# macOS rewrites typed text ("one" becomes "One"). The test compares exact text, so the guest does
# not correct any.
for setting in Capitalization SpellingCorrection PeriodSubstitution TextCompletion; do
  defaults write -g "NSAutomatic${setting}Enabled" -bool false
done
defaults write com.apple.TextEdit CorrectSpellingAutomatically -bool false

"$out/oracle" machine

node tests/desktop-test.mjs build/codewrench-host-control --oracle "$out/oracle" --out "$out" "$@"
status=$?
# A screen that hangs must not hold up the end. macOS has no `timeout`.
screencapture -x "$out/screens/end.png" &
picture=$!
for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$picture" 2>/dev/null && sleep 1; done
kill -9 "$picture" 2>/dev/null
[ -s "$out/report.json" ] || exit 3
if [ "$status" -eq 4 ]; then
  echo "The hands probe did not run: macOS had stopped answering." | tee -a "$out/summary.md"
  exit 1
fi
SUMMARY="$out/summary.md" node tests/hands-probe.mjs build/codewrench-host-control || status=1
exit $status
