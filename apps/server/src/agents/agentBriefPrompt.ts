import {
  AGENT_BRIEF_TASK_ID,
  isDirectorPlannerThread,
  isDirectorWorkerThread,
  type AgentBriefSettings,
  type OrchestrationV2ThreadShell,
  type ScheduledTask,
  type ScheduledTaskSchedule,
} from "@t3tools/contracts";
import type { HeadlineTask } from "@t3tools/shared/agentHeadline";
import { agentHeadline, headlineSnapshot } from "@t3tools/shared/agentHeadline";
import * as DateTime from "effect/DateTime";

/**
 * The fixed part of the morning brief. The server adds the facts each time it runs, so the agent
 * writes from them instead of spending usage on looking things up.
 */
export const AGENT_BRIEF_PROMPT = [
  "Write my morning brief: one line per active task, in this form:",
  '"Task: what happened. What is ready. What needs you."',
  "Put the tasks that need me first. Leave out a part with nothing to say, and leave out tasks with no news.",
  "Use only the facts below. Do not start work, run tools or send anything for this brief. No greeting and no sign-off.",
].join("\n");

export const AGENT_BRIEF_TITLE = "Morning brief";

const MAX_ITEMS_PER_SECTION = 15;
const MAX_DETAIL_CHARS = 200;
const STALE_FAILURE_MS = 7 * 86_400_000;

const millis = (value: DateTime.Utc | null | undefined) =>
  value == null ? null : DateTime.toEpochMillis(value);

/** The brief's schedule from its setting. No weekdays means every day, as for any schedule. */
export function briefSchedule(settings: AgentBriefSettings): ScheduledTaskSchedule {
  const days = settings.weekdays.length === 0 || settings.weekdays.length === 7;
  return {
    type: "fixed_time",
    timeOfDay: settings.timeOfDay,
    ...(days ? {} : { weekdays: [...new Set(settings.weekdays)].toSorted() }),
  };
}

/**
 * A thread as the headline counts it, by the same rule as the Agents tab's Tasks: conversations
 * the person started or an agent owns, not helpers, Director workers or archived threads. An
 * ordinary thread put away (settled or snoozed) counts only while it waits on a question or
 * approval, and its failure counts for a week; an agent's own thread always counts.
 */
export function headlineTaskOf(
  shell: OrchestrationV2ThreadShell,
  nowMs: number,
  agentOwned = false,
): HeadlineTask | null {
  if (
    shell.archivedAt !== null ||
    shell.deletedAt !== null ||
    shell.lineage.relationshipToParent === "subagent" ||
    isDirectorWorkerThread(shell.id) ||
    isDirectorPlannerThread(shell.id)
  )
    return null;
  const snoozedUntil = millis(shell.snoozedUntil);
  const putAway =
    !agentOwned &&
    (shell.settledOverride === "settled" || (snoozedUntil !== null && snoozedUntil > nowMs));
  const run = shell.latestRunId ?? "none";
  const failedAt = millis(shell.latestRunCompletedAt) ?? DateTime.toEpochMillis(shell.updatedAt);
  const need: HeadlineTask["need"] =
    shell.pendingRuntimeRequest !== null
      ? { kind: "needs-you", key: `${shell.id}:request:${shell.pendingRuntimeRequest.id}` }
      : putAway
        ? null
        : shell.activeRunId === null &&
            shell.interactionMode === "plan" &&
            shell.hasActionableProposedPlan
          ? { kind: "needs-you", key: `${shell.id}:plan:${run}` }
          : shell.status === "failed" && (agentOwned || nowMs - failedAt < STALE_FAILURE_MS)
            ? { kind: "failed", key: `${shell.id}:failed:${run}` }
            : null;
  return {
    id: shell.id,
    working: shell.activeRunId !== null,
    need,
    finishedRunKey:
      shell.activeRunId === null &&
      shell.latestRunId !== null &&
      shell.latestRunCompletedAt != null &&
      (shell.status === "completed" || shell.status === "idle")
        ? shell.latestRunId
        : null,
  };
}

interface HeadlineFacts {
  readonly shells: ReadonlyArray<OrchestrationV2ThreadShell>;
  /** Threads an agent owns: its primary thread and the threads it lists. */
  readonly agentThreadIds: ReadonlySet<string>;
  readonly checkIns: ReadonlyArray<{ readonly id: string }>;
  readonly uncertainRuns: ReadonlyArray<{ readonly id: string }>;
}

/** Only the shared brief gets text and schedule eligibility from `collectBriefFacts`. */
export interface BriefFacts extends HeadlineFacts {
  readonly includeSchedule: (task: ScheduledTask) => boolean;
  /** Goal check-ins waiting for the person. */
  readonly checkIns: ReadonlyArray<{
    readonly id: string;
    readonly title: string;
    readonly detail: string | null;
  }>;
  /** Director runs whose outcome is uncertain, which wait for the person before running again. */
  readonly uncertainRuns: ReadonlyArray<{ readonly id: string; readonly title: string }>;
}

export function headlineTasks(facts: HeadlineFacts, nowMs: number): ReadonlyArray<HeadlineTask> {
  const threads = facts.shells.flatMap((shell) => {
    const task = headlineTaskOf(shell, nowMs, facts.agentThreadIds.has(shell.id));
    return task === null ? [] : [task];
  });
  const waiting = (key: string): HeadlineTask => ({
    id: key,
    working: false,
    need: { kind: "needs-you", key },
    finishedRunKey: null,
  });
  return [
    ...threads,
    ...facts.checkIns.map((checkIn) => waiting(`check-in:${checkIn.id}`)),
    ...facts.uncertainRuns.map((run) => waiting(`director:${run.id}`)),
  ];
}

export interface BriefLine {
  readonly title: string;
  readonly detail: string | null;
}

export interface BriefInputs {
  readonly headline: string;
  readonly needsYou: ReadonlyArray<BriefLine>;
  readonly failed: ReadonlyArray<BriefLine>;
  readonly finished: ReadonlyArray<BriefLine>;
  readonly working: ReadonlyArray<BriefLine>;
  readonly scheduledToday: ReadonlyArray<BriefLine>;
}

const oneLine = (text: string | null | undefined): string | null => {
  const flat = text?.replace(/\s+/g, " ").trim();
  if (!flat) return null;
  return flat.length <= MAX_DETAIL_CHARS ? flat : `${flat.slice(0, MAX_DETAIL_CHARS - 3)}...`;
};

const titleOf = (shell: OrchestrationV2ThreadShell) => oneLine(shell.title) ?? "Untitled task";

const assistantExcerpt = (shell: OrchestrationV2ThreadShell) =>
  shell.latestVisibleMessage?.role === "assistant"
    ? oneLine(shell.latestVisibleMessage.text)
    : null;

const clockTime = (iso: string, timeZone: string | undefined) => {
  const at = Date.parse(iso);
  return Number.isNaN(at)
    ? null
    : new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone }).format(at);
};

/**
 * The facts a brief is written from: what needs the person, what failed, what finished since the
 * last brief (the last day for the first), what is running, and what runs later today.
 */
export function briefInputs(input: {
  readonly facts: BriefFacts;
  readonly tasks: ReadonlyArray<ScheduledTask>;
  /** When the previous brief ran; null for the first one. */
  readonly sinceMs: number | null;
  readonly nowMs: number;
  /** The end of the server's local day. */
  readonly endOfDayMs: number;
  readonly timeZone?: string | undefined;
}): BriefInputs {
  const since = input.sinceMs ?? input.nowMs - 86_400_000;
  const needsYou: BriefLine[] = [];
  const failed: BriefLine[] = [];
  const finished: Array<BriefLine & { readonly at: number }> = [];
  const working: BriefLine[] = [];
  for (const shell of input.facts.shells) {
    const task = headlineTaskOf(shell, input.nowMs, input.facts.agentThreadIds.has(shell.id));
    if (task === null) continue;
    const title = titleOf(shell);
    if (task.need?.kind === "needs-you") {
      const waiting =
        shell.pendingRuntimeRequest === null
          ? "A plan is ready for review."
          : shell.pendingRuntimeRequest.kind === "user_input"
            ? "A question is waiting."
            : "An approval is waiting.";
      needsYou.push({ title, detail: assistantExcerpt(shell) ?? waiting });
    } else if (task.need?.kind === "failed") {
      failed.push({ title, detail: oneLine(shell.lastError) ?? assistantExcerpt(shell) });
    } else if (task.working) {
      working.push({ title, detail: assistantExcerpt(shell) });
    }
    const completedAt = millis(shell.latestRunCompletedAt);
    if (task.finishedRunKey !== null && completedAt !== null && completedAt > since) {
      finished.push({ title, detail: assistantExcerpt(shell), at: completedAt });
    }
  }
  const scheduledToday = input.tasks
    .filter((task) => {
      if (!task.enabled || task.nextRunAt === null || task.id === AGENT_BRIEF_TASK_ID) return false;
      if (!input.facts.includeSchedule(task)) return false;
      const at = Date.parse(task.nextRunAt);
      return at >= input.nowMs && at <= input.endOfDayMs;
    })
    .toSorted((a, b) => (a.nextRunAt ?? "").localeCompare(b.nextRunAt ?? ""))
    .map((task) => ({
      title: oneLine(task.title) ?? "Scheduled task",
      detail: task.nextRunAt === null ? null : clockTime(task.nextRunAt, input.timeZone),
    }));
  for (const checkIn of input.facts.checkIns) {
    needsYou.push({ title: checkIn.title, detail: checkIn.detail ?? "A check-in is waiting." });
  }
  for (const run of input.facts.uncertainRuns) {
    needsYou.push({
      title: run.title,
      detail: "Its outcome is uncertain. Check it before it runs again.",
    });
  }
  const snapshot = headlineSnapshot(headlineTasks(input.facts, input.nowMs));
  return {
    headline: agentHeadline(snapshot.working, snapshot.needsYou),
    needsYou,
    failed,
    finished: finished
      .toSorted((a, b) => b.at - a.at)
      .map(({ title, detail }) => ({ title, detail })),
    working,
    scheduledToday,
  };
}

function section(label: string, lines: ReadonlyArray<BriefLine>): string {
  if (lines.length === 0) return `${label}: none.`;
  const shown = lines.slice(0, MAX_ITEMS_PER_SECTION);
  const more = lines.length - shown.length;
  return [
    `${label}:`,
    ...shown.map((line) => `- ${line.title}${line.detail ? `: ${line.detail}` : ""}`),
    ...(more > 0 ? [`- and ${more} more`] : []),
  ].join("\n");
}

/** The prompt the brief run receives: the fixed request, then today's facts. */
export function composeBriefPrompt(prompt: string, inputs: BriefInputs): string {
  return [
    prompt,
    "",
    `Right now: ${inputs.headline}.`,
    "",
    section("Needs me", inputs.needsYou),
    "",
    section("Failed", inputs.failed),
    "",
    section("Finished since the last brief", inputs.finished),
    "",
    section("In progress", inputs.working),
    "",
    section("Scheduled for later today", inputs.scheduledToday),
  ].join("\n");
}
