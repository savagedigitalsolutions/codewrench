import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schedule from "effect/Schedule";
import type * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";

import { writeFileStringAtomically } from "../atomicWrite.ts";
import { ServerConfig } from "../config.ts";
import * as DevicePush from "../push/DevicePush.ts";
import { forkParked } from "../serverActivation.ts";
import { iso } from "./DirectorDecide.ts";
import type { ScoutGoalView, ScoutProviderView } from "./ScoutSources.ts";
import * as ScoutWorld from "./ScoutWorld.ts";

/**
 * Alerts the owner's phone when work stops without anyone asking: a goal paused (other than by
 * Owner himself), an active goal whose schedule is off, whose last wake failed or whose wake time
 * is well past, or a model provider signed out or failing. Each condition alerts once and again
 * only after it has stayed clear for an hour, so a goal paused for a week is one alert, and a
 * provider that flips between failing and working is one alert too. The conditions alerted for
 * are kept in a file beside the database, like the question alerts, so a restart does not
 * repeat them.
 */
export class DirectorHealthPush extends Context.Service<
  DirectorHealthPush,
  {
    readonly start: Effect.Effect<void, never, Scope.Scope>;
    /** Looks once: alerts for conditions that are new and remembers what it saw. */
    readonly check: Effect.Effect<void>;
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
  readonly source: "goals" | "providers";
  readonly title: string;
  readonly body: string;
}

const PAUSED_WHY: Record<string, string> = {
  unreviewed_limit: " because too many of its check-ins wait for your review",
};

export const goalConditions = (
  goals: ReadonlyArray<ScoutGoalView>,
  now: number,
): ReadonlyArray<HealthCondition> =>
  goals.flatMap((goal): HealthCondition[] => {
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
    if (goal.lastRunStatus === "failed" || goal.lastRunStatus === "blocked")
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
  });

export const providerConditions = (
  providers: ReadonlyArray<ScoutProviderView>,
): ReadonlyArray<HealthCondition> =>
  providers.flatMap((provider): HealthCondition[] => {
    if (!provider.enabled) return [];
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

/**
 * The conditions already alerted for. The value is null while the condition holds, and the
 * time it was first found gone once it is; it is forgotten after staying gone for an hour.
 */
type Active = ReadonlyMap<string, number | null>;

const parseActive = (text: string): Active => {
  try {
    const active = (JSON.parse(text) as { active?: unknown } | null)?.active;
    if (typeof active !== "object" || active === null) return new Map();
    return new Map(
      Object.entries(active as Record<string, unknown>).map(([key, goneSince]) => [
        key,
        typeof goneSince === "number" ? goneSince : null,
      ]),
    );
  } catch {
    return new Map();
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
    if (input.unread.has(key.startsWith("provider:") ? "providers" : "goals")) {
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
  let active: Active | undefined;
  const readActive = fileSystem.readFileString(filePath).pipe(
    Effect.map(parseActive),
    Effect.orElseSucceed((): Active => new Map()),
  );
  const writeActive = (state: Active) =>
    writeFileStringAtomically({
      filePath,
      contents: `${JSON.stringify({ version: 1, active: Object.fromEntries(state) })}\n`,
    }).pipe(
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.provideService(Path.Path, path),
    );

  const check = Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    if (active === undefined) active = yield* readActive;
    const goals = yield* world.goals.pipe(Effect.option);
    const providers = yield* world.providers.pipe(Effect.option);
    const conditions = [
      ...(goals._tag === "Some" ? goalConditions(goals.value, now) : []),
      ...(providers._tag === "Some" ? providerConditions(providers.value) : []),
    ];
    const unread = new Set<HealthCondition["source"]>([
      ...(goals._tag === "None" ? (["goals"] as const) : []),
      ...(providers._tag === "None" ? (["providers"] as const) : []),
    ]);
    const previous = active;
    const { next, fresh } = nextActive({ active: previous, conditions, unread, now });
    const unchanged =
      next.size === previous.size &&
      [...next].every(([key, goneSince]) => previous.has(key) && previous.get(key) === goneSince);
    // Saved before sending: a crash in between loses one alert instead of repeating them.
    if (!unchanged) yield* writeActive(next);
    active = next;
    yield* Effect.forEach(
      fresh,
      (condition) =>
        push.sendSummary({
          title: condition.title,
          body: condition.body,
          collapseId: `director-health-${condition.key}`,
          threadId: null,
          event: "director_ask",
        }),
      { discard: true },
    );
  }).pipe(
    lock.withPermits(1),
    Effect.catchCause((cause) =>
      Effect.logWarning("Director health alerts could not be checked", {
        cause: Cause.pretty(cause),
      }),
    ),
  );

  const start = forkParked(check.pipe(Effect.repeat(Schedule.spaced(CHECK_EVERY))));

  return DirectorHealthPush.of({ start, check });
});

export const layer = Layer.effect(DirectorHealthPush, make);
