import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { goalIdFromTaskId } from "@t3tools/contracts";

import { UNREVIEWED_CHECKIN_LIMIT } from "../agents/AgentGoals.ts";
import { writeFileStringAtomically } from "../atomicWrite.ts";
import { ServerConfig } from "../config.ts";
import * as DevicePush from "../push/DevicePush.ts";
import { forkParked } from "../serverActivation.ts";
import { iso } from "./DirectorDecide.ts";
import { clipLine as clip } from "./ScoutProviderCard.ts";
import type { ScoutGoalView, ScoutProviderView, ScoutScheduleView } from "./ScoutSources.ts";
import * as ScoutWorld from "./ScoutWorld.ts";

/**
 * Alerts the owner's phone when work stops without anyone asking: a goal paused (other than by
 * Owner himself), an active goal one unanswered check-in short of pausing itself, one whose schedule is off, whose last wake is blocked or whose wake
 * time is well past, any other schedule that switched itself off, or a model provider signed out
 * or failing. A single failed run is no alert: the schedule goes on at its next time
 * (2026-12-20), and only three failures in a row switch it off. Each condition alerts once and again
 * only after it has stayed clear for an hour, so a goal paused for a week is one alert, and a
 * provider that flips between failing and working is one alert too. The conditions alerted for
 * are kept in a file beside the database, like the question alerts, so a restart does not
 * repeat them. The first look at the schedules learns the ones already off without alerting,
 * so only a schedule that switches itself off later alerts. Voice conditions are not looked for
 * here: a call that ended without answers, and the voice check, raise and settle their own.
 */
export class DirectorHealthPush extends Context.Service<
  DirectorHealthPush,
  {
    readonly start: Effect.Effect<void, never, Scope.Scope>;
    /** Looks once: alerts for conditions that are new and remembers what it saw. */
    readonly check: Effect.Effect<void>;
    /** Alerts for a voice condition, unless it already has. */
    readonly raise: (condition: VoiceCondition) => Effect.Effect<void>;
    /** Ends a voice condition, and says so once if it had alerted and there is good news. */
    readonly settle: (
      key: string,
      allClear?: Pick<HealthCondition, "title" | "body">,
    ) => Effect.Effect<void>;
  }
>()("t3/director/DirectorHealthPush") {}

const STATE_FILE = "director-health-push.json";
const CHECK_EVERY = Duration.minutes(5);
/** A scheduled goal this late past its wake has missed it, not just started slowly. */
const MISSED_WAKE_MARGIN_MS = 30 * 60_000;
/** A condition must stay gone this long before it can alert again. */
export const CLEAR_AFTER_MS = 60 * 60_000;

export interface HealthCondition {
  readonly key: string;
  /** The read it comes from; a read that fails leaves its conditions as they were. */
  readonly source: "goals" | "providers" | "schedules" | "voice";
  readonly title: string;
  readonly body: string;
}

export interface VoiceCondition extends HealthCondition {
  readonly key: `voice-${string}`;
  readonly source: "voice";
  /** Already over when it alerts, as a finished call is, so nothing will settle it. */
  readonly over?: boolean;
  /** Not worth an alert while this condition lasts. */
  readonly unless?: string;
}

const PAUSED_WHY: Record<string, string> = {
  unreviewed_limit: " because too many of its check-ins wait for your review",
};

/** An active goal one unanswered check-in short of pausing itself. */
const reviewLimitConditions = (goals: ReadonlyArray<ScoutGoalView>): HealthCondition[] =>
  goals.flatMap((goal): HealthCondition[] =>
    goal.status === "active" && goal.pendingReviews === UNREVIEWED_CHECKIN_LIMIT - 1
      ? [
          {
            key: `goal-near-limit:${goal.id}`,
            source: "goals",
            title: "Goal Is About to Pause",
            body: `${goal.agentName}'s goal "${goal.title}" has ${goal.pendingReviews} check-ins waiting for your answer. One more pauses it. Answer one to keep it running.`,
          },
        ]
      : [],
  );

export const goalConditions = (
  goals: ReadonlyArray<ScoutGoalView>,
  now: number,
): ReadonlyArray<HealthCondition> => [
  ...reviewLimitConditions(goals),
  ...goals.flatMap((goal): HealthCondition[] => {
    const name = `${goal.agentName}'s goal "${goal.title}"`;
    // A goal Owner paused himself is no surprise to him.
    if (goal.status === "paused" && goal.pausedReason !== "owner")
      return [
        {
          key: `goal-paused:${goal.id}`,
          source: "goals",
          title: "Goal Paused",
          body: `${name} is paused${PAUSED_WHY[goal.pausedReason ?? ""] ?? ""}. Nothing runs for it until it is resumed.`,
        },
      ];
    if (goal.status !== "active") return [];
    if (goal.scheduleEnabled === false)
      return [
        {
          key: `goal-schedule-off:${goal.id}`,
          source: "goals",
          title: "Goal Schedule Is Off",
          body: `${name} is active, but its schedule is switched off or blocked, so it will not wake.`,
        },
      ];
    // A failed wake goes on at its next time; only a blocked one waits for someone.
    if (goal.lastRunStatus === "blocked")
      return [
        {
          key: `goal-wake-failed:${goal.id}`,
          source: "goals",
          title: "Goal Wake Failed",
          body: `${name} did not run on its last wake (${goal.lastRunStatus}). Nothing was done for it since.`,
        },
      ];
    const due = goal.nextRunAt ?? null;
    if (due !== null && now - due > MISSED_WAKE_MARGIN_MS)
      return [
        {
          key: `goal-missed-wake:${goal.id}`,
          source: "goals",
          title: "Goal Missed Its Wake",
          body: `${name} was due at ${iso(due).slice(0, 16).replace("T", " ")} UTC and has not run.`,
        },
      ];
    return [];
  }),
];

export const providerConditions = (
  providers: ReadonlyArray<ScoutProviderView>,
): ReadonlyArray<HealthCondition> =>
  providers.flatMap((provider): HealthCondition[] => {
    if (!provider.enabled || provider.inUse === false) return [];
    const signedOut = provider.authStatus === "unauthenticated";
    if (!signedOut && provider.status !== "error") return [];
    return [
      {
        key: `provider:${provider.instanceId}:${signedOut ? "signed-out" : "error"}`,
        source: "providers",
        title: signedOut ? "Model Provider Signed Out" : "Model Provider Failing",
        body: signedOut
          ? `${provider.instanceId} is signed out. Work that uses it stops until you sign in again.`
          : `${provider.instanceId} reports an error${provider.message ? `: ${provider.message.slice(0, 120)}` : "."}`,
      },
    ];
  });

/** A schedule that switched itself off. Goal wakes are covered by the goal conditions. */
export const scheduleConditions = (
  schedules: ReadonlyArray<ScoutScheduleView>,
): ReadonlyArray<HealthCondition> =>
  schedules.flatMap((schedule): HealthCondition[] => {
    if (schedule.enabled || schedule.lastRunStatus !== "blocked") return [];
    if (goalIdFromTaskId(schedule.id) !== null) return [];
    const why = schedule.lastRunError?.trim();
    return [
      {
        key: `schedule-off:${schedule.id}`,
        source: "schedules",
        title: "Schedule Switched Itself Off",
        body: [
          `"${clip(schedule.title, 80)}" is off.`,
          why ? clip(why, 160) : "Its last run did not finish.",
          "Switch it back on in Settings > Scheduled Tasks once the cause is fixed.",
        ].join(" "),
      },
    ];
  });

const sourceOf = (key: string): HealthCondition["source"] =>
  key.startsWith("provider:")
    ? "providers"
    : key.startsWith("schedule-off:")
      ? "schedules"
      : key.startsWith("voice-")
        ? "voice"
        : "goals";

/**
 * The conditions already alerted for. The value is null while the condition holds, and the
 * time it was first found gone once it is; it is forgotten after staying gone for an hour.
 */
type Active = ReadonlyMap<string, number | null>;

interface SavedState {
  readonly active: Active;
  /** True once a look has read the schedules; the first one alerts for none of them. */
  readonly schedulesSeen: boolean;
}

const EMPTY_STATE: SavedState = { active: new Map(), schedulesSeen: false };

const parseState = (text: string): SavedState => {
  try {
    const parsed = JSON.parse(text) as { active?: unknown; schedulesSeen?: unknown } | null;
    const active = parsed?.active;
    return {
      active:
        typeof active !== "object" || active === null
          ? new Map()
          : new Map(
              Object.entries(active as Record<string, unknown>).map(([key, goneSince]) => [
                key,
                typeof goneSince === "number" ? goneSince : null,
              ]),
            ),
      schedulesSeen: parsed?.schedulesSeen === true,
    };
  } catch {
    return EMPTY_STATE;
  }
};

/** What to remember after a look, and which conditions are new enough to alert for. */
const nextActive = (input: {
  readonly active: Active;
  readonly conditions: ReadonlyArray<HealthCondition>;
  /** Reads that failed this time; their conditions are neither new nor gone. */
  readonly unread: ReadonlySet<HealthCondition["source"]>;
  readonly now: number;
}): { readonly next: Active; readonly fresh: ReadonlyArray<HealthCondition> } => {
  const present = new Set(input.conditions.map((condition) => condition.key));
  const next = new Map<string, number | null>();
  for (const [key, goneSince] of input.active) {
    if (present.has(key)) continue;
    const source = sourceOf(key);
    // A voice condition lasts until whoever raised it settles it.
    if (source === "voice" ? goneSince === null : input.unread.has(source)) {
      next.set(key, goneSince);
      continue;
    }
    const since = goneSince ?? input.now;
    if (input.now - since < CLEAR_AFTER_MS) next.set(key, since);
  }
  for (const key of present) next.set(key, null);
  return {
    next,
    fresh: input.conditions.filter((condition) => !input.active.has(condition.key)),
  };
};

const make = Effect.gen(function* () {
  const world = yield* ScoutWorld.ScoutWorld;
  const push = yield* DevicePush.DevicePush;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { stateDir } = yield* ServerConfig;
  const filePath = path.join(stateDir, STATE_FILE);
  const lock = yield* Semaphore.make(1);

  /** Undefined until the file is read. A missing file means nothing was alerted yet. */
  let saved: SavedState | undefined;
  const readState = fileSystem.readFileString(filePath).pipe(
    Effect.map(parseState),
    Effect.orElseSucceed(() => EMPTY_STATE),
  );
  const writeState = (state: SavedState) =>
    writeFileStringAtomically({
      filePath,
      contents: `${JSON.stringify({
        version: 1,
        active: Object.fromEntries(state.active),
        ...(state.schedulesSeen ? { schedulesSeen: true } : {}),
      })}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const send = (condition: Pick<HealthCondition, "key" | "title" | "body">) =>
    push.sendSummary({
      title: condition.title,
      body: condition.body,
      collapseId: `director-health-${condition.key}`,
      threadId: null,
      event: "director_ask",
    });

  const alone = <E>(work: Effect.Effect<void, E>) =>
    work.pipe(
      lock.withPermits(1),
      Effect.catchCause((cause) =>
        Effect.logWarning("Director health alerts could not be checked", {
          cause: Cause.pretty(cause),
        }),
      ),
    );

  const check = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (saved === undefined) saved = yield* readState;
    const goals = yield* world.goals.pipe(Effect.option);
    const providers = yield* world.providers.pipe(Effect.option);
    const schedules = yield* world.schedules.pipe(Effect.option);
    const scheduleOff = schedules._tag === "Some" ? scheduleConditions(schedules.value) : [];
    const conditions = [
      ...(goals._tag === "Some" ? goalConditions(goals.value, now) : []),
      ...(providers._tag === "Some" ? providerConditions(providers.value) : []),
      ...scheduleOff,
    ];
    const unread = new Set<HealthCondition["source"]>([
      ...(goals._tag === "None" ? (["goals"] as const) : []),
      ...(providers._tag === "None" ? (["providers"] as const) : []),
      ...(schedules._tag === "None" ? (["schedules"] as const) : []),
    ]);
    const previous = saved.active;
    // The first look at the schedules counts the ones already off as alerted, so the schedules
    // switched off before this alert existed do not all arrive at once.
    const firstScheduleLook = !saved.schedulesSeen && schedules._tag === "Some";
    const known: Active = firstScheduleLook
      ? new Map([...previous, ...scheduleOff.map((condition) => [condition.key, null] as const)])
      : previous;
    const { next, fresh } = nextActive({ active: known, conditions, unread, now });
    const unchanged =
      !firstScheduleLook &&
      next.size === previous.size &&
      [...next].every(([key, goneSince]) => previous.has(key) && previous.get(key) === goneSince);
    const state: SavedState = {
      active: next,
      schedulesSeen: saved.schedulesSeen || firstScheduleLook,
    };
    // Saved before sending: a crash in between loses one alert instead of repeating them.
    if (!unchanged) yield* writeState(state);
    saved = state;
    yield* Effect.forEach(fresh, send, { discard: true });
  }).pipe(alone);

  const raise = (condition: VoiceCondition) =>
    Effect.gen(function* () {
      if (saved === undefined) saved = yield* readState;
      if (saved.active.has(condition.key)) return;
      if (condition.unless !== undefined && saved.active.has(condition.unless)) return;
      const before = saved;
      const goneSince = condition.over ? yield* Clock.currentTimeMillis : null;
      const state = { ...saved, active: new Map([...saved.active, [condition.key, goneSince]]) };
      yield* writeState(state);
      saved = state;
      // One that nobody got is still to be told, and has no all-clear.
      yield* send(condition).pipe(
        Effect.onExit((exit) => {
          if (Exit.isSuccess(exit) && exit.value !== "held") return Effect.void;
          saved = before;
          return writeState(before);
        }),
      );
    }).pipe(Effect.uninterruptible, alone);

  const settle = (key: string, allClear?: Pick<HealthCondition, "title" | "body">) =>
    Effect.gen(function* () {
      if (saved === undefined) saved = yield* readState;
      if (!saved.active.has(key)) return;
      const state = {
        ...saved,
        active: new Map([...saved.active].filter(([active]) => active !== key)),
      };
      yield* writeState(state);
      saved = state;
      if (allClear) yield* send({ key, ...allClear });
    }).pipe(Effect.uninterruptible, alone);

  const start = forkParked(check.pipe(Effect.repeat(Schedule.spaced(CHECK_EVERY))));

  return DirectorHealthPush.of({ start, check, raise, settle });
});

export const layer = Layer.effect(DirectorHealthPush, make);
