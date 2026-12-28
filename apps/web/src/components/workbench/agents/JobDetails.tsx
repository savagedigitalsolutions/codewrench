/* oxlint-disable shadcn/no-unknown-classes -- Shared Today sheet styles live in calm-decision.css. */
import type { DirectorBoard, DirectorItem, EnvironmentId } from "@t3tools/contracts";
import { ITEM_STATE_LABEL, holdLabel } from "@t3tools/shared/director2Board";
import { firstLine, stuckReason } from "@t3tools/shared/directorStatus";
import { Button } from "../../ui/button";
import { SheetDescription, SheetHeader, SheetTitle } from "../../ui/sheet";
import { JobContext } from "./JobContext";
import type { AgentProfile } from "../workbenchPreferences";
import { calmText, titleCaseLabel } from "./calmInbox.logic";

const checks = {
  command: "Command Check",
  pr_merged: "Pull Request Merge",
  screenshot: "Screenshot Review",
  file: "File Check",
  url: "Page Check",
  owner_approval: "Owner Approval",
  source_cleared: "Source Check",
} satisfies Record<DirectorItem["acceptance"][number]["kind"], string>;

// The kernel writes this event and the item revision together only on a passing evidence check.
// A manual closure, an old attempt or a worker report cannot establish the current result.
function verificationDetail(board: DirectorBoard | null, item: DirectorItem) {
  if (item.state !== "done") return;
  const event = board?.recentEvents.find(
    (event) =>
      event.itemId === item.id &&
      event.actor === "kernel" &&
      event.kind === "item.complete" &&
      event.at === item.updatedAt,
  );
  if (!event?.detail) return;
  try {
    const data: unknown = JSON.parse(event.detail);
    if (data && typeof data === "object" && "detail" in data && typeof data.detail === "string")
      return data.detail;
  } catch {
    return;
  }
}

export function JobDetails({
  board,
  environmentId,
  nowMs,
  itemId,
  profiles,
  onBack,
  onOpenThread,
  onShowWork,
}: {
  environmentId: EnvironmentId | null;
  nowMs: number;
  board: DirectorBoard | null;
  itemId: string;
  profiles: ReadonlyMap<string, AgentProfile>;
  onBack: () => void;
  onOpenThread: (threadId: string, agentId: string | null) => void;
  onShowWork: (agentId: string | null) => void;
}) {
  // Resolve against the current company scope on every update, even after a job changes sections.
  const item = board?.items.find((candidate) => candidate.id === itemId);
  if (!item)
    return (
      <div className="calm-decision-sheet">
        <SheetHeader>
          <SheetTitle>Work Unavailable</SheetTitle>
          <SheetDescription>This job is no longer visible on the current board.</SheetDescription>
        </SheetHeader>
        <div className="calm-decision-body">
          <Button onClick={onBack}>Back to Inbox</Button>
        </div>
      </div>
    );
  const outcome = board?.initiatives.find((candidate) => candidate.id === item.initiativeId);
  const blocker = stuckReason(item);
  const state = titleCaseLabel(ITEM_STATE_LABEL[item.state]);
  const step =
    item.state === "running"
      ? calmText(firstLine(item.liveRun?.step, 120), state)
      : item.state === "queued"
        ? (blocker?.reason ?? holdLabel(item.holdReason) ?? state)
        : state;
  // Requirements describe what to check. Closing a job does not prove each check passed.
  const evidence = new Map<string, number>();
  for (const spec of item.acceptance) {
    const label = checks[spec.kind];
    evidence.set(label, (evidence.get(label) ?? 0) + 1);
  }
  const threadId = item.threadId;
  return (
    <div className="calm-decision-sheet">
      <SheetHeader>
        <SheetTitle>{titleCaseLabel(calmText(item.title, "Work Details"))}</SheetTitle>
        <SheetDescription>
          {outcome ? titleCaseLabel(calmText(outcome.title, "Outcome")) : "No Linked Outcome"}
        </SheetDescription>
      </SheetHeader>
      <div className="calm-decision-body">
        <div>
          <h3>Current Step</h3>
          <p>{step}</p>
        </div>
        <JobContext
          verification={verificationDetail(board, item)}
          item={item}
          profiles={profiles}
          environmentId={environmentId}
          nowMs={nowMs}
        />
        <dl className="calm-job-facts">
          {item.state === "queued" &&
            item.nextAttemptAt &&
            Date.parse(item.nextAttemptAt) > nowMs && (
              <>
                <dt>Next Retry</dt>
                <dd>
                  <time dateTime={item.nextAttemptAt}>
                    {new Date(item.nextAttemptAt).toLocaleString("en-US", {
                      timeZone: "America/New_York",
                      month: "short",
                      day: "numeric",
                      hour: "numeric",
                      minute: "2-digit",
                      timeZoneName: "short",
                    })}
                  </time>
                </dd>
              </>
            )}
          <dt>Attempts</dt>
          <dd>
            {item.attempts} of {item.maxAttempts}
          </dd>
        </dl>
        <div>
          <h3>Required Evidence</h3>
          {item.acceptance.length ? (
            <ul>
              {Array.from(evidence).map(([label, count]) => (
                <li key={label}>
                  {label}
                  {count > 1 ? ` (×${count})` : ""}
                </li>
              ))}
            </ul>
          ) : (
            <p>No checks listed.</p>
          )}
        </div>
        <div className="calm-decision-options">
          {threadId && (
            <Button onClick={() => onOpenThread(threadId, item.laneAgentId)}>Open Thread</Button>
          )}
          <Button
            variant="outline"
            onClick={() => onShowWork(item.laneAgentId ?? item.requestedByAgentId ?? null)}
          >
            Browse Work
          </Button>
          <Button variant={threadId ? "ghost" : "default"} onClick={onBack}>
            Back to Inbox
          </Button>
        </div>
      </div>
    </div>
  );
}
