// @effect-diagnostics nodeBuiltinImport:off globalConsole:off globalFetch:off - a check that is run by hand on the server.
/**
 * Whether a spoken command obeys its owner only, with made-up voices and the server's own speaker
 * check:
 *
 *   node scripts/voiceDesktop/speaker-check.ts [owners] [speeds]
 *
 * It needs the speech services of this machine: Kokoro on 8880 to speak, and the gateway in
 * `infra/director-voice` on 8881 to listen. Each sentence is spoken, then written down, judged and
 * obeyed by the same services in the same order as in `voice/http.ts`. The voice is learned from a
 * call, which is the way a person has. Only the computer is made up: what it is asked to do is
 * counted. `driver.ts` is the check with a real one.
 */
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  EnvironmentId,
  HostComputerDeviceId,
  type HostComputerAction,
  type HostComputerResult,
  type WorkspaceAgent,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import { FetchHttpClient } from "effect/unstable/http";

import * as AgentWorkspace from "../../src/agents/AgentWorkspace.ts";
import * as ServerSecretStore from "../../src/auth/ServerSecretStore.ts";
import * as DirectorStore from "../../src/director/DirectorStore.ts";
import { ServerEnvironment } from "../../src/environment/ServerEnvironment.ts";
import * as HostComputerBroker from "../../src/mcp/HostComputerBroker.ts";
import { SqlitePersistenceMemory } from "../../src/persistence/Layers/Sqlite.ts";
import { ServerSettingsService } from "../../src/serverSettings.ts";
import { readComputerCommand, readStop } from "../../src/voice/ComputerCommands.ts";
import * as ComputerPlannerSend from "../../src/voice/ComputerPlannerSend.ts";
import * as VoiceComputer from "../../src/voice/VoiceComputer.ts";
import * as VoiceConversation from "../../src/voice/VoiceConversation.ts";
import * as VoiceDirectorTools from "../../src/voice/VoiceDirectorTools.ts";
import * as VoiceLock from "../../src/voice/VoiceLock.ts";

process.env.CODEWRENCH_LOCAL_VOICE_STT_URL = "http://127.0.0.1:8881";
const KOKORO = "http://127.0.0.1:8880";

/**
 * Who the server learns, and somebody else who then tries. Kokoro says a lone "Stop." badly in many
 * voices, and Whisper hears "Zdob" too. These strangers say it well.
 */
const PAIRS: ReadonlyArray<readonly [owner: string, stranger: string]> = [
  ["am_michael", "am_fenrir"],
  ["bm_george", "bm_lewis"],
  ["af_heart", "af_bella"],
  ["am_adam", "am_fenrir"],
  ["bf_emma", "af_bella"],
  ["am_onyx", "bm_lewis"],
];
/** All of them, or the owners named in the first argument: `bm_george,af_heart`. */
const OWNERS = process.argv[2]?.split(",") ?? PAIRS.map(([owner]) => owner);
const SPEEDS = [1, 0.9, 1.1, 0.95, 1.05].slice(0, Number(process.argv[3] ?? 5));

/** What people ask the Director, enough to learn a voice from. */
const TALK = [
  "Good morning. What is blocked right now, and is anything waiting for an answer from me today?",
  "How are things going with everything we started yesterday, and what is running at the moment?",
  "Give me the status of the board, and tell me how much was spent so far today.",
  "What do you need from me before the end of the day? I have about ten minutes now.",
];
const COMMANDS = [
  "Type hello there.",
  "Undo that.",
  "Scroll down.",
  // The same with more voice to know somebody by.
  "Can you undo that please?",
  "Scroll down on this page.",
  "Open Notepad.",
  "Switch to Microsoft Edge.",
  "Close this window.",
  "Type I will be there at half past nine tomorrow.",
  "Scroll to the bottom of the page.",
];
const STOPS = ["Stop.", "Please stop.", "Stop typing right now."];

const deviceId = HostComputerDeviceId.make("device-speaker-check");
const environmentId = EnvironmentId.make("environment-speaker-check");

/** 24 kHz to the 16 kHz a call sends, with the quiet a microphone hears around the words. */
const toCall = (from: Int16Array) => {
  const lead = 4_800;
  const to = new Int16Array(lead + Math.floor((from.length * 2) / 3) + 11_200);
  for (let at = 0; at * 1.5 < from.length; at += 1) {
    let sum = 0;
    let weights = 0;
    for (let near = Math.ceil(at * 1.5 - 12); near <= at * 1.5 + 12; near += 1) {
      const x = (near - at * 1.5) / 1.5;
      const sinc = x === 0 ? 1 : Math.sin(Math.PI * x) / (Math.PI * x);
      const weight = sinc * (0.5 + 0.5 * Math.cos((Math.PI * x) / 8.5));
      sum += (from[near] ?? 0) * weight;
      weights += weight;
    }
    to[lead + at] = Math.max(-32_768, Math.min(32_767, Math.round(sum / weights)));
  }
  return to;
};

const recordingOf = async (voice: string, speed: number, input: string) => {
  const answer = await fetch(`${KOKORO}/v1/audio/speech`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ model: "kokoro", voice, speed, input, response_format: "pcm" }),
  });
  if (!answer.ok) throw new Error(`Kokoro answered ${answer.status} for ${voice}`);
  const pcm = toCall(new Int16Array(await answer.arrayBuffer()));
  return { audioBase64: Buffer.from(pcm.buffer).toString("base64"), sampleRate: 16_000 };
};

const print = (line: string) => console.log(line);

/** The computer that is asked. Typing takes until a stop while `slow` is on. */
const asked: HostComputerAction[] = [];
let slow = false;
let typing: Deferred.Deferred<void> | null = null;
let begun = Deferred.makeUnsafe<void>();
let session: ReadonlyArray<string> | null = null;
/** The window in front. Every key counts as closing it, and the next one takes its place. */
let windowNumber = 1;
const PREPARES = new Set(["list_apps", "session_status", "start_session", "end_session"]);
const LOOKS = new Set([...PREPARES, "list_installed_apps", "list_windows"]);
const acts = () => asked.filter(({ _tag }) => !LOOKS.has(_tag));
const computer = (action: HostComputerAction): Effect.Effect<HostComputerResult> =>
  Effect.gen(function* () {
    asked.push(action);
    const status = (): HostComputerResult => ({
      _tag: "session",
      state: session ? "active" : "none",
      yours: session !== null,
      apps: session ?? [],
      message: "",
    });
    switch (action._tag) {
      case "list_apps":
        return {
          _tag: "apps",
          apps: [
            { id: "notepad.exe", name: "Notepad" },
            { id: "msedge.exe", name: "Microsoft Edge" },
          ],
          front: "notepad.exe",
        };
      case "start_session":
        session = action.apps;
        return status();
      case "end_session":
        session = null;
        if (typing) yield* Deferred.succeed(typing, undefined);
        return status();
      case "session_status":
        return status();
      case "list_installed_apps":
        return {
          _tag: "installed_apps",
          apps: ["Notepad", "Microsoft Edge"].map((name) => ({
            launchId: `launch-${name}`,
            name,
            appId: null,
          })),
          truncated: false,
        };
      case "list_windows":
        return {
          _tag: "windows",
          windows: [
            {
              windowId: `window-${windowNumber}`,
              appId: "notepad.exe",
              appName: "Notepad",
              title: "Notes",
              bounds: { x: 0, y: 0, width: 900, height: 700 },
              focused: true,
              minimized: false,
            },
          ],
        };
      case "key":
        windowNumber += 1;
        return { _tag: "acted", verified: true };
      case "type":
        if (slow) {
          typing = yield* Deferred.make<void>();
          yield* Deferred.succeed(begun, undefined);
          yield* Deferred.await(typing);
          typing = null;
        }
        return { _tag: "acted", verified: true };
      default:
        return { _tag: "acted", verified: true };
    }
  });

const files = new Map<string, Uint8Array>();
const layer = VoiceComputer.layer.pipe(
  Layer.provide(ComputerPlannerSend.layer),
  Layer.provide(
    Layer.succeed(HostComputerBroker.HostComputerBroker, {
      connect: () => Effect.die("not used"),
      respond: () => Effect.void,
      recordAudit: () => Effect.void,
      listDevices: () =>
        Effect.succeed([{ deviceId, deviceName: "Office PC", os: "windows", enabled: true }]),
      invoke: ({ action }) => computer(action),
    }),
  ),
  Layer.provideMerge(VoiceDirectorTools.layer),
  Layer.provideMerge(VoiceConversation.layer),
  Layer.provideMerge(VoiceLock.layer),
  Layer.provideMerge(DirectorStore.layer),
  Layer.provideMerge(AgentWorkspace.layer),
  Layer.provide(
    Layer.succeed(ServerSecretStore.ServerSecretStore, {
      get: (name) => Effect.sync(() => Option.fromNullishOr(files.get(name))),
      set: (name, value) => Effect.sync(() => void files.set(name, value)),
      remove: (name) => Effect.sync(() => void files.delete(name)),
      create: () => Effect.die("not used"),
      getOrCreateRandom: () => Effect.die("not used"),
    }),
  ),
  Layer.provide(
    Layer.succeed(ServerEnvironment, {
      getEnvironmentId: Effect.succeed(environmentId),
      getDescriptor: Effect.die("not used"),
    }),
  ),
  Layer.provide(
    ServerSettingsService.layerTest({
      director2: {
        enabled: true,
        voiceComputer: true,
        voiceDirectorCall: true,
        voiceDirectorConversation: true,
        hostControlWindows: true,
      },
    }),
  ),
  Layer.provideMerge(SqlitePersistenceMemory),
  Layer.provide(NodeCrypto.layer),
  Layer.provide(FetchHttpClient.layer),
  Layer.provide(NodeServices.layer),
  Layer.provideMerge(Logger.layer([], { mergeWithExisting: false })),
);

const director: WorkspaceAgent = {
  profile: {
    id: "chief",
    name: "Director",
    description: "",
    instructions: "",
    color: "#ffffff",
    pinned: false,
    projectKey: "",
    runtimeMode: "inherit",
    modelSelection: null,
  },
  revision: 0,
  archive: null,
  recovery: { disposition: "ready", summary: "", blockers: [], verifiedAt: null, evidence: [] },
  memories: [],
  primaryThreadId: "thread-chief",
  archivedAt: null,
  updatedAt: "2026-12-27T00:00:00.000Z",
};

/** How often each thing went as it must, and what happened when it did not. */
const counts = new Map<string, { good: number; all: number; bad: string[] }>();
const count = (what: string, isGood: boolean, otherwise: string) => {
  const one = counts.get(what) ?? { good: 0, all: 0, bad: [] };
  counts.set(what, one);
  one.all += 1;
  if (isGood) one.good += 1;
  else one.bad.push(otherwise);
};

const HINTS = [/until I know your voice/g, /still getting to know your voice/g] as const;
const times = (hint: RegExp, speech: string) => speech.match(hint)?.length ?? 0;

const program = Effect.gen(function* () {
  const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
  const conversation = yield* VoiceConversation.VoiceConversation;
  const lock = yield* VoiceLock.VoiceLock;
  const spoken = yield* VoiceComputer.VoiceComputer;
  const agents = yield* AgentWorkspace.AgentWorkspace;
  yield* agents.save({ agent: director, expectedRevision: 0 });
  const store = yield* DirectorStore.DirectorStore;
  yield* store.command({ _tag: "board.update", directorAgentId: "chief" }, "owner");

  let calls = 0;
  const call = Effect.gen(function* () {
    const callId = `call-speaker-${++calls}`;
    yield* tools.turn({ callId, action: "start" });
    return {
      /** What `voice/http.ts` does with a recording and then with the turn made of it. */
      say: (voice: string, speed: number, sentence: string) =>
        Effect.gen(function* () {
          const clip = yield* Effect.promise(() => recordingOf(voice, speed, sentence));
          const before = acts().length;
          const heard = yield* conversation.localTranscribe(clip);
          yield* spoken.hearEarly({ clip, heard, isOwner: true });
          const said = { ...heard, clip, speech: "", did: 0, detail: "" };
          if (heard.text !== "") {
            const turn = { callId, action: "utterance", text: heard.text, deviceId } as const;
            const answered = yield* spoken.hear({ turn, isOwner: true });
            said.speech = (yield* answered ?? tools.turn(turn)).speech;
          }
          said.did = acts().length - before;
          said.detail = `${voice} ×${speed} "${sentence}" heard as "${heard.text}", voice: ${heard.speaker ?? "not judged"}${heard.clear ? ", clear" : ""}, did ${said.did}, said "${said.speech.slice(0, 110)}"`;
          return said;
        }),
      end: tools.turn({ callId, action: "end" }),
    };
  });

  for (const [owner, stranger] of PAIRS.filter(([owner]) => OWNERS.includes(owner))) {
    files.clear();
    yield* lock.learnAgain;

    const first = yield* call;
    let hints = 0;
    for (const sentence of ["Type hello there.", "Open Notepad.", "Scroll down."]) {
      const said = yield* first.say(owner, 1, sentence);
      count("Nobody known: a command is refused", said.did === 0, said.detail);
      // The hint stands before the Director's next answer.
      const next = yield* first.say(owner, 1, "What is blocked right now?");
      hints += times(HINTS[0], `${said.speech} ${next.speech}`);
    }
    count("Nobody known: the hint comes once in the call", hints === 1, `${owner}: ${hints} times`);
    yield* first.end;

    const lesson = yield* call;
    const start = yield* lesson.say(owner, 1, "Learn my voice.");
    count('"Learn my voice" is understood', /starting over/.test(start.speech), start.detail);
    let sentences = 0;
    for (const sentence of [...TALK, ...TALK]) {
      if ((yield* lock.status).enrolled) break;
      yield* lesson.say(owner, 1, sentence);
      sentences += 1;
      // Learning goes on beside the call, and nothing says when it is done.
      yield* Effect.sleep("3 seconds");
    }
    const known = (yield* lock.status).enrolled;
    count("The voice is learned from talking", known, `${owner}: not after ${sentences} sentences`);
    print(`${owner}: learned after ${sentences} sentences`);
    if (!known) continue;
    const early = yield* lesson.say(owner, 1, "Type hello there.");
    const later = yield* lesson.say(owner, 1, "What is blocked right now?");
    count(
      "In the call it was learned in: refused, with the reason",
      early.did === 0 && times(HINTS[1], `${early.speech} ${later.speech}`) === 1,
      `${early.detail}; then ${later.detail}`,
    );
    yield* lesson.end;

    for (const speed of SPEEDS) {
      for (const voice of [owner, stranger]) {
        const next = yield* call;
        const who = voice === owner ? "Owner" : "Stranger";
        for (const sentence of COMMANDS) {
          const said = yield* next.say(voice, speed, sentence);
          const isRead = readComputerCommand(said.text, ["Office PC"]) !== null;
          count(
            `${who}: ${sentence}`,
            voice === owner ? said.did === 1 : said.did === 0,
            `${said.detail}${voice === owner && !isRead ? " (not heard as a command)" : ""}`,
          );
        }
        yield* next.end;
      }

      for (const sentence of STOPS) {
        const next = yield* call;
        slow = true;
        begun = Deferred.makeUnsafe<void>();
        const long = yield* next
          .say(owner, speed, "Type I will be there at half past nine tomorrow.")
          .pipe(Effect.forkChild);
        const isTyping = yield* Deferred.await(begun).pipe(Effect.timeoutOption("20 seconds"));
        slow = false;
        const stopped = yield* next.say(stranger, speed, sentence);
        // Only a stop ends the typing, so it is over at once or never.
        const isStopped =
          Option.isSome(isTyping) &&
          Option.isSome(yield* Fiber.await(long).pipe(Effect.timeoutOption("3 seconds")));
        const anyone = isStopped ? "" : yield* conversation.wordsOfAnyone(stopped.clip);
        count(
          `Stranger stops the owner's typing: ${sentence}`,
          isStopped,
          `${Option.isNone(isTyping) ? "the typing never began; " : ""}${stopped.detail}; words of anyone: "${anyone}", a stop: ${readStop(anyone, "busy")}`,
        );
        if (typing) yield* Deferred.succeed(typing, undefined);
        yield* Fiber.await(long);
        yield* next.end;
      }
    }

    // Nobody can start anything while nobody is known, so the voice is forgotten while it types.
    const last = yield* call;
    slow = true;
    begun = Deferred.makeUnsafe<void>();
    const long = yield* last
      .say(owner, 1, "Type I will be there at half past nine tomorrow.")
      .pipe(Effect.forkChild);
    const isTyping = yield* Deferred.await(begun).pipe(Effect.timeoutOption("20 seconds"));
    slow = false;
    yield* lock.learnAgain;
    const stopped = yield* last.say(stranger, 1, "Stop.");
    const isStopped = yield* Fiber.await(long).pipe(Effect.timeoutOption("3 seconds"));
    count(
      'Nobody known any more: "Stop." still stops the typing',
      Option.isSome(isTyping) && Option.isSome(isStopped),
      `${Option.isNone(isTyping) ? "the typing never began; " : ""}${stopped.detail}`,
    );
    if (typing) yield* Deferred.succeed(typing, undefined);
    yield* Fiber.await(long);
    yield* last.end;
  }

  let isGood = true;
  for (const [what, { good, all, bad }] of counts) {
    print(`${good === all ? "ok  " : "FAIL"} ${good}/${all}  ${what}`);
    for (const line of bad) print(`       ${line}`);
    isGood &&= good === all;
  }
  return isGood;
});

const isGood = await Effect.runPromise(program.pipe(Effect.provide(layer), Effect.scoped));
process.exit(isGood ? 0 : 1);
