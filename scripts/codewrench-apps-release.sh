#!/usr/bin/env bash
# Publish the Windows, Mac, and Mobile OTA apps for a server release commit, once each.
#
#   scripts/codewrench-apps-release.sh <release-commit>
#
# The step ~/codewrench-deploy/wait-release.sh starts, detached, after a healthy server switch
# (2026-11-10, Owner "go": the apps kept falling behind the server because publishing them was a
# separate, remembered step), and ~/codewrench-deploy/apps-catchup.sh retries every 15 minutes
# whenever an offline runner or interrupted publish left any app behind. Run it by hand the same
# way if a switch did not start it:
#
#   systemd-run --user --collect --unit=codewrench-apps-publish-<first 9> \
#     <release-worktree>/scripts/codewrench-apps-release.sh <commit>
#
# Windows: codewrench-windows-release.py (Actions build on workbench-ci, then downloads feed).
# Mac: codewrench-mac-release.py, once the Mac signing secrets exist (docs/operations/release.md,
# "Mac Builds on Our Own Mac Runner").
# Mobile OTA: codewrench-mobile-ota-release.py, running locally on the server from apps/mobile
# (zero GitHub-hosted runner minutes) against the active EAS Update production runtimeVersion.
#
# All three are idempotent: a commit that already has a release/OTA is skipped. Desktop builds run
# only on runners of our own (Windows on workbench-ci, Mac on codewrench-mac), never a
# GitHub-hosted machine (Owner, 2026-11-18): when none is online, or when Mobile OTA lacks an active
# matching native runtime or Expo login, that script exits 3 and its app is reported as skipped,
# not failed. They run side by side; this exits non-zero if any failed, and prints one SUMMARY
# line covering all three apps. It never touches the server.
#
# CW_APPS_MAC: "auto" (default) checks the secrets, "on" or "off" decide without asking GitHub.
# CW_APPS_WINDOWS: "auto" (default) builds Windows unless ~/codewrench-backups/windows-publish-off
# exists (CW_APPS_WINDOWS_HOLD overrides the path); "on" or "off" decide without the file.
# CW_APPS_MOBILE: "auto" (default) publishes Mobile OTA unless
# ~/codewrench-backups/mobile-ota-publish-off exists (CW_APPS_MOBILE_HOLD overrides the path);
# "on" or "off" decide without the file.
set -uo pipefail

[ $# -eq 1 ] && [[ "$1" =~ ^[0-9a-f]{7,40}$ ]] || { echo "Usage: $0 <release-commit>" >&2; exit 2; }
commit=$1
repo=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd -P)
# A systemd unit's PATH finds Ubuntu's gh 2.45 (which lacks `api --slurp`) and lacks Node 24 for
# eas-cli / @expo/fingerprint; prefer the user's Node 24 and ~/.local/bin tools first.
export PATH="$HOME/.local/node24/bin:$HOME/.local/node/bin:$HOME/.local/bin:$PATH"
python=${CW_PYTHON:-python3}
windows_script=${CW_WINDOWS_RELEASE_SCRIPT:-$repo/scripts/codewrench-windows-release.py}
mac_script=${CW_MAC_RELEASE_SCRIPT:-$repo/scripts/codewrench-mac-release.py}
mobile_script=${CW_MOBILE_OTA_RELEASE_SCRIPT:-$repo/scripts/codewrench-mobile-ota-release.py}
mac_secrets=(CW_MAC_CERT_P12_BASE64 CW_MAC_CERT_PASSWORD CW_MAC_SIGNING_IDENTITY
  CW_MAC_NOTARY_KEY_P8_BASE64 CW_MAC_NOTARY_KEY_ID CW_MAC_NOTARY_ISSUER_ID)
# Once the secrets are set, Owner (or an agent he asks) creates this file when the agent box's
# GitHub token cannot list secret names (it gets HTTP 403 today).
mac_switch=${CW_APPS_MAC_SWITCH:-$HOME/codewrench-backups/mac-ci-enabled}
windows_hold=${CW_APPS_WINDOWS_HOLD:-$HOME/codewrench-backups/windows-publish-off}
mobile_hold=${CW_APPS_MOBILE_HOLD:-$HOME/codewrench-backups/mobile-ota-publish-off}
work=$(mktemp -d "${TMPDIR:-/tmp}/codewrench-apps-release.XXXXXX")
trap 'rm -rf "$work"' EXIT

say() { echo "$(date -u +%FT%TZ) $*"; }

# Whether the Mac build can run: every secret name listed, or the local switch file.
mac_mode=${CW_APPS_MAC:-auto}
mac_reason=''
case "$mac_mode" in
  on) mac_reason='CW_APPS_MAC=on' ;;
  off) mac_reason='CW_APPS_MAC=off' ;;
  auto)
    if names=$(gh secret list --repo savagedigitalsolutions/codewrench --json name --jq '.[].name' 2>"$work/secrets.err"); then
      missing=()
      for name in "${mac_secrets[@]}"; do grep -qx "$name" <<<"$names" || missing+=("$name"); done
      if [ ${#missing[@]} -eq 0 ]; then mac_mode=on; mac_reason='all Mac signing secrets are set'
      else mac_mode=off; mac_reason="Mac signing secrets missing: ${missing[*]}"; fi
    elif [ -f "$mac_switch" ]; then
      mac_mode=on; mac_reason="$mac_switch exists (secret names are not readable here)"
    else
      why=$(grep -o 'HTTP [0-9]*' "$work/secrets.err" | head -1)
      mac_mode=off; mac_reason="secret names are not readable here (${why:-gh secret list failed}) and $mac_switch does not exist"
    fi ;;
  *) echo "CW_APPS_MAC must be auto, on or off" >&2; exit 2 ;;
esac

# Whether the Windows build can run: on unless held.
windows_mode=${CW_APPS_WINDOWS:-auto}
windows_reason=''
case "$windows_mode" in
  on) windows_reason='CW_APPS_WINDOWS=on' ;;
  off) windows_reason='CW_APPS_WINDOWS=off' ;;
  auto)
    if [ -e "$windows_hold" ]; then windows_mode=off; windows_reason="held: $windows_hold exists"
    else windows_mode=on; windows_reason='no Windows hold'; fi ;;
  *) echo "CW_APPS_WINDOWS must be auto, on or off" >&2; exit 2 ;;
esac

# Whether Mobile OTA can run: on unless held or apps/mobile is absent.
mobile_mode=${CW_APPS_MOBILE:-auto}
mobile_reason=''
case "$mobile_mode" in
  on) mobile_reason='CW_APPS_MOBILE=on' ;;
  off) mobile_reason='CW_APPS_MOBILE=off' ;;
  auto)
    if [ -e "$mobile_hold" ]; then mobile_mode=off; mobile_reason="held: $mobile_hold exists"
    elif [ ! -f "$mobile_script" ]; then mobile_mode=off; mobile_reason='no scripts/codewrench-mobile-ota-release.py'
    else mobile_mode=on; mobile_reason='no Mobile OTA hold'; fi ;;
  *) echo "CW_APPS_MOBILE must be auto, on or off" >&2; exit 2 ;;
esac

run_app() {  # name command...
  local name=$1; shift
  say "[$name] start: $*"
  "$@" > >(tee "$work/$name.log" | sed -u "s/^/[$name] /") 2>&1
  local rc=$?
  echo "$rc" > "$work/$name.rc"
  say "[$name] exit $rc"
}

say "Publishing the apps for ${commit:0:12} from $repo"
if [ "$windows_mode" = on ]; then
  run_app windows "$python" "$windows_script" "$commit" & win_pid=$!
else
  say "[windows] skipped: $windows_reason"
  win_pid=''
fi
if [ "$mac_mode" = on ]; then
  say "[mac] building: $mac_reason"
  run_app mac "$python" "$mac_script" "$commit" & mac_pid=$!
else
  say "[mac] skipped: $mac_reason"
  mac_pid=''
fi
if [ "$mobile_mode" = on ]; then
  run_app mobile "$python" "$mobile_script" "$commit" & mobile_pid=$!
else
  say "[mobile] skipped: $mobile_reason"
  mobile_pid=''
fi
[ -z "$win_pid" ] || wait "$win_pid"
[ -z "$mac_pid" ] || wait "$mac_pid"
[ -z "$mobile_pid" ] || wait "$mobile_pid"
sleep 0.2   # let the sed readers flush

# One app's summary; exit 3 (legitimate skip: offline runner, missing Expo auth, or native runtime
# drift) becomes rc 0 with the step's own "skipped:" reason. Preserves the exact offline-runner
# wording ("... runner ...") when a runner is offline so apps-catchup.sh keeps retrying sleeping
# runners while marking non-runner skips done.
outcome() {  # name default_skip -> sets rc and text
  local default_skip=${2:-no runner of our own online}
  rc=$(cat "$work/$1.rc" 2>/dev/null || echo 1)
  case "$rc" in
    0) text='published or already current' ;;
    3) why=$(sed -n 's/^skipped: \(.*\); no .* build was dispatched\.$/\1/p' "$work/$1.log" | tail -1)
       if [ -z "$why" ]; then
         why=$(sed -n 's/^skipped: \(.*\)\.$/\1/p; s/^skipped: \(.*\)$/\1/p' "$work/$1.log" | tail -1)
       fi
       text="skipped (${why:-$default_skip})"; rc=0 ;;
    *) text="FAILED (exit $rc)" ;;
  esac
}

if [ -n "$win_pid" ]; then
  outcome windows 'no runner of our own online'; win_rc=$rc
  summary="Windows: $text."
else
  win_rc=0
  summary="Windows: skipped ($windows_reason)."
fi
if [ -n "$mac_pid" ]; then
  outcome mac 'no runner of our own online'; mac_rc=$rc
  summary+=" Mac: $text."
else
  mac_rc=0
  summary+=" Mac: skipped ($mac_reason)."
fi
if [ -n "$mobile_pid" ]; then
  outcome mobile 'not eligible for OTA'; mobile_rc=$rc
  summary+=" Mobile OTA: $text."
else
  mobile_rc=0
  summary+=" Mobile OTA: skipped ($mobile_reason)."
fi
say "SUMMARY $summary"
[ "$win_rc" = 0 ] && [ "$mac_rc" = 0 ] && [ "$mobile_rc" = 0 ]
