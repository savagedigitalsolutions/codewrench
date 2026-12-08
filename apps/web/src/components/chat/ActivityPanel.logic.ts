import { turnItemIsRoutineCoordination } from "@t3tools/client-runtime/state/turn-item-presentation";
import {
  resolveMessagePresentation,
  type MessagePresentationContext,
} from "@t3tools/client-runtime/user-message";
import {
  workEntrySignalsSevereFailure,
  type ArrivalNotice,
  type TimelineEntry,
} from "../../session-logic";

/** A delegated task by task (node) id, so an arrival names who reported back and what it found. */
export interface ActivityTask {
  readonly title: string | null;
  /** The helper's own result, not the wake-up note that announced it. */
  readonly result: string | null;
}
export type ActivityTasks = ReadonlyMap<string, ActivityTask>;

/** Delegated completions by message id, built once per partition. */
function delegatedTaskIdsByMessage(
  context: MessagePresentationContext,
): ReadonlyMap<string, ReadonlyArray<string>> {
  const byMessage = new Map<string, ReadonlyArray<string>>();
  for (const message of context.messages ?? []) {
    const delegated = message.delegatedCompletion as
      | { readonly taskIds?: ReadonlyArray<string> }
      | undefined;
    if (delegated !== undefined && message.id !== undefined) {
      byMessage.set(message.id, delegated.taskIds ?? []);
    }
  }
  return byMessage;
}

function arrivalNoticeLabel(taskIds: ReadonlyArray<string>, tasks: ActivityTasks): string {
  if (taskIds.length > 1) return `${taskIds.length} agents reported back`;
  const title = taskIds[0] === undefined ? undefined : tasks.get(taskIds[0])?.title;
  return `${title ?? "An agent"} reported back`;
}

function arrivalReports(
  taskIds: ReadonlyArray<string>,
  tasks: ActivityTasks,
): ArrivalNotice["reports"] {
  return taskIds.flatMap((taskId) => {
    const task = tasks.get(taskId);
    const text = task?.result?.trim();
    return text ? [{ taskId, title: task?.title ?? null, text }] : [];
  });
}

/** Partition before row grouping, timestamps, and run folds are assembled. */
export function partitionActivityTimeline(
  entries: ReadonlyArray<TimelineEntry>,
  context: MessagePresentationContext,
  tasks: ActivityTasks = new Map(),
) {
  const conversation: TimelineEntry[] = [];
  const delegatedTaskIds = delegatedTaskIdsByMessage(context);
  const activity: TimelineEntry[] = [];
  for (const entry of entries) {
    if (entry.kind === "message") {
      const item = entry.projectedItem?.item;
      const presentation = resolveMessagePresentation(
        {
          ...entry.message,
          ...(item &&
          (item.type === "user_message" || item.type === "assistant_message") &&
          item.presentation !== undefined
            ? { presentation: item.presentation }
            : {}),
        },
        context,
      );
      // A helper's report is agent-to-agent traffic, but its arrival is news: the
      // conversation keeps a one-line notice that opens the report in place. Activity shows the
      // same line, never the wake-up note as if the user had written it.
      const taskIds =
        presentation === "activity" ? delegatedTaskIds.get(entry.message.id) : undefined;
      const notice =
        taskIds === undefined
          ? entry
          : {
              ...entry,
              arrivalNotice: {
                label: arrivalNoticeLabel(taskIds, tasks),
                reports: arrivalReports(taskIds, tasks),
              },
            };
      (presentation === "activity" ? activity : conversation).push(notice);
      if (taskIds !== undefined) conversation.push(notice);
    } else if (entry.kind === "work") {
      activity.push(entry);
      if (
        entry.entry.itemType === "approval_request" ||
        entry.entry.itemType === "user_input_request" ||
        (entry.entry.itemType === "notification" &&
          (!entry.entry.projectedItem ||
            !turnItemIsRoutineCoordination(entry.entry.projectedItem.item, context))) ||
        entry.entry.itemType === "proposed_plan" ||
        workEntrySignalsSevereFailure(entry.entry)
      )
        conversation.push(entry);
    } else if (entry.kind === "event") {
      activity.push(entry);
      if (!turnItemIsRoutineCoordination(entry.projectedItem.item, context))
        conversation.push(entry);
    } else {
      conversation.push(entry);
    }
  }
  return { conversation, activity };
}
