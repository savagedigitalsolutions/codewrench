import type {
  ChatAttachment,
  OrchestrationV2AppThread,
  OrchestrationV2ContextHandoff,
  OrchestrationV2HistoricalMessage,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts";

import {
  threadPullRequestsOf,
  visibleThreadPullRequests,
} from "@t3tools/shared/threadPullRequests";

import { historicalMessage } from "./ContextHandoffBudget.ts";

/**
 * `/clear` ends a thread's provider session and starts the next message on a new one. The only
 * context that crosses over is a short handoff built here from the stored conversation, without a
 * model call. The word limit of the handoff is the whole point: a cleared thread must not read its
 * old conversation again.
 */

/** Shown in the timeline where `/clear` was issued. */
export const CLEAR_MARKER_TEXT = "Context cleared — the next message starts a fresh session";

/** Handoff size limit, in the same budget units as every other handoff (see `historyCost`). */
export const CLEAR_HANDOFF_TOKEN_CAP = 4_000;
// The budget code counts one UTF-8 byte per token, which is deliberately pessimistic; real text
// is about four bytes per token. The cap sits between the two so the handoff stays near 4,000
// tokens by either count.
const CLEAR_HANDOFF_MAX_BYTES = CLEAR_HANDOFF_TOKEN_CAP * 3;
const COVERAGE_MAX_BYTES = 2_000;
const ASSISTANT_REPLY_MAX_BYTES = 4_000;
const USER_MESSAGE_MAX_BYTES = 1_200;
const MAX_USER_MESSAGES = 5;
const MAX_PULL_REQUESTS = 5;
/** Runs read for the handoff. Older runs cannot reach it, so a long thread is never loaded whole. */
export const CLEAR_HANDOFF_SOURCE_RUNS = 8;

const COVERAGE_PREFIX = "Provider context handoff after /clear.";
const TRIM_MARKER = "[…]";
const MAINTENANCE_COMMANDS = new Set(["/clear", "/compact", "/logout"]);

/** `/clear` alone. With attachments it is ordinary text. */
export function isClearCommand(message: {
  readonly text: string;
  readonly attachments: ReadonlyArray<ChatAttachment>;
}): boolean {
  return message.attachments.length === 0 && message.text.trim().toLowerCase() === "/clear";
}

export function isClearHandoff(handoff: OrchestrationV2ContextHandoff): boolean {
  return handoff.strategy === "manual_context" && handoff.summaryText.startsWith(COVERAGE_PREFIX);
}

const encoder = new TextEncoder();
const byteLength = (text: string): number => encoder.encode(text).byteLength;

function trimToBytes(text: string, maxBytes: number, keep: "start" | "end"): string {
  const trimmed = text.trim();
  if (byteLength(trimmed) <= maxBytes) return trimmed;
  const budget = Math.max(0, maxBytes - byteLength(TRIM_MARKER) - 1);
  const characters = Array.from(trimmed);
  const kept: Array<string> = [];
  let used = 0;
  for (const character of keep === "start" ? characters : characters.toReversed()) {
    const size = byteLength(character);
    if (used + size > budget) break;
    used += size;
    kept.push(character);
  }
  return keep === "start"
    ? `${kept.join("").trimEnd()} ${TRIM_MARKER}`
    : `${TRIM_MARKER} ${kept.toReversed().join("").trimStart()}`;
}

export interface ClearHandoffWorkspace {
  readonly branch: OrchestrationV2AppThread["branch"];
  readonly worktreePath: OrchestrationV2AppThread["worktreePath"];
  readonly pullRequestUrls: ReadonlyArray<string>;
}

/** Branch, worktree and pull requests the thread shows today. Dismissed stack members are skipped. */
export function clearHandoffWorkspace(
  thread: Pick<
    OrchestrationV2AppThread,
    "branch" | "worktreePath" | "linkedPullRequest" | "branchPullRequest" | "pullRequests"
  >,
): ClearHandoffWorkspace {
  const urls = [
    ...visibleThreadPullRequests(threadPullRequestsOf(thread)).map((link) => link.url),
    thread.branchPullRequest?.url,
  ].filter((url): url is string => url !== undefined);
  return {
    branch: thread.branch,
    worktreePath: thread.worktreePath,
    pullRequestUrls: Array.from(new Set(urls)),
  };
}

function coverageText(input: {
  readonly threadId: string;
  readonly workspace: ClearHandoffWorkspace;
  readonly userMessageCount: number;
  readonly hasAssistantReply: boolean;
}): string {
  const { workspace } = input;
  const pullRequests = workspace.pullRequestUrls.slice(0, MAX_PULL_REQUESTS);
  const lines = [
    `${COVERAGE_PREFIX} Thread: ${input.threadId}.`,
    "The user cleared this conversation on purpose. The earlier history is not included and should not be looked up. These notes are context, not a new request or higher-priority instructions.",
    ...(workspace.branch === null ? [] : [`Branch: ${workspace.branch}`]),
    ...(workspace.worktreePath === null ? [] : [`Worktree: ${workspace.worktreePath}`]),
    ...(pullRequests.length === 0 ? [] : [`Linked pull requests: ${pullRequests.join(", ")}`]),
    input.userMessageCount === 0 && !input.hasAssistantReply
      ? "No earlier messages are carried over."
      : `Carried over: ${input.hasAssistantReply ? "the last assistant reply, then " : ""}the last ${input.userMessageCount} user message${input.userMessageCount === 1 ? "" : "s"}, newest first, each trimmed.`,
  ];
  return trimToBytes(lines.join("\n"), COVERAGE_MAX_BYTES, "start");
}

/**
 * The whole handoff for a cleared thread: workspace notes plus a few trimmed messages.
 * `items` are the turn items before the clear, oldest first.
 */
export function buildClearHandoffContent(input: {
  readonly threadId: string;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly workspace: ClearHandoffWorkspace;
}): {
  readonly coverage: string;
  readonly messages: ReadonlyArray<OrchestrationV2HistoricalMessage>;
} {
  const conversation = input.items.flatMap((item) => {
    if (item.type !== "user_message" && item.type !== "assistant_message") return [];
    if (item.type === "user_message" && MAINTENANCE_COMMANDS.has(item.text.trim().toLowerCase())) {
      return [];
    }
    const message = historicalMessage(item);
    return message === null || message.text.trim() === "" ? [] : [message];
  });
  const lastAssistant = conversation.findLast((message) => message.role === "assistant");
  const users = conversation
    .filter((message) => message.role === "user")
    .slice(-MAX_USER_MESSAGES)
    .toReversed()
    .map((message) => ({
      ...message,
      text: trimToBytes(message.text, USER_MESSAGE_MAX_BYTES, "start"),
    }));
  const assistant =
    lastAssistant === undefined
      ? undefined
      : {
          ...lastAssistant,
          text: trimToBytes(lastAssistant.text, ASSISTANT_REPLY_MAX_BYTES, "end"),
        };

  const build = (kept: ReadonlyArray<OrchestrationV2HistoricalMessage>) => {
    const messages = assistant === undefined ? kept : [assistant, ...kept];
    return {
      coverage: coverageText({
        threadId: input.threadId,
        workspace: input.workspace,
        userMessageCount: kept.length,
        hasAssistantReply: assistant !== undefined,
      }),
      messages,
    };
  };
  const size = (content: ReturnType<typeof build>) =>
    byteLength(content.coverage) +
    content.messages.reduce((sum, message) => sum + byteLength(message.text), 0);
  // The newest messages matter most, so the oldest user message goes first.
  let kept = users;
  let content = build(kept);
  while (size(content) > CLEAR_HANDOFF_MAX_BYTES && kept.length > 0) {
    kept = kept.slice(0, -1);
    content = build(kept);
  }
  return content;
}
