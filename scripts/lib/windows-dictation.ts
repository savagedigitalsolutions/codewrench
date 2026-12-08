// @effect-diagnostics nodeBuiltinImport:off - Build-time portable bundle validation.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";
import pins from "../windows-dictation/sources.json" with { type: "json" };

export const WINDOWS_DICTATION_EXTRA_RESOURCES = [
  { from: "apps/desktop/prod-resources/dictation", to: "dictation" },
];

// Sources and toolchain license notices are deliberately loose for inspection.
// Keep their budget separate so they cannot hide regressions in the app payload.
export async function validateWindowsDictationFileBudget(directory: string): Promise<number> {
  const entries = await NodeFSP.readdir(directory, { recursive: true, withFileTypes: true });
  const count = entries.filter((entry) => entry.isFile()).length;
  if (count > 96) {
    throw new Error(`Windows dictation bundle contains ${count} files; expected at most 96.`);
  }
  return count;
}

export async function validateWindowsDictation(directory: string): Promise<number> {
  for (const executable of [
    "ffmpeg.exe",
    "whisper-cli.exe",
    "whisper.dll",
    "ggml.dll",
    "ggml-base.dll",
    "ggml-cpu-x64.dll",
    "ggml-cpu-haswell.dll",
  ]) {
    const bytes = await NodeFSP.readFile(NodePath.join(directory, executable));
    if (bytes.length < 64 || bytes.toString("ascii", 0, 2) !== "MZ") {
      throw new Error(`Invalid Windows dictation executable: ${executable}`);
    }
  }
  for (const pin of [pins.whisper, pins.ffmpeg]) {
    const bytes = await NodeFSP.readFile(NodePath.join(directory, "source", pin.file));
    if (NodeCrypto.createHash("sha256").update(bytes).digest("hex") !== pin.sha256) {
      throw new Error(`Windows dictation source checksum mismatch: ${pin.file}`);
    }
  }
  for (const file of [
    "NOTICE.txt",
    "source/sources.json",
    "source/cross-build.sh",
    "source/smoke.sh",
    "source/benchmark.py",
    "source/whisper-runtime.patch",
    "source/mingw-overrides.cmake",
    "source/windows-cross-env.sh",
    "source/benchmark-result.json",
    "source/benchmark-transcript.txt",
    "source/opus-tone.webm.b64",
    "source/workflow.yml",
    "source/whisper-LICENSE.txt",
    "source/FFmpeg-LGPL-2.1.txt",
    "source/llvm-mingw-LICENSE.txt",
    "source/whisper-CMakeCache.txt",
    "source/config.mak",
    "source/config.h",
    "source/compiler-version.txt",
    "source/toolchain.txt",
    "source/ffmpeg.exe.imports.txt",
    "source/whisper-cli.exe.imports.txt",
    "source/smoke-passed.txt",
  ]) {
    const info = await NodeFSP.stat(NodePath.join(directory, file));
    if (!info.isFile() || info.size === 0) {
      throw new Error(`Missing Windows dictation provenance: ${file}`);
    }
  }
  await validateWindowsDictationBenchmark(directory);
  return validateWindowsDictationFileBudget(directory);
}

// Failed/partial benchmark logs must never satisfy the release gate.
export async function validateWindowsDictationBenchmark(directory: string): Promise<void> {
  const receipt = JSON.parse(
    await NodeFSP.readFile(NodePath.join(directory, "source/benchmark-result.json"), "utf8"),
  );
  const transcript = await NodeFSP.readFile(
    NodePath.join(directory, "source/benchmark-transcript.txt"),
    "utf8",
  );
  if (
    receipt.passed !== true ||
    receipt.modelSha256 !== pins.benchmarkModel.sha256 ||
    receipt.timedOut !== false ||
    receipt.exitCode !== 0 ||
    !Number.isFinite(receipt.wallSeconds) ||
    receipt.wallSeconds <= 0 ||
    receipt.wallSeconds > 120 ||
    !transcript.trim()
  ) {
    throw new Error("Windows dictation large-model benchmark did not pass");
  }
}

export async function stageWindowsDictation(input: {
  platform: string;
  arch: string;
  codewrench: boolean;
  sourceDirectory?: string | undefined;
  destination: string;
}): Promise<boolean> {
  if (
    input.platform !== "win" ||
    input.arch !== "x64" ||
    !input.codewrench ||
    !input.sourceDirectory
  ) {
    return false;
  }
  await validateWindowsDictation(input.sourceDirectory);
  await NodeFSP.cp(input.sourceDirectory, input.destination, { recursive: true });
  await validateWindowsDictation(input.destination);
  return true;
}
