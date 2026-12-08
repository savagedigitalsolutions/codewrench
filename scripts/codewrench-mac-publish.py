#!/usr/bin/env python3
"""Verify and publish Mac artifacts with the publishing server's existing gh login.

Requires Python 3.9+ on the server and verification Mac. Reads electron-builder's
latest-mac.yml (or preview-mac.yml), the ZIP/DMG and their gzip blockmaps, and the
matching full-SHA .commit marker. Signed app.asar contains the source's first12.

By default only verifies and writes a local receipt/feed/checksums. --publish
explicitly enables draft creation, upload verification and promotion to latest.
--preflight records failed Apple checks for diagnosis, and cannot publish.
After stapling, rebuild the ZIP and regenerate package YAML and blockmaps; stale
checksums/maps are rejected. Failed uploads leave an inspectable draft; existing
tags are never reused. Serialize publishers: GitHub has no atomic latest CAS.
"""
import argparse
import base64
import gzip
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import plistlib
import posixpath
import re
import shlex
import shutil
import stat
import struct
import subprocess
import sys
import tempfile
import time
import zipfile

SOURCE = "savagedigitalsolutions/codewrench"
TARGET = "support318/codewrench-mac-downloads"
FEED = f"https://github.com/{TARGET}/releases/latest/download/"
TEAM = "<APPLE_TEAM_ID>"
BUNDLE = "com.savagedigital.workbench.preview"
METADATA = "latest-mac.yml"
RECEIPT = "publish-receipt.json"
CHECKS = {"extract-zip", "codesign-verify", "codesign-identity", "app-stapler", "app-spctl",
          "dmg-stapler", "dmg-spctl", "dmg-attach", "dmg-app-codesign", "dmg-detach"}


def require(condition, message):
    if not condition:
        raise RuntimeError(message)


def version_key(version):
    # The public latest channel supports stable releases and this app's existing
    # preview train. Build metadata and arbitrary prerelease channels are refused.
    number = r"(?:0|[1-9][0-9]*)"
    match = re.fullmatch(rf"({number})\.({number})\.({number})(?:-preview\.([0-9]{{8}})\.({number}))?", version)
    require(match, "Expected an exact stable or preview.YYYYMMDD.N version, without v")
    major, minor, patch, date, run = match.groups()
    return (int(major), int(minor), int(patch), date is None, int(date or 0), int(run or 0))


def artifact_names(version):
    stem = f"CodeWrench-{version}-arm64"
    return [stem + suffix for suffix in (".zip", ".dmg", ".zip.blockmap", ".dmg.blockmap")]


def hashes(path):
    sha256, sha512, size = hashlib.sha256(), hashlib.sha512(), 0
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 1024), b""):
            sha256.update(chunk)
            sha512.update(chunk)
            size += len(chunk)
    return dict(size=size, sha256=sha256.hexdigest(),
                sha512=base64.b64encode(sha512.digest()).decode("ascii"))


def scalar(value):
    if value.startswith('"'):
        value = json.loads(value)
    elif value.startswith("'"):
        require(value.endswith("'"), "Invalid quoted YAML scalar")
        value = value[1:-1].replace("''", "'")
    require(isinstance(value, str) and value and not value.startswith(("&", "*", "!", "{", "[", "|", ">")),
            "Unsupported YAML scalar")
    return value


def builder_manifest(path):
    """Parse only the bounded scalar/list format emitted by electron-builder."""
    require(path.stat().st_size <= 64 * 1024, "Builder YAML is too large")
    result, files, current = {}, [], None
    for line in path.read_text().splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        if line == "files:":
            require("files" not in result, "Duplicate builder files field")
            result["files"] = files
            current = files
            continue
        match = re.fullmatch(r"(  - |    |)([A-Za-z][A-Za-z0-9]*):[ \t]+(.+)", line)
        require(match, "Unsupported builder YAML format")
        indent, key, value = match.groups()
        if indent == "  - ":
            require(current is not None, "Builder files entry outside list")
            current = {}
            files.append(current)
        elif indent == "    ":
            require(isinstance(current, dict), "Invalid builder file fields")
        else:
            current = None
        target = result if not indent else current
        require(key not in target, f"Duplicate builder field: {key}")
        target[key] = scalar(value)
    require(set(result) <= {"version", "files", "path", "sha512", "releaseDate"}, "Unexpected builder metadata")
    for entry in files:
        require(set(entry) == {"url", "sha512", "size"}, "Expected external ZIP/DMG blockmap metadata")
    return result


def validate_blockmap(package, blockmap):
    # app-builder-lib targets/blockmap/blockmap: gzip v2, full-file coverage,
    # variable chunks hashed with BLAKE2b configured for an 18-byte digest.
    with gzip.open(blockmap, "rb") as stream:
        raw = stream.read(32 * 1024**2 + 1)
    require(len(raw) <= 32 * 1024**2, "Blockmap is too large")
    data = json.loads(raw)
    require(data["version"] == "2" and len(data["files"]) == 1, "Unsupported blockmap format")
    entry = data["files"][0]
    sizes, checksums = entry["sizes"], entry["checksums"]
    require(entry["name"] == "file" and type(entry["offset"]) is int and entry["offset"] == 0
            and sizes and len(sizes) == len(checksums), "Invalid blockmap coverage")
    with package.open("rb") as stream:
        for size, checksum in zip(sizes, checksums):
            require(type(size) is int and 0 < size <= 32768, "Invalid blockmap chunk size")
            chunk = stream.read(size)
            require(len(chunk) == size and base64.b64encode(hashlib.blake2b(chunk, digest_size=18).digest()).decode() == checksum,
                    f"Stale or corrupt blockmap: {blockmap.name}; regenerate after stapling/repackaging")
        require(not stream.read(1), "Blockmap does not cover the complete final package")


def stage_artifacts(directory, stage, version, source, manifest_name=None):
    version_key(version)
    require(re.fullmatch(r"[0-9a-f]{40}", source), "Source must be a full lowercase 40-character commit SHA")
    stem = f"CodeWrench-{version}-arm64"
    candidates = [directory / manifest_name] if manifest_name else [
        directory / name for name in ("latest-mac.yml", "preview-mac.yml") if (directory / name).is_file()]
    require(len(candidates) == 1, "Need one builder latest-mac.yml or preview-mac.yml; select with --builder-manifest if both exist")
    manifest = builder_manifest(candidates[0])
    require(manifest["version"] == version, "Builder manifest version mismatch")
    require((directory / (stem + ".commit")).read_text().strip() == source, "Source .commit mismatch")
    records = manifest["files"]
    names = artifact_names(version)
    require(len(records) == 2 and {r["url"] for r in records} == set(names[:2]),
            "Builder manifest must describe exactly this version's arm64 ZIP and DMG")
    require(manifest["path"] == names[0] and manifest["sha512"] == next(r["sha512"] for r in records if r["url"] == names[0]),
            "Builder legacy path/hash mismatch")
    artifacts = {}
    for name in names:
        original = directory / name
        require(original.is_file() and not original.is_symlink(), f"Expected regular artifact: {name}")
        # Freeze the bytes before verification and upload, even if a build is running.
        shutil.copyfile(original, stage / name)
        actual = hashes(stage / name)
        if name in names[:2]:
            entry = next(r for r in records if r["url"] == name)
            require(re.fullmatch(r"[1-9][0-9]*", entry["size"])
                    and actual["size"] == int(entry["size"]) and actual["sha512"] == entry["sha512"],
                    f"Builder SHA512/size mismatch: {name}")
        artifacts[name] = actual
    for name in names[:2]:
        validate_blockmap(stage / name, stage / (name + ".blockmap"))
    return artifacts


def flat_feed(text):
    """Accept only electron-builder's simple scalar config; fail on YAML tricks.

    No YAML dependency is needed on the remote Mac. Supporting a constrained
    producer format also rejects duplicate URL keys, aliases and nested options.
    """
    fields = {}
    for line in text.splitlines():
        if not line.strip() or line.startswith("#"):
            continue
        match = re.fullmatch(r"([A-Za-z][A-Za-z0-9]*):[ \t]+(.+)", line)
        require(match, "Unsupported embedded update config")
        key, value = match.groups()
        require(key not in fields, "Duplicate embedded update config key")
        fields[key] = scalar(value)
    require(set(fields) <= {"provider", "url", "channel", "updaterCacheDirName", "useMultipleRangeRequest"},
            "Unexpected embedded update config fields")
    require(fields.get("provider") == "generic" and fields.get("url") == FEED
            and fields.get("channel") == "latest", "Embedded exact generic Mac feed mismatch")
    if "useMultipleRangeRequest" in fields:
        require(fields["useMultipleRangeRequest"] in ("true", "false"), "Invalid range request config")
    return fields


def asar_package(path):
    with path.open("rb") as stream:
        prefix = stream.read(16)
        require(len(prefix) == 16, "Truncated app.asar")
        _, header_size, _, json_size = struct.unpack("<4I", prefix)
        require(0 < json_size <= header_size <= 64 * 1024**2, "Invalid ASAR header")
        header = json.loads(stream.read(json_size))
        entry = header["files"]["package.json"]
        require(not entry.get("unpacked") and not entry.get("link"), "package.json must be inside signed app.asar")
        offset, size = int(entry["offset"]), entry["size"]
        require(offset >= 0 and type(size) is int and 0 < size <= 1024**2, "Invalid ASAR package entry")
        stream.seek(8 + header_size + offset)
        return json.loads(stream.read(size))


def inspect_app(app, version, source):
    with (app / "Contents/Info.plist").open("rb") as stream:
        info = plistlib.load(stream)
    require(info["CFBundleIdentifier"] == BUNDLE, "App bundle identifier mismatch")
    require(info["CFBundleShortVersionString"] == version, "App plist version mismatch")
    resources = app / "Contents/Resources"
    package = asar_package(resources / "app.asar")
    require(package["version"] == version and package.get("buildVersion") == version,
            "App package version mismatch")
    require(package["t3codeCommitHash"] == source[:12], "Signed app source commit prefix mismatch")
    flat_feed((resources / "app-update.yml").read_text())


def validate_zip_paths(path):
    with zipfile.ZipFile(path) as archive:
        entries = archive.infolist()
        require(entries and len({e.filename for e in entries}) == len(entries), "Empty ZIP or duplicate ZIP paths")
        for entry in entries:
            name = PurePosixPath(entry.filename)
            require(not name.is_absolute() and ".." not in name.parts and "\\" not in entry.filename
                    and name.parts[0] in ("CodeWrench.app", "__MACOSX"), "Unsafe or unexpected ZIP path")
            if stat.S_ISLNK(entry.external_attr >> 16):
                target = archive.read(entry).decode("utf-8")
                resolved = posixpath.normpath(posixpath.join(str(name.parent), target))
                require(not target.startswith("/") and resolved.startswith("CodeWrench.app/"), "Unsafe ZIP symlink")


def command(args, *, input=None, output=None, timeout=300):
    result = subprocess.run(args, input=input, stdout=output or subprocess.PIPE,
                            stderr=subprocess.PIPE, timeout=timeout,
                            env={**os.environ, "GH_HOST": "github.com", "GH_PROMPT_DISABLED": "1"})
    diagnostic = ((result.stdout or b"") + result.stderr)[-4000:].decode(errors="replace").strip()
    require(result.returncode == 0, f"{args[0]} failed ({result.returncode}): {diagnostic}")
    return (result.stdout or b""), result.stderr


def verify_on_mac(directory, artifacts, version, source, preflight=False):
    """Run live Apple gates on a freshly extracted copy of the exact upload ZIP."""
    require(sys.platform == "darwin", "Apple verification must run on macOS (use --mac-host)")
    checks = []

    def gate(label, *argv):
        try:
            stdout, stderr = command(list(argv), timeout=900)
        except (RuntimeError, subprocess.TimeoutExpired, OSError) as error:
            if not preflight:
                raise
            checks.append(dict(check=label, exitCode=None, error=str(error)))
            return ""
        checks.append(dict(check=label, exitCode=0,
                           outputSha256=hashlib.sha256(stdout + stderr).hexdigest()))
        return (stdout + stderr).decode(errors="replace")

    with tempfile.TemporaryDirectory(prefix="codewrench-mac-verify-") as temp:
        root = Path(temp)
        for name, expected in artifacts.items():
            shutil.copyfile(directory / name, root / name)
            require(hashes(root / name) == expected, f"Mac artifact hash mismatch: {name}")
        zip_name, dmg_name, *_ = artifact_names(version)
        validate_zip_paths(root / zip_name)
        gate("extract-zip", "/usr/bin/ditto", "-x", "-k", str(root / zip_name), str(root / "extracted"))
        app = root / "extracted/CodeWrench.app"
        inspect_app(app, version, source)
        requirement = f'anchor apple generic and identifier "{BUNDLE}" and certificate leaf[subject.OU] = "{TEAM}"'
        gate("codesign-verify", "/usr/bin/codesign", "--verify", "--deep", "--strict", "-R=" + requirement, str(app))
        signature = gate("codesign-identity", "/usr/bin/codesign", "-dv", "--verbose=4", str(app))
        require(f"TeamIdentifier={TEAM}" in signature.splitlines()
                and f"Identifier={BUNDLE}" in signature.splitlines()
                and any(line.startswith("Authority=Developer ID Application:") for line in signature.splitlines()),
                "Expected Developer ID signing team/bundle not present")
        gate("app-stapler", "/usr/bin/xcrun", "stapler", "validate", str(app))
        gate("app-spctl", "/usr/sbin/spctl", "--assess", "--type", "execute", "--verbose=4", str(app))
        gate("dmg-stapler", "/usr/bin/xcrun", "stapler", "validate", str(root / dmg_name))
        gate("dmg-spctl", "/usr/sbin/spctl", "--assess", "--type", "open", "--context", "context:primary-signature",
             "--verbose=4", str(root / dmg_name))
        mount = root / "mounted"
        mount.mkdir()
        gate("dmg-attach", "/usr/bin/hdiutil", "attach", "-readonly", "-nobrowse", "-mountpoint", str(mount), str(root / dmg_name))
        require(checks[-1]["exitCode"] == 0, "Could not mount DMG for app verification")
        try:
            # A notarized DMG alone says nothing about whether its app is the
            # requested build. Inspect the mounted app as well as the ZIP app.
            dmg_app = mount / "CodeWrench.app"
            inspect_app(dmg_app, version, source)
            gate("dmg-app-codesign", "/usr/bin/codesign", "--verify", "--deep", "--strict", "-R=" + requirement, str(dmg_app))
        finally:
            gate("dmg-detach", "/usr/bin/hdiutil", "detach", str(mount))
    return dict(version=version, sourceCommit=source, teamIdentifier=TEAM, bundleIdentifier=BUNDLE,
                feed=FEED, artifacts=artifacts, checks=checks,
                passed=all(check["exitCode"] == 0 for check in checks))


def verify_mac(args, stage, artifacts):
    if not args.mac_host:
        return verify_on_mac(stage, artifacts, args.version, args.source_commit, args.preflight)
    require(args.mac_artifact_dir and args.mac_artifact_dir.startswith("/"), "--mac-artifact-dir must be an absolute Mac path")
    require(re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.@-]*", args.mac_host), "Invalid SSH host/alias")
    request = dict(directory=args.mac_artifact_dir, artifacts=artifacts,
                   version=args.version, source=args.source_commit, preflight=args.preflight)
    encoded = base64.b64encode(json.dumps(request).encode()).decode("ascii")
    ssh = ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15"]
    if args.ssh_config:
        ssh += ["-F", str(Path(args.ssh_config).resolve())]
    # Send this verifier, not an existing remote receipt or remote script. Only
    # server-side gh has credentials; the Mac receives hashes and source identity.
    ssh += [args.mac_host, shlex.join(["python3", "-I", "-", "--verify-on-mac", encoded])]
    stdout, _ = command(ssh, input=Path(__file__).read_bytes(), timeout=3600)
    evidence = json.loads(stdout)
    require(evidence["artifacts"] == artifacts and evidence["version"] == args.version
            and evidence["sourceCommit"] == args.source_commit and evidence["feed"] == FEED
            and evidence["teamIdentifier"] == TEAM and evidence["bundleIdentifier"] == BUNDLE,
            "Mac verification response mismatch")
    return evidence


def verification_passed(evidence):
    checks = evidence.get("checks", [])
    return (evidence.get("passed") is True and len(checks) == len(CHECKS)
            and {check["check"] for check in checks} == CHECKS
            and all(type(check["exitCode"]) is int and check["exitCode"] == 0 for check in checks))


def gh(*args, output=None):
    stdout, _ = command(["gh", *args], output=output)
    return stdout.decode()


def api(path):
    return json.loads(gh("api", path))


def pages(path):
    return json.loads(gh("api", path, "--paginate", "--slurp"))


def check_target(version, own_release_id=None):
    repository = api(f"repos/{TARGET}")
    require(repository["full_name"] == TARGET and repository["visibility"] == "public"
            and not repository["private"] and not repository["archived"], "Target must be the fixed public Mac repository")
    desired, tag = version_key(version), "v" + version
    releases = [r for page in pages(f"repos/{TARGET}/releases?per_page=100") for r in page]
    for release in releases:
        if release["id"] == own_release_id:
            continue
        require(release["tag_name"] != tag, "Existing release tag cannot be overwritten (including drafts)")
        require(release["tag_name"].startswith("v") and version_key(release["tag_name"][1:]) < desired,
                "Version must increase beyond every existing release, including drafts")
    refs = [ref for page in pages(f"repos/{TARGET}/git/matching-refs/tags/?per_page=100") for ref in page]
    for ref in refs:
        name = ref["ref"].removeprefix("refs/tags/")
        if own_release_id is not None and name == tag:
            continue
        require(name != tag, "Existing Git tag cannot be overwritten")
        require(name.startswith("v") and version_key(name[1:]) < desired, "Version must increase beyond every existing Git tag")


def prepare_assets(stage, version, source, artifacts, evidence):
    tag = "v" + version
    urls = {name: f"https://github.com/{TARGET}/releases/download/{tag}/{name}" for name in artifacts}
    zip_name, dmg_name, *_ = artifact_names(version)
    # Absolute, tag-pinned URLs also keep updater blockmap requests on that tag.
    lines = [f"version: {json.dumps(version)}", "files:"]
    for name in (zip_name, dmg_name):
        lines += [f"  - url: {urls[name]}", f"    sha512: {artifacts[name]['sha512']}",
                  f"    size: {artifacts[name]['size']}"]
    lines += [f"path: {urls[zip_name]}", f"sha512: {artifacts[zip_name]['sha512']}"]
    (stage / METADATA).write_text("\n".join(lines) + "\n")
    receipt = dict(schemaVersion=1, repository=TARGET, tag=tag, version=version,
                   sourceRepository=SOURCE, sourceCommit=source, feed=FEED,
                   artifacts={name: {**value, "url": urls[name]} for name, value in artifacts.items()},
                   verification=evidence)
    (stage / RECEIPT).write_text(json.dumps(receipt, sort_keys=True, indent=2) + "\n")
    names = [*artifact_names(version), METADATA, RECEIPT]
    for name in list(names):
        digest = hashes(stage / name)
        for algorithm in ("sha256", "sha512"):
            # Conventional checksum sidecars use hexadecimal, unlike builder YAML.
            value = digest[algorithm] if algorithm == "sha256" else base64.b64decode(digest[algorithm]).hex()
            sidecar = name + "." + algorithm
            (stage / sidecar).write_text(f"{value}  {name}\n")
            names.append(sidecar)
    return {name: hashes(stage / name) for name in names}


def verify_upload(release, body, expected):
    require(release["draft"] and not release["prerelease"] and release["body"] == body,
            "Draft release provenance/state changed")
    assets = release["assets"]
    require(len(assets) == len(expected) and {a["name"] for a in assets} == set(expected), "Draft assets incomplete or unexpected")
    with tempfile.TemporaryDirectory(prefix="codewrench-mac-download-") as temp:
        for asset in assets:
            name = asset["name"]
            require(asset["size"] == expected[name]["size"], f"Uploaded size mismatch: {name}")
            path = Path(temp) / name
            with path.open("wb") as stream:
                gh("api", f"repos/{TARGET}/releases/assets/{asset['id']}", "-H", "Accept: application/octet-stream", output=stream)
            require(hashes(path) == expected[name], f"Uploaded bytes differ: {name}")
            path.unlink()


def find_created_draft(tag, body):
    # GitHub's list endpoint can lag a successful draft creation. Retry reads
    # only; never create a second release after an ambiguous response.
    for attempt in range(5):
        drafts = [r for page in pages(f"repos/{TARGET}/releases?per_page=100")
                  for r in page if r["tag_name"] == tag]
        if drafts:
            require(len(drafts) == 1 and drafts[0]["draft"] and drafts[0]["body"] == body,
                    "Created draft is ambiguous or changed; inspect GitHub before retrying")
            return drafts[0]["id"]
        if attempt < 4:
            time.sleep(2)
    raise RuntimeError("Created draft is not visible yet; inspect GitHub before retrying")


def publish(stage, version, source, expected):
    tag = "v" + version
    body = (f"CodeWrench {version} for Mac (Apple silicon).\n\n"
            f"Source: {SOURCE}@{source}\nSigning team: {TEAM}\nBundle: {BUNDLE}\n"
            "Apple signature, notarization ticket and Gatekeeper checks passed before publication.\n")
    check_target(version)
    notes = stage / "release-notes.txt"
    notes.write_text(body)
    gh("release", "create", tag, "--repo", TARGET, "--draft", "--latest=false",
       "--title", f"CodeWrench {version} for Mac", "--notes-file", str(notes))
    # The tag lookup API is intended for published releases. Discover the new
    # authenticated draft through the release list, then pin all reads to its ID.
    release_id = find_created_draft(tag, body)
    # No retry/overwrite semantics: an interrupted run leaves an inspectable draft.
    for name in expected:
        gh("release", "upload", tag, str(stage / name), "--repo", TARGET)
    release = api(f"repos/{TARGET}/releases/{release_id}")
    require(release["tag_name"] == tag, "Unexpected draft tag")
    verify_upload(release, body, expected)
    check_target(version, own_release_id=release["id"])
    gh("release", "edit", tag, "--repo", TARGET, "--draft=false", "--latest")
    latest = api(f"repos/{TARGET}/releases/latest")
    require(latest["id"] == release["id"] and not latest["draft"], "Published release is not latest; inspect GitHub before retrying")
    return f"https://github.com/{TARGET}/releases/tag/{tag}"


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter,
        epilog="""Resume once the Mac tunnel and notarization credentials are available:
  1. Notarize/staple the app and DMG, then rebuild the ZIP from the stapled app.
  2. Regenerate builder YAML and both blockmaps against the FINAL ZIP/DMG bytes.
     Keep the matching CodeWrench-<version>-arm64.commit full source SHA marker.
  3. Copy all five artifacts plus builder YAML to the server; .partial files do
     not count. Keep matching originals at an absolute path on the Mac.
  4. Run --preflight to collect native gate failures, or --verify-only for strict
     validation; both are read-only on GitHub. Example (substitute real values):
       python3 scripts/codewrench-mac-publish.py --artifact-dir /srv/mac-build \\
         --version 0.0.45-preview.20261023.92 --source-commit FULL_40_CHAR_SHA \\
         --mac-host my-mac --ssh-config /path/to/ssh-config \\
         --mac-artifact-dir /absolute/mac/build --output-dir /tmp/mac-check --preflight
  5. Only after successful checks, rerun with --publish and a fresh --output-dir.
     All native gates run again. No stored JSON receipt can authorize publication.
No Mac? Omit SSH options only when executing on macOS with local gh auth.
The publisher never staples or rewrites input packages; the build owns that step.
""")
    parser.add_argument("--artifact-dir", type=Path, required=True)
    parser.add_argument("--version", required=True)
    parser.add_argument("--source-commit", required=True, help="Full 40-character source SHA")
    parser.add_argument("--builder-manifest", choices=["latest-mac.yml", "preview-mac.yml"],
                        help="Select when both exist; otherwise auto-detect the single builder YAML")
    parser.add_argument("--mac-host", help="SSH host/alias; omit only when running on macOS")
    parser.add_argument("--ssh-config", help="SSH config file on the publishing server")
    parser.add_argument("--mac-artifact-dir", help="Absolute path to matching artifacts already on the Mac")
    parser.add_argument("--output-dir", type=Path, required=True, help="New directory for feed, receipt and checksum sidecars")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--publish", action="store_true", help="Create verified draft then publish as latest; default is verification only")
    mode.add_argument("--verify-only", action="store_true", help="Strict validation, no GitHub mutations (default)")
    mode.add_argument("--preflight", action="store_true", help="Record unavailable/failed native gates; never publish, exit 1 if incomplete")
    args = parser.parse_args(argv)
    version_key(args.version)
    require(re.fullmatch(r"[0-9a-f]{40}", args.source_commit), "Source must be a full lowercase 40-character commit SHA")
    require(args.mac_host or not (args.ssh_config or args.mac_artifact_dir), "SSH options require --mac-host")
    require(not args.output_dir.exists(), "Output directory already exists; use a fresh path")
    with tempfile.TemporaryDirectory(prefix="codewrench-mac-publish-") as temp:
        stage = Path(temp)
        artifacts = stage_artifacts(args.artifact_dir, stage, args.version, args.source_commit, args.builder_manifest)
        check_target(args.version)
        try:
            evidence = verify_mac(args, stage, artifacts)
        except (RuntimeError, subprocess.TimeoutExpired, OSError, ValueError, KeyError) as error:
            if not args.preflight:
                raise
            evidence = dict(passed=False, checks=[], error=str(error))
        if not args.preflight:
            require(verification_passed(evidence), "Native Apple verification incomplete or failed")
        expected = prepare_assets(stage, args.version, args.source_commit, artifacts, evidence)
        args.output_dir.mkdir(parents=True)
        for name in expected:
            if name not in artifacts:
                shutil.copyfile(stage / name, args.output_dir / name)
        if args.publish:
            print(publish(stage, args.version, args.source_commit, expected))
        elif verification_passed(evidence):
            print("Verified; nothing published. Use --publish with a fresh --output-dir to publish.")
        else:
            print("Preflight incomplete; nothing published. See receipt verification errors and --help resume steps.")
        print(f"Receipt: {args.output_dir.resolve() / RECEIPT}")
        return 0 if verification_passed(evidence) else 1


if __name__ == "__main__":
    try:
        if len(sys.argv) == 3 and sys.argv[1] == "--verify-on-mac":
            request = json.loads(base64.b64decode(sys.argv[2], validate=True))
            print(json.dumps(verify_on_mac(Path(request["directory"]), request["artifacts"],
                                           request["version"], request["source"], request["preflight"])))
        else:
            sys.exit(main())
    except (RuntimeError, subprocess.TimeoutExpired, OSError, ValueError, KeyError, TypeError,
            zipfile.BadZipFile, struct.error) as error:
        print(f"Publish stopped: {error}", file=sys.stderr)
        sys.exit(1)
