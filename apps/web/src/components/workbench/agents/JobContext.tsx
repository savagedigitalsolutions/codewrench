/* oxlint-disable shadcn/no-unknown-classes -- Shared job facts use calm-decision.css. */
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { DirectorItem, EnvironmentId } from "@t3tools/contracts";
import { useProject, useThreadShell } from "../../../state/entities";
import { useNowMinute } from "../../../hooks/useNowMinute";
import { useEnvironment } from "../../../state/environments";
import { agentName } from "../agentTasks.logic";
import type { AgentProfile } from "../workbenchPreferences";
import { calmText, decisionAge } from "./calmInbox.logic";

export function JobContext({
  item,
  environmentId,
  profiles,
  nowMs,
  verification,
}: {
  item: DirectorItem;
  environmentId: EnvironmentId | null;
  profiles: ReadonlyMap<string, AgentProfile>;
  nowMs: number | undefined;
  verification?: string | undefined;
}) {
  const host = useEnvironment(environmentId);
  const thread = useThreadShell(
    environmentId && item.threadId ? scopeThreadRef(environmentId, item.threadId) : null,
  );
  const projectId = item.projectId ?? thread?.projectId;
  const project = useProject(
    environmentId && projectId ? scopeProjectRef(environmentId, projectId) : null,
  );
  const worker = item.laneAgentId ? profiles.get(item.laneAgentId) : null;
  const minute = useNowMinute(nowMs === undefined);
  const age = item.questionFirstAskedAt
    ? decisionAge(item.questionFirstAskedAt, nowMs ?? Date.parse(minute + ":00Z"))
    : null;
  const pullRequests = new Set(
    item.acceptance.flatMap((spec) =>
      spec.kind === "pr_merged" &&
      /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+$/u.test(spec.target.trim())
        ? [spec.target.trim()]
        : [],
    ),
  );
  const checked = calmText(verification ?? item.directorChecked, "");
  return (
    <>
      <dl className="calm-job-facts">
        <dt>Agent</dt>
        <dd>{worker ? agentName(worker.name) : (item.laneAgentId ?? "Unassigned")}</dd>
        <dt>Project</dt>
        <dd>{project?.title || projectId || "Unknown"}</dd>
        <dt>Host</dt>
        <dd>{host?.label || environmentId || "Unknown"}</dd>
        {thread?.branch && (
          <>
            <dt>Branch</dt>
            <dd>{thread.branch}</dd>
          </>
        )}
        <dt>Job ID</dt>
        <dd>{item.id}</dd>
        {item.state === "needs_owner" && (
          <>
            <dt>First Asked</dt>
            <dd>
              {age ?? "Unknown"}
              {(item.questionTimesAsked ?? 1) > 1 && <> · Asked {item.questionTimesAsked} Times</>}
            </dd>
          </>
        )}
      </dl>
      <section>
        <h3>Latest Director Check</h3>
        <p>{checked || "No verified step recorded."}</p>
      </section>
      {pullRequests.size > 0 && (
        <section>
          <h3>Linked Pull Requests</h3>
          {Array.from(pullRequests).map((url) => (
            <a key={url} className="calm-job-proof" href={url} target="_blank" rel="noreferrer">
              {url.slice("https://github.com/".length).replace("/pull/", " #")}
            </a>
          ))}
        </section>
      )}
    </>
  );
}
