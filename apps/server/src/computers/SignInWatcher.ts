/**
 * SignInWatcher - closes a sign-in card once the browser it points at is past the sign-in page.
 *
 * A card for the portal stayed "waiting" after the owner signed in through its live view, and the
 * agent's browser tools stayed paused until he also pressed Done (2026-11-03). Every few seconds
 * this looks at the browser of each waiting card that points at a computer (an agent's own or the
 * shared browser; a device's own tab is out of the server's sight, so those still need Done). A
 * card closes, and its agents are told to carry on, once its browser has shown a sign-in page and
 * then shows none on two looks in a row. Having seen the sign-in page first keeps a card raised
 * from some other page open; the second look rides out a redirect between two sign-in steps.
 *
 * @module SignInWatcher
 */
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import * as AgentApprovals from "../agents/AgentApprovals.ts";
import * as ComputerPreviewHost from "./ComputerPreviewHost.ts";

const LOOK_EVERY = Duration.seconds(4);
/** Looks in a row that must find no sign-in page before a card closes. */
const CLEAR_LOOKS = 2;

export interface CardWatch {
  /** A sign-in page was seen in the card's browser since the card was raised. */
  readonly seenSignIn: boolean;
  readonly clearLooks: number;
}

export const FRESH_WATCH: CardWatch = { seenSignIn: false, clearLooks: 0 };

/** One look at a card's browser: the new watch, and whether the card should close now. */
export const nextWatch = (
  watch: CardWatch,
  state: ComputerPreviewHost.SignInState,
): { readonly watch: CardWatch; readonly close: boolean } => {
  switch (state) {
    case "signing_in":
      return { watch: { seenSignIn: true, clearLooks: 0 }, close: false };
    case "unknown":
      return { watch: { ...watch, clearLooks: 0 }, close: false };
    case "signed_in": {
      if (!watch.seenSignIn) return { watch, close: false };
      const clearLooks = watch.clearLooks + 1;
      return { watch: { seenSignIn: true, clearLooks }, close: clearLooks >= CLEAR_LOOKS };
    }
  }
};

/** One pass over the waiting cards. `watches` carries what earlier passes saw, by card id. */
export const lookOnce = (watches: Map<string, CardWatch>) =>
  Effect.gen(function* () {
    const approvals = yield* AgentApprovals.AgentApprovals;
    const host = yield* ComputerPreviewHost.ComputerPreviewHost;
    const cards = yield* approvals.watchableSignIns;
    const waiting = new Set(cards.map((card) => card.id));
    for (const id of watches.keys()) if (!waiting.has(id)) watches.delete(id);
    // Cards for the same browser and conversation read the same pages: look once per pass.
    const looks = new Map<string, ComputerPreviewHost.SignInState>();
    for (const card of cards) {
      const key = `${card.computerAgentId}|${card.threadId}`;
      const state =
        looks.get(key) ?? (yield* host.signInState(card.computerAgentId, card.threadId));
      looks.set(key, state);
      const next = nextWatch(watches.get(card.id) ?? FRESH_WATCH, state);
      watches.set(card.id, next.watch);
      if (next.close) {
        yield* approvals.closeSignedIn(card.id);
        watches.delete(card.id);
        yield* Effect.logInfo("closed a sign-in card: its browser is past the sign-in page", {
          host: card.host,
        });
      }
    }
  });

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const watches = new Map<string, CardWatch>();
    yield* lookOnce(watches).pipe(
      Effect.catchCause((cause) => Effect.logWarning("could not check sign-in cards", { cause })),
      Effect.repeat(Schedule.spaced(LOOK_EVERY)),
      Effect.forkScoped,
    );
  }),
);
