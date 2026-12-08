#!/usr/bin/env python3
"""Build on our own Mac runner and publish the Mac app for a server release commit, once.

The Mac twin of codewrench-windows-release.py (2026-11-10: the Mac fell behind every server
release because its build ran only on the release Mac):

    python3 scripts/codewrench-mac-release.py <release-commit> [--dry-run] [--run-id N]

It does nothing when a published Mac release already names that commit. Otherwise it takes the
next preview version after the newest one in support318/codewrench-mac-downloads, points a tag at
the exact commit, and dispatches .github/workflows/codewrench-mac.yml, which signs, notarizes,
staples and runs every Apple gate of codewrench-mac-publish.py on a Mac runner of our own
(label codewrench-mac; never a GitHub-hosted machine, Owner 2026-11-18). It then
downloads that run's artifact, checks the bytes against the builder manifest, the blockmaps and
the run's verification receipt, and publishes through codewrench-mac-publish.py's own draft,
upload-check and promote steps. Installed feed-enabled Mac apps then find it in their feed.

When no Mac runner of ours is online, or the runner list cannot be read, it dispatches nothing,
prints a "skipped:" line and exits 3, which codewrench-apps-release.sh reports as skipped.

Trust: the Apple gates ran on our own Mac runner, in this repository's own workflow, for a
manual dispatch at the tagged commit; this script refuses any other run. The receipt only counts
for the exact bytes it names. Squirrel.Mac still checks the signature when the app installs.
Needs the repository secrets listed in docs/operations/release.md; without them the workflow
stops at its first step and nothing is published.
"""
import argparse
import datetime
import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path, PurePosixPath
import re
import subprocess
import sys
import tempfile
import time
from urllib.parse import quote
import zipfile


def _load(name, filename):
    spec = importlib.util.spec_from_file_location(name, Path(__file__).with_name(filename))
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


windows = _load("codewrench_windows_publish", "codewrench-windows-publish.py")  # gh helpers
mac = _load("codewrench_mac_publish", "codewrench-mac-publish.py")  # Mac checks and publishing

SOURCE = mac.SOURCE
TARGET = mac.TARGET
WORKFLOW = "codewrench-mac.yml"
RUNNER_LABEL = "codewrench-mac"  # .github/workflows/codewrench-mac.yml runs-on
RECEIPT = "verify-receipt.json"
require = mac.require


def published_for(releases, commit):
    """The tag of a published (not draft) Mac release built from commit, or None."""
    marker = f"Source: {SOURCE}@{commit}\n"
    for release in releases:
        if not release.get("draft") and marker in (release.get("body") or ""):
            return release["tag_name"]
    return None


def next_version(releases, today):
    """The next preview build after every existing tag, drafts included, dated today (UTC) or
    the newest tag's date if that is later. The run number only ever goes up."""
    keys = []
    for release in releases:
        tag = release.get("tag_name") or ""
        if tag.startswith("v"):
            try:
                keys.append(mac.version_key(tag[1:]))
            except RuntimeError:
                continue
    previews = [key for key in keys if not key[3]]
    require(previews, "No earlier Mac preview release to continue numbering from")
    major, minor, patch, _, date, run = max(previews)
    require(max(keys) == max(previews), "The newest Mac release is not a preview build; number it by hand")
    day = max(int(today), date)
    return f"{major}.{minor}.{patch}-preview.{day:08d}.{run + 1}"


def release_tag(commit):
    return f"codewrench-mac-{commit[:12]}"


def validate_run(run, workflow_id, expected_sha, completed=True):
    require(run["repository"]["full_name"] == SOURCE, "Wrong source repository")
    require(run["head_repository"]["full_name"] == SOURCE, "Fork builds cannot be published")
    require(run["workflow_id"] == workflow_id and run["path"] == ".github/workflows/" + WORKFLOW,
            "Wrong workflow")
    require(run["event"] == "workflow_dispatch", "Expected a manual workflow dispatch")
    require(run["head_sha"] == expected_sha, "Run head differs from the release commit")
    if completed:
        require(run["status"] == "completed" and run["conclusion"] == "success",
                "The Mac build did not succeed; see its Actions log")


def expected_names(version):
    return {*mac.artifact_names(version), f"CodeWrench-{version}-arm64.commit", mac.METADATA, RECEIPT}


def artifact_files(archive, version):
    """The exact files the workflow uploads, by name; anything else refuses the artifact."""
    with zipfile.ZipFile(io.BytesIO(archive)) as zipped:
        entries = [entry for entry in zipped.infolist() if not entry.is_dir()]
        names = [entry.filename for entry in entries]
        require(len(names) == len(set(names)) and set(names) == expected_names(version),
                f"Artifact must hold exactly this version's Mac files, not {sorted(names)}")
        for entry in entries:
            require(PurePosixPath(entry.filename).name == entry.filename, "Artifact paths must be flat")
            require(entry.file_size <= 2 * 1024**3, f"{entry.filename} exceeds 2 GiB")
        return {entry.filename: zipped.read(entry) for entry in entries}


def check_receipt(receipt, version, commit, artifacts):
    evidence = receipt.get("verification") or {}
    require(receipt.get("version") == version and receipt.get("sourceCommit") == commit
            and receipt.get("sourceRepository") == SOURCE and receipt.get("feed") == mac.FEED,
            "The run's verification receipt names another build")
    require(evidence.get("artifacts") == artifacts and evidence.get("version") == version
            and evidence.get("sourceCommit") == commit and evidence.get("teamIdentifier") == mac.TEAM
            and evidence.get("bundleIdentifier") == mac.BUNDLE and evidence.get("feed") == mac.FEED,
            "The run verified other bytes than the ones downloaded")
    require(mac.verification_passed(evidence), "The run's Apple checks are incomplete or failed")
    return evidence


def dispatch_and_wait(workflow, sha, tag, version, timeout):
    runs_path = f"repos/{SOURCE}/actions/workflows/{WORKFLOW}/runs?per_page=100"
    before = [r for page in windows.pages(runs_path) for r in page["workflow_runs"]]
    # The workflow cancels other runs. Refuse to disrupt an existing build.
    require(all(r["status"] == "completed" for r in before),
            "Another Mac build is active; use its completed --run-id or wait")
    known = {r["id"] for r in before}
    deadline = time.monotonic() + timeout
    windows.gh("workflow", "run", WORKFLOW, "--repo", SOURCE, "--ref", tag, "-f", f"build_version={version}")
    print("Dispatched the Mac build; waiting for an unambiguous run.", flush=True)
    run_id = None
    while time.monotonic() < deadline:
        candidates = [r for r in windows.api(runs_path)["workflow_runs"]
                      if r["id"] not in known and r["event"] == "workflow_dispatch" and r["head_sha"] == sha]
        require(len(candidates) <= 1, "Ambiguous dispatch; inspect Actions and retry with --run-id")
        if candidates:
            run_id = candidates[0]["id"]
            print(f"Run {run_id}: https://github.com/{SOURCE}/actions/runs/{run_id}", flush=True)
            break
        time.sleep(min(10, max(0, deadline - time.monotonic())))
    require(run_id, "Timed out finding the dispatch; inspect Actions before retrying")
    while time.monotonic() < deadline:
        run = windows.api(f"repos/{SOURCE}/actions/runs/{run_id}")
        validate_run(run, workflow["id"], sha, completed=False)
        if run["status"] == "completed":
            return run_id
        time.sleep(min(30, max(0, deadline - time.monotonic())))
    raise RuntimeError(f"Timed out; the build was not cancelled. Retry with --run-id {run_id} once completed")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("commit", help="The release commit (full or short SHA, pushed to GitHub)")
    parser.add_argument("--dry-run", action="store_true", help="Print what would happen; change nothing")
    parser.add_argument("--run-id", type=int, help="Publish an existing completed run instead of dispatching")
    parser.add_argument("--version", help="With --run-id: the version that run was dispatched with")
    parser.add_argument("--timeout", type=int, default=5400, help="Build deadline in seconds")
    args = parser.parse_args(argv)
    require(args.timeout > 0, "Timeout must be positive")
    require((args.run_id is None) == (args.version is None), "--run-id and --version go together")
    # mac-publish runs plain `gh`; give it the same gh the Windows publisher picks (a systemd unit's
    # PATH finds Ubuntu's gh 2.45, which lacks `api --slurp`).
    gh_dir = os.path.dirname(windows.gh_binary())
    if gh_dir:
        os.environ["PATH"] = f"{gh_dir}:{os.environ.get('PATH', '')}"

    commit = windows.api(f"repos/{SOURCE}/commits/{quote(args.commit, safe='')}")["sha"]
    require(re.fullmatch(r"[0-9a-f]{40}", commit), "GitHub returned an invalid commit")
    releases = [r for page in windows.pages(f"repos/{TARGET}/releases?per_page=100") for r in page]
    done = published_for(releases, commit)
    if done:
        print(f"Mac {done} is already built from {commit[:12]}; nothing to do.")
        return 0
    today = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%d")
    version = args.version or next_version(releases, today)
    mac.version_key(version)
    tag = release_tag(commit)
    if args.dry_run:
        print(f"Would tag {commit[:12]} as {tag} in {SOURCE}, build Mac {version} on our own Mac runner and publish it.")
        return 0
    if args.run_id is None:
        why = windows.missing_runner(RUNNER_LABEL, "Mac")
        if why:
            print(f"skipped: {why}; no Mac build was dispatched.")
            return windows.RUNNER_SKIPPED

    workflow = windows.api(f"repos/{SOURCE}/actions/workflows/{WORKFLOW}")
    require(workflow["path"] == ".github/workflows/" + WORKFLOW, "Unexpected workflow path")
    run_id = args.run_id
    if run_id is None:
        existing = windows.api(f"repos/{SOURCE}/git/matching-refs/tags/{tag}")
        exact = [ref for ref in existing if ref["ref"] == f"refs/tags/{tag}"]
        if exact:
            require(exact[0]["object"]["sha"] == commit, f"Tag {tag} points elsewhere; refusing")
        else:
            windows.api(f"repos/{SOURCE}/git/refs", "--method", "POST",
                        "-f", f"ref=refs/tags/{tag}", "-f", f"sha={commit}")
        print(f"Building Mac {version} from {commit[:12]} ({tag}).", flush=True)
        run_id = dispatch_and_wait(workflow, commit, tag, version, args.timeout)
    run = windows.api(f"repos/{SOURCE}/actions/runs/{run_id}")
    validate_run(run, workflow["id"], commit)

    artifacts = [a for page in windows.pages(f"repos/{SOURCE}/actions/runs/{run_id}/artifacts?per_page=100")
                 for a in page["artifacts"] if a["name"] == f"CodeWrench-mac-arm64-{version}"]
    require(len(artifacts) == 1 and not artifacts[0]["expired"], "Missing, ambiguous, or expired versioned artifact")
    artifact = artifacts[0]
    require(artifact["workflow_run"]["id"] == run_id and artifact["workflow_run"]["head_sha"] == commit,
            "Artifact run/head mismatch")
    archive = windows.gh("api", f"repos/{SOURCE}/actions/artifacts/{artifact['id']}/zip", binary=True)
    if artifact.get("digest"):
        require(artifact["digest"] == "sha256:" + hashlib.sha256(archive).hexdigest(), "Artifact digest mismatch")
    files = artifact_files(archive, version)
    del archive

    with tempfile.TemporaryDirectory(prefix="codewrench-mac-release-") as temp:
        incoming, stage = Path(temp) / "in", Path(temp) / "stage"
        incoming.mkdir()
        stage.mkdir()
        for name, data in files.items():
            (incoming / name).write_bytes(data)
        del files
        # Builder manifest, sizes, SHA-512s, blockmaps and the full-SHA .commit marker.
        staged = mac.stage_artifacts(incoming, stage, version, commit, mac.METADATA)
        evidence = check_receipt(json.loads((incoming / RECEIPT).read_text()), version, commit, staged)
        expected = mac.prepare_assets(stage, version, commit, staged, evidence)
        url = mac.publish(stage, version, commit, expected)
    print(f"Published Mac {version} from {commit[:12]} (run {run_id}): {url}")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (RuntimeError, subprocess.TimeoutExpired, OSError, ValueError, KeyError, zipfile.BadZipFile) as error:
        print(f"Mac release stopped: {error}", file=sys.stderr)
        sys.exit(1)
