import { assert, describe, it } from "@effect/vitest";
import type { ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import { findThreadAnswer, type ThreadLookupDeps } from "./voiceThreadLookup.ts";

const at = DateTime.makeUnsafe("2026-12-22T15:00:00.000Z");
const deps = (
  messages: ReadonlyArray<{ readonly text: string; readonly streaming?: boolean }>,
  options: { readonly hidden?: ReadonlyArray<string>; readonly asked?: unknown[] } = {},
) =>
  ({
    search: () => Effect.succeed({ matches: [{ threadId: "private" }, { threadId: "gallery" }] }),
    records: (threadId: string, fields: unknown, limits: unknown) => {
      options.asked?.push([threadId, fields, limits]);
      return Effect.succeed({
        thread: { title: `Thread ${threadId}`, deletedAt: null },
        messages: messages.map((message) => ({ streaming: false, createdAt: at, ...message })),
      });
    },
    visible: Effect.succeed((id: ThreadId) => !(options.hidden ?? ["private"]).includes(id)),
  }) as unknown as ThreadLookupDeps;

describe("findThreadAnswer", () => {
  it.effect("reads the latest finished message of the first thread it may see", () =>
    Effect.gen(function* () {
      const asked: unknown[] = [];
      const result = yield* findThreadAnswer(
        deps(
          [
            { text: "Starting." },
            { text: "Done: 40 photos are up." },
            { text: "Now", streaming: true },
          ],
          {
            asked,
          },
        ),
        "gallery",
      );
      assert.deepStrictEqual(result, {
        kind: "found",
        answer: {
          title: "Thread gallery",
          at: DateTime.toEpochMillis(at),
          text: "Done: 40 photos are up.",
        },
      });
      assert.deepStrictEqual(asked, [
        ["gallery", ["messages"], { messageRoles: ["assistant"], messageTailLimit: 3 }],
      ]);
    }),
  );

  it.effect("bounds a long message and keeps its end", () =>
    Effect.gen(function* () {
      const result = yield* findThreadAnswer(
        deps([{ text: `${"word ".repeat(4_000)}The answer is blue.` }]),
        "gallery",
      );
      assert.strictEqual(result.kind, "found");
      if (result.kind !== "found") return;
      assert.isBelow(result.answer.text.length, 2_600);
      assert.isTrue(result.answer.text.endsWith("The answer is blue."));
    }),
  );

  it.effect("says so for silent, private and hidden threads", () =>
    Effect.gen(function* () {
      assert.strictEqual((yield* findThreadAnswer(deps([]), "gallery")).kind, "silent");
      assert.strictEqual(
        (yield* findThreadAnswer(deps([{ text: "Portal password: Winter!2026x" }]), "gallery"))
          .kind,
        "private",
      );
      assert.strictEqual(
        (yield* findThreadAnswer(deps([{ text: "The mortgage went out today." }]), "gallery")).kind,
        "private",
      );
      assert.strictEqual(
        (yield* findThreadAnswer(
          deps([{ text: "Hi" }], { hidden: ["private", "gallery"] }),
          "gallery",
        )).kind,
        "none",
      );
    }),
  );

  it.effect("does not call a broken search an empty one", () =>
    Effect.gen(function* () {
      const broken = {
        ...deps([{ text: "Hi" }]),
        search: () => Effect.fail("db"),
      } as unknown as ThreadLookupDeps;
      assert.strictEqual((yield* findThreadAnswer(broken, "gallery")).kind, "failed");
    }),
  );
});
