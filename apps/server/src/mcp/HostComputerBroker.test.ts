import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  HOST_COMPUTER_ASK_FIRST_CAPABILITY,
  ProviderInstanceId,
  ThreadId,
  type HostComputerAction,
  type HostComputerReply,
  type HostComputerResult,
  type HostComputerStreamEvent,
  type PreviewAutomationHost,
} from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { runMigrations } from "../persistence/Migrations.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as HostComputerBroker from "./HostComputerBroker.ts";
import { HostComputerReceipts } from "./HostComputerReceipts.ts";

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
        result: outcome === "malformed" ? { nonsense: true, audit: done.audit } : outcome,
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

const QUARTER = 15 * 60_000;
const HOUR = 60 * 60_000;

describe("HostComputerBroker", () => {
  it.effect("passes on the owner's stop only with the end of a session", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const { seen } = yield* answer(broker, mac(), () => done);
        const base = { scope, requester } as const;
        yield* broker.invoke({ ...base, action: { _tag: "end_session" }, ownerStop: true });
        yield* broker.invoke({ ...base, action: { _tag: "end_session" } });
        yield* broker.invoke({ ...base, action: { _tag: "list_apps" }, ownerStop: true });
        expect(seen.map((event) => event.request.ownerStop)).toEqual([true, undefined, undefined]);
      }),
    ),
  );

  it.effect("asks which window is in front only for a spoken look at the apps", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const { seen } = yield* answer(broker, mac(), () => done);
        const apps = { _tag: "list_apps" } as const;
        const byVoice = { ...requester, byVoice: true };
        yield* broker.invoke({ scope, requester: byVoice, action: apps, frontWindow: true });
        yield* broker.invoke({ scope, requester: byVoice, action: apps });
        yield* broker.invoke({ scope, requester, action: apps, frontWindow: true });
        const status = { _tag: "session_status" } as const;
        yield* broker.invoke({ scope, requester: byVoice, action: status, frontWindow: true });
        expect(seen.map((event) => event.request.frontWindow)).toEqual([
          true,
          undefined,
          undefined,
          undefined,
        ]);
      }),
    ),
  );

  const keyed = {
    scope,
    requester,
    operationId: "private-operation-id",
    action: { _tag: "type", text: "private text" },
  } as const;

  it.effect(
    "returns only a receipt for retries and scopes it to the owning thread and device",
    () =>
      run(
        Effect.gen(function* () {
          const broker = yield* makeBroker;
          const side = yield* answer(broker, mac(), () => ({
            result: {
              _tag: "done",
              note: "private note",
              screenshot: { mimeType: "image/png", dataBase64: "pixels", width: 1, height: 1 },
            },
            audit: [],
          }));
          expect(yield* broker.invoke(keyed)).toMatchObject({ note: "private note" });
          expect(side.seen[0]?.request).not.toHaveProperty("operationId");
          expect(yield* broker.invoke({ ...keyed, device: "Studio Mac" })).toEqual({
            _tag: "done",
            note: expect.stringContaining("Already completed"),
          });
          expect(
            yield* broker.invoke({ ...keyed, action: { _tag: "type", text: "changed" } }),
          ).toMatchObject({ reason: "invalid_action" });
          const threadId = ThreadId.make("other");
          expect(
            yield* broker.invoke({ ...keyed, requester: { ...requester, threadId } }),
          ).toMatchObject({ reason: "invalid_action" });
          yield* broker.invoke({
            ...keyed,
            scope: { ...scope, threadId },
            requester: { ...requester, threadId },
          });
          const pc = yield* answer(broker, windows, () => done);
          yield* broker.invoke({ ...keyed, device: "pc" });
          expect(side.seen).toHaveLength(2);
          expect(pc.seen).toHaveLength(1);
        }),
      ),
  );

  it.effect("gives a repeat of an unverified action the same uncertain answer, not a success", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const host = {
          ...mac(),
          hostComputer: { ...mac().hostComputer!, capabilities: ["hands"] },
        };
        let verified = false;
        const side = yield* answer(broker, host, () => ({
          result: { _tag: "acted", verified, note: "private note" },
          audit: [],
        }));
        const press = {
          scope,
          requester,
          operationId: "press-1",
          action: { _tag: "press_element", snapshot: "s1", ref: "e1" },
        } as const;
        yield* broker.invoke(press);
        // Even if it would work now, the repeat must not reach the computer.
        verified = true;
        const repeat = {
          _tag: "acted",
          verified: false,
          note: expect.stringContaining("Nothing was repeated"),
        };
        expect(yield* broker.invoke(press)).toEqual(repeat);
        expect(yield* broker.invoke(press)).toEqual(repeat);
        expect(side.seen).toHaveLength(1);

        expect(yield* broker.invoke({ ...press, operationId: "press-2" })).toMatchObject({
          verified: true,
        });
        expect(yield* broker.invoke({ ...press, operationId: "press-2" })).toEqual({
          _tag: "done",
          note: expect.stringContaining("Already completed"),
        });
        expect(side.seen).toHaveLength(2);
      }),
    ),
  );

  it.effect("says an action the owner interrupted may have partly happened", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const side = yield* answer(broker, mac(), () => ({
          result: { _tag: "refused", reason: "human_in_control", message: "Uncertain" },
          audit: [],
        }));
        yield* broker.invoke(keyed);
        expect(yield* broker.invoke(keyed)).toMatchObject({
          reason: "human_in_control",
          message: expect.stringContaining("stopped part way"),
        });
        expect(side.seen).toHaveLength(1);
      }),
    ),
  );

  it.effect("leaves time to ask about a click only on a computer that can ask", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const older = yield* answer(broker, mac(), () => done);
        const newer = yield* answer(
          broker,
          { ...windows, hostComputer: { ...windows.hostComputer!, capabilities: ["hands"] } },
          () => done,
        );
        const actions = [
          { _tag: "left_click", at: { x: 1, y: 1 } },
          { _tag: "key", combo: "Return" },
          { _tag: "type", text: "hello" },
          { _tag: "screenshot" },
        ] as const;
        for (const action of actions) {
          yield* broker.invoke({ scope, requester, device: "mac", action });
          yield* broker.invoke({ scope, requester, device: "pc", action });
        }
        expect(older.seen.map((event) => event.request.timeoutMs)).toEqual([
          30_000, 30_000, 30_000, 30_000,
        ]);
        expect(newer.seen.map((event) => event.request.timeoutMs)).toEqual([
          180_000, 180_000, 180_000, 30_000,
        ]);
      }),
    ),
  );

  it.effect("keeps policy refusals and their audit without retaining the original message", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const side = yield* answer(broker, mac(), () => ({
          result: { _tag: "refused", reason: "blocked_app", message: "private window" },
          audit: [
            {
              id: "policy",
              kind: "action_refused",
              at: "2026-10-30T12:00:00.000Z",
              action: "type",
              detail: "blocked_app",
            },
          ],
        }));
        expect(yield* broker.invoke(keyed)).toMatchObject({ message: "private window" });
        expect(yield* broker.invoke(keyed)).toEqual({
          _tag: "refused",
          reason: "blocked_app",
          message: expect.stringContaining("previously refused"),
        });
        expect(side.seen).toHaveLength(1);
        const sql = yield* SqlClient.SqlClient;
        expect(yield* sql`SELECT kind, action, detail FROM host_control_events`).toEqual([
          { kind: "action_refused", action: "type", detail: "blocked_app" },
        ]);
      }),
    ),
  );

  it.effect("does not resend an in-flight, timed-out or interrupted operation", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const first = yield* Deferred.make<void>();
        const second = yield* Deferred.make<void>();
        let count = 0;
        const side = yield* answer(broker, mac(), () => {
          Deferred.doneUnsafe(++count === 1 ? first : second, Effect.void);
          return "silent";
        });
        const pending = yield* broker.invoke(keyed).pipe(Effect.forkScoped);
        yield* Deferred.await(first);
        expect(yield* broker.invoke(keyed)).toMatchObject({ reason: "busy" });
        yield* TestClock.adjust(31_000);
        expect(yield* Fiber.join(pending)).toMatchObject({ reason: "not_available" });
        const late = side.seen[0]!;
        yield* broker.respond({
          clientId: "client-mac",
          connectionId: late.connectionId,
          requestId: late.request.requestId,
          ok: true,
          result: done,
        });
        expect(yield* broker.invoke(keyed)).toMatchObject({
          message: expect.stringContaining("unknown"),
        });
        const other = { ...keyed, operationId: "second" };
        const interrupted = yield* broker.invoke(other).pipe(Effect.forkScoped);
        yield* Deferred.await(second);
        yield* Fiber.interrupt(interrupted);
        expect(yield* broker.invoke(other)).toMatchObject({
          message: expect.stringContaining("unknown"),
        });
        expect(side.seen).toHaveLength(2);
      }),
    ),
  );

  it.effect("settles replaced streams immediately and never replays their pending actions", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const received = yield* Deferred.make<void>();
        const old = yield* answer(broker, mac(), () => {
          Deferred.doneUnsafe(received, Effect.void);
          return "silent";
        });
        const pending = yield* broker.invoke(keyed).pipe(Effect.forkScoped);
        yield* Deferred.await(received);
        const replacement = yield* answer(broker, mac(), () => done);
        yield* Fiber.await(old.fiber);
        expect(yield* Fiber.join(pending)).toMatchObject({
          message: expect.stringContaining("reconnected"),
        });
        expect(yield* broker.invoke(keyed)).toMatchObject({
          message: expect.stringContaining("unknown"),
        });
        expect(yield* broker.invoke({ ...keyed, operationId: "fresh" })).toMatchObject({
          _tag: "done",
        });
        expect(replacement.seen).toHaveLength(1);
      }),
    ),
  );

  it.effect.each([true, false])(
    "recovers a stale connection only for the original device (same device = %s)",
    (sameDevice) =>
      run(
        Effect.gen(function* () {
          const settings = yield* ServerSettings.ServerSettingsService;
          const reading = yield* Deferred.make<void>();
          const resume = yield* Deferred.make<void>();
          let pause = false;
          const broker = yield* makeBroker.pipe(
            Effect.provideService(ServerSettings.ServerSettingsService, {
              ...settings,
              getSettings: Effect.gen(function* () {
                if (pause) {
                  pause = false;
                  yield* Deferred.succeed(reading, undefined);
                  yield* Deferred.await(resume);
                }
                return yield* settings.getSettings;
              }),
            }),
          );
          const old = yield* answer(broker, mac(), () => done);
          pause = true;
          const pending = yield* broker.invoke(keyed).pipe(Effect.forkScoped);
          yield* Deferred.await(reading);
          const replacement = yield* answer(
            broker,
            sameDevice
              ? mac()
              : mac({
                  hostComputer: {
                    deviceId: "other-mac",
                    deviceName: "Studio Mac",
                    os: "mac",
                    protocol: 1,
                  },
                }),
            () => done,
          );
          yield* Fiber.await(old.fiber);
          yield* Deferred.succeed(resume, undefined);
          expect(yield* Fiber.join(pending)).toMatchObject(
            sameDevice ? { _tag: "done" } : { reason: "not_available" },
          );
          expect(old.seen).toHaveLength(0);
          expect(replacement.seen).toHaveLength(sameDevice ? 1 : 0);
        }),
      ),
  );

  it("answers a repeat of an action the desktop could not confirm as unknown", () => {
    const receipts = new HostComputerReceipts("secret");
    const uncertain = [
      { _tag: "refused", reason: "not_available", message: "Uncertain" },
      { _tag: "acted", verified: false, note: "Uncertain" },
    ] as const;
    for (const [index, result] of uncertain.entries()) {
      receipts.start(`op-${index}`, "a", "mac");
      receipts.finish(`op-${index}`, result, 0);
      expect(JSON.stringify(receipts.check(`op-${index}`, "a", 1))).toMatch(
        /outcome is unknown|could not be confirmed/u,
      );
    }
  });

  it("bounds receipts without displacing pending or uncertain operations", () => {
    const receipts = new HostComputerReceipts("secret", 2);
    receipts.start("pending", "a", "mac");
    receipts.start("lost", "b", "mac");
    receipts.finish("lost", undefined, 0);
    expect(receipts.check("new", "c", 1)).toMatchObject({ reason: "busy" });
    expect(receipts.check("lost", "b", 1)).toMatchObject({
      message: expect.stringContaining("unknown"),
    });
    // Without a word about the session ending, room comes back when none can still be running.
    expect(receipts.check("new", "c", 11 * HOUR)).toMatchObject({ reason: "busy" });
    expect(receipts.check("new", "c", 12 * HOUR)).toBeUndefined();
    expect(receipts.check("pending", "a", 12 * HOUR)).toMatchObject({ reason: "busy" });
  });

  it("keeps what was done, or may have been, for as long as the session runs", () => {
    const receipts = new HostComputerReceipts("secret");
    const settle = (key: string, result: HostComputerResult | undefined, now = 0) => {
      receipts.start(key, "a", "mac");
      receipts.finish(key, result, now);
    };
    const known = (now: number) =>
      ["done", "unverified", "lost", "stopped", "denied"].filter(
        (key) => receipts.check(key, "a", now) !== undefined,
      );
    receipts.sessionStarted("mac", "one", 0);
    settle("done", { _tag: "done" });
    settle("unverified", { _tag: "acted", verified: false });
    settle("lost", undefined);
    settle("stopped", { _tag: "refused", reason: "human_in_control", message: "Yielded" });
    settle("denied", { _tag: "refused", reason: "denied", message: "No" });
    expect(known(QUARTER - 1)).toHaveLength(5);
    // A clear refusal did nothing, so it may go.
    expect(known(3 * HOUR)).toEqual(["done", "unverified", "lost", "stopped"]);
    // Another computer's session, or the late end of an older one here, changes nothing.
    receipts.sessionEnded("pc", "one", 3 * HOUR);
    receipts.sessionEnded("mac", "zero", 3 * HOUR);
    expect(known(4 * HOUR)).toHaveLength(4);
    receipts.sessionEnded("mac", "one", 4 * HOUR);
    expect(known(4 * HOUR + QUARTER - 1)).toHaveLength(4);
    expect(known(4 * HOUR + QUARTER)).toEqual([]);
    // An answer that comes after the end is not kept as if the session went on.
    settle("done", { _tag: "done" }, 5 * HOUR);
    expect(known(5 * HOUR + QUARTER)).toEqual([]);
    // A session whose end never arrived is over when the next one starts.
    receipts.sessionStarted("mac", "two", 6 * HOUR);
    settle("done", { _tag: "done" }, 6 * HOUR);
    receipts.sessionStarted("mac", "three", 7 * HOUR);
    settle("lost", undefined, 7 * HOUR);
    expect(known(7 * HOUR + QUARTER)).toEqual(["lost"]);
  });

  it("keeps a refusal that touched nothing for a quarter of an hour, not for the session", () => {
    const receipts = new HostComputerReceipts("secret");
    receipts.sessionStarted("mac", "one", 0);
    const refusal = { _tag: "refused", reason: "not_available", message: "Not yet" } as const;
    receipts.start("nothing", "a", "mac");
    receipts.finish("nothing", { ...refusal, nothingDone: true }, 0);
    // An older desktop app does not say, so it may have happened.
    receipts.start("unsaid", "a", "mac");
    receipts.finish("unsaid", refusal, 0);
    expect(receipts.check("nothing", "a", QUARTER - 1)).toMatchObject({
      reason: "not_available",
      message: "This operation was previously refused. Nothing was repeated.",
    });
    expect(receipts.check("nothing", "a", QUARTER)).toBeUndefined();
    expect(receipts.check("unsaid", "a", 3 * HOUR)).toMatchObject({
      message: expect.stringContaining("outcome is unknown"),
    });
  });

  it.effect("tells the agent to list the folder before it repeats a move nobody is sure of", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const uncertain: ReadonlyArray<HostComputerResult> = [
          { _tag: "refused", reason: "not_available", message: "Uncertain" },
          { _tag: "refused", reason: "human_in_control", message: "Uncertain" },
          { _tag: "acted", verified: false, note: "It is at /Users/me/plan.txt" },
        ];
        const moves: ReadonlyArray<HostComputerAction> = [
          { _tag: "move_file", from: "/Users/me/plan.txt", to: "/Users/me/Old/plan.txt" },
          { _tag: "trash_file", path: "/Users/me/plan.txt" },
          { _tag: "undo_last" },
        ];
        const press: HostComputerAction = { _tag: "press_element", snapshot: "s1", ref: "e1" };
        let result = uncertain[0]!;
        const host = mac();
        const side = yield* answer(
          broker,
          { ...host, hostComputer: { ...host.hostComputer!, capabilities: ["hands"] } },
          () => ({ result, audit: [] }),
        );
        let sent = 0;
        for (result of uncertain) {
          for (const action of [...moves, press]) {
            const operation = { scope, requester, operationId: `move-${++sent}`, action };
            yield* broker.invoke(operation);
            const reply = yield* broker.invoke(operation);
            const again =
              reply._tag === "refused"
                ? reply.message
                : reply._tag === "acted"
                  ? (reply.note ?? "")
                  : "";
            expect(again.includes("List the folder first"), again).toBe(action !== press);
            expect(again).not.toContain("plan");
          }
        }
        expect(side.seen).toHaveLength(sent);
      }),
    ),
  );

  it.effect("does not send an operation again late in the same session", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const line = (kind: "session_approved" | "session_ended") => ({
          id: `audit-${kind}`,
          at: "2026-10-30T12:00:00.000Z",
          kind,
          sessionId: "session-1",
          threadId: scope.threadId,
          detail: kind === "session_ended" ? "agent" : "approved",
        });
        const side = yield* answer(broker, mac(), ({ request }) => ({
          result: { _tag: "done" },
          audit: request.action._tag === "start_session" ? [line("session_approved")] : [],
        }));
        const start = { _tag: "start_session", purpose: "Work", apps: ["Safari"] } as const;
        yield* broker.invoke({ scope, requester, action: start });
        yield* broker.invoke(keyed);
        yield* TestClock.adjust(50 * 60_000);
        expect(yield* broker.invoke(keyed)).toMatchObject({
          note: expect.stringContaining("Already completed"),
        });
        expect(side.seen).toHaveLength(2);
        yield* broker.recordAudit({
          clientId: mac().clientId,
          environmentId,
          connectionId: "any",
          focused: true,
          hostComputerAudit: [line("session_ended")],
        });
        yield* TestClock.adjust(QUARTER);
        yield* broker.invoke(keyed);
        expect(side.seen).toHaveLength(3);
      }),
    ),
  );

  it.effect("sends work by name only to an app that says it can do it", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        const older = yield* answer(broker, mac(), () => done);
        const newer = yield* answer(
          broker,
          {
            ...windows,
            hostComputer: { ...windows.hostComputer!, capabilities: ["hands", "something_later"] },
          },
          () => ({ result: { _tag: "acted", verified: true }, audit: [] }),
        );
        const press = { _tag: "press_element", snapshot: "s1", ref: "e1" } as const;

        const refusal = yield* broker.invoke({ scope, requester, device: "mac", action: press });
        expect(refusal).toMatchObject({ _tag: "refused", reason: "not_available" });
        expect(older.seen).toHaveLength(0);

        expect(
          yield* broker.invoke({ scope, requester, device: "pc", action: press }),
        ).toMatchObject({ _tag: "acted", verified: true });
        expect(newer.seen.map((event) => event.request.action)).toEqual([press]);
      }),
    ),
  );

  describe("a request that says to ask first", () => {
    const click = { _tag: "left_click", at: { x: 1, y: 1 } } as const;
    const asking = (host: PreviewAutomationHost): PreviewAutomationHost => ({
      ...host,
      hostComputer: {
        ...host.hostComputer!,
        capabilities: [HOST_COMPUTER_ASK_FIRST_CAPABILITY],
      },
    });

    it.effect("goes only to an app that can ask, and never without the field", () =>
      run(
        Effect.gen(function* () {
          const broker = yield* makeBroker;
          const older = yield* answer(
            broker,
            mac({ hostComputer: { ...mac().hostComputer!, capabilities: ["hands"] } }),
            () => done,
          );
          const newer = yield* answer(broker, asking(windows), () => done);
          const operation = { scope, requester, action: click };

          expect(
            yield* broker.invoke({ ...operation, device: "mac", askFirst: true }),
          ).toMatchObject({
            _tag: "refused",
            reason: "not_available",
            message: expect.stringContaining("too old to ask"),
          });
          expect(older.seen).toHaveLength(0);

          yield* broker.invoke({ ...operation, device: "pc", askFirst: true });
          yield* broker.invoke({ ...operation, device: "pc" });
          expect(newer.seen[0]?.request).toMatchObject({
            action: click,
            askFirst: true,
            timeoutMs: 180_000,
          });
          expect(newer.seen[1]?.request).not.toHaveProperty("askFirst");
          expect(newer.seen[1]?.request.timeoutMs).toBe(30_000);
        }),
      ),
    );

    it.effect("is refused for an action that cannot be asked about", () =>
      run(
        Effect.gen(function* () {
          const broker = yield* makeBroker;
          const side = yield* answer(broker, asking(mac()), () => done);
          for (const action of [
            { _tag: "screenshot" },
            { _tag: "mouse_move", at: { x: 1, y: 1 } },
            { _tag: "left_mouse_up" },
            { _tag: "end_session" },
          ] as const) {
            expect(
              yield* broker.invoke({ scope, requester, action, askFirst: true }),
              action._tag,
            ).toMatchObject({ _tag: "refused", reason: "invalid_action" });
          }
          expect(side.seen).toHaveLength(0);
        }),
      ),
    );

    it.effect("is another operation than the same action without it", () =>
      run(
        Effect.gen(function* () {
          const broker = yield* makeBroker;
          const side = yield* answer(broker, asking(mac()), () => done);
          yield* broker.invoke({ ...keyed, askFirst: true });
          expect(yield* broker.invoke(keyed)).toMatchObject({ reason: "invalid_action" });
          expect(yield* broker.invoke({ ...keyed, askFirst: true })).toMatchObject({
            note: expect.stringContaining("Already completed"),
          });
          expect(side.seen).toHaveLength(1);
        }),
      ),
    );

    it.effect("is not sent when an older app took the place of the one that could ask", () =>
      run(
        Effect.gen(function* () {
          const settings = yield* ServerSettings.ServerSettingsService;
          const reading = yield* Deferred.make<void>();
          const resume = yield* Deferred.make<void>();
          let pause = false;
          const broker = yield* makeBroker.pipe(
            Effect.provideService(ServerSettings.ServerSettingsService, {
              ...settings,
              getSettings: Effect.gen(function* () {
                if (pause) {
                  pause = false;
                  yield* Deferred.succeed(reading, undefined);
                  yield* Deferred.await(resume);
                }
                return yield* settings.getSettings;
              }),
            }),
          );
          const old = yield* answer(broker, asking(mac()), () => done);
          pause = true;
          const pending = yield* broker
            .invoke({ scope, requester, action: click, askFirst: true })
            .pipe(Effect.forkScoped);
          yield* Deferred.await(reading);
          const replacement = yield* answer(broker, mac(), () => done);
          yield* Fiber.await(old.fiber);
          yield* Deferred.succeed(resume, undefined);
          expect(yield* Fiber.join(pending)).toMatchObject({
            reason: "not_available",
            message: expect.stringContaining("too old to ask"),
          });
          expect(old.seen).toHaveLength(0);
          expect(replacement.seen).toHaveLength(0);
        }),
      ),
    );
  });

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

  it.effect("refuses a malformed answer but keeps what the computer recorded", () =>
    run(
      Effect.gen(function* () {
        const broker = yield* makeBroker;
        yield* answer(broker, mac(), () => "malformed");
        const result = yield* broker.invoke({ scope, requester, action: { _tag: "screenshot" } });
        expect(result).toMatchObject({ _tag: "refused", reason: "not_available" });
        const sql = yield* SqlClient.SqlClient;
        expect(yield* sql`SELECT kind, action FROM host_control_events`).toEqual([
          { kind: "action", action: "left_click" },
        ]);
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

  describe("saved trust after the owner stops control", () => {
    const owner = { ...requester, startedBy: "owner" };
    const start = { _tag: "start_session" as const, apps: ["Safari"], purpose: "Tidy up" };
    const otherThread = ThreadId.make("thread-other");
    const audit = (
      kind: "session_approved" | "session_ended",
      detail: string,
      threadId = scope.threadId,
    ) => ({
      id: `session-1-${kind}`,
      at: "2026-12-21T15:00:00.000Z",
      kind,
      sessionId: "session-1",
      threadId,
      detail,
    });
    const approved = audit("session_approved", "15 min");
    /** What the computer hears: the owner with a message to go by, without one, or automation. */
    const WITHOUT_TIME = "owner, asks unless a session is open";

    /**
     * Stores `lines`, then asks the Mac for a session in a run the owner wrote to `writtenAfter`
     * milliseconds later (negative: before). The lines come from the Mac, or from a PC that is
     * still connected or has gone since.
     */
    const heardAfter = (
      lines: ReadonlyArray<ReturnType<typeof audit>>,
      writtenAfter: number | undefined,
      input: {
        readonly action?: HostComputerAction;
        readonly requester?: typeof requester & { readonly startedBy?: string };
        readonly from?: "mac" | "pc" | "pc, gone since";
      } = {},
    ) =>
      run(
        Effect.gen(function* () {
          const { from = "mac", ...request } = input;
          const broker = yield* makeBroker;
          const { seen } = yield* answer(broker, mac(), () => done);
          yield* TestClock.adjust(1_000);
          const stored = yield* DateTime.now;
          const store = broker.recordAudit({
            clientId: from === "mac" ? "client-mac" : "client-pc",
            environmentId,
            connectionId: "any",
            focused: true,
            hostComputerAudit: lines,
          });
          if (from === "mac") yield* store;
          else {
            const pc = answer(broker, windows, () => done).pipe(Effect.andThen(store));
            yield* from === "pc" ? pc : Effect.scoped(pc);
          }
          yield* broker.invoke({
            scope,
            device: "mac",
            requester: owner,
            action: start,
            ...(writtenAfter === undefined
              ? {}
              : {
                  ownerMessageAt: DateTime.formatIso(
                    DateTime.add(stored, { milliseconds: writtenAfter }),
                  ),
                }),
            ...request,
          });
          const heard = seen[0]!.request.requester;
          return heard.startedBy === "owner" &&
            heard.ownerMessageAt === undefined &&
            seen[0]!.request.action._tag === "start_session"
            ? WITHOUT_TIME
            : heard.startedBy;
        }),
      );

    it.effect("starts on trust when nothing was stopped, or the last session just finished", () =>
      Effect.gen(function* () {
        expect(yield* heardAfter([], -500)).toBe("owner");
        for (const reason of ["agent", "expired", "screen_locked", "helper_stopped"]) {
          const ended = audit("session_ended", reason);
          expect(yield* heardAfter([approved, ended], -500)).toBe("owner");
        }
      }),
    );

    it.effect("tells the desktop app which requests are the owner's own voice", () =>
      run(
        Effect.gen(function* () {
          const broker = yield* makeBroker;
          const { seen } = yield* answer(broker, mac(), () => done);
          const click = { _tag: "left_click", at: { x: 1, y: 1 } } as const;
          for (const action of [start, click]) {
            yield* broker.invoke({ scope, requester: { ...owner, byVoice: true }, action });
            yield* broker.invoke({ scope, requester: owner, action });
          }
          expect(seen.map(({ request }) => request.requester.byVoice)).toEqual([
            true,
            undefined,
            true,
            undefined,
          ]);
        }),
      ),
    );

    it.effect("asks again after Esc, Stop or the stop shortcut until the owner writes again", () =>
      Effect.gen(function* () {
        for (const reason of ["escape", "stopped", "kill_switch"]) {
          const lines = [approved, audit("session_ended", reason)];
          expect(yield* heardAfter(lines, -500)).toBe("automation");
          expect(yield* heardAfter(lines, 0)).toBe("automation");
          expect(yield* heardAfter(lines, 1)).toBe("owner");
        }
      }),
    );

    it.effect("treats a session whose end never arrived as stopped", () =>
      Effect.gen(function* () {
        const others = [audit("session_approved", "15 min", otherThread)];
        expect(yield* heardAfter(others, -500)).toBe("automation");
        expect(yield* heardAfter(others, 1)).toBe("owner");
      }),
    );

    it.effect("lets a thread hear about its own open session, without vouching for a new one", () =>
      Effect.gen(function* () {
        expect(yield* heardAfter([approved], -500)).toBe(WITHOUT_TIME);
        expect(yield* heardAfter([approved], 1)).toBe("owner");
      }),
    );

    it.effect("holds a Stop on another computer for the thread it stopped, and no other", () =>
      Effect.gen(function* () {
        const stopped = (threadId = scope.threadId) => [
          audit("session_approved", "15 min", threadId),
          audit("session_ended", "escape", threadId),
        ];
        for (const from of ["pc", "pc, gone since"] as const) {
          expect(yield* heardAfter(stopped(), -500, { from })).toBe("automation");
          expect(yield* heardAfter(stopped(), 1, { from })).toBe("owner");
          expect(yield* heardAfter(stopped(otherThread), -500, { from })).toBe("owner");
        }
        // Still running there, or it left before it could say how that ended.
        expect(yield* heardAfter([approved], -500, { from: "pc" })).toBe("owner");
        expect(yield* heardAfter([approved], -500, { from: "pc, gone since" })).toBe("automation");
      }),
    );

    it.effect("asks when it is not known when the owner wrote", () =>
      Effect.gen(function* () {
        expect(yield* heardAfter([], undefined)).toBe("automation");
      }),
    );

    it.effect("tells the computer this server's time with every request", () =>
      run(
        Effect.gen(function* () {
          const broker = yield* makeBroker;
          const { seen } = yield* answer(broker, mac(), () => done);
          yield* TestClock.adjust(90_000);
          const now = DateTime.formatIso(yield* DateTime.now);
          const screenshot = { _tag: "screenshot" as const };
          for (const [from, action] of [
            [owner, start],
            [requester, start],
            [owner, screenshot],
          ] as const)
            yield* broker.invoke({ scope, device: "mac", requester: from, action });
          expect(seen.map(({ request }) => request.requester.sentAt)).toEqual([now, now, now]);
        }),
      ),
    );

    it.effect("never promotes automation, and leaves the other actions' origin alone", () =>
      Effect.gen(function* () {
        const automation = { ...requester, startedBy: "automation" };
        expect(yield* heardAfter([], -500, { requester: automation })).toBe("automation");
        expect(yield* heardAfter([], -500, { requester })).toBeUndefined();
        expect(yield* heardAfter([approved], -500, { action: { _tag: "screenshot" } })).toBe(
          "owner",
        );
      }),
    );
  });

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
