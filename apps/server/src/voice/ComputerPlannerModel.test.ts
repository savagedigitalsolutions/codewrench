// @effect-diagnostics preferSchemaOverJson:off - reads the raw requests, and asserts that the serialized logs never contain the marker.
import * as NodeHttp2 from "node:http2";
import * as NodeNet from "node:net";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcess from "effect/unstable/process/ChildProcess";
import * as ChildProcessSpawner from "effect/unstable/process/ChildProcessSpawner";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { makePlannerConnection } from "./ComputerPlannerConnection.ts";
import * as ComputerPlannerModel from "./ComputerPlannerModel.ts";
import { buildPlannerPrompt } from "./ComputerPlannerPrompt.ts";

/** Stands in screens, replies, error texts and the key, and may turn up in no log. */
const MARKER = "zebra-marker";
const KEY = `sk-test-${MARKER}`;
const HANG = "hang";
const DROP = "drop";

type Reply = { readonly status: number; readonly body: string } | typeof HANG | typeof DROP;

interface Asked {
  readonly headers: NodeHttp2.IncomingHttpHeaders;
  readonly body: string;
  readonly session: NodeHttp2.Http2Session | undefined;
  readonly answer: (reply: Reply) => void;
  /** Settles with the code the client closed the request with. */
  readonly closed: Promise<number>;
}

const prompt = buildPlannerPrompt({
  request: `Press Save ${MARKER}`,
  history: [],
  screen: {
    os: "macos",
    app: "Notes",
    title: `Trip ${MARKER}`,
    windows: [],
    elements: [
      {
        ref: "e1",
        role: "button",
        name: `Save ${MARKER}`,
        value: "",
        bounds: { x: 0, y: 0, width: 100, height: 18 },
        enabled: true,
        focused: false,
        actions: ["press"],
      },
    ],
    truncated: false,
  },
});

const press = { action: "press_element", ref: "e1" } as const;
const typed = { action: "set_element_text", ref: "e1", text: MARKER } as const;
const message = (extra: object = {}): Reply => ({
  status: 200,
  body: JSON.stringify({
    model: "claude-sonnet-5-6",
    stop_reason: "tool_use",
    content: [
      { type: "thinking", thinking: "", signature: MARKER },
      { type: "tool_use", id: "t1", name: "StructuredOutput", input: { next: press } },
    ],
    usage: { input_tokens: 11, cache_read_input_tokens: 22, output_tokens: 33 },
    ...extra,
  }),
});
const answering = (next: unknown): Reply =>
  message({ content: [{ type: "tool_use", id: "t1", name: "StructuredOutput", input: { next } }] });
const failing = (status: number, type: string, text = "", code?: string): Reply => ({
  status,
  body: JSON.stringify({
    type: "error",
    error: { type, message: `${text} ${MARKER}`, details: code ? { error_code: code } : null },
  }),
});

/**
 * A server that speaks what the API speaks, on a socket file, because the owner's server refuses
 * connections to its own ports. `respond` gets the number of the request, from 1.
 */
const fakeApi = Effect.fnUntraced(function* (respond: (nth: number) => Reply) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const socket = path.join(yield* fileSystem.makeTempDirectoryScoped({ prefix: "planner-" }), "s");
  return yield* Effect.acquireRelease(
    Effect.promise(async () => {
      const asked: Asked[] = [];
      const waiting: Array<{ readonly count: number; readonly go: () => void }> = [];
      const sessions = new Set<NodeHttp2.ServerHttp2Session>();
      let connections = 0;
      const server = NodeHttp2.createServer();
      server.on("session", (session) => {
        connections += 1;
        sessions.add(session);
        session.on("error", () => undefined);
        session.once("close", () => sessions.delete(session));
      });
      server.on("stream", (stream, headers) => {
        const { session } = stream;
        const chunks: Buffer[] = [];
        const closed = new Promise<number>((resolve) => {
          stream.once("close", () => resolve(stream.rstCode ?? 0));
        });
        stream.on("error", () => undefined);
        stream.on("data", (chunk: Buffer) => chunks.push(chunk));
        stream.on("end", () => {
          const answer = (reply: Reply) => {
            if (reply === HANG || stream.destroyed) return;
            if (reply === DROP) return void stream.session?.destroy();
            stream.respond({ ":status": reply.status, "content-type": "application/json" });
            stream.end(reply.body);
          };
          const body = Buffer.concat(chunks).toString("utf8");
          asked.push({ headers, body, session, answer, closed });
          for (const { count, go } of waiting) if (asked.length >= count) go();
          answer(respond(asked.length));
        });
      });
      await new Promise<void>((resolve) => server.listen(socket, resolve));
      return {
        asked,
        connect: () =>
          NodeHttp2.connect("http://planner.test", {
            createConnection: () => NodeNet.connect(socket),
          }),
        connections: () => connections,
        sessions,
        /** Waits until this many requests have come in. */
        until: (count: number) =>
          Effect.promise(
            () =>
              new Promise<void>((go) => {
                if (asked.length >= count) go();
                else waiting.push({ count, go });
              }),
          ),
        stop: () =>
          new Promise<void>((resolve) => {
            for (const session of sessions) session.destroy();
            server.close(() => resolve());
          }),
      };
    }),
    (api) => Effect.promise(api.stop),
  );
});

const switches = { voiceComputerPlanner: true, voiceComputer: true, voiceDirectorCall: true };

interface Setup {
  readonly on?: Partial<typeof switches>;
  readonly env?: Record<string, string>;
  /** What the server's secret store holds for the planner. Null: nothing. */
  readonly key?: string | null;
  /** Comes before every read of the settings. */
  readonly beforeSettings?: Effect.Effect<void>;
}

const encode = (text: string) => new TextEncoder().encode(text);

const storeKey = (key: string | null) =>
  Effect.gen(function* () {
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    yield* key === null
      ? secrets.remove(ComputerPlannerModel.PLANNER_KEY_SECRET)
      : secrets.set(ComputerPlannerModel.PLANNER_KEY_SECRET, encode(key));
  });

/** The planner's model in front of the fake API, on whatever state directory is around it. */
const withModel = <A, E, R>(
  connect: () => NodeHttp2.ClientHttp2Session,
  setup: Setup,
  use: (at: {
    readonly open: ComputerPlannerModel.ComputerPlannerModel["Service"]["open"];
    readonly logs: ReadonlyArray<string>;
    readonly turn: (on: Partial<typeof switches>) => Effect.Effect<void>;
  }) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const logs: string[] = [];
    const settingsWith = (on: Partial<typeof switches>) => ({
      ...DEFAULT_SERVER_SETTINGS,
      director2: { ...DEFAULT_SERVER_SETTINGS.director2, ...switches, ...on },
    });
    let current = settingsWith(setup.on ?? {});
    const changes = yield* Queue.unbounded<typeof current>();
    const layer = ComputerPlannerModel.layer.pipe(
      Layer.provide(
        Layer.mock(ServerSettings.ServerSettingsService)({
          getSettings: Effect.andThen(
            setup.beforeSettings ?? Effect.void,
            Effect.sync(() => current),
          ),
          subscribeChanges: Effect.succeed(Stream.fromQueue(changes)),
        }),
      ),
      Layer.provide(Layer.succeed(ComputerPlannerModel.PlannerConnect, connect)),
      Layer.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: setup.env ?? {} }))),
      Layer.provideMerge(
        Logger.layer(
          [
            Logger.make((entry) => {
              logs.push(JSON.stringify([entry.message, String(entry.cause)]));
            }),
          ],
          { mergeWithExisting: false },
        ),
      ),
    );
    yield* storeKey(setup.key === undefined ? KEY : setup.key);
    const result = yield* Effect.gen(function* () {
      const { open } = yield* ComputerPlannerModel.ComputerPlannerModel;
      return yield* use({
        open,
        logs,
        turn: (on) =>
          Effect.suspend(() => {
            current = settingsWith(on);
            return Queue.offer(changes, current);
          }),
      });
    }).pipe(Effect.provide(layer));
    assert.notInclude(logs.join("\n"), MARKER);
    return result;
  });

const inTempDirectory = Layer.fresh(
  ServerConfig.layerTest(process.cwd(), { prefix: "planner-model-" }),
).pipe(Layer.provideMerge(NodeServices.layer));
const inTempState = ServerSecretStore.layer.pipe(Layer.provideMerge(inTempDirectory));

const both = (line: ReturnType<ComputerPlannerModel.ComputerPlannerModel["Service"]["open"]>) =>
  Effect.promise(() => {
    const { first, second } = line.ask({ step: 1, prompt }, new AbortController().signal);
    return Promise.all([first, second]);
  });

const reasons = (replies: ReadonlyArray<{ readonly ok: boolean; readonly reason?: string }>) =>
  replies.map((reply) => (reply.ok ? "ok" : reply.reason));

describe("ComputerPlannerModel", () => {
  it.effect("asks twice for the same thing, the way the model was tested", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi(() => message());
      yield* withModel(api.connect, {}, ({ open, logs }) =>
        Effect.gen(function* () {
          const replies = yield* both(open());
          assert.deepStrictEqual(replies, [
            { ok: true, action: press },
            { ok: true, action: press },
          ]);
          assert.lengthOf(api.asked, 2);
          assert.strictEqual(api.asked[0]!.body, api.asked[1]!.body);
          assert.strictEqual(api.connections(), 1);
          const { headers, body } = api.asked[0]!;
          assert.strictEqual(headers[":path"], "/v1/messages");
          assert.strictEqual(headers["x-api-key"], KEY);
          assert.isUndefined(headers.authorization);
          const sent = JSON.parse(body);
          assert.strictEqual(sent.model, "claude-sonnet-5-6");
          assert.deepStrictEqual(sent.output_config, { effort: "low" });
          assert.deepStrictEqual(sent.system, [
            { type: "text", text: prompt.system, cache_control: { type: "ephemeral" } },
          ]);
          assert.deepStrictEqual(sent.messages, [{ role: "user", content: prompt.user }]);
          assert.strictEqual(sent.tools[0].name, "StructuredOutput");
          assert.include(JSON.stringify(sent.tools[0].input_schema), '"enum":["e1"]');
          for (const unsent of ["temperature", "tool_choice", "fallbacks", "stream"])
            assert.notProperty(sent, unsent);
          assert.lengthOf(logs, 2);
          assert.include(logs[0]!, '"cacheReadTokens":22');
          assert.include(logs[0]!, '"outputTokens":33');
        }),
      );
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("hands back the first answer without waiting for the second", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi((nth) => (nth === 1 ? answering(press) : HANG));
      yield* withModel(api.connect, {}, ({ open }) =>
        Effect.gen(function* () {
          const replies = open().ask({ step: 1, prompt }, new AbortController().signal);
          assert.isTrue((yield* Effect.promise(() => replies.first)).ok);
          api.asked[1]!.answer(answering(typed));
          assert.deepStrictEqual(yield* Effect.promise(() => replies.second), {
            ok: true,
            action: typed,
          });
        }),
      );
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("keeps the slots apart when the second answer comes in first", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi((nth) => (nth === 1 ? HANG : answering({ action: "done" })));
      yield* withModel(api.connect, {}, ({ open }) =>
        Effect.gen(function* () {
          const replies = open().ask({ step: 1, prompt }, new AbortController().signal);
          yield* Effect.promise(() => replies.second);
          api.asked[0]!.answer(message());
          assert.deepStrictEqual(yield* Effect.promise(() => replies.first), {
            ok: true,
            action: press,
          });
        }),
      );
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("drops the second request once the step is decided and keeps the connection", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi((nth) => (nth === 2 ? HANG : message()));
      yield* withModel(api.connect, {}, ({ open }) =>
        Effect.gen(function* () {
          const line = open();
          const replies = line.ask({ step: 1, prompt }, new AbortController().signal);
          yield* Effect.promise(() => replies.first);
          yield* api.until(2);
          replies.cancel();
          assert.deepStrictEqual(yield* Effect.promise(() => replies.second), {
            ok: false,
            reason: "cancelled",
          });
          assert.strictEqual(
            yield* Effect.promise(() => api.asked[1]!.closed),
            NodeHttp2.constants.NGHTTP2_CANCEL,
          );
          assert.deepStrictEqual(reasons(yield* both(line)), ["ok", "ok"]);
          assert.strictEqual(api.connections(), 1);
        }),
      );
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("cancels both requests on Stop, and sends nothing after it", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi(() => HANG);
      yield* withModel(api.connect, {}, ({ open }) =>
        Effect.gen(function* () {
          const line = open();
          const stop = new AbortController();
          const replies = line.ask({ step: 1, prompt }, stop.signal);
          yield* api.until(2);
          stop.abort();
          const got = yield* Effect.promise(() => Promise.all([replies.first, replies.second]));
          assert.deepStrictEqual(reasons(got), ["cancelled", "cancelled"]);
          yield* Effect.promise(() => Promise.all(api.asked.map(({ closed }) => closed)));

          const late = line.ask({ step: 2, prompt }, stop.signal);
          assert.deepStrictEqual(reasons([yield* Effect.promise(() => late.first)]), ["cancelled"]);
          line.close();
          assert.deepStrictEqual(reasons(yield* both(line)), ["cancelled", "cancelled"]);
          assert.lengthOf(api.asked, 2);
        }),
      );
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("names why the service said no, and does not ask again", () =>
    Effect.gen(function* () {
      const cases: ReadonlyArray<readonly [Reply, string]> = [
        [failing(401, "authentication_error"), "key_refused"],
        [failing(403, "permission_error"), "key_refused"],
        [failing(402, "billing_error"), "credit_used_up"],
        [failing(400, "invalid_request_error", "Your credit balance is too low"), "credit_used_up"],
        [failing(429, "rate_limit_error", "", "enforced_spend_limit_reached"), "credit_used_up"],
        [failing(429, "rate_limit_error"), "rate_limited"],
        [failing(400, "invalid_request_error", "tools.0: no"), "request_refused"],
        [failing(404, "not_found_error"), "request_refused"],
        [failing(413, "request_too_large"), "too_large"],
        [failing(500, "api_error"), "service_error"],
        [failing(529, "overloaded_error"), "service_error"],
        [{ status: 502, body: `<html>${MARKER}</html>` }, "service_error"],
        [{ status: 302, body: "" }, "request_refused"],
      ];
      const api = yield* fakeApi((nth) => cases[Math.ceil(nth / 2) - 1]![0]);
      yield* withModel(api.connect, {}, ({ open }) =>
        Effect.gen(function* () {
          const line = open();
          for (const [, reason] of cases)
            assert.deepStrictEqual(reasons(yield* both(line)), [reason, reason]);
          assert.lengthOf(api.asked, cases.length * 2);
        }),
      );
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("takes nothing but one whole action for an answer", () =>
    Effect.gen(function* () {
      const tool = { type: "tool_use", id: "t", name: "StructuredOutput", input: { next: press } };
      const cases: ReadonlyArray<readonly [Reply, string]> = [
        [{ status: 200, body: `{"content":[{"${MARKER}` }, "bad_reply"],
        [{ status: 200, body: "" }, "bad_reply"],
        [message({ content: [] }), "bad_reply"],
        [message({ content: [{ type: "text", text: MARKER }] }), "bad_reply"],
        [message({ stop_reason: "end_turn", content: [tool] }), "bad_reply"],
        [message({ stop_reason: "max_tokens" }), "bad_reply"],
        [message({ content: [tool, tool] }), "bad_reply"],
        [message({ content: [{ ...tool, name: "Other" }] }), "bad_reply"],
        [message({ content: [{ ...tool, input: press }] }), "bad_reply"],
        [answering({ action: "press_element" }), "bad_reply"],
        [answering({ action: "format_disk", ref: MARKER }), "bad_reply"],
        [answering({ ...press, note: MARKER }), "bad_reply"],
        [message({ stop_reason: "refusal", content: [] }), "model_refused"],
        [{ status: 200, body: `{"content":"${MARKER.repeat(8_000)}"}` }, "too_large"],
      ];
      const api = yield* fakeApi((nth) => cases[Math.ceil(nth / 2) - 1]![0]);
      yield* withModel(api.connect, {}, ({ open }) =>
        Effect.gen(function* () {
          const line = open();
          for (const [, reason] of cases)
            assert.deepStrictEqual(reasons(yield* both(line)), [reason, reason]);
          assert.lengthOf(api.asked, cases.length * 2);
        }),
      );
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("does not send a prompt that is too large", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi(() => message());
      yield* withModel(api.connect, {}, ({ open }) =>
        Effect.gen(function* () {
          const huge = { ...prompt, user: MARKER.repeat(8_000) };
          const { first } = open().ask({ step: 1, prompt: huge }, new AbortController().signal);
          assert.deepStrictEqual(reasons([yield* Effect.promise(() => first)]), ["too_large"]);
          assert.lengthOf(api.asked, 0);
        }),
      );
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("asks again once when the connection drops, and only then", () =>
    Effect.gen(function* () {
      const once = yield* fakeApi((nth) => (nth === 1 ? HANG : nth === 2 ? DROP : message()));
      yield* withModel(once.connect, {}, ({ open }) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(reasons(yield* both(open())), ["ok", "ok"]);
          assert.lengthOf(once.asked, 4);
          assert.strictEqual(once.connections(), 2);
        }),
      );
      const always = yield* fakeApi((nth) => (nth % 2 === 1 ? HANG : DROP));
      yield* withModel(always.connect, {}, ({ open }) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(reasons(yield* both(open())), ["disconnected", "disconnected"]);
          assert.lengthOf(always.asked, 4);
        }),
      );
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("says when there is nothing to connect to", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi(() => message());
      yield* Effect.promise(api.stop);
      yield* withModel(api.connect, {}, ({ open }) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(reasons(yield* both(open())), ["unreachable", "unreachable"]);
        }),
      );
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("gives up after 15 seconds and cancels the request", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi((nth) => (nth === 1 ? message() : HANG));
      yield* withModel(api.connect, {}, ({ open }) =>
        Effect.gen(function* () {
          const replies = open().ask({ step: 1, prompt }, new AbortController().signal);
          assert.isTrue((yield* Effect.promise(() => replies.first)).ok);
          yield* api.until(2);
          yield* TestClock.adjust("15 seconds");
          assert.deepStrictEqual(reasons([yield* Effect.promise(() => replies.second)]), [
            "timeout",
          ]);
          yield* Effect.promise(() => api.asked[1]!.closed);
          assert.lengthOf(api.asked, 2);
        }),
      );
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("asks the next step on a new connection after a timeout", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi((nth) => (nth <= 2 ? HANG : message()));
      yield* withModel(api.connect, {}, ({ open }) =>
        Effect.gen(function* () {
          const line = open();
          const replies = line.ask({ step: 1, prompt }, new AbortController().signal);
          yield* api.until(2);
          assert.strictEqual(api.connections(), 1);
          yield* TestClock.adjust("15 seconds");
          const got = yield* Effect.promise(() => Promise.all([replies.first, replies.second]));
          assert.deepStrictEqual(reasons(got), ["timeout", "timeout"]);
          assert.deepStrictEqual(reasons(yield* both(line)), ["ok", "ok"]);
          assert.isAbove(api.connections(), 1);
          assert.notStrictEqual(api.asked[2]!.session, api.asked[0]!.session);
          assert.strictEqual(api.asked[2]!.session, api.asked[3]!.session);
        }),
      );
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("gives up after 15 seconds when the settings or the key can't be read", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi(() => message());
      const timesOut = (setup: Setup, reached: Deferred.Deferred<void>) =>
        withModel(api.connect, setup, ({ open }) =>
          Effect.gen(function* () {
            const replies = open().ask({ step: 1, prompt }, new AbortController().signal);
            yield* Deferred.await(reached);
            yield* TestClock.adjust("15 seconds");
            const got = yield* Effect.promise(() => Promise.all([replies.first, replies.second]));
            assert.deepStrictEqual(reasons(got), ["timeout", "timeout"]);
          }),
        );
      const settingsReached = yield* Deferred.make<void>();
      yield* timesOut(
        {
          beforeSettings: Effect.andThen(
            Deferred.succeed(settingsReached, undefined),
            Effect.never,
          ),
        },
        settingsReached,
      );
      const keyReached = yield* Deferred.make<void>();
      yield* timesOut({}, keyReached).pipe(
        Effect.provide(
          Layer.mock(ServerSecretStore.ServerSecretStore)({
            set: () => Effect.void,
            onChange: () => Effect.void,
            get: () => Effect.andThen(Deferred.succeed(keyReached, undefined), Effect.never),
          }),
        ),
      );
      assert.lengthOf(api.asked, 0);
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect(
    "isn't held by a count that hangs and can't be interrupted, and recovers after it",
    () =>
      Effect.gen(function* () {
        const api = yield* fakeApi(() => message());
        const reached = yield* Deferred.make<void>();
        const diskBack = yield* Deferred.make<void>();
        const fileSystem = yield* FileSystem.FileSystem;
        const hung = {
          ...fileSystem,
          exists: (path: string) =>
            path.endsWith("computer-planner-requests.json")
              ? Deferred.succeed(reached, undefined).pipe(
                  Effect.andThen(Deferred.await(diskBack)),
                  Effect.uninterruptible,
                  Effect.andThen(fileSystem.exists(path)),
                )
              : fileSystem.exists(path),
        } satisfies FileSystem.FileSystem;
        yield* withModel(api.connect, {}, ({ open }) =>
          Effect.gen(function* () {
            const line = open();
            const ask = () => line.ask({ step: 1, prompt }, new AbortController().signal);
            const answers = ({ first, second }: ReturnType<typeof ask>) =>
              Effect.promise(() => Promise.all([first, second]));

            const holding = ask();
            yield* Deferred.await(reached);
            const waiting = open().ask({ step: 1, prompt }, new AbortController().signal);
            yield* Effect.promise(() => new Promise((resolve) => setImmediate(resolve)));
            yield* TestClock.adjust("15 seconds");
            assert.deepStrictEqual(reasons(yield* answers(holding)), ["timeout", "timeout"]);
            assert.deepStrictEqual(reasons(yield* answers(waiting)), ["timeout", "timeout"]);

            const stopped = ask();
            stopped.cancel();
            assert.deepStrictEqual(reasons(yield* answers(stopped)), ["cancelled", "cancelled"]);
            assert.lengthOf(api.asked, 0);

            yield* Deferred.succeed(diskBack, undefined);
            assert.deepStrictEqual(reasons(yield* answers(ask())), ["ok", "ok"]);
            assert.lengthOf(api.asked, 2);
            // What was given up is not counted afterwards.
            const { stateDir } = yield* ServerConfig.ServerConfig;
            const path = yield* Path.Path;
            assert.strictEqual(
              yield* fileSystem.readFileString(
                path.join(stateDir, "computer-planner-requests.json"),
              ),
              '{"month":"1970-01","requests":2}',
            );
          }),
        ).pipe(Effect.provideService(FileSystem.FileSystem, hung));
      }).pipe(Effect.provide(inTempState)),
  );

  it.effect("stops at the limit for one call and starts afresh in the next", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi(() => message());
      const env = { CODEWRENCH_PLANNER_REQUESTS_PER_CALL: "5" };
      yield* withModel(api.connect, { env }, ({ open }) =>
        Effect.gen(function* () {
          const line = open();
          assert.deepStrictEqual(reasons(yield* both(line)), ["ok", "ok"]);
          assert.deepStrictEqual(reasons(yield* both(line)), ["ok", "ok"]);
          // One is left, which is not enough for a step.
          assert.deepStrictEqual(reasons(yield* both(line)), ["call_limit", "call_limit"]);
          assert.lengthOf(api.asked, 4);
          assert.deepStrictEqual(reasons(yield* both(open())), ["ok", "ok"]);
        }),
      );
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("lets the environment lower the limits, down to nothing, but not raise them", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi(() => message());
      const higher = {
        CODEWRENCH_PLANNER_REQUESTS_PER_CALL: "121",
        CODEWRENCH_PLANNER_REQUESTS_PER_MONTH: "999999999",
      };
      yield* withModel(api.connect, { env: higher }, ({ open }) =>
        Effect.gen(function* () {
          const line = open();
          for (let step = 1; step <= 60; step += 1)
            assert.deepStrictEqual(reasons(yield* both(line)), ["ok", "ok"]);
          assert.deepStrictEqual(reasons(yield* both(line)), ["call_limit", "call_limit"]);
          assert.lengthOf(api.asked, 120);

          const { stateDir } = yield* ServerConfig.ServerConfig;
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          yield* fileSystem.writeFileString(
            path.join(stateDir, "computer-planner-requests.json"),
            '{"month":"1970-01","requests":2998}',
          );
          assert.deepStrictEqual(reasons(yield* both(open())), ["ok", "ok"]);
          assert.deepStrictEqual(reasons(yield* both(open())), ["month_limit", "month_limit"]);
          assert.lengthOf(api.asked, 122);
        }),
      );
      yield* withModel(
        api.connect,
        { env: { CODEWRENCH_PLANNER_REQUESTS_PER_CALL: "0" } },
        ({ open }) =>
          Effect.gen(function* () {
            assert.deepStrictEqual(reasons(yield* both(open())), ["call_limit", "call_limit"]);
          }),
      );
      yield* TestClock.setTime(Date.parse("2026-12-27T12:00:00.000Z"));
      yield* withModel(
        api.connect,
        { env: { CODEWRENCH_PLANNER_REQUESTS_PER_MONTH: "0" } },
        ({ open }) =>
          Effect.gen(function* () {
            assert.deepStrictEqual(reasons(yield* both(open())), ["month_limit", "month_limit"]);
          }),
      );
      assert.lengthOf(api.asked, 122);
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("counts the month across restarts, repeats included, until the next month", () =>
    Effect.gen(function* () {
      yield* TestClock.setTime(Date.parse("2026-12-31T12:00:00.000Z"));
      const api = yield* fakeApi((nth) => (nth === 1 ? HANG : nth === 2 ? DROP : message()));
      const env = { CODEWRENCH_PLANNER_REQUESTS_PER_MONTH: "7" };
      yield* withModel(api.connect, { env }, ({ open }) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(reasons(yield* both(open())), ["ok", "ok"]);
          assert.lengthOf(api.asked, 4);
        }),
      );
      yield* withModel(api.connect, { env }, ({ open }) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(reasons(yield* both(open())), ["ok", "ok"]);
          assert.deepStrictEqual(reasons(yield* both(open())), ["month_limit", "month_limit"]);
          assert.lengthOf(api.asked, 6);
          yield* TestClock.setTime(Date.parse("2027-01-01T00:00:00.000Z"));
          assert.deepStrictEqual(reasons(yield* both(open())), ["ok", "ok"]);
        }),
      );
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("sends nothing when the count can't be read or a limit is mistyped", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi(() => message());
      const env = { CODEWRENCH_PLANNER_REQUESTS_PER_MONTH: "3,000" };
      yield* withModel(api.connect, { env }, ({ open }) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(reasons(yield* both(open())), ["month_limit", "month_limit"]);
        }),
      );
      const { stateDir } = yield* ServerConfig.ServerConfig;
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      yield* fileSystem.makeDirectory(stateDir, { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(stateDir, "computer-planner-requests.json"),
        "{not json",
      );
      yield* withModel(api.connect, {}, ({ open }) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(reasons(yield* both(open())), [
            "count_unavailable",
            "count_unavailable",
          ]);
        }),
      );
      assert.lengthOf(api.asked, 0);
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("sends nothing and connects to nothing while a switch is off", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi(() => message());
      for (const off of Object.keys(switches))
        yield* withModel(api.connect, { on: { [off]: false } }, ({ open }) =>
          Effect.gen(function* () {
            assert.deepStrictEqual(reasons(yield* both(open())), ["switched_off", "switched_off"]);
          }),
        );
      assert.lengthOf(api.asked, 0);
      assert.strictEqual(api.connections(), 0);
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("cancels what is running when it is switched off", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi(() => HANG);
      yield* withModel(api.connect, {}, ({ open, turn }) =>
        Effect.gen(function* () {
          const replies = open().ask({ step: 1, prompt }, new AbortController().signal);
          yield* api.until(2);
          yield* turn({ voiceComputerPlanner: false });
          const got = yield* Effect.promise(() => Promise.all([replies.first, replies.second]));
          assert.deepStrictEqual(reasons(got), ["switched_off", "switched_off"]);
          yield* Effect.promise(() => Promise.all(api.asked.map(({ closed }) => closed)));
          assert.lengthOf(api.asked, 2);
        }),
      );
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("asks nothing without a usable key of its own, whatever the environment holds", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi(() => message());
      const env = {
        CODEWRENCH_PLANNER_ANTHROPIC_KEY: KEY,
        ANTHROPIC_API_KEY: KEY,
        ANTHROPIC_AUTH_TOKEN: KEY,
        ANTHROPIC_BASE_URL: "http://planner.test",
        OPENROUTER_API_KEY: KEY,
      };
      for (const key of [null, " ", `${KEY}\n${KEY}`, `${KEY}é`])
        yield* withModel(api.connect, { env, key }, ({ open }) =>
          Effect.gen(function* () {
            assert.deepStrictEqual(reasons(yield* both(open())), ["no_key", "no_key"]);
          }),
        );
      assert.strictEqual(api.connections(), 0);
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("stops every open line when the key is removed or replaced, like a switch-off", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi(() => HANG);
      yield* withModel(api.connect, { key: `${KEY}-1` }, ({ open }) =>
        Effect.gen(function* () {
          const lines = [open(), open()];
          /** Changes the key while both lines wait for an answer. */
          const during = Effect.fnUntraced(function* (change: string | null) {
            const before = api.asked.length;
            const asks = lines.map((line) =>
              line.ask({ step: 1, prompt }, new AbortController().signal),
            );
            yield* api.until(before + 4);
            yield* storeKey(change);
            const got = yield* Effect.promise(() =>
              Promise.all(asks.flatMap(({ first, second }) => [first, second])),
            );
            assert.deepStrictEqual(reasons(got), Array(4).fill("key_changed"));
            yield* Effect.promise(() => Promise.all(api.asked.map(({ closed }) => closed)));
            assert.lengthOf(api.asked, before + 4);
          });
          yield* during(`${KEY}-2\n`);
          yield* during(null);
          for (const line of lines)
            assert.deepStrictEqual(reasons(yield* both(line)), ["no_key", "no_key"]);
          yield* storeKey(`${KEY}-3`);
          yield* during(`${KEY}-4`);
        }),
      );
      assert.deepStrictEqual(
        api.asked.map(({ headers }) => headers["x-api-key"]),
        ["-1", "-2", "-3"].flatMap((end) => Array<string>(4).fill(`${KEY}${end}`)),
      );
    }).pipe(Effect.provide(inTempState)),
  );

  it.effect("reads the key for every step, so a change nobody announced counts as well", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi(() => message());
      let kept: string | null = `${KEY}-1`;
      const silent = Layer.mock(ServerSecretStore.ServerSecretStore)({
        set: () => Effect.void,
        onChange: () => Effect.void,
        get: () => Effect.sync(() => Option.map(Option.fromNullOr(kept), encode)),
      });
      yield* withModel(api.connect, {}, ({ open }) =>
        Effect.gen(function* () {
          const line = open();
          assert.deepStrictEqual(reasons(yield* both(line)), ["ok", "ok"]);
          kept = `${KEY}-2`;
          assert.deepStrictEqual(reasons(yield* both(line)), ["ok", "ok"]);
          kept = null;
          assert.deepStrictEqual(reasons(yield* both(line)), ["no_key", "no_key"]);
        }),
      ).pipe(Effect.provide(silent));
      assert.deepStrictEqual(
        api.asked.map(({ headers }) => headers["x-api-key"]),
        ["-1", "-1", "-2", "-2"].map((end) => `${KEY}${end}`),
      );
    }).pipe(Effect.provide(inTempDirectory)),
  );

  it.effect("says there is no key when the store can't be read, and logs nothing of why", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi(() => message());
      const broken = Layer.mock(ServerSecretStore.ServerSecretStore)({
        set: () => Effect.void,
        onChange: () => Effect.void,
        get: () =>
          Effect.fail(
            new ServerSecretStore.SecretStoreReadError({ resource: MARKER, cause: MARKER }),
          ),
      });
      yield* withModel(api.connect, {}, ({ open }) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(reasons(yield* both(open())), ["no_key", "no_key"]);
        }),
      ).pipe(Effect.provide(broken));
      assert.strictEqual(api.connections(), 0);
    }).pipe(Effect.provide(inTempDirectory)),
  );

  it.effect("leaves the key out of the environment and of the processes it starts", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi(() => message());
      yield* withModel(api.connect, {}, ({ open }) =>
        Effect.gen(function* () {
          assert.deepStrictEqual(reasons(yield* both(open())), ["ok", "ok"]);
          assert.notInclude(JSON.stringify(process.env), MARKER);
          // Started the way an agent is: with everything this process has in its environment.
          const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
          const seen = yield* spawner.string(
            ChildProcess.make(
              process.execPath,
              ["-e", "process.stdout.write(JSON.stringify([process.env, process.argv]))"],
              { extendEnv: true, env: { PLANNER_CHILD: "started" } },
            ),
          );
          assert.include(seen, '"PLANNER_CHILD":"started"');
          assert.notInclude(seen, MARKER);
        }),
      );
      assert.strictEqual(api.asked[0]?.headers["x-api-key"], KEY);
    }).pipe(Effect.provide(inTempState)),
  );
});

describe("makePlannerConnection", () => {
  it.effect("pings, replaces a connection the other side ended, and closes for good", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi(() => message());
      const connection = makePlannerConnection(api.connect, 10);
      const pinged = (known?: NodeHttp2.ServerHttp2Session) =>
        Effect.promise(async () => {
          for (;;) {
            const session = [...api.sessions].find((candidate) => candidate !== known);
            if (session !== undefined) {
              await new Promise<void>((resolve) => session.once("ping", () => resolve()));
              return session;
            }
            await new Promise((resolve) => setImmediate(resolve));
          }
        });
      connection.warm();
      const session = yield* pinged();
      session.close();
      const next = yield* pinged(session);
      const ended = new Promise<void>((resolve) => next.once("close", () => resolve()));
      connection.close();
      yield* Effect.promise(() => ended);
      assert.strictEqual(api.connections(), 2);
      assert.lengthOf(api.asked, 0);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("lets a replaced connection finish what is on it, and closes it with the rest", () =>
    Effect.gen(function* () {
      const api = yield* fakeApi((nth) => (nth === 2 ? message() : HANG));
      const connection = makePlannerConnection(api.connect);
      const post = connection.post({ path: "/", headers: {}, body: "", maxReplyBytes: 10_000 });
      const start = Effect.forkChild(post, { startImmediately: true });

      const finishing = yield* start;
      yield* api.until(1);
      connection.replace();
      assert.strictEqual((yield* post).kind, "answered");
      assert.notStrictEqual(api.asked[1]!.session, api.asked[0]!.session);
      api.asked[0]!.answer(message());
      assert.strictEqual((yield* Fiber.join(finishing)).kind, "answered");

      const cut = yield* start;
      yield* api.until(3);
      connection.replace();
      connection.close();
      assert.strictEqual((yield* Fiber.join(cut)).kind, "disconnected");
      assert.strictEqual(api.asked[2]!.session, api.asked[1]!.session);
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
