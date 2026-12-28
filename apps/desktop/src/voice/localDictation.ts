import { spokenSaveName, verifiedSaveTranscript } from "../hostControl/localEditor.ts";
import { editorWave } from "./editorWave.ts";
import * as NodeOS from "node:os";
import { HostProcessEnvironment, HostProcessPlatform } from "@t3tools/shared/hostProcess";
import { CommandResolutionCache, resolveCommandPath } from "@t3tools/shared/shell";
import { Effect, FileSystem, Path, Schema } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/unstable/process";
import { modelDirectories, pickBestModel, type WhisperModel } from "./dictationModels.ts";
import { DictationSupersededError, makeTranscriptionQueue } from "./transcriptionQueue.ts";
import { cleanTranscript, DICTATION_PROMPT } from "./transcriptCleanup.ts";

export const MAX_AUDIO_BYTES = 20 * 1024 * 1024;
export class LocalDictationError extends Schema.TaggedError<LocalDictationError>()(
  "LocalDictationError",
  { message: Schema.String },
) {}
const isLocalDictationError = Schema.is(LocalDictationError);
const isSuperseded = Schema.is(DictationSupersededError);
const DICTATION_INSTALL_COMMAND = "brew install whisper-cpp ffmpeg";

export interface DictationInspection {
  readonly ffmpeg: string | null;
  readonly whisper: string | null;
  readonly model: { readonly path: string; readonly info: WhisperModel } | null;
}

/** Finds the tools dictation needs and the best Whisper model among the installed ones. */
export const inspectDictationTools = Effect.fn(function* (
  userDataDirectory?: string,
  bundledToolsDirectory?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcessPlatform;
  const env = yield* HostProcessEnvironment;
  const first = Effect.fn(function* (command: string) {
    const candidates =
      platform === "win32"
        ? [
            ...(bundledToolsDirectory ? [path.join(bundledToolsDirectory, `${command}.exe`)] : []),
            `${command}.exe`,
          ]
        : [
            command,
            `/opt/homebrew/bin/${command}`,
            `/usr/local/bin/${command}`,
            `/usr/bin/${command}`,
          ];
    for (const candidate of candidates) {
      const resolved = yield* resolveCommandPath(candidate, {
        // Dictation launches binaries directly, never batch wrappers through a shell.
        env: platform === "win32" ? { ...env, PATHEXT: ".EXE" } : env,
      }).pipe(
        Effect.provideService(CommandResolutionCache, new Map()),
        Effect.orElseSucceed(() => null),
      );
      if (resolved) return resolved;
    }
    return null;
  });
  const ffmpeg = yield* first("ffmpeg");
  const whisper = yield* first("whisper-cli");
  const candidates: { path: string; file: string }[] = [];
  for (const directory of modelDirectories({
    home: NodeOS.homedir(),
    userDataDirectory,
    platform,
    appData: env.APPDATA,
    join: path.join,
  })) {
    const files = yield* fs.readDirectory(directory).pipe(Effect.orElseSucceed(() => []));
    for (const file of files) candidates.push({ path: path.join(directory, file), file });
  }
  const best = pickBestModel(candidates);
  return {
    ffmpeg,
    whisper,
    model: best ? { path: best.path, info: best.model } : null,
  } satisfies DictationInspection;
});
/** What to tell the user when dictation cannot run, naming the exact fix. */
export function missingToolsReason(
  found: DictationInspection,
  platform: NodeJS.Platform,
): string | null {
  if (!found.ffmpeg || !found.whisper) {
    if (platform === "win32") {
      return "Local voice dictation needs whisper-cli.exe and ffmpeg.exe on this computer's PATH. Install the Windows versions, then restart CodeWrench.";
    }
    if (platform !== "darwin") {
      return "Local voice dictation needs whisper-cli and ffmpeg on this computer's PATH. Install them with your system's package manager, then restart CodeWrench.";
    }
    return `Voice dictation needs whisper-cpp and ffmpeg. In Terminal, run: ${DICTATION_INSTALL_COMMAND}`;
  }
  return found.model
    ? null
    : "Voice dictation needs a Whisper model. Download the voice model to start.";
}
/** Threads for whisper: all but one core, so the app stays responsive, up to eight. */
export const whisperThreads = (cpuCount: number) => Math.max(1, Math.min(8, cpuCount - 1));
/**
 * A multilingual model guessing the language of a few English words often guesses
 * wrong, so an English system pins it. Other systems keep detection.
 */
export const whisperLanguage = (englishOnlyModel: boolean, systemLocale: string) =>
  englishOnlyModel || /^en(-|_|$)/i.test(systemLocale) ? "en" : "auto";
export function validateRecording(bytes: Uint8Array): void {
  if (!(bytes instanceof Uint8Array) || bytes.length < 12 || bytes.length > MAX_AUDIO_BYTES)
    throw new Error("Record between a moment and three minutes of audio.");
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.slice(start, end));
  const webm = bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
  const wav = ascii(0, 4) === "RIFF" && ascii(8, 12) === "WAVE";
  if (!webm && !wav)
    throw new Error("The recording format is unsupported. Use a WebM or WAV recording.");
}
const run = Effect.fn(function* (file: string, args: string[], timeout: number, stage: string) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const code = yield* spawner
    .exitCode(
      ChildProcess.make(file, args, {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        shell: false,
        forceKillAfter: "2 seconds",
      }),
    )
    .pipe(
      Effect.timeout(`${timeout} millis`),
      Effect.catchTag("TimeoutError", () =>
        Effect.fail(
          new LocalDictationError({
            message: `${stage} timed out after ${timeout / 1000} seconds. Try a shorter recording or a smaller Whisper model.`,
          }),
        ),
      ),
      Effect.mapError((error) =>
        isLocalDictationError(error)
          ? error
          : new LocalDictationError({
              message: `${stage} could not start. Repair or update CodeWrench's local dictation tools.`,
            }),
      ),
    );
  if (code !== 0)
    return yield* new LocalDictationError({
      message: `${stage} exited with code ${code}. Repair or update CodeWrench's local dictation tools.`,
    });
});
const queue = makeTranscriptionQueue();
const transcribeNow = Effect.fn(function* (
  bytes: Uint8Array | Float32Array,
  userDataDirectory?: string,
  bundledToolsDirectory?: string,
  skipSaveVerification = false,
  hints?: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const found = yield* inspectDictationTools(userDataDirectory, bundledToolsDirectory);
  const reason = missingToolsReason(found, yield* HostProcessPlatform);
  if (!found.whisper || !found.model)
    return yield* new LocalDictationError({
      message: reason ?? "Local dictation tools are missing.",
    });
  const directory = yield* fs.makeTempDirectoryScoped({ prefix: "workbench-dictation-" });
  const input = path.join(directory, "recording.webm");
  const wav = path.join(directory, "recording.wav");
  const output = path.join(directory, "transcript");
  if (bytes instanceof Float32Array) {
    yield* fs.writeFile(wav, editorWave(bytes), { mode: 0o600 });
  } else {
    if (!found.ffmpeg)
      return yield* new LocalDictationError({ message: reason ?? "Missing audio converter." });
    yield* fs.writeFile(input, bytes, { mode: 0o600 });
    yield* run(
      found.ffmpeg,
      [
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-protocol_whitelist",
        "file,pipe",
        "-i",
        input,
        "-ar",
        "16000",
        "-ac",
        "1",
        "-y",
        wav,
      ],
      30000,
      "Audio conversion",
    );
  }
  const { whisper, model } = found;
  const decode = Effect.fn(function* (verify: boolean) {
    const destination = verify ? path.join(directory, "verification") : output;
    yield* run(
      whisper,
      [
        "-m",
        model.path,
        "-f",
        wav,
        "-l",
        whisperLanguage(model.info.english, Intl.DateTimeFormat().resolvedOptions().locale),
        "-t",
        String(whisperThreads(NodeOS.availableParallelism())),
        // Use a single decoding path for short commands. No higher-temperature retries.
        ...(bytes instanceof Float32Array
          ? ["--no-fallback", "--beam-size", "1", "--best-of", "1"]
          : []),
        "--prompt",
        verify
          ? "Director, save note."
          : bytes instanceof Float32Array
            ? `Director, save note, load note, show saved note, ${hints ? `${hints}, ` : ""}actually. Director, please move to the top, change, undo, type exactly on separate lines. Stop. Cancel.`
            : DICTATION_PROMPT,
        "-otxt",
        "-of",
        destination,
        "-np",
        "-nt",
      ],
      120000,
      "Whisper transcription",
    );
    return cleanTranscript(yield* fs.readFileString(`${destination}.txt`));
  });
  const transcript = yield* decode(false);
  if (!skipSaveVerification && bytes instanceof Float32Array && spokenSaveName(transcript)) {
    return verifiedSaveTranscript(transcript, yield* decode(true));
  }
  if (!transcript)
    return yield* new LocalDictationError({
      message: "No speech was detected. Try speaking closer to the microphone.",
    });
  return transcript.slice(0, 100000);
});
/**
 * `final` is the recording the user stopped: it is never refused, and it interrupts a
 * running `preview` pass. A `preview` is the live partial text and may be dropped.
 */
export const transcribeLocalRecording = Effect.fn(function* (
  bytes: Uint8Array,
  options?: {
    readonly kind?: "preview" | "final";
    readonly userDataDirectory?: string;
    readonly bundledToolsDirectory?: string;
  },
) {
  yield* Effect.try({
    try: () => validateRecording(bytes),
    catch: (e) =>
      new LocalDictationError({ message: e instanceof Error ? e.message : "Invalid recording." }),
  });
  return yield* queue
    .run(
      options?.kind ?? "final",
      transcribeNow(bytes, options?.userDataDirectory, options?.bundledToolsDirectory).pipe(
        Effect.scoped,
      ),
    )
    .pipe(
      Effect.mapError((e) =>
        isLocalDictationError(e) || isSuperseded(e)
          ? e
          : new LocalDictationError({
              message:
                "Local transcription could not finish. Check the local tools and try a shorter recording.",
            }),
      ),
    );
});

export const transcribeEditorSamples = Effect.fn(function* (
  samples: Float32Array,
  options: {
    readonly kind?: "preview" | "final";
    readonly userDataDirectory?: string;
    readonly bundledToolsDirectory?: string;
    /** Commands with names in them that the caller listens for, as they would be said. */
    readonly hints?: string;
  },
) {
  if (!(samples instanceof Float32Array) || !samples.length || samples.length > 240000)
    return yield* new LocalDictationError({ message: "Invalid editor recording." });
  const kind = options.kind ?? "final";
  return yield* queue.run(
    kind,
    transcribeNow(
      samples,
      options.userDataDirectory,
      options.bundledToolsDirectory,
      kind === "preview",
      options.hints,
    ).pipe(Effect.scoped),
  );
});
