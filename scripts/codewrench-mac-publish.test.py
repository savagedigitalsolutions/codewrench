"""Offline release invariants. All Apple, SSH and GitHub boundaries are mocked."""
import argparse
import base64
import copy
import gzip
import hashlib
import importlib.util
import io
import json
from pathlib import Path
import plistlib
import struct
import tempfile
import unittest
from unittest.mock import patch
import zipfile

spec = importlib.util.spec_from_file_location("mac_publish", Path(__file__).with_name("codewrench-mac-publish.py"))
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)
VERSION = "0.0.45-preview.20261023.92"
SOURCE = "adface6754ab" + "1" * 28


def asar(package):
    payload = json.dumps(package).encode()
    header = json.dumps({"files": {"package.json": {"size": len(payload), "offset": "0"}}}).encode()
    return struct.pack("<4I", 4, len(header) + 8, len(header) + 4, len(header)) + header + payload


def app_files(version=VERSION, source=SOURCE, feed=None, package=None, bundle=p.BUNDLE):
    return {
        "CodeWrench.app/Contents/Info.plist": plistlib.dumps(dict(CFBundleIdentifier=bundle, CFBundleShortVersionString=version)),
        "CodeWrench.app/Contents/Resources/app.asar": asar(package or dict(version=version, buildVersion=version, t3codeCommitHash=source[:12])),
        "CodeWrench.app/Contents/Resources/app-update.yml": (feed or f"provider: generic\nurl: {p.FEED}\nchannel: latest\nupdaterCacheDirName: t3code-updater\n").encode(),
    }


def blockmap(data):
    chunks = [data[i:i + 32768] for i in range(0, len(data), 32768)]
    document = dict(version="2", files=[dict(name="file", offset=0, sizes=list(map(len, chunks)),
                    checksums=[base64.b64encode(hashlib.blake2b(c, digest_size=18).digest()).decode() for c in chunks])])
    return gzip.compress(json.dumps(document).encode(), mtime=0)


class Fixture(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.inputs = self.root / "inputs"
        self.inputs.mkdir()
        self.names = p.artifact_names(VERSION)
        with zipfile.ZipFile(self.inputs / self.names[0], "w") as archive:
            for name, content in app_files().items():
                archive.writestr(name, content)
        (self.inputs / self.names[1]).write_bytes(b"DMG content" * 9000)
        for name in self.names[:2]:
            (self.inputs / (name + ".blockmap")).write_bytes(blockmap((self.inputs / name).read_bytes()))
        self.marker = self.inputs / f"CodeWrench-{VERSION}-arm64.commit"
        self.marker.write_text(SOURCE + "\n")
        self.manifest = self.inputs / "latest-mac.yml"
        self.write_manifest()
        self.argv = ["--artifact-dir", str(self.inputs), "--version", VERSION, "--source-commit", SOURCE,
                     "--output-dir", str(self.root / "output")]
        self.native_calls = []

    def write_manifest(self):
        records = {name: p.hashes(self.inputs / name) for name in self.names[:2]}
        lines = [f"version: {VERSION}", "files:"]
        for name, digest in records.items():
            lines += [f"  - url: {name}", f"    sha512: {digest['sha512']}", f"    size: {digest['size']}"]
        lines += [f"path: {self.names[0]}", f"sha512: {records[self.names[0]]['sha512']}", "releaseDate: '2026-10-23T00:00:00.000Z'"]
        self.manifest.write_text("\n".join(lines) + "\n")

    def stage(self):
        directory = Path(tempfile.mkdtemp(dir=self.root))
        artifacts = p.stage_artifacts(self.inputs, directory, VERSION, SOURCE)
        return directory, artifacts

    def native(self, argv, **kwargs):
        self.native_calls.append(argv)
        if argv[0] == "/usr/bin/ditto":
            with zipfile.ZipFile(argv[3]) as archive:
                archive.extractall(argv[4])
        if argv[:2] == ["/usr/bin/codesign", "-dv"]:
            return b"", f"Identifier={p.BUNDLE}\nTeamIdentifier={p.TEAM}\nAuthority=Developer ID Application: Example ({p.TEAM})\n".encode()
        if argv[:2] == ["/usr/bin/hdiutil", "attach"]:
            destination = Path(argv[argv.index("-mountpoint") + 1])
            for name, content in app_files().items():
                path = destination / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(content)
        return b"accepted", b""


class ArtifactTests(Fixture):
    def test_builder_and_blockmap_hashes_cover_frozen_bytes(self):
        stage, artifacts = self.stage()
        self.assertEqual(set(artifacts), set(self.names))
        for name in self.names:
            self.assertEqual(artifacts[name], p.hashes(self.inputs / name))
        (self.inputs / self.names[0]).write_bytes(b"changed after staging")
        self.assertEqual(artifacts[self.names[0]], p.hashes(stage / self.names[0]))

    def test_preview_yaml_is_supported_and_ambiguity_requires_selection(self):
        self.manifest.rename(self.inputs / "preview-mac.yml")
        self.stage()
        self.write_manifest()
        with self.assertRaisesRegex(RuntimeError, "select with"):
            self.stage()
        directory = self.root / "selected"
        directory.mkdir()
        p.stage_artifacts(self.inputs, directory, VERSION, SOURCE, "latest-mac.yml")

    def test_builder_version_source_size_sha_and_paths_fail_closed(self):
        original = self.manifest.read_text()
        mutations = [original.replace(VERSION, VERSION + "0"), original.replace("size: ", "size: 9", 1),
                     original.replace("sha512: ", "sha512: x", 1), original.replace("  - url: CodeWrench", "  - url: ../CodeWrench", 1),
                     original + "version: " + VERSION + "\n", original.replace("files:", "files: &alias"),
                     original.replace("    size:", "    url: duplicate\n    size:", 1)]
        for content in mutations:
            with self.subTest(content=content):
                self.manifest.write_text(content)
                with self.assertRaises(RuntimeError):
                    self.stage()
        self.manifest.write_text(original)
        self.marker.write_text(SOURCE[:12])
        with self.assertRaisesRegex(RuntimeError, "commit mismatch"):
            self.stage()

    def test_changed_package_fails_builder_and_refreshed_yaml_still_rejects_stale_map(self):
        for name in self.names[:2]:
            with self.subTest(name=name):
                path = self.inputs / name
                original = path.read_bytes()
                path.write_bytes(b"X" + original[1:])
                with self.assertRaisesRegex(RuntimeError, "SHA512/size mismatch"):
                    self.stage()
                self.write_manifest()
                with self.assertRaisesRegex(RuntimeError, "Stale or corrupt blockmap"):
                    self.stage()
                path.write_bytes(original)
                self.write_manifest()

    def test_blockmap_requires_full_coverage_correct_chunks_and_gzip(self):
        package = self.inputs / self.names[1]
        path = self.inputs / self.names[3]
        original = json.loads(gzip.decompress(path.read_bytes()))
        corruptions = []
        for field, value in [("offset", 1), ("sizes", [True]), ("checksums", []), ("name", "different")]:
            changed = copy.deepcopy(original)
            changed["files"][0][field] = value
            corruptions.append(changed)
        changed = copy.deepcopy(original)
        changed["files"][0]["sizes"].pop()
        changed["files"][0]["checksums"].pop()
        corruptions.append(changed)
        for data in corruptions:
            path.write_bytes(gzip.compress(json.dumps(data).encode()))
            with self.subTest(data=data), self.assertRaises(RuntimeError):
                p.validate_blockmap(package, path)
        path.write_bytes(b"not gzip")
        with self.assertRaises(OSError):
            p.validate_blockmap(package, path)

    def test_missing_partial_artifacts_and_symlinks_are_rejected(self):
        path = self.inputs / self.names[0]
        path.rename(path.with_suffix(".zip.partial"))
        with self.assertRaisesRegex(RuntimeError, "regular artifact"):
            self.stage()
        path.symlink_to(path.with_suffix(".zip.partial"))
        with self.assertRaisesRegex(RuntimeError, "regular artifact"):
            self.stage()

    def test_semver_order_and_invalid_inputs(self):
        for earlier, later in [(VERSION, "0.0.45-preview.20261023.93"), (VERSION, "0.0.45"), ("0.0.9", "0.0.10")]:
            self.assertLess(p.version_key(earlier), p.version_key(later))
        for bad in ["v1.2.3", "1.2.3+meta", "01.2.3", "1.2.3-beta.1", "1.2.3\n", "1.2.3-preview.20261023.09"]:
            with self.subTest(bad=bad), self.assertRaises(RuntimeError):
                p.version_key(bad)
        with patch.object(p, "gh") as gh, self.assertRaisesRegex(RuntimeError, "full lowercase"):
            p.main([*self.argv[:-2], "--output-dir", str(self.root / "out"), "--source-commit", SOURCE[:12]])
        gh.assert_not_called()


class NativeTests(Fixture):
    def test_extracted_app_all_native_gates_are_required(self):
        stage, artifacts = self.stage()
        with patch.object(p.sys, "platform", "darwin"), patch.object(p, "command", side_effect=self.native):
            result = p.verify_on_mac(stage, artifacts, VERSION, SOURCE)
        self.assertTrue(p.verification_passed(result))
        self.assertEqual({item["check"] for item in result["checks"]}, p.CHECKS)
        codesign = next(argv for argv in self.native_calls if "--verify" in argv)
        self.assertIn("--strict", codesign)
        self.assertIn("--deep", codesign)
        self.assertIn(p.TEAM, " ".join(codesign))
        self.assertEqual(len([c for c in self.native_calls if "validate" in c]), 2)
        self.assertEqual(len([c for c in self.native_calls if "--assess" in c]), 2)

    def test_every_native_command_failure_stops_strict_validation(self):
        for index in range(len(p.CHECKS)):
            stage, artifacts = self.stage()
            count = 0
            def fail_one(argv, **kwargs):
                nonlocal count
                current, count = count, count + 1
                if current == index:
                    raise RuntimeError("Apple gate failed")
                return self.native(argv, **kwargs)
            with self.subTest(index=index), patch.object(p.sys, "platform", "darwin"), \
                    patch.object(p, "command", side_effect=fail_one), self.assertRaisesRegex(RuntimeError, "Apple gate failed"):
                p.verify_on_mac(stage, artifacts, VERSION, SOURCE)

    def test_preflight_records_all_missing_notary_gates_without_passing(self):
        stage, artifacts = self.stage()
        def not_notarized(argv, **kwargs):
            if "validate" in argv or "--assess" in argv:
                raise RuntimeError("Not notarized")
            return self.native(argv, **kwargs)
        with patch.object(p.sys, "platform", "darwin"), patch.object(p, "command", side_effect=not_notarized):
            evidence = p.verify_on_mac(stage, artifacts, VERSION, SOURCE, preflight=True)
        self.assertFalse(p.verification_passed(evidence))
        self.assertEqual(len([c for c in evidence["checks"] if "error" in c]), 4)
        self.assertFalse(p.verification_passed({"passed": True, "checks": []}))

    def test_remote_hashes_must_match_before_any_apple_command(self):
        stage, artifacts = self.stage()
        (stage / self.names[1]).write_bytes(b"other Mac build")
        with patch.object(p.sys, "platform", "darwin"), patch.object(p, "command") as command, \
                self.assertRaisesRegex(RuntimeError, "Mac artifact hash mismatch"):
            p.verify_on_mac(stage, artifacts, VERSION, SOURCE)
        command.assert_not_called()

    def test_stale_dmg_app_is_rejected_and_volume_always_detached(self):
        stage, artifacts = self.stage()
        def stale_dmg(argv, **kwargs):
            result = self.native(argv, **kwargs)
            if argv[:2] == ["/usr/bin/hdiutil", "attach"]:
                self.assertIn("-readonly", argv)
                self.assertIn("-nobrowse", argv)
                mount = Path(argv[argv.index("-mountpoint") + 1])
                (mount / "CodeWrench.app/Contents/Resources/app.asar").write_bytes(asar(dict(
                    version=VERSION, buildVersion=VERSION, t3codeCommitHash="b" * 12)))
            return result
        with patch.object(p.sys, "platform", "darwin"), patch.object(p, "command", side_effect=stale_dmg), \
                self.assertRaisesRegex(RuntimeError, "source commit prefix"):
            p.verify_on_mac(stage, artifacts, VERSION, SOURCE)
        self.assertEqual(self.native_calls[-1][:2], ["/usr/bin/hdiutil", "detach"])

    def test_app_source_bundle_version_and_exact_generic_feed(self):
        for changes in [dict(source="b" * 40), dict(bundle="other.bundle"), dict(version="1.2.3"),
                        dict(feed=f"provider: github\nurl: {p.FEED}\nchannel: latest\n"),
                        dict(feed=f"provider: generic\nurl: {p.FEED.rstrip('/')}\nchannel: latest\n"),
                        dict(feed=f"provider: generic\nurl: {p.FEED}\nchannel: latest\nurl: https://other\n"),
                        dict(package=dict(version=VERSION, buildVersion=VERSION, t3codeCommitHash="b" * 12))]:
            app = Path(tempfile.mkdtemp(dir=self.root))
            for name, data in app_files(**changes).items():
                path = app / name
                path.parent.mkdir(parents=True, exist_ok=True)
                path.write_bytes(data)
            with self.subTest(changes=changes), self.assertRaises(RuntimeError):
                p.inspect_app(app / "CodeWrench.app", VERSION, SOURCE)

    def test_wrong_signing_identity_is_rejected_even_when_codesign_exits_zero(self):
        stage, artifacts = self.stage()
        def wrong_team(argv, **kwargs):
            stdout, stderr = self.native(argv, **kwargs)
            return stdout, stderr.replace(p.TEAM.encode(), b"WRONGTEAM00")
        with patch.object(p.sys, "platform", "darwin"), patch.object(p, "command", side_effect=wrong_team), \
                self.assertRaisesRegex(RuntimeError, "signing team"):
            p.verify_on_mac(stage, artifacts, VERSION, SOURCE)

    def test_zip_traversal_is_rejected_before_extraction(self):
        for name in ["../outside", "/absolute", "Other.app/Contents/Info.plist"]:
            path = self.root / "bad.zip"
            with zipfile.ZipFile(path, "w") as archive:
                archive.writestr(name, "bad")
            with self.subTest(name=name), self.assertRaisesRegex(RuntimeError, "ZIP path"):
                p.validate_zip_paths(path)

    def test_ssh_runs_supplied_verifier_with_no_gh_credentials_in_payload(self):
        stage, artifacts = self.stage()
        args = argparse.Namespace(mac_host="test-mac", ssh_config=str(self.root / "ssh config"),
                                  mac_artifact_dir="/Mac Builds/it's here", version=VERSION,
                                  source_commit=SOURCE, preflight=False)
        evidence = dict(artifacts=artifacts, version=VERSION, sourceCommit=SOURCE,
                        feed=p.FEED, teamIdentifier=p.TEAM, bundleIdentifier=p.BUNDLE)
        with patch.object(p, "command", return_value=(json.dumps(evidence).encode(), b"")) as command:
            p.verify_mac(args, stage, artifacts)
        argv = command.call_args.args[0]
        self.assertEqual(argv[0], "ssh")
        self.assertIn("BatchMode=yes", argv)
        self.assertIn(str(self.root / "ssh config"), argv)
        self.assertEqual(command.call_args.kwargs["input"], Path(p.__file__).read_bytes())
        encoded = argv[-1].split()[-1]
        request = json.loads(base64.b64decode(encoded))
        self.assertEqual(request["directory"], args.mac_artifact_dir)
        self.assertEqual(set(request), {"directory", "artifacts", "version", "source", "preflight"})


class FakeGitHub:
    def __init__(self, case, tamper=False, newer=False):
        self.case, self.tamper, self.newer = case, tamper, newer
        self.releases, self.refs, self.uploaded, self.events = [], [], {}, []
        self.repository = dict(full_name=p.TARGET, visibility="public", private=False, archived=False)

    def api(self, path):
        self.case.assertTrue(path.startswith(f"repos/{p.TARGET}"), path)
        if path == f"repos/{p.TARGET}":
            return self.repository
        if path.endswith("/releases/1") or path.endswith("/releases/latest"):
            return self.releases[0]
        raise AssertionError(path)

    def pages(self, path):
        self.case.assertTrue(path.startswith(f"repos/{p.TARGET}/"), path)
        if "/releases?" in path:
            releases = self.releases[:]
            if self.newer and self.uploaded:
                releases.append(dict(id=99, tag_name="v9.0.0"))
            return [releases]
        return [self.refs]

    def gh(self, *argv, output=None):
        self.events.append(argv)
        if argv[0] == "api":
            self.case.assertTrue(argv[1].startswith(f"repos/{p.TARGET}/releases/assets/"))
            name = list(self.uploaded)[int(argv[1].split("/")[-1]) - 1]
            output.write(self.uploaded[name] + (b"corrupt" if self.tamper else b""))
            return ""
        self.case.assertEqual(argv[argv.index("--repo") + 1], p.TARGET)
        self.case.assertNotIn("--clobber", argv)
        if argv[1] == "create":
            self.case.assertIn("--draft", argv)
            body = Path(argv[argv.index("--notes-file") + 1]).read_text()
            self.releases.append(dict(id=1, tag_name=argv[2], draft=True, prerelease=False, body=body, assets=[]))
        elif argv[1] == "upload":
            path = Path(argv[3])
            self.uploaded[path.name] = path.read_bytes()
            self.releases[0]["assets"].append(dict(name=path.name, size=path.stat().st_size, id=len(self.uploaded)))
        elif argv[1] == "edit":
            self.case.assertIn("--latest", argv)
            self.case.assertIn("--draft=false", argv)
            downloads = [c for c in self.events if c[0] == "api"]
            self.case.assertEqual(len(downloads), len(self.uploaded))
            self.releases[0]["draft"] = False
        else:
            raise AssertionError(argv)
        return ""


class PublishTests(Fixture):
    def run_main(self, github, mode="--publish"):
        with patch.object(p, "api", side_effect=github.api), patch.object(p, "pages", side_effect=github.pages), \
                patch.object(p, "gh", side_effect=github.gh), patch.object(p.sys, "platform", "darwin"), \
                patch.object(p, "command", side_effect=self.native), patch("sys.stdout", new_callable=io.StringIO):
            return p.main([*self.argv, mode])

    def test_draft_visibility_retries_only_reads(self):
        draft = dict(id=42, tag_name="v1.0.0", draft=True, body="notes")
        with patch.object(p, "pages", side_effect=[[[]], [[]], [[draft]]]) as pages, \
                patch.object(p.time, "sleep") as sleep:
            self.assertEqual(p.find_created_draft("v1.0.0", "notes"), 42)
            self.assertEqual(pages.call_count, 3)
            self.assertEqual(sleep.call_count, 2)
        with patch.object(p, "pages", return_value=[[]]), patch.object(p.time, "sleep"):
            with self.assertRaisesRegex(RuntimeError, "not visible"):
                p.find_created_draft("v1.0.0", "notes")

    def test_complete_draft_download_verification_then_latest(self):
        github = FakeGitHub(self)
        self.assertEqual(self.run_main(github), 0)
        self.assertFalse(github.releases[0]["draft"])
        uploaded = github.uploaded
        self.assertEqual(len(uploaded), 18)
        manifest = p.builder_manifest(self.root / "output" / p.METADATA)
        self.assertEqual(manifest["version"], VERSION)
        for record in manifest["files"]:
            self.assertTrue(record["url"].startswith(f"https://github.com/{p.TARGET}/releases/download/v{VERSION}/"))
            content = uploaded[record["url"].split("/")[-1]]
            self.assertEqual(int(record["size"]), len(content))
            self.assertEqual(record["sha512"], base64.b64encode(hashlib.sha512(content).digest()).decode())
        receipt = json.loads(uploaded[p.RECEIPT])
        self.assertEqual(receipt["sourceCommit"], SOURCE)
        self.assertTrue(p.verification_passed(receipt["verification"]))
        for name in [*self.names, p.METADATA, p.RECEIPT]:
            for algorithm in ["sha256", "sha512"]:
                self.assertEqual(uploaded[name + "." + algorithm].decode(),
                                 f"{hashlib.new(algorithm, uploaded[name]).hexdigest()}  {name}\n")

    def test_verify_only_never_mutates(self):
        github = FakeGitHub(self)
        self.assertEqual(self.run_main(github, "--verify-only"), 0)
        self.assertEqual(github.events, [])
        self.assertTrue((self.root / "output" / p.RECEIPT).is_file())

    def test_corrupt_uploaded_bytes_leave_draft_and_never_promote(self):
        github = FakeGitHub(self, tamper=True)
        with self.assertRaisesRegex(RuntimeError, "Uploaded bytes differ"):
            self.run_main(github)
        self.assertTrue(github.releases[0]["draft"])
        self.assertFalse(any(c[:2] == ("release", "edit") for c in github.events))

    def test_concurrent_newer_release_prevents_latest_rollback(self):
        github = FakeGitHub(self, newer=True)
        with self.assertRaisesRegex(RuntimeError, "Version must increase"):
            self.run_main(github)
        self.assertTrue(github.releases[0]["draft"])

    def test_existing_draft_tag_and_nonincreasing_version_are_never_modified(self):
        for release_tag in ["v" + VERSION, "v9.0.0", "v0.0.45"]:
            for tags_only in [False, True]:
                github = FakeGitHub(self)
                if tags_only:
                    github.refs = [dict(ref="refs/tags/" + release_tag)]
                else:
                    github.releases = [dict(id=2, tag_name=release_tag, draft=True)]
                with self.subTest(tag=release_tag, tags_only=tags_only), self.assertRaises(RuntimeError):
                    self.run_main(github)
                self.assertEqual(github.events, [])

    def test_wrong_or_private_repository_cannot_mutate(self):
        for changes in [dict(full_name="support318/codewrench-downloads"), dict(private=True),
                        dict(visibility="private"), dict(archived=True)]:
            github = FakeGitHub(self)
            github.repository.update(changes)
            with self.subTest(changes=changes), self.assertRaisesRegex(RuntimeError, "fixed public Mac"):
                self.run_main(github)
            self.assertEqual(github.events, [])

    def test_native_failure_and_claimed_json_success_cannot_publish(self):
        for result in [RuntimeError("No notarization"), dict(passed=True, checks=[])]:
            github = FakeGitHub(self)
            kwargs = {"side_effect": result} if isinstance(result, Exception) else {"return_value": result}
            with patch.object(p, "verify_mac", **kwargs), self.assertRaises(RuntimeError):
                self.run_main(github)
            self.assertEqual(github.events, [])

    def test_preflight_tunnel_failure_creates_report_without_publishing(self):
        github = FakeGitHub(self)
        with patch.object(p, "verify_mac", side_effect=RuntimeError("SSH banner timed out")):
            self.assertEqual(self.run_main(github, "--preflight"), 1)
        receipt = json.loads((self.root / "output" / p.RECEIPT).read_text())
        self.assertFalse(receipt["verification"]["passed"])
        self.assertIn("banner timed out", receipt["verification"]["error"])
        self.assertEqual(github.events, [])

    def test_preflight_and_publish_are_mutually_exclusive(self):
        with patch("sys.stderr", new_callable=io.StringIO), self.assertRaises(SystemExit):
            p.main([*self.argv, "--preflight", "--publish"])


if __name__ == "__main__":
    unittest.main()
