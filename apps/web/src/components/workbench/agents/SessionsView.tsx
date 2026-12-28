/* oxlint-disable shadcn/no-unknown-classes -- The shared Calm Inbox classes are defined in workbench.css. */
import { useNowMinute } from "../../../hooks/useNowMinute";
import { sessionAge } from "@t3tools/shared/calmInbox";
import { ThreadId, type EnvironmentId } from "@t3tools/contracts";
import { useId, useMemo, useState } from "react";

import { Button } from "../../ui/button";
import { AgentAvatar } from "../AgentAvatar";
import type { OpenTarget } from "../AgentTaskCard";
import { ItemWatchButton } from "../AgentWatch";
import type { AgentProfile } from "../workbenchPreferences";
import { calmText, titleCaseLabel } from "./calmInbox.logic";
import { SessionStopButton } from "./SessionStopButton";
import { useDirectorSessions, type DirectorSession } from "./useDirectorSessions";

const groups = [
  ["waiting", "Waiting on You"],
  ["running", "Running"],
  ["stopped", "Stopped Mid-Work"],
  ["finished", "Recently Finished"],
] as const;
const filters = [
  ["all", "All"],
  ["agent", "Started by Agents"],
  ["you", "Started by You"],
] as const;

/** All sessions on the selected environment, including conversations started by the owner. */
export function SessionsView({
  environmentId,
  profiles,
  companyIds,
  onOpen,
  onAnswerBoardItem,
}: {
  environmentId: EnvironmentId | null;
  profiles: ReadonlyMap<string, AgentProfile>;
  /** Agent IDs in the selected company; null includes personal sessions. */
  companyIds: ReadonlySet<string> | null;
  onOpen: (target: OpenTarget, agentId: string | null) => void;
  onAnswerBoardItem?: (itemId: string) => boolean;
}) {
  const id = useId();
  const now = Date.parse(useNowMinute() + ":00Z");
  const [finishedLimit, setFinishedLimit] = useState(12);
  const [filter, setFilter] = useState<(typeof filters)[number][0]>("all");
  const sessions = useDirectorSessions(environmentId, filter === "agent" ? "agents" : "all");
  const shown = useMemo(
    () =>
      sessions.sessions.filter(
        (session) =>
          (filter === "all" || session.startedBy === filter) &&
          (companyIds === null || (session.agentId !== null && companyIds.has(session.agentId))),
      ),
    [sessions.sessions, filter, companyIds],
  );
  return (
    <section data-wb-sessions="" className="calm-page" aria-labelledby={`${id}-heading`}>
      <header>
        <h1 className="calm-heading" id={`${id}-heading`}>
          Sessions
        </h1>
        <div className="calm-actions" role="group" aria-label="Started By">
          {filters.map(([value, label]) => (
            <Button
              key={value}
              size="sm"
              variant={filter === value ? "secondary" : "ghost"}
              aria-pressed={filter === value}
              onClick={() => setFilter(value)}
            >
              {label}
            </Button>
          ))}
        </div>
      </header>
      {!environmentId ? (
        <p className="calm-empty">Connect an environment to see its sessions.</p>
      ) : (
        <>
          {sessions.loading && (
            <p className="calm-empty" role="status">
              Loading Sessions…
            </p>
          )}
          {sessions.error && (
            <div role="alert">
              <p>Sessions could not be loaded.</p>
              <Button size="sm" variant="outline" onClick={sessions.refresh}>
                Try Again
              </Button>
              <details>
                <summary>Technical Details</summary>
                <pre>{sessions.error}</pre>
              </details>
            </div>
          )}
          {sessions.feedback && <p role="status">{sessions.feedback}</p>}
          {sessions.technical && (
            <details>
              <summary>Technical Details</summary>
              <pre>{sessions.technical}</pre>
            </details>
          )}
          {!sessions.loading && !sessions.error && shown.length === 0 && (
            <p className="calm-empty">No sessions match these filters.</p>
          )}
          {groups.map(([group, label]) => {
            const rows = shown.filter((session) => session.group === group);
            if (!rows.length) return null;
            const more = group === "finished" && rows.length > finishedLimit;
            const page = more ? rows.slice(0, finishedLimit) : rows;
            return (
              <section
                data-group={group}
                key={group}
                className="calm-section"
                aria-labelledby={`${id}-${group}`}
              >
                <div className="calm-section-head">
                  <h2 id={`${id}-${group}`}>{label}</h2>
                  <span className="calm-count">{rows.length}</span>
                  {group === "finished" && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={sessions.pending !== null}
                      onClick={() =>
                        void sessions.archiveAll(rows.map((session) => session.threadId))
                      }
                    >
                      {sessions.pending === "archive-all"
                        ? "Archiving…"
                        : more
                          ? `Archive All ${rows.length}`
                          : "Archive All"}
                    </Button>
                  )}
                </div>
                <ul>
                  {page.map((session) => {
                    const profile = session.agentId ? profiles.get(session.agentId) : undefined;
                    const target = { environmentId, threadId: ThreadId.make(session.threadId) };
                    const open = () => onOpen(target, session.agentId);
                    const busy = sessions.pending !== null;
                    const title = titleCaseLabel(calmText(session.title, "Untitled Session"));
                    return (
                      <li className="calm-row" key={`${environmentId}:${session.threadId}`}>
                        {profile && <AgentAvatar agent={profile} size={32} />}
                        <button type="button" className="calm-copy" onClick={open}>
                          <strong>{title}</strong>
                          <small>
                            {sessionDescription(session, profile)}{" "}
                            <time
                              dateTime={session.lastActivity}
                              aria-label={new Date(session.lastActivity).toLocaleString()}
                            >
                              {" "}
                              · {sessionAge(session.lastActivity, now)}
                            </time>
                          </small>
                        </button>
                        <div className="calm-actions">
                          {group === "stopped" && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              onClick={() => void sessions.act(session.threadId, "resume")}
                            >
                              Resume
                            </Button>
                          )}
                          {group === "waiting" && (
                            <Button
                              size="sm"
                              onClick={() => {
                                if (
                                  session.itemId &&
                                  session.pendingRequests.length === 0 &&
                                  onAnswerBoardItem?.(session.itemId)
                                )
                                  return;
                                open();
                              }}
                            >
                              Answer
                            </Button>
                          )}
                          {group === "running" && (
                            <>
                              <ItemWatchButton {...target} />
                              <SessionStopButton target={target} onStopped={sessions.refresh} />
                            </>
                          )}
                          {group === "finished" && (
                            <Button size="sm" variant="ghost" onClick={open}>
                              Open
                            </Button>
                          )}
                          {group === "stopped" && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={busy}
                              onClick={() => void sessions.act(session.threadId, "archive")}
                            >
                              Archive
                            </Button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ul>
                {more && (
                  <Button variant="ghost" size="lg" onClick={() => setFinishedLimit((n) => n + 12)}>
                    Show More Finished Sessions
                  </Button>
                )}
              </section>
            );
          })}
        </>
      )}
    </section>
  );
}

function sessionDescription(session: DirectorSession, profile: AgentProfile | undefined) {
  const owner = profile
    ? calmText(profile.name, "Agent")
    : session.startedBy === "you"
      ? "Your Session"
      : "Agent Session";
  return [
    owner,
    profile && session.startedBy === "you" ? "Started by You" : "",
    calmText(session.modelLabel, ""),
  ]
    .filter(Boolean)
    .join(" · ");
}
