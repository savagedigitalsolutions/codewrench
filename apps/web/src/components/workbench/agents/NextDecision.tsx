import type { EnvironmentId } from "@t3tools/contracts";
import { useEffect, useRef, useState } from "react";
import { toastManager } from "../../ui/toast";
import { useWorkbenchStore } from "../workbenchStore";
import { useRequest, type DecisionRequest } from "./decisionRequest";
import { DecisionSheet, type DecisionSheetProps } from "./DecisionSheet";
import type { CalmInbox } from "./calmInbox.logic";

type Props = Omit<DecisionSheetProps, "entry" | "environmentId" | "onClose"> & {
  environmentId: EnvironmentId | null;
  decisions: CalmInbox["decisions"];
  loading: boolean;
  unavailable: boolean;
};

/** A sheet over the current view keeps its draft, selection, scroll and focus target mounted. */
export function NextDecision({ environmentId, decisions, loading, unavailable, ...props }: Props) {
  const [selected, setSelected] = useState<(DecisionRequest & { key: string }) | null>(null);
  useNextDecision(environmentId, decisions, loading, unavailable, setSelected);
  const company = useWorkbenchStore((s) => s.company);
  const entry =
    selected &&
    selected.company === company &&
    selected.environmentId === environmentId &&
    !unavailable
      ? decisions.find((candidate) => candidate.key === selected.key)
      : null;
  if (selected && !entry) setSelected(null);
  if (!entry || !environmentId) return null;
  return (
    <DecisionSheet
      key={entry.key}
      entry={entry}
      environmentId={environmentId}
      {...props}
      onClose={() => setSelected(null)}
    />
  );
}

export function useNextDecision(
  environmentId: EnvironmentId | null,
  decisions: Props["decisions"],
  loading: boolean,
  unavailable: boolean,
  open: (target: DecisionRequest & { key: string }) => void,
) {
  const pending = useRequest((state) => state.pending);
  const company = useWorkbenchStore((s) => s.company);
  const last = useRef<(DecisionRequest & { key: string }) | null>(null);
  useEffect(() => {
    if (!pending || pending !== useRequest.getState().pending) return;
    const inScope = pending.environmentId === environmentId && pending.company === company;
    if (inScope && loading && !unavailable) return;
    useRequest.setState({ pending: null });
    if (!inScope || unavailable || !environmentId) {
      toastManager.add({ type: "error", title: "Decision List Unavailable" });
      return;
    }
    if (document.querySelector('[data-slot="sheet-popup"][data-open], [role="alertdialog"]')) {
      toastManager.add({ type: "info", title: "Close the Current Panel First" });
      return;
    }
    const previous = last.current;
    const index =
      previous?.environmentId === environmentId && previous.company === company
        ? decisions.findIndex((entry) => entry.key === previous.key)
        : -1;
    const next = decisions[index + 1] ?? decisions[0];
    if (!next) {
      toastManager.add({ type: "info", title: "No Matching Decisions" });
      return;
    }
    last.current = { key: next.key, company, environmentId };
    open(last.current);
  }, [pending, environmentId, company, decisions, loading, unavailable, open]);
}
