import { ThreadId, type EnvironmentId, type WorkspaceAgent } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { SERVER_UPDATE_NEEDED_MESSAGE } from "@t3tools/client-runtime/errors";
import { ExternalLink, Image, Megaphone } from "lucide-react";
import { useMemo, useState } from "react";

import { useAgentTasksSupport } from "../../hooks/useAgentTasksSupport";
import { useNowMinute } from "../../hooks/useNowMinute";
import { campaignEnvironment } from "../../state/campaigns";
import { useEnvironmentQuery } from "../../state/query";
import { useRightPanelStore } from "~/rightPanelStore";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { PullRequestGlyph } from "../pullRequest/pullRequestIcons";
import { ScopeToggle, ViewState, type OpenTarget } from "./AgentTasksView";
import {
  MAKE_FILTERS,
  MAKE_PAGE,
  buildMakeEntries,
  filterMakeEntries,
  scopeMakeEntries,
  type MakeEntry,
  type MakeFilter,
  type MakeKind,
} from "./agentMake.logic";
import { agentName, type MadeItem, type TaskThread } from "./agentTasks.logic";
import type { AgentProfile } from "./workbenchPreferences";

export type PostTarget = { readonly campaignId: string; readonly postId: string };

/** A pull request draws its state, as everywhere else in the app; media and posts their kind. */
function EntryIcon({ entry }: { entry: MakeEntry }) {
  if (entry.kind === "media") return <Image size={16} aria-hidden />;
  if (entry.kind === "post") return <Megaphone size={16} aria-hidden />;
  switch (entry.prState) {
    case "merged":
      return <PullRequestGlyph.merged size={16} aria-hidden />;
    case "closed":
      return <PullRequestGlyph.closed size={16} aria-hidden />;
    case "draft":
      return <PullRequestGlyph.draft size={16} aria-hidden />;
    default:
      return <PullRequestGlyph.pullRequest size={16} aria-hidden />;
  }
}

const KIND_NAME: Readonly<Record<MakeKind, string>> = {
  "pull-request": "Pull request",
  media: "Media",
  post: "Campaign post",
};

const EMPTY_TEXT: Readonly<Record<MakeFilter, string>> = {
  all: "When an agent opens a pull request, generates a picture or video, or writes a campaign post, it is listed here.",
  "pull-request": "No pull requests yet. When an agent opens or links one, it is listed here.",
  media: "No media yet. Pictures and videos an agent generates are listed here once they finish.",
  post: "No posts yet. Campaign posts an agent writes are listed here.",
};

/**
 * Outputs from agent work, newest first: pull requests linked to conversations, finished media an
 * agent generated, and campaign posts an agent wrote. Pull requests come from the thread list the
 * workspace already has; media and posts from one campaign-board subscription, opened when Make is
 * first shown (it then idles out like any other subscription). Each card opens where the output
 * lives.
 */
export function AgentMakeView({
  environmentId,
  connected,
  ready,
  error,
  onRetry,
  pullRequests,
  threads,
  owners,
  directorAgentId,
  agents,
  scopeAgent,
  allChannels,
  onScopeChange,
  onOpen,
  onOpenPost,
}: {
  environmentId: EnvironmentId | null;
  connected: boolean;
  ready: boolean;
  error: string | null;
  onRetry: () => void;
  pullRequests: ReadonlyArray<MadeItem>;
  threads: ReadonlyArray<TaskThread>;
  owners: ReadonlyMap<string, string>;
  directorAgentId: string | null;
  agents: ReadonlyArray<WorkspaceAgent>;
  scopeAgent: AgentProfile | null;
  allChannels: boolean;
  onScopeChange: (allChannels: boolean) => void;
  onOpen: (target: OpenTarget, agentId: string | null) => void;
  onOpenPost: (target: PostTarget) => void;
}) {
  useNowMinute();
  // An older server ignores agentWork, so it sends only some media and no agents' posts.
  const olderServer = useAgentTasksSupport(environmentId) === "unsupported";
  const board = useEnvironmentQuery(
    environmentId && connected
      ? campaignEnvironment.board({ environmentId, input: { agentWork: true } })
      : null,
  );
  const entries = useMemo(
    () =>
      environmentId
        ? buildMakeEntries({
            environmentId,
            threads,
            owners,
            directorAgentId,
            pullRequests,
            posts: board.data?.posts ?? [],
            jobs: board.data?.generation.jobs ?? [],
            campaignNames: new Map(board.data?.campaigns.map((c) => [c.id, c.name])),
          })
        : [],
    [environmentId, threads, owners, directorAgentId, pullRequests, board.data],
  );
  const [filter, setFilter] = useState<MakeFilter>("all");
  const scopeId = allChannels ? null : (scopeAgent?.id ?? null);
  const scoped = useMemo(() => scopeMakeEntries(entries, scopeId), [entries, scopeId]);
  const { shown, counts } = useMemo(() => filterMakeEntries(scoped, filter), [scoped, filter]);
  // A new scope or filter starts again from the first page.
  const pageKey = `${environmentId}|${scopeId ?? "all"}|${filter}`;
  const [page, setPage] = useState({ key: "", count: MAKE_PAGE });
  const count = page.key === pageKey ? page.count : MAKE_PAGE;
  const profiles = useMemo(
    () => new Map(agents.map((agent) => [agent.profile.id, agent.profile])),
    [agents],
  );
  const listed = ready && connected && !error;
  const boardLoading = listed && board.data === null && board.error === null;

  return (
    <section data-wb-make="" aria-label="Make">
      <header data-wb-view-heading="">
        <div>
          <h2>Make</h2>
          <p>What your agents made: pull requests, media and campaign posts.</p>
        </div>
        {scopeAgent && (
          <ScopeToggle
            scopeName={agentName(scopeAgent.name)}
            allChannels={allChannels}
            onChange={onScopeChange}
          />
        )}
      </header>
      <ViewState
        ready={ready}
        connected={connected}
        error={error}
        onRetry={onRetry}
        what="your agents' work"
      />
      {connected && olderServer && (
        <p data-wb-board-summary="" role="status" data-wb-server-update="">
          Your agents' media and posts may be missing: the CodeWrench server is too old to pick them
          out. {SERVER_UPDATE_NEEDED_MESSAGE}
        </p>
      )}
      {listed && (
        <>
          <div data-wb-scope="" data-wb-make-filters="" role="group" aria-label="Show">
            {MAKE_FILTERS.map((option) => (
              <button
                key={option.id}
                type="button"
                aria-pressed={filter === option.id}
                onClick={() => setFilter(option.id)}
              >
                {option.label} <span data-wb-make-count="">{counts[option.id]}</span>
              </button>
            ))}
          </div>
          {board.error !== null && (
            <div role="alert" data-wb-error="">
              Could not load media and posts. {board.error}{" "}
              <button type="button" onClick={board.refresh}>
                Try again
              </button>
            </div>
          )}
          {boardLoading && (
            <p data-wb-board-summary="" role="status">
              Loading media and posts…
            </p>
          )}
          {shown.length === 0 &&
            !boardLoading &&
            // With media and posts unreadable, only the pull request list can say it is empty.
            (board.error === null || filter === "pull-request") && (
              <div data-wb-goals-empty="">
                <strong>Nothing made yet</strong>
                <p>{EMPTY_TEXT[filter]}</p>
              </div>
            )}
          {shown.length > 0 && (
            <ul data-wb-task-list="" aria-label={`${shown.length} outputs`}>
              {shown.slice(0, count).map((entry) => (
                <MakeCard
                  key={entry.key}
                  entry={entry}
                  agentLabel={
                    entry.agentId
                      ? agentName(profiles.get(entry.agentId)?.name ?? "Unknown agent")
                      : "Thread"
                  }
                  onOpen={onOpen}
                  onOpenPost={onOpenPost}
                />
              ))}
            </ul>
          )}
          {shown.length > count && (
            <button
              type="button"
              data-wb-make-more=""
              onClick={() => setPage({ key: pageKey, count: count + MAKE_PAGE })}
            >
              Show more ({shown.length - count} more)
            </button>
          )}
        </>
      )}
    </section>
  );
}

function MakeCard({
  entry,
  agentLabel,
  onOpen,
  onOpenPost,
}: {
  entry: MakeEntry;
  agentLabel: string;
  onOpen: (target: OpenTarget, agentId: string | null) => void;
  onOpenPost: (target: PostTarget) => void;
}) {
  const open = entry.open;
  return (
    <li data-wb-made-item="" data-wb-make-kind={entry.kind}>
      <span data-wb-task-avatar="" role="img" aria-label={KIND_NAME[entry.kind]}>
        <EntryIcon entry={entry} />
      </span>
      <span data-wb-board-text="">
        <span data-wb-make-headline="">
          <strong>{entry.title}</strong>
          <time dateTime={entry.updatedAt}>
            <span aria-hidden>· </span>Updated {formatRelativeTimeLabel(entry.updatedAt)}
          </time>
        </span>
        <small>{entry.detail}</small>
        <small>
          {agentLabel} · {entry.threadTitle}
        </small>
      </span>
      <span data-wb-made-actions="">
        {open.kind === "external" ? (
          <a href={open.url} target="_blank" rel="noreferrer">
            <ExternalLink size={14} aria-hidden />
            Open PR
            <span className="sr-only"> (opens in a new tab)</span>
          </a>
        ) : open.kind === "media" ? (
          <button
            type="button"
            onClick={() => {
              // The file opens in the media viewer beside the conversation that made it.
              useRightPanelStore
                .getState()
                .openFile(
                  scopeThreadRef(
                    entry.thread.environmentId as EnvironmentId,
                    ThreadId.make(open.threadId),
                  ),
                  open.path,
                );
              onOpen(entry.thread, entry.agentId);
            }}
          >
            View
          </button>
        ) : (
          <button
            type="button"
            onClick={() => onOpenPost({ campaignId: open.campaignId, postId: open.postId })}
          >
            Open post
          </button>
        )}
        <button type="button" onClick={() => onOpen(entry.thread, entry.agentId)}>
          Open thread
        </button>
      </span>
    </li>
  );
}
