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
assert by_id[1]["result"]["hands"] is True, "macOS 14 or later has every operation"
assert by_id[2] == {"id": 2, "ok": True, "result": {}}
assert set(by_id[3]["result"]) == {"accessibility", "screenRecording"}
assert isinstance(by_id[4]["result"]["x"], int)
assert by_id[5]["error"]["code"] == "invalid_request"
assert by_id[6]["error"]["code"] == "invalid_request"
print("host-control-mac smoke passed")
PY

# Working by name, as far as it goes without touching the desktop. App names are never printed.
python3 - "$helper" <<'PY'
import json, os, subprocess, sys, tempfile, time
helper = subprocess.Popen([sys.argv[1]], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
assert json.loads(helper.stdout.readline())["event"] == "ready"
def ask(op, **fields):
    started = time.monotonic()
    helper.stdin.write(json.dumps({"id": 1, "op": op, **fields}) + "\n")
    helper.stdin.flush()
    answer = json.loads(helper.stdout.readline())
    print(f"{op}: {(time.monotonic() - started) * 1000:.0f} ms")
    return answer
nobody = {"pid": 999999, "appId": "com.example.nobody"}
# Without the Accessibility permission that is the answer, before anything is looked up.
element = ask("element", **nobody, snapshot="s1", ref="e1")
assert element["error"]["code"] in ("stale_element", "permission_denied"), element
assert ask("elements", **nobody, max=10)["error"]["code"] in ("not_found", "permission_denied")
displays = ask("displays")["result"]["displays"]
assert all(display["scale"] >= 1 for display in displays)
apps = ask("installedApps")["result"]["apps"]
assert 0 < len(apps) <= 500 and all(0 < len(app["name"]) <= 256 for app in apps)
assert len({app["launchId"] for app in apps}) == len(apps)
# macOS can keep it behind a hidden link, where a look into the folders does not find it.
assert "com.apple.Safari" in {app["appId"] for app in apps}, "Safari is not among the installed apps"
print(f"displays: {len(displays)}, installed apps: {len(apps)}")
# The app named here does not exist, so nothing opens even if a refusal were missing.
with tempfile.TemporaryDirectory() as folder:
    # The temporary folder of a Mac is reached through a link (/var), and links are refused.
    folder = os.path.realpath(folder)
    def file(name, mode=0o644):
        path = os.path.join(folder, name)
        open(path, "w").close()
        os.chmod(path, mode)
        return path
    plain, link, package = file("a.txt"), os.path.join(folder, "link.txt"), os.path.join(folder, "b.rtfd")
    os.symlink(plain, link)
    os.mkdir(package)
    refused = [link, package, file("marked to run.txt", 0o755), file("disk.dmg"), file("macros.docm")]
    for path, code in [(plain, "not_found")] + [(path, "unsupported") for path in refused]:
        answer = ask("openTarget", target=path, appId="com.example.nobody")
        assert answer["error"]["code"] == code, (os.path.basename(path), answer)
helper.stdin.close()
assert helper.wait(timeout=5) == 0
# Nobody reads the answers any more: the helper tidies up and ends by itself, not by a signal.
helper = subprocess.Popen([sys.argv[1]], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True)
assert json.loads(helper.stdout.readline())["event"] == "ready"
helper.stdout.close()
helper.stdin.write('{"id":1,"op":"hello"}\n')
helper.stdin.flush()
assert helper.wait(timeout=5) == 0, helper.returncode
print("host-control-mac working by name smoke passed")
PY
