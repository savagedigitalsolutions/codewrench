import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as SqlClient from "effect/unstable/sql/SqlClient";

import { SqlitePersistenceMemory } from "../persistence/Layers/Sqlite.ts";
import {
  loadThreadContextMap,
  normalizeThreadTitle,
  pickThreadContext,
  summarizeAssistantPreview,
} from "./threadContextEnrichment.ts";

const insertThread = (
  sql: SqlClient.SqlClient,
  input: {
    readonly threadId: string;
    readonly title: string;
    readonly deletedAt?: string | null;
  },
) => sql`
  INSERT INTO orchestration_v2_projection_threads (
    thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
    active_provider_thread_id, created_at, updated_at, archived_at, deleted_at, payload_json
  ) VALUES (
    ${input.threadId}, 'project-1', ${input.title}, 'codex', 'full-access', 'default',
    NULL, '2026-11-29T10:00:00.000Z', '2026-11-29T10:00:00.000Z',
    NULL, ${input.deletedAt ?? null}, '{}'
  )
`;

const insertMessage = (
  sql: SqlClient.SqlClient,
  input: {
    readonly messageId: string;
    readonly threadId: string;
    readonly role: "user" | "assistant" | "system";
    readonly text: string;
    readonly createdAt: string;
    readonly createdBy?: string | null;
    readonly streaming?: number;
  },
) => sql`
  INSERT INTO orchestration_v2_projection_messages (
    message_id, thread_id, run_id, node_id, role, streaming, created_at, updated_at, payload_json
  ) VALUES (
    ${input.messageId}, ${input.threadId}, NULL, NULL, ${input.role}, ${input.streaming ?? 0},
    ${input.createdAt}, ${input.createdAt},
    ${JSON.stringify({
      text: input.text,
      ...(input.createdBy ? { createdBy: input.createdBy } : {}),
    })}
  )
`;

describe("threadContextEnrichment", () => {
  it("strips markdown noise, preserves identifiers, and clamps long assistant replies", () => {
    const raw = [
      "## Next Steps",
      "",
      "- Renew **`STRIPE_API_KEY`** on [Stripe Dashboard](https://dashboard.stripe.com).",
      "> Need approval before charging $45.00 to the company card.",
      "",
      "```bash",
      "curl -H 'Authorization: Bearer secret' https://api.stripe.com",
      "```",
    ].join("\n");

    const preview = summarizeAssistantPreview(raw);
    assert.equal(
      preview,
      "Next Steps Renew STRIPE_API_KEY on Stripe Dashboard. Need approval before charging $45.00 to the company card.",
    );

    const longText = "We compared three printing vendors for the conference leaflets and ".repeat(
      6,
    );
    const clamped = summarizeAssistantPreview(longText, 120);
    assert.isNotNull(clamped);
    assert.isAtMost(clamped!.length, 120);
    assert.isTrue(clamped!.endsWith("…"));
    assert.isFalse(clamped!.endsWith(" …"));
  });

  it("falls back to unwrapped fence content for code-only replies and returns null for empty input", () => {
    assert.equal(
      summarizeAssistantPreview('```json\n{"status": "ready"}\n```'),
      '{"status": "ready"}',
    );
    assert.isNull(summarizeAssistantPreview("   \n\t  "));
    assert.isNull(summarizeAssistantPreview(null));
    assert.isNull(normalizeThreadTitle("  \n  "));
    assert.equal(normalizeThreadTitle("  Quarterly\n\tBudget  "), "Quarterly Budget");
  });

  it.effect(
    "batch-loads thread titles and latest assistant previews in one query without N+1",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* insertThread(sql, { threadId: "thread-a", title: "Renew Domain" });
        yield* insertThread(sql, { threadId: "thread-b", title: "Draft Invoice" });
        yield* insertThread(sql, {
          threadId: "thread-deleted",
          title: "Old Thread",
          deletedAt: "2026-11-29T11:00:00.000Z",
        });

        yield* insertMessage(sql, {
          messageId: "m-1",
          threadId: "thread-a",
          role: "assistant",
          text: "Earlier assistant note.",
          createdAt: "2026-11-29T10:01:00.000Z",
        });
        yield* insertMessage(sql, {
          messageId: "m-2",
          threadId: "thread-a",
          role: "assistant",
          text: "**Ready to renew** `example.com` for $12/year.",
          createdAt: "2026-11-29T10:02:00.000Z",
          streaming: 1,
        });
        yield* insertMessage(sql, {
          messageId: "m-3",
          threadId: "thread-a",
          role: "assistant",
          text: "System notification should be ignored.",
          createdAt: "2026-11-29T10:03:00.000Z",
          createdBy: "system",
        });
        yield* insertMessage(sql, {
          messageId: "m-4",
          threadId: "thread-a",
          role: "user",
          text: "User reply should be ignored.",
          createdAt: "2026-11-29T10:04:00.000Z",
        });
        yield* insertMessage(sql, {
          messageId: "m-5",
          threadId: "thread-deleted",
          role: "assistant",
          text: "Deleted thread message.",
          createdAt: "2026-11-29T10:05:00.000Z",
        });

        // Count exact SQL invocations to ensure batch lookup never does N+1 queries.
        let queryCount = 0;
        const countingSql = new Proxy(sql, {
          apply(target, thisArg, args) {
            queryCount += 1;
            return Reflect.apply(target as unknown as (...a: unknown[]) => unknown, thisArg, args);
          },
        });

        const empty = yield* loadThreadContextMap(countingSql, [null, undefined, "  "]);
        assert.equal(empty.size, 0);
        assert.equal(queryCount, 0);

        const contexts = yield* loadThreadContextMap(countingSql, [
          "thread-a",
          "thread-a",
          "thread-b",
          "thread-deleted",
          "thread-missing",
          null,
        ]);
        assert.equal(queryCount, 1);

        assert.deepEqual(contexts.get("thread-a"), {
          threadTitle: "Renew Domain",
          latestAssistantPreview: "Ready to renew example.com for $12/year.",
        });
        assert.deepEqual(contexts.get("thread-b"), {
          threadTitle: "Draft Invoice",
          latestAssistantPreview: null,
        });
        assert.isUndefined(contexts.get("thread-deleted"));
        assert.isUndefined(contexts.get("thread-missing"));

        assert.deepEqual(pickThreadContext(contexts.get("thread-a")), {
          threadTitle: "Renew Domain",
          latestAssistantPreview: "Ready to renew example.com for $12/year.",
        });
        assert.deepEqual(pickThreadContext(contexts.get("thread-b")), {
          threadTitle: "Draft Invoice",
        });
        assert.deepEqual(pickThreadContext(undefined), {});
      }).pipe(Effect.provide(SqlitePersistenceMemory)),
  );
});
