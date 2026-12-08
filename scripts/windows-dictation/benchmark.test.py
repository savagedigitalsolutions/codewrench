"""Exercise the benchmark driver without downloading a model or running Wine."""
import hashlib
import io
import json
import os
from pathlib import Path
import subprocess
import tarfile
import tempfile
import unittest

SCRIPT = Path(__file__).with_name("benchmark.py").resolve()


class BenchmarkTests(unittest.TestCase):
    def test_headless_transcription_keeps_avx_evidence(self):
        self.run_benchmark(timeout=False)

    def test_timeout_stops_the_transcription_process_group(self):
        self.run_benchmark(timeout=True)

    def run_benchmark(self, timeout):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            source = root / "bundle/source"
            source.mkdir(parents=True)
            model = b"test model"
            digest = hashlib.sha256(model).hexdigest()
            models = root / "cache/models"
            models.mkdir(parents=True)
            (models / f"{digest}.bin").write_bytes(model)
            (source / "sources.json").write_text(json.dumps({
                "benchmarkModel": {"sha256": digest}, "whisper": {"file": "source.tar.gz"},
            }))
            with tarfile.open(source / "source.tar.gz", "w:gz") as archive:
                member = tarfile.TarInfo("whisper.cpp-1.8.3/samples/jfk.wav")
                member.size = 4
                archive.addfile(member, io.BytesIO(b"wave"))
            binaries = root / "bin"
            binaries.mkdir()
            xvfb = binaries / "xvfb-run"
            xvfb.write_text('#!/bin/sh\nshift\nexport DISPLAY=:test\nexec "$@" 2>&1\n')
            xvfb.chmod(0o755)
            wine = binaries / "wine"
            wine.write_text('''#!/usr/bin/env python3
import os, pathlib, subprocess, sys, time
if "--version" in sys.argv:
    print("wine-test")
elif os.environ.get("TEST_TIMEOUT"):
    child = subprocess.Popen(["sleep", "30"])
    pathlib.Path(os.environ["CHILD_PID_FILE"]).write_text(str(child.pid))
    time.sleep(30)
else:
    print("AVX = 1", file=sys.stderr)
    output = sys.argv[sys.argv.index("-of") + 1][2:]
    pathlib.Path(output + ".txt").write_text("ask not what your country can do for you")
''')
            wine.chmod(0o755)
            env = dict(os.environ, PATH=f"{binaries}:{os.environ['PATH']}",
                       CODEWRENCH_CROSS_CACHE=str(root / "cache"), RUNNER_TEMP=folder,
                       CHILD_PID_FILE=str(root / "child.pid"))
            env.pop("DISPLAY", None)
            if timeout:
                env["TEST_TIMEOUT"] = "1"
            evidence = root / "evidence"
            result = subprocess.run(["python3", str(SCRIPT), str(root / "bundle"),
                                     "--timeout", "1" if timeout else "10",
                                     "--evidence-directory", str(evidence)],
                                    env=env, capture_output=True, text=True, timeout=15)
            receipt = json.loads((evidence / "benchmark-result.json").read_text())
            if timeout:
                self.assertNotEqual(result.returncode, 0)
                self.assertTrue(receipt["timedOut"])
                pid = (root / "child.pid").read_text()
                stat = Path(f"/proc/{pid}/stat")
                # A killed child may briefly remain a zombie until init reaps it.
                self.assertTrue(not stat.exists() or stat.read_text().split()[2] == "Z")
            else:
                self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
                self.assertTrue(receipt["passed"])
                self.assertIn("AVX = 1", (evidence / "stderr.txt").read_text())


if __name__ == "__main__":
    unittest.main()
