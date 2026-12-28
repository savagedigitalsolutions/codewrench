"""Offline checks for the per-release Mobile EAS OTA step. No Expo calls or bundle publishes."""
import importlib.util
import json
import subprocess
from unittest.mock import Mock
from pathlib import Path
import sys
import tempfile
import unittest

spec = importlib.util.spec_from_file_location(
    "mobile_ota_release",
    Path(__file__).with_name("codewrench-mobile-ota-release.py"),
)
ota = importlib.util.module_from_spec(spec)
assert spec is not None and spec.loader is not None
sys.modules[spec.name] = ota
spec.loader.exec_module(ota)

COMMIT = "8c1bf36eeedd9e1f8fca665d6f96547dfd68fec8"
NEWER = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678"
IOS_RUNTIME = "4ec8704c11461fdff1487f5aa7e77a4e3089d28c"
ANDROID_RUNTIME = "dfdc814a4c0ecfd6a93f7e534bd05794e7b9dc6a"
DRIFTED_IOS_RUNTIME = "9999999999991fdff1487f5aa7e77a4e3089d28c"


def make_update(commit_prefix: str, runtime: str = IOS_RUNTIME, platforms: str = "ios", group: str = "grp-1"):
    return {
        "id": f"id-{group}",
        "gitCommitHash": next(c for c in (COMMIT, NEWER) if c.startswith(commit_prefix)),
        "group": group,
        "platforms": platforms,
        "runtimeVersion": runtime,
        "message": f"Call Director voice UI and triage parity ({commit_prefix}, #391)",
    }


class FakeEasRunner:
    def __init__(
        self,
        *,
        mobile_exists: bool = True,
        head_commit: str = NEWER,
        subject: str = "feat(mobile): automate production OTA catch-up",
        authenticated: bool = True,
        fingerprints: dict[str, str] | None = None,
        updates: list[dict] | None = None,
        builds_by_platform: dict[str, list[dict]] | None = None,
        publish_records_update: bool = True,
    ) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.repo_root = Path(self._tmp.name)
        self.mobile_dir = self.repo_root / "apps" / "mobile"
        if mobile_exists:
            self.mobile_dir.mkdir(parents=True, exist_ok=True)
        self.head_commit = head_commit
        self.subject = subject
        self.authenticated = authenticated
        self.fingerprints = fingerprints or {"ios": IOS_RUNTIME, "android": ANDROID_RUNTIME}
        self.updates = list(updates or [])
        self.builds_by_platform = builds_by_platform or {}
        self.publish_records_update = publish_records_update
        self.published_calls: list[tuple[str, str, str]] = []

    def cleanup(self) -> None:
        self._tmp.cleanup()

    def git(self, *args: str) -> str:
        if args[:2] == ("rev-parse", "--verify"):
            prefix = args[2].split("^", 1)[0]
            for known in (self.head_commit, COMMIT, NEWER):
                if known.startswith(prefix):
                    return known
            raise RuntimeError(f"unknown commit {prefix}")
        if args == ("rev-parse", "HEAD"):
            return self.head_commit
        if args[:3] == ("log", "-1", "--format=%s"):
            return self.subject
        if args[0] == "merge-base":
            return COMMIT
        raise AssertionError(f"Unexpected git args: {args}")

    def published_commit(self, update: dict, platform: str) -> str:
        return update["gitCommitHash"]

    def ensure_authenticated(self) -> str:
        if not self.authenticated:
            raise ota.SkipRelease("Expo CLI is not signed in")
        return "savagedigitalsolutions"

    def list_channel_updates(self, channel: str, limit: int = 25) -> list[dict]:
        return list(self.updates[:limit])

    def generate_fingerprint(self, platform: str, environment: str) -> str:
        return self.fingerprints[platform]

    def list_matching_builds(self, platform: str, profile: str, fingerprint_hash: str) -> list[dict]:
        return list(self.builds_by_platform.get(platform, []))

    def publish_update(self, *, channel: str, platform: str, message: str) -> None:
        self.published_calls.append((channel, platform, message))
        if self.publish_records_update:
            self.updates.insert(
                0,
                {
                    "id": f"new-{platform}",
                    "gitCommitHash": self.head_commit,
                    "group": f"grp-new-{platform}",
                    "platforms": platform,
                    "runtimeVersion": self.fingerprints[platform],
                    "message": message,
                },
            )


class MobileOtaReleaseTests(unittest.TestCase):
    def test_parse_eas_json_strips_leading_env_notice_for_objects_and_arrays(self) -> None:
        noisy_obj = 'Loaded "env" configuration for the "production" profile.\n{\n  "hash": "abc"\n}\n'
        self.assertEqual(ota.parse_eas_json(noisy_obj), {"hash": "abc"})
        noisy_arr = 'Loaded "env" configuration.\n[\n  {"id": "build-1"}\n]\n'
        self.assertEqual(ota.parse_eas_json(noisy_arr), [{"id": "build-1"}])

    def test_source_is_verified_from_expo_even_if_the_title_mentions_another_commit(self) -> None:
        runner = ota.EasRunner(Path.cwd())
        update = make_update(COMMIT[:12])
        rows = [
            {"group": "grp-1", "runtimeVersion": IOS_RUNTIME, "platform": "android", "gitCommitHash": COMMIT},
            {"group": "grp-1", "runtimeVersion": IOS_RUNTIME, "platform": "ios", "gitCommitHash": NEWER},
        ]
        runner.eas = Mock(return_value=subprocess.CompletedProcess([], 0, stdout=json.dumps(rows)))
        self.assertEqual(runner.published_commit(update, "ios"), NEWER)
        rows[1]["gitCommitHash"] = None
        runner.eas.return_value.stdout = json.dumps(rows)
        with self.assertRaisesRegex(RuntimeError, "Cannot verify"):
            runner.published_commit(update, "ios")

    def test_divergent_release_fails_closed(self) -> None:
        runner = FakeEasRunner(updates=[make_update(COMMIT[:12])])
        self.addCleanup(runner.cleanup)
        git = runner.git
        runner.git = lambda *args: "b" * 40 if args[0] == "merge-base" else git(*args)
        with self.assertRaisesRegex(RuntimeError, "divergent"):
            ota.run_release(runner, NEWER)
        self.assertEqual(runner.published_calls, [])

    def test_delayed_server_release_cannot_overwrite_newer_iphone_update(self) -> None:
        runner = FakeEasRunner(head_commit=COMMIT, updates=[make_update(NEWER[:12])])
        self.addCleanup(runner.cleanup)
        rc, summary = ota.run_release(runner, COMMIT)
        self.assertEqual(runner.published_calls, [])
        self.assertEqual(rc, 3)
        self.assertIn("newer", summary)

    def test_history_is_not_current_after_a_stale_republish(self) -> None:
        runner = FakeEasRunner(updates=[make_update(COMMIT[:12]), make_update(NEWER[:12], group="old")])
        self.addCleanup(runner.cleanup)
        rc, summary = ota.run_release(runner, NEWER, platforms=("ios",))
        self.assertEqual(rc, 0)
        self.assertEqual(len(runner.published_calls), 1)
        self.assertIn("grp-new-ios", summary)

    def test_only_the_matching_platform_and_runtime_are_protected(self) -> None:
        runner = FakeEasRunner(
            head_commit=COMMIT,
            updates=[make_update(NEWER[:12], platforms="ios")],
            builds_by_platform={"android": [{"id": "android"}]},
        )
        self.addCleanup(runner.cleanup)
        rc, summary = ota.run_release(runner, COMMIT)
        self.assertEqual(rc, 0)
        self.assertEqual([p[1] for p in runner.published_calls], ["android"])
        self.assertIn("ios: skipped_newer", summary)

    def test_already_published_commit_is_idempotent_and_skips_unshipped_android(self) -> None:
        runner = FakeEasRunner(
            head_commit=COMMIT,
            updates=[make_update(COMMIT[:9], runtime=IOS_RUNTIME, platforms="ios", group="0bfd9666")],
        )
        self.addCleanup(runner.cleanup)

        rc, summary = ota.run_release(runner, COMMIT)
        self.assertEqual(rc, 0)
        self.assertEqual(runner.published_calls, [])
        self.assertIn("ios: current (group 0bfd9666", summary)
        self.assertIn("android: skipped_unshipped", summary)

    def test_publishes_ios_when_live_channel_runtime_matches_even_without_cloud_eas_build(self) -> None:
        # Mirrors production reality: iPhone binary was built locally (eas build:list is []),
        # while production channel updates establish live iOS runtimeVersion 4ec8704c...
        runner = FakeEasRunner(
            head_commit=NEWER,
            updates=[make_update(COMMIT[:9], runtime=IOS_RUNTIME, platforms="ios", group="0bfd9666")],
            builds_by_platform={"ios": [], "android": []},
        )
        self.addCleanup(runner.cleanup)

        rc, summary = ota.run_release(runner, NEWER)
        self.assertEqual(rc, 0)
        self.assertEqual(len(runner.published_calls), 1)
        channel, platform, message = runner.published_calls[0]
        self.assertEqual((channel, platform), ("production", "ios"))
        self.assertIn(NEWER[:12], message)
        self.assertIn("ios: published (group grp-new-ios", summary)

    def test_native_fingerprint_drift_without_matching_build_exits_3_skipped(self) -> None:
        runner = FakeEasRunner(
            head_commit=NEWER,
            fingerprints={"ios": DRIFTED_IOS_RUNTIME, "android": ANDROID_RUNTIME},
            updates=[make_update(COMMIT[:9], runtime=IOS_RUNTIME, platforms="ios", group="0bfd9666")],
            builds_by_platform={"ios": [], "android": []},
        )
        self.addCleanup(runner.cleanup)

        rc, summary = ota.run_release(runner, NEWER)
        self.assertEqual(rc, 3)
        self.assertEqual(runner.published_calls, [])
        self.assertTrue(summary.startswith("skipped:"))
        self.assertIn("ios native fingerprint changed", summary)
        self.assertNotIn("runner", summary.lower())

    def test_new_cloud_production_build_unlocks_new_runtime_even_before_first_ota(self) -> None:
        runner = FakeEasRunner(
            head_commit=NEWER,
            fingerprints={"ios": DRIFTED_IOS_RUNTIME, "android": ANDROID_RUNTIME},
            updates=[make_update(COMMIT[:9], runtime=IOS_RUNTIME, platforms="ios", group="0bfd9666")],
            builds_by_platform={"ios": [{"id": "build-ios-2"}], "android": [{"id": "build-and-1"}]},
        )
        self.addCleanup(runner.cleanup)

        rc, summary = ota.run_release(runner, NEWER)
        self.assertEqual(rc, 0)
        self.assertEqual([call[1] for call in runner.published_calls], ["ios", "android"])
        self.assertIn("ios: published", summary)
        self.assertIn("android: published", summary)

    def test_refuses_mismatched_checkout_head_and_fails_when_post_publish_manifest_missing(self) -> None:
        mismatch = FakeEasRunner(head_commit=COMMIT)
        self.addCleanup(mismatch.cleanup)
        with self.assertRaisesRegex(RuntimeError, "Checkout HEAD"):
            ota.run_release(mismatch, NEWER)

        unverified = FakeEasRunner(
            head_commit=NEWER,
            updates=[make_update(COMMIT[:9], runtime=IOS_RUNTIME, platforms="ios")],
            publish_records_update=False,
        )
        self.addCleanup(unverified.cleanup)
        with self.assertRaisesRegex(RuntimeError, "not the latest"):
            ota.run_release(unverified, NEWER)


if __name__ == "__main__":
    unittest.main()
