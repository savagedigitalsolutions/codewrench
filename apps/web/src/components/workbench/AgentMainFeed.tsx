import type { AgentTaskItem, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { AlertCircle, Check, Circle, ExternalLink, Reply } from "lucide-react";
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";

import { newMessageId } from "../../lib/utils";
import { readThreadShell } from "../../state/entities";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { setTimelineInsertions, type TimelineInsertedRow } from "../chat/timelineInsertions";
import { Button } from "../ui/button";
import { Textarea } from "../ui/textarea";
import { AgentTaskCard, type OpenTarget } from "./AgentTaskCard";
import { useAgentTaskActions, type HandledTask } from "./agentTaskActions";
import { useNotNow } from "./useNotNow";
import {
  notNowKey,
  taskChipStatus,
  type TaskChipStatus,
  type TaskThread,
} from "./agentTasks.logic";
import { mergeAgentUpdates, type AgentUpdate } from "./agentUpdates.logic";
import { useWorkbenchStartTurn } from "./useWorkbenchStartTurn";
import type { AgentProfile } from "./workbenchPreferences";

const CHIP_LABEL: Readonly<Record<TaskChipStatus, string>> = {
  done: "Done",
  working: "Working",
  "needs-you": "Needs you",
  failed: "Failed",
};

// Replies seen this session, per environment. A shell only carries its latest reply, so the
// earlier ones are kept here for as long as the app is open.
const histories = new Map<string, ReadonlyArray<AgentUpdate>>();

function useUpdateHistory(environmentId: string, current: ReadonlyArray<AgentUpdate>) {
  const history = useMemo(
    () => mergeAgentUpdates(histories.get(environmentId) ?? [], current),
    [environmentId, current],
  );
  useEffect(() => {
    histories.set(environmentId, history);
  }, [environmentId, history]);
  return history;
}

function ChipIcon({ status }: { status: TaskChipStatus }) {
  if (status === "done") return <Check size={12} aria-hidden />;
  if (status === "working") return <Circle size={9} fill="currentColor" aria-hidden />;
  return <AlertCircle size={12} aria-hidden />;
}

type FeedEntry =
  | { readonly kind: "update"; readonly update: AgentUpdate; readonly status: TaskChipStatus }
  | { readonly kind: "card"; readonly item: AgentTaskItem; readonly result: string | null }
  | { readonly kind: "output"; readonly item: AgentTaskItem };

/** Where a card sits among Main's messages: when its request or news arrived. */
const cardTime = (item: AgentTaskItem) =>
  item.request?.createdAt ?? item.updatedAt ?? item.startedAt ?? new Date(0).toISOString();

/**
 * Main's chat as in the demo: short updates from every agent, each group under a chip naming its
 * task, the cards that need you, and pull requests ready to look at, all placed among Main's own
 * messages by time. Above the chat, one line of counts. A reply under a chip goes to that task.
 */
export function AgentMainFeed({
  environmentId,
  mainThreadId,
  headline,
  needsYou,
  updates,
  threads,
  owners,
  tasks,
  profiles,
  nowMs,
  onOpen,
  onShowTasks,
  children,
}: {
  environmentId: EnvironmentId;
  mainThreadId: string;
  headline: string;
  needsYou: number;
  updates: ReadonlyArray<AgentUpdate>;
  threads: ReadonlyMap<string, TaskThread>;
  /** Which agent owns each conversation, so a chip opens a task under its own agent. */
  owners: ReadonlyMap<string, string>;
  /** Needs you and Ready, as the server built them. */
  tasks: {
    readonly needsYou: ReadonlyArray<AgentTaskItem>;
    readonly ready: ReadonlyArray<AgentTaskItem>;
  };
  profiles: ReadonlyMap<string, AgentProfile>;
  nowMs: number;
  onOpen: (target: OpenTarget, agentId: string | null) => void;
  onShowTasks: () => void;
  /** Shown under the headline, such as the morning brief. */
  children?: ReactNode;
}) {
  const history = useUpdateHistory(environmentId, updates);
  const { keys: notNow } = useNotNow(environmentId);
  const handled = useAgentTaskActions((state) => state.handled);
  const entries = useMemo(
    () => buildFeedEntries({ environmentId, history, threads, tasks, notNow, handled }),
    [environmentId, history, threads, tasks, notNow, handled],
  );
  // The rows read the newest entries through this, so a row redraws only when its version moves.
  const latest = useRef({ entries, nowMs, profiles, owners, onOpen });
  // Before the effect below hands the rows over, so a redraw always reads the newest data.
  useLayoutEffect(() => {
    latest.current = { entries, nowMs, profiles, owners, onOpen };
  });
  // Rows keep this one function; a click reads whatever opens tasks now.
  const open = useCallback(
    (target: OpenTarget, agentId: string | null) => latest.current.onOpen(target, agentId),
    [],
  );
  const rows = useMemo(
    () =>
      [...entries.entries()].map(([id, entry]): TimelineInsertedRow => {
        if (entry.kind === "update")
          return {
            id,
            createdAt: entry.update.at,
            version: `${entry.update.text}|${entry.status}|${entry.update.taskTitle}|${nowMs}`,
            groupKey: entry.update.taskThreadId,
          };
        if (entry.kind === "card")
          return {
            id,
            createdAt: cardTime(entry.item),
            version: `${JSON.stringify(entry.item)}|${entry.result ?? ""}|${nowMs}`,
          };
        return {
          id,
          createdAt: entry.item.pullRequest!.updatedAt,
          version: `${entry.item.pullRequest!.updatedAt}|${entry.item.pullRequest!.title}|${nowMs}`,
        };
      }),
    [entries, nowMs],
  );
  const threadKey = scopedThreadKey(scopeThreadRef(environmentId, mainThreadId as ThreadId));
  useEffect(() => {
    setTimelineInsertions(threadKey, {
      rows,
      render: (row, continuesGroup) => {
        const { entries: current, nowMs: now, profiles: agents, owners: owned } = latest.current;
        const entry = current.get(row.id);
        if (!entry) return null;
        if (entry.kind === "update")
          return (
            <UpdateRow
              environmentId={environmentId}
              update={entry.update}
              status={entry.status}
              continuesGroup={continuesGroup}
              onOpen={(target) => open(target, owned.get(target.threadId) ?? null)}
            />
          );
        if (entry.kind === "card")
          return (
            <div data-wb-feed-card="">
              <AgentTaskCard
                environmentId={environmentId}
                item={entry.item}
                agent={entry.item.agentId ? agents.get(entry.item.agentId) : undefined}
                nowMs={now}
                result={entry.result}
                onOpen={open}
              />
            </div>
          );
        return <OutputCard item={entry.item} environmentId={environmentId} onOpen={open} />;
      },
    });
  }, [threadKey, rows, environmentId, open]);
  useEffect(() => () => setTimelineInsertions(threadKey, null), [threadKey]);
  return (
    <section data-wb-main-feed="" aria-label="Updates from your agents">
      <div data-wb-main-headline="">
        <p role="status">{headline}</p>
        <button type="button" data-wb-link="" onClick={onShowTasks}>
          {needsYou > 0 ? "See what needs you" : "See tasks"}
        </button>
      </div>
      {children}
    </section>
  );
}

/** Everything Main shows among its messages, keyed by the row id the timeline uses. */
function buildFeedEntries(input: {
  readonly environmentId: string;
  readonly history: ReadonlyArray<AgentUpdate>;
  readonly threads: ReadonlyMap<string, TaskThread>;
  readonly tasks: {
    readonly needsYou: ReadonlyArray<AgentTaskItem>;
    readonly ready: ReadonlyArray<AgentTaskItem>;
  };
  readonly notNow: ReadonlySet<string>;
  readonly handled: ReadonlyArray<HandledTask>;
}): Map<string, FeedEntry> {
  const entries = new Map<string, FeedEntry>();
  for (const update of input.history)
    entries.set(`update:${update.id}`, {
      kind: "update",
      update,
      status: taskChipStatus(input.threads.get(update.taskThreadId)),
    });
  // Cards you answered keep their result where they were; Not now moves a card to Tasks.
  const putOff = input.notNow;
  // Keyed by the request, so a new question on the same task is a new card under the old result.
  for (const item of input.tasks.needsYou)
    if (!putOff.has(notNowKey(item)))
      entries.set(`card:${notNowKey(item)}`, { kind: "card", item, result: null });
  for (const entry of input.handled) {
    if (entry.environmentId !== input.environmentId || entry.item.section !== "needs-you") continue;
    entries.set(`card:${notNowKey(entry.item)}`, {
      kind: "card",
      item: entry.item,
      result: entry.result,
    });
  }
  for (const item of input.tasks.ready)
    if (item.pullRequest) entries.set(`output:${item.key}`, { kind: "output", item });
  return entries;
}

function UpdateRow({
  environmentId,
  update,
  status,
  continuesGroup,
  onOpen,
}: {
  environmentId: EnvironmentId;
  update: AgentUpdate;
  status: TaskChipStatus;
  continuesGroup: boolean;
  onOpen: (target: OpenTarget) => void;
}) {
  const [replying, setReplying] = useState(false);
  return (
    <div data-wb-update-group="">
      {!continuesGroup && (
        <button
          type="button"
          data-wb-task-chip=""
          data-wb-chip-status={status}
          aria-label={`${update.taskTitle}, ${CHIP_LABEL[status]}. Open thread`}
          onClick={() =>
            onOpen({ environmentId: update.environmentId, threadId: update.taskThreadId })
          }
        >
          <span data-wb-chip-icon="">
            <ChipIcon status={status} />
          </span>
          {update.taskTitle}
        </button>
      )}
      <p data-wb-update-bubble="">
        {update.text}
        <time dateTime={update.at}>{formatRelativeTimeLabel(update.at)}</time>
      </p>
      {replying ? (
        <ReplyBox
          environmentId={environmentId}
          threadId={update.taskThreadId}
          taskTitle={update.taskTitle}
          onClose={() => setReplying(false)}
        />
      ) : (
        <button
          type="button"
          data-wb-feed-reply=""
          aria-label={`Reply to ${update.taskTitle}`}
          onClick={() => setReplying(true)}
        >
          <Reply size={12} aria-hidden />
          Reply to {update.taskTitle}
        </button>
      )}
    </div>
  );
}

/** A short reply to one task, sent to that task's own conversation the way the composer sends. */
function ReplyBox({
  environmentId,
  threadId,
  taskTitle,
  onClose,
}: {
  environmentId: EnvironmentId;
  threadId: string;
  taskTitle: string;
  onClose: () => void;
}) {
  const startTurn = useWorkbenchStartTurn();
  const [text, setText] = useState("");
  const [state, setState] = useState<"idle" | "sending" | "sent" | "failed">("idle");
  const id = useId();
  if (state === "sent")
    return (
      <p data-wb-feed-sent="" role="status">
        Sent to {taskTitle}.{" "}
        <button type="button" data-wb-link="" onClick={onClose}>
          Done
        </button>
      </p>
    );
  return (
    <form
      data-wb-feed-reply-form=""
      onSubmit={async (event) => {
        event.preventDefault();
        const message = text.trim();
        const shell = readThreadShell(scopeThreadRef(environmentId, threadId as ThreadId));
        if (!message || !shell) return;
        setState("sending");
        const result = await startTurn({
          environmentId,
          input: {
            threadId: threadId as ThreadId,
            message: { messageId: newMessageId(), role: "user", text: message, attachments: [] },
            modelSelection: shell.modelSelection,
            runtimeMode: shell.runtimeMode,
            interactionMode: shell.interactionMode,
          },
        });
        setState(result._tag === "Failure" ? "failed" : "sent");
      }}
    >
      <label htmlFor={id}>Reply to {taskTitle}</label>
      <Textarea
        id={id}
        rows={2}
        autoFocus
        value={text}
        placeholder={`Message ${taskTitle}`}
        onChange={(event) => setText(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Escape") onClose();
          if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
            event.preventDefault();
            event.currentTarget.form?.requestSubmit();
          }
        }}
      />
      {state === "failed" && (
        <p role="alert" data-wb-task-error="">
          Could not send. Open the thread to reply there.
        </p>
      )}
      <div data-wb-task-actions="">
        <Button type="submit" size="sm" disabled={state === "sending" || !text.trim()}>
          {state === "sending" ? "Sending…" : "Send"}
        </Button>
        <Button type="button" variant="ghost" size="sm" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  );
}

/** A pull request a task produced, as an output card: "PR #N · Updated time". */
function OutputCard({
  item,
  environmentId,
  onOpen,
}: {
  item: AgentTaskItem;
  environmentId: EnvironmentId;
  onOpen: (target: OpenTarget, agentId: string | null) => void;
}) {
  const pr = item.pullRequest!;
  return (
    <div data-wb-feed-output="">
      <span data-wb-board-text="">
        <strong>{pr.title}</strong>
        <small>
          PR #{pr.number} · Updated {formatRelativeTimeLabel(pr.updatedAt)} · {item.title}
        </small>
      </span>
      <span data-wb-task-actions="">
        <a href={pr.url} target="_blank" rel="noreferrer">
          <ExternalLink size={13} aria-hidden />
          Open PR #{pr.number}
        </a>
        {item.threadId && (
          <Button
            variant="ghost"
            size="sm"
            onClick={() => onOpen({ environmentId, threadId: item.threadId! }, item.agentId)}
          >
            Open thread
          </Button>
        )}
      </span>
    </div>
  );
}
