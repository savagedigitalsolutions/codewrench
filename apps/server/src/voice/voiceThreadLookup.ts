import type { OrchestrationSearchThreadsResult, ThreadId } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";

import type { visibleThreads } from "../mcp/threadAccess.ts";
import type { ThreadManagementServiceShape } from "../orchestration-v2/ThreadManagementService.ts";
import type { ThreadSearch } from "../orchestration-v2/ThreadSearch.ts";
import { isPrivateMessage } from "./voiceKnowledgeLookup.ts";
import { withoutSecretLines } from "./voiceMemoryText.ts";

export interface ThreadAnswer {
  readonly title: string;
  readonly at: number;
  readonly text: string;
}
export type ThreadLookupResult =
  | { readonly kind: "found"; readonly answer: ThreadAnswer }
  | { readonly kind: "none" }
  | { readonly kind: "failed" }
  /** The thread exists but has not said anything yet. */
  | { readonly kind: "silent"; readonly title: string }
  | { readonly kind: "private"; readonly title: string };

const MESSAGE_CHARS = 2_500;

export interface ThreadLookupDeps {
  readonly search: ThreadSearch["Service"]["search"];
  readonly records: ThreadManagementServiceShape["getThreadRecords"];
  /** Hides private lanes, the same rule agents' own thread tools follow. */
  readonly visible: Effect.Effect<
    (threadId: ThreadId) => boolean,
    Effect.Error<typeof visibleThreads>
  >;
}

/** The latest thing the best-matching thread said. Reads three messages at most. */
export const findThreadAnswer = (
  deps: ThreadLookupDeps,
  topic: string,
): Effect.Effect<ThreadLookupResult> =>
  Effect.gen(function* () {
    const none = { kind: "none" } as const;
    if (topic.length < 2) return none;
    const [found, visible]: readonly [
      OrchestrationSearchThreadsResult,
      (threadId: ThreadId) => boolean,
    ] = yield* Effect.all([deps.search({ query: topic.slice(0, 200), limit: 5 }), deps.visible], {
      concurrency: 2,
    });
    const match = found.matches.find((entry) => visible(entry.threadId));
    if (!match) return none;
    const { thread, messages } = yield* deps.records(match.threadId, ["messages"], {
      messageRoles: ["assistant"],
      messageTailLimit: 3,
    });
    if (thread.deletedAt !== null) return none;
    const latest = messages.findLast((message) => !message.streaming && message.text.trim() !== "");
    if (!latest) return { kind: "silent", title: thread.title } as const;
    const text = withoutSecretLines(latest.text).trim();
    if (text === "" || isPrivateMessage(latest.text))
      return { kind: "private", title: thread.title } as const;
    // The end of a long message carries its outcome; the start is often a preamble.
    return {
      kind: "found",
      answer: {
        title: thread.title,
        at: DateTime.toEpochMillis(latest.createdAt),
        text:
          text.length <= MESSAGE_CHARS
            ? text
            : `${text.slice(0, 1_000)}\n…\n${text.slice(-(MESSAGE_CHARS - 1_000))}`,
      },
    } as const;
  }).pipe(Effect.orElseSucceed(() => ({ kind: "failed" }) as const));
