import {
  MIN_SCHEDULED_TASK_INTERVAL_MS,
  type AgentBriefSettings,
  type ScheduledTaskSchedule,
} from "@t3tools/contracts";

import {
  scheduleFromDraft,
  scheduleToDraft,
  type ScheduleDraft,
} from "../settings/scheduledTasksSettings.logic";

const TIME_OF_DAY = /^([01]?\d|2[0-3]):([0-5]\d)$/;

export function briefToDraft(settings: AgentBriefSettings): ScheduleDraft {
  return scheduleToDraft({
    type: "fixed_time",
    timeOfDay: settings.timeOfDay,
    ...(settings.weekdays.length > 0 ? { weekdays: settings.weekdays } : {}),
  });
}

/** The brief's time and days from the form, or null while the time is not a valid one. */
export function briefFromDraft(
  draft: ScheduleDraft,
): Pick<AgentBriefSettings, "timeOfDay" | "weekdays"> | null {
  if (!TIME_OF_DAY.test(draft.timeOfDay)) return null;
  const weekdays = [...draft.weekdays].toSorted();
  return { timeOfDay: draft.timeOfDay, weekdays: weekdays.length === 7 ? [] : weekdays };
}

/** A goal check-in schedule from the form, or null while it is not one the server accepts. */
export function checkInFromDraft(draft: ScheduleDraft): ScheduledTaskSchedule | null {
  const schedule = scheduleFromDraft(draft);
  if (schedule.type === "interval") {
    return Number.isSafeInteger(schedule.everyMs) &&
      schedule.everyMs >= MIN_SCHEDULED_TASK_INTERVAL_MS
      ? schedule
      : null;
  }
  return TIME_OF_DAY.test(schedule.timeOfDay) ? schedule : null;
}
