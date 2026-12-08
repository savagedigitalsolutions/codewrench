import type { ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import { DIRECTOR_PLANNER_MESSAGE_PREFIX } from "../director/DirectorDispatch.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

/** What Owner himself wrote in the turn a conversation is running now. */
export interface OwnerRequest {
  readonly messageId: string;
  readonly text: string;
}

/**
 * Reads the newest message a person typed or dictated into the run a thread is executing now.
 * Agents' messages, schedules and the kernel's planner asks are never the owner's request.
 */
export class DirectorChatRequest extends Context.Service<
  DirectorChatRequest,
  {
    readonly latestOwnerRequest: (threadId: ThreadId) => Effect.Effect<OwnerRequest | null>;
  }
>()("t3/mcp/DirectorChatRequest") {}

export const layer = Layer.effect(
  DirectorChatRequest,
  Effect.gen(function* () {
    const threads = yield* ThreadManagementService.ThreadManagementService;
    return DirectorChatRequest.of({
      latestOwnerRequest: (threadId) =>
        threads.getThreadRecords(threadId, ["runs", "messages"], { messageRoles: ["user"] }).pipe(
          Effect.map((records) => {
            const run = ThreadManagementService.latestActiveRun(records);
            if (run === undefined) return null;
            const newest = records.messages
              .filter(
                (message) =>
                  message.runId === run.id &&
                  message.createdBy === "user" &&
                  message.scheduledTaskId === undefined &&
                  !message.id.startsWith(DIRECTOR_PLANNER_MESSAGE_PREFIX) &&
                  message.text.trim() !== "",
              )
              .toSorted(
                (left, right) =>
                  DateTime.toEpochMillis(right.createdAt) - DateTime.toEpochMillis(left.createdAt),
              )[0];
            return newest === undefined ? null : { messageId: newest.id, text: newest.text.trim() };
          }),
          Effect.orElseSucceed(() => null),
        ),
    });
  }),
);
