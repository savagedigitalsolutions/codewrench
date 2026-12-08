import type { AgentTaskItem, DirectorBoard, DirectorItem } from "@t3tools/contracts";
import type { AgentAvatarState } from "@t3tools/shared/agentCharacter";

/** Board holds that mean the lane is out of budget or switched off, not just waiting its turn. */
const BLOCKING_HOLDS: ReadonlySet<NonNullable<DirectorItem["holdReason"]>> = new Set([
  "lane_paused",
  "lane_budget",
  "initiative_budget",
  "initiative_paused",
  "backoff",
  "provider_limit",
]);

export interface AgentAvatarStateInput {
  /** The roster's own counts: Needs You without Not Now items, plus approvals. */
  readonly counts: ReadonlyMap<string, { readonly needs: number; readonly working: number }>;
  /** The Working section, to tell running work from work paused until a usage limit resets. */
  readonly working: ReadonlyArray<Pick<AgentTaskItem, "agentId" | "pausedForLimit">>;
  readonly board: Pick<DirectorBoard, "items" | "hold" | "paused"> | null;
  readonly directorAgentId: string | null;
  /** A Director voice call is connected on this device. */
  readonly directorCallLive: boolean;
}

/**
 * What each agent's avatar shows, from what the roster already reads. One state per agent, in
 * order of what matters most to the owner: on a call, needs you, working, thinking (planning
 * or checking work), blocked (out of quota or budget), else idle. Agents with nothing going on
 * are left out; callers default to idle.
 */
export function deriveAgentAvatarStates(
  input: AgentAvatarStateInput,
): Map<string, AgentAvatarState> {
  const flags = new Map<
    string,
    { needs: boolean; working: boolean; thinking: boolean; blocked: boolean }
  >();
  const flag = (agentId: string | null | undefined) => {
    if (!agentId) return null;
    let entry = flags.get(agentId);
    if (!entry) {
      entry = { needs: false, working: false, thinking: false, blocked: false };
      flags.set(agentId, entry);
    }
    return entry;
  };
  for (const [agentId, count] of input.counts) {
    if (count.needs > 0) flag(agentId)!.needs = true;
  }
  for (const task of input.working) {
    const entry = flag(task.agentId);
    if (!entry) continue;
    if (task.pausedForLimit) entry.blocked = true;
    else entry.working = true;
  }
  const boardHeld = input.board?.paused === true || input.board?.hold === "daily_budget";
  for (const item of input.board?.items ?? []) {
    if (item.state === "queued" && !item.laneAgentId) {
      // Nobody owns it yet: the Director is planning who should.
      const director = flag(input.directorAgentId);
      if (director) director.thinking = true;
      continue;
    }
    const entry = flag(item.laneAgentId);
    if (!entry) continue;
    if (item.state === "running") entry.working = true;
    else if (item.state === "verifying") entry.thinking = true;
    else if (item.state === "needs_owner") entry.needs = true;
    else if (
      item.state === "queued" &&
      (boardHeld || (item.holdReason !== null && BLOCKING_HOLDS.has(item.holdReason)))
    )
      entry.blocked = true;
  }
  const states = new Map<string, AgentAvatarState>();
  for (const [agentId, entry] of flags) {
    const state: AgentAvatarState = entry.needs
      ? "needsYou"
      : entry.working
        ? "working"
        : entry.thinking
          ? "thinking"
          : entry.blocked
            ? "blocked"
            : "idle";
    if (state !== "idle") states.set(agentId, state);
  }
  if (input.directorCallLive && input.directorAgentId)
    states.set(input.directorAgentId, "speaking");
  return states;
}
