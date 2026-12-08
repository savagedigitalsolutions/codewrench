import { assert, it } from "@effect/vitest";
import { AuthSessionId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as TestClock from "effect/testing/TestClock";

import * as AuthPairingLinks from "../persistence/AuthPairingLinks.ts";
import * as AuthSessions from "../persistence/AuthSessions.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import { pruneExpiredAuthRecords } from "./authRecordPruning.ts";

const testLayer = Layer.mergeAll(AuthSessions.layer, AuthPairingLinks.layer).pipe(
  Layer.provideMerge(SqlitePersistenceMemory),
);

it.layer(testLayer)("authRecordPruning", (it) => {
  it.effect(
    "prunes sessions and pairing links expired beyond retention while preserving recent and active rows",
    () =>
      Effect.gen(function* () {
        const now = DateTime.makeUnsafe("2026-11-29T12:00:00.000Z");
        yield* TestClock.setTime(now.epochMilliseconds);

        const sessions = yield* AuthSessions.AuthSessionRepository;
        const pairingLinks = yield* AuthPairingLinks.AuthPairingLinkRepository;

        const baseSession = {
          subject: "owner",
          scopes: ["access:read"] as const,
          method: "bearer-access-token" as const,
          client: {
            label: null,
            ipAddress: null,
            userAgent: null,
            deviceType: "unknown" as const,
            os: null,
            browser: null,
          },
          issuedAt: DateTime.makeUnsafe("2026-11-01T00:00:00.000Z"),
        };

        // Expired 10 days ago -> should be pruned.
        yield* sessions.create({
          ...baseSession,
          sessionId: AuthSessionId.make("sess-stale"),
          expiresAt: DateTime.makeUnsafe("2026-11-19T00:00:00.000Z"),
        });

        // Expired 10 days ago, but connected 2 days ago -> preserved.
        yield* sessions.create({
          ...baseSession,
          sessionId: AuthSessionId.make("sess-recently-connected"),
          expiresAt: DateTime.makeUnsafe("2026-11-19T00:00:00.000Z"),
        });
        yield* sessions.setLastConnectedAt({
          sessionId: AuthSessionId.make("sess-recently-connected"),
          lastConnectedAt: DateTime.makeUnsafe("2026-11-27T00:00:00.000Z"),
        });

        // Expired 2 days ago (within 7-day retention window) -> preserved.
        yield* sessions.create({
          ...baseSession,
          sessionId: AuthSessionId.make("sess-recent-expired"),
          expiresAt: DateTime.makeUnsafe("2026-11-27T00:00:00.000Z"),
        });

        // Active session -> preserved.
        yield* sessions.create({
          ...baseSession,
          sessionId: AuthSessionId.make("sess-active"),
          expiresAt: DateTime.makeUnsafe("2026-12-29T00:00:00.000Z"),
        });

        // Pairing link expired 10 days ago -> should be pruned.
        yield* pairingLinks.create({
          id: "link-stale",
          credential: "cred-stale",
          method: "one-time-token",
          scopes: ["access:read"],
          subject: "owner",
          label: null,
          proofKeyThumbprint: null,
          createdAt: DateTime.makeUnsafe("2026-11-18T00:00:00.000Z"),
          expiresAt: DateTime.makeUnsafe("2026-11-19T00:00:00.000Z"),
        });

        // Pairing link expired 2 days ago -> preserved.
        yield* pairingLinks.create({
          id: "link-recent",
          credential: "cred-recent",
          method: "one-time-token",
          scopes: ["access:read"],
          subject: "owner",
          label: null,
          proofKeyThumbprint: null,
          createdAt: DateTime.makeUnsafe("2026-11-27T00:00:00.000Z"),
          expiresAt: DateTime.makeUnsafe("2026-11-27T01:00:00.000Z"),
        });

        // Active pairing link -> preserved.
        yield* pairingLinks.create({
          id: "link-active",
          credential: "cred-active",
          method: "one-time-token",
          scopes: ["access:read"],
          subject: "owner",
          label: null,
          proofKeyThumbprint: null,
          createdAt: DateTime.makeUnsafe("2026-11-29T11:00:00.000Z"),
          expiresAt: DateTime.makeUnsafe("2026-11-30T11:00:00.000Z"),
        });

        const result = yield* pruneExpiredAuthRecords();
        assert.deepStrictEqual(result, { sessionsPruned: 1, pairingLinksPruned: 1 });

        assert.isTrue(
          Option.isNone(yield* sessions.getById({ sessionId: AuthSessionId.make("sess-stale") })),
        );
        assert.isTrue(
          Option.isSome(
            yield* sessions.getById({ sessionId: AuthSessionId.make("sess-recently-connected") }),
          ),
        );
        assert.isTrue(
          Option.isSome(
            yield* sessions.getById({ sessionId: AuthSessionId.make("sess-recent-expired") }),
          ),
        );
        assert.isTrue(
          Option.isSome(yield* sessions.getById({ sessionId: AuthSessionId.make("sess-active") })),
        );

        assert.isTrue(
          Option.isNone(yield* pairingLinks.getByCredential({ credential: "cred-stale" })),
        );
        assert.isTrue(
          Option.isSome(yield* pairingLinks.getByCredential({ credential: "cred-recent" })),
        );
        assert.isTrue(
          Option.isSome(yield* pairingLinks.getByCredential({ credential: "cred-active" })),
        );
      }),
  );
});
