import type {
  DirectorRingAnswer,
  DirectorRingOutcome,
  DirectorRingRequest,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Crypto from "effect/Crypto";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Encoding from "effect/Encoding";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { isDeadApnsToken } from "./apns.ts";
import * as DevicePush from "./DevicePush.ts";

/** Time to lock the phone or close the app before a test ring arrives. */
const TEST_DELAY_SECONDS = 10;
/** A phone that gets the ring later than this does not ring; it reports it as expired. */
const RING_SECONDS = 30;
/** Apple gives up after this rather than ring a phone that was out of reach a minute ago. */
const DELIVERY_SECONDS = 15;
const RING_GAP_SECONDS = 30;
export const RINGS_PER_HOUR = 10;
const KEEP_DAYS = 90;

export class DirectorRingError extends Schema.TaggedError<DirectorRingError>()(
  "DirectorRingError",
  { cause: Schema.Defect() },
) {
  override get message(): string {
    return "Could not read or save the Director's rings.";
  }
}

/**
 * Rings the owner's iPhone. Nothing rings on its own yet: the only caller is the phone's Test Ring.
 *
 * A ring's `outcome` is what the phone reported. A phone that is off, out of reach or force-stopped
 * reports nothing, so whatever rings for a real reason must treat a ring with no outcome a minute
 * after it was sent as missed, and fall back to a notification.
 */
export class DirectorRing extends Context.Service<
  DirectorRing,
  {
    readonly request: (
      input: DirectorRingRequest,
    ) => Effect.Effect<DirectorRingAnswer, DirectorRingError>;
  }
>()("t3/push/DirectorRing") {}

interface CallDeviceRow {
  readonly token: string;
  readonly bundle_id: string;
  readonly aps_environment: "sandbox" | "production";
}

/** All that Apple and a locked phone ever see: opaque ids and a time. */
function ringPayload(ring: {
  readonly id: string;
  readonly environmentId: string;
  readonly topicId?: string | undefined;
  readonly expiresAt: number;
}) {
  return {
    aps: {},
    ring: {
      id: ring.id,
      environmentId: ring.environmentId,
      ...(ring.topicId === undefined ? {} : { topicId: ring.topicId }),
      expiresAt: ring.expiresAt,
    },
  };
}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const crypto = yield* Crypto.Crypto;
  const settings = yield* ServerSettingsService;
  const serverEnvironment = yield* ServerEnvironment.ServerEnvironment;
  const devicePush = yield* DevicePush.DevicePush;
  const scope = yield* Scope.Scope;
  // Two quick taps must not both pass the limits.
  const asking = yield* Semaphore.make(1);

  const switchedOn = settings.getSettings.pipe(
    Effect.map((value) => value.director2.voiceDirectorRing),
  );
  const callDevice = (owner: string) =>
    sql<CallDeviceRow>`
      SELECT token, bundle_id, aps_environment FROM workbench_call_devices
      WHERE owner_hash=${owner}
    `.pipe(Effect.map((rows) => rows[0]));

  /** Sends a ring that is already on record, and records what Apple said. */
  const send = Effect.fn("DirectorRing.send")(function* (ring: {
    readonly id: string;
    readonly owner: string;
    readonly topicId: string | undefined;
  }) {
    // Both may have changed while the owner was locking the phone.
    const device = yield* callDevice(ring.owner);
    const now = yield* DateTime.now;
    const nowSeconds = Math.floor(now.epochMilliseconds / 1_000);
    const result =
      device === undefined
        ? ({ ok: false, status: 0, reason: "NoPhone" } as const)
        : !(yield* switchedOn)
          ? ({ ok: false, status: 0, reason: "SwitchedOff" } as const)
          : yield* devicePush.sendCall({
              apsEnvironment: device.aps_environment,
              token: device.token,
              bundleId: device.bundle_id,
              expiresAt: nowSeconds + DELIVERY_SECONDS,
              payload: ringPayload({
                id: ring.id,
                environmentId: yield* serverEnvironment.getEnvironmentId,
                topicId: ring.topicId,
                expiresAt: nowSeconds + RING_SECONDS,
              }),
            });
    if (result.ok) {
      yield* sql`UPDATE director_rings SET sent_at=${DateTime.formatIso(now)} WHERE id=${ring.id}`;
      return;
    }
    yield* Effect.logWarning("a Director ring was not sent", {
      ringId: ring.id,
      status: result.status,
      reason: result.reason,
    });
    yield* sql`UPDATE director_rings SET refused=${result.reason} WHERE id=${ring.id}`;
    if (device !== undefined && isDeadApnsToken(result)) {
      // Only the address for calls, and only if the phone has not sent a newer one meanwhile.
      yield* sql`
        DELETE FROM workbench_call_devices
        WHERE owner_hash=${ring.owner} AND token=${device.token}
      `;
    }
  });

  const test = Effect.fn("DirectorRing.test")(function* (
    owner: string,
    topicId: string | undefined,
  ) {
    if (!(yield* switchedOn)) return { result: "switched_off" } as const;
    if (!(yield* devicePush.status).ios) return { result: "not_configured" } as const;
    if ((yield* callDevice(owner)) === undefined) return { result: "no_phone" } as const;
    const now = yield* DateTime.now;
    const requestedAt = DateTime.formatIso(now);
    const hourAgo = DateTime.formatIso(DateTime.subtract(now, { hours: 1 }));
    const recent = yield* sql<{ readonly requested_at: string }>`
      SELECT requested_at FROM director_rings
      WHERE requested_at > ${hourAgo} ORDER BY requested_at DESC
    `;
    const newest = recent[0];
    if (
      newest !== undefined &&
      now.epochMilliseconds - Date.parse(newest.requested_at) < RING_GAP_SECONDS * 1_000
    ) {
      return { result: "too_soon" } as const;
    }
    if (recent.length >= RINGS_PER_HOUR) return { result: "too_many" } as const;

    const id = yield* crypto.randomUUIDv4;
    yield* sql`
      INSERT INTO director_rings (id, owner_hash, reason, topic_id, requested_at)
      VALUES (${id}, ${owner}, 'test', ${topicId ?? null}, ${requestedAt})
    `;
    yield* sql`
      DELETE FROM director_rings
      WHERE requested_at < ${DateTime.formatIso(DateTime.subtract(now, { days: KEEP_DAYS }))}
    `;
    // Not part of the request: the owner locks the phone or closes the app before it rings.
    yield* send({ id, owner, topicId }).pipe(
      Effect.delay(Duration.seconds(TEST_DELAY_SECONDS)),
      Effect.catchCause((cause) => Effect.logWarning("a Director ring failed", { cause })),
      Effect.forkIn(scope),
    );
    return { result: "ringing", delaySeconds: TEST_DELAY_SECONDS } as const;
  });

  const last = (owner: string) =>
    sql<{
      readonly id: string;
      readonly requested_at: string;
      readonly outcome: DirectorRingOutcome | null;
      readonly refused: string | null;
    }>`
      SELECT id, requested_at, outcome, refused FROM director_rings
      WHERE owner_hash=${owner} ORDER BY requested_at DESC LIMIT 1
    `.pipe(
      Effect.map(([ring]): DirectorRingAnswer => ({
        result: "ok",
        last:
          ring === undefined
            ? null
            : {
                ringId: ring.id,
                requestedAt: ring.requested_at,
                outcome: ring.outcome,
                refused: ring.refused,
              },
      })),
    );

  const handle = Effect.fn("DirectorRing.request")(function* (input: DirectorRingRequest) {
    // Every statement below is bound to this, so another paired client reaches nothing of it.
    const owner = Encoding.encodeHex(
      yield* crypto.digest("SHA-256", new TextEncoder().encode(input.phoneKey)),
    );
    switch (input.action) {
      case "register":
        yield* sql`
          INSERT INTO workbench_call_devices
            (owner_hash, token, bundle_id, aps_environment, updated_at)
          VALUES (${owner}, ${input.token}, ${input.bundleId}, ${input.apsEnvironment},
            ${DateTime.formatIso(yield* DateTime.now)})
          ON CONFLICT(owner_hash) DO UPDATE SET token=excluded.token,
            bundle_id=excluded.bundle_id, aps_environment=excluded.aps_environment,
            updated_at=excluded.updated_at
        `;
        break;
      case "unregister":
        yield* sql`DELETE FROM workbench_call_devices WHERE owner_hash=${owner}`;
        break;
      case "outcome":
        // The first report stands: a phone may send one twice, never two different truths.
        yield* sql`
          UPDATE director_rings
          SET outcome=${input.outcome}, outcome_at=${DateTime.formatIso(yield* DateTime.now)}
          WHERE id=${input.ringId} AND owner_hash=${owner} AND outcome IS NULL
        `;
        break;
      case "test":
        return yield* asking.withPermit(test(owner, input.topicId));
      case "last":
        return yield* last(owner);
    }
    return { result: "ok" } as const;
  });

  // A test ring waits in memory before it goes out, so a restart in that time loses it.
  yield* sql`
    UPDATE director_rings SET refused='ServerRestarted'
    WHERE sent_at IS NULL AND refused IS NULL AND outcome IS NULL
  `;

  return DirectorRing.of({
    request: (input) =>
      handle(input).pipe(Effect.mapError((cause) => new DirectorRingError({ cause }))),
  });
});

export const layer = Layer.effect(DirectorRing, make);
