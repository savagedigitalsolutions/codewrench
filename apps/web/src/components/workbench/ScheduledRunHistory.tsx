import {
  SCHEDULED_TASK_RUNS_LIMIT,
  type EnvironmentId,
  type ScheduledTaskRunRecord,
} from "@t3tools/contracts";
import { useState } from "react";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { formatRelativeTimeLabel } from "../../timestampFormat";
import { Button } from "../ui/button";
import { formatRunDuration } from "./agentAccounts.logic";

const STATUS_LABEL: Readonly<Record<ScheduledTaskRunRecord["status"], string>> = {
  queued: "Waiting to start",
  running: "Running",
  completed: "Finished",
  failed: "Failed",
  interrupted: "Stopped",
  cancelled: "Cancelled",
};

function RunList({
  environmentId,
  taskId,
  onOpen,
}: {
  environmentId: EnvironmentId;
  taskId: string;
  onOpen: (threadId: string) => void;
}) {
  const query = useEnvironmentQuery(
    serverEnvironment.scheduledTaskRunsQuery({ environmentId, input: { taskId } }),
  );
  if (query.error)
    return (
      <p role="alert" data-wb-task-error="">
        Could not load the runs. {query.error}{" "}
        <button type="button" data-wb-link="" onClick={() => query.refresh()}>
          Try again
        </button>
      </p>
    );
  if (query.data === null)
    return (
      <p data-wb-task-hint="" role="status">
        Loading runs…
      </p>
    );
  if (query.data.runs.length === 0) return <p data-wb-task-hint="">It has not run yet.</p>;
  return (
    <ol data-wb-run-list="">
      {query.data.runs.map((run) => (
        <li key={run.id} data-wb-run="" data-wb-run-status={run.status}>
          <span data-wb-run-status-label="">{STATUS_LABEL[run.status]}</span>
          <span data-wb-run-when="">
            <time dateTime={run.startedAt}>{formatRelativeTimeLabel(run.startedAt)}</time>
            {run.durationMs !== null && ` · took ${formatRunDuration(run.durationMs)}`}
          </span>
          <Button
            variant="ghost"
            size="xs"
            aria-label={`Open the run from ${formatRelativeTimeLabel(run.startedAt)}`}
            onClick={() => onOpen(run.threadId)}
          >
            Open
          </Button>
        </li>
      ))}
    </ol>
  );
}

/**
 * A schedule's or goal's last runs, read only when expanded: what happened, when, how long it
 * took, and the conversation each run happened in.
 */
export function ScheduledRunHistory({
  environmentId,
  taskId,
  onOpen,
}: {
  environmentId: EnvironmentId;
  taskId: string;
  onOpen: (threadId: string) => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <div data-wb-run-history="">
      <button
        type="button"
        data-wb-link=""
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        {open ? "Hide runs" : `Show last ${SCHEDULED_TASK_RUNS_LIMIT} runs`}
      </button>
      {open && <RunList environmentId={environmentId} taskId={taskId} onOpen={onOpen} />}
    </div>
  );
}
