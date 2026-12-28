import {
  ThreadId,
  type EnvironmentId,
  type HostComputerApp,
  type HostWindow,
  type HostComputerDevice,
  type HostComputerDeviceId,
  type VoiceComputerAction,
  type VoiceComputerOutcome,
  type VoiceComputerState,
  type VoiceComputerStep,
  type VoiceDirectorReply,
  type VoiceDirectorStreamInput,
  type VoiceDirectorTurn,
  type VoiceLocalTranscribeInput,
  type VoiceTurnEndAnswer,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { ServerEnvironment } from "../environment/ServerEnvironment.ts";
import * as HostComputerBroker from "../mcp/HostComputerBroker.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { readComputerCommand, readStop, type ComputerCommand } from "./ComputerCommands.ts";
import {
  answerWithoutModel,
  checkPlannerAction,
  type PlannerAction,
  type PlannerScreen,
} from "./ComputerPlannerActions.ts";
import * as ComputerPlannerSend from "./ComputerPlannerSend.ts";
import { FAILED, MOVED, NO_FRONT, NO_VOICE, UNSURE, WHY } from "./ComputerSentences.ts";
import * as VoiceConversation from "./VoiceConversation.ts";
import { CUT_OFF_COMMAND, MAYBE_DONE } from "./voiceCallBack.ts";
import { isSaidToDirector } from "./voiceDirectorListener.ts";
import * as VoiceDirectorTools from "./VoiceDirectorTools.ts";
import * as VoiceLock from "./VoiceLock.ts";

/**
 * Computer commands said on a Director call, done at once and without any model. The words that are
 * no such command go to the Director as they always did. A planner for longer requests will use the
 * same computers, sessions and Stop.
 *
 * A command needs the owner's own voice, as this server heard it. Stop needs nobody's: whoever says
 * it, in whatever words, on any call of the owner, it ends everything.
 */

export interface VoiceComputerTurn {
  readonly turn: VoiceDirectorTurn;
  /** From `isOwnerSession`. A paired guest may talk to the Director and never drives a computer. */
  readonly isOwner: boolean;
  /** The reply is streamed, which has its own switch. */
  readonly streamed?: boolean;
  readonly timing?: VoiceDirectorStreamInput["timing"];
}

export class VoiceComputer extends Context.Service<
  VoiceComputer,
  {
    /**
     * Null when the words are for the Director. Otherwise the command is already on its way, and
     * the inner effect waits for what to say about it. Dropping that one does not stop the command.
     */
    readonly hear: (
      input: VoiceComputerTurn,
    ) => Effect.Effect<Effect.Effect<VoiceDirectorReply> | null>;
    /**
     * A recording of the call came in, and nothing is written down yet. Notes which window is in
     * front, without holding anything up, so that "close this window" can tell whether the one it
     * finds later is the one that was meant.
     */
    readonly audioArrived: (input: { readonly isOwner: boolean }) => Effect.Effect<void>;
    /**
     * What was just written down, before it is a turn or when it never becomes one because somebody
     * else said it. Only "stop" does anything here.
     */
    readonly hearEarly: (input: {
      readonly clip: VoiceLocalTranscribeInput;
      readonly heard: Pick<VoiceTurnEndAnswer, "text" | "speaker">;
      readonly isOwner: boolean;
    }) => Effect.Effect<void>;
  }
>()("t3/voice/VoiceComputer") {}

const HISTORY = 5;
/** Longer than this and the reply says what is happening instead of how it went. */
const PATIENCE = "4 seconds";
/** The whole turn that began with an early "stop" comes in within this time. */
const EARLY_STOP_MS = 10_000;
/** No turn is on its way for longer. The browser's word is not taken for more. */
const MAX_SENT_MS = 5_000;
/** A computer is kept this long after a command, so that the next one is quick. */
const KEEP = "5 seconds";
/** As many answers are kept for turns that come in twice. */
const ANSWERS = 10;

/** Said when the keys to close something were pressed and it is there all the same. */
const STILL_OPEN = {
  window: "The window is still open. It may be asking you something first.",
  tab: "I'm not sure the tab closed. It may be asking you something first.",
};
/** How often it is looked at after the keys, and the pause in between. A window fades out first. */
const CLOSE_LOOKS = 8;
const CLOSE_PAUSE = "250 millis";
/** Longer after the words than this, the computer asks before it closes anything. */
const SAME_FRONT_MS = 3_000;
/** As many looks at the window in front are kept for each computer. */
const LOOKS = 5;
/**
 * A look that takes longer counts as one that saw nothing, so the computer asks. It says what is in
 * front when it answers, and that long after the words it may be something else.
 */
const LOOK_PATIENCE = "500 millis";
/** Named by the looks from before the first command. They open no session and show nothing. */
const NO_THREAD = ThreadId.make("voice-front-window");

/** The requests that only prepare. Everything else is the command itself. */
const PREPARES = new Set<string>([
  "list_apps",
  "session_status",
  "list_installed_apps",
  "list_windows",
  "start_session",
  "end_session",
  "screenshot",
]);

interface Ending {
  readonly outcome: VoiceComputerOutcome;
  readonly say: string;
}

/** The turn that said "stop" answers for it. */
const STOPPED: Ending = { outcome: "stopped", say: "" };
const UNKNOWN: Ending = { outcome: "unknown", say: UNSURE };

/** One command, from hearing it to its end. */
interface Run {
  readonly callId: string;
  readonly action: VoiceComputerAction;
  readonly command: ComputerCommand;
  /** The app it is about: the named one, or the one that turned out to be in front. */
  app: string | null;
  /** The id of that front app, so "undo that" can tell whether it is still in front. */
  frontId: string | null;
  outcome: VoiceComputerOutcome;
  readonly at: string;
  readonly ending: Deferred.Deferred<Ending>;
}

/** Which window was in front when a recording came in. Null when that could not be told. */
interface FrontLook {
  readonly at: number;
  readonly window: Deferred.Deferred<HostWindow["windowId"] | null>;
}

/** What voice commands have going on one computer. */
interface Machine {
  readonly deviceId: HostComputerDeviceId;
  /** Goes up at every Stop. What began under an earlier number does nothing more. */
  generation: number;
  running: Run | null;
  /** Whether a control session is open. The desktop app keeps those of voice commands apart. */
  session: boolean;
  threadId: ThreadId | null;
  /** The latest command. Its session ends a moment after it, or when its call goes on without. */
  last: Run | null;
  /** Until this is done, an earlier command or Stop is still talking to the computer. */
  settled: Deferred.Deferred<void> | null;
  history: ReadonlyArray<VoiceComputerStep>;
  /** The newest first. */
  looks: ReadonlyArray<FrontLook>;
}

/** The latest computer turn of a call, by the computer the person speaks to. */
interface Latest {
  readonly callId: string;
  /** Null after a Stop. */
  readonly run: Run | null;
}

type Heard = Effect.Success<ReturnType<VoiceComputer["Service"]["hear"]>>;

/** What a turn got, for when the same turn comes in again. */
interface Answer {
  readonly callId: string;
  readonly text: string;
  readonly times: string | null;
  readonly recording: number | null;
  /** `dropped` when it ended before it was decided. */
  readonly result: Deferred.Deferred<Heard | "dropped">;
}

const spokenAtOf = (now: number, timing: VoiceComputerTurn["timing"]) =>
  now - Math.min(Math.max(timing?.requestSentMs ?? 0, 0), MAX_SENT_MS);

const same = (one: string, other: string) =>
  one.trim().toLowerCase() === other.trim().toLowerCase();

const osOf = ({ os }: HostComputerDevice): PlannerScreen["os"] =>
  os === "mac" ? "macos" : "windows";

/** All that is known of the screen without reading it. The desktop app judges what is really there. */
const screenOf = (os: PlannerScreen["os"], app: string): PlannerScreen => ({
  os,
  app,
  title: "",
  elements: [],
  truncated: false,
  windows: [],
});

const BROWSERS = /\b(?:safari|chrome|firefox|edge|brave)\b/i;

const undoKey = (os: PlannerScreen["os"]) => (os === "macos" ? "cmd+z" : "ctrl+z");

/** The keys for a command, or null when it is not done with keys. */
const keysFor = (
  command: ComputerCommand,
  os: PlannerScreen["os"],
  app: string,
  undone: Run | null,
): string | null => {
  const mac = os === "macos";
  switch (command.action) {
    case "scroll":
      if (command.to === "down") return "pagedown";
      if (command.to === "up") return "pageup";
      if (command.to === "top") return mac ? "home" : "ctrl+home";
      return mac ? "end" : "ctrl+end";
    case "close_window":
      if (command.what === "tab") return mac ? "cmd+w" : "ctrl+w";
      if (mac) return BROWSERS.test(app) ? "cmd+shift+w" : "cmd+w";
      return /\bexplorer\b/i.test(app) ? "ctrl+w" : "alt+f4";
    case "undo":
      if (undone?.command.action === "scroll")
        return undone.command.to === "down" ? "pageup" : "pagedown";
      return undoKey(os);
    default:
      return null;
  }
};

/** Fixed words around an app's name. Never what was said, typed or on the screen. */
const stepOf = (action: VoiceComputerAction, app: string | null): string => {
  const inApp = app === null ? "" : ` in ${app}`;
  switch (action) {
    case "open_app":
      return `Opening ${app ?? "an app"}`;
    case "switch_app":
      return `Switching to ${app ?? "an app"}`;
    case "type":
      return `Typing${inApp}`;
    case "scroll":
      return `Scrolling${inApp}`;
    case "close_window":
      return `Closing the window${inApp}`;
    case "undo":
      return `Undoing${inApp}`;
    case "stop":
      return "Stopped";
  }
};

const stillAt = ({ action, app }: Run): string => {
  const step = stepOf(action, app);
  return `I'm still ${step.charAt(0).toLowerCase()}${step.slice(1)}.`;
};

const doneWords = (command: ComputerCommand): string => {
  switch (command.action) {
    case "open_app":
      return `Opening ${command.app.label}.`;
    case "switch_app":
      return `Here is ${command.app.label}.`;
    case "type":
      return "Typed.";
    case "scroll":
      return command.to === "down" || command.to === "up"
        ? `Scrolled ${command.to}.`
        : `This is the ${command.to}.`;
    case "close_window":
      return command.what === "tab" ? "Closed the tab." : "Closed the window.";
    case "undo":
      return "Undone.";
  }
};

const nothing = (say: string): Ending => ({ outcome: "nothing_done", say });

/** How a command that did not simply work ended, in the owner's words. */
const endingOf = (
  outcome: Exclude<ComputerPlannerSend.ComputerOutcome, { kind: "done" }>,
): Ending => {
  switch (outcome.kind) {
    case "asked":
      return { outcome: "asked", say: outcome.say };
    case "waiting":
      return { outcome: "waiting", say: "You're using the computer, so I left it alone." };
    case "unknown":
      return UNKNOWN;
    case "nothing_done":
      return outcome.why === "stopped" ? STOPPED : nothing(WHY[outcome.why] ?? FAILED);
  }
};

/** `request` is what the owner asked for in so many words. Only that goes without a question. */
const checkOn = (
  os: PlannerScreen["os"],
  app: string,
  action: PlannerAction,
  request?: string | undefined,
) => checkPlannerAction(action, screenOf(os, app), { shown: [], request });

interface Stopped {
  readonly at: number;
  readonly on: ReadonlySet<HostComputerDeviceId>;
}
const NOT_STOPPED: Stopped = { at: Number.NEGATIVE_INFINITY, on: new Set() };

const make = Effect.gen(function* () {
  const sender = yield* ComputerPlannerSend.ComputerPlannerSend;
  const broker = yield* HostComputerBroker.HostComputerBroker;
  const settings = yield* ServerSettingsService;
  const lock = yield* VoiceLock.VoiceLock;
  const conversation = yield* VoiceConversation.VoiceConversation;
  const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
  const environmentId: EnvironmentId = yield* (yield* ServerEnvironment).getEnvironmentId;
  const scope = yield* Effect.scope;

  const machines = new Map<HostComputerDeviceId, Machine>();
  const latest = new Map<HostComputerDeviceId, Latest>();
  let answers: ReadonlyArray<Answer> = [];
  /** The computers of a "stop" that was heard before its turn came in. */
  let stoppedEarly = NOT_STOPPED;
  /** Goes up when the owner turns this off. A command from before that does not begin any more. */
  let switchedOff = 0;
  /** When the owner last said stop. Words from before that are too late. */
  let stopSaidAt = Number.NEGATIVE_INFINITY;

  const machineOf = (deviceId: HostComputerDeviceId): Machine => {
    const known = machines.get(deviceId);
    if (known) return known;
    const fresh: Machine = {
      deviceId,
      generation: 0,
      running: null,
      session: false,
      threadId: null,
      last: null,
      settled: null,
      history: [],
      looks: [],
    };
    machines.set(deviceId, fresh);
    return fresh;
  };

  const remember = (machine: Machine, step: VoiceComputerStep, replaces?: VoiceComputerStep) => {
    const others = machine.history.filter((one) => one !== replaces);
    machine.history = [step, ...others].slice(0, HISTORY);
  };

  const stateOf = (machine: Machine, run: Run | null, outcome: VoiceComputerOutcome) => ({
    deviceId: machine.deviceId,
    app: run?.app ?? null,
    step: stepOf(run?.action ?? "stop", run?.app ?? null),
    state: outcome,
    history: machine.history,
  });

  const replyWith = (
    speech: string,
    { directorThreadId, directorName }: VoiceDirectorTools.Interjection,
    computer?: VoiceComputerState,
  ): VoiceDirectorReply => ({
    handled: true,
    speech,
    tool: "computer_command",
    screen: null,
    pending: false,
    directorThreadId,
    directorName,
    ...(computer ? { computer } : {}),
  });

  /** Waits until nothing from before is still talking to this computer. */
  const settle = ({ settled }: Machine) => (settled ? Deferred.await(settled) : Effect.void);

  /** Runs `talk` in the background. What is asked of this computer later waits for it. */
  const talkTo = (machine: Machine, talk: Effect.Effect<void>) =>
    Effect.suspend(() => {
      const settled = Deferred.makeUnsafe<void>();
      machine.settled = settled;
      return talk.pipe(
        Effect.ensuring(
          Effect.suspend(() => {
            if (machine.settled === settled) machine.settled = null;
            return Deferred.succeed(settled, undefined);
          }),
        ),
        Effect.forkIn(scope),
        Effect.asVoid,
      );
    });

  const targetOf = (
    machine: Machine,
    threadId: ThreadId,
    ownerMessageAt: number,
    onSend?: ComputerPlannerSend.ComputerTarget["onSend"],
  ): ComputerPlannerSend.ComputerTarget => {
    const { generation } = machine;
    return {
      environmentId,
      threadId,
      deviceId: machine.deviceId,
      ownerMessageAt: DateTime.formatIso(DateTime.makeUnsafe(ownerMessageAt)),
      isStopped: () => machine.generation !== generation,
      ...(onSend ? { onSend } : {}),
    };
  };

  const isToType = (text: string) => readComputerCommand(text, [])?.action === "type";

  const isBusy = (machine: Machine) => machine.running !== null || machine.session;

  /** What `readStop` makes of these words now. */
  const stopIn = (text: string, now: number) => {
    const all = [...machines.values()];
    const isRunning = all.some(({ running }) => running) || now - stoppedEarly.at <= EARLY_STOP_MS;
    // With nothing left to stop, "type I can't stop smiling" is what it says.
    const isOpen = all.some(({ session }) => session) && !isToType(text);
    return readStop(text, isRunning || isOpen ? "busy" : undefined);
  };

  /** Ends what runs on one computer, and its session. It overtakes everything else. */
  const stopOne = Effect.fnUntraced(function* (
    machine: Machine,
    threadId: ThreadId,
    saidAt: number,
  ) {
    const { running } = machine;
    machine.generation += 1;
    machine.running = null;
    machine.session = false;
    const target = targetOf(machine, threadId, saidAt);
    remember(machine, {
      action: "stop",
      app: running?.app ?? null,
      outcome: "stopped",
      at: target.ownerMessageAt,
    });
    if (running) yield* Deferred.succeed(running.ending, STOPPED);
    // What comes next waits for this and for what the computer is still doing, or this Stop could
    // end that one.
    const before = settle(machine);
    yield* talkTo(machine, sender.stop(target).pipe(Effect.andThen(before)));
  });

  /** Gives a computer back once nothing runs on it. That is no Stop. */
  const giveBack = (machine: Machine, threadId: ThreadId, now: number) => {
    if (!isBusy(machine)) return Effect.void;
    const target = targetOf(machine, threadId, now);
    const end = Effect.suspend(() => {
      if (!machine.session || target.isStopped()) return Effect.void;
      machine.session = false;
      return sender.end(target).pipe(Effect.asVoid);
    });
    return talkTo(machine, settle(machine).pipe(Effect.andThen(end)));
  };

  /** Gives it back a moment after this command, unless another one came. */
  const giveBackLater = Effect.fnUntraced(function* (
    machine: Machine,
    threadId: ThreadId,
    run: Run,
  ) {
    yield* settle(machine);
    yield* Effect.sleep(KEEP);
    if (machine.last === run) yield* giveBack(machine, threadId, yield* Clock.currentTimeMillis);
  });

  /** Ends every voice command and its session. Tells on which computers there were any. */
  const stopAll = Effect.fn("VoiceComputer.stopAll")(function* (
    saidAt: number,
    isMeant: (machine: Machine) => boolean = () => true,
  ) {
    const stopped = new Set<HostComputerDeviceId>();
    stopSaidAt = Math.max(stopSaidAt, saidAt);
    for (const machine of machines.values()) {
      if (machine.threadId === null || !isBusy(machine) || !isMeant(machine)) continue;
      stopped.add(machine.deviceId);
      yield* stopOne(machine, machine.threadId, saidAt);
    }
    return stopped;
  });

  /**
   * The Director had this turn, or the call is over. "Undo that" is not about a computer now, and
   * the computers go back at once, so that the Director can use them.
   */
  const letGo = Effect.fn("VoiceComputer.letGo")(function* (callId: string, now: number) {
    for (const [deviceId, last] of latest) if (last.callId === callId) latest.delete(deviceId);
    for (const machine of machines.values())
      if (machine.threadId !== null && machine.last?.callId === callId)
        yield* giveBack(machine, machine.threadId, now);
  });

  const switchOff = Effect.fn("VoiceComputer.switchOff")(function* () {
    switchedOff += 1;
    answers = [];
    const now = yield* Clock.currentTimeMillis;
    for (const machine of machines.values()) {
      if (machine.threadId === null) continue;
      if (machine.running) yield* stopOne(machine, machine.threadId, now);
      else yield* giveBack(machine, machine.threadId, now);
    }
  });

  /** Everything a running command needs to know. */
  interface Job {
    readonly machine: Machine;
    readonly os: PlannerScreen["os"];
    readonly target: ComputerPlannerSend.ComputerTarget;
    readonly run: Run;
    readonly spokenAt: number;
    /** When the words began. Null when the client did not say when they were spoken. */
    readonly speechFrom: number | null;
  }
  type Seen = Extract<ComputerPlannerSend.ComputerLook, { kind: "seen" }>;

  /** `cover`, and a note that a session is open. Tells whether it had to be started. */
  const cover = Effect.fnUntraced(function* (
    { machine, target }: Job,
    look: Seen,
    apps: ReadonlyArray<string>,
  ) {
    const had =
      look.session.yours && look.session.apps.some((name) => apps.some((app) => same(app, name)));
    const covered = yield* sender.cover(target, look, apps);
    if (covered.kind === "done" && !target.isStopped()) {
      machine.session = true;
    }
    return { covered, started: !had };
  });

  const openApp = Effect.fn("VoiceComputer.openApp")(function* (
    job: Job,
    command: Extract<ComputerCommand, { action: "open_app" | "switch_app" }>,
  ) {
    const { os, target } = job;
    const names = os === "macos" ? command.app.mac : command.app.windows;
    const checks = names.map((app) => ({
      app,
      check: checkOn(os, app, { action: "launch_app", app }),
    }));
    const refused = checks.find(({ check }) => !check.ok && check.refusal !== "needs_confirmation");
    if (refused && !refused.check.ok) return endingOf({ kind: "nothing_done", why: "blocked_app" });
    const look = yield* sender.look(target);
    if (look.kind !== "seen") return endingOf(look);
    const running = look.apps.find((app) => names.some((name) => same(name, app.name)));
    const { covered } = yield* cover(job, look, running ? [running.id, running.name] : names);
    if (covered.kind !== "done") return endingOf(covered);
    const done: Ending = { outcome: "done", say: doneWords(command) };
    const activate = Effect.fnUntraced(function* (app: HostComputerApp) {
      const outcome = yield* sender.activate(target, app.id);
      return outcome.kind === "done" ? done : endingOf(outcome);
    });
    if (running && command.action === "switch_app") return yield* activate(running);
    for (const { app, check } of checks) {
      const outcome = yield* sender.send(target, check, {
        screen: screenOf(os, app),
        shown: [],
        appId: app,
      });
      if (outcome.kind === "done") return done;
      if (outcome.kind !== "nothing_done" || outcome.why !== "app_not_found")
        return endingOf(outcome);
    }
    if (running) return yield* activate(running);
    // A session for an app that is not there is of no use to anyone.
    if (job.machine.session && !target.isStopped()) {
      job.machine.session = false;
      yield* sender.end(target);
    }
    return nothing(`I couldn't find ${command.app.label} on that computer.`);
  });

  /**
   * The one window that was in front from the first word until now, as far as anybody looked. Null
   * when there was another one in between, or when a look or the time of the words is missing.
   */
  const frontSinceWords = Effect.fnUntraced(function* ({ machine, speechFrom }: Job) {
    if (speechFrom === null) return null;
    const looks = machine.looks.filter(({ at }) => at >= speechFrom);
    const seen = new Set(yield* Effect.forEach(looks, ({ window }) => Deferred.await(window)));
    return seen.size === 1 ? [...seen][0]! : null;
  });

  const inFront = Effect.fn("VoiceComputer.inFront")(function* (job: Job, undone: Run | null) {
    const { os, target, run, spokenAt } = job;
    const { command } = run;
    const first = yield* sender.look(target);
    if (first.kind !== "seen") return endingOf(first);
    const { front } = first;
    if (front === null) return nothing(NO_FRONT);
    if (undone?.command.action === "type" && undone.frontId !== front.id)
      return nothing("That was in another app, so I left it alone.");
    run.app = front.name;
    run.frontId = front.id;
    const screen = screenOf(os, front.name);
    const offLimits = answerWithoutModel(screen);
    if (offLimits?.action === "ask") return endingOf({ kind: "asked", say: offLimits.say });
    const { covered, started } = yield* cover(job, first, [front.id, front.name]);
    if (covered.kind !== "done") return endingOf(covered);

    /** Null while the same app is in front. After a question on the screen it may need to come back. */
    const comeBack = Effect.fnUntraced(function* (mayActivate: boolean) {
      const look = yield* sender.look(target);
      if (look.kind !== "seen") return endingOf(look);
      if (look.front?.id === front.id) return null;
      if (look.front !== null || !mayActivate) return nothing(MOVED);
      const back = yield* sender.activate(target, front.id);
      return back.kind === "done" ? null : endingOf(back);
    });
    const keys = keysFor(command, os, front.name, undone);
    const act = (request?: string) =>
      command.action === "type"
        ? sender.type(target, command.text)
        : keys === null
          ? Effect.succeed<ComputerPlannerSend.ComputerOutcome>({
              kind: "nothing_done",
              why: "unsupported_action",
            })
          : sender.send(target, checkOn(os, front.name, { action: "press_keys", keys }, request), {
              screen,
              shown: [],
              appId: front.id,
            });

    const windows = sender
      .send(target, checkOn(os, front.name, { action: "list_windows" }), {
        screen,
        shown: [],
        appId: front.id,
      })
      .pipe(
        Effect.map((listed) =>
          listed.kind === "done" && listed.result._tag === "windows" ? listed.result.windows : null,
        ),
      );
    const windowInFront = windows.pipe(
      Effect.map((all) => all?.find((one) => one.focused && same(one.appId, front.id)) ?? null),
    );
    /** An app may ask about unsaved work instead of closing, so the keys alone prove nothing. */
    const howItClosed = Effect.fnUntraced(function* (what: "window" | "tab", open: HostWindow) {
      for (let nth = 1; nth <= CLOSE_LOOKS && !target.isStopped(); nth++) {
        const now = yield* windows;
        if (now === null) return UNKNOWN;
        const left = now.find(({ windowId }) => windowId === open.windowId);
        // Behind a tab is another one, and the window then has the title of that.
        const isOther = open.title !== null && left?.title && left.title !== open.title;
        if (left === undefined || (what === "tab" && isOther))
          return { outcome: "done", say: doneWords(command) } satisfies Ending;
        if (nth < CLOSE_LOOKS) yield* Effect.sleep(CLOSE_PAUSE);
      }
      return { outcome: "unknown", say: STILL_OPEN[what] } satisfies Ending;
    });

    if (started) {
      const lost = yield* comeBack(true);
      if (lost !== null) return lost;
    }
    const what = command.action === "close_window" ? command.what : null;
    const meant = what === null ? null : yield* frontSinceWords(job);
    const closing = what === null ? null : yield* windowInFront;
    // The owner's own words are the yes to closing what they saw in front. Where that can't be told,
    // or another window came up since, or it took too long, the computer asks.
    const isMeant = closing !== null && closing.windowId === meant;
    const press = Clock.currentTimeMillis.pipe(
      Effect.flatMap((now) =>
        act(isMeant && now - spokenAt <= SAME_FRONT_MS ? `Close this ${what}` : undefined),
      ),
    );
    let outcome = yield* press;
    if (outcome.kind === "nothing_done" && outcome.why === "screen_changed") {
      const lost = yield* comeBack(false);
      if (lost !== null) return lost;
      if (closing !== null) {
        const now = yield* windowInFront;
        const isSame = now?.windowId === closing.windowId;
        if (!isSame || (what === "tab" && now.title !== closing.title)) return nothing(MOVED);
      }
      outcome = yield* press;
    }
    if (outcome.kind !== "done") return endingOf(outcome);
    if (what !== null) return closing === null ? UNKNOWN : yield* howItClosed(what, closing);
    return { outcome: "done", say: doneWords(command) } satisfies Ending;
  });

  /** What the last command left to undo, or the sentence that says there is nothing. */
  const readUndo = (last: Run): Run | string => {
    if (last.outcome !== "done") return "There is nothing to undo.";
    const { command } = last;
    if (command.action === "type") return last;
    if (command.action === "scroll" && (command.to === "down" || command.to === "up")) return last;
    return "I can't undo that one.";
  };

  /** The computer a command is for, or why there is none. */
  const pickDevice = (
    on: string | null,
    own: HostComputerDevice,
    devices: ReadonlyArray<HostComputerDevice>,
  ): HostComputerDevice | string => {
    if (on === null) return own;
    const fits = devices.filter((device) => device.os === on || same(device.deviceName, on));
    const found = fits.find((device) => device.deviceId === own.deviceId) ?? fits[0];
    if (found === undefined) return "That computer is not connected right now.";
    if (fits.length > 1 && found.deviceId !== own.deviceId)
      return "More than one computer fits that. Which one do you mean, by its name?";
    return found.enabled ? found : "Control of that computer is switched off in Settings.";
  };

  const storedSettings = settings.getSettings.pipe(
    Effect.map(({ director2 }) => director2),
    Effect.option,
  );

  const isOn = Effect.fnUntraced(function* (streamed: boolean | undefined) {
    const director2 = Option.getOrNull(yield* storedSettings);
    if (!director2?.voiceComputer || !director2.voiceDirectorCall) return false;
    return !streamed || director2.voiceDirectorConversation;
  });

  const hearStop = Effect.fn("VoiceComputer.hearStop")(function* (
    { deviceId, callId, continues }: VoiceDirectorTurn,
    text: string,
    says: "only" | "more",
    now: number,
    spokenAt: number,
    on: boolean,
  ) {
    const early = now - stoppedEarly.at <= EARLY_STOP_MS ? stoppedEarly : NOT_STOPPED;
    stoppedEarly = NOT_STOPPED;
    const stopped = new Set([...early.on, ...(yield* stopAll(spokenAt))]);
    if (stopped.size === 0 && !on) return null;
    const interjection = (yield* tools.interject?.(callId, text) ?? Effect.succeed(null)) ?? null;
    // The Director's own agent may have one of the computers, and only the desktop app knows. It
    // must let go whatever the call is doing, so this does not depend on the interjection.
    const director = interjection ?? (on && tools.director ? yield* tools.director : null);
    const directorThreadId =
      director?.directorThreadId ??
      [...machines.values()].find(({ threadId }) => threadId !== null)?.threadId ??
      null;
    if (on && directorThreadId !== null) {
      for (const device of yield* broker.listDevices(environmentId)) {
        if (!device.enabled || stopped.has(device.deviceId)) continue;
        const machine = machineOf(device.deviceId);
        const target = targetOf(machine, directorThreadId, spokenAt);
        yield* talkTo(machine, sender.stop(target).pipe(Effect.andThen(settle(machine))));
      }
    }
    if (says === "more") {
      // Words to type stop a command as well, but they are never for the Director.
      const isTyped = isToType(text) || (continues && isToType(`${continues.trim()} ${text}`));
      return isTyped && interjection !== null ? Effect.succeed(replyWith("", interjection)) : null;
    }
    if (stopped.size === 0) return null;
    // After anything else than a computer command, "stop" may be meant for the Director as well.
    const mine = [...latest].filter(([, last]) => last.callId === callId);
    if (mine.length === 0) return null;
    if (interjection === null || !interjection.take()) return null;
    for (const [id] of mine) latest.set(id, { callId, run: null });
    const state = deviceId ? stateOf(machineOf(deviceId), null, "stopped") : undefined;
    return Effect.succeed(replyWith("Stopped.", interjection, state));
  });

  const hearCommand = Effect.fn("VoiceComputer.hearCommand")(function* (
    { turn, timing }: VoiceComputerTurn,
    deviceId: HostComputerDeviceId,
    text: string,
    now: number,
    who: VoiceLock.WhoSaid,
  ) {
    const offs = switchedOff;
    const devices = yield* broker.listDevices(environmentId);
    const own = devices.find((device) => device.deviceId === deviceId);
    if (!own?.enabled) return null;

    const last = latest.get(deviceId);
    const mine = last?.callId === turn.callId ? last : undefined;
    const names = devices.map((device) => device.deviceName);
    const before = turn.continues?.trim();
    // The end of a sentence is no command by itself: "should I", "open Notes".
    const whole = before ? readComputerCommand(`${before} ${text}`, names) : null;
    const isApart = !before || (mine !== undefined && readComputerCommand(before, names) !== null);
    const command = whole ?? (isApart ? readComputerCommand(text, names) : null);
    if (command === null) return null;
    // The Director's own rule on who is spoken to. Words to type may name anyone.
    if (command.action !== "type" && !isSaidToDirector(whole ? `${before} ${text}` : text))
      return null;
    // Without a command before it, "undo that" is about something on the board.
    if (command.action === "undo" && !mine) return null;
    const spokenAt = spokenAtOf(now, timing);
    const spokenTo = timing?.requestSentMs === undefined ? undefined : spokenAt;
    const interjection =
      (yield* tools.interject?.(turn.callId, text, spokenTo) ?? Effect.succeed(null)) ?? null;
    if (interjection === null) return null;
    const { by } =
      whole !== null && before && who.by === "owner" ? yield* lock.whoSaid(before) : who;
    if (by !== "owner") {
      const why = NO_VOICE[by];
      if (why !== undefined) tools.owe?.(turn.callId, why);
      return null;
    }

    const recognisedAt = yield* Clock.currentTimeMillis;
    // Words to type are never for the Director, also when the call has moved on meanwhile.
    const movedOn = () =>
      command.action === "type" ? Effect.succeed(replyWith("", interjection)) : null;
    const say = (sentence: string, machine?: Machine, run: Run | null = null) =>
      interjection.take()
        ? Effect.succeed(
            replyWith(
              sentence,
              interjection,
              machine && run ? stateOf(machine, run, run.outcome) : undefined,
            ),
          )
        : movedOn();

    const device = pickDevice("on" in command ? command.on : null, own, devices);
    if (typeof device === "string") return say(device);
    const wasCutOff = interjection.cutOff?.() ?? false;
    if (turn.againAfterMs !== undefined) return say(MAYBE_DONE);
    if (wasCutOff) return say(CUT_OFF_COMMAND);
    const machine = machineOf(device.deviceId);
    // Said before the last Stop and heard only now.
    if (spokenAt < stopSaidAt) return say("");
    if (machine.running) return say(stillAt(machine.running), machine, machine.running);
    let undone: Run | null = null;
    if (command.action === "undo" && mine) {
      const found = mine.run === null ? "There is nothing to undo." : readUndo(mine.run);
      if (typeof found === "string") return say(found);
      undone = found;
    }

    let firstRequestAt: number | null = null;
    let sentAt: number | null = null;
    const clock = yield* Clock.Clock;
    const target = targetOf(machine, interjection.directorThreadId, spokenAt, (tag) => {
      const at = clock.currentTimeMillisUnsafe();
      firstRequestAt ??= at;
      if (!PREPARES.has(tag)) sentAt ??= at;
    });
    const ending = yield* Deferred.make<Ending>();
    // From here to `talkTo` nothing waits, so no other turn can come in between.
    if (target.isStopped() || spokenAt < stopSaidAt || offs !== switchedOff) return say("");
    if (machine.running) return say(stillAt(machine.running), machine, machine.running);
    if (!interjection.take()) return movedOn();
    const run: Run = {
      callId: turn.callId,
      action: command.action,
      command,
      app: "app" in command ? command.app.label : null,
      frontId: null,
      outcome: "working",
      at: target.ownerMessageAt,
      ending,
    };
    machine.running = run;
    machine.threadId = interjection.directorThreadId;
    machine.last = run;
    latest.set(deviceId, { callId: turn.callId, run });
    const started: VoiceComputerStep = {
      action: run.action,
      app: run.app,
      outcome: "working",
      at: run.at,
    };
    remember(machine, started);

    const job: Job = {
      machine,
      os: osOf(device),
      target,
      run,
      spokenAt,
      speechFrom: timing && timing.requestSentMs > 0 ? spokenAt - (timing.speechMs ?? 0) : null,
    };
    const work = Effect.gen(function* () {
      const result =
        command.action === "open_app" || command.action === "switch_app"
          ? yield* openApp(job, command)
          : yield* inFront(job, undone);
      const receiptAt = yield* Clock.currentTimeMillis;
      // A Stop has already ended it, whatever the computer still says.
      const ended = target.isStopped() ? STOPPED : result;
      run.outcome = ended.outcome;
      if (!target.isStopped()) {
        machine.running = null;
        remember(machine, { ...started, app: run.app, outcome: ended.outcome }, started);
      }
      yield* Deferred.succeed(ending, ended);
      const since = (at: number | null) => (at === null ? null : Math.round(at - spokenAt));
      yield* Effect.logInfo("Voice computer command timing", {
        action: run.action,
        app: run.app,
        outcome: ended.outcome,
        fromSpeechEnd: timing !== undefined,
        transcriptReadyMs: timing?.transcriptReadyMs ?? null,
        arrivedMs: since(now),
        recognisedMs: since(recognisedAt),
        firstRequestMs: since(firstRequestAt),
        sentMs: since(sentAt),
        receiptMs: since(receiptAt),
      });
    }).pipe(
      // A fault must not leave the computer looking busy for the rest of the server's life.
      Effect.catchCause(() =>
        Effect.gen(function* () {
          run.outcome = "unknown";
          if (machine.running === run) {
            machine.running = null;
            remember(machine, { ...started, app: run.app, outcome: "unknown" }, started);
          }
          yield* Deferred.succeed(ending, UNKNOWN);
          yield* Effect.logWarning("Voice computer command failed", { action: run.action });
        }),
      ),
    );
    yield* talkTo(machine, settle(machine).pipe(Effect.andThen(work)));
    yield* giveBackLater(machine, interjection.directorThreadId, run).pipe(Effect.forkIn(scope));
    // Another recording of the same words, or this one sent again, is not another command. One
    // that came in after this turn is: "scroll down, scroll down".
    if (whole !== null && before) yield* lock.useWords(before, now);
    yield* lock.useWords(text, now);

    return Deferred.await(ending).pipe(
      Effect.timeoutOption(PATIENCE),
      Effect.map((ended) => {
        const { outcome, say: sentence } = Option.getOrElse(ended, (): Ending => ({
          outcome: "working",
          say: `${stepOf(run.action, run.app)}. If your screen asks you something, answer it there.`,
        }));
        return replyWith(sentence, interjection, stateOf(machine, run, outcome));
      }),
    );
  });

  /**
   * The same turn may come in twice, when a connection broke before its answer got through. The
   * second one gets the first answer and does nothing.
   */
  const once = (
    { turn, timing }: Pick<VoiceComputerTurn, "turn" | "timing">,
    text: string,
    decide: (who: VoiceLock.WhoSaid) => Effect.Effect<Heard>,
  ): Effect.Effect<Heard> =>
    Effect.gen(function* () {
      const { callId } = turn;
      const who = yield* lock.whoSaid(text);
      const { recording, used } = who;
      const times = timing
        ? [timing.speechMs, timing.transcriptReadyMs, timing.requestSentMs].join()
        : null;
      const isFrom = (one: Answer) => recording !== null && one.recording === recording;
      const earlier = answers.find(
        (one) =>
          one.callId === callId &&
          one.text === text &&
          (used || isFrom(one) || (times !== null && one.times === times)),
      );
      if (earlier) {
        const first = yield* Deferred.await(earlier.result);
        return first === "dropped" ? yield* once({ turn, timing }, text, decide) : first;
      }
      // One recording is one command, whatever call it is sent with.
      const isUsed = used || answers.some(isFrom);
      const answer: Answer = {
        callId,
        text,
        times,
        recording,
        result: Deferred.makeUnsafe(),
      };
      answers = [answer, ...answers].slice(0, ANSWERS);
      return yield* decide(isUsed ? { ...who, by: "unknown" } : who).pipe(
        Effect.onExit((exit) => {
          if (Exit.isSuccess(exit)) return Deferred.succeed(answer.result, exit.value);
          answers = answers.filter((one) => one !== answer);
          return Deferred.succeed(answer.result, "dropped");
        }),
      );
    });

  const hear: VoiceComputer["Service"]["hear"] = Effect.fn("VoiceComputer.hear")(function* (input) {
    const { turn, isOwner, timing } = input;
    const { deviceId, callId } = turn;
    if (!isOwner) return null;
    const now = yield* Clock.currentTimeMillis;
    if (turn.action === "check_in") return null;
    const text = turn.text?.trim();
    if (turn.action !== "utterance" || !text || turn.tapped !== undefined) {
      yield* letGo(callId, now);
      return null;
    }
    const stop = stopIn(text, now);
    const on = yield* isOn(input.streamed);
    if (stop === null && !on && answers.length === 0) {
      yield* letGo(callId, now);
      return null;
    }
    return yield* once(input, text, (who) =>
      (stop !== null
        ? hearStop(turn, text, stop, now, spokenAtOf(now, timing), on)
        : on && deviceId !== undefined
          ? hearCommand(input, deviceId, text, now, who)
          : Effect.succeed(null)
      ).pipe(
        // The Director answers this one, so "undo that" is about its work again.
        Effect.tap((answered) => (answered === null ? letGo(callId, now) : Effect.void)),
      ),
    );
  });

  const audioArrived: VoiceComputer["Service"]["audioArrived"] = Effect.fn(
    "VoiceComputer.audioArrived",
  )(function* ({ isOwner }) {
    if (!isOwner) return;
    const at = yield* Clock.currentTimeMillis;
    if (!(yield* isOn(false))) return;
    // A recording does not say which computer it is from.
    for (const { deviceId, enabled } of yield* broker.listDevices(environmentId)) {
      if (!enabled) continue;
      const machine = machineOf(deviceId);
      // One look at a time, so that a slow computer does not get a row of them.
      if (machine.looks[0] && !Deferred.isDoneUnsafe(machine.looks[0].window)) continue;
      const window = Deferred.makeUnsafe<HostWindow["windowId"] | null>();
      machine.looks = [{ at, window }, ...machine.looks].slice(0, LOOKS);
      const target = {
        ...targetOf(machine, machine.threadId ?? NO_THREAD, at),
        isStopped: () => false,
      };
      yield* sender.frontWindow(target).pipe(
        Effect.timeoutOption(LOOK_PATIENCE),
        Effect.map(Option.getOrNull),
        Effect.catchCause(() => Effect.succeed(null)),
        Effect.flatMap((seen) => Deferred.succeed(window, seen)),
        Effect.forkIn(scope),
      );
    }
  });

  const hearEarly: VoiceComputer["Service"]["hearEarly"] = Effect.fn("VoiceComputer.hearEarly")(
    function* ({ clip, heard, isOwner }) {
      if (!isOwner) return;
      const now = yield* Clock.currentTimeMillis;
      let stop = stopIn(heard.text, now);
      // The words of anybody else are left out of what was heard, but their "stop" counts.
      if (stop === null && [...machines.values()].some(isBusy)) {
        const words = conversation.wordsOfAnyone(clip).pipe(Effect.orElseSucceed(() => ""));
        stop = stopIn(yield* words, now);
      }
      if (stop === null) return;
      // Listening again takes a while. A command given since then is not what they meant.
      const on = yield* stopAll(now, ({ last }) => last === null || Date.parse(last.at) <= now);
      if (on.size > 0) stoppedEarly = { at: now, on };
    },
  );

  const changes = yield* settings.subscribeChanges;
  yield* changes.pipe(
    Stream.runForEach(({ director2 }) =>
      director2.voiceComputer && director2.voiceDirectorCall ? Effect.void : switchOff(),
    ),
    Effect.forkIn(scope),
  );

  return VoiceComputer.of({ hear, audioArrived, hearEarly });
});

export const layer = Layer.effect(VoiceComputer, make);
