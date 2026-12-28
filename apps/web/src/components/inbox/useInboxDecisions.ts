import { splitNotNow, withoutAccessItems } from "@t3tools/client-runtime/operations/agent-tasks";
import type { AgentTaskItem, EnvironmentId } from "@t3tools/contracts";
import { voiceAsks } from "@t3tools/shared/director2Board";
import { inboxKeys } from "@t3tools/shared/inboxState";
import { useMemo } from "react";
import { create } from "zustand";

import { useAgentTasksSupport } from "../../hooks/useAgentTasksSupport";
import { useNowMinute } from "../../hooks/useNowMinute";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAgentApprovals } from "../workbench/AgentApprovalCards";
import { calmInbox } from "../workbench/agents/calmInbox.logic";
import { useDirectorBoard, useDirectorEnvironment } from "../workbench/agents/useDirector2";
import { voiceAsksDoneSet } from "../workbench/agents/useVoiceAsksDone";
import { resolveInboxState, useInboxStateStore } from "../workbench/inboxStateStore";
import {
  groupInboxDecisions,
  NO_INBOX_DECISIONS,
  type InboxDecision,
  type InboxDecisions,
} from "./inboxDecisions.logic";
import { useWorkspaceInbox } from "./useWorkspaceInbox";

const NO_TASKS: ReadonlyArray<AgentTaskItem> = [];

/** A decision picked elsewhere, for the Inbox to open once it is on screen. */
export const useRequestedInboxDecision = create<{ requested: InboxDecision | null }>(() => ({
  requested: null,
}));

type StateStore = ReturnType<typeof useInboxStateStore.getState>;

function buildDecisions(
  environmentId: EnvironmentId,
  board: ReturnType<typeof useDirectorBoard>["data"],
  needsYou: ReadonlyArray<AgentTaskItem>,
  approvals: ReturnType<typeof useAgentApprovals>["approvals"],
  server: StateStore["server"],
  pending: StateStore["pending"],
  nowMinute: string,
  groups: ReturnType<typeof useWorkspaceInbox>["groups"],
) {
  const nowMs = Date.parse(`${nowMinute}:00Z`);
  const state = resolveInboxState({ server, pending }, environmentId, nowMs);
  const inbox = calmInbox({
    board,
    nowMs,
    notNow: state.notNow,
    aside: inboxKeys(state.suggestionsAside),
    approvals,
    // Only to put a check-in on the board item it points at.
    tasks: splitNotNow(withoutAccessItems(needsYou), inboxKeys(state.notNow)).shown.filter(
      ({ source }) => source === "check-in",
    ),
    voice: voiceAsks(board?.recentEvents ?? [], voiceAsksDoneSet(state.voiceAsksDone), nowMs),
    foldCheckIns: true,
  });
  return groupInboxDecisions(inbox, groups, environmentId);
}

type BuildInput = Parameters<typeof buildDecisions>;
let last: { readonly input: BuildInput; readonly value: InboxDecisions } | null = null;

/** The sidebar count, the Needs You list and the Inbox read the same inputs, so they share one pass. */
function sharedDecisions(...input: BuildInput) {
  if (!last || last.input.some((value, index) => value !== input[index])) {
    last = { input, value: buildDecisions(...input) };
  }
  return last.value;
}

/**
 * What the Director's Today asks, for the Inbox. Agents ask for a spend, a secret or a sign-in without
 * the Director too, so those are listed while it is off or its board is out of reach.
 */
export function useInboxDecisions(enabled = true) {
  const { environmentId, connected: isConnected, directorOn } = useDirectorEnvironment();
  const connected = enabled && isConnected;
  const on = connected && directorOn;
  const boardQuery = useDirectorBoard(connected ? environmentId : null, directorOn);
  const board = on && !boardQuery.error ? boardQuery.data : null;
  const tasksSupported = useAgentTasksSupport(environmentId) === "supported";
  const needsYou =
    useEnvironmentQuery(
      on && environmentId && tasksSupported
        ? serverEnvironment.agentTasksLive({
            environmentId,
            input: { sections: ["needs-you"], completedLimit: 1 },
          })
        : null,
    ).data?.sections["needs-you"] ?? NO_TASKS;
  const { approvals } = useAgentApprovals(environmentId, connected);
  const server = useInboxStateStore((state) => state.server);
  const pending = useInboxStateStore((state) => state.pending);
  const nowMinute = useNowMinute();
  const { groups } = useWorkspaceInbox(enabled);
  const decisions = useMemo(
    () =>
      connected && environmentId
        ? sharedDecisions(
            environmentId,
            board,
            needsYou,
            approvals,
            server,
            pending,
            nowMinute,
            groups,
          )
        : NO_INBOX_DECISIONS,
    [connected, environmentId, board, needsYou, approvals, server, pending, nowMinute, groups],
  );
  return {
    environmentId,
    decisions,
    /** False while nothing is known, so a missing decision does not mean it was answered. */
    isKnown: directorOn ? board !== null : connected,
    isLoading: on && !boardQuery.data && !boardQuery.error,
    hasFailed: on && boardQuery.error !== null,
  };
}
