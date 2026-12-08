import {
  SHARED_BROWSER_AGENT_ID,
  SHARED_BROWSER_TITLE,
  threadOfSecretOwner,
  type ComputerState,
  type ComputerStatus,
} from "@t3tools/contracts";

import { isDevServerUrl } from "../preview/threadPanelSurface.logic";

export interface ComputerCardModel {
  readonly agentId: string;
  readonly name: string;
  readonly status: ComputerStatus | null;
}

export interface ComputerCardOptions {
  /** Thread titles by id, to name a conversation's own computer. */
  readonly threadTitles?: ReadonlyMap<string, string>;
  readonly opened?: string | null;
}

/**
 * One card per agent, running computers first. A computer whose agent is gone (archived or
 * removed) still gets a card, so it can be watched or stopped. `opened` is the computer a sign-in
 * card or the browser panel sent the owner to: it leads the list, even with no container yet, so
 * they land on it. It need not belong to any agent or thread.
 */
export function computerCards(
  agents: ReadonlyArray<{ readonly id: string; readonly name: string }>,
  computers: ReadonlyArray<ComputerStatus>,
  { threadTitles = new Map(), opened = null }: ComputerCardOptions = {},
): ReadonlyArray<ComputerCardModel> {
  const byAgent = new Map(computers.map((computer) => [computer.agentId, computer]));
  const cards: ComputerCardModel[] = agents.map((agent) => ({
    agentId: agent.id,
    name: agent.name,
    status: byAgent.get(agent.id) ?? null,
  }));
  const known = new Set(agents.map((agent) => agent.id));
  const threadTitle = (agentId: string) => {
    const threadId = threadOfSecretOwner(agentId);
    return threadId === null ? undefined : threadTitles.get(threadId)?.trim() || undefined;
  };
  for (const computer of computers) {
    if (!known.has(computer.agentId)) {
      cards.push({
        agentId: computer.agentId,
        name: computer.title ?? threadTitle(computer.agentId) ?? computer.computerId,
        status: computer,
      });
    }
  }
  if (opened !== null && !cards.some((card) => card.agentId === opened)) {
    const name = opened === SHARED_BROWSER_AGENT_ID ? SHARED_BROWSER_TITLE : threadTitle(opened);
    cards.push({ agentId: opened, name: name ?? opened, status: null });
  }
  const rank = (card: ComputerCardModel) =>
    card.agentId === opened
      ? -1
      : card.status?.state === "running" || card.status?.state === "starting"
        ? 0
        : 1;
  return cards.toSorted((a, b) => rank(a) - rank(b));
}

export interface ComputerCardGroup {
  readonly key: "agents" | "threads" | "shared";
  readonly label: string;
  readonly cards: ReadonlyArray<ComputerCardModel>;
}

const COMPUTER_GROUP_LABELS = {
  agents: "Agents",
  threads: "Threads",
  shared: "Shared browser",
} as const;

/**
 * The cards in three labelled sections: computers a named agent owns, computers a thread started
 * for itself, and the shared signed-in browser. A computer whose agent is gone stays under
 * Agents. Cards keep their order; a section with nothing in it is left out.
 */
export function groupComputerCards(
  cards: ReadonlyArray<ComputerCardModel>,
): ReadonlyArray<ComputerCardGroup> {
  const keyOf = (card: ComputerCardModel): ComputerCardGroup["key"] =>
    card.agentId === SHARED_BROWSER_AGENT_ID
      ? "shared"
      : threadOfSecretOwner(card.agentId) === null
        ? "agents"
        : "threads";
  return (["agents", "threads", "shared"] as const).flatMap((key) => {
    const members = cards.filter((card) => keyOf(card) === key);
    return members.length === 0 ? [] : [{ key, label: COMPUTER_GROUP_LABELS[key], cards: members }];
  });
}

/**
 * The computer a thread's browser work is on, if it can be told: a waiting sign-in card names it
 * (and can name one other threads use too); else, with the shared browser switched on, the shared
 * browser for web pages, since that is where the agent's web addresses open; else the computer
 * kept for this conversation or for the saved agent it belongs to. A dev server on the owner's
 * network never goes to the shared browser, which cannot reach it.
 */
export function threadBrowserComputer(input: {
  readonly threadId: string;
  readonly ownerAgentId: string | null;
  readonly signInCards: ReadonlyArray<{ readonly computerAgentId?: string | null | undefined }>;
  readonly computers: ReadonlyArray<ComputerStatus>;
  /** `director2.sharedBrowser`. */
  readonly sharedBrowser?: boolean;
  /** The address of the panel's active tab, or null before it has one. */
  readonly activeTabUrl?: string | null;
}): string | null {
  const fromCard = input.signInCards.find((card) => card.computerAgentId)?.computerAgentId;
  if (fromCard) return fromCard;
  if (input.sharedBrowser === true && !isDevServerUrl(input.activeTabUrl ?? null)) {
    return SHARED_BROWSER_AGENT_ID;
  }
  const own = input.computers.find(
    ({ agentId, state }) =>
      state !== "absent" &&
      (agentId === input.ownerAgentId || threadOfSecretOwner(agentId) === input.threadId),
  );
  return own?.agentId ?? null;
}

export function stateLabel(state: ComputerState): string {
  switch (state) {
    case "running":
      return "Running";
    case "starting":
      return "Starting";
    case "stopped":
      return "Stopped";
    case "unhealthy":
      return "Not responding";
    case "absent":
      return "No computer yet";
  }
}

/** Words for a failed call: the server's own message for a ComputerError, plain text otherwise. */
export function computerFailureMessage(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const { _tag, message } = error as { _tag?: unknown; message?: unknown };
    if (_tag === "EnvironmentAuthorizationError") {
      return "This device is not allowed to manage agent computers.";
    }
    if (_tag === "ComputerError" && typeof message === "string" && message.trim().length > 0) {
      return message.trim();
    }
  }
  return "Could not reach the server. Try again.";
}

/** X keysym and DOM code for the left Control key, what noVNC sends for Ctrl. */
export const CONTROL_LEFT = { keysym: 0xffe3, code: "ControlLeft" } as const;

/**
 * Whether a key event on a controlled screen is the Mac Command key, which the live view sends as
 * Control instead. Agent computers run Linux Chromium, where Command (Super) is not the shortcut
 * key, so Command+V, Command+L and Command+A did nothing for Owner on the Mac (2026-11-04).
 */
export function isMacCommandKey(event: { readonly key: string }, platform: string): boolean {
  return event.key === "Meta" && /mac/i.test(platform);
}
