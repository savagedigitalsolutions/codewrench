// @effect-diagnostics preferSchemaOverJson:off - texts for a search or a failure message, never read back.
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  HostComputerDeviceId,
  ThreadId,
  type HostComputerAction,
  type HostComputerApp,
  type HostComputerDevice,
  type HostComputerResult,
  type ServerSettings,
  type VoiceDirectorTurn,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Clock from "effect/Clock";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as PubSub from "effect/PubSub";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import * as HostComputerBroker from "../mcp/HostComputerBroker.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { readComputerCommand, readStop } from "./ComputerCommands.ts";
import * as ComputerPlannerSend from "./ComputerPlannerSend.ts";
import { CUT_OFF_COMMAND, MAYBE_DONE } from "./voiceCallBack.ts";
import * as VoiceTurnOnce from "./voiceTurnOnce.ts";
import * as VoiceComputer from "./VoiceComputer.ts";
import * as VoiceConversation from "./VoiceConversation.ts";
import * as VoiceDirectorTools from "./VoiceDirectorTools.ts";
import * as VoiceLock from "./VoiceLock.ts";

const MAC = HostComputerDeviceId.make("device-mac");
const PC = HostComputerDeviceId.make("device-pc");
const macBook: HostComputerDevice = {
  deviceId: MAC,
  deviceName: "Studio Mac",
  os: "mac",
  enabled: true,
};
const officePc: HostComputerDevice = {
  deviceId: PC,
  deviceName: "Office PC",
  os: "windows",
  enabled: true,
};
const notes: HostComputerApp = { id: "com.apple.Notes", name: "Notes" };
const safari: HostComputerApp = { id: "com.apple.Safari", name: "Safari" };
const mail: HostComputerApp = { id: "com.apple.mail", name: "Mail" };

type Refusal = Extract<HostComputerResult, { _tag: "refused" }>;
const refused = (reason: Refusal["reason"], extra: Partial<Refusal> = {}): Refusal => ({
  _tag: "refused",
  reason,
  message: "Use list_devices to find another one.",
  ...extra,
});
const acted: HostComputerResult = { _tag: "acted", verified: true };

interface Options {
  readonly on?: boolean;
  readonly calls?: boolean;
  readonly conversation?: boolean;
  readonly devices?: ReadonlyArray<HostComputerDevice>;
  /** Apps that are open, and the one in front. */
  readonly open?: ReadonlyArray<HostComputerApp>;
  readonly front?: HostComputerApp | null;
  readonly installed?: ReadonlyArray<string>;
  /** Null when the words belong to the Director, or the call moves on before the turn is taken. */
  readonly interject?: "taken" | "director" | "moved_on";
  /** Set when the board cannot tell who the Director is. */
  readonly noDirector?: boolean;
  /** What the window in front looks like once the keys to close it were pressed. Gone by default. */
  readonly afterClose?: "same" | "other_tab" | "unreadable";
  /** The call was opened again after a restart, and nobody was told yet. */
  readonly cutOff?: boolean;
  /** What a command waits for between its turn coming in and its beginning. */
  readonly wait?: Effect.Effect<void>;
  /** Whose voice the words were in. The owner's, unless this says something else. */
  readonly by?: (text: string) => VoiceLock.WhoSaid["by"];
  /** What somebody else said in a clip that has no words of the owner. */
  readonly anyone?: string;
  /** The window in front when the nth recording comes in. Null when the computer does not say. */
  readonly look?: (nth: number) => Effect.Effect<string | null>;
  /** How many seconds it takes to hear them. */
  readonly anyoneTakes?: number;
  /** Answers before the computer does. Undefined lets the computer answer. */
  readonly answer?: (
    action: HostComputerAction,
    nth: number,
  ) => Effect.Effect<HostComputerResult> | undefined;
}

const makeWorld = (options: Options) => {
  const sent: HostComputerBroker.HostComputerInvokeInput[] = [];
  const looks: Array<HostComputerBroker.HostComputerInvokeInput["device"]> = [];
  const logs: string[] = [];
  const seen = new Map<string, number>();
  const owed: string[] = [];
  const director2 = {
    voiceComputer: options.on ?? true,
    voiceDirectorCall: options.calls ?? true,
    voiceDirectorConversation: options.conversation ?? true,
  };
  let publish: (settings: ServerSettings) => Effect.Effect<unknown> = () =>
    Effect.die("No layer yet.");
  let recording = 0;
  let listened = 0;
  let takes = 0;
  let front = options.front === undefined ? notes : options.front;
  let closed: Options["afterClose"] | "gone" | null = null;
  type Holder = "voice" | "director" | "other";
  let session: { readonly by: Holder; readonly apps: ReadonlyArray<string> } | null = null;
  const used: string[] = [];
  const usedUpTo: number[] = [];
  let isUsed = false;
  let isCutOff = options.cutOff ?? false;
  const director = {
    directorThreadId: ThreadId.make("thread-director"),
    directorName: "Director",
  };
  let isDirectors = options.interject === "director";
  const status = (): HostComputerResult => ({
    _tag: "session",
    state: session ? "active" : "none",
    yours: session?.by === "voice",
    ...(session?.by === "director" ? { sameThread: true } : {}),
    apps: session?.by === "voice" ? session.apps : [],
    message: "",
  });
  const computer = ({
    action,
    ownerStop,
  }: HostComputerBroker.HostComputerInvokeInput): HostComputerResult => {
    switch (action._tag) {
      case "list_apps":
        return {
          _tag: "apps",
          apps: options.open ?? [notes, safari],
          ...(front ? { front: front.id } : {}),
        };
      case "session_status":
        return status();
      case "start_session":
        if (session !== null && session.by !== "voice") return refused("busy");
        session = { by: "voice", apps: action.apps };
        return status();
      case "end_session":
        if (session?.by === "voice" || (ownerStop && session?.by === "director")) session = null;
        return status();
      case "list_installed_apps":
        return {
          _tag: "installed_apps",
          apps: (options.installed ?? ["Notes", "Safari"]).map((name) => ({
            launchId: `launch-${name}`,
            name,
            appId: null,
          })),
          truncated: false,
        };
      case "list_windows":
        return {
          _tag: "windows",
          windows:
            front === null || closed === "gone"
              ? []
              : [
                  {
                    windowId: "window-1",
                    appId: front.id,
                    appName: front.name,
                    title: closed === "unreadable" ? null : closed === "other_tab" ? "Two" : "One",
                    bounds: { x: 0, y: 0, width: 800, height: 600 },
                    focused: true,
                    minimized: false,
                  },
                ],
        };
      case "key":
        if (/[+](?:w|f4)$/.test(action.combo)) closed = options.afterClose ?? "gone";
        return acted;
      default:
        return acted;
    }
  };
  const layer = VoiceComputer.layer.pipe(
    Layer.provide(ComputerPlannerSend.layer),
    Layer.provide(
      Layer.succeed(HostComputerBroker.HostComputerBroker, {
        connect: () => Effect.die("not used"),
        respond: () => Effect.void,
        recordAudit: () => Effect.void,
        listDevices: () => Effect.succeed(options.devices ?? [macBook]),
        invoke: (input) =>
          Effect.suspend(() => {
            if (input.frontWindow) {
              looks.push(input.device);
              const shown = front ? "window-1" : null;
              return (options.look?.(looks.length) ?? Effect.succeed(shown)).pipe(
                Effect.map((id): HostComputerResult => ({
                  _tag: "apps",
                  apps: [],
                  ...(id === null ? {} : { frontWindow: id }),
                })),
              );
            }
            sent.push(input);
            const nth = (seen.get(input.action._tag) ?? 0) + 1;
            seen.set(input.action._tag, nth);
            return options.answer?.(input.action, nth) ?? Effect.sync(() => computer(input));
          }),
      }),
    ),
    Layer.provide(
      Layer.succeed(VoiceDirectorTools.VoiceDirectorTools, {
        turn: () => Effect.die("The Director has no part in this."),
        director: Effect.sync(() => (options.noDirector ? null : director)),
        interject: () =>
          (options.wait ?? Effect.void).pipe(
            Effect.as(
              isDirectors
                ? null
                : {
                    ...director,
                    cutOff: () => {
                      const was = isCutOff;
                      isCutOff = false;
                      return was;
                    },
                    take: () => {
                      takes += 1;
                      return options.interject !== "moved_on";
                    },
                  },
            ),
          ),
        owe: (_callId, sentence) => void owed.push(sentence),
      }),
    ),
    Layer.provide(
      Layer.mock(VoiceLock.VoiceLock)({
        // Every sentence is a recording of its own, unless a test holds on to one.
        whoSaid: (text) =>
          Effect.sync(() => ({
            by: options.by?.(text) ?? "owner",
            recording: ++recording,
            used: isUsed,
          })),
        useWords: (text, upTo) =>
          Effect.sync(() => {
            used.push(text);
            usedUpTo.push(upTo);
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(VoiceConversation.VoiceConversation)({
        wordsOfAnyone: () =>
          Effect.sync(() => {
            listened += 1;
          }).pipe(
            Effect.andThen(Effect.sleep((options.anyoneTakes ?? 0) * 1000)),
            Effect.as(options.anyone ?? ""),
          ),
      }),
    ),
    Layer.provide(
      Layer.succeed(ServerEnvironment, {
        getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-1")),
        getDescriptor: Effect.die("not used"),
      }),
    ),
    Layer.provide(
      Layer.effect(
        ServerSettingsService,
        Effect.gen(function* () {
          const settings = yield* ServerSettingsService;
          const changes = yield* PubSub.unbounded<ServerSettings>();
          publish = (next) => PubSub.publish(changes, next);
          const getSettings = settings.getSettings.pipe(
            Effect.map((all) => ({ ...all, director2: { ...all.director2, ...director2 } })),
          );
          return {
            ...settings,
            getSettings,
            subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
          };
        }),
      ).pipe(Layer.provide(ServerSettingsService.layerTest())),
    ),
    Layer.provide(NodeServices.layer),
    Layer.provideMerge(
      Layer.effectDiscard(TestClock.setTime(Date.parse("2026-12-26T15:00:00.000Z"))),
    ),
    Layer.provideMerge(
      Logger.layer([Logger.make(({ message }) => void logs.push(JSON.stringify(message)))], {
        mergeWithExisting: false,
      }),
    ),
  );
  return {
    layer,
    sent,
    /** The computers asked for their front window when a recording came in, which `sent` leaves out. */
    looks,
    logs,
    tags: () => sent.map(({ action }) => action._tag),
    /** What was asked beyond looking and the session. */
    acts: () =>
      sent
        .map(({ action }) => action)
        .filter(
          ({ _tag }) =>
            ![
              "list_apps",
              "session_status",
              "start_session",
              "end_session",
              "list_installed_apps",
              "list_windows",
            ].includes(_tag),
        ),
    takes: () => takes,
    /** What the Director is to say with its next answer. */
    owed,
    director2,
    listened: () => listened,
    /** The words of which every recording so far counts as used. */
    used,
    /** Until when a recording of them must have come in for that. */
    usedUpTo,
    /** From now on the call is not open to a command, as in a dictation. */
    dictate: () => {
      isDirectors = true;
    },
    /** From now on the server only gets recordings of words that were used already. */
    replay: () => {
      isUsed = true;
    },
    /** Somebody else's session is open on the computer, or nobody's. */
    holds: (by: Holder | null) => {
      session = by === null ? null : { by, apps: [] };
    },
    heldBy: () => session?.by ?? null,
    /** The next sentence comes from the same recording as the last one. */
    sameRecording: () => {
      recording -= 1;
    },
    /** The owner flips switches in Settings. */
    switchTo: (changed: Partial<typeof director2>) =>
      Effect.gen(function* () {
        Object.assign(director2, changed);
        const { getSettings } = yield* ServerSettingsService.pipe(
          Effect.provide(ServerSettingsService.layerTest()),
        );
        const all = yield* getSettings;
        yield* publish({ ...all, director2: { ...all.director2, ...director2 } });
        yield* TestClock.adjust("1 second");
      }).pipe(Effect.orDie),
    bring: (app: HostComputerApp | null) => {
      front = app;
    },
  };
};
type World = ReturnType<typeof makeWorld>;

const callId = "call-0001";
const clip = { audioBase64: "AAAA" };
/** Words of most of a second, whose turn came in 300 ms after the last of them. */
const spoken = { speechMs: 800, transcriptReadyMs: 250, requestSentMs: 300 };
const turnOf = (text: string, extra: Partial<VoiceDirectorTurn> = {}): VoiceDirectorTurn => ({
  callId,
  action: "utterance",
  text,
  deviceId: MAC,
  ...extra,
});

const run = <A>(
  options: Options,
  use: (
    computer: VoiceComputer.VoiceComputer["Service"] & {
      /** Says it as the owner. Null when the Director gets the words. */
      readonly say: (
        text: string,
        extra?: Partial<VoiceDirectorTurn>,
      ) => Effect.Effect<Effect.Success<
        NonNullable<Effect.Success<ReturnType<VoiceComputer.VoiceComputer["Service"]["hear"]>>>
      > | null>;
    },
    world: World,
  ) => Effect.Effect<A>,
) => {
  const world = makeWorld(options);
  return Effect.gen(function* () {
    const computer = yield* VoiceComputer.VoiceComputer;
    let sentences = 0;
    const say = (text: string, extra?: Partial<VoiceDirectorTurn>) =>
      Effect.gen(function* () {
        yield* computer.audioArrived({ isOwner: true });
        yield* TestClock.adjust("300 millis");
        const heard = yield* computer.hear({
          turn: turnOf(text, extra),
          isOwner: true,
          // Two turns with the same times would be one that came in twice.
          timing: { ...spoken, transcriptReadyMs: 100 + (++sentences % 100) },
        });
        // Each sentence takes a moment, as it does in life.
        const answer = heard === null ? null : yield* heard;
        yield* TestClock.adjust("1 second");
        return answer;
      });
    return yield* use({ ...computer, say }, world);
  }).pipe(Effect.provide(world.layer));
};

/** Holds one answer back until it is let go, and tells when it was asked for. */
const makeGate = () => {
  const asked = Deferred.makeUnsafe<void>();
  const go = Deferred.makeUnsafe<void>();
  return {
    asked: Deferred.await(asked),
    open: Deferred.succeed(go, undefined),
    hold: (result: HostComputerResult) =>
      Deferred.succeed(asked, undefined).pipe(
        Effect.andThen(Deferred.await(go)),
        Effect.as(result),
      ),
  };
};

describe("VoiceComputer.hear", () => {
  it.effect("says so instead of doing it twice when a command may have run before", () =>
    run({}, ({ say }, world) =>
      Effect.gen(function* () {
        const reply = yield* say("open Notes", { againAfterMs: 20_000 });
        expect(reply?.speech).toContain("I may already have done that.");
        expect(world.acts()).toEqual([]);
        expect((yield* say("open Notes"))?.speech).toBe("Opening Notes.");
      }),
    ),
  );

  it.effect("does nothing yet when the call was just cut off, and says so once", () =>
    run({ cutOff: true }, ({ say }, world) =>
      Effect.gen(function* () {
        expect((yield* say("open Notes"))?.speech).toBe(CUT_OFF_COMMAND);
        expect(world.acts()).toEqual([]);
        expect((yield* say("open Notes"))?.speech).toBe("Opening Notes.");
      }),
    ),
  );

  it.effect.each([30, 60])(
    "does not repeat a command from before a restart that waited %i seconds for the server",
    (held) =>
      run({}, ({ hear }, world) =>
        Effect.gen(function* () {
          const once = yield* VoiceTurnOnce.make;
          yield* TestClock.adjust(`${held} seconds`);
          const send = (turnId: string, extra: Partial<VoiceDirectorTurn> = {}) =>
            Effect.gen(function* () {
              const claim = yield* once.claim("owner", turnOf("open Notes", { turnId, ...extra }));
              const command = yield* claim.hear(hear({ turn: claim.turn, isOwner: true }));
              const { speech } = yield* claim.reply(command!);
              yield* TestClock.adjust("1 second");
              return speech;
            }).pipe(Effect.orDie);
          expect(yield* send("turn-held", { againAfterMs: 4_000 })).toBe(MAYBE_DONE);
          expect(world.acts()).toEqual([]);
          expect(yield* send("turn-new")).toBe("Opening Notes.");
        }).pipe(Effect.scoped),
      ),
  );

  it.effect("opens an app at once, as the owner, on the computer they speak to", () =>
    run({}, ({ say }, world) =>
      Effect.gen(function* () {
        const reply = yield* say("Could you open Notes please?");
        expect(reply).toMatchObject({
          handled: true,
          speech: "Opening Notes.",
          tool: "computer_command",
          pending: false,
          directorThreadId: "thread-director",
          computer: {
            deviceId: MAC,
            app: "Notes",
            step: "Opening Notes",
            state: "done",
            history: [{ action: "open_app", app: "Notes", outcome: "done" }],
          },
        });
        expect(world.acts()).toEqual([{ _tag: "launch_app", launchId: "launch-Notes" }]);
        for (const input of world.sent)
          expect(input).toMatchObject({
            device: MAC,
            requester: { startedBy: "owner" },
            ownerMessageAt: "2026-12-26T15:00:00.000Z",
          });
        expect(new Set(world.sent.map(({ operationId }) => operationId)).size).toBe(
          world.sent.length,
        );
      }),
    ),
  );

  it.effect("switches, scrolls, closes, types and undoes with fixed actions", () =>
    run({}, ({ say }, world) =>
      Effect.gen(function* () {
        const said: ReadonlyArray<readonly [string, string]> = [
          ["Switch to Safari", "Here is Safari."],
          ["Scroll down", "Scrolled down."],
          ["Undo that", "Undone."],
          ["Type hello there", "Typed."],
          ["Undo that", "Undone."],
          ["Close this window", "Closed the window."],
        ];
        for (const [words, speech] of said) {
          expect((yield* say(words))?.speech, words).toBe(speech);
          world.bring(safari);
        }
        expect(world.acts()).toMatchObject([
          { _tag: "activate_app", appId: safari.id },
          { _tag: "key", combo: "pagedown" },
          { _tag: "key", combo: "pageup" },
          { _tag: "type", text: "hello there" },
          { _tag: "key", combo: "cmd+z" },
          { _tag: "key", combo: "cmd+shift+w" },
        ]);
      }),
    ),
  );

  /** Says it with a recording first, and the turn 300 ms after the last word. */
  const closeBy = (
    { audioArrived, hear }: VoiceComputer.VoiceComputer["Service"],
    words = "Close this window",
    timing: VoiceComputer.VoiceComputerTurn["timing"] = spoken,
  ) =>
    Effect.gen(function* () {
      yield* audioArrived({ isOwner: true });
      yield* TestClock.adjust("300 millis");
      const saying = yield* Effect.forkChild(
        hear({ turn: turnOf(words), isOwner: true, timing }).pipe(
          Effect.flatMap((reply) => reply!),
        ),
      );
      yield* TestClock.adjust("10 seconds");
      return yield* Fiber.join(saying);
    });

  it.effect.each([
    ["Close this window", undefined, "Closed the window."],
    ["Close this tab", undefined, "Closed the tab."],
    ["Close this tab", "other_tab", "Closed the tab."],
    // The app asks about unsaved work, so what was to be closed is still there.
    [
      "Close this window",
      "same",
      "The window is still open. It may be asking you something first.",
    ],
    [
      "Close this window",
      "other_tab",
      "The window is still open. It may be asking you something first.",
    ],
    [
      "Close this tab",
      "same",
      "I'm not sure the tab closed. It may be asking you something first.",
    ],
    [
      "Close this tab",
      "unreadable",
      "I'm not sure the tab closed. It may be asking you something first.",
    ],
  ] as const)('looks whether "%s" worked when it is %s afterwards', ([words, afterClose, speech]) =>
    run(afterClose ? { front: safari, afterClose } : { front: safari }, (computer, world) =>
      Effect.gen(function* () {
        expect((yield* closeBy(computer, words)).speech).toBe(speech);
        expect(world.acts()).toHaveLength(1);
      }),
    ),
  );

  it.effect("does not claim that something closed when it can't see the windows", () =>
    run(
      {
        answer: ({ _tag }) =>
          _tag === "list_windows" ? Effect.succeed(refused("busy")) : undefined,
      },
      ({ say }) =>
        Effect.gen(function* () {
          expect((yield* say("Close this window"))?.speech).toBe(
            "I'm not sure that worked. Please check the screen.",
          );
        }),
    ),
  );

  const windowNow = (windowId: string, title: string): HostComputerResult => ({
    _tag: "windows",
    windows: [
      {
        windowId,
        appId: safari.id,
        appName: safari.name,
        title,
        bounds: { x: 0, y: 0, width: 800, height: 600 },
        focused: true,
        minimized: false,
      },
    ],
  });
  const keysOf = (world: World) =>
    world.sent.flatMap(({ action, askFirst }) =>
      action._tag === "key" ? [[action.combo, askFirst ?? false]] : [],
    );

  it.effect("closes what is in front without a question, because the owner asked for it", () =>
    run({ front: safari }, ({ say }, world) =>
      Effect.gen(function* () {
        expect((yield* say("Close this tab"))?.speech).toBe("Closed the tab.");
        expect(keysOf(world)).toEqual([["cmd+w", false]]);
      }),
    ),
  );

  it.effect.each([
    [
      "it can't be told which window is in front",
      {
        answer: ({ _tag }: HostComputerAction) =>
          _tag === "list_windows" ? Effect.succeed(refused("busy")) : undefined,
      },
    ],
    ["the words are more than three seconds old", { wait: Effect.sleep("4 seconds") }],
    ["another window was in front", { look: () => Effect.succeed("window-2") }],
    ["it did not say what was in front", { look: () => Effect.succeed(null) }],
    ["it never answered what was in front", { look: () => Effect.never }],
    [
      "it took more than half a second to say what was in front",
      { look: () => Effect.succeed("window-1").pipe(Effect.delay("501 millis")) },
    ],
    ["reading what was in front failed", { look: () => Effect.die("The computer is gone.") }],
  ] as const)("has the computer ask before it closes anything when %s", ([, options]) =>
    run({ front: safari, ...options }, (computer, world) =>
      Effect.gen(function* () {
        yield* closeBy(computer);
        expect(keysOf(world)).toEqual([["cmd+shift+w", true]]);
      }),
    ),
  );

  it.effect("does not ask when it said within half a second what was in front", () =>
    run(
      {
        front: safari,
        look: () => Effect.succeed("window-1").pipe(Effect.delay("499 millis")),
      },
      (computer, world) =>
        Effect.gen(function* () {
          yield* closeBy(computer);
          expect(keysOf(world)).toEqual([["cmd+shift+w", false]]);
        }),
    ),
  );

  it.effect.each([
    ["without any timing", undefined],
    ["with a turn sent at no time after the words", { speechMs: 800, requestSentMs: 0 }],
  ] as const)("has the computer ask when nobody knows how old the words are, %s", ([, timing]) =>
    run({ front: safari }, ({ audioArrived, hear }, world) =>
      Effect.gen(function* () {
        yield* audioArrived({ isOwner: true });
        yield* (yield* hear({
          turn: turnOf("Close this window"),
          isOwner: true,
          ...(timing ? { timing } : {}),
        }))!;
        expect(keysOf(world)).toEqual([["cmd+shift+w", true]]);
      }),
    ),
  );

  it.effect("has the computer ask when no recording came in since the words began", () =>
    run({ front: safari }, ({ audioArrived, hear }, world) =>
      Effect.gen(function* () {
        yield* audioArrived({ isOwner: true });
        yield* TestClock.adjust("2 seconds");
        yield* (yield* hear({
          turn: turnOf("Close this window"),
          isOwner: true,
          timing: spoken,
        }))!;
        expect(world.looks).toHaveLength(1);
        expect(keysOf(world)).toEqual([["cmd+shift+w", true]]);
      }),
    ),
  );

  it.effect("has the computer ask when the window changed between two parts of the words", () =>
    run(
      {
        front: safari,
        look: (nth) => Effect.succeed(nth === 1 ? "window-2" : "window-1"),
      },
      (computer, world) =>
        Effect.gen(function* () {
          yield* computer.audioArrived({ isOwner: true });
          yield* TestClock.adjust("500 millis");
          yield* closeBy(computer, undefined, { speechMs: 1_500, requestSentMs: 300 });
          expect(keysOf(world)).toEqual([["cmd+shift+w", true]]);
        }),
    ),
  );

  it.effect.each(["2 seconds", "4 seconds"] as const)(
    "asks before it closes a window that came to the front in the %s after the words",
    (delay) => {
      let front: string | null = "Spoken About";
      const closed: Array<string | null> = [];
      return run(
        {
          front: safari,
          look: () => Effect.sync(() => front),
          wait: Effect.sleep(delay).pipe(
            Effect.andThen(
              Effect.sync(() => {
                front = "Came Later";
              }),
            ),
          ),
          answer: ({ _tag }) => {
            if (_tag === "list_windows")
              return Effect.succeed<HostComputerResult>(
                front === null ? { _tag: "windows", windows: [] } : windowNow(front, front),
              );
            if (_tag !== "key") return undefined;
            closed.push(front);
            front = null;
            return Effect.succeed(acted);
          },
        },
        (computer, world) =>
          Effect.gen(function* () {
            // The yes to the question is what closes it.
            expect((yield* closeBy(computer)).speech).toBe("Closed the window.");
            expect(closed).toEqual(["Came Later"]);
            expect(keysOf(world)).toEqual([["cmd+shift+w", true]]);
          }),
      );
    },
  );

  it.effect("asks when a second try would come more than three seconds after the words", () =>
    run(
      {
        front: safari,
        answer: ({ _tag }, nth) =>
          _tag === "key" && nth === 1
            ? Effect.sleep("4 seconds").pipe(
                Effect.as(
                  refused("human_in_control", { message: "Control changed. Look again first." }),
                ),
              )
            : _tag === "screenshot"
              ? Effect.succeed(acted)
              : undefined,
      },
      (computer, world) =>
        Effect.gen(function* () {
          yield* closeBy(computer);
          expect(keysOf(world)).toEqual([
            ["cmd+shift+w", false],
            ["cmd+shift+w", true],
          ]);
        }),
    ),
  );

  it.effect("leaves it open when the owner says no to that question", () =>
    run(
      {
        answer: ({ _tag }) =>
          _tag === "list_windows"
            ? Effect.succeed(refused("busy"))
            : _tag === "key"
              ? Effect.succeed(refused("denied"))
              : undefined,
      },
      ({ say }, world) =>
        Effect.gen(function* () {
          expect((yield* say("Close this window"))?.speech).toBe("Okay, I left it alone.");
          expect(keysOf(world)).toHaveLength(1);
        }),
    ),
  );

  it.effect.each([
    ["Close this window", windowNow("window-1", "One"), 2],
    ["Close this tab", windowNow("window-1", "One"), 2],
    ["Close this window", windowNow("window-2", "One"), 1],
    ["Close this tab", windowNow("window-1", "Two"), 1],
  ] as const)(
    'tries "%s" again after an interruption only on the same one',
    ([words, now, presses]) =>
      run(
        {
          front: safari,
          answer: ({ _tag }, nth) => {
            if (_tag === "key" && nth === 1)
              return Effect.succeed(
                refused("human_in_control", { message: "Control changed. Look again first." }),
              );
            if (_tag === "list_windows" && nth <= 2)
              return Effect.succeed(nth === 1 ? windowNow("window-1", "One") : now);
            return _tag === "screenshot" ? Effect.succeed(acted) : undefined;
          },
        },
        ({ say }, world) =>
          Effect.gen(function* () {
            const reply = yield* say(words);
            expect(keysOf(world)).toHaveLength(presses);
            if (presses === 1) expect(reply?.speech).toContain("The screen changed");
          }),
      ),
  );

  it.effect("looks at the front window of every enabled computer, for the owner alone", () =>
    Effect.forEach(
      [
        [{ devices: [macBook, officePc] }, true, [MAC, PC]],
        [{ devices: [macBook, { ...officePc, enabled: false }] }, true, [MAC]],
        [{}, false, []],
        [{ on: false }, true, []],
        [{ calls: false }, true, []],
      ] satisfies ReadonlyArray<readonly [Options, boolean, ReadonlyArray<string>]>,
      ([options, isOwner, devices]) =>
        run(options, ({ audioArrived }, world) =>
          Effect.gen(function* () {
            yield* audioArrived({ isOwner });
            yield* TestClock.adjust("1 second");
            expect(world.looks).toEqual(devices);
            expect(world.sent).toEqual([]);
          }),
        ),
    ),
  );

  it.effect("holds nothing up while it looks, and looks once at a time", () =>
    run({ look: () => Effect.never }, ({ audioArrived }, world) =>
      Effect.gen(function* () {
        yield* audioArrived({ isOwner: true });
        yield* TestClock.adjust("300 millis");
        yield* audioArrived({ isOwner: true });
        yield* TestClock.adjust("100 millis");
        expect(world.looks).toHaveLength(1);
        // It gives up on that one after half a second.
        yield* TestClock.adjust("100 millis");
        yield* audioArrived({ isOwner: true });
        yield* TestClock.adjust("1 second");
        expect(world.looks).toHaveLength(2);
      }),
    ),
  );

  it.effect("leaves everything else to the Director, without a word to the computer", () =>
    Effect.forEach(
      [
        [{ on: false }, turnOf("Open Notes"), true],
        [{ calls: false }, turnOf("Open Notes"), true],
        [{}, turnOf("Open Notes"), false],
        [{}, turnOf("Open Notes", { deviceId: undefined }), true],
        [{}, turnOf("Open Notes", { deviceId: PC }), true],
        [{ devices: [{ ...macBook, enabled: false }] }, turnOf("Open Notes"), true],
        [{ interject: "director" }, turnOf("Open Notes"), true],
        [{}, turnOf("Open Notes and write three ideas"), true],
        [{}, turnOf("Should I open Notes?"), true],
        [{}, turnOf("Open Notes", { tapped: "Open Notes" }), true],
        [{}, turnOf("open Notes", { continues: "Should I" }), true],
        [{}, turnOf("Undo that"), true],
        [{}, turnOf("Stop"), true],
        [{}, { callId, action: "check_in", deviceId: MAC }, true],
      ] satisfies ReadonlyArray<readonly [Options, VoiceDirectorTurn, boolean]>,
      ([options, turn, isOwner]) =>
        run(options, ({ hear }, world) =>
          Effect.gen(function* () {
            expect(yield* hear({ turn, isOwner }), JSON.stringify([options, turn])).toBeNull();
            expect(world.sent).toEqual([]);
            expect(world.takes()).toBe(0);
          }),
        ),
    ),
  );

  it.effect("does not act for a streamed reply that is switched off", () =>
    run({ conversation: false }, ({ hear }, world) =>
      Effect.gen(function* () {
        expect(
          yield* hear({ turn: turnOf("Open Notes"), isOwner: true, streamed: true }),
        ).toBeNull();
        expect(world.sent).toEqual([]);
      }),
    ),
  );

  it.effect("does nothing when the call moved on before the turn was taken", () =>
    run({ interject: "moved_on" }, ({ hear }, world) =>
      Effect.gen(function* () {
        expect(yield* hear({ turn: turnOf("Open Notes"), isOwner: true })).toBeNull();
        expect(world.sent).toEqual([]);
      }),
    ),
  );

  it.effect("reads a sentence that came in two parts as one", () =>
    run({}, ({ say }, world) =>
      Effect.gen(function* () {
        expect((yield* say("Notes", { continues: "Open" }))?.speech).toBe("Opening Notes.");
        expect(world.acts()).toHaveLength(1);
      }),
    ),
  );

  it.effect("keeps blocked apps blocked", () =>
    run({ front: mail, open: [mail] }, ({ say }, world) =>
      Effect.gen(function* () {
        for (const words of ["Scroll down", "Type hello", "Close this window"])
          expect((yield* say(words))?.speech, words).toContain("off limits");
        expect(world.acts()).toEqual([]);
        expect(world.tags()).not.toContain("start_session");
      }),
    ),
  );

  it.effect("answers words to type itself when no app is in front", () =>
    run({ front: null }, ({ say }, world) =>
      Effect.gen(function* () {
        const speech = "I can't see which app is in front. Open or switch to one first.";
        expect((yield* say("Type zebra marker nine"))?.speech).toBe(speech);
        expect((yield* say("Scroll down"))?.speech).toBe(speech);
        // Also after an earlier command, when the computer has been used before.
        expect((yield* say("Type zebra marker nine"))?.speech).toBe(speech);
        expect(world.acts()).toEqual([]);
        expect(world.tags()).not.toContain("start_session");
      }),
    ),
  );

  it.effect("never hands words to type to the Director because the call moved on", () =>
    run({ interject: "moved_on" }, ({ say }, world) =>
      Effect.gen(function* () {
        expect(yield* say("Type zebra marker nine")).toMatchObject({ handled: true, speech: "" });
        expect(world.sent).toEqual([]);
      }),
    ),
  );

  it.effect("undoes only what was typed, only while that app is in front", () =>
    run({}, ({ say }, world) =>
      Effect.gen(function* () {
        yield* say("Type hello there");
        world.bring(safari);
        expect((yield* say("Undo that"))?.speech).toContain("another app");
        yield* say("Open Notes");
        expect((yield* say("Undo that"))?.speech).toBe("I can't undo that one.");
        expect(world.acts().map(({ _tag }) => _tag)).toEqual(["type", "launch_app"]);
        // The Director had a turn, so this is about its work.
        expect(yield* say("What is blocked?")).toBeNull();
        expect(yield* say("Undo that")).toBeNull();
      }),
    ),
  );

  it.effect("still knows what to undo after the call checked in by itself", () =>
    run({}, ({ say, hear }) =>
      Effect.gen(function* () {
        yield* say("Type hello there");
        yield* hear({ turn: { callId, action: "check_in", deviceId: MAC }, isOwner: true });
        expect((yield* say("Undo that"))?.speech).toBe("Undone.");
      }),
    ),
  );

  it.effect("uses another computer only when it is named and online", () =>
    Effect.gen(function* () {
      yield* run({ devices: [macBook, officePc] }, ({ say }, world) =>
        Effect.gen(function* () {
          expect((yield* say("Open Notepad on my PC"))?.computer?.deviceId).toBe(PC);
          expect(new Set(world.sent.map(({ device }) => device))).toEqual(new Set([PC]));
        }),
      );
      yield* run({}, ({ say }, world) =>
        Effect.gen(function* () {
          expect((yield* say("Open Notepad on my PC"))?.speech).toContain("not connected");
          expect(world.sent).toEqual([]);
        }),
      );
      yield* run({ devices: [macBook, { ...officePc, enabled: false }] }, ({ say }, world) =>
        Effect.gen(function* () {
          expect((yield* say("Open Notepad on my PC"))?.speech).toContain("switched off");
          expect(world.sent).toEqual([]);
        }),
      );
    }),
  );

  it.effect("says how it went in the owner's words, once, for every kind of answer", () =>
    Effect.forEach(
      [
        [refused("denied"), "nothing_done", "left it alone"],
        [refused("blocked_app"), "nothing_done", "off limits"],
        [
          refused("blocked_app", {
            message:
              "The page changed while it was checked, so nothing was sent. Take a new screenshot first.",
          }),
          "nothing_done",
          "The page changed while I was checking it, so I did nothing.",
        ],
        [refused("not_available", { nothingDone: true }), "nothing_done", "can't reach"],
        [refused("human_in_control"), "waiting", "You're using the computer"],
        [refused("not_available"), "unknown", "not sure"],
        [{ _tag: "acted", verified: false }, "unknown", "not sure"],
      ] satisfies ReadonlyArray<readonly [HostComputerResult, string, string]>,
      ([result, state, words]) =>
        run(
          { answer: (action) => (action._tag === "key" ? Effect.succeed(result) : undefined) },
          ({ say }, world) =>
            Effect.gen(function* () {
              const reply = yield* say("Scroll down");
              const about = JSON.stringify([result, reply]);
              expect(reply?.computer?.state, about).toBe(state);
              expect(reply?.speech, about).toContain(words);
              expect(reply?.speech, about).not.toMatch(/list_devices|screenshot/);
              expect(world.acts(), about).toHaveLength(1);
            }),
        ),
    ),
  );

  it.effect("says so when the app is not on that computer, and gives the computer back", () =>
    run({ installed: ["Safari"], open: [safari], front: safari }, ({ say }, world) =>
      Effect.gen(function* () {
        expect((yield* say("Open Notes"))?.speech).toBe("I couldn't find Notes on that computer.");
        expect(world.tags().at(-1)).toBe("end_session");
        expect(world.acts()).toEqual([]);
      }),
    ),
  );

  it.effect("stops waiting for a slow computer, and does not start a second command", () => {
    const gate = makeGate();
    return run(
      { answer: (action) => (action._tag === "launch_app" ? gate.hold(acted) : undefined) },
      ({ hear, say }, world) =>
        Effect.gen(function* () {
          const heard = yield* hear({ turn: turnOf("Open Notes"), isOwner: true });
          const waiting = yield* Effect.forkChild(heard!);
          yield* gate.asked;
          yield* TestClock.adjust("5 seconds");
          const reply = yield* Fiber.join(waiting);
          expect(reply.computer?.state).toBe("working");
          expect((yield* say("Scroll down"))?.speech).toBe("I'm still opening Notes.");
          expect(world.acts()).toHaveLength(1);
          yield* gate.open;
          yield* TestClock.adjust("1 second");
          const next = yield* say("Scroll down");
          expect(next?.computer?.history).toMatchObject([
            { action: "scroll", outcome: "done" },
            { action: "open_app", outcome: "done" },
          ]);
        }),
    );
  });

  it.effect("keeps the last five, newest first", () =>
    run({}, ({ say }) =>
      Effect.gen(function* () {
        yield* say("Open Notes");
        for (let i = 0; i < 5; i += 1) yield* say("Scroll down");
        const history = (yield* say("Type hello"))?.computer?.history ?? [];
        expect(history.map(({ action }) => action)).toEqual([
          "type",
          "scroll",
          "scroll",
          "scroll",
          "scroll",
        ]);
      }),
    ),
  );

  it.effect("is not left busy by a fault", () =>
    run(
      {
        answer: (action, nth) =>
          action._tag === "launch_app" && nth === 1 ? Effect.die("broken") : undefined,
      },
      ({ say }) =>
        Effect.gen(function* () {
          expect((yield* say("Open Notes"))?.computer?.state).toBe("unknown");
          expect((yield* say("Open Notes"))?.computer?.state).toBe("done");
        }),
    ),
  );
});

describe("Stop", () => {
  const steps = [
    ["Open Notes", "list_apps"],
    ["Open Notes", "session_status"],
    ["Open Notes", "start_session"],
    ["Open Notes", "list_installed_apps"],
    ["Open Notes", "launch_app"],
    ["Switch to Safari", "activate_app"],
    ["Scroll down", "start_session"],
    ["Scroll down", "key"],
    ["Close this window", "key"],
  ] as const satisfies ReadonlyArray<readonly [string, HostComputerAction["_tag"]]>;

  it.effect.each(steps)('ends "%s" while it waits for %s', ([words, at]) => {
    const gate = makeGate();
    const late: HostComputerResult =
      at === "start_session"
        ? { _tag: "session", state: "active", yours: true, apps: ["Notes"], message: "" }
        : at === "list_apps"
          ? { _tag: "apps", apps: [notes, safari], front: notes.id }
          : at === "session_status"
            ? { _tag: "session", state: "none", yours: false, apps: [], message: "" }
            : at === "list_installed_apps"
              ? {
                  _tag: "installed_apps",
                  apps: [{ launchId: "launch-Notes", name: "Notes", appId: null }],
                  truncated: false,
                }
              : acted;
    return run(
      {
        answer: (action, nth) => (action._tag === at && nth === 1 ? gate.hold(late) : undefined),
      },
      ({ hear, say }, world) =>
        Effect.gen(function* () {
          const heard = yield* hear({ turn: turnOf(words), isOwner: true });
          const waiting = yield* Effect.forkChild(heard!);
          yield* gate.asked;
          yield* TestClock.adjust("1 second");
          const before = world.sent.length;
          expect((yield* say("Stop"))?.speech).toBe("Stopped.");
          // The command's own turn ends without a word, before the computer answered.
          const ended = yield* Fiber.join(waiting);
          expect(ended).toMatchObject({ speech: "", computer: { state: "stopped" } });
          expect(world.sent.slice(before)).toMatchObject([
            { action: { _tag: "end_session" }, ownerStop: true },
          ]);
          yield* gate.open;
          yield* TestClock.adjust("1 second");
          // The late answer leads to nothing, at most to ending what had only just started.
          const after = world.sent.slice(before).map(({ action }) => action._tag);
          expect(after.filter((tag) => tag !== "end_session")).toEqual([]);
          const next = yield* say("Scroll down");
          expect(next?.computer?.history.map(({ outcome }) => outcome)).toContain("stopped");
          expect(next?.speech).toBe("Scrolled down.");
        }),
    );
  });

  it.effect("acts on the words so far, and answers when the turn is over", () => {
    const gate = makeGate();
    return run(
      { answer: (action) => (action._tag === "launch_app" ? gate.hold(acted) : undefined) },
      ({ hear, hearEarly, say }, world) =>
        Effect.gen(function* () {
          yield* hear({ turn: turnOf("Open Notes"), isOwner: true });
          yield* gate.asked;
          yield* TestClock.adjust("1 second");
          const early = (text: string, isOwner = true) =>
            hearEarly({ clip, heard: { text }, isOwner });
          yield* early("Stop", false);
          yield* early("Open Safari");
          expect(world.tags()).not.toContain("end_session");
          yield* early("Stop");
          yield* TestClock.adjust("1 second");
          expect(world.sent.at(-1)).toMatchObject({
            action: { _tag: "end_session" },
            ownerStop: true,
          });
          expect((yield* say("Stop"))?.speech).toBe("Stopped.");
          yield* gate.open;
        }),
    );
  });

  it.effect("works for a session that is only open, and only once", () =>
    run({}, ({ say }, world) =>
      Effect.gen(function* () {
        yield* say("Open Notes");
        expect((yield* say("Never mind, stop"))?.speech).toBe("Stopped.");
        expect(world.sent.at(-1)).toMatchObject({ ownerStop: true });
        const { history } = (yield* say("Scroll down"))!.computer!;
        yield* say("Stop");
        // With nothing of its own left to stop, it is for the Director and what that has open.
        expect(yield* say("Stop")).toBeNull();
        expect((yield* say("Scroll down"))?.computer?.history).toHaveLength(history.length + 2);
      }),
    ),
  );

  it.effect("ends the session and still reaches the Director after a turn with it", () =>
    run({}, ({ say }, world) =>
      Effect.gen(function* () {
        yield* say("Open Notes");
        yield* say("What is blocked?");
        expect(yield* say("Stop")).toBeNull();
        expect(world.sent.at(-1)).toMatchObject({ ownerStop: true });
      }),
    ),
  );

  it.effect("makes words from before it do nothing, however late they come in", () =>
    run({}, ({ hear, say }, world) =>
      Effect.gen(function* () {
        yield* say("Open Notes");
        yield* say("Stop");
        const count = world.sent.length;
        const late = yield* hear({
          turn: turnOf("Scroll down"),
          isOwner: true,
          timing: { requestSentMs: 5_000 },
        });
        expect((yield* late!).speech).toBe("");
        expect(world.sent).toHaveLength(count);
      }),
    ),
  );
});

describe("the end of a call", () => {
  it.effect("gives the computer back, which is no Stop", () =>
    run({}, ({ say, hear }, world) =>
      Effect.gen(function* () {
        yield* say("Open Notes");
        yield* hear({ turn: { callId: "call-0002", action: "end" }, isOwner: true });
        yield* TestClock.adjust("1 second");
        expect(world.tags()).not.toContain("end_session");
        yield* hear({ turn: { callId, action: "end" }, isOwner: false });
        yield* TestClock.adjust("1 second");
        expect(world.tags()).not.toContain("end_session");
        expect(yield* hear({ turn: { callId, action: "end" }, isOwner: true })).toBeNull();
        yield* TestClock.adjust("1 second");
        expect(world.sent.at(-1)?.action._tag).toBe("end_session");
        expect(world.sent.at(-1)?.ownerStop).toBeUndefined();
      }),
    ),
  );
});

describe("whose voice it is", () => {
  const SET_UP = "I can't use your computer until I know your voice. Say learn my voice to start.";

  it.effect("does nothing for a voice that is not surely the owner's, and leaves the words", () =>
    Effect.forEach(
      [
        ["unknown", []],
        ["not_set_up", [SET_UP]],
        ["new_voice", ["I'm still getting to know your voice. I can do that from our next call."]],
        [
          "unclear",
          [
            "I wasn't sure that was your voice, so I left your computer alone. A longer sentence helps.",
          ],
        ],
      ] as const,
      ([by, sentences]) =>
        run({ by: () => by }, ({ say }, world) =>
          Effect.gen(function* () {
            for (const words of ["Open Notes", "Type hello there", "Scroll down"])
              expect(yield* say(words), `${by}: ${words}`).toBeNull();
            expect(world.sent).toEqual([]);
            expect(world.takes()).toBe(0);
            expect([...new Set(world.owed)]).toEqual(sentences);
          }),
        ),
    ),
  );

  it.effect("says that a long recording was too long to be sure, and leaves the words", () => {
    const TOO_LONG =
      "That was too long for me to be sure it was you. Say the command on its own, in under fifteen seconds.";
    const NOT_SURE =
      "I wasn't sure that was your voice, so I left your computer alone. A longer sentence helps.";
    return Effect.forEach(
      [
        ["too_long", TOO_LONG],
        ["unclear", NOT_SURE],
      ] as const,
      ([by, sentence]) =>
        run({ by: () => by }, ({ audioArrived, hear }, world) =>
          Effect.gen(function* () {
            yield* audioArrived({ isOwner: true });
            yield* TestClock.adjust("300 millis");
            const turn = turnOf("Type hello there");
            expect(yield* hear({ turn, isOwner: true, timing: spoken })).toBeNull();
            expect(world.sent).toEqual([]);
            expect(world.owed, by).toEqual([sentence]);
          }),
        ),
    );
  });

  it.effect("asks for the owner's voice in both halves of a sentence", () =>
    Effect.forEach(["Open", "Notes"], (weak) =>
      run({ by: (text) => (text === weak ? "unclear" : "owner") }, ({ say }, world) =>
        Effect.gen(function* () {
          expect(yield* say("Notes", { continues: "Open" })).toBeNull();
          expect(world.sent).toEqual([]);
        }),
      ),
    ),
  );

  it.effect("says nothing about voices when the words are no command, or the switch is off", () =>
    Effect.gen(function* () {
      yield* run({ by: () => "not_set_up" }, ({ say }, world) =>
        Effect.gen(function* () {
          yield* say("What is blocked?");
          expect(world.owed).toEqual([]);
        }),
      );
      yield* run({ by: () => "not_set_up", on: false }, ({ say }, world) =>
        Effect.gen(function* () {
          yield* say("Open Notes");
          expect(world.owed).toEqual([]);
        }),
      );
    }),
  );

  it.effect("goes by the Director's own rule on who is spoken to", () =>
    run({}, ({ say }, world) =>
      Effect.gen(function* () {
        for (const words of ["Mike, open Notes", "Open Notes, Mike"])
          expect(yield* say(words), words).toBeNull();
        expect(world.sent).toEqual([]);
        for (const words of ["Open Notes", "Director, open Notes", "Open Notes, Director"])
          expect((yield* say(words))?.speech, words).toBe("Opening Notes.");
      }),
    ),
  );
});

describe("the same turn again", () => {
  const timing = { speechMs: 900, transcriptReadyMs: 300, requestSentMs: 320 };

  it.effect("runs once and gets the first answer, also while the first is still running", () => {
    const gate = makeGate();
    return run(
      { answer: (action) => (action._tag === "launch_app" ? gate.hold(acted) : undefined) },
      ({ hear }, world) =>
        Effect.gen(function* () {
          const input = { turn: turnOf("Open Notes"), isOwner: true, timing };
          const first = yield* Effect.forkChild(
            Effect.flatten(Effect.map(hear(input), (it) => it!)),
          );
          yield* gate.asked;
          world.sameRecording();
          const second = yield* Effect.forkChild(
            Effect.flatten(Effect.map(hear(input), (it) => it!)),
          );
          yield* gate.open;
          const replies = [yield* Fiber.join(first), yield* Fiber.join(second)];
          expect(replies[0]?.speech).toBe("Opening Notes.");
          expect(replies[1]).toEqual(replies[0]);
          // Much later, when the recording is forgotten and only the times tell.
          yield* TestClock.adjust("20 seconds");
          world.sameRecording();
          expect(yield* (yield* hear(input))!).toEqual(replies[0]);
          expect(world.acts()).toHaveLength(1);
          expect(world.takes()).toBe(1);
        }),
    );
  });

  it.effect("tells it by the recording when no times came with it", () =>
    run({}, ({ say }, world) =>
      Effect.gen(function* () {
        yield* say("Scroll down");
        world.sameRecording();
        expect((yield* say("Scroll down"))?.speech).toBe("Scrolled down.");
        expect(world.acts()).toHaveLength(1);
        // Said once more, it is a new command.
        expect((yield* say("Scroll down"))?.speech).toBe("Scrolled down.");
        expect(world.acts()).toHaveLength(2);
      }),
    ),
  );

  it.effect("does not run one recording again on another call", () =>
    run({}, ({ say }, world) =>
      Effect.gen(function* () {
        yield* say("Scroll down");
        world.sameRecording();
        expect(yield* say("Scroll down", { callId: "call-0002" })).toBeNull();
        expect(world.acts()).toHaveLength(1);
      }),
    ),
  );

  it.effect("uses up every recording of the words, once the command really runs", () =>
    run({ by: (text) => (text === "Open Notes" ? "unknown" : "owner") }, ({ say }, world) =>
      Effect.gen(function* () {
        yield* say("Open Notes");
        yield* say("What is blocked?");
        expect(world.used).toEqual([]);
        yield* say("Scroll down");
        expect(world.used).toEqual(["Scroll down"]);
      }),
    ),
  );

  it.effect("counts a recording as used only when it came in before the turn did", () =>
    run({ wait: Effect.sleep("300 millis") }, ({ hear }, world) =>
      Effect.gen(function* () {
        const arrived = yield* Clock.currentTimeMillis;
        const heard = yield* hear({ turn: turnOf("Scroll down"), isOwner: true }).pipe(
          Effect.forkChild,
        );
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(heard);
        expect(world.used).toEqual(["Scroll down"]);
        expect(world.usedUpTo).toEqual([arrived]);
      }),
    ),
  );

  it.effect("does not undo twice when the same words come in from another recording", () =>
    run({}, ({ say, hear }, world) =>
      Effect.gen(function* () {
        yield* say("Scroll down");
        const first = yield* say("Undo that");
        const count = world.acts().length;
        world.replay();
        const late = { ...timing, speechMs: 1 };
        const again = yield* hear({ turn: turnOf("Undo that"), isOwner: true, timing: late });
        expect((yield* again!).speech).toBe(first?.speech);
        const other = turnOf("Undo that", { callId: "call-0002" });
        expect(yield* hear({ turn: other, isOwner: true, timing: late })).toBeNull();
        expect(world.acts()).toHaveLength(count);
      }),
    ),
  );

  it.effect("is forgotten when the switch is turned off", () =>
    run({}, ({ hear, say }, world) =>
      Effect.gen(function* () {
        const input = { turn: turnOf("Scroll down"), isOwner: true, timing };
        yield* (yield* hear(input))!;
        yield* world.switchTo({ voiceComputer: false });
        expect(yield* hear(input)).toBeNull();
        yield* world.switchTo({ voiceComputer: true });
        expect((yield* say("Scroll up"))?.speech).toBe("Scrolled up.");
      }),
    ),
  );

  it.effect("answers a repeated Stop the same way", () =>
    run({}, ({ say }, world) =>
      Effect.gen(function* () {
        yield* say("Open Notes");
        expect((yield* say("Stop typing"))?.speech).toBe("Stopped.");
        const count = world.sent.length;
        world.sameRecording();
        expect((yield* say("Stop typing"))?.speech).toBe("Stopped.");
        expect(world.sent).toHaveLength(count);
      }),
    ),
  );
});

describe("Stop, by anyone and in any words", () => {
  const stops = (world: World) => world.sent.filter(({ ownerStop }) => ownerStop === true).length;

  it.effect("needs no known voice", () =>
    run({ by: (text) => (text === "Stop" ? "unknown" : "owner") }, ({ say }, world) =>
      Effect.gen(function* () {
        yield* say("Open Notes");
        expect((yield* say("Stop"))?.speech).toBe("Stopped.");
        expect(stops(world)).toBe(1);
      }),
    ),
  );

  it.effect("is heard from somebody else whose words are kept from the call", () =>
    run({ anyone: "Hey, stop that!" }, ({ say, hearEarly }, world) =>
      Effect.gen(function* () {
        const other = { clip, heard: { text: "", speaker: "other" as const }, isOwner: true };
        // With nothing going on, nobody listens to them.
        yield* hearEarly(other);
        expect(world.listened()).toBe(0);
        yield* say("Open Notes");
        yield* hearEarly({ ...other, isOwner: false });
        expect(stops(world)).toBe(0);
        yield* hearEarly(other);
        yield* TestClock.adjust("1 second");
        expect(stops(world)).toBe(1);
        // Words that came through are judged as they are, whoever said them.
        yield* say("Open Notes");
        yield* hearEarly({ ...other, heard: { text: "Stop", speaker: "other" } });
        yield* TestClock.adjust("1 second");
        expect(stops(world)).toBe(2);
      }),
    ),
  );

  it.effect.each([
    "Stop typing",
    "Stop, Director",
    "Stop right now",
    "Stop it, Director",
    "Stop, okay?",
    "Cancel",
    "Hold on",
    "Can you stop",
    "Please halt",
    "I said stop",
    "Wait",
    "That's enough",
    "Never mind",
  ])('ends an open session on "%s"', (words) =>
    run({}, ({ say }, world) =>
      Effect.gen(function* () {
        yield* say("Open Notes");
        expect((yield* say(words))?.speech).toBe("Stopped.");
        expect(stops(world)).toBe(1);
      }),
    ),
  );

  it.effect("leaves a command alone that was given after it", () =>
    run({ anyone: "Hey, stop that!", anyoneTakes: 2 }, ({ say, hearEarly }, world) =>
      Effect.gen(function* () {
        const other = { clip, heard: { text: "", speaker: "other" as const }, isOwner: true };
        yield* say("Open Notes");
        const listening = yield* Effect.forkChild(hearEarly(other));
        yield* TestClock.adjust("1 second");
        yield* say("Open Safari");
        yield* Fiber.join(listening);
        expect(stops(world)).toBe(0);
        // What runs when they say it does stop, however long it takes to hear them.
        const again = yield* Effect.forkChild(hearEarly(other));
        yield* TestClock.adjust("2 seconds");
        yield* Fiber.join(again);
        expect(stops(world)).toBe(1);
      }),
    ),
  );

  it.effect("is heard from somebody else who speaks over the owner", () =>
    run({ anyone: "Scroll down. No, stop!" }, ({ say, hearEarly }, world) =>
      Effect.gen(function* () {
        const owner = (text: string) => ({
          clip,
          heard: { text, speaker: "owner" as const },
          isOwner: true,
        });
        yield* hearEarly(owner("Scroll down"));
        expect(world.listened()).toBe(0);
        yield* say("Open Notes");
        yield* hearEarly(owner("Scroll down"));
        yield* TestClock.adjust("1 second");
        expect(stops(world)).toBe(1);
        // The owner's own "stop" needs no second look.
        yield* say("Open Notes");
        yield* hearEarly(owner("Stop"));
        yield* TestClock.adjust("1 second");
        expect(stops(world)).toBe(2);
        expect(world.listened()).toBe(1);
      }),
    ),
  );

  it.effect("does not mistake words to type for a stop, unless something still runs", () => {
    const gate = makeGate();
    return run(
      {
        answer: (action, nth) =>
          action._tag === "launch_app" && nth === 2 ? gate.hold(acted) : undefined,
      },
      ({ say, hear, hearEarly }, world) =>
        Effect.gen(function* () {
          const words = "Type I can't stop smiling";
          yield* say("Open Notes");
          yield* hearEarly({ clip, heard: { text: words }, isOwner: true });
          expect((yield* say(words))?.computer?.state).toBe("done");
          expect(world.acts().at(-1)).toMatchObject({ _tag: "type" });
          expect(stops(world)).toBe(0);
          yield* hear({ turn: turnOf("Open Notes"), isOwner: true });
          yield* gate.asked;
          yield* TestClock.adjust("1 second");
          yield* hearEarly({ clip, heard: { text: words }, isOwner: true });
          expect(yield* say(words)).toMatchObject({ handled: true, speech: "" });
          expect(stops(world)).toBe(1);
          yield* gate.open;
        }),
    );
  });

  it.effect.each([
    ["in one piece", "Type I can't stop smiling", undefined],
    ["in two pieces", "stop smiling", "Type I can't"],
  ] as const)(
    "keeps words to type from the Director when they stop a command, %s",
    ([, text, continues]) => {
      const gate = makeGate();
      return run(
        { answer: (action) => (action._tag === "launch_app" ? gate.hold(acted) : undefined) },
        ({ say, hear }, world) =>
          Effect.gen(function* () {
            yield* hear({ turn: turnOf("Open Notes"), isOwner: true });
            yield* gate.asked;
            yield* TestClock.adjust("1 second");
            const reply = yield* say(text, continues ? { continues } : {});
            expect(reply).toMatchObject({ handled: true, speech: "" });
            expect(stops(world)).toBe(1);
            expect(world.acts().map(({ _tag }) => _tag)).toEqual(["launch_app"]);
            yield* gate.open;
          }),
      );
    },
  );

  it.effect("also gives a longer sentence to the Director, and means nothing when idle", () =>
    run({}, ({ say }, world) =>
      Effect.gen(function* () {
        expect(yield* say("Cancel")).toBeNull();
        yield* say("Open Notes");
        expect(yield* say("Stop by the store tomorrow")).toBeNull();
        expect(stops(world)).toBe(1);
        expect(yield* say("Hold on")).toBeNull();
        expect(stops(world)).toBe(1);
      }),
    ),
  );

  it.effect("works without a computer of its own in the turn", () =>
    run({}, ({ say }, world) =>
      Effect.gen(function* () {
        yield* say("Open Notes");
        const reply = yield* say("Stop", { deviceId: undefined });
        expect(reply?.speech).toBe("Stopped.");
        expect(reply?.computer).toBeUndefined();
        expect(stops(world)).toBe(1);
      }),
    ),
  );

  it.effect("works when it was heard early and the turn names no computer", () =>
    run({}, ({ say, hearEarly }, world) =>
      Effect.gen(function* () {
        yield* say("Open Notes");
        yield* hearEarly({ clip, heard: { text: "Stop" }, isOwner: true });
        expect((yield* say("Stop", { deviceId: undefined }))?.speech).toBe("Stopped.");
        expect(stops(world)).toBe(1);
      }),
    ),
  );

  it.effect("cannot be outrun by a time that the browser made up", () =>
    run({}, ({ hear, say }, world) =>
      Effect.gen(function* () {
        const heard = yield* hear({
          turn: turnOf("Open Notes"),
          isOwner: true,
          timing: { requestSentMs: 3_600_000 },
        });
        yield* heard!;
        expect(world.sent[0]?.ownerMessageAt).toBe("2026-12-26T14:59:55.000Z");
        yield* TestClock.adjust("1 second");
        yield* hear({ turn: turnOf("Stop"), isOwner: true, timing: { requestSentMs: 3_600_000 } });
        yield* TestClock.adjust("1 second");
        expect(world.sent.at(-1)).toMatchObject({
          ownerStop: true,
          ownerMessageAt: "2026-12-26T14:59:56.000Z",
        });
        yield* TestClock.adjust("10 seconds");
        expect((yield* say("Scroll down"))?.speech).toBe("Scrolled down.");
      }),
    ),
  );
});

describe("the switch turned off", () => {
  it.effect.each([{ voiceComputer: false }, { voiceDirectorCall: false }])(
    "gives an open computer back, %o",
    (changed) =>
      run({}, ({ say }, world) =>
        Effect.gen(function* () {
          yield* say("Open Notes");
          yield* world.switchTo({});
          expect(world.tags()).not.toContain("end_session");
          yield* world.switchTo(changed);
          expect(world.sent.at(-1)?.action._tag).toBe("end_session");
          expect(yield* say("Scroll down")).toBeNull();
        }),
      ),
  );

  it.effect("stops the command that runs, and Stop still works right after", () => {
    const gate = makeGate();
    return run(
      { answer: (action) => (action._tag === "launch_app" ? gate.hold(acted) : undefined) },
      ({ hear, say }, world) =>
        Effect.gen(function* () {
          const heard = yield* hear({ turn: turnOf("Open Notes"), isOwner: true });
          const waiting = yield* Effect.forkChild(heard!);
          yield* gate.asked;
          yield* world.switchTo({ voiceComputer: false });
          expect((yield* Fiber.join(waiting)).computer?.state).toBe("stopped");
          expect(world.sent.at(-1)).toMatchObject({ ownerStop: true });
          yield* gate.open;
          yield* world.switchTo({ voiceComputer: true });
          yield* say("Scroll down");
          // Off again, and "stop" comes in before the server heard of it.
          yield* Effect.sync(() => void Object.assign(world.director2, { voiceComputer: false }));
          expect((yield* say("Stop"))?.speech).toBe("Stopped.");
          expect(world.sent.at(-1)).toMatchObject({ ownerStop: true });
        }),
    );
  });
});

describe("giving the computer back", () => {
  const ends = (world: World) => world.tags().filter((tag) => tag === "end_session").length;

  it.effect("keeps it a few seconds for the next command, and then no longer", () =>
    run({}, ({ say }, world) =>
      Effect.gen(function* () {
        yield* say("Open Notes");
        yield* TestClock.adjust("3 seconds");
        yield* say("Scroll down");
        yield* TestClock.adjust("3 seconds");
        expect(ends(world)).toBe(0);
        expect(world.tags().filter((tag) => tag === "start_session")).toHaveLength(1);
        yield* TestClock.adjust("2 seconds");
        expect(ends(world)).toBe(1);
        expect(world.sent.at(-1)?.ownerStop).toBeUndefined();
        expect(world.heldBy()).toBeNull();
        yield* TestClock.adjust("5 minutes");
        expect(ends(world)).toBe(1);
      }),
    ),
  );

  it.effect.each([
    ["words", turnOf("Fill in the form on my Mac")],
    ["a tap", turnOf("Yes", { tapped: "a card" })],
  ] as const)("does it at once when the Director takes the next turn, by %s", ([, turn]) =>
    run({}, ({ say, hear }, world) =>
      Effect.gen(function* () {
        yield* say("Open Notes");
        expect(world.heldBy()).toBe("voice");
        // Another call's turn is about something else.
        yield* hear({ turn: { ...turn, callId: "call-0002" }, isOwner: true });
        yield* TestClock.adjust("1 millis");
        expect(world.heldBy()).toBe("voice");
        expect(yield* hear({ turn, isOwner: true })).toBeNull();
        yield* TestClock.adjust("1 millis");
        expect(world.heldBy()).toBeNull();
        expect(world.sent.at(-1)?.ownerStop).toBeUndefined();
      }),
    ),
  );

  it.effect("lets a command that waits for the owner's screen finish first", () => {
    const gate = makeGate();
    return run(
      { answer: (action) => (action._tag === "launch_app" ? gate.hold(acted) : undefined) },
      ({ hear }, world) =>
        Effect.gen(function* () {
          yield* hear({ turn: turnOf("Open Notes"), isOwner: true });
          yield* gate.asked;
          yield* hear({ turn: turnOf("What is blocked?"), isOwner: true });
          yield* TestClock.adjust("3 minutes");
          expect(ends(world)).toBe(0);
          yield* gate.open;
          yield* TestClock.adjust("1 millis");
          expect(ends(world)).toBe(1);
        }),
    );
  });
});

describe("while the Director has the computer", () => {
  it.effect("says so in one sentence, and works again after Stop", () =>
    run({}, ({ say }, world) =>
      Effect.gen(function* () {
        world.holds("director");
        for (const words of ["Open Notes", "Scroll down"])
          expect((yield* say(words))?.speech).toBe("The Director is using the computer right now.");
        expect(world.acts()).toEqual([]);
        expect(world.heldBy()).toBe("director");
        // The Director hears it too, for whatever else it is doing.
        expect(yield* say("Stop")).toBeNull();
        expect(world.heldBy()).toBeNull();
        expect(world.sent.at(-1)).toMatchObject({ ownerStop: true });
        expect((yield* say("Open Notes"))?.speech).toBe("Opening Notes.");
      }),
    ),
  );

  it.effect("stops it on every computer, whoever says so, without a command before", () =>
    run({ devices: [macBook, officePc], by: () => "unknown" }, ({ say }, world) =>
      Effect.gen(function* () {
        world.holds("director");
        expect(yield* say("Stop", { deviceId: undefined })).toBeNull();
        expect(world.heldBy()).toBeNull();
        expect(world.sent.map(({ device, ownerStop }) => [device, ownerStop])).toEqual([
          [MAC, true],
          [PC, true],
        ]);
      }),
    ),
  );

  it.effect("stops it also while the call is not open to a command", () =>
    run({ devices: [macBook, officePc], interject: "director" }, ({ say }, world) =>
      Effect.gen(function* () {
        for (const words of ["Stop", "Never mind, stop"]) {
          world.holds("director");
          expect(yield* say(words)).toBeNull();
          expect(world.heldBy()).toBeNull();
        }
        expect(world.sent.at(-1)).toMatchObject({
          ownerStop: true,
          scope: { threadId: "thread-director" },
        });
      }),
    ),
  );

  it.effect("stops it in the thread of an earlier command when the board does not answer", () =>
    run({ devices: [macBook, officePc], noDirector: true }, ({ say }, world) =>
      Effect.gen(function* () {
        yield* say("Open Notes");
        yield* TestClock.adjust("10 seconds");
        world.dictate();
        world.holds("director");
        const before = world.sent.length;
        expect(yield* say("Stop")).toBeNull();
        expect(world.heldBy()).toBeNull();
        expect(
          world.sent.slice(before).map(({ device, scope }) => [device, scope.threadId]),
        ).toEqual([
          [MAC, "thread-director"],
          [PC, "thread-director"],
        ]);
      }),
    ),
  );

  it.effect("leaves the computer alone when spoken commands are off", () =>
    run({ on: false }, ({ say }, world) =>
      Effect.gen(function* () {
        world.holds("director");
        expect(yield* say("Stop")).toBeNull();
        expect(world.sent).toEqual([]);
      }),
    ),
  );

  it.effect("does not take another agent for the Director", () =>
    run({}, ({ say }, world) =>
      Effect.gen(function* () {
        world.holds("other");
        expect((yield* say("Open Notes"))?.speech).toBe(
          "Another agent is using this computer right now.",
        );
      }),
    ),
  );
});

describe("what is kept and said", () => {
  it.effect("logs times and names of apps, never the words", () =>
    run({}, ({ hear }, world) =>
      Effect.gen(function* () {
        const heard = yield* hear({
          turn: turnOf("Type zebra marker nine"),
          isOwner: true,
          timing: { transcriptReadyMs: 300, requestSentMs: 320 },
        });
        const reply = yield* heard!;
        yield* TestClock.adjust("1 second");
        expect(world.acts()).toMatchObject([{ _tag: "type", text: "zebra marker nine" }]);
        const logged = world.logs.join("\n");
        expect(logged).toContain("Voice computer command timing");
        expect(logged).toContain('"transcriptReadyMs":300');
        expect(logged).toContain('"sentMs":320');
        expect(logged.toLowerCase()).not.toContain("zebra");
        expect(JSON.stringify(reply).toLowerCase()).not.toContain("zebra");
        expect(world.sent.filter(({ action }) => action._tag === "start_session")).toHaveLength(1);
        expect(
          JSON.stringify(world.sent.filter(({ action }) => action._tag !== "type")).toLowerCase(),
        ).not.toContain("zebra");
      }),
    ),
  );

  it.effect("never says something that is a command itself", () =>
    run({ devices: [macBook, officePc] }, ({ say }) =>
      Effect.gen(function* () {
        for (const words of [
          "Open Notes",
          "Switch to Safari",
          "Scroll down",
          "Scroll to the top",
          "Type hello",
          "Undo that",
          "Close this tab",
          "Close this window",
          "Undo that",
          "Open Notepad on my PC",
          "Stop",
        ]) {
          const speech = (yield* say(words))?.speech ?? "";
          for (const part of [speech, ...speech.split(/(?<=\.)\s/)]) {
            expect(readStop(part, "busy") !== null, part).toBe(false);
            expect(readComputerCommand(part), part).toBeNull();
          }
        }
      }),
    ),
  );
});
