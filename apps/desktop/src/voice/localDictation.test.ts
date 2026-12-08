import { expect, it as plainIt } from "vite-plus/test";
import { it } from "@effect/vitest";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { Effect, FileSystem, Path } from "effect";
import { HostProcessEnvironment, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { describeModelFile } from "./dictationModels.ts";
import {
  inspectDictationTools,
  MAX_AUDIO_BYTES,
  missingToolsReason,
  validateRecording,
  whisperLanguage,
  whisperThreads,
} from "./localDictation.ts";
plainIt("rejects invalid and oversized recordings before launching tools", () => {
  expect(() => validateRecording(new Uint8Array())).toThrow();
  expect(() => validateRecording(new TextEncoder().encode("not audio at all"))).toThrow();
  expect(() => validateRecording(new Uint8Array(MAX_AUDIO_BYTES + 1))).toThrow();
  expect(() => validateRecording(new TextEncoder().encode("RIFF0000WAVEdata"))).not.toThrow();
  expect(() =>
    validateRecording(new Uint8Array([0x1a, 0x45, 0xdf, 0xa3, 0, 0, 0, 0, 0, 0, 0, 0])),
  ).not.toThrow();
});
const none = { ffmpeg: null, whisper: null, model: null };
const model = { path: "/m/ggml-base.bin", info: describeModelFile("ggml-base.bin")! };
plainIt("tells the user exactly what to install", () => {
  expect(missingToolsReason({ ...none, model }, "darwin")).toContain(
    "brew install whisper-cpp ffmpeg",
  );
  expect(missingToolsReason({ ffmpeg: "/f", whisper: null, model }, "darwin")).toContain(
    "brew install whisper-cpp ffmpeg",
  );
  expect(missingToolsReason({ ffmpeg: "/f", whisper: "/w", model: null }, "darwin")).toContain(
    "model",
  );
  expect(missingToolsReason({ ffmpeg: "/f", whisper: "/w", model }, "darwin")).toBeNull();
});
plainIt("gives platform-specific setup guidance", () => {
  expect(missingToolsReason(none, "win32")).toContain("whisper-cli.exe");
  expect(missingToolsReason(none, "win32")).not.toContain("brew");
  expect(missingToolsReason(none, "linux")).toContain("package manager");
  expect(missingToolsReason(none, "linux")).not.toContain("brew");
});
it.effect("finds Windows tools on PATH, including directories containing spaces", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "dictation-tools-" });
    const bin = path.join(root, "Voice Tools");
    yield* fs.makeDirectory(bin);
    yield* fs.writeFileString(path.join(bin, "ffmpeg.exe"), "binary");
    yield* fs.writeFileString(path.join(bin, "whisper-cli.exe"), "binary");
    const found = yield* inspectDictationTools(root).pipe(
      Effect.provideService(HostProcessPlatform, "win32"),
      Effect.provideService(HostProcessEnvironment, { Path: bin }),
    );
    expect(found.ffmpeg).toBe(path.join(bin, "ffmpeg.exe"));
    expect(found.whisper).toBe(path.join(bin, "whisper-cli.exe"));

    const bundled = path.join(root, "Bundled Tools");
    yield* fs.makeDirectory(bundled);
    yield* fs.writeFileString(path.join(bundled, "ffmpeg.exe"), "bundled binary");
    yield* fs.writeFileString(path.join(bundled, "whisper-cli.exe"), "bundled binary");
    const packaged = yield* inspectDictationTools(root, bundled).pipe(
      Effect.provideService(HostProcessPlatform, "win32"),
      Effect.provideService(HostProcessEnvironment, { Path: bin }),
    );
    expect(packaged.ffmpeg).toBe(path.join(bundled, "ffmpeg.exe"));
    expect(packaged.whisper).toBe(path.join(bundled, "whisper-cli.exe"));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
it.effect("does not treat Windows batch wrappers as directly executable tools", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "dictation-wrappers-" });
    yield* fs.writeFileString(path.join(root, "ffmpeg.cmd"), "wrapper");
    yield* fs.writeFileString(path.join(root, "whisper-cli.bat"), "wrapper");
    const found = yield* inspectDictationTools(root).pipe(
      Effect.provideService(HostProcessPlatform, "win32"),
      Effect.provideService(HostProcessEnvironment, { PATH: root, PATHEXT: ".EXE;.CMD;.BAT" }),
    );
    expect(found.ffmpeg).toBeNull();
    expect(found.whisper).toBeNull();
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
plainIt("pins English on an English system and detects the language elsewhere", () => {
  expect(whisperLanguage(true, "de-DE")).toBe("en");
  expect(whisperLanguage(false, "en-US")).toBe("en");
  expect(whisperLanguage(false, "en")).toBe("en");
  expect(whisperLanguage(false, "es-MX")).toBe("auto");
});
plainIt("uses most cores but leaves one, up to eight", () => {
  expect([1, 2, 4, 8, 10, 16].map(whisperThreads)).toEqual([1, 1, 3, 7, 8, 8]);
});
it.effect("finds the best model across every folder it searches", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const root = yield* fs.makeTempDirectoryScoped({ prefix: "dictation-models-test-" });
    const put = (directory: string, file: string) =>
      Effect.gen(function* () {
        yield* fs.makeDirectory(path.join(root, directory), { recursive: true });
        yield* fs.writeFileString(path.join(root, directory, file), "x");
      });
    yield* put(".local/share/whisper", "ggml-base.en.bin");
    yield* put(".local/share/whisper-models", "ggml-small.bin");
    const home = process.env.HOME;
    process.env.HOME = root;
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        if (home === undefined) delete process.env.HOME;
        else process.env.HOME = home;
      }),
    );
    expect((yield* inspectDictationTools()).model?.info.label).toBe("Whisper Small");

    yield* put("data/whisper", "ggml-large-v3-turbo-q5_0.bin");
    const found = yield* inspectDictationTools(path.join(root, "data"));
    expect(found.model?.info.label).toBe("Whisper Large v3 Turbo");
    expect(found.model?.path).toBe(path.join(root, "data/whisper/ggml-large-v3-turbo-q5_0.bin"));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);
