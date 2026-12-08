import type { DirectorItem, DirectorCommand } from "@t3tools/contracts";

import {
  groupByDepartment,
  itemModelLine,
  itemRunStatus,
  type AnswerChoice,
  type DepartmentGroup,
  type OrgProfile,
} from "@t3tools/shared/director2Board";

import type { AgentView } from "../workbenchStore";

// The board logic itself is shared with the phone app; only the web tab's view routing lives here.
export * from "@t3tools/shared/director2Board";

export function answerCommand(
  itemId: DirectorItem["id"],
  choice: Pick<AnswerChoice, "decision" | "note">,
): DirectorCommand {
  return {
    _tag: "item.answer",
    itemId,
    decision: choice.decision,
    ...(choice.note ? { note: choice.note } : {}),
  };
}

/** The views only the Director 2.0 layout has; Computers is a page in both layouts. */
const DIRECTOR2_VIEWS = ["today", "sessions", "work", "team"] as const;

/** Pages under Manage that stay their own page in both layouts. */
const MANAGE_VIEWS = new Set<AgentView>([
  "schedules",
  "campaigns",
  "accounts",
  "updates",
  "make",
  "computers",
  "first-run",
  "switches",
]);

/**
 * The view to show for a remembered one. With Director 2.0 on, Tasks, the team board and check-ins
 * are all Work, and an agent's details live under Team. With it off, the new views fall back to
 * Tasks so a device that saw the new tab still opens on something real.
 */
export function resolveAgentView(view: AgentView, director2: boolean): AgentView {
  if (view === "director" || view === "choose-main") return "first-run";
  if (view === "conversation" || MANAGE_VIEWS.has(view)) return view;
  if (director2) {
    if (view === "tasks" || view === "board" || view === "checkins") return "work";
    if (view === "details") return "team";
    return view;
  }
  return (DIRECTOR2_VIEWS as ReadonlyArray<string>).includes(view) ? "tasks" : view;
}

/**
 * The Agents tab reads the Director from the environment picked in the tab, so the board and the
 * view cannot disagree. What can happen is that the picked environment has no Director while
 * another connected one does. Returns that other environment and the picked one's name, or null
 * when the picked environment runs the Director or no connected one does.
 */
export function directorElsewhere(input: {
  readonly currentId: string | null;
  readonly environments: ReadonlyArray<{
    readonly id: string;
    readonly label: string;
    readonly connected: boolean;
    readonly directorOn: boolean;
  }>;
}): { readonly id: string; readonly label: string; readonly currentLabel: string } | null {
  const current = input.environments.find((environment) => environment.id === input.currentId);
  if (current === undefined || current.directorOn) return null;
  const other = input.environments.find(
    (environment) =>
      environment.id !== current.id && environment.connected && environment.directorOn,
  );
  return other === undefined
    ? null
    : { id: other.id, label: other.label, currentLabel: current.label };
}

/** The companies the organisation file names, in name order, for the Team view's filter. */
export function companiesOf(profiles: ReadonlyArray<OrgProfile>): ReadonlyArray<string> {
  return [
    ...new Set(profiles.flatMap((profile) => (profile.org ? [profile.org.company] : []))),
  ].toSorted((a, b) => a.localeCompare(b));
}

export interface OrgChartCompany<T> {
  readonly company: string;
  readonly departments: ReadonlyArray<DepartmentGroup<T>>;
}

export interface OrgChart<T> {
  /** At the top, outside any company, even when the file places it in one. */
  readonly director: T | null;
  readonly companies: ReadonlyArray<OrgChartCompany<T>>;
  /** Agents the organisation file does not place, shown under the chart. */
  readonly unplaced: ReadonlyArray<T>;
}

/**
 * The Team view as an org chart: the Director at the top, then each company with its departments
 * and their owners, in the order `groupByDepartment` gives. A chosen company keeps only its own.
 */
export function orgChart<T extends { readonly profile: OrgProfile }>(
  agents: ReadonlyArray<T>,
  company: string | null,
  directorId: string | null,
): OrgChart<T> {
  const director = agents.find((agent) => agent.profile.id === directorId) ?? null;
  const rest = agents.filter((agent) => agent !== director);
  const companies = new Map<string, DepartmentGroup<T>[]>();
  const unplaced: T[] = [];
  for (const group of groupByDepartment(rest, company)) {
    if (group.company === null) {
      unplaced.push(...group.members);
      continue;
    }
    const departments = companies.get(group.company) ?? [];
    departments.push(group);
    companies.set(group.company, departments);
  }
  return {
    director,
    companies: [...companies].map(([name, departments]) => ({ company: name, departments })),
    unplaced,
  };
}

export interface AgentNow {
  readonly title: string;
  /** "Opus 5.5 on Claude 2: Building", else the agent's own model; null when neither is known. */
  readonly model: string | null;
  /** The live step, time on it and cost, from `itemRunStatus`. */
  readonly step: string;
  readonly item: DirectorItem;
}

const NOW_ORDER: Readonly<Partial<Record<DirectorItem["state"], number>>> = {
  running: 0,
  verifying: 1,
  needs_owner: 2,
  queued: 3,
};

/**
 * What an agent is doing now on the Director's list: its running or checking item first, then a
 * question waiting on the owner, then what is next. Null when it has nothing open.
 */
export function agentNow(
  items: ReadonlyArray<DirectorItem>,
  agentId: string,
  ownModel: string | null,
  nowMs: number,
): AgentNow | null {
  const item = items
    .filter((entry) => entry.laneAgentId === agentId && NOW_ORDER[entry.state] !== undefined)
    .toSorted(
      (a, b) =>
        NOW_ORDER[a.state]! - NOW_ORDER[b.state]! ||
        (a.startedAt ?? a.updatedAt).localeCompare(b.startedAt ?? b.updatedAt),
    )[0];
  if (!item) return null;
  return {
    title: item.title,
    model: itemModelLine(item)?.text ?? ownModel,
    step: itemRunStatus(item, nowMs),
    item,
  };
}
