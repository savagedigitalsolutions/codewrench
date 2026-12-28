#!/bin/bash
# Succeeds while a CodeWrench Mac release wants the MacBook, so guest work can step aside.
# An unanswered question counts as "no": the release still starts as soon as the job ends.
set -uo pipefail
for state in queued pending waiting in_progress; do
  count=$(printf 'header = "Authorization: Bearer %s"\n' "$GITHUB_TOKEN" |
    curl -fsS --max-time 15 -K - \
      "https://api.github.com/repos/$GITHUB_REPOSITORY/actions/workflows/codewrench-mac.yml/runs?status=$state&per_page=1" |
    plutil -extract total_count raw -o - - 2>/dev/null)
  [ "${count:-0}" -gt 0 ] 2>/dev/null && exit 0
done
exit 1
