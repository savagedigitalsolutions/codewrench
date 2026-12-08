import type { ScheduledTask, ScheduledTaskUpsertInput } from "@t3tools/contracts";

import { isSameSchedule } from "./Schedule.ts";

export function normalizeScheduledTaskText(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

export type ScheduledTaskDedupCandidate = Pick<
  ScheduledTaskUpsertInput,
  "projectId" | "threadId" | "schedule" | "prompt"
>;

/**
 * Find an existing scheduled task that duplicates a newly created task request.
 *
 * Matches conservatively on the exact scope (project + bound thread), canonical schedule
 * equivalence, and whitespace/case-normalized prompt so distinct tasks sharing a schedule
 * or generic title are never merged. When multiple historical duplicates exist, prefers an
 * enabled task and then the oldest row so run history and remembered run threads stay intact.
 */
export function findDuplicateScheduledTask(
  existingTasks: ReadonlyArray<ScheduledTask>,
  candidate: ScheduledTaskDedupCandidate,
): ScheduledTask | null {
  const candidateThreadId = candidate.threadId ?? null;
  const candidatePrompt = normalizeScheduledTaskText(candidate.prompt);
  const matches = existingTasks.filter(
    (task) =>
      task.projectId === candidate.projectId &&
      task.threadId === candidateThreadId &&
      isSameSchedule(task.schedule, candidate.schedule) &&
      normalizeScheduledTaskText(task.prompt) === candidatePrompt,
  );
  if (matches.length === 0) return null;
  return matches.reduce((best, current) => {
    if (best.enabled !== current.enabled) {
      return current.enabled ? current : best;
    }
    return current.createdAt.localeCompare(best.createdAt) < 0 ? current : best;
  });
}
