/* oxlint-disable shadcn/no-unknown-classes -- workbench.css and session-watch.css define these feature classes. */
import { memo, useState } from "react";
import {
  canStopSession,
  currentActivity,
  workStatus,
} from "@t3tools/client-runtime/voice-conversation/work-updates";
import { useThreadShell } from "../../../state/entities";
import { SessionStopButton } from "./SessionStopButton";
import type { OrchestrationV2ThreadProjection, ScopedThreadRef } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as DateTime from "effect/DateTime";
import { Link } from "@tanstack/react-router";
import { useEnvironmentThread } from "../../../state/threads";
import { buildThreadRouteParams } from "../../../threadRoutes";
import { useWorkbenchStore } from "../workbenchStore";
import { calmText, titleCaseLabel } from "./calmInbox.logic";
import { SessionWatchControls } from "./SessionWatchControls";
import "./session-watch.css";

const activityTime = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" });
const activityFallback = {
  user: "You Sent a Message",
  assistant: "Agent Shared an Update",
  system: "Session Updated",
};

export function ItemTranscript({ target }: { target: ScopedThreadRef }) {
  const state = useEnvironmentThread(target.environmentId, target.threadId);
  const data = Option.getOrNull(state.data);
  const thread = data?.thread.id === target.threadId ? data : null;
  const shell = useThreadShell(target);
  const error = Option.getOrNull(state.error);
  const work = {
    target,
    projection: thread,
    live: state.status === "live" && !error,
    pendingAccess: !!shell?.source.pendingAccessRequest,
  };
  const status = workStatus(work);
  const sessionKey = JSON.stringify([target.environmentId, target.threadId]);
  return (
    <section aria-label="Session Watch" className="calm-page calm-watch">
      <div className="watch-head">
        <div>
          <h2 className="calm-heading">
            {titleCaseLabel(calmText(thread?.thread.title, "Session"))}
          </h2>
          {thread && (
            <p className="calm-summary" role="status" data-running={status === "Working"}>
              {currentActivity(work) ?? (status === "Disconnected" ? "Saved Transcript" : status)}
            </p>
          )}
        </div>
        <div className="calm-actions">
          {canStopSession(work, status) && <SessionStopButton key={sessionKey} target={target} />}
          <Link
            className="calm-link"
            to="/$environmentId/$threadId"
            params={buildThreadRouteParams(target)}
            onClick={() => useWorkbenchStore.getState().setMode("thread")}
          >
            Full Transcript
          </Link>
        </div>
      </div>
      {thread && (
        <>
          <section aria-label="Live Activity">
            {thread.messages.length === 0 ? (
              <p className="calm-summary">No Messages Yet</p>
            ) : (
              <ol className="watch-activity">
                {thread.messages.slice(-3).map((message) => (
                  <Activity key={message.id} message={message} />
                ))}
              </ol>
            )}
          </section>
          <SessionWatchControls
            key={sessionKey}
            target={target}
            projection={thread}
            status={status}
          />
        </>
      )}
      {error && (
        <div role="alert">
          <p>This session could not be loaded.</p>
          <details>
            <summary>Technical Details</summary>
            <pre>{error}</pre>
          </details>
        </div>
      )}
      {!thread && !error && (
        <p role="status">
          {state.status === "deleted" ? "Session Unavailable" : "Loading Transcript…"}
        </p>
      )}
      {thread && thread.messages.length > 0 && (
        <History key={sessionKey} messages={thread.messages} />
      )}
    </section>
  );
}

type Messages = OrchestrationV2ThreadProjection["messages"];
const Activity = memo(function Activity({ message }: { message: Messages[number] }) {
  const text = calmText(message.text, activityFallback[message.role]);
  const at = DateTime.toDateUtc(message.createdAt);
  return (
    <li>
      <div className="watch-meta">
        <strong>
          {message.role === "user" ? "You" : message.role === "assistant" ? "Agent" : "System"}
        </strong>
        <time dateTime={at.toISOString()} aria-label={at.toLocaleString()}>
          {activityTime.format(at)}
        </time>
      </div>
      <p>{text.length > 360 ? text.slice(0, 360) + "…" : text}</p>
    </li>
  );
});

function History({ messages }: { messages: Messages }) {
  const [open, setOpen] = useState(false);
  const [count, setCount] = useState(12);
  return (
    <details
      className="watch-history"
      onToggle={(event) => {
        setOpen(event.currentTarget.open);
        if (!event.currentTarget.open) setCount(12);
      }}
    >
      <summary>Technical Details</summary>
      {open && (
        <>
          {messages
            .slice(-count)
            .toReversed()
            .map((message) => (
              <article key={message.id} className="my-3">
                <strong className="capitalize">{message.role}</strong>
                <p className="whitespace-pre-wrap break-words">{message.text}</p>
              </article>
            ))}
          {messages.length > count && (
            <button type="button" onClick={() => setCount((n) => n + 12)}>
              Show Earlier Messages
            </button>
          )}
        </>
      )}
    </details>
  );
}
