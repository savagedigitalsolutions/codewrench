import {
  isDirectorPlannerThread,
  ThreadId,
  type OrchestrationV2ThreadShell,
  type AgentCheckIn,
  type AgentTaskItem,
  type DirectorBoard,
  type DirectorItem,
} from "@t3tools/contracts";
import { boardHoldLabel, holdLabel } from "@t3tools/shared/director2Board";
import { directorStatus } from "@t3tools/shared/directorStatus";
import { whenInWords } from "../schedules.logic";

type Task = Pick<
  AgentTaskItem,
  "key" | "agentId" | "threadId" | "title" | "schedule" | "pausedForLimit" | "source"
>;

export interface TeamSignals {
  threads: ReadonlyMap<
    ThreadId,
    Pick<
      OrchestrationV2ThreadShell,
      "activityRunStatus" | "activityRunHoldReason" | "status" | "archivedAt" | "deletedAt"
    >
  >;
  tasks: { working: readonly Task[]; scheduled: readonly Task[] } | null;
  counts: ReadonlyMap<string, { needs: number }>;
  checkIns: readonly Pick<AgentCheckIn, "agentId" | "createdAt">[] | null;
  connected: boolean;
  directorCallLive: boolean;
}

function byAgent<T>(rows: readonly T[], owner: (row: T) => string | null) {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const id = owner(row);
    if (!id) continue;
    const group = groups.get(id);
    if (group) group.push(row);
    else groups.set(id, [row]);
  }
  return groups;
}

function scheduleOf(rows: readonly Task[], now: Date) {
  const active = rows.filter((row) => row.schedule?.state !== "paused");
  const paused = rows.length > 0 && !active.length;
  const upcoming = active
    .flatMap(({ schedule }) => {
      const at = schedule?.nextRunAt;
      if (!at || !Number.isFinite(Date.parse(at))) return [];
      // A running schedule can still carry the timestamp that started this run.
      if (schedule.state === "running" && Date.parse(at) <= now.getTime()) return [];
      return [at];
    })
    .sort((a, b) => Date.parse(a) - Date.parse(b))[0];
  const late = !!upcoming && Date.parse(upcoming) < now.getTime();
  const when = upcoming ? whenInWords(upcoming, now) : null;
  let wake = when ?? "Unknown";
  if (!rows.length) wake = "On Demand";
  else if (paused) wake = "Paused";
  else if (late && when) wake = `Due ${when}`;
  return { paused, late, wake };
}

function queueStatus(item: DirectorItem, board: DirectorBoard) {
  const hold = item.holdReason;
  if (
    board.paused ||
    board.hold === "paused" ||
    hold === "lane_paused" ||
    hold === "initiative_paused"
  )
    return "Paused";
  if (
    board.hold === "host_memory" ||
    board.hold === "daily_budget" ||
    hold === "waiting_for_slot" ||
    hold === "waiting_for_lane" ||
    hold === "provider_limit" ||
    hold === "lane_budget" ||
    hold === "initiative_budget"
  )
    return "Capacity Blocked";
  return "Queued";
}

/** Index once per roster update. A missing report in the shared recent page says nothing about health. */
export function teamActivity(board: DirectorBoard | null, signals: TeamSignals, nowMs: number) {
  const { threads, tasks, counts, checkIns, connected, directorCallLive } = signals;
  const now = new Date(nowMs);
  const items = board?.items ?? [];
  const lanes = new Map(board?.lanes.map((lane) => [lane.agentId, lane]));
  const owned = new Set<string>(items.flatMap((item) => (item.threadId ? [item.threadId] : [])));
  const work = byAgent(directorStatus({ items }, nowMs, nowMs).working, (row) => row.agentId);
  const pending = byAgent(
    items.filter((item) => item.state === "needs_owner" || item.state === "queued"),
    (item) => item.laneAgentId,
  );
  const working = byAgent(tasks?.working ?? [], (task) => task.agentId);
  const scheduled = byAgent(tasks?.scheduled ?? [], (task) => task.agentId);
  const reports = byAgent(checkIns ?? [], (report) => report.agentId);
  return (
    id: string,
    director: boolean,
    threadIds: readonly string[] = [],
    primaryThreadId: string | null = null,
  ) => {
    const jobs = work.get(id) ?? [];
    const other = working.get(id) ?? [];
    const schedules = scheduled.get(id) ?? [];
    const active = jobs.map(({ item, age, overdue }) => ({
      key: `job:${item.id}`,
      title: [
        item.title,
        item.state === "verifying" ? "Checking" : null,
        age,
        overdue ? "Overdue" : null,
      ]
        .filter(Boolean)
        .join(" · "),
    }));
    const seen = new Set<string>();
    const holds = new Set<string>();
    const queuedThreads: string[] = [];
    function waitingForStart(threadId: string, title: string) {
      const shell = threads.get(ThreadId.make(threadId));
      if (!shell || shell.archivedAt || shell.deletedAt) return false;
      const state = shell.activityRunStatus ?? shell.status;
      if (state === "starting" && shell.activityRunHoldReason) {
        holds.add(`${title} · ${shell.activityRunHoldReason}`);
        return true;
      }
      if (state === "queued") {
        queuedThreads.push(title);
        return true;
      }
      return false;
    }
    if (director) {
      const ids = new Set(threadIds.filter(isDirectorPlannerThread));
      if (primaryThreadId && isDirectorPlannerThread(primaryThreadId)) ids.add(primaryThreadId);
      for (const threadId of ids) {
        const title = threadId === primaryThreadId ? "Director Conversation" : "Director Planning";
        const shell = threads.get(ThreadId.make(threadId));
        if (!shell || shell.archivedAt || shell.deletedAt) continue;
        seen.add(threadId);
        const state = shell.activityRunStatus ?? shell.status;
        if (waitingForStart(threadId, title)) continue;
        if (
          state === "starting" ||
          state === "running" ||
          state === "preparing" ||
          state === "waiting"
        )
          active.push({ key: threadId, title });
      }
      if (directorCallLive) active.push({ key: "call", title: "Voice Call" });
    }
    for (const task of other) {
      if (task.source !== "helper" && task.threadId) {
        if (owned.has(task.threadId) || seen.has(task.threadId)) continue;
        seen.add(task.threadId);
        if (waitingForStart(task.threadId, task.title)) continue;
      }
      if (!task.pausedForLimit) active.push({ key: task.key, title: task.title });
    }
    for (const task of schedules) {
      if (
        task.schedule?.state !== "running" ||
        (task.threadId &&
          (owned.has(task.threadId) ||
            seen.has(task.threadId) ||
            waitingForStart(task.threadId, task.title)))
      )
        continue;
      active.push({ key: task.key, title: task.title });
    }
    const waiting = pending.get(id) ?? [];
    const ask = waiting.find((item) => item.state === "needs_owner");
    const queue = waiting.filter((item) => item.state === "queued");
    const queued = queue.find((item) => board && queueStatus(item, board) !== "Queued") ?? queue[0];
    const needs = counts.get(id)?.needs ?? 0;
    const limit = other.find((task) => task.pausedForLimit);
    const lanePaused = lanes.get(id)?.paused;
    const { paused, late, wake } = scheduleOf(schedules, now);
    const last = (reports.get(id) ?? [])
      .map((row) => row.createdAt)
      .filter((at) => Number.isFinite(Date.parse(at)))
      .sort((a, b) => Date.parse(b) - Date.parse(a))[0];
    const lastCheckIn =
      !connected || !checkIns ? "Unavailable" : last ? whenInWords(last, now) : "None Recent";
    function statusOf() {
      if (!connected) return "Offline";
      if (jobs.some((job) => job.overdue)) return "Overdue";
      if (active.length) return "Working";
      if (lanePaused) return "Paused";
      if (limit || holds.size) return "Capacity Blocked";
      if (ask || needs) return "Needs You";
      if (queued && board) return queueStatus(queued, board);
      if (queuedThreads.length) return "Queued";
      if (paused) return "Paused";
      if (late) return "Wake Overdue";
      if (!board || !tasks) return "Status Unavailable";
      return "Idle";
    }
    const reason = queued && board ? (boardHoldLabel(board) ?? holdLabel(queued.holdReason)) : null;
    const notes = [
      ...holds,
      queuedThreads.length ? `Queued · ${queuedThreads.join(", ")}` : null,
      lanePaused ? "New Director work paused" : null,
      limit ? `Usage limit · ${limit.title}` : null,
      ask ? `Needs You · ${ask.title}` : null,
      needs ? `${needs} awaiting your input` : null,
      queued ? [reason ?? "Queued", queued.title].join(" · ") : null,
    ].filter(Boolean);
    return {
      status: statusOf(),
      active: connected ? active : [],
      notes: connected ? notes : [],
      wake: connected && tasks ? wake : "Unavailable",
      lastCheckIn,
    };
  };
}
export type TeamActivity = ReturnType<ReturnType<typeof teamActivity>>;
