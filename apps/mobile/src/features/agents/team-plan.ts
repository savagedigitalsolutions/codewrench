import type { MobileAgentBoardEntry } from "../../state/agent-board-entries";

export const formats = {
  "What-If Analysis":
    "Compare the proposal with the current approach. State assumptions, likely benefits, risks, reversibility and what evidence would change your recommendation. Read only. Do not execute the proposal.",
  "Team Meeting":
    "Gather independent views from each participant. Moderate a discussion and report disagreements, supporting evidence and a recommendation. Do not implement the recommendation.",
  "Project Team":
    "Create a temporary team for this objective. Assign responsibilities, dependencies and acceptance criteria. Request independent verification before closing. Release the team when complete.",
  Handoff:
    "The first participant hands off to the second. Document the current state, supporting evidence, blockers and next step. Require the recipient to acknowledge ownership before transfer.",
  "Independent Review":
    "Have the second participant independently check the first participant’s work. Require reproducible evidence and distinguish implementation, tests, deployment and verification. Report gaps without changing the work.",
  "Agent Improvement":
    "Inspect recurring mistakes and verified corrections. Propose an exact instruction or knowledge change with sources and a regression check. Wait for owner approval. Do not edit the agent.",
};
export type Format = keyof typeof formats;
export function teamPlan(
  format: Format,
  members: readonly MobileAgentBoardEntry[],
  objective: string,
) {
  const single = format === "Agent Improvement" || format === "What-If Analysis";
  const pair = format === "Handoff" || format === "Independent Review";
  const ids = new Set(members.map(({ agent }) => agent.id));
  if (
    !objective.trim() ||
    members.length < (single ? 1 : 2) ||
    (pair && members.length !== 2) ||
    (single && members.length !== 1) ||
    ids.size !== members.length ||
    members.some(({ agent }) => agent.environmentId !== members[0]?.agent.environmentId)
  )
    return null;
  const roster = members
    .map(({ agent }) =>
      [agent.agent.profile.org?.company, agent.name, "(" + agent.id + ")"]
        .filter(Boolean)
        .join(" · "),
    )
    .join("\n");
  const detail = [
    format + " — " + objective.trim().split("\n")[0],
    formats[format],
    roster,
    objective.trim(),
    "Preserve existing permissions and approval rules. Do not send external messages. If a participant is unavailable, report the blocker.",
  ].join("\n\n");
  return detail.length <= 8000 ? detail : null;
}

export function departments(entries: readonly MobileAgentBoardEntry[], query: string) {
  const groups = new Map<string, Map<string, MobileAgentBoardEntry[]>>();
  for (const entry of entries) {
    const { name, org, description } = entry.agent.agent.profile;
    const company = org?.company ?? "Other Agents";
    const department = org?.department ?? "Unassigned";
    if (
      ![name, description, company, department]
        .join(" ")
        .toLowerCase()
        .includes(query.toLowerCase().trim())
    )
      continue;
    const teams = groups.get(company) ?? new Map<string, MobileAgentBoardEntry[]>();
    const members = teams.get(department) ?? [];
    members.push(entry);
    teams.set(department, members);
    groups.set(company, teams);
  }
  return groups;
}
