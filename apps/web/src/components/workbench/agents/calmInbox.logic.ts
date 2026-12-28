import { calmInbox as buildInbox } from "@t3tools/shared/calmInbox";

// Use the same canonical keys for counts, rows and navigation. Two jobs can ask identical questions.
export function calmInbox(input: Parameters<typeof buildInbox>[0]) {
  const inbox = buildInbox(input);
  const seen = new Set<string>();
  const decisions = inbox.decisions.filter(({ key }) => {
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (decisions.length === inbox.decisions.length) return inbox;
  const unique = new Set(decisions);
  return {
    ...inbox,
    decisions,
    groups: inbox.groups
      .map((group) => ({
        ...group,
        decisions: group.decisions.filter((entry) => unique.has(entry)),
      }))
      .filter((group) => group.decisions.length > 0),
  };
}

export {
  calmText,
  decisionAge,
  titleCaseLabel,
  type CalmInbox,
  type OtherDecisionSource,
} from "@t3tools/shared/calmInbox";
