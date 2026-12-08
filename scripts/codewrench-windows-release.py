#!/usr/bin/env python3
"""Publish the Windows installer for a server release commit, once.

The step a server release calls after it switches (2026-11-03: Windows kept falling behind
because publishing was a separate, remembered step):

    python3 scripts/codewrench-windows-release.py <release-commit> [--dry-run]

It does nothing when a published Windows release already names that commit. Otherwise it takes
the next patch version after the newest published one, points a tag at the exact commit (so the
Actions build cannot pick up a later branch tip), and runs codewrench-windows-publish.py, which
builds, verifies and publishes. Installed Windows apps then find it in their update feed.

The build runs only on our own Linux runners (label workbench-ci on build-host), which
cross-compile the installer (2026-11-18: no GitHub machines, no Windows machine needed). When none
is online, or the runner list cannot be read, it dispatches nothing, prints a "skipped:" line and
exits 3, which codewrench-apps-release.sh reports as skipped.
"""
import argparse
import importlib.util
from pathlib import Path
import re
import sys

spec = importlib.util.spec_from_file_location(
    "codewrench_windows_publish", Path(__file__).with_name("codewrench-windows-publish.py"))
publish = importlib.util.module_from_spec(spec)
spec.loader.exec_module(publish)

SOURCE = publish.SOURCE
TARGET = publish.TARGET
RUNNER_LABEL = "workbench-ci"  # .github/workflows/codewrench-windows.yml runs-on
STABLE_TAG = re.compile(r"v((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))")


def published_for(releases, commit):
    """The tag of a published (not draft) release built from commit, or None."""
    marker = f"Source: {SOURCE}@{commit}\n"
    for release in releases:
        if not release.get("draft") and marker in (release.get("body") or ""):
            return release["tag_name"]
    return None


def next_version(releases):
    """One patch after the newest stable tag; drafts count, so a failed run's number is not reused."""
    versions = [tuple(int(part) for part in match.group(1).split("."))
                for release in releases
                if (match := STABLE_TAG.fullmatch(release.get("tag_name") or ""))]
    publish.require(versions, "No earlier Windows release to continue numbering from")
    major, minor, patch = max(versions)
    return f"{major}.{minor}.{patch + 1}"


def release_tag(commit):
    return f"codewrench-windows-{commit[:12]}"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("commit", help="The release commit (full or short SHA, pushed to GitHub)")
    parser.add_argument("--dry-run", action="store_true", help="Print what would happen; change nothing")
    parser.add_argument("--timeout", type=int, default=7200, help="Build and publish deadline in seconds")
    args = parser.parse_args(argv)

    commit = publish.api(f"repos/{SOURCE}/commits/{args.commit}")["sha"]
    publish.require(re.fullmatch(r"[0-9a-f]{40}", commit), "GitHub returned an invalid commit")
    releases = [r for page in publish.pages(f"repos/{TARGET}/releases?per_page=100") for r in page]
    done = published_for(releases, commit)
    if done:
        print(f"Windows {done} is already built from {commit[:12]}; nothing to do.")
        return 0
    version = next_version(releases)
    tag = release_tag(commit)
    if args.dry_run:
        print(f"Would tag {commit[:12]} as {tag} in {SOURCE} and publish Windows {version}.")
        return 0
    why = publish.missing_runner(RUNNER_LABEL, "Windows build")
    if why:
        print(f"skipped: {why}; no Windows build was dispatched.")
        return publish.RUNNER_SKIPPED

    existing = publish.api(f"repos/{SOURCE}/git/matching-refs/tags/{tag}")
    exact = [ref for ref in existing if ref["ref"] == f"refs/tags/{tag}"]
    if exact:
        publish.require(exact[0]["object"]["sha"] == commit, f"Tag {tag} points elsewhere; refusing")
    else:
        publish.api(f"repos/{SOURCE}/git/refs", "--method", "POST",
                    "-f", f"ref=refs/tags/{tag}", "-f", f"sha={commit}")
    print(f"Publishing Windows {version} from {commit[:12]} ({tag}).", flush=True)
    return publish.main(["--version", version, "--target-repo", TARGET, "--ref", tag,
                         "--timeout", str(args.timeout)]) or 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except (RuntimeError, OSError, ValueError, KeyError) as error:
        print(f"Windows release stopped: {error}", file=sys.stderr)
        sys.exit(1)
