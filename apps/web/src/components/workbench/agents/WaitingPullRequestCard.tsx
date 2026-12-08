import type { DirectorWaitingPullRequest, EnvironmentId, PullRequestRef } from "@t3tools/contracts";
import { ExternalLink } from "lucide-react";
import { useState } from "react";

import { useOpenLink } from "../../../browser/useOpenLink";
import { usePullRequestPreviewTarget } from "../../../lib/openPullRequestLink";
import { useServerConfigs } from "../../../state/entities";
import { pullRequestEnvironment } from "../../../state/pullRequests";
import { useEnvironmentQuery } from "../../../state/query";
import {
  allowedPullRequestMergeMethods,
  resolveSelectedMergeMethod,
  resolveThreadPanelPullRequestAction,
} from "../../pullRequest/pullRequestDetail.logic";
import { usePullRequestActionRunner } from "../../pullRequest/usePullRequestActions";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../../ui/alert-dialog";
import { Button } from "../../ui/button";
import { waitingPullRequestMerge } from "./waitingPullRequest.logic";

/**
 * A pull request that waits on the owner. Open sends it to the browser. Merge is offered when a
 * project here is checked out from its repository, and goes through the same host action and the
 * same checks as the thread panel's Merge.
 */
export function WaitingPullRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly pr: DirectorWaitingPullRequest;
  readonly calm?: boolean;
}) {
  const { environmentId, pr } = props;
  const openLink = useOpenLink(null);
  const target = usePullRequestPreviewTarget(environmentId, pr.url);
  const [confirming, setConfirming] = useState(false);
  const [merged, setMerged] = useState(false);
  return (
    <div
      className={props.calm ? "grid gap-2" : undefined}
      data-wb-task-card={props.calm ? undefined : ""}
      data-wb-task-section="needs-you"
    >
      <div data-wb-task-card-head="">
        <span data-wb-board-text="">
          <strong>{pr.title}</strong>
          <small>
            {merged ? "Merged" : "Pull request waits on you"} · {pr.repo} #{pr.number}
          </small>
        </span>
      </div>
      <div data-wb-task-actions="">
        <Button
          size="sm"
          variant="outline"
          aria-label={`Open pull request #${pr.number}`}
          onClick={() => void openLink(pr.url)}
        >
          <ExternalLink aria-hidden />
          Open
        </Button>
        {target !== null && !merged && (
          <Button
            size="sm"
            aria-label={`Merge pull request #${pr.number}`}
            onClick={() => setConfirming(true)}
          >
            Merge
          </Button>
        )}
      </div>
      {target !== null && confirming && (
        <MergeDialog
          environmentId={environmentId}
          reference={target.input}
          number={pr.number}
          calm={props.calm}
          onClose={() => setConfirming(false)}
          onMerged={() => setMerged(true)}
        />
      )}
    </div>
  );
}

/** Reads the pull request from the host only once Merge is pressed, then asks before merging. */
function MergeDialog(props: {
  readonly environmentId: EnvironmentId;
  readonly reference: PullRequestRef;
  readonly number: number;
  readonly onClose: () => void;
  readonly onMerged: () => void;
  readonly calm?: boolean | undefined;
}) {
  const { environmentId, reference } = props;
  const supportsChecks =
    useServerConfigs().get(environmentId)?.environment.capabilities.pullRequestChecks === true;
  const detailQuery = useEnvironmentQuery(
    pullRequestEnvironment.detail({ environmentId, input: { ...reference, allowStale: false } }),
  );
  const checksQuery = useEnvironmentQuery(
    supportsChecks && detailQuery.data !== null
      ? pullRequestEnvironment.checks({ environmentId, input: reference })
      : null,
  );
  const detail =
    detailQuery.data === null
      ? null
      : checksQuery.data !== null
        ? { ...detailQuery.data, ...checksQuery.data }
        : detailQuery.data;
  const { actionPending, perform } = usePullRequestActionRunner({
    environmentId,
    reference,
    onSuccess: props.onMerged,
    ...(props.calm ? { formatFailure: (_message: string, fallback: string) => fallback } : {}),
  });
  const method = resolveSelectedMergeMethod(allowedPullRequestMergeMethods(detail), "merge");
  const merge = waitingPullRequestMerge({
    loading:
      (detailQuery.data === null && detailQuery.error === null) ||
      (supportsChecks && detailQuery.data !== null && checksQuery.isPending),
    error: detailQuery.error,
    state: detail?.state ?? null,
    action: resolveThreadPanelPullRequestAction(detail),
  });
  return (
    <AlertDialog open onOpenChange={(open) => !open && props.onClose()}>
      <AlertDialogPopup>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {props.calm ? "Merge Pull Request" : "Merge pull request"} #{props.number}?
          </AlertDialogTitle>
          <AlertDialogDescription>
            {merge.text}
            {merge.ready ? ` This merges it using ${method}.` : ""}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogClose render={<Button variant="outline" size="sm" />}>
            Cancel
          </AlertDialogClose>
          <Button
            size="sm"
            disabled={!merge.ready || actionPending}
            onClick={() => {
              props.onClose();
              void perform("merge", method);
            }}
          >
            Merge
          </Button>
        </AlertDialogFooter>
      </AlertDialogPopup>
    </AlertDialog>
  );
}
