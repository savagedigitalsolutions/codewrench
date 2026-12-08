"""Offline publish invariants. No GitHub calls or release mutations."""
import base64
import hashlib
import importlib.util
import io
import json
import os
import tempfile
from pathlib import Path
import unittest
from unittest import mock
from unittest.mock import patch
import zipfile

spec = importlib.util.spec_from_file_location("publish", Path(__file__).with_name("codewrench-windows-publish.py"))
p = importlib.util.module_from_spec(spec)
spec.loader.exec_module(p)


def archive(entries):
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w") as zipped:
        for name, data in entries.items():
            zipped.writestr(name, data)
    return output.getvalue()


class PublishInvariants(unittest.TestCase):
    def test_only_exact_versioned_exe_is_selected(self):
        data = archive({"CodeWrench-1.2.3-x64.exe": b"MZinstaller", "latest.yml": b"ignored"})
        self.assertEqual(p.installer(data, "1.2.3"), b"MZinstaller")
        for entries in (
            {"CodeWrench-1.2.4-x64.exe": b"MZwrong"},
            {"../CodeWrench-1.2.3-x64.exe": b"MZtraversal"},
            {"CodeWrench-1.2.3-x64.exe": b"MZok", "extra.exe": b"MZextra"},
            {"CodeWrench-1.2.3-x64.exe": b"not executable"},
        ):
            with self.subTest(entries=entries), self.assertRaises(RuntimeError):
                p.installer(archive(entries), "1.2.3")

    def test_metadata_describes_exact_public_installer_bytes(self):
        data = b"MZ" + bytes(range(256))
        assets = p.release_assets(data, "1.2.3")
        self.assertEqual(assets, p.release_assets(data, "1.2.3"))
        # Inspect both the current files entry and the legacy path/hash fields.
        fields = {}
        for line in assets[p.UPDATE_METADATA].decode("ascii").splitlines():
            key, value = line.strip().removeprefix("- ").split(":", 1)
            fields.setdefault(key, []).append(value.strip())
        self.assertEqual(json.loads(fields["version"][0]), "1.2.3")
        self.assertEqual(fields["url"], [p.ASSET])
        self.assertEqual(fields["path"], [p.ASSET])
        self.assertEqual(int(fields["size"][0]), len(assets[p.ASSET]))
        self.assertEqual(len(fields["sha512"]), 2)
        for digest in fields["sha512"]:
            self.assertEqual(base64.b64decode(digest, validate=True),
                             hashlib.sha512(assets[p.ASSET]).digest())
        self.assertEqual(assets[p.CHECKSUM].decode(),
                         f"{hashlib.sha256(assets[p.ASSET]).hexdigest()}  {p.ASSET}\n")
        self.assertNotEqual(assets[p.UPDATE_METADATA],
                            p.release_assets(data + b"tampered", "1.2.3")[p.UPDATE_METADATA])

    def test_invalid_or_prerelease_versions_stop_before_github(self):
        for version in ("1.2.3-preview.1", "01.2.3", "1.2.3\npath: evil", "v1.2.3"):
            with self.subTest(version=version), patch.object(p, "api") as api, \
                    self.assertRaises(RuntimeError):
                p.main(["--version", version, "--run-id", "7", "--target-repo", p.TARGET])
            api.assert_not_called()

    def test_run_provenance_and_success_are_required(self):
        run = dict(repository={"full_name": p.SOURCE}, head_repository={"full_name": p.SOURCE},
                   workflow_id=5, path=".github/workflows/" + p.WORKFLOW,
                   event="workflow_dispatch", head_sha="a" * 40, status="completed", conclusion="success")
        p.validate_run(run, 5, "a" * 40)
        for change in (
            {"repository": {"full_name": p.TARGET}}, {"head_repository": {"full_name": "someone/fork"}},
            {"workflow_id": 6}, {"path": ".github/workflows/other.yml"}, {"event": "pull_request"},
            {"head_sha": "b" * 40}, {"status": "in_progress"}, {"conclusion": "failure"},
        ):
            with self.subTest(change=change), self.assertRaises(RuntimeError):
                p.validate_run({**run, **change}, 5, "a" * 40)

    def test_conflicting_or_incomplete_public_release_is_never_overwritten(self):
        expected = {p.ASSET: b"MZexpected", p.CHECKSUM: b"checksum"}
        release = dict(body="provenance", prerelease=False, draft=True,
                       assets=[{"name": p.ASSET, "id": 1}])
        with patch.object(p, "gh", return_value=expected[p.ASSET]):
            self.assertEqual(p.check_release(release, "provenance", expected), {p.ASSET})
            for change in ({"body": "other"}, {"draft": False},
                           {"assets": [{"name": "source.zip", "id": 2}]},
                           {"assets": release["assets"] * 2}):
                with self.subTest(change=change), self.assertRaises(RuntimeError):
                    p.check_release({**release, **change}, "provenance", expected)
        with patch.object(p, "gh", return_value=b"different"), self.assertRaises(RuntimeError):
            p.check_release(release, "provenance", expected)

    def test_nonpublic_target_stops_before_dispatch_or_upload(self):
        with patch.object(p, "api", return_value=dict(full_name=p.TARGET, visibility="private", private=True)), \
                patch.object(p, "gh") as command, self.assertRaises(RuntimeError):
            p.main(["--version", "1.2.3", "--ref", "main", "--target-repo", p.TARGET])
        command.assert_not_called()

    def test_dispatch_discovery_timeout_does_not_redispatch(self):
        def api(path, *args):
            if path == f"repos/{p.TARGET}":
                return dict(full_name=p.TARGET, visibility="public", private=False, archived=False)
            if "/workflows/" in path:
                return dict(id=5, path=".github/workflows/" + p.WORKFLOW)
            if "/commits/" in path:
                return {"sha": "a" * 40}
            self.fail(path)
        with patch.object(p, "api", side_effect=api), \
                patch.object(p, "pages", return_value=[{"workflow_runs": []}]), \
                patch.object(p, "gh") as command, \
                patch.object(p.time, "monotonic", side_effect=[0, 2]), \
                patch("sys.stdout", new_callable=io.StringIO):
            with self.assertRaisesRegex(RuntimeError, "Timed out finding dispatch"):
                p.main(["--version", "1.2.3", "--ref", "main", "--timeout", "1",
                        "--target-repo", p.TARGET])
            command.assert_called_once_with("workflow", "run", p.WORKFLOW, "--repo", p.SOURCE,
                                            "--ref", "main", "-f", "build_version=1.2.3")

    def test_completed_run_publish_and_identical_retry(self):
        exe = b"MZinstaller"
        zipped = archive({"CodeWrench-1.2.3-x64.exe": exe,
                          "latest.yml": b"path: https://private.example/source.zip\nsha512: wrong",
                          "source.zip": b"private source", "../secret.txt": b"secret",
                          "CodeWrench-1.2.3-x64.exe.blockmap": b"untrusted"})
        run = dict(repository={"full_name": p.SOURCE}, head_repository={"full_name": p.SOURCE},
                   workflow_id=5, path=".github/workflows/" + p.WORKFLOW, event="workflow_dispatch",
                   head_sha="a" * 40, status="completed", conclusion="success")
        artifact = dict(id=9, name="CodeWrench-windows-x64-1.2.3", expired=False,
                        workflow_run={"id": 7, "head_sha": "a" * 40},
                        digest="sha256:" + hashlib.sha256(zipped).hexdigest())
        releases, uploaded, mutations = [], {}, []

        def api(path, *args):
            if args:
                mutations.append((path, args))
                if "POST" in args:
                    releases.append(dict(id=11, tag_name="v1.2.3", draft=True, prerelease=False,
                                         body=next(a[5:] for a in args if a.startswith("body=")), assets=[]))
                else:
                    self.assertEqual({value[0] for value in uploaded.values()}, {p.ASSET, p.CHECKSUM, p.UPDATE_METADATA})
                    releases[0]["draft"] = False
                return releases[0]
            if path == f"repos/{p.TARGET}":
                return dict(full_name=p.TARGET, visibility="public", private=False, archived=False)
            if path.endswith("/workflows/" + p.WORKFLOW):
                return dict(id=5, path=".github/workflows/" + p.WORKFLOW)
            if path.endswith("/runs/7"):
                return run
            if path.endswith("/releases/11"):
                return releases[0]
            self.fail(path)

        def pages(path):
            return [{"artifacts": [artifact]}] if "/artifacts?" in path else [releases]

        def gh(*args, binary=False, timeout=300):
            if args[0] == "api" and args[1].endswith("/zip"):
                # The installer is large: downloading and uploading it get the long limit.
                self.assertEqual(timeout, p.UPLOAD_TIMEOUT)
                return zipped
            if args[0] == "api":
                return uploaded[int(args[1].split("/")[-1])][1]
            self.assertEqual(args[:3], ("release", "upload", "v1.2.3"))
            self.assertNotIn("--clobber", args)
            self.assertEqual(timeout, p.UPLOAD_TIMEOUT)
            file = Path(args[3])
            asset_id = len(uploaded) + 1
            uploaded[asset_id] = (file.name, file.read_bytes())
            releases[0]["assets"].append({"id": asset_id, "name": file.name})
            return ""

        with patch.object(p, "api", side_effect=api), patch.object(p, "pages", side_effect=pages), \
                patch.object(p, "gh", side_effect=gh), patch("sys.stdout", new_callable=io.StringIO):
            argv = ["--version", "1.2.3", "--run-id", "7", "--target-repo", p.TARGET]
            artifact["expired"] = True
            with self.assertRaises(RuntimeError):
                p.main(argv)
            self.assertEqual(mutations, [])
            artifact["expired"] = False
            original_digest = artifact["digest"]
            artifact["digest"] = "sha256:" + "0" * 64
            with self.assertRaisesRegex(RuntimeError, "Artifact digest mismatch"):
                p.main(argv)
            self.assertEqual(mutations, [])
            self.assertEqual(uploaded, {})
            artifact["digest"] = original_digest
            p.main(argv)
            self.assertFalse(releases[0]["draft"])
            count = len(mutations)
            p.main(argv)
            self.assertEqual(len(mutations), count)
            self.assertEqual(len(uploaded), 3)
            self.assertEqual(dict(uploaded.values()), p.release_assets(exe, "1.2.3"))
            # A changed installer, checksum, or feed must stop before any mutation.
            for asset_id, original in list(uploaded.items()):
                uploaded[asset_id] = (original[0], original[1] + b"tampered")
                with self.subTest(asset=original[0]), self.assertRaisesRegex(RuntimeError, "differs"):
                    p.main(argv)
                self.assertEqual(len(mutations), count)
                uploaded[asset_id] = original
            # Legacy public releases (.46/.47) have only the EXE and SHA256.
            releases[0]["assets"] = [a for a in releases[0]["assets"]
                                     if a["name"] != p.UPDATE_METADATA]
            with self.assertRaisesRegex(RuntimeError, "Published release is incomplete"):
                p.main(argv)
            self.assertEqual(len(mutations), count)
            self.assertEqual(len(uploaded), 3)



class GhBinaryTest(unittest.TestCase):
    def test_prefers_env_then_own_install(self):
        with mock.patch.dict(os.environ, {"GH": "/opt/gh"}):
            self.assertEqual(p.gh_binary(), "/opt/gh")
        with tempfile.TemporaryDirectory() as home:
            own = Path(home) / ".local" / "bin" / "gh"
            own.parent.mkdir(parents=True)
            own.write_text("")
            with mock.patch.dict(os.environ, {}, clear=False), mock.patch.object(Path, "home", return_value=Path(home)):
                os.environ.pop("GH", None)
                self.assertEqual(p.gh_binary(), str(own))

if __name__ == "__main__":
    unittest.main()
