import { accountLabel } from "@t3tools/shared/accountMeters";
import { useEnvironmentSettings } from "../../hooks/useSettings";
import { useServerConfigs } from "../../state/entities";
import { useEffect, useRef, useState } from "react";
import type {
  EnvironmentId,
  ModelSelection,
  ProviderInstanceId,
  RoutingPrediction,
  ScopedThreadRef,
} from "@t3tools/contracts";
import { serverEnvironment } from "../../state/server";
import { DraftId, useComposerDraftStore } from "../../composerDraftStore";
import { useAtomCommand } from "../../state/use-atom-command";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import {
  createDebouncedRunner,
  forecastLine,
  isAutoSelection,
  modelLabel,
  selectionEffort,
} from "./routingForecast.logic";

/**
 * A muted line beside the Auto-Pilot control saying which model Auto-Pilot will start a new thread on (or
 * that an existing thread keeps its own — or where Auto-Pilot will move it when its current account is
 * depleted). It watches the draft itself, so the line follows typing and model changes without
 * re-rendering the whole chat; the server is asked once typing pauses.
 */
export function RoutingForecast({
  environmentId,
  instanceId,
  cwd,
  newThread,
  draftTarget,
  getModelSelection,
  getTask,
}: {
  environmentId: EnvironmentId;
  instanceId: ProviderInstanceId | null;
  cwd: string | null;
  newThread: boolean;
  draftTarget: ScopedThreadRef | DraftId;
  getModelSelection: () => ModelSelection | undefined;
  getTask: () => string;
}) {
  const settings = useEnvironmentSettings(environmentId);
  const providers = useServerConfigs().get(environmentId)?.providers ?? [];
  const preview = useAtomCommand(serverEnvironment.routingPreview, { reportFailure: false });
  const [predictedState, setPredictedState] = useState<{
    readonly targetKey: string;
    readonly value: RoutingPrediction | null;
  } | null>(null);
  const lastKey = useRef<string | null>(null);
  // The getters are new functions on every render; reading them through a ref keeps the
  // debounce from restarting on renders that did not change the draft.
  const getters = useRef({ getModelSelection, getTask });
  useEffect(() => {
    getters.current = { getModelSelection, getTask };
  });
  // Any edit to the draft (text or model) gives a new object, which restarts the wait.
  const draft = useComposerDraftStore((store) => store.getComposerDraft(draftTarget));
  const on = settings.routingMode === "automatic";
  const selection = getModelSelection();
  const selectionKey = JSON.stringify(selection ?? null);
  const threadId =
    !newThread && typeof draftTarget === "object" && "threadId" in draftTarget
      ? draftTarget.threadId
      : undefined;
  const targetKey =
    typeof draftTarget === "string"
      ? draftTarget
      : `${draftTarget.environmentId}:${draftTarget.threadId}`;
  const auto = !newThread
    ? !draft?.modelSelectionExplicit
    : !draft?.modelSelectionExplicit &&
      isAutoSelection({
        mode: settings.routingMode,
        selection,
        defaultSelection: settings.defaultModelSelection,
      });
  const currentProvider = selection
    ? providers.find((provider) => provider.instanceId === selection.instanceId)
    : undefined;
  const providerQuotaKey = currentProvider
    ? `${currentProvider.status}:${currentProvider.availability ?? ""}:${currentProvider.usageLimits?.checkedAt ?? ""}:${currentProvider.usageLimits?.windows.map((window) => window.usedPercent).join(",") ?? ""}`
    : "";
  const shouldFetch = on && (newThread || auto);
  const draftTrigger = `${draft?.prompt ?? ""}:${draft?.modelSelectionExplicit ? "1" : "0"}:${selectionKey}`;
  useEffect(() => {
    // New threads always preview; existing Auto threads preview so the line reflects an upcoming
    // move off a depleted account instead of claiming the thread will stay on it.
    if (!shouldFetch) {
      lastKey.current = null;
      return;
    }
    let live = true;
    const runner = createDebouncedRunner(() => {
      const modelSelection = getters.current.getModelSelection();
      if (!modelSelection) return;
      const task = getters.current.getTask().slice(0, 4_000);
      const key = JSON.stringify([
        targetKey,
        draftTrigger,
        task,
        modelSelection,
        cwd,
        threadId ?? null,
        providerQuotaKey,
      ]);
      if (key === lastKey.current) return;
      lastKey.current = key;
      void preview({
        environmentId,
        input: {
          instanceId,
          cwd,
          task,
          modelSelection,
          ...(threadId ? { threadId } : {}),
          includeAnalytics: false,
        },
      }).then(
        (response) => {
          if (!live) return;
          if (response._tag === "Success") {
            setPredictedState({ targetKey, value: response.value.predicted ?? null });
          } else {
            lastKey.current = null;
          }
        },
        () => {
          if (live) lastKey.current = null;
        },
      );
    });
    runner.schedule();
    // Sending clears the draft, which re-runs this effect: the wait is dropped and any answer
    // still on its way is ignored.
    return () => {
      live = false;
      runner.cancel();
    };
  }, [
    shouldFetch,
    threadId,
    targetKey,
    draftTrigger,
    providerQuotaKey,
    environmentId,
    instanceId,
    cwd,
    preview,
  ]);
  const predicted =
    shouldFetch && predictedState?.targetKey === targetKey ? predictedState.value : null;
  const line = forecastLine({
    mode: settings.routingMode,
    newThread,
    predicted,
    auto,
    current: selection
      ? {
          name: modelLabel(providers, selection),
          effort: selectionEffort(selection),
          account: accountLabel(
            selection.instanceId,
            providers.find((p) => p.instanceId === selection.instanceId)?.displayName,
          ),
        }
      : null,
  });
  if (!line) return null;
  return (
    <Tooltip>
      <TooltipTrigger
        render={<span data-wb-routing-forecast="" role="status" aria-live="polite" />}
      >
        {line}
      </TooltipTrigger>
      <TooltipPopup>{line}</TooltipPopup>
    </Tooltip>
  );
}
