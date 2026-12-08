"""Offline checks for the per-release Mac step. No GitHub calls, builds or release mutations."""
import copy
import importlib.util
import io
from pathlib import Path
import unittest
from unittest.mock import patch
import zipfile

spec = importlib.util.spec_from_file_location("mac_release", Path(__file__).with_name("codewrench-mac-release.py"))
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)

COMMIT = "08df810cd28d" + "1" * 28
NEWER = "adc377c28002" + "2" * 28
VERSION = "0.0.45-preview.20261110.120"


def release(tag, commit, draft=False):
    return {"tag_name": tag, "draft": draft,
            "body": f"CodeWrench x for Mac (Apple silicon).\n\nSource: {r.SOURCE}@{commit}\nSigning team: T\n"}


RELEASES = [release("v0.0.45-preview.20261104.119", COMMIT),
            release("v0.0.45-preview.20261030.116", "0" * 40)]


def runner(name, status="online", labels=("self-hosted", "macOS", "codewrench-mac")):
    return {"name": name, "status": status, "labels": [{"name": label} for label in labels]}


OURS = [runner("build-host-ci-1", labels=("self-hosted", "Linux", "X64", "workbench-ci")),
        runner("mac-box")]


def runners_page(runners=OURS):
    if isinstance(runners, Exception):
        raise runners
    return [{"total_count": len(runners), "runners": runners}]


ARTIFACTS = {name: {"size": 1, "sha256": "a", "sha512": "b"} for name in r.mac.artifact_names(VERSION)}


def evidence(**overrides):
    value = dict(version=VERSION, sourceCommit=NEWER, teamIdentifier=r.mac.TEAM,
                 bundleIdentifier=r.mac.BUNDLE, feed=r.mac.FEED, artifacts=copy.deepcopy(ARTIFACTS),
                 checks=[dict(check=name, exitCode=0) for name in sorted(r.mac.CHECKS)], passed=True)
    value.update(overrides)
    return value


def receipt(**overrides):
    value = dict(version=VERSION, sourceCommit=NEWER, sourceRepository=r.SOURCE, feed=r.mac.FEED,
                 verification=evidence())
    value.update(overrides)
    return value


def archive(names):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w") as zipped:
        for name in names:
            zipped.writestr(name, b"x")
    return buffer.getvalue()


class MacRelease(unittest.TestCase):
    def test_a_published_commit_is_not_built_again(self):
        self.assertEqual(r.published_for(RELEASES, COMMIT), "v0.0.45-preview.20261104.119")
        self.assertIsNone(r.published_for(RELEASES, NEWER))
        self.assertIsNone(r.published_for([release("v0.0.45-preview.20261110.120", NEWER, draft=True)], NEWER))
        self.assertIsNone(r.published_for(RELEASES, COMMIT[:12]))

    def test_numbering_goes_up_and_is_dated_today(self):
        self.assertEqual(r.next_version(RELEASES, "20261110"), VERSION)
        # Drafts count, so a failed run's number is not reused.
        drafted = RELEASES + [release("v" + VERSION, NEWER, draft=True)]
        self.assertEqual(r.next_version(drafted, "20261110"), "0.0.45-preview.20261110.121")
        # A clock behind the newest tag never makes an older version.
        self.assertEqual(r.next_version(RELEASES, "20261101"), "0.0.45-preview.20261104.120")
        # Every result sorts above every existing tag.
        newest = max(r.mac.version_key(x["tag_name"][1:]) for x in drafted)
        self.assertGreater(r.mac.version_key(r.next_version(drafted, "20261110")), newest)
        with self.assertRaises(RuntimeError):
            r.next_version([], "20261110")
        with self.assertRaises(RuntimeError):
            r.next_version(RELEASES + [release("v0.0.46", NEWER)], "20261110")

    def test_tag_pins_the_exact_commit(self):
        self.assertEqual(r.release_tag(NEWER), "codewrench-mac-adc377c28002")

    def test_artifact_must_hold_exactly_the_expected_files(self):
        names = sorted(r.expected_names(VERSION))
        self.assertEqual(set(r.artifact_files(archive(names), VERSION)), set(names))
        with self.assertRaises(RuntimeError):
            r.artifact_files(archive(names[1:]), VERSION)
        with self.assertRaises(RuntimeError):
            r.artifact_files(archive(names + ["extra.sh"]), VERSION)
        with self.assertRaises(RuntimeError):
            r.artifact_files(archive(["sub/" + names[0], *names[1:]]), VERSION)

    def test_receipt_counts_only_for_the_bytes_it_names(self):
        self.assertTrue(r.check_receipt(receipt(), VERSION, NEWER, ARTIFACTS)["passed"])
        other = copy.deepcopy(ARTIFACTS)
        other[r.mac.artifact_names(VERSION)[0]]["sha512"] = "c"
        bad = [
            (receipt(), VERSION, NEWER, other),
            (receipt(sourceCommit=COMMIT), VERSION, NEWER, ARTIFACTS),
            (receipt(feed="https://example.invalid/"), VERSION, NEWER, ARTIFACTS),
            (receipt(verification=evidence(passed=False)), VERSION, NEWER, ARTIFACTS),
            (receipt(verification=evidence(checks=[dict(check="extract-zip", exitCode=0)])), VERSION, NEWER, ARTIFACTS),
            (receipt(verification=evidence(teamIdentifier="AAAAAAAAAA")), VERSION, NEWER, ARTIFACTS),
        ]
        for args in bad:
            with self.assertRaises(RuntimeError):
                r.check_receipt(*args)

    def test_runs_from_elsewhere_are_refused(self):
        run = {"repository": {"full_name": r.SOURCE}, "head_repository": {"full_name": r.SOURCE},
               "workflow_id": 7, "path": ".github/workflows/" + r.WORKFLOW, "event": "workflow_dispatch",
               "head_sha": NEWER, "status": "completed", "conclusion": "success"}
        r.validate_run(run, 7, NEWER)
        for change in ({"head_repository": {"full_name": "someone/fork"}}, {"workflow_id": 8},
                       {"event": "push"}, {"head_sha": COMMIT}, {"conclusion": "failure"}):
            with self.assertRaises(RuntimeError):
                r.validate_run({**run, **change}, 7, NEWER)

    def test_already_published_changes_nothing(self):
        with patch.object(r.windows, "api", return_value={"sha": COMMIT}), \
             patch.object(r.windows, "pages", return_value=[RELEASES]), \
             patch.object(r.windows, "gh") as gh, patch.object(r.mac, "publish") as publish:
            self.assertEqual(r.main([COMMIT[:9]]), 0)
        gh.assert_not_called()
        publish.assert_not_called()

    def test_dry_run_changes_nothing(self):
        calls = []

        def api(path, *args):
            calls.append(path)
            return {"sha": NEWER}

        with patch.object(r.windows, "api", side_effect=api), \
             patch.object(r.windows, "pages", return_value=[RELEASES]), \
             patch.object(r.windows, "gh") as gh, patch.object(r.mac, "publish") as publish:
            self.assertEqual(r.main([NEWER, "--dry-run"]), 0)
        gh.assert_not_called()
        publish.assert_not_called()
        self.assertEqual(calls, [f"repos/{r.SOURCE}/commits/{NEWER}"])

    def test_refuses_a_tag_that_points_elsewhere(self):
        def api(path, *args):
            if path.endswith(f"/commits/{NEWER}"):
                return {"sha": NEWER}
            if path.endswith(f"/workflows/{r.WORKFLOW}"):
                return {"id": 7, "path": ".github/workflows/" + r.WORKFLOW}
            return [{"ref": f"refs/tags/{r.release_tag(NEWER)}", "object": {"sha": COMMIT}}]

        def pages(path):
            return runners_page() if "/actions/runners" in path else [RELEASES]

        with patch.object(r.windows, "api", side_effect=api), \
             patch.object(r.windows, "pages", side_effect=pages), \
             patch.object(r.windows, "gh") as gh, patch.object(r.mac, "publish") as publish:
            with self.assertRaises(RuntimeError):
                r.main([NEWER])
        gh.assert_not_called()
        publish.assert_not_called()

    def test_publishes_a_completed_run_after_checking_its_receipt(self):
        run = {"id": 99, "repository": {"full_name": r.SOURCE}, "head_repository": {"full_name": r.SOURCE},
               "workflow_id": 7, "path": ".github/workflows/" + r.WORKFLOW, "event": "workflow_dispatch",
               "head_sha": NEWER, "status": "completed", "conclusion": "success"}

        def api(path, *args):
            if path.endswith(f"/commits/{NEWER}"):
                return {"sha": NEWER}
            if path.endswith(f"/workflows/{r.WORKFLOW}"):
                return {"id": 7, "path": ".github/workflows/" + r.WORKFLOW}
            if path.endswith("/actions/runs/99"):
                return run
            raise AssertionError(path)

        def pages(path):
            if "/artifacts" in path:
                return [{"artifacts": [{"id": 5, "name": f"CodeWrench-mac-arm64-{VERSION}", "expired": False,
                                        "workflow_run": {"id": 99, "head_sha": NEWER}}]}]
            return [RELEASES]

        names = sorted(r.expected_names(VERSION))
        payload = io.BytesIO()
        with zipfile.ZipFile(payload, "w") as zipped:
            for name in names:
                zipped.writestr(name, r.json.dumps(receipt()) if name == r.RECEIPT else "x")
        with patch.object(r.windows, "api", side_effect=api), \
             patch.object(r.windows, "pages", side_effect=pages), \
             patch.object(r.windows, "gh", return_value=payload.getvalue()), \
             patch.object(r.mac, "stage_artifacts", return_value=copy.deepcopy(ARTIFACTS)), \
             patch.object(r.mac, "prepare_assets", return_value={"expected": 1}) as prepare, \
             patch.object(r.mac, "publish", return_value="https://example.invalid/tag") as publish:
            self.assertEqual(r.main([NEWER, "--run-id", "99", "--version", VERSION]), 0)
        self.assertTrue(prepare.call_args.args[4]["passed"])
        self.assertEqual(publish.call_args.args[1:], (VERSION, NEWER, {"expected": 1}))

    def test_a_runner_of_ours_must_be_online_for_the_label(self):
        with patch.object(r.windows, "pages", return_value=runners_page()):
            self.assertIsNone(r.windows.missing_runner(r.RUNNER_LABEL, "Mac"))
        for runners in ([], [runner("mac-box", status="offline")], OURS[:1]):
            with patch.object(r.windows, "pages", return_value=runners_page(runners)):
                self.assertEqual(r.windows.missing_runner(r.RUNNER_LABEL, "Mac"), "no Mac runner of our own online")
        with patch.object(r.windows, "pages", side_effect=RuntimeError("HTTP 403")):
            self.assertIn("could not check for a Mac runner of our own", r.windows.missing_runner(r.RUNNER_LABEL, "Mac"))

    def run_without_a_runner(self, runners):
        calls = []

        def api(path, *args):
            calls.append(path)
            return {"sha": NEWER}

        def pages(path):
            return runners_page(runners) if "/actions/runners" in path else [RELEASES]

        with patch.object(r.windows, "api", side_effect=api), \
             patch.object(r.windows, "pages", side_effect=pages), \
             patch.object(r.windows, "gh") as gh, patch.object(r.mac, "publish") as publish, \
             patch("builtins.print") as printed:
            self.assertEqual(r.main([NEWER]), r.windows.RUNNER_SKIPPED)
        # Nothing was tagged or dispatched: the only call read the commit.
        gh.assert_not_called()
        publish.assert_not_called()
        self.assertEqual(calls, [f"repos/{r.SOURCE}/commits/{NEWER}"])
        return printed.call_args.args[0]

    def test_no_runner_of_ours_dispatches_nothing(self):
        self.assertEqual(self.run_without_a_runner([runner("mac-box", status="offline")]),
                         "skipped: no Mac runner of our own online; no Mac build was dispatched.")

    def test_an_unreadable_runner_list_dispatches_nothing(self):
        line = self.run_without_a_runner(RuntimeError("HTTP 403: Resource not accessible"))
        self.assertTrue(line.startswith("skipped: could not check for a Mac runner of our own (HTTP 403"))
        self.assertTrue(line.endswith("; no Mac build was dispatched."))


if __name__ == "__main__":
    unittest.main()
