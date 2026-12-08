#!/usr/bin/env python3
"""Transcribe the JFK sample with the shipping large model, under Wine, within a time limit.

    python3 scripts/windows-dictation/benchmark.py <bundle-dir> [--evidence-directory DIR]

Run after cross-build.sh and smoke.sh, with scripts/windows-cross/env.sh loaded (wine on PATH).
Writes benchmark-result.json, benchmark-transcript.txt and the whisper logs to the evidence
directory; the desktop build refuses a bundle whose receipt did not pass
(scripts/lib/windows-dictation.ts). Wine runs the program on the host CPU, so the time is the
build machine's, as it was on the Windows runner.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import resource
import signal
import subprocess
import sys
import tarfile
import tempfile
import time


def sha256(path):
    digest = hashlib.sha256()
    with open(path, "rb") as file:
        for chunk in iter(lambda: file.read(1 << 20), b""):
            digest.update(chunk)
    return digest.hexdigest()


def shipping_model(pin):
    cache = Path(os.environ.get("CODEWRENCH_CROSS_CACHE") or Path.home() / ".cache/codewrench-windows-cross")
    model = cache / "models" / f"{pin['sha256']}.bin"
    if not model.exists() or sha256(model) != pin["sha256"]:
        model.parent.mkdir(parents=True, exist_ok=True)
        partial = model.with_suffix(".tmp")
        subprocess.run(["curl", "-fsSL", "--retry", "3", "--retry-delay", "3", "-o", str(partial), pin["url"]],
                       check=True)
        if sha256(partial) != pin["sha256"]:
            raise RuntimeError("Benchmark requires the shipping large-v3-turbo-q5_0 model (checksum mismatch)")
        partial.replace(model)
    return model


def main():
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("directory")
    parser.add_argument("--evidence-directory")
    parser.add_argument("--allow-scalar", action="store_true",
                        help="Accept a run without an AVX backend; the receipt then does not pass")
    parser.add_argument("--threads", type=int, default=max(1, min(8, (os.cpu_count() or 2) - 1)))
    parser.add_argument("--timeout", type=int, default=120)
    args = parser.parse_args()
    if not os.environ.get("DISPLAY"):
        # Wrap this driver, not Wine: xvfb-run merges its command's streams, whereas
        # the benchmark must capture Whisper's stderr separately for AVX verification.
        os.execvp("xvfb-run", ["xvfb-run", "-a", sys.executable, str(Path(__file__).resolve()), *sys.argv[1:]])

    directory = Path(args.directory).resolve()
    pins = json.loads((directory / "source/sources.json").read_text())
    work = Path(tempfile.mkdtemp(prefix="dictation-benchmark-", dir=os.environ.get("RUNNER_TEMP")))
    evidence = Path(args.evidence_directory).resolve() if args.evidence_directory else work / "evidence"
    evidence.mkdir(parents=True, exist_ok=True)
    print(f"Benchmark evidence: {evidence}", flush=True)
    model = shipping_model(pins["benchmarkModel"])
    with tarfile.open(directory / "source" / pins["whisper"]["file"]) as archive:
        member = archive.getmember("whisper.cpp-1.8.3/samples/jfk.wav")
        (work / "jfk.wav").write_bytes(archive.extractfile(member).read())

    # Match the app thread budget; use --threads 4 to reproduce the manual report.
    command = ["wine", str(directory / "whisper-cli.exe"), "-m", f"Z:{model}", "-f", f"Z:{work / 'jfk.wav'}",
               "-l", "en", "-t", str(args.threads), "-otxt", "-of", f"Z:{work / 'transcript'}"]
    before = resource.getrusage(resource.RUSAGE_CHILDREN)
    started = time.monotonic()
    timed_out = False
    with open(work / "stdout.txt", "wb") as stdout, open(work / "stderr.txt", "wb") as stderr:
        process = subprocess.Popen(command, cwd=work, stdout=stdout, stderr=stderr, start_new_session=True)
        try:
            exit_code = process.wait(timeout=args.timeout)
        except subprocess.TimeoutExpired:
            timed_out = True
            os.killpg(process.pid, signal.SIGKILL)
            exit_code = process.wait()
    wall = time.monotonic() - started
    after = resource.getrusage(resource.RUSAGE_CHILDREN)
    result = {
        "threads": args.threads,
        "logicalProcessors": os.cpu_count(),
        "passed": False,
        "modelSha256": pins["benchmarkModel"]["sha256"],
        "wallSeconds": wall,
        "sampledCpuSeconds": (after.ru_utime - before.ru_utime) + (after.ru_stime - before.ru_stime),
        "timeoutSeconds": args.timeout,
        "timedOut": timed_out,
        "exitCode": exit_code,
        "runner": f"Wine {subprocess.run(['wine', '--version'], capture_output=True, text=True).stdout.strip()}",
    }
    receipt = evidence / "benchmark-result.json"
    receipt.write_text(json.dumps(result, indent=2) + "\n")
    for name in ("stdout.txt", "stderr.txt"):
        (evidence / name).write_bytes((work / name).read_bytes())
    log = (work / "stderr.txt").read_text(errors="replace")
    print(log)
    if timed_out:
        raise RuntimeError(f"Large-model transcription exceeded {args.timeout} seconds")
    if exit_code != 0:
        raise RuntimeError(f"Whisper exited {exit_code}")
    transcript = (work / "transcript.txt").read_text(errors="replace")
    (evidence / "benchmark-transcript.txt").write_text(transcript)
    if not transcript.strip():
        raise RuntimeError("Large-model transcript is empty")
    if "ask not what your country" not in transcript:
        raise RuntimeError(f"Unexpected large-model transcript: {transcript}")
    if not args.allow_scalar and not re.search(r"AVX\s*=\s*1", log):
        raise RuntimeError("Benchmark machine did not select an AVX backend; investigate before release")
    result["passed"] = not args.allow_scalar
    receipt.write_text(json.dumps(result, indent=2) + "\n")
    print(json.dumps(result, indent=2))


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError, subprocess.CalledProcessError, KeyError) as error:
        print(f"Benchmark failed: {error}", file=sys.stderr)
        sys.exit(1)
