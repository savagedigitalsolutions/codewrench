import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { findQuestionThread } from "@t3tools/client-runtime/state/session-status";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { useMemo, type ReactNode } from "react";

import { useThreadShells } from "../../state/entities";
import { buildThreadRouteParams } from "../../threadRoutes";
import { cn } from "~/lib/utils";

/**
 * The helper thread below `threadId` that holds the question behind its "Needs your input", or
 * null when the question is the thread's own (already on screen) or there is none. Subscribes to
 * every shell, so call it from small components, not ChatView.
 */
function useHelperQuestionThread(
  environmentId: EnvironmentId,
  threadId: ThreadId,
): { readonly id: ThreadId; readonly title: string } | null {
  const threadShells = useThreadShells();
  return useMemo(() => {
    const question = findQuestionThread(
      threadShells.filter((thread) => thread.environmentId === environmentId),
      threadId,
    );
    return question === null || question.id === threadId
      ? null
      : { id: question.id, title: question.title };
  }, [environmentId, threadId, threadShells]);
}

function useOpenThread(environmentId: EnvironmentId) {
  const navigate = useNavigate();
  return (threadId: ThreadId) =>
    void navigate({
      to: "/$environmentId/$threadId",
      params: buildThreadRouteParams(scopeThreadRef(environmentId, threadId)),
    });
}

/**
 * "Needs your input" that opens the question a helper asked. Falls back to `children` (the plain
 * label) when the question is this thread's own or cannot be found.
 */
export function HelperQuestionLink(props: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly label: string;
  /** The label's own look, so it reads as the status text it replaces. */
  readonly className: string;
  readonly children: ReactNode;
}) {
  const question = useHelperQuestionThread(props.environmentId, props.threadId);
  const openThread = useOpenThread(props.environmentId);
  if (question === null) return props.children;
  return (
    <button
      type="button"
      aria-label={`${props.label}: open the question in ${question.title}`}
      onClick={() => openThread(question.id)}
      className={cn(
        "truncate rounded-sm underline decoration-dotted underline-offset-4 outline-none hover:decoration-solid focus-visible:ring-2 focus-visible:ring-ring",
        props.className,
      )}
    >
      {props.label}
    </button>
  );
}
