import type {
  ProviderInstanceId,
  RoutingCapabilityProfile,
  RoutingCapabilityProfiles,
  RoutingTaskClass,
} from "@t3tools/contracts";

type Selection = { readonly instanceId: ProviderInstanceId; readonly model: string };
type Candidate = Selection & {
  /** All account/auth/quota/budget/paid-use/model-availability gates stay authoritative. */
  readonly blockedReasons: readonly string[];
  /** Explicit user ladder only. Lower ranks are preferred; omit for inferred ladders. */
  readonly userLadderRank?: number;
};
type Outcome = {
  readonly taskId: string;
  readonly turnId: string;
  readonly kind: "quality-failure" | "success" | "infra" | "cancel" | "auth" | "approval";
  /** A test failure, review finding, or explicit user correction; never a generic error. */
  readonly evidence?: string;
};
export interface QualityPolicyInput {
  readonly current: Selection;
  readonly legacy: Selection;
  readonly candidates: readonly Candidate[];
  readonly profiles: RoutingCapabilityProfiles;
  readonly requirements: {
    readonly taskClass: RoutingTaskClass;
    readonly minimumQuality: 1 | 2 | 3;
    readonly tools: readonly string[];
    readonly attachments: readonly string[];
    readonly contextTokens: number;
    readonly effort: string;
  };
  readonly now: number;
  readonly pinned: boolean;
  readonly newThread: boolean;
  readonly atTurnBoundary: boolean;
  readonly taskId: string;
  readonly taskChange?: { readonly harder: boolean; readonly evidence: string };
  /** Chronological completed-turn outcomes for this task, including non-quality outcomes. */
  readonly outcomes: readonly Outcome[];
  /** Caller persists this per task; the pure evaluator never consumes a budget itself. */
  readonly escalationsForTask: number;
}

const MAX_EVIDENCE_AGE_MS = 30 * 24 * 60 * 60_000;

const same = (a: Selection, b: Selection) => a.instanceId === b.instanceId && a.model === b.model;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** Offline shadow recommendation only. No dispatch, probes, clocks, or persisted mutations. */
export function evaluateQualityPolicy(input: QualityPolicyInput) {
  const requirements = input.requirements;
  const profiles = Object.values(input.profiles);
  function assess(candidate: Candidate) {
    const reasons = [...candidate.blockedReasons];
    const matches = profiles.filter((profile) => same(profile, candidate));
    const profile = matches.length === 1 ? matches[0] : undefined;
    if (!profile)
      reasons.push(
        matches.length ? "capability_evidence_ambiguous" : "capability_evidence_missing",
      );
    if (profile) {
      const verified = Date.parse(profile.verifiedAt);
      const expires = profile.expiresAt === undefined ? undefined : Date.parse(profile.expiresAt);
      if (
        !Number.isFinite(input.now) ||
        !Number.isFinite(verified) ||
        verified > input.now ||
        input.now - verified >= MAX_EVIDENCE_AGE_MS ||
        (expires !== undefined &&
          (!Number.isFinite(expires) || expires <= input.now || expires <= verified)) ||
        !profile.provenance.reference.trim()
      )
        reasons.push("capability_evidence_invalid");
      if ((profile.taskClasses[requirements.taskClass] ?? 0) < requirements.minimumQuality)
        reasons.push("task_quality_unverified");
      for (const tool of [...new Set(requirements.tools)].sort(compare))
        if (!profile.tools.includes(tool)) reasons.push(`tool_unverified:${tool}`);
      for (const attachment of [...new Set(requirements.attachments)].sort(compare))
        if (!profile.attachments.includes(attachment))
          reasons.push(`attachment_unverified:${attachment}`);
      if (
        !Number.isFinite(requirements.contextTokens) ||
        requirements.contextTokens < 0 ||
        !Number.isFinite(profile.contextTokens) ||
        profile.contextTokens < requirements.contextTokens
      )
        reasons.push("context_unverified");
      if (!profile.efforts.includes(requirements.effort)) reasons.push("effort_unverified");
    }
    return {
      candidate,
      profile,
      reasons: [...new Set(reasons)].sort(compare),
      eligible: reasons.length === 0,
    };
  }
  const assessed = input.candidates
    .map(assess)
    .sort(
      (a, b) =>
        compare(a.candidate.instanceId, b.candidate.instanceId) ||
        compare(a.candidate.model, b.candidate.model),
    );
  const candidates = assessed.map(({ candidate, eligible, reasons }) => ({
    instanceId: candidate.instanceId,
    model: candidate.model,
    eligible,
    reasons,
  }));
  const result = (selection: Selection, reason: string) => ({
    candidates,
    // changed describes disagreement with legacy, not an actual model transition.
    shadow: {
      instanceId: selection.instanceId,
      model: selection.model,
      reason,
      changed: !same(selection, input.legacy),
    },
  });
  if (input.pinned) return result(input.current, "pinned");
  if (!input.atTurnBoundary) return result(input.current, "turn_in_progress");

  function quality(profile: RoutingCapabilityProfile | undefined) {
    return profile?.taskClasses[requirements.taskClass] ?? 0;
  }
  const current = assessed.find(({ candidate }) => same(candidate, input.current));
  let eligible = assessed.filter((candidate) => candidate.eligible);
  if (!input.newThread) {
    if (input.escalationsForTask >= 1) return result(input.current, "task_escalation_limit");
    const last = input.outcomes.slice(-2);
    const repeatedFailure =
      last.length === 2 &&
      last[0]!.turnId !== last[1]!.turnId &&
      last.every(
        (outcome) =>
          outcome.taskId === input.taskId &&
          outcome.kind === "quality-failure" &&
          outcome.evidence?.trim(),
      );
    const harder = input.taskChange?.harder === true && Boolean(input.taskChange.evidence.trim());
    if (!harder && !repeatedFailure) return result(input.current, "task_stable");
    // Unknown current quality cannot establish that a replacement is an escalation.
    if (
      !current?.profile ||
      quality(current.profile) === 0 ||
      current.reasons.includes("capability_evidence_invalid")
    )
      return result(input.current, "current_quality_unverified");
    eligible = eligible.filter(
      ({ profile, candidate }) =>
        !same(candidate, input.current) && quality(profile) > quality(current.profile),
    );
  }
  eligible.sort((a, b) => {
    const rankA = a.candidate.userLadderRank ?? Number.MAX_SAFE_INTEGER;
    const rankB = b.candidate.userLadderRank ?? Number.MAX_SAFE_INTEGER;
    return (
      rankA - rankB ||
      quality(b.profile) - quality(a.profile) ||
      Number(same(b.candidate, input.current)) - Number(same(a.candidate, input.current)) ||
      compare(a.candidate.instanceId, b.candidate.instanceId) ||
      compare(a.candidate.model, b.candidate.model)
    );
  });
  const selected = eligible[0];
  if (!selected) return result(input.current, "no_evidenced_candidate");
  return result(selected.candidate, input.newThread ? "quality_evidence" : "quality_escalation");
}
