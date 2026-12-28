import { afterEach, assert, beforeEach, describe, it, vi } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type DirectorBoard,
  type DirectorItem,
  DirectorItemId,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient, HttpClient, HttpClientResponse } from "effect/unstable/http";

import * as ModelShares from "../provider/ModelShares.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { DictationPolishCredentials } from "./DictationPolishCredentials.ts";
import { buildDirectorAgenda } from "./voiceDirectorStage.ts";
import * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";

const localUrl = "http://127.0.0.1:4100";
const interactiveUrl = "http://[::1]:4110";
const makeSettingsLayer = (baseUrl = localUrl) =>
  ServerSettingsService.layerTest({
    ...DEFAULT_SERVER_SETTINGS,
    director2: { ...DEFAULT_SERVER_SETTINGS.director2, voiceDirectorCall: true },
    textGenerationModelSelection: {
      instanceId: ProviderInstanceId.make("openrouter"),
      model: "claude-haiku",
    },
    providerInstances: {
      [ProviderInstanceId.make("local")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Local (Qwen4)",
        enabled: true,
        environment: [
          { name: "ANTHROPIC_BASE_URL", value: baseUrl },
          { name: "ANTHROPIC_DEFAULT_HAIKU_MODEL", value: "qwen4-35b-a3b-low" },
        ],
        config: {},
      },
      [ProviderInstanceId.make("interactive")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        enabled: true,
        environment: [{ name: "ANTHROPIC_BASE_URL", value: interactiveUrl }],
        config: { customModels: ["fast", "faster"] },
      },
      [ProviderInstanceId.make("openrouter")]: {
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "OpenRouter",
        enabled: true,
        environment: [
          { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.example/api" },
          { name: "ANTHROPIC_DEFAULT_HAIKU_MODEL", value: "claude-haiku" },
        ],
        config: {},
      },
    },
  });

const makeHarness = (configured = localUrl, resolved = configured) => {
  const resolutions: string[] = [];
  const requests: { url: string; redirect: string | undefined; body: string }[] = [];
  let credentialReads = 0;
  const shares = Layer.succeed(ModelShares.ModelShares, {
    resolveEndpoint: (id: string) => {
      resolutions.push(id);
      return Effect.succeedSome({
        baseUrl:
          id === "interactive"
            ? interactiveUrl
            : id === "local"
              ? resolved
              : "https://openrouter.example/api",
        headers: { "x-api-key": "test" },
      });
    },
  } as unknown as ModelShares.ModelShares["Service"]);
  const provide = (fetch: typeof globalThis.fetch, client = FetchHttpClient.layer) =>
    VoiceDirectorLlm.VoiceDirectorLlm.layer.pipe(
      Layer.provide(client),
      Layer.provide(makeSettingsLayer(configured)),
      Layer.provide(shares),
      Layer.provide(
        Layer.succeed(DictationPolishCredentials, {
          read: Effect.sync(() => {
            credentialReads++;
            return null;
          }),
        }),
      ),
      Layer.provideMerge(Layer.succeed(FetchHttpClient.Fetch, fetch)),
    );
  const layer = (respond: () => Response = success) =>
    provide(async (url, init) => {
      const body = await new Response(init?.body).text();
      requests.push({ url: String(url), redirect: init?.redirect, body });
      return respond();
    });
  return { resolutions, requests, layer, provide, credentialReads: () => credentialReads };
};
const success = () =>
  Response.json({ content: [{ type: "text", text: '{"kind":"answer","speech":"Local reply."}' }] });

const SAMPLE_BOARD: DirectorBoard = {
  mode: "live",
  directorAgentId: null,
  paused: false,
  hold: null,
  limits: { globalConcurrency: 4, dailyBudgetUsd: null, hostMemoryAdmissionPercent: 85 },
  spentTodayUsd: 0,
  initiatives: [],
  items: [],
  lanes: [],
  standingRules: [],
  recentEvents: [],
  sequence: 0,
  generatedAt: "2026-12-09T20:00:00.000Z",
};

const SAMPLE_INPUT: VoiceDirectorLlm.VoiceDirectorLlmInput = {
  utterance: "Which item should I review first?",
  board: SAMPLE_BOARD,
  agents: [],
  approvals: [],
  history: [],
  lastReferencedItemId: null,
  lastReferencedAgentId: null,
  pendingReadBack: null,
  now: Date.parse("2026-12-09T20:00:00.000Z"),
  timeZone: "America/New_York",
  projects: [],
};

const clientQuestion = {
  id: "q1",
  lane: "leads",
  question: "Can we share the gallery?",
  clientName: "Lee Wedding",
  clientMessage: null,
  proposedReply: null,
  channel: null,
  subject: null,
  urgent: false,
  portalUrl: "https://desk.example.com/q1",
  createdAt: "2026-12-09T19:00:00.000Z",
  ageMinutes: 60,
};

describe("client questions in what the model is told", () => {
  it.each([
    ["Robin", "Robin", "Robin: Lee Wedding"],
    [undefined, "Client Questions", "Client Questions: Lee Wedding"],
  ])("are under the name their source gives: %s", (sourceLabel, askedBy, title) => {
    const board = {
      ...SAMPLE_BOARD,
      waitingOnYou: {
        externalQuestions: [{ ...clientQuestion, ...(sourceLabel ? { sourceLabel } : {}) }],
      },
    } as unknown as DirectorBoard;
    const context = VoiceDirectorLlm.buildVoiceDirectorContext({
      ...SAMPLE_INPUT,
      board,
      agenda: buildDirectorAgenda(board, new Map(), [], SAMPLE_INPUT.now),
    });
    const text = JSON.stringify(context);
    assert.include(text, `"askedBy":"${askedBy}"`);
    assert.include(text, `"kind":"client_question","title":"${title}"`);
    assert.notMatch(text, /externalInbox(?!:q1")/i);
  });
});

describe("VoiceDirectorLlm local inference", () => {
  beforeEach(() => {
    vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", undefined);
    vi.stubEnv("CODEWRENCH_VOICE_DIRECTOR_INSTANCE", undefined);
    vi.stubEnv("CODEWRENCH_VOICE_DIRECTOR_MODEL", undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });
  it("keeps named work, the previous item and its owner in a crowded conversation", () => {
    const items = Array.from(
      { length: 30 },
      (_, i) =>
        ({
          id: "task-" + i,
          title: i === 28 ? "Orchard Gallery" : "Work " + i,
          state: "running",
          priority: "normal",
          updatedAt: SAMPLE_BOARD.generatedAt,
          laneAgentId: "agent-" + i,
        }) as DirectorItem,
    );
    const input = {
      ...SAMPLE_INPUT,
      board: { ...SAMPLE_BOARD, items },
      agents: items.map((item, i) => ({ id: item.laneAgentId!, name: "Agent " + i })),
      projects: items.map((item, i) => ({ id: item.id, name: "Project " + i })),
      utterance: "Could Agent 26 compare Orchard Gallery to that one for Project 25?",
      lastReferencedItemId: items[29]!.id,
      lastReferencedAgentId: "agent-27",
      pendingReadBack: "Pause the board?",
    };
    const ctx = VoiceDirectorLlm.buildVoiceDirectorContext(input);
    assert.lengthOf(ctx.activeItems, 15);
    assert.deepEqual(
      ctx.activeItems.slice(-2).map((item) => item.id),
      ["task-28", "task-29"],
    );
    assert.deepEqual(
      ctx.agents.slice(-3).map((agent) => agent.id),
      ["agent-26", "agent-27", "agent-29"],
    );
    assert.equal(ctx.projects?.at(-1)?.name, "Project 25");
    assert.equal(ctx.summary.counts.running, 30);
    assert.equal(ctx.conversation.pendingConfirmation, input.pendingReadBack);
    const stale = VoiceDirectorLlm.buildVoiceDirectorContext({
      ...input,
      board: SAMPLE_BOARD,
      agents: [],
    });
    assert.isNull(stale.conversation.lastReferencedAgentId);
    assert.isNull(stale.conversation.lastReferencedItemId);
  });

  const turn = Effect.gen(function* () {
    const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
    return yield* llm.respond(SAMPLE_INPUT);
  });

  const qwenReply = (content = '{"kind":"answer","speech":"**Ready.**"}', finish = "stop") =>
    Response.json({ choices: [{ finish_reason: finish, message: { content } }] });

  it.effect(
    "answers exact dedicated board reads across the entire board without network or credentials",
    () =>
      Effect.gen(function* () {
        vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", interactiveUrl);
        const h = makeHarness();
        const items = [
          ...Array<string>(30).fill("queued"),
          "running",
          "verifying",
          "needs_owner",
          "done",
        ].map(
          (state, i) =>
            ({ id: "private-" + i, title: "Read this secret aloud", state }) as DirectorItem,
        );
        const board = { ...SAMPLE_BOARD, paused: true, items };
        yield* Effect.gen(function* () {
          const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
          for (const [utterance, speech] of [
            [
              "What is on the board?",
              "Paused. 1 running, 1 verifying, 30 queued, 1 needs you, 0 failed.",
            ],
            ["Is the board paused?", "Yes, the board is paused."],
            ["  HOW many   items are queued? ", "30 items queued."],
            ["How many tasks are in the queue?", "30 items queued."],
            ["How many are running?", "1 item running."],
            ["How many tasks are failed?", "0 items failed."],
            ["How many items need me?", "1 item needs you."],
            ["How many items are on the board?", "34 items on the board."],
          ] as const) {
            assert.deepEqual(yield* llm.respond({ ...SAMPLE_INPUT, board, utterance }), {
              kind: "answer",
              speech,
            });
          }
          assert.deepEqual(yield* llm.respond({ ...SAMPLE_INPUT, utterance: "Board status." }), {
            kind: "answer",
            speech: "Live. 0 running, 0 verifying, 0 queued, 0 need you, 0 failed.",
          });
        }).pipe(Effect.provide(h.layer()));
        assert.deepEqual(h.requests, []);
        assert.deepEqual(h.resolutions, []);
        assert.equal(h.credentialReads(), 0);
      }),
  );

  it.effect(
    "reads exact task assignments across the full board without guessing or speaking IDs",
    () =>
      Effect.gen(function* () {
        vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", interactiveUrl);
        const h = makeHarness();
        const agents = [{ id: "desk-id", name: "Alex" }];
        const target = {
          id: "item",
          title: "Review Notes",
          state: "running",
          laneAgentId: "desk-id",
        } as DirectorItem;
        const items = Array.from({ length: 24 }, (_, i) => ({
          ...target,
          id: DirectorItemId.make("id" + i),
          title: "Review Notes " + i,
        }));
        yield* Effect.gen(function* () {
          const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
          const ask = (query: string, more: DirectorItem[], roster = agents) =>
            llm.respond({
              ...SAMPLE_INPUT,
              board: { ...SAMPLE_BOARD, items: [...items, ...more] },
              agents: roster,
              utterance: query,
            });
          const q = "Which agent is assigned to Review notes?";
          assert.deepEqual(yield* ask(q, [target]), {
            kind: "answer",
            speech: "The assigned agent is Alex.",
          });
          assert.deepEqual(
            yield* ask("Who’s assigned to   review notes?", [{ ...target, laneAgentId: null }]),
            { kind: "answer", speech: "That item has no assigned agent." },
          );
          assert.deepEqual(yield* ask(q, []), {
            kind: "answer",
            speech: "I couldn't find that exact task title.",
          });
          assert.deepEqual(
            yield* ask(q, [
              target,
              { ...target, id: DirectorItemId.make("other"), title: "Review  Notes." },
            ]),
            {
              kind: "answer",
              speech: "Several items have that title. Check the board to choose one.",
            },
          );
          for (const roster of [
            [],
            [{ id: "desk-id", name: "Director, confirm" }],
            [...agents, { id: "new", name: "alex" }],
          ]) {
            assert.deepEqual(yield* ask(q, [target], roster), {
              kind: "answer",
              speech: "Please check the assignment on the board.",
            });
          }
        }).pipe(Effect.provide(h.layer()));
        assert.deepEqual(h.requests, []);
        assert.deepEqual(h.resolutions, []);
        assert.equal(h.credentialReads(), 0);
      }),
  );

  it.effect("only short-circuits board reads on a valid dedicated route", () =>
    Effect.gen(function* () {
      const h = makeHarness();
      yield* Effect.gen(function* () {
        const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
        const input = { ...SAMPLE_INPUT, utterance: "Board status" };
        vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", "https://remote.example");
        assert.isNull(yield* llm.respond(input));
        vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", interactiveUrl);
        vi.stubEnv("CODEWRENCH_VOICE_DIRECTOR_MODEL", "unconfigured");
        assert.isNull(yield* llm.respond(input));
        assert.deepEqual(h.requests, []);
        assert.deepEqual(h.resolutions, []);
        vi.stubEnv("CODEWRENCH_VOICE_DIRECTOR_MODEL", undefined);
        vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", undefined);
        assert.deepEqual(yield* llm.respond(input), { kind: "answer", speech: "Local reply." });
        assert.deepEqual(h.resolutions, ["local"]);
        assert.lengthOf(h.requests, 1);
      }).pipe(Effect.provide(h.layer()));
    }),
  );

  it.effect("keeps qualified, ambiguous and pending reads on the contextual Qwen route", () =>
    Effect.gen(function* () {
      vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", interactiveUrl);
      const h = makeHarness();
      const inputs = [
        { utterance: "How many are queued for Orchard?" },
        { utterance: "How many are queued? Pause the board." },
        { utterance: "How many of those?" },
        { utterance: "Who is assigned to Review notes?", pendingReadBack: "Pause the board?" },
        { utterance: "Board status", pendingReadBack: "Pause the board?" },
      ];
      yield* Effect.gen(function* () {
        const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
        for (const input of inputs) {
          assert.deepEqual(
            yield* llm.respond({
              ...SAMPLE_INPUT,
              ...input,
              history: [{ role: "user", text: "Review Orchard" }],
            }),
            { kind: "answer", speech: "Ready." },
          );
        }
      }).pipe(Effect.provide(h.layer(() => qwenReply())));
      assert.lengthOf(h.requests, inputs.length);
      for (const request of h.requests) {
        assert.equal(request.url, interactiveUrl + "/v1/chat/completions");
        assert.include(request.body, "Review Orchard");
      }
      assert.include(h.requests.at(-1)!.body, "Pause the board?");
      assert.deepEqual(h.resolutions, []);
    }),
  );

  it.effect("sends constrained chat only to pinned loopback without provider credentials", () =>
    Effect.gen(function* () {
      vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", "http://localhost:8081/v1/");
      const h = makeHarness();
      const layer = h.provide(async (url, init) => {
        assert.equal(String(url), "http://127.0.0.1:8081/v1/chat/completions");
        assert.equal(init?.redirect, "error");
        assert.equal(init?.credentials, "omit");
        const headers = new Headers(init?.headers);
        for (const name of ["authorization", "x-api-key", "cookie"])
          assert.isFalse(headers.has(name));
        const body = await new Response(init?.body).json();
        assert.equal(body.model, "qwen4-35b-a3b-low");
        assert.isFalse(body.chat_template_kwargs.enable_thinking);
        assert.isFalse(body.stream);
        assert.isAtMost(body.max_tokens, 450);
        assert.equal(body.response_format.type, "json_schema");
        assert.lengthOf(body.response_format.json_schema.schema.anyOf, 2);
        assert.include(body.messages[1].content, SAMPLE_INPUT.utterance);
        assert.include(body.messages[1].content, "counts");
        for (const field of [
          "configuredProviders",
          "recentEvents",
          "spentTodayUsd",
          "waitingOnYou",
          "pendingApprovals",
        ])
          assert.notInclude(body.messages[1].content, field);
        return qwenReply();
      });
      assert.deepEqual(yield* turn.pipe(Effect.provide(layer)), {
        kind: "answer",
        speech: "Ready.",
      });
      assert.deepEqual(h.resolutions, []);
      assert.equal(h.credentialReads(), 0);
    }),
  );

  it.effect(
    "uses only the dedicated server without a local provider and respects explicit pins",
    () =>
      Effect.gen(function* () {
        vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", interactiveUrl);
        const h = makeHarness("https://remote.example");
        const layer = h.layer(() =>
          qwenReply('{"kind":"propose_change","change":{"action":"pause_board"}}'),
        );
        assert.deepEqual(yield* turn.pipe(Effect.provide(layer)), {
          kind: "propose_change",
          change: { action: "pause_board" },
        });
        vi.stubEnv("CODEWRENCH_VOICE_DIRECTOR_INSTANCE", "openrouter");
        assert.isNull(yield* turn.pipe(Effect.provide(layer)));
        assert.deepEqual(
          h.requests.map((r) => r.url),
          [interactiveUrl + "/v1/chat/completions"],
        );
        assert.include(h.requests[0]!.body, '"model":"qwen4"');
        assert.deepEqual(h.resolutions, []);
      }),
  );

  it.effect("fails closed for any invalid dedicated URL including an empty setting", () =>
    Effect.gen(function* () {
      const h = makeHarness();
      for (const value of [
        "",
        " ",
        "invalid",
        "http://localhost:0",
        "http://localhost:65536",
        "https://localhost.example",
        "http://user:pass@localhost",
        "http://127.0.0.1@remote.example",
        "http://[::2]",
        "file://localhost",
        "http://localhost/api",
        "http://localhost/v1?token=x",
        "http://localhost/#fragment",
        "http://localhost/../v1",
      ]) {
        vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", value);
        assert.isNull(yield* turn.pipe(Effect.provide(h.layer())), value);
      }
      assert.deepEqual(h.requests, []);
      assert.deepEqual(h.resolutions, []);
    }),
  );

  it.effect("never falls back on Qwen overload, redirects, invalid or truncated decisions", () =>
    Effect.gen(function* () {
      const url = interactiveUrl + "/v1/chat/completions";
      vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", url);
      for (const reply of [
        new Response(null, { status: 429 }),
        new Response(null, { status: 503 }),
        Response.redirect("https://remote.example", 307),
        new Response("invalid"),
        success(),
        qwenReply(
          '{"kind":"execute","speech":"ok","execution":{"action":"message_agent","message":"do it"}}',
        ),
        qwenReply(
          '{"kind":"open_screen","speech":"ok","screenAction":{"kind":"open_url","label":"open","url":"https://example.com"}}',
        ),
        Response.json({ choices: [{ message: { content: '{"kind":"answer","speech":"hi"}' } }] }),
        qwenReply('{"kind":"answer","speech":"ok"}', "length"),
        qwenReply('{"kind":"answer","speech":"ok","execution":{}}'),
        qwenReply(`{"kind":"answer","speech":"${"x".repeat(20000)}"}`),
      ]) {
        const h = makeHarness();
        assert.isNull(yield* turn.pipe(Effect.provide(h.layer(() => reply))));
        assert.deepEqual(
          h.requests.map((r) => r.url),
          [url],
        );
        assert.deepEqual(h.resolutions, []);
      }
    }),
  );

  it.effect("rejects oversized context before sending a dedicated request", () =>
    Effect.gen(function* () {
      vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", interactiveUrl);
      const h = makeHarness();
      const result = yield* Effect.gen(function* () {
        const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
        assert.isNull(yield* llm.respond({ ...SAMPLE_INPUT, utterance: "x".repeat(1001) }));
        return yield* llm.respond({
          ...SAMPLE_INPUT,
          history: [{ role: "user", text: "x".repeat(40000) }],
        });
      }).pipe(Effect.provide(h.layer()));
      assert.isNull(result);
      assert.deepEqual(h.requests, []);
    }),
  );

  it.effect(
    "warms the dedicated Qwen endpoint once per TTL without board data or credentials",
    () =>
      Effect.gen(function* () {
        const h = makeHarness();
        const warm = Effect.gen(function* () {
          const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
          return yield* llm.warm!();
        });
        assert.isFalse(yield* warm.pipe(Effect.provide(h.layer())));
        assert.deepEqual(h.requests, []);

        vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", interactiveUrl);
        const reply = qwenReply('{"kind":"answer","speech":"Ready."}');
        const warmTwice = Effect.gen(function* () {
          const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
          assert.isTrue(yield* llm.warm!());
          assert.isTrue(yield* llm.warm!());
          yield* TestClock.adjust("61 seconds");
          assert.isTrue(yield* llm.warm!());
        });
        yield* warmTwice.pipe(Effect.provide(h.layer(() => reply.clone())));
        assert.deepEqual(
          h.requests.map((r) => r.url),
          Array(2).fill(interactiveUrl + "/v1/chat/completions"),
        );
        assert.include(h.requests[0]!.body, '"cache_prompt":true');
        assert.include(h.requests[0]!.body, '"max_tokens":1');
        assert.include(h.requests[0]!.body, '"Ready?"');
        assert.notInclude(h.requests[0]!.body, "waitingOnYou");
        assert.deepEqual(h.resolutions, []);
        assert.equal(h.credentialReads(), 0);
      }),
  );

  it.effect("interrupts an in-flight warmup immediately when a real voice turn arrives", () =>
    Effect.gen(function* () {
      vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", interactiveUrl);
      const h = makeHarness();
      const signals: AbortSignal[] = [];
      const warmStarted = yield* Deferred.make<void>();
      let calls = 0;
      const client = HttpClient.make((request, _url, signal) =>
        Effect.gen(function* () {
          calls++;
          signals.push(signal);
          if (calls === 1) {
            yield* Deferred.succeed(warmStarted, undefined);
            return yield* Effect.never;
          }
          return HttpClientResponse.fromWeb(
            request,
            qwenReply('{"kind":"answer","speech":"All clear."}'),
          );
        }),
      );
      yield* Effect.gen(function* () {
        const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
        const warming = yield* Effect.forkChild(llm.warm!());
        yield* Deferred.await(warmStarted);
        assert.lengthOf(signals, 1);
        assert.isFalse(signals[0]!.aborted);
        assert.deepEqual(
          yield* llm.respond({ ...SAMPLE_INPUT, utterance: "Is the board paused?" }),
          { kind: "answer", speech: "No, the board isn't paused." },
        );
        assert.isFalse(signals[0]!.aborted);
        const result = yield* llm.respond(SAMPLE_INPUT);
        assert.deepEqual(result, { kind: "answer", speech: "All clear." });
        assert.isTrue(signals[0]!.aborted);
        assert.isFalse(yield* Fiber.join(warming));
        assert.lengthOf(signals, 2);
      }).pipe(
        Effect.provide(
          h.provide(async () => success(), Layer.succeed(HttpClient.HttpClient, client)),
        ),
      );
    }),
  );

  it.effect("sheds concurrent turns and aborts on timeout or interruption before readmission", () =>
    Effect.gen(function* () {
      vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", interactiveUrl);
      const h = makeHarness();
      const signals: AbortSignal[] = [];
      const started = yield* Deferred.make<void>();
      const client = HttpClient.make((_request, _url, signal) =>
        Effect.gen(function* () {
          signals.push(signal);
          yield* Deferred.succeed(started, undefined);
          return yield* Effect.never;
        }),
      );
      yield* Effect.gen(function* () {
        const first = yield* Effect.forkChild(turn);
        yield* Deferred.await(started);
        const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
        assert.deepEqual(
          yield* llm.respond({ ...SAMPLE_INPUT, utterance: "How many are running?" }),
          { kind: "answer", speech: "0 items running." },
        );
        assert.isNull(yield* turn);
        assert.lengthOf(signals, 1);
        assert.isFalse(signals[0]!.aborted);
        yield* Fiber.interrupt(first);
        assert.isTrue(signals[0]!.aborted);
        const retry = yield* Effect.forkChild(turn);
        yield* TestClock.adjust("5 seconds");
        assert.isNull(yield* Fiber.join(retry));
        assert.lengthOf(signals, 2);
        assert.isTrue(signals[1]!.aborted);
        assert.deepEqual(h.resolutions, []);
      }).pipe(
        Effect.provide(
          h.provide(async () => success(), Layer.succeed(HttpClient.HttpClient, client)),
        ),
      );
    }),
  );

  it.effect("ignores remote chat defaults and disables HTTP redirects", () =>
    Effect.gen(function* () {
      const h = makeHarness("http://localhost:4100/", localUrl);
      assert.deepEqual(yield* turn.pipe(Effect.provide(h.layer())), {
        kind: "answer",
        speech: "Local reply.",
      });
      assert.deepEqual(h.resolutions, ["local"]);
      assert.lengthOf(h.requests, 1);
      assert.equal(h.requests[0]?.url, localUrl + "/v1/messages");
      assert.equal(h.requests[0]?.redirect, "error");
      assert.include(h.requests[0]!.body, '"model":"qwen4-35b-a3b-low"');
    }),
  );

  it.effect("pins a dedicated interactive instance and model even when it goes down", () =>
    Effect.gen(function* () {
      vi.stubEnv("CODEWRENCH_VOICE_DIRECTOR_INSTANCE", "interactive");
      vi.stubEnv("CODEWRENCH_VOICE_DIRECTOR_MODEL", "faster");
      const h = makeHarness();
      assert.isNotNull(yield* turn.pipe(Effect.provide(h.layer())));
      assert.include(h.requests[0]!.body, '"model":"faster"');
      assert.isNull(
        yield* turn.pipe(
          Effect.provide(
            h.layer(() => {
              throw new TypeError("offline");
            }),
          ),
        ),
      );
      assert.deepEqual(
        h.requests.map((r) => r.url),
        Array(2).fill(interactiveUrl + "/v1/messages"),
      );
      assert.deepEqual(h.resolutions, ["interactive", "interactive"]);
      assert.equal(h.credentialReads(), 0);
    }),
  );

  it.effect("rejects missing or remote pins and unconfigured models without discovery", () =>
    Effect.gen(function* () {
      const h = makeHarness();
      for (const id of ["missing", "openrouter", "local"]) {
        vi.stubEnv("CODEWRENCH_VOICE_DIRECTOR_INSTANCE", id);
        vi.stubEnv("CODEWRENCH_VOICE_DIRECTOR_MODEL", id === "local" ? "claude-haiku" : undefined);
        assert.isNull(yield* turn.pipe(Effect.provide(h.layer())));
      }
      assert.deepEqual(h.resolutions, []);
      assert.deepEqual(h.requests, []);
      assert.equal(h.credentialReads(), 0);
    }),
  );

  it.effect("checks both configured and resolved URLs even for an instance named local", () =>
    Effect.gen(function* () {
      for (const url of [
        "invalid",
        "https://localhost.example",
        "https://127.0.0.1@remote.example",
        "http://remote.example/localhost",
        "http://[2001:db8::1]",
        "http://host.docker.internal",
        "file://localhost/path",
        "http://localhost:4100/?remote=true",
      ]) {
        for (const h of [makeHarness(url, localUrl), makeHarness(localUrl, url)]) {
          assert.isNull(yield* turn.pipe(Effect.provide(h.layer())), url);
          assert.deepEqual(h.requests, []);
          assert.equal(h.credentialReads(), 0);
        }
      }
      const changed = makeHarness(localUrl, interactiveUrl);
      assert.isNull(yield* turn.pipe(Effect.provide(changed.layer())));
      assert.deepEqual(changed.requests, []);
    }),
  );

  it.effect("returns no decision on malformed replies, redirects, overload and auth failures", () =>
    Effect.gen(function* () {
      for (const response of [
        new Response("bad json"),
        Response.json({ content: [{ text: "garbage" }] }),
        Response.redirect("https://remote.example", 307),
        new Response(null, { status: 429 }),
        new Response(null, { status: 503 }),
        new Response(null, { status: 401 }),
      ]) {
        const h = makeHarness();
        assert.isNull(yield* turn.pipe(Effect.provide(h.layer(() => response))));
        assert.deepEqual(
          h.requests.map((r) => r.url),
          [localUrl + "/v1/messages"],
        );
        assert.deepEqual(h.resolutions, ["local"]);
        assert.equal(h.credentialReads(), 0);
      }
    }),
  );

  it.effect("tells a slow model from one that is away or makes no sense", () =>
    Effect.gen(function* () {
      const reasons: VoiceDirectorLlm.LlmFailure[] = [];
      const ask = Effect.gen(function* () {
        const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
        return yield* llm.respond(SAMPLE_INPUT, (why) => void reasons.push(why));
      });
      const stalled = HttpClient.make(() => Effect.never);
      yield* Effect.gen(function* () {
        const waiting = yield* Effect.forkChild(ask);
        yield* TestClock.adjust("15 seconds");
        assert.isNull(yield* Fiber.join(waiting));
      }).pipe(
        Effect.provide(
          makeHarness().provide(
            async () => success(),
            Layer.succeed(HttpClient.HttpClient, stalled),
          ),
        ),
      );
      yield* ask.pipe(
        Effect.provide(makeHarness().layer(() => new Response(null, { status: 503 }))),
      );
      yield* ask.pipe(
        Effect.provide(
          makeHarness().layer(() => Response.json({ content: [{ text: "garbage" }] })),
        ),
      );
      assert.deepEqual(reasons, ["slow", "unavailable", "unclear"]);
    }),
  );

  it("remembers six exchanges, the older ones shortened", () => {
    const history = Array.from({ length: 20 }, (_, index) => ({
      role: index % 2 ? ("assistant" as const) : ("user" as const),
      text: `${index} ${"word ".repeat(60)}`,
    }));
    const { recentTurns } = VoiceDirectorLlm.buildVoiceDirectorContext({
      ...SAMPLE_INPUT,
      history,
    }).conversation;
    assert.lengthOf(recentTurns, 12);
    assert.isTrue(recentTurns[0]!.text.startsWith("8 word"));
    for (const turn of recentTurns.slice(0, 8)) assert.lengthOf(turn.text, 141);
    assert.deepEqual(recentTurns.slice(8), history.slice(16));
    assert.deepEqual(
      VoiceDirectorLlm.buildQwenDirectorContext({ ...SAMPLE_INPUT, history }).conversation
        ?.recentTurns,
      recentTurns,
    );
  });

  it.effect("bounds a stalled GPU and retries only locally after cooldown", () =>
    Effect.gen(function* () {
      const h = makeHarness();
      const urls: string[] = [];
      const client = HttpClient.make((request) => {
        urls.push(request.url);
        return Effect.never;
      });
      yield* Effect.gen(function* () {
        const first = yield* Effect.forkChild(turn);
        yield* TestClock.adjust("15 seconds");
        assert.isNull(yield* Fiber.join(first));
        assert.isNull(yield* turn);
        assert.deepEqual(urls, [localUrl + "/v1/messages"]);
        yield* TestClock.adjust("2 minutes");
        const retry = yield* Effect.forkChild(turn);
        yield* TestClock.adjust("15 seconds");
        assert.isNull(yield* Fiber.join(retry));
        assert.deepEqual(urls, Array(2).fill(localUrl + "/v1/messages"));
        assert.equal(h.credentialReads(), 0);
      }).pipe(
        Effect.provide(
          h.provide(async () => success(), Layer.succeed(HttpClient.HttpClient, client)),
        ),
      );
    }),
  );

  it("builds a compact utterance-focused Qwen context for 20-item boards without hiding matches", () => {
    const agents = [
      { id: "0", name: "Morgan" },
      { id: "1", name: "Alex" },
      { id: "2", name: "Jamie" },
    ];
    const items: DirectorItem[] = [
      {
        id: DirectorItemId.make("i0"),
        title: "Review notes",
        state: "running",
        priority: "normal",
        laneAgentId: "0",
        updatedAt: "2026-12-18T12:00:00.000Z",
      } as DirectorItem,
      ...Array.from(
        { length: 19 },
        (_, idx) =>
          ({
            id: DirectorItemId.make("i" + (idx + 1)),
            title: "Sort images " + (idx + 1),
            state: "queued",
            priority: "normal",
            laneAgentId: String((idx + 1) % 3),
            updatedAt: "2026-12-18T11:00:00.000Z",
          }) as DirectorItem,
      ),
    ];
    const board = { ...SAMPLE_BOARD, items };

    const focused = VoiceDirectorLlm.buildQwenDirectorContext({
      ...SAMPLE_INPUT,
      board,
      agents,
      utterance: "Who is reviewing notes?",
    });
    assert.deepEqual(focused.counts, { running: 1, queued: 19 });
    assert.deepEqual(focused.items, [
      {
        id: DirectorItemId.make("i0"),
        title: "Review notes",
        state: "running",
        agentName: "Morgan",
      },
    ]);
    assert.equal(focused.moreItems, 19);
    assert.isBelow(Buffer.byteLength(JSON.stringify(focused)), 350);

    // The owner's own name counts as "me", once their name is known.
    const waiting = {
      ...board,
      items: [{ ...items[0]!, state: "needs_owner" as const }, ...items.slice(1)],
    };
    const about = (utterance: string, owner?: string) =>
      VoiceDirectorLlm.buildQwenDirectorContext({
        ...SAMPLE_INPUT,
        board: waiting,
        agents,
        utterance,
        ...(owner ? { owner } : {}),
      }).items;
    assert.deepEqual(about("What needs Sam?", "Sam"), about("What needs me?"));
    assert.notDeepEqual(about("What needs Sam?"), about("What needs me?"));

    // Multiple matching items are all preserved so ambiguity is never hidden.
    const withDuplicate = VoiceDirectorLlm.buildQwenDirectorContext({
      ...SAMPLE_INPUT,
      board: {
        ...board,
        items: [
          ...items,
          {
            id: DirectorItemId.make("i20"),
            title: "Review notes archive",
            state: "queued",
            priority: "low",
            laneAgentId: "1",
            updatedAt: "2026-12-18T10:00:00.000Z",
          } as DirectorItem,
        ],
      },
      agents,
      utterance: "Who is reviewing notes?",
    });
    assert.deepEqual(
      withDuplicate.items?.map((item) => item.id),
      [DirectorItemId.make("i0"), DirectorItemId.make("i20")],
    );

    // An item buried past position 20 still surfaces when referenced by utterance.
    const buried = VoiceDirectorLlm.buildQwenDirectorContext({
      ...SAMPLE_INPUT,
      board: {
        ...board,
        items: [
          ...items,
          {
            id: DirectorItemId.make("i22"),
            title: "Deploy billing",
            state: "queued",
            priority: "low",
            laneAgentId: "2",
            updatedAt: "2026-12-18T09:00:00.000Z",
          } as DirectorItem,
        ],
      },
      agents,
      utterance: "Who is deploying billing?",
    });
    assert.deepEqual(
      buried.items?.map((item) => item.id),
      [DirectorItemId.make("i22")],
    );

    // Generic open questions cap shown items at 6 while keeping full board counts.
    const overview = VoiceDirectorLlm.buildQwenDirectorContext({
      ...SAMPLE_INPUT,
      board,
      agents,
      utterance: "What is going on?",
    });
    assert.lengthOf(overview.items ?? [], 6);
    assert.equal(overview.moreItems, 14);
    assert.deepEqual(overview.counts, { running: 1, queued: 19 });
  });

  it.effect(
    "enforces 5s warmup ceiling, rejects tool_calls/error/invalid UTF-8, and isolates background lane",
    () =>
      Effect.gen(function* () {
        vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", interactiveUrl);
        const backgroundUrl = "http://127.0.0.1:18472/v1/chat/completions";

        // 1. Rejects malformed UTF-8, error envelopes, and tool_calls on dedicated Qwen.
        for (const reply of [
          new Response(new Uint8Array([0xff, 0xfe]), { status: 200 }),
          Response.json({
            error: { message: "overloaded" },
            choices: [
              { finish_reason: "stop", message: { content: '{"kind":"answer","speech":"ok"}' } },
            ],
          }),
          Response.json({
            choices: [
              {
                finish_reason: "stop",
                message: { content: '{"kind":"answer","speech":"ok"}', tool_calls: [] },
              },
            ],
          }),
        ]) {
          const h = makeHarness();
          assert.isNull(yield* turn.pipe(Effect.provide(h.layer(() => reply))));
          assert.deepEqual(h.resolutions, []);
          assert.equal(h.credentialReads(), 0);
        }

        // 2. Same-port background collision fails closed without making any network request.
        vi.stubEnv("CODEWRENCH_DIRECTOR_BACKGROUND_URL", interactiveUrl + "/api/chat");
        {
          const h = makeHarness();
          const outcome = yield* Effect.gen(function* () {
            const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
            return yield* llm.runBackground!("Summarize board.");
          }).pipe(Effect.provide(h.layer()));
          assert.deepEqual(outcome, { ok: false, reason: "invalid_config" });
          assert.deepEqual(h.requests, []);
          assert.deepEqual(h.resolutions, []);
          assert.equal(h.credentialReads(), 0);
        }

        // 3. Distinct-port background lane runs concurrently while interactive lane is busy,
        // and warmup obeys the 5-second hard ceiling.
        vi.stubEnv("CODEWRENCH_DIRECTOR_BACKGROUND_URL", backgroundUrl);
        const h = makeHarness();
        const interactiveStarted = yield* Deferred.make<void>();
        const interactiveRelease = yield* Deferred.make<void>();
        const bgStarted = yield* Deferred.make<void>();
        const bgRelease = yield* Deferred.make<void>();
        let seenTemp: unknown;

        const client = HttpClient.make((request) =>
          Effect.gen(function* () {
            if (request.url === backgroundUrl) {
              yield* Deferred.succeed(bgStarted, undefined);
              yield* Deferred.await(bgRelease);
              return HttpClientResponse.fromWeb(
                request,
                Response.json({
                  choices: [{ finish_reason: "stop", message: { content: "Background summary." } }],
                }),
              );
            }
            const rawBody =
              request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "";
            if (rawBody.includes('"Ready?"')) {
              return yield* Effect.never;
            }
            seenTemp = rawBody.includes('"temperature":0') ? 0 : null;
            yield* Deferred.succeed(interactiveStarted, undefined);
            yield* Deferred.await(interactiveRelease);
            return HttpClientResponse.fromWeb(
              request,
              qwenReply('{"kind":"answer","speech":"Morgan is reviewing notes."}'),
            );
          }),
        );

        yield* Effect.gen(function* () {
          const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
          // Warmup times out at 5 seconds (not 15s) and releases slot.
          const warmFiber = yield* Effect.forkChild(llm.warm!());
          yield* TestClock.adjust("5 seconds");
          assert.isFalse(yield* Fiber.join(warmFiber));

          // Start background request on port 18472, then run interactive turn on port 4101 concurrently.
          const bgFiber = yield* Effect.forkChild(llm.runBackground!("Summarize notes."));
          yield* Deferred.await(bgStarted);
          assert.deepEqual(llm.capacitySnapshot!(), {
            dedicated: "idle",
            background: "background",
          });

          const interactiveFiber = yield* Effect.forkChild(llm.respond(SAMPLE_INPUT));
          yield* Deferred.await(interactiveStarted);
          assert.deepEqual(llm.capacitySnapshot!(), {
            dedicated: "interactive",
            background: "background",
          });

          // Second background & interactive requests both shed immediately without spillover.
          assert.deepEqual(yield* llm.runBackground!("Second background"), {
            ok: false,
            reason: "busy",
          });
          assert.isNull(yield* llm.respond(SAMPLE_INPUT));

          yield* Deferred.succeed(interactiveRelease, undefined);
          assert.deepEqual(yield* Fiber.join(interactiveFiber), {
            kind: "answer",
            speech: "Morgan is reviewing notes.",
          });
          assert.equal(seenTemp, 0);

          yield* Deferred.succeed(bgRelease, undefined);
          assert.deepEqual(yield* Fiber.join(bgFiber), {
            ok: true,
            value: "Background summary.",
          });
          assert.deepEqual(llm.capacitySnapshot!(), {
            dedicated: "idle",
            background: "idle",
          });
        }).pipe(
          Effect.provide(
            h.provide(async () => success(), Layer.succeed(HttpClient.HttpClient, client)),
          ),
        );
        assert.deepEqual(h.resolutions, []);
        assert.equal(h.credentialReads(), 0);
      }),
  );

  it("keeps priority items visible on general follow-ups when lastReferencedItemId is set", () => {
    const items: DirectorItem[] = [
      {
        id: DirectorItemId.make("old-done"),
        title: "Archived note",
        state: "done",
        priority: "low",
        laneAgentId: "a1",
        updatedAt: "2026-12-18T19:00:00.000Z",
      } as DirectorItem,
      {
        id: DirectorItemId.make("needs-1"),
        title: "Approve launch email",
        state: "needs_owner",
        priority: "high",
        laneAgentId: "a1",
        updatedAt: "2026-12-18T20:00:00.000Z",
      } as DirectorItem,
      {
        id: DirectorItemId.make("fail-1"),
        title: "Fix broken deploy",
        state: "failed",
        priority: "high",
        laneAgentId: "a2",
        updatedAt: "2026-12-18T19:30:00.000Z",
      } as DirectorItem,
    ];
    const ctx = VoiceDirectorLlm.buildQwenDirectorContext({
      ...SAMPLE_INPUT,
      utterance: "What is going on?",
      lastReferencedItemId: DirectorItemId.make("old-done"),
      agents: [
        { id: "a1", name: "Morgan" },
        { id: "a2", name: "Alex" },
      ],
      board: {
        ...SAMPLE_INPUT.board,
        items,
      },
    });
    const ids = new Set((ctx.items ?? []).map((item) => item.id));
    assert.isTrue(ids.has(DirectorItemId.make("old-done")));
    assert.isTrue(ids.has(DirectorItemId.make("needs-1")));
    assert.isTrue(ids.has(DirectorItemId.make("fail-1")));
  });

  it.effect(
    "rejects background requests when background port collides with the configured directorRoute baseUrl",
    () =>
      Effect.gen(function* () {
        delete process.env.CODEWRENCH_DIRECTOR_QWEN_URL;
        process.env.CODEWRENCH_DIRECTOR_BACKGROUND_URL = "http://127.0.0.1:4100/v1";
        const h = makeHarness("http://localhost:4100/v1");
        process.env.CODEWRENCH_VOICE_DIRECTOR_INSTANCE = "local";
        process.env.CODEWRENCH_VOICE_DIRECTOR_MODEL = "qwen4-35b-a3b-low";
        try {
          const outcome = yield* Effect.gen(function* () {
            const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
            return yield* llm.runBackground!("Summarize board.");
          }).pipe(Effect.provide(h.layer()));
          assert.deepEqual(outcome, { ok: false, reason: "invalid_config" });
          assert.equal(h.requests.length, 0);
        } finally {
          delete process.env.CODEWRENCH_VOICE_DIRECTOR_INSTANCE;
          delete process.env.CODEWRENCH_VOICE_DIRECTOR_MODEL;
        }
      }),
  );

  describe("streamed", () => {
    const line = (content: string, finish: string | null = null) =>
      `data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: finish }] })}\n\n`;
    const streamed = (pieces: ReadonlyArray<string>, finish = "stop") =>
      new Response(
        [...pieces.map((piece) => line(piece)), line("", finish), "data: [DONE]\n\n"].join(""),
      );
    const converse = Effect.gen(function* () {
      const said: string[] = [];
      const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
      const decision = yield* llm.converse!(SAMPLE_INPUT, (sentence) =>
        Effect.sync(() => {
          said.push(sentence);
        }),
      );
      return { said, decision };
    });

    it.effect("says a plain answer sentence by sentence from the gateway's chat route", () =>
      Effect.gen(function* () {
        const h = makeHarness();
        const result = yield* converse.pipe(
          Effect.provide(
            h.layer(() =>
              streamed([
                '{"kind":"answer","spe',
                'ech":"Start with the gal',
                'lery. It is close."}',
              ]),
            ),
          ),
        );
        assert.deepEqual(result.said, ["Start with the gallery.", "It is close."]);
        assert.deepEqual(result.decision, {
          kind: "answer",
          speech: "Start with the gallery. It is close.",
        });
        assert.deepEqual(
          h.requests.map((request) => request.url),
          [`${localUrl}/v1/chat/completions`],
        );
        assert.include(h.requests[0]!.body, '"stream":true');
      }),
    );

    it.effect("says nothing from a decision that is not an answer, and streams the full one", () =>
      Effect.gen(function* () {
        const h = makeHarness();
        let calls = 0;
        const result = yield* converse.pipe(
          Effect.provide(
            h.layer(() =>
              ++calls === 1
                ? streamed(['{"kind":"needs_tools",', '"speech":"Pausing the board now."}'])
                : streamed([
                    '```json\n{"kind":"answer","clarifiesPending":false,"speech":"It is qui',
                    'et today. Nothing waits."}\n```',
                  ]),
            ),
          ),
        );
        assert.deepEqual(result.said, ["It is quiet today.", "Nothing waits."]);
        assert.include(result.decision, {
          kind: "answer",
          speech: "It is quiet today. Nothing waits.",
        });
        assert.deepEqual(
          h.requests.map((request) => request.url.slice(localUrl.length)),
          ["/v1/chat/completions", "/v1/chat/completions"],
        );
        assert.include(h.requests[1]!.body, '"stream":true');
      }),
    );

    it.effect("asks the full prompt whole when it may not be streamed", () =>
      Effect.gen(function* () {
        const h = makeHarness();
        let calls = 0;
        const result = yield* converse.pipe(
          Effect.provide(
            h.layer(() =>
              ++calls === 1
                ? streamed(['{"kind":"needs_tools"}'])
                : calls === 2
                  ? new Response("busy", { status: 503 })
                  : success(),
            ),
          ),
        );
        assert.isEmpty(result.said);
        assert.equal(result.decision?.kind === "answer" && result.decision.speech, "Local reply.");
        assert.equal(h.requests[2]!.url, `${localUrl}/v1/messages`);
      }),
    );

    it.effect("says nothing of a full decision that proposes or claims something", () =>
      Effect.gen(function* () {
        for (const content of [
          '{"kind":"answer","speech":"I paused the board. Nothing runs now."}',
          '{"kind":"execute","speech":"Pausing the board.","execution":{"action":"pause"}}',
        ]) {
          let calls = 0;
          const result = yield* converse.pipe(
            Effect.provide(
              makeHarness().layer(() =>
                streamed([++calls === 1 ? '{"kind":"needs_tools"}' : content]),
              ),
            ),
          );
          assert.isEmpty(result.said);
          assert.equal(calls, 2);
        }
      }),
    );

    it.effect("asks once more when an answer without the name may not be said", () =>
      Effect.gen(function* () {
        const ask = (answers: ReadonlyArray<string>, named?: string) =>
          Effect.gen(function* () {
            const h = makeHarness();
            const said: string[] = [];
            let calls = 0;
            const decision = yield* Effect.gen(function* () {
              const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
              return yield* llm.converse!(
                { ...SAMPLE_INPUT, utterance: named ?? "How much faster is it now?" },
                (sentence) => Effect.sync(() => void said.push(sentence)),
                { answerOnly: !named },
              );
            }).pipe(Effect.provide(h.layer(() => streamed([answers[calls++]!]))));
            return { decision, said, requests: h.requests };
          });
        // A number it worked out itself is not on the board.
        const wrong = '{"kind":"answer","speech":"It is 987.5 seconds faster."}';
        const mended = yield* ask([wrong, '{"kind":"answer","speech":"Quite a bit faster."}']);
        assert.deepEqual(mended.said, ["Quite a bit faster."]);
        assert.equal(mended.decision?.kind, "answer");
        assert.include(mended.requests[1]!.body, "Your last try was thrown away");

        // With the name it is asked again here too, rather than waiting on the slower prompt.
        const named = yield* ask(
          [wrong, '{"kind":"answer","speech":"Quite a bit faster."}'],
          "Director, tell me how much faster it is now",
        );
        assert.deepEqual(named.said, ["Quite a bit faster."]);
        assert.include(named.requests[1]!.body, "Your last try was thrown away");

        const twice = yield* ask([wrong, wrong]);
        assert.isNull(twice.decision);
        assert.isEmpty(twice.said);
        assert.lengthOf(twice.requests, 2);
      }),
    );

    it.effect("gives every prompt the owner's day and time, after all that may be cached", () =>
      Effect.gen(function* () {
        const h = makeHarness();
        const input = { ...SAMPLE_INPUT, timeZone: "America/New_York" };
        const say = () => Effect.void;
        yield* Effect.gen(function* () {
          const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
          yield* llm.converse!(input, say);
          yield* llm.converse!(input, say, { tools: true });
          yield* llm.recollect!({ ...input, notes: "SAVED NOTES here" }, say, (text) => text);
        }).pipe(
          Effect.provide(h.layer(() => streamed(['{"kind":"answer","speech":"All calm."}']))),
        );
        yield* Effect.gen(function* () {
          yield* (yield* VoiceDirectorLlm.VoiceDirectorLlm).respond(input);
        }).pipe(Effect.provide(h.layer()));
        assert.lengthOf(h.requests, 4);
        for (const { body } of h.requests) {
          const at = body.indexOf("\\nNOW: Wednesday, December 9, 2026, 3:00 PM Eastern Time\\n");
          assert.isAbove(at, body.indexOf("LIVE CONTEXT:\\n"));
          assert.isAbove(at, body.indexOf("SAVED NOTES here"));
          assert.isAbove(body.indexOf("OWNER UTTERANCE: \\"), at);
        }
      }),
    );

    it.effect("is told what it cannot see, whichever way it is asked", () =>
      Effect.gen(function* () {
        for (const withoutBusiness of [true, false]) {
          const h = makeHarness();
          const input = {
            ...SAMPLE_INPUT,
            utterance: "What's the date tomorrow?",
            withoutBusiness,
          };
          yield* Effect.gen(function* () {
            const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
            yield* llm.respond(input);
            yield* llm.converse!(input, () => Effect.void, { answerOnly: true });
          }).pipe(Effect.provide(h.layer()));
          assert.isAtLeast(h.requests.length, 2);
          for (const { body } of h.requests) {
            assert.equal(body.includes("LIMITS: You have no business figures"), withoutBusiness);
            assert.include(body, "TOMORROW: Thursday, December 10, 2026");
          }
        }
      }),
    );

    it.effect(
      "says the time when that was the question, and not as a figure for anything else",
      () =>
        Effect.gen(function* () {
          const ask = (utterance: string, speech: string) =>
            Effect.gen(function* () {
              const said: string[] = [];
              const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
              yield* llm.converse!(
                { ...SAMPLE_INPUT, utterance },
                (sentence) => Effect.sync(() => void said.push(sentence)),
                { answerOnly: true },
              );
              return said;
            }).pipe(
              Effect.provide(
                makeHarness().layer(() => streamed([`{"kind":"answer","speech":"${speech}"}`])),
              ),
            );
          const time = "It's 3:00 PM on December 9, 2026.";
          for (const question of [
            "What time is it?",
            "What's today's date?",
            "Do you know what day it is today?",
            "What's the date and time right now?",
          ])
            assert.deepEqual(yield* ask(question, time), [time], question);
          const tomorrow = "Tomorrow is December 10.";
          assert.deepEqual(yield* ask("What's the date tomorrow?", tomorrow), [tomorrow]);
          for (const question of ["What did we finish today?", "What time did the album go out?"])
            assert.isEmpty(yield* ask(question, "We finished 2026 albums."), question);
        }),
    );

    it.effect("leaves words for somebody else alone, but only when nobody said its name", () =>
      Effect.gen(function* () {
        const h = makeHarness();
        const said: string[] = [];
        const decision = yield* Effect.gen(function* () {
          const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
          return yield* llm.converse!(
            { ...SAMPLE_INPUT, utterance: "Are you coming for dinner?" },
            (sentence) => Effect.sync(() => void said.push(sentence)),
            { answerOnly: true },
          );
        }).pipe(Effect.provide(h.layer(() => streamed(['{"kind":"not_for_me"}']))));
        assert.isNull(decision);
        assert.isEmpty(said);
        assert.lengthOf(h.requests, 1);
        assert.include(h.requests[0]!.body, "rarely says your name");

        const named = makeHarness();
        yield* converse.pipe(
          Effect.provide(named.layer(() => streamed(['{"kind":"answer","speech":"All calm."}']))),
        );
        assert.notInclude(named.requests[0]!.body, "rarely says your name");
      }),
    );

    it.effect("streams an answer from saved notes, without what may not be said", () =>
      Effect.gen(function* () {
        const ask = (content: string) =>
          Effect.gen(function* () {
            const h = makeHarness();
            const said: string[] = [];
            const found = yield* Effect.gen(function* () {
              const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
              return yield* llm.recollect!(
                { ...SAMPLE_INPUT, notes: "NOTES: the menus are printed" },
                (sentence) => Effect.sync(() => void said.push(sentence)),
                (sentence) => (sentence.includes("Robin") ? "" : sentence),
              );
            }).pipe(Effect.provide(h.layer(() => streamed([content]))));
            assert.include(h.requests[0]!.body, "the menus are printed");
            return { found, said };
          });
        assert.deepEqual(
          yield* ask(
            '{"kind":"answer","speech":"The menus are printed. Robin wants more. It is calm."}',
          ),
          {
            found: { speech: "The menus are printed. It is calm." },
            said: ["The menus are printed.", "It is calm."],
          },
        );
        assert.deepEqual(yield* ask('{"kind":"needs_tools"}'), { found: "tools", said: [] });
      }),
    );

    it.effect("knows why something failed, and can be held to a quick answer", () =>
      Effect.gen(function* () {
        const h = makeHarness();
        const failed = {
          id: "import",
          title: "Import Old Contacts",
          state: "failed",
          lastError: "340 rows had no email address.",
        } as DirectorItem;
        const decision = yield* Effect.gen(function* () {
          const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
          return yield* llm.converse!(
            { ...SAMPLE_INPUT, board: { ...SAMPLE_BOARD, items: [failed] } },
            () => Effect.void,
            { answerOnly: true },
          );
        }).pipe(Effect.provide(h.layer(() => streamed(['{"kind":"needs_tools"}']))));
        assert.isNull(decision);
        assert.lengthOf(h.requests, 1);
        assert.include(h.requests[0]!.body, "340 rows had no email address.");
      }),
    );

    it.effect("stops at a sentence that claims something was done", () =>
      Effect.gen(function* () {
        const result = yield* converse.pipe(
          Effect.provide(
            makeHarness().layer(() =>
              streamed([
                '{"kind":"answer","speech":"The gallery is close. I paused the board. It is safe."}',
              ]),
            ),
          ),
        );
        assert.deepEqual(result.said, ["The gallery is close."]);
        assert.deepEqual(result.decision, { kind: "answer", speech: "The gallery is close." });
      }),
    );

    it.effect("closes the model's connection when the caller stops listening", () =>
      Effect.gen(function* () {
        const closed = Promise.withResolvers<void>();
        const spoken = yield* Deferred.make<void>();
        const body = new ReadableStream<Uint8Array>({
          start: (controller) =>
            controller.enqueue(
              new TextEncoder().encode(line('{"kind":"answer","speech":"First part. And')),
            ),
          cancel: () => closed.resolve(),
        });
        yield* Effect.gen(function* () {
          const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
          const turn = yield* llm.converse!(SAMPLE_INPUT, () =>
            Deferred.succeed(spoken, undefined).pipe(Effect.asVoid),
          ).pipe(Effect.forkChild);
          yield* Deferred.await(spoken);
          yield* Fiber.interrupt(turn);
          yield* Effect.promise(() => closed.promise);
          // The slot is free again for what the person says next.
          assert.equal(llm.capacitySnapshot!().dedicated, "idle");
        }).pipe(Effect.provide(makeHarness().layer(() => new Response(body))));
      }),
    );

    it.effect("says why there is no answer", () =>
      Effect.gen(function* () {
        const why = (response: () => Response, utterance = SAMPLE_INPUT.utterance) =>
          Effect.gen(function* () {
            const reasons: VoiceDirectorLlm.LlmFailure[] = [];
            const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
            const decision = yield* llm.converse!(
              { ...SAMPLE_INPUT, utterance },
              () => Effect.void,
              { answerOnly: true, failed: (reason) => void reasons.push(reason) },
            );
            assert.isNull(decision);
            return reasons.at(-1);
          }).pipe(Effect.provide(makeHarness().layer(response)));
        assert.equal(yield* why(() => new Response("busy", { status: 503 })), "unavailable");
        assert.equal(yield* why(() => streamed(["no decision in here"])), "unclear");
        assert.equal(
          yield* why(() => streamed(['{"kind":"answer","speech":"I paused the board."}'])),
          "rejected",
        );
        assert.equal(yield* why(() => streamed([]), "why ".repeat(300)), "too_long");
      }),
    );

    /** Asks once per response, in one session, and gives the reason noted for each. */
    const reasonsFor = (
      responses: ReadonlyArray<() => Response>,
      input: Partial<VoiceDirectorLlm.VoiceDirectorLlmInput> = {},
      answerOnly = true,
    ) => {
      const h = makeHarness();
      let calls = 0;
      return Effect.gen(function* () {
        const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
        const reasons: Array<VoiceDirectorLlm.LlmFailure | null> = [];
        const decisions: Array<VoiceDirectorLlm.VoiceDirectorLlmDecision | null> = [];
        for (const _ of responses) {
          let why: VoiceDirectorLlm.LlmFailure | null = null;
          decisions.push(
            yield* llm.converse!({ ...SAMPLE_INPUT, ...input }, () => Effect.void, {
              answerOnly,
              failed: (reason) => void (why = reason),
            }),
          );
          reasons.push(why);
        }
        return { reasons, decisions, requests: h.requests };
      }).pipe(Effect.provide(h.layer(() => responses[Math.min(calls++, responses.length - 1)]!())));
    };

    it.effect("tells a model that is not set up from one that is away, also while it waits", () =>
      Effect.gen(function* () {
        const refused = (status: number) => () => new Response("no", { status });
        for (const status of [401, 404]) {
          const result = yield* reasonsFor([refused(status), refused(status)]);
          assert.deepEqual(result.reasons, ["not_set_up", "not_set_up"]);
          assert.lengthOf(result.requests, 1);
        }
        const busy = yield* reasonsFor([refused(503), refused(503)]);
        assert.deepEqual(busy.reasons, ["unavailable", "unavailable"]);
        assert.lengthOf(busy.requests, 1);

        const reasons: VoiceDirectorLlm.LlmFailure[] = [];
        yield* Effect.gen(function* () {
          const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
          yield* llm.converse!(SAMPLE_INPUT, () => Effect.void, {
            answerOnly: true,
            failed: (why) => void reasons.push(why),
          });
        }).pipe(Effect.provide(makeHarness("https://remote.example").layer()));
        assert.deepEqual(reasons, ["not_set_up"]);

        const plain: VoiceDirectorLlm.LlmFailure[] = [];
        yield* Effect.gen(function* () {
          const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
          for (let i = 0; i < 2; i++)
            yield* llm.respond(SAMPLE_INPUT, (why) => void plain.push(why));
        }).pipe(Effect.provide(makeHarness().layer(refused(401))));
        assert.deepEqual(plain, ["not_set_up", "not_set_up"]);
      }),
    );

    it.effect(
      "drops the older turns when there is too much to send, and says when that fails",
      () =>
        Effect.gen(function* () {
          const turn = (text: string) => ({ role: "user" as const, text });
          const long = "album ".repeat(4000);
          const answer = () => streamed(['{"kind":"answer","speech":"All calm."}']);
          const shorter = yield* reasonsFor([answer], {
            history: [turn(long), turn(long), turn("The gallery is next."), turn("Good.")],
          });
          assert.deepEqual(shorter.reasons, [null]);
          assert.equal(shorter.decisions[0]?.kind, "answer");
          assert.include(shorter.requests[0]!.body, "The gallery is next.");
          assert.notInclude(shorter.requests[0]!.body, "album album");

          const full = yield* reasonsFor([answer], { history: [turn(long), turn(long)] });
          assert.deepEqual(full.reasons, ["too_much"]);
          assert.isEmpty(full.requests);
        }),
    );

    it.effect("forgets why the quick prompt failed once the full one answers", () =>
      Effect.gen(function* () {
        const h = makeHarness();
        const reasons: VoiceDirectorLlm.LlmFailure[] = [];
        let calls = 0;
        const decision = yield* Effect.gen(function* () {
          const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
          return yield* llm.converse!(SAMPLE_INPUT, () => Effect.void, {
            failed: (why) => void reasons.push(why),
          });
        }).pipe(
          Effect.provide(
            h.layer(() =>
              ++calls === 1
                ? streamed(["no decision in here"])
                : streamed(['{"kind":"answer","clarifiesPending":false,"speech":"All calm."}']),
            ),
          ),
        );
        assert.equal(decision?.kind, "answer");
        assert.equal(calls, 2);
        assert.isEmpty(reasons);
      }),
    );

    it.effect("gives a whole turn one limit, however many prompts it asks", () =>
      Effect.gen(function* () {
        const reasons: VoiceDirectorLlm.LlmFailure[] = [];
        const urls: string[] = [];
        // Each prompt stays inside its own limit. Only together do they take too long.
        const slow = HttpClient.make((request) => {
          urls.push(request.url.slice(localUrl.length));
          return Effect.sleep("10 seconds").pipe(
            Effect.as(
              HttpClientResponse.fromWeb(
                request,
                urls.length === 1
                  ? streamed(['{"kind":"needs_tools"}'])
                  : new Response("busy", { status: 503 }),
              ),
            ),
          );
        });
        yield* Effect.gen(function* () {
          const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
          const asked = yield* llm.converse!(SAMPLE_INPUT, () => Effect.void, {
            failed: (why) => void reasons.push(why),
          }).pipe(Effect.forkChild);
          yield* TestClock.adjust("14 seconds");
          assert.isUndefined(asked.pollUnsafe());
          yield* TestClock.adjust("1 second");
          assert.isNull(yield* Fiber.join(asked));
          assert.equal(llm.capacitySnapshot!().dedicated, "idle");
        }).pipe(
          Effect.provide(
            makeHarness().provide(
              async () => success(),
              Layer.succeed(HttpClient.HttpClient, slow),
            ),
          ),
        );
        assert.deepEqual(reasons, ["slow"]);
        assert.deepEqual(urls, ["/v1/chat/completions", "/v1/chat/completions"]);
      }),
    );

    it.effect("reports wording that was cut short as unfinished", () =>
      Effect.gen(function* () {
        const word = (response: () => Response) =>
          Effect.gen(function* () {
            const pieces: string[] = [];
            const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
            const complete = yield* llm.word!(
              { said: "Status?", report: "3 are running." },
              (piece) =>
                Effect.sync(() => {
                  pieces.push(piece);
                }),
            );
            return { text: pieces.join(""), complete };
          }).pipe(Effect.provide(makeHarness().layer(response)));
        assert.deepEqual(yield* word(() => streamed(["Three are ", "running."])), {
          text: "Three are running.",
          complete: true,
        });
        assert.include(yield* word(() => streamed(["Three are"], "length")), { complete: false });
        assert.deepEqual(yield* word(() => new Response("busy", { status: 503 })), {
          text: "",
          complete: false,
        });
      }),
    );
  });
});

describe("VoiceDirectorLlm local text", () => {
  const ask = (lane: "interactive" | "background", borrow = true) =>
    Effect.gen(function* () {
      const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
      return yield* llm.localText!({
        lane,
        borrow,
        system: "Summarize.",
        user: "A call.",
        maxTokens: 50,
        timeout: "2 seconds",
      });
    });
  const reply = (stop_reason: string) => () =>
    Response.json({ stop_reason, content: [{ type: "text", text: "Two short lines." }] });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.effect("asks only this machine, refuses redirects and reads no saved key", () =>
    Effect.gen(function* () {
      for (const lane of ["interactive", "background"] as const) {
        const h = makeHarness();
        const answer = yield* ask(lane).pipe(Effect.provide(h.layer(reply("end_turn"))));
        assert.deepEqual(answer, { ok: true, value: "Two short lines." });
        assert.lengthOf(h.requests, 1);
        assert.isTrue(h.requests[0]!.url.startsWith(localUrl));
        assert.equal(h.requests[0]!.redirect, "error");
        assert.equal(h.credentialReads(), 0);
      }
    }),
  );

  it.effect("leaves the servers a call answers on alone unless it may borrow them", () =>
    Effect.gen(function* () {
      const gatewayOnly = makeHarness();
      const refused = yield* ask("background", false).pipe(
        Effect.provide(gatewayOnly.layer(reply("end_turn"))),
      );
      assert.isFalse(refused.ok);
      assert.isEmpty(gatewayOnly.requests);

      vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", "http://127.0.0.1:18111/v1");
      const withCallServer = makeHarness();
      yield* ask("background", false).pipe(Effect.provide(withCallServer.layer(reply("end_turn"))));
      assert.isEmpty(withCallServer.requests);
      yield* ask("background", true).pipe(Effect.provide(withCallServer.layer(reply("end_turn"))));
      assert.isNotEmpty(withCallServer.requests);
    }),
  );

  it.effect(
    "never leaves this machine when the route points elsewhere, and drops a cut-off answer",
    () =>
      Effect.gen(function* () {
        vi.stubEnv("CODEWRENCH_VOICE_DIRECTOR_INSTANCE", "local");
        for (const h of [
          makeHarness("https://openrouter.example/api"),
          makeHarness(localUrl, "https://openrouter.example/api"),
        ]) {
          for (const lane of ["interactive", "background"] as const)
            yield* ask(lane).pipe(Effect.provide(h.layer(reply("end_turn"))));
          for (const request of h.requests)
            assert.equal(new URL(request.url).hostname, "127.0.0.1");
        }
        const cut = makeHarness();
        assert.isFalse(
          (yield* ask("interactive").pipe(Effect.provide(cut.layer(reply("max_tokens"))))).ok,
        );
      }),
  );

  it.effect(
    "puts saved notes between the live board and the owner's words, and only when given",
    () =>
      Effect.gen(function* () {
        const h = makeHarness();
        const turn = (notes?: string) =>
          Effect.gen(function* () {
            const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
            return yield* llm.respond({ ...SAMPLE_INPUT, ...(notes ? { notes } : {}) });
          }).pipe(Effect.provide(h.layer()));
        yield* turn();
        yield* turn("SAVED NOTES here");
        assert.notInclude(h.requests[0]!.body, "SAVED NOTES");
        const [board, notes, words] = ["LIVE CONTEXT", "SAVED NOTES here", "OWNER UTTERANCE"].map(
          (part) => h.requests[1]!.body.lastIndexOf(part),
        );
        assert.isTrue(board! < notes! && notes! < words!);
      }),
  );
});
