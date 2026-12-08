"""Offline checks for scripts/codewrench-apps-release.sh across Windows, Mac, and Mobile OTA."""
import os
from pathlib import Path
import subprocess
import tempfile
import textwrap
import unittest

SCRIPT = Path(__file__).with_name("codewrench-apps-release.sh")
COMMIT = "8c1bf36eeedd9e1f8fca665d6f96547dfd68fec8"


def write_stub(path: Path, body: str) -> Path:
    path.write_text(
        "#!/usr/bin/env python3\nimport sys\n" + textwrap.dedent(body).lstrip(),
        encoding="utf-8",
    )
    path.chmod(0o755)
    return path


class AppsReleaseScriptTests(unittest.TestCase):
    def run_apps_release(self, extra_env: dict[str, str]) -> subprocess.CompletedProcess[str]:
        env = dict(os.environ)
        env.update(extra_env)
        return subprocess.run(
            ["bash", str(SCRIPT), COMMIT],
            env=env,
            text=True,
            capture_output=True,
            check=False,
        )

    def test_all_three_lanes_publish_in_parallel_and_emit_apps_catchup_compatible_summary(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            win = write_stub(root / "win.py", 'print("published: v0.0.139"); sys.exit(0)\n')
            mac = write_stub(root / "mac.py", 'print("published: v0.0.45-preview"); sys.exit(0)\n')
            mob = write_stub(root / "mob.py", 'print("ios: published (group g1)"); sys.exit(0)\n')

            proc = self.run_apps_release(
                {
                    "CW_APPS_WINDOWS": "on",
                    "CW_APPS_MAC": "on",
                    "CW_APPS_MOBILE": "on",
                    "CW_WINDOWS_RELEASE_SCRIPT": str(win),
                    "CW_MAC_RELEASE_SCRIPT": str(mac),
                    "CW_MOBILE_OTA_RELEASE_SCRIPT": str(mob),
                }
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertIn(
                "SUMMARY Windows: published or already current. "
                "Mac: published or already current. "
                "Mobile OTA: published or already current.",
                proc.stdout,
            )

    def test_mobile_native_fingerprint_drift_skips_cleanly_without_runner_keyword(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            win = write_stub(root / "win.py", 'print("already current"); sys.exit(0)\n')
            mac = write_stub(root / "mac.py", 'print("already current"); sys.exit(0)\n')
            mob = write_stub(
                root / "mob.py",
                'print("skipped: ios native fingerprint changed to 999999999999 (live 4ec8704c1146); native rebuild required."); sys.exit(3)\n',
            )

            proc = self.run_apps_release(
                {
                    "CW_APPS_WINDOWS": "on",
                    "CW_APPS_MAC": "on",
                    "CW_APPS_MOBILE": "on",
                    "CW_WINDOWS_RELEASE_SCRIPT": str(win),
                    "CW_MAC_RELEASE_SCRIPT": str(mac),
                    "CW_MOBILE_OTA_RELEASE_SCRIPT": str(mob),
                }
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            summary_lines = [line for line in proc.stdout.splitlines() if "SUMMARY " in line]
            self.assertEqual(len(summary_lines), 1)
            summary = summary_lines[0]
            self.assertIn("Mobile OTA: skipped (ios native fingerprint changed", summary)
            # Crucial for apps-catchup.sh: non-runner skips must NOT include 'runner' so catch-up marks .done
            self.assertNotIn("runner", summary.lower())

    def test_offline_mac_runner_preserves_runner_keyword_so_apps_catchup_keeps_retrying(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            win = write_stub(root / "win.py", 'print("already current"); sys.exit(0)\n')
            mac = write_stub(
                root / "mac.py",
                'print("skipped: no codewrench-mac runner is online; no Mac build was dispatched."); sys.exit(3)\n',
            )
            mob = write_stub(root / "mob.py", 'print("ios: current"); sys.exit(0)\n')

            proc = self.run_apps_release(
                {
                    "CW_APPS_WINDOWS": "on",
                    "CW_APPS_MAC": "on",
                    "CW_APPS_MOBILE": "on",
                    "CW_WINDOWS_RELEASE_SCRIPT": str(win),
                    "CW_MAC_RELEASE_SCRIPT": str(mac),
                    "CW_MOBILE_OTA_RELEASE_SCRIPT": str(mob),
                }
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            summary_lines = [line for line in proc.stdout.splitlines() if "SUMMARY " in line]
            self.assertIn("Mac: skipped (no codewrench-mac runner is online).", summary_lines[0])

    def test_mobile_hold_file_skips_mobile_lane_in_auto_mode(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            hold = root / "mobile-ota-publish-off"
            hold.write_text("", encoding="utf-8")
            win = write_stub(root / "win.py", 'sys.exit(0)\n')
            mac = write_stub(root / "mac.py", 'sys.exit(0)\n')
            mob = write_stub(root / "mob.py", 'sys.exit(99)\n')

            proc = self.run_apps_release(
                {
                    "CW_APPS_WINDOWS": "on",
                    "CW_APPS_MAC": "on",
                    "CW_APPS_MOBILE": "auto",
                    "CW_APPS_MOBILE_HOLD": str(hold),
                    "CW_WINDOWS_RELEASE_SCRIPT": str(win),
                    "CW_MAC_RELEASE_SCRIPT": str(mac),
                    "CW_MOBILE_OTA_RELEASE_SCRIPT": str(mob),
                }
            )
            self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
            self.assertIn(f"Mobile OTA: skipped (held: {hold} exists).", proc.stdout)


if __name__ == "__main__":
    unittest.main()
