import type {
  RoutingDailyDiagnostics,
  RoutingDecision,
  RoutingPreview,
  ServerSettings,
} from "@t3tools/contracts";

/** Combine both preview sources without losing newer decisions for the same thread. */
export function recentAutoPilotDecisions(
  preview: Pick<RoutingPreview, "scorecard" | "threadDecisions">,
): readonly RoutingDecision[] {
  const decisions = new Map<string, RoutingDecision>();
  for (const decision of [
    ...(preview.scorecard?.recent ?? []),
    ...(preview.threadDecisions ?? []),
  ]) {
    const key = JSON.stringify([decision.threadId, decision.commandId]);
    const held = decisions.get(key);
    if (!held || held.decidedAt < decision.decidedAt) decisions.set(key, decision);
  }
  return [...decisions.values()].sort((a, b) => b.decidedAt.localeCompare(a.decidedAt));
}

export function autoPilotThreadSkills(
  decisions: readonly RoutingDecision[],
  dismissed: ServerSettings["autoPilotDismissedSkills"],
): ReadonlyMap<string, readonly string[]> {
  const threads = new Map<string, Set<string>>();
  for (const decision of decisions) {
    const skills = threads.get(decision.threadId) ?? new Set<string>();
    for (const skill of decision.skillIds?.length
      ? decision.skillIds
      : [...(decision.skillNames ?? []), ...(decision.skillName ? [decision.skillName] : [])]) {
      skills.add(autoPilotSkillName(skill));
    }
    if (skills.size > 0) threads.set(decision.threadId, skills);
  }
  for (const [threadId, names] of Object.entries(dismissed)) {
    const skills = threads.get(threadId) ?? new Set<string>();
    for (const name of names) skills.add(autoPilotSkillName(name));
    if (skills.size > 0) threads.set(threadId, skills);
  }
  return new Map([...threads].map(([threadId, names]) => [threadId, [...names]]));
}

/** Preserve other threads when changing one automatic skill; explicit choices remain server-owned. */
export function setAutoPilotSkillEnabled(
  dismissed: ServerSettings["autoPilotDismissedSkills"],
  threadId: string,
  skill: string,
  enabled: boolean,
): ServerSettings["autoPilotDismissedSkills"] {
  const next = { ...dismissed };
  const names = new Set((dismissed[threadId] ?? []).map(autoPilotSkillName));
  skill = autoPilotSkillName(skill);
  if (enabled) names.delete(skill);
  else names.add(skill);
  next[threadId] = [...names];
  return next;
}

export function autoPilotSkillName(name: string): string {
  return name.startsWith("managed:") ? name.slice("managed:".length) : name;
}

export function autoPilotSkillLabel(
  decisions: readonly RoutingDecision[],
  threadId: string,
  id: string,
): string {
  for (const decision of decisions) {
    if (decision.threadId !== threadId) continue;
    const index = decision.skillIds?.findIndex((skill) => autoPilotSkillName(skill) === id) ?? -1;
    if (index >= 0) return decision.skillNames?.[index] ?? decision.skillName ?? id;
  }
  return id;
}

export function autoPilotDiagnosticLabel(value: string): string {
  if (!/^[a-z0-9]+(?:_[a-z0-9]+)+$/.test(value)) return value;
  const text = value.replaceAll("_", " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

export function autoPilotDailyRows(daily: RoutingDailyDiagnostics) {
  return [
    ["Decisions", daily.decisions],
    ["Applied decisions", daily.applied],
    ["Decisions suggesting a change", daily.changed],
    ["Kept account and model", daily.retained],
    ["Model changes", daily.modelChanges],
    ["Account failovers", daily.accountFailovers],
    ["Escalations", daily.escalations],
    ["Classification time (total ms)", daily.classificationMs],
    ["Classification timeouts", daily.timeouts],
    ["Without detailed diagnostics", daily.withoutDiagnostics],
  ] as const;
}
