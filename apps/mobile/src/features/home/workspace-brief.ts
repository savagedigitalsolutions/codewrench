import type { TaskRow, TaskRows } from "../tasks/tasks.logic";

export type WorkspaceTab = "Home" | "Conversations" | "Team" | "Activity";

export function briefingPeriod(now: number, name?: string | null) {
  const date = new Date(now);
  const hour = date.getHours();
  const period = hour < 12 ? "Morning" : hour < 17 ? "Afternoon" : "Evening";
  const first = name?.trim().split(/\s+/)[0];
  return {
    greeting: "Good " + period + (first ? ", " + first : ""),
    label: period === "Evening" ? "Daily Debrief" : period + " Briefing",
    prompt:
      period === "Evening"
        ? "Give me a short end-of-day debrief. Separate completed work from unverified reports. Cover decisions, blockers and tomorrow’s priorities by company. Read only."
        : "Give me a two-minute briefing by company. Start with decisions that need me, then blockers, verified progress and today's priorities. Read only.",
    start: date.setHours(0, 0, 0, 0),
  };
}

export function briefingGroups(rows: TaskRows, now: number) {
  const { start } = briefingPeriod(now);
  const completed = rows.completed.filter(({ item }) => {
    const time = Date.parse(item.completion?.completedAt ?? "");
    return time >= start && time <= now;
  });
  return [
    { label: "Needs You", rows: rows["needs-you"] },
    { label: "Ready for Review", rows: rows.ready },
    { label: "In Progress", rows: rows.working.filter(({ item }) => !item.pausedForLimit) },
    { label: "Waiting for Capacity", rows: rows.working.filter(({ item }) => item.pausedForLimit) },
    { label: "Completed Today", rows: completed },
    { label: "Scheduled", rows: rows.scheduled },
  ];
}

export function activityMatches({ item, environmentLabel }: TaskRow, query: string) {
  const needle = query.trim().toLowerCase();
  return [item.title, item.ownerLabel, item.agentId, environmentLabel].some((value) =>
    value?.toLowerCase().includes(needle),
  );
}
