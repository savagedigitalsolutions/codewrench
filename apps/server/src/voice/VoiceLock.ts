import {
  VoiceConversationError,
  VoiceSpeaker,
  type VoiceLockAnswer,
  type VoiceLockChange,
  type VoiceLockStatus,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/unstable/http";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import {
  DEFAULT_LOCAL_STT_URL,
  encodePcm16ToWav,
  isLoopbackUrl,
  readLocalVoiceConfig,
} from "./localVoice.ts";
import {
  CLIP_RATE,
  clipMs,
  isWordForWord,
  saysTheSame,
  trimQuiet,
  type VoiceClip,
} from "./voiceClips.ts";

const SECRET = "workbench-voice-lock";
/** Says that the person asked for their voice to be forgotten, so it is not learned again. */
const FORGOTTEN = "workbench-voice-lock-forgotten";
/** How much of someone's voice to have before asking for a voiceprint, and the most to hold. */
const ENOUGH_MS = 12_000;
const MORE_MS = 4_000;
const MOST_MS = 29_000;
/** Calls can be short, so what was said is held in memory from one to the next, for this long. */
const HOLD_MS = 12 * 60 * 60_000;
/** Words are written down within moments of being said. */
const CLIP_FRESH_MS = 15_000;
/** A turn is written down at each pause and once more at its end, so a few of them are enough. */
const HEARINGS = 8;
/** Longer than a recording can take to be written down and then stay fresh. */
const USED_MS = 60_000;
/**
 * This many separate remarks from "someone else" before the call listens to everyone. Each time the
 * person is clearly heard buys a lot more of them: a wrong voiceprint fits someone clearly in about
 * one remark in twenty, and the right one in nearly all, so a second time means far more than one.
 */
const STRANGER_REMARKS = 3;
const REMARK_MS = 1_200;
/** How long a remark is taken to be when its recording does not say. Long, so none counts twice. */
const UNKNOWN_REMARK_MS = 8_000;
/** A call nothing was heard of for this long is over, whether or not anyone said so. */
const CALL_QUIET_MS = 30 * 60_000;
/** What the Director's own voice is made to say, to be sure that it is not what was learned. */
const OWN_LINE =
  "Here is where things stand today. Two jobs finished overnight, and one is waiting for your answer.";
/** Thirty seconds at 16 kHz, the longest the service takes. */
const MAX_AUDIO_BYTES = 16_000 * 2 * 30 + 1024;

/** A voiceprint identifies a person. It stays in this file and goes to this machine's service only. */
const VoiceProfile = Schema.fromJsonString(
  Schema.Struct({
    voiceprint: Schema.String.check(Schema.isPattern(/^[\w:.+/=-]{16,4000}$/)),
    on: Schema.Boolean,
    enrolledAt: Schema.String,
    /** Learned from calls and not recognized in a later one yet. */
    unproven: Schema.optional(Schema.Boolean),
    /** Calls in a row that ended without this person having been heard among the others. */
    misses: Schema.optional(Schema.Number),
    /** Learned, and the person has not been told so yet. */
    untold: Schema.optional(Schema.Boolean),
  }),
);
type VoiceProfile = typeof VoiceProfile.Type;
const decodeProfile = Schema.decodeUnknownEffect(VoiceProfile);
const encodeProfile = Schema.encodeEffect(VoiceProfile);
const decodeEnrolled = Schema.decodeUnknownEffect(Schema.Struct({ voiceprint: Schema.String }));
const decodeSpeaker = Schema.decodeUnknownEffect(Schema.Struct({ speaker: Schema.String }));
const decodeRefused = Schema.decodeUnknownEffect(Schema.Struct({ error: Schema.String }));

export const isVoiceSpeaker = Schema.is(VoiceSpeaker);

/**
 * How alike a voice must be before it may use the computer. The service calls a voice the owner's
 * from 0.10 on, so that a call on a poor line keeps their words. That is too little to act on.
 *
 * Chosen on 40 audiobook readers and measured on 40 others, in pieces as short as a command: 0.8% of
 * other people's pass, and 7% of the owner's own are refused, by this limit alone. The room and the noise were simulated;
 * no real microphone and no spoken commands were measured. A recording of the owner passes, and
 * somebody who sounds much like them can. See infra/director-voice/README.md.
 */
export const COMMAND_ALIKE = 0.4;

/**
 * How alike the last second or so of the voice must be as well. The score is for all of it, so
 * without this three in four people could finish the owner's sentence. Now about 3% can.
 */
export const COMMAND_ENDING_ALIKE = 0.35;

/**
 * How alike the least alike second and a half of the voice must be, for somebody who spoke before the
 * owner did or in between. A single second of somebody else there still passes one time in five or
 * six. With all three limits 0.5% of other people's pass and 9% of the owner's own are refused.
 */
export const COMMAND_LOWEST_ALIKE = 0.3;

/** What one call has shown about the voiceprint it listens with. */
const newCall = (id: string | null, seenAt = -Infinity) => ({
  id,
  seenAt,
  voiceprint: null as string | null,
  clears: 0,
  matches: 0,
  others: 0,
  /** The remark that was counted last, which is asked about again and again while it goes on. */
  remark: { at: -Infinity, as: null as "clear" | "match" | "other" | null },
});
type Call = ReturnType<typeof newCall>;

/** Surely the voice listened for. An answer that does not say how sure it is does not count. */
const isSurely = ({ speaker, clear, score, ending, lowest }: Hearing) =>
  speaker === "owner" &&
  clear === true &&
  typeof score === "number" &&
  score >= COMMAND_ALIKE &&
  typeof ending === "number" &&
  ending >= COMMAND_ENDING_ALIKE &&
  typeof lowest === "number" &&
  lowest >= COMMAND_LOWEST_ALIKE;

/** It hears people, and too rarely the one it listens for. */
const isOpen = ({ clears, others }: Call) => others >= STRANGER_REMARKS * (1 + clears * clears);

/** One time words were written down, and whose voice they were in. */
interface Hearing {
  /** Tells it from every other recording, also of the same words. */
  readonly recording: number;
  readonly text: string;
  readonly voiceprint: string | undefined;
  readonly speaker: string | undefined;
  /** Whether that is beyond doubt for the service, and how alike the voices are. */
  readonly clear: boolean | undefined;
  readonly score: number | null | undefined;
  /** How alike the last of it is, and its least alike piece. */
  readonly ending: number | null | undefined;
  readonly lowest: number | null | undefined;
  /** There was too much voice to look at those two. */
  readonly tooLong: boolean | undefined;
  readonly at: number;
  /** The audio itself, to know it again, and when it first came in. */
  readonly audio: string;
  readonly since: number;
}

export interface WhoSaid {
  /**
   * `owner` only when this server heard these very words, surely in the enrolled voice. `unclear`
   * when they may have been in it, `too_long` when the recording was too long to be sure,
   * `not_set_up` when no voice is listened for, `new_voice` when it was learned from calls and not
   * recognized since.
   */
  readonly by: "owner" | "unclear" | "too_long" | "not_set_up" | "new_voice" | "unknown";
  /** The recording they came from. The same one twice means the same words were sent twice. */
  readonly recording: number | null;
  /** Whether a command was already done for these words. Said again later, they are new. */
  readonly used: boolean;
}

export class VoiceLock extends Context.Service<
  VoiceLock,
  {
    readonly status: Effect.Effect<VoiceLockStatus, VoiceConversationError>;
    readonly change: (
      input: VoiceLockChange,
    ) => Effect.Effect<VoiceLockAnswer, VoiceConversationError>;
    /**
     * What a listening request to this address carries so it hears the enrolled person only. Empty
     * outside a call with the Director and when there is nobody to listen for, so talking then works
     * as it does without the lock. That includes a call that has stopped trusting the voiceprint,
     * unless `anyway` still wants to know.
     */
    readonly headers: (
      url: string,
      anyway?: "anyway",
    ) => Effect.Effect<Readonly<Record<string, string>>>;
    /**
     * What the service made of the voice, given the headers it was sent. True when this call takes
     * the words of anyone, because it hears people and hardly ever the one it listens for. Counts
     * the remark only when given the recording, so that a second opinion on it is not counted too.
     */
    readonly heard: (
      sent: Readonly<Record<string, string>>,
      found: { readonly speaker?: string | undefined; readonly clear?: boolean | undefined },
      remark?: { readonly pcm: Uint8Array | undefined },
    ) => Effect.Effect<boolean>;
    /** Remembers for moments whose voice these words were in, for `whoSaid`. */
    readonly noteWords: (
      sent: Readonly<Record<string, string>>,
      found: {
        readonly text: string;
        readonly speaker?: string | undefined;
        readonly clear?: boolean | undefined;
        readonly score?: number | null | undefined;
        readonly ending?: number | null | undefined;
        readonly lowest?: number | null | undefined;
        readonly tooLong?: boolean | undefined;
        readonly audio: string;
        /** When the audio came in, which is before its words were known. */
        readonly since: number;
      },
    ) => Effect.Effect<void>;
    /**
     * Whether the words of a turn are the owner's own, for what only they may do. Stricter than
     * whose words a call listens to. Decided from what this server heard only.
     */
    readonly whoSaid: (text: string) => Effect.Effect<WhoSaid>;
    /**
     * A command is done for these words, so every recording of them that came in up to `upTo` is
     * used, also when it is written down or sent in again later. One from after that is of words
     * said again.
     */
    readonly useWords: (text: string, upTo: number) => Effect.Effect<void>;
    /** Holds the latest words in memory, until it is known whether they were meant for the Director. */
    readonly offer: (clip: Omit<VoiceClip, "at">) => Effect.Effect<void>;
    readonly callStarted: (callId: string) => Effect.Effect<void>;
    /** A turn of a call, which may have started before this server did. */
    readonly callSeen: (callId: string) => Effect.Effect<void>;
    readonly callEnded: (callId: string) => Effect.Effect<void>;
    /** The recording these words came from, if it is the latest one. */
    readonly recordingOf: (text: string) => Effect.Effect<VoiceClip | null>;
    /** The Director took these words as said to it, so they are the person's to learn from. */
    readonly learnFrom: (clip: VoiceClip) => Effect.Effect<void>;
    /** Forgets the voiceprint and starts over with the next words. */
    readonly learnAgain: Effect.Effect<void, VoiceConversationError>;
    /** True once after a voice was learned, for the Director to say so, even after a restart. */
    readonly takeNews: Effect.Effect<boolean>;
  }
>()("t3/voice/VoiceLock") {}

/** Only a service on this machine that can compare voices is ever given one. */
const comparesVoices = (url: string) =>
  isLoopbackUrl(url) && new URL(url).port !== new URL(DEFAULT_LOCAL_STT_URL).port;

const wavForm = (wav: Uint8Array) => {
  const form = new FormData();
  form.append("file", new Blob([new Uint8Array(wav)], { type: "audio/wav" }), "voice.wav");
  return form;
};

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const client = (yield* HttpClient.HttpClient).pipe(HttpClient.withScope);
  const storage = () => new VoiceConversationError({ reason: "storage" });
  /** A voiceprint the service said it cannot read, as after a change of model. */
  let unreadable: string | null = null;
  let call = newCall(null);
  let lastEnded: string | null = null;
  let latest: VoiceClip | null = null;
  let held: VoiceClip[] = [];
  let hearings: ReadonlyArray<Hearing> = [];
  let recordings = 0;
  let uses: ReadonlyArray<{ readonly text: string; readonly at: number }> = [];
  let enough = ENOUGH_MS;
  let learning = false;
  /** Goes up whenever the person decides about their voice, so nothing started before counts. */
  let decided = 0;
  let learnedIn: string | null = null;
  let forgotten = yield* secrets.get(FORGOTTEN).pipe(
    Effect.map(Option.isSome),
    // Not knowing whether someone asked to be forgotten means not learning.
    Effect.orElseSucceed(() => true),
  );
  /** One change to what is stored at a time, so that nothing is written after it was deleted. */
  const oneAtATime = (yield* Semaphore.make(1)).withPermits(1);
  const startOver = () => {
    latest = null;
    held = [];
    enough = ENOUGH_MS;
  };

  const read = secrets.get(SECRET).pipe(
    Effect.mapError(storage),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.succeedNone,
        // A file this version cannot read counts as nobody enrolled, which recording again repairs.
        onSome: (bytes) => decodeProfile(new TextDecoder().decode(bytes)).pipe(Effect.option),
      }),
    ),
  );
  const write = (profile: VoiceProfile) =>
    encodeProfile(profile).pipe(
      Effect.flatMap((json) => secrets.set(SECRET, new TextEncoder().encode(json))),
      Effect.mapError(storage),
    );
  const service = () => {
    const url = readLocalVoiceConfig()?.sttUrl;
    return url !== undefined && comparesVoices(url) ? url : null;
  };

  const status = read.pipe(
    Effect.map((profile): VoiceLockStatus => {
      const useless = Option.exists(profile, ({ voiceprint }) => voiceprint === unreadable);
      return {
        available: service() !== null,
        enrolled: Option.isSome(profile),
        on: !useless && Option.exists(profile, ({ on }) => on),
        enrolledAt: Option.match(profile, {
          onNone: () => null,
          onSome: ({ enrolledAt }) => enrolledAt,
        }),
        ...(useless ? { unreadable: true } : {}),
      };
    }),
  );

  const enroll = Effect.fn("VoiceLock.enroll")(function* (
    input: Extract<VoiceLockChange, { action: "enroll" }>,
  ) {
    const url = service();
    if (url === null) return yield* new VoiceConversationError({ reason: "not_configured" });
    const bytes = Buffer.from(input.audioBase64, "base64");
    const mimeType = input.mimeType ?? "audio/pcm";
    if (bytes.byteLength < 2 || bytes.byteLength > MAX_AUDIO_BYTES)
      return yield* new VoiceConversationError({ reason: "invalid_input" });
    if (mimeType !== "audio/pcm" && mimeType !== "audio/wav")
      return yield* new VoiceConversationError({ reason: "invalid_input" });
    const wav =
      mimeType === "audio/pcm" ? encodePcm16ToWav(bytes, input.sampleRate ?? 16_000) : bytes;
    return yield* client
      .execute(
        HttpClientRequest.post(`${url}/v1/voiceprint`).pipe(
          HttpClientRequest.bodyFormData(wavForm(wav)),
        ),
      )
      .pipe(
        Effect.flatMap(
          Effect.fnUntraced(function* (response) {
            const body = yield* response.json;
            if (response.status === 200)
              return { voiceprint: (yield* decodeEnrolled(body)).voiceprint };
            if (response.status !== 422)
              return yield* new VoiceConversationError({ reason: "provider" });
            const { error } = yield* decodeRefused(body);
            return { problem: error === "too little speech" ? "too_short" : "unclear" } as const;
          }),
        ),
        Effect.scoped,
        Effect.timeout("20 seconds"),
        Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
        Effect.mapError(() => new VoiceConversationError({ reason: "provider" })),
      );
  });

  const forgetNow = () => {
    decided += 1;
    startOver();
    unreadable = null;
    call = newCall(call.id, call.seenAt);
  };

  const forget = Effect.suspend(() => {
    forgetNow();
    forgotten = true;
    // The marker first, so that a failure halfway never leaves a voice to be learned again.
    return secrets
      .set(FORGOTTEN, new TextEncoder().encode("1"))
      .pipe(Effect.andThen(secrets.remove(SECRET)), Effect.mapError(storage), oneAtATime);
  });

  const change = Effect.fn("VoiceLock.change")(function* (input: VoiceLockChange) {
    switch (input.action) {
      case "enroll": {
        const made = yield* enroll(input);
        if (made.problem !== undefined) return { status: yield* status, problem: made.problem };
        decided += 1;
        startOver();
        yield* write({
          voiceprint: made.voiceprint,
          on: true,
          enrolledAt: DateTime.formatIso(yield* DateTime.now),
        }).pipe(
          Effect.andThen(secrets.remove(FORGOTTEN).pipe(Effect.mapError(storage))),
          oneAtATime,
        );
        forgotten = false;
        break;
      }
      case "set":
        yield* read.pipe(
          Effect.flatMap((profile) =>
            Option.isSome(profile) ? write({ ...profile.value, on: input.on }) : Effect.void,
          ),
          oneAtATime,
        );
        break;
      case "delete":
        yield* forget;
    }
    return { status: yield* status };
  });

  const learnAgain = Effect.suspend(() => {
    forgetNow();
    return secrets
      .remove(SECRET)
      .pipe(
        Effect.andThen(secrets.remove(FORGOTTEN)),
        Effect.andThen(Effect.sync(() => void (forgotten = false))),
        Effect.mapError(storage),
        oneAtATime,
      );
  });

  const headers = Effect.fnUntraced(function* (url: string, anyway?: "anyway") {
    if (!comparesVoices(url) || call.id === null) return {};
    if (isOpen(call) && anyway === undefined) return {};
    const profile = yield* read.pipe(Effect.orElseSucceed(() => Option.none<VoiceProfile>()));
    return Option.isSome(profile) && profile.value.on
      ? { "x-voiceprint": profile.value.voiceprint }
      : {};
  });

  /** Changes what is known about this very voiceprint, and nothing if it was replaced meanwhile. */
  const amend = (voiceprint: string, next: (profile: VoiceProfile) => VoiceProfile | null) =>
    read.pipe(
      Effect.flatMap((profile) => {
        if (Option.isNone(profile) || profile.value.voiceprint !== voiceprint) return Effect.void;
        const changed = next(profile.value);
        if (changed === null) return secrets.remove(SECRET).pipe(Effect.mapError(storage));
        return changed === profile.value ? Effect.void : write(changed);
      }),
      oneAtATime,
      Effect.ignore({ log: "Warn", message: "The voice lock could not be updated" }),
    );

  const heard = Effect.fnUntraced(function* (
    sent: Readonly<Record<string, string>>,
    {
      speaker,
      clear,
    }: { readonly speaker?: string | undefined; readonly clear?: boolean | undefined },
    remark?: { readonly pcm: Uint8Array | undefined },
  ) {
    const voiceprint = sent["x-voiceprint"];
    // Whisper says nothing about voices, so its answer changes nothing.
    if (voiceprint === undefined || speaker === undefined) return false;
    if (speaker === "unchecked") unreadable = voiceprint;
    else if (unreadable === voiceprint) unreadable = null;
    if (call.id === null) return false;
    // Another voiceprint starts with a clean slate.
    if (call.voiceprint !== voiceprint) call = { ...newCall(call.id, call.seenAt), voiceprint };
    const as =
      speaker === "owner" ? (clear ? "clear" : "match") : speaker === "other" ? "other" : null;
    const ms = remark?.pcm === undefined ? UNKNOWN_REMARK_MS : clipMs(remark.pcm);
    if (remark !== undefined && as !== null && (as !== "other" || ms >= REMARK_MS)) {
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const before = isOpen(call);
      const counted = now - ms > call.remark.at ? null : call.remark.as;
      call.remark.at = now;
      // More of the same remark can only make it surer that it was the person.
      if (counted === null || (counted !== as && as !== "other" && counted !== "clear")) {
        if (counted === "other") call.others -= 1;
        if (counted !== "match" && as !== "other") call.matches += 1;
        if (as === "clear") call.clears += 1;
        if (as === "other") call.others += 1;
        call.remark.as = as;
      }
      if (isOpen(call) && !before)
        yield* Effect.logInfo("This call hears other people only, so it listens to everyone");
    }
    return as === "other" && isOpen(call);
  });

  /** A call is judged once, when it is over: its first minute may be a room full of others. */
  const callOver = Effect.suspend(() => {
    const { id, voiceprint, clears, matches, others } = call;
    const open = isOpen(call);
    if (id === null) return Effect.void;
    lastEnded = id;
    call = newCall(null);
    latest = null;
    const missed = open && matches * 2 < others;
    const recognized = !open && clears > 0 && learnedIn !== id;
    if (voiceprint === null || (!missed && !recognized)) return Effect.void;
    return amend(voiceprint, (profile) => {
      if (missed)
        return profile.unproven || (profile.misses ?? 0) > 0 ? null : { ...profile, misses: 1 };
      if (!profile.unproven && !profile.misses) return profile;
      const { unproven: _, misses: __, ...known } = profile;
      return known;
    });
  });

  /** What was said is dropped on time even when nobody says anything more. */
  const tidy = Effect.gen(function* () {
    const now = DateTime.toEpochMillis(yield* DateTime.now);
    if (latest !== null && now - latest.at > CLIP_FRESH_MS) latest = null;
    held = held.filter(({ at }) => now - at < HOLD_MS);
    hearings = hearings.filter(({ at }) => now - at <= CLIP_FRESH_MS);
    if (call.id !== null && now - call.seenAt > CALL_QUIET_MS) {
      yield* callOver;
      // It only went quiet, so its next turn picks it up again.
      lastEnded = null;
    }
  });
  yield* tidy.pipe(Effect.repeat(Schedule.spaced(CLIP_FRESH_MS)), Effect.forkScoped);

  /** The Director's speech comes back through some speakers, and must never be the voice it obeys. */
  const isDirector = Effect.fnUntraced(
    function* (url: string, voiceprint: string) {
      const speech = yield* client.execute(
        yield* HttpClientRequest.post(`${url}/v1/audio/speech`).pipe(
          HttpClientRequest.bodyJson({
            input: OWN_LINE,
            model: "phonon",
            voice: "zoey",
            response_format: "pcm",
          }),
        ),
      );
      if (speech.status !== 200) return yield* new VoiceConversationError({ reason: "provider" });
      const pcm = new Uint8Array(yield* speech.arrayBuffer);
      const wav = encodePcm16ToWav(pcm.subarray(0, pcm.byteLength - (pcm.byteLength % 2)), 24_000);
      const answer = yield* client.execute(
        HttpClientRequest.post(`${url}/v1/audio/transcriptions`).pipe(
          HttpClientRequest.bodyFormData(wavForm(wav)),
          HttpClientRequest.setHeaders({ "x-voiceprint": voiceprint }),
        ),
      );
      const { speaker } = yield* decodeSpeaker(yield* answer.json);
      return speaker !== "other";
    },
    Effect.scoped,
    Effect.timeout("30 seconds"),
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
  );

  const learn = Effect.gen(function* () {
    const url = service();
    const since = decided;
    const inCall = call.id;
    const profile = yield* read;
    if (
      url === null ||
      Option.exists(profile, ({ voiceprint }) => voiceprint !== unreadable) ||
      forgotten
    )
      return startOver();
    const heldMs = clipMs(Buffer.concat(held.map(({ pcm }) => pcm)));
    if (heldMs < enough) return;
    const made = yield* enroll({
      action: "enroll",
      audioBase64: Buffer.concat(held.map(({ pcm }) => pcm)).toString("base64"),
      sampleRate: CLIP_RATE,
    });
    if (since !== decided) return;
    if (made.problem === "too_short") {
      enough = Math.min(heldMs + MORE_MS, MOST_MS - MORE_MS);
      return;
    }
    if (made.problem !== undefined) {
      // One of them was someone else, or mostly noise. The oldest goes until the rest agree.
      held = held.slice(1);
      return;
    }
    const director = yield* isDirector(url, made.voiceprint);
    if (since !== decided) return;
    startOver();
    if (director) return;
    const enrolledAt = DateTime.formatIso(yield* DateTime.now);
    yield* Effect.suspend(() => {
      if (since !== decided) return Effect.void;
      learnedIn = inCall;
      return write({
        voiceprint: made.voiceprint,
        on: true,
        enrolledAt,
        unproven: true,
        untold: true,
      }).pipe(
        Effect.andThen(Effect.logInfo("Learned the voice of the person who calls the Director")),
      );
    }).pipe(oneAtATime);
  }).pipe(
    Effect.ignore({ log: "Warn", message: "A voice could not be learned yet" }),
    Effect.ensuring(Effect.sync(() => void (learning = false))),
  );

  return VoiceLock.of({
    status,
    change,
    headers,
    heard,
    learnAgain,
    noteWords: Effect.fnUntraced(function* (
      sent,
      { text, speaker, clear, score, ending, lowest, tooLong, audio, since },
    ) {
      if (call.id === null) return;
      const before = hearings.find((one) => one.audio === audio);
      if (!before) recordings += 1;
      const hearing: Hearing = {
        audio,
        since: before?.since ?? since,
        recording: before?.recording ?? recordings,
        text,
        voiceprint: sent["x-voiceprint"],
        speaker,
        clear,
        score,
        ending,
        lowest,
        tooLong,
        at: DateTime.toEpochMillis(yield* DateTime.now),
      };
      hearings = [hearing, ...hearings].slice(0, HEARINGS);
    }),
    whoSaid: Effect.fnUntraced(function* (text) {
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      const hearing = hearings.find(
        (one) => now - one.at <= CLIP_FRESH_MS && isWordForWord(one.text, text),
      );
      const recording = hearing?.recording ?? null;
      const used =
        hearing !== undefined &&
        uses.some(({ at, text: words }) => hearing.since <= at && isWordForWord(words, text));
      if (service() === null) return { by: "unknown", recording, used };
      const profile = yield* read.pipe(Effect.option);
      // Not being able to look is not the same as nobody being enrolled.
      if (Option.isNone(profile)) return { by: "unknown", recording, used };
      const known = Option.getOrNull(profile.value);
      if (known === null || !known.on || known.voiceprint === unreadable)
        return { by: "not_set_up", recording, used };
      if (known.unproven && (call.clears === 0 || learnedIn === call.id))
        return { by: "new_voice", recording, used };
      if (hearing === undefined || isOpen(call) || hearing.voiceprint !== known.voiceprint)
        return { by: "unknown", recording, used };
      if (isSurely(hearing)) return { by: "owner", recording, used };
      if (hearing.speaker === "owner" && hearing.tooLong === true)
        return { by: "too_long", recording, used };
      const isMaybe = hearing.speaker === "owner" || hearing.speaker === "unsure";
      return { by: isMaybe ? "unclear" : "unknown", recording, used };
    }),
    useWords: Effect.fnUntraced(function* (text, upTo) {
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      uses = [{ text, at: upTo }, ...uses.filter((one) => now - one.at <= USED_MS)];
    }),
    offer: Effect.fnUntraced(function* ({ pcm, text }) {
      if (call.id === null || forgotten) return;
      latest = { pcm, text, at: DateTime.toEpochMillis(yield* DateTime.now) };
    }),
    callStarted: Effect.fnUntraced(function* (callId) {
      if (call.id !== callId) {
        yield* callOver;
        call = newCall(callId);
      }
      call.seenAt = DateTime.toEpochMillis(yield* DateTime.now);
    }),
    callSeen: Effect.fnUntraced(function* (callId) {
      if (call.id === null && callId !== lastEnded) call = newCall(callId);
      if (call.id === callId) call.seenAt = DateTime.toEpochMillis(yield* DateTime.now);
    }),
    callEnded: (callId) => Effect.suspend(() => (call.id === callId ? callOver : Effect.void)),
    recordingOf: Effect.fnUntraced(function* (text) {
      const clip = latest;
      const now = DateTime.toEpochMillis(yield* DateTime.now);
      if (clip === null || now - clip.at > CLIP_FRESH_MS || !saysTheSame(clip.text, text))
        return null;
      latest = null;
      return clip;
    }),
    learnFrom: Effect.fnUntraced(function* (clip) {
      const pcm = trimQuiet(clip.pcm).subarray(-MOST_MS * (CLIP_RATE / 1000) * 2);
      if (pcm.byteLength === 0 || forgotten) return;
      held = [...held.filter(({ at }) => clip.at - at < HOLD_MS), { ...clip, pcm }];
      while (held.length > 1 && held.reduce((ms, one) => ms + clipMs(one.pcm), 0) > MOST_MS)
        held = held.slice(1);
      if (learning) return;
      learning = true;
      yield* learn.pipe(Effect.forkDetach);
    }),
    takeNews: read.pipe(
      Effect.flatMap((profile) => {
        if (Option.isNone(profile) || !profile.value.untold) return Effect.succeed(false);
        return amend(profile.value.voiceprint, (known) => {
          const { untold: _, ...told } = known;
          return told;
        }).pipe(Effect.as(true));
      }),
      Effect.orElseSucceed(() => false),
    ),
  });
});

export const layer = Layer.effect(VoiceLock, make);
