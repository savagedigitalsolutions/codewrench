import type { DirectorBoard, EnvironmentId, ThreadId } from "@t3tools/contracts";
import { scopeThreadRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import { outcomeChips, type OutcomeChip } from "@t3tools/shared/director2Board";
import { Check, Circle } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef } from "react";

import { setTimelineInsertions, type TimelineInsertedRow } from "../../chat/timelineInsertions";

/**
 * Confirms in the Director's own chat each outcome Owner added, by voice, typing or Today's box:
 * a chip at the moment it was added that names the items it became, and opens Today.
 */
export function useOutcomeChips({
  environmentId,
  directorThreadId,
  board,
  names,
  nowMs,
  onOpenToday,
}: {
  environmentId: EnvironmentId | null;
  directorThreadId: string | null;
  board: Pick<DirectorBoard, "initiatives" | "items"> | null | undefined;
  names: ReadonlyMap<string, string>;
  nowMs: number;
  onOpenToday: () => void;
}) {
  const chips = useMemo(
    () => (board ? outcomeChips(board, names, nowMs) : []),
    [board, names, nowMs],
  );
  const latest = useRef({ chips, onOpenToday });
  useLayoutEffect(() => {
    latest.current = { chips, onOpenToday };
  });
  const threadKey =
    environmentId && directorThreadId
      ? scopedThreadKey(scopeThreadRef(environmentId, directorThreadId as ThreadId))
      : null;
  const rows = useMemo(
    () =>
      chips.map((chip): TimelineInsertedRow => ({
        id: `director-outcome:${chip.initiativeId}`,
        createdAt: chip.createdAt,
        version: `${chip.label}|${chip.title}`,
      })),
    [chips],
  );
  useEffect(() => {
    if (threadKey === null) return;
    setTimelineInsertions(threadKey, {
      rows,
      render: (row) => {
        const chip = latest.current.chips.find(
          (entry) => `director-outcome:${entry.initiativeId}` === row.id,
        );
        return chip ? (
          <OutcomeChipRow chip={chip} onOpen={() => latest.current.onOpenToday()} />
        ) : null;
      },
    });
  }, [threadKey, rows]);
  useEffect(
    () => () => {
      if (threadKey !== null) setTimelineInsertions(threadKey, null);
    },
    [threadKey],
  );
}

function OutcomeChipRow({ chip, onOpen }: { chip: OutcomeChip; onOpen: () => void }) {
  const { planning, label } = chip;
  const icon = planning ? (
    <Circle size={9} fill="currentColor" aria-hidden />
  ) : (
    <Check size={12} aria-hidden />
  );
  return (
    <div data-wb-update-group="">
      <button
        type="button"
        data-wb-task-chip=""
        data-wb-chip-status={planning ? "working" : "done"}
        aria-label={`${label}: ${chip.title}. Open Today`}
        onClick={onOpen}
      >
        <span data-wb-chip-icon="">{icon}</span>
        {label}
      </button>
    </div>
  );
}
