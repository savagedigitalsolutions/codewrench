import { VoiceConversationError, type DirectorBoard } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import { ServerConfig } from "../config.ts";
import * as DirectorHealthPush from "../director/DirectorHealthPush.ts";
import { forkParked } from "../serverActivation.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as VoiceCallQuality from "./voiceCallQuality.ts";
import * as VoiceConversation from "./VoiceConversation.ts";
import * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";

const CLIP_FILE = "voice-check-clip.txt";
const AFTER_START = Duration.minutes(2);
const EVERY = Duration.minutes(15);
const STEP_TIMEOUT = Duration.seconds(30);
const ALERT_AFTER = 2;

const QUESTION = "Director, what day is it today?";
/** Heard by any model that is working, whatever it makes of the name in front. */
const HEARD = /\b(?:what|day|today)\b/i;
/** Said when the model has no words of its own to say, so speaking is still tried. */
const SPARE_ANSWER = "The voice check is running.";
const MAX_SPOKEN = 300;

type Part = "listening" | "thinking" | "speaking";
const MEANS: Record<Part, string> = {
  listening: "the Director cannot hear you",
  thinking: "the Director cannot work out an answer",
  // The phone or computer may still speak by itself.
  speaking: "the server's voice is down",
};
const joined = (words: ReadonlyArray<string>) =>
  words.length < 2 ? words.join("") : `${words.slice(0, -1).join(", ")} and ${words.at(-1)}`;

const brokenAlert = (broken: ReadonlyArray<Part>) => ({
  title: broken.every((part) => part === "speaking")
    ? "The Director's Voice Is Down"
    : "Director Calls Are Not Working",
  body: `On a call, ${joined(broken.map((part) => MEANS[part]))}. You will be told when it works again.`,
});
const ALL_CLEAR = {
  title: "Director Calls Work Again",
  body: "The Director can hear you, think and talk back again.",
};

const isVoiceError = Schema.is(VoiceConversationError);

/** The question needs nothing from the board, and the check has no business reading it. */
const emptyBoard = (now: number): DirectorBoard => ({
  mode: "off",
  directorAgentId: null,
  paused: false,
  hold: null,
  limits: { globalConcurrency: 1, dailyBudgetUsd: null, hostMemoryAdmissionPercent: 100 },
  spentTodayUsd: 0,
  initiatives: [],
  items: [],
  lanes: [],
  standingRules: [],
  recentEvents: [],
  sequence: 0,
  generatedAt: DateTime.formatIso(DateTime.makeUnsafe(now)),
});

/**
 * Tries what a call needs between calls: hears a clip, asks the model one question and speaks its
 * answer, with the services a call uses and none of what a call leaves behind. The model only
 * proposes; nothing here carries out what it says. Until all three have worked once on this
 * install there is nothing to lose, so nobody is alerted. The clip, spoken by the speech service
 * itself, is kept from that first time and is what tells the two apart.
 */
export const make = Effect.gen(function* () {
  const voice = yield* VoiceConversation.VoiceConversation;
  const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
  const quality = yield* VoiceCallQuality.VoiceCallQuality;
  const alerts = yield* DirectorHealthPush.DirectorHealthPush;
  const settings = yield* ServerSettingsService;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const clipFile = path.join((yield* ServerConfig).stateDir, CLIP_FILE);
  let failures = 0;

  const speak = (text: string) =>
    voice
      .localSpeak({ text, reply: "voice-check", format: "wav" })
      .pipe(Effect.map(({ audioBase64 }) => audioBase64));
  const orNull = <A, E>(step: Effect.Effect<A, E>) =>
    step.pipe(
      Effect.timeout(STEP_TIMEOUT),
      Effect.orElseSucceed(() => null),
    );

  const think = (now: number) => {
    const input: VoiceDirectorLlm.VoiceDirectorLlmInput = {
      utterance: QUESTION,
      board: emptyBoard(now),
      agents: [],
      approvals: [],
      history: [],
      lastReferencedItemId: null,
      lastReferencedAgentId: null,
      pendingReadBack: null,
      now,
    };
    return llm.converse ? llm.converse(input, () => Effect.void) : llm.respond(input);
  };

  /** The parts that failed, "unused" when voice was taken away here, or null when it can't tell. */
  const tryAll = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const kept = yield* fs.readFileString(clipFile).pipe(Effect.orElseSucceed(() => null));
    if (!kept && !(yield* orNull(voice.status))?.localConfigured) return null;
    const clip = kept || (yield* orNull(speak(QUESTION)));
    let unused = false;
    const words =
      clip &&
      (yield* orNull(
        voice.wordsOfAnyone({ audioBase64: clip, mimeType: "audio/wav" }).pipe(
          Effect.tapError((error) =>
            Effect.sync(() => {
              unused = isVoiceError(error) && error.reason === "not_configured";
            }),
          ),
        ),
      ));
    if (unused) return "unused";
    // A model that is answering somebody would only be reported as busy, or make them wait.
    const busy = (llm.capacitySnapshot?.().dedicated ?? "idle") !== "idle";
    // Trying the provider somebody picked for calls would spend their plan four times an hour.
    const picked = !!(llm.callModel && (yield* llm.callModel).chosen);
    const decision = busy || picked ? null : yield* orNull(think(now));
    const answer =
      decision && "speech" in decision && decision.speech ? decision.speech : SPARE_ANSWER;
    const spoken = yield* orNull(speak(answer.slice(0, MAX_SPOKEN)));
    const broken: Part[] = [];
    if (!words || !HEARD.test(words)) broken.push("listening");
    if (!decision && !busy && !picked) broken.push("thinking");
    if (!spoken) broken.push("speaking");
    // Two parts that work say nothing about the third.
    if (busy && broken.length === 0) return null;
    if (kept) return broken;
    if (broken.length > 0 || !clip) {
      yield* Effect.logInfo("Voice has not passed its check here yet", { broken });
      return null;
    }
    yield* writeFileStringAtomically({ filePath: clipFile, contents: clip }).pipe(
      Effect.provideService(FileSystem.FileSystem, fs),
      Effect.provideService(Path.Path, path),
    );
    return broken;
  });

  const check = Effect.gen(function* () {
    const { director2 } = yield* settings.getSettings;
    if (director2.voiceDirectorCall && (yield* quality.inCall)) return;
    const broken = director2.voiceDirectorCall ? yield* tryAll : "unused";
    if (broken === null) return;
    if (broken === "unused") {
      failures = 0;
      return yield* alerts.settle("voice-check");
    }
    if (broken.length === 0) {
      failures = 0;
      return yield* alerts.settle("voice-check", ALL_CLEAR);
    }
    failures++;
    yield* Effect.logWarning("Voice check failed", { broken, failures });
    if (failures >= ALERT_AFTER)
      yield* alerts.raise({ key: "voice-check", source: "voice", ...brokenAlert(broken) });
  });

  return {
    /**
     * One look. A call that starts or is used meanwhile ends it at once, and it then counts for
     * nothing. Calls that went quiet come first, since an app that crashed never hangs up.
     */
    check: quality.saveQuiet.pipe(
      Effect.andThen(Effect.raceFirst(quality.callUsed, check)),
      Effect.catchCause((cause) => Effect.logWarning("Voice could not be checked", cause)),
    ),
  };
});

/** Each look waits for the one before it to end, so a slow server never runs two. */
export const start = Effect.gen(function* () {
  const { check } = yield* make;
  yield* forkParked(
    Effect.sleep(AFTER_START).pipe(
      Effect.andThen(check.pipe(Effect.repeat(Schedule.spaced(EVERY)))),
    ),
  );
});
