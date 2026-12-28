import { Atom, AtomRegistry } from "effect/unstable/reactivity";
import { executeAtomQuery } from "./runtime.ts";
import { expect, it } from "@effect/vitest";
import { vi } from "vite-plus/test";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Stream from "effect/Stream";
import { EnvironmentId, type VoiceDirectorStreamEvent } from "@t3tools/contracts";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type { RpcSession } from "../rpc/session.ts";
import { remoteHttpClientLayer } from "../rpc/http.ts";
import { createVoiceConversationAtoms, interruptibleSpeech } from "./voiceConversation.ts";

it.effect("prevents dispatch of a cancelled speech request", () =>
  Effect.gen(function* () {
    const dispatch = vi.fn(() => 1);
    const controller = new AbortController();
    const speech = interruptibleSpeech(Effect.sync(dispatch), controller.signal);
    controller.abort();
    const fiber = yield* Effect.forkChild(speech);
    expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true);
    expect(dispatch).not.toHaveBeenCalled();
  }),
);

it.effect("interrupts the underlying request while it is reading a response", () =>
  Effect.gen(function* () {
    const controller = new AbortController();
    const started = Deferred.makeUnsafe<AbortSignal>();
    const request = Effect.promise<void>((signal) => {
      Deferred.doneUnsafe(started, Effect.succeed(signal));
      return new Promise(() => {});
    });
    const fiber = yield* Effect.forkChild(interruptibleSpeech(request, controller.signal));
    const active = yield* Deferred.await(started);
    expect(active.aborted).toBe(false);
    controller.abort();
    expect(Exit.isFailure(yield* Fiber.await(fiber))).toBe(true);
    expect(active.aborted).toBe(true);
  }),
);

it.effect("releases cancellation listeners and returns completed speech", () =>
  Effect.gen(function* () {
    const controller = new AbortController();
    const remove = vi.spyOn(controller.signal, "removeEventListener");
    const value = yield* interruptibleSpeech(
      Effect.yieldNow.pipe(Effect.as("spoken")),
      controller.signal,
    );
    expect(value).toBe("spoken");
    expect(remove).toHaveBeenCalled();
  }),
);

it("settles the waiting voice command on interruption", async () => {
  const registry = AtomRegistry.make();
  const controller = new AbortController();
  const started = Promise.withResolvers<void>();
  const request = Effect.promise<never>(() => {
    started.resolve();
    return new Promise(() => {});
  });
  try {
    const result = executeAtomQuery(
      registry,
      Atom.make(interruptibleSpeech(request, controller.signal)),
    );
    await started.promise;
    controller.abort();
    expect((await result)._tag).toBe("Failure");
  } finally {
    registry.dispose();
  }
});

const TARGET = new PrimaryConnectionTarget({
  environmentId: EnvironmentId.make("environment-1"),
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

const connectedVoice = Effect.fnUntraced(function* (
  fetchFn: typeof fetch,
  httpAuthorization: PreparedConnection["httpAuthorization"] = null,
) {
  const prepared: PreparedConnection = {
    environmentId: TARGET.environmentId,
    label: TARGET.label,
    httpBaseUrl: TARGET.httpBaseUrl,
    socketUrl: "wss://environment.example.test/ws",
    httpAuthorization,
    target: TARGET,
  };
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TARGET,
    state: yield* SubscriptionRef.make(AVAILABLE_CONNECTION_STATE),
    session: yield* SubscriptionRef.make(Option.none<RpcSession>()),
    prepared: yield* SubscriptionRef.make(Option.some(prepared)),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
    wakeConfirmed: Stream.never,
  });
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_id, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const voice = createVoiceConversationAtoms(
    Atom.runtime(
      Layer.merge(
        Layer.succeed(
          EnvironmentRegistry.EnvironmentRegistry,
          EnvironmentRegistry.EnvironmentRegistry.of({
            run,
          } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]),
        ),
        remoteHttpClientLayer(fetchFn),
      ),
    ),
  );
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (atoms) =>
    Effect.sync(() => atoms.dispose()),
  );
  return { registry, voice };
});

/** A machine whose Director reply the test writes piece by piece. */
const streamedTurn = Effect.gen(function* () {
  const body = new TransformStream<Uint8Array, Uint8Array>();
  const writer = body.writable.getWriter();
  const asked = Promise.withResolvers<AbortSignal | null | undefined>();
  const { registry, voice } = yield* connectedVoice((_request, init) => {
    asked.resolve(init?.signal);
    return Promise.resolve(
      new Response(body.readable, { headers: { "content-type": "application/x-ndjson" } }),
    );
  });
  const controller = new AbortController();
  const events: VoiceDirectorStreamEvent[] = [];
  let arrived = Promise.withResolvers<void>();
  const result = voice.directorStream.run(registry, {
    environmentId: TARGET.environmentId,
    input: {
      turn: { callId: "call-0001", action: "utterance", text: "What needs me?" },
      signal: controller.signal,
      onEvent: (event) => {
        events.push(event);
        arrived.resolve();
        arrived = Promise.withResolvers();
      },
    },
  });
  return {
    asked: asked.promise,
    abort: () => controller.abort(),
    close: () => writer.close(),
    events,
    next: () => arrived.promise,
    result,
    write: (text: string) => void writer.write(new TextEncoder().encode(text)),
  };
});

it.live("hands over each part of a Director reply as it arrives", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const turn = yield* streamedTurn;
      yield* Effect.promise(() => turn.asked);
      const first = turn.next();
      // Packets do not end where events do.
      turn.write('{"type":"sentence","index":0,"text":"Two need');
      turn.write(' you.","filler":false}\n{"type":"spo');
      yield* Effect.promise(() => first);
      expect(turn.events).toEqual([
        { type: "sentence", index: 0, text: "Two need you.", filler: false },
      ]);
      turn.write('ken","index":0,"spoken":true}\n');
      yield* Effect.promise(turn.close);
      expect((yield* Effect.promise(() => turn.result))._tag).toBe("Success");
      expect(turn.events.map((event) => event.type)).toEqual(["sentence", "spoken"]);
    }),
  ),
);

it.live("ends the request at the server when the person talks over it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const turn = yield* streamedTurn;
      const signal = yield* Effect.promise(() => turn.asked);
      const first = turn.next();
      turn.write('{"type":"sentence","index":0,"text":"Two need you.","filler":false}\n');
      yield* Effect.promise(() => first);
      turn.abort();
      expect((yield* Effect.promise(() => turn.result))._tag).toBe("Failure");
      expect(signal?.aborted).toBe(true);
    }),
  ),
);

const step = (action: "check_in" | "end") => ({
  environmentId: TARGET.environmentId,
  input: { callId: "call-0001", action },
});

it.live.each([
  ["a cookie", null, { credentials: "include" }],
  ["a token", { _tag: "Bearer", token: "test-token" }, {}],
] as const)(
  "hangs up with %s in a request that outlives the page, before the page is gone",
  ([, authorization, credential]) =>
    Effect.scoped(
      Effect.gen(function* () {
        const requests: RequestInit[] = [];
        const { registry, voice } = yield* connectedVoice((_request, init) => {
          requests.push(init ?? {});
          return new Promise(() => {});
        }, authorization);
        void voice.director.run(registry, step("check_in"));
        void voice.director.run(registry, step("end"));
        // A closing page runs no further task, so the request must already be on its way.
        expect(requests).toHaveLength(2);
        expect(requests[0]?.keepalive).toBeUndefined();
        expect(requests[1]).toMatchObject({ keepalive: true, method: "POST", ...credential });
        expect(new Headers(requests[1]?.headers).get("authorization")).toBe(
          authorization && "Bearer test-token",
        );
      }),
    ),
);
