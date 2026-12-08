import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schedule from "effect/Schedule";

import * as AuthPairingLinks from "../persistence/AuthPairingLinks.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import { forkParked } from "../serverActivation.ts";

/**
 * Grace period after expiry before expired auth sessions and pairing links are
 * deleted from SQLite. Keeping rows for 7 days after expiry preserves
 * `SessionTokenExpiredError` / `ExpiredBootstrapCredentialError` diagnostics
 * for recently expired clients while bounding table growth.
 */
const AUTH_RECORD_RETENTION_AFTER_EXPIRY = Duration.days(7);

export const pruneExpiredAuthRecords = Effect.fn("authRecordPruning.pruneExpired")(function* () {
  const authSessions = yield* AuthSessions.AuthSessionRepository;
  const authPairingLinks = yield* AuthPairingLinks.AuthPairingLinkRepository;
  const now = yield* DateTime.now;
  const expiredBefore = DateTime.subtractDuration(now, AUTH_RECORD_RETENTION_AFTER_EXPIRY);

  const sessionsPruned = yield* authSessions.pruneExpired({ expiredBefore });
  const pairingLinksPruned = yield* authPairingLinks.pruneExpired({ expiredBefore });

  yield* Effect.annotateCurrentSpan({
    "auth_records.sessions_pruned": sessionsPruned,
    "auth_records.pairing_links_pruned": pairingLinksPruned,
  });

  if (sessionsPruned > 0 || pairingLinksPruned > 0) {
    yield* Effect.logDebug("Pruned expired auth records", {
      sessionsPruned,
      pairingLinksPruned,
    });
  }

  return { sessionsPruned, pairingLinksPruned } as const;
});

/** Prunes expired auth sessions and pairing links after server activation, then every 6 hours. */
export const layer = Layer.effectDiscard(
  forkParked(
    pruneExpiredAuthRecords().pipe(
      Effect.catch((cause) => Effect.logWarning("Failed to prune expired auth records", { cause })),
      Effect.repeat(Schedule.spaced(Duration.hours(6))),
    ),
  ),
).pipe(Layer.provide(AuthSessions.layer), Layer.provide(AuthPairingLinks.layer));
