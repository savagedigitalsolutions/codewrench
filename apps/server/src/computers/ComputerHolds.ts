import { SHARED_BROWSER_AGENT_ID, threadOfSecretOwner } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import type * as SqlClient from "effect/unstable/sql/SqlClient";

import { SIGN_IN_WINDOW_MS } from "../agents/AgentSecrets.ts";

/**
 * The computers waiting sign-in cards need. With the shared browser on that is the shared browser
 * alone, whichever computer a card was first raised for: it is where those cards send the owner.
 */
export const signInHolds = (
  sql: SqlClient.SqlClient,
  switches: { readonly computers: Effect.Effect<boolean>; readonly shared: Effect.Effect<boolean> },
): Effect.Effect<ReadonlySet<string>> =>
  Effect.gen(function* () {
    const shared = yield* switches.shared;
    if (!shared && !(yield* switches.computers)) return new Set<string>();
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql<{ readonly computer_agent_id: string | null }>`
      SELECT DISTINCT computer_agent_id FROM workbench_sign_in_requests
      WHERE status = 'pending' AND created_at > ${DateTime.formatIso(
        DateTime.makeUnsafe(now - SIGN_IN_WINDOW_MS),
      )}
    `;
    if (shared) return new Set(rows.length === 0 ? [] : [SHARED_BROWSER_AGENT_ID]);
    return new Set(rows.flatMap((row) => row.computer_agent_id ?? []));
  }).pipe(
    Effect.catchCause((cause) =>
      Effect.logWarning("could not read waiting sign-ins", { cause }).pipe(
        Effect.as(new Set<string>()),
      ),
    ),
  );

/** The title of the thread a computer belongs to. Saved agents are named by the agent list. */
export const computerThreadTitle =
  (sql: SqlClient.SqlClient) =>
  (agentId: string): Effect.Effect<string | undefined> => {
    const threadId = threadOfSecretOwner(agentId);
    if (threadId === null) return Effect.succeed(undefined);
    return sql<{ readonly title: string | null }>`
      SELECT title FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
    `.pipe(
      Effect.map((rows) => rows[0]?.title?.trim() || undefined),
      Effect.orElseSucceed(() => undefined),
    );
  };
