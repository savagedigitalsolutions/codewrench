import { it, assert } from "@effect/vitest";
import { describe } from "vite-plus/test";
import { ThreadId, DictationPolishResult, type DictationPolishInput } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";
import * as Fiber from "effect/Fiber";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";
import * as DictationPolish from "./DictationPolish.ts";
import * as Credentials from "./DictationPolishCredentials.ts";
import * as Context from "./DictationPolishContext.ts";
import { boundedPolishContext, polishSafetyReasons } from "./polishSafety.ts";
const input: DictationPolishInput = {
  threadId: ThreadId.make("thread"),
  text: "um send the report",
  mode: "cleanup",
  revision: 2,
};
function fixture(
  options: {
    provider?: "gemini" | "openrouter";
    answer?: string;
    status?: number;
    missing?: boolean;
    denied?: boolean;
    hang?: boolean;
    malformed?: boolean;
  } = {},
) {
  const requests: { url: string; body: string }[] = [];
  let contexts = 0;
  const client = HttpClient.make((request) => {
    requests.push({
      url: request.url,
      body: request.body._tag === "Uint8Array" ? new TextDecoder().decode(request.body.body) : "",
    });
    if (options.hang) return Effect.never;
    const content = options.answer ?? "Send the report.";
    const body = options.malformed
      ? {}
      : options.provider === "gemini"
        ? { candidates: [{ content: { parts: [{ text: content }] } }] }
        : { choices: [{ message: { content } }] };
    return Effect.succeed(
      HttpClientResponse.fromWeb(request, Response.json(body, { status: options.status ?? 200 })),
    );
  });
  const layer = DictationPolish.layer.pipe(
    Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
    Layer.provide(
      Layer.succeed(Credentials.DictationPolishCredentials, {
        read: Effect.succeed(
          options.missing
            ? null
            : {
                provider: options.provider ?? "openrouter",
                key: Redacted.make("test-secret"),
                model: "gemini-2.5-flash-lite",
              },
        ),
      }),
    ),
    Layer.provide(
      Layer.succeed(Context.DictationPolishContext, {
        read: () =>
          Effect.suspend(() => {
            contexts++;
            return options.denied
              ? Effect.fail(
                  new Context.PolishContextError({ cause: "private provider error test-secret" }),
                )
              : Effect.succeed(
                  Array.from({ length: 8 }, () => ({
                    role: "user" as const,
                    text: "x".repeat(3000),
                  })),
                );
          }),
      }),
    ),
  );
  return { layer, requests, contexts: () => contexts };
}
const call = (value = input) =>
  Effect.flatMap(DictationPolish.DictationPolish, (service) => service.polish(value));
describe("dictation direct text polish", () => {
  it.effect.each(["openrouter", "gemini"] as const)(
    "uses %s text API and bounded server context",
    (provider) => {
      const f = fixture({ provider });
      return Effect.gen(function* () {
        const result = yield* call();
        assert.equal(result.text, "Send the report.");
        assert.isFalse(result.requiresAcceptance);
        assert.lengthOf(f.requests, 1);
        const body = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Struct({
              messages: Schema.optional(Schema.Array(Schema.Struct({ content: Schema.String }))),
              contents: Schema.optional(
                Schema.Array(
                  Schema.Struct({ parts: Schema.Array(Schema.Struct({ text: Schema.String })) }),
                ),
              ),
            }),
          ),
        )(f.requests[0]!.body);
        const payload = yield* Schema.decodeUnknownEffect(
          Schema.fromJsonString(
            Schema.Struct({
              context: Schema.Array(Schema.Struct({ role: Schema.String, text: Schema.String })),
              dictatedText: Schema.String,
            }),
          ),
        )(
          provider === "openrouter"
            ? body.messages?.[1]?.content
            : body.contents?.[0]?.parts[0]?.text,
        );
        assert.isAtMost(payload.context.length, 4);
        assert.isAtMost(
          payload.context.reduce((n: number, m: { text: string }) => n + m.text.length, 0),
          6000,
        );
        assert.deepEqual(Object.keys(payload).sort(), ["context", "dictatedText"]);
        assert.notInclude(f.requests[0]!.url, "test-secret");
      }).pipe(Effect.provide(f.layer));
    },
  );
  it.effect.each([
    { missing: true },
    { denied: true },
    { status: 429 },
    { malformed: true },
    { answer: "x".repeat(12001) },
  ])("retains original on provider failure case %#", (options) => {
    const f = fixture(options);
    return Effect.gen(function* () {
      const result = yield* call();
      assert.equal(result.status, "unavailable");
      assert.equal(result.text, input.text);
      assert.notInclude(
        yield* Schema.encodeEffect(Schema.fromJsonString(DictationPolishResult))(result),
        "test-secret",
      );
      if (options.missing || options.denied) assert.lengthOf(f.requests, 0);
    }).pipe(Effect.provide(f.layer));
  });
  it.effect("verbatim and oversized input do not access credentials/context/provider", () => {
    const f = fixture();
    return Effect.gen(function* () {
      assert.equal((yield* call({ ...input, mode: "verbatim" })).text, input.text);
      assert.equal((yield* call({ ...input, text: "x".repeat(12001) })).status, "unavailable");
      assert.equal(f.contexts(), 0);
      assert.lengthOf(f.requests, 0);
    }).pipe(Effect.provide(f.layer));
  });
  it.effect("times out at five seconds with the original text", () => {
    const f = fixture({ hang: true });
    return Effect.gen(function* () {
      const pending = yield* call().pipe(Effect.forkChild);
      yield* TestClock.adjust("5 seconds");
      const result = yield* Fiber.join(pending);
      assert.equal(result.status, "unavailable");
      assert.equal(result.text, input.text);
    }).pipe(Effect.provide(f.layer));
  });
  it.effect("requires explicit acceptance for semantic changes", () => {
    const f = fixture({ answer: "Delete the report." });
    return Effect.gen(function* () {
      const result = yield* call();
      assert.isTrue(result.requiresAcceptance);
      assert.include(result.reasons, "meaning");
    }).pipe(Effect.provide(f.layer));
  });
});
it("bounds the latest context even when a message alone exceeds the budget", () => {
  assert.deepEqual(
    boundedPolishContext([
      { role: "user", text: "old" },
      { role: "assistant", text: "x".repeat(7000) },
    ]),
    [{ role: "assistant", text: "x".repeat(6000) }],
  );
});
it.each([
  ["Pay $25", "Pay $250", "numbers"],
  ["Balance -$25", "Balance $25", "numbers"],
  ["Thank you 🙂", "Thank you", "meaning"],
  ["Temperature -25", "Temperature 25", "numbers"],
  ["Use .5", "Use 5", "numbers"],
  ["Open /tmp", "Open tmp", "identifiers"],
  ["a < b", "a > b", "identifiers"],
  ["Meet Tuesday", "Meet Thursday", "dates"],
  ["Do not delete", "Do delete", "negations"],
  ["Ask Alice", "Ask Bob", "names"],
  ["Change user_id", "Change userId", "identifiers"],
  ["Pay two dollars", "Pay ten dollars", "meaning"],
  ["Only delete staging", "Delete only staging", "meaning"],
] as const)("guards %s -> %s (%s)", (raw, candidate, reason) =>
  assert.include(polishSafetyReasons(raw, candidate, []), reason),
);
