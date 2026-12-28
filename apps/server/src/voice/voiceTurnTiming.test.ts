import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { afterEach, assert, beforeEach, describe, it, vi } from "@effect/vitest";
import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type VoiceDirectorStreamEvent,
} from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";

import * as AgentWorkspace from "../agents/AgentWorkspace.ts";
import * as DirectorStore from "../director/DirectorStore.ts";
import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import * as ModelShares from "../provider/ModelShares.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as VoiceConversation from "./VoiceConversation.ts";
import * as VoiceDirectorLlm from "./VoiceDirectorLlm.ts";
import * as VoiceDirectorStream from "./VoiceDirectorStream.ts";
import * as VoiceDirectorTools from "./VoiceDirectorTools.ts";

/**
 * How long a person waits, from the moment they stop speaking, with a model that takes a known time
 * per request. The whole path from the stream to the model's own requests is the real one; only the
 * model and the voice are made up, and the clock is the test's, so the numbers are the same each run.
 */
const localUrl = "http://127.0.0.1:4100";
/** What the pause, the transcript and the request take before the server has the turn. */
const REQUEST_SENT_MS = 400;
/** What the voice takes before its first sound. */
const VOICE_MS = 200;
const STEP_MS = 50;

const settings = ServerSettingsService.layerTest({
  ...DEFAULT_SERVER_SETTINGS,
  director2: {
    ...DEFAULT_SERVER_SETTINGS.director2,
    enabled: true,
    voiceDirectorCall: true,
    voiceDirectorConversation: true,
    voiceDirectorMemory: true,
  },
  textGenerationModelSelection: {
    instanceId: ProviderInstanceId.make("local"),
    model: "small-model",
  },
  providerInstances: {
    [ProviderInstanceId.make("local")]: {
      driver: ProviderDriverKind.make("claudeAgent"),
      displayName: "Local",
      enabled: true,
      environment: [
        { name: "ANTHROPIC_BASE_URL", value: localUrl },
        { name: "ANTHROPIC_DEFAULT_HAIKU_MODEL", value: "small-model" },
      ],
      config: {},
    },
  },
});

const streamed = (content: string) => {
  const line = (piece: string, finish: string | null) =>
    `data: ${JSON.stringify({ choices: [{ delta: { content: piece }, finish_reason: finish }] })}\n\n`;
  return new Response([line(content, null), line("", "stop"), "data: [DONE]\n\n"].join(""));
};

const layer = (modelMs: number, answers: ReadonlyArray<string>) => {
  let asked = 0;
  const model = HttpClient.make((request) =>
    Effect.suspend(() => {
      const answer = answers[Math.min(asked++, answers.length - 1)]!;
      return Effect.sleep(modelMs).pipe(
        Effect.as(HttpClientResponse.fromWeb(request, streamed(answer))),
      );
    }),
  );
  return VoiceDirectorStream.layer.pipe(
    Layer.provideMerge(VoiceDirectorTools.layer),
    Layer.provideMerge(VoiceDirectorLlm.VoiceDirectorLlm.layer),
    Layer.provideMerge(Layer.succeed(HttpClient.HttpClient, model)),
    Layer.provideMerge(
      Layer.succeed(ModelShares.ModelShares, {
        resolveEndpoint: () => Effect.succeedSome({ baseUrl: localUrl, headers: {} }),
      } as unknown as ModelShares.ModelShares["Service"]),
    ),
    Layer.provideMerge(
      Layer.succeed(VoiceConversation.VoiceConversation, {
        streamSpeech: () =>
          Stream.fromEffect(
            Effect.sleep(VOICE_MS).pipe(
              Effect.as({ pcm: new Uint8Array(2_000).fill(60), sampleRate: 16_000 }),
            ),
          ),
      } as unknown as VoiceConversation.VoiceConversation["Service"]),
    ),
    Layer.provideMerge(DirectorStore.layer),
    Layer.provideMerge(AgentWorkspace.layer),
    Layer.provideMerge(settings),
    Layer.provideMerge(NodeCrypto.layer),
    Layer.provideMerge(SqlitePersistenceMemory),
  );
};

/** Lets work that is not on the test's clock finish before the clock moves on. */
const settle = Effect.promise(() => new Promise<void>((done) => setImmediate(done)));

const timeTurn = (
  modelMs: number,
  answers: ReadonlyArray<string>,
  text = "Director, what makes a good week?",
  before: ReadonlyArray<string> = [],
) =>
  Effect.gen(function* () {
    const callId = "call-0001";
    const tools = yield* VoiceDirectorTools.VoiceDirectorTools;
    const stream = yield* VoiceDirectorStream.VoiceDirectorStream;
    yield* tools.turn({ callId, action: "start" });
    for (const earlier of before) yield* tools.turn({ callId, action: "utterance", text: earlier });
    const startedAt = yield* Clock.currentTimeMillis;
    const heard = new Map<number, { text: string; filler: boolean }>();
    let holdingMs: number | null = null;
    let replyMs: number | null = null;
    let says = "";
    const note = (event: VoiceDirectorStreamEvent) =>
      Clock.currentTimeMillis.pipe(
        Effect.map((now) => {
          const at = now - startedAt + REQUEST_SENT_MS;
          if (event.type === "sentence") heard.set(event.index, event);
          if (event.type !== "audio") return;
          const line = heard.get(event.index)!;
          if (line.filler) holdingMs ??= at;
          else {
            if (replyMs === null) says = line.text;
            replyMs ??= at;
          }
        }),
      );
    const turn = yield* stream
      .turn({
        turn: { callId, action: "utterance", text },
        speech: { format: "pcm" },
        timing: { requestSentMs: REQUEST_SENT_MS },
      })
      .pipe(Stream.runForEach(note), Effect.forkChild);
    for (let ms = 0; ms < 60_000 && turn.pollUnsafe() === undefined; ms += STEP_MS) {
      yield* settle;
      yield* TestClock.adjust(STEP_MS);
    }
    yield* Fiber.join(turn);
    return { modelMs, holdingMs, replyMs, says };
  }).pipe(Effect.provide(layer(modelMs, answers)));

describe("how long a person waits for the Director", () => {
  beforeEach(() => {
    vi.stubEnv("CODEWRENCH_DIRECTOR_QWEN_URL", undefined);
    vi.stubEnv("CODEWRENCH_VOICE_DIRECTOR_INSTANCE", "local");
    vi.stubEnv("CODEWRENCH_VOICE_DIRECTOR_MODEL", "small-model");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const answer = '{"kind":"answer","speech":"Calm days and early nights."}';
  const full = '{"kind":"answer","clarifiesPending":false,"speech":"Calm days and early nights."}';

  const ANSWER = "Calm days and early nights.";
  const TOO_SLOW = "My language model took too long to answer that.";
  /** From the end of the person's words to the phrase that holds their attention, and the reply. */
  const waits = (timed: ReadonlyArray<Effect.Success<ReturnType<typeof timeTurn>>>) =>
    timed.map(({ modelMs, holdingMs, replyMs, says }) => [modelMs, holdingMs, replyMs, says]);

  it.effect("one request to the model", () =>
    Effect.gen(function* () {
      const timed = yield* Effect.forEach([300, 2_000, 8_000, 20_000], (ms) =>
        timeTurn(ms, [answer]),
      );
      assert.deepEqual(waits(timed), [
        [300, null, 900, ANSWER],
        [2_000, 1_500, 2_600, ANSWER],
        [8_000, 1_500, 8_600, ANSWER],
        [20_000, 1_500, 12_600, TOO_SLOW],
      ]);
    }),
  );

  it.effect("two requests in a row, which share one limit", () =>
    Effect.gen(function* () {
      const timed = yield* Effect.forEach([300, 2_000, 8_000, 20_000], (ms) =>
        timeTurn(ms, ['{"kind":"needs_tools"}', full]),
      );
      assert.deepEqual(waits(timed), [
        [300, null, 1_200, ANSWER],
        [2_000, 1_500, 4_600, ANSWER],
        [8_000, 1_500, 12_600, TOO_SLOW],
        [20_000, 1_500, 12_600, TOO_SLOW],
      ]);
    }),
  );

  it.effect("a question with saved notes to look at first", () =>
    Effect.gen(function* () {
      const timed = yield* Effect.forEach([300, 8_000], (ms) =>
        timeTurn(
          ms,
          ['{"kind":"needs_tools"}', full],
          "Director, what would make the week in the blue studio go well?",
          ["Director, remember that the blue studio is quiet on Mondays."],
        ),
      );
      assert.deepEqual(waits(timed), [
        [300, null, 1_200, ANSWER],
        [8_000, 1_500, 12_600, TOO_SLOW],
      ]);
    }),
  );
});
