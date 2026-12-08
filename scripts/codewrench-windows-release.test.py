"""Offline checks for the per-release Windows step. No GitHub calls or release mutations."""
import importlib.util
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location("release", Path(__file__).with_name("codewrench-windows-release.py"))
r = importlib.util.module_from_spec(spec)
spec.loader.exec_module(r)

COMMIT = "a043c8b53bd8364a0a3b19fe8c6074bfc5a38bce"
NEWER = "193af6236" + "0" * 31


def release(tag, commit, draft=False):
    return {"tag_name": tag, "draft": draft,
            "body": f"CodeWrench x for Windows x64 (unsigned).\n\nSource: {r.SOURCE}@{commit}\nBuild: b\n"}


RELEASES = [release("v0.0.76", COMMIT), release("v0.0.75", "675a8c652" + "0" * 31)]


def runner(name, status="online", labels=("self-hosted", "Linux", "X64", "workbench-ci")):
    return {"name": name, "status": status, "labels": [{"name": label} for label in labels]}


# The installer is cross-built on the server; a Windows box of ours no longer takes it.
OURS = [runner("build-host-ci-1"),
        runner("windows-box", labels=("self-hosted", "Windows", "codewrench-windows"))]


def listing(runners=OURS):
    """A pages() stand-in: the releases, and the repository's own runners."""
    def pages(path):
        if path.startswith(f"repos/{r.SOURCE}/actions/runners"):
            if isinstance(runners, Exception):
                raise runners
            return [{"total_count": len(runners), "runners": runners}]
        return [RELEASES]
    return pages


class WindowsRelease(unittest.TestCase):
    def test_a_published_commit_is_not_built_again(self):
        self.assertEqual(r.published_for(RELEASES, COMMIT), "v0.0.76")
        self.assertIsNone(r.published_for(RELEASES, NEWER))
        # A draft from a failed run does not count as published.
        self.assertIsNone(r.published_for([release("v0.0.77", NEWER, draft=True)], NEWER))
        # The commit must match in full, not by prefix.
        self.assertIsNone(r.published_for(RELEASES, COMMIT[:12]))

    def test_numbering_continues_after_the_newest_tag(self):
        self.assertEqual(r.next_version(RELEASES), "0.0.77")
        self.assertEqual(r.next_version(RELEASES + [release("v0.0.77", NEWER, draft=True)]), "0.0.78")
        self.assertEqual(r.next_version([release("v0.1.9", COMMIT), release("v0.0.99", COMMIT),
                                         {"tag_name": "nightly", "body": ""}]), "0.1.10")
        with self.assertRaises(RuntimeError):
            r.next_version([])

    def test_tag_pins_the_exact_commit(self):
        self.assertEqual(r.release_tag(COMMIT), "codewrench-windows-a043c8b53bd8")

    def test_already_published_changes_nothing(self):
        with patch.object(r.publish, "api", return_value={"sha": COMMIT}), \
             patch.object(r.publish, "pages", return_value=[RELEASES]), \
             patch.object(r.publish, "main") as run:
            self.assertEqual(r.main([COMMIT[:9]]), 0)
        run.assert_not_called()

    def test_dry_run_changes_nothing(self):
        calls = []

        def api(path, *args):
            calls.append((path, args))
            return {"sha": NEWER}

        with patch.object(r.publish, "api", side_effect=api), \
             patch.object(r.publish, "pages", return_value=[RELEASES]), \
             patch.object(r.publish, "main") as run:
            self.assertEqual(r.main([NEWER, "--dry-run"]), 0)
        run.assert_not_called()
        self.assertEqual([path for path, _ in calls], [f"repos/{r.SOURCE}/commits/{NEWER}"])

    def test_publishes_the_next_version_from_the_pinned_tag(self):
        posted = []

        def api(path, *args):
            if path.endswith(f"/commits/{NEWER}"):
                return {"sha": NEWER}
            if "matching-refs" in path:
                return []
            posted.append((path, args))
            return {}

        with patch.object(r.publish, "api", side_effect=api), \
             patch.object(r.publish, "pages", side_effect=listing()), \
             patch.object(r.publish, "main", return_value=None) as run:
            self.assertEqual(r.main([NEWER]), 0)
        tag = r.release_tag(NEWER)
        self.assertEqual(posted, [(f"repos/{r.SOURCE}/git/refs",
                                   ("--method", "POST", "-f", f"ref=refs/tags/{tag}", "-f", f"sha={NEWER}"))])
        run.assert_called_once_with(["--version", "0.0.77", "--target-repo", r.TARGET, "--ref", tag,
                                     "--timeout", "7200"])

    def test_refuses_a_tag_that_points_elsewhere(self):
        def api(path, *args):
            if path.endswith(f"/commits/{NEWER}"):
                return {"sha": NEWER}
            return [{"ref": f"refs/tags/{r.release_tag(NEWER)}", "object": {"sha": COMMIT}}]

        with patch.object(r.publish, "api", side_effect=api), \
             patch.object(r.publish, "pages", side_effect=listing()), \
             patch.object(r.publish, "main") as run:
            with self.assertRaises(RuntimeError):
                r.main([NEWER])
        run.assert_not_called()

    def test_a_runner_of_ours_must_be_online_for_the_label(self):
        with patch.object(r.publish, "pages", side_effect=listing()):
            self.assertIsNone(r.publish.missing_runner(r.RUNNER_LABEL, "Windows build"))
        for runners in ([], [runner("build-host-ci-1", status="offline")], OURS[1:],
                        [runner("arm-box", labels=("self-hosted", "Windows", "codewrench-windows-arm64"))]):
            with patch.object(r.publish, "pages", side_effect=listing(runners)):
                self.assertEqual(r.publish.missing_runner(r.RUNNER_LABEL, "Windows build"),
                                 "no Windows build runner of our own online")
        with patch.object(r.publish, "pages", side_effect=listing(RuntimeError("HTTP 403"))):
            self.assertIn("could not check for a Windows build runner of our own",
                          r.publish.missing_runner(r.RUNNER_LABEL, "Windows build"))

    def run_without_a_runner(self, runners):
        calls = []

        def api(path, *args):
            calls.append(path)
            return {"sha": NEWER}

        with patch.object(r.publish, "api", side_effect=api), \
             patch.object(r.publish, "pages", side_effect=listing(runners)), \
             patch.object(r.publish, "main") as run, patch("builtins.print") as printed:
            self.assertEqual(r.main([NEWER]), r.publish.RUNNER_SKIPPED)
        # Nothing was tagged or dispatched: the only call read the commit.
        run.assert_not_called()
        self.assertEqual(calls, [f"repos/{r.SOURCE}/commits/{NEWER}"])
        return printed.call_args.args[0]

    def test_no_runner_of_ours_dispatches_nothing(self):
        self.assertEqual(self.run_without_a_runner([runner("build-host-ci-1", status="offline")]),
                         "skipped: no Windows build runner of our own online; no Windows build was dispatched.")

    def test_an_unreadable_runner_list_dispatches_nothing(self):
        line = self.run_without_a_runner(RuntimeError("HTTP 403: Resource not accessible"))
        self.assertTrue(line.startswith("skipped: could not check for a Windows build runner of our own (HTTP 403"))
        self.assertTrue(line.endswith("; no Windows build was dispatched."))


if __name__ == "__main__":
    unittest.main()
