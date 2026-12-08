import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import {
  compactDurableTranscript,
  COMPACTION_SOURCE_BYTES,
  COMPACTION_SUMMARY_BYTES,
  COMPACTION_MAX_SOURCE_BYTES,
  COMPACTION_SHORTEN_INPUT_MAX,
  COMPACTION_TARGET_BYTES,
  shortenLosses,
  type CompactionCallMeta,
} from "./CompactionRecovery.ts";

it.effect("summarizes every byte of oversized Unicode source before reducing summaries", () =>
  Effect.gen(function* () {
    const source =
      "Permissions: never resend unknown receipt 123. /private/backlog-progress.md 😀\n".repeat(
        1500,
      );
    const prompts: string[] = [];
    const result = yield* compactDurableTranscript({
      source,
      reference: "thread:durable-receipts",
      summarize: (text) =>
        Effect.sync(() => {
          prompts.push(text);
          return {
            text: "permissions; unknown receipt 123; /private/backlog-progress.md",
            nativeThreadId: `native-${prompts.length}`,
          };
        }),
    });
    const firstPass = prompts.filter((p) => p.includes("Round 1,"));
    const data = firstPass.map(
      (p) => p.split("<historical_data>\n")[1]!.split("\n</historical_data>")[0]!,
    );
    assert.equal(data.join(""), source);
    assert.isTrue(data.every((p) => Buffer.byteLength(p) <= COMPACTION_SOURCE_BYTES));
    assert.isTrue(prompts.length > firstPass.length);
    assert.equal(result.nativeThreadId, `native-${prompts.length}`);
    assert.isBelow(result.contextBytes, 32_000);
  }),
);

it.effect.each(["", "COMPACTION_CANNOT_FIT", "x".repeat(COMPACTION_SUMMARY_BYTES + 1)])(
  "rejects unusable summary without truncation (%s)",
  (text) =>
    Effect.gen(function* () {
      const result = yield* Effect.result(
        compactDurableTranscript({
          source: "receipt",
          reference: "thread",
          summarize: () => Effect.succeed({ text, nativeThreadId: "uncommitted" }),
        }),
      );
      assert.equal(result._tag, "Failure");
    }),
);

it.effect("preflight refuses an oversized source before any model calls", () =>
  Effect.gen(function* () {
    let calls = 0;
    const result = yield* Effect.result(
      compactDurableTranscript({
        source: "x".repeat(COMPACTION_MAX_SOURCE_BYTES + 1),
        reference: "thread:original",
        summarize: () =>
          Effect.sync(() => {
            calls++;
            return { text: "summary", nativeThreadId: "new" };
          }),
      }),
    );
    assert.equal(result._tag, "Failure");
    assert.equal(calls, 0);
  }),
);

it.effect("retains exact user permissions separately in the final native prompt", () =>
  Effect.gen(function* () {
    const preservedInstructions =
      "DO NOT RESEND receipt-XYZ: unknown outcome. /private/backlog-progress.md";
    let prompt = "";
    yield* compactDurableTranscript({
      source: "history",
      reference: "thread:original",
      preservedInstructions,
      summarize: (text) =>
        Effect.sync(() => {
          prompt = text;
          return { text: "lossy summary", nativeThreadId: "new" };
        }),
    });
    assert.include(prompt, preservedInstructions);
  }),
);

const FACTS =
  "unknown outcome receipt-123 never resend; /private/backlog-progress.md; `task:abc123`";
const oversize = (bytes = 6_500) =>
  `${FACTS}\n${"filler ".repeat(Math.ceil(bytes / 7))}`.slice(0, bytes);
const dataOf = (prompt: string) =>
  prompt.split("<historical_data>\n")[1]!.split("\n</historical_data>")[0]!;

const run = (
  summarize: (text: string, meta: CompactionCallMeta) => { text: string; nativeThreadId: string },
  extra: { source?: string; preservedInstructions?: string } = {},
) => {
  const calls: Array<{ text: string; meta: CompactionCallMeta }> = [];
  return {
    calls,
    result: Effect.result(
      compactDurableTranscript({
        source: extra.source ?? "history",
        reference: "thread:original",
        ...(extra.preservedInstructions === undefined
          ? {}
          : { preservedInstructions: extra.preservedInstructions }),
        summarize: (text, meta) =>
          Effect.sync(() => {
            calls.push({ text, meta });
            return summarize(text, meta);
          }),
      }),
    ),
  };
};

it.effect("asks for the 4500 byte target and keeps the 6000 byte hard cap", () =>
  Effect.gen(function* () {
    const h = run(() => ({ text: "ok", nativeThreadId: "n" }));
    yield* h.result;
    assert.include(h.calls[0]!.text, `at most ${COMPACTION_TARGET_BYTES} UTF-8 bytes`);
    assert.equal(COMPACTION_TARGET_BYTES, 4_500);
    assert.equal(COMPACTION_SUMMARY_BYTES, 6_000);
  }),
);

it.effect("an oversize summary is rewritten once and the rewrite is what is kept", () =>
  Effect.gen(function* () {
    const preservedInstructions = "DO NOT RESEND receipt-XYZ: unknown outcome.";
    const big = oversize();
    const h = run(
      (_text, meta) =>
        meta.kind === "summary"
          ? { text: big, nativeThreadId: "first" }
          : { text: FACTS, nativeThreadId: "rewritten" },
      { preservedInstructions },
    );
    const result = yield* h.result;
    assert.equal(result._tag, "Success");
    if (result._tag !== "Success") return;
    assert.deepEqual(
      h.calls.map((c) => c.meta.kind),
      ["summary", "shorten"],
    );
    assert.deepEqual(h.calls[1]!.meta, { kind: "shorten", round: 1, part: 1, parts: 1 });
    assert.equal(dataOf(h.calls[1]!.text), big);
    assert.include(h.calls[1]!.text, preservedInstructions);
    assert.include(h.calls[1]!.text, "Add nothing new");
    assert.equal(result.success.text, FACTS);
    assert.equal(result.success.nativeThreadId, "rewritten");
    assert.equal(result.success.calls, 2);
    assert.equal(result.success.shortenCalls, 1);
    assert.isAtMost(result.success.calls, 64);
  }),
);

it.effect("a summary within the hard cap is accepted without a rewrite", () =>
  Effect.gen(function* () {
    const h = run(() => ({ text: oversize(5_900), nativeThreadId: "n" }));
    const result = yield* h.result;
    assert.equal(result._tag, "Success");
    assert.equal(h.calls.length, 1);
  }),
);

it.effect("a second oversize response fails closed after exactly one rewrite", () =>
  Effect.gen(function* () {
    const h = run(() => ({ text: oversize(), nativeThreadId: "n" }));
    const result = yield* h.result;
    assert.equal(result._tag, "Failure");
    assert.equal(h.calls.length, 2);
    assert.include(
      String(result._tag === "Failure" ? result.failure.message : ""),
      "only one rewrite",
    );
    assert.include(String(result._tag === "Failure" ? result.failure.message : ""), "unchanged");
  }),
);

it.effect("COMPACTION_CANNOT_FIT is never overridden by a rewrite", () =>
  Effect.gen(function* () {
    const first = run(() => ({ text: "COMPACTION_CANNOT_FIT", nativeThreadId: "n" }));
    assert.equal((yield* first.result)._tag, "Failure");
    assert.equal(first.calls.length, 1);
    const second = run((_t, meta) => ({
      text: meta.kind === "summary" ? oversize() : "COMPACTION_CANNOT_FIT",
      nativeThreadId: "n",
    }));
    assert.equal((yield* second.result)._tag, "Failure");
    assert.equal(second.calls.length, 2);
    const mixed = run(() => ({ text: `${oversize()} COMPACTION_CANNOT_FIT`, nativeThreadId: "n" }));
    assert.equal((yield* mixed.result)._tag, "Failure");
    assert.equal(mixed.calls.length, 1);
  }),
);

it.effect("a summary too large to rewrite is not sent for a rewrite", () =>
  Effect.gen(function* () {
    const h = run(() => ({
      text: oversize(COMPACTION_SHORTEN_INPUT_MAX + 1),
      nativeThreadId: "n",
    }));
    assert.equal((yield* h.result)._tag, "Failure");
    assert.equal(h.calls.length, 1);
  }),
);

it.effect.each([
  ["a UUID", "id 3f2b8c1e-0a4d-4e5f-9a6b-7c8d9e0f1a2b pending", "id pending"],
  ["an absolute path", "see /private/backlog-progress.md pending", "see pending"],
  ["a backticked span", "run `task:abc123` pending", "run pending"],
  ["a receipt number", "unknown outcome receipt 123 pending", "unknown outcome pending"],
  ["the word unknown", "outcome unknown for receipt abc", "outcome for receipt abc"],
  ["a prohibition", "never resend receipt abc", "resend receipt abc"],
  ["a hold", "payments on hold until Owner agrees", "payments until Owner agrees"],
] as const)("a rewrite that drops %s fails closed", ([, original, dropped]) =>
  Effect.gen(function* () {
    const pad = " filler".repeat(1000);
    const h = run((_t, meta) => ({
      text: meta.kind === "summary" ? `${original}${pad}` : dropped,
      nativeThreadId: "n",
    }));
    const result = yield* h.result;
    assert.equal(result._tag, "Failure");
    assert.equal(h.calls.length, 2);
    assert.include(String(result._tag === "Failure" ? result.failure.message : ""), "dropped");
  }),
);

it("protected tokens cover IDs, paths, backticks and uncertainty words", () => {
  assert.deepEqual(
    shortenLosses(
      FACTS,
      "unknown outcome receipt-123 never resend; /private/backlog-progress.md; `task:abc123`",
    ),
    [],
  );
  assert.isAbove(shortenLosses(FACTS, "unknown never").length, 0);
});

it.effect("rewrite budget: boundary run uses exactly 64 queries and stays inside every limit", () =>
  Effect.gen(function* () {
    // 2 MiB source: 44 parts + 6 + 1 = 51 planned, leaving 13 of the 16 pool.
    const source = "a".repeat(COMPACTION_MAX_SOURCE_BYTES);
    let summaries = 0;
    const h = run(
      (_t, meta) => {
        if (meta.kind === "shorten")
          return { text: FACTS + "z".repeat(5_800), nativeThreadId: "n" };
        summaries++;
        return {
          text: (summaries <= 13 ? FACTS + "q".repeat(6_400) : FACTS + "q".repeat(5_800)).slice(
            0,
            summaries <= 13 ? 6_500 : 5_900,
          ),
          nativeThreadId: "n",
        };
      },
      { source },
    );
    const result = yield* h.result;
    assert.equal(result._tag, "Success");
    if (result._tag !== "Success") return;
    assert.equal(result.success.baseCalls, 51);
    assert.equal(result.success.shortenAllowance, 13);
    assert.equal(result.success.shortenCalls, 13);
    assert.equal(result.success.calls, 64);
    assert.equal(h.calls.length, 64);
    assert.isAtMost(result.success.promptBytes, 4 * 1024 * 1024);
  }),
);

it.effect(
  "rewrite budget: the pool is shared, a further oversize summary fails before any extra call",
  () =>
    Effect.gen(function* () {
      const source = "a".repeat(COMPACTION_MAX_SOURCE_BYTES);
      const h = run(
        (_t, meta) =>
          meta.kind === "shorten"
            ? { text: FACTS, nativeThreadId: "n" }
            : { text: oversize(), nativeThreadId: "n" },
        { source },
      );
      const result = yield* h.result;
      assert.equal(result._tag, "Failure");
      // 13 summary+rewrite pairs, then the 14th oversize summary finds no budget: 27 calls, not 28.
      assert.equal(h.calls.length, 27);
      assert.include(
        String(result._tag === "Failure" ? result.failure.message : ""),
        "no rewrite budget remains",
      );
    }),
);

it.effect("rewrite pool is capped at 16 for a small source", () =>
  Effect.gen(function* () {
    const h = run(() => ({ text: "ok", nativeThreadId: "n" }));
    const result = yield* h.result;
    assert.equal(result._tag === "Success" ? result.success.shortenAllowance : -1, 16);
  }),
);
