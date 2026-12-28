import {
  VoiceConversationError,
  type VoiceDirectorReply,
  type VoiceDirectorTurn,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

/** Longer than any client goes on sending the same words again. */
const KEEP_MS = 15 * 60_000;
const MAX_TURNS = 500;
/** A request can be this long on its way, which makes it look younger than it is. */
const ON_THE_WAY_MS = 10_000;
/**
 * How long after its first request a new server takes every retry it doesn't know for one that may
 * have run on the server before it. A client notices a dead connection within about 40 seconds and
 * then sends again for 30, so the last retry is sent about 70 seconds after the old server died.
 * The rest is for one held up on its way in. Reading an order back once too often is harmless.
 */
const JUST_UP_MS = 2 * 60_000;
const MAX_CALLS = 200;

/** Nothing was said or done, as when nobody was left to answer, so the same words may be heard again. */
const didNothing = (reply: VoiceDirectorReply) =>
  reply.handled && !reply.speech && reply.tool === null && !reply.ignored && !reply.screen;

interface Entry {
  readonly at: number;
  /** An earlier try may have changed something without anybody knowing. */
  unsure: boolean;
  heard?: Deferred.Deferred<Effect.Effect<VoiceDirectorReply> | null>;
  replied?: Deferred.Deferred<VoiceDirectorReply, VoiceConversationError>;
}

export interface TurnClaim {
  /** `againAfterMs` is kept only when this may have run before, without this server knowing. */
  readonly turn: VoiceDirectorTurn;
  /** What a computer command makes of the words, asked once. */
  readonly hear: (
    work: Effect.Effect<Effect.Effect<VoiceDirectorReply> | null>,
  ) => Effect.Effect<Effect.Effect<VoiceDirectorReply> | null>;
  /** The answer, made once. It is finished even when the one who asked is gone. */
  readonly reply: <E extends VoiceConversationError>(
    work: Effect.Effect<VoiceDirectorReply, E>,
  ) => Effect.Effect<VoiceDirectorReply, VoiceConversationError>;
}

/**
 * Lets a client send a turn again after a dropped connection without it running twice. It lives in
 * memory: after a restart the turn is let through with a mark that it may have run already.
 */
export const make = Effect.gen(function* () {
  const scope = yield* Effect.scope;
  const turns = new Map<string, Entry>();
  /** Who opened each call. */
  const callers = new Map<string, string>();
  /** Turns first sent before this may have been known here once. */
  let knownSince = yield* Clock.currentTimeMillis;
  /**
   * When this server took its first request. Requests can wait long at a server that is starting,
   * and none gets here before that wait is over, however long it was.
   */
  let firstAt: number | undefined;

  const forgetOld = (now: number) => {
    for (const [key, entry] of turns) {
      if (turns.size <= MAX_TURNS && now - entry.at <= KEEP_MS) return;
      turns.delete(key);
      knownSince = Math.max(knownSince, entry.at);
    }
  };

  const claim = (
    caller: string,
    turn: VoiceDirectorTurn,
  ): Effect.Effect<TurnClaim, VoiceConversationError> =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      firstAt ??= now;
      const known = callers.get(turn.callId);
      // Someone else's call is not theirs to go on with.
      if (known !== undefined && known !== caller)
        return yield* new VoiceConversationError({ reason: "invalid_input" });
      callers.delete(turn.callId);
      callers.set(turn.callId, caller);
      if (callers.size > MAX_CALLS) callers.delete(callers.keys().next().value!);

      const { turnId, againAfterMs, ...rest } = turn;
      if (turn.action !== "utterance" || turnId === undefined)
        return {
          turn: rest,
          hear: (work) => work,
          reply: (work) => work,
        };
      forgetOld(now);
      const key = [caller, turn.callId, turnId].join("\n");
      const entry: Entry = turns.get(key) ?? {
        at: now,
        unsure:
          againAfterMs !== undefined &&
          (now - firstAt < JUST_UP_MS || now - againAfterMs - ON_THE_WAY_MS <= knownSince),
      };
      turns.set(key, entry);

      const reply: TurnClaim["reply"] = (work) =>
        Effect.gen(function* () {
          const before = entry.replied;
          if (before) {
            const first = yield* Deferred.await(before);
            // Whoever asked first left before it was answered.
            return didNothing(first) && entry.replied !== before ? yield* reply(work) : first;
          }
          const mine = yield* Deferred.make<VoiceDirectorReply, VoiceConversationError>();
          entry.replied = mine;
          yield* work.pipe(
            Effect.onExit((exit) => {
              if (Exit.isFailure(exit)) entry.unsure = true;
              if (Exit.isFailure(exit) || didNothing(exit.value)) delete entry.replied;
              return Deferred.done(mine, exit);
            }),
            Effect.forkIn(scope),
          );
          return yield* Deferred.await(mine);
        });
      return {
        turn: entry.unsure
          ? { ...rest, turnId, againAfterMs: againAfterMs ?? 0 }
          : { ...rest, turnId },
        hear: (work) =>
          Effect.gen(function* () {
            if (entry.heard) return yield* Deferred.await(entry.heard);
            const mine = yield* Deferred.make<Effect.Effect<VoiceDirectorReply> | null>();
            entry.heard = mine;
            yield* work.pipe(
              Effect.onExit((exit) => {
                if (Exit.isFailure(exit)) {
                  entry.unsure = true;
                  delete entry.heard;
                }
                return Deferred.done(mine, exit);
              }),
              Effect.forkIn(scope),
            );
            return yield* Deferred.await(mine);
          }),
        reply,
      };
    });

  return { claim };
});
