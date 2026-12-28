import { useCallback } from "react";
import type { ProjectId, ScopedThreadRef } from "@t3tools/contracts";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { threadEnvironment } from "../state/threads";
import { useAtomCommand } from "../state/use-atom-command";
import { stackedThreadToast, toastManager } from "../components/ui/toast";

export function useMoveThreadToProject() {
  const updateMetadata = useAtomCommand(threadEnvironment.updateMetadata, { reportFailure: false });
  return useCallback(
    async (
      threadRef: ScopedThreadRef,
      targetProjectId: ProjectId,
      options?: { readonly currentProjectId?: ProjectId; readonly targetLabel?: string },
    ) => {
      if (options?.currentProjectId === targetProjectId) return;
      const result = await updateMetadata({
        environmentId: threadRef.environmentId,
        input: { threadId: threadRef.threadId, projectId: targetProjectId },
      });
      if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
        const error = squashAtomCommandFailure(result);
        toastManager.add(
          stackedThreadToast({
            type: "error",
            title: "Failed to move thread",
            description: error instanceof Error ? error.message : "An error occurred.",
          }),
        );
        return;
      }
      if (result._tag === "Success" && options?.targetLabel) {
        toastManager.add(
          stackedThreadToast({
            type: "success",
            title: `Moved to ${options.targetLabel}`,
          }),
        );
      }
    },
    [updateMetadata],
  );
}
