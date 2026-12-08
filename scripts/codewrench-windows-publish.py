#!/usr/bin/env python3
"""Publish a verified Windows Actions installer using server-side gh authentication."""
import argparse
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import time
from urllib.parse import quote
import zipfile

SOURCE = "savagedigitalsolutions/codewrench"
TARGET = "support318/codewrench-downloads"
WORKFLOW = "codewrench-windows.yml"
ASSET = "CodeWrench-windows-x64.exe"
CHECKSUM = ASSET + ".sha256"
UPDATE_METADATA = "latest.yml"


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def gh_binary():
    """The gh to run. A systemd unit gets PATH=/usr/bin:/bin, where Ubuntu's gh 2.45 lacks
    `api --slurp` and the publish stopped with "unknown flag: --slurp" (2026-11-03). Prefer
    $GH, then the user's own ~/.local/bin/gh, then whatever PATH finds."""
    own = Path.home() / ".local" / "bin" / "gh"
    return os.environ.get("GH") or (str(own) if own.exists() else shutil.which("gh") or "gh")


UPLOAD_TIMEOUT = 1800


def gh(*args, binary=False, timeout=300):
    result = subprocess.run(
        [gh_binary(), *args], stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        timeout=timeout, env={**os.environ, "GH_HOST": "github.com", "GH_PROMPT_DISABLED": "1"},
    )
    require(result.returncode == 0, result.stderr.decode(errors="replace").strip())
    return result.stdout if binary else result.stdout.decode()


def api(path, *args):
    return json.loads(gh("api", path, *args))


def pages(path):
    return json.loads(gh("api", path, "--paginate", "--slurp"))


# Exit status of a release step that dispatched nothing because no runner of ours can take the
# build; codewrench-apps-release.sh reports it as skipped, not failed.
RUNNER_SKIPPED = 3


def missing_runner(label, kind):
    """Why no runner of our own can take a build with this label, or None when one is online.
    App builds never fall back to a GitHub-hosted machine (Owner, 2026-11-18), so a failed lookup
    counts as no runner."""
    try:
        runners = [runner for page in pages(f"repos/{SOURCE}/actions/runners?per_page=100")
                   for runner in page["runners"]]
    except (RuntimeError, OSError, ValueError, KeyError, TypeError, subprocess.TimeoutExpired) as error:
        return f"could not check for a {kind} runner of our own ({str(error)[:200]})"
    if any(runner.get("status") == "online" and label in {tag.get("name") for tag in runner.get("labels", [])}
           for runner in runners):
        return None
    return f"no {kind} runner of our own online"


def validate_run(run, workflow_id, expected_sha=None, completed=True):
    require(run["repository"]["full_name"] == SOURCE, "Wrong source repository")
    require(run["head_repository"]["full_name"] == SOURCE, "Fork builds cannot be published")
    require(run["workflow_id"] == workflow_id and
            run["path"] == ".github/workflows/" + WORKFLOW, "Wrong workflow")
    require(run["event"] == "workflow_dispatch", "Expected a manual workflow dispatch")
    require(re.fullmatch(r"[0-9a-f]{40}", run["head_sha"]), "Invalid run head SHA")
    if expected_sha:
        require(run["head_sha"] == expected_sha, "Run head differs from resolved ref")
    if completed:
        require(run["status"] == "completed" and run["conclusion"] == "success",
                "Run must be completed successfully")


def installer(archive, version):
    # Never extract archive paths. Only the exact versioned installer is read.
    with zipfile.ZipFile(io.BytesIO(archive)) as zipped:
        exes = [entry for entry in zipped.infolist() if entry.filename.lower().endswith(".exe")]
        require(len(exes) == 1 and exes[0].filename == f"CodeWrench-{version}-x64.exe",
                "Artifact must contain exactly the requested version's x64 installer")
        require(exes[0].file_size <= 2 * 1024**3, "Installer exceeds 2 GiB")
        data = zipped.read(exes[0])
    require(data[:2] == b"MZ", "Installer is not a Windows executable")
    return data


def validate_version(version):
    require(re.fullmatch(r"(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)", version),
            "The latest feed requires a stable version such as 0.0.48")


def release_assets(data, version):
    validate_version(version)
    sha256 = hashlib.sha256(data).hexdigest()
    sha512 = base64.b64encode(hashlib.sha512(data).digest()).decode("ascii")
    # Rebuild metadata after renaming: artifact YAML may reference private URLs or
    # different bytes. No timestamps or blockmaps: retries must be byte-identical,
    # and the stable filename requires full downloads in the desktop updater.
    metadata = (f'version: "{version}"\n'
                f"files:\n  - url: {ASSET}\n"
                f"    sha512: {sha512}\n    size: {len(data)}\n"
                f"path: {ASSET}\nsha512: {sha512}\n")
    return {ASSET: data, CHECKSUM: f"{sha256}  {ASSET}\n".encode("ascii"),
            UPDATE_METADATA: metadata.encode("ascii")}


def check_release(release, body, expected):
    require(release["body"] == body and not release["prerelease"],
            "Existing release has different provenance; refusing to change it")
    names = [asset["name"] for asset in release["assets"]]
    require(len(names) == len(set(names)) and set(names) <= set(expected),
            "Existing release contains unexpected or duplicate assets")
    for asset in release["assets"]:
        data = gh("api", f"repos/{TARGET}/releases/assets/{asset['id']}",
                  "-H", "Accept: application/octet-stream", binary=True)
        require(hashlib.sha256(data).digest() == hashlib.sha256(expected[asset["name"]]).digest(),
                f"Existing asset differs: {asset['name']}; refusing to overwrite")
    require(release["draft"] or set(names) == set(expected),
            "Published release is incomplete; refusing to modify it")
    return set(names)


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", required=True, help="Exact installer version, without v")
    parser.add_argument("--target-repo", required=True, choices=[TARGET])
    parser.add_argument("--ref", help="Source branch or tag; required to dispatch, optional with --run-id")
    parser.add_argument("--run-id", type=int, help="Existing completed successful Actions run")
    parser.add_argument("--timeout", type=int, default=7200, help="Dispatch/wait deadline in seconds (default 7200)")
    args = parser.parse_args(argv)
    validate_version(args.version)
    require(args.ref or args.run_id, "Supply --ref or a completed --run-id")
    require(args.timeout > 0 and (args.run_id is None or args.run_id > 0), "Timeout and run ID must be positive")
    target = api(f"repos/{TARGET}")
    require(target["full_name"] == args.target_repo and target["visibility"] == "public" and
            not target["private"] and not target["archived"], "Target must be the intended public downloads repository")
    workflow = api(f"repos/{SOURCE}/actions/workflows/{WORKFLOW}")
    require(workflow["path"] == ".github/workflows/" + WORKFLOW, "Unexpected workflow path")
    sha = api(f"repos/{SOURCE}/commits/{quote(args.ref, safe='')}")["sha"] if args.ref else None
    run_id = args.run_id
    if run_id is None:
        # The workflow cancels other runs. Refuse to disrupt an existing build.
        runs_path = f"repos/{SOURCE}/actions/workflows/{WORKFLOW}/runs?per_page=100"
        before = [r for page in pages(runs_path) for r in page["workflow_runs"]]
        require(all(r["status"] == "completed" for r in before),
                "Another Windows build is active; use its completed --run-id or wait")
        known = {r["id"] for r in before}
        deadline = time.monotonic() + args.timeout
        gh("workflow", "run", WORKFLOW, "--repo", SOURCE, "--ref", args.ref,
           "-f", f"build_version={args.version}")
        print("Dispatched Windows build; waiting for an unambiguous run.", flush=True)
        while time.monotonic() < deadline:
            candidates = [r for r in api(runs_path)["workflow_runs"]
                          if r["id"] not in known and r["event"] == "workflow_dispatch"
                          and r["head_sha"] == sha]
            require(len(candidates) <= 1, "Ambiguous dispatch; inspect Actions and retry with --run-id")
            if candidates:
                run_id = candidates[0]["id"]
                print(f"Run {run_id}: https://github.com/{SOURCE}/actions/runs/{run_id}", flush=True)
                break
            time.sleep(min(10, max(0, deadline - time.monotonic())))
        require(run_id, "Timed out finding dispatch; inspect Actions before retrying")
        while time.monotonic() < deadline:
            run = api(f"repos/{SOURCE}/actions/runs/{run_id}")
            validate_run(run, workflow["id"], sha, completed=False)
            if run["status"] == "completed":
                break
            time.sleep(min(15, max(0, deadline - time.monotonic())))
        else:
            raise RuntimeError(f"Timed out; build was not cancelled. Retry with --run-id {run_id} once completed")
    run = api(f"repos/{SOURCE}/actions/runs/{run_id}")
    validate_run(run, workflow["id"], sha)
    artifacts = [a for page in pages(f"repos/{SOURCE}/actions/runs/{run_id}/artifacts?per_page=100")
                 for a in page["artifacts"] if a["name"] == f"CodeWrench-windows-x64-{args.version}"]
    require(len(artifacts) == 1 and not artifacts[0]["expired"], "Missing, ambiguous, or expired versioned artifact")
    artifact = artifacts[0]
    require(artifact["workflow_run"]["id"] == run_id and
            artifact["workflow_run"]["head_sha"] == run["head_sha"], "Artifact run/head mismatch")
    archive = gh("api", f"repos/{SOURCE}/actions/artifacts/{artifact['id']}/zip", binary=True, timeout=UPLOAD_TIMEOUT)
    if artifact.get("digest"):
        require(artifact["digest"] == "sha256:" + hashlib.sha256(archive).hexdigest(), "Artifact digest mismatch")
    data = installer(archive, args.version)
    digest = hashlib.sha256(data).hexdigest()
    expected = release_assets(data, args.version)
    tag = "v" + args.version
    body = (f"CodeWrench {args.version} for Windows x64 (unsigned).\n\n"
            f"Source: {SOURCE}@{run['head_sha']}\n"
            f"Build: https://github.com/{SOURCE}/actions/runs/{run_id}\n"
            f"Artifact: {artifact['id']}\nSHA256: {digest}\n")
    releases = [r for page in pages(f"repos/{TARGET}/releases?per_page=100") for r in page if r["tag_name"] == tag]
    require(len(releases) <= 1, "Ambiguous release tag")
    if releases:
        release = releases[0]
        names = check_release(release, body, expected)
    else:
        # GitHub's generated source archives refer only to the binaries repository.
        release = api(f"repos/{TARGET}/releases", "--method", "POST", "-f", f"tag_name={tag}",
                      "-f", f"name=CodeWrench {args.version}", "-f", f"body={body}", "-F", "draft=true")
        names = set()
    with tempfile.TemporaryDirectory(prefix="codewrench-windows-publish-") as directory:
        for name, content in expected.items():
            if name not in names:
                path = Path(directory) / name
                path.write_bytes(content)
                # The installer is about 170 MB: five minutes was not enough on 2026-11-10.
                gh("release", "upload", tag, str(path), "--repo", TARGET, timeout=UPLOAD_TIMEOUT)  # Never --clobber.
    release = api(f"repos/{TARGET}/releases/{release['id']}")
    require(check_release(release, body, expected) == set(expected), "Release upload incomplete")
    if release["draft"]:
        api(f"repos/{TARGET}/releases/{release['id']}", "--method", "PATCH", "-F", "draft=false")
    print(f"https://github.com/{TARGET}/releases/download/{tag}/{ASSET}\nSHA256: {digest}")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, subprocess.TimeoutExpired, OSError, ValueError, KeyError, zipfile.BadZipFile) as error:
        print(f"Publish stopped: {error}", file=sys.stderr)
        sys.exit(1)
