import {
  CommandId,
  MessageId,
  ThreadId,
  type OrchestrationV2Command,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import {
  keepTogetherKey,
  splitChildMessageId,
  splitChildThreadId,
  type SplitTask,
} from "../routing/threadSplit.ts";
import { OrchestratorCommandRejectedError } from "./Orchestrator.ts";
import * as ThreadManagement from "./ThreadManagementService.ts";

/**
 * A first message that held several independent problems is not run in its own thread. Each
 * problem opens a thread of its own (`createSplitChildren`, a durable effect), and the original
 * thread keeps the message and a card per child. "Keep together" (`keepTogether`) undoes it.
 */

type SplitCard = Extract<OrchestrationV2TurnItem, { readonly type: "thread_created" }> & {
  readonly split: NonNullable<
    Extract<OrchestrationV2TurnItem, { readonly type: "thread_created" }>["split"]
  >;
};

const isSplitCard = (item: OrchestrationV2TurnItem): item is SplitCard =>
  item.type === "thread_created" && item.split !== undefined;

/** The message "Keep together" sends in place of the one that was split. */
export const keepTogetherMessageId = (splitMessageId: string) =>
  MessageId.make(`${keepTogetherKey(splitMessageId)}:message`);

const keepCommandId = (splitMessageId: string, step: string) =>
  CommandId.make(`${keepTogetherKey(splitMessageId)}:${step}`);

/** Opens the thread for each task. Safe to run again: every command has a derived id. */
export const createSplitChildren = Effect.fn("ThreadSplit.createSplitChildren")(function* (input: {
  readonly threads: ThreadManagement.ThreadManagementServiceShape;
  readonly threadId: ThreadId;
  readonly commandId: CommandId;
  readonly messageId: MessageId;
  readonly tasks: ReadonlyArray<SplitTask>;
}) {
  const { threads } = input;
  const parent = yield* threads.getThreadRecords(input.threadId, ["messages"], {
    messageRoles: ["user"],
  });
  const keptTogether = () =>
    threads
      .getThreadRecords(input.threadId, ["messages"], { messageRoles: ["user"] })
      .pipe(
        Effect.map((records) =>
          records.messages.some((message) => message.id === keepTogetherMessageId(input.messageId)),
        ),
      );
  if (parent.thread.archivedAt !== null || parent.thread.deletedAt !== null) return;
  for (const [index, task] of input.tasks.entries()) {
    // Someone chose "Keep together" before this ran: the message runs in the original thread.
    if (yield* keptTogether()) return;
    const threadId = ThreadId.make(splitChildThreadId(input.commandId, index));
    yield* threads.dispatch({
      type: "thread.create",
      commandId: CommandId.make(`${input.commandId}:split:${index}:create`),
      createdBy: "system",
      creationSource: "server",
      threadId,
      projectId: parent.thread.projectId,
      title: task.title,
      modelSelection: parent.thread.modelSelection,
      runtimeMode: parent.thread.runtimeMode,
      interactionMode: parent.thread.interactionMode,
      branch: parent.thread.branch,
      worktreePath: parent.thread.worktreePath,
    });
    // Not pinned: the child's first message is routed like any other new thread's.
    yield* threads.dispatch({
      type: "message.dispatch",
      commandId: CommandId.make(`${input.commandId}:split:${index}:message`),
      createdBy: "system",
      creationSource: "server",
      threadId,
      messageId: MessageId.make(splitChildMessageId(input.commandId, index)),
      text: task.prompt,
      attachments: [],
      modelSelection: parent.thread.modelSelection,
      noSplit: true,
      dispatchMode: { type: "start_immediately" },
    });
    // Closes the gap where "Keep together" archived the children before this one existed.
    if (yield* keptTogether()) yield* archiveChild(threads, input.messageId, index, threadId);
  }
});

const archiveChild = (
  threads: ThreadManagement.ThreadManagementServiceShape,
  splitMessageId: string,
  index: number,
  threadId: ThreadId,
) =>
  Effect.gen(function* () {
    const child = yield* threads.getThreadRecords(threadId, ["runs"]).pipe(Effect.option);
    if (Option.isNone(child)) return;
    // A child still working is stopped first; one that already stopped has nothing to interrupt.
    yield* threads
      .interruptThread({
        projectId: child.value.thread.projectId,
        threadId,
        commandId: keepCommandId(splitMessageId, `interrupt:${index}`),
      })
      .pipe(Effect.ignore);
    yield* threads.dispatch({
      type: "thread.archive",
      commandId: keepCommandId(splitMessageId, `archive:${index}`),
      threadId,
    });
  });

const rejected = (
  command: Extract<OrchestrationV2Command, { readonly type: "thread.split.keep-together" }>,
  reason: string,
) =>
  new OrchestratorCommandRejectedError({
    commandId: command.commandId,
    commandType: command.type,
    cause: reason,
  });

/**
 * Undoes a split: archives the threads the first message was split into and runs that message in
 * the original thread, which then behaves as if it had never been split.
 *
 * Available while no split thread has finished a turn: archiving one that has would discard
 * work. Safe to send twice (also concurrently): the message and every archive carry ids derived
 * from the split message, so a repeat replays the first answer.
 */
export const keepTogether = Effect.fn("ThreadSplit.keepTogether")(function* (
  command: Extract<OrchestrationV2Command, { readonly type: "thread.split.keep-together" }>,
) {
  const threads = yield* ThreadManagement.ThreadManagementService;
  const parent = yield* threads.getThreadRecords(command.threadId, ["turnItems", "messages"], {
    turnItemTypes: ["thread_created"],
    messageRoles: ["user"],
  });
  const cards = parent.turnItems
    .filter(isSplitCard)
    .toSorted((a, b) => a.split.index - b.split.index);
  const first = cards[0];
  if (first === undefined) {
    return yield* rejected(
      command,
      "This thread was not split, so there is nothing to keep together.",
    );
  }
  const splitMessageId = first.split.messageId;
  const original = parent.messages.find((message) => message.id === splitMessageId);
  if (original === undefined) {
    return yield* rejected(command, "The message that was split could not be found.");
  }
  const sendId = keepTogetherMessageId(splitMessageId);
  const alreadyKept = parent.messages.some((message) => message.id === sendId);
  if (!alreadyKept) {
    for (const card of cards) {
      const child = yield* threads
        .getThreadRecords(card.targetThreadId, ["runs"])
        .pipe(Effect.option);
      if (Option.isSome(child) && child.value.runs.some((run) => run.status === "completed")) {
        return yield* rejected(
          command,
          `"${card.title ?? "A split thread"}" has already finished a turn, so the split can no longer be undone. Open it instead.`,
        );
      }
    }
  }
  // The original thread runs the message first: whatever happens to the children afterwards,
  // the person's request is not lost.
  const sent = yield* threads.dispatch({
    type: "message.dispatch",
    commandId: keepCommandId(splitMessageId, "send"),
    createdBy: "user",
    creationSource: original.creationSource,
    threadId: command.threadId,
    messageId: sendId,
    text: original.text,
    attachments: [],
    noSplit: true,
    dispatchMode: { type: "start_immediately" },
  });
  for (const card of cards) {
    yield* archiveChild(threads, splitMessageId, card.split.index, card.targetThreadId);
  }
  return sent;
});
