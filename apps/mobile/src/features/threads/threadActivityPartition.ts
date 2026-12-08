import { turnItemIsRoutineCoordination } from "@t3tools/client-runtime/state/turn-item-presentation";
import {
  resolveMessagePresentation,
  type MessagePresentationContext,
} from "@t3tools/client-runtime/user-message";
import type { ThreadFeedEntry } from "../../lib/threadActivity";

/** Filter before disclosure rows, run folds, and timestamps are assembled. */
export function partitionThreadActivity(
  feed: ReadonlyArray<ThreadFeedEntry>,
  context: MessagePresentationContext,
) {
  const conversation: ThreadFeedEntry[] = [];
  const activity: ThreadFeedEntry[] = [];
  for (const entry of feed) {
    if (entry.type === "message") {
      const item = entry.message.projectedItem?.item;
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
      (presentation === "activity" ? activity : conversation).push(entry);
    } else if (entry.type === "activity-group") {
      activity.push(entry);
      const milestones = entry.activities.filter(
        (row) =>
          row.status === "failure" ||
          ([
            "approval_request",
            "user_input_request",
            "notification",
            "proposed_plan",
            "fork",
            "handoff",
            "thread_created",
            "run_interrupt_result",
          ].includes(row.projectedItem.item.type) &&
            !turnItemIsRoutineCoordination(row.projectedItem.item, context)),
      );
      if (milestones.length) conversation.push({ ...entry, activities: milestones });
    } else conversation.push(entry);
  }
  return { conversation, activity };
}
