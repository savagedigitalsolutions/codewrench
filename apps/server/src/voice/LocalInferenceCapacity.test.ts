import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/unstable/http";

import {
  executeBackgroundLocalChat,
  extractLocalChatContent,
  hasDistinctLoopbackEndpoint,
  makeTwoLaneLocalCapacity,
  normalizeLoopbackBaseUrl,
  parseBackgroundLocalUrl,
  parseDedicatedChatUrl,
} from "./LocalInferenceCapacity.ts";

describe("LocalInferenceCapacity", () => {
  it("validates loopback URLs and enforces distinct loopback ports between lanes", () => {
    assert.equal(
      parseDedicatedChatUrl("http://localhost:18471/v1/"),
      "http://127.0.0.1:18471/v1/chat/completions",
    );
    assert.equal(
      parseDedicatedChatUrl("http://[::1]:18471"),
      "http://[::1]:18471/v1/chat/completions",
    );
    assert.deepEqual(parseBackgroundLocalUrl("http://localhost:18472/v1"), {
      url: "http://127.0.0.1:18472/v1/chat/completions",
      format: "openai",
    });
    assert.deepEqual(parseBackgroundLocalUrl("http://127.0.0.1:11434/api/chat"), {
      url: "http://127.0.0.1:11434/api/chat",
      format: "ollama",
    });
    assert.equal(normalizeLoopbackBaseUrl("http://localhost:4100/"), "http://127.0.0.1:4100");

    for (const invalid of [
      "",
      " ",
      "http://0x7f000001:18471/v1/chat/completions",
      "http://127.0.0.1:0/v1/chat/completions",
      "http://127.0.0.1:65536/v1/chat/completions",
      "http://remote.example:18471/v1/chat/completions",
      "http://user:pass@127.0.0.1:18471/v1/chat/completions",
      "http://127.0.0.1:18471/v1/chat/completions?key=1",
      "http://127.0.0.1:18471/v1/chat/completions#frag",
      "http://127.0.0.1:18471/../v1/chat/completions",
      "http://127.0.0.1:18471/other",
      "file://127.0.0.1/v1/chat/completions",
    ]) {
      assert.isNull(parseDedicatedChatUrl(invalid), invalid);
      assert.isNull(parseBackgroundLocalUrl(invalid), invalid);
    }

    assert.isTrue(
      hasDistinctLoopbackEndpoint(
        "http://127.0.0.1:18471/v1/chat/completions",
        "http://127.0.0.1:18472/v1/chat/completions",
      ),
    );
    assert.isFalse(
      hasDistinctLoopbackEndpoint(
        "http://localhost:18471/v1/chat/completions",
        "http://127.0.0.1:18471/api/chat",
      ),
    );
    assert.isFalse(
      hasDistinctLoopbackEndpoint(
        "http://[::1]:18471/v1/chat/completions",
        "http://127.0.0.1:18471/v1/chat/completions",
      ),
    );
  });

  it("extracts strict chat text and rejects tool calls, errors, and truncated replies", () => {
    assert.equal(
      extractLocalChatContent(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: "TextEdit" } }],
        }),
        "openai",
      ),
      "TextEdit",
    );
    assert.equal(
      extractLocalChatContent(
        JSON.stringify({
          done: true,
          done_reason: "stop",
          message: { content: "Notes" },
        }),
        "ollama",
      ),
      "Notes",
    );

    for (const badOpenAi of [
      "not json",
      JSON.stringify({
        error: "boom",
        choices: [{ finish_reason: "stop", message: { content: "ok" } }],
      }),
      JSON.stringify({ choices: [{ finish_reason: "length", message: { content: "ok" } }] }),
      JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content: "ok", tool_calls: [] } }],
      }),
      JSON.stringify({
        choices: [{ finish_reason: "stop", message: { content: "ok", function_call: {} } }],
      }),
      JSON.stringify({
        choices: [
          { finish_reason: "stop", message: { content: "a" } },
          { finish_reason: "stop", message: { content: "b" } },
        ],
      }),
    ]) {
      assert.isNull(extractLocalChatContent(badOpenAi, "openai"), badOpenAi);
    }

    for (const badOllama of [
      JSON.stringify({ done: false, done_reason: "stop", message: { content: "ok" } }),
      JSON.stringify({ done: true, done_reason: "length", message: { content: "ok" } }),
      JSON.stringify({
        done: true,
        done_reason: "stop",
        message: { content: "ok", tool_calls: [] },
      }),
      JSON.stringify({
        error: "busy",
        done: true,
        done_reason: "stop",
        message: { content: "ok" },
      }),
    ]) {
      assert.isNull(extractLocalChatContent(badOllama, "ollama"), badOllama);
    }
  });

  it.effect(
    "isolates background saturation from the dedicated interactive lane and sheds bursts",
    () =>
      Effect.gen(function* () {
        const capacity = makeTwoLaneLocalCapacity();
        const bgStarted = yield* Deferred.make<void>();
        const bgRelease = yield* Deferred.make<void>();

        const bgFiber = yield* Effect.forkChild(
          capacity.runBackground(
            Effect.gen(function* () {
              yield* Deferred.succeed(bgStarted, undefined);
              yield* Deferred.await(bgRelease);
              return "bg-done";
            }),
          ),
        );
        yield* Deferred.await(bgStarted);
        assert.deepEqual(capacity.snapshot(), { dedicated: "idle", background: "background" });

        // Burst of 200 concurrent background callers immediately shed with busy.
        const bgBurst = yield* Effect.all(
          Array.from({ length: 200 }, () => capacity.runBackground(Effect.succeed("never"))),
        );
        assert.isTrue(bgBurst.every((outcome) => !outcome.ok && outcome.reason === "busy"));

        // Interactive lane succeeds immediately while background is saturated.
        const interactiveStarted = yield* Deferred.make<void>();
        const interactiveRelease = yield* Deferred.make<void>();
        const interactiveFiber = yield* Effect.forkChild(
          capacity.runInteractive(
            Effect.gen(function* () {
              yield* Deferred.succeed(interactiveStarted, undefined);
              yield* Deferred.await(interactiveRelease);
              return "interactive-done";
            }),
          ),
        );
        yield* Deferred.await(interactiveStarted);
        assert.deepEqual(capacity.snapshot(), {
          dedicated: "interactive",
          background: "background",
        });

        // Burst of 200 concurrent interactive callers immediately shed with busy.
        const interactiveBurst = yield* Effect.all(
          Array.from({ length: 200 }, () => capacity.runInteractive(Effect.succeed("never"))),
        );
        assert.isTrue(
          interactiveBurst.every((outcome) => !outcome.ok && outcome.reason === "busy"),
        );

        // Warmup also sheds while interactive is active.
        assert.deepEqual(yield* capacity.runWarmup(Effect.succeed(true)), {
          ok: false,
          reason: "busy",
        });

        yield* Deferred.succeed(interactiveRelease, undefined);
        assert.deepEqual(yield* Fiber.join(interactiveFiber), {
          ok: true,
          value: "interactive-done",
        });
        assert.deepEqual(capacity.snapshot(), { dedicated: "idle", background: "background" });

        yield* Deferred.succeed(bgRelease, undefined);
        assert.deepEqual(yield* Fiber.join(bgFiber), { ok: true, value: "bg-done" });
        assert.deepEqual(capacity.snapshot(), { dedicated: "idle", background: "idle" });
      }),
  );

  it.effect(
    "suppresses interactive dispatch if cancelled during warmup preemption handoff and enforces 5s ceilings",
    () =>
      Effect.gen(function* () {
        const capacity = makeTwoLaneLocalCapacity();
        const warmStarted = yield* Deferred.make<void>();
        const handoffGate = yield* Deferred.make<void>();
        let dispatched = 0;

        const warmFiber = yield* Effect.forkChild(
          capacity.runWarmup(
            Effect.gen(function* () {
              yield* Deferred.succeed(warmStarted, undefined);
              return yield* Effect.never;
            }).pipe(Effect.onInterrupt(() => Deferred.await(handoffGate))),
          ),
        );
        yield* Deferred.await(warmStarted);
        assert.deepEqual(capacity.snapshot(), { dedicated: "warmup", background: "idle" });

        // Interactive claims dedicated lane immediately and begins interrupting warmup.
        const interactiveFiber = yield* Effect.forkChild(
          capacity.runInteractive(
            Effect.sync(() => {
              dispatched++;
              return "should-not-run";
            }),
          ),
        );
        yield* Effect.yieldNow;
        assert.deepEqual(capacity.snapshot(), { dedicated: "interactive", background: "idle" });

        // A second interactive turn arriving during handoff is shed immediately.
        assert.deepEqual(
          yield* capacity.runInteractive(
            Effect.sync(() => {
              dispatched++;
              return "second";
            }),
          ),
          { ok: false, reason: "busy" },
        );

        // Cancel the interactive turn while warmup is still unwinding.
        const cancelFiber = yield* Effect.forkChild(Fiber.interrupt(interactiveFiber));
        yield* Effect.yieldNow;
        yield* Deferred.succeed(handoffGate, undefined);
        yield* Fiber.join(cancelFiber);
        yield* Fiber.join(warmFiber);

        assert.equal(dispatched, 0);
        assert.deepEqual(capacity.snapshot(), { dedicated: "idle", background: "idle" });

        // Warmup itself obeys the 5-second hard ceiling and releases cleanly.
        const slowWarm = yield* Effect.forkChild(capacity.runWarmup(Effect.never));
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(yield* Fiber.join(slowWarm), { ok: false, reason: "unavailable" });
        assert.deepEqual(capacity.snapshot(), { dedicated: "idle", background: "idle" });

        // Background lane obeys the 5-second hard ceiling independently.
        const slowBg = yield* Effect.forkChild(capacity.runBackground(Effect.never));
        yield* TestClock.adjust("5 seconds");
        assert.deepEqual(yield* Fiber.join(slowBg), { ok: false, reason: "timeout" });
        assert.deepEqual(capacity.snapshot(), { dedicated: "idle", background: "idle" });
      }),
  );

  it.effect(
    "validates background local chat requests and rejects malformed or oversized replies",
    () =>
      Effect.gen(function* () {
        const endpoint = parseBackgroundLocalUrl("http://127.0.0.1:18472/v1")!;
        const ollama = parseBackgroundLocalUrl("http://127.0.0.1:11434/api/chat")!;
        let calls = 0;

        const makeClient = (responder: () => Response) =>
          HttpClient.make((request) =>
            Effect.sync(() => {
              calls++;
              return HttpClientResponse.fromWeb(request, responder());
            }),
          );

        assert.deepEqual(
          yield* executeBackgroundLocalChat(
            makeClient(() => Response.json({})),
            endpoint,
            "qwen4",
            "   ",
          ),
          { ok: false, reason: "invalid_prompt" },
        );
        assert.equal(calls, 0);

        assert.deepEqual(
          yield* executeBackgroundLocalChat(
            makeClient(() =>
              Response.json({
                choices: [{ finish_reason: "stop", message: { content: "  Summary ready.  " } }],
              }),
            ),
            endpoint,
            "qwen4",
            "Summarize notes.",
          ),
          { ok: true, value: "Summary ready." },
        );

        assert.deepEqual(
          yield* executeBackgroundLocalChat(
            makeClient(() =>
              Response.json({
                done: true,
                done_reason: "stop",
                message: { content: "Ollama ok" },
              }),
            ),
            ollama,
            "qwen4",
            "Summarize notes.",
          ),
          { ok: true, value: "Ollama ok" },
        );

        assert.deepEqual(
          yield* executeBackgroundLocalChat(
            makeClient(() => new Response(null, { status: 503 })),
            endpoint,
            "qwen4",
            "Summarize notes.",
          ),
          { ok: false, reason: "busy" },
        );

        assert.deepEqual(
          yield* executeBackgroundLocalChat(
            makeClient(() => new Response(new Uint8Array([0xff, 0xfe]), { status: 200 })),
            endpoint,
            "qwen4",
            "Summarize notes.",
          ),
          { ok: false, reason: "invalid_response" },
        );

        assert.deepEqual(
          yield* executeBackgroundLocalChat(
            makeClient(() =>
              Response.json({
                choices: [{ finish_reason: "stop", message: { content: "x".repeat(20_000) } }],
              }),
            ),
            endpoint,
            "qwen4",
            "Summarize notes.",
          ),
          { ok: false, reason: "response_too_large" },
        );

        assert.isNull(normalizeLoopbackBaseUrl("http://127.0.0.1:4100/%2e%2e/secret"));
        assert.deepEqual(
          yield* executeBackgroundLocalChat(
            makeClient(() => Response.json({})),
            endpoint,
            "   ",
            "Summarize notes.",
          ),
          { ok: false, reason: "invalid_config" },
        );
      }),
  );

  it.effect(
    "keeps the dedicated lane reserved while an interrupted warmup unwinds after interactive timeout",
    () =>
      Effect.gen(function* () {
        const capacity = makeTwoLaneLocalCapacity();
        const warmStarted = yield* Deferred.make<void>();
        const warmInterruptObserved = yield* Deferred.make<void>();
        const warmRelease = yield* Deferred.make<void>();

        const warmFiber = yield* Effect.forkChild(
          capacity.runWarmup(
            Effect.gen(function* () {
              yield* Deferred.succeed(warmStarted, undefined);
              return yield* Effect.never;
            }).pipe(
              Effect.onInterrupt(() =>
                Effect.gen(function* () {
                  yield* Deferred.succeed(warmInterruptObserved, undefined);
                  yield* Deferred.await(warmRelease);
                }),
              ),
            ),
          ),
        );
        yield* Deferred.await(warmStarted);

        let interactiveExecuted = false;
        const interactiveFiber = yield* Effect.forkChild(
          capacity.runInteractive(
            Effect.sync(() => {
              interactiveExecuted = true;
              return "never";
            }),
            "5 seconds",
          ),
        );

        yield* Deferred.await(warmInterruptObserved);
        // Advance past the 5s ceiling while warmup is still unwinding.
        yield* TestClock.adjust("6 seconds");
        assert.deepEqual(yield* Fiber.join(interactiveFiber), { ok: false, reason: "timeout" });
        assert.isFalse(interactiveExecuted);

        // Slot must stay held until the interrupted warmup actually finishes unwinding.
        assert.deepEqual(capacity.snapshot(), { dedicated: "interactive", background: "idle" });
        assert.deepEqual(yield* capacity.runInteractive(Effect.succeed("blocked")), {
          ok: false,
          reason: "busy",
        });

        yield* Deferred.succeed(warmRelease, undefined);
        assert.deepEqual(yield* Fiber.join(warmFiber), { ok: false, reason: "preempted" });
        // Yield once for the detached drain finalizer to release the slot.
        yield* Effect.yieldNow;
        assert.deepEqual(capacity.snapshot(), { dedicated: "idle", background: "idle" });
        assert.deepEqual(yield* capacity.runInteractive(Effect.succeed("now-free")), {
          ok: true,
          value: "now-free",
        });
      }),
  );
});
