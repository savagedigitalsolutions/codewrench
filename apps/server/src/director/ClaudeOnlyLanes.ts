/** Private lanes stay on premises even for old pins, retries and legacy model guides.
 * Keep the original export names for callers that enforce this rule at other boundaries.
 */
const CLAUDE_ONLY_LANES: Readonly<Record<string, { readonly name: string }>> = {
  "org:finance-admin": { name: "Finance and Admin" },
};

export const privateLaneIds = Object.keys(CLAUDE_ONLY_LANES);

export const CLAUDE_ACCOUNTS: ReadonlyArray<string> = ["local"];

export const isClaudeOnlyLane = (laneAgentId: string | null | undefined): boolean =>
  laneAgentId != null && Object.hasOwn(CLAUDE_ONLY_LANES, laneAgentId);

export const isClaudeAccount = (instanceId: string): boolean =>
  CLAUDE_ACCOUNTS.includes(instanceId);

const laneName = (laneAgentId: string) => CLAUDE_ONLY_LANES[laneAgentId]?.name ?? laneAgentId;

/** The rule in plain words, for refusals, hold reasons and the reason shown on a card. */
export const claudeOnlyRule = (laneAgentId: string) =>
  `${laneName(laneAgentId)} work runs only on the on-premises local account.`;

export const claudeOnlyRefusal = (laneAgentId: string, instanceId: string) =>
  `${instanceId} is not an allowed private account for ${laneName(laneAgentId)}. ${claudeOnlyRule(laneAgentId)} Leave the model unset or choose a model on local.`;

export const claudeOnlyHold = (laneAgentId: string, nextAttemptAt: string) =>
  `The local account is unavailable or out of capacity. ${claudeOnlyRule(laneAgentId)} This item stays in the queue and does not run elsewhere. It will retry at ${nextAttemptAt} or sooner if local has room.`;
