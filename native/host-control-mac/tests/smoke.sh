#!/usr/bin/env bash
# Starts the built Mac host control helper and checks its answers to requests that change
# nothing on the machine: no input, no capture. CI runs it after build.sh.
set -euo pipefail
helper="${1:-native/host-control-mac/build/codewrench-host-control}"
output="$(printf '%s\n' \
  '{"id":1,"op":"hello"}' \
  '{"id":2,"op":"configure","ignorePids":[1]}' \
  '{"id":3,"op":"permissions"}' \
  '{"id":4,"op":"cursor"}' \
  '{"id":5,"op":"teleport"}' \
  '{"id":6,"op":"windowAt","x":"a","y":0}' \
  | "$helper")"
echo "$output"
python3 - "$output" <<'PY'
import json, sys
lines = [json.loads(line) for line in sys.argv[1].strip().splitlines()]
assert lines[0] == {"event": "ready", "protocol": 1, "os": "mac"}, lines[0]
by_id = {line["id"]: line for line in lines[1:]}
assert by_id[1]["result"]["protocol"] == 1 and by_id[1]["result"]["os"] == "mac"
assert by_id[2] == {"id": 2, "ok": True, "result": {}}
assert set(by_id[3]["result"]) == {"accessibility", "screenRecording"}
assert isinstance(by_id[4]["result"]["x"], int)
assert by_id[5]["error"]["code"] == "invalid_request"
assert by_id[6]["error"]["code"] == "invalid_request"
print("host-control-mac smoke passed")
PY
