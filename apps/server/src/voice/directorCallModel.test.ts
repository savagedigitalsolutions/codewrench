import { afterEach, assert, beforeEach, describe, it, vi } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  type DirectorBoard,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
  type ServerSettings,
  TextGenerationError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";
import { FetchHttpClient } from "effect/unstable/http";

import * as ModelShares from "../provider/ModelShares.ts";
import { ProviderInstanceRegistry } from "../provider/Services/ProviderInstanceRegistry.ts";
import type { ProviderInstance } from "../provider/ProviderDriver.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";

const LOCAL = ProviderInstanceId.make("local");
const CLAUDE = ProviderInstanceId.make("claude_work");
const localUrl = "http://127.0.0.1:4100";
const claudeDriver = ProviderDriverKind.make("claudeAgent");
const local: ServerSettings["providerInstances"][ProviderInstanceId] = {
  driver: claudeDriver,
  enabled: true,
  environment: [
    { name: "ANTHROPIC_BASE_URL", value: localUrl, sensitive: false },
    { name: "ANTHROPIC_DEFAULT_HAIKU_MODEL", value: "small-model", sensitive: false },
  ],
  config: {},
};
const PICKED = { instanceId: CLAUDE, model: "claude-haiku-4-5" };
const UTTERANCE = "Which item should I review first?";

const BOARD: DirectorBoard = {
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
const INPUT: VoiceDirectorLlm.VoiceDirectorLlmInput = {
  utterance: UTTERANCE,
  board: BOARD,
  agents: [],
  approvals: [],
  history: [],
  lastReferencedItemId: null,
  lastReferencedAgentId: null,
  pendingReadBack: null,
  now: Date.parse("2026-12-09T20:00:00.000Z"),
  timeZone: "Europe/Lisbon",
  projects: [],
};

type Asked = { system: string; user: string; model: string };
const makeProvider = (
  answer: (asked: Asked) => Effect.Effect<{ reply: string }, TextGenerationError>,
  change: { snapshot?: Partial<ServerProvider>; answers?: boolean; id?: ProviderInstanceId } = {},
) => {
  const id = change.id ?? CLAUDE;
  const snapshot = {
    instanceId: id,
    driver: claudeDriver,
    displayName: "Work Claude",
    enabled: true,
    installed: true,
    status: "ready",
    auth: { status: "authenticated" },
    models: [{ slug: "claude-haiku-4-5", name: "Claude Haiku 4.5" }],
    ...change.snapshot,
  } as unknown as ServerProvider;
  return {
    instanceId: id,
    driverKind: claudeDriver,
    displayName: "Work Claude",
    enabled: true,
    snapshot: { getSnapshot: Effect.succeed(snapshot) },
    textGeneration:
      change.answers === false
        ? {}
        : {
            answerCall: (input: {
              system: string;
              user: string;
              modelSelection: { model: string };
            }) =>
              answer({
                system: input.system,
                user: input.user,
                model: input.modelSelection.model,
              }),
          },
  } as unknown as ProviderInstance;
};

const harness = (
  settings: Partial<ServerSettings>,
  options: {
    fetch?: typeof globalThis.fetch;
    answer?: (asked: Asked) => Effect.Effect<{ reply: string }, TextGenerationError>;
    providers?: ReadonlyArray<ProviderInstance>;
  } = {},
) => {
  const asked: Asked[] = [];
  const fetched: string[] = [];
  const provider = makeProvider((input) => {
    asked.push(input);
    return (
      options.answer?.(input) ??
      Effect.succeed({
        reply:
          '{"kind":"answer","speech":"The board is quiet right now. It has been calm since this morning."}',
      })
    );
  });
  const providers = options.providers ?? [provider];
  const layer = VoiceDirectorLlm.VoiceDirectorLlm.layer.pipe(
    Layer.provide(FetchHttpClient.layer),
    Layer.provideMerge(
      ServerSettingsService.layerTest({
        ...DEFAULT_SERVER_SETTINGS,
        director2: { ...DEFAULT_SERVER_SETTINGS.director2, voiceDirectorCall: true },
        ...settings,
      }),
    ),
    Layer.provide(
      Layer.succeed(ModelShares.ModelShares, {
        resolveEndpoint: () => Effect.succeedSome({ baseUrl: localUrl, headers: {} }),
      } as unknown as ModelShares.ModelShares["Service"]),
    ),
    Layer.provide(
      Layer.succeed(ProviderInstanceRegistry, {
        getInstance: (id: ProviderInstanceId) =>
          Effect.succeed(providers.find((entry) => entry.instanceId === id)),
        listInstances: Effect.succeed(providers),
      } as unknown as ProviderInstanceRegistry["Service"]),
    ),
    Layer.provideMerge(
      Layer.succeed(FetchHttpClient.Fetch, (async (url, init) => {
        fetched.push(String(url));
        return options.fetch ? options.fetch(url, init) : new Response("down", { status: 503 });
      }) as typeof globalThis.fetch),
    ),
  );
  return { asked, fetched, layer };
};

/** Everything a call can ask of the model, one after the other, twice so that a cooldown shows. */
const useEverything = Effect.gen(function* () {
  const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
  const quiet = () => Effect.void;
  for (let round = 0; round < 2; round++) {
    yield* llm.respond(INPUT);
    yield* llm.converse!(INPUT, quiet);
    yield* llm.converse!(INPUT, quiet, { answerOnly: true });
    yield* llm.converse!(INPUT, quiet, { tools: true });
    yield* llm.recollect!({ ...INPUT, notes: "NOTES: none" }, quiet, (sentence) => sentence);
    yield* llm.word!({ said: UTTERANCE, report: "Nothing is queued." }, quiet);
    yield* llm.warm!();
    yield* llm.runBackground!("Sum this up.");
    for (const lane of ["interactive", "background"] as const)
      for (const borrow of [false, true])
        yield* llm.localText!({
          system: "Answer.",
          user: UTTERANCE,
          maxTokens: 50,
          lane,
          borrow,
          timeout: "4 seconds",
        });
  }
  return yield* llm.callModel!;
});

beforeEach(() => {
  for (const name of [
    "CODEWRENCH_DIRECTOR_QWEN_URL",
    "CODEWRENCH_DIRECTOR_BACKGROUND_URL",
    "CODEWRENCH_VOICE_DIRECTOR_INSTANCE",
    "CODEWRENCH_VOICE_DIRECTOR_MODEL",
  ])
    vi.stubEnv(name, undefined);
});
afterEach(() => vi.unstubAllEnvs());

describe("a server with a model of its own", () => {
  const down = async () => {
    throw new TypeError("connection refused");
  };
  const hangs = () => new Promise<Response>(() => {});
  const cases: ReadonlyArray<{
    name: string;
    env?: Record<string, string>;
    providerInstances?: ServerSettings["providerInstances"];
    fetch?: typeof globalThis.fetch;
  }> = [
    { name: "that refuses", providerInstances: { [LOCAL]: local } },
    { name: "that is down", providerInstances: { [LOCAL]: local }, fetch: down },
    { name: "that never answers", providerInstances: { [LOCAL]: local }, fetch: hangs },
    { name: "that is turned off", providerInstances: { [LOCAL]: { ...local, enabled: false } } },
    {
      name: "that has no address",
      providerInstances: { [LOCAL]: { ...local, environment: [] } },
    },
    {
      name: "at an address set by hand that is down",
      env: { CODEWRENCH_DIRECTOR_QWEN_URL: `${localUrl}/v1/chat/completions` },
      fetch: down,
    },
    {
      name: "at an address set by hand that never answers",
      env: { CODEWRENCH_DIRECTOR_QWEN_URL: `${localUrl}/v1/chat/completions` },
      fetch: hangs,
    },
    {
      name: "at an address that is no local one",
      env: { CODEWRENCH_DIRECTOR_QWEN_URL: "https://models.example/v1/chat/completions" },
    },
    { name: "at an address left empty", env: { CODEWRENCH_DIRECTOR_QWEN_URL: "" } },
    { name: "named but missing", env: { CODEWRENCH_VOICE_DIRECTOR_INSTANCE: "my-box" } },
    { name: "for background work only", env: { CODEWRENCH_DIRECTOR_BACKGROUND_URL: localUrl } },
  ];
  it.effect.each(cases)(
    "$name never lets a picked provider hear a call",
    ({ env, providerInstances, fetch }) => {
      for (const [key, value] of Object.entries(env ?? {})) vi.stubEnv(key, value);
      const test = harness(
        { directorCallModel: PICKED, ...(providerInstances ? { providerInstances } : {}) },
        fetch ? { fetch } : {},
      );
      return Effect.gen(function* () {
        const using = yield* Effect.forkChild(useEverything);
        // Each request that hangs is waited out in full.
        for (let i = 0; i < 40; i++) yield* TestClock.adjust("20 seconds");
        const model = yield* Fiber.join(using);
        assert.deepStrictEqual(test.asked, []);
        assert.ok(test.fetched.every((url) => url.startsWith(localUrl)));
        assert.strictEqual(model.local, true);
        assert.strictEqual(model.chosen, null);
        assert.deepStrictEqual(model.choices, []);
        // Nor does the pick wait for the day this model is taken away.
        const { getSettings } = yield* ServerSettingsService;
        assert.strictEqual((yield* getSettings).directorCallModel, null);
      }).pipe(Effect.provide(test.layer));
    },
  );

  it.effect("taken away again asks who should answer, whatever was picked before", () => {
    vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", `${localUrl}/v1/chat/completions`);
    const test = harness({ directorCallModel: PICKED });
    return Effect.gen(function* () {
      const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
      assert.strictEqual((yield* llm.callModel!).local, true);
      vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", undefined);
      const model = yield* useEverything;
      assert.deepStrictEqual(test.asked, []);
      assert.strictEqual(model.ready, false);
      assert.strictEqual(model.choices.length, 1);
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("set up during a turn stops a provider picked before", () => {
    const test = harness({ directorCallModel: PICKED });
    return Effect.gen(function* () {
      const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
      assert.ok(yield* llm.respond(INPUT));
      assert.strictEqual(test.asked.length, 1);
      const settings = yield* ServerSettingsService;
      yield* settings.updateSettings({ providerInstances: { [LOCAL]: local } });
      yield* llm.respond(INPUT);
      assert.strictEqual(test.asked.length, 1);
    }).pipe(Effect.provide(test.layer));
  });
});

describe("a server with no model of its own", () => {
  it.effect("asks the quick model it offered, whatever model was saved", () => {
    const test = harness({ directorCallModel: { ...PICKED, model: "claude-costly-9" } });
    return Effect.gen(function* () {
      const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
      yield* llm.respond(INPUT);
      assert.deepStrictEqual(
        test.asked.map(({ model }) => model),
        [PICKED.model],
      );
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("sends nothing once its pick is taken back, even in the middle of a turn", () => {
    const asked: Asked[] = [];
    let whileChecking: Effect.Effect<unknown> = Effect.void;
    const provider = makeProvider((input) => {
      asked.push(input);
      return Effect.succeed({ reply: '{"kind":"answer","speech":"The board is quiet."}' });
    });
    const { getSnapshot } = provider.snapshot;
    const watched = {
      ...provider,
      snapshot: { getSnapshot: Effect.suspend(() => Effect.andThen(whileChecking, getSnapshot)) },
    } as unknown as ProviderInstance;
    const test = harness({ directorCallModel: PICKED }, { providers: [watched] });
    return Effect.gen(function* () {
      const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
      const settings = yield* ServerSettingsService;
      yield* llm.respond(INPUT);
      assert.strictEqual(asked.length, 1);
      whileChecking = settings.updateSettings({ directorCallModel: null }).pipe(Effect.orDie);
      assert.strictEqual(yield* llm.respond(INPUT), null);
      assert.strictEqual(asked.length, 1);
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("offers nothing when no provider is set up", () => {
    const test = harness({}, { providers: [] });
    return Effect.gen(function* () {
      const model = yield* useEverything;
      assert.deepStrictEqual(model, { ready: false, local: false, chosen: null, choices: [] });
      assert.deepStrictEqual(test.fetched, []);
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("offers the ready provider, asks it nothing until it is picked, then answers", () => {
    const test = harness({});
    return Effect.gen(function* () {
      const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
      const why: string[] = [];
      assert.deepStrictEqual(yield* useEverything, {
        ready: false,
        local: false,
        chosen: null,
        choices: [
          {
            instanceId: CLAUDE,
            name: "Work Claude",
            model: "claude-haiku-4-5",
            modelName: "Claude Haiku 4.5",
          },
        ],
      });
      assert.strictEqual(yield* llm.respond(INPUT, (reason) => why.push(reason)), null);
      assert.deepStrictEqual(why, ["not_set_up"]);
      assert.deepStrictEqual(test.asked, []);

      const settings = yield* ServerSettingsService;
      yield* settings.updateSettings({ directorCallModel: PICKED });
      const said: string[] = [];
      const decision = yield* llm.converse!(INPUT, (sentence) =>
        Effect.sync(() => void said.push(sentence)),
      );
      assert.deepStrictEqual(said, [
        "The board is quiet right now.",
        "It has been calm since this morning.",
      ]);
      assert.strictEqual(decision?.kind, "answer");
      assert.strictEqual(test.asked.length, 1);
      assert.strictEqual(test.asked[0]!.model, "claude-haiku-4-5");
      assert.include(test.asked[0]!.user, UTTERANCE);
      assert.strictEqual((yield* llm.callModel!).chosen, CLAUDE);
      assert.deepStrictEqual(test.fetched, []);
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("does nothing in the background with a picked provider", () => {
    const test = harness({ directorCallModel: PICKED });
    return Effect.gen(function* () {
      const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
      const outcome = yield* llm.localText!({
        system: "Sum up.",
        user: "The whole call.",
        maxTokens: 50,
        lane: "background",
        borrow: true,
        timeout: "4 seconds",
      });
      assert.deepStrictEqual(outcome, { ok: false, reason: "invalid_config" });
      yield* llm.runBackground!("Sum this up.");
      yield* llm.warm!();
      yield* llm.word!({ said: UTTERANCE, report: "Nothing is queued." }, () => Effect.void);
      assert.deepStrictEqual(test.asked, []);
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("holds a picked provider to the same rules as the local model", () => {
    const replies = [
      '{"kind":"answer","speech":"I closed all 12 items for you."}',
      '```json\n{"kind":"propose_change","change":{"action":"delete_everything"}}\n```',
      "Sure, I will do that now.",
      "",
    ];
    const test = harness(
      { directorCallModel: PICKED },
      { answer: () => Effect.succeed({ reply: replies.shift()! }) },
    );
    return Effect.gen(function* () {
      const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
      const said: string[] = [];
      const say = (sentence: string) => Effect.sync(() => void said.push(sentence));
      yield* llm.converse!(INPUT, say);
      assert.deepStrictEqual(said, []);
      for (let i = 0; i < 3; i++) assert.strictEqual(yield* llm.converse!(INPUT, say), null);
      assert.deepStrictEqual(said, []);
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("gives a picked provider the time its command needs for a short lookup", () => {
    const test = harness(
      { directorCallModel: PICKED },
      { answer: () => Effect.succeed({ reply: "2" }).pipe(Effect.delay("4 seconds")) },
    );
    return Effect.gen(function* () {
      const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
      const lookup = { system: "Pick one.", user: "Which?", maxTokens: 20 };
      const asking = yield* Effect.forkChild(
        llm.localText!({ ...lookup, timeout: "2 seconds", lane: "interactive" }),
      );
      yield* TestClock.adjust("4 seconds");
      assert.deepStrictEqual(yield* Fiber.join(asking), { ok: true, value: "2" });
    }).pipe(Effect.provide(test.layer));
  });

  it.effect("says a picked provider was slow, or failed, instead of trying another", () => {
    let slow = true;
    const other = makeProvider(() => Effect.die("never asked"), {
      id: ProviderInstanceId.make("another"),
    });
    const picked = makeProvider(() =>
      slow
        ? Effect.never
        : Effect.fail(new TextGenerationError({ operation: "answerCall", detail: UTTERANCE })),
    );
    const test = harness({ directorCallModel: PICKED }, { providers: [other, picked] });
    return Effect.gen(function* () {
      const llm = yield* VoiceDirectorLlm.VoiceDirectorLlm;
      const why: string[] = [];
      const failed = (reason: string) => void why.push(reason);
      const turn = yield* Effect.forkChild(llm.converse!(INPUT, () => Effect.void, { failed }));
      yield* TestClock.adjust("20 seconds");
      assert.strictEqual(yield* Fiber.join(turn), null);
      assert.strictEqual(why.at(-1), "slow");
      slow = false;
      assert.strictEqual(yield* llm.converse!(INPUT, () => Effect.void, { failed }), null);
      assert.strictEqual(why.at(-1), "unavailable");
    }).pipe(Effect.provide(test.layer));
  });

  it.effect.each([
    ["signed out", { snapshot: { auth: { status: "unauthenticated" } } }],
    ["turned off", { snapshot: { enabled: false, status: "disabled" } }],
    ["not able to answer calls", { answers: false }],
  ] as const)("goes back to the choice when the picked provider is %s", ([, change]) => {
    const other = makeProvider(() => Effect.die("never asked"), {
      id: ProviderInstanceId.make("another"),
    });
    const picked = makeProvider(
      () => Effect.die("never asked"),
      change as Parameters<typeof makeProvider>[1],
    );
    const test = harness({ directorCallModel: PICKED }, { providers: [picked, other] });
    return Effect.gen(function* () {
      const model = yield* useEverything;
      assert.strictEqual(model.ready, false);
      assert.strictEqual(model.chosen, null);
      assert.deepStrictEqual(
        model.choices.map((choice) => choice.instanceId),
        [other.instanceId],
      );
    }).pipe(Effect.provide(test.layer));
  });
});
