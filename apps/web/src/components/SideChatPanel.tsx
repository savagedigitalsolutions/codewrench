import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import {
  CornerDownLeftIcon,
  ExternalLinkIcon,
  MessageSquareDashedIcon,
  RotateCcwIcon,
  SendIcon,
  SquareIcon,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";

import { stripBtwPromptWrapper } from "~/sideChat";
import { useThreadProjection } from "~/state/entities";
import { Badge } from "./ui/badge";
import { Button } from "./ui/button";
import { Textarea } from "./ui/textarea";

export interface SideChatPanelProps {
  readonly environmentId: EnvironmentId;
  readonly sideThreadId: ThreadId | null;
  readonly busy?: boolean;
  readonly error?: string | null;
  readonly onSendQuestion: (question: string) => void | Promise<void>;
  readonly onInterrupt?: (sideThreadId: ThreadId) => void;
  readonly onReset: () => void;
  readonly onPromoteToThread: (threadId: ThreadId) => void;
  readonly onInsertIntoParent: (text: string) => void;
}

/**
 * Non-disruptive read-only side chat (`/btw`) hosted in the right panel.
 *
 * Streams from a forked read-only (`plan`-mode) child thread so the user can
 * ask quick architectural or codebase questions while the main agent keeps
 * working without interrupting or polluting the main thread's context window.
 */
export const SideChatPanel = memo(function SideChatPanel(props: SideChatPanelProps) {
  const {
    environmentId,
    sideThreadId,
    busy = false,
    error = null,
    onSendQuestion,
    onInterrupt,
    onReset,
    onPromoteToThread,
    onInsertIntoParent,
  } = props;

  const [draft, setDraft] = useState("");
  const scrollRef = useRef<HTMLDivElement | null>(null);

  const scopedSideRef = useMemo(
    () => (sideThreadId ? scopeThreadRef(environmentId, sideThreadId) : null),
    [environmentId, sideThreadId],
  );
  const sideThread = useThreadProjection(scopedSideRef);

  const messages = useMemo(() => {
    const raw = sideThread?.projection.messages ?? [];
    return raw
      .filter((message) => message.role === "user" || message.role === "assistant")
      .map((message) => ({
        id: message.id,
        role: message.role,
        text: message.role === "user" ? stripBtwPromptWrapper(message.text) : message.text,
        streaming: message.streaming,
      }));
  }, [sideThread]);

  const hasActiveRun = useMemo(
    () =>
      (sideThread?.projection.runs ?? []).some(
        (run) => run.status === "running" || run.status === "queued" || run.status === "waiting",
      ),
    [sideThread],
  );

  const isRunning = busy || hasActiveRun || messages.some((message) => message.streaming);

  const latestAssistantMessage = useMemo(() => {
    for (let index = messages.length - 1; index >= 0; index -= 1) {
      const candidate = messages[index];
      if (candidate?.role === "assistant" && candidate.text.trim().length > 0) {
        return candidate;
      }
    }
    return null;
  }, [messages]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) {
      el.scrollTop = el.scrollHeight;
    }
  }, [messages.length, latestAssistantMessage?.text.length]);

  const submitDraft = useCallback(() => {
    const trimmed = draft.trim();
    if (!trimmed || isRunning) return;
    setDraft("");
    void onSendQuestion(trimmed);
  }, [draft, isRunning, onSendQuestion]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-background" data-testid="side-chat-panel">
      <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border/70 px-3 py-2">
        <div className="flex min-w-0 items-center gap-2">
          <MessageSquareDashedIcon className="size-4 shrink-0 text-muted-foreground" />
          <span className="truncate text-xs font-medium text-foreground">Side Chat (/btw)</span>
          <Badge variant="outline" size="sm">
            Read-only
          </Badge>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {latestAssistantMessage ? (
            <Button
              size="xs"
              variant="ghost"
              title="Insert latest answer into parent composer"
              data-testid="side-chat-insert"
              onClick={() => onInsertIntoParent(latestAssistantMessage.text)}
            >
              <CornerDownLeftIcon className="size-3.5" />
              Insert
            </Button>
          ) : null}
          {sideThreadId ? (
            <Button
              size="xs"
              variant="ghost"
              title="Open as full thread"
              data-testid="side-chat-promote"
              onClick={() => onPromoteToThread(sideThreadId)}
            >
              <ExternalLinkIcon className="size-3.5" />
              Open
            </Button>
          ) : null}
          {sideThreadId ? (
            <Button
              size="xs"
              variant="ghost"
              title="Start a fresh side chat"
              data-testid="side-chat-reset"
              onClick={onReset}
            >
              <RotateCcwIcon className="size-3.5" />
              Reset
            </Button>
          ) : null}
        </div>
      </div>

      <div ref={scrollRef} className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-3 py-3">
        {messages.length === 0 ? (
          <div className="flex flex-1 flex-col items-center justify-center gap-2 px-4 text-center">
            <MessageSquareDashedIcon className="size-6 text-muted-foreground/60" />
            <p className="text-xs font-medium text-foreground">
              Ask a quick question without interrupting the main thread
            </p>
            <p className="max-w-xs text-xs text-muted-foreground">
              Type <code className="rounded bg-muted px-1 py-0.5">/btw your question</code> in the
              main composer or ask below. Side chats run in read-only mode on a forked context so
              the main agent stays undisturbed.
            </p>
          </div>
        ) : (
          messages.map((message) => (
            <div
              key={message.id}
              className={
                message.role === "user"
                  ? "ml-6 rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs text-foreground"
                  : "mr-2 rounded-lg border border-border/50 bg-card px-3 py-2 text-xs text-foreground"
              }
              data-side-chat-role={message.role}
            >
              <div className="mb-1 text-3xs font-medium uppercase tracking-wider text-muted-foreground">
                {message.role === "user" ? "You" : "Side Assistant"}
              </div>
              <div className="whitespace-pre-wrap break-words leading-relaxed">
                {message.text || (message.streaming ? "Thinking…" : "")}
              </div>
            </div>
          ))
        )}
        {error ? (
          <div className="rounded-md border border-destructive/40 bg-destructive/10 px-2.5 py-1.5 text-xs text-destructive">
            {error}
          </div>
        ) : null}
        {isRunning ? (
          <div className="flex items-center justify-between rounded-md border border-border/60 bg-muted/30 px-2.5 py-1.5 text-xs text-muted-foreground">
            <span>Answering in read-only side thread…</span>
            {onInterrupt && sideThreadId ? (
              <Button size="xs" variant="ghost" onClick={() => onInterrupt(sideThreadId)}>
                <SquareIcon className="size-3" />
                Stop
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>

      <form
        className="shrink-0 border-t border-border/70 p-2.5"
        onSubmit={(event) => {
          event.preventDefault();
          submitDraft();
        }}
      >
        <div className="flex items-end gap-2">
          <div className="min-w-0 flex-1">
            <Textarea
              size="sm"
              rows={2}
              value={draft}
              disabled={isRunning}
              placeholder="Ask a follow-up side question…"
              data-testid="side-chat-input"
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.shiftKey) {
                  event.preventDefault();
                  submitDraft();
                }
              }}
            />
          </div>
          <Button
            type="submit"
            size="sm"
            variant="default"
            disabled={isRunning || draft.trim().length === 0}
            data-testid="side-chat-send"
          >
            <SendIcon className="size-3.5" />
            Ask
          </Button>
        </div>
      </form>
    </div>
  );
});
