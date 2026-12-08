import type { RoutingDecision } from "@t3tools/contracts";

const explanations: Record<string, string> = {
  capability_evidence_missing: "No verified capability profile",
  capability_evidence_ambiguous: "Conflicting capability profiles",
  capability_evidence_invalid: "Capability evidence needs refreshing",
  capability_evidence_stale: "Capability evidence has expired",
  task_quality_unverified: "Not verified for this task's difficulty",
  context_unverified: "Enough context capacity has not been verified",
  effort_unverified: "The requested reasoning setting has not been verified",
  account_disabled: "Account excluded in your settings",
  provider_unavailable: "Provider unavailable",
  model_unchecked: "Tool compatibility has not been verified",
  model_held_back: "Held back after task-quality problems",
  paid_use_disabled: "Paid models disabled",
  paid_route_not_authorized: "Your paid-use policy does not allow this route",
  paid_budget: "Price unavailable or daily budget insufficient",
  pinned: "Keeping your explicit model choice",
  task_stable: "Keeping the model for this task",
  task_escalation_limit: "This task has already used its escalation",
  current_quality_unverified: "Cannot establish that another model is stronger for this task",
  no_evidenced_candidate: "No alternative has sufficient verified evidence",
  quality_evidence: "Selected using verified task capability",
  quality_escalation: "A stronger model qualifies for this task",
  turn_in_progress: "Waiting for the current turn to finish",
};
const explain = (reason: string) =>
  explanations[reason] ?? reason.replaceAll("_", " ").replace(":", ": ");

/** The actual choice and the experimental choice are deliberately shown separately. */
export function RoutingDecisionDetails({ decision }: { decision: RoutingDecision }) {
  const diagnostics = decision.diagnostics;
  if (!diagnostics) return null;
  return (
    <details data-wb-routing-details="">
      <summary>Why this choice</summary>
      <p>{decision.reason}</p>
      {decision.skillReasons?.map((reason, index) => (
        <p key={decision.skillIds?.[index] ?? index}>
          {decision.skillNames?.[index] ?? decision.skillName ?? "Skill"}: {reason}
        </p>
      ))}
      <p>
        Classification: {diagnostics.classificationSource} ·{" "}
        {Math.round(diagnostics.classificationMs)} ms
      </p>
      {diagnostics.shadow && (
        <p>
          Quality comparison only: {diagnostics.shadow.model} · {explain(diagnostics.shadow.reason)}{" "}
          This comparison did not change the model used.
        </p>
      )}
      {diagnostics.candidates.length > 0 && (
        <ul>
          {diagnostics.candidates.map((candidate) => (
            <li key={`${candidate.instanceId}:${candidate.model}`}>
              {candidate.model} ({candidate.instanceId}):{" "}
              {candidate.eligible ? "Eligible" : "Excluded"}
              {candidate.reasons.length > 0
                ? ` · ${candidate.reasons.map(explain).join("; ")}`
                : ""}
            </li>
          ))}
        </ul>
      )}
    </details>
  );
}
