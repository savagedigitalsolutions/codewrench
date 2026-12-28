import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, it } from "@effect/vitest";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/unstable/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import { runMigrations } from "../persistence/Migrations.ts";
import * as ServerSettings from "../serverSettings.ts";
import type { ApnsSendResult } from "./apns.ts";
import * as DevicePush from "./DevicePush.ts";
import * as DirectorRing from "./DirectorRing.ts";

const phoneKey = "the-owners-phone-0123456789abcdef";
const otherKey = "some-other-client-0123456789abcdef";

const phone = {
  action: "register",
  phoneKey,
  token: "ab".repeat(32),
  bundleId: "com.example.app",
  apsEnvironment: "production",
} as const;

const database = Layer.effectDiscard(runMigrations()).pipe(
  Layer.provideMerge(NodeSqliteClient.layer({ filename: ":memory:" })),
);

/** A database with the switch on, and Apple's answer under the test's control. */
const world = (options: { on?: boolean; key?: boolean; apple?: ApnsSendResult } = {}) => {
  const sent: Array<DevicePush.CallPush> = [];
  const rings = DirectorRing.layer.pipe(
    Layer.provide(
      Layer.mock(DevicePush.DevicePush)({
        status: Effect.succeed({ ios: options.key ?? true, android: false }),
        sendCall: (call) =>
          Effect.sync(() => {
            sent.push(call);
            return options.apple ?? { ok: true };
          }),
      }),
    ),
    Layer.provide(
      Layer.mock(ServerEnvironment.ServerEnvironment)({
        getEnvironmentId: Effect.succeed("environment-1" as never),
      }),
    ),
    Layer.provide(
      ServerSettings.layerTest({ director2: { voiceDirectorRing: options.on ?? true } }),
    ),
    Layer.provide(NodeCrypto.layer),
  );
  return { sent, rings, layer: rings.pipe(Layer.provideMerge(database)) };
};

const test = { action: "test", phoneKey, topicId: "item-1" } as const;
const last = { action: "last", phoneKey } as const;

it.effect("rings after the delay with nothing but opaque ids and a short life", () => {
  const { sent, layer } = world();
  return Effect.gen(function* () {
    const ring = yield* DirectorRing.DirectorRing;
    yield* TestClock.setTime(1_800_000_000_000);
    yield* ring.request(phone);
    assert.deepStrictEqual(yield* ring.request(test), { result: "ringing", delaySeconds: 10 });
    yield* TestClock.adjust("9 seconds");
    assert.strictEqual(sent.length, 0);
    yield* TestClock.adjust("1 second");
    const answer = yield* ring.request(last);
    assert.deepStrictEqual(sent, [
      {
        apsEnvironment: "production",
        token: phone.token,
        bundleId: "com.example.app",
        expiresAt: 1_800_000_025,
        payload: {
          aps: {},
          ring: {
            id: answer.last?.ringId,
            environmentId: "environment-1",
            topicId: "item-1",
            expiresAt: 1_800_000_040,
          },
        },
      },
    ]);
    assert.strictEqual(answer.last?.outcome, null);
    assert.strictEqual(answer.last?.refused, null);
  }).pipe(Effect.provide(layer));
});

it.effect("rings nothing with the switch off, no push key or no address for calls", () =>
  Effect.gen(function* () {
    for (const [options, registered, expected] of [
      [{ on: false }, true, "switched_off"],
      [{ key: false }, true, "not_configured"],
      [{}, false, "no_phone"],
    ] as const) {
      const { sent, layer } = world(options);
      yield* Effect.gen(function* () {
        const ring = yield* DirectorRing.DirectorRing;
        if (registered) yield* ring.request(phone);
        assert.strictEqual((yield* ring.request(test)).result, expected);
        yield* TestClock.adjust("1 minute");
        assert.strictEqual(sent.length, 0);
      }).pipe(Effect.provide(layer));
    }
  }),
);

it.effect("limits rings, also for two taps at once", () => {
  const { sent, layer } = world();
  return Effect.gen(function* () {
    const ring = yield* DirectorRing.DirectorRing;
    yield* ring.request(phone);
    const both = yield* Effect.all([ring.request(test), ring.request(test)], {
      concurrency: "unbounded",
    });
    assert.deepStrictEqual(both.map((answer) => answer.result).toSorted(), ["ringing", "too_soon"]);
    for (let count = 1; count < DirectorRing.RINGS_PER_HOUR; count += 1) {
      yield* TestClock.adjust("31 seconds");
      assert.strictEqual((yield* ring.request(test)).result, "ringing");
    }
    yield* TestClock.adjust("31 seconds");
    assert.strictEqual((yield* ring.request(test)).result, "too_many");
    assert.strictEqual(sent.length, DirectorRing.RINGS_PER_HOUR);
    yield* TestClock.adjust("1 hour");
    assert.strictEqual((yield* ring.request(test)).result, "ringing");
  }).pipe(Effect.provide(layer));
});

it.effect("a dead address for calls removes only itself, and Apple's reason is kept", () => {
  const { layer } = world({ apple: { ok: false, status: 410, reason: "Unregistered" } });
  return Effect.gen(function* () {
    const ring = yield* DirectorRing.DirectorRing;
    const sql = yield* SqlClient.SqlClient;
    yield* sql`INSERT INTO workbench_push_devices (device_id, document, updated_at)
      VALUES ('phone', '{}', 'now')`;
    yield* ring.request(phone);
    yield* ring.request({ ...phone, phoneKey: otherKey, token: "cd".repeat(32) });
    yield* ring.request(test);
    yield* TestClock.adjust("10 seconds");
    assert.strictEqual((yield* ring.request(last)).last?.refused, "Unregistered");
    assert.deepStrictEqual(yield* sql`SELECT token FROM workbench_call_devices`, [
      { token: "cd".repeat(32) },
    ]);
    assert.strictEqual((yield* sql`SELECT device_id FROM workbench_push_devices`).length, 1);
  }).pipe(Effect.provide(layer));
});

it.effect("a refusal that is about the key keeps the address", () => {
  const { layer } = world({ apple: { ok: false, status: 400, reason: "TopicDisallowed" } });
  return Effect.gen(function* () {
    const ring = yield* DirectorRing.DirectorRing;
    yield* ring.request(phone);
    yield* ring.request(test);
    yield* TestClock.adjust("40 seconds");
    assert.strictEqual((yield* ring.request(last)).last?.refused, "TopicDisallowed");
    assert.strictEqual((yield* ring.request(test)).result, "ringing");
  }).pipe(Effect.provide(layer));
});

it.effect("keeps the first outcome a phone reports", () => {
  const { layer } = world();
  return Effect.gen(function* () {
    const ring = yield* DirectorRing.DirectorRing;
    yield* ring.request(phone);
    yield* ring.request(test);
    yield* TestClock.adjust("10 seconds");
    const ringId = (yield* ring.request(last)).last?.ringId ?? "";
    const report = { action: "outcome", phoneKey, ringId } as const;
    yield* ring.request({ ...report, outcome: "declined" });
    yield* ring.request({ ...report, outcome: "missed" });
    assert.strictEqual((yield* ring.request(last)).last?.outcome, "declined");
  }).pipe(Effect.provide(layer));
});

it.effect("another paired client cannot redirect, remove, ring, read or answer for a phone", () => {
  const { sent, layer } = world();
  return Effect.gen(function* () {
    const ring = yield* DirectorRing.DirectorRing;
    const other = { phoneKey: otherKey } as const;
    yield* ring.request(phone);
    assert.strictEqual((yield* ring.request({ ...test, ...other })).result, "no_phone");
    yield* ring.request({ ...phone, ...other, token: "cd".repeat(32) });
    yield* ring.request({ action: "unregister", ...other });
    assert.strictEqual((yield* ring.request(test)).result, "ringing");
    yield* TestClock.adjust("10 seconds");
    assert.deepStrictEqual(
      sent.map((call) => call.token),
      [phone.token],
    );
    const ringId = (yield* ring.request(last)).last?.ringId ?? "";
    assert.strictEqual((yield* ring.request({ ...last, ...other })).last, null);
    yield* ring.request({ action: "outcome", ...other, ringId, outcome: "answered" });
    assert.strictEqual((yield* ring.request(last)).last?.outcome, null);
  }).pipe(Effect.provide(layer));
});

it.effect("a phone that pairs again takes its own address back, and its key is not stored", () => {
  const { sent, layer } = world();
  return Effect.gen(function* () {
    const ring = yield* DirectorRing.DirectorRing;
    const sql = yield* SqlClient.SqlClient;
    yield* ring.request(phone);
    // A new pairing is a new session; the phone still holds the same key.
    yield* ring.request({ ...phone, token: "ef".repeat(32) });
    const rows = yield* sql`SELECT * FROM workbench_call_devices`;
    assert.strictEqual(rows.length, 1);
    assert.notInclude(Object.values(rows[0] ?? {}), phoneKey);
    yield* ring.request(test);
    yield* TestClock.adjust("10 seconds");
    assert.strictEqual(sent[0]?.token, "ef".repeat(32));
    yield* ring.request({ action: "unregister", phoneKey });
    assert.strictEqual((yield* sql`SELECT * FROM workbench_call_devices`).length, 0);
  }).pipe(Effect.provide(layer));
});

it.effect("a ring lost to a restart says so, and does not go out later", () => {
  const before = world();
  const after = world();
  return Effect.gen(function* () {
    yield* Effect.gen(function* () {
      const ring = yield* DirectorRing.DirectorRing;
      yield* ring.request(phone);
      assert.strictEqual((yield* ring.request(test)).result, "ringing");
    }).pipe(Effect.provide(before.rings));
    yield* Effect.gen(function* () {
      const ring = yield* DirectorRing.DirectorRing;
      yield* TestClock.adjust("1 minute");
      assert.strictEqual((yield* ring.request(last)).last?.refused, "ServerRestarted");
      assert.strictEqual((yield* ring.request(test)).result, "ringing");
      yield* TestClock.adjust("10 seconds");
      assert.strictEqual((yield* ring.request(last)).last?.refused, null);
    }).pipe(Effect.provide(after.rings));
    assert.strictEqual(before.sent.length, 0);
    assert.strictEqual(after.sent.length, 1);
  }).pipe(Effect.provide(database));
});
