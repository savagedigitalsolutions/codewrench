/* oxlint-disable shadcn/no-unknown-classes -- workbench.css and session-watch.css define these feature classes. */
import type { ScopedThreadRef } from "@t3tools/contracts";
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
  const thread = Option.getOrNull(state.data);
  const error = Option.getOrNull(state.error);
  return (
    <section aria-label="Session Watch" className="calm-page calm-watch">
      {thread && (
        <>
          <h2 className="calm-heading">
            {titleCaseLabel(calmText(thread.thread.title, "Session"))}
          </h2>
          <p className="calm-summary">
            {thread.runtimeRequests.some((request) => request.status === "pending")
              ? "Waiting on You"
              : thread.runs.some((run) => ["running", "starting", "preparing"].includes(run.status))
                ? "Working"
                : "No Work Running"}
          </p>
          <section className="calm-section" aria-label="Live Activity">
            <div className="calm-section-head">
              <h3>Live Activity</h3>
            </div>
            {thread.messages.length === 0 ? (
              <p className="calm-empty">No Messages Yet</p>
            ) : (
              <ol className="calm-list">
                {thread.messages.slice(-6).map((message) => {
                  const text = calmText(message.text, activityFallback[message.role]);
                  const at = DateTime.toDateUtc(message.createdAt);
                  return (
                    <li className="calm-row" key={message.id}>
                      <time
                        className="calm-count"
                        dateTime={at.toISOString()}
                        aria-label={at.toLocaleString()}
                      >
                        {activityTime.format(at)}
                      </time>
                      <div className="calm-copy">
                        <small>{text.length > 240 ? `${text.slice(0, 240)}…` : text}</small>
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </section>
          <SessionWatchControls
            key={`${target.environmentId}:${target.threadId}`}
            target={target}
            projection={thread}
          />
        </>
      )}
      <Link
        className="calm-link"
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(target)}
        onClick={() => useWorkbenchStore.getState().setMode("thread")}
      >
        Full Transcript
      </Link>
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
        <details className="calm-section">
          <summary>Technical Details</summary>
          {thread.messages
            .slice(-100)
            .toReversed()
            .map((message) => (
              <article key={message.id} className="my-3">
                <strong className="capitalize">{message.role}</strong>
                <p className="whitespace-pre-wrap break-words">{message.text}</p>
              </article>
            ))}
        </details>
      )}
    </section>
  );
}
