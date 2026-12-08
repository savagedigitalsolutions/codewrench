import type {
  AutoPilotAccountView,
  EnvironmentId,
  ModelSelection,
  RoutingDecision,
  RoutingPrediction,
  ServerConfig,
  ThreadId,
} from "@t3tools/contracts";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";

const DRAFT_PREVIEW_DEBOUNCE_MS = 350;

export interface ThreadRoutingPreviewState {
  readonly supported: boolean;
  readonly predicted: RoutingPrediction | null;
  readonly decisionsByMessageId: ReadonlyMap<string, RoutingDecision>;
  readonly autoPilotAccounts: ReadonlyArray<AutoPilotAccountView>;
  readonly refresh: () => void;
}

const EMPTY_DECISIONS = new Map<string, RoutingDecision>();
const EMPTY_ACCOUNTS: ReadonlyArray<AutoPilotAccountView> = [];

/**
 * Fetches Auto-Pilot routing predictions, per-message thread routing/failover
 * decisions, and live account allowance states for a thread or new-task draft.
 */
export function useThreadRoutingPreview(input: {
  readonly environmentId: EnvironmentId | null | undefined;
  readonly serverConfig: ServerConfig | null | undefined;
  readonly threadId?: ThreadId | null | undefined;
  readonly cwd?: string | null | undefined;
  readonly modelSelection?: ModelSelection | null | undefined;
  readonly draftText?: string | undefined;
  readonly active?: boolean | undefined;
  /** Bump when the thread sends/finishes a turn so new decisions load promptly. */
  readonly refreshKey?: string | number | null | undefined;
}): ThreadRoutingPreviewState {
  const routingPreview = useAtomCommand(serverEnvironment.routingPreview, {
    reportFailure: false,
  });
  const supported =
    Boolean(input.environmentId) &&
    input.serverConfig?.environment.capabilities.routingPreview === true;
  const enabled = supported && input.active !== false;

  const [snapshot, setSnapshot] = useState<{
    readonly scopeKey: string;
    readonly predicted: RoutingPrediction | null;
    readonly threadDecisions: ReadonlyArray<RoutingDecision>;
    readonly autoPilotAccounts: ReadonlyArray<AutoPilotAccountView>;
  } | null>(null);
  const [manualTick, setManualTick] = useState(0);

  const requestIdRef = useRef(0);
  const trimmedDraft = (input.draftText ?? "").trim();
  const [debouncedDraftText, setDebouncedDraftText] = useState(trimmedDraft);

  useEffect(() => {
    if (!enabled) {
      return;
    }
    const timer = setTimeout(
      () => {
        setDebouncedDraftText(trimmedDraft);
      },
      trimmedDraft.length === 0 ? 0 : DRAFT_PREVIEW_DEBOUNCE_MS,
    );
    return () => clearTimeout(timer);
  }, [enabled, trimmedDraft]);

  const modelSelectionKey = input.modelSelection
    ? JSON.stringify([
        input.modelSelection.instanceId,
        input.modelSelection.model,
        input.modelSelection.options ?? [],
      ])
    : "";
  const routingMode = input.serverConfig?.settings?.routingMode ?? "manual";
  const scopeKey = `${input.environmentId ?? ""}:${input.threadId ?? ""}`;
  const effectiveTask = trimmedDraft.length === 0 ? "" : debouncedDraftText;

  const refresh = useCallback(() => {
    setManualTick((tick) => tick + 1);
  }, []);

  const requestKey = `${scopeKey}|${routingMode ?? ""}|${modelSelectionKey}|${String(input.refreshKey ?? "")}|${manualTick}`;

  useEffect(() => {
    if (!enabled || !input.environmentId || !requestKey) {
      return;
    }

    const requestId = ++requestIdRef.current;
    let cancelled = false;

    void routingPreview({
      environmentId: input.environmentId,
      input: {
        instanceId: input.modelSelection?.instanceId ?? null,
        cwd: input.cwd ?? null,
        task: effectiveTask,
        ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
        ...(input.threadId ? { threadId: input.threadId } : {}),
      },
    })
      .then((response) => {
        if (cancelled || requestId !== requestIdRef.current) return;
        if (response._tag !== "Success") return;
        setSnapshot({
          scopeKey,
          predicted: response.value.predicted ?? null,
          threadDecisions: response.value.threadDecisions ?? [],
          autoPilotAccounts: response.value.autoPilot?.accounts ?? EMPTY_ACCOUNTS,
        });
      })
      .catch(() => {
        // Best-effort preview; keep prior state on transient network failure.
      });

    return () => {
      cancelled = true;
    };
  }, [
    effectiveTask,
    enabled,
    input.cwd,
    input.environmentId,
    input.modelSelection,
    input.threadId,
    requestKey,
    routingPreview,
    scopeKey,
  ]);

  const activeSnapshot = enabled && snapshot?.scopeKey === scopeKey ? snapshot : null;
  const threadDecisions = activeSnapshot?.threadDecisions;

  const decisionsByMessageId = useMemo(() => {
    if (!threadDecisions || threadDecisions.length === 0) return EMPTY_DECISIONS;
    const map = new Map<string, RoutingDecision>();
    for (const decision of threadDecisions) {
      if (!decision.messageId) continue;
      const existing = map.get(decision.messageId);
      if (!existing || existing.decidedAt <= decision.decidedAt) {
        map.set(decision.messageId, decision);
      }
    }
    return map;
  }, [threadDecisions]);

  return {
    supported,
    predicted: activeSnapshot?.predicted ?? null,
    decisionsByMessageId,
    autoPilotAccounts: activeSnapshot?.autoPilotAccounts ?? EMPTY_ACCOUNTS,
    refresh,
  };
}
