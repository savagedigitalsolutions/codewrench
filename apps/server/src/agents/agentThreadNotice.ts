import { CommandId, MessageId, type ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";

import type * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";

/**
 * Queues a short notice in an agent's conversation, for example "the owner approved", so the agent
 * carries on without a person typing "continue". The key makes the ids deterministic: answering the
 * same card twice queues the notice once. A conversation that is gone or archived is skipped, and a
 * failure is only logged, because the answer itself is already recorded.
 */
export const queueThreadNotice = (
  threads: ThreadManagementService.ThreadManagementServiceShape,
  input: { readonly threadId: ThreadId; readonly key: string; readonly text: string },
) =>
  Effect.gen(function* () {
    const shell = yield* threads
      .getThreadShell(input.threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null || shell.archivedAt !== null) return;
    yield* threads.sendToThread({
      projectId: shell.projectId,
      commandId: CommandId.make(input.key),
      threadId: input.threadId,
      messageId: MessageId.make(`${input.key}:message`),
      text: input.text,
      attachments: [],
      mode: "queue",
      createdBy: "user",
      creationSource: "server",
    });
  }).pipe(
    Effect.catchCause((cause) =>
      Cause.hasInterrupts(cause)
        ? Effect.interrupt
        : Effect.logWarning("could not queue a notice for the agent", { key: input.key }),
    ),
  );
