import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProviderInstanceId,
  ThreadId,
  type HostComputerReply,
  type HostComputerStreamEvent,
  type PreviewAutomationHost,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as HostComputerBroker from "./HostComputerBroker.ts";

const environmentId = EnvironmentId.make("environment-1");
const scope = {
  environmentId,
  threadId: ThreadId.make("thread-director"),
  providerSessionId: "provider-session-1",
  providerInstanceId: ProviderInstanceId.make("codex"),
  capabilities: new Set(["host-computer"] as const),
  issuedAt: 1,
};
const requester = { threadId: scope.threadId, label: "Director" };

const mac = (overrides: Partial<PreviewAutomationHost> = {}): PreviewAutomationHost => ({
  clientId: "client-mac",
  environmentId,
  hostComputer: { deviceId: "device-mac", deviceName: "Studio Mac", os: "mac", protocol: 1 },
  ...overrides,
});
const windows: PreviewAutomationHost = {
  clientId: "client-pc",
  environmentId,
  hostComputer: { deviceId: "device-pc", deviceName: "Edit PC", os: "windows", protocol: 1 },
};

const layer = (flags: { readonly mac?: boolean; readonly windows?: boolean } = {}) =>
  Layer.mergeAll(
    NodeServices.layer,
    NodeSqliteClient.layer({ filename: ":memory:" }),
    ServerSettings.layerTest({
      director2: { hostControlMac: flags.mac ?? true, hostControlWindows: flags.windows ?? true },
    }).pipe(Layer.orDie),
  );

const makeBroker = Effect.gen(function* () {
  yield* runMigrations();
  return yield* HostComputerBroker.make;
});

/** Answers each routed request with `reply`, after recording it. */
const answer = (
  broker: HostComputerBroker.HostComputerBroker["Service"],
  host: PreviewAutomationHost,
  reply: (event: HostComputerStreamEvent) => HostComputerReply | "silent" | "malformed",
  seen: HostComputerStreamEvent[] = [],
) =>
  Effect.gen(function* () {
    const ready = yield* Deferred.make<void>();
    const stream = yield* broker.connect(host);
    const fiber = yield* Stream.runForEach(stream, (event) => {
      seen.push(event);
      const outcome = reply(event);
      if (outcome === "silent") return Effect.void;
      return broker.respond({
        clientId: host.clientId,
        connectionId: event.connectionId,
        requestId: event.request.requestId,
        ok: true,
        result: outcome === "malformed" ? { nonsense: true } : outcome,
      });
    }).pipe(Effect.forkScoped);
    // The registration happens when the stream starts; wait until the broker lists it.
    yield* Effect.gen(function* () {
      while (
        (yield* broker.listDevices(environmentId)).every(
          (d) => d.deviceId !== host.hostComputer?.deviceId,
        )
      ) {
        yield* Effect.yieldNow;
      }
      yield* Deferred.succeed(ready, undefined);
    });
    yield* Deferred.await(ready);
    return { fiber, seen };
  });

const done: HostComputerReply = {
  result: { _tag: "done", frontmostApp: "Safari" },
  audit: [
    {
      id: "audit-1",
      at: "2026-10-30T12:00:00.000Z",
      kind: "action",
      sessionId: "session-1",
      threadId: scope.threadId,
      action: "left_click",
      x: 200,
      y: 100,
      app: "Safari",
    },
  ],
};

/** Each test gets its own database and settings. */
const run = <A, E>(
  effect: Effect.Effect<
    A,
    E,
    Layer.Success<ReturnType<typeof layer>> | import("effect/Scope").Scope
  >,
  flags?: Parameters<typeof layer>[0],
) => effect.pipe(Effect.scoped, Effect.provide(layer(flags)));

describe("HostComputerBroker", () => {
  it.effect("says plainly when no computer is connected", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const result = yield* broker.invoke({ scope, requester, action: { _tag: "screenshot" } });
        expect(result).toMatchObject({ _tag: "refused", reason: "not_available" });
      }),
    ),
  );

  it.effect("routes an action to the computer and stores its audit lines under that computer", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const { seen } = yield* answer(broker, mac(), () => done);
        const result = yield* broker.invoke({
          scope,
          requester,
          action: { _tag: "left_click", at: { x: 100, y: 50 } },
        });
        expect(result).toEqual({ _tag: "done", frontmostApp: "Safari" });
        expect(seen[0]).toMatchObject({
          type: "hostComputerRequest",
          request: { requester, action: { _tag: "left_click" }, timeoutMs: 30_000 },
        });
        expect(HostComputerBroker.isHostComputerRequestId(seen[0]!.request.requestId)).toBe(true);
        const sql = yield* SqlClient.SqlClient;
        const rows =
          yield* sql`SELECT device_id, device_os, kind, x, app, thread_id FROM host_control_events`;
        expect(rows).toEqual([
          {
            device_id: "device-mac",
            device_os: "mac",
            kind: "action",
            x: 200,
            app: "Safari",
            thread_id: "thread-director",
          },
        ]);
      }),
    ),
  );

  it.effect("gives the owner time to read the approval dialog", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const { seen } = yield* answer(broker, mac(), () => ({
          result: { _tag: "refused", reason: "denied", message: "No." },
          audit: [],
        }));
        yield* broker.invoke({
          scope,
          requester,
          action: { _tag: "start_session", purpose: "Fill the doc", apps: ["Safari"] },
        });
        expect(seen[0]?.request.timeoutMs).toBe(180_000);
      }),
    ),
  );

  it.effect("asks which computer when two are connected, and finds one by name or kind", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const macSide = yield* answer(broker, mac(), () => done);
        const pcSide = yield* answer(broker, windows, () => done);
        const unnamed = yield* broker.invoke({ scope, requester, action: { _tag: "screenshot" } });
        expect(unnamed).toMatchObject({ _tag: "refused", reason: "invalid_action" });
        yield* broker.invoke({
          scope,
          device: "windows",
          requester,
          action: { _tag: "screenshot" },
        });
        yield* broker.invoke({
          scope,
          device: "studio mac",
          requester,
          action: { _tag: "screenshot" },
        });
        expect(pcSide.seen).toHaveLength(1);
        expect(macSide.seen).toHaveLength(1);
        const missing = yield* broker.invoke({
          scope,
          device: "laptop",
          requester,
          action: { _tag: "screenshot" },
        });
        expect(missing).toMatchObject({ _tag: "refused", reason: "not_available" });
      }),
    ),
  );

  it.effect("refuses a malformed answer instead of passing it on", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        yield* answer(broker, mac(), () => "malformed");
        const result = yield* broker.invoke({ scope, requester, action: { _tag: "screenshot" } });
        expect(result).toMatchObject({ _tag: "refused", reason: "not_available" });
      }),
    ),
  );

  it.effect("ends a request when its computer disconnects, without waiting out the timeout", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const connected = yield* Effect.scoped(
          Effect.gen(function* () {
            const side = yield* answer(broker, mac(), () => "silent");
            const pending = yield* broker
              .invoke({ scope, requester, action: { _tag: "screenshot" } })
              .pipe(Effect.forkChild);
            while (side.seen.length === 0) yield* Effect.yieldNow;
            return pending;
          }),
        );
        const result = yield* Fiber.join(connected);
        expect(result).toMatchObject({ _tag: "refused", reason: "not_available" });
      }),
    ),
  );

  it.effect("stores audit lines from a live host's focus report and ignores strangers", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        yield* answer(broker, mac(), () => done);
        const line = {
          id: "audit-esc",
          at: "2026-10-30T12:05:00.000Z",
          kind: "session_ended" as const,
          detail: "escape",
        };
        yield* broker.recordAudit({
          clientId: "client-mac",
          environmentId,
          connectionId: "any",
          focused: true,
          hostComputerAudit: [line],
        });
        // Sent twice (a retry): stored once.
        yield* broker.recordAudit({
          clientId: "client-mac",
          environmentId,
          connectionId: "any",
          focused: true,
          hostComputerAudit: [line],
        });
        yield* broker.recordAudit({
          clientId: "client-unknown",
          environmentId,
          connectionId: "any",
          focused: true,
          hostComputerAudit: [{ ...line, id: "audit-stranger" }],
        });
        const sql = yield* SqlClient.SqlClient;
        const rows = yield* sql`SELECT id, device_name, detail FROM host_control_events`;
        expect(rows).toEqual([{ id: "audit-esc", device_name: "Studio Mac", detail: "escape" }]);
        // The session end shows once in the Director's activity feed, in plain words.
        const feed = yield* sql`SELECT kind, actor, summary FROM director_events`;
        expect(feed).toEqual([
          {
            kind: "host.session_ended",
            actor: "system",
            summary: "Control of Studio Mac ended: you pressed Esc.",
          },
        ]);
      }),
    ),
  );

  it.effect("ignores hosts that cannot be driven", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const stream = yield* broker.connect({ clientId: "browser", environmentId });
        expect(yield* Stream.runCollect(stream)).toEqual([]);
      }),
    ),
  );
});

describe("HostComputerBroker with the Mac switched off", () => {
  it.effect("refuses the Mac and lists it as switched off, and still drives the PC", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const macSide = yield* answer(broker, mac(), () => done);
        yield* answer(broker, windows, () => done);
        const result = yield* broker.invoke({
          scope,
          device: "mac",
          requester,
          action: { _tag: "screenshot" },
        });
        expect(result).toMatchObject({ _tag: "refused", reason: "not_available" });
        if (result._tag === "refused") expect(result.message).toContain("switched off");
        expect(macSide.seen).toHaveLength(0);
        const devices = yield* broker.listDevices(environmentId);
        expect(devices.map((device) => [device.os, device.enabled]).toSorted()).toEqual([
          ["mac", false],
          ["windows", true],
        ]);
        expect(
          yield* broker.invoke({
            scope,
            device: "windows",
            requester,
            action: { _tag: "screenshot" },
          }),
        ).toMatchObject({ _tag: "done" });
      }),
      { mac: false, windows: true },
    ),
  );
});
