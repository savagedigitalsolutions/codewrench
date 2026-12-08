// @effect-diagnostics nodeBuiltinImport:off - Tests validate portable build resources in temporary directories.
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { afterEach, expect, it } from "@effect/vitest";
import {
  stageWindowsDictation,
  validateWindowsDictation,
  validateWindowsDictationFileBudget,
  validateWindowsDictationBenchmark,
} from "./windows-dictation.ts";

const temporary: string[] = [];
afterEach(async () => {
  await Promise.all(
    temporary.splice(0).map((path) => NodeFSP.rm(path, { recursive: true, force: true })),
  );
});

it("does not require or stage tools on other platforms, architectures, or upstream builds", async () => {
  for (const [platform, arch, codewrench] of [
    ["mac", "x64", true],
    ["linux", "x64", true],
    ["win", "arm64", true],
    ["win", "x64", false],
  ] as const) {
    expect(
      await stageWindowsDictation({
        platform,
        arch,
        codewrench,
        sourceDirectory: "/missing",
        destination: "/unused",
      }),
    ).toBe(false);
  }
  expect(
    await stageWindowsDictation({
      platform: "win",
      arch: "x64",
      codewrench: true,
      destination: "/unused",
    }),
  ).toBe(false);
});

it("fails closed when a configured bundle is missing", async () => {
  await expect(
    stageWindowsDictation({
      platform: "win",
      arch: "x64",
      codewrench: true,
      sourceDirectory: "/missing-codewrench-bundle",
      destination: "/unused",
    }),
  ).rejects.toThrow();
});

it("rejects wrong executable formats and incorrect corresponding source archives", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "dictation-packaging-"));
  temporary.push(dir);
  await NodeFSP.writeFile(NodePath.join(dir, "ffmpeg.exe"), "not an executable");
  await expect(validateWindowsDictation(dir)).rejects.toThrow(
    "Invalid Windows dictation executable",
  );
  const pe = Buffer.alloc(64);
  pe.write("MZ");
  await NodeFSP.writeFile(NodePath.join(dir, "ffmpeg.exe"), pe);
  await NodeFSP.writeFile(NodePath.join(dir, "whisper-cli.exe"), pe);
  await expect(validateWindowsDictation(dir)).rejects.toThrow();
  for (const dll of [
    "whisper.dll",
    "ggml.dll",
    "ggml-base.dll",
    "ggml-cpu-x64.dll",
    "ggml-cpu-haswell.dll",
  ]) {
    await NodeFSP.writeFile(NodePath.join(dir, dll), pe);
  }
  await NodeFSP.mkdir(NodePath.join(dir, "source"));
  await NodeFSP.writeFile(NodePath.join(dir, "source", "whisper-v1.8.3.tar.gz"), "wrong source");
  await expect(validateWindowsDictation(dir)).rejects.toThrow("source checksum mismatch");
});

it("bounds dictation provenance separately and counts nested license files", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "dictation-budget-"));
  temporary.push(dir);
  const licenses = NodePath.join(dir, "source", "toolchain-licenses");
  await NodeFSP.mkdir(licenses, { recursive: true });
  await Promise.all(
    Array.from({ length: 96 }, (_, i) =>
      NodeFSP.writeFile(NodePath.join(licenses, `${i}.txt`), "license"),
    ),
  );
  expect(await validateWindowsDictationFileBudget(dir)).toBe(96);
  await NodeFSP.writeFile(NodePath.join(dir, "unexpected.txt"), "extra");
  await expect(validateWindowsDictationFileBudget(dir)).rejects.toThrow(
    "contains 97 files; expected at most 96",
  );
});

it("rejects timed out, wrong-model, slow, and empty large-model benchmark evidence", async () => {
  const dir = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "dictation-evidence-"));
  temporary.push(dir);
  await NodeFSP.mkdir(NodePath.join(dir, "source"));
  const receipt = {
    passed: true,
    modelSha256: "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2",
    timedOut: false,
    exitCode: 0,
    wallSeconds: 20,
  };
  const writeReceipt = (data: object) =>
    NodeFSP.writeFile(NodePath.join(dir, "source/benchmark-result.json"), JSON.stringify(data));
  await NodeFSP.writeFile(
    NodePath.join(dir, "source/benchmark-transcript.txt"),
    "ask not what your country",
  );
  await writeReceipt(receipt);
  await expect(validateWindowsDictationBenchmark(dir)).resolves.toBeUndefined();
  for (const change of [
    { passed: false },
    { timedOut: true },
    { modelSha256: "tiny" },
    { exitCode: 1 },
    { wallSeconds: 121 },
  ]) {
    await writeReceipt({ ...receipt, ...change });
    await expect(validateWindowsDictationBenchmark(dir)).rejects.toThrow("benchmark did not pass");
  }
  await writeReceipt(receipt);
  await NodeFSP.writeFile(NodePath.join(dir, "source/benchmark-transcript.txt"), " ");
  await expect(validateWindowsDictationBenchmark(dir)).rejects.toThrow("benchmark did not pass");
});
