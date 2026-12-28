import { scopedThreadKey, scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  isThreadMarkedSettled,
  sortThreadsByLastUpdate,
} from "@t3tools/client-runtime/state/thread-attention";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { EnvironmentId } from "@t3tools/contracts";
import { formatModelSlugName } from "@t3tools/shared/model";
import { formatSubagentDisplayTitle } from "@t3tools/shared/subagentTitle";

import {
  inboxGroupOf,
  inboxStateOf,
  type InboxHelper,
  type InboxState,
} from "../inbox/workspaceInbox.logic";
import { groupActiveThreadsByProject, type SidebarProjectThreadFolder } from "../Sidebar.logic";

/** Where a computer's own open or closed state is kept, beside its project folders'. */
const computerCollapseKey = (environmentId: EnvironmentId) => `computer:${environmentId}`;

export interface SidebarFolder<TThread, TProject> extends SidebarProjectThreadFolder<
  TThread,
  TProject
> {
  /** Set on a computer's first folder: its heading goes above it. */
  readonly computer: { readonly environmentId: EnvironmentId; readonly threadCount: number } | null;
  /** The computer this folder closes with, or null when the list has no computer level. */
  readonly computerKey: string | null;
}

/**
 * Project folders under the computer their sessions run on. A project open on two computers is two
 * folders, each with its own open state. Computers keep the order of `environmentIds`, so activity
 * never moves a whole computer; folders inside follow the list's own sort.
 */
export function groupThreadsByComputer<
  TThread extends { readonly environmentId: EnvironmentId; readonly projectId: string },
  TProject,
>(input: {
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly threads: ReadonlyArray<TThread>;
  readonly resolveProject: Parameters<
    typeof groupActiveThreadsByProject<TThread, TProject>
  >[0]["resolveProject"];
}): ReadonlyArray<SidebarFolder<TThread, TProject>> {
  const byComputer = new Map<EnvironmentId, TThread[]>(input.environmentIds.map((id) => [id, []]));
  for (const thread of input.threads) {
    const list = byComputer.get(thread.environmentId);
    if (list) list.push(thread);
    else byComputer.set(thread.environmentId, [thread]);
  }
  return [...byComputer].flatMap(([environmentId, threads]) =>
    groupActiveThreadsByProject({ threads, resolveProject: input.resolveProject }).map(
      (folder, index) => ({
        ...folder,
        projectKey: `${environmentId}|${folder.projectKey}`,
        computer: index === 0 ? { environmentId, threadCount: threads.length } : null,
        computerKey: computerCollapseKey(environmentId),
      }),
    ),
  );
}

export interface SessionAgent {
  readonly id: string;
  readonly title: string;
  readonly model: string | null;
  readonly state: InboxState | null;
  /** The agent's own conversation, when it has one to open. */
  readonly threadId: EnvironmentThreadShell["id"] | null;
  /** Its conversation is the one on screen. */
  readonly isOpen: boolean;
}

const AGENT_ORDER: ReadonlyArray<InboxState | null> = ["decide", "issues", "working", "paused"];
const agentRank = ({ state }: SessionAgent) => {
  const rank = AGENT_ORDER.indexOf(state);
  return rank < 0 ? AGENT_ORDER.length : rank;
};

/**
 * The agents a session started: what needs the user first, then who is working, then who finished,
 * newest first. `helpers` adds the ones the provider runs itself, which have no session of their own.
 * The open conversation is listed even when it is settled, or an agent of one of these agents.
 */
export function sessionAgents(
  session: EnvironmentThreadShell,
  threads: ReadonlyArray<EnvironmentThreadShell>,
  helpers: ReadonlyArray<InboxHelper>,
  activeThreadKey: string | null,
): ReadonlyArray<SessionAgent> {
  const isOpen = ({ environmentId, id }: EnvironmentThreadShell) =>
    scopedThreadKey(scopeThreadRef(environmentId, id)) === activeThreadKey;
  const children = threads.filter(
    (thread) =>
      thread.environmentId === session.environmentId &&
      thread.lineage.relationshipToParent === "subagent" &&
      ((thread.lineage.parentThreadId === session.id &&
        thread.archivedAt === null &&
        !isThreadMarkedSettled(thread)) ||
        (thread.lineage.rootThreadId === session.id && isOpen(thread))),
  );
  const agents: SessionAgent[] = sortThreadsByLastUpdate(children).map((thread) => ({
    id: thread.id,
    title: formatSubagentDisplayTitle(thread.title),
    model: formatModelSlugName(thread.modelSelection.model),
    state: inboxStateOf(thread, inboxGroupOf(thread)),
    threadId: thread.id,
    isOpen: isOpen(thread),
  }));
  const listed = new Set(threads.map(({ id }) => String(id)));
  for (const { id, title } of helpers) {
    if (listed.has(id)) continue;
    agents.push({ id, title, model: null, state: "working", threadId: null, isOpen: false });
  }
  return agents.toSorted((left, right) => agentRank(left) - agentRank(right));
}
