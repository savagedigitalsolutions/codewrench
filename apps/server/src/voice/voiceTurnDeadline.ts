import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

/** How long a person on a call waits for an answer, however many steps it takes. */
const SPOKEN_TURN_MS = 12_000;

/**
 * One limit for everything a spoken turn waits for: its place in line, lookups and every model
 * request, however many of them follow each other. Work that is no spoken turn has none and keeps
 * its own limits. Only waiting is cut short. What a decision that came in time leads to is always
 * done and told, so a change can still begin and end after the limit.
 */
export interface SpokenTurn {
  readonly until: number;
  /** The answer is being said, so it may take the time it needs. */
  readonly answering: () => boolean;
}
const TurnDeadline = Context.Reference<SpokenTurn | null>(
  "t3/voice/voiceTurnDeadline/TurnDeadline",
  { defaultValue: () => null },
);

/** Puts everything `work` waits for under the limit of a spoken turn that came in at `arrivedAt`. */
export const asSpokenTurn =
  (arrivedAt: number, answering: () => boolean = () => false) =>
  <A, E, R>(work: Effect.Effect<A, E, R>) =>
    Effect.provideService(work, TurnDeadline, { until: arrivedAt + SPOKEN_TURN_MS, answering });

/** Completes when the turn is out of time with no answer begun. Never, for anything else. */
const outOfTime = (turn: SpokenTurn) =>
  Effect.gen(function* () {
    yield* Effect.sleep(Math.max(0, turn.until - (yield* Clock.currentTimeMillis)));
    if (turn.answering()) return yield* Effect.never;
  });

/** Runs work that only looks or thinks. It is stopped, or not begun, once the turn is out of time. */
export const withinTurn = <A, E, R, B>(
  work: Effect.Effect<A, E, R>,
  late: () => B,
): Effect.Effect<A | B, E, R> =>
  Effect.gen(function* () {
    const turn = yield* TurnDeadline;
    if (turn === null) return yield* work;
    if ((yield* Clock.currentTimeMillis) >= turn.until && !turn.answering()) return late();
    return yield* Effect.raceFirst(work, Effect.map(outOfTime(turn), late));
  });

/**
 * Runs work that may change something once `wait` lets it. A turn that is out of time by then does
 * `late` instead, while work ahead of it may still be running. Work that has begun is never stopped
 * here, so only one of the two happens.
 */
export const beginWithinTurn = <A, E, R, E2, R2>(
  wait: (work: Effect.Effect<A, E, R>) => Effect.Effect<A, E2, R2>,
  work: Effect.Effect<A, E, R>,
  late: Effect.Effect<A, E, R>,
): Effect.Effect<A, E | E2, R | R2> =>
  Effect.gen(function* () {
    const turn = yield* TurnDeadline;
    if (turn === null) return yield* wait(work);
    let begun = false;
    const first = (run: Effect.Effect<A, E, R>) =>
      Effect.suspend((): Effect.Effect<A, E, R> => {
        if (begun) return Effect.never;
        begun = true;
        return run;
      });
    return yield* Effect.raceFirst(
      wait(first(work)),
      outOfTime(turn).pipe(Effect.andThen(first(late))),
    );
  });
