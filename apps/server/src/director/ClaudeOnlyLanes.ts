/**
 * Lanes whose work runs only on approved private accounts (on-prem local Qwen4 or the Claude
 * subscriptions), whatever the job kind, whoever chose the model, on the first run and on every
 * retry. Nothing here may fall back to an external third-party cloud account.
 *
 * Finance and Admin, approved by Owner on 2026-11-18 and updated 2026-12-05
 * (`org/charters/finance-admin.md`): runs strictly on-prem on local dual-Arc Qwen4 (`local`) or
 * the Claude accounts if active, with zero third-party cloud egress.
 *
 * To give another lane the same rule, add its agent id here with the rule it follows.
 */
const CLAUDE_ONLY_LANES: Readonly<Record<string, { readonly name: string }>> = {
  "org:finance-admin": { name: "Finance and Admin" },
};

/** Allowed private accounts (on-prem local + Claude subscriptions). Work in a lane above runs here and nowhere else. */
export const CLAUDE_ACCOUNTS: ReadonlyArray<string> = ["local", "claudeAgent", "claude-2"];

export const isClaudeOnlyLane = (laneAgentId: string | null | undefined): boolean =>
  laneAgentId != null && Object.hasOwn(CLAUDE_ONLY_LANES, laneAgentId);

export const isClaudeAccount = (instanceId: string): boolean =>
  CLAUDE_ACCOUNTS.includes(instanceId);

const laneName = (laneAgentId: string) => CLAUDE_ONLY_LANES[laneAgentId]?.name ?? laneAgentId;

/** The rule in plain words, for refusals, hold reasons and the reason shown on a card. */
export const claudeOnlyRule = (laneAgentId: string) =>
  `${laneName(laneAgentId)} work runs only on on-prem Local (local) or the Claude accounts (Claude 1 or Claude 2), never on another cloud account (the owner's rule of 2026-11-18, updated 2026-12-05).`;

/** Why item_create or item_update turned down a model set on another account. */
export const claudeOnlyRefusal = (laneAgentId: string, instanceId: string) =>
  `${instanceId} is not an allowed private account for ${laneName(laneAgentId)}. ${claudeOnlyRule(laneAgentId)} Leave the model unset, or set a model on local, claudeAgent, or claude-2.`;

/** The hold reason of an item that waits because no allowed private account has room. */
export const claudeOnlyHold = (laneAgentId: string, nextAttemptAt: string) =>
  `No allowed private account (local, Claude 1, or Claude 2) has room or is available. ${claudeOnlyRule(laneAgentId)} So this item waits in the queue and does not run elsewhere; it is tried again at ${nextAttemptAt}, or sooner when an allowed account has room.`;
